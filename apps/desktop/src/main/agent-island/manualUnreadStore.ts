import { randomUUID } from 'node:crypto';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

const MANUAL_UNREAD_STORE_FILENAME = 'manual-unread-sessions.json';
const MANUAL_UNREAD_STORE_VERSION = 1;
const MANUAL_UNREAD_MAX_ENTRIES = 500;
export const MANUAL_UNREAD_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_TOKEN_LENGTH = 128;

export interface PersistedManualUnreadEntry {
  markedAt: number;
  completionToken: string;
}

export function createManualUnreadCompletionToken(): string {
  return `manual:${randomUUID()}`;
}

export function manualUnreadStorePath(userDataDir: string, ownerId: string): string {
  return ownerScopedPath(userDataDir, ownerId, MANUAL_UNREAD_STORE_FILENAME);
}

function isValidEntry(value: unknown, now: number): value is PersistedManualUnreadEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as { markedAt?: unknown; completionToken?: unknown };
  if (typeof record.markedAt !== 'number' || !Number.isFinite(record.markedAt)) return false;
  if (now - record.markedAt > MANUAL_UNREAD_TTL_MS) return false;
  if (
    typeof record.completionToken !== 'string' ||
    record.completionToken.length === 0 ||
    record.completionToken.length > MAX_TOKEN_LENGTH
  ) {
    return false;
  }
  return true;
}

function trimManualUnreadEntries(
  entries: ReadonlyMap<string, PersistedManualUnreadEntry>,
  now: number,
): Map<string, PersistedManualUnreadEntry> {
  const valid: Array<[string, PersistedManualUnreadEntry]> = [];
  for (const [sessionId, entry] of entries) {
    if (!sessionId || !isValidEntry(entry, now)) continue;
    valid.push([sessionId, entry]);
  }
  valid.sort((a, b) => b[1].markedAt - a[1].markedAt);
  return new Map(valid.slice(0, MANUAL_UNREAD_MAX_ENTRIES));
}

export function readManualUnreadStore(
  userDataDir: string,
  ownerId: string,
  now: number = Date.now(),
): Map<string, PersistedManualUnreadEntry> {
  if (!userDataDir || !ownerId) return new Map();
  try {
    const raw = readAtomicFileSync(manualUnreadStorePath(userDataDir, ownerId));
    if (!raw) return new Map();
    const parsed = JSON.parse(raw) as { version?: unknown; entries?: unknown };
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== MANUAL_UNREAD_STORE_VERSION ||
      !parsed.entries ||
      typeof parsed.entries !== 'object' ||
      Array.isArray(parsed.entries)
    ) {
      return new Map();
    }
    const loaded = new Map<string, PersistedManualUnreadEntry>();
    for (const [sessionId, entry] of Object.entries(parsed.entries as Record<string, unknown>)) {
      if (sessionId && isValidEntry(entry, now)) {
        loaded.set(sessionId, {
          markedAt: entry.markedAt,
          completionToken: entry.completionToken,
        });
      }
    }
    return trimManualUnreadEntries(loaded, now);
  } catch {
    return new Map();
  }
}

export function writeManualUnreadStore(
  userDataDir: string,
  ownerId: string,
  entries: ReadonlyMap<string, PersistedManualUnreadEntry>,
  now: number = Date.now(),
): void {
  if (!userDataDir || !ownerId) return;
  const trimmed = trimManualUnreadEntries(entries, now);
  const serializedEntries: Record<string, PersistedManualUnreadEntry> = {};
  for (const [sessionId, entry] of trimmed) {
    serializedEntries[sessionId] = entry;
  }
  const payload = JSON.stringify({
    version: MANUAL_UNREAD_STORE_VERSION,
    entries: serializedEntries,
  });
  atomicWriteFileSync(manualUnreadStorePath(userDataDir, ownerId), payload);
}
