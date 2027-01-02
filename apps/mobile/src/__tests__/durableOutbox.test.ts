import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { editedMaintenanceDraft, isMaintenanceDraft, maintenanceDraftText } from '../session/maintenanceOutboxDraft';
import { authorizeSharedTaskOperation, DeviceLinkError, type SharedTaskSnapshot } from '@cindy/device-link';
import { localNetworkStore } from '@/device-link/localNetworkStatus';
import { describe, expect, it, vi } from "vitest";
import {
  classifyOutboxCreationFailure,
  describeOutboxEnqueueRefusal,
  formatRemoteError,
  isAutoRecoveringRemoteError,
  OutboxCreationError,
} from '@/device-link/remoteStatus';
import { HistoryViewController, HistoryViewHandoff, projectHistoryView } from '@cindy/maker-shared/message-window';
import { uploadMobileAttachmentFromFile } from '@/session/mobileAttachmentUpload';
import { finishDurableUploadTransfer } from '@/session/durableOutboxUpload';
import { configureNativeBackgroundUploadRuntime } from '@/session/nativeBackgroundUpload';
import { buildAttachmentOssRef } from '@/session/attachmentOssRef';
import { accountVaultKey } from '@cindy/auth-client';
import { cancelledCreationDraft, deletedSessionCreationDraft, outboxCreationRetryIdentity, retryCreationPatch } from '../session/cancelledCreationDraft';
import { cindyMakeOutboxPolicy } from '../session/cindyMakeOutboxPolicy';
import { beginOutboxBackgroundSend, hasOutboxBackgroundSend, isPendingPlainText } from '../session/outboxBackgroundSend';
import {
  canDiscardUncreatedSession,
  canRefineDurableOutboxText,
  captureOutboxTimelineAnchor,
  createDurableOutbox,
  DURABLE_OUTBOX_PREFIX,
  hasUncreatedHostSession,
  isDurableOutboxTimelineAnchor,
  isDurableOutboxUnsent,
  isPendingHostCreation,
  needsHostCreation,
  observeConfirmedCreationCancellation,
  observeDurableOutboxSending,
  shouldDeferPrecreatedWorktreeRecovery,
  type DurableHistoryAnchor,
  type DurableOutboxRecord,
  type OutboxStorage,
} from "../session/durableOutbox";
import { canConnectOutboxPeer, outboxNeedsReconciliation } from '../session/mobileOutboxSessionAdapter';
import { createMobileOutboxCreationHandlers } from '../session/mobileOutboxCreation';
import {
  bindOutboxProjection,
  createDurableOutboxDelivery,
  type DeliveryProjection,
} from "../session/durableOutboxDelivery";
import { trackLateVoiceRefinement } from '../session/lateVoiceRefinement';
import type { QueuedRemoteMessage, RemoteMessage, RemoteSession } from "../session/types";
import { remoteSessionStore } from "../session/remoteSessionStore";
import { appendOptimisticUserMessage, confirmedHistoryUserClientIds, projectOptimisticUserMessages, repliedHistoryUserClientIds, type OptimisticUserMessage } from '../session/optimisticUserMessages';
import { buildQueuedMessageForEngine, EMPTY_INPUT_PROJECTION } from '../session/inputProjection';
import { hasActiveOutboxHandoff, outboxItemAttachments } from '../session/sessionOutbox';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function disk(): OutboxStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getAllKeys: async () => [...data.keys()],
    getItem: async (k) => data.get(k) ?? null,
    setItem: async (k, v) => {
      data.set(k, v);
    },
    removeItem: async (k) => {
      data.delete(k);
    },
  };
}
function message(
  clientId = "id-1",
  sessionId = "session-a",
): DurableOutboxRecord {
  return {
    version: 1,
    accountId: "alice",
    deviceId: "mac-a",
    createdAt: 1,
    state: "queued",
    uploads: [],
    item: {
      clientId,
      sessionId,
      text: "keep this message",
      quotesEncoded: false,
      agentReferences: [],
      pastedTextRanges: [],
      slashCommandRanges: [],
      permissionModeAtSend: "plan",
      attachmentSlots: [],
      slotMeta: [],
      slotByLocalId: {},
      waitingIds: [],
      failedIds: [],
      enqueueError: null,
      phase: "uploading",
    },
  };
}

it('keeps a local write failure out of dispatch and retries the original ID once', async () => {
  const storage = disk();
  const setItem = vi.fn(storage.setItem)
    .mockRejectedValueOnce(new Error('disk busy'));
  const store = createDurableOutbox({ ...storage, setItem });
  await store.activate('alice');
  const record = message();
  store.showLocalSave(record);
  expect(store.getSnapshot()).toEqual([]);
  expect(store.getLocalSaves()).toEqual([{ record, error: null }]);
  await expect(store.add(record)).rejects.toThrow('disk busy');
  store.noteLocalSaveFailure(record, 'disk busy');
  const failed = store.getLocalSaves()[0]!;
  expect(failed.error).toBe('disk busy');
  await Promise.all([store.retryLocalSave(failed), store.retryLocalSave(failed)]);
  expect(store.getSnapshot().map(({ item }) => item.clientId)).toEqual([record.item.clientId]);
  expect(store.getLocalSaves()).toEqual([]);
  expect(setItem).toHaveBeenCalledTimes(2);
});

it('does not re-create a failed recovery bubble once its original ID is in the durable ledger', async () => {
  const { store, storage } = await setup();
  const recovery = message();
  store.restoreLocalSave(recovery, 'restored failure');
  store.restoreLocalSave({ ...recovery }, 'restored failure');
  expect(store.getLocalSaves()).toHaveLength(1);
  await store.retryLocalSave(store.getLocalSaves()[0]!);
  const { store: restarted } = await setup(storage);
  restarted.restoreLocalSave({ ...recovery }, 'stale recovery');
  expect(restarted.getLocalSaves()).toEqual([]);
  expect(restarted.getSnapshot().map(({ item }) => item.clientId)).toEqual([recovery.item.clientId]);
});

describe('cancelled worktree draft recovery across restarts', () => {
  it('retains one durable record and its attachments while successive retries rotate remote IDs', async () => {
    const storage = disk();
    let store = createDurableOutbox(storage);
    await store.activate('alice');
    const initial = message();
    initial.creation = {
      draft: { workingDir: '/repo/.cindy-worktrees/failed', firstMessage: initial.item.text } as NonNullable<DurableOutboxRecord['creation']>['draft'],
      originalWorkingDir: '/repo/subdir', deviceName: 'Mac', planModeArm: false, restorePermissionMode: null,
    };
    initial.uploads = [{ slot: 0, fileName: 'slot-0.png', name: 'image.png', kind: 'image', size: 12 }];
    await store.add(initial);
    const originalKey = [...storage.data.keys()][0];
    for (const newId of ['retry-1', 'retry-2']) {
      store = createDurableOutbox(storage);
      await store.activate('alice');
      let row = store.getSnapshot()[0];
      await store.update(row, cancelledCreationDraft(row));
      store = createDurableOutbox(storage);
      await store.activate('alice');
      row = store.getSnapshot()[0];
      expect(row.creation?.draft.workingDir).toBe('/repo/subdir');
      expect(row.suspended).toBe(true);
      const identity = outboxCreationRetryIdentity(row, () => newId);
      expect(identity.sessionId).toBe(newId);
      await store.update(row, { storageSessionId: identity.storageSessionId,
        item: { ...row.item, sessionId: identity.sessionId },
        creation: { ...row.creation!, cancelled: undefined }, suspended: false,
      });
      store = createDurableOutbox(storage);
      await store.activate('alice');
      expect(store.getSnapshot()).toHaveLength(1);
      expect(store.getSnapshot()[0]).toMatchObject({ item: { sessionId: newId, text: initial.item.text }, uploads: initial.uploads });
      expect([...storage.data.keys()]).toEqual([originalKey]);
    }
    await store.remove(store.getSnapshot()[0]);
    expect(storage.data.size).toBe(0);
  });

  it('preserves the cancelled draft after a failed resubmission write', async () => {
    const storage = disk();
    const store = createDurableOutbox(storage);
    await store.activate('alice');
    const initial = message();
    initial.creation = { draft: { workingDir: 'D:\\repo\\.cindy-worktrees\\failed' } as NonNullable<DurableOutboxRecord['creation']>['draft'],
      deviceName: 'PC', planModeArm: false, restorePermissionMode: null };
    const row = cancelledCreationDraft(initial);
    expect(row.creation?.draft.workingDir).toBe('D:\\repo');
    await store.add(row);
    storage.setItem = async () => { throw new Error('disk full'); };
    const identity = outboxCreationRetryIdentity(row, () => 'fresh');
    await expect(store.update(row, { storageSessionId: identity.storageSessionId,
      item: { ...row.item, sessionId: identity.sessionId } })).rejects.toThrow('disk full');
    const restarted = createDurableOutbox(storage);
    await restarted.activate('alice');
    expect(restarted.getSnapshot()[0]).toEqual(row);
  });
});
function projection(
  clientId = "id-1",
  state: "unknown" | "pending" | "accepted" | "removed" = "unknown",
): DeliveryProjection {
  return {
    pendingQueue: [],
    inputDeliveryVersion: 1,
    clearBoundaryMs: null,
    deliveryReceipts: [{ clientId, state }],
  } as unknown as DeliveryProjection;
}
async function setup(storage = disk()) {
  const store = createDurableOutbox(storage);
  await store.activate("alice");
  let active = true;
  const deps = {
    store,
    isCurrent: () => active,
    canRun: () => true,
    projection: vi.fn(async (r: DurableOutboxRecord) =>
      projection(r.item.clientId),
    ),
    session: vi.fn(async (r: DurableOutboxRecord): Promise<{ id: string; status: string } | null> =>
      ({ id: r.item.sessionId, status: "active" }),
    ),
    prepare: vi.fn(
      async (r: DurableOutboxRecord) =>
        ({
          clientId: r.item.clientId,
          text: r.item.text,
        }) as QueuedRemoteMessage,
    ),
    upload: vi.fn(async () => ({
      id: "file-1",
      name: "photo.png",
      path: "oss-ref",
      ext: "png",
      size: 123,
      category: "image" as const,
      mimeType: "image/png",
    })),
    enqueue: vi.fn(async (_r: DurableOutboxRecord) => projection()),
    cancel: vi.fn(async () => true),
    history: vi.fn(async (): Promise<boolean | DurableHistoryAnchor> => false),
    bindProjection: () => () => {},
    cleanup: vi.fn(async () => {}),
    discardUploads: vi.fn(),
    retryable: () => true,
    describe: () => "offline",
    confirmationMessage: "check receipt",
    clearedMessage: "task cleared",
  };
  const runner = createDurableOutboxDelivery(deps);
  return {
    store,
    deps,
    runner,
    storage,
    deactivate: () => {
      active = false;
    },
  };
}

it('hands a retained input to the host timeline without retrying delivery or checking history', async () => {
  const { store, deps, runner } = await setup();
  const record = message();
  const prepared = await deps.prepare(record);
  await store.add({ ...record, state: 'confirming', prepared, enqueueStarted: true });
  deps.projection.mockResolvedValue({ ...EMPTY_INPUT_PROJECTION, ...projection(record.item.clientId, 'pending'),
    sessionId: record.item.sessionId, unsentInputs: [{ item: prepared, generation: 'retained-generation' }] });
  await runner.run();
  expect(deps.history).not.toHaveBeenCalled();
  expect(deps.enqueue).not.toHaveBeenCalled();
  expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    item: record.item, cleanupOutcome: 'accepted',
  }), false);
  expect(store.getSnapshot()).toEqual([]);
});

it.each(['missing', 'confirmed-missing', 'existing', 'archived', 'deleted'] as const)('resumes an interrupted dialogue after restart: %s', async state => {
  const { store, storage, deps } = await setup();
  const record = message();
  record.creation = {
    draft: { workspaceKind: 'dialogue' } as NonNullable<DurableOutboxRecord['creation']>['draft'],
    deviceName: 'PC', needsHostCreation: true, planModeArm: false, restorePermissionMode: null,
  };
  await store.add(record);
  const cold = createDurableOutbox(storage);
  await cold.activate('alice');
  const createMissingDialogue = vi.fn(async () => true);
  const onHostSessionReady = vi.fn();
  await createDurableOutboxDelivery({
    ...deps, store: cold, createMissingDialogue, onHostSessionReady,
    confirmMissingCreationSession: async (entry, error) =>
      entry.item.sessionId === record.item.sessionId && error instanceof Error && error.message === 'session not found',
    session: async () => {
      if (state === 'confirmed-missing') throw new Error('session not found');
      if (state === 'missing') throw Object.assign(new Error('Session absent'), { code: 'NOT_FOUND' });
      return { id: record.item.sessionId, status: state === 'existing' ? 'active' : state };
    },
  }).run();
  expect(createMissingDialogue).toHaveBeenCalledTimes(state === 'missing' || state === 'confirmed-missing' ? 1 : 0);
  expect(onHostSessionReady).toHaveBeenCalledTimes(state === 'existing' || state === 'archived' ? 1 : 0);
  if (state === 'deleted') {
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cleanup).not.toHaveBeenCalled();
    const restarted = createDurableOutbox(storage);
    await restarted.activate('alice');
    const saved = restarted.getSnapshot()[0]!;
    expect(saved).toMatchObject({
      item: record.item, state: 'failed', suspended: true,
      creation: { cancelled: true, editReady: true },
    });
    expect(outboxCreationRetryIdentity(saved, () => 'fresh-session')).toEqual({
      sessionId: 'fresh-session', storageSessionId: record.item.sessionId,
    });
    expect(retryCreationPatch(saved)).toBeNull();
    expect(retryCreationPatch(saved, { ...saved.creation!, draft: { ...saved.creation!.draft, model: 'new-model' } })).toBeNull();
    expect(retryCreationPatch(saved, { ...saved.creation!, draft: { ...saved.creation!.draft, workingDir: '/base' } })).toBeNull();
    expect(deletedSessionCreationDraft(saved)).toEqual(deletedSessionCreationDraft(record));
  } else if (state === 'archived') {
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(cold.getSnapshot()[0]).toMatchObject({ state: 'failed', item: record.item, creation: { hostCreated: true } });
  } else {
    expect(deps.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: record.item,
      creation: expect.objectContaining({ hostCreated: true }),
    }));
    expect(deps.enqueue.mock.calls[0]?.[0].creation?.needsHostCreation).toBeUndefined();
  }
});

it('recovers an interrupted project creation as an editable draft after restart', async () => {
  const { store, storage, deps } = await setup();
  const record = message();
  record.creation = {
    draft: { workspaceKind: 'project', workingDir: '/repo', firstMessage: record.item.text } as NonNullable<DurableOutboxRecord['creation']>['draft'],
    deviceName: 'PC', planModeArm: false, restorePermissionMode: null,
  };
  await store.add(record);
  const cold = createDurableOutbox(storage);
  await cold.activate('alice');
  await createDurableOutboxDelivery({
    ...deps, store: cold, sessionPolicy: async () => 'wait',
    session: async () => { throw new Error('[NOT_FOUND] Session 不存在'); },
  }).run();
  expect(cold.getSnapshot()[0]).toMatchObject({
    state: 'failed', suspended: true,
    creation: { editReady: true, draft: { firstMessage: record.item.text } },
  });
  expect(deps.enqueue).not.toHaveBeenCalled();
});

it('keeps an unsent project draft when the tombstone is discovered during projection', async () => {
  const { store, deps, runner } = await setup();
  const record = message();
  await store.add({ ...record, creation: {
    draft: { workingDir: '/project' } as NonNullable<DurableOutboxRecord['creation']>['draft'],
    deviceName: 'PC', planModeArm: false, restorePermissionMode: null, originalWorkingDir: '/project',
  } });
  deps.projection.mockRejectedValue(new Error('[NOT_FOUND] Session 不存在'));
  deps.session.mockResolvedValue({ id: record.item.sessionId, status: 'deleted' });
  await runner.run();
  expect(deps.projection).toHaveBeenCalled();
  expect(store.getSnapshot()[0]).toMatchObject({ item: record.item, state: 'failed', suspended: true,
    creation: { cancelled: true, editReady: true, draft: { workingDir: '/project' } } });
  expect(deps.cleanup).not.toHaveBeenCalled();
  expect(deps.enqueue).not.toHaveBeenCalled();
});

it('clears worktree and hostCreateStarted ownership and notifies ledger cleanup when a deleted session retires', async () => {
  const { store, storage, deps } = await setup();
  const record = message();
  record.creation = {
    draft: { workspaceKind: 'project', workingDir: '/repo/.cindy-worktrees/wt-1', firstMessage: record.item.text } as NonNullable<DurableOutboxRecord['creation']>['draft'],
    deviceName: 'PC', needsHostCreation: true, hostCreateStarted: true, failureKind: 'worktree',
    originalWorkingDir: '/repo', planModeArm: false, restorePermissionMode: null,
    worktree: {
      workingDir: '/repo', recoveryKey: 'rk-deleted-1', worktreeAccountId: 'alice',
      createStarted: true, createdPath: '/repo/.cindy-worktrees/wt-1', createdAt: 42,
    },
  };
  await store.add(record);
  const onDeletedSessionRetired = vi.fn(async () => { throw new Error('ledger storage unavailable'); });
  await createDurableOutboxDelivery({
    ...deps, store, onDeletedSessionRetired,
    session: async () => ({ id: record.item.sessionId, status: 'deleted' }),
  }).run();
  expect(onDeletedSessionRetired).toHaveBeenCalledTimes(1);
  const restarted = createDurableOutbox(storage);
  await restarted.activate('alice');
  const saved = restarted.getSnapshot()[0]!;
  expect(saved).toMatchObject({
    state: 'failed', suspended: true,
    creation: {
      cancelled: true, editReady: true,
      draft: { workingDir: '/repo' },
      worktree: { workingDir: '/repo', recoveryKey: 'rk-deleted-1', worktreeAccountId: 'alice', createStarted: false, createdAt: 42 },
    },
  });
  expect(saved.creation?.needsHostCreation).toBeUndefined();
  expect(saved.creation?.hostCreateStarted).toBeUndefined();
  expect(saved.creation?.failureKind).toBeUndefined();
  expect(saved.creation?.worktree?.createdPath).toBeUndefined();
  expect(canDiscardUncreatedSession(saved)).toBe(true);
  expect(deletedSessionCreationDraft(saved)).toEqual(deletedSessionCreationDraft(record));
});

it('marks hostCreated after createMissingDialogue so a later pre-prepare failure stays on the existing task', async () => {
  const { store, deps } = await setup();
  const record = message();
  record.creation = {
    draft: { workspaceKind: 'dialogue' } as NonNullable<DurableOutboxRecord['creation']>['draft'],
    deviceName: 'PC', needsHostCreation: true, planModeArm: false, restorePermissionMode: null,
  };
  await store.add(record);
  deps.projection.mockRejectedValueOnce(new Error('ACCESS_REVOKED'));
  await createDurableOutboxDelivery({
    ...deps,
    createMissingDialogue: vi.fn(async () => true),
    session: async () => { throw Object.assign(new Error('Session absent'), { code: 'NOT_FOUND' }); },
    retryable: () => false,
  }).run();
  const [failed] = store.getSnapshot();
  expect(failed).toMatchObject({
    state: 'failed',
    creation: expect.objectContaining({ hostCreated: true }),
  });
  expect(failed?.creation?.needsHostCreation).toBeUndefined();
  expect(failed?.prepared).toBeUndefined();
  expect(failed?.template).toBeUndefined();
  expect(hasUncreatedHostSession(failed!)).toBe(false);
});

it.each([
  new Error('CHANNEL_NOT_ALLOWED'),
  new DeviceLinkError('ACCESS_REVOKED', 'CHANNEL_NOT_ALLOWED'),
  new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'),
])('never uses the legacy read for an unrelated history failure (%s)', async (error) => {
  const { store, deps } = await setup();
  const record = message();
  await store.add({ ...record, state: 'confirming', enqueueStarted: true,
    prepared: { clientId: record.item.clientId } as QueuedRemoteMessage });
  const legacyHistory = vi.fn(async () => true);
  deps.history.mockRejectedValue(error);
  await createDurableOutboxDelivery({ ...deps, legacyHistory, retryable: () => false }).run();
  expect(legacyHistory).not.toHaveBeenCalled();
  expect(deps.enqueue).not.toHaveBeenCalled();
  expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed' });
  expect(store.getSnapshot()[0].historyConfirmation).toBe('unconfirmed');
});

it.each([false, true])('retains the maintenance-refused draft on disk and sends its edits only on manual retry (pasted=%s)', async pasted => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'maintenance-mobile-'));
  const file = (key: string) => path.join(dir, encodeURIComponent(key));
  const storage = {
    ...disk(),
    getAllKeys: async () => (await fs.readdir(dir)).map(decodeURIComponent),
    getItem: async key => {
      try { return await fs.readFile(file(key), 'utf8'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    },
    setItem: (key, value) => fs.writeFile(file(key), value),
    removeItem: key => fs.rm(file(key), { force: true }),
  } satisfies OutboxStorage & { data: Map<string, string> };
  try {
    const { store, deps } = await setup(storage);
    const original = message();
    original.item.text = Array.from({ length: 24 }, (_, i) => `line-${i}`).join('\n');
    if (pasted) original.item.pastedTextRanges = [{ start: 0, end: original.item.text.length, display: '24 lines' }];
    const expected = original.item.text.replace('line-12', 'line-X2');
    const attachment = { id: 'photo', name: 'photo.png', path: 'uploaded/photo', ext: 'png', size: 12,
      mimeType: 'image/png', category: 'image' as const };
    original.item.attachmentSlots = [attachment];
    original.uploads = [{ slot: 0, fileName: 'slot-0.png', name: 'photo.png', kind: 'image', size: 12 }];
    await store.add(original);
    const refusal = new Error('[PRECONDITION_FAILED] MAINTENANCE_RETRY: retry later');
    deps.enqueue.mockRejectedValueOnce(refusal);
    const runner = createDurableOutboxDelivery({ ...deps, describe: formatRemoteError,
      isEnqueueRefusal: error => !!describeOutboxEnqueueRefusal(error) });
    await runner.run();
    const reopened = await setup(storage);
    await reopened.runner.run();
    expect(reopened.deps.enqueue).not.toHaveBeenCalled();
    const [draft] = reopened.store.getSnapshot();
    expect(isMaintenanceDraft(draft)).toBe(true);
    expect(isMaintenanceDraft({ ...draft, historyConfirmation: 'unconfirmed' })).toBe(false);
    expect(maintenanceDraftText(draft)).toBe(original.item.text);
    const updated = editedMaintenanceDraft(draft, expected, () => undefined);
    expect(updated).toHaveProperty('prepared', undefined);
    expect(updated).toHaveProperty('template', undefined);
    await reopened.store.update(draft, updated);
    const afterSave = await setup(storage);
    const [saved] = afterSave.store.getSnapshot();
    expect(saved).toMatchObject({ state: 'failed', item: { clientId: 'id-1', text: expected },
      uploads: original.uploads });
    expect(saved.item.attachmentSlots).toEqual([attachment]);
    afterSave.deps.prepare.mockImplementation(async record => buildQueuedMessageForEngine(
      { listAgentSkills: vi.fn() }, { id: record.item.sessionId, workingDir: '/project' } as RemoteSession,
      record.item.text, new Date(record.createdAt), record.item.clientId, { attachments: outboxItemAttachments(record.item) },
    ));
    await afterSave.runner.run();
    expect(afterSave.deps.enqueue).not.toHaveBeenCalled();
    await afterSave.store.update(saved, { state: 'queued', error: undefined });
    await afterSave.runner.run();
    expect(afterSave.deps.enqueue.mock.calls[0]?.[0].prepared?.files).toEqual([attachment]);
    expect(afterSave.deps.enqueue.mock.calls.map(([r]) => [r.item.clientId, r.prepared?.text])).toEqual([['id-1', expected]]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

it('stops at a known refusal and does not dispatch the next message', async () => {
  const { store, deps } = await setup();
  await store.add(message());
  await store.add({ ...message('id-2'), createdAt: 2 });
  const error = new Error('session is not active');
  const isEnqueueRefusal = vi.fn((err: unknown) => err === error);
  deps.enqueue.mockRejectedValueOnce(error);
  const runner = createDurableOutboxDelivery({ ...deps, isEnqueueRefusal, describe: (err) => (err as Error).message });
  await runner.run();
  runner.wake();
  await runner.run();
  expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', error: 'session is not active', enqueueStarted: false });
  expect(store.getSnapshot()[0].historyConfirmation).toBeUndefined();
  expect(store.getSnapshot()[1].state).toBe('queued');
  expect(deps.history).not.toHaveBeenCalled();
  expect(deps.enqueue.mock.calls.map(([r]) => r.item.clientId)).toEqual(['id-1']);
});

it('retries two durable delivery refusals in order and reconciles both lost retry replies without another enqueue', async () => {
  const { store, storage, deps } = await setup();
  const first = message('first');
  const second = { ...message('second'), createdAt: 2 };
  first.item.text = '甲';
  second.item.text = '你好';
  await store.add(first);
  await store.add(second);
  const reloaded = createDurableOutbox(storage);
  await reloaded.activate('alice');
  expect(reloaded.getSnapshot().map(({ item }) => [item.clientId, item.text]))
    .toEqual([['first', '甲'], ['second', '你好']]);

  const refused = new Error('receiver refused before enqueue');
  const attempted = new Set<string>();
  const received: Array<[string, string]> = [];
  const wasReceived = (clientId: string) => received.some(([id]) => id === clientId);
  deps.enqueue.mockImplementation(async ({ item }) => {
    if (!attempted.has(item.clientId)) {
      attempted.add(item.clientId);
      throw refused;
    }
    received.push([item.clientId, item.text]);
    throw new DeviceLinkError('INVOKE_TIMEOUT', 'receiver committed but the reply was lost');
  });
  deps.projection.mockImplementation(async ({ item }) => ({
    ...projection(item.clientId, wasReceived(item.clientId) ? 'accepted' : 'unknown'),
    sessionId: item.sessionId,
  }));
  const runner = createDurableOutboxDelivery({
    ...deps, store: reloaded, isEnqueueRefusal: error => error === refused,
    history: async ({ item }) => wasReceived(item.clientId),
  });

  await runner.run();
  expect(reloaded.getSnapshot().map(({ state }) => state)).toEqual(['failed', 'queued']);
  expect(received).toEqual([]);
  await reloaded.update(reloaded.getSnapshot()[0]!, { state: 'queued', error: undefined });
  runner.wake();
  await runner.run();
  runner.wake();
  await runner.run();
  runner.wake();
  await runner.run();
  expect(received).toEqual([['first', '甲']]);
  const failedSecond = reloaded.getSnapshot().find(({ item }) => item.clientId === 'second')!;
  expect(failedSecond).toMatchObject({ state: 'failed', item: second.item });

  await reloaded.update(failedSecond, { state: 'queued', error: undefined });
  runner.wake();
  await runner.run();
  runner.wake();
  await runner.run();
  expect(reloaded.getSnapshot().every(({ state }) => state === 'host-owned')).toBe(true);
  expect(received).toEqual([['first', '甲'], ['second', '你好']]);
  expect(deps.enqueue.mock.calls.map(([{ item }]) => item.clientId))
    .toEqual(['first', 'first', 'second', 'second']);
});

it.each([false, true])('stops a delayed enqueue after archive (first request already written: %s)', async written => {
  const { store, deps } = await setup();
  const record = message();
  record.creation = { draft: {} as NonNullable<DurableOutboxRecord['creation']>['draft'],
    deviceName: 'PC', planModeArm: false, restorePermissionMode: null, hostCreated: true };
  await store.add(record);
  let current = true;
  const wire = vi.fn();
  const runner = createDurableOutboxDelivery({
    ...deps,
    observeCreationStatus: () => () => current,
    enqueue: async (_, preSend, onRequestWritten) => {
      if (written) onRequestWritten?.();
      current = false;
      preSend?.();
      wire();
      return { ...EMPTY_INPUT_PROJECTION, sessionId: record.item.sessionId };
    },
  });
  await runner.run();
  expect(wire).not.toHaveBeenCalled();
  expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', enqueueStarted: written, item: record.item });
  expect(store.getSnapshot()[0].historyConfirmation).toBe(written ? 'unconfirmed' : undefined);
});

it('keeps an earlier uncertain write even when the next attempt is refused', async () => {
  const { store, deps } = await setup();
  await store.add({ ...message(), state: 'confirming', enqueueStarted: true, retrySafe: true,
    prepared: { clientId: 'id-1', durableDelivery: true } as QueuedRemoteMessage });
  deps.enqueue.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] Account changed before input'));
  await createDurableOutboxDelivery({ ...deps, isEnqueueRefusal: () => true }).run();
  expect(deps.enqueue).toHaveBeenCalledOnce();
  expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', historyConfirmation: 'unconfirmed', enqueueStarted: true });
});

const movedCompanionRefusal = () => new Error('[PRECONDITION_FAILED] Session is not active');

it.each([undefined, 1] as const)(
  'keeps refused input for the user and never resends it, even after that computer accepts again (receipts: %s)',
  async inputDeliveryVersion => {
    const { store, deps } = await setup();
    const record = message();
    await store.add(record);
    deps.projection.mockResolvedValue({ ...projection(), sessionId: 'session-a', inputDeliveryVersion } as never);
    deps.enqueue.mockRejectedValueOnce(movedCompanionRefusal());
    const runner = createDurableOutboxDelivery({ ...deps,
      isEnqueueRefusal: error => !!describeOutboxEnqueueRefusal(error) });
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    for (let round = 0; round < 10; round += 1) {
      await runner.run();
      now += 60_000;
      runner.wake();
    }
    clock.mockRestore();
    expect(deps.enqueue).toHaveBeenCalledOnce();
    expect(store.getSnapshot()).toEqual([
      expect.objectContaining({ state: 'failed', enqueueStarted: false, item: record.item, deviceId: record.deviceId }),
    ]);
    expect(store.getSnapshot()[0]?.historyConfirmation).toBeUndefined();
  },
);

it('does not treat that refusal as proof that an earlier uncertain write never arrived', async () => {
  const { store, deps } = await setup();
  await store.add({ ...message(), state: 'confirming', enqueueStarted: true, retrySafe: true,
    prepared: { clientId: 'id-1', durableDelivery: true } as QueuedRemoteMessage });
  deps.enqueue.mockRejectedValueOnce(movedCompanionRefusal());
  await createDurableOutboxDelivery({ ...deps,
    isEnqueueRefusal: error => !!describeOutboxEnqueueRefusal(error) }).run();
  expect(store.getSnapshot()[0]).toMatchObject({ historyConfirmation: 'unconfirmed', enqueueStarted: true });
});

it('restores a waiting confirmation without replaying an interrupted recheck', async () => {
  const { store, storage, deps } = await setup();
  const record = message();
  await store.add({ ...record, historyConfirmation: 'requested', state: 'failed', enqueueStarted: true });
  const restarted = createDurableOutbox(storage);
  await restarted.activate('alice');
  await createDurableOutboxDelivery({ ...deps, store: restarted }).run();
  expect(restarted.getSnapshot()[0]).toMatchObject({ historyConfirmation: 'unconfirmed', state: 'failed' });
  expect(deps.history).not.toHaveBeenCalled();
  expect(deps.enqueue).not.toHaveBeenCalled();
});

describe('resending a missing remote input after explicit confirmation', () => {
  const missing = () => new DeviceLinkError('NOT_FOUND', 'Message does not exist');
  const waiting = (): DurableOutboxRecord => ({
    ...message(), state: 'failed', historyConfirmation: 'requested',
    prepared: { clientId: 'id-1' } as QueuedRemoteMessage, enqueueStarted: true,
    retrySafe: true, sendAtMs: 1,
  });
  const empty = () => ({ ...projection(), sessionId: 'session-a' });

  it('retries exactly once with the same ID during the requested check', async () => {
    const { store, deps, runner } = await setup();
    await store.add(waiting());
    deps.history.mockRejectedValue(missing());
    deps.projection.mockResolvedValue(empty());
    deps.enqueue.mockResolvedValue(projection('id-1', 'pending'));
    await runner.run();
    expect(deps.history).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ item: waiting().item }), true);
    expect(deps.projection).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ item: waiting().item }), true);
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'host-owned', item: waiting().item });
    expect(store.getSnapshot()[0]?.historyConfirmation).toBeUndefined();
    expect(deps.enqueue).toHaveBeenCalledTimes(1);
    expect(deps.enqueue.mock.calls[0]?.[0].prepared?.clientId).toBe('id-1');
    deps.history.mockResolvedValue(true);
    runner.wake();
    await runner.run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.enqueue).toHaveBeenCalledTimes(1);
  });

  it.each(['found', 'missing'] as const)('reconciles a requested confirmation without send markers when host history is %s and unblocks later messages', async (outcome) => {
    const { store, deps, runner } = await setup();
    const unconfirmedHead: DurableOutboxRecord = {
      ...message('id-1'),
      state: 'failed',
      historyConfirmation: 'requested',
    };
    expect(isDurableOutboxUnsent(unconfirmedHead)).toBe(true);
    await store.add(unconfirmedHead);
    await store.add({ ...message('id-2'), createdAt: 2 });
    if (outcome === 'found') {
      deps.history.mockResolvedValueOnce(true);
      deps.projection.mockResolvedValue(empty());
      deps.enqueue.mockResolvedValue(projection('id-2', 'pending'));
    } else {
      deps.history.mockRejectedValueOnce(missing());
      deps.projection.mockResolvedValue(empty());
      deps.enqueue
        .mockResolvedValueOnce(projection('id-1', 'pending'))
        .mockResolvedValueOnce(projection('id-2', 'pending'));
    }

    await runner.run();
    await runner.run();

    expect(deps.history).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ item: unconfirmedHead.item }), true);
    if (outcome === 'found') {
      expect(deps.enqueue.mock.calls.map(([r]) => r.item.clientId)).toEqual(['id-2']);
      expect(store.getSnapshot().map(r => [r.item.clientId, r.state])).toEqual([['id-2', 'host-owned']]);
    } else {
      expect(deps.enqueue.mock.calls.map(([r]) => r.item.clientId)).toEqual(['id-1', 'id-2']);
      expect(store.getSnapshot().map(r => [r.item.clientId, r.state])).toEqual([
        ['id-1', 'host-owned'],
        ['id-2', 'host-owned'],
      ]);
      expect(store.getSnapshot()[0]?.historyConfirmation).toBeUndefined();
    }
  });

  it.each([true, false])('releases the next send from synced history when direct enqueue and projection both time out (cached=%s)', async cached => {
    const { store, deps } = await setup();
    await store.add({ ...message(), clearBoundaryMs: null });
    await store.add({ ...message('id-2'), createdAt: 2, clearBoundaryMs: null });
    const timeout = new DeviceLinkError('INVOKE_TIMEOUT', 'reply lost');
    deps.enqueue.mockRejectedValueOnce(timeout);
    deps.projection.mockRejectedValue(timeout);
    const anchor = { createdAt: '2026-12-01T00:00:00.000Z', rowid: 42 };
    let synced = false;
    const runner = createDurableOutboxDelivery({
      ...deps, canSkipPreSendProjection: () => true,
      observedHistory: r => synced && r.item.clientId === 'id-1' && anchor,
      cacheHistory: async () => cached,
    });
    await runner.run();
    runner.wake('mac-a');
    await runner.run();
    expect(store.getSnapshot().map(r => r.state)).toEqual(['confirming', 'queued']);
    expect(deps.enqueue).toHaveBeenCalledOnce();
    synced = true;
    runner.wake('mac-a');
    await runner.run();
    if (cached) expect(store.getSnapshot().map(r => r.item.clientId)).toEqual(['id-2']);
    else expect(store.getSnapshot()[0]).toMatchObject({
      state: 'host-owned', historyConfirmed: true, historyAnchor: anchor, retrySafe: false,
    });
    await runner.run();
    expect(deps.enqueue.mock.calls.map(([r]) => r.item.clientId)).toEqual(['id-1', 'id-2']);
    expect(deps.history).not.toHaveBeenCalled();
  });

  it.each(['owner changed', 'retained'] as const)('ignores synced history after direct send timeout when %s', async reason => {
    const { store, deps, deactivate } = await setup();
    await store.add({ ...message(), clearBoundaryMs: null });
    const timeout = new DeviceLinkError('INVOKE_TIMEOUT', 'reply lost');
    deps.enqueue.mockRejectedValueOnce(timeout);
    deps.projection.mockImplementationOnce(async () => {
      if (reason === 'owner changed') deactivate();
      throw timeout;
    });
    const runner = createDurableOutboxDelivery({
      ...deps, canSkipPreSendProjection: () => true,
      observedHistory: () => true, retainedInView: () => reason === 'retained',
    });
    await runner.run();
    runner.wake('mac-a');
    await runner.run();
    expect(store.getSnapshot()[0]?.state).toBe('confirming');
    expect(deps.enqueue).toHaveBeenCalledOnce();
    expect(deps.history).not.toHaveBeenCalled();
    expect(deps.cleanup).not.toHaveBeenCalled();
  });

  it.each(['accepted', 'read interrupted', 'retry lost', 'legacy', 'expired', 'unproven', 'already pending', 'restart'] as const)(
    'recovers a lost direct enqueue once, only for a live, proven durable miss (%s)', async outcome => {
      const { store, deps, storage } = await setup();
      await store.add({ ...message(), clearBoundaryMs: null });
      const delivery = createDurableOutboxDelivery({ ...deps, canSkipPreSendProjection: () => true });
      const timeout = new DeviceLinkError('INVOKE_TIMEOUT', 'reply lost');
      deps.enqueue.mockRejectedValueOnce(timeout);
      if (outcome === 'retry lost') deps.enqueue.mockRejectedValueOnce(timeout);
      if (outcome !== 'unproven') deps.history.mockRejectedValue(missing());
      const remote = outcome === 'already pending' ? { ...empty(), ...projection('id-1', 'pending') }
        : outcome === 'legacy' ? { ...empty(), inputDeliveryVersion: undefined } : empty();
      deps.projection.mockResolvedValue(remote);
      await delivery.run();
      expect(store.getSnapshot()[0]).toMatchObject({ state: 'confirming', retrySafe: false });
      expect(deps.enqueue).toHaveBeenCalledOnce();
      if (outcome === 'restart') {
        const restarted = createDurableOutbox(storage);
        await restarted.activate('alice');
        await createDurableOutboxDelivery({ ...deps, store: restarted }).run();
        expect(restarted.getSnapshot()[0]?.historyConfirmation).toBe('unconfirmed');
        expect(deps.enqueue).toHaveBeenCalledOnce();
        return;
      }
      if (outcome === 'read interrupted') {
        deps.projection.mockRejectedValueOnce(timeout);
        delivery.wake();
        await delivery.run();
        expect(deps.enqueue).toHaveBeenCalledOnce();
      }
      const clock = outcome === 'expired' ? vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000) : undefined;
      try {
        delivery.wake();
        await delivery.run();
        const retried = outcome === 'accepted' || outcome === 'read interrupted' || outcome === 'retry lost';
        if (retried) {
          expect(deps.history).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ item: message().item }), true);
          expect(deps.projection).toHaveBeenLastCalledWith(expect.objectContaining({ item: message().item }), true);
          expect(deps.enqueue.mock.calls[1]?.[0].prepared).toEqual(deps.enqueue.mock.calls[0]?.[0].prepared);
        }
        if (outcome === 'accepted' || outcome === 'read interrupted' || outcome === 'already pending') {
          expect(store.getSnapshot()[0]?.state).toBe('host-owned');
        } else {
          expect(store.getSnapshot()[0]?.historyConfirmation).toBe('unconfirmed');
        }
        delivery.wake();
        await delivery.run();
        expect(deps.enqueue).toHaveBeenCalledTimes(retried ? 2 : 1);
      } finally {
        clock?.mockRestore();
      }
    },
  );

  it.each([
    ['legacy channel', new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'channel unavailable')],
    ['unstructured prefix', new Error('[NOT_FOUND] Message does not exist')],
    ['missing handler', new DeviceLinkError('NOT_FOUND', 'no local IPC handler')],
  ] as const)('keeps an unproven miss read-only (%s)', async (_name, error) => {
    const { store, deps } = await setup();
    await store.add(waiting());
    deps.history.mockRejectedValue(error);
    deps.projection.mockResolvedValue(empty());
    const runner = createDurableOutboxDelivery({ ...deps, legacyHistory: async () => false });
    await runner.run();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', historyConfirmation: 'unconfirmed' });
    expect(deps.projection).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });

  it.each(['pending', 'accepted', 'removed'] as const)('uses a fresh durable %s receipt without resending', async state => {
    const { store, deps, runner } = await setup();
    await store.add(waiting());
    deps.history.mockRejectedValue(missing());
    deps.projection.mockResolvedValue({ ...empty(), ...projection('id-1', state) });
    await runner.run();
    if (state === 'removed') expect(store.getSnapshot()).toEqual([]);
    else {
      expect(store.getSnapshot()[0]).toMatchObject({ state: 'host-owned', retrySafe: true });
      expect(store.getSnapshot()[0]?.historyConfirmation).toBeUndefined();
    }
    expect(deps.history).toHaveBeenCalledOnce();
    expect(deps.projection).toHaveBeenCalledOnce();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ['pending queue', { pendingQueue: [{ clientId: 'id-1' } as QueuedRemoteMessage] }],
    ['legacy receipt', { inputDeliveryVersion: undefined, deliveryReceipts: [{ clientId: 'id-1', state: 'pending' as const }] }],
    ['being dispatched', { queueSnapshot: { dispatchClientId: 'id-1' } }],
    ['another task', { sessionId: 'another-task' }],
  ] as const)('keeps a precisely missing input unconfirmed without a matching empty projection (%s)', async (_name, patch) => {
    const { store, deps, runner } = await setup();
    await store.add(waiting());
    deps.history.mockRejectedValue(missing());
    deps.projection.mockResolvedValue({ ...empty(), ...patch } as DeliveryProjection);
    await runner.run();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', historyConfirmation: 'unconfirmed' });
    expect(deps.projection).toHaveBeenCalledTimes(1);
    expect(deps.enqueue).not.toHaveBeenCalled();
  });

  it('does not combine missing history and an empty projection from different connections', async () => {
    const { store, deps } = await setup();
    let epoch = 1;
    await store.add(waiting());
    deps.history.mockRejectedValue(missing());
    deps.projection.mockImplementationOnce(async () => {
      epoch++;
      return empty();
    });
    await createDurableOutboxDelivery({ ...deps, connectionEpoch: () => epoch }).run();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', historyConfirmation: 'unconfirmed' });
    expect(deps.enqueue).not.toHaveBeenCalled();
  });

  it('accepts late delivery evidence arriving during the retry check', async () => {
    const { store, deps } = await setup();
    await store.add(waiting());
    let observed = false;
    deps.history.mockRejectedValue(missing());
    deps.projection.mockImplementationOnce(async () => {
      observed = true;
      return empty();
    });
    await createDurableOutboxDelivery({ ...deps, observedHistory: () => observed }).run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.enqueue).not.toHaveBeenCalled();
  });

  it('leaves the result unconfirmed across restart when a retry reply is lost', async () => {
    const { store, storage, deps, runner } = await setup();
    await store.add(waiting());
    deps.history.mockRejectedValue(missing());
    deps.projection.mockResolvedValue(empty());
    const restarted = createDurableOutbox(storage);
    deps.enqueue.mockImplementationOnce(async () => {
      await restarted.activate('alice');
      throw new DeviceLinkError('INVOKE_TIMEOUT', 'retry reply lost');
    });
    runner.wake();
    await runner.run();
    expect(deps.enqueue).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()[0]).toMatchObject({ historyConfirmation: 'unconfirmed' });
    await createDurableOutboxDelivery({ ...deps, store: restarted }).run();
    expect(restarted.getSnapshot()[0]).toMatchObject({ state: 'failed', historyConfirmation: 'unconfirmed' });
    expect(deps.enqueue).toHaveBeenCalledTimes(1);
  });
});

