import {
  createProjectOrderFetchFence,
  deviceProjectKeyPrefix,
  foldProjectOrderKey,
  isHostProjectOrderChannelMissing,
  parseSyncedProjectOrderOwnerStamp,
  remapControllerProjectKeyToHost,
  remapHostProjectKeyToController,
  shouldAcceptHostProjectOrderPush,
  type SyncedProjectOrderOwnerStamp,
} from './projectOrderSync.js';

export type SyncedPinnedOrderOwnerStamp = SyncedProjectOrderOwnerStamp;

export interface SyncedPinnedOrderSnapshot {
  authoritative: boolean;
  available: boolean;
  pinnedOrder: string[];
  ownerStamp?: SyncedPinnedOrderOwnerStamp;
}

export type SyncedPinnedOrderMutation =
  | { readonly kind: 'promote'; readonly entryId: string }
  | { readonly kind: 'remove'; readonly entryId: string }
  | {
      readonly kind: 'reorder';
      readonly baseOrder: readonly string[];
      readonly order: readonly string[];
    };

export const UNAVAILABLE_PINNED_ORDER_SNAPSHOT: SyncedPinnedOrderSnapshot = {
  authoritative: false,
  available: false,
  pinnedOrder: [],
};

export const SIDEBAR_GET_PINNED_ORDER_CHANNEL = 'sidebar-settings:get-pinned-order';
export const SIDEBAR_APPLY_PINNED_ORDER_CHANNEL = 'sidebar-settings:apply-pinned-order';
export const SIDEBAR_PINNED_ORDER_CHANGED_CHANNEL = 'sidebar-settings:pinned-order-changed';

const PINNED_PROJECT_PREFIX = 'project:';
const LOCAL_PROJECT_PREFIX = 'local:';
const MAX_PINNED_ENTRIES = 10_000;
const MAX_PINNED_ENTRY_LENGTH = 4_096;

export function pinnedEntryFromProjectKey(projectKey: string): string {
  return `${PINNED_PROJECT_PREFIX}${projectKey}`;
}

export function pinnedProjectKeyFromEntry(entryId: string): string | null {
  if (!entryId.startsWith(PINNED_PROJECT_PREFIX)) return null;
  const projectKey = entryId.slice(PINNED_PROJECT_PREFIX.length);
  return projectKey.length > 0 ? projectKey : null;
}

export function isHostOwnedPinnedEntry(entryId: string): boolean {
  const trimmed = entryId.trim();
  if (!trimmed || trimmed.length > MAX_PINNED_ENTRY_LENGTH) return false;
  if (!trimmed.startsWith(PINNED_PROJECT_PREFIX)) return true;
  const projectKey = trimmed.slice(PINNED_PROJECT_PREFIX.length);
  return projectKey.startsWith(LOCAL_PROJECT_PREFIX) && projectKey.length > LOCAL_PROJECT_PREFIX.length;
}

export function foldPinnedOrderEntry(entryId: string): string {
  const trimmed = entryId.trim();
  if (!trimmed.startsWith(PINNED_PROJECT_PREFIX)) return trimmed;
  return `${PINNED_PROJECT_PREFIX}${foldProjectOrderKey(trimmed.slice(PINNED_PROJECT_PREFIX.length))}`;
}

export function hostOwnedPinnedOrderOnly(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const next: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!isHostOwnedPinnedEntry(trimmed)) continue;
    const folded = foldPinnedOrderEntry(trimmed);
    if (seen.has(folded)) continue;
    seen.add(folded);
    next.push(trimmed);
    if (next.length >= MAX_PINNED_ENTRIES) break;
  }
  return next;
}

export function parseSyncedPinnedOrderOwnerStamp(
  value: unknown,
): SyncedPinnedOrderOwnerStamp | undefined {
  return parseSyncedProjectOrderOwnerStamp(value);
}

export function parseSyncedPinnedOrderSnapshot(value: unknown): SyncedPinnedOrderSnapshot {
  if (Array.isArray(value)) {
    return {
      authoritative: true,
      available: true,
      pinnedOrder: hostOwnedPinnedOrderOnly(value),
    };
  }
  const record = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const ownerStamp = parseSyncedPinnedOrderOwnerStamp(record.ownerStamp)
    ?? parseSyncedPinnedOrderOwnerStamp(record);
  return {
    authoritative: record.authoritative === true,
    available: record.available !== false,
    pinnedOrder: hostOwnedPinnedOrderOnly(record.pinnedOrder),
    ...(ownerStamp ? { ownerStamp } : {}),
  };
}

