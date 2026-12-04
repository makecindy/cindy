import fs from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type ProjectDirectory,
  type ProjectFolderAvailability,
  parseProjectRepository,
  projectCreationFolderName,
} from '@cindy/maker-shared/project-alias-sync';
import { readProjectsRootDirectory } from './projects-root-settings.js';
import { listRegisteredProjectPaths } from './localDb/ipc/recentWorkdirsCore.js';
import { getDbClient } from './localDb/client/current.js';
import { loadSidebarSettingsSnapshot } from './sidebarSettingsStoreCore.js';
import { projectKeyComparisonKey } from '../shared/projectKeys.js';
import { GitRunError, runGit } from './git-review/gitRunner.js';
import { resolveGhBinary } from './git-context/ghBinary.js';
import {
  validateExistingLocalProjectDirectory,
  validateLocalProjectDirectory,
} from './projectDirectoryRoot.js';
import {
  requireCanonicalProjectDirectory,
  validateProjectDirectories,
} from './projectDirectoryValidation.js';
import { createLogger } from './logger.js';
import { throwIpcError } from './utils/ipcValidate.js';

import { inferProjectsRoot } from './projectRootInference.js';
export { inferProjectsRoot } from './projectRootInference.js';

const log = createLogger('project-creation');
const cloneCleanupRetryDelaysMs = [100, 200, 400];

export async function projectCreationRoot(): Promise<string> {
  const configured = readProjectsRootDirectory();
  if (configured) return configured;
  const hidden = new Set(
    loadSidebarSettingsSnapshot().hiddenProjectKeys.map((key) =>
      projectKeyComparisonKey(key, process.platform),
    ),
  );
  const catalog = await listRegisteredProjectPaths(getDbClient());
  return (
    inferProjectsRoot(
      catalog.filter(
        (row) => !hidden.has(projectKeyComparisonKey(`local:${row}`, process.platform)),
      ),
    ) ?? path.join(homedir(), 'Projects')
  );
}

function numberedFolder(name: string, suffix: number) {
  return suffix === 1 ? name : `${name}-${suffix}`;
}

