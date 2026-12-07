/**
 * Switching an existing task to or from a plugin engine (docs/plans/acp-plugin-bridge.md, phase 2).
 *
 * 测试价值
 * - 生产入口与可观察结果：maker:switch-session-agent 的业务体 performSessionAgentSwitch(登记意图与
 *   发送时 applyNow 提交)和发送前的 applyPendingAgentSwitchIfIdle；看落库字段、分隔条、交接说明、
 *   是否启动 / 续接原生会话，以及被拒绝的原因。
 * - 规则依据：2026-11-19 用户要求插件引擎与内置引擎在任务里一样能互相切换；插件引擎只在本机运行，
 *   不能导入别处的历史(总带完整交接)，插件停用时不能悄悄留在原引擎发送。
 * - 现有覆盖缺口：此前插件引擎任务的切换一律被拒绝，没有任何测试走过插件引擎参与的切换事务。
 * - 最小失败输入：内置任务切到插件引擎时把 'acp' 落成 'cc' / 续接 Claude 的原生会话 / 沿用 Fast；
 *   插件引擎任务切回内置引擎时把 acp-plugin: 来源留在内置任务上；IM 任务或停用的插件被放行；
 *   插件停用后发送仍在原引擎继续。
 * - tier：unit(依赖注入，与 sessionAgentSwitchHandler.test.ts 同一套 harness 形状)。
 */
import { describe, expect, it, vi } from 'vitest';
import { ACP_HANDOFF_MAX_UTF8_BYTES, estimateHandoffTokens } from '../agentHandoff';
import {
  getPluginEngineHandoffWindow,
  observePluginEngineContextWindow,
  resetPluginHarnessModelCacheForTests,
} from '../../maker-host/pluginEngineModelCache';
import { providerShareGuestPeer } from '@cindy/device-link';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context';
import { createBotModelRouteReconciler } from '../botModelRouteReconciler';
import { admitPluginEngineSwitchTarget } from '../pluginEngineSessionAdmission';

import {
  applyPendingAgentSwitchIfIdle,
  createPendingAgentSwitchRegistry,
  performSessionAgentSwitch,
  type AgentSwitchSessionRow,
  type MakerSessionAgentSwitchHandlerDeps,
} from '../sessionAgentSwitchHandler';

const ENGINE = 'acp-plugin:_ns__local__dsh-acp:dsh';

function makeRow(overrides: Partial<AgentSwitchSessionRow> = {}): AgentSwitchSessionRow {
  return {
    id: 's1',
    agentKind: 'cc',
    model: 'claude-fable-5',
    providerId: 'xd',
    status: 'active',
    remoteHostId: null,
    orcaRole: null,
    sdkSessionId: 'sdk-claude',
    source: 'desktop',
    permissionMode: 'acceptEdits',
    ...overrides,
  };
}

function makeDeps(row: AgentSwitchSessionRow, overrides: Partial<MakerSessionAgentSwitchHandlerDeps> = {}) {
  const pendingSwitches = createPendingAgentSwitchRegistry();
  const deps: MakerSessionAgentSwitchHandlerDeps = {
    getSessionRow: vi.fn(async () => row),
    getLiveSession: vi.fn(() => ({ isTurnRunning: () => false })),
    closeSession: vi.fn(async () => {}),
    listMessagesForHandoff: vi.fn(async () => [
      { role: 'user', content: '帮我改一下登录页', createdAt: 1 },
      { role: 'assistant', content: '已经改好了。', createdAt: 2 },
    ]),
    findParkedEngineSession: vi.fn(async () => null),
    applyAgentSwitchToDb: vi.fn(async () => {}),
    setSessionProvider: vi.fn(),
    insertBoundaryMessage: vi.fn(async () => 'boundary-1'),
    applyResumeFallbackAtomically: vi.fn(async () => {}),
    setPendingHandoff: vi.fn(),
    bootstrapSwitchedSession: vi.fn(async () => {}),
    withCloseSuppressed: vi.fn((_sessionId, fn) => fn()),
    assertModelRouteUsable: vi.fn(async () => undefined),
    // DSH 只提供它自己的模式与「全部允许」，deepseek-v4 有 low / high / max 三档。
    admitPluginEngineTarget: vi.fn((target) => ({
      model: target.model,
      effort: target.effort === 'high' || target.effort === 'max' ? target.effort : '',
      permissionMode: target.permissionMode === 'bypassPermissions' ? 'bypassPermissions' : 'default',
      engineName: 'DeepSeek Harness',
    })),
    describePluginEngine: vi.fn((providerId) => (providerId === ENGINE ? 'DeepSeek Harness' : null)),
    pendingSwitches,
    log: { info: vi.fn(), warn: vi.fn() },
    ...overrides,
  };
  return { deps, pendingSwitches };
}

it.each(['claude-code', 'acp'] as const)('admits saved permissions on the deferred switch target %s, not the temporary engine', async (targetAgentKind) => {
  const scheduledModelBaseline = JSON.stringify({
    scopeId: 'temporary', agentKind: 'claude-code', model: 'old-model', providerId: 'old-source',
    effort: null, fastMode: false, permissionMode: 'acceptEdits',
  });
  const row = makeRow({
    agentKind: 'acp', providerId: ENGINE, model: 'temporary-model', sdkSessionId: null,
    permissionMode: 'default', scheduledModelBaseline,
  });
  const { deps } = makeDeps(row, { resolveBuiltinPermissionMode: (_agent, mode) => mode });
  const providerId = targetAgentKind === 'acp' ? 'acp-plugin:_ns__local__other-acp:other' : 'chosen-source';
  await performSessionAgentSwitch(deps, {
    sessionId: row.id, targetAgentKind, providerId, model: 'chosen-model', applyNow: true,
    modelChoiceCommit: { expected: 'choice', binding: null },
  });
  expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith(row.id, expect.objectContaining({
    model: 'chosen-model', providerId, permissionMode: targetAgentKind === 'acp' ? 'default' : 'acceptEdits',
  }), { expected: 'choice', binding: null, scheduledBaseline: scheduledModelBaseline });
  expect(deps.assertModelRouteUsable).not.toHaveBeenCalledWith('claude-code', 'old-model', expect.anything(), expect.anything(), expect.anything());
  if (targetAgentKind === 'acp') {
    expect(deps.admitPluginEngineTarget).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'acceptEdits' }));
  }
});

