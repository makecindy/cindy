import { stat } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { teammateFolderName, teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { eq } from 'drizzle-orm';
import { collapseWorktreeDirForGrouping } from '@cindy/maker-shared/worktree-paths';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { tryGetDbClient } from '../localDb/client/current.js';
import { listRecentWorkdirs, listRegisteredProjectPaths } from '../localDb/ipc/recentWorkdirsCore.js';
import { listProjectAliases, upsertProjectAlias } from '../localDb/ipc/projectAliasesCore.js';
import { botSessionLinks, recentWorkdirs, sessions } from '../localDb/schema.js';
import { loadSidebarSettingsSnapshot, setLocalProjectHidden } from '../sidebarSettingsStoreCore.js';
import { projectKeyComparisonKey } from '../../shared/projectKeys.js';
import { workingDirEquals } from '../../shared/workingDir.js';
import type { ProjectsRootState } from '../../shared/projectsRoot.js';
import { readProjectsRootDirectory } from '../projects-root-settings.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  validateLocalProjectDirectory,
  validateExistingLocalProjectDirectory,
} from '../projectDirectoryRoot.js';
import { withLocalProjectContext, type LocalProjectContext } from './localProjectContext.js';

const identity = (directory: string) =>
  projectKeyComparisonKey(`local:${directory}`, process.platform);

