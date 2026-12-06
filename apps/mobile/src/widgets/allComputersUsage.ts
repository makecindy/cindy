import type {
  MobileUsageWidgetSnapshot as Snapshot,
  MobileUsageWidgetSource as Source,
} from '@cindy/maker-shared/device-link-contract';
import type { UsageWidgetStore } from './usageWidgetSync';

export interface ComputerPlanSection {
  deviceId: string;
  deviceName: string;
  snapshot: Snapshot;
  sources: Source[];
}

export interface AggregatedBalanceItem {
  key: string;
  source: Source;
  deviceName?: string;
  /** True when multiple computers report the same non-account-wide balance id. */
  disambiguateDevice: boolean;
}

export interface AllComputersUsageView {
  snapshotCount: number;
  planSections: ComputerPlanSection[];
  tokenCard: { deviceId: string; deviceName: string; snapshot: Snapshot } | null;
  balances: AggregatedBalanceItem[];
  outdatedDevices: { id: string; name: string }[];
  waitingDevices: { id: string; name: string }[];
  latestUpdatedAtMs: number | null;
}

interface SnapshotEntry {
  deviceId: string;
  deviceName: string;
  receivedAtMs: number;
  snapshot: Snapshot;
}

function snapshotFreshness(snapshot: Snapshot): number {
  return snapshot.updatedAtMs ?? snapshot.generatedAtMs;
}

function parseRemoteSourceId(sourceId: string): { peerId: string; localId: string } | null {
  if (!sourceId.startsWith('remote:')) return null;
  const rest = sourceId.slice('remote:'.length);
  const separator = rest.indexOf(':');
  if (separator <= 0 || separator === rest.length - 1) return null;
  return { peerId: rest.slice(0, separator), localId: rest.slice(separator + 1) };
}

function isAccountWideBalance(source: Source): boolean {
  return source.id === 'cindy' || source.logo === 'cindy';
}

function isFresherSourceCandidate(
  candidate: { stale: boolean; freshness: number; receivedAtMs: number },
  existing: { stale: boolean; freshness: number; receivedAtMs: number } | undefined,
): boolean {
  if (!existing) return true;
  if (candidate.stale !== existing.stale) return !candidate.stale;
  if (candidate.freshness !== existing.freshness) return candidate.freshness > existing.freshness;
  return candidate.receivedAtMs > existing.receivedAtMs;
}

function compareTokenCardCandidate(a: SnapshotEntry, b: SnapshotEntry): number {
  const scopeDiff = Number(b.snapshot.usage.scope === 'all') - Number(a.snapshot.usage.scope === 'all');
  if (scopeDiff !== 0) return scopeDiff;
  const dailyDiff = Number(b.snapshot.usage.daily.length > 0) - Number(a.snapshot.usage.daily.length > 0);
  if (dailyDiff !== 0) return dailyDiff;
  // Rank strictly by timezone-independent UTC timestamps (`generatedAtMs` reflects when the
  // desktop generated the usage snapshot, unlike local `usage.days` labels or quota `updatedAtMs`).
  const generatedDiff = b.snapshot.generatedAtMs - a.snapshot.generatedAtMs;
  if (generatedDiff !== 0) return generatedDiff;
  const receivedDiff = b.receivedAtMs - a.receivedAtMs;
  if (receivedDiff !== 0) return receivedDiff;
  return (b.snapshot.updatedAtMs ?? 0) - (a.snapshot.updatedAtMs ?? 0);
}

/**
 * Pure projection of a v2 `UsageWidgetStore` into the "All computers" foreground view:
 * - Preserves each computer's own local subscription plans in its own section so identical
 *   provider IDs with distinct OAuth accounts on different machines are never merged.
 * - Drops a `remote:<peerId>:<localId>` mirror card only when `<peerId>`'s own snapshot already
 *   contains `<localId>`, keeping mirrors for offline peers or newly added plans missing from a
 *   stale peer cache (deduplicated across multiple mirrors by freshest reading).
 * - Deduplicates cloud-shared (`share:*`) plans and account-wide Cindy balance by freshest reading.
 * - Selects a single Token usage card preferring `usage.scope === 'all'` and the newest timestamp.
 */
