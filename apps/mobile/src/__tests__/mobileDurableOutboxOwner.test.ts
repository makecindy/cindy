import { beforeEach, expect, it, vi } from 'vitest';
import { getMobileAuthOwner, setMobileAuthOwner } from '../auth/authOwnerGeneration';
import type { DurableOutboxRecord } from '../session/durableOutbox';

const mocks = vi.hoisted(() => ({ discard: vi.fn(), removeFiles: vi.fn(async () => {}), clearAllFiles: vi.fn(async () => {}), data: new Map<string, string>() }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getAllKeys: async () => [...mocks.data.keys()],
  getItem: async (key: string) => mocks.data.get(key) ?? null,
  setItem: async (key: string, value: string) => { mocks.data.set(key, value); },
  removeItem: async (key: string) => { mocks.data.delete(key); },
  multiGet: async (keys: string[]) => keys.map((key) => [key, mocks.data.get(key) ?? null]),
  multiSet: async (entries: Array<[string, string]>) => {
    for (const [key, value] of entries) mocks.data.set(key, value);
  },
} }));
vi.mock('../session/durableOutboxFiles', () => ({ durableOutboxUploadUri: vi.fn(), removeOutboxFiles: mocks.removeFiles, clearAllOutboxFiles: mocks.clearAllFiles }));
vi.mock('../session/mobileAttachmentUpload', () => ({ discardMobileUploadedAttachment: mocks.discard }));
import { cleanupOutboxResources, clearAllMobileDurableOutbox, discardOutboxUploads, getCurrentMobileOutboxRecords, mobileDurableOutbox, persistCancelledCreationDraft, reconcileMobileOutboxDrafts, suspendCreationDraftForCleanup } from '../session/mobileDurableOutbox';
import { clearAdoptedInFlightUploadsForTests, outboxUploadAdoptionKey, outboxUploadAdoptionPrefix, registerAdoptedInFlightUpload } from '../session/inFlightUploadAdoption';
import { configureNativeBackgroundUploadRuntime } from '../session/nativeBackgroundUpload';
import { __testing, composerDraftEditedAt, flushComposerDraftWrites, persistDetachedComposerSend, readComposerDocumentDraft, saveComposerDocumentDraft } from '../session/composerDraftStore';
import { emptyComposerDocument, textComposerDocument } from '../session/composerDocument';
import { preserveRecoveredLocalDraft, readSyncedComposerDraftSync, writeSyncedComposerDraft } from '../session/syncedComposerDraftStore';

function record(): DurableOutboxRecord {
  return { version: 1, accountId: getMobileAuthOwner().accountKey, deviceId: 'mac', createdAt: 1,
    state: 'queued', uploads: [], item: { clientId: 'message', sessionId: 'task',
      text: 'draft', quotesEncoded: false, agentReferences: [], pastedTextRanges: [],
      slashCommandRanges: [], permissionModeAtSend: 'ask', slotMeta: [], slotByLocalId: {},
      waitingIds: [], failedIds: [], enqueueError: null, phase: 'uploading',
      attachmentSlots: [{ id: 'attachment', path: 'oss-ref', name: 'photo.png', ext: 'png',
        size: 1, category: 'image', mimeType: 'image/png' }],
    } };
}
beforeEach(async () => {
  setMobileAuthOwner(null);
  await mobileDurableOutbox.activate('');
  mocks.data.clear();
  mocks.discard.mockReset();
  mocks.removeFiles.mockReset();
  mocks.clearAllFiles.mockReset();
  setMobileAuthOwner('alice', 'global');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
});