describe('handoff budget when switching engines', () => {
  const model = 'fixture-model';
  // The shared builder must trim long history rather than only passing through a short fixture.
  const history = Array.from({ length: 48 }, (_, index) => ({
    role: 'user' as const, content: `[fixture:${index}] ${'文'.repeat(3950)}`, createdAt: index,
  }));

  async function switchWithHistory(
    targetAgentKind: 'acp' | 'codex',
    options: { windows?: number[]; nextInputChars?: number; observedProvider?: string;
      observedModel?: string; agentDeviceId?: string } = {},
  ): Promise<string> {
    resetPluginHarnessModelCacheForTests();
    const observe = observePluginEngineContextWindow(options.observedProvider ?? ENGINE);
    for (const size of options.windows ?? []) observe(options.observedModel ?? model, size);
    const row = makeRow();
    const { deps } = makeDeps(row, {
      listMessagesForHandoff: async () => history,
      resolveLocalPluginHandoffWindow: getPluginEngineHandoffWindow,
      resolveHandoffWindow: async () => 100_000,
      admitRemotePluginEngineTarget: async (_device, target) => ({
        model: target.model, effort: '', permissionMode: 'default', engineName: 'Fixture engine',
      }),
    });
    await performSessionAgentSwitch(deps, {
      sessionId: row.id,
      targetAgentKind,
      model,
      providerId: targetAgentKind === 'acp' ? ENGINE : 'fixture-provider',
      agentDeviceId: options.agentDeviceId,
    });
    await applyPendingAgentSwitchIfIdle(deps, row.id, { nextInputChars: options.nextInputChars });
    const handoff = vi.mocked(deps.setPendingHandoff).mock.calls.at(-1)?.[1];
    expect(handoff).toBeTruthy();
    return handoff!;
  }

  it.each([
    { name: 'reported million-token window', target: 'acp', windows: [1_000_000], min: 90_000, cap: 100_000 },
    { name: 'latest valid report and next input reserve', target: 'acp',
      windows: [1_000_000, 100_000, 4_000_001], nextInputChars: 40_000, min: 20_000, cap: 25_000 },
    { name: 'unchanged built-in path', target: 'codex',
      windows: [1_000_000], nextInputChars: 40_000, min: 26_000, cap: 30_000 },
  ] satisfies Array<{ name: string; target: 'acp' | 'codex'; windows: number[];
    nextInputChars?: number; min: number; cap: number }>)('uses the expected budget: $name', async (example) => {
    const text = await switchWithHistory(example.target, example);
    expect(estimateHandoffTokens(text)).toBeGreaterThan(example.min);
    expect(estimateHandoffTokens(text)).toBeLessThanOrEqual(example.cap);
  });

  it.each([
    { name: 'no report' },
    { name: 'zero', windows: [0] },
    { name: 'negative', windows: [-1] },
    { name: 'non-finite', windows: [Infinity, NaN] },
    { name: 'overlarge', windows: [4_000_001] },
    { name: 'another model', windows: [1_000_000], observedModel: 'other-model' },
    { name: 'another provider', windows: [1_000_000], observedProvider: 'acp-plugin:fixture:other' },
    { name: 'remote target', windows: [1_000_000], agentDeviceId: 'fixture-remote' },
    { name: 'shared target', windows: [1_000_000], agentDeviceId: 'share:fixture' },
  ])('keeps the 16,000-character fallback: $name', async (example) => {
    const text = await switchWithHistory('acp', example);
    expect(text.length).toBeGreaterThan(12_000);
    expect(text.length).toBeLessThanOrEqual(16_000);
  });

  it('caps Antigravity agy handoffs to ACP_HANDOFF_MAX_UTF8_BYTES even with a 1M token window', async () => {
    const agyProvider = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    resetPluginHarnessModelCacheForTests();
    observePluginEngineContextWindow(agyProvider)('gemini-4-neon', 1_000_000);
    const row = makeRow();
    const { deps } = makeDeps(row, {
      listMessagesForHandoff: async () => history,
      resolveLocalPluginHandoffWindow: getPluginEngineHandoffWindow,
      admitPluginEngineTarget: (target) => ({
        model: target.model,
        effort: 'high',
        permissionMode: 'default',
        engineName: 'Antigravity',
      }),
    });
    await performSessionAgentSwitch(deps, {
      sessionId: row.id,
      targetAgentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: agyProvider,
    });
    await applyPendingAgentSwitchIfIdle(deps, row.id);
    const handoff = vi.mocked(deps.setPendingHandoff).mock.calls.at(-1)?.[1];
    expect(handoff).toBeTruthy();
    expect(Buffer.byteLength(handoff!, 'utf8')).toBeLessThanOrEqual(ACP_HANDOFF_MAX_UTF8_BYTES);
    expect(handoff!.trimEnd().endsWith("== End of handoff note; the user's new message follows ==")).toBe(true);
  });
});

