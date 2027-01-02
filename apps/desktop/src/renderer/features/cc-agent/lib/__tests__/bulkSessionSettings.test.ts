import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { getDataOwnerGeneration, setDataOwnerGeneration, __testing } from '@/contexts/dataOwnerGeneration';
import { applySettings, planSettings, refreshFailedSessions } from '../bulkSessionSettings';

const api = vi.hoisted(() => ({
  get: vi.fn(),
  getSessionAgentSwitchIntent: vi.fn(),
  setPermissionMode: vi.fn(),
  switchSessionAgent: vi.fn(),
}));
vi.mock('@/lib/sessionService', () => ({ get: api.get }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({ getSessionDeviceId: () => undefined }));
vi.mock('../sessionBindingAction', () => ({ readBindingActionState: async () => 'unbound' }));

const modes = ['ask', 'auto', 'bypassPermissions'];
const catalog = { cc: ['default', 'acceptEdits', 'auto', 'bypassPermissions'], pi: modes, codex: modes };
const idle = () => new Set<string>();
const session = { id: 'one', status: 'active', agentKind: 'codex', permissionMode: 'ask', model: 'before', effort: 'high', fastMode: false } as Session;
const target = { agentKind: 'pi', model: 'after', providerId: 'local' } as const;

describe('sidebar session settings', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    __testing.reset();
  });
  beforeEach(() => {
    setDataOwnerGeneration('owner', 2);
    vi.resetAllMocks();
    vi.stubGlobal('window', { electronAPI: { maker: api } });
    api.get.mockResolvedValue(session);
    api.switchSessionAgent.mockResolvedValue({ switched: true });
  });
  it('previews full access without writing and accepts equivalent ask modes', () => {
    expect(planSettings(session, { permission: 'bypassPermissions' }, catalog, idle())).toMatchObject({
      elevated: true, fullAccess: true, changeModel: undefined,
    });
    expect(planSettings({ ...session, agentKind: 'cc', permissionMode: 'default' },
      { permission: 'ask' }, catalog, idle()).reason).toBe('unchanged');
    expect(api.setPermissionMode).not.toHaveBeenCalled();
  });
  it('changes only the selected permission and verifies persistence', async () => {
    api.get.mockResolvedValueOnce(session).mockResolvedValueOnce({ ...session, permissionMode: 'auto' });
    const plan = planSettings(session, { permission: 'auto' }, catalog, idle());
    expect(plan.elevated).toBe(true);
    expect(await applySettings(plan, idle)).toBe('success');
    expect(api.setPermissionMode).toHaveBeenCalledWith('one', 'auto', {
      dataOwnerId: 'owner', ownerGeneration: 2, agentKind: 'codex', model: 'before', providerId: null,
      effort: 'high', fastMode: false, permissionMode: 'ask', activeTurnStartedAt: null, runtimeGeneration: 0,
    });
    expect(api.switchSessionAgent).not.toHaveBeenCalled();
  });
  it('uses the persisted runtime baseline for permission preconditions', async () => {
    const current = {
      ...session,
      model: 'effective-model',
      effort: 'high',
      fastMode: 'ultrafast' as const,
      runtimeBaseline: { agentKind: 'codex' as const, model: 'persisted-model', providerId: 'persisted-provider', effort: 'medium' as const, fastMode: false },
    };
    api.get.mockResolvedValueOnce(current).mockResolvedValueOnce({ ...current, permissionMode: 'auto' });
    const plan = planSettings(current, { permission: 'auto' }, catalog, idle());
    expect(await applySettings(plan, idle)).toBe('success');
    expect(api.setPermissionMode).toHaveBeenCalledWith('one', 'auto', expect.objectContaining({
      agentKind: 'codex', model: 'persisted-model', providerId: 'persisted-provider', effort: 'medium', fastMode: false,
    }));
  });
  it('records controlled permission failure diagnostics in browser Host mode', async () => {
    const failures: unknown[] = [];
    (window as typeof window & { __cindyRpcFailures?: unknown[] }).__cindyRpcFailures = failures;
    api.setPermissionMode.mockRejectedValueOnce(Object.assign(new Error('private detail'), { code: 'PRECONDITION_FAILED' }));
    const plan = planSettings(session, { permission: 'auto' }, catalog, idle());
    expect(await applySettings(plan, idle)).toBe('failed');
    expect(api.setPermissionMode).toHaveBeenCalled();
    expect(failures).toEqual([{
      path: 'bulkSessionSettings.setPermissionMode',
      error: { operation: 'setPermissionMode', stage: 'commit', code: 'PRECONDITION_FAILED' },
    }]);
  });
  it('replans a failed verification from the persisted state instead of writing twice', async () => {
    const settings = { permission: 'auto' };
    const plan = planSettings(session, settings, catalog, idle());
    api.get.mockResolvedValueOnce(session).mockRejectedValueOnce(new Error('read failed'))
      .mockResolvedValueOnce({ ...session, permissionMode: 'auto' });
    expect(await applySettings(plan, idle)).toBe('failed');
    const fresh = await refreshFailedSessions([plan], getDataOwnerGeneration());
    const retry = planSettings(fresh![0]!, settings, catalog, idle());
    expect(retry.reason).toBe('unchanged');
    expect(api.setPermissionMode).toHaveBeenCalledTimes(1);
  });
  it('does not reuse a stale snapshot after a failed reload or account change', async () => {
    const failures: unknown[] = [];
    (window as typeof window & { __cindyRpcFailures?: unknown[] }).__cindyRpcFailures = failures;
    const plan = planSettings(session, { permission: 'auto' }, catalog, idle());
    const owner = getDataOwnerGeneration();
    api.get.mockRejectedValueOnce(new Error('unavailable'));
    expect(await refreshFailedSessions([plan], owner)).toBeNull();
    expect(failures).toEqual([{
      path: 'bulkSessionSettings.refreshFailedSessions',
      error: { operation: 'refreshFailedSessions', stage: 'reload', code: 'REQUEST_FAILED' },
    }]);
    setDataOwnerGeneration('other', 3);
    expect(await refreshFailedSessions([plan], owner)).toBeNull();
    expect(await applySettings(plan, idle, owner)).toBe('unavailable');
    expect(api.setPermissionMode).not.toHaveBeenCalled();
  });
  it('allows completed turns but blocks unfinished ones', () => {
    const ended = { ...session, activeTurnStartedAt: 10, lastTurnEndedAt: 11 };
    expect(planSettings(ended, { permission: 'auto' }, catalog, idle()).reason).toBeUndefined();
    expect(planSettings({ ...ended, activeTurnStartedAt: 12 }, { permission: 'auto' }, catalog, idle()).reason).toBe('running');
  });
  it('verifies a same-engine model change even when switched is false', async () => {
    const next = { ...target, agentKind: 'codex' } as const;
    api.switchSessionAgent.mockResolvedValue({ switched: false });
    api.get.mockResolvedValueOnce(session).mockResolvedValueOnce({ ...session, ...next });
    expect(await applySettings(planSettings(session, { target: next }, catalog, idle()), idle)).toBe('success');
    expect(api.setPermissionMode).not.toHaveBeenCalled();
  });
  it('compares the direction of permission changes', () => {
    const current = { ...session, agentKind: 'cc' } as const;
    expect(planSettings({ ...current, permissionMode: 'auto' }, { permission: 'acceptEdits' }, catalog, idle()).elevated).toBe(false);
    expect(planSettings(current, { permission: 'acceptEdits' }, catalog, idle()).elevated).toBe(true);
  });
  it.each([true, false, 'ultrafast'] as const)('preserves fastMode %s when only effort changes', async (fastMode) => {
    const current = { ...session, effort: 'medium', fastMode };
    const same = { agentKind: current.agentKind, model: 'before', providerId: null };
    expect(planSettings(current, { target: same }, catalog, idle()).reason).toBe('unchanged');
    const plan = planSettings(current, { target: { ...same, effort: 'high' } }, catalog, idle());
    api.get.mockResolvedValueOnce(current).mockResolvedValueOnce({ ...current, effort: 'high' });
    expect(await applySettings(plan, idle)).toBe('success');
    expect(api.switchSessionAgent).toHaveBeenCalledWith('one', 'codex', 'before', null, 'high', fastMode,
      expect.objectContaining({ batchExpected: expect.objectContaining({
        dataOwnerId: 'owner', ownerGeneration: 2, agentKind: 'codex', model: 'before', providerId: null,
        permissionMode: 'ask', activeTurnStartedAt: null,
      }) }));
    api.get.mockResolvedValueOnce(current).mockResolvedValueOnce(current);
    expect(await applySettings(plan, idle)).toBe('failed');
    api.get.mockResolvedValueOnce({ ...current, effort: 'low' });
    expect(await applySettings(plan, idle)).toBe('changed');
    expect(api.setPermissionMode).not.toHaveBeenCalled();
  });
  it('keeps the latest Fast setting and stops before changing permissions if it was lost', async () => {
    const current = { ...session, effort: 'medium', fastMode: true };
    const next = { agentKind: current.agentKind, model: 'before', providerId: null, effort: 'high' };
    const plan = planSettings(current, { target: next, permission: 'auto' }, catalog, idle());
    api.get.mockResolvedValueOnce({ ...current, fastMode: 'ultrafast' })
      .mockResolvedValueOnce({ ...current, ...next, fastMode: false });
    expect(await applySettings(plan, idle)).toBe('failed');
    expect(api.switchSessionAgent).toHaveBeenCalledWith('one', 'codex', 'before', null, 'high', 'ultrafast',
      expect.objectContaining({ batchExpected: expect.objectContaining({
        dataOwnerId: 'owner', ownerGeneration: 2, agentKind: 'codex', model: 'before', providerId: null,
        permissionMode: 'ask', activeTurnStartedAt: null,
      }) }));
    expect(api.setPermissionMode).not.toHaveBeenCalled();
  });
  it('never escalates a running, changed or deferred session', async () => {
    const plan = planSettings(session, { permission: 'bypassPermissions', target }, catalog, idle());
    expect(await applySettings(plan, () => new Set(['one']))).toBe('running');
    api.get.mockResolvedValueOnce({ ...session, model: 'other' });
    expect(await applySettings(plan, idle)).toBe('changed');
    expect(api.switchSessionAgent).not.toHaveBeenCalled();
    api.switchSessionAgent.mockResolvedValueOnce({ deferred: true });
    expect(await applySettings(plan, idle)).toBe('pending');
    expect(api.setPermissionMode).not.toHaveBeenCalled();
  });
  it('stops before changing permissions if the owner changes during a switch', async () => {
    api.get.mockResolvedValueOnce(session).mockResolvedValueOnce({ ...session, ...target, userId: 'other' });
    const plan = planSettings(session, { permission: 'bypassPermissions', target }, catalog, idle());
    expect(await applySettings(plan, idle)).toBe('failed');
    expect(api.setPermissionMode).not.toHaveBeenCalled();
  });
  it('reports partial success when the model changed but permission failed', async () => {
    api.get.mockResolvedValueOnce(session).mockResolvedValueOnce({ ...session, ...target });
    api.setPermissionMode.mockRejectedValueOnce(new Error('denied'));
    const plan = planSettings(session, { permission: 'auto', target }, catalog, idle());
    expect(await applySettings(plan, idle)).toBe('partial');
    expect(api.switchSessionAgent).toHaveBeenCalledWith('one', 'pi', 'after', 'local', undefined, undefined,
      expect.objectContaining({ batchExpected: expect.objectContaining({
        dataOwnerId: 'owner', ownerGeneration: 2, agentKind: 'codex', model: 'before', providerId: null,
        permissionMode: 'ask', activeTurnStartedAt: null,
      }) }));
  });
  it('uses the runtime Claude Code identifier and verifies both writes', async () => {
    const claude = { ...target, agentKind: 'cc' } as const;
    api.get.mockResolvedValueOnce(session).mockResolvedValueOnce({ ...session, ...claude })
      .mockResolvedValueOnce({ ...session, ...claude, permissionMode: 'auto' });
    const plan = planSettings(session, { permission: 'auto', target: claude }, catalog, idle());
    expect(await applySettings(plan, idle)).toBe('success');
    expect(api.switchSessionAgent).toHaveBeenCalledWith('one', 'claude-code', 'after', 'local', undefined, undefined,
      expect.objectContaining({ batchExpected: expect.objectContaining({
        dataOwnerId: 'owner', ownerGeneration: 2, agentKind: 'codex', model: 'before', providerId: null,
        permissionMode: 'ask', activeTurnStartedAt: null,
      }) }));
    expect(api.setPermissionMode).toHaveBeenCalledWith('one', 'auto', expect.objectContaining({
      agentKind: 'cc', model: 'after', providerId: 'local', permissionMode: 'ask',
    }));
  });
  it('does not grant permissions after a rejected model switch', async () => {
    api.switchSessionAgent.mockRejectedValueOnce(new Error('unsupported'));
    const plan = planSettings(session, { permission: 'bypassPermissions', target }, catalog, idle());
    expect(await applySettings(plan, idle)).toBe('failed');
    expect(api.setPermissionMode).not.toHaveBeenCalled();
  });
  it('skips incompatible and remote sessions', () => {
    expect(planSettings({ ...session, permissionMode: 'plan' }, { target }, catalog, idle()).reason).toBe('incompatible');
    expect(planSettings({ ...session, deviceLinkDeviceId: 'other' }, { target }, catalog, idle()).reason).toBe('unavailable');
  });
});