it('recovers a task draft before teammate route metadata arrives, using the original account, device and send ID', async () => {
  const before = textComposerDocument('older failed send');
  const current = textComposerDocument('current editor draft');
  const edited = textComposerDocument('current editor draft edited after routing');
  const failed: DurableOutboxRecord = {
    ...record(),
    item: { ...record().item, clientId: 'previous-send', sessionId: 'late-teammate', text: 'older failed send', attachmentSlots: [] },
    draftHandoff: { before, after: emptyComposerDocument(), detached: true },
  };
  const sessionId = failed.item.sessionId;
  const key = __testing.documentStorageKeyForSession(sessionId);
  mocks.data.set(key, JSON.stringify({ ...current, pendingSend: { clientId: failed.item.clientId, recovery: failed } }));
  await reconcileMobileOutboxDrafts(sessionId, 'other-device', 'disk busy');
  expect(mobileDurableOutbox.getLocalSaves()).toEqual([]);
  setMobileAuthOwner('bob', 'global');
  await reconcileMobileOutboxDrafts(sessionId, failed.deviceId, 'disk busy');
  expect(mobileDurableOutbox.getLocalSaves()).toEqual([]);
  setMobileAuthOwner('alice', 'global');

  await reconcileMobileOutboxDrafts(sessionId, failed.deviceId, 'disk busy');
  expect(await readComposerDocumentDraft(sessionId)).toEqual(current);
  saveComposerDocumentDraft(sessionId, edited);
  await flushComposerDraftWrites(sessionId);
  expect(JSON.parse(mocks.data.get(key)!).pendingSend.recovery.item.clientId).toBe('previous-send');
  expect(mobileDurableOutbox.getLocalSaves()).toMatchObject([{ record: failed }]);
  await mobileDurableOutbox.retryLocalSave(mobileDurableOutbox.getLocalSaves()[0]!, persistDetachedComposerSend);
  expect(mobileDurableOutbox.getLocalSaves()).toEqual([]);
  expect(mobileDurableOutbox.getSnapshot().map(({ item }) => item.clientId)).toEqual(['previous-send']);
  expect(await readComposerDocumentDraft(sessionId)).toEqual(edited);
});

it.each(['latest B', ''])('keeps a durably edited draft %j after startup reconciles the committed A', async (draft) => {
  const current = textComposerDocument(draft);
  const send: DurableOutboxRecord = {
    ...record(),
    item: { ...record().item, clientId: 'committed-a', sessionId: draft ? 'committed-draft-edit' : 'committed-draft-empty', text: 'message A', attachmentSlots: [] },
    draftHandoff: { before: textComposerDocument('message A'), after: emptyComposerDocument(), detached: true },
  };
  const sessionId = send.item.sessionId;
  const key = __testing.documentStorageKeyForSession(sessionId);
  mocks.data.set(key, JSON.stringify({
    ...current, draftEditedAt: 3000, pendingSend: { clientId: send.item.clientId, recovery: send },
  }));
  const pendingClear = { baseRevision: 5, clearedAt: 2000, reason: 'sent' as const, requiresAck: true as const };
  writeSyncedComposerDraft(send.deviceId, sessionId, {
    deviceId: send.deviceId, sessionKey: sessionId, text: '', attachments: [], revision: 5, updatedAt: 2000, pendingClear,
  }, { immediate: true });

  await mobileDurableOutbox.add(send);
  await mobileDurableOutbox.activate('');
  const recoveredSendAt = await reconcileMobileOutboxDrafts(sessionId, send.deviceId, 'disk busy');
  const restored = await readComposerDocumentDraft(sessionId);
  expect(restored).toEqual(current);
  expect(recoveredSendAt).toBeUndefined();
  expect(composerDraftEditedAt(restored!)).toBe(3000);
  expect(mobileDurableOutbox.getLocalSaves()).toEqual([]);
  expect(mobileDurableOutbox.getSnapshot().map(({ item }) => item.clientId)).toEqual(['committed-a']);

  preserveRecoveredLocalDraft(send.deviceId, sessionId, draft, recoveredSendAt, composerDraftEditedAt(restored!));
  expect(readSyncedComposerDraftSync(send.deviceId, sessionId)).toMatchObject({
    text: draft, updatedAt: 3000, dirtyText: true, pendingClear,
  });
});

it('persists cancellation for only the matching device and restores it after a cold activation', async () => {
  const own = record();
  own.creation = { draft: { workingDir: '/repo/.cindy-worktrees/failed', firstMessage: 'draft' } as NonNullable<DurableOutboxRecord['creation']>['draft'],
    originalWorkingDir: '/repo', deviceName: 'PC', planModeArm: false, restorePermissionMode: null };
  await mobileDurableOutbox.add(own);
  const other = { ...own, deviceId: 'other-device' };
  await mobileDurableOutbox.add(other);
  await persistCancelledCreationDraft({ sessionId: 'task', deviceId: 'mac' });
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  const restored = getCurrentMobileOutboxRecords().find((r) => r.deviceId === 'mac')!;
  expect(restored).toMatchObject({ suspended: true, state: 'failed', item: own.item,
    creation: { cancelled: true, draft: { workingDir: '/repo', firstMessage: 'draft' } } });
  expect(getCurrentMobileOutboxRecords().find((r) => r.deviceId === 'other-device')).toEqual(other);
});

