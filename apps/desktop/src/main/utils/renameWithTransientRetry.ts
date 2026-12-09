import * as fs from 'node:fs';

export const WIN32_TRANSIENT_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1500] as const;

const WIN32_TRANSIENT_FS_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WIN32_ATOMIC_RENAME_TRANSIENT_OS_ERROR_RE = /\(os error (?:5|32|33)\)/;

export class TransientRetryAbortedError extends Error {
  readonly code = 'TRANSIENT_RETRY_ABORTED' as const;
  readonly retryable = false as const;

  constructor(message = 'Target invalidated during transient lock retry') {
    super(message);
    this.name = 'TransientRetryAbortedError';
  }
}

export class TransientRetrySourceChangedError extends TransientRetryAbortedError {
  readonly sourceChanged = true as const;

  constructor() {
    super('Source replaced during transient lock retry');
    this.name = 'TransientRetrySourceChangedError';
  }
}

export interface Win32TransientRetryOptions {
  assertCurrent: () => void | boolean | Promise<void | boolean>;
  sourcePath?: string;
  anchorPaths?: readonly string[];
  delaysMs?: readonly number[];
}

interface AnchorIdentity {
  path: string;
  dev: bigint;
  ino: bigint;
  kind: SourceIdentity['kind'];
  resolved: { dev: bigint; ino: bigint; kind: SourceIdentity['kind'] } | null;
}

interface SourceIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  kind: 'file' | 'dir' | 'symlink' | 'other';
}

function toSourceKind(st: fs.BigIntStats): SourceIdentity['kind'] {
  if (st.isSymbolicLink()) return 'symlink';
  if (st.isFile()) return 'file';
  if (st.isDirectory()) return 'dir';
  return 'other';
}

async function readSourceIdentity(sourcePath: string): Promise<SourceIdentity | null> {
  try {
    const st = await fs.promises.lstat(sourcePath, { bigint: true });
    return { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, kind: toSourceKind(st) };
  } catch {
    return null;
  }
}

async function readAnchorIdentity(anchorPath: string): Promise<AnchorIdentity | null> {
  try {
    const st = await fs.promises.lstat(anchorPath, { bigint: true });
    if (st.ino === 0n) return null;
    const kind = toSourceKind(st);
    if (kind !== 'symlink') return { path: anchorPath, dev: st.dev, ino: st.ino, kind, resolved: null };
    const target = await fs.promises.stat(anchorPath, { bigint: true });
    if (target.ino === 0n) return null;
    return {
      path: anchorPath, dev: st.dev, ino: st.ino, kind,
      resolved: { dev: target.dev, ino: target.ino, kind: toSourceKind(target) },
    };
  } catch {
    return null;
  }
}

async function areAnchorsCurrent(anchors: readonly AnchorIdentity[]): Promise<boolean> {
  for (const expected of anchors) {
    const current = await readAnchorIdentity(expected.path);
    if (current === null || current.kind !== expected.kind
      || current.dev !== expected.dev || current.ino !== expected.ino) {
      return false;
    }
    if (expected.resolved !== null && (current.resolved === null
      || current.resolved.kind !== expected.resolved.kind
      || current.resolved.dev !== expected.resolved.dev
      || current.resolved.ino !== expected.resolved.ino)) {
      return false;
    }
  }
  return true;
}

async function isInoLessPlainDir(anchorPath: string): Promise<boolean> {
  try {
    const st = await fs.promises.lstat(anchorPath, { bigint: true });
    return st.ino === 0n && st.isDirectory();
  } catch {
    return false;
  }
}

