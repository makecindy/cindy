import { and, eq } from 'drizzle-orm';
import { auditRegisteredWorktrees } from './recycleMaintenance';

import { hasLiveSessionReference, pathKey } from './liveSessionRefs';
import { removeWorktreeForSession } from './WorktreeManager';
import * as store from './worktreeStore';
import { getDbClient } from '../localDb/client/current';
import type { DbClient } from '../localDb/client/DbClient';
import { schedules, sessions } from '../localDb/schema';
import { isSessionWorktreeRecyclable } from '../localDb/worker/worktreeReferences';
import { createLogger } from '../logger';

const log = createLogger('sessionRemovalRecycle');

export interface RecycleWorktreeForRemovedSessionOptions {
  db?: DbClient['drizzle'];
  isOwnerCurrent?: () => boolean;
  scanOwners?: boolean;
  isSessionRuntimeAlive?: (sessionId: string) => boolean | undefined;
  recycleOwner?: (sessionId: string) => Promise<void>;
}

export function hasRegisteredWorktreeForSession(sessionId: string): boolean {
  return store.get(sessionId) !== null;
}

export async function recycleWorktreeForRemovedSession(
  sessionId: string,
  options: RecycleWorktreeForRemovedSessionOptions = {},
): Promise<void> {
  try {
    await recycleOwnWorktreeForRemovedSession(sessionId, options);
  } finally {
    if (options.scanOwners !== false) {
      const ownerSessionIds = await findOwningWorktreeSessionIds(sessionId);
      for (const ownerSessionId of ownerSessionIds) {
        if (options.recycleOwner) {
          await options.recycleOwner(ownerSessionId);
        } else {
          log.warn(
            `[sessionRemovalRecycle] preserving owner ${ownerSessionId}: no runtime-close callback`,
          );
        }
      }
    }
  }
}

async function recycleOwnWorktreeForRemovedSession(
  sessionId: string,
  options: Pick<RecycleWorktreeForRemovedSessionOptions, 'db' | 'isOwnerCurrent' | 'isSessionRuntimeAlive'>,
): Promise<void> {
  const meta = store.get(sessionId);
  if (!meta) return;
  if (meta.ephemeral) {
    log.debug(
      `[sessionRemovalRecycle] skip ephemeral worktree for session ${sessionId} (pool-managed)`,
    );
    return;
  }
  const db = options.db ?? getDbClient().drizzle;
  const isOwnerCurrent = options.isOwnerCurrent ?? (() => true);
  if (!isOwnerCurrent()) return;
  const removable = await isSessionStillRemovable(sessionId, db);
  if (!removable) {
    log.info(
      `[sessionRemovalRecycle] skip worktree recycle for session ${sessionId}: session not recyclable`,
    );
    return;
  }
  await removeWorktreeForSession(sessionId, {
    isSessionRuntimeAlive: options.isSessionRuntimeAlive,
    canRemove: async () => {
      if (!isOwnerCurrent()) return false;
      return isSessionStillRemovable(sessionId, db);
    },
  });
}

async function findOwningWorktreeSessionIds(sessionId: string): Promise<string[]> {
  const row = await readSessionRecycleSnapshot(sessionId);
  if (
    !row ||
    !isSessionWorktreeRecyclable({
      status: row.status ?? null,
      source: row.source ?? null,
      hasActiveAutomation: row.hasActiveAutomation,
    })
  )
    return [];

  const sharedPathKeys = new Set<string>();
  const workingDirKey = pathKey(row.workingDir);
  const worktreePathKey = pathKey(row.worktreePath);
  if (workingDirKey) sharedPathKeys.add(workingDirKey);
  if (worktreePathKey) sharedPathKeys.add(worktreePathKey);
  if (sharedPathKeys.size === 0) return [];

  return store
    .getAll()
    .filter(
      (owner) =>
        !owner.ephemeral &&
        owner.sessionId !== sessionId &&
        hasLiveSessionReference(owner, sharedPathKeys),
    )
    .map((owner) => owner.sessionId);
}

interface SessionRecycleSnapshot {
  status: string | null | undefined;
  source: string | null | undefined;
  workingDir: string | null;
  worktreePath: string | null;
  hasActiveAutomation: boolean;
}

function collectErrorMessages(err: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let cursor: unknown = err;
  while (cursor !== null && cursor !== undefined && !seen.has(cursor)) {
    seen.add(cursor);
    if (cursor instanceof Error) {
      if (cursor.message) parts.push(cursor.message);
      cursor = (cursor as { cause?: unknown }).cause;
    } else if (typeof cursor === 'object' && 'message' in cursor) {
      const msg = (cursor as { message?: unknown }).message;
      if (typeof msg === 'string' && msg) parts.push(msg);
      cursor = (cursor as { cause?: unknown }).cause;
    } else {
      parts.push(String(cursor));
      break;
    }
  }
  return parts.join('\n');
}

export async function hasActiveBoundAutomationForSession(
  sessionId: string,
  db: DbClient['drizzle'] = getDbClient().drizzle,
): Promise<boolean> {
  try {
    const [row] = await db
      .select({ id: schedules.id })
      .from(schedules)
      .where(and(eq(schedules.targetSessionId, sessionId), eq(schedules.status, 'active')))
      .limit(1);
    return typeof row?.id === 'string' && row.id.length > 0;
  } catch (err) {
    const message = collectErrorMessages(err);
    if (/no such table:\s*schedules/i.test(message)) return false;
    log.warn(
      `[sessionRemovalRecycle] active automation lookup failed for ${sessionId}; preserving worktree`,
      message,
    );
    return true;
  }
}

async function readSessionRecycleSnapshot(
  sessionId: string,
): Promise<SessionRecycleSnapshot | null> {
  try {
    const db = getDbClient().drizzle;
    const [row] = await db
      .select({
        status: sessions.status,
        source: sessions.source,
        workingDir: sessions.workingDir,
        worktreePath: sessions.worktreePath,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId));
    if (!row) return null;
    const hasActiveAutomation =
      row.status === 'archived' && row.source !== 'bot'
        ? await hasActiveBoundAutomationForSession(sessionId, db)
        : false;
    return { ...row, hasActiveAutomation };
  } catch (err) {
    log.warn(
      `[sessionRemovalRecycle] session recycle snapshot lookup failed for ${sessionId}; preserving worktree`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

export async function isSessionStillRemovable(
  sessionId: string,
  db: DbClient['drizzle'] = getDbClient().drizzle,
): Promise<boolean> {
  const status = await readCurrentSessionStatus(sessionId, db);
  if (status === 'deleted') return true;
  if (status !== 'archived') return false;
  return !(await hasActiveBoundAutomationForSession(sessionId, db));
}

async function readCurrentSessionStatus(
  sessionId: string,
  db: DbClient['drizzle'],
): Promise<string | null> {
  try {
    const [row] = await db
      .select({ status: sessions.status, source: sessions.source })
      .from(sessions)
      .where(eq(sessions.id, sessionId));
    if (row?.source === 'bot') return null;
    return row?.status ?? null;
  } catch (err) {
    log.warn(
      `[sessionRemovalRecycle] session status lookup failed for ${sessionId}; preserving worktree`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

export async function reconcileWorktreesForDeletedSessions(): Promise<void> {
  await auditRegisteredWorktrees();
}
