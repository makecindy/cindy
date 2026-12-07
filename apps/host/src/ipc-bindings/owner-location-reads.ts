import path from 'node:path';
import { eq } from 'drizzle-orm';
import { legacyBrandUserDataDirNames } from '@cindy/maker-shared/brand-identity';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { resolveOfficialUserDataDirs } from '../../../desktop/src/main/devCliFlags.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { listRegisteredProjectPaths } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { isManagedDialogueWorkspacePath } from '../../../desktop/src/main/localDb/dialogueWorkdirSelfHeal.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { inferProjectsRoot } from '../../../desktop/src/main/projectRootInference.js';
import { suggestProjectFolderName } from '../../../desktop/src/main/createProjectFromTask.js';
import {
  isAbsoluteDirectorySetting, isOwnerDirectoryPath, locateDirectory, matchesPhysicalDirectory, readOwnerDirectorySettings,
} from '../../../desktop/src/main/ownerDirectoryReadCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { projectKeyComparisonKey } from '../../../desktop/src/shared/projectKeys.js';
import type { ProfileEditState } from '../../../desktop/src/main/profileEdit.js';
import type { DialogueWorkspaceSettingsState } from '../../../desktop/src/shared/dialogueWorkspaceSettings.js';
import type { PreparedProjectFromTask, ProjectsRootState } from '../../../desktop/src/shared/projectsRoot.js';
import type { TaskExportDirectoryState } from '../../../desktop/src/shared/taskExportDirectory.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from './index.js';

export interface OwnerLocationReadsDeps {
  ownerLocations: {
    profileDir: string;
    homeDir: string;
    appDataDir: string;
    getAccountUser(): { id: string; name: string; avatar: string | null } | null;
  };
}

const ROOT_FIELDS = { path: 'required', source: 'required', exists: 'required' } as const satisfies ResultFields<ProjectsRootState>;
const WORKSPACE_FIELDS = { directory: 'required', isCustomized: 'required' } as const satisfies ResultFields<DialogueWorkspaceSettingsState>;
export const OWNER_LOCATION_RESULT_FIELDS = {
  'buddy-workspace:get': { result: WORKSPACE_FIELDS },
  'create-project-from-task:prepare': {
    result: { suggestedName: 'required', root: 'required', movesFiles: 'required' } satisfies ResultFields<PreparedProjectFromTask>,
    'result.root': ROOT_FIELDS,
  },
  'dialogue-workspace:get': { result: WORKSPACE_FIELDS },
  'profile:get-state': { result: { name: 'required', avatarUrl: 'required' } satisfies ResultFields<ProfileEditState> },
  'projects-root:get': { result: ROOT_FIELDS },
  'task-export-directory:get': {
    result: { path: 'required', exists: 'required', unreadable: 'required' } satisfies ResultFields<TaskExportDirectoryState>,
  },
} as const;

function relativeDirectory(root: string, directory: string): string | null {
  const relative = path.relative(root, directory);
  return relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ? null : relative;
}

