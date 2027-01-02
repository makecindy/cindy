import { beforeEach, describe, expect, it, vi } from 'vitest';
import { remoteSessionStore, sessionPendingWrites } from '@/session/remoteSessionStore';
import { unarchiveSessionAfterSend } from '@/session/unarchiveAfterSend';
import type { RemoteSession } from '@/session/types';

function session(id: string, patch: Partial<RemoteSession> = {}): RemoteSession {
  return {
    id, userId: 'user-1', title: id, workingDir: '/repo', workspaceKind: 'project', model: 'claude',
    effort: 'medium', permissionMode: 'default', fastMode: false, status: 'archived', agentKind: 'cc',
    userSendAt: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

const statusOf = (id: string) => remoteSessionStore.getSessions().find((item) => item.id === id)?.status;

describe('unarchiveSessionAfterSend', () => {
  beforeEach(() => remoteSessionStore.clear());

  it('reads the accepted task from the host without a second lifecycle write', async () => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [session('s1')]);
    const invoke = vi.fn(async () => session('s1', { status: 'active' }));
    await unarchiveSessionAfterSend('s1', 'dev-1', invoke as never);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'local-db:sessions:get', ['s1']);
    expect(statusOf('s1')).toBe('active');
  });

  it.each(['active', 'missing'] as const)('keeps an archived task on its new host after a late send (%s)', async (result) => {
    remoteSessionStore.setDeviceIdentity([
      { deviceId: 'dev-1', name: 'Mac' },
      { deviceId: 'dev-2', name: 'Mac' },
    ]);
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [session('s1')]);
    remoteSessionStore.setDeviceSessions('dev-2', 'Mac', [
      session('s1', { updatedAt: '2026-02-01T00:00:00.000Z' }),
    ]);
    expect(remoteSessionStore.getSessionDeviceId('s1')).toBe('dev-2');
    const invoke = vi.fn(async () => {
      if (result === 'missing') throw Object.assign(new Error('Session not found'), { code: 'NOT_FOUND' });
      return session('s1', { status: 'active', updatedAt: '2026-03-01T00:00:00.000Z' });
    });
    await unarchiveSessionAfterSend('s1', 'dev-1', invoke as never);
    expect(remoteSessionStore.getSessionDeviceId('s1')).toBe('dev-2');
    expect(statusOf('s1')).toBe('archived');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('refreshes the original shard when the send used its current device ID after relinking', async () => {
    remoteSessionStore.setDeviceIdentity([{ deviceId: 'current', name: 'Mac' }]);
    remoteSessionStore.setDeviceSessions('original', 'Mac', [session('s1')]);
    const invoke = vi.fn(async () => session('s1', { status: 'active' }));
    await unarchiveSessionAfterSend('s1', 'current', invoke as never);
    expect(invoke).toHaveBeenCalledWith('current', 'local-db:sessions:get', ['s1']);
    expect(remoteSessionStore.getSessionDeviceId('s1')).toBe('original');
    expect(statusOf('s1')).toBe('active');
  });

  it('leaves an archived task intact on host failure and refreshes on a second send', async () => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [session('s1')]);
    const invoke = vi.fn(async () => session('s1', { status: 'active' })).mockRejectedValueOnce(new Error('HOST_REJECTED'));
    await expect(unarchiveSessionAfterSend('s1', 'dev-1', invoke as never)).resolves.toBeUndefined();
    expect(statusOf('s1')).toBe('archived');
    await unarchiveSessionAfterSend('s1', 'dev-1', invoke as never);
    expect(statusOf('s1')).toBe('active');
  });

  it.each(['archived', 'deleted'] as const)('does not undo a newer %s state during a host read', async (status) => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [session('s1')]);
    const invoke = vi.fn(async () => {
      remoteSessionStore.applySessionPatch('dev-1', 's1', { status, updatedAt: '2026-02-01T00:00:00.000Z' });
      return session('s1', { status: 'active' });
    });
    await unarchiveSessionAfterSend('s1', 'dev-1', invoke as never);
    expect(invoke).toHaveBeenCalledOnce();
    expect(statusOf('s1')).not.toBe('active');
  });

  it('respects pending local archive writes', async () => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [session('s1')]);
    const release = sessionPendingWrites.track('s1', ['status']);
    const invoke = vi.fn();
    try {
      await unarchiveSessionAfterSend('s1', 'dev-1', invoke as never);
      expect(invoke).not.toHaveBeenCalled();
      expect(statusOf('s1')).toBe('archived');
    } finally { release(); }
  });

  it.each(['archived', 'active'] as const)('reconciles a missing outbox row only if the host restored it (%s)', async (status) => {
    const reseed = vi.spyOn(remoteSessionStore, 'requestReseed');
    const invoke = vi.fn();
    try {
      await unarchiveSessionAfterSend('s1', 'dev-1', invoke as never, async () => session('s1', { status }));
      expect(invoke).not.toHaveBeenCalled();
      expect(reseed).toHaveBeenCalledTimes(status === 'active' ? 1 : 0);
      expect(remoteSessionStore.getSessions()).toHaveLength(0);
    } finally { reseed.mockRestore(); }
  });

  it('keeps a later host archive and asks for a new snapshot', async () => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [session('s1')]);
    const reseed = vi.spyOn(remoteSessionStore, 'requestReseed');
    try {
      await unarchiveSessionAfterSend('s1', 'dev-1', (async () => session('s1')) as never);
      expect(statusOf('s1')).toBe('archived');
      expect(reseed).toHaveBeenCalledWith('dev-1');
    } finally { reseed.mockRestore(); }
  });

  it('retires the row instead of reinserting a ghost when the host reports the task gone', async () => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [session('s1')]);
    const invoke = vi.fn(async () => { throw Object.assign(new Error('Session not found'), { code: 'NOT_FOUND' }); });
    await unarchiveSessionAfterSend('s1', 'dev-1', invoke as never);
    expect(remoteSessionStore.getSessions().some((item) => item.id === 's1' && item.status === 'archived')).toBe(false);
  });

  it('uses the host timestamp after a confirmed restoration', async () => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [session('s1')]);
    const invoke = vi.fn(async () => session('s1', { status: 'active', updatedAt: '2026-02-02T00:00:00.000Z' }));
    await unarchiveSessionAfterSend('s1', 'dev-1', invoke as never);
    expect(remoteSessionStore.getSessions().find((item) => item.id === 's1')?.updatedAt).toBe('2026-02-02T00:00:00.000Z');
  });

  it.each([
    ['a deleted task', session('s1', { status: 'deleted' })],
    ['an active task', session('s1', { status: 'active' })],
    ['a Bot-managed task', session('s1', { source: 'bot' })],
    ['a collaboration worker', session('s1', { orcaRole: 'worker' })],
  ])('leaves %s alone', async (_name, row) => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [row]);
    const invoke = vi.fn(async () => ({}));
    await unarchiveSessionAfterSend('s1', 'dev-1', invoke as never);
    expect(invoke).not.toHaveBeenCalled();
    expect(statusOf('s1')).toBe(row.status);
  });
});