/** Probe only immediate candidates under the host-owned root. Never enumerate its contents. */
export async function inspectProjectFolder(
  input: unknown,
  root: string,
): Promise<ProjectFolderAvailability> {
  if (typeof input !== 'string' || input.length > 4096)
    throwIpcError('INVALID_PARAMS', 'Invalid project name');
  const lexical = validateLocalProjectDirectory(root);
  if (!lexical.ok) throwIpcError('INVALID_PARAMS', lexical.message);
  const name = projectCreationFolderName(input);
  let base = lexical.workingDir;
  try {
    const valid = await validateExistingLocalProjectDirectory(base);
    if (!valid.ok) throwIpcError('INVALID_PARAMS', valid.message);
    base = valid.workingDir;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const requestedPath = path.join(base, name);
  let existingKind: ProjectFolderAvailability['existingKind'] = null;
  for (let suffix = 1; suffix <= 1000; suffix++) {
    const candidate = path.join(base, numberedFolder(name, suffix));
    try {
      const stat = await fs.lstat(candidate);
      if (suffix === 1) existingKind = stat.isDirectory() ? 'directory' : 'other';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return { requestedPath, existingKind, availablePath: candidate };
    }
  }
  throwIpcError('ALREADY_EXISTS', 'Could not allocate a project directory');
}

export interface PreparedNewProject {
  directory: string;
  cleanup(): Promise<void>;
}
/** Only folders reserved by this operation are eligible for cleanup; selected folders are never removed. */
export async function prepareNewProject(
  input: {
    directory?: string;
    name?: string;
    repositoryUrl?: string;
    directories?: readonly ProjectDirectory[];
    confirmImport?: (url: string, directory: string) => Promise<void>;
  },
  assertCurrent: () => void,
  deps = { root: projectCreationRoot, git: runGit, github: resolveGhBinary },
): Promise<PreparedNewProject> {
  const repository = input.repositoryUrl ? parseProjectRepository(input.repositoryUrl) : null;
  if (input.repositoryUrl && !repository) throwIpcError('INVALID_PARAMS', 'Invalid repository URL');
  let directory = input.directory?.trim() ?? '';
  let owned = false;
  assertCurrent();
  if (!directory) {
    const root = await deps.root();
    assertCurrent();
    const lexical = validateLocalProjectDirectory(root);
    if (!lexical.ok) throwIpcError('INVALID_PARAMS', lexical.message);
    await fs.mkdir(root, { recursive: true });
    const valid = await validateExistingLocalProjectDirectory(root);
    if (!valid.ok) throwIpcError('INVALID_PARAMS', valid.message);
    const name = projectCreationFolderName(input.name || repository?.name || 'Project');
    for (let suffix = 1; suffix <= 1000; suffix++) {
      assertCurrent();
      directory = path.join(valid.workingDir, numberedFolder(name, suffix));
      try {
        await fs.mkdir(directory);
        owned = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    if (!owned) throwIpcError('ALREADY_EXISTS', 'Could not allocate a project directory');
  }
  const identity = owned ? await fs.lstat(directory, { bigint: true }) : null;
  let cloneStarted = false;
  const cleanup = async () => {
    if (!identity) return;
    for (let attempt = 0; ; attempt++) {
      const current = await fs.lstat(directory, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (
        !current ||
        !current.isDirectory() ||
        current.dev !== identity.dev ||
        current.ino !== identity.ino ||
        current.birthtimeNs !== identity.birthtimeNs
      ) {
        return;
      }
      if (!cloneStarted) {
        await fs.rmdir(directory).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
        });
        return;
      }
      try {
        await fs.rm(directory, { recursive: true, force: true });
        return;
      } catch (error) {
        const retryDelay = cloneCleanupRetryDelaysMs[attempt];
        // A filesystem without a creation time cannot distinguish a reused inode.
        if (
          (error as NodeJS.ErrnoException).code !== 'EBUSY' ||
          retryDelay === undefined ||
          identity.birthtimeNs <= 0n
        ) throw error;
        await delay(retryDelay);
      }
    }
  };
  try {
    const lexical = validateLocalProjectDirectory(directory);
    if (!lexical.ok) throwIpcError('INVALID_PARAMS', lexical.message);
    const valid = await validateExistingLocalProjectDirectory(directory);
    if (!valid.ok) throwIpcError('INVALID_PARAMS', valid.message);
    requireCanonicalProjectDirectory(directory, valid.workingDir);
    assertCurrent();
    if (input.directories?.length)
      await validateProjectDirectories(`local:${directory}`, input.directories);
    if (repository) {
      if (input.confirmImport && (await fs.readdir(directory)).length)
        throwIpcError('INVALID_PARAMS', 'Choose an empty directory for cloning');
      await input.confirmImport?.(repository.url, directory);
      assertCurrent();
      const args = ['-c', 'core.hooksPath='];
      if (
        new URL(repository.url).hostname === 'github.com' &&
        repository.url.startsWith('https:')
      ) {
        const gh = (await deps.github()).replaceAll('\\', '/');
        if (!/['\r\n]/.test(gh))
          args.push('-c', `credential.https://github.com.helper=!'${gh}' auth git-credential`);
      }
      if ((await fs.readdir(directory)).length)
        throwIpcError('INVALID_PARAMS', 'Choose an empty directory for cloning');
      requireCanonicalProjectDirectory(directory, await fs.realpath(directory));
      assertCurrent();
      try {
        cloneStarted = true;
        await deps.git([...args, 'clone', '--progress', '--', repository.url, directory], {
          timeoutMs: 60 * 60_000,
          cloneIdleTimeoutMs: 5 * 60_000,
          killProcessGroup: true,
          extraEnv: {
            GIT_TERMINAL_PROMPT: '0',
            GCM_INTERACTIVE: 'never',
            GH_TOKEN: undefined,
            GITHUB_TOKEN: undefined,
            GIT_SSH_COMMAND: 'ssh -oBatchMode=yes -oStrictHostKeyChecking=yes',
          },
        });
      } catch (error) {
        if (error instanceof GitRunError && error.timeoutMs !== undefined) {
          throwIpcError(
            'PRECONDITION_FAILED',
            error.cloneStalled
              ? `Git reported no clone progress for ${error.timeoutMs / 60_000} minutes. The clone timed out.`
              : `Repository clone timed out after ${error.timeoutMs / 60_000} minutes.`,
          );
        }
        throwIpcError(
          'PRECONDITION_FAILED',
          'Could not clone repository. Check its address and Git access on this computer.',
        );
      }
      assertCurrent();
    }
    return { directory, cleanup };
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      const busy = (cleanupError as NodeJS.ErrnoException).code === 'EBUSY';
      log.warn('Could not clean up the allocated directory after project creation failed', { busy });
    }
    throw error;
  }
}