async function isStillPlainDir(anchorPath: string): Promise<boolean> {
  try {
    const st = await fs.promises.lstat(anchorPath, { bigint: true });
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

export async function captureWin32RetryAnchors(
  anchorPaths: readonly string[],
): Promise<() => Promise<boolean>> {
  if (process.platform !== 'win32') return async () => true;
  const anchors: AnchorIdentity[] = [];
  const inoLessDirs: string[] = [];
  for (const anchorPath of new Set(anchorPaths)) {
    const identity = await readAnchorIdentity(anchorPath);
    if (identity !== null) {
      anchors.push(identity);
      continue;
    }
    if (!(await isInoLessPlainDir(anchorPath))) return async () => false;
    inoLessDirs.push(anchorPath);
  }
  return async () => {
    if (!(await areAnchorsCurrent(anchors))) return false;
    for (const dir of inoLessDirs) {
      if (!(await isStillPlainDir(dir))) return false;
    }
    return true;
  };
}

async function isSourceIdentityCurrent(sourcePath: string, expected: SourceIdentity | null): Promise<boolean> {
  if (expected === null) return false;
  const current = await readSourceIdentity(sourcePath);
  if (current === null || current.kind !== expected.kind) return false;
  if (expected.kind === 'file' && current.size !== expected.size) return false;
  if (current.mtimeNs !== expected.mtimeNs) return false;
  if (expected.ino === 0n) return true;
  return current.dev === expected.dev && current.ino === expected.ino;
}

export function isWin32TransientFsError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && WIN32_TRANSIENT_FS_ERROR_CODES.has(code)) {
    return true;
  }
  const stderr = 'stderr' in error ? (error as { stderr?: unknown }).stderr : undefined;
  if (typeof stderr === 'string' && WIN32_ATOMIC_RENAME_TRANSIENT_OS_ERROR_RE.test(stderr)) {
    return true;
  }
  return false;
}

export function isRetryableFsError(error: unknown): boolean {
  return (
    typeof error === 'object'
    && error !== null
    && (error as { retryable?: unknown }).retryable === true
  );
}

function markErrorRetryable(error: unknown): unknown {
  if (typeof error === 'object' && error !== null) {
    try {
      Object.defineProperty(error, 'retryable', {
        value: true,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      return error;
    } catch {
      const message = error instanceof Error ? error.message : String(error);
      const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
      return Object.assign(new Error(message, { cause: error }), { code, retryable: true as const });
    }
  }
  return Object.assign(new Error(String(error)), { retryable: true as const });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withWin32TransientRetry<T>(
  operation: () => Promise<T>,
  options: Win32TransientRetryOptions,
): Promise<T> {
  const delays = options.delaysMs ?? WIN32_TRANSIENT_RETRY_DELAYS_MS;
  const { sourcePath } = options;
  let sourceIdentity: SourceIdentity | null = null;
  let anchors: AnchorIdentity[] = [];
  let anchored = true;
  if (process.platform === 'win32') {
    if (sourcePath !== undefined) {
      sourceIdentity = await readSourceIdentity(sourcePath);
      if (sourceIdentity === null) anchored = false;
    }
    for (const anchorPath of new Set(options.anchorPaths ?? [])) {
      const identity = await readAnchorIdentity(anchorPath);
      if (identity === null) {
        anchored = false;
        break;
      }
      anchors.push(identity);
    }
    if (!anchored) anchors = [];
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (process.platform !== 'win32' || !isWin32TransientFsError(error)) {
        throw error;
      }
      if (!anchored) throw markErrorRetryable(error);
      if (attempt >= delays.length) {
        if (sourcePath !== undefined && !(await isSourceIdentityCurrent(sourcePath, sourceIdentity))) {
          throw new TransientRetrySourceChangedError();
        }
        throw markErrorRetryable(error);
      }
      await delay(delays[attempt]);
      const current = await options.assertCurrent();
      if (current === false) {
        throw new TransientRetryAbortedError();
      }
      if (!(await areAnchorsCurrent(anchors))) {
        throw new TransientRetryAbortedError('Anchored directory replaced during transient lock retry');
      }
      if (sourcePath !== undefined && !(await isSourceIdentityCurrent(sourcePath, sourceIdentity))) {
        throw new TransientRetrySourceChangedError();
      }
    }
  }
}

export async function renameWithTransientRetry(
  oldPath: string,
  newPath: string,
  options: Omit<Win32TransientRetryOptions, 'sourcePath'>,
): Promise<void> {
  await withWin32TransientRetry(() => fs.promises.rename(oldPath, newPath), { ...options, sourcePath: oldPath });
}
