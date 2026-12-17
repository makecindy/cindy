import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { applySettings, planSettings } from '../bulkSessionSettings';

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
const session = { id: 'one', status: 'active', agentKind: 'codex', permissionMode: 'ask', model: 'before' } as Session;
const target = { agentKind: 'pi', model: 'after', providerId: 'local' } as const;

describe('sidebar session settings', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  beforeEach(() => {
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
    expect(api.setPermissionMode).toHaveBeenCalledWith('one', 'auto');
    expect(api.switchSessionAgent).not.toHaveBeenCalled();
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
  it('applies an explicit effort change on the same model and checks the persisted level', async () => {
    const current = { ...session, effort: 'medium' };
    const same = { agentKind: current.agentKind, model: 'before', providerId: null };
    expect(planSettings(current, { target: same }, catalog, idle()).reason).toBe('unchanged');
    const plan = planSettings(current, { target: { ...same, effort: 'high' } }, catalog, idle());
    api.get.mockResolvedValueOnce(current).mockResolvedValueOnce({ ...current, effort: 'high' });
    expect(await applySettings(plan, idle)).toBe('success');
    expect(api.switchSessionAgent).toHaveBeenCalledWith('one', 'codex', 'before', null, 'high');
    api.get.mockResolvedValueOnce(current).mockResolvedValueOnce(current);
    expect(await applySettings(plan, idle)).toBe('failed');
    api.get.mockResolvedValueOnce({ ...current, effort: 'low' });
    expect(await applySettings(plan, idle)).toBe('changed');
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
    expect(api.switchSessionAgent).toHaveBeenCalledWith('one', 'pi', 'after', 'local', undefined);
  });
  it('uses the runtime Claude Code identifier and verifies both writes', async () => {
    const claude = { ...target, agentKind: 'cc' } as const;
    api.get.mockResolvedValueOnce(session).mockResolvedValueOnce({ ...session, ...claude })
      .mockResolvedValueOnce({ ...session, ...claude, permissionMode: 'auto' });
    const plan = planSettings(session, { permission: 'auto', target: claude }, catalog, idle());
    expect(await applySettings(plan, idle)).toBe('success');
    expect(api.switchSessionAgent).toHaveBeenCalledWith('one', 'claude-code', 'after', 'local', undefined);
    expect(api.setPermissionMode).toHaveBeenCalledWith('one', 'auto');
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