it('settles a late positive history row for an unconfirmed archived send without replaying it', async () => {
  const { store, deps } = await setup();
  await store.add({ ...message('a1'), state: 'failed', historyConfirmation: 'unconfirmed',
    enqueueStarted: true, retrySafe: false, prepared: { clientId: 'a1' } as QueuedRemoteMessage });
  await store.add({ ...message('a2'), createdAt: 2 });
  await store.add({ ...message('a3'), createdAt: 3 });
  let historicalA1 = false;
  const cacheHistory = vi.fn(async () => historicalA1);
  const runner = createDurableOutboxDelivery({ ...deps,
    observedHistory: r => historicalA1 && r.item.clientId === 'a1', cacheHistory,
    projection: vi.fn(async r => ({ ...projection(r.item.clientId), sessionId: r.item.sessionId })),
  });
  await runner.run();
  expect(deps.enqueue).not.toHaveBeenCalled();
  expect(deps.history).not.toHaveBeenCalled();
  expect(cacheHistory).not.toHaveBeenCalled();
  historicalA1 = true;
  runner.wake();
  await runner.run();
  expect(store.getSnapshot().some(r => r.item.clientId === 'a1')).toBe(false);
  expect(deps.enqueue).not.toHaveBeenCalled();
  runner.wake();
  await runner.run();
  runner.wake();
  await runner.run();
  expect(deps.enqueue.mock.calls.map(([r]) => r.item.clientId)).toEqual(['a2', 'a3']);
  expect(deps.history).not.toHaveBeenCalled();
});

it('releases the unconfirmed FIFO head on positive history even while the disk view lags', async () => {
  const { store, deps } = await setup();
  await store.add({ ...message('a1'), state: 'failed', historyConfirmation: 'unconfirmed',
    enqueueStarted: true, retrySafe: false, prepared: { clientId: 'a1' } as QueuedRemoteMessage });
  await store.add({ ...message('a2'), createdAt: 2 });
  let rowVisible = false;
  const runner = createDurableOutboxDelivery({ ...deps,
    observedHistory: r => rowVisible && r.item.clientId === 'a1',
    cacheHistory: vi.fn(async () => false),
  });
  await runner.run();
  rowVisible = true;
  runner.wake();
  await runner.run();
  expect(store.getSnapshot().find(r => r.item.clientId === 'a1'))
    .toMatchObject({ state: 'host-owned', historyConfirmed: true });
  runner.wake();
  await runner.run();
  expect(deps.enqueue.mock.calls.map(([r]) => r.item.clientId)).toEqual(['a2']);
  expect(deps.history).not.toHaveBeenCalled();
});

it('clears follow-up activity after its finished reply while keeping the ledger until history catches up', async () => {
  const { store, deps } = await setup();
  const target = { deviceId: 'mac-a', sessionId: 'session-a' };
  const row = (clientId: string, role: RemoteMessage['role'], seconds: number): RemoteMessage => ({
    id: clientId, clientId, sessionId: target.sessionId, role, content: clientId,
    createdAt: new Date(seconds * 1_000).toISOString(), toolUseId: null, agentMeta: null,
  });
  const first = [
    row('e1', 'user', 1),
    { ...row('e1-reply', 'assistant', 2), agentMeta: { turnCompleted: true } },
  ];
  const followUp = row('e2', 'user', 3);
  let page = first;
  let raw = first;
  const view = new HistoryViewController<RemoteMessage>({
    page: async () => ({ version: 1, items: projectHistoryView(page, false), hasMore: false, nextCursor: null }),
    details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
    expanded: async () => undefined,
  });
  await view.refresh();

  const idle = { ...EMPTY_INPUT_PROJECTION, sessionId: target.sessionId };
  const running: DeliveryProjection = { ...idle, queueSnapshot: { dispatchClientId: 'e1' } };
  deps.projection.mockResolvedValueOnce(running).mockResolvedValue(idle);
  deps.enqueue.mockResolvedValue({ ...running, pendingQueue: [{ clientId: 'e2' } as QueuedRemoteMessage] });
  const runner = createDurableOutboxDelivery({
    ...deps,
    history: async record => raw.some(message => message.role === 'user'
      && message.sessionId === record.item.sessionId && message.clientId === record.item.clientId),
    cacheHistory: async record => confirmedHistoryUserClientIds(view.getSnapshot(), []).has(record.item.clientId),
  });
  const activity = (snapshot = view.getSnapshot()) => {
    const records = store.getSnapshot();
    const clientIds = new Set(records.filter(record => record.historyConfirmed).map(record => record.item.clientId));
    const replied = repliedHistoryUserClientIds(snapshot, raw, { sessionId: target.sessionId, clientIds });
    return hasActiveOutboxHandoff(records, target, {
      relayOnline: true, targetAvailable: true, deviceUnresponsive: false, autoRecoveringError: false, syncInProgress: false,
    }, replied);
  };
  await store.add(message('e2'));
  await runner.run();
  expect(store.getSnapshot()[0]?.state).toBe('confirming');
  raw = [...first, followUp];
  runner.wake();
  await runner.run();
  expect(store.getSnapshot()).toMatchObject([{ state: 'host-owned', historyConfirmed: true }]);
  expect(activity()).toBe(true);

  const reply = row('e2-reply', 'assistant', 4);
  raw = [...raw, { ...reply, agentMeta: { isStreaming: true } }];
  expect(activity()).toBe(true);
  const completedReply = { ...reply, agentMeta: { turnCompleted: true } };
  raw = [...first, followUp, { ...completedReply, sessionId: 'other-task' }];
  expect(activity()).toBe(true);
  raw = [...first, followUp, row('other-input', 'user', 4), completedReply];
  expect(activity()).toBe(true);
  raw = [...first, followUp, completedReply];
  expect(activity()).toBe(false);
  const cached = { ...view.getSnapshot(), stale: true, items: projectHistoryView([...first, followUp], false) };
  const handoff = new HistoryViewHandoff<RemoteMessage>(row => row.agentMeta?.isStreaming === true);
  const later = [row('e3', 'user', 5), { ...row('e3-reply', 'assistant', 6), agentMeta: { turnCompleted: true } }];
  for (const live of [raw, [completedReply], [completedReply, ...later], [followUp, completedReply, ...later]]) {
    raw = live;
    const visible = handoff.reconcile(cached, raw).messages;
    expect(visible.map(row => row.clientId)).toEqual([
      'e1', 'e1-reply', 'e2', 'e2-reply', ...(live.includes(later[0]) ? ['e3', 'e3-reply'] : []),
    ]);
    expect(activity(cached)).toBe(false);
  }
  runner.wake();
  await runner.run();
  expect(store.getSnapshot()).toHaveLength(1);
  expect(deps.cleanup).not.toHaveBeenCalled();

  page = [...first, ...raw];
  await view.refresh();
  runner.wake();
  await runner.run();
  expect(store.getSnapshot()).toEqual([]);
  expect(deps.cleanup).toHaveBeenCalledOnce();
  expect(deps.enqueue.mock.calls.map(([record]) => record.item.clientId)).toEqual(['e2']);
});

describe('disabled Cindy Make outbox recovery', () => {
  it.each(['cindy-make', 'cindy-make-merge'])('cleans upgraded %s records before contacting a legacy host', async (source) => {
    const { store, storage, deps } = await setup();
    await store.add(message());
    const restarted = createDurableOutbox(storage);
    await restarted.activate('alice');
    const readSession = vi.fn(async () => ({ id: 'session-a', source }));
    const delivery = createDurableOutboxDelivery({ ...deps, store: restarted,
      sessionPolicy: (record) => cindyMakeOutboxPolicy(record, {
        knownSession: () => ({ id: 'session-a', source }), readSession, isCurrent: () => true,
      }),
    });
    await delivery.run();
    delivery.wake();
    await delivery.run();
    expect(readSession).not.toHaveBeenCalled();
    expect(deps.projection).not.toHaveBeenCalled();
    expect(deps.prepare).not.toHaveBeenCalled();
    expect(deps.upload).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cancel).not.toHaveBeenCalled();
    expect(deps.cleanup).toHaveBeenCalledWith(expect.objectContaining({ cleanupOutcome: 'cancelled' }), true);
    const coldStart = createDurableOutbox(storage);
    await coldStart.activate('alice');
    expect(coldStart.getSnapshot()).toEqual([]);
  });

  it.each(['cindy-make', 'cindy-make-merge'])('reads missing metadata before discarding a legacy %s task', async (source) => {
    const { store, deps } = await setup();
    await store.add(message());
    const readSession = vi.fn(async () => ({ id: 'session-a', source }));
    await createDurableOutboxDelivery({ ...deps,
      sessionPolicy: (record) => cindyMakeOutboxPolicy(record, {
        knownSession: () => undefined, readSession, isCurrent: () => true,
      }),
    }).run();
    expect(readSession).toHaveBeenCalledOnce();
    expect(deps.projection).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toEqual([]);
  });

  it.each(['offline', 'missing', 'mismatch'])('retains an unknown record on %s and resumes ordinary delivery after recovery', async (failure) => {
    const { store, storage, deps } = await setup();
    const original = message();
    await store.add(original);
    const readSession = vi.fn<() => Promise<{ id: string; source?: string } | null>>()
      .mockResolvedValue({ id: 'session-a', source: 'cc' });
    if (failure === 'offline') readSession.mockRejectedValueOnce(new Error('offline'));
    else readSession.mockResolvedValueOnce(failure === 'missing' ? null : { id: 'another', source: 'cc' });
    const delivery = createDurableOutboxDelivery({ ...deps,
      sessionPolicy: (record) => cindyMakeOutboxPolicy(record, {
        knownSession: () => undefined, readSession, isCurrent: () => true,
      }),
    });
    await delivery.run();
    expect(store.getSnapshot()).toEqual([original]);
    expect(deps.projection).not.toHaveBeenCalled();
    expect(deps.cleanup).not.toHaveBeenCalled();
    const coldStart = createDurableOutbox(storage);
    await coldStart.activate('alice');
    expect(coldStart.getSnapshot()).toEqual([original]);
    delivery.wake();
    await delivery.run();
    expect(deps.enqueue).toHaveBeenCalledOnce();
  });

  it('does not delete uploads possibly owned by a legacy host or block another task', async () => {
    const { store, deps } = await setup();
    await store.add({ ...message(), state: 'confirming', enqueueStarted: true, sendAtMs: 1 });
    await store.add(message('id-2', 'ordinary'));
    await createDurableOutboxDelivery({ ...deps,
      sessionPolicy: (record) => cindyMakeOutboxPolicy(record, {
        knownSession: () => ({ id: record.item.sessionId, source: record.item.sessionId === 'ordinary' ? 'cc' : 'cindy-make' }),
        readSession: async () => null, isCurrent: () => true,
      }),
    }).run();
    expect(deps.cleanup).toHaveBeenCalledWith(expect.objectContaining({ cleanupOutcome: 'accepted' }), false);
    expect(deps.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ item: expect.objectContaining({ sessionId: 'ordinary' }) }));
    expect(store.getSnapshot().every(record => record.item.sessionId === 'ordinary')).toBe(true);
  });

  it('keeps a disabled terminal record retryable after local cleanup fails', async () => {
    const { store, storage, deps } = await setup();
    await store.add(message());
    deps.cleanup.mockRejectedValueOnce(new Error('files unavailable'));
    const delivery = createDurableOutboxDelivery({ ...deps, sessionPolicy: async () => 'discard' });
    await delivery.run();
    const coldStart = createDurableOutbox(storage);
    await coldStart.activate('alice');
    expect(coldStart.getSnapshot()[0]).toMatchObject({ cleanupOutcome: 'cancelled' });
    await createDurableOutboxDelivery({ ...deps, store: coldStart, sessionPolicy: async () => 'discard' }).run();
    expect(coldStart.getSnapshot()).toEqual([]);
    expect(deps.enqueue).not.toHaveBeenCalled();
  });

  it('does not consume a record after the owner changes during metadata lookup', async () => {
    const { store, deps, deactivate } = await setup();
    const original = message();
    await store.add(original);
    await createDurableOutboxDelivery({ ...deps,
      sessionPolicy: (record) => cindyMakeOutboxPolicy(record, {
        knownSession: () => undefined,
        readSession: async () => { deactivate(); return { id: 'session-a', source: 'cindy-make' }; },
        isCurrent: deps.isCurrent,
      }),
    }).run();
    expect(store.getSnapshot()).toEqual([original]);
    expect(deps.cleanup).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
});

