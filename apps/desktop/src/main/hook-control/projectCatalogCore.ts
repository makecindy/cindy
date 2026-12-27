import path from 'node:path';
import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { desc } from 'drizzle-orm';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { tryGetDbClient } from '../localDb/client/current.js';
import { listProjectAliases } from '../localDb/ipc/projectAliasesCore.js';
import { projectAliases, recentWorkdirs } from '../localDb/schema.js';
import { projectKeyComparisonKey } from '../../shared/projectKeys.js';
import type { ProjectCatalogSnapshot } from './projectWorkspaceSync.js';

const identity = (directory: string): string | null =>
  projectKeyComparisonKey(`local:${directory}`, process.platform);

export async function readImProjectCatalog(readHiddenProjects: () => readonly string[]): Promise<ProjectCatalogSnapshot | null> {
  const client = tryGetDbClient();
  if (!client || isAppSessionBoundaryPending()) return null;
  const owner = getActiveDataOwnerPushStamp();
  const isCurrent = (): boolean => {
    const current = getActiveDataOwnerPushStamp();
    return (
      !isAppSessionBoundaryPending() &&
      tryGetDbClient() === client &&
      current.dataOwnerId === owner.dataOwnerId &&
      current.ownerGeneration === owner.ownerGeneration
    );
  };
  const [rows, aliases] = await Promise.all([
    client.drizzle
      .select({ path: recentWorkdirs.path, lastUsedAt: recentWorkdirs.lastUsedAt })
      .from(recentWorkdirs)
      .orderBy(desc(recentWorkdirs.lastUsedAt)),
    listProjectAliases(client),
  ]);
  if (!isCurrent()) return null;
  return projectCatalog(rows, aliases, readHiddenProjects(), isCurrent);
}

export function readImProjectCatalogInTransaction(member: Database.Database, hiddenProjects: readonly string[]) {
  const db = drizzle(member);
  const rows = db.select().from(recentWorkdirs).orderBy(desc(recentWorkdirs.lastUsedAt)).all();
  const aliases = db.select().from(projectAliases).orderBy(desc(projectAliases.updatedAt)).all();
  return projectCatalog(rows, aliases, hiddenProjects, () => true);
}

export function withoutRemovedProjects(
  catalog: ProjectCatalogSnapshot,
  removedProjects: Readonly<Record<string, string>>,
): ProjectCatalogSnapshot {
  const removed = new Set(Object.values(removedProjects).map(identity));
  if (removed.size === 0) return catalog;
  return {
    ...catalog,
    projects: catalog.projects.filter((project) => !removed.has(identity(project.path))),
    isRemoved: (directory) => removed.has(identity(directory)) || catalog.isRemoved(directory),
  };
}

function projectCatalog(rows: { path: string; lastUsedAt: number }[], aliases: { projectKey: string; alias: string }[],
  hiddenProjects: readonly string[], isCurrent: () => boolean): ProjectCatalogSnapshot {
  const hidden = new Set(
    hiddenProjects.map((key) =>
      projectKeyComparisonKey(key, process.platform),
    ),
  );
  const names = new Map<string | null, string>();
  for (const row of aliases) {
    const key = projectKeyComparisonKey(row.projectKey, process.platform);
    if (!names.has(key)) names.set(key, row.alias);
  }
  const projects = rows
    .filter((row) => !hidden.has(identity(row.path)))
    .map((row) => ({
      path: row.path,
      name: names.get(identity(row.path)) ?? (path.basename(row.path) || row.path),
      lastUsedAtMs: row.lastUsedAt,
    }));
  const registered = new Set(rows.map((row) => identity(row.path)));
  return {
    projects,
    isCurrent,
    isRemoved: (directory) => hidden.has(identity(directory)),
    isRegistered: (directory) => registered.has(identity(directory)),
  };
}
