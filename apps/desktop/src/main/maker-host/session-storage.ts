import { realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import type { AgentDeps } from '@cindy/maker-core';

import { pruneSessionContextWindowBudget } from './session-context-budget-store.js';

import { getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { filterPendingRevokedLibrarySlotsForOwner } from '../cindy-brain/libraryGrantRevocationCore.js';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { getCurrentDbClientSnapshot, getDbClient } from '../localDb/client/current.js';
import { isLibraryExtraDirSlot } from '../maker-ipc/extraDirsValidator.js';
import { captureNativeHistoryBackupCleanup } from '../remote-agent/controller/nativeHistoryBackup.js';
import { OwnerSessionStorage } from '../localDb/sessionStorageAdapter.js';
import { sessionImports, sessions } from '../localDb/schema.js';
import { getUserDataDir } from '../userDataPath.js';
import { DESKTOP_VISIBLE_SESSION_SOURCES } from '../../shared/sessionSource.js';

export class DesktopSessionStorage extends OwnerSessionStorage {
  constructor() {
    super({
      db: getDbClient,
      pruneSessionContextBudget: (sessionId) => {
        pruneSessionContextWindowBudget(sessionId);
      },
    });
  }

  override async update(id: string, patch: Parameters<OwnerSessionStorage['update']>[1], expected?: Parameters<OwnerSessionStorage['update']>[2]) {
    const cleanup = patch.sdkSessionId !== undefined ? captureNativeHistoryBackupCleanup(id) : undefined;
    const result = await super.update(id, patch, expected);
    cleanup?.();
    return result;
  }

  override async compareAndClearSdkSessionId(id: string, expectedSdkSessionId: string, expected?: Parameters<OwnerSessionStorage['update']>[2]) {
    const cleanup = captureNativeHistoryBackupCleanup(id);
    const cleared = await super.compareAndClearSdkSessionId(id, expectedSdkSessionId, expected);
    if (cleared) cleanup();
    return cleared;
  }

  override async delete(id: string) {
    const cleanup = captureNativeHistoryBackupCleanup(id, true);
    await super.delete(id);
    cleanup();
  }
}

export const desktopSessionStorage = new DesktopSessionStorage();

export async function isCurrentCodexImport(
  codexHome: string,
  { sessionId, threadId, providerId, rolloutPath }: Parameters<NonNullable<AgentDeps['isCurrentCodexImport']>>[0],
): Promise<boolean> {
  const owner = getCurrentDbClientSnapshot();
  const session = getActiveAppSession();
  if (!owner || isAppSessionBoundaryPending() || owner.userId !== session.dataOwnerId) return false;
  const current = () => getCurrentDbClientSnapshot() === owner && !isAppSessionBoundaryPending()
    && getActiveAppSession().generation === session.generation;
  const relative = path.relative(codexHome, rolloutPath);
  if (!relative.startsWith(`sessions${path.sep}`)) return false;
  const [record] = await owner.client.drizzle.select({ id: sessions.id }).from(sessions)
    .innerJoin(sessionImports, eq(sessionImports.sessionId, sessions.id))
    .where(and(
      eq(sessions.id, sessionId), eq(sessions.agentKind, 'codex'), eq(sessions.sdkSessionId, threadId),
      ne(sessions.status, 'deleted'), isNull(sessions.hiddenAt),
      eq(sessions.providerId, providerId), isNull(sessions.remoteHostId), isNull(sessions.agentDeviceId),
      eq(sessionImports.source, 'codex'), eq(sessionImports.sourceSessionId, threadId),
      eq(sessionImports.mode, 'native'), eq(sessionImports.status, 'ready'),
    )).limit(1);
  if (!record || !current()) return false;
  const [profile, file, stat] = await Promise.all([
    realpath(path.dirname(codexHome)), realpath(rolloutPath), lstat(rolloutPath),
  ]);
  return current() && stat.isFile() && stat.nlink === 1
    && path.relative(path.join(profile, path.basename(codexHome), relative), file) === '';
}

export async function markSessionUsedProjectContext(id: string): Promise<void> {
  const db = getDbClient().drizzle;
  await db.update(sessions).set({ usedProjectContext: true }).where(eq(sessions.id, id));
}

export async function readCodexHistoryHasProductPrompt(id: string): Promise<boolean | undefined> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ value: sessions.codexHistoryHasProductPrompt })
    .from(sessions)
    .where(eq(sessions.id, id))
    .limit(1);
  const value = rows[0]?.value;
  return typeof value === 'boolean' ? value : undefined;
}