describe("durable mobile outbox ownership", () => {
  it.each([
    Object.assign(new Error('Message 不存在'), { code: 'NOT_FOUND' }),
    new Error('[NOT_FOUND] Message 不存在'),
  ])('waits for host receipts when pending history is missing (%s)', async (error) => {
    const { store, deps, runner } = await setup();
    await store.add({ ...message(), state: 'host-owned', retrySafe: true, error: '[NOT_FOUND] Message 不存在' });
    deps.projection.mockResolvedValue(projection('id-1', 'pending'));
    deps.history.mockRejectedValue(error);
    await runner.run();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'host-owned' });
    expect(store.getSnapshot()[0].error).toBeUndefined();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cleanup).not.toHaveBeenCalled();

    deps.projection.mockResolvedValue(projection('id-1', 'removed'));
    runner.wake();
    await runner.run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.history).toHaveBeenCalledOnce();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cleanup).toHaveBeenCalledOnce();
  });

  it('keeps a legacy send uncertain when its history is not found', async () => {
    const { store, deps, runner } = await setup();
    await store.add({ ...message(), state: 'confirming', prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    deps.projection.mockResolvedValue({ ...projection(), inputDeliveryVersion: undefined });
    deps.history.mockRejectedValue(new Error('[NOT_FOUND] Message 不存在'));
    await runner.run();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', historyConfirmation: 'unconfirmed' });
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cleanup).not.toHaveBeenCalled();
  });

  it('settles cleared legacy records without a saved boundary from the host receipt', async () => {
    const { store, deps, runner } = await setup();
    await store.add({ ...message(), state: 'host-owned', retrySafe: true });
    deps.projection.mockResolvedValue({ ...projection('id-1', 'removed'), clearBoundaryMs: 123 });
    await runner.run();
    runner.wake();
    await runner.run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.projection).toHaveBeenCalledOnce();
    expect(deps.history).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cleanup).toHaveBeenCalledWith(expect.anything(), false);
  });

  it('still reports other history lookup failures', async () => {
    const { store, deps, runner } = await setup();
    await store.add({ ...message(), state: 'host-owned', retrySafe: true });
    deps.projection.mockResolvedValue(projection('id-1', 'pending'));
    deps.history.mockRejectedValue(new Error('permission denied'));
    await runner.run();
    expect(store.getSnapshot()[0].error).toBe('offline');
    expect(deps.cleanup).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    [false, false, undefined, true],
    [true, false, 1, true],
    [true, true, 1, false],
    [true, undefined, 1, false],
    [false, true, 1, false],
    [false, undefined, 1, false],
    [false, undefined, undefined, true],
  ] as const)('offline disposal respects prepared=%s enqueueStarted=%s sendAtMs=%s', async (prepared, enqueueStarted, sendAtMs, unsent) => {
    const { store, storage } = await setup();
    const record = { ...message(), prepared: prepared ? { clientId: 'id-1' } as QueuedRemoteMessage : undefined, enqueueStarted, sendAtMs };
    expect(isDurableOutboxUnsent(record)).toBe(unsent);
    await store.add(record);
    await store.update(store.getSnapshot()[0]!, isDurableOutboxUnsent(record)
      ? { state: 'host-owned', cleanupOutcome: 'cancelled', cancelRequested: true }
      : { state: 'confirming', cancelRequested: true });
    const { deps, store: restarted } = await setup(storage);
    deps.projection.mockRejectedValue(new Error('offline'));
    await createDurableOutboxDelivery({ ...deps, canRun: (r) => r.cleanupOutcome !== undefined }).run();
    expect(deps.projection).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(restarted.getSnapshot()).toHaveLength(unsent ? 0 : 1);
    expect(deps.cleanup).toHaveBeenCalledTimes(unsent ? 1 : 0);
  });

  it.each([false, true, undefined])('deleted prepared task respects enqueueStarted=%s', async (enqueueStarted) => {
    const { store, runner, deps } = await setup();
    await store.add({ ...message(), prepared: { clientId: 'id-1' } as QueuedRemoteMessage, enqueueStarted });
    deps.projection.mockRejectedValue(Object.assign(new Error('not found'), { code: 'NOT_FOUND' }));
    deps.session.mockResolvedValue({ id: 'session-a', status: 'deleted' });
    await runner.run();
    expect(deps.cleanup).toHaveBeenCalledWith(expect.anything(), enqueueStarted === false);
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
  it('recovers draft handoff before delivery and retains the proof when reconciliation fails', async () => {
    const storage = disk();
    const seed = createDurableOutbox(storage);
    await seed.activate('alice');
    const record = { ...message(), draftHandoff: {
      before: { version: 1 as const, nodes: [{ type: 'text' as const, text: 'sent' }] },
      after: { version: 1 as const, nodes: [] },
    } };
    await seed.add(record);
    const recover = vi.fn(async () => {});
    recover.mockRejectedValueOnce(new Error('draft storage busy'));
    const restarted = createDurableOutbox(storage, recover);
    await restarted.activate('alice');
    await expect(restarted.reconcileDrafts()).rejects.toThrow('draft storage busy');
    expect(restarted.getSnapshot()[0]?.draftHandoff).toEqual(record.draftHandoff);
    await restarted.reconcileDrafts();
    const again = createDurableOutbox(storage, recover);
    await again.activate('alice');
    await again.reconcileDrafts();
    expect(recover).toHaveBeenCalledTimes(2);
    expect(again.getSnapshot()[0]?.draftHandoff).toBeUndefined();
  });
  it('reconciles only persisted detached drafts in the requested offline session and device', async () => {
    const storage = disk();
    const reconcile = vi.fn(async (_record: DurableOutboxRecord) => {});
    const store = createDurableOutbox(storage, reconcile);
    await store.activate('alice');
    const handoff = {
      before: { version: 1 as const, nodes: [{ type: 'text' as const, text: 'sent' }] },
      after: { version: 1 as const, nodes: [] },
    };
    const detached = { ...handoff, detached: true as const };
    const eligible = { ...message('offline-a'), draftHandoff: detached };
    const normal = { ...message('normal'), draftHandoff: handoff };
    const otherDevice = { ...message('other-device'), deviceId: 'mac-b', draftHandoff: detached };
    const otherSession = { ...message('other-session', 'session-b'), draftHandoff: detached };
    const failedLocalSave = { ...message('failed-local-save'), draftHandoff: detached };
    await store.add(eligible);
    await store.add(normal);
    await store.add(otherDevice);
    await store.add(otherSession);
    store.showLocalSave(failedLocalSave);
    store.noteLocalSaveFailure(failedLocalSave, 'outbox storage busy');

    reconcile.mockRejectedValueOnce(new Error('draft storage busy'));
    await expect(store.reconcileDrafts('session-a', { detachedForDevice: 'mac-a' })).rejects.toThrow('draft storage busy');
    expect(store.getSnapshot().find(({ item }) => item.clientId === 'offline-a')?.draftHandoff).toEqual(detached);

    await store.reconcileDrafts('session-a', { detachedForDevice: 'mac-a' });
    await store.reconcileDrafts('session-a', { detachedForDevice: 'mac-a' });
    expect(reconcile.mock.calls.map(([record]) => record.item.clientId)).toEqual(['offline-a', 'offline-a']);
    expect(store.getLocalSaves()).toEqual([{ record: failedLocalSave, error: 'outbox storage busy' }]);

    const restarted = createDurableOutbox(storage);
    await restarted.activate('alice');
    expect(restarted.getSnapshot().map(({ item, state, draftHandoff }) => [item.clientId, state, draftHandoff])).toEqual([
      ['offline-a', 'queued', undefined],
      ['normal', 'queued', handoff],
      ['other-device', 'queued', detached],
      ['other-session', 'queued', detached],
    ]);
  });
  it('does not send before draft reconciliation succeeds or block a different task on its failure', async () => {
    const { deps, storage } = await setup();
    const recover = vi.fn(async () => { throw new Error('draft busy'); });
    const store = createDurableOutbox(storage, recover);
    await store.activate('alice');
    await store.add({ ...message(), draftHandoff: {
      before: { version: 1, nodes: [{ type: 'text', text: 'sent' }] },
      after: { version: 1, nodes: [] },
    } });
    await store.add(message('other', 'session-b'));
    const runner = createDurableOutboxDelivery({ ...deps, store });
    await runner.run();
    expect(deps.enqueue).toHaveBeenCalledOnce();
    expect(deps.enqueue.mock.calls[0]?.[0].item.clientId).toBe('other');
    expect(store.getSnapshot().find((r) => r.item.clientId === 'id-1')?.draftHandoff).toBeDefined();
  });
  it.each(['writing-send-marker', 'awaiting-receipt'] as const)('recovers a follow-up interrupted while %s', async phase => {
    const first = await setup();
    const id = 'follow-up';
    await first.store.add(message(id));
    const reached = deferred<void>();
    const resume = deferred<void>();
    const delivered: string[] = [];
    if (phase === 'writing-send-marker') {
      const write = first.storage.setItem;
      first.storage.setItem = async (key, value) => {
        if (JSON.parse(value).state === 'sending') {
          reached.resolve();
          await resume.promise;
          throw new Error('process stopped before the send marker was committed');
        }
        await write(key, value);
      };
    }
    first.deps.enqueue.mockImplementation(async r => {
      delivered.push(r.item.clientId);
      reached.resolve();
      await resume.promise;
      return projection(id, 'accepted');
    });
    const attempt = first.runner.run();
    await reached.promise;
    first.runner.stop();
    resume.resolve();
    await attempt;
    const recovered = await setup(first.storage);
    const [row] = recovered.store.getSnapshot();
    expect(isDurableOutboxUnsent(row!)).toBe(phase === 'writing-send-marker');
    if (phase === 'writing-send-marker') {
      await recovered.store.update(row!, { state: 'host-owned', cleanupOutcome: 'cancelled', cancelRequested: true });
    } else {
      recovered.deps.projection.mockImplementation(async r =>
        projection(r.item.clientId, delivered.includes(r.item.clientId) ? 'accepted' : 'unknown'));
    }
    await recovered.runner.run();
    if (phase === 'awaiting-receipt') {
      expect(recovered.store.getSnapshot()[0]).toMatchObject({ state: 'host-owned', item: { clientId: id } });
      recovered.deps.history.mockResolvedValue(true);
      recovered.runner.wake();
      await recovered.runner.run();
    }
    expect(delivered).toEqual(phase === 'writing-send-marker' ? [] : [id]);
    expect(recovered.deps.enqueue).not.toHaveBeenCalled();
    expect(recovered.store.getSnapshot()).toEqual([]);
    expect(recovered.deps.cleanup).toHaveBeenCalledWith(expect.objectContaining({ item: expect.objectContaining({ clientId: id }) }), phase === 'writing-send-marker');
  });
  it('keeps preparation explicitly unsent if the sending write fails before a crash', async () => {
    const { store, runner, deps, storage } = await setup();
    await store.add(message());
    const write = storage.setItem;
    vi.spyOn(storage, 'setItem').mockImplementation(async (key, value) => {
      if (JSON.parse(value).state === 'sending') throw new Error('disk busy');
      await write(key, value);
    });
    await runner.run();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(store.getSnapshot()[0]).toMatchObject({ enqueueStarted: false, prepared: { clientId: 'id-1' } });
    const recovered = await setup(storage);
    recovered.deps.projection.mockRejectedValue(Object.assign(new Error('missing'), { code: 'NOT_FOUND' }));
    recovered.deps.session.mockResolvedValue({ id: 'session-a', status: 'deleted' });
    await recovered.runner.run();
    expect(recovered.deps.cleanup).toHaveBeenCalledWith(expect.anything(), true);
  });
  it.each([false, true])('cleans a positively deleted task even when cancellation is %s', async (cancelRequested) => {
    const { store, runner, deps } = await setup();
    await store.add({ ...message(), cancelRequested, state: 'confirming',
      prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    deps.projection.mockRejectedValue(new Error('[NOT_FOUND] Session session-a not found'));
    deps.session.mockResolvedValue({ id: 'session-a', status: 'deleted' });
    await runner.run();
    expect(deps.cleanup).toHaveBeenCalledWith(expect.objectContaining({ cleanupOutcome: 'accepted' }), false);
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cancel).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
  it.each(['active', 'absent', 'wrong-id', 'unavailable', 'hidden', 'timeout'] as const)(
    'retains an uncreated first message when deletion evidence is %s', async (evidence) => {
      const { store, runner, deps, storage } = await setup();
      await store.add({ ...message(), creation: { draft: {} } as DurableOutboxRecord['creation'] });
      deps.projection.mockRejectedValue(evidence === 'timeout'
        ? new Error('timed out: NOT_FOUND is not authoritative')
        : Object.assign(new Error('not found'), { code: 'NOT_FOUND' }));
      if (evidence === 'absent') deps.session.mockResolvedValue(null);
      if (evidence === 'wrong-id') deps.session.mockResolvedValue({ id: 'session-b', status: 'deleted' });
      if (evidence === 'unavailable') deps.session.mockRejectedValue(new Error('offline'));
      if (evidence === 'hidden') deps.session.mockRejectedValue(new Error('[NOT_FOUND] Session does not exist'));
      await runner.run();
      expect(storage.data.size).toBe(1);
      expect(store.getSnapshot()[0]?.cleanupOutcome).toBeUndefined();
      expect(deps.cleanup).not.toHaveBeenCalled();
      expect(deps.enqueue).not.toHaveBeenCalled();
      if (evidence === 'timeout') expect(deps.session).not.toHaveBeenCalled();
    },
  );
  it.each(['files', 'ledger'] as const)('resumes deleted-task cleanup after %s failure without remote evidence', async (failure) => {
    const { store, runner, deps, storage } = await setup();
    await store.add(message());
    deps.projection.mockRejectedValue(new Error('[NOT_FOUND] Session session-a not found'));
    deps.session.mockResolvedValue({ id: 'session-a', status: 'deleted' });
    if (failure === 'files') deps.cleanup.mockRejectedValueOnce(new Error('busy'));
    else vi.spyOn(storage, 'removeItem').mockRejectedValueOnce(new Error('busy'));
    await runner.run();
    expect(store.getSnapshot()[0]?.cleanupOutcome).toBe('cancelled');
    runner.stop();
    const recovered = await setup(storage);
    await recovered.runner.run();
    expect(recovered.store.getSnapshot()).toEqual([]);
    expect(recovered.deps.cleanup).toHaveBeenCalledWith(expect.objectContaining({ cleanupOutcome: 'cancelled' }), true);
    expect(recovered.deps.projection).not.toHaveBeenCalled();
    expect(recovered.deps.session).not.toHaveBeenCalled();
    expect(recovered.deps.enqueue).not.toHaveBeenCalled();
  });
  it('ignores a deletion probe completed after an account switch', async () => {
    const { store, runner, deps, storage, deactivate } = await setup();
    await store.add(message());
    deps.projection.mockRejectedValue(new Error('[NOT_FOUND] Session session-a not found'));
    deps.session.mockImplementationOnce(async () => {
      deactivate();
      return { id: 'session-a', status: 'deleted' };
    });
    await runner.run();
    expect(storage.data.size).toBe(1);
    expect(deps.cleanup).not.toHaveBeenCalled();
  });
  it.each(['keys', 'item'] as const)('retries failed %s loading through ready and add without losing persisted work', async (failure) => {
    const storage = disk();
    const seed = createDurableOutbox(storage);
    await seed.activate('alice');
    await seed.add(message());
    const readKeys = vi.spyOn(storage, 'getAllKeys');
    const readItem = vi.spyOn(storage, 'getItem');
    if (failure === 'keys') readKeys.mockRejectedValueOnce(new Error('busy'));
    if (failure === 'item') readItem.mockRejectedValueOnce(new Error('busy'));
    const store = createDurableOutbox(storage);
    await expect(store.activate('alice')).rejects.toThrow();
    expect(store.getSnapshot()).toEqual([]);
    const loading = store.ready();
    expect(store.activate('alice')).toBe(loading);
    await Promise.all([loading, store.add({ ...message('id-2'), createdAt: 2 })]);
    expect(store.getSnapshot().map((r) => r.item.clientId)).toEqual(['id-1', 'id-2']);
    expect(readKeys).toHaveBeenCalledTimes(2);
  });
  it('keeps a corrupt outbox row on disk without blocking the rest of the ledger', async () => {
    const storage = disk();
    const key = 'cindy.mobile.outbox.v1.alice/mac-a/session-a/id-1';
    storage.data.set(key, '{broken');
    const store = createDurableOutbox(storage);
    await store.activate('alice');
    await store.add(message('id-2'));
    await store.ready();
    expect(storage.data.get(key)).toBe('{broken');
    expect(store.getSnapshot().map((r) => r.item.clientId)).toEqual(['id-2']);
  });

  it('skips a JSON null ledger row instead of failing activation', async () => {
    const storage = disk();
    const key = 'cindy.mobile.outbox.v1.alice/mac-a/session-a/id-1';
    storage.data.set(key, 'null');
    const store = createDurableOutbox(storage);
    await store.activate('alice');
    await store.add(message('id-2'));
    expect(storage.data.get(key)).toBe('null');
    expect(store.getSnapshot().map((r) => r.item.clientId)).toEqual(['id-2']);
  });
  it('does not let an old activation failure invalidate the new account loading', async () => {
    const storage = disk();
    const pending = deferred<readonly string[]>();
    const keys = vi.spyOn(storage, 'getAllKeys').mockImplementationOnce(() => pending.promise);
    vi.spyOn(storage, 'getItem').mockRejectedValueOnce(new Error('old account read failed'));
    const store = createDurableOutbox(storage);
    const old = store.activate('alice');
    const rejected = expect(old).rejects.toThrow('old account read failed');
    const next = store.activate('bob');
    pending.resolve(['cindy.mobile.outbox.v1.alice/mac-a/session-a/id-1']);
    await rejected;
    await next;
    await store.ready();
    expect(store.getAccountId()).toBe('bob');
    expect(keys).toHaveBeenCalledTimes(2);
  });
  it('issues every ledger key read before the first read settles', async () => {
    const storage = disk();
    const seed = createDurableOutbox(storage);
    await seed.activate('alice');
    await seed.add(message('id-1'));
    await seed.add(message('id-2'));
    await seed.add(message('id-3'));
    const keys = [...storage.data.keys()].sort();
    expect(keys).toHaveLength(3);
    const calls: string[] = [];
    const releases: Array<() => void> = [];
    vi.spyOn(storage, 'getItem').mockImplementation((key) => {
      calls.push(key);
      const gate = deferred<void>();
      releases.push(() => gate.resolve());
      return gate.promise.then(() => storage.data.get(key) ?? null);
    });
    const store = createDurableOutbox(storage);
    const activation = store.activate('alice');
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    expect([...calls].sort()).toEqual(keys);
    for (const release of [...releases].reverse()) release();
    await activation;
    expect(store.getSnapshot().map((row) => row.item.clientId)).toEqual(['id-1', 'id-2', 'id-3']);
    expect(store.getSnapshot().map((row) => row.localSeq)).toEqual([1, 2, 3]);
    await store.add(message('id-4'));
    expect(store.getSnapshot().map((row) => row.item.clientId)).toEqual(['id-1', 'id-2', 'id-3', 'id-4']);
    expect(store.getSnapshot().map((row) => row.localSeq)).toEqual([1, 2, 3, 4]);
  });
  it('skips a corrupt ledger row while reading the remaining keys concurrently', async () => {
    const storage = disk();
    const seed = createDurableOutbox(storage);
    await seed.activate('alice');
    await seed.add(message('id-1'));
    const corruptKey = `${DURABLE_OUTBOX_PREFIX}alice/mac-a/session-a/id-corrupt`;
    storage.data.set(corruptKey, '{broken');
    await seed.add(message('id-2'));
    const keys = [...storage.data.keys()].sort();
    expect(keys).toHaveLength(3);
    const calls: string[] = [];
    const releases: Array<() => void> = [];
    vi.spyOn(storage, 'getItem').mockImplementation((key) => {
      calls.push(key);
      const gate = deferred<void>();
      releases.push(() => gate.resolve());
      return gate.promise.then(() => storage.data.get(key) ?? null);
    });
    const store = createDurableOutbox(storage);
    const activation = store.activate('alice');
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    expect([...calls].sort()).toEqual(keys);
    for (const release of [...releases].reverse()) release();
    await activation;
    expect(storage.data.get(corruptKey)).toBe('{broken');
    expect(store.getSnapshot().map((row) => row.item.clientId)).toEqual(['id-1', 'id-2']);
    expect(store.getSnapshot().map((row) => row.localSeq)).toEqual([1, 2]);
    await store.add(message('id-3'));
    expect(store.getSnapshot().map((row) => row.item.clientId)).toEqual(['id-1', 'id-2', 'id-3']);
    expect(store.getSnapshot().map((row) => row.localSeq)).toEqual([1, 2, 3]);
  });
  it('rejects activation when one concurrent key read fails', async () => {
    const storage = disk();
    const seed = createDurableOutbox(storage);
    await seed.activate('alice');
    await seed.add(message('id-1'));
    await seed.add(message('id-2'));
    const keys = [...storage.data.keys()].sort();
    const calls: string[] = [];
    const releases: Array<(error?: Error) => void> = [];
    vi.spyOn(storage, 'getItem').mockImplementation((key) => {
      calls.push(key);
      return new Promise<string | null>((resolve, reject) => {
        releases.push((error) => {
          if (error) reject(error);
          else resolve(storage.data.get(key) ?? null);
        });
      });
    });
    const store = createDurableOutbox(storage);
    const activation = store.activate('alice');
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    expect([...calls].sort()).toEqual(keys);
    releases.forEach((release, index) => release(index === 1 ? new Error('row read failed') : undefined));
    await expect(activation).rejects.toThrow('row read failed');
    expect(store.getSnapshot()).toEqual([]);
  });
  it('reconfirms a cancellation tombstone after its first response is lost', async () => {
    const { store, runner, deps } = await setup();
    await store.add({ ...message(), state: 'confirming', cancelRequested: true,
      prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    deps.cancel.mockRejectedValueOnce(new Error('response lost'));
    await runner.run();
    expect(store.getSnapshot()[0]?.cancelRequested).toBe(true);
    expect(deps.cleanup).not.toHaveBeenCalled();
    deps.projection.mockResolvedValue(projection('id-1', 'removed'));
    runner.wake();
    await runner.run();
    expect(deps.cancel).toHaveBeenCalledTimes(2);
    expect(deps.cleanup).toHaveBeenCalledWith(expect.objectContaining({ cleanupOutcome: 'cancelled' }), true);
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
  it('does not claim cancelled uploads when a removed receipt is followed by cancel=false', async () => {
    const { store, runner, deps } = await setup();
    await store.add({ ...message(), state: 'confirming', cancelRequested: true,
      prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    deps.projection.mockResolvedValue(projection('id-1', 'removed'));
    deps.cancel.mockResolvedValue(false);
    await runner.run();
    runner.wake();
    await runner.run();
    expect(deps.cleanup).toHaveBeenCalledWith(expect.objectContaining({ cleanupOutcome: 'accepted' }), false);
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
  it.each([
    ['accepted', 'files'], ['accepted', 'ledger'],
    ['cancelled', 'files'], ['cancelled', 'ledger'],
  ] as const)('recovers %s cleanup after %s deletion fails without consulting the host or resending', async (outcome, failure) => {
    const { store, runner, deps, storage } = await setup();
    await store.add({ ...message(), state: 'confirming', cancelRequested: outcome === 'cancelled',
      prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    deps.projection.mockResolvedValue(projection('id-1', 'removed'));
    if (failure === 'files') deps.cleanup.mockRejectedValueOnce(new Error('filesystem busy'));
    else vi.spyOn(storage, 'removeItem').mockRejectedValueOnce(new Error('storage busy'));
    await runner.run();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'host-owned', cleanupOutcome: outcome });
    runner.stop();
    const recovered = await setup(storage);
    expect(recovered.store.getSnapshot()[0]?.cleanupOutcome).toBe(outcome);
    recovered.deps.projection.mockRejectedValue(new Error('host offline'));
    await recovered.runner.run();
    expect(recovered.deps.cleanup).toHaveBeenCalledWith(expect.objectContaining({ cleanupOutcome: outcome }), outcome === 'cancelled');
    expect(recovered.store.getSnapshot()).toEqual([]);
    expect(recovered.deps.projection).not.toHaveBeenCalled();
    expect(recovered.deps.upload).not.toHaveBeenCalled();
    expect(recovered.deps.enqueue).not.toHaveBeenCalled();
    expect(recovered.deps.cancel).not.toHaveBeenCalled();
  });
  it('does not delete bytes when persisting completion fails', async () => {
    const { store, runner, deps, storage } = await setup();
    await store.add(message());
    deps.projection.mockResolvedValue(projection('id-1', 'removed'));
    vi.spyOn(storage, 'setItem').mockRejectedValueOnce(new Error('disk full'));
    await runner.run();
    expect(deps.cleanup).not.toHaveBeenCalled();
    expect(store.getSnapshot()[0]?.cleanupOutcome).toBeUndefined();
    expect(storage.data.size).toBe(1);
  });
  it('keeps completion after an account switch during cleanup and never blocks the next message', async () => {
    const { store, runner, deps, storage, deactivate } = await setup();
    await store.add({ ...message(), state: 'host-owned', cleanupOutcome: 'cancelled' });
    await store.add({ ...message('id-2'), createdAt: 2 });
    deps.cleanup.mockImplementationOnce(async () => { deactivate(); });
    await runner.run();
    expect(storage.data.size).toBe(2);
    runner.stop();
    const recovered = await setup(storage);
    recovered.deps.cleanup.mockRejectedValue(new Error('still busy'));
    await recovered.runner.run();
    expect(recovered.deps.enqueue).toHaveBeenCalledWith(expect.objectContaining({ item: expect.objectContaining({ clientId: 'id-2' }) }));
    expect(recovered.store.getSnapshot().find((r) => r.item.clientId === 'id-1')?.cleanupOutcome).toBe('cancelled');
  });
  it('isolates identical membership IDs across realms without claiming unqualified draft data', async () => {
    const storage = disk();
    const store = createDurableOutbox(storage);
    await store.activate('alice');
    await store.add(message());
    const oldData = [...storage.data.entries()][0]!;
    const globalKey = accountVaultKey('global', 'alice');
    const cnKey = accountVaultKey('cn', 'alice');
    await store.activate(globalKey);
    expect(store.getSnapshot()).toEqual([]);
    await store.add({ ...message(), accountId: globalKey });
    const oldRecord = store.getSnapshot()[0]!;
    const sending = vi.fn();
    const unsubscribe = observeDurableOutboxSending(store, 'mac-a', 'session-a', sending, vi.fn(), cnKey);
    await store.activate(cnKey);
    expect(store.getSnapshot()).toEqual([]);
    await expect(store.update(oldRecord, { state: 'sending' })).rejects.toThrow('OUTBOX_OWNER_CHANGED');
    await store.add({ ...message(), accountId: cnKey });
    await store.update(store.getSnapshot()[0]!, { state: 'sending', prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    expect(sending).toHaveBeenCalledOnce();
    expect(sending.mock.calls[0]?.[0].accountId).toBe(cnKey);
    await store.activate(globalKey);
    expect(store.getSnapshot()[0]?.accountId).toBe(globalKey);
    expect(store.getSnapshot()[0]?.state).toBe('queued');
    expect(storage.data.get(oldData[0])).toBe(oldData[1]);
    unsubscribe();
  });
  it.each(['unknown', 'pending'] as const)('settles legacy %s cancellation as confirmation required without deleting or resending', async (state) => {
    const { store, runner, deps } = await setup();
    await store.add({ ...message(), state: 'confirming', cancelRequested: true,
      prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    deps.projection.mockResolvedValue({ ...projection('id-1', state), inputDeliveryVersion: undefined });
    await runner.run();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', cancelRequested: true, error: 'check receipt' });
    expect(deps.cancel).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cleanup).not.toHaveBeenCalled();
  });
  it('settles a Host-removed input at its original ID without replay or history confirmation', async () => {
    const { store, runner, deps } = await setup();
    await store.add({ ...message(), state: 'confirming', retrySafe: true,
      prepared: { clientId: 'id-1', durableDelivery: true } as QueuedRemoteMessage });
    deps.projection.mockResolvedValue(projection('id-1', 'removed'));
    await runner.run();
    expect(deps.projection).toHaveBeenCalledWith(expect.objectContaining({ item: expect.objectContaining({ clientId: 'id-1' }) }));
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.history).not.toHaveBeenCalled();
  });
  it.each(['removed', 'history'] as const)('does not authorize remote attachment deletion from %s evidence', async (evidence) => {
    const { store, runner, deps } = await setup();
    await store.add({ ...message(), state: 'confirming', cancelRequested: true,
      prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    const record = store.getSnapshot()[0]!;
    deps.projection.mockResolvedValue({ ...projection('id-1', evidence === 'removed' ? 'removed' : 'unknown'), inputDeliveryVersion: undefined });
    deps.history.mockResolvedValue(true);
    await runner.run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledWith(expect.objectContaining({ ...record, state: 'host-owned', cleanupOutcome: 'accepted' }), false);
    expect(deps.cancel).not.toHaveBeenCalled();
  });
  it('reserves a visible user slot synchronously before an immediate assistant reply', async () => {
    const { store, deps, runner } = await setup();
    let source: RemoteMessage[] = [];
    let slots: readonly OptimisticUserMessage[] = [];
    const reserved = vi.fn((r: DurableOutboxRecord) => {
      slots = appendOptimisticUserMessage(slots, source, r.prepared!, r.item.sessionId);
    });
    const settled = vi.fn();
    const off = observeDurableOutboxSending(store, 'mac-a', 'session-a', reserved, settled);
    deps.prepare.mockImplementation(async (r) => ({ clientId: r.item.clientId, text: r.item.text,
      persistedContent: r.item.text, model: 'test', effort: 'medium', permissionMode: 'ask', workingDir: '/test',
      createOpts: { agentKind: 'codex', model: 'test', workingDir: '/test' },
      chatMessage: { clientId: r.item.clientId, role: 'user', content: r.item.text, createdAt: '2026-09-12T00:00:00Z' },
    }));
    deps.enqueue.mockImplementation(async () => {
      expect(reserved).toHaveBeenCalledTimes(1);
      source = [{ clientId: 'reply', role: 'assistant' } as RemoteMessage];
      return projection();
    });
    await store.add(message());
    await runner.run();
    expect(projectOptimisticUserMessages(source, slots).map((r) => r.clientId)).toEqual(['id-1', 'reply']);
    expect(settled).toHaveBeenCalledWith('id-1');
    const current = store.getSnapshot()[0]!;
    const retry = await store.update(current, { state: 'queued' });
    await store.update(retry, { state: 'sending' });
    expect(reserved).toHaveBeenCalledTimes(1);
    off();
    const hydrated = vi.fn();
    const offHydrated = observeDurableOutboxSending(store, 'mac-a', 'session-a', hydrated, () => {});
    const retryAgain = await store.update(store.getSnapshot()[0]!, { state: 'queued' });
    await store.update(retryAgain, { state: 'sending' });
    await store.add({ ...message('other', 'other-session'), state: 'sending', prepared: retryAgain.prepared });
    expect(hydrated).not.toHaveBeenCalled();
    offHydrated();
  });
  it("publishes only after persistence and restores original IDs, attachment slots and permission after restart", async () => {
    const storage = disk();
    const store = createDurableOutbox(storage);
    await store.activate("alice");
    const gate = deferred<void>();
    const write = storage.setItem;
    storage.setItem = async (k, v) => {
      await gate.promise;
      await write(k, v);
    };
    const record = message();
    record.uploads = [
      {
        slot: 0,
        fileName: "slot-0.png",
        size: 123,
        name: "photo.png",
        kind: "image",
      },
    ];
    record.item.attachmentSlots = [null];
    const adding = store.add(record);
    await Promise.resolve();
    expect(store.getSnapshot()).toEqual([]);
    gate.resolve();
    await adding;
    const restarted = createDurableOutbox(storage);
    await restarted.activate("alice");
    expect(restarted.getSnapshot()).toEqual([record]);
    await restarted.activate("bob");
    expect(restarted.getSnapshot()).toEqual([]);
    await restarted.activate("alice");
    expect(restarted.getSnapshot()[0]?.item.clientId).toBe("id-1");
  });
  it("does not accept a message when disk is full", async () => {
    const storage = disk();
    storage.setItem = async () => {
      throw new Error("disk full");
    };
    const { store, runner, deps } = await setup(storage);
    await expect(store.add(message())).rejects.toThrow("disk full");
    await runner.run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
  it("does not resurrect a removed record through a late upload update", async () => {
    const { store } = await setup();
    const record = message();
    await store.add(record);
    await store.remove(record);
    await expect(store.update(record, { state: "sending" })).rejects.toThrow(
      "OUTBOX_STALE_WRITE",
    );
    expect(store.getSnapshot()).toEqual([]);
  });
  it("keeps a committed old-account write safe when logout races disk completion", async () => {
    const storage = disk();
    const { store } = await setup(storage);
    const entered = deferred<void>();
    const finish = deferred<void>();
    const write = storage.setItem;
    storage.setItem = async (k, v) => {
      entered.resolve();
      await finish.promise;
      await write(k, v);
    };
    const saving = store.add(message());
    await entered.promise;
    const switching = store.activate("bob");
    finish.resolve();
    await expect(saving).resolves.toBeUndefined();
    await switching;
    expect(store.getSnapshot()).toEqual([]);
    await store.activate("alice");
    expect(store.getSnapshot()).toHaveLength(1);
  });
  it("isolates dotted and slash-containing owner/device/session keys", async () => {
    const storage = disk();
    const { store } = await setup(storage);
    await store.add({ ...message("c", "b.c"), deviceId: "a" });
    await store.add({ ...message("c", "c"), deviceId: "a.b" });
    expect(storage.data.size).toBe(2);
  });

  it("persists and validates timelineAnchor across restart and captures idle vs busy boundaries", async () => {
    expect(captureOutboxTimelineAnchor({
      busy: true,
      observedMessages: [{ id: 'm1', clientId: 'c1', createdAt: '2026-09-12T00:00:01.000Z', agentMeta: null }],
    })).toBeUndefined();
    expect(captureOutboxTimelineAnchor({
      busy: false,
      observedMessages: [],
      historySnapshot: { ready: false, hasMore: false, items: [] },
    })).toBeUndefined();
    expect(captureOutboxTimelineAnchor({
      busy: false,
      observedMessages: [],
      historySnapshot: { ready: true, hasMore: false, items: [] },
    })).toEqual({ firstInSession: true });
    expect(captureOutboxTimelineAnchor({
      busy: false,
      observedMessages: [
        { id: 'm1', clientId: 'c1', createdAt: '2026-09-12T00:00:01.000Z', agentMeta: null },
        { id: 'mobile-system-1', clientId: 'mobile-system-1', createdAt: '2030-01-01T00:00:00.000Z', agentMeta: null },
        { id: 'm2', clientId: 'c2', createdAt: '2030-01-01T00:00:02.000Z', agentMeta: { isStreaming: true } },
      ],
    })).toEqual({
      precedingClientIds: ['c1'],
      afterCreatedAt: '2026-09-12T00:00:01.000Z',
    });
    expect(isDurableOutboxTimelineAnchor({})).toBe(false);
    expect(isDurableOutboxTimelineAnchor({ afterCreatedAt: 'not-a-date' })).toBe(false);
    expect(isDurableOutboxTimelineAnchor({ firstInSession: true, afterRowid: 9 })).toBe(false);

    const storage = disk();
    const store = createDurableOutbox(storage);
    await store.activate("alice");
    const anchored: DurableOutboxRecord = {
      ...message("id-anchored"),
      timelineAnchor: {
        precedingClientIds: ['u0', 'a0'],
        afterCreatedAt: '2026-09-12T00:00:01.000Z',
        afterRowid: 9,
      },
    };
    await store.add(anchored);
    const restarted = createDurableOutbox(storage);
    await restarted.activate("alice");
    expect(restarted.getSnapshot()).toEqual([anchored]);
  });
});

describe("app-owned delivery and reconciliation", () => {
  it('keeps an unsent item queued when Android DNS blocks attachment presign', async () => {
    const { store, deps } = await setup();
    const offline = new Error('fetch failed: java.net.UnknownHostException: Unable to resolve host "relay.example.invalid": No address associated with hostname');
    const fetch = vi.fn()
      .mockRejectedValueOnce(offline)
      .mockRejectedValueOnce(offline)
      .mockResolvedValueOnce(new Response(JSON.stringify({
        putUrl: 'https://upload.example.invalid/object', key: 'object', expiresAt: '2099-01-01T00:00:00Z',
      })));
    vi.stubGlobal('fetch', fetch);
    vi.useFakeTimers();
    const uploadFile = vi.fn().mockResolvedValue({ status: 200 });
    const runner = createDurableOutboxDelivery({
      ...deps,
      upload: (_record, candidate) => uploadMobileAttachmentFromFile(candidate, 'file:///unit.txt', {
        token: null, deps: { uploadFile, readFileChunk: async () => 'eA==' },
      }),
      retryable: isAutoRecoveringRemoteError,
      describe: formatRemoteError,
    });
    try {
      const record = message();
      await store.add({ ...record, item: { ...record.item, attachmentSlots: [null] },
        uploads: [{ slot: 0, kind: 'file', fileName: 'unit.txt', name: 'unit.txt', size: 1 }] });
      const attempt = runner.run();
      await vi.advanceTimersByTimeAsync(1_000);
      await attempt;
      expect(store.getSnapshot()[0]).toMatchObject({ state: 'queued' });
      expect(deps.enqueue).not.toHaveBeenCalled();
      expect(uploadFile).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(2);
      runner.wake();
      await runner.run();
      expect(uploadFile).toHaveBeenCalledOnce();
      expect(deps.enqueue).toHaveBeenCalledOnce();
      expect(deps.enqueue.mock.calls[0]?.[0].item.clientId).toBe('id-1');
    } finally {
      runner.stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it.each(['legacy', 'legacy-prepared'] as const)('keeps %s enqueue success uncertain across restart until history confirms it', async (host) => {
    const first = await setup();
    const legacy = { pendingQueue: [] } as unknown as DeliveryProjection;
    if (host === 'legacy') first.deps.projection.mockResolvedValue(legacy);
    first.deps.enqueue.mockResolvedValue(legacy);
    await first.store.add(host === 'legacy' ? message() : { ...message(), retrySafe: false,
      prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    await first.runner.run();
    expect(first.store.getSnapshot()[0]).toMatchObject({ state: 'confirming', error: undefined });
    first.runner.stop();
    const second = await setup(first.storage);
    second.deps.projection.mockResolvedValue(legacy);
    await second.runner.run();
    expect(second.store.getSnapshot()[0]).toMatchObject({ state: 'failed', historyConfirmation: 'unconfirmed' });
    expect(second.deps.enqueue).not.toHaveBeenCalled();
    expect(second.deps.cleanup).not.toHaveBeenCalled();
    second.deps.history.mockResolvedValue(true);
    await second.store.update(second.store.getSnapshot()[0]!, { historyConfirmation: 'requested' });
    await second.runner.run();
    expect(second.store.getSnapshot()).toEqual([]);
    expect(second.deps.cleanup).toHaveBeenCalledOnce();
  });
  it.each(['sending', 'host-owned'] as const)('never promotes legacy pending or restored %s to durable ownership', async (state) => {
    const { store, deps, runner } = await setup();
    await store.add({ ...message(), state, retrySafe: false, clearBoundaryMs: null,
      prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    await store.add({ ...message('id-2'), createdAt: 2 });
    deps.projection.mockResolvedValue({ pendingQueue: [{ clientId: 'id-1' }], clearBoundaryMs: null } as unknown as DeliveryProjection);
    await runner.run();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'confirming', error: undefined });
    deps.projection.mockResolvedValue({ pendingQueue: [], clearBoundaryMs: 123 } as unknown as DeliveryProjection);
    runner.wake();
    await runner.run();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', error: 'task cleared' });
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cleanup).not.toHaveBeenCalled();
  });
  it.each([true, false])("persists creation Plan=%s on the input before enqueue", async (planModeArm) => {
    const { store, runner, deps } = await setup();
    const record = message();
    record.creation = {
      draft: { agentKind: 'claude-code', workspaceKind: 'project', workingDir: '/repo',
        model: 'test', providerId: null, effort: 'medium', permissionMode: 'ask',
        fastMode: false, firstMessage: record.item.text },
      deviceName: 'Mac', planModeArm, restorePermissionMode: null,
    };
    await store.add(record);
    await runner.run();
    expect(deps.enqueue.mock.calls[0]?.[0].prepared?.createOpts.planMode).toBe(planModeArm);
    expect(store.getSnapshot()[0]?.prepared?.createOpts.planMode).toBe(planModeArm);
  });
  it("sends without a page and keeps display ownership until history confirms the message", async () => {
    const { store, runner, deps } = await setup();
    await store.add(message());
    await runner.run();
    expect(deps.enqueue).toHaveBeenCalledTimes(1);
    expect(deps.enqueue.mock.calls[0]?.[0].prepared?.clientId).toBe("id-1");
    expect(store.getSnapshot()[0]?.state).toBe("host-owned");
    expect(store.getSnapshot()[0]?.clearBoundaryMs).toBeNull();
    expect(deps.enqueue.mock.calls[0]?.[0].clearBoundaryMs).toBeNull();
    runner.wake();
    deps.projection.mockResolvedValue(projection("id-1", "accepted"));
    deps.history.mockResolvedValue(true);
    await runner.run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledOnce();
  });
  it.each([true, false])('retains a confirmed send across restart until history is cached (durable host=%s)', async (durable) => {
    const first = await setup();
    await first.store.add({ ...message(), state: durable ? 'host-owned' : 'confirming',
      retrySafe: durable, prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    first.deps.history.mockResolvedValue(true);
    first.deps.projection.mockResolvedValue(durable ? projection('id-1', 'accepted')
      : { pendingQueue: [] } as unknown as DeliveryProjection);
    const cacheHistory = vi.fn(async () => false);
    await createDurableOutboxDelivery({ ...first.deps, cacheHistory }).run();
    expect(first.deps.cleanup).not.toHaveBeenCalled();
    expect(first.store.getSnapshot()[0]?.cleanupOutcome).toBeUndefined();
    expect(first.store.getSnapshot()[0]?.historyConfirmed).toBe(true);
    const restarted = await setup(first.storage);
    expect(restarted.store.getSnapshot()[0]?.item.text).toBe('keep this message');
    restarted.deps.history.mockResolvedValue(true);
    restarted.deps.projection.mockResolvedValue(durable ? projection('id-1', 'accepted')
      : { pendingQueue: [] } as unknown as DeliveryProjection);
    const saved = deferred<boolean>();
    const cacheRestoredHistory = vi.fn(() => saved.promise);
    const run = createDurableOutboxDelivery({ ...restarted.deps, cacheHistory: cacheRestoredHistory }).run();
    await vi.waitFor(() => expect(cacheRestoredHistory).toHaveBeenCalled());
    expect(restarted.store.getSnapshot()[0]?.cleanupOutcome).toBeUndefined();
    saved.resolve(true);
    await run;
    expect(restarted.store.getSnapshot()).toEqual([]);
    expect(restarted.deps.enqueue).not.toHaveBeenCalled();
    expect(restarted.deps.cleanup).toHaveBeenCalledOnce();
  });
  it('releases an already cached host-owned send before contacting the host', async () => {
    const { store, deps } = await setup();
    await store.add({ ...message(), state: 'host-owned', retrySafe: true });
    deps.projection.mockRejectedValue(new Error('offline'));
    await createDurableOutboxDelivery({ ...deps, cacheHistory: async () => true }).run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledOnce();
    expect(deps.projection).not.toHaveBeenCalled();
    expect(deps.history).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
  it.each(['unconfirmed', 'cancelling'] as const)('does not bypass remote reconciliation for a %s send', async (kind) => {
    const { store, deps } = await setup();
    await store.add({ ...message(), state: kind === 'cancelling' ? 'host-owned' : 'confirming',
      retrySafe: true, cancelRequested: kind === 'cancelling' });
    deps.projection.mockRejectedValue(new Error('offline'));
    const cacheHistory = vi.fn(async () => true);
    await createDurableOutboxDelivery({ ...deps, cacheHistory }).run();
    expect(store.getSnapshot()).toHaveLength(1);
    expect(cacheHistory).not.toHaveBeenCalled();
    expect(deps.cleanup).not.toHaveBeenCalled();
    expect(deps.projection).toHaveBeenCalledOnce();
  });
  it('does not block later legacy sends while the first confirmed row awaits caching', async () => {
    const { store, deps } = await setup();
    await store.add({ ...message(), state: 'host-owned', historyConfirmed: true, retrySafe: false,
      prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    await store.add(message('id-2'));
    deps.projection.mockResolvedValue({ pendingQueue: [] } as unknown as DeliveryProjection);
    deps.history.mockResolvedValue(true);
    await createDurableOutboxDelivery({ ...deps, cacheHistory: async () => false }).run();
    expect(deps.enqueue.mock.calls.map(([record]) => record.item.clientId)).toEqual(['id-2']);
    expect(store.getSnapshot().find(record => record.item.clientId === 'id-1')?.historyConfirmed).toBe(true);
  });
  it.each([true, false])('persists historyAnchor on caching lag and settles after restart without remote reads (durable=%s)', async (durable) => {
    const anchor = { createdAt: '2026-12-05T07:44:36.000Z', rowid: 3929971 };
    const first = await setup();
    await first.store.add({ ...message(), state: durable ? 'host-owned' : 'confirming',
      retrySafe: durable, prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    first.deps.history.mockResolvedValue(anchor);
    first.deps.projection.mockResolvedValue(durable ? projection('id-1', 'accepted')
      : { pendingQueue: [] } as unknown as DeliveryProjection);
    await createDurableOutboxDelivery({ ...first.deps, cacheHistory: async () => false }).run();
    expect(first.store.getSnapshot()[0]).toMatchObject({
      state: 'host-owned', historyConfirmed: true, historyAnchor: anchor,
    });

    const restarted = await setup(first.storage);
    restarted.deps.projection.mockRejectedValue(new Error('offline'));
    restarted.deps.history.mockRejectedValue(new Error('offline'));
    const cacheRestored = vi.fn(async (record, passedAnchor) => {
      expect(restarted.store.getSnapshot().includes(record)).toBe(true);
      return (passedAnchor ?? record.historyAnchor)?.rowid === anchor.rowid;
    });
    await createDurableOutboxDelivery({ ...restarted.deps, cacheHistory: cacheRestored }).run();
    expect(restarted.store.getSnapshot()).toEqual([]);
    expect(restarted.deps.projection).not.toHaveBeenCalled();
    expect(restarted.deps.history).not.toHaveBeenCalled();
    expect(restarted.deps.cleanup).toHaveBeenCalledOnce();
  });
  it('self-heals pre-fix historyConfirmed durable rows without historyAnchor on age-out, bridging, removal, and read errors', async () => {
    const anchor = { createdAt: '2026-12-05T07:44:36.000Z', rowid: 3929971 };
    const agedOut = await setup();
    await agedOut.store.add({ ...message('aged'), state: 'host-owned', retrySafe: true, historyConfirmed: true });
    agedOut.deps.projection.mockResolvedValue(projection('aged', 'accepted'));
    agedOut.deps.history.mockResolvedValue(anchor);
    const cacheWithAnchor = vi.fn(async (record, passedAnchor) => {
      expect(agedOut.store.getSnapshot().includes(record)).toBe(true);
      return (passedAnchor ?? record.historyAnchor)?.rowid === anchor.rowid;
    });
    await createDurableOutboxDelivery({ ...agedOut.deps, cacheHistory: cacheWithAnchor }).run();
    expect(agedOut.store.getSnapshot()).toEqual([]);
    expect(agedOut.deps.history).toHaveBeenCalledOnce();
    expect(agedOut.deps.cleanup).toHaveBeenCalledOnce();

    const bridging = await setup();
    await bridging.store.add({ ...message('bridge'), state: 'host-owned', retrySafe: true, historyConfirmed: true });
    bridging.deps.projection.mockResolvedValue(projection('bridge', 'accepted'));
    bridging.deps.history.mockResolvedValue(anchor);
    const runner = createDurableOutboxDelivery({ ...bridging.deps, cacheHistory: async () => false });
    await runner.run();
    expect(bridging.store.getSnapshot()[0]?.historyAnchor).toEqual(anchor);
    expect(bridging.deps.history).toHaveBeenCalledOnce();
    runner.wake();
    await runner.run();
    expect(bridging.deps.history).toHaveBeenCalledOnce();

    const removed = await setup();
    await removed.store.add({ ...message('gone'), state: 'host-owned', retrySafe: true, historyConfirmed: true });
    removed.deps.projection.mockResolvedValue(projection('gone', 'removed'));
    await createDurableOutboxDelivery({ ...removed.deps, cacheHistory: async () => false }).run();
    expect(removed.store.getSnapshot()).toEqual([]);
    expect(removed.deps.history).not.toHaveBeenCalled();
    expect(removed.deps.cleanup).toHaveBeenCalledOnce();

    const downgraded = await setup();
    await downgraded.store.add({ ...message('keep'), state: 'host-owned', retrySafe: true, historyConfirmed: true });
    downgraded.deps.projection.mockRejectedValue(Object.assign(new Error('denied'), { code: 'CHANNEL_NOT_ALLOWED' }));
    await createDurableOutboxDelivery({
      ...downgraded.deps, cacheHistory: async () => false, retryable: () => false,
    }).run();
    expect(downgraded.store.getSnapshot()[0]).toMatchObject({ state: 'host-owned', historyConfirmed: true });
  });
  it('retires a pruned host-owned send when v1 receipts are unknown and history explicitly returns NOT_FOUND', async () => {
    const { store, deps, runner } = await setup();
    await store.add({ ...message('pruned'), state: 'host-owned', retrySafe: true, historyConfirmed: true });
    deps.projection.mockResolvedValue(projection('pruned', 'unknown'));
    deps.history.mockRejectedValue(Object.assign(new Error('Message 不存在'), { code: 'NOT_FOUND' }));
    await createDurableOutboxDelivery({ ...deps, cacheHistory: async () => false }).run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledOnce();
    expect(deps.enqueue).not.toHaveBeenCalled();

    await store.add({ ...message('still-pending'), state: 'host-owned', retrySafe: true });
    deps.projection.mockResolvedValue(projection('still-pending', 'pending'));
    deps.history.mockRejectedValue(Object.assign(new Error('Message 不存在'), { code: 'NOT_FOUND' }));
    await runner.run();
    expect(store.getSnapshot()[0]?.item.clientId).toBe('still-pending');
  });
  it('backfills historyAnchor for legacy retrySafe=false historyConfirmed rows from observedHistory without extra remote reads', async () => {
    const anchor = { createdAt: '2026-12-05T07:44:36.000Z', rowid: 3929971 };
    const { store, deps } = await setup();
    await store.add({ ...message('legacy-aged'), state: 'host-owned', retrySafe: false, historyConfirmed: true });
    let observed: boolean | typeof anchor = false;
    const runner = createDurableOutboxDelivery({
      ...deps,
      observedHistory: () => observed,
      cacheHistory: async (record, passedAnchor) => (passedAnchor ?? record.historyAnchor)?.rowid === anchor.rowid,
    });
    await runner.run();
    expect(store.getSnapshot()[0]?.item.clientId).toBe('legacy-aged');
    expect(deps.history).not.toHaveBeenCalled();

    observed = anchor;
    runner.wake();
    await runner.run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.history).not.toHaveBeenCalled();
    expect(deps.cleanup).toHaveBeenCalledOnce();
  });
  it('skips a ledger row with a corrupt persisted historyAnchor', async () => {
    const first = await setup();
    await first.store.add({
      ...message(), state: 'host-owned', historyConfirmed: true,
      historyAnchor: { createdAt: 'not-a-date', rowid: 1 },
    });
    const reloaded = await setup(first.storage);
    expect(reloaded.store.getSnapshot()).toEqual([]);
  });
  describe('confirmed non-durable sends without a history anchor', () => {
    const anchor = { createdAt: '2026-12-05T07:44:36.000Z', rowid: 3929971 };
    const stuck = (clientId = 'id-1'): DurableOutboxRecord => ({ ...message(clientId), state: 'host-owned',
      historyConfirmed: true, retrySafe: false, enqueueStarted: true, prepared: { clientId } as QueuedRemoteMessage });
    const cacheHistory = async (record: DurableOutboxRecord, passed?: DurableHistoryAnchor) =>
      (passed ?? record.historyAnchor)?.rowid === anchor.rowid;

    it.each([
      { name: 'unmarked legacy row', fields: {}, reads: 0 },
      { name: 'prepared but not enqueued', fields: { enqueueStarted: false, prepared: { clientId: 'id-1' } as QueuedRemoteMessage }, reads: 0 },
      { name: 'legacy send timestamp', fields: { sendAtMs: 1 }, reads: 1 },
      { name: 'legacy prepared send', fields: { prepared: { clientId: 'id-1' } as QueuedRemoteMessage }, reads: 1 },
    ])('keeps observed history available for a $name and bounds lookups', async ({ fields, reads }) => {
      const { store, deps } = await setup();
      await store.add({ ...message(), state: 'host-owned', historyConfirmed: true, retrySafe: false, ...fields });
      let observed = false;
      deps.history.mockResolvedValue(anchor);
      const runner = createDurableOutboxDelivery({
        ...deps, cacheHistory, observedHistory: () => observed ? anchor : false,
      });
      await runner.run();
      expect(deps.history).toHaveBeenCalledTimes(reads);
      expect(store.getSnapshot()).toHaveLength(1 - reads);
      observed = true;
      runner.wake();
      await runner.run();
      expect(store.getSnapshot()).toEqual([]);
      expect(deps.history).toHaveBeenCalledTimes(reads);
      expect(deps.enqueue).not.toHaveBeenCalled();
      expect(deps.cleanup).toHaveBeenCalledOnce();
    });

    it('recovers the anchor after a lost retry reply and a pushed row without rowid', async () => {
      const first = await setup();
      await first.store.add({ ...message(), state: 'failed', historyConfirmation: 'requested', enqueueStarted: true,
        retrySafe: false, prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
      first.deps.history.mockRejectedValue(Object.assign(new Error('[NOT_FOUND] Message does not exist'), { code: 'NOT_FOUND' }));
      first.deps.projection.mockResolvedValue({ ...EMPTY_INPUT_PROJECTION, ...projection(), sessionId: 'session-a' });
      first.deps.enqueue.mockRejectedValue(new Error('reply lost'));
      let pushed = false;
      const sending = createDurableOutboxDelivery({ ...first.deps, observedHistory: () => pushed, cacheHistory: async () => false });
      await sending.run();
      expect(first.store.getSnapshot()[0]).toMatchObject({ historyConfirmation: 'unconfirmed', retrySafe: false });
      pushed = true;
      sending.wake();
      await sending.run();
      expect(first.store.getSnapshot()[0]).toMatchObject({ state: 'host-owned', historyConfirmed: true, retrySafe: false });
      expect(first.store.getSnapshot()[0]?.historyAnchor).toBeUndefined();

      const cold = await setup(first.storage);
      cold.deps.history.mockResolvedValue(anchor);
      await createDurableOutboxDelivery({ ...cold.deps, observedHistory: () => false, cacheHistory }).run();
      expect(cold.store.getSnapshot()).toEqual([]);
      expect(cold.deps.history).toHaveBeenCalledOnce();
      expect(cold.deps.enqueue).not.toHaveBeenCalled();
      expect(cold.deps.projection).not.toHaveBeenCalled();
      expect(cold.deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cleanupOutcome: 'accepted' }), false);
    });

    describe('after an old host confirms without an anchor', () => {
      const confirmedByOldHost = async () => {
        const context = await setup();
        await context.store.add({ ...message(), state: 'confirming', enqueueStarted: true, sendAtMs: 1,
          prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
        await context.store.add({ ...message('id-2'), createdAt: 2 });
        context.deps.projection.mockImplementation(async () => ({ ...EMPTY_INPUT_PROJECTION, sessionId: 'session-a' }));
        const history = vi.fn(async (_record: DurableOutboxRecord): Promise<boolean | DurableHistoryAnchor> => {
          throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'channel unavailable');
        });
        const reads = () => history.mock.calls.filter(([r]) => r.item.clientId === 'id-1').length;
        const first = () => context.store.getSnapshot().find(r => r.item.clientId === 'id-1');
        const sent = () => context.deps.enqueue.mock.calls.map(([r]) => r.item.clientId);
        return { ...context, history, reads, first, sent };
      };

      it('skips repeat reads on the same connection and reads again on a new one', async () => {
        const { deps, history, reads, first, sent } = await confirmedByOldHost();
        let epoch = 1;
        const legacyHistory = vi.fn(async () => true);
        const runner = createDurableOutboxDelivery({ ...deps, history, legacyHistory, cacheHistory, connectionEpoch: () => epoch });
        await runner.run();
        expect(first()).toMatchObject({ state: 'host-owned', historyConfirmed: true });
        expect(first()?.historyAnchor).toBeUndefined();
        for (const deviceId of [undefined, 'mac-b', undefined]) {
          runner.wake(deviceId);
          await runner.run();
        }
        expect(reads()).toBe(1);
        expect(legacyHistory).toHaveBeenCalledOnce();
        expect(sent()).toEqual(['id-2']);
        epoch++;
        history.mockResolvedValue(anchor);
        runner.wake();
        await runner.run();
        await vi.waitFor(() => expect(first()).toBeUndefined());
        expect(reads()).toBe(2);
        expect(sent()).toEqual(['id-2']);
      });

      it('reads once per target wake on the same connection and settles after the host upgrades', async () => {
        const { deps, history, reads, first, sent } = await confirmedByOldHost();
        const legacyHistory = vi.fn(async () => true);
        const runner = createDurableOutboxDelivery({ ...deps, history, legacyHistory, cacheHistory, connectionEpoch: () => 1 });
        const wake = async (deviceId?: string) => {
          runner.wake(deviceId);
          await runner.run();
        };
        await runner.run();
        for (const deviceId of [undefined, 'mac-b', undefined]) await wake(deviceId);
        expect(reads()).toBe(1);
        await wake('mac-a');
        expect(reads()).toBe(2);
        for (const deviceId of [undefined, 'mac-b', undefined]) await wake(deviceId);
        expect(reads()).toBe(2);
        expect(first()).toMatchObject({ state: 'host-owned', historyConfirmed: true });
        history.mockResolvedValue(anchor);
        await wake();
        expect(reads()).toBe(2);
        await wake('mac-a');
        await vi.waitFor(() => expect(first()).toBeUndefined());
        expect(reads()).toBe(3);
        expect(legacyHistory).toHaveBeenCalledOnce();
        expect(sent()).toEqual(['id-2']);
      });

      it.each(['confirmation', 'recheck'] as const)('keeps a target wake that arrives during the old host %s', async (moment) => {
        const { deps, history, reads, first, sent } = await confirmedByOldHost();
        let wakeDuring = moment === 'confirmation';
        const denied = async (r: DurableOutboxRecord): Promise<boolean> => {
          if (wakeDuring && r.item.clientId === 'id-1') {
            wakeDuring = false;
            runner.wake('mac-a');
          }
          throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'channel unavailable');
        };
        history.mockImplementation(denied);
        const runner = createDurableOutboxDelivery({ ...deps, history, legacyHistory: async () => true, cacheHistory,
          connectionEpoch: () => 1 });
        await runner.run();
        if (moment === 'recheck') {
          wakeDuring = true;
          runner.wake('mac-a');
          await runner.run();
        }
        const before = reads();
        expect(first()).toMatchObject({ historyConfirmed: true });
        history.mockResolvedValue(anchor);
        runner.wake();
        await runner.run();
        await vi.waitFor(() => expect(first()).toBeUndefined());
        expect(reads()).toBe(before + 1);
        expect(sent()).not.toContain('id-1');
      });

      it('still recovers when the connection changes during the old host read', async () => {
        const { deps, history, reads, first, sent } = await confirmedByOldHost();
        let epoch = 1;
        const legacyHistory = async () => { epoch++; return true; };
        const runner = createDurableOutboxDelivery({ ...deps, history, legacyHistory, cacheHistory, connectionEpoch: () => epoch });
        await runner.run();
        expect(first()).toMatchObject({ historyConfirmed: true });
        history.mockResolvedValue(anchor);
        runner.wake();
        await runner.run();
        await vi.waitFor(() => expect(first()).toBeUndefined());
        expect(reads()).toBe(2);
        expect(sent()).not.toContain('id-1');
      });

      it('still recovers after the app restarts', async () => {
        const { storage, deps, history, first } = await confirmedByOldHost();
        await createDurableOutboxDelivery({ ...deps, history, legacyHistory: async () => true, cacheHistory,
          connectionEpoch: () => 1 }).run();
        expect(first()).toMatchObject({ historyConfirmed: true });
        const cold = await setup(storage);
        cold.deps.history.mockResolvedValue(anchor);
        await createDurableOutboxDelivery({ ...cold.deps, cacheHistory, connectionEpoch: () => 1 }).run();
        expect(cold.store.getSnapshot().some(r => r.item.clientId === 'id-1')).toBe(false);
        expect(cold.deps.enqueue.mock.calls.map(([r]) => r.item.clientId)).not.toContain('id-1');
      });
    });

    it('settles a confirmed non-durable send deleted on a peer that denies the history channel', async () => {
      const { store, deps } = await setup();
      await store.add({ ...stuck(), state: 'confirming', cancelRequested: true });
      deps.projection.mockResolvedValue({ ...EMPTY_INPUT_PROJECTION, sessionId: 'session-a' });
      deps.history.mockRejectedValue(new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'channel unavailable'));
      const legacyHistory = vi.fn(async () => anchor);
      const cacheWithAnchor = vi.fn(async (record, passed) =>
        (passed ?? record.historyAnchor)?.rowid === anchor.rowid);
      await createDurableOutboxDelivery({ ...deps, legacyHistory, cacheHistory: cacheWithAnchor }).run();
      expect(legacyHistory).toHaveBeenCalledOnce();
      expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        item: expect.objectContaining({ clientId: 'id-1' }), cleanupOutcome: 'accepted',
      }), false);
      expect(store.getSnapshot()).toEqual([]);
      expect(deps.cancel).not.toHaveBeenCalled();
      expect(deps.enqueue).not.toHaveBeenCalled();
    });

    it('persists the anchor while the history window lags and settles without another read', async () => {
      const { store, deps } = await setup();
      await store.add(stuck());
      deps.history.mockResolvedValue(anchor);
      let ready = false;
      const runner = createDurableOutboxDelivery({ ...deps, cacheHistory: async (r, a) => ready && cacheHistory(r, a) });
      await runner.run();
      expect(store.getSnapshot()[0]).toMatchObject({ state: 'host-owned', historyConfirmed: true, historyAnchor: anchor });
      ready = true;
      runner.wake();
      await runner.run();
      expect(store.getSnapshot()).toEqual([]);
      expect(deps.history).toHaveBeenCalledOnce();
      expect(deps.enqueue).not.toHaveBeenCalled();
    });

    it.each([
      ['a host row without rowid', async (): Promise<boolean> => true],
      ['no matching row', async (): Promise<boolean> => false],
      ['a missing row', async () => { throw Object.assign(new Error('[NOT_FOUND] Message does not exist'), { code: 'NOT_FOUND' }); }],
      ['an old host', async () => { throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'channel unavailable'); }],
      ['a timeout', async () => { throw new DeviceLinkError('INVOKE_TIMEOUT', 'timeout'); }],
    ] as const)('keeps the record and later sends moving after %s, reading once per wake', async (_name, respond) => {
      const { store, deps } = await setup();
      const clock = vi.spyOn(Date, 'now');
      try {
        let now = 1_000_000;
        clock.mockImplementation(() => now);
        await store.add(stuck());
        const before = store.getSnapshot()[0];
        await store.add({ ...message('id-2'), createdAt: 2 });
        const history = vi.fn((_record: DurableOutboxRecord): Promise<boolean | DurableHistoryAnchor> => respond());
        const runner = createDurableOutboxDelivery({ ...deps, history, cacheHistory: async () => false });
        for (let pass = 0; pass < 4; pass++) {
          await runner.run();
          now += 60_000;
        }
        const reads = () => history.mock.calls.filter(([r]) => r.item.clientId === 'id-1').length;
        expect(reads()).toBe(1);
        expect(store.getSnapshot().find(r => r.item.clientId === 'id-1')).toBe(before);
        expect(deps.enqueue.mock.calls.map(([r]) => r.item.clientId)).toEqual(['id-2']);
        runner.wake('another-device');
        await runner.run();
        expect(reads()).toBe(1);
        runner.wake('mac-a');
        await runner.run();
        await vi.waitFor(() => expect(reads()).toBe(2));
        expect(deps.cleanup).not.toHaveBeenCalledWith(expect.objectContaining({ item: before.item }), expect.anything());
      } finally {
        clock.mockRestore();
      }
    });

    it('stops anchor reads for one device after a timeout until that device wakes', async () => {
      const { store, deps } = await setup();
      const clock = vi.spyOn(Date, 'now');
      try {
        let now = 1_000_000;
        clock.mockImplementation(() => now);
        for (const clientId of ['id-1', 'id-2', 'id-3']) await store.add(stuck(clientId));
        await store.add({ ...stuck('id-4'), deviceId: 'mac-b' });
        let timingOut = true;
        const history = vi.fn(async (r: DurableOutboxRecord): Promise<DurableHistoryAnchor> => {
          if (timingOut && r.deviceId === 'mac-a') throw new DeviceLinkError('INVOKE_TIMEOUT', 'timeout');
          return anchor;
        });
        const runner = createDurableOutboxDelivery({ ...deps, history, cacheHistory });
        const settle = async () => {
          for (let pass = 0; pass < 6; pass++) {
            await runner.run();
            await new Promise(resolve => setTimeout(resolve, 0));
            now += 60_000;
          }
        };
        const reads = (deviceId: string) => history.mock.calls.filter(([r]) => r.historyConfirmed && r.deviceId === deviceId).length;
        await settle();
        expect(reads('mac-a')).toBe(1);
        expect(reads('mac-b')).toBe(1);
        expect(store.getSnapshot().map(r => r.item.clientId)).toEqual(['id-1', 'id-2', 'id-3']);
        await store.add({ ...message('id-5', 'session-b'), createdAt: 2 });
        await settle();
        expect(deps.enqueue.mock.calls.map(([r]) => r.item.clientId)).toEqual(['id-5']);
        runner.wake('mac-b');
        await settle();
        expect(reads('mac-a')).toBe(1);
        runner.wake('mac-a');
        await settle();
        expect(reads('mac-a')).toBe(2);
        timingOut = false;
        runner.wake();
        await settle();
        expect(store.getSnapshot().filter(r => r.historyConfirmed && !r.retrySafe)).toEqual([]);
      } finally {
        clock.mockRestore();
      }
    });

    it('does not let a timeout from before a wake stop the reads that follow it', async () => {
      const { store, deps } = await setup();
      await store.add(stuck());
      await store.add(stuck('id-2'));
      let expire!: () => void;
      const history = vi.fn(async (): Promise<DurableHistoryAnchor> => anchor)
        .mockImplementationOnce(() => new Promise((_resolve, reject) => {
          expire = () => reject(new DeviceLinkError('INVOKE_TIMEOUT', 'timeout'));
        }));
      const runner = createDurableOutboxDelivery({ ...deps, history, cacheHistory });
      const first = runner.run();
      await vi.waitFor(() => expect(history).toHaveBeenCalledOnce());
      runner.wake('mac-a');
      expire();
      await first;
      await runner.run();
      await vi.waitFor(() => expect(store.getSnapshot()).toEqual([]));
    });

    it('starts waiting messages before anchor reads without adding a delivery slot', async () => {
      const { store, deps } = await setup();
      await store.add(stuck());
      await store.add(stuck('id-2'));
      await store.add({ ...message('id-3', 'session-b'), createdAt: 2 });
      await store.add({ ...message('id-4', 'session-c'), createdAt: 3 });
      const reply = deferred<DeliveryProjection>();
      deps.enqueue.mockImplementation(() => reply.promise);
      deps.history.mockResolvedValue(anchor);
      const run = createDurableOutboxDelivery({ ...deps, cacheHistory }).run();
      await vi.waitFor(() => expect(deps.enqueue.mock.calls.map(([r]) => r.item.clientId)).toEqual(['id-3', 'id-4']));
      expect(deps.history).not.toHaveBeenCalled();
      reply.resolve(projection());
      await run;
      await vi.waitFor(() => expect(store.getSnapshot().some(r => r.historyConfirmed && !r.retrySafe)).toBe(false));
      expect(deps.enqueue).toHaveBeenCalledTimes(2);
    });

    it('does not let accepted messages awaiting history starve anchor reads', async () => {
      const { store, deps } = await setup();
      await store.add(stuck());
      for (const clientId of ['id-2', 'id-3']) await store.add({ ...stuck(clientId), historyConfirmed: undefined, retrySafe: true });
      const clock = vi.spyOn(Date, 'now');
      try {
        let now = 1_000_000;
        clock.mockImplementation(() => now);
        deps.projection.mockImplementation(async r => projection(r.item.clientId, 'accepted'));
        const order: string[] = [];
        const history = vi.fn(async (r: DurableOutboxRecord): Promise<boolean> => {
          order.push(r.item.clientId);
          now += 15_000;
          if (order.length === 4) runner.stop();
          return false;
        });
        const runner = createDurableOutboxDelivery({ ...deps, history, cacheHistory: async () => false });
        await runner.run();
        await vi.waitFor(() => expect(order).toHaveLength(4));
        expect(order).toContain('id-1');
      } finally {
        clock.mockRestore();
      }
    });

    it('sends the next message while the anchor read is still pending', async () => {
      const { store, deps } = await setup();
      await store.add(stuck());
      await store.add({ ...message('id-2'), createdAt: 2 });
      const reading = deferred<DurableHistoryAnchor>();
      deps.history.mockImplementation(() => reading.promise);
      const run = createDurableOutboxDelivery({ ...deps, cacheHistory }).run();
      await vi.waitFor(() => expect(deps.enqueue).toHaveBeenCalledOnce());
      expect(deps.history).toHaveBeenCalledOnce();
      expect(store.getSnapshot().some(r => r.item.clientId === 'id-1')).toBe(true);
      reading.resolve(anchor);
      await run;
      expect(store.getSnapshot().some(r => r.item.clientId === 'id-1')).toBe(false);
      expect(deps.enqueue.mock.calls.map(([r]) => r.item.clientId)).toEqual(['id-2']);
    });

    it.each(['account', 'connection', 'availability', 'retained'] as const)('ignores a late anchor after the %s changes', async (kind) => {
      const { store, deps, deactivate } = await setup();
      await store.add(stuck());
      const before = store.getSnapshot()[0];
      let epoch = 1;
      let available = true;
      let retained = false;
      deps.history.mockImplementationOnce(async () => {
        if (kind === 'account') deactivate();
        else if (kind === 'connection') epoch++;
        else if (kind === 'availability') available = false;
        else retained = true;
        return anchor;
      });
      const runner = createDurableOutboxDelivery({ ...deps, cacheHistory, connectionEpoch: () => epoch,
        canRun: () => available, retainedInView: () => retained });
      await runner.run();
      expect(deps.history).toHaveBeenCalledOnce();
      expect(store.getSnapshot()).toEqual([before]);
      expect(deps.cleanup).not.toHaveBeenCalled();
      if (kind === 'account') return;
      available = true;
      retained = false;
      deps.history.mockResolvedValue(anchor);
      runner.wake('mac-a');
      await runner.run();
      expect(store.getSnapshot()).toEqual([]);
      expect(deps.enqueue).not.toHaveBeenCalled();
    });

    it('waits while the row is visible and uses an observed anchor without a remote read', async () => {
      const { store, deps } = await setup();
      await store.add(stuck());
      let observed: boolean | DurableHistoryAnchor = true;
      const runner = createDurableOutboxDelivery({ ...deps, cacheHistory, observedHistory: () => observed });
      await runner.run();
      expect(store.getSnapshot()).toHaveLength(1);
      observed = anchor;
      runner.wake();
      await runner.run();
      expect(store.getSnapshot()).toEqual([]);
      expect(deps.history).not.toHaveBeenCalled();
      expect(deps.enqueue).not.toHaveBeenCalled();
    });

    it('does not read history for an input the host still retains', async () => {
      const { store, deps } = await setup();
      await store.add(stuck());
      await createDurableOutboxDelivery({ ...deps, cacheHistory, retainedInView: () => true }).run();
      expect(deps.history).not.toHaveBeenCalled();
      expect(store.getSnapshot()).toHaveLength(1);
    });

    it('settles only the matching record when two sessions reuse a client ID', async () => {
      const { store, deps } = await setup();
      await store.add(stuck());
      await store.add({ ...stuck(), item: { ...stuck().item, sessionId: 'session-b' } });
      const history = vi.fn(async (r: DurableOutboxRecord) => r.item.sessionId === 'session-a' ? anchor : false);
      const runner = createDurableOutboxDelivery({ ...deps, history, cacheHistory });
      await runner.run();
      await vi.waitFor(() => expect(history).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(store.getSnapshot().map(r => r.item.sessionId)).toEqual(['session-b']));
      expect(deps.enqueue).not.toHaveBeenCalled();
    });

    describe('anchor read diagnostics', () => {
      const event = 'history anchor read failed';
      const secret = 'https://relay.example.test/private?token=synthetic user@example.test session-a id-1 mac-a alice';
      const failed = (code: string) => [event, { phase: 'history-anchor', code }];

      it.each([
        ['an IPC error', Object.assign(new Error(secret), { code: 'IPC_ERROR' }), 'SYNC_IPC_ERROR'],
        ['an IPC error with an inner code', new Error(`[IPC_ERROR] [BACKPRESSURE] ${secret}`), 'SYNC_BACKPRESSURE'],
        ['an unwrapped IPC error', new Error(secret), 'UNKNOWN'],
        ['an undecodable response', new TypeError(`cannot decode ${secret}`), 'UNKNOWN'],
        ['an unlisted code', Object.assign(new Error(secret), { code: secret }), 'UNKNOWN'],
        ['an unlisted prefix', new Error(`[ALICE_MAC_A] ${secret}`), 'UNKNOWN'],
        ['a listed code with private text appended', Object.assign(new Error(secret), { code: `IPC_ERROR ${secret}` }), 'UNKNOWN'],
        ['an array code', Object.assign(new Error(secret), { code: ['IPC_ERROR', secret] }), 'UNKNOWN'],
        ['a single-item array code', Object.assign(new Error(secret), { code: ['IPC_ERROR'] }), 'UNKNOWN'],
        ['an array message', { code: 'IPC_ERROR', message: [secret] }, 'SYNC_IPC_ERROR'],
        ['a thrown array', [secret], 'UNKNOWN'],
        ['an inherited property name', { code: 'constructor', message: secret }, 'UNKNOWN'],
        ['a timeout', new DeviceLinkError('INVOKE_TIMEOUT', secret), 'SYNC_INVOKE_TIMEOUT'],
        ['a thrown string', secret, 'UNKNOWN'],
        ['a thrown undefined', undefined, 'UNKNOWN'],
      ])('records only a phase and a listed code after %s', async (_name, error, code) => {
        const { store, deps } = await setup();
        await store.add(stuck());
        const before = store.getSnapshot()[0];
        await store.add({ ...message('id-2'), createdAt: 2 });
        const history = vi.fn(async (r: DurableOutboxRecord): Promise<boolean> => {
          if (r.item.clientId === 'id-1') throw error;
          return false;
        });
        const trace = vi.fn();
        const runner = createDurableOutboxDelivery({ ...deps, history, trace, cacheHistory: async () => false });
        await runner.run();
        await vi.waitFor(() => expect(deps.enqueue).toHaveBeenCalledOnce());
        await runner.run();
        await vi.waitFor(() => expect(trace.mock.calls.filter(([name]) => name === event)).toEqual([failed(code)]));
        expect(trace.mock.calls.filter(([name]) => name === 'send attempt failed')).toEqual([]);
        expect(history.mock.calls.filter(([r]) => r.item.clientId === 'id-1')).toHaveLength(1);
        expect(store.getSnapshot().find(r => r.item.clientId === 'id-1')).toBe(before);
      });

      it.each([
        ['no matching row', async (): Promise<boolean> => false],
        ['a row without rowid', async (): Promise<boolean> => true],
        ['a missing row', async () => { throw Object.assign(new Error('[NOT_FOUND] Message does not exist'), { code: 'NOT_FOUND' }); }],
        ['a missing row without a code', async () => { throw new Error('[NOT_FOUND] Message does not exist'); }],
      ] as const)('stays quiet after %s', async (_name, respond) => {
        const { store, deps } = await setup();
        await store.add(stuck());
        deps.history.mockImplementation(respond);
        const trace = vi.fn();
        await createDurableOutboxDelivery({ ...deps, trace, cacheHistory }).run();
        expect(deps.history).toHaveBeenCalledOnce();
        expect(trace).not.toHaveBeenCalled();
      });

      it('limits repeats of one code across wakes without changing how often history is read', async () => {
        const { store, deps } = await setup();
        await store.add(stuck());
        const clock = vi.spyOn(Date, 'now');
        try {
          let now = 1_000_000;
          clock.mockImplementation(() => now);
          const trace = vi.fn();
          const runner = createDurableOutboxDelivery({ ...deps, trace, cacheHistory });
          const attempt = async (error: unknown) => {
            deps.history.mockRejectedValueOnce(error);
            runner.wake('mac-a');
            await runner.run();
          };
          const ipc = Object.assign(new Error(secret), { code: 'IPC_ERROR' });
          await attempt(ipc);
          now += 30_000;
          await attempt(ipc);
          expect(trace.mock.calls).toEqual([failed('SYNC_IPC_ERROR')]);
          await attempt(new TypeError(secret));
          now += 29_999;
          await attempt(ipc);
          expect(trace.mock.calls).toEqual([failed('SYNC_IPC_ERROR'), failed('UNKNOWN')]);
          now += 1;
          await attempt(ipc);
          expect(trace.mock.calls).toEqual([failed('SYNC_IPC_ERROR'), failed('UNKNOWN'), failed('SYNC_IPC_ERROR')]);
          now -= 600_000;
          await attempt(ipc);
          expect(trace).toHaveBeenCalledTimes(4);
          expect(deps.history).toHaveBeenCalledTimes(6);
          expect(deps.enqueue).not.toHaveBeenCalled();
        } finally {
          clock.mockRestore();
        }
      });

      it.each(['account', 'stop'] as const)('ignores a late failure after the %s changes', async (kind) => {
        const { store, deps, deactivate } = await setup();
        await store.add(stuck());
        const before = store.getSnapshot();
        let fail!: () => void;
        deps.history.mockImplementationOnce(() => new Promise((_resolve, reject) => {
          fail = () => reject(new Error(secret));
        }));
        const oldTrace = vi.fn();
        const old = createDurableOutboxDelivery({ ...deps, trace: oldTrace, cacheHistory });
        const running = old.run();
        await vi.waitFor(() => expect(deps.history).toHaveBeenCalledOnce());
        if (kind === 'account') deactivate();
        else old.stop();
        fail();
        await running;
        expect(oldTrace).not.toHaveBeenCalled();
        expect(store.getSnapshot()).toEqual(before);

        const next = await setup();
        await next.store.add(stuck());
        next.deps.history.mockRejectedValue(new Error(secret));
        const nextTrace = vi.fn();
        await createDurableOutboxDelivery({ ...next.deps, trace: nextTrace, cacheHistory }).run();
        expect(nextTrace.mock.calls).toEqual([failed('UNKNOWN')]);
      });

      it.each([false, true])('settles on the next wake after a failure when the trace sink throws: %s', async (throws) => {
        const { store, deps } = await setup();
        await store.add(stuck());
        deps.history.mockRejectedValueOnce(new Error(secret)).mockResolvedValueOnce(anchor);
        const trace = vi.fn(() => {
          if (throws) throw new Error('sink failed');
        });
        const runner = createDurableOutboxDelivery({ ...deps, trace, cacheHistory });
        await runner.run();
        expect(store.getSnapshot()).toHaveLength(1);
        runner.wake('mac-a');
        await runner.run();
        expect(store.getSnapshot()).toEqual([]);
        expect(trace.mock.calls).toEqual([failed('UNKNOWN')]);
        expect(deps.history).toHaveBeenCalledTimes(2);
        expect(deps.enqueue).not.toHaveBeenCalled();
      });
    });
  });
  it('does not release a send if its owner changes while history is being cached', async () => {
    const { store, deps, deactivate } = await setup();
    await store.add({ ...message(), state: 'host-owned', retrySafe: true });
    deps.history.mockResolvedValue(true);
    await createDurableOutboxDelivery({ ...deps, cacheHistory: async () => { deactivate(); return true; } }).run();
    expect(store.getSnapshot()[0]?.cleanupOutcome).toBeUndefined();
    expect(deps.cleanup).not.toHaveBeenCalled();
  });
  it('reconciles a lost reply in the original background window without resending', async () => {
    vi.useFakeTimers();
    try {
      const { store, deps, storage } = await setup();
      const record = message();
      await store.add(record);
      const end = beginOutboxBackgroundSend(record, () => () => {}, async () => ({ budgetMs: 8_000, end() {} }));
      try {
        const runner = createDurableOutboxDelivery({
          ...deps, canRun: hasOutboxBackgroundSend, accepted: async () => end(),
        });
        deps.enqueue.mockRejectedValueOnce(new Error('response lost'));
        await runner.run();
        const uncertain = store.getSnapshot()[0]!;
        expect(uncertain.state).toBe('confirming');
        expect.soft(isPendingPlainText(uncertain)).toBe(true);

        deps.projection.mockResolvedValue(projection(record.item.clientId, 'accepted'));
        deps.history.mockRejectedValue(new Error('background connection stopped'));
        await vi.advanceTimersByTimeAsync(2_000);
        await runner.run();
        expect(store.getSnapshot()[0]?.state).toBe('host-owned');
        expect(deps.history).not.toHaveBeenCalled();
        expect(deps.enqueue).toHaveBeenCalledTimes(1);
        runner.stop();
        const reopened = await setup(storage);
        reopened.deps.history.mockResolvedValue(true);
        await reopened.runner.run();
        expect(reopened.deps.enqueue).not.toHaveBeenCalled();
        expect(reopened.store.getSnapshot()).toEqual([]);
      } finally {
        end();
      }
    } finally {
      vi.useRealTimers();
    }
  });
  it("restarts after a lost receipt, finds durable host ownership, and never enqueues twice", async () => {
    const first = await setup();
    await first.store.add(message());
    first.deps.enqueue.mockRejectedValue(new Error("response lost"));
    await first.runner.run();
    expect(first.store.getSnapshot()[0]?.state).toBe("confirming");
    const second = await setup(first.storage);
    second.deps.projection.mockResolvedValue(projection("id-1", "pending"));
    await second.runner.run();
    expect(second.deps.enqueue).not.toHaveBeenCalled();
    expect(second.store.getSnapshot()[0]?.state).toBe("host-owned");
  });
  it("retries an uncertain new-host write with exactly the persisted payload and clientId", async () => {
    const first = await setup();
    await first.store.add(message());
    first.deps.enqueue.mockRejectedValue(new Error("response lost"));
    await first.runner.run();
    const sent = first.deps.enqueue.mock.calls[0]?.[0];
    const second = await setup(first.storage);
    await second.runner.run();
    const retried = second.deps.enqueue.mock.calls[0]?.[0];
    expect(retried?.prepared).toEqual(sent?.prepared);
    expect(retried?.sendAtMs).toBe(sent?.sendAtMs);
    expect(second.deps.prepare).not.toHaveBeenCalled();
  });
  it.each(['offline', 'unknown', 'written', 'cleared', 'cancelled'] as const)(
    'only requeues a provably unsent first message after the relay disappears (%s)', async mode => {
      const first = await setup();
      const legacy = { pendingQueue: [], clearBoundaryMs: null } as unknown as DeliveryProjection;
      first.deps.projection.mockResolvedValue(legacy);
      await first.store.add({ ...message(), clearBoundaryMs: null });
      const error = new DeviceLinkError('NOT_CONNECTED', 'offline');
      if (mode !== 'unknown') error.inFlight = mode === 'written';
      first.deps.enqueue.mockRejectedValueOnce(error);
      await first.runner.run();
      const record = first.store.getSnapshot()[0]!;
      const unsent = mode !== 'unknown' && mode !== 'written';
      expect(record).toMatchObject({ state: unsent ? 'queued' : 'confirming', enqueueStarted: !unsent });
      expect(first.deps.enqueue).toHaveBeenCalledOnce();
      if (mode === 'cancelled') await first.store.update(record, { cancelRequested: true });
      const second = await setup(first.storage);
      second.deps.projection.mockResolvedValue(mode === 'cleared' ? { ...legacy, clearBoundaryMs: 50 } : legacy);
      await second.runner.run();
      expect(second.deps.prepare).not.toHaveBeenCalled();
      expect(second.deps.enqueue).toHaveBeenCalledTimes(mode === 'offline' ? 1 : 0);
      if (mode === 'offline') {
        expect(second.deps.enqueue.mock.calls[0]![0].prepared).toEqual(record.prepared);
        expect(second.deps.enqueue.mock.calls[0]![0].sendAtMs).toBe(record.sendAtMs);
      }
    },
  );

  it("holds uncertain writes on legacy hosts, including after restart", async () => {
    const first = await setup();
    await first.store.add(message());
    first.deps.projection.mockResolvedValue({
      pendingQueue: [],
    } as unknown as DeliveryProjection);
    first.deps.enqueue.mockRejectedValue(new Error("response lost"));
    await first.runner.run();
    const second = await setup(first.storage);
    second.deps.projection.mockResolvedValue({
      pendingQueue: [],
    } as unknown as DeliveryProjection);
    await second.runner.run();
    expect(second.deps.enqueue).not.toHaveBeenCalled();
    expect(second.store.getSnapshot()[0]).toMatchObject({ state: 'failed', historyConfirmation: 'unconfirmed' });
  });
  it("does not replay a message after the desktop clear boundary changes", async () => {
    const { store, runner, deps } = await setup();
    await store.add({ ...message(), clearBoundaryMs: null });
    deps.projection.mockResolvedValue({
      ...projection(),
      clearBoundaryMs: 123,
    });
    await runner.run();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(store.getSnapshot()[0]?.error).toBe("task cleared");
  });
  it("seals a cancellation before discarding an uncertain message", async () => {
    const { store, runner, deps } = await setup();
    await store.add({
      ...message(),
      state: "confirming",
      prepared: { clientId: "id-1" } as QueuedRemoteMessage,
      cancelRequested: true,
    });
    const gate = deferred<void>();
    deps.cancel.mockImplementation(async () => {
      await gate.promise;
      return true;
    });
    const running = runner.run();
    await vi.waitFor(() => expect(deps.cancel).toHaveBeenCalledOnce());
    expect(store.getSnapshot()).toHaveLength(1);
    expect(deps.cleanup).not.toHaveBeenCalled();
    const cancelledRecord = store.getSnapshot()[0]!;
    gate.resolve();
    await running;
    expect(store.getSnapshot()).toHaveLength(0);
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cleanup).toHaveBeenCalledWith(expect.objectContaining({ ...cancelledRecord, state: 'host-owned', cleanupOutcome: 'cancelled' }), true);
  });
  it("keeps FIFO within a task while other computers can continue", async () => {
    const { store, runner, deps } = await setup();
    await store.add({ ...message("first"), state: "failed" });
    await store.add({ ...message("second"), createdAt: 2 });
    await store.add({
      ...message("other", "session-b"),
      deviceId: "mac-b",
      createdAt: 3,
    });
    await runner.run();
    expect(deps.enqueue.mock.calls.map(([r]) => r.item.clientId)).toEqual([
      "other",
    ]);
  });
  it("reconciles a sent record blocked behind an unsettled head without resending", async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: "2026-12-01T00:00:00.000Z", rowid: 41 };
    const head = { ...message("id-1"), state: "failed" as const, historyConfirmation: "unconfirmed" as const,
      prepared: { clientId: "id-1" } as QueuedRemoteMessage, enqueueStarted: true };
    const blocked = { ...message("id-2"), createdAt: 2, state: "confirming" as const, enqueueStarted: true,
      sendAtMs: 2, prepared: { clientId: "id-2" } as QueuedRemoteMessage };
    await store.add(head);
    await store.add(blocked);
    deps.history.mockResolvedValue(anchor);
    const runner = createDurableOutboxDelivery({
      ...deps,
      cacheHistory: async (r, passed) => (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
    });
    await runner.run();
    expect(deps.history).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ item: blocked.item }));
    expect(deps.projection).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(store.getSnapshot().map(r => r.item.clientId)).toEqual(["id-1"]);
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: blocked.item, state: "host-owned", cleanupOutcome: "accepted",
    }), false);
  });
  it("cancels a blocked record behind an unsettled head without resending", async () => {
    const { store, deps } = await setup();
    await store.add({ ...message("id-1"), state: "failed", historyConfirmation: "unconfirmed",
      prepared: { clientId: "id-1" } as QueuedRemoteMessage, enqueueStarted: true });
    const blocked = { ...message("id-2"), createdAt: 2, state: "confirming" as const, enqueueStarted: true,
      sendAtMs: 2, prepared: { clientId: "id-2" } as QueuedRemoteMessage, cancelRequested: true };
    await store.add(blocked);
    await createDurableOutboxDelivery(deps).run();
    expect(deps.cancel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ item: blocked.item }));
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(store.getSnapshot().map(r => r.item.clientId)).toEqual(["id-1"]);
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: blocked.item, state: "host-owned", cleanupOutcome: "cancelled",
    }), true);
  });
  it("probes a blocked sent record once per wake and settles after the host answers", async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: "2026-12-01T00:00:00.000Z", rowid: 42 };
    await store.add({ ...message("id-1"), state: "failed", historyConfirmation: "unconfirmed",
      prepared: { clientId: "id-1" } as QueuedRemoteMessage, enqueueStarted: true });
    await store.add({ ...message("id-2"), createdAt: 2, state: "confirming", enqueueStarted: true,
      sendAtMs: 2, prepared: { clientId: "id-2" } as QueuedRemoteMessage });
    deps.history.mockResolvedValueOnce(false).mockResolvedValue(anchor);
    const runner = createDurableOutboxDelivery({
      ...deps,
      cacheHistory: async (r, passed) => (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
    });
    const reads = () => deps.history.mock.calls.length;
    await runner.run();
    await runner.run();
    expect(reads()).toBe(1);
    expect(store.getSnapshot().map(r => r.item.clientId)).toEqual(["id-1", "id-2"]);
    runner.wake("mac-a");
    await runner.run();
    expect(reads()).toBe(2);
    expect(store.getSnapshot().map(r => r.item.clientId)).toEqual(["id-1"]);
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
  it("confirms a sent record from host history when the queue projection times out", async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: "2026-12-01T00:00:00.000Z", rowid: 43 };
    await store.add({ ...message(), state: "confirming", enqueueStarted: true, sendAtMs: 1,
      prepared: { clientId: "id-1" } as QueuedRemoteMessage });
    deps.projection.mockRejectedValue(new DeviceLinkError("INVOKE_TIMEOUT", "timed out"));
    deps.history.mockResolvedValue(anchor);
    const runner = createDurableOutboxDelivery({
      ...deps,
      cacheHistory: async (r, passed) => (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
    });
    await runner.run();
    expect(deps.history).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ item: message().item }));
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: message().item, state: "host-owned", cleanupOutcome: "accepted",
    }), false);
  });
  it("hands off a timed-out sent record when history caching lags", async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: "2026-12-01T00:00:00.000Z", rowid: 44 };
    await store.add({ ...message(), state: "sending", enqueueStarted: true, sendAtMs: 1,
      prepared: { clientId: "id-1" } as QueuedRemoteMessage });
    deps.projection.mockRejectedValue(new DeviceLinkError("INVOKE_TIMEOUT", "timed out"));
    deps.history.mockResolvedValue(anchor);
    const delivery = createDurableOutboxDelivery({ ...deps, cacheHistory: async () => false });
    await delivery.run();
    expect(store.getSnapshot()[0]).toMatchObject({
      state: "host-owned", historyConfirmed: true, historyAnchor: anchor,
    });
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cleanup).not.toHaveBeenCalled();
    delivery.stop();
    const settled = createDurableOutboxDelivery({
      ...deps,
      cacheHistory: async (r, passed) => (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
    });
    await settled.run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledOnce();
  });
  it("settles a blocked sent record through legacy history when the host denies the exact history channel", async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: "2026-12-01T00:00:00.000Z", rowid: 45 };
    await store.add({ ...message("id-1"), state: "failed", historyConfirmation: "unconfirmed",
      prepared: { clientId: "id-1" } as QueuedRemoteMessage, enqueueStarted: true });
    await store.add({ ...message("id-2"), createdAt: 2, state: "confirming", enqueueStarted: true,
      sendAtMs: 2, prepared: { clientId: "id-2" } as QueuedRemoteMessage });
    deps.history.mockRejectedValue(new DeviceLinkError("CHANNEL_NOT_ALLOWED", "channel unavailable"));
    const legacyHistory = vi.fn(async () => anchor);
    const runner = createDurableOutboxDelivery({
      ...deps,
      legacyHistory,
      cacheHistory: async (r, passed) => (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
    });
    await runner.run();
    expect(legacyHistory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: message("id-2").item,
    }));
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(store.getSnapshot().map(r => r.item.clientId)).toEqual(["id-1"]);
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: message("id-2").item, state: "host-owned", cleanupOutcome: "accepted",
    }), false);
  });
  it("confirms a timed-out sent record through legacy history when the host denies the exact history channel", async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: "2026-12-01T00:00:00.000Z", rowid: 46 };
    await store.add({ ...message(), state: "confirming", enqueueStarted: true, sendAtMs: 1,
      prepared: { clientId: "id-1" } as QueuedRemoteMessage });
    deps.projection.mockRejectedValue(new DeviceLinkError("INVOKE_TIMEOUT", "timed out"));
    deps.history.mockRejectedValue(new DeviceLinkError("CHANNEL_NOT_ALLOWED", "channel unavailable"));
    const legacyHistory = vi.fn(async () => anchor);
    const runner = createDurableOutboxDelivery({
      ...deps,
      legacyHistory,
      cacheHistory: async (r, passed) => (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
    });
    await runner.run();
    expect(legacyHistory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ item: message().item }));
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: message().item, state: "host-owned", cleanupOutcome: "accepted",
    }), false);
  });
  it("clears cancelRequested when host history confirms a cancelled send while history caching lags", async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: "2026-12-01T00:00:00.000Z", rowid: 47 };
    await store.add({ ...message(), state: "confirming", cancelRequested: true, enqueueStarted: true,
      sendAtMs: 1, prepared: { clientId: "id-1" } as QueuedRemoteMessage });
    deps.projection.mockResolvedValue({ ...EMPTY_INPUT_PROJECTION, sessionId: "session-a" });
    deps.history.mockResolvedValue(anchor);
    let cached = false;
    const runner = createDurableOutboxDelivery({
      ...deps,
      cacheHistory: async (r, passed) => cached && (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
    });
    await runner.run();
    expect(store.getSnapshot()[0]).toMatchObject({
      state: "host-owned", historyConfirmed: true, historyAnchor: anchor, cancelRequested: false,
    });
    expect(deps.cleanup).not.toHaveBeenCalled();
    cached = true;
    runner.wake();
    await runner.run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.projection).toHaveBeenCalledOnce();
    expect(deps.history).toHaveBeenCalledOnce();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: message().item, state: "host-owned", cleanupOutcome: "accepted",
    }), false);
  });
  it("settles a durable host-owned record through legacy history when the host denies the exact history channel", async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: "2026-12-01T00:00:00.000Z", rowid: 48 };
    await store.add({ ...message(), state: "host-owned", retrySafe: true, enqueueStarted: true,
      sendAtMs: 1, prepared: { clientId: "id-1" } as QueuedRemoteMessage });
    deps.projection.mockResolvedValue(projection("id-1", "accepted"));
    deps.history.mockRejectedValue(new DeviceLinkError("CHANNEL_NOT_ALLOWED", "channel unavailable"));
    const legacyHistory = vi.fn(async () => anchor);
    const runner = createDurableOutboxDelivery({
      ...deps,
      legacyHistory,
      cacheHistory: async (r, passed) => (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
    });
    await runner.run();
    expect(legacyHistory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ item: message().item }));
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: message().item, state: "host-owned", cleanupOutcome: "accepted",
    }), false);
  });
  it("does not repeat anchorless legacy history reads on the same connection for a durable host-owned record", async () => {
    const { store, deps } = await setup();
    await store.add({ ...message(), state: "host-owned", retrySafe: true, enqueueStarted: true,
      sendAtMs: 1, prepared: { clientId: "id-1" } as QueuedRemoteMessage });
    deps.projection.mockResolvedValue(projection("id-1", "accepted"));
    deps.history.mockRejectedValue(new DeviceLinkError("CHANNEL_NOT_ALLOWED", "channel unavailable"));
    const legacyHistory = vi.fn(async () => true);
    const runner = createDurableOutboxDelivery({
      ...deps,
      legacyHistory,
      connectionEpoch: () => 1,
      cacheHistory: async () => false,
    });
    await runner.run();
    expect(store.getSnapshot()[0]).toMatchObject({ state: "host-owned", retrySafe: true, historyConfirmed: true });
    runner.wake();
    await runner.run();
    expect(legacyHistory).toHaveBeenCalledOnce();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
  it("settles a durable ownership transition from observed history without an extra remote read unless retained in view", async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: "2026-12-01T00:00:00.000Z", rowid: 49 };
    await store.add({ ...message(), state: "confirming", enqueueStarted: true, sendAtMs: 1,
      prepared: { clientId: "id-1" } as QueuedRemoteMessage });
    deps.projection.mockResolvedValue(projection("id-1", "accepted"));
    deps.history.mockResolvedValue(false);
    let retained = true;
    const runner = createDurableOutboxDelivery({
      ...deps,
      retainedInView: () => retained,
      observedHistory: () => anchor,
      cacheHistory: async (r, passed) => (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
    });
    await runner.run();
    expect(deps.history).toHaveBeenCalledOnce();
    expect(store.getSnapshot()[0]).toMatchObject({ state: "host-owned", retrySafe: true });
    retained = false;
    runner.wake();
    await runner.run();
    expect(deps.history).toHaveBeenCalledOnce();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: message().item, state: "host-owned", cleanupOutcome: "accepted",
    }), false);
  });
  it("settles a blocked sent record when history is observed later without waiting for a wake", async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: "2026-12-01T00:00:00.000Z", rowid: 50 };
    await store.add({ ...message("id-1"), state: "failed", historyConfirmation: "unconfirmed",
      prepared: { clientId: "id-1" } as QueuedRemoteMessage, enqueueStarted: true });
    await store.add({ ...message("id-2"), createdAt: 2, state: "confirming", enqueueStarted: true,
      sendAtMs: 2, prepared: { clientId: "id-2" } as QueuedRemoteMessage });
    deps.history.mockResolvedValue(false);
    let observed: boolean | DurableHistoryAnchor = false;
    const runner = createDurableOutboxDelivery({
      ...deps,
      observedHistory: r => r.item.clientId === "id-2" ? observed : false,
      cacheHistory: async (r, passed) => (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
    });
    await runner.run();
    expect(deps.history).toHaveBeenCalledOnce();
    expect(store.getSnapshot().map(r => r.item.clientId)).toEqual(["id-1", "id-2"]);
    observed = anchor;
    await runner.run();
    expect(deps.history).toHaveBeenCalledOnce();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(store.getSnapshot().map(r => r.item.clientId)).toEqual(["id-1"]);
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: message("id-2").item, state: "host-owned", cleanupOutcome: "accepted",
    }), false);
  });
  it("settles a blocked unconfirmed record when history is observed without remote history reads", async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: "2026-12-01T00:00:00.000Z", rowid: 51 };
    await store.add({ ...message("id-1"), state: "failed", historyConfirmation: "unconfirmed",
      prepared: { clientId: "id-1" } as QueuedRemoteMessage, enqueueStarted: true });
    await store.add({ ...message("id-2"), createdAt: 2, state: "failed", historyConfirmation: "unconfirmed",
      enqueueStarted: true, sendAtMs: 2, prepared: { clientId: "id-2" } as QueuedRemoteMessage });
    let observed: boolean | DurableHistoryAnchor = false;
    const runner = createDurableOutboxDelivery({
      ...deps,
      observedHistory: r => r.item.clientId === "id-2" ? observed : false,
      cacheHistory: async (r, passed) => (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
    });
    await runner.run();
    expect(deps.history).not.toHaveBeenCalled();
    expect(store.getSnapshot().map(r => r.item.clientId)).toEqual(["id-1", "id-2"]);
    observed = anchor;
    await runner.run();
    expect(deps.history).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(store.getSnapshot().map(r => r.item.clientId)).toEqual(["id-1"]);
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: message("id-2").item, state: "host-owned", cleanupOutcome: "accepted",
    }), false);
  });
  it("settles a timed-out sent record from observed history without a remote history read", async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: "2026-12-01T00:00:00.000Z", rowid: 52 };
    await store.add({ ...message(), state: "confirming", enqueueStarted: true, sendAtMs: 1,
      prepared: { clientId: "id-1" } as QueuedRemoteMessage });
    deps.projection.mockRejectedValue(new DeviceLinkError("INVOKE_TIMEOUT", "timed out"));
    const runner = createDurableOutboxDelivery({
      ...deps,
      observedHistory: () => anchor,
      cacheHistory: async (r, passed) => (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
    });
    await runner.run();
    expect(deps.history).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: message().item, state: "host-owned", cleanupOutcome: "accepted",
    }), false);
  });
  it("does not enqueue after the account changes during preparation", async () => {
    const { store, runner, deps, deactivate } = await setup();
    await store.add(message());
    const gate = deferred<QueuedRemoteMessage>();
    deps.prepare.mockImplementation(() => gate.promise);
    const running = runner.run();
    await vi.waitFor(() => expect(deps.prepare).toHaveBeenCalledOnce());
    deactivate();
    gate.resolve({ clientId: "id-1" } as QueuedRemoteMessage);
    await running;
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(store.getSnapshot()[0]?.state).toBe("queued");
  });
  it("cleans up host-owned messages after a clear instead of polling invisible history forever", async () => {
    const { store, runner, deps } = await setup();
    await store.add({
      ...message(),
      state: "host-owned",
      clearBoundaryMs: null,
    });
    deps.projection.mockResolvedValue({
      ...projection("id-1", "accepted"),
      clearBoundaryMs: 123,
    });
    await runner.run();
    expect(store.getSnapshot()).toHaveLength(0);
    expect(deps.history).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
  it("keeps a too-late cancellation under host ownership instead of claiming it cancelled dispatch", async () => {
    const { store, runner, deps } = await setup();
    await store.add({
      ...message(),
      prepared: { clientId: "id-1" } as QueuedRemoteMessage,
      state: "confirming",
      cancelRequested: true,
    });
    deps.cancel.mockResolvedValue(false);
    await runner.run();
    expect(store.getSnapshot()[0]?.state).toBe("host-owned");
    expect(store.getSnapshot()[0]?.cancelRequested).toBe(false);
    expect(deps.cleanup).not.toHaveBeenCalled();
  });
  it.each(['history', 'legacy'] as const)('hands off a cancelled non-durable send from host history when caching lags (%s)', async (source) => {
    const { store, deps } = await setup();
    const anchor = { createdAt: '2026-12-01T00:00:00.000Z', rowid: 45 };
    await store.add({ ...message(), state: 'confirming', cancelRequested: true, enqueueStarted: true, sendAtMs: 1,
      prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    deps.projection.mockResolvedValue({ pendingQueue: [] } as unknown as DeliveryProjection);
    if (source === 'history') deps.history.mockResolvedValue(anchor);
    else deps.history.mockRejectedValue(new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'channel unavailable'));
    const legacyHistory = vi.fn(async () => anchor);
    const accepted = vi.fn(async () => {});
    let cached = false;
    const cacheHistory = vi.fn(async (record: DurableOutboxRecord, passed?: DurableHistoryAnchor) => {
      expect(passed ?? record.historyAnchor).toEqual(anchor);
      return cached;
    });
    const runner = createDurableOutboxDelivery({ ...deps, accepted, legacyHistory, cacheHistory });
    await runner.run();
    expect(store.getSnapshot()[0]).toMatchObject({
      state: 'host-owned', historyConfirmed: true, cancelRequested: false, historyAnchor: anchor,
    });
    expect(accepted).toHaveBeenCalledOnce();
    expect(deps.cleanup).not.toHaveBeenCalled();
    if (source === 'legacy') expect(legacyHistory).toHaveBeenCalledOnce();
    cached = true;
    runner.wake();
    await runner.run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cancel).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cleanup).toHaveBeenCalledOnce();
  });
  it.each([true, false])('settles a restored legacy cancellation from synced history when the history RPC times out (cached=%s)', async (cached) => {
    const first = await setup();
    await first.store.add({ ...message(), state: 'confirming', cancelRequested: true, enqueueStarted: true,
      sendAtMs: 1, prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    first.deactivate();
    const { store, deps } = await setup(first.storage);
    const anchor = { createdAt: '2026-12-01T00:00:00.000Z', rowid: 47 };
    deps.projection.mockResolvedValue({ pendingQueue: [] } as unknown as DeliveryProjection);
    deps.history.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
    const runner = createDurableOutboxDelivery({
      ...deps, observedHistory: () => anchor, cacheHistory: async () => cached,
    });
    await runner.run();
    if (cached) expect(store.getSnapshot()).toEqual([]);
    else expect(store.getSnapshot()[0]).toMatchObject({
      state: 'host-owned', historyConfirmed: true, historyAnchor: anchor, cancelRequested: false,
    });
    expect(deps.history).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cancel).not.toHaveBeenCalled();
  });
  it.each(['accepted', 'unknown'] as const)('settles a restored v1 cancellation from synced history despite remove timeout (%s)', async (state) => {
    const first = await setup();
    await first.store.add({ ...message(), state: 'confirming', cancelRequested: true, enqueueStarted: true,
      sendAtMs: 1, retrySafe: true, prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    first.deactivate();
    const { store, deps } = await setup(first.storage);
    const anchor = { createdAt: '2026-12-01T00:00:00.000Z', rowid: 48 };
    deps.projection.mockResolvedValue(projection('id-1', state));
    deps.cancel.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
    const runner = createDurableOutboxDelivery({
      ...deps, observedHistory: () => anchor, cacheHistory: async () => true,
    });
    await runner.run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cleanupOutcome: 'accepted' }), false);
    expect(deps.cancel).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
  it.each(['accepted', 'unknown'] as const)('checks off-page history after a restored v1 remove timeout (%s)', async (state) => {
    const first = await setup();
    await first.store.add({ ...message(), state: 'confirming', cancelRequested: true, enqueueStarted: true,
      sendAtMs: 1, retrySafe: true, prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    first.deactivate();
    const { store, deps } = await setup(first.storage);
    const anchor = { createdAt: '2026-12-01T00:00:00.000Z', rowid: 48 };
    deps.projection.mockResolvedValue(projection('id-1', state));
    deps.cancel.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
    deps.history.mockResolvedValue(anchor);
    const cacheHistory = vi.fn(async () => true);
    await createDurableOutboxDelivery({
      ...deps, observedHistory: () => false, cacheHistory, retryable: isAutoRecoveringRemoteError,
    }).run();
    expect(deps.history).toHaveBeenCalledTimes(1);
    expect(cacheHistory).toHaveBeenCalledWith(expect.anything(), anchor);
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cleanupOutcome: 'accepted' }), false);
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
  const snapshot: SharedTaskSnapshot = {
    sharedTaskId: 'share-1',
    sessionId: 'session-a',
    ownerAccountId: 'owner-1',
    hostDeviceId: 'host-1',
    revision: 1,
    status: 'active',
    guests: [{ memberId: 'guest-1', accountId: 'acct-guest', version: 1, deviceIds: ['phone-1'] }],
  };
  const guest = { accountId: 'acct-guest', deviceId: 'phone-1' };
  it.each(['removed', 'accepted', 'unknown'] as const)('limits safe cancellation diagnostics when settling %s', async state => {
    const { store, deps } = await setup();
    const trace = vi.fn();
    const warnings = () => trace.mock.calls.filter(([event]) => event === 'outbox cancel failed');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const delivery = createDurableOutboxDelivery({ ...deps, trace, retryable: isAutoRecoveringRemoteError });
      deps.history.mockResolvedValue(true);
      const settle = async (clientId: string, error: Error) => {
        await store.add({ ...message(clientId), state: 'confirming', cancelRequested: true, enqueueStarted: true });
        deps.projection.mockResolvedValue(projection(clientId, state));
        deps.cancel.mockRejectedValueOnce(error);
        delivery.wake();
        await delivery.run();
        expect(store.getSnapshot()).toEqual([]);
      };
      const denied = new Error('[IPC_ERROR] [PERMISSION_DENIED] private response for alice@example.test');
      const warning = (code: string) => ['outbox cancel failed', { phase: 'cancel', code }, 'warn'];
      await settle('id-1', denied);
      clock.mockReturnValue(1_059_999);
      await settle('id-2', denied);
      expect(warnings()).toEqual([warning('SYNC_PERMISSION_DENIED')]);
      await settle('id-3', new DeviceLinkError('INVOKE_TIMEOUT', 'private response'));
      clock.mockReturnValue(1_060_000);
      await settle('id-4', denied);
      expect(warnings()).toEqual([
        warning('SYNC_PERMISSION_DENIED'), warning('SYNC_INVOKE_TIMEOUT'), warning('SYNC_PERMISSION_DENIED'),
      ]);
      expect(deps.cleanup).toHaveBeenCalledTimes(4);
    } finally {
      clock.mockRestore();
    }
  });
  it.each(['removed', 'pending'] as const)('rechecks a guest withdrawal after a lost response and a %s receipt', async state => {
    const { store, deps } = await setup();
    await store.add({ ...message(), state: 'confirming', cancelRequested: true, enqueueStarted: true,
      sendAtMs: 1, retrySafe: true, prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    const pending = { sessionId: snapshot.sessionId, state: 'pending' as const, authorAccountId: guest.accountId };
    let queueItem: typeof pending | undefined = pending;
    deps.projection.mockResolvedValueOnce(projection('id-1', 'pending')).mockResolvedValue(projection('id-1', state));
    const decisions: ReturnType<typeof authorizeSharedTaskOperation>[] = [];
    deps.cancel.mockImplementation(async () => {
      const decision = authorizeSharedTaskOperation(snapshot, guest, snapshot.sessionId, 'input.withdraw', queueItem);
      decisions.push(decision);
      if (!decision.allowed) throw new Error('[PERMISSION_DENIED] Shared task request denied');
      throw new DeviceLinkError('INVOKE_TIMEOUT', 'response lost');
    });
    const runner = createDurableOutboxDelivery({ ...deps, retryable: isAutoRecoveringRemoteError });
    await runner.run();
    expect(decisions[0]).toMatchObject({ allowed: true, role: 'guest' });
    expect(store.getSnapshot()[0]?.cancelRequested).toBe(true);
    expect(deps.cleanup).not.toHaveBeenCalled();
    queueItem = state === 'removed' ? undefined : { ...pending, authorAccountId: snapshot.ownerAccountId };
    runner.wake();
    await runner.run();
    if (state === 'removed') {
      expect(decisions[1]).toEqual({ allowed: false, reason: 'queue-item-unavailable' });
      expect(store.getSnapshot()).toEqual([]);
      expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cleanupOutcome: 'accepted' }), false);
      runner.wake();
      await runner.run();
      expect(deps.cancel).toHaveBeenCalledTimes(2);
    } else {
      expect(decisions[1]).toEqual({ allowed: false, reason: 'queue-item-not-owned' });
      expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', cancelRequested: true });
      expect(deps.cleanup).not.toHaveBeenCalled();
    }
    expect(deps.history).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
  it.each([
    new DeviceLinkError('INVOKE_TIMEOUT', 'response lost'),
    Object.assign(new Error('[PERMISSION_DENIED] Shared task request denied'), { code: 'IPC_ERROR' }),
  ])('settles a restored removed receipt without claiming cancellation on $code', async error => {
    const first = await setup();
    await first.store.add({ ...message(), state: 'failed', cancelRequested: true, enqueueStarted: true, retrySafe: true });
    first.deactivate();
    const { store, deps } = await setup(first.storage);
    deps.projection.mockResolvedValue(projection('id-1', 'removed'));
    deps.cancel.mockRejectedValue(error);
    await createDurableOutboxDelivery({ ...deps, retryable: isAutoRecoveringRemoteError }).run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cleanupOutcome: 'accepted' }), false);
    expect(deps.history).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
  it.each([
    { state: 'accepted' as const, cached: true, cancelError: () => new Error('[PERMISSION_DENIED] Shared task request denied') },
    { state: 'unknown' as const, cached: true, cancelError: () => Object.assign(new Error('[PERMISSION_DENIED] Shared task request denied'), { code: 'IPC_ERROR' }) },
    { state: 'accepted' as const, cached: false, cancelError: () => new Error('[PERMISSION_DENIED] Shared task request denied') },
  ])('reconciles off-page history when a shared-task guest withdraw is denied ($state, cached=$cached)', async ({ state, cached, cancelError }) => {
    const first = await setup();
    await first.store.add({ ...message(), state: 'confirming', cancelRequested: true, enqueueStarted: true,
      sendAtMs: 1, retrySafe: true, prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    first.deactivate();
    const { store, deps } = await setup(first.storage);
    const anchor = { createdAt: '2026-12-01T00:00:00.000Z', rowid: 50 };
    deps.projection.mockResolvedValue(projection('id-1', state));
    let decision: ReturnType<typeof authorizeSharedTaskOperation> | undefined;
    deps.cancel.mockImplementation(async () => {
      decision = authorizeSharedTaskOperation(
        snapshot,
        guest,
        snapshot.sessionId,
        'input.withdraw',
        undefined,
      );
      throw cancelError();
    });
    deps.history.mockResolvedValue(anchor);
    const cacheHistory = vi.fn(async () => cached);
    const runner = createDurableOutboxDelivery({
      ...deps, observedHistory: () => false, cacheHistory, retryable: isAutoRecoveringRemoteError,
    });
    await runner.run();
    expect(decision).toEqual({ allowed: false, reason: 'queue-item-unavailable' });
    expect(deps.cancel).toHaveBeenCalledTimes(1);
    expect(deps.history).toHaveBeenCalledTimes(1);
    expect(cacheHistory).toHaveBeenCalledWith(expect.anything(), anchor);
    if (cached) {
      expect(store.getSnapshot()).toEqual([]);
      expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cleanupOutcome: 'accepted' }), false);
    } else {
      expect(store.getSnapshot()[0]).toMatchObject({
        state: 'host-owned', historyConfirmed: true, historyAnchor: anchor, cancelRequested: false,
      });
      await runner.run();
      expect(deps.cancel).toHaveBeenCalledTimes(1);
    }
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
  it.each([
    { label: 'history denied', setupHistory: (history: ReturnType<typeof vi.fn>) => history.mockRejectedValue(new Error('[PERMISSION_DENIED] Shared task request denied')) },
    { label: 'history unconfirmed', setupHistory: (history: ReturnType<typeof vi.fn>) => history.mockResolvedValue(false) },
  ])('keeps a denied guest cancellation when $label', async ({ setupHistory }) => {
    const first = await setup();
    await first.store.add({ ...message(), state: 'confirming', cancelRequested: true, enqueueStarted: true,
      sendAtMs: 1, retrySafe: true, prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    first.deactivate();
    const { store, deps } = await setup(first.storage);
    deps.projection.mockResolvedValue(projection('id-1', 'accepted'));
    deps.cancel.mockRejectedValue(new Error('[PERMISSION_DENIED] Shared task request denied'));
    setupHistory(deps.history);
    const cacheHistory = vi.fn(async () => true);
    await createDurableOutboxDelivery({
      ...deps, observedHistory: () => false, cacheHistory, retryable: isAutoRecoveringRemoteError,
    }).run();
    expect(deps.cancel).toHaveBeenCalledTimes(1);
    expect(deps.history).toHaveBeenCalledTimes(1);
    expect(cacheHistory).not.toHaveBeenCalled();
    expect(deps.cleanup).not.toHaveBeenCalled();
    expect(store.getSnapshot()[0]).toMatchObject({
      state: 'failed', cancelRequested: true,
    });
  });
  it.each([
    { state: 'pending' as const, error: () => new Error('[PERMISSION_DENIED] Shared task request denied') },
    { state: 'accepted' as const, error: () => new DeviceLinkError('ACCESS_REVOKED', 'Shared task access revoked') },
    { state: 'removed' as const, error: () => new DeviceLinkError('ACCESS_REVOKED', 'Shared task access revoked') },
  ])('does not query history on ineligible cancel failure ($state)', async ({ state, error }) => {
    const first = await setup();
    await first.store.add({ ...message(), state: 'confirming', cancelRequested: true, enqueueStarted: true,
      sendAtMs: 1, retrySafe: true, prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    first.deactivate();
    const { store, deps } = await setup(first.storage);
    deps.projection.mockResolvedValue(projection('id-1', state));
    deps.cancel.mockRejectedValue(error());
    await createDurableOutboxDelivery({
      ...deps, observedHistory: () => false, cacheHistory: async () => true, retryable: isAutoRecoveringRemoteError,
    }).run();
    expect(deps.cancel).toHaveBeenCalledTimes(1);
    expect(deps.history).not.toHaveBeenCalled();
    expect(deps.cleanup).not.toHaveBeenCalled();
    expect(store.getSnapshot()[0]).toMatchObject({
      state: 'failed', cancelRequested: true,
    });
  });
  it.each([
    {
      label: 'accepted + remove timeout',
      setupCase: (deps: Awaited<ReturnType<typeof setup>>['deps'], anchor: DurableHistoryAnchor) => {
        deps.projection.mockResolvedValue(projection('id-1', 'accepted'));
        deps.cancel.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
        deps.history.mockResolvedValue(anchor);
      },
      expectHistory: 1,
      expectCancel: 1,
    },
    {
      label: 'unknown + remove timeout',
      setupCase: (deps: Awaited<ReturnType<typeof setup>>['deps'], anchor: DurableHistoryAnchor) => {
        deps.projection.mockResolvedValue(projection('id-1', 'unknown'));
        deps.cancel.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
        deps.history.mockResolvedValue(anchor);
      },
      expectHistory: 1,
      expectCancel: 1,
    },
    {
      label: 'removed + remove timeout',
      setupCase: (deps: Awaited<ReturnType<typeof setup>>['deps']) => {
        deps.projection.mockResolvedValue(projection('id-1', 'removed'));
        deps.cancel.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
      },
      expectHistory: 0,
      expectCancel: 1,
    },
    {
      label: 'projection timeout',
      setupCase: (deps: Awaited<ReturnType<typeof setup>>['deps'], anchor: DurableHistoryAnchor) => {
        deps.projection.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
        deps.history.mockResolvedValue(anchor);
      },
      expectHistory: 1,
      expectCancel: 0,
    },
    {
      label: 'accepted + permission denied',
      setupCase: (deps: Awaited<ReturnType<typeof setup>>['deps'], anchor: DurableHistoryAnchor) => {
        deps.projection.mockResolvedValue(projection('id-1', 'accepted'));
        deps.cancel.mockRejectedValue(Object.assign(new Error('[PERMISSION_DENIED] Shared task request denied'), { code: 'IPC_ERROR' }));
        deps.history.mockResolvedValue(anchor);
      },
      expectHistory: 1,
      expectCancel: 1,
    },
    {
      label: 'accepted + synced history',
      setupCase: (deps: Awaited<ReturnType<typeof setup>>['deps']) => {
        deps.projection.mockResolvedValue(projection('id-1', 'accepted'));
      },
      observedAnchor: true,
      expectHistory: 0,
      expectCancel: 0,
    },
    {
      label: 'unknown + synced history',
      setupCase: (deps: Awaited<ReturnType<typeof setup>>['deps']) => {
        deps.projection.mockResolvedValue(projection('id-1', 'unknown'));
      },
      observedAnchor: true,
      expectHistory: 0,
      expectCancel: 0,
    },
  ])('reconciles a sent creation first message without hostCreated when cancelled ($label)', async ({ setupCase, observedAnchor, expectHistory, expectCancel }) => {
    const first = await setup();
    await first.store.add({
      ...message(),
      state: 'queued',
      creation: {
        draft: { workspaceKind: 'project', workingDir: '/repo/.cindy-worktrees/task-1' } as NonNullable<DurableOutboxRecord['creation']>['draft'],
        originalWorkingDir: '/repo',
        deviceName: 'PC',
        planModeArm: false,
        restorePermissionMode: null,
      },
    });
    first.deps.projection.mockResolvedValue(projection('id-1', 'unknown'));
    first.deps.enqueue.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
    await createDurableOutboxDelivery({ ...first.deps, retryable: isAutoRecoveringRemoteError }).run();
    const afterEnqueue = first.store.getSnapshot()[0]!;
    expect(afterEnqueue.state).toBe('confirming');
    expect(afterEnqueue.enqueueStarted).toBe(true);
    expect(afterEnqueue.prepared).toBeDefined();
    expect(afterEnqueue.creation?.hostCreated).toBeUndefined();
    expect(hasUncreatedHostSession(afterEnqueue)).toBe(false);
    await first.store.update(afterEnqueue, { cancelRequested: true, state: 'confirming', suspended: false, error: undefined });
    first.deactivate();

    const { store, deps } = await setup(first.storage);
    const anchor = { createdAt: '2026-12-01T00:00:00.000Z', rowid: 61 };
    setupCase(deps, anchor);
    const cacheHistory = vi.fn(async () => true);
    const runner = createDurableOutboxDelivery({
      ...deps,
      observedHistory: () => observedAnchor ? anchor : false,
      cacheHistory,
      retryable: isAutoRecoveringRemoteError,
    });
    runner.wake();
    await runner.run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cleanupOutcome: 'accepted' }), false);
    expect(deps.history).toHaveBeenCalledTimes(expectHistory);
    expect(deps.cancel).toHaveBeenCalledTimes(expectCancel);
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
  it.each(['accepted', 'unknown'] as const)('keeps a sent creation first message without hostCreated when %s cancel fails and history is missing', async (state) => {
    const first = await setup();
    await first.store.add({
      ...message(),
      state: 'confirming',
      cancelRequested: true,
      enqueueStarted: true,
      sendAtMs: 1,
      retrySafe: true,
      prepared: { clientId: 'id-1' } as QueuedRemoteMessage,
      creation: {
        draft: { workspaceKind: 'project', workingDir: '/repo/.cindy-worktrees/task-1' } as NonNullable<DurableOutboxRecord['creation']>['draft'],
        originalWorkingDir: '/repo',
        deviceName: 'PC',
        planModeArm: false,
        restorePermissionMode: null,
      },
    });
    first.deactivate();
    const { store, deps } = await setup(first.storage);
    deps.projection.mockResolvedValue(projection('id-1', state));
    deps.cancel.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
    deps.history.mockRejectedValue(Object.assign(new Error('not found'), { code: 'NOT_FOUND' }));
    await createDurableOutboxDelivery({
      ...deps,
      observedHistory: () => false,
      cacheHistory: async () => true,
      retryable: isAutoRecoveringRemoteError,
    }).run();
    expect(deps.history).toHaveBeenCalledTimes(1);
    expect(deps.cleanup).not.toHaveBeenCalled();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'confirming', cancelRequested: true });
  });
  it('never settles or deletes a truly uncreated host session record when cancelled', async () => {
    const { store, deps } = await setup();
    await store.add({
      ...message(),
      state: 'confirming',
      cancelRequested: true,
      enqueueStarted: true,
      sendAtMs: 1,
      creation: {
        draft: { workspaceKind: 'project', workingDir: '/repo' } as NonNullable<DurableOutboxRecord['creation']>['draft'],
        needsHostCreation: true,
        hostCreateStarted: true,
        deviceName: 'PC',
        planModeArm: false,
        restorePermissionMode: null,
      },
    });
    expect(hasUncreatedHostSession(store.getSnapshot()[0]!)).toBe(true);
    const cancelUncreatedSession = vi.fn(async () => false);
    deps.projection.mockResolvedValue(projection('id-1', 'removed'));
    deps.history.mockResolvedValue({ createdAt: '2026-12-01T00:00:00.000Z', rowid: 62 });
    await createDurableOutboxDelivery({
      ...deps,
      cancelUncreatedSession,
      observedHistory: () => ({ createdAt: '2026-12-01T00:00:00.000Z', rowid: 62 }),
      cacheHistory: async () => true,
      retryable: isAutoRecoveringRemoteError,
    }).run();
    expect(cancelUncreatedSession).toHaveBeenCalledTimes(1);
    expect(deps.projection).not.toHaveBeenCalled();
    expect(deps.cancel).not.toHaveBeenCalled();
    expect(deps.history).not.toHaveBeenCalled();
    expect(deps.cleanup).not.toHaveBeenCalled();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'confirming', cancelRequested: true });
  });
  it('settles a non-cancelled sent creation first message without hostCreated on projection timeout', async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: '2026-12-01T00:00:00.000Z', rowid: 63 };
    await store.add({
      ...message(),
      state: 'confirming',
      enqueueStarted: true,
      sendAtMs: 1,
      prepared: { clientId: 'id-1' } as QueuedRemoteMessage,
      creation: {
        draft: { workspaceKind: 'project', workingDir: '/repo/.cindy-worktrees/task-1' } as NonNullable<DurableOutboxRecord['creation']>['draft'],
        originalWorkingDir: '/repo',
        deviceName: 'PC',
        planModeArm: false,
        restorePermissionMode: null,
      },
    });
    deps.projection.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
    deps.history.mockResolvedValue(anchor);
    const cacheHistory = vi.fn(async () => true);
    await createDurableOutboxDelivery({
      ...deps,
      observedHistory: () => false,
      cacheHistory,
      retryable: isAutoRecoveringRemoteError,
    }).run();
    expect(deps.history).toHaveBeenCalledTimes(1);
    expect(cacheHistory).toHaveBeenCalledWith(expect.anything(), anchor);
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cleanupOutcome: 'accepted' }), false);
  });
  it('settles an unconfirmed sent creation first message without hostCreated from synced history behind a blocker', async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: '2026-12-01T00:00:00.000Z', rowid: 64 };
    await store.add({ ...message('blocker'), state: 'queued' });
    await store.add({
      ...message('id-2'),
      state: 'failed',
      historyConfirmation: 'unconfirmed',
      enqueueStarted: true,
      sendAtMs: 1,
      template: { clientId: 'id-2' } as QueuedRemoteMessage,
      creation: {
        draft: { workspaceKind: 'project', workingDir: '/repo/.cindy-worktrees/task-1' } as NonNullable<DurableOutboxRecord['creation']>['draft'],
        originalWorkingDir: '/repo',
        deviceName: 'PC',
        planModeArm: false,
        restorePermissionMode: null,
      },
    });
    deps.projection.mockImplementation(async (record) => {
      if (record.item.clientId === 'blocker') return new Promise(() => {});
      return projection(record.item.clientId, 'unknown');
    });
    const cacheHistory = vi.fn(async () => true);
    void createDurableOutboxDelivery({
      ...deps,
      observedHistory: (record) => record.item.clientId === 'id-2' ? anchor : false,
      cacheHistory,
      retryable: isAutoRecoveringRemoteError,
    }).run();
    await vi.waitFor(() => {
      expect(store.getSnapshot().map((r) => r.item.clientId)).toEqual(['blocker']);
    });
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cleanupOutcome: 'accepted' }), false);
  });
  it('keeps the remote anchor when a cancelled legacy send is visible without a rowid', async () => {
    const { store, deps } = await setup();
    await store.add({ ...message(), state: 'confirming', cancelRequested: true, enqueueStarted: true,
      sendAtMs: 1, prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    const anchor = { createdAt: '2026-12-01T00:00:00.000Z', rowid: 49 };
    deps.projection.mockResolvedValue({ pendingQueue: [] } as unknown as DeliveryProjection);
    deps.history.mockResolvedValue(anchor);
    await createDurableOutboxDelivery({
      ...deps, observedHistory: () => true, cacheHistory: async () => false,
    }).run();
    expect(store.getSnapshot()[0]).toMatchObject({
      state: 'host-owned', historyConfirmed: true, historyAnchor: anchor, cancelRequested: false,
    });
  });
  it('clears cancelRequested on a pre-confirmed cancelled send when history caching lags', async () => {
    const { store, deps } = await setup();
    await store.add({ ...message(), state: 'confirming', cancelRequested: true, historyConfirmed: true,
      enqueueStarted: true, prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    deps.projection.mockResolvedValue({ pendingQueue: [] } as unknown as DeliveryProjection);
    deps.history.mockResolvedValue(true);
    const accepted = vi.fn(async () => {});
    let cached = false;
    const cacheHistory = vi.fn(async () => cached);
    const runner = createDurableOutboxDelivery({ ...deps, accepted, cacheHistory });
    await runner.run();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'host-owned', historyConfirmed: true, cancelRequested: false });
    expect(accepted).toHaveBeenCalledOnce();
    cached = true;
    runner.wake();
    await runner.run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cancel).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
  it.each(['settle', 'hand-off'] as const)('reconciles a cancelled send from host history when projection times out (%s)', async (outcome) => {
    const { store, deps } = await setup();
    const anchor = { createdAt: '2026-12-01T00:00:00.000Z', rowid: 46 };
    await store.add({ ...message(), state: 'confirming', cancelRequested: true, enqueueStarted: true, sendAtMs: 1,
      prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    deps.projection.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
    deps.history.mockResolvedValue(anchor);
    const cacheHistory = outcome === 'settle'
      ? vi.fn(async (record: DurableOutboxRecord, passed?: DurableHistoryAnchor) => (passed ?? record.historyAnchor)?.rowid === anchor.rowid)
      : vi.fn(async () => false);
    const runner = createDurableOutboxDelivery({ ...deps, cacheHistory });
    await runner.run();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cancel).not.toHaveBeenCalled();
    if (outcome === 'settle') {
      expect(store.getSnapshot()).toEqual([]);
      expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        item: message().item, state: 'host-owned', cleanupOutcome: 'accepted',
      }), false);
    } else {
      expect(store.getSnapshot()[0]).toMatchObject({
        state: 'host-owned', historyConfirmed: true, historyAnchor: anchor, cancelRequested: false,
      });
      expect(store.getSnapshot()[0]?.historyConfirmation).toBeUndefined();
      expect(deps.cleanup).not.toHaveBeenCalled();
    }
  });
  it('keeps a cancelled send retrying as retryable when projection times out and host history misses', async () => {
    const { store, deps } = await setup();
    await store.add({ ...message(), state: 'confirming', cancelRequested: true, enqueueStarted: true, sendAtMs: 1,
      prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    deps.projection.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
    deps.history.mockResolvedValue(false);
    const runner = createDurableOutboxDelivery({ ...deps, cacheHistory: async () => false });
    await runner.run();
    expect(deps.history).toHaveBeenCalledOnce();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'confirming', cancelRequested: true, error: 'offline' });
    expect(store.getSnapshot()[0]?.historyConfirmation).toBeUndefined();
    expect(deps.cleanup).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cancel).not.toHaveBeenCalled();
  });
  it('falls back to read-only legacy history once when a cancelled send projection times out on an old host', async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: '2026-12-01T00:00:00.000Z', rowid: 47 };
    await store.add({ ...message(), state: 'confirming', cancelRequested: true, enqueueStarted: true, sendAtMs: 1,
      prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    deps.projection.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
    deps.history.mockRejectedValue(new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'channel unavailable'));
    const legacyHistory = vi.fn(async () => anchor);
    const runner = createDurableOutboxDelivery({ ...deps, legacyHistory, cacheHistory: async () => false });
    await runner.run();
    expect(legacyHistory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ item: message().item }));
    expect(store.getSnapshot()[0]).toMatchObject({
      state: 'host-owned', historyConfirmed: true, historyAnchor: anchor, cancelRequested: false,
    });
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cancel).not.toHaveBeenCalled();
  });
  it('keeps a cancelled send retrying when legacy history also misses after a projection timeout', async () => {
    const { store, deps } = await setup();
    await store.add({ ...message(), state: 'confirming', cancelRequested: true, enqueueStarted: true, sendAtMs: 1,
      prepared: { clientId: 'id-1' } as QueuedRemoteMessage });
    deps.projection.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
    deps.history.mockRejectedValue(new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'channel unavailable'));
    const legacyHistory = vi.fn(async () => false);
    const runner = createDurableOutboxDelivery({ ...deps, legacyHistory, cacheHistory: async () => false });
    await runner.run();
    expect(legacyHistory).toHaveBeenCalledOnce();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'confirming', cancelRequested: true, error: 'offline' });
    expect(store.getSnapshot()[0]?.historyConfirmation).toBeUndefined();
    expect(deps.cleanup).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });
  it("reuploads expired attachment references from the durable file without changing clientId", async () => {
    const { store, deps } = await setup();
    const record = message();
    record.uploads = [
      {
        slot: 0,
        fileName: "slot-0.png",
        size: 123,
        name: "photo.png",
        kind: "image",
      },
    ];
    record.item.attachmentSlots = [
      {
        id: "old",
        name: "photo.png",
        path: "expired",
        ext: "png",
        size: 123,
        category: "image",
        mimeType: "image/png",
      },
    ];
    await store.add(record);
    const runner = createDurableOutboxDelivery({
      ...deps,
      mediaFailed: () => true,
    });
    deps.enqueue.mockRejectedValueOnce(
      new Error("DEVICE_LINK_MEDIA_TRANSFER_FAILED"),
    );
    await runner.run();
    runner.wake();
    await runner.run();
    expect(deps.upload).toHaveBeenCalledOnce();
    expect(deps.discardUploads).toHaveBeenCalledWith(expect.objectContaining({ refreshUploads: false }), [record.item.attachmentSlots[0]]);
    expect(deps.discardUploads.mock.invocationCallOrder[0]).toBeLessThan(deps.upload.mock.invocationCallOrder[0]!);
    expect(deps.enqueue.mock.calls.map(([r]) => r.prepared?.clientId)).toEqual([
      "id-1",
      "id-1",
    ]);
    expect(store.getSnapshot()[0]?.item.attachmentSlots[0]?.id).toBe("file-1");
  });
  it.each(['disk-failure', 'late-upload', 'success'] as const)('settles upload ownership after %s', async (outcome) => {
    const { store, deps, storage, runner } = await setup();
    await store.add({ ...message(), uploads: [{ slot: 0, fileName: 'file.png', name: 'file.png', kind: 'image', size: 1 }],
      item: { ...message().item, attachmentSlots: [null] } });
    const attachment = await deps.upload();
    deps.upload.mockClear();
    deps.upload.mockImplementationOnce(async () => {
      if (outcome === 'late-upload') runner.stop();
      return attachment;
    });
    if (outcome === 'disk-failure') vi.spyOn(storage, 'setItem').mockRejectedValueOnce(new Error('disk full'));
    await runner.run();
    if (outcome === 'success') {
      expect(deps.discardUploads).not.toHaveBeenCalled();
      expect(deps.enqueue).toHaveBeenCalledOnce();
    } else {
      expect(deps.discardUploads).toHaveBeenCalledWith(expect.anything(), [attachment]);
      expect(deps.enqueue).not.toHaveBeenCalled();
      expect(store.getSnapshot()[0]?.item.attachmentSlots).toEqual([null]);
    }
  });
  it('retains superseded references when replacing the ledger fails, then only discards upload-backed slots', async () => {
    const { store, deps, storage, runner } = await setup();
    const old = await deps.upload();
    const unchanged = { ...old, id: 'not-replaced', path: 'other' };
    await store.add({ ...message(), refreshUploads: true, prepared: { clientId: 'id-1' } as QueuedRemoteMessage,
      uploads: [{ slot: 0, fileName: 'file.png', name: 'file.png', kind: 'image', size: 1 }],
      item: { ...message().item, attachmentSlots: [old, unchanged] } });
    deps.upload.mockClear();
    const write = vi.spyOn(storage, 'setItem').mockRejectedValueOnce(new Error('disk full'));
    await runner.run();
    expect(deps.discardUploads).not.toHaveBeenCalled();
    expect(deps.upload).not.toHaveBeenCalled();
    expect(store.getSnapshot()[0]?.item.attachmentSlots).toEqual([old, unchanged]);
    write.mockRestore();
    runner.wake();
    await runner.run();
    expect(deps.discardUploads).toHaveBeenCalledWith(expect.anything(), [old]);
    expect(store.getSnapshot()[0]?.item.attachmentSlots[1]).toEqual(unchanged);
  });
  it('records the slot whose upload failed, even when uploads run out of slot order, and clears it once that slot lands', async () => {
    const { store, deps, runner } = await setup();
    const uploads = [
      { slot: 1, fileName: 'b.png', name: 'b.png', kind: 'image' as const, size: 1 },
      { slot: 0, fileName: 'a.png', name: 'a.png', kind: 'image' as const, size: 1 },
    ];
    await store.add({ ...message(), uploads, item: { ...message().item, attachmentSlots: [null, null] } });
    const retryable = vi.fn(() => false);
    const failing = createDurableOutboxDelivery({ ...deps, retryable });
    deps.upload.mockRejectedValueOnce(new Error('upload failed'));
    await failing.run();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', failedUploadSlot: 1 });
    expect(deps.enqueue).not.toHaveBeenCalled();
    await store.update(store.getSnapshot()[0]!, { state: 'queued', error: undefined });
    await runner.run();
    expect(store.getSnapshot()[0]?.failedUploadSlot).toBeUndefined();
  });
  it("persists the first creation message as the FIFO barrier across restart", async () => {
    const first = await setup();
    await first.store.add({ ...message("first"), suspended: true });
    await first.store.add({ ...message("follow-up"), createdAt: 2 });
    const second = await setup(first.storage);
    const runner = createDurableOutboxDelivery({
      ...second.deps,
      canRun: (r) => !r.suspended,
    });
    await runner.run();
    expect(second.deps.enqueue).not.toHaveBeenCalled();
    const head = second.store.getSnapshot()[0]!;
    await second.store.update(head, { suspended: false });
    await runner.run();
    runner.wake();
    await runner.run();
    expect(
      second.deps.enqueue.mock.calls.map(([r]) => r.item.clientId),
    ).toEqual(["first", "follow-up"]);
  });
});

