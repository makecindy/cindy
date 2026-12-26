import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createLogger } from '../logger.js';
import { gitExec, GitExecError, type GitExecOpts, type GitExecResult } from './gitExec.js';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits.js';

const log = createLogger('readOnlyGit');

export interface ReadOnlyGitBudget {
  signal?: AbortSignal;
  timeoutMs?: number;
  deadlineAtMs?: number;
  assertBeforeSpawn?: () => void;
}

export const READ_ONLY_GIT_TIMEOUT_MS = 10_000;

export class ReadOnlyGitUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`Read-only Git unavailable: ${reason}`);
    this.name = 'ReadOnlyGitUnavailableError';
  }
}

export function createReadOnlyGitBudget(
  budget: ReadOnlyGitBudget = {},
): Required<Pick<ReadOnlyGitBudget, 'timeoutMs' | 'deadlineAtMs'>> & ReadOnlyGitBudget {
  const timeoutMs = budget.timeoutMs ?? READ_ONLY_GIT_TIMEOUT_MS;
  const deadlineAtMs = budget.deadlineAtMs ?? performance.now() + timeoutMs;
  return { ...budget, timeoutMs, deadlineAtMs };
}

export const READ_ONLY_GIT_ENV = {
  LC_ALL: 'C',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_NO_LAZY_FETCH: '1',
} as const;

export function readOnlyGitOptions(budget: ReadOnlyGitBudget = {}): GitExecOpts {
  return {
    repairSafeDirectory: false,
    disableAutoMaintenance: true,
    disableFsMonitor: true,
    avoidMacGitInstallPrompt: true,
    extraEnv: { ...READ_ONLY_GIT_ENV },
    ...(budget.signal ? { signal: budget.signal } : {}),
    ...(budget.timeoutMs !== undefined ? { timeoutMs: budget.timeoutMs } : {}),
    ...(budget.deadlineAtMs !== undefined ? { deadlineAtMs: budget.deadlineAtMs } : {}),
    ...(budget.assertBeforeSpawn ? { assertBeforeSpawn: budget.assertBeforeSpawn } : {}),
  };
}

const NO_LAZY_FETCH_MAJOR = 2;
const NO_LAZY_FETCH_MINOR = 45;

let gitVersion: { key: string; value: [number, number] } | null = null;

function gitBinaryKey(): string {
  return process.platform === 'win32' ? (process.env.PATH ?? process.env.Path ?? '') : (process.env.PATH ?? '');
}

async function readGitVersion(budget: ReadOnlyGitBudget): Promise<[number, number] | null> {
  const key = gitBinaryKey();
  if (gitVersion?.key === key) return gitVersion.value;
  let value: [number, number] | null = null;
  try {
    const { stdout } = await gitExec(['--version'], undefined, readOnlyGitOptions(budget));
    const match = /(\d+)\.(\d+)/.exec(stdout);
    if (match) value = [Number(match[1]), Number(match[2])];
  } catch {
    value = null;
  }
  if (value) gitVersion = { key, value };
  return value;
}

function supportsNoLazyFetch(version: [number, number] | null): boolean {
  if (!version) return false;
  if (version[0] !== NO_LAZY_FETCH_MAJOR) return version[0] > NO_LAZY_FETCH_MAJOR;
  return version[1] >= NO_LAZY_FETCH_MINOR;
}

async function configOrAbsent(
  args: readonly string[],
  cwd: string,
  options: GitExecOpts,
): Promise<string | null> {
  try {
    return (await gitExec(args, cwd, options)).stdout;
  } catch (error) {
    if (error instanceof GitExecError && error.exitCode === 1) return null;
    throw error;
  }
}

async function isPartialClone(cwd: string, budget: ReadOnlyGitBudget): Promise<boolean | 'unknown'> {
  try {
    const options = readOnlyGitOptions(budget);
    const extension = await configOrAbsent(['config', '--get', 'extensions.partialClone'], cwd, options);
    const promisors = extension?.trim()
      ? null
      : await configOrAbsent(['config', '--get-regexp', '^remote\\..*\\.promisor$'], cwd, options);
    return Boolean(extension?.trim()) || Boolean(promisors?.trim());
  } catch {
    return 'unknown';
  }
}

export async function assertReadOnlyGitReady(cwd: string, budget: ReadOnlyGitBudget): Promise<void> {
  const version = await readGitVersion(budget);
  if (supportsNoLazyFetch(version)) return;
  const partial = await isPartialClone(cwd, budget);
  if (partial === true) {
    throw new ReadOnlyGitUnavailableError('GIT_NO_LAZY_FETCH is not supported by this Git');
  }
  if (partial === 'unknown') {
    throw new ReadOnlyGitUnavailableError('Cannot prove this repository is not a partial clone');
  }
}

