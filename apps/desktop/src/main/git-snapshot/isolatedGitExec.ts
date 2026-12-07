/**
 * Snapshot Git invocations must not honor repository-local executable config.
 *
 * Turn-start snapshots now run by default on existing Git directories. A
 * complete attacker-supplied `.git/config` can set hooks, fsmonitor, filter
 * drivers, or diff textconv. Every snapshot `git` call overrides those keys.
 * Config enumeration is fail-closed: if drivers cannot be listed, the
 * snapshot is aborted instead of running unisolated Git.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { operationCheckpoint, operationWait } from '../utils/operationBudget';

import {
  gitExec,
  type GitExecOpts,
  type GitExecResult,
} from '../worktree/gitExec';

let emptyHooksDir: Promise<string> | null = null;

/**
 * Canonicalize a Git config key according to git-config(1) syntax:
 * section and variable names are case-insensitive, while subsection names
 * (between the first and last '.') are case-sensitive.
 */
function canonicalGitConfigKey(key: string): string {
  const firstDot = key.indexOf('.');
  if (firstDot === -1) return key.toLowerCase();
  const lastDot = key.lastIndexOf('.');
  if (firstDot === lastDot) return key.toLowerCase();
  return `${key.slice(0, firstDot).toLowerCase()}.${key.slice(firstDot + 1, lastDot)}.${key.slice(lastDot + 1).toLowerCase()}`;
}

const STATIC_ISOLATION_DRIVER_OVERRIDES: readonly (readonly [string, string])[] = [
  ['filter.lfs.clean', ''],
  ['filter.lfs.smudge', ''],
  ['filter.lfs.process', ''],
  ['filter.lfs.required', 'false'],
  ['diff.external', ''],
];

const STATIC_ISOLATION_DRIVER_KEYS: ReadonlySet<string> = new Set(
  STATIC_ISOLATION_DRIVER_OVERRIDES.map(([key]) => canonicalGitConfigKey(key)),
);

const CONFIG_NEUTRAL_EXTRA_ENV_KEYS: ReadonlySet<string> = new Set([
  'GIT_INDEX_FILE',
  'GIT_OPTIONAL_LOCKS',
  'LC_ALL',
  'LANG',
  'LANGUAGE',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
]);

interface DriverIsolationScope {
  readonly repoKey: string;
  drivers?: readonly string[];
  usedRepairSafeDirectory?: boolean;
}

const driverIsolationScope = new AsyncLocalStorage<DriverIsolationScope>();

