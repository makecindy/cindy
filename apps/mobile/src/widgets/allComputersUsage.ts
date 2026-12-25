import type {
  MobileUsageWidgetProviderBalance as ProviderBalance,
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
  disambiguateDevice: boolean;
}

export interface AllComputersUsageView {
  snapshotCount: number;
  planSections: ComputerPlanSection[];
  tokenCard: { deviceId: string; deviceName: string; snapshot: Snapshot } | null;
  balances: AggregatedBalanceItem[];
  providerBalances: (ProviderBalance & { deviceId: string; deviceName: string })[];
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
  const generatedDiff = b.snapshot.generatedAtMs - a.snapshot.generatedAtMs;
  if (generatedDiff !== 0) return generatedDiff;
  const receivedDiff = b.receivedAtMs - a.receivedAtMs;
  if (receivedDiff !== 0) return receivedDiff;
  return (b.snapshot.updatedAtMs ?? 0) - (a.snapshot.updatedAtMs ?? 0);
}

export function buildAllComputersUsageView(store: UsageWidgetStore | null): AllComputersUsageView {
  if (!store) {
    return {
      snapshotCount: 0,
      planSections: [],
      tokenCard: null,
      balances: [],
      providerBalances: [],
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
    providerBalances: snapshotEntries.flatMap(({ deviceId, deviceName, snapshot }) =>
      (snapshot.providerBalances ?? []).map(row => ({ ...row, deviceId, deviceName }))),
    balances: combinedBalances.map(entry => entry.item),
    outdatedDevices,
    waitingDevices,
    latestUpdatedAtMs,
  };
}
