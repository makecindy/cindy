import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentEvent } from '@cindy/maker-core';
import { createGeneratedImageStorage } from '../../../desktop/src/main/cindy-media/generatedImageStorageCore.js';
import {
  createGeneratedImageDelivery,
  type GeneratedImageDeliveryPlatform,
} from '../../../desktop/src/main/cindy-media/generatedImageDelivery.js';
import { setGeneratedImageRecovery } from '../../../desktop/src/main/cindy-media/generatedImageRecovery.js';
import { readGeneratedImageFile } from '../../../desktop/src/main/cindy-media/generatedImageBytes.js';
import { uiText } from '../../../desktop/src/main/uiText.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { Message } from '../../../desktop/src/renderer/lib/ccAgent.types.js';
import { isDataOwnerBroadcastScopeCurrent } from '../../../desktop/src/main/device-link/broadcast-tap.js';
import type { DataOwnerBroadcastScope } from '../../../desktop/src/main/device-link/broadcastTapCore.js';
import { hostBlobStore, hostChatAttachments, hostMediaIngest, hostMediaJournal } from '../media-store.js';

export const hostGeneratedImageStorage = createGeneratedImageStorage({
  captureMediaRefCompensationScope: () => hostMediaJournal.captureMediaRefCompensationScope(),
  parseBlobUrl: url => hostBlobStore.parseBlobUrl(url),
  resolveSafe: url => hostBlobStore.resolveSafe(url),
  extForMime: mimeType => hostBlobStore.extForMime(mimeType),
  blobUrl: (hash, ext) => hostBlobStore.blobUrl(hash, ext),
  ingestMedia: (params, db) => hostMediaIngest.ingestMedia(params, db),
});

export function createHostGeneratedImages(deps: {
  createMessage: GeneratedImageDeliveryPlatform['createMessage'];
  publish: (event: unknown) => void;
  isProfileHeld: () => boolean;
  isClosing?: () => boolean;
  registerProfileRelease: (resumeRecovery: () => Promise<void>) => void;
}) {
  const log = createLogger('generated-images');
  const retryAdmission = new AsyncLocalStorage<() => void>();
  const delivery = createGeneratedImageDelivery({
    captureGeneratedImageStorage: () => hostGeneratedImageStorage.captureGeneratedImageStorage(retryAdmission.getStore()),
    releaseGeneratedImageUpstream: (storage, record, invoke) =>
      hostGeneratedImageStorage.releaseGeneratedImageUpstream(storage, record, invoke),
    createMessage: (sessionId, body, opts) => deps.createMessage(sessionId, body, opts),
    broadcastMessageRow: (sessionId: string, message: Message, ownerScope?: DataOwnerBroadcastScope | null) => {
      if (ownerScope && !isDataOwnerBroadcastScopeCurrent(ownerScope)) return;
      deps.publish({ type: 'message_created', sessionId, messageId: message.id, message });
    },
    commitChatImageUrls: (params, db) => hostChatAttachments.commitChatImageUrls(params, db),
    t: key => uiText(key, key),
    invoke: async () => ({ ok: false }),
    publish: (sessionId, event, persistId, resolvedContent) =>
      deps.publish({ ...event, sessionId, event, persistId, resolvedContent }),
    readSource: async (_sessionId, image, session) => {
      if (image.pathOrigin === 'remote-agent') throw new Error('REMOTE_SOURCE_REQUIRED');
      if (session.remoteHostId) throw new Error('REMOTE_SOURCE_REQUIRED');
      const managed = image.url?.startsWith('cindy-media://') ? hostBlobStore.resolveSafe(image.url) : undefined;
      if (managed) {
        try { return await readGeneratedImageFile(managed.absPath); }
        catch (error) { if (!image.path) throw error; }
      }
      const source = image.path;
      if (!source) throw new Error('MEDIA_SOURCE_MISSING');
      return readGeneratedImageFile(source);
    },
  });
  let deferred: { clientEpoch: number; sessions: Set<string> } | undefined;
  const activeProfileReleases = new Set<Promise<void>>();
  async function recoverFromHistory(sessionId: string) {
    if (deps.isClosing?.()) return;
    if (!deps.isProfileHeld()) return delivery.recover(sessionId);
    const owner = getCurrentDbClientSnapshot();
    if (!owner) return;
    if (deferred?.clientEpoch !== owner.clientEpoch) {
      deferred = { clientEpoch: owner.clientEpoch, sessions: new Set() };
    }
    deferred.sessions.add(sessionId);
  }
  async function onProfileReleased() {
    if (deps.isClosing?.()) {
      deferred = undefined;
      return;
    }
    const pending = deferred;
    deferred = undefined;
    if (!pending) return;
    const run = (async () => {
      for (const sessionId of pending.sessions) {
        if (deps.isClosing?.()) return;
        if (getCurrentDbClientSnapshot()?.clientEpoch !== pending.clientEpoch) return;
        await recoverFromHistory(sessionId).catch(() => undefined);
      }
    })();
    activeProfileReleases.add(run);
    try {
      await run;
    } finally {
      activeProfileReleases.delete(run);
    }
  }
  async function drainAll(options?: { abortNetwork?: boolean }) {
    if (options?.abortNetwork) {
      deferred = undefined;
      delivery.abortNetwork();
    }
    while (activeProfileReleases.size > 0) {
      await Promise.allSettled([...activeProfileReleases]);
    }
    await delivery.drainRecoveries(options);
  }
  setGeneratedImageRecovery(
    recoverFromHistory,
    (signal) => (deps.isClosing?.() ? Promise.resolve() : delivery.reconcile(signal)),
    drainAll,
  );
  deps.registerProfileRelease(onProfileReleased);

  function deliverCodexGeneratedImage(sessionId: string, event: AgentEvent): Promise<readonly AgentEvent[]> {
    const warn = () => log.warn('Codex generated image delivery could not be persisted', { sessionId });
    try {
      const run = delivery.start(sessionId, event);
      if (!run) return Promise.resolve([]);
      run.completion.catch(warn);
      return run.published;
    } catch {
      warn();
      return Promise.resolve([]);
    }
  }
  function retry(sessionId: string, imageId: string, check: () => void) {
    return retryAdmission.run(check, () => delivery.recover(sessionId, imageId));
  }
  return { delivery, deliverCodexGeneratedImage, retry, open: () => delivery.open() };
}