it('does not cancel another account draft when the owner switches during activation', async () => {
  await mobileDurableOutbox.add(record());
  const original = new Map(mocks.data);
  const pending = persistCancelledCreationDraft({ sessionId: 'task', deviceId: 'mac' });
  setMobileAuthOwner('bob', 'global');
  await expect(pending).rejects.toThrow('OUTBOX_OWNER_CHANGED');
  expect(mocks.data).toEqual(original);
});

it('suspends only the matching creation before cleanup without claiming cancellation', async () => {
  const own = record();
  own.creation = { draft: { workingDir: '/repo/worktree' } as NonNullable<DurableOutboxRecord['creation']>['draft'],
    deviceName: 'PC', planModeArm: false, restorePermissionMode: null };
  const other = { ...own, deviceId: 'other-device' };
  await mobileDurableOutbox.add(own);
  await mobileDurableOutbox.add(other);
  await suspendCreationDraftForCleanup({ sessionId: 'task', deviceId: 'mac' });
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  expect(getCurrentMobileOutboxRecords().find(r => r.deviceId === 'mac')).toEqual({ ...own, suspended: true });
  expect(getCurrentMobileOutboxRecords().find(r => r.deviceId === 'other-device')).toEqual(other);
});

it('fences an owner change during cleanup suspension and refuses previous-send evidence', async () => {
  const own = record();
  own.creation = { draft: {} as NonNullable<DurableOutboxRecord['creation']>['draft'],
    deviceName: 'PC', planModeArm: false, restorePermissionMode: null };
  await mobileDurableOutbox.add(own);
  const original = new Map(mocks.data);
  const pending = suspendCreationDraftForCleanup({ sessionId: 'task', deviceId: 'mac' });
  setMobileAuthOwner('bob');
  await expect(pending).rejects.toThrow('OUTBOX_OWNER_CHANGED');
  expect(mocks.data).toEqual(original);
  setMobileAuthOwner('alice');
  await mobileDurableOutbox.update(own, { enqueueStarted: true });
  await expect(suspendCreationDraftForCleanup({ sessionId: 'task', deviceId: 'mac' })).rejects.toThrow('OUTBOX_CREATION_OWNERSHIP_UNRESOLVED');
  expect(getCurrentMobileOutboxRecords()[0].suspended).toBeUndefined();
});

it('still disposes confirmed-cancelled uploads when local deletion rejects', async () => {
  mocks.removeFiles.mockRejectedValueOnce(new Error('filesystem unavailable'));
  await expect(cleanupOutboxResources(record(), getMobileAuthOwner(), async () => 'token', true)).rejects.toThrow('filesystem unavailable');
  expect(mocks.discard).toHaveBeenCalledOnce();
  expect(await mocks.discard.mock.calls[0]![1].getToken()).toBe('token');
});

it('never disposes host-owned uploads even when local deletion rejects', async () => {
  mocks.removeFiles.mockRejectedValueOnce(new Error('filesystem unavailable'));
  await expect(cleanupOutboxResources(record(), getMobileAuthOwner(), async () => 'token', false)).rejects.toThrow('filesystem unavailable');
  expect(mocks.discard).not.toHaveBeenCalled();
});

it('hides the old realm ledger synchronously before the bridge activates the new owner', async () => {
  await mobileDurableOutbox.add(record());
  expect(getCurrentMobileOutboxRecords()).toHaveLength(1);
  setMobileAuthOwner('alice', 'cn');
  expect(mobileDurableOutbox.getSnapshot()).toHaveLength(1);
  expect(getCurrentMobileOutboxRecords()).toEqual([]);
});

it('keeps cleanup-only rows durable but hides them from sending and creation recovery views', async () => {
  await mobileDurableOutbox.add(record());
  await mobileDurableOutbox.update(mobileDurableOutbox.getSnapshot()[0]!, { state: 'host-owned', cleanupOutcome: 'cancelled' });
  expect(mobileDurableOutbox.getSnapshot()).toHaveLength(1);
  expect(getCurrentMobileOutboxRecords()).toEqual([]);
});

