import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { teammateFolderName, teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { and, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { collapseWorktreeDirForGrouping } from '@cindy/maker-shared/worktree-paths';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { getUserDataDir } from '../userDataPath.js';
import { assertBotHome, captureWorkspaceResources } from '../workspace-migration/service.js';
import { createLogger } from '../logger.js';
import { tryGetDbClient } from '../localDb/client/current.js';
import { listRecentWorkdirs, listRegisteredProjectPaths } from '../localDb/ipc/recentWorkdirsCore.js';
import { listProjectAliases, upsertProjectAlias } from '../localDb/ipc/projectAliasesCore.js';
import { botSessionLinks, recentWorkdirs, sessionImports, sessions } from '../localDb/schema.js';
import { ordinaryTaskSourceFilter } from '../localDb/sessionVisibility.js';
import { inspectSidebarHiddenProjectKeys, loadSidebarSettingsSnapshot, setLocalProjectHidden } from '../sidebarSettingsStoreCore.js';
import { projectKeyComparisonKey } from '../../shared/projectKeys.js';
import { isWindowsPathLike, normalizeWorkingDirForStorage, workingDirComparisonKey, workingDirEquals } from '../../shared/workingDir.js';
import type { ProjectsRootState } from '../../shared/projectsRoot.js';
import { readProjectsRootDirectory } from '../projects-root-settings.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { isIpcError, isIpcErrorCode } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  validateLocalProjectDirectory,
  validateExistingLocalProjectDirectory,
} from '../projectDirectoryRoot.js';
import { withLocalProjectContext, type LocalProjectContext } from './localProjectContext.js';

const identity = (directory: string) =>
  projectKeyComparisonKey(`local:${directory}`, process.platform);
const log = createLogger('mcp/projects');
let nextWorkspaceWarning = 0;

function unavailableWorkspace(stage: 'capture' | 'recheck' | 'validate') {
  const now = Date.now();
  if (now >= nextWorkspaceWarning) {
    nextWorkspaceWarning = now + 60_000;
    log.warn('Buddy project lookup failed', { stage, code: 'WORKSPACE_UNAVAILABLE' });
  }
  return null;
}

let nextWorktreeWarning = 0;

function unavailableWorktree(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return null;
  const now = Date.now();
  if (now >= nextWorktreeWarning) {
    nextWorktreeWarning = now + 60_000;
    log.warn('Worktree realpath failed', {
      code: code === 'EIO' || code === 'EACCES' || code === 'EPERM' || code === 'ELOOP' ? code : 'UNKNOWN',
    });
  }
  return null;
}

interface BuddyWorkspace {
  botId: string;
  directory: string;
}

async function readSessionPlacement(sessionId: string) {
  const client = tryGetDbClient();
  if (!client || isAppSessionBoundaryPending()) throw new Error('Project storage unavailable');
  const owner = getActiveDataOwnerPushStamp();
  const [row] = await client.drizzle
    .select({
      source: sessions.source,
      hiddenAt: sessions.hiddenAt,
      status: sessions.status,
      projectDir: sessions.projectDir,
      workingDir: sessions.workingDir,
      workspaceKind: sessions.workspaceKind,
      remoteHostId: sessions.remoteHostId,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  let buddyProject: BuddyWorkspace | null = null;
  const folder = teammateFolderOfProjectPath(row?.workingDir);
  if (row?.source === 'bot' && row.workspaceKind === 'dialogue' && !row.remoteHostId && row.workingDir && folder) {
    const [link] = await client.drizzle.select({ botId: botSessionLinks.botId, role: botSessionLinks.role })
      .from(botSessionLinks).where(eq(botSessionLinks.sessionId, sessionId)).limit(1);
    if (link && link.role !== 'group' && teammateFolderName(link.botId) === folder)
      buddyProject = { botId: link.botId, directory: row.workingDir };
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
  const projectDir =
    row.workspaceKind === 'dialogue'
      ? null
      : (row.projectDir ??
        (row.workingDir ? collapseWorktreeDirForGrouping(row.workingDir) : null));
  return {
    projectDir,
    buddyProject,
    canInheritImport:
      !!projectDir && row.hiddenAt == null && row.status !== 'deleted' && !row.remoteHostId,
    workspaceKind: row.workspaceKind,
    remoteHostId: row.remoteHostId,
  };
}

export async function readCurrentSessionProject(sessionId: string) {
  const { projectDir, workspaceKind, remoteHostId } = await readSessionPlacement(sessionId);
  return { projectDir, workspaceKind, remoteHostId };
}

export function listVisibleRegisteredProjectPaths() {
  return withLocalProjectContext(undefined, async context => {
    const paths = await listRegisteredProjectPaths(context.client);
    context.assertCurrent();
    const hidden = new Set(loadSidebarSettingsSnapshot().hiddenProjectKeys.map(key => projectKeyComparisonKey(key, process.platform)));
    return { ok: true as const, paths: paths.filter(directory => !hidden.has(identity(directory))) };
  });
}

function registeredProjectRows(context: LocalProjectContext) {
  return context.client.drizzle
    .select({ path: recentWorkdirs.path })
    .from(recentWorkdirs);
}

async function requireProjectPath(
  context: LocalProjectContext,
  directory: string,
  mode: 'registered' | 'inherited' = 'registered',
): Promise<string> {
  const rows = await registeredProjectRows(context);
  context.assertCurrent();
  const match = rows.find((row) => identity(row.path) === identity(directory));
  if (!match && mode === 'inherited' && (
    await hasImportedProject(context, directory) || await hasVisibleLocalProjectSession(context, directory)
  )) return directory;
  if (!match)
    throwIpcError(
      'NOT_FOUND',
      'Project is not registered. Use list_projects to find it or create_project to add it.',
    );
  return match.path;
}

const WORKTREE_GROUPING_CONTAINERS: readonly (readonly string[])[] = [
  ['.cindy-worktrees'],
  ['.xdt-worktrees'],
  ['.worktrees'],
  ['.claude', 'worktrees'],
];

function normalizedWorkingDirSqlColumn(
  column: SQL | typeof sessions.workingDir | typeof sessions.projectDir,
  windows: boolean,
): SQL {
  if (!windows) return sql`${column}`;
  const slashed = sql`replace(${column}, ${'\\'}, '/')`;
  return sql`CASE
    WHEN substr(${slashed}, 1, 8) = '//?/UNC/' THEN '//' || substr(${slashed}, 9)
    WHEN substr(${slashed}, 1, 4) = '//?/' THEN substr(${slashed}, 5)
    ELSE ${slashed}
  END`;
}

function worktreeSuffixSqlMatches(suffix: SQL): SQL {
  const matchContainer = (segments: readonly string[]): SQL => {
    const [head, ...rest] = segments;
    const prefix = `${head}/`;
    const headMatch = sql`substr(${suffix}, 1, ${prefix.length}) = ${prefix}`;
    const afterHead = sql`ltrim(substr(${suffix}, ${prefix.length + 1}), '/')`;
    if (rest.length === 0) return sql`(${headMatch} AND ${afterHead} <> '')`;
    const tailPrefix = `${rest[0]}/`;
    return sql`(${headMatch} AND substr(${afterHead}, 1, ${tailPrefix.length}) = ${tailPrefix} AND ltrim(substr(${afterHead}, ${tailPrefix.length + 1}), '/') <> '')`;
  };
  return or(...WORKTREE_GROUPING_CONTAINERS.map(matchContainer))!;
}

function workingDirSqlEquals(
  column: SQL | typeof sessions.workingDir | typeof sessions.projectDir,
  directory: string,
): SQL {
  const windows = process.platform === 'win32';
  const key = workingDirComparisonKey(directory, { windows });
  if (key === null) return sql`0 = 1`;
  if (!windows || !isWindowsPathLike(key)) {
    if (key === '/') return sql`(length(${column}) > 0 AND rtrim(${column}, '/') = '')`;
    return sql`rtrim(${column}, '/') = ${key}`;
  }
  const stripped = normalizedWorkingDirSqlColumn(column, true);
  if (/^[a-z]:\/$/.test(key)) {
    return sql`(lower(rtrim(${stripped}, '/')) = ${key.slice(0, 2)} AND substr(${stripped}, 3, 1) = '/')`;
  }
  return sql`lower(rtrim(${stripped}, '/')) IN (${key}, lower(${normalizeWorkingDirForStorage(directory)}))`;
}

function workingDirSqlGroupsToProject(
  column: SQL | typeof sessions.workingDir | typeof sessions.projectDir,
  directory: string,
): SQL {
  const windows = process.platform === 'win32';
  const normalized = normalizeWorkingDirForStorage(directory);
  const key = workingDirComparisonKey(directory, { windows });
  if (normalized === null || key === null) return sql`0 = 1`;
  if (collapseWorktreeDirForGrouping(normalized) !== normalized) {
    return column === sessions.projectDir ? workingDirSqlEquals(column, directory) : sql`0 = 1`;
  }
  const isWin = windows && isWindowsPathLike(key);
  const target = isWin ? sql`lower(${normalizedWorkingDirSqlColumn(column, true)})` : sql`${column}`;
  const worktreeAfterPrefix = (prefix: SQL | string, isRoot: boolean): SQL => {
    const remainder = sql`ltrim(substr(${target}, length(${prefix}) + 1), '/')`;
    if (isRoot) {
      return sql`(substr(${target}, 1, length(${prefix})) = ${prefix} AND ${worktreeSuffixSqlMatches(remainder)})`;
    }
    return sql`(substr(${target}, 1, length(${prefix})) = ${prefix} AND substr(${target}, length(${prefix}) + 1, 1) = '/' AND ${worktreeSuffixSqlMatches(remainder)})`;
  };
  let worktreeMatch: SQL;
  if (!isWin) {
    worktreeMatch = worktreeAfterPrefix(key, key === '/');
  } else if (/^[a-z]:\/$/.test(key)) {
    worktreeMatch = worktreeAfterPrefix(key, true);
  } else {
    worktreeMatch = or(
      worktreeAfterPrefix(key, false),
      worktreeAfterPrefix(sql`lower(${normalized})`, false),
    )!;
  }
  return or(workingDirSqlEquals(column, directory), worktreeMatch)!;
}

async function hasImportedProject(context: LocalProjectContext, directory: string) {
  const logical = validateLocalProjectDirectory(directory);
  if (!logical.ok || !workingDirEquals(logical.workingDir, directory)) return false;
  const [match] = await context.client.drizzle
    .select({ id: sessions.id })
    .from(sessions)
    .innerJoin(sessionImports, eq(sessionImports.sessionId, sessions.id))
    .where(and(
      or(
        isNull(sessions.projectDir),
        workingDirSqlGroupsToProject(sessions.projectDir, logical.workingDir),
      ),
      or(
        workingDirSqlEquals(sessions.workingDir, logical.workingDir),
        workingDirSqlGroupsToProject(sessions.workingDir, logical.workingDir),
      ),
      eq(sessions.workspaceKind, 'project'),
      isNull(sessions.remoteHostId),
      isNull(sessions.hiddenAt),
      ne(sessions.status, 'deleted'),
      ne(sessionImports.source, 'shared'),
      eq(sessionImports.status, 'ready'),
    ))
    .limit(1);
  context.assertCurrent();
  return !!match;
}

async function hasVisibleLocalProjectSession(context: LocalProjectContext, directory: string) {
  const logical = validateLocalProjectDirectory(directory);
  if (!logical.ok || !workingDirEquals(logical.workingDir, directory)) return false;
  const teammateTask = sql`EXISTS (
    SELECT 1 FROM bot_session_links task_link
    JOIN bot_profiles task_bot ON task_bot.id = task_link.bot_id
    WHERE task_link.session_id = ${sessions.id} AND task_link.role IN ('routine', 'channel', 'group')
      AND task_bot.status <> 'deleting' AND (task_bot.hidden_at IS NULL OR task_bot.hidden_at = 0)
  )`;
  const [match] = await context.client.drizzle
    .select({ id: sessions.id })
    .from(sessions)
    .leftJoin(sessionImports, eq(sessionImports.sessionId, sessions.id))
    .where(and(
      or(
        workingDirSqlGroupsToProject(sessions.projectDir, logical.workingDir),
        and(
          isNull(sessions.projectDir),
          workingDirSqlGroupsToProject(sessions.workingDir, logical.workingDir),
        ),
      ),
      eq(sessions.workspaceKind, 'project'),
      isNull(sessions.remoteHostId),
      isNull(sessions.hiddenAt),
      inArray(sessions.status, ['active', 'archived']),
      or(isNull(sessions.orcaRole), ne(sessions.orcaRole, 'worker')),
      isNull(sessions.orcaRemoteLead),
      or(
        ordinaryTaskSourceFilter(),
        and(eq(sessions.source, 'bot'), teammateTask),
      ),
      or(
        and(isNull(sessionImports.sessionId), ne(sessions.source, 'shared')),
        and(ne(sessionImports.source, 'shared'), eq(sessionImports.status, 'ready')),
      ),
    ))
    .limit(1);
  context.assertCurrent();
  return !!match;
}

async function nearestVisibleProject(
  context: LocalProjectContext,
  workingDir: string,
  mode: 'registered' | 'user' | 'preview' = 'registered',
): Promise<string | null> {
  if (!path.isAbsolute(workingDir) || workingDir.includes('\0')) return null;
  if (process.platform !== 'win32' && workingDir.includes('\\')) return null;
  const rows = await registeredProjectRows(context);
  context.assertCurrent();
  const keys = mode === 'preview' ? inspectSidebarHiddenProjectKeys() : loadSidebarSettingsSnapshot().hiddenProjectKeys;
  const hidden = keys && new Set(keys.map(key => projectKeyComparisonKey(key, process.platform)));
  const requested = path.normalize(workingDir);
  const grouped = collapseWorktreeDirForGrouping(requested);
  for (let directory = requested; ;) {
    const match = rows.find((row) => workingDirEquals(row.path, directory));
    const candidate = match?.path ?? (directory === requested ? workingDir : normalizeWorkingDirForStorage(directory) ?? directory);
    const existingProject = !match && mode !== 'registered' && (directory === requested || directory === grouped) &&
      !hidden?.has(identity(candidate)) && (
        await hasImportedProject(context, candidate) ||
        await hasVisibleLocalProjectSession(context, candidate)
      );
    if (match || existingProject) {
      if (!hidden) throwIpcError('PRECONDITION_FAILED', 'Sidebar project visibility is not available yet');
      if (!hidden.has(identity(candidate))) {
        const checked = await validateExistingLocalProjectDirectory(candidate).catch(() => null);
        context.assertCurrent();
        if (checked?.ok) {
          if (match || directory === requested) return candidate;
          const expected = path.join(checked.workingDir, path.relative(directory, requested));
          const actual = await realpath(requested).catch(unavailableWorktree);
          context.assertCurrent();
          if (workingDirEquals(actual, expected)) return candidate;
        }
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

async function visibleBuddyProject(context: LocalProjectContext, { botId, directory }: BuddyWorkspace) {
  if (!path.isAbsolute(directory) || directory.includes('\0')) return null;
  if (process.platform !== 'win32' && directory.includes('\\')) return null;
  const rows = await registeredProjectRows(context);
  context.assertCurrent();
  if (!rows.length) return null;
  const direct = rows.find(row => workingDirEquals(row.path, directory));
  if (direct) {
    if (loadSidebarSettingsSnapshot().hiddenProjectKeys.some(
      key => projectKeyComparisonKey(key, process.platform) === identity(direct.path),
    )) return null;
    const checked = await validateExistingLocalProjectDirectory(direct.path).catch(() => unavailableWorkspace('validate'));
    context.assertCurrent();
    return checked?.ok ? direct.path : null;
  }
  if (!context.owner.dataOwnerId) return null;
  const profile = getUserDataDir();
  const owner = ownerScopedPath(profile, context.owner.dataOwnerId);
  if (!workingDirEquals(directory, path.join(owner, 'bots', teammateFolderName(botId), 'workspace'))) return null;
  const workspace = await captureWorkspaceResources(owner, botId).catch(() => unavailableWorkspace('capture'));
  context.assertCurrent();
  if (!workspace?.completedRedirect) return null;
  const matches = rows.filter(row => workingDirEquals(row.path, workspace.directory));
  if (matches.length !== 1) return null;
  const project = matches[0].path;
  const checked = await validateExistingLocalProjectDirectory(project).catch(() => unavailableWorkspace('validate'));
  context.assertCurrent();
  if (!checked?.ok || !workingDirEquals(checked.workingDir, workspace.directory)) return null;
  try {
    await assertBotHome(owner, botId);
    workspace.assertCurrent();
  } catch {
    return unavailableWorkspace('recheck');
  }
  context.assertCurrent();
  const keys = inspectSidebarHiddenProjectKeys(profile);
  if (!keys) return null;
  const hidden = new Set(keys.map(key => projectKeyComparisonKey(key, process.platform)));
  return hidden.has(identity(directory)) || hidden.has(identity(project)) ? null : project;
}

export async function projectForUserTask(workingDir: string, mode: 'user' | 'preview' = 'user') {
  const result = await withLocalProjectContext(undefined, async context => ({
    ok: true as const,
    projectDir: await nearestVisibleProject(context, workingDir, mode),
  }));
  if (!result.ok) throwIpcError(isIpcErrorCode(result.errorCode) ? result.errorCode : 'PRECONDITION_FAILED', result.message);
  return { projectDir: result.projectDir, workspaceKind: result.projectDir ? 'project' as const : 'dialogue' as const };
}

export async function readNewTaskWorkspaceKind(workingDir: string) {
  return (await projectForUserTask(workingDir, 'preview')).workspaceKind;
}

export async function resolveSessionProject(params: {
  callerSessionId?: string;
  projectDir?: string | null;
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
        if (params.workingDir === undefined && source.buddyProject)
          return { ok: true as const, projectDir: await visibleBuddyProject(context, source.buddyProject) };
        selected = null;
      } else if (source.workspaceKind === 'project' && source.projectDir)
        return validateTaskProject(context, source.projectDir, source.canInheritImport ? 'inherited' : 'registered');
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

export async function validateTaskProject(
  context: LocalProjectContext,
  selected: string,
  mode: 'registered' | 'inherited' = 'registered',
) {
  const directory = validateLocalProjectDirectory(selected);
  if (!directory.ok) return directory;
  const projectDir = await requireProjectPath(context, directory.workingDir, mode);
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

export async function registeredTaskProject(dir: string): Promise<string | null> {
  const result = await resolveSessionProject({ projectDir: dir });
  if (result.ok) return result.projectDir;
  if (result.errorCode === 'NOT_FOUND' || result.errorCode === 'INVALID_ARGS' || result.errorCode === 'NOT_A_DIRECTORY') return null;
  throw new Error(result.message);
}

export async function projectForMakerSession(
  opts: { workingDir?: string; projectDir?: string | null; workspaceKind?: string; orcaRole?: string | null },
  stage: 'bootstrap' | 'deferred',
  workingDir = opts.workingDir,
) {
  if (!opts.orcaRole && opts.workspaceKind === 'project' && opts.projectDir === undefined && workingDir) {
    return stage === 'deferred' ? {} : projectForUserTask(workingDir);
  }
  return projectForNewTask(workingDir, opts.projectDir);
}

export async function projectForNewTask(workingDir?: string, projectDir?: string | null) {
  if (projectDir === null || (!workingDir && projectDir === undefined))
    return { projectDir: null, workspaceKind: 'dialogue' as const };
  const result = await resolveSessionProject({ workingDir, projectDir });
  if (!result.ok) throw new Error(result.message);
  return { projectDir: result.projectDir, workspaceKind: result.projectDir ? 'project' as const : 'dialogue' as const };
}

export { inferProjectsRoot } from '../projectRootInference.js';
import { inferProjectsRoot } from '../projectRootInference.js';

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
    const workingDir = await requireProjectPath(context, directory.workingDir);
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
    const workingDir = await requireProjectPath(context, directory.workingDir);
    await setLocalProjectHidden(workingDir, true, context.owner, context.assertCurrent);
    return { ok: true as const, workingDir, removed: true };
  });
}
