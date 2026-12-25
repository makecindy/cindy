import fs from 'node:fs';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';

export interface CompletedUnreadHandoffEntry {
  sessionId: string;
  completionToken: string;
  completedAt: number;
}

const HANDOFF_FILENAME = 'completed-unread-handoff.json';
const HANDOFF_VERSION = 1;
const HANDOFF_MAX_ENTRIES = 500;
const HANDOFF_TTL_MS = 24 * 60 * 60 * 1_000;

let writer: (() => void) | null = null;

export function registerCompletedUnreadHandoff(write: () => void): () => void {
  writer = write;
  return () => { if (writer === write) writer = null; };
}

export function handOffCompletedUnread(): void {
  writer?.();
}

function handoffPath(userDataDir: string, ownerId: string): string {
  return ownerScopedPath(userDataDir, ownerId, HANDOFF_FILENAME);
}

function removeHandoff(file: string): void {
  fs.rmSync(file, { force: true });
  fs.rmSync(`${file}.bak`, { force: true });
}

export function writeCompletedUnreadHandoff(
  userDataDir: string,
  ownerId: string,
  entries: readonly CompletedUnreadHandoffEntry[],
): void {
  const file = handoffPath(userDataDir, ownerId);
  if (entries.length === 0) return removeHandoff(file);
  atomicWriteFileSync(file, JSON.stringify({ version: HANDOFF_VERSION, entries: entries.slice(0, HANDOFF_MAX_ENTRIES) }));
}

function isValidEntry(value: unknown, now: number): value is CompletedUnreadHandoffEntry {
  const entry = value as Partial<CompletedUnreadHandoffEntry> | null;
  return !!entry && typeof entry.sessionId === 'string' && entry.sessionId.length > 0
    && typeof entry.completionToken === 'string' && entry.completionToken.length > 0 && entry.completionToken.length <= 128
    && typeof entry.completedAt === 'number' && Number.isFinite(entry.completedAt)
    && entry.completedAt <= now && now - entry.completedAt < HANDOFF_TTL_MS;
}

export function takeCompletedUnreadHandoff(
  userDataDir: string,
  ownerId: string,
  now: number = Date.now(),
): CompletedUnreadHandoffEntry[] {
  const file = handoffPath(userDataDir, ownerId);
  let raw: string | null = null;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    raw = null;
  }
  try {
    removeHandoff(file);
  } catch {
    return [];
  }
  try {
    const parsed = raw ? JSON.parse(raw) as { version?: unknown; entries?: unknown } : null;
    if (parsed?.version !== HANDOFF_VERSION || !Array.isArray(parsed.entries)) return [];
    return parsed.entries.filter((entry) => isValidEntry(entry, now)).slice(0, HANDOFF_MAX_ENTRIES)
      .map(({ sessionId, completionToken, completedAt }) => ({ sessionId, completionToken, completedAt }));
  } catch {
    return [];
  }
}
