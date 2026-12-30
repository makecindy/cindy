import { DeviceLinkError } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { readProviderGroupCooling } from '../../../desktop/src/main/provider-group/coolingStore.js';
import type { ProviderGroupPersistedCooling } from '../../../desktop/src/main/provider-group/cooling.js';
import type { ProviderGroupBinding } from '../../../desktop/src/main/provider-group/bindings.js';
import {
  createProviderGroupRuntime,
  type ProviderGroupRuntime,
  type ProviderGroupRuntimePorts,
} from '../../../desktop/src/main/provider-group/runtimeCore.js';
import type { createProviderGroupStore } from '../../../desktop/src/main/provider-group/storeCore.js';
import { createProviderGroupStoreView } from '../../../desktop/src/main/provider-group/storeViewCore.js';
import { parseProviderShareAgentDeviceId } from '../../../desktop/src/main/device-link/providerShareGuestCore.js';
import { isProviderShareAgentDeviceId } from '../../../desktop/src/shared/providerShare.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostDeviceLink, RemotePushChannelListener } from '../device-link.js';
import { createHostProviderGroupContinuity, type HostContinuityRead } from './provider-group-continuity.js';
import { SHARE_DIRECTORY_CHANNEL, type HostShareDirectory } from './provider-share-directory.js';
import type { HostReceivedShareState } from './provider-share-received.js';

type HostGroupDeviceLink = Pick<ReturnType<typeof createHostDeviceLink>,
  'invokeRemoteWorker' | 'listAccountDevices' | 'getRemoteLinkCloseEpoch' | 'onRemoteLinkClosed' | 'onRemotePushChannel'>;
type HostGroupLinkEvents = Pick<HostGroupDeviceLink, 'getRemoteLinkCloseEpoch' | 'onRemoteLinkClosed' | 'onRemotePushChannel'>;
type ReceivedShares = ReturnType<ProviderGroupRuntimePorts['getReceivedShares']>;

export type HostGroupScheduling = Pick<ProviderGroupRuntimePorts,
  'onSubscriptionAccountsChanged' | 'readSubscriptionPoolScheduling' | 'readSubscriptionPoolModelAvailability'
  | 'prepareGroup' | 'writeCooling' | 'captureShareRecovery'>;

export interface HostProviderGroupRuntimeDeps {
  scheduling?: HostGroupScheduling;
  ownerKey(): string;
  isBoundaryPending(): boolean;
  deviceLink(): HostGroupDeviceLink | null;
  listLocalProviders(): Promise<ProviderView[]>;
  pluginGroups: ProviderGroupRuntimePorts['pluginGroups'];
  localDeviceName(): string;
  localAppVersion(): string;
  deviceLinkEndpoint(): string | undefined;
  groups: HostProviderGroupStore;
  listBindings(): Record<string, ProviderGroupBinding>;
  readSubscriptionPoolUsage: ProviderGroupRuntimePorts['readSubscriptionPoolUsage'];
  usage?: {
    claude?: Parameters<ProviderGroupRuntime['setClaudeUsageReader']>[0];
    codex?: Parameters<ProviderGroupRuntime['setCodexUsageReader']>[0];
    codexRateLimits?: Parameters<ProviderGroupRuntime['setCodexUsageReader']>[1];
    localLoad?: Parameters<ProviderGroupRuntime['setLocalLoad']>[0];
  };
  receivedShares?: {
    list(options?: { retainUnavailable: true }): ReceivedShares;
    accessEpoch(shareId: string): number;
    state(): HostReceivedShareState;
    removed?(shareId: string): boolean;
  };
  shareDirectory?: Pick<HostShareDirectory, 'readCatalog' | 'captureShareGuestAccess'>;
}

export interface HostProviderGroupRuntime extends ProviderGroupRuntime {
  supportsExecution(storage: { groups: HostProviderGroupStore; bindings: { listProviderGroupBindings: HostProviderGroupRuntimeDeps['listBindings'] } },
    scheduling: HostGroupScheduling): boolean;
  receivedShareState(): 'absent' | HostReceivedShareState;
  readsSharedComputers: boolean;
  attachDeviceLink(link: HostGroupLinkEvents): () => void;
  captureRemoteAccess(deviceId: string): () => boolean;
  readonly replySources: readonly [() => unknown, ...(() => unknown)[]];
}

export type HostProviderGroupStore = Pick<ReturnType<typeof createProviderGroupStore>, 'listProviderGroups' | 'readProviderGroup'>;

export function hostProviderGroupView(groups: HostProviderGroupStore) {
  return createProviderGroupStoreView({
    listProviderGroups: () => groups.listProviderGroups(),
    readProviderGroup: providerId => groups.readProviderGroup(providerId),
    writeProviderGroup: () => throwIpcError('UNSUPPORTED_CAPABILITY', 'Host cannot change provider groups yet'),
  });
}

type InvokeOptions = Parameters<ProviderGroupRuntimePorts['remoteBackgroundInvoke']>[3];

