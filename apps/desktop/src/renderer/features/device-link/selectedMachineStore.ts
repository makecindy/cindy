import { isOrdinaryTaskListSession } from '../../../shared/sessionSource';

import { useSyncExternalStore } from 'react';
import type { Session } from '@/lib/ccAgent.types';
import { readSidebarOwnerStorage, sidebarOwnerStorageKey, writeSidebarOwnerStorage } from '@/lib/sidebarOwnerStorage';

export const MACHINE_ALL = 'all';
export const MACHINE_LOCAL = 'local';

export type MachineSelection = typeof MACHINE_ALL | readonly string[];

const STORAGE_KEY = 'cc-agent.sidebar.selectedMachines';

export function canonicalizeMachineEntries(entries: readonly string[]): string[] {
  const set = new Set(entries);
  const hasLocal = set.delete(MACHINE_LOCAL);
  const ids = [...set].sort((a, b) => a.localeCompare(b));
  return hasLocal ? [MACHINE_LOCAL, ...ids] : ids;
}

export function machineSelectionEquals(a: MachineSelection, b: MachineSelection): boolean {
  if (a === MACHINE_ALL || b === MACHINE_ALL) return a === b;
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function isMachineSelected(selection: MachineSelection, id: string): boolean {
  return selection !== MACHINE_ALL && selection.includes(id);
}

export function serializeMachineSelection(selection: MachineSelection): string {
  return JSON.stringify(selection);
}

export function parseMachineSelection(raw: string | null): MachineSelection {
  if (!raw) return MACHINE_ALL;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === MACHINE_ALL) return MACHINE_ALL;
    if (
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((v): v is string => typeof v === 'string' && v.length > 0)
    ) {
      const canonical = canonicalizeMachineEntries(parsed.filter((v) => v !== MACHINE_ALL));
      return canonical.length > 0 ? canonical : MACHINE_ALL;
    }
  } catch {
  }
  return MACHINE_ALL;
}

function loadPersistedSelection(ownerId: string | null): MachineSelection {
  return parseMachineSelection(readSidebarOwnerStorage(STORAGE_KEY, ownerId));
}

function persistSelection(selection: MachineSelection): void {
  writeSidebarOwnerStorage(STORAGE_KEY, activeOwnerId, serializeMachineSelection(selection));
}

let activeOwnerId: string | null = null;
let currentSelection: MachineSelection = MACHINE_ALL;
const subs = new Set<() => void>();

function emit(): void {
  subs.forEach((fn) => fn());
}

function commit(next: MachineSelection): boolean {
  if (machineSelectionEquals(currentSelection, next)) return false;
  currentSelection = next === MACHINE_ALL ? MACHINE_ALL : canonicalizeMachineEntries(next);
  emit();
  return true;
}

export function setSelectedMachineOwner(ownerId: string | null): void {
  if (activeOwnerId === ownerId) return;
  if (typeof window !== 'undefined') {
    window.removeEventListener('storage', reloadSelection);
    if (ownerId) window.addEventListener('storage', reloadSelection);
  }
  activeOwnerId = ownerId;
  const next = loadPersistedSelection(ownerId);
  if (machineSelectionEquals(currentSelection, next)) return;
  currentSelection = next;
  emit();
}

function reloadSelection(event: StorageEvent): void {
  if (activeOwnerId && (event.key === null || event.key === sidebarOwnerStorageKey(STORAGE_KEY, activeOwnerId))) {
    commit(loadPersistedSelection(activeOwnerId));
  }
}

export function getSelectedMachineId(): MachineSelection {
  return currentSelection;
}

export function setSelectedMachineId(next: MachineSelection): void {
  if (!activeOwnerId) return;
  if (commit(next)) persistSelection(currentSelection);
}

export function setSelectedMachineIdTransient(next: MachineSelection): void {
  commit(next);
}

function subscribe(fn: () => void): () => void {
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
}

export function useSelectedMachineId(): MachineSelection {
  return useSyncExternalStore(subscribe, getSelectedMachineId);
}

export function toggleMachineSelection(
  current: MachineSelection,
  id: string,
  selectableIds: readonly string[],
): MachineSelection {
  const universe = new Set([MACHINE_LOCAL, ...selectableIds]);
  const visible = current === MACHINE_ALL ? null : current.filter((e) => universe.has(e));
  const hidden = current === MACHINE_ALL ? [] : current.filter((e) => !universe.has(e));
  let entries: string[];
  if (visible === null) {
    entries = [id];
  } else if (visible.includes(id)) {
    entries = visible.filter((e) => e !== id);
  } else {
    entries = [...visible, id];
  }
  if (entries.length === 0) return MACHINE_ALL;
  const set = new Set(entries);
  if ([...universe].every((u) => set.has(u))) return MACHINE_ALL;
  return canonicalizeMachineEntries([...entries, ...hidden]);
}

export function normalizeSelectedMachineId(
  raw: MachineSelection,
  availableDeviceIds: readonly string[] | null,
): MachineSelection {
  if (raw === MACHINE_ALL || availableDeviceIds === null) return raw;
  const kept = raw.filter((e) => e === MACHINE_LOCAL || availableDeviceIds.includes(e));
  if (kept.length === raw.length) return raw;
  return kept.length > 0 ? kept : MACHINE_ALL;
}

export function selectVisibleSessions(
  localSessions: Session[],
  remoteSessions: Session[],
  selection: MachineSelection,
): Session[] {
  const isOrdinaryTask = isOrdinaryTaskListSession;
  const visibleLocal = localSessions.filter(isOrdinaryTask);
  const visibleRemote = remoteSessions.filter(isOrdinaryTask);
  if (selection === MACHINE_ALL) return [...visibleLocal, ...visibleRemote];
  const set = new Set(selection);
  const out = set.has(MACHINE_LOCAL) ? [...visibleLocal] : [];
  for (const s of visibleRemote) {
    if (s.deviceLinkDeviceId && set.has(s.deviceLinkDeviceId)) out.push(s);
  }
  return out;
}
