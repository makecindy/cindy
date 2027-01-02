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
import { admitMobileBoundByokSelection } from '../mobileBoundByok';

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
    admitPluginEngineTarget: vi.fn((target) => ({
      model: target.model,
      effort: target.effort === 'high' || target.effort === 'max' ? target.effort : '',
      permissionMode: target.permissionMode === 'bypassPermissions' ? 'bypassPermissions' : 'default',
      fastMode: false,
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
        model: target.model, effort: '', permissionMode: 'default', fastMode: false, engineName: 'Fixture engine',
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
    { name: 'reported million-token window', target: 'acp', windows: [1_000_000], min: 20_000, cap: 32_000 },
    { name: 'latest valid report and next input reserve', target: 'acp',
      windows: [1_000_000, 100_000, 4_000_001], nextInputChars: 40_000, min: 20_000, cap: 25_000 },
    { name: 'built-in path also reserves next input budget', target: 'codex',
      windows: [1_000_000], nextInputChars: 40_000, min: 20_000, cap: 25_000 },
  ] satisfies Array<{ name: string; target: 'acp' | 'codex'; windows: number[];
    nextInputChars?: number; min: number; cap: number }>)('uses the expected budget: $name', async (example) => {
    const text = await switchWithHistory(example.target, example);
    expect(estimateHandoffTokens(text)).toBeGreaterThan(example.min);
    expect(estimateHandoffTokens(text)).toBeLessThanOrEqual(example.cap);
    if (example.target === 'acp') {
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(ACP_HANDOFF_MAX_UTF8_BYTES);
    }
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
  ])('keeps the 16,000-token unknown-window fallback: $name', async (example) => {
    const text = await switchWithHistory('acp', example);
    expect(estimateHandoffTokens(text)).toBeGreaterThan(12_000);
    expect(estimateHandoffTokens(text)).toBeLessThanOrEqual(16_000);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(ACP_HANDOFF_MAX_UTF8_BYTES);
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
        fastMode: false,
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
    expect(saved.size).toBe(0);
    await reconcile(row.id, true);
    await applyPendingAgentSwitchIfIdle(deps, row.id);
    expect(row).toMatchObject({ agentKind: 'acp', model: 'chosen', providerId: engine.providerId, effort: '' });
    expect(pendingSwitches.get(row.id)).toBeUndefined();
    await expect(reconcile(row.id, true)).resolves.toBeUndefined();
    await expect(createBotModelRouteReconciler(botDeps)(row.id, true)).resolves.toBeUndefined();
  });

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
    expect(deps.findParkedEngineSession).toHaveBeenCalledWith('s1', 'acp', null, ENGINE);
    expect(deps.bootstrapSwitchedSession).not.toHaveBeenCalled();
    expect(deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({
      fromAgentKind: 'cc', toAgentKind: 'acp', toProviderId: ENGINE, toEngineName: 'DeepSeek Harness',
      fromSdkSessionId: 'sdk-claude', resumed: false,
    }));
    const handoff = vi.mocked(deps.setPendingHandoff).mock.calls[0]?.[1] ?? '';
    expect(handoff).toContain('DeepSeek Harness');
    expect(handoff).toContain('帮我改一下登录页');
  });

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

  it.each([
    { name: 'a Telegram IM task', row: { source: 'telegram' } },
    { name: 'a Feishu IM task', row: { source: 'feishu' } },
    { name: 'a collaboration lead', row: { orcaRole: 'lead' as const } },
    { name: 'a companion collaboration lead', row: { source: 'bot', orcaRole: 'lead' as const } },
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

  it.each([
    { source: 'x', agentDeviceId: 'mini' },
    { source: 'feishu', agentDeviceId: null },
    { source: 'telegram', agentDeviceId: null },
    { source: 'discord-hook', agentDeviceId: 'mini' },
  ])('allows $source task to switch onto a plugin engine (device=$agentDeviceId)', async ({ source, agentDeviceId }) => {
    const admitRemotePluginEngineTarget = vi.fn(async () => ({
      model: 'gemini-4-neon', effort: 'high', permissionMode: 'default', fastMode: false, engineName: 'Antigravity',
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
        return { model: target.model, effort: '', permissionMode: 'default', fastMode: false, engineName: 'DeepSeek Harness' };
      }),
    });
    await performSessionAgentSwitch(deps, { sessionId: 's1', targetAgentKind: 'acp', model: 'default', providerId: ENGINE });
    pluginEnabled = false;
    await expect(applyPendingAgentSwitchIfIdle(deps, 's1')).rejects.toThrow('插件已停用');
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    expect(pendingSwitches.get('s1')).toMatchObject({ targetAgentKind: 'acp' });
  });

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

  it.each([null, 'mini'])('switches from an ordinary provider on %s to the offered engine on mini', async (agentDeviceId) => {
    const REMOTE_ENGINE = 'acp-plugin:_ns__local__agy-acp:agy';
    const admitRemotePluginEngineTarget = vi.fn(async (_deviceId: string, target: { model: string }) => ({
      model: target.model,
      effort: 'high',
      permissionMode: 'default',
      fastMode: false,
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
      fastMode: false,
      engineName: 'Antigravity',
    }));
    const { deps } = makeDeps(makeRow({ agentDeviceId: 'mini', providerId: 'anthropic' }), {
      clearProviderGroupBinding,
      ...(targetDeviceId ? { admitRemotePluginEngineTarget } : {}),
      applyAgentSwitchToDb: vi.fn(async () => {
        order.push('db');
      }),
    });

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
      model: 'deepseek-v4', effort: 'high', permissionMode: 'default', fastMode: false, engineName: 'DeepSeek Harness',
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

    admitRemotePluginEngineTarget.mockClear();
    await expect(performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'default', providerId: ENGINE,
      agentDeviceId: providerShareGuestPeer('s1', 'm1', 'd1'),
    })).rejects.toThrow('[INVALID_PARAMS]');
    expect(admitRemotePluginEngineTarget).not.toHaveBeenCalled();

    const { deps: noRemoteDeps, pendingSwitches: noRemotePending } = makeDeps(makeRow());
    await expect(performSessionAgentSwitch(noRemoteDeps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'default', providerId: ENGINE, agentDeviceId: 'mini',
    })).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(noRemotePending.get('s1')).toBeUndefined();
  });

  it('leaves the ordinary route and the intent intact when the execution computer stops offering the engine before send', async () => {
    const admitRemotePluginEngineTarget = vi.fn()
      .mockResolvedValueOnce({ model: 'default', effort: '', permissionMode: 'ask', fastMode: false, engineName: 'DSH' })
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
    expect(deps.bootstrapSwitchedSession).toHaveBeenCalled();
  });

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

  it('keeps a task on its engine of another computer when that same engine is picked again', async () => {
    const { deps, pendingSwitches } = makeDeps({ ...pluginRow(), agentDeviceId: 'mini' });
    const result = await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE, applyNow: true,
    });
    expect(result).toMatchObject({ switched: false });
    expect(pendingSwitches.get('s1')).toBeUndefined();
    expect(deps.admitPluginEngineTarget).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    expect(deps.insertBoundaryMessage).not.toHaveBeenCalled();
  });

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

  it('replaces the previous effort with the remote plugin engine default at switch commit', async () => {
    const row = { ...makeRow(), effort: 'high' };
    const { deps } = makeDeps(row, {
      admitRemotePluginEngineTarget: async (_deviceId, target) => ({
        model: target.model, effort: '', permissionMode: 'default', fastMode: false, engineName: 'Remote Engine',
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

  it('rejects a phone switching a task from another computer to a bound BYOK engine here', async () => {
    const row = makeRow({ agentDeviceId: 'mini' });
    const { deps } = makeDeps(row);
    const assertMobileBoundByokSelection = vi.fn();
    await expect(runDeviceLinkInvokeContext({
      controllerDeviceId: 'phone',
      channel: 'maker:switch-session-agent',
      assertMobileBoundByokSelection,
      admitMobileBoundByokSelection,
    }, () => performSessionAgentSwitch(deps, {
      sessionId: row.id,
      targetAgentKind: 'acp',
      model: 'enterprise-model',
      providerId: `${ENGINE}@byok-enterprise-fixture`,
      agentDeviceId: null,
      applyNow: true,
    }))).rejects.toThrow('[MODEL_SELECTION_UNAVAILABLE]');
    expect(deps.admitPluginEngineTarget).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
  });

  it('runs the chosen host, remote and shared plugins on a companion chat', async () => {
    const OTHER_ENGINE = 'acp-plugin:alternate:engine';
    const botRow = makeRow({ source: 'bot', agentKind: 'pi', model: 'glm-5', providerId: 'xd' });
    const admitRemotePluginEngineTarget = vi.fn(async (_deviceId: string, target: { model: string }) => ({
      model: target.model, effort: '', permissionMode: 'default', fastMode: false, engineName: 'Remote Engine',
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

describe('parked session reuse for resumable ACP plugin engines', () => {
  const AGY = 'acp-plugin:_root__cindy-antigravity-acp:agy';

  it('records fromNativeResumeSupported from local live ACP session and omits it for remote ACP', async () => {
    const localLeave = makeDeps(
      makeRow({ agentKind: 'acp', providerId: AGY, model: 'gemini-4-neon', sdkSessionId: 'agy-1', agentDeviceId: null }),
      {
        getLiveSession: vi.fn(() => ({
          isTurnRunning: () => false,
          canResumeAfterClose: () => true,
          getUsageSnapshot: () => ({ contextTokens: 35_000, contextWindow: 1_000_000 }),
        })),
      },
    );
    await performSessionAgentSwitch(localLeave.deps, {
      sessionId: 's1', targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai', applyNow: true,
    });
    expect(localLeave.deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({
      fromAgentKind: 'acp',
      fromProviderId: AGY,
      fromSdkSessionId: 'agy-1',
      fromContextTokens: 35_000,
      fromNativeResumeSupported: true,
    }));

    const remoteLeave = makeDeps(
      makeRow({ agentKind: 'acp', providerId: AGY, model: 'gemini-4-neon', sdkSessionId: 'agy-remote', agentDeviceId: 'studio' }),
      {
        getLiveSession: vi.fn(() => ({
          isTurnRunning: () => false,
          canResumeAfterClose: () => false,
        })),
        assertAgentDeviceRouteUsable: vi.fn(async () => 200_000),
      },
    );
    await performSessionAgentSwitch(remoteLeave.deps, {
      sessionId: 's1', targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai', agentDeviceId: 'studio', applyNow: true,
    });
    const remoteBoundary = vi.mocked(remoteLeave.deps.insertBoundaryMessage).mock.calls[0]?.[1];
    expect(remoteBoundary?.fromNativeResumeSupported).toBeUndefined();
  });

  it('resumes a parked resumable ACP session with a delta handoff and eager bootstrap', async () => {
    const { deps } = makeDeps(
      makeRow({ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', sdkSessionId: 'codex-1' }),
      {
        listMessagesForHandoff: vi.fn(async () => [
          { role: 'user', content: 'old prompt before leaving agy', createdAt: 100, rowid: 1 },
          { role: 'assistant', content: 'old agy reply', createdAt: 110, rowid: 2 },
          { role: 'user', content: 'new delta prompt on codex', createdAt: 200, rowid: 3 },
          { role: 'assistant', content: 'codex delta reply', createdAt: 210, rowid: 4 },
        ]),
        findParkedEngineSession: vi.fn(async () => ({
          sdkSessionId: 'agy-parked-1',
          watermarkCreatedAt: 150,
          watermarkRowid: 2,
          parkedContextTokens: 40_000,
          parkedProviderId: AGY,
          parkedNativeResumeSupported: true,
        })),
        resolveLocalPluginHandoffWindow: () => 1_000_000,
        resolveLocalPluginResumeSupport: () => true,
        admitPluginEngineTarget: (target) => ({
          model: target.model, effort: 'high', permissionMode: 'default', fastMode: false, engineName: 'Antigravity',
        }),
      },
    );

    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'gemini-4-neon', providerId: AGY, applyNow: true, skipBootstrap: true,
    });

    expect(deps.findParkedEngineSession).toHaveBeenCalledWith('s1', 'acp', null, AGY);
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentKind: 'acp', providerId: AGY, model: 'gemini-4-neon', sdkSessionId: 'agy-parked-1',
    }));
    expect(deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({
      fromAgentKind: 'codex', toAgentKind: 'acp', toProviderId: AGY, resumed: true,
      consumed: false,
      parkedReplayWatermark: { sdkSessionId: 'agy-parked-1', createdAt: 150, rowid: 2, contextTokens: 40_000 },
    }));
    const handoff = vi.mocked(deps.setPendingHandoff).mock.calls[0]?.[1] ?? '';
    expect(handoff).toContain('mode="delta"');
    expect(handoff).toContain('new delta prompt on codex');
    expect(handoff).not.toContain('old prompt before leaving agy');
    expect(deps.bootstrapSwitchedSession).toHaveBeenCalledTimes(1);
    expect(deps.bootstrapSwitchedSession).toHaveBeenCalledWith('s1');
  });

  it('skips ACP parked resume when the harness is known non-resumable, overfull, or a shared provider', async () => {
    const unsupported = makeDeps(makeRow({ agentKind: 'codex' }), {
      findParkedEngineSession: vi.fn(async () => ({
        sdkSessionId: 'dsh-old', watermarkCreatedAt: 1, watermarkRowid: 1, parkedProviderId: ENGINE,
      })),
      resolveLocalPluginResumeSupport: () => false,
    });
    await performSessionAgentSwitch(unsupported.deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE, applyNow: true,
    });
    expect(unsupported.deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      sdkSessionId: null,
    }));
    expect(unsupported.deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({
      resumed: false,
    }));
    expect(unsupported.deps.bootstrapSwitchedSession).not.toHaveBeenCalled();

    const overfull = makeDeps(makeRow({ agentKind: 'codex' }), {
      findParkedEngineSession: vi.fn(async () => ({
        sdkSessionId: 'agy-full',
        watermarkCreatedAt: 1,
        watermarkRowid: 1,
        parkedContextTokens: 690_000,
        parkedProviderId: AGY,
        parkedNativeResumeSupported: true,
      })),
      resolveLocalPluginHandoffWindow: () => 1_000_000,
      resolveLocalPluginResumeSupport: () => true,
      admitPluginEngineTarget: (target) => ({
        model: target.model, effort: 'high', permissionMode: 'default', fastMode: false, engineName: 'Antigravity',
      }),
    });
    await performSessionAgentSwitch(overfull.deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'gemini-4-neon', providerId: AGY, applyNow: true,
    });
    expect(overfull.deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      sdkSessionId: null,
    }));
    expect(overfull.deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({
      resumed: false, parkedDowngradedToFresh: true,
    }));
    expect(overfull.deps.bootstrapSwitchedSession).not.toHaveBeenCalled();

    const shared = makeDeps(makeRow({ agentKind: 'codex', agentDeviceId: 'share:s1' }), {
      admitRemotePluginEngineTarget: vi.fn(async () => ({
        model: 'gemini-4-neon', effort: 'high', permissionMode: 'default', fastMode: false, engineName: 'Antigravity',
      })),
    });
    await performSessionAgentSwitch(shared.deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'gemini-4-neon', providerId: AGY, agentDeviceId: 'share:s1', applyNow: true,
    });
    expect(shared.deps.findParkedEngineSession).not.toHaveBeenCalled();
  });

  it('atomically falls back to fresh full handoff without double-spawning when parked ACP resume fails', async () => {
    const { deps } = makeDeps(
      makeRow({ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', sdkSessionId: 'codex-1' }),
      {
        listMessagesForHandoff: vi.fn(async () => [
          { role: 'user', content: 'earlier prompt on agy', createdAt: 100, rowid: 1 },
          { role: 'assistant', content: 'earlier agy answer', createdAt: 110, rowid: 2 },
          { role: 'user', content: 'later prompt on codex', createdAt: 200, rowid: 3 },
        ]),
        findParkedEngineSession: vi.fn(async () => ({
          sdkSessionId: 'agy-expired',
          watermarkCreatedAt: 150,
          watermarkRowid: 2,
          parkedContextTokens: 20_000,
          parkedProviderId: AGY,
          parkedNativeResumeSupported: true,
        })),
        resolveLocalPluginHandoffWindow: () => 1_000_000,
        resolveLocalPluginResumeSupport: () => true,
        admitPluginEngineTarget: (target) => ({
          model: target.model, effort: 'high', permissionMode: 'default', fastMode: false, engineName: 'Antigravity',
        }),
        bootstrapSwitchedSession: vi.fn(async () => {
          throw new Error('[PLUGIN_ENGINE_RESUME_UNAVAILABLE] expired');
        }),
      },
    );

    const result = await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'acp', model: 'gemini-4-neon', providerId: AGY, applyNow: true,
    });

    expect(result).toMatchObject({ switched: true, agentKind: 'acp', engineReady: true });
    expect(deps.bootstrapSwitchedSession).toHaveBeenCalledTimes(1);
    expect(deps.applyResumeFallbackAtomically).toHaveBeenCalledWith(
      's1',
      'boundary-1',
      expect.objectContaining({
        resumed: false,
        parkedReplayWatermark: undefined,
        handoff: expect.stringContaining('earlier prompt on agy'),
      }),
    );
    const finalHandoff = vi.mocked(deps.setPendingHandoff).mock.calls.at(-1)?.[1] ?? '';
    expect(finalHandoff).toContain('mode="full"');
    expect(finalHandoff).toContain('earlier prompt on agy');
    expect(finalHandoff).toContain('later prompt on codex');
  });
});
