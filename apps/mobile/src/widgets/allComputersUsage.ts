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

function remotePeerDeviceId(sourceId: string): string | null {
  if (!sourceId.startsWith('remote:')) return null;
  const rest = sourceId.slice('remote:'.length);
  const separator = rest.indexOf(':');
  return separator > 0 ? rest.slice(0, separator) : null;
}

function isAccountWideBalance(source: Source): boolean {
  return source.id === 'cindy' || source.logo === 'cindy';
}

function compareTokenCardCandidate(a: SnapshotEntry, b: SnapshotEntry): number {
  const scopeDiff = Number(b.snapshot.usage.scope === 'all') - Number(a.snapshot.usage.scope === 'all');
  if (scopeDiff !== 0) return scopeDiff;
  const dailyDiff = Number(b.snapshot.usage.daily.length > 0) - Number(a.snapshot.usage.daily.length > 0);
  if (dailyDiff !== 0) return dailyDiff;
  const freshDiff = snapshotFreshness(b.snapshot) - snapshotFreshness(a.snapshot);
  if (freshDiff !== 0) return freshDiff;
  return b.receivedAtMs - a.receivedAtMs;
}

/**
 * Pure projection of a v2 `UsageWidgetStore` into the "All computers" foreground view:
 * - Preserves each computer's own local subscription plans in its own section so identical
 *   provider IDs with distinct OAuth accounts on different machines are never merged.
 * - Drops `remote:<peerId>:*` mirror cards when `<peerId>` already has its own snapshot section,
 *   while keeping retained remote readings for offline peers without their own snapshot.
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

  const snapshotDeviceIds = new Set(snapshotEntries.map(entry => entry.deviceId));

  // Cloud-shared subscriptions (`share:<id>`) are identical across computers on the same account;
  // assign each share ID to the freshest snapshot that reported it so it renders once.
  const shareOwner = new Map<string, { deviceId: string; freshness: number; receivedAtMs: number }>();
  for (const entry of snapshotEntries) {
    const freshness = snapshotFreshness(entry.snapshot);
    for (const source of entry.snapshot.sources) {
      if (source.kind !== 'subscription' || !source.id.startsWith('share:')) continue;
      const existing = shareOwner.get(source.id);
      if (
        !existing
        || freshness > existing.freshness
        || (freshness === existing.freshness && entry.receivedAtMs > existing.receivedAtMs)
      ) {
        shareOwner.set(source.id, { deviceId: entry.deviceId, freshness, receivedAtMs: entry.receivedAtMs });
      }
    }
  }

  const planSections: ComputerPlanSection[] = [];
  for (const entry of snapshotEntries) {
    const sources = entry.snapshot.sources.filter((source) => {
      if (source.kind !== 'subscription') return false;
      const remotePeer = remotePeerDeviceId(source.id);
      if (remotePeer && remotePeer !== entry.deviceId && snapshotDeviceIds.has(remotePeer)) {
        return false;
      }
      if (source.id.startsWith('share:') && shareOwner.get(source.id)?.deviceId !== entry.deviceId) {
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

  // Account-wide Cindy balances deduplicate to the freshest snapshot; other balance sources stay
  // per computer and carry the device name when the same source id appears on multiple computers.
  const accountBalances = new Map<string, { source: Source; freshness: number; receivedAtMs: number; order: number }>();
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
        if (
          !existing
          || freshness > existing.freshness
          || (freshness === existing.freshness && entry.receivedAtMs > existing.receivedAtMs)
        ) {
          accountBalances.set(source.id, {
            source,
            freshness,
            receivedAtMs: entry.receivedAtMs,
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
