import path from 'node:path';
import type { ProviderShareReceived } from '@cindy/device-link';
import type { ProviderShareRegionBudget } from '../../../../desktop/src/shared/providerShare.js';
import {
  applyCrossRegionListFailure,
  applyCrossRegionListSuccess,
  createCrossRegionMarkerStore,
  createCrossRegionViewAnchors,
  fullRegionConfirmedShareIds,
  hasUnconfirmedCrossRegionList,
  isAuthoritativeCrossRegionListDenial,
  loadedCrossRegions,
  membershipConfirmedCrossRegions,
  nodeCrossRegionMarkerFs,
  unavailableCrossRegionShareIds,
  type CrossRegion,
  type CrossRegionListState,
  type CrossRegionMarkerFs,
  type CrossRegionMarkerState,
  type CrossRegionMarkerStore,
  type CrossRegionMarkerStorePorts,
} from '../../../../desktop/src/main/device-link/providerShareCrossRegionCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

export type HostCrossRegionStatus = 'confirmed' | 'failed' | 'unconfirmed';
export type HostCrossRegionMarkerWriteSerializer = (file: string, work: () => Promise<void>) => Promise<void>;

function normalizeMarkerPath(file: string): string {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function createHostCrossRegionMarkerWriteSerializer(): HostCrossRegionMarkerWriteSerializer {
  const tails = new Map<string, Promise<void>>();
  return (file, work) => {
    const key = normalizeMarkerPath(file);
    const prev = tails.get(key) ?? Promise.resolve();
    const run = prev.then(work, work);
    const settled = run.then(() => undefined, () => undefined);
    tails.set(key, settled);
    void settled.finally(() => {
      if (tails.get(key) === settled) tails.delete(key);
    });
    return run;
  };
}

export function createSerializedCrossRegionMarkerStore(
  ports: CrossRegionMarkerStorePorts,
  serialize?: HostCrossRegionMarkerWriteSerializer,
): CrossRegionMarkerStore {
  if (!serialize) return createCrossRegionMarkerStore(ports);
  const reader = createCrossRegionMarkerStore(ports);
  return {
    read: account => reader.read(account),
    write(account, region, present, confirmedEmpty = false, isCurrent = () => true) {
      const file = ports.file();
      if (!file) return Promise.resolve();
      return serialize(file, () => createCrossRegionMarkerStore({ ...ports, file: () => file })
        .write(account, region, present, confirmedEmpty, isCurrent));
    },
  };
}

export interface HostCrossRegionPeerRead {
  shares: ProviderShareReceived[];
  credentialPresent: boolean;
}

export interface HostCrossRegionReadScope {
  readonly signal: AbortSignal;
  isCurrent(): boolean;
}

export interface HostCrossRegionPorts {
  account(): string | null;
  epoch(): string | null;
  onScopeChange?(listener: () => void): () => void;
  peerRegion(): CrossRegion;
  clock?: { wall(): number; mono(): number };
  readPeerList(region: CrossRegion, scope: HostCrossRegionReadScope): Promise<HostCrossRegionPeerRead>;
  markerFile(): string | null;
  markerFs?: CrossRegionMarkerFs;
  assertMarkerWritable?(): void;
  serializeMarkerWrite?: HostCrossRegionMarkerWriteSerializer;
  changed(): void;
  log?: { warn(message: string, detail?: Record<string, unknown>): void };
}

export interface HostCrossRegionLocalSide {
  region: CrossRegion;
  confirmed: boolean;
  shareIds: Iterable<string>;
}

interface HostRegionState extends CrossRegionListState {
  refreshing: Promise<void> | null;
  queued?: Promise<void>;
  refreshingRevision: number;
  requestRevision: number;
  confirmedRevision: number;
  outcome: 'success' | 'failure' | null;
}

interface HostRuntime {
  account: string;
  epoch: string;
  regions: Map<CrossRegion, HostRegionState>;
  abort: AbortController;
  unsubscribe: (() => void) | null;
}

export function createHostCrossRegionReceived(ports: HostCrossRegionPorts) {
  const clock = ports.clock ?? { wall: () => Date.now(), mono: () => performance.now() };
  const anchors = createCrossRegionViewAnchors(clock);
  const markers = createSerializedCrossRegionMarkerStore({
    file: ports.markerFile, fs: ports.markerFs ?? nodeCrossRegionMarkerFs, preserve: true, assertWritable: ports.assertMarkerWritable,
  }, ports.serializeMarkerWrite);
  let runtime: HostRuntime | null = null;

  const identical = (rt: HostRuntime) => ports.account() === rt.account && ports.epoch() === rt.epoch;
  const discard = () => {
    const rt = runtime;
    runtime = null;
    rt?.unsubscribe?.();
    rt?.abort.abort();
  };
  const live = (): HostRuntime | null => {
    if (!runtime) return null;
    if (identical(runtime)) return runtime;
    discard();
    return null;
  };
  const open = (): HostRuntime | null => {
    const existing = live();
    if (existing) return existing;
    const account = ports.account();
    const epoch = ports.epoch();
    if (!account || epoch === null) return null;
    const rt: HostRuntime = { account, epoch, regions: new Map(), abort: new AbortController(), unsubscribe: null };
    runtime = rt;
    rt.unsubscribe = ports.onScopeChange?.(() => { if (runtime === rt) discard(); }) ?? null;
    return rt;
  };
  const current = (rt: HostRuntime) => runtime === rt && identical(rt);
  const notify = () => {
    try { ports.changed(); } catch (error) { ports.log?.warn('cross-region change notification failed', { error: String(error) }); }
  };
  const states = (rt: HostRuntime | null) => rt ? rt.regions.values() : [];
  const authoritative = (state: HostRegionState | undefined): state is HostRegionState =>
    !!state && state.loaded && state.listConfirmed && state.confirmedRevision === state.requestRevision;
  const stateForShare = (rt: HostRuntime | null, shareId: string) =>
    [...states(rt)].find(state => state.shares.some(share => share.shareId === shareId)) ?? null;

  function refresh(region: CrossRegion): Promise<void> {
    const rt = open();
    if (!rt) return Promise.resolve();
    let state = rt.regions.get(region);
    if (!state) {
      state = { region, shares: [], loaded: false, listConfirmed: false, viewAnchor: null, refreshing: null,
        refreshingRevision: 0, requestRevision: 0, confirmedRevision: -1, outcome: null };
      rt.regions.set(region, state);
    }
    const target = state;
    if (target.refreshing) {
      if (target.refreshingRevision === target.requestRevision) return target.refreshing;
      target.queued ??= target.refreshing.then(() => {
        target.queued = undefined;
        return current(rt) ? refresh(region) : undefined;
      });
      return target.queued;
    }
    const revision = target.requestRevision;
    target.refreshingRevision = revision;
    const isCurrent = () => current(rt) && target.requestRevision === revision;
    const run = (async () => {
      const requestedWall = clock.wall();
      const requestedMono = clock.mono();
      try {
        const result = await ports.readPeerList(region, { signal: rt.abort.signal, isCurrent });
        if (!isCurrent()) return;
        if (result.shares.some(share => share.owner.region !== region)) {
          throwIpcError('INTERNAL', 'Cross-region share list contained mismatched owner region');
        }
        applyCrossRegionListSuccess(target, result.shares);
        target.confirmedRevision = revision;
        target.outcome = 'success';
        await markers.write(rt.account, region, result.shares.length > 0 && result.credentialPresent, result.shares.length === 0, isCurrent)
          .catch(error => ports.log?.warn('cross-region marker write failed', { error: String(error) }));
        if (!isCurrent()) return;
        target.viewAnchor = anchors.make(region, requestedWall, requestedMono);
        notify();
      } catch (error) {
        if (!isCurrent()) return;
        const denial = isAuthoritativeCrossRegionListDenial(error);
        const { wasConfirmed } = applyCrossRegionListFailure(target, denial);
        target.outcome = 'failure';
        if (denial || wasConfirmed) notify();
      } finally {
        target.refreshing = null;
      }
    })();
    target.refreshing = run;
    return run;
  }

  return {
    refresh,
    recovery(region: CrossRegion) {
      const rt = open();
      if (!rt) return null;
      const state = rt.regions.get(region);
      return {
        signal: rt.abort.signal, revision: state?.requestRevision ?? 0,
        pending: state?.queued ?? (state && state.refreshingRevision === state.requestRevision ? state.refreshing : null),
        confirmed: authoritative(state),
      };
    },
    refreshRegions: (regions: readonly CrossRegion[]) => Promise.all(regions.map(refresh)).then(() => undefined),
    invalidate(region: CrossRegion) {
      const state = live()?.regions.get(region);
      if (!state) return;
      state.requestRevision++;
      if (state.shares.length === 0) state.loaded = false;
    },
    markPresent(region: CrossRegion): Promise<void> {
      const rt = open();
      return rt ? markers.write(rt.account, region, true, false, () => current(rt)) : Promise.resolve();
    },
    stop: discard,
    status(region: CrossRegion): HostCrossRegionStatus {
      const state = live()?.regions.get(region);
      return !state ? 'unconfirmed' : state.loaded && state.listConfirmed ? 'confirmed' : state.outcome === 'failure' ? 'failed' : 'unconfirmed';
    },
    received: (): ProviderShareReceived[] => [...states(live())].flatMap(state => state.shares),
    isShareListUnavailable: (shareId: string) => stateForShare(live(), shareId)?.listConfirmed === false,
    hasUnconfirmedReceivedList() {
      const rt = live();
      return !rt || !rt.regions.has(ports.peerRegion()) || hasUnconfirmedCrossRegionList(rt.regions.values());
    },
    confirmedRegions: (): CrossRegion[] => loadedCrossRegions(states(live())),
    membershipConfirmedRegions: (): CrossRegion[] => membershipConfirmedCrossRegions(states(live())),
    unavailableShareIds: () => unavailableCrossRegionShareIds(states(live())),
    isReceivedComplete: () => live()?.regions.get(ports.peerRegion())?.loaded === true,
    isReceivedReady: () => live()?.regions.get(ports.peerRegion())?.loaded === true,
    confirmedRegionBudgets() {
      const budgets: Partial<Record<CrossRegion, ProviderShareRegionBudget>> = {};
      for (const state of states(live())) if (state.loaded && state.viewAnchor) budgets[state.region] = anchors.budget(state.viewAnchor);
      return budgets;
    },
    absenceConfirmed(region: CrossRegion, shareId: string) {
      const state = live()?.regions.get(region);
      return authoritative(state) && !state.shares.some(share => share.shareId === shareId);
    },
    confirmedShareIds(local: HostCrossRegionLocalSide): ReadonlySet<string> | null {
      const rt = live();
      if (!rt) return null;
      const confirmed = [...(local.confirmed ? [local.region] : []),
        ...[...rt.regions.values()].filter(state => state.region !== local.region && authoritative(state)).map(state => state.region)];
      const ids = (region: CrossRegion) => region === local.region ? local.shareIds
        : (rt.regions.get(region)?.shares ?? []).map(share => share.shareId);
      return fullRegionConfirmedShareIds(confirmed, { cn: ids('cn'), global: ids('global') });
    },
    markerState(): CrossRegionMarkerState | null {
      const account = ports.account();
      return account ? markers.read(account) : null;
    },
  };
}

export type HostCrossRegionReceived = ReturnType<typeof createHostCrossRegionReceived>;
