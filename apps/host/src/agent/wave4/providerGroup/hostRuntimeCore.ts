import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostProviderGroupCommandSources, HostProviderGroupCutoverPorts } from '../../../assembly/provider-group-command.js';
import type { createHostGroupStorage, HostGroupWriterPolicy } from '../../../assembly/provider-group-storage.js';
import { hostProviderGroupMemberLocator } from '../../../ipc-bindings/provider-group.js';
import type { HostGroupScheduling, HostProviderGroupRuntime, HostProviderGroupRuntimeDeps } from '../../provider-group-runtime.js';
import { readProviderGroupSessionPrefs } from './accountActions.js';
import type { ProviderGroupCommandPorts } from './commandCore.js';
import { createProviderGroupHostOwner, type ProviderGroupHostCommandOwner } from './hostOwnerCore.js';
import { createProviderGroupHostQuotaRefresh, hostCodexQuotaTargets, type ProviderGroupHostQuotaSources } from './quotaRefreshCore.js';
import { createProviderGroupHostRebalance, type ProviderGroupHostRebalance, type ProviderGroupRebalanceSessionPorts } from './rebalanceCore.js';
import type { ProviderGroupShareGuestPort } from './remoteManage.js';

type Unsubscribe = () => void;
type Lease = NonNullable<ReturnType<HostProviderGroupCommandSources['admission']>>;
type Link = NonNullable<ReturnType<HostProviderGroupRuntimeDeps['deviceLink']>>;
type Remote = ProviderGroupCommandPorts['remote'];
type ReceivedShares = NonNullable<HostProviderGroupRuntimeDeps['receivedShares']>;
type ShareDirectory = NonNullable<HostProviderGroupRuntimeDeps['shareDirectory']>;
type OwnedRemote = 'lifetime' | 'localDeviceId' | 'captureRemoteAccess' | 'invalidateCatalog' | 'shareGuest' | 'shareDirectory';

export interface ProviderGroupHostScope {
  readOwnerStamp(): HostIpcOwnerStamp | null;
  ownerKey(): string;
  isBoundaryPending(): boolean;
  admission(): Lease | null;
  isHeldForDesktop(): boolean;
  profileHoldGeneration(): number;
  assertWritable(): void;
  deviceLink(): Link | null;
  onInvalidated(listener: () => void): Unsubscribe;
}

export interface ProviderGroupReceivedShareAccess extends ReceivedShares {
  requests(): { refresh(reason: string): Promise<unknown> };
}

export interface ProviderGroupSharePorts {
  receivedShares(): ProviderGroupReceivedShareAccess | null;
  shareDirectory(): ShareDirectory | null;
  onReceivedChanged(listener: () => void): Unsubscribe;
  shareChanged(providerId?: string): void;
}

export type ProviderGroupCutoverSources = Omit<HostProviderGroupCutoverPorts, 'remote'> & { readonly remote: Omit<Remote, OwnedRemote> };

export interface ProviderGroupWriterSlot {
  policy(): HostGroupWriterPolicy | null;
  bind(policy: HostGroupWriterPolicy): void;
  release(policy: HostGroupWriterPolicy): void;
}

export interface ProviderGroupHostRuntimeSources {
  readonly profileDir: string;
  readonly scope: ProviderGroupHostScope;
  readonly storage: ReturnType<typeof createHostGroupStorage>;
  readonly writer: ProviderGroupWriterSlot;
  withAvailabilityPolicyMutation: HostGroupWriterPolicy['withAvailabilityPolicyMutation'];
  readonly runtime: Omit<HostProviderGroupRuntimeDeps,
    'ownerKey' | 'isBoundaryPending' | 'deviceLink' | 'groups' | 'listBindings' | 'receivedShares' | 'shareDirectory'>;
  readonly command: Pick<HostProviderGroupCommandSources,
    'reads' | 'captureDocument' | 'publish' | 'tapBroadcast' | 'invokeRemoteAgent' | 'selfDeviceId' | 'notifyFastPolicyChanged'>;
  accounts(): HostProviderGroupCommandSources['accounts'];
  readonly share: ProviderGroupSharePorts;
  readonly session: ProviderGroupRebalanceSessionPorts;
  readonly quota: ProviderGroupHostQuotaSources;
  cutover(lifetime: AbortSignal): ProviderGroupCutoverSources;
  createRuntime(deps: HostProviderGroupRuntimeDeps): HostProviderGroupRuntime;
  createCommand(sources: HostProviderGroupCommandSources): ProviderGroupHostCommandOwner;
  warn(code: 'PROVIDER_GROUP_OWNER_OPEN_FAILED' | 'PROVIDER_GROUP_OWNER_CLOSE_FAILED' | 'PROVIDER_GROUP_REBALANCE_REMEMBER_FAILED' | 'PROVIDER_GROUP_QUOTA_REFRESH_FAILED'): void;
}

