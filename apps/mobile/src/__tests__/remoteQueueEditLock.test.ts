import { afterEach, expect, it, vi } from 'vitest';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { createMobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { buildQueueRowPresentation } from '@/session/inputProjection';
import { acquireQueueEditLock, commitQueueEdit, releaseQueueEditLockAfter } from '@/session/queueEditLifecycle';
import { createRemoteQueueEditLock, recoverQueueEditUnlocks } from '@/session/remoteQueueEditLock';
import { remoteSessionStore } from '@/session/remoteSessionStore';

afterEach(() => {
  setMobileAuthOwner(null);
  remoteSessionStore.clear();
});

function fixture(legacy = false) {
  setMobileAuthOwner('editor');
  const held = new Map<string, string>();
  const calls: unknown[][] = [];
  let offline = false;
  let loseReply = false;
  const invoke = async (device: string, channel: string, args: unknown[]) => {
    const [session, row, locked, options] = args as [string, string, boolean, { editLockId: string }];
    calls.push([device, channel, ...args]);
    if (offline) throw new Error('DEVICE_OFFLINE');
    if (locked) held.set(options.editLockId, row);
    else held.delete(options.editLockId);
    if (loseReply) {
      loseReply = false;
      throw new Error('INVOKE_TIMEOUT');
    }
    return {
      sessionId: session,
      pendingQueue: ['q1', 'q2'].map(clientId => ({ clientId, text: clientId })),
      queueEditLocks: [...held.values()],
      ...(!legacy && locked ? { editLockId: options.editLockId } : {}),
    };
  };
  const { input } = createMobileMakerTransport({ deviceId: 'mac', invoke: invoke as RemoteInvoke });
  const onError = vi.fn();
  const edit = (editLockId: string) => createRemoteQueueEditLock({
    owner: getMobileAuthOwner(), deviceId: 'mac', sessionId: 'task', input, editLockId, onError,
  });
  return { calls, held, edit, setOffline(value: boolean) { offline = value; }, loseReply() { loseReply = true; } };
}

it('recovers an exited editor after disconnect without releasing a newer edit of the same row', async () => {
  const f = fixture();
  const first = acquireQueueEditLock(null, 'q1', f.edit('old'));
  await first.ready;
  f.setOffline(true);
  await expect(releaseQueueEditLockAfter(first, null)).rejects.toThrow('DEVICE_OFFLINE');
  const projection = remoteSessionStore.getInputProjection('task');
  const actions = buildQueueRowPresentation({
    item: { clientId: 'q1', text: 'q1' }, projection, originalIndex: 0, queueLength: 2,
  }).actions;
  expect(actions.edit.disabled).toBe(true);
  expect(actions.remove.disabled).toBe(false);
  f.setOffline(false);
  const next = acquireQueueEditLock(null, 'q1', f.edit('new'));
  await next.ready;
  recoverQueueEditUnlocks(() => undefined);
  expect([...f.held.keys()]).toEqual(['old', 'new']);
  recoverQueueEditUnlocks(device => device === 'mac' ? 'online' : undefined);
  recoverQueueEditUnlocks(() => 'online');
  expect([...f.held.keys()]).toEqual(['new']);
  expect(f.calls.at(-1)).toEqual(['mac', 'maker:input:set-edit-lock', 'task', 'q1', false, { editLockId: 'old' }]);
  await releaseQueueEditLockAfter(next, null);
  expect(f.held.size).toBe(0);
  expect(remoteSessionStore.getInputProjection('task').queueEditLocks).toEqual([]);
  expect(f.calls).toHaveLength(6);
});

it('releases the original device without overwriting a migrated session projection', async () => {
  const f = fixture();
  const edit = acquireQueueEditLock(null, 'q1', f.edit('original'));
  await edit.ready;
  f.setOffline(true);
  await expect(releaseQueueEditLockAfter(edit, null)).rejects.toThrow('DEVICE_OFFLINE');
  remoteSessionStore.setDeviceSessions('new-mac', 'Mac', [{
    id: 'task', userId: 'editor', title: 'task', workingDir: '/repo', workspaceKind: 'project',
    model: 'claude', effort: 'medium', permissionMode: 'default', fastMode: false, status: 'active',
    agentKind: 'cc', userSendAt: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }]);
  remoteSessionStore.setInputProjection('task', { sessionId: 'task', queueEditLocks: ['new-row'] });
  const before = remoteSessionStore.getInputProjection('task');
  f.setOffline(false);
  recoverQueueEditUnlocks(() => 'back');
  await Promise.resolve();
  await Promise.resolve();
  expect(f.held.size).toBe(0);
  expect(remoteSessionStore.getInputProjection('task')).toBe(before);
});

it('continues a switch and retries only the exited row when the first unlock is lost', async () => {
  const f = fixture();
  const first = acquireQueueEditLock(null, 'q1', f.edit('one'));
  await first.ready;
  f.setOffline(true);
  const next = acquireQueueEditLock(first, 'q2', f.edit('two'));
  await expect(next.ready).rejects.toThrow('DEVICE_OFFLINE');
  f.setOffline(false);
  recoverQueueEditUnlocks(() => 'online');
  expect(f.held.size).toBe(0);
  await releaseQueueEditLockAfter(next, null);
  expect(f.calls.map(call => call[3])).toEqual(['q1', 'q1', 'q1', 'q2', 'q1', 'q2']);
});

it('waits for an in-flight save on unmount and tolerates a lost unlock receipt', async () => {
  const f = fixture();
  const first = acquireQueueEditLock(null, 'q1', f.edit('saving'));
  await first.ready;
  let finish!: () => void;
  const saving = new Promise<void>(resolve => { finish = resolve; });
  const release = releaseQueueEditLockAfter(first, saving);
  expect(f.calls).toHaveLength(1);
  f.loseReply();
  finish();
  await expect(release).rejects.toThrow('INVOKE_TIMEOUT');
  expect(f.held.size).toBe(0);
  expect(f.calls.map(call => call[4])).toEqual([true, false, false]);
  expect(remoteSessionStore.getInputProjection('task').queueEditLocks).toEqual([]);
});

it('keeps a failed save locked until the editor exits and never replays the update', async () => {
  const f = fixture();
  const first = acquireQueueEditLock(null, 'q1', f.edit('save'));
  await first.ready;
  const update = vi.fn(() => true);
  f.setOffline(true);
  await expect(commitQueueEdit(first, update)).rejects.toThrow('DEVICE_OFFLINE');
  recoverQueueEditUnlocks(() => 'online');
  expect(f.calls).toHaveLength(2);
  await expect(releaseQueueEditLockAfter(first, null)).rejects.toThrow('DEVICE_OFFLINE');
  f.setOffline(false);
  recoverQueueEditUnlocks(() => 'back');
  expect(f.held.size).toBe(0);
  expect(update).toHaveBeenCalledOnce();
});

it.each(['legacy', 'signed-out'])('never replays a release for a %s peer or owner', async mode => {
  const f = fixture(mode === 'legacy');
  const first = acquireQueueEditLock(null, 'q1', f.edit('one'));
  await first.ready;
  f.setOffline(true);
  await expect(releaseQueueEditLockAfter(first, null)).rejects.toThrow('DEVICE_OFFLINE');
  if (mode === 'signed-out') setMobileAuthOwner('other');
  f.setOffline(false);
  recoverQueueEditUnlocks(() => 'online');
  expect(f.calls).toHaveLength(mode === 'legacy' ? 2 : 3);
  expect(f.held.size).toBe(1);
});
