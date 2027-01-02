import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import type { IpcErrorCode } from '../../../shared/ipc-errors.js';
import { releaseCachePath, retainCachePath } from './cacheLease.js';

const GIT_OPERATION_TIMEOUT_MS = 5 * 60 * 1000;

async function renameWithRetry(from: string, to: string): Promise<void> {
  const transient = new Set(['EBUSY', 'EACCES', 'EPERM', 'ENOTEMPTY']);
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.promises.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (attempt >= 3 || !code || !transient.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}
export const MIN_GIT_VERSION = { major: 2, minor: 25 } as const;

export class MarketGitError extends Error {
  diagnostics?: Awaited<ReturnType<typeof describeCloneFailure>>;

  constructor(
    readonly code: Extract<
      IpcErrorCode,
      | 'MARKET_GIT_UNAVAILABLE'
      | 'MARKET_CLONE_AUTH_FAILED'
      | 'MARKET_CLONE_FAILED'
      | 'MARKET_REF_NOT_FOUND'
    >,
    message: string,
  ) {
    super(message);
    this.name = 'MarketGitError';
  }
}

export interface GitExecResult {
  stdout: string;
  stderr: string;
}

export type GitExecutor = (
  args: readonly string[],
  options: { cwd?: string; timeoutMs: number },
) => Promise<GitExecResult>;

export const defaultExecutor: GitExecutor = (args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.longpaths=true', ...args],
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
          GIT_ASKPASS: '',
          SSH_ASKPASS: '',
          LC_ALL: 'C',
        },
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stderr }));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });

function errorText(error: unknown): string {
  if (error && typeof error === 'object') {
    const stderr = 'stderr' in error ? String((error as { stderr?: unknown }).stderr ?? '') : '';
    const message = error instanceof Error ? error.message : String(error);
    return `${message}\n${stderr}`;
  }
  return String(error);
}

