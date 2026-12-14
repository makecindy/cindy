import type { MainListEntry } from './mainListModel';

export function applyProjectOrderHold(
  entries: MainListEntry[],
  heldKeys: readonly string[] | undefined,
  comparisonKey: (key: string) => string,
): MainListEntry[] {
  if (!heldKeys?.length) return entries;
  const ranks = new Map(heldKeys.map((key, index) => [comparisonKey(key), index]));
  const slots: number[] = [];
  const held = entries.flatMap((entry, index) => {
    if (entry.kind !== 'project') return [];
    const rank = ranks.get(comparisonKey(entry.project.projectKey));
    if (rank === undefined) return [];
    slots.push(index);
    return [{ entry, rank }];
  });
  held.sort((a, b) => a.rank - b.rank);
  const ordered = [...entries];
  held.forEach(({ entry }, index) => { ordered[slots[index]] = entry; });
  return ordered;
}

type Listener = {
  archive: (rowKey: string, targetProjectKey: string | undefined, holdId: number) => void;
  rollback: (holdId: number) => void;
  release: (rowKey: string) => void;
  select: (projectKey: string | null) => void;
};

const listeners = new Set<Listener>();
let nextHoldId = 0;
let currentSelectedDraftProjectKey: string | null = null;

export function getSelectedDraftProjectKey() {
  return currentSelectedDraftProjectKey;
}

export function subscribeProjectOrderHold(listener: Listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function holdProjectOrderForArchive(rowKey: string, targetProjectKey?: string) {
  const holdId = ++nextHoldId;
  for (const listener of listeners) listener.archive(rowKey, targetProjectKey, holdId);
  return () => {
    for (const listener of listeners) listener.rollback(holdId);
  };
}

export function releaseProjectOrderHold(rowKey: string) {
  for (const listener of listeners) listener.release(rowKey);
}

export function selectDraftProject(projectKey: string | null) {
  currentSelectedDraftProjectKey = projectKey;
  for (const listener of listeners) listener.select(projectKey);
}