export interface ProviderGroupHostBundle {
  readonly command: ProviderGroupHostCommandOwner;
  readonly runtime: HostProviderGroupRuntime;
  readonly rebalance: Pick<ProviderGroupHostRebalance, 'take' | 'failed'>;
  readonly scheduling: HostGroupScheduling | undefined;
  readonly policy: HostGroupWriterPolicy;
  close(): Promise<void>;
}

function retired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider group owner retired');
}

function unreachable(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Host cannot reach shared computers yet');
}

export function createProviderGroupWriterSlot(): ProviderGroupWriterSlot {
  let bound: HostGroupWriterPolicy | null = null;
  return {
    policy: () => bound,
    bind(policy) {
      if (bound && bound !== policy) throwIpcError('PRECONDITION_FAILED', 'Provider group writer already bound');
      bound = policy;
    },
    release(policy) {
      if (bound === policy) bound = null;
    },
  };
}

function pinScheduling(scheduling: HostGroupScheduling | undefined, lifetime: AbortSignal, live: () => boolean): HostGroupScheduling | undefined {
  if (!scheduling) return undefined;
  return {
    ...scheduling,
    onSubscriptionAccountsChanged(listener) {
      if (!live()) return () => {};
      const off = scheduling.onSubscriptionAccountsChanged((...event) => { if (live()) listener(...event); });
      lifetime.addEventListener('abort', off, { once: true });
      return () => { lifetime.removeEventListener('abort', off); off(); };
    },
  };
}

function pinReceivedShares(shares: ReceivedShares, live: () => boolean): ReceivedShares {
  return {
    list(options) {
      if (!live()) retired();
      return shares.list(options);
    },
    accessEpoch(shareId) {
      if (!live()) retired();
      return shares.accessEpoch(shareId);
    },
    state: () => (live() ? shares.state() : 'unavailable'),
    removed: shareId => live() && (shares.removed?.(shareId) ?? false),
  };
}

function pinShareDirectory(directory: ShareDirectory, live: () => boolean): ShareDirectory {
  const check = () => { if (!live()) retired(); };
  return {
    captureShareGuestAccess(shareId) {
      check();
      const access = directory.captureShareGuestAccess(shareId);
      return { ...access, assertCurrent() { check(); access.assertCurrent(); } };
    },
    async readCatalog(shareId, args, guard) {
      check();
      return directory.readCatalog(shareId, args, { ...guard, assertCurrent() { check(); guard.assertCurrent(); } });
    },
  };
}

function readShares(ports: ProviderGroupSharePorts) {
  const received: ReceivedShares = {
    list: options => ports.receivedShares()?.list(options) ?? [],
    accessEpoch: shareId => ports.receivedShares()?.accessEpoch(shareId) ?? 0,
    state: () => ports.receivedShares()?.state() ?? 'unavailable',
    removed: shareId => ports.receivedShares()?.removed?.(shareId) ?? false,
  };
  const directory: ShareDirectory = {
    captureShareGuestAccess: shareId => (ports.shareDirectory() ?? unreachable()).captureShareGuestAccess(shareId),
    readCatalog: (shareId, args, guard) => (ports.shareDirectory() ?? unreachable()).readCatalog(shareId, args, guard),
  };
  return { received, directory };
}

function pinShareGuest(ports: ProviderGroupSharePorts, received: ReceivedShares, live: () => boolean): ProviderGroupShareGuestPort {
  return {
    ...pinReceivedShares(received, live),
    async refresh(reason) {
      if (!live()) retired();
      await ports.receivedShares()?.requests().refresh(reason ?? 'remote-group');
    },
  };
}

