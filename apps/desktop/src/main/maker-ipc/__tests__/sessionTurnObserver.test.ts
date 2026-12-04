import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  verdict: vi.fn(),
  provider: vi.fn<(sessionId: string) => string | null>(),
  ensureLlama: vi.fn(async () => undefined),
  preparePermission: vi.fn(async () => () => {}),
}));

vi.mock('../../maker-host/model-route-guard-live.js', () => ({ verdictForModelRoute: h.verdict }));
vi.mock('../../maker-host/session-provider-store.js', () => ({ getSessionProvider: h.provider }));
vi.mock('../../local-model-runtime/preflight.js', () => ({ ensureManagedOllamaReadyForSession: h.ensureLlama }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ debug: vi.fn() }) }));
vi.mock('../botPermissionDispatch.js', () => ({ prepareBotPermissionDispatch: h.preparePermission }));

import { beginLocalTrace, currentLocalTrace } from '../../performance-trace/otel.js';
import type { AgentEvent, Session } from '@cindy/maker-core';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../../shared/llamaCpp.js';
import { MANAGED_OLLAMA_PROVIDER_ID } from '../../../shared/localModelRuntime.js';
import { installSessionTurnObserver } from '../sessionTurnObserver.js';

type Observer = NonNullable<Parameters<Session['setTurnLifecycleObserver']>[0]>;

function setup(
  fields: { agentKind?: Session['agentKind']; remoteHostId?: string | null; agentDeviceId?: string | null },
  healStaleProviderRoute: (sessionId: string, model: string, providerId: string) => Promise<boolean> = async () => false,
) {
  let observer: Observer | null = null;
  let eventListener: ((event: AgentEvent) => void) | undefined;
  const getTurnGeneration = vi.fn(() => 1);
  const session = {
    id: 's1',
    instanceId: 'i1',
    agentKind: fields.agentKind ?? 'pi',
    model: 'some-model',
    workDir: '/work',
    remoteHostId: fields.remoteHostId ?? null,
    agentDeviceId: fields.agentDeviceId ?? null,
    onEvent: (listener: (event: AgentEvent) => void) => { eventListener = listener; return () => { eventListener = undefined; }; },
    setTurnLifecycleObserver: (next: Observer | null) => { observer = next; },
    claimHostTurnContinuation: vi.fn(),
    getCurrentTurnOrigin: () => null,
    getTurnGeneration,
  } as unknown as Session;
  const deps = {
    beforeLocalProviderStart: vi.fn(async () => undefined),
    silentStopTurnLeaseGate: { supersede: vi.fn(), schedule: vi.fn(), supersedeOwnedBy: vi.fn() },
    healStaleExplicitProviderRoute: vi.fn(healStaleProviderRoute),
    sessionTurnLeaseTracker: { markTurnStarted: vi.fn(async () => undefined), markTurnEnded: vi.fn(async () => undefined) },
    providerTurnLeaseId: (instanceId: string, generation: number) => `${instanceId}:${generation}`,
    log: { debug: vi.fn() },
  };
  installSessionTurnObserver(deps, session);
  return { deps, session, getTurnGeneration, observer: () => observer!, publish: (event: AgentEvent) => eventListener?.(event), start: () => observer!.beforeProviderStart(1), dispatch: () => observer!.onDispatching?.() };
}