export function isHostPinnedOrderReachable(
  snapshot: SyncedPinnedOrderSnapshot | undefined,
): boolean {
  return snapshot === undefined || snapshot.available;
}

export function isHostPinnedOrderChannelMissing(error: unknown): boolean {
  return isHostProjectOrderChannelMissing(error);
}

export function shouldAcceptHostPinnedOrderPush(input: {
  controllerDataOwnerId: string | null;
  incoming: SyncedPinnedOrderOwnerStamp | undefined;
  incomingPresent: boolean;
  previous: SyncedPinnedOrderOwnerStamp | undefined;
  seenStampFromDevice: boolean;
}): boolean {
  return shouldAcceptHostProjectOrderPush(input);
}

export function createPinnedOrderFetchFence() {
  return createProjectOrderFetchFence();
}

export function remapHostPinnedEntryToController(
  deviceId: string,
  hostEntry: string,
): string | null {
  const trimmed = hostEntry.trim();
  if (!trimmed || trimmed.length > MAX_PINNED_ENTRY_LENGTH) return null;
  if (!trimmed.startsWith(PINNED_PROJECT_PREFIX)) return trimmed;
  const projectKey = trimmed.slice(PINNED_PROJECT_PREFIX.length);
  if (!projectKey.startsWith(LOCAL_PROJECT_PREFIX)) return null;
  const mapped = remapHostProjectKeyToController(deviceId, projectKey);
  return mapped ? pinnedEntryFromProjectKey(mapped) : null;
}

export function remapHostPinnedOrderToController(
  deviceId: string,
  hostEntries: readonly string[],
): string[] {
  const next: string[] = [];
  const seen = new Set<string>();
  for (const entry of hostEntries) {
    const mapped = remapHostPinnedEntryToController(deviceId, entry);
    if (!mapped) continue;
    const folded = foldPinnedOrderEntry(mapped);
    if (seen.has(folded)) continue;
    seen.add(folded);
    next.push(mapped);
  }
  return next;
}

export function remapControllerPinnedEntryToHost(
  deviceId: string,
  controllerEntry: string,
  knownHostEntries: readonly string[] = [],
): string | null {
  const trimmed = controllerEntry.trim();
  if (!trimmed || trimmed.length > MAX_PINNED_ENTRY_LENGTH) return null;
  if (!trimmed.startsWith(PINNED_PROJECT_PREFIX)) return trimmed;
  const projectKey = trimmed.slice(PINNED_PROJECT_PREFIX.length);
  const prefix = deviceProjectKeyPrefix(deviceId);
  if (!projectKey.startsWith(prefix)) return null;
  const knownProjectKeys = knownHostEntries.flatMap((entry) => {
    const key = pinnedProjectKeyFromEntry(entry);
    return key ? [key] : [];
  });
  const mapped = remapControllerProjectKeyToHost(deviceId, projectKey, knownProjectKeys);
  return mapped ? pinnedEntryFromProjectKey(mapped) : null;
}

export function remapControllerPinnedOrderToHost(
  deviceId: string,
  controllerEntries: readonly string[],
  options: {
    ownedSessionIds?: ReadonlySet<string>;
    knownHostEntries?: readonly string[];
  } = {},
): string[] {
  const knownHostEntries = options.knownHostEntries ?? [];
  const ownedSessionIds = options.ownedSessionIds;
  const next: string[] = [];
  const seen = new Set<string>();
  for (const entry of controllerEntries) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith(PINNED_PROJECT_PREFIX)) {
      if (ownedSessionIds && !ownedSessionIds.has(trimmed)) continue;
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      next.push(trimmed);
      continue;
    }
    const mapped = remapControllerPinnedEntryToHost(deviceId, trimmed, knownHostEntries);
    if (!mapped) continue;
    const folded = foldPinnedOrderEntry(mapped);
    if (seen.has(folded)) continue;
    seen.add(folded);
    next.push(mapped);
  }
  return next;
}

function isProjectEntryForDevice(entryId: string, deviceId: string): boolean {
  const projectKey = pinnedProjectKeyFromEntry(entryId);
  return projectKey !== null && projectKey.startsWith(deviceProjectKeyPrefix(deviceId));
}

