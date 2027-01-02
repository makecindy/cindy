import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getAllKeys: async () => [],
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
  },
}));
vi.mock('expo-file-system', () => ({
  Directory: class {
    exists = false;
    delete() {}
  },
}));
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///docs/',
  cacheDirectory: 'file:///cache/',
  deleteAsync: async () => undefined,
  makeDirectoryAsync: async () => undefined,
  copyAsync: async () => undefined,
  getInfoAsync: async () => ({ exists: true, isDirectory: false, size: 100 }),
  readDirectoryAsync: async () => [],
}));
import { createDurableOutbox, type DurableOutboxRecord, type DurableUpload } from '@/session/durableOutbox';
import { createDurableOutboxDelivery } from '@/session/durableOutboxDelivery';
import { createMobileLocalAttachmentUploadController } from '@/session/mobileLocalAttachmentUpload';
import {
  cancelAdoptedInFlightUploads,
  claimAdoptedInFlightUpload,
  clearAdoptedInFlightUploadsForTests,
  outboxUploadAdoptionKey,
  outboxUploadAdoptionPrefix,
  registerAdoptedInFlightUpload,
} from '@/session/inFlightUploadAdoption';
import { readOutboxUpload } from '@/session/outboxUploadProgress';
import * as transport from '@/session/mobileAttachmentUpload';
import { uploadRetainedAttachment } from '@/session/newSessionAttachmentUploads';
import { createAttachmentBackgroundContinuation } from '@/session/attachmentBackgroundContinuation';
import { buildOutboxItem } from '@/session/sessionOutbox';
import { EMPTY_INPUT_PROJECTION } from '@/session/inputProjection';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { UploadFailurePoint } from '@/debug/uploadFailureEvidence';
import { createChatOutboxDelivery, enqueueChatMessage, pendingChatMessage } from '@/chat/chatOutbox';
import type { QueuedRemoteMessage, RemoteSerializedAttachment } from '@/session/types';

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getAllKeys: async () => [...data.keys()],
    getItem: async (key: string) => data.get(key) ?? null,
    setItem: async (key: string, value: string) => { data.set(key, value); },
    removeItem: async (key: string) => { data.delete(key); },
  };
}

function makeAttachment(id: string, name: string): RemoteSerializedAttachment {
  return {
    id,
    name,
    path: `cindy-oss://uploads/${id}`,
    ext: '.jpg',
    category: 'image',
    size: 100,
    mimeType: 'image/jpeg',
  };
}

function makeUpload(slot: number, name: string): DurableUpload {
  return {
    slot,
    fileName: `slot-${slot}.jpg`,
    name,
    kind: 'image',
    size: 100,
    mimeType: 'image/jpeg',
  };
}

afterEach(() => {
  clearAdoptedInFlightUploadsForTests();
  vi.useRealTimers();
});