export function buildAllComputersUsageView(store: UsageWidgetStore | null): AllComputersUsageView {
  if (!store) {
    return {
      snapshotCount: 0,
      planSections: [],
      tokenCard: null,
      balances: [],
      outdatedDevices: [],
      waitingDevices: [],
      latestUpdatedAtMs: null,
    };
  }

  const orderedComputers: { id: string; name: string }[] = [...store.computers];
  const seenIds = new Set(orderedComputers.map(computer => computer.id));
  for (const [id, state] of Object.entries(store.states)) {
    if (!seenIds.has(id) && state.kind === 'snapshot') {
      seenIds.add(id);
      orderedComputers.push({ id, name: state.deviceName });
    }
  }

  const snapshotEntries: SnapshotEntry[] = [];
  const outdatedDevices: { id: string; name: string }[] = [];
  const waitingDevices: { id: string; name: string }[] = [];

  for (const computer of orderedComputers) {
    const state = store.states[computer.id];
    if (state?.kind === 'snapshot') {
      snapshotEntries.push({
        deviceId: computer.id,
        deviceName: computer.name || state.deviceName,
        receivedAtMs: state.receivedAtMs,
        snapshot: state.snapshot,
      });
    } else if (state?.kind === 'update-desktop') {
      outdatedDevices.push(computer);
    } else {
      waitingDevices.push(computer);
    }
  }

  // Exact local subscription IDs present on each computer's own snapshot, so `remote:<peer>:<id>`
  // is dropped only when `<peer>` actually carries `<id>` itself.
  const localSubscriptionIdsByDevice = new Map<string, Set<string>>();
  for (const entry of snapshotEntries) {
    const ids = new Set<string>();
    for (const source of entry.snapshot.sources) {
      if (source.kind === 'subscription' && !source.id.startsWith('remote:')) {
        ids.add(source.id);
      }
    }
    localSubscriptionIdsByDevice.set(entry.deviceId, ids);
  }

  // Cloud-shared (`share:<id>`) and uncovered remote mirror (`remote:<peer>:<id>`) subscriptions
  // represent the same upstream source when multiple computers report the identical id; prefer a
  // live (`!stale`) reading over a retained stale copy before comparing snapshot freshness.
  const dedupedOwner = new Map<string, { deviceId: string; stale: boolean; freshness: number; receivedAtMs: number }>();
  for (const entry of snapshotEntries) {
    const freshness = snapshotFreshness(entry.snapshot);
    for (const source of entry.snapshot.sources) {
      if (source.kind !== 'subscription') continue;
      const remote = parseRemoteSourceId(source.id);
      const isUncoveredRemote = remote != null
        && !(remote.peerId !== entry.deviceId && localSubscriptionIdsByDevice.get(remote.peerId)?.has(remote.localId));
      if (!source.id.startsWith('share:') && !isUncoveredRemote) continue;
      const candidate = { stale: Boolean(source.stale), freshness, receivedAtMs: entry.receivedAtMs };
      if (isFresherSourceCandidate(candidate, dedupedOwner.get(source.id))) {
        dedupedOwner.set(source.id, { deviceId: entry.deviceId, ...candidate });
      }
    }
  }

  const planSections: ComputerPlanSection[] = [];
  for (const entry of snapshotEntries) {
    const sources = entry.snapshot.sources.filter((source) => {
      if (source.kind !== 'subscription') return false;
      const remote = parseRemoteSourceId(source.id);
      if (remote) {
        if (remote.peerId !== entry.deviceId && localSubscriptionIdsByDevice.get(remote.peerId)?.has(remote.localId)) {
          return false;
        }
        return dedupedOwner.get(source.id)?.deviceId === entry.deviceId;
      }
      if (source.id.startsWith('share:') && dedupedOwner.get(source.id)?.deviceId !== entry.deviceId) {
        return false;
      }
      return true;
    });
    if (sources.length > 0) {
      planSections.push({
        deviceId: entry.deviceId,
        deviceName: entry.deviceName,
        snapshot: entry.snapshot,
        sources,
      });
    }
  }

  const tokenCard = snapshotEntries.length > 0
    ? [...snapshotEntries].sort(compareTokenCardCandidate)[0]!
    : null;

  // Account-wide Cindy balances deduplicate preferring live (`!stale`) and freshest snapshot;
  // other balance sources stay per computer and carry the device name when ids collide.
  const accountBalances = new Map<string, { source: Source; stale: boolean; freshness: number; receivedAtMs: number; order: number }>();
  const deviceBalances: { deviceId: string; deviceName: string; source: Source; order: number }[] = [];
  const deviceBalanceCount = new Map<string, number>();
  let order = 0;

  for (const entry of snapshotEntries) {
    const freshness = snapshotFreshness(entry.snapshot);
    for (const source of entry.snapshot.sources) {
      if (source.kind !== 'balance' || (source.value == null && source.label == null)) continue;
      const itemOrder = order++;
      if (isAccountWideBalance(source)) {
        const existing = accountBalances.get(source.id);
        const candidate = { stale: Boolean(source.stale), freshness, receivedAtMs: entry.receivedAtMs };
        if (isFresherSourceCandidate(candidate, existing)) {
          accountBalances.set(source.id, {
            source,
            ...candidate,
            order: existing?.order ?? itemOrder,
          });
        }
      } else {
        deviceBalances.push({ deviceId: entry.deviceId, deviceName: entry.deviceName, source, order: itemOrder });
        deviceBalanceCount.set(source.id, (deviceBalanceCount.get(source.id) ?? 0) + 1);
      }
    }
  }

  const combinedBalances: { order: number; item: AggregatedBalanceItem }[] = [
    ...[...accountBalances.values()].map(entry => ({
      order: entry.order,
      item: {
        key: entry.source.id,
        source: entry.source,
        disambiguateDevice: false,
      },
    })),
    ...deviceBalances.map(entry => ({
      order: entry.order,
      item: {
        key: `${entry.deviceId}:${entry.source.id}`,
        source: entry.source,
        deviceName: entry.deviceName,
        disambiguateDevice: (deviceBalanceCount.get(entry.source.id) ?? 0) > 1,
      },
    })),
  ];
  combinedBalances.sort((a, b) => a.order - b.order);

  let latestUpdatedAtMs: number | null = null;
  for (const entry of snapshotEntries) {
    if (entry.snapshot.updatedAtMs != null) {
      latestUpdatedAtMs = latestUpdatedAtMs == null
        ? entry.snapshot.updatedAtMs
        : Math.max(latestUpdatedAtMs, entry.snapshot.updatedAtMs);
    }
  }

  return {
    snapshotCount: snapshotEntries.length,
    planSections,
    tokenCard: tokenCard ? {
      deviceId: tokenCard.deviceId,
      deviceName: tokenCard.deviceName,
      snapshot: tokenCard.snapshot,
    } : null,
    balances: combinedBalances.map(entry => entry.item),
    outdatedDevices,
    waitingDevices,
    latestUpdatedAtMs,
  };
}