it('does not use a token that arrives after a same-membership realm switch', async () => {
  let resolve!: (token: string) => void;
  const token = new Promise<string>((done) => { resolve = done; });
  const getToken = vi.fn(() => token);
  discardOutboxUploads(record(), getMobileAuthOwner(), getToken);
  const readToken = mocks.discard.mock.calls[0]![1].getToken as () => Promise<string | null>;
  const pending = readToken();
  setMobileAuthOwner('alice', 'cn');
  resolve('old-realm-token');
  expect(await pending).toBeNull();
  expect(await readToken()).toBeNull();
  expect(getToken).toHaveBeenCalledOnce();
});

it('uses the current owner token for confirmed cancellation and refuses a different owner record', async () => {
  const own = record();
  discardOutboxUploads(own, getMobileAuthOwner(), async () => 'token');
  expect(await mocks.discard.mock.calls[0]![1].getToken()).toBe('token');
  setMobileAuthOwner('alice', 'cn');
  discardOutboxUploads(own, getMobileAuthOwner(), async () => 'other-token');
  expect(mocks.discard).toHaveBeenCalledOnce();
});

it('clears all persisted outbox records and files on logout so re-login does not resurrect stuck sends', async () => {
  const stuck = { ...record(), state: 'confirming' as const, enqueueStarted: true };
  await mobileDurableOutbox.add(stuck);
  expect(getCurrentMobileOutboxRecords()).toHaveLength(1);
  expect(mocks.data.size).toBe(1);

  await clearAllMobileDurableOutbox();
  expect(mobileDurableOutbox.getSnapshot()).toEqual([]);
  expect(mocks.data.size).toBe(0);
  expect(mocks.clearAllFiles).toHaveBeenCalledOnce();

  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  expect(getCurrentMobileOutboxRecords()).toEqual([]);
});

it('cancels persisted, active native, and adopted uploads on logout even after activate("") empties the active snapshot', async () => {
  const uploading: DurableOutboxRecord = {
    ...record(),
    state: 'queued',
    uploads: [{
      slot: 0,
      fileName: 'slot-0.png',
      name: 'photo.png',
      mimeType: 'image/png',
      kind: 'image',
      size: 10,
      pendingTransfer: {
        transferId: 'persisted-bg-transfer',
        kind: 'oss',
        key: 'oss-key-1',
        mimeType: 'image/png',
      },
    }],
  };
  await mobileDurableOutbox.add(uploading);

  const abortAdopted = vi.fn();
  registerAdoptedInFlightUpload(
    outboxUploadAdoptionKey(uploading, 0),
    outboxUploadAdoptionPrefix(uploading),
    {
      promise: new Promise(() => {}),
      abort: abortAdopted,
      discard: vi.fn(),
    },
  );

  const cancelledAtLedgerSize: Array<{ transferId: string; persistedKeys: number }> = [];
  const cancelUpload = vi.fn(async (transferId: string) => {
    cancelledAtLedgerSize.push({ transferId, persistedKeys: mocks.data.size });
  });
  const listActiveUploadIds = vi.fn(async () => ['active-native-only-transfer']);
  configureNativeBackgroundUploadRuntime({
    platform: 'ios',
    native: {
      startUpload: vi.fn(),
      cancelUpload,
      listActiveUploadIds,
    },
  });

  try {
    setMobileAuthOwner(null);
    await mobileDurableOutbox.activate('');
    expect(mobileDurableOutbox.getSnapshot()).toEqual([]);
    expect(mocks.data.size).toBe(1);

    await clearAllMobileDurableOutbox();
    expect(abortAdopted).toHaveBeenCalledOnce();
    expect(listActiveUploadIds).toHaveBeenCalledOnce();
    expect(cancelUpload).toHaveBeenCalledTimes(2);
    expect(cancelledAtLedgerSize).toEqual(expect.arrayContaining([
      { transferId: 'persisted-bg-transfer', persistedKeys: 1 },
      { transferId: 'active-native-only-transfer', persistedKeys: 1 },
    ]));
    expect(mocks.data.size).toBe(0);
    expect(mocks.clearAllFiles).toHaveBeenCalledOnce();
  } finally {
    clearAdoptedInFlightUploadsForTests();
    configureNativeBackgroundUploadRuntime({ platform: 'unknown', native: null });
  }
});