export function readOnlyGitExec(
  args: readonly string[],
  cwd: string | undefined,
  budget: ReadOnlyGitBudget = {},
  overrides: GitExecOpts = {},
): Promise<GitExecResult> {
  return gitExec(args, cwd, {
    ...readOnlyGitOptions(budget),
    ...overrides,
    disableFsMonitor: true,
    extraEnv: { ...READ_ONLY_GIT_ENV, ...overrides.extraEnv },
  });
}

async function configuredFilterDrivers(cwd: string, budget: ReadOnlyGitBudget, kinds: string): Promise<Set<string>> {
  const names = await configOrAbsent(
    ['config', '--name-only', '-z', '--get-regexp', `^filter\\..*\\.(${kinds})$`],
    cwd,
    readOnlyGitOptions(budget),
  );
  return new Set(
    (names ?? '').split('\0').filter(Boolean).map((name) => name.slice('filter.'.length, name.lastIndexOf('.'))),
  );
}

async function assertNoPopulatedSubmodule(cwd: string, budget: ReadOnlyGitBudget): Promise<void> {
  let stdout: string;
  try {
    ({ stdout } = await readOnlyGitExec(['ls-files', '-z', '--stage'], cwd, budget, { maxBuffer: GIT_LISTING_MAX_BUFFER }));
  } catch (error) {
    if (error instanceof GitExecError && error.cause?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new ReadOnlyGitUnavailableError('index is too large to check for submodules');
    }
    throw error;
  }
  for (const entry of stdout.split('\0')) {
    if (!entry.startsWith('160000 ')) continue;
    const gitlink = entry.slice(entry.indexOf('\t') + 1);
    const populated = await lstat(path.join(cwd, gitlink, '.git')).then(() => true, () => false);
    if (populated) throw new ReadOnlyGitUnavailableError('a populated submodule may run its own filters');
  }
}

export async function readOnlyStatusArgs(cwd: string, budget: ReadOnlyGitBudget): Promise<string[]> {
  const drivers = await configuredFilterDrivers(cwd, budget, 'clean|process');
  await assertNoPopulatedSubmodule(cwd, budget);
  const args: string[] = [];
  for (const driver of drivers) {
    if (driver.includes('=')) throw new ReadOnlyGitUnavailableError('filter driver name contains "="');
    args.push('-c', `filter.${driver}.clean=`, '-c', `filter.${driver}.process=`, '-c', `filter.${driver}.required=false`);
  }
  return [...args, 'status', '--ignore-submodules=dirty'];
}

export async function assertMergeTreeRunsNoProgram(cwd: string, budget: ReadOnlyGitBudget): Promise<void> {
  const drivers = await configOrAbsent(
    ['config', '--name-only', '-z', '--get-regexp', '^merge\\..*\\.driver$'],
    cwd,
    readOnlyGitOptions(budget),
  );
  if (drivers?.split('\0').some(Boolean)) {
    throw new ReadOnlyGitUnavailableError('a custom merge driver would run');
  }
  const renormalize = await configOrAbsent(
    ['config', '--type=bool', '--get', 'merge.renormalize'],
    cwd,
    readOnlyGitOptions(budget),
  );
  if (renormalize?.trim() !== 'true') return;
  if ((await configuredFilterDrivers(cwd, budget, 'clean|smudge|process')).size > 0) {
    throw new ReadOnlyGitUnavailableError('merge.renormalize would run filter drivers');
  }
}

export function isMissingObjectError(error: unknown): boolean {
  if (!(error instanceof GitExecError)) return false;
  return /missing (?:tree|blob|commit|object)|unable to read tree|promisor|partial clone|bad (?:tree|blob|commit)? ?object/i
    .test(error.stderr);
}

async function removeTemporaryDirectory(directory: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await rm(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 2) {
        log.warn('temporary read-only object store could not be removed', {
          directory,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

export async function withTemporaryObjectStore<T>(
  cwd: string,
  budget: ReadOnlyGitBudget,
  run: (extraEnv: Record<string, string>) => Promise<T>,
): Promise<T> {
  const { stdout } = await readOnlyGitExec(
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    cwd,
    budget,
  );
  const commonDir = stdout.trim();
  if (!commonDir) throw new ReadOnlyGitUnavailableError('Git reported no common directory');
  const objectsDir = path.join(commonDir, 'objects');
  if (/[\r\n]/.test(objectsDir)) {
    throw new ReadOnlyGitUnavailableError('object directory contains a line break');
  }
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'cindy-readonly-objects-'));
  const objectDirectory = path.join(temporary, 'objects');
  try {
    await mkdir(path.join(objectDirectory, 'info'), { recursive: true });
    await writeFile(path.join(objectDirectory, 'info', 'alternates'), `${objectsDir}\n`, 'utf8');
    return await run({ GIT_OBJECT_DIRECTORY: objectDirectory });
  } finally {
    await removeTemporaryDirectory(temporary);
  }
}
