import { copyFile, mkdtemp, rm, stat, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  runLocalGit,
  runLocalGitBuffer,
  type GitExecutionBackend,
  type GitRunOptions,
} from '../../../desktop/src/main/git-review/gitRunner.js';
import { assertReadOnlyRemoteGitArgs, hardenedRemoteGitArgs } from '../../../desktop/src/main/git-review/sshReviewBackendCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { GitReadAdmission } from './git-read-admission.js';

const log = createLogger('host-git-review');
const reportedIndexTimeFailures = new Set<string>();

function reportIndexTimeFailure(step: 'read' | 'set', error: unknown): void {
  const raw = (error as NodeJS.ErrnoException | null)?.code;
  const code = typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,31}$/.test(raw) ? raw : 'unknown';
  const key = `${step}:${code}`;
  if (reportedIndexTimeFailures.has(key)) return;
  reportedIndexTimeFailures.add(key);
  log.warn('git index snapshot keeps its copy time', { step, code });
}

async function readIndexTimes(source: string): Promise<{ atime: number; mtime: number } | null> {
  try {
    const { atimeNs, mtimeNs } = await stat(source, { bigint: true });
    return { atime: Number(atimeNs / 1_000_000_000n), mtime: Number(mtimeNs / 1_000_000_000n) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') reportIndexTimeFailure('read', error);
    return null;
  }
}

export interface ReadOnlyReviewBackend extends GitExecutionBackend {
  dispose(): Promise<void>;
}

export function createReadOnlyReviewBackend(
  admission: GitReadAdmission,
  signal: AbortSignal,
  deadlineAtMs: number,
): ReadOnlyReviewBackend {
  let scratch: Promise<string> | null = null;
  let disposed = false;
  const snapshots = new Map<string, Promise<string>>();

  function guarded<T extends GitRunOptions>(args: readonly string[], opts: T): T {
    admission.assertCurrent();
    const readsHeadEntries = args[0] === 'ls-tree' && args[1] === '-z' && args[2] === 'HEAD' &&
      args[3] === '--' && args.length > 4 && args.slice(4).every(arg => arg.startsWith(':(top,literal)'));
    if (!readsHeadEntries || opts.extraEnv) assertReadOnlyRemoteGitArgs(args, opts);
    const remainingMs = Math.floor(deadlineAtMs - performance.now());
    if (remainingMs <= 0) throwIpcError('INTERNAL', 'Git review read exceeded its time budget');
    return {
      ...opts,
      readOnly: true,
      timeoutMs: Math.min(opts.timeoutMs ?? remainingMs, remainingMs),
      signal: opts.signal ? AbortSignal.any([signal, opts.signal]) : signal,
    };
  }

  function indexSnapshot(cwd: string | undefined): Promise<string> {
    const key = path.resolve(cwd ?? '.');
    const existing = snapshots.get(key);
    if (existing) return existing;
    const name = `${snapshots.size}.index`;
    const snapshot = (async () => {
      const args = ['rev-parse', '--path-format=absolute', '--git-path', 'index'];
      const located = await runLocalGit(args, guarded(args, { cwd }));
      admission.assertCurrent();
      if (disposed) throwIpcError('INTERNAL', 'Git review read already finished');
      const target = path.join(await (scratch ??= mkdtemp(path.join(os.tmpdir(), 'cindy-review-index-'))), name);
      const source = located.stdout.trim();
      const times = await readIndexTimes(source);
      try {
        await copyFile(source, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return target;
      }
      if (times) {
        await utimes(target, times.atime, times.mtime)
          .catch((error: unknown) => reportIndexTimeFailure('set', error));
      }
      return target;
    })();
    snapshots.set(key, snapshot);
    return snapshot;
  }

  async function options<T extends GitRunOptions>(args: readonly string[], opts: T): Promise<T> {
    const base = guarded(args, opts);
    if (args[0] !== 'diff') return base;
    return { ...base, extraEnv: { ...base.extraEnv, GIT_INDEX_FILE: await indexSnapshot(opts.cwd) } };
  }

  return {
    async run(args, opts = {}) {
      const result = await runLocalGit(hardenedRemoteGitArgs(args), await options(args, opts));
      admission.assertCurrent();
      return result;
    },
    async runBuffer(args, opts = {}) {
      const result = await runLocalGitBuffer(hardenedRemoteGitArgs(args), await options(args, opts));
      admission.assertCurrent();
      return result;
    },
    async dispose() {
      disposed = true;
      await Promise.allSettled(snapshots.values());
      const dir = await scratch?.catch(() => null);
      if (dir) await rm(dir, { recursive: true, force: true });
    },
  };
}
