import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import { forgetProjectRoot, forgetProjectRootIdentity, recordProjectRoot, withProjectRootLock, withProjectRootPublication } from '../../projectDirectoryStore.js';
import { stat } from 'node:fs/promises';
import type Database from 'better-sqlite3';
import { tx as runMemberTransaction } from '../worker/opHandlers/tx.js';

import { and, desc, eq, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';

import { getDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import type { WorkdirReadStage } from '../../device-link/remoteInvokeTiming.js';
import type { DbClient } from '../client/DbClient.js';
import { drizzleForWrite } from '../client/drizzleProxy.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, peekCommittedAppSession } from '../../appSessionState.js';
import { getDbClient, getCurrentDbClientSnapshot } from '../client/current';
import { recentWorkdirs, sessions } from '../schema';
import { createLogger } from '../../logger';
import { getManagedWorktreeBasePath } from '../../../shared/managedWorktreePaths';
import { normalizeWorkingDirForGrouping } from '../../../shared/workingDir';
import { emitProjectCatalogChanged } from '../../projectCatalogEvents';
import { loadSidebarSettingsSnapshot } from '../../sidebarSettingsStoreCore.js';
import { projectKeyComparisonKey } from '../../../shared/projectKeys.js';

const log = createLogger('recentWorkdirs');

export function normalizeRecentWorkdirPath(
  raw: string | null | undefined,
  localPlatform: NodeJS.Platform = process.platform,
): string | null {
  void localPlatform;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  let s = trimmed.replace(/\\/g, '/');
  while (s.length > 1 && s.endsWith('/')) {
    if (/^[A-Za-z]:\/$/.test(s)) break;
    s = s.slice(0, -1);
  }
  if (getManagedWorktreeBasePath(s) != null) return null;
  return s;
}

function isCaseInsensitiveWindowsPath(path: string, localPlatform: NodeJS.Platform): boolean {
  return localPlatform === 'win32' && (/^[A-Za-z]:\//.test(path) || path.startsWith('//'));
}

export async function touchRecentWorkdir(raw: string | null | undefined, at = Date.now(),
  platform: NodeJS.Platform = process.platform, client: DbClient = getDbClient(), preSend?: () => void): Promise<boolean> {
  const dir = normalizeRecentWorkdirPath(raw, platform);
  if (!dir) return false;
  try {
    const update = drizzleForWrite(client, preSend).update(recentWorkdirs)
      .set({ lastUsedAt: sql`MAX(${recentWorkdirs.lastUsedAt}, ${at})` })
      .where(isCaseInsensitiveWindowsPath(dir, platform)
        ? sql`lower(${recentWorkdirs.path}) = lower(${dir})` : eq(recentWorkdirs.path, dir))
      .returning({ path: recentWorkdirs.path });
    preSend?.();
    const rows = await update.all();
    if (rows.length) emitProjectCatalogChanged();
    return rows.length > 0;
  } catch (error) {
    log.warn('Could not update project usage', { error: String(error) });
    return false;
  }
}

function projectOwnerCheck(client: DbClient, preSend?: () => void) {
  const snapshot = getCurrentDbClientSnapshot();
  return () => {
    preSend?.();
    if (!snapshot || snapshot.client !== client || getCurrentDbClientSnapshot() !== snapshot || isAppSessionBoundaryPending()
      || getActiveDataOwnerPushStamp().dataOwnerId !== snapshot.userId) throw new Error('Account database changed');
  };
}

export async function upsertRecentWorkdir(
  path: string | null | undefined,
  atMs: number = Date.now(),
  localPlatform: NodeJS.Platform = process.platform,
  client?: DbClient,
  preSend?: () => void,
  onWriteDispatched?: () => void,
  settlement?: {
    directories: string[];
    publish(commit: (finish: (db: Database.Database) => void) => void): Promise<void>;
  },
): Promise<boolean> {
  const normalized = normalizeRecentWorkdirPath(path, localPlatform);
  if (!normalized) return false;
  try {
    const targetClient = client ?? getDbClient();
    const markDispatched = () => {
      onWriteDispatched?.();
      onWriteDispatched = undefined;
    };
    const beforeSql = onWriteDispatched ? () => { preSend?.(); markDispatched(); } : preSend;
    const write = async () => {
      if (isCaseInsensitiveWindowsPath(normalized, localPlatform)) {
        const input = {
          path: normalized,
          lastUsedAt: atMs,
        };
        if (beforeSql) await targetClient.tx('recentWorkdirs.mergeWindowsIdentity', input, undefined, beforeSql);
        else await targetClient.tx('recentWorkdirs.mergeWindowsIdentity', input);
      } else {
        const db = drizzleForWrite(targetClient, beforeSql);
        const insert = db
          .insert(recentWorkdirs)
          .values({ path: normalized, lastUsedAt: atMs })
          .onConflictDoUpdate({
            target: recentWorkdirs.path,
            set: { lastUsedAt: sql`MAX(${recentWorkdirs.lastUsedAt}, ${atMs})` },
          });
        if (onWriteDispatched && !targetClient.drizzleWithPreSend) {
          beforeSql?.();
          await insert.run();
        } else await insert;
      }
    };
    if (settlement) {
      if (!preSend) throw new Error('Missing registration admission');
      const check = projectOwnerCheck(targetClient, preSend);
      await withProjectRootLock(check, async () => {
        const directories = new Set([normalized, ...settlement.directories]);
        const roots: Awaited<ReturnType<typeof captureProjectRoot>>[] = [];
        for (const dir of directories) {
          check();
          if (normalizeRecentWorkdirPath(dir, localPlatform) !== dir) throw new Error('Invalid project directory');
          if (!await hasRecentWorkdir(dir, targetClient)) roots.push(await captureProjectRoot(dir));
        }
        await withProjectRootPublication(roots, check, async settleRoots => {
          let committed = false;
          await settlement.publish(finish => {
            check();
            if (committed || !targetClient.withMemberDatabase) throw new Error('Project transaction unavailable');
            const withDb = targetClient.withMemberDatabase.bind(targetClient);
            settleRoots(publish => withDb(db => db.transaction(() => {
              for (const dir of directories) {
                if (isCaseInsensitiveWindowsPath(dir, localPlatform)) {
                  runMemberTransaction(db, { name: 'recentWorkdirs.mergeWindowsIdentity', args: { path: dir, lastUsedAt: atMs } });
                } else {
                  db.prepare('INSERT INTO recent_workdirs(path,last_used_at) VALUES (?,?) ON CONFLICT(path) DO UPDATE SET last_used_at=MAX(last_used_at,excluded.last_used_at)').run(dir, atMs);
                }
              }
              check();
              finish(db);
              publish();
            }).immediate()));
            committed = true;
          });
          if (!committed) throw new Error('Project transaction was not committed');
        });
      });
      try { check(); } catch { return true; }
    } else if (peekCommittedAppSession()?.dataOwnerId) {
      const check = projectOwnerCheck(targetClient, preSend);
      await withProjectRootLock(check, async () => {
        const existing = await hasRecentWorkdir(normalized, targetClient);
        const root = existing ? null : await captureProjectRoot(normalized).catch(() => null);
        const recorded = root ? await recordProjectRoot(root, check, onWriteDispatched && markDispatched) : false;
        try {
          check();
          await write();
        } catch (error) {
          if (recorded) await forgetProjectRootIdentity(normalized, check);
          throw error;
        }
      });
    } else await write();
    emitProjectCatalogChanged();
    return true;
  } catch (err) {
    log.warn('[localDb] upsertRecentWorkdir failed', {
      path: normalized,
      error: err instanceof Error ? err.message : String(err),
      cause: err instanceof Error && err.cause instanceof Error ? err.cause.message : undefined,
    });
    return false;
  }
}

export async function dirExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function recentWorkdirProjectIdentity(path: string, localPlatform: NodeJS.Platform): string | null {
  const grouped = normalizeWorkingDirForGrouping(path);
  if (!grouped) return null;
  return isCaseInsensitiveWindowsPath(grouped, localPlatform) ? grouped.toLowerCase() : grouped;
}

export async function listRecentWorkdirs(client: DbClient = getDbClient(), hiddenKeys: readonly string[] = loadSidebarSettingsSnapshot().hiddenProjectKeys) {
  const hiddenProjects = new Set(hiddenKeys
    .map(key => projectKeyComparisonKey(key, process.platform)));
  const db = client.drizzle;
  const timing = getDeviceLinkInvokeContext()?.workdirTiming;
  const measure = <T>(stage: WorkdirReadStage, read: () => Promise<T>) =>
    timing ? timing.measure(stage, read) : read();
  const rows = await measure('workdirRows', () =>
    db.select().from(recentWorkdirs).orderBy(desc(recentWorkdirs.lastUsedAt)));
  const sessionRows = await measure('workdirSessions', () => db
    .selectDistinct({
      workingDir: sessions.workingDir,
      projectDir: sessions.projectDir,
      agentKind: sessions.agentKind,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.workspaceKind, 'project'),
        isNull(sessions.remoteHostId),
        isNotNull(sessions.workingDir),
        or(isNull(sessions.orcaRole), ne(sessions.orcaRole, 'worker')),
        isNull(sessions.orcaRemoteLead),
      ),
    ));
  const knownKindsByPath = new Map<string, Set<string>>();
  for (const session of sessionRows) {
    if (!session.workingDir) continue;
    const identity = recentWorkdirProjectIdentity(
      session.projectDir ?? session.workingDir,
      process.platform,
    );
    if (!identity) continue;
    const kinds = knownKindsByPath.get(identity) ?? new Set<string>();
    kinds.add(session.agentKind ?? 'cc');
    knownKindsByPath.set(identity, kinds);
  }
  const exists = await measure('workdirStat', () => Promise.all(rows.map((r) => dirExists(r.path))));
  return rows.map((r, i) => {
    const identity = recentWorkdirProjectIdentity(r.path, process.platform);
    return {
      path: r.path,
      lastUsedAt: new Date(r.lastUsedAt).toISOString(),
      exists: exists[i],
      ...(hiddenProjects.has(projectKeyComparisonKey(`local:${r.path}`, process.platform))
        ? { hidden: true as const } : {}),
      knownAgentKinds: Array.from((identity && knownKindsByPath.get(identity)) ?? []).sort(),
    };
  });
}

export async function hasRecentWorkdir(
  rawPath: string,
  client: DbClient = getDbClient(),
): Promise<boolean> {
  const normalized = normalizeRecentWorkdirPath(rawPath);
  if (!normalized || normalized !== rawPath) return false;
  const rows = await client.drizzle
    .select({ path: recentWorkdirs.path })
    .from(recentWorkdirs)
    .where(
      isCaseInsensitiveWindowsPath(normalized, process.platform)
        ? sql`lower(${recentWorkdirs.path}) = lower(${normalized})`
        : eq(recentWorkdirs.path, normalized),
    )
    .limit(1);
  return rows.length > 0;
}

interface RegistrationGeneration { removal?: { path: string; next: RegistrationGeneration } }
const registrationGenerations = new WeakMap<DbClient, RegistrationGeneration>();

export function registrationGeneration(client: DbClient): RegistrationGeneration {
  const current = registrationGenerations.get(client) ?? {};
  registrationGenerations.set(client, current);
  return current;
}

export async function removeRecentWorkdir(
  rawPath: string,
  localPlatform: NodeJS.Platform = process.platform,
  preSend?: () => void,
  capturedClient?: DbClient,
): Promise<{ deleted: boolean; normalizedPath: string }> {
  const normalized = normalizeRecentWorkdirPath(rawPath, localPlatform);
  if (!normalized) return { deleted: false, normalizedPath: rawPath };
  const client = capturedClient ?? getDbClient();
  const removeRow = async () => {
    if (isCaseInsensitiveWindowsPath(normalized, localPlatform)) {
      const input = { path: normalized };
      const result = preSend
        ? await client.tx('recentWorkdirs.removeWindowsIdentity', input, undefined, preSend)
        : await client.tx('recentWorkdirs.removeWindowsIdentity', input);
      return { deleted: result.changes > 0, normalizedPath: normalized };
    }
    const db = drizzleForWrite(client, preSend);
    const remove = db.delete(recentWorkdirs).where(eq(recentWorkdirs.path, normalized));
    if (!client.drizzleWithPreSend) preSend?.();
    const result = (await remove.run()) as { changes?: number } | undefined;
    return { deleted: (result?.changes ?? 0) > 0, normalizedPath: normalized };
  };
  const removeRegistration = async () => {
    const result = await removeRow();
    if (result.deleted) {
      const next = {};
      registrationGeneration(client).removal = { path: normalized, next };
      registrationGenerations.set(client, next);
    }
    return result;
  };
  if (!peekCommittedAppSession()?.dataOwnerId) return removeRegistration();
  const check = projectOwnerCheck(client, preSend);
  return withProjectRootLock(check, async () => {
    const result = await removeRegistration();
    await forgetProjectRoot(normalized, check);
    return result;
  });
}

export async function listRegisteredProjectPaths(
  client: Pick<DbClient, 'drizzle'> = getDbClient(),
): Promise<string[]> {
  const rows = await client.drizzle
    .select({ path: recentWorkdirs.path })
    .from(recentWorkdirs)
    .orderBy(desc(recentWorkdirs.lastUsedAt));
  return rows.map((row) => row.path);
}
