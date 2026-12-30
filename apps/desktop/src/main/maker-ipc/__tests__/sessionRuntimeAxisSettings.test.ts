import type { FastMode } from '@cindy/maker-shared/agent-capabilities';
import { describe, expect, it, vi } from 'vitest';
import { createStagePendingUserRuntimeAxis } from '../sessionRuntimeAxisSettings.js';
import { createPendingAgentSwitchRegistry, type MakerSessionAgentSwitchHandlerDeps, type PendingAgentSwitchIntent, type PendingAgentSwitchRegistry } from '../sessionAgentSwitchHandler.js';
import { testModelChoiceStore } from './helpers/modelChoiceStore.js';

const ENGINE = 'acp-plugin:antigravity:agy';

describe('createStagePendingUserRuntimeAxis (plugin engine remote target)', () => {
  function setup(overrides: Partial<MakerSessionAgentSwitchHandlerDeps> = {}, registry?: PendingAgentSwitchRegistry) {
    const pending = new Map<string, PendingAgentSwitchIntent>();
    const onPendingSwitchChanged = vi.fn();
    const wakeSessionInputAfterCredentialSwitch = vi.fn();
    const admitPluginEngineTarget = vi.fn();
    const admitRemotePluginEngineTarget = vi.fn(async (_deviceId: string, target: { model: string; effort?: string; fastMode?: FastMode; carriedFastMode?: FastMode }) => ({
      model: target.model,
      effort: target.effort === 'high' || target.effort === 'max' ? target.effort : '',
      fastMode: target.fastMode ?? target.carriedFastMode ?? false,
      permissionMode: 'default' as const,
      engineName: 'Antigravity',
    }));
    const agentSwitchDeps = {
      getSessionRow: vi.fn(async () => ({
        id: 's1',
        status: 'active',
        agentKind: 'cc',
        model: 'claude-sonnet-4',
        providerId: null,
        agentDeviceId: null,
        remoteHostId: null,
        orcaRole: null,
        sdkSessionId: 'sdk-1',
        permissionMode: 'default',
      })),
      admitPluginEngineTarget,
      admitRemotePluginEngineTarget,
      onPendingSwitchChanged,
      ...overrides,
    } as unknown as MakerSessionAgentSwitchHandlerDeps;

    const stage = createStagePendingUserRuntimeAxis({
      agentSwitchDeps,
      readUsableAgentDeviceProviders: vi.fn(async () => []),
      agentSwitchPending: registry ?? ({
        set: (id: string, intent: PendingAgentSwitchIntent) => { pending.set(id, intent); },
      } as never),
      getDesktopProviderService: () => ({ listProviders: async () => [] }) as never,
      persistSessionFields: vi.fn(async () => {}),
      wakeSessionInputAfterCredentialSwitch,
    });
    return { stage, pending, admitPluginEngineTarget, admitRemotePluginEngineTarget, onPendingSwitchChanged };
  }

  const remoteIntent: PendingAgentSwitchIntent = {
    targetAgentKind: 'acp',
    model: 'gemini-4-neon',
    providerId: ENGINE,
    targetAgentDeviceId: 'studio',
    effort: 'high',
    fastMode: false,
  };

  it('admits effort changes against the remote device instead of the local plugin registry', async () => {
    const { stage, pending, admitPluginEngineTarget, admitRemotePluginEngineTarget, onPendingSwitchChanged } = setup({
      admitPluginEngineTarget: undefined,
    });

    const result = await stage('s1', remoteIntent, { effort: 'max' }, vi.fn());

    expect(result).toEqual({ deferred: true, pendingUntilSend: true });
    expect(admitPluginEngineTarget).not.toHaveBeenCalled();
    expect(admitRemotePluginEngineTarget).toHaveBeenCalledWith('studio', {
      providerId: ENGINE,
      model: 'gemini-4-neon',
      effort: 'max',
      carriedFastMode: false,
      permissionMode: 'default',
    });
    expect(pending.get('s1')).toMatchObject({ targetAgentKind: 'acp', targetAgentDeviceId: 'studio', effort: 'max', fastMode: false });
    expect(onPendingSwitchChanged).toHaveBeenCalledOnce();
  });

  it('stages a speed change through the same admission and keeps it across later effort edits', async () => {
    const { stage, pending, admitRemotePluginEngineTarget } = setup();
    await stage('s1', remoteIntent, { fastMode: 'ultrafast' }, vi.fn());
    expect(admitRemotePluginEngineTarget).toHaveBeenLastCalledWith('studio', expect.objectContaining({ fastMode: 'ultrafast' }));
    await stage('s1', pending.get('s1')!, { effort: 'max' }, vi.fn());
    expect(admitRemotePluginEngineTarget).toHaveBeenLastCalledWith('studio', expect.objectContaining({ carriedFastMode: 'ultrafast' }));
    expect(pending.get('s1')).toMatchObject({ effort: 'max', fastMode: 'ultrafast' });
  });

  it('keeps revised remote effort on restart and rejects an outdated edit', async () => {
    const store = testModelChoiceStore(() => 'owner');
    const registry = createPendingAgentSwitchRegistry(store);
    await registry.set('s1', { ...remoteIntent, rememberRemoteSelection: true });
    const previous = registry.get('s1')!;
    const { stage } = setup({}, registry);
    await stage('s1', previous, { effort: 'max' }, vi.fn());

    const reopened = createPendingAgentSwitchRegistry(store);
    await reopened.restore?.('s1');
    expect(reopened.get('s1')).toMatchObject({ targetAgentDeviceId: 'studio', effort: 'max' });
    await expect(stage('s1', previous, { effort: 'high' }, vi.fn())).rejects.toThrow('choice changed');
    await reopened.restore?.('s1');
    expect(reopened.get('s1')?.effort).toBe('max');
  });

  it('rejects unsupported effort levels on the remote plugin engine with INVALID_PARAMS', async () => {
    const { stage, pending } = setup();

    await expect(stage('s1', remoteIntent, { effort: 'minimal' }, vi.fn()))
      .rejects.toThrow('[INVALID_PARAMS]');
    expect(pending.has('s1')).toBe(false);
  });

  it('fails closed with PRECONDITION_FAILED when remote plugin engine admission is unavailable', async () => {
    const { stage } = setup({ admitRemotePluginEngineTarget: undefined });

    await expect(stage('s1', remoteIntent, { effort: 'max' }, vi.fn()))
      .rejects.toThrow('[PRECONDITION_FAILED]');
  });
});