export function createHostProviderGroupRuntime(deps: HostProviderGroupRuntimeDeps): HostProviderGroupRuntime {
  const pushListeners = new Set<RemotePushChannelListener>();
  const cooling = new Map<string, ProviderGroupPersistedCooling>();
  const continuity = createHostProviderGroupContinuity({
    ownerKey: deps.ownerKey,
    isBoundaryPending: deps.isBoundaryPending,
    deviceLinkEndpoint: deps.deviceLinkEndpoint,
    deviceLink: deps.deviceLink,
    onReadDenied: deviceId => runtime.directory.invalidate(deviceId),
  });
  const groupView = hostProviderGroupView(deps.groups);

  const remoteBackgroundInvoke: ProviderGroupRuntimePorts['remoteBackgroundInvoke'] = async (agentDeviceId, channel, args, options?: InvokeOptions) => {
    const owner = deps.ownerKey();
    const assertCurrent = () => {
      if (deps.isBoundaryPending() || deps.ownerKey() !== owner) throw new DeviceLinkError('NOT_CONNECTED', 'remote read account changed');
    };
    assertCurrent();
    options?.preSend?.();
    if (isProviderShareAgentDeviceId(agentDeviceId)) {
      const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
      if (!deps.shareDirectory || !shareId || channel !== SHARE_DIRECTORY_CHANNEL || options?.liveProviderMetadata === true) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Host cannot reach shared computers yet');
      }
      return deps.shareDirectory.readCatalog(shareId, args, {
        signal: new AbortController().signal,
        assertCurrent: () => { assertCurrent(); options?.preSend?.(); },
      });
    }
    const link = deps.deviceLink();
    if (!link) throw new DeviceLinkError('NOT_CONNECTED', 'device link unavailable');
    const invoke = () => link.invokeRemoteWorker(agentDeviceId, channel, args, () => {
      assertCurrent();
      options?.preSend?.();
    }, options?.liveProviderMetadata === true || options?.noResultCache === true);
    const read: HostContinuityRead = {
      deviceId: agentDeviceId, link, channel, args, ownFreshness: options?.ownFreshness === true,
      allowed: () => {
        try { assertCurrent(); options?.preSend?.(); return true; } catch { return false; }
      },
      request: invoke,
    };
    return options?.liveProviderMetadata === true
      ? continuity.readLive(read)
      : continuity.read(read);
  };

  const runtime = createProviderGroupRuntime({
    ownerKey: deps.ownerKey,
    isBoundaryPending: deps.isBoundaryPending,
    onSubscriptionAccountsChanged: deps.scheduling?.onSubscriptionAccountsChanged ?? (() => () => {}),
    onRemotePushChannel: (listener) => {
      pushListeners.add(listener);
      return () => { pushListeners.delete(listener); };
    },
    remoteBackgroundInvoke,
    getRemoteLinkCloseEpoch: deviceId => deps.deviceLink()?.getRemoteLinkCloseEpoch(deviceId) ?? 0,
    captureRemoteReadAccess: deviceId => continuity.captureAccess(deviceId),
    readSubscriptionPoolUsage: deps.readSubscriptionPoolUsage,
    readSubscriptionPoolScheduling: deps.scheduling?.readSubscriptionPoolScheduling ?? (async () => null),
    readSubscriptionPoolModelAvailability: deps.scheduling?.readSubscriptionPoolModelAvailability ?? (async () => null),
    getReceivedShares: options => deps.receivedShares?.list(options) ?? [],
    providerShareAccessEpoch: shareId => deps.receivedShares?.accessEpoch(shareId) ?? 0,
    receivedShareRemoved: shareId => deps.receivedShares?.removed?.(shareId) ?? false,
    captureCatalogAccess: deps.shareDirectory ? agentDeviceId => {
      const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
      return shareId ? deps.shareDirectory!.captureShareGuestAccess(shareId).assertCurrent : undefined;
    } : null,
    listLocalProviders: deps.listLocalProviders,
    pluginGroups: deps.pluginGroups,
    localDeviceName: deps.localDeviceName,
    localAppVersion: deps.localAppVersion,
    listDevices: async () => {
      const link = deps.deviceLink();
      if (!link) throw new DeviceLinkError('NOT_CONNECTED', 'device link unavailable');
      return (await link.listAccountDevices()).devices;
    },
    deviceLinkEndpoint: deps.deviceLinkEndpoint,
    prepareGroup: deps.scheduling?.prepareGroup ?? (async () => {}),
    captureShareRecovery: deps.scheduling?.captureShareRecovery,
    readGroup: groupView.readProviderGroup,
    listBindings: deps.listBindings,
    readCooling: () => cooling.get(deps.ownerKey()) ?? readProviderGroupCooling(),
    writeCooling: deps.scheduling?.writeCooling ?? (value => { cooling.set(deps.ownerKey(), value); }),
  });

  runtime.setClaudeUsageReader(deps.usage?.claude ?? null);
  runtime.setCodexUsageReader(deps.usage?.codex ?? null, deps.usage?.codexRateLimits ?? null);
  runtime.setLocalLoad(deps.usage?.localLoad ?? null);

  return Object.assign(runtime, {
    supportsExecution: (storage: { groups: HostProviderGroupStore; bindings: { listProviderGroupBindings: HostProviderGroupRuntimeDeps['listBindings'] } },
      scheduling: HostGroupScheduling) => !!deps.scheduling && deps.scheduling === scheduling && deps.groups === storage.groups
        && deps.listBindings === storage.bindings.listProviderGroupBindings && !!deps.usage?.claude && !!deps.usage.codex
        && !!deps.usage.codexRateLimits && !!deps.usage.localLoad,
    receivedShareState: () => deps.receivedShares?.state() ?? 'absent',
    readsSharedComputers: deps.shareDirectory !== undefined,
    attachDeviceLink: (link: HostGroupLinkEvents) => {
      const offClose = link.onRemoteLinkClosed(deviceId => {
        if (deps.deviceLink() !== link) return;
        continuity.onLinkClosed(deviceId, link);
        runtime.directory.invalidate(deviceId);
      });
      const offPush = link.onRemotePushChannel((...event) => {
        continuity.onPush(event[0], event[1]);
        for (const listener of pushListeners) listener(...event);
      });
      return () => { offClose(); offPush(); };
    },
    captureRemoteAccess: (deviceId: string) => continuity.captureAccess(deviceId),
    replySources: [deps.deviceLink, deps.deviceLinkEndpoint, continuity.generation] as const,
  });
}