describe('attempted outbox records missing prepared payload', () => {
  const variants = [
    { name: 'with send markers', fields: { enqueueStarted: true, sendAtMs: 2 } },
    { name: 'without send markers', fields: {} },
  ] as const;
  const legacyProjection = () => ({ ...projection(), inputDeliveryVersion: undefined });
  const attempted = (
    state: 'sending' | 'confirming' | 'queued',
    fields: Partial<DurableOutboxRecord> = {},
  ): DurableOutboxRecord => ({ ...message(), state, ...fields });

  it.each(variants.flatMap((variant) => (['sending', 'confirming'] as const).map((state) => ({ ...variant, state }))))(
    'settles a $state record $name from host history without preparing or enqueueing again',
    async ({ state, fields }) => {
      const { store, deps, runner } = await setup();
      const anchor = { createdAt: '2026-12-01T00:00:00.000Z', rowid: 71 };
      const record = attempted(state, fields);
      await store.add(record);
      deps.projection.mockResolvedValue(legacyProjection());
      deps.history.mockResolvedValue(anchor);
      await runner.run();
      expect(deps.history).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ item: record.item }));
      expect(deps.prepare).not.toHaveBeenCalled();
      expect(deps.enqueue).not.toHaveBeenCalled();
      expect(store.getSnapshot()).toEqual([]);
      expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        item: record.item, state: 'host-owned', cleanupOutcome: 'accepted',
      }), false);
    },
  );

  it('settles a confirmed legacy record when history only reports true', async () => {
    const { store, deps, runner } = await setup();
    const record = attempted('confirming', { enqueueStarted: true, sendAtMs: 2 });
    await store.add(record);
    deps.projection.mockResolvedValue(legacyProjection());
    deps.history.mockResolvedValue(true);
    await runner.run();
    expect(deps.prepare).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: record.item, state: 'host-owned', cleanupOutcome: 'accepted',
    }), false);
  });

  it('keeps the confirmed anchor when history caching fails and settles on the next pass', async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: '2026-12-01T00:00:00.000Z', rowid: 72 };
    const record = attempted('sending');
    await store.add(record);
    deps.projection.mockResolvedValue(legacyProjection());
    deps.history.mockResolvedValue(anchor);
    const cacheHistory = vi.fn(async () => false);
    const delivery = createDurableOutboxDelivery({ ...deps, cacheHistory });
    await delivery.run();
    expect(store.getSnapshot()[0]).toMatchObject({
      state: 'host-owned', historyConfirmed: true, historyAnchor: anchor,
    });
    expect(deps.prepare).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cleanup).not.toHaveBeenCalled();
    cacheHistory.mockResolvedValue(true);
    delivery.wake();
    await delivery.run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledOnce();
  });

  it.each(variants.flatMap((variant) => (['sending', 'confirming'] as const).map((state) => ({ ...variant, state }))))(
    'holds a $state record $name for manual confirmation when history is absent',
    async ({ state, fields }) => {
      const { store, deps, runner } = await setup();
      const record = attempted(state, fields);
      await store.add(record);
      deps.projection.mockResolvedValue(legacyProjection());
      deps.history.mockResolvedValue(false);
      await runner.run();
      expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', historyConfirmation: 'unconfirmed' });
      expect(deps.history).toHaveBeenCalledOnce();
      expect(deps.prepare).not.toHaveBeenCalled();
      expect(deps.enqueue).not.toHaveBeenCalled();
      expect(deps.cleanup).not.toHaveBeenCalled();
    },
  );

  it('holds a sending record without prepared when host history is explicitly missing', async () => {
    const { store, deps, runner } = await setup();
    const record = attempted('sending');
    await store.add(record);
    deps.projection.mockResolvedValue(legacyProjection());
    deps.history.mockRejectedValue(new DeviceLinkError('NOT_FOUND', 'Message does not exist'));
    await runner.run();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', historyConfirmation: 'unconfirmed' });
    expect(deps.prepare).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cleanup).not.toHaveBeenCalled();
  });

  it.each(variants)(
    'reconciles a confirming record $name blocked behind an unsettled send after history arrives',
    async ({ fields }) => {
      const { store, deps } = await setup();
      const anchor = { createdAt: '2026-12-01T00:00:00.000Z', rowid: 73 };
      await store.add({ ...message('id-1'), state: 'failed', historyConfirmation: 'unconfirmed' });
      const blocked = { ...attempted('confirming', fields), createdAt: 2, item: message('id-2').item };
      await store.add(blocked);
      deps.history.mockResolvedValueOnce(false).mockResolvedValue(anchor);
      const runner = createDurableOutboxDelivery({
        ...deps,
        cacheHistory: async (r, passed) => (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
      });
      await runner.run();
      expect(deps.history).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ item: blocked.item }));
      expect(store.getSnapshot().map(r => r.item.clientId)).toEqual(['id-1', 'id-2']);
      expect(deps.projection).not.toHaveBeenCalled();
      expect(deps.prepare).not.toHaveBeenCalled();
      expect(deps.enqueue).not.toHaveBeenCalled();
      runner.wake('mac-a');
      await runner.run();
      expect(deps.history).toHaveBeenCalledTimes(2);
      expect(store.getSnapshot().map(r => r.item.clientId)).toEqual(['id-1']);
      expect(deps.prepare).not.toHaveBeenCalled();
      expect(deps.enqueue).not.toHaveBeenCalled();
    },
  );

  it('confirms a confirming record without prepared when the queue projection times out', async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: '2026-12-01T00:00:00.000Z', rowid: 74 };
    const record = attempted('confirming');
    await store.add(record);
    deps.projection.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
    deps.history.mockResolvedValue(anchor);
    const runner = createDurableOutboxDelivery({
      ...deps,
      cacheHistory: async (r, passed) => (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
    });
    await runner.run();
    expect(deps.history).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ item: record.item }));
    expect(deps.prepare).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toEqual([]);
  });

  it('holds a queued record marked enqueueStarted when history does not confirm it', async () => {
    const { store, deps, runner } = await setup();
    const record = attempted('queued', { enqueueStarted: true });
    await store.add(record);
    deps.projection.mockResolvedValue(legacyProjection());
    deps.history.mockResolvedValue(false);
    await runner.run();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', historyConfirmation: 'unconfirmed' });
    expect(deps.history).toHaveBeenCalledOnce();
    expect(deps.prepare).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });

  it.each([{}, { sendAtMs: 30_000 }])('still prepares and enqueues a genuinely queued unsent record (%j)', async (fields) => {
    const { store, deps, runner } = await setup();
    const record = attempted('queued', fields);
    await store.add(record);
    deps.projection.mockResolvedValue(legacyProjection());
    deps.history.mockResolvedValue(true);
    await runner.run();
    expect(deps.history).not.toHaveBeenCalled();
    expect(deps.prepare).toHaveBeenCalledOnce();
    expect(deps.enqueue).toHaveBeenCalledOnce();
  });
});

