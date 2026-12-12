import type { TaskInboxSection } from '@cindy/maker-shared/live-task-priority';

export type FrozenInboxLayout = ReadonlyMap<TaskInboxSection, readonly string[]>;

export function snapshotInboxLayout<T>(
  groups: ReadonlyMap<TaskInboxSection, readonly T[]>,
  keyOf: (item: T) => string,
): FrozenInboxLayout {
  return new Map([...groups].map(([section, items]) => [section, items.map(keyOf)]));
}

const NO_EXPLICIT_MOVES: ReadonlySet<string> = new Set();
const SETTLED: ReadonlySet<TaskInboxSection> = new Set(['snoozed', 'archived']);

export function freezeInboxLayout<T>(
  fresh: ReadonlyMap<TaskInboxSection, readonly T[]>,
  keyOf: (item: T) => string,
  frozen: FrozenInboxLayout,
  explicitMoves: ReadonlySet<string> = NO_EXPLICIT_MOVES,
): Map<TaskInboxSection, T[]> {
  const freshSection = new Map<string, { section: TaskInboxSection; item: T }>();
  for (const [section, items] of fresh) {
    for (const item of items) freshSection.set(keyOf(item), { section, item });
  }
  const result = new Map<TaskInboxSection, T[]>([...fresh.keys()].map((section) => [section, []]));
  const placed = new Set<string>();
  const moved = new Set<string>();
  for (const [section, keys] of frozen) {
    for (const key of keys) {
      const current = freshSection.get(key);
      if (!current) continue;
      if (current.section !== section && (SETTLED.has(current.section) || SETTLED.has(section)
        || (section === 'inbox' && current.section === 'working' && explicitMoves.has(key)))) {
        moved.add(key);
        continue;
      }
      result.get(section)?.push(current.item);
      placed.add(key);
    }
  }
  for (const [section, items] of fresh) {
    const incoming: T[] = [];
    for (const item of items) {
      const key = keyOf(item);
      if (placed.has(key)) continue;
      if (moved.has(key) || SETTLED.has(section)) incoming.push(item);
    }
    if (!incoming.length) continue;
    const bucket = result.get(section)!;
    if (section === 'archived') bucket.unshift(...incoming);
    else bucket.push(...incoming);
  }
  return result;
}
