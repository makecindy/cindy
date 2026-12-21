import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostProviderGroupCommandSources, HostProviderGroupCutoverPorts } from '../../../assembly/provider-group-command.js';
import type { createHostGroupStorage, HostGroupWriterPolicy } from '../../../assembly/provider-group-storage.js';
import type { HostGroupScheduling, HostProviderGroupRuntime, HostProviderGroupRuntimeDeps } from '../../provider-group-runtime.js';
import type { ProviderGroupCommandPorts } from './commandCore.js';
import { createProviderGroupHostOwner, type ProviderGroupHostCommandOwner } from './hostOwnerCore.js';

type Unsubscribe = () => void;
type Lease = NonNullable<ReturnType<HostProviderGroupCommandSources['admission']>>;
type Link = NonNullable<ReturnType<HostProviderGroupRuntimeDeps['deviceLink']>>;
type Remote = ProviderGroupCommandPorts['remote'];
type ReceivedShares = NonNullable<HostProviderGroupRuntimeDeps['receivedShares']>;
type ShareDirectory = NonNullable<HostProviderGroupRuntimeDeps['shareDirectory']>;
type OwnedRemote = 'lifetime' | 'localDeviceId' | 'captureRemoteAccess' | 'invalidateCatalog';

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

export interface ProviderGroupShareSources {
  readonly receivedShares?: ReceivedShares;
  readonly shareDirectory?: ShareDirectory;
  readonly cutover: Omit<HostProviderGroupCutoverPorts, 'remote'> & { readonly remote: Omit<Remote, OwnedRemote> };
}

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
  share(lifetime: AbortSignal): ProviderGroupShareSources;
  createRuntime(deps: HostProviderGroupRuntimeDeps): HostProviderGroupRuntime;
  createCommand(sources: HostProviderGroupCommandSources): ProviderGroupHostCommandOwner;
  warn(code: 'PROVIDER_GROUP_OWNER_OPEN_FAILED' | 'PROVIDER_GROUP_OWNER_CLOSE_FAILED'): void;
}

export interface ProviderGroupHostBundle {
  readonly command: ProviderGroupHostCommandOwner;
  readonly runtime: HostProviderGroupRuntime;
  readonly scheduling: HostGroupScheduling | undefined;
  readonly policy: HostGroupWriterPolicy;
  close(): Promise<void>;
}

function retired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider group owner retired');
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

function pinScheduling(scheduling: HostGroupScheduling | undefined, lifetime: AbortSignal): HostGroupScheduling | undefined {
  if (!scheduling) return undefined;
  return {
    ...scheduling,
    onSubscriptionAccountsChanged(listener) {
      if (lifetime.aborted) return () => {};
      const off = scheduling.onSubscriptionAccountsChanged((...event) => { if (!lifetime.aborted) listener(...event); });
      lifetime.addEventListener('abort', off, { once: true });
      return () => { lifetime.removeEventListener('abort', off); off(); };
    },
  };
}

function pinReceivedShares(shares: ReceivedShares | undefined, lifetime: AbortSignal): ReceivedShares | undefined {
  if (!shares) return undefined;
  return {
    list(options) {
      if (lifetime.aborted) retired();
      return shares.list(options);
    },
    accessEpoch(shareId) {
      if (lifetime.aborted) retired();
      return shares.accessEpoch(shareId);
    },
    state: () => (lifetime.aborted ? 'unavailable' : shares.state()),
  };
}

function pinShareDirectory<D extends ShareDirectory | null | undefined>(directory: D, lifetime: AbortSignal): D {
  if (!directory) return directory;
  const check = () => { if (lifetime.aborted) retired(); };
  const pinned: ShareDirectory = {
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
  return pinned as D;
}

export function createProviderGroupHostRuntime(sources: ProviderGroupHostRuntimeSources) {
  const { scope, storage } = sources;

  function identity(): readonly unknown[] | null {
    if (scope.isBoundaryPending() || scope.isHeldForDesktop()) return null;
    const stamp = scope.readOwnerStamp();
    const db = getCurrentDbClientSnapshot();
    const lease = scope.admission();
    if (!stamp?.dataOwnerId || !db || db.userId !== stamp.dataOwnerId || !lease) return null;
    return [stamp.dataOwnerId, stamp.ownerGeneration, scope.ownerKey(), db, lease, scope.profileHoldGeneration(), scope.deviceLink()];
  }

  function open(lifetime: AbortSignal, key: readonly unknown[]): ProviderGroupHostBundle {
    const lease = scope.admission() ?? retired();
    const link = scope.deviceLink();
    const current = () => {
      const now = identity();
      return !lifetime.aborted && !!now && now.length === key.length && now.every((part, index) => Object.is(part, key[index]));
    };
    const policy: HostGroupWriterPolicy = {
      check() {
        if (!current()) retired();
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
      const share = sources.share(lifetime);
      const scheduling = pinScheduling(sources.runtime.scheduling, lifetime);
      const runtime = sources.createRuntime({
        ...sources.runtime,
        scheduling,
        ownerKey: () => scope.ownerKey(),
        isBoundaryPending: () => lifetime.aborted || scope.isBoundaryPending(),
        deviceLink: () => (!lifetime.aborted && link && scope.deviceLink() === link ? link : null),
        groups: storage.groups,
        listBindings: storage.bindings.listProviderGroupBindings,
        receivedShares: pinReceivedShares(share.receivedShares, lifetime),
        shareDirectory: pinShareDirectory(share.shareDirectory, lifetime),
      });
      if (link) cleanups.push(runtime.attachDeviceLink(link));
      const captureRemoteAccess = (deviceId: string) => {
        const access = runtime.captureRemoteAccess(deviceId);
        return () => !lifetime.aborted && access();
      };
      const reads = {
        get router() { return runtime.router; },
        get directory() { return runtime.directory; },
        remoteClient: () => runtime.remoteClient(),
        receivedShareState: () => (lifetime.aborted ? 'unavailable' as const : runtime.receivedShareState()),
        readsSharedComputers: runtime.readsSharedComputers,
        captureRemoteAccess,
      };
      const { remote } = share.cutover;
      const command = sources.createCommand({
        ...sources.command,
        profileDir: sources.profileDir,
        storage,
        runtime: reads,
        accounts: sources.accounts(),
        admission: () => (lifetime.aborted ? null : scope.admission()),
        assertWritable: () => policy.check(),
        isHeldForDesktop: () => lifetime.aborted || scope.isHeldForDesktop(),
        profileHoldGeneration: () => scope.profileHoldGeneration(),
        cutover: {
          ...share.cutover,
          remote: {
            ...remote,
            lifetime,
            localDeviceId: () => sources.command.reads.localDeviceId(),
            captureRemoteAccess,
            invalidateCatalog: deviceId => runtime.directory.invalidate(deviceId),
            shareDirectory: pinShareDirectory(remote.shareDirectory, lifetime),
          },
        },
      });
      let closing: Promise<void> | undefined;
      return {
        command, runtime, scheduling, policy,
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
    onInvalidated: listener => scope.onInvalidated(listener),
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
