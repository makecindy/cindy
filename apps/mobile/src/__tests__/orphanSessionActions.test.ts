import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { describe, expect, it, vi } from 'vitest';
import { isRemoteSessionDeletionUnknown } from '@cindy/device-link';
import { patchSessionWithDeleteTarget } from '@cindy/maker-shared/device-link-contract';
import { isExplicitRemoteNotFoundError, isMissingRemoteSessionRow } from '@/session/newSessionWorktree';
import { createLatestWriteGuard, createSessionWriteQueue, pickWriteFields, retryPatchWhileLatest, writeGuardFields } from '@/session/swipeRowRegistry';
import { createDisclosureController, commitRegisteredLevel, detachDisclosureScope, runDisclosure } from '@/session/listDisclosureController';
import { cacheConfirmedHomeSessionStatus, cacheHomeListSnapshot, getCachedHomeListSnapshot, removeMissingHomeSession } from '@/session/mobileHomeListCache';
import { remoteSessionStore, sessionPendingWrites } from '@/session/remoteSessionStore';
import {
  beginOnlineInboxWrite, getMobileOfflineInboxIntent, hydrateMobileOfflineInboxIntents, isOfflineInboxTransientError,
  queueMobileOfflineInboxComplete,
} from '@/session/offlineInboxIntents';
import type { RemoteSession } from '@/session/types';
import { callbackExpression } from './fixtures/callbackExpression';

vi.mock('@react-native-async-storage/async-storage', () => {
  const data = new Map<string, string>();
  return { default: {
    getItem: async (key: string) => data.get(key) ?? null,
    setItem: async (key: string, value: string) => { data.set(key, value); },
    removeItem: async (key: string) => { data.delete(key); },
    getAllKeys: async () => [...data.keys()],
    multiRemove: async (keys: string[]) => { for (const key of keys) data.delete(key); },
  } };
});

