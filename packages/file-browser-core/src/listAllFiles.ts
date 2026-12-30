import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { loadIgnoreMatcher } from './ignore.js';
import { scopedLogger } from './logging.js';
import { createRipgrepStderrTracker } from './ripgrepStderr.js';
import { createScanPathFilter, excludedPathArgs, normalizeScanRelPath } from './search/RipgrepSearcher.js';

const log = scopedLogger('file-browser/listAllFiles');

export const LIST_ALL_FILES_CAP = 30000;

const KILL_GRACE_MS = 200;

export interface ListAllFilesArgs {
  workdir: string;
  rgPath: string;
  cap?: number;
  exclude?: readonly string[];
  excludeCaseInsensitive?: boolean;
  accepts?(relPath: string): boolean;
  projectRootOnly?: boolean;
  signal?: AbortSignal;
}

export interface ListAllFilesResult {
  files: string[];
  truncated: boolean;
  elapsedMs: number;
}

export function listAllFiles(args: ListAllFilesArgs): Promise<ListAllFilesResult> {
  if (args.signal?.aborted) {
    return Promise.reject(new Error('listAllFiles aborted'));
  }
  const cap = args.cap ?? LIST_ALL_FILES_CAP;
  const start = Date.now();

  const acceptsPath = createScanPathFilter(args.exclude, args.accepts, args.excludeCaseInsensitive);

  return new Promise((resolve, reject) => {
    const rgArgs = [
      '--files',
      '--null',
      '--hidden',
      ...(args.projectRootOnly ? ['--no-config', '--no-follow'] : []),
      ...excludedPathArgs(args.exclude, args.excludeCaseInsensitive),
      '--',
      '.',
    ];
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(args.rgPath, rgArgs, {
        cwd: args.workdir,
        windowsHide: true,
      });
    } catch (err) {
      log.error('rg spawn failed', { workdir: args.workdir, error: String(err) });
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const files: string[] = [];
    let truncated = false;
    let aborted = false;
    let killed = false;
    let pending = '';
    const stderr = createRipgrepStderrTracker();

    function killRg(reason: string) {
      if (killed) return;
      killed = true;
      log.debug('rg kill', { reason, collected: files.length });
      try {
        child.kill('SIGTERM');
      } catch {
      }
      setTimeout(() => {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        } catch {
        }
      }, KILL_GRACE_MS).unref();
    }

    const onAbort = () => {
      aborted = true;
      killRg('aborted');
    };
    const cleanupAbort = () => {
      args.signal?.removeEventListener('abort', onAbort);
    };
    if (args.signal) {
      args.signal.addEventListener('abort', onAbort, { once: true });
      if (args.signal.aborted) onAbort();
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (truncated || aborted) return;
      const paths = (pending + chunk).split('\0');
      pending = paths.pop()!;
      for (const raw of paths) {
        const clean = normalizeScanRelPath(raw);
        if (!clean || acceptsPath?.(clean) === false) continue;
        if (files.length >= cap) {
          truncated = true;
          killRg('cap exceeded');
          return;
        }
        files.push(clean);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => stderr.push(chunk));

    child.on('error', (err) => {
      cleanupAbort();
      log.error('rg process error', { error: String(err) });
      reject(err);
    });

    child.on('close', (code, signal) => {
      cleanupAbort();
      const elapsedMs = Date.now() - start;
      if (aborted) {
        reject(new Error('listAllFiles aborted'));
        return;
      }
      if (!truncated && signal !== null) {
        log.warn('rg killed by signal', { signal, elapsedMs, files: files.length });
        reject(new Error(`ripgrep killed by signal ${signal}`));
        return;
      }
      const skippedPaths = code === 2 && files.length > 0 && stderr.onlySkippedPaths();
      if (skippedPaths) log.warn('rg skipped unreadable paths', { elapsedMs, files: files.length });
      if (!truncated && code !== null && code >= 2 && !skippedPaths) {
        log.warn('rg exited with fatal error', { code, signal, elapsedMs, files: files.length });
        reject(new Error(`ripgrep exited with code ${code}${signal ? ` (signal: ${signal})` : ''}`));
        return;
      }
      if (!truncated && code === 1) {
        log.debug('rg exited 1 (no files)', { elapsedMs });
      }
      log.debug('rg done', { workdir: args.workdir, files: files.length, truncated, elapsedMs });
      resolve({ files, truncated, elapsedMs });
    });
  });
}

export interface ListAllFilesWalkArgs {
  workdir: string;
  cap?: number;
}

const WALK_OPENDIR_BUFFER_SIZE = 128;

export async function listAllFilesWalk(args: ListAllFilesWalkArgs): Promise<ListAllFilesResult> {
  const cap = args.cap ?? LIST_ALL_FILES_CAP;
  const start = Date.now();
  const matcher = await loadIgnoreMatcher(args.workdir, { hideMetaFiles: false });
  const files: string[] = [];
  let truncated = false;

  const walk = async (rel: string): Promise<void> => {
    if (truncated) return;
    const dirPath = rel ? path.join(args.workdir, rel) : args.workdir;
    let dir: Awaited<ReturnType<typeof fs.opendir>>;
    try {
      dir = await fs.opendir(dirPath, {
        bufferSize: Math.min(Math.max(1, cap - files.length + 1), WALK_OPENDIR_BUFFER_SIZE),
      });
    } catch {
      return;
    }
    const subdirs: string[] = [];
    try {
      for (;;) {
        if (truncated) return;
        const ent = await dir.read();
        if (ent === null) break;
        const childRel = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isSymbolicLink()) continue;
        const isDir = ent.isDirectory();
        if (matcher.ignores(childRel, isDir)) continue;
        if (isDir) {
          subdirs.push(childRel);
        } else if (ent.isFile()) {
          if (files.length >= cap) {
            truncated = true;
            return;
          }
          files.push(childRel);
        }
      }
    } catch {
      return;
    } finally {
      await dir.close().catch(() => undefined);
    }
    for (const childRel of subdirs) {
      if (truncated) return;
      await walk(childRel);
    }
  };

  await walk('');
  const elapsedMs = Date.now() - start;
  log.debug('walk done', { workdir: args.workdir, files: files.length, truncated, elapsedMs });
  return { files, truncated, elapsedMs };
}
