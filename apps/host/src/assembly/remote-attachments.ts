import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { createMediaTransfer, DirectMediaRouteState, type MediaTransferPorts } from '../../../desktop/src/main/device-link/mediaTransfer.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { configureHostComposerDraftAttachmentDownloader } from '../agent/composer-drafts.js';
import { createHostRemoteAttachmentTransferHolder, type HostRemoteAttachmentPort } from '../agent/remoteAttachmentsCore.js';
import { hostOutbound } from '../outbound.mjs';
import type { createHostServerApi } from '../server-api.js';

export function createHostRemoteAttachmentAssembly(deps: {
  captureRemoteControllerAccess(peerDeviceId: string): (() => void) | null;
}) {
  const transferHolder = createHostRemoteAttachmentTransferHolder({
    readOwnerScope: activeOwnerScopeKey,
    isBoundaryPending: isAppSessionBoundaryPending,
  });
  const accessListeners = new Set<() => void>();
  let accessUnsubscribes: Array<() => void> = [];
  let bindingEpoch = 0;

  const stopAccessObservers = () => {
    for (const unsub of accessUnsubscribes) {
      try { unsub(); } catch {}
    }
    accessUnsubscribes = [];
  };

  const revalidateAccess = () => {
    for (const listener of [...accessListeners]) {
      try { listener(); } catch {}
    }
  };

  const attachmentsPort: HostRemoteAttachmentPort = {
    transferHolder,
    captureRemoteControllerAccess: peer => deps.captureRemoteControllerAccess(peer),
    subscribeAccessChange: listener => {
      accessListeners.add(listener);
      return () => { accessListeners.delete(listener); };
    },
  };

  function observeAccessChanges(subscribers: Array<(listener: () => void) => () => void>): void {
    stopAccessObservers();
    accessUnsubscribes = subscribers.map(subscribe => subscribe(revalidateAccess));
  }

  function bindDeviceLinkTransfer(input: {
    endpoint: string;
    serverApi: ReturnType<typeof createHostServerApi>;
  }): () => void {
    stopAccessObservers();
    const epoch = ++bindingEpoch;
    const hostMediaFetch: MediaTransferPorts['deviceLinkApiFetch'] = <T>(
      apiPath: string,
      opts?: Parameters<MediaTransferPorts['deviceLinkApiFetch']>[1],
    ): Promise<T> =>
      input.serverApi<T>(apiPath, { ...opts, baseUrl: input.endpoint, cache: 'no-store', redactErrorDetails: true });
    const hostMediaRoute = new DirectMediaRouteState(() => Date.now());
    const hostMediaTransfer = createMediaTransfer({
      fetch: (url, init) => hostOutbound.outboundFetch(url, init),
      uploadFetch: (url, init) => hostOutbound.outboundFetch(url, init),
      deviceLinkApiFetch: hostMediaFetch,
      officialDeviceLinkApiFetch: hostMediaFetch,
      requireAppCapability: () => undefined,
      mediaRouteForUpload: () => hostMediaRoute,
    });
    const release = transferHolder.bind(hostMediaTransfer);
    configureHostComposerDraftAttachmentDownloader((ossKey, destination, integrity) => {
      const active = transferHolder.capture();
      if (!active) return Promise.reject(createIpcError('PRECONDITION_FAILED', 'Host remote attachment transfer retired'));
      return active.downloadToFile(ossKey, destination, integrity);
    });
    return () => {
      release();
      if (bindingEpoch === epoch) {
        stopAccessObservers();
        configureHostComposerDraftAttachmentDownloader(null);
      }
    };
  }

  function clearDeviceLinkTransfer(): void {
    bindingEpoch += 1;
    stopAccessObservers();
    transferHolder.clear();
    configureHostComposerDraftAttachmentDownloader(null);
  }

  return {
    attachmentsPort,
    bindDeviceLinkTransfer,
    observeAccessChanges,
    revalidateAccess,
    clearDeviceLinkTransfer,
  };
}