describe('switching a task onto a plugin engine', () => {
  // #15423 / r4808972959, unit: real deferred cross-engine switch and plugin
  // admission, then the next send's companion admission after clearing intent.
  // Same-engine ACP coverage never sees pending effort=null versus stored ''.
  it('retains a landed companion ACP choice without reasoning levels on the next send', async () => {
    const row = { ...makeRow({ source: 'bot' }), effort: 'high', fastMode: false };
    const engine: Parameters<typeof admitPluginEngineSwitchTarget>[1][number] = {
      key: '_root__fixture:engine', providerId: 'acp-plugin:_root__fixture:engine',
      ghostId: '_root__fixture', harnessId: 'engine', name: 'Fixture', availability: { state: 'available' },
      models: [{ id: 'chosen', displayName: 'Chosen', efforts: [] }],
      permissionModes: [{ id: 'default', displayName: 'Default' }], defaultPermissionMode: 'default',
    };
    const { deps, pendingSwitches } = makeDeps(row, {
      admitPluginEngineTarget: target => admitPluginEngineSwitchTarget(target, [engine]),
      applyAgentSwitchToDb: async (_id, patch) => { Object.assign(row, patch); },
    });
    const saved = new Map<string, string>();
    const botDeps: Parameters<typeof createBotModelRouteReconciler>[0] = {
      ownerEpoch: () => 'fixture-owner',
      read: async () => {
        const intent = pendingSwitches.get(row.id);
        return { chain: [], followsCindyDefault: true, hasRuntimeOverride: !!intent, hasTaskChoice: !!intent,
          current: { agentKind: row.agentKind === 'acp' ? 'acp' : 'claude-code', model: row.model!,
            providerId: row.providerId ?? null, effort: row.effort ?? null, fastMode: false },
          next: intent ? { agentKind: intent.targetAgentKind, model: intent.model,
            providerId: intent.providerId ?? null, effort: intent.effort ?? null, fastMode: intent.fastMode ?? false } : undefined };
      },
      apply: async () => { throw new Error('must not rewrite companion defaults'); },
      applied: { get: async id => saved.get(id), set: async (id, key) => { saved.set(id, key); } },
    };
    const reconcile = createBotModelRouteReconciler(botDeps);
    deps.onUserRouteSelectionLanded = id => reconcile.acceptTaskChoice(id);
    await performSessionAgentSwitch(deps, {
      sessionId: row.id, targetAgentKind: 'acp', model: 'chosen', providerId: engine.providerId,
    });
    expect(pendingSwitches.get(row.id)?.effort).toBeUndefined();
    await reconcile.acceptTaskChoice(row.id);
    expect(saved.size).toBe(0); // Staging must not authorize the old builtin route.
    await reconcile(row.id, true);
    await applyPendingAgentSwitchIfIdle(deps, row.id);
    expect(row).toMatchObject({ agentKind: 'acp', model: 'chosen', providerId: engine.providerId, effort: '' });
    expect(pendingSwitches.get(row.id)).toBeUndefined();
    await expect(reconcile(row.id, true)).resolves.toBeUndefined();
    await expect(createBotModelRouteReconciler(botDeps)(row.id, true)).resolves.toBeUndefined();
  });

  // #12397: a finished, separate automation task keeps its conversation and
  // hands it to the selected plugin on the next manual send. Unit, same harness.
  it.each([false, true])('applies a local plugin selection on next send from a completed automation (remote=%s)', async (remote) => {
    const { deps, pendingSwitches } = makeDeps(makeRow({ source: 'scheduler' }), {
      canSwitchCompletedAutomationSession: vi.fn(async () => true),
    });
    const staged = await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE,
      localWindowRequest: true,
    });

    expect(staged).toMatchObject({ deferred: true, agentKind: 'acp' });
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    const send = () => applyPendingAgentSwitchIfIdle(deps, 's1');
    await (remote ? runDeviceLinkInvokeContext({ controllerDeviceId: 'my-device', channel: 'maker:send' }, send) : send());
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentKind: 'acp', providerId: ENGINE, model: 'deepseek-v4', sdkSessionId: null,
    }));
    expect(deps.setPendingHandoff).toHaveBeenCalledWith('s1', expect.stringContaining('DeepSeek Harness'), undefined);
    expect(pendingSwitches.get('s1')).toBeUndefined();
  });

  // #12397: deleting a schedule can remove the run while keeping its task.
  it('can return a kept automation task to a builtin after its run is gone', async () => {
    const { deps } = makeDeps(makeRow({ source: 'scheduler', agentKind: 'acp', providerId: ENGINE }), {
      canSwitchCompletedAutomationSession: vi.fn(async (_sessionId, returningToBuiltin) => returningToBuiltin),
    });
    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'claude-code', model: 'claude-fable-5', localWindowRequest: true,
    });
    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentKind: 'cc', providerId: null, model: 'claude-fable-5',
    }));
  });

  // #12397: at the production pre-send entry, a stale builtin route must
  // reject the send and retain the choice. The success case above cannot
  // detect fallback to the old plugin. Unit input: disable the selected
  // provider after staging a switch from a completed automation's plugin.
  it('blocks a manual automation send when the selected builtin route becomes unavailable', async () => {
    const { deps, pendingSwitches } = makeDeps(makeRow({ source: 'scheduler', agentKind: 'acp', providerId: ENGINE }), {
      canSwitchCompletedAutomationSession: vi.fn(async (_sessionId, returningToBuiltin) => returningToBuiltin),
    });
    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'claude-code', model: 'claude-fable-5', providerId: 'xd',
      localWindowRequest: true,
    });
    const routeError = new Error('Selected provider is disabled');
    vi.mocked(deps.assertModelRouteUsable!).mockRejectedValueOnce(routeError);

    await expect(applyPendingAgentSwitchIfIdle(deps, 's1')).rejects.toBe(routeError);
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    expect(pendingSwitches.get('s1')).toMatchObject({ targetAgentKind: 'claude-code', providerId: 'xd' });
  });

  // 2026-11-27: bound scheduler tasks are open for plugin engine switches just like built-in
  // engines, so a staged plugin choice applies on the next scheduled send instead of refusing.
  it('applies a staged plugin choice on the next scheduled send from a scheduler task', async () => {
    const { deps, pendingSwitches } = makeDeps(makeRow({ source: 'scheduler' }));
    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'default', providerId: ENGINE,
    });

    await applyPendingAgentSwitchIfIdle(deps, 's1', { scheduled: true });
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentKind: 'acp', providerId: ENGINE, model: 'default', sdkSessionId: null,
    }));
    expect(pendingSwitches.get('s1')).toBeUndefined();
  });

  // #12397: a persistent automation that uses its task's model should
  // continue applying any staged builtin-to-builtin choice on its next send.
  it('applies a builtin engine choice on the next scheduled send from a bound task', async () => {
    const { deps, pendingSwitches } = makeDeps(makeRow({ source: 'scheduler' }));
    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'codex', model: 'gpt-5.4', localWindowRequest: true,
    });

    await applyPendingAgentSwitchIfIdle(deps, 's1', { scheduled: true });
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentKind: 'codex', model: 'gpt-5.4',
    }));
    expect(pendingSwitches.get('s1')).toBeUndefined();
  });

  // #13003: scheduledModelScope temporarily switches a standalone scheduler-created
  // task (e.g. a PR opened inside an Antigravity automation run) to an explicit PR
  // follow-up model and restores its original plugin engine before the next send.
  it('allows main-internal scheduledModelSwitch to switch and restore a scheduler-created plugin task', async () => {
    const schedulerRow = makeRow({ source: 'scheduler', agentKind: 'acp', providerId: ENGINE, model: 'deepseek-v4', sdkSessionId: null });
    const { deps } = makeDeps(schedulerRow);

    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai',
      applyNow: true, configStaged: true, scheduledModelSwitch: true,
    });
    expect(deps.applyAgentSwitchToDb).toHaveBeenLastCalledWith('s1', expect.objectContaining({
      agentKind: 'codex', model: 'gpt-5.4', providerId: 'openai',
    }));

    Object.assign(schedulerRow, { agentKind: 'codex', model: 'gpt-5.4', providerId: 'openai', sdkSessionId: 'sdk-codex' });
    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE,
      applyNow: true, configStaged: true, scheduledModelSwitch: true,
    });
    expect(deps.applyAgentSwitchToDb).toHaveBeenLastCalledWith('s1', expect.objectContaining({
      agentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE, sdkSessionId: null,
    }));
  });

  it('stages the choice, then commits it as the plugin engine with a full handoff and no native resume', async () => {
    const { deps, pendingSwitches } = makeDeps(makeRow());
    const staged = await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE, effort: 'high', fastMode: true,
    });
    expect(staged).toMatchObject({ deferred: true, agentKind: 'acp' });
    expect(pendingSwitches.get('s1')).toMatchObject({ targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE });
    // Staging never touches the task or the built-in catalog check.
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    expect(deps.assertModelRouteUsable).not.toHaveBeenCalled();

    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE, effort: 'high', fastMode: true,
      applyNow: true,
    });
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', {
      agentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE, sdkSessionId: null,
      effort: 'high', fastMode: false, permissionMode: 'default',
    });
    // A plugin engine cannot import Cindy's history or resume an earlier native session.
    expect(deps.findParkedEngineSession).not.toHaveBeenCalled();
    expect(deps.bootstrapSwitchedSession).not.toHaveBeenCalled();
    expect(deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({
      fromAgentKind: 'cc', toAgentKind: 'acp', toProviderId: ENGINE, toEngineName: 'DeepSeek Harness',
      fromSdkSessionId: 'sdk-claude', resumed: false,
    }));
    const handoff = vi.mocked(deps.setPendingHandoff).mock.calls[0]?.[1] ?? '';
    expect(handoff).toContain('DeepSeek Harness');
    expect(handoff).toContain('帮我改一下登录页');
  });

  // 2026-11-27 regression: side-chat sessions were excluded from plugin-engine switches, blocking
  // switching a side chat onto a plugin engine or switching a plugin-engine side chat back to a
  // built-in engine. Coverage gap: source tests only covered desktop/bot/scheduler/feishu. Minimal
  // failing input: row.source === 'side-chat' switching cc -> acp and acp -> pi. Tier: unit.
  it('allows a side-chat session to switch onto a plugin engine and back to a built-in engine', async () => {
    const toPlugin = makeDeps(makeRow({ source: 'side-chat', agentKind: 'cc' }));
    await performSessionAgentSwitch(toPlugin.deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE,
    });
    expect(toPlugin.pendingSwitches.get('s1')).toMatchObject({
      targetAgentKind: 'acp', providerId: ENGINE, model: 'deepseek-v4',
    });

    const toBuiltin = makeDeps(makeRow({
      source: 'side-chat', agentKind: 'acp', providerId: ENGINE, model: 'deepseek-v4',
    }));
    await performSessionAgentSwitch(toBuiltin.deps, {
      sessionId: 's1', targetAgentKind: 'pi', model: 'glm-5', providerId: 'xd',
    });
    expect(toBuiltin.pendingSwitches.get('s1')).toMatchObject({
      targetAgentKind: 'pi', providerId: 'xd', model: 'glm-5',
    });
  });

  // 2026-11-27: plugin engines are open across IM (Telegram/Feishu/X/Discord hook), Orca
  // collaboration, scheduler, and learn tasks just like built-in engines, while review tasks,
  // SSH workspaces, and shared-task guests stay fail-closed.
  it.each([
    { name: 'a Telegram IM task', row: { source: 'telegram' } },
    { name: 'a Feishu IM task', row: { source: 'feishu' } },
    { name: 'a collaboration lead', row: { orcaRole: 'lead' as const } },
    { name: 'a collaboration worker', row: { orcaRole: 'worker' as const } },
    { name: 'a scheduler task', row: { source: 'scheduler' } },
    { name: 'a learn task', row: { source: 'learn' } },
  ])('stages and commits switching $name onto a plugin engine', async ({ row }) => {
    const { deps, pendingSwitches } = makeDeps(makeRow(row));
    const staged = await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE,
    });
    expect(staged).toMatchObject({ deferred: true, agentKind: 'acp' });
    expect(pendingSwitches.get('s1')).toMatchObject({ targetAgentKind: 'acp', providerId: ENGINE });

    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentKind: 'acp', providerId: ENGINE, model: 'deepseek-v4', sdkSessionId: null,
    }));
    expect(pendingSwitches.get('s1')).toBeUndefined();
  });

  // 回归：IM / 官方 hook 会话支持切换本机与远程插件引擎。
  it.each([
    { source: 'x', agentDeviceId: 'mini' },
    { source: 'feishu', agentDeviceId: null },
    { source: 'telegram', agentDeviceId: null },
    { source: 'discord-hook', agentDeviceId: 'mini' },
  ])('allows $source task to switch onto a plugin engine (device=$agentDeviceId)', async ({ source, agentDeviceId }) => {
    const admitRemotePluginEngineTarget = vi.fn(async () => ({
      model: 'gemini-4-neon', effort: 'high', permissionMode: 'default', engineName: 'Antigravity',
    }));
    const { deps, pendingSwitches } = makeDeps(makeRow({ source }), { admitRemotePluginEngineTarget });
    const staged = await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: ENGINE,
      ...(agentDeviceId ? { agentDeviceId } : {}),
    });
    expect(staged).toMatchObject({ deferred: true, agentKind: 'acp', model: 'gemini-4-neon' });
    expect(pendingSwitches.get('s1')).toMatchObject({
      targetAgentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: ENGINE,
      ...(agentDeviceId ? { targetAgentDeviceId: agentDeviceId } : {}),
    });
  });

  it.each([
    { name: 'a review task', row: { source: 'review' }, code: 'UNSUPPORTED_CAPABILITY' },
    { name: 'an SSH task', row: { remoteHostId: 'ssh-host' }, code: 'SSH_HARNESS_SWITCH_UNSUPPORTED' },
  ])('still refuses $name before staging anything', async ({ row, code }) => {
    const { deps, pendingSwitches } = makeDeps(makeRow(row));
    await expect(performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'default', providerId: ENGINE,
    })).rejects.toThrow(`[${code}]`);
    expect(pendingSwitches.get('s1')).toBeUndefined();
    expect(deps.admitPluginEngineTarget).not.toHaveBeenCalled();
  });

  it('allows a plugin task (source=plugin) to switch to and from a plugin engine', async () => {
    const toAcp = makeDeps(makeRow({ source: 'plugin' }));
    const stagedToAcp = await performSessionAgentSwitch(toAcp.deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE, runtimeSource: 'agent',
    });
    expect(stagedToAcp).toMatchObject({ deferred: true, agentKind: 'acp' });
    expect(toAcp.pendingSwitches.get('s1')).toMatchObject({
      targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE, runtimeSource: 'agent',
    });

    const fromAcp = makeDeps(makeRow({ source: 'plugin', agentKind: 'acp', providerId: ENGINE, model: 'deepseek-v4' }));
    const stagedToBuiltin = await performSessionAgentSwitch(fromAcp.deps, {
      sessionId: 's1', targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai', runtimeSource: 'agent',
    });
    expect(stagedToBuiltin).toMatchObject({ deferred: true, agentKind: 'codex' });
    expect(fromAcp.pendingSwitches.get('s1')).toMatchObject({
      targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai', runtimeSource: 'agent',
    });
  });

  it('refuses an engine whose plugin was turned off, and blocks the send instead of staying on the old engine', async () => {
    let pluginEnabled = true;
    const { deps, pendingSwitches } = makeDeps(makeRow(), {
      admitPluginEngineTarget: vi.fn((target) => {
        if (!pluginEnabled) throw new Error('提供这个引擎的插件已停用或卸载。请重新选择模型。');
        return { model: target.model, effort: '', permissionMode: 'default', engineName: 'DeepSeek Harness' };
      }),
    });
    await performSessionAgentSwitch(deps, { sessionId: 's1', targetAgentKind: 'acp', model: 'default', providerId: ENGINE });
    pluginEnabled = false;
    await expect(applyPendingAgentSwitchIfIdle(deps, 's1')).rejects.toThrow('插件已停用');
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    // The choice stays so the user can pick again; nothing was sent on Claude Code meanwhile.
    expect(pendingSwitches.get('s1')).toMatchObject({ targetAgentKind: 'acp' });
  });

  // 2026-11-19 用户反馈：供应商组按额度把任务的 Agent 挪到另一台电脑后，列表里就选不到插件引擎了。
  // 插件引擎只在任务所在电脑运行，切过去就是把 Agent 换回这台(与内置引擎之间换电脑同一套交接)；
  // 点名另一台电脑仍拒绝。最小失败输入：agentDeviceId=mini 的任务切到插件引擎；请求带 agentDeviceId。
  it('brings the Agent back to this computer when it ran on another one', async () => {
    const { deps, pendingSwitches } = makeDeps(makeRow({ agentDeviceId: 'mini' }));
    await performSessionAgentSwitch(deps, { sessionId: 's1', targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE });
    expect(pendingSwitches.get('s1')).toMatchObject({ targetAgentKind: 'acp', targetAgentDeviceId: null });

    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE, applyNow: true,
    });
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentKind: 'acp', providerId: ENGINE, sdkSessionId: null, agentDeviceId: null,
    }));
    expect(deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({
      fromAgentKind: 'cc', toAgentKind: 'acp', fromAgentDeviceId: 'mini', toAgentDeviceId: null,
    }));
  });

  // 生产入口与可观察结果：performSessionAgentSwitch 登记远程位置，applyPendingAgentSwitchIfIdle 按该电脑的目录落库。
  // 依据：2026-11-20 用户反馈普通任务用其他供应商模型创建后，模型列表也应能看到并切到同账号远程插件引擎。
  // 覆盖缺口：此前普通任务带 agentDeviceId 切到 acp 一律被 PRECONDITION_FAILED 拒绝；且从同一台电脑的内置模型切到同机插件引擎时因 agentDeviceChanges=false 丢失 targetAgentDeviceId。
  // 最小失败输入与 tier：unit，agentDeviceId='mini' 的 Claude 会话切到 agentDeviceId='mini' 的插件引擎并执行 applyPendingAgentSwitchIfIdle。
  it.each([null, 'mini'])('switches from an ordinary provider on %s to the offered engine on mini', async (agentDeviceId) => {
    const REMOTE_ENGINE = 'acp-plugin:_ns__local__agy-acp:agy';
    const admitRemotePluginEngineTarget = vi.fn(async (_deviceId: string, target: { model: string }) => ({
      model: target.model,
      effort: 'high',
      permissionMode: 'default',
      engineName: 'Antigravity',
    }));
    const row = makeRow({ agentKind: 'cc', model: 'claude-opus-5-5', providerId: 'anthropic', agentDeviceId });
    const { deps, pendingSwitches } = makeDeps(row, { admitRemotePluginEngineTarget });

    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'gemini-3-pro', providerId: REMOTE_ENGINE, agentDeviceId: 'mini',
    });
    expect(admitRemotePluginEngineTarget).toHaveBeenCalledWith('mini', expect.objectContaining({ providerId: REMOTE_ENGINE, model: 'gemini-3-pro' }));
    expect(pendingSwitches.get('s1')).toMatchObject({
      targetAgentKind: 'acp', providerId: REMOTE_ENGINE, model: 'gemini-3-pro', targetAgentDeviceId: 'mini',
    });

    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(deps.admitPluginEngineTarget).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).toHaveBeenLastCalledWith('s1', expect.objectContaining({
      agentKind: 'acp', providerId: REMOTE_ENGINE, model: 'gemini-3-pro', sdkSessionId: null,
      ...(agentDeviceId !== 'mini' ? { agentDeviceId: 'mini' } : {}),
    }));
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalledWith('s1', expect.objectContaining({ agentDeviceId: null }));
    expect(pendingSwitches.get('s1')).toBeUndefined();
  });

  // 测试价值
  // - 生产入口与可观察结果：performSessionAgentSwitch / applyPendingAgentSwitchIfIdle 提交切到插件引擎(acp)时
  //   清除旧的供应商组绑定；仅登记意图或准入失败时不动绑定，DB 已提交后清绑定失败不推翻切换。
  // - Bug／规则依据：2026-11-28 实机反馈（供应商组任务切到远程 Antigravity 因旧绑定未清导致远程 open
  //   带 groupAssigned: true 被拒）；docs/product-rules/provider-groups.md §6、docs/dev-rules/acp-plugin-harness.md。
  // - 现有覆盖缺口：已有用例只验证切入组时的 commitBinding，未覆盖切到插件引擎时清除既有组绑定。
  // - 最小失败输入：内置任务(cc on mini)切到本地或远程插件引擎(acp)并提交。
  // - tier：unit（与本文件同 harness 依赖注入）。
  it.each([
    { label: 'local plugin engine', targetDeviceId: undefined, failClear: false },
    { label: 'remote plugin engine', targetDeviceId: 'studio', failClear: false },
    { label: 'binding clear failure after DB commit', targetDeviceId: 'studio', failClear: true },
  ])('clears stale provider-group binding only after committing switch to $label', async ({ targetDeviceId, failClear }) => {
    const order: string[] = [];
    const clearProviderGroupBinding = vi.fn(async () => {
      order.push('clear');
      if (failClear) throw new Error('binding file lock timeout');
    });
    const admitRemotePluginEngineTarget = vi.fn(async () => ({
      model: 'gemini-4-neon',
      effort: 'high',
      permissionMode: 'default',
      engineName: 'Antigravity',
    }));
    const { deps } = makeDeps(makeRow({ agentDeviceId: 'mini', providerId: 'anthropic' }), {
      clearProviderGroupBinding,
      ...(targetDeviceId ? { admitRemotePluginEngineTarget } : {}),
      applyAgentSwitchToDb: vi.fn(async () => {
        order.push('db');
      }),
    });

    // Staging intent must not clear the binding before the switch actually commits.
    await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'acp',
      model: targetDeviceId ? 'gemini-4-neon' : 'deepseek-v4',
      providerId: ENGINE,
      ...(targetDeviceId ? { agentDeviceId: targetDeviceId } : {}),
    });
    expect(clearProviderGroupBinding).not.toHaveBeenCalled();

    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(clearProviderGroupBinding).toHaveBeenCalledTimes(1);
    expect(clearProviderGroupBinding).toHaveBeenCalledWith('s1');
    expect(order).toEqual(['db', 'clear']);
    if (failClear) {
      expect(deps.log.warn).toHaveBeenCalledWith(
        'agent-switch: provider group binding clear failed after switch committed',
        expect.objectContaining({ sessionId: 's1' }),
      );
    }
  });

  it('switches to a shared plugin engine via remote admission, while rejecting raw wire peers or unwired remote targets', async () => {
    const admitRemotePluginEngineTarget = vi.fn(async () => ({
      model: 'deepseek-v4', effort: 'high', permissionMode: 'default', engineName: 'DeepSeek Harness',
    }));
    const { deps, pendingSwitches } = makeDeps(makeRow(), { admitRemotePluginEngineTarget });
    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE, agentDeviceId: 'share:s1',
    });
    expect(admitRemotePluginEngineTarget).toHaveBeenCalledWith('share:s1', expect.objectContaining({ providerId: ENGINE, model: 'deepseek-v4' }));
    expect(pendingSwitches.get('s1')).toMatchObject({
      targetAgentKind: 'acp', providerId: ENGINE, model: 'deepseek-v4', targetAgentDeviceId: 'share:s1',
    });
    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(deps.admitPluginEngineTarget).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).toHaveBeenLastCalledWith('s1', expect.objectContaining({
      agentKind: 'acp', providerId: ENGINE, model: 'deepseek-v4', agentDeviceId: 'share:s1', sdkSessionId: null,
    }));

    // Raw wire peers are never valid task agentDeviceId targets (rejected at parameter validation).
    admitRemotePluginEngineTarget.mockClear();
    await expect(performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'default', providerId: ENGINE,
      agentDeviceId: providerShareGuestPeer('s1', 'm1', 'd1'),
    })).rejects.toThrow('[INVALID_PARAMS]');
    expect(admitRemotePluginEngineTarget).not.toHaveBeenCalled();

    // Without remote admission wired, targeting another computer or share is refused.
    const { deps: noRemoteDeps, pendingSwitches: noRemotePending } = makeDeps(makeRow());
    await expect(performSessionAgentSwitch(noRemoteDeps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'default', providerId: ENGINE, agentDeviceId: 'mini',
    })).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(noRemotePending.get('s1')).toBeUndefined();
  });

  it('leaves the ordinary route and the intent intact when the execution computer stops offering the engine before send', async () => {
    const admitRemotePluginEngineTarget = vi.fn()
      .mockResolvedValueOnce({ model: 'default', effort: '', permissionMode: 'ask', engineName: 'DSH' })
      .mockRejectedValueOnce(new Error('engine disabled'));
    const { deps, pendingSwitches } = makeDeps(makeRow(), { admitRemotePluginEngineTarget });
    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'default', providerId: ENGINE, agentDeviceId: 'mini',
    });

    await expect(applyPendingAgentSwitchIfIdle(deps, 's1')).rejects.toThrow('engine disabled');
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    expect(pendingSwitches.get('s1')).toMatchObject({ targetAgentKind: 'acp', targetAgentDeviceId: 'mini' });
  });

  it('needs the engine identity', async () => {
    const { deps } = makeDeps(makeRow());
    await expect(performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'default', providerId: 'xd',
    })).rejects.toThrow('[INVALID_PARAMS]');
  });
});

