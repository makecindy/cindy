import { and, eq, inArray, ne } from 'drizzle-orm';

import { pruneSessionContextWindowBudget } from './session-context-budget-store.js';

import { getDbClient } from '../localDb/client/current.js';
import { captureNativeHistoryBackupCleanup } from '../remote-agent/controller/nativeHistoryBackup.js';
import { OwnerSessionStorage } from '../localDb/sessionStorageAdapter.js';
import { sessions } from '../localDb/schema.js';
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

export async function readSessionExtraDirsFromDb(id: string): Promise<string[]> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ extraDirs: sessions.extraDirs })
    .from(sessions)
    .where(eq(sessions.id, id))
    .limit(1);
  const raw = rows[0]?.extraDirs;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
      return parsed;
    }
  } catch {
  }
  return [];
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
