import fs from 'node:fs/promises';
import path from 'node:path';
import { captureDirectory } from './cindy-files/localFileActionsCore.js';
import type { ControlResult } from '@cindy/mcps';
import { isIpcErrorCode } from '../shared/ipc-errors.js';
import { workingDirEquals } from '../shared/workingDir.js';
import type { CreateProjectFromTaskResult, PreparedProjectFromTask, ProjectsRootState } from '../shared/projectsRoot.js';
import { createLogger } from './logger.js';
import { throwIpcError } from './utils/ipcValidate.js';

const log = createLogger('create-project-from-task');

const INVALID_NAME_CHAR = /[<>:"/\\|?*\u0000-\u001f]/;
const INVALID_NAME_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const MAX_NAME_LENGTH = 120;

export function validateProjectFolderName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (
    !name ||
    name.length > MAX_NAME_LENGTH ||
    name === '.' ||
    name === '..' ||
    INVALID_NAME_CHAR.test(name) ||
    /[. ]$/.test(name) ||
    WINDOWS_RESERVED_NAME.test(name)
  ) {
    throwIpcError('INVALID_PARAMS', 'Invalid project folder name.');
  }
  return name;
}

export function suggestProjectFolderName(title: string | null): string {
  const name = (title ?? '')
    .replace(INVALID_NAME_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .replace(/[. ]+$/, '');
  return name && !WINDOWS_RESERVED_NAME.test(name) ? name : '';
}

async function moveEntry(from: string, to: string, check: () => void): Promise<void> {
  check();
  try {
    await fs.rename(from, to);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
  }
  try {
    check();
    await fs.cp(from, to, {
      filter: () => { check(); return true; },
      recursive: true,
      errorOnExist: true,
      force: false,
      preserveTimestamps: true,
      verbatimSymlinks: true,
    });
  } catch (error) {
    check();
    await fs.rm(to, { recursive: true, force: true });
    throw error;
  }
  check();
  await fs.rm(from, { recursive: true, force: true }).catch((error: NodeJS.ErrnoException) => {
    log.warn('moved entry left a source copy behind', { code: error.code });
  });
}

async function restoreEntries(from: string, to: string, names: readonly string[], check: () => void): Promise<void> {
  for (const name of [...names].reverse()) {
    await moveEntry(path.join(from, name), path.join(to, name), check).catch((error: NodeJS.ErrnoException) => {
      log.warn('could not move an entry back after a failed project creation', { code: error.code });
    });
  }
}

async function moveEntries(source: string, target: string, check: () => void): Promise<string[]> {
  const moved: string[] = [];
  try {
    for (const name of await fs.readdir(source)) {
      await moveEntry(path.join(source, name), path.join(target, name), check);
      moved.push(name);
    }
  } catch (error) {
    await restoreEntries(target, source, moved, check);
    throw error;
  }
  return moved;
}

function unwrap<T extends object>(result: ControlResult<T, string>): T {
  if (result.ok) return result;
  throwIpcError(isIpcErrorCode(result.errorCode) ? result.errorCode : 'INTERNAL', result.message);
}

export interface TaskForProjectCreation {
  title: string | null;
  projectDir?: string | null;
  workingDir: string | null;
  workspaceKind: string | null;
}

export interface CreateProjectFromTaskDeps {
  withTaskLock<T>(sessionId: string, run: () => Promise<T>): Promise<T>;
  readTask(sessionId: string): Promise<TaskForProjectCreation>;
  assertMovable(sessionId: string): Promise<void>;
  isManagedDialogueWorkspace(workingDir: string): boolean;
  validateProjectDirectory(directory: string): Promise<ControlResult<{ workingDir: string }, string>>;
  registerProject(sessionId: string, directory: string, check?: () => void): Promise<ControlResult<{ workingDir: string }, string>>;
  hideProject(directory: string, check?: () => void): Promise<void>;
  moveTask(sessionId: string, directory: string, check?: () => void): Promise<ControlResult<CreateProjectFromTaskResult['session'], string>>;
}

export interface ProjectActionScope {
  document: object;
  assertCurrent(): void;
  assertDelivery(): void;
}
export async function createProjectFromTask(
  deps: CreateProjectFromTaskDeps,
  input: { sessionId: string; name: string; parentDir: string; createParent: boolean },
  scope?: ProjectActionScope,
): Promise<CreateProjectFromTaskResult> {
  const name = validateProjectFolderName(input.name);
  const parent = captureDirectory(input.parentDir);
  let pinned = parent, child: typeof parent | undefined, sourceIdentity: typeof parent | undefined;
  const check = () => { scope?.assertCurrent(); parent.check(); pinned.check(); child?.check(); sourceIdentity?.check(); };
  check();
  return deps.withTaskLock(input.sessionId, async () => {
    check();
    await deps.assertMovable(input.sessionId);
    check();
    const task = await deps.readTask(input.sessionId);
    const source =
      task.workspaceKind === 'dialogue' && task.workingDir && deps.isManagedDialogueWorkspace(task.workingDir)
        ? task.workingDir
        : null;
    check();
    if (source) sourceIdentity = captureDirectory(source);
    if (input.createParent) await fs.mkdir(input.parentDir, { recursive: true });
    check();
    pinned = captureDirectory(input.parentDir);
    const target = path.join(input.parentDir, name);
    try {
      await fs.mkdir(target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') throwIpcError('ALREADY_EXISTS', 'A folder with this name already exists.');
      if (code === 'ENOENT') throwIpcError('PRECONDITION_FAILED', 'The project location is unavailable.');
      throw error;
    }
    check();
    child = captureDirectory(target);
    let moved: string[] = [];
    let registered: string | null = null;
    let movingTask = false;
    try {
      const { workingDir } = unwrap(await deps.validateProjectDirectory(target));
      check();
      if (source) moved = await moveEntries(source, target, check);
      check();
      registered = unwrap(await deps.registerProject(input.sessionId, workingDir, ...(scope ? [check] : []))).workingDir;
      check();
      movingTask = true;
      const { workingDir: cwd, projectDir } = unwrap(await deps.moveTask(input.sessionId, registered, ...(scope ? [check] : [])));
      scope?.assertDelivery();
      return { workingDir: registered, session: { workingDir: cwd, projectDir }, movedEntries: moved.length };
    } catch (error) {
      if (movingTask && registered) {
        scope?.assertDelivery();
        const directory = registered;
        const committed = await deps.readTask(input.sessionId).then(
          (task) => task.workspaceKind === 'project' && workingDirEquals(task.projectDir ?? task.workingDir, directory)
            ? { workingDir: task.workingDir, projectDir: task.projectDir ?? null }
            : false,
          () => null,
        );
        scope?.assertDelivery();
        if (committed) return { workingDir: directory, session: committed, movedEntries: moved.length };
        if (committed === null) {
          log.warn('task move outcome unknown; keeping files in the new project folder');
          throw error;
        }
      }
      check();
      if (source) await restoreEntries(target, source, moved, check);
      check();
      if (registered) {
        await deps.hideProject(registered, ...(scope ? [check] : [])).catch((hideError: unknown) => {
          log.warn('could not remove the project after a failed creation', { error: String(hideError) });
        });
      }
      check();
      await fs.rmdir(target).catch(() => undefined);
      throw error;
    }
  });
}

export function createProjectFromTaskHandlers(deps: {
  service: CreateProjectFromTaskDeps;
  resolveRoot(): Promise<ProjectsRootState>;
  chooseDirectory(): Promise<string | null>;
  writeRoot(directory: string, check?: () => void): Promise<void>;
}) {
  const standalone = {};
  const pickedDirectories = new WeakMap<object, Map<string, () => void>>();
  const picks = (document: object) => {
    let dirs = pickedDirectories.get(document);
    if (!dirs) { dirs = new Map(); pickedDirectories.set(document, dirs); }
    return dirs;
  };
  const sessionIdOf = (value: unknown) => {
    if (typeof value !== 'string' || !value || value.length > 256) {
      throwIpcError('INVALID_PARAMS', 'sessionId must be a task id.');
    }
    return value;
  };
  const pathKey = (dir: string) => process.platform === 'win32' ? path.normalize(dir).toLowerCase() : path.normalize(dir);
  async function chooseParent(scope?: ProjectActionScope): Promise<string | null> {
    scope?.assertCurrent();
    const selected = await deps.chooseDirectory();
    scope?.assertCurrent();
    if (!selected) return null;
    const identity = captureDirectory(selected);
    picks(scope?.document ?? standalone).set(pathKey(selected), () => { scope?.assertCurrent(); identity.check(); });
    return path.normalize(selected);
  }
  return {
    prepare: async (sessionId: unknown): Promise<PreparedProjectFromTask> => {
      const id = sessionIdOf(sessionId);
      const [task, root] = await Promise.all([deps.service.readTask(id), deps.resolveRoot()]);
      return {
        suggestedName: suggestProjectFolderName(task.title),
        root,
        movesFiles:
          task.workspaceKind === 'dialogue' &&
          !!task.workingDir &&
          deps.service.isManagedDialogueWorkspace(task.workingDir),
      };
    },
    chooseParent: () => chooseParent(),
    chooseParentForDocument: chooseParent,
    create: async (input: unknown, writeRoot = deps.writeRoot, scope?: ProjectActionScope) => {
      scope?.assertCurrent();
      const value = (input ?? {}) as Record<string, unknown>;
      const sessionId = sessionIdOf(value.sessionId);
      if (typeof value.parentDir !== 'string') throwIpcError('INVALID_PARAMS', 'parentDir is required.');
      const parentDir = path.normalize(value.parentDir);
      const root = await deps.resolveRoot();
      const isRoot = pathKey(parentDir) === pathKey(root.path);
      scope?.assertCurrent();
      const picked = picks(scope?.document ?? standalone).get(pathKey(parentDir));
      picked?.();
      if (!isRoot && !picked) {
        throwIpcError('INVALID_PARAMS', 'Choose the project location with the folder picker.');
      }
      const result = await createProjectFromTask(deps.service, {
        sessionId,
        name: typeof value.name === 'string' ? value.name : '',
        parentDir,
        createParent: isRoot && root.source === 'default',
      }, scope);
      if (value.remember === true && !(isRoot && root.source === 'setting')) {
        await Promise.resolve().then(() => { scope?.assertCurrent(); return writeRoot(parentDir, ...(scope ? [scope.assertCurrent] : [])); }).catch((error: unknown) => {
          log.warn('could not save the projects root after creating a project', { error: String(error) });
        });
      }
      scope?.assertDelivery();
      return result;
    },
  };
}