describe('concurrent outbox uploads and in-flight pre-upload adoption', () => {
  it('connects a retained 225 MiB video to byte progress on a fresh queue upload', async () => {
    const file = { ...makeUpload(0, 'movie.mp4'), kind: 'file' as const, fileName: 'slot-0.mp4',
      mimeType: 'video/mp4', size: 225 * 1024 ** 2 };
    const record: DurableOutboxRecord = {
      version: 1, accountId: 'alice:cn', deviceId: 'pc', createdAt: 1, state: 'queued',
      enqueueStarted: false, uploads: [file],
      item: buildOutboxItem({ clientId: 'video', sessionId: 'task', text: 'caption',
        permissionModeAtSend: 'default', readyAttachments: [],
        claimedUploads: [{ localId: 'movie', kind: 'file', name: file.name, failed: false }] }),
    };
    const send = vi.spyOn(transport, 'uploadMobileAttachmentFromFile').mockImplementation(async (_, _uri, options) => {
      expect(options.onProgress).toBeTypeOf('function');
      expect(options.restartProgress).toBeTypeOf('function');
      options.onProgress!(90 * 1024 ** 2, file.size);
      expect(readOutboxUpload(outboxUploadAdoptionKey(record, 0))?.bytes).toEqual({ loaded: 90 * 1024 ** 2, total: file.size });
      return makeAttachment('uploaded', file.name);
    });
    try {
      await uploadRetainedAttachment(record, file, async () => 'tok', () => true);
      expect(send).toHaveBeenCalledOnce();
      expect(readOutboxUpload(outboxUploadAdoptionKey(record, 0))).toBeUndefined();
    } finally {
      send.mockRestore();
    }
  });

  it.each(['cancel', 'retry'])('keeps a 225 MiB task video and its follow-up in order through reconnect and %s', async action => {
    const storage = memoryStorage();
    const store = createDurableOutbox(storage);
    await store.activate('alice:cn');
    const file = { ...makeUpload(0, 'movie.mp4'), kind: 'file' as const, fileName: 'slot-0.mp4',
      mimeType: 'video/mp4', size: 225 * 1024 ** 2 };
    for (const clientId of ['video', 'next']) {
      const video = clientId === 'video';
      await store.add({
        version: 1, accountId: 'alice:cn', deviceId: 'pc', createdAt: 1, state: 'queued',
        enqueueStarted: false, uploads: video ? [file] : [],
        item: buildOutboxItem({ clientId, sessionId: 'task', text: video ? 'caption' : 'next',
          permissionModeAtSend: 'default', readyAttachments: [],
          claimedUploads: video ? [{ localId: 'movie', kind: 'file', name: file.name, failed: false }] : [] }),
      });
    }
    const sent: string[] = [];
    let online = false;
    const upload = vi.fn(async () => {
      if (!online) throw new Error('offline');
      return { ...makeAttachment('uploaded', file.name), ...file, category: 'file' as const, ext: '.mp4' };
    });
    const delivery = createDurableOutboxDelivery({
      store, isCurrent: () => true, canRun: () => true, upload,
      projection: async () => ({ ...EMPTY_INPUT_PROJECTION, sessionId: 'task', inputDeliveryVersion: 1 }),
      session: async () => ({ id: 'task', status: 'active' }),
      prepare: async r => ({ clientId: r.item.clientId } as QueuedRemoteMessage),
      enqueue: async r => {
        sent.push(r.item.text);
        return { ...EMPTY_INPUT_PROJECTION, sessionId: 'task', inputDeliveryVersion: 1,
          deliveryReceipts: [{ clientId: r.item.clientId, state: 'accepted' }] };
      },
      cancel: async () => true, history: async () => false, bindProjection: () => () => undefined,
      cleanup: async () => {}, discardUploads: () => {}, retryable: () => true,
      describe: String, confirmationMessage: 'confirm', clearedMessage: 'cleared',
    });
    await delivery.run();
    expect(upload).toHaveBeenCalledOnce();
    expect(sent).toEqual([]);
    await store.activate('');
    await store.activate('alice:cn');
    const first = store.getSnapshot()[0]!;
    expect(first.item.text).toBe('caption');
    if (action === 'cancel') {
      await store.update(first, { state: 'host-owned', cleanupOutcome: 'cancelled', cancelRequested: true });
    }
    online = true;
    delivery.wake();
    await delivery.run();
    await delivery.run();
    expect(sent).toEqual(action === 'cancel' ? ['next'] : ['caption', 'next']);
    expect(upload).toHaveBeenCalledTimes(action === 'cancel' ? 1 : 2);
    delivery.stop();
  });

  it('uploads up to 3 durable outbox attachments concurrently and retains completed slots on partial failure', async () => {
    const store = createDurableOutbox(memoryStorage());
    await store.activate('alice:cn');

    const uploads = [0, 1, 2, 3, 4].map((slot) => makeUpload(slot, `p${slot}.jpg`));
    const item = buildOutboxItem({
      clientId: 'client-concurrent',
      sessionId: 'session-1',
      text: 'multi photo',
      permissionModeAtSend: 'default',
      readyAttachments: [],
      claimedUploads: uploads.map((u) => ({
        localId: `l-${u.slot}`,
        kind: 'image',
        previewUri: `file:///p${u.slot}.jpg`,
        name: u.name,
        failed: false,
      })),
    });
    await store.add({
      version: 1,
      accountId: 'alice:cn',
      deviceId: 'mac-1',
      createdAt: Date.now(),
      state: 'queued',
      uploads,
      item,
    });

    let currentInFlight = 0;
    let peakInFlight = 0;
    const uploadCalls: number[] = [];
    let failSlot2Once = true;
    const gates = new Map<number, () => void>();
    const enqueued = vi.fn(async () => ({
      ...EMPTY_INPUT_PROJECTION,
      sessionId: 'session-1',
      inputDeliveryVersion: 1 as const,
      deliveryReceipts: [{ clientId: 'client-concurrent', state: 'accepted' as const }],
    }));

    const delivery = createDurableOutboxDelivery({
      store,
      isCurrent: () => true,
      canRun: () => true,
      projection: async () => ({
        ...EMPTY_INPUT_PROJECTION,
        sessionId: 'session-1',
        inputDeliveryVersion: 1,
      }),
      session: async () => ({ id: 'session-1', status: 'active' }),
      prepare: async (r) => ({
        clientId: r.item.clientId,
        text: r.item.text,
        attachments: r.item.attachmentSlots.filter((a): a is RemoteSerializedAttachment => a !== null),
      } as unknown as QueuedRemoteMessage),
      upload: async (_r, upload) => {
        uploadCalls.push(upload.slot);
        currentInFlight += 1;
        peakInFlight = Math.max(peakInFlight, currentInFlight);
        try {
          await new Promise<void>((resolve) => {
            gates.set(upload.slot, resolve);
            if (currentInFlight >= 3 || upload.slot >= 3) {
              for (const [, release] of [...gates]) {
                gates.delete(upload.slot);
                release();
              }
              gates.clear();
            }
          });
          if (upload.slot === 2 && failSlot2Once) {
            failSlot2Once = false;
            throw new Error('TEMPORARY_NETWORK');
          }
          return makeAttachment(`att-${upload.slot}`, upload.name);
        } finally {
          currentInFlight -= 1;
        }
      },
      enqueue: enqueued,
      cancel: async () => true,
      history: async () => false,
      bindProjection: () => () => undefined,
      cleanup: async () => undefined,
      discardUploads: () => undefined,
      retryable: (error) => error instanceof Error && error.message === 'TEMPORARY_NETWORK',
      describe: (error) => error instanceof Error ? error.message : String(error),
      confirmationMessage: 'confirm',
      clearedMessage: 'cleared',
    });

    await delivery.run();
    expect(peakInFlight).toBe(3);
    const afterFirstAttempt = store.getSnapshot()[0]!;
    expect(afterFirstAttempt.item.attachmentSlots[0]?.id).toBe('att-0');
    expect(afterFirstAttempt.item.attachmentSlots[1]?.id).toBe('att-1');
    expect(afterFirstAttempt.item.attachmentSlots[2]).toBeNull();
    expect(enqueued).not.toHaveBeenCalled();

    uploadCalls.length = 0;
    delivery.wake();
    await delivery.run();
    expect(uploadCalls).not.toContain(0);
    expect(uploadCalls).not.toContain(1);
    expect(uploadCalls).toEqual(expect.arrayContaining([2, 3, 4]));
    expect(enqueued).toHaveBeenCalledOnce();
    const finalRecord = store.getSnapshot()[0]!;
    expect(finalRecord.item.attachmentSlots.map((a) => a?.id)).toEqual([
      'att-0',
      'att-1',
      'att-2',
      'att-3',
      'att-4',
    ]);
  });

  it('keeps an adopted picker upload alive across composer-wide removal and unmount', async () => {
    let resolveUpload!: (attachment: RemoteSerializedAttachment) => void;
    let markUploadStarted!: () => void;
    const uploadStarted = new Promise<void>((resolve) => { markUploadStarted = resolve; });
    let uploadSignal: AbortSignal | undefined;
    let report!: (loaded: number, total: number) => void;
    let restart!: () => typeof report;
    const onConsumed = vi.fn();
    const onAbandoned = vi.fn();
    const discarded = vi.fn();

    const controller = createMobileLocalAttachmentUploadController({
      preprocess: async (input) => ({ uri: input.uri, name: input.name, mimeType: input.mimeType, size: input.size }),
      statSize: async () => 128,
      assertSize: () => undefined,
      upload: async (_candidate, _uri, opts) => {
        uploadSignal = opts.signal;
        report = opts.onProgress!;
        restart = opts.restartProgress!;
        report(32, 128);
        markUploadStarted();
        return new Promise<RemoteSerializedAttachment>((resolve) => {
          resolveUpload = resolve;
        });
      },
      discard: discarded,
      onPendingChange: () => undefined,
      onUploaded: () => undefined,
      onFailed: () => undefined,
    });

    controller.enqueue([
      {
        kind: 'image',
        uri: 'file:///picked-1.jpg',
        name: 'picked-1.jpg',
        size: 128,
        mimeType: 'image/jpeg',
        onConsumed,
        onAbandoned,
      },
    ], { token: 'tok' });
    await uploadStarted;
    expect(uploadSignal?.aborted).toBe(false);

    const record: DurableOutboxRecord = {
      version: 1,
      accountId: 'alice:cn',
      deviceId: 'mac-1',
      createdAt: Date.now(),
      state: 'queued',
      uploads: [makeUpload(0, 'picked-1.jpg')],
      item: buildOutboxItem({
        clientId: 'client-adopt',
        sessionId: 'session-1',
        text: 'hello',
        permissionModeAtSend: 'default',
        readyAttachments: [],
        claimedUploads: [{ localId: 'local-attachment-upload-1', kind: 'image', previewUri: 'file:///picked-1.jpg', failed: false }],
      }),
    };

    const handoff = controller.beginHandoff();
    const prepared = await handoff.prepare();
    expect(prepared).toHaveLength(1);
    handoff.release(true, {
      adopt: (localId) => localId === prepared[0]!.localId
        ? {
            key: outboxUploadAdoptionKey(record, 0),
            prefix: outboxUploadAdoptionPrefix(record),
          }
        : null,
    });

    controller.removeAll();
    expect(uploadSignal?.aborted).toBe(false);
    controller.dispose();
    expect(uploadSignal?.aborted).toBe(false);
    expect(controller.isRetainingUri('file:///picked-1.jpg')).toBe(true);

    const key = outboxUploadAdoptionKey(record, 0);
    expect(readOutboxUpload(key)?.bytes?.loaded).toBe(32);
    const adoptedPromise = uploadRetainedAttachment(
      record,
      record.uploads[0]!,
      async () => 'tok',
      () => true,
    );
    const nextRoute = restart();
    report(127, 128);
    expect(readOutboxUpload(key)?.bytes).toBeUndefined();
    nextRoute(16, 128);
    expect(readOutboxUpload(key)?.bytes?.loaded).toBe(16);
    resolveUpload(makeAttachment('att-adopted', 'picked-1.jpg'));

    const result = await adoptedPromise;
    expect(result.id).toBe('att-adopted');
    expect(readOutboxUpload(key)).toBeUndefined();
    expect(onConsumed).toHaveBeenCalledOnce();
    expect(onAbandoned).not.toHaveBeenCalled();
    expect(discarded).not.toHaveBeenCalled();
  });

  it.each([false, true])('cancels adopted uploads and discards late results (claimed=%s)', async claimed => {
    const abort = vi.fn();
    const discard = vi.fn();
    let resolveLate!: (att: RemoteSerializedAttachment) => void;
    const record = {
      accountId: 'alice:cn',
      deviceId: 'mac-1',
      item: { sessionId: 's1', clientId: 'c1' },
    } as DurableOutboxRecord;

    registerAdoptedInFlightUpload(
      outboxUploadAdoptionKey(record, 0),
      outboxUploadAdoptionPrefix(record),
      {
        promise: new Promise((resolve) => { resolveLate = resolve; }),
        abort,
        discard,
      },
    );

    const key = outboxUploadAdoptionKey(record, 0);
    const adoption = claimed ? claimAdoptedInFlightUpload(key) : null;
    if (claimed) {
      expect(adoption).not.toBeNull();
      expect(claimAdoptedInFlightUpload(key)).toBeNull();
    }
    cancelAdoptedInFlightUploads(record);
    expect(abort).toHaveBeenCalledOnce();
    if (adoption) await expect(adoption.promise).rejects.toThrow('UPLOAD_CANCELLED');
    const late = makeAttachment('late-att', 'late.jpg');
    resolveLate(late);
    await Promise.resolve();
    expect(discard).toHaveBeenCalledWith(late);
  });

  it.each(['group', 'direct'] as const)('never posts a %s video caption alone across a paused upload and restart', async kind => {
    setMobileAuthOwner('alice', 'cn');
    const storage = memoryStorage();
    const store = createDurableOutbox(storage);
    await store.activate('alice:cn');
    const file = { ...makeUpload(0, 'clip.mp4'), kind: 'file' as const, fileName: 'slot-0.mp4',
      mimeType: 'video/mp4', size: 90 * 1024 ** 2 };
    const input = { clientId: 'video', text: 'caption', mentions: { all: false, botIds: [] },
      ...(kind === 'direct' ? { conversationKind: 'direct' as const } : {}) };
    const item = buildOutboxItem({ ...input, sessionId: 'room', permissionModeAtSend: 'default',
      readyAttachments: [], claimedUploads: [{ localId: 'movie', kind: 'file', name: file.name, failed: false }] });
    await enqueueChatMessage(store, 'alice:cn', 'room', input, 0, undefined, undefined, { uploads: [file], item });
    const posts: Array<{ text: string; attachments?: RemoteSerializedAttachment[] }> = [];
    const delivery = (source: typeof store, foreground: boolean) => createChatOutboxDelivery({
      store: source, current: () => true, canRun: row => foreground || !!row, accessLost: async () => {},
      client: {
        syncListState: async () => {}, personalList: { hidden: () => false },
        send: async (_room: string, body: typeof input) => { posts.push(body); return { id: 'receipt' }; },
      } as never,
      upload: async () => {
        if (!foreground) throw new Error('CONNECTION_LOST');
        return { ...makeAttachment('media', file.name), ...file, category: 'file', ext: '.mp4' };
      },
    });
    await delivery(store, false).send(true);
    expect(posts).toEqual([]);
    const restored = createDurableOutbox(storage);
    await restored.activate('alice:cn');
    expect(restored.getSnapshot()[0]).toMatchObject({ state: 'queued', enqueueStarted: false, item: { text: 'caption' } });
    const resumed = delivery(restored, true);
    await resumed.send(true);
    await resumed.send(true);
    expect(posts).toMatchObject([{ text: 'caption', attachments: [{ id: 'media', name: 'clip.mp4' }] }]);
  });

  it.each(['foreground', 'background'])('keeps a mismatched uploaded file out of a new post in the %s', async mode => {
    setMobileAuthOwner('alice', 'cn');
    const store = createDurableOutbox(memoryStorage());
    await store.activate('alice:cn');
    const row = await enqueueChatMessage(store, 'alice:cn', 'room', {
      clientId: 'video', text: 'caption', mentions: { all: false, botIds: [] },
      attachments: [makeAttachment('original', 'file.jpg')],
    }, 0);
    await store.update(row, { chat: { ...row.chat!, input: {
      ...row.chat!.input, attachments: [makeAttachment('different', 'file.jpg')],
    } } });
    const send = vi.fn(async () => ({ id: 'receipt' }));
    await createChatOutboxDelivery({
      store, current: () => true, canRun: candidate => mode === 'foreground' || !!candidate, accessLost: async () => {},
      client: { syncListState: async () => {}, personalList: { hidden: () => false }, send } as never,
    }).send(true);
    expect(send).not.toHaveBeenCalled();
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', enqueueStarted: false, item: { text: 'caption' } });
  });

  it('uploads chat outbox attachments concurrently (3-way), shows previews in pendingChatMessage, and sends with full attachments', async () => {
    setMobileAuthOwner('alice', 'cn');
    const store = createDurableOutbox(memoryStorage());
    await store.activate('alice:cn');

    const uploads = [0, 1, 2, 3].map((slot) => makeUpload(slot, `chat-${slot}.jpg`));
    const item = buildOutboxItem({
      clientId: 'chat-client-1',
      sessionId: 'room-1',
      text: 'group photos',
      permissionModeAtSend: 'default',
      readyAttachments: [],
      claimedUploads: uploads.map((u) => ({
        localId: `cl-${u.slot}`,
        kind: 'image',
        previewUri: `file:///chat-${u.slot}.jpg`,
        name: u.name,
        failed: false,
      })),
    });

    const saved = await enqueueChatMessage(
      store,
      'alice:cn',
      'room-1',
      { clientId: 'chat-client-1', text: 'group photos', mentions: { all: false, botIds: [] } },
      1,
      undefined,
      undefined,
      { uploads, item },
    );

    const previewMsg = pendingChatMessage(saved);
    expect(previewMsg.attachments).toHaveLength(4);
    expect(previewMsg.attachments[0]?.name).toBe('chat-0.jpg');

    registerAdoptedInFlightUpload(
      outboxUploadAdoptionKey(saved, 0),
      outboxUploadAdoptionPrefix(saved),
      {
        promise: Promise.resolve(makeAttachment('adopted-chat-0', 'chat-0.jpg')),
        abort: () => undefined,
        discard: () => undefined,
      },
    );

    let inFlight = 0;
    let peakInFlight = 0;
    const uploadedSlots: number[] = [];
    const sentInputs: unknown[] = [];
    const gates: Array<() => void> = [];

    const delivery = createChatOutboxDelivery({
      store,
      client: {
        syncListState: async () => undefined,
        personalList: { hidden: () => false },
        send: async (_room: string, input: unknown) => {
          sentInputs.push(input);
          return { id: 'msg-1', seq: '10' };
        },
        load: async () => ({ messages: [], snapshot: { cursor: '10', members: [], messages: [] } }),
        me: async () => 'self-1',
        actors: async () => [],
      } as never,
      current: () => true,
      canRun: () => true,
      accessLost: async () => undefined,
      upload: async (_room, upload) => {
        uploadedSlots.push(upload.slot);
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        try {
          await new Promise<void>((resolve) => {
            gates.push(resolve);
            if (gates.length >= 3 || upload.slot === 3) {
              while (gates.length) gates.shift()!();
            }
          });
          return makeAttachment(`uploaded-chat-${upload.slot}`, upload.name);
        } finally {
          inFlight -= 1;
        }
      },
    });

    await delivery.send(true);
    expect(uploadedSlots).not.toContain(0);
    expect(uploadedSlots.sort()).toEqual([1, 2, 3]);
    expect(peakInFlight).toBe(3);
    expect(sentInputs).toHaveLength(1);
    const postedInput = sentInputs[0] as { attachments?: RemoteSerializedAttachment[] };
    expect(postedInput.attachments?.map((a) => a.id)).toEqual([
      'adopted-chat-0',
      'uploaded-chat-1',
      'uploaded-chat-2',
      'uploaded-chat-3',
    ]);
  });

  it('keeps Device Link and background work active for pending attachment outbox records until settled', async () => {
    vi.useFakeTimers();
    const releaseConn = vi.fn();
    const releaseWork = vi.fn();
    const onIdle = vi.fn();
    const continuation = createAttachmentBackgroundContinuation({
      holdConnection: () => releaseConn,
      requestWork: async () => ({ budgetMs: 20_000, end: releaseWork }),
      onIdle,
    });

    const pendingRecord = {
      accountId: 'alice:cn',
      deviceId: 'mac-1',
      state: 'queued',
      uploads: [makeUpload(0, 'a.jpg')],
      item: { sessionId: 's1', clientId: 'c1', attachmentSlots: [null] },
    } as unknown as DurableOutboxRecord;

    continuation.sync([pendingRecord], true);
    await vi.advanceTimersByTimeAsync(0);
    expect(continuation.canContinue(pendingRecord)).toBe(true);
    expect(releaseConn).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(19_900);
    expect(continuation.activate([pendingRecord], true)).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(continuation.canContinue(pendingRecord)).toBe(true);

    const handedOffRecord = { ...pendingRecord, state: 'host-owned', retrySafe: true } as unknown as DurableOutboxRecord;
    continuation.sync([handedOffRecord], true);
    expect(continuation.canContinue(handedOffRecord)).toBe(false);
    expect(releaseConn).toHaveBeenCalledTimes(2);
    expect(releaseWork).toHaveBeenCalledTimes(2);
    expect(onIdle).toHaveBeenCalledOnce();
  });

  it.each<[string, string, () => Promise<string | null>, string]>([
    ['token', 'slot-0.jpg', async () => { throw new Error('signed out'); }, 'signed out'],
    ['source', '../alice.jpg', async () => 'token', 'OUTBOX_FILE_INVALID'],
  ])('records the %s step when an outbox upload fails before it starts', async (phase, fileName, getToken, message) => {
    const record = {
      accountId: 'alice:cn', deviceId: 'mac-1', item: { sessionId: 'session-1', clientId: 'client-1' },
    } as unknown as DurableOutboxRecord;
    const at: UploadFailurePoint = { phase: 'upload' };
    await expect(uploadRetainedAttachment(
      record, { ...makeUpload(0, 'p.jpg'), fileName }, getToken, () => true, undefined, undefined, at,
    )).rejects.toThrow(message);
    expect(at).toEqual({ phase });
  });
});
