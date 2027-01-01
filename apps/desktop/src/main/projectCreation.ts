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
    if (/no space left on device|enospc/.test(text)) {
      return { reason: 'disk_full', detail };
    }
    if (/already exists and is not an empty directory/.test(text)) {
      return { reason: 'directory_not_empty', detail };
    }
    if (
      /authentication failed|permission denied \((?:publickey|password|keyboard-interactive|gssapi)|permission to [^\n]+ denied|could not read username|could not read password|terminal prompts disabled|returned error:\s*40[13]|host key verification failed|invalid username or (?:password|token)/.test(
        text,
      ) ||
      /^\s*remote:.*\baccess denied\b/m.test(text)
    ) {
      return { reason: 'auth_failed', detail };
    }
    if (
      /repository\s+(?:.*\s+)?not found|does not appear to be a git repository|returned error:\s*404/.test(
        text,
      )
    ) {
      return { reason: 'not_found', detail };
    }
    if (
      (/unable to access ['"]?https?:\/\//.test(text) && !/returned error:\s*4\d\d/.test(text)) ||
      /could not resolve host|could not resolve proxy|proxy connect aborted|failed to connect|couldn't connect to server|could not connect to server|connection refused|connection timed out|connection reset|connection closed by remote host|ssh: connect to host|(?:kex|ssh)_exchange_identification|network is unreachable|no route to host|temporary failure in name resolution|name or service not known|broken pipe|rpc failed|early eof|unexpected disconnect|empty reply from server|ssl[_ ](?:connect|read|error)|ssl certificate|ssl peer certificate|ssl routines|ssl:|tls handshake|tls[_ ]connect|gnutls[_ ]|schannel:|unable to get local issuer certificate|self[- ]signed certificate|certificate verify failed|recv failure|operation timed out|returned error:\s*5\d\d/.test(
        text,
      )
    ) {
      return { reason: 'network_error', detail };
    }
    if (/could not read from remote repository/.test(text)) {
      return { reason: 'not_found', detail };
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

export async function projectCreationRootDetails(): Promise<{ path: string; source: 'setting' | 'inferred' | 'default' }> {
  const configured = readProjectsRootDirectory();
  if (configured) return { path: configured, source: 'setting' };
  const hidden = new Set(
    loadSidebarSettingsSnapshot().hiddenProjectKeys.map((key) =>
      projectKeyComparisonKey(key, process.platform),
    ),
  );
  const catalog = await listRegisteredProjectPaths(getDbClient());
  const inferred = inferProjectsRoot(
    catalog.filter((row) => !hidden.has(projectKeyComparisonKey(`local:${row}`, process.platform))),
  );
  return inferred ? { path: inferred, source: 'inferred' } : { path: path.join(homedir(), 'Projects'), source: 'default' };
}

export async function projectCreationRoot(): Promise<string> {
  return (await projectCreationRootDetails()).path;
}

function numberedFolder(name: string, suffix: number) {
  return suffix === 1 ? name : `${name}-${suffix}`;
}

async function resolveMissingProjectRoot(target: string): Promise<string> {
  const missing: string[] = [];
  let current = target;
  while (path.dirname(current) !== current) {
    missing.unshift(path.basename(current));
    current = path.dirname(current);
    try {
      const real = await fs.realpath(current);
      if (!(await fs.stat(real, { bigint: true })).isDirectory()) return target;
      const normalized = validateLocalProjectDirectory(path.join(real, ...missing));
      return normalized.ok ? normalized.workingDir : target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return target;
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
    base = await resolveMissingProjectRoot(base);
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
  markCloneCleanupUnconfirmed?(): void;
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
    importParent?: string;
    previewPath?: string;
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
    const root = input.importParent ?? await deps.root();
    assertCurrent();
    const lexical = validateLocalProjectDirectory(root);
    if (!lexical.ok) throwIpcError('INVALID_PARAMS', lexical.message);
    if (!input.importParent && path.dirname(lexical.workingDir) !== lexical.workingDir) {
      await fs.mkdir(root, { recursive: true });
    }
    const valid = await validateExistingLocalProjectDirectory(root);
    if (!valid.ok) throwIpcError('INVALID_PARAMS', valid.message);
    if (input.importParent) requireCanonicalProjectDirectory(root, valid.workingDir);
    const name = projectCreationFolderName(input.name || repository?.name || 'Project');
    for (let suffix = 1; suffix <= 1000; suffix++) {
      assertCurrent();
      directory = path.join(valid.workingDir, numberedFolder(name, suffix));
      if (input.previewPath && directory !== input.previewPath) continue;
      try {
        await fs.mkdir(directory);
        owned = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (input.previewPath) throwIpcError('PRECONDITION_FAILED', 'Project directory preview changed');
      }
    }
    if (!owned) throwIpcError('ALREADY_EXISTS', 'Could not allocate a project directory');
  }
  const identity = owned ? await fs.lstat(directory, { bigint: true }) : null;
  let cloneCleanupUnconfirmed = false;
  let cloneStarted = false;
  const cleanup = async () => {
    if (cloneCleanupUnconfirmed || !identity || identity.ino === 0n) return;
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
    if (cloneStarted) await fs.rm(directory, { recursive: true, force: true, maxRetries: 2 });
    else
      await fs.rmdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
      });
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
      markCloneCleanupUnconfirmed: () => {
        cloneCleanupUnconfirmed = true;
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
    if (error instanceof GitRunError && error.cloneCleanupUnconfirmed === true) {
      reserved.markCloneCleanupUnconfirmed?.();
    }
    const classified = classifyCloneError(error);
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
    importParent?: string;
    previewPath?: string;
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