it('persists companion identity across restart and refuses a changed resource before starting enqueue', async () => {
  const { store, storage, deps } = await setup();
  const resourceRef = { collectionId: 'teammates', kind: 'bot', id: 'writer' };
  await store.add({ ...message(), resourceRef });
  const restarted = createDurableOutbox(storage); await restarted.activate('alice');
  expect(restarted.getSnapshot()[0].resourceRef).toEqual(resourceRef);
  const validateResource = vi.fn(async () => { throw new Error('ACCESS_REVOKED'); });
  const guarded = createDurableOutboxDelivery({ ...deps, store: restarted, validateResource, retryable: () => false });
  await guarded.run();
  expect(validateResource).toHaveBeenCalledTimes(1); expect(deps.enqueue).not.toHaveBeenCalled();
  expect(restarted.getSnapshot()[0]).toMatchObject({ state: 'failed', enqueueStarted: false, resourceRef });
  expect(restarted.getSnapshot()[0].item.clientId).toBe('id-1');
});

it.each([true, false])('revalidates a tapped companion message in the background before enqueue (valid=%s)', async (valid) => {
  const { store, deps } = await setup();
  const resourceRef = { collectionId: 'teammates', kind: 'bot', id: 'writer' };
  const record = { ...message(), resourceRef };
  const release = vi.fn();
  const validateResource = vi.fn(async () => {
    if (!valid) throw new Error('ACCESS_REVOKED');
  });
  const end = beginOutboxBackgroundSend(record, () => release, async () => ({ budgetMs: 8_000, end() {} }));
  try {
    await store.add(record);
    const runner = createDurableOutboxDelivery({
      ...deps, canRun: hasOutboxBackgroundSend, validateResource, retryable: () => false,
    });
    await runner.run();
    expect(validateResource).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ item: expect.objectContaining({ clientId: 'id-1' }) }), resourceRef);
    if (valid) {
      await runner.run();
      expect(deps.enqueue).toHaveBeenCalledOnce();
      expect(validateResource.mock.invocationCallOrder[0]).toBeLessThan(deps.enqueue.mock.invocationCallOrder[0]);
    } else {
      expect(deps.enqueue).not.toHaveBeenCalled();
      expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', enqueueStarted: false });
    }
  } finally { end(); }
  expect(release).toHaveBeenCalledOnce();
});