describe('switching a plugin-engine task back to a built-in engine', () => {
  const pluginRow = () => makeRow({
    agentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE, sdkSessionId: 'acp-session', permissionMode: 'default',
  });

  it('does not keep the plugin engine as the built-in source and resumes the parked built-in session', async () => {
    const { deps } = makeDeps(pluginRow(), {
      findParkedEngineSession: vi.fn(async () => ({ sdkSessionId: 'sdk-claude', watermarkCreatedAt: 1, watermarkRowid: 1 })),
    });
    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'claude-code', model: 'claude-fable-5', applyNow: true,
    });
    expect(deps.findParkedEngineSession).toHaveBeenCalledWith('s1', 'cc', null);
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentKind: 'cc', model: 'claude-fable-5', providerId: null, sdkSessionId: 'sdk-claude',
    }));
    expect(deps.setSessionProvider).toHaveBeenCalledWith('s1', null);
    expect(deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({
      fromAgentKind: 'acp', toAgentKind: 'cc', fromEngineName: 'DeepSeek Harness', fromProviderId: ENGINE,
    }));
    // The parked Claude Code session is resumed eagerly so a stale binding falls back in the same switch.
    expect(deps.bootstrapSwitchedSession).toHaveBeenCalled();
  });

  // 同一次反馈的另一半：插件引擎任务里选供应商组 / 另一台电脑上的内置模型曾被「插件引擎只在本机」拒绝。
  // 目标是内置引擎，按内置引擎换电脑裁决。最小失败输入：acp 任务切到 agentDeviceId=mini 的 Claude Code。
  it('can move to a built-in engine on another computer', async () => {
    const assertAgentDeviceRouteUsable = vi.fn(async () => 200_000);
    const { deps, pendingSwitches } = makeDeps(pluginRow(), { assertAgentDeviceRouteUsable });
    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'claude-code', model: 'claude-fable-5', providerId: 'anthropic', agentDeviceId: 'mini',
    });
    expect(assertAgentDeviceRouteUsable).toHaveBeenCalledWith('mini', 'claude-code', 'claude-fable-5', 'anthropic');
    expect(pendingSwitches.get('s1')).toMatchObject({ targetAgentKind: 'claude-code', targetAgentDeviceId: 'mini' });
  });

  it('treats picking its own engine as cancelling a staged switch, without a built-in model selection', async () => {
    const selectSameAgentModel = vi.fn(async () => ({ deferred: true }));
    const { deps, pendingSwitches } = makeDeps(pluginRow(), { selectSameAgentModel });
    await performSessionAgentSwitch(deps, { sessionId: 's1', targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null });
    expect(pendingSwitches.get('s1')).toMatchObject({ targetAgentKind: 'codex' });

    const result = await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE,
    });
    expect(result).toMatchObject({ switched: false });
    expect(pendingSwitches.get('s1')).toBeUndefined();
    expect(selectSameAgentModel).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
  });

  // 第三期(2026-11-20)：任务可以建在另一台电脑的插件引擎上。在这种任务里再选它自己的引擎(不点名位置)是原地
  // 选择，不是「换回本机」：旧逻辑会把位置改成本机，本机恰好也装了同一个插件时 Agent 被悄悄挪走，没装时报
  // 「插件已停用或卸载」。最小失败输入：agentDeviceId=mini 的插件引擎任务，选同一个引擎、不带 agentDeviceId。
  it('keeps a task on its engine of another computer when that same engine is picked again', async () => {
    const { deps, pendingSwitches } = makeDeps({ ...pluginRow(), agentDeviceId: 'mini' });
    const result = await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE, applyNow: true,
    });
    expect(result).toMatchObject({ switched: false });
    expect(pendingSwitches.get('s1')).toBeUndefined();
    // This computer's engines are not consulted, and nothing moves the Agent.
    expect(deps.admitPluginEngineTarget).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    expect(deps.insertBoundaryMessage).not.toHaveBeenCalled();
  });

  // Unit, real switch handler: a companion on a shared plugin keeps the active
  // source when selected again, even if a different engine was queued earlier.
  it('clears an older switch when reselecting the current shared companion engine', async () => {
    const agentDeviceId = 'share:friend';
    const { deps, pendingSwitches } = makeDeps({ ...pluginRow(), source: 'bot', agentDeviceId });
    pendingSwitches.set('s1', { targetAgentKind: 'codex', model: 'other-model', providerId: null });

    const result = await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE, agentDeviceId,
      configStaged: true,
    });

    expect(result).toMatchObject({ switched: false, sameEngineRevision: expect.any(Number) });
    expect(pendingSwitches.get('s1')).toBeUndefined();
    expect(deps.admitPluginEngineTarget).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
  });

  // #13866: assertions for explicit efforts missed the empty default returned by
  // ACP admission. The persisted route must clear the old model's effort. Tier: unit.
  it('replaces the previous effort with the remote plugin engine default at switch commit', async () => {
    const row = { ...makeRow(), effort: 'high' };
    const { deps } = makeDeps(row, {
      admitRemotePluginEngineTarget: async (_deviceId, target) => ({
        model: target.model, effort: '', permissionMode: 'default', engineName: 'Remote Engine',
      }),
    });
    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'default', providerId: ENGINE,
      agentDeviceId: 'mini', applyNow: true,
    });
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentKind: 'acp', agentDeviceId: 'mini', model: 'default', effort: '',
    }));
  });

  // A saved companion model must switch the existing chat across host, remote and shared plugin engines, discarding the previous SDK session.
  it('runs the chosen host, remote and shared plugins on a companion chat', async () => {
    const OTHER_ENGINE = 'acp-plugin:alternate:engine';
    const botRow = makeRow({ source: 'bot', agentKind: 'pi', model: 'glm-5', providerId: 'xd' });
    const admitRemotePluginEngineTarget = vi.fn(async (_deviceId: string, target: { model: string }) => ({
      model: target.model, effort: '', permissionMode: 'default', engineName: 'Remote Engine',
    }));
    const { deps } = makeDeps(botRow, { admitRemotePluginEngineTarget });

    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE, applyNow: true,
    });
    expect(deps.applyAgentSwitchToDb).toHaveBeenLastCalledWith('s1', expect.objectContaining({
      agentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE, sdkSessionId: null,
    }));

    Object.assign(botRow, { agentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE, sdkSessionId: 'acp-1' });
    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'second-model', providerId: OTHER_ENGINE, agentDeviceId: 'share:friend', applyNow: true,
    });
    expect(deps.admitRemotePluginEngineTarget).toHaveBeenCalledWith('share:friend', expect.objectContaining({
      providerId: OTHER_ENGINE, model: 'second-model',
    }));
    expect(deps.applyAgentSwitchToDb).toHaveBeenLastCalledWith('s1', expect.objectContaining({
      agentKind: 'acp', model: 'second-model', providerId: OTHER_ENGINE, agentDeviceId: 'share:friend', sdkSessionId: null,
    }));

    Object.assign(botRow, { agentKind: 'acp', model: 'second-model', providerId: OTHER_ENGINE, agentDeviceId: 'share:friend', sdkSessionId: 'acp-2' });
    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'second-model', providerId: OTHER_ENGINE, agentDeviceId: null, applyNow: true,
    });
    expect(deps.applyAgentSwitchToDb).toHaveBeenLastCalledWith('s1', expect.objectContaining({
      agentKind: 'acp', model: 'second-model', providerId: OTHER_ENGINE, agentDeviceId: null, sdkSessionId: null,
    }));
  });

  // 测试价值
  // - 生产入口与可观察结果：performSessionAgentSwitch 在任务处于定时任务临时覆盖期间
  //   （DB 行是临时 codex，scheduledModelBaseline 指向原 acp 插件引擎，含本机与远端位置）
  //   用户切回所见插件引擎时，应撤销此前登记的跨引擎切换意图并返回 sameEngineRevision，
  //   不再重复登记新的 acp 切换意图；存在 pendingBotProfileVersion 时不误判为临时覆盖基线。
  // - Bug／规则依据：2026-12-03 线上回归（定时任务临时切到 codex 后，acp 任务改模型/思考强度报错）。
  // - 现有覆盖缺口：此前用例只测 row.agentKind === 'acp'，未覆盖 row.agentKind !== 'acp' 但
  //   scheduledModelBaseline.agentKind === 'acp' 的投影一致场景。
  // - 最小失败输入：row.agentKind='codex' + scheduledModelBaseline(agentKind='acp', providerId=ENGINE)，
  //   先登记一个待切意图，再调用 performSessionAgentSwitch 选回 ENGINE。
  // - tier：unit（沿用本文件 harness）。
  it.each([null, 'mini'] as const)(
    'cancels a pending switch instead of restaging when returning to a scheduled plugin baseline (agentDeviceId=%s)',
    async (baselineDeviceId) => {
      const baseline = JSON.stringify({
        scopeId: 'sched-1',
        agentKind: 'acp',
        agentDeviceId: baselineDeviceId,
        model: 'deepseek-v4',
        providerId: ENGINE,
        effort: 'xhigh',
        fastMode: false,
      });
      const row = makeRow({
        agentKind: 'codex',
        model: 'auto',
        providerId: 'xd',
        scheduledModelBaseline: baseline,
      });
      const { deps, pendingSwitches } = makeDeps(row);
      await pendingSwitches.set('s1', {
        targetAgentKind: 'claude-code',
        model: 'claude-fable-5',
        providerId: 'xd',
      });

      const result = await performSessionAgentSwitch(deps, {
        sessionId: 's1',
        targetAgentKind: 'acp',
        model: 'deepseek-v4',
        providerId: ENGINE,
        ...(baselineDeviceId ? { agentDeviceId: baselineDeviceId } : {}),
      });

      expect(result).toMatchObject({ switched: false, agentKind: 'acp', sameEngineRevision: expect.any(Number) });
      expect(result.deferred).toBeUndefined();
      expect(pendingSwitches.get('s1')).toBeUndefined();
      expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
      if (baselineDeviceId) {
        expect(deps.admitPluginEngineTarget).not.toHaveBeenCalled();
      }
    },
  );

  it('does not treat a pendingBotProfileVersion baseline as a temporary scheduled plugin baseline', async () => {
    const row = makeRow({
      agentKind: 'codex',
      model: 'auto',
      providerId: 'xd',
      scheduledModelBaseline: JSON.stringify({
        scopeId: 'bot-save',
        pendingBotProfileVersion: 2,
        agentKind: 'acp',
        agentDeviceId: null,
        model: 'deepseek-v4',
        providerId: ENGINE,
        effort: 'high',
        fastMode: false,
      }),
    });
    const { deps, pendingSwitches } = makeDeps(row);
    const result = await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'acp',
      model: 'deepseek-v4',
      providerId: ENGINE,
    });
    expect(result).toMatchObject({ switched: false, deferred: true, agentKind: 'acp' });
    expect(pendingSwitches.get('s1')).toMatchObject({ targetAgentKind: 'acp', providerId: ENGINE });
  });

  it.each([
    { name: 'configStaged', extra: { configStaged: true as const } },
    { name: 'runtimeSource=agent', extra: { runtimeSource: 'agent' as const } },
  ])('still stages internal $name switches instead of cancelling against a scheduled baseline', async ({ extra }) => {
    const row = makeRow({
      agentKind: 'codex',
      model: 'auto',
      providerId: 'xd',
      scheduledModelBaseline: JSON.stringify({
        scopeId: 'sched-internal',
        agentKind: 'acp',
        agentDeviceId: null,
        model: 'deepseek-v4',
        providerId: ENGINE,
        effort: 'high',
        fastMode: false,
      }),
    });
    const { deps, pendingSwitches } = makeDeps(row);
    const result = await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'acp',
      model: 'deepseek-v4',
      providerId: ENGINE,
      ...extra,
    });
    expect(result).toMatchObject({ switched: false, deferred: true, agentKind: 'acp' });
    expect(pendingSwitches.get('s1')).toMatchObject({ targetAgentKind: 'acp', providerId: ENGINE });
  });

  it('cancels a pending switch when returning to a built-in scheduled baseline while the DB row is temporarily ACP', async () => {
    const row = makeRow({
      agentKind: 'acp',
      model: 'deepseek-v4',
      providerId: ENGINE,
      scheduledModelBaseline: JSON.stringify({
        scopeId: 'sched-builtin-return',
        agentKind: 'claude-code',
        agentDeviceId: null,
        model: 'claude-fable-5',
        providerId: 'anthropic',
        effort: 'high',
        fastMode: false,
        permissionMode: 'bypassPermissions',
      }),
    });
    const selectSameAgentModel = vi.fn();
    const { deps, pendingSwitches } = makeDeps(row, { selectSameAgentModel });
    await pendingSwitches.set('s1', {
      targetAgentKind: 'pi',
      model: 'glm-5',
      providerId: 'xd',
    });

    const result = await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'claude-code',
      model: 'claude-opus-4-6',
      providerId: 'anthropic',
    });
    expect(result).toMatchObject({ switched: false, agentKind: 'claude-code', sameEngineRevision: expect.any(Number) });
    expect(result.deferred).toBeUndefined();
    expect(pendingSwitches.get('s1')).toBeUndefined();
    expect(selectSameAgentModel).not.toHaveBeenCalled();
  });

  it('defaults omitted agentDeviceId and route admission to the scheduled baseline location instead of the temporary DB row', async () => {
    const localBaselineRow = makeRow({
      agentKind: 'codex',
      model: 'auto',
      providerId: 'xd',
      agentDeviceId: 'studio',
      scheduledModelBaseline: JSON.stringify({
        scopeId: 'sched-cross-device',
        agentKind: 'acp',
        agentDeviceId: null,
        model: 'deepseek-v4',
        providerId: ENGINE,
        effort: 'xhigh',
        fastMode: false,
      }),
    });
    const localHarness = makeDeps(localBaselineRow);
    const localResult = await performSessionAgentSwitch(localHarness.deps, {
      sessionId: 's1',
      targetAgentKind: 'codex',
      model: 'gpt-6.2-astra',
      providerId: 'openai',
    });
    expect(localResult).toMatchObject({ switched: false, deferred: true, agentKind: 'codex' });
    expect(localHarness.deps.assertModelRouteUsable).toHaveBeenCalledWith(
      'codex', 'gpt-6.2-astra', 'openai', 's1', null,
    );
    expect(localHarness.pendingSwitches.get('s1')).toMatchObject({
      targetAgentKind: 'codex',
      model: 'gpt-6.2-astra',
      providerId: 'openai',
      targetAgentDeviceId: null,
    });

    const remoteBaselineRow = makeRow({
      agentKind: 'codex',
      model: 'auto',
      providerId: 'xd',
      agentDeviceId: null,
      scheduledModelBaseline: JSON.stringify({
        scopeId: 'sched-cross-device-remote',
        agentKind: 'claude-code',
        agentDeviceId: 'studio',
        model: 'claude-fable-5',
        providerId: 'remote-only-provider',
        effort: 'high',
        fastMode: false,
      }),
    });
    const remoteHarness = makeDeps(remoteBaselineRow);
    const remoteResult = await performSessionAgentSwitch(remoteHarness.deps, {
      sessionId: 's1',
      targetAgentKind: 'claude-code',
      model: 'claude-opus-4-6',
      providerId: 'remote-only-provider',
    });
    expect(remoteResult).toMatchObject({ switched: false, agentKind: 'claude-code', sameEngineRevision: expect.any(Number) });
    expect(remoteHarness.deps.assertModelRouteUsable).toHaveBeenCalledWith(
      'claude-code', 'claude-opus-4-6', 'remote-only-provider', 's1', 'studio',
    );
  });

  // 2026-12-03 regression: a task whose physical row temporarily switched to a local
  // scheduled override (agentDeviceId=null) while an un-restored scheduledModelBaseline still
  // projects a remote agentDeviceId to the renderer must emit explicit targetAgentDeviceId=null
  // on local picks. Omitting it left the renderer falling back to the projected remote device,
  // breaking local plugin engine lookup ("插件引擎 · 模型信息暂不可用") and local catalog display.
  // Production entry: performSessionAgentSwitch + projectPendingAgentSwitchIntent. Tier: unit.
  it.each([
    {
      name: 'local plugin engine under remote scheduled baseline',
      targetAgentKind: 'acp' as const,
      model: 'deepseek-v4',
      providerId: ENGINE,
      withBaseline: true,
      expectedDeviceId: null as string | null | undefined,
    },
    {
      name: 'local built-in engine under remote scheduled baseline',
      targetAgentKind: 'pi' as const,
      model: 'glm-5',
      providerId: 'xd',
      withBaseline: true,
      expectedDeviceId: null as string | null | undefined,
    },
    {
      name: 'local plugin engine without scheduled baseline keeps location omitted',
      targetAgentKind: 'acp' as const,
      model: 'deepseek-v4',
      providerId: ENGINE,
      withBaseline: false,
      expectedDeviceId: undefined as string | null | undefined,
    },
  ])('projects pending targetAgentDeviceId accurately: $name', async (example) => {
    const remoteBaseline = JSON.stringify({
      scopeId: 'sched-1',
      agentKind: 'claude-code',
      agentDeviceId: 'remote-mac',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: false,
    });
    const onPendingSwitchChanged = vi.fn();
    const { deps, pendingSwitches } = makeDeps(
      makeRow({
        agentKind: 'codex',
        model: 'auto',
        providerId: 'xd',
        agentDeviceId: null,
        orcaRole: 'worker',
        scheduledModelBaseline: example.withBaseline ? remoteBaseline : null,
      }),
      { onPendingSwitchChanged },
    );

    await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: example.targetAgentKind,
      model: example.model,
      providerId: example.providerId,
      effort: 'high',
      agentDeviceId: null,
    });

    const staged = pendingSwitches.get('s1');
    expect(staged).toBeDefined();
    expect(staged?.targetAgentDeviceId).toBe(example.expectedDeviceId);
    expect(onPendingSwitchChanged).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        targetAgentKind: example.targetAgentKind,
        model: example.model,
        providerId: example.providerId,
      }),
    );
    const projected = onPendingSwitchChanged.mock.calls.at(-1)?.[1] as { agentDeviceId?: string | null };
    expect(projected.agentDeviceId).toBe(example.expectedDeviceId);
  });

  // 2026-12-03 regression: when a temporary scheduled override placed the physical row on a
  // local plugin engine while scheduledModelBaseline projects a different remote engine, the
  // renderer submits switchSessionAgent (not SET_MODEL) for that plugin engine. Must stage and
  // commit instead of swallowing as a same-engine no-op; scheduledModelSwitch restore stays no-op.
  it('stages and commits picking a local plugin engine hidden behind a remote scheduled baseline', async () => {
    const remoteBaseline = JSON.stringify({
      scopeId: 'sched-2',
      agentKind: 'claude-code',
      agentDeviceId: 'remote-mac',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: false,
    });
    const onUserRouteSelectionLanded = vi.fn(async () => {});
    const onPendingSwitchChanged = vi.fn();
    const { deps, pendingSwitches } = makeDeps(
      makeRow({
        agentKind: 'acp',
        model: 'old-model',
        providerId: ENGINE,
        agentDeviceId: null,
        sdkSessionId: 'acp-temp',
        scheduledModelBaseline: remoteBaseline,
      }),
      { onUserRouteSelectionLanded, onPendingSwitchChanged },
    );

    const staged = await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'acp',
      model: 'deepseek-v4',
      providerId: ENGINE,
      effort: 'high',
      agentDeviceId: null,
    });
    expect(staged).toMatchObject({ deferred: true, agentKind: 'acp', model: 'deepseek-v4' });
    expect(pendingSwitches.get('s1')).toMatchObject({
      targetAgentKind: 'acp',
      model: 'deepseek-v4',
      providerId: ENGINE,
      targetAgentDeviceId: null,
    });

    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentKind: 'acp',
      model: 'deepseek-v4',
      providerId: ENGINE,
      effort: 'high',
      sdkSessionId: null,
    }));
    expect(onUserRouteSelectionLanded).toHaveBeenCalledWith('s1');
    expect(pendingSwitches.get('s1')).toBeUndefined();

    // Internal scheduledModelSwitch restore still treats matching physical ACP row as no-op.
    vi.mocked(deps.applyAgentSwitchToDb).mockClear();
    const restoreNoop = await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'acp',
      model: 'old-model',
      providerId: ENGINE,
      agentDeviceId: null,
      applyNow: true,
      scheduledModelSwitch: true,
    });
    expect(restoreNoop).toMatchObject({ switched: false });
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
  });
});
