import { promises as fs, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  operationCheckpoint,
  operationWait,
  SnapshotOperationDeadlineError,
} from '../utils/operationBudget';

import {
  gitExec,
  type GitExecOpts,
  type GitExecResult,
} from '../worktree/gitExec';

const FILTER_DRIVER_CONFIG_KEY = /^filter\.(.*)\.(clean|smudge|process|required)$/is;
const COMMAND_ONLY_GIT_CONFIG_ENV = ['GIT_CONFIG'] as const;
let emptyHooksDirPath: string | null = null;
let emptyHooksDirPending: Promise<string> | null = null;
let emptyHooksDirExitRegistered = false;

export function cleanupEmptyHooksDirSync(): void {
  if (emptyHooksDirExitRegistered) {
    process.removeListener('exit', cleanupEmptyHooksDirSync);
    emptyHooksDirExitRegistered = false;
  }
  const dir = emptyHooksDirPath;
  emptyHooksDirPath = null;
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
  }
}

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

function isExecutableDriverKey(key: string): boolean {
  return (
    /^diff\.external$/i.test(key) ||
    FILTER_DRIVER_CONFIG_KEY.test(key) ||
    /^diff\..*\.(?:textconv|command)$/is.test(key) ||
    /^merge\..*\.driver$/is.test(key)
  );
}

function isBudgetOrAbortCause(cause: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (cause instanceof SnapshotOperationDeadlineError) return true;
  if (cause instanceof Error && cause.name === 'GitExecError') {
    const gitErr = cause as { timedOut?: unknown; aborted?: unknown };
    return gitErr.timedOut === true || gitErr.aborted === true;
  }
  return false;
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
  if (emptyHooksDirPath) {
    const alive = await fs.stat(emptyHooksDirPath).then((st) => st.isDirectory(), () => false);
    if (alive) return emptyHooksDirPath;
    emptyHooksDirPath = null;
  }
  if (!emptyHooksDirPending) {
    emptyHooksDirPending = fs
      .mkdtemp(path.join(os.tmpdir(), 'cindy-snapshot-hooks-'))
      .then((dir) => {
        emptyHooksDirPath = dir;
        if (!emptyHooksDirExitRegistered) {
          emptyHooksDirExitRegistered = true;
          process.once('exit', cleanupEmptyHooksDirSync);
        }
        return dir;
      })
      .finally(() => {
        emptyHooksDirPending = null;
      });
  }
  return emptyHooksDirPending;
}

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
    '-c',
    'submodule.recurse=false',
    ...STATIC_ISOLATION_DRIVER_OVERRIDES.flatMap(([key, value]) => ['-c', `${key}=${value}`]),
  ];
}

function overrideValue(key: string): string {
  return /\.required$/i.test(key) ? 'false' : '';
}

function withDisabledExternalDiffHelpers(args: readonly string[]): string[] {
  if (args[0] !== 'diff') return [...args];
  const extra: string[] = [];
  if (!args.includes('--no-textconv')) extra.push('--no-textconv');
  if (!args.includes('--no-ext-diff')) extra.push('--no-ext-diff');
  if (extra.length === 0) return [...args];
  return ['diff', ...extra, ...args.slice(1)];
}

function withoutCommandOnlyGitConfigEnv(opts?: GitExecOpts): GitExecOpts {
  const unsetEnv = opts?.unsetEnv
    ? [...new Set([...opts.unsetEnv, ...COMMAND_ONLY_GIT_CONFIG_ENV])]
    : [...COMMAND_ONLY_GIT_CONFIG_ENV];
  return { ...opts, unsetEnv };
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
      withoutCommandOnlyGitConfigEnv(opts),
    ));
  } catch (cause) {
    operationCheckpoint();
    if (isBudgetOrAbortCause(cause, opts?.signal)) {
      throw cause;
    }
    throw new SnapshotGitIsolationError(
      'snapshot git isolation could not read repository config; aborting automatic snapshot',
      { cause },
    );
  }
  return gitDriverIsolationArgs(stdout);
}

export function gitDriverIsolationArgs(stdout: string): string[] {
  const overrides = new Map<string, string>();
  for (const key of stdout.split('\0')) {
    if (!key || !isExecutableDriverKey(key)) continue;
    const canonical = canonicalGitConfigKey(key);
    if (/[=\r\n\uFFFD]/.test(canonical)) {
      throw new SnapshotGitIsolationError(
        'snapshot git isolation cannot safely override an executable driver key containing "=", line breaks, or non-UTF-8 bytes; aborting automatic snapshot',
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

function isExplicitlyDisabledGitBool(value: string): boolean {
  return /^(?:|false|no|off|[ \t\r\n\v\f]*[+-]?(?:0+|0x0+)[kmg]?)$/i.test(value);
}

export function parseConfiguredFilterDrivers(stdout: string): ReadonlySet<string> {
  const driverFields = new Map<string, Map<string, string>>();
  for (const entry of stdout.split('\0')) {
    if (!entry) continue;
    const nl = entry.indexOf('\n');
    const key = nl >= 0 ? entry.slice(0, nl) : entry;
    const value = nl >= 0 ? entry.slice(nl + 1) : 'true';
    const match = FILTER_DRIVER_CONFIG_KEY.exec(key);
    if (!match) continue;
    const driver = match[1];
    const field = match[2].toLowerCase();
    let fields = driverFields.get(driver);
    if (!fields) {
      fields = new Map<string, string>();
      driverFields.set(driver, fields);
    }
    fields.set(field, value);
  }
  const active = new Set<string>();
  for (const [driver, fields] of driverFields) {
    const hasCommand =
      (fields.get('clean')?.trim().length ?? 0) > 0
      || (fields.get('smudge')?.trim().length ?? 0) > 0
      || (fields.get('process')?.trim().length ?? 0) > 0;
    const requiredValue = fields.get('required');
    const required = requiredValue !== undefined && !isExplicitlyDisabledGitBool(requiredValue);
    if (hasCommand || required) {
      active.add(driver);
    }
  }
  return active;
}

export async function readConfiguredFilterDrivers(
  cwd: string,
  opts?: GitExecOpts,
): Promise<ReadonlySet<string>> {
  operationCheckpoint();
  const hooksPath = await operationWait(getEmptyHooksDir());
  const baseArgs = [
    '-c',
    `core.hooksPath=${toGitConfigPath(hooksPath)}`,
    '-c',
    'core.fsmonitor=',
    '-c',
    'core.useBuiltinFSMonitor=false',
  ];
  let stdout: string;
  try {
    ({ stdout } = await gitExec(
      [...baseArgs, 'config', '--null', '--list'],
      cwd,
      withoutCommandOnlyGitConfigEnv(opts),
    ));
  } catch (cause) {
    operationCheckpoint();
    if (isBudgetOrAbortCause(cause, opts?.signal)) {
      throw cause;
    }
    throw new SnapshotGitIsolationError(
      'snapshot git isolation could not read repository config; aborting automatic snapshot',
      { cause },
    );
  }
  return parseConfiguredFilterDrivers(stdout);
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
    return gitExec([...isolation, ...command], cwd, withoutCommandOnlyGitConfigEnv(opts));
  }
  if (!cwd) {
    throw new SnapshotGitIsolationError(
      'snapshot git isolation requires a repository path',
    );
  }
  const drivers = await discoveredDriverIsolationArgs(isolation, cwd, opts);
  return gitExec([...isolation, ...drivers, ...command], cwd, opts);
}