it('retains a topic binding across restart and passes it to the delivery gate', async () => {
  const { store, storage, deps } = await setup();
  const resourceRef = { collectionId: 'teammates', kind: 'bot', id: 'writer' };
  const thread = { rootSessionId: 'main', rootClientId: 'root' };
  await store.add({ ...message(), resourceRef, thread });
  const restarted = createDurableOutbox(storage); await restarted.activate('alice');
  const validateResource = vi.fn(async () => {});
  await createDurableOutboxDelivery({ ...deps, store: restarted, validateResource }).run();
  expect(validateResource).toHaveBeenCalledWith(expect.objectContaining({ thread }), resourceRef);
  expect(deps.enqueue).toHaveBeenCalledOnce();
});

it('does not drop the resource gate when its persisted identity is corrupt', async () => {
  const storage = disk();
  const store = createDurableOutbox(storage); await store.activate('alice');
  await store.add(message());
  const [key, raw] = [...storage.data.entries()][0];
  storage.data.set(key, JSON.stringify({ ...JSON.parse(raw), resourceRef: null }));
  const restarted = createDurableOutbox(storage); await restarted.activate('alice');
  expect(restarted.getSnapshot()).toEqual([]);
  expect(storage.data.has(key)).toBe(true);
});

it('cancels an enqueue if its page-independent resource check spans an account or foreground change', async () => {
  const { store, deps, deactivate } = await setup();
  await store.add({ ...message(), resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'writer' } });
  const check = deferred<void>();
  const validateResource = vi.fn(() => check.promise);
  const guarded = createDurableOutboxDelivery({ ...deps, validateResource });
  const run = guarded.run();
  for (let n = 0; n < 40 && !validateResource.mock.calls.length; n++) await Promise.resolve();
  expect(validateResource).toHaveBeenCalledTimes(1);
  deactivate(); check.resolve(); await run;
  expect(deps.enqueue).not.toHaveBeenCalled(); expect(store.getSnapshot()[0].enqueueStarted).toBe(false);
});

describe('known projection first send', () => {
  const known = (): DeliveryProjection =>
    ({ pendingQueue: [], inputDeliveryVersion: 1, clearBoundaryMs: 5 }) as unknown as DeliveryProjection;

  it('makes the enqueue the only round trip for a never-sent message', async () => {
    const { store, deps } = await setup();
    await store.add(message());
    const update = vi.spyOn(store, 'update');
    const events: string[] = [];
    await createDurableOutboxDelivery({
      ...deps, knownProjection: known,
      trace: event => events.push(event),
      onHandedOff: record => events.push(record.state),
    }).run();
    expect(events.slice(-2)).toEqual(['send accepted', 'host-owned']);
    expect(update.mock.calls.find(([, patch]) => patch.prepared)?.[1]).toMatchObject({
      state: 'sending', enqueueStarted: true,
    });
    expect(deps.projection).not.toHaveBeenCalled();
    expect(deps.enqueue).toHaveBeenCalledOnce();
    expect(store.getSnapshot()[0]).toMatchObject({
      state: 'host-owned', clearBoundaryMs: 5, retrySafe: true, prepared: { durableDelivery: true },
    });
  });

  it('reads the live boundary when a newly composed message is ahead of the cache', async () => {
    const { store, deps } = await setup();
    await store.add({ ...message(), clearBoundaryMs: 9 });
    deps.projection.mockResolvedValue({ ...projection(), clearBoundaryMs: 9 });

    await createDurableOutboxDelivery({ ...deps, knownProjection: known }).run();

    expect(deps.projection).toHaveBeenCalledOnce();
    expect(deps.enqueue).toHaveBeenCalledOnce();
    expect(deps.enqueue.mock.calls[0]?.[0].clearBoundaryMs).toBe(9);
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'host-owned' });
  });

  it('preserves the send boundary when the desktop clears before enqueue', async () => {
    const { store, deps } = await setup();
    await store.add({ ...message(), clearBoundaryMs: 5 });
    const cleared = new Error('REMOTE_OPTIMISTIC_INPUT_CLEARED: expectedClearBoundaryMs=5; currentClearBoundaryMs=9');
    deps.enqueue.mockRejectedValueOnce(cleared);
    deps.projection.mockResolvedValue({ ...projection(), clearBoundaryMs: 9 });

    const settled = deferred<DurableOutboxRecord>();
    const unsubscribe = store.subscribe(() => {
      const record = store.getSnapshot()[0];
      if (record?.state === 'failed' || record?.state === 'host-owned') settled.resolve(record);
    });
    try {
      await createDurableOutboxDelivery({
        ...deps, knownProjection: known, staleClearBoundary: (error) => error === cleared,
      }).run();

      expect(await settled.promise).toMatchObject({
        state: 'failed', clearBoundaryMs: 5, enqueueStarted: false, error: deps.clearedMessage,
      });
      expect(deps.projection).toHaveBeenCalledOnce();
      expect(deps.enqueue).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
    }
  });

  it('asks the host once after it refuses a stale known clear boundary', async () => {
    const { store, deps } = await setup();
    await store.add(message());
    const cleared = new Error('REMOTE_OPTIMISTIC_INPUT_CLEARED: expectedClearBoundaryMs=5; currentClearBoundaryMs=9');
    deps.enqueue.mockRejectedValueOnce(cleared);
    deps.projection.mockResolvedValue({ ...projection('id-1'), clearBoundaryMs: 9 } as DeliveryProjection);
    const knownProjection = vi.fn(known);
    await createDurableOutboxDelivery({
      ...deps, knownProjection, staleClearBoundary: (error) => error === cleared,
    }).run();
    await vi.waitFor(() => expect(deps.enqueue).toHaveBeenCalledTimes(2));
    expect(knownProjection).toHaveBeenCalledOnce();
    expect(deps.projection).toHaveBeenCalledOnce();
    expect(deps.enqueue.mock.calls[1]?.[0]).toMatchObject({ clearBoundaryMs: 9, enqueueStarted: true });
    await vi.waitFor(() => expect(store.getSnapshot()[0]).toMatchObject({ state: 'host-owned' }));
  });
});

it.each([false, true])('overlaps first-send reads and respects owner loss (owner lost: %s)', async (ownerLost) => {
  const { store, deps, deactivate } = await setup();
  await store.add(message());
  const pendingProjection = deferred<DeliveryProjection>();
  deps.projection.mockReturnValueOnce(pendingProjection.promise);
  const session = { id: 'session', workingDir: '/dialogue' } as RemoteSession;
  const read = vi.fn(async () => session);
  const run = createDurableOutboxDelivery({ ...deps, readSessionForPreparation: read }).run();
  for (let n = 0; n < 40 && !deps.projection.mock.calls.length; n++) await Promise.resolve();
  try {
    expect(deps.projection).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
    expect(deps.enqueue).not.toHaveBeenCalled();
  } finally {
    if (ownerLost) deactivate();
    pendingProjection.resolve({ ...projection('id-1'), clearBoundaryMs: 9 });
    await run;
  }
  if (ownerLost) {
    expect(deps.enqueue).not.toHaveBeenCalled();
  } else {
    expect(deps.prepare).toHaveBeenCalledWith(expect.anything(), session);
    expect(deps.enqueue).toHaveBeenCalledWith(expect.objectContaining({ clearBoundaryMs: 9, enqueueStarted: true }));
  }
});

describe('outbox projection authority', () => {
  const bindProjection = (record: DurableOutboxRecord) =>
    bindOutboxProjection(remoteSessionStore, record.item.sessionId, record.deviceId, () => 0);

  it('applies the enqueue response after the preflight projection advances authority', async () => {
    const { store, deps } = await setup();
    await store.add(message());
    remoteSessionStore.clear();
    try {
      deps.enqueue.mockResolvedValue({ ...projection(), queuePaused: true });
      await createDurableOutboxDelivery({ ...deps, bindProjection }).run();

      expect(remoteSessionStore.getInputProjection('session-a').queuePaused).toBe(true);
      expect(store.getSnapshot()[0]).toMatchObject({ state: 'host-owned' });
    } finally {
      remoteSessionStore.clear();
    }
  });

  it('keeps host acceptance but discards the previous connection snapshot after reconnect', async () => {
    const { store, deps } = await setup();
    await store.add(message());
    remoteSessionStore.clear();
    const appliedEpochs: number[] = [];
    let epoch = 0;
    deps.enqueue.mockImplementation(async () => {
      epoch = 1;
      return { ...projection(), queuePaused: true };
    });
    try {
      await createDurableOutboxDelivery({
        ...deps,
        bindProjection(record) {
          const apply = bindOutboxProjection(remoteSessionStore, record.item.sessionId, record.deviceId, () => epoch);
          return (snapshot) => {
            const appliedEpoch = apply(snapshot);
            if (appliedEpoch !== undefined) appliedEpochs.push(appliedEpoch);
          };
        },
      }).run();

      expect(appliedEpochs).toEqual([0]);
      expect(remoteSessionStore.getInputProjection('session-a').queuePaused).toBe(false);
      expect(store.getSnapshot()[0]).toMatchObject({ state: 'host-owned' });
    } finally {
      remoteSessionStore.clear();
    }
  });

  it('discards a late reconciliation after a newer push and a concurrent read for the same task', async () => {
    const { store, deps } = await setup();
    await store.add({ ...message('old'), state: 'host-owned', retrySafe: true });
    await store.add(message('new'));
    remoteSessionStore.clear();
    const oldStarted = deferred<void>();
    const newStarted = deferred<void>();
    const oldProjection = deferred<DeliveryProjection>();
    const newProjection = deferred<DeliveryProjection>();
    const oldReconciled = deferred<void>();
    const allowNewProjection = deferred<void>();
    deps.projection.mockImplementation((record) => {
      if (record.item.clientId === 'old') {
        oldStarted.resolve();
        return oldProjection.promise;
      }
      newStarted.resolve();
      return newProjection.promise;
    });
    deps.history.mockImplementation(async () => {
      oldReconciled.resolve();
      return false;
    });
    const delivery = createDurableOutboxDelivery({
      ...deps,
      bindProjection,
      sessionPolicy: async (record) => {
        if (record.item.clientId === 'new') await allowNewProjection.promise;
        return 'deliver';
      },
    });
    const run = delivery.run();
    try {
      await oldStarted.promise;
      remoteSessionStore.setInputProjection('session-a', projection());
      allowNewProjection.resolve();
      await newStarted.promise;
      oldProjection.resolve({ ...projection('old', 'pending'), queuePaused: true });
      await oldReconciled.promise;

      expect(remoteSessionStore.getInputProjection('session-a').queuePaused).toBe(false);
    } finally {
      allowNewProjection.resolve();
      oldProjection.resolve(projection('old', 'pending'));
      newProjection.resolve(projection('new'));
      await run;
      remoteSessionStore.clear();
    }
  });
});

it('starts a newly added message while another task is still being delivered', async () => {
  const { store, deps, runner } = await setup();
  await store.add(message('slow', 'session-a'));
  const slow = deferred<DeliveryProjection>();
  deps.enqueue.mockImplementationOnce(() => slow.promise);
  const first = runner.run();
  await vi.waitFor(() => expect(deps.enqueue).toHaveBeenCalledOnce());
  await store.add(message('fresh', 'session-b'));
  await runner.run();
  expect(deps.enqueue.mock.calls.map(([r]) => r.item.clientId)).toEqual(['slow', 'fresh']);
  slow.resolve(projection('slow'));
  await first;
});

it('frees each delivery slot as soon as that delivery settles, not when its whole batch does', async () => {
  const { store, deps, runner } = await setup();
  await store.add(message('slow', 'session-a'));
  await store.add(message('fast', 'session-b'));
  const slow = deferred<DeliveryProjection>();
  deps.enqueue.mockImplementation((r: DurableOutboxRecord) =>
    r.item.clientId === 'slow' ? slow.promise : Promise.resolve(projection(r.item.clientId)));
  const batch = runner.run();
  await vi.waitFor(() => expect(store.getSnapshot().find((r) => r.item.clientId === 'fast')?.state).toBe('host-owned'));
  await store.add(message('third', 'session-c'));
  await runner.run();
  await vi.waitFor(() =>
    expect(deps.enqueue.mock.calls.map(([r]) => r.item.clientId)).toContain('third'));
  slow.resolve(projection('slow'));
  await batch;
});

