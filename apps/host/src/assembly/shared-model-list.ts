import type { ProviderShareReceived } from '@cindy/device-link';
import type { LocationsSnapshot } from '../../../desktop/src/main/maker-ipc/controlledModelCatalog.js';
import { sharedModelLocation } from '../../../desktop/src/shared/controlledModelCatalog.js';
import type { ProviderGroupReceivedShareAccess } from '../agent/wave4/providerGroup/hostRuntimeCore.js';

const FIRST_LOAD_WAIT_MS = 5_000;
const RECHECK_INTERVAL_MS = 30_000;
const NOT_LOADED = 'not-loaded';
const BLOCKED = 'blocked-by-policy';

export interface HostSharedModelListSources {
  runtimeKey(): string | null;
  receivedShares(): Pick<ProviderGroupReceivedShareAccess, 'list' | 'state' | 'requests'> | null;
  onReceivedChanged(listener: () => void): () => void;
  canRunHere(share: ProviderShareReceived): boolean;
  blockedByPolicy(): boolean;
  warn(code: string): void;
}

interface Load {
  readonly key: string;
  settled: boolean;
  checkedAt: number;
  check: Promise<void>;
}

async function waitAtMost(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work, new Promise<void>(resolve => { timer = setTimeout(resolve, ms); })]);
  clearTimeout(timer);
}

function visibleList({ status, locations }: LocationsSnapshot): string {
  return status === 'degraded' && locations.length === 0 ? NOT_LOADED : JSON.stringify(locations);
}

export function createHostSharedModelList(sources: HostSharedModelListSources) {
  const listeners = new Set<() => void>();
  let load: Load | null = null;
  let lastShown: string | null = null;
  let unreadable = false;
  let comparison: NodeJS.Immediate | undefined;

  function snapshot(): LocationsSnapshot {
    const blocked = sources.blockedByPolicy();
    const shares = blocked ? null : sources.receivedShares();
    const locations = (shares?.list() ?? []).flatMap(share => {
      const location = sharedModelLocation(share);
      return location && sources.canRunHere(share) ? [location] : [];
    });
    unreadable = false;
    return { status: blocked || shares?.state() === 'confirmed' ? 'complete' : 'degraded', locations };
  }

  function reportUnreadable(): void {
    if (!unreadable) sources.warn('SHARED_MODEL_LIST_FAILED');
    unreadable = true;
  }

  function show(list: string): void {
    const changed = lastShown !== null && lastShown !== list;
    lastShown = list;
    if (!changed) return;
    for (const listener of [...listeners]) {
      try { listener(); } catch { sources.warn('SHARED_MODEL_LISTENER_FAILED'); }
    }
  }

  function showCurrent(): void {
    try {
      if (lastShown !== null && currentLoad()?.settled) show(visibleList(snapshot()));
    } catch { reportUnreadable(); }
  }

  async function check(entry: Load): Promise<void> {
    try {
      await sources.receivedShares()?.requests().refresh('resolve');
    } catch { sources.warn('SHARED_MODEL_REFRESH_FAILED'); }
    entry.settled = true;
    if (load === entry) showCurrent();
  }

  function startCheck(entry: Load): void {
    entry.checkedAt = Date.now();
    entry.check = check(entry);
  }

  function currentLoad(): Load | null {
    const blocked = sources.blockedByPolicy();
    const key = blocked ? BLOCKED : sources.runtimeKey();
    if (key === null) return load = null;
    if (load?.key === key) return load;
    const entry: Load = {
      key, settled: blocked || sources.receivedShares()?.state() === 'confirmed',
      checkedAt: blocked ? Infinity : 0, check: Promise.resolve(),
    };
    load = entry;
    if (!entry.settled) startCheck(entry);
    return entry;
  }

  async function locations(): Promise<LocationsSnapshot> {
    try {
      const entry = currentLoad();
      if (entry && Date.now() - entry.checkedAt >= RECHECK_INTERVAL_MS) startCheck(entry);
      if (entry && !entry.settled) await waitAtMost(entry.check, FIRST_LOAD_WAIT_MS);
      const answer = snapshot();
      if (load?.settled) show(visibleList(answer));
      else lastShown = visibleList(answer);
      return answer;
    } catch {
      reportUnreadable();
      lastShown = NOT_LOADED;
      return { status: 'degraded', locations: [] };
    }
  }

  const offReceived = sources.onReceivedChanged(() => {
    comparison ??= setImmediate(() => {
      comparison = undefined;
      showCurrent();
    });
  });

  return {
    locations,
    onChanged(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    close(): void {
      offReceived();
      clearImmediate(comparison);
      listeners.clear();
      load = null;
      lastShown = null;
    },
  };
}
