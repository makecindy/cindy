// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JSONContent } from '@tiptap/core';
import {
  COMPOSER_DRAFT_CHANGED_CHANNEL,
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS,
  type ComposerDraftAttachment,
  type ComposerDraftChangedEvent,
  type ComposerDraftGetResult,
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
    await bridge.pushText('kept', queued);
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

  it('keeps a newer unsynced remote snapshot saved by another window when a Host draft arrives without local edits', async () => {
    const sessionKey = 'remote-sess-other-window-host-push';
    const key = `${ownerPrefix}${sessionKey}`;
    const newer = plainTextToComposerDocument('newer offline edit from another window');
    const hostDoc = plainTextToComposerDocument('host draft');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    expect(writePersistedRemoteComposerDraft(key, {
      v: 1,
      deviceId: 'mac-mini',
      sessionKey,
      text: newer,
      updatedAt: Date.now() + 100,
      revision: 0,
      dirtyText: true,
    })).toBe(true);

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey,
        op: 'setText',
        revision: 1,
        updatedAt: Date.now(),
        draft: {
          sessionKey,
          text: 'host draft',
          richDoc: hostDoc,
          richDocText: 'host draft',
          attachments: [],
          revision: 1,
          updatedAt: Date.now(),
        },
      },
    });

    bridge.resetForTest();
    activeText.clear();
    await createBridge().hydrateOwner(ownerId, ownerPrefix);
    expect(activeText.get(sessionKey)).toEqual(newer);
  });

  it('retries only the removal after a Host push confirms another window’s dirty text', async () => {
    const sessionKey = 'remote-sess-confirmed-with-removal';
    const deviceId = 'mac-mini';
    const updatedAt = Date.now();
    const text = plainTextToComposerDocument('confirmed');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    expect(writePersistedRemoteComposerDraft(`${ownerPrefix}${sessionKey}`, {
      v: 1, deviceId, sessionKey, text, updatedAt, revision: 0,
      dirtyText: true, pendingRemovedAttachmentIds: ['att-a'],
    })).toBe(true);

    remotePushCb?.({
      deviceId,
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey, op: 'setText', revision: 1, updatedAt,
        draft: {
          sessionKey, text: 'confirmed', richDoc: text, richDocText: 'confirmed',
          attachments: [], revision: 1, updatedAt,
        },
      },
    });

    bridge.resetForTest();
    activeText.clear();
    const draft = { sessionKey, text: 'newer Host edit', attachments: [], revision: 3, updatedAt: updatedAt + 2 };
    remoteInvoke.mockResolvedValueOnce({ applied: true, revision: 3, draft })
      .mockResolvedValue({ sessionKey, revision: 3, draft });
    const restarted = createBridge();
    await restarted.hydrateOwner(ownerId, ownerPrefix);
    await restarted.syncRemoteDraft(deviceId, sessionKey);
    expect(remoteInvoke.mock.calls.filter(([, channel]) => channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([
      [deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [
        expect.objectContaining({ op: 'removeAttachment', sessionKey, attachmentId: 'att-a' }),
      ]],
    ]);
    expect(activeText.get(sessionKey)).toEqual(plainTextToComposerDocument('newer Host edit'));
  });

  it('keeps the previous draft when merging pending removals exceeds the snapshot size limit', () => {
    const sessionKey = 'remote-sess-removal-size-limit';
    const key = `${ownerPrefix}${sessionKey}`;
    const now = Date.now();
    const previous = {
      v: 1 as const,
      deviceId: 'mac-mini',
      sessionKey,
      text: plainTextToComposerDocument('stale text'),
      updatedAt: now - 100,
      revision: 0,
      dirtyText: true,
      pendingRemovedAttachmentIds: ['att-a', 'att-b', 'att-c', 'att-d'],
    };
    expect(writePersistedRemoteComposerDraft(key, previous)).toBe(true);
    const confirmed = {
      v: 1 as const,
      deviceId: 'mac-mini',
      sessionKey,
      text: plainTextToComposerDocument('x'),
      updatedAt: now,
      revision: 1,
    };
    const remaining = COMPOSER_DRAFT_MAX_BYTES / 2 - JSON.stringify(confirmed).length;
    confirmed.text = plainTextToComposerDocument('x'.repeat(remaining + 1));
    expect(JSON.stringify(confirmed).length * 2).toBe(COMPOSER_DRAFT_MAX_BYTES);

    expect(writePersistedRemoteComposerDraft(key, confirmed, false, {
      revision: 1, localUpdatedAt: now,
    })).toBe(false);
    expect(readPersistedRemoteComposerDrafts(ownerPrefix)).toEqual([{ localKey: sessionKey, snapshot: previous }]);
  });

  it.each([false, true])('keeps another window pending attachment removal when confirming remote text (older dirty text: %s)', async (olderDirty) => {
    const sessionKey = 'remote-sess-other-window-removal';
    const key = `${ownerPrefix}${sessionKey}`;
    const textDoc = plainTextToComposerDocument('hello');
    const draft: ComposerDraftRecord = {
      sessionKey,
      text: 'hello',
      richDoc: textDoc,
      richDocText: 'hello',
      attachments: [],
      revision: 1,
      updatedAt: Date.now(),
    };
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    activeText.set(sessionKey, textDoc);
    const response = Promise.withResolvers<ComposerDraftMutateResult>();
    remoteInvoke.mockImplementationOnce(() => response.promise);
    const pushing = bridge.pushText(sessionKey, textDoc);
    expect(writePersistedRemoteComposerDraft(key, {
      v: 1,
      deviceId: 'mac-mini',
      sessionKey,
      text: olderDirty ? plainTextToComposerDocument('stale text') : textDoc,
      updatedAt: olderDirty ? draft.updatedAt - 100 : Date.now() + 100,
      revision: 0,
      ...(olderDirty ? { dirtyText: true } : {}),
      pendingRemovedAttachmentIds: ['removed-from-other-window'],
    })).toBe(true);

    response.resolve({ applied: true, revision: 1, draft });
    await pushing;
    const snapshots = readPersistedRemoteComposerDrafts(ownerPrefix);
    expect(snapshots).toEqual([{
      localKey: sessionKey,
      snapshot: expect.objectContaining({ pendingRemovedAttachmentIds: ['removed-from-other-window'] }),
    }]);

    bridge.resetForTest();
    activeText.clear();
    remoteInvoke.mockReset();
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      const nextDraft = { ...draft, revision: 2, updatedAt: Date.now() };
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mutation = args[0] as ComposerDraftMutation;
        if (mutation.op === 'removeAttachment') return { applied: true, revision: 2, draft: nextDraft };
        return { applied: true, revision: 2, draft: nextDraft };
      }
      return { sessionKey, draft: nextDraft, revision: 2 };
    });
    const restarted = createBridge();
    await restarted.hydrateOwner(ownerId, ownerPrefix);
    await restarted.syncRemoteDraft('mac-mini', sessionKey);
    expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
      expect.objectContaining({
        op: 'removeAttachment',
        sessionKey,
        attachmentId: 'removed-from-other-window',
      }),
    ]);
    expect(remoteInvoke).not.toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
      expect.objectContaining({ op: 'setText' }),
    ]);
    expect(snapshots[0]?.snapshot).toMatchObject({ text: textDoc, revision: 1 });
    expect(snapshots[0]?.snapshot.dirtyText).toBeUndefined();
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
    await Promise.resolve();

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
