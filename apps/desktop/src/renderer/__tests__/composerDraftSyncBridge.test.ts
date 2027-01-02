// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JSONContent } from '@tiptap/core';
import {
  COMPOSER_DRAFT_CHANGED_CHANNEL,
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS,
  sharedTaskHostPeer,
  type ComposerDraftAttachment,
  type ComposerDraftChangedEvent,
  type ComposerDraftGetResult,
  type ComposerDraftListResult,
  type ComposerDraftMutateResult,
  type ComposerDraftMutation,
  type ComposerDraftRecord,
} from '@cindy/device-link';
import {
  createComposerDraftSyncBridge,
  IME_COMMIT_SETTLE_MS,
  type DraftSyncAdapter,
} from '@/lib/composerDraftSyncBridge';
import {
  COMPOSER_DRAFT_MAX_BYTES,
  captureRemoteSnapshotVersion,
  readMissingHostDrafts,
  removePersistedComposerDraft,
  removePersistedRemoteComposerDraft,
  writePersistedLocalComposerDraftReplay,
  writePersistedComposerDraft,
  writePersistedRemoteComposerDraft,
  readPersistedComposerDrafts,
  readPersistedRemoteComposerDrafts,
} from '@/lib/composerDraftPersistence';
import { NEW_MAKER_DRAFT_KEY, remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';
import {
  composerDocumentToPlainText,
  plainTextToComposerDocument,
} from '@/lib/composerListDocument';
import type { AttachedFile, ImageAnnotationStroke } from '@/lib/fileTypes';
import {
  buildUserMessageAttachmentPayload,
  isRemoteMaterializationValid,
  serializeAttachedFiles,
} from '@/lib/messageAttachmentPayload';
import {
  clearDraft,
  getDraft,
  markRemoteDraftDeviceReconnected,
  observeRemoteDraftDevicePresence,
  restoreRemoteOptimisticDraft,
  waitForComposerDraftHydration,
  watchRemoteComposerDraft,
  flushComposerDraftPersistence,
  mergeIncomingAttachments,
  moveDraftToSession,
  registerDraftFlush,
  resetComposerDraftSyncForTest,
  saveDraft,
  setComposerDraftImeComposing,
  setComposerDraftOwner,
  setComposerDraftRemoteSessionResolver,
} from '@/lib/composerDraftStore';
import { isRemoteMediaUrl, parseRemoteMediaUrl } from '../../shared/remoteMediaUrl';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { needsAnnotationMaterialize } from '@/lib/annotationBurnIn';

describe('composerDraftSyncBridge', () => {
  let ownerId = 'user-1';
  const currentOwnerPrefix = () => `owner:${encodeURIComponent(ownerId)}:`;
  const ownerPrefix = `owner:${encodeURIComponent('user-1')}:`;
  let activeText = new Map<string, JSONContent | null>();
  let activeAttachments = new Map<string, AttachedFile[]>();
  let pendingLocalTimerKeys = new Set<string>();
  let appliedCalls: Array<{ localKey: string; update: Parameters<DraftSyncAdapter['applySyncedState']>[1] }> = [];
  let taggedCalls: Array<{ localKey: string; attachmentId: string; info: { deviceId: string; mediaUrl?: string; stagedPath?: string; sourceUrl?: string; sourcePath?: string } }> = [];
  let localPushCb: ((event: unknown, ownerStamp?: { dataOwnerId: string | null; ownerGeneration: number }) => void) | null = null;
  let remotePushCb: ((push: { deviceId: string; channel: string; payload: unknown }) => void) | null = null;
  let localMutate: ReturnType<typeof vi.fn>;
  let localList: ReturnType<typeof vi.fn>;
  let remoteInvoke: ReturnType<typeof vi.fn>;
  const bridges = new Set<ReturnType<typeof createComposerDraftSyncBridge>>();

  function createBridge(overrides: Partial<DraftSyncAdapter> = {}) {
    const bridge = createComposerDraftSyncBridge({
      getActiveOwnerId: () => ownerId,
      getOwnerPrefix: currentOwnerPrefix,
      getDraftSnapshot: (localKey) => ({
        text: activeText.get(localKey) ?? null,
        attachments: activeAttachments.get(localKey) ?? [],
        hasPendingLocalTextTimer: pendingLocalTimerKeys.has(localKey),
      }),
      flushEditor: () => undefined,
      applySyncedState: (localKey, update) => {
        appliedCalls.push({ localKey, update });
        if (update.text !== undefined) activeText.set(localKey, update.text);
        if (update.attachments !== undefined) activeAttachments.set(localKey, update.attachments);
      },
      tagAttachmentMaterialized: (localKey, attachmentId, info) => {
        taggedCalls.push({ localKey, attachmentId, info });
      },
      resolveRemoteSessionDeviceId: (sid) => (sid.startsWith('remote-sess') ? 'mac-mini' : null),
      ...overrides,
    });
    bridges.add(bridge);
    return bridge;
  }

  beforeEach(() => {
    ownerId = 'user-1';
    localStorage.clear();
    activeText = new Map();
    activeAttachments = new Map();
    pendingLocalTimerKeys = new Set();
    appliedCalls = [];
    taggedCalls = [];
    localPushCb = null;
    remotePushCb = null;
    localMutate = vi.fn(async (mutation: ComposerDraftMutation) => ({
      applied: true,
      draft: null,
      revision: 1,
      ...(mutation.op === 'addAttachment'
        ? {
            attachment: {
              id: mutation.attachment.id,
              name: mutation.attachment.name,
              mimeType: mutation.attachment.mimeType,
              size: mutation.attachment.size,
              ext: mutation.attachment.ext,
              category: mutation.attachment.category,
              mediaUrl: `cindy-media://blobs/${'c'.repeat(64)}.png`,
              addedAt: 1000,
            },
          }
        : {}),
    }));
    localList = vi.fn(async () => ({
      drafts: [],
      revision: 1,
      clearedBySessionKey: {},
    }));
    remoteInvoke = vi.fn();

    Object.assign(window, {
      electronAPI: {
        composerDraft: {
          get: vi.fn(),
          list: localList,
          mutate: localMutate,
          onChanged: (cb: typeof localPushCb) => {
            localPushCb = cb;
            return () => {
              localPushCb = null;
            };
          },
        },
        deviceLink: {
          invoke: remoteInvoke,
          onRemotePush: (cb: typeof remotePushCb) => {
            remotePushCb = cb;
            return () => {
              remotePushCb = null;
            };
          },
        },
      },
    });
  });

  afterEach(() => {
    for (const bridge of bridges) bridge.resetForTest();
    bridges.clear();
    delete (window as { electronAPI?: unknown }).electronAPI;
    localStorage.clear();
  });

  it('reconciles missed Host tombstones on reconnect and retains identical local retyping and new attachments', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    let notify!: (state: { status: string; connection: number }) => void;
    Object.assign(window.electronAPI!, { hostClientMode: true, hostConnection: {
      onStateChanged(cb: typeof notify) { notify = cb; return () => {}; },
    } });
    const keys = ['clean', 'edited', 'attached'];
    localList.mockResolvedValueOnce({ revision: 3, clearedBySessionKey: {}, drafts: keys.map((sessionKey, index) => ({
      sessionKey, text: 'hello', revision: index + 1, attachments: [], updatedAt: Date.now(),
    })) }).mockResolvedValue({ revision: 6, drafts: [], clearedBySessionKey: { clean: 4, edited: 5, attached: 6 } });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    notify({ status: 'connected', connection: 1 });
    notify({ status: 'disconnected', connection: 1 });
    const original = activeText.get('edited')!;
    bridge.stageLocalTextEdit('edited', plainTextToComposerDocument('replacement'));
    bridge.stageLocalTextEdit('edited', original);
    activeAttachments.set('attached', [{ id: 'new', name: 'fresh.pdf' } as AttachedFile]);
    notify({ status: 'connected', connection: 2 });
    notify({ status: 'connected', connection: 2 });
    await vi.waitFor(() => expect(activeText.get('clean')).toBeNull());
    expect(activeText.get('edited')).toEqual(original);
    expect(activeAttachments.get('attached')?.[0]?.id).toBe('new');
    expect(localList).toHaveBeenCalledTimes(2);
    expect(localMutate).not.toHaveBeenCalled();
    await bridge.pushText('clean', plainTextToComposerDocument('first edit after reconnect'));
    expect(localMutate).toHaveBeenCalledWith(expect.objectContaining({
      op: 'setText', text: 'first edit after reconnect', baseRevision: 6,
    }), expect.objectContaining({ ownerGeneration: expect.any(Number) }));
    await bridge.pushText('edited', original);
    expect(localMutate).toHaveBeenCalledTimes(1);
    bridge.stageLocalTextEdit('edited', original);
    await bridge.pushText('edited', original);
    expect(localMutate).toHaveBeenLastCalledWith(expect.objectContaining({
      op: 'setText', text: 'hello', baseRevision: 6,
    }), expect.objectContaining({ ownerGeneration: expect.any(Number) }));
  });

  it('keeps retained text visible without resending it from the old timer after a live clear', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const bridge = createBridge();
    localList.mockResolvedValueOnce({ revision: 2, clearedBySessionKey: {}, drafts: [
      { sessionKey: 'kept', text: 'hello', revision: 2, attachments: [], updatedAt: Date.now() },
    ] });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    pendingLocalTimerKeys.add('kept');
    activeText.set('kept', plainTextToComposerDocument('hello again'));
    localPushCb?.({
      sessionKey: 'kept', op: 'clear', draft: null, revision: 7, updatedAt: 3000, clearedAt: 3000,
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(composerDocumentToPlainText(activeText.get('kept') ?? null)).toBe('hello again');
    pendingLocalTimerKeys.delete('kept');
    await bridge.pushText('kept', activeText.get('kept') ?? null);
    expect(localMutate).not.toHaveBeenCalled();
    bridge.stageLocalTextEdit('kept', plainTextToComposerDocument('new edit'));
    await bridge.pushText('kept', plainTextToComposerDocument('new edit'));
    expect(localMutate).toHaveBeenLastCalledWith(expect.objectContaining({
      op: 'setText', text: 'new edit', baseRevision: 7,
    }), expect.objectContaining({ ownerGeneration: expect.any(Number) }));
  });

  it('sends identical text retyped after a Host clear once the pre-clear write returns', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    let finishWrite!: (result: unknown) => void;
    localMutate.mockImplementationOnce(() => new Promise(resolve => { finishWrite = resolve; }));
    const same = plainTextToComposerDocument('same words');
    activeText.set('kept', same);
    const pendingWrite = bridge.pushText('kept', same);
    localPushCb?.({
      sessionKey: 'kept', op: 'clear', draft: null, revision: 7, updatedAt: 3000, clearedAt: 3000,
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    const retyped = plainTextToComposerDocument('same words');
    activeText.set('kept', retyped);
    bridge.stageLocalTextEdit('kept', retyped);
    await bridge.pushText('kept', retyped);
    finishWrite({ applied: true, draft: null, revision: 6 });
    await pendingWrite;
    await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(2));
    expect(localMutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: 'setText', text: 'same words', baseRevision: 7 }),
      { dataOwnerId: ownerId, ownerGeneration: 1 },
    );
  });

  it('does not resurrect a pre-clear attachment event arriving during a local sent clear', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-shot';
    let finishClear!: (value: unknown) => void;
    localMutate.mockImplementationOnce(() => new Promise(resolve => { finishClear = resolve; }));
    const clearing = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'addAttachment', revision: 1, updatedAt: 1000,
      draft: {
        sessionKey, text: '', revision: 1, updatedAt: 1000,
        attachments: [{
          id: 'att-shot', name: 'screenshot.png', mimeType: 'image/png', size: 10, ext: '.png',
          category: 'image' as const, mediaUrl: `cindy-media://blobs/${'c'.repeat(64)}.png`, addedAt: 1000,
        }],
      },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(activeAttachments.get(sessionKey)).toBeUndefined();
    finishClear({ applied: true, draft: null, revision: 2, clearedAt: 2000 });
    await clearing;
    localPushCb?.({
      sessionKey, op: 'clear', draft: null, revision: 2, updatedAt: 2000, clearedAt: 2000,
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(activeAttachments.get(sessionKey)).toBeUndefined();
    expect(appliedCalls.filter(({ localKey }) => localKey === sessionKey)).toEqual([]);

    let finishSecondClear!: (value: unknown) => void;
    localMutate.mockImplementationOnce(() => new Promise(resolve => { finishSecondClear = resolve; }));
    const secondClear = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'setText', revision: 5, updatedAt: 5000,
      draft: { sessionKey, text: 'next draft', attachments: [], revision: 5, updatedAt: 5000 },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(activeText.get(sessionKey)).toBeUndefined();
    finishSecondClear({ applied: true, draft: null, revision: 4, clearedAt: 4000 });
    await secondClear;
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('next draft');
  });

  it('shows the host draft returned when a local sent clear is rejected as stale', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
    let finishClear!: (value: unknown) => void;
    localMutate.mockImplementationOnce(() => new Promise(resolve => { finishClear = resolve; }));
    const clearing = bridge.pushClear(NEW_MAKER_DRAFT_KEY, 'sent');
    const currentDraft = {
      sessionKey, text: 'newer draft', attachments: [], revision: 3, updatedAt: 3000,
    };
    localPushCb?.({
      sessionKey, op: 'setText', revision: 3, updatedAt: 3000, draft: currentDraft,
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(activeText.get(NEW_MAKER_DRAFT_KEY)).toBeUndefined();
    finishClear({ applied: false, draft: currentDraft, revision: 3 });
    await clearing;
    expect(composerDocumentToPlainText(activeText.get(NEW_MAKER_DRAFT_KEY) ?? null)).toBe('newer draft');
  });

  it('replays a post-clear draft stashed during a local clear whose response times out after the clear event', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-timeout';
    let rejectClear!: (error: Error) => void;
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectClear = reject; }));
    const clearing = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'clear', draft: null, revision: 2, updatedAt: 2000, clearedAt: 2000,
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    localPushCb?.({
      sessionKey, op: 'setText', revision: 3, updatedAt: 3000,
      draft: { sessionKey, text: 'after clear', attachments: [], revision: 3, updatedAt: 3000 },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(activeText.get(sessionKey)).toBeUndefined();
    rejectClear(new Error('timeout'));
    await clearing;
    await vi.waitFor(() => {
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('after clear');
    });
  });

  it('replays a post-clear attachment event without overwriting text typed after sending', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-typed';
    activeText.set(sessionKey, plainTextToComposerDocument('typed after send'));
    let finishClear!: (value: unknown) => void;
    localMutate.mockImplementationOnce(() => new Promise(resolve => { finishClear = resolve; }));
    const clearing = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'addAttachment', revision: 5, updatedAt: 5000,
      draft: {
        sessionKey, text: '', revision: 5, updatedAt: 5000,
        attachments: [{
          id: 'att-next', name: 'next.png', mimeType: 'image/png', size: 10, ext: '.png',
          category: 'image' as const, mediaUrl: `cindy-media://blobs/${'d'.repeat(64)}.png`, addedAt: 5000,
        }],
      },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    finishClear({ applied: true, draft: null, revision: 4, clearedAt: 4000 });
    await clearing;
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('typed after send');
    expect(activeAttachments.get(sessionKey)?.map((file) => file.id)).toEqual(['att-next']);
  });

  it('keeps a newer stashed draft when the rejected clear response carries an older draft', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-older-rejected';
    let finishClear!: (value: unknown) => void;
    localMutate.mockImplementationOnce(() => new Promise(resolve => { finishClear = resolve; }));
    const clearing = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'setText', revision: 4, updatedAt: 4000,
      draft: { sessionKey, text: 'version four', attachments: [], revision: 4, updatedAt: 4000 },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    finishClear({
      applied: false, revision: 3,
      draft: { sessionKey, text: 'version three', attachments: [], revision: 3, updatedAt: 3000 },
    });
    await clearing;
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('version four');
  });

  it('replays both a post-clear text update and a later attachment update stashed during a local clear', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-text-then-attachment';
    let finishClear!: (value: unknown) => void;
    localMutate.mockImplementationOnce(() => new Promise(resolve => { finishClear = resolve; }));
    const clearing = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'setText', revision: 3, updatedAt: 3000,
      draft: { sessionKey, text: 'hello', attachments: [], revision: 3, updatedAt: 3000 },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    localPushCb?.({
      sessionKey, op: 'addAttachment', revision: 4, updatedAt: 4000,
      draft: {
        sessionKey, text: '', revision: 4, updatedAt: 4000,
        attachments: [{
          id: 'att-after-text', name: 'after.png', mimeType: 'image/png', size: 10, ext: '.png',
          category: 'image' as const, mediaUrl: `cindy-media://blobs/${'e'.repeat(64)}.png`, addedAt: 4000,
        }],
      },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    finishClear({ applied: true, draft: null, revision: 2, clearedAt: 2000 });
    await clearing;
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('hello');
    expect(activeAttachments.get(sessionKey)?.map((file) => file.id)).toEqual(['att-after-text']);
  });

  it.each([true, false])('replays text stashed before an attachment acknowledgment (push=%s)', async withPush => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-attachment-ack';
    const ownerStamp = { dataOwnerId: ownerId, ownerGeneration: 1 };
    const clear = Promise.withResolvers<unknown>();
    localMutate.mockReturnValueOnce(clear.promise);
    const clearing = bridge.pushClear(sessionKey, 'sent');
    const textDraft = { sessionKey, text: 'next draft', attachments: [], revision: 3, updatedAt: 3000 };
    localPushCb?.({
      sessionKey, op: 'setText', draft: textDraft, revision: 3, updatedAt: 3000,
    }, ownerStamp);

    const mediaUrl = `cindy-media://blobs/${'e'.repeat(64)}.png`;
    const attachment = {
      id: 'next-image', name: 'next.png', ext: '.png', size: 10,
      category: 'image' as const, mimeType: 'image/png', mediaUrl, addedAt: 4000,
    };
    const attachmentDraft = { ...textDraft, attachments: [attachment], revision: 4, updatedAt: 4000 };
    localMutate.mockResolvedValueOnce({ applied: true, revision: 4, draft: attachmentDraft, attachment });
    await bridge.syncAttachmentDiff(sessionKey, [{ ...attachment, path: mediaUrl, url: mediaUrl }]);
    await Promise.resolve();
    if (withPush) {
      localPushCb?.({
        sessionKey, op: 'addAttachment', draft: attachmentDraft, revision: 4, updatedAt: 4000,
      }, ownerStamp);
    }

    clear.resolve({ applied: true, draft: null, revision: 2, clearedAt: 2000 });
    await clearing;
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('next draft');
    expect(activeAttachments.get(sessionKey)?.map(({ id }) => id)).toEqual([attachment.id]);
    await bridge.pushText(sessionKey, plainTextToComposerDocument('new edit'));
    expect(localMutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: 'setText', baseRevision: 4 }), ownerStamp,
    );
  });

  it('replays a post-clear draft when the clear response times out after a retained host clear notification', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const bridge = createBridge();
    const sessionKey = 'sess-host-retained';
    localList.mockResolvedValueOnce({
      revision: 1, clearedBySessionKey: {},
      drafts: [{ sessionKey, text: 'hello', revision: 1, attachments: [], updatedAt: 1000 }],
    });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    let rejectClear!: (error: Error) => void;
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectClear = reject; }));
    const clearing = bridge.pushClear(sessionKey, 'sent');
    activeText.set(sessionKey, plainTextToComposerDocument('hello edited'));
    localPushCb?.({
      sessionKey, op: 'clear', draft: null, revision: 2, updatedAt: 2000, clearedAt: 2000,
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    localPushCb?.({
      sessionKey, op: 'setText', revision: 3, updatedAt: 3000,
      draft: { sessionKey, text: 'after clear', attachments: [], revision: 3, updatedAt: 3000 },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    rejectClear(new Error('timeout'));
    await clearing;
    await vi.waitFor(() => {
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('after clear');
    });
  });

  it('settles a recovery whose list was superseded by a newer external refresh', async () => {
    setDataOwnerGeneration(ownerId, 1);
    let notify!: (state: { status: string; connection: number }) => void;
    Object.assign(window.electronAPI!, { hostClientMode: true, hostConnection: {
      onStateChanged(cb: typeof notify) { notify = cb; return () => {}; },
    } });
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    notify({ status: 'connected', connection: 1 });
    const sessionKey = 'sess-stale-catch';
    const shape = {
      revision: 3, clearedBySessionKey: {},
      drafts: [{ sessionKey, text: 'recovered draft', attachments: [], revision: 3, updatedAt: 3000 }],
    };
    let rejectClear!: (error: Error) => void;
    let rejectRecoveryList!: (error: Error) => void;
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectClear = reject; }));
    localList.mockImplementationOnce(() => new Promise((_, reject) => { rejectRecoveryList = reject; }));
    const clearing = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'setText', revision: 3, updatedAt: 3000,
      draft: { sessionKey, text: 'recovered draft', attachments: [], revision: 3, updatedAt: 3000 },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    rejectClear(new Error('timeout'));
    await clearing;
    localList.mockResolvedValueOnce(shape);
    notify({ status: 'disconnected', connection: 1 });
    notify({ status: 'connected', connection: 2 });
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(3));
    localList.mockResolvedValueOnce(shape);
    rejectRecoveryList(new Error('superseded list failed'));
    await vi.waitFor(() => {
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('recovered draft');
    });
  });

  it('does not replay a candidate on recovery list failure for an overlapping batch with an unconfirmed clear', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-fail-overlap';
    let finishFirstClear!: (value: unknown) => void;
    let rejectSecondClear!: (error: Error) => void;
    localMutate.mockImplementationOnce(() => new Promise(resolve => { finishFirstClear = resolve; }));
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectSecondClear = reject; }));
    localList.mockRejectedValueOnce(new Error('list failed'));
    const firstClear = bridge.pushClear(sessionKey, 'sent');
    const secondClear = bridge.pushClear(sessionKey, 'sent');
    finishFirstClear({ applied: true, draft: null, revision: 2, clearedAt: 2000 });
    await firstClear;
    localPushCb?.({
      sessionKey, op: 'addAttachment', revision: 3, updatedAt: 3000,
      draft: {
        sessionKey, text: '', revision: 3, updatedAt: 3000,
        attachments: [{
          id: 'att-candidate', name: 'candidate.png', mimeType: 'image/png', size: 10, ext: '.png',
          category: 'image' as const, mediaUrl: `cindy-media://blobs/${'b'.repeat(64)}.png`, addedAt: 3000,
        }],
      },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    rejectSecondClear(new Error('timeout'));
    await secondClear;
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    await Promise.resolve();
    expect(activeAttachments.get(sessionKey)).toBeUndefined();
  });

  it('does not replay a pre-clear attachment using a clear revision confirmed by an earlier clear', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-historical-clear';
    localMutate.mockImplementationOnce(async () => ({ applied: true, draft: null, revision: 2, clearedAt: 2000 }));
    await bridge.pushClear(sessionKey, 'sent');
    let rejectSecondClear!: (error: Error) => void;
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectSecondClear = reject; }));
    localList.mockResolvedValueOnce({ revision: 4, drafts: [], clearedBySessionKey: { [sessionKey]: 4000 } });
    const secondClear = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'addAttachment', revision: 3, updatedAt: 3000,
      draft: {
        sessionKey, text: '', revision: 3, updatedAt: 3000,
        attachments: [{
          id: 'att-stale', name: 'stale.png', mimeType: 'image/png', size: 10, ext: '.png',
          category: 'image' as const, mediaUrl: `cindy-media://blobs/${'f'.repeat(64)}.png`, addedAt: 3000,
        }],
      },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    rejectSecondClear(new Error('timeout'));
    await secondClear;
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    expect(activeAttachments.get(sessionKey)).toBeUndefined();
  });

  it('keeps an earlier rejected clear draft via refresh when a concurrent clear finishes last by timeout', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-overlap-rejected';
    let finishFirstClear!: (value: unknown) => void;
    let rejectSecondClear!: (error: Error) => void;
    localMutate.mockImplementationOnce(() => new Promise(resolve => { finishFirstClear = resolve; }));
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectSecondClear = reject; }));
    const firstClear = bridge.pushClear(sessionKey, 'sent');
    const secondClear = bridge.pushClear(sessionKey, 'sent');
    finishFirstClear({
      applied: false, revision: 3,
      draft: { sessionKey, text: 'kept draft', attachments: [], revision: 3, updatedAt: 3000 },
    });
    await firstClear;
    expect(activeText.get(sessionKey)).toBeUndefined();
    localList.mockResolvedValueOnce({
      revision: 3, clearedBySessionKey: {},
      drafts: [{ sessionKey, text: 'kept draft', attachments: [], revision: 3, updatedAt: 3000 }],
    });
    rejectSecondClear(new Error('timeout'));
    await secondClear;
    await vi.waitFor(() => {
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('kept draft');
    });
  });

  it('does not resurrect a rejected clear draft when a concurrent clear actually cleared on timeout', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-overlap-cleared';
    let finishFirstClear!: (value: unknown) => void;
    let rejectSecondClear!: (error: Error) => void;
    localMutate.mockImplementationOnce(() => new Promise(resolve => { finishFirstClear = resolve; }));
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectSecondClear = reject; }));
    const firstClear = bridge.pushClear(sessionKey, 'sent');
    const secondClear = bridge.pushClear(sessionKey, 'sent');
    finishFirstClear({
      applied: false, revision: 3,
      draft: {
        sessionKey, text: '', revision: 3, updatedAt: 3000,
        attachments: [{
          id: 'att-shot', name: 'screenshot.png', mimeType: 'image/png', size: 10, ext: '.png',
          category: 'image' as const, mediaUrl: `cindy-media://blobs/${'a'.repeat(64)}.png`, addedAt: 3000,
        }],
      },
    });
    await firstClear;
    localList.mockResolvedValueOnce({
      revision: 4, drafts: [], clearedBySessionKey: { [sessionKey]: 4000 },
    });
    rejectSecondClear(new Error('timeout'));
    await secondClear;
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    expect(activeAttachments.get(sessionKey)).toBeUndefined();
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('');
  });

  it('keeps an imported draft listed alongside an older clear tombstone during a pending clear', async () => {
    setDataOwnerGeneration(ownerId, 1);
    let notify!: (state: { status: string; connection: number }) => void;
    Object.assign(window.electronAPI!, { hostClientMode: true, hostConnection: {
      onStateChanged(cb: typeof notify) { notify = cb; return () => {}; },
    } });
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    notify({ status: 'connected', connection: 1 });
    const sessionKey = 'sess-imported';
    const listedShape = {
      revision: 8,
      clearedBySessionKey: { [sessionKey]: 2000 },
      drafts: [
        { sessionKey, text: 'imported draft', attachments: [], revision: 4, updatedAt: 4000 },
        { sessionKey: 'sess-other', text: 'b draft', attachments: [], revision: 8, updatedAt: 8000 },
      ],
    };
    let rejectClear!: (error: Error) => void;
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectClear = reject; }));
    const clearing = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'setText', revision: 4, updatedAt: 4000,
      draft: { sessionKey, text: 'imported draft', attachments: [], revision: 4, updatedAt: 4000 },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    localList.mockResolvedValueOnce(listedShape);
    notify({ status: 'disconnected', connection: 1 });
    notify({ status: 'connected', connection: 2 });
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    localList.mockResolvedValueOnce(listedShape);
    rejectClear(new Error('timeout'));
    await clearing;
    await vi.waitFor(() => {
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('imported draft');
    });
  });

  it('blocks a late pre-clear attachment after a timeout refresh confirms the clear tombstone', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-late-attachment';
    const attachment = (id: string, mediaByte: string) => ({
      id, name: `${id}.png`, mimeType: 'image/png', size: 10, ext: '.png',
      category: 'image' as const, mediaUrl: `cindy-media://blobs/${mediaByte.repeat(64)}.png`, addedAt: 1000,
    });
    let rejectClear!: (error: Error) => void;
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectClear = reject; }));
    localList.mockResolvedValueOnce({ revision: 4, drafts: [], clearedBySessionKey: { [sessionKey]: 4000 } });
    const clearing = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'addAttachment', revision: 1, updatedAt: 1000,
      draft: { sessionKey, text: '', revision: 1, updatedAt: 1000, attachments: [attachment('att-sent', 'a')] },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    rejectClear(new Error('timeout'));
    await clearing;
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    localPushCb?.({
      sessionKey, op: 'addAttachment', revision: 3, updatedAt: 3000,
      draft: { sessionKey, text: '', revision: 3, updatedAt: 3000, attachments: [attachment('att-late', 'b')] },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(activeAttachments.get(sessionKey)).toBeUndefined();
  });

  it('keeps the latest stashed text record when the local clear stash exceeds its cap', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-cap';
    let finishClear!: (value: unknown) => void;
    localMutate.mockImplementationOnce(() => new Promise(resolve => { finishClear = resolve; }));
    const clearing = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'setText', revision: 10, updatedAt: 10000,
      draft: { sessionKey, text: 'keep me', attachments: [], revision: 10, updatedAt: 10000 },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    for (let revision = 11; revision <= 43; revision += 1) {
      localPushCb?.({
        sessionKey, op: 'addAttachment', revision, updatedAt: revision * 1000,
        draft: {
          sessionKey, text: '', revision, updatedAt: revision * 1000,
          attachments: [{
            id: `att-${revision}`, name: `att-${revision}.png`, mimeType: 'image/png', size: 10, ext: '.png',
            category: 'image' as const, mediaUrl: `cindy-media://blobs/${'c'.repeat(64)}.png`, addedAt: revision * 1000,
          }],
        },
      }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    }
    finishClear({ applied: true, draft: null, revision: 9, clearedAt: 9000 });
    await clearing;
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('keep me');
    expect(activeAttachments.get(sessionKey)?.map((file) => file.id)).toEqual(['att-43']);
  });

  it('keeps a confirmed draft from a newer clear when an older recovery list fails during it', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-recovery-swap2';
    let rejectFirstClear!: (error: Error) => void;
    let finishSecondClear!: (value: unknown) => void;
    let rejectRecoveryList!: (error: Error) => void;
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirstClear = reject; }));
    localList.mockImplementationOnce(() => new Promise((_, reject) => { rejectRecoveryList = reject; }));
    const firstClear = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'addAttachment', revision: 3, updatedAt: 3000,
      draft: {
        sessionKey, text: '', revision: 3, updatedAt: 3000,
        attachments: [{
          id: 'att-old', name: 'old.png', mimeType: 'image/png', size: 10, ext: '.png',
          category: 'image' as const, mediaUrl: `cindy-media://blobs/${'a'.repeat(64)}.png`, addedAt: 3000,
        }],
      },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    rejectFirstClear(new Error('timeout'));
    await firstClear;
    localMutate.mockImplementationOnce(() => new Promise(resolve => { finishSecondClear = resolve; }));
    const secondClear = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'setText', revision: 5, updatedAt: 5000,
      draft: { sessionKey, text: 'new draft', attachments: [], revision: 5, updatedAt: 5000 },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    rejectRecoveryList(new Error('list failed'));
    await Promise.resolve();
    await Promise.resolve();
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('');
    finishSecondClear({ applied: true, draft: null, revision: 4, clearedAt: 4000 });
    await secondClear;
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('new draft');
    expect(activeAttachments.get(sessionKey) ?? []).toEqual([]);
  });

  it('stops an old recovery loop after an account reset instead of issuing another list read', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const firstSession = 'sess-old-owner';
    let rejectFirstClear!: (error: Error) => void;
    let finishOldList!: (value: unknown) => void;
    let rejectSecondClear!: (error: Error) => void;
    let finishNewList!: (value: unknown) => void;
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirstClear = reject; }));
    localList.mockImplementationOnce(() => new Promise(resolve => { finishOldList = resolve; }));
    const firstClear = bridge.pushClear(firstSession, 'sent');
    localPushCb?.({
      sessionKey: firstSession, op: 'addAttachment', revision: 1, updatedAt: 1000,
      draft: {
        sessionKey: firstSession, text: '', revision: 1, updatedAt: 1000,
        attachments: [{
          id: 'att-old-owner', name: 'old.png', mimeType: 'image/png', size: 10, ext: '.png',
          category: 'image' as const, mediaUrl: `cindy-media://blobs/${'a'.repeat(64)}.png`, addedAt: 1000,
        }],
      },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    rejectFirstClear(new Error('timeout'));
    await firstClear;
    bridge.resetOwnerState();
    ownerId = 'user-2';
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    const secondSession = 'sess-new-owner';
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectSecondClear = reject; }));
    localList.mockImplementationOnce(() => new Promise(resolve => { finishNewList = resolve; }));
    const secondClear = bridge.pushClear(secondSession, 'sent');
    rejectSecondClear(new Error('timeout'));
    await secondClear;
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(4));
    finishOldList({ revision: 9, drafts: [], clearedBySessionKey: {} });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(localList).toHaveBeenCalledTimes(4);
    finishNewList({
      revision: 9, clearedBySessionKey: {},
      drafts: [{ sessionKey: secondSession, text: 'b draft', attachments: [], revision: 9, updatedAt: 9000 }],
    });
    await vi.waitFor(() => {
      expect(composerDocumentToPlainText(activeText.get(secondSession) ?? null)).toBe('b draft');
    });
    expect(localList).toHaveBeenCalledTimes(4);
  });

  it('does not replay a screenshot confirmed only by the previous clear notification after takeover', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-carryover';
    let rejectFirstClear!: (error: Error) => void;
    let rejectSecondClear!: (error: Error) => void;
    let rejectFirstList!: (error: Error) => void;
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirstClear = reject; }));
    localList.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirstList = reject; }));
    const firstClear = bridge.pushClear(sessionKey, 'sent');
    rejectFirstClear(new Error('timeout'));
    await firstClear;
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectSecondClear = reject; }));
    const secondClear = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'clear', draft: null, revision: 2, updatedAt: 2000, clearedAt: 2000,
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    localPushCb?.({
      sessionKey, op: 'addAttachment', revision: 3, updatedAt: 3000,
      draft: {
        sessionKey, text: '', revision: 3, updatedAt: 3000,
        attachments: [{
          id: 'att-shot', name: 'screenshot.png', mimeType: 'image/png', size: 10, ext: '.png',
          category: 'image' as const, mediaUrl: `cindy-media://blobs/${'a'.repeat(64)}.png`, addedAt: 3000,
        }],
      },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    localList.mockRejectedValueOnce(new Error('list failed'));
    rejectSecondClear(new Error('timeout'));
    await secondClear;
    rejectFirstList(new Error('first list failed'));
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(3));
    await Promise.resolve();
    await Promise.resolve();
    expect(activeAttachments.get(sessionKey)).toBeUndefined();
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('');
  });

  it('keeps stashing during the recovery refresh after a timed-out clear so a late pre-clear attachment cannot land', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-recovery-late';
    const attachment = (id: string, mediaByte: string) => ({
      id, name: `${id}.png`, mimeType: 'image/png', size: 10, ext: '.png',
      category: 'image' as const, mediaUrl: `cindy-media://blobs/${mediaByte.repeat(64)}.png`, addedAt: 1000,
    });
    let rejectClear!: (error: Error) => void;
    let finishList!: (value: unknown) => void;
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectClear = reject; }));
    localList.mockImplementationOnce(() => new Promise(resolve => { finishList = resolve; }));
    const clearing = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'addAttachment', revision: 1, updatedAt: 1000,
      draft: { sessionKey, text: '', revision: 1, updatedAt: 1000, attachments: [attachment('att-sent', 'a')] },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    rejectClear(new Error('timeout'));
    await clearing;
    localPushCb?.({
      sessionKey, op: 'addAttachment', revision: 2, updatedAt: 2000,
      draft: { sessionKey, text: '', revision: 2, updatedAt: 2000, attachments: [attachment('att-late', 'b')] },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(activeAttachments.get(sessionKey)).toBeUndefined();
    finishList({ revision: 3, drafts: [], clearedBySessionKey: { [sessionKey]: 3000 } });
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    await Promise.resolve();
    expect(activeAttachments.get(sessionKey)).toBeUndefined();
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('');
  });

  it('does not replay an earlier rejected draft when a later overlapping clear actually cleared and timed out', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-overlap-late-reject';
    let finishFirstClear!: (value: unknown) => void;
    let rejectSecondClear!: (error: Error) => void;
    localMutate.mockImplementationOnce(() => new Promise(resolve => { finishFirstClear = resolve; }));
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectSecondClear = reject; }));
    localList.mockResolvedValueOnce({
      revision: 4, drafts: [], clearedBySessionKey: { [sessionKey]: 4000 },
    });
    const firstClear = bridge.pushClear(sessionKey, 'sent');
    const secondClear = bridge.pushClear(sessionKey, 'sent');
    rejectSecondClear(new Error('timeout'));
    await secondClear;
    finishFirstClear({
      applied: false, revision: 3,
      draft: {
        sessionKey, text: '', revision: 3, updatedAt: 3000,
        attachments: [{
          id: 'att-shot', name: 'screenshot.png', mimeType: 'image/png', size: 10, ext: '.png',
          category: 'image' as const, mediaUrl: `cindy-media://blobs/${'a'.repeat(64)}.png`, addedAt: 3000,
        }],
      },
    });
    await firstClear;
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    await Promise.resolve();
    expect(activeAttachments.get(sessionKey)).toBeUndefined();
  });

  it('does not replay a stashed attachment when an overlapping clear actually cleared after an earlier applied clear', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-overlap-applied-then-cleared';
    let finishFirstClear!: (value: unknown) => void;
    let rejectSecondClear!: (error: Error) => void;
    localMutate.mockImplementationOnce(() => new Promise(resolve => { finishFirstClear = resolve; }));
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectSecondClear = reject; }));
    const firstClear = bridge.pushClear(sessionKey, 'sent');
    const secondClear = bridge.pushClear(sessionKey, 'sent');
    finishFirstClear({ applied: true, draft: null, revision: 2, clearedAt: 2000 });
    await firstClear;
    localPushCb?.({
      sessionKey, op: 'addAttachment', revision: 3, updatedAt: 3000,
      draft: {
        sessionKey, text: '', revision: 3, updatedAt: 3000,
        attachments: [{
          id: 'att-candidate', name: 'candidate.png', mimeType: 'image/png', size: 10, ext: '.png',
          category: 'image' as const, mediaUrl: `cindy-media://blobs/${'b'.repeat(64)}.png`, addedAt: 3000,
        }],
      },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    localList.mockResolvedValueOnce({
      revision: 4, drafts: [], clearedBySessionKey: { [sessionKey]: 4000 },
    });
    rejectSecondClear(new Error('timeout'));
    await secondClear;
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    await Promise.resolve();
    expect(activeAttachments.get(sessionKey)).toBeUndefined();
  });

  it('keeps a confirmed draft from a newer clear when an older recovery refresh fails afterwards', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-recovery-swap';
    let rejectFirstClear!: (error: Error) => void;
    let finishSecondClear!: (value: unknown) => void;
    let rejectRecoveryList!: (error: Error) => void;
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirstClear = reject; }));
    localList.mockImplementationOnce(() => new Promise((_, reject) => { rejectRecoveryList = reject; }));
    const firstClear = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'addAttachment', revision: 3, updatedAt: 3000,
      draft: {
        sessionKey, text: '', revision: 3, updatedAt: 3000,
        attachments: [{
          id: 'att-old', name: 'old.png', mimeType: 'image/png', size: 10, ext: '.png',
          category: 'image' as const, mediaUrl: `cindy-media://blobs/${'a'.repeat(64)}.png`, addedAt: 3000,
        }],
      },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    rejectFirstClear(new Error('timeout'));
    await firstClear;
    localMutate.mockImplementationOnce(() => new Promise(resolve => { finishSecondClear = resolve; }));
    const secondClear = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'setText', revision: 5, updatedAt: 5000,
      draft: { sessionKey, text: 'new draft', attachments: [], revision: 5, updatedAt: 5000 },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    finishSecondClear({ applied: true, draft: null, revision: 4, clearedAt: 4000 });
    await secondClear;
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('new draft');
    rejectRecoveryList(new Error('list failed'));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('new draft');
    expect(activeAttachments.get(sessionKey) ?? []).toEqual([]);
  });

  it('settles two sessions recovering through one shared list run', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionA = 'sess-rec-a';
    const sessionB = 'sess-rec-b';
    let rejectClearA!: (error: Error) => void;
    let rejectClearB!: (error: Error) => void;
    let finishList!: (value: unknown) => void;
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectClearA = reject; }));
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectClearB = reject; }));
    localList.mockImplementationOnce(() => new Promise(resolve => { finishList = resolve; }));
    const shape = {
      revision: 6, clearedBySessionKey: {},
      drafts: [
        { sessionKey: sessionA, text: 'a draft', attachments: [], revision: 5, updatedAt: 5000 },
        { sessionKey: sessionB, text: 'b draft', attachments: [], revision: 6, updatedAt: 6000 },
      ],
    };
    const clearA = bridge.pushClear(sessionA, 'sent');
    const clearB = bridge.pushClear(sessionB, 'sent');
    rejectClearA(new Error('timeout'));
    await clearA;
    rejectClearB(new Error('timeout'));
    await clearB;
    localList.mockResolvedValueOnce(shape);
    finishList(shape);
    await vi.waitFor(() => {
      expect(composerDocumentToPlainText(activeText.get(sessionA) ?? null)).toBe('a draft');
      expect(composerDocumentToPlainText(activeText.get(sessionB) ?? null)).toBe('b draft');
    });
  });

  it('replays a stashed draft after a failed recovery list when the clear notification already confirmed the clear', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const sessionKey = 'sess-notify-failed-list';
    let rejectClear!: (error: Error) => void;
    localMutate.mockImplementationOnce(() => new Promise((_, reject) => { rejectClear = reject; }));
    localList.mockRejectedValueOnce(new Error('list failed'));
    const clearing = bridge.pushClear(sessionKey, 'sent');
    localPushCb?.({
      sessionKey, op: 'clear', draft: null, revision: 2, updatedAt: 2000, clearedAt: 2000,
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    localPushCb?.({
      sessionKey, op: 'setText', revision: 3, updatedAt: 3000,
      draft: { sessionKey, text: 'after clear', attachments: [], revision: 3, updatedAt: 3000 },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    rejectClear(new Error('timeout'));
    await clearing;
    await vi.waitFor(() => {
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('after clear');
    });
  });

  it.each(['startup', 'reconnect'])('hydrates missed text when an attachment push beats the %s list', async (phase) => {
    setDataOwnerGeneration(ownerId, 1);
    let notify!: (state: { status: string; connection: number }) => void;
    Object.assign(window.electronAPI!, { hostClientMode: true, hostConnection: {
      onStateChanged(cb: typeof notify) { notify = cb; return () => {}; },
    } });
    const sessionKey = 'sess-missed-text';
    const revision = phase === 'startup' ? 2 : 3;
    const draft = {
      sessionKey, revision, updatedAt: 3000, text: 'words typed on phone',
      attachments: [{
        id: 'shot', name: 'shot.png', mimeType: 'image/png', size: 10, ext: '.png',
        category: 'image' as const, mediaUrl: `cindy-media://blobs/${'a'.repeat(64)}.png`, addedAt: 3000,
      }],
    };
    if (phase === 'reconnect') {
      localList.mockResolvedValueOnce({
        revision: 1, clearedBySessionKey: {},
        drafts: [{ sessionKey, text: 'old words', attachments: [], revision: 1, updatedAt: 1000 }],
      });
    }
    let finishList!: () => void;
    localList.mockImplementationOnce(() => new Promise((resolve) => {
      finishList = () => resolve({ revision, drafts: [draft], clearedBySessionKey: {} });
    }));
    try {
      setComposerDraftOwner(ownerId);
      if (phase === 'reconnect') {
        await waitForComposerDraftHydration();
        notify({ status: 'connected', connection: 1 });
        notify({ status: 'disconnected', connection: 1 });
        notify({ status: 'connected', connection: 2 });
      }
      await vi.waitFor(() => expect(finishList).toBeDefined());
      localPushCb?.({ sessionKey, revision, op: 'addAttachment', updatedAt: 3000, draft },
        { dataOwnerId: ownerId, ownerGeneration: 1 });
      expect(getDraft(sessionKey)?.attachments.map((att) => att.id)).toEqual(['shot']);
      finishList();
      await vi.waitFor(() => expect(composerDocumentToPlainText(getDraft(sessionKey)?.text ?? null)).toBe(draft.text));
      expect(getDraft(sessionKey)?.attachments.map((att) => att.id)).toEqual(['shot']);
    } finally {
      resetComposerDraftSyncForTest();
    }
  });

  it('does not resurrect a locally removed attachment when refresh sees the same revision after an attachment push', async () => {
    setDataOwnerGeneration(ownerId, 1);
    let notify!: (state: { status: string; connection: number }) => void;
    Object.assign(window.electronAPI!, {
      hostClientMode: true,
      hostConnection: {
        onStateChanged(cb: typeof notify) { notify = cb; return () => {}; },
      },
    });
    const sessionKey = 'sess-remove-att-refresh';
    const mediaUrl = `cindy-media://blobs/${'d'.repeat(64)}.png`;
    const hostAtt = {
      id: 'att-removed', name: 'shot.png', mimeType: 'image/png', size: 10, ext: '.png',
      category: 'image' as const, mediaUrl, addedAt: 2000,
    };
    localList.mockResolvedValueOnce({
      revision: 1, clearedBySessionKey: {},
      drafts: [{ sessionKey, text: 'hello', attachments: [], revision: 1, updatedAt: 1000 }],
    });
    let finishRemove!: (value: unknown) => void;
    localMutate.mockImplementationOnce(() => new Promise((resolve) => { finishRemove = resolve; }));
    try {
      setComposerDraftOwner(ownerId);
      await waitForComposerDraftHydration();
      notify({ status: 'connected', connection: 1 });

      localPushCb?.({
        sessionKey, op: 'addAttachment', revision: 2, updatedAt: 2000,
        draft: { sessionKey, text: 'hello', attachments: [hostAtt], revision: 2, updatedAt: 2000 },
      }, { dataOwnerId: ownerId, ownerGeneration: 1 });
      expect(getDraft(sessionKey)?.attachments.map((att) => att.id)).toEqual(['att-removed']);

      saveDraft(sessionKey, { text: plainTextToComposerDocument('hello'), attachments: [] });
      expect(getDraft(sessionKey)?.attachments).toEqual([]);
      await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(1));

      localList.mockResolvedValueOnce({
        revision: 2, clearedBySessionKey: {},
        drafts: [{ sessionKey, text: 'hello', attachments: [hostAtt], revision: 2, updatedAt: 2000 }],
      });
      notify({ status: 'disconnected', connection: 1 });
      notify({ status: 'connected', connection: 2 });
      await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
      await Promise.resolve();
      await Promise.resolve();

      expect(getDraft(sessionKey)?.attachments).toEqual([]);
      finishRemove({ applied: true, draft: { sessionKey, text: 'hello', attachments: [], revision: 3, updatedAt: 3000 }, revision: 3 });
      await Promise.resolve();
    } finally {
      resetComposerDraftSyncForTest();
    }
  });

  it('keeps a new edit after an already seen Host clear when reconnect reports a newer global revision', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const bridge = createBridge();
    let notify!: (state: { status: string; connection: number }) => void;
    Object.assign(window.electronAPI!, { hostClientMode: true, hostConnection: {
      onStateChanged(cb: typeof notify) { notify = cb; return () => {}; },
    } });
    localList.mockResolvedValueOnce({ revision: 2, clearedBySessionKey: {}, drafts: [
      { sessionKey: 'kept', text: 'hello', revision: 2, attachments: [], updatedAt: Date.now() },
    ] }).mockResolvedValue({ revision: 9, drafts: [], clearedBySessionKey: { kept: 3000 } });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    notify({ status: 'connected', connection: 1 });
    pendingLocalTimerKeys.add('kept');
    localPushCb?.({
      sessionKey: 'kept', op: 'clear', draft: null, revision: 7, updatedAt: 3000, clearedAt: 3000,
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    const typed = plainTextToComposerDocument('typed after clear');
    activeText.set('kept', typed);
    bridge.stageLocalTextEdit('kept', typed);
    notify({ status: 'disconnected', connection: 1 });
    notify({ status: 'connected', connection: 2 });
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(activeText.get('kept')).toEqual(typed);
    pendingLocalTimerKeys.delete('kept');
    await bridge.pushText('kept', typed);
    expect(localMutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ op: 'setText', text: 'typed after clear', baseRevision: 7 }),
      { dataOwnerId: ownerId, ownerGeneration: 1 },
    );
  });

  function connectableHostBridge(overrides?: Partial<DraftSyncAdapter>) {
    const bridge = createBridge(overrides);
    let notify!: (state: { status: string; connection: number }) => void;
    Object.assign(window.electronAPI!, { hostClientMode: true, hostConnection: {
      onStateChanged(cb: typeof notify) { notify = cb; return () => {}; },
    } });
    return { bridge, onConnection: (status: string, connection: number) => notify({ status, connection }), reconnect: async (connection: number) => {
      const calls = localList.mock.calls.length;
      notify({ status: 'disconnected', connection: connection - 1 });
      notify({ status: 'connected', connection });
      await vi.waitFor(() => expect(localList.mock.calls.length).toBe(calls + 1));
      await new Promise(resolve => setTimeout(resolve, 0));
    }, connect: () => notify({ status: 'connected', connection: 1 }) };
  }

  it.each(['owner', 'connection'] as const)('refreshes once when the %s becomes ready last after reconnecting during an account boundary', async lastReady => {
    setDataOwnerGeneration(ownerId, 1);
    const { bridge, connect, reconnect, onConnection } = connectableHostBridge();
    const record = (revision: number, text: string) => ({ sessionKey: 'task', revision, text, attachments: [], updatedAt: revision });
    const stale = Promise.withResolvers<unknown>();
    localList.mockResolvedValueOnce({ revision: 1, drafts: [record(1, 'before boundary')] });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    connect();
    localList.mockReturnValueOnce(stale.promise);
    await reconnect(2);

    setDataOwnerGeneration(null, 2);
    onConnection('disconnected', 2);
    onConnection('connected', 3);
    expect(localList).toHaveBeenCalledTimes(2);
    localList.mockResolvedValueOnce({ revision: 3, drafts: [], clearedBySessionKey: { task: 3 } });
    if (lastReady === 'connection') onConnection('disconnected', 3);
    setDataOwnerGeneration(ownerId, 1);
    if (lastReady === 'connection') {
      expect(localList).toHaveBeenCalledTimes(2);
      onConnection('connected', 4);
    }
    onConnection('connected', lastReady === 'connection' ? 4 : 3);
    setDataOwnerGeneration(ownerId, 1);
    expect(localList).toHaveBeenCalledTimes(3);
    await localList.mock.results[2]?.value;
    expect(activeText.get('task')).toBeNull();

    stale.resolve({ revision: 9, drafts: [record(9, 'stale before boundary')] });
    await stale.promise;
    expect(activeText.get('task')).toBeNull();
    await bridge.pushText('task', plainTextToComposerDocument('after boundary'));
    expect(localMutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ op: 'setText', text: 'after boundary', baseRevision: 3 }),
      { dataOwnerId: ownerId, ownerGeneration: 1 },
    );
  });

  it.each([
    { generation: 1, baseRevision: 3, cleanText: null },
    { generation: 2, baseRevision: 1, cleanText: 'confirmed' },
  ])('reconciles a delayed reconnect list only within its owner generation ($generation)', async ({ generation, baseRevision, cleanText }) => {
    setDataOwnerGeneration(ownerId, 1);
    const edits = plainTextToComposerDocument('editor-only input');
    let editorHasNewInput = false;
    const flushEditor = vi.fn((localKey: string) => {
      if (!editorHasNewInput || localKey !== 'editing') return;
      activeText.set(localKey, edits);
      pendingLocalTimerKeys.add(localKey);
    });
    const { bridge, connect, reconnect } = connectableHostBridge({ flushEditor });
    const record = (sessionKey: string, revision: number, text: string) => ({ sessionKey, revision, text, attachments: [], updatedAt: revision });
    localList.mockResolvedValueOnce({ revision: 2, drafts: [record('editing', 1, 'confirmed'), record('clean', 2, 'confirmed')] });
    const reply = Promise.withResolvers<unknown>();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    connect();
    flushEditor.mockClear();
    const priorApplications = appliedCalls.length;
    localList.mockReturnValueOnce(reply.promise);
    await reconnect(2);
    editorHasNewInput = true;
    setDataOwnerGeneration(ownerId, generation);
    reply.resolve({ revision: 4, drafts: [record('editing', 3, 'from host')], clearedBySessionKey: { clean: 4 } });
    await reply.promise;

    const text = (key: string) => activeText.get(key) ? composerDocumentToPlainText(activeText.get(key) ?? null) : null;
    if (generation === 1) {
      expect(flushEditor).toHaveBeenCalledWith('editing');
      expect(text('editing')).toBe('editor-only input');
    } else {
      expect(flushEditor).not.toHaveBeenCalled();
      expect(appliedCalls).toHaveLength(priorApplications);
      expect(text('editing')).toBe('confirmed');
    }
    expect(text('clean')).toBe(cleanText);
    expect(localMutate).not.toHaveBeenCalled();
    await bridge.pushText('editing', edits);
    expect(localMutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ op: 'setText', text: 'editor-only input', baseRevision }),
      { dataOwnerId: ownerId, ownerGeneration: generation },
    );
  });

  it('keeps a newer consumed Host clear when an older local clear reply arrives late', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const { bridge, connect, reconnect } = connectableHostBridge();
    localList.mockResolvedValueOnce({ revision: 2, clearedBySessionKey: {}, drafts: [
      { sessionKey: 'kept', text: 'hello', revision: 2, attachments: [], updatedAt: Date.now() },
    ] }).mockResolvedValue({ revision: 9, drafts: [], clearedBySessionKey: { kept: 4000 } });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    connect();
    const clearReply = Promise.withResolvers<unknown>();
    localMutate.mockReturnValueOnce(clearReply.promise);
    const pendingClear = bridge.pushClear('kept');
    localPushCb?.({
      sessionKey: 'kept', op: 'clear', draft: null, revision: 7, updatedAt: 4000, clearedAt: 4000,
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    pendingLocalTimerKeys.add('kept');
    const typed = plainTextToComposerDocument('typed after newer clear');
    activeText.set('kept', typed);
    bridge.stageLocalTextEdit('kept', typed);
    clearReply.resolve({ applied: true, draft: null, revision: 6, clearedAt: 3000 });
    await pendingClear;
    await reconnect(2);
    pendingLocalTimerKeys.delete('kept');
    await bridge.pushText('kept', typed);
    expect(localMutate).toHaveBeenCalledTimes(2);
    expect(localMutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: 'setText', text: 'typed after newer clear', baseRevision: 7 }),
      { dataOwnerId: ownerId, ownerGeneration: 1 },
    );
  });

  it('applies a reconnect clear stamped earlier than a consumed clear once a newer draft was rebuilt', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const { bridge, connect, reconnect } = connectableHostBridge();
    localList.mockResolvedValueOnce({ revision: 1, clearedBySessionKey: {}, drafts: [
      { sessionKey: 'kept', text: 'old', revision: 1, attachments: [], updatedAt: 1000 },
    ] }).mockResolvedValue({ revision: 4, drafts: [], clearedBySessionKey: { kept: 1_700_000_002_000 } });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    connect();
    localPushCb?.({
      sessionKey: 'kept', op: 'clear', draft: null, revision: 2, updatedAt: 1_700_000_060_000, clearedAt: 1_700_000_060_000,
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(activeText.get('kept')).toBeNull();
    localPushCb?.({
      sessionKey: 'kept', op: 'setText', revision: 3, updatedAt: 1_700_000_001_000,
      draft: { sessionKey: 'kept', text: 'rebuilt', revision: 3, attachments: [], updatedAt: 1_700_000_001_000 },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(composerDocumentToPlainText(activeText.get('kept') ?? null)).toBe('rebuilt');
    await reconnect(2);
    expect(activeText.get('kept')).toBeNull();
    const typed = plainTextToComposerDocument('after rollback');
    activeText.set('kept', typed);
    bridge.stageLocalTextEdit('kept', typed);
    await bridge.pushText('kept', typed);
    expect(localMutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ op: 'setText', text: 'after rollback', baseRevision: 4 }),
      { dataOwnerId: ownerId, ownerGeneration: 1 },
    );
  });

  it('treats a persisted manual clear of an empty draft as consumed even when not applied', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const { bridge, connect, reconnect } = connectableHostBridge();
    localList.mockResolvedValueOnce({ revision: 5, clearedBySessionKey: {}, drafts: [] })
      .mockResolvedValue({ revision: 6, drafts: [], clearedBySessionKey: { empty: 3000 } });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    connect();
    localMutate.mockResolvedValueOnce({ applied: false, draft: null, revision: 6, clearedAt: 3000 });
    await bridge.pushClear('empty');
    pendingLocalTimerKeys.add('empty');
    const typed = plainTextToComposerDocument('typed after empty clear');
    activeText.set('empty', typed);
    bridge.stageLocalTextEdit('empty', typed);
    await reconnect(2);
    pendingLocalTimerKeys.delete('empty');
    await bridge.pushText('empty', typed);
    expect(localMutate).toHaveBeenCalledTimes(2);
    expect(localMutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: 'setText', text: 'typed after empty clear', baseRevision: 6 }),
      { dataOwnerId: ownerId, ownerGeneration: 1 },
    );
  });

  it.each(['addAttachment', 'removeAttachment', 'clear'] as const)('ignores a %s reply after the desktop generation changes', async op => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: false });
    const key = 'task';
    const mediaUrl = 'cindy-media://blobs/' + 'c'.repeat(64) + '.png';
    const attachment = { id: 'image', name: 'image.png', category: 'image' as const, mimeType: 'image/png', ext: '.png', size: 10, mediaUrl, addedAt: 1000 };
    const file = { ...attachment, path: '', url: mediaUrl };
    localList.mockResolvedValueOnce({ revision: 5, clearedBySessionKey: {}, drafts: [
      { sessionKey: key, revision: 5, text: 'current', attachments: op === 'removeAttachment' ? [attachment] : [], updatedAt: 1000 },
    ] });
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const pending = Promise.withResolvers<unknown>();
    localMutate.mockReturnValueOnce(pending.promise);
    const operation = op === 'clear' ? bridge.pushClear(key) : bridge.syncAttachmentDiff(key, op === 'addAttachment' ? [file] : []);
    expect(localMutate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op }), { dataOwnerId: ownerId, ownerGeneration: 1 });
    const before = appliedCalls.length;
    setDataOwnerGeneration(ownerId, 2);
    pending.resolve({ applied: true, revision: 99, draft: op === 'clear' ? null : {
      sessionKey: key, revision: 99, text: 'stale', attachments: [attachment], updatedAt: 2000,
    } });
    await operation;
    await pending.promise;
    await new Promise<void>(resolve => queueMicrotask(resolve));
    expect(appliedCalls).toHaveLength(before);
    await bridge.pushText(key, plainTextToComposerDocument('next generation'));
    expect(localMutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: 'setText', ...(op === 'clear' ? {} : { baseRevision: 5 }) }),
      { dataOwnerId: ownerId, ownerGeneration: 2 },
    );
    expect(localMutate.mock.lastCall?.[0]?.baseRevision).not.toBe(99);
  });

  it.each([false, true])('waits for the draft owner to match before writing (Host client: %s)', async hostClientMode => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode });
    const bridge = createBridge();
    setDataOwnerGeneration('user-2', 2);
    await bridge.pushText('shared-key', plainTextToComposerDocument('previous draft'));
    expect(localMutate).not.toHaveBeenCalled();

    ownerId = 'user-2';
    bridge.resetOwnerState();
    await bridge.pushText('shared-key', plainTextToComposerDocument('current draft'));
    expect(localMutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ op: 'setText', text: 'current draft' }),
      { dataOwnerId: 'user-2', ownerGeneration: 2 },
    );
  });

  it.each([false, true])('drops queued text once the same account moves to a new generation (Host client: %s)', async hostClientMode => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode });
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    let finishWrite!: (result: unknown) => void;
    localMutate.mockImplementationOnce(() => new Promise(resolve => { finishWrite = resolve; }));
    const pendingWrite = bridge.pushText('queued', plainTextToComposerDocument('first generation'));
    await bridge.pushText('queued', plainTextToComposerDocument('queued in first generation'));
    setDataOwnerGeneration(ownerId, 2);
    finishWrite({ applied: true, draft: null, revision: 2 });
    await pendingWrite;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(localMutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ op: 'setText', text: 'first generation' }),
      { dataOwnerId: ownerId, ownerGeneration: 1 },
    );
  });

  it.each([
    { op: 'setText', gestureAt: 3001, resend: true },
    { op: 'clear', gestureAt: 3001, resend: true },
    { op: 'setText', gestureAt: 3000, resend: false },
    { op: 'setText', gestureAt: 2999, resend: false },
  ])('drains only local edits newer than a delayed empty $op at 3000 (edit at $gestureAt)', async ({ op, gestureAt, resend }) => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const first = Promise.withResolvers<unknown>();
    localMutate.mockReturnValueOnce(first.promise);
    const writing = bridge.pushText('kept', plainTextToComposerDocument('first'));
    const queued = plainTextToComposerDocument('next');
    activeText.set('kept', queued);
    bridge.stageLocalTextEdit('kept', queued);
    await bridge.pushText('kept', queued, { gestureAt, minUpdatedAt: 4000 });
    localPushCb?.({
      sessionKey: 'kept', op, draft: null, revision: 7, updatedAt: 3000, clearedAt: 3000,
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    first.resolve({ applied: true, revision: 6, draft: null });
    await writing;
    expect(localMutate).toHaveBeenCalledTimes(resend ? 2 : 1);
    if (resend) {
      expect(localMutate).toHaveBeenLastCalledWith(
        expect.objectContaining({ op: 'setText', text: 'next', updatedAt: gestureAt, baseRevision: 7 }),
        { dataOwnerId: ownerId, ownerGeneration: 1 },
      );
    }
  });

  it.each([
    { hostClientMode: true, mode: 'same-clear' as const },
    { hostClientMode: true, mode: 'later-clear' as const },
    { hostClientMode: false, mode: 'same-clear' as const },
    { hostClientMode: false, mode: 'later-clear' as const },
  ])(
    'recovers edits staged after a clear push before its reply on restart (hostClientMode=$hostClientMode, $mode)',
    async ({ hostClientMode, mode }) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode });
      const sessionKey = `restart-clear-successor-${String(hostClientMode)}-${mode}`;
      const bridge = createBridge({ isKnownLocalSession: () => true });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      const clear = Promise.withResolvers<unknown>();
      localMutate.mockReturnValueOnce(clear.promise);
      const clearing = bridge.pushClear(sessionKey, 'sent');
      const clearedAt = Date.now() + 1000;
      localPushCb?.({
        sessionKey, op: 'clear', revision: 2, draft: null, clearedAt, updatedAt: clearedAt,
      }, { dataOwnerId: ownerId, ownerGeneration: 1 });
      const next = plainTextToComposerDocument('typed after push');
      activeText.set(sessionKey, next);
      bridge.stageLocalTextEdit(sessionKey, next);
      await bridge.pushText(sessionKey, next);
      expect(localMutate).toHaveBeenCalledOnce();
      expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{
        sessionId: sessionKey, text: next, localClearBaseline: { revision: 2, clearedAt },
      }]);
      bridge.resetForTest();
      clear.resolve({ applied: true, revision: 2, draft: null, clearedAt });
      await clearing;
      activeText.clear();
      localList.mockResolvedValueOnce({
        drafts: [], revision: 3,
        clearedBySessionKey: { [sessionKey]: mode === 'same-clear' ? clearedAt : clearedAt + 1 },
      });
      const restarted = createBridge({ isKnownLocalSession: () => true });
      await restarted.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey) ?? null).toEqual(mode === 'same-clear' ? next : null);
      expect(localMutate).toHaveBeenCalledOnce();
      if (mode === 'later-clear') {
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      } else {
        const edited = plainTextToComposerDocument('continued after restart');
        activeText.set(sessionKey, edited);
        restarted.stageLocalTextEdit(sessionKey, edited);
        localMutate.mockResolvedValueOnce({
          applied: true,
          revision: 4,
          draft: {
            sessionKey,
            text: 'continued after restart',
            richDoc: edited,
            attachments: [],
            revision: 4,
            updatedAt: clearedAt + 10,
          },
        });
        await restarted.pushText(sessionKey, edited);
        expect(localMutate.mock.calls.at(-1)?.[0]).toMatchObject({ op: 'setText', baseRevision: 2 });
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      }
    },
  );

  it.each(['manual', 'sent'] as const)(
    'keeps a newer persisted clear baseline when an older clear reply arrives first (%s)',
    async (reason) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `monotonic-clear-baseline-${reason}`;
      const bridge = createBridge({ isKnownLocalSession: () => true });
      await bridge.hydrateOwner(ownerId, ownerPrefix);

      const firstClear = Promise.withResolvers<unknown>();
      const secondClear = Promise.withResolvers<unknown>();
      localMutate.mockReturnValueOnce(firstClear.promise).mockReturnValueOnce(secondClear.promise);

      const now = Date.now();
      const firstClearedAt = now - 10;
      const secondClearedAt = now;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(firstClearedAt);
      const firstClearing = bridge.pushClear(sessionKey, reason);
      clock.mockReturnValue(secondClearedAt);
      const secondClearing = bridge.pushClear(sessionKey, reason);

      localPushCb?.({
        sessionKey, op: 'clear', revision: 3, draft: null, clearedAt: secondClearedAt, updatedAt: secondClearedAt,
      }, { dataOwnerId: ownerId, ownerGeneration: 1 });

      const next = plainTextToComposerDocument(`typed after second ${reason} clear`);
      activeText.set(sessionKey, next);
      bridge.stageLocalTextEdit(sessionKey, next);
      await bridge.pushText(sessionKey, next);
      clock.mockRestore();

      expect(localMutate).toHaveBeenCalledTimes(2);
      expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{
        sessionId: sessionKey,
        text: next,
        localClearBaseline: { revision: 3, clearedAt: secondClearedAt },
      }]);

      firstClear.resolve({ applied: true, revision: 2, draft: null, clearedAt: firstClearedAt });
      await firstClearing;

      expect(localMutate).toHaveBeenCalledTimes(2);
      expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{
        sessionId: sessionKey,
        text: next,
        localClearBaseline: { revision: 3, clearedAt: secondClearedAt },
      }]);

      bridge.resetForTest();
      secondClear.resolve({ applied: true, revision: 3, draft: null, clearedAt: secondClearedAt });
      await secondClearing;

      activeText.clear();
      localList.mockResolvedValueOnce({
        drafts: [],
        revision: 3,
        clearedBySessionKey: { [sessionKey]: secondClearedAt },
      });
      const restarted = createBridge({ isKnownLocalSession: () => true });
      await restarted.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey) ?? null).toEqual(next);
      expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{
        sessionId: sessionKey,
        text: next,
        localClearBaseline: { revision: 3, clearedAt: secondClearedAt },
      }]);
    },
  );

  it.each(['before', 'same-ms', 'after', 'missed-push', 'later-clear', 'peer-clear'] as const)('checks the queued body against the clear on reconnect with an attachment: %s', async (timing) => {
    setDataOwnerGeneration(ownerId, 1);
    let notify!: (state: { status: string; connection: number }) => void;
    Object.assign(window.electronAPI!, { hostClientMode: true, hostConnection: {
      onStateChanged(cb: typeof notify) { notify = cb; return () => {}; },
    } });
    const sessionKey = 'reconnect-clear-successor-attachment';
    const bridge = createBridge({ isKnownLocalSession: () => true });
    localList.mockResolvedValueOnce({ revision: 0, drafts: [], clearedBySessionKey: {} });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    notify({ status: 'connected', connection: 1 });
    const clear = Promise.withResolvers<unknown>();
    localMutate.mockReturnValueOnce(clear.promise);
    const clearing = bridge.pushClear(sessionKey, 'sent');
    const requestedAt = (localMutate.mock.calls[0]?.[0] as { updatedAt: number }).updatedAt;
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const clearedAt = timing === 'after' ? now - 1000 : timing === 'same-ms' ? now : now + 1;
    const pushClear = () => localPushCb?.({
      sessionKey, op: 'clear', revision: 2, draft: null, clearedAt, updatedAt: clearedAt,
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    if (timing === 'same-ms' || timing === 'after') pushClear();
    const next = plainTextToComposerDocument('queued body');
    activeText.set(sessionKey, next);
    bridge.stageLocalTextEdit(sessionKey, next);
    await bridge.pushText(sessionKey, next);
    if (timing !== 'same-ms' && timing !== 'after' && timing !== 'missed-push') pushClear();
    clock.mockRestore();
    expect(localMutate).toHaveBeenCalledOnce();
    expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{ sessionId: sessionKey, text: next }]);

    localList.mockResolvedValueOnce({
      revision: 3,
      clearedBySessionKey: { [sessionKey]: timing === 'later-clear' ? clearedAt + 1 : clearedAt },
      ...(timing === 'after' ? {} : {
        localClearRequestedAtBySessionKey: { [sessionKey]: timing === 'peer-clear' ? requestedAt + 1 : requestedAt },
      }),
      drafts: [{
        sessionKey, text: '', revision: 3, updatedAt: Date.now() + 10,
        attachments: [{
          id: 'att-successor', name: 'shot.png', mimeType: 'image/png', size: 10, ext: '.png',
          category: 'image' as const, mediaUrl: `cindy-media://blobs/${'d'.repeat(64)}.png`, addedAt: Date.now() + 10,
        }],
      }],
    });
    notify({ status: 'connected', connection: 2 });
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(localMutate).toHaveBeenCalledOnce();
    if (timing === 'later-clear' || timing === 'peer-clear') {
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      bridge.resetForTest();
      clear.resolve({ applied: true, revision: 2, draft: null, clearedAt });
      await clearing;
      return;
    }
    expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{ sessionId: sessionKey, text: next }]);
    expect(activeText.get(sessionKey)).toEqual(next);

    clear.resolve({ applied: true, revision: 2, draft: null, clearedAt });
    await clearing;
    await vi.waitFor(() => expect(localMutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: 'setText', text: 'queued body' }),
      { dataOwnerId: ownerId, ownerGeneration: 1 },
    ));
  });

  it.each([
    ['own-clear', true],
    ['later-deletion', true],
    ['unverified-peer-clear', true],
    ['matched-push', true],
    ['peer-push', true],
    ['later-push', true],
    ['matched-push', false],
    ['peer-push', false],
    ['later-push', false],
  ] as const)(
    'replays a queued successor beside an attachment only with a verified clear baseline: %s, hostClientMode=%s',
    async (mode, hostClientMode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode });
      const sessionKey = `restart-clear-attachment-${mode}`;
      const bridge = createBridge({ isKnownLocalSession: () => true });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      const clear = Promise.withResolvers<unknown>();
      localMutate.mockReturnValueOnce(clear.promise);
      const clearing = bridge.pushClear(sessionKey, 'sent');
      const requestedAt = (localMutate.mock.calls[0]?.[0] as { updatedAt: number }).updatedAt;
      const next = plainTextToComposerDocument('queued successor');
      activeText.set(sessionKey, next);
      bridge.stageLocalTextEdit(sessionKey, next);
      await bridge.pushText(sessionKey, next);
      const clearedAt = Date.now() + 1000;
      localPushCb?.({
        sessionKey, op: 'clear', revision: 2, draft: null, clearedAt, updatedAt: clearedAt,
      }, { dataOwnerId: ownerId, ownerGeneration: 1 });
      if (mode === 'unverified-peer-clear' || mode.endsWith('-push')) {
        if (hostClientMode) bridge.stageLocalTextEdit(sessionKey, next);
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([expect.objectContaining({
          sessionId: sessionKey,
          text: next,
          localClearBaseline: { revision: 2, clearedAt, requestedAt },
        })]);
        bridge.resetForTest();
        clear.resolve({ applied: true, revision: 2, draft: null, clearedAt });
        await clearing;
      } else {
        const drainedText = Promise.withResolvers<unknown>();
        localMutate.mockReturnValueOnce(drainedText.promise);
        clear.resolve({ applied: true, revision: 2, draft: null, clearedAt });
        await clearing;
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([expect.objectContaining({
          sessionId: sessionKey,
          text: next,
          localClearBaseline: { revision: 2, clearedAt },
        })]);
        bridge.resetForTest();
        drainedText.resolve({ applied: false, revision: 2, draft: null, clearedAt });
      }
      activeText.clear();

      const file = hostImage();
      const record = { sessionKey, text: '', attachments: [file], revision: 4, updatedAt: clearedAt + 2 };
      localList.mockResolvedValueOnce({
        drafts: [record],
        revision: 5,
        ...(mode.endsWith('-push') ? {
          clearedBySessionKey: { [sessionKey]: mode === 'later-push' ? clearedAt + 1 : clearedAt },
          localClearRequestedAtBySessionKey: { [sessionKey]: mode === 'peer-push' ? requestedAt + 1 : requestedAt },
        } : {}),
      });
      const textRevision = mode === 'later-deletion' ? 3 : 2;
      localMutate.mockImplementationOnce(async (mutation: ComposerDraftMutation) => {
        if (mutation.op !== 'setText' || (mutation.baseRevision ?? 0) < textRevision) {
          return { applied: false, revision: 4, draft: record };
        }
        return { applied: true, revision: 6, draft: { ...record, revision: 6, text: mutation.text } };
      });
      const restarted = createBridge({ isKnownLocalSession: () => true });
      await restarted.hydrateOwner(ownerId, ownerPrefix);
      if (mode === 'peer-push' || mode === 'later-push') {
        expect(localMutate).toHaveBeenCalledOnce();
      } else {
        expect(localMutate.mock.calls.at(-1)?.[0]).toMatchObject({
          op: 'setText',
          baseRevision: mode === 'unverified-peer-clear' ? 0 : 2,
        });
      }
      expect(activeText.get(sessionKey) ?? null).toEqual(mode === 'own-clear' || mode === 'matched-push' ? next : null);
      expect(activeAttachments.get(sessionKey)?.map(item => item.id)).toEqual([file.id]);
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
    },
  );

  it.each(['matched', 'peer', 'unknown', 'retry'] as const)(
    'checks a request-only clear beside an attachment after restart: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = 'restart-missed-clear-push';
      const bridge = createBridge({ isKnownLocalSession: () => true });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      const clear = Promise.withResolvers<unknown>();
      localMutate.mockReturnValueOnce(clear.promise);
      const clearing = bridge.pushClear(sessionKey, 'sent');
      const requestedAt = (localMutate.mock.calls[0]?.[0] as { updatedAt: number }).updatedAt;
      const next = plainTextToComposerDocument('queued successor');
      activeText.set(sessionKey, next);
      bridge.stageLocalTextEdit(sessionKey, next);
      await bridge.pushText(sessionKey, next);
      expect(readMissingHostDrafts(ownerPrefix)[0]?.localClearBaseline).toEqual({ requestedAt });
      bridge.resetForTest();
      const clearedAt = Date.now() + 1000;
      clear.resolve({ applied: true, revision: 2, draft: null, clearedAt });
      await clearing;
      activeText.clear();

      const file = hostImage();
      const record = { sessionKey, text: '', attachments: [file], revision: 4, updatedAt: clearedAt + 2 };
      localList.mockResolvedValue({
        drafts: [record],
        revision: 5,
        clearedBySessionKey: { [sessionKey]: clearedAt },
        ...(mode === 'unknown' ? {} : {
          localClearRequestedAtBySessionKey: { [sessionKey]: mode === 'peer' ? requestedAt + 1 : requestedAt },
        }),
      });
      if (mode === 'retry') localMutate.mockRejectedValueOnce(new Error('disconnected'));
      localMutate.mockResolvedValueOnce({
        applied: true, revision: 6, draft: { ...record, revision: 6, text: 'queued successor' },
      });
      const restarted = createBridge({ isKnownLocalSession: () => true });
      await restarted.hydrateOwner(ownerId, ownerPrefix);
      if (mode === 'retry') {
        expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{ sessionId: sessionKey, text: next }]);
        restarted.resetForTest();
        activeText.clear();
        await createBridge({ isKnownLocalSession: () => true }).hydrateOwner(ownerId, ownerPrefix);
      }
      if (mode === 'peer' || mode === 'unknown') {
        expect(localMutate).toHaveBeenCalledOnce();
        expect(activeText.get(sessionKey) ?? null).toBeNull();
      } else {
        expect(localMutate.mock.calls.at(-1)?.[0]).toMatchObject({
          op: 'setText', sessionKey, text: 'queued successor', baseRevision: record.revision,
        });
        expect(activeText.get(sessionKey)).toEqual(next);
      }
      expect(activeAttachments.get(sessionKey)?.map(item => item.id)).toEqual([file.id]);
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
    },
  );

  it.each([
    'manual',
    'sent',
    'both-before-push',
    'first-ack-before-second-push',
    'third-unattributed-push',
  ] as const)(
    'preserves successors of the second overlapping local clear: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `overlapping-local-clear-${mode}`;
      const bridge = createBridge({ isKnownLocalSession: () => true });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      const reason = mode === 'manual' ? 'manual' : 'sent';
      const clear1 = Promise.withResolvers<unknown>();
      const clear2 = Promise.withResolvers<unknown>();
      localMutate.mockReturnValueOnce(clear1.promise);
      localMutate.mockReturnValueOnce(clear2.promise);

      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      const clearing1 = bridge.pushClear(sessionKey, reason);
      const clearedAt1 = now + 1;
      const pushClear1 = () => localPushCb?.({
        sessionKey, op: 'clear', revision: 2, draft: null, clearedAt: clearedAt1, updatedAt: clearedAt1,
      }, { dataOwnerId: ownerId, ownerGeneration: 1 });
      if (mode !== 'both-before-push' && mode !== 'first-ack-before-second-push') pushClear1();

      clock.mockReturnValue(now + 2);
      const clearing2 = bridge.pushClear(sessionKey, reason);
      const requestedAt2 = (localMutate.mock.calls[1]?.[0] as { updatedAt: number }).updatedAt;
      const next = plainTextToComposerDocument('after second clear');
      activeText.set(sessionKey, next);
      bridge.stageLocalTextEdit(sessionKey, next);
      await bridge.pushText(sessionKey, next);
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([expect.objectContaining({
        sessionId: sessionKey,
        text: next,
        localClearBaseline: { requestedAt: requestedAt2 },
      })]);

      if (mode === 'both-before-push' || mode === 'first-ack-before-second-push') pushClear1();
      if (mode === 'first-ack-before-second-push') {
        clear1.resolve({ applied: reason !== 'manual', revision: 2, draft: null, clearedAt: clearedAt1 });
        await clearing1;
      }

      const clearedAt2 = now + 3;
      localPushCb?.({
        sessionKey, op: 'clear', revision: 3, draft: null, clearedAt: clearedAt2, updatedAt: clearedAt2,
      }, { dataOwnerId: ownerId, ownerGeneration: 1 });
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([expect.objectContaining({
        sessionId: sessionKey,
        text: next,
        localClearBaseline: { revision: 3, clearedAt: clearedAt2, requestedAt: requestedAt2 },
      })]);

      if (mode === 'third-unattributed-push') {
        const clearedAt3 = now + 4;
        localPushCb?.({
          sessionKey, op: 'clear', revision: 4, draft: null, clearedAt: clearedAt3, updatedAt: clearedAt3,
        }, { dataOwnerId: ownerId, ownerGeneration: 1 });
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      }
      clock.mockRestore();

      localMutate.mockResolvedValueOnce({
        applied: true,
        revision: 4,
        draft: {
          sessionKey,
          text: 'after second clear',
          richDoc: next,
          richDocText: 'after second clear',
          attachments: [],
          revision: 4,
          updatedAt: clearedAt2 + 1,
        },
      });
      if (mode !== 'first-ack-before-second-push') {
        clear1.resolve({ applied: reason !== 'manual', revision: 2, draft: null, clearedAt: clearedAt1 });
        await clearing1;
      }
      clear2.resolve({ applied: reason !== 'manual', revision: 3, draft: null, clearedAt: clearedAt2 });
      await clearing2;

      if (mode === 'third-unattributed-push') {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(localMutate).toHaveBeenCalledTimes(2);
        return;
      }
      await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(3));
      expect(localMutate.mock.calls[2]?.[0]).toMatchObject({
        op: 'setText',
        sessionKey,
        text: 'after second clear',
        baseRevision: 3,
      });
      expect(activeText.get(sessionKey)).toEqual(next);
      await vi.waitFor(() => expect(readMissingHostDrafts(ownerPrefix)).toEqual([]));
    },
  );

  it.each([
    'reconnect-succeeds',
    'reconnect-retries',
    'later-clear-retires',
    'pending-new-clear-retires',
  ] as const)(
    'honors verified clear baseline beside an attachment on reconnect after drained setText fails: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      let notify!: (state: { status: string; connection: number }) => void;
      Object.assign(window.electronAPI!, {
        hostClientMode: true,
        hostConnection: {
          onStateChanged(cb: typeof notify) {
            notify = cb;
            return () => {};
          },
        },
      });
      const sessionKey = `verified-baseline-after-drain-fail-${mode}`;
      const bridge = createBridge({ isKnownLocalSession: () => true });
      localList.mockResolvedValueOnce({ revision: 0, drafts: [], clearedBySessionKey: {} });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      notify({ status: 'connected', connection: 1 });

      const clear = Promise.withResolvers<unknown>();
      localMutate.mockReturnValueOnce(clear.promise);
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      const clearing = bridge.pushClear(sessionKey, 'sent');
      localPushCb?.({
        sessionKey, op: 'clear', revision: 2, draft: null, clearedAt: now, updatedAt: now,
      }, { dataOwnerId: ownerId, ownerGeneration: 1 });
      const next = plainTextToComposerDocument('after drained failure');
      activeText.set(sessionKey, next);
      bridge.stageLocalTextEdit(sessionKey, next);
      await bridge.pushText(sessionKey, next);
      clock.mockRestore();

      const file = hostImage();
      const record = { sessionKey, text: '', attachments: [file], revision: 3, updatedAt: now + 5 };
      localPushCb?.({
        sessionKey, op: 'addAttachment', revision: 3, draft: record, updatedAt: now + 5,
      }, { dataOwnerId: ownerId, ownerGeneration: 1 });

      localMutate.mockRejectedValueOnce(new Error('disconnected'));
      clear.resolve({ applied: true, revision: 2, draft: null, clearedAt: now });
      await clearing;
      await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(2));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([expect.objectContaining({
        sessionId: sessionKey,
        text: next,
        localClearBaseline: { revision: 2, clearedAt: now },
      })]);

      let secondClear: ReturnType<typeof Promise.withResolvers<unknown>> | undefined;
      let secondClearing: Promise<void> | undefined;
      if (mode === 'pending-new-clear-retires') {
        secondClear = Promise.withResolvers<unknown>();
        localMutate.mockReturnValueOnce(secondClear.promise);
        activeText.delete(sessionKey);
        secondClearing = bridge.pushClear(sessionKey, 'manual');
      }

      const listedSnapshot = {
        revision: 3,
        drafts: [record],
        clearedBySessionKey: { [sessionKey]: mode === 'later-clear-retires' ? now + 1 : now },
      };
      localList.mockResolvedValueOnce(listedSnapshot);
      if (mode === 'reconnect-retries') {
        localMutate.mockRejectedValueOnce(new Error('transient disconnect'));
      } else if (mode === 'reconnect-succeeds') {
        localMutate.mockResolvedValueOnce({
          applied: true,
          revision: 4,
          draft: { ...record, revision: 4, text: 'after drained failure', richDoc: next, richDocText: 'after drained failure' },
        });
      }

      notify({ status: 'connected', connection: 2 });
      await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      if (mode === 'reconnect-retries') {
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([expect.objectContaining({
          sessionId: sessionKey,
          text: next,
          localClearBaseline: { revision: 2, clearedAt: now },
        })]);
        expect(activeText.get(sessionKey)).toEqual(next);
        localList.mockResolvedValueOnce(listedSnapshot);
        localMutate.mockResolvedValueOnce({
          applied: true,
          revision: 4,
          draft: { ...record, revision: 4, text: 'after drained failure', richDoc: next, richDocText: 'after drained failure' },
        });
        notify({ status: 'connected', connection: 3 });
        await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(4));
        expect(localMutate.mock.calls[3]?.[0]).toMatchObject({
          op: 'setText',
          sessionKey,
          text: 'after drained failure',
          baseRevision: 2,
        });
        expect(activeText.get(sessionKey)).toEqual(next);
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
        return;
      }

      if (mode === 'later-clear-retires' || mode === 'pending-new-clear-retires') {
        expect(localMutate).toHaveBeenCalledTimes(mode === 'pending-new-clear-retires' ? 3 : 2);
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
        if (secondClear && secondClearing) {
          secondClear.resolve({ applied: true, revision: 4, draft: null, clearedAt: now + 10 });
          await secondClearing;
        }
        return;
      }

      await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(3));
      expect(localMutate.mock.calls[2]?.[0]).toMatchObject({
        op: 'setText',
        sessionKey,
        text: 'after drained failure',
        baseRevision: 2,
      });
      expect(activeText.get(sessionKey)).toEqual(next);
      expect(activeAttachments.get(sessionKey)?.map(item => item.id)).toEqual([file.id]);
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
    },
  );

  it.each([
    { hostClientMode: true, mode: 'own-after-push' as const },
    { hostClientMode: true, mode: 'peer-after-push' as const },
    { hostClientMode: true, mode: 'later-clear-after-push' as const },
    { hostClientMode: true, mode: 'own-before-push' as const },
    { hostClientMode: true, mode: 'peer-before-push' as const },
    { hostClientMode: true, mode: 'remote-peer-push' as const },
    { hostClientMode: false, mode: 'own-after-push' as const },
    { hostClientMode: false, mode: 'peer-after-push' as const },
    { hostClientMode: false, mode: 'own-before-push' as const },
    { hostClientMode: false, mode: 'peer-before-push' as const },
    { hostClientMode: false, mode: 'remote-peer-push' as const },
  ])(
    'recovers edits staged before a clear push only when the tombstone matches the pending clear (hostClientMode=$hostClientMode, $mode)',
    async ({ hostClientMode, mode }) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode });
      const sessionKey = `restart-pre-push-clear-${String(hostClientMode)}-${mode}`;
      const bridge = createBridge({ isKnownLocalSession: () => true });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      const clear = Promise.withResolvers<unknown>();
      localMutate.mockReturnValueOnce(clear.promise);
      const clearing = bridge.pushClear(sessionKey, 'sent');
      const requestedAt = (localMutate.mock.calls[0]?.[0] as { updatedAt: number }).updatedAt;
      const next = plainTextToComposerDocument('typed before push');
      activeText.set(sessionKey, next);
      bridge.stageLocalTextEdit(sessionKey, next);
      await bridge.pushText(sessionKey, next);
      expect(localMutate).toHaveBeenCalledOnce();
      expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{
        sessionId: sessionKey, text: next, localClearBaseline: { requestedAt },
      }]);
      const clearedAt = Date.now() + 1000;
      if (mode === 'remote-peer-push') {
        localPushCb?.({
          sessionKey, op: 'clear', revision: 2, draft: null, clearedAt, updatedAt: clearedAt,
          sourceDeviceId: 'peer-device',
        }, { dataOwnerId: ownerId, ownerGeneration: 1 });
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
        bridge.resetForTest();
        clear.resolve({ applied: true, revision: 2, draft: null, clearedAt });
        await clearing;
        return;
      }
      if (mode.endsWith('-after-push')) {
        localPushCb?.({
          sessionKey, op: 'clear', revision: 2, draft: null, clearedAt, updatedAt: clearedAt,
        }, { dataOwnerId: ownerId, ownerGeneration: 1 });
        expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{
          sessionId: sessionKey, text: next, localClearBaseline: { revision: 2, clearedAt, requestedAt },
        }]);
      }
      bridge.resetForTest();
      clear.resolve({ applied: true, revision: 2, draft: null, clearedAt });
      await clearing;
      activeText.clear();
      const shouldRecover = mode === 'own-after-push' || mode === 'own-before-push';
      const listedClearedAt = mode === 'later-clear-after-push' ? clearedAt + 1 : clearedAt;
      const listedRequestedAt =
        mode === 'peer-after-push' || mode === 'peer-before-push'
          ? requestedAt + 1
          : mode === 'later-clear-after-push'
            ? requestedAt + 2
            : requestedAt;
      localList.mockResolvedValueOnce({
        drafts: [],
        revision: 2,
        clearedBySessionKey: { [sessionKey]: listedClearedAt },
        localClearRequestedAtBySessionKey: { [sessionKey]: listedRequestedAt },
      });
      const restarted = createBridge({ isKnownLocalSession: () => true });
      await restarted.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey) ?? null).toEqual(shouldRecover ? next : null);
      expect(localMutate).toHaveBeenCalledOnce();
      if (!shouldRecover) {
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      } else {
        const edited = plainTextToComposerDocument('continued after pre-push restart');
        activeText.set(sessionKey, edited);
        restarted.stageLocalTextEdit(sessionKey, edited);
        await restarted.pushText(sessionKey, edited);
        expect(localMutate.mock.calls.at(-1)?.[0]).toMatchObject({ op: 'setText', baseRevision: 2 });
      }
    },
  );

  it.each([
    'own-empty-echo',
    'lost-reply',
    'lost-reply-failed-list',
    'lost-reply-stale-list',
    'lost-reply-other-window',
    'own-empty-echo-restart-before-drain',
    'other-window-empty-echo',
    'peer-empty-echo',
    'other-window-explicit-clear',
  ] as const)(
    'preserves queued successors only when an in-flight local empty setText owns the tombstone: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `in-flight-empty-settext-${mode}`;
      const t10 = Date.now();
      const t20 = t10 + 20;
      const t30 = t10 + 30;
      const t40 = t10 + 40;
      const initialDoc = plainTextToComposerDocument('A');
      localList.mockResolvedValueOnce({
        drafts: [{ sessionKey, text: 'A', richDoc: initialDoc, richDocText: 'A', attachments: [], revision: 1, updatedAt: t10 }],
        revision: 1,
      });
      const bridge = createBridge({ isKnownLocalSession: () => true });
      await bridge.hydrateOwner(ownerId, ownerPrefix);

      const deletion = Promise.withResolvers<unknown>();
      const drainHold = Promise.withResolvers<unknown>();
      let hostDraft: ComposerDraftRecord | null = null;
      let hostRevision = 2;
      localMutate.mockImplementationOnce(() => deletion.promise).mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mode === 'own-empty-echo-restart-before-drain') return drainHold.promise;
        if (mutation.op === 'setText' && (mutation.baseRevision ?? 0) >= 2) {
          hostRevision = 3;
          hostDraft = {
            sessionKey,
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            richDocText: mutation.text,
            attachments: [],
            revision: 3,
            updatedAt: t40 + 1,
          };
          return { applied: true, revision: 3, draft: hostDraft };
        }
        return { applied: false, revision: 2, draft: null, clearedAt: t40 };
      });

      const emptyDoc = { type: 'doc', content: [] };
      activeText.set(sessionKey, emptyDoc);
      bridge.stageLocalTextEdit(sessionKey, emptyDoc);
      const deleting = bridge.pushText(sessionKey, emptyDoc, { gestureAt: t20 });

      const successor = plainTextToComposerDocument('B');
      activeText.set(sessionKey, successor);
      bridge.stageLocalTextEdit(sessionKey, successor);
      await bridge.pushText(sessionKey, successor, { gestureAt: t30 });
      expect(localMutate).toHaveBeenCalledOnce();

      localPushCb?.({
        sessionKey,
        op: mode === 'other-window-explicit-clear' ? 'clear' : 'setText',
        revision: 2,
        draft: null,
        clearedAt: t40,
        updatedAt: t40,
        ...(mode === 'peer-empty-echo' ? { sourceDeviceId: 'peer-device' } : {}),
      }, { dataOwnerId: ownerId, ownerGeneration: 1 });

      const lost = mode.startsWith('lost-reply');
      const ownDeletion = mode.startsWith('own-empty-echo') || (lost && mode !== 'lost-reply-other-window');
      const listed = {
        drafts: [], revision: 2, clearedBySessionKey: { [sessionKey]: t40 },
        localClearRequestedAtBySessionKey: { [sessionKey]: ownDeletion ? t20 : t20 + 1 },
      };
      if (lost) {
        if (mode === 'lost-reply-failed-list') localList.mockRejectedValueOnce(new Error('offline'));
        else if (mode === 'lost-reply-stale-list') localList.mockResolvedValueOnce({ drafts: [], revision: 1 });
        else localList.mockResolvedValueOnce(listed);
        deletion.reject(new Error('reply lost'));
      } else {
        deletion.resolve({ applied: ownDeletion, revision: 2, draft: null, clearedAt: t40 });
      }
      await deleting;

      if (mode === 'lost-reply-stale-list') {
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(localMutate).toHaveBeenCalledOnce();
        localList.mockResolvedValueOnce(listed);
        await bridge.hydrateOwner(ownerId, ownerPrefix);
      }
      if (mode === 'lost-reply-failed-list') {
        expect(localMutate).toHaveBeenCalledOnce();
        expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{
          sessionId: sessionKey, text: successor, localClearBaseline: { revision: 2, clearedAt: t40, requestedAt: t20 },
        }]);
      } else if (mode === 'own-empty-echo' || (lost && ownDeletion)) {
        await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(2));
        expect(localMutate.mock.calls[1]?.[0]).toMatchObject({
          op: 'setText',
          text: 'B',
          baseRevision: 2,
        });
      } else if (mode === 'own-empty-echo-restart-before-drain') {
        await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(2));
        expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{
          sessionId: sessionKey,
          text: successor,
          localClearBaseline: { revision: 2, clearedAt: t40 },
        }]);
      } else {
        await Promise.resolve();
        expect(localMutate).toHaveBeenCalledOnce();
      }

      bridge.resetForTest();
      if (mode === 'own-empty-echo-restart-before-drain') {
        drainHold.resolve({ applied: false, revision: 2, draft: null, clearedAt: t40 });
      }
      activeText.clear();
      localList.mockResolvedValueOnce({
        drafts: hostDraft ? [hostDraft] : [],
        revision: hostRevision,
        ...(lost ? { localClearRequestedAtBySessionKey: listed.localClearRequestedAtBySessionKey } : {}),
        ...(hostDraft ? {} : { clearedBySessionKey: { [sessionKey]: t40 } }),
      });
      const restarted = createBridge({ isKnownLocalSession: () => true });
      await restarted.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey) ?? null).toEqual(ownDeletion ? successor : null);
    },
  );

  it.each([
    ['manual', 25, false],
    ['sent', 30, false],
    ['sent', 31, true],
  ] as const)('checks peer coverage before a waiting %s clear rebases an edit at %i', async (reason, at, keep) => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'waiting-clear';
    const bridge = createBridge({ isKnownLocalSession: () => true });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const now = Date.now();
    const first = Promise.withResolvers<unknown>();
    localMutate.mockReturnValueOnce(first.promise).mockResolvedValueOnce({
      applied: true, draft: null, revision: 3, clearedAt: now + 40,
    });
    const writing = bridge.pushText(sessionKey, plainTextToComposerDocument('W'), { gestureAt: now + 10 });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 20);
    const clearing = bridge.pushClear(sessionKey, reason);
    try {
      clock.mockReturnValue(now + at);
      const next = plainTextToComposerDocument('C');
      activeText.set(sessionKey, next);
      bridge.stageLocalTextEdit(sessionKey, next);
      await bridge.pushText(sessionKey, next, { gestureAt: now + at });
    } finally {
      clock.mockRestore();
    }
    first.resolve({ applied: false, draft: null, revision: 2, clearedAt: now + 30 });
    await Promise.all([writing, clearing]);
    expect(localMutate.mock.calls[1]?.[0]).toMatchObject({ op: 'clear', reason, baseRevision: 0 });
    expect(localMutate).toHaveBeenCalledTimes(keep ? 3 : 2);
    if (keep) expect(localMutate.mock.calls[2]?.[0]).toMatchObject({ op: 'setText', text: 'C', baseRevision: 3 });
    else expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
  });

  function hostBrowserComment(now: number) {
    return {
      id: 'bc-hydrate-1',
      markerNumber: 1,
      pageUrl: 'https://example.com/page',
      target: {
        kind: 'element' as const,
        point: { x: 10, y: 20 },
        viewport: { width: 1280, height: 720 },
        region: null,
        selectedText: null,
        immediate: false,
        targetTag: 'button',
        targetLabel: 'Save',
        targetRole: 'button',
        targetSelector: '#save',
        targetPath: 'html > body > button',
        nearbyText: null,
        themeVariant: 'light' as const,
        designBaseline: null,
        markerNumber: 1,
      },
      comment: 'fix spacing',
      screenshot: {
        id: 'shot-bc-1',
        name: 'comment-1.png',
        mimeType: 'image/png',
        size: 512,
        ext: '.png',
        category: 'image' as const,
        mediaUrl: `cindy-media://blobs/${'a'.repeat(64)}.png`,
        addedAt: now,
      },
    };
  }

  it.each([
    { gestureAt: 3001, firstRejected: true, text: 'next', writes: 2, comment: true },
    { gestureAt: 3001, firstRejected: false, text: 'next', writes: 3, comment: true },
    { gestureAt: 3000, firstRejected: true, text: 'next', writes: 2, comment: true },
    { gestureAt: 3001, firstRejected: true, text: 'next', writes: 2, comment: false },
    { gestureAt: 3001, firstRejected: true, text: 'first', writes: 2, comment: false },
    { gestureAt: 3001, firstRejected: false, text: 'next', writes: 3, comment: false },
    { gestureAt: 3000, firstRejected: false, text: 'next', writes: 2, comment: false },
    { gestureAt: 2999, firstRejected: true, text: 'next', writes: 2, comment: false },
  ])('rebases queued local text $text at $gestureAt only after a missed clear (first rejected: $firstRejected, comment: $comment)',
    async ({ gestureAt, firstRejected, text, writes, comment }) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const bridge = createBridge();
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      const first = Promise.withResolvers<unknown>();
      const draft = comment
        ? { sessionKey: 'kept', text: '', attachments: [], browserComments: [hostBrowserComment(3000)], revision: 7, updatedAt: 3000 }
        : null;
      const tombstone = { applied: false, draft, revision: 7, clearedAt: 3000 };
      localMutate.mockReturnValueOnce(first.promise).mockImplementation(async mutation =>
        mutation.baseRevision === 7
          ? { applied: true, revision: 8, draft: { sessionKey: 'kept', text, revision: 8, updatedAt: gestureAt, attachments: [] } }
          : tombstone,
      );
      const writing = bridge.pushText('kept', plainTextToComposerDocument('first'), { gestureAt: 2000 });
      const queued = plainTextToComposerDocument(text);
      activeText.set('kept', queued);
      bridge.stageLocalTextEdit('kept', queued);
      await bridge.pushText('kept', queued, { gestureAt, minUpdatedAt: 4000 });
      first.resolve(firstRejected ? tombstone : {
        applied: true, revision: 6, draft: { sessionKey: 'kept', text: 'first', revision: 6, updatedAt: 2000, attachments: [] },
      });
      await writing;
      await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(writes));
      expect(localMutate.mock.calls.at(-1)?.[0]).toMatchObject({
        op: 'setText', text, updatedAt: gestureAt, baseRevision: gestureAt > 3000 ? 7 : firstRejected ? 0 : 6,
      });
    },
  );

  it.each(['ack', 'empty-manual', 'lost-reply', 'lost-both', 'push-peer', 'push-failed-list', 'new-session', 'peer-clear', 'list-peer', 'failed-list', 'failed-list-edit', 'new-session-peer'] as const)(
    'keeps a queued local successor behind its clear until confirmed: %s', async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const bridge = createBridge();
      const sessionKey = 'local-successor';
      const stamp = { dataOwnerId: ownerId, ownerGeneration: 1 };
      if (!mode.startsWith('new-session') && mode !== 'empty-manual') {
        localList.mockResolvedValueOnce({ revision: 1, drafts: [
          { sessionKey, text: 'sent', attachments: [], updatedAt: Date.now(), revision: 1 },
        ] });
      }
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      const clear = Promise.withResolvers<unknown>();
      const list = Promise.withResolvers<unknown>();
      localMutate.mockReturnValueOnce(clear.promise);
      localList.mockReturnValueOnce(list.promise);
      const clearing = bridge.pushClear(sessionKey, mode === 'empty-manual' ? 'manual' : 'sent');
      const next = plainTextToComposerDocument('next');
      activeText.set(sessionKey, next);
      bridge.stageLocalTextEdit(sessionKey, next);
      await bridge.pushText(sessionKey, next);
      const clearedAt = Date.now() + 1000;
      const push = (revision: number) => localPushCb?.({
        sessionKey, op: 'clear', revision, draft: null, clearedAt: clearedAt + revision, updatedAt: clearedAt + revision,
      }, stamp);
      const acknowledged = mode === 'ack' || mode === 'empty-manual';
      if (acknowledged || mode === 'lost-reply' || mode === 'peer-clear' || mode.startsWith('push-')) push(2);
      if (mode === 'peer-clear') push(3);
      if (acknowledged || mode === 'peer-clear') clear.resolve({ applied: mode !== 'empty-manual', draft: null, revision: 2, clearedAt: clearedAt + 2 });
      else clear.reject(new Error('timeout'));
      await clearing;
      if (mode === 'peer-clear') {
        expect(localMutate).toHaveBeenCalledOnce();
        return;
      }
      if (!acknowledged) {
        expect(localMutate).toHaveBeenCalledOnce();
        const peer = mode === 'push-peer' || mode === 'list-peer' || mode === 'new-session-peer';
        const result = {
          drafts: [], revision: peer ? 3 : 2, clearedBySessionKey: { [sessionKey]: clearedAt + 2 },
          ...(!peer || mode === 'push-peer' ? {
            localClearRequestedAtBySessionKey: { [sessionKey]: localMutate.mock.calls[0][0].updatedAt + (peer ? 1 : 0) },
          } : {}),
        };
        if (mode.includes('failed-list')) {
          list.reject(new Error('list unavailable'));
          await new Promise(resolve => setTimeout(resolve, 0));
          expect(localMutate).toHaveBeenCalledOnce();
          expect(localList).toHaveBeenCalledTimes(2);
          localList.mockResolvedValueOnce(result);
          if (mode === 'failed-list-edit') {
            const newer = plainTextToComposerDocument('newer');
            activeText.set(sessionKey, newer);
            bridge.stageLocalTextEdit(sessionKey, newer);
            await bridge.pushText(sessionKey, newer);
          } else {
            await bridge.hydrateOwner(ownerId, ownerPrefix);
          }
        } else {
          list.resolve(result);
        }
        if (peer) {
          await new Promise(resolve => setTimeout(resolve, 0));
          expect(localMutate).toHaveBeenCalledOnce();
          return;
        }
      }
      await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(2));
      expect(localMutate).toHaveBeenLastCalledWith(
        expect.objectContaining({ op: 'setText', text: mode === 'failed-list-edit' ? 'newer' : 'next', baseRevision: 2 }), stamp,
      );
    },
  );

  it('ignores a text response that was pending when a Host clear retained the local draft', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    let finishWrite!: (result: unknown) => void;
    localMutate.mockImplementationOnce(() => new Promise(resolve => { finishWrite = resolve; }));
    const text = plainTextToComposerDocument('keep this edit');
    activeText.set('kept', text);
    const pendingWrite = bridge.pushText('kept', text);
    const queued = plainTextToComposerDocument('queued before clear');
    activeText.set('kept', queued);
    await bridge.pushText('kept', queued, { gestureAt: 2000 });
    localPushCb?.({
      sessionKey: 'kept', op: 'clear', draft: null, revision: 7, updatedAt: 3000, clearedAt: 3000,
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    finishWrite({ applied: false, revision: 8, draft: {
      sessionKey: 'kept', text: 'other Host draft', revision: 8, attachments: [], updatedAt: 4000,
    } });
    await pendingWrite;
    expect(activeText.get('kept')).toEqual(queued);
    expect(localMutate).toHaveBeenCalledTimes(1);
    await bridge.pushText('kept', plainTextToComposerDocument('next edit'));
    expect(localMutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: 'setText', text: 'next edit', baseRevision: 7 }),
      { dataOwnerId: ownerId, ownerGeneration: 1 },
    );
  });

  it.each(['No handler registered', 'UNSUPPORTED_CAPABILITY'])('restores unsent text with missing Host handlers: %s', async failure => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    localList.mockRejectedValue(new Error(failure));
    localMutate.mockRejectedValue(new Error(failure));
    const sessionKey = 'local-offline';
    const text = plainTextToComposerDocument('unsent');
    const first = createBridge();
    await first.hydrateOwner(ownerId, ownerPrefix);
    first.stageLocalTextEdit(sessionKey, text);
    await first.pushText(sessionKey, text);
    expect(localMutate).toHaveBeenCalledOnce();
    first.resetForTest();
    activeText.clear();
    const second = createBridge();
    await second.hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(text);
    await second.pushClear(sessionKey, 'sent');
    second.resetForTest();
    activeText.clear();
    await createBridge().hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toBeUndefined();
  });

  it.each(['manual', 'sent', 'other device', 'foreign snapshot'] as const)(
    'waits for remote ownership across a cold start and quota failure: %s', async action => {
      const sessionKey = 'remote-sess-late';
      const key = ownerPrefix + sessionKey;
      const original = plainTextToComposerDocument('original');
      expect(writePersistedComposerDraft(key, original, Date.now() - 100)).toBe(true);
      if (action === 'foreign snapshot') {
        expect(writePersistedRemoteComposerDraft(key, {
          v: 1, sessionKey, deviceId: 'another-device', text: plainTextToComposerDocument('foreign'),
          updatedAt: Date.now(), revision: 1, dirtyText: true,
        })).toBe(true);
      }
      remoteInvoke.mockRejectedValue(new Error('[NOT_CONNECTED] offline'));
      const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('quota', 'QuotaExceededError');
      });
      try {
        for (let boot = 0; boot < 3; boot++) {
          activeText.clear();
          let device: string | null = null;
          const bridge = createBridge({ resolveRemoteSessionDeviceId: () => device, isKnownLocalSession: () => false });
          await bridge.hydrateOwner(ownerId, ownerPrefix);
          expect(localMutate).not.toHaveBeenCalled();
          expect(activeText.get(sessionKey)).toBeUndefined();
          device = 'mac-mini';
          await bridge.syncRemoteDraft(device, sessionKey);
          if (boot === 0 || action === 'foreign snapshot') {
            expect(activeText.get(sessionKey)).toEqual(original);
            expect(readPersistedComposerDrafts(ownerPrefix)).toHaveLength(1);
            if (action === 'other device') {
              remotePushCb?.({ deviceId: device, channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
                payload: { sessionKey, op: 'clear', draft: null, revision: 7, updatedAt: Date.now() } });
            } else if (action !== 'foreign snapshot') await bridge.pushClear(sessionKey, action);
          } else {
            expect(activeText.get(sessionKey)).toBeUndefined();
            expect(readPersistedComposerDrafts(ownerPrefix)).toHaveLength(0);
          }
          bridge.resetForTest();
        }
      } finally {
        quota.mockRestore();
      }
    },
  );

  it.each(['quota', 'oversize', 'delete'])('handles deferred storage failure: %s', async mode => {
    const sessionKey = 'deferred-storage';
    const original = plainTextToComposerDocument('saved');
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, original)).toBe(true);
    const bridge = createBridge({ isKnownLocalSession: () => false });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    try {
      const edit = mode === 'oversize' ? 'x'.repeat(270000) : 'edited';
      bridge.stageLocalTextEdit(sessionKey, mode === 'delete' ? null : plainTextToComposerDocument(edit));
      if (mode === 'oversize') expect(quota).not.toHaveBeenCalled();
    } finally {
      quota.mockRestore();
    }
    bridge.resetForTest();
    await createBridge({ resolveRemoteSessionDeviceId: () => 'mac-mini' }).hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(mode === 'delete' ? undefined : original);
  });

  it.each(['rejected', 'resolved', 'cleared', 'switched'])('handles a generation change during deferred native import: %s', async mode => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: false });
    const sessionKey = 'deferred-native';
    const text = plainTextToComposerDocument('saved');
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, text)).toBe(true);
    let local = false;
    const bridge = createBridge({ isKnownLocalSession: () => local });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const pending = Promise.withResolvers<unknown>();
    localMutate.mockReturnValueOnce(pending.promise);
    local = true;
    bridge.resumeLegacyDrafts();
    expect(localMutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ op: 'importLegacy' }), { dataOwnerId: ownerId, ownerGeneration: 1 },
    );
    if (mode === 'cleared') await bridge.pushClear(sessionKey);
    if (mode === 'switched') ownerId = 'user-2';
    setDataOwnerGeneration(ownerId, 2);
    await new Promise(resolve => setTimeout(resolve, 0));
    localMutate.mockImplementationOnce(async () => {
      localList.mockResolvedValueOnce({ revision: 2, drafts: [
        { sessionKey, text: 'saved', revision: 2, updatedAt: Date.now(), attachments: [] },
      ] });
      return { applied: true, revision: 2, draft: null };
    });
    if (mode === 'resolved') pending.resolve({ applied: true, revision: 2, draft: null });
    else pending.reject(new Error('OWNER_CHANGED'));
    await new Promise(resolve => setTimeout(resolve, 0));
    const retry = mode === 'rejected' || mode === 'resolved';
    expect(localMutate.mock.calls.filter(([mutation]) => mutation.op === 'importLegacy')).toHaveLength(retry ? 2 : 1);
    if (retry) expect(localMutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: 'importLegacy', entries: [expect.objectContaining({ sessionKey, text: 'saved' })] }),
      { dataOwnerId: ownerId, ownerGeneration: 2 },
    );
    expect(activeText.get(sessionKey)).toEqual(retry ? text : undefined);
    expect(readPersistedComposerDrafts(ownerPrefix)).toHaveLength(mode === 'switched' ? 1 : 0);
  });

  it.each(['replaced', 'deleted', 'replaced-missing-handler'] as const)(
    'reconciles concurrently mutated legacy storage after a rejected deferred import: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: mode === 'replaced-missing-handler' });
      const sessionKey = `deferred-mutated-${mode}`;
      const original = plainTextToComposerDocument('initial saved');
      const replacement = plainTextToComposerDocument('newer from other window');
      const startedAt = Date.now() - 5000;
      expect(writePersistedComposerDraft(ownerPrefix + sessionKey, original, startedAt)).toBe(true);
      let local = false;
      const bridge = createBridge({ isKnownLocalSession: () => local });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      const pending = Promise.withResolvers<unknown>();
      localMutate.mockReturnValueOnce(pending.promise);
      local = true;
      bridge.resumeLegacyDrafts();
      expect(localMutate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ op: 'importLegacy', entries: [expect.objectContaining({ sessionKey, text: 'initial saved' })] }),
        { dataOwnerId: ownerId, ownerGeneration: 1 },
      );

      if (mode === 'deleted') {
        removePersistedComposerDraft(ownerPrefix + sessionKey);
      } else {
        expect(writePersistedComposerDraft(ownerPrefix + sessionKey, replacement, startedAt + 2000)).toBe(true);
      }

      if (mode === 'replaced-missing-handler') {
        localList.mockRejectedValueOnce(new Error("No handler registered for 'composer-draft:list'"));
        pending.reject(new Error("No handler registered for 'composer-draft:mutate'"));
        await vi.waitFor(() => {
          expect(activeText.get(sessionKey)).toEqual(replacement);
        });
        expect(readPersistedComposerDrafts(ownerPrefix)).toMatchObject([{ sessionId: sessionKey, text: replacement }]);
        return;
      }

      setDataOwnerGeneration(ownerId, 2);
      await new Promise(resolve => setTimeout(resolve, 0));
      localMutate.mockImplementationOnce(async () => {
        localList.mockResolvedValueOnce({ revision: 2, drafts: [
          { sessionKey, text: 'newer from other window', revision: 2, updatedAt: startedAt + 2000, attachments: [] },
        ] });
        return { applied: true, revision: 2, draft: null };
      });
      pending.reject(new Error('OWNER_CHANGED'));
      await new Promise(resolve => setTimeout(resolve, 0));

      const imports = localMutate.mock.calls.filter(([mutation]) => mutation.op === 'importLegacy');
      if (mode === 'deleted') {
        expect(imports).toHaveLength(1);
        expect(activeText.get(sessionKey)).toBeUndefined();
      } else {
        expect(imports).toHaveLength(2);
        expect(localMutate).toHaveBeenLastCalledWith(
          expect.objectContaining({
            op: 'importLegacy',
            entries: [expect.objectContaining({ sessionKey, text: 'newer from other window', updatedAt: startedAt + 2000 })],
          }),
          { dataOwnerId: ownerId, ownerGeneration: 2 },
        );
        expect(activeText.get(sessionKey)).toEqual(replacement);
      }
      expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
    },
  );

  it('rechecks pending ownership when native Desktop advances the same account generation', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const sessionKey = 'pending-native';
    const text = plainTextToComposerDocument('saved');
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, text)).toBe(true);
    const stale = Promise.withResolvers<unknown>();
    const requested = Promise.withResolvers<void>();
    const get = vi.fn().mockImplementationOnce(() => {
      requested.resolve();
      return stale.promise;
    }).mockResolvedValue({ id: sessionKey, status: 'active' });
    Object.assign(window.electronAPI!, { hostClientMode: false, localDb: { sessions: { get } } });
    const bridge = createBridge({ isKnownLocalSession: () => false });
    const hydration = bridge.hydrateOwner(ownerId, ownerPrefix);
    await Promise.race([hydration, requested.promise]);
    expect(get).toHaveBeenCalledExactlyOnceWith(sessionKey);
    setDataOwnerGeneration(ownerId, 2);
    await new Promise(resolve => setTimeout(resolve, 0));
    stale.resolve(null);
    await hydration;
    expect(get).toHaveBeenCalledTimes(2);
    expect(localMutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ op: 'importLegacy', entries: [expect.objectContaining({ sessionKey, text: 'saved' })] }),
      { dataOwnerId: ownerId, ownerGeneration: 2 },
    );
    expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
  });

  it.each(['recover', 'clear', 'owner', 'disconnect', 'owner last'])('rechecks pending ownership after Host reconnect: %s', async mode => {
    setDataOwnerGeneration(ownerId, 1);
    const sessionKey = 'outside-cache';
    const text = plainTextToComposerDocument('saved');
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, text)).toBe(true);
    const pending = Promise.withResolvers<unknown>();
    const get = vi.fn().mockRejectedValueOnce(new Error('offline')).mockReturnValue(pending.promise);
    Object.assign(window.electronAPI!, { localDb: { sessions: { get } } });
    const { bridge, connect, onConnection, reconnect } = connectableHostBridge({ isKnownLocalSession: () => false });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    connect();
    expect(get).toHaveBeenCalledTimes(1);
    if (mode === 'owner last') {
      setDataOwnerGeneration(null, 2);
      onConnection('disconnected', 1);
      onConnection('connected', 2);
      expect(get).toHaveBeenCalledTimes(1);
      setDataOwnerGeneration(ownerId, 3);
      await new Promise(resolve => setTimeout(resolve, 0));
    } else await reconnect(2);
    onConnection('connected', 2);
    expect(get).toHaveBeenCalledTimes(2);
    if (mode === 'disconnect') onConnection('disconnected', 2);
    if (mode === 'clear') await bridge.pushClear(sessionKey);
    if (mode === 'owner') setDataOwnerGeneration(null, 2);
    localList.mockResolvedValueOnce({ revision: 2, drafts: [
      { sessionKey, text: 'saved', attachments: [], revision: 2, updatedAt: Date.now() },
    ] });
    pending.resolve({ id: sessionKey, status: 'active' });
    await new Promise(resolve => setTimeout(resolve, 0));
    const recovered = mode === 'recover' || mode === 'owner last';
    expect(localMutate.mock.calls.filter(([mutation]) => mutation.op === 'importLegacy')).toHaveLength(recovered ? 1 : 0);
    expect(readPersistedComposerDrafts(ownerPrefix)).toHaveLength(recovered || mode === 'clear' ? 0 : 1);
    if (recovered) expect(activeText.get(sessionKey)).toEqual(text);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it.each(['original', 'edited', 'unmount', 'delete'])('keeps %s text through a pending attachment save during remote handoff', async mode => {
    const sessionKey = 'pending-attachment';
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    remoteInvoke.mockRejectedValue(new Error('offline'));
    const expected = mode === 'delete' ? null : plainTextToComposerDocument(mode === 'edited' ? mode : 'original');
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, plainTextToComposerDocument('original'))).toBe(true);
    try {
      setComposerDraftOwner(ownerId);
      await waitForComposerDraftHydration();
      expect(getDraft(sessionKey)?.text).toBeFalsy();
      if (mode === 'edited') saveDraft(sessionKey, { text: expected, attachments: [] });
      saveDraft(sessionKey, { text: getDraft(sessionKey)?.text ?? null, attachments: [droppedImage] });
      if (mode === 'unmount' || mode === 'delete') {
        if (mode === 'delete') saveDraft(sessionKey, { text: plainTextToComposerDocument('typed'), attachments: [droppedImage] });
        saveDraft(sessionKey, { text: { type: 'doc', content: [{ type: 'paragraph' }] }, attachments: [droppedImage] }, { silent: true });
      }
      setComposerDraftRemoteSessionResolver(() => 'mac-mini');
      await new Promise(resolve => setTimeout(resolve, 0));
      flushComposerDraftPersistence();
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toMatchObject([{ localKey: sessionKey, snapshot: { text: expected } }]);
      expect(composerDocumentToPlainText(getDraft(sessionKey)?.text ?? null)).toBe(composerDocumentToPlainText(expected));
      expect(getDraft(sessionKey)).toMatchObject({ attachments: [{ id: droppedImage.id }] });
    } finally {
      setComposerDraftOwner(null);
      setComposerDraftRemoteSessionResolver(undefined);
      resetComposerDraftSyncForTest();
    }
  });

  it.each(['native', 'ime', 'remote'] as const)('retries unacknowledged text on an unchanged save without regressing attachment-only saves: %s', async mode => {
    const sessionKey = `retry-unchanged-${mode}`;
    const text = plainTextToComposerDocument(`unsent-${mode}`);
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: false });
    let stored: ComposerDraftRecord | null = null;
    localList.mockImplementation(async () => ({
      drafts: stored ? [stored] : [],
      revision: stored?.revision ?? 1,
      clearedBySessionKey: {},
    }));
    const textMutationCalls = () => (mode === 'remote'
      ? remoteInvoke.mock.calls.filter(([, channel, args]) =>
          channel === COMPOSER_DRAFT_MUTATE_CHANNEL && (args?.[0] as { op?: string } | undefined)?.op === 'setText')
      : localMutate.mock.calls.filter(([mutation]) => mutation.op === 'setText'));
    try {
      if (mode === 'remote') setComposerDraftRemoteSessionResolver(() => 'mac-mini');
      setComposerDraftOwner(ownerId);
      await waitForComposerDraftHydration();
      if (mode === 'remote') {
        remoteInvoke.mockRejectedValueOnce(new Error('transient'));
      } else {
        localMutate.mockRejectedValueOnce(new Error('transient'));
      }
      if (mode === 'ime') {
        setComposerDraftImeComposing(true, sessionKey);
        saveDraft(sessionKey, { text, attachments: [] });
        setComposerDraftImeComposing(false, sessionKey, 'confirmed', text);
      } else {
        saveDraft(sessionKey, { text, attachments: [] });
      }
      flushComposerDraftPersistence();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(textMutationCalls()).toHaveLength(1);

      const acceptSetText = (mutation: ComposerDraftMutation) => {
        if (mutation.op !== 'setText') return { applied: true, draft: stored, revision: 2 };
        stored = {
          sessionKey: mutation.sessionKey,
          text: mutation.text,
          richDoc: mutation.richDoc ?? undefined,
          attachments: [],
          revision: 2,
          updatedAt: Date.now(),
        };
        return { applied: true, draft: stored, revision: 2 };
      };
      if (mode === 'remote') {
        remoteInvoke.mockImplementation(async (_device: string, channel: string, args?: unknown[]) => {
          if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) return acceptSetText(args?.[0] as ComposerDraftMutation);
          return { revision: stored?.revision ?? 2, draft: stored };
        });
      } else {
        localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => acceptSetText(mutation));
      }

      saveDraft(sessionKey, { text, attachments: [] }, { silent: true });
      flushComposerDraftPersistence();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(textMutationCalls()).toHaveLength(2);
      expect(stored).toMatchObject({ text: `unsent-${mode}` });

      saveDraft(sessionKey, { text, attachments: [droppedImage] });
      flushComposerDraftPersistence();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(textMutationCalls()).toHaveLength(2);

      if (mode !== 'remote') {
        setComposerDraftOwner(null);
        resetComposerDraftSyncForTest();
        setComposerDraftOwner(ownerId);
        await waitForComposerDraftHydration();
        expect(getDraft(sessionKey)?.text).toEqual(text);
      }
    } finally {
      setComposerDraftOwner(null);
      setComposerDraftRemoteSessionResolver(undefined);
      resetComposerDraftSyncForTest();
    }
  });

  it.each(['saved', 'restart', 'offline', 'deleted', 'older snapshot', 'older clear'] as const)('hands off the latest deferred edit: %s', async mode => {
    const sessionKey = 'waiting-for-device';
    const key = ownerPrefix + sessionKey;
    const original = plainTextToComposerDocument('original');
    const text = mode === 'deleted' ? null : plainTextToComposerDocument('edited');
    expect(writePersistedComposerDraft(key, original, Date.now() - 200)).toBe(true);
    let device: string | null = null;
    const options = { resolveRemoteSessionDeviceId: () => device, isKnownLocalSession: () => false };
    let bridge = createBridge(options);
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    activeText.set(sessionKey, text);
    bridge.stageLocalTextEdit(sessionKey, text);
    const draft = { sessionKey, text: text ? 'edited' : '', attachments: [], revision: 1, updatedAt: Date.now() };
    if (mode === 'offline') localMutate.mockRejectedValueOnce(new Error('offline'));
    else localMutate.mockResolvedValueOnce({ applied: true, revision: 1, draft });
    await bridge.pushText(sessionKey, text);
    if (mode === 'older snapshot' || mode === 'older clear') {
      const updatedAt = draft.updatedAt - 100;
      expect(writePersistedRemoteComposerDraft(key, {
        v: 1, deviceId: 'mac-mini', sessionKey, updatedAt, revision: 0,
        ...(mode === 'older clear' ? { pendingClear: { reason: 'sent', clearedAt: updatedAt }, text: null }
          : { dirtyText: true, text: original }),
      })).toBe(true);
    }
    device = 'mac-mini';
    if (mode === 'restart') {
      bridge.resetForTest();
      activeText.clear();
      bridge = createBridge(options);
      await bridge.hydrateOwner(ownerId, ownerPrefix);
    }
    const writes: string[] = [];
    remoteInvoke.mockImplementation(async (_, channel, [mutation]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        if (mutation.op === 'clear') return { applied: true, revision: 1, draft: null, clearedAt: mutation.updatedAt };
        writes.push(mutation.text);
      }
      return { applied: true, revision: 1, draft: { ...draft, text: writes.at(-1) ?? '' } };
    });
    await bridge.syncRemoteDraft(device, sessionKey);
    expect(writes).toEqual([draft.text]);
    expect(activeText.get(sessionKey)).toEqual(text);
    expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
  });

  it.each(['newer', 'covered', 'other device', 'higher revision', 'pending clear', 'clock skew', 'removal', 'dirty removal', 'older removal'] as const)(
    'limits remote tombstone cleanup to the covered snapshot: %s', async mode => {
      const sessionKey = 'remote-sess-shared';
      const original = plainTextToComposerDocument('sent');
      const newer = plainTextToComposerDocument('other window');
      const bridge = createBridge();
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      activeText.set(sessionKey, original);
      const response = Promise.withResolvers<unknown>();
      remoteInvoke.mockReturnValueOnce(response.promise);
      const pending = bridge.pushText(sessionKey, original);
      const clearedAt = Date.now() + 1;
      const removal = mode.endsWith('removal');
      const clearedText = mode === 'removal';
      const snapshot = {
        v: 1 as const, deviceId: mode === 'other device' ? 'another' : 'mac-mini', sessionKey,
        updatedAt: mode === 'newer' || mode === 'clock skew' || (removal && mode !== 'older removal') ? clearedAt + 1 : clearedAt,
        revision: mode === 'higher revision' ? 8 : 6,
        ...(mode === 'clock skew' || (removal && mode !== 'dirty removal') ? {} : { dirtyText: true }), text: newer,
        ...(removal ? { pendingRemovedAttachmentIds: ['removed'] } : {}),
        ...(mode === 'pending clear' ? { pendingClear: { reason: 'sent' as const, clearedAt: clearedAt + 1 } } : {}),
      };
      expect(writePersistedRemoteComposerDraft(ownerPrefix + sessionKey, snapshot)).toBe(true);
      response.resolve({ applied: false, revision: 7, draft: null, clearedAt });
      await pending;
      expect(activeText.get(sessionKey)).toBeNull();
      const retired = mode === 'covered' || mode === 'clock skew' || mode === 'older removal';
      const remaining = clearedText ? { ...snapshot, text: null } : snapshot;
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual(retired ? [] : [{ localKey: sessionKey, snapshot: remaining }]);
      bridge.resetForTest();
      activeText.clear();
      await createBridge().hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey)).toEqual(retired || clearedText || mode === 'other device' ? undefined : newer);
    },
  );

  it('does not resend text rejected by a newer remote tombstone after a restart', async () => {
    const sessionKey = 'remote-sess-cleared';
    const text = plainTextToComposerDocument('already sent');
    const first = createBridge();
    await first.hydrateOwner(ownerId, ownerPrefix);
    remoteInvoke.mockRejectedValue(new Error('[NOT_CONNECTED] offline'));
    await first.pushText(sessionKey, text);
    first.resetForTest();
    activeText.clear();
    const clearedAt = Date.now() + 1;
    const cleared = { sessionKey, revision: 7, draft: null, clearedAt };
    remoteInvoke.mockReset().mockImplementation(async (_, channel) =>
      channel === COMPOSER_DRAFT_GET_CHANNEL ? cleared : { ...cleared, applied: false });
    const second = createBridge();
    await second.hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(text);
    await second.syncRemoteDraft('mac-mini', sessionKey);
    await second.markRemoteDeviceReconnected('mac-mini');
    expect(remoteInvoke.mock.calls.filter(([, channel]) => channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toHaveLength(1);
    expect(activeText.get(sessionKey)).toBeNull();
    second.resetForTest();
    activeText.clear();
    await createBridge().hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toBeUndefined();
  });

  it.each([true, false])('restores an acknowledged edit once across restart, Host client %s', async hostClientMode => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode });
    const sessionKey = 'local-confirmed';
    const text = plainTextToComposerDocument('confirmed');
    const draft = { sessionKey, text: 'confirmed', richDoc: text, richDocText: 'confirmed', attachments: [], revision: 2, updatedAt: Date.now() };
    const first = createBridge();
    await first.hydrateOwner(ownerId, ownerPrefix);
    first.stageLocalTextEdit(sessionKey, text);
    localMutate.mockResolvedValue({ applied: true, draft, revision: 2 });
    await first.pushText(sessionKey, text);
    first.resetForTest();
    activeText.clear();
    localList.mockResolvedValue({ drafts: [draft], revision: 2 });
    await createBridge().hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(text);
    expect(localMutate).toHaveBeenCalledOnce();
  });

  it('flushes buffered remote typing before handling a rejected text write', async () => {
    const sessionKey = 'remote-sess-buffer';
    const original = plainTextToComposerDocument('before clear');
    const typed = plainTextToComposerDocument('new input');
    const response = Promise.withResolvers<unknown>();
    remoteInvoke.mockReturnValueOnce(response.promise);
    const flushEditor = vi.fn();
    const bridge = createBridge({ flushEditor });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    activeText.set(sessionKey, original);
    const write = bridge.pushText(sessionKey, original);
    flushEditor.mockImplementationOnce(() => {
      activeText.set(sessionKey, typed);
      pendingLocalTimerKeys.add(sessionKey);
    });
    response.resolve({ applied: false, draft: null, revision: 7, clearedAt: Date.now() + 1 });
    await write;
    expect(activeText.get(sessionKey)).toEqual(typed);
    expect(appliedCalls).not.toContainEqual(expect.objectContaining({ update: expect.objectContaining({ op: 'clear' }) }));
    pendingLocalTimerKeys.delete(sessionKey);
    await bridge.pushText(sessionKey, typed);
    expect(remoteInvoke).toHaveBeenLastCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL,
      [expect.objectContaining({ op: 'setText', text: 'new input', baseRevision: 7 })]);
  });

  async function seedMissingHandlerDraft(sessionKey: string) {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const text = plainTextToComposerDocument('fallback');
    localMutate.mockRejectedValueOnce(new Error('No handler registered'));
    const first = createBridge();
    await first.hydrateOwner(ownerId, ownerPrefix);
    first.stageLocalTextEdit(sessionKey, text);
    await first.pushText(sessionKey, text);
    first.resetForTest();
    activeText.clear();
    return text;
  }

  it.each(['quota', 'newer replay', 'equal time'])('restores the newest durable fallback after a deferred edit: %s', async mode => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'deferred-quota';
    const key = ownerPrefix + sessionKey;
    const original = plainTextToComposerDocument('original');
    const edited = plainTextToComposerDocument('edited');
    const updatedAt = Date.now() - 1000;
    expect(writePersistedComposerDraft(key, original, updatedAt)).toBe(true);
    expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
      v: 1, text: original, updatedAt, missingHostHandler: true,
    })).toBe(true);
    const bridge = createBridge({ isKnownLocalSession: () => false });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const setItem = Storage.prototype.setItem;
    const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, storageKey, value) {
      if (storageKey === 'cindy.localComposerDraftReplay.v1:' + key) throw new DOMException('quota', 'QuotaExceededError');
      setItem.call(this, storageKey, value);
    });
    try {
      bridge.stageLocalTextEdit(sessionKey, edited);
    } finally {
      quota.mockRestore();
      bridge.resetForTest();
    }
    const [saved] = readPersistedComposerDrafts(ownerPrefix);
    expect(saved.text).toEqual(edited);
    expect(readMissingHostDrafts(ownerPrefix)[0].text).toEqual(original);
    if (mode !== 'quota') expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
      v: 1, text: original, updatedAt: saved.updatedAt + (mode === 'equal time' ? 0 : 1), missingHostHandler: true,
    })).toBe(true);
    activeText.clear();
    localMutate.mockRejectedValueOnce(new Error('No handler registered'));
    localList.mockRejectedValueOnce(new Error('No handler registered'));
    await createBridge({ isKnownLocalSession: () => true }).hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(mode === 'quota' ? edited : original);
  });

  it('accepts newer Host text independently of an older legacy import without a staged edit', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'legacy-no-edit';
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, plainTextToComposerDocument('old'))).toBe(true);
    localMutate.mockRejectedValueOnce(new Error('No handler registered'));
    localList.mockResolvedValueOnce({ revision: 2, drafts: [
      { sessionKey, revision: 2, text: 'new', attachments: [], updatedAt: Date.now() + 1 },
    ] });
    await createBridge({ isKnownLocalSession: () => true }).hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(plainTextToComposerDocument('new'));
    expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
  });

  const hostImage = () => ({
    id: 'image', name: 'image.png', ext: '.png', size: 10, category: 'image' as const, mimeType: 'image/png',
    mediaUrl: 'cindy-media://blobs/' + 'e'.repeat(64) + '.png', addedAt: Date.now(),
  });

  it('protects an untouched legacy-only fallback from older Host records while applying attachments and newer Host text', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'legacy-newer-than-host';
    const now = Date.now();
    const legacyDoc = plainTextToComposerDocument('newer legacy');
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, legacyDoc, now)).toBe(true);
    const firstFile = hostImage();
    const secondFile = { ...hostImage(), id: 'image-2', name: 'image-2.png' };
    localMutate.mockRejectedValueOnce(new Error('No handler registered'));
    localList.mockResolvedValueOnce({
      revision: 2,
      drafts: [{ sessionKey, revision: 2, text: 'older host', attachments: [firstFile], updatedAt: now - 1000 }],
    });
    const bridge = createBridge({ isKnownLocalSession: () => true });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(legacyDoc);
    expect(activeAttachments.get(sessionKey)?.map(item => item.id)).toEqual([firstFile.id]);
    expect(readPersistedComposerDrafts(ownerPrefix)).toMatchObject([{ sessionId: sessionKey, text: legacyDoc }]);
    localPushCb?.({
      sessionKey,
      op: 'setText',
      revision: 3,
      updatedAt: now - 500,
      draft: { sessionKey, revision: 3, text: 'still older host', attachments: [firstFile, secondFile], updatedAt: now - 500 },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(activeText.get(sessionKey)).toEqual(legacyDoc);
    expect(activeAttachments.get(sessionKey)?.map(item => item.id)).toEqual([firstFile.id, secondFile.id]);
    localPushCb?.({
      sessionKey,
      op: 'setText',
      revision: 4,
      updatedAt: now + 1000,
      draft: { sessionKey, revision: 4, text: 'newer host', attachments: [secondFile], updatedAt: now + 1000 },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(activeText.get(sessionKey)).toEqual(plainTextToComposerDocument('newer host'));
    expect(activeAttachments.get(sessionKey)?.map(item => item.id)).toEqual([secondFile.id]);
    expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
  });

  it.each([
    'host-arbitrates-newer-legacy',
    'host-arbitrates-newer-host-text',
    'setText-also-missing-handler',
  ] as const)(
    'checks text freshness or Host arbitration before retiring failed legacy imports on attachment-bearing records: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `legacy-attachment-freshness-${mode}`;
      const now = Date.now();
      const legacyDoc = plainTextToComposerDocument('legacy-t50');
      const hostDoc = plainTextToComposerDocument(mode === 'host-arbitrates-newer-host-text' ? 'host-t80' : 'host-t20');
      const attachment = hostImage();
      expect(writePersistedComposerDraft(ownerPrefix + sessionKey, legacyDoc, now - 500)).toBe(true);
      const listedRecord: ComposerDraftRecord = {
        sessionKey,
        revision: 2,
        text: mode === 'host-arbitrates-newer-host-text' ? 'host-t80' : 'host-t20',
        attachments: [attachment],
        updatedAt: now,
      };
      localList.mockResolvedValueOnce({ revision: 2, drafts: [listedRecord] });
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'importLegacy') throw new Error('No handler registered');
        if (mode === 'setText-also-missing-handler') throw new Error('No handler registered');
        if (mutation.op === 'setText') {
          if (mode === 'host-arbitrates-newer-legacy') {
            return {
              applied: true,
              revision: 3,
              draft: {
                ...listedRecord,
                revision: 3,
                text: mutation.text,
                richDoc: mutation.richDoc,
                richDocText: mutation.text,
              },
            };
          }
          return { applied: false, revision: 2, draft: listedRecord };
        }
        return { applied: true, revision: 2, draft: listedRecord };
      });
      await createBridge({ isKnownLocalSession: () => true }).hydrateOwner(ownerId, ownerPrefix);
      expect(activeAttachments.get(sessionKey)?.map(item => item.id)).toEqual([attachment.id]);
      if (mode === 'host-arbitrates-newer-legacy') {
        expect(localMutate).toHaveBeenCalledWith(
          expect.objectContaining({ op: 'setText', sessionKey, text: 'legacy-t50', baseRevision: 0, updatedAt: now - 500 }),
          expect.anything(),
        );
        expect(activeText.get(sessionKey)).toEqual(legacyDoc);
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
      } else if (mode === 'host-arbitrates-newer-host-text') {
        expect(activeText.get(sessionKey)).toEqual(hostDoc);
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
      } else {
        expect(activeText.get(sessionKey)).toEqual(legacyDoc);
        expect(readPersistedComposerDrafts(ownerPrefix)).toMatchObject([{ sessionId: sessionKey, text: legacyDoc }]);
      }
    },
  );

  it.each(['replay-older-push', 'legacy-older-push', 'legacy-newer-push', 'edited-over-host-push'] as const)(
    'reconciles recoverable fallbacks with startup Host projections: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `startup-host-push-${mode}`;
      const now = Date.now();
      const savedDoc = plainTextToComposerDocument('saved fallback');
      const hostDoc = plainTextToComposerDocument('host push text');
      const editedDoc = plainTextToComposerDocument('user edited');
      const file = hostImage();
      if (mode.startsWith('legacy')) {
        expect(writePersistedComposerDraft(ownerPrefix + sessionKey, savedDoc, now)).toBe(true);
        localMutate.mockRejectedValueOnce(new Error('No handler registered'));
      } else {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + sessionKey, {
          v: 1, text: savedDoc, updatedAt: now, missingHostHandler: true,
        })).toBe(true);
      }
      const list = Promise.withResolvers<unknown>();
      localList.mockReturnValueOnce(list.promise);
      const bridge = createBridge({ isKnownLocalSession: () => true });
      const hydration = bridge.hydrateOwner(ownerId, ownerPrefix);
      await Promise.resolve();
      const pushUpdatedAt = mode === 'legacy-newer-push' ? now + 1000 : now - 1000;
      const pushedRecord = {
        sessionKey,
        revision: 3,
        text: 'host push text',
        attachments: [file],
        updatedAt: pushUpdatedAt,
      };
      localPushCb?.({
        sessionKey,
        op: 'setText',
        revision: 3,
        updatedAt: pushUpdatedAt,
        draft: pushedRecord,
      }, { dataOwnerId: ownerId, ownerGeneration: 1 });
      expect(activeText.get(sessionKey)).toEqual(hostDoc);
      if (mode === 'edited-over-host-push') {
        activeText.set(sessionKey, editedDoc);
        bridge.stageLocalTextEdit(sessionKey, editedDoc);
      }
      if (mode === 'legacy-newer-push') {
        list.reject(new Error('No handler registered'));
      } else {
        list.resolve({ revision: 3, drafts: [pushedRecord] });
      }
      await hydration;
      if (mode === 'edited-over-host-push') {
        expect(activeText.get(sessionKey)).toEqual(editedDoc);
      } else if (mode === 'legacy-newer-push') {
        expect(activeText.get(sessionKey)).toEqual(hostDoc);
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
      } else {
        expect(activeText.get(sessionKey)).toEqual(savedDoc);
        expect(activeAttachments.get(sessionKey)?.map(item => item.id)).toEqual([file.id]);
      }
    },
  );

  it.each(['before-resolve', 'after-resolve'] as const)(
    'protects recovered replay text from early remote attachment pushes (%s)',
    async timing => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `pre-ownership-remote-attachment-${timing}`;
      const now = Date.now();
      const recovered = plainTextToComposerDocument('recovered unsent edit');
      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + sessionKey, {
        v: 1, text: recovered, updatedAt: now, missingHostHandler: true,
      })).toBe(true);
      localList.mockResolvedValueOnce({ revision: 1, drafts: [] });
      let device: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: () => device,
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey)).toEqual(recovered);

      const file = hostImage();
      const pushRecord = {
        sessionKey,
        revision: 5,
        text: 'older remote text',
        attachments: [file],
        updatedAt: now + 5000,
      };
      if (timing === 'after-resolve') device = 'mac-mini';
      remotePushCb?.({
        deviceId: 'mac-mini',
        channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
        payload: {
          sessionKey,
          op: 'addAttachment',
          revision: 5,
          updatedAt: now + 5000,
          draft: pushRecord,
        },
      });
      expect(activeText.get(sessionKey)).toEqual(recovered);

      if (timing === 'before-resolve') {
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
        expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{ sessionId: sessionKey, text: recovered }]);
        device = 'mac-mini';
        bridge.resumeLegacyDrafts();
      }
      expect(activeText.get(sessionKey)).toEqual(recovered);
      expect(activeAttachments.get(sessionKey)?.map(item => item.id)).toEqual([file.id]);
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toMatchObject([
        { localKey: sessionKey, snapshot: { deviceId: 'mac-mini', text: recovered, dirtyText: true } },
      ]);

      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
          const mutation = args[0] as ComposerDraftMutation;
          return {
            applied: true,
            revision: 6,
            draft: {
              sessionKey,
              revision: 6,
              text: mutation.op === 'setText' ? mutation.text : '',
              richDoc: mutation.op === 'setText' ? mutation.richDoc : null,
              richDocText: mutation.op === 'setText' ? mutation.text : undefined,
              attachments: [file],
              updatedAt: now + 6000,
            },
          };
        }
        return {
          revision: 6,
          draft: {
            sessionKey,
            revision: 6,
            text: 'recovered unsent edit',
            richDoc: recovered,
            richDocText: 'recovered unsent edit',
            attachments: [file],
            updatedAt: now + 6000,
          },
        };
      });
      await bridge.syncRemoteDraft('mac-mini', sessionKey);
      expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
        expect.objectContaining({
          op: 'setText',
          sessionKey,
          text: 'recovered unsent edit',
          baseRevision: 0,
        }),
      ]);
      expect(activeText.get(sessionKey)).toEqual(recovered);
      expect(activeAttachments.get(sessionKey)?.map(item => item.id)).toEqual([file.id]);
    },
  );

  it.each([
    'covering-replay',
    'covering-then-fresh-setText',
    'older-clear-preserves-newer-replay',
    'foreign-device-clear-ignored',
    'covering-legacy',
  ] as const)(
    'reconciles pre-ownership remote clears before handoff: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `pre-ownership-clear-${mode}`;
      const now = Date.now();
      const saved = plainTextToComposerDocument('saved before clear');
      const fresh = plainTextToComposerDocument('fresh remote draft');
      if (mode === 'covering-legacy') {
        expect(writePersistedComposerDraft(ownerPrefix + sessionKey, saved, now)).toBe(true);
      } else {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + sessionKey, {
          v: 1, text: saved, updatedAt: now, missingHostHandler: true,
        })).toBe(true);
      }
      localList.mockResolvedValueOnce({ revision: 1, drafts: [] });
      let device: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: () => device,
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      if (mode !== 'covering-legacy') expect(activeText.get(sessionKey)).toEqual(saved);

      const pushDevice = mode === 'foreign-device-clear-ignored' ? 'other-device' : 'mac-mini';
      const clearedAt = mode === 'older-clear-preserves-newer-replay' ? now - 1000 : now + 1000;
      remotePushCb?.({
        deviceId: pushDevice,
        channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
        payload: {
          sessionKey,
          op: 'clear',
          draft: null,
          revision: 7,
          updatedAt: clearedAt,
          clearedAt,
        },
      });
      if (mode === 'covering-then-fresh-setText') {
        remotePushCb?.({
          deviceId: 'mac-mini',
          channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
          payload: {
            sessionKey,
            op: 'setText',
            revision: 8,
            updatedAt: now + 2000,
            draft: {
              sessionKey,
              revision: 8,
              text: 'fresh remote draft',
              richDoc: fresh,
              richDocText: 'fresh remote draft',
              attachments: [],
              updatedAt: now + 2000,
            },
          },
        });
      }

      device = 'mac-mini';
      bridge.resumeLegacyDrafts();

      if (mode === 'covering-replay' || mode === 'covering-legacy') {
        expect(activeText.get(sessionKey)).toBeNull();
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
        remoteInvoke.mockResolvedValueOnce({ revision: 7, draft: null, clearedAt });
        await bridge.syncRemoteDraft('mac-mini', sessionKey);
        expect(remoteInvoke).not.toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, expect.anything());
      } else if (mode === 'covering-then-fresh-setText') {
        expect(activeText.get(sessionKey)).toEqual(fresh);
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      } else {
        expect(activeText.get(sessionKey)).toEqual(saved);
        remoteInvoke.mockResolvedValueOnce({
          applied: true,
          revision: 8,
          draft: {
            sessionKey,
            revision: 8,
            text: 'saved before clear',
            richDoc: saved,
            richDocText: 'saved before clear',
            attachments: [],
            updatedAt: now + 3000,
          },
        });
        remoteInvoke.mockResolvedValueOnce({
          revision: 8,
          draft: {
            sessionKey,
            revision: 8,
            text: 'saved before clear',
            richDoc: saved,
            richDocText: 'saved before clear',
            attachments: [],
            updatedAt: now + 3000,
          },
        });
        await bridge.syncRemoteDraft('mac-mini', sessionKey);
        expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
          expect.objectContaining({
            op: 'setText',
            sessionKey,
            text: 'saved before clear',
            ...(mode === 'older-clear-preserves-newer-replay' ? { baseRevision: 7 } : {}),
          }),
        ]);
      }
    },
  );

  it.each([
    'higher-rev-snapshot-preserved',
    'higher-rev-snapshot-with-newer-replay-preserved',
    'covered-rev-snapshot-retired',
  ] as const)(
    'requires deferred remote clears to cover snapshot revisions despite clock skew: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `pre-ownership-clear-rev-${mode}`;
      const now = Date.now();
      const snapshotDoc = plainTextToComposerDocument('unsent rev 10');
      const replayDoc = plainTextToComposerDocument('newer replay edit');
      const snapshotRevision = mode === 'covered-rev-snapshot-retired' ? 7 : 10;
      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + sessionKey, {
        v: 1,
        text: replayDoc,
        updatedAt: mode === 'higher-rev-snapshot-with-newer-replay-preserved' ? now + 500 : now - 500,
        missingHostHandler: true,
      })).toBe(true);
      expect(writePersistedRemoteComposerDraft(ownerPrefix + sessionKey, {
        v: 1,
        deviceId: 'mac-mini',
        sessionKey,
        text: snapshotDoc,
        updatedAt: now,
        revision: snapshotRevision,
        dirtyText: true,
      })).toBe(true);
      localList.mockResolvedValueOnce({ revision: 1, drafts: [] });
      let device: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: () => device,
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);

      const clearedAt = now + 10_000;
      remotePushCb?.({
        deviceId: 'mac-mini',
        channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
        payload: {
          sessionKey,
          op: 'clear',
          draft: null,
          revision: 7,
          updatedAt: clearedAt,
          clearedAt,
        },
      });

      device = 'mac-mini';
      bridge.resumeLegacyDrafts();

      if (mode === 'covered-rev-snapshot-retired') {
        expect(activeText.get(sessionKey)).toBeNull();
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
        remoteInvoke.mockResolvedValueOnce({ revision: 7, draft: null, clearedAt });
        await bridge.syncRemoteDraft('mac-mini', sessionKey);
        expect(remoteInvoke).not.toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, expect.anything());
        return;
      }

      const expectedDoc = mode === 'higher-rev-snapshot-with-newer-replay-preserved' ? replayDoc : snapshotDoc;
      const expectedText = mode === 'higher-rev-snapshot-with-newer-replay-preserved'
        ? 'newer replay edit'
        : 'unsent rev 10';
      expect(activeText.get(sessionKey)).toEqual(expectedDoc);
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toMatchObject([
        {
          localKey: sessionKey,
          snapshot: {
            deviceId: 'mac-mini',
            sessionKey,
            text: expectedDoc,
            revision: 10,
            dirtyText: true,
          },
        },
      ]);

      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
          const mutation = args[0] as ComposerDraftMutation;
          return {
            applied: true,
            revision: 11,
            draft: {
              sessionKey,
              revision: 11,
              text: mutation.op === 'setText' ? mutation.text : '',
              richDoc: mutation.op === 'setText' ? mutation.richDoc : null,
              richDocText: mutation.op === 'setText' ? mutation.text : undefined,
              attachments: [],
              updatedAt: now + 12_000,
            },
          };
        }
        return {
          revision: 11,
          draft: {
            sessionKey,
            revision: 11,
            text: expectedText,
            richDoc: expectedDoc,
            richDocText: expectedText,
            attachments: [],
            updatedAt: now + 12_000,
          },
        };
      });
      await bridge.syncRemoteDraft('mac-mini', sessionKey);
      expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
        expect.objectContaining({
          op: 'setText',
          sessionKey,
          text: expectedText,
          baseRevision: 10,
        }),
      ]);
      expect(activeText.get(sessionKey)).toEqual(expectedDoc);
    },
  );

  it.each([
    'local-manual',
    'remote-sent',
    'local-edited-then-clear',
    'other-window-newer',
    'other-window-same-timestamp',
  ] as const)(
    'retires a clock-rolled-back displayed replay on explicit clear: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `clock-rollback-clear-${mode}`;
      const futureAt = Date.now() + 60_000;
      const displayed = plainTextToComposerDocument('clock-rolled-back draft');
      const otherWindowDoc = plainTextToComposerDocument('newer from other window');
      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + sessionKey, {
        v: 1, text: displayed, updatedAt: futureAt, missingHostHandler: true,
      })).toBe(true);
      localList.mockRejectedValueOnce(new Error('No handler registered'));
      let device: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: () => mode !== 'remote-sent',
        resolveRemoteSessionDeviceId: () => device,
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey)).toEqual(displayed);

      if (mode === 'local-edited-then-clear') {
        const edited = plainTextToComposerDocument('edited after rollback');
        activeText.set(sessionKey, edited);
        bridge.stageLocalTextEdit(sessionKey, edited);
      }
      const replaced = mode === 'other-window-newer' || mode === 'other-window-same-timestamp';
      if (replaced) {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + sessionKey, {
          v: 1, text: otherWindowDoc, updatedAt: mode === 'other-window-newer' ? futureAt + 10_000 : futureAt,
          missingHostHandler: true,
        })).toBe(true);
      }
      if (mode === 'remote-sent') {
        device = 'mac-mini';
        remoteInvoke.mockResolvedValueOnce({ applied: true, draft: null, revision: 3, clearedAt: Date.now() });
      } else {
        localMutate.mockResolvedValueOnce({ applied: true, draft: null, revision: 3, clearedAt: Date.now() });
      }

      activeText.set(sessionKey, null);
      await bridge.pushClear(sessionKey, mode === 'remote-sent' ? 'sent' : 'manual');

      bridge.resetForTest();
      activeText.clear();
      device = null;
      localList.mockRejectedValueOnce(new Error('No handler registered'));
      await createBridge({
        isKnownLocalSession: () => mode !== 'remote-sent',
        resolveRemoteSessionDeviceId: () => device,
      }).hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey)).toEqual(replaced ? otherWindowDoc : undefined);
    },
  );

  it.each([
    'covering-replay',
    'covering-legacy',
    'older-tombstone-preserves-newer-replay',
    'post-ownership-push',
  ] as const)(
    'normalizes empty-text remote tombstones across pre- and post-ownership flows: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `remote-empty-tombstone-${mode}`;
      const now = Date.now();
      const saved = plainTextToComposerDocument('saved before empty deletion');
      if (mode === 'covering-legacy') {
        expect(writePersistedComposerDraft(ownerPrefix + sessionKey, saved, now)).toBe(true);
      } else {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + sessionKey, {
          v: 1, text: saved, updatedAt: now, missingHostHandler: true,
        })).toBe(true);
      }
      localList.mockResolvedValueOnce({ revision: 1, drafts: [] });
      let device: string | null = null;
      const bridge = createBridge({
        ...(mode === 'post-ownership-push' ? {} : { isKnownLocalSession: () => false }),
        resolveRemoteSessionDeviceId: () => device,
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      if (mode !== 'covering-legacy') expect(activeText.get(sessionKey)).toEqual(saved);

      const clearedAt = mode === 'older-tombstone-preserves-newer-replay' ? now - 1000 : now + 1000;
      if (mode === 'post-ownership-push') {
        device = 'mac-mini';
      }
      remotePushCb?.({
        deviceId: 'mac-mini',
        channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
        payload: {
          sessionKey,
          op: 'setText',
          draft: null,
          revision: 7,
          updatedAt: clearedAt,
          clearedAt,
        },
      });
      if (mode !== 'post-ownership-push') {
        device = 'mac-mini';
        bridge.resumeLegacyDrafts();
      }

      if (mode === 'older-tombstone-preserves-newer-replay') {
        expect(activeText.get(sessionKey)).toEqual(saved);
        const remoteDraft = {
          sessionKey,
          revision: 8,
          text: 'saved before empty deletion',
          richDoc: saved,
          richDocText: 'saved before empty deletion',
          attachments: [],
          updatedAt: now + 2000,
        };
        remoteInvoke.mockResolvedValueOnce({ applied: true, revision: 8, draft: remoteDraft });
        remoteInvoke.mockResolvedValueOnce({ revision: 8, draft: remoteDraft });
        await bridge.syncRemoteDraft('mac-mini', sessionKey);
        expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
          expect.objectContaining({
            op: 'setText',
            sessionKey,
            text: 'saved before empty deletion',
            baseRevision: 7,
          }),
        ]);
        return;
      }

      expect(activeText.get(sessionKey)).toBeNull();
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
      remoteInvoke.mockResolvedValueOnce({ revision: 7, draft: null, clearedAt });
      await bridge.syncRemoteDraft('mac-mini', sessionKey);
      expect(remoteInvoke).not.toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, expect.anything());
    },
  );

  it.each([
    'replay-resolved-before-get-reply',
    'legacy-resolved-before-get-reply',
    'replay-resumed-during-in-flight-get',
    'older-get-tombstone-preserves-newer-replay',
  ] as const)(
    'reconciles remote GET tombstones before completing ownership handoff: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `remote-get-tombstone-${mode}`;
      const now = Date.now();
      const saved = plainTextToComposerDocument('saved before remote get tombstone');
      if (mode === 'legacy-resolved-before-get-reply') {
        expect(writePersistedComposerDraft(ownerPrefix + sessionKey, saved, now)).toBe(true);
      } else {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + sessionKey, {
          v: 1, text: saved, updatedAt: now, missingHostHandler: true,
        })).toBe(true);
      }
      localList.mockResolvedValueOnce({ revision: 1, drafts: [] });
      let device: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: () => device,
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      if (mode !== 'legacy-resolved-before-get-reply') expect(activeText.get(sessionKey)).toEqual(saved);

      const pendingGet = Promise.withResolvers<unknown>();
      remoteInvoke.mockReturnValueOnce(pendingGet.promise);
      const syncPromise = bridge.syncRemoteDraft('mac-mini', sessionKey);
      await vi.waitFor(() => {
        expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]);
      });

      device = 'mac-mini';
      if (mode === 'replay-resumed-during-in-flight-get') {
        bridge.resumeLegacyDrafts();
      }
      const clearedAt = mode === 'older-get-tombstone-preserves-newer-replay' ? now - 1000 : now + 1000;
      pendingGet.resolve({ sessionKey, revision: 7, draft: null, clearedAt });
      await syncPromise;

      if (mode === 'older-get-tombstone-preserves-newer-replay') {
        expect(activeText.get(sessionKey)).toEqual(saved);
        const remoteDraft = {
          sessionKey,
          revision: 8,
          text: 'saved before remote get tombstone',
          richDoc: saved,
          richDocText: 'saved before remote get tombstone',
          attachments: [],
          updatedAt: now + 2000,
        };
        remoteInvoke.mockResolvedValueOnce({ applied: true, revision: 8, draft: remoteDraft });
        remoteInvoke.mockResolvedValueOnce({ sessionKey, revision: 8, draft: remoteDraft });
        await bridge.syncRemoteDraft('mac-mini', sessionKey);
        expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
          expect.objectContaining({
            op: 'setText',
            sessionKey,
            text: 'saved before remote get tombstone',
            baseRevision: 7,
          }),
        ]);
        return;
      }

      expect(activeText.get(sessionKey)).toBeNull();
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
      remoteInvoke.mockResolvedValueOnce({ sessionKey, revision: 7, draft: null, clearedAt });
      await bridge.syncRemoteDraft('mac-mini', sessionKey);
      expect(remoteInvoke).not.toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, expect.anything());
    },
  );

  it.each([
    'resolves-remote',
    'resolves-remote-already-synced',
    'resolves-local',
  ] as const)(
    'retains oversized pending-legacy edits across local acknowledgements: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `oversized-pending-legacy-${mode}`;
      const oldLegacy = plainTextToComposerDocument('old legacy text');
      const oversizedText = 'x'.repeat(COMPOSER_DRAFT_MAX_BYTES / 2);
      const oversizedDoc = plainTextToComposerDocument(oversizedText);
      const startedAt = Date.now() - 5000;
      expect(writePersistedComposerDraft(ownerPrefix + sessionKey, oldLegacy, startedAt)).toBe(true);
      localList.mockResolvedValueOnce({ revision: 1, drafts: [] });
      let local = false;
      let device: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: () => local,
        resolveRemoteSessionDeviceId: () => device,
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);

      activeText.set(sessionKey, oversizedDoc);
      bridge.stageLocalTextEdit(sessionKey, oversizedDoc);
      expect(readPersistedComposerDrafts(ownerPrefix)).toMatchObject([{ sessionId: sessionKey, text: oldLegacy }]);
      expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{ sessionId: sessionKey, text: oversizedDoc }]);

      localMutate.mockResolvedValueOnce({
        applied: true,
        revision: 2,
        draft: {
          sessionKey,
          revision: 2,
          text: oversizedText,
          richDoc: oversizedDoc,
          richDocText: oversizedText,
          attachments: [],
          updatedAt: Date.now(),
        },
      });
      await bridge.pushText(sessionKey, oversizedDoc);
      if (mode === 'resolves-remote-already-synced') {
        await bridge.pushText(sessionKey, oversizedDoc);
      }
      expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{ sessionId: sessionKey, text: oversizedDoc }]);

      if (mode === 'resolves-local') {
        local = true;
        localMutate.mockResolvedValueOnce({ applied: true, revision: 2, draft: null });
        localList.mockResolvedValueOnce({ revision: 2, drafts: [] });
        bridge.resumeLegacyDrafts();
        await vi.waitFor(() => {
          expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
          expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
        });
        return;
      }

      device = 'mac-mini';
      bridge.resumeLegacyDrafts();
      const remoteDraft = {
        sessionKey,
        revision: 3,
        text: oversizedText,
        richDoc: oversizedDoc,
        richDocText: oversizedText,
        attachments: [],
        updatedAt: Date.now() + 1000,
      };
      remoteInvoke.mockResolvedValueOnce({ applied: true, revision: 3, draft: remoteDraft });
      remoteInvoke.mockResolvedValueOnce({ sessionKey, revision: 3, draft: remoteDraft });
      await bridge.syncRemoteDraft('mac-mini', sessionKey);

      expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
        expect.objectContaining({
          op: 'setText',
          sessionKey,
          text: oversizedText,
        }),
      ]);
      expect(activeText.get(sessionKey)).toEqual(oversizedDoc);
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
    },
  );

  it.each([
    'retires-older-replay',
    'quota-replay-during-deferred-edit',
    'preserves-newer-replay',
    'preserves-newer-replay-missing-handler',
  ] as const)(
    'reconciles marked replays with successful local legacy imports: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `legacy-import-replay-reconcile-${mode}`;
      const key = ownerPrefix + sessionKey;
      const now = Date.now();
      const olderText = plainTextToComposerDocument('older replay text');
      const newerText = plainTextToComposerDocument('newer legacy text');
      const newerRecoveryText = plainTextToComposerDocument('newer recovery text');

      if (mode === 'quota-replay-during-deferred-edit') {
        expect(writePersistedComposerDraft(key, olderText, now - 5000)).toBe(true);
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1, text: olderText, updatedAt: now - 4000, missingHostHandler: true,
        })).toBe(true);
        localList.mockResolvedValueOnce({ revision: 1, drafts: [] });
        let local = false;
        const bridge = createBridge({ isKnownLocalSession: () => local });
        await bridge.hydrateOwner(ownerId, ownerPrefix);

        const setItem = Storage.prototype.setItem;
        const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, storageKey, value) {
          if (storageKey === `cindy.localComposerDraftReplay.v1:${key}`) {
            throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
          }
          setItem.call(this, storageKey, value);
        });
        try {
          activeText.set(sessionKey, newerText);
          bridge.stageLocalTextEdit(sessionKey, newerText);
        } finally {
          quota.mockRestore();
        }
        bridge.resetForTest();
        activeText.clear();

        localMutate.mockResolvedValueOnce({ applied: true, revision: 2, draft: null });
        localList.mockResolvedValueOnce({
          revision: 2,
          drafts: [{
            sessionKey,
            text: 'newer legacy text',
            richDoc: newerText,
            richDocText: 'newer legacy text',
            attachments: [],
            revision: 2,
            updatedAt: now + 1000,
          }],
        });
        local = true;
        const reopened = createBridge({ isKnownLocalSession: () => local });
        await reopened.hydrateOwner(ownerId, ownerPrefix);
        expect(activeText.get(sessionKey)).toEqual(newerText);
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
        return;
      }

      if (mode === 'retires-older-replay') {
        expect(writePersistedComposerDraft(key, newerText, now)).toBe(true);
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1, text: olderText, updatedAt: now - 5000, missingHostHandler: true,
        })).toBe(true);
        localMutate.mockResolvedValueOnce({ applied: true, revision: 2, draft: null });
        localList.mockResolvedValueOnce({
          revision: 2,
          drafts: [{
            sessionKey,
            text: 'newer legacy text',
            richDoc: newerText,
            richDocText: 'newer legacy text',
            attachments: [],
            revision: 2,
            updatedAt: now,
          }],
        });
        const bridge = createBridge({ isKnownLocalSession: () => true });
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        expect(activeText.get(sessionKey)).toEqual(newerText);
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
        return;
      }

      expect(writePersistedComposerDraft(key, olderText, now - 5000)).toBe(true);
      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1, text: newerRecoveryText, updatedAt: now, missingHostHandler: true,
      })).toBe(true);
      localMutate.mockResolvedValueOnce({ applied: true, revision: 2, draft: null });
      if (mode === 'preserves-newer-replay-missing-handler') {
        localMutate.mockRejectedValueOnce(new Error('No handler registered'));
      }
      localList.mockResolvedValueOnce({
        revision: 2,
        drafts: [{
          sessionKey,
          text: 'older replay text',
          richDoc: olderText,
          richDocText: 'older replay text',
          attachments: [],
          revision: 2,
          updatedAt: now - 5000,
        }],
      });
      const bridge = createBridge({ isKnownLocalSession: () => true });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey)).toEqual(newerRecoveryText);
      expect(localMutate).toHaveBeenCalledWith(
        expect.objectContaining({ op: 'setText', sessionKey, text: 'newer recovery text', baseRevision: 0 }),
        expect.anything(),
      );
      if (mode === 'preserves-newer-replay-missing-handler') {
        expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{ sessionId: sessionKey, text: newerRecoveryText }]);
      } else {
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      }
      expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
    },
  );

  it.each([
    'merge', 'older-replay', 'retyped-replay', 'concurrent-text', 'concurrent-clear', 'missing-handler', 'transient-retry',
  ] as const)(
    'reconciles deferred legacy text skipped by an attachment-only Host record: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `legacy-attachment-only-${mode}`;
      const key = ownerPrefix + sessionKey;
      const legacyUpdatedAt = Date.now() - 5000;
      const legacyText = plainTextToComposerDocument('unsent deferred text');
      const newerHostText = plainTextToComposerDocument('newer host text');
      const mediaUrl = `cindy-media://blobs/${'a'.repeat(64)}.png`;
      const attachment: AttachedFile = {
        id: `att-${mode}`,
        name: 'spec.png',
        path: mediaUrl,
        ext: '.png',
        size: 256,
        category: 'image',
        mimeType: 'image/png',
        url: mediaUrl,
      };
      expect(writePersistedComposerDraft(key, legacyText, legacyUpdatedAt)).toBe(true);

      const olderReplay = plainTextToComposerDocument('older replay text');
      const hasReplay = mode === 'older-replay' || mode === 'retyped-replay';
      if (hasReplay) {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1, text: olderReplay, updatedAt: legacyUpdatedAt - 1000, missingHostHandler: true,
        })).toBe(true);
      }

      let hostRecord: ComposerDraftRecord | null = null;
      let hostRevision = 0;
      let hostClearedAt: number | undefined;
      let setTextAttempts = 0;

      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'addAttachment' && mutation.sessionKey === sessionKey) {
          hostRevision += 1;
          const added = {
            id: mutation.attachment.id,
            name: mutation.attachment.name,
            mimeType: mutation.attachment.mimeType,
            size: mutation.attachment.size,
            ext: mutation.attachment.ext,
            category: mutation.attachment.category,
            mediaUrl: mutation.attachment.mediaUrl,
            addedAt: legacyUpdatedAt + 1000,
          };
          hostRecord = {
            sessionKey,
            text: hostRecord?.text ?? '',
            ...(hostRecord?.richDoc
              ? { richDoc: hostRecord.richDoc, richDocText: hostRecord.richDocText }
              : {}),
            attachments: [...(hostRecord?.attachments ?? []), added],
            revision: hostRevision,
            updatedAt: legacyUpdatedAt + 1000,
          };
          return { applied: true, revision: hostRevision, draft: hostRecord, attachment: added };
        }
        if (mutation.op === 'importLegacy') {
          let changed = false;
          for (const entry of mutation.entries) {
            if (entry.sessionKey !== sessionKey) continue;
            if (hostRecord) continue;
            hostRevision += 1;
            hostRecord = {
              sessionKey,
              text: entry.text,
              ...(entry.richDoc ? { richDoc: entry.richDoc, richDocText: entry.text } : {}),
              attachments: [],
              revision: hostRevision,
              updatedAt: entry.updatedAt,
            };
            changed = true;
          }
          return { applied: changed, draft: null, revision: hostRevision };
        }
        if (mutation.op === 'setText' && mutation.sessionKey === sessionKey) {
          setTextAttempts += 1;
          if (mode === 'missing-handler') {
            throw new Error("No handler registered for 'composer-draft:mutate'");
          }
          if (mode === 'transient-retry' && setTextAttempts === 1) {
            throw new Error('temporary host write failure');
          }
          if (mode === 'concurrent-text') {
            hostRevision += 1;
            hostRecord = {
              ...(hostRecord ?? { sessionKey, attachments: [] }),
              text: 'newer host text',
              richDoc: newerHostText,
              richDocText: 'newer host text',
              revision: hostRevision,
              updatedAt: legacyUpdatedAt + 3000,
            };
            return { applied: false, draft: hostRecord, revision: hostRevision };
          }
          if (mode === 'concurrent-clear') {
            hostRevision += 1;
            hostRecord = null;
            hostClearedAt = legacyUpdatedAt + 3000;
            return { applied: false, draft: null, revision: hostRevision, clearedAt: hostClearedAt };
          }
          hostRevision += 1;
          hostRecord = {
            ...(hostRecord ?? { sessionKey, attachments: [] }),
            text: mutation.text,
            ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
            revision: hostRevision,
            updatedAt: Math.max(hostRecord?.updatedAt ?? 0, mutation.updatedAt ?? 0) + 1,
          };
          return { applied: true, draft: hostRecord, revision: hostRevision };
        }
        return { applied: true, draft: null, revision: hostRevision };
      });
      localList.mockImplementation(async () => ({
        revision: hostRevision,
        drafts: hostRecord ? [hostRecord] : [],
        clearedBySessionKey: hostClearedAt !== undefined ? { [sessionKey]: hostClearedAt } : {},
      }));

      let local = false;
      const bridge = createBridge({ isKnownLocalSession: () => local });
      await bridge.hydrateOwner(ownerId, ownerPrefix);

      if (hasReplay) expect(activeText.get(sessionKey)).toEqual(olderReplay);
      activeAttachments.set(sessionKey, [attachment]);
      await bridge.syncAttachmentDiff(sessionKey, [attachment]);
      expect(hostRecord).toMatchObject({ sessionKey, text: '', attachments: [expect.objectContaining({ id: attachment.id })] });

      local = true;
      if (mode === 'retyped-replay') {
        localList.mockImplementationOnce(async () => {
          bridge.stageLocalTextEdit(sessionKey, olderReplay);
          return { revision: hostRevision, drafts: hostRecord ? [hostRecord] : [] };
        });
        bridge.resumeLegacyDrafts();
        await vi.waitFor(() => expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]));
        expect(setTextAttempts).toBe(0);
        expect(activeText.get(sessionKey)).toEqual(olderReplay);
        return;
      }
      bridge.resumeLegacyDrafts();
      await vi.waitFor(() => {
        expect(setTextAttempts).toBe(1);
      });
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(localMutate).toHaveBeenCalledWith(
        expect.objectContaining({
          op: 'setText',
          sessionKey,
          text: 'unsent deferred text',
          baseRevision: 0,
          updatedAt: legacyUpdatedAt,
        }),
        { dataOwnerId: ownerId, ownerGeneration: 1 },
      );

      if (mode === 'merge' || mode === 'older-replay') {
        expect(hostRecord).toMatchObject({
          sessionKey,
          text: 'unsent deferred text',
          attachments: [expect.objectContaining({ id: attachment.id })],
        });
        expect(activeText.get(sessionKey)).toEqual(legacyText);
        expect(activeAttachments.get(sessionKey)?.map(file => file.id)).toEqual([attachment.id]);
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
        return;
      }

      if (mode === 'concurrent-text') {
        expect(activeText.get(sessionKey)).toEqual(newerHostText);
        expect(activeAttachments.get(sessionKey)?.map(file => file.id)).toEqual([attachment.id]);
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
        return;
      }

      if (mode === 'concurrent-clear') {
        expect(activeText.get(sessionKey)).toBeUndefined();
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
        return;
      }

      if (mode === 'missing-handler') {
        expect(activeText.get(sessionKey)).toEqual(legacyText);
        expect(activeAttachments.get(sessionKey)?.map(file => file.id)).toEqual([attachment.id]);
        expect(readPersistedComposerDrafts(ownerPrefix)).toMatchObject([{ sessionId: sessionKey, text: legacyText }]);
        return;
      }

      expect(readPersistedComposerDrafts(ownerPrefix)).toMatchObject([{ sessionId: sessionKey, text: legacyText }]);
      bridge.resumeLegacyDrafts();
      await vi.waitFor(() => {
        expect(setTextAttempts).toBe(2);
      });
      await vi.waitFor(() => {
        expect(activeText.get(sessionKey)).toEqual(legacyText);
      });
      expect(hostRecord).toMatchObject({
        sessionKey,
        text: 'unsent deferred text',
        attachments: [expect.objectContaining({ id: attachment.id })],
      });
      expect(activeAttachments.get(sessionKey)?.map(file => file.id)).toEqual([attachment.id]);
      expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
    },
  );

  it('preserves a pre-existing Host text deletion with retained attachments and retires stale legacy text', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'legacy-before-host-text-deletion';
    const deletedAt = Date.now() - 1000;
    const savedAt = deletedAt - 2000;
    const text = plainTextToComposerDocument('obsolete body');
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, text, savedAt)).toBe(true);
    const draft: ComposerDraftRecord = {
      sessionKey,
      text: '',
      revision: 3,
      updatedAt: deletedAt,
      attachments: [{
        id: 'retained', name: 'shot.png', mimeType: 'image/png', size: 128, ext: '.png',
        category: 'image', mediaUrl: `cindy-media://blobs/${'b'.repeat(64)}.png`, addedAt: deletedAt - 1000,
      }],
    };
    localList.mockResolvedValue({ revision: draft.revision, drafts: [draft], clearedBySessionKey: {} });
    localMutate.mockResolvedValue({ applied: false, revision: draft.revision, draft });

    const bridge = createBridge({ isKnownLocalSession: () => true });
    await bridge.hydrateOwner(ownerId, ownerPrefix);

    expect(localMutate).toHaveBeenCalledWith(
      expect.objectContaining({ op: 'setText', sessionKey, baseRevision: 0, updatedAt: savedAt }),
      { dataOwnerId: ownerId, ownerGeneration: 1 },
    );
    expect(activeText.get(sessionKey) ?? null).toBeNull();
    expect(activeAttachments.get(sessionKey)?.map(file => file.id)).toEqual(['retained']);
    expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
  });

  it('reconciles adopted scoped peer text skipped by an attachment-only Host record', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'scoped-peer-attachment-only';
    const key = ownerPrefix + sessionKey;
    const peerUpdatedAt = Date.now() - 4000;
    const peerText = plainTextToComposerDocument('peer unsent text');
    const mediaUrl = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    expect(writePersistedRemoteComposerDraft(key, {
      v: 1,
      deviceId: sharedTaskHostPeer('shared-task-1', 'mac-mini'),
      sessionKey,
      text: peerText,
      dirtyText: true,
      revision: 1,
      updatedAt: peerUpdatedAt,
    })).toBe(true);

    let hostRecord: ComposerDraftRecord = {
      sessionKey,
      text: '',
      attachments: [{
        id: 'peer-att-1',
        name: 'shot.png',
        mimeType: 'image/png',
        size: 128,
        ext: '.png',
        category: 'image',
        mediaUrl,
        addedAt: peerUpdatedAt + 1000,
      }],
      revision: 2,
      updatedAt: peerUpdatedAt + 1000,
    };
    localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
      if (mutation.op === 'importLegacy') {
        return { applied: false, draft: null, revision: hostRecord.revision };
      }
      if (mutation.op === 'setText' && mutation.sessionKey === sessionKey) {
        hostRecord = {
          ...hostRecord,
          text: mutation.text,
          ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
          revision: hostRecord.revision + 1,
          updatedAt: hostRecord.updatedAt + 1,
        };
        return { applied: true, draft: hostRecord, revision: hostRecord.revision };
      }
      return { applied: true, draft: null, revision: hostRecord.revision };
    });
    localList.mockImplementation(async () => ({
      revision: hostRecord.revision,
      drafts: [hostRecord],
      clearedBySessionKey: {},
    }));

    const bridge = createBridge({ isKnownLocalSession: () => true });
    await bridge.hydrateOwner(ownerId, ownerPrefix);

    expect(hostRecord).toMatchObject({
      sessionKey,
      text: 'peer unsent text',
      attachments: [expect.objectContaining({ id: 'peer-att-1' })],
    });
    expect(activeText.get(sessionKey)).toEqual(peerText);
    expect(activeAttachments.get(sessionKey)?.map(file => file.id)).toEqual(['peer-att-1']);
    expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
  });

  it('suppresses and retires scoped peer recovery when an explicit clear runs before post-import list fails', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'scoped-peer-clear-before-list-fails';
    const key = ownerPrefix + sessionKey;
    const peerUpdatedAt = Date.now() - 4000;
    const peerText = plainTextToComposerDocument('peer text before clear');
    expect(writePersistedRemoteComposerDraft(key, {
      v: 1,
      deviceId: sharedTaskHostPeer('shared-task-1', 'mac-mini'),
      sessionKey,
      text: peerText,
      dirtyText: true,
      revision: 1,
      updatedAt: peerUpdatedAt,
    })).toBe(true);

    let rejectList!: (err: Error) => void;
    let listStarted!: () => void;
    const listStartedPromise = new Promise<void>((resolve) => {
      listStarted = resolve;
    });
    localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
      if (mutation.op === 'importLegacy') {
        return { applied: true, draft: null, revision: 1 };
      }
      if (mutation.op === 'clear' && mutation.sessionKey === sessionKey) {
        return { applied: true, draft: null, revision: 2, clearedAt: Date.now() };
      }
      return { applied: true, draft: null, revision: 2 };
    });
    localList.mockImplementation(() => {
      listStarted();
      return new Promise((_, reject) => {
        rejectList = reject;
      });
    });

    const bridge = createBridge({ isKnownLocalSession: () => true });
    const hydratePromise = bridge.hydrateOwner(ownerId, ownerPrefix);
    await listStartedPromise;

    await bridge.pushClear(sessionKey, 'sent');
    rejectList(new Error('list offline'));
    await hydratePromise;

    expect(activeText.get(sessionKey) ?? null).toBeNull();
    expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
  });

  it('suppresses and retires scoped peer recovery when an explicit clear runs while importLegacy fails', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'scoped-peer-clear-during-import-fails';
    const key = ownerPrefix + sessionKey;
    const peerUpdatedAt = Date.now() - 4000;
    const peerText = plainTextToComposerDocument('peer text cleared during import');
    expect(writePersistedRemoteComposerDraft(key, {
      v: 1,
      deviceId: sharedTaskHostPeer('shared-task-1', 'mac-mini'),
      sessionKey,
      text: peerText,
      dirtyText: true,
      revision: 1,
      updatedAt: peerUpdatedAt,
    })).toBe(true);

    let rejectImport!: (err: Error) => void;
    let importStarted!: () => void;
    const importStartedPromise = new Promise<void>((resolve) => {
      importStarted = resolve;
    });
    localMutate.mockImplementation((mutation: ComposerDraftMutation) => {
      if (mutation.op === 'importLegacy') {
        importStarted();
        return new Promise((_, reject) => {
          rejectImport = reject;
        });
      }
      return Promise.resolve({ applied: true, draft: null, revision: 2, clearedAt: Date.now() });
    });
    localList.mockResolvedValue({ revision: 2, drafts: [], clearedBySessionKey: {} });

    const bridge = createBridge({ isKnownLocalSession: () => true });
    const hydratePromise = bridge.hydrateOwner(ownerId, ownerPrefix);
    await importStartedPromise;

    await bridge.pushClear(sessionKey, 'manual');
    rejectImport(new Error('import failed'));
    await hydratePromise;

    expect(activeText.get(sessionKey) ?? null).toBeNull();
    expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
  });

  it('does not merge adopted scoped peer text into an attachment-only Host record after an explicit clear', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'scoped-peer-clear-before-attachment-reconcile';
    const key = ownerPrefix + sessionKey;
    const peerUpdatedAt = Date.now() - 4000;
    const peerText = plainTextToComposerDocument('peer text cleared before reconcile');
    const mediaUrl = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    expect(writePersistedRemoteComposerDraft(key, {
      v: 1,
      deviceId: sharedTaskHostPeer('shared-task-1', 'mac-mini'),
      sessionKey,
      text: peerText,
      dirtyText: true,
      revision: 1,
      updatedAt: peerUpdatedAt,
    })).toBe(true);

    const attachmentRecord: ComposerDraftRecord = {
      sessionKey,
      text: '',
      attachments: [{
        id: 'peer-att-clear-1',
        name: 'shot.png',
        mimeType: 'image/png',
        size: 128,
        ext: '.png',
        category: 'image',
        mediaUrl,
        addedAt: peerUpdatedAt + 1000,
      }],
      revision: 3,
      updatedAt: peerUpdatedAt + 1000,
    };
    const setTextCalls: ComposerDraftMutation[] = [];
    let resolveList!: (result: { revision: number; drafts: ComposerDraftRecord[]; clearedBySessionKey: Record<string, number> }) => void;
    let listStarted!: () => void;
    const listStartedPromise = new Promise<void>((resolve) => {
      listStarted = resolve;
    });
    localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
      if (mutation.op === 'setText') setTextCalls.push(mutation);
      if (mutation.op === 'clear') return { applied: true, draft: null, revision: 2 };
      return { applied: false, draft: null, revision: 2 };
    });
    localList.mockImplementation(() => {
      listStarted();
      return new Promise((resolve) => {
        resolveList = resolve;
      });
    });

    const bridge = createBridge({ isKnownLocalSession: () => true });
    const hydratePromise = bridge.hydrateOwner(ownerId, ownerPrefix);
    await listStartedPromise;

    await bridge.pushClear(sessionKey, 'manual');
    resolveList({ revision: 3, drafts: [attachmentRecord], clearedBySessionKey: {} });
    await hydratePromise;

    expect(setTextCalls).toEqual([]);
    expect(activeText.get(sessionKey) ?? null).toBeNull();
    expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
  });

  it('preserves a replacement remote snapshot written while post-import scoped peer list is pending', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'scoped-peer-replaced-before-list';
    const key = ownerPrefix + sessionKey;
    const peerUpdatedAt = Date.now() - 4000;
    const peerText = plainTextToComposerDocument('old scoped peer text');
    const offlineEdit = plainTextToComposerDocument('newer offline remote edit');
    expect(writePersistedRemoteComposerDraft(key, {
      v: 1,
      deviceId: sharedTaskHostPeer('shared-task-1', 'mac-mini'),
      sessionKey,
      text: peerText,
      dirtyText: true,
      revision: 1,
      updatedAt: peerUpdatedAt,
    })).toBe(true);

    let resolvedRemoteDevice: string | null = null;
    let resolveList!: (result: { revision: number; drafts: ComposerDraftRecord[]; clearedBySessionKey: Record<string, number> }) => void;
    let listStarted!: () => void;
    const listStartedPromise = new Promise<void>((resolve) => {
      listStarted = resolve;
    });
    localMutate.mockResolvedValue({ applied: true, draft: null, revision: 1 });
    localList.mockImplementation(() => {
      listStarted();
      return new Promise((resolve) => {
        resolveList = resolve;
      });
    });
    remoteInvoke.mockRejectedValue(new Error('remote offline'));

    const bridge = createBridge({
      resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
    });
    const hydratePromise = bridge.hydrateOwner(ownerId, ownerPrefix);
    await listStartedPromise;

    resolvedRemoteDevice = 'mac-mini';
    activeText.set(sessionKey, offlineEdit);
    await bridge.pushText(sessionKey, offlineEdit);

    resolveList({ revision: 1, drafts: [], clearedBySessionKey: {} });
    await hydratePromise;

    expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([
      expect.objectContaining({
        localKey: sessionKey,
        snapshot: expect.objectContaining({
          deviceId: 'mac-mini',
          sessionKey,
          text: offlineEdit,
          dirtyText: true,
        }),
      }),
    ]);
  });

  it('preserves a replacement remote pendingClear snapshot when post-import scoped peer list fails', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'scoped-peer-remote-clear-before-list-fails';
    const key = ownerPrefix + sessionKey;
    const peerUpdatedAt = Date.now() - 4000;
    const peerText = plainTextToComposerDocument('old scoped peer text');
    expect(writePersistedRemoteComposerDraft(key, {
      v: 1,
      deviceId: sharedTaskHostPeer('shared-task-1', 'mac-mini'),
      sessionKey,
      text: peerText,
      dirtyText: true,
      revision: 1,
      updatedAt: peerUpdatedAt,
    })).toBe(true);

    let resolvedRemoteDevice: string | null = null;
    let rejectList!: (err: Error) => void;
    let listStarted!: () => void;
    const listStartedPromise = new Promise<void>((resolve) => {
      listStarted = resolve;
    });
    localMutate.mockResolvedValue({ applied: true, draft: null, revision: 1 });
    localList.mockImplementation(() => {
      listStarted();
      return new Promise((_, reject) => {
        rejectList = reject;
      });
    });
    remoteInvoke.mockRejectedValue(new Error('remote offline'));

    const bridge = createBridge({
      resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
    });
    const hydratePromise = bridge.hydrateOwner(ownerId, ownerPrefix);
    await listStartedPromise;

    resolvedRemoteDevice = 'mac-mini';
    await bridge.pushClear(sessionKey, 'manual');

    rejectList(new Error('list offline'));
    await hydratePromise;

    expect(activeText.get(sessionKey) ?? null).toBeNull();
    expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([
      expect.objectContaining({
        localKey: sessionKey,
        snapshot: expect.objectContaining({
          deviceId: 'mac-mini',
          sessionKey,
          text: null,
          pendingClear: expect.objectContaining({ reason: 'manual' }),
        }),
      }),
    ]);
  });

  it('retires adopted scoped peer recovery after an acknowledged empty edit when post-import list fails', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'scoped-peer-empty-edit-before-list-fails';
    const key = ownerPrefix + sessionKey;
    const peerUpdatedAt = Date.now() - 4000;
    const peerText = plainTextToComposerDocument('old scoped peer recovery');
    expect(writePersistedRemoteComposerDraft(key, {
      v: 1,
      deviceId: sharedTaskHostPeer('shared-task-1', 'mac-mini'),
      sessionKey,
      text: peerText,
      dirtyText: true,
      revision: 1,
      updatedAt: peerUpdatedAt,
    })).toBe(true);

    let hostRevision = 1;
    let rejectList!: (err: Error) => void;
    let listStarted!: () => void;
    const listStartedPromise = new Promise<void>((resolve) => {
      listStarted = resolve;
    });
    localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
      if (mutation.op === 'importLegacy') {
        return { applied: true, draft: null, revision: hostRevision };
      }
      if (mutation.op === 'setText' && mutation.sessionKey === sessionKey) {
        hostRevision += 1;
        if (!mutation.text.trim()) return { applied: true, draft: null, revision: hostRevision };
        return {
          applied: true,
          draft: {
            sessionKey,
            text: mutation.text,
            ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
            attachments: [],
            revision: hostRevision,
            updatedAt: Date.now(),
          },
          revision: hostRevision,
        };
      }
      return { applied: true, draft: null, revision: hostRevision };
    });
    localList.mockImplementation(() => {
      listStarted();
      return new Promise((_, reject) => {
        rejectList = reject;
      });
    });

    const bridge = createBridge({ isKnownLocalSession: () => true });
    const hydratePromise = bridge.hydrateOwner(ownerId, ownerPrefix);
    await listStartedPromise;

    const typed = plainTextToComposerDocument('typed then deleted');
    activeText.set(sessionKey, typed);
    await bridge.pushText(sessionKey, typed);
    const emptied = plainTextToComposerDocument('');
    activeText.set(sessionKey, emptied);
    await bridge.pushText(sessionKey, emptied);

    rejectList(new Error('list offline'));
    await hydratePromise;

    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('');
    expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
  });

  it.each(['resume', 'sync', 'pre-index-get'] as const)(
    'resumes a skipped dirty remote snapshot when a cached same-key local session resolves to its matching remote device: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `skipped-remote-snapshot-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now() - 1000;
      const savedDoc = plainTextToComposerDocument('saved offline remote text');
      const staleDoc = plainTextToComposerDocument('stale older remote text');
      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: 'mac-mini',
        sessionKey,
        text: savedDoc,
        dirtyText: true,
        revision: 2,
        updatedAt: savedAt,
      })).toBe(true);

      localList.mockResolvedValue({ revision: 1, drafts: [], clearedBySessionKey: {} });
      let resolvedRemoteDevice: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: (sid) => sid === sessionKey,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
      });

      await bridge.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey) ?? null).toBeNull();

      const invokeOrder: string[] = [];
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          invokeOrder.push('get');
          return {
            sessionKey,
            revision: 1,
            draft: {
              sessionKey,
              text: 'stale older remote text',
              richDoc: staleDoc,
              richDocText: 'stale older remote text',
              attachments: [],
              revision: 1,
              updatedAt: savedAt - 5000,
            },
          };
        }
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
          const mutation = args[0] as ComposerDraftMutation;
          invokeOrder.push(mutation.op);
          if (mutation.op === 'setText') {
            throw new Error('remote temporarily unreachable');
          }
        }
        return { applied: true, draft: null, revision: 3 };
      });

      if (mode === 'pre-index-get') {
        await bridge.syncRemoteDraft('mac-mini', sessionKey);
        expect(activeText.get(sessionKey) ?? null).toBeNull();
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([
          expect.objectContaining({
            localKey: sessionKey,
            snapshot: expect.objectContaining({
              deviceId: 'mac-mini',
              text: savedDoc,
              dirtyText: true,
            }),
          }),
        ]);
        resolvedRemoteDevice = 'mac-mini';
        bridge.resumeLegacyDrafts();
        await vi.waitFor(() => expect(activeText.get(sessionKey)).toEqual(savedDoc));
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([
          expect.objectContaining({
            localKey: sessionKey,
            snapshot: expect.objectContaining({
              deviceId: 'mac-mini',
              text: savedDoc,
              dirtyText: true,
            }),
          }),
        ]);
        return;
      }

      resolvedRemoteDevice = 'mac-mini';
      if (mode === 'resume') {
        bridge.resumeLegacyDrafts();
        await vi.waitFor(() => expect(activeText.get(sessionKey)).toEqual(savedDoc));
      }
      await bridge.syncRemoteDraft('mac-mini', sessionKey);

      expect(activeText.get(sessionKey)).toEqual(savedDoc);
      expect(invokeOrder).toEqual(['setText', 'get']);
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([
        expect.objectContaining({
          localKey: sessionKey,
          snapshot: expect.objectContaining({
            deviceId: 'mac-mini',
            sessionKey,
            text: savedDoc,
            dirtyText: true,
          }),
        }),
      ]);
    },
  );

  it('keeps a skipped dirty remote snapshot isolated when the session resolves to a different remote device', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'skipped-remote-snapshot-different-device';
    const key = ownerPrefix + sessionKey;
    const savedDoc = plainTextToComposerDocument('mac-mini offline text');
    const otherDoc = plainTextToComposerDocument('other-peer remote text');
    expect(writePersistedRemoteComposerDraft(key, {
      v: 1,
      deviceId: 'mac-mini',
      sessionKey,
      text: savedDoc,
      dirtyText: true,
      revision: 2,
      updatedAt: Date.now() - 1000,
    })).toBe(true);

    localList.mockResolvedValue({ revision: 1, drafts: [], clearedBySessionKey: {} });
    let resolvedRemoteDevice: string | null = null;
    const bridge = createBridge({
      isKnownLocalSession: (sid) => sid === sessionKey,
      resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
    });

    await bridge.hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey) ?? null).toBeNull();

    resolvedRemoteDevice = 'other-peer';
    remoteInvoke.mockResolvedValue({
      sessionKey,
      revision: 1,
      draft: {
        sessionKey,
        text: 'other-peer remote text',
        richDoc: otherDoc,
        richDocText: 'other-peer remote text',
        attachments: [],
        revision: 1,
        updatedAt: Date.now() - 500,
      },
    });
    bridge.resumeLegacyDrafts();
    await bridge.syncRemoteDraft('other-peer', sessionKey);

    expect(activeText.get(sessionKey)).toEqual(otherDoc);
  });

  it.each(['host-client-text', 'host-client-empty', 'embedded-text', 'embedded-restart-edit'] as const)(
    'preserves local edits acknowledged before a skipped remote snapshot resolves ownership: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: mode.startsWith('host-client-') });
      const sessionKey = `skipped-remote-snapshot-local-edit-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now();
      const savedDoc = plainTextToComposerDocument('older offline snapshot text');
      let edited = mode === 'host-client-empty' ? null : plainTextToComposerDocument('newer typed before remote index');
      let editedPlain = edited ? 'newer typed before remote index' : '';
      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: 'mac-mini',
        sessionKey,
        text: savedDoc,
        dirtyText: true,
        revision: 2,
        updatedAt: savedAt,
      })).toBe(true);

      localList.mockResolvedValue({ revision: 1, drafts: [], clearedBySessionKey: {} });
      let resolvedRemoteDevice: string | null = null;
      let bridge = createBridge({
        isKnownLocalSession: (sid) => sid === sessionKey,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
      });

      await bridge.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey) ?? null).toBeNull();

      activeText.set(sessionKey, edited);
      bridge.stageLocalTextEdit(sessionKey, edited);
      localMutate.mockResolvedValueOnce({
        applied: true,
        revision: 2,
        draft: edited
          ? {
              sessionKey,
              text: editedPlain,
              richDoc: edited,
              richDocText: editedPlain,
              attachments: [],
              revision: 2,
              updatedAt: Date.now(),
            }
          : null,
      });
      await bridge.pushText(sessionKey, edited);
      expect(readMissingHostDrafts(ownerPrefix)).toHaveLength(1);

      if (mode === 'embedded-restart-edit') {
        const restart = async () => {
          bridge.resetForTest();
          activeText.clear();
          bridge = createBridge({
            isKnownLocalSession: () => false,
            resolveRemoteSessionDeviceId: () => resolvedRemoteDevice,
          });
          await bridge.hydrateOwner(ownerId, ownerPrefix);
        };
        await restart();
        editedPlain = 'typed after restart';
        edited = plainTextToComposerDocument(editedPlain);
        activeText.set(sessionKey, edited);
        bridge.stageLocalTextEdit(sessionKey, edited);
        expect(readMissingHostDrafts(ownerPrefix)[0]?.text).toEqual(edited);
        await restart();
      }
      resolvedRemoteDevice = 'mac-mini';
      const channels: string[] = [];
      let currentRemote: ComposerDraftRecord | null = {
        sessionKey,
        text: 'stale remote text',
        richDoc: plainTextToComposerDocument('stale remote text'),
        richDocText: 'stale remote text',
        attachments: [],
        revision: 1,
        updatedAt: savedAt - 5000,
      };
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        channels.push(channel);
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
          const mutation = args[0] as ComposerDraftMutation;
          if (mutation.op === 'setText') {
            currentRemote = mutation.text.trim()
              ? {
                  sessionKey,
                  text: mutation.text,
                  richDoc: mutation.richDoc ?? plainTextToComposerDocument(mutation.text),
                  richDocText: mutation.text,
                  attachments: [],
                  revision: 3,
                  updatedAt: Date.now(),
                }
              : null;
            return { applied: true, revision: 3, draft: currentRemote };
          }
        }
        return { sessionKey, revision: currentRemote?.revision ?? 3, draft: currentRemote };
      });

      await bridge.syncRemoteDraft('mac-mini', sessionKey);

      expect(channels[0]).toBe(COMPOSER_DRAFT_MUTATE_CHANNEL);
      expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
        expect.objectContaining({
          op: 'setText',
          text: editedPlain,
          richDoc: edited,
        }),
      ]);
      expect(activeText.get(sessionKey) ?? null).toEqual(edited);
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
    },
  );

  it.each(['resolves-snapshot-owner', 'resolves-other-device'] as const)(
    'isolates other-device remote pushes while a skipped remote snapshot awaits ownership: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `skipped-remote-snapshot-other-push-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now() - 1000;
      const savedDoc = plainTextToComposerDocument('mac-mini unsent snapshot');
      const otherDoc = plainTextToComposerDocument('other-peer pushed text');
      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: 'mac-mini',
        sessionKey,
        text: savedDoc,
        dirtyText: true,
        revision: 2,
        updatedAt: savedAt,
      })).toBe(true);

      localList.mockResolvedValue({ revision: 1, drafts: [], clearedBySessionKey: {} });
      let resolvedRemoteDevice: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: (sid) => sid === sessionKey,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
      });

      await bridge.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey) ?? null).toBeNull();

      remotePushCb?.({
        deviceId: 'other-peer',
        channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
        payload: {
          sessionKey,
          op: 'setText',
          draft: {
            sessionKey,
            text: 'other-peer pushed text',
            richDoc: otherDoc,
            richDocText: 'other-peer pushed text',
            attachments: [],
            revision: 3,
            updatedAt: savedAt + 500,
          },
          revision: 3,
          updatedAt: savedAt + 500,
        },
      });

      expect(activeText.get(sessionKey) ?? null).toBeNull();
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([
        expect.objectContaining({
          localKey: sessionKey,
          snapshot: expect.objectContaining({
            deviceId: 'mac-mini',
            text: savedDoc,
            dirtyText: true,
          }),
        }),
      ]);

      resolvedRemoteDevice = mode === 'resolves-snapshot-owner' ? 'mac-mini' : 'other-peer';
      bridge.resumeLegacyDrafts();

      if (mode === 'resolves-snapshot-owner') {
        await vi.waitFor(() => expect(activeText.get(sessionKey)).toEqual(savedDoc));
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([
          expect.objectContaining({
            localKey: sessionKey,
            snapshot: expect.objectContaining({
              deviceId: 'mac-mini',
              text: savedDoc,
              dirtyText: true,
            }),
          }),
        ]);
      } else {
        await vi.waitFor(() => expect(activeText.get(sessionKey)).toEqual(otherDoc));
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([
          expect.objectContaining({
            localKey: sessionKey,
            snapshot: expect.objectContaining({
              deviceId: 'other-peer',
              text: otherDoc,
            }),
          }),
        ]);
      }
    },
  );

  it.each(['host-client-edit-clear', 'embedded-edit-clear', 'host-client-direct-clear', 'legacy-rollback-clear'] as const)(
    'carries explicit clears through pending remote snapshot ownership: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: mode !== 'embedded-edit-clear' });
      const sessionKey = `skipped-remote-snapshot-explicit-clear-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now();
      const savedDoc = plainTextToComposerDocument('older offline snapshot text');
      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: 'mac-mini',
        sessionKey,
        text: savedDoc,
        dirtyText: true,
        revision: 2,
        updatedAt: savedAt,
      })).toBe(true);

      const legacyRollback = mode === 'legacy-rollback-clear';
      if (legacyRollback) {
        expect(writePersistedComposerDraft(key, savedDoc, savedAt + 60_000)).toBe(true);
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1, text: savedDoc, updatedAt: savedAt + 60_001, missingHostHandler: true,
        })).toBe(true);
      }

      localList.mockResolvedValue({ revision: 1, drafts: [], clearedBySessionKey: {} });
      let resolvedRemoteDevice: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: (sid) => !legacyRollback && sid === sessionKey,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
      });

      await bridge.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey) ?? null).toEqual(legacyRollback ? savedDoc : null);

      if (!legacyRollback && mode !== 'host-client-direct-clear') {
        const edited = plainTextToComposerDocument('edited before clear');
        activeText.set(sessionKey, edited);
        bridge.stageLocalTextEdit(sessionKey, edited);
        localMutate.mockResolvedValueOnce({
          applied: true,
          revision: 2,
          draft: {
            sessionKey,
            text: 'edited before clear',
            richDoc: edited,
            richDocText: 'edited before clear',
            attachments: [],
            revision: 2,
            updatedAt: Date.now(),
          },
        });
        await bridge.pushText(sessionKey, edited);
      }

      activeText.set(sessionKey, null);
      localMutate.mockResolvedValueOnce({
        applied: true,
        revision: 3,
        draft: null,
        clearedAt: Date.now(),
      });
      await bridge.pushClear(sessionKey, 'manual');

      resolvedRemoteDevice = 'mac-mini';
      bridge.resumeLegacyDrafts();
      await Promise.resolve();
      await Promise.resolve();

      expect(activeText.get(sessionKey) ?? null).toBeNull();
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([
        expect.objectContaining({
          localKey: sessionKey,
          snapshot: expect.objectContaining({
            deviceId: 'mac-mini',
            text: null,
            pendingClear: expect.objectContaining({ reason: 'manual', baseRevision: 2 }),
          }),
        }),
      ]);
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)[0]?.snapshot.dirtyText).toBeUndefined();

      const mutations: ComposerDraftMutation[] = [];
      let currentRemote: ComposerDraftRecord | null = {
        sessionKey,
        text: 'stale remote text',
        richDoc: plainTextToComposerDocument('stale remote text'),
        richDocText: 'stale remote text',
        attachments: [],
        revision: 2,
        updatedAt: savedAt - 5000,
      };
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
          const mutation = args[0] as ComposerDraftMutation;
          mutations.push(mutation);
          if (mutation.op === 'clear') {
            currentRemote = null;
            return { applied: true, revision: 3, draft: null, clearedAt: mutation.updatedAt };
          }
        }
        return { sessionKey, revision: 3, draft: currentRemote };
      });

      await bridge.syncRemoteDraft('mac-mini', sessionKey);

      expect(mutations).toEqual([
        expect.objectContaining({
          op: 'clear',
          sessionKey,
          reason: 'manual',
          baseRevision: 2,
        }),
      ]);
      expect(activeText.get(sessionKey) ?? null).toBeNull();
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
    },
  );

  it.each([
    'clear-then-edit',
    'reload-before-resolve-embedded',
    'cold-reload-embedded',
    'cold-reload-host-client',
    'reload-before-resolve-host-client',
    'reload-at-quota',
    'newer-snapshot-at-quota',
    'different-device-at-quota',
  ] as const)(
    'preserves pending snapshot clear across subsequent edits and reloads: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: !mode.endsWith('-embedded') });
      const sessionKey = `skipped-remote-snapshot-clear-lifecycle-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now();
      const savedDoc = plainTextToComposerDocument('older offline snapshot text');
      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: 'mac-mini',
        sessionKey,
        text: savedDoc,
        dirtyText: true,
        revision: 2,
        updatedAt: savedAt,
      })).toBe(true);

      localList.mockResolvedValue({ revision: 1, drafts: [], clearedBySessionKey: {} });
      let resolvedRemoteDevice: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: (sid) => sid === sessionKey,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
      });

      await bridge.hydrateOwner(ownerId, ownerPrefix);

      activeText.set(sessionKey, null);
      localMutate.mockResolvedValueOnce({
        applied: true,
        revision: 2,
        draft: null,
        clearedAt: Date.now(),
      });
      const replacement = mode === 'newer-snapshot-at-quota' || mode === 'different-device-at-quota'
        ? {
            v: 1 as const,
            deviceId: mode === 'different-device-at-quota' ? 'other-device' : 'mac-mini',
            sessionKey,
            text: plainTextToComposerDocument('other window'),
            dirtyText: true,
            revision: 2,
            updatedAt: mode === 'newer-snapshot-at-quota' ? savedAt + 1000 : savedAt,
          }
        : undefined;
      if (replacement) expect(writePersistedRemoteComposerDraft(key, replacement)).toBe(true);
      const setItem = Storage.prototype.setItem;
      const quota = mode.endsWith('-at-quota')
        ? vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name, value) {
            if (this.getItem(name) === null) throw new DOMException('Storage full', 'QuotaExceededError');
            setItem.call(this, name, value);
          })
        : undefined;
      try {
        await bridge.pushClear(sessionKey, 'sent');
      } finally {
        quota?.mockRestore();
      }
      if (replacement) {
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([{ localKey: sessionKey, snapshot: replacement }]);
        return;
      }

      const freshDoc = plainTextToComposerDocument('fresh text after clear');
      if (mode === 'clear-then-edit') {
        activeText.set(sessionKey, freshDoc);
        bridge.stageLocalTextEdit(sessionKey, freshDoc);
        localMutate.mockResolvedValueOnce({
          applied: true,
          revision: 3,
          draft: {
            sessionKey,
            text: 'fresh text after clear',
            richDoc: freshDoc,
            richDocText: 'fresh text after clear',
            attachments: [],
            revision: 3,
            updatedAt: Date.now(),
          },
        });
        await bridge.pushText(sessionKey, freshDoc);
      }

      const mutations: ComposerDraftMutation[] = [];
      let currentRemote: ComposerDraftRecord | null = {
        sessionKey,
        text: 'stale remote text',
        richDoc: plainTextToComposerDocument('stale remote text'),
        richDocText: 'stale remote text',
        attachments: [],
        revision: 2,
        updatedAt: savedAt - 5000,
      };
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
          const mutation = args[0] as ComposerDraftMutation;
          mutations.push(mutation);
          if (mutation.op === 'clear') {
            currentRemote = null;
            return { applied: true, revision: 3, draft: null, clearedAt: mutation.updatedAt };
          }
          if (mutation.op === 'setText') {
            currentRemote = {
              sessionKey,
              text: mutation.text,
              richDoc: mutation.richDoc ?? plainTextToComposerDocument(mutation.text),
              richDocText: mutation.text,
              attachments: [],
              revision: 4,
              updatedAt: Date.now(),
            };
            return { applied: true, revision: 4, draft: currentRemote };
          }
        }
        return { sessionKey, revision: currentRemote?.revision ?? 3, draft: currentRemote };
      });

      if (mode === 'clear-then-edit') {
        resolvedRemoteDevice = 'mac-mini';
        await bridge.syncRemoteDraft('mac-mini', sessionKey);
        expect(mutations).toEqual([
          expect.objectContaining({ op: 'clear', sessionKey, reason: 'sent', baseRevision: 2 }),
          expect.objectContaining({ op: 'setText', sessionKey, text: 'fresh text after clear' }),
        ]);
        expect(activeText.get(sessionKey)).toEqual(freshDoc);
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      } else {
        bridge.resetForTest();
        const cold = mode.startsWith('cold-reload-');
        if (!cold) resolvedRemoteDevice = 'mac-mini';
        const reloaded = createBridge({
          isKnownLocalSession: (sid) => !cold && sid === sessionKey,
          resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
        });
        await reloaded.hydrateOwner(ownerId, ownerPrefix);
        expect(activeText.get(sessionKey) ?? null).toBeNull();
        resolvedRemoteDevice = 'mac-mini';
        await reloaded.syncRemoteDraft('mac-mini', sessionKey);
        expect(mutations).toEqual([
          expect.objectContaining({ op: 'clear', sessionKey, reason: 'sent', baseRevision: 2 }),
        ]);
        expect(activeText.get(sessionKey) ?? null).toBeNull();
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
        reloaded.resetForTest();
      }
    },
  );

  it.each(['older-clear', 'covering-clear'] as const)(
    'handles observed Host clear timestamps during failed scoped peer importLegacy: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `scoped-peer-observed-clear-${mode}`;
      const key = ownerPrefix + sessionKey;
      const peerUpdatedAt = Date.now() - 2000;
      const peerText = plainTextToComposerDocument('newer scoped peer recovery text');
      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: sharedTaskHostPeer('shared-task-1', 'mac-mini'),
        sessionKey,
        text: peerText,
        dirtyText: true,
        revision: 1,
        updatedAt: peerUpdatedAt,
      })).toBe(true);

      let rejectImport!: (err: Error) => void;
      let importStarted!: () => void;
      const importStartedPromise = new Promise<void>((resolve) => {
        importStarted = resolve;
      });
      localMutate.mockImplementation((mutation: ComposerDraftMutation) => {
        if (mutation.op === 'importLegacy') {
          importStarted();
          return new Promise((_, reject) => {
            rejectImport = reject;
          });
        }
        return Promise.resolve({ applied: true, draft: null, revision: 2 });
      });
      localList.mockResolvedValue({ revision: 2, drafts: [], clearedBySessionKey: {} });

      const bridge = createBridge({ isKnownLocalSession: () => true });
      const hydratePromise = bridge.hydrateOwner(ownerId, ownerPrefix);
      await importStartedPromise;

      const clearAt = mode === 'older-clear' ? peerUpdatedAt - 1000 : peerUpdatedAt + 1000;
      localPushCb?.({
        sessionKey,
        op: 'clear',
        draft: null,
        revision: 2,
        updatedAt: clearAt,
        clearedAt: clearAt,
      }, { dataOwnerId: ownerId, ownerGeneration: 1 });

      rejectImport(new Error('import failed'));
      await hydratePromise;

      if (mode === 'older-clear') {
        expect(activeText.get(sessionKey)).toEqual(peerText);
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([
          expect.objectContaining({
            localKey: sessionKey,
            snapshot: expect.objectContaining({
              text: peerText,
              updatedAt: peerUpdatedAt,
            }),
          }),
        ]);
      } else {
        expect(activeText.get(sessionKey) ?? null).toBeNull();
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
      }
    },
  );

  it('merges a newer scoped peer draft into an attachment-only Host record across an older observed Host clear', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'scoped-peer-older-clear-attachment-reconcile';
    const key = ownerPrefix + sessionKey;
    const peerUpdatedAt = Date.now() - 2000;
    const peerText = plainTextToComposerDocument('newer scoped peer text over older clear');
    const mediaUrl = `cindy-media://blobs/${'d'.repeat(64)}.png`;
    expect(writePersistedRemoteComposerDraft(key, {
      v: 1,
      deviceId: sharedTaskHostPeer('shared-task-1', 'mac-mini'),
      sessionKey,
      text: peerText,
      dirtyText: true,
      revision: 1,
      updatedAt: peerUpdatedAt,
    })).toBe(true);

    let resolveList!: (result: { revision: number; drafts: ComposerDraftRecord[]; clearedBySessionKey: Record<string, number> }) => void;
    let listStarted!: () => void;
    const listStartedPromise = new Promise<void>((resolve) => {
      listStarted = resolve;
    });
    const setTextCalls: ComposerDraftMutation[] = [];
    localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
      if (mutation.op === 'setText') {
        setTextCalls.push(mutation);
        return {
          applied: true,
          revision: 4,
          draft: {
            sessionKey,
            text: mutation.text,
            richDoc: mutation.richDoc,
            richDocText: mutation.text,
            attachments: [
              {
                id: 'att-1',
                name: 'pic.png',
                mimeType: 'image/png',
                size: 128,
                ext: '.png',
                category: 'image',
                mediaUrl,
                addedAt: peerUpdatedAt - 500,
              },
            ],
            revision: 4,
            updatedAt: peerUpdatedAt,
          },
        };
      }
      return { applied: true, draft: null, revision: 1 };
    });
    localList.mockImplementation(() => {
      listStarted();
      return new Promise((resolve) => {
        resolveList = resolve;
      });
    });

    const bridge = createBridge({ isKnownLocalSession: () => true });
    const hydratePromise = bridge.hydrateOwner(ownerId, ownerPrefix);
    await listStartedPromise;

    localPushCb?.({
      sessionKey,
      op: 'clear',
      draft: null,
      revision: 2,
      updatedAt: peerUpdatedAt - 1000,
      clearedAt: peerUpdatedAt - 1000,
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });

    resolveList({
      revision: 3,
      drafts: [
        {
          sessionKey,
          text: '',
          attachments: [
            {
              id: 'att-1',
              name: 'pic.png',
              mimeType: 'image/png',
              size: 128,
              ext: '.png',
              category: 'image',
              mediaUrl,
              addedAt: peerUpdatedAt - 500,
            },
          ],
          revision: 3,
          updatedAt: peerUpdatedAt - 500,
        },
      ],
      clearedBySessionKey: {},
    });
    await hydratePromise;

    expect(setTextCalls).toEqual([
      expect.objectContaining({
        op: 'setText',
        sessionKey,
        text: 'newer scoped peer text over older clear',
      }),
    ]);
    expect(activeText.get(sessionKey)).toEqual(peerText);
    expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
  });

  it.each(['remote-list', 'remote-push', 'local-list'] as const)(
    'preserves fallback provenance across pre-ownership local Host records: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `pre-ownership-fallback-provenance-${mode}`;
      const key = ownerPrefix + sessionKey;
      const now = Date.now();
      const fallback = plainTextToComposerDocument('older fallback');
      const newerRemote = plainTextToComposerDocument('newer remote edit');
      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1, text: fallback, updatedAt: now, missingHostHandler: true,
      })).toBe(true);
      if (mode !== 'local-list') {
        expect(writePersistedRemoteComposerDraft(key, {
          v: 1,
          sessionKey,
          deviceId: 'mac-mini',
          text: newerRemote,
          dirtyText: true,
          revision: 2,
          updatedAt: now + 500,
        })).toBe(true);
      }
      const hostRecord = {
        sessionKey,
        text: 'older fallback',
        richDoc: fallback,
        richDocText: 'older fallback',
        attachments: [],
        revision: 3,
        updatedAt: now + 1000,
      };
      localList.mockResolvedValueOnce({
        revision: 3,
        drafts: mode === 'remote-push' ? [] : [hostRecord],
      });
      let local = false;
      let device: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: () => local,
        resolveRemoteSessionDeviceId: () => device,
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      if (mode === 'remote-push') {
        localPushCb?.(
          { sessionKey, op: 'setText', draft: hostRecord, revision: 3, updatedAt: hostRecord.updatedAt },
          { dataOwnerId: ownerId, ownerGeneration: 1 },
        );
      }
      expect(activeText.get(sessionKey)).toEqual(fallback);
      expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{ text: fallback }]);

      if (mode === 'local-list') {
        local = true;
        bridge.resumeLegacyDrafts();
        expect(activeText.get(sessionKey)).toEqual(fallback);
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
        return;
      }

      device = 'mac-mini';
      bridge.resumeLegacyDrafts();
      expect(activeText.get(sessionKey)).toEqual(newerRemote);
    },
  );

  it.each(['original', 'replacement'])('clears only the captured future replay before list settles: %s', async mode => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'clear-before-first-list';
    const updatedAt = Date.now() + 60_000;
    const save = (text: string) => expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + sessionKey, {
      v: 1, text: plainTextToComposerDocument(text), updatedAt, missingHostHandler: true,
    })).toBe(true);
    save('original');
    const bridge = createBridge({ isKnownLocalSession: () => true });
    localList.mockImplementationOnce(async () => {
      if (mode === 'replacement') save('replacement');
      const edited = plainTextToComposerDocument('local edit');
      activeText.set(sessionKey, edited);
      bridge.stageLocalTextEdit(sessionKey, edited);
      activeText.set(sessionKey, null);
      localMutate.mockResolvedValueOnce({ applied: true, revision: 2, draft: null, clearedAt: Date.now() });
      await bridge.pushClear(sessionKey);
      return { revision: 2, drafts: [], clearedBySessionKey: {} };
    });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    expect(localMutate).toHaveBeenCalledOnce();
    expect(readMissingHostDrafts(ownerPrefix)).toEqual(mode === 'replacement'
      ? [{ sessionId: sessionKey, updatedAt, text: plainTextToComposerDocument('replacement') }]
      : []);
  });

  it.each(['confirmed', 'rejected', 'before edit', 'during write'])(
    'retires only the original replay when staging fails before the first list returns: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = 'edit-before-first-list';
      const key = ownerPrefix + sessionKey;
      const updatedAt = Date.now() - 1000;
      const original = plainTextToComposerDocument('old replay');
      const edited = plainTextToComposerDocument('confirmed edit');
      const concurrent = plainTextToComposerDocument('other window');
      const saveReplay = (text: JSONContent) => expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1, text, updatedAt, missingHostHandler: true,
      })).toBe(true);
      saveReplay(original);
      const options = { isKnownLocalSession: () => true };
      const bridge = createBridge(options);
      const draft = {
        sessionKey, text: 'confirmed edit', richDoc: edited, richDocText: 'confirmed edit',
        attachments: [], revision: 2, updatedAt: Date.now(),
      };
      localList.mockImplementationOnce(async () => {
        if (mode === 'before edit') saveReplay(concurrent);
        activeText.set(sessionKey, edited);
        const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
          throw new DOMException('quota', 'QuotaExceededError');
        });
        try {
          bridge.stageLocalTextEdit(sessionKey, edited);
          expect(quota).toHaveBeenCalled();
        } finally {
          quota.mockRestore();
        }
        localMutate.mockImplementationOnce(async () => {
          if (mode === 'during write') saveReplay(concurrent);
          return mode === 'rejected'
            ? { applied: false, revision: 1, draft: null }
            : { applied: true, revision: 2, draft };
        });
        await bridge.pushText(sessionKey, edited);
        return { revision: 1, drafts: [], clearedBySessionKey: {} };
      });

      await bridge.hydrateOwner(ownerId, ownerPrefix);
      expect(localMutate).toHaveBeenCalledOnce();
      const surviving = mode === 'rejected' ? original : concurrent;
      expect(readMissingHostDrafts(ownerPrefix)).toEqual(
        mode === 'confirmed' ? [] : [{ sessionId: sessionKey, text: surviving, updatedAt }],
      );

      bridge.resetForTest();
      activeText.clear();
      localList.mockResolvedValueOnce({ revision: 2, drafts: mode === 'rejected' ? [] : [draft] });
      await createBridge(options).hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey)).toEqual(mode === 'confirmed' ? edited : surviving);
    },
  );

  it.each([
    'local-nonempty',
    'local-same-as-host',
    'local-pending-ownership',
    'remote-nonempty',
    'other-window-newer',
    'other-window-same-timestamp',
    'other-window-in-flight',
  ] as const)(
    'retires a clock-rolled-back displayed replay after replacement acknowledgement: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `clock-rollback-replace-${mode}`;
      const key = ownerPrefix + sessionKey;
      const futureAt = Date.now() + 60_000;
      const displayed = plainTextToComposerDocument('future dated replay');
      const edited = plainTextToComposerDocument('newer user edit');
      const otherWindowDoc = plainTextToComposerDocument('other window edit');
      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1, text: displayed, updatedAt: futureAt, missingHostHandler: true,
      })).toBe(true);
      localList.mockRejectedValueOnce(new Error('No handler registered'));
      let local = mode !== 'local-pending-ownership' && mode !== 'remote-nonempty';
      let device: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: () => local,
        resolveRemoteSessionDeviceId: () => device,
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey)).toEqual(displayed);

      if (mode === 'other-window-newer') {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1, text: otherWindowDoc, updatedAt: futureAt + 10_000, missingHostHandler: true,
        })).toBe(true);
      } else if (mode === 'other-window-same-timestamp') {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1, text: otherWindowDoc, updatedAt: futureAt, missingHostHandler: true,
        })).toBe(true);
      }

      if (mode === 'remote-nonempty') {
        device = 'mac-mini';
        bridge.resumeLegacyDrafts();
      }
      activeText.set(sessionKey, edited);
      if (mode !== 'remote-nonempty') bridge.stageLocalTextEdit(sessionKey, edited);

      const ackRecord = {
        sessionKey,
        text: 'newer user edit',
        richDoc: edited,
        richDocText: 'newer user edit',
        attachments: [],
        revision: 4,
        updatedAt: Date.now(),
      };
      if (mode === 'remote-nonempty') {
        remoteInvoke.mockResolvedValueOnce({ applied: true, revision: 4, draft: ackRecord });
        await bridge.pushText(sessionKey, edited);
      } else if (mode === 'other-window-in-flight') {
        const pending = Promise.withResolvers<unknown>();
        localMutate.mockReturnValueOnce(pending.promise);
        const push = bridge.pushText(sessionKey, edited);
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1, text: otherWindowDoc, updatedAt: futureAt + 5_000, missingHostHandler: true,
        })).toBe(true);
        pending.resolve({ applied: true, revision: 4, draft: ackRecord });
        await push;
      } else {
        localMutate.mockResolvedValueOnce({
          applied: mode !== 'local-same-as-host',
          revision: 4,
          draft: ackRecord,
        });
        await bridge.pushText(sessionKey, edited);
      }

      if (mode === 'local-pending-ownership') {
        expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{ text: edited }]);
        expect(readMissingHostDrafts(ownerPrefix)[0].updatedAt).toBeGreaterThan(futureAt);
        local = true;
        bridge.resumeLegacyDrafts();
      }

      const preservedOtherWindow = mode.startsWith('other-window-');
      expect(readMissingHostDrafts(ownerPrefix)).toEqual(
        preservedOtherWindow
          ? [expect.objectContaining({ sessionId: sessionKey, text: otherWindowDoc })]
          : [],
      );

      bridge.resetForTest();
      activeText.clear();
      device = null;
      local = mode !== 'remote-nonempty';
      localList.mockResolvedValueOnce({
        revision: 4,
        drafts: mode === 'remote-nonempty' ? [] : [ackRecord],
      });
      await createBridge({
        isKnownLocalSession: () => local,
        resolveRemoteSessionDeviceId: () => device,
      }).hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey)).toEqual(
        preservedOtherWindow ? otherWindowDoc : edited,
      );
    },
  );

  it.each(['clear', 'setText', 'reconnect'] as const)('withdraws synced attachments with a fallback on %s', async mode => {
    const sessionKey = 'fallback-files';
    const text = await seedMissingHandlerDraft(sessionKey);
    const { bridge, connect, reconnect } = connectableHostBridge();
    const file = hostImage();
    const record = { sessionKey, text: '', revision: 3, updatedAt: Date.now(), attachments: [file] };
    localMutate.mockRejectedValueOnce(new Error('No handler registered'));
    localList.mockResolvedValueOnce({ drafts: [record], revision: 3 });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    connect();
    expect(activeText.get(sessionKey)).toEqual(text);
    const synced = activeAttachments.get(sessionKey)!;
    expect(synced.map(item => item.id)).toEqual([file.id]);
    const local = mode === 'clear' ? [] : [{ ...droppedImage, id: mode === 'setText' ? file.id : 'local' }];
    activeAttachments.set(sessionKey, mode === 'setText' ? local : [...synced, ...local]);
    const clearedAt = Date.now() + 100;
    if (mode === 'reconnect') {
      localList.mockResolvedValueOnce({ drafts: [], revision: 4, clearedBySessionKey: { [sessionKey]: clearedAt } });
      await reconnect(2);
    } else {
      localPushCb?.({ sessionKey, op: mode, draft: null, revision: 4, updatedAt: clearedAt, clearedAt },
        { dataOwnerId: ownerId, ownerGeneration: 1 });
    }
    expect(activeText.get(sessionKey)).toBeNull();
    expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
    expect(activeAttachments.get(sessionKey)).toEqual(local);
    await bridge.syncAttachmentDiff(sessionKey, activeAttachments.get(sessionKey)!);
    expect(localMutate).not.toHaveBeenCalledWith(expect.objectContaining({
      op: 'addAttachment', attachment: expect.objectContaining({ mediaUrl: file.mediaUrl }),
    }), expect.anything());
  });

  it.each(['add', 'remove', 'rich text', 'matching'])('checks Host text independently of attachment timestamps: %s', async mode => {
    const sessionKey = 'local-attachment';
    const text = await seedMissingHandlerDraft(sessionKey);
    const { bridge, connect, reconnect } = connectableHostBridge();
    const record = {
      sessionKey, revision: 3, updatedAt: Date.now() + 100, attachments: mode === 'remove' ? [] : [hostImage()],
      text: mode === 'matching' || mode === 'rich text' ? 'fallback' : 'older Host text',
      ...(mode === 'rich text' ? { richDoc: { ...text, attrs: { align: 'right' } }, richDocText: 'fallback' } : {}),
    };
    if (mode === 'remove') localList.mockResolvedValueOnce({ drafts: [], revision: 1 });
    if (mode !== 'matching') localMutate.mockRejectedValueOnce(new Error('No handler registered'));
    localList.mockResolvedValueOnce({ drafts: [record], revision: 3 });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    if (mode === 'remove') {
      connect();
      await reconnect(2);
    }
    expect(activeText.get(sessionKey)).toEqual(text);
    expect(activeAttachments.get(sessionKey)?.map(item => item.id)).toEqual(record.attachments.map(item => item.id));
    expect(readMissingHostDrafts(ownerPrefix)).toHaveLength(mode === 'matching' ? 0 : 1);
    bridge.resetForTest();
    activeText.clear();
    localList.mockRejectedValueOnce(new Error('No handler registered'));
    await createBridge().hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(mode === 'matching' ? undefined : text);
  });

  it.each(['typing', 'deleting', 'composing'] as const)('protects buffered %s during Host fallback hydration', async mode => {
    const sessionKey = 'local-buffer';
    await seedMissingHandlerDraft(sessionKey);
    const typed = mode === 'typing' ? plainTextToComposerDocument('fresh') : null;
    const flushEditor = vi.fn();
    const bridge = createBridge({ flushEditor });
    const list = Promise.withResolvers<unknown>();
    localList.mockReturnValueOnce(list.promise);
    const hydration = bridge.hydrateOwner(ownerId, ownerPrefix);
    if (mode === 'composing') bridge.setImeComposing(true, sessionKey);
    else flushEditor.mockImplementationOnce(() => {
      activeText.set(sessionKey, typed);
      pendingLocalTimerKeys.add(sessionKey);
    });
    list.resolve({ drafts: [], revision: 2 });
    await hydration;
    expect(activeText.get(sessionKey) ?? null).toEqual(typed);
    expect(appliedCalls).toEqual([]);
  });

  it.each(['reconnect', 'live', 'edited', 'older', 'older-first', 'other-window', 'remount', 'empty push', 'older empty push'] as const)('reconciles a visible Host fallback with a clear: %s', async mode => {
    const sessionKey = 'local-visible';
    const fallback = await seedMissingHandlerDraft(sessionKey);
    const flushEditor = vi.fn();
    const { bridge, connect, reconnect } = connectableHostBridge({ flushEditor });
    localList.mockRejectedValueOnce(new Error('UNSUPPORTED_CAPABILITY'));
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    connect();
    expect(activeText.get(sessionKey)).toEqual(fallback);
    if (mode === 'remount') {
      const copy = { ...fallback };
      activeText.set(sessionKey, copy);
      localMutate.mockRejectedValueOnce(new Error('No handler registered'));
      await bridge.pushText(sessionKey, copy);
    }
    const typed = plainTextToComposerDocument('fresh');
    if (mode === 'edited') flushEditor.mockImplementationOnce(() => {
      activeText.set(sessionKey, typed);
      bridge.stageLocalTextEdit(sessionKey, typed);
      pendingLocalTimerKeys.add(sessionKey);
    });
    const emptyPush = mode === 'empty push' || mode === 'older empty push';
    const older = mode === 'older' || mode === 'older empty push';
    const clearedAt = older ? 1 : Date.now() + 1;
    if (mode === 'older-first') {
      localPushCb?.({ sessionKey, op: 'clear', draft: null, revision: 6, updatedAt: 1, clearedAt: 1 },
        { dataOwnerId: ownerId, ownerGeneration: 1 });
      expect(activeText.get(sessionKey)).toEqual(fallback);
    }
    if (mode === 'other-window') {
      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + sessionKey, {
        v: 1, text: typed, updatedAt: clearedAt + 1, missingHostHandler: true,
      })).toBe(true);
    }
    if (emptyPush || mode === 'live' || mode === 'other-window') {
      localPushCb?.({ sessionKey, op: emptyPush ? 'setText' : 'clear', draft: null, revision: 7, updatedAt: clearedAt, clearedAt },
        { dataOwnerId: ownerId, ownerGeneration: 1 });
    } else {
      localList.mockResolvedValueOnce({ drafts: [], revision: 7, clearedBySessionKey: { [sessionKey]: clearedAt } });
      await reconnect(2);
    }
    if (mode === 'other-window') expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{ sessionId: sessionKey, text: typed }]);
    if (emptyPush) expect(readMissingHostDrafts(ownerPrefix)).toHaveLength(older ? 1 : 0);
    expect(activeText.get(sessionKey)).toEqual(mode === 'edited' ? typed : older ? fallback : null);
    expect(localMutate).toHaveBeenCalledTimes(mode === 'remount' ? 2 : 1);
  });

  it.each(['original', 'edited', 'replaced', 'intermediate'] as const)(
    'clears only the captured future legacy version while ownership is pending: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = 'pending-legacy-clear';
      const key = ownerPrefix + sessionKey;
      const futureAt = Date.now() + 60_000;
      expect(writePersistedComposerDraft(key, plainTextToComposerDocument('original'), futureAt)).toBe(true);
      const options = { isKnownLocalSession: () => false };
      const first = createBridge(options);
      await first.hydrateOwner(ownerId, ownerPrefix);
      if (mode !== 'original') first.stageLocalTextEdit(sessionKey, plainTextToComposerDocument('first'));
      if (mode === 'intermediate') first.stageLocalTextEdit(sessionKey, plainTextToComposerDocument('again'));
      const replacement = plainTextToComposerDocument('second');
      const replaced = mode === 'replaced' || mode === 'intermediate';
      if (replaced) {
        expect(writePersistedComposerDraft(key, replacement, futureAt + 1)).toBe(true);
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([{ sessionId: sessionKey, text: replacement, updatedAt: futureAt + 1 }]);
      }
      await first.pushClear(sessionKey);
      expect(readPersistedComposerDrafts(ownerPrefix)).toEqual(
        replaced ? [{ sessionId: sessionKey, text: replacement, updatedAt: futureAt + 1 }] : [],
      );
    },
  );

  it.each(['local', 'remote', 'resolved-before-clear', 'newer'] as const)('retires deferred draft on clear: %s', async mode => {
    const sessionKey = 'late-owner';
    const text = plainTextToComposerDocument('discarded');
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, text)).toBe(true);
    let resolved = false;
    const bridge = createBridge({
      isKnownLocalSession: () => resolved && mode === 'local',
      resolveRemoteSessionDeviceId: () => resolved && mode !== 'local' ? 'mac-mini' : null,
    });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    if (mode === 'newer') {
      expect(writePersistedComposerDraft(ownerPrefix + sessionKey, plainTextToComposerDocument('later'), Date.now() + 10000)).toBe(true);
    }
    resolved = mode === 'resolved-before-clear';
    remoteInvoke.mockResolvedValue({ applied: true, draft: null, revision: 2 });
    await bridge.pushClear(sessionKey, mode === 'local' ? 'manual' : 'sent');
    if (mode === 'newer') {
      expect(readPersistedComposerDrafts(ownerPrefix)).toMatchObject([{ text: plainTextToComposerDocument('later') }]);
      return;
    }
    resolved = true;
    bridge.resumeLegacyDrafts();
    if (mode !== 'local') await bridge.syncRemoteDraft('mac-mini', sessionKey);
    expect(activeText.get(sessionKey)).toBeUndefined();
    expect(localMutate).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'importLegacy' }));
    expect(remoteInvoke).not.toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL,
      [expect.objectContaining({ op: 'setText' })]);
    expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
  });

  it.each(['listed', 'missing', 'older', 'older-listed', 'wrong-owner', 'composing', 'list-newer'] as const)('handles a Host clear before fallback hydration: %s', async mode => {
    const sessionKey = 'local-early-clear';
    const text = await seedMissingHandlerDraft(sessionKey);
    const list = Promise.withResolvers<unknown>();
    localList.mockReturnValueOnce(list.promise);
    const bridge = createBridge();
    const hydration = bridge.hydrateOwner(ownerId, ownerPrefix);
    if (mode === 'composing') bridge.setImeComposing(true, sessionKey);
    const clearedAt = mode.startsWith('older') || mode === 'list-newer' ? 1 : Date.now() + 1;
    localPushCb?.({ sessionKey, op: 'clear', draft: null, revision: 7, updatedAt: clearedAt, clearedAt },
      { dataOwnerId: mode === 'wrong-owner' ? 'other' : ownerId, ownerGeneration: 1 });
    if (mode === 'listed' || mode === 'older-listed' || mode === 'list-newer') {
      list.resolve({ drafts: [], revision: 8, clearedBySessionKey: { [sessionKey]: mode === 'list-newer' ? Date.now() + 1 : clearedAt } });
    } else list.reject(new Error('No handler registered'));
    await hydration;
    const expected = mode.startsWith('older') || mode === 'wrong-owner' ? text : undefined;
    expect(activeText.get(sessionKey)).toEqual(expected);
    bridge.resetForTest();
    activeText.clear();
    localList.mockRejectedValueOnce(new Error('No handler registered'));
    await createBridge().hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(expected);
  });

  it.each(['older', 'equal', 'manual'] as const)('reconciles a failed legacy import after an early clear: %s', async mode => {
    setDataOwnerGeneration(ownerId, 1);
    const sessionKey = 'legacy-early-clear';
    const text = plainTextToComposerDocument('offline');
    const updatedAt = Date.now();
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, text, updatedAt)).toBe(true);
    const pending = Promise.withResolvers<unknown>();
    localMutate.mockReturnValueOnce(pending.promise);
    localList.mockRejectedValue(new Error('No handler registered'));
    const { bridge, connect, reconnect } = connectableHostBridge({ isKnownLocalSession: () => true });
    const hydration = bridge.hydrateOwner(ownerId, ownerPrefix);
    connect();
    const clearedAt = mode === 'equal' ? updatedAt : updatedAt - 1;
    localPushCb?.({ sessionKey, op: 'clear', draft: null, revision: 7, updatedAt: clearedAt, clearedAt },
      { dataOwnerId: ownerId, ownerGeneration: 1 });
    if (mode === 'manual') await bridge.pushClear(sessionKey);
    pending.reject(new Error('No handler registered'));
    await hydration;
    expect(activeText.get(sessionKey)).toEqual(mode === 'older' ? text : undefined);
    await reconnect(2);
    expect(appliedCalls).toHaveLength(mode === 'older' ? 1 : 0);
  });

  it.each(['covered', 'newer'])('defers Host clear until local ownership is confirmed: %s', async mode => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'late-local';
    const text = plainTextToComposerDocument('legacy');
    const clearedAt = Date.now();
    const covered = mode === 'covered';
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, text, clearedAt + (covered ? 0 : 1))).toBe(true);
    localList.mockRejectedValue(new Error('No handler registered'));
    localMutate.mockRejectedValue(new Error('No handler registered'));
    let local = false;
    const bridge = createBridge({ isKnownLocalSession: () => local });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    localPushCb?.({ sessionKey, op: 'clear', draft: null, revision: 7, updatedAt: clearedAt, clearedAt },
      { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(readPersistedComposerDrafts(ownerPrefix)).toMatchObject([{ sessionId: sessionKey, text }]);
    local = true;
    bridge.resumeLegacyDrafts();
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    expect(readPersistedComposerDrafts(ownerPrefix)).toHaveLength(covered ? 0 : 1);
    bridge.resetForTest();
    activeText.clear();
    await createBridge({ isKnownLocalSession: () => true }).hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(covered ? undefined : text);
  });

  it('keeps a deferred draft on clear from a different Host projection', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'late-remote';
    const text = plainTextToComposerDocument('remote only');
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, text)).toBe(true);
    let device: string | null = null;
    const bridge = createBridge({ isKnownLocalSession: () => false, resolveRemoteSessionDeviceId: () => device });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const clearedAt = Date.now() + 1;
    localPushCb?.({ sessionKey, op: 'clear', draft: null, revision: 7, updatedAt: clearedAt, clearedAt },
      { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(readPersistedComposerDrafts(ownerPrefix)).toMatchObject([{ sessionId: sessionKey, text }]);
    device = 'mac-mini';
    bridge.resumeLegacyDrafts();
    expect(activeText.get(sessionKey)).toEqual(text);
  });

  it.each(['direct', 'displayed', 'direct replacement', 'displayed replacement', 'direct already empty', 'direct cleared'] as const)(
    'retires only the captured replay after remote empty acknowledgement: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = 'remote-empty-recovery';
      const key = ownerPrefix + sessionKey;
      const futureAt = Date.now() + 60_000;
      const original = plainTextToComposerDocument('recovered');
      const replacement = plainTextToComposerDocument('another window');
      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1, text: original, updatedAt: futureAt, missingHostHandler: true,
      })).toBe(true);
      let device: string | null = null;
      const direct = mode.startsWith('direct');
      const bridge = createBridge({
        isKnownLocalSession: () => !direct,
        resolveRemoteSessionDeviceId: () => device,
      });
      localList.mockResolvedValueOnce({ revision: 1, drafts: [] });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey)).toEqual(original);
      activeText.set(sessionKey, null);
      if (direct) bridge.stageLocalTextEdit(sessionKey, null);
      const updatedAt = direct ? futureAt + 1 : futureAt;
      expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{ updatedAt }]);
      device = 'mac-mini';
      const pending = Promise.withResolvers<unknown>();
      remoteInvoke.mockReturnValueOnce(pending.promise);
      const write = bridge.pushText(sessionKey, null);
      const replaced = mode.endsWith('replacement');
      if (replaced) {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1, text: replacement, updatedAt, missingHostHandler: true,
        })).toBe(true);
      }
      pending.resolve({
        applied: mode !== 'direct already empty' && mode !== 'direct cleared',
        revision: 2,
        draft: null,
        ...(mode === 'direct cleared' ? { clearedAt: Date.now() + 1000 } : {}),
      });
      await write;
      expect(readMissingHostDrafts(ownerPrefix)).toEqual(
        replaced ? [{ sessionId: sessionKey, text: replacement, updatedAt }] : [],
      );
    },
  );

  it.each(['deleted', 'already empty', 'newer', 'offline', 'switched'])('bounds replay cleanup after remote text deletion: %s', async mode => {
    const sessionKey = 'remote-delete';
    const fallback = await seedMissingHandlerDraft(sessionKey);
    const newer = plainTextToComposerDocument('another window');
    let device: string | null = null;
    const options = { resolveRemoteSessionDeviceId: () => device };
    const bridge = createBridge(options);
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(fallback);
    device = 'mac-mini';
    activeText.set(sessionKey, null);
    if (mode === 'offline') remoteInvoke.mockRejectedValueOnce(new Error('offline'));
    else remoteInvoke.mockResolvedValueOnce({ applied: mode !== 'already empty', draft: null, revision: 3 });
    const write = bridge.pushText(sessionKey, null);
    if (mode === 'switched') device = 'other-device';
    if (mode === 'newer') expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + sessionKey, {
      v: 1, text: newer, updatedAt: Date.now() + 10000, missingHostHandler: true,
    })).toBe(true);
    await write;
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
    bridge.resetForTest();
    if (mode === 'offline' || mode === 'switched') {
      expect(readMissingHostDrafts(ownerPrefix)[0].text).toEqual(fallback);
      return;
    }
    activeText.clear();
    device = null;
    await createBridge(options).hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(mode === 'newer' ? newer : undefined);
  });

  it.each(['remote', 'local', 'manual', 'list'] as const)('defers Host retirement of an unowned replay: %s', async mode => {
    const sessionKey = 'pending-replay';
    const text = await seedMissingHandlerDraft(sessionKey);
    let local = false;
    let device: string | null = null;
    const bridge = createBridge({ isKnownLocalSession: () => local, resolveRemoteSessionDeviceId: () => device });
    const clearedAt = Date.now() + 10;
    if (mode === 'list') localList.mockResolvedValueOnce({ revision: 7, drafts: [], clearedBySessionKey: { [sessionKey]: clearedAt } });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    if (mode !== 'list') localPushCb?.({ sessionKey, op: 'clear', draft: null, revision: 7, updatedAt: clearedAt, clearedAt },
      { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(activeText.get(sessionKey)).toEqual(text);
    expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{ text }]);
    if (mode === 'manual') await bridge.pushClear(sessionKey);
    local = mode === 'local';
    device = local ? null : 'mac-mini';
    bridge.resumeLegacyDrafts();
    expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
    if (local) expect(activeText.get(sessionKey)).toBeNull();
    if (local || mode === 'manual') expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
    else expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toMatchObject([{ snapshot: { text, dirtyText: true } }]);
  });

  it.each(['remote', 'remote-empty', 'remote-rollback', 'legacy-newer', 'replay-newer', 'before-push', 'local'] as const)('retains staged edits until ownership resolves: %s', async mode => {
    const sessionKey = 'pending-replay-edit';
    const initial = await seedMissingHandlerDraft(sessionKey);
    const withLegacy = mode === 'legacy-newer' || mode === 'replay-newer';
    const futureAt = Date.now() + 60_000;
    const legacyAt = futureAt + (mode === 'legacy-newer' ? 1 : -1);
    if (mode === 'remote-rollback' || withLegacy) {
      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + sessionKey, {
        v: 1, text: initial, updatedAt: futureAt, missingHostHandler: true,
      })).toBe(true);
    }
    if (withLegacy) {
      expect(writePersistedComposerDraft(ownerPrefix + sessionKey, initial, legacyAt)).toBe(true);
      expect(writePersistedRemoteComposerDraft(ownerPrefix + sessionKey, {
        v: 1, deviceId: 'mac-mini', sessionKey, text: plainTextToComposerDocument('old snapshot'),
        dirtyText: true, revision: 1, updatedAt: Date.now() - 5000,
      })).toBe(true);
    }
    let local = false;
    let device: string | null = null;
    const bridge = createBridge({ isKnownLocalSession: () => local, resolveRemoteSessionDeviceId: () => device });
    localList.mockResolvedValueOnce({ revision: 1, drafts: [] });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(initial);
    if (mode === 'remote-rollback') {
      const previousAt = readMissingHostDrafts(ownerPrefix)[0].updatedAt;
      bridge.stageLocalTextEdit(sessionKey, plainTextToComposerDocument('intermediate edit'));
      expect(readMissingHostDrafts(ownerPrefix)[0].updatedAt).toBeGreaterThan(previousAt);
    }
    const edited = mode === 'remote-empty' ? null : plainTextToComposerDocument('edited before index');
    activeText.set(sessionKey, edited);
    bridge.stageLocalTextEdit(sessionKey, edited);
    if (mode !== 'before-push') {
      localMutate.mockResolvedValueOnce({
        applied: true,
        revision: 2,
        draft: edited
          ? { sessionKey, text: 'edited before index', richDoc: edited, attachments: [], revision: 2, updatedAt: Date.now() }
          : null,
      });
      await bridge.pushText(sessionKey, edited);
    }
    if (withLegacy) {
      const [saved] = readPersistedComposerDrafts(ownerPrefix);
      expect(saved.text).toEqual(edited);
      expect(saved.updatedAt).toBeGreaterThan(Math.max(futureAt, legacyAt));
    } else {
      expect(readMissingHostDrafts(ownerPrefix)).toHaveLength(1);
    }
    if (mode === 'local') {
      local = true;
      bridge.resumeLegacyDrafts();
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
      return;
    }
    device = 'mac-mini';
    const olderRemote = {
      sessionKey,
      text: 'stale remote',
      richDoc: plainTextToComposerDocument('stale remote'),
      attachments: [],
      revision: 1,
      updatedAt: Date.now() - 5000,
    };
    const channels: string[] = [];
    let currentRemote: typeof olderRemote | null = olderRemote;
    remoteInvoke.mockImplementation(async (_dev: string, channel: string, args?: unknown[]) => {
      channels.push(channel);
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mutation = args?.[0] as { op: string; text?: string; richDoc?: JSONContent | null } | undefined;
        if (mutation?.op === 'setText') {
          currentRemote = mutation.text?.trim()
            ? { sessionKey, text: mutation.text, richDoc: mutation.richDoc ?? plainTextToComposerDocument(mutation.text), attachments: [], revision: 2, updatedAt: Date.now() }
            : null;
          return { applied: true, revision: 2, draft: currentRemote };
        }
      }
      return { revision: currentRemote ? currentRemote.revision : 2, draft: currentRemote };
    });
    await bridge.syncRemoteDraft(device, sessionKey);
    expect(channels[0]).toBe(COMPOSER_DRAFT_MUTATE_CHANNEL);
    expect(remoteInvoke).toHaveBeenCalledWith(device, COMPOSER_DRAFT_MUTATE_CHANNEL,
      [expect.objectContaining({ op: 'setText', richDoc: edited })]);
    expect(activeText.get(sessionKey)).toEqual(edited);
    expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
  });

  it.each([-1, 0, 1])('hands off the newest durable text with a replay timestamp offset of %i', async offset => {
    const sessionKey = 'mixed-handoff';
    const replay = await seedMissingHandlerDraft(sessionKey);
    const legacy = plainTextToComposerDocument('legacy');
    const updatedAt = readMissingHostDrafts(ownerPrefix)[0].updatedAt - offset;
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, legacy, updatedAt)).toBe(true);
    let device: string | null = null;
    const bridge = createBridge({ isKnownLocalSession: () => false, resolveRemoteSessionDeviceId: () => device });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(replay);
    activeText.set(sessionKey, { ...replay });
    device = 'mac-mini';
    bridge.resumeLegacyDrafts();
    const text = offset >= 0 ? replay : legacy;
    expect(activeText.get(sessionKey)).toEqual(text);
    expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toMatchObject([{ snapshot: { text, dirtyText: true } }]);
    await bridge.syncRemoteDraft(device, sessionKey);
    expect(remoteInvoke).toHaveBeenCalledWith(device, COMPOSER_DRAFT_MUTATE_CHANNEL,
      [expect.objectContaining({ op: 'setText', richDoc: text })]);
  });

  it.each(['sent', 'confirmed', 'push', 'newer', 'same text newer'] as const)('retires a replay-only draft on remote handoff: %s', async mode => {
    const sessionKey = 'replay-only';
    const text = await seedMissingHandlerDraft(sessionKey);
    const newer = mode === 'same text newer' ? text : plainTextToComposerDocument('other window');
    const otherWindow = mode === 'newer' || mode === 'same text newer';
    expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
    let device: string | null = null;
    const options = { resolveRemoteSessionDeviceId: () => device };
    const bridge = createBridge(options);
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(text);
    device = 'mac-mini';
    const updatedAt = Date.now();
    if (otherWindow) expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + sessionKey, {
      v: 1, text: newer, updatedAt: updatedAt + 10000, missingHostHandler: true,
    })).toBe(true);
    if (mode === 'push') {
      remotePushCb?.({ deviceId: device, channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
        payload: { sessionKey, op: 'clear', draft: null, revision: 3, updatedAt, clearedAt: updatedAt } });
    } else {
      const draft = { sessionKey, text: 'fallback', revision: 2, attachments: [], updatedAt };
      remoteInvoke.mockResolvedValueOnce({ applied: true, draft, revision: 2 });
      await bridge.pushText(sessionKey, text);
      if (mode === 'confirmed') expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      activeText.set(sessionKey, null);
      remoteInvoke.mockResolvedValueOnce({ applied: true, draft: null, revision: 3, clearedAt: updatedAt });
      await bridge.pushClear(sessionKey, 'sent');
    }
    bridge.resetForTest();
    activeText.clear();
    device = null;
    await createBridge(options).hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(otherWindow ? newer : undefined);
  });

  it.each(['untouched', 'edited', 'pending', 'composing', 'older'])('projects a winning remote snapshot over a restored fallback: %s', async mode => {
    const sessionKey = 'deferred-snapshot';
    const key = ownerPrefix + sessionKey;
    const fallback = await seedMissingHandlerDraft(sessionKey);
    const remote = plainTextToComposerDocument('remote edit');
    const updatedAt = Date.now();
    expect(writePersistedComposerDraft(key, fallback, updatedAt)).toBe(true);
    expect(writePersistedRemoteComposerDraft(key, {
      v: 1, sessionKey, deviceId: 'mac-mini', text: remote, dirtyText: true, revision: 2,
      updatedAt: updatedAt + (mode === 'older' ? -1000 : 1000),
    })).toBe(true);
    let device: string | null = null;
    const bridge = createBridge({ isKnownLocalSession: () => false, resolveRemoteSessionDeviceId: () => device });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(fallback);
    const current = mode === 'edited' ? plainTextToComposerDocument('local edit') : { ...fallback };
    activeText.set(sessionKey, current);
    if (mode === 'pending') pendingLocalTimerKeys.add(sessionKey);
    if (mode === 'composing') bridge.setImeComposing(true, sessionKey);
    device = 'mac-mini';
    bridge.resumeLegacyDrafts();
    expect(activeText.get(sessionKey)).toEqual(mode === 'untouched' ? remote : current);
  });

  it.each([
    ['dirty-empty', 'untouched'],
    ['dirty-empty', 'edited'],
    ['dirty-empty', 'pending'],
    ['dirty-empty', 'composing'],
    ['dirty-empty', 'older'],
    ['pending-clear', 'untouched'],
    ['pending-clear', 'edited'],
    ['pending-clear', 'pending'],
    ['pending-clear', 'composing'],
    ['pending-clear', 'older'],
    ['replay-only-empty', 'untouched'],
  ] as const)('reconciles a winning empty remote snapshot over a restored fallback: %s (%s)', async (kind, mode) => {
    const sessionKey = 'deferred-empty-snapshot';
    const key = ownerPrefix + sessionKey;
    const fallback = await seedMissingHandlerDraft(sessionKey);
    const updatedAt = Date.now();
    if (kind !== 'replay-only-empty') {
      expect(writePersistedComposerDraft(key, fallback, updatedAt)).toBe(true);
    }
    const snapshotAt = updatedAt + (mode === 'older' ? -1000 : 1000);
    expect(writePersistedRemoteComposerDraft(key, {
      v: 1,
      sessionKey,
      deviceId: 'mac-mini',
      text: null,
      revision: 2,
      updatedAt: snapshotAt,
      ...(kind === 'pending-clear'
        ? { pendingClear: { reason: 'sent', clearedAt: snapshotAt } }
        : { dirtyText: true }),
    })).toBe(true);
    let device: string | null = null;
    const bridge = createBridge({ isKnownLocalSession: () => false, resolveRemoteSessionDeviceId: () => device });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(fallback);
    const current = mode === 'edited' ? plainTextToComposerDocument('local edit') : { ...fallback };
    activeText.set(sessionKey, current);
    if (mode === 'pending') pendingLocalTimerKeys.add(sessionKey);
    if (mode === 'composing') bridge.setImeComposing(true, sessionKey);
    device = 'mac-mini';
    bridge.resumeLegacyDrafts();
    expect(activeText.get(sessionKey)).toEqual(mode === 'untouched' ? null : current);
    if (mode === 'untouched') {
      expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
    }
  });

  it.each([
    'untouched',
    'empty-snapshot',
    'pending-clear',
    'edited',
    'retyped',
    'pending',
    'composing',
  ] as const)('projects a winning remote snapshot over an untouched Host projection: %s', async mode => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = `deferred-host-projection-${mode}`;
    const key = ownerPrefix + sessionKey;
    const now = Date.now();
    const legacy = plainTextToComposerDocument('deferred legacy');
    const hostText = plainTextToComposerDocument('stale host projection');
    const remote = plainTextToComposerDocument('newer remote snapshot');
    const edited = plainTextToComposerDocument('local edit');
    const snapshotText = mode === 'empty-snapshot' || mode === 'pending-clear' ? null : remote;
    expect(writePersistedComposerDraft(key, legacy, now)).toBe(true);
    expect(writePersistedRemoteComposerDraft(key, {
      v: 1,
      sessionKey,
      deviceId: 'mac-mini',
      text: snapshotText,
      revision: 2,
      updatedAt: now + 1000,
      ...(mode === 'pending-clear'
        ? { pendingClear: { reason: 'sent', clearedAt: now + 1000 } }
        : { dirtyText: true }),
    })).toBe(true);
    let device: string | null = null;
    const bridge = createBridge({ isKnownLocalSession: () => false, resolveRemoteSessionDeviceId: () => device });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    localPushCb?.({
      sessionKey,
      op: 'setText',
      revision: 1,
      updatedAt: now + 500,
      draft: { sessionKey, revision: 1, text: 'stale host projection', attachments: [], updatedAt: now + 500 },
    }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(activeText.get(sessionKey)).toEqual(hostText);
    const current = mode === 'edited' ? edited : { ...hostText };
    activeText.set(sessionKey, current);
    if (mode === 'edited' || mode === 'retyped') bridge.stageLocalTextEdit(sessionKey, current);
    if (mode === 'pending') pendingLocalTimerKeys.add(sessionKey);
    if (mode === 'composing') bridge.setImeComposing(true, sessionKey);
    device = 'mac-mini';
    bridge.resumeLegacyDrafts();
    const replacesHost = mode === 'untouched' || mode === 'empty-snapshot' || mode === 'pending-clear';
    expect(activeText.get(sessionKey)).toEqual(replacesHost ? snapshotText : current);
    if (mode === 'untouched') {
      expect(bridge.hasUnacknowledgedText(sessionKey, activeText.get(sessionKey) ?? null)).toBe(true);
      remoteInvoke.mockRejectedValueOnce(new Error('offline'));
      await bridge.pushText(sessionKey, activeText.get(sessionKey) ?? null);
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toMatchObject([
        { localKey: sessionKey, snapshot: { deviceId: 'mac-mini', text: remote, dirtyText: true } },
      ]);
    }
  });

  it.each(['resume', 'open-direct', 'offline-stale-get', 'startup-remote', 'same-session'] as const)(
    'retargets a replay-only recovery before remote hydration: %s',
    async mode => {
      const sessionKey = 'replay-only-retarget';
      let fallback: JSONContent;
      let device: string | null = mode === 'startup-remote' ? 'mac-mini' : null;
      const options = { isKnownLocalSession: () => false, resolveRemoteSessionDeviceId: () => device };
      let bridge: ReturnType<typeof createBridge>;
      if (mode === 'same-session') {
        setDataOwnerGeneration(ownerId, 1);
        Object.assign(window.electronAPI!, { hostClientMode: true });
        fallback = plainTextToComposerDocument('fallback');
        bridge = createBridge(options);
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        localMutate.mockRejectedValueOnce(new Error('No handler registered'));
        activeText.set(sessionKey, fallback);
        bridge.stageLocalTextEdit(sessionKey, fallback);
        await bridge.pushText(sessionKey, fallback);
      } else {
        fallback = await seedMissingHandlerDraft(sessionKey);
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
        bridge = createBridge(options);
        await bridge.hydrateOwner(ownerId, ownerPrefix);
      }
      expect(activeText.get(sessionKey)).toEqual(fallback);
      device = 'mac-mini';
      if (mode === 'resume') bridge.resumeLegacyDrafts();
      const olderRecord = {
        sessionKey,
        text: 'older remote',
        richDoc: plainTextToComposerDocument('older remote'),
        attachments: [],
        revision: 1,
        updatedAt: Date.now() - 5000,
      };
      const channels: string[] = [];
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        channels.push(channel);
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
          if (mode === 'offline-stale-get') throw new Error('offline');
          const mutation = args[0] as ComposerDraftMutation;
          if (mutation.op === 'setText') {
            return {
              applied: true,
              revision: 2,
              draft: {
                sessionKey,
                text: mutation.text,
                richDoc: mutation.richDoc,
                attachments: [],
                revision: 2,
                updatedAt: Date.now(),
              },
            };
          }
        }
        return {
          draft: mode === 'offline-stale-get'
            ? olderRecord
            : {
                sessionKey,
                text: 'fallback',
                richDoc: fallback,
                attachments: [],
                revision: 2,
                updatedAt: Date.now(),
              },
          revision: mode === 'offline-stale-get' ? 1 : 2,
        };
      });
      await bridge.syncRemoteDraft('mac-mini', sessionKey);
      expect(channels[0]).toBe(COMPOSER_DRAFT_MUTATE_CHANNEL);
      expect(activeText.get(sessionKey)).toEqual(fallback);
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toMatchObject([
        {
          localKey: sessionKey,
          snapshot: {
            deviceId: 'mac-mini',
            text: fallback,
            ...(mode === 'offline-stale-get' ? { dirtyText: true } : {}),
          },
        },
      ]);
      bridge.resetForTest();
      activeText.clear();
      const restarted = createBridge({ isKnownLocalSession: () => false, resolveRemoteSessionDeviceId: () => 'mac-mini' });
      await restarted.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey)).toEqual(fallback);
    },
  );

  it.each([false, true])('retires only the captured replay on remote handoff ACK after rollback (replacement=%s)', async replace => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'handoff-rollback';
    const key = ownerPrefix + sessionKey;
    const now = Date.now();
    const future = now + 60_000;
    const original = plainTextToComposerDocument('original');
    const handoff = plainTextToComposerDocument('handoff');
    const later = plainTextToComposerDocument('another window');
    expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
      v: 1, text: original, updatedAt: future, missingHostHandler: true,
    })).toBe(true);
    let device: string | null = null;
    const options = { isKnownLocalSession: () => false, resolveRemoteSessionDeviceId: () => device };
    const bridge = createBridge(options);
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    });
    const ack = Promise.withResolvers<unknown>();
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string) =>
      channel === COMPOSER_DRAFT_GET_CHANNEL ? { sessionKey, revision: 0, draft: null } : ack.promise);
    let sync: Promise<unknown>;
    try {
      bridge.stageLocalTextEdit(sessionKey, plainTextToComposerDocument('first edit'));
      activeText.set(sessionKey, handoff);
      bridge.stageLocalTextEdit(sessionKey, handoff);
      device = 'mac-mini';
      bridge.resumeLegacyDrafts();
      sync = bridge.syncRemoteDraft(device, sessionKey);
      await vi.waitFor(() => expect(remoteInvoke).toHaveBeenCalledWith(device, COMPOSER_DRAFT_MUTATE_CHANNEL, [
        expect.objectContaining({ op: 'setText', text: 'handoff' }),
      ]));
    } finally {
      quota.mockRestore();
    }
    expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{ text: original }]);
    expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
    if (replace) expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
      v: 1, text: later, updatedAt: future + 1, gestureAt: now + 1000, missingHostHandler: true,
    })).toBe(true);
    ack.resolve({
      applied: true, revision: 1,
      draft: { sessionKey, revision: 1, text: 'handoff', attachments: [], updatedAt: now },
    });
    await sync;
    expect(readMissingHostDrafts(ownerPrefix).map(item => item.text)).toEqual(replace ? [later] : []);
    bridge.resetForTest();
    activeText.clear();
    device = null;
    await createBridge(options).hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(replace ? later : handoff);
  });

  it.each(['other-window-legacy', 'captured-legacy'] as const)(
    'retires only the captured legacy version on remote handoff ACK after rollback: %s',
    async mode => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `handoff-rollback-legacy-${mode}`;
      const key = ownerPrefix + sessionKey;
      const now = Date.now();
      const future = now + 60_000;
      const handoff = plainTextToComposerDocument('handoff-a');
      const otherWindow = plainTextToComposerDocument('legacy-b');
      if (mode === 'captured-legacy') {
        expect(writePersistedComposerDraft(key, handoff, future + 2, true, { gestureAt: now })).toBe(true);
      }
      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1, text: handoff, updatedAt: future + 2, gestureAt: now, missingHostHandler: true,
      })).toBe(true);
      const device = 'mac-mini';
      const options = { isKnownLocalSession: () => false, resolveRemoteSessionDeviceId: () => device };
      const bridge = createBridge(options);
      const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('Storage full', 'QuotaExceededError');
      });
      const ack = Promise.withResolvers<unknown>();
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string) =>
        channel === COMPOSER_DRAFT_GET_CHANNEL ? { sessionKey, revision: 0, draft: null } : ack.promise);
      let sync: Promise<unknown>;
      try {
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        sync = bridge.syncRemoteDraft(device, sessionKey);
        await vi.waitFor(() => expect(remoteInvoke).toHaveBeenCalledWith(device, COMPOSER_DRAFT_MUTATE_CHANNEL, [
          expect.objectContaining({ op: 'setText', text: 'handoff-a' }),
        ]));
      } finally {
        quota.mockRestore();
      }
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
      if (mode === 'other-window-legacy') {
        expect(writePersistedComposerDraft(key, otherWindow, future + 1, true, { gestureAt: now + 1000 })).toBe(true);
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1, text: otherWindow, updatedAt: future + 1, gestureAt: now + 1000, missingHostHandler: true,
        })).toBe(false);
      }
      ack.resolve({
        applied: true,
        revision: 1,
        draft: { sessionKey, revision: 1, text: 'handoff-a', attachments: [], updatedAt: now },
      });
      await sync;
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      expect(readPersistedComposerDrafts(ownerPrefix).map(item => item.text)).toEqual(
        mode === 'other-window-legacy' ? [otherWindow] : [],
      );
    },
  );

  it.each(['write', 'snapshot', 'late failure', 'adopted-newer', 'newer', 'clock-rollback'] as const)('retires local replay on remote legacy handoff: %s', async mode => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'handoff';
    const key = ownerPrefix + sessionKey;
    const text = plainTextToComposerDocument('edited');
    const newer = plainTextToComposerDocument('another window');
    const legacyUpdatedAt = mode === 'clock-rollback' ? Date.now() + 60_000 : Date.now();
    expect(writePersistedComposerDraft(key, text, legacyUpdatedAt)).toBe(true);
    let device: string | null = null;
    const options = { isKnownLocalSession: () => false, resolveRemoteSessionDeviceId: () => device };
    const bridge = createBridge(options);
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const pending = Promise.withResolvers<unknown>();
    localMutate.mockReturnValueOnce(pending.promise);
    if (mode !== 'clock-rollback') {
      bridge.stageLocalTextEdit(sessionKey, text);
      const save = bridge.pushText(sessionKey, text);
      if (mode !== 'late failure') {
        pending.reject(new Error('No handler registered'));
        await save;
        expect(readMissingHostDrafts(ownerPrefix)).toHaveLength(1);
      }
      device = 'mac-mini';
      if (mode === 'snapshot') expect(writePersistedRemoteComposerDraft(key, {
        v: 1, deviceId: device, sessionKey, text, updatedAt: Date.now(), revision: 2,
      })).toBe(true);
      if (mode === 'adopted-newer') expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1, text: newer, updatedAt: Date.now() + 1000, missingHostHandler: true,
      })).toBe(true);
      bridge.resumeLegacyDrafts();
      if (mode === 'adopted-newer') {
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toMatchObject([{ snapshot: { text: newer, dirtyText: true } }]);
      }
      if (mode === 'newer') expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1, text: newer, updatedAt: Date.now() + 1000, missingHostHandler: true,
      })).toBe(true);
      if (mode === 'late failure') {
        pending.reject(new Error('No handler registered'));
        await save;
      }
    } else {
      device = 'mac-mini';
      bridge.resumeLegacyDrafts();
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toMatchObject([{ snapshot: { text, dirtyText: true, updatedAt: legacyUpdatedAt } }]);
    }
    expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
    activeText.set(sessionKey, null);
    remoteInvoke.mockResolvedValue({ applied: true, draft: null, revision: 3, clearedAt: Date.now() });
    await bridge.pushClear(sessionKey);
    expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
    bridge.resetForTest();
    activeText.clear();
    device = null;
    await createBridge(options).hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(mode === 'newer' ? newer : undefined);
  });

  it.each(['clear', 'empty', 'already empty', 'failed', 'failed non-empty'])('retires a known local legacy draft after %s', async mode => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'local-known';
    const text = plainTextToComposerDocument('old text');
    const edited = plainTextToComposerDocument('edited text');
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, text)).toBe(true);
    localList.mockRejectedValue(new Error('No handler registered'));
    localMutate.mockRejectedValue(new Error('No handler registered'));
    const bridge = createBridge({ isKnownLocalSession: () => true });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(text);
    if (mode === 'clear') await bridge.pushClear(sessionKey);
    else if (mode === 'failed non-empty') {
      activeText.set(sessionKey, edited);
      bridge.stageLocalTextEdit(sessionKey, edited);
      localMutate.mockRejectedValueOnce(new Error('transient error'));
      await bridge.pushText(sessionKey, edited);
      expect(localMutate.mock.calls.at(-1)?.[0]).toMatchObject({ op: 'setText', text: 'edited text' });
    } else {
      activeText.set(sessionKey, null);
      bridge.stageLocalTextEdit(sessionKey, null);
      if (mode !== 'failed') localMutate.mockResolvedValueOnce({ applied: mode === 'empty', draft: null, revision: 2 });
      await bridge.pushText(sessionKey, null);
      expect(localMutate.mock.calls.at(-1)?.[0]).toMatchObject({ op: 'setText', text: '' });
    }
    expect(readPersistedComposerDrafts(ownerPrefix)).toHaveLength(mode === 'failed non-empty' ? 1 : 0);
    bridge.resetForTest();
    activeText.clear();
    await createBridge({ isKnownLocalSession: () => true }).hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(mode === 'failed non-empty' ? text : undefined);
  });

  it.each(['side-chat', 'outside-page', 'unsupported', 'no handler', 'denied', 'missing', 'deleted', 'failed', 'cleared', 'remote', 'owner-change'] as const)(
    'checks local ownership outside the filtered cache: %s', async mode => {
      const sessionKey = 'outside-cache';
      const text = plainTextToComposerDocument('saved local');
      expect(writePersistedComposerDraft(ownerPrefix + sessionKey, text)).toBe(true);
      const row = {
        id: sessionKey, title: sessionKey, workingDir: null, agentKind: 'cc', model: 'test',
        source: mode === 'side-chat' ? 'side-chat' : 'cindy-make', status: mode === 'deleted' ? 'deleted' : 'active',
        createdAt: '2026-09-12T00:00:00Z', updatedAt: '2026-09-12T00:00:00Z', _count: { messages: 1 },
      };
      if (mode === 'outside-page') {
        expect(writePersistedRemoteComposerDraft(ownerPrefix + sessionKey, {
          v: 1, sessionKey, deviceId: 'other-device', text: plainTextToComposerDocument('foreign'),
          updatedAt: Date.now(), revision: 1, dirtyText: true,
        })).toBe(true);
      }
      const result = Promise.withResolvers<typeof row[]>();
      const requested = Promise.withResolvers<void>();
      const getMany = vi.fn(() => {
        requested.resolve();
        return result.promise;
      });
      const get = vi.fn(async () => row);
      const fallback = mode === 'unsupported' || mode === 'no handler';
      Object.assign(window.electronAPI!, { localDb: { sessions: { getMany, get } }, hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      let device: string | null = null;
      const bridge = createBridge({ resolveRemoteSessionDeviceId: () => device, isKnownLocalSession: () => false });
      const hydration = bridge.hydrateOwner(ownerId, ownerPrefix);
      await Promise.race([hydration, requested.promise]);
      expect(getMany).toHaveBeenCalledExactlyOnceWith([sessionKey]);
      if (mode === 'cleared') await bridge.pushClear(sessionKey);
      if (mode === 'remote') {
        device = 'mac-mini';
        bridge.resumeLegacyDrafts();
      }
      if (mode === 'owner-change') {
        getMany.mockResolvedValueOnce([]);
        setDataOwnerGeneration(ownerId, 2);
      }
      if (fallback || mode === 'side-chat' || mode === 'outside-page') {
        localList.mockResolvedValueOnce({ revision: 2, drafts: [{
          sessionKey, text: 'saved local', attachments: [], revision: 2, updatedAt: Date.now(),
        }] });
      }
      if (mode === 'unsupported') result.reject(new Error('[UNSUPPORTED_CAPABILITY] missing batch'));
      else if (mode === 'no handler') result.reject(new Error("No handler registered for 'local-db:sessions:get-many'"));
      else if (mode === 'denied') result.reject(new Error('[PERMISSION_DENIED] denied'));
      else if (mode === 'failed') result.reject(new Error('offline'));
      else result.resolve(mode === 'missing' ? [] : [row]);
      await hydration;
      if (mode === 'owner-change') {
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(getMany).toHaveBeenCalledTimes(2);
        expect(getMany).toHaveBeenLastCalledWith([sessionKey]);
      }
      expect(get).toHaveBeenCalledTimes(fallback ? 1 : 0);
      bridge.resumeLegacyDrafts();
      const imports = localMutate.mock.calls.filter(([mutation]) => mutation.op === 'importLegacy');
      if (fallback || mode === 'side-chat' || mode === 'outside-page') {
        expect(activeText.get(sessionKey)).toEqual(text);
        expect(imports).toHaveLength(1);
        expect(imports[0][0].entries).toMatchObject([{ sessionKey, text: 'saved local' }]);
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
      } else {
        expect(imports).toEqual([]);
        if (mode === 'remote') expect(activeText.get(sessionKey)).toEqual(text);
        else expect(readPersistedComposerDrafts(ownerPrefix)).toHaveLength(mode === 'cleared' ? 0 : 1);
      }
    },
  );

  it.each(['offline', 'rejected', 'cleared'])('resumes deferred import on reconnect: %s', async mode => {
    setDataOwnerGeneration(ownerId, 1);
    const sessionKey = 'late-local';
    const text = plainTextToComposerDocument('saved');
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, text)).toBe(true);
    let local = false;
    const { bridge, connect, onConnection } = connectableHostBridge({ isKnownLocalSession: () => local });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    connect();
    if (mode === 'offline') onConnection('disconnected', 1);
    localMutate.mockImplementationOnce(async () => {
      if (mode !== 'offline' || !online) throw new Error('offline');
      return { applied: true, draft: null, revision: 2 };
    });
    let online = false;
    local = true;
    bridge.resumeLegacyDrafts();
    bridge.resumeLegacyDrafts();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(readPersistedComposerDrafts(ownerPrefix)).toHaveLength(1);
    if (mode === 'cleared') await bridge.pushClear(sessionKey);
    onConnection('disconnected', 1);
    online = true;
    localList.mockResolvedValueOnce({ revision: 1, drafts: [] }).mockResolvedValueOnce({ revision: 2, drafts: [
      { sessionKey, text: 'saved', revision: 2, updatedAt: Date.now(), attachments: [] },
    ] });
    onConnection('connected', 2);
    onConnection('connected', 2);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(localMutate.mock.calls.filter(([mutation]) => mutation.op === 'importLegacy')).toHaveLength(mode === 'rejected' ? 2 : 1);
    expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
    expect(activeText.get(sessionKey)).toEqual(mode === 'cleared' ? undefined : text);
  });

  it.each(['clear', 'setText', 'list', 'rejected write'] as const)('isolates a handed-off draft from a local Host %s', async mode => {
    const sessionKey = 'late-remote';
    const text = await seedMissingHandlerDraft(sessionKey);
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, text)).toBe(true);
    let device: string | null = null;
    const { bridge, connect, reconnect } = connectableHostBridge({
      isKnownLocalSession: () => false, resolveRemoteSessionDeviceId: () => device,
    });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    connect();
    expect(activeText.get(sessionKey)).toEqual(text);
    const pending = Promise.withResolvers<unknown>();
    if (mode === 'rejected write') localMutate.mockReturnValueOnce(pending.promise);
    const save = mode === 'rejected write' ? bridge.pushText(sessionKey, text) : undefined;
    device = 'mac-mini';
    if (save) expect(writePersistedRemoteComposerDraft(ownerPrefix + sessionKey, {
      v: 1, deviceId: device, sessionKey, text, updatedAt: Date.now() + 1, revision: 2,
    })).toBe(true);
    bridge.resumeLegacyDrafts();
    await new Promise(resolve => setTimeout(resolve, 0));
    const updatedAt = Date.now() + 1;
    const before = appliedCalls.length;
    const draft = { sessionKey, text: 'local only', attachments: [], revision: 7, updatedAt };
    if (mode === 'rejected write') {
      pending.resolve({ applied: false, draft, revision: 7 });
      await save;
    } else if (mode === 'list') {
      localList.mockResolvedValueOnce({ revision: 7, drafts: [], clearedBySessionKey: { [sessionKey]: updatedAt } });
      await reconnect(2);
    } else {
      localPushCb?.({ sessionKey, op: mode, revision: 7, updatedAt,
        ...(mode === 'clear' ? { draft: null, clearedAt: updatedAt } : { draft }),
      }, { dataOwnerId: ownerId, ownerGeneration: 1 });
    }
    expect(activeText.get(sessionKey)).toEqual(text);
    expect(appliedCalls).toHaveLength(before);
    expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toMatchObject([{ localKey: sessionKey, snapshot: { deviceId: device, text } }]);
  });

  it('resumes local migration only after positive ownership and only once', async () => {
    let local = false;
    const key = 'late-local';
    expect(writePersistedComposerDraft(ownerPrefix + key, plainTextToComposerDocument('local'))).toBe(true);
    const bridge = createBridge({ isKnownLocalSession: () => local });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    expect(localMutate).not.toHaveBeenCalled();
    local = true;
    bridge.resumeLegacyDrafts();
    bridge.resumeLegacyDrafts();
    expect(localMutate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      op: 'importLegacy', entries: [expect.objectContaining({ sessionKey: key, text: 'local' })],
    }));
    await vi.waitFor(() => expect(readPersistedComposerDrafts(ownerPrefix)).toHaveLength(0));
  });

  it('isolates missing-handler edits and respects a later Host tombstone across restarts', async () => {
    Object.assign(window.electronAPI!, { hostClientMode: true });
    setDataOwnerGeneration(ownerId, 1);
    const key = 'local-fallback';
    const text = plainTextToComposerDocument('private');
    const unavailable = new Error('UNSUPPORTED_CAPABILITY');
    localList.mockRejectedValue(unavailable);
    localMutate.mockRejectedValue(unavailable);
    const first = createBridge();
    await first.hydrateOwner(ownerId, ownerPrefix);
    first.stageLocalTextEdit(key, text);
    await first.pushText(key, text);
    first.resetForTest();
    async function restart(owner: string, generation: number) {
      ownerId = owner;
      setDataOwnerGeneration(owner, generation);
      activeText.clear();
      const bridge = createBridge();
      await bridge.hydrateOwner(owner, currentOwnerPrefix());
      bridge.resetForTest();
      return activeText.get(key);
    }
    expect(await restart('user-2', 2)).toBeUndefined();
    localList.mockResolvedValueOnce({ drafts: [], revision: 1 });
    expect(await restart('user-1', 3)).toEqual(text);
    localList.mockResolvedValueOnce({ drafts: [], revision: 7, clearedBySessionKey: { [key]: Date.now() + 1 } });
    expect(await restart('user-1', 4)).toBeUndefined();
    expect(await restart('user-1', 5)).toBeUndefined();
    expect(localMutate).toHaveBeenCalledOnce();
  });

  it('does not reconcile future-dated legacy text after a manual clear during list', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'legacy-clear-during-list';
    const updatedAt = Date.now() + 60_000;
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, plainTextToComposerDocument('discarded'), updatedAt)).toBe(true);
    const bridge = createBridge({ isKnownLocalSession: () => true });
    localMutate.mockResolvedValueOnce({ applied: false, revision: 1, draft: null });
    localMutate.mockResolvedValueOnce({ applied: true, revision: 2, draft: null });
    localList.mockImplementationOnce(async () => {
      await bridge.pushClear(sessionKey, 'manual');
      const attachment: ComposerDraftAttachment = {
        id: 'after-clear', name: 'a.pdf', stagedPath: '/tmp/a.pdf', ext: '.pdf', size: 8,
        category: 'pdf', mimeType: 'application/pdf', addedAt: Date.now(),
      };
      return {
        revision: 3,
        drafts: [{ sessionKey, text: '', attachments: [attachment], revision: 3, updatedAt: Date.now() }],
        clearedBySessionKey: {},
      };
    });

    await bridge.hydrateOwner(ownerId, ownerPrefix);

    expect(localMutate.mock.calls.map(([mutation]) => mutation.op)).toEqual(['importLegacy', 'clear']);
    expect(activeText.get(sessionKey) ?? null).toBeNull();
    expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
  });

  it.each(['import', 'list'])('retires future-dated legacy text cleared before %s fails', async phase => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'legacy-clear-before-failure';
    const text = plainTextToComposerDocument('discarded');
    expect(writePersistedComposerDraft(ownerPrefix + sessionKey, text, Date.now() + 60_000)).toBe(true);
    const bridge = createBridge({ isKnownLocalSession: () => true });
    const clearThenFail = async () => {
      await bridge.pushClear(sessionKey, 'manual');
      throw new Error("No handler registered for 'composer-draft:" + (phase === 'import' ? 'mutate' : 'list') + "'");
    };
    if (phase === 'import') localMutate.mockImplementationOnce(clearThenFail);
    else localList.mockImplementationOnce(clearThenFail);

    await bridge.hydrateOwner(ownerId, ownerPrefix);

    expect(localMutate.mock.calls.map(([mutation]) => mutation.op)).toEqual(['importLegacy', 'clear']);
    expect(activeText.get(sessionKey) ?? null).toBeNull();
    expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
  });

  it('keeps a same-timestamp legacy replacement written by another window during list', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'legacy-replaced-during-list';
    const key = ownerPrefix + sessionKey;
    const updatedAt = Date.now() + 60_000;
    const replacement = plainTextToComposerDocument('replacement');
    expect(writePersistedComposerDraft(key, plainTextToComposerDocument('original'), updatedAt)).toBe(true);
    localList.mockImplementationOnce(async () => {
      writePersistedComposerDraft(key, replacement, updatedAt);
      return {
        revision: 1,
        drafts: [{ sessionKey, text: 'original', attachments: [], revision: 1, updatedAt }],
        clearedBySessionKey: {},
      };
    });

    await createBridge({ isKnownLocalSession: () => true }).hydrateOwner(ownerId, ownerPrefix);

    expect(localMutate.mock.calls[0]?.[0]).toMatchObject({ op: 'importLegacy', entries: [{ text: 'original' }] });
    expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([{ sessionId: sessionKey, text: replacement, updatedAt }]);
  });

  it('migrates legacy localStorage drafts to Host and removes legacy keys after confirmation', async () => {
    writePersistedComposerDraft(
      `${ownerPrefix}${NEW_MAKER_DRAFT_KEY}`,
      plainTextToComposerDocument('legacy new task'),
    );
    expect(readPersistedComposerDrafts(ownerPrefix)).toHaveLength(1);

    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);

    expect(localMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        op: 'importLegacy',
        entries: [
          expect.objectContaining({
            sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
            text: 'legacy new task',
          }),
        ],
      }),
    );
    expect(readPersistedComposerDrafts(ownerPrefix)).toHaveLength(0);
  });

  it('keeps an unconfirmed local file in its slot when a Host record arrives without it', async () => {
    const sessionKey = 'keep-unconfirmed-attachment';
    const hostAttachment: ComposerDraftAttachment = {
      id: 'host-a', name: 'a.pdf', stagedPath: '/tmp/a.pdf', ext: '.pdf', size: 8,
      category: 'pdf', mimeType: 'application/pdf', addedAt: 1,
    };
    const localAttachment: AttachedFile = {
      id: 'local-b', name: 'b.pdf', path: '/tmp/b.pdf', ext: '.pdf', size: 8,
      category: 'pdf', mimeType: 'application/pdf',
    };
    const listed = { sessionKey, text: 'base', attachments: [hostAttachment], revision: 2, updatedAt: 100 };
    const stamp = { dataOwnerId: ownerId, ownerGeneration: 1 };
    setDataOwnerGeneration(ownerId, stamp.ownerGeneration);
    localList.mockResolvedValueOnce({ drafts: [listed], revision: 2, clearedBySessionKey: {} });
    localMutate.mockResolvedValue({ applied: false, revision: 2, draft: null });
    try {
      setComposerDraftOwner(ownerId);
      await waitForComposerDraftHydration();
      const draft = getDraft(sessionKey)!;
      saveDraft(sessionKey, { ...draft, attachments: [localAttachment, ...draft.attachments] });
      localPushCb?.({ sessionKey, op: 'setText', revision: 3, updatedAt: 200,
        draft: { ...listed, revision: 3, updatedAt: 200 } }, stamp);
      expect(getDraft(sessionKey)?.attachments.map((file) => file.id)).toEqual(['local-b', 'host-a']);

      localPushCb?.({ sessionKey, op: 'removeAttachment', revision: 4, updatedAt: 300,
        draft: { ...listed, text: '', attachments: [], revision: 4, updatedAt: 300 } }, stamp);
      expect(getDraft(sessionKey)?.attachments ?? []).toEqual([]);
    } finally {
      clearDraft(sessionKey);
      setComposerDraftOwner(null);
      resetComposerDraftSyncForTest();
    }
  });

  it('drops a host-confirmed attachment removed remotely after switching owners and back', async () => {
    const sessionKey = 'owner-switch-removed-attachment';
    const hostAttachment = {
      id: 'host-a', name: 'a.pdf', stagedPath: '/tmp/a.pdf', ext: '.pdf', size: 8,
      category: 'pdf' as const, mimeType: 'application/pdf', addedAt: 1,
    };
    activeText.set(sessionKey, plainTextToComposerDocument('base'));
    activeAttachments.set(sessionKey, [
      { id: 'host-a', name: 'a.pdf', path: '/tmp/a.pdf', ext: '.pdf', size: 8, category: 'pdf', mimeType: 'application/pdf' },
    ]);
    localList.mockResolvedValueOnce({
      drafts: [{ sessionKey, text: 'base', attachments: [hostAttachment], revision: 2, updatedAt: 100 }],
      revision: 2,
      clearedBySessionKey: {},
    });

    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    expect(activeAttachments.get(sessionKey)?.map((item) => item.id)).toEqual(['host-a']);

    ownerId = 'user-2';
    bridge.resetOwnerState();
    ownerId = 'user-1';
    bridge.resetOwnerState();
    appliedCalls = [];
    localList.mockResolvedValueOnce({
      drafts: [{ sessionKey, text: 'base', attachments: [], revision: 3, updatedAt: 200 }],
      revision: 3,
      clearedBySessionKey: {},
    });

    await bridge.hydrateOwner(ownerId, ownerPrefix);

    expect(appliedCalls.at(-1)?.update.attachments?.map((item) => item.id)).toEqual([]);
    expect(activeAttachments.get(sessionKey)).toEqual([]);
  });

  it('defers incoming remote events during IME composition and applies them on composition end', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    bridge.setImeComposing(true);

    const event: ComposerDraftChangedEvent = {
      sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
      op: 'setText',
      revision: 3,
      updatedAt: 2000,
      sourceDeviceId: 'iphone-1',
      draft: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        text: 'from iphone',
        attachments: [],
        revision: 3,
        updatedAt: 2000,
      },
    };
    localPushCb?.(event, { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(appliedCalls).toHaveLength(0);

    bridge.setImeComposing(false);
    expect(appliedCalls).toHaveLength(1);
    expect(appliedCalls[0].localKey).toBe(NEW_MAKER_DRAFT_KEY);
  });

  describe('text typed through an IME', () => {
    const sessionKey = 'remote-sess-ime';
    const typedText = '仓库的管理应该去';
    const composingText = "仓库的管理应该去ge'ren'hua";
    const committedText = '仓库的管理应该去个人化';
    const doc = plainTextToComposerDocument;
    let editorText = new Map<string, JSONContent | null>();
    let sentTexts: string[] = [];
    let hostRevision = 0;

    beforeEach(() => {
      vi.useFakeTimers();
      editorText = new Map();
      sentTexts = [];
      hostRevision = 0;
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        const mutation = args[0] as ComposerDraftMutation;
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL && mutation.op === 'setText') {
          sentTexts.push(mutation.text);
        }
        hostRevision += 1;
        return { applied: true, draft: null, revision: hostRevision };
      });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    function type(text: string) {
      editorText.set(sessionKey, doc(text));
    }

    async function persistTimerFires(bridge: ReturnType<typeof createBridge>) {
      pendingLocalTimerKeys.delete(sessionKey);
      await bridge.pushText(sessionKey, activeText.get(sessionKey) ?? null);
    }

    function createEditorBridge() {
      return createBridge({
        flushEditor: (localKey) => {
          const latest = editorText.get(localKey) ?? null;
          if (JSON.stringify(latest) === JSON.stringify(activeText.get(localKey) ?? null)) return;
          activeText.set(localKey, latest);
          pendingLocalTimerKeys.add(localKey);
        },
      });
    }

    async function startComposing() {
      const bridge = createEditorBridge();
      await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
      type(typedText);
      bridge.setImeComposing(true, sessionKey);
      type(composingText);
      activeText.set(sessionKey, doc(composingText));
      return bridge;
    }

    it('syncs the text committed before the composition while the pinyin is still being typed', async () => {
      const bridge = await startComposing();
      await persistTimerFires(bridge);

      expect(sentTexts).toEqual([typedText]);
    });

    it('syncs only the committed text after the composition ends, even when a save from the composition lands late', async () => {
      const bridge = await startComposing();
      type(committedText);
      bridge.setImeComposing(false);
      await persistTimerFires(bridge);
      await vi.advanceTimersByTimeAsync(IME_COMMIT_SETTLE_MS);
      expect(pendingLocalTimerKeys.has(sessionKey)).toBe(true);
      await persistTimerFires(bridge);

      expect(sentTexts).toEqual([typedText, committedText]);
    });

    it('syncs a commit that keeps the composed text as is without waiting for another save', async () => {
      const bridge = await startComposing();
      await persistTimerFires(bridge);
      type(composingText);
      bridge.setImeComposing(false);
      await vi.advanceTimersByTimeAsync(IME_COMMIT_SETTLE_MS);

      expect(sentTexts).toEqual([typedText, composingText]);
    });

    it('restores the last acknowledged local text when the IME commit supersedes a pending write', async () => {
      const draftKey = 'local-ime-draft';
      const bridge = createEditorBridge();
      await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

      const finalDoc = doc(committedText);
      await bridge.pushText(draftKey, finalDoc);

      let acknowledgeWrite!: (value: unknown) => void;
      localMutate.mockImplementationOnce(() => new Promise(resolve => { acknowledgeWrite = resolve; }));
      const earlierDoc = doc(typedText);
      const earlierWrite = bridge.pushText(draftKey, earlierDoc);

      activeText.set(draftKey, earlierDoc);
      editorText.set(draftKey, earlierDoc);
      bridge.setImeComposing(true, draftKey);
      activeText.set(draftKey, finalDoc);
      editorText.set(draftKey, finalDoc);
      bridge.setImeComposing(false);
      await bridge.pushText(draftKey, finalDoc);
      await vi.advanceTimersByTimeAsync(IME_COMMIT_SETTLE_MS);

      expect(localMutate).toHaveBeenCalledTimes(2);
      acknowledgeWrite({ applied: true, draft: null, revision: 2 });
      await earlierWrite;

      expect(localMutate.mock.calls.map(([mutation]) => mutation.text)).toEqual([
        committedText, typedText, committedText,
      ]);
    });

    it.each(['before-unmount', 'after-unmount'] as const)('drains a closing local draft behind an outstanding write %s', async (replyOrder) => {
      const draftKey = 'local-ime-closing';
      const token = {};
      const bridge = createEditorBridge();
      await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
      let acknowledgeWrite!: (value: unknown) => void;
      localMutate.mockImplementationOnce(() => new Promise(resolve => { acknowledgeWrite = resolve; }));
      const earlierWrite = bridge.pushText(draftKey, doc(typedText));
      activeText.set(draftKey, doc(typedText));
      editorText.set(draftKey, doc(typedText));
      bridge.setImeComposing(true, draftKey, 'confirmed', undefined, token);
      activeText.set(draftKey, doc(committedText));
      editorText.set(draftKey, doc(committedText));
      bridge.flushImeDeferredText();
      expect(localMutate).toHaveBeenCalledTimes(1);

      if (replyOrder === 'after-unmount') bridge.setImeComposing(false, draftKey, 'cancelled', undefined, token);
      acknowledgeWrite({ applied: true, draft: null, revision: 2 });
      await earlierWrite;

      expect(localMutate.mock.calls.map(([mutation]) => mutation.text)).toEqual([typedText, committedText]);
      if (replyOrder === 'before-unmount') bridge.setImeComposing(false, draftKey, 'cancelled', undefined, token);
    });

    it('keeps syncing committed words, never pinyin, while the user keeps typing through the IME', async () => {
      const bridge = await startComposing();
      type(committedText);
      bridge.setImeComposing(false);
      bridge.setImeComposing(true, sessionKey);
      type(`${committedText}gai'zao`);
      activeText.set(sessionKey, doc(`${committedText}gai'zao`));
      await persistTimerFires(bridge);
      type(`${committedText}改造`);
      bridge.setImeComposing(false);
      await vi.advanceTimersByTimeAsync(IME_COMMIT_SETTLE_MS);
      await persistTimerFires(bridge);

      expect(sentTexts).toEqual([committedText, `${committedText}改造`]);
    });

    it('keeps the text being composed when another device edits the same draft meanwhile', async () => {
      const bridge = await startComposing();
      remotePushCb?.({
        deviceId: 'mac-mini',
        channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
        payload: {
          sessionKey, op: 'setText', revision: 5, updatedAt: 2000,
          draft: { sessionKey, text: 'typed on phone', attachments: [], revision: 5, updatedAt: 2000 },
        },
      });

      type(committedText);
      activeText.set(sessionKey, doc(committedText));
      bridge.setImeComposing(false);

      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(committedText);
    });

    it('keeps the text being composed when a refresh finds the draft cleared elsewhere', async () => {
      const bridge = await startComposing();
      await persistTimerFires(bridge);
      remoteInvoke.mockImplementationOnce(async () => ({
        sessionKey, revision: 9, draft: null, clearedAt: 3000,
      }));
      await bridge.syncRemoteDraft('mac-mini', sessionKey);

      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(composingText);
    });

    it('does not bring back a draft the user sent before the composition settled', async () => {
      const bridge = await startComposing();
      bridge.setImeComposing(false);
      editorText.delete(sessionKey);
      activeText.delete(sessionKey);
      await bridge.pushClear(sessionKey, 'sent');
      await bridge.pushText(sessionKey, doc(composingText));
      await vi.advanceTimersByTimeAsync(IME_COMMIT_SETTLE_MS);

      expect(sentTexts).toEqual([]);
    });

    it('saves the word just committed when the page closes before the composition settles', async () => {
      const draftKey = 'ime-page-close';
      let editorDoc = doc(typedText);
      const saveEditor = () => saveDraft(draftKey, { text: editorDoc, attachments: [] }, { silent: true });
      setComposerDraftOwner('ime-page-close-owner');
      await vi.advanceTimersByTimeAsync(0);
      const unregister = registerDraftFlush(draftKey, saveEditor);
      try {
        saveEditor();
        setComposerDraftImeComposing(true, draftKey);
        editorDoc = doc(composingText);
        saveEditor();
        editorDoc = doc(committedText);
        setComposerDraftImeComposing(false);
        localMutate.mockClear();
        flushComposerDraftPersistence();

        const sent = localMutate.mock.calls
          .map(([mutation]) => mutation as ComposerDraftMutation)
          .flatMap((mutation) => (mutation.op === 'setText' ? [mutation.text] : []));
        expect(sent).toEqual([committedText]);
      } finally {
        unregister();
        resetComposerDraftSyncForTest();
        setComposerDraftOwner(null);
      }
    });

    it('saves the text being composed when the page is closing', async () => {
      const bridge = await startComposing();
      bridge.flushImeDeferredText();

      expect(sentTexts).toEqual([composingText]);
    });
  });

  it('notifies provisional draft cleanup when a remote peer clears local __new__', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const clearedSpy = vi.fn();
    bridge.onRemoteNewSessionDraftCleared(clearedSpy);

    localPushCb?.(
      {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'clear',
        draft: null,
        revision: 5,
        updatedAt: 3000,
        clearedAt: 3000,
        sourceDeviceId: 'iphone-1',
      },
      { dataOwnerId: ownerId, ownerGeneration: 1 },
    );

    expect(clearedSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, localKey: remoteNewMakerDraftKey('mac-mini') },
    { sessionKey: 'remote-sess-1', localKey: 'remote-sess-1' },
  ])('refreshes an open clean draft on reconnect and stops after closing ($sessionKey)', async ({ sessionKey, localKey }) => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const oldDraft = { sessionKey, text: 'old draft', attachments: [], revision: 1, updatedAt: 1000 };
    remoteInvoke.mockResolvedValueOnce({ sessionKey, draft: oldDraft, revision: 1 });
    await bridge.syncRemoteDraft('mac-mini', sessionKey);
    expect(activeText.get(localKey)).toEqual(plainTextToComposerDocument('old draft'));

    remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
    const stopWatching = bridge.watchRemoteDraft('mac-mini', sessionKey);
    await bridge.pushText(localKey, plainTextToComposerDocument('old draft'));
    expect(remoteInvoke).toHaveBeenCalledTimes(2);

    remoteInvoke.mockClear();
    const newDraft = { ...oldDraft, text: 'edited on host', revision: 2, updatedAt: 2000 };
    remoteInvoke.mockResolvedValue({ sessionKey, draft: newDraft, revision: 2 });
    bridge.markRemoteDeviceReconnected('other-device');
    bridge.observeRemoteDevicePresence({ deviceId: 'mac-mini', online: false });
    bridge.observeRemoteDevicePresence({ deviceId: 'mac-mini', online: true });
    await bridge.markRemoteDeviceReconnected('mac-mini');
    expect(activeText.get(localKey)).toEqual(plainTextToComposerDocument('edited on host'));
    expect(remoteInvoke).toHaveBeenCalledExactlyOnceWith('mac-mini', COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]);
    remoteInvoke.mockClear();
    bridge.observeRemoteDevicePresence({ deviceId: 'mac-mini', online: true });
    await Promise.resolve();
    expect(remoteInvoke).not.toHaveBeenCalled();

    stopWatching();
    await bridge.markRemoteDeviceReconnected('mac-mini');
    await Promise.resolve();
    await Promise.resolve();
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it.each(['failed', 'superseded'] as const)('keeps a reconnect refresh queued after an earlier read is %s', async (readResult) => {
    const deviceId = 'mac-mini';
    const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
    const localKey = remoteNewMakerDraftKey(deviceId);
    const oldDraft = { sessionKey, text: 'old draft', attachments: [], revision: 1, updatedAt: 1000 };
    const supersededDraft = { ...oldDraft, text: 'stale connection', revision: 2 };
    const newDraft = { ...oldDraft, text: 'latest on host', revision: 3 };
    remoteInvoke.mockResolvedValueOnce({ sessionKey, draft: oldDraft, revision: 1 });
    const bridge = createBridge();
    const stopWatching = bridge.watchRemoteDraft(deviceId, sessionKey);
    await vi.waitFor(() => expect(activeText.get(localKey)).toEqual(plainTextToComposerDocument('old draft')));

    let finishRead!: () => void;
    remoteInvoke.mockClear();
    remoteInvoke.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finishRead = readResult === 'failed'
        ? () => reject(new Error('[NOT_CONNECTED] previous connection closed'))
        : () => resolve({ sessionKey, draft: supersededDraft, revision: 2 });
    }));
    remoteInvoke.mockResolvedValueOnce({ sessionKey, draft: newDraft, revision: 3 });
    const firstReconnect = bridge.markRemoteDeviceReconnected(deviceId);
    await vi.waitFor(() => expect(remoteInvoke).toHaveBeenCalledTimes(1));
    const nextReconnect = bridge.markRemoteDeviceReconnected(deviceId);
    finishRead();
    await Promise.all([firstReconnect, nextReconnect]);
    expect(activeText.get(localKey)).toEqual(plainTextToComposerDocument('latest on host'));
    expect(appliedCalls.map(({ update }) => update.text)).toEqual([
      plainTextToComposerDocument('old draft'),
      plainTextToComposerDocument('latest on host'),
    ]);
    expect(remoteInvoke.mock.calls).toEqual([
      [deviceId, COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]],
      [deviceId, COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]],
    ]);
    stopWatching();
  });

  it('queues offline remote clear and flushes it when the remote device reconnects', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const key = remoteNewMakerDraftKey('mac-mini');

    remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
    await bridge.pushClear(key, 'sent');

    remoteInvoke.mockResolvedValueOnce({
      applied: true,
      draft: null,
      revision: 7,
      clearedAt: 4000,
    });
    bridge.markRemoteDeviceReconnected('mac-mini');
    await Promise.resolve();
    await Promise.resolve();

    expect(remoteInvoke).toHaveBeenLastCalledWith(
      'mac-mini',
      COMPOSER_DRAFT_MUTATE_CHANNEL,
      [
        expect.objectContaining({
          op: 'clear',
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          reason: 'sent',
        }),
      ],
    );
  });

  it('degrades gracefully when remote host returns CHANNEL_NOT_ALLOWED', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);

    remoteInvoke.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] unsupported'));
    await bridge.syncRemoteDraft('old-mac', COMPOSER_DRAFT_NEW_SESSION_KEY);

    await bridge.pushText(remoteNewMakerDraftKey('old-mac'), plainTextToComposerDocument('local only'));
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
    expect(remoteInvoke).toHaveBeenCalledWith('old-mac', COMPOSER_DRAFT_GET_CHANNEL, [
      COMPOSER_DRAFT_NEW_SESSION_KEY,
    ]);
  });

  it('handles incoming remote push events scoped to the remote device', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'setText',
        revision: 2,
        updatedAt: 5000,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'typed on mac mini',
          attachments: [],
          revision: 2,
          updatedAt: 5000,
        },
      },
    });

    expect(appliedCalls).toHaveLength(1);
    expect(appliedCalls[0].localKey).toBe(remoteNewMakerDraftKey('mac-mini'));
  });

  it('persists offline remote text and CHANNEL_NOT_ALLOWED edits across reload and flushes dirty text on reconnect', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge1 = createBridge();
    await bridge1.hydrateOwner(ownerId, currentOwnerPrefix());

    remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
    await bridge1.pushText(key, plainTextToComposerDocument('offline edit survives reload'));

    activeText.clear();
    appliedCalls = [];
    const bridge2 = createBridge();
    await bridge2.hydrateOwner(ownerId, currentOwnerPrefix());
    expect(composerDocumentToPlainText(activeText.get(key) ?? null)).toBe(
      'offline edit survives reload',
    );

    remoteInvoke.mockReset();
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string };
        return {
          applied: true,
          revision: 4,
          draft: {
            sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
            text: mut.text ?? '',
            attachments: [],
            revision: 4,
            updatedAt: 9000,
          },
        };
      }
      return {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        revision: 4,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'offline edit survives reload',
          attachments: [],
          revision: 4,
          updatedAt: 9000,
        },
      };
    });

    bridge2.markRemoteDeviceReconnected('mac-mini');
    await vi.waitFor(() => {
      expect(
        remoteInvoke.mock.calls.some(
          ([, ch, args]) =>
            ch === COMPOSER_DRAFT_MUTATE_CHANNEL &&
            (args[0] as { op: string; text?: string }).op === 'setText' &&
            (args[0] as { text?: string }).text === 'offline edit survives reload',
        ),
      ).toBe(true);
    });

    const oldKey = remoteNewMakerDraftKey('legacy-mac');
    remoteInvoke.mockReset();
    remoteInvoke.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] old host'));
    await bridge2.syncRemoteDraft('legacy-mac', COMPOSER_DRAFT_NEW_SESSION_KEY);
    await bridge2.pushText(oldKey, plainTextToComposerDocument('legacy local fallback'));

    activeText.clear();
    const bridge3 = createBridge();
    await bridge3.hydrateOwner(ownerId, currentOwnerPrefix());
    expect(composerDocumentToPlainText(activeText.get(oldKey) ?? null)).toBe(
      'legacy local fallback',
    );
  });

  it('does not replay previous account pending clears after switching owners', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
    await bridge.pushClear(key, 'sent');

    ownerId = 'user-2';
    bridge.resetOwnerState();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    remoteInvoke.mockReset();
    bridge.markRemoteDeviceReconnected('mac-mini');
    await Promise.resolve();
    await Promise.resolve();
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it('rewrites remote draft image URLs to cindy-remote-media:// for preview while preserving remoteMediaUrl for send reuse', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    const rawBlob = `cindy-media://blobs/${'9'.repeat(64)}.png`;

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'addAttachment',
        revision: 3,
        updatedAt: 5000,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: '',
          attachments: [
            {
              id: 'img-remote-1',
              name: 'screen.png',
              mimeType: 'image/png',
              size: 512,
              ext: '.png',
              category: 'image',
              mediaUrl: rawBlob,
              addedAt: 5000,
            },
          ],
          revision: 3,
          updatedAt: 5000,
        },
      },
    });

    const syncedFiles = activeAttachments.get(remoteNewMakerDraftKey('mac-mini')) ?? [];
    expect(syncedFiles).toHaveLength(1);
    const file = syncedFiles[0]!;
    expect(isRemoteMediaUrl(file.url)).toBe(true);
    expect(parseRemoteMediaUrl(file.url!)).toEqual({
      origin: { kind: 'device', deviceId: 'mac-mini' },
      origUrl: rawBlob,
    });
    expect(file.remoteMediaUrl).toBe(rawBlob);
    expect(isRemoteMaterializationValid(file, 'mac-mini')).toBe(true);

    const serialized = serializeAttachedFiles([file], 'mac-mini');
    expect(serialized?.[0]?.url).toBe(rawBlob);
    expect(serialized?.[0]?.remoteMaterializedOnTarget).toBe(true);

    const burned: AttachedFile = {
      ...file,
      url: `cindy-media://blobs/${'8'.repeat(64)}.png`,
      annotated: true,
    };
    expect(isRemoteMaterializationValid(burned, 'mac-mini')).toBe(false);
    const burnedSerialized = serializeAttachedFiles([burned], 'mac-mini');
    expect(burnedSerialized?.[0]?.url).toBe(burned.url);
    expect(burnedSerialized?.[0]?.remoteMaterializedOnTarget).toBeUndefined();
  });

  it('rejects stale hydrate response older than an already applied push revision', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    let resolveGet!: (value: unknown) => void;
    remoteInvoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveGet = resolve;
        }),
    );

    const hydratePromise = bridge.syncRemoteDraft('mac-mini', COMPOSER_DRAFT_NEW_SESSION_KEY);
    await Promise.resolve();

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'setText',
        revision: 3,
        updatedAt: 5000,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'fresh rev 3',
          attachments: [],
          revision: 3,
          updatedAt: 5000,
        },
      },
    });
    expect(
      composerDocumentToPlainText(activeText.get(remoteNewMakerDraftKey('mac-mini')) ?? null),
    ).toBe('fresh rev 3');

    resolveGet({
      sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
      revision: 2,
      draft: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        text: 'stale rev 2',
        attachments: [],
        revision: 2,
        updatedAt: 4000,
      },
    });
    await hydratePromise;

    expect(
      composerDocumentToPlainText(activeText.get(remoteNewMakerDraftKey('mac-mini')) ?? null),
    ).toBe('fresh rev 3');
  });

  it('keeps pendingClear when typing next draft offline and flushes clear before setText on reconnect', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    remoteInvoke.mockRejectedValue(new Error('[NOT_CONNECTED] offline'));
    await bridge.pushClear(key, 'sent');
    await bridge.pushText(key, plainTextToComposerDocument('next message'));

    const ops: string[] = [];
    remoteInvoke.mockReset();
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string };
        ops.push(mut.op);
        if (mut.op === 'clear') {
          return { applied: true, draft: null, revision: 6, clearedAt: 5000 };
        }
        return {
          applied: true,
          revision: 7,
          draft: {
            sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
            text: mut.text ?? '',
            attachments: [],
            revision: 7,
            updatedAt: 5100,
          },
        };
      }
      ops.push('get');
      return {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        revision: 7,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'next message',
          attachments: [],
          revision: 7,
          updatedAt: 5100,
        },
      };
    });

    bridge.markRemoteDeviceReconnected('mac-mini');
    await vi.waitFor(() => {
      expect(ops.slice(0, 3)).toEqual(['clear', 'setText', 'get']);
    });
  });

  it('does not disable text sync when remote addAttachment returns UNSUPPORTED_CAPABILITY', async () => {
    const key = remoteNewMakerDraftKey('host-no-attach');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    remoteInvoke.mockRejectedValueOnce(new Error('[UNSUPPORTED_CAPABILITY] attachment unsupported'));
    await bridge.syncAttachmentDiff(key, [
      {
        id: 'att-1',
        name: 'a.png',
        path: '/tmp/a.png',
        ext: '.png',
        size: 100,
        category: 'image',
        mimeType: 'image/png',
        url: `cindy-media://blobs/${'a'.repeat(64)}.png`,
      },
    ]);
    await Promise.resolve();

    remoteInvoke.mockResolvedValueOnce({
      applied: true,
      revision: 1,
      draft: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        text: 'still synced',
        attachments: [],
        revision: 1,
        updatedAt: 6000,
      },
    });
    await bridge.pushText(key, plainTextToComposerDocument('still synced'));
    expect(remoteInvoke).toHaveBeenCalledTimes(2);
    expect(remoteInvoke.mock.calls[1]?.[2]?.[0]).toMatchObject({
      op: 'setText',
      text: 'still synced',
    });
  });

  it('preserves local annotation strokes and locally burned images when merging synchronized attachments', () => {
    const rawBlob = `cindy-media://blobs/${'7'.repeat(64)}.png`;
    const remotePreview = `cindy-remote-media://m/bWFjLW1pbmk/Y2luZHktbWVkaWE`;
    const incoming: AttachedFile[] = [
      {
        id: 'img-annot',
        name: 'shot.png',
        path: rawBlob,
        ext: '.png',
        size: 1024,
        category: 'image',
        mimeType: 'image/png',
        url: remotePreview,
        remoteTargetDeviceId: 'mac-mini',
        remoteMediaUrl: rawBlob,
        remoteMaterializedSourceUrl: remotePreview,
      },
    ];
    const strokes = [{ points: [{ x: 0.1, y: 0.2 }, { x: 0.5, y: 0.6 }] }];
    const existingWithStrokes: AttachedFile[] = [
      {
        ...incoming[0]!,
        annotationStrokes: strokes,
        annotationSourceUrl: remotePreview,
      },
    ];

    const merged = mergeIncomingAttachments(existingWithStrokes, incoming, 'mac-mini');
    expect(merged).toHaveLength(1);
    expect(merged[0]?.annotationStrokes).toEqual(strokes);
    expect(merged[0]?.annotationSourceUrl).toBe(remotePreview);

    const burnedLocal: AttachedFile[] = [
      {
        ...incoming[0]!,
        url: `cindy-media://blobs/${'6'.repeat(64)}.png`,
        annotated: true,
        annotationSourceUrl: remotePreview,
        remoteTargetDeviceId: undefined,
        remoteMediaUrl: undefined,
        remoteMaterializedSourceUrl: undefined,
      },
    ];
    const mergedBurned = mergeIncomingAttachments(burnedLocal, incoming, 'mac-mini');
    expect(mergedBurned[0]?.annotated).toBe(true);
    expect(mergedBurned[0]?.url).toBe(burnedLocal[0]!.url);
  });

  const droppedImage: AttachedFile = {
    id: 'dropped-image',
    name: 'sample.png',
    path: 'C:\\CindyQA\\sample.png',
    ext: '.png',
    size: 12,
    category: 'image',
    mimeType: 'image/png',
  };
  const inlineImage = { ...droppedImage, base64: 'iVBORw0KGgoAAAAN' };

  it.each(['in order', 'in reverse after RPC completion', 'in reverse after Host confirmation'])('keeps all four new-task images as paths arrive %s', async order => {
    const files = Array.from({ length: 4 }, (_, i) => ({
      ...inlineImage, id: 'png-' + i, name: i + '.png', path: 'C:\\CindyQA\\' + i + '.png',
      base64: btoa('image-' + i),
    }));
    const hostConfirmed = order === 'in reverse after Host confirmation';
    const stamp = { dataOwnerId: ownerId, ownerGeneration: 1 };
    if (hostConfirmed) {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
    }
    const paths: ComposerDraftAttachment[] = [];
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
      if (mutation.op === 'addAttachment') {
        const attachment = { ...mutation.attachment, addedAt: 1000 };
        paths.push(attachment);
        await pending;
        if (hostConfirmed) return { applied: true, revision: 5 - paths.indexOf(attachment), draft: null, attachment };
      }
      return { applied: true, revision: 1, draft: null };
    });
    const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
    const push = (revision: number, attachments: ComposerDraftAttachment[], op: 'addAttachment' | 'removeAttachment') =>
      localPushCb?.({ sessionKey, op, revision, updatedAt: 1000,
        draft: { sessionKey, revision, text: 'compare', updatedAt: 1000, attachments } }, stamp);
    try {
      setComposerDraftOwner(ownerId);
      await waitForComposerDraftHydration();
      saveDraft(NEW_MAKER_DRAFT_KEY, { text: plainTextToComposerDocument('compare'), attachments: files });
      await vi.waitFor(() => expect(paths).toHaveLength(4));
      const echoed = [...paths];
      if (order !== 'in order') {
        finish();
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        echoed.reverse();
      }
      for (let i = 1; i <= files.length; i++) {
        push(i + 1, echoed.slice(0, i), 'addAttachment');
        expect(getDraft(NEW_MAKER_DRAFT_KEY)!.attachments.map(file => file.id)).toEqual(files.map(file => file.id));
      }
      if (hostConfirmed) push(6, echoed, 'addAttachment');
      const restored = getDraft(NEW_MAKER_DRAFT_KEY)!.attachments;
      expect(restored.map(file => file.base64)).toEqual(files.map(file => file.base64));
      expect(buildUserMessageAttachmentPayload(restored).imageAttachments).toHaveLength(4);
      push(7, echoed.filter(file => file.id !== files[0]!.id), 'removeAttachment');
      expect(getDraft(NEW_MAKER_DRAFT_KEY)!.attachments.map(file => file.id)).toEqual(files.slice(1).map(file => file.id));
    } finally {
      finish();
      clearDraft(NEW_MAKER_DRAFT_KEY);
      setComposerDraftOwner(null);
      resetComposerDraftSyncForTest();
    }
  });

  it.each(['draft', 'attachment', 'different path', 'different size', 'unconfirmed'])(
    'honors removal after an inline image add RPC precedes its Host push (%s)', async reply => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
      const stamp = { dataOwnerId: ownerId, ownerGeneration: 1 };
      const text = plainTextToComposerDocument('compare');
      const { path, ...metadata } = droppedImage;
      const image: ComposerDraftAttachment = { ...metadata, category: 'image', stagedPath: path, addedAt: 1000 };
      const record = (revision: number, attachments: ComposerDraftAttachment[]) =>
        ({ sessionKey, revision, text: 'compare', updatedAt: 1000, attachments });
      const push = (op: 'addAttachment' | 'removeAttachment', draft: ReturnType<typeof record>) =>
        localPushCb?.({ sessionKey, op, revision: draft.revision, updatedAt: 1000, draft }, stamp);
      const confirmed = reply === 'draft' || reply === 'attachment';
      const attachment = reply === 'different path' ? { ...image, stagedPath: path + '.other' }
        : reply === 'different size' ? { ...image, size: image.size + 1 } : image;
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => mutation.op === 'addAttachment'
        ? { applied: true, revision: 3, draft: reply === 'draft' ? record(3, [image]) : null,
            ...(reply === 'unconfirmed' ? {} : { attachment }) }
        : { applied: true, revision: 1, draft: null });
      try {
        setComposerDraftOwner(ownerId);
        await waitForComposerDraftHydration();
        saveDraft(NEW_MAKER_DRAFT_KEY, { text, attachments: [inlineImage] });
        await vi.waitFor(() => expect(localMutate).toHaveBeenCalledWith(expect.objectContaining({ op: 'addAttachment' }), stamp));
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        push('addAttachment', record(3, [image]));
        expect(getDraft(NEW_MAKER_DRAFT_KEY)?.attachments[0]?.base64).toBe(inlineImage.base64);
        push('removeAttachment', record(4, []));
        const remaining = getDraft(NEW_MAKER_DRAFT_KEY)!.attachments;
        expect(remaining.map(file => file.id)).toEqual(confirmed ? [] : [image.id]);
        saveDraft(NEW_MAKER_DRAFT_KEY, { text: plainTextToComposerDocument('edited'), attachments: remaining });
        if (confirmed) expect(localMutate.mock.calls.filter(([m]) => m.op === 'addAttachment')).toHaveLength(1);
      } finally {
        clearDraft(NEW_MAKER_DRAFT_KEY);
        setComposerDraftOwner(null);
        resetComposerDraftSyncForTest();
      }
    },
  );

  it('keeps local annotation dimensions through clipboard echoes without overriding a staged path', () => {
    const url = `cindy-media://blobs/${'4'.repeat(64)}.png`;
    const local: AttachedFile = {
      ...droppedImage, url, path: 'clipboard://paste-1.png',
      annotationStrokes: [{ kind: 'text', points: [{ x: 0.75, y: 0.95 }], text: 'TestAnnotationText' }],
      annotationImageSize: { width: 8192, height: 7934 },
    };
    const echo = { ...droppedImage, url, path: url };
    expect(mergeIncomingAttachments([local], [echo])).toEqual([local]);
    expect(mergeIncomingAttachments([local], [{ ...echo, path: droppedImage.path }])).toEqual([
      { ...local, path: droppedImage.path },
    ]);
    expect(mergeIncomingAttachments([local], [echo], 'other-device')[0]?.path).toBe(url);
  });

  it('keeps the local inline image sendable after the host echoes its path-only draft record', () => {
    const files = mergeIncomingAttachments([inlineImage], [{ ...droppedImage, originalName: 'sample.png' }]);

    expect(serializeAttachedFiles(files)).toEqual([
      { ...droppedImage, originalName: 'sample.png', base64: inlineImage.base64 },
    ]);
  });

  it.each([
    { patch: { path: 'C:\\CindyQA\\other.png' }, target: undefined },
    { patch: { size: 13 }, target: undefined },
    { patch: { mimeType: 'image/webp' }, target: undefined },
    { patch: { url: `cindy-media://blobs/${'7'.repeat(64)}.png` }, target: undefined },
    { patch: {}, target: 'mac-mini' },
  ])('does not reuse inline bytes for a different image source $patch ($target)', ({ patch, target }) => {
    const incoming = { ...droppedImage, ...patch };

    expect(mergeIncomingAttachments([inlineImage], [incoming], target)).toEqual([incoming]);
  });

  it('does not resurrect an inline path-backed image removed from the host draft', () => {
    expect(mergeIncomingAttachments([inlineImage], [])).toEqual([]);
  });

  it.each([false, true])('keeps the spilled image until Host confirmation unless explicitly removed: %s', async (remove) => {
    const sessionKey = 'spilled-local';
    const url = 'cindy-media://blobs/' + '4'.repeat(64) + '.png';
    const attachment = { id: 'spill', name: 'paste.png', ext: '.png', mimeType: 'image/png', category: 'image' as const, size: 7 * 1024 * 1024 };
    let finish!: () => void;
    localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
      if (mutation.op === 'addAttachment') await new Promise<void>((resolve) => { finish = resolve; });
      return { applied: true, revision: mutation.op === 'addAttachment' ? 4 : 5, draft: null };
    });
    Object.assign(window.electronAPI!, { cacheImageFromBuffer: async () => ({ url }) });
    const push = (revision: number, present: boolean) => localPushCb?.({ sessionKey, op: 'addAttachment', revision,
      updatedAt: 1000, draft: { sessionKey, revision, text: 'caption', updatedAt: 1000,
        attachments: present ? [{ ...attachment, mediaUrl: url, addedAt: 1000 }] : [] } });
    try {
      setComposerDraftOwner(ownerId);
      await waitForComposerDraftHydration();
      const text = plainTextToComposerDocument('caption');
      saveDraft(sessionKey, { text, attachments: [{ ...attachment, path: 'clipboard://paste', base64: 'YWFh'.repeat(3 * 1024 * 1024) }] });
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      expect(localPushCb).toBeTypeOf('function');
      push(2, false);
      const restored = getDraft(sessionKey)?.attachments;
      expect(restored).toHaveLength(1);
      expect(buildUserMessageAttachmentPayload(restored).imageAttachments).toEqual([expect.objectContaining({ url })]);
      if (remove) saveDraft(sessionKey, { text, attachments: [] });
      push(3, true);
      expect(getDraft(sessionKey)?.attachments).toHaveLength(remove ? 0 : 1);
      finish();
      if (remove) await vi.waitFor(() => expect(localMutate).toHaveBeenCalledWith(expect.objectContaining({ op: 'removeAttachment', attachmentId: 'spill' })));
      expect(getDraft(sessionKey)?.attachments).toHaveLength(remove ? 0 : 1);
    } finally {
      clearDraft(sessionKey);
      setComposerDraftOwner(null);
      resetComposerDraftSyncForTest();
    }
  });

  describe('pending local spill snapshots', () => {
    const sessionKey = 'pending-spill';
    const firstUrl = 'cindy-media://blobs/' + '1'.repeat(64) + '.png';
    const secondUrl = 'cindy-media://blobs/' + '2'.repeat(64) + '.png';
    const first = { id: 'first', name: 'first.png', ext: '.png', mimeType: 'image/png', category: 'image' as const,
      size: 9 * 1024 * 1024, stagedPath: '/staged/first.png', addedAt: 1000 };
    const second = { ...first, id: 'second', name: 'second.png', stagedPath: '/staged/second.png', mediaUrl: secondUrl };
    const text = plainTextToComposerDocument('caption');
    const push = (revision: number, attachments: ComposerDraftAttachment[], op: 'addAttachment' | 'removeAttachment' | 'setText' = 'addAttachment') =>
      localPushCb?.({ sessionKey, op, revision, updatedAt: 1000, draft: { sessionKey, revision, text: 'caption', updatedAt: 1000, attachments } });

    async function spillFirst() {
      Object.assign(window.electronAPI!, { cacheImageFromBuffer: async () => ({ url: firstUrl }) });
      setComposerDraftOwner(ownerId);
      await waitForComposerDraftHydration();
      push(2, [second]);
      saveDraft(sessionKey, { text, attachments: [{ ...first, path: first.stagedPath, base64: 'YWFh'.repeat(3 * 1024 * 1024) }, ...getDraft(sessionKey)!.attachments] });
      await vi.waitFor(() => expect(getDraft(sessionKey)?.attachments[0]?.url).toBe(firstUrl));
    }

    function expectImageUrls(urls: string[]) {
      const restored = getDraft(sessionKey)!.attachments;
      expect(restored.map((file) => file.url)).toEqual(urls);
      const refs = urls.map((url) => expect.objectContaining({ url }));
      expect(buildUserMessageAttachmentPayload(restored)).toMatchObject({ imageAttachments: refs, persistImageRefs: refs });
    }

    afterEach(() => {
      clearDraft(sessionKey);
      setComposerDraftOwner(null);
      resetComposerDraftSyncForTest();
    });

    function holdImageAdds() {
      const flights = new Map<string, () => void>();
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'addAttachment' && mutation.attachment.mediaUrl === firstUrl) {
          await new Promise<void>(resolve => { flights.set(mutation.sessionKey, resolve); });
          return { applied: true, revision: 9, draft: null, attachment: { ...first, id: mutation.attachment.id, mediaUrl: firstUrl } };
        }
        return { applied: true, revision: 1, draft: null };
      });
      return async (key: string) => {
        expect(flights.has(key)).toBe(true);
        flights.get(key)!();
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      };
    }

    it.each(['cleared', 'partially retained', 'destination ID collision', 'already confirmed', 'already confirmed with collision'])('binds a moved spill to its destination when the source is %s', async disposition => {
      const destination = 'moved-pending';
      const finish = holdImageAdds();
      await spillFirst();
      const confirmed = disposition.startsWith('already confirmed');
      if (confirmed) await finish(sessionKey);
      const image = getDraft(sessionKey)!.attachments[0]!;
      const strokes = [{ points: [{ x: 2, y: 1 }] }];
      const remoteOnly = { ...image, id: 'stranded', url: undefined, remoteTargetDeviceId: 'remote', remoteStagedPath: image.path };
      saveDraft(sessionKey, { text, attachments: [{ ...image, annotationStrokes: strokes }, ...(disposition === 'partially retained' ? [remoteOnly] : [])] });
      const existing = { ...first, id: disposition.endsWith('collision') ? first.id : 'document', name: 'note.pdf', mimeType: 'application/pdf', ext: '.pdf', category: 'pdf' as const };
      const host = (revision: number, op: 'setText' | 'removeAttachment') => localPushCb?.({ sessionKey: destination, revision, op, updatedAt: 1000,
        draft: { sessionKey: destination, revision, text: 'destination', updatedAt: 1000, attachments: [existing] } });
      host(2, 'setText');
      expect(moveDraftToSession(sessionKey, destination, text)).toBe(true);
      const movedId = getDraft(destination)!.attachments[1]!.id;
      expect(movedId).not.toBe(existing.id);
      const checkDestination = () => {
        const files = getDraft(destination)!.attachments;
        expect(files.map(file => file.id)).toEqual([existing.id, movedId]);
        expect(files[1]).toMatchObject({ url: firstUrl, annotationStrokes: strokes });
        expect(buildUserMessageAttachmentPayload(files).imageAttachments).toEqual([expect.objectContaining({ url: firstUrl })]);
      };
      host(5, 'setText');
      checkDestination();
      expect(getDraft(sessionKey)?.attachments.map(file => file.id) ?? []).toEqual(disposition === 'partially retained' ? ['stranded'] : []);
      if (!confirmed) await finish(sessionKey);
      push(10, [], 'removeAttachment');
      host(6, 'setText');
      checkDestination();
      await finish(destination);
      host(10, 'removeAttachment');
      expect(getDraft(destination)?.attachments.map(file => file.id)).toEqual([existing.id]);
      clearDraft(destination);
    });

    it.each(['A', 'B'])('keeps mixed clipboard siblings in send order when %s stays inline', async retained => {
      const pressureKey = 'mixed-clipboard-pressure';
      const attempted: string[] = [];
      const anchor = { ...second, id: 'C', name: 'C.png' };
      const finish = holdImageAdds();
      Object.assign(window.electronAPI!, { cacheImageFromBuffer: async ({ suggestedName }: { suggestedName: string }) => {
        attempted.push(suggestedName);
        if (suggestedName === retained + '.png') throw new Error('cache unavailable');
        return { url: suggestedName === 'pressure.png' ? secondUrl : firstUrl };
      } });
      setComposerDraftOwner(ownerId);
      await waitForComposerDraftHydration();
      push(2, [anchor]);
      const inline = ['A', 'B'].map(id => ({ ...first, id, name: id + '.png', path: 'clipboard://' + id, base64: 'YWFh'.repeat(5 * 256 * 1024) }));
      saveDraft(sessionKey, { text, attachments: [...inline, ...getDraft(sessionKey)!.attachments] });
      if (retained === 'B') saveDraft(pressureKey, { text, attachments: [{ ...inline[0]!, name: 'pressure.png' }] });
      await vi.waitFor(() => expect(attempted).toContain(retained + '.png'));
      const cached = retained === 'A' ? 'B' : 'A';
      await vi.waitFor(() => expect(getDraft(sessionKey)?.attachments.find(file => file.id === cached)?.url).toBe(firstUrl));
      clearDraft(pressureKey);
      push(5, [anchor], 'setText');
      const files = getDraft(sessionKey)!.attachments;
      const payload = buildUserMessageAttachmentPayload(files);
      expect(files.map(file => file.id)).toEqual(['A', 'B', 'C']);
      expect(payload.serializedFiles?.map(file => file.id)).toEqual(['A', 'B', 'C']);
      expect(payload.imageAttachments?.map(image => image.originalName)).toEqual(['A.png', 'B.png', 'C.png']);
      expect(payload.persistImageRefs.map(image => image.url)).toEqual([firstUrl, secondUrl]);
      await finish(sessionKey);
      push(10, [], 'removeAttachment');
      expect(getDraft(sessionKey)?.attachments.map(file => file.id)).toEqual([retained]);
    });

    it.each([
      { incoming: ['Z', 'X'], expected: ['Z', 'X', 'A', 'B', 'D'] },
      { incoming: ['Z', 'Y', 'X', 'C'], expected: ['Z', 'A', 'B', 'Y', 'X', 'C', 'D'] },
    ])('stably places surviving siblings against host anchors $incoming', ({ incoming, expected }) => {
      const file = (id: string) => ({ ...first, id, path: ['A', 'B', 'D'].includes(id) ? 'clipboard://' + id : '/staged/' + id });
      const files = mergeIncomingAttachments(['A', 'C', 'B', 'Y', 'D'].map(file), incoming.map(file));
      expect(files.map(item => item.id)).toEqual(expected);
    });

    it.each([
      ['A', 'RPC first'], ['A', 'broadcast first'], ['B', 'RPC first'], ['B', 'broadcast first'],
    ])('preserves sibling order across host tail acknowledgments: %s caches first, %s', async (leader, delivery) => {
      const pressure = 'tail-spill-pressure';
      const urls = new Map([['A', firstUrl], ['B', 'cindy-media://blobs/' + '3'.repeat(64) + '.png'], ['C', secondUrl]]);
      const anchor = { ...second, id: 'C', name: 'C.png' };
      const host: ComposerDraftAttachment[] = [anchor];
      const flights = new Map<string, { append: () => void; ack: (revision: number) => void }>();
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op !== 'addAttachment' || mutation.sessionKey !== sessionKey) return { applied: true, revision: 1, draft: null };
        const input = mutation.attachment;
        const revision = await new Promise<number>(ack => flights.set(input.id, {
          append: () => host.push({ ...input, addedAt: 1000 }), ack,
        }));
        return { applied: true, revision, draft: { sessionKey, revision, text: 'caption', updatedAt: 1000, attachments: [...host] } };
      });
      let allowBoth = false;
      Object.assign(window.electronAPI!, { cacheImageFromBuffer: async ({ suggestedName }: { suggestedName: string }) => {
        const id = suggestedName.split('.')[0]!;
        if (id !== leader && !allowBoth) throw new Error('cache unavailable');
        return { url: urls.get(id) ?? secondUrl };
      } });
      setComposerDraftOwner(ownerId);
      await waitForComposerDraftHydration();
      push(2, host);
      const inline = ['A', 'B'].map(id => ({ ...first, id, name: id + '.png', path: 'clipboard://' + id, base64: 'YWFh'.repeat(5 * 256 * 1024) }));
      saveDraft(sessionKey, { text, attachments: [...inline, ...getDraft(sessionKey)!.attachments] });
      const check = (ids: string[], cached: string[]) => {
        const files = getDraft(sessionKey)!.attachments;
        const payload = buildUserMessageAttachmentPayload(files);
        expect(files.map(file => file.id)).toEqual(ids);
        expect(payload.serializedFiles?.map(file => file.id)).toEqual(ids);
        expect(payload.imageAttachments?.map(file => file.originalName)).toEqual(ids.map(id => id + '.png'));
        expect(payload.persistImageRefs.map(ref => ref.url)).toEqual(ids.filter(id => cached.includes(id)).map(id => urls.get(id)));
      };
      const ids = ['A', 'B', 'C'];
      const follower = leader === 'A' ? 'B' : 'A';
      for (const [index, id] of [leader, follower].entries()) {
        if (index) {
          allowBoth = true;
          saveDraft(pressure, { text, attachments: [{ ...inline[0]!, name: 'pressure.png' }] });
        }
        await vi.waitFor(() => expect(flights.has(id)).toBe(true));
        const cached = index ? ids : [leader, 'C'];
        const revision = 4 + index * 3;
        push(revision - 1, [...host], 'setText');
        check(ids, cached);
        const flight = flights.get(id)!;
        flight.append();
        const ack = async () => {
          flight.ack(revision);
          await new Promise<void>(resolve => setTimeout(resolve, 0));
        };
        if (delivery === 'RPC first') await ack();
        push(revision, [...host], 'addAttachment');
        check(ids, cached);
        if (delivery === 'broadcast first') await ack();
        push(revision + 1, [...host], 'setText');
        check(ids, cached);
      }
      const external = { ...anchor, id: 'D', name: 'D.png' };
      urls.set('D', external.mediaUrl);
      push(9, [...host, external]);
      check([...ids, 'D'], [...ids, 'D']);
      const reordered = [host[2]!, external, anchor, host[1]!];
      push(10, reordered, 'setText');
      check(reordered.map(item => item.id), [...ids, 'D']);
      push(11, [external, anchor], 'removeAttachment');
      push(8, [...host]);
      check(['D', 'C'], ['D', 'C']);
      clearDraft(pressure);
    });

    it('requires a fresh local add after clearing and reusing the same URL and ID', async () => {
      const flights: (() => void)[] = [];
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op !== 'addAttachment') return { applied: true, revision: 1, draft: null };
        const revision = flights.length ? 9 : 4;
        await new Promise<void>(resolve => { flights.push(resolve); });
        return { applied: true, revision, draft: null, attachment: { ...first, mediaUrl: firstUrl } };
      });
      setComposerDraftOwner(ownerId);
      await waitForComposerDraftHydration();
      const files = [{ ...first, path: firstUrl, url: firstUrl }];
      saveDraft(sessionKey, { text, attachments: files });
      clearDraft(sessionKey);
      saveDraft(sessionKey, { text, attachments: files });
      expect(flights).toHaveLength(2);
      flights[0]!();
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      push(5, [], 'setText');
      expectImageUrls([firstUrl]);
      flights[1]!();
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      push(10, [], 'removeAttachment');
      expect(getDraft(sessionKey)?.attachments).toEqual([]);
    });

    it.each(['observed image', 'neighbor', 'same-ID replacement'])('honors a pre-spill path observation only for its own image: %s', async removal => {
      const finish = holdImageAdds();
      setComposerDraftOwner(ownerId);
      await waitForComposerDraftHydration();
      const unmount = registerDraftFlush(sessionKey, () => {});
      Object.assign(window.electronAPI!, { cacheImageFromBuffer: async () => ({ url: firstUrl }) });
      const inline = { ...first, path: first.stagedPath, base64: 'YWFh'.repeat(3 * 1024 * 1024) };
      saveDraft(sessionKey, { text, attachments: [inline] });
      push(2, removal === 'observed image' ? [first] : [first, second], 'setText');
      expect(getDraft(sessionKey)?.attachments[0]?.base64 === inline.base64).toBe(true);
      if (removal === 'same-ID replacement') saveDraft(sessionKey, { text, attachments: [{ ...inline, base64: 'YmJi'.repeat(3 * 1024 * 1024) }, getDraft(sessionKey)!.attachments[1]!] });
      unmount();
      await vi.waitFor(() => expect(getDraft(sessionKey)?.attachments[0]?.url).toBe(firstUrl));
      push(6, removal === 'observed image' ? [] : removal === 'neighbor' ? [first] : [second], 'removeAttachment');
      const check = () => {
        if (removal !== 'observed image') return expectImageUrls(removal === 'neighbor' ? [firstUrl] : [firstUrl, secondUrl]);
        const files = getDraft(sessionKey)!.attachments;
        expect(files).toEqual([]);
        expect(buildUserMessageAttachmentPayload(files).imageAttachments ?? []).toEqual([]);
      };
      check();
      await finish(sessionKey);
      check();
    });

    it('keeps editable strokes through a missing-image text snapshot until the exact spill is acknowledged', async () => {
      let finish!: () => void;
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'addAttachment' && mutation.attachment.mediaUrl === firstUrl) {
          await new Promise<void>((resolve) => { finish = resolve; });
          return { applied: true, revision: 6, draft: null, attachment: { ...first, mediaUrl: firstUrl } };
        }
        return { applied: true, revision: 3, draft: null };
      });
      await spillFirst();
      const strokes = [{ points: [{ x: 1, y: 2 }] }];
      const draft = getDraft(sessionKey)!;
      saveDraft(sessionKey, { ...draft, attachments: draft.attachments.map(file => file.id === first.id
        ? { ...file, annotationSourceUrl: firstUrl, annotationStrokes: strokes } : file) });
      try {
        push(4, [second], 'setText');
        expectImageUrls([firstUrl, secondUrl]);
        push(5, [{ ...first, mediaUrl: secondUrl }, second], 'setText');
        expectImageUrls([firstUrl, secondUrl]);
        expect(getDraft(sessionKey)?.attachments[0]?.annotationStrokes).toEqual(strokes);
      } finally { finish(); }
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      push(7, [second], 'removeAttachment');
      expectImageUrls([secondUrl]);
    });

    it.each(['clear', 'owner', 'replace'])('ignores the old spill acknowledgment after %s', async action => {
      let finish!: () => void;
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'addAttachment' && mutation.attachment.mediaUrl === firstUrl) {
          await new Promise<void>(resolve => { finish = resolve; });
          return { applied: true, revision: 6, draft: null, attachment: { ...first, mediaUrl: firstUrl } };
        }
        return { applied: true, revision: 3, draft: null };
      });
      await spillFirst();
      if (action === 'clear') clearDraft(sessionKey);
      else {
        if (action === 'owner') {
          setComposerDraftOwner('other-owner');
          await waitForComposerDraftHydration();
        }
        Object.assign(window.electronAPI!, { cacheImageFromBuffer: async () => ({ url: secondUrl }) });
        saveDraft(sessionKey, { text, attachments: [{ ...first, path: first.stagedPath, base64: 'YmJi'.repeat(3 * 1024 * 1024) }] });
        await vi.waitFor(() => expect(getDraft(sessionKey)?.attachments[0]?.url).toBe(secondUrl));
      }
      finish();
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      if (action === 'clear') expect(getDraft(sessionKey)).toBeUndefined();
      else {
        push(7, [], 'setText');
        expectImageUrls([secondUrl]);
      }
      if (action === 'owner') {
        clearDraft(sessionKey);
        setComposerDraftOwner(ownerId);
      }
    });

    it('keeps an unconfirmed spill when a late path acknowledgment precedes removal of its confirmed neighbor', async () => {
      let finishPath!: () => void;
      let finishUrl!: () => void;
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'addAttachment' && mutation.attachment.id === first.id) {
          await new Promise<void>((resolve) => {
            if (mutation.attachment.mediaUrl) finishUrl = resolve;
            else finishPath = resolve;
          });
        }
        return { applied: true, revision: 3, draft: null };
      });
      await spillFirst();
      await vi.waitFor(() => expect(finishUrl).toBeTypeOf('function'));
      try {
        push(4, [second]);
        expectImageUrls([firstUrl, secondUrl]);
        finishPath();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        push(5, [], 'removeAttachment');
        expectImageUrls([firstUrl]);
      } finally { finishUrl(); }
    });

    it('retains preview and send URLs across a same-ID staged-path echo and an applied but path-only acknowledgment', async () => {
      localMutate.mockResolvedValue({ applied: true, revision: 3, draft: null, attachment: first });
      await spillFirst();
      push(4, [first, second]);
      expectImageUrls([firstUrl, secondUrl]);
      push(5, [second], 'removeAttachment');
      expectImageUrls([secondUrl]);
    });

    it('restores and sends an omitted pending image before its confirmed neighbor without resurrecting a removal', async () => {
      let finish!: () => void;
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'addAttachment' && mutation.attachment.mediaUrl === firstUrl) await new Promise<void>((resolve) => { finish = resolve; });
        return { applied: true, revision: 3, draft: null };
      });
      await spillFirst();
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      try {
        push(4, [second]);
        expectImageUrls([firstUrl, secondUrl]);
        saveDraft(sessionKey, { text, attachments: getDraft(sessionKey)!.attachments.filter((file) => file.id !== first.id) });
        push(5, [second, { ...first, mediaUrl: firstUrl }]);
        expectImageUrls([secondUrl]);
      } finally { finish(); }
      await vi.waitFor(() => expect(localMutate).toHaveBeenCalledWith(expect.objectContaining({ op: 'removeAttachment', attachmentId: first.id })));
    });
  });

  it('compensates with removeAttachment and suppresses resurrection when an attachment is removed while its addAttachment is in flight', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    let resolveAdd!: (value: unknown) => void;
    remoteInvoke.mockImplementation((_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string };
        if (mut.op === 'addAttachment') {
          return new Promise((resolve) => {
            resolveAdd = resolve;
          });
        }
        if (mut.op === 'removeAttachment') {
          return Promise.resolve({ applied: true, draft: null, revision: 5 });
        }
      }
      return Promise.resolve({ applied: true, draft: null, revision: 5 });
    });

    const blobUrl = `cindy-media://blobs/${'5'.repeat(64)}.png`;
    await bridge.syncAttachmentDiff(key, [
      {
        id: 'att-inflight',
        name: 'fast.png',
        path: blobUrl,
        ext: '.png',
        size: 512,
        category: 'image',
        mimeType: 'image/png',
        url: blobUrl,
      },
    ]);

    await bridge.syncAttachmentDiff(key, []);

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'addAttachment',
        revision: 4,
        updatedAt: 7000,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: '',
          attachments: [
            {
              id: 'att-inflight',
              name: 'fast.png',
              mimeType: 'image/png',
              size: 512,
              ext: '.png',
              category: 'image',
              mediaUrl: blobUrl,
              addedAt: 7000,
            },
          ],
          revision: 4,
          updatedAt: 7000,
        },
      },
    });
    expect(activeAttachments.get(key) ?? []).toEqual([]);

    resolveAdd({
      applied: true,
      revision: 4,
      attachment: {
        id: 'att-inflight',
        name: 'fast.png',
        mimeType: 'image/png',
        size: 512,
        ext: '.png',
        category: 'image',
        mediaUrl: blobUrl,
        addedAt: 7000,
      },
    });

    await vi.waitFor(() => {
      expect(
        remoteInvoke.mock.calls.some(
          ([, ch, args]) =>
            ch === COMPOSER_DRAFT_MUTATE_CHANNEL &&
            (args[0] as { op: string; attachmentId?: string }).op === 'removeAttachment' &&
            (args[0] as { attachmentId?: string }).attachmentId === 'att-inflight',
        ),
      ).toBe(true);
    });
    expect(taggedCalls).toHaveLength(0);
  });

  describe('removing an attachment during its pre-upload', () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const file = (id: string): AttachedFile => ({
      id, name: `${id}.zip`, path: `/synthetic/${id}.zip`, ext: '.zip', size: 512, category: 'file', mimeType: 'application/zip',
    });
    type Request = { op: string; id: string; resolve: (value: unknown) => void; reject: (error: Error) => void };
    let requests: Request[];
    const sent = () => requests.map(({ op, id }) => `${op}:${id}`);
    const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
    const show = (bridge: ReturnType<typeof createBridge>, ...files: AttachedFile[]) => {
      activeAttachments.set(key, files);
      return bridge.syncAttachmentDiff(key, files);
    };
    const added = (id: string, revision: number) => ({
      applied: true, revision, attachment: { ...file(id), path: undefined, stagedPath: `/host/${id}.zip`, addedAt: 1 },
    });
    const start = async () => {
      requests = [];
      remoteInvoke.mockImplementation((_deviceId: string, _channel: string, args: unknown[]) => {
        const mutation = args[0] as { op: string; attachmentId?: string; attachment?: { id: string } };
        return new Promise((resolve, reject) => {
          requests.push({ op: mutation.op, id: mutation.attachmentId ?? mutation.attachment?.id ?? '', resolve, reject });
        });
      });
      const bridge = createBridge();
      await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
      return bridge;
    };

    it('asks for the removal once, at once, and leaves the other upload alone', async () => {
      const bridge = await start();
      await show(bridge, file('a'), file('b'));
      await show(bridge, file('b'));
      await show(bridge, file('b'));
      expect(sent()).toEqual(['addAttachment:a', 'addAttachment:b', 'removeAttachment:a']);
      requests[0]!.reject(new Error('UPLOAD_CANCELLED'));
      requests[2]!.resolve({ applied: false, draft: null, revision: 1 });
      requests[1]!.resolve(added('b', 2));
      await settled();
      expect(taggedCalls.map((item) => item.attachmentId)).toEqual(['b']);
      expect(sent()).toHaveLength(3);
      expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())
        .flatMap(({ snapshot }) => snapshot.pendingRemovedAttachmentIds ?? [])).toEqual([]);
    });

    it('uploads an identical attachment added back before the removal settles', async () => {
      const bridge = await start();
      await show(bridge, file('a'));
      await show(bridge);
      await show(bridge, file('a'));
      expect(sent()).toEqual(['addAttachment:a', 'removeAttachment:a']);
      requests[0]!.reject(new Error('UPLOAD_CANCELLED'));
      requests[1]!.resolve({ applied: false, draft: null, revision: 1 });
      await vi.waitFor(() => expect(sent()).toEqual(['addAttachment:a', 'removeAttachment:a', 'addAttachment:a']));
      requests[2]!.resolve(added('a', 2));
      await settled();
      expect(taggedCalls.map((item) => item.attachmentId)).toEqual(['a']);
      expect(sent()).toHaveLength(3);
    });

    it('starts the same file under a new attachment id without waiting', async () => {
      const bridge = await start();
      await show(bridge, file('a'));
      await show(bridge);
      await show(bridge, { ...file('a'), id: 'a2' });
      expect(sent()).toEqual(['addAttachment:a', 'removeAttachment:a', 'addAttachment:a2']);
    });

    it('keeps the removal pending while disconnected and applies it on reconnect', async () => {
      const bridge = await start();
      await show(bridge, file('a'));
      await show(bridge);
      requests[0]!.reject(new Error('disconnected'));
      requests[1]!.reject(new Error('disconnected'));
      await settled();
      expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())
        .flatMap(({ snapshot }) => snapshot.pendingRemovedAttachmentIds ?? [])).toEqual(['a']);
      void bridge.markRemoteDeviceReconnected('mac-mini');
      await vi.waitFor(() => expect(sent()).toEqual(['addAttachment:a', 'removeAttachment:a', 'removeAttachment:a']));
    });

    const pendingRemovals = () => readPersistedRemoteComposerDrafts(currentOwnerPrefix())
      .flatMap(({ snapshot }) => snapshot.pendingRemovedAttachmentIds ?? []);

    it.each(['before', 'after'])('does not retry a failed removal over an attachment added back %s the failure', async (when) => {
      const bridge = await start();
      await show(bridge, file('a'));
      await show(bridge);
      if (when === 'before') await show(bridge, file('a'));
      requests[0]!.reject(new Error('disconnected'));
      requests[1]!.reject(new Error('disconnected'));
      await settled();
      if (when === 'after') {
        expect(pendingRemovals()).toEqual(['a']);
        await show(bridge, file('a'));
      }
      expect(sent()).toEqual(['addAttachment:a', 'removeAttachment:a', 'addAttachment:a']);
      expect(pendingRemovals()).toEqual([]);
      void bridge.markRemoteDeviceReconnected('mac-mini');
      await settled();
      requests[2]!.resolve(added('a', 2));
      await settled();
      expect(sent().filter((op) => op.startsWith('removeAttachment'))).toHaveLength(1);
      expect(taggedCalls.map((item) => item.attachmentId)).toEqual(['a']);
    });

    it('skips a queued retry for an attachment added back while another retry is running', async () => {
      const bridge = await start();
      await show(bridge, file('a'), file('b'));
      await show(bridge);
      for (const request of requests) request.reject(new Error('disconnected'));
      await settled();
      expect(pendingRemovals()).toEqual(['a', 'b']);
      void bridge.markRemoteDeviceReconnected('mac-mini');
      await settled();
      expect(sent().slice(4)).toEqual(['removeAttachment:a']);
      await show(bridge, file('b'));
      requests[4]!.resolve({ applied: false, draft: null, revision: 1 });
      await settled();
      expect(sent().slice(4)).toEqual(['removeAttachment:a', 'addAttachment:b']);
      expect(pendingRemovals()).toEqual([]);
    });

    it('keeps a newer removal queued when an earlier retry finishes late', async () => {
      const bridge = await start();
      await show(bridge, file('a'));
      await show(bridge);
      for (const request of requests) request.reject(new Error('disconnected'));
      await settled();
      void bridge.markRemoteDeviceReconnected('mac-mini');
      await settled();
      await show(bridge, file('a'));
      await show(bridge);
      expect(sent().slice(2)).toEqual(['removeAttachment:a', 'addAttachment:a', 'removeAttachment:a']);
      requests[2]!.resolve({ applied: false, draft: null, revision: 1 });
      await settled();
      expect(pendingRemovals()).toEqual(['a']);
    });

    it('keeps a newer failed removal queued when the first removal answers late', async () => {
      const bridge = await start();
      await show(bridge, file('a'), file('b'));
      requests[0]!.resolve(added('a', 2));
      requests[1]!.resolve(added('b', 3));
      await settled();
      await show(bridge);
      await show(bridge, file('a'));
      await show(bridge);
      expect(sent().slice(2)).toEqual([
        'removeAttachment:a', 'removeAttachment:b', 'addAttachment:a', 'removeAttachment:a',
      ]);
      requests[4]!.reject(new Error('disconnected'));
      requests[5]!.reject(new Error('disconnected'));
      requests[2]!.resolve({ applied: true, draft: null, revision: 4 });
      requests[3]!.resolve({ applied: true, draft: null, revision: 5 });
      await settled();
      expect(pendingRemovals()).toEqual(['a']);
    });

    describe('when an attachment added back over a failed removal cannot upload', () => {
      const bridgeRef: { current: ReturnType<typeof createBridge> | null } = { current: null };
      let hostIds: Set<string>;
      let revision: number;
      const answer = (request: Request) => {
        const present = request.op === 'addAttachment';
        if (present) hostIds.add(request.id);
        else hostIds.delete(request.id);
        revision += 1;
        request.resolve(present ? added(request.id, revision) : { applied: true, draft: null, revision });
      };
      const hostDraft = () => ({
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        revision,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, text: '', updatedAt: revision, revision,
          attachments: [...hostIds].map((id) => added(id, revision).attachment),
        },
      });
      const addBackAndFail = async (fail: (request: Request) => void) => {
        const bridge = await start();
        bridgeRef.current = bridge;
        hostIds = new Set();
        revision = 1;
        const mutate = remoteInvoke.getMockImplementation()!;
        remoteInvoke.mockImplementation((deviceId: string, channel: string, args: unknown[]) => {
          if (channel !== COMPOSER_DRAFT_GET_CHANNEL) return mutate(deviceId, channel, args);
          return Promise.resolve(hostDraft());
        });
        bridge.watchRemoteDraft('mac-mini', COMPOSER_DRAFT_NEW_SESSION_KEY);
        await settled();
        await show(bridge, file('a'));
        answer(requests[0]!);
        await settled();
        await show(bridge);
        requests[1]!.reject(new Error('disconnected'));
        await settled();
        expect(pendingRemovals()).toEqual(['a']);
        await show(bridge, file('a'));
        fail(requests[2]!);
        await settled();
        expect(sent().slice(0, 3)).toEqual(['addAttachment:a', 'removeAttachment:a', 'addAttachment:a']);
        expect([...hostIds]).toEqual(['a']);
        return bridge;
      };
      const failures: Array<[string, (request: Request) => void]> = [
        ['fails', (request) => request.reject(new Error('disconnected'))],
        ['is refused', (request) => request.resolve({ applied: false, draft: null, revision })],
      ];
      const reconnect = async (bridge: ReturnType<typeof createBridge>) => {
        const answered = requests.length;
        const done = bridge.markRemoteDeviceReconnected('mac-mini');
        await settled();
        for (const request of requests.slice(answered)) answer(request);
        await done;
        await settled();
      };

      it.each(failures)('does not bring the old copy back once it is removed again (upload %s)', async (_name, fail) => {
        const bridge = await addBackAndFail(fail);
        await show(bridge);
        requests[3]?.reject(new Error('disconnected'));
        await settled();
        await reconnect(bridge);
        expect(activeAttachments.get(key)?.map(({ id }) => id)).toEqual([]);
        expect([...hostIds]).toEqual([]);
      });

      it.each(['sent', 'another account'])('forgets the old copy when the upload fails after the draft was %s', async (change) => {
        const bridge = await addBackAndFail((request) => {
          if (change === 'sent') {
            activeAttachments.set(key, []);
            void bridgeRef.current!.pushClear(key, 'sent');
          } else {
            ownerId = 'user-2';
            bridgeRef.current!.resetOwnerState();
          }
          request.reject(new Error('disconnected'));
        });
        await show(bridge);
        expect(sent().filter((op) => op.startsWith('removeAttachment'))).toHaveLength(1);
        expect(pendingRemovals()).toEqual([]);
      });

      it('keeps an attachment restored by a failed send out of the draft store once it is removed again', async () => {
        await start();
        hostIds = new Set();
        revision = 1;
        const mutate = remoteInvoke.getMockImplementation()!;
        remoteInvoke.mockImplementation((deviceId: string, channel: string, args: unknown[]) =>
          channel === COMPOSER_DRAFT_GET_CHANNEL ? Promise.resolve(hostDraft()) : mutate(deviceId, channel, args));
        setComposerDraftOwner('stale-copy-owner');
        let unwatch = () => {};
        try {
          await waitForComposerDraftHydration();
          unwatch = watchRemoteComposerDraft('mac-mini', COMPOSER_DRAFT_NEW_SESSION_KEY);
          await settled();
          saveDraft(key, { text: null, attachments: [file('a')] });
          await settled();
          const sentFiles = getDraft(key)!.attachments;
          saveDraft(key, { text: null, attachments: [] });
          await settled();
          expect(sent()).toEqual(['addAttachment:a', 'removeAttachment:a']);
          hostIds.add('a');
          revision += 1;
          for (const request of requests) request.reject(new Error('response lost'));
          await settled();
          restoreRemoteOptimisticDraft(key, { clientId: 'failed-send', text: null, attachments: sentFiles, browserComments: [] });
          await settled();
          expect(getDraft(key)?.attachments.map(({ id }) => id)).toEqual(['a']);
          expect(sent()).toEqual(['addAttachment:a', 'removeAttachment:a', 'addAttachment:a']);
          requests[2]!.reject(new Error('disconnected'));
          await settled();
          saveDraft(key, { text: null, attachments: [] });
          await settled();
          const answered = requests.length;
          for (const request of requests) request.reject(new Error('disconnected'));
          await settled();
          expect([...hostIds]).toEqual(['a']);
          const done = markRemoteDraftDeviceReconnected('mac-mini');
          await settled();
          for (const request of requests.slice(answered)) answer(request);
          await done;
          await settled();
          expect(getDraft(key)?.attachments.map(({ id }) => id)).toEqual([]);
          expect([...hostIds]).toEqual([]);
        } finally {
          unwatch();
          clearDraft(key);
          setComposerDraftOwner(null);
          resetComposerDraftSyncForTest();
        }
      });

      it.each(failures)('uploads it again without removing it while it stays in the draft (upload %s)', async (_name, fail) => {
        const bridge = await addBackAndFail(fail);
        expect(pendingRemovals()).toEqual([]);
        await show(bridge, file('a'));
        expect(sent().slice(3)).toEqual(['addAttachment:a']);
        answer(requests[3]!);
        await settled();
        await reconnect(bridge);
        expect(sent().filter((op) => op.startsWith('removeAttachment'))).toHaveLength(1);
        expect(activeAttachments.get(key)?.map(({ id }) => id)).toEqual(['a']);
      });
    });

    describe('when an upload times out but may still land on the other device', () => {
      const lost = () => new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_TIMEOUT] no invoke-result within 30000ms after first socket write");
      const removals = () => sent().filter((op) => op.startsWith('removeAttachment'));
      const shown = () => activeAttachments.get(key)?.map(({ id }) => id) ?? [];
      const draftWith = (revision: number, ...ids: string[]) => ({
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, text: 'kept', updatedAt: Date.now(), revision,
        attachments: ids.map((id) => added(id, revision).attachment),
      });
      const push = async (revision: number, ...ids: string[]) => {
        remotePushCb!({
          deviceId: 'mac-mini', channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
          payload: { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, op: 'addAttachment', revision, updatedAt: revision, draft: draftWith(revision, ...ids) },
        });
        await settled();
      };
      const absent = (revision: number) => ({ applied: false, draft: null, revision });
      const removeAfterTimeout = async (bridge: ReturnType<typeof createBridge>, order: string) => {
        await show(bridge, file('a'));
        if (order === 'while uploading') await show(bridge);
        requests[0]!.reject(lost());
        await settled();
        if (order === 'after the timeout') await show(bridge);
        expect(sent()).toEqual(['addAttachment:a', 'removeAttachment:a']);
        requests[1]!.resolve(absent(1));
        await settled();
      };

      it.each(['while uploading', 'after the timeout'])('does not bring back an attachment removed %s when the upload lands late', async (order) => {
        const bridge = await start();
        await removeAfterTimeout(bridge, order);
        await push(2, 'a', 'other');
        expect(shown()).toEqual(['other']);
        expect(removals()).toHaveLength(2);
        requests[2]!.resolve({ applied: true, draft: draftWith(3, 'other'), revision: 3 });
        await settled();
        expect(pendingRemovals()).toEqual([]);
        await push(4, 'a', 'other');
        expect(shown()).toEqual(['a', 'other']);
        expect(sent()).toHaveLength(3);
      });

      it('keeps waiting without asking again while the late upload never lands', async () => {
        const now = vi.spyOn(Date, 'now');
        try {
          const bridge = await start();
          await removeAfterTimeout(bridge, 'while uploading');
          let time = Date.now();
          for (let round = 0; round < 5; round += 1) {
            now.mockReturnValue(time += 60_000);
            bridge.observeRemoteDevicePresence({ deviceId: 'mac-mini', online: true });
            await settled();
            for (const request of requests.slice(2)) request.resolve({ sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, draft: null, revision: 1 });
            await settled();
          }
          expect(removals()).toHaveLength(1);
          expect(requests.length).toBeLessThanOrEqual(3);
          expect(pendingRemovals()).toEqual(['a']);
        } finally {
          now.mockRestore();
        }
      });

      it.each([false, true])('removes a copy that landed while disconnected (host was cleared before: %s)', async (cleared) => {
        const bridge = await start();
        await removeAfterTimeout(bridge, 'while uploading');
        const reconnect = async (draft: ReturnType<typeof draftWith> | null, revision: number) => {
          const done = bridge.markRemoteDeviceReconnected('mac-mini');
          await settled();
          expect(requests.at(-1)!.op).toBeUndefined();
          requests.at(-1)!.resolve({ sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, draft, revision, ...(cleared && !draft ? { clearedAt: 1 } : {}) });
          await done;
          await settled();
        };
        await reconnect(null, 1);
        expect(removals()).toHaveLength(1);
        expect(pendingRemovals()).toEqual(['a']);
        await reconnect(draftWith(2, 'a'), 2);
        expect(shown()).toEqual([]);
        expect(removals()).toHaveLength(2);
      });

      it('retries the follow-up removal through the normal reconnect path when it fails', async () => {
        const bridge = await start();
        await removeAfterTimeout(bridge, 'while uploading');
        await push(2, 'a');
        requests[2]!.reject(new Error('disconnected'));
        await settled();
        expect(pendingRemovals()).toEqual(['a']);
        void bridge.markRemoteDeviceReconnected('mac-mini');
        await settled();
        expect(removals()).toHaveLength(3);
        requests[3]!.resolve({ applied: true, draft: null, revision: 3 });
        await settled();
        expect(pendingRemovals()).toEqual([]);
      });

      it('shows the attachment once it is added back, and still guards the older upload after another removal', async () => {
        const bridge = await start();
        await removeAfterTimeout(bridge, 'while uploading');
        await show(bridge, file('a'));
        expect(pendingRemovals()).toEqual([]);
        requests[2]!.resolve(added('a', 2));
        await settled();
        await push(3, 'a');
        expect(shown()).toEqual(['a']);
        expect(removals()).toHaveLength(1);
        await show(bridge);
        requests[3]!.resolve({ applied: true, draft: null, revision: 4 });
        await settled();
        await push(5, 'a');
        expect(shown()).toEqual([]);
      });

      it.each(['before', 'after'])('still guards the older upload when the newer one is announced %s its receipt', async (order) => {
        const bridge = await start();
        await removeAfterTimeout(bridge, 'while uploading');
        await show(bridge, file('a'));
        if (order === 'before') await push(2, 'a');
        requests[2]!.resolve(added('a', 2));
        await settled();
        if (order === 'after') await push(2, 'a');
        expect(shown()).toEqual(['a']);
        await show(bridge);
        requests[3]!.resolve({ applied: true, draft: null, revision: 3 });
        await settled();
        expect(pendingRemovals()).toEqual(['a']);
        await push(4, 'a', 'other');
        expect(shown()).toEqual(['other']);
        expect(removals()).toHaveLength(3);
        requests[4]!.resolve({ applied: true, draft: draftWith(5, 'other'), revision: 5 });
        await settled();
        expect(pendingRemovals()).toEqual([]);
        await push(6, 'other');
        expect(sent()).toHaveLength(5);
      });

      it('stops guarding once the older upload is known to have landed before the newer one', async () => {
        const bridge = await start();
        await removeAfterTimeout(bridge, 'while uploading');
        await show(bridge, file('a'));
        await push(2, 'a');
        requests[2]!.resolve(added('a', 3));
        await settled();
        await show(bridge);
        requests[3]!.resolve({ applied: true, draft: null, revision: 4 });
        await settled();
        expect(pendingRemovals()).toEqual([]);
      });

      it('guards the upload that is still missing when both time out and only one is seen', async () => {
        const bridge = await start();
        await removeAfterTimeout(bridge, 'while uploading');
        await show(bridge, file('a'));
        await push(2, 'a');
        requests[2]!.reject(lost());
        await settled();
        await show(bridge);
        requests[3]!.resolve({ applied: true, draft: null, revision: 3 });
        await settled();
        expect(pendingRemovals()).toEqual(['a']);
        await push(4, 'a');
        expect(shown()).toEqual([]);
        expect(removals()).toHaveLength(3);
      });

      it('still guards the older upload when the newer one is removed before its receipt', async () => {
        const bridge = await start();
        await removeAfterTimeout(bridge, 'while uploading');
        await show(bridge, file('a'));
        await show(bridge);
        requests[2]!.resolve(added('a', 2));
        requests[3]!.resolve({ applied: true, draft: null, revision: 3 });
        await settled();
        for (const request of requests.slice(4)) request.resolve(absent(3));
        await settled();
        expect(pendingRemovals()).toEqual(['a']);
        const before = removals().length;
        await push(4, 'a');
        expect(shown()).toEqual([]);
        expect(removals()).toHaveLength(before + 1);
      });

      it.each([[1, 1], [3, 0]])('asks again only for a copy newer than the removal receipt (receipt revision %s)', async (revision, extra) => {
        const bridge = await start();
        await show(bridge, file('a'));
        await show(bridge);
        requests[0]!.reject(lost());
        await settled();
        await push(2, 'a', 'other');
        expect(removals()).toHaveLength(1);
        requests[1]!.resolve({ applied: revision === 3, draft: null, revision });
        await settled();
        expect(removals()).toHaveLength(1 + extra);
        requests[2]?.resolve({ applied: true, draft: draftWith(3, 'other'), revision: 3 });
        await settled();
        expect(removals()).toHaveLength(1 + extra);
        expect(pendingRemovals()).toEqual([]);
        expect(shown()).toEqual(['other']);
      });

      it('does not ask again once the attachment is back in the draft, and can still remove that copy later', async () => {
        const bridge = await start();
        await show(bridge, file('a'));
        await show(bridge);
        requests[0]!.reject(lost());
        await settled();
        await push(2, 'a');
        await show(bridge, file('a'));
        requests[1]!.resolve(absent(1));
        await settled();
        expect(sent()).toEqual(['addAttachment:a', 'removeAttachment:a', 'addAttachment:a']);
        expect(pendingRemovals()).toEqual([]);
        requests[2]!.reject(new Error('disconnected'));
        await settled();
        await show(bridge);
        expect(removals()).toHaveLength(2);
      });

      describe('when an attachment the other device already stored is put back', () => {
        const stored = (id: string): AttachedFile => ({ ...file(id), remoteTargetDeviceId: 'mac-mini', remoteStagedPath: `/host/${id}.zip`,
          remoteMaterializedSourcePath: file(id).path });
        const removedAfterRetry = async (bridge: ReturnType<typeof createBridge>) => {
          await show(bridge, file('a'));
          requests[0]!.reject(lost());
          await settled();
          await show(bridge, file('a'));
          requests[1]!.resolve(added('a', 2));
          await settled();
          await show(bridge);
          requests[2]!.resolve({ applied: true, draft: null, revision: 3 });
          await settled();
          expect(pendingRemovals()).toEqual(['a']);
        };

        it('keeps it when the older upload lands, without uploading or removing anything', async () => {
          const bridge = await start();
          await removedAfterRetry(bridge);
          await show(bridge, stored('a'));
          expect(pendingRemovals()).toEqual([]);
          await push(4, 'a');
          expect(shown()).toEqual(['a']);
          expect(sent()).toHaveLength(3);
        });

        it('guards the older upload again once it is removed again', async () => {
          const bridge = await start();
          await removedAfterRetry(bridge);
          await show(bridge, stored('a'));
          await show(bridge);
          requests[3]!.resolve(absent(3));
          await settled();
          await push(4, 'a');
          expect(shown()).toEqual([]);
          expect(removals()).toHaveLength(3);
        });

        it('drops a failed removal, and can still remove the stored copy later', async () => {
          const bridge = await start();
          await show(bridge, file('a'));
          requests[0]!.resolve(added('a', 2));
          await settled();
          await show(bridge);
          requests[1]!.reject(new Error('disconnected'));
          await settled();
          await show(bridge, stored('a'));
          expect(pendingRemovals()).toEqual([]);
          expect(sent()).toHaveLength(2);
          await show(bridge);
          expect(removals()).toHaveLength(2);
        });

        it.each(['push', 'reconnect'])('is not removed when it came back while the removal was still settling (%s)', async (next) => {
          const bridge = await start();
          await show(bridge, file('a'));
          await show(bridge);
          await show(bridge, stored('a'));
          requests[0]!.reject(lost());
          await settled();
          if (next === 'push') await push(2, 'a');
          else {
            void bridge.markRemoteDeviceReconnected('mac-mini');
            await settled();
          }
          requests[1]!.resolve(absent(1));
          await settled();
          expect(removals()).toHaveLength(1);
          expect(pendingRemovals()).toEqual([]);
          await push(3, 'a');
          expect(shown()).toEqual(['a']);
          expect(sent().filter((op) => op.startsWith('addAttachment'))).toHaveLength(1);
        });

        it('is removed when it came back and was removed again while settling', async () => {
          const bridge = await start();
          await show(bridge, file('a'));
          await show(bridge);
          await show(bridge, stored('a'));
          await show(bridge);
          requests[0]!.reject(lost());
          await settled();
          await push(2, 'a');
          requests[1]!.resolve(absent(1));
          await settled();
          expect(shown()).toEqual([]);
          expect(removals()).toHaveLength(2);
        });

        it('is removed when the last removal came after its upload already timed out', async () => {
          const bridge = await start();
          await show(bridge, file('a'));
          await show(bridge);
          requests[0]!.reject(lost());
          await settled();
          await show(bridge, file('a'));
          await show(bridge);
          requests[1]!.resolve(absent(1));
          await settled();
          await push(2, 'a');
          expect(shown()).toEqual([]);
          expect(removals()).toHaveLength(2);
        });

        it('does not mistake being hidden by a push for another removal', async () => {
          const bridge = await start();
          await show(bridge, file('a'));
          await show(bridge);
          await show(bridge, stored('a'));
          requests[0]!.reject(lost());
          await settled();
          await push(2, 'a');
          expect(shown()).toEqual([]);
          await show(bridge, stored('b'));
          requests[1]!.resolve(absent(1));
          await settled();
          expect(removals()).toHaveLength(1);
          await push(3, 'a');
          expect(shown()).toEqual(['a']);
        });

        it('leaves the removal of another attachment in place', async () => {
          const bridge = await start();
          await removedAfterRetry(bridge);
          await show(bridge, stored('b'));
          expect(pendingRemovals()).toEqual(['a']);
        });
      });

      it('does not hold back the same file under a new attachment id', async () => {
        const bridge = await start();
        await removeAfterTimeout(bridge, 'while uploading');
        await show(bridge, { ...file('a'), id: 'a2' });
        requests[2]!.resolve(added('a2', 2));
        await settled();
        await push(3, 'a', 'a2');
        expect(shown()).toEqual(['a2']);
        expect(sent().slice(2)).toEqual(['addAttachment:a2', 'removeAttachment:a']);
      });

      it.each([
        ['the upload never left this device', new Error('[DEVICE_LINK_MEDIA_TRANSFER_FAILED] UPLOAD_CANCELLED')],
        ['the link never opened', new Error('[DEVICE_LINK_TIMEOUT] no link-accept within 15000ms after first socket write')],
      ])('does not keep the removal when %s', async (_name, error) => {
        const bridge = await start();
        await show(bridge, file('a'));
        await show(bridge);
        requests[0]!.reject(error);
        requests[1]!.resolve(absent(1));
        await settled();
        expect(pendingRemovals()).toEqual([]);
      });

      it.each(['sent', 'another account', 'cleared on the other device'])('forgets the late upload once the draft is %s', async (change) => {
        const bridge = await start();
        await removeAfterTimeout(bridge, 'while uploading');
        if (change === 'sent') void bridge.pushClear(key, 'sent');
        else if (change === 'another account') {
          ownerId = 'user-2';
          bridge.resetOwnerState();
        } else {
          remotePushCb!({
            deviceId: 'mac-mini', channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
            payload: { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, op: 'clear', draft: null, revision: 2, updatedAt: 2, clearedAt: 2 },
          });
        }
        await settled();
        await show(bridge);
        expect(removals()).toHaveLength(1);
        expect(pendingRemovals()).toEqual([]);
      });
    });

    it('does not ask for a removal when the draft was sent', async () => {
      const bridge = await start();
      await show(bridge, file('a'));
      activeAttachments.set(key, []);
      void bridge.pushClear(key, 'sent');
      await show(bridge);
      expect(sent().filter((op) => op.startsWith('removeAttachment'))).toEqual([]);
    });

    it('ignores receipts from the previous account', async () => {
      const bridge = await start();
      await show(bridge, file('a'));
      await show(bridge);
      ownerId = 'user-2';
      bridge.resetOwnerState();
      requests[0]!.resolve(added('a', 2));
      requests[1]!.resolve({ applied: true, draft: null, revision: 3 });
      await settled();
      expect(taggedCalls).toEqual([]);
      expect(sent()).toHaveLength(2);
    });
  });

  it('keeps newer dirty text in persisted snapshot when acknowledging an older overlapping setText', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    let resolveFirst!: (value: unknown) => void;
    let rejectSecond!: (err: unknown) => void;
    let setTextCalls = 0;
    remoteInvoke.mockImplementation((_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string };
        if (mut.op === 'setText') {
          setTextCalls += 1;
          if (setTextCalls === 1) {
            return new Promise((resolve) => {
              resolveFirst = resolve;
            });
          }
          return new Promise((_resolve, reject) => {
            rejectSecond = reject;
          });
        }
      }
      return Promise.resolve({ draft: null, revision: 1 });
    });

    const p1 = bridge.pushText(key, plainTextToComposerDocument('A'));
    const p2 = bridge.pushText(key, plainTextToComposerDocument('AB'));

    resolveFirst({
      applied: true,
      revision: 1,
      draft: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        text: 'A',
        attachments: [],
        revision: 1,
        updatedAt: 1000,
      },
    });
    await p1;

    rejectSecond(new Error('[NOT_CONNECTED] offline'));
    await p2;

    const flushedAfterRestart: string[] = [];
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string };
        if (mut.op === 'setText' && mut.text) {
          flushedAfterRestart.push(mut.text);
          return {
            applied: true,
            revision: 2,
            draft: {
              sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
              text: mut.text,
              attachments: [],
              revision: 2,
              updatedAt: 2000,
            },
          };
        }
      }
      return { draft: null, revision: 2 };
    });

    const restarted = createBridge();
    await restarted.hydrateOwner(ownerId, currentOwnerPrefix());
    await restarted.markRemoteDeviceReconnected('mac-mini');
    expect(flushedAfterRestart).toEqual(['AB']);
  });

  it.each([
    { incomingRevision: 1, applied: true, nextText: null },
    { incomingRevision: 3, applied: true, nextText: 'next draft' },
    { incomingRevision: 2, applied: false, nextText: 'next draft' },
  ])('reconciles remote draft revision $incomingRevision with a sent clear (applied=$applied)', async ({
    incomingRevision, applied, nextText,
  }) => {
    const sessionKey = 'remote-sess-partner';
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    let confirmClear!: (value: unknown) => void;
    remoteInvoke.mockImplementationOnce(() => new Promise(resolve => { confirmClear = resolve; }));
    const cleared = bridge.pushClear(sessionKey, 'sent');
    const draft = {
      sessionKey, text: nextText ?? 'already sent', attachments: [],
      revision: incomingRevision, updatedAt: 2000,
    };
    remotePushCb?.({
      deviceId: 'mac-mini', channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: { sessionKey, op: 'setText', draft, revision: incomingRevision, updatedAt: 2000 },
    });
    expect(activeText.get(sessionKey)).toBeUndefined();
    confirmClear({ revision: 2, applied, draft: applied ? null : draft });
    await cleared;
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(nextText ?? '');
  });

  it.each(['before', 'after'])('continues syncing when the clear push arrives %s the RPC timeout', async (timing) => {
    const sessionKey = 'remote-sess-partner';
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    const push = (op: 'clear' | 'setText', revision: number, text?: string) => {
      remotePushCb?.({
        deviceId: 'mac-mini', channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
        payload: {
          sessionKey, op, revision, updatedAt: 2000,
          draft: text ? { sessionKey, text, attachments: [], revision, updatedAt: 2000 } : null,
        },
      });
    };

    let rejectClear!: (error: Error) => void;
    remoteInvoke.mockImplementationOnce(() => new Promise((_, reject) => { rejectClear = reject; }));
    const clear = bridge.pushClear(sessionKey, 'sent');
    push('setText', 1, 'already sent');
    if (timing === 'before') push('clear', 2);
    push('setText', 3, 'next draft');
    rejectClear(new Error('timeout'));
    await clear;
    if (timing === 'after') push('clear', 2);
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('next draft');

    push('setText', 4, 'later draft');
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('later draft');
  });

  it.each([
    'push-before-timeout',
    'push-after-timeout',
    'missing-result',
    'manual-already-empty',
    'manual-lost-both',
    'manual-lost-both-newer-edit',
    'manual-peer',
    'sent-peer',
    'manual-missed-peer',
    'sent-missed-peer',
    'manual-missed-peer-older-edit',
    'peer-clear-while-in-flight',
    'manual-missed-peer-draft',
  ] as const)(
    'reconfirms a remote clear before draining its queued successor after %s',
    async mode => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `remote-sess-lost-clear-${mode}`;
      const bridge = createBridge();
      await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
      const first = Promise.withResolvers<unknown>();
      const clear = Promise.withResolvers<unknown>();
      const clearedAt = Date.now() + 1000;
      const reason = mode.startsWith('manual') ? 'manual' : 'sent';
      const missedPeer = mode === 'manual-missed-peer' || mode === 'sent-missed-peer';
      const lostBoth = mode === 'manual-lost-both' || mode === 'manual-lost-both-newer-edit';
      const missedPeerOlderEdit = mode === 'manual-missed-peer-older-edit';
      const missedPeerDraft = mode === 'manual-missed-peer-draft';
      const getResponse = missedPeerDraft
        ? {
            sessionKey,
            revision: 3,
            draft: {
              sessionKey,
              text: 'peer draft',
              attachments: [],
              revision: 3,
              updatedAt: clearedAt + 1,
            },
          }
        : missedPeer || missedPeerOlderEdit
          ? { sessionKey, revision: 3, draft: null, clearedAt: clearedAt + 1 }
          : { sessionKey, revision: 2, draft: null, clearedAt };
      remoteInvoke
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(clear.promise)
        .mockImplementationOnce(async (_, channel) =>
          channel === COMPOSER_DRAFT_GET_CHANNEL
            ? getResponse
            : { applied: false, draft: null, revision: 3, clearedAt: clearedAt + 1 },
        );
      const writing = bridge.pushText(sessionKey, plainTextToComposerDocument('sent'));
      const clearing = bridge.pushClear(sessionKey, reason);
      const next = plainTextToComposerDocument('next draft');
      activeText.set(sessionKey, next);
      await bridge.pushText(
        sessionKey,
        next,
        missedPeerOlderEdit || mode === 'manual-lost-both-newer-edit'
          ? { gestureAt: clearedAt + 500, minUpdatedAt: clearedAt + 500 }
          : undefined,
      );
      const push = () => remotePushCb?.({
        deviceId: 'mac-mini', channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
        payload: { sessionKey, op: 'clear', draft: null, revision: 2, updatedAt: clearedAt, clearedAt },
      });
      if (!lostBoth && mode !== 'push-after-timeout') push();
      if (mode === 'peer-clear-while-in-flight') {
        remotePushCb?.({
          deviceId: 'mac-mini', channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
          payload: { sessionKey, op: 'clear', draft: null, revision: 3, updatedAt: clearedAt + 1, clearedAt: clearedAt + 1 },
        });
        clear.resolve({ applied: true, revision: 2, draft: null, clearedAt });
        await clearing;
        first.resolve({ applied: true, revision: 1, draft: null });
        await writing;
        expect(remoteInvoke).toHaveBeenCalledTimes(2);
        expect(activeText.get(sessionKey)).toBeNull();
        expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())).toEqual([]);
        return;
      }
      if (mode === 'missing-result') clear.resolve(null);
      else clear.reject(new Error('timeout'));
      await clearing;
      if (mode === 'push-after-timeout') push();
      if (mode === 'manual-peer' || mode === 'sent-peer') {
        remotePushCb?.({
          deviceId: 'mac-mini', channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
          payload: { sessionKey, op: 'clear', draft: null, revision: 3, updatedAt: clearedAt + 1, clearedAt: clearedAt + 1 },
        });
        first.resolve({ applied: true, revision: 1, draft: null });
        await writing;
        expect(remoteInvoke).toHaveBeenCalledTimes(2);
        expect(activeText.get(sessionKey)).toBeNull();
        expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())).toEqual([]);
        return;
      }
      expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())[0]?.snapshot).toMatchObject({
        pendingClear: { reason }, dirtyText: true, text: next,
      });
      first.resolve({ applied: true, revision: 1, draft: null });
      await writing;
      if (mode === 'manual-lost-both') {
        await vi.waitFor(() => expect(remoteInvoke).toHaveBeenCalledTimes(3));
        expect(remoteInvoke.mock.calls[2]).toEqual(['mac-mini', COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]]);
        expect(activeText.get(sessionKey)).toEqual(next);
        expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())[0]?.snapshot).toMatchObject({
          pendingClear: { reason }, dirtyText: true, text: next,
        });
        remoteInvoke.mockResolvedValueOnce(getResponse);
        push();
        await bridge.syncRemoteDraft('mac-mini', sessionKey);
        expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
          expect.objectContaining({ op: 'setText', text: 'next draft', baseRevision: 2 }),
        ]);
        return;
      }
      if (missedPeer) {
        await vi.waitFor(() => expect(remoteInvoke).toHaveBeenCalledTimes(3));
        expect(remoteInvoke.mock.calls[2]).toEqual(['mac-mini', COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]]);
        expect(activeText.get(sessionKey)).toBeNull();
        expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())).toEqual([]);
        return;
      }
      if (missedPeerDraft) {
        await vi.waitFor(() => expect(remoteInvoke).toHaveBeenCalledTimes(4));
        expect(remoteInvoke.mock.calls[2]).toEqual(['mac-mini', COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]]);
        expect(remoteInvoke).toHaveBeenLastCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
          expect.objectContaining({ op: 'setText', text: 'next draft', baseRevision: 0 }),
        ]);
        return;
      }
      await vi.waitFor(() => expect(remoteInvoke).toHaveBeenCalledTimes(4));
      expect(remoteInvoke.mock.calls[2]).toEqual(['mac-mini', COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]]);
      expect(remoteInvoke).toHaveBeenLastCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
        expect.objectContaining({
          op: 'setText',
          text: 'next draft',
          baseRevision: missedPeerOlderEdit ? 3 : 2,
        }),
      ]);
    },
  );

  it.each(['ack', 'push-before-ack', 'drain-before-ack', 'push-then-drain', 'rejected', 'peer-clear'] as const)(
    'advances the queued remote edit baseline only for our confirmed clear: %s',
    async (mode) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = 'remote-sess-queued-clear';
      const bridge = createBridge();
      await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
      const first = Promise.withResolvers<unknown>();
      const clear = Promise.withResolvers<unknown>();
      remoteInvoke.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => clear.promise);
      const writing = bridge.pushText(sessionKey, plainTextToComposerDocument('sent'));
      const clearing = bridge.pushClear(sessionKey, 'sent');
      const next = plainTextToComposerDocument('next draft');
      activeText.set(sessionKey, next);
      await bridge.pushText(sessionKey, next);
      const clearedAt = Date.now() + 1000;
      const applied = mode !== 'rejected' && mode !== 'peer-clear';
      const finishFirst = async () => {
        first.resolve({ applied: true, revision: 1, draft: null });
        await writing;
      };
      if (mode === 'push-before-ack' || mode === 'push-then-drain' || mode === 'peer-clear') {
        remotePushCb?.({
          deviceId: 'mac-mini', channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
          payload: { sessionKey, op: 'clear', draft: null, revision: 2, updatedAt: clearedAt, clearedAt },
        });
      }
      const drainBeforeAck = mode === 'drain-before-ack' || mode === 'push-then-drain' || mode === 'peer-clear';
      if (drainBeforeAck) await finishFirst();
      clear.resolve({ applied, revision: 2, draft: null, clearedAt });
      await clearing;
      if (!drainBeforeAck) {
        expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())[0]?.snapshot.revision).toBe(applied ? 2 : 0);
        await finishFirst();
      }
      expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
        expect.objectContaining({ op: 'setText', text: 'next draft', baseRevision: applied ? 2 : 0 }),
      ]);
    },
  );

  it.each([
    'empty-host-missed-push',
    'empty-host-in-flight-push',
    'synced-draft-unseen-peer-clear',
    'synced-draft-unseen-peer-clear-newer-edit',
    'empty-host-missed-own-push-later-peer-push',
    'empty-host-missed-own-push-later-peer-push-newer-edit',
    'retry-after-acknowledged-text',
    'retry-missed-push-unseen-peer-clear',
    'retry-missed-push-newer-edit',
  ] as const)(
    'rebases verified empty manual clear successors while protecting against intervening peer clears: %s',
    async mode => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `remote-sess-empty-manual-${mode}`;
      const bridge = createBridge();
      await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
      const nowBase = Date.now();
      const clearedAt = nowBase + 1000;

      if (mode === 'synced-draft-unseen-peer-clear' || mode === 'synced-draft-unseen-peer-clear-newer-edit' ||
          mode === 'retry-after-acknowledged-text') {
        remoteInvoke.mockResolvedValueOnce({
          applied: true,
          revision: 1,
          draft: {
            sessionKey,
            text: 'synced old draft',
            attachments: [],
            revision: 1,
            updatedAt: nowBase,
          },
        });
        const initial = plainTextToComposerDocument('synced old draft');
        activeText.set(sessionKey, initial);
        await bridge.pushText(sessionKey, initial);
        remoteInvoke.mockClear();
      }

      const clear = Promise.withResolvers<unknown>();
      const retrySnapshot = { sessionKey, revision: 3, draft: null, clearedAt };
      remoteInvoke.mockReturnValueOnce(clear.promise);
      if (mode.startsWith('retry-')) {
        remoteInvoke.mockImplementationOnce(async (_, channel) =>
          channel === COMPOSER_DRAFT_GET_CHANNEL
            ? retrySnapshot
            : { applied: false, revision: 4, draft: null, clearedAt: clearedAt + 1 },
        );
      }
      if (!mode.startsWith('retry-') || mode === 'retry-missed-push-newer-edit') {
        remoteInvoke.mockResolvedValueOnce({
          applied: true,
          revision: 4,
          draft: {
            sessionKey,
            text: 'typed after clear',
            attachments: [],
            revision: 4,
            updatedAt: clearedAt + 500,
          },
        });
      }

      activeText.set(sessionKey, null);
      const clearing = bridge.pushClear(sessionKey, 'manual');
      const next = plainTextToComposerDocument('typed after clear');
      activeText.set(sessionKey, next);
      const newerThanPeer =
        mode === 'synced-draft-unseen-peer-clear-newer-edit' ||
        mode === 'empty-host-missed-own-push-later-peer-push-newer-edit' ||
        mode === 'retry-missed-push-newer-edit';
      const writing = bridge.pushText(
        sessionKey,
        next,
        newerThanPeer ? { gestureAt: clearedAt + 500, minUpdatedAt: clearedAt + 500 } : undefined,
      );

      if (mode === 'empty-host-in-flight-push') {
        remotePushCb?.({
          deviceId: 'mac-mini',
          channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
          payload: { sessionKey, op: 'clear', draft: null, revision: 1, updatedAt: clearedAt, clearedAt },
        });
      }
      if (
        mode === 'empty-host-missed-own-push-later-peer-push' ||
        mode === 'empty-host-missed-own-push-later-peer-push-newer-edit'
      ) {
        remotePushCb?.({
          deviceId: 'mac-mini',
          channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
          payload: {
            sessionKey,
            op: 'clear',
            draft: null,
            revision: 2,
            updatedAt: clearedAt + 1,
            clearedAt: clearedAt + 1,
          },
        });
      }

      if (mode.startsWith('retry-')) {
        clear.reject(new Error('timeout'));
        await clearing;
        await writing;
        bridge.markRemoteDeviceReconnected('mac-mini');
        await vi.waitFor(() => expect(remoteInvoke.mock.calls[1]).toEqual([
          'mac-mini', COMPOSER_DRAFT_GET_CHANNEL, [sessionKey],
        ]));
        if (mode !== 'retry-missed-push-newer-edit') {
          expect(remoteInvoke).toHaveBeenCalledTimes(2);
          expect(activeText.get(sessionKey)).toEqual(next);
          expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())[0]?.snapshot).toMatchObject({
            pendingClear: { reason: 'manual' }, dirtyText: true, text: next,
          });
          if (mode === 'retry-after-acknowledged-text') return;
          remotePushCb?.({
            deviceId: 'mac-mini', channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
            payload: { sessionKey, op: 'clear', draft: null, revision: 2, clearedAt: clearedAt - 1, updatedAt: clearedAt - 1 },
          });
          remoteInvoke.mockResolvedValueOnce(retrySnapshot);
          await bridge.syncRemoteDraft('mac-mini', sessionKey);
          expect(remoteInvoke.mock.calls[2]).toEqual(['mac-mini', COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]]);
          expect(activeText.get(sessionKey)).toBeNull();
          expect(
            remoteInvoke.mock.calls.filter(
              ([, channel, args]) =>
                channel === COMPOSER_DRAFT_MUTATE_CHANNEL && (args as [{ op: string }])[0].op === 'setText',
            ),
          ).toEqual([]);
          expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())).toEqual([]);
          return;
        }
        await vi.waitFor(() =>
          expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
            expect.objectContaining({ op: 'setText', text: 'typed after clear', baseRevision: 3 }),
          ]),
        );
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('typed after clear');
        return;
      }

      const replyRevision =
        mode === 'synced-draft-unseen-peer-clear' || mode === 'synced-draft-unseen-peer-clear-newer-edit'
          ? 3
          : 1;
      clear.resolve({ applied: false, revision: replyRevision, draft: null, clearedAt });
      await clearing;
      await writing;

      if (
        mode === 'synced-draft-unseen-peer-clear' ||
        mode === 'empty-host-missed-own-push-later-peer-push'
      ) {
        expect(remoteInvoke).toHaveBeenCalledTimes(1);
        expect(activeText.get(sessionKey)).toBeNull();
        expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())).toEqual([]);
        return;
      }

      const expectedBaseRevision =
        mode === 'empty-host-missed-own-push-later-peer-push-newer-edit'
          ? 2
          : replyRevision;
      expect(remoteInvoke).toHaveBeenCalledTimes(2);
      expect(remoteInvoke).toHaveBeenLastCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
        expect.objectContaining({
          op: 'setText',
          text: 'typed after clear',
          baseRevision: expectedBaseRevision,
        }),
      ]);
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('typed after clear');
      expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())[0]?.snapshot.text).toEqual(next);
    },
  );

  it.each([
    'manual-same-clear',
    'sent-same-clear',
    'manual-later-peer-clear',
    'manual-missing-clearedAt',
  ] as const)(
    'reconciles remote clear successors beside attachment-only records on retry: %s',
    async (mode) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `remote-sess-clear-att-only-${mode}`;
      const bridge = createBridge();
      await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
      const t10 = Date.now();
      const t30 = t10 + 30;
      const t40 = t10 + 40;
      const t45 = t10 + 45;
      const t50 = t10 + 50;
      const att: ComposerDraftAttachment = {
        id: 'att-after-clear',
        name: 'shot.png',
        mimeType: 'image/png',
        size: 128,
        ext: '.png',
        category: 'image',
        mediaUrl: 'cindy-media://blobs/att-after-clear',
        addedAt: t50,
      };

      remoteInvoke.mockResolvedValueOnce({
        applied: true,
        revision: 1,
        draft: { sessionKey, text: 'initial', attachments: [], revision: 1, updatedAt: t10 },
      });
      const initialDoc = plainTextToComposerDocument('initial');
      activeText.set(sessionKey, initialDoc);
      await bridge.pushText(sessionKey, initialDoc);
      remoteInvoke.mockClear();

      const clearRpc = Promise.withResolvers<unknown>();
      const attOnlyDraft: ComposerDraftRecord = {
        sessionKey,
        text: '',
        attachments: [att],
        revision: 3,
        updatedAt: t50,
      };
      const getClearedAt =
        mode === 'manual-later-peer-clear'
          ? t45
          : mode === 'manual-missing-clearedAt'
            ? undefined
            : t40;
      remoteInvoke
        .mockReturnValueOnce(clearRpc.promise)
        .mockResolvedValueOnce({
          sessionKey,
          draft: attOnlyDraft,
          revision: 3,
          ...(getClearedAt !== undefined ? { clearedAt: getClearedAt } : {}),
        })
        .mockResolvedValueOnce({
          applied: true,
          revision: 4,
          draft: {
            sessionKey,
            text: 'successor B',
            attachments: [att],
            revision: 4,
            updatedAt: t50,
          },
        });

      const reason = mode === 'sent-same-clear' ? 'sent' : 'manual';
      activeText.set(sessionKey, null);
      const clearing = bridge.pushClear(sessionKey, reason);
      const successorDoc = plainTextToComposerDocument('successor B');
      activeText.set(sessionKey, successorDoc);
      const writing = bridge.pushText(sessionKey, successorDoc, { gestureAt: t30, minUpdatedAt: t30 });

      remotePushCb?.({
        deviceId: 'mac-mini',
        channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
        payload: { sessionKey, op: 'clear', draft: null, revision: 2, updatedAt: t40, clearedAt: t40 },
      });
      clearRpc.reject(new Error('timeout'));
      await clearing;
      await writing;

      bridge.markRemoteDeviceReconnected('mac-mini');
      await vi.waitFor(() =>
        expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]),
      );

      if (mode === 'manual-same-clear' || mode === 'sent-same-clear') {
        await vi.waitFor(() =>
          expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
            expect.objectContaining({ op: 'setText', text: 'successor B', baseRevision: 3 }),
          ]),
        );
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('successor B');
        expect(activeAttachments.get(sessionKey)?.map((item) => item.id)).toEqual(['att-after-clear']);
        expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())[0]?.snapshot.text).toEqual(successorDoc);
        return;
      }

      const setTextCalls = () =>
        remoteInvoke.mock.calls.filter(
          ([, channel, args]) =>
            channel === COMPOSER_DRAFT_MUTATE_CHANNEL && (args as [{ op: string }])[0].op === 'setText',
        );

      if (mode === 'manual-later-peer-clear') {
        await vi.waitFor(() => expect(activeText.get(sessionKey)).toBeNull());
        expect(activeAttachments.get(sessionKey)?.map((item) => item.id)).toEqual(['att-after-clear']);
        expect(setTextCalls()).toEqual([]);
        return;
      }

      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(setTextCalls()).toEqual([]);
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('successor B');
      expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())[0]?.snapshot).toMatchObject({
        pendingClear: { reason: 'manual' },
        dirtyText: true,
        text: successorDoc,
      });
    },
  );

  it.each(['earlier-peer-clear', 'later-peer-clear'] as const)(
    'reconciles remote clear successor against an already-cleared cached draft tombstone: %s',
    async (mode) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `remote-sess-cached-already-cleared-${mode}`;
      const bridge = createBridge();
      await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
      const t10 = Date.now();
      const t15 = t10 + 15;
      const t30 = t10 + 30;
      const t35 = t10 + 35;

      remoteInvoke.mockResolvedValueOnce({
        applied: true,
        revision: 1,
        draft: { sessionKey, text: 'cached draft', attachments: [], revision: 1, updatedAt: t10 },
      });
      const cachedDoc = plainTextToComposerDocument('cached draft');
      activeText.set(sessionKey, cachedDoc);
      await bridge.pushText(sessionKey, cachedDoc);
      remoteInvoke.mockClear();

      const clearRpc = Promise.withResolvers<unknown>();
      remoteInvoke.mockReturnValueOnce(clearRpc.promise);
      if (mode === 'earlier-peer-clear') {
        remoteInvoke.mockResolvedValueOnce({
          applied: true,
          revision: 3,
          draft: { sessionKey, text: 'successor B', attachments: [], revision: 3, updatedAt: t30 },
        });
      }

      activeText.set(sessionKey, null);
      const clearing = bridge.pushClear(sessionKey, 'manual');
      const successorDoc = plainTextToComposerDocument('successor B');
      activeText.set(sessionKey, successorDoc);
      const writing = bridge.pushText(sessionKey, successorDoc, { gestureAt: t30, minUpdatedAt: t30 });

      clearRpc.resolve({
        applied: false,
        revision: 2,
        draft: null,
        clearedAt: mode === 'earlier-peer-clear' ? t15 : t35,
      });
      await clearing;
      await writing;

      if (mode === 'earlier-peer-clear') {
        expect(remoteInvoke).toHaveBeenLastCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
          expect.objectContaining({ op: 'setText', text: 'successor B', baseRevision: 2 }),
        ]);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('successor B');
        expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())[0]?.snapshot.text).toEqual(successorDoc);
      } else {
        expect(remoteInvoke).toHaveBeenCalledTimes(1);
        expect(activeText.get(sessionKey)).toBeNull();
        expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())).toEqual([]);
      }
    },
  );

  it('preserves post-clear edits when the locally initiated clear push echoes before or after RPC completion, while honoring later remote clears', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    const clearResolvers: Array<(value: unknown) => void> = [];
    remoteInvoke.mockImplementation((_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string };
        if (mut.op === 'clear') {
          return new Promise((resolve) => {
            clearResolvers.push(resolve);
          });
        }
        if (mut.op === 'setText') {
          return Promise.resolve({
            applied: true,
            revision: 3,
            draft: {
              sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
              text: mut.text ?? '',
              attachments: [],
              revision: 3,
              updatedAt: 3000,
            },
          });
        }
      }
      return Promise.resolve({ draft: null, revision: 2 });
    });

    const clearPromise = bridge.pushClear(key, 'sent');
    const nextDoc = plainTextToComposerDocument('next message after clear');
    activeText.set(key, nextDoc);
    const pushTextPromise = bridge.pushText(key, nextDoc);

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'clear',
        draft: null,
        revision: 2,
        updatedAt: 2000,
        clearedAt: 2000,
      },
    });

    expect(clearResolvers).toHaveLength(1);
    expect(composerDocumentToPlainText(activeText.get(key) ?? null)).toBe('next message after clear');

    for (const resolve of clearResolvers) {
      resolve({ applied: true, draft: null, revision: 2, clearedAt: 2000 });
    }
    await clearPromise;
    await pushTextPromise;
    expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
      expect.objectContaining({ op: 'setText', baseRevision: 2, text: 'next message after clear' }),
    ]);

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'clear',
        draft: null,
        revision: 2,
        updatedAt: 2000,
        clearedAt: 2000,
      },
    });
    expect(composerDocumentToPlainText(activeText.get(key) ?? null)).toBe('next message after clear');

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'clear',
        draft: null,
        revision: 4,
        updatedAt: 4000,
        clearedAt: 4000,
      },
    });
    expect(activeText.get(key)).toBeNull();
  });

  it('migrates legacy remote-session drafts to their owning device and keeps local/remote revisions independent', async () => {
    writePersistedComposerDraft(
      `${currentOwnerPrefix()}remote-sess-legacy`,
      plainTextToComposerDocument('legacy remote draft'),
    );
    writePersistedComposerDraft(
      `${currentOwnerPrefix()}local-sess-legacy`,
      plainTextToComposerDocument('legacy local draft'),
    );
    localList.mockResolvedValue({
      drafts: [
        {
          sessionKey: 'remote-sess-legacy',
          text: 'stale local copy',
          attachments: [],
          revision: 100,
          updatedAt: 5000,
        },
      ],
    });

    const syncedToRemote: Array<{ sessionKey: string; text?: string }> = [];
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; sessionKey: string; text?: string };
        if (mut.op === 'setText') {
          syncedToRemote.push({ sessionKey: mut.sessionKey, text: mut.text });
          return {
            applied: true,
            revision: 1,
            draft: {
              sessionKey: mut.sessionKey,
              text: mut.text ?? '',
              attachments: [],
              revision: 1,
              updatedAt: 6000,
            },
          };
        }
      }
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return {
          sessionKey: 'remote-sess-legacy',
          revision: 2,
          draft: {
            sessionKey: 'remote-sess-legacy',
            text: 'updated on remote',
            attachments: [],
            revision: 2,
            updatedAt: 7000,
          },
        };
      }
      return { applied: true, draft: null, revision: 1 };
    });

    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    const importCalls = localMutate.mock.calls.filter(
      ([mut]) => (mut as { op: string }).op === 'importLegacy',
    );
    expect(importCalls).toHaveLength(1);
    const importedKeys = (
      (importCalls[0]?.[0] as { entries: Array<{ sessionKey: string }> }).entries
    ).map((entry) => entry.sessionKey);
    expect(importedKeys).toEqual(['local-sess-legacy']);
    expect(readPersistedComposerDrafts(currentOwnerPrefix())).toEqual([]);
    expect(composerDocumentToPlainText(activeText.get('remote-sess-legacy') ?? null)).toBe(
      'legacy remote draft',
    );

    await bridge.syncRemoteDraft('mac-mini', 'remote-sess-legacy');
    expect(syncedToRemote).toEqual([
      { sessionKey: 'remote-sess-legacy', text: 'legacy remote draft' },
    ]);
    expect(composerDocumentToPlainText(activeText.get('remote-sess-legacy') ?? null)).toBe(
      'updated on remote',
    );
  });

  it('recovers a legacy remote draft across restarts until its new snapshot is saved', async () => {
    const failedKey = 'remote-sess-legacy-quota';
    const controlKey = 'remote-sess-legacy-control';
    const original = plainTextToComposerDocument('original remote draft');
    const control = plainTextToComposerDocument('control draft');
    const updatedAt = Date.now();
    expect(writePersistedComposerDraft(`${ownerPrefix}${failedKey}`, original, updatedAt)).toBe(true);
    expect(writePersistedComposerDraft(`${ownerPrefix}${controlKey}`, control, updatedAt)).toBe(true);

    const setItem = Storage.prototype.setItem;
    const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === `cindy.remoteComposerDraft.v1:${ownerPrefix}${failedKey}`) {
        throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
      }
      setItem.call(this, key, value);
    });
    remoteInvoke.mockRejectedValue(new Error('[NOT_CONNECTED] offline'));

    async function coldStart() {
      activeText.clear();
      const bridge = createBridge();
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      await bridge.syncRemoteDraft('mac-mini', failedKey);
      return bridge;
    }

    try {
      const first = await coldStart();
      expect(activeText.get(failedKey)).toEqual(original);
      expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([{ sessionId: failedKey, text: original, updatedAt }]);
      expect(readPersistedRemoteComposerDrafts(ownerPrefix).map(({ localKey }) => localKey)).toEqual([controlKey]);
      await first.pushText(failedKey, plainTextToComposerDocument('unconfirmed offline edit'));
      expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([{ sessionId: failedKey, text: original, updatedAt }]);
      first.resetForTest();

      const reopened = await coldStart();
      expect(activeText.get(failedKey)).toEqual(original);
      expect(activeText.get(controlKey)).toEqual(control);
      expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([{ sessionId: failedKey, text: original, updatedAt }]);
      reopened.resetForTest();
    } finally {
      quota.mockRestore();
    }

    await coldStart();
    expect(activeText.get(failedKey)).toEqual(original);
    expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
    expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toContainEqual({
      localKey: failedKey,
      snapshot: { v: 1, deviceId: 'mac-mini', sessionKey: failedKey, text: original, updatedAt, revision: 0, dirtyText: true },
    });
    expect(localMutate).not.toHaveBeenCalled();
  });

  it.each(['edit', 'empty edit', 'local clear', 'remote clear'] as const)(
    'retires the retained legacy remote draft after a later %s',
    async (action) => {
      const sessionKey = 'remote-sess-legacy-retained';
      const original = plainTextToComposerDocument('legacy text');
      const replacement = plainTextToComposerDocument('newer text');
      expect(writePersistedComposerDraft(`${ownerPrefix}${sessionKey}`, original)).toBe(true);
      const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
      });
      remoteInvoke.mockRejectedValue(new Error('[NOT_CONNECTED] offline'));
      const bridge = createBridge();

      try {
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        expect(readPersistedComposerDrafts(ownerPrefix).map(entry => entry.text)).toEqual([original]);

        if (action === 'edit') {
          quota.mockRestore();
          await bridge.pushText(sessionKey, replacement);
        } else if (action === 'empty edit') {
          await bridge.pushText(sessionKey, plainTextToComposerDocument(''));
        } else if (action === 'local clear') {
          await bridge.pushClear(sessionKey);
        } else {
          remotePushCb?.({
            deviceId: 'mac-mini', channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
            payload: { sessionKey, op: 'clear', draft: null, revision: 1, updatedAt: Date.now() },
          });
        }
      } finally {
        quota.mockRestore();
      }

      expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
      bridge.resetForTest();
      activeText.clear();
      await createBridge().hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey) ?? null).toEqual(action === 'edit' ? replacement : null);
    },
  );

  it.each([
    ['applied', false],
    ['already saved', false],
    ['push', false],
    ['applied', true],
    ['already saved', true],
    ['push', true],
  ] as const)(
    'does not replay superseded text after Host confirmation by %s (concurrent snapshot: %s)',
    async (confirmation, hasConcurrentSnapshot) => {
      const sessionKey = 'remote-sess-legacy-host-confirmed';
      const key = `${ownerPrefix}${sessionKey}`;
      const original = plainTextToComposerDocument('legacy text');
      const replacement = plainTextToComposerDocument('newer text');
      const updatedAt = Date.now() - 100;
      expect(writePersistedComposerDraft(key, original, updatedAt)).toBe(true);
      const setItem = Storage.prototype.setItem;
      let injectSnapshot = hasConcurrentSnapshot;
      const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, storageKey) {
        if (injectSnapshot) {
          injectSnapshot = false;
          setItem.call(this, storageKey, JSON.stringify({
            v: 1, deviceId: 'mac-mini', sessionKey, text: original, updatedAt, revision: 0, dirtyText: true,
          }));
        }
        throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
      });
      const bridge = createBridge();
      const storedDraft: ComposerDraftRecord = {
        sessionKey,
        text: 'newer text',
        richDoc: replacement,
        richDocText: 'newer text',
        attachments: [],
        revision: 1,
        updatedAt: Date.now(),
      };
      try {
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        expect(activeText.get(sessionKey)).toEqual(original);
        activeText.set(sessionKey, replacement);
        remoteInvoke.mockImplementationOnce(async () => {
          if (confirmation === 'push') {
            remotePushCb?.({
              deviceId: 'mac-mini', channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
              payload: { sessionKey, op: 'setText', draft: storedDraft, revision: 1, updatedAt: storedDraft.updatedAt },
            });
            throw new Error('[NOT_CONNECTED] response lost');
          }
          return { applied: confirmation === 'applied', draft: storedDraft, revision: 1 };
        });
        await bridge.pushText(sessionKey, replacement);

        bridge.resetForTest();
        activeText.clear();
        remoteInvoke.mockClear();
        let hostDraft = storedDraft;
        remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
          if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
            const mutation = args[0] as Extract<ComposerDraftMutation, { op: 'setText' }>;
            hostDraft = { ...storedDraft, text: mutation.text, richDoc: mutation.richDoc, richDocText: mutation.text, revision: 2 };
            return { applied: true, draft: hostDraft, revision: hostDraft.revision };
          }
          return { sessionKey, draft: hostDraft, revision: hostDraft.revision };
        });
        const restarted = createBridge();
        await restarted.hydrateOwner(ownerId, ownerPrefix);
        await restarted.syncRemoteDraft('mac-mini', sessionKey);

        expect(remoteInvoke.mock.calls).toEqual([['mac-mini', COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]]]);
        expect(hostDraft).toEqual(storedDraft);
        expect(activeText.get(sessionKey)).toEqual(replacement);
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
      } finally {
        quota.mockRestore();
      }
    },
  );

  it('does not replay a confirmed text when a duplicate save has a newer timestamp', async () => {
    const sessionKey = 'remote-sess-identical-confirmation';
    const textDoc = plainTextToComposerDocument('same text');
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const bridge = createBridge();
    let resolveFirst!: (result: ComposerDraftMutateResult) => void;
    try {
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      remoteInvoke.mockImplementationOnce(() => new Promise<ComposerDraftMutateResult>((resolve) => {
        resolveFirst = resolve;
      }));
      const firstPush = bridge.pushText(sessionKey, textDoc);
      expect(remoteInvoke).toHaveBeenCalledTimes(1);

      now.mockReturnValue(2000);
      await bridge.pushText(sessionKey, textDoc);
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)[0]?.snapshot).toMatchObject({
        text: textDoc,
        updatedAt: 2000,
        dirtyText: true,
      });

      const acknowledgedDraft: ComposerDraftRecord = {
        sessionKey,
        text: 'same text',
        richDoc: textDoc,
        richDocText: 'same text',
        attachments: [],
        revision: 1,
        updatedAt: 3000,
      };
      resolveFirst({ applied: true, draft: acknowledgedDraft, revision: 1 });
      await firstPush;

      expect(readPersistedRemoteComposerDrafts(ownerPrefix)[0]?.snapshot.dirtyText).toBeUndefined();

      bridge.resetForTest();
      activeText.clear();
      const newerHostDoc = plainTextToComposerDocument('newer Host draft');
      let hostDraft: ComposerDraftRecord = {
        ...acknowledgedDraft,
        text: 'newer Host draft',
        richDoc: newerHostDoc,
        richDocText: 'newer Host draft',
        revision: 2,
        updatedAt: 4000,
      };
      remoteInvoke.mockClear();
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
          const mutation = args[0] as Extract<ComposerDraftMutation, { op: 'setText' }>;
          hostDraft = {
            ...hostDraft,
            text: mutation.text,
            richDoc: mutation.richDoc,
            richDocText: mutation.text,
            revision: hostDraft.revision + 1,
          };
          return { applied: true, draft: hostDraft, revision: hostDraft.revision };
        }
        return { sessionKey, draft: hostDraft, revision: hostDraft.revision };
      });

      const restarted = createBridge();
      await restarted.hydrateOwner(ownerId, ownerPrefix);
      await restarted.syncRemoteDraft('mac-mini', sessionKey);

      expect(remoteInvoke.mock.calls.map(([, channel]) => channel)).toEqual([COMPOSER_DRAFT_GET_CHANNEL]);
      expect(hostDraft.text).toBe('newer Host draft');
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('newer Host draft');
    } finally {
      now.mockRestore();
    }
  });

  it('keeps a newer unsynced snapshot saved by another window while a Host edit is in flight', async () => {
    const sessionKey = 'remote-sess-legacy-confirm-race';
    const key = `${ownerPrefix}${sessionKey}`;
    const original = plainTextToComposerDocument('legacy text');
    const confirmed = plainTextToComposerDocument('confirmed text');
    const newer = plainTextToComposerDocument('newer offline edit');
    expect(writePersistedComposerDraft(key, original, Date.now() - 100)).toBe(true);
    const setItem = Storage.prototype.setItem;
    const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
    });
    const bridge = createBridge();
    try {
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      remoteInvoke.mockImplementationOnce(async () => {
        setItem.call(localStorage, `cindy.remoteComposerDraft.v1:${key}`, JSON.stringify({
          v: 1, deviceId: 'mac-mini', sessionKey, text: newer, updatedAt: Date.now() + 100, revision: 0, dirtyText: true,
        }));
        return { applied: true, revision: 1, draft: {
          sessionKey, text: 'confirmed text', richDoc: confirmed, richDocText: 'confirmed text',
          attachments: [], revision: 1, updatedAt: Date.now(),
        } };
      });
      await bridge.pushText(sessionKey, confirmed);
      bridge.resetForTest();
      activeText.clear();
      await createBridge().hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey)).toEqual(newer);
      expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
    } finally {
      quota.mockRestore();
    }
  });

  it('leaves a concurrently saved remote snapshot in place when migrating its legacy draft fails', async () => {
    const sessionKey = 'remote-sess-legacy-concurrent';
    const original = plainTextToComposerDocument('legacy text');
    const concurrent = plainTextToComposerDocument('newer durable draft');
    const updatedAt = Date.now();
    expect(writePersistedComposerDraft(`${ownerPrefix}${sessionKey}`, original, updatedAt)).toBe(true);
    const snapshot = { v: 1, deviceId: 'mac-mini', sessionKey, text: concurrent, updatedAt, revision: 2, dirtyText: true };
    const setItem = Storage.prototype.setItem;
    const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key) {
      expect(key).toBe(`cindy.remoteComposerDraft.v1:${ownerPrefix}${sessionKey}`);
      setItem.call(this, key, JSON.stringify(snapshot));
      throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
    });

    try {
      await createBridge().hydrateOwner(ownerId, ownerPrefix);
    } finally {
      quota.mockRestore();
    }

    expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([{ localKey: sessionKey, snapshot }]);
    expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([{ sessionId: sessionKey, text: original, updatedAt }]);
  });

  it.each(['newer', 'older', 'other device', 'attachment removal'] as const)(
    'chooses the correct text when a retained legacy draft and a %s snapshot coexist',
    async (variant) => {
      const sessionKey = 'remote-sess-legacy-clean';
      const key = `${ownerPrefix}${sessionKey}`;
      const updatedAt = Date.now() - 100;
      const original = plainTextToComposerDocument('legacy text');
      const replacement = plainTextToComposerDocument('persisted remote text');
      expect(writePersistedComposerDraft(key, original, updatedAt)).toBe(true);
      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: variant === 'other device' ? 'another-device' : 'mac-mini',
        sessionKey,
        text: variant === 'attachment removal' ? null : replacement,
        updatedAt: updatedAt + (variant === 'older' ? -1 : 1),
        revision: 2,
        ...(variant === 'attachment removal' ? { pendingRemovedAttachmentIds: ['removed-attachment'] } : {}),
      })).toBe(true);
      const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
      });
      remoteInvoke.mockRejectedValue(new Error('[NOT_CONNECTED] offline'));
      try {
        const bridge = createBridge();
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        await bridge.syncRemoteDraft('mac-mini', sessionKey);

        const usesSnapshot = variant === 'newer';
        expect(activeText.get(sessionKey)).toEqual(usesSnapshot ? replacement : original);
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual(usesSnapshot ? [] : [
          { sessionId: sessionKey, text: original, updatedAt },
        ]);
        const textWrites = remoteInvoke.mock.calls.flatMap(([, channel, args]) => {
          const mutation = args[0] as ComposerDraftMutation;
          return channel === COMPOSER_DRAFT_MUTATE_CHANNEL && mutation.op === 'setText' ? [mutation.text] : [];
        });
        expect(textWrites).toEqual(usesSnapshot ? [] : ['legacy text']);
        expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]);
      } finally {
        quota.mockRestore();
      }
    },
  );

  it('keeps older unsynced remote drafts when confirmed empty snapshots reach retention limits', () => {
    const offlineKey = 'remote-sess-offline-retained';
    const offlineText = plainTextToComposerDocument('offline draft');
    const offlineUpdatedAt = Date.now() - 1000;
    expect(writePersistedRemoteComposerDraft(`${ownerPrefix}${offlineKey}`, {
      v: 1,
      deviceId: 'offline-device',
      sessionKey: offlineKey,
      text: offlineText,
      updatedAt: offlineUpdatedAt,
      revision: 0,
      dirtyText: true,
    })).toBe(true);

    for (let index = 0; index < 200; index += 1) {
      const sessionKey = `remote-sess-confirmed-empty-${index}`;
      expect(writePersistedRemoteComposerDraft(`${ownerPrefix}${sessionKey}`, {
        v: 1,
        deviceId: 'mac-mini',
        sessionKey,
        text: null,
        updatedAt: offlineUpdatedAt + 2000 + index,
        revision: 1,
      })).toBe(true);
    }

    expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([{
      localKey: offlineKey,
      snapshot: {
        v: 1,
        deviceId: 'offline-device',
        sessionKey: offlineKey,
        text: offlineText,
        updatedAt: offlineUpdatedAt,
        revision: 0,
        dirtyText: true,
      },
    }]);
  });

  it.each([false, true])('invalidates superseded text on an offline empty edit (concurrent edit: %s)', async (concurrentEdit) => {
    const sessionKey = 'remote-sess-legacy-empty';
    const key = `${ownerPrefix}${sessionKey}`;
    const storageKey = `cindy.remoteComposerDraft.v1:${key}`;
    const original = plainTextToComposerDocument('legacy text');
    const replacement = plainTextToComposerDocument('concurrent newer text');
    const updatedAt = Date.now() - 100;
    expect(writePersistedComposerDraft(key, original, updatedAt)).toBe(true);
    const preserved = { v: 1, deviceId: 'mac-mini', sessionKey, text: original, updatedAt, revision: 2, dirtyText: true };
    const setItem = Storage.prototype.setItem;
    let attempts = 0;
    const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, storageId) {
      expect(storageId).toBe(storageKey);
      attempts++;
      if (attempts === 1 || (attempts === 2 && concurrentEdit)) {
        setItem.call(this, storageKey, JSON.stringify(attempts === 1 ? preserved : {
          ...preserved, text: replacement, updatedAt: Date.now() + 1,
        }));
      }
      throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
    });
    remoteInvoke.mockRejectedValue(new Error('[NOT_CONNECTED] offline'));
    const bridge = createBridge();
    try {
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)[0]?.snapshot.text).toEqual(original);
      await bridge.pushText(sessionKey, plainTextToComposerDocument(''));
      expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);

      bridge.resetForTest();
      activeText.clear();
      await createBridge().hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey) ?? null).toEqual(concurrentEdit ? replacement : null);
    } finally {
      quota.mockRestore();
    }
  });

  it('preserves unsynced local text when removeAttachment broadcasts draft=null', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    const unsyncedDoc = plainTextToComposerDocument('typed before debounce');
    activeText.set(key, unsyncedDoc);
    pendingLocalTimerKeys.add(key);
    activeAttachments.set(key, [
      {
        id: 'att-last',
        name: 'last.png',
        path: '/tmp/last.png',
        ext: '.png',
        size: 128,
        category: 'image',
        mimeType: 'image/png',
        url: `cindy-media://blobs/${'9'.repeat(64)}.png`,
      },
    ]);

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'removeAttachment',
        draft: null,
        revision: 2,
        updatedAt: 2000,
        clearedAt: 2000,
      },
    });

    expect(composerDocumentToPlainText(activeText.get(key) ?? null)).toBe('typed before debounce');
    expect(activeAttachments.get(key)).toEqual([]);
  });

  it('ignores the text and attachments from a read overtaken by removal of the last image', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
    const imageOnlyDraft = {
      sessionKey,
      text: '',
      revision: 1,
      updatedAt: 1000,
      attachments: [{
        id: 'last-image',
        name: 'last.png',
        mimeType: 'image/png',
        size: 128,
        ext: '.png',
        category: 'image',
        mediaUrl: `cindy-media://blobs/${'9'.repeat(64)}.png`,
        addedAt: 1000,
      }],
    };
    const bridge = createBridge();
    let finishRead!: (result: unknown) => void;
    remoteInvoke.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    const read = bridge.syncRemoteDraft(deviceId, sessionKey);
    remotePushCb?.({
      deviceId,
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: { sessionKey, op: 'removeAttachment', draft: null, revision: 2, updatedAt: 2000, clearedAt: 2000 },
    });
    expect(appliedCalls).toHaveLength(1);

    finishRead({ sessionKey, draft: imageOnlyDraft, revision: 1 });
    await read;

    expect(appliedCalls).toHaveLength(1);
  });

  it('preserves unsynced local text when an empty setText push arrives with draft=null', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    let resolveEmpty!: (value: unknown) => void;
    const emptyPromise = new Promise((resolve) => {
      resolveEmpty = resolve;
    });
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string };
        if (mut.op === 'setText' && mut.text === '') return emptyPromise;
        return {
          applied: true,
          revision: 3,
          draft: {
            sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
            text: mut.text ?? '',
            attachments: [],
            revision: 3,
            updatedAt: 3000,
          },
        };
      }
      return { applied: true, draft: null, revision: 1 };
    });

    const emptyPush = bridge.pushText(key, null);
    await Promise.resolve();

    const newerDoc = plainTextToComposerDocument('typed right after clearing');
    activeText.set(key, newerDoc);
    void bridge.pushText(key, newerDoc);

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'setText',
        draft: null,
        revision: 2,
        updatedAt: 2000,
        clearedAt: 2000,
      },
    });

    expect(composerDocumentToPlainText(activeText.get(key) ?? null)).toBe(
      'typed right after clearing',
    );
    resolveEmpty({ applied: true, draft: null, revision: 2, clearedAt: 2000 });
    await emptyPush;
    await Promise.resolve();
    expect(composerDocumentToPlainText(activeText.get(key) ?? null)).toBe(
      'typed right after clearing',
    );
  });

  it('aborts stale pushText and syncAttachmentDiff when cleared while replaying a pending remote clear', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
    await bridge.pushClear(key, 'manual');

    let resolveFirstReplay!: (value: unknown) => void;
    const firstReplayPromise = new Promise((resolve) => {
      resolveFirstReplay = resolve;
    });
    let replayClearCalls = 0;
    const dispatchedOps: string[] = [];
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, draft: null, revision: 0 };
      }
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string };
        dispatchedOps.push(mut.op);
        if (mut.op === 'clear') {
          replayClearCalls += 1;
          if (replayClearCalls === 1) return firstReplayPromise;
          return { applied: true, draft: null, revision: 5, clearedAt: 5000 };
        }
        return {
          applied: true,
          revision: 6,
          draft: {
            sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
            text: 'stale',
            attachments: [],
            revision: 6,
            updatedAt: 6000,
          },
        };
      }
      return { applied: true, draft: null, revision: 5 };
    });

    const staleTextDoc = plainTextToComposerDocument('stale pre-clear text');
    activeText.set(key, staleTextDoc);
    const pendingTextPush = bridge.pushText(key, staleTextDoc);
    const pendingAttSync = bridge.syncAttachmentDiff(key, [
      {
        id: 'att-stale',
        name: 'stale.png',
        path: '/tmp/stale.png',
        ext: '.png',
        size: 64,
        category: 'image',
        mimeType: 'image/png',
        url: `cindy-media://blobs/${'8'.repeat(64)}.png`,
      },
    ]);
    await vi.waitFor(() => expect(replayClearCalls).toBe(1));

    activeText.set(key, null);
    await bridge.pushClear(key, 'sent');

    resolveFirstReplay({ applied: true, draft: null, revision: 4, clearedAt: 4000 });
    await pendingTextPush;
    await pendingAttSync;

    expect(dispatchedOps).not.toContain('setText');
    expect(dispatchedOps).not.toContain('addAttachment');
  });

  it('preserves pending local rich-document edits when incoming draft has identical plain text', async () => {
    const key = 'sess-rich-mention';
    const firstMentionDoc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'mention',
              attrs: { id: '/first/config.json', label: 'config.json' },
            },
          ],
        },
      ],
    };
    const secondMentionDoc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'mention',
              attrs: { id: '/second/config.json', label: 'config.json' },
            },
          ],
        },
      ],
    };
    expect(composerDocumentToPlainText(firstMentionDoc)).toBe(
      composerDocumentToPlainText(secondMentionDoc),
    );

    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    let resolveFirstPush!: (value: unknown) => void;
    const firstPushPromise = new Promise((resolve) => {
      resolveFirstPush = resolve;
    });
    localMutate.mockImplementationOnce(() => firstPushPromise);

    activeText.set(key, firstMentionDoc);
    const inFlightFirst = bridge.pushText(key, firstMentionDoc);
    await Promise.resolve();

    activeText.set(key, secondMentionDoc);
    pendingLocalTimerKeys.add(key);

    localPushCb?.({
      sessionKey: key,
      op: 'setText',
      draft: {
        sessionKey: key,
        text: composerDocumentToPlainText(firstMentionDoc),
        richDoc: firstMentionDoc,
        richDocText: composerDocumentToPlainText(firstMentionDoc),
        attachments: [],
        revision: 1,
        updatedAt: 1000,
      },
      revision: 1,
      updatedAt: 1000,
    });

    expect(activeText.get(key)).toEqual(secondMentionDoc);

    localMutate.mockResolvedValueOnce({
      applied: true,
      revision: 2,
      draft: {
        sessionKey: key,
        text: composerDocumentToPlainText(secondMentionDoc),
        richDoc: secondMentionDoc,
        richDocText: composerDocumentToPlainText(secondMentionDoc),
        attachments: [],
        revision: 2,
        updatedAt: 2000,
      },
    });
    resolveFirstPush({
      applied: true,
      revision: 1,
      draft: {
        sessionKey: key,
        text: composerDocumentToPlainText(firstMentionDoc),
        richDoc: firstMentionDoc,
        richDocText: composerDocumentToPlainText(firstMentionDoc),
        attachments: [],
        revision: 1,
        updatedAt: 1000,
      },
    });
    await inFlightFirst;

    pendingLocalTimerKeys.delete(key);
    await bridge.pushText(key, secondMentionDoc);
    expect(localMutate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: 'setText',
        sessionKey: key,
        richDoc: secondMentionDoc,
      }),
    );
    expect(activeText.get(key)).toEqual(secondMentionDoc);
  });

  it('skips redundant remote pushText when text is already synced or hydrated empty', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, draft: null, revision: 0 };
      }
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string; richDoc?: Record<string, unknown> | null };
        return {
          applied: true,
          revision: 1,
          draft: {
            sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
            text: mut.text ?? '',
            ...(mut.richDoc ? { richDoc: mut.richDoc, richDocText: mut.text ?? '' } : {}),
            attachments: [],
            revision: 1,
            updatedAt: 1000,
          },
        };
      }
      return { applied: true, draft: null, revision: 1 };
    });

    await bridge.syncRemoteDraft('mac-mini', COMPOSER_DRAFT_NEW_SESSION_KEY);
    remoteInvoke.mockClear();

    await bridge.pushText(key, null);
    expect(remoteInvoke).not.toHaveBeenCalled();

    const helloDoc = plainTextToComposerDocument('hello remote');
    activeText.set(key, helloDoc);
    await bridge.pushText(key, helloDoc);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    await bridge.pushText(key, helloDoc);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
    const editedDoc = plainTextToComposerDocument('edited offline');
    activeText.set(key, editedDoc);
    await bridge.pushText(key, editedDoc);
    expect(remoteInvoke).toHaveBeenCalledTimes(2);

    activeText.set(key, helloDoc);
    await bridge.pushText(key, helloDoc);
    expect(remoteInvoke).toHaveBeenCalledTimes(3);
  });

  it.each(['save', 'reopen'] as const)('keeps queued text when an attachment reply precedes a competing write (%s)', async (entryPoint) => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    const deviceId = 'mac-mini';
    const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
    const key = remoteNewMakerDraftKey(deviceId);
    const original = { sessionKey, text: 'original', attachments: [], revision: 1, updatedAt: 1000 };
    const firstText = plainTextToComposerDocument('first edit');
    const queuedText = plainTextToComposerDocument(original.text);
    remoteInvoke.mockResolvedValueOnce({ sessionKey, revision: 1, draft: original });
    await bridge.syncRemoteDraft(deviceId, sessionKey);
    activeText.set(key, firstText);
    if (entryPoint === 'reopen') {
      remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
      await bridge.pushText(key, firstText);
    }
    remoteInvoke.mockClear();
    let finishWrite!: (value: unknown) => void;
    remoteInvoke.mockReturnValueOnce(new Promise((resolve) => { finishWrite = resolve; }));
    const write = entryPoint === 'save' ? bridge.pushText(key, firstText) : bridge.syncRemoteDraft(deviceId, sessionKey);
    activeText.set(key, queuedText);
    await bridge.pushText(key, queuedText);

    const file = {
      id: 'image', name: 'image.png', category: 'image' as const, mimeType: 'image/png',
      size: 128, ext: '.png', path: '/tmp/image.png',
    };
    const attachment = { ...file, mediaUrl: `cindy-media://blobs/${'9'.repeat(64)}.png`, addedAt: 2000 };
    const attached = { ...original, revision: 2, attachments: [attachment] };
    remoteInvoke.mockResolvedValueOnce({ applied: true, revision: 2, draft: attached, attachment });
    await bridge.syncAttachmentDiff(key, [file]);
    await vi.waitFor(() => expect(taggedCalls).toHaveLength(1));
    const first = { ...attached, text: 'first edit', revision: 3 };
    const final = { ...attached, revision: 4 };
    remoteInvoke.mockImplementation(async (_deviceId, channel) => channel === COMPOSER_DRAFT_MUTATE_CHANNEL
      ? { applied: true, draft: final, revision: 4 }
      : { sessionKey, draft: final, revision: 4 });
    finishWrite({ applied: true, draft: first, revision: 3 });
    await write;

    expect(remoteInvoke.mock.calls.filter(([, channel, args]) =>
      channel === COMPOSER_DRAFT_MUTATE_CHANNEL && (args[0] as { op: string }).op === 'setText',
    )).toEqual([
      [deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ text: first.text, baseRevision: 1 })]],
      [deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ text: original.text, baseRevision: 3 })]],
    ]);
    expect(activeText.get(key)).toEqual(queuedText);
  });

  it.each([
    { entryPoint: 'save', applied: true, op: 'setText' },
    { entryPoint: 'save', applied: false, op: 'setText' },
    { entryPoint: 'reopen', applied: true, op: 'setText' },
    { entryPoint: 'reopen', applied: false, op: 'setText' },
    { entryPoint: 'save', applied: true, op: 'addAttachment' },
    { entryPoint: 'reopen', applied: false, op: 'removeAttachment' },
  ])(
    'preserves local edits when a newer $op snapshot precedes an older response ($entryPoint, applied: $applied)',
    async ({ entryPoint, applied, op }) => {
      const key = remoteNewMakerDraftKey('mac-mini');
      const bridge = createBridge();
      await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

      const localDoc = plainTextToComposerDocument('local edit');
      const remoteDraft = {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        text: 'edit from another device',
        attachments: [],
        revision: 2,
        updatedAt: 2000,
      };
      let acknowledgeFirst!: (value: unknown) => void;
      const firstResponse = new Promise((resolve) => { acknowledgeFirst = resolve; });
      if (entryPoint === 'reopen') {
        remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
        activeText.set(key, localDoc);
        await bridge.pushText(key, localDoc);
      }
      remoteInvoke.mockReturnValueOnce(firstResponse);
      remoteInvoke.mockResolvedValueOnce({
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        revision: 2,
        draft: remoteDraft,
      });
      activeText.set(key, localDoc);
      const firstWrite = entryPoint === 'save'
        ? bridge.pushText(key, localDoc)
        : bridge.syncRemoteDraft('mac-mini', COMPOSER_DRAFT_NEW_SESSION_KEY);

      remotePushCb?.({
        deviceId: 'mac-mini',
        channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
        payload: {
          op,
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          draft: remoteDraft,
          revision: 2,
          updatedAt: 2000,
        },
      });
      acknowledgeFirst({
        applied,
        draft: { ...remoteDraft, text: 'local edit', revision: 1, updatedAt: 1000 },
        revision: 1,
      });
      await firstWrite;
      expect(activeText.get(key)).toEqual(localDoc);

      remoteInvoke.mockReset();
      remoteInvoke.mockResolvedValue({ applied: true, draft: null, revision: 3 });
      await bridge.pushText(key, localDoc);
      expect(remoteInvoke).toHaveBeenCalledExactlyOnceWith(
        'mac-mini',
        COMPOSER_DRAFT_MUTATE_CHANNEL,
        [expect.objectContaining({ op: 'setText', text: 'local edit', baseRevision: 2 })],
      );
      await bridge.pushText(key, localDoc);
      expect(remoteInvoke).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { op: 'addAttachment', applied: true, matching: false },
    { op: 'addAttachment', applied: false, matching: false },
    { op: 'removeAttachment', applied: true, matching: false },
    { op: 'removeAttachment', applied: false, matching: false },
    { op: 'addAttachment', applied: true, matching: true },
    { op: 'removeAttachment', applied: true, matching: true },
  ])('reconciles a newer $op reply (applied: $applied, matching text: $matching)', async ({ op, applied, matching }) => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    const deviceId = 'mac-mini';
    const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
    const key = remoteNewMakerDraftKey(deviceId);
    const text = plainTextToComposerDocument('local edit');
    const file = {
      id: 'image', name: 'image.png', category: 'image' as const, mimeType: 'image/png',
      size: 128, ext: '.png', path: '/tmp/image.png',
    };
    const attachment = { ...file, mediaUrl: `cindy-media://blobs/${'9'.repeat(64)}.png`, addedAt: 2000 };
    const oldDraft = {
      sessionKey, text: 'old host text', attachments: op === 'removeAttachment' ? [attachment] : [],
      revision: 1, updatedAt: 1000,
    };
    remoteInvoke.mockResolvedValueOnce({ sessionKey, revision: 1, draft: oldDraft });
    await bridge.syncRemoteDraft(deviceId, sessionKey);

    activeText.set(key, text);
    let finishWrite!: (result: unknown) => void;
    remoteInvoke.mockReturnValueOnce(new Promise((resolve) => { finishWrite = resolve; }));
    const write = bridge.pushText(key, text);
    const attachmentDraft = {
      ...oldDraft,
      text: matching ? 'local edit' : 'new host text',
      attachments: op === 'addAttachment' ? [attachment] : [],
      revision: 4,
      updatedAt: 4000,
    };
    remoteInvoke.mockResolvedValueOnce({
      applied: true, revision: 4, attachment, draft: attachmentDraft,
    });
    await bridge.syncAttachmentDiff(key, op === 'addAttachment' ? [file] : []);
    if (op === 'addAttachment') {
      await vi.waitFor(() => expect(taggedCalls).toHaveLength(1));
    } else {
      await vi.waitFor(() =>
        expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())[0]?.snapshot.revision).toBe(4),
      );
    }

    finishWrite({
      applied, revision: 2,
      draft: { ...oldDraft, text: applied ? 'local edit' : oldDraft.text, revision: 2, updatedAt: 2000 },
    });
    await write;
    expect(activeText.get(key)).toEqual(text);
    const saved = readPersistedRemoteComposerDrafts(currentOwnerPrefix())[0]?.snapshot;
    expect(saved?.text).toEqual(text);

    remoteInvoke.mockReset();
    if (matching) {
      expect(saved?.dirtyText).toBeUndefined();
      const draft = { ...attachmentDraft, text: 'host edit after attachment', revision: 5, updatedAt: 5000 };
      remotePushCb?.({
        deviceId, channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
        payload: { op: 'setText', sessionKey, draft, revision: 5, updatedAt: 5000 },
      });
      expect(activeText.get(key)).toEqual(plainTextToComposerDocument(draft.text));
      remoteInvoke.mockResolvedValue({ sessionKey, draft, revision: 5 });
      await bridge.syncRemoteDraft(deviceId, sessionKey);
      expect(remoteInvoke).toHaveBeenCalledExactlyOnceWith(deviceId, COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]);
      return;
    }

    expect(saved?.dirtyText).toBe(true);
    remoteInvoke.mockResolvedValue({
      applied: true, revision: 5,
      draft: { ...oldDraft, text: 'local edit', revision: 5, updatedAt: 5000 },
    });
    await bridge.pushText(key, text);
    await bridge.pushText(key, text);
    expect(remoteInvoke).toHaveBeenCalledExactlyOnceWith(
      deviceId,
      COMPOSER_DRAFT_MUTATE_CHANNEL,
      [expect.objectContaining({ op: 'setText', text: 'local edit', baseRevision: 4 })],
    );
  });

  it.each([
    { entryPoint: 'save', op: 'addAttachment' },
    { entryPoint: 'save', op: 'removeAttachment' },
    { entryPoint: 'reopen', op: 'addAttachment' },
    { entryPoint: 'reopen', op: 'removeAttachment' },
  ])('settles text confirmed before a newer attachment snapshot ($entryPoint, $op)', async ({ entryPoint, op }) => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    const deviceId = 'mac-mini';
    const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
    const key = remoteNewMakerDraftKey(deviceId);
    const localDoc = plainTextToComposerDocument('local edit');
    const savedDraft = { sessionKey, text: 'local edit', attachments: [], revision: 1, updatedAt: 1000 };
    const addedFile = {
      id: 'attachment-1', name: 'note.txt', size: 6, ext: '.txt', category: 'text', mimeType: 'text/plain',
      stagedPath: '/tmp/note.txt', addedAt: 2000,
    };
    const attachmentSnapshot = {
      ...savedDraft,
      attachments: op === 'addAttachment' ? [addedFile] : [],
      revision: 2,
      updatedAt: 2000,
    };
    const sendPush = (kind: string, draft: typeof attachmentSnapshot) => {
      remotePushCb?.({
        deviceId,
        channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
        payload: { op: kind, sessionKey, draft, revision: draft.revision, updatedAt: draft.updatedAt },
      });
    };

    activeText.set(key, localDoc);
    if (entryPoint === 'reopen') {
      remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
      await bridge.pushText(key, localDoc);
    }
    let acknowledge!: (value: unknown) => void;
    remoteInvoke.mockReturnValueOnce(new Promise((resolve) => { acknowledge = resolve; }));
    remoteInvoke.mockResolvedValueOnce({ sessionKey, draft: attachmentSnapshot, revision: 2 });
    const write = entryPoint === 'save'
      ? bridge.pushText(key, localDoc)
      : bridge.syncRemoteDraft(deviceId, sessionKey);

    sendPush(op, attachmentSnapshot);
    acknowledge({ applied: true, draft: savedDraft, revision: 1 });
    await write;

    const hostEdit = { ...savedDraft, text: 'new host text', revision: 3, updatedAt: 3000 };
    sendPush('setText', hostEdit);
    expect(activeText.get(key)).toEqual(plainTextToComposerDocument('new host text'));

    remoteInvoke.mockReset();
    remoteInvoke.mockResolvedValue({ sessionKey, draft: hostEdit, revision: 3 });
    await bridge.syncRemoteDraft(deviceId, sessionKey);
    expect(remoteInvoke).toHaveBeenCalledExactlyOnceWith(deviceId, COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]);
  });

  it.each(['direct', 'after a lost reply'] as const)(
    'sends retyped text after the host confirms an already empty draft (%s)',
    async (path) => {
      const deviceId = 'mac-mini';
      const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
      const key = remoteNewMakerDraftKey(deviceId);
      const doc = plainTextToComposerDocument('same text');
      const bridge = createBridge();
      await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

      activeText.set(key, doc);
      remoteInvoke.mockResolvedValueOnce({ applied: true, draft: null, revision: 1 });
      await bridge.pushText(key, doc);

      activeText.set(key, null);
      if (path === 'after a lost reply') {
        remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] clear response lost'));
        await bridge.pushClear(key);
      }
      remoteInvoke.mockResolvedValueOnce({ applied: false, draft: null, revision: 2, clearedAt: 2000 });
      if (path === 'direct') {
        await bridge.pushClear(key);
      } else {
        remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] reconnect read interrupted'));
        await bridge.syncRemoteDraft(deviceId, sessionKey);
      }

      remoteInvoke.mockReset();
      remoteInvoke.mockResolvedValue({ applied: true, draft: null, revision: 3 });
      activeText.set(key, doc);
      await bridge.pushText(key, doc);
      expect(remoteInvoke).toHaveBeenCalledExactlyOnceWith(
        deviceId,
        COMPOSER_DRAFT_MUTATE_CHANNEL,
        [expect.objectContaining({ op: 'setText', text: 'same text', baseRevision: 2 })],
      );
      await bridge.pushText(key, doc);
      expect(remoteInvoke).toHaveBeenCalledTimes(1);
    },
  );

  it('retries an offline edit against the clear revision returned by a rejected write', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    const deviceId = 'mac-mini';
    const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
    const key = remoteNewMakerDraftKey(deviceId);
    const oldDraft = { sessionKey, text: 'old text', attachments: [], revision: 1, updatedAt: 1000 };
    remoteInvoke.mockResolvedValueOnce({ sessionKey, draft: oldDraft, revision: 1 });
    await bridge.syncRemoteDraft(deviceId, sessionKey);

    const localEdit = plainTextToComposerDocument('offline edit');
    activeText.set(key, localEdit);
    remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
    await bridge.pushText(key, localEdit);

    const savedDraft = { ...oldDraft, text: 'offline edit', revision: 3, updatedAt: 3000 };
    const baseRevisions: Array<number | undefined> = [];
    let hostDraft: typeof savedDraft | null = null;
    remoteInvoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey, draft: hostDraft, revision: hostDraft?.revision ?? 2 };
      }
      const { baseRevision } = args[0] as { baseRevision?: number };
      baseRevisions.push(baseRevision);
      if (baseRevision !== 2) return { applied: false, draft: null, revision: 2, clearedAt: 2000 };
      hostDraft = savedDraft;
      return { applied: true, draft: savedDraft, revision: 3 };
    });

    bridge.markRemoteDeviceReconnected(deviceId);
    await vi.waitFor(() => expect(remoteInvoke).toHaveBeenLastCalledWith(deviceId, COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]));
    expect(baseRevisions).toEqual([1, 2]);
    expect(hostDraft).toEqual(savedDraft);
    expect(activeText.get(key)).toEqual(localEdit);
  });

  it('clears dirty remote state when empty pushText receives applied=false with draft=null', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    remoteInvoke.mockResolvedValue({ applied: false, draft: null, revision: 0 });
    await bridge.pushText(key, null);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    await bridge.pushText(key, null);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
  });

  it('replays a reconnect backlog to a legacy peer serially and stops after its first CHANNEL_NOT_ALLOWED', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    remoteInvoke.mockRejectedValue(new Error('[NOT_CONNECTED] offline'));
    for (let index = 0; index < 10; index += 1) {
      await bridge.pushText(`remote-sess-${index}`, plainTextToComposerDocument(`offline ${index}`));
    }

    remoteInvoke.mockReset();
    remoteInvoke.mockRejectedValue(
      new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] blocked non-allowlisted channel'),
    );
    await bridge.markRemoteDeviceReconnected('mac-mini');
    await bridge.markRemoteDeviceReconnected('mac-mini');

    expect(remoteInvoke).toHaveBeenCalledTimes(2);
    const persisted = readPersistedRemoteComposerDrafts(currentOwnerPrefix());
    expect(persisted.map(({ snapshot }) => composerDocumentToPlainText(snapshot.text)).sort()).toEqual(
      Array.from({ length: 10 }, (_, index) => `offline ${index}`).sort(),
    );
    expect(persisted.every(({ snapshot }) => snapshot.dirtyText === true)).toBe(true);
  });

  it('keeps at most one draft call in flight while replaying a reconnect backlog to a supported peer', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    remoteInvoke.mockRejectedValue(new Error('[NOT_CONNECTED] offline'));
    for (let index = 0; index < 10; index += 1) {
      await bridge.pushText(`remote-sess-${index}`, plainTextToComposerDocument(`offline ${index}`));
    }

    let inFlight = 0;
    let maxInFlight = 0;
    const flushedTexts: string[] = [];
    remoteInvoke.mockReset();
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mutation = args[0] as Extract<ComposerDraftMutation, { sessionKey: string }>;
        const text = mutation.op === 'setText' ? mutation.text : '';
        flushedTexts.push(text);
        return {
          applied: true,
          revision: 2,
          draft: { sessionKey: mutation.sessionKey, text, attachments: [], revision: 2, updatedAt: 2000 },
        };
      }
      return { sessionKey: (args as string[])[0], revision: 2, draft: null };
    });

    await bridge.markRemoteDeviceReconnected('mac-mini');

    expect(maxInFlight).toBe(1);
    expect(flushedTexts.sort()).toEqual(
      Array.from({ length: 10 }, (_, index) => `offline ${index}`).sort(),
    );
    expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix()).some(({ snapshot }) => snapshot.dirtyText)).toBe(false);
  });

  it('lets a legacy peer verdict expire so an upgraded peer resumes syncing without a reconnect signal', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-09T09:07:00Z') });
    try {
      const key = remoteNewMakerDraftKey('old-mac');
      const bridge = createBridge();
      await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

      remoteInvoke.mockRejectedValue(new Error('[CHANNEL_NOT_ALLOWED] old host'));
      await bridge.syncRemoteDraft('old-mac', COMPOSER_DRAFT_NEW_SESSION_KEY);
      await bridge.pushText(key, plainTextToComposerDocument('kept locally'));
      vi.setSystemTime(Date.now() + COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS - 1);
      await bridge.pushText(key, plainTextToComposerDocument('still kept locally'));
      expect(remoteInvoke).toHaveBeenCalledTimes(1);

      vi.setSystemTime(Date.now() + 1);
      remoteInvoke.mockReset();
      remoteInvoke.mockResolvedValue({
        applied: true,
        revision: 3,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'after upgrade',
          attachments: [],
          revision: 3,
          updatedAt: Date.now(),
        },
      });
      await bridge.pushText(key, plainTextToComposerDocument('after upgrade'));

      expect(remoteInvoke).toHaveBeenCalledWith('old-mac', COMPOSER_DRAFT_MUTATE_CHANNEL, [
        expect.objectContaining({ op: 'setText', text: 'after upgrade' }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a CHANNEL_NOT_ALLOWED answer that arrives after the peer link was reopened', async () => {
    const key = remoteNewMakerDraftKey('old-mac');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    let rejectGet!: (error: Error) => void;
    remoteInvoke.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectGet = reject;
        }),
    );
    const staleSync = bridge.syncRemoteDraft('old-mac', COMPOSER_DRAFT_NEW_SESSION_KEY);
    await bridge.markRemoteDeviceReconnected('old-mac');
    rejectGet(new Error('[CHANNEL_NOT_ALLOWED] answered over the previous link'));
    await staleSync;

    remoteInvoke.mockResolvedValueOnce({
      applied: true,
      revision: 2,
      draft: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        text: 'typed after reopen',
        attachments: [],
        revision: 2,
        updatedAt: 2000,
      },
    });
    await bridge.pushText(key, plainTextToComposerDocument('typed after reopen'));

    expect(remoteInvoke).toHaveBeenCalledTimes(2);
    expect(remoteInvoke).toHaveBeenLastCalledWith('old-mac', COMPOSER_DRAFT_MUTATE_CHANNEL, [
      expect.objectContaining({ op: 'setText', text: 'typed after reopen' }),
    ]);
  });

  it('ignores a stale capability result after peer presence was evicted and recreated', async () => {
    const deviceId = 'old-mac';
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    bridge.observeRemoteDevicePresence({ deviceId, online: true });

    let rejectGet!: (error: Error) => void;
    remoteInvoke.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectGet = reject; }),
    );
    const staleSync = bridge.syncRemoteDraft(deviceId, COMPOSER_DRAFT_NEW_SESSION_KEY);
    for (let index = 0; index < 256; index += 1) {
      bridge.observeRemoteDevicePresence({ deviceId: `historical-${index}`, online: false });
    }
    bridge.observeRemoteDevicePresence({ deviceId, online: true });
    rejectGet(new Error('[CHANNEL_NOT_ALLOWED] answered after eviction'));
    await staleSync;

    remoteInvoke.mockResolvedValueOnce({ applied: true, revision: 2, draft: null });
    await bridge.pushText(remoteNewMakerDraftKey(deviceId), plainTextToComposerDocument('keep syncing'));

    expect(remoteInvoke).toHaveBeenCalledTimes(2);
    expect(remoteInvoke).toHaveBeenLastCalledWith(deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [
      expect.objectContaining({ op: 'setText', text: 'keep syncing' }),
    ]);
  });

  it('syncs unburned image annotation changes without duplicating identical metadata and strips strokes after burn-in', async () => {
    const initialBlob = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const burnedBlob = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    const sessionKey = 'session-clipboard-image';
    const strokes = [{ points: [{ x: 0.1, y: 0.1 }, { x: 0.4, y: 0.4 }] }];
    const clipboardImage: AttachedFile = {
      id: 'clip-1',
      name: 'paste.png',
      path: 'clipboard://paste-1.png',
      ext: '.png',
      size: 128,
      category: 'image',
      mimeType: 'image/png',
      url: initialBlob,
    };
    localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
      if (mutation.op !== 'addAttachment') return { applied: true, draft: null, revision: 1 };
      const revision = localMutate.mock.calls.length;
      const persistedAtt: ComposerDraftAttachment = {
        id: mutation.attachment.id,
        name: mutation.attachment.name,
        mimeType: mutation.attachment.mimeType,
        size: mutation.attachment.size,
        ext: mutation.attachment.ext,
        category: mutation.attachment.category,
        mediaUrl: mutation.attachment.mediaUrl,
        ...(mutation.attachment.annotationStrokes ? { annotationStrokes: mutation.attachment.annotationStrokes } : {}),
        ...(mutation.attachment.annotationImageSize ? { annotationImageSize: mutation.attachment.annotationImageSize } : {}),
        addedAt: 1000 + revision,
      };
      return {
        applied: true,
        revision,
        attachment: persistedAtt,
        draft: {
          sessionKey,
          text: '',
          attachments: [persistedAtt],
          revision,
          updatedAt: 1000 + revision,
        },
      };
    });

    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    await bridge.syncAttachmentDiff(sessionKey, [clipboardImage]);
    expect(localMutate).toHaveBeenCalledTimes(1);

    const syncedEvent: ComposerDraftChangedEvent = {
      sessionKey,
      op: 'addAttachment',
      revision: 1,
      updatedAt: 1001,
      draft: {
        sessionKey,
        text: '',
        attachments: [
          {
            id: clipboardImage.id,
            name: clipboardImage.name,
            mimeType: clipboardImage.mimeType,
            size: clipboardImage.size,
            ext: clipboardImage.ext,
            category: 'image',
            mediaUrl: initialBlob,
            addedAt: 1001,
          },
        ],
        revision: 1,
        updatedAt: 1001,
      },
    };
    localPushCb?.(syncedEvent, { dataOwnerId: ownerId, ownerGeneration: 1 });

    await bridge.syncAttachmentDiff(sessionKey, [clipboardImage]);
    expect(localMutate).toHaveBeenCalledTimes(1);

    await bridge.syncAttachmentDiff(sessionKey, [
      {
        ...clipboardImage,
        annotationStrokes: strokes,
      },
    ]);
    expect(localMutate).toHaveBeenCalledTimes(2);
    expect(localMutate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: 'addAttachment',
        sessionKey,
        attachment: expect.objectContaining({
          id: clipboardImage.id,
          mediaUrl: initialBlob,
          annotationStrokes: strokes,
        }),
      }),
    );

    await bridge.syncAttachmentDiff(sessionKey, [
      {
        ...clipboardImage,
        annotationStrokes: strokes,
      },
    ]);
    expect(localMutate).toHaveBeenCalledTimes(2);

    await bridge.syncAttachmentDiff(sessionKey, [
      {
        ...clipboardImage,
        url: burnedBlob,
        annotated: true,
        annotationStrokes: strokes,
      },
    ]);
    expect(localMutate).toHaveBeenCalledTimes(3);
    const burnedMutation = localMutate.mock.calls[2]![0] as Extract<ComposerDraftMutation, { op: 'addAttachment' }>;
    expect(burnedMutation.attachment.id).toBe(clipboardImage.id);
    expect(burnedMutation.attachment.mediaUrl).toBe(burnedBlob);
    expect(burnedMutation.attachment.annotationStrokes).toBeUndefined();
  });

  it('includes cindy-media stagedPath and annotations in remote attachment signatures so updated paths and annotations sync', async () => {
    const firstPath = `cindy-media://blobs/${'1'.repeat(64)}.png`;
    const secondPath = `cindy-media://blobs/${'2'.repeat(64)}.png`;
    const remoteKey = remoteNewMakerDraftKey('mac-mini');
    const strokes = [{ points: [{ x: 0.2, y: 0.2 }, { x: 0.5, y: 0.5 }] }];
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel !== COMPOSER_DRAFT_MUTATE_CHANNEL) return null;
      const mutation = args[0] as ComposerDraftMutation;
      if (mutation.op !== 'addAttachment') return { applied: true, draft: null, revision: 1 };
      const revision = remoteInvoke.mock.calls.length;
      return {
        applied: true,
        revision,
        attachment: {
          id: mutation.attachment.id,
          name: mutation.attachment.name,
          mimeType: mutation.attachment.mimeType,
          size: mutation.attachment.size,
          ext: mutation.attachment.ext,
          category: mutation.attachment.category,
          mediaUrl: `cindy-media://blobs/${String(revision).repeat(64)}.png`,
          ...(mutation.attachment.annotationStrokes ? { annotationStrokes: mutation.attachment.annotationStrokes } : {}),
          addedAt: 1000 + revision,
        },
        draft: null,
      };
    });

    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    const baseAttachment: AttachedFile = {
      id: 'remote-blob-1',
      name: 'shot.png',
      path: firstPath,
      ext: '.png',
      size: 128,
      category: 'image',
      mimeType: 'image/png',
    };

    await bridge.syncAttachmentDiff(remoteKey, [baseAttachment]);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    await bridge.syncAttachmentDiff(remoteKey, [baseAttachment]);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    await bridge.syncAttachmentDiff(remoteKey, [
      {
        ...baseAttachment,
        annotationStrokes: strokes,
      },
    ]);
    expect(remoteInvoke).toHaveBeenCalledTimes(2);
    expect(remoteInvoke).toHaveBeenLastCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
      expect.objectContaining({
        op: 'addAttachment',
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        attachment: expect.objectContaining({
          id: baseAttachment.id,
          stagedPath: firstPath,
          annotationStrokes: strokes,
        }),
      }),
    ]);

    await bridge.syncAttachmentDiff(remoteKey, [
      {
        ...baseAttachment,
        path: secondPath,
      },
    ]);
    expect(remoteInvoke).toHaveBeenCalledTimes(3);
    expect(remoteInvoke).toHaveBeenLastCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
      expect.objectContaining({
        op: 'addAttachment',
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        attachment: expect.objectContaining({ id: baseAttachment.id, stagedPath: secondPath }),
      }),
    ]);
  });

  it.each(['newer-host-text-push', 'newer-host-attachment-push'] as const)(
    'does not reconcile stale attachment-only list snapshot after higher-revision Host push: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      const sessionKey = `stale-reconcile-higher-rev-${mode}`;
      const key = ownerPrefix + sessionKey;
      const futureAt = Date.now() + 60_000;
      const legacyDoc = plainTextToComposerDocument('future legacy recovery');
      expect(writePersistedComposerDraft(key, legacyDoc, futureAt)).toBe(true);

      const attachment: ComposerDraftAttachment = {
        id: 'att-1',
        name: 'note.png',
        mimeType: 'image/png',
        size: 64,
        ext: '.png',
        category: 'image',
        mediaUrl: 'cindy-media://blobs/att-1.png',
        addedAt: Date.now() - 20_000,
      };
      const listedDraft: ComposerDraftRecord = {
        sessionKey,
        text: '',
        attachments: [attachment],
        revision: 2,
        updatedAt: Date.now() - 20_000,
      };
      const rev3AttachmentOnlyDraft: ComposerDraftRecord = {
        sessionKey,
        text: '',
        attachments: [
          attachment,
          {
            ...attachment,
            id: 'att-2',
            name: 'second.png',
            mediaUrl: 'cindy-media://blobs/att-2.png',
            addedAt: Date.now() - 10_000,
          },
        ],
        revision: 3,
        updatedAt: Date.now() - 10_000,
      };
      let resolveList!: (value: { revision: number; drafts: ComposerDraftRecord[]; clearedBySessionKey: Record<string, number> }) => void;
      localList.mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveList = resolve;
        }),
      );
      if (mode === 'newer-host-attachment-push') {
        localList.mockResolvedValueOnce({ revision: 3, drafts: [rev3AttachmentOnlyDraft], clearedBySessionKey: {} });
      }
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'importLegacy') return { applied: false, draft: null, revision: 2 };
        if (mutation.op === 'setText') {
          return {
            applied: true,
            revision: 4,
            draft: {
              ...rev3AttachmentOnlyDraft,
              text: mutation.text,
              richDoc: mutation.richDoc,
              richDocText: mutation.text,
              revision: 4,
              updatedAt: mutation.updatedAt ?? Date.now(),
            },
          };
        }
        return { applied: true, draft: null, revision: 4 };
      });

      const bridge = createBridge({ isKnownLocalSession: (sid) => sid === sessionKey });
      const hydration = bridge.hydrateOwner(ownerId, ownerPrefix);
      await vi.waitFor(() => {
        expect(localList).toHaveBeenCalledTimes(1);
      });

      const newerUpdatedAt = Date.now() - 10_000;
      if (mode === 'newer-host-text-push') {
        const newerDoc = plainTextToComposerDocument('newer host push');
        localPushCb?.(
          {
            sessionKey,
            op: 'setText',
            revision: 3,
            updatedAt: newerUpdatedAt,
            draft: {
              sessionKey,
              text: 'newer host push',
              richDoc: newerDoc,
              richDocText: 'newer host push',
              attachments: [attachment],
              revision: 3,
              updatedAt: newerUpdatedAt,
            },
          },
          { dataOwnerId: ownerId, ownerGeneration: 1 },
        );
      } else {
        localPushCb?.(
          {
            sessionKey,
            op: 'addAttachment',
            revision: 3,
            updatedAt: newerUpdatedAt,
            draft: rev3AttachmentOnlyDraft,
          },
          { dataOwnerId: ownerId, ownerGeneration: 1 },
        );
      }

      resolveList({ revision: 2, drafts: [listedDraft], clearedBySessionKey: {} });
      await hydration;

      const setTextCalls = localMutate.mock.calls.filter(([mutation]) => mutation.op === 'setText');
      if (mode === 'newer-host-text-push') {
        expect(setTextCalls).toHaveLength(0);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('newer host push');
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
      } else {
        expect(localList).toHaveBeenCalledTimes(2);
        expect(setTextCalls).toEqual([
          [expect.objectContaining({ op: 'setText', sessionKey, baseRevision: 0, text: 'future legacy recovery' })],
        ]);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('future legacy recovery');
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
      }
    },
  );

  it.each([
    'same-session-in-place-quota',
    'same-session-full-quota',
    'reload-in-place-quota',
    'newer-snapshot-guard-at-quota',
  ] as const)(
    'retains pending remote snapshot edits when replay persistence fails under quota: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `pending-snapshot-edit-quota-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now();
      const oldDoc = plainTextToComposerDocument('old dirty remote snapshot');
      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: 'mac-mini',
        sessionKey,
        text: oldDoc,
        dirtyText: true,
        revision: 2,
        updatedAt: savedAt,
      })).toBe(true);

      localList.mockResolvedValue({ revision: 1, drafts: [], clearedBySessionKey: {} });
      let resolvedRemoteDevice: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: (sid) => sid === sessionKey,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
      });

      await bridge.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey) ?? null).toBeNull();

      const replacement = mode === 'newer-snapshot-guard-at-quota'
        ? {
            v: 1 as const,
            deviceId: 'mac-mini',
            sessionKey,
            text: plainTextToComposerDocument('other window newer snapshot'),
            dirtyText: true,
            revision: 2,
            updatedAt: savedAt + 1000,
          }
        : undefined;
      if (replacement) expect(writePersistedRemoteComposerDraft(key, replacement)).toBe(true);

      const editedDoc = plainTextToComposerDocument('fresh edit while quota full');
      activeText.set(sessionKey, editedDoc);
      const setItem = Storage.prototype.setItem;
      const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name, value) {
        if (mode === 'same-session-full-quota' || this.getItem(name) === null) {
          throw new DOMException('Storage full', 'QuotaExceededError');
        }
        setItem.call(this, name, value);
      });
      try {
        bridge.stageLocalTextEdit(sessionKey, editedDoc);
      } finally {
        quota.mockRestore();
      }

      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      if (replacement) {
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([
          { localKey: sessionKey, snapshot: replacement },
        ]);
        return;
      }

      localMutate.mockResolvedValueOnce({
        applied: true,
        revision: 2,
        draft: {
          sessionKey,
          text: 'fresh edit while quota full',
          richDoc: editedDoc,
          richDocText: 'fresh edit while quota full',
          attachments: [],
          revision: 2,
          updatedAt: Date.now(),
        },
      });
      await bridge.pushText(sessionKey, editedDoc);

      const activeBridge = mode === 'reload-in-place-quota'
        ? (() => {
            bridge.resetOwnerState();
            activeText.delete(sessionKey);
            return createBridge({
              isKnownLocalSession: (sid) => sid === sessionKey,
              resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
            });
          })()
        : bridge;

      resolvedRemoteDevice = 'mac-mini';
      if (mode === 'reload-in-place-quota') {
        await activeBridge.hydrateOwner(ownerId, ownerPrefix);
      } else {
        activeBridge.resumeLegacyDrafts();
        await Promise.resolve();
        await Promise.resolve();
      }

      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('fresh edit while quota full');

      const mutations: ComposerDraftMutation[] = [];
      let currentRemote: ComposerDraftRecord = {
        sessionKey,
        text: 'remote host old text',
        richDoc: plainTextToComposerDocument('remote host old text'),
        richDocText: 'remote host old text',
        attachments: [],
        revision: 2,
        updatedAt: savedAt - 5000,
      };
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
          const mutation = args[0] as ComposerDraftMutation;
          mutations.push(mutation);
          if (mutation.op === 'setText') {
            currentRemote = {
              ...currentRemote,
              text: mutation.text,
              richDoc: mutation.richDoc,
              richDocText: mutation.text,
              revision: 3,
              updatedAt: mutation.updatedAt ?? Date.now(),
            };
            return { applied: true, revision: 3, draft: currentRemote };
          }
        }
        return { sessionKey, revision: currentRemote.revision, draft: currentRemote };
      });

      await activeBridge.syncRemoteDraft('mac-mini', sessionKey);

      expect(mutations).toEqual([
        expect.objectContaining({
          op: 'setText',
          sessionKey,
          text: 'fresh edit while quota full',
        }),
      ]);
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('fresh edit while quota full');
    },
  );

  it.each(['in-place', 'full', 'newer'])('guards skipped snapshots when staging empty text fails: %s', async mode => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'empty-legacy-quota';
    const key = ownerPrefix + sessionKey;
    const now = Date.now();
    expect(writePersistedComposerDraft(key, plainTextToComposerDocument('legacy'), now - 1000)).toBe(true);
    const snapshot = {
      v: 1 as const, deviceId: 'mac-mini', sessionKey, revision: 2, dirtyText: true,
      text: plainTextToComposerDocument('offline text'), updatedAt: now - 2000,
    };
    expect(writePersistedRemoteComposerDraft(key, snapshot)).toBe(true);
    localList.mockResolvedValue({ revision: 1, drafts: [], clearedBySessionKey: {} });
    const bridge = createBridge({ isKnownLocalSession: () => false });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const newerSnapshot = mode === 'newer'
      ? { ...snapshot, text: plainTextToComposerDocument('other window newer text'), updatedAt: now + 60_000 }
      : undefined;
    if (newerSnapshot) expect(writePersistedRemoteComposerDraft(key, newerSnapshot)).toBe(true);
    const empty = { type: 'doc', content: Array.from({ length: 12 }, () => ({ type: 'paragraph' })) };
    activeText.set(sessionKey, empty);
    const setItem = Storage.prototype.setItem;
    const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name, value) {
      if (mode === 'full' || value.length > (this.getItem(name)?.length ?? 0)) {
        throw new DOMException('Storage full', 'QuotaExceededError');
      }
      setItem.call(this, name, value);
    });
    try {
      bridge.stageLocalTextEdit(sessionKey, empty);
      localMutate.mockResolvedValueOnce({ applied: true, revision: 2, draft: null });
      await bridge.pushText(sessionKey, empty);
    } finally {
      quota.mockRestore();
    }
    expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
    expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
    const stored = readPersistedRemoteComposerDrafts(ownerPrefix);
    if (mode === 'full') expect(stored).toEqual([]);
    else if (mode === 'newer') expect(stored).toEqual([{ localKey: sessionKey, snapshot: newerSnapshot }]);
    else expect(stored).toMatchObject([{ snapshot: { text: null, dirtyText: true, revision: 2 } }]);
  });

  it('preserves a later window edit below the in-flight legacy import watermark', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'legacy-import-replacement';
    const key = ownerPrefix + sessionKey;
    const now = Date.now();
    const future = now + 60_000;
    const original = plainTextToComposerDocument('original');
    const edited = plainTextToComposerDocument('pending edit');
    const replacement = plainTextToComposerDocument('later window edit');
    expect(writePersistedComposerDraft(key, original, future, true, { gestureAt: now - 1000 })).toBe(true);

    let knownLocal = false;
    const bridge = createBridge({ isKnownLocalSession: () => knownLocal, resolveRemoteSessionDeviceId: () => null });
    localList.mockResolvedValue({ revision: 1, drafts: [], clearedBySessionKey: {} });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    });
    try {
      bridge.stageLocalTextEdit(sessionKey, original);
      bridge.stageLocalTextEdit(sessionKey, edited);
    } finally {
      quota.mockRestore();
    }
    activeText.set(sessionKey, edited);
    localMutate.mockImplementationOnce(async () => {
      writePersistedComposerDraft(key, replacement, future + 1, true, { gestureAt: Date.now() + 100 });
      return { applied: true, draft: null, revision: 2 };
    });
    knownLocal = true;
    bridge.resumeLegacyDrafts();
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    expect(localMutate).toHaveBeenCalledWith(
      expect.objectContaining({ op: 'importLegacy', entries: [expect.objectContaining({ sessionKey, text: 'pending edit' })] }),
      expect.anything(),
    );
    expect(readPersistedComposerDrafts(ownerPrefix)).toMatchObject([{ sessionId: sessionKey, text: replacement }]);
  });

  it.each(['legacy-only-remote', 'replay-only-remote', 'legacy-only-local'] as const)(
    'retains pending legacy or replay edits when browser storage writes fail under quota: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `pending-ownership-quota-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now() - 5000;
      const oldDoc = plainTextToComposerDocument('stale persisted draft');
      if (mode === 'replay-only-remote') {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1,
          text: oldDoc,
          updatedAt: savedAt,
          missingHostHandler: true,
        })).toBe(true);
      } else {
        expect(writePersistedComposerDraft(key, oldDoc, savedAt)).toBe(true);
      }

      localList.mockResolvedValue({ revision: 1, drafts: [], clearedBySessionKey: {} });
      let resolvedRemoteDevice: string | null = null;
      let knownLocal = false;
      const bridge = createBridge({
        isKnownLocalSession: (sid) => (sid === sessionKey ? knownLocal : false),
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
      });

      await bridge.hydrateOwner(ownerId, ownerPrefix);

      const editedDoc = plainTextToComposerDocument('fresh edit while quota full');
      activeText.set(sessionKey, editedDoc);
      const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('Storage full', 'QuotaExceededError');
      });
      try {
        bridge.stageLocalTextEdit(sessionKey, editedDoc);
      } finally {
        quota.mockRestore();
      }

      if (mode === 'replay-only-remote') {
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([
          { sessionId: sessionKey, text: oldDoc, updatedAt: savedAt },
        ]);
      } else {
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([
          { sessionId: sessionKey, text: oldDoc, updatedAt: savedAt },
        ]);
      }

      localMutate.mockResolvedValueOnce({
        applied: true,
        revision: 2,
        draft: {
          sessionKey,
          text: 'fresh edit while quota full',
          richDoc: editedDoc,
          richDocText: 'fresh edit while quota full',
          attachments: [],
          revision: 2,
          updatedAt: Date.now(),
        },
      });
      await bridge.pushText(sessionKey, editedDoc);

      if (mode === 'legacy-only-local') {
        const importedEntries: Array<{ sessionKey: string; text: string }> = [];
        localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
          if (mutation.op === 'importLegacy') {
            for (const entry of mutation.entries) {
              importedEntries.push({ sessionKey: entry.sessionKey, text: entry.text });
            }
            return { applied: true, draft: null, revision: 2 };
          }
          return { applied: true, draft: null, revision: 2 };
        });
        knownLocal = true;
        bridge.resumeLegacyDrafts();
        await vi.waitFor(() => {
          expect(importedEntries).toEqual([{ sessionKey, text: 'fresh edit while quota full' }]);
        });
        await vi.waitFor(() => {
          expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
        });
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('fresh edit while quota full');
        return;
      }

      resolvedRemoteDevice = 'mac-mini';
      bridge.resumeLegacyDrafts();
      await Promise.resolve();
      await Promise.resolve();

      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('fresh edit while quota full');

      const mutations: ComposerDraftMutation[] = [];
      let currentRemote: ComposerDraftRecord = {
        sessionKey,
        text: 'remote host old text',
        richDoc: plainTextToComposerDocument('remote host old text'),
        richDocText: 'remote host old text',
        attachments: [],
        revision: 2,
        updatedAt: savedAt - 5000,
      };
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
          const mutation = args[0] as ComposerDraftMutation;
          mutations.push(mutation);
          if (mutation.op === 'setText') {
            currentRemote = {
              ...currentRemote,
              text: mutation.text,
              richDoc: mutation.richDoc,
              richDocText: mutation.text,
              revision: 3,
              updatedAt: mutation.updatedAt ?? Date.now(),
            };
            return { applied: true, revision: 3, draft: currentRemote };
          }
        }
        return { sessionKey, revision: currentRemote.revision, draft: currentRemote };
      });

      await bridge.syncRemoteDraft('mac-mini', sessionKey);

      expect(mutations).toEqual([
        expect.objectContaining({
          op: 'setText',
          sessionKey,
          text: 'fresh edit while quota full',
        }),
      ]);
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('fresh edit while quota full');
    },
  );

  it.each(['overlapping-attachment-only-hydrate', 'overlapping-text-hydrate'] as const)(
    'defers and rereads attachment-only reconciliation after overlapping list hydration: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      const sessionKey = `overlap-hydrate-reconcile-${mode}`;
      const otherSessionKey = `overlap-hydrate-other-${mode}`;
      const key = ownerPrefix + sessionKey;
      const otherKey = ownerPrefix + otherSessionKey;
      const futureAt = Date.now() + 60_000;
      const legacyDoc = plainTextToComposerDocument('unsent legacy body');
      const otherDoc = plainTextToComposerDocument('other pending draft');
      expect(writePersistedComposerDraft(key, legacyDoc, futureAt)).toBe(true);
      expect(writePersistedComposerDraft(otherKey, otherDoc, futureAt - 1000)).toBe(true);

      const attachment: ComposerDraftAttachment = {
        id: 'att-1',
        name: 'note.png',
        mimeType: 'image/png',
        size: 64,
        ext: '.png',
        category: 'image',
        mediaUrl: 'cindy-media://blobs/att-1.png',
        addedAt: Date.now() - 20_000,
      };
      const listedDraft: ComposerDraftRecord = {
        sessionKey,
        text: '',
        attachments: [attachment],
        revision: 2,
        updatedAt: Date.now() - 20_000,
      };
      const rev3AttachmentOnlyDraft: ComposerDraftRecord = {
        sessionKey,
        text: '',
        attachments: [
          attachment,
          {
            ...attachment,
            id: 'att-2',
            name: 'second.png',
            mediaUrl: 'cindy-media://blobs/att-2.png',
            addedAt: Date.now() - 10_000,
          },
        ],
        revision: 3,
        updatedAt: Date.now() - 10_000,
      };
      const rev3TextDoc = plainTextToComposerDocument('newer host text');
      const rev3TextDraft: ComposerDraftRecord = {
        sessionKey,
        text: 'newer host text',
        richDoc: rev3TextDoc,
        richDocText: 'newer host text',
        attachments: [attachment],
        revision: 3,
        updatedAt: Date.now() - 10_000,
      };

      let resolveInitialList!: (value: { revision: number; drafts: ComposerDraftRecord[]; clearedBySessionKey: Record<string, number> }) => void;
      localList.mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveInitialList = resolve;
        }),
      );
      localList.mockResolvedValueOnce({
        revision: 3,
        drafts: [mode === 'overlapping-attachment-only-hydrate' ? rev3AttachmentOnlyDraft : rev3TextDraft],
        clearedBySessionKey: {},
      });
      if (mode === 'overlapping-attachment-only-hydrate') {
        localList.mockResolvedValueOnce({
          revision: 3,
          drafts: [rev3AttachmentOnlyDraft],
          clearedBySessionKey: {},
        });
      }

      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'importLegacy') return { applied: false, draft: null, revision: 2 };
        if (mutation.op === 'setText') {
          return {
            applied: true,
            revision: 4,
            draft: {
              ...rev3AttachmentOnlyDraft,
              text: mutation.text,
              richDoc: mutation.richDoc,
              richDocText: mutation.text,
              revision: 4,
              updatedAt: mutation.updatedAt ?? Date.now(),
            },
          };
        }
        return { applied: true, draft: null, revision: 4 };
      });

      let otherSessionKnown = false;
      const bridge = createBridge({
        isKnownLocalSession: (sid) => sid === sessionKey || (sid === otherSessionKey && otherSessionKnown),
      });
      const hydration = bridge.hydrateOwner(ownerId, ownerPrefix);
      await vi.waitFor(() => {
        expect(localList).toHaveBeenCalledTimes(1);
      });

      otherSessionKnown = true;
      bridge.resumeLegacyDrafts();
      await vi.waitFor(() => {
        expect(localList).toHaveBeenCalledTimes(2);
      });
      await Promise.resolve();
      await Promise.resolve();

      resolveInitialList({ revision: 2, drafts: [listedDraft], clearedBySessionKey: {} });
      await hydration;

      const setTextCalls = localMutate.mock.calls.filter(([mutation]) => mutation.op === 'setText');
      if (mode === 'overlapping-attachment-only-hydrate') {
        expect(localList).toHaveBeenCalledTimes(3);
        expect(setTextCalls).toEqual([
          [expect.objectContaining({ op: 'setText', sessionKey, baseRevision: 0, text: 'unsent legacy body' })],
        ]);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('unsent legacy body');
        expect(readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
      } else {
        expect(setTextCalls).toHaveLength(0);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('newer host text');
        expect(readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
      }
    },
  );

  it.each(['legacy', 'replay'] as const)(
    'seeds pending edit timestamps from skipped future remote snapshots: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `skipped-remote-floor-${mode}`;
      const key = ownerPrefix + sessionKey;
      const olderAt = Date.now() - 10_000;
      const futureSnapshotAt = Date.now() + 60_000;
      const oldLocalDoc = plainTextToComposerDocument('older pending draft');
      const oldRemoteDoc = plainTextToComposerDocument('stale future remote snapshot');

      if (mode === 'legacy') {
        expect(writePersistedComposerDraft(key, oldLocalDoc, olderAt)).toBe(true);
      } else {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1,
          text: oldLocalDoc,
          updatedAt: olderAt,
          missingHostHandler: true,
        })).toBe(true);
      }
      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: 'mac-mini',
        sessionKey,
        text: oldRemoteDoc,
        dirtyText: true,
        revision: 2,
        updatedAt: futureSnapshotAt,
      })).toBe(true);

      localList.mockResolvedValue({ revision: 1, drafts: [], clearedBySessionKey: {} });
      let resolvedRemoteDevice: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
      });

      await bridge.hydrateOwner(ownerId, ownerPrefix);

      const editedDoc = plainTextToComposerDocument('fresh edit after skipped future snapshot');
      activeText.set(sessionKey, editedDoc);
      bridge.stageLocalTextEdit(sessionKey, editedDoc);

      localMutate.mockResolvedValueOnce({
        applied: true,
        revision: 2,
        draft: {
          sessionKey,
          text: 'fresh edit after skipped future snapshot',
          richDoc: editedDoc,
          richDocText: 'fresh edit after skipped future snapshot',
          attachments: [],
          revision: 2,
          updatedAt: Date.now(),
        },
      });
      await bridge.pushText(sessionKey, editedDoc);

      resolvedRemoteDevice = 'mac-mini';
      bridge.resumeLegacyDrafts();
      await Promise.resolve();
      await Promise.resolve();

      const mutations: ComposerDraftMutation[] = [];
      let currentRemote: ComposerDraftRecord = {
        sessionKey,
        text: 'remote server prior text',
        richDoc: plainTextToComposerDocument('remote server prior text'),
        richDocText: 'remote server prior text',
        attachments: [],
        revision: 2,
        updatedAt: olderAt,
      };
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
          const mutation = args[0] as ComposerDraftMutation;
          mutations.push(mutation);
          if (mutation.op === 'setText') {
            currentRemote = {
              ...currentRemote,
              text: mutation.text,
              richDoc: mutation.richDoc,
              richDocText: mutation.text,
              revision: 3,
              updatedAt: mutation.updatedAt ?? Date.now(),
            };
            return { applied: true, revision: 3, draft: currentRemote };
          }
        }
        return { sessionKey, revision: currentRemote.revision, draft: currentRemote };
      });

      await bridge.syncRemoteDraft('mac-mini', sessionKey);

      expect(mutations).toEqual([
        expect.objectContaining({
          op: 'setText',
          sessionKey,
          text: 'fresh edit after skipped future snapshot',
        }),
      ]);
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(
        'fresh edit after skipped future snapshot',
      );
    },
  );

  it.each([
    'same-timestamp-replacement',
    'earlier-timestamp-replacement',
    'untouched-legacy',
  ] as const)(
    'version-checks failed local import retirement on local setText ack: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `failed-import-settext-retire-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now() + 60_000;
      const failedDoc = plainTextToComposerDocument('failed legacy import');
      expect(writePersistedComposerDraft(key, failedDoc, savedAt)).toBe(true);

      localMutate.mockRejectedValueOnce(new Error("No handler registered for 'composer-draft:mutate'"));
      localList.mockRejectedValueOnce(new Error("No handler registered for 'composer-draft:list'"));

      const bridge = createBridge({
        isKnownLocalSession: (sid) => sid === sessionKey,
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);

      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('failed legacy import');

      const replacementDoc = plainTextToComposerDocument('other window replacement');
      const replacementAt = mode === 'earlier-timestamp-replacement' ? savedAt - 5_000 : savedAt;
      if (mode !== 'untouched-legacy') {
        expect(writePersistedComposerDraft(key, replacementDoc, replacementAt)).toBe(true);
      }

      const editedDoc = plainTextToComposerDocument('local acknowledged edit');
      activeText.set(sessionKey, editedDoc);
      bridge.stageLocalTextEdit(sessionKey, editedDoc);
      localMutate.mockResolvedValueOnce({
        applied: true,
        revision: 2,
        draft: {
          sessionKey,
          text: 'local acknowledged edit',
          richDoc: editedDoc,
          richDocText: 'local acknowledged edit',
          attachments: [],
          revision: 2,
          updatedAt: Date.now(),
        },
      });
      await bridge.pushText(sessionKey, editedDoc);

      if (mode === 'untouched-legacy') {
        expect(readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
      } else {
        expect(readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([
          { sessionId: sessionKey, text: replacementDoc, updatedAt: replacementAt },
        ]);
      }
    },
  );

  it.each([
    'type-and-clear',
    'type-push-and-clear',
    'direct-clear',
    'clear-with-other-window-replacement',
  ] as const)(
    'retains startup replay tracking after transient initial list failure for exact retirement: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `transient-list-future-replay-${mode}`;
      const key = ownerPrefix + sessionKey;
      const futureAt = Date.now() + 60_000;
      const startupReplay = plainTextToComposerDocument('future startup replay');
      const replacementReplay = plainTextToComposerDocument('other window future replay');
      const editedDoc = plainTextToComposerDocument('local edit after transient failure');
      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1,
        text: startupReplay,
        updatedAt: futureAt,
        missingHostHandler: true,
      })).toBe(true);

      localList.mockRejectedValueOnce(new Error('temporary host list error'));
      const options = { isKnownLocalSession: (sid: string) => sid === sessionKey };
      const bridge = createBridge(options);
      await bridge.hydrateOwner(ownerId, ownerPrefix);

      expect(activeText.get(sessionKey)).toBeUndefined();

      if (mode === 'clear-with-other-window-replacement') {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1,
          text: replacementReplay,
          updatedAt: futureAt,
          missingHostHandler: true,
        })).toBe(true);
      }

      if (mode !== 'direct-clear') {
        activeText.set(sessionKey, editedDoc);
        bridge.stageLocalTextEdit(sessionKey, editedDoc);
      }

      if (mode === 'type-push-and-clear') {
        localMutate.mockResolvedValueOnce({
          applied: true,
          revision: 2,
          draft: {
            sessionKey,
            text: 'local edit after transient failure',
            richDoc: editedDoc,
            richDocText: 'local edit after transient failure',
            attachments: [],
            revision: 2,
            updatedAt: Date.now(),
          },
        });
        await bridge.pushText(sessionKey, editedDoc);
        expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
      }

      const clearedAt = Date.now();
      localMutate.mockResolvedValueOnce({
        applied: true,
        revision: 3,
        draft: null,
        clearedAt,
      });
      activeText.delete(sessionKey);
      await bridge.pushClear(sessionKey, 'manual');

      if (mode === 'clear-with-other-window-replacement') {
        expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([
          { sessionId: sessionKey, text: replacementReplay, updatedAt: futureAt },
        ]);
      } else {
        expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
      }

      bridge.resetForTest();
      activeText.clear();
      localList.mockResolvedValueOnce({
        revision: 3,
        drafts: [],
        clearedBySessionKey: { [sessionKey]: clearedAt },
      });
      await createBridge(options).hydrateOwner(ownerId, ownerPrefix);

      if (mode === 'clear-with-other-window-replacement') {
        expect(activeText.get(sessionKey)).toEqual(replacementReplay);
      } else {
        expect(activeText.get(sessionKey)).toBeUndefined();
      }
    },
  );

  it('retires both displayed failed legacy import and older future-dated startup replay on clear', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'clear-failed-legacy-and-older-future-replay';
    const key = ownerPrefix + sessionKey;
    const replayAt = Date.now() + 60_000;
    const legacyAt = replayAt + 10_000;
    const replayDoc = plainTextToComposerDocument('older future replay');
    const legacyDoc = plainTextToComposerDocument('newer future legacy');
    expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
      v: 1,
      text: replayDoc,
      updatedAt: replayAt,
      missingHostHandler: true,
    })).toBe(true);
    expect(writePersistedComposerDraft(key, legacyDoc, legacyAt)).toBe(true);

    localMutate.mockRejectedValueOnce(new Error("No handler registered for 'composer-draft:mutate'"));
    localList.mockRejectedValueOnce(new Error("No handler registered for 'composer-draft:list'"));

    const options = { isKnownLocalSession: (sid: string) => sid === sessionKey };
    const bridge = createBridge(options);
    await bridge.hydrateOwner(ownerId, ownerPrefix);

    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('newer future legacy');

    const clearedAt = Date.now();
    localMutate.mockResolvedValueOnce({
      applied: true,
      revision: 2,
      draft: null,
      clearedAt,
    });
    activeText.delete(sessionKey);
    await bridge.pushClear(sessionKey, 'manual');

    expect(readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
    expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);

    bridge.resetForTest();
    activeText.clear();
    localList.mockResolvedValueOnce({
      revision: 2,
      drafts: [],
      clearedBySessionKey: { [sessionKey]: clearedAt },
    });
    await createBridge(options).hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toBeUndefined();
  });

  it.each([
    'resume',
    'resume-embedded',
    'push-text',
    'legacy-with-pending-clear',
  ] as const)(
    'preserves pendingClear after restart when typing before ownership resolves (%s)',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: mode !== 'resume-embedded' });
      const sessionKey = `restart-clear-edit-before-ownership-${mode}`;
      const key = ownerPrefix + sessionKey;
      const baseAt = Date.now() - 5_000;
      const staleRemoteDoc = plainTextToComposerDocument('stale remote text with attachment');
      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: 'mac-mini',
        sessionKey,
        text: staleRemoteDoc,
        dirtyText: true,
        revision: 2,
        updatedAt: baseAt,
      })).toBe(true);

      localList.mockResolvedValue({ revision: 1, drafts: [], clearedBySessionKey: {} });
      let resolvedRemoteDevice: string | null = null;
      const initialBridge = createBridge({
        isKnownLocalSession: (sid) => sid === sessionKey,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
      });
      await initialBridge.hydrateOwner(ownerId, ownerPrefix);

      localMutate.mockResolvedValueOnce({
        applied: true,
        revision: 2,
        draft: null,
        clearedAt: Date.now(),
      });
      await initialBridge.pushClear(sessionKey, 'sent');
      const clearedReplay = readMissingHostDrafts(ownerPrefix).find((draft) => draft.sessionId === sessionKey);
      expect(clearedReplay?.pendingClear).toEqual(expect.objectContaining({ reason: 'sent' }));

      if (mode === 'legacy-with-pending-clear') {
        expect(writePersistedComposerDraft(key, staleRemoteDoc, baseAt)).toBe(true);
      }

      initialBridge.resetForTest();
      activeText.clear();

      const restartedBridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
      });
      await restartedBridge.hydrateOwner(ownerId, ownerPrefix);

      const editedDoc = plainTextToComposerDocument('typed after restart before ownership');
      activeText.set(sessionKey, editedDoc);
      restartedBridge.stageLocalTextEdit(sessionKey, editedDoc);

      const rewrittenReplay = readMissingHostDrafts(ownerPrefix).find((draft) => draft.sessionId === sessionKey);
      expect(rewrittenReplay).toEqual(expect.objectContaining({
        sessionId: sessionKey,
        text: editedDoc,
        pendingClear: clearedReplay?.pendingClear,
      }));
      expect(rewrittenReplay!.updatedAt).toBeGreaterThan(clearedReplay!.pendingClear!.clearedAt);

      const remoteOps: string[] = [];
      let currentRemote: ComposerDraftRecord | null = {
        sessionKey,
        text: 'stale remote text with attachment',
        richDoc: staleRemoteDoc,
        richDocText: 'stale remote text with attachment',
        attachments: [
          {
            id: 'att-stale-1',
            name: 'old.png',
            ext: '.png',
            size: 128,
            category: 'image',
            mimeType: 'image/png',
            stagedPath: '/tmp/old.png',
            addedAt: baseAt,
          },
        ],
        revision: 2,
        updatedAt: baseAt,
      };
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
          const mutation = args[0] as ComposerDraftMutation;
          remoteOps.push(mutation.op);
          if (mutation.op === 'clear') {
            currentRemote = null;
            return { applied: true, draft: null, revision: 3, clearedAt: mutation.updatedAt ?? Date.now() };
          }
          if (mutation.op === 'setText') {
            currentRemote = {
              sessionKey,
              text: mutation.text,
              richDoc: mutation.richDoc,
              richDocText: mutation.text,
              attachments: currentRemote?.attachments ?? [],
              revision: 4,
              updatedAt: mutation.updatedAt ?? Date.now(),
            };
            return { applied: true, revision: 4, draft: currentRemote };
          }
        }
        return { sessionKey, revision: currentRemote?.revision ?? 3, draft: currentRemote };
      });

      resolvedRemoteDevice = 'mac-mini';
      if (mode === 'push-text') {
        await restartedBridge.pushText(sessionKey, editedDoc);
      } else {
        restartedBridge.resumeLegacyDrafts();
        restartedBridge.markRemoteDeviceReconnected('mac-mini');
      }

      await vi.waitFor(() => {
        expect(remoteOps.slice(0, 2)).toEqual(['clear', 'setText']);
      });
      expect(currentRemote?.text).toBe('typed after restart before ownership');
      expect(currentRemote?.attachments).toEqual([]);
    },
  );

  it.each([
    'clear-before-ownership',
    'push-and-clear-before-ownership',
    'clear-after-local-resolution',
    'preserve-other-window-same-timestamp',
    'preserve-other-window-newer-timestamp',
  ] as const)(
    'retires monotonically replaced pending replay on clear after clock rollback while preserving cross-window replacements: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `rollback-pending-replay-edit-clear-${mode}`;
      const key = ownerPrefix + sessionKey;
      const futureAt = Date.now() + 60_000;
      const originalReplay = plainTextToComposerDocument('future pending replay before edit');
      const editedDoc = plainTextToComposerDocument('edited pending replay before clear');
      const otherWindowDoc = plainTextToComposerDocument('other window replacement replay');

      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1,
        text: originalReplay,
        updatedAt: futureAt,
        missingHostHandler: true,
      })).toBe(true);

      let knownLocal = false;
      localList.mockResolvedValueOnce({ revision: 1, drafts: [], clearedBySessionKey: {} });
      const options = {
        isKnownLocalSession: (sid: string) => knownLocal && sid === sessionKey,
        resolveRemoteSessionDeviceId: () => null,
      };
      const bridge = createBridge(options);
      await bridge.hydrateOwner(ownerId, ownerPrefix);

      expect(activeText.get(sessionKey)).toEqual(originalReplay);

      activeText.set(sessionKey, editedDoc);
      bridge.stageLocalTextEdit(sessionKey, editedDoc);

      const stagedAfterEdit = readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey);
      expect(stagedAfterEdit).toHaveLength(1);
      expect(stagedAfterEdit[0]?.text).toEqual(editedDoc);
      expect(stagedAfterEdit[0]?.updatedAt).toBe(futureAt + 1);

      if (mode === 'push-and-clear-before-ownership') {
        localMutate.mockResolvedValueOnce({
          applied: true,
          revision: 2,
          draft: {
            sessionKey,
            text: 'edited pending replay before clear',
            richDoc: editedDoc,
            richDocText: 'edited pending replay before clear',
            attachments: [],
            revision: 2,
            updatedAt: Date.now(),
          },
        });
        await bridge.pushText(sessionKey, editedDoc);
      }

      if (mode === 'clear-after-local-resolution') {
        knownLocal = true;
        bridge.resumeLegacyDrafts();
      }

      const replacementAt = mode === 'preserve-other-window-newer-timestamp' ? futureAt + 2 : futureAt + 1;
      if (mode === 'preserve-other-window-same-timestamp' || mode === 'preserve-other-window-newer-timestamp') {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1,
          text: otherWindowDoc,
          updatedAt: replacementAt,
          missingHostHandler: true,
        })).toBe(true);
      }

      const clearedAt = Date.now();
      localMutate.mockResolvedValueOnce({
        applied: true,
        revision: 3,
        draft: null,
        clearedAt,
      });
      activeText.delete(sessionKey);
      await bridge.pushClear(sessionKey, 'sent');

      const expectsPreserved =
        mode === 'preserve-other-window-same-timestamp' || mode === 'preserve-other-window-newer-timestamp';
      if (expectsPreserved) {
        expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([
          { sessionId: sessionKey, text: otherWindowDoc, updatedAt: replacementAt },
        ]);
      } else {
        expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
      }

      bridge.resetForTest();
      activeText.clear();
      localList.mockResolvedValueOnce({
        revision: 3,
        drafts: [],
        clearedBySessionKey: { [sessionKey]: clearedAt },
      });
      await createBridge(options).hydrateOwner(ownerId, ownerPrefix);

      if (expectsPreserved) {
        expect(activeText.get(sessionKey)).toEqual(otherWindowDoc);
      } else {
        expect(activeText.get(sessionKey)).toBeUndefined();
      }
    },
  );

  it.each(['live-edit', 'empty-edit', 'peer-wins'] as const)(
    'serializes attachment-only reconciliation with live text writes and advances revision: %s',
    async (mode) => {
      if (mode === 'peer-wins') Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const sessionKey = `serialize-reconcile-live-write-${mode}`;
      const key = ownerPrefix + sessionKey;
      const baseNow = Date.now();
      const futureAt = baseNow + 60_000;
      const legacyDoc = plainTextToComposerDocument('future legacy body');
      const liveDoc = mode === 'empty-edit' ? null : plainTextToComposerDocument('newer live edit');
      const livePlain = mode === 'empty-edit' ? '' : 'newer live edit';
      expect(writePersistedComposerDraft(key, legacyDoc, futureAt)).toBe(true);

      const attachment: ComposerDraftAttachment = {
        id: 'att-serialize-1',
        name: 'shot.png',
        mimeType: 'image/png',
        size: 64,
        ext: '.png',
        category: 'image',
        mediaUrl: 'cindy-media://blobs/att-serialize-1.png',
        addedAt: baseNow - 20_000,
      };
      let hostDraft: ComposerDraftRecord = {
        sessionKey,
        text: '',
        attachments: [attachment],
        revision: 2,
        updatedAt: baseNow - 20_000,
      };

      let knownLocal = false;
      localList.mockImplementation(async () => ({
        revision: hostDraft.revision,
        drafts: [hostDraft],
        clearedBySessionKey: {},
      }));

      let resolveReconcileSetText!: (value: ComposerDraftMutateResult) => void;
      const seenSetTextMutations: Array<Extract<ComposerDraftMutation, { op: 'setText' }>> = [];
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'importLegacy') {
          return { applied: false, draft: null, revision: hostDraft.revision };
        }
        if (mutation.op === 'setText') {
          seenSetTextMutations.push(mutation);
          if (seenSetTextMutations.length === 1) {
            return await new Promise<ComposerDraftMutateResult>((resolve) => {
              resolveReconcileSetText = resolve;
            });
          }
          const incomingAt = mutation.updatedAt ?? Date.now();
          const baseOk = mutation.baseRevision !== undefined && mutation.baseRevision >= hostDraft.revision;
          if (!baseOk && incomingAt < hostDraft.updatedAt) {
            return {
              applied: false,
              revision: hostDraft.revision,
              draft: hostDraft,
            };
          }
          hostDraft = {
            ...hostDraft,
            text: mutation.text,
            richDoc: mutation.richDoc,
            richDocText: mutation.text,
            revision: hostDraft.revision + 1,
            updatedAt: incomingAt,
          };
          return {
            applied: true,
            revision: hostDraft.revision,
            draft: hostDraft,
          };
        }
        return { applied: true, draft: null, revision: hostDraft.revision };
      });

      const options = {
        isKnownLocalSession: (sid: string) => knownLocal && sid === sessionKey,
        resolveRemoteSessionDeviceId: () => null,
      };
      const bridge = createBridge(options);
      await bridge.hydrateOwner(ownerId, ownerPrefix);

      knownLocal = true;
      bridge.resumeLegacyDrafts();
      await vi.waitFor(() => {
        expect(seenSetTextMutations).toHaveLength(1);
      });
      expect(seenSetTextMutations[0]?.text).toBe('future legacy body');

      if (liveDoc) {
        activeText.set(sessionKey, liveDoc);
      } else {
        activeText.delete(sessionKey);
      }
      bridge.stageLocalTextEdit(sessionKey, liveDoc);
      await bridge.pushText(sessionKey, liveDoc);
      expect(seenSetTextMutations).toHaveLength(1);

      const rejected = mode === 'peer-wins';
      const winner = rejected ? 'newer peer edit' : 'future legacy body';
      hostDraft = {
        ...hostDraft,
        text: winner,
        richDoc: plainTextToComposerDocument(winner) as Record<string, unknown>,
        richDocText: winner,
        revision: 3,
        updatedAt: futureAt,
      };
      resolveReconcileSetText({
        applied: !rejected,
        revision: 3,
        draft: hostDraft,
      });

      await vi.waitFor(() => {
        expect(seenSetTextMutations).toHaveLength(2);
      });
      expect(seenSetTextMutations[1]?.text).toBe(livePlain);
      if (rejected) {
        expect(seenSetTextMutations[1]?.baseRevision).toBeLessThan(3);
        expect(hostDraft.text).toBe(winner);
        expect(hostDraft.revision).toBe(3);
        bridge.resetForTest();
        return;
      }
      expect(seenSetTextMutations[1]?.baseRevision).toBe(3);
      expect(hostDraft.text).toBe(livePlain);
      expect(hostDraft.revision).toBe(4);

      bridge.resetForTest();
      activeText.clear();
      await createBridge(options).hydrateOwner(ownerId, ownerPrefix);
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(livePlain);
    },
  );

  it.each(['clear', 'replace-edit', 'preserve-other-window'] as const)(
    'captures newly marked missing-handler recovery for retirement after clock rollback: %s',
    async (mode) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const sessionKey = `newly-marked-missing-handler-${mode}`;
      const key = ownerPrefix + sessionKey;
      const markedNow = Date.now() + 60_000;
      const rolledBackNow = markedNow - 120_000;
      const typedDoc = plainTextToComposerDocument('typed while handler missing');
      const replacementDoc = plainTextToComposerDocument('replacement after clock rollback');
      const otherWindowDoc = plainTextToComposerDocument('other window draft at same timestamp');

      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(markedNow);
      try {
        localList.mockResolvedValueOnce({ revision: 1, drafts: [], clearedBySessionKey: {} });
        const options = {
          isKnownLocalSession: (sid: string) => sid === sessionKey,
          resolveRemoteSessionDeviceId: () => null,
        };
        const bridge = createBridge(options);
        await bridge.hydrateOwner(ownerId, ownerPrefix);

        activeText.set(sessionKey, typedDoc);
        bridge.stageLocalTextEdit(sessionKey, typedDoc);
        localMutate.mockRejectedValueOnce(new Error("No handler registered for 'composer-draft:mutate'"));
        await bridge.pushText(sessionKey, typedDoc);

        expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([
          { sessionId: sessionKey, text: typedDoc, updatedAt: markedNow },
        ]);

        nowSpy.mockReturnValue(rolledBackNow);

        if (mode === 'preserve-other-window') {
          expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
            v: 1,
            text: otherWindowDoc,
            updatedAt: markedNow,
            missingHostHandler: true,
          })).toBe(true);
        }

        if (mode === 'replace-edit') {
          activeText.set(sessionKey, replacementDoc);
          bridge.stageLocalTextEdit(sessionKey, replacementDoc);
          localMutate.mockResolvedValueOnce({
            applied: true,
            revision: 2,
            draft: {
              sessionKey,
              text: 'replacement after clock rollback',
              richDoc: replacementDoc as Record<string, unknown>,
              richDocText: 'replacement after clock rollback',
              attachments: [],
              revision: 2,
              updatedAt: rolledBackNow,
            },
          });
          await bridge.pushText(sessionKey, replacementDoc);
          expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
        } else {
          localMutate.mockResolvedValueOnce({
            applied: true,
            revision: 2,
            draft: null,
            clearedAt: rolledBackNow,
          });
          activeText.delete(sessionKey);
          await bridge.pushClear(sessionKey, 'sent');

          if (mode === 'preserve-other-window') {
            expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([
              { sessionId: sessionKey, text: otherWindowDoc, updatedAt: markedNow },
            ]);
          } else {
            expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
          }

          bridge.resetForTest();
          activeText.clear();
          localList.mockResolvedValueOnce({
            revision: 2,
            drafts: [],
            clearedBySessionKey: { [sessionKey]: rolledBackNow },
          });
          await createBridge(options).hydrateOwner(ownerId, ownerPrefix);

          if (mode === 'preserve-other-window') {
            expect(activeText.get(sessionKey)).toEqual(otherWindowDoc);
          } else {
            expect(activeText.get(sessionKey)).toBeUndefined();
          }
        }
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each(['sent', 'manual', 'clear-then-edit'] as const)(
    'serializes explicit clear with attachment-only reconciliation after clock rollback: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      const sessionKey = `serialize-reconcile-explicit-clear-${mode}`;
      const key = ownerPrefix + sessionKey;
      const baseNow = Date.now();
      const futureAt = baseNow + 60_000;
      const legacyDoc = plainTextToComposerDocument('future legacy body');
      const postClearDoc = plainTextToComposerDocument('after clear edit');
      expect(writePersistedComposerDraft(key, legacyDoc, futureAt)).toBe(true);

      const attachment: ComposerDraftAttachment = {
        id: 'att-serialize-clear-1',
        name: 'shot.png',
        mimeType: 'image/png',
        size: 64,
        ext: '.png',
        category: 'image',
        mediaUrl: 'cindy-media://blobs/att-serialize-clear-1.png',
        addedAt: baseNow - 20_000,
      };
      let hostDraft: ComposerDraftRecord | null = {
        sessionKey,
        text: '',
        attachments: [attachment],
        revision: 2,
        updatedAt: baseNow - 20_000,
      };
      let hostRevision = 2;
      let hostClearedAt: number | undefined;

      let knownLocal = false;
      localList.mockImplementation(async () => ({
        revision: hostRevision,
        drafts: hostDraft ? [hostDraft] : [],
        clearedBySessionKey: hostClearedAt !== undefined ? { [sessionKey]: hostClearedAt } : {},
      }));

      let resolveReconcileSetText!: (value: ComposerDraftMutateResult) => void;
      const seenMutations: ComposerDraftMutation[] = [];
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'importLegacy') {
          return { applied: false, draft: null, revision: hostRevision };
        }
        seenMutations.push(mutation);
        if (mutation.op === 'setText' && seenMutations.length === 1) {
          hostRevision += 1;
          hostDraft = {
            ...(hostDraft ?? { sessionKey, attachments: [] }),
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            richDocText: mutation.text,
            revision: hostRevision,
            updatedAt: Math.max(baseNow, mutation.updatedAt ?? baseNow),
          };
          const replyDraft = hostDraft;
          const replyRevision = hostRevision;
          return await new Promise<ComposerDraftMutateResult>((resolve) => {
            resolveReconcileSetText = () =>
              resolve({ applied: true, revision: replyRevision, draft: replyDraft });
          });
        }
        if (mutation.op === 'clear') {
          const incomingAt = mutation.updatedAt ?? baseNow;
          if (hostDraft) {
            const baseOk = mutation.baseRevision !== undefined && mutation.baseRevision >= hostDraft.revision;
            if (!baseOk && incomingAt < hostDraft.updatedAt) {
              return { applied: false, revision: hostDraft.revision, draft: hostDraft };
            }
          }
          hostRevision += 1;
          hostDraft = null;
          hostClearedAt = Math.max(baseNow, incomingAt);
          return { applied: true, revision: hostRevision, draft: null, clearedAt: hostClearedAt };
        }
        if (mutation.op === 'setText') {
          const incomingAt = mutation.updatedAt ?? baseNow;
          if (hostDraft) {
            const baseOk = mutation.baseRevision !== undefined && mutation.baseRevision >= hostDraft.revision;
            if (!baseOk && incomingAt < hostDraft.updatedAt) {
              return { applied: false, revision: hostDraft.revision, draft: hostDraft };
            }
          }
          hostRevision += 1;
          hostDraft = {
            sessionKey,
            text: mutation.text,
            ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
            attachments: hostDraft?.attachments ?? [],
            revision: hostRevision,
            updatedAt: Math.max(baseNow, incomingAt),
          };
          hostClearedAt = undefined;
          return { applied: true, revision: hostRevision, draft: hostDraft };
        }
        return { applied: true, draft: null, revision: hostRevision };
      });

      const options = {
        isKnownLocalSession: (sid: string) => knownLocal && sid === sessionKey,
        resolveRemoteSessionDeviceId: () => null,
      };
      const bridge = createBridge(options);
      await bridge.hydrateOwner(ownerId, ownerPrefix);

      knownLocal = true;
      bridge.resumeLegacyDrafts();
      await vi.waitFor(() => {
        expect(seenMutations).toHaveLength(1);
      });
      expect(seenMutations[0]).toMatchObject({ op: 'setText', text: 'future legacy body' });
      expect(hostDraft).toMatchObject({ revision: 3, text: 'future legacy body' });

      activeText.delete(sessionKey);
      activeAttachments.delete(sessionKey);
      const clearReason = mode === 'manual' ? 'manual' : 'sent';
      const clearing = bridge.pushClear(sessionKey, clearReason);
      if (mode === 'clear-then-edit') {
        activeText.set(sessionKey, postClearDoc);
        bridge.stageLocalTextEdit(sessionKey, postClearDoc);
        await bridge.pushText(sessionKey, postClearDoc);
      }

      await Promise.resolve();
      expect(seenMutations).toHaveLength(1);

      resolveReconcileSetText({ applied: true, revision: 3, draft: hostDraft });
      await clearing;

      if (mode === 'clear-then-edit') {
        await vi.waitFor(() => {
          expect(seenMutations).toHaveLength(3);
        });
        expect(seenMutations.map((item) => item.op)).toEqual(['setText', 'clear', 'setText']);
        expect(seenMutations[1]).toMatchObject({ op: 'clear', baseRevision: 3, reason: 'sent' });
        expect(seenMutations[2]).toMatchObject({ op: 'setText', baseRevision: 4, text: 'after clear edit' });
        expect(hostDraft).toMatchObject({ text: 'after clear edit', attachments: [], revision: 5 });
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('after clear edit');
        expect(activeAttachments.get(sessionKey) ?? []).toEqual([]);
      } else {
        expect(seenMutations.map((item) => item.op)).toEqual(['setText', 'clear']);
        expect(seenMutations[1]).toMatchObject({ op: 'clear', baseRevision: 3, reason: clearReason });
        expect(hostDraft).toBeNull();
        expect(activeText.get(sessionKey)).toBeUndefined();
        expect(activeAttachments.get(sessionKey) ?? []).toEqual([]);
      }

      bridge.resetForTest();
      activeText.clear();
      activeAttachments.clear();
      await createBridge(options).hydrateOwner(ownerId, ownerPrefix);
      if (mode === 'clear-then-edit') {
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('after clear edit');
        expect(activeAttachments.get(sessionKey) ?? []).toEqual([]);
      } else {
        expect(activeText.get(sessionKey)).toBeUndefined();
        expect(activeAttachments.get(sessionKey) ?? []).toEqual([]);
      }
    },
  );

  it('serializes explicit clear with an in-flight local text write after clock rollback', async () => {
    setDataOwnerGeneration(ownerId, 1);
    const sessionKey = 'serialize-inflight-text-explicit-clear';
    const futureNow = Date.now() + 60_000;
    const rolledBackNow = futureNow - 120_000;
    const initialDoc = plainTextToComposerDocument('future typed body');
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(futureNow);
    try {
      let hostDraft: ComposerDraftRecord | null = null;
      let hostRevision = 1;
      let hostClearedAt: number | undefined;
      localList.mockImplementation(async () => ({
        revision: hostRevision,
        drafts: hostDraft ? [hostDraft] : [],
        clearedBySessionKey: hostClearedAt !== undefined ? { [sessionKey]: hostClearedAt } : {},
      }));

      let resolveSetText!: () => void;
      const seenMutations: ComposerDraftMutation[] = [];
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        seenMutations.push(mutation);
        if (mutation.op === 'setText') {
          hostRevision += 1;
          hostDraft = {
            sessionKey,
            text: mutation.text,
            ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
            attachments: [],
            revision: hostRevision,
            updatedAt: mutation.updatedAt ?? futureNow,
          };
          const replyDraft = hostDraft;
          const replyRevision = hostRevision;
          return await new Promise<ComposerDraftMutateResult>((resolve) => {
            resolveSetText = () =>
              resolve({ applied: true, revision: replyRevision, draft: replyDraft });
          });
        }
        if (mutation.op === 'clear') {
          const incomingAt = mutation.updatedAt ?? rolledBackNow;
          if (hostDraft) {
            const baseOk = mutation.baseRevision !== undefined && mutation.baseRevision >= hostDraft.revision;
            if (!baseOk && incomingAt < hostDraft.updatedAt) {
              return { applied: false, revision: hostDraft.revision, draft: hostDraft };
            }
          }
          hostRevision += 1;
          hostDraft = null;
          hostClearedAt = incomingAt;
          return { applied: true, revision: hostRevision, draft: null, clearedAt: hostClearedAt };
        }
        return { applied: true, draft: null, revision: hostRevision };
      });

      const options = {
        isKnownLocalSession: (sid: string) => sid === sessionKey,
        resolveRemoteSessionDeviceId: () => null,
      };
      const bridge = createBridge(options);
      await bridge.hydrateOwner(ownerId, ownerPrefix);

      activeText.set(sessionKey, initialDoc);
      bridge.stageLocalTextEdit(sessionKey, initialDoc);
      const writing = bridge.pushText(sessionKey, initialDoc);
      await vi.waitFor(() => {
        expect(seenMutations).toHaveLength(1);
      });

      nowSpy.mockReturnValue(rolledBackNow);
      activeText.delete(sessionKey);
      const clearing = bridge.pushClear(sessionKey, 'sent');
      await Promise.resolve();
      expect(seenMutations).toHaveLength(1);

      resolveSetText();
      await Promise.all([writing, clearing]);

      expect(seenMutations.map((item) => item.op)).toEqual(['setText', 'clear']);
      expect(seenMutations[1]).toMatchObject({ op: 'clear', baseRevision: 2, reason: 'sent' });
      expect(hostDraft).toBeNull();
      expect(activeText.get(sessionKey)).toBeUndefined();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it.each(['sent', 'manual'] as const)(
    'keeps rejected in-flight local text replies out of a waiting explicit clear baseline: %s',
    async (reason) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `rejected-inflight-text-clear-${reason}`;
      const baseNow = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 100);
      try {
        const initialDraft: ComposerDraftRecord = {
          sessionKey,
          text: 'initial host text',
          richDoc: plainTextToComposerDocument('initial host text'),
          richDocText: 'initial host text',
          attachments: [],
          revision: 1,
          updatedAt: baseNow,
        };
        const peerDoc = plainTextToComposerDocument('peer newer edit');
        const peerDraft: ComposerDraftRecord = {
          sessionKey,
          text: 'peer newer edit',
          richDoc: peerDoc,
          richDocText: 'peer newer edit',
          attachments: [],
          revision: 2,
          updatedAt: baseNow + 500,
        };
        let hostDraft: ComposerDraftRecord | null = initialDraft;
        let hostRevision = 1;
        localList.mockImplementation(async () => ({
          revision: hostRevision,
          drafts: hostDraft ? [hostDraft] : [],
          clearedBySessionKey: {},
        }));

        let resolveSetText!: () => void;
        const seenMutations: ComposerDraftMutation[] = [];
        localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
          seenMutations.push(mutation);
          if (mutation.op === 'setText') {
            return await new Promise<ComposerDraftMutateResult>((resolve) => {
              resolveSetText = () => {
                hostDraft = peerDraft;
                hostRevision = peerDraft.revision;
                resolve({ applied: false, revision: peerDraft.revision, draft: peerDraft });
              };
            });
          }
          if (mutation.op === 'clear') {
            const incomingAt = mutation.updatedAt ?? baseNow + 200;
            if (hostDraft) {
              const baseOk = mutation.baseRevision === undefined || mutation.baseRevision >= hostDraft.revision;
              if (!baseOk && incomingAt < hostDraft.updatedAt) {
                return { applied: false, revision: hostDraft.revision, draft: hostDraft };
              }
            }
            hostRevision += 1;
            hostDraft = null;
            return { applied: true, revision: hostRevision, draft: null, clearedAt: incomingAt };
          }
          return { applied: true, draft: null, revision: hostRevision };
        });

        const bridge = createBridge({
          isKnownLocalSession: (sid: string) => sid === sessionKey,
          resolveRemoteSessionDeviceId: () => null,
        });
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('initial host text');

        const localEdit = plainTextToComposerDocument('stale local edit');
        activeText.set(sessionKey, localEdit);
        bridge.stageLocalTextEdit(sessionKey, localEdit);
        const writing = bridge.pushText(sessionKey, localEdit);
        await vi.waitFor(() => {
          expect(seenMutations).toHaveLength(1);
        });

        nowSpy.mockReturnValue(baseNow + 200);
        activeText.delete(sessionKey);
        const clearing = bridge.pushClear(sessionKey, reason);
        await Promise.resolve();
        expect(seenMutations).toHaveLength(1);

        resolveSetText();
        await Promise.all([writing, clearing]);

        expect(seenMutations.map((item) => item.op)).toEqual(['setText', 'clear']);
        expect(seenMutations[1]).toMatchObject({ op: 'clear', baseRevision: 1, reason });
        expect(hostDraft).toEqual(peerDraft);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('peer newer edit');
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each(['cold-start', 'hydrated'] as const)(
    'keeps rejected attachment-only reconciliation replies out of a waiting explicit clear baseline: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `rejected-reconcile-clear-${mode}`;
      const key = ownerPrefix + sessionKey;
      const baseNow = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 200);
      try {
        const legacyDoc = plainTextToComposerDocument('legacy reconciliation text');
        expect(writePersistedComposerDraft(key, legacyDoc, baseNow - 1000)).toBe(true);
        const file = hostImage();
        const attachmentOnlyDraft: ComposerDraftRecord = {
          sessionKey,
          text: '',
          attachments: [file],
          revision: 1,
          updatedAt: baseNow,
        };
        const peerDoc = plainTextToComposerDocument('peer newer after reconcile');
        const peerDraft: ComposerDraftRecord = {
          sessionKey,
          text: 'peer newer after reconcile',
          richDoc: peerDoc,
          richDocText: 'peer newer after reconcile',
          attachments: [file],
          revision: 2,
          updatedAt: baseNow + 500,
        };
        let hostDraft: ComposerDraftRecord | null = attachmentOnlyDraft;
        let hostRevision = 1;
        let knownLocal = mode === 'cold-start';
        localList.mockImplementation(async () => ({
          revision: hostRevision,
          drafts: hostDraft ? [hostDraft] : [],
          clearedBySessionKey: {},
        }));

        let resolveSetText!: () => void;
        const seenMutations: ComposerDraftMutation[] = [];
        localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
          if (mutation.op === 'importLegacy') {
            return { applied: false, draft: null, revision: hostRevision };
          }
          seenMutations.push(mutation);
          if (mutation.op === 'setText') {
            return await new Promise<ComposerDraftMutateResult>((resolve) => {
              resolveSetText = () => {
                hostDraft = peerDraft;
                hostRevision = peerDraft.revision;
                resolve({ applied: false, revision: peerDraft.revision, draft: peerDraft });
              };
            });
          }
          if (mutation.op === 'clear') {
            const incomingAt = mutation.updatedAt ?? baseNow + 200;
            if (hostDraft) {
              const baseOk = mutation.baseRevision === undefined || mutation.baseRevision >= hostDraft.revision;
              if (!baseOk && incomingAt < hostDraft.updatedAt) {
                return { applied: false, revision: hostDraft.revision, draft: hostDraft };
              }
            }
            hostRevision += 1;
            hostDraft = null;
            return { applied: true, revision: hostRevision, draft: null, clearedAt: incomingAt };
          }
          return { applied: true, draft: null, revision: hostRevision };
        });

        const bridge = createBridge({
          isKnownLocalSession: (sid: string) => knownLocal && sid === sessionKey,
          resolveRemoteSessionDeviceId: () => null,
        });
        const hydrating = bridge.hydrateOwner(ownerId, ownerPrefix);
        if (mode === 'hydrated') {
          await hydrating;
          knownLocal = true;
          bridge.resumeLegacyDrafts();
        }
        await vi.waitFor(() => {
          expect(seenMutations).toHaveLength(1);
        });
        expect(seenMutations[0]).toMatchObject({ op: 'setText', baseRevision: 0 });

        activeText.delete(sessionKey);
        activeAttachments.delete(sessionKey);
        const clearing = bridge.pushClear(sessionKey, 'sent');
        await Promise.resolve();
        expect(seenMutations).toHaveLength(1);

        resolveSetText();
        await Promise.all([hydrating, clearing]);

        expect(seenMutations.map((item) => item.op)).toEqual(['setText', 'clear']);
        expect(seenMutations[1]).toMatchObject({
          op: 'clear',
          baseRevision: mode === 'cold-start' ? 0 : 1,
          reason: 'sent',
        });
        expect(hostDraft).toEqual(peerDraft);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('peer newer after reconcile');
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each([
    'deleted-body-cold-start',
    'deleted-body-deferred-ownership',
    'deleted-body-reconnect',
    'attachment-only-merge',
  ] as const)(
    'arbitrates marked replays against attachment-only Host records: %s',
    async (mode) => {
      const sessionKey = `marked-replay-attachment-only-${mode}`;
      const fallbackText = await seedMissingHandlerDraft(sessionKey);
      const [seededReplay] = readMissingHostDrafts(ownerPrefix);
      expect(seededReplay?.sessionId).toBe(sessionKey);
      const replayAt = seededReplay!.updatedAt;
      const file = hostImage();

      let hostRevision = mode === 'attachment-only-merge' ? 2 : 3;
      let hostTextCursor = mode === 'attachment-only-merge'
        ? { revision: 0, updatedAt: 0 }
        : { revision: hostRevision, updatedAt: replayAt + 1000 };
      let hostDraft: ComposerDraftRecord = {
        sessionKey,
        text: '',
        attachments: [file],
        revision: hostRevision,
        updatedAt: replayAt + 1000,
      };
      const seenSetText: ComposerDraftMutation[] = [];

      localList.mockImplementation(async () => ({
        revision: hostRevision,
        drafts: [hostDraft],
        clearedBySessionKey: {},
      }));
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'setText' && mutation.sessionKey === sessionKey) {
          seenSetText.push(mutation);
          const incomingAt = mutation.updatedAt ?? Date.now();
          const baseOk = mutation.baseRevision === undefined || mutation.baseRevision >= hostTextCursor.revision;
          if (!baseOk && incomingAt < hostTextCursor.updatedAt) {
            return { applied: false, revision: hostDraft.revision, draft: hostDraft };
          }
          hostRevision += 1;
          hostTextCursor = { revision: hostRevision, updatedAt: Math.max(hostDraft.updatedAt, incomingAt) };
          hostDraft = {
            ...hostDraft,
            text: mutation.text,
            ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
            revision: hostRevision,
            updatedAt: hostTextCursor.updatedAt,
          };
          return { applied: true, revision: hostRevision, draft: hostDraft };
        }
        return { applied: true, draft: null, revision: hostRevision };
      });

      if (mode === 'deleted-body-reconnect') {
        localList.mockRejectedValueOnce(new Error("No handler registered for 'composer-draft:list'"));
        const { bridge, connect, reconnect } = connectableHostBridge({
          isKnownLocalSession: (sid: string) => sid === sessionKey,
          resolveRemoteSessionDeviceId: () => null,
        });
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        connect();
        expect(activeText.get(sessionKey)).toEqual(fallbackText);
        await reconnect(2);
        expect(seenSetText).toHaveLength(1);
        expect(seenSetText[0]).toMatchObject({ op: 'setText', baseRevision: 0, text: 'fallback' });
        expect(activeText.get(sessionKey)).toBeNull();
        expect(activeAttachments.get(sessionKey)?.map((item) => item.id)).toEqual([file.id]);
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
        expect(hostDraft.text).toBe('');
        return;
      }

      let knownLocal = mode !== 'deleted-body-deferred-ownership';
      const bridge = createBridge({
        isKnownLocalSession: (sid: string) => knownLocal && sid === sessionKey,
        resolveRemoteSessionDeviceId: () => null,
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);

      if (mode === 'deleted-body-deferred-ownership') {
        expect(seenSetText).toHaveLength(0);
        expect(activeText.get(sessionKey)).toEqual(fallbackText);
        knownLocal = true;
        bridge.resumeLegacyDrafts();
        await vi.waitFor(() => {
          expect(seenSetText).toHaveLength(1);
        });
        await vi.waitFor(() => {
          expect(activeText.get(sessionKey)).toBeNull();
        });
        expect(activeAttachments.get(sessionKey)?.map((item) => item.id)).toEqual([file.id]);
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
        expect(hostDraft.text).toBe('');
        return;
      }

      expect(seenSetText).toHaveLength(1);
      expect(seenSetText[0]).toMatchObject({ op: 'setText', baseRevision: 0, text: 'fallback' });
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      expect(activeAttachments.get(sessionKey)?.map((item) => item.id)).toEqual([file.id]);
      if (mode === 'attachment-only-merge') {
        expect(hostDraft.text).toBe('fallback');
        expect(activeText.get(sessionKey)).toEqual(fallbackText);
      } else {
        expect(hostDraft.text).toBe('');
        expect(activeText.get(sessionKey)).toBeNull();
      }
    },
  );

  it.each([
    ['attachment-only-removal', 0, true],
    ['text-cleared', 500, false],
  ] as const)(
    'handles deferred remote GET tombstone during Host-client startup before ownership resolves: %s',
    async (mode, clearOffset, shouldRecover) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const deviceId = 'remote-host-1';
      const sessionKey = `deferred-get-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now() - 1000;
      const legacyDoc = plainTextToComposerDocument('deferred remote legacy body');
      expect(writePersistedComposerDraft(key, legacyDoc, savedAt)).toBe(true);
      const clearedAt = clearOffset === 0 ? 0 : savedAt + clearOffset;

      let resolvedRemote: string | null = null;
      const seenRemoteMutations: ComposerDraftMutation[] = [];
      const hostState: { draft: ComposerDraftRecord | null; revision: number } = { draft: null, revision: 2 };

      remoteInvoke.mockImplementation(async (_targetDeviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return {
            sessionKey,
            draft: hostState.draft,
            revision: hostState.revision,
            ...(hostState.draft ? {} : { clearedAt }),
          };
        }
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
          const mutation = args[0] as ComposerDraftMutation;
          seenRemoteMutations.push(mutation);
          if (mutation.op === 'setText') {
            hostState.revision += 1;
            hostState.draft = {
              sessionKey,
              text: mutation.text,
              ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
              attachments: [],
              revision: hostState.revision,
              updatedAt: mutation.updatedAt ?? Date.now(),
            };
            return { applied: true, revision: hostState.revision, draft: hostState.draft };
          }
        }
        return { applied: true, draft: null, revision: hostState.revision };
      });

      const bridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: (sid: string) => (sid === sessionKey ? resolvedRemote : null),
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      await bridge.syncRemoteDraft(deviceId, sessionKey);

      resolvedRemote = deviceId;
      bridge.resumeLegacyDrafts();
      await vi.waitFor(() => {
        expect(readPersistedComposerDrafts(ownerPrefix)).toEqual([]);
      });
      if (shouldRecover) {
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([
          {
            localKey: sessionKey,
            snapshot: expect.objectContaining({
              deviceId,
              sessionKey,
              revision: 2,
              dirtyText: true,
              text: legacyDoc,
            }),
          },
        ]);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('deferred remote legacy body');
      } else {
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([]);
        expect(activeText.get(sessionKey) ?? null).toBeNull();
      }

      await bridge.syncRemoteDraft(deviceId, sessionKey);

      if (shouldRecover) {
        expect(seenRemoteMutations).toEqual([
          expect.objectContaining({ op: 'setText', sessionKey, text: 'deferred remote legacy body', baseRevision: 2 }),
        ]);
        expect(hostState.draft?.text).toBe('deferred remote legacy body');
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('deferred remote legacy body');
      } else {
        expect(seenRemoteMutations).toEqual([]);
        expect(hostState.draft).toBeNull();
        expect(activeText.get(sessionKey) ?? null).toBeNull();
      }
    },
  );

  it.each([
    ['cached-local-session', 'remote-host-1', true],
    ['awaiting-legacy-ownership', 'remote-host-1', true],
    ['other-device', 'remote-host-2', false],
  ] as const)(
    'carries matching deferred snapshot revision into direct remote pushClear before resume: %s',
    async (mode, snapshotDeviceId, expectsBaseline) => {
      const targetDeviceId = 'remote-host-1';
      const sessionKey = `deferred-direct-clear-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now() - 1000;
      const staleDoc = plainTextToComposerDocument('stale saved remote draft');
      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: snapshotDeviceId,
        sessionKey,
        text: staleDoc,
        updatedAt: savedAt,
        revision: 3,
      })).toBe(true);
      if (mode === 'awaiting-legacy-ownership') {
        expect(writePersistedComposerDraft(key, staleDoc, savedAt - 100)).toBe(true);
      }

      let resolvedRemote: string | null = null;
      const clearMutations: Array<Extract<ComposerDraftMutation, { op: 'clear' }>> = [];
      let hostDraft: ComposerDraftRecord | null = {
        sessionKey,
        text: 'newer concurrent remote edit',
        attachments: [],
        revision: 4,
        updatedAt: Date.now() + 60_000,
      };

      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel !== COMPOSER_DRAFT_MUTATE_CHANNEL) {
          return { sessionKey, draft: hostDraft, revision: hostDraft?.revision ?? 4 };
        }
        const mutation = args[0] as ComposerDraftMutation;
        if (mutation.op === 'clear') {
          clearMutations.push(mutation);
          const stale = Boolean(
            hostDraft &&
            mutation.baseRevision !== undefined &&
            mutation.baseRevision < hostDraft.revision &&
            (mutation.updatedAt ?? 0) < hostDraft.updatedAt,
          );
          if (stale) {
            return { applied: false, draft: hostDraft, revision: hostDraft!.revision };
          }
          hostDraft = null;
          return { applied: true, draft: null, revision: 5, clearedAt: mutation.updatedAt ?? Date.now() };
        }
        return { applied: true, draft: hostDraft, revision: hostDraft?.revision ?? 4 };
      });

      const bridge = createBridge({
        isKnownLocalSession: () => mode !== 'awaiting-legacy-ownership',
        resolveRemoteSessionDeviceId: (sid: string) => (sid === sessionKey ? resolvedRemote : null),
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);

      resolvedRemote = targetDeviceId;
      await bridge.pushClear(sessionKey, 'sent');

      expect(clearMutations).toHaveLength(1);
      if (expectsBaseline) {
        expect(clearMutations[0]).toEqual(expect.objectContaining({
          op: 'clear',
          sessionKey,
          reason: 'sent',
          baseRevision: 3,
        }));
        expect(hostDraft?.text).toBe('newer concurrent remote edit');
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('newer concurrent remote edit');
      } else {
        expect(clearMutations[0]).toEqual(expect.objectContaining({
          op: 'clear',
          sessionKey,
          reason: 'sent',
        }));
        expect(clearMutations[0]?.baseRevision).toBeUndefined();
        expect(hostDraft).toBeNull();
      }
    },
  );

  it.each([
    ['matching-device', 'remote-host-1', true],
    ['other-device', 'remote-host-2', false],
  ] as const)(
    'preserves matching deferred snapshot pendingRemovedAttachmentIds across direct remote pushText before resume: %s',
    async (mode, snapshotDeviceId, expectsRemoval) => {
      const targetDeviceId = 'remote-host-1';
      const sessionKey = `deferred-direct-text-removal-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now() - 1000;
      const removedAttachment = { ...hostImage(), id: 'removed-before-restart' };
      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: snapshotDeviceId,
        sessionKey,
        text: plainTextToComposerDocument('before restart'),
        updatedAt: savedAt,
        revision: 3,
        pendingRemovedAttachmentIds: [removedAttachment.id],
      })).toBe(true);

      let resolvedRemote: string | null = null;
      const seenMutations: ComposerDraftMutation[] = [];
      let hostRevision = 3;
      let hostAttachments: ComposerDraftAttachment[] = [removedAttachment];
      let hostText = 'before restart';
      let failSetTextOnce = true;

      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return {
            sessionKey,
            revision: hostRevision,
            draft: {
              sessionKey,
              text: hostText,
              attachments: [...hostAttachments],
              revision: hostRevision,
              updatedAt: Date.now(),
            },
          };
        }
        const mutation = args[0] as ComposerDraftMutation;
        seenMutations.push(mutation);
        if (mutation.op === 'setText') {
          if (failSetTextOnce) {
            failSetTextOnce = false;
            throw new Error('[NOT_CONNECTED] offline');
          }
          hostRevision += 1;
          hostText = mutation.text;
          return {
            applied: true,
            revision: hostRevision,
            draft: {
              sessionKey,
              text: hostText,
              ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: hostText } : {}),
              attachments: [...hostAttachments],
              revision: hostRevision,
              updatedAt: mutation.updatedAt ?? Date.now(),
            },
          };
        }
        if (mutation.op === 'removeAttachment') {
          hostRevision += 1;
          hostAttachments = hostAttachments.filter((att) => att.id !== mutation.attachmentId);
          return {
            applied: true,
            revision: hostRevision,
            draft: {
              sessionKey,
              text: hostText,
              attachments: [...hostAttachments],
              revision: hostRevision,
              updatedAt: mutation.updatedAt ?? Date.now(),
            },
          };
        }
        return { applied: true, draft: null, revision: hostRevision };
      });

      const bridge = createBridge({
        isKnownLocalSession: () => true,
        resolveRemoteSessionDeviceId: (sid: string) => (sid === sessionKey ? resolvedRemote : null),
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);

      resolvedRemote = targetDeviceId;
      await bridge.pushText(sessionKey, plainTextToComposerDocument('edited after restart'));

      const persistedAfterPush = readPersistedRemoteComposerDrafts(ownerPrefix).find(
        (entry) => entry.localKey === sessionKey,
      );
      expect(persistedAfterPush?.snapshot.pendingRemovedAttachmentIds).toEqual(
        expectsRemoval ? [removedAttachment.id] : undefined,
      );
      expect(persistedAfterPush?.snapshot.revision).toBe(expectsRemoval ? 3 : 0);

      await bridge.syncRemoteDraft(targetDeviceId, sessionKey);

      const removeCalls = seenMutations.filter((mutation) => mutation.op === 'removeAttachment');
      if (expectsRemoval) {
        expect(removeCalls).toEqual([
          expect.objectContaining({ op: 'removeAttachment', sessionKey, attachmentId: removedAttachment.id }),
        ]);
        expect(hostAttachments).toEqual([]);
        expect(activeAttachments.get(sessionKey) ?? []).toEqual([]);
      } else {
        expect(removeCalls).toEqual([]);
        expect(hostAttachments.map((att) => att.id)).toEqual([removedAttachment.id]);
        expect(activeAttachments.get(sessionKey)?.map((att) => att.id)).toEqual([removedAttachment.id]);
      }
      expect(hostText).toBe('edited after restart');
    },
  );

  it.each([
    'newer-host-cold-start',
    'newer-host-deferred-ownership',
    'newer-host-reconnect',
    'older-host-merge',
  ] as const)(
    'arbitrates marked replays against non-empty Host text: %s',
    async (mode) => {
      const sessionKey = `marked-replay-non-empty-host-${mode}`;
      const fallbackText = await seedMissingHandlerDraft(sessionKey);
      const [seededReplay] = readMissingHostDrafts(ownerPrefix);
      expect(seededReplay?.sessionId).toBe(sessionKey);
      const replayAt = seededReplay!.updatedAt;
      const file = hostImage();

      const hostIsNewer = mode !== 'older-host-merge';
      let hostRevision = 3;
      let hostTextCursor = {
        revision: hostRevision,
        updatedAt: hostIsNewer ? replayAt + 1000 : replayAt - 1000,
      };
      const peerDoc = plainTextToComposerDocument('peer body B');
      let hostDraft: ComposerDraftRecord = {
        sessionKey,
        text: 'peer body B',
        richDoc: peerDoc,
        richDocText: 'peer body B',
        attachments: [file],
        revision: hostRevision,
        updatedAt: replayAt + 1000,
      };
      const seenSetText: ComposerDraftMutation[] = [];

      localList.mockImplementation(async () => ({
        revision: hostRevision,
        drafts: [hostDraft],
        clearedBySessionKey: {},
      }));
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'setText' && mutation.sessionKey === sessionKey) {
          seenSetText.push(mutation);
          const incomingAt = mutation.updatedAt ?? Date.now();
          const baseOk = mutation.baseRevision === undefined || mutation.baseRevision >= hostTextCursor.revision;
          if (!baseOk && incomingAt < hostTextCursor.updatedAt) {
            return { applied: false, revision: hostDraft.revision, draft: hostDraft };
          }
          hostRevision += 1;
          hostTextCursor = { revision: hostRevision, updatedAt: Math.max(hostTextCursor.updatedAt, incomingAt) };
          hostDraft = {
            ...hostDraft,
            text: mutation.text,
            ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
            revision: hostRevision,
            updatedAt: Math.max(hostDraft.updatedAt, incomingAt),
          };
          return { applied: true, revision: hostRevision, draft: hostDraft };
        }
        return { applied: true, draft: null, revision: hostRevision };
      });

      if (mode === 'newer-host-reconnect') {
        localList.mockRejectedValueOnce(new Error("No handler registered for 'composer-draft:list'"));
        const { bridge, connect, reconnect } = connectableHostBridge({
          isKnownLocalSession: (sid: string) => sid === sessionKey,
          resolveRemoteSessionDeviceId: () => null,
        });
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        connect();
        expect(activeText.get(sessionKey)).toEqual(fallbackText);
        await reconnect(2);
        expect(seenSetText).toHaveLength(1);
        expect(seenSetText[0]).toMatchObject({ op: 'setText', baseRevision: 0, text: 'fallback' });
        expect(activeText.get(sessionKey)).toEqual(peerDoc);
        expect(activeAttachments.get(sessionKey)?.map((item) => item.id)).toEqual([file.id]);
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
        expect(hostDraft.text).toBe('peer body B');
        return;
      }

      let knownLocal = mode !== 'newer-host-deferred-ownership';
      const bridge = createBridge({
        isKnownLocalSession: (sid: string) => knownLocal && sid === sessionKey,
        resolveRemoteSessionDeviceId: () => null,
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);

      if (mode === 'newer-host-deferred-ownership') {
        expect(seenSetText).toHaveLength(0);
        expect(activeText.get(sessionKey)).toEqual(fallbackText);
        knownLocal = true;
        bridge.resumeLegacyDrafts();
        await vi.waitFor(() => {
          expect(seenSetText).toHaveLength(1);
        });
        await vi.waitFor(() => {
          expect(activeText.get(sessionKey)).toEqual(peerDoc);
        });
        expect(activeAttachments.get(sessionKey)?.map((item) => item.id)).toEqual([file.id]);
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
        expect(hostDraft.text).toBe('peer body B');
        return;
      }

      expect(seenSetText).toHaveLength(1);
      expect(seenSetText[0]).toMatchObject({ op: 'setText', baseRevision: 0, text: 'fallback' });
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      expect(activeAttachments.get(sessionKey)?.map((item) => item.id)).toEqual([file.id]);
      if (mode === 'older-host-merge') {
        expect(hostDraft.text).toBe('fallback');
        expect(activeText.get(sessionKey)).toEqual(fallbackText);
      } else {
        expect(hostDraft.text).toBe('peer body B');
        expect(activeText.get(sessionKey)).toEqual(peerDoc);
      }
    },
  );

  it.each(['marked-replay', 'legacy-import'] as const)(
    'rechecks device target before each reconciliation write: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const firstKey = `reconcile-target-first-${mode}`;
      const secondKey = `reconcile-target-second-${mode}`;
      const now = Date.now();
      const firstDoc = plainTextToComposerDocument('first local body');
      const secondDoc = plainTextToComposerDocument('second remote body');
      if (mode === 'marked-replay') {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + firstKey, {
          v: 1,
          text: firstDoc,
          updatedAt: now + 200,
          missingHostHandler: true,
        })).toBe(true);
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + secondKey, {
          v: 1,
          text: secondDoc,
          updatedAt: now + 100,
          missingHostHandler: true,
        })).toBe(true);
      } else {
        expect(writePersistedComposerDraft(ownerPrefix + firstKey, firstDoc, now + 200)).toBe(true);
        expect(writePersistedComposerDraft(ownerPrefix + secondKey, secondDoc, now + 100)).toBe(true);
      }

      const firstFile = { ...hostImage(), id: 'first-file' };
      const secondFile = { ...hostImage(), id: 'second-file' };
      const hostDrafts = new Map<string, ComposerDraftRecord>([
        [firstKey, { sessionKey: firstKey, text: '', attachments: [firstFile], revision: 2, updatedAt: now }],
        [secondKey, { sessionKey: secondKey, text: '', attachments: [secondFile], revision: 2, updatedAt: now }],
      ]);
      let hostRevision = 2;
      const seenSetTextKeys: string[] = [];
      const firstSetTextStarted = Promise.withResolvers<void>();
      const releaseFirstSetText = Promise.withResolvers<void>();

      localList.mockImplementation(async () => ({
        revision: hostRevision,
        drafts: [...hostDrafts.values()],
        clearedBySessionKey: {},
      }));
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'importLegacy') {
          return { applied: false, draft: null, revision: hostRevision };
        }
        if (mutation.op === 'setText') {
          seenSetTextKeys.push(mutation.sessionKey);
          if (mutation.sessionKey === firstKey) {
            firstSetTextStarted.resolve();
            await releaseFirstSetText.promise;
          }
          hostRevision += 1;
          const existing = hostDrafts.get(mutation.sessionKey)!;
          const updated: ComposerDraftRecord = {
            ...existing,
            text: mutation.text,
            ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
            revision: hostRevision,
            updatedAt: Math.max(existing.updatedAt, mutation.updatedAt ?? now),
          };
          hostDrafts.set(mutation.sessionKey, updated);
          return { applied: true, revision: hostRevision, draft: updated };
        }
        return { applied: true, draft: null, revision: hostRevision };
      });

      let secondRemoteDevice: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: (sid: string) => sid === firstKey || (sid === secondKey && secondRemoteDevice === null),
        resolveRemoteSessionDeviceId: (sid: string) => (sid === secondKey ? secondRemoteDevice : null),
      });

      const hydrating = bridge.hydrateOwner(ownerId, ownerPrefix);
      await firstSetTextStarted.promise;
      secondRemoteDevice = 'mac-mini';
      releaseFirstSetText.resolve();
      await hydrating;

      await vi.waitFor(() => {
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toMatchObject([
          {
            localKey: secondKey,
            snapshot: {
              deviceId: 'mac-mini',
              sessionKey: secondKey,
              text: secondDoc,
              dirtyText: true,
            },
          },
        ]);
      });

      expect(seenSetTextKeys).toEqual([firstKey]);
      expect(hostDrafts.get(firstKey)?.text).toBe('first local body');
      expect(hostDrafts.get(secondKey)?.text).toBe('');
      expect(activeText.get(firstKey)).toEqual(firstDoc);
      expect(activeText.get(secondKey)).toEqual(secondDoc);
    },
  );

  it.each([
    'newer-remote-draft',
    'newer-remote-draft-after-offline-restart',
    'older-remote-clear-retry',
  ] as const)(
    'arbitrates recovered remote text with baseRevision 0: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const deviceId = 'mac-mini';
      const sessionKey = `remote-sess-arbitrate-${mode}`;
      const now = Date.now();
      const recoveredUpdatedAt = now - 5_000;
      const recoveredDoc = plainTextToComposerDocument('stale recovered text');
      const newerRemoteDoc = plainTextToComposerDocument('newer remote text');
      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + sessionKey, {
        v: 1,
        text: recoveredDoc,
        updatedAt: recoveredUpdatedAt,
        missingHostHandler: true,
      })).toBe(true);

      let remoteDraft: ComposerDraftRecord | null = mode === 'older-remote-clear-retry'
        ? null
        : {
            sessionKey,
            text: 'newer remote text',
            richDoc: newerRemoteDoc as Record<string, unknown>,
            richDocText: 'newer remote text',
            attachments: [],
            revision: 2,
            updatedAt: now - 1_000,
          };
      let remoteClearedRevision = mode === 'older-remote-clear-retry' ? 3 : undefined;
      const remoteClearedAt = mode === 'older-remote-clear-retry' ? recoveredUpdatedAt - 1_000 : undefined;
      let remoteRevision = remoteDraft?.revision ?? remoteClearedRevision ?? 0;
      const seenSetText: Array<{ baseRevision?: number; text: string; updatedAt?: number }> = [];

      remoteInvoke.mockImplementation(async (_device: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return {
            draft: remoteDraft,
            revision: remoteRevision,
            ...(remoteDraft === null && remoteClearedAt !== undefined ? { clearedAt: remoteClearedAt } : {}),
          };
        }
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
          const mutation = args[0] as ComposerDraftMutation;
          if (mutation.op === 'setText') {
            seenSetText.push({
              baseRevision: mutation.baseRevision,
              text: mutation.text,
              updatedAt: mutation.updatedAt,
            });
            if (remoteDraft) {
              const stale =
                mutation.baseRevision !== undefined &&
                mutation.baseRevision < remoteDraft.revision &&
                (mutation.updatedAt ?? now) < remoteDraft.updatedAt;
              if (stale) {
                return { applied: false, draft: remoteDraft, revision: remoteDraft.revision };
              }
              remoteRevision += 1;
              remoteDraft = {
                ...remoteDraft,
                text: mutation.text,
                ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
                revision: remoteRevision,
                updatedAt: Math.max(remoteDraft.updatedAt, mutation.updatedAt ?? now),
              };
              return { applied: true, draft: remoteDraft, revision: remoteRevision };
            }
            if (remoteClearedRevision !== undefined) {
              const supersededByClear =
                mutation.baseRevision !== undefined
                  ? mutation.baseRevision < remoteClearedRevision
                  : remoteClearedAt !== undefined &&
                    mutation.updatedAt !== undefined &&
                    mutation.updatedAt <= remoteClearedAt;
              if (supersededByClear) {
                return {
                  applied: false,
                  draft: null,
                  revision: remoteClearedRevision,
                  ...(remoteClearedAt !== undefined ? { clearedAt: remoteClearedAt } : {}),
                };
              }
            }
            remoteRevision += 1;
            remoteClearedRevision = undefined;
            remoteDraft = {
              sessionKey,
              text: mutation.text,
              ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
              attachments: [],
              revision: remoteRevision,
              updatedAt: mutation.updatedAt ?? now,
            };
            return { applied: true, draft: remoteDraft, revision: remoteRevision };
          }
        }
        return { applied: false, draft: remoteDraft, revision: remoteRevision };
      });

      const firstBridge = createBridge({
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? deviceId : null),
      });
      await firstBridge.hydrateOwner(ownerId, ownerPrefix);

      let activeBridge = firstBridge;
      if (mode === 'newer-remote-draft-after-offline-restart') {
        firstBridge.resetForTest();
        bridges.delete(firstBridge);
        activeText.clear();
        activeBridge = createBridge({
          resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? deviceId : null),
        });
        await activeBridge.hydrateOwner(ownerId, ownerPrefix);
      }

      await activeBridge.syncRemoteDraft(deviceId, sessionKey);

      if (mode === 'older-remote-clear-retry') {
        expect(seenSetText.map((item) => item.baseRevision)).toEqual([0, 3]);
        expect(remoteDraft?.text).toBe('stale recovered text');
        expect(activeText.get(sessionKey)).toEqual(recoveredDoc);
      } else {
        expect(seenSetText).toEqual([
          { baseRevision: 0, text: 'stale recovered text', updatedAt: recoveredUpdatedAt },
        ]);
        expect(remoteDraft?.text).toBe('newer remote text');
        expect(activeText.get(sessionKey)).toEqual(newerRemoteDoc);
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toMatchObject([
          {
            localKey: sessionKey,
            snapshot: {
              deviceId,
              sessionKey,
              revision: 2,
              text: newerRemoteDoc,
            },
          },
        ]);
      }
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
    },
  );

  it.each(['attachment-only-push', 'empty-host'] as const)(
    'preserves pending replay edits when ownership resolves locally under quota: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `local-pending-replay-quota-${mode}`;
      const scoped = ownerPrefix + sessionKey;
      const now = Date.now();
      const oldReplayDoc = plainTextToComposerDocument('old replay text');
      const newEditDoc = plainTextToComposerDocument('new unsent edit');
      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, scoped, {
        v: 1,
        text: oldReplayDoc,
        updatedAt: now - 5_000,
        missingHostHandler: true,
      })).toBe(true);

      const file = { ...hostImage(), id: 'att-push-1' };
      let hostRevision = mode === 'attachment-only-push' ? 1 : 0;
      let hostDraft: ComposerDraftRecord | null = mode === 'attachment-only-push'
        ? {
            sessionKey,
            text: '',
            attachments: [],
            revision: 1,
            updatedAt: now - 4_000,
          }
        : null;
      let failLocalSetText = true;
      const seenSetText: Array<{ baseRevision?: number; text: string }> = [];

      localList.mockImplementation(async () => ({
        revision: hostRevision,
        drafts: hostDraft ? [hostDraft] : [],
        clearedBySessionKey: {},
      }));
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'importLegacy') {
          let changed = false;
          for (const entry of mutation.entries) {
            if (entry.sessionKey !== sessionKey || hostDraft) continue;
            hostRevision += 1;
            hostDraft = {
              sessionKey,
              text: entry.text,
              ...(entry.richDoc ? { richDoc: entry.richDoc, richDocText: entry.text } : {}),
              attachments: [],
              revision: hostRevision,
              updatedAt: entry.updatedAt,
            };
            changed = true;
          }
          return { applied: changed, draft: null, revision: hostRevision };
        }
        if (mutation.op === 'setText') {
          if (failLocalSetText) {
            throw new Error("No handler registered for 'composer-draft:mutate'");
          }
          seenSetText.push({ baseRevision: mutation.baseRevision, text: mutation.text });
          hostRevision += 1;
          hostDraft = {
            sessionKey,
            text: mutation.text,
            ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
            attachments: hostDraft?.attachments ?? [],
            revision: hostRevision,
            updatedAt: Math.max(hostDraft?.updatedAt ?? 0, mutation.updatedAt ?? now),
          };
          return { applied: true, draft: hostDraft, revision: hostRevision };
        }
        return { applied: true, draft: hostDraft, revision: hostRevision };
      });

      let knownLocal = false;
      const bridge = createBridge({
        isKnownLocalSession: (sid) => knownLocal && sid === sessionKey,
        resolveRemoteSessionDeviceId: () => null,
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);

      const originalSetItem = Storage.prototype.setItem;
      const quotaSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
        if (key === 'cindy.localComposerDraftReplay.v1:' + scoped) {
          throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
        }
        originalSetItem.call(this, key, value);
      });
      try {
        activeText.set(sessionKey, newEditDoc);
        bridge.stageLocalTextEdit(sessionKey, newEditDoc);
        await bridge.pushText(sessionKey, newEditDoc);
      } finally {
        quotaSpy.mockRestore();
      }

      if (mode === 'attachment-only-push') {
        hostRevision = 2;
        hostDraft = {
          sessionKey,
          text: '',
          attachments: [file],
          revision: 2,
          updatedAt: now - 1_000,
        };
        localPushCb?.(
          {
            sessionKey,
            op: 'addAttachment',
            draft: hostDraft,
            revision: 2,
            updatedAt: hostDraft.updatedAt,
          },
          { dataOwnerId: ownerId, ownerGeneration: 1 },
        );
      }

      failLocalSetText = false;
      knownLocal = true;
      bridge.resumeLegacyDrafts();

      await vi.waitFor(() => {
        expect(hostDraft?.text).toBe('new unsent edit');
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      });
      expect(activeText.get(sessionKey)).toEqual(newEditDoc);
      if (mode === 'attachment-only-push') {
        expect(seenSetText).toEqual([{ baseRevision: 0, text: 'new unsent edit' }]);
        expect(activeAttachments.get(sessionKey)?.map((item) => item.id)).toEqual([file.id]);
        expect(hostDraft?.attachments.map((item) => item.id)).toEqual([file.id]);
      }
    },
  );

  it.each([
    'direct-text',
    'direct-clear',
    'deferred-get-then-flush',
    'deferred-get-then-offline-restart',
  ] as const)(
    'preserves recovery baseRevision 0 after a deferred remote GET of a newer draft: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const deviceId = 'mac-mini';
      const sessionKey = `remote-deferred-get-recovery-${mode}`;
      const now = Date.now();
      const recoveredUpdatedAt = now - 5_000;
      const recoveredDoc = plainTextToComposerDocument('stale deferred recovery text');
      const newerRemoteDoc = plainTextToComposerDocument('newer remote draft text');
      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + sessionKey, {
        v: 1,
        text: recoveredDoc,
        updatedAt: recoveredUpdatedAt,
        missingHostHandler: true,
      })).toBe(true);

      let remoteDraft: ComposerDraftRecord = {
        sessionKey,
        text: 'newer remote draft text',
        richDoc: newerRemoteDoc as Record<string, unknown>,
        richDocText: 'newer remote draft text',
        attachments: [],
        revision: 5,
        updatedAt: now - 1_000,
      };
      let remoteRevision = remoteDraft.revision;
      let allowMutate = mode === 'deferred-get-then-flush';
      const seenSetText: Array<{ baseRevision?: number; text: string; updatedAt?: number }> = [];

      remoteInvoke.mockImplementation(async (_device: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return {
            draft: remoteDraft,
            revision: remoteRevision,
          };
        }
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
          if (!allowMutate) {
            throw new Error('Peer offline');
          }
          const mutation = args[0] as ComposerDraftMutation;
          if (mutation.op === 'setText') {
            seenSetText.push({
              baseRevision: mutation.baseRevision,
              text: mutation.text,
              updatedAt: mutation.updatedAt,
            });
            const stale =
              mutation.baseRevision !== undefined &&
              mutation.baseRevision < remoteDraft.revision &&
              (mutation.updatedAt ?? now) < remoteDraft.updatedAt;
            if (stale) {
              return { applied: false, draft: remoteDraft, revision: remoteDraft.revision };
            }
            remoteRevision += 1;
            remoteDraft = {
              ...remoteDraft,
              text: mutation.text,
              ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
              revision: remoteRevision,
              updatedAt: Math.max(remoteDraft.updatedAt, mutation.updatedAt ?? now),
            };
            return { applied: true, draft: remoteDraft, revision: remoteRevision };
          }
        }
        return { applied: false, draft: remoteDraft, revision: remoteRevision };
      });

      let resolvedRemote: string | null = null;
      const firstBridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemote : null),
      });
      await firstBridge.hydrateOwner(ownerId, ownerPrefix);
      await firstBridge.syncRemoteDraft(deviceId, sessionKey);

      resolvedRemote = deviceId;
      if (mode === 'direct-text' || mode === 'direct-clear') {
        if (mode === 'direct-text') {
          await firstBridge.pushText(sessionKey, plainTextToComposerDocument('direct edit'));
        } else {
          await firstBridge.pushClear(sessionKey, 'manual');
        }
        expect(remoteInvoke).toHaveBeenLastCalledWith(deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [
          expect.objectContaining({ op: mode === 'direct-text' ? 'setText' : 'clear', baseRevision: 0 }),
        ]);
        return;
      }
      firstBridge.resumeLegacyDrafts();

      let activeBridge = firstBridge;
      if (mode === 'deferred-get-then-offline-restart') {
        await firstBridge.syncRemoteDraft(deviceId, sessionKey);
        firstBridge.resetForTest();
        bridges.delete(firstBridge);
        activeText.clear();
        allowMutate = true;
        activeBridge = createBridge({
          isKnownLocalSession: () => false,
          resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? deviceId : null),
        });
        await activeBridge.hydrateOwner(ownerId, ownerPrefix);
      }

      await activeBridge.syncRemoteDraft(deviceId, sessionKey);
      await vi.waitFor(() => {
        expect(seenSetText).toEqual([
          { baseRevision: 0, text: 'stale deferred recovery text', updatedAt: recoveredUpdatedAt },
        ]);
      });
      expect(remoteDraft.text).toBe('newer remote draft text');
      expect(activeText.get(sessionKey)).toEqual(newerRemoteDoc);
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toMatchObject([
        {
          localKey: sessionKey,
          snapshot: {
            deviceId,
            sessionKey,
            revision: 5,
            text: newerRemoteDoc,
          },
        },
      ]);
    },
  );

  it.each(['push-text', 'reconcile'] as const)(
    'guards waiting local clears with baseRevision 0 after null-draft write rejections: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `null-draft-reject-waiting-clear-${mode}`;
      const key = ownerPrefix + sessionKey;
      const baseNow = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 100);
      try {
        const peerDoc = plainTextToComposerDocument('peer newer after tombstone');
        const peerDraft: ComposerDraftRecord = {
          sessionKey,
          text: 'peer newer after tombstone',
          richDoc: peerDoc,
          richDocText: 'peer newer after tombstone',
          attachments: [],
          revision: 4,
          updatedAt: baseNow + 500,
        };
        const file = hostImage();
        const attachmentOnlyDraft: ComposerDraftRecord = {
          sessionKey,
          text: '',
          attachments: [file],
          revision: 1,
          updatedAt: baseNow,
        };
        if (mode === 'reconcile') {
          expect(writePersistedComposerDraft(key, plainTextToComposerDocument('legacy body'), baseNow - 1_000)).toBe(true);
        }

        let hostDraft: ComposerDraftRecord | null = null;
        let hostRevision = 3;
        let releaseList!: () => void;
        if (mode === 'push-text') {
          localList.mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                releaseList = () =>
                  resolve({
                    revision: hostRevision,
                    drafts: hostDraft ? [hostDraft] : [],
                    clearedBySessionKey: {},
                  });
              }),
          );
        } else {
          localList.mockImplementation(async () => ({
            revision: 1,
            drafts: [attachmentOnlyDraft],
            clearedBySessionKey: {},
          }));
        }

        let resolveSetText!: () => void;
        const seenMutations: ComposerDraftMutation[] = [];
        localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
          seenMutations.push(mutation);
          if (mutation.op === 'importLegacy') {
            return { applied: false, draft: null, revision: 1 };
          }
          if (mutation.op === 'setText') {
            return await new Promise<ComposerDraftMutateResult>((resolve) => {
              resolveSetText = () => {
                hostDraft = peerDraft;
                hostRevision = peerDraft.revision;
                resolve({
                  applied: false,
                  draft: null,
                  revision: 3,
                  clearedAt: baseNow + 150,
                });
              };
            });
          }
          if (mutation.op === 'clear') {
            const incomingAt = mutation.updatedAt ?? baseNow + 200;
            if (hostDraft) {
              const baseOk = mutation.baseRevision === undefined || mutation.baseRevision >= hostDraft.revision;
              if (!baseOk && incomingAt < hostDraft.updatedAt) {
                return { applied: false, revision: hostDraft.revision, draft: hostDraft };
              }
            }
            hostRevision += 1;
            hostDraft = null;
            return { applied: true, revision: hostRevision, draft: null, clearedAt: incomingAt };
          }
          return { applied: true, draft: hostDraft, revision: hostRevision };
        });

        const bridge = createBridge({
          isKnownLocalSession: (sid) => sid === sessionKey,
          resolveRemoteSessionDeviceId: () => null,
        });
        const hydrating = bridge.hydrateOwner(ownerId, ownerPrefix);

        let writing: Promise<void> | undefined;
        if (mode === 'push-text') {
          const localEdit = plainTextToComposerDocument('stale cold-start edit');
          activeText.set(sessionKey, localEdit);
          bridge.stageLocalTextEdit(sessionKey, localEdit);
          writing = bridge.pushText(sessionKey, localEdit);
        }

        await vi.waitFor(() => {
          expect(seenMutations.some((item) => item.op === 'setText')).toBe(true);
        });

        nowSpy.mockReturnValue(baseNow + 200);
        activeText.delete(sessionKey);
        const clearing = bridge.pushClear(sessionKey, 'manual');
        await Promise.resolve();
        expect(seenMutations.some((item) => item.op === 'clear')).toBe(false);

        resolveSetText();
        if (mode === 'push-text') {
          await Promise.all([writing, clearing]);
          releaseList();
          await hydrating;
        } else {
          await Promise.all([hydrating, clearing]);
        }

        const clearMutation = seenMutations.find((item) => item.op === 'clear');
        expect(clearMutation).toMatchObject({ op: 'clear', baseRevision: 0, reason: 'manual' });
        expect(hostDraft).toEqual(peerDraft);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('peer newer after tombstone');
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each([
    'replay-restart-newer-remote',
    'replay-restart-older-remote',
    'quota-fallback-restart-newer-remote',
    'direct-push-text-handoff-newer-remote',
  ] as const)(
    'guards recovered remote clears from revision-0 deferred snapshots with baseRevision 0: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const deviceId = 'mac-mini';
      const sessionKey = `deferred-rev0-clear-${mode}`;
      const key = ownerPrefix + sessionKey;
      const baseNow = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
      try {
        expect(writePersistedRemoteComposerDraft(key, {
          v: 1,
          deviceId,
          sessionKey,
          revision: 0,
          updatedAt: baseNow - 5_000,
          text: plainTextToComposerDocument('offline remote draft'),
          dirtyText: true,
        })).toBe(true);

        localMutate.mockResolvedValue({ applied: true, draft: null, revision: 1, clearedAt: baseNow });
        const firstBridge = createBridge({
          isKnownLocalSession: (sid) => sid === sessionKey,
          resolveRemoteSessionDeviceId: () => null,
        });
        await firstBridge.hydrateOwner(ownerId, ownerPrefix);

        const originalSetItem = Storage.prototype.setItem;
        const setItemSpy =
          mode === 'quota-fallback-restart-newer-remote'
            ? vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
                this: Storage,
                storageKey: string,
                value: string,
              ) {
                if (storageKey.includes('localComposerDraftReplay')) {
                  throw new DOMException('Quota exceeded', 'QuotaExceededError');
                }
                return originalSetItem.call(this, storageKey, value);
              })
            : undefined;
        try {
          await firstBridge.pushClear(sessionKey, 'sent');
        } finally {
          setItemSpy?.mockRestore();
        }
        nowSpy.mockReturnValue(baseNow + 2_000);

        firstBridge.resetForTest();
        bridges.delete(firstBridge);
        activeText.clear();

        const laterRemoteText = 'later remote edit from another client';
        const laterRemoteDoc = plainTextToComposerDocument(laterRemoteText);
        let remoteDraft: ComposerDraftRecord | null = {
          sessionKey,
          text: mode === 'replay-restart-older-remote' ? 'stale remote draft' : laterRemoteText,
          richDoc: (
            mode === 'replay-restart-older-remote'
              ? plainTextToComposerDocument('stale remote draft')
              : laterRemoteDoc
          ) as Record<string, unknown>,
          richDocText: mode === 'replay-restart-older-remote' ? 'stale remote draft' : laterRemoteText,
          attachments: [],
          revision: 1,
          updatedAt: mode === 'replay-restart-older-remote' ? baseNow - 4_000 : baseNow + 1_000,
        };
        let remoteRevision = 1;
        const clearMutations: Array<Extract<ComposerDraftMutation, { op: 'clear' }>> = [];

        remoteInvoke.mockImplementation(async (_device: string, channel: string, args: unknown[]) => {
          if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
            return { sessionKey, draft: remoteDraft, revision: remoteRevision };
          }
          if (channel !== COMPOSER_DRAFT_MUTATE_CHANNEL) {
            return { applied: false, draft: remoteDraft, revision: remoteRevision };
          }
          const mutation = args[0] as ComposerDraftMutation;
          if (mutation.op === 'clear') {
            clearMutations.push(mutation);
            const stale = Boolean(
              remoteDraft &&
              mutation.baseRevision !== undefined &&
              mutation.baseRevision < remoteDraft.revision &&
              (mutation.updatedAt ?? 0) < remoteDraft.updatedAt,
            );
            if (stale) {
              return { applied: false, draft: remoteDraft, revision: remoteDraft!.revision };
            }
            remoteRevision += 1;
            remoteDraft = null;
            return { applied: true, draft: null, revision: remoteRevision, clearedAt: mutation.updatedAt ?? baseNow };
          }
          if (mutation.op === 'setText') {
            remoteRevision += 1;
            remoteDraft = {
              sessionKey,
              text: mutation.text,
              ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
              attachments: [],
              revision: remoteRevision,
              updatedAt: Math.max(remoteDraft?.updatedAt ?? 0, mutation.updatedAt ?? baseNow),
            };
            return { applied: true, draft: remoteDraft, revision: remoteRevision };
          }
          return { applied: false, draft: remoteDraft, revision: remoteRevision };
        });

        let resolvedRemote: string | null = null;
        const secondBridge = createBridge({
          isKnownLocalSession: (sid) => sid === sessionKey,
          resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemote : null),
        });
        await secondBridge.hydrateOwner(ownerId, ownerPrefix);

        resolvedRemote = deviceId;
        if (mode === 'direct-push-text-handoff-newer-remote') {
          const newDoc = plainTextToComposerDocument('typed after restart');
          activeText.set(sessionKey, newDoc);
          await secondBridge.pushText(sessionKey, newDoc);
        } else {
          secondBridge.resumeLegacyDrafts();
          await secondBridge.syncRemoteDraft(deviceId, sessionKey);
        }

        await vi.waitFor(() => {
          expect(clearMutations).toHaveLength(1);
        });
        expect(clearMutations[0]).toMatchObject({
          op: 'clear',
          sessionKey,
          reason: 'sent',
          baseRevision: 0,
        });
        if (mode === 'replay-restart-older-remote') {
          expect(remoteDraft).toBeNull();
          expect(activeText.get(sessionKey)).toBeUndefined();
        } else if (mode === 'direct-push-text-handoff-newer-remote') {
          expect(remoteDraft?.text).toBe('typed after restart');
        } else {
          expect(remoteDraft?.text).toBe(laterRemoteText);
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(laterRemoteText);
        }
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each([
    'newer-peer-push',
    'older-peer-push',
    'no-concurrent-push',
  ] as const)(
    'anchors tombstone setText retry on the rejected revision instead of concurrent peer pushes: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const deviceId = 'mac-mini';
      const sessionKey = `tombstone-retry-anchor-${mode}`;
      const key = ownerPrefix + sessionKey;
      const baseNow = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
      try {
        expect(writePersistedRemoteComposerDraft(key, {
          v: 1,
          deviceId,
          sessionKey,
          revision: 0,
          updatedAt: baseNow - 2_000,
          text: plainTextToComposerDocument('recovered offline text'),
          dirtyText: true,
        })).toBe(true);

        const clearRevision = 2;
        const clearedAt = baseNow - 5_000;
        let remoteDraft: ComposerDraftRecord | null = null;
        let remoteRevision = clearRevision;
        const setTextCalls: Array<Extract<ComposerDraftMutation, { op: 'setText' }>> = [];
        let releaseFirstRejection!: () => void;
        let firstCallSeen!: () => void;
        const firstCallPromise = new Promise<void>((resolve) => {
          firstCallSeen = resolve;
        });
        const firstGate = new Promise<void>((resolve) => {
          releaseFirstRejection = resolve;
        });

        remoteInvoke.mockImplementation(async (_device: string, channel: string, args: unknown[]) => {
          if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
            return { sessionKey, draft: remoteDraft, revision: remoteRevision, ...(remoteDraft ? {} : { clearedAt }) };
          }
          if (channel !== COMPOSER_DRAFT_MUTATE_CHANNEL) {
            return { applied: false, draft: remoteDraft, revision: remoteRevision };
          }
          const mutation = args[0] as ComposerDraftMutation;
          if (mutation.op !== 'setText') {
            return { applied: false, draft: remoteDraft, revision: remoteRevision };
          }
          setTextCalls.push(mutation);
          if (setTextCalls.length === 1) {
            firstCallSeen();
            await firstGate;
            return { applied: false, draft: null, revision: clearRevision, clearedAt };
          }
          if (remoteDraft) {
            const stale =
              mutation.baseRevision !== undefined &&
              mutation.baseRevision < remoteDraft.revision &&
              (mutation.updatedAt ?? 0) < remoteDraft.updatedAt;
            if (stale) {
              return { applied: false, draft: remoteDraft, revision: remoteDraft.revision };
            }
          }
          remoteRevision += 1;
          remoteDraft = {
            sessionKey,
            text: mutation.text,
            ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
            attachments: [],
            revision: remoteRevision,
            updatedAt: Math.max(baseNow, mutation.updatedAt ?? baseNow),
          };
          return { applied: true, draft: remoteDraft, revision: remoteRevision };
        });

        const bridge = createBridge({
          resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? deviceId : null),
        });
        await bridge.hydrateOwner(ownerId, ownerPrefix);

        const syncPromise = bridge.syncRemoteDraft(deviceId, sessionKey);
        await firstCallPromise;

        if (mode !== 'no-concurrent-push') {
          const peerText = mode === 'newer-peer-push' ? 'peer newer draft' : 'peer older draft';
          const peerUpdatedAt = mode === 'newer-peer-push' ? baseNow - 1_000 : baseNow - 3_000;
          remoteRevision = 3;
          remoteDraft = {
            sessionKey,
            text: peerText,
            richDoc: plainTextToComposerDocument(peerText) as Record<string, unknown>,
            richDocText: peerText,
            attachments: [],
            revision: remoteRevision,
            updatedAt: peerUpdatedAt,
            sourceDeviceId: 'peer-device',
          };
          remotePushCb?.({
            deviceId,
            channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
            payload: {
              sessionKey,
              op: 'setText',
              draft: remoteDraft,
              revision: remoteRevision,
              updatedAt: peerUpdatedAt,
              sourceDeviceId: 'peer-device',
            },
          });
        }

        releaseFirstRejection();
        await syncPromise;

        expect(setTextCalls).toHaveLength(2);
        expect(setTextCalls[0]).toMatchObject({ op: 'setText', baseRevision: 0, text: 'recovered offline text' });
        expect(setTextCalls[1]).toMatchObject({
          op: 'setText',
          baseRevision: clearRevision,
          text: 'recovered offline text',
        });

        if (mode === 'newer-peer-push') {
          expect(remoteDraft?.text).toBe('peer newer draft');
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('peer newer draft');
        } else {
          expect(remoteDraft?.text).toBe('recovered offline text');
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('recovered offline text');
        }
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each([
    ['push-text', 'throw', false],
    ['push-text', 'null', false],
    ['push-text', 'throw', true],
    ['reconcile', 'throw', false],
    ['reconcile', 'null', false],
  ] as const)(
    'guards waiting local clears with baseRevision 0 when awaited %s settles as %s (overlappingClear=%s)',
    async (mode, settleMode, overlappingClear) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `failed-write-waiting-clear-${mode}-${settleMode}-${overlappingClear}`;
      const key = ownerPrefix + sessionKey;
      const baseNow = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 100);
      try {
        const peerDoc = plainTextToComposerDocument('peer newer after failed write');
        const peerDraft: ComposerDraftRecord = {
          sessionKey,
          text: 'peer newer after failed write',
          richDoc: peerDoc,
          richDocText: 'peer newer after failed write',
          attachments: [],
          revision: 4,
          updatedAt: baseNow + 500,
        };
        const file = hostImage();
        const attachmentOnlyDraft: ComposerDraftRecord = {
          sessionKey,
          text: '',
          attachments: [file],
          revision: 1,
          updatedAt: baseNow,
        };
        if (mode === 'reconcile') {
          expect(writePersistedComposerDraft(key, plainTextToComposerDocument('legacy body'), baseNow - 1_000)).toBe(true);
        }

        let hostDraft: ComposerDraftRecord | null = null;
        let hostRevision = 3;
        let releaseList!: () => void;
        if (mode === 'push-text') {
          localList.mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                releaseList = () =>
                  resolve({
                    revision: hostRevision,
                    drafts: hostDraft ? [hostDraft] : [],
                    clearedBySessionKey: {},
                  });
              }),
          );
        } else {
          localList.mockImplementation(async () => ({
            revision: 1,
            drafts: [attachmentOnlyDraft],
            clearedBySessionKey: {},
          }));
        }

        let settleSetText!: () => void;
        let releaseFirstClear: (() => void) | undefined;
        const seenMutations: ComposerDraftMutation[] = [];
        localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
          seenMutations.push(mutation);
          if (mutation.op === 'importLegacy') {
            return { applied: false, draft: null, revision: 1 };
          }
          if (mutation.op === 'setText') {
            return await new Promise<ComposerDraftMutateResult | null>((resolve, reject) => {
              settleSetText = () => {
                hostDraft = peerDraft;
                hostRevision = peerDraft.revision;
                if (settleMode === 'throw') {
                  reject(new Error('transient setText ipc error'));
                } else {
                  resolve(null);
                }
              };
            });
          }
          if (mutation.op === 'clear') {
            const incomingAt = mutation.updatedAt ?? baseNow + 200;
            const respond = () => {
              if (hostDraft) {
                const baseOk = mutation.baseRevision === undefined || mutation.baseRevision >= hostDraft.revision;
                if (!baseOk && incomingAt < hostDraft.updatedAt) {
                  return { applied: false, revision: hostDraft.revision, draft: hostDraft };
                }
              }
              hostRevision += 1;
              hostDraft = null;
              return { applied: true, revision: hostRevision, draft: null, clearedAt: incomingAt };
            };
            if (overlappingClear && !releaseFirstClear) {
              return await new Promise<ComposerDraftMutateResult>((resolve) => {
                releaseFirstClear = () => resolve(respond());
              });
            }
            return respond();
          }
          return { applied: true, draft: hostDraft, revision: hostRevision };
        });

        const bridge = createBridge({
          isKnownLocalSession: (sid) => sid === sessionKey,
          resolveRemoteSessionDeviceId: () => null,
        });
        const hydrating = bridge.hydrateOwner(ownerId, ownerPrefix);

        let writing: Promise<void> | undefined;
        if (mode === 'push-text') {
          const localEdit = plainTextToComposerDocument('stale cold-start edit');
          activeText.set(sessionKey, localEdit);
          bridge.stageLocalTextEdit(sessionKey, localEdit);
          writing = bridge.pushText(sessionKey, localEdit);
        }

        await vi.waitFor(() => {
          expect(seenMutations.some((item) => item.op === 'setText')).toBe(true);
        });

        nowSpy.mockReturnValue(baseNow + 200);
        activeText.delete(sessionKey);
        const clearing = bridge.pushClear(sessionKey, 'manual');
        await Promise.resolve();
        expect(seenMutations.some((item) => item.op === 'clear')).toBe(false);

        settleSetText();
        let secondClearing: Promise<void> | undefined;
        if (overlappingClear) {
          await vi.waitFor(() => {
            expect(releaseFirstClear).toBeDefined();
          });
          nowSpy.mockReturnValue(baseNow + 250);
          secondClearing = bridge.pushClear(sessionKey, 'sent');
          await vi.waitFor(() => {
            expect(seenMutations.filter((item) => item.op === 'clear')).toHaveLength(2);
          });
          releaseFirstClear?.();
        }

        if (mode === 'push-text') {
          await Promise.all([writing, clearing, secondClearing]);
          releaseList();
          await hydrating;
        } else {
          await Promise.all([hydrating, clearing, secondClearing]);
        }

        const clearMutations = seenMutations.filter((item) => item.op === 'clear');
        expect(clearMutations).toHaveLength(overlappingClear ? 2 : 1);
        for (const clearMutation of clearMutations) {
          expect(clearMutation).toMatchObject({ op: 'clear', baseRevision: 0 });
        }
        expect(hostDraft).toEqual(peerDraft);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('peer newer after failed write');
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each(['clear', 'set-text'] as const)(
    'retires original future-dated marked replay after quota-rejected edit and missing-handler importLegacy fallback: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `future-replay-unsaved-fallback-${mode}`;
      const scoped = ownerPrefix + sessionKey;
      const baseNow = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
      try {
        const originalReplayDoc = plainTextToComposerDocument('future original replay');
        const unsavedEditDoc = plainTextToComposerDocument('unsaved replacement under quota');
        const finalEditDoc = plainTextToComposerDocument('final acknowledged edit');
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, scoped, {
          v: 1,
          text: originalReplayDoc,
          updatedAt: baseNow + 60_000,
          missingHostHandler: true,
        })).toBe(true);

        let hostRevision = 0;
        let hostDraft: ComposerDraftRecord | null = null;
        let clearedAtOnHost: number | undefined;
        let failMutationsWithMissingHandler = true;

        localList.mockImplementation(async () => ({
          revision: hostRevision,
          drafts: hostDraft ? [hostDraft] : [],
          clearedBySessionKey: clearedAtOnHost !== undefined ? { [sessionKey]: clearedAtOnHost } : {},
        }));
        localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
          if (failMutationsWithMissingHandler) {
            throw new Error("No handler registered for 'composer-draft:mutate'");
          }
          if (mutation.op === 'clear') {
            hostRevision += 1;
            hostDraft = null;
            clearedAtOnHost = mutation.updatedAt ?? Date.now();
            return { applied: true, revision: hostRevision, draft: null, clearedAt: clearedAtOnHost };
          }
          if (mutation.op === 'setText') {
            hostRevision += 1;
            hostDraft = {
              sessionKey,
              text: mutation.text,
              ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
              attachments: [],
              revision: hostRevision,
              updatedAt: mutation.updatedAt ?? Date.now(),
            };
            return { applied: true, revision: hostRevision, draft: hostDraft };
          }
          return { applied: false, revision: hostRevision, draft: hostDraft };
        });

        let knownLocal = false;
        const options = {
          isKnownLocalSession: (sid: string) => knownLocal && sid === sessionKey,
          resolveRemoteSessionDeviceId: () => null,
        };
        const bridge = createBridge(options);
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('future original replay');

        const originalSetItem = Storage.prototype.setItem;
        const quotaSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
          if (key === 'cindy.localComposerDraftReplay.v1:' + scoped) {
            throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
          }
          originalSetItem.call(this, key, value);
        });
        try {
          activeText.set(sessionKey, unsavedEditDoc);
          bridge.stageLocalTextEdit(sessionKey, unsavedEditDoc);
          await bridge.pushText(sessionKey, unsavedEditDoc);
        } finally {
          quotaSpy.mockRestore();
        }

        knownLocal = true;
        bridge.resumeLegacyDrafts();
        await vi.waitFor(() => {
          expect(localMutate).toHaveBeenCalledWith(
            expect.objectContaining({
              op: 'importLegacy',
              entries: [expect.objectContaining({ sessionKey, text: 'unsaved replacement under quota' })],
            }),
            { dataOwnerId: ownerId, ownerGeneration: 1 },
          );
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(readMissingHostDrafts(ownerPrefix)).toEqual([
          expect.objectContaining({ sessionId: sessionKey, updatedAt: baseNow + 60_000 }),
        ]);

        failMutationsWithMissingHandler = false;
        nowSpy.mockReturnValue(baseNow + 1_000);
        if (mode === 'clear') {
          activeText.delete(sessionKey);
          await bridge.pushClear(sessionKey, 'manual');
        } else {
          activeText.set(sessionKey, finalEditDoc);
          bridge.stageLocalTextEdit(sessionKey, finalEditDoc);
          await bridge.pushText(sessionKey, finalEditDoc);
        }

        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);

        bridge.resetForTest();
        activeText.clear();
        const restarted = createBridge(options);
        await restarted.hydrateOwner(ownerId, ownerPrefix);
        if (mode === 'clear') {
          expect(activeText.get(sessionKey)).toBeUndefined();
        } else {
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('final acknowledged edit');
        }
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each(['missing-handler', 'transient-error', 'acknowledged-later'] as const)(
    'keeps last durable replay when quota-rejected replacement fails importLegacy against attachment-only Host record: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `keep-durable-replay-failed-import-${mode}`;
      const scoped = ownerPrefix + sessionKey;
      const now = Date.now();
      const savedReplayDoc = plainTextToComposerDocument('saved replay body');
      const unsavedReplacementDoc = plainTextToComposerDocument('unsaved replacement body');
      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, scoped, {
        v: 1,
        text: savedReplayDoc,
        updatedAt: now - 5_000,
        missingHostHandler: true,
      })).toBe(true);

      const file = { ...hostImage(), id: `att-durable-${mode}` };
      let hostRevision = 1;
      let hostDraft: ComposerDraftRecord = {
        sessionKey,
        text: '',
        attachments: [],
        revision: 1,
        updatedAt: now - 4_000,
      };
      let failMutations = true;
      let seenSetTextCalls = 0;

      localList.mockImplementation(async () => ({
        revision: hostRevision,
        drafts: [hostDraft],
        clearedBySessionKey: {},
      }));
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (failMutations) {
          throw new Error(
            mode === 'transient-error'
              ? 'temporary host ipc failure'
              : "No handler registered for 'composer-draft:mutate'",
          );
        }
        if (mutation.op === 'importLegacy') {
          return { applied: false, draft: null, revision: hostRevision };
        }
        if (mutation.op === 'setText') {
          seenSetTextCalls += 1;
          hostRevision += 1;
          hostDraft = {
            ...hostDraft,
            text: mutation.text,
            ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
            revision: hostRevision,
            updatedAt: Math.max(hostDraft.updatedAt, mutation.updatedAt ?? now),
          };
          return { applied: true, draft: hostDraft, revision: hostRevision };
        }
        return { applied: true, draft: hostDraft, revision: hostRevision };
      });

      let knownLocal = false;
      const options = {
        isKnownLocalSession: (sid: string) => knownLocal && sid === sessionKey,
        resolveRemoteSessionDeviceId: () => null,
      };
      const bridge = createBridge(options);
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('saved replay body');

      const originalSetItem = Storage.prototype.setItem;
      const quotaSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
        if (key === 'cindy.localComposerDraftReplay.v1:' + scoped) {
          throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
        }
        originalSetItem.call(this, key, value);
      });
      try {
        activeText.set(sessionKey, unsavedReplacementDoc);
        bridge.stageLocalTextEdit(sessionKey, unsavedReplacementDoc);
        await bridge.pushText(sessionKey, unsavedReplacementDoc);
      } finally {
        quotaSpy.mockRestore();
      }

      hostRevision = 2;
      hostDraft = {
        sessionKey,
        text: '',
        attachments: [file],
        revision: 2,
        updatedAt: now - 1_000,
      };

      knownLocal = true;
      bridge.resumeLegacyDrafts();
      await vi.waitFor(() => {
        expect(activeAttachments.get(sessionKey)?.map((item) => item.id)).toEqual([file.id]);
      });

      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('unsaved replacement body');
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([
        expect.objectContaining({ sessionId: sessionKey, text: savedReplayDoc }),
      ]);

      failMutations = false;
      if (mode === 'acknowledged-later') {
        await bridge.pushText(sessionKey, unsavedReplacementDoc);
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
        expect(hostDraft.text).toBe('unsaved replacement body');
        return;
      }

      bridge.resetForTest();
      activeText.clear();
      activeAttachments.clear();
      const restarted = createBridge(options);
      await restarted.hydrateOwner(ownerId, ownerPrefix);

      expect(seenSetTextCalls).toBe(1);
      expect(hostDraft.text).toBe('saved replay body');
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('saved replay body');
      expect(activeAttachments.get(sessionKey)?.map((item) => item.id)).toEqual([file.id]);
      expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
    },
  );

  it.each([
    ['attachment-only', undefined, 0],
    ['explicit-zero', 0, 0],
    ['positive', 2, 2],
    ['other-device', 0, undefined],
  ] as const)(
    'carries the matching text baseline into direct remote pushText before resume: %s',
    async (mode, textBaseRevision, expectedBaseRevision) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `deferred-direct-text-base-${mode}`;
      const deviceId = 'remote-host-1';
      expect(writePersistedRemoteComposerDraft(ownerPrefix + sessionKey, {
        v: 1,
        deviceId: mode === 'other-device' ? 'remote-host-2' : deviceId,
        sessionKey,
        text: mode === 'attachment-only' ? null : plainTextToComposerDocument('previous text'),
        updatedAt: Date.now() - 1000,
        revision: 5,
        ...(textBaseRevision !== undefined ? { textBaseRevision } : {}),
        pendingRemovedAttachmentIds: ['removed-before-restart'],
      })).toBe(true);

      let resolvedRemote: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: () => true,
        resolveRemoteSessionDeviceId: () => resolvedRemote,
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      resolvedRemote = deviceId;
      remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
      await bridge.pushText(sessionKey, plainTextToComposerDocument('new input'));

      expect(remoteInvoke).toHaveBeenCalledTimes(1);
      const [target, channel, [mutation]] = remoteInvoke.mock.calls[0]!;
      expect(target).toBe(deviceId);
      expect(channel).toBe(COMPOSER_DRAFT_MUTATE_CHANNEL);
      expect(mutation).toMatchObject({ op: 'setText', sessionKey, text: 'new input' });
      expect(mutation.baseRevision).toBe(expectedBaseRevision);
    },
  );

  it.each([
    ['cached-local-session', 'remote-host-1', true],
    ['awaiting-legacy-ownership', 'remote-host-1', true],
    ['other-device', 'remote-host-2', false],
  ] as const)(
    'preserves revision zero in direct remote pushClear for deferred dirty snapshots without pendingClear: %s',
    async (mode, snapshotDeviceId, expectsZeroBaseline) => {
      const targetDeviceId = 'remote-host-1';
      const sessionKey = `deferred-zero-rev-direct-clear-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now() - 1000;
      const staleDoc = plainTextToComposerDocument('offline revision zero dirty draft');
      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: snapshotDeviceId,
        sessionKey,
        text: staleDoc,
        dirtyText: true,
        updatedAt: savedAt,
        revision: 0,
      })).toBe(true);
      if (mode === 'awaiting-legacy-ownership') {
        expect(writePersistedComposerDraft(key, staleDoc, savedAt - 100)).toBe(true);
      }

      let resolvedRemote: string | null = null;
      const clearMutations: Array<Extract<ComposerDraftMutation, { op: 'clear' }>> = [];
      let hostDraft: ComposerDraftRecord | null = {
        sessionKey,
        text: 'concurrent peer edit after clear pressed',
        attachments: [],
        revision: 1,
        updatedAt: Date.now() + 60_000,
      };

      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return { sessionKey, draft: hostDraft, revision: hostDraft?.revision ?? 1 };
        }
        const mutation = args[0] as ComposerDraftMutation;
        if (mutation.op === 'clear') {
          clearMutations.push(mutation);
          const stale = Boolean(
            hostDraft &&
            mutation.baseRevision !== undefined &&
            mutation.baseRevision < hostDraft.revision &&
            (mutation.updatedAt ?? 0) < hostDraft.updatedAt,
          );
          if (stale) {
            return { applied: false, draft: hostDraft, revision: hostDraft!.revision };
          }
          hostDraft = null;
          return { applied: true, draft: null, revision: 2, clearedAt: mutation.updatedAt ?? Date.now() };
        }
        return { applied: true, draft: hostDraft, revision: hostDraft?.revision ?? 1 };
      });

      Object.assign(window.electronAPI!, { hostClientMode: true });
      const bridge = createBridge({
        isKnownLocalSession: () => mode !== 'awaiting-legacy-ownership',
        resolveRemoteSessionDeviceId: (sid: string) => (sid === sessionKey ? resolvedRemote : null),
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      await bridge.syncRemoteDraft(targetDeviceId, sessionKey);

      resolvedRemote = targetDeviceId;
      await bridge.pushClear(sessionKey, 'sent');

      expect(clearMutations).toHaveLength(1);
      if (expectsZeroBaseline) {
        expect(clearMutations[0]).toEqual(expect.objectContaining({
          op: 'clear',
          sessionKey,
          reason: 'sent',
          baseRevision: 0,
        }));
        expect(hostDraft?.text).toBe('concurrent peer edit after clear pressed');
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(
          'concurrent peer edit after clear pressed',
        );
      } else {
        expect(clearMutations[0]).toEqual(expect.objectContaining({
          op: 'clear',
          sessionKey,
          reason: 'sent',
        }));
        expect(clearMutations[0]?.baseRevision).toBeUndefined();
        expect(hostDraft).toBeNull();
      }
    },
  );

  it.each([
    ['retyped-same-text-later-timestamp', 'retype-later'],
    ['retyped-same-text-same-millisecond', 'retype-same-ms'],
    ['no-newer-queued-edit', 'stale-only'],
  ] as const)(
    'version-checks queued remote text before retiring a rejected recovery write: %s',
    async (_label, mode) => {
      const targetDeviceId = 'remote-host-1';
      const sessionKey = `remote-recovery-reject-version-${mode}`;
      const key = ownerPrefix + sessionKey;
      const baseNow = Date.now();
      const recoveryUpdatedAt = mode === 'retype-same-ms' ? baseNow : baseNow - 5_000;
      const hostUpdatedAt = baseNow - 2_000;
      const docA = plainTextToComposerDocument('draft A');
      const docB = plainTextToComposerDocument('host newer draft B');
      const docC = plainTextToComposerDocument('intermediate draft C');

      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: targetDeviceId,
        sessionKey,
        text: docA,
        dirtyText: true,
        updatedAt: recoveryUpdatedAt,
        revision: 0,
      })).toBe(true);

      let hostDraft: ComposerDraftRecord = {
        sessionKey,
        text: 'host newer draft B',
        richDoc: docB,
        richDocText: 'host newer draft B',
        attachments: [],
        revision: 2,
        updatedAt: hostUpdatedAt,
      };
      const setTextMutations: Array<Extract<ComposerDraftMutation, { op: 'setText' }>> = [];
      let releaseFirstSetText: ((result: ComposerDraftMutateResult) => void) | null = null;

      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return { sessionKey, draft: hostDraft, revision: hostDraft.revision };
        }
        const mutation = args[0] as ComposerDraftMutation;
        if (mutation.op === 'setText') {
          setTextMutations.push(mutation);
          if (setTextMutations.length === 1) {
            return await new Promise<ComposerDraftMutateResult>((resolve) => {
              releaseFirstSetText = resolve;
            });
          }
          hostDraft = {
            sessionKey,
            text: mutation.text,
            ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
            attachments: [],
            revision: hostDraft.revision + 1,
            updatedAt: Math.max(hostDraft.updatedAt, mutation.updatedAt ?? Date.now()),
          };
          return { applied: true, draft: hostDraft, revision: hostDraft.revision };
        }
        return { applied: true, draft: hostDraft, revision: hostDraft.revision };
      });

      const bridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: (sid: string) => (sid === sessionKey ? targetDeviceId : null),
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('draft A');

      const syncPromise = bridge.syncRemoteDraft(targetDeviceId, sessionKey);
      await vi.waitFor(() => {
        expect(releaseFirstSetText).not.toBeNull();
      });

      if (mode !== 'stale-only') {
        const nowSpy = mode === 'retype-same-ms'
          ? vi.spyOn(Date, 'now').mockReturnValue(recoveryUpdatedAt)
          : vi.spyOn(Date, 'now').mockReturnValue(baseNow + 1_000);
        try {
          activeText.set(sessionKey, docC);
          await bridge.pushText(sessionKey, docC);
          activeText.set(sessionKey, docA);
          await bridge.pushText(sessionKey, docA);
        } finally {
          nowSpy.mockRestore();
        }
      }

      releaseFirstSetText!({
        applied: false,
        draft: hostDraft,
        revision: hostDraft.revision,
      });
      await syncPromise;

      if (mode !== 'stale-only') {
        await vi.waitFor(() => {
          expect(setTextMutations).toHaveLength(2);
        });
        await vi.waitFor(() => {
          expect(hostDraft.revision).toBe(3);
        });
        expect(setTextMutations[1]).toEqual(expect.objectContaining({
          op: 'setText',
          sessionKey,
          text: 'draft A',
          baseRevision: 0,
        }));
        expect(hostDraft.text).toBe('draft A');
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('draft A');
        const persisted = readPersistedRemoteComposerDrafts(ownerPrefix).find((entry) => entry.localKey === sessionKey);
        expect(persisted?.snapshot.revision).toBe(3);
        expect(persisted?.snapshot.dirtyText).toBeUndefined();
        expect(composerDocumentToPlainText(persisted?.snapshot.text ?? null)).toBe('draft A');
      } else {
        expect(setTextMutations).toHaveLength(1);
        expect(hostDraft.text).toBe('host newer draft B');
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('host newer draft B');
        const persisted = readPersistedRemoteComposerDrafts(ownerPrefix).find((entry) => entry.localKey === sessionKey);
        expect(persisted?.snapshot.revision).toBe(2);
        expect(persisted?.snapshot.dirtyText).toBeUndefined();
        expect(composerDocumentToPlainText(persisted?.snapshot.text ?? null)).toBe('host newer draft B');
      }
    },
  );

  it.each([
    'known-local-replay',
    'known-local-legacy-fallback',
    'preserve-newer-other-window',
  ] as const)(
    'includes resolved recoveries in the local staging timestamp floor after clock rollback: %s',
    async (mode) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const sessionKey = `resolved-recovery-clock-floor-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now() + 60_000;
      const rolledBackNow = savedAt - 120_000;
      const originalDoc = plainTextToComposerDocument('restored body before rollback');
      const editedDoc = plainTextToComposerDocument('edited after clock rollback');
      const secondEditDoc = plainTextToComposerDocument('second edit after clock rollback');
      const otherWindowDoc = plainTextToComposerDocument('newer draft from another window');

      if (mode === 'known-local-legacy-fallback') {
        expect(writePersistedComposerDraft(key, originalDoc, savedAt, true)).toBe(true);
      } else {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1,
          text: originalDoc,
          updatedAt: savedAt,
          missingHostHandler: true,
        })).toBe(true);
      }

      const missingErr = new Error("No handler registered for 'composer-draft:list'");
      const mutateMissingErr = new Error("No handler registered for 'composer-draft:mutate'");
      const options = {
        isKnownLocalSession: (sid: string) => sid === sessionKey,
        resolveRemoteSessionDeviceId: () => null,
      };

      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(rolledBackNow);
      try {
        localList.mockRejectedValueOnce(missingErr);
        if (mode === 'known-local-legacy-fallback') {
          localMutate.mockRejectedValueOnce(mutateMissingErr);
        }
        const bridge = createBridge(options);
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        expect(activeText.get(sessionKey)).toEqual(originalDoc);

        if (mode === 'preserve-newer-other-window') {
          expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
            v: 1,
            text: otherWindowDoc,
            updatedAt: savedAt + 10_000,
            missingHostHandler: true,
          })).toBe(true);
        }

        activeText.set(sessionKey, editedDoc);
        bridge.stageLocalTextEdit(sessionKey, editedDoc);
        localMutate.mockRejectedValueOnce(mutateMissingErr);
        await bridge.pushText(sessionKey, editedDoc);

        if (mode === 'known-local-replay') {
          activeText.set(sessionKey, secondEditDoc);
          bridge.stageLocalTextEdit(sessionKey, secondEditDoc);
          localMutate.mockRejectedValueOnce(mutateMissingErr);
          await bridge.pushText(sessionKey, secondEditDoc);
        }

        bridge.resetForTest();
        activeText.clear();
        localList.mockRejectedValueOnce(missingErr);
        if (mode === 'known-local-legacy-fallback') {
          localMutate.mockRejectedValueOnce(mutateMissingErr);
        }
        await createBridge(options).hydrateOwner(ownerId, ownerPrefix);

        if (mode === 'preserve-newer-other-window') {
          expect(activeText.get(sessionKey)).toEqual(otherWindowDoc);
        } else if (mode === 'known-local-replay') {
          expect(activeText.get(sessionKey)).toEqual(secondEditDoc);
        } else {
          expect(activeText.get(sessionKey)).toEqual(editedDoc);
        }
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each([
    'known-local-blank-paragraphs',
    'pending-ownership-minimal-empty',
    'pending-ownership-full-quota',
    'failed-non-empty-retains-fallback',
    'preserve-other-window-replacement',
  ] as const)(
    'retires deleted marked replay when empty staging fails under quota: %s',
    async (mode) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const sessionKey = `empty-staging-quota-retire-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now() - 5_000;
      const originalDoc = plainTextToComposerDocument('restored body to delete');
      const blankParagraphsDoc = {
        type: 'doc',
        content: [
          { type: 'paragraph' },
          { type: 'paragraph' },
          { type: 'paragraph' },
        ],
      };
      const nonEmptyEditDoc = plainTextToComposerDocument('replacement body rejected by quota');
      const otherWindowDoc = plainTextToComposerDocument('other window replacement replay');

      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1,
        text: originalDoc,
        updatedAt: savedAt,
        missingHostHandler: true,
      })).toBe(true);

      const listMissingErr = new Error("No handler registered for 'composer-draft:list'");
      const mutateMissingErr = new Error("No handler registered for 'composer-draft:mutate'");
      const isPendingOwnership = mode === 'pending-ownership-minimal-empty' || mode === 'pending-ownership-full-quota';
      const options = {
        isKnownLocalSession: (sid: string) => (!isPendingOwnership && sid === sessionKey),
        resolveRemoteSessionDeviceId: () => null,
      };

      localList.mockRejectedValueOnce(listMissingErr);
      const bridge = createBridge(options);
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey)).toEqual(originalDoc);

      if (mode === 'preserve-other-window-replacement') {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1,
          text: otherWindowDoc,
          updatedAt: Date.now() + 10_000,
          missingHostHandler: true,
        })).toBe(true);
      }

      const nextDoc = mode === 'failed-non-empty-retains-fallback' ? nonEmptyEditDoc : blankParagraphsDoc;
      const nativeSetItem = Storage.prototype.setItem;
      const quotaSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, storageKey, value) {
        if (storageKey.endsWith(key)) {
          if (mode === 'pending-ownership-minimal-empty' && value.includes('"paragraph"')) {
            throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
          }
          if (mode !== 'pending-ownership-minimal-empty') {
            throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
          }
        }
        return nativeSetItem.call(this, storageKey, value);
      });
      try {
        activeText.set(sessionKey, nextDoc);
        bridge.stageLocalTextEdit(sessionKey, nextDoc);
      } finally {
        quotaSpy.mockRestore();
      }

      localMutate.mockRejectedValueOnce(mutateMissingErr);
      await bridge.pushText(sessionKey, nextDoc);

      const storedAfterEdit = readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey);
      if (mode === 'known-local-blank-paragraphs' || mode === 'pending-ownership-full-quota') {
        expect(storedAfterEdit).toEqual([]);
      } else if (mode === 'pending-ownership-minimal-empty') {
        expect(storedAfterEdit).toHaveLength(1);
        expect(composerDocumentToPlainText(storedAfterEdit[0]!.text)).toBe('');
      } else if (mode === 'failed-non-empty-retains-fallback') {
        expect(storedAfterEdit).toEqual([{ sessionId: sessionKey, text: originalDoc, updatedAt: savedAt }]);
      } else {
        expect(storedAfterEdit).toHaveLength(1);
        expect(storedAfterEdit[0]!.text).toEqual(otherWindowDoc);
      }

      bridge.resetForTest();
      activeText.clear();
      localList.mockRejectedValueOnce(listMissingErr);
      await createBridge(options).hydrateOwner(ownerId, ownerPrefix);

      if (mode === 'failed-non-empty-retains-fallback') {
        expect(activeText.get(sessionKey)).toEqual(originalDoc);
      } else if (mode === 'preserve-other-window-replacement') {
        expect(activeText.get(sessionKey)).toEqual(otherWindowDoc);
      } else {
        expect(activeText.get(sessionKey)).toBeUndefined();
      }
    },
  );

  it.each([
    'pending-replay-delete-preserves-other-window',
    'pending-replay-edit-preserves-other-window',
    'pending-replay-own-edits-succeed',
    'pending-legacy-delete-preserves-other-window',
    'pending-clear-replay-own-edit-succeeds',
    'pending-clear-preserves-other-window',
  ] as const)(
    'guards future replay replacements while ownership is pending: %s',
    async (mode) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const sessionKey = `pending-future-replay-guard-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now() + 60_000;
      const rolledBackNow = savedAt - 120_000;
      const originalDoc = plainTextToComposerDocument('future draft A');
      const otherWindowDoc = plainTextToComposerDocument('other window draft B');
      const editedDoc = plainTextToComposerDocument('window 1 edit 1');
      const secondEditDoc = plainTextToComposerDocument('window 1 edit 2');
      const emptyDoc: JSONContent = { type: 'doc', content: [] };

      if (mode === 'pending-legacy-delete-preserves-other-window') {
        expect(writePersistedComposerDraft(key, originalDoc, savedAt, true)).toBe(true);
      } else if (
        mode === 'pending-clear-replay-own-edit-succeeds' ||
        mode === 'pending-clear-preserves-other-window'
      ) {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1,
          text: emptyDoc,
          updatedAt: savedAt,
          missingHostHandler: true,
          pendingClear: { reason: 'manual', clearedAt: savedAt },
        })).toBe(true);
      } else {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1,
          text: originalDoc,
          updatedAt: savedAt,
          missingHostHandler: true,
        })).toBe(true);
      }

      const listMissingErr = new Error("No handler registered for 'composer-draft:list'");
      const mutateMissingErr = new Error("No handler registered for 'composer-draft:mutate'");
      const options = {
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: () => null,
      };

      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(rolledBackNow);
      try {
        localList.mockRejectedValueOnce(listMissingErr);
        const bridge = createBridge(options);
        await bridge.hydrateOwner(ownerId, ownerPrefix);

        if (
          mode === 'pending-replay-delete-preserves-other-window' ||
          mode === 'pending-replay-edit-preserves-other-window' ||
          mode === 'pending-replay-own-edits-succeed'
        ) {
          expect(activeText.get(sessionKey)).toEqual(originalDoc);
        }

        if (
          mode === 'pending-replay-delete-preserves-other-window' ||
          mode === 'pending-replay-edit-preserves-other-window' ||
          mode === 'pending-clear-preserves-other-window'
        ) {
          expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
            v: 1,
            text: otherWindowDoc,
            updatedAt: savedAt + 1,
            missingHostHandler: true,
          })).toBe(true);
        } else if (mode === 'pending-legacy-delete-preserves-other-window') {
          expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
            v: 1,
            text: otherWindowDoc,
            updatedAt: savedAt + 1,
            missingHostHandler: true,
          })).toBe(true);
        }

        if (mode === 'pending-clear-preserves-other-window') {
          localMutate.mockRejectedValueOnce(mutateMissingErr);
          await bridge.pushClear(sessionKey, 'manual');
        } else if (
          mode === 'pending-replay-delete-preserves-other-window' ||
          mode === 'pending-legacy-delete-preserves-other-window'
        ) {
          activeText.set(sessionKey, emptyDoc);
          bridge.stageLocalTextEdit(sessionKey, emptyDoc);
          localMutate.mockRejectedValueOnce(mutateMissingErr);
          await bridge.pushText(sessionKey, emptyDoc);
        } else if (
          mode === 'pending-replay-edit-preserves-other-window' ||
          mode === 'pending-replay-own-edits-succeed'
        ) {
          activeText.set(sessionKey, editedDoc);
          bridge.stageLocalTextEdit(sessionKey, editedDoc);
          localMutate.mockRejectedValueOnce(mutateMissingErr);
          await bridge.pushText(sessionKey, editedDoc);
          activeText.set(sessionKey, secondEditDoc);
          bridge.stageLocalTextEdit(sessionKey, secondEditDoc);
          localMutate.mockRejectedValueOnce(mutateMissingErr);
          await bridge.pushText(sessionKey, secondEditDoc);
        } else {
          activeText.set(sessionKey, editedDoc);
          bridge.stageLocalTextEdit(sessionKey, editedDoc);
          localMutate.mockRejectedValueOnce(mutateMissingErr);
          await bridge.pushText(sessionKey, editedDoc);
        }

        const storedReplays = readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey);
        if (mode === 'pending-replay-own-edits-succeed') {
          expect(storedReplays).toEqual([
            { sessionId: sessionKey, text: secondEditDoc, updatedAt: savedAt + 2, gestureAt: rolledBackNow },
          ]);
        } else if (mode === 'pending-clear-replay-own-edit-succeeds') {
          expect(storedReplays).toHaveLength(1);
          expect(storedReplays[0]!.text).toEqual(editedDoc);
          expect(storedReplays[0]!.updatedAt).toBe(savedAt + 1);
        } else {
          expect(storedReplays).toEqual([{ sessionId: sessionKey, text: otherWindowDoc, updatedAt: savedAt + 1 }]);
        }

        bridge.resetForTest();
        activeText.clear();
        localList.mockRejectedValueOnce(listMissingErr);
        await createBridge(options).hydrateOwner(ownerId, ownerPrefix);

        if (mode === 'pending-replay-own-edits-succeed') {
          expect(activeText.get(sessionKey)).toEqual(secondEditDoc);
        } else if (mode === 'pending-clear-replay-own-edit-succeeds') {
          expect(activeText.get(sessionKey)).toEqual(editedDoc);
        } else {
          expect(activeText.get(sessionKey)).toEqual(otherWindowDoc);
        }
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each([
    ['push-text-noop-manual', 'manual', true],
    ['push-text-noop-sent', 'sent', true],
    ['push-text-conflicting-draft', 'manual', false],
    ['push-text-mismatched-richdoc', 'manual', false],
    ['reconcile-noop-same-timestamp', 'manual', true],
    ['reconcile-stale-same-text-future-peer', 'manual', false],
  ] as const)(
    'handles %s when baselining a waiting local clear',
    async (scenario, reason, expectCleared) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `waiting-clear-noop-${scenario}`;
      const key = ownerPrefix + sessionKey;
      const baseNow = Date.now();
      const futureAt = baseNow + 60_000;
      const isReconcile = scenario.startsWith('reconcile-');
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 100);
      try {
        const sameDoc = plainTextToComposerDocument('identical draft body');
        const otherDoc = plainTextToComposerDocument('peer conflicting draft');
        const differentRichDoc = {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'identical draft body', marks: [{ type: 'bold' }] }] }],
        };
        const file = hostImage();
        const existingDraft: ComposerDraftRecord =
          scenario === 'push-text-conflicting-draft'
            ? {
                sessionKey,
                text: 'peer conflicting draft',
                richDoc: otherDoc,
                richDocText: 'peer conflicting draft',
                attachments: [],
                revision: 4,
                updatedAt: futureAt,
              }
            : scenario === 'push-text-mismatched-richdoc'
              ? {
                  sessionKey,
                  text: 'identical draft body',
                  richDoc: differentRichDoc,
                  richDocText: 'identical draft body',
                  attachments: [],
                  revision: 4,
                  updatedAt: futureAt,
                }
              : scenario === 'reconcile-stale-same-text-future-peer'
                ? {
                    sessionKey,
                    text: 'identical draft body',
                    richDoc: sameDoc,
                    richDocText: 'identical draft body',
                    attachments: [file],
                    revision: 4,
                    updatedAt: futureAt + 5_000,
                  }
                : {
                    sessionKey,
                    text: 'identical draft body',
                    richDoc: sameDoc,
                    richDocText: 'identical draft body',
                    attachments: isReconcile ? [file] : [],
                    revision: 4,
                    updatedAt: futureAt,
                  };

        const attachmentOnlyDraft: ComposerDraftRecord = {
          sessionKey,
          text: '',
          attachments: [file],
          revision: 1,
          updatedAt: baseNow,
        };
        if (isReconcile) {
          expect(writePersistedComposerDraft(key, sameDoc, futureAt)).toBe(true);
        }

        let hostDraft: ComposerDraftRecord | null = existingDraft;
        let hostRevision = existingDraft.revision;
        let releaseList!: () => void;
        if (!isReconcile) {
          localList.mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                releaseList = () =>
                  resolve({
                    revision: hostRevision,
                    drafts: hostDraft ? [hostDraft] : [],
                    clearedBySessionKey: {},
                  });
              }),
          );
        } else {
          localList.mockImplementation(async () => ({
            revision: 1,
            drafts: [attachmentOnlyDraft],
            clearedBySessionKey: {},
          }));
        }

        let settleSetText!: () => void;
        const seenMutations: ComposerDraftMutation[] = [];
        localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
          seenMutations.push(mutation);
          if (mutation.op === 'importLegacy') {
            return { applied: false, draft: null, revision: 1 };
          }
          if (mutation.op === 'setText') {
            return await new Promise<ComposerDraftMutateResult>((resolve) => {
              settleSetText = () => {
                resolve({
                  applied: false,
                  draft: existingDraft,
                  revision: existingDraft.revision,
                });
              };
            });
          }
          if (mutation.op === 'clear') {
            const incomingAt = mutation.updatedAt ?? baseNow + 200;
            if (hostDraft) {
              const baseOk = mutation.baseRevision === undefined || mutation.baseRevision >= hostDraft.revision;
              if (!baseOk && incomingAt < hostDraft.updatedAt) {
                return { applied: false, revision: hostDraft.revision, draft: hostDraft };
              }
            }
            hostRevision += 1;
            hostDraft = null;
            return { applied: true, revision: hostRevision, draft: null, clearedAt: incomingAt };
          }
          return { applied: true, draft: hostDraft, revision: hostRevision };
        });

        const bridge = createBridge({
          isKnownLocalSession: (sid) => sid === sessionKey,
          resolveRemoteSessionDeviceId: () => null,
        });
        const hydrating = bridge.hydrateOwner(ownerId, ownerPrefix);

        let writing: Promise<void> | undefined;
        if (!isReconcile) {
          activeText.set(sessionKey, sameDoc);
          bridge.stageLocalTextEdit(sessionKey, sameDoc);
          writing = bridge.pushText(sessionKey, sameDoc);
        }

        await vi.waitFor(() => {
          expect(seenMutations.some((item) => item.op === 'setText')).toBe(true);
        });

        nowSpy.mockReturnValue(baseNow + 200);
        activeText.delete(sessionKey);
        const clearing = bridge.pushClear(sessionKey, reason);
        await Promise.resolve();
        expect(seenMutations.some((item) => item.op === 'clear')).toBe(false);

        settleSetText();
        if (!isReconcile) {
          await Promise.all([writing, clearing]);
          releaseList();
          await hydrating;
        } else {
          await Promise.all([hydrating, clearing]);
        }

        const clearMutations = seenMutations.filter((item) => item.op === 'clear');
        expect(clearMutations).toHaveLength(1);
        expect(clearMutations[0]).toMatchObject({
          op: 'clear',
          reason,
          baseRevision: expectCleared ? existingDraft.revision : 0,
        });
        if (expectCleared) {
          expect(hostDraft).toBeNull();
          expect(activeText.get(sessionKey)).toBeUndefined();
        } else {
          expect(hostDraft).toEqual(existingDraft);
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(existingDraft.text);
        }
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each([
    'empty-paragraph-then-working-host',
    'empty-paragraph-preserves-newer-other-window-legacy',
    'non-empty-edit-keeps-failed-legacy',
  ] as const)(
    'retires captured failed legacy backup when empty staging succeeds: %s',
    async (mode) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const sessionKey = `failed-legacy-empty-staging-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now() - 1_000;
      const originalDoc = plainTextToComposerDocument('failed legacy draft body');
      const otherWindowDoc = plainTextToComposerDocument('other window newer legacy draft');
      const editedDoc = plainTextToComposerDocument('edited body while host missing');
      const emptyParagraphDoc: JSONContent = { type: 'doc', content: [{ type: 'paragraph' }] };

      expect(writePersistedComposerDraft(key, originalDoc, savedAt, true)).toBe(true);

      const listMissingErr = new Error("No handler registered for 'composer-draft:list'");
      const mutateMissingErr = new Error("No handler registered for 'composer-draft:mutate'");
      const options = {
        isKnownLocalSession: (sid: string) => sid === sessionKey,
        resolveRemoteSessionDeviceId: () => null,
      };

      localMutate.mockRejectedValueOnce(mutateMissingErr);
      localList.mockRejectedValueOnce(listMissingErr);
      const bridge = createBridge(options);
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey)).toEqual(originalDoc);

      if (mode === 'empty-paragraph-preserves-newer-other-window-legacy') {
        expect(writePersistedComposerDraft(key, otherWindowDoc, savedAt + 5_000, true)).toBe(true);
      }

      const nextDoc = mode === 'non-empty-edit-keeps-failed-legacy' ? editedDoc : emptyParagraphDoc;
      activeText.set(sessionKey, nextDoc);
      bridge.stageLocalTextEdit(sessionKey, nextDoc);

      localMutate.mockRejectedValueOnce(mutateMissingErr);
      await bridge.pushText(sessionKey, nextDoc);

      const remainingLegacy = readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey);
      if (mode === 'empty-paragraph-then-working-host') {
        expect(remainingLegacy).toEqual([]);
      } else if (mode === 'empty-paragraph-preserves-newer-other-window-legacy') {
        expect(remainingLegacy).toEqual([{ sessionId: sessionKey, text: otherWindowDoc, updatedAt: savedAt + 5_000 }]);
      } else {
        expect(remainingLegacy).toEqual([{ sessionId: sessionKey, text: originalDoc, updatedAt: savedAt }]);
      }

      bridge.resetForTest();
      activeText.clear();
      const importedDrafts: ComposerDraftRecord[] = [];
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'importLegacy') {
          for (const entry of mutation.entries) {
            importedDrafts.push({
              sessionKey: entry.sessionKey,
              text: entry.text,
              richDoc: entry.richDoc,
              attachments: [],
              updatedAt: entry.updatedAt,
              revision: 1,
            });
          }
          return { applied: true, revision: 1 };
        }
        return { applied: true, revision: 2 };
      });
      localList.mockImplementation(async () => ({ drafts: [...importedDrafts] }));

      await createBridge(options).hydrateOwner(ownerId, ownerPrefix);

      if (mode === 'empty-paragraph-then-working-host') {
        expect(importedDrafts).toEqual([]);
        expect(activeText.get(sessionKey)).toBeUndefined();
      } else if (mode === 'empty-paragraph-preserves-newer-other-window-legacy') {
        expect(importedDrafts.map((draft) => draft.text)).toEqual(['other window newer legacy draft']);
        expect(activeText.get(sessionKey)).toEqual(otherWindowDoc);
      } else {
        expect(activeText.get(sessionKey)).toEqual(editedDoc);
      }
    },
  );

  it.each([
    'two-edits-then-window1-delete',
    'one-edit-same-future-ts-then-window1-delete',
    'one-edit-without-replay-then-window1-delete',
    'window1-own-consecutive-edits-succeed',
  ] as const)(
    'guards pending legacy writes against newer window versions after clock rollback: %s',
    async (mode) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const sessionKey = `pending-legacy-future-guard-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now() + 60_000;
      const rolledBackNow = savedAt - 120_000;
      const originalDoc = plainTextToComposerDocument('future legacy draft A');
      const window2Edit1Doc = plainTextToComposerDocument('window 2 edit 1');
      const window2Edit2Doc = plainTextToComposerDocument('window 2 edit B');
      const window1Edit1Doc = plainTextToComposerDocument('window 1 edit 1');
      const window1Edit2Doc = plainTextToComposerDocument('window 1 edit 2');
      const emptyDoc: JSONContent = { type: 'doc', content: [] };

      expect(writePersistedComposerDraft(key, originalDoc, savedAt, true)).toBe(true);

      const listMissingErr = new Error("No handler registered for 'composer-draft:list'");
      const mutateMissingErr = new Error("No handler registered for 'composer-draft:mutate'");
      const options = {
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: () => null,
      };

      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(rolledBackNow);
      try {
        localList.mockRejectedValueOnce(listMissingErr);
        const window1 = createBridge(options);
        await window1.hydrateOwner(ownerId, ownerPrefix);

        if (mode === 'two-edits-then-window1-delete' || mode === 'one-edit-same-future-ts-then-window1-delete') {
          localList.mockRejectedValueOnce(listMissingErr);
          const window2 = createBridge(options);
          await window2.hydrateOwner(ownerId, ownerPrefix);

          window2.stageLocalTextEdit(
            sessionKey,
            mode === 'two-edits-then-window1-delete' ? window2Edit1Doc : window2Edit2Doc,
          );
          if (mode === 'two-edits-then-window1-delete') {
            window2.stageLocalTextEdit(sessionKey, window2Edit2Doc);
          }

          window1.stageLocalTextEdit(sessionKey, emptyDoc);
          localMutate.mockRejectedValueOnce(mutateMissingErr);
          await window1.pushText(sessionKey, emptyDoc);

          const expectedUpdatedAt = mode === 'two-edits-then-window1-delete' ? savedAt + 2 : savedAt + 1;
          expect(readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([
            { sessionId: sessionKey, text: window2Edit2Doc, updatedAt: expectedUpdatedAt, gestureAt: rolledBackNow },
          ]);
          expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);

          window2.resetForTest();
        } else if (mode === 'one-edit-without-replay-then-window1-delete') {
          expect(writePersistedComposerDraft(key, window2Edit2Doc, savedAt + 1, true)).toBe(true);

          window1.stageLocalTextEdit(sessionKey, emptyDoc);
          localMutate.mockRejectedValueOnce(mutateMissingErr);
          await window1.pushText(sessionKey, emptyDoc);

          expect(readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([
            { sessionId: sessionKey, text: window2Edit2Doc, updatedAt: savedAt + 1 },
          ]);
          expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
        } else {
          window1.stageLocalTextEdit(sessionKey, window1Edit1Doc);
          window1.stageLocalTextEdit(sessionKey, window1Edit2Doc);
          expect(readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([
            { sessionId: sessionKey, text: window1Edit2Doc, updatedAt: savedAt + 2, gestureAt: rolledBackNow },
          ]);
        }

        window1.resetForTest();
        activeText.clear();
        localMutate.mockRejectedValueOnce(mutateMissingErr);
        localList.mockRejectedValueOnce(listMissingErr);
        await createBridge({
          isKnownLocalSession: (sid: string) => sid === sessionKey,
          resolveRemoteSessionDeviceId: () => null,
        }).hydrateOwner(ownerId, ownerPrefix);

        if (mode === 'window1-own-consecutive-edits-succeed') {
          expect(activeText.get(sessionKey)).toEqual(window1Edit2Doc);
        } else {
          expect(activeText.get(sessionKey)).toEqual(window2Edit2Doc);
        }
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each([
    ['resume-sent', 'sent', 'resume', false, true],
    ['resume-manual', 'manual', 'resume', false, true],
    ['restart-from-replay', 'sent', 'restart', false, true],
    ['restart-from-remote-snapshot-fallback', 'sent', 'restart', true, true],
    ['push-text-handoff', 'sent', 'push-text', false, true],
    ['control-unchanged-host-revision', 'sent', 'resume', false, false],
  ] as const)(
    'uses the real gesture timestamp for deferred remote clears after clock rollback: %s',
    async (mode, reason, delivery, failReplayWrite, hasConcurrentPeerEdit) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const targetDeviceId = 'remote-host-1';
      const sessionKey = `deferred-remote-clear-gesture-time-${mode}`;
      const key = ownerPrefix + sessionKey;
      const rolledBackNow = Date.now();
      const futureSnapshotAt = rolledBackNow + 60_000;
      const concurrentEditAt = rolledBackNow + 5_000;
      const staleDoc = plainTextToComposerDocument('future remote snapshot before rollback');
      const newLocalDoc = plainTextToComposerDocument('fresh edit after ownership resolved');

      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: targetDeviceId,
        sessionKey,
        text: staleDoc,
        updatedAt: futureSnapshotAt,
        revision: 1,
      })).toBe(true);

      let resolvedRemote: string | null = null;
      const clearMutations: Array<Extract<ComposerDraftMutation, { op: 'clear' }>> = [];
      let hostDraft: ComposerDraftRecord | null = hasConcurrentPeerEdit
        ? {
            sessionKey,
            text: 'concurrent peer edit after clear pressed',
            attachments: [],
            revision: 2,
            updatedAt: concurrentEditAt,
          }
        : {
            sessionKey,
            text: 'future remote snapshot before rollback',
            attachments: [],
            revision: 1,
            updatedAt: futureSnapshotAt,
          };

      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return { sessionKey, draft: hostDraft, revision: hostDraft?.revision ?? 2 };
        }
        const mutation = args[0] as ComposerDraftMutation;
        if (mutation.op === 'clear') {
          clearMutations.push(mutation);
          const stale = Boolean(
            hostDraft &&
            mutation.baseRevision !== undefined &&
            mutation.baseRevision < hostDraft.revision &&
            (mutation.updatedAt ?? 0) < hostDraft.updatedAt,
          );
          if (stale) {
            return { applied: false, draft: hostDraft, revision: hostDraft!.revision };
          }
          hostDraft = null;
          return { applied: true, draft: null, revision: 2, clearedAt: Math.max(rolledBackNow, mutation.updatedAt ?? 0) };
        }
        if (mutation.op === 'setText') {
          const nextRev = (hostDraft?.revision ?? 2) + 1;
          hostDraft = {
            sessionKey,
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            attachments: [],
            revision: nextRev,
            updatedAt: Math.max(concurrentEditAt + 1, mutation.updatedAt ?? rolledBackNow),
          };
          return { applied: true, draft: hostDraft, revision: nextRev };
        }
        return { applied: true, draft: hostDraft, revision: hostDraft?.revision ?? 1 };
      });

      const options = {
        isKnownLocalSession: (sid: string) => sid === sessionKey && resolvedRemote === null,
        resolveRemoteSessionDeviceId: (sid: string) => (sid === sessionKey ? resolvedRemote : null),
      };

      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(rolledBackNow);
      try {
        const bridge = createBridge(options);
        await bridge.hydrateOwner(ownerId, ownerPrefix);

        if (failReplayWrite) {
          const originalSetItem = Storage.prototype.setItem;
          const quotaSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, storageKey, value) {
            if (storageKey === 'cindy.localComposerDraftReplay.v1:' + key) {
              throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
            }
            originalSetItem.call(this, storageKey, value);
          });
          try {
            await bridge.pushClear(sessionKey, reason);
          } finally {
            quotaSpy.mockRestore();
          }
        } else {
          await bridge.pushClear(sessionKey, reason);
        }

        resolvedRemote = targetDeviceId;
        if (delivery === 'restart') {
          bridge.resetForTest();
          activeText.clear();
          const restarted = createBridge(options);
          await restarted.hydrateOwner(ownerId, ownerPrefix);
          await restarted.syncRemoteDraft(targetDeviceId, sessionKey);
          await vi.waitFor(() => {
            expect(clearMutations).toHaveLength(1);
          });
          restarted.resetForTest();
        } else if (delivery === 'push-text') {
          activeText.set(sessionKey, newLocalDoc);
          await bridge.pushText(sessionKey, newLocalDoc);
          bridge.resetForTest();
        } else {
          bridge.resumeLegacyDrafts();
          await bridge.syncRemoteDraft(targetDeviceId, sessionKey);
          await vi.waitFor(() => {
            expect(clearMutations).toHaveLength(1);
          });
          bridge.resetForTest();
        }

        expect(clearMutations).toHaveLength(1);
        expect(clearMutations[0]).toEqual(expect.objectContaining({
          op: 'clear',
          sessionKey,
          reason,
          baseRevision: 1,
          updatedAt: rolledBackNow,
        }));

        if (delivery === 'push-text') {
          expect(hostDraft?.text).toBe('fresh edit after ownership resolved');
        } else if (hasConcurrentPeerEdit) {
          expect(hostDraft?.text).toBe('concurrent peer edit after clear pressed');
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(
            'concurrent peer edit after clear pressed',
          );
        } else {
          expect(hostDraft).toBeNull();
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('');
        }
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each([
    ['resume', 'resume', false, 'peer-edit'],
    ['restart-from-replay', 'restart', false, 'peer-edit'],
    ['restart-from-remote-snapshot-fallback', 'restart', true, 'peer-edit'],
    ['restart-after-handoff-offline', 'restart-after-handoff', false, 'peer-edit'],
    ['control-unchanged-host-revision', 'resume', false, 'unchanged'],
    ['control-host-cleared-after-gesture', 'resume', false, 'peer-clear'],
  ] as const)(
    'uses the real edit timestamp for deferred remote text after clock rollback: %s',
    async (mode, delivery, failReplayWrite, hostScenario) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const targetDeviceId = 'remote-host-1';
      const sessionKey = `deferred-remote-text-gesture-time-${mode}`;
      const key = ownerPrefix + sessionKey;
      const rolledBackNow = Date.now();
      const futureSnapshotAt = rolledBackNow + 60_000;
      const peerActionAt = rolledBackNow + 5_000;
      const staleDoc = plainTextToComposerDocument('future remote snapshot before rollback');
      const localEditDoc = plainTextToComposerDocument('earlier local edit while handler missing');

      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: targetDeviceId,
        sessionKey,
        text: staleDoc,
        updatedAt: futureSnapshotAt,
        revision: 1,
      })).toBe(true);

      localMutate.mockRejectedValue(
        new Error("Error invoking remote method 'composerDraft:mutate': No handler registered for 'composerDraft:mutate'"),
      );

      let resolvedRemote: string | null = null;
      const setTextMutations: Array<Extract<ComposerDraftMutation, { op: 'setText' }>> = [];
      let hostDraft: ComposerDraftRecord | null =
        hostScenario === 'peer-edit'
          ? {
              sessionKey,
              text: 'peer edit after local gesture',
              attachments: [],
              revision: 2,
              updatedAt: peerActionAt,
            }
          : hostScenario === 'peer-clear'
            ? null
            : {
                sessionKey,
                text: 'future remote snapshot before rollback',
                attachments: [],
                revision: 1,
                updatedAt: futureSnapshotAt,
              };
      let hostClearedAt: number | undefined = hostScenario === 'peer-clear' ? peerActionAt : undefined;
      let hostRevision = hostScenario === 'unchanged' ? 1 : 2;
      let peerOffline = false;

      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (peerOffline) throw new Error('peer offline');
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return {
            sessionKey,
            draft: hostDraft,
            revision: hostRevision,
            ...(hostClearedAt !== undefined ? { clearedAt: hostClearedAt } : {}),
          };
        }
        const mutation = args[0] as ComposerDraftMutation;
        if (mutation.op === 'setText') {
          setTextMutations.push(mutation);
          const cursorUpdatedAt = hostDraft?.updatedAt ?? hostClearedAt ?? 0;
          const stale = Boolean(
            mutation.baseRevision !== undefined &&
            mutation.baseRevision < hostRevision &&
            (mutation.updatedAt ?? 0) < cursorUpdatedAt,
          );
          if (stale) {
            return {
              applied: false,
              draft: hostDraft,
              revision: hostRevision,
              ...(hostClearedAt !== undefined ? { clearedAt: hostClearedAt } : {}),
            };
          }
          hostRevision += 1;
          hostClearedAt = undefined;
          hostDraft = {
            sessionKey,
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            attachments: [],
            revision: hostRevision,
            updatedAt: Math.max(rolledBackNow, mutation.updatedAt ?? rolledBackNow),
          };
          return { applied: true, draft: hostDraft, revision: hostRevision };
        }
        return { applied: true, draft: hostDraft, revision: hostRevision };
      });

      const options = {
        isKnownLocalSession: (sid: string) => sid === sessionKey && resolvedRemote === null,
        resolveRemoteSessionDeviceId: (sid: string) => (sid === sessionKey ? resolvedRemote : null),
      };

      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(rolledBackNow);
      try {
        const bridge = createBridge(options);
        await bridge.hydrateOwner(ownerId, ownerPrefix);

        activeText.set(sessionKey, localEditDoc);
        if (failReplayWrite) {
          const originalSetItem = Storage.prototype.setItem;
          const quotaSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, storageKey, value) {
            if (storageKey === 'cindy.localComposerDraftReplay.v1:' + key) {
              throw new DOMException('localStorage quota exceeded', 'QuotaExceededError');
            }
            originalSetItem.call(this, storageKey, value);
          });
          try {
            bridge.stageLocalTextEdit(sessionKey, localEditDoc);
            await bridge.pushText(sessionKey, localEditDoc);
          } finally {
            quotaSpy.mockRestore();
          }
        } else {
          bridge.stageLocalTextEdit(sessionKey, localEditDoc);
          await bridge.pushText(sessionKey, localEditDoc);
        }

        resolvedRemote = targetDeviceId;
        if (delivery === 'restart') {
          bridge.resetForTest();
          activeText.clear();
          const restarted = createBridge(options);
          await restarted.hydrateOwner(ownerId, ownerPrefix);
          await restarted.syncRemoteDraft(targetDeviceId, sessionKey);
          await vi.waitFor(() => {
            expect(setTextMutations).toHaveLength(1);
          });
          restarted.resetForTest();
        } else if (delivery === 'restart-after-handoff') {
          peerOffline = true;
          bridge.resumeLegacyDrafts();
          await bridge.syncRemoteDraft(targetDeviceId, sessionKey);
          bridge.resetForTest();
          activeText.clear();
          peerOffline = false;
          const restarted = createBridge(options);
          await restarted.hydrateOwner(ownerId, ownerPrefix);
          await restarted.syncRemoteDraft(targetDeviceId, sessionKey);
          await vi.waitFor(() => {
            expect(setTextMutations).toHaveLength(1);
          });
          restarted.resetForTest();
        } else {
          bridge.resumeLegacyDrafts();
          await bridge.syncRemoteDraft(targetDeviceId, sessionKey);
          await vi.waitFor(() => {
            expect(setTextMutations).toHaveLength(1);
          });
          bridge.resetForTest();
        }

        expect(setTextMutations).toHaveLength(1);
        expect(setTextMutations[0]).toEqual(expect.objectContaining({
          op: 'setText',
          sessionKey,
          text: 'earlier local edit while handler missing',
          baseRevision: 1,
          updatedAt: rolledBackNow,
        }));

        if (hostScenario === 'peer-edit') {
          expect(hostDraft?.text).toBe('peer edit after local gesture');
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(
            'peer edit after local gesture',
          );
          const afterRestart = createBridge(options);
          activeText.clear();
          await afterRestart.hydrateOwner(ownerId, ownerPrefix);
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(
            'peer edit after local gesture',
          );
          afterRestart.resetForTest();
        } else if (hostScenario === 'peer-clear') {
          expect(hostDraft).toBeNull();
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('');
          expect(readPersistedRemoteComposerDrafts(ownerPrefix).filter((e) => e.localKey === sessionKey)).toEqual([]);
        } else {
          expect(hostDraft?.text).toBe('earlier local edit while handler missing');
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(
            'earlier local edit while handler missing',
          );
        }
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each([
    ['stale-replay-text', 'text', false],
    ['stale-replay-pending-clear', 'clear', false],
    ['newer-replay-text-control', 'text', true],
  ] as const)(
    'does not borrow attachment-only snapshot revision for replay arbitration: %s',
    async (mode, replayKind, replayIsNewer) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const targetDeviceId = 'remote-host-1';
      const sessionKey = `attachment-snapshot-replay-baseline-${mode}`;
      const key = ownerPrefix + sessionKey;
      const now = Date.now();
      const replayAt = replayIsNewer ? now + 5_000 : now - 10_000;
      const replayDoc = plainTextToComposerDocument('missing-handler replay body');
      const att1: ComposerDraftAttachment = {
        id: 'att-1',
        name: 'note.txt',
        category: 'text',
        mimeType: 'text/plain',
        ext: '.txt',
        size: 10,
        addedAt: now - 2_000,
      };

      let hostDraft: ComposerDraftRecord | null = {
        sessionKey,
        text: 'newer host body',
        attachments: [att1],
        revision: 5,
        updatedAt: now,
      };
      let textCursor = { revision: 5, updatedAt: now };

      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: targetDeviceId,
        sessionKey,
        text: null,
        updatedAt: now - 1_000,
        revision: 5,
        pendingRemovedAttachmentIds: ['att-1'],
      })).toBe(true);

      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1,
        text: replayKind === 'clear' ? { type: 'doc', content: [] } : replayDoc,
        updatedAt: replayAt,
        missingHostHandler: true,
        ...(replayKind === 'clear'
          ? { pendingClear: { reason: 'manual', clearedAt: replayAt } }
          : {}),
      })).toBe(true);

      const mutations: ComposerDraftMutation[] = [];
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return { sessionKey, draft: hostDraft, revision: hostDraft?.revision ?? 6 };
        }
        const mutation = args[0] as ComposerDraftMutation;
        mutations.push(mutation);
        if (mutation.op === 'removeAttachment') {
          if (hostDraft) {
            hostDraft = {
              ...hostDraft,
              attachments: hostDraft.attachments.filter((item) => item.id !== mutation.attachmentId),
              revision: hostDraft.revision + 1,
            };
          }
          return { applied: true, draft: hostDraft, revision: hostDraft?.revision ?? 6 };
        }
        if (mutation.op === 'setText') {
          const stale =
            mutation.baseRevision !== undefined &&
            mutation.baseRevision < textCursor.revision &&
            (mutation.updatedAt ?? 0) < textCursor.updatedAt;
          if (stale) {
            return { applied: false, draft: hostDraft, revision: hostDraft?.revision ?? 6 };
          }
          const nextRev = (hostDraft?.revision ?? 5) + 1;
          hostDraft = {
            sessionKey,
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            attachments: hostDraft?.attachments ?? [],
            revision: nextRev,
            updatedAt: Math.max(now, mutation.updatedAt ?? now),
          };
          textCursor = { revision: nextRev, updatedAt: hostDraft.updatedAt };
          return { applied: true, draft: hostDraft, revision: nextRev };
        }
        if (mutation.op === 'clear') {
          const stale =
            mutation.baseRevision !== undefined &&
            mutation.baseRevision < textCursor.revision &&
            (mutation.updatedAt ?? 0) < textCursor.updatedAt;
          if (stale) {
            return { applied: false, draft: hostDraft, revision: hostDraft?.revision ?? 6 };
          }
          const nextRev = (hostDraft?.revision ?? 5) + 1;
          hostDraft = null;
          textCursor = { revision: nextRev, updatedAt: Math.max(now, mutation.updatedAt ?? now) };
          return { applied: true, draft: null, revision: nextRev, clearedAt: textCursor.updatedAt };
        }
        return { applied: true, draft: hostDraft, revision: hostDraft?.revision ?? 5 };
      });

      const bridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? targetDeviceId : null),
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      await bridge.syncRemoteDraft(targetDeviceId, sessionKey);
      bridge.resetForTest();

      if (replayKind === 'clear') {
        const clearOp = mutations.find((m): m is Extract<ComposerDraftMutation, { op: 'clear' }> => m.op === 'clear');
        expect(clearOp).toEqual(expect.objectContaining({
          op: 'clear',
          sessionKey,
          baseRevision: 0,
          updatedAt: replayAt,
        }));
        expect(hostDraft?.text).toBe('newer host body');
      } else {
        const removeOp = mutations.find(
          (m): m is Extract<ComposerDraftMutation, { op: 'removeAttachment' }> => m.op === 'removeAttachment',
        );
        const setTextOp = mutations.find(
          (m): m is Extract<ComposerDraftMutation, { op: 'setText' }> => m.op === 'setText',
        );
        expect(removeOp).toEqual(expect.objectContaining({ op: 'removeAttachment', attachmentId: 'att-1' }));
        expect(setTextOp).toEqual(expect.objectContaining({
          op: 'setText',
          sessionKey,
          text: 'missing-handler replay body',
          baseRevision: 0,
          updatedAt: replayAt,
        }));
        expect(hostDraft?.attachments).toEqual([]);
        if (replayIsNewer) {
          expect(hostDraft?.text).toBe('missing-handler replay body');
        } else {
          expect(hostDraft?.text).toBe('newer host body');
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('newer host body');
        }
      }
    },
  );

  it.each([
    ['restart-covered', 'restart', true],
    ['restart-deferred-ownership-covered', 'restart-deferred-ownership', true],
    ['live-clear-covered', 'live-clear', true],
    ['reconnect-list-clear-covered', 'reconnect-list-clear', true],
    ['reconciliation-settext-clear-covered', 'reconciliation-settext-clear', true],
    ['control-restart-edit-after-clear', 'restart', false],
    ['control-restart-deferred-edit-after-clear', 'restart-deferred-ownership', false],
    ['control-live-clear-edit-after-clear', 'live-clear', false],
  ] as const)(
    'compares local recovery tombstones against gestureAt after clock rollback: %s',
    async (mode, delivery, clearedAfterGesture) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const sessionKey = `local-recovery-rollback-tombstone-${mode}`;
      const key = ownerPrefix + sessionKey;
      const missingHandlerError = new Error(
        "Error invoking remote method 'composerDraft:mutate': No handler registered for 'composerDraft:mutate'",
      );
      const rolledBackNow = Date.now();
      const futureSeedAt = rolledBackNow + 60_000;
      const clearedAt = clearedAfterGesture ? rolledBackNow + 5_000 : rolledBackNow - 5_000;
      const seedDoc = plainTextToComposerDocument('future local replay before rollback');
      const editedDoc = plainTextToComposerDocument('rolled-back local recovery body');

      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1,
        text: seedDoc,
        updatedAt: futureSeedAt,
        missingHostHandler: true,
      })).toBe(true);

      localList.mockRejectedValue(missingHandlerError);
      localMutate.mockRejectedValue(missingHandlerError);

      const firstBridge = createBridge({ isKnownLocalSession: () => true });
      await firstBridge.hydrateOwner(ownerId, ownerPrefix);
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(
        'future local replay before rollback',
      );

      activeText.set(sessionKey, editedDoc);
      firstBridge.stageLocalTextEdit(sessionKey, editedDoc);
      await firstBridge.pushText(sessionKey, editedDoc);

      const stagedAfterRollback = readMissingHostDrafts(ownerPrefix).filter(
        (draft) => draft.sessionId === sessionKey,
      );
      expect(stagedAfterRollback).toHaveLength(1);
      expect(stagedAfterRollback[0]!.updatedAt).toBeGreaterThan(futureSeedAt);
      expect(stagedAfterRollback[0]!.gestureAt).toBeDefined();
      expect(stagedAfterRollback[0]!.gestureAt!).toBeLessThan(futureSeedAt);
      const gestureAt = stagedAfterRollback[0]!.gestureAt!;
      if (clearedAfterGesture) {
        expect(clearedAt).toBeGreaterThanOrEqual(gestureAt);
        expect(clearedAt).toBeLessThan(stagedAfterRollback[0]!.updatedAt);
      } else {
        expect(clearedAt).toBeLessThan(gestureAt);
      }
      firstBridge.resetForTest();

      if (delivery === 'restart' || delivery === 'restart-deferred-ownership') {
        resetComposerDraftSyncForTest();
        localList.mockResolvedValue({
          drafts: [],
          revision: 2,
          clearedBySessionKey: { [sessionKey]: clearedAt },
        });
        localMutate.mockResolvedValue({ applied: true, draft: null, revision: 2 });

        if (delivery === 'restart') {
          setComposerDraftRemoteSessionResolver(undefined, (sid) => sid === sessionKey);
        } else {
          setComposerDraftRemoteSessionResolver(undefined, () => false);
        }
        setComposerDraftOwner(ownerId);
        await waitForComposerDraftHydration();
        if (delivery === 'restart-deferred-ownership') {
          setComposerDraftRemoteSessionResolver(undefined, (sid) => sid === sessionKey);
          await Promise.resolve();
          await Promise.resolve();
        }

        const restored = getDraft(sessionKey);
        const remainingReplays = readMissingHostDrafts(ownerPrefix).filter(
          (draft) => draft.sessionId === sessionKey,
        );
        if (clearedAfterGesture) {
          expect(restored).toBeUndefined();
          expect(remainingReplays).toEqual([]);
        } else {
          expect(composerDocumentToPlainText(restored?.text ?? null)).toBe('rolled-back local recovery body');
          expect(remainingReplays).toHaveLength(1);
        }
        setComposerDraftRemoteSessionResolver(undefined, undefined);
        resetComposerDraftSyncForTest();
        return;
      }

      activeText.clear();
      localList.mockRejectedValue(missingHandlerError);
      localMutate.mockRejectedValue(missingHandlerError);
      const liveBridge = createBridge({ isKnownLocalSession: () => true });
      await liveBridge.hydrateOwner(ownerId, ownerPrefix);
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(
        'rolled-back local recovery body',
      );

      if (delivery === 'live-clear') {
        expect(localPushCb).not.toBeNull();
        localPushCb!(
          {
            op: 'clear',
            sessionKey,
            revision: 2,
            updatedAt: clearedAt,
            clearedAt,
          },
          { dataOwnerId: ownerId, ownerGeneration: 1 },
        );
        const remainingReplays = readMissingHostDrafts(ownerPrefix).filter(
          (draft) => draft.sessionId === sessionKey,
        );
        if (clearedAfterGesture) {
          expect(activeText.get(sessionKey) ?? null).toBeNull();
          expect(remainingReplays).toEqual([]);
        } else {
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(
            'rolled-back local recovery body',
          );
          expect(remainingReplays).toHaveLength(1);
        }
      } else if (delivery === 'reconnect-list-clear') {
        localList.mockResolvedValue({
          drafts: [],
          revision: 2,
          clearedBySessionKey: { [sessionKey]: clearedAt },
        });
        localMutate.mockResolvedValue({ applied: true, draft: null, revision: 2 });
        await liveBridge.hydrateOwner(ownerId, ownerPrefix);
        expect(activeText.get(sessionKey) ?? null).toBeNull();
        expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
      } else {
        const attachmentOnlyDraft: ComposerDraftRecord = {
          sessionKey,
          text: '',
          attachments: [
            {
              id: 'att-1',
              name: 'note.png',
              mimeType: 'image/png',
              size: 12,
              ext: '.png',
              category: 'image',
              mediaUrl: `cindy-media://blobs/${'d'.repeat(64)}.png`,
              addedAt: rolledBackNow,
            },
          ],
          revision: 1,
          updatedAt: rolledBackNow,
        };
        localList.mockResolvedValue({
          drafts: [attachmentOnlyDraft],
          revision: 1,
          clearedBySessionKey: {},
        });
        localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
          if (mutation.op === 'setText') {
            return { applied: false, draft: null, revision: 2, clearedAt };
          }
          return { applied: true, draft: null, revision: 2 };
        });
        await liveBridge.hydrateOwner(ownerId, ownerPrefix);
        expect(activeText.get(sessionKey) ?? null).toBeNull();
        expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
      }
      liveBridge.resetForTest();
    },
  );

  it.each([
    ['live-before-list', true, true, false],
    ['newer-peer-live-update', false, true, false],
    ['newer-peer-after-clock-rollback', true, true, false],
    ['control-older-peer-live-update', false, false, false],
    ['control-active-unmarked-staging', false, true, true],
  ] as const)(
    'reconciles untouched marked replay recoveries on live Host text updates: %s',
    async (mode, withClockRollback, peerIsNewer, activeUnmarkedStaging) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const sessionKey = `untouched-recovery-live-text-${mode}`;
      const key = ownerPrefix + sessionKey;
      const now = Date.now();
      const recoveryGestureAt = now;
      const recoveryUpdatedAt = withClockRollback ? now + 60_000 : now;
      const peerUpdatedAt = peerIsNewer ? now + 5_000 : now - 5_000;
      const recoveryDoc = plainTextToComposerDocument('untouched recovered body');
      const peerDoc = plainTextToComposerDocument('newer peer live body');

      if (activeUnmarkedStaging) {
        localList.mockResolvedValue({ drafts: [], revision: 0, clearedBySessionKey: {} });
        localMutate.mockResolvedValue({ applied: true, draft: null, revision: 0 });
        const bridge = createBridge({ isKnownLocalSession: () => true });
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        activeText.set(sessionKey, recoveryDoc);
        bridge.stageLocalTextEdit(sessionKey, recoveryDoc);
        expect(localPushCb).not.toBeNull();
        localPushCb!(
          {
            op: 'setText',
            sessionKey,
            revision: 1,
            updatedAt: peerUpdatedAt,
            draft: {
              sessionKey,
              text: 'newer peer live body',
              richDoc: peerDoc as Record<string, unknown>,
              richDocText: 'newer peer live body',
              attachments: [],
              revision: 1,
              updatedAt: peerUpdatedAt,
            },
          },
          { dataOwnerId: ownerId, ownerGeneration: 1 },
        );
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('untouched recovered body');
        bridge.resetForTest();
        return;
      }

      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1,
        text: recoveryDoc,
        updatedAt: recoveryUpdatedAt,
        ...(withClockRollback ? { gestureAt: recoveryGestureAt } : {}),
        missingHostHandler: true,
      })).toBe(true);

      localList.mockResolvedValue({ drafts: [], revision: 0, clearedBySessionKey: {} });
      const mutations: ComposerDraftMutation[] = [];
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        mutations.push(mutation);
        if (mutation.op === 'setText') {
          return {
            applied: true,
            draft: {
              sessionKey,
              text: mutation.text,
              richDoc: mutation.richDoc ?? undefined,
              richDocText: mutation.text,
              attachments: [],
              revision: 2,
              updatedAt: mutation.updatedAt ?? now + 10_000,
            },
            revision: 2,
          };
        }
        return { applied: true, draft: null, revision: 2 };
      });

      const bridge = createBridge({ isKnownLocalSession: () => true });
      const listStarted = Promise.withResolvers<void>();
      const releaseList = Promise.withResolvers<void>();
      if (mode === 'live-before-list') {
        localList.mockImplementationOnce(async () => {
          listStarted.resolve();
          await releaseList.promise;
          return { drafts: [], revision: 0, clearedBySessionKey: {} };
        });
      }
      const hydrating = bridge.hydrateOwner(ownerId, ownerPrefix);
      if (mode === 'live-before-list') await listStarted.promise;
      else {
        await hydrating;
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('untouched recovered body');
      }
      expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toHaveLength(1);
      expect(localPushCb).not.toBeNull();

      localPushCb!(
        {
          op: 'setText',
          sessionKey,
          revision: 1,
          updatedAt: peerUpdatedAt,
          draft: {
            sessionKey,
            text: 'newer peer live body',
            richDoc: peerDoc as Record<string, unknown>,
            richDocText: 'newer peer live body',
            attachments: [],
            revision: 1,
            updatedAt: peerUpdatedAt,
          },
        },
        { dataOwnerId: ownerId, ownerGeneration: 1 },
      );

      releaseList.resolve();
      await hydrating;
      const remainingReplays = readMissingHostDrafts(ownerPrefix).filter(
        (draft) => draft.sessionId === sessionKey,
      );
      if (peerIsNewer) {
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('newer peer live body');
        expect(remainingReplays).toEqual([]);
      } else {
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('untouched recovered body');
        expect(remainingReplays).toHaveLength(1);
      }
      expect(mutations).toEqual([]);
      bridge.resetForTest();
    },
  );

  it.each(['rolled-back', 'same-time', 'quota', 'unchanged'] as const)(
    'only supersedes the captured deferred snapshot on restart: %s',
    async (mode) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const deviceId = 'remote-host-1';
      const sessionKey = `deferred-replacement-${mode}`;
      const key = ownerPrefix + sessionKey;
      const now = Date.now();
      const original = {
        v: 1 as const,
        deviceId,
        sessionKey,
        revision: 5,
        updatedAt: now + 60_000,
        dirtyText: true,
        text: plainTextToComposerDocument('before rollback'),
      };
      expect(writePersistedRemoteComposerDraft(key, original)).toBe(true);
      const bridge = createBridge({ isKnownLocalSession: (sid) => sid === sessionKey });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      const local = plainTextToComposerDocument('local replay');
      activeText.set(sessionKey, local);
      const replacement = plainTextToComposerDocument('later offline edit');
      const saveReplacement = () => writePersistedRemoteComposerDraft(key, {
        ...original,
        text: replacement,
        updatedAt: mode === 'same-time' ? original.updatedAt : now + 5_000,
      });
      if (mode === 'quota') {
        const originalSetItem = Storage.prototype.setItem;
        const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, storageKey, value) {
          if (storageKey === 'cindy.localComposerDraftReplay.v1:' + key) {
            saveReplacement();
            throw new DOMException('quota', 'QuotaExceededError');
          }
          originalSetItem.call(this, storageKey, value);
        });
        try {
          bridge.stageLocalTextEdit(sessionKey, local);
        } finally {
          quota.mockRestore();
        }
        expect(readMissingHostDrafts(ownerPrefix)).toEqual([]);
      } else {
        bridge.stageLocalTextEdit(sessionKey, local);
        expect(readMissingHostDrafts(ownerPrefix)).toMatchObject([{ text: local }]);
        if (mode !== 'unchanged') expect(saveReplacement()).toBe(true);
      }
      bridge.resetForTest();
      activeText.clear();

      remoteInvoke.mockRejectedValue(new Error('peer offline'));
      const restarted = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: (sid) => sid === sessionKey ? deviceId : null,
      });
      await restarted.hydrateOwner(ownerId, ownerPrefix);
      const expected = mode === 'unchanged' ? local : replacement;
      expect(activeText.get(sessionKey)).toEqual(expected);
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toMatchObject([
        { localKey: sessionKey, snapshot: { text: expected, dirtyText: true } },
      ]);
      restarted.resetForTest();
    },
  );

  it.each([
    ['snapshot-text-newer-than-gesture', 'text', true],
    ['snapshot-pending-clear-newer-than-gesture', 'pending-clear', true],
    ['control-replay-gesture-newer-than-snapshot', 'text', false],
  ] as const)(
    'compares effective edit times when selecting recovered text against persisted remote snapshot: %s',
    async (mode, snapshotKind, snapshotIsNewer) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const targetDeviceId = 'remote-host-1';
      const sessionKey = `rollback-snapshot-vs-replay-${mode}`;
      const key = ownerPrefix + sessionKey;
      const now = Date.now();
      const replayGestureAt = snapshotIsNewer ? now - 10_000 : now + 10_000;
      const replayOrderingAt = now + 60_000;
      const snapshotAt = now;
      const replayDoc = plainTextToComposerDocument('rolled-back replay body');
      const peerDoc = plainTextToComposerDocument('newer peer snapshot body');

      let hostDraft: ComposerDraftRecord | null = snapshotKind === 'text'
        ? {
            sessionKey,
            text: 'newer peer snapshot body',
            richDoc: peerDoc as Record<string, unknown>,
            richDocText: 'newer peer snapshot body',
            attachments: [],
            revision: 5,
            updatedAt: snapshotAt,
          }
        : null;

      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: targetDeviceId,
        sessionKey,
        text: snapshotKind === 'text' ? peerDoc : null,
        updatedAt: snapshotAt,
        revision: 5,
        ...(snapshotKind === 'pending-clear'
          ? { pendingClear: { reason: 'manual', clearedAt: snapshotAt, baseRevision: 5 } }
          : {}),
      })).toBe(true);

      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1,
        text: replayDoc,
        updatedAt: replayOrderingAt,
        gestureAt: replayGestureAt,
        missingHostHandler: true,
      })).toBe(true);

      const mutations: ComposerDraftMutation[] = [];
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return { sessionKey, draft: hostDraft, revision: hostDraft?.revision ?? 5 };
        }
        const mutation = args[0] as ComposerDraftMutation;
        mutations.push(mutation);
        if (mutation.op === 'setText') {
          const nextRev = (hostDraft?.revision ?? 5) + 1;
          hostDraft = {
            sessionKey,
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            richDocText: mutation.text,
            attachments: [],
            revision: nextRev,
            updatedAt: Math.max(snapshotAt, mutation.updatedAt ?? now),
          };
          return { applied: true, draft: hostDraft, revision: nextRev };
        }
        if (mutation.op === 'clear') {
          hostDraft = null;
          return { applied: true, draft: null, revision: 6, clearedAt: snapshotAt };
        }
        return { applied: true, draft: hostDraft, revision: hostDraft?.revision ?? 5 };
      });

      const bridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? targetDeviceId : null),
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      await bridge.syncRemoteDraft(targetDeviceId, sessionKey);
      bridge.resetForTest();

      const remainingReplays = readMissingHostDrafts(ownerPrefix).filter(
        (draft) => draft.sessionId === sessionKey,
      );
      const setTextOps = mutations.filter(
        (m): m is Extract<ComposerDraftMutation, { op: 'setText' }> => m.op === 'setText',
      );
      if (snapshotIsNewer) {
        expect(setTextOps).toEqual([]);
        expect(remainingReplays).toEqual([]);
        if (snapshotKind === 'text') {
          expect(hostDraft?.text).toBe('newer peer snapshot body');
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('newer peer snapshot body');
        } else {
          expect(hostDraft).toBeNull();
          expect(activeText.get(sessionKey) ?? null).toBeNull();
        }
      } else {
        expect(setTextOps).toHaveLength(1);
        expect(setTextOps[0]).toEqual(expect.objectContaining({
          op: 'setText',
          sessionKey,
          text: 'rolled-back replay body',
          baseRevision: 5,
          updatedAt: replayGestureAt,
        }));
        expect(hostDraft?.text).toBe('rolled-back replay body');
      }
    },
  );

  it.each([
    'guarded-same-ts',
    'quota-tie-older-gesture',
    'guarded-clear-older-gesture',
    'control-later-gesture-quota',
  ] as const)(
    'preserves newer durable replay over blocked or older in-memory pending edits on resumeLegacyDrafts: %s',
    async (mode) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const targetDeviceId = 'remote-host-1';
      const sessionKey = `two-window-guarded-replay-resume-${mode}`;
      const key = ownerPrefix + sessionKey;
      const savedAt = Date.now() + 60_000;
      const earlierGestureAt = savedAt - 120_000;
      const laterGestureAt = earlierGestureAt + 5_000;
      const latestGestureAt = laterGestureAt + 5_000;
      const initialDoc = plainTextToComposerDocument('initial future replay');
      const window1Doc = plainTextToComposerDocument('window 1 edit');
      const window2Doc = plainTextToComposerDocument('window 2 newer edit');

      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1,
        text: initialDoc,
        updatedAt: savedAt,
        missingHostHandler: true,
      })).toBe(true);

      if (mode === 'guarded-clear-older-gesture') {
        expect(writePersistedRemoteComposerDraft(key, {
          v: 1,
          deviceId: targetDeviceId,
          sessionKey,
          text: initialDoc,
          updatedAt: savedAt - 10,
          revision: 3,
          dirtyText: true,
        })).toBe(true);
      }

      let resolvedRemoteDevice: string | null = null;
      const hostState: { draft: ComposerDraftRecord | null } = { draft: null };
      const mutations: ComposerDraftMutation[] = [];
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return { sessionKey, draft: hostState.draft, revision: hostState.draft?.revision ?? 3 };
        }
        const mutation = args[0] as ComposerDraftMutation;
        mutations.push(mutation);
        if (mutation.op === 'setText') {
          const nextRev = (hostState.draft?.revision ?? 3) + 1;
          hostState.draft = {
            sessionKey,
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            richDocText: mutation.text,
            attachments: [],
            revision: nextRev,
            updatedAt: mutation.updatedAt ?? laterGestureAt,
          };
          return { applied: true, draft: hostState.draft, revision: nextRev };
        }
        if (mutation.op === 'clear') {
          const nextRev = (hostState.draft?.revision ?? 3) + 1;
          hostState.draft = null;
          return { applied: true, draft: null, revision: nextRev, clearedAt: earlierGestureAt };
        }
        return { applied: true, draft: hostState.draft, revision: hostState.draft?.revision ?? 3 };
      });

      const listMissingErr = new Error("No handler registered for 'composer-draft:list'");
      let currentNow = earlierGestureAt;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentNow);
      try {
        localList.mockRejectedValueOnce(listMissingErr);
        const window1 = createBridge({
          isKnownLocalSession: () => mode === 'guarded-clear-older-gesture',
          resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
        });
        await window1.hydrateOwner(ownerId, ownerPrefix);

        localList.mockRejectedValueOnce(listMissingErr);
        const window2 = createBridge({
          isKnownLocalSession: () => false,
          resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
        });
        await window2.hydrateOwner(ownerId, ownerPrefix);

        if (mode === 'quota-tie-older-gesture' || mode === 'control-later-gesture-quota') {
          currentNow = mode === 'control-later-gesture-quota' ? latestGestureAt : earlierGestureAt;
          const originalSetItem = Storage.prototype.setItem;
          const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, storageKey, value) {
            if (storageKey === 'cindy.localComposerDraftReplay.v1:' + key) {
              throw new DOMException('quota', 'QuotaExceededError');
            }
            originalSetItem.call(this, storageKey, value);
          });
          try {
            window1.stageLocalTextEdit(sessionKey, window1Doc);
          } finally {
            quota.mockRestore();
          }

          currentNow = laterGestureAt;
          window2.stageLocalTextEdit(sessionKey, window2Doc);
        } else {
          currentNow = laterGestureAt;
          window2.stageLocalTextEdit(sessionKey, window2Doc);

          currentNow = earlierGestureAt;
          if (mode === 'guarded-clear-older-gesture') {
            localMutate.mockRejectedValueOnce(new Error("No handler registered for 'composer-draft:mutate'"));
            await window1.pushClear(sessionKey, 'manual');
          } else {
            window1.stageLocalTextEdit(sessionKey, window1Doc);
          }
        }

        expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([
          expect.objectContaining({
            sessionId: sessionKey,
            text: window2Doc,
            updatedAt: savedAt + 1,
            gestureAt: laterGestureAt,
          }),
        ]);

        resolvedRemoteDevice = targetDeviceId;
        window1.resumeLegacyDrafts();
        await window1.syncRemoteDraft(targetDeviceId, sessionKey);
        await vi.waitFor(() => {
          expect(mutations.some((m) => m.op === 'setText')).toBe(true);
        });

        const expectedText = mode === 'control-later-gesture-quota' ? 'window 1 edit' : 'window 2 newer edit';
        expect(hostState.draft?.text).toBe(expectedText);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(expectedText);
        window2.resetForTest();
        window1.resetForTest();
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each([
    'pushclear-after-rollback',
    'nested-gesture-only-replay',
    'control-newer-clear',
  ] as const)(
    'arbitrates clear-only marked replay by pendingClear gesture time on restart: %s',
    async (mode) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const targetDeviceId = 'remote-host-1';
      const sessionKey = `clear-replay-gesture-arbitration-${mode}`;
      const key = ownerPrefix + sessionKey;
      const futureSnapshotAt = Date.now() + 120_000;
      const clearGestureAt = futureSnapshotAt - 110_000;
      const replacementTextAt = mode === 'control-newer-clear'
        ? clearGestureAt - 5_000
        : clearGestureAt + 5_000;
      const originalDoc = plainTextToComposerDocument('stale future snapshot');
      const newerOfflineDoc = plainTextToComposerDocument('newer offline window text');

      const initialSnapshot = {
        v: 1 as const,
        deviceId: targetDeviceId,
        sessionKey,
        text: originalDoc,
        updatedAt: futureSnapshotAt,
        revision: 4,
        dirtyText: true,
      };
      expect(writePersistedRemoteComposerDraft(key, initialSnapshot)).toBe(true);

      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(clearGestureAt);
      try {
        if (mode === 'nested-gesture-only-replay') {
          expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
            v: 1,
            text: { type: 'doc', content: [] },
            updatedAt: futureSnapshotAt + 1,
            supersededSnapshot: captureRemoteSnapshotVersion(initialSnapshot),
            missingHostHandler: true,
            pendingClear: {
              reason: 'manual',
              clearedAt: futureSnapshotAt + 1,
              gestureAt: clearGestureAt,
            },
          })).toBe(true);
        } else {
          localList.mockRejectedValueOnce(new Error("No handler registered for 'composer-draft:list'"));
          const window1 = createBridge({
            isKnownLocalSession: () => true,
            resolveRemoteSessionDeviceId: () => null,
          });
          await window1.hydrateOwner(ownerId, ownerPrefix);
          localMutate.mockRejectedValueOnce(new Error("No handler registered for 'composer-draft:mutate'"));
          await window1.pushClear(sessionKey, 'manual');
          window1.resetForTest();
        }

        expect(writePersistedRemoteComposerDraft(key, {
          v: 1,
          deviceId: targetDeviceId,
          sessionKey,
          text: newerOfflineDoc,
          updatedAt: replacementTextAt,
          revision: 4,
          dirtyText: true,
        })).toBe(true);

        const hostState: { draft: ComposerDraftRecord | null } = {
          draft: {
            sessionKey,
            text: 'host baseline',
            richDoc: plainTextToComposerDocument('host baseline'),
            richDocText: 'host baseline',
            attachments: [],
            revision: 4,
            updatedAt: replacementTextAt - 10_000,
          },
        };
        const mutations: ComposerDraftMutation[] = [];
        remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
          if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
            return { sessionKey, draft: hostState.draft, revision: hostState.draft?.revision ?? 4 };
          }
          const mutation = args[0] as ComposerDraftMutation;
          mutations.push(mutation);
          if (mutation.op === 'setText') {
            const nextRev = (hostState.draft?.revision ?? 4) + 1;
            hostState.draft = {
              sessionKey,
              text: mutation.text,
              richDoc: mutation.richDoc ?? undefined,
              richDocText: mutation.text,
              attachments: [],
              revision: nextRev,
              updatedAt: mutation.updatedAt ?? replacementTextAt,
            };
            return { applied: true, draft: hostState.draft, revision: nextRev };
          }
          if (mutation.op === 'clear') {
            const nextRev = (hostState.draft?.revision ?? 4) + 1;
            hostState.draft = null;
            return { applied: true, draft: null, revision: nextRev, clearedAt: mutation.updatedAt ?? clearGestureAt };
          }
          return { applied: true, draft: hostState.draft, revision: hostState.draft?.revision ?? 4 };
        });

        localList.mockResolvedValueOnce({ drafts: [] });
        const restarted = createBridge({
          isKnownLocalSession: () => false,
          resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? targetDeviceId : null),
        });
        await restarted.hydrateOwner(ownerId, ownerPrefix);
        await restarted.syncRemoteDraft(targetDeviceId, sessionKey);

        if (mode === 'control-newer-clear') {
          await vi.waitFor(() => {
            expect(mutations.some((m) => m.op === 'clear')).toBe(true);
          });
          expect(mutations.some((m) => m.op === 'setText')).toBe(false);
          expect(hostState.draft).toBeNull();
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('');
        } else {
          await vi.waitFor(() => {
            expect(mutations.some((m) => m.op === 'setText')).toBe(true);
          });
          expect(mutations.some((m) => m.op === 'clear')).toBe(false);
          expect(hostState.draft?.text).toBe('newer offline window text');
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('newer offline window text');
          expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
        }
        restarted.resetForTest();
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each([
    'older-clear-leaves-empty',
    'older-clear-then-attachment-only',
    'covering-clear-retires',
  ] as const)(
    'checks observed clear coverage before retiring a marked replay during in-flight attachment list: %s',
    async (mode) => {
      const sessionKey = `inflight-clear-replay-${mode}`;
      const fallbackText = await seedMissingHandlerDraft(sessionKey);
      const [seededReplay] = readMissingHostDrafts(ownerPrefix);
      expect(seededReplay?.sessionId).toBe(sessionKey);
      const replayAt = seededReplay!.updatedAt;
      const clearedAt = mode === 'covering-clear-retires' ? replayAt + 1000 : replayAt - 1000;
      const file1 = { ...hostImage(), id: 'att-1' };
      const file2 = { ...hostImage(), id: 'att-2' };

      let resolveInitialList!: (value: ComposerDraftListResult) => void;
      const initialListPromise = new Promise<ComposerDraftListResult>((resolve) => {
        resolveInitialList = resolve;
      });
      const seenSetText: ComposerDraftMutation[] = [];
      let hostRevision = mode === 'older-clear-then-attachment-only' ? 3 : 2;
      let hostDraft: ComposerDraftRecord | null = mode === 'older-clear-then-attachment-only'
        ? {
            sessionKey,
            text: '',
            attachments: [file2],
            revision: 3,
            updatedAt: replayAt - 500,
          }
        : null;

      localList.mockReset();
      localList
        .mockImplementationOnce(() => initialListPromise)
        .mockImplementation(async () => ({
          revision: hostRevision,
          drafts: hostDraft ? [hostDraft] : [],
          clearedBySessionKey: hostDraft ? {} : { [sessionKey]: clearedAt },
        }));
      localMutate.mockReset();
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'setText' && mutation.sessionKey === sessionKey) {
          seenSetText.push(mutation);
          hostRevision += 1;
          hostDraft = {
            sessionKey,
            text: mutation.text,
            ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
            attachments: hostDraft?.attachments ?? [],
            revision: hostRevision,
            updatedAt: Math.max(hostDraft?.updatedAt ?? 0, mutation.updatedAt ?? replayAt),
          };
          return { applied: true, revision: hostRevision, draft: hostDraft };
        }
        return { applied: true, revision: hostRevision, draft: hostDraft };
      });

      const bridge = createBridge({
        isKnownLocalSession: (sid: string) => sid === sessionKey,
        resolveRemoteSessionDeviceId: () => null,
      });
      const hydratePromise = bridge.hydrateOwner(ownerId, ownerPrefix);
      await vi.waitFor(() => {
        expect(localList).toHaveBeenCalledTimes(1);
      });
      expect(localPushCb).not.toBeNull();

      localPushCb!(
        {
          op: 'clear',
          sessionKey,
          draft: null,
          revision: 2,
          updatedAt: clearedAt,
          clearedAt,
        },
        { dataOwnerId: ownerId, ownerGeneration: 1 },
      );

      resolveInitialList({
        revision: 1,
        drafts: [
          {
            sessionKey,
            text: '',
            attachments: [file1],
            revision: 1,
            updatedAt: replayAt - 2000,
          },
        ],
        clearedBySessionKey: {},
      });
      await hydratePromise;

      if (mode === 'covering-clear-retires') {
        expect(localList).toHaveBeenCalledTimes(1);
        expect(seenSetText).toHaveLength(0);
        expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('');
      } else if (mode === 'older-clear-leaves-empty') {
        expect(localList).toHaveBeenCalledTimes(2);
        expect(seenSetText).toHaveLength(0);
        expect(activeText.get(sessionKey)).toEqual(fallbackText);
        expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toHaveLength(1);

        bridge.resetForTest();
        activeText.clear();
        const restarted = createBridge({
          isKnownLocalSession: (sid: string) => sid === sessionKey,
          resolveRemoteSessionDeviceId: () => null,
        });
        await restarted.hydrateOwner(ownerId, ownerPrefix);
        expect(activeText.get(sessionKey)).toEqual(fallbackText);
        expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toHaveLength(1);
        restarted.resetForTest();
      } else {
        expect(localList).toHaveBeenCalledTimes(2);
        expect(seenSetText).toHaveLength(1);
        expect(seenSetText[0]).toMatchObject({ op: 'setText', baseRevision: 0, text: 'fallback' });
        expect(hostDraft?.text).toBe('fallback');
        expect(activeText.get(sessionKey)).toEqual(fallbackText);
        expect(activeAttachments.get(sessionKey)?.map((item) => item.id)).toEqual([file2.id]);
        expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
      }
    },
  );

  it.each([
    'locally-queued-edit',
    'locally-queued-after-clear',
    'marked-replay-applied',
    'marked-replay-rejected-draft',
    'marked-replay-cleared',
    'marked-replay-error',
    'legacy-import-applied',
  ] as const)(
    'rechecks device target after reconciliation write awaits and hands off to remote: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `reconcile-target-after-await-${mode}`;
      const now = Date.now();
      const recoveredDoc = plainTextToComposerDocument('recovered remote body');
      const isLegacy = mode === 'legacy-import-applied';
      if (isLegacy) {
        expect(writePersistedComposerDraft(ownerPrefix + sessionKey, recoveredDoc, now + 200)).toBe(true);
      } else {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + sessionKey, {
          v: 1,
          text: recoveredDoc,
          updatedAt: now + 200,
          missingHostHandler: true,
        })).toBe(true);
      }

      const file = { ...hostImage(), id: 'inflight-remote-file' };
      const initialLocalDraft: ComposerDraftRecord = {
        sessionKey,
        text: '',
        attachments: [file],
        revision: 2,
        updatedAt: now,
      };
      let localHostRevision = 2;
      const setTextStarted = Promise.withResolvers<void>();
      const releaseSetText = Promise.withResolvers<void>();
      const remoteHostState: { draft: ComposerDraftRecord | null; revision: number } = {
        draft: null,
        revision: 0,
      };

      localList.mockImplementation(async () => ({
        revision: localHostRevision,
        drafts: [initialLocalDraft],
        clearedBySessionKey: {},
      }));
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'importLegacy') {
          return { applied: false, draft: null, revision: localHostRevision };
        }
        if (mutation.op === 'setText' && mutation.sessionKey === sessionKey) {
          setTextStarted.resolve();
          await releaseSetText.promise;
          if (mode === 'marked-replay-error') {
            throw new Error('local host write failed');
          }
          localHostRevision += 1;
          if (mode === 'marked-replay-rejected-draft') {
            return {
              applied: false,
              revision: localHostRevision,
              draft: {
                ...initialLocalDraft,
                text: 'stale local peer text',
                revision: localHostRevision,
                updatedAt: now + 500,
              },
            };
          }
          if (mode === 'marked-replay-cleared') {
            return {
              applied: false,
              revision: localHostRevision,
              draft: null,
              clearedAt: now + 500,
            };
          }
          return {
            applied: true,
            revision: localHostRevision,
            draft: {
              ...initialLocalDraft,
              text: mutation.text,
              ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
              revision: localHostRevision,
              updatedAt: Math.max(initialLocalDraft.updatedAt, mutation.updatedAt ?? now),
            },
          };
        }
        return { applied: true, draft: null, revision: localHostRevision };
      });
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
          const mutation = args[0] as ComposerDraftMutation;
          if (mutation.op === 'setText' && mutation.sessionKey === sessionKey) {
            if (mutation.baseRevision !== undefined && mutation.baseRevision < remoteHostState.revision) {
              return { applied: false, revision: remoteHostState.revision, draft: remoteHostState.draft };
            }
            remoteHostState.revision += 1;
            remoteHostState.draft = {
              sessionKey,
              text: mutation.text,
              ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
              attachments: remoteHostState.draft?.attachments ?? [],
              revision: remoteHostState.revision,
              updatedAt: mutation.updatedAt ?? now + 200,
            };
            return { applied: true, revision: remoteHostState.revision, draft: remoteHostState.draft };
          }
        }
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return { sessionKey, revision: remoteHostState.revision, draft: remoteHostState.draft };
        }
        return { applied: true, revision: remoteHostState.revision, draft: remoteHostState.draft };
      });

      let resolvedRemoteDevice: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: (sid: string) => sid === sessionKey && resolvedRemoteDevice === null,
        resolveRemoteSessionDeviceId: (sid: string) => (sid === sessionKey ? resolvedRemoteDevice : null),
      });

      const hydrating = bridge.hydrateOwner(ownerId, ownerPrefix);
      await setTextStarted.promise;
      if (mode === 'locally-queued-edit' || mode === 'locally-queued-after-clear') {
        const afterClear = mode === 'locally-queued-after-clear';
        if (afterClear) activeText.set(sessionKey, null);
        const clearing = afterClear ? bridge.pushClear(sessionKey, 'manual') : undefined;
        const editAt = now + 300;
        const clock = vi.spyOn(Date, 'now').mockReturnValue(editAt);
        try {
          const edited = plainTextToComposerDocument('queued edit');
          activeText.set(sessionKey, edited);
          await bridge.pushText(sessionKey, edited);
          resolvedRemoteDevice = 'mac-mini';
          if (afterClear) {
            remoteHostState.revision = 1;
            remoteHostState.draft = {
              sessionKey, text: 'peer edit', attachments: [], revision: 1, updatedAt: now + 400,
            };
          }
          clock.mockReturnValue(now + 500);
          releaseSetText.resolve();
          await Promise.all([hydrating, clearing]);
          expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
            expect.objectContaining({ op: 'setText', text: 'queued edit', baseRevision: 0, updatedAt: editAt }),
          ]);
          expect(remoteHostState.draft).toMatchObject(afterClear
            ? { text: 'peer edit', revision: 1 }
            : { text: 'queued edit', updatedAt: editAt });
        } finally {
          clock.mockRestore();
        }
        return;
      }
      resolvedRemoteDevice = 'mac-mini';
      releaseSetText.resolve();
      await hydrating;

      await vi.waitFor(() => {
        expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toMatchObject([
          {
            localKey: sessionKey,
            snapshot: {
              deviceId: 'mac-mini',
              sessionKey,
              text: recoveredDoc,
              dirtyText: true,
            },
          },
        ]);
      });
      expect(activeText.get(sessionKey)).toEqual(recoveredDoc);

      await bridge.markRemoteDeviceReconnected('mac-mini');
      await vi.waitFor(() => {
        expect(remoteHostState.draft?.text).toBe('recovered remote body');
      });
      expect(activeText.get(sessionKey)).toEqual(recoveredDoc);
      expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
      if (isLegacy) {
        expect(readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
      }
      bridge.resetForTest();
    },
  );

  it.each([
    'edited-pending-replay-applied',
    'edited-pending-replay-error',
    'persisted-marked-replay-applied',
    'legacy-import-applied',
    'edited-pending-replay-cleared-before-list',
  ] as const)(
    'skips cleared recovery entries during remote handoff when ownership switches mid-reconciliation: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `reconcile-cleared-before-remote-handoff-${mode}`;
      const now = Date.now();
      const initialDoc = plainTextToComposerDocument('initial pending replay');
      const editedDoc = plainTextToComposerDocument('edited pending replay to clear');
      const isEditedReplay =
        mode === 'edited-pending-replay-applied' ||
        mode === 'edited-pending-replay-error' ||
        mode === 'edited-pending-replay-cleared-before-list';
      const isLegacy = mode === 'legacy-import-applied';

      if (isLegacy) {
        expect(writePersistedComposerDraft(ownerPrefix + sessionKey, editedDoc, now + 60_000)).toBe(true);
      } else {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + sessionKey, {
          v: 1,
          text: isEditedReplay ? initialDoc : editedDoc,
          updatedAt: isEditedReplay ? now + 100 : now + 60_000,
          missingHostHandler: true,
        })).toBe(true);
      }

      const file = { ...hostImage(), id: 'cleared-handoff-file' };
      const attachmentOnlyDraft: ComposerDraftRecord = {
        sessionKey,
        text: '',
        attachments: [file],
        revision: 2,
        updatedAt: now,
      };
      let localHostRevision = 2;
      let listMode: 'empty' | 'attachment-only' = isEditedReplay ? 'empty' : 'attachment-only';
      const secondListStarted = Promise.withResolvers<void>();
      const releaseSecondList = Promise.withResolvers<void>();
      const setTextStarted = Promise.withResolvers<void>();
      const releaseSetText = Promise.withResolvers<void>();
      const remoteMutations: ComposerDraftMutation[] = [];
      const remoteHostState: { draft: ComposerDraftRecord | null; revision: number } = {
        draft: null,
        revision: 0,
      };

      localList.mockImplementation(async () => {
        if (mode === 'edited-pending-replay-cleared-before-list' && listMode === 'attachment-only') {
          secondListStarted.resolve();
          await releaseSecondList.promise;
        }
        return {
          revision: localHostRevision,
          drafts: listMode === 'attachment-only' ? [attachmentOnlyDraft] : [],
          clearedBySessionKey: {},
        };
      });
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'importLegacy') {
          return { applied: false, draft: null, revision: localHostRevision };
        }
        if (mutation.op === 'setText' && mutation.sessionKey === sessionKey) {
          if (listMode === 'empty') {
            throw new Error("No handler registered for 'composer-draft:mutate'");
          }
          setTextStarted.resolve();
          await releaseSetText.promise;
          if (mode === 'edited-pending-replay-error') {
            throw new Error('local host reconcile write failed');
          }
          localHostRevision += 1;
          return {
            applied: true,
            revision: localHostRevision,
            draft: {
              ...attachmentOnlyDraft,
              text: mutation.text,
              ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
              revision: localHostRevision,
              updatedAt: Math.max(attachmentOnlyDraft.updatedAt, mutation.updatedAt ?? now),
            },
          };
        }
        return { applied: true, draft: null, revision: localHostRevision };
      });
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
          const mutation = args[0] as ComposerDraftMutation;
          remoteMutations.push(mutation);
          if (mutation.op === 'setText' && mutation.sessionKey === sessionKey) {
            remoteHostState.revision += 1;
            remoteHostState.draft = {
              sessionKey,
              text: mutation.text,
              ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
              attachments: remoteHostState.draft?.attachments ?? [],
              revision: remoteHostState.revision,
              updatedAt: mutation.updatedAt ?? now + 200,
            };
            return { applied: true, revision: remoteHostState.revision, draft: remoteHostState.draft };
          }
        }
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return { sessionKey, revision: remoteHostState.revision, draft: remoteHostState.draft };
        }
        return { applied: true, revision: remoteHostState.revision, draft: remoteHostState.draft };
      });

      let knownLocal = !isEditedReplay;
      let resolvedRemoteDevice: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: (sid: string) => sid === sessionKey && knownLocal && resolvedRemoteDevice === null,
        resolveRemoteSessionDeviceId: (sid: string) => (sid === sessionKey ? resolvedRemoteDevice : null),
      });

      if (isEditedReplay) {
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        expect(activeText.get(sessionKey)).toEqual(initialDoc);
        activeText.set(sessionKey, editedDoc);
        await bridge.pushText(sessionKey, editedDoc, { minUpdatedAt: now + 200 });
        listMode = 'attachment-only';
        knownLocal = true;
        bridge.resumeLegacyDrafts();
        if (mode === 'edited-pending-replay-cleared-before-list') {
          await secondListStarted.promise;
        } else {
          await setTextStarted.promise;
        }
      } else {
        const hydrating = bridge.hydrateOwner(ownerId, ownerPrefix);
        await setTextStarted.promise;
        activeText.set(sessionKey, null);
        const clearing = bridge.pushClear(sessionKey, 'manual');
        knownLocal = false;
        resolvedRemoteDevice = 'mac-mini';
        releaseSetText.resolve();
        await Promise.all([hydrating, clearing]);
      }

      if (isEditedReplay) {
        activeText.set(sessionKey, null);
        const clearing = bridge.pushClear(sessionKey, 'manual');
        knownLocal = false;
        resolvedRemoteDevice = 'mac-mini';
        if (mode === 'edited-pending-replay-cleared-before-list') {
          releaseSecondList.resolve();
        } else {
          releaseSetText.resolve();
        }
        await clearing;
      }

      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      await bridge.markRemoteDeviceReconnected('mac-mini');
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(activeText.get(sessionKey) ?? null).toBeNull();
      expect(remoteHostState.draft).toBeNull();
      expect(remoteMutations.filter((mutation) => mutation.op === 'setText')).toEqual([]);
      expect(
        readPersistedRemoteComposerDrafts(ownerPrefix).filter((entry) => entry.localKey === sessionKey),
      ).toEqual([]);
      expect(
        readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey),
      ).toEqual([]);
      if (isLegacy) {
        expect(
          readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey),
        ).toEqual([]);
      }
      bridge.resetForTest();
    },
  );

  it.each([
    'marked-replay-reconciles',
    'matched-clear',
    'standalone-matched-clear',
    'legacy-import-reconciles',
    'marked-replay-deferred-ownership',
    'marked-replay-preserved-when-reconcile-fails',
  ] as const)(
    'protects and reconciles recoveries against newer browser-comment-only host hydration: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: mode !== 'standalone-matched-clear' });
      const sessionKey = `browser-comment-only-hydration-${mode}`;
      const key = ownerPrefix + sessionKey;
      const now = Date.now();
      const recoveredDoc = plainTextToComposerDocument('recovered body over browser comment');
      const matchedClear = mode === 'matched-clear' || mode === 'standalone-matched-clear';
      const isLegacy = mode === 'legacy-import-reconciles';
      const failReconcile = mode === 'marked-replay-preserved-when-reconcile-fails';

      if (isLegacy) {
        expect(writePersistedComposerDraft(key, recoveredDoc, now - 5_000)).toBe(true);
      } else {
        expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
          v: 1,
          text: recoveredDoc,
          updatedAt: now - 5_000,
          missingHostHandler: true,
          ...(matchedClear ? { localClearBaseline: { revision: 1, clearedAt: now - 1000, requestedAt: now - 6000 } } : {}),
        })).toBe(true);
      }

      const browserComment = hostBrowserComment(now);

      let hostDraft: ComposerDraftRecord = {
        sessionKey,
        text: '',
        attachments: [],
        browserComments: [browserComment],
        revision: 2,
        updatedAt: now,
      };
      const setTextMutations: Array<Extract<ComposerDraftMutation, { op: 'setText' }>> = [];

      localList.mockImplementation(async () => ({
        revision: hostDraft.revision,
        drafts: [hostDraft],
        ...(matchedClear ? {
          clearedBySessionKey: { [sessionKey]: now - 1000 },
          localClearRequestedAtBySessionKey: { [sessionKey]: now - 6000 },
        } : {}),
      }));
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'importLegacy') {
          return { applied: false, draft: null, revision: hostDraft.revision };
        }
        if (mutation.op === 'setText') {
          setTextMutations.push(mutation);
          if (failReconcile) {
            throw new Error('temporary host write failure');
          }
          hostDraft = {
            ...hostDraft,
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            richDocText: mutation.text,
            revision: hostDraft.revision + 1,
            updatedAt: Math.max(hostDraft.updatedAt, mutation.updatedAt ?? now),
          };
          return { applied: true, draft: hostDraft, revision: hostDraft.revision };
        }
        return { applied: true, draft: hostDraft, revision: hostDraft.revision };
      });

      let knownLocal = mode !== 'marked-replay-deferred-ownership';
      const bridge = createBridge({
        isKnownLocalSession: (sid: string) => knownLocal && sid === sessionKey,
        resolveRemoteSessionDeviceId: () => null,
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);

      if (!knownLocal) {
        expect(setTextMutations).toHaveLength(0);
        knownLocal = true;
        bridge.resumeLegacyDrafts();
        await vi.waitFor(() => expect(setTextMutations).toHaveLength(1));
      }
      expect(setTextMutations).toHaveLength(1);
      expect(setTextMutations[0]).toEqual(expect.objectContaining({
        op: 'setText',
        sessionKey,
        text: 'recovered body over browser comment',
        baseRevision: matchedClear ? 1 : 0,
      }));
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(
        'recovered body over browser comment',
      );
      if (failReconcile) {
        expect(hostDraft.text).toBe('');
        expect(
          readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey),
        ).toHaveLength(1);
      } else {
        expect(hostDraft.text).toBe('recovered body over browser comment');
        expect(hostDraft.browserComments).toEqual([browserComment]);
        expect(
          readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey),
        ).toEqual([]);
        expect(
          readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey),
        ).toEqual([]);
      }
      bridge.resetForTest();
    },
  );

  it.each([
    'echo-before-ack',
    'echo-after-ack',
    'peer-newer-write',
  ] as const)(
    'uses effective local edit time instead of Host receipt time when retiring recoveries: %s',
    async (mode) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = `local-echo-receipt-time-${mode}`;
      const key = ownerPrefix + sessionKey;
      const baseTime = Date.now() - 10_000;
      const tOlderLegacy = baseTime + 20;
      const tReplayA = baseTime + 40;
      const tReplayB = baseTime + 70;
      const tHostReceipt = baseTime + 100;
      const docOlderLegacy = plainTextToComposerDocument('older legacy draft');
      const docA = plainTextToComposerDocument('replay draft A');
      const docB = plainTextToComposerDocument('newer peer replay B');
      const docC = plainTextToComposerDocument('genuinely newer host text C');

      expect(writePersistedComposerDraft(key, docOlderLegacy, tOlderLegacy)).toBe(true);
      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1,
        text: docA,
        updatedAt: tReplayA,
        missingHostHandler: true,
      })).toBe(true);

      const attachment: ComposerDraftAttachment = {
        id: 'att-reconcile-1',
        name: 'shot.png',
        mimeType: 'image/png',
        size: 512,
        ext: '.png',
        category: 'image',
        mediaUrl: `cindy-media://blobs/${'b'.repeat(64)}.png`,
        addedAt: baseTime + 30,
      };
      let hostDraft: ComposerDraftRecord = {
        sessionKey,
        text: '',
        attachments: [attachment],
        revision: 1,
        updatedAt: baseTime + 30,
      };

      localList.mockRejectedValueOnce(new Error("No handler registered for 'composerDraft:list'"));
      const bridge = createBridge({
        isKnownLocalSession: (sid: string) => sid === sessionKey,
        resolveRemoteSessionDeviceId: () => null,
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('replay draft A');

      const pendingSetText = Promise.withResolvers<ComposerDraftMutateResult>();
      const startedSetText = Promise.withResolvers<void>();
      localList.mockImplementation(async () => ({
        revision: hostDraft.revision,
        drafts: [hostDraft],
      }));
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'setText') {
          startedSetText.resolve();
          return await pendingSetText.promise;
        }
        return { applied: true, draft: hostDraft, revision: hostDraft.revision };
      });

      const reconcilePromise = bridge.hydrateOwner(ownerId, ownerPrefix);
      await startedSetText.promise;

      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1,
        text: docB,
        updatedAt: tReplayB,
        missingHostHandler: true,
      })).toBe(true);

      const pushedText = mode === 'peer-newer-write' ? 'genuinely newer host text C' : 'replay draft A';
      const pushedDoc = mode === 'peer-newer-write' ? docC : docA;
      const echoedDraft: ComposerDraftRecord = {
        ...hostDraft,
        text: pushedText,
        richDoc: pushedDoc as Record<string, unknown>,
        richDocText: pushedText,
        revision: 2,
        updatedAt: tHostReceipt,
      };
      hostDraft = echoedDraft;

      const emitEcho = () => {
        localPushCb?.(
          {
            sessionKey,
            op: 'setText',
            revision: echoedDraft.revision,
            updatedAt: tHostReceipt,
            draft: echoedDraft,
          },
          { dataOwnerId: ownerId, ownerGeneration: 1 },
        );
      };

      if (mode === 'echo-before-ack' || mode === 'peer-newer-write') {
        emitEcho();
        pendingSetText.resolve({
          applied: mode === 'echo-before-ack',
          draft: echoedDraft,
          revision: echoedDraft.revision,
        });
        await reconcilePromise;
      } else {
        pendingSetText.resolve({
          applied: true,
          draft: echoedDraft,
          revision: echoedDraft.revision,
        });
        await reconcilePromise;
        emitEcho();
      }

      expect(
        readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey),
      ).toEqual([]);

      if (mode === 'peer-newer-write') {
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('genuinely newer host text C');
        expect(
          readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey),
        ).toEqual([]);
      } else {
        const surviving = readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey);
        expect(surviving).toHaveLength(1);
        expect(composerDocumentToPlainText(surviving[0]!.text)).toBe('newer peer replay B');
        expect(surviving[0]!.updatedAt).toBe(tReplayB);

        if (mode === 'echo-after-ack') {
          await bridge.hydrateOwner(ownerId, ownerPrefix);
          const afterHydrate = readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey);
          expect(afterHydrate).toHaveLength(1);
          expect(composerDocumentToPlainText(afterHydrate[0]!.text)).toBe('newer peer replay B');
        }

        bridge.resetForTest();
        activeText.clear();
        localList.mockRejectedValueOnce(new Error("No handler registered for 'composerDraft:list'"));
        const restartedBridge = createBridge({
          isKnownLocalSession: (sid: string) => sid === sessionKey,
          resolveRemoteSessionDeviceId: () => null,
        });
        await restartedBridge.hydrateOwner(ownerId, ownerPrefix);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('newer peer replay B');
        restartedBridge.resetForTest();
        return;
      }

      bridge.resetForTest();
    },
  );

  it.each([
    ['rejection', 10, false],
    ['rejection', 30, true],
    ['addAttachment', 10, false],
    ['removeAttachment', 30, true],
    ['setText', 10, false],
  ] as const)(
    'preserves queued remote edit baseline across %s at offset %i',
    async (event, retypeOffsetMs, retypeShouldWin) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const targetDeviceId = 'mac-mini';
      const sessionKey = `queued-baseline-${event}-${retypeOffsetMs}`;
      const baseTime = 1_700_000_000_000;
      const docInitial = plainTextToComposerDocument('initial');
      const docA = plainTextToComposerDocument('draft A');
      const docC = plainTextToComposerDocument('intermediate C');
      const docB = plainTextToComposerDocument('peer draft B');

      let hostDraft: ComposerDraftRecord = {
        sessionKey,
        text: 'initial',
        richDoc: docInitial,
        richDocText: 'initial',
        attachments: [],
        revision: 1,
        updatedAt: baseTime,
      };
      const setTextMutations: Array<Extract<ComposerDraftMutation, { op: 'setText' }>> = [];
      let releaseFirst!: (res: ComposerDraftMutateResult) => void;

      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return { sessionKey, draft: hostDraft, revision: hostDraft.revision };
        }
        const mutation = args[0] as ComposerDraftMutation;
        if (mutation.op === 'setText') {
          setTextMutations.push(mutation);
          if (setTextMutations.length === 1) {
            return await new Promise<ComposerDraftMutateResult>((resolve) => {
              releaseFirst = resolve;
            });
          }
          const incomingAt = mutation.updatedAt ?? baseTime;
          const staleByBaseline =
            mutation.baseRevision !== undefined &&
            mutation.baseRevision < hostDraft.revision &&
            incomingAt < hostDraft.updatedAt;
          if (staleByBaseline) {
            return { applied: false, draft: hostDraft, revision: hostDraft.revision };
          }
          hostDraft = {
            sessionKey,
            text: mutation.text,
            ...(mutation.richDoc ? { richDoc: mutation.richDoc, richDocText: mutation.text } : {}),
            attachments: [],
            revision: hostDraft.revision + 1,
            updatedAt: incomingAt,
          };
          return { applied: true, draft: hostDraft, revision: hostDraft.revision };
        }
        return { applied: true, draft: hostDraft, revision: hostDraft.revision };
      });

      const bridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: (sid: string) => (sid === sessionKey ? targetDeviceId : null),
      });
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      await bridge.syncRemoteDraft(targetDeviceId, sessionKey);

      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseTime + 5);
      let firstPush!: Promise<void>;
      try {
        activeText.set(sessionKey, docA);
        firstPush = bridge.pushText(sessionKey, docA);
        await vi.waitFor(() => expect(setTextMutations).toHaveLength(1));

        nowSpy.mockReturnValue(baseTime + 7);
        activeText.set(sessionKey, docC);
        await bridge.pushText(sessionKey, docC);

        nowSpy.mockReturnValue(baseTime + retypeOffsetMs);
        activeText.set(sessionKey, docA);
        await bridge.pushText(sessionKey, docA);
      } finally {
        nowSpy.mockRestore();
      }

      hostDraft = {
        sessionKey,
        text: 'peer draft B',
        richDoc: docB,
        richDocText: 'peer draft B',
        attachments: event === 'addAttachment' ? [hostImage()] : [],
        revision: event === 'rejection' ? 2 : 4,
        updatedAt: baseTime + 20,
      };
      const peerRevision = hostDraft.revision;
      if (event === 'rejection') {
        releaseFirst({ applied: false, draft: hostDraft, revision: peerRevision });
      } else {
        remotePushCb?.({
          deviceId: targetDeviceId,
          channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
          payload: { sessionKey, op: event, revision: peerRevision, updatedAt: hostDraft.updatedAt, draft: hostDraft },
        });
        releaseFirst({
          applied: true,
          revision: 2,
          draft: {
            sessionKey, text: 'draft A', richDoc: docA, richDocText: 'draft A',
            attachments: [], revision: 2, updatedAt: baseTime + 5,
          },
        });
      }
      await firstPush;
      await vi.waitFor(() => expect(setTextMutations).toHaveLength(2));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(setTextMutations[0]).toEqual(expect.objectContaining({
        op: 'setText',
        text: 'draft A',
        baseRevision: 1,
        updatedAt: baseTime + 5,
      }));
      expect(setTextMutations[1]).toEqual(expect.objectContaining({
        op: 'setText',
        text: 'draft A',
        baseRevision: 1,
        updatedAt: baseTime + retypeOffsetMs,
      }));
      if (retypeShouldWin) {
        expect(hostDraft.text).toBe('draft A');
        expect(hostDraft.revision).toBe(peerRevision + 1);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('draft A');
      } else {
        expect(hostDraft.text).toBe('peer draft B');
        expect(hostDraft.revision).toBe(peerRevision);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('peer draft B');
      }
      bridge.resetForTest();
    },
  );

  it('bounds superseded recovery retirement by Host effective time after clock rollback', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const sessionKey = 'clock-rollback-recovery-retirement-bound';
    const key = ownerPrefix + sessionKey;
    const now = Date.now();
    const futureWatermark = now + 60_000;
    const docReplayA = plainTextToComposerDocument('older replay A');
    const docLegacyC = plainTextToComposerDocument('newer legacy C from other window');
    const docHostUpdate = plainTextToComposerDocument('host live update at t25');

    expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
      v: 1,
      text: docReplayA,
      updatedAt: futureWatermark + 2,
      gestureAt: now - 10_000,
      missingHostHandler: true,
    })).toBe(true);
    localList.mockRejectedValueOnce(new Error('No handler registered'));

    const bridge = createBridge({
      isKnownLocalSession: (sid: string) => sid === sessionKey,
      resolveRemoteSessionDeviceId: () => null,
    });
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('older replay A');

    expect(writePersistedComposerDraft(key, docLegacyC, futureWatermark + 1, false, {
      gestureAt: now - 1_000,
    })).toBe(true);

    localPushCb?.(
      {
        sessionKey,
        op: 'setText',
        revision: 3,
        updatedAt: now - 5_000,
        draft: {
          sessionKey,
          text: 'host live update at t25',
          richDoc: docHostUpdate,
          richDocText: 'host live update at t25',
          attachments: [],
          revision: 3,
          updatedAt: now - 5_000,
        },
      },
      { dataOwnerId: ownerId, ownerGeneration: 1 },
    );

    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('host live update at t25');
    expect(
      readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey),
    ).toEqual([]);
    const remainingLegacy = readPersistedComposerDrafts(ownerPrefix).find(
      (draft) => draft.sessionId === sessionKey,
    );
    expect(remainingLegacy).toBeDefined();
    expect(composerDocumentToPlainText(remainingLegacy?.text ?? null)).toBe(
      'newer legacy C from other window',
    );
    expect(remainingLegacy?.gestureAt).toBe(now - 1_000);
    bridge.resetForTest();
  });

  it.each(['ack', 'push', 'ack then push', 'push then ack'] as const)(
    'keeps a later window edit across a delayed Host confirmation and restart: %s',
    async (confirmation) => {
      setDataOwnerGeneration(ownerId, 1);
      Object.assign(window.electronAPI!, { hostClientMode: true });
      const sessionKey = 'remote-sess-delayed-confirmation';
      const key = ownerPrefix + sessionKey;
      const editAt = Date.now() - 50;
      const text = plainTextToComposerDocument('first');
      const later = plainTextToComposerDocument('later');
      const draft = {
        sessionKey, text: 'first', richDoc: text, richDocText: 'first',
        revision: 1, attachments: [], updatedAt: editAt + 50,
      };
      const push = () => remotePushCb?.({
        deviceId: 'mac-mini',
        channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
        payload: { sessionKey, op: 'setText', revision: 1, draft, updatedAt: draft.updatedAt },
      });
      const bridge = createBridge();
      await bridge.hydrateOwner(ownerId, ownerPrefix);
      activeText.set(sessionKey, text);
      const reply = Promise.withResolvers<ComposerDraftMutateResult>();
      remoteInvoke.mockReturnValueOnce(reply.promise);
      const sent = bridge.pushText(sessionKey, text, { gestureAt: editAt });
      expect(writePersistedComposerDraft(key, later, editAt + 20)).toBe(true);
      if (confirmation === 'push' || confirmation === 'push then ack') push();
      if (confirmation === 'push') {
        reply.reject(new Error('[NOT_CONNECTED] response lost'));
      } else {
        reply.resolve({ applied: true, revision: 1, draft });
      }
      await sent;
      if (confirmation === 'ack then push') push();
      const [entry] = readPersistedRemoteComposerDrafts(ownerPrefix);
      expect(entry?.snapshot).toMatchObject({ updatedAt: draft.updatedAt, textUpdatedAt: editAt });
      expect(entry?.snapshot.dirtyText).toBeUndefined();
      bridge.resetForTest();
      activeText.clear();
      const restarted = createBridge();
      await restarted.hydrateOwner(ownerId, ownerPrefix);
      expect(activeText.get(sessionKey)).toEqual(later);
      expect(readPersistedRemoteComposerDrafts(ownerPrefix)[0]?.snapshot).toMatchObject({
        text: later, dirtyText: true, revision: 1, updatedAt: editAt + 20,
      });
    },
  );

  it('guards remote ACK snapshot writes against equal-watermark competing edits after clock rollback', async () => {
    setDataOwnerGeneration(ownerId, 1);
    Object.assign(window.electronAPI!, { hostClientMode: true });
    const targetDeviceId = 'mac-mini';
    const sessionKey = 'clock-rollback-equal-watermark-ack';
    const key = ownerPrefix + sessionKey;
    const now = Date.now();
    const futureWatermark = now + 60_000;
    const timeA = now - 10_000;
    const timeB = now - 2_000;
    const docA = plainTextToComposerDocument('window 1 edit A');
    const docB = plainTextToComposerDocument('window 2 later edit B');

    expect(writePersistedRemoteComposerDraft(key, {
      v: 1,
      deviceId: targetDeviceId,
      sessionKey,
      text: null,
      updatedAt: futureWatermark,
      revision: 1,
      pendingClear: {
        reason: 'sent',
        baseRevision: 1,
        clearedAt: futureWatermark,
        gestureAt: timeA - 5_000,
      },
    })).toBe(true);

    let releaseSetTextA!: (res: ComposerDraftMutateResult) => void;
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey, draft: null, revision: 1 };
      }
      const mutation = args[0] as ComposerDraftMutation;
      if (mutation.op === 'clear') {
        return { applied: true, draft: null, revision: 2, clearedAt: timeA - 5_000 };
      }
      if (mutation.op === 'setText') {
        return await new Promise<ComposerDraftMutateResult>((resolve) => {
          releaseSetTextA = resolve;
        });
      }
      return { applied: true, draft: null, revision: 2 };
    });

    const bridge = createBridge({
      isKnownLocalSession: () => false,
      resolveRemoteSessionDeviceId: (sid: string) => (sid === sessionKey ? targetDeviceId : null),
    });
    await bridge.hydrateOwner(ownerId, ownerPrefix);

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(timeA);
    let pushA!: Promise<void>;
    try {
      activeText.set(sessionKey, docA);
      pushA = bridge.pushText(sessionKey, docA);
      await vi.waitFor(() => expect(releaseSetTextA).toBeTypeOf('function'));
    } finally {
      nowSpy.mockRestore();
    }

    expect(writePersistedRemoteComposerDraft(key, {
      v: 1,
      deviceId: targetDeviceId,
      sessionKey,
      text: docB,
      updatedAt: futureWatermark + 1,
      gestureAt: timeB,
      revision: 2,
      dirtyText: true,
    })).toBe(true);

    releaseSetTextA({
      applied: true,
      revision: 2,
      draft: {
        sessionKey,
        text: 'window 1 edit A',
        richDoc: docA,
        richDocText: 'window 1 edit A',
        attachments: [],
        revision: 2,
        updatedAt: timeA,
      },
    });
    await pushA;

    const persisted = readPersistedRemoteComposerDrafts(ownerPrefix).find(
      (entry) => entry.localKey === sessionKey,
    );
    expect(persisted?.snapshot.dirtyText).toBe(true);
    expect(composerDocumentToPlainText(persisted?.snapshot.text ?? null)).toBe('window 2 later edit B');
    expect(persisted?.snapshot.gestureAt).toBe(timeB);

    bridge.resetForTest();
    activeText.clear();
    const restarted = createBridge({
      isKnownLocalSession: () => false,
      resolveRemoteSessionDeviceId: (sid: string) => (sid === sessionKey ? targetDeviceId : null),
    });
    await restarted.hydrateOwner(ownerId, ownerPrefix);
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('window 2 later edit B');
    restarted.resetForTest();
  });

  it.each([
    ['stale-text', 'text', false],
    ['stale-clear', 'clear', false],
    ['newer-text-control', 'text', true],
  ] as const)(
    'does not promote attachment revision in deferred snapshot quota fallback: %s',
    async (mode, action, editIsNewer) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const targetDeviceId = 'remote-host-1';
      const sessionKey = `quota-fallback-attachment-baseline-${mode}`;
      const key = ownerPrefix + sessionKey;
      const hostNow = Date.now();
      const clientNow = editIsNewer ? hostNow + 5_000 : hostNow - 10_000;
      const fallbackDoc = plainTextToComposerDocument('quota fallback body');
      const att1: ComposerDraftAttachment = {
        id: 'att-1',
        name: 'note.txt',
        category: 'text',
        mimeType: 'text/plain',
        ext: '.txt',
        size: 10,
        addedAt: hostNow - 2_000,
      };

      let hostDraft: ComposerDraftRecord | null = {
        sessionKey,
        text: 'newer host body',
        attachments: [att1],
        revision: 5,
        updatedAt: hostNow,
      };
      let textCursor = { revision: 5, updatedAt: hostNow };

      expect(writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: targetDeviceId,
        sessionKey,
        text: null,
        updatedAt: hostNow - 20_000,
        revision: 5,
        pendingRemovedAttachmentIds: ['att-1'],
      })).toBe(true);

      localList.mockResolvedValue({ revision: 0, drafts: [], clearedBySessionKey: {} });
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(clientNow);
      const setItem = Storage.prototype.setItem;
      const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, storageKey, value) {
        if (storageKey === 'cindy.localComposerDraftReplay.v1:' + key) {
          throw new DOMException('quota', 'QuotaExceededError');
        }
        setItem.call(this, storageKey, value);
      });
      try {
        const firstBridge = createBridge({
          isKnownLocalSession: (sid) => sid === sessionKey,
          resolveRemoteSessionDeviceId: () => null,
        });
        await firstBridge.hydrateOwner(ownerId, ownerPrefix);
        if (action === 'clear') {
          await firstBridge.pushClear(sessionKey, 'manual');
        } else {
          firstBridge.stageLocalTextEdit(sessionKey, fallbackDoc);
        }
        firstBridge.resetForTest();
      } finally {
        quota.mockRestore();
        nowSpy.mockRestore();
      }

      const persistedSnapshots = readPersistedRemoteComposerDrafts(ownerPrefix).filter(
        (entry) => entry.localKey === sessionKey,
      );
      expect(persistedSnapshots).toHaveLength(1);
      expect(persistedSnapshots[0]!.snapshot.revision).toBe(5);
      expect(persistedSnapshots[0]!.snapshot.textBaseRevision).toBe(0);
      if (action === 'clear') {
        expect(persistedSnapshots[0]!.snapshot.pendingClear?.baseRevision).toBe(0);
      }

      const mutations: ComposerDraftMutation[] = [];
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return { sessionKey, draft: hostDraft, revision: hostDraft?.revision ?? 6 };
        }
        const mutation = args[0] as ComposerDraftMutation;
        mutations.push(mutation);
        if (mutation.op === 'removeAttachment') {
          if (hostDraft) {
            hostDraft = {
              ...hostDraft,
              attachments: hostDraft.attachments.filter((item) => item.id !== mutation.attachmentId),
              revision: hostDraft.revision + 1,
            };
          }
          return { applied: true, draft: hostDraft, revision: hostDraft?.revision ?? 6 };
        }
        if (mutation.op === 'setText') {
          const stale =
            mutation.baseRevision !== undefined &&
            mutation.baseRevision < textCursor.revision &&
            (mutation.updatedAt ?? 0) < textCursor.updatedAt;
          if (stale) {
            return { applied: false, draft: hostDraft, revision: hostDraft?.revision ?? 6 };
          }
          const nextRev = (hostDraft?.revision ?? 5) + 1;
          hostDraft = {
            sessionKey,
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            attachments: hostDraft?.attachments ?? [],
            revision: nextRev,
            updatedAt: Math.max(hostNow, mutation.updatedAt ?? hostNow),
          };
          textCursor = { revision: nextRev, updatedAt: hostDraft.updatedAt };
          return { applied: true, draft: hostDraft, revision: nextRev };
        }
        if (mutation.op === 'clear') {
          const stale =
            mutation.baseRevision !== undefined &&
            mutation.baseRevision < textCursor.revision &&
            (mutation.updatedAt ?? 0) < textCursor.updatedAt;
          if (stale) {
            return { applied: false, draft: hostDraft, revision: hostDraft?.revision ?? 6 };
          }
          const nextRev = (hostDraft?.revision ?? 5) + 1;
          hostDraft = null;
          textCursor = { revision: nextRev, updatedAt: Math.max(hostNow, mutation.updatedAt ?? hostNow) };
          return { applied: true, draft: null, revision: nextRev, clearedAt: textCursor.updatedAt };
        }
        return { applied: true, draft: hostDraft, revision: hostDraft?.revision ?? 5 };
      });

      activeText.clear();
      const restartedBridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? targetDeviceId : null),
      });
      await restartedBridge.hydrateOwner(ownerId, ownerPrefix);
      await restartedBridge.syncRemoteDraft(targetDeviceId, sessionKey);
      restartedBridge.resetForTest();

      if (action === 'clear') {
        const clearOp = mutations.find((m): m is Extract<ComposerDraftMutation, { op: 'clear' }> => m.op === 'clear');
        expect(clearOp).toEqual(expect.objectContaining({
          op: 'clear',
          sessionKey,
          baseRevision: 0,
          updatedAt: clientNow,
        }));
        expect(hostDraft?.text).toBe('newer host body');
      } else {
        const setTextOp = mutations.find(
          (m): m is Extract<ComposerDraftMutation, { op: 'setText' }> => m.op === 'setText',
        );
        expect(setTextOp).toEqual(expect.objectContaining({
          op: 'setText',
          sessionKey,
          text: 'quota fallback body',
          baseRevision: 0,
          updatedAt: clientNow,
        }));
        expect(hostDraft?.attachments).toEqual([]);
        if (editIsNewer) {
          expect(hostDraft?.text).toBe('quota fallback body');
        } else {
          expect(hostDraft?.text).toBe('newer host body');
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('newer host body');
        }
      }
    },
  );

  it.each([
    'legacy-replacement-remote-ack',
    'quota-edit-replacement-remote-ack',
    'remote-failure-keeps-initial',
  ] as const)(
    'handles captured startup marked replay retirement on non-empty remote setText: %s',
    async (mode) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const targetDeviceId = 'mac-mini';
      const sessionKey = `remote-ack-startup-replay-${mode}`;
      const key = ownerPrefix + sessionKey;
      const now = Date.now();
      const futureAt = now + 60_000;
      const originalDoc = plainTextToComposerDocument('future original replay');
      const replacementDoc = plainTextToComposerDocument('replacement draft text');

      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1,
        text: originalDoc,
        updatedAt: futureAt,
        missingHostHandler: true,
      })).toBe(true);
      if (mode !== 'quota-edit-replacement-remote-ack') {
        expect(writePersistedComposerDraft(key, replacementDoc, futureAt + 1)).toBe(true);
      } else {
        expect(writePersistedComposerDraft(key, plainTextToComposerDocument('older legacy'), now - 1_000)).toBe(true);
      }

      localList.mockResolvedValue({ revision: 0, drafts: [], clearedBySessionKey: {} });
      localMutate.mockRejectedValue(new Error("No handler registered for 'composer-draft:mutate'"));

      const remoteState: { draft: ComposerDraftRecord | null } = { draft: null };
      let remoteRev = 0;
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return { sessionKey, draft: remoteState.draft, revision: remoteRev };
        }
        const mutation = args[0] as ComposerDraftMutation;
        if (mutation.op === 'setText' && mutation.sessionKey === sessionKey) {
          if (mode === 'remote-failure-keeps-initial') {
            throw new Error('[NOT_CONNECTED] offline');
          }
          remoteRev += 1;
          remoteState.draft = {
            sessionKey,
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            attachments: [],
            revision: remoteRev,
            updatedAt: mutation.updatedAt ?? now,
          };
          return { applied: true, revision: remoteRev, draft: remoteState.draft };
        }
        return { applied: true, revision: remoteRev, draft: remoteState.draft };
      });

      const setItem = Storage.prototype.setItem;
      const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, storageKey, value) {
        if (storageKey === 'cindy.localComposerDraftReplay.v1:' + key) {
          throw new DOMException('quota', 'QuotaExceededError');
        }
        setItem.call(this, storageKey, value);
      });

      let knownLocal = mode !== 'quota-edit-replacement-remote-ack';
      let resolvedRemoteDevice: string | null = null;
      const bridge = createBridge({
        isKnownLocalSession: (sid) => sid === sessionKey && knownLocal && resolvedRemoteDevice === null,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? resolvedRemoteDevice : null),
      });
      try {
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        if (mode === 'quota-edit-replacement-remote-ack') {
          bridge.stageLocalTextEdit(sessionKey, replacementDoc);
          activeText.set(sessionKey, replacementDoc);
          knownLocal = true;
          bridge.resumeLegacyDrafts();
          await vi.waitFor(() => {
            expect(localMutate).toHaveBeenCalled();
          });
        } else {
          expect(activeText.get(sessionKey)).toEqual(replacementDoc);
        }
        expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toHaveLength(1);

        resolvedRemoteDevice = targetDeviceId;
        await bridge.pushText(sessionKey, replacementDoc);
      } finally {
        quota.mockRestore();
        bridge.resetForTest();
      }

      if (mode === 'remote-failure-keeps-initial') {
        expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toHaveLength(1);
        return;
      }

      expect(remoteState.draft?.text).toBe('replacement draft text');
      expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
      expect(readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);

      activeText.clear();
      let restartedRemoteDevice: string | null = null;
      const restartedBridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? restartedRemoteDevice : null),
      });
      await restartedBridge.hydrateOwner(ownerId, ownerPrefix);
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('replacement draft text');

      restartedRemoteDevice = targetDeviceId;
      restartedBridge.resumeLegacyDrafts();
      await restartedBridge.syncRemoteDraft(targetDeviceId, sessionKey);
      expect(remoteState.draft?.text).toBe('replacement draft text');
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('replacement draft text');
      restartedBridge.resetForTest();
    },
  );

  it.each([
    'reconcile-confirmed',
    'concurrent-replay-preserved',
    'reconcile-failure-keeps-initial',
  ] as const)(
    'retires captured initial marked replay by version after failed local import attachment reconciliation: %s',
    async (mode) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const sessionKey = `failed-local-import-reconcile-initial-${mode}`;
      const key = ownerPrefix + sessionKey;
      const now = Date.now();
      const futureAt = now + 60_000;
      const originalDoc = plainTextToComposerDocument('future original replay');
      const replacementDoc = plainTextToComposerDocument('replacement local draft');
      const concurrentDoc = plainTextToComposerDocument('concurrent window replay');
      const attachment = {
        id: 'att-1',
        name: 'spec.txt',
        mimeType: 'text/plain',
        size: 12,
        ext: '.txt',
        category: 'file' as const,
        addedAt: now - 500,
      };

      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1,
        text: originalDoc,
        updatedAt: futureAt,
        missingHostHandler: true,
      })).toBe(true);
      expect(writePersistedComposerDraft(key, plainTextToComposerDocument('older legacy'), now - 1_000)).toBe(true);

      const hostState: { draft: ComposerDraftRecord } = {
        draft: {
          sessionKey,
          text: '',
          attachments: [attachment],
          revision: 1,
          updatedAt: now - 500,
        },
      };
      let listMode: 'initial-empty' | 'missing-handler' | 'attachment-only' = 'initial-empty';
      localList.mockImplementation(async () => {
        if (listMode === 'missing-handler') {
          throw new Error("No handler registered for 'composer-draft:list'");
        }
        if (listMode === 'initial-empty') {
          return { revision: 0, drafts: [], clearedBySessionKey: {} };
        }
        return {
          revision: hostState.draft.revision,
          drafts: [hostState.draft],
          clearedBySessionKey: {},
        };
      });

      const setItem = Storage.prototype.setItem;
      let blockReplayQuota = true;
      const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, storageKey, value) {
        if (blockReplayQuota && storageKey === 'cindy.localComposerDraftReplay.v1:' + key) {
          throw new DOMException('quota', 'QuotaExceededError');
        }
        setItem.call(this, storageKey, value);
      });

      let allowReconcileSetText = false;
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'importLegacy') {
          throw new Error("No handler registered for 'composer-draft:mutate'");
        }
        if (mutation.op === 'setText' && mutation.sessionKey === sessionKey) {
          if (!allowReconcileSetText || mode === 'reconcile-failure-keeps-initial') {
            throw new Error('temporary host reconcile failure');
          }
          if (mode === 'concurrent-replay-preserved') {
            blockReplayQuota = false;
            expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
              v: 1,
              text: concurrentDoc,
              updatedAt: futureAt + 2,
              missingHostHandler: true,
            })).toBe(true);
          }
          hostState.draft = {
            ...hostState.draft,
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            richDocText: mutation.text,
            revision: hostState.draft.revision + 1,
            updatedAt: mutation.updatedAt ?? now,
          };
          return { applied: true, revision: hostState.draft.revision, draft: hostState.draft };
        }
        return { applied: true, revision: hostState.draft.revision, draft: hostState.draft };
      });

      let knownLocal = false;
      const bridge = createBridge({
        isKnownLocalSession: (sid) => sid === sessionKey && knownLocal,
        resolveRemoteSessionDeviceId: () => null,
      });
      try {
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        bridge.stageLocalTextEdit(sessionKey, replacementDoc);
        activeText.set(sessionKey, replacementDoc);
        expect(readPersistedComposerDrafts(ownerPrefix).find((draft) => draft.sessionId === sessionKey)?.text).toEqual(replacementDoc);
        expect(readMissingHostDrafts(ownerPrefix).find((draft) => draft.sessionId === sessionKey)?.text).toEqual(originalDoc);

        knownLocal = true;
        bridge.resumeLegacyDrafts();
        await vi.waitFor(() => {
          expect(localMutate).toHaveBeenCalledWith(
            expect.objectContaining({ op: 'importLegacy' }),
            expect.anything(),
          );
        });
        await Promise.resolve();
        await Promise.resolve();

        listMode = 'attachment-only';
        allowReconcileSetText = true;
        localMutate.mockClear();
        setDataOwnerGeneration(ownerId, 2);
        await vi.waitFor(() => {
          expect(localMutate).toHaveBeenCalledWith(
            expect.objectContaining({
              op: 'setText',
              sessionKey,
              text: 'replacement local draft',
              baseRevision: 0,
            }),
            expect.anything(),
          );
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(localMutate).not.toHaveBeenCalledWith(
          expect.objectContaining({ op: 'importLegacy' }),
          expect.anything(),
        );
      } finally {
        quota.mockRestore();
        bridge.resetForTest();
      }

      if (mode === 'reconcile-failure-keeps-initial') {
        expect(hostState.draft.text).toBe('');
        expect(readPersistedComposerDrafts(ownerPrefix).find((draft) => draft.sessionId === sessionKey)?.text).toEqual(replacementDoc);
        expect(readMissingHostDrafts(ownerPrefix).find((draft) => draft.sessionId === sessionKey)?.text).toEqual(originalDoc);
        return;
      }

      expect(hostState.draft.text).toBe('replacement local draft');
      expect(hostState.draft.updatedAt).toBeLessThan(futureAt);
      expect(readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);

      if (mode === 'concurrent-replay-preserved') {
        expect(readMissingHostDrafts(ownerPrefix).find((draft) => draft.sessionId === sessionKey)?.text).toEqual(concurrentDoc);
        return;
      }

      expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);

      activeText.clear();
      localMutate.mockClear();
      const restartedBridge = createBridge({
        isKnownLocalSession: (sid) => sid === sessionKey,
        resolveRemoteSessionDeviceId: () => null,
      });
      try {
        await restartedBridge.hydrateOwner(ownerId, ownerPrefix);
        expect(localMutate).not.toHaveBeenCalled();
        expect(hostState.draft.text).toBe('replacement local draft');
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('replacement local draft');
      } finally {
        restartedBridge.resetForTest();
      }
    },
  );

  it.each([
    ['synced-missed-peer-stale-replay', true, true, false],
    ['unsynced-missed-peer-stale-replay', false, true, false],
    ['synced-missed-peer-newer-replay-control', true, true, true],
    ['synced-same-body-clock-rollback-stale-replay', true, false, false],
  ] as const)(
    'preserves text-specific baseline on clean attachment-removal snapshots after clock rollback: %s',
    async (mode, hadInitialTextSync, peerEditedText, replayIsNewer) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const targetDeviceId = 'remote-host-1';
      const sessionKey = `clean-attachment-text-baseline-${mode}`;
      const key = ownerPrefix + sessionKey;
      const initialNow = Date.now();
      const hostBodyAt = peerEditedText ? initialNow + 20_000 : initialNow;
      const rolledBackNow = initialNow - 30_000;
      const replayAt = replayIsNewer ? hostBodyAt + 5_000 : peerEditedText ? initialNow + 10_000 : initialNow - 10_000;
      const oldDoc = plainTextToComposerDocument('initial synced body');
      const peerDoc = plainTextToComposerDocument('newer peer body');
      const replayDoc = plainTextToComposerDocument('marked replay body');
      const att1: ComposerDraftAttachment = {
        id: 'att-1',
        name: 'note.txt',
        category: 'text',
        mimeType: 'text/plain',
        ext: '.txt',
        size: 10,
        addedAt: initialNow - 1_000,
      };

      let hostDraft: ComposerDraftRecord = {
        sessionKey,
        text: 'initial synced body',
        richDoc: oldDoc as Record<string, unknown>,
        richDocText: 'initial synced body',
        attachments: [att1],
        revision: 1,
        updatedAt: initialNow,
      };
      let textCursor = { revision: 1, updatedAt: initialNow };
      let failRemoteGet = false;

      if (!hadInitialTextSync) {
        expect(writePersistedRemoteComposerDraft(key, {
          v: 1,
          deviceId: targetDeviceId,
          sessionKey,
          text: oldDoc,
          updatedAt: initialNow,
          revision: 1,
          pendingRemovedAttachmentIds: ['att-1'],
        })).toBe(true);
      }

      const mutations: ComposerDraftMutation[] = [];
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          if (failRemoteGet) throw new Error('peer disconnected before get');
          return { sessionKey, draft: hostDraft, revision: hostDraft.revision };
        }
        const mutation = args[0] as ComposerDraftMutation;
        mutations.push(mutation);
        if (mutation.op === 'removeAttachment') {
          hostDraft = {
            ...hostDraft,
            attachments: hostDraft.attachments.filter((item) => item.id !== mutation.attachmentId),
            revision: hostDraft.revision + 1,
          };
          return { applied: true, draft: hostDraft, revision: hostDraft.revision };
        }
        if (mutation.op === 'setText') {
          const stale =
            mutation.baseRevision !== undefined &&
            mutation.baseRevision < textCursor.revision &&
            (mutation.updatedAt ?? 0) < textCursor.updatedAt;
          if (stale) {
            return { applied: false, draft: hostDraft, revision: hostDraft.revision };
          }
          const nextRev = hostDraft.revision + 1;
          hostDraft = {
            ...hostDraft,
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            richDocText: mutation.text,
            revision: nextRev,
            updatedAt: Math.max(hostDraft.updatedAt, mutation.updatedAt ?? hostBodyAt),
          };
          textCursor = { revision: nextRev, updatedAt: hostDraft.updatedAt };
          return { applied: true, draft: hostDraft, revision: nextRev };
        }
        return { applied: true, draft: hostDraft, revision: hostDraft.revision };
      });

      const firstBridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? targetDeviceId : null),
      });
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(rolledBackNow);
      try {
        await firstBridge.hydrateOwner(ownerId, ownerPrefix);
        if (hadInitialTextSync) {
          await firstBridge.syncRemoteDraft(targetDeviceId, sessionKey);
          if (peerEditedText) {
            hostDraft = {
              ...hostDraft,
              text: 'newer peer body',
              richDoc: peerDoc as Record<string, unknown>,
              richDocText: 'newer peer body',
              revision: 2,
              updatedAt: hostBodyAt,
            };
            textCursor = { revision: 2, updatedAt: hostBodyAt };
          }
          await firstBridge.syncAttachmentDiff(sessionKey, []);
        } else {
          hostDraft = {
            ...hostDraft,
            text: 'newer peer body',
            richDoc: peerDoc as Record<string, unknown>,
            richDocText: 'newer peer body',
            revision: 2,
            updatedAt: hostBodyAt,
          };
          textCursor = { revision: 2, updatedAt: hostBodyAt };
          failRemoteGet = true;
          await firstBridge.syncRemoteDraft(targetDeviceId, sessionKey);
          failRemoteGet = false;
        }
        await vi.waitFor(() => {
          expect(mutations.some((m) => m.op === 'removeAttachment')).toBe(true);
        });
        await Promise.resolve();
        await Promise.resolve();
      } finally {
        nowSpy.mockRestore();
        firstBridge.resetForTest();
      }

      const persistedAfterRemove = readPersistedRemoteComposerDrafts(ownerPrefix).find(
        (entry) => entry.localKey === sessionKey,
      );
      expect(persistedAfterRemove).toBeDefined();
      expect(persistedAfterRemove!.snapshot.revision).toBe(peerEditedText ? 3 : 2);
      expect(persistedAfterRemove!.snapshot.textBaseRevision).toBe(hadInitialTextSync ? 1 : 0);
      if (hadInitialTextSync) {
        expect(persistedAfterRemove!.snapshot.updatedAt).toBeGreaterThanOrEqual(initialNow);
      }

      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1,
        text: replayDoc,
        updatedAt: replayAt,
        missingHostHandler: true,
      })).toBe(true);

      activeText.clear();
      activeAttachments.clear();
      mutations.length = 0;

      const restartedBridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? targetDeviceId : null),
      });
      try {
        await restartedBridge.hydrateOwner(ownerId, ownerPrefix);
        await restartedBridge.syncRemoteDraft(targetDeviceId, sessionKey);
      } finally {
        restartedBridge.resetForTest();
      }

      const setTextOps = mutations.filter(
        (m): m is Extract<ComposerDraftMutation, { op: 'setText' }> => m.op === 'setText',
      );
      if (!peerEditedText && !replayIsNewer) {
        expect(setTextOps).toEqual([]);
        expect(hostDraft.text).toBe('initial synced body');
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('initial synced body');
      } else if (replayIsNewer) {
        expect(setTextOps).toEqual([
          expect.objectContaining({
            op: 'setText',
            sessionKey,
            text: 'marked replay body',
            baseRevision: 1,
            updatedAt: replayAt,
          }),
        ]);
        expect(hostDraft.text).toBe('marked replay body');
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('marked replay body');
      } else {
        expect(setTextOps).toEqual([
          expect.objectContaining({
            op: 'setText',
            sessionKey,
            text: 'marked replay body',
            baseRevision: hadInitialTextSync ? 1 : 0,
            updatedAt: replayAt,
          }),
        ]);
        expect(hostDraft.text).toBe('newer peer body');
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('newer peer body');
      }
    },
  );

  it.each([
    ['peer-saved-newer-than-queued-edit', 20_000, 'peer B'],
    ['peer-saved-older-than-queued-edit', 7_000, 'A'],
  ] as const)(
    'preserves input timestamp when draining queued normal remote text after stale rejection: %s',
    async (mode, peerOffset, expectedWinner) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const targetDeviceId = 'remote-host-1';
      const sessionKey = `drain-normal-remote-queue-${mode}`;
      const baseNow = Date.now() - 100_000;
      const firstEditAt = baseNow + 5_000;
      const middleEditAt = baseNow + 8_000;
      const retypeAt = baseNow + 10_000;
      const peerEditAt = baseNow + peerOffset;
      const rejectionAt = baseNow + 30_000;
      const docInitial = plainTextToComposerDocument('initial');
      const docA = plainTextToComposerDocument('A');
      const docMid = plainTextToComposerDocument('A-mid');
      const docB = plainTextToComposerDocument('peer B');

      let hostDraft: ComposerDraftRecord = {
        sessionKey,
        text: 'initial',
        richDoc: docInitial as Record<string, unknown>,
        richDocText: 'initial',
        attachments: [],
        revision: 1,
        updatedAt: baseNow,
      };
      let textCursor = { revision: 1, updatedAt: baseNow };

      const firstSetTextStarted = Promise.withResolvers<void>();
      const releaseFirstSetText = Promise.withResolvers<void>();
      const setTextMutations: Array<Extract<ComposerDraftMutation, { op: 'setText' }>> = [];
      let firstSetTextHandled = false;

      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return { sessionKey, draft: hostDraft, revision: hostDraft.revision };
        }
        const mutation = args[0] as ComposerDraftMutation;
        if (mutation.op === 'setText') {
          setTextMutations.push(mutation);
          if (!firstSetTextHandled) {
            firstSetTextHandled = true;
            firstSetTextStarted.resolve();
            await releaseFirstSetText.promise;
            return { applied: false, draft: null, revision: 1, clearedAt: baseNow + 6_000 };
          }
          const stale =
            mutation.baseRevision !== undefined &&
            mutation.baseRevision < textCursor.revision &&
            (mutation.updatedAt ?? 0) < textCursor.updatedAt;
          if (stale) {
            return { applied: false, draft: hostDraft, revision: hostDraft.revision };
          }
          const nextRev = hostDraft.revision + 1;
          hostDraft = {
            ...hostDraft,
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            richDocText: mutation.text,
            revision: nextRev,
            updatedAt: Math.max(hostDraft.updatedAt, mutation.updatedAt ?? baseNow),
          };
          textCursor = { revision: nextRev, updatedAt: hostDraft.updatedAt };
          return { applied: true, draft: hostDraft, revision: nextRev };
        }
        return { applied: true, draft: hostDraft, revision: hostDraft.revision };
      });

      const bridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? targetDeviceId : null),
      });
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
      try {
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        await bridge.syncRemoteDraft(targetDeviceId, sessionKey);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('initial');

        nowSpy.mockReturnValue(firstEditAt);
        activeText.set(sessionKey, docA);
        const firstPush = bridge.pushText(sessionKey, docA);
        await firstSetTextStarted.promise;

        nowSpy.mockReturnValue(middleEditAt);
        activeText.set(sessionKey, docMid);
        await bridge.pushText(sessionKey, docMid);

        nowSpy.mockReturnValue(retypeAt);
        activeText.set(sessionKey, docA);
        await bridge.pushText(sessionKey, docA);

        hostDraft = {
          ...hostDraft,
          text: 'peer B',
          richDoc: docB as Record<string, unknown>,
          richDocText: 'peer B',
          revision: 2,
          updatedAt: peerEditAt,
        };
        textCursor = { revision: 2, updatedAt: peerEditAt };

        nowSpy.mockReturnValue(rejectionAt);
        releaseFirstSetText.resolve();
        await firstPush;
        await vi.waitFor(() => {
          expect(setTextMutations).toHaveLength(2);
        });
        await Promise.resolve();
        await Promise.resolve();

        expect(setTextMutations[1]).toMatchObject({
          op: 'setText',
          sessionKey,
          text: 'A',
          updatedAt: retypeAt,
        });
        expect(hostDraft.text).toBe(expectedWinner);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(expectedWinner);
      } finally {
        nowSpy.mockRestore();
        bridge.resetForTest();
      }
    },
  );

  it.each([
    ['recovery-newer-than-host-text', -80_000, false],
    ['host-text-newer-than-recovery-control', -40_000, false],
    ['offline-removal-preserved-across-older-remote-clear', -80_000, true],
  ] as const)(
    'preserves confirmed text time separately from attachment ordering time on clean snapshots: %s',
    async (mode, hostTextOffset, failRemoveOffline) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);
      const targetDeviceId = 'remote-host-1';
      const sessionKey = `clean-attachment-confirmed-text-time-${mode}`;
      const key = ownerPrefix + sessionKey;
      const removeAt = Date.now();
      const hostTextAt = removeAt + hostTextOffset;
      const recoveryGestureAt = removeAt - 50_000;
      const recoveryOrderAt = removeAt + 100_000;
      const hostDoc = plainTextToComposerDocument('host synced text');
      const recoveryDoc = plainTextToComposerDocument('clock-rollback recovery');
      const att1: ComposerDraftAttachment = {
        id: 'att-1',
        name: 'note.txt',
        category: 'text',
        mimeType: 'text/plain',
        ext: '.txt',
        size: 10,
        addedAt: hostTextAt,
      };

      let hostDraft: ComposerDraftRecord = {
        sessionKey,
        text: 'host synced text',
        richDoc: hostDoc as Record<string, unknown>,
        richDocText: 'host synced text',
        attachments: [att1],
        revision: 1,
        updatedAt: hostTextAt,
      };
      let textCursor = { revision: 1, updatedAt: hostTextAt };
      const mutations: ComposerDraftMutation[] = [];

      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return { sessionKey, draft: hostDraft, revision: hostDraft.revision };
        }
        const mutation = args[0] as ComposerDraftMutation;
        mutations.push(mutation);
        if (mutation.op === 'removeAttachment') {
          if (failRemoveOffline) throw new Error('peer offline');
          hostDraft = {
            ...hostDraft,
            attachments: hostDraft.attachments.filter((item) => item.id !== mutation.attachmentId),
            revision: hostDraft.revision + 1,
            updatedAt: removeAt,
          };
          return { applied: true, draft: hostDraft, revision: hostDraft.revision };
        }
        if (mutation.op === 'setText') {
          const stale =
            mutation.baseRevision !== undefined &&
            mutation.baseRevision < textCursor.revision &&
            (mutation.updatedAt ?? 0) < textCursor.updatedAt;
          if (stale) {
            return { applied: false, draft: hostDraft, revision: hostDraft.revision };
          }
          const nextRev = hostDraft.revision + 1;
          hostDraft = {
            ...hostDraft,
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            richDocText: mutation.text,
            revision: nextRev,
            updatedAt: Math.max(hostDraft.updatedAt, mutation.updatedAt ?? removeAt),
          };
          textCursor = { revision: nextRev, updatedAt: hostDraft.updatedAt };
          return { applied: true, draft: hostDraft, revision: nextRev };
        }
        return { applied: true, draft: hostDraft, revision: hostDraft.revision };
      });

      const firstBridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? targetDeviceId : null),
      });
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(removeAt);
      try {
        await firstBridge.hydrateOwner(ownerId, ownerPrefix);
        await firstBridge.syncRemoteDraft(targetDeviceId, sessionKey);
        expect(activeAttachments.get(sessionKey)?.map((item) => item.id)).toEqual(['att-1']);
        activeAttachments.set(sessionKey, []);
        await firstBridge.syncAttachmentDiff(sessionKey, []);
        await vi.waitFor(() => {
          expect(mutations.some((m) => m.op === 'removeAttachment')).toBe(true);
        });
        await Promise.resolve();
        await Promise.resolve();
      } finally {
        nowSpy.mockRestore();
        firstBridge.resetForTest();
      }

      const persisted = readPersistedRemoteComposerDrafts(ownerPrefix).find(
        (entry) => entry.localKey === sessionKey,
      );
      expect(persisted?.snapshot.updatedAt).toBe(removeAt);
      expect(persisted?.snapshot.textUpdatedAt).toBe(hostTextAt);
      expect(persisted?.snapshot.textBaseRevision ?? persisted?.snapshot.revision).toBe(1);

      if (failRemoveOffline) {
        expect(persisted?.snapshot.pendingRemovedAttachmentIds).toEqual(['att-1']);
        removePersistedRemoteComposerDraft(key, {
          deviceId: targetDeviceId,
          sessionKey,
          revision: 2,
          clearedAt: recoveryGestureAt,
        });
        const afterClear = readPersistedRemoteComposerDrafts(ownerPrefix).find(
          (entry) => entry.localKey === sessionKey,
        );
        expect(afterClear?.snapshot.text).toBeNull();
        expect(afterClear?.snapshot.textUpdatedAt).toBeUndefined();
        expect(afterClear?.snapshot.textBaseRevision).toBeUndefined();
        expect(afterClear?.snapshot.pendingRemovedAttachmentIds).toEqual(['att-1']);
        return;
      }

      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1,
        text: recoveryDoc,
        updatedAt: recoveryOrderAt,
        gestureAt: recoveryGestureAt,
        missingHostHandler: true,
      })).toBe(true);

      activeText.clear();
      activeAttachments.clear();
      mutations.length = 0;

      const restartedBridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? targetDeviceId : null),
      });
      try {
        await restartedBridge.hydrateOwner(ownerId, ownerPrefix);
        await restartedBridge.syncRemoteDraft(targetDeviceId, sessionKey);
      } finally {
        restartedBridge.resetForTest();
      }

      const recoveryShouldWin = recoveryGestureAt > hostTextAt;
      if (recoveryShouldWin) {
        expect(hostDraft.text).toBe('clock-rollback recovery');
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('clock-rollback recovery');
      } else {
        expect(hostDraft.text).toBe('host synced text');
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('host synced text');
        expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
      }
    },
  );

  it.each([
    {
      label: 'legacy-later-gesture',
      replayGestureOffset: -200,
      legacyGestureOffset: -100,
      expectedWinnerText: 'equal-watermark legacy body',
      expectedWinnerGestureOffset: -100,
    },
    {
      label: 'replay-later-gesture',
      replayGestureOffset: -100,
      legacyGestureOffset: -200,
      expectedWinnerText: 'equal-watermark replay body',
      expectedWinnerGestureOffset: -100,
    },
  ] as const)(
    'breaks equal-watermark local recovery ties by effective edit time in restore and attachment reconciliation: $label',
    async ({
      label,
      replayGestureOffset,
      legacyGestureOffset,
      expectedWinnerText,
      expectedWinnerGestureOffset,
    }) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);

      const sessionKey = `equal-watermark-tie-${label}`;
      const key = `${ownerPrefix}${sessionKey}`;
      const now = Date.now();
      const syntheticUpdatedAt = now + 60_000;
      const replayGestureAt = now + replayGestureOffset;
      const legacyGestureAt = now + legacyGestureOffset;
      const expectedGestureAt = now + expectedWinnerGestureOffset;
      const replayDoc = plainTextToComposerDocument('equal-watermark replay body');
      const legacyDoc = plainTextToComposerDocument('equal-watermark legacy body');
      const attachment = {
        id: 'att-tie-1',
        name: 'tie.txt',
        mimeType: 'text/plain',
        size: 16,
        ext: '.txt',
        category: 'file' as const,
        addedAt: now - 500,
      };

      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1,
        text: replayDoc,
        updatedAt: syntheticUpdatedAt,
        gestureAt: replayGestureAt,
        missingHostHandler: true,
      })).toBe(true);
      expect(writePersistedComposerDraft(key, legacyDoc, syntheticUpdatedAt, true, {
        gestureAt: legacyGestureAt,
      })).toBe(true);

      const hostState: { draft: ComposerDraftRecord } = {
        draft: {
          sessionKey,
          text: '',
          attachments: [attachment],
          revision: 1,
          updatedAt: now - 500,
        },
      };
      let listMode: 'missing-handler' | 'attachment-only' = 'missing-handler';
      localList.mockImplementation(async () => {
        if (listMode === 'missing-handler') {
          throw new Error("No handler registered for 'composer-draft:list'");
        }
        return {
          revision: hostState.draft.revision,
          drafts: [hostState.draft],
          clearedBySessionKey: {},
        };
      });
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'importLegacy') {
          throw new Error("No handler registered for 'composer-draft:mutate'");
        }
        if (mutation.op === 'setText' && mutation.sessionKey === sessionKey) {
          hostState.draft = {
            ...hostState.draft,
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            richDocText: mutation.text,
            revision: hostState.draft.revision + 1,
            updatedAt: mutation.updatedAt ?? now,
          };
          return { applied: true, revision: hostState.draft.revision, draft: hostState.draft };
        }
        return { applied: true, revision: hostState.draft.revision, draft: hostState.draft };
      });

      const bridge = createBridge({
        isKnownLocalSession: (sid) => sid === sessionKey,
        resolveRemoteSessionDeviceId: () => null,
      });
      try {
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(expectedWinnerText);

        listMode = 'attachment-only';
        localMutate.mockClear();
        setDataOwnerGeneration(ownerId, 2);
        await vi.waitFor(() => {
          expect(localMutate).toHaveBeenCalledWith(
            expect.objectContaining({
              op: 'setText',
              sessionKey,
              text: expectedWinnerText,
              updatedAt: expectedGestureAt,
            }),
            expect.anything(),
          );
        });
        await Promise.resolve();
        await Promise.resolve();
      } finally {
        bridge.resetForTest();
      }

      expect(hostState.draft.text).toBe(expectedWinnerText);
      expect(hostState.draft.updatedAt).toBe(expectedGestureAt);
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(expectedWinnerText);
      expect(readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
      expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
    },
  );

  it.each([
    {
      label: 'legacy-later-direct-restart',
      replayWatermarkDelta: 2,
      replayGestureOffset: -200,
      legacyWatermarkDelta: 1,
      legacyGestureOffset: -100,
      startMissingHandler: false,
      expectedWinnerText: 'unequal-watermark legacy body',
      expectedWinnerGestureOffset: -100,
    },
    {
      label: 'legacy-later-missing-handler-reconnect',
      replayWatermarkDelta: 2,
      replayGestureOffset: -200,
      legacyWatermarkDelta: 1,
      legacyGestureOffset: -100,
      startMissingHandler: true,
      expectedWinnerText: 'unequal-watermark legacy body',
      expectedWinnerGestureOffset: -100,
    },
    {
      label: 'replay-later-direct-restart',
      replayWatermarkDelta: 1,
      replayGestureOffset: -100,
      legacyWatermarkDelta: 2,
      legacyGestureOffset: -200,
      startMissingHandler: false,
      expectedWinnerText: 'unequal-watermark replay body',
      expectedWinnerGestureOffset: -100,
    },
    {
      label: 'replay-later-missing-handler-reconnect',
      replayWatermarkDelta: 1,
      replayGestureOffset: -100,
      legacyWatermarkDelta: 2,
      legacyGestureOffset: -200,
      startMissingHandler: true,
      expectedWinnerText: 'unequal-watermark replay body',
      expectedWinnerGestureOffset: -100,
    },
  ] as const)(
    'compares unequal synthetic-watermark recovery candidates by effective edit time on restart: $label',
    async ({
      label,
      replayWatermarkDelta,
      replayGestureOffset,
      legacyWatermarkDelta,
      legacyGestureOffset,
      startMissingHandler,
      expectedWinnerText,
      expectedWinnerGestureOffset,
    }) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);

      const sessionKey = `unequal-watermark-${label}`;
      const key = `${ownerPrefix}${sessionKey}`;
      const now = Date.now();
      const futureBase = now + 60_000;
      const replayGestureAt = now + replayGestureOffset;
      const legacyGestureAt = now + legacyGestureOffset;
      const expectedGestureAt = now + expectedWinnerGestureOffset;
      const replayDoc = plainTextToComposerDocument('unequal-watermark replay body');
      const legacyDoc = plainTextToComposerDocument('unequal-watermark legacy body');
      const attachment = {
        id: `att-unequal-${label}`,
        name: 'unequal.txt',
        mimeType: 'text/plain',
        size: 16,
        ext: '.txt',
        category: 'file' as const,
        addedAt: now - 500,
      };

      expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
        v: 1,
        text: replayDoc,
        updatedAt: futureBase + replayWatermarkDelta,
        gestureAt: replayGestureAt,
        missingHostHandler: true,
      })).toBe(true);
      expect(writePersistedComposerDraft(key, legacyDoc, futureBase + legacyWatermarkDelta, true, {
        gestureAt: legacyGestureAt,
      })).toBe(true);

      const hostState: { draft: ComposerDraftRecord } = {
        draft: {
          sessionKey,
          text: '',
          attachments: [attachment],
          revision: 1,
          updatedAt: now - 500,
        },
      };
      let listMode: 'missing-handler' | 'attachment-only' = startMissingHandler
        ? 'missing-handler'
        : 'attachment-only';
      localList.mockImplementation(async () => {
        if (listMode === 'missing-handler') {
          throw new Error("No handler registered for 'composer-draft:list'");
        }
        return {
          revision: hostState.draft.revision,
          drafts: [hostState.draft],
          clearedBySessionKey: {},
        };
      });
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'importLegacy') {
          if (listMode === 'missing-handler') {
            throw new Error("No handler registered for 'composer-draft:mutate'");
          }
          return { applied: false, revision: hostState.draft.revision, draft: null };
        }
        if (mutation.op === 'setText' && mutation.sessionKey === sessionKey) {
          hostState.draft = {
            ...hostState.draft,
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            richDocText: mutation.text,
            revision: hostState.draft.revision + 1,
            updatedAt: mutation.updatedAt ?? now,
          };
          return { applied: true, revision: hostState.draft.revision, draft: hostState.draft };
        }
        return { applied: true, revision: hostState.draft.revision, draft: hostState.draft };
      });

      const bridge = createBridge({
        isKnownLocalSession: (sid) => sid === sessionKey,
        resolveRemoteSessionDeviceId: () => null,
      });
      try {
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        if (startMissingHandler) {
          expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(expectedWinnerText);
          listMode = 'attachment-only';
          localMutate.mockClear();
          setDataOwnerGeneration(ownerId, 2);
        }
        await vi.waitFor(() => {
          expect(hostState.draft.text).toBe(expectedWinnerText);
        });
        await Promise.resolve();
        await Promise.resolve();
      } finally {
        bridge.resetForTest();
      }

      expect(hostState.draft.text).toBe(expectedWinnerText);
      expect(hostState.draft.updatedAt).toBe(expectedGestureAt);
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(expectedWinnerText);
      expect(readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
      expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
    },
  );

  it('retains a later two-window legacy edit whose replay was blocked by an older F+2 marked replay on restart', async () => {
    Object.assign(window.electronAPI!, { hostClientMode: true });
    setDataOwnerGeneration(ownerId, 1);

    const sessionKey = 'two-window-unequal-watermark-producer-restart';
    const key = `${ownerPrefix}${sessionKey}`;
    const baseNow = Date.now();
    const futureAt = baseNow + 60_000;
    const t10 = baseNow - 300;
    const t20 = baseNow - 200;
    const t30 = baseNow - 100;
    const t40 = baseNow;
    const futureDoc = plainTextToComposerDocument('future initial body');
    const win1FirstDoc = plainTextToComposerDocument('window1 first edit');
    const win1SecondDoc = plainTextToComposerDocument('window1 older edit at t20');
    const win2LaterDoc = plainTextToComposerDocument('window2 later edit at t30');
    const attachment = {
      id: 'att-two-window-1',
      name: 'note.txt',
      mimeType: 'text/plain',
      size: 12,
      ext: '.txt',
      category: 'file' as const,
      addedAt: baseNow - 500,
    };

    expect(writePersistedComposerDraft(key, futureDoc, futureAt)).toBe(true);
    expect(writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
      v: 1,
      text: futureDoc,
      updatedAt: futureAt,
      missingHostHandler: true,
    })).toBe(true);

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t10);
    const window1Active = new Map<string, JSONContent | null>();
    const window2Active = new Map<string, JSONContent | null>();
    const createIsolatedBridge = (
      stateMap: Map<string, JSONContent | null>,
      knownLocal: boolean,
    ) => createComposerDraftSyncBridge({
      getActiveOwnerId: () => ownerId,
      getOwnerPrefix: () => ownerPrefix,
      isKnownLocalSession: (sid) => knownLocal && sid === sessionKey,
      resolveRemoteSessionDeviceId: () => null,
      getDraftSnapshot: (sid) => ({
        text: stateMap.get(sid) ?? null,
        attachments: [],
        hasPendingLocalTextTimer: false,
      }),
      applySyncedState: (sid, update) => {
        if (update.text !== undefined) stateMap.set(sid, update.text);
      },
      tagAttachmentMaterialized: () => {},
      flushEditor: () => {},
    });

    const hostState: { draft: ComposerDraftRecord } = {
      draft: {
        sessionKey,
        text: '',
        attachments: [attachment],
        revision: 1,
        updatedAt: baseNow - 500,
      },
    };
    let hostOnline = false;
    localList.mockImplementation(async () => {
      if (!hostOnline) throw new Error("No handler registered for 'composer-draft:list'");
      return {
        revision: hostState.draft.revision,
        drafts: [hostState.draft],
        clearedBySessionKey: {},
      };
    });
    localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
      if (!hostOnline) throw new Error("No handler registered for 'composer-draft:mutate'");
      if (mutation.op === 'importLegacy') {
        return { applied: false, revision: hostState.draft.revision, draft: null };
      }
      if (mutation.op === 'setText' && mutation.sessionKey === sessionKey) {
        hostState.draft = {
          ...hostState.draft,
          text: mutation.text,
          richDoc: mutation.richDoc ?? undefined,
          richDocText: mutation.text,
          revision: hostState.draft.revision + 1,
          updatedAt: mutation.updatedAt ?? t40,
        };
        return { applied: true, revision: hostState.draft.revision, draft: hostState.draft };
      }
      return { applied: true, revision: hostState.draft.revision, draft: hostState.draft };
    });

    const win1 = createIsolatedBridge(window1Active, true);
    const win2 = createIsolatedBridge(window2Active, false);
    try {
      await win1.hydrateOwner(ownerId, ownerPrefix);
      await win2.hydrateOwner(ownerId, ownerPrefix);

      nowSpy.mockReturnValue(t10);
      window1Active.set(sessionKey, win1FirstDoc);
      win1.stageLocalTextEdit(sessionKey, win1FirstDoc);
      await win1.pushText(sessionKey, win1FirstDoc);

      nowSpy.mockReturnValue(t20);
      window1Active.set(sessionKey, win1SecondDoc);
      win1.stageLocalTextEdit(sessionKey, win1SecondDoc);
      await win1.pushText(sessionKey, win1SecondDoc);

      nowSpy.mockReturnValue(t30);
      window2Active.set(sessionKey, win2LaterDoc);
      win2.stageLocalTextEdit(sessionKey, win2LaterDoc);
      await win2.pushText(sessionKey, win2LaterDoc);

      const persistedLegacy = readPersistedComposerDrafts(ownerPrefix, t30).find(
        (draft) => draft.sessionId === sessionKey,
      );
      const persistedReplay = readMissingHostDrafts(ownerPrefix).find(
        (draft) => draft.sessionId === sessionKey,
      );
      expect(persistedLegacy).toMatchObject({
        updatedAt: futureAt + 1,
        gestureAt: t30,
      });
      expect(composerDocumentToPlainText(persistedLegacy?.text ?? null)).toBe('window2 later edit at t30');
      expect(persistedReplay).toMatchObject({
        updatedAt: futureAt + 2,
        gestureAt: t20,
      });
      expect(composerDocumentToPlainText(persistedReplay?.text ?? null)).toBe('window1 older edit at t20');
    } finally {
      win1.resetForTest();
      win2.resetForTest();
    }

    nowSpy.mockReturnValue(t40);
    hostOnline = true;
    const restarted = createBridge({
      isKnownLocalSession: (sid) => sid === sessionKey,
      resolveRemoteSessionDeviceId: () => null,
    });
    try {
      await restarted.hydrateOwner(ownerId, ownerPrefix);
      await vi.waitFor(() => {
        expect(hostState.draft.text).toBe('window2 later edit at t30');
      });
      await Promise.resolve();
      await Promise.resolve();
    } finally {
      restarted.resetForTest();
      nowSpy.mockRestore();
    }

    expect(hostState.draft.text).toBe('window2 later edit at t30');
    expect(hostState.draft.updatedAt).toBe(t30);
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('window2 later edit at t30');
    expect(readPersistedComposerDrafts(ownerPrefix, t40).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
    expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
  });

  it.each([
    {
      label: 'missing-handler-after-empty-ack',
      stageBeforePush: true,
      importError: "No handler registered for 'composer-draft:mutate'",
    },
    {
      label: 'transient-error-after-empty-ack',
      stageBeforePush: true,
      importError: 'temporary legacy import failure',
    },
    {
      label: 'direct-push-empty-ack-without-staging',
      stageBeforePush: false,
      importError: 'temporary legacy import failure',
    },
  ] as const)(
    'honors confirmed empty edits completed while a local legacy import is still in flight: $label',
    async ({ label, stageBeforePush, importError }) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);

      const sessionKey = `inflight-legacy-empty-ack-${label}`;
      const key = `${ownerPrefix}${sessionKey}`;
      const now = Date.now();
      const legacyDoc = plainTextToComposerDocument('stale legacy recovery');
      const emptyDoc: JSONContent = { type: 'doc', content: [] };

      expect(writePersistedComposerDraft(key, legacyDoc, now - 1_000)).toBe(true);

      const hostState: { revision: number; draft: ComposerDraftRecord | null } = {
        revision: 0,
        draft: null,
      };
      localList.mockImplementation(async () => ({
        revision: hostState.revision,
        drafts: hostState.draft ? [hostState.draft] : [],
        clearedBySessionKey: {},
      }));

      const importControl: {
        started: boolean;
        reject?: (err: Error) => void;
      } = { started: false };
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'importLegacy') {
          importControl.started = true;
          return new Promise<ComposerDraftMutateResult>((_resolve, reject) => {
            importControl.reject = reject;
          });
        }
        if (mutation.op === 'setText' && mutation.sessionKey === sessionKey) {
          hostState.revision += 1;
          if (mutation.text.trim().length === 0) {
            hostState.draft = null;
            return { applied: true, revision: hostState.revision, draft: null };
          }
          hostState.draft = {
            sessionKey,
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            richDocText: mutation.text,
            attachments: [],
            revision: hostState.revision,
            updatedAt: mutation.updatedAt ?? now,
          };
          return { applied: true, revision: hostState.revision, draft: hostState.draft };
        }
        return { applied: true, revision: hostState.revision, draft: hostState.draft };
      });

      let knownLocal = false;
      const bridge = createBridge({
        isKnownLocalSession: (sid) => sid === sessionKey && knownLocal,
        resolveRemoteSessionDeviceId: () => null,
      });
      try {
        await bridge.hydrateOwner(ownerId, ownerPrefix);
        activeText.set(sessionKey, legacyDoc);

        knownLocal = true;
        bridge.resumeLegacyDrafts();
        await vi.waitFor(() => {
          expect(importControl.started).toBe(true);
        });

        activeText.set(sessionKey, emptyDoc);
        if (stageBeforePush) {
          bridge.stageLocalTextEdit(sessionKey, emptyDoc);
        }
        await bridge.pushText(sessionKey, emptyDoc);
        expect(hostState.draft).toBeNull();

        importControl.reject?.(new Error(importError));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      } finally {
        bridge.resetForTest();
      }

      expect(readPersistedComposerDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);
      expect(readMissingHostDrafts(ownerPrefix).filter((draft) => draft.sessionId === sessionKey)).toEqual([]);

      activeText.clear();
      localMutate.mockClear();
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'importLegacy') {
          for (const entry of mutation.entries) {
            if (entry.sessionKey === sessionKey && entry.text.trim().length > 0) {
              hostState.revision += 1;
              hostState.draft = {
                sessionKey,
                text: entry.text,
                richDoc: entry.richDoc ?? undefined,
                richDocText: entry.text,
                attachments: [],
                revision: hostState.revision,
                updatedAt: entry.updatedAt ?? now,
              };
            }
          }
          return { applied: true, revision: hostState.revision, draft: hostState.draft };
        }
        return { applied: true, revision: hostState.revision, draft: hostState.draft };
      });

      const restartedBridge = createBridge({
        isKnownLocalSession: (sid) => sid === sessionKey,
        resolveRemoteSessionDeviceId: () => null,
      });
      try {
        await restartedBridge.hydrateOwner(ownerId, ownerPrefix);
      } finally {
        restartedBridge.resetForTest();
      }

      expect(hostState.draft).toBeNull();
      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('');
      expect(localMutate).not.toHaveBeenCalledWith(
        expect.objectContaining({ op: 'importLegacy' }),
        expect.anything(),
      );
    },
  );

  it.each(['legacy', 'marked'] as const)(
    'preserves effective edit time on clean remote text confirmation after deferred clear and clock rollback: %s',
    async (laterDraftKind) => {
      Object.assign(window.electronAPI!, { hostClientMode: true });
      setDataOwnerGeneration(ownerId, 1);

      const targetDeviceId = 'remote-host-1';
      const sessionKey = `remote-clean-confirm-effective-time-${laterDraftKind}`;
      const key = `${ownerPrefix}${sessionKey}`;
      const baseNow = Date.now();
      const priorFutureAt = baseNow + 60_000;
      const clearAt = baseNow - 20_000;
      const handoffAt = baseNow - 15_000;
      const laterDraftAt = baseNow - 10_000;
      const oldDoc = plainTextToComposerDocument('old remote draft');
      const handoffDoc = plainTextToComposerDocument('handoff text after clear');
      const laterDoc = plainTextToComposerDocument('genuinely later draft');

      expect(
        writePersistedRemoteComposerDraft(key, {
          v: 1,
          deviceId: targetDeviceId,
          sessionKey,
          text: oldDoc,
          updatedAt: priorFutureAt,
          revision: 1,
        }),
      ).toBe(true);

      let hostRevision = 1;
      let hostDraft: ComposerDraftRecord | null = {
        sessionKey,
        text: 'old remote draft',
        richDoc: oldDoc as Record<string, unknown>,
        richDocText: 'old remote draft',
        attachments: [],
        revision: 1,
        updatedAt: priorFutureAt,
      };
      let hostClearedAt: number | undefined;

      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return {
            sessionKey,
            draft: hostDraft,
            revision: hostRevision,
            ...(hostClearedAt !== undefined ? { clearedAt: hostClearedAt } : {}),
          };
        }
        const mutation = args[0] as ComposerDraftMutation;
        if (mutation.op === 'clear') {
          hostRevision += 1;
          hostDraft = null;
          hostClearedAt = mutation.updatedAt ?? clearAt;
          return { applied: true, revision: hostRevision, draft: null, clearedAt: hostClearedAt };
        }
        if (mutation.op === 'setText') {
          hostRevision += 1;
          const nextUpdatedAt = mutation.updatedAt ?? handoffAt;
          hostDraft = {
            sessionKey,
            text: mutation.text,
            richDoc: mutation.richDoc ?? undefined,
            richDocText: mutation.text,
            attachments: [],
            revision: hostRevision,
            updatedAt: nextUpdatedAt,
          };
          return { applied: true, revision: hostRevision, draft: hostDraft };
        }
        return { applied: true, revision: hostRevision, draft: hostDraft };
      });

      let currentNow = clearAt;
      let resolvedRemote = false;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentNow);
      const firstBridge = createBridge({
        isKnownLocalSession: (sid) => sid === sessionKey && !resolvedRemote,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey && resolvedRemote ? targetDeviceId : null),
      });
      try {
        await firstBridge.hydrateOwner(ownerId, ownerPrefix);
        await firstBridge.pushClear(sessionKey, 'manual');

        resolvedRemote = true;
        currentNow = handoffAt;
        activeText.set(sessionKey, handoffDoc);
        await firstBridge.pushText(sessionKey, handoffDoc);
      } finally {
        firstBridge.resetForTest();
      }

      const confirmedSnapshot = readPersistedRemoteComposerDrafts(ownerPrefix).find(
        (entry) => entry.localKey === sessionKey,
      )?.snapshot;
      expect(confirmedSnapshot).toBeDefined();
      expect(confirmedSnapshot?.dirtyText).toBeUndefined();
      expect(confirmedSnapshot?.revision).toBe(3);
      expect(confirmedSnapshot?.updatedAt).toBe(handoffAt);
      expect(confirmedSnapshot?.gestureAt).toBeUndefined();
      expect(composerDocumentToPlainText(confirmedSnapshot?.text ?? null)).toBe('handoff text after clear');

      if (laterDraftKind === 'legacy') {
        expect(writePersistedComposerDraft(key, laterDoc, laterDraftAt)).toBe(true);
      } else {
        expect(
          writePersistedLocalComposerDraftReplay(ownerPrefix, key, {
            v: 1,
            text: laterDoc,
            updatedAt: laterDraftAt,
            missingHostHandler: true,
          }),
        ).toBe(true);
      }

      activeText.clear();
      currentNow = laterDraftAt + 1_000;
      const restartedBridge = createBridge({
        isKnownLocalSession: () => false,
        resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? targetDeviceId : null),
      });
      try {
        await restartedBridge.hydrateOwner(ownerId, ownerPrefix);
        await restartedBridge.syncRemoteDraft(targetDeviceId, sessionKey);
      } finally {
        restartedBridge.resetForTest();
        nowSpy.mockRestore();
      }

      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('genuinely later draft');
      expect(hostDraft?.text).toBe('genuinely later draft');
      expect(hostDraft?.updatedAt).toBe(laterDraftAt);
    },
  );

  it('preserves effective edit time when attachment ACK retires dirty remote text after clock rollback', async () => {
    Object.assign(window.electronAPI!, { hostClientMode: true });
    setDataOwnerGeneration(ownerId, 1);

    const targetDeviceId = 'remote-host-1';
    const sessionKey = 'remote-attachment-ack-effective-time';
    const key = `${ownerPrefix}${sessionKey}`;
    const baseNow = Date.now();
    const priorFutureAt = baseNow + 60_000;
    const clearAt = baseNow - 20_000;
    const handoffAt = baseNow - 15_000;
    const laterDraftAt = baseNow - 10_000;
    const oldDoc = plainTextToComposerDocument('old remote draft');
    const handoffDoc = plainTextToComposerDocument('handoff text confirmed via attachment');
    const laterDoc = plainTextToComposerDocument('later draft after attachment ack');
    const attMediaUrl = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const att1: ComposerDraftAttachment = {
      id: 'att-ack-1',
      name: 'shot.png',
      category: 'image',
      mimeType: 'image/png',
      ext: '.png',
      size: 12,
      mediaUrl: attMediaUrl,
      addedAt: handoffAt,
    };

    expect(
      writePersistedRemoteComposerDraft(key, {
        v: 1,
        deviceId: targetDeviceId,
        sessionKey,
        text: oldDoc,
        updatedAt: priorFutureAt,
        revision: 1,
      }),
    ).toBe(true);

    let hostRevision = 1;
    let hostDraft: ComposerDraftRecord | null = {
      sessionKey,
      text: 'old remote draft',
      richDoc: oldDoc as Record<string, unknown>,
      richDocText: 'old remote draft',
      attachments: [],
      revision: 1,
      updatedAt: priorFutureAt,
    };
    let failFirstSetText = true;
    let addAttachmentCompleted = false;

    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey, draft: hostDraft, revision: hostRevision };
      }
      const mutation = args[0] as ComposerDraftMutation;
      if (mutation.op === 'clear') {
        hostRevision += 1;
        hostDraft = null;
        return { applied: true, revision: hostRevision, draft: null, clearedAt: mutation.updatedAt ?? clearAt };
      }
      if (mutation.op === 'setText') {
        hostRevision += 1;
        hostDraft = {
          sessionKey,
          text: mutation.text,
          richDoc: mutation.richDoc ?? undefined,
          richDocText: mutation.text,
          attachments: hostDraft?.attachments ?? [],
          revision: hostRevision,
          updatedAt: mutation.updatedAt ?? handoffAt,
        };
        if (failFirstSetText) {
          failFirstSetText = false;
          throw new Error('transient ack timeout after apply');
        }
        return { applied: true, revision: hostRevision, draft: hostDraft };
      }
      if (mutation.op === 'addAttachment') {
        hostRevision += 1;
        hostDraft = hostDraft
          ? {
              ...hostDraft,
              attachments: [...hostDraft.attachments, att1],
              updatedAt: baseNow,
              revision: hostRevision,
            }
          : null;
        addAttachmentCompleted = true;
        return { applied: true, revision: hostRevision, draft: hostDraft };
      }
      return { applied: true, revision: hostRevision, draft: hostDraft };
    });

    let currentNow = clearAt;
    let resolvedRemote = false;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentNow);
    const firstBridge = createBridge({
      isKnownLocalSession: (sid) => sid === sessionKey && !resolvedRemote,
      resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey && resolvedRemote ? targetDeviceId : null),
    });
    try {
      await firstBridge.hydrateOwner(ownerId, ownerPrefix);
      await firstBridge.pushClear(sessionKey, 'manual');

      resolvedRemote = true;
      currentNow = handoffAt;
      activeText.set(sessionKey, handoffDoc);
      await firstBridge.pushText(sessionKey, handoffDoc);

      const dirtySnapshot = readPersistedRemoteComposerDrafts(ownerPrefix).find(
        (entry) => entry.localKey === sessionKey,
      )?.snapshot;
      expect(dirtySnapshot?.dirtyText).toBe(true);
      expect(dirtySnapshot?.updatedAt).toBe(priorFutureAt + 2);
      expect(dirtySnapshot?.gestureAt).toBe(handoffAt);

      const attachedFile: AttachedFile = {
        id: att1.id,
        name: att1.name,
        path: attMediaUrl,
        category: 'image',
        mimeType: att1.mimeType,
        ext: att1.ext,
        size: att1.size,
        url: attMediaUrl,
      };
      activeAttachments.set(sessionKey, [attachedFile]);
      await firstBridge.syncAttachmentDiff(sessionKey, [attachedFile]);
      await vi.waitFor(() => {
        expect(addAttachmentCompleted).toBe(true);
      });
      await Promise.resolve();
      await Promise.resolve();
    } finally {
      firstBridge.resetForTest();
    }

    const confirmedSnapshot = readPersistedRemoteComposerDrafts(ownerPrefix).find(
      (entry) => entry.localKey === sessionKey,
    )?.snapshot;
    expect(confirmedSnapshot).toBeDefined();
    expect(confirmedSnapshot?.dirtyText).toBeUndefined();
    expect(confirmedSnapshot?.revision).toBe(4);
    expect(confirmedSnapshot?.updatedAt).toBe(handoffAt);
    expect(confirmedSnapshot?.gestureAt).toBeUndefined();

    expect(writePersistedComposerDraft(key, laterDoc, laterDraftAt)).toBe(true);

    activeText.clear();
    activeAttachments.clear();
    currentNow = laterDraftAt + 1_000;
    const restartedBridge = createBridge({
      isKnownLocalSession: () => false,
      resolveRemoteSessionDeviceId: (sid) => (sid === sessionKey ? targetDeviceId : null),
    });
    try {
      await restartedBridge.hydrateOwner(ownerId, ownerPrefix);
      await restartedBridge.syncRemoteDraft(targetDeviceId, sessionKey);
    } finally {
      restartedBridge.resetForTest();
      nowSpy.mockRestore();
    }

    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('later draft after attachment ack');
    expect(hostDraft?.text).toBe('later draft after attachment ack');
    expect(hostDraft?.updatedAt).toBe(laterDraftAt);
  });

  it('persists image annotation strokes and crop across restart so restored attachments still require burn-in', async () => {
    const blobUrl = `cindy-media://blobs/${'e'.repeat(64)}.png`;
    const sessionKey = 'session-annot-restart';
    const strokes = [
      { points: [{ x: 0.1, y: 0.2 }, { x: 0.4, y: 0.5 }] },
      { kind: 'crop' as const, points: [{ x: 0.1, y: 0.1 }, { x: 0.7, y: 0.7 }] },
    ];
    const imageSize = { width: 1000, height: 800 };
    const storedDrafts = new Map<string, ComposerDraftRecord>();
    let rev = 0;

    localList.mockImplementation(async () => ({
      drafts: [...storedDrafts.values()],
      revision: rev,
    }));
    localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
      if (mutation.op !== 'addAttachment') return { applied: true, draft: null, revision: ++rev };
      const att: ComposerDraftAttachment = {
        id: mutation.attachment.id,
        name: mutation.attachment.name,
        mimeType: mutation.attachment.mimeType,
        size: mutation.attachment.size,
        ext: mutation.attachment.ext,
        category: mutation.attachment.category,
        ...(mutation.attachment.mediaUrl ? { mediaUrl: mutation.attachment.mediaUrl } : {}),
        ...(mutation.attachment.annotationStrokes ? { annotationStrokes: mutation.attachment.annotationStrokes } : {}),
        ...(mutation.attachment.annotationImageSize ? { annotationImageSize: mutation.attachment.annotationImageSize } : {}),
        addedAt: 1000 + ++rev,
      };
      const record: ComposerDraftRecord = {
        sessionKey: mutation.sessionKey,
        text: '',
        attachments: [att],
        revision: rev,
        updatedAt: 1000 + rev,
      };
      storedDrafts.set(mutation.sessionKey, record);
      return { applied: true, revision: rev, draft: record, attachment: att };
    });

    setComposerDraftOwner(ownerId);
    await waitForComposerDraftHydration();

    const baseImage: AttachedFile = {
      id: 'img-restart-1',
      name: 'private.png',
      path: 'clipboard://private.png',
      ext: '.png',
      size: 2048,
      category: 'image',
      mimeType: 'image/png',
      url: blobUrl,
    };
    saveDraft(sessionKey, { text: null, attachments: [baseImage] });
    await vi.waitFor(() => expect(storedDrafts.get(sessionKey)?.attachments).toHaveLength(1));

    saveDraft(sessionKey, {
      text: null,
      attachments: [{ ...baseImage, annotationStrokes: strokes, annotationImageSize: imageSize }],
    });
    await vi.waitFor(() => {
      expect(storedDrafts.get(sessionKey)?.attachments[0]?.annotationStrokes).toEqual(strokes);
    });

    resetComposerDraftSyncForTest();
    setComposerDraftOwner(ownerId);
    await waitForComposerDraftHydration();

    const restored = getDraft(sessionKey)?.attachments[0];
    expect(restored).toBeDefined();
    expect(restored?.annotationStrokes).toEqual(strokes);
    expect(restored?.annotationImageSize).toEqual(imageSize);
    expect(needsAnnotationMaterialize(restored ? [restored] : [])).toBe(true);
    resetComposerDraftSyncForTest();
  });

  it('syncs remote image annotation additions and removals using target mediaUrl without re-uploading image bytes', async () => {
    resetComposerDraftSyncForTest();
    const localBlob = `cindy-media://blobs/${'1'.repeat(64)}.png`;
    const remoteBlob = `cindy-media://blobs/${'2'.repeat(64)}.png`;
    const remoteKey = remoteNewMakerDraftKey('mac-mini');
    const strokes = [
      { points: [{ x: 0.2, y: 0.2 }, { x: 0.6, y: 0.6 }] },
      { kind: 'crop' as const, points: [{ x: 0.1, y: 0.1 }, { x: 0.8, y: 0.8 }] },
    ];
    const imageSize = { width: 1280, height: 720 };
    let rev = 0;

    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel !== COMPOSER_DRAFT_MUTATE_CHANNEL) return null;
      const mutation = args[0] as ComposerDraftMutation;
      if (mutation.op !== 'addAttachment') return { applied: true, draft: null, revision: ++rev };
      rev += 1;
      const att: ComposerDraftAttachment = {
        id: mutation.attachment.id,
        name: mutation.attachment.name,
        mimeType: mutation.attachment.mimeType,
        size: mutation.attachment.size,
        ext: mutation.attachment.ext,
        category: mutation.attachment.category,
        mediaUrl: remoteBlob,
        ...(mutation.attachment.annotationStrokes ? { annotationStrokes: mutation.attachment.annotationStrokes } : {}),
        ...(mutation.attachment.annotationImageSize ? { annotationImageSize: mutation.attachment.annotationImageSize } : {}),
        addedAt: 1000 + rev,
      };
      return {
        applied: true,
        revision: rev,
        attachment: att,
        draft: {
          sessionKey: mutation.sessionKey,
          text: '',
          attachments: [att],
          revision: rev,
          updatedAt: 1000 + rev,
        },
      };
    });

    setComposerDraftOwner(ownerId);
    await waitForComposerDraftHydration();

    const getAddAttachmentMutations = () =>
      remoteInvoke.mock.calls
        .filter(
          ([, ch, args]) =>
            ch === COMPOSER_DRAFT_MUTATE_CHANNEL &&
            (args as ComposerDraftMutation[])[0]?.op === 'addAttachment',
        )
        .map(([, , args]) => (args as Array<{ op: 'addAttachment'; sessionKey: string; attachment: Record<string, unknown> }>)[0]!);

    const baseImage: AttachedFile = {
      id: 'remote-annot-1',
      name: 'shot.png',
      path: 'clipboard://shot.png',
      ext: '.png',
      size: 1024,
      category: 'image',
      mimeType: 'image/png',
      url: localBlob,
    };
    saveDraft(remoteKey, { text: null, attachments: [baseImage] });
    await vi.waitFor(() => {
      expect(getDraft(remoteKey)?.attachments[0]?.remoteMediaUrl).toBe(remoteBlob);
    });
    expect(getAddAttachmentMutations()).toHaveLength(1);

    const materialized = getDraft(remoteKey)!.attachments[0]!;
    saveDraft(remoteKey, {
      text: null,
      attachments: [{ ...materialized, annotationStrokes: strokes, annotationImageSize: imageSize }],
    });
    await vi.waitFor(() => expect(getAddAttachmentMutations()).toHaveLength(2));
    expect(getAddAttachmentMutations()[1]).toMatchObject({
      op: 'addAttachment',
      sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
      attachment: {
        id: 'remote-annot-1',
        mediaUrl: remoteBlob,
        remoteMaterializedOnTarget: true,
        annotationStrokes: strokes,
        annotationImageSize: imageSize,
      },
    });

    const annotated = getDraft(remoteKey)!.attachments[0]!;
    saveDraft(remoteKey, {
      text: null,
      attachments: [{ ...annotated, annotationStrokes: undefined, annotationImageSize: undefined }],
    });
    await vi.waitFor(() => expect(getAddAttachmentMutations()).toHaveLength(3));
    const lastMutation = getAddAttachmentMutations()[2]!;
    expect(lastMutation.op).toBe('addAttachment');
    expect(lastMutation.attachment.mediaUrl).toBe(remoteBlob);
    expect(lastMutation.attachment.remoteMaterializedOnTarget).toBe(true);
    expect(lastMutation.attachment.annotationStrokes).toBeUndefined();
    resetComposerDraftSyncForTest();
  });

  it('degrades cleanly without looping when a legacy remote host ignores annotationStrokes', async () => {
    resetComposerDraftSyncForTest();
    const localBlob = `cindy-media://blobs/${'3'.repeat(64)}.png`;
    const remoteBlob = `cindy-media://blobs/${'4'.repeat(64)}.png`;
    const remoteKey = remoteNewMakerDraftKey('legacy-mac');
    const strokes = [{ points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }] }];
    let rev = 0;

    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel !== COMPOSER_DRAFT_MUTATE_CHANNEL) return null;
      const mutation = args[0] as ComposerDraftMutation;
      if (mutation.op !== 'addAttachment') return { applied: true, draft: null, revision: ++rev };
      rev += 1;
      const att: ComposerDraftAttachment = {
        id: mutation.attachment.id,
        name: mutation.attachment.name,
        mimeType: mutation.attachment.mimeType,
        size: mutation.attachment.size,
        ext: mutation.attachment.ext,
        category: mutation.attachment.category,
        mediaUrl: remoteBlob,
        addedAt: 1000 + rev,
      };
      return {
        applied: true,
        revision: rev,
        attachment: att,
        draft: {
          sessionKey: mutation.sessionKey,
          text: '',
          attachments: [att],
          revision: rev,
          updatedAt: 1000 + rev,
        },
      };
    });

    setComposerDraftOwner(ownerId);
    await waitForComposerDraftHydration();

    const baseImage: AttachedFile = {
      id: 'legacy-annot-1',
      name: 'shot.png',
      path: 'clipboard://shot.png',
      ext: '.png',
      size: 512,
      category: 'image',
      mimeType: 'image/png',
      url: localBlob,
    };
    saveDraft(remoteKey, { text: null, attachments: [baseImage] });
    await vi.waitFor(() => {
      expect(getDraft(remoteKey)?.attachments[0]?.remoteMediaUrl).toBe(remoteBlob);
    });

    const materialized = getDraft(remoteKey)!.attachments[0]!;
    saveDraft(remoteKey, {
      text: null,
      attachments: [{ ...materialized, annotationStrokes: strokes }],
    });
    await vi.waitFor(() => expect(remoteInvoke).toHaveBeenCalledTimes(2));

    remotePushCb?.({
      deviceId: 'legacy-mac',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'addAttachment',
        revision: 2,
        updatedAt: 1002,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: '',
          attachments: [
            {
              id: 'legacy-annot-1',
              name: 'shot.png',
              mimeType: 'image/png',
              size: 512,
              ext: '.png',
              category: 'image',
              mediaUrl: remoteBlob,
              addedAt: 1002,
            },
          ],
          revision: 2,
          updatedAt: 1002,
        },
      },
    });

    expect(getDraft(remoteKey)?.attachments[0]?.annotationStrokes).toEqual(strokes);
    saveDraft(remoteKey, {
      text: plainTextToComposerDocument('still typing'),
      attachments: getDraft(remoteKey)!.attachments,
    });
    await Promise.resolve();
    const addAttachmentCalls = remoteInvoke.mock.calls.filter(
      ([, ch, args]) =>
        ch === COMPOSER_DRAFT_MUTATE_CHANNEL &&
        (args as ComposerDraftMutation[])[0]?.op === 'addAttachment',
    );
    expect(addAttachmentCalls).toHaveLength(2);
    resetComposerDraftSyncForTest();
  });

  it('applies annotation updates and clears pushed from another window once local annotations are synced', async () => {
    resetComposerDraftSyncForTest();
    const blobUrl = `cindy-media://blobs/${'f'.repeat(64)}.png`;
    const sessionKey = 'session-other-window-annot';
    const firstStrokes = [{ points: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.3 }] }];
    const secondStrokes = [
      { points: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.3 }] },
      { kind: 'crop' as const, points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }] },
    ];
    let rev = 0;

    localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
      if (mutation.op !== 'addAttachment') return { applied: true, draft: null, revision: ++rev };
      rev += 1;
      const att: ComposerDraftAttachment = {
        id: mutation.attachment.id,
        name: mutation.attachment.name,
        mimeType: mutation.attachment.mimeType,
        size: mutation.attachment.size,
        ext: mutation.attachment.ext,
        category: mutation.attachment.category,
        mediaUrl: mutation.attachment.mediaUrl,
        ...(mutation.attachment.annotationStrokes ? { annotationStrokes: mutation.attachment.annotationStrokes } : {}),
        addedAt: 1000 + rev,
      };
      return {
        applied: true,
        revision: rev,
        attachment: att,
        draft: {
          sessionKey: mutation.sessionKey,
          text: '',
          attachments: [att],
          revision: rev,
          updatedAt: 1000 + rev,
        },
      };
    });

    setComposerDraftOwner(ownerId);
    await waitForComposerDraftHydration();

    const baseImage: AttachedFile = {
      id: 'shared-win-img',
      name: 'shot.png',
      path: blobUrl,
      ext: '.png',
      size: 512,
      category: 'image',
      mimeType: 'image/png',
      url: blobUrl,
      annotationStrokes: firstStrokes,
    };
    saveDraft(sessionKey, { text: null, attachments: [baseImage] });
    await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(1));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    localPushCb?.({
      sessionKey,
      op: 'addAttachment',
      revision: 2,
      updatedAt: 2000,
      draft: {
        sessionKey,
        text: '',
        attachments: [
          {
            id: 'shared-win-img',
            name: 'shot.png',
            mimeType: 'image/png',
            size: 512,
            ext: '.png',
            category: 'image',
            mediaUrl: blobUrl,
            annotationStrokes: secondStrokes,
            addedAt: 2000,
          },
        ],
        revision: 2,
        updatedAt: 2000,
      },
    });
    expect(getDraft(sessionKey)?.attachments[0]?.annotationStrokes).toEqual(secondStrokes);

    localPushCb?.({
      sessionKey,
      op: 'addAttachment',
      revision: 3,
      updatedAt: 3000,
      draft: {
        sessionKey,
        text: '',
        attachments: [
          {
            id: 'shared-win-img',
            name: 'shot.png',
            mimeType: 'image/png',
            size: 512,
            ext: '.png',
            category: 'image',
            mediaUrl: blobUrl,
            addedAt: 3000,
          },
        ],
        revision: 3,
        updatedAt: 3000,
      },
    });
    expect(getDraft(sessionKey)?.attachments[0]?.annotationStrokes).toBeUndefined();
    resetComposerDraftSyncForTest();
  });

  it('preserves pending local annotation clears when an earlier in-flight add pushes a snapshot with the old strokes', async () => {
    resetComposerDraftSyncForTest();
    const deviceId = 'mac-clear-race';
    const remoteKey = remoteNewMakerDraftKey(deviceId);
    const localBlob = `cindy-media://blobs/${'5'.repeat(64)}.png`;
    const remoteBlob = `cindy-media://blobs/${'6'.repeat(64)}.png`;
    const cropStrokes: ImageAnnotationStroke[] = [
      { kind: 'crop', points: [{ x: 0.1, y: 0.1 }, { x: 0.8, y: 0.8 }] },
    ];
    let resolvePendingAnnotate!: () => void;
    const pendingAnnotateGate = new Promise<void>((resolve) => {
      resolvePendingAnnotate = resolve;
    });
    const mutateCalls: Array<Record<string, unknown>> = [];
    let rev = 0;

    remoteInvoke.mockImplementation(async (_devId: string, channel: string, args: unknown[]) => {
      if (channel !== COMPOSER_DRAFT_MUTATE_CHANNEL) return null;
      const mutation = args[0] as Record<string, unknown>;
      mutateCalls.push(mutation);
      const attInput = mutation.attachment as Record<string, unknown>;
      rev += 1;
      const att: ComposerDraftAttachment = {
        id: attInput.id as string,
        name: attInput.name as string,
        mimeType: attInput.mimeType as string,
        size: attInput.size as number,
        ext: attInput.ext as string,
        category: 'image',
        mediaUrl: remoteBlob,
        ...(attInput.annotationStrokes ? { annotationStrokes: attInput.annotationStrokes as ComposerDraftAttachment['annotationStrokes'] } : {}),
        ...(attInput.annotationImageSize ? { annotationImageSize: attInput.annotationImageSize as ComposerDraftAttachment['annotationImageSize'] } : {}),
        addedAt: mutation.updatedAt as number,
      };
      const draft: ComposerDraftRecord = {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        text: '',
        attachments: [att],
        revision: rev,
        updatedAt: 1000 + rev,
      };
      if (mutateCalls.length === 2) {
        await pendingAnnotateGate;
      }
      return { applied: true, revision: rev, attachment: att, draft };
    });

    setComposerDraftOwner(ownerId);
    await waitForComposerDraftHydration();

    const baseImage: AttachedFile = {
      id: 'remote-img-clear-race',
      name: 'shot.png',
      path: 'clipboard://shot.png',
      ext: '.png',
      size: 1024,
      category: 'image',
      mimeType: 'image/png',
      url: localBlob,
    };
    saveDraft(remoteKey, { text: null, attachments: [baseImage] });
    await vi.waitFor(() => expect(getDraft(remoteKey)?.attachments[0]?.remoteMediaUrl).toBe(remoteBlob));
    expect(mutateCalls).toHaveLength(1);

    const materialized = getDraft(remoteKey)!.attachments[0]!;
    saveDraft(remoteKey, {
      text: null,
      attachments: [{ ...materialized, annotationStrokes: cropStrokes, annotationImageSize: { width: 800, height: 600 } }],
    });
    await vi.waitFor(() => expect(mutateCalls).toHaveLength(2));

    saveDraft(remoteKey, {
      text: null,
      attachments: [{ ...materialized, annotationStrokes: undefined, annotationImageSize: undefined }],
    });
    expect(getDraft(remoteKey)?.attachments[0]?.annotationStrokes).toBeUndefined();

    remotePushCb?.({
      deviceId,
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'addAttachment',
        revision: 2,
        updatedAt: 2000,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: '',
          attachments: [
            {
              id: 'remote-img-clear-race',
              name: 'shot.png',
              mimeType: 'image/png',
              size: 1024,
              ext: '.png',
              category: 'image',
              mediaUrl: remoteBlob,
              annotationStrokes: cropStrokes,
              annotationImageSize: { width: 800, height: 600 },
              addedAt: mutateCalls[1]!.updatedAt as number,
            },
          ],
          revision: 2,
          updatedAt: 2000,
        },
      },
    });
    expect(getDraft(remoteKey)?.attachments[0]?.annotationStrokes).toBeUndefined();
    expect(getDraft(remoteKey)?.attachments[0]?.annotationImageSize).toBeUndefined();

    resolvePendingAnnotate();
    await vi.waitFor(() => expect(mutateCalls).toHaveLength(3));
    const thirdAtt = mutateCalls[2]!.attachment as Record<string, unknown>;
    expect(thirdAtt.remoteMaterializedOnTarget).toBe(true);
    expect(thirdAtt.mediaUrl).toBe(remoteBlob);
    expect(thirdAtt.annotationStrokes).toBeUndefined();
    expect(getDraft(remoteKey)?.attachments[0]?.annotationStrokes).toBeUndefined();
    resetComposerDraftSyncForTest();
  });

  it('preserves local image annotations exceeding the serialization budget across host snapshots', async () => {
    resetComposerDraftSyncForTest();
    const blobUrl = `cindy-media://blobs/${'7'.repeat(64)}.png`;
    const sessionKey = 'session-oversized-annot';
    const oversizedStrokes: ImageAnnotationStroke[] = [
      {
        kind: 'pen',
        points: Array.from({ length: 20_000 }, (_, i) => ({
          x: Number(((i % 1000) / 1000).toFixed(4)),
          y: Number(((Math.floor(i / 1000) % 1000) / 1000).toFixed(4)),
        })),
      },
      { kind: 'crop', points: [{ x: 0.1, y: 0.1 }, { x: 0.7, y: 0.7 }] },
    ];
    const imageSize = { width: 1440, height: 900 };
    let rev = 0;

    localList.mockResolvedValue({ drafts: [], revision: 0 });
    localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
      if (mutation.op !== 'addAttachment') return { applied: true, draft: null, revision: ++rev };
      rev += 1;
      const att: ComposerDraftAttachment = {
        id: mutation.attachment.id,
        name: mutation.attachment.name,
        mimeType: mutation.attachment.mimeType,
        size: mutation.attachment.size,
        ext: mutation.attachment.ext,
        category: mutation.attachment.category,
        mediaUrl: mutation.attachment.mediaUrl,
        ...(mutation.attachment.annotationStrokes ? { annotationStrokes: mutation.attachment.annotationStrokes } : {}),
        addedAt: 1000 + rev,
      };
      return {
        applied: true,
        revision: rev,
        attachment: att,
        draft: {
          sessionKey: mutation.sessionKey,
          text: '',
          attachments: [att],
          revision: rev,
          updatedAt: 1000 + rev,
        },
      };
    });

    setComposerDraftOwner(ownerId);
    await waitForComposerDraftHydration();

    const baseImage: AttachedFile = {
      id: 'oversized-annot-img',
      name: 'shot.png',
      path: blobUrl,
      ext: '.png',
      size: 512,
      category: 'image',
      mimeType: 'image/png',
      url: blobUrl,
    };
    saveDraft(sessionKey, { text: null, attachments: [baseImage] });
    await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(1));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    saveDraft(sessionKey, {
      text: null,
      attachments: [{ ...baseImage, annotationStrokes: oversizedStrokes, annotationImageSize: imageSize }],
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(localMutate).toHaveBeenCalledTimes(1);

    localPushCb?.({
      sessionKey,
      op: 'setText',
      revision: 2,
      updatedAt: 2000,
      draft: {
        sessionKey,
        text: 'hello from another window',
        attachments: [
          {
            id: 'oversized-annot-img',
            name: 'shot.png',
            mimeType: 'image/png',
            size: 512,
            ext: '.png',
            category: 'image',
            mediaUrl: blobUrl,
            addedAt: 1001,
          },
        ],
        revision: 2,
        updatedAt: 2000,
      },
    });

    const afterPush = getDraft(sessionKey)?.attachments[0];
    expect(afterPush?.annotationStrokes).toEqual(oversizedStrokes);
    expect(afterPush?.annotationImageSize).toEqual(imageSize);
    expect(needsAnnotationMaterialize(afterPush ? [afterPush] : [])).toBe(true);
    expect(localMutate).toHaveBeenCalledTimes(1);
    resetComposerDraftSyncForTest();
  });

  it('uploads an annotated image once to a peer that ignores annotations while its link keeps reconnecting', async () => {
    resetComposerDraftSyncForTest();
    const adds: ComposerDraftMutation[] = [];
    const remoteBlob = `cindy-media://blobs/${'9'.repeat(64)}.png`;
    let record: ComposerDraftRecord | null = null;
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, draft: record, revision: record?.revision ?? 0 };
      }
      const mutation = args[0] as Extract<ComposerDraftMutation, { op: 'addAttachment' }>;
      adds.push(mutation);
      const { id, name, mimeType, size, ext, category } = mutation.attachment;
      const attachment: ComposerDraftAttachment = { id, name, mimeType, size, ext, category, mediaUrl: remoteBlob, addedAt: 1000 };
      record = { sessionKey: mutation.sessionKey, text: '', attachments: [attachment], revision: adds.length, updatedAt: 1000 };
      return { applied: true, revision: adds.length, attachment, draft: record };
    });
    setComposerDraftOwner(ownerId);
    await waitForComposerDraftHydration();
    const deviceId = 'mac-ignores-annotations';
    const remoteKey = remoteNewMakerDraftKey(deviceId);
    const strokes: ImageAnnotationStroke[] = [{ points: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.3 }] }];
    observeRemoteDraftDevicePresence({ deviceId, online: true, appVersion: '0.1.200' });
    saveDraft(remoteKey, { text: null, attachments: [{
      id: 'annotated', name: 'shot.png', path: 'clipboard://shot.png', ext: '.png', size: 1024,
      category: 'image', mimeType: 'image/png', url: `cindy-media://blobs/${'8'.repeat(64)}.png`,
      annotationStrokes: strokes,
    }] });
    await vi.waitFor(() => expect(getDraft(remoteKey)?.attachments[0]?.remoteMediaUrl).toBe(remoteBlob));
    for (let reconnect = 0; reconnect < 5; reconnect += 1) {
      await markRemoteDraftDeviceReconnected(deviceId);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(adds).toHaveLength(1);
    expect(getDraft(remoteKey)?.attachments[0]?.annotationStrokes).toEqual(strokes);
    resetComposerDraftSyncForTest();
  });

  it('preserves dirty local image annotations after a failed remote update and retries on reconnect', async () => {
    resetComposerDraftSyncForTest();
    const deviceId = 'mac-offline-annot';
    const remoteKey = remoteNewMakerDraftKey(deviceId);
    const localBlob = `cindy-media://blobs/${'8'.repeat(64)}.png`;
    const remoteBlob = `cindy-media://blobs/${'9'.repeat(64)}.png`;
    const firstStrokes: ImageAnnotationStroke[] = [
      { points: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.3 }] },
    ];
    const updatedStrokes: ImageAnnotationStroke[] = [
      { kind: 'crop', points: [{ x: 0.2, y: 0.2 }, { x: 0.7, y: 0.7 }] },
    ];
    const peerStrokes: ImageAnnotationStroke[] = [
      { kind: 'rect', points: [{ x: 0.05, y: 0.05 }, { x: 0.4, y: 0.4 }] },
    ];
    let offline = false;
    let rev = 0;
    const remoteState: { draft: ComposerDraftRecord | null } = { draft: null };
    const addMutations: Array<Extract<ComposerDraftMutation, { op: 'addAttachment' }>> = [];

    remoteInvoke.mockImplementation(async (_devId: string, channel: string, args: unknown[]) => {
      if (offline) throw new Error('[NOT_CONNECTED] offline');
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        const result: ComposerDraftGetResult = {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          draft: remoteState.draft,
          revision: rev,
        };
        return result;
      }
      if (channel !== COMPOSER_DRAFT_MUTATE_CHANNEL) return null;
      const mutation = args[0] as ComposerDraftMutation;
      if (mutation.op !== 'addAttachment') return { applied: true, draft: remoteState.draft, revision: ++rev };
      addMutations.push(mutation);
      rev += 1;
      const att: ComposerDraftAttachment = {
        id: mutation.attachment.id,
        name: mutation.attachment.name,
        mimeType: mutation.attachment.mimeType,
        size: mutation.attachment.size,
        ext: mutation.attachment.ext,
        category: mutation.attachment.category,
        mediaUrl: remoteBlob,
        ...(mutation.attachment.annotationStrokes ? { annotationStrokes: mutation.attachment.annotationStrokes } : {}),
        ...(mutation.attachment.annotationImageSize ? { annotationImageSize: mutation.attachment.annotationImageSize } : {}),
        addedAt: 1000 + rev,
      };
      remoteState.draft = {
        sessionKey: mutation.sessionKey,
        text: '',
        attachments: [att],
        revision: rev,
        updatedAt: 1000 + rev,
      };
      return { applied: true, revision: rev, attachment: att, draft: remoteState.draft };
    });

    setComposerDraftOwner(ownerId);
    await waitForComposerDraftHydration();

    const baseImage: AttachedFile = {
      id: 'remote-offline-img',
      name: 'shot.png',
      path: 'clipboard://shot.png',
      ext: '.png',
      size: 1024,
      category: 'image',
      mimeType: 'image/png',
      url: localBlob,
      annotationStrokes: firstStrokes,
    };
    saveDraft(remoteKey, { text: null, attachments: [baseImage] });
    await vi.waitFor(() => expect(getDraft(remoteKey)?.attachments[0]?.remoteMediaUrl).toBe(remoteBlob));
    expect(addMutations).toHaveLength(1);
    expect(remoteState.draft?.attachments[0]?.annotationStrokes).toEqual(firstStrokes);

    offline = true;
    const materialized = getDraft(remoteKey)!.attachments[0]!;
    saveDraft(remoteKey, {
      text: null,
      attachments: [{ ...materialized, annotationStrokes: updatedStrokes }],
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(getDraft(remoteKey)?.attachments[0]?.annotationStrokes).toEqual(updatedStrokes);
    expect(remoteState.draft?.attachments[0]?.annotationStrokes).toEqual(firstStrokes);

    offline = false;
    markRemoteDraftDeviceReconnected(deviceId);
    await vi.waitFor(() => expect(addMutations).toHaveLength(2));
    expect(addMutations[1]?.attachment.mediaUrl).toBe(remoteBlob);
    expect(addMutations[1]?.attachment.annotationStrokes).toEqual(updatedStrokes);
    expect(remoteState.draft?.attachments[0]?.annotationStrokes).toEqual(updatedStrokes);
    expect(getDraft(remoteKey)?.attachments[0]?.annotationStrokes).toEqual(updatedStrokes);

    offline = true;
    const afterRetry = getDraft(remoteKey)!.attachments[0]!;
    saveDraft(remoteKey, {
      text: null,
      attachments: [{ ...afterRetry, annotationStrokes: undefined, annotationImageSize: undefined }],
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(getDraft(remoteKey)?.attachments[0]?.annotationStrokes).toBeUndefined();

    offline = false;
    markRemoteDraftDeviceReconnected(deviceId);
    await vi.waitFor(() => expect(addMutations).toHaveLength(3));
    expect(addMutations[2]?.attachment.mediaUrl).toBe(remoteBlob);
    expect(addMutations[2]?.attachment.annotationStrokes).toBeUndefined();
    expect(remoteState.draft?.attachments[0]?.annotationStrokes).toBeUndefined();
    expect(getDraft(remoteKey)?.attachments[0]?.annotationStrokes).toBeUndefined();

    remotePushCb?.({
      deviceId,
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'addAttachment',
        revision: rev + 1,
        updatedAt: 5000,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: '',
          attachments: [
            {
              id: 'remote-offline-img',
              name: 'shot.png',
              mimeType: 'image/png',
              size: 1024,
              ext: '.png',
              category: 'image',
              mediaUrl: remoteBlob,
              annotationStrokes: peerStrokes,
              addedAt: 5000,
            },
          ],
          revision: rev + 1,
          updatedAt: 5000,
        },
      },
    });
    expect(getDraft(remoteKey)?.attachments[0]?.annotationStrokes).toEqual(peerStrokes);
    resetComposerDraftSyncForTest();
  });

  describe('isDraftSaved empty-text and rich-node guards', () => {
    const blobUrl = `cindy-media://blobs/${'d'.repeat(64)}.png`;
    const sampleAttachment: AttachedFile = {
      id: 'att-1',
      name: 'shot.png',
      path: 'clipboard://att-1',
      ext: '.png',
      size: 128,
      category: 'image',
      mimeType: 'image/png',
      url: blobUrl,
    };
    const emptyParagraphDoc: JSONContent = { type: 'doc', content: [{ type: 'paragraph' }] };
    const richEmptyPlainDoc: JSONContent = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'mentionChip', attrs: {} }] }],
    };

    it('blocks local handover while cleared text on an attachment draft is still pending, in flight, or failed', async () => {
      const bridge = createBridge();
      const key = 'sess-local-clear';
      const initialDoc = plainTextToComposerDocument('hello');
      localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
        if (mutation.op === 'addAttachment') {
          return {
            applied: true,
            revision: 1,
            draft: {
              sessionKey: key,
              text: '',
              attachments: [{
                id: sampleAttachment.id,
                name: sampleAttachment.name,
                mimeType: sampleAttachment.mimeType,
                size: sampleAttachment.size,
                ext: sampleAttachment.ext,
                category: 'image',
                mediaUrl: blobUrl,
                addedAt: 1000,
              }],
              revision: 1,
              updatedAt: 1000,
            },
          };
        }
        return {
          applied: true,
          revision: 2,
          draft: {
            sessionKey: key,
            text: mutation.op === 'setText' ? mutation.text : '',
            richDoc: mutation.op === 'setText' ? (mutation.richDoc ?? undefined) : undefined,
            richDocText: mutation.op === 'setText' && mutation.richDoc ? mutation.text : undefined,
            attachments: [{
              id: sampleAttachment.id,
              name: sampleAttachment.name,
              mimeType: sampleAttachment.mimeType,
              size: sampleAttachment.size,
              ext: sampleAttachment.ext,
              category: 'image',
              mediaUrl: blobUrl,
              addedAt: 1000,
            }],
            revision: 2,
            updatedAt: 2000,
          },
        };
      });

      activeAttachments.set(key, [sampleAttachment]);
      activeText.set(key, initialDoc);
      await bridge.syncAttachmentDiff(key, [sampleAttachment]);
      await bridge.pushText(key, initialDoc);
      expect(bridge.isDraftSaved(key)).toBe(true);

      activeText.set(key, emptyParagraphDoc);
      pendingLocalTimerKeys.add(key);
      expect(bridge.isDraftSaved(key)).toBe(false);

      pendingLocalTimerKeys.delete(key);
      let resolveClear!: (result: ComposerDraftMutateResult) => void;
      localMutate.mockImplementationOnce(() => new Promise<ComposerDraftMutateResult>((resolve) => {
        resolveClear = resolve;
      }));
      const clearing = bridge.pushText(key, emptyParagraphDoc);
      expect(bridge.isDraftSaved(key)).toBe(false);

      resolveClear({
        applied: true,
        revision: 3,
        draft: {
          sessionKey: key,
          text: '',
          richDoc: emptyParagraphDoc,
          richDocText: '',
          attachments: [{
            id: sampleAttachment.id,
            name: sampleAttachment.name,
            mimeType: sampleAttachment.mimeType,
            size: sampleAttachment.size,
            ext: sampleAttachment.ext,
            category: 'image',
            mediaUrl: blobUrl,
            addedAt: 1000,
          }],
          revision: 3,
          updatedAt: 3000,
        },
      });
      await clearing;
      expect(bridge.isDraftSaved(key)).toBe(true);
    });

    it('blocks local handover for rich nodes whose plain text is empty until confirmed', async () => {
      const bridge = createBridge();
      const key = 'sess-local-rich-empty';
      activeText.set(key, richEmptyPlainDoc);
      activeAttachments.set(key, []);
      expect(bridge.isDraftSaved(key)).toBe(false);
    });

    it('allows a never-typed empty local draft', () => {
      const bridge = createBridge();
      const key = 'sess-local-never-typed';
      activeText.set(key, emptyParagraphDoc);
      activeAttachments.set(key, []);
      expect(bridge.isDraftSaved(key)).toBe(true);
    });

    it('blocks remote handover while cleared text on an attachment draft is still pending or in flight, and allows never-typed empty drafts', async () => {
      const bridge = createBridge();
      const key = 'remote-sess-clear';
      const initialDoc = plainTextToComposerDocument('remote hello');
      remoteInvoke.mockImplementation(async (_deviceId: string, _channel: string, [mutation]: [ComposerDraftMutation]) => {
        if (mutation.op === 'addAttachment') {
          return {
            applied: true,
            revision: 1,
            attachment: {
              id: sampleAttachment.id,
              name: sampleAttachment.name,
              mimeType: sampleAttachment.mimeType,
              size: sampleAttachment.size,
              ext: sampleAttachment.ext,
              category: 'image',
              mediaUrl: blobUrl,
              addedAt: 1000,
            },
          };
        }
        return {
          applied: true,
          revision: 2,
          draft: {
            sessionKey: key,
            text: mutation.op === 'setText' ? mutation.text : '',
            richDoc: mutation.op === 'setText' ? (mutation.richDoc ?? undefined) : undefined,
            richDocText: mutation.op === 'setText' && mutation.richDoc ? mutation.text : undefined,
            attachments: [{
              id: sampleAttachment.id,
              name: sampleAttachment.name,
              mimeType: sampleAttachment.mimeType,
              size: sampleAttachment.size,
              ext: sampleAttachment.ext,
              category: 'image',
              mediaUrl: blobUrl,
              addedAt: 1000,
            }],
            revision: 2,
            updatedAt: 2000,
          },
        };
      });

      const neverTypedKey = 'remote-sess-never-typed';
      activeText.set(neverTypedKey, emptyParagraphDoc);
      activeAttachments.set(neverTypedKey, []);
      expect(bridge.isDraftSaved(neverTypedKey)).toBe(true);

      activeText.set(key, richEmptyPlainDoc);
      activeAttachments.set(key, []);
      expect(bridge.isDraftSaved(key)).toBe(false);

      activeAttachments.set(key, [sampleAttachment]);
      activeText.set(key, initialDoc);
      await bridge.syncAttachmentDiff(key, [sampleAttachment]);
      await vi.waitFor(() => expect(bridge.isDraftSaved(key)).toBe(false));
      await bridge.pushText(key, initialDoc);
      expect(bridge.isDraftSaved(key)).toBe(true);

      activeText.set(key, emptyParagraphDoc);
      pendingLocalTimerKeys.add(key);
      expect(bridge.isDraftSaved(key)).toBe(false);

      pendingLocalTimerKeys.delete(key);
      let resolveClear!: (result: ComposerDraftMutateResult) => void;
      remoteInvoke.mockImplementationOnce(() => new Promise<ComposerDraftMutateResult>((resolve) => {
        resolveClear = resolve;
      }));
      const clearing = bridge.pushText(key, emptyParagraphDoc);
      expect(bridge.isDraftSaved(key)).toBe(false);

      resolveClear({
        applied: true,
        revision: 3,
        draft: {
          sessionKey: key,
          text: '',
          richDoc: emptyParagraphDoc,
          richDocText: '',
          attachments: [{
            id: sampleAttachment.id,
            name: sampleAttachment.name,
            mimeType: sampleAttachment.mimeType,
            size: sampleAttachment.size,
            ext: sampleAttachment.ext,
            category: 'image',
            mediaUrl: blobUrl,
            addedAt: 1000,
          }],
          revision: 3,
          updatedAt: 3000,
        },
      });
      await clearing;
      expect(bridge.isDraftSaved(key)).toBe(true);
    });
  });
});
