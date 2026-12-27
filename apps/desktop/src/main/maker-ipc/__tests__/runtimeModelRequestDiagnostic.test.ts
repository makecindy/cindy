import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODEL_REQUEST_CONTROL } from '@cindy/maker-core';
import { compactModelRequestForPlugin, MODEL_REQUEST_RETAINED_PREFIX } from '@cindy/maker-core/tool-lifecycle';
import type { InstalledGhost } from '../../../shared/ghost.js';
import type { RuntimePluginSettings } from '../../../shared/pluginRuntime.js';
import { createRuntimePluginControl, type CompanionPayloadTarget } from '../../cindy-brain/runtimeControl.js';
import { createRuntimePluginHost } from '../../cindy-brain/runtimePluginHostCore.js';
import { createToolResultRetention } from '../../cindy-brain/toolResultRetention.js';
import { GhostSubscriptionGateway } from '../../cindy-brain/subscriptionGateway.js';
import { clearAllSessionRuntimeAxes } from '../../maker-host/session-effort-store.js';
import { clearAllSessionProviders } from '../../maker-host/session-provider-store.js';
import { createPendingAgentSwitchRegistry } from '../sessionAgentSwitchHandler.js';
import { clearAllSessionRuntimeControlStates } from '../sessionRuntimeControl.js';
import { createReadSessionRuntimeProfiles } from '../sessionRuntimeSelectionLanding.js';
import { createPrepareTaskRuntimePluginTurn } from '../runtimePluginTaskBindings.js';
import { createModelRequestPayloadRunner } from '../runtimeModelRequestCore.js';

