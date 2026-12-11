export const INBOX_CLEARED_MOODS = [
  { id: 'coffee' },
  { id: 'sun' },
  { id: 'moon' },
  { id: 'sprout' },
  { id: 'armchair' },
  { id: 'music' },
] as const;

export type InboxClearedMoodId = (typeof INBOX_CLEARED_MOODS)[number]['id'];

export function randomClearedMood(
  random = Math.random,
  exclude?: string,
): InboxClearedMoodId {
  const pool = exclude
    ? INBOX_CLEARED_MOODS.filter((item) => item.id !== exclude)
    : INBOX_CLEARED_MOODS;
  const list = pool.length > 0 ? pool : INBOX_CLEARED_MOODS;
  return list[Math.floor(random() * list.length) % list.length].id;
}
