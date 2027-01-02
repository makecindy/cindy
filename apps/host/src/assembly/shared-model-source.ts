import type { ProviderShareReceived } from '@cindy/device-link';
import { shareHostRevocationTarget } from '@cindy/maker-shared/device-link-revocation';
import type { AgentKind } from '@cindy/model-providers';
import { getActiveDataOwnerPushStamp, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
import { CONTROLLED_SOURCE_READ_TIMEOUT_MS } from '../../../desktop/src/main/maker-ipc/controlledModelCatalog.js';
import {
  readDeviceProviderCatalog, resolveRemoteProviderRoute,
} from '../../../desktop/src/main/remote-agent/controller/deviceCatalog.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { pluginEngineKeyFromProviderId } from '../../../desktop/src/shared/pluginEngines.js';
import { providerShareIdOfAgentDeviceId } from '../../../desktop/src/shared/providerShare.js';
import type { HostAgentLocation } from '../agent/agent-location.js';
import { throwRemoteTargetUnavailable } from '../agent/remoteTargetCore.js';
import type { GuestExecutionDeviceLink, GuestExecutionSession } from '../agent/wave4/providerShareGuestExecutionCore.js';
import type { ReceivedShareHostSession } from '../agent/wave4/receivedShareHostLookupCore.js';
import type { HostModelCatalogPorts } from '../device-link-usage-plugins.js';
import {
  createHostGroupShareRead, type GroupShareReadLink, type HostGroupShareReadSources,
} from './provider-group-share-read.js';
import { createHostSharedModelList } from './shared-model-list.js';

const CATALOG_TIMEOUT_MS = 15_000;

export interface SharedModelLink extends GuestExecutionDeviceLink, Pick<GroupShareReadLink, 'invokeGuardedDeviceRead'> {
  readonly shareRevocation: NonNullable<GroupShareReadLink['settingsRevocation']>;
  readonly relay: { onChanged(listener: () => void): () => void };
  peerRegionShare(shareId: string): boolean | null;
  receivedSharesAllowed(): boolean;
  readRelaySettings(): { agentNetEnabled?: boolean; agentNetOnlyEncrypted?: boolean } | null;
}

export interface HostSharedModelSourceDeps extends Pick<HostGroupShareReadSources,
  'serverApi' | 'account' | 'deviceId' | 'holdGeneration' | 'isProfileHeld' | 'warn'> {
  deviceLink(): SharedModelLink | null;
  passportId(): string | null | undefined;
  onProfileHold(listener: () => void): () => void;
}

export function createHostSharedModelSource(deps: HostSharedModelSourceDeps) {
  const listeners = new Set<() => void>();
  const readLinks = new WeakMap<SharedModelLink, GroupShareReadLink>();
  let watched: { link: SharedModelLink; off: () => void } | null = null;
  let opened = false;
  let closed = false;

  function emit(): void {
    if (opened && !closed) read.sync();
    for (const listener of [...listeners]) {
      try { listener(); } catch { deps.warn('SHARED_MODEL_LISTENER_FAILED'); }
    }
  }

  function deviceLink(): SharedModelLink | null {
    const link = closed ? null : deps.deviceLink();
    if (watched?.link !== link) {
      watched?.off();
      watched = link ? { link, off: link.relay.onChanged(emit) } : null;
    }
    return link;
  }

  function readLink(): GroupShareReadLink | null {
    const link = deviceLink();
    if (!link) return null;
    let adapted = readLinks.get(link);
    if (!adapted) {
      adapted = {
        get settingsRevocation() { return link.shareRevocation; },
        invokeGuardedDeviceRead: request => link.invokeGuardedDeviceRead(request),
        readDeviceLinkSettings() {
          const settings = link.readRelaySettings();
          return { agentNetOnlyEncrypted: settings?.agentNetEnabled === true && settings.agentNetOnlyEncrypted === true };
        },
      };
      readLinks.set(link, adapted);
    }
    return adapted;
  }

  const read = createHostGroupShareRead({
    serverApi: deps.serverApi, account: deps.account, deviceId: deps.deviceId, deviceLink: readLink,
    holdGeneration: deps.holdGeneration, isProfileHeld: deps.isProfileHeld, warn: deps.warn,
  });
  const receivedShares = () => {
    opened = true;
    const shares = read.ports.receivedShares();
    return shares && { ...shares, removed: (shareId: string) => shares.removed?.(shareId) === true };
  };
  const shareDirectory = () => { opened = true; return read.directory(); };
  const runtimeKey = () => { opened = true; return read.runtimeKey(); };

  const session: GuestExecutionSession = {
    access: { shareDirectory, receivedShares, onReceivedChanged: read.ports.onReceivedChanged },
    lifecycle: { runtimeKey, onRuntimeChanged: read.ports.onReceivedChanged },
  };
  const directorySession: ReceivedShareHostSession = {
    access: { receivedShares },
    authority: { current: () => runtimeKey() !== null },
    ownerStamp: getActiveDataOwnerPushStamp,
    passportId: deps.passportId,
  };

  function shareIdOf(agentDeviceId: string): string {
    return providerShareIdOfAgentDeviceId(agentDeviceId)
      ?? throwIpcError('INVALID_PARAMS', 'agentDeviceId must be a shared provider');
  }

  function directoryFor() {
    return shareDirectory() ?? throwIpcError('REMOTE_AGENT_SHARE_UNAVAILABLE', 'Shared providers are unavailable on this Host');
  }

  function captureAccess(agentDeviceId: string): () => void {
    const access = directoryFor().captureShareGuestAccess(shareIdOf(agentDeviceId));
    return () => access.assertCurrent();
  }

  const receivedRow = (shareId: string) => receivedShares()?.list().find(row => row.shareId === shareId);
  const wasRemoved = (shareId: string) => deviceLink()?.peerRegionShare(shareId) === false && receivedShares()?.removed(shareId) === true;

  function throwRemoved(): never {
    throwIpcError('REMOTE_AGENT_SHARE_REMOVED', 'This shared provider is no longer shared with you');
  }

  function canRunHere(share: ProviderShareReceived): boolean {
    return share.status === 'active' && !pluginEngineKeyFromProviderId(share.providerId)
      && deviceLink()?.shareRevocation.capture(shareHostRevocationTarget(share)).state !== 'closed';
  }

  function assertStillShared(shareId: string): void {
    const row = receivedRow(shareId);
    if (row?.status === 'paused') throwIpcError('REMOTE_AGENT_SHARE_PAUSED', 'The owner paused this shared provider');
    if (row) return;
    if (deviceLink()?.peerRegionShare(shareId)) {
      throwRemoteTargetUnavailable('share-cross-region', 'Shared providers from another region cannot run on this Host yet');
    }
    if (wasRemoved(shareId)) throwRemoved();
  }

  async function prepareAccess(agentDeviceId: string): Promise<() => void> {
    const shareId = shareIdOf(agentDeviceId);
    if (receivedRow(shareId)?.status !== 'active') await receivedShares()?.requests().refresh('resolve');
    assertStillShared(shareId);
    if (!receivedRow(shareId)) throwIpcError('REMOTE_AGENT_SHARE_UNAVAILABLE', 'This Host cannot confirm the shared provider right now');
    return captureAccess(agentDeviceId);
  }

  async function recheckAccess(agentDeviceId: string): Promise<void> {
    const shareId = shareIdOf(agentDeviceId);
    try { await receivedShares()?.requests().refresh('resolve'); } catch { return; }
    assertStillShared(shareId);
  }

  const location: HostAgentLocation = {
    captureAccess,
    prepareAccess,
    async readRuntimeCatalog(agentDeviceId: string, agentKind: AgentKind, model: string, providerId: string | null) {
      const assertAccess = await prepareAccess(agentDeviceId);
      const directory = directoryFor();
      const catalog = await readDeviceProviderCatalog((_peer, _channel, args, options) =>
        directory.readCatalog(shareIdOf(agentDeviceId), args, {
          signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
          assertCurrent() { assertAccess(); options?.preSend?.(); },
        }), agentDeviceId, { live: true });
      assertAccess();
      if (catalog.stale) throwIpcError('PRECONDITION_FAILED', 'Live model permissions are unavailable');
      try {
        resolveRemoteProviderRoute({ agentDeviceId, agentKind, model, providerId }, catalog);
      } catch {
        throwIpcError('MODEL_SELECTION_UNAVAILABLE', 'The shared provider does not offer this model');
      }
      return catalog;
    },
  };

  const list = createHostSharedModelList({
    runtimeKey,
    receivedShares,
    onReceivedChanged: read.ports.onReceivedChanged,
    canRunHere,
    blockedByPolicy: () => deviceLink()?.receivedSharesAllowed() === false,
    warn: deps.warn,
  });

  const modelCatalog: HostModelCatalogPorts = {
    sharedLocations: list.locations,
    onSharedLocationsChanged: list.onChanged,
    async readShared(agentDeviceId, channel, args, assertCurrent) {
      const signal = AbortSignal.timeout(CONTROLLED_SOURCE_READ_TIMEOUT_MS);
      try {
        return await directoryFor().readModelSource(shareIdOf(agentDeviceId), channel, args, { signal, assertCurrent });
      } catch (error) {
        if (signal.aborted) throwIpcError('DEVICE_LINK_TIMEOUT', 'The shared computer did not answer in time');
        throw error;
      }
    },
    async retryShared(agentDeviceId) { await prepareAccess(agentDeviceId); },
    assertSharedNotRemoved(shareId) { if (wasRemoved(shareId)) throwRemoved(); },
  };

  const offHold = deps.onProfileHold(emit);
  const offSession = onAppSessionInvalidated(emit);

  return {
    session,
    directorySession,
    modelCatalog,
    location,
    recheckAccess,
    deviceLink,
    onChanged(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    close(): void {
      if (closed) return;
      closed = true;
      offHold();
      offSession();
      watched?.off();
      watched = null;
      list.close();
      read.close();
      listeners.clear();
    },
  };
}

export type HostSharedModelSource = ReturnType<typeof createHostSharedModelSource>;
