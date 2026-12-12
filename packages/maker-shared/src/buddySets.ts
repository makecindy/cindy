export const BUDDY_SETS_STATE_VERSION = 1 as const;

export const BUDDY_SET_LIMIT = 32;
export const BUDDY_SET_NAME_MAX_CHARS = 80;
export const BUDDY_SET_ID_MAX_CHARS = 256;
export const BUDDY_SET_MEMBER_LIMIT = 200;

export interface BuddySet {
  buddySetId: string;
  name: string;
  buddyIds: string[];
  collapsed?: boolean;
}

export interface BuddySetsState {
  version: typeof BUDDY_SETS_STATE_VERSION;
  sets: BuddySet[];
}

export function emptyBuddySets(): BuddySetsState {
  return { version: BUDDY_SETS_STATE_VERSION, sets: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return id.length > 0 && id.length <= BUDDY_SET_ID_MAX_CHARS ? id : null;
}

function cleanName(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, BUDDY_SET_NAME_MAX_CHARS);
}

export function normalizeBuddySets(raw: unknown): BuddySetsState {
  if (!isRecord(raw) || raw.version !== BUDDY_SETS_STATE_VERSION || !Array.isArray(raw.sets)) {
    return emptyBuddySets();
  }
  const sets: BuddySet[] = [];
  const seenSetIds = new Set<string>();
  const claimedBuddies = new Set<string>();
  for (const item of raw.sets.slice(0, BUDDY_SET_LIMIT)) {
    if (!isRecord(item)) continue;
    const buddySetId = cleanId(item.buddySetId);
    const name = cleanName(item.name);
    if (!buddySetId || !name || seenSetIds.has(buddySetId)) continue;
    seenSetIds.add(buddySetId);
    const buddyIds: string[] = [];
    if (Array.isArray(item.buddyIds)) {
      for (const candidate of item.buddyIds.slice(0, BUDDY_SET_MEMBER_LIMIT)) {
        const buddyId = cleanId(candidate);
        if (!buddyId || claimedBuddies.has(buddyId)) continue;
        claimedBuddies.add(buddyId);
        buddyIds.push(buddyId);
      }
    }
    sets.push({
      buddySetId,
      name,
      buddyIds,
      ...(item.collapsed === true ? { collapsed: true as const } : {}),
    });
  }
  return { version: BUDDY_SETS_STATE_VERSION, sets };
}

export function serializeBuddySets(state: BuddySetsState): string {
  const normalized = normalizeBuddySets(state);
  if (normalized.sets.length === 0) return '';
  return JSON.stringify({
    version: BUDDY_SETS_STATE_VERSION,
    sets: normalized.sets.map((set) => ({
      buddySetId: set.buddySetId,
      name: set.name,
      buddyIds: set.buddyIds,
      ...(set.collapsed === true ? { collapsed: true } : {}),
    })),
  });
}

export function parseBuddySets(raw: string | null): BuddySetsState {
  if (!raw) return emptyBuddySets();
  try {
    return normalizeBuddySets(JSON.parse(raw));
  } catch {
    return emptyBuddySets();
  }
}

export function createBuddySet(state: BuddySetsState, id: string, name: string): BuddySetsState {
  const buddySetId = cleanId(id);
  const clean = cleanName(name);
  if (!buddySetId || !clean || state.sets.length >= BUDDY_SET_LIMIT) return state;
  if (state.sets.some((set) => set.buddySetId === buddySetId)) return state;
  return normalizeBuddySets({
    version: BUDDY_SETS_STATE_VERSION,
    sets: [...state.sets, { buddySetId, name: clean, buddyIds: [] }],
  });
}

export function renameBuddySet(state: BuddySetsState, id: string, name: string): BuddySetsState {
  const clean = cleanName(name);
  if (!clean) return state;
  let changed = false;
  const sets = state.sets.map((set) => {
    if (set.buddySetId !== id || set.name === clean) return set;
    changed = true;
    return { ...set, name: clean };
  });
  return changed ? { version: BUDDY_SETS_STATE_VERSION, sets } : state;
}

export function deleteBuddySet(state: BuddySetsState, id: string): BuddySetsState {
  const sets = state.sets.filter((set) => set.buddySetId !== id);
  return sets.length === state.sets.length
    ? state
    : { version: BUDDY_SETS_STATE_VERSION, sets };
}

export function assignBuddyToSet(
  state: BuddySetsState,
  buddyId: string,
  buddySetId: string,
): BuddySetsState {
  const clean = cleanId(buddyId);
  const target = state.sets.find((set) => set.buddySetId === buddySetId);
  if (!clean || !target) return state;
  if (!target.buddyIds.includes(clean) && target.buddyIds.length >= BUDDY_SET_MEMBER_LIMIT) return state;
  const sets = state.sets.map((set) => {
    const without = set.buddyIds.filter((id) => id !== clean);
    if (set.buddySetId !== buddySetId) {
      return without.length === set.buddyIds.length ? set : { ...set, buddyIds: without };
    }
    return { ...set, buddyIds: [...without, clean] };
  });
  return normalizeBuddySets({ version: BUDDY_SETS_STATE_VERSION, sets });
}

