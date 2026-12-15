import type { SidebarSessionEntry } from './automationSidebarGrouping';
import { sessionRowKey } from '../sidebar/sessionRowKey';

const AUTOMATION_GROUP_ENTRY_PREFIX = 'automation-group:';

export function sidebarSessionEntrySortId(entry: SidebarSessionEntry): string {
  return entry.kind === 'session'
    ? sessionRowKey(entry.session)
    : `${AUTOMATION_GROUP_ENTRY_PREFIX}${entry.group.id}`;
}

export function sidebarSessionEntrySessionKeys(entry: SidebarSessionEntry): string[] {
  return entry.kind === 'session'
    ? [sessionRowKey(entry.session)]
    : entry.group.sessions.map(sessionRowKey);
}

export function visibleSessionOrderFromEntryIds(
  entries: readonly SidebarSessionEntry[],
  orderedEntryIds: readonly string[],
): string[] {
  const entryById = new Map(entries.map((entry) => [sidebarSessionEntrySortId(entry), entry]));
  return orderedEntryIds.flatMap((id) => {
    const entry = entryById.get(id);
    return entry ? sidebarSessionEntrySessionKeys(entry) : [];
  });
}