function normalizeRepoScopeKey(repoPath: string): string {
  const resolved = path.resolve(repoPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function hasConfigNeutralExtraEnv(extraEnv?: Record<string, string>): boolean {
  if (!extraEnv) return true;
  for (const key of Object.keys(extraEnv)) {
    if (!CONFIG_NEUTRAL_EXTRA_ENV_KEYS.has(key)) return false;
  }
  return true;
}

/**
 * Reuses discovered repository driver overrides across multiple isolated Git
 * calls within a single snapshot operation for the same repository.
 * Never persists across operations so later `.git/config` changes are always
 * re-enumerated.
 */
export function withScopedGitDriverIsolation<T>(
  repoPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  return driverIsolationScope.run(
    { repoKey: normalizeRepoScopeKey(repoPath) },
    fn,
  );
}

function isExecutableDriverKey(key: string): boolean {
  return (
    /^diff\.external$/i.test(key) ||
    /^filter\..+\.(?:clean|smudge|process|required)$/is.test(key) ||
    /^diff\..+\.(?:textconv|command)$/is.test(key) ||
    /^merge\..+\.driver$/is.test(key)
  );
}

export class SnapshotGitIsolationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'SnapshotGitIsolationError';
    if (options?.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }
}

function toGitConfigPath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

async function getEmptyHooksDir(): Promise<string> {
  if (!emptyHooksDir) {
    emptyHooksDir = fs.mkdtemp(path.join(os.tmpdir(), 'cindy-snapshot-hooks-'));
  }
  return emptyHooksDir;
}

/**
 * Returns `-c core.hooksPath=<emptyDir>` args to disable repository hooks
 * (including `reference-transaction` during `git update-ref`) without spawning
 * extra Git config queries or creating a temp directory per call.
 */
export async function snapshotNoHooksArgs(): Promise<string[]> {
  operationCheckpoint();
  const hooksPath = await operationWait(getEmptyHooksDir());
  return ['-c', `core.hooksPath=${toGitConfigPath(hooksPath)}`];
}

export function snapshotGitIsolationArgs(hooksPath: string): string[] {
  return [
    '-c',
    `core.hooksPath=${toGitConfigPath(hooksPath)}`,
    '-c',
    'core.fsmonitor=',
    '-c',
    'core.useBuiltinFSMonitor=false',
    ...STATIC_ISOLATION_DRIVER_OVERRIDES.flatMap(([key, value]) => ['-c', `${key}=${value}`]),
  ];
}

function overrideValue(key: string): string {
  return /\.required$/i.test(key) ? 'false' : '';
}

function withDisabledExternalDiffHelpers(args: readonly string[]): string[] {
  const idx = args.indexOf('diff');
  if (idx === -1) return [...args];
  const extra: string[] = [];
  if (!args.includes('--no-textconv')) extra.push('--no-textconv');
  if (!args.includes('--no-ext-diff')) extra.push('--no-ext-diff');
  if (extra.length === 0) return [...args];
  return [...args.slice(0, idx + 1), ...extra, ...args.slice(idx + 1)];
}

async function discoveredDriverIsolationArgs(
  isolation: readonly string[],
  cwd: string,
  opts?: GitExecOpts,
): Promise<string[]> {
  let stdout: string;
  try {
    ({ stdout } = await gitExec(
      [...isolation, 'config', '--null', '--name-only', '--list'],
      cwd,
      opts,
    ));
  } catch (cause) {
    throw new SnapshotGitIsolationError(
      'snapshot git isolation could not read repository config; aborting automatic snapshot',
      { cause },
    );
  }
  return gitDriverIsolationArgs(stdout);
}

/**
 * Convert a NUL-separated list of Git config keys into inert driver overrides,
 * excluding keys already statically overridden by `snapshotGitIsolationArgs`.
 *
 * Fails closed when an executable driver key contains `=` or line breaks,
 * because Git's `-c name=value` parser splits at the first `=` and cannot
 * override a subsection containing `=`.
 */
export function gitDriverIsolationArgs(stdout: string): string[] {
  const overrides = new Map<string, string>();
  for (const key of stdout.split('\0')) {
    if (!key || !isExecutableDriverKey(key)) continue;
    const canonical = canonicalGitConfigKey(key);
    if (/[=\r\n]/.test(canonical)) {
      throw new SnapshotGitIsolationError(
        'snapshot git isolation cannot safely override an executable driver key containing "=" or line breaks; aborting automatic snapshot',
      );
    }
    if (STATIC_ISOLATION_DRIVER_KEYS.has(canonical)) continue;
    overrides.set(canonical, overrideValue(canonical));
  }
  const args: string[] = [];
  for (const [key, value] of overrides) {
    args.push('-c', `${key}=${value}`);
  }
  return args;
}

export async function isolatedGitExec(
  args: readonly string[],
  cwd?: string,
  opts?: GitExecOpts,
): Promise<GitExecResult> {
  operationCheckpoint();
  const hooksPath = await operationWait(getEmptyHooksDir());
  const isolation = snapshotGitIsolationArgs(hooksPath);
  const command = withDisabledExternalDiffHelpers(args);
  if (command[0] === 'config') {
    return gitExec([...isolation, ...command], cwd, opts);
  }
  if (!cwd) {
    throw new SnapshotGitIsolationError(
      'snapshot git isolation requires a repository path',
    );
  }
  const scope = driverIsolationScope.getStore();
  const canUseScope =
    scope !== undefined &&
    normalizeRepoScopeKey(cwd) === scope.repoKey &&
    hasConfigNeutralExtraEnv(opts?.extraEnv);
  const allowSafeDirectoryRepair = opts?.repairSafeDirectory !== false;
  let drivers: readonly string[];
  if (
    canUseScope &&
    scope.drivers !== undefined &&
    (!scope.usedRepairSafeDirectory || allowSafeDirectoryRepair)
  ) {
    drivers = scope.drivers;
  } else {
    const discovered = await discoveredDriverIsolationArgs(isolation, cwd, opts);
    if (canUseScope && (scope.drivers === undefined || !allowSafeDirectoryRepair)) {
      scope.drivers = Object.freeze([...discovered]);
      scope.usedRepairSafeDirectory = allowSafeDirectoryRepair;
    }
    drivers = discovered;
  }
  return gitExec([...isolation, ...drivers, ...command], cwd, opts);
}