function callback(file: string, name: string, bindings: Record<string, unknown>) {
  const source = ts.createSourceFile(file, readFileSync(resolve(process.cwd(), file), 'utf8'),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let expression: ts.Expression | undefined;
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) {
      expression = callbackExpression(node.initializer) ?? expression;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!expression) throw new Error(`Missing production callback ${name}`);
  const lookup = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'getSessionForWrite');
  const compiled = ts.transpileModule(`${lookup?.getText(source) ?? ''}
    const fn = ${expression.getText(source)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(...Object.keys(bindings), `${compiled}; return fn;`)(...Object.values(bindings));
}

const session = { id: 's1', status: 'active', canonicalDeviceId: 'rpc', deviceLinkDeviceId: 'shard', deviceLinkDeviceName: 'PC' };
function fixture() {
  let reject!: (error: Error) => void;
  let resolve!: (value: unknown) => void;
  const pending = new Promise((done, fail) => { resolve = done; reject = fail; });
  const store = {
    applySessionPatch: vi.fn(), upsertDeviceSession: vi.fn(), requestReseed: vi.fn(),
    beginSessionListRemovalPreview: vi.fn(() => vi.fn()),
    getSessions: () => [session],
    getDeviceSessions(deviceId: string) {
      return this.getSessions().filter(row => row.deviceLinkDeviceId === deviceId || row.canonicalDeviceId === deviceId);
    },
  };
  const release = vi.fn();
  const isLatest = vi.fn(() => true);
  const bindings = {
    currentSession: session, deviceId: 'rpc', sessionId: session.id, preferredRpcDeviceId: 'rpc',
    resolveSessionWriteDevices: () => ({ rpcDeviceId: 'rpc', shardId: 'shard' }),
    sessionMetaWriteGuard: { begin: () => ({ isLatest }) },
    sessionMetaWriteQueue: { enqueue: vi.fn((_id, _fields, send) => send()) },
    invoke: () => pending, retryPatchWhileLatest, patchSessionWithDeleteTarget,
    getMobileAuthOwner: () => ({ accountId: 'owner' }), removeMissingHomeSession: vi.fn(),
    cacheConfirmedHomeSessionStatus: vi.fn(), isMobileAuthOwnerCurrent: () => true,
    sessionPendingWrites: { track: () => release, consumeMaskedPush: () => false, pendingFields: () => [] },
    pendingReminders: new Set(), remindersInFlight: () => [], isOfflineInboxTransientError,
    remoteSessionStore: store, isExplicitRemoteNotFoundError, isMissingRemoteSessionRow, isRemoteSessionDeletionUnknown, pickWriteFields, writeGuardFields,
    captureMobileRemoteControlScope: () => () => true,
    goBackToHome: vi.fn(), prepareSessionRemovalAdvance: undefined as undefined | ((target: unknown, options?: unknown) => { commit: () => boolean; cancel: () => void }),
    Alert: { alert: vi.fn() }, humanizeRemoteError: String,
    userIdRef: { current: 'owner' }, beginOnlineInboxWrite: vi.fn(() => undefined),
    animateListChange: undefined, t: (key: string) => key,
    withNewSessionCreationRemoval: (_sid: string, _device: string, _status: string, remove: () => Promise<unknown>) => remove(),
  };
  Object.assign(bindings, {
    patchSessionFromList: callback('src/session/useSessionListActions.ts', 'patchSession', bindings),
    sessionSubscriptionIdentity: 'page', sessionSubscriptionIdentityRef: { current: 'page' },
  });
  return { bindings, resolve, reject, store, release, isLatest };
}
const gone = () => new Error('[NOT_FOUND] Session does not exist');
const tick = () => new Promise((done) => setTimeout(done, 0));

describe('orphan task status actions', () => {
  it.each(['confirm', 'cancel', 'superseded', 'left-page', 'fail'] as const)(
    'detail archive shares the list transaction during %s', async (outcome) => {
      const f = fixture();
      const identityRef = { current: 'page' as string | null };
      const patchSessionFromList = callback('src/session/useSessionListActions.ts', 'patchSession', f.bindings);
      const patchDetail = callback('app/sessions/[sessionId].tsx', 'patchSessionMeta', {
        ...f.bindings, patchSessionFromList,
        sessionSubscriptionIdentity: 'page', sessionSubscriptionIdentityRef: identityRef,
      });
      let decide!: (ok: boolean) => void;
      const decision = new Promise<boolean>(resolve => { decide = resolve; });
      const request = patchDetail({ status: 'archived' }, () => decision);
      expect(f.store.beginSessionListRemovalPreview).toHaveBeenCalledWith('s1');
      expect(f.store.applySessionPatch).not.toHaveBeenCalled();
      expect(f.bindings.goBackToHome).not.toHaveBeenCalled();
      if (outcome === 'superseded') f.isLatest.mockReturnValue(false);
      if (outcome === 'left-page') identityRef.current = null;
      decide(outcome !== 'cancel');
      if (outcome === 'confirm' || outcome === 'fail') {
        await vi.waitFor(() => expect(f.bindings.sessionMetaWriteQueue.enqueue).toHaveBeenCalledOnce());
        expect(f.bindings.goBackToHome).toHaveBeenCalledOnce();
        if (outcome === 'fail') f.reject(new Error('offline'));
        else f.resolve({ ...session, status: 'archived' });
      }
      await request;
      expect(f.store.beginSessionListRemovalPreview.mock.results[0].value).toHaveBeenCalledOnce();
      if (outcome === 'confirm') {
        expect(f.bindings.cacheConfirmedHomeSessionStatus).toHaveBeenCalledWith(
          'owner', 'shard', 's1', expect.objectContaining({ status: 'archived' }), expect.any(Function), 'owner',
        );
      } else {
        expect(f.bindings.cacheConfirmedHomeSessionStatus).not.toHaveBeenCalled();
      }
      if (outcome === 'fail') {
        expect(f.store.upsertDeviceSession).toHaveBeenCalledWith('shard', 'PC', session);
        expect(f.bindings.Alert.alert).toHaveBeenCalled();
      } else {
        expect(f.store.upsertDeviceSession).not.toHaveBeenCalled();
        expect(f.bindings.Alert.alert).not.toHaveBeenCalled();
      }
      if (!['confirm', 'fail'].includes(outcome)) {
        expect(f.bindings.sessionMetaWriteQueue.enqueue).not.toHaveBeenCalled();
        expect(f.bindings.goBackToHome).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    { status: 'archived' as const, hasNext: true, outcome: 'confirm' as const },
    { status: 'archived' as const, hasNext: false, outcome: 'confirm' as const },
    { status: 'archived' as const, hasNext: true, outcome: 'cancel' as const },
    { status: 'deleted' as const, hasNext: true, outcome: 'confirm' as const },
    { status: 'deleted' as const, hasNext: false, outcome: 'confirm' as const },
    { status: 'deleted' as const, hasNext: true, outcome: 'fail' as const },
  ])('detail $status advances in dual-pane before going Home (hasNext=$hasNext, $outcome)', async ({ status, hasNext, outcome }) => {
    const f = fixture();
    const order: string[] = [];
    const advance = vi.fn((onNoNext: () => void) => {
      order.push('advance');
      if (!hasNext) onNoNext();
      return hasNext;
    });
    const cancel = vi.fn(() => {
      order.push('cancel');
    });
    f.store.beginSessionListRemovalPreview.mockImplementation(() => {
      order.push('preview');
      return vi.fn();
    });
    const prepareSessionRemovalAdvance = vi.fn((_target, { onNoNext }: { onNoNext: () => void }) => {
      order.push('snapshot');
      return { commit: () => advance(onNoNext), cancel };
    });
    const patchSession = callback('src/session/useSessionListActions.ts', 'patchSession', f.bindings);
    const patchSessionFromList = callback('src/session/useSessionListActions.ts', 'patchSessionWithoutOutcome', { patchSession });
    const patchDetail = callback('app/sessions/[sessionId].tsx', 'patchSessionMeta', {
      ...f.bindings,
      patchSessionFromList,
      prepareSessionRemovalAdvance,
      sessionSubscriptionIdentity: 'page',
      sessionSubscriptionIdentityRef: { current: 'page' },
    });
    let decide!: (ok: boolean) => void;
    const decision = new Promise<boolean>((resolve) => { decide = resolve; });
    const req = status === 'archived'
      ? patchDetail({ status }, () => decision)
      : patchDetail({ status });
    if (status === 'archived') {
      expect(order).toEqual(['snapshot', 'preview']);
      expect(advance).not.toHaveBeenCalled();
      expect(f.bindings.goBackToHome).not.toHaveBeenCalled();
      decide(outcome === 'confirm');
      if (outcome === 'confirm') {
        await vi.waitFor(() => expect(f.bindings.sessionMetaWriteQueue.enqueue).toHaveBeenCalledOnce());
        f.resolve({ ...session, status });
      }
      await req;
    } else {
      await tick();
      expect(order).toEqual(['snapshot']);
      expect(f.store.applySessionPatch).toHaveBeenCalled();
      if (outcome === 'fail') f.reject(new Error('permission denied'));
      else f.resolve({ ...session, status });
      await req;
    }
    if (outcome !== 'confirm') {
      expect(advance).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledOnce();
      expect(f.bindings.goBackToHome).not.toHaveBeenCalled();
      return;
    }
    expect(advance).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    if (hasNext) {
      expect(f.bindings.goBackToHome).not.toHaveBeenCalled();
    } else {
      expect(f.bindings.goBackToHome).toHaveBeenCalledOnce();
    }
  });

  it.each(['cancel', 'superseded', 'fail'] as const)('optimistic archive handles preflight %s', async (outcome) => {
    const f = fixture();
    let finish!: (confirmed: boolean) => void;
    let fail!: (error: Error) => void;
    const preparation = new Promise<boolean>((resolve, reject) => { finish = resolve; fail = reject; });
    const patch = callback('src/session/useSessionListActions.ts', 'patchSession', f.bindings);
    const request = patch(session, { status: 'archived' }, () => preparation);
    expect(f.store.beginSessionListRemovalPreview).toHaveBeenCalledWith('s1');
    expect(f.store.applySessionPatch).not.toHaveBeenCalled();
    expect(f.bindings.sessionMetaWriteQueue.enqueue).not.toHaveBeenCalled();
    if (outcome === 'superseded') f.isLatest.mockReturnValue(false);
    if (outcome === 'fail') {
      fail(new Error('preflight failed'));
      await expect(request).rejects.toThrow('preflight failed');
    } else {
      finish(outcome !== 'cancel');
      await request;
    }
    expect(f.bindings.sessionMetaWriteQueue.enqueue).not.toHaveBeenCalled();
    expect(f.store.upsertDeviceSession).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalled();
    expect(f.store.beginSessionListRemovalPreview.mock.results[0].value).toHaveBeenCalledOnce();
  });

  it.each(['title', 'pinnedAt', 'status'] as const)('cancelled archive preserves a pending %s write', async (field) => {
    const f = fixture();
    const guard = createLatestWriteGuard();
    const prior = guard.begin(session.id, [field]);
    let finish!: (confirmed: boolean) => void;
    const preparation = new Promise<boolean>(resolve => { finish = resolve; });
    const patch = callback('src/session/useSessionListActions.ts', 'patchSession', {
      ...f.bindings, sessionMetaWriteGuard: guard,
    });
    const request = patch(session, { status: 'archived' }, () => preparation);
    expect(prior.isLatest()).toBe(true);
    finish(false);
    await request;
    const send = vi.fn(async () => ({ [field]: 'saved' }));
    expect(await retryPatchWhileLatest(prior.isLatest, send)).toEqual({ [field]: 'saved' });
    expect(send).toHaveBeenCalledOnce();
    expect(f.store.upsertDeviceSession).not.toHaveBeenCalled();
  });

  it('a later status write prevents delayed archive confirmation from committing', async () => {
    const f = fixture();
    const guard = createLatestWriteGuard();
    let finish!: (confirmed: boolean) => void;
    const preparation = new Promise<boolean>(resolve => { finish = resolve; });
    const patch = callback('src/session/useSessionListActions.ts', 'patchSession', {
      ...f.bindings, sessionMetaWriteGuard: guard,
    });
    const request = patch(session, { status: 'archived' }, () => preparation);
    guard.begin(session.id, ['status']);
    finish(true);
    await request;
    expect(f.bindings.sessionMetaWriteQueue.enqueue).not.toHaveBeenCalled();
    expect(f.store.applySessionPatch).not.toHaveBeenCalled();
    expect(f.store.beginSessionListRemovalPreview.mock.results[0].value).toHaveBeenCalledOnce();
  });

  it('confirmed archive supersedes old writes and rolls back to metadata saved during preflight', async () => {
    const f = fixture();
    const guard = createLatestWriteGuard();
    const prior = guard.begin(session.id, ['title']);
    const updatedRow = { ...session, title: 'Saved during preflight' };
    f.store.getSessions = () => [updatedRow];
    const patch = callback('src/session/useSessionListActions.ts', 'patchSession', {
      ...f.bindings, sessionMetaWriteGuard: guard,
    });
    const request = patch(session, { status: 'archived' }, async () => true);
    await tick();
    expect(prior.isLatest()).toBe(false);
    expect(f.store.applySessionPatch).toHaveBeenCalledWith('shard', 's1', {
      status: 'archived',
      archivedAt: expect.any(String),
      snoozedUntil: null,
      snoozedAt: null,
    });
    f.reject(new Error('network unavailable'));
    await expect(request).rejects.toThrow('network unavailable');
    expect(f.store.upsertDeviceSession).toHaveBeenCalledWith('shard', 'PC', updatedRow);
  });

  it('pairs a cancelled preview with its release when list animation defers the mutation', async () => {
    const f = fixture();
    const controller = createDisclosureController();
    controller.setLevel = vi.fn();
    const prepare = vi.fn(async () => false);
    const patch = callback('src/session/useSessionListActions.ts', 'patchSession', {
      ...f.bindings, animateListChange: (apply: () => void) => runDisclosure(controller, apply, 1, true),
    });
    const request = patch(session, { status: 'archived' }, prepare);
    expect(prepare).not.toHaveBeenCalled();
    commitRegisteredLevel(controller, 1);
    await request;
    expect(f.store.beginSessionListRemovalPreview.mock.results[0].value).toHaveBeenCalledOnce();
    expect(f.store.applySessionPatch).not.toHaveBeenCalled();
    detachDisclosureScope(controller);
  });
  it.each(['archived', 'active'])('list status %s retires the mirror without rollback', async (status) => {
    const f = fixture();
    const patch = callback('src/session/useSessionListActions.ts', 'patchSession', f.bindings);
    const request = patch(session, { status });
    f.reject(new Error('[NOT_FOUND] Session 不存在'));
    await request;
    expect(f.store.applySessionPatch).toHaveBeenLastCalledWith('shard', 's1', { status: 'deleted' });
    expect(f.store.upsertDeviceSession).not.toHaveBeenCalled();
    if (status === 'archived') expect(f.bindings.removeMissingHomeSession).toHaveBeenCalledWith('owner', 'shard', 's1', expect.any(Function), 'owner');
    else expect(f.store.requestReseed).toHaveBeenCalledWith('shard');
    expect(f.release).toHaveBeenCalled();
  });

  it('keeps ordinary failures on the rollback path', async () => {
    const f = fixture();
    const patch = callback('src/session/useSessionListActions.ts', 'patchSession', f.bindings);
    const request = patch(session, { status: 'archived' });
    f.reject(new Error('network unavailable'));
    await expect(request).rejects.toThrow('network unavailable');
    expect(f.store.upsertDeviceSession).toHaveBeenCalledWith('shard', 'PC', session);
  });

  it('does not let an obsolete list write retire a newer task state', async () => {
    const f = fixture();
    const patch = callback('src/session/useSessionListActions.ts', 'patchSession', f.bindings);
    const request = patch(session, { status: 'archived' });
    await tick();
    f.isLatest.mockReturnValue(false);
    f.reject(gone());
    await expect(request).rejects.toThrow('NOT_FOUND');
    expect(f.store.applySessionPatch).toHaveBeenCalledTimes(1);
  });

  it.each(['archived', 'deleted'])('late %s detail response does not navigate away from the next page', async (status) => {
    const f = fixture();
    const patch = callback('app/sessions/[sessionId].tsx', 'patchSessionMeta', f.bindings);
    patch({ status });
    await tick();
    expect(f.bindings.goBackToHome).toHaveBeenCalledTimes(1);
    f.reject(gone());
    await tick();
    expect(f.bindings.goBackToHome).toHaveBeenCalledTimes(1);
    expect(f.store.upsertDeviceSession).toHaveBeenCalledWith('shard', 'PC', session);
    expect(f.bindings.Alert.alert).toHaveBeenCalledWith('session.screen.operationFailed', expect.any(String));
    expect(f.release).toHaveBeenCalled();
  });

  it('detail delete preserves only the appropriate cold rows', async () => {
    for (const missing of [true, false]) {
      const f = fixture();
      const row = { ...session, createdAt: '2026-11-01T00:00:00Z' } as RemoteSession;
      const sibling = { ...row, id: 'keep' };
      remoteSessionStore.clear();
      remoteSessionStore.setDeviceSessions('shard', 'PC', [row, sibling]);
      await cacheHomeListSnapshot('owner', [row, sibling]);
      await cacheHomeListSnapshot('another', [row]);
      const bindings = { ...f.bindings, remoteSessionStore, removeMissingHomeSession, currentSession: row };
      const shared = callback('src/session/useSessionListActions.ts', 'patchSession', bindings);
      const page = { ...bindings, patchSessionFromList: shared };
      const run = callback('app/sessions/[sessionId].tsx', 'patchSessionMeta', page)({ status: 'deleted' });
      f.reject(missing ? new Error('[NOT_FOUND] Session 不存在') : gone());
      await run;
      const expected = missing ? [sibling.id] : [sibling.id, row.id].sort();
      expect(remoteSessionStore.getSessions().map(s => s.id).sort()).toEqual(expected);
      expect(f.bindings.Alert.alert).toHaveBeenCalledTimes(missing ? 0 : 1);
      remoteSessionStore.clear();
      for (const device of await getCachedHomeListSnapshot('owner')) {
        remoteSessionStore.hydrateDeviceSessionsIfEmpty(device.deviceId, device.deviceName, device.sessions);
      }
      expect(remoteSessionStore.getSessions().map(s => s.id).sort()).toEqual(expected);
      expect((await getCachedHomeListSnapshot('another'))[0].sessions.map(s => s.id)).toEqual([row.id]);
    }
  });

  it.each(['confirmed', 'failed', 'account-switched'] as const)(
    'detail restore %s settles the queued offline change', async (outcome) => {
      await hydrateMobileOfflineInboxIntents('owner');
      await queueMobileOfflineInboxComplete('owner', 'rpc', session.id, session as RemoteSession);
      const f = fixture();
      let current = true;
      const restore = callback('app/sessions/[sessionId].tsx', 'patchSessionMeta', {
        ...f.bindings, beginOnlineInboxWrite, isMobileAuthOwnerCurrent: () => current,
      });
      restore({ status: 'active' });
      await tick();
      if (outcome === 'account-switched') current = false;
      if (outcome === 'failed') f.reject(new Error('offline'));
      else f.resolve({ ...session, status: 'active' });
      await tick();
      await tick();
      if (outcome === 'confirmed') expect(getMobileOfflineInboxIntent('rpc', session.id)).toBeUndefined();
      else expect(getMobileOfflineInboxIntent('rpc', session.id)).toBeDefined();
    },
  );

  it('persists a detail restore after the pending write masks the host push', async () => {
    const f = fixture();
    const archivedAt = '2026-11-01T00:00:00Z';
    const row = { ...session, status: 'archived', createdAt: archivedAt, archivedAt } as RemoteSession;
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('shard', 'PC', [row]);
    await cacheHomeListSnapshot('owner', [row]);
    const patch = callback('app/sessions/[sessionId].tsx', 'patchSessionMeta', {
      ...f.bindings, currentSession: row, remoteSessionStore, sessionPendingWrites, cacheConfirmedHomeSessionStatus,
    });

    patch({ status: 'active' });
    remoteSessionStore.applyRemotePush('shard', 'local-db:sessions:patched', {
      sessionId: row.id, patch: { status: 'active' },
    });
    expect((await getCachedHomeListSnapshot('owner'))[0].sessions[0].status).toBe('archived');
    f.resolve({ ...row, status: 'active', archivedAt: null });
    await tick();

    expect((await getCachedHomeListSnapshot('owner'))[0].sessions[0]).toMatchObject({ status: 'active', archivedAt: null });
    remoteSessionStore.clear();
  });

  it.each([
    { timing: 'after reply', archiveConfirmed: false },
    { timing: 'after reply', archiveConfirmed: true },
    { timing: 'before reply', archiveConfirmed: false },
  ])('keeps host confirmations ordered when archive starts $timing (success=$archiveConfirmed)', async ({ timing, archiveConfirmed }) => {
    const f = fixture();
    const archivedAt = '2026-11-01T00:00:00Z';
    const row = { ...session, id: 'restore-then-archive', status: 'archived', createdAt: archivedAt, archivedAt } as RemoteSession;
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('shard', 'PC', [row]);
    await cacheHomeListSnapshot('owner', [row]);

    const readStorage = AsyncStorage.getItem.bind(AsyncStorage);
    let releaseRead!: () => void;
    const heldRead = new Promise<void>(resolve => { releaseRead = resolve; });
    const storageRead = vi.spyOn(AsyncStorage, 'getItem').mockImplementationOnce(async key => {
      const value = await readStorage(key);
      await heldRead;
      return value;
    });
    let releaseReply!: () => void;
    const heldReply = new Promise<void>(resolve => { releaseReply = resolve; });
    const invoke = vi.fn(async (_deviceId: string, _channel: string, args: [string, { status: string }]) => {
      const status = args[1].status;
      if (status === 'archived' && !archiveConfirmed) throw new Error('HOST_REJECTED');
      remoteSessionStore.applyRemotePush('shard', 'local-db:sessions:patched', { sessionId: row.id, patch: { status } });
      if (status === 'active' && timing === 'before reply') await heldReply;
      return { ...row, status, archivedAt: status === 'archived' ? '2026-11-02T00:00:00Z' : null };
    });
    const patch = callback('src/session/useSessionListActions.ts', 'patchSession', {
      ...f.bindings, invoke, remoteSessionStore, sessionPendingWrites, cacheConfirmedHomeSessionStatus,
      sessionMetaWriteGuard: createLatestWriteGuard(), sessionMetaWriteQueue: createSessionWriteQueue(),
    });
    try {
      const restore = patch(row, { status: 'active' });
      if (timing === 'after reply') {
        await expect(restore).resolves.toBe(true);
        await vi.waitFor(() => expect(storageRead).toHaveBeenCalledOnce());
      } else {
        await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
      }
      const restored = remoteSessionStore.getSessions().find(item => item.id === row.id);
      expect(restored?.status).toBe('active');
      const archive = patch(restored, { status: 'archived' });
      if (timing === 'before reply') {
        releaseReply();
        await expect(restore).resolves.toBe(false);
        await vi.waitFor(() => expect(storageRead).toHaveBeenCalledOnce());
      }
      if (archiveConfirmed) await expect(archive).resolves.toBe(true);
      else await expect(archive).rejects.toThrow('HOST_REJECTED');
      releaseRead();

      const [device] = await getCachedHomeListSnapshot('owner');
      expect(device.sessions[0]).toMatchObject(archiveConfirmed
        ? { status: 'archived', archivedAt: '2026-11-02T00:00:00Z' }
        : { status: 'active', archivedAt: null });
    } finally {
      releaseReply();
      releaseRead();
      storageRead.mockRestore();
      remoteSessionStore.clear();
    }
  });
});