describe('offline durable creation, monotonic ordering, and peer wake gating', () => {
  it('preserves FIFO after a clock correction and restart without inflating timestamps', async () => {
    const storage = disk();
    const first = await setup(storage);
    await first.store.add({ ...message('m1', 'session-order'), createdAt: 30_000, sendAtMs: 30_000 });
    const { store, runner } = await setup(storage);
    await store.add({ ...message('m2', 'session-order'), createdAt: 4_000 });
    expect(store.getSnapshot().map(({ item, createdAt, localSeq }) => [item.clientId, createdAt, localSeq]))
      .toEqual([['m1', 30_000, 1], ['m2', 4_000, 2]]);

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(5_000);
    try {
      await runner.run();
      await runner.run();
      expect(store.getSnapshot().map(({ sendAtMs }) => sendAtMs)).toEqual([30_000, 5_000]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('creates missing project+worktree sessions via createMissingSession, runs afterHostSessionReady, and flushes FIFO follow-ups', async () => {
    const { store, deps } = await setup();
    const steps: string[] = [];
    let sessionCreated = false;
    const first: DurableOutboxRecord = {
      ...message('first', 'session-wt'),
      createdAt: 100,
      creation: {
        deviceName: 'Mac Studio',
        needsHostCreation: true,
        planModeArm: false,
        restorePermissionMode: null,
        draft: {
          agentKind: 'codex',
          workspaceKind: 'project',
          workingDir: '/repo',
          model: 'gpt-5',
          providerId: 'openai',
          effort: 'high',
          permissionMode: 'ask',
          fastMode: false,
          firstMessage: 'first',
        },
        worktree: {
          workingDir: '/repo',
          recoveryKey: 'rk-1',
          worktreeAccountId: 'acct-1',
        },
      },
    };
    const followUp: DurableOutboxRecord = { ...message('second', 'session-wt'), createdAt: 101 };
    await store.add(first);
    await store.add(followUp);
    expect(isPendingHostCreation(first)).toBe(true);

    const delivery = createDurableOutboxDelivery({
      ...deps,
      session: async () => (sessionCreated ? ({ id: 'session-wt', workingDir: '/repo/.worktrees/wt-1', status: 'active' } as RemoteSession) : null),
      createMissingSession: async (record, updateRecord) => {
        steps.push(`create:${record.item.clientId}`);
        sessionCreated = true;
        await updateRecord({
          creation: {
            ...record.creation!,
            worktree: { ...record.creation!.worktree!, createdPath: '/repo/.worktrees/wt-1' },
          },
        });
        return true;
      },
      afterHostSessionReady: async (record) => {
        steps.push(`ready:${record.item.clientId}`);
      },
      enqueue: vi.fn(async (record) => {
        steps.push(`enqueue:${record.item.clientId}`);
        return projection(record.item.clientId);
      }),
    });

    await delivery.run();
    await delivery.run();
    expect(steps).toEqual([
      'create:first',
      'ready:first',
      'enqueue:first',
      'enqueue:second',
    ]);
    expect(store.getSnapshot().every((r) => r.state === 'host-owned')).toBe(true);
  });

  it('persists failureKind on terminal worktree/model creation failure and recovers in place when updated', async () => {
    const { store, deps } = await setup();
    let sessionCreated = false;
    const record: DurableOutboxRecord = {
      ...message('first', 'session-recover'),
      createdAt: 200,
      creation: {
        deviceName: 'Mac Studio',
        needsHostCreation: true,
        planModeArm: false,
        restorePermissionMode: null,
        draft: {
          agentKind: 'codex',
          workspaceKind: 'project',
          workingDir: '/repo',
          model: 'bad-model',
          providerId: 'openai',
          effort: 'high',
          permissionMode: 'ask',
          fastMode: false,
          firstMessage: 'hello',
        },
        worktree: {
          workingDir: '/repo',
          recoveryKey: 'rk-2',
          worktreeAccountId: 'acct-1',
        },
      },
    };
    await store.add(record);

    const createdDirs: string[] = [];
    const delivery = createDurableOutboxDelivery({
      ...deps,
      retryable: isAutoRecoveringRemoteError,
      session: async () => (sessionCreated ? ({ id: 'session-recover', workingDir: '/repo', status: 'active' } as RemoteSession) : null),
      classifyCreationFailure: classifyOutboxCreationFailure,
      createMissingSession: async (current) => {
        if (!current.creation?.worktree?.fallbackToBaseDir) {
          throw new OutboxCreationError('worktree', 'Branch conflict');
        }
        sessionCreated = true;
        createdDirs.push(current.creation.draft.workingDir);
        return true;
      },
    });

    await delivery.run();
    const failed = store.getSnapshot()[0]!;
    expect(failed.state).toBe('failed');
    expect(failed.creation?.failureKind).toBe('worktree');
    expect(hasUncreatedHostSession(failed)).toBe(true);

    await store.update(failed, {
      state: 'queued',
      suspended: false,
      error: undefined,
      creation: {
        ...failed.creation!,
        needsHostCreation: true,
        failureKind: undefined,
        draft: { ...failed.creation!.draft, workingDir: '/repo' },
        worktree: { ...failed.creation!.worktree!, fallbackToBaseDir: true },
      },
    });
    await delivery.run();
    expect(createdDirs).toEqual(['/repo']);
    expect(store.getSnapshot()[0]?.state).toBe('host-owned');
  });

  it.each(['wait', 'discard'] as const)('stops counting a created task as starting when the session policy says %s', async (policy) => {
    const { store, deps } = await setup();
    const base = message('first-message', 'session-policy');
    await store.add({
      ...base,
      creation: {
        draft: { agentKind: 'codex', workspaceKind: 'project', workingDir: '/repo', model: 'gpt-5', providerId: 'openai',
          effort: 'medium', permissionMode: 'ask', fastMode: false, firstMessage: 'hello' },
        needsHostCreation: true, deviceName: 'Mac', planModeArm: false, restorePermissionMode: null,
      },
    });
    const delivery = createDurableOutboxDelivery({
      ...deps,
      retryable: () => false,
      session: async () => null,
      createMissingSession: async () => {
        remoteSessionStore.markSessionStarting('session-policy', 'first-message');
        return true;
      },
      sessionPolicy: async () => policy,
    });
    await delivery.run();
    expect(remoteSessionStore.isSessionStarting('session-policy')).toBe(false);
  });

  it('stops counting a created task as starting when its first message cannot follow', async () => {
    const { store, deps } = await setup();
    const base = message('first-message', 'session-half-created');
    await store.add({
      ...base,
      creation: {
        draft: { agentKind: 'codex', workspaceKind: 'project', workingDir: '/repo', model: 'gpt-5', providerId: 'openai',
          effort: 'medium', permissionMode: 'ask', fastMode: false, firstMessage: 'hello' },
        needsHostCreation: true, deviceName: 'Mac', planModeArm: false, restorePermissionMode: null,
      },
    });
    const delivery = createDurableOutboxDelivery({
      ...deps,
      retryable: () => false,
      session: async () => null,
      createMissingSession: async () => {
        remoteSessionStore.markSessionStarting('session-half-created', 'first-message');
        return true;
      },
      afterHostSessionReady: async () => {
        expect(remoteSessionStore.isSessionStarting('session-half-created')).toBe(true);
        throw new Error('model setup failed');
      },
    });
    await delivery.run();
    expect(store.getSnapshot()[0]?.state).toBe('failed');
    expect(remoteSessionStore.isSessionStarting('session-half-created')).toBe(false);
  });

  it('keeps retryable upload failures queued without marking failedUploadSlot', async () => {
    const { store, deps } = await setup();
    const record: DurableOutboxRecord = {
      ...message('img-msg', 'session-upload'),
      item: {
        ...message('img-msg', 'session-upload').item,
        attachmentSlots: [null],
        slotMeta: [{ kind: 'image', previewUri: 'file:///photo.jpg', name: 'photo.jpg' }],
        slotByLocalId: { local1: 0 },
        waitingIds: ['local1'],
      },
      uploads: [{
        slot: 0,
        fileName: 'slot-0.jpg',
        name: 'photo.jpg',
        size: 100,
        mimeType: 'image/jpeg',
        kind: 'image',
      }],
    };
    await store.add(record);
    const retryableErr = Object.assign(new Error('附件上传超时'), { retryable: true });
    let attempts = 0;
    const delivery = createDurableOutboxDelivery({
      ...deps,
      retryable: isAutoRecoveringRemoteError,
      upload: async () => {
        attempts += 1;
        if (attempts === 1) throw retryableErr;
        return {
          id: 'att-1',
          name: 'photo.jpg',
          path: 'cindy-oss-attach://key-1',
          url: 'cindy-oss-attach://key-1',
          category: 'image',
          mimeType: 'image/jpeg',
          ext: '.jpg',
          size: 100,
        };
      },
    });

    await delivery.run();
    const afterFirst = store.getSnapshot()[0]!;
    expect(afterFirst.state).toBe('queued');
    expect(afterFirst.failedUploadSlot).toBeUndefined();

    delivery.wake();
    await delivery.run();
    expect(store.getSnapshot()[0]?.state).toBe('host-owned');
  });

  it('retains the OSS receipt and object across a failed slot write and acknowledges after retry commits', async () => {
    const storage = disk();
    const { store, deps } = await setup(storage);
    const record = message();
    const pendingTransfer = { kind: 'oss' as const, transferId: 'receipt-1', key: 'uploads/key-1',
      sha256: 'a'.repeat(64), mimeType: 'image/jpeg' };
    record.item.attachmentSlots = [null];
    record.uploads = [{ slot: 0, fileName: 'slot-0.jpg', name: 'photo.jpg', kind: 'image', size: 100, pendingTransfer }];
    await store.add(record);
    const attachment = { id: 'photo', name: 'photo.jpg', ext: '.jpg', size: 100, category: 'image' as const,
      mimeType: 'image/jpeg', path: buildAttachmentOssRef({ ossKey: pendingTransfer.key }) };
    const acknowledgeUpload = vi.fn(async () => {
      const row = JSON.parse([...storage.data.values()][0]!) as DurableOutboxRecord;
      expect(row.item.attachmentSlots).toEqual([attachment]);
      expect(row.uploads[0]?.pendingTransfer).toBeUndefined();
    });
    configureNativeBackgroundUploadRuntime({ platform: 'ios', native: { startUpload: vi.fn(), acknowledgeUpload } });
    const write = storage.setItem;
    let failSlotWrite = true;
    storage.setItem = async (key, value) => {
      if (failSlotWrite && JSON.parse(value).item.attachmentSlots[0]) throw new Error('disk full');
      await write(key, value);
    };
    const discardUploads = vi.fn();
    const upload = vi.fn(async (_row, source) => {
      expect(source.pendingTransfer).toEqual(pendingTransfer);
      return attachment;
    });
    const delivery = createDurableOutboxDelivery({ ...deps, upload, discardUploads, onUploadCommitted: finishDurableUploadTransfer, retryable: () => true });
    try {
      await delivery.run();
      expect(store.getSnapshot()[0]?.uploads[0]?.pendingTransfer).toEqual(pendingTransfer);
      expect(acknowledgeUpload).not.toHaveBeenCalled();
      expect(discardUploads).not.toHaveBeenCalled();
      failSlotWrite = false;
      delivery.wake();
      await delivery.run();
      expect(acknowledgeUpload).toHaveBeenCalledExactlyOnceWith(pendingTransfer.transferId);
      await expect(acknowledgeUpload.mock.results[0]?.value).resolves.toBeUndefined();
    } finally {
      configureNativeBackgroundUploadRuntime({ platform: 'unknown', native: null });
    }
  });

  it('pauses canConnectOutboxPeer when local network is unavailable or peer circuit is open', () => {
    const link = { status: 'online', getPresenceAvailability: () => true };
    const checks = { isDeviceUnresponsive: () => false, isDeviceRevoked: () => false };
    expect(canConnectOutboxPeer(link, 'mac-1', {
      ...checks, localNetwork: { status: 'available' },
    })).toBe(true);
    expect(canConnectOutboxPeer(link, 'mac-1', {
      ...checks, localNetwork: { status: 'unavailable' },
    })).toBe(false);
    expect(canConnectOutboxPeer(link, 'mac-1', {
      ...checks, localNetwork: { status: 'available' },
      isDeviceUnresponsive: (id) => id === 'mac-1',
    })).toBe(false);
  });

  it.each([
    { status: 'offline', presence: true, direct: false, blocked: undefined },
    { status: 'online', presence: null, direct: false, blocked: undefined },
    { status: 'online', presence: false, direct: true, blocked: undefined },
    { status: 'online', presence: true, direct: false, blocked: 'revoked' },
    { status: 'online', presence: null, direct: true, blocked: 'circuit' },
  ])('keeps a LAN peer paused with %j despite an online relay', ({ status, presence, direct, blocked }) => {
    const link = {
      status: 'online',
      getConnectionState: (id: string) => id === 'pc' ? { status, usingRetainedDirect: direct } : { status: 'online' },
      getPresenceAvailability: (id: string) => id === 'pc' ? presence : true,
    };
    expect(canConnectOutboxPeer(link, 'pc', {
      localNetwork: { status: 'unavailable', connectedType: 'WIFI' },
      isDeviceUnresponsive: id => id === 'pc' && blocked === 'circuit',
      isDeviceRevoked: id => id === 'pc' && blocked === 'revoked',
    })).toBe(false);
  });

  it.each(['presence', 'retained direct'] as const)('delivers once on a connected LAN with %s evidence', async evidence => {
    const { store, deps } = await setup();
    const record = message();
    await store.add(record);
    const direct = evidence === 'retained direct';
    const link = {
      status: direct ? 'offline' : 'online',
      getConnectionState: () => ({ status: 'online', usingRetainedDirect: direct }),
      getPresenceAvailability: () => direct ? null : true,
    };
    const delivery = createDurableOutboxDelivery({
      ...deps,
      canRun: r => canConnectOutboxPeer(link, r.deviceId, {
        localNetwork: localNetworkStore.getSnapshot(),
        isDeviceUnresponsive: () => false,
        isDeviceRevoked: () => false,
      }),
    });
    const scan = async () => {
      delivery.wake(record.deviceId);
      await delivery.run();
    };
    try {
      localNetworkStore.update({ type: 'NONE', isConnected: false });
      await scan();
      expect(deps.projection).not.toHaveBeenCalled();
      expect(deps.enqueue).not.toHaveBeenCalled();
      expect(store.getSnapshot()).toEqual([record]);
      localNetworkStore.update({ type: 'WIFI', isConnected: true, isInternetReachable: false });
      deps.enqueue.mockRejectedValueOnce(new Error('response lost'));
      await scan();
      expect(store.getSnapshot()[0]?.state).toBe('confirming');
      deps.projection.mockResolvedValue(projection(record.item.clientId, 'pending'));
      await scan();
      await scan();
      expect(deps.enqueue).toHaveBeenCalledOnce();
      expect(deps.enqueue.mock.calls[0]?.[0].item.clientId).toBe(record.item.clientId);
      expect(store.getSnapshot()[0]?.state).toBe('host-owned');
    } finally {
      delivery.stop();
      localNetworkStore.update();
    }
  });

  it('re-enters afterHostSessionReady after a transient failure before enqueuing the first message', async () => {
    const { store, deps } = await setup();
    let sessionCreated = false;
    let createCalls = 0;
    let postCreateCalls = 0;
    const record: DurableOutboxRecord = {
      ...message('first', 'session-post-create'),
      createdAt: 300,
      creation: {
        deviceName: 'Mac Studio',
        needsHostCreation: true,
        planModeArm: false,
        restorePermissionMode: null,
        draft: {
          agentKind: 'codex',
          workspaceKind: 'project',
          workingDir: '/repo',
          model: 'gpt-5',
          providerId: 'openai',
          effort: 'medium',
          permissionMode: 'ask',
          fastMode: false,
          firstMessage: 'hello',
        },
        orcaEnable: { workerAgent: 'codex', workerRole: 'reviewer' } as never,
      },
    };
    await store.add(record);

    const delivery = createDurableOutboxDelivery({
      ...deps,
      retryable: isAutoRecoveringRemoteError,
      session: async () => (sessionCreated ? ({ id: 'session-post-create', workingDir: '/repo', status: 'active' } as RemoteSession) : null),
      createMissingSession: async () => {
        createCalls += 1;
        sessionCreated = true;
        return true;
      },
      afterHostSessionReady: async (current, updateRecord) => {
        postCreateCalls += 1;
        if (postCreateCalls === 1) {
          throw new DeviceLinkError('BACKPRESSURE', 'queue busy');
        }
        await updateRecord({
          creation: {
            ...current.creation!,
            collabApplied: true,
          },
        });
      },
    });

    await delivery.run();
    const afterFirst = store.getSnapshot()[0]!;
    expect(createCalls).toBe(1);
    expect(postCreateCalls).toBe(1);
    expect(afterFirst.state).toBe('queued');
    expect(afterFirst.creation?.hostCreated).toBe(true);
    expect(afterFirst.creation?.collabApplied).toBeUndefined();
    expect(deps.enqueue).not.toHaveBeenCalled();

    delivery.wake(record.deviceId);
    await delivery.run();
    expect(createCalls).toBe(1);
    expect(postCreateCalls).toBe(2);
    expect(deps.enqueue).toHaveBeenCalledOnce();
    expect(store.getSnapshot()[0]?.creation?.collabApplied).toBe(true);
    expect(store.getSnapshot()[0]?.state).toBe('host-owned');
  });

  it('preserves queued follow-ups until remote cancellation succeeds and stops on a cleanup refusal', async () => {
    const { store, deps } = await setup();
    const record: DurableOutboxRecord = {
      ...message('cancel-first', 'session-cancel-reconcile'),
      createdAt: 400,
      state: 'confirming',
      cancelRequested: true,
      creation: {
        deviceName: 'Mac Studio',
        hostCreateStarted: true,
        planModeArm: false,
        restorePermissionMode: null,
        draft: {
          agentKind: 'codex',
          workspaceKind: 'project',
          workingDir: '/repo',
          model: 'gpt-5',
          providerId: 'openai',
          effort: 'medium',
          permissionMode: 'ask',
          fastMode: false,
          firstMessage: 'hello',
        },
      },
    };
    await store.add(record);
    await store.add(message('follow-up', record.item.sessionId));

    let cancelCalls = 0;
    const leave = vi.fn();
    const other = vi.fn();
    const unsubscribe = observeConfirmedCreationCancellation(store, record.accountId, record.deviceId, record.item.sessionId, leave);
    const unsubscribeOther = observeConfirmedCreationCancellation(store, record.accountId, 'other-device', record.item.sessionId, other);
    const delivery = createDurableOutboxDelivery({
      ...deps,
      retryable: isAutoRecoveringRemoteError,
      cancelUncreatedSession: async () => {
        cancelCalls += 1;
        if (cancelCalls === 1) throw new DeviceLinkError('INVOKE_TIMEOUT', 'timeout');
        if (cancelCalls === 2) throw Object.assign(new Error('dirty worktree'), { code: 'PRECONDITION_FAILED' });
        return true;
      },
    });

    await delivery.run();
    expect(cancelCalls).toBe(1);
    expect(store.getSnapshot()).toHaveLength(2);
    expect(store.getSnapshot()[0]?.state).toBe('confirming');
    expect(deps.cleanup).not.toHaveBeenCalled();

    delivery.wake(record.deviceId);
    await delivery.run();
    expect(cancelCalls).toBe(2);
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', cancelRequested: true });
    expect(store.getSnapshot()[1]).toMatchObject({ state: 'queued' });
    expect(deps.cleanup).not.toHaveBeenCalled();
    delivery.wake(record.deviceId);
    await delivery.run();
    expect(cancelCalls).toBe(2);
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(leave).not.toHaveBeenCalled();

    await store.update(store.getSnapshot()[0]!, { state: 'confirming', error: undefined });
    await delivery.run();
    expect(cancelCalls).toBe(3);
    expect(deps.cleanup).toHaveBeenCalledWith(expect.objectContaining({ cancelRequested: true }), true);
    expect(store.getSnapshot()[0]).toMatchObject({ cleanupOutcome: 'cancelled', item: { clientId: 'follow-up' } });
    await delivery.run();
    expect(store.getSnapshot()).toHaveLength(0);
    expect(leave).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();
    unsubscribe();
    unsubscribeOther();
  });

  it.each(['before', 'during'] as const)('uses a pushed user row %s a stale history read after a lost reply', async timing => {
    const { store, deps } = await setup();
    await store.add(message());
    deps.enqueue.mockRejectedValueOnce(new Error('lost reply'));
    let observed = false;
    const runner = createDurableOutboxDelivery({ ...deps, observedHistory: () => observed });
    await runner.run();
    expect(store.getSnapshot()[0]?.state).toBe('confirming');
    observed = timing === 'before';
    deps.history.mockImplementation(async () => {
      observed = true;
      return false;
    });
    runner.wake('mac-a');
    await runner.run();
    expect(deps.enqueue).toHaveBeenCalledOnce();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.history).toHaveBeenCalledTimes(timing === 'before' ? 0 : 1);
  });

  it('rotates slow history checks by client identity as the due list changes', async () => {
    const { store, deps } = await setup();
    for (const client of ['a', 'b', 'c']) {
      await store.add({ ...message(client), state: 'host-owned', retrySafe: true });
    }
    const checks: string[] = [];
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const runner = createDurableOutboxDelivery({
      ...deps,
      history: async record => {
        checks.push(record.item.clientId);
        now += 6_000;
        if (checks.length === 6) runner.stop();
        return false;
      },
    });
    try {
      await runner.run();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(checks).toEqual(['a', 'b', 'c', 'a', 'b', 'c']);
      expect(deps.enqueue).not.toHaveBeenCalled();
    } finally {
      runner.stop();
      clock.mockRestore();
    }
  });

  it('allows a fresh manual retry immediately but backs off the same waiting retry during history scans', async () => {
    const { store, deps } = await setup();
    const retry = { ...message('retry', 'other'), enqueueStarted: true, retryAfterConfirmedMiss: true as const };
    await store.add(retry);
    let waits = 0;
    const stalled = deferred<boolean>();
    const runner = createDurableOutboxDelivery({
      ...deps,
      sessionPolicy: async record => {
        if (record.item.clientId !== 'retry') return 'deliver';
        if (++waits > 4) runner.stop();
        return 'wait';
      },
      history: async () => stalled.promise,
    });
    await runner.run();
    expect(waits).toBe(1);
    const failed = await store.update(store.getSnapshot()[0]!, { state: 'failed' });
    await store.update(failed, { state: 'queued' });
    for (const client of ['a', 'b']) await store.add({ ...message(client), state: 'host-owned', retrySafe: true });
    const running = runner.run();
    try {
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(waits).toBe(2);
      await runner.run();
      expect(waits).toBe(2);
      runner.wake('mac-a');
      await runner.run();
      expect(waits).toBe(3);
      expect(deps.enqueue).not.toHaveBeenCalled();
    } finally {
      runner.stop();
      stalled.resolve(false);
      await running;
    }
  });

  it('keeps a delivery slot for new sends while old history reads stall across scans', async () => {
    const { store, deps, runner } = await setup();
    for (const client of ['older', 'old']) {
      await store.add({ ...message(client), state: 'host-owned', retrySafe: true });
    }
    const stalled = deferred<boolean>();
    deps.history.mockImplementation(() => stalled.promise);
    const running = runner.run();
    try {
      await vi.waitFor(() => expect(deps.history).toHaveBeenCalled());
      await runner.run();
      await store.add({ ...message('new'), deviceId: 'mac-b' });
      await runner.run();
      expect(deps.enqueue.mock.calls.map(([r]) => r.item.clientId)).toEqual(['new']);
      expect(deps.history).toHaveBeenCalledOnce();
    } finally {
      stalled.resolve(true);
      await running;
    }
    await vi.waitFor(() => expect(deps.cleanup).toHaveBeenCalledTimes(2));
    expect(store.getSnapshot().map(r => r.item.clientId)).toEqual(['new']);
    expect(deps.enqueue).toHaveBeenCalledOnce();
    runner.stop();
  });

  it('reports one history confirmation when local cache persistence trails server history', async () => {
    const { store, deps } = await setup();
    await store.add({ ...message(), state: 'host-owned', retrySafe: true });
    deps.history.mockResolvedValue(true);
    const trace = vi.fn();
    let cached = false;
    const runner = createDurableOutboxDelivery({ ...deps, trace, cacheHistory: async () => cached });
    await runner.run();
    expect(store.getSnapshot()[0]?.historyConfirmed).toBe(true);
    cached = true;
    runner.wake('mac-a');
    await runner.run();
    expect(store.getSnapshot()).toEqual([]);
    expect(trace.mock.calls.filter(([name]) => name === 'send history confirmed')).toHaveLength(1);
    expect(deps.enqueue).not.toHaveBeenCalled();
  });

  it('remembers recovery during a failed attempt without duplicating it or waking another device', async () => {
    const { store, deps } = await setup();
    await store.add({ ...message('a', 's-a'), deviceId: 'dev-a' });
    await store.add({ ...message('b', 's-b'), deviceId: 'dev-b' });
    const calls: string[] = [];
    const trace = vi.fn();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const delivery = createDurableOutboxDelivery({
      ...deps, trace,
      retryable: () => true,
      projection: async record => {
        calls.push(record.deviceId);
        await pending;
        throw new DeviceLinkError('DEVICE_OFFLINE', 'offline');
      },
    });
    const running = delivery.run();
    await vi.waitFor(() => expect(calls).toEqual(['dev-a', 'dev-b']));
    delivery.wake('dev-a');
    delivery.wake('dev-a');
    await delivery.run();
    expect(calls).toHaveLength(2);
    release();
    await running;
    await vi.waitFor(() => expect(calls).toEqual(['dev-a', 'dev-b', 'dev-a']));
    expect(trace).toHaveBeenCalledWith('send attempt failed', expect.objectContaining({
      phase: 'projection', phaseMs: expect.any(Number),
    }));
    await delivery.run();
    expect(calls).toHaveLength(3);
    delivery.stop();
  });

  it('does not lose a device wake while persisting a retryable failure with a free slot', async () => {
    const { store, deps } = await setup();
    await store.add({ ...message('a', 's-a'), deviceId: 'dev-a' });
    const pending = store.update.bind(store);
    let release!: () => void;
    const written = new Promise<void>(resolve => { release = resolve; });
    let writing = false;
    vi.spyOn(store, 'update').mockImplementation(async (record, patch) => {
      if (patch.error === 'offline') {
        writing = true;
        await written;
      }
      return pending(record, patch);
    });
    deps.projection.mockRejectedValueOnce(new DeviceLinkError('DEVICE_OFFLINE', 'offline'));
    const delivery = createDurableOutboxDelivery(deps);
    const running = delivery.run();
    await vi.waitFor(() => expect(writing).toBe(true));
    delivery.wake('dev-a');
    await delivery.run();
    expect(deps.enqueue).not.toHaveBeenCalled();
    release();
    await running;
    await vi.waitFor(() => expect(deps.enqueue).toHaveBeenCalledOnce());
    delivery.stop();
  });

  it('device-scoped wake(deviceId) clears backoff only for the recovered device', async () => {
    const { store, deps } = await setup();
    const recA = { ...message('m-a', 'sess-a'), deviceId: 'dev-a' };
    const recB = { ...message('m-b', 'sess-b'), deviceId: 'dev-b' };
    await store.add(recA);
    await store.add(recB);

    const calls: string[] = [];
    const delivery = createDurableOutboxDelivery({
      ...deps,
      retryable: () => true,
      projection: async (r) => {
        calls.push(r.deviceId);
        throw new Error('offline');
      },
    });

    await delivery.run();
    expect(calls).toEqual(['dev-a', 'dev-b']);
    calls.length = 0;

    delivery.wake('dev-a');
    await delivery.run();
    expect(calls).toEqual(['dev-a']);
  });

  it('defers precreated worktree recovery while project-folder fallback or cancel reconciliation is pending', () => {
    const baseCreation = {
      deviceName: 'Mac Studio',
      needsHostCreation: true as const,
      planModeArm: false,
      restorePermissionMode: null,
      draft: {
        agentKind: 'codex' as const,
        workspaceKind: 'project' as const,
        workingDir: '/repo',
        model: 'gpt-5',
        providerId: 'openai',
        effort: 'medium',
        permissionMode: 'ask',
        fastMode: false,
        firstMessage: 'hello',
      },
      worktree: {
        workingDir: '/repo',
        recoveryKey: 'rk-fallback',
        worktreeAccountId: 'acct-1',
        createStarted: true,
        fallbackToBaseDir: true,
      },
    };
    const fallbackRecord: DurableOutboxRecord = {
      ...message('m-fallback', 'sess-fallback'),
      deviceId: 'pc-1',
      creation: baseCreation,
    };
    expect(shouldDeferPrecreatedWorktreeRecovery([fallbackRecord], { deviceId: 'pc-1', sessionId: 'sess-fallback' })).toBe(true);
    expect(shouldDeferPrecreatedWorktreeRecovery([fallbackRecord], { deviceId: 'pc-2', sessionId: 'sess-fallback' })).toBe(false);

    const cancellingRecord: DurableOutboxRecord = {
      ...message('m-cancel', 'sess-cancel'),
      deviceId: 'pc-1',
      state: 'confirming',
      cancelRequested: true,
      creation: { ...baseCreation, needsHostCreation: undefined },
    };
    expect(shouldDeferPrecreatedWorktreeRecovery([cancellingRecord], { deviceId: 'pc-1', sessionId: 'sess-cancel' })).toBe(true);

    const settledRecord: DurableOutboxRecord = {
      ...cancellingRecord,
      state: 'host-owned',
      cleanupOutcome: 'cancelled',
    };
    expect(shouldDeferPrecreatedWorktreeRecovery([settledRecord], { deviceId: 'pc-1', sessionId: 'sess-cancel' })).toBe(false);
  });

  it('uses atomic createSessionAndEnqueue in one RPC and falls back to legacy creation when unsupported', async () => {
    const store = createDurableOutbox(disk());
    await store.activate('alice');
    const record: DurableOutboxRecord = {
      ...message('m-atomic', 'sess-atomic'),
      creation: {
        needsHostCreation: true,
        deviceName: 'Mac',
        planModeArm: false,
        restorePermissionMode: null,
        draft: {
          agentKind: 'claude-code',
          workspaceKind: 'project',
          workingDir: '/repo',
          model: 'claude-sonnet-4-6',
          providerId: null,
          effort: 'medium',
          permissionMode: 'ask',
          fastMode: false,
          firstMessage: 'hello atomic',
        },
      },
    };
    await store.add(record);
    const session = vi.fn(async () => null);
    const getProjection = vi.fn(async () => projection('m-atomic'));
    const createMissingSession = vi.fn(async () => true);
    const enqueue = vi.fn(async (r: DurableOutboxRecord) => projection(r.item.clientId, 'accepted'));
    const accepted = vi.fn(async () => undefined);
    const createSessionAndEnqueue = vi.fn(async () => ({
      kind: 'accepted' as const,
      projection: { ...projection('m-atomic', 'accepted'), inputDeliveryVersion: 1 as const, accepted: true },
    }));

    const delivery = createDurableOutboxDelivery({
      store,
      isCurrent: () => true,
      canRun: () => true,
      createSessionAndEnqueue,
      createMissingSession,
      session,
      projection: getProjection,
      prepare: async (r) => ({ clientId: r.item.clientId, text: r.item.text } as QueuedRemoteMessage),
      upload: async () => { throw new Error('unexpected upload'); },
      enqueue,
      accepted,
      cancel: async () => true,
      history: async () => false,
      bindProjection: () => () => {},
      cleanup: async () => {},
      discardUploads: () => {},
      retryable: () => false,
      describe: String,
      confirmationMessage: 'confirm',
      clearedMessage: 'cleared',
    });

    await delivery.run();
    await vi.waitFor(() => expect(store.getSnapshot()[0]?.state).toBe('host-owned'));
    expect(createSessionAndEnqueue).toHaveBeenCalledOnce();
    expect(session).not.toHaveBeenCalled();
    expect(getProjection).not.toHaveBeenCalled();
    expect(createMissingSession).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(accepted).toHaveBeenCalledOnce();
    expect(store.getSnapshot()[0]?.creation?.hostCreated).toBe(true);

    const legacyStore = createDurableOutbox(disk());
    await legacyStore.activate('alice');
    await legacyStore.add({
      ...record,
      item: { ...record.item, clientId: 'm-legacy', sessionId: 'sess-legacy' },
    });
    const fallbackTrace = vi.fn();
    const legacyFallback = createDurableOutboxDelivery({
      store: legacyStore,
      trace: fallbackTrace,
      sessionPolicy: async () => 'deliver' as const,
      isCurrent: () => true,
      canRun: () => true,
      createSessionAndEnqueue: vi.fn(async () => ({ kind: 'unsupported' as const })),
      createMissingSession,
      session: vi.fn(async () => null),
      projection: vi.fn(async () => projection('m-legacy')),
      prepare: async (r) => ({ clientId: r.item.clientId, text: r.item.text } as QueuedRemoteMessage),
      upload: async () => { throw new Error('unexpected upload'); },
      enqueue,
      cancel: async () => true,
      history: async () => false,
      bindProjection: () => () => {},
      cleanup: async () => {},
      discardUploads: () => {},
      retryable: () => false,
      describe: String,
      confirmationMessage: 'confirm',
      clearedMessage: 'cleared',
    });

    await legacyFallback.run();
    await vi.waitFor(() => expect(legacyStore.getSnapshot()[0]?.state).toBe('host-owned'));
    expect(fallbackTrace).toHaveBeenCalledWith('send accepted', expect.objectContaining({
      atomicFallback: expect.any(Number), lookupSession: expect.any(Number),
      createSession: expect.any(Number), policy: expect.any(Number), enqueue: expect.any(Number),
    }));
    expect(createMissingSession).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it('skips pre-send get-projection on existing task first attempt and settles to host-owned on accepted receipt', async () => {
    const store = createDurableOutbox(disk());
    await store.activate('alice');
    await store.add({ ...message('m-fast', 'sess-fast'), clearBoundaryMs: null });
    const getProjection = vi.fn(async () => projection('m-fast'));
    const accepted = vi.fn(async () => undefined);
    const enqueue = vi.fn(async () => ({
      ...projection('m-fast', 'accepted'),
      inputDeliveryVersion: 1 as const,
      accepted: true,
    }));

    const delivery = createDurableOutboxDelivery({
      store,
      isCurrent: () => true,
      canRun: () => true,
      canSkipPreSendProjection: (r) => !r.creation && r.clearBoundaryMs !== undefined,
      session: async () => ({ id: 'sess-fast', status: 'active' }),
      projection: getProjection,
      prepare: async (r) => ({ clientId: r.item.clientId, text: r.item.text } as QueuedRemoteMessage),
      upload: async () => { throw new Error('unexpected upload'); },
      enqueue,
      accepted,
      cancel: async () => true,
      history: async () => false,
      bindProjection: () => () => {},
      cleanup: async () => {},
      discardUploads: () => {},
      retryable: () => false,
      describe: String,
      confirmationMessage: 'confirm',
      clearedMessage: 'cleared',
    });

    await delivery.run();
    await vi.waitFor(() => expect(store.getSnapshot()[0]?.state).toBe('host-owned'));
    expect(getProjection).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledOnce();
    expect(accepted).toHaveBeenCalledOnce();
    expect(store.getSnapshot()[0]?.retrySafe).toBe(true);
  });

  it('falls back safely when 1-RTT direct enqueue hits a legacy host without accepted receipt', async () => {
    const store = createDurableOutbox(disk());
    await store.activate('alice');
    await store.add({ ...message('m-legacy-direct', 'sess-legacy-direct'), clearBoundaryMs: null });
    const getProjection = vi.fn(async () => projection('m-legacy-direct'));
    const enqueue = vi.fn(async () => ({
      pendingQueue: [],
      clearBoundaryMs: null,
    }) as unknown as DeliveryProjection);

    const delivery = createDurableOutboxDelivery({
      store,
      isCurrent: () => true,
      canRun: () => true,
      canSkipPreSendProjection: (r) => !r.creation && r.clearBoundaryMs !== undefined,
      session: async () => ({ id: 'sess-legacy-direct', status: 'active' }),
      projection: getProjection,
      prepare: async (r) => ({ clientId: r.item.clientId, text: r.item.text } as QueuedRemoteMessage),
      upload: async () => { throw new Error('unexpected upload'); },
      enqueue,
      cancel: async () => true,
      history: async () => false,
      bindProjection: () => () => {},
      cleanup: async () => {},
      discardUploads: () => {},
      retryable: () => false,
      describe: String,
      confirmationMessage: 'confirm',
      clearedMessage: 'cleared',
    });

    await delivery.run();
    await vi.waitFor(() => expect(store.getSnapshot()[0]?.state).toBe('confirming'));
    expect(getProjection).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledOnce();
    expect(store.getSnapshot()[0]?.retrySafe).toBe(false);
  });

  it('passes the live store record reference after hostCreateStarted update so invokeOwned never throws OUTBOX_STALE_WRITE', async () => {
    const store = createDurableOutbox(disk());
    await store.activate('alice');
    const record: DurableOutboxRecord = {
      ...message('m-live-ref', 'sess-live-ref'),
      creation: {
        needsHostCreation: true,
        deviceName: 'Mac',
        planModeArm: false,
        restorePermissionMode: null,
        draft: {
          agentKind: 'codex',
          workspaceKind: 'dialogue',
          workingDir: '',
          model: 'gpt-5',
          providerId: 'openai',
          effort: 'medium',
          permissionMode: 'ask',
          fastMode: false,
          firstMessage: 'hello live ref',
        },
      },
    };
    await store.add(record);

    const atomicCalls: unknown[] = [];
    const handlers = createMobileOutboxCreationHandlers({
      ownerAccountKey: 'alice',
      isCurrent: () => true,
      canRun: () => true,
      hidden: () => false,
      getRecords: () => store.getSnapshot(),
      connectionEpochFor: () => 1,
      maker: (boundRecord) => ({
        createSessionAndEnqueue: async (req: unknown) => {
          if (!store.getSnapshot().includes(boundRecord)) {
            throw new Error('OUTBOX_STALE_WRITE');
          }
          atomicCalls.push(req);
          return {
            status: 'accepted',
            sessionId: 'sess-live-ref',
            workDir: '/dialogues/sess-live-ref',
            projection: { ...projection('m-live-ref', 'accepted'), inputDeliveryVersion: 1 as const, accepted: true },
          };
        },
      }) as never,
    });

    const delivery = createDurableOutboxDelivery({
      store,
      isCurrent: () => true,
      canRun: () => true,
      createSessionAndEnqueue: handlers.createSessionAndEnqueue,
      session: async () => null,
      projection: async () => projection('m-live-ref'),
      prepare: async (r) => ({ clientId: r.item.clientId, text: r.item.text } as QueuedRemoteMessage),
      upload: async () => { throw new Error('unexpected upload'); },
      enqueue: async () => projection('m-live-ref'),
      cancel: async () => true,
      history: async () => false,
      bindProjection: () => () => {},
      cleanup: async () => {},
      discardUploads: () => {},
      retryable: () => false,
      describe: String,
      confirmationMessage: 'confirm',
      clearedMessage: 'cleared',
    });

    await delivery.run();
    await vi.waitFor(() => expect(store.getSnapshot()[0]?.state).toBe('host-owned'));
    expect(atomicCalls).toHaveLength(1);
    expect(store.getSnapshot()[0]?.error).toBeUndefined();
    expect(store.getSnapshot()[0]?.creation?.hostCreated).toBe(true);
  });

  it('keeps sendAtMs unset and needsHostCreation true when atomic create fails transiently or pauses so retry re-invokes creation', async () => {
    const store = createDurableOutbox(disk());
    await store.activate('alice');
    const record: DurableOutboxRecord = {
      ...message('m-atomic-retry', 'sess-atomic-retry'),
      creation: {
        needsHostCreation: true,
        deviceName: 'Mac',
        planModeArm: false,
        restorePermissionMode: null,
        draft: {
          agentKind: 'codex',
          workspaceKind: 'dialogue',
          workingDir: '',
          model: 'gpt-5',
          providerId: 'openai',
          effort: 'medium',
          permissionMode: 'ask',
          fastMode: false,
          firstMessage: 'retry me',
        },
      },
    };
    await store.add(record);

    let attempt = 0;
    const getProjection = vi.fn(async () => projection('m-atomic-retry'));
    const createSessionAndEnqueue = vi.fn(async (_rec, _first, _update, sendAtMs) => {
      attempt += 1;
      expect(typeof sendAtMs).toBe('number');
      if (attempt === 1) return { kind: 'paused' as const };
      if (attempt === 2) throw new DeviceLinkError('BACKPRESSURE', 'queue busy');
      return {
        kind: 'accepted' as const,
        projection: { ...projection('m-atomic-retry', 'accepted'), inputDeliveryVersion: 1 as const, accepted: true },
      };
    });

    const delivery = createDurableOutboxDelivery({
      store,
      isCurrent: () => true,
      canRun: () => true,
      createSessionAndEnqueue,
      session: async () => null,
      projection: getProjection,
      prepare: async (r) => ({ clientId: r.item.clientId, text: r.item.text } as QueuedRemoteMessage),
      upload: async () => { throw new Error('unexpected upload'); },
      enqueue: async () => projection('m-atomic-retry'),
      cancel: async () => true,
      history: async () => false,
      bindProjection: () => () => {},
      cleanup: async () => {},
      discardUploads: () => {},
      retryable: isAutoRecoveringRemoteError,
      describe: String,
      confirmationMessage: 'confirm',
      clearedMessage: 'cleared',
    });

    await delivery.run();
    expect(attempt).toBe(1);
    expect(store.getSnapshot()[0]?.sendAtMs).toBeUndefined();
    expect(needsHostCreation(store.getSnapshot()[0]!)).toBe(true);

    delivery.wake();
    await delivery.run();
    expect(attempt).toBe(2);
    expect(store.getSnapshot()[0]?.sendAtMs).toBeUndefined();
    expect(store.getSnapshot()[0]?.state).toBe('queued');
    expect(needsHostCreation(store.getSnapshot()[0]!)).toBe(true);

    delivery.wake();
    await delivery.run();
    await vi.waitFor(() => expect(store.getSnapshot()[0]?.state).toBe('host-owned'));
    expect(attempt).toBe(3);
    expect(store.getSnapshot()[0]?.sendAtMs).toEqual(expect.any(Number));
    expect(getProjection).not.toHaveBeenCalled();
  });
});

describe('voice text polished after release', () => {
  const spoken = message().item.text;
  const polishReturns = async (record: DurableOutboxRecord, text: string | undefined) => {
    const refinedText = Promise.resolve(text);
    trackLateVoiceRefinement(record.item, { submittedText: spoken, refinedText });
    await refinedText;
  };

  it('replaces the words of a message that is still waiting on the phone', async () => {
    const { store, deps } = await setup();
    let connected = false;
    const runner = createDurableOutboxDelivery({ ...deps, canRun: () => connected });
    const record = message('voice-waiting');
    await store.add(record);
    const polished = deferred<string | undefined>();
    trackLateVoiceRefinement(record.item, { submittedText: spoken, refinedText: polished.promise });
    await runner.run();
    polished.resolve(' Keep this message. ');
    await polished.promise;
    connected = true;
    await runner.run();
    expect(deps.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: expect.objectContaining({ clientId: 'voice-waiting', text: 'Keep this message.' }),
      prepared: expect.objectContaining({ clientId: 'voice-waiting', text: 'Keep this message.' }),
    }));
  });

  it.each([
    ['nothing better came back', undefined, spoken],
    ['the message was edited meanwhile', 'Keep this message.', 'my own words'],
  ])('sends the saved words when %s', async (reason, polished, saved) => {
    const { store, deps, runner } = await setup();
    const record = message(reason);
    await store.add(record);
    await polishReturns(record, polished);
    await store.update(record, { item: { ...record.item, text: saved } });
    await runner.run();
    expect(deps.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: expect.objectContaining({ text: saved }), prepared: expect.objectContaining({ text: saved }),
    }));
  });

  it('re-prepares a waiting message that already saved its raw text', async () => {
    const { store, deps, runner } = await setup();
    const record: DurableOutboxRecord = {
      ...message('voice-prepared'),
      prepared: { clientId: 'voice-prepared', text: spoken } as QueuedRemoteMessage,
      enqueueStarted: false,
    };
    await store.add(record);
    await polishReturns(record, 'Keep this message.');
    await runner.run();
    expect(deps.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: expect.objectContaining({ text: 'Keep this message.' }),
      prepared: expect.objectContaining({ text: 'Keep this message.' }),
    }));
  });

  it('keeps the polished words when the first attempt to save them failed', async () => {
    const { store, deps, runner } = await setup();
    const record = message('voice-retry');
    await store.add(record);
    await polishReturns(record, 'Keep this message.');
    const update = vi.spyOn(store, 'update').mockRejectedValueOnce(new Error('OUTBOX_STALE_WRITE'));
    await runner.run();
    update.mockRestore();
    expect(deps.enqueue).not.toHaveBeenCalled();
    runner.wake();
    await runner.run();
    expect(deps.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: expect.objectContaining({ text: 'Keep this message.' }),
    }));
  });

  it('uses polished words that arrive while the message is being prepared', async () => {
    const { store, deps, runner } = await setup();
    const record = message('voice-preparing');
    await store.add(record);
    const preparing = deferred<void>();
    const started = deferred<void>();
    deps.prepare.mockImplementationOnce(async (r: DurableOutboxRecord) => {
      started.resolve();
      await preparing.promise;
      return { clientId: r.item.clientId, text: r.item.text } as QueuedRemoteMessage;
    });
    const running = runner.run();
    await started.promise;
    await polishReturns(record, 'Keep this message.');
    preparing.resolve();
    await running;
    expect(deps.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: expect.objectContaining({ text: 'Keep this message.' }),
      prepared: expect.objectContaining({ text: 'Keep this message.' }),
    }));
  });

  it('leaves a message alone once its send has started even if it is prepared again', async () => {
    const { store, deps, runner } = await setup();
    const record: DurableOutboxRecord = { ...message('voice-refreshed'), enqueueStarted: true, sendAtMs: 5 };
    await store.add(record);
    await polishReturns(record, 'Keep this message.');
    await runner.run();
    for (const [sent] of deps.enqueue.mock.calls) {
      expect(sent.item.text).toBe(spoken);
      expect(sent.prepared?.text).toBe(spoken);
    }
  });

  it('never changes a message that may already have reached the computer', async () => {
    const { store, deps, runner } = await setup();
    const record = message('voice-handed-over');
    await store.add(record);
    deps.enqueue.mockRejectedValueOnce(new Error('response lost'));
    await runner.run();
    await polishReturns(record, 'Keep this message.');
    runner.wake();
    await runner.run();
    expect(deps.enqueue.mock.calls.map(([sent]) => [sent.item.text, sent.prepared?.text])).toEqual([[spoken, spoken], [spoken, spoken]]);
  });

  it('creates the task from the polished words when the first request never got through', async () => {
    const { store, deps } = await setup();
    const record: DurableOutboxRecord = {
      ...message('voice-new-task'),
      creation: {
        draft: { workspaceKind: 'dialogue', firstMessage: spoken } as NonNullable<DurableOutboxRecord['creation']>['draft'],
        deviceName: 'Mac', needsHostCreation: true, planModeArm: false, restorePermissionMode: null,
      },
    };
    const attempts: Array<Array<string | undefined>> = [];
    const createSessionAndEnqueue = vi.fn(async (sent: DurableOutboxRecord, first: QueuedRemoteMessage) => {
      attempts.push([sent.item.text, sent.creation?.draft.firstMessage, first.text]);
      if (attempts.length === 1) throw new DeviceLinkError('BACKPRESSURE', 'queue busy');
      return { kind: 'accepted' as const, projection: { ...projection(), inputDeliveryVersion: 1 as const, accepted: true } };
    });
    const runner = createDurableOutboxDelivery({
      ...deps, createSessionAndEnqueue, session: async () => null, retryable: isAutoRecoveringRemoteError,
    });
    await store.add(record);
    await runner.run();
    await polishReturns(record, 'Keep this message.');
    runner.wake();
    await runner.run();
    expect(attempts).toEqual([
      [spoken, spoken, spoken],
      ['Keep this message.', 'Keep this message.', 'Keep this message.'],
    ]);
  });

  it('freezes voice refinement once an atomic createSessionAndEnqueue request may have reached the host', async () => {
    const { store, deps } = await setup();
    const record: DurableOutboxRecord = {
      ...message('voice-atomic-ambiguous'),
      creation: {
        draft: {
          agentKind: 'codex',
          workspaceKind: 'dialogue',
          workingDir: '/dialogues/s1',
          model: 'gpt-5',
          providerId: 'openai',
          effort: 'medium',
          permissionMode: 'ask',
          fastMode: false,
          firstMessage: spoken,
        },
        deviceName: 'Mac',
        needsHostCreation: true,
        planModeArm: false,
        restorePermissionMode: null,
      },
    };
    const sentRequests: Array<{ text?: string }> = [];
    let attempt = 0;
    const handlers = createMobileOutboxCreationHandlers({
      ownerAccountKey: 'alice',
      isCurrent: () => true,
      canRun: () => true,
      hidden: () => false,
      getRecords: () => store.getSnapshot(),
      connectionEpochFor: () => 1,
      maker: () => ({
        createSessionAndEnqueue: async (req: { firstMessage?: { text?: string } }) => {
          attempt += 1;
          sentRequests.push({ text: req.firstMessage?.text });
          if (attempt === 1) throw new DeviceLinkError('INVOKE_TIMEOUT', 'response lost');
          return {
            status: 'accepted',
            sessionId: record.item.sessionId,
            workDir: '/dialogues/s1',
            projection: { ...projection(record.item.clientId, 'accepted'), inputDeliveryVersion: 1 as const, accepted: true },
          };
        },
      }) as never,
    });
    const runner = createDurableOutboxDelivery({
      ...deps,
      createSessionAndEnqueue: handlers.createSessionAndEnqueue,
      session: async () => null,
      retryable: isAutoRecoveringRemoteError,
    });
    await store.add(record);
    await runner.run();

    const afterFailure = store.getSnapshot()[0]!;
    expect(afterFailure.creation?.hostCreateStarted).toBe(true);
    expect(afterFailure.creation?.atomicEnqueueStarted).toBe(true);
    expect(isDurableOutboxUnsent(afterFailure)).toBe(true);
    expect(needsHostCreation(afterFailure)).toBe(true);
    expect(canRefineDurableOutboxText(afterFailure)).toBe(false);

    await polishReturns(afterFailure, 'Keep this message.');
    runner.wake();
    await runner.run();

    expect(sentRequests).toEqual([{ text: spoken }, { text: spoken }]);
    const settled = store.getSnapshot()[0]!;
    expect(settled.state).toBe('host-owned');
    expect(settled.item.text).toBe(spoken);
    expect(settled.creation?.draft.firstMessage).toBe(spoken);
  });

  it('preserves voice refinement through real atomic creation handler when pre-send backpressure rejects before dispatch', async () => {
    const { store, deps } = await setup();
    const record: DurableOutboxRecord = {
      ...message('voice-atomic-presend-backpressure'),
      creation: {
        draft: {
          agentKind: 'codex',
          workspaceKind: 'dialogue',
          workingDir: '/dialogues/s1',
          model: 'gpt-5',
          providerId: 'openai',
          effort: 'medium',
          permissionMode: 'ask',
          fastMode: false,
          firstMessage: spoken,
        },
        deviceName: 'Mac',
        needsHostCreation: true,
        planModeArm: false,
        restorePermissionMode: null,
      },
    };
    const sentRequests: Array<{ text?: string }> = [];
    let attempt = 0;
    const handlers = createMobileOutboxCreationHandlers({
      ownerAccountKey: 'alice',
      isCurrent: () => true,
      canRun: () => true,
      hidden: () => false,
      getRecords: () => store.getSnapshot(),
      connectionEpochFor: () => 1,
      maker: () => ({
        createSessionAndEnqueue: async (req: { firstMessage?: { text?: string } }) => {
          attempt += 1;
          sentRequests.push({ text: req.firstMessage?.text });
          if (attempt === 1) throw new DeviceLinkError('BACKPRESSURE', 'queue busy');
          return {
            status: 'accepted',
            sessionId: record.item.sessionId,
            workDir: '/dialogues/s1',
            projection: { ...projection(record.item.clientId, 'accepted'), inputDeliveryVersion: 1 as const, accepted: true },
          };
        },
      }) as never,
    });
    const runner = createDurableOutboxDelivery({
      ...deps,
      createSessionAndEnqueue: handlers.createSessionAndEnqueue,
      session: async () => null,
      retryable: isAutoRecoveringRemoteError,
    });
    await store.add(record);
    await runner.run();

    const afterBackpressure = store.getSnapshot()[0]!;
    expect(afterBackpressure.creation?.atomicEnqueueStarted).toBeUndefined();
    expect(canRefineDurableOutboxText(afterBackpressure)).toBe(true);

    await polishReturns(afterBackpressure, 'Keep this message.');
    runner.wake();
    await runner.run();

    expect(sentRequests).toEqual([{ text: spoken }, { text: 'Keep this message.' }]);
    const settled = store.getSnapshot()[0]!;
    expect(settled.state).toBe('host-owned');
    expect(settled.item.text).toBe('Keep this message.');
    expect(settled.creation?.draft.firstMessage).toBe('Keep this message.');
  });

  it('keeps voice text frozen across manual retry and non-atomic fallback after an ambiguous atomic failure', async () => {
    const { store, deps } = await setup();
    const record: DurableOutboxRecord = {
      ...message('voice-atomic-fallback-frozen'),
      creation: {
        draft: {
          agentKind: 'codex',
          workspaceKind: 'dialogue',
          workingDir: '/dialogues/s1',
          model: 'gpt-5',
          providerId: 'openai',
          effort: 'medium',
          permissionMode: 'ask',
          fastMode: false,
          firstMessage: spoken,
        },
        deviceName: 'Mac',
        needsHostCreation: true,
        planModeArm: false,
        restorePermissionMode: null,
      },
    };
    let attempt = 0;
    const handlers = createMobileOutboxCreationHandlers({
      ownerAccountKey: 'alice',
      isCurrent: () => true,
      canRun: () => true,
      hidden: () => false,
      getRecords: () => store.getSnapshot(),
      connectionEpochFor: () => 1,
      confirmAgentAuth: async () => ({ unauthenticated: false, fresh: null as never }),
      maker: () => ({
        createSessionAndEnqueue: async () => {
          attempt += 1;
          if (attempt === 1) throw new Error('response lost');
          throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'atomic unsupported');
        },
        createSession: async (opts: { id?: string; workingDir?: string }) => ({
          sessionId: opts.id ?? record.item.sessionId,
          session: { id: opts.id ?? record.item.sessionId, workingDir: opts.workingDir ?? '/dialogues/s1', status: 'active', source: null },
        }),
      }) as never,
    });
    const runner = createDurableOutboxDelivery({
      ...deps,
      createSessionAndEnqueue: handlers.createSessionAndEnqueue,
      createMissingSession: handlers.createMissingSession,
      session: async () => null,
      retryable: isAutoRecoveringRemoteError,
    });
    await store.add(record);
    await runner.run();

    const failed = store.getSnapshot()[0]!;
    expect(failed.state).toBe('failed');
    expect(failed.creation?.atomicEnqueueStarted).toBe(true);
    const retryPatch = retryCreationPatch(failed);
    expect(retryPatch?.creation?.atomicEnqueueStarted).toBe(true);
    await store.update(failed, retryPatch!);

    await polishReturns(store.getSnapshot()[0]!, 'Keep this message.');
    runner.wake();
    await runner.run();

    expect(deps.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: expect.objectContaining({ text: spoken }),
      prepared: expect.objectContaining({ text: spoken }),
      creation: expect.objectContaining({
        atomicEnqueueStarted: true,
        draft: expect.objectContaining({ firstMessage: spoken }),
      }),
    }));
  });

  it.each([
    { label: 'CHANNEL_NOT_ALLOWED', error: new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'atomic unsupported') },
    { label: 'UNSUPPORTED_CAPABILITY', error: new Error('UNSUPPORTED_CAPABILITY') },
  ])('still applies late voice refinement on non-atomic fallback after atomic $label refusal', async ({ label, error }) => {
    const { store, deps } = await setup();
    const record: DurableOutboxRecord = {
      ...message(`voice-atomic-${label.toLowerCase()}`),
      creation: {
        draft: {
          agentKind: 'codex',
          workspaceKind: 'dialogue',
          workingDir: '/dialogues/s1',
          model: 'gpt-5',
          providerId: 'openai',
          effort: 'medium',
          permissionMode: 'ask',
          fastMode: false,
          firstMessage: spoken,
        },
        deviceName: 'Mac',
        needsHostCreation: true,
        planModeArm: false,
        restorePermissionMode: null,
      },
    };
    const handlers = createMobileOutboxCreationHandlers({
      ownerAccountKey: 'alice',
      isCurrent: () => true,
      canRun: () => true,
      hidden: () => false,
      getRecords: () => store.getSnapshot(),
      connectionEpochFor: () => 1,
      confirmAgentAuth: async () => ({ unauthenticated: false, fresh: null as never }),
      maker: () => ({
        createSessionAndEnqueue: async () => {
          throw error;
        },
        createSession: async (opts: { id?: string; workingDir?: string }) => {
          await polishReturns(record, 'Keep this message.');
          return {
            sessionId: opts.id ?? record.item.sessionId,
            session: { id: opts.id ?? record.item.sessionId, workingDir: opts.workingDir ?? '/dialogues/s1', status: 'active', source: null },
          };
        },
      }) as never,
    });
    const runner = createDurableOutboxDelivery({
      ...deps,
      createSessionAndEnqueue: handlers.createSessionAndEnqueue,
      createMissingSession: handlers.createMissingSession,
      session: async () => null,
      retryable: isAutoRecoveringRemoteError,
    });
    await store.add(record);
    await runner.run();

    expect(deps.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: expect.objectContaining({ text: 'Keep this message.' }),
      prepared: expect.objectContaining({ text: 'Keep this message.' }),
      creation: expect.objectContaining({
        hostCreateStarted: true,
        atomicEnqueueStarted: undefined,
        draft: expect.objectContaining({ firstMessage: 'Keep this message.' }),
      }),
    }));
  });

  it('clears atomicEnqueueStarted when retiring a deleted uncreated session into an editable draft', () => {
    const record: DurableOutboxRecord = {
      ...message('voice-atomic-deleted'),
      creation: {
        draft: {
          agentKind: 'codex',
          workspaceKind: 'dialogue',
          workingDir: '/dialogues/s1',
          model: 'gpt-5',
          providerId: 'openai',
          effort: 'medium',
          permissionMode: 'ask',
          fastMode: false,
          firstMessage: spoken,
        },
        deviceName: 'Mac',
        needsHostCreation: true,
        hostCreateStarted: true,
        atomicEnqueueStarted: true,
        planModeArm: false,
        restorePermissionMode: null,
      },
    };
    const retired = deletedSessionCreationDraft(record);
    expect(retired.creation.hostCreateStarted).toBeUndefined();
    expect(retired.creation.atomicEnqueueStarted).toBeUndefined();
    expect(cancelledCreationDraft(record).creation.atomicEnqueueStarted).toBeUndefined();
  });
});

