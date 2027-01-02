import { afterEach, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => new Map<string, string>());

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn((key: string) => Promise.resolve(storage.get(key) ?? null)),
    setItem: vi.fn((key: string, value: string) => {
      storage.set(key, value);
      return Promise.resolve();
    }),
    removeItem: vi.fn((key: string) => {
      storage.delete(key);
      return Promise.resolve();
    }),
    getAllKeys: vi.fn(() => Promise.resolve([...storage.keys()])),
    multiRemove: vi.fn((keys: readonly string[]) => {
      for (const key of keys) storage.delete(key);
      return Promise.resolve();
    }),
  },
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  DEVICE_LINK_CAPABILITY_QUEUE_EDIT_LOCK_ID_V1,
  SHARED_TASK_CAPABILITY,
  sharedTaskGuestPeer,
} from '@cindy/device-link';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { setMobileDebugSink, type MobileDebugLevel, type MobileDebugScope } from '@/debug/mobileDebugLog';
import { createMobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { buildQueueRowPresentation } from '@/session/inputProjection';
import { acquireQueueEditLock, commitQueueEdit, releaseQueueEditLockAfter } from '@/session/queueEditLifecycle';
import {
  clearPersistedQueueEditLocks,
  createRemoteQueueEditLock,
  recoverQueueEditUnlocks,
} from '@/session/remoteQueueEditLock';
import { remoteSessionStore } from '@/session/remoteSessionStore';

afterEach(async () => {
  setMobileDebugSink(undefined);
  vi.restoreAllMocks();
  setMobileAuthOwner(null);
  await clearPersistedQueueEditLocks();
  remoteSessionStore.clear();
  storage.clear();
});

function fixture(legacy = false) {
  setMobileAuthOwner('editor');
  const held = new Map<string, string>();
  const calls: unknown[][] = [];
  let offline = false;
  let loseReply = false;
  let rejectNextLock: Error | null = null;
  const invoke = async (device: string, channel: string, args: unknown[]) => {
    const [session, row, locked, options] = args as [string, string, boolean, { editLockId?: string } | undefined];
    calls.push([device, channel, ...args]);
    if (offline) throw new Error('DEVICE_OFFLINE');
    if (locked && rejectNextLock) {
      const error = rejectNextLock;
      rejectNextLock = null;
      throw error;
    }
    if (!legacy) {
      const editLockId = options?.editLockId;
      if (editLockId !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(editLockId)) {
        throw new Error('[INVALID_PARAMS] Invalid queue edit lock id');
      }
      if (locked) held.set(editLockId ?? '', row);
      else held.delete(editLockId ?? '');
    } else {
      if (locked) held.set(row, row);
      else held.delete(row);
    }
    if (loseReply) {
      loseReply = false;
      throw new Error('INVOKE_TIMEOUT');
    }
    return {
      sessionId: session,
      pendingQueue: ['q1', 'q2'].map(clientId => ({ clientId, text: clientId })),
      queueEditLocks: [...held.values()],
      ...(!legacy && locked && options?.editLockId ? { editLockId: options.editLockId } : {}),
    };
  };
  const { input } = createMobileMakerTransport({ deviceId: 'mac', invoke: invoke as RemoteInvoke });
  const onError = vi.fn();
  const edit = (editLockId: string) => createRemoteQueueEditLock({
    owner: getMobileAuthOwner(), deviceId: 'mac', sessionId: 'task', input, editLockId, onError,
  });
  return {
    calls,
    held,
    edit,
    invoke: invoke as RemoteInvoke,
    setOffline(value: boolean) { offline = value; },
    loseReply() { loseReply = true; },
    rejectNextLock(error: Error) { rejectNextLock = error; },
  };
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

it('releases an orphaned edit lock after process restart when the peer reconnects', async () => {
  const f = fixture();
  const active = acquireQueueEditLock(null, 'q1', f.edit('crashed'));
  await active.ready;
  expect([...f.held.keys()]).toEqual(['crashed']);

  // reset-modules: simulate cold start recovery from AsyncStorage
  vi.resetModules();
  const auth = await import('@/auth/authOwnerGeneration');
  const lockModule = await import('@/session/remoteQueueEditLock');
  const sessionStore = await import('@/session/remoteSessionStore');
  auth.setMobileAuthOwner('editor');

  lockModule.recoverQueueEditUnlocks(() => undefined, f.invoke);
  await Promise.resolve();
  await Promise.resolve();
  expect([...f.held.keys()]).toEqual(['crashed']);

  lockModule.recoverQueueEditUnlocks(device => device === 'mac' ? 'restarted-online' : undefined, f.invoke);
  await vi.waitFor(() => {
    expect(f.held.size).toBe(0);
  });
  expect(f.calls).toHaveLength(2);
  expect(f.calls.at(-1)).toEqual(['mac', 'maker:input:set-edit-lock', 'task', 'q1', false, { editLockId: 'crashed' }]);
  expect(sessionStore.remoteSessionStore.getInputProjection('task').queueEditLocks).toEqual([]);
  await vi.waitFor(() => {
    expect(storage.size).toBe(0);
  });
});

it('recovers an edit lock when the lock receipt is lost and exit happens offline', async () => {
  const f = fixture();
  f.loseReply();
  const first = acquireQueueEditLock(null, 'q1', f.edit('lost-ack'));
  await expect(first.ready).rejects.toThrow('INVOKE_TIMEOUT');
  expect([...f.held.keys()]).toEqual(['lost-ack']);

  f.setOffline(true);
  await expect(releaseQueueEditLockAfter(first, null)).rejects.toThrow('DEVICE_OFFLINE');

  f.setOffline(false);
  recoverQueueEditUnlocks(() => 'online', f.invoke);
  await vi.waitFor(() => {
    expect(f.held.size).toBe(0);
  });
  expect(f.calls.at(-1)).toEqual(['mac', 'maker:input:set-edit-lock', 'task', 'q1', false, { editLockId: 'lost-ack' }]);
  expect(remoteSessionStore.getInputProjection('task').queueEditLocks).toEqual([]);
  await vi.waitFor(() => {
    expect(storage.size).toBe(0);
  });
});

it('releases an orphaned lock after restart even when the initial lock receipt was lost', async () => {
  const f = fixture();
  f.loseReply();
  const first = acquireQueueEditLock(null, 'q1', f.edit('lost-ack-crash'));
  await expect(first.ready).rejects.toThrow('INVOKE_TIMEOUT');
  expect([...f.held.keys()]).toEqual(['lost-ack-crash']);

  // reset-modules: simulate cold start recovery from AsyncStorage
  vi.resetModules();
  const auth = await import('@/auth/authOwnerGeneration');
  const lockModule = await import('@/session/remoteQueueEditLock');
  auth.setMobileAuthOwner('editor');

  lockModule.recoverQueueEditUnlocks(() => 'restarted-online', f.invoke);
  await vi.waitFor(() => {
    expect(f.held.size).toBe(0);
  });
  expect(f.calls.at(-1)).toEqual(['mac', 'maker:input:set-edit-lock', 'task', 'q1', false, { editLockId: 'lost-ack-crash' }]);
  await vi.waitFor(() => {
    expect(storage.size).toBe(0);
  });
});

it('cleans up persisted locks on normal cancel, definitive rejection, and legacy peers', async () => {
  const f = fixture();
  const normal = acquireQueueEditLock(null, 'q1', f.edit('normal'));
  await normal.ready;
  await releaseQueueEditLockAfter(normal, null);
  await vi.waitFor(() => {
    expect(storage.size).toBe(0);
  });

  f.rejectNextLock(new Error('PRECONDITION_FAILED: Queued message is no longer editable'));
  const rejected = acquireQueueEditLock(null, 'q1', f.edit('rejected'));
  await expect(rejected.ready).rejects.toThrow('PRECONDITION_FAILED');
  await vi.waitFor(() => {
    expect(storage.size).toBe(0);
  });
  f.setOffline(true);
  await expect(releaseQueueEditLockAfter(rejected, null)).rejects.toThrow('DEVICE_OFFLINE');
  const callsAfterRejectedExit = f.calls.length;
  f.setOffline(false);
  recoverQueueEditUnlocks(() => 'online', f.invoke);
  await Promise.resolve();
  expect(f.calls).toHaveLength(callsAfterRejectedExit);

  const legacyFixture = fixture(true);
  const legacyEdit = acquireQueueEditLock(null, 'q1', legacyFixture.edit('legacy-crash'));
  await legacyEdit.ready;
  await vi.waitFor(() => {
    expect(storage.size).toBe(0);
  });

  // reset-modules: simulate cold start recovery from AsyncStorage
  vi.resetModules();
  const auth = await import('@/auth/authOwnerGeneration');
  const lockModule = await import('@/session/remoteQueueEditLock');
  auth.setMobileAuthOwner('editor');
  lockModule.recoverQueueEditUnlocks(() => 'restarted-online', legacyFixture.invoke);
  await Promise.resolve();
  await Promise.resolve();
  expect(legacyFixture.calls).toHaveLength(1);
});

it('isolates persisted locks by account and clears them on sign-out', async () => {
  const f = fixture();
  const active = acquireQueueEditLock(null, 'q1', f.edit('acct-a-lock'));
  await active.ready;
  const accountKeyA = getMobileAuthOwner().accountKey;
  expect(storage.size).toBe(1);

  // reset-modules: simulate cold start recovery from AsyncStorage
  vi.resetModules();
  const auth = await import('@/auth/authOwnerGeneration');
  const lockModule = await import('@/session/remoteQueueEditLock');
  auth.setMobileAuthOwner('other');
  lockModule.recoverQueueEditUnlocks(() => 'online', f.invoke);
  await Promise.resolve();
  await Promise.resolve();
  expect(f.calls).toHaveLength(1);
  expect([...f.held.keys()]).toEqual(['acct-a-lock']);

  await lockModule.clearPersistedQueueEditLocks(accountKeyA);
  expect(storage.size).toBe(0);

  auth.setMobileAuthOwner('editor');
  lockModule.recoverQueueEditUnlocks(() => 'online', f.invoke);
  await Promise.resolve();
  await Promise.resolve();
  expect(f.calls).toHaveLength(1);
  expect([...f.held.keys()]).toEqual(['acct-a-lock']);
});

it('preserves and releases an orphaned lock without touching a new lock acquired before hydration', async () => {
  const f = fixture();
  const orphaned = acquireQueueEditLock(null, 'q1', f.edit('before-crash'));
  await orphaned.ready;

  // reset-modules: simulate cold start recovery from AsyncStorage
  vi.resetModules();
  const auth = await import('@/auth/authOwnerGeneration');
  const lockModule = await import('@/session/remoteQueueEditLock');
  const lifecycle = await import('@/session/queueEditLifecycle');
  const transport = await import('@/device-link/mobileMakerTransport');
  auth.setMobileAuthOwner('editor');
  const { input } = transport.createMobileMakerTransport({ deviceId: 'mac', invoke: f.invoke });
  const fresh = lifecycle.acquireQueueEditLock(
    null,
    'q2',
    lockModule.createRemoteQueueEditLock({
      owner: auth.getMobileAuthOwner(),
      deviceId: 'mac',
      sessionId: 'task',
      input,
      editLockId: 'after-crash',
      onError: vi.fn(),
    }),
  );
  await fresh.ready;

  lockModule.recoverQueueEditUnlocks(() => 'restarted-online', f.invoke);
  await vi.waitFor(() => {
    expect([...f.held.keys()]).toEqual(['after-crash']);
  });
  expect(f.calls.at(-1)).toEqual(['mac', 'maker:input:set-edit-lock', 'task', 'q1', false, { editLockId: 'before-crash' }]);

  await lifecycle.releaseQueueEditLockAfter(fresh, null);
  expect(f.held.size).toBe(0);
  await vi.waitFor(() => {
    expect(storage.size).toBe(0);
  });
});

it.each(['offline-exit', 'restart'])('never replays an unacknowledged lock onto a legacy peer on %s', async mode => {
  const f = fixture(true);
  f.setOffline(true);
  const failed = acquireQueueEditLock(null, 'q1', f.edit('unacked-legacy'));
  await expect(failed.ready).rejects.toThrow('DEVICE_OFFLINE');
  expect(f.held.size).toBe(0);

  if (mode === 'offline-exit') {
    await expect(releaseQueueEditLockAfter(failed, null)).rejects.toThrow('DEVICE_OFFLINE');
  }

  f.setOffline(false);
  f.held.set('q1', 'q1');

  if (mode === 'restart') {
    // reset-modules: simulate cold start recovery from AsyncStorage
    vi.resetModules();
    const auth = await import('@/auth/authOwnerGeneration');
    const lockModule = await import('@/session/remoteQueueEditLock');
    auth.setMobileAuthOwner('editor');
    lockModule.recoverQueueEditUnlocks(() => 'restarted-online', f.invoke);
  } else {
    recoverQueueEditUnlocks(() => 'online', f.invoke);
  }

  await vi.waitFor(() => {
    expect(storage.size).toBe(0);
  });
  expect([...f.held.keys()]).toEqual(['q1']);
  const unlockCallsForRow = f.calls.filter(call => call[3] === 'q1' && call[4] === false && call[5]);
  expect(unlockCallsForRow).toHaveLength(mode === 'offline-exit' ? 1 : 0);
});

it.each(['offline-exit', 'restart'])('recovers an unacknowledged lock on an ID-capable shared-task peer on %s', async mode => {
  setMobileAuthOwner('editor');
  const peer = sharedTaskGuestPeer('shared-1', 'member-1', 'mac');
  const held = new Map<string, string>();
  const calls: unknown[][] = [];
  let offline = false;
  let loseReply = true;
  const invoke = async (device: string, channel: string, args: unknown[]) => {
    const [session, row, locked, options] = args as [string, string, boolean, { editLockId?: string } | undefined];
    calls.push([device, channel, ...args]);
    if (offline) throw new Error('DEVICE_OFFLINE');
    if (row !== 'q1') throw new Error('[PERMISSION_DENIED] SharedTask task access denied');
    const editLockId = options?.editLockId;
    if (editLockId !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(editLockId)) {
      throw new Error('[INVALID_PARAMS] Invalid queue edit lock id');
    }
    if (locked) held.set(editLockId ?? '', row);
    else held.delete(editLockId ?? '');
    if (loseReply) {
      loseReply = false;
      throw new Error('INVOKE_TIMEOUT');
    }
    return {
      sessionId: session,
      pendingQueue: [{ clientId: 'q1', text: 'q1' }],
      queueEditLocks: [...held.values()],
      ...(locked && editLockId ? { editLockId } : {}),
    };
  };
  const openLink = vi.fn(async () => {
    if (offline) throw new Error('DEVICE_OFFLINE');
    return {
      capabilities: [
        DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
        SHARED_TASK_CAPABILITY,
        DEVICE_LINK_CAPABILITY_QUEUE_EDIT_LOCK_ID_V1,
      ],
    };
  });
  const { input } = createMobileMakerTransport({ deviceId: peer, invoke: invoke as RemoteInvoke });
  const first = acquireQueueEditLock(
    null,
    'q1',
    createRemoteQueueEditLock({
      owner: getMobileAuthOwner(),
      deviceId: peer,
      sessionId: 'task',
      input,
      editLockId: 'shared-lost-ack',
      onError: vi.fn(),
    }),
  );
  await expect(first.ready).rejects.toThrow('INVOKE_TIMEOUT');
  expect([...held.keys()]).toEqual(['shared-lost-ack']);

  if (mode === 'offline-exit') {
    offline = true;
    await expect(releaseQueueEditLockAfter(first, null)).rejects.toThrow('DEVICE_OFFLINE');
    offline = false;
    recoverQueueEditUnlocks(device => device === peer ? 'online' : undefined, invoke as RemoteInvoke, openLink);
  } else {
    // reset-modules: simulate cold start recovery from AsyncStorage
    vi.resetModules();
    const auth = await import('@/auth/authOwnerGeneration');
    const lockModule = await import('@/session/remoteQueueEditLock');
    auth.setMobileAuthOwner('editor');
    lockModule.recoverQueueEditUnlocks(device => device === peer ? 'restarted-online' : undefined, invoke as RemoteInvoke, openLink);
  }

  await vi.waitFor(() => {
    expect(held.size).toBe(0);
  });
  expect(openLink).toHaveBeenCalledWith(peer);
  expect(calls.some(call => call[3] !== 'q1')).toBe(false);
  expect(calls.at(-1)).toEqual([peer, 'maker:input:set-edit-lock', 'task', 'q1', false, { editLockId: 'shared-lost-ack' }]);
  await vi.waitFor(() => {
    expect(storage.size).toBe(0);
  });
});

it.each(['offline-exit', 'restart'])('never replays an unacknowledged lock on a legacy shared-task peer on %s', async mode => {
  setMobileAuthOwner('editor');
  const peer = sharedTaskGuestPeer('shared-1', 'member-1', 'mac');
  const held = new Map<string, string>();
  const calls: unknown[][] = [];
  let offline = true;
  const invoke = async (device: string, channel: string, args: unknown[]) => {
    const [session, row, locked] = args as [string, string, boolean];
    calls.push([device, channel, ...args]);
    if (offline) throw new Error('DEVICE_OFFLINE');
    if (row !== 'q1') throw new Error('[PERMISSION_DENIED] SharedTask task access denied');
    if (locked) held.set(row, row);
    else held.delete(row);
    return {
      sessionId: session,
      pendingQueue: [{ clientId: 'q1', text: 'q1' }],
      queueEditLocks: [...held.values()],
    };
  };
  const openLink = vi.fn(async () => ({
    capabilities: [DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1, SHARED_TASK_CAPABILITY],
  }));
  const { input } = createMobileMakerTransport({ deviceId: peer, invoke: invoke as RemoteInvoke });
  const failed = acquireQueueEditLock(
    null,
    'q1',
    createRemoteQueueEditLock({
      owner: getMobileAuthOwner(),
      deviceId: peer,
      sessionId: 'task',
      input,
      editLockId: 'shared-legacy',
      onError: vi.fn(),
    }),
  );
  await expect(failed.ready).rejects.toThrow('DEVICE_OFFLINE');

  if (mode === 'offline-exit') {
    await expect(releaseQueueEditLockAfter(failed, null)).rejects.toThrow('DEVICE_OFFLINE');
  }

  offline = false;
  held.set('q1', 'q1');

  if (mode === 'restart') {
    // reset-modules: simulate cold start recovery from AsyncStorage
    vi.resetModules();
    const auth = await import('@/auth/authOwnerGeneration');
    const lockModule = await import('@/session/remoteQueueEditLock');
    auth.setMobileAuthOwner('editor');
    lockModule.recoverQueueEditUnlocks(device => device === peer ? 'restarted-online' : undefined, invoke as RemoteInvoke, openLink);
  } else {
    recoverQueueEditUnlocks(device => device === peer ? 'online' : undefined, invoke as RemoteInvoke, openLink);
  }

  await vi.waitFor(() => {
    expect(storage.size).toBe(0);
  });
  expect(openLink).toHaveBeenCalledWith(peer);
  expect([...held.keys()]).toEqual(['q1']);
  expect(calls.some(call => call[3] !== 'q1')).toBe(false);
  const unlockCalls = calls.filter(call => call[4] === false);
  expect(unlockCalls).toHaveLength(mode === 'offline-exit' ? 1 : 0);
});

it('records controlled throttled diagnostics and recovery on storage degradation without leaking metadata', async () => {
  const logs: Array<{ level: MobileDebugLevel; scope: MobileDebugScope; args: unknown[] }> = [];
  setMobileDebugSink((level, scope, args) => {
    logs.push({ level, scope, args });
  });
  let now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);

  const f = fixture();
  const setItemMock = vi.mocked(AsyncStorage.setItem);
  const removeItemMock = vi.mocked(AsyncStorage.removeItem);
  const getItemMock = vi.mocked(AsyncStorage.getItem);

  setItemMock.mockRejectedValue(new Error('SQLITE_FULL: database or disk is full for global:editor / secret-lock'));
  const first = acquireQueueEditLock(null, 'q1', f.edit('secret-lock-1'));
  await first.ready;
  expect([...f.held.keys()]).toEqual(['secret-lock-1']);
  expect(logs).toEqual([
    {
      level: 'warn',
      scope: 'recovery',
      args: ['queue edit lock storage degraded', { operation: 'persist', stage: 'write', code: 'STORAGE_FULL' }],
    },
  ]);
  expect(JSON.stringify(logs)).not.toContain('editor');
  expect(JSON.stringify(logs)).not.toContain('secret-lock');
  expect(JSON.stringify(logs)).not.toContain('mac');
  expect(JSON.stringify(logs)).not.toContain('task');

  now += 5_000;
  const second = acquireQueueEditLock(null, 'q2', f.edit('secret-lock-2'));
  await second.ready;
  expect(logs).toHaveLength(1);

  now += 30_000;
  const third = acquireQueueEditLock(null, 'q1', f.edit('secret-lock-3'));
  await third.ready;
  expect(logs).toHaveLength(2);
  expect(logs[1]).toEqual({
    level: 'warn',
    scope: 'recovery',
    args: [
      'queue edit lock storage degraded',
      { operation: 'persist', stage: 'write', code: 'STORAGE_FULL', suppressed: 3 },
    ],
  });

  setItemMock.mockImplementation((key: string, value: string) => {
    storage.set(key, value);
    return Promise.resolve();
  });
  const recovered = acquireQueueEditLock(null, 'q1', f.edit('recovered-lock'));
  await recovered.ready;
  expect(logs.at(-1)).toEqual({
    level: 'info',
    scope: 'recovery',
    args: ['queue edit lock storage recovered', { operation: 'persist', stage: 'write', suppressed: 1 }],
  });

  removeItemMock.mockRejectedValueOnce(new Error('SQLITE_IOERR: disk I/O error'));
  await releaseQueueEditLockAfter(recovered, null);
  await vi.waitFor(() => {
    expect(logs.some(entry =>
      entry.level === 'warn'
      && entry.scope === 'recovery'
      && JSON.stringify(entry.args) === JSON.stringify([
        'queue edit lock storage degraded',
        { operation: 'remove', stage: 'write', code: 'STORAGE_IO_ERROR' },
      ]),
    )).toBe(true);
  });

  removeItemMock.mockRejectedValueOnce(new Error('storage backend unavailable'));
  await clearPersistedQueueEditLocks(getMobileAuthOwner().accountKey);
  expect(logs.at(-1)).toEqual({
    level: 'warn',
    scope: 'recovery',
    args: ['queue edit lock storage degraded', { operation: 'clear', stage: 'remove', code: 'STORAGE_UNAVAILABLE' }],
  });

  setMobileAuthOwner('hydrate-err-user');
  getItemMock.mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));
  recoverQueueEditUnlocks(() => 'online', f.invoke);
  await vi.waitFor(() => {
    expect(logs.at(-1)).toEqual({
      level: 'warn',
      scope: 'recovery',
      args: ['queue edit lock storage degraded', { operation: 'hydrate', stage: 'read', code: 'STORAGE_LOCKED' }],
    });
  });

  recoverQueueEditUnlocks(() => 'online', f.invoke);
  await vi.waitFor(() => {
    expect(logs.at(-1)).toEqual({
      level: 'info',
      scope: 'recovery',
      args: ['queue edit lock storage recovered', { operation: 'hydrate', stage: 'read' }],
    });
  });

  await clearPersistedQueueEditLocks(getMobileAuthOwner().accountKey);
});