async function readSessionPlacement(sessionId: string) {
  const client = tryGetDbClient();
  if (!client || isAppSessionBoundaryPending()) throw new Error('Project storage unavailable');
  const owner = getActiveDataOwnerPushStamp();
  const [row] = await client.drizzle
    .select({
      source: sessions.source,
      projectDir: sessions.projectDir,
      workingDir: sessions.workingDir,
      workspaceKind: sessions.workspaceKind,
      remoteHostId: sessions.remoteHostId,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  let buddyProject: string | null = null;
  const folder = teammateFolderOfProjectPath(row?.workingDir);
  if (row?.source === 'bot' && row.workspaceKind === 'dialogue' && folder) {
    const [link] = await client.drizzle.select({ botId: botSessionLinks.botId, role: botSessionLinks.role })
      .from(botSessionLinks).where(eq(botSessionLinks.sessionId, sessionId)).limit(1);
    if (link && link.role !== 'group' && teammateFolderName(link.botId) === folder)
      buddyProject = row.workingDir;
  }
  const current = getActiveDataOwnerPushStamp();
  if (
    isAppSessionBoundaryPending() ||
    tryGetDbClient() !== client ||
    current.dataOwnerId !== owner.dataOwnerId ||
    current.ownerGeneration !== owner.ownerGeneration
  )
    throw new Error('Active account changed');
  if (!row) throw new Error('Calling task unavailable');
  return {
    projectDir:
      row.workspaceKind === 'dialogue'
        ? null
        : (row.projectDir ??
          (row.workingDir ? collapseWorktreeDirForGrouping(row.workingDir) : null)),
    buddyProject,
    workspaceKind: row.workspaceKind,
    remoteHostId: row.remoteHostId,
  };
}

/** Self-inspection reports the persisted task membership. */
export async function readCurrentSessionProject(sessionId: string) {
  const { projectDir, workspaceKind, remoteHostId } = await readSessionPlacement(sessionId);
  return { projectDir, workspaceKind, remoteHostId };
}

/** Lightweight catalog for repository matching: no task history or aliases are needed. */
export function listVisibleRegisteredProjectPaths() {
  return withLocalProjectContext(undefined, async context => {
    const paths = await listRegisteredProjectPaths(context.client);
    context.assertCurrent();
    const hidden = new Set(loadSidebarSettingsSnapshot().hiddenProjectKeys.map(key => projectKeyComparisonKey(key, process.platform)));
    return { ok: true as const, paths: paths.filter(directory => !hidden.has(identity(directory))) };
  });
}

/** Metadata edits remain usable even when a registered directory is temporarily offline. */
async function requireRegisteredProject(
  context: LocalProjectContext,
  directory: string,
): Promise<string> {
  const rows = await context.client.drizzle
    .select({ path: recentWorkdirs.path })
    .from(recentWorkdirs);
  context.assertCurrent();
  const match = rows.find((row) => identity(row.path) === identity(directory));
  if (!match)
    throwIpcError(
      'NOT_FOUND',
      'Project is not registered. Use list_projects to find it or create_project to add it.',
    );
  return match.path;
}

/**
 * A projectless source has no membership to hand down, so a task that will run inside a
 * visible registered project joins the nearest one. Only catalog entries match: nothing is
 * registered or restored, and removed or unavailable projects are skipped.
 */
async function nearestVisibleProject(
  context: LocalProjectContext,
  workingDir: string,
): Promise<string | null> {
  // Same path shape an explicit project_path accepts; anything else simply has no project.
  if (!path.isAbsolute(workingDir) || workingDir.includes('\0')) return null;
  if (process.platform !== 'win32' && workingDir.includes('\\')) return null;
  const rows = await context.client.drizzle
    .select({ path: recentWorkdirs.path })
    .from(recentWorkdirs);
  context.assertCurrent();
  const hidden = new Set(
    loadSidebarSettingsSnapshot().hiddenProjectKeys.map((key) =>
      projectKeyComparisonKey(key, process.platform),
    ),
  );
  // Walk up the real ancestors and compare exact paths. The grouping identity used elsewhere
  // folds sibling worktrees into their repository, which would place the task in a project
  // that does not contain the directory.
  for (let directory = path.normalize(workingDir); ;) {
    const match = rows.find((row) => workingDirEquals(row.path, directory));
    if (match && !hidden.has(identity(match.path))) {
      // Same availability rules as an explicit project_path; a failing candidate is skipped.
      const checked = await validateExistingLocalProjectDirectory(match.path).catch(() => null);
      context.assertCurrent();
      if (checked?.ok) return match.path;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

/** Selecting a task's project is read-only: never register or restore a directory. */
export async function resolveSessionProject(params: {
  callerSessionId?: string;
  /** undefined inherits the persisted source; null explicitly creates a dialogue. */
  projectDir?: string | null;
  /**
   * Requested execution directory. Only consulted when membership is omitted and the
   * source is projectless; it never overrides an inherited or explicit choice.
   */
  workingDir?: string;
}) {
  return withLocalProjectContext(params.callerSessionId, async (context) => {
    let selected = params.projectDir;
    if (selected === undefined) {
      const source = params.callerSessionId
        ? await readSessionPlacement(params.callerSessionId)
        : { workspaceKind: 'dialogue', projectDir: null, buddyProject: null };
      context.assertCurrent();
      if (source.workspaceKind === 'dialogue') {
        const containing = params.workingDir
          ? await nearestVisibleProject(context, params.workingDir)
          : null;
        if (containing)
          return {
            ok: true as const,
            projectDir: containing,
            projectFromWorkingDir: true as const,
          };
        if (!params.workingDir && source.buddyProject) {
          const home = await nearestVisibleProject(context, source.buddyProject);
          if (home && workingDirEquals(home, source.buddyProject))
            return { ok: true as const, projectDir: home };
        }
        selected = null;
      } else if (source.workspaceKind === 'project' && source.projectDir)
        selected = source.projectDir;
      else
        return {
          ok: false as const,
          errorCode: 'INVALID_ARGS',
          message:
            '无法确定来源任务的项目。请指定已有项目的 project_path，或传 null 创建不绑项目的任务。',
        };
    }
    if (selected === null) return { ok: true as const, projectDir: null };
    return validateTaskProject(context, selected);
  });
}

export async function validateTaskProject(context: LocalProjectContext, selected: string) {
  const directory = validateLocalProjectDirectory(selected);
  if (!directory.ok) return directory;
  const projectDir = await requireRegisteredProject(context, directory.workingDir);
  const hidden = loadSidebarSettingsSnapshot().hiddenProjectKeys.some(
    (key) => projectKeyComparisonKey(key, process.platform) === identity(projectDir),
  );
  if (hidden)
    return {
      ok: false as const,
      errorCode: 'INVALID_ARGS',
      message:
        '项目已移除，请选择 list_projects 中的可见项目；确需恢复时显式调用 create_project。',
    };
  const checked = await validateExistingLocalProjectDirectory(projectDir);
  if (!checked.ok) return checked;
  context.assertCurrent();
  return { ok: true as const, projectDir };
}

/** Preserve a catalog miss before the account wrapper also maps filesystem ENOENT to NOT_FOUND. */
export async function validateGroupProjectDir(dir: string) {
  const checked = await withLocalProjectContext(undefined, async context => {
    try {
      return await validateTaskProject(context, dir);
    } catch (error) {
      if (isIpcError(error) && error.code === 'NOT_FOUND')
        return { ok: false as const, errorCode: 'PROJECT_NOT_REGISTERED', message: '先将这个文件夹添加为项目，再重新选择。' };
      throw error;
    }
  });
  if (checked.ok) return { ok: true as const, dir: checked.projectDir };
  if (checked.errorCode === 'PROJECT_NOT_REGISTERED')
    return { ok: false as const, errorCode: 'PROJECT_NOT_REGISTERED' as const, message: checked.message };
  return { ok: false as const, errorCode: 'INVALID_PARAMS' as const, message: '项目文件夹不可用' };
}

/** Automatic fallback skips missing or hidden projects. Storage and account failures stop the request. */
export async function registeredTaskProject(dir: string): Promise<string | null> {
  const result = await resolveSessionProject({ projectDir: dir });
  if (result.ok) return result.projectDir;
  if (result.errorCode === 'NOT_FOUND' || result.errorCode === 'INVALID_ARGS' || result.errorCode === 'NOT_A_DIRECTORY') return null;
  throw new Error(result.message);
}

// A selected execution folder may belong to an existing project. Selecting it never
// registers a new one. An explicit project must still belong to this account.
export async function projectForNewTask(workingDir?: string, projectDir?: string | null) {
  if (projectDir === null || (!workingDir && projectDir === undefined))
    return { projectDir: null, workspaceKind: 'dialogue' as const };
  const result = await resolveSessionProject({ workingDir, projectDir });
  if (!result.ok) throw new Error(result.message);
  return { projectDir: result.projectDir, workspaceKind: result.projectDir ? 'project' as const : 'dialogue' as const };
}

export { inferProjectsRoot } from '../projectRootInference.js';
import { inferProjectsRoot } from '../projectRootInference.js';

/**
 * Explicit choice first, then visible existing projects, then ~/Projects. Never writes.
 * Callers that already listed the catalog pass it to avoid a second scan.
 */
export async function resolveProjectsRoot(
  client: DbClient,
  catalog?: ReadonlyArray<{ path: string; exists: boolean }>,
): Promise<ProjectsRootState> {
  const setting = readProjectsRootDirectory();
  let root: Omit<ProjectsRootState, 'exists'>;
  if (setting) {
    root = { path: setting, source: 'setting' };
  } else {
    const hidden = new Set(
      loadSidebarSettingsSnapshot().hiddenProjectKeys.map((key) =>
        projectKeyComparisonKey(key, process.platform),
      ),
    );
    const visible = (catalog ?? (await listRecentWorkdirs(client)))
      .filter((row) => row.exists && !hidden.has(identity(row.path)))
      .map((row) => row.path);
    const inferred = inferProjectsRoot(visible);
    root = inferred
      ? { path: inferred, source: 'inferred' }
      : { path: path.join(homedir(), 'Projects'), source: 'default' };
  }
  const exists = await stat(root.path).then(
    (info) => info.isDirectory(),
    () => false,
  );
  return { ...root, exists };
}

export async function listProjects(params: {
  callerSessionId?: string;
  includeHidden: boolean;
  offset: number;
  limit: number;
}) {
  return withLocalProjectContext(params.callerSessionId, async (context) => {
    const [directories, aliases] = await Promise.all([
      listRecentWorkdirs(context.client),
      listProjectAliases(context.client),
    ]);
    context.assertCurrent();
    const hidden = new Set(
      loadSidebarSettingsSnapshot().hiddenProjectKeys.map((key) =>
        projectKeyComparisonKey(key, process.platform),
      ),
    );
    const names = new Map<string | null, string>();
    // Aliases arrive newest first; keep that choice for legacy Windows variants.
    for (const row of aliases) {
      const key = projectKeyComparisonKey(row.projectKey, process.platform);
      if (!names.has(key)) names.set(key, row.alias);
    }
    const projects = directories
      .map((row) => {
        const key = identity(row.path);
        const alias = names.get(key) ?? null;
        return {
          workingDir: row.path,
          directoryName: path.basename(row.path) || row.path,
          alias,
          hidden: hidden.has(key),
          exists: row.exists,
          lastUsedAt: row.lastUsedAt,
        };
      })
      .filter((row) => params.includeHidden || !row.hidden);
    const end = params.offset + params.limit;
    const projectsRoot = await resolveProjectsRoot(context.client, directories);
    context.assertCurrent();
    return {
      ok: true as const,
      projects: projects.slice(params.offset, end),
      total: projects.length,
      nextOffset: end < projects.length ? end : null,
      projectsRoot,
    };
  });
}

export async function renameProject(params: {
  callerSessionId?: string;
  workingDir: string;
  name: string;
}) {
  const directory = validateLocalProjectDirectory(params.workingDir);
  if (!directory.ok) return directory;
  return withLocalProjectContext(params.callerSessionId, async (context) => {
    const workingDir = await requireRegisteredProject(context, directory.workingDir);
    const saved = await upsertProjectAlias(
      `local:${workingDir}`,
      params.name,
      process.platform,
      context,
    );
    return {
      ok: true as const,
      workingDir,
      alias: saved?.alias ?? null,
    };
  });
}

export async function removeProject(params: { callerSessionId?: string; workingDir: string }) {
  const directory = validateLocalProjectDirectory(params.workingDir);
  if (!directory.ok) return directory;
  return withLocalProjectContext(params.callerSessionId, async (context) => {
    const workingDir = await requireRegisteredProject(context, directory.workingDir);
    await setLocalProjectHidden(workingDir, true, context.owner, context.assertCurrent);
    return { ok: true as const, workingDir, removed: true };
  });
}
