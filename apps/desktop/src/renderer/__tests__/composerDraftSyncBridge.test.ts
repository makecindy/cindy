// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JSONContent } from '@tiptap/core';
import {
  COMPOSER_DRAFT_CHANGED_CHANNEL,
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  type ComposerDraftChangedEvent,
  type ComposerDraftMutation,
} from '@cindy/device-link';
import {
  createComposerDraftSyncBridge,
  type DraftSyncAdapter,
} from '@/lib/composerDraftSyncBridge';
import {
  writePersistedComposerDraft,
  readPersistedComposerDrafts,
} from '@/lib/composerDraftPersistence';
import { NEW_MAKER_DRAFT_KEY, remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';
import { plainTextToComposerDocument } from '@/lib/composerListDocument';
import type { AttachedFile } from '@/lib/fileTypes';

describe('composerDraftSyncBridge', () => {
  const ownerId = 'user-1';
  const ownerPrefix = `owner:${encodeURIComponent(ownerId)}:`;
  let activeText = new Map<string, JSONContent | null>();
  let activeAttachments = new Map<string, AttachedFile[]>();
  let appliedCalls: Array<{ localKey: string; update: Parameters<DraftSyncAdapter['applySyncedState']>[1] }> = [];
  let taggedCalls: Array<{ localKey: string; attachmentId: string; info: { deviceId: string; mediaUrl?: string; stagedPath?: string } }> = [];
  let localPushCb: ((event: unknown, ownerStamp?: { dataOwnerId: string | null; ownerGeneration: number }) => void) | null = null;
  let remotePushCb: ((push: { deviceId: string; channel: string; payload: unknown }) => void) | null = null;
  let localMutate: ReturnType<typeof vi.fn>;
  let localList: ReturnType<typeof vi.fn>;
  let remoteInvoke: ReturnType<typeof vi.fn>;

  function createBridge() {
    return createComposerDraftSyncBridge({
      getActiveOwnerId: () => ownerId,
      getOwnerPrefix: () => ownerPrefix,
      getDraftSnapshot: (localKey) => ({
        text: activeText.get(localKey) ?? null,
        attachments: activeAttachments.get(localKey) ?? [],
        hasPendingLocalTextTimer: false,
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
    });
  }

  beforeEach(() => {
    localStorage.clear();
    activeText = new Map();
    activeAttachments = new Map();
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
    delete (window as { electronAPI?: unknown }).electronAPI;
    localStorage.clear();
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
});
