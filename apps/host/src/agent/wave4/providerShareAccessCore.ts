import type { ProviderShareOwned } from '@cindy/device-link';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostShareDirectory, ShareGuestAccess, ShareReadGuard } from '../provider-share-directory.js';
import type { HostProviderShareGuest, HostReceivedShareState } from '../provider-share-received.js';

type Unsubscribe = () => void;

export interface ScopedShareRuntime {
  current(): boolean;
  receivedShares: Pick<HostProviderShareGuest, 'list' | 'accessEpoch' | 'onChanged' | 'requests' | 'snapshot' | 'reads' | 'removed'>
    & Partial<Pick<HostProviderShareGuest, 'notifyCatalogChanged' | 'onCatalogChanged' | 'confirmedIds'>>
    & { state(): HostReceivedShareState };
  shareDirectory: HostShareDirectoryAccess;
  owned: { complete?(): readonly ProviderShareOwned[] | null; loaded(): readonly ProviderShareOwned[] | null; onChanged(listener: () => void): Unsubscribe };
}

export interface HostShareAccessSources {
  live(): ScopedShareRuntime | null;
  onRuntimeChanged(listener: () => void): Unsubscribe;
}

export interface HostReceivedShareAccess {
  list: ScopedShareRuntime['receivedShares']['list'];
  accessEpoch(shareId: string): number;
  state(): HostReceivedShareState;
  removed(shareId: string): boolean;
  requests(): HostProviderShareGuest['requests'];
  snapshot: HostProviderShareGuest['snapshot'];
  reads(): HostProviderShareGuest['reads'];
  notifyCatalogChanged?(agentDeviceId: string): void;
  onCatalogChanged?(listener: (agentDeviceId: string) => void): Unsubscribe;
}

export type HostShareDirectoryAccess = Pick<HostShareDirectory, 'readCatalog' | 'readModelSource' | 'captureShareGuestAccess'>;

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
}

export function createHostShareAccess(sources: HostShareAccessSources) {
  function scoped(): ScopedShareRuntime | null {
    const runtime = sources.live();
    return runtime?.current() ? runtime : null;
  }
  function pinned(runtime: ScopedShareRuntime) {
    return () => {
      if (sources.live() !== runtime || !runtime.current()) expired();
    };
  }

  function receivedShares(): HostReceivedShareAccess | null {
    const runtime = scoped();
    if (!runtime) return null;
    const check = pinned(runtime);
    const shares = runtime.receivedShares;
    return {
      list: ((options?: { retainUnavailable: true }) => { check(); return shares.list(options); }) as HostReceivedShareAccess['list'],
      accessEpoch(shareId) { check(); return shares.accessEpoch(shareId); },
      state() { return sources.live() === runtime && runtime.current() ? shares.state() : 'unavailable'; },
      removed(shareId) { return sources.live() === runtime && runtime.current() && shares.removed(shareId); },
      requests() { check(); return shares.requests; },
      snapshot(recovery) { check(); return shares.snapshot(recovery); },
      reads() {
        check();
        return {
          changeSequence() { check(); return shares.reads.changeSequence(); },
          resolveWhenReady(agentDeviceId, options) { check(); return shares.reads.resolveWhenReady(agentDeviceId, options); },
        };
      },
      ...(shares.notifyCatalogChanged ? {
        notifyCatalogChanged(agentDeviceId: string) {
          check();
          shares.notifyCatalogChanged!(agentDeviceId);
        },
      } : {}),
      ...(shares.onCatalogChanged ? {
        onCatalogChanged(listener: (agentDeviceId: string) => void) {
          check();
          return shares.onCatalogChanged!(deviceId => {
            if (sources.live() === runtime && runtime.current()) listener(deviceId);
          });
        },
      } : {}),
    };
  }

  function shareDirectory(): HostShareDirectoryAccess | null {
    const runtime = scoped();
    if (!runtime) return null;
    const check = pinned(runtime);
    const directory = runtime.shareDirectory;
    const capture = (shareId: string): ShareGuestAccess => {
      check();
      const access = directory.captureShareGuestAccess(shareId);
      return { ...access, assertCurrent() { check(); access.assertCurrent(); } };
    };
    const pinGuard = (guard: ShareReadGuard): ShareReadGuard =>
      ({ ...guard, assertCurrent() { check(); guard.assertCurrent(); } });
    return {
      captureShareGuestAccess: capture,
      readCatalog(shareId, args, guard) {
        check();
        return directory.readCatalog(shareId, args, pinGuard(guard));
      },
      readModelSource(shareId, channel, args, guard) {
        check();
        return directory.readModelSource(shareId, channel, args, pinGuard(guard));
      },
    };
  }

  function ownedShares(): readonly ProviderShareOwned[] | null {
    return scoped()?.owned.loaded() ?? null;
  }

  function subscribe(pick: (runtime: ScopedShareRuntime) => (listener: () => void) => Unsubscribe, listener: () => void): Unsubscribe {
    let detach: Unsubscribe | undefined;
    let attached: ScopedShareRuntime | null = null;
    const attach = () => {
      const runtime = sources.live();
      if (runtime === attached) return;
      detach?.();
      detach = undefined;
      attached = runtime;
      if (runtime) detach = pick(runtime)(() => { if (sources.live() === runtime && runtime.current()) listener(); });
      listener();
    };
    const release = sources.onRuntimeChanged(attach);
    attached = sources.live();
    if (attached) {
      const runtime = attached;
      detach = pick(runtime)(() => { if (sources.live() === runtime && runtime.current()) listener(); });
    }
    return () => { release(); detach?.(); detach = undefined; attached = null; };
  }

  return {
    receivedShares,
    shareDirectory,
    ownedShares,
    onReceivedChanged: (listener: () => void) => subscribe(runtime => runtime.receivedShares.onChanged, listener),
    onOwnedChanged: (listener: () => void) => subscribe(runtime => runtime.owned.onChanged, listener),
  };
}

export type HostShareAccess = ReturnType<typeof createHostShareAccess>;