export async function writeCodexHistoryHasProductPrompt(
  id: string,
  value: boolean,
): Promise<void> {
  const db = getDbClient().drizzle;
  await db
    .update(sessions)
    .set({ codexHistoryHasProductPrompt: value })
    .where(eq(sessions.id, id));
}

export async function listCodexSessionsWithProductPromptMarker(): Promise<string[]> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(
      eq(sessions.agentKind, 'codex'),
      eq(sessions.codexHistoryHasProductPrompt, true),
    ));
  return rows.map((row) => row.id);
}
export async function readSessionWorkingDirFromDb(id: string): Promise<string | null> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ workingDir: sessions.workingDir })
    .from(sessions)
    .where(eq(sessions.id, id))
    .limit(1);
  const raw = rows[0]?.workingDir;
  return typeof raw === 'string' && raw.trim() !== '' ? raw : null;
}

export async function readSessionWorkingDirRow(
  id: string,
): Promise<{ exists: boolean; workingDir: string | null }> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ workingDir: sessions.workingDir })
    .from(sessions)
    .where(eq(sessions.id, id))
    .limit(1);
  const row = rows[0];
  if (!row) return { exists: false, workingDir: null };
  const raw = row.workingDir;
  return {
    exists: true,
    workingDir: typeof raw === 'string' && raw.trim() !== '' ? raw : null,
  };
}

type DbClientSnapshot = ReturnType<typeof getCurrentDbClientSnapshot>;

async function filterPendingRevokedLibrarySlotsForReadOwner(dirs: string[], snapshot: DbClientSnapshot): Promise<string[]> {
  if (!dirs.some(isLibraryExtraDirSlot) || !snapshot?.userId || getCurrentDbClientSnapshot() !== snapshot) return dirs;
  let userDataDir: string;
  try {
    userDataDir = getUserDataDir();
  } catch {
    return dirs;
  }
  try {
    userDataDir = realpathSync.native(userDataDir);
  } catch {
  }
  return filterPendingRevokedLibrarySlotsForOwner(
    dirs,
    ownerScopedPath(userDataDir, snapshot.userId),
    snapshot.userId,
    userDataDir,
  );
}

export async function readSessionExtraDirsFromDb(id: string): Promise<string[]> {
  const owner = getCurrentDbClientSnapshot();
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ extraDirs: sessions.extraDirs })
    .from(sessions)
    .where(eq(sessions.id, id))
    .limit(1);
  const raw = rows[0]?.extraDirs;
  if (!raw) return [];
  let dirs: string[] = [];
  let holdsLibrary = false;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
      holdsLibrary = parsed.some(isLibraryExtraDirSlot);
      dirs = await filterPendingRevokedLibrarySlotsForReadOwner(parsed, owner);
    }
  } catch {
    dirs = [];
  }
  if (holdsLibrary && getCurrentDbClientSnapshot() !== owner) throw new Error('session directories owner changed');
  return dirs;
}

export async function readSessionWritableDirsFromDb(id: string): Promise<string[]> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ writableDirs: sessions.writableDirs })
    .from(sessions)
    .where(eq(sessions.id, id))
    .limit(1);
  const raw = rows[0]?.writableDirs;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) return parsed;
  } catch {
  }
  return [];
}

export async function listVisibleActiveSessionDirectoryGrants(): Promise<Array<{ id: string; extraDirs: string | null }>> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ id: sessions.id, extraDirs: sessions.extraDirs })
    .from(sessions)
    .where(and(
      inArray(sessions.source, DESKTOP_VISIBLE_SESSION_SOURCES),
      eq(sessions.status, 'active'),
      ne(sessions.source, 'review'),
    ));
  return rows;
}