describe('installSessionTurnObserver provider precheck', () => {
  // The production Desktop lifecycle attaches diagnostic receipts to its
  // exact local turn. A superseded generation or remote execution has no link.
  it('connects private provider diagnostics only to their active local turn', async () => {
    h.verdict.mockResolvedValue({ kind: 'pass' });
    const fixture = setup({ agentKind: 'pi' });
    const observer = fixture.observer();
    expect(observer.captureLocalProviderDiagnosticObserver?.(1)).toBeUndefined();
    const recording = beginLocalTrace('task-chain');
    await fixture.start();
    fixture.dispatch();
    const capture = observer.captureLocalProviderDiagnosticObserver?.(1);
    expect(capture).toBeTypeOf('function');
    const receipt = { retryObservation: { boundary: 'pi-auto-retry' as const, attempt: 1 } };
    capture!(receipt);
    fixture.getTurnGeneration.mockReturnValue(2);
    capture!(receipt);
    expect(setup({ remoteHostId: 'remote' }).observer().captureLocalProviderDiagnosticObserver?.(1)).toBeUndefined();
    expect(setup({ agentDeviceId: 'other-device' }).observer().captureLocalProviderDiagnosticObserver?.(1)).toBeUndefined();
    const rows = recording.finish().resourceSpans[0].scopeSpans[0].spans;
    expect(rows.filter(row => row.name === 'gen_ai.retry.notice')).toHaveLength(1);
  });

  it.each(['codex', 'pi'] as const)('connects converted input to native confirmation through installed Main lifecycle (%s)', async engine => {
    h.verdict.mockResolvedValue({ kind: 'pass' });
    const recording = beginLocalTrace('task-chain');
    const fixture = setup({ agentKind: engine });
    await fixture.start(); fixture.dispatch();
    const observer = fixture.observer();
    const stage = engine === 'codex' ? 'codex_input_conversion' : 'pi_input_conversion';
    observer.onPreparationStage?.(1, stage, 'start');
    observer.onPreparationStage?.(1, stage, 'success');
    const capture = observer.captureLocalInputAcceptanceObserver?.(1);
    expect(capture).toBeDefined();
    const receipt = engine === 'codex'
      ? { engine: 'codex' as const, source: 'codex-turn-start-response' as const, nativeInputId: 'private-turn', outcome: 'accepted' as const }
      : { engine: 'pi' as const, source: 'pi-prompt-rpc-response' as const, nativeInputId: 'private-rpc', outcome: 'accepted' as const };
    capture!.onReceipt(receipt); capture!.onSettled();
    // Settled captures cannot accept a later response for a different native input.
    capture!.onReceipt({ ...receipt, nativeInputId: 'late-private-id' });
    await observer.onTerminal({ turnGeneration: 1, event: { type: 'done', data: {} }, isCurrentGeneration: true });
    const rows = recording.finish().resourceSpans[0].scopeSpans[0].spans;
    const turn = rows.find(row => row.name === 'task.turn')!;
    const conversion = rows.find(row => row.name === 'task.local_input_conversion')!;
    const confirmations = rows.filter(row => row.name === `task.sdk_input_confirmation.${engine}`);
    expect(confirmations).toHaveLength(1);
    const confirmation = confirmations[0];
    expect(confirmation.parentSpanId).toBe(turn.spanId);
    expect(conversion.parentSpanId).toBe(turn.spanId);
    expect(confirmation.status.code).toBe(1);
    expect(confirmation.startTimeUnixNano).toBe(confirmation.endTimeUnixNano);
    expect(BigInt(confirmation.startTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(conversion.endTimeUnixNano));
    expect(JSON.stringify(rows)).not.toMatch(/private-turn|private-rpc|late-private-id/);
  });

  // D1 integration: the common Main lifecycle must carry only local callback
  // truth into its own recorder, rather than a synthetic replacement event.
  it.each([false, true])('connects local Claude callback truth to OTel (display suppressed=%s)', async displaySuppressed => {
    h.verdict.mockResolvedValue({ kind: 'pass' });
    const recording = beginLocalTrace('task-chain');
    const fixture = setup({ agentKind: 'claude-code' });
    await fixture.start(); fixture.dispatch();
    const callback = fixture.observer().captureLocalToolResultObserver?.(1);
    expect(callback).toBeTypeOf('function');
    const events: AgentEvent['type'][] = displaySuppressed ? ['tool_use'] : ['tool_use', 'tool_result_full'];
    for (const type of events) fixture.publish({
      type, source: 'claude-code', data: { toolUseId: 'fixture-tool' },
      sessionInstanceId: fixture.session.instanceId, sessionTurnGeneration: 1,
    });
    callback!({ toolUseId: 'fixture-tool', isError: true, ...(displaySuppressed && { displaySuppressed }) });
    await fixture.observer().onTerminal({ turnGeneration: 1, event: { type: 'done', data: {} }, isCurrentGeneration: true });
    const rows = recording.finish().resourceSpans[0].scopeSpans[0].spans;
    const tool = rows.find(row => row.name === 'agent.tool.observed')!;
    const outcome = rows.find(row => row.name === 'agent.tool.callback_outcome')!;
    expect(tool.attributes.map(a => a.key)).not.toContain('task.unfinished');
    expect(outcome.status.code).toBe(2);
    expect(outcome.parentSpanId).toBe(tool.spanId);
    expect(outcome.startTimeUnixNano).toBe(tool.endTimeUnixNano);
    expect(outcome.endTimeUnixNano).toBe(tool.endTimeUnixNano);
  });

  afterEach(() => { currentLocalTrace()?.finish(); });
  // PR #15474 P1, unit: both Main lifecycle exits can release a generation before dispatch.
  // The existing task-chain replay case covers already completed (non-reusable) generations.
  it.each(['preflight-failure', 'undispatched'] as const)(
    'exports separate failed and successful attempts at the same generation (%s)', async exit => {
      h.verdict.mockResolvedValue({ kind: 'pass' });
      const recording = beginLocalTrace('task-chain');
      const fixture = setup({ agentKind: 'codex' });
      const observer = fixture.observer();
      if (exit === 'preflight-failure') {
        fixture.deps.beforeLocalProviderStart.mockRejectedValueOnce(new Error('test preflight rejection'));
        await expect(fixture.start()).rejects.toThrow('test preflight rejection');
      } else {
        await fixture.start();
        await observer.onUndispatched(1);
      }

      await fixture.start();
      fixture.dispatch();
      await observer.onTerminal({ turnGeneration: 1, event: { type: 'done', data: {} }, isCurrentGeneration: true });

      const spans = recording.finish().resourceSpans[0].scopeSpans[0].spans;
      const turns = spans.filter(span => span.name === 'task.turn');
      expect(turns.map(turn => turn.status.code)).toEqual([2, 1]);
      expect(new Set(turns.map(turn => turn.spanId)).size).toBe(2);
      expect(spans.find(span => span.name === 'agent.sdk_turn.codex')?.parentSpanId).toBe(turns[1].spanId);
    },
  );

  // T06 unit: exercise the common production lifecycle, not synthetic span calls.
  // Previously preparation had only a total; a rejected preflight lost its phase.
  it.each([false, true])('records exact preparation phases and preserves rejection=%s', async (fails) => {
    h.verdict.mockResolvedValue({ kind: 'pass' });
    const recording = beginLocalTrace('task-chain');
    const { deps, start, dispatch } = setup({});
    const failure = new Error('private preparation error');
    if (fails) deps.beforeLocalProviderStart.mockRejectedValueOnce(failure);
    if (fails) await expect(start()).rejects.toBe(failure);
    else { await start(); dispatch(); }
    const spans = recording.finish().resourceSpans[0].scopeSpans[0].spans;
    const phases = spans.filter(s => s.name.startsWith('task.prepare.'));
    expect(phases.map(s => s.name)).toEqual(fails
      ? ['task.prepare.permission', 'task.prepare.local_preflight']
      : ['task.prepare.permission', 'task.prepare.local_preflight', 'task.prepare.model_route',
        'task.prepare.lease', 'task.prepare.channel']);
    const turn = spans.find(s => s.name === 'task.turn')!;
    for (const phase of phases) {
      expect(phase.traceId).toBe(turn.traceId);
      expect(phase.parentSpanId).toBe(turn.spanId);
      expect(BigInt(phase.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(phase.startTimeUnixNano));
    }
    expect(phases.at(-1)?.status.code).toBe(fails ? 2 : 1);
    expect(JSON.stringify(spans)).not.toContain('private preparation error');
    expect(deps.beforeLocalProviderStart).toHaveBeenCalledTimes(1);
  });
  beforeEach(() => {
    h.verdict.mockReset();
    h.provider.mockReset();
    h.ensureLlama.mockClear();
    h.preparePermission.mockReset().mockResolvedValue(() => {});
    h.verdict.mockResolvedValue({ kind: 'reject', reason: 'explicit-source-unavailable' });
    h.provider.mockReturnValue('magpie-2e446a11');
  });

  // The common observer covers direct Desktop, IM and internal Session.send;
  // preparation success cannot suppress its final permission authorization.
  it('checks captured Bot permissions again at the synchronous provider boundary', async () => {
    let current = true;
    h.preparePermission.mockResolvedValue(() => { if (!current) throw new Error('permission changed'); });
    h.verdict.mockResolvedValue({ kind: 'pass' });
    const { start, dispatch } = setup({});
    await start();
    expect(() => dispatch()).not.toThrow();
    current = false;
    expect(() => dispatch()).toThrow('permission changed');
  });

  it('heals a stale builtin provider binding before resuming the turn', async () => {
    h.verdict
      .mockResolvedValueOnce({ kind: 'reroute', providerId: 'opencode-go', reason: 'stale-explicit-provider' })
      .mockResolvedValueOnce({ kind: 'pass' });
    const heal = vi.fn(async () => true);
    const { deps, start } = setup({}, heal);
    await expect(start()).resolves.toBeUndefined();
    expect(heal).toHaveBeenCalledWith('s1', 'some-model', 'opencode-go');
    expect(h.verdict).toHaveBeenCalledTimes(2);
    expect(deps.sessionTurnLeaseTracker.markTurnStarted).toHaveBeenCalledWith('s1', 'i1:1');
  });

  it('rejects a stale builtin provider binding when the safe reroute cannot be written', async () => {
    h.verdict.mockResolvedValue({ kind: 'reroute', providerId: 'opencode-go', reason: 'stale-explicit-provider' });
    const { deps, start } = setup({});
    await expect(start()).rejects.toMatchObject({ message: expect.stringContaining('magpie-2e446a11') });
    expect(deps.healStaleExplicitProviderRoute).toHaveBeenCalledWith('s1', 'some-model', 'opencode-go');
    expect(deps.sessionTurnLeaseTracker.markTurnStarted).not.toHaveBeenCalled();
  });

  it('still rejects a local session whose explicit source is gone from this computer', async () => {
    const { deps, start } = setup({});
    await expect(start()).rejects.toMatchObject({ message: expect.stringContaining('magpie-2e446a11') });
    expect(h.verdict).toHaveBeenCalledWith('pi', 'some-model', 'magpie-2e446a11');
    expect(deps.sessionTurnLeaseTracker.markTurnStarted).not.toHaveBeenCalled();
  });

  it('does not treat a source missing from this computer as gone when the Agent runs elsewhere', async () => {
    for (const agentDeviceId of ['share:abc', 'device-2']) {
      h.verdict.mockClear();
      const { deps, start } = setup({ agentDeviceId });
      await expect(start()).resolves.toBeUndefined();
      expect(h.verdict).toHaveBeenCalledWith('pi', 'some-model', 'magpie-2e446a11');
      expect(deps.beforeLocalProviderStart).toHaveBeenCalledTimes(1);
      expect(deps.silentStopTurnLeaseGate.supersede).toHaveBeenCalledWith('s1');
      expect(deps.sessionTurnLeaseTracker.markTurnStarted).toHaveBeenCalledWith('s1', 'i1:1');
    }
  });

  it('keeps the paid-model gate for an Agent on your own other computer', async () => {
    // 同账号另一台电脑仍由同一账号付费：本机 requires_payment 的记账主体就是这个账号，
    // 门禁照常执行，不能借远端 Agent 绕开本账号的付费裁决。
    h.verdict.mockResolvedValue({ kind: 'reject', reason: 'payment-required' });
    const rejected = setup({ agentDeviceId: 'device-2' });
    await expect(rejected.start()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(rejected.deps.sessionTurnLeaseTracker.markTurnStarted).not.toHaveBeenCalled();
    h.verdict.mockResolvedValue({ kind: 'reroute', providerId: 'paid', reason: 'payment-required' });
    const rerouted = setup({ agentDeviceId: 'device-2' });
    await expect(rerouted.start()).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });

  // BYOK v3 (docs/dev-rules/protocol-compatibility/model-access-byok-upstream-access.md): a task already bound to a
  // supplier model that the upstream has since locked is stopped at send with apply-upstream wording,
  // not the payment wording, before any turn starts.
  it('stops a send to a supplier model that requires an upstream application', async () => {
    h.verdict.mockResolvedValue({ kind: 'reject', reason: 'upstream-application-required' });
    const rejected = setup({});
    await expect(rejected.start()).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: expect.stringContaining('apply for access'),
    });
    expect(rejected.deps.sessionTurnLeaseTracker.markTurnStarted).not.toHaveBeenCalled();
  });

  it('lets a shared-provider run send even when this account marks the model requires_payment', async () => {
    // 回归（PR #5689 review）：受邀者（免费账号）使用分享者的付费订阅供应商时，受邀者本机目录
    // 把同名模型标为 requires_payment；请求记在分享者账上，不得用受邀者自己的标记拦发送。
    for (const verdict of [
      { kind: 'reject', reason: 'payment-required' },
      { kind: 'reroute', providerId: 'paid', reason: 'payment-required' },
    ]) {
      h.verdict.mockClear();
      h.verdict.mockResolvedValue(verdict);
      const { deps, start } = setup({ agentDeviceId: 'share:abc' });
      await expect(start()).resolves.toBeUndefined();
      expect(deps.sessionTurnLeaseTracker.markTurnStarted).toHaveBeenCalledWith('s1', 'i1:1');
    }
  });

  it("does not start this computer's managed llama.cpp for an Agent on another computer", async () => {
    h.provider.mockReturnValue(MANAGED_LLAMACPP_PROVIDER_ID);
    const remote = setup({ agentDeviceId: 'device-2' });
    await remote.start();
    expect(h.ensureLlama).not.toHaveBeenCalled();
    h.verdict.mockResolvedValue({ kind: 'pass' });
    const local = setup({});
    await local.start();
    expect(h.ensureLlama).toHaveBeenCalledTimes(1);
    expect(h.ensureLlama).toHaveBeenCalledWith({ providerId: MANAGED_LLAMACPP_PROVIDER_ID, onlyIfStopped: true, signal: undefined });
  });

  it('starts the managed Ollama sidecar for an existing local session turn', async () => {
    // 既有 ollama 会话在 sidecar 停止（如系统升级重启）后，发送必须先过就绪边界，
    // 与新建会话的 admitLocalRoute 同一契约。
    h.provider.mockReturnValue(MANAGED_OLLAMA_PROVIDER_ID);
    h.verdict.mockResolvedValue({ kind: 'pass' });
    const { deps, start } = setup({});
    await start();
    expect(h.ensureLlama).toHaveBeenCalledTimes(1);
    expect(h.ensureLlama).toHaveBeenCalledWith({ providerId: MANAGED_OLLAMA_PROVIDER_ID, onlyIfStopped: true, signal: undefined });
    expect(deps.sessionTurnLeaseTracker.markTurnStarted).toHaveBeenCalledWith('s1', 'i1:1');
  });

  it("does not start this computer's managed Ollama for an Agent on another computer", async () => {
    h.provider.mockReturnValue(MANAGED_OLLAMA_PROVIDER_ID);
    const remote = setup({ agentDeviceId: 'device-2' });
    await remote.start();
    expect(h.ensureLlama).not.toHaveBeenCalled();
    expect(remote.deps.sessionTurnLeaseTracker.markTurnStarted).toHaveBeenCalledWith('s1', 'i1:1');
  });

  it('does not touch the managed sidecar for an unrelated provider', async () => {
    // beforeEach 默认 provider 是非托管的 magpie-…；托管守卫不得越界触发。
    h.verdict.mockResolvedValue({ kind: 'pass' });
    const { start } = setup({});
    await start();
    expect(h.ensureLlama).not.toHaveBeenCalled();
  });

  it('aborts the turn before lease start when the managed sidecar restore fails', async () => {
    h.provider.mockReturnValue(MANAGED_OLLAMA_PROVIDER_ID);
    h.verdict.mockResolvedValue({ kind: 'pass' });
    h.ensureLlama.mockRejectedValueOnce(
      new Error('[LOCAL_OLLAMA_NOT_READY] Local model service is not ready (absent). Open Settings → Model Providers → Ollama.'),
    );
    const { deps, start } = setup({});
    await expect(start()).rejects.toMatchObject({
      message: expect.stringContaining('LOCAL_OLLAMA_NOT_READY'),
    });
    expect(deps.sessionTurnLeaseTracker.markTurnStarted).not.toHaveBeenCalled();
    expect(deps.silentStopTurnLeaseGate.supersede).not.toHaveBeenCalled();
  });

  it('keeps the SSH early return unchanged', async () => {
    const { deps, start } = setup({ remoteHostId: 'ssh-host' });
    await start();
    expect(h.verdict).not.toHaveBeenCalled();
    expect(deps.beforeLocalProviderStart).not.toHaveBeenCalled();
    expect(deps.sessionTurnLeaseTracker.markTurnStarted).not.toHaveBeenCalled();
  });
});
