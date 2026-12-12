import fs from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import {
  type ProjectCloneProgress,
  type ProjectDirectory,
  type ProjectFolderAvailability,
  type ProjectImportFailureReason,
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

export function sanitizeCloneDiagnosticText(raw: string): string {
  return redactSensitiveText(
    raw
      .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
      .replace(/\b(?:https?|ssh):\/\/[^\s"'<>]+/gi, '[REDACTED_URL]')
      .replace(/\s+/g, ' ')
      .trim(),
  ).slice(0, 240);
}

export function classifyCloneError(error: unknown): {
  reason: ProjectImportFailureReason;
  detail?: string;
} {
  if (error instanceof GitRunError) {
    if (error.aborted) return { reason: 'cancelled' };
    if (error.timeoutMs !== undefined) {
      return { reason: error.cloneStalled ? 'stalled_timeout' : 'timeout' };
    }
    const rawStderr = error.stderr.trim();
    const lines = rawStderr
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const fatalLine =
      [...lines].reverse().find((line) => /^(?:fatal|error):/i.test(line)) ??
      lines.at(-1) ??
      '';
    const detail = fatalLine ? sanitizeCloneDiagnosticText(fatalLine) : undefined;
    const text = rawStderr.toLowerCase();
    if (
      /authentication failed|permission denied \(publickey\)|could not read username|terminal prompts disabled|access denied|returned error: 40[13]|host key verification failed|publickey/.test(
        text,
      )
    ) {
      return { reason: 'auth_failed', detail };
    }
    if (/no space left on device|enospc/.test(text)) {
      return { reason: 'disk_full', detail };
    }
    if (/already exists and is not an empty directory/.test(text)) {
      return { reason: 'directory_not_empty', detail };
    }
    if (
      /repository\s+(?:.*\s+)?not found|does not appear to be a git repository|could not read from remote repository|returned error: 404/.test(
        text,
      )
    ) {
      return { reason: 'not_found', detail };
    }
    if (
      /could not resolve host|failed to connect|connection refused|connection timed out|connection reset|unable to access|rpc failed|early eof|unexpected disconnect|ssl|tls|gnutls|schannel|recv failure|operation timed out/.test(
        text,
      )
    ) {
      return { reason: 'network_error', detail };
    }
    return { reason: 'unknown', detail };
  }
  const message = error instanceof Error ? error.message : '';
  if (/empty directory/i.test(message)) {
    return { reason: 'directory_not_empty' };
  }
  return { reason: 'unknown' };
}

function safeRepositoryHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return 'unknown';
  }
}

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

export interface ReservedProjectImport {
  directory: string;
  owned?: boolean;
  repository: { url: string; name: string } | null;
  gitArgs: readonly string[];
  markCloneStarted(): void;
  markCloneRejectedNonEmpty?(): void;
  cleanup(): Promise<void>;
}

export type ProjectCreationDeps = {
  root: typeof projectCreationRoot;
  git: typeof runGit;
  github: typeof resolveGhBinary;
};

export async function reserveNewProject(
  input: {
    directory?: string;
    name?: string;
    repositoryUrl?: string;
    directories?: readonly ProjectDirectory[];
    confirmImport?: (url: string, directory: string) => Promise<void>;
  },
  assertCurrent: () => void,
  deps: ProjectCreationDeps = { root: projectCreationRoot, git: runGit, github: resolveGhBinary },
): Promise<ReservedProjectImport> {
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
  let identity = owned ? await fs.lstat(directory, { bigint: true }) : null;
  let cloneStarted = false;
  let preserveExternalContents = false;
  const cleanup = async () => {
    if (!identity) return;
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
    if (owned) {
      if (cloneStarted) await fs.rm(directory, { recursive: true, force: true, maxRetries: 2 });
      else
        await fs.rmdir(directory).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
        });
      return;
    }
    if (!cloneStarted || preserveExternalContents) return;
    const physical = await fs.realpath(directory).catch(() => null);
    if (physical !== directory) return;
    const children = await fs.readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entryName of children) {
      await fs.rm(path.join(directory, entryName), { recursive: true, force: true, maxRetries: 2 });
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
    const gitArgs = ['-c', 'core.hooksPath='];
    if (repository) {
      if (input.confirmImport && (await fs.readdir(directory)).length)
        throwIpcError('INVALID_PARAMS', 'Choose an empty directory for cloning');
      await input.confirmImport?.(repository.url, directory);
      assertCurrent();
      if (
        new URL(repository.url).hostname === 'github.com' &&
        repository.url.startsWith('https:')
      ) {
        const gh = (await deps.github()).replaceAll('\\', '/');
        if (!/['\r\n]/.test(gh))
          gitArgs.push('-c', `credential.https://github.com.helper=!'${gh}' auth git-credential`);
      }
      if ((await fs.readdir(directory)).length)
        throwIpcError('INVALID_PARAMS', 'Choose an empty directory for cloning');
      requireCanonicalProjectDirectory(directory, await fs.realpath(directory));
      if (!owned) {
        identity = await fs.lstat(directory, { bigint: true });
      }
      assertCurrent();
    }
    return {
      directory,
      owned,
      repository,
      gitArgs,
      markCloneStarted: () => {
        cloneStarted = true;
      },
      markCloneRejectedNonEmpty: () => {
        preserveExternalContents = true;
      },
      cleanup,
    };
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

export async function runReservedRepositoryClone(
  reserved: ReservedProjectImport,
  options: {
    shallow?: boolean;
    signal?: AbortSignal;
    onProgress?: (progress: ProjectCloneProgress) => void;
    assertCurrent: () => void;
  },
  deps: Pick<ProjectCreationDeps, 'git'> = { git: runGit },
): Promise<void> {
  if (!reserved.repository) return;
  const startedAt = Date.now();
  const host = safeRepositoryHost(reserved.repository.url);
  log.info('Starting repository clone for new project', {
    host,
    shallow: options.shallow === true,
  });
  const cloneArgs = [
    ...reserved.gitArgs,
    'clone',
    '--progress',
    ...(options.shallow ? ['--depth', '1'] : []),
    '--',
    reserved.repository.url,
    reserved.directory,
  ];
  try {
    if (reserved.owned === false && (await fs.readdir(reserved.directory)).length) {
      throwIpcError('INVALID_PARAMS', 'Choose an empty directory for cloning');
    }
    reserved.markCloneStarted();
    await deps.git(cloneArgs, {
      timeoutMs: 60 * 60_000,
      cloneIdleTimeoutMs: 5 * 60_000,
      killProcessGroup: true,
      signal: options.signal,
      onCloneProgress: options.onProgress,
      extraEnv: {
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        GH_TOKEN: undefined,
        GITHUB_TOKEN: undefined,
        GIT_SSH_COMMAND: 'ssh -oBatchMode=yes -oStrictHostKeyChecking=yes',
      },
    });
    log.info('Repository clone completed for new project', {
      host,
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    const classified = classifyCloneError(error);
    if (classified.reason === 'directory_not_empty') {
      reserved.markCloneRejectedNonEmpty?.();
    }
    log.warn('Repository clone did not complete', {
      host,
      reason: classified.reason,
      durationMs: Date.now() - startedAt,
      ...(error instanceof GitRunError && error.exitCode !== null ? { exitCode: error.exitCode } : {}),
    });
    throw error;
  }
  options.assertCurrent();
}

export async function prepareNewProject(
  input: {
    directory?: string;
    name?: string;
    repositoryUrl?: string;
    shallow?: boolean;
    directories?: readonly ProjectDirectory[];
    confirmImport?: (url: string, directory: string) => Promise<void>;
    signal?: AbortSignal;
    onProgress?: (progress: ProjectCloneProgress) => void;
  },
  assertCurrent: () => void,
  deps: ProjectCreationDeps = { root: projectCreationRoot, git: runGit, github: resolveGhBinary },
): Promise<PreparedNewProject> {
  const reserved = await reserveNewProject(input, assertCurrent, deps);
  try {
    if (reserved.repository) {
      try {
        await runReservedRepositoryClone(
          reserved,
          {
            shallow: input.shallow,
            signal: input.signal,
            onProgress: input.onProgress,
            assertCurrent: () => {},
          },
          deps,
        );
      } catch (error) {
        if (error instanceof GitRunError && error.aborted) {
          throwIpcError('MUTATION_CANCELLED', 'Repository clone cancelled');
        }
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
    return { directory: reserved.directory, cleanup: reserved.cleanup };
  } catch (error) {
    try {
      await reserved.cleanup();
    } catch (cleanupError) {
      const busy = (cleanupError as NodeJS.ErrnoException).code === 'EBUSY';
      log.warn('Could not clean up the allocated directory after project creation failed', { busy });
    }
    throw error;
  }
}