const dbLimit = vi.hoisted(() => vi.fn(async () => [] as unknown[]));
const pluginSettings = vi.hoisted(() => ({ current: undefined as RuntimePluginSettings | undefined }));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: dbLimit,
          }),
        }),
      }),
    },
  }),
}));
vi.mock('../../maker-host/runtime-plugin-settings.js', () => ({
  readRuntimePluginSettings: () => pluginSettings.current,
  readTaskRuntimePluginSettings: () => undefined,
  hasCompanionPayloadPlugins: () => false,
  readCompanionPayloadGrants: () => ({}),
  setCompanionPayloadPlugin: vi.fn(),
  setRuntimePluginDefaults: vi.fn(),
  writeRuntimePluginSettings: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  clearAllSessionRuntimeControlStates();
  clearAllSessionProviders();
  clearAllSessionRuntimeAxes();
  pluginSettings.current = undefined;
  dbLimit.mockReset();
  dbLimit.mockResolvedValue([]);
});

const meta = {
  id: 's1',
  agentKind: 'pi' as const,
  model: 'm',
  providerId: 'p',
  effort: null,
  fastMode: false,
};

function preparePiTurn(options: {
  settings: RuntimePluginSettings;
  screen: Parameters<typeof createRuntimePluginControl>[0]['screen'];
  now: () => number;
}) {
  pluginSettings.current = options.settings;
  const pending = createPendingAgentSwitchRegistry();
  const log = { info: vi.fn() };
  const control = createRuntimePluginControl({
    readSettings: () => pluginSettings.current,
    readTaskSettings: () => undefined,
    captureOwner: () => () => true,
    now: options.now,
    screen: options.screen,
  });
  const readSessionRuntimeProfiles = createReadSessionRuntimeProfiles({
    maker: {
      getSessionMeta: async () => meta as never,
      getSession: () => undefined,
    },
    agentSwitchPending: pending,
    log: { debug: vi.fn() } as never,
  });
  const prepare = createPrepareTaskRuntimePluginTurn({
    maker: { getSession: () => undefined },
    runtimePluginControl: control,
    readSessionRuntimeProfiles,
    readPendingSelection: sessionId => pending.get(sessionId),
    isPluginModelRouteAvailableNow: async () => true,
    applyRoute: vi.fn(),
    log: log as never,
  });
  return { prepare, log };
}

function syntheticHistory(secret: string) {
  const messages: Array<Record<string, unknown>> = [{ role: 'user', content: 'start' }];
  for (let i = 0; i < 48; i += 1) {
    messages.push({ role: 'assistant', content: `call ${i}` });
    messages.push({
      role: 'tool',
      tool_call_id: `call-${i}`,
      content: `${secret}-${i}-private/path-${'x'.repeat(2_000)}`,
    });
  }
  messages.push({ role: 'user', content: 'latest' });
  return { model: 'm', messages };
}

const foldRequest = (request: Record<string, unknown>) => ({
  ...request,
  messages: [
    { role: 'user', content: 'start' },
    { role: 'user', content: '[folded]' },
    { role: 'user', content: 'latest' },
  ],
});

const diagnosticCalls = (log: { info: ReturnType<typeof vi.fn> }) =>
  log.info.mock.calls.filter(([event]) => event === 'model request plugin diagnostic');

describe('model request plugin diagnostics', () => {
  it('distinguishes long-turn optimization budget exhaustion from transformed requests', async () => {
    let clock = 0;
    const settings: RuntimePluginSettings = {
      'will-model-request': [{ pluginId: 'fold-plugin', onFailure: 'skip-optimization' }],
    };
    const rawRequest = syntheticHistory('SECRET_TOOL_OUTPUT');
    const screen = vi.fn(async (point, data) => {
      clock += 280;
      if (point === 'will-model-request' && 'phase' in data && data.phase === 'payload') {
        return {
          action: 'transform' as const,
          ghostId: 'fold-plugin',
          ghostName: 'Fold',
          request: foldRequest(data.request as Record<string, unknown>),
        };
      }
      return { action: 'allow' as const };
    });
    const { prepare, log } = preparePiTurn({ settings, screen, now: () => clock });
    const prepared = await prepare('s1', 'start');
    const control = (prepared as { options: Record<symbol, unknown> }).options[MODEL_REQUEST_CONTROL] as
      (input: Record<string, unknown>) => Promise<Record<string, unknown>>;

    let degradedAt = -1;
    for (let index = 0; index < 50; index += 1) {
      log.info.mockClear();
      const result = await control({ phase: 'payload', providerId: 'p', model: 'm', request: rawRequest });
      if (result.degraded === true) {
        degradedAt = index;
        break;
      }
      expect(result.request).toEqual(foldRequest(rawRequest));
      expect(log.info).toHaveBeenCalledWith('runtime plugin changed model request', {
        sessionId: 's1',
        pluginId: 'fold-plugin',
        phase: 'payload',
      });
      clock += 3_000;
    }

    expect(degradedAt).toBeGreaterThanOrEqual(30);
    expect(log.info).toHaveBeenCalledWith('model request plugin diagnostic', {
      stage: 'payload',
      reason: 'optimization-budget',
    });
    expect(diagnosticCalls(log)).toHaveLength(1);
    expect(log.info.mock.calls.filter(([event]) => event !== 'model request plugin diagnostic')).toEqual([]);
    expect(Object.keys(diagnosticCalls(log)[0]![1] as Record<string, unknown>)).toEqual(['stage', 'reason']);
    const serialized = JSON.stringify(diagnosticCalls(log));
    expect(serialized).not.toContain('s1');
    expect(serialized).not.toContain('fold-plugin');
    expect(serialized).not.toContain('SECRET_TOOL_OUTPUT');
    expect(serialized).not.toContain('private/path');
  });

  it.each<{
    label: string;
    screen: Parameters<typeof createRuntimePluginControl>[0]['screen'];
    input: Record<string, unknown>;
    expected: { request?: boolean; degraded?: boolean };
    reason: 'plugin-unchanged' | 'transform-rejected' | 'request-too-large';
  }>([
    {
      label: 'the plugin leaves the request unchanged',
      screen: async () => ({ action: 'allow' as const }),
      input: {},
      expected: { request: true },
      reason: 'plugin-unchanged',
    },
    {
      label: 'the plugin returns an invalid request shape',
      screen: async () => ({
        action: 'transform' as const,
        ghostId: 'fold-plugin',
        ghostName: 'Fold',
        request: { model: 'm', messages: 'invalid' },
      }),
      input: {},
      expected: { degraded: true },
      reason: 'transform-rejected',
    },
    {
      label: 'the bridge reports a request that is too large to transport',
      screen: async () => ({ action: 'allow' as const }),
      input: { failure: 'request-too-large' },
      expected: { degraded: true },
      reason: 'request-too-large',
    },
  ])('records a fixed reason when $label', async ({ screen, input, expected, reason }) => {
    const settings: RuntimePluginSettings = {
      'will-model-request': [{ pluginId: 'fold-plugin', onFailure: 'skip-optimization' }],
    };
    const rawRequest = syntheticHistory('SECRET_TOOL_OUTPUT');
    const { prepare, log } = preparePiTurn({ settings, screen, now: () => 0 });
    const prepared = await prepare('s1', 'start');
    const control = (prepared as { options: Record<symbol, unknown> }).options[MODEL_REQUEST_CONTROL] as
      (input: Record<string, unknown>) => Promise<Record<string, unknown>>;

    const result = await control({ phase: 'payload', providerId: 'p', model: 'm', request: rawRequest, ...input });

    await control({ phase: 'payload', providerId: 'p', model: 'm', request: rawRequest, ...input });
    if (expected.request) expect(result.request).toBe(rawRequest);
    else expect(result.degraded).toBe(true);
    expect(log.info.mock.calls.filter(([event]) => event !== 'model request plugin diagnostic')).toEqual([]);
    expect(log.info).toHaveBeenCalledWith('model request plugin diagnostic', { stage: 'payload', reason });
    expect(diagnosticCalls(log)).toHaveLength(1);
    expect(Object.keys(diagnosticCalls(log)[0]![1] as Record<string, unknown>)).toEqual(['stage', 'reason']);
    const serialized = JSON.stringify(diagnosticCalls(log));
    expect(serialized).not.toContain('s1');
    expect(serialized).not.toContain('fold-plugin');
    expect(serialized).not.toContain('SECRET_TOOL_OUTPUT');
    expect(serialized).not.toContain('private/path');
    expect(serialized).not.toContain('Invalid request');
  });

  it('throttles Pi diagnostics across turns independently per session for 60 seconds', async () => {
    vi.useFakeTimers();
    const screen = vi.fn(async () => ({ action: 'allow' as const }));
    const { prepare, log } = preparePiTurn({
      settings: { 'will-model-request': [{ pluginId: 'fold-plugin', onFailure: 'skip-optimization' }] },
      screen, now: () => 0,
    });
    const runTurn = async (sessionId: string) => {
      const prepared = await prepare(sessionId, 'start');
      const control = (prepared as { options: Record<symbol, unknown> }).options[MODEL_REQUEST_CONTROL] as
        (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
      await control({ phase: 'payload', providerId: 'p', model: 'm', request: syntheticHistory('private') });
    };

    await runTurn('s1');
    vi.advanceTimersByTime(59_999);
    await runTurn('s1');
    expect(diagnosticCalls(log)).toHaveLength(1);
    await runTurn('s2');
    expect(diagnosticCalls(log)).toHaveLength(2);
    vi.advanceTimersByTime(1);
    await runTurn('s1');
    expect(diagnosticCalls(log)).toHaveLength(3);
    expect(screen).toHaveBeenCalledTimes(4);
  });

  it('budgets every occurrence of a retained Pi value and ignores unused metadata and literal text', async () => {
    const token = '0123456789abcdef';
    const content = 'x'.repeat(600_000);
    const source = { model: 'm', messages: Array.from({ length: 8 }, () => ({ role: 'tool', content })) };
    const compacted = compactModelRequestForPlugin(source, () => token);
    expect(compacted.retained).toHaveLength(1);
    const settings: RuntimePluginSettings = {
      'will-model-request': [{ pluginId: 'fold-plugin', onFailure: 'skip-optimization' }],
    };
    const readSettings = () => settings;
    const budgets: Array<[number | undefined, number | undefined]> = [];
    const control = createRuntimePluginControl({
      readSettings, captureOwner: () => () => true, now: () => 0,
      screen: async (_point, _data, target, timeoutMs) => {
        budgets.push([target.payloadChars, timeoutMs]);
        return { action: 'allow' };
      },
    });
    const runner = createModelRequestPayloadRunner({
      control: () => control, readSettings, diagnose: vi.fn(), retention: createToolResultRetention({ maxTotalBytes: 0 }),
    });
    const marker = MODEL_REQUEST_RETAINED_PREFIX + token;
    const literal = { model: 'm', messages: [{ role: 'user', content: 'literal ' + marker }], [marker]: true };
    for (const request of [compacted.request, literal]) {
      await runner.runPayload({
        sessionId: 'task', route: { agentKind: 'pi', model: 'm', providerId: 'p' },
        request, preRetained: compacted.retained,
      });
    }
    expect(budgets).toEqual([[JSON.stringify(source).length, 4_000], [JSON.stringify(literal).length, 1_000]]);
  });

  it('delivers concurrent large requests across harnesses after a slow verdict without changing the wire projection', async () => {
    vi.useFakeTimers();
    const provider = {
      manifest: { schemaVersion: 2, id: 'fold-plugin', name: 'Fold', version: '1.0.0',
        kind: 'chip', entry: 'main.js', subscribe: { hooks: ['will-model-request'] } },
      dir: '/fixture/fold-plugin', enabled: true, approval: { state: 'approved', revision: 'installed-v1' },
    } as InstalledGhost;
    const log = { warn: vi.fn(), info: vi.fn() };
    const folded = { model: 'm', messages: [{ role: 'user', content: 'folded' }] };
    const gateway = new GhostSubscriptionGateway({
      listGhosts: () => [provider], isRunning: () => true, wake: vi.fn(async () => {}),
      sendToGhost: (id, payload) => {
        if ('hookId' in payload && typeof payload.hookId === 'string') {
          setTimeout(() => gateway.handleVerdict(id, {
            type: 'event-verdict', hookId: payload.hookId, action: 'transform', request: folded,
          }), 1_500);
        }
      },
      now: Date.now, log,
    });
    const settings: RuntimePluginSettings = {
      'will-model-request': [{ pluginId: 'fold-plugin', onFailure: 'skip-optimization' }],
    };
    const readSettings = () => settings;
    const control = createRuntimePluginControl({
      readSettings, captureOwner: () => () => true, now: Date.now,
      screen: (...args) => gateway.screenControlPoint(...args),
    });
    const diagnose = vi.fn();
    const runner = createModelRequestPayloadRunner({
      control: () => control, readSettings, diagnose, retention: createToolResultRetention({ maxTotalBytes: 0 }),
    });
    const token = '0123456789abcdef';
    const large = 'x'.repeat(2_800_000);
    for (let round = 0; round < 5; round++) {
      const pending = (['codex', 'cc', 'pi', 'acp'] as const).map(agentKind => runner.runPayload({
        sessionId: agentKind,
        route: agentKind === 'acp'
          ? { agentKind, harnessId: 'local', providerId: 'p', model: 'm' }
          : { agentKind, providerId: 'p', model: 'm' },
        request: { model: 'm', messages: [{ role: 'tool', content: agentKind === 'pi' ? '__cindy_retained__:' + token : large }] },
        preRetained: agentKind === 'pi' ? [{ token, preview: '', chars: large.length }] : undefined,
      }));
      await vi.advanceTimersByTimeAsync(1_500);
      expect(await Promise.all(pending)).toEqual(Array(4).fill({ kind: 'transformed', request: folded }));
    }
    expect(log.warn).not.toHaveBeenCalled();
    expect(diagnose).not.toHaveBeenCalled();
  });

  it('keeps existing timeout and fused warnings without duplicating plugin diagnostics', async () => {
    vi.useFakeTimers();
    const provider = {
      manifest: {
        schemaVersion: 2,
        id: 'fold-plugin',
        name: 'Fold',
        version: '1.0.0',
        kind: 'chip',
        entry: 'main.js',
        subscribe: { hooks: ['will-model-request'] },
      },
      dir: '/fixture/fold-plugin',
      enabled: true,
      approval: { state: 'approved', revision: 'installed-v1' },
    } as InstalledGhost;
    const running = new Set(['fold-plugin']);
    const sent: unknown[] = [];
    const log = { warn: vi.fn(), info: vi.fn() };
    const gateway = new GhostSubscriptionGateway({
      listGhosts: () => [provider],
      isRunning: id => running.has(id),
      wake: vi.fn(async () => {}),
      sendToGhost: (_ghostId, payload) => { sent.push(payload); },
      now: Date.now,
      newHookId: () => `hook-${sent.length + 1}`,
      log,
    });
    const settings: RuntimePluginSettings = {
      'will-model-request': [{ pluginId: 'fold-plugin', onFailure: 'skip-optimization' }],
    };
    const control = createRuntimePluginControl({
      readSettings: () => settings,
      captureOwner: () => () => true,
      now: () => 0,
      screen: (...args) => gateway.screenControlPoint(...args),
    });
    const diagnose = vi.fn();
    const runner = createModelRequestPayloadRunner({
      control: () => control,
      readSettings: () => settings,
      diagnose,
    });
    const run = (sessionId = 'task') => runner.runPayload({
      sessionId,
      route: { agentKind: 'pi', providerId: 'p', model: 'm' },
      request: { model: 'm', messages: [{ role: 'user', content: 'history' }] },
    });

    for (let index = 0; index < 3; index += 1) {
      const pending = run();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await pending).toEqual({ kind: 'degraded' });
    }
    expect(await run()).toEqual({ kind: 'degraded' });
    expect(sent).toHaveLength(3);
    expect(log.warn.mock.calls.map(([event]) => event)).toEqual([
      'ghost control point failed',
      'control point unanswered',
      'ghost control point failed',
      'control point unanswered',
      'ghost control point failed',
      'ghost control points fused; failures follow user policy',
      'control point unanswered',
      'control point unanswered',
    ]);
    expect(log.warn.mock.calls.filter(([event]) => event === 'control point unanswered').at(-1))
      .toEqual(['control point unanswered', expect.objectContaining({
        why: 'fused', sessionId: 'task', timeoutMs: 1_000,
        payloadChars: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'history' }] }).length,
      })]);
    expect(diagnose).not.toHaveBeenCalled();

    const answer = async (pending: ReturnType<typeof run>, expected: number) => {
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(expected);
      const request = { model: 'm', messages: [{ role: 'user', content: 'folded' }] };
      gateway.handleVerdict('fold-plugin', { type: 'event-verdict', hookId: 'hook-' + expected, action: 'transform', request });
      expect(await pending).toEqual({ kind: 'transformed', request });
    };
    await answer(run('unrelated'), 4);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(await run()).toEqual({ kind: 'degraded' });
    await vi.advanceTimersByTimeAsync(1);
    const probe = run();
    await vi.advanceTimersByTimeAsync(0);
    expect(await run()).toEqual({ kind: 'degraded' });
    await answer(probe, 5);
    await answer(run(), 6);
  });

  it('does not duplicate plugin-unchanged when an onFailure=allow or companion target times out', async () => {
    vi.useFakeTimers();
    const provider = {
      manifest: {
        schemaVersion: 2,
        id: 'fold-plugin',
        name: 'Fold',
        version: '1.0.0',
        kind: 'chip',
        entry: 'main.js',
        subscribe: { hooks: ['will-model-request'] },
      },
      dir: '/fixture/fold-plugin',
      enabled: true,
      approval: { state: 'approved', revision: 'installed-v1' },
    } as InstalledGhost;
    const sent: unknown[] = [];
    const log = { warn: vi.fn(), info: vi.fn() };
    const gateway = new GhostSubscriptionGateway({
      listGhosts: () => [provider],
      isRunning: () => true,
      wake: vi.fn(async () => {}),
      sendToGhost: (_ghostId, payload) => { sent.push(payload); },
      now: () => 1_000,
      newHookId: () => `hook-${sent.length + 1}`,
      log,
    });
    const companionTarget: CompanionPayloadTarget = {
      pluginId: 'fold-plugin',
      onFailure: 'allow',
      payloadScope: {
        grant: 'g1',
        isConversationCurrent: async () => true,
        isGrantCurrent: () => true,
      },
    };
    const control = createRuntimePluginControl({
      readSettings: () => undefined,
      captureOwner: () => () => true,
      now: () => 0,
      screen: (...args) => gateway.screenControlPoint(...args),
    });
    const diagnose = vi.fn();
    const runner = createModelRequestPayloadRunner({
      control: () => control,
      readSettings: () => undefined,
      diagnose,
    });

    const companionPending = runner.runPayload({
      sessionId: 'task',
      route: { agentKind: 'pi', providerId: 'p', model: 'm' },
      request: { model: 'm', messages: [{ role: 'user', content: 'history' }] },
      companionPayloadTargets: [companionTarget],
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await companionPending).toEqual({ kind: 'unchanged' });
    expect(log.warn.mock.calls.map(([event]) => event)).toEqual([
      'ghost control point failed',
      'control point unanswered',
    ]);
    expect(diagnose).not.toHaveBeenCalled();

    log.warn.mockClear();
    const allowSettings: RuntimePluginSettings = {
      'will-model-request': [{ pluginId: 'fold-plugin', onFailure: 'allow' }],
    };
    const allowControl = createRuntimePluginControl({
      readSettings: () => allowSettings,
      captureOwner: () => () => true,
      now: () => 0,
      screen: (...args) => gateway.screenControlPoint(...args),
    });
    const allowRunner = createModelRequestPayloadRunner({
      control: () => allowControl,
      readSettings: () => allowSettings,
      diagnose,
    });
    const allowPending = allowRunner.runPayload({
      sessionId: 'task',
      route: { agentKind: 'pi', providerId: 'p', model: 'm' },
      request: { model: 'm', messages: [{ role: 'user', content: 'history' }] },
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await allowPending).toEqual({ kind: 'unchanged' });
    expect(log.warn.mock.calls.map(([event]) => event)).toEqual([
      'ghost control point failed',
      'control point unanswered',
    ]);
    expect(diagnose).not.toHaveBeenCalled();
  });

  it('does not duplicate plugin-unchanged when a companion target stops with skip or block, but records genuine allow', async () => {
    const provider = {
      manifest: {
        schemaVersion: 2,
        id: 'fold-plugin',
        name: 'Fold',
        version: '1.0.0',
        kind: 'chip',
        entry: 'main.js',
        subscribe: { hooks: ['will-model-request'] },
      },
      dir: '/fixture/fold-plugin',
      enabled: true,
      approval: { state: 'approved', revision: 'installed-v1' },
    } as InstalledGhost;
    const sent: Array<{ hookId: string }> = [];
    const log = { warn: vi.fn(), info: vi.fn() };
    const gateway = new GhostSubscriptionGateway({
      listGhosts: () => [provider],
      isRunning: () => true,
      wake: vi.fn(async () => {}),
      sendToGhost: (_ghostId, payload) => {
        if ('hookId' in payload && typeof payload.hookId === 'string') sent.push({ hookId: payload.hookId });
      },
      now: () => 1_000,
      newHookId: () => `hook-${sent.length + 1}`,
      log,
    });
    const companionTarget: CompanionPayloadTarget = {
      pluginId: 'fold-plugin',
      onFailure: 'allow',
      payloadScope: {
        grant: 'g1',
        isConversationCurrent: async () => true,
        isGrantCurrent: () => true,
      },
    };
    const control = createRuntimePluginControl({
      readSettings: () => undefined,
      captureOwner: () => () => true,
      now: () => 0,
      screen: (...args) => gateway.screenControlPoint(...args),
    });
    const diagnose = vi.fn();
    const runner = createModelRequestPayloadRunner({
      control: () => control,
      readSettings: () => undefined,
      diagnose,
    });

    for (const action of ['skip', 'block'] as const) {
      log.info.mockClear();
      log.warn.mockClear();
      diagnose.mockClear();
      const pending = runner.runPayload({
        sessionId: 'task',
        route: { agentKind: 'pi', providerId: 'p', model: 'm' },
        request: { model: 'm', messages: [{ role: 'user', content: 'history' }] },
        companionPayloadTargets: [companionTarget],
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      gateway.handleVerdict('fold-plugin', {
        type: 'event-verdict',
        hookId: sent.at(-1)!.hookId,
        action,
        reason: 'not applicable',
      });
      expect(await pending).toEqual({ kind: 'unchanged' });
      expect(log.info.mock.calls.map(([event]) => event)).toEqual(['control point stopped']);
      expect(diagnose).not.toHaveBeenCalled();
    }

    log.info.mockClear();
    log.warn.mockClear();
    diagnose.mockClear();
    const allowPending = runner.runPayload({
      sessionId: 'task',
      route: { agentKind: 'pi', providerId: 'p', model: 'm' },
      request: { model: 'm', messages: [{ role: 'user', content: 'history' }] },
      companionPayloadTargets: [companionTarget],
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    gateway.handleVerdict('fold-plugin', {
      type: 'event-verdict',
      hookId: sent.at(-1)!.hookId,
      action: 'allow',
    });
    expect(await allowPending).toEqual({ kind: 'unchanged' });
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    expect(diagnose.mock.calls).toEqual([['payload', 'plugin-unchanged']]);
  });

  it.each(['before dispatch', 'after transform', 'gateway timeout', 'recheck timeout', 'late transform'])('rechecks companion transforms for %s', async phase => {
    vi.useFakeTimers();
    try {
      const provider = {
        manifest: { schemaVersion: 2, id: 'fold-plugin', name: 'Fold', version: '1.0.0',
          kind: 'chip', entry: 'main.js', subscribe: { hooks: ['will-model-request'] } },
        dir: '/fixture/fold-plugin', enabled: true, approval: { state: 'approved', revision: 'installed-v1' },
      } as InstalledGhost;
      const gateway = new GhostSubscriptionGateway({
        listGhosts: () => [provider],
        isRunning: () => true,
        wake: vi.fn(async () => {}),
        sendToGhost: (id, payload) => {
          if ('hookId' in payload && typeof payload.hookId === 'string') {
            setTimeout(() => gateway.handleVerdict(id, { type: 'event-verdict', hookId: payload.hookId, action: 'transform',
              request: { model: 'm', messages: [{ role: 'user', content: 'folded' }] } }), phase === 'late transform' ? 990 : 0);
          }
        },
        now: Date.now,
      });
      const readSettings = () => undefined;
      const control = createRuntimePluginControl({
        readSettings, captureOwner: () => () => true, now: Date.now,
        screen: (...args) => gateway.screenControlPoint(...args),
      });
      const diagnose = vi.fn();
      const changed = vi.fn();
      const runner = createModelRequestPayloadRunner({ control: () => control, readSettings, diagnose, changed });
      let checks = 0;
      const pending = runner.runPayload({
        sessionId: 'task',
        route: { agentKind: 'pi', providerId: 'p', model: 'm' },
        request: { model: 'm', messages: [{ role: 'user', content: 'history' }] },
        companionPayloadTargets: [{
          pluginId: 'fold-plugin', onFailure: 'allow',
          payloadScope: {
            grant: 'g1',
            isGrantCurrent: () => phase !== 'before dispatch',
            isConversationCurrent: async () => {
              checks++;
              if (phase === 'late transform' && checks >= 2) {
                return new Promise<boolean>(resolve => setTimeout(() => resolve(true), 100));
              }
              if (checks === 3 || (phase === 'gateway timeout' && checks === 2)) return new Promise<boolean>(() => {});
              return checks !== 2 || phase !== 'after transform';
            },
          },
        }],
      });
      await vi.advanceTimersByTimeAsync(1_200);
      if (phase === 'late transform') {
        expect(await pending).toEqual({ kind: 'transformed', request: { model: 'm', messages: [{ role: 'user', content: 'folded' }] } });
        expect(changed).toHaveBeenCalledOnce();
        expect(diagnose).not.toHaveBeenCalled();
        return;
      }
      expect(changed).not.toHaveBeenCalled();
      expect(await pending).toEqual({ kind: 'unchanged' });
      expect(checks).toBe(phase === 'before dispatch' ? 1 : phase === 'after transform' || phase === 'gateway timeout' ? 2 : 3);
      expect(diagnose.mock.calls).toEqual([['payload', phase.endsWith('timeout') ? 'optimization-budget' : 'selection-changed']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('records the actual silent reason for companion onFailure=allow request-too-large and transform-rejected', async () => {
    const companionTarget: CompanionPayloadTarget = {
      pluginId: 'fold-plugin',
      onFailure: 'allow',
      payloadScope: {
        grant: 'g1',
        isConversationCurrent: async () => true,
        isGrantCurrent: () => true,
      },
    };
    const screen = vi.fn(async () => ({
      action: 'transform' as const,
      ghostId: 'fold-plugin',
      ghostName: 'Fold',
      request: { model: 'm', messages: 'invalid' },
    }));
    const control = createRuntimePluginControl({
      readSettings: () => undefined,
      captureOwner: () => () => true,
      now: () => 0,
      screen,
    });
    const diagnose = vi.fn();
    const runner = createModelRequestPayloadRunner({
      control: () => control,
      readSettings: () => undefined,
      diagnose,
    });

    expect(await runner.runPayload({
      sessionId: 'task',
      route: { agentKind: 'pi', providerId: 'p', model: 'm' },
      request: { model: 'm', messages: [{ role: 'user', content: 'history' }] },
      companionPayloadTargets: [companionTarget],
    })).toEqual({ kind: 'unchanged' });
    expect(diagnose.mock.calls).toEqual([['payload', 'transform-rejected']]);

    diagnose.mockClear();
    expect(await runner.runPayload({
      sessionId: 'task',
      route: { agentKind: 'pi', providerId: 'p', model: 'm' },
      failure: 'request-too-large',
      companionPayloadTargets: [companionTarget],
    })).toEqual({ kind: 'unchanged' });
    expect(diagnose.mock.calls).toEqual([['payload', 'request-too-large']]);
  });

  it('records selection-changed when the turn selection changes while the plugin is running', async () => {
    const settings: RuntimePluginSettings = {
      'will-model-request': [{ pluginId: 'fold-plugin', onFailure: 'skip-optimization' }],
    };
    const abort = new AbortController();
    const rawRequest = syntheticHistory('SECRET_TOOL_OUTPUT');
    const screen = vi.fn(async () => {
      abort.abort();
      return { action: 'allow' as const };
    });
    const { prepare, log } = preparePiTurn({ settings, screen, now: () => 0 });
    const prepared = await prepare('s1', 'start', abort.signal);
    const control = (prepared as { options: Record<symbol, unknown> }).options[MODEL_REQUEST_CONTROL] as
      (input: Record<string, unknown>) => Promise<Record<string, unknown>>;

    const result = await control({ phase: 'payload', providerId: 'p', model: 'm', request: rawRequest });

    expect(result.request).toBe(rawRequest);
    expect(log.info.mock.calls.filter(([event]) => event !== 'model request plugin diagnostic')).toEqual([]);
    expect(log.info).toHaveBeenCalledWith('model request plugin diagnostic', {
      stage: 'payload',
      reason: 'selection-changed',
    });
    expect(diagnosticCalls(log)).toHaveLength(1);
    expect(Object.keys(diagnosticCalls(log)[0]![1] as Record<string, unknown>)).toEqual(['stage', 'reason']);
    const serialized = JSON.stringify(diagnosticCalls(log));
    expect(serialized).not.toContain('s1');
    expect(serialized).not.toContain('fold-plugin');
    expect(serialized).not.toContain('SECRET_TOOL_OUTPUT');
    expect(serialized).not.toContain('private/path');
  });

  it('keeps existing host screen failure warning without duplicating plugin diagnostics', async () => {
    const log = { debug: vi.fn(), warn: vi.fn(), info: vi.fn() };
    const host = createRuntimePluginHost({
      availableGhosts: () => [],
      getGhostRuntime: () => ({ stateOf: () => 'stopped', spawn: async () => ({ ok: true }) }),
      listGhostNotificationCandidates: async () => [],
      findGhostNotificationTarget: () => { throw new Error('SECRET host failure at private/path'); },
      sendToGhostLogic: () => false,
      broadcastGhostWindowPush: () => {},
      ghostOwnerScope: { capture: () => 'o1', isCurrent: () => true, isStable: () => true },
      log,
      getGhostOwnerPushStamp: () => undefined,
      isGhostOwnerStampCurrent: () => true,
      findGhostForInstanceId: () => null,
      modelRouteSources: () => ({}) as never,
    });
    const diagnose = vi.fn();
    const runner = createModelRequestPayloadRunner({
      control: () => host.getGhostRuntimePluginControl(),
      readSettings: () => pluginSettings.current,
      diagnose,
    });

    pluginSettings.current = {
      'will-model-request': [{ pluginId: 'fold-plugin', onFailure: 'skip-optimization' }],
    };
    expect(await runner.runPayload({
      sessionId: 'task',
      route: { agentKind: 'pi', providerId: 'p', model: 'm' },
      request: { model: 'm', messages: [{ role: 'user', content: 'history' }] },
    })).toEqual({ kind: 'degraded' });
    expect(log.warn.mock.calls.map(([event]) => event)).toEqual(['ghost control point screen failed']);
    expect(diagnose).not.toHaveBeenCalled();

    log.warn.mockClear();
    pluginSettings.current = {
      'will-model-request': [{ pluginId: 'fold-plugin', onFailure: 'allow' }],
    };
    expect(await runner.runPayload({
      sessionId: 'task',
      route: { agentKind: 'pi', providerId: 'p', model: 'm' },
      request: { model: 'm', messages: [{ role: 'user', content: 'history' }] },
    })).toEqual({ kind: 'unchanged' });
    expect(log.warn.mock.calls.map(([event]) => event)).toEqual(['ghost control point screen failed']);
    expect(diagnose).not.toHaveBeenCalled();
  });
});
