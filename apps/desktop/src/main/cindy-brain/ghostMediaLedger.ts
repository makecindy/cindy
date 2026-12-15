const MAX_URLS_PER_CALL = 32;
const MAX_KEYS = 512;
const STALE_MS = 10 * 60_000;

interface LedgerEntry {
  urls: string[];
  at: number;
}

const pending = new Map<string, LedgerEntry>();

function keyOf(ghostId: string, callId: string): string {
  return `${ghostId}\n${callId}`;
}

function sweep(now: number): void {
  for (const [k, e] of pending) {
    if (now - e.at > STALE_MS) pending.delete(k);
  }
}

export function recordGhostCallMedia(
  ghostId: string,
  callId: string | undefined,
  url: string,
): void {
  if (!callId || !ghostId || !url) return;
  const now = Date.now();
  sweep(now);
  const k = keyOf(ghostId, callId);
  let entry = pending.get(k);
  if (!entry) {
    if (pending.size >= MAX_KEYS) return;
    entry = { urls: [], at: now };
    pending.set(k, entry);
  }
  entry.at = now;
  if (entry.urls.length < MAX_URLS_PER_CALL && !entry.urls.includes(url)) {
    entry.urls.push(url);
  }
}

export function drainGhostCallMedia(ghostId: string, callId: string): string[] {
  const k = keyOf(ghostId, callId);
  const entry = pending.get(k);
  if (!entry) return [];
  pending.delete(k);
  return entry.urls;
}

export function _resetGhostMediaLedgerForTest(): void {
  pending.clear();
}
