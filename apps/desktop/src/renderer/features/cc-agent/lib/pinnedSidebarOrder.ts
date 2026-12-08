import { sidebarPinnedEntryComparisonKey } from '../../../../shared/sidebarSettings';
import {
  MACHINE_ALL,
  MACHINE_LOCAL,
  type MachineSelection,
} from '@/features/device-link/selectedMachineStore';
import type { Session } from '@/lib/ccAgent.types';
import type { PinnedSortBy } from '../hooks/helpers/sidebarFilterCore';
import { sessionActivityMs } from './dateSessionGrouping';
import type { ProjectNode } from './projectGrouping';

export type PinnedSidebarEntry =
  | { kind: 'session'; id: string; session: Session }
  | {
      kind: 'project';
      id: string;
      project: ProjectNode;
      displaySessions: ProjectNode['sessions'];
    };

export function isPinnedEntryInMachineScope(
  entry: PinnedSidebarEntry,
  selection: MachineSelection,
): boolean {
  if (selection === MACHINE_ALL) return true;
  const deviceId =
    entry.kind === 'session' ? entry.session.deviceLinkDeviceId : entry.project.deviceLinkDeviceId;
  return selection.includes(deviceId || MACHINE_LOCAL);
}

export function withPinnedFromOtherScopes<
  T extends Pick<Session, 'id' | 'pinnedAt' | 'deviceLinkDeviceId'>,
>(scoped: T[], allDevices: readonly T[]): T[] {
  if (scoped === allDevices) return scoped;
  const key = (session: T) => `${session.deviceLinkDeviceId ?? ''}:${session.id}`;
  const inScope = new Set(scoped.map(key));
  const outOfScopePinned = allDevices.filter(
    (session) => session.pinnedAt != null && !inScope.has(key(session)),
  );
  return outOfScopePinned.length > 0 ? [...scoped, ...outOfScopePinned] : scoped;
}

export function sortPinnedSidebarEntries(
  entries: readonly PinnedSidebarEntry[],
  sortBy: PinnedSortBy,
): PinnedSidebarEntry[] {
  if (sortBy === 'manual') return Array.from(entries);
  return entries
    .map((entry) => ({
      entry,
      activity:
        entry.kind === 'session'
          ? sessionActivityMs(entry.session)
          : entry.project.sessions.reduce(
              (latest, session) => Math.max(latest, sessionActivityMs(session)),
              0,
            ),
    }))
    .sort((a, b) => b.activity - a.activity)
    .map(({ entry }) => entry);
}

const PINNED_PROJECT_ENTRY_PREFIX = 'project:';

export function pinnedProjectEntryId(projectKey: string): string {
  return `${PINNED_PROJECT_ENTRY_PREFIX}${projectKey}`;
}

export function projectKeyFromPinnedEntryId(entryId: string): string | null {
  if (!entryId.startsWith(PINNED_PROJECT_ENTRY_PREFIX)) return null;
  const projectKey = entryId.slice(PINNED_PROJECT_ENTRY_PREFIX.length);
  return projectKey.length > 0 ? projectKey : null;
}

export function isPinnedProjectEntryId(entryId: string): boolean {
  return projectKeyFromPinnedEntryId(entryId) !== null;
}

export function pinnedSidebarEntryComparisonKey(entryId: string, localPlatform: string): string {
  return sidebarPinnedEntryComparisonKey(entryId, localPlatform);
}

export function buildPinnedSidebarRank(
  order: readonly string[],
  localPlatform: string,
): Map<string, number> {
  const rank = new Map<string, number>();
  order.forEach((entryId, index) => {
    const identity = pinnedSidebarEntryComparisonKey(entryId, localPlatform);
    if (!rank.has(identity)) rank.set(identity, index);
  });
  return rank;
}

export function activePinnedSidebarEntryIds(
  manualOrder: readonly string[],
  pinnedSessionIds: readonly string[],
  localPlatform: string = '',
): string[] {
  const seen = new Set<string>();
  const active: string[] = [];

  for (const id of pinnedSessionIds) {
    const identity = pinnedSidebarEntryComparisonKey(id, localPlatform);
    if (seen.has(identity)) continue;
    seen.add(identity);
    active.push(id);
  }

  for (const id of manualOrder) {
    if (!isPinnedProjectEntryId(id)) continue;
    const identity = pinnedSidebarEntryComparisonKey(id, localPlatform);
    if (seen.has(identity)) continue;
    seen.add(identity);
    active.push(id);
  }

  return active;
}
