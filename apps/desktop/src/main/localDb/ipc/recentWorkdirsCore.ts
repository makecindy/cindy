import { readRelocationSettingsKeys } from '../../projectRelocationSettings.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../../appSessionState.js';
import { withCrossProcessLock } from '../../device-link/crossProcessLock.js';
import { lstat, mkdir, realpath, stat } from 'node:fs/promises';

import { and, desc, eq, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';

import type { DbClient } from '../client/DbClient.js';
import { drizzleForWrite } from '../client/drizzleProxy.js';
import { getDbClient } from '../client/current';
import { recentWorkdirs, sessions } from '../schema';
import { createLogger } from '../../logger';
import { getManagedWorktreeBasePath } from '../../../shared/managedWorktreePaths';
import { normalizeWorkingDirForGrouping } from '../../../shared/workingDir';
import { emitProjectCatalogChanged, emitLocalProjectRelocated } from '../../projectCatalogEvents';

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
    const current = await lstat(dir, { bigint: true }).catch(() => null);
    const observed = current?.isDirectory() ? [current.dev, current.ino, current.birthtimeNs].join(':') : null;
    const rows = await drizzleForWrite(client, preSend).update(recentWorkdirs)
      .set({
        lastUsedAt: sql`MAX(${recentWorkdirs.lastUsedAt}, ${at})`,
        ...(observed && { directoryIdentity: sql`CASE WHEN ${recentWorkdirs.directoryIdentity} = ${observed} THEN ${recentWorkdirs.directoryIdentity} END` }),
      })
      .where(isCaseInsensitiveWindowsPath(dir, platform)
        ? sql`lower(${recentWorkdirs.path}) = lower(${dir})` : eq(recentWorkdirs.path, dir))
      .returning({ path: recentWorkdirs.path });
    if (rows.length) emitProjectCatalogChanged();
    return rows.length > 0;
  } catch (error) {
    log.warn('Could not update project usage', { error: String(error) });
    return false;
  }
}

export async function upsertRecentWorkdir(
  path: string | null | undefined,
  atMs: number = Date.now(),
  localPlatform: NodeJS.Platform = process.platform,
  client?: DbClient,
  preSend?: () => void,
  lockedSettings?: { originalKeys: string[] | null; registrationAlias?: string },
): Promise<boolean> {
  const normalized = normalizeRecentWorkdirPath(path, localPlatform);
  if (!normalized) return false;
  try {
    const targetClient = client ?? getDbClient();
    const entry = await lstat(normalized, { bigint: true }).catch(() => null);
    if (entry?.isDirectory() && entry.dev > 0n && entry.ino > 0n && entry.birthtimeNs > 0n &&
      normalizeRecentWorkdirPath(await realpath(normalized).catch(() => null)) === normalized) {
      const owner = activeOwnerScopeKey();
      const register = () => {
        if (activeOwnerScopeKey() !== owner) throw new Error('Project account changed');
        const currentKeys = readRelocationSettingsKeys();
        const configuredKeys = currentKeys && lockedSettings?.originalKeys !== null
          ? [...currentKeys, ...(lockedSettings?.originalKeys ?? [])] : null;
        return targetClient.tx('recentWorkdirs.registerDirectory', {
          path: normalized, lastUsedAt: atMs, identity: [entry.dev, entry.ino, entry.birthtimeNs].join(':'),
          foldCase: isCaseInsensitiveWindowsPath(normalized, localPlatform), configuredKeys,
          registrationAlias: lockedSettings?.registrationAlias,
        }, undefined, preSend);
      };
      if (!lockedSettings) await mkdir(ownerScopedUserDataPath(), { recursive: true, mode: 0o700 });
      const sessionIds = lockedSettings ? await register() : await withCrossProcessLock(
        ownerScopedUserDataPath('project-info-write.lock'), { label: 'project-info', waitMs: 12_000 },
        async status => {
          if (!status.held) throw new Error('Project settings are busy');
          return register();
        },
      );
      if (sessionIds) {
        try {
          emitLocalProjectRelocated(targetClient, normalized, sessionIds);
        } catch (error) {
          log.warn('Could not refresh relocated project', { error: String(error) });
        }
      }
      emitProjectCatalogChanged();
      return true;
    }
    if (isCaseInsensitiveWindowsPath(normalized, localPlatform)) {
      const input = {
        path: normalized,
        lastUsedAt: atMs,
      };
      if (preSend) await targetClient.tx('recentWorkdirs.mergeWindowsIdentity', input, undefined, preSend);
      else await targetClient.tx('recentWorkdirs.mergeWindowsIdentity', input);
      emitProjectCatalogChanged();
      return true;
    }

    const db = drizzleForWrite(targetClient, preSend);
    await db
      .insert(recentWorkdirs)
      .values({ path: normalized, lastUsedAt: atMs })
      .onConflictDoUpdate({
        target: recentWorkdirs.path,
        set: { lastUsedAt: sql`MAX(${recentWorkdirs.lastUsedAt}, ${atMs})`, directoryIdentity: null },
      });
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

async function dirExists(path: string): Promise<boolean> {
  try {
    return (await stat(path, { bigint: true })).isDirectory();
  } catch {
    return false;
  }
}

function recentWorkdirProjectIdentity(path: string, localPlatform: NodeJS.Platform): string | null {
  const grouped = normalizeWorkingDirForGrouping(path);
  if (!grouped) return null;
  return isCaseInsensitiveWindowsPath(grouped, localPlatform) ? grouped.toLowerCase() : grouped;
}

export async function listRecentWorkdirs(client: DbClient = getDbClient()) {
  const db = client.drizzle;
  const rows = await db.select({ path: recentWorkdirs.path, lastUsedAt: recentWorkdirs.lastUsedAt })
    .from(recentWorkdirs).orderBy(desc(recentWorkdirs.lastUsedAt));
  const sessionRows = await db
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
      ),
    );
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
  const exists = await Promise.all(rows.map((r) => dirExists(r.path)));
  return rows.map((r, i) => {
    const identity = recentWorkdirProjectIdentity(r.path, process.platform);
    return {
      path: r.path,
      lastUsedAt: new Date(r.lastUsedAt).toISOString(),
      exists: exists[i],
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

export async function removeRecentWorkdir(
  rawPath: string,
  localPlatform: NodeJS.Platform = process.platform,
  preSend?: () => void,
  capturedClient?: DbClient,
): Promise<{ deleted: boolean; normalizedPath: string }> {
  const normalized = normalizeRecentWorkdirPath(rawPath, localPlatform);
  if (!normalized) return { deleted: false, normalizedPath: rawPath };
  const client = capturedClient ?? getDbClient();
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
}

export async function listRegisteredProjectPaths(
  client: DbClient = getDbClient(),
): Promise<string[]> {
  const rows = await client.drizzle
    .select({ path: recentWorkdirs.path })
    .from(recentWorkdirs)
    .orderBy(desc(recentWorkdirs.lastUsedAt));
  return rows.map((row) => row.path);
}
