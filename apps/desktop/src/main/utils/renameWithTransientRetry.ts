import * as fs from 'node:fs';

/**
 * Windows 瞬时文件锁冲突（Defender 实时扫描 / 系统索引器短暂占句柄）退避序列。
 * 共 6 次退避（累计 3050ms，约 3.05s）：1 次首次尝试 + 最多 6 次重试 = 共 7 次尝试。
 */
export const WIN32_TRANSIENT_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1500] as const;

const WIN32_TRANSIENT_FS_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
/**
 * `cindy-windows-atomic-rename.exe`（Rust `std::io::Error`）在命中 Win32 共享/访问锁时
 * 输出的 OS 错误号：5 = ERROR_ACCESS_DENIED、32 = ERROR_SHARING_VIOLATION、33 = ERROR_LOCK_VIOLATION。
 */
const WIN32_ATOMIC_RENAME_TRANSIENT_OS_ERROR_RE = /\(os error (?:5|32|33)\)/;

export class TransientRetryAbortedError extends Error {
  readonly code = 'TRANSIENT_RETRY_ABORTED' as const;
  readonly retryable = false as const;

  constructor(message = 'Target invalidated during transient lock retry') {
    super(message);
    this.name = 'TransientRetryAbortedError';
  }
}

/**
 * 退避窗口内源文件被替换或原地改写（dev/ino、类型、大小或修改时间变化）时抛出。与会话/目录失效的
 * {@link TransientRetryAbortedError} 同属不可重试，调用方应中止并丢弃缓存摘要。
 */
export class TransientRetrySourceChangedError extends TransientRetryAbortedError {
  readonly sourceChanged = true as const;

  constructor() {
    super('Source replaced during transient lock retry');
    this.name = 'TransientRetrySourceChangedError';
  }
}

export interface Win32TransientRetryOptions {
  /**
   * 每次重试前必须执行的现时校验回调：抛错或返回 false 时立即中止，不再执行后续写入/删除。
   */
  assertCurrent: () => void | boolean | Promise<void | boolean>;
  /**
   * 被搬运/链接的源路径。给出时在首次尝试前记下它的身份（dev/ino/类型/文件大小/修改时间），
   * 每次重试前与重试耗尽放弃前复验；被替换即抛 {@link TransientRetrySourceChangedError}。
   * `renameWithTransientRetry` 总是以 oldPath 填入。
   */
  sourcePath?: string;
  /**
   * 重试锚点：目标与源所在的目录链（调用方给到库根目录为止，含库根），也可含被读取的文件本身。
   * 首次尝试前记下每一项的身份（dev/ino/类型；目录内容会正常变化，不比大小与修改时间），每次重试前复验，
   * 任一项被换（含任一级祖先被换成 junction/symlink，导致下层解析到别处）即抛 {@link TransientRetryAbortedError}。
   */
  anchorPaths?: readonly string[];
  delaysMs?: readonly number[];
}

interface AnchorIdentity {
  path: string;
  dev: bigint;
  ino: bigint;
  kind: SourceIdentity['kind'];
  /** 锚点本身是 junction/symlink 时，链接解析后的实际目标身份：退避期间目标被换而链接项不变也要识别。 */
  resolved: { dev: bigint; ino: bigint; kind: SourceIdentity['kind'] } | null;
}

interface SourceIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  /** 修改时间（纳秒）：识别同 inode、同长度的原地改写。不用 ctime——Windows 杀毒改属性会刷新它。 */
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

/** 读不到或 ino=0（拿不到稳定身份）时返回 null：该锚点无法锚定。 */
async function readAnchorIdentity(anchorPath: string): Promise<AnchorIdentity | null> {
  try {
    const st = await fs.promises.lstat(anchorPath, { bigint: true });
    if (st.ino === 0n) return null;
    const kind = toSourceKind(st);
    if (kind !== 'symlink') return { path: anchorPath, dev: st.dev, ino: st.ino, kind, resolved: null };
    // 链接项身份不随目标变化：再锚定解析后的实际目标，悬空或拿不到稳定身份时视为锚定不了。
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

/**
 * 拿不到稳定身份（ino=0，部分 Windows 网络盘）的普通目录：withWin32TransientRetry 在这类锚点上
 * 不重试，没有退避窗口；清理守卫只要求它仍是普通目录（未被换成 junction/symlink），不误拒存量卷。
 */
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

/**
 * 退避重试之后的清理（删除临时文件、把临时文件归位）沿旧路径执行前用的目录链守卫：
 * 在首次尝试前调用，记下 anchorPaths 每一项的身份；返回的函数复验它们仍是同一对象。
 * 退避窗口内任一级目录被换成 junction/symlink 时返回 false，调用方应保留残片而不是删除。
 * 非 win32 不退避、不读取身份，恒为 true。win32 上任一项锚定不了（如 lstat 短暂报 EPERM）时
 * fail-closed、恒为 false：之后的重试会独立重新锚定，可能成功并进入退避，此时无法证明清理路径
 * 仍在库内，调用方保留残片（由 tmp 清扫回收），不沿旧路径删除。ino=0 的普通目录例外：
 * 重试在这类锚点上同样锚定不了、不会退避，只复验它仍是普通目录，正常清理照旧。
 */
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

/**
 * ino=0（部分 Windows 网络盘拿不到稳定身份）时只比对类型、文件大小与修改时间，不误拒存量卷；
 * 首次未能读到身份时 fail-closed（调用方在此之前已按「锚定不了不重试」直接失败）。
 */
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

/**
 * 仅在 `win32` 平台且命中瞬时锁错误（`EPERM` / `EBUSY` / `EACCES`）时按退避序列重试。
 * 非 `win32` 平台与 `ENOENT` 等确定性错误首次失败即原样抛出。
 * 每次重试前必调 `assertCurrent`，并复验首次尝试前锚定的源与目录链身份，防止重试等待窗口内
 * 文件或目录被替换后误写到别处。
 * 任一锚点（源或目录链）在首次尝试前锚定不了身份时不重试：首次瞬时失败即抛原错误并附带
 * `retryable: true`，与不带重试的旧行为一样立即失败。
 * 重试耗尽后保留原始错误类型并附带 `retryable: true`。
 */
export async function withWin32TransientRetry<T>(
  operation: () => Promise<T>,
  options: Win32TransientRetryOptions,
): Promise<T> {
  const delays = options.delaysMs ?? WIN32_TRANSIENT_RETRY_DELAYS_MS;
  const { sourcePath } = options;
  // 只有 win32 会进入退避；其他平台不额外读取身份。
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
      // 锚定不了就不在未知对象上重试：按旧行为立即失败，只标 retryable 交由上层重来。
      if (!anchored) throw markErrorRetryable(error);
      if (attempt >= delays.length) {
        // 放弃前复验：调用方可能保留源文件供同一请求重试，被替换的源不能留作"原字节"。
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

/**
 * Win32 瞬时锁退避版 `fs.promises.rename`；非 `win32` 与确定性错误原样直通。
 * 源身份复验总是开启（sourcePath = oldPath），调用方无法遗漏。
 */
export async function renameWithTransientRetry(
  oldPath: string,
  newPath: string,
  options: Omit<Win32TransientRetryOptions, 'sourcePath'>,
): Promise<void> {
  await withWin32TransientRetry(() => fs.promises.rename(oldPath, newPath), { ...options, sourcePath: oldPath });
}