export function redactAbsolutePaths(text: string): string {
  const urls: string[] = [];
  const masked = text.replace(/\b(?:https?|ssh|git):\/\/[^\s"'<>|]+/gi, (match) => {
    urls.push(match);
    return `\u0000URL${urls.length - 1}\u0000`;
  });
  return (
    masked
      .replace(/[A-Za-z]:\\[^\s"'<>|]*/g, '<path>')
      .replace(/\\\\[^\s"'<>|]+/g, '<path>')
      .replace(/\/(?:[^\s"'<>|/]+\/)+[^\s"'<>|/]*/g, '<path>')
      .replace(/~\/[^\s"'<>|]*/g, '<path>')
      .replace(/\u0000URL(\d+)\u0000/g, (_, index: string) => {
        const url = urls[Number(index)];
        if (url === undefined) return '<path>';
        return url.replace(/^((?:https?|ssh|git):\/\/)[^/@\s]+@/i, '$1***@');
      })
  );
}

function sanitizeGitDetail(error: unknown, internalPaths: readonly string[]): string {
  const raw =
    error && typeof error === 'object' && 'stderr' in error && (error as { stderr?: unknown }).stderr
      ? String((error as { stderr?: unknown }).stderr)
      : errorText(error);
  let text = raw;
  for (const internalPath of internalPaths) {
    text = text.split(internalPath).join('<marketplace>');
  }
  text = text.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1***@');
  text = text.replace(/((?:https?|ssh):\/\/)[^\s/@]+@/gi, '$1***@');
  text = redactAbsolutePaths(text);
  // eslint-disable-next-line no-control-regex
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
  return text.trim().slice(0, 512);
}

export function classifyGitFailure(
  error: unknown,
  internalPaths: readonly string[] = [],
): MarketGitError {
  const text = errorText(error);
  const detail = sanitizeGitDetail(error, internalPaths);
  if (/Remote branch \S+ not found|Couldn't find remote ref|couldn't find remote ref/i.test(text)) {
    return new MarketGitError('MARKET_REF_NOT_FOUND', detail);
  }
  if (/Authentication failed|could not read Username|Repository not found|Permission denied \(publickey\)|Host key verification failed|Could not read from remote repository|SAML SSO/i.test(text)) {
    return new MarketGitError('MARKET_CLONE_AUTH_FAILED', detail);
  }
  return new MarketGitError('MARKET_CLONE_FAILED', detail);
}

const FIXED_GIT_OPTIONS = new Set(['--filter=blob:none', '--no-checkout', '--detach', '--']);

export function describeGitFailure(error: unknown, args: readonly string[], cwd?: string) {
  const { code, signal, killed } = Object(error) as { code?: unknown; signal?: unknown; killed?: unknown };
  const errorCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : null;
  const exitCode = typeof code === 'number' ? code : null;
  const signalName = typeof signal === 'string' && /^SIG[A-Z0-9]{1,16}$/.test(signal) ? signal : null;
  const fixed = args.filter((arg, index) =>
    index === 0 || (index === 1 && args[0] === 'sparse-checkout') || FIXED_GIT_OPTIONS.has(arg));
  const redacted = args.length - fixed.length;
  return {
    gitArgs: [...fixed, ...(redacted > 0 ? [`<redacted:${redacted}>`] : [])].join(' ') || null,
    outcome: errorCode === 'ENOENT' && cwd === undefined ? 'git-not-found'
      : errorCode ? 'error'
        : killed === true ? 'timeout'
          : signalName ? 'signal'
            : exitCode === null ? 'unknown' : 'exit',
    exitCode,
    signal: signalName,
    errorCode,
  };
}

async function pathState(target: string): Promise<'present' | 'missing' | 'unknown'> {
  try {
    await fs.promises.lstat(target);
    return 'present';
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'unknown';
  }
}

function processCwdBytes(): number | null {
  try {
    return Buffer.byteLength(process.cwd());
  } catch {
    return null;
  }
}

async function describeCloneFailure(
  error: unknown,
  command: { args: readonly string[]; cwd?: string } | undefined,
  stagingPath: string,
) {
  const cwd = command?.cwd;
  const target = cwd ?? stagingPath;
  const gitDir = path.join(target, '.git');
  return {
    ...describeGitFailure(error, command?.args ?? [], command ? cwd : stagingPath),
    cwdKind: !command ? null : cwd === undefined ? 'process' : cwd === stagingPath ? 'staging' : 'destination',
    cwdBytes: !command ? null : cwd === undefined ? processCwdBytes() : Buffer.byteLength(cwd),
    targetBytes: Buffer.byteLength(target),
    targetState: await pathState(target),
    targetGitDirBytes: Buffer.byteLength(gitDir),
    targetGitDirState: await pathState(gitDir),
  };
}

export async function locateGit(): Promise<{ gitLocation: string; gitPathBytes: number | null }> {
  const env = process.env;
  const roots = [
    ['user', os.homedir()],
    ['program-files', env.ProgramFiles],
    ['program-files', env['ProgramFiles(x86)']],
    ['program-files', env.ProgramW6432],
    ['system', env.SystemRoot],
  ] as const;
  let unreadable = false;
  for (const entry of (env.PATH ?? '').split(path.delimiter)) {
    const dir = entry.replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const name of process.platform === 'win32' ? ['git.com', 'git.exe'] : ['git']) {
      const candidate = path.join(dir, name);
      try {
        if (!(await fs.promises.stat(candidate)).isFile()) continue;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') unreadable = true;
        continue;
      }
      const root = roots.find(([, base]) => {
        const relative = base ? path.relative(base, candidate) : '..';
        return !relative.startsWith('..') && !path.isAbsolute(relative);
      });
      return { gitLocation: root?.[0] ?? 'other', gitPathBytes: Buffer.byteLength(candidate) };
    }
  }
  return { gitLocation: unreadable ? 'unknown' : 'not-found', gitPathBytes: null };
}

export function fullGitVersion(stdout: string): string | null {
  return /^git version (\d+(?:\.(?:\d+|windows|vfs|rc\d+))+)/.exec(stdout)?.[1] ?? null;
}

export async function gitVersion(
  executor: GitExecutor = defaultExecutor,
): Promise<{ major: number; minor: number } | null> {
  try {
    const { stdout } = await executor(['--version'], { timeoutMs: 10_000 });
    const match = /git version (\d+)\.(\d+)/.exec(stdout);
    if (!match) return null;
    return { major: Number(match[1]), minor: Number(match[2]) };
  } catch {
    return null;
  }
}

export function isGitVersionSupported(version: { major: number; minor: number }): boolean {
  if (version.major !== MIN_GIT_VERSION.major) return version.major > MIN_GIT_VERSION.major;
  return version.minor >= MIN_GIT_VERSION.minor;
}

async function defaultBranchName(
  cwd: string,
  executor: GitExecutor,
): Promise<string | null> {
  try {
    const { stdout } = await executor(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
      cwd,
      timeoutMs: 10_000,
    });
    const value = stdout.trim();
    const slash = value.indexOf('/');
    const branch = slash >= 0 ? value.slice(slash + 1) : value;
    return branch.length > 0 ? branch : null;
  } catch {
    return null;
  }
}

async function resolveCommitRef(
  cwd: string,
  spec: string,
  executor: GitExecutor,
): Promise<string | null> {
  try {
    const { stdout } = await executor(['rev-parse', '--verify', '--quiet', `${spec}^{commit}`], {
      cwd,
      timeoutMs: 10_000,
    });
    const commit = stdout.trim();
    return commit.length > 0 ? commit : null;
  } catch {
    return null;
  }
}

async function checkoutDetachedRef(
  cwd: string,
  ref: string,
  executor: GitExecutor,
  timeoutMs: number,
): Promise<void> {
  const direct = await resolveCommitRef(cwd, ref, executor);
  const remoteBranch =
    direct === null && !ref.startsWith('refs/')
      ? await resolveCommitRef(cwd, `refs/remotes/origin/${ref}`, executor)
      : null;
  await executor(['checkout', '--detach', direct ?? remoteBranch ?? ref], { cwd, timeoutMs });
}

export async function cloneMarketplace(
  input: { url: string; ref?: string; sparsePaths: readonly string[] },
  destPath: string,
  gitExecutor: GitExecutor = defaultExecutor,
  inspect?: (repoDir: string, phase: 'cloned' | 'checked-out') => Promise<void>,
): Promise<string> {
  const stagingPath = path.join(path.dirname(destPath), `.staging-${crypto.randomBytes(11).toString('base64url')}`);
  const timeoutMs = GIT_OPERATION_TIMEOUT_MS;
  let failed: { error: unknown; args: readonly string[]; cwd?: string } | undefined;
  const executor: GitExecutor = async (args, options) => {
    try {
      return await gitExecutor(args, options);
    } catch (error) {
      failed = { error, args, cwd: options.cwd };
      throw error;
    }
  };
  retainCachePath(stagingPath);
  try {
    if (input.sparsePaths.length === 0) {
      await executor(['clone', input.url, stagingPath], { timeoutMs });
      await inspect?.(stagingPath, 'cloned');
      if (input.ref) {
        await checkoutDetachedRef(stagingPath, input.ref, executor, timeoutMs);
      }
    } else {
      await executor(
        ['clone', '--filter=blob:none', '--no-checkout', input.url, stagingPath],
        { timeoutMs },
      );
      await inspect?.(stagingPath, 'cloned');
      await executor(['sparse-checkout', 'set', '--', ...input.sparsePaths], {
        cwd: stagingPath,
        timeoutMs,
      });
      if (input.ref) {
        await checkoutDetachedRef(stagingPath, input.ref, executor, timeoutMs);
      } else {
        const target = (await defaultBranchName(stagingPath, executor)) ?? 'HEAD';
        await executor(['checkout', target], { cwd: stagingPath, timeoutMs });
      }
    }
    await inspect?.(stagingPath, 'checked-out');
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    await renameWithRetry(stagingPath, destPath);
    return await currentRevision(destPath, executor);
  } catch (error) {
    const command = failed?.error === error ? failed : undefined;
    const failure = classifyGitFailure(error, [stagingPath, destPath]);
    failure.diagnostics = await describeCloneFailure(error, command, stagingPath).catch(() => undefined);
    await fs.promises.rm(stagingPath, { recursive: true, force: true }).catch(() => undefined);
    throw failure;
  } finally {
    releaseCachePath(stagingPath);
  }
}

export async function fetchMarketplace(
  marketPath: string,
  ref: string | undefined,
  executor: GitExecutor = defaultExecutor,
  cwd?: string,
): Promise<string> {
  const workDir = cwd ?? marketPath;
  const timeoutMs = GIT_OPERATION_TIMEOUT_MS;
  try {
    if (ref) {
      await executor(['fetch', 'origin', ref], { cwd: workDir, timeoutMs });
      await executor(['reset', '--hard', 'FETCH_HEAD'], { cwd: workDir, timeoutMs });
    } else {
      await executor(['pull', '--ff-only'], { cwd: workDir, timeoutMs });
    }
    const revision = await currentRevision(workDir, executor);
    const { stdout } = await executor(['rev-parse', '--verify', `${ref ? 'FETCH_HEAD' : '@{u}'}^{commit}`], {
      cwd: workDir,
      timeoutMs: 10_000,
    });
    if (stdout.trim() !== revision) {
      throw new Error('The checked-out commit is not the fetched target');
    }
    return revision;
  } catch (error) {
    throw classifyGitFailure(error, [workDir]);
  }
}

export async function currentRevision(
  marketPath: string,
  executor: GitExecutor = defaultExecutor,
): Promise<string> {
  const { stdout } = await executor(['rev-parse', 'HEAD'], {
    cwd: marketPath,
    timeoutMs: 10_000,
  });
  return stdout.trim();
}

export async function isCleanMarketCheckout(cwd: string, executor: GitExecutor = defaultExecutor): Promise<boolean> {
  const { stdout } = await executor(['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status',
    '--porcelain=v1', '--ignored', '--untracked-files=all', '--ignore-submodules=none'], { cwd, timeoutMs: 10_000 });
  return stdout.length === 0;
}

export async function hasBranchConditionalConfig(
  executor: GitExecutor = defaultExecutor,
  cwd?: string,
): Promise<boolean> {
  try {
    const { stdout } = await executor(['config', '--list', '--name-only'], {
      ...(cwd ? { cwd } : {}),
      timeoutMs: 10_000,
    });
    return stdout.split('\n').some((line) => /^includeif\.onbranch:/i.test(line.trim()));
  } catch {
    return true;
  }
}

export async function resolveFetchUrl(
  target: string,
  executor: GitExecutor = defaultExecutor,
  cwd?: string,
): Promise<string | null> {
  try {
    const { stdout } = await executor(['ls-remote', '--get-url', '--', target], {
      ...(cwd ? { cwd } : {}),
      timeoutMs: 10_000,
    });
    const value = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
    return value && !value.includes('\n') ? value : null;
  } catch {
    return null;
  }
}