describe('reconciliation and logout cleanup', () => {
  it('settles a timed-out confirming send immediately from observed history inside directRetryUntil without re-enqueueing', async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: '2026-12-29T02:00:00.000Z', rowid: 901 };
    let observed: boolean | DurableHistoryAnchor = false;
    deps.projection.mockResolvedValue({ ...EMPTY_INPUT_PROJECTION, sessionId: 'session-a', inputDeliveryVersion: 1 });
    deps.enqueue.mockRejectedValueOnce(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
    const runner = createDurableOutboxDelivery({
      ...deps,
      canSkipPreSendProjection: () => true,
      observedHistory: () => observed,
      cacheHistory: async (r, passed) => (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
      retryable: isAutoRecoveringRemoteError,
    });
    await store.add({ ...message('timed-out-send'), clearBoundaryMs: null });
    await runner.run();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'confirming', retrySafe: false });

    observed = anchor;
    deps.projection.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'projection timed out'));
    runner.wake('mac-a');
    await runner.run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.enqueue).toHaveBeenCalledOnce();
    expect(deps.history).not.toHaveBeenCalled();
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cleanupOutcome: 'accepted' }), false);
  });

  it('settles a restored sending record after restart from observed history without duplicate delivery', async () => {
    const first = await setup();
    const anchor = { createdAt: '2026-12-29T02:03:00.000Z', rowid: 903 };
    await first.store.add({
      ...message('restarted-send'),
      state: 'sending',
      enqueueStarted: true,
      retrySafe: false,
      prepared: { clientId: 'restarted-send' } as QueuedRemoteMessage,
    });
    first.deactivate();

    const restarted = await setup(first.storage);
    expect(restarted.store.getSnapshot()).toHaveLength(1);
    const runner = createDurableOutboxDelivery({
      ...restarted.deps,
      observedHistory: (r) => r.item.clientId === 'restarted-send' ? anchor : false,
      cacheHistory: async (r, passed) => (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
    });
    await runner.run();
    expect(restarted.store.getSnapshot()).toEqual([]);
    expect(restarted.deps.enqueue).not.toHaveBeenCalled();
    expect(restarted.deps.projection).not.toHaveBeenCalled();
    expect(restarted.deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cleanupOutcome: 'accepted' }), false);
  });

  it('retries a FIFO-blocked sent record after a retryable history read error and settles on session wake', async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: '2026-12-29T02:05:00.000Z', rowid: 902 };
    await store.add({
      ...message('head-unconfirmed'),
      state: 'failed',
      historyConfirmation: 'unconfirmed',
      enqueueStarted: true,
      prepared: { clientId: 'head-unconfirmed' } as QueuedRemoteMessage,
    });
    await store.add({
      ...message('tail-confirming'),
      createdAt: 2,
      state: 'confirming',
      enqueueStarted: true,
      sendAtMs: 2,
      prepared: { clientId: 'tail-confirming' } as QueuedRemoteMessage,
    });
    deps.history
      .mockRejectedValueOnce(new DeviceLinkError('INVOKE_TIMEOUT', 'transient timeout'))
      .mockResolvedValueOnce(anchor);
    const runner = createDurableOutboxDelivery({
      ...deps,
      observedHistory: () => false,
      cacheHistory: async (r, passed) => (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
      retryable: isAutoRecoveringRemoteError,
    });
    await runner.run();
    expect(deps.history).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().map((r) => r.item.clientId)).toEqual(['head-unconfirmed', 'tail-confirming']);

    runner.wake('mac-a', 'other-session');
    await runner.run();
    expect(deps.history).toHaveBeenCalledTimes(1);

    runner.wake('mac-a', 'session-a');
    await runner.run();
    expect(deps.history).toHaveBeenCalledTimes(2);
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(store.getSnapshot().map((r) => r.item.clientId)).toEqual(['head-unconfirmed']);
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: message('tail-confirming').item,
      state: 'host-owned',
      cleanupOutcome: 'accepted',
    }), false);
  });

  it('retires a host-owned v1 send when deliveryReceipts omits it and host history returns NOT_FOUND', async () => {
    const { store, deps } = await setup();
    await store.add({ ...message('omitted-receipt'), state: 'host-owned', retrySafe: true });
    deps.projection.mockResolvedValue({
      ...EMPTY_INPUT_PROJECTION,
      sessionId: 'session-a',
      inputDeliveryVersion: 1,
      deliveryReceipts: [],
    });
    deps.history.mockRejectedValue(Object.assign(new Error('Message 不存在'), { code: 'NOT_FOUND' }));
    await createDurableOutboxDelivery({ ...deps, cacheHistory: async () => false }).run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.cleanup).toHaveBeenCalledOnce();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });

  it('recovers the host anchor when a confirming retrySafe=false send only has boolean observed history outside the loaded window', async () => {
    const { store, deps } = await setup();
    const anchor = { createdAt: '2026-12-29T02:02:00.000Z', rowid: 904 };
    await store.add({
      ...message('boolean-only-live'),
      state: 'confirming',
      enqueueStarted: true,
      retrySafe: false,
      prepared: { clientId: 'boolean-only-live' } as QueuedRemoteMessage,
    });
    deps.projection.mockResolvedValue({
      ...EMPTY_INPUT_PROJECTION,
      sessionId: 'session-a',
      inputDeliveryVersion: 1,
      deliveryReceipts: [{ clientId: 'boolean-only-live', state: 'accepted' }],
    });
    deps.history.mockResolvedValue(anchor);
    const runner = createDurableOutboxDelivery({
      ...deps,
      observedHistory: () => true,
      cacheHistory: async (r, passed) => (passed ?? r.historyAnchor)?.rowid === anchor.rowid,
    });
    await runner.run();
    expect(store.getSnapshot()).toEqual([]);
    expect(deps.history).toHaveBeenCalledOnce();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.cleanup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cleanupOutcome: 'accepted' }), false);
  });

  it('clears persisted outbox records and local saves across accounts and fences concurrent writes so re-login starts clean', async () => {
    const first = await setup();
    await first.store.add({ ...message('stuck-a'), state: 'confirming', enqueueStarted: true });
    first.store.showLocalSave(message('local-a'));
    const second = await setup(first.storage);
    await second.store.activate('bob');
    await second.store.add({ ...message('stuck-b'), accountId: 'bob', state: 'sending', enqueueStarted: true });

    const concurrentWrite = second.store.add({ ...message('late-b'), accountId: 'bob', state: 'queued' });
    const clearing = second.store.clearAll();
    await expect(concurrentWrite).rejects.toThrow('OUTBOX_OWNER_CHANGED');
    await clearing;
    expect(second.store.getSnapshot()).toEqual([]);
    expect(second.store.getLocalSaves()).toEqual([]);
    expect(second.store.getAccountId()).toBe('');

    const reloginAlice = await setup(first.storage);
    expect(reloginAlice.store.getSnapshot()).toEqual([]);
    await reloginAlice.store.activate('bob');
    expect(reloginAlice.store.getSnapshot()).toEqual([]);
  });

  it('reconciles unconfirmed Orca collaboration after atomic retry and settles missing sessions under cindyMakeOutboxPolicy', async () => {
    const store = createDurableOutbox(disk());
    await store.activate('alice');
    const record: DurableOutboxRecord = {
      ...message('m-atomic-orca', 'sess-atomic-orca'),
      creation: {
        needsHostCreation: true,
        deviceName: 'Mac',
        planModeArm: false,
        restorePermissionMode: null,
        draft: {
          agentKind: 'codex',
          workspaceKind: 'project',
          workingDir: '/repo',
          model: 'gpt-5.4',
          providerId: 'openai',
          effort: 'medium',
          permissionMode: 'ask',
          fastMode: false,
          firstMessage: 'hello atomic orca',
        },
        collabDraft: {
          role: 'reviewer',
          agent: 'codex',
          model: { id: 'gpt-5.4', providerId: 'openai', effort: 'medium', fast: false },
          permissionMode: 'auto',
          initialTask: 'Check changes',
        },
      },
    };
    await store.add(record);

    const createSessionAndEnqueue = vi.fn(async () => ({
      kind: 'accepted' as const,
      orcaApplied: false,
      projection: { ...projection('m-atomic-orca', 'accepted'), inputDeliveryVersion: 1 as const, accepted: true },
    }));
    let postAttempts = 0;
    const afterHostSessionReady = vi.fn(async (current: DurableOutboxRecord, updateRecord: (patch: Partial<DurableOutboxRecord>) => Promise<DurableOutboxRecord>) => {
      postAttempts += 1;
      if (postAttempts === 1) {
        throw new Error('Request timeout');
      }
      await updateRecord({
        creation: {
          ...current.creation!,
          collabApplied: true,
        },
      });
    });
    const getProjection = vi.fn(async () => ({
      ...projection('m-atomic-orca', 'unknown'),
      inputDeliveryVersion: 1 as const,
    }));
    const enqueue = vi.fn(async () => projection('m-atomic-orca', 'accepted'));

    const delivery = createDurableOutboxDelivery({
      store,
      isCurrent: () => true,
      canRun: (r) => outboxNeedsReconciliation(r, false),
      createSessionAndEnqueue,
      afterHostSessionReady,
      session: async () => ({ id: 'sess-atomic-orca', status: 'active' }),
      projection: getProjection,
      prepare: async (r) => ({ clientId: r.item.clientId, text: r.item.text } as QueuedRemoteMessage),
      upload: async () => { throw new Error('unexpected upload'); },
      enqueue,
      cancel: async () => true,
      history: async () => false,
      bindProjection: () => () => {},
      cleanup: async () => {},
      discardUploads: () => {},
      retryable: () => true,
      describe: String,
      confirmationMessage: 'confirm',
      clearedMessage: 'cleared',
    });

    await delivery.run();
    expect(createSessionAndEnqueue).toHaveBeenCalledOnce();
    expect(afterHostSessionReady).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()[0]?.state).toBe('host-owned');
    expect(store.getSnapshot()[0]?.creation?.hostCreated).toBe(true);
    expect(store.getSnapshot()[0]?.creation?.collabApplied).toBeUndefined();
    expect(outboxNeedsReconciliation(store.getSnapshot()[0]!, false)).toBe(true);

    delivery.wake();
    await delivery.run();
    await vi.waitFor(() => expect(store.getSnapshot()[0]?.creation?.collabApplied).toBe(true));
    expect(store.getSnapshot()[0]?.state).toBe('host-owned');
    expect(outboxNeedsReconciliation(store.getSnapshot()[0]!, false)).toBe(false);
    expect(createSessionAndEnqueue).toHaveBeenCalledOnce();
    expect(afterHostSessionReady).toHaveBeenCalledTimes(2);
    expect(enqueue).not.toHaveBeenCalled();

    const archivedStore = createDurableOutbox(disk());
    await archivedStore.activate('alice');
    await archivedStore.add({
      ...record,
      state: 'host-owned',
      retrySafe: true,
      enqueueStarted: true,
      creation: { ...record.creation!, needsHostCreation: undefined, hostCreated: true },
    });
    const archivedAfterReady = vi.fn(async () => undefined);
    const archivedDelivery = createDurableOutboxDelivery({
      store: archivedStore,
      isCurrent: () => true,
      canRun: (r) => outboxNeedsReconciliation(r, false),
      afterHostSessionReady: archivedAfterReady,
      session: async () => ({ id: 'sess-atomic-orca', status: 'archived' }),
      projection: getProjection,
      prepare: async (r) => ({ clientId: r.item.clientId, text: r.item.text } as QueuedRemoteMessage),
      upload: async () => { throw new Error('unexpected upload'); },
      enqueue,
      cancel: async () => true,
      history: async () => false,
      bindProjection: () => () => {},
      cleanup: async () => {},
      discardUploads: () => {},
      retryable: () => true,
      describe: String,
      confirmationMessage: 'confirm',
      clearedMessage: 'cleared',
    });
    await archivedDelivery.run();
    expect(archivedAfterReady).not.toHaveBeenCalled();
    expect(archivedStore.getSnapshot()[0]?.creation?.collabApplied).toBe(true);
    expect(outboxNeedsReconciliation(archivedStore.getSnapshot()[0]!, false)).toBe(false);

    const removedStore = createDurableOutbox(disk());
    await removedStore.activate('alice');
    await removedStore.add({
      ...record,
      state: 'host-owned',
      retrySafe: true,
      enqueueStarted: true,
      creation: { ...record.creation!, needsHostCreation: undefined, hostCreated: true },
    });
    const removedAfterReady = vi.fn(async () => undefined);
    const removedDelivery = createDurableOutboxDelivery({
      store: removedStore,
      isCurrent: () => true,
      canRun: (r) => outboxNeedsReconciliation(r, false),
      afterHostSessionReady: removedAfterReady,
      session: async () => ({ id: 'sess-atomic-orca', status: 'active' }),
      projection: async () => ({ ...projection('m-atomic-orca', 'removed'), inputDeliveryVersion: 1 as const }),
      prepare: async (r) => ({ clientId: r.item.clientId, text: r.item.text } as QueuedRemoteMessage),
      upload: async () => { throw new Error('unexpected upload'); },
      enqueue,
      cancel: async () => true,
      history: async () => false,
      bindProjection: () => () => {},
      cleanup: async () => {},
      discardUploads: () => {},
      retryable: () => true,
      describe: String,
      confirmationMessage: 'confirm',
      clearedMessage: 'cleared',
    });
    await removedDelivery.run();
    expect(removedAfterReady).not.toHaveBeenCalled();
    expect(removedStore.getSnapshot()).toEqual([]);

    const inconclusiveStore = createDurableOutbox(disk());
    await inconclusiveStore.activate('alice');
    await inconclusiveStore.add({
      ...record,
      state: 'host-owned',
      retrySafe: true,
      enqueueStarted: true,
      creation: { ...record.creation!, needsHostCreation: undefined, hostCreated: true },
    });
    const inconclusiveAfterReady = vi.fn(async () => undefined);
    const inconclusiveDelivery = createDurableOutboxDelivery({
      store: inconclusiveStore,
      isCurrent: () => true,
      canRun: (r) => outboxNeedsReconciliation(r, false),
      afterHostSessionReady: inconclusiveAfterReady,
      session: async () => null,
      projection: getProjection,
      prepare: async (r) => ({ clientId: r.item.clientId, text: r.item.text } as QueuedRemoteMessage),
      upload: async () => { throw new Error('unexpected upload'); },
      enqueue,
      cancel: async () => true,
      history: async () => true,
      bindProjection: () => () => {},
      cleanup: async () => {},
      discardUploads: () => {},
      retryable: () => true,
      describe: String,
      confirmationMessage: 'confirm',
      clearedMessage: 'cleared',
    });
    await inconclusiveDelivery.run();
    expect(inconclusiveAfterReady).not.toHaveBeenCalled();
    expect(inconclusiveStore.getSnapshot()).toHaveLength(1);
    expect(inconclusiveStore.getSnapshot()[0]?.creation?.collabApplied).toBeUndefined();

    const atomicRemovedStore = createDurableOutbox(disk());
    await atomicRemovedStore.activate('alice');
    await atomicRemovedStore.add(record);
    const atomicRemovedAfterReady = vi.fn(async () => undefined);
    const atomicRemovedDelivery = createDurableOutboxDelivery({
      store: atomicRemovedStore,
      isCurrent: () => true,
      canRun: (r) => outboxNeedsReconciliation(r, false),
      createSessionAndEnqueue: vi.fn(async () => ({
        kind: 'accepted' as const,
        orcaApplied: false,
        projection: { ...projection('m-atomic-orca', 'removed'), inputDeliveryVersion: 1 as const, accepted: true },
      })),
      afterHostSessionReady: atomicRemovedAfterReady,
      session: async () => ({ id: 'sess-atomic-orca', status: 'active' }),
      projection: getProjection,
      prepare: async (r) => ({ clientId: r.item.clientId, text: r.item.text } as QueuedRemoteMessage),
      upload: async () => { throw new Error('unexpected upload'); },
      enqueue,
      cancel: async () => true,
      history: async () => false,
      bindProjection: () => () => {},
      cleanup: async () => {},
      discardUploads: () => {},
      retryable: () => true,
      describe: String,
      confirmationMessage: 'confirm',
      clearedMessage: 'cleared',
    });
    await atomicRemovedDelivery.run();
    expect(atomicRemovedAfterReady).not.toHaveBeenCalled();
    expect(atomicRemovedStore.getSnapshot()).toEqual([]);

    const missingRowStore = createDurableOutbox(disk());
    await missingRowStore.activate('alice');
    await missingRowStore.add({
      ...record,
      state: 'host-owned',
      retrySafe: true,
      enqueueStarted: true,
      creation: { ...record.creation!, needsHostCreation: undefined, hostCreated: true },
    });
    const missingRowAfterReady = vi.fn(async () => undefined);
    const missingRowError = new DeviceLinkError('NOT_FOUND', '[NOT_FOUND] Session 不存在');
    const missingRowSession = vi.fn(async () => { throw missingRowError; });
    const missingRowDelivery = createDurableOutboxDelivery({
      store: missingRowStore,
      isCurrent: () => true,
      canRun: (r) => outboxNeedsReconciliation(r, false),
      sessionPolicy: (r) => cindyMakeOutboxPolicy(r, {
        knownSession: () => undefined,
        readSession: () => missingRowSession(),
        isCurrent: () => true,
      }),
      afterHostSessionReady: missingRowAfterReady,
      session: missingRowSession,
      projection: async () => { throw missingRowError; },
      prepare: async (r) => ({ clientId: r.item.clientId, text: r.item.text } as QueuedRemoteMessage),
      upload: async () => { throw new Error('unexpected upload'); },
      enqueue,
      cancel: async () => true,
      history: async () => false,
      bindProjection: () => () => {},
      cleanup: async () => {},
      discardUploads: () => {},
      retryable: () => true,
      describe: String,
      confirmationMessage: 'confirm',
      clearedMessage: 'cleared',
    });
    await missingRowDelivery.run();
    expect(missingRowAfterReady).not.toHaveBeenCalled();
    expect(missingRowStore.getSnapshot()[0]?.creation?.collabApplied).toBe(true);
    expect(outboxNeedsReconciliation(missingRowStore.getSnapshot()[0]!, false)).toBe(false);

    const transientPolicyStore = createDurableOutbox(disk());
    await transientPolicyStore.activate('alice');
    await transientPolicyStore.add({
      ...record,
      state: 'host-owned',
      retrySafe: true,
      enqueueStarted: true,
      creation: { ...record.creation!, needsHostCreation: undefined, hostCreated: true },
    });
    const transientAfterReady = vi.fn(async () => undefined);
    const transientError = new DeviceLinkError('INVOKE_TIMEOUT', 'timed out');
    const transientSession = vi.fn(async () => { throw transientError; });
    const transientDelivery = createDurableOutboxDelivery({
      store: transientPolicyStore,
      isCurrent: () => true,
      canRun: (r) => outboxNeedsReconciliation(r, false),
      sessionPolicy: (r) => cindyMakeOutboxPolicy(r, {
        knownSession: () => undefined,
        readSession: () => transientSession(),
        isCurrent: () => true,
      }),
      afterHostSessionReady: transientAfterReady,
      session: transientSession,
      projection: getProjection,
      prepare: async (r) => ({ clientId: r.item.clientId, text: r.item.text } as QueuedRemoteMessage),
      upload: async () => { throw new Error('unexpected upload'); },
      enqueue,
      cancel: async () => true,
      history: async () => false,
      bindProjection: () => () => {},
      cleanup: async () => {},
      discardUploads: () => {},
      retryable: () => true,
      describe: String,
      confirmationMessage: 'confirm',
      clearedMessage: 'cleared',
    });
    await transientDelivery.run();
    expect(transientAfterReady).not.toHaveBeenCalled();
    expect(transientPolicyStore.getSnapshot()[0]?.creation?.collabApplied).toBeUndefined();
    expect(outboxNeedsReconciliation(transientPolicyStore.getSnapshot()[0]!, false)).toBe(true);
  });
});