export function persistedPinnedOrderBase(visible: readonly string[], persisted: readonly string[]): string[] {
  const keys = new Set(persisted.map(foldPinnedOrderEntry));
  return visible.filter(entry => keys.has(foldPinnedOrderEntry(entry)));
}

export function mergeMultiHostPinnedOrders(input: {
  localOrder: readonly string[];
  remoteOrdersByDevice: ReadonlyMap<string, readonly string[]>;
  reachableRemoteDeviceIds: readonly string[];
  includeLocalEntries?: boolean;
  selectedRemoteDeviceIds?: readonly string[];
}): string[] {
  const includeLocalEntries = input.includeLocalEntries ?? true;
  const reachable = [...new Set(input.reachableRemoteDeviceIds)];
  if (!includeLocalEntries && reachable.length === 1 && (input.selectedRemoteDeviceIds ?? reachable).length === 1) {
    return Array.from(input.remoteOrdersByDevice.get(reachable[0]!) ?? []);
  }

  const reachableFoldsByDevice = new Map<string, Set<string>>();
  for (const deviceId of reachable) {
    const remapped = input.remoteOrdersByDevice.get(deviceId) ?? [];
    reachableFoldsByDevice.set(
      deviceId,
      new Set(remapped.map((entry) => foldPinnedOrderEntry(entry))),
    );
  }

  const merged: string[] = [];
  const seen = new Set<string>();
  for (const raw of input.localOrder) {
    const entry = raw.trim();
    if (!entry) continue;
    const projectKey = pinnedProjectKeyFromEntry(entry);
    if (!includeLocalEntries && projectKey?.startsWith(LOCAL_PROJECT_PREFIX)) continue;
    let droppedAsStaleRemote = false;
    for (const deviceId of reachable) {
      if (!isProjectEntryForDevice(entry, deviceId)) continue;
      const allowed = reachableFoldsByDevice.get(deviceId);
      if (!allowed?.has(foldPinnedOrderEntry(entry))) {
        droppedAsStaleRemote = true;
      }
      break;
    }
    if (droppedAsStaleRemote) continue;
    const folded = foldPinnedOrderEntry(entry);
    if (seen.has(folded)) continue;
    seen.add(folded);
    merged.push(entry);
  }

  for (const deviceId of reachable) {
    const remapped = input.remoteOrdersByDevice.get(deviceId) ?? [];
    if (remapped.length === 0) continue;
    const deviceFolds = reachableFoldsByDevice.get(deviceId)!;

    const existingSlots: number[] = [];
    const existingByFold = new Map<string, string>();
    for (let i = 0; i < merged.length; i += 1) {
      const folded = foldPinnedOrderEntry(merged[i]!);
      if (!deviceFolds.has(folded)) continue;
      existingSlots.push(i);
      existingByFold.set(folded, merged[i]!);
    }

    const orderedExisting = remapped
      .map((entry) => existingByFold.get(foldPinnedOrderEntry(entry)))
      .filter((entry): entry is string => entry !== undefined);
    for (let i = 0; i < existingSlots.length && i < orderedExisting.length; i += 1) {
      merged[existingSlots[i]!] = orderedExisting[i]!;
    }

    for (let i = 0; i < remapped.length; i += 1) {
      const entry = remapped[i]!;
      const folded = foldPinnedOrderEntry(entry);
      if (seen.has(folded)) continue;
      let insertAt = -1;
      for (let j = i - 1; j >= 0; j -= 1) {
        const prevFold = foldPinnedOrderEntry(remapped[j]!);
        const prevIndex = merged.findIndex((candidate) => foldPinnedOrderEntry(candidate) === prevFold);
        if (prevIndex >= 0) {
          insertAt = prevIndex + 1;
          break;
        }
      }
      if (insertAt < 0) {
        for (let j = i + 1; j < remapped.length; j += 1) {
          const nextFold = foldPinnedOrderEntry(remapped[j]!);
          const nextIndex = merged.findIndex((candidate) => foldPinnedOrderEntry(candidate) === nextFold);
          if (nextIndex >= 0) {
            insertAt = nextIndex;
            break;
          }
        }
      }
      if (insertAt >= 0) {
        merged.splice(insertAt, 0, entry);
      } else {
        merged.push(entry);
      }
      seen.add(folded);
    }
  }

  return merged;
}
