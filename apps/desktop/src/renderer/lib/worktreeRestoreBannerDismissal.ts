const STORAGE_KEY = 'worktreeRestoreBanner.dismissed.v1';
const MAX_ENTRIES = 200;

type DismissalEntry = [string, string];

function readEntries(): DismissalEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is DismissalEntry =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === 'string' &&
        typeof entry[1] === 'string',
    );
  } catch {
    return [];
  }
}

function writeEntries(entries: DismissalEntry[]): void {
  try {
    if (entries.length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(-MAX_ENTRIES)));
  } catch {
  }
}

export function worktreeRestoreBannerSignature(
  variant: 'missing' | 'pending',
  worktreePath: string,
): string {
  return `${variant}\n${worktreePath}`;
}

export function isWorktreeRestoreBannerDismissed(sessionId: string, signature: string): boolean {
  return readEntries().some(([id, value]) => id === sessionId && value === signature);
}

export function dismissWorktreeRestoreBanner(sessionId: string, signature: string): void {
  const entries = readEntries().filter(([id]) => id !== sessionId);
  entries.push([sessionId, signature]);
  writeEntries(entries);
}

export function clearWorktreeRestoreBannerDismissal(sessionId: string): void {
  const entries = readEntries();
  const remaining = entries.filter(([id]) => id !== sessionId);
  if (remaining.length !== entries.length) writeEntries(remaining);
}
