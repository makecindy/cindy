import path from 'node:path';
import { desc } from 'drizzle-orm';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { tryGetDbClient } from '../localDb/client/current.js';
import { listProjectAliases } from '../localDb/ipc/projectAliasesCore.js';
import { recentWorkdirs } from '../localDb/schema.js';
import { projectKeyComparisonKey } from '../../shared/projectKeys.js';
import type { ProjectCatalogSnapshot } from './projectWorkspaceSync.js';

const identity = (directory: string): string | null =>
  projectKeyComparisonKey(`local:${directory}`, process.platform);

/** 读当前账号的侧栏本机项目(最近使用在前); 存储没就绪或账号正在切换时返回 null。 */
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
  const hidden = new Set(
    readHiddenProjects().map((key) =>
      projectKeyComparisonKey(key, process.platform),
    ),
  );
  const names = new Map<string | null, string>();
  // 名字按新到旧返回; 同一项目留最新的一个(与 list_projects 相同)。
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
  return { projects, isCurrent, isRemoved: (directory) => hidden.has(identity(directory)) };
}