export function createProviderGroupHostRuntime(sources: ProviderGroupHostRuntimeSources) {
  const { scope, storage } = sources;

  function identity(): readonly unknown[] | null {
    if (scope.isBoundaryPending() || scope.isHeldForDesktop()) return null;
    const stamp = scope.readOwnerStamp();
    const db = getCurrentDbClientSnapshot();
    const lease = scope.admission();
    if (!stamp?.dataOwnerId || !db || db.userId !== stamp.dataOwnerId || !lease) return null;
    return [stamp.dataOwnerId, stamp.ownerGeneration, scope.ownerKey(), db, lease, scope.profileHoldGeneration(), scope.deviceLink(),
      sources.share.shareDirectory() !== null];
  }

  function open(lifetime: AbortSignal, key: readonly unknown[]): ProviderGroupHostBundle {
    const lease = scope.admission() ?? retired();
    const link = scope.deviceLink();
    const live = () => {
      if (lifetime.aborted) return false;
      const now = identity();
      if (now && now.length === key.length && now.every((part, index) => Object.is(part, key[index]))) return true;
      owner.sync();
      return false;
    };
    const policy: HostGroupWriterPolicy = {
      check() {
        if (!live()) retired();
        lease.assertCurrent();
        scope.assertWritable();
      },
      withAvailabilityPolicyMutation: (providerId, work) => sources.withAvailabilityPolicyMutation(providerId, async () => {
        policy.check();
        return work();
      }),
    };
    const cleanups: Unsubscribe[] = [];
    const cleanup = () => {
      for (const off of cleanups.splice(0).reverse()) {
        try { off(); } catch { }
      }
    };
    sources.writer.bind(policy);
    cleanups.push(() => sources.writer.release(policy));
    try {
      const cutover = sources.cutover(lifetime);
      const shares = readShares(sources.share);
      const readsSharedComputers = sources.share.shareDirectory() !== null;
      const scheduling = pinScheduling(sources.runtime.scheduling, lifetime, live);
      const runtime = sources.createRuntime({
        ...sources.runtime,
        scheduling,
        ownerKey: () => scope.ownerKey(),
        isBoundaryPending: () => !live(),
        deviceLink: () => (live() ? link : null),
        groups: storage.groups,
        listBindings: storage.bindings.listProviderGroupBindings,
        receivedShares: pinReceivedShares(shares.received, live),
        ...(readsSharedComputers ? { shareDirectory: pinShareDirectory(shares.directory, live) } : {}),
      });
      if (link) cleanups.push(runtime.attachDeviceLink(link));
      const captureRemoteAccess = (deviceId: string) => {
        const access = runtime.captureRemoteAccess(deviceId);
        return () => live() && access();
      };
      const reads = {
        get router() { return runtime.router; },
        get directory() { return runtime.directory; },
        remoteClient: () => runtime.remoteClient(),
        receivedShareState: () => (live() ? runtime.receivedShareState() : 'unavailable' as const),
        readsSharedComputers: runtime.readsSharedComputers,
        captureRemoteAccess,
      };
      const rebalance = createProviderGroupHostRebalance({
        session: sources.session,
        runtime: reads,
        locator: hostProviderGroupMemberLocator(sources.command.reads),
        readBinding: sessionId => storage.bindings.readProviderGroupBinding(sessionId),
        readGroup: providerId => storage.groups.readProviderGroup(providerId),
        readSessionRow: sessionId => sources.command.reads.readSessionRow(sessionId),
        readPrefs: readProviderGroupSessionPrefs,
        live,
        now: () => Date.now(),
        warn: code => sources.warn(code),
      });
      const quota = createProviderGroupHostQuotaRefresh({
        readCodexRateLimits: providerId => sources.quota.readCodexRateLimits(providerId),
        readPoolView: providerId => sources.quota.readPoolView(providerId),
        targets: hostCodexQuotaTargets,
        live,
        now: Date.now,
        warn: code => sources.warn(code),
      });
      const { remote } = cutover;
      const command = sources.createCommand({
        ...sources.command,
        shareChanged: providerId => { if (live()) sources.share.shareChanged(providerId); },
        rebalance,
        quota,
        profileDir: sources.profileDir,
        storage,
        runtime: reads,
        accounts: sources.accounts(),
        admission: () => (live() ? scope.admission() : null),
        assertWritable: () => policy.check(),
        isHeldForDesktop: () => !live(),
        profileHoldGeneration: () => scope.profileHoldGeneration(),
        cutover: {
          ...cutover,
          remote: {
            ...remote,
            lifetime,
            localDeviceId: () => sources.command.reads.localDeviceId(),
            captureRemoteAccess,
            invalidateCatalog: deviceId => runtime.directory.invalidate(deviceId),
            shareGuest: pinShareGuest(sources.share, shares.received, live),
            shareDirectory: pinShareDirectory(shares.directory, live),
          },
        },
      });
      let closing: Promise<void> | undefined;
      return {
        command, runtime, scheduling, policy, rebalance,
        close: () => closing ??= command.close().finally(cleanup),
      };
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  const owner = createProviderGroupHostOwner<ProviderGroupHostBundle>({
    identity,
    open,
    onInvalidated(listener) {
      const offs = [scope.onInvalidated(listener), sources.share.onReceivedChanged(listener)];
      return () => { for (const off of offs) off(); };
    },
    onOpenFailed: () => sources.warn('PROVIDER_GROUP_OWNER_OPEN_FAILED'),
    onCloseFailed: () => sources.warn('PROVIDER_GROUP_OWNER_CLOSE_FAILED'),
  });

  return {
    providerGroupCommand: (): ProviderGroupHostCommandOwner | null => owner.current()?.command ?? null,
    providerGroup: (): HostProviderGroupRuntime | null => owner.current()?.runtime ?? null,
    current: owner.current,
    sync: owner.sync,
    drained: owner.drained,
    live: owner.live,
    dispose: owner.dispose,
  };
}