export function reconcileBuddySetMembers(
  state: BuddySetsState,
  buddySetId: string,
  candidateIds: readonly string[],
  selectedIds: readonly string[],
): BuddySetsState | null {
  const target = state.sets.find((set) => set.buddySetId === buddySetId);
  if (!target) return state;
  const candidates = new Set(candidateIds.map(cleanId).filter((id): id is string => id !== null));
  const selected = new Set(
    selectedIds.map(cleanId).filter((id): id is string => id !== null && candidates.has(id)),
  );
  const retained = target.buddyIds.filter((id) => !candidates.has(id) || selected.has(id));
  const targetIds = new Set(target.buddyIds);
  const additions = [...candidates].filter((id) => selected.has(id) && !targetIds.has(id));
  if (retained.length + additions.length > BUDDY_SET_MEMBER_LIMIT) return null;
  if (retained.length === target.buddyIds.length && additions.length === 0) return state;
  const sets = state.sets.map((set) => {
    if (set.buddySetId !== buddySetId) {
      const buddyIds = set.buddyIds.filter((id) => !selected.has(id));
      return buddyIds.length === set.buddyIds.length ? set : { ...set, buddyIds };
    }
    return { ...set, buddyIds: [...retained, ...additions] };
  });
  return normalizeBuddySets({ version: BUDDY_SETS_STATE_VERSION, sets });
}

export function removeBuddyFromSet(state: BuddySetsState, buddyId: string): BuddySetsState {
  const clean = cleanId(buddyId);
  if (!clean) return state;
  let changed = false;
  const sets = state.sets.map((set) => {
    const buddyIds = set.buddyIds.filter((id) => id !== clean);
    if (buddyIds.length === set.buddyIds.length) return set;
    changed = true;
    return { ...set, buddyIds };
  });
  return changed ? { version: BUDDY_SETS_STATE_VERSION, sets } : state;
}

export function setBuddySetCollapsed(
  state: BuddySetsState,
  id: string,
  collapsed: boolean,
): BuddySetsState {
  let changed = false;
  const sets = state.sets.map((set) => {
    if (set.buddySetId !== id) return set;
    const next: BuddySet = collapsed ? { ...set, collapsed: true } : {
      buddySetId: set.buddySetId, name: set.name, buddyIds: set.buddyIds,
    };
    if (next.collapsed === set.collapsed) return set;
    changed = true;
    return next;
  });
  return changed ? { version: BUDDY_SETS_STATE_VERSION, sets } : state;
}

export type BuddyRosterKind = 'buddy' | 'group' | 'task' | 'device';

export interface BuddyRosterRow {
  id: string;
  kind: BuddyRosterKind;
}

interface BuddySetMemberOption {
  id: string;
  name: string;
  device?: string;
}

export function buddySetMemberOptions(
  candidates: readonly BuddySetMemberOption[],
  buddyIds: readonly string[],
  unavailableLabel: (index: number) => string,
): readonly BuddySetMemberOption[] {
  if (buddyIds.length === 0) return candidates;
  const available = new Set(candidates.map(({ id }) => id));
  const unavailable = buddyIds.flatMap((id, index) =>
    available.has(id) ? [] : [{ id, name: unavailableLabel(index + 1) }],
  );
  return unavailable.length > 0 ? [...unavailable, ...candidates] : candidates;
}

interface BuddySetMemberCandidate {
  id: string;
  name: string;
  deviceId?: string;
  deviceName?: string;
}

interface BuddySetMemberLabel {
  name: string;
  device?: string;
}

export function buddySetMemberLabels(
  candidates: readonly BuddySetMemberCandidate[],
  labelDevice: (device: { deviceId: string; name: string }) => string,
): ReadonlyMap<string, BuddySetMemberLabel> {
  const names = new Map<string, Map<string | undefined, BuddySetMemberCandidate[]>>();
  const labels = new Map<string, BuddySetMemberLabel>();
  for (const candidate of candidates) {
    labels.set(candidate.id, { name: candidate.name });
    const name = candidate.name.normalize('NFKC').trim().toLowerCase();
    const devices = names.get(name) ?? new Map<string | undefined, BuddySetMemberCandidate[]>();
    const peers = devices.get(candidate.deviceId) ?? [];
    peers.push(candidate);
    devices.set(candidate.deviceId, peers);
    names.set(name, devices);
  }
  for (const devices of names.values()) {
    for (const [deviceId, peers] of devices) {
      if (!deviceId || (devices.size === 1 && peers.length === 1)) continue;
      peers.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
      peers.forEach((candidate, index) => {
        const device = labelDevice({ deviceId, name: candidate.deviceName ?? '' });
        labels.set(candidate.id, {
          name: peers.length > 1 ? `${candidate.name} · ${index + 1}` : candidate.name,
          ...(device ? { device } : {}),
        });
      });
    }
  }
  return labels;
}

export interface BuddyRosterPartition<T> {
  groups: Array<{ set: BuddySet; rows: T[] }>;
  flat: T[];
}

export function partitionBuddyRoster<T extends BuddyRosterRow>(
  rows: readonly T[],
  state: BuddySetsState,
): BuddyRosterPartition<T> {
  const owner = new Map<string, string>();
  for (const set of state.sets) {
    for (const buddyId of set.buddyIds) {
      if (!owner.has(buddyId)) owner.set(buddyId, set.buddySetId);
    }
  }
  const bySet = new Map<string, T[]>();
  for (const set of state.sets) bySet.set(set.buddySetId, []);
  const flat: T[] = [];
  for (const row of rows) {
    if (row.kind !== 'buddy') {
      flat.push(row);
      continue;
    }
    const buddySetId = owner.get(row.id);
    const bucket = buddySetId ? bySet.get(buddySetId) : undefined;
    if (bucket) bucket.push(row);
    else flat.push(row);
  }
  return {
    groups: state.sets.map((set) => ({ set, rows: bySet.get(set.buddySetId) ?? [] })),
    flat,
  };
}

export function buddySetIdForBuddy(state: BuddySetsState, buddyId: string): string | null {
  for (const set of state.sets) {
    if (set.buddyIds.includes(buddyId)) return set.buddySetId;
  }
  return null;
}