export function createOwnerLocationReaders({ ownerLocations: deps }: OwnerLocationReadsDeps) {
  async function capture(ctx: HostIpcHandlerContext) {
    const ownerId = ctx.owner.dataOwnerId;
    const db = getCurrentDbClientSnapshot();
    if (!ownerId || !db || db.userId !== ownerId) throwIpcError('PRECONDITION_FAILED', 'Account storage is not ready');
    const logicalProfile = path.resolve(deps.profileDir);
    const logicalHome = path.resolve(deps.homeDir);
    const { physical: profileRoot } = await locateDirectory(logicalProfile);
    const ownerRoot = ownerScopedPath(profileRoot, ownerId);
    // Existing private data paths must never redirect to a different owner or volume.
    if ((await locateDirectory(ownerRoot)).physical !== ownerRoot) {
      throwIpcError('PERMISSION_DENIED', 'Account directory is unavailable');
    }
    const assertDb = () => {
      ctx.signal.throwIfAborted();
      if (getCurrentDbClientSnapshot() !== db) throwIpcError('PRECONDITION_FAILED', 'Account storage changed');
    };
    const standardProfiles = [
      ...resolveOfficialUserDataDirs(deps.appDataDir),
      ...legacyBrandUserDataDirNames().map(name => path.join(deps.appDataDir, name)),
      path.join(deps.appDataDir, 'CindyHost', 'cn'),
      path.join(deps.appDataDir, 'CindyHost', 'global'),
    ];
    const logicalNamespaces = [...new Set([logicalProfile, profileRoot, ...standardProfiles]
      .map(profile => path.resolve(profile, 'owners')))];
    // Resolve only the registered owner namespaces. No account directory is
    // enumerated and a missing profile still reserves its logical namespace.
    const physicalNamespaces = await Promise.all(logicalNamespaces.map(async namespace =>
      (await locateDirectory(namespace)).physical)).catch(() => {
      throwIpcError('PRECONDITION_FAILED', 'Account directories are unavailable');
    });
    assertDb();
    const ownerNamespaces = [...new Set([...logicalNamespaces, ...physicalNamespaces])];
    const logicalOwnerRoot = ownerScopedPath(logicalProfile, ownerId);
    let physicalHome: Promise<string> | undefined;
    const expectedPhysicalPath = async (directory: string) => {
      const profileRelative = relativeDirectory(logicalProfile, directory);
      const homeRelative = relativeDirectory(logicalHome, directory);
      if (profileRelative !== null && (homeRelative === null || logicalProfile.length >= logicalHome.length)) {
        return path.join(profileRoot, profileRelative);
      }
      if (homeRelative !== null) {
        physicalHome ??= locateDirectory(logicalHome).then(entry => entry.physical);
        return path.join(await physicalHome, homeRelative);
      }
      return directory;
    };
    return { ownerRoot, logicalOwnerRoot, ownerNamespaces, db: db.client, assertDb, expectedPhysicalPath };
  }

  type Scope = Awaited<ReturnType<typeof capture>>;
  const invalid = () => throwIpcError('PRECONDITION_FAILED', 'Directory setting is unavailable');
  const workspaceFile = (kind: 'buddy' | 'dialogue') => kind + '-workspace-settings.json';

  async function locateOwnerDirectory(candidate: unknown, scope: Scope) {
    if (!isAbsoluteDirectorySetting(candidate)) return null;
    const directory = path.resolve(candidate);
    scope.assertDb();
    if (!isOwnerDirectoryPath(directory, scope.ownerRoot, scope.ownerNamespaces)) return null;
    try {
      const checked = await locateDirectory(directory);
      if (!isOwnerDirectoryPath(checked.physical, scope.ownerRoot, scope.ownerNamespaces)) return null;
      return { path: directory, ...checked };
    } catch {
      return null;
    }
  }

  async function checkDirectory(candidate: unknown, scope: Scope, pinned?: string) {
    const checked = await locateOwnerDirectory(candidate, scope);
    if (!checked) return null;
    try {
      const expected = pinned === undefined ? await scope.expectedPhysicalPath(checked.path) : path.resolve(pinned);
      if (!await matchesPhysicalDirectory(checked.physical, expected)) return null;
      return { path: checked.path, exists: checked.exists };
    } catch {
      return null;
    }
  }

  async function settings(scope: Scope, file: string, maxBytes?: number) {
    const data = await readOwnerDirectorySettings(scope.ownerRoot, file, maxBytes);
    scope.assertDb();
    return data;
  }

  async function workspace(scope: Scope, kind: 'buddy' | 'dialogue', cwd?: string) {
    const data = await settings(scope, workspaceFile(kind));
    if (!data) return invalid();
    const fallbackPart = kind === 'buddy' ? 'bots' : 'dialogues';
    const fallback = path.join(scope.logicalOwnerRoot, fallbackPart);
    const select = async (value: unknown) => {
      if (!isAbsoluteDirectorySetting(value, kind === 'buddy' ? 4_096 : 32_768)) return null;
      const candidate = path.resolve(value);
      if (path.basename(candidate) !== path.basename(scope.ownerRoot)
          || path.basename(path.dirname(candidate)) !== (kind === 'buddy' ? 'buddy-workspaces' : 'dialogues')) return null;
      return (await checkDirectory(candidate, scope))?.path ?? null;
    };
    const active = data.directory == null ? null : await select(data.directory);
    if (data.directory != null && active === null) return invalid();
    if (!active && !(await checkDirectory(fallback, scope))) return invalid();
    const directory = active ?? fallback;
    const candidates = [fallback, directory];
    if (cwd && Array.isArray(data.previousDirectories)) {
      for (const candidate of data.previousDirectories) {
        if (typeof candidate !== 'string' || !path.isAbsolute(candidate) || candidate.includes('\0')
            || candidate.length > 32_768 || !isManagedDialogueWorkspacePath(cwd, candidate)) continue;
        const historical = await select(candidate);
        if (!historical) return invalid();
        candidates.push(historical);
      }
    }
    return { directory, isCustomized: active !== null, roots: candidates };
  }

  async function projectsRoot(scope: Scope, reset = false): Promise<ProjectsRootState> {
    const stored = reset ? {} : await settings(scope, 'projects-root-settings.json');
    if (!stored) return invalid();
    if (stored.directory != null) {
      const chosen = await checkDirectory(stored.directory, scope);
      return chosen ? { ...chosen, source: 'setting' } : invalid();
    }
    const sidebar = await settings(scope, 'sidebar-settings.json', 4 * 1024 * 1024);
    if (!sidebar && !reset) return invalid();
    const keys = Array.isArray(sidebar?.hiddenProjectKeys) ? sidebar.hiddenProjectKeys : [];
    const hidden = new Set(keys.map(key => projectKeyComparisonKey(key, process.platform)));
    const rows = await listRegisteredProjectPaths(scope.db);
    scope.assertDb();
    const known: string[] = [];
    for (let start = 0; start < rows.length; start += 16) {
      const inspected = await Promise.all(rows.slice(start, start + 16)
        .filter(row => !hidden.has(projectKeyComparisonKey('local:' + row, process.platform)))
        .map(async row => (await locateOwnerDirectory(row, scope))?.exists ? row : null));
      for (const row of inspected) if (row !== null) known.push(row);
    }
    const inferred = inferProjectsRoot(known);
    const result = await checkDirectory(inferred ?? path.join(deps.homeDir, 'Projects'), scope);
    return result ? { ...result, source: inferred ? 'inferred' : 'default' } : invalid();
  }

  const read = <T>(run: (scope: Scope, args: readonly unknown[]) => Promise<T>): HostIpcBinding =>
    async (args, ctx) => {
      const scope = await capture(ctx);
      const result = await run(scope, args);
      scope.assertDb();
      return result;
    };

  const workspaceHandler = (kind: 'buddy' | 'dialogue') => read(async scope => {
    const { directory, isCustomized } = await workspace(scope, kind);
    return { directory, isCustomized };
  });
  const bindings: Record<string, HostIpcBinding> = {
    'buddy-workspace:get': workspaceHandler('buddy'),
    'create-project-from-task:prepare': read(async (scope, [id]) => {
      const [task] = await scope.db.drizzle.select({
        title: sessions.title, workingDir: sessions.workingDir, workspaceKind: sessions.workspaceKind,
        remoteHostId: sessions.remoteHostId,
      }).from(sessions).where(eq(sessions.id, id as string)).limit(1);
      scope.assertDb();
      if (!task) throwIpcError('NOT_FOUND', 'Task does not exist in this account');
      if (task.remoteHostId) throwIpcError('UNSUPPORTED_CAPABILITY', 'Project registration only supports local tasks');
      const root = await projectsRoot(scope);
      let movesFiles = false;
      if (task.workspaceKind === 'dialogue' && task.workingDir) {
        const workingDir = task.workingDir;
        const { roots } = await workspace(scope, 'dialogue', workingDir);
        if (roots.some(root => isManagedDialogueWorkspacePath(workingDir, root))) {
          const working = await checkDirectory(workingDir, scope);
          if (!working?.exists) throwIpcError('PRECONDITION_FAILED', 'The dialogue workspace is unavailable');
          movesFiles = true;
        }
      }
      return { suggestedName: suggestProjectFolderName(task.title), root, movesFiles };
    }),
    'dialogue-workspace:get': workspaceHandler('dialogue'),
    'profile:get-state': (_args, ctx) => {
      const user = deps.getAccountUser();
      if (!user || user.id !== ctx.owner.dataOwnerId) throwIpcError('PERMISSION_DENIED', 'Profile requires a Cindy account');
      return { name: user.name, avatarUrl: user.avatar };
    },
    'projects-root:get': read(scope => projectsRoot(scope)),
    'task-export-directory:get': read(async (scope): Promise<TaskExportDirectoryState> => {
      const data = await settings(scope, 'task-export-settings.json');
      if (!data) return { path: null, exists: false, unreadable: true };
      if (data.directory == null && data.realPath == null) return { path: null, exists: false, unreadable: false };
      const checked = isAbsoluteDirectorySetting(data.realPath)
        ? await checkDirectory(data.directory, scope, data.realPath) : null;
      return checked ? { ...checked, unreadable: false } : { path: null, exists: false, unreadable: true };
    }),
  };
  return {
    bindings,
    async projectReset(ctx: HostIpcHandlerContext, kind: 'buddy' | 'dialogue' | null) {
      const scope = await capture(ctx);
      if (!kind) return projectsRoot(scope, true);
      const directory = path.join(scope.logicalOwnerRoot, kind === 'buddy' ? 'bots' : 'dialogues');
      if (!(await checkDirectory(directory, scope))) return invalid();
      return { directory, isCustomized: false };
    },
    async projectSelection(ctx: HostIpcHandlerContext, directory: string) {
      const scope = await capture(ctx);
      const checked = await checkDirectory(directory, scope);
      if (!checked) return invalid();
      return { ...checked, physical: await scope.expectedPhysicalPath(checked.path) };
    },
  };
}


export function ownerLocationIpcBindings(deps: OwnerLocationReadsDeps): Record<string, HostIpcBinding> {
  return createOwnerLocationReaders(deps).bindings;
}
