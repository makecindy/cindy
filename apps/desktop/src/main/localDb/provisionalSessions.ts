import fs from 'node:fs';
import path from 'node:path';

import { and, eq, isNull, notExists } from 'drizzle-orm';

import { createLogger } from '../logger.js';
import { getCurrentDbClientSnapshot, getDbClient } from './client/current.js';
import { messages, sessions } from './schema.js';

const log = createLogger('provisional-sessions');

const FILE_NAME = 'provisional-sessions.json';
const FOREIGN_ENTRY_TTL_MS = 7 * 24 * 60 * 60_000;

interface Entry {
  id: string;
  createdAt: number;
  managedDir?: string;
}

let resolveFileDir: (() => string) | null = null;
let onLeftoverSwept: ((sessionId: string) => void) | null = null;
const live = new Map<string, Entry & { owner: object | null }>();
let leftovers: Entry[] | null = null;
const sweeps = new WeakMap<object, Promise<string[]>>();

export function configureProvisionalSessions(
  userDataDir: string | (() => string),
  opts: { onSwept?: (sessionId: string) => void } = {},
): void {
  resolveFileDir = typeof userDataDir === 'string' ? () => userDataDir : userDataDir;
  onLeftoverSwept = opts.onSwept ?? null;
}

function filePath(): string | null {
  try {
    return resolveFileDir ? path.join(resolveFileDir(), FILE_NAME) : null;
  } catch {
    return null;
  }
}

function loadLeftovers(): Entry[] {
  if (leftovers) return leftovers;
  leftovers = [];
  const file = filePath();
  if (!file) return leftovers;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { entries?: unknown };
    if (Array.isArray(parsed.entries)) {
      for (const item of parsed.entries) {
        const entry = item as Partial<Entry>;
        if (typeof entry.id === 'string' && entry.id && typeof entry.createdAt === 'number') {
          leftovers.push({
            id: entry.id,
            createdAt: entry.createdAt,
            ...(typeof entry.managedDir === 'string' ? { managedDir: entry.managedDir } : {}),
          });
        }
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('provisional session file unreadable', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return leftovers;
}

function persist(): void {
  const file = filePath();
  if (!file) return;
  const entries = [
    ...loadLeftovers(),
    ...[...live.values()].map(({ id, createdAt, managedDir }) => ({
      id,
      createdAt,
      ...(managedDir ? { managedDir } : {}),
    })),
  ];
  try {
    if (entries.length === 0) {
      fs.rmSync(file, { force: true });
      return;
    }
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries }));
    fs.renameSync(tmp, file);
  } catch (error) {
    log.warn('provisional session file write failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function markProvisionalSession(
  sessionId: string,
  now = Date.now(),
  managedDir?: string,
): void {
  loadLeftovers();
  live.set(sessionId, {
    id: sessionId,
    createdAt: now,
    owner: getCurrentDbClientSnapshot(),
    ...(managedDir ? { managedDir } : {}),
  });
  persist();
}

export function provisionalManagedDir(sessionId: string): string | undefined {
  return live.get(sessionId)?.managedDir;
}

export function isProvisionalSession(sessionId: string): boolean {
  return live.has(sessionId) || loadLeftovers().some((entry) => entry.id === sessionId);
}

export function listProvisionalSessionIds(): string[] {
  return [...live.keys(), ...loadLeftovers().map((entry) => entry.id)];
}

export function claimOwnedProvisionalSession(sessionId: string): 'owned' | 'foreign' | 'none' {
  const entry = live.get(sessionId);
  if (!entry) return 'none';
  if (entry.owner === getCurrentDbClientSnapshot()) return 'owned';
  live.delete(sessionId);
  loadLeftovers().push({
    id: entry.id,
    createdAt: entry.createdAt,
    ...(entry.managedDir ? { managedDir: entry.managedDir } : {}),
  });
  persist();
  return 'foreign';
}

export function forgetProvisionalSession(sessionId: string): boolean {
  if (!live.delete(sessionId)) return false;
  persist();
  return true;
}

export async function deleteUnsentSessionRow(
  sessionId: string,
  db = getDbClient().drizzle,
  assertCurrent?: () => void,
  canDelete?: () => boolean,
): Promise<{ workspaceKind: string | null; workingDir: string | null } | null> {
  assertCurrent?.();
  if (canDelete && !canDelete()) return null;
  const [row] = await db
    .select({
      workspaceKind: sessions.workspaceKind,
      workingDir: sessions.workingDir,
      userSendAt: sessions.userSendAt,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!row || row.userSendAt != null) return null;
  assertCurrent?.();
  if (canDelete && !canDelete()) return null;
  const deleted = await db.delete(sessions).where(and(
    eq(sessions.id, sessionId),
    isNull(sessions.userSendAt),
    notExists(db.select({ id: messages.id }).from(messages).where(eq(messages.sessionId, sessionId))),
  )).run();
  if (deleted.changes === 0) return null;
  return { workspaceKind: row.workspaceKind ?? null, workingDir: row.workingDir ?? null };
}

export function removeEmptyDialogueDir(sessionId: string, managedDir: string | undefined): void {
  if (!managedDir || path.basename(managedDir) !== sessionId) return;
  const workingDir = managedDir;
  try {
    fs.rmdirSync(workingDir);
  } catch {
  }
}

export async function sweepLeftoverProvisionalSessions(now = Date.now()): Promise<string[]> {
  const owner = getCurrentDbClientSnapshot();
  if (!owner) return [];
  let run = sweeps.get(owner);
  if (!run) {
    run = sweepOwner(owner, now);
    sweeps.set(owner, run);
  }
  return run;
}

async function sweepOwner(owner: object, now: number): Promise<string[]> {
  const pending = [...loadLeftovers()];
  if (pending.length === 0) return [];
  const db = getDbClient().drizzle;
  const keep: Entry[] = [];
  const removed: string[] = [];
  for (const [index, entry] of pending.entries()) {
    if (getCurrentDbClientSnapshot() !== owner) {
      keep.push(...pending.slice(index));
      break;
    }
    try {
      const [row] = await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.id, entry.id))
        .limit(1);
      if (!row) {
        if (now - entry.createdAt < FOREIGN_ENTRY_TTL_MS) keep.push(entry);
        continue;
      }
      if (getCurrentDbClientSnapshot() !== owner) {
        keep.push(...pending.slice(index));
        break;
      }
      const deleted = await deleteUnsentSessionRow(entry.id, db);
      if (deleted) {
        removed.push(entry.id);
        onLeftoverSwept?.(entry.id);
        removeEmptyDialogueDir(entry.id, entry.managedDir);
      }
      log.info('provisional session leftover swept', { sessionId: entry.id, deleted: !!deleted });
    } catch (error) {
      keep.push(entry);
      log.warn('provisional session leftover sweep failed', {
        sessionId: entry.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const parked = loadLeftovers().filter((entry) => !pending.includes(entry));
  leftovers = [...keep, ...parked];
  persist();
  return removed;
}

export function resetProvisionalSessionsForTest(): void {
  resolveFileDir = null;
  onLeftoverSwept = null;
  live.clear();
  leftovers = null;
}
