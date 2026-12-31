import type { AgentKind } from '@cindy/model-providers';
import { getActiveDataOwnerPushStamp, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
import {
  readDeviceProviderCatalog, resolveRemoteProviderRoute,
} from '../../../desktop/src/main/remote-agent/controller/deviceCatalog.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { providerShareIdOfAgentDeviceId } from '../../../desktop/src/shared/providerShare.js';
import type { HostAgentLocation } from '../agent/agent-location.js';
import { throwRemoteTargetUnavailable } from '../agent/remoteTargetCore.js';
import type { HostReceivedShareAccess, HostShareDirectoryAccess } from '../agent/wave4/providerShareAccessCore.js';
import type { GuestExecutionDeviceLink, GuestExecutionSession } from '../agent/wave4/providerShareGuestExecutionCore.js';
import type { ReceivedShareHostSession } from '../agent/wave4/receivedShareHostLookupCore.js';
import {
  createHostGroupShareRead, type GroupShareReadLink, type HostGroupShareReadSources,
} from './provider-group-share-read.js';
import type { HostShareGuestExecutionDeps } from './provider-share-guest-execution.js';

const CATALOG_TIMEOUT_MS = 15_000;

export interface SharedModelLink extends GuestExecutionDeviceLink, Pick<GroupShareReadLink, 'invokeGuardedDeviceRead'> {
  readonly shareRevocation: NonNullable<GroupShareReadLink['settingsRevocation']>;
  readonly relay: { onChanged(listener: () => void): () => void };
  peerRegionShare(shareId: string): boolean | null;
  readRelaySettings(): { agentNetEnabled?: boolean; agentNetOnlyEncrypted?: boolean } | null;
}

export interface HostSharedModelSourceDeps extends Pick<HostGroupShareReadSources,
  'serverApi' | 'account' | 'deviceId' | 'holdGeneration' | 'isProfileHeld' | 'warn'> {
  deviceLink(): SharedModelLink | null;
  passportId(): string | null | undefined;
  onProfileHold(listener: () => void): () => void;
  sharing?(): SharedModelSharing | null;
}

export interface SharedModelSharing {
  readonly session: SharedModelSession | null;
  readonly crossRegion: SharedModelCrossRegion | null;
}

export type SharedModelCrossRegion = NonNullable<ReturnType<NonNullable<HostShareGuestExecutionDeps['crossRegion']>>>;

export interface SharedModelSession {
  readonly access: Pick<GuestExecutionSession['access'], 'onReceivedChanged'> & {
    shareDirectory(): HostShareDirectoryAccess | null;
    receivedShares(): Pick<HostReceivedShareAccess, 'list' | 'removed'> & { requests(): { refresh(reason: 'resolve'): Promise<unknown> } } | null;
  };
  readonly lifecycle: GuestExecutionSession['lifecycle'];
}

export const HOST_SHARED_MODEL_SOURCE_NOTES = {
  reader: '收到的分享只有一个读取者。分享还没切到 Host，或者这一轮没能启动时，由这里自己读同区名单；分享在用时改用分享会话的名单和目录，自己的读取停下，不同时读两份。',
  region: '自己读的名单只有同区，跨区分享一律拒绝。分享会话的名单两个区都有，跨区分享用会话里的跨区实例启动和读目录。',
  changing: '分享启用或收回都调 sharingChanged：先停下或恢复自己的读取，再通知正在用分享的任务重新核对；会话不同，旧会话上的任务随之中止。',
} as const;

export function createHostSharedModelSource(deps: HostSharedModelSourceDeps) {
  const listeners = new Set<() => void>();
  const readLinks = new WeakMap<SharedModelLink, GroupShareReadLink>();
  let watched: { link: SharedModelLink; off: () => void } | null = null;
  let opened = false;
  let closed = false;
  const sharing = () => (closed ? null : deps.sharing?.() ?? null);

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
    const link = sharing() ? null : deviceLink();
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
  const ownShares = () => {
    opened = true;
    const shares = read.ports.receivedShares();
    return shares && { ...shares, removed: (shareId: string) => shares.removed?.(shareId) === true };
  };
  const runtimeKey = () => { opened = true; return read.runtimeKey(); };

  const own: SharedModelSession = {
    access: {
      shareDirectory() { opened = true; return read.ports.shareDirectory(); },
      receivedShares: ownShares,
      onReceivedChanged: read.ports.onReceivedChanged,
    },
    lifecycle: { runtimeKey, onRuntimeChanged: read.ports.onReceivedChanged },
  };
  function current(): SharedModelSession | null {
    const shared = sharing();
    return shared ? shared.session : own;
  }
  const receivedShares = () => current()?.access.receivedShares() ?? null;
  const directorySession: ReceivedShareHostSession = {
    access: { receivedShares: ownShares },
    authority: { current: () => runtimeKey() !== null },
    ownerStamp: getActiveDataOwnerPushStamp,
    passportId: deps.passportId,
  };

  function shareIdOf(agentDeviceId: string): string {
    return providerShareIdOfAgentDeviceId(agentDeviceId)
      ?? throwIpcError('INVALID_PARAMS', 'agentDeviceId must be a shared provider');
  }

  function directoryFor() {
    return current()?.access.shareDirectory() ?? throwIpcError('REMOTE_AGENT_SHARE_UNAVAILABLE', 'Shared providers are unavailable on this Host');
  }

  function captureAccess(agentDeviceId: string): () => void {
    const access = directoryFor().captureShareGuestAccess(shareIdOf(agentDeviceId));
    return () => access.assertCurrent();
  }

  const receivedRow = (shareId: string) => receivedShares()?.list().find(row => row.shareId === shareId);

  function assertStillShared(shareId: string): void {
    const row = receivedRow(shareId);
    if (row?.status === 'paused') throwIpcError('REMOTE_AGENT_SHARE_PAUSED', 'The owner paused this shared provider');
    if (row) return;
    const peerRegion = sharing() ? false : deviceLink()?.peerRegionShare(shareId) ?? null;
    if (peerRegion) throwRemoteTargetUnavailable('share-cross-region', 'Shared providers from another region cannot run on this Host yet');
    if (peerRegion === false && receivedShares()?.removed(shareId)) throwIpcError('REMOTE_AGENT_SHARE_REMOVED', 'This shared provider is no longer shared with you');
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

  const offHold = deps.onProfileHold(emit);
  const offSession = onAppSessionInvalidated(emit);

  return {
    get session() { return current(); },
    crossRegion: () => sharing()?.crossRegion ?? null,
    sharingChanged: emit,
    directorySession,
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
      read.close();
      listeners.clear();
    },
  };
}

export type HostSharedModelSource = ReturnType<typeof createHostSharedModelSource>;
