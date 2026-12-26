import type { SidebarSessionEntry } from './automationSidebarGrouping';
import { mergeVisibleReorder } from '../hooks/helpers/sidebarFilterCore';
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

export function mergedSessionOrderFromEntryIds(
  entries: readonly SidebarSessionEntry[],
  orderedEntryIds: readonly string[],
): string[] {
  const entryById = new Map(entries.map((entry) => [sidebarSessionEntrySortId(entry), entry]));
  const knownIds = orderedEntryIds.filter((id) => entryById.has(id));
  const mergedIds = mergeVisibleReorder(entries.map(sidebarSessionEntrySortId), knownIds);
  return mergedIds.flatMap((id) => {
    const entry = entryById.get(id);
    return entry ? sidebarSessionEntrySessionKeys(entry) : [];
  });
}
