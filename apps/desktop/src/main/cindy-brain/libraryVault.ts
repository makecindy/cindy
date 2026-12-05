/**
 * libraryVault.ts — Durable Plugin Library 的文件层基座(2026-08-20 定案)。
 * ---------------------------------------------------------------------------
 * 与 fsSlot 的 root:'data'(插件私有储物柜,256MiB/2000 文件配额、卸载即回收)
 * 不同,Library 是**用户作品级**的持久存储:
 *
 *   - 容量不受 ghost-fs 配额约束,只受磁盘保留水位与软水位(仅告警)约束;
 *   - 卸载插件**不删**(由上层标 orphaned),删除必须走设置页独立确认;
 *   - 所有写入原子化:staging(tmp + fsync)→ rename 就位 → identity(dev/ino)
 *     复验——对齐 dirDeposit.writeNewSaveFile 的 TOCTOU 范式,不沿用 fsSlot
 *     data 档的裸 writeFile(崩溃会留截断文件);
 *   - 大文件走分块流(writeBegin/Chunk/Commit),Commit 时核对宿主实算 sha256
 *     ——这是未来网络同步「素材对象完整性校验」的地基,必须进首期契约;
 *   - 宿主自有元数据放 `<root>/.cindy-library/`:插件相对路径的段首不许点
 *     (isSafeGhostRelativePath),协议层天然写不进宿主命名空间。
 *
 * 「不可用 ≠ 空」是红线:meta 损坏 → state:'unavailable'(reason:'corrupt'),
 * 绝不静默重建空库;上层(槽/设置页)据此引导用户,不触发 GC、不判素材已删。
 *
 * 根目录依赖注入(规则 14):默认根(owners/<k>/libraries/<ghostId>)与自定义根
 * (binding 记录)对 vault 透明;单测拿 tmpdir 直测,零 Electron。
 */

import { randomUUID } from 'node:crypto';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isLooseBase64Chars } from '@cindy/maker-shared';
import { replaceFile } from '../utils/replaceFile.js';
import {
  captureWin32RetryAnchors,
  isRetryableFsError,
  isWin32TransientFsError,
  renameWithTransientRetry,
  TransientRetryAbortedError,
  TransientRetrySourceChangedError,
  withWin32TransientRetry,
} from '../utils/renameWithTransientRetry.js';

import { isSafeGhostRelativePath, type GhostLibraryErrorReason } from '../../shared/ghost.js';
import {
  initCustomLibraryTree,
  openExistingCustomLibrary,
  type CustomTreeInitResult,
} from './libraryDirFd.js';

/** Library 操作的结构化错误码(fs 槽只有人话 message 的缺口在这里补上)。 */
export type LibraryErrorCode =
  | 'LIBRARY_UNAVAILABLE' // meta 损坏 / IO 故障 / 用量保险丝触发(fail closed)
  | 'LIBRARY_READONLY' // 迁移等场景显式置只读
  | 'DISK_FULL' // 磁盘剩余低于保留水位,写前拒绝(绝不写一半)
  | 'PATH_INVALID'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'TOO_LARGE'
  | 'STREAM_INVALID'
  | 'INTERNAL';

export type LibraryFailure = {
  ok: false;
  errorCode: LibraryErrorCode;
  message: string;
  retryable?: boolean;
  reason?: GhostLibraryErrorReason;
};
export type LibrarySuccess<T> = { ok: true } & T;
export type LibraryResult<T> = LibrarySuccess<T> | LibraryFailure;
export type LibraryAssertCurrent = () => void | boolean | Promise<void | boolean>;

/** 首次解析得到的目标路径;重试前据此复验祖先边界未被替换。 */
interface LibraryTargetBoundary {
  relPath: string;
  target: string;
  usageTarget: string;
}

export interface LibraryOverviewSnapshot {
  meta: Readonly<LibraryMeta> | null;
  usage: { usedBytes: number; fileCount: number; dirty: boolean } | null;
  state: LibraryState;
  reason: string | null;
}

/** 可整体注入覆盖的限额(生产用默认值;测试收小阈值走边界用例)。 */
export interface LibraryLimits {
  /** 单次 write / 单块 chunk 上限(与管子单消息预算对齐)。 */
  writeMaxBytes: number;
  readMaxBytes: number;
  pathMaxChars: number;
  pathMaxSegments: number;
  /** list 单页条数上限。 */
  listPageSize: number;
  /** 分块流总大小上限。 */
  streamMaxTotalBytes: number;
  /** 分块流闲置超时(超时残流按 Abort 清扫)。 */
  streamIdleTimeoutMs: number;
  /** 磁盘保留水位:剩余低于该值拒写。 */
  diskReserveBytes: number;
  /** 软水位:仅告警不阻断(status.softLimitExceeded)。 */
  softLimitBytes: number;
  /** staging 残渣清理龄。 */
  tmpMaxAgeMs: number;
  /** 用量全量扫描保险丝(条数);触发即 fail closed 拒写。 */
  usageScanFuse: number;
}

export const DEFAULT_LIBRARY_LIMITS: LibraryLimits = {
  writeMaxBytes: 16 * 1024 * 1024,
  readMaxBytes: 16 * 1024 * 1024,
  pathMaxChars: 512,
  pathMaxSegments: 32,
  listPageSize: 500,
  streamMaxTotalBytes: 8 * 1024 * 1024 * 1024,
  streamIdleTimeoutMs: 5 * 60 * 1000,
  diskReserveBytes: 1024 * 1024 * 1024,
  softLimitBytes: 8 * 1024 * 1024 * 1024,
  tmpMaxAgeMs: 24 * 60 * 60 * 1000,
  usageScanFuse: 50_000,
};

export type LibraryState = 'ready' | 'readonly' | 'unavailable';

/** 宿主元数据(.cindy-library/meta.json)。orphaned = 卸载后未删除的标记。 */
export interface LibraryMeta {
  version: 1;
  ghostId: string;
  createdAt: number;
  orphaned?: { at: number; name: string };
}

/**
 * 卸载后独立持久化的孤立状态(.cindy-library/orphan-<代次哈希>.json)。
 * 每个 (ghostId, createdAt) 代次一个物理文件，状态只描述写下它时的那个 meta 对象。
 * meta.json 被原子替换成新对象后，属于旧代次的文件不再被读取，新代次的操作也不会触碰它。
 */
export type LibraryOrphanStateRecord =
  | { version: 1; ghostId: string; metaCreatedAt: number; state: 'orphaned'; at: number; name: string }
  | { version: 1; ghostId: string; metaCreatedAt: number; state: 'cleared'; at: number };

interface UsageLedger {
  files: number;
  bytes: number;
  updatedAt: number;
  mutations: number;
}

type UsageCheckpoint = UsageLedger & { checkpoint?: 'clean' | 'dirty' };

/**
 * 读路径身份(bigint dev/ino/size)。与 fileReadBytes.FileIdentityStat 同口径:
 * 默认 numeric Stats 在 inode > 2^53 时会把不同文件比成相等。
 * 打开器保持私有,不作为 Agent 工具导出;本类型仅供单测构造 stub。
 */
export interface LibraryFileIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  isFile(): boolean;
}

/** 读路径句柄子集(可注入)。生产包一层 fs.promises.FileHandle,不导出打开器。 */
export interface LibraryReadHandle {
  stat: () => Promise<LibraryFileIdentity>;
  read: (
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => Promise<{ bytesRead: number }>;
  close: () => Promise<void>;
}

export interface LibraryVaultDeps {
  /** Host bookkeeping follows commit, abort, idle expiry and IO failure. */
  onStreamClosed?(streamId: string): void;
  /** Library 根(生产 = 默认根或 binding 解析结果;每次现取,支持切换)。 */
  rootDir(): string;
  /** 归属插件 id(写进 meta 供设置页/回收站展示;缺省空串)。 */
  ghostId?: string;
  limits?: Partial<LibraryLimits>;
  /**
   * 卷剩余字节;null = 未知(探测失败)。未知时跳过写前硬闸,依赖 ENOSPC
   * 兜底——比假装知道更诚实。
   */
  getDiskFreeBytes?(root: string): Promise<number | null>;
  /** 位置类别。custom 根的用户父目录消失时 open 必须 fail-closed,不得 recursive mkdir 空库。 */
  locationKind?: 'default' | 'custom';
  /** Custom parent identity from binding; compared at mkdir so a replaced inode cannot mint an empty library. */
  customParentGrant?: {
    realPathAtGrant: string;
    identity: { dev: number; ino: number } | null;
  };
  /** false = binding already created this ghost tree; MISSING must not init an empty replacement. */
  allowCustomInit?: boolean;  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
  now?(): number;
  /** 可选宿主级现时校验：Win32 瞬时锁重试前调用，抛错或返回 false 即中止写入。 */
  assertCurrent?: LibraryAssertCurrent;
  /**
   * 读路径 lstat({bigint:true}) 注入点,仅单测换链 / ino=0。生产勿设。
   * 打开器保持私有,不作为 Agent 工具导出。
   */
  lstatForRead?(absPath: string): Promise<LibraryFileIdentity | null>;
  /**
   * 读路径打开注入点,仅单测。生产缺省走 O_RDONLY|O_NOFOLLOW,失败不得回落裸 open。
   */
  openForRead?(absPath: string, flags: number): Promise<LibraryReadHandle>;
  /** Custom first-create via held parent fd. Tests may inject; production uses libraryDirFd. */
  initCustomTree?(req: {
    parentFd: number;
    ghostId: string;
    metaJson: string;
  }): Promise<CustomTreeInitResult>;
  openExistingCustom?(req: {
    parentFd: number;
    ghostId: string;
  }): Promise<import('./libraryDirFd.js').CustomExistingResult>;
}

/** Windows 保留设备名(与 fsSlot/dirDeposit 同口径;目录名撞上同样出事)。 */
const WINDOWS_RESERVED_BASENAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

const META_DIR = '.cindy-library';
const META_FILE = 'meta.json';
const USAGE_FILE = 'usage.json';
const USAGE_BATCH_SIZE = 32;

export async function readLibraryUsageSnapshot(root: string): Promise<UsageCheckpoint | null> {
  const filename = path.join(root, META_DIR, USAGE_FILE);
  let entry: fs.BigIntStats;
  try {
    entry = await fs.promises.lstat(filename, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  if (!entry.isFile() || entry.size > 4096n) return null;
  const handle = await fs.promises.open(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const held = await handle.stat({ bigint: true });
    if (!held.isFile() || held.dev !== entry.dev || held.ino !== entry.ino || held.size > 4096n) {
      throw new Error('Library usage entry changed');
    }
    const buffer = Buffer.alloc(4097);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (BigInt(bytesRead) !== held.size) throw new Error('Library usage entry changed');
    try {
      const raw = JSON.parse(buffer.toString('utf8', 0, bytesRead)) as UsageCheckpoint;
      if (!raw || !Number.isSafeInteger(raw.files) || raw.files < 0 || !Number.isSafeInteger(raw.bytes) || raw.bytes < 0) return null;
      const ledger = {
        files: raw.files, bytes: raw.bytes,
        updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
        mutations: Number.isSafeInteger(raw.mutations) && raw.mutations >= 0 ? raw.mutations : 0,
      };
      if (!Object.hasOwn(raw, 'checkpoint')) return ledger;
      return { ...ledger, checkpoint: raw.checkpoint === 'clean' ? 'clean' : 'dirty' };
    } catch {
      return null;
    }
  } finally {
    await handle.close();
  }
}

/** 代次隔离的状态文件名：不同 (ghostId, createdAt) 物理路径完全不相交，不会互相覆盖或误删。 */
export function libraryOrphanStateFile(metaDir: string, ghostId: string, metaCreatedAt: number): string {
  const generation = crypto.createHash('sha256').update(`${ghostId}\0${metaCreatedAt}`).digest('hex').slice(0, 24);
  return path.join(metaDir, `orphan-${generation}.json`);
}

function parseLibraryOrphanState(raw: unknown): LibraryOrphanStateRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== 1 || typeof record.ghostId !== 'string'
    || typeof record.metaCreatedAt !== 'number' || typeof record.at !== 'number') {
    return null;
  }
  if (record.state === 'orphaned') {
    if (typeof record.name !== 'string') return null;
    return {
      version: 1,
      ghostId: record.ghostId,
      metaCreatedAt: record.metaCreatedAt,
      state: 'orphaned',
      at: record.at,
      name: record.name,
    };
  }
  if (record.state === 'cleared') {
    return {
      version: 1,
      ghostId: record.ghostId,
      metaCreatedAt: record.metaCreatedAt,
      state: 'cleared',
      at: record.at,
    };
  }
  return null;
}

/** 老布局把 orphaned 写在 meta.json 里：只要字段存在就算孤立，形状不对时给安全兜底值。 */
function legacyLibraryOrphaned(value: unknown): LibraryMeta['orphaned'] {
  if (value === undefined) return undefined;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    return {
      at: typeof record.at === 'number' ? record.at : 0,
      name: typeof record.name === 'string' ? record.name : '',
    };
  }
  return { at: 0, name: '' };
}

const ORPHAN_MARKER_MAX_BYTES = 64 * 1024;
const LIBRARY_META_MAX_BYTES = 64 * 1024;

export interface BoundedSettingsReadOptions {
  /** 仅供测试注入：传 null 模拟没有 O_NOFOLLOW 的平台（Windows）。 */
  noFollowFlag?: number | null;
}

type BoundedSettingsReadOutcome =
  | { kind: 'ok'; text: string }
  | { kind: 'missing' }
  | { kind: 'rejected'; reason: string; error: unknown };

/** 与 readBoundedFile 的 sameInode 同口径：dev/ino 任一为 0（平台不提供）时不认身份相等。 */
function sameSettingsInode(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  if (a.dev === 0n || a.ino === 0n || b.dev === 0n || b.ino === 0n) return false;
  return a.dev === b.dev && a.ino === b.ino;
}

function settingsEntryRejected(detail: string): Error {
  return Object.assign(new Error(`Library settings entry rejected: ${detail}`), {
    code: 'LIBRARY_ORPHAN_STATE_UNAVAILABLE',
  });
}

/**
 * 容错版与严格版共用的底层有界读（唯一实现，避免两份逻辑漂移）：
 * - O_NONBLOCK 保 POSIX FIFO 不挂起；按块读到 limit+1 即拒绝，绝不超过 64 KiB；
 * - 没有 O_NOFOLLOW 的平台（Windows）open 会跟随链接：open 前先 lstat 拒绝链接/非普通文件，
 *   open 后再 lstat 并与句柄 stat 比对 dev/ino（对齐 readBoundedFile 的 sameInode），堵换文件窗口；
 * - open 的 ENOENT 只有 lstat 也 ENOENT 才算真正缺失，悬空链接绝不当作缺失。
 */
async function readBoundedSettingsFileOutcome(
  file: string,
  limit: number,
  options: BoundedSettingsReadOptions,
): Promise<BoundedSettingsReadOutcome> {
  const noFollow = options.noFollowFlag !== undefined
    ? options.noFollowFlag
    : (fs.constants.O_NOFOLLOW ?? null);
  const flags = fs.constants.O_RDONLY | (noFollow ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

  if (noFollow === null) {
    let entry: fs.BigIntStats;
    try {
      entry = await fs.promises.lstat(file, { bigint: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'missing' };
      return { kind: 'rejected', reason: 'lstat-failed', error: err };
    }
    if (entry.isSymbolicLink() || !entry.isFile()) {
      return { kind: 'rejected', reason: 'entry-not-regular', error: settingsEntryRejected('entry is not a regular file') };
    }
  }

  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(file, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') return { kind: 'rejected', reason: 'open-failed', error: err };
    if (noFollow !== null) return { kind: 'missing' };
    // 无 O_NOFOLLOW 时悬空链接的 open 也是 ENOENT：只有目录项真正消失才算缺失。
    try {
      await fs.promises.lstat(file, { bigint: true });
    } catch (lstatErr) {
      if ((lstatErr as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'missing' };
      return { kind: 'rejected', reason: 'lstat-failed', error: lstatErr };
    }
    return {
      kind: 'rejected',
      reason: 'entry-present-without-target',
      error: settingsEntryRejected('entry exists but could not be opened'),
    };
  }

  try {
    const held = await handle.stat({ bigint: true });
    if (!held.isFile()) return { kind: 'rejected', reason: 'not-regular', error: settingsEntryRejected('not a regular file') };
    if (held.size > BigInt(limit)) return { kind: 'rejected', reason: 'too-large', error: settingsEntryRejected('too large') };
    if (noFollow === null) {
      let entry: fs.BigIntStats;
      try {
        entry = await fs.promises.lstat(file, { bigint: true });
      } catch (err) {
        return { kind: 'rejected', reason: 'lstat-failed', error: err };
      }
      if (entry.isSymbolicLink() || !entry.isFile()) {
        return { kind: 'rejected', reason: 'entry-not-regular', error: settingsEntryRejected('entry is not a regular file') };
      }
      if (!sameSettingsInode(entry, held)) {
        return { kind: 'rejected', reason: 'entry-changed', error: settingsEntryRejected('entry changed while opening') };
      }
    }
    const buffer = Buffer.alloc(limit + 1);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > limit) return { kind: 'rejected', reason: 'too-large', error: settingsEntryRejected('too large') };
    }
    return { kind: 'ok', text: buffer.toString('utf8', 0, total) };
  } catch (err) {
    return { kind: 'rejected', reason: 'read-failed', error: err };
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * 非阻塞有界读宿主元数据小文件：POSIX 带上 O_NONBLOCK，避免 FIFO/设备无写者时无限挂起；
 * 只接受普通文件且不超过 limit 字节，按块读到 limit+1 即拒绝。缺失/符号链接/超限/读失败
 * 一律返回 null（调用方按各自语义回退，绝不无限读取）。
 */
export async function readBoundedSettingsFile(
  file: string,
  limit: number,
  options: BoundedSettingsReadOptions = {},
): Promise<string | null> {
  const outcome = await readBoundedSettingsFileOutcome(file, limit, options);
  return outcome.kind === 'ok' ? outcome.text : null;
}

/** meta.json 的宽松解析：形状不合法返回 null，调用方按缺失/损坏处理。 */
function parseLibraryMeta(raw: string): LibraryMeta | null {
  try {
    const value = JSON.parse(raw) as LibraryMeta;
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1
      || typeof value.ghostId !== 'string' || typeof value.createdAt !== 'number') {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

/** 读取指定代次的状态文件；缺失、超限、损坏或不是本代次都返回 null。 */
async function readLibraryOrphanState(
  metaDir: string,
  ghostId: string,
  metaCreatedAt: number,
  options: BoundedSettingsReadOptions = {},
): Promise<LibraryOrphanStateRecord | null> {
  const raw = await readBoundedSettingsFile(
    libraryOrphanStateFile(metaDir, ghostId, metaCreatedAt),
    ORPHAN_MARKER_MAX_BYTES,
    options,
  );
  if (raw === null) return null;
  try {
    const record = parseLibraryOrphanState(JSON.parse(raw));
    return record && record.ghostId === ghostId && record.metaCreatedAt === metaCreatedAt ? record : null;
  } catch {
    return null;
  }
}

/**
 * 解析生效的 orphaned（LibraryVault.open 与 readLibraryOverviewCold 共用）：
 * - 只读当前 (ghostId, createdAt) 代次的状态文件，走非阻塞有界安全读（见 readBoundedSettingsFile）；
 *   'cleared' 直接屏蔽老布局 meta.json 里的 orphaned 字段，不再回写 meta.json；
 * - 代次文件缺失、损坏或绑定不匹配时回退 meta.json 里的老式 orphaned 字段（老版本存量库兼容）；
 * - 别的代次的文件物理路径不同，读写都碰不到它。
 */
export async function readEffectiveLibraryOrphaned(
  metaDir: string,
  meta: { ghostId: string; createdAt: number; orphaned?: unknown },
  options: BoundedSettingsReadOptions = {},
): Promise<LibraryMeta['orphaned']> {
  const record = await readLibraryOrphanState(metaDir, meta.ghostId, meta.createdAt, options);
  if (record) return record.state === 'orphaned' ? { at: record.at, name: record.name } : undefined;
  return legacyLibraryOrphaned(meta.orphaned);
}


/** 迁移等持久化决策用的读取失败：现存状态不可信时拒绝，绝不当作 cleared/没有标记。 */
function orphanStateUnavailable(detail: string): Error {
  return Object.assign(new Error(`Library orphan state unavailable: ${detail}`), {
    code: 'LIBRARY_ORPHAN_STATE_UNAVAILABLE',
  });
}

/**
 * 严格版非阻塞有界读：与 readBoundedSettingsFile 共用同一底层实现（O_NOFOLLOW/O_NONBLOCK、64 KiB、
 * 无 O_NOFOLLOW 时的 lstat 拒绝与句柄身份复核），但只有真正缺失才返回 missing；其余 I/O 失败、
 * 符号链接、非普通文件、超限都抛出（迁移决策不能把失败或链接当清除）。
 */
export async function readBoundedSettingsFileStrict(
  file: string,
  limit: number,
  options: BoundedSettingsReadOptions = {},
): Promise<{ kind: 'ok'; text: string } | { kind: 'missing' }> {
  const outcome = await readBoundedSettingsFileOutcome(file, limit, options);
  if (outcome.kind === 'ok' || outcome.kind === 'missing') return outcome;
  throw outcome.error;
}

/**
 * 迁移持久化决策走的严格解析（容错概览/open 不走这里）：
 * - 只有代次状态文件明确 ENOENT 才回退 meta.json 里的老式 orphaned 字段；
 * - 现存记录 I/O 失败、非普通文件、超限、畸形或代次不匹配一律抛错，调用方保留来源库重试；
 * - 合法记录：'orphaned' → {at,name}；'cleared' → undefined。
 */
export async function readEffectiveLibraryOrphanedStrict(
  metaDir: string,
  meta: { ghostId: string; createdAt: number; orphaned?: unknown },
  options: BoundedSettingsReadOptions = {},
): Promise<LibraryMeta['orphaned']> {
  const read = await readBoundedSettingsFileStrict(
    libraryOrphanStateFile(metaDir, meta.ghostId, meta.createdAt),
    ORPHAN_MARKER_MAX_BYTES,
    options,
  );
  if (read.kind === 'missing') return legacyLibraryOrphaned(meta.orphaned);
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    throw orphanStateUnavailable('malformed json');
  }
  const record = parseLibraryOrphanState(parsed);
  if (!record) throw orphanStateUnavailable('malformed record');
  if (record.ghostId !== meta.ghostId || record.metaCreatedAt !== meta.createdAt) {
    throw orphanStateUnavailable('generation mismatch');
  }
  return record.state === 'orphaned' ? { at: record.at, name: record.name } : undefined;
}

const OVERVIEW_COLD_RETRY_DELAYS_MS = [50, 100, 200] as const;

export async function readLibraryOverviewCold(
  root: string,
  expectedGhostId: string,
): Promise<{
  state: LibraryState;
  reason: string | null;
  orphaned: boolean;
  usedBytes: number;
  fileCount: number;
}> {
  let usedBytes = 0;
  let fileCount = 0;
  let orphaned = false;
  let state: LibraryState = 'ready';
  let reason: string | null = null;
  try {
    const metaPath = path.join(root, META_DIR, META_FILE);
    const rawMeta = await withWin32TransientRetry(
      () => fs.promises.readFile(metaPath, 'utf8'),
      {
        assertCurrent: () => true,
        // 只读:锚定 meta 文件本身与 META_DIR、库根;退避期间被换就放弃,不读别处的 meta。
        anchorPaths: [metaPath, ...toRetryAnchorChain(root, metaPath)],
        delaysMs: OVERVIEW_COLD_RETRY_DELAYS_MS,
      },
    );
    const meta = JSON.parse(rawMeta) as {
      orphaned?: unknown;
      ghostId?: unknown;
      createdAt?: unknown;
    };
    if (meta?.ghostId !== expectedGhostId || typeof meta.createdAt !== 'number') {
      throw new Error('Library owner mismatch');
    }
    const effective = await readEffectiveLibraryOrphaned(
      path.join(root, META_DIR),
      { ghostId: meta.ghostId, createdAt: meta.createdAt, orphaned: meta.orphaned },
    );
    orphaned = effective !== undefined;
    try {
      const usage = await readLibraryUsageSnapshot(root);
      usedBytes = usage?.bytes ?? 0;
      fileCount = usage?.files ?? 0;
      if (usage?.checkpoint === 'dirty') reason = 'usage-checkpoint-dirty';
    } catch {
      /* 暂无可展示的账本（含 Win32 瞬时锁冲突时安全降级）。 */
    }
  } catch (error) {
    if (process.platform === 'win32' && (isWin32TransientFsError(error) || error instanceof TransientRetryAbortedError)) {
      // 锚定的目录在退避期间被换同样按「暂时不可用」处理,下次重读再定。
      // 降级为 readonly 而非 unavailable，避免设置页误触发“存储位置已变化”与破坏性“解除位置记录”按钮。
      state = 'readonly';
      reason = 'temporarily-unavailable';
    } else if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || fs.existsSync(root)) {
      state = 'unavailable';
      reason = 'corrupt';
    }
  }
  return { state, reason, orphaned, usedBytes, fileCount };
}
const TMP_DIR = 'tmp';

/** Host-owned sibling staging is never a user Library entry, even after a crash. */
export function isLibraryPublishTempName(name: string): boolean {
  return /^\.cindy-library-publish-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/.test(name);
}

/**
 * Library 相对路径校验:isSafeGhostRelativePath 之上再拒 Windows 保留设备名、
 * 尾点段(Windows 落盘静默剥尾点,回执名与真身不一致),外加段数/总长上限。
 * 与 fsSlot.validateFsRelPath 同纪律、不同限额:Library 需要承载
 * canvases/<id>/assets/objects/<shard>/<hash> 深度,段数放到 32、总长放到 512。
 * 返回 null = 合法,否则人话原因。
 */
export function validateLibraryRelPath(p: unknown, limits: LibraryLimits = DEFAULT_LIBRARY_LIMITS): string | null {
  if (typeof p !== 'string' || p.length === 0) return 'path 必填(相对路径,如 "canvases/c1/assets/x.png")';
  if (p.length > limits.pathMaxChars) return `path 超长(上限 ${limits.pathMaxChars} 字符)`;
  if (!isSafeGhostRelativePath(p)) {
    return 'path 必须是安全相对路径:正斜杠分段、无 "."/".."、每段以字母/数字/下划线开头(点开头目录是宿主命名空间,刻意不可写)';
  }
  const segments = p.split('/');
  if (segments.length > limits.pathMaxSegments) {
    return `path 层级过深(上限 ${limits.pathMaxSegments} 段)`;
  }
  for (const seg of segments) {
    if (WINDOWS_RESERVED_BASENAME_RE.test(seg)) {
      return `path 含 Windows 保留设备名段:${seg}`;
    }
    if (seg.endsWith('.')) {
      return `path 段不允许以点结尾(Windows 会静默剥掉尾点):${seg}`;
    }
  }
  return null;
}

/** 大小写折叠(Windows 路径不区分大小写;与 fsSlot 同实现,保持行为一致)。 */
function foldCase(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

/** target 是否落在 base 目录内(含 base 自身;两参都应是绝对路径)。 */
function isInsideDir(base: string, target: string): boolean {
  const b = foldCase(path.resolve(base));
  const t = foldCase(path.resolve(target));
  return t === b || t.startsWith(b + path.sep);
}

/**
 * Win32 退避重试的目录链锚点:每个路径所在目录逐级向上直到库根(含库根)。
 * 任一级被换成 junction/symlink 都会让下层路径解析到别处,所以整条链都要在
 * 首次尝试前锚定、每次重试前复验(见 withWin32TransientRetry 的 anchorPaths)。
 */
/**
 * win32 上记下目录链每一级的物理身份（不存在记为缺席；链接同时记解析后的目录），返回的函数复验它们未变：
 * 某级被换成同名新目录、缺席目录被别人建出、或存在的目录消失都返回 false。
 * 非 ENOENT/ENOTDIR 的读取失败 fail-closed。非 win32 不退避，恒为 true。
 */
async function captureWin32DirChainSnapshot(dirs: readonly string[]): Promise<() => Promise<boolean>> {
  if (process.platform !== 'win32' || dirs.length === 0) return async () => true;
  const readIdentity = async (dir: string): Promise<string | null | undefined> => {
    try {
      const st = await fs.promises.lstat(dir, { bigint: true });
      const own = `${st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : 'o'}:${st.dev}:${st.ino}`;
      if (!st.isSymbolicLink()) return own;
      // 链接项身份不随目标变化：再记下解析后的实际目录，目标被移走重建也能识别。
      const target = await fs.promises.stat(dir, { bigint: true });
      return `${own}>${target.isDirectory() ? 'd' : 'o'}:${target.dev}:${target.ino}`;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? null : undefined;
    }
  };
  const snapshot = new Map<string, string | null>();
  for (const dir of dirs) {
    const identity = await readIdentity(dir);
    if (identity === undefined) return async () => false;
    snapshot.set(dir, identity);
  }
  return async () => {
    for (const [dir, expected] of snapshot) {
      if ((await readIdentity(dir)) !== expected) return false;
    }
    return true;
  };
}

function toRetryAnchorChain(root: string, ...absPaths: string[]): string[] {
  const rootKey = foldCase(path.resolve(root));
  const chain = new Set<string>();
  for (const absPath of absPaths) {
    let dir = path.dirname(path.resolve(absPath));
    while (isInsideDir(root, dir)) {
      chain.add(dir);
      if (foldCase(dir) === rootKey) break;
      dir = path.dirname(dir);
    }
  }
  chain.add(path.resolve(root));
  return [...chain];
}

/**
 * symlink 逃逸校验:找 target 最深的已存在祖先,realpath 后必须仍在 realBase 内
 * (base 内的 symlink 目录指向外面 → 组合路径逃出根,必须拦)。
 */
async function resolvePathThroughAncestor(realBase: string, target: string): Promise<string | null> {
  let probe = target;
  for (;;) {
    const parent = path.dirname(probe);
    try {
      const real = await fs.promises.realpath(parent);
      return isInsideDir(realBase, real) ? path.join(real, path.relative(parent, target)) : null;
    } catch (err) {
      if (parent === probe) return null;
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      try {
        if ((await fs.promises.lstat(parent)).isSymbolicLink()) return null;
      } catch (statError) {
        const statCode = (statError as NodeJS.ErrnoException).code;
        if (statCode !== 'ENOENT' && statCode !== 'ENOTDIR') return null;
      }
      probe = parent;
    }
  }
}

/** 解码写入内容(与 fsSlot.decodeContent 同策略:先按编码长度粗闸再解码)。 */
function decodeContent(
  content: unknown,
  encoding: unknown,
  maxBytes: number,
): { bytes: Buffer } | { errorCode: LibraryErrorCode; message: string } {
  if (typeof content !== 'string') return { errorCode: 'PATH_INVALID', message: '需要 content(字符串)' };
  if (encoding !== undefined && encoding !== 'utf8' && encoding !== 'base64') {
    return { errorCode: 'PATH_INVALID', message: 'encoding 只支持 "utf8" / "base64"' };
  }
  const overLimit = `内容超限(上限 ${maxBytes} 字节);大文件请走 writeBegin/Chunk/Commit 分块流`;
  let bytes: Buffer;
  if (encoding === 'base64') {
    if (content.length > (maxBytes * 4) / 3 + 8) return { errorCode: 'TOO_LARGE', message: overLimit };
    if (!isLooseBase64Chars(content, { allowEmpty: true, allowLineBreaks: true })) {
      return { errorCode: 'PATH_INVALID', message: 'content 不是合法 base64' };
    }
    bytes = Buffer.from(content, 'base64');
  } else {
    if (content.length > maxBytes) return { errorCode: 'TOO_LARGE', message: overLimit };
    bytes = Buffer.from(content, 'utf8');
  }
  if (bytes.byteLength > maxBytes) return { errorCode: 'TOO_LARGE', message: overLimit };
  return { bytes };
}

/** Node fs 错误 → 结构化失败(ENOENT 收敛为 NOT_FOUND,其余原样带 message;Win32 重试耗尽透传 retryable)。 */
function fsFailure(err: unknown, fallback: LibraryErrorCode, message: string): LibraryFailure {
  if (err instanceof TransientRetrySourceChangedError) {
    return { ok: false, errorCode: 'INTERNAL', message: '源文件在等待期间已变更，操作已中止' };
  }
  if (err instanceof TransientRetryAbortedError) {
    return { ok: false, errorCode: 'LIBRARY_UNAVAILABLE', message: 'Library 实例已作废或目录已变更，操作已中止' };
  }
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
  if (code === 'ENOENT') return { ok: false, errorCode: 'NOT_FOUND', message: '文件或目录不存在' };
  if (code === 'EEXIST' || code === 'ENOTEMPTY') {
    return { ok: false, errorCode: 'ALREADY_EXISTS', message: '目标已存在' };
  }
  return isRetryableFsError(err)
    ? { ok: false, errorCode: fallback, message, retryable: true }
    : { ok: false, errorCode: fallback, message };
}

const fail = (
  errorCode: LibraryErrorCode,
  message: string,
  extra?: { retryable?: boolean; reason?: GhostLibraryErrorReason },
): LibraryFailure => ({
  ok: false,
  errorCode,
  message,
  ...(extra?.retryable !== undefined ? { retryable: extra.retryable } : {}),
  ...(extra?.reason !== undefined ? { reason: extra.reason } : {}),
});

/**
 * `dev + ino` 是 policy-checked 路径与已打开 fd 之间的稳定身份。ino=0 表示
 * 平台/文件系统不报告 inode(部分 Windows / 网络盘)——身份不可用,fail-closed,
 * 禁止 `0n === 0n` 静默过闸。与 fileReadBytes.isSameFileObject 同口径。
 */
function isSameLibraryFileObject(expected: LibraryFileIdentity, actual: LibraryFileIdentity): boolean {
  return expected.ino !== 0n && expected.dev === actual.dev && expected.ino === actual.ino;
}

function toLibraryFileIdentity(st: { dev: bigint; ino: bigint; size: bigint; isFile(): boolean }): LibraryFileIdentity {
  return { dev: st.dev, ino: st.ino, size: st.size, isFile: () => st.isFile() };
}

type DatabaseFileIdentity = { exists: false } | { exists: true; isFile: boolean; dev: bigint; ino: bigint };

async function readDatabaseFileIdentity(databasePath: string): Promise<DatabaseFileIdentity> {
  try {
    const st = await fs.promises.lstat(databasePath, { bigint: true });
    return { exists: true, isFile: st.isFile(), dev: st.dev, ino: st.ino };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false };
    throw err;
  }
}

/** ino=0（部分网络盘拿不到稳定身份）时只比是否存在与类型，不误拒存量卷。 */
function isSameDatabaseFile(before: DatabaseFileIdentity, after: DatabaseFileIdentity): boolean {
  if (!before.exists || !after.exists) return before.exists === after.exists;
  if (before.isFile !== after.isFile) return false;
  return before.ino === 0n || (before.dev === after.dev && before.ino === after.ino);
}

type StagedIdentity = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint };

function toStagedIdentity(st: fs.BigIntStats): StagedIdentity {
  return { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs };
}

/** 磁盘上的文件是否仍是记下的暂存文件；ino=0(部分网络盘拿不到稳定身份)时只比大小与修改时间，不误拒存量卷。 */
function matchesStagedIdentity(st: fs.BigIntStats | null, expected: StagedIdentity | undefined): boolean {
  return expected !== undefined && st !== null && st.isFile()
    && st.size === expected.size && st.mtimeNs === expected.mtimeNs
    && (expected.ino === 0n || (st.dev === expected.dev && st.ino === expected.ino));
}

/** 在途分块流。tmp 文件独占创建,Commit 前 title 停在 staging 区。 */
interface ActiveStream {
  streamId: string;
  relPath: string;
  tmpAbs: string;
  totalBytes: number;
  sha256Declared: string | null;
  hash: crypto.Hash;
  /** 首次进入提交阶段后缓存的 sha256，供可重试 writeCommit 复用，避免重复调用 Hash.digest()。 */
  digestHex?: string;
  /**
   * 暂存文件（tmpAbs）当前应有的身份：writeBegin 建档、每次 writeChunk 追加后更新。
   * stream.hash 只对应本流收下的字节，追加前、提交各等待点之后与发布后都要复验磁盘上的
   * 仍是这个文件（同一对象、大小、修改时间），否则 fail-closed，不发布、不回执摘要。
   */
  stagedIdentity?: StagedIdentity;
  /**
   * writeBegin 建档时锚定的暂存目录链（win32）。流可能跨多次 writeCommit 保留，两次调用之间
   * 目录链被换成库外链接时，中止流不能沿旧路径删 tmpAbs；每次中止都复用这份锚点，不重新建立信任。
   */
  isChainCurrent: () => Promise<boolean>;
  written: number;
  nextSeq: number;
  ifNotExists: boolean;
  lastAt: number;
}

/**
 * LibraryVault — 单个 (owner × plugin) Library 的文件层实现。
 *
 * 并发模型:全部**变更类**操作(write 系/mkdir/delete/rename/meta/usage)经
 * runSerialized 串行——配额/用量判定与实际落盘之间不允许并发窗口(fsSlot 的
 * 已知缺口);读操作不串行(纯函数于账本快照)。
 */
export class LibraryVault {
  private readonly limits: LibraryLimits;
  private readonly now: () => number;

  private opened = false;
  private invalidating = false;
  private invalidated = false;
  /** Absolute parent dirs created by recursive mkdir of a missing root; fsync these before claiming durable. */
  private createdAncestorDirs: string[] = [];
  private state: LibraryState = 'ready';
  private unavailableReason: string | null = null;
  private readonlyReason: string | null = null;
  /** 用量保险丝触发(扫描条数超限):fail closed 拒写,读照常。 */
  private usageTripped = false;
  private usageScanIncomplete = false;
  private usage: UsageLedger = { files: 0, bytes: 0, updatedAt: 0, mutations: 0 };
  private usageDirectory: { dev: bigint; ino: bigint } | null = null;
  private usageNeedsRescan = false;
  private readonly sqliteUsage = new Map<string, { target: string; size: number | null }>();
  private sqliteUsageIgnoreCase: boolean | undefined;
  private usageDirtyOnDisk = false;
  private usageChanged = false;
  private usagePrepareFailed = false;
  private meta: LibraryMeta | null = null;
  private readonly streams = new Map<string, ActiveStream>();
  /** 变更串行链(runSerialized 维护)。 */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: LibraryVaultDeps) {
    this.limits = { ...DEFAULT_LIBRARY_LIMITS, ...(deps.limits ?? {}) };
    this.now = deps.now ?? (() => Date.now());
  }

  /** 变更类操作串行化:后到操作排队在前序完成(无论成败)之后。 */
  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  private get root(): string {
    return this.deps.rootDir();
  }
  private get metaDir(): string {
    return path.join(this.root, META_DIR);
  }
  private get metaFile(): string {
    return path.join(this.metaDir, META_FILE);
  }
  private get usageFile(): string {
    return path.join(this.metaDir, USAGE_FILE);
  }
  private get tmpDir(): string {
    return path.join(this.metaDir, TMP_DIR);
  }

  private tmpFailure(err: unknown, message: string): LibraryFailure {
    return fsFailure(err, 'INTERNAL', message);
  }

  /** mkdir -p that records newly created ancestor dirs (deepest first) so their parent entries can be fsynced. */
  private async mkdirRecordingCreated(absDir: string): Promise<string[]> {
    const target = path.resolve(absDir);
    const created: string[] = [];
    let cursor = target;
    const missing: string[] = [];
    for (;;) {
      try {
        const st = await fs.promises.lstat(cursor);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw Object.assign(new Error('mkdir target is not a directory'), { code: 'ENOTDIR' });
        }
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        missing.push(cursor);
        const parent = path.dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
    }
    for (const dir of missing.reverse()) {
      await fs.promises.mkdir(dir);
      created.push(dir);
    }
    return created;
  }

  private async fsyncAbsDir(absDir: string): Promise<LibraryResult<{ fsynced: boolean }>> {
    const st = await this.lstatTarget(absDir);
    if (!st) return fail('NOT_FOUND', '目录不存在');
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return fail('PATH_INVALID', 'fsyncDir 目标必须是普通目录');
    }
    if (process.platform === 'win32') {
      return { ok: true as const, fsynced: false };
    }
    try {
      const fh = await fs.promises.open(absDir, 'r');
      try {
        await fh.sync();
      } finally {
        await fh.close();
      }
      return { ok: true as const, fsynced: true };
    } catch (err) {
      return this.tmpFailure(err, '目录 fsync 失败');
    }
  }

  /**
   * Fsync parents of directories created when open() first minted this root.
   * Syncing the root inode is not the same as syncing the parent directory entry.
   * Windows still reports fsynced:false after the same path checks.
   */
  async fsyncCreatedAncestors(): Promise<LibraryResult<{ fsynced: boolean }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    if (this.createdAncestorDirs.length === 0) {
      return { ok: true as const, fsynced: true };
    }
    let anyUnsynced = false;
    const parents = new Set<string>();
    for (const created of this.createdAncestorDirs) {
      parents.add(path.dirname(created));
    }
    for (const parent of parents) {
      const synced = await this.fsyncAbsDir(parent);
      if (!synced.ok) return synced;
      if (synced.fsynced !== true) anyUnsynced = true;
    }
    if (process.platform !== 'win32' && !anyUnsynced) this.createdAncestorDirs = [];
    return { ok: true as const, fsynced: !anyUnsynced };
  }
  /** Custom roots must not recreate a vanished or replaced user-selected parent. keep files stay in the renamed-away directory. */
  private customRootUnavailable(
    reason: 'disk-missing' | 'binding-moved' = 'disk-missing',
  ): LibrarySuccess<{ state: LibraryState; reason: string | null; usedBytes: number; fileCount: number }> {
    this.state = 'unavailable';
    this.unavailableReason = reason;
    this.opened = true;
    return { ok: true as const, state: this.state, reason: this.unavailableReason, usedBytes: 0, fileCount: 0 };
  }

  private async inspectCustomParent(): Promise<ReturnType<LibraryVault['customRootUnavailable']> | null> {
    const parent = path.dirname(this.root);
    const grant = this.deps.customParentGrant;
    try {
      const st = await fs.promises.lstat(parent);
      if (st.isSymbolicLink() || !st.isDirectory()) return this.customRootUnavailable('disk-missing');
      let real: string;
      try {
        real = await fs.promises.realpath(parent);
      } catch {
        return this.customRootUnavailable('disk-missing');
      }
      if (grant && real !== grant.realPathAtGrant) return this.customRootUnavailable('binding-moved');
      const stAfter = await fs.promises.lstat(parent);
      if (stAfter.isSymbolicLink() || !stAfter.isDirectory()) return this.customRootUnavailable('disk-missing');
      if (
        grant?.identity
        && grant.identity.ino !== 0
        && (stAfter.dev !== grant.identity.dev || stAfter.ino !== grant.identity.ino)
      ) {
        return this.customRootUnavailable('binding-moved');
      }
      return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return this.customRootUnavailable('disk-missing');
      throw err;
    }
  }

  /** Path vs held parent inode vs grant after fd-relative create. */
  private async assertHeldCustomParent(held: {
    dev: bigint;
    ino: bigint;
  }): Promise<ReturnType<LibraryVault['customRootUnavailable']> | null> {
    const parent = path.dirname(this.root);
    try {
      const st = await fs.promises.lstat(parent, { bigint: true });
      if (st.isSymbolicLink() || !st.isDirectory()) return this.customRootUnavailable('disk-missing');
      if (held.ino !== 0n && (st.dev !== held.dev || st.ino !== held.ino)) {
        return this.customRootUnavailable('binding-moved');
      }
      return this.inspectCustomParent();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return this.customRootUnavailable('disk-missing');
      throw err;
    }
  }

  /* ── 打开与状态 ─────────────────────────────────────────────────── */

  /**
   * 打开(幂等):建目录骨架 → 读/建 meta → 清理超龄 staging 残渣 → 读/扫
   * 用量账本。meta 存在但读不出/不合法 → unavailable(corrupt),**不重建**。
   */
  async open(): Promise<LibraryResult<{ state: LibraryState; reason: string | null; usedBytes: number; fileCount: number }>> {
    return this.runSerialized(async () => {
      if (this.invalidated) {
        return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废(owner 切换/宿主收口);请重新 open');
      }
      let customUsage: UsageLedger | null = null;
      let customUsageDirectory: { dev: bigint; ino: bigint } | null = null;
      try {
        if ((this.deps.locationKind ?? 'default') === 'custom') {
          const before = await this.inspectCustomParent();
          if (before) return before;
          let parentHandle: fs.promises.FileHandle | null = null;
          try {
            const parent = path.dirname(this.root);
            const dirSeg = path.basename(this.root);
            const metaGhost = this.deps.ghostId || dirSeg;
            const metaJson = JSON.stringify({
              version: 1,
              ghostId: metaGhost,
              createdAt: this.now(),
            });
            let openFlags = fs.constants.O_RDONLY;
            if (fs.constants.O_DIRECTORY) openFlags |= fs.constants.O_DIRECTORY;
            if (fs.constants.O_NOFOLLOW) openFlags |= fs.constants.O_NOFOLLOW;
            try {
              parentHandle = await fs.promises.open(parent, openFlags);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code === 'ENOENT') return this.customRootUnavailable('disk-missing');
              throw err;
            }
            const held = await parentHandle.stat({ bigint: true });
            if (!held.isDirectory()) return this.customRootUnavailable('disk-missing');
            const heldId = { dev: held.dev, ino: held.ino };
            const heldBefore = await this.assertHeldCustomParent(heldId);
            if (heldBefore) return heldBefore;
            customUsageDirectory = await this.inspectUsageDirectory();
            const existing = await (this.deps.openExistingCustom ?? openExistingCustomLibrary)({
              parentFd: parentHandle.fd,
              ghostId: dirSeg,
            });
            if (existing.ok) {
              if (this.deps.ghostId && existing.meta.ghostId !== this.deps.ghostId) {
                return this.customRootUnavailable('binding-moved');
              }
              this.meta = existing.meta;
              if (existing.usage) customUsage = existing.usage;
            } else if (existing.code === 'MISSING') {
              // Same vault already had a live custom tree, or binding says this
              // ghost dir was created before: do not mkdir an empty replacement.
              if (this.meta || this.deps.allowCustomInit === false) {
                return this.customRootUnavailable('disk-missing');
              }              const tree = await (this.deps.initCustomTree ?? initCustomLibraryTree)({
                parentFd: parentHandle.fd,
                ghostId: dirSeg,
                metaJson,
              });
              if (!tree.ok) {
                this.state = 'unavailable';
                this.unavailableReason = 'permission';
                this.opened = true;
                return { ok: true as const, state: this.state, reason: this.unavailableReason, usedBytes: 0, fileCount: 0 };
              }
              if (tree.createdMeta) {
                const parsed = JSON.parse(metaJson) as LibraryMeta;
                if (
                  typeof parsed === 'object' && parsed !== null && parsed.version === 1 &&
                  typeof parsed.ghostId === 'string' && typeof parsed.createdAt === 'number'
                ) {
                  this.meta = parsed;
                }
              }
            } else {
              this.state = 'unavailable';
              this.unavailableReason = existing.code === 'CORRUPT' ? 'corrupt' : 'permission';
              this.opened = true;
              return { ok: true as const, state: this.state, reason: this.unavailableReason, usedBytes: 0, fileCount: 0 };
            }
            const afterTree = await this.assertHeldCustomParent(heldId);
            if (afterTree) return afterTree;
            if (existing.ok && (!customUsageDirectory || !(await this.isUsageDirectoryCurrent(customUsageDirectory)))) {
              return this.customRootUnavailable('binding-moved');
            }
          } finally {
            if (parentHandle) {
              try {
                await parentHandle.close();
              } catch {
                /* still close */
              }
            }
          }
        } else {
          this.createdAncestorDirs = await this.mkdirRecordingCreated(this.root);
          await fs.promises.mkdir(this.tmpDir, { recursive: true });
          await fs.promises.mkdir(path.join(this.metaDir, 'backups'), { recursive: true });
        }
      } catch (err) {
        if ((this.deps.locationKind ?? 'default') === 'custom' && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          return this.customRootUnavailable();
        }
        this.state = 'unavailable';
        this.unavailableReason = 'permission';
        this.deps.log?.warn('library open: cannot create root', { error: err instanceof Error ? err.message : String(err) });
        return { ok: true as const, state: this.state, reason: this.unavailableReason, usedBytes: 0, fileCount: 0 };
      }
      const customOpen = (this.deps.locationKind ?? 'default') === 'custom';

      // meta:已存在必须可解析(不可用 ≠ 空);不存在则首建。custom 首次 open 用 held-fd 已写的 meta,不再 path 写。
      if (!this.meta) {
      try {
        const raw = await fs.promises.readFile(this.metaFile, 'utf8');
        const parsed = JSON.parse(raw) as LibraryMeta;
        if (
          typeof parsed !== 'object' || parsed === null || parsed.version !== 1 ||
          typeof parsed.ghostId !== 'string' || typeof parsed.createdAt !== 'number'
          || (this.deps.ghostId !== undefined && parsed.ghostId !== this.deps.ghostId)
        ) {
          throw new Error('malformed meta');
        }
        this.meta = parsed;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          if (customOpen) {
            this.opened = true;
            this.state = 'unavailable';
            this.unavailableReason = 'permission';
            return { ok: true as const, state: this.state, reason: this.unavailableReason, usedBytes: 0, fileCount: 0 };
          }
          this.meta = { version: 1, ghostId: this.deps.ghostId ?? '', createdAt: this.now() };
          const w = await this.writeMetaUnlocked();
          if (w) return w;
        } else {
          this.opened = true;
          this.state = 'unavailable';
          this.unavailableReason = 'corrupt';
          this.deps.log?.warn('library open: meta unreadable; refusing to rebuild', {});
          return { ok: true as const, state: this.state, reason: this.unavailableReason, usedBytes: 0, fileCount: 0 };
        }
      }
      }

      if (!customOpen) await this.sweepStaleTmp();

      // 孤立标记单独存放；只在内存里合并，绝不回写 meta.json（旧快照不能覆盖并发替换的新对象）。
      if (this.meta) {
        const orphaned = await readEffectiveLibraryOrphaned(this.metaDir, this.meta);
        this.meta = {
          version: this.meta.version,
          ghostId: this.meta.ghostId,
          createdAt: this.meta.createdAt,
          ...(orphaned ? { orphaned } : {}),
        };
      }

      try {
        const currentUsageDirectory = customUsageDirectory ?? await this.inspectUsageDirectory();
        if (!currentUsageDirectory || !(await this.isUsageDirectoryCurrent(currentUsageDirectory))) {
          if (customOpen) return this.customRootUnavailable();
          throw new Error('Library metadata directory unavailable');
        }
        if (!this.opened || this.state === 'unavailable' || !(await this.isUsageDirectoryCurrent())) {
          this.usageDirectory = currentUsageDirectory;
          const ledger = await readLibraryUsageSnapshot(this.root).catch(() => null);
          if (!(await this.isUsageDirectoryCurrent())) return this.customRootUnavailable('binding-moved');
          if (customUsage && ledger && (customUsage.files !== ledger.files || customUsage.bytes !== ledger.bytes
            || customUsage.updatedAt !== ledger.updatedAt || customUsage.mutations !== ledger.mutations)) {
            return this.customRootUnavailable('binding-moved');
          }
          this.usage = ledger ?? { files: 0, bytes: 0, updatedAt: 0, mutations: 0 };
          this.usageDirtyOnDisk = ledger?.checkpoint === 'dirty'
            || (!ledger && !(await this.lstatTarget(this.usageFile)));
          this.usageChanged = !ledger || ledger.checkpoint === 'dirty';
          this.usagePrepareFailed = false;
          this.usageTripped = false;
          this.usageScanIncomplete = false;
          if (!ledger || ledger.checkpoint === 'dirty') await this.rescanUsageUnlocked();
        } else if (this.usageTripped || this.usageScanIncomplete) {
          await this.rescanUsageUnlocked();
        }
      } catch {
        this.state = 'unavailable';
        this.unavailableReason = 'io';
        return { ok: true as const, state: this.state, reason: this.unavailableReason, usedBytes: 0, fileCount: 0 };
      }
      this.opened = true;
      if (this.state === 'unavailable') {
        // 上次 open 判过 corrupt 的进程内状态不跨实例;这里防御性复位,
        // 以本次实测为准。
        this.state = 'ready';
        this.unavailableReason = null;
      }
      return { ok: true as const, state: this.effectiveState(), reason: this.effectiveReason(), usedBytes: this.usage.bytes, fileCount: this.usage.files };
    });
  }

  private effectiveState(): LibraryState {
    if (this.state === 'unavailable') return 'unavailable';
    if (this.readonlyReason !== null || this.usageTripped || this.usageScanIncomplete || this.usagePrepareFailed) return 'readonly';
    return 'ready';
  }

  private effectiveReason(): string | null {
    if (this.unavailableReason !== null || this.readonlyReason !== null) return this.unavailableReason ?? this.readonlyReason;
    if (this.usageTripped) return 'usage-scan-limit';
    if (this.usageScanIncomplete) return 'usage-scan-incomplete';
    return this.usagePrepareFailed ? 'usage-checkpoint-io' : null;
  }

  /** status:状态 + 占用 + 磁盘余量 + 软水位(软水位仅告警,不阻断写)。 */
  async status(): Promise<LibraryResult<{
    state: LibraryState;
    reason: string | null;
    usedBytes: number;
    fileCount: number;
    diskFreeBytes: number | null;
    softLimitBytes: number;
    softLimitExceeded: boolean;
    location: 'default' | 'custom';
  }>> {
    if (!this.opened) {
      const o = await this.open();
      if (!o.ok) return o;
    }
    let diskFree: number | null = null;
    if (this.deps.getDiskFreeBytes) {
      try {
        diskFree = await this.deps.getDiskFreeBytes(this.root);
      } catch {
        diskFree = null;
      }
    }
    return {
      ok: true as const,
      state: this.effectiveState(),
      reason: this.effectiveReason(),
      usedBytes: this.usage.bytes,
      fileCount: this.usage.files,
      diskFreeBytes: diskFree,
      softLimitBytes: this.limits.softLimitBytes,
      softLimitExceeded: this.usage.bytes > this.limits.softLimitBytes,
      location: this.deps.locationKind ?? 'default',
    };
  }

  /* ── 写前公共闸 ─────────────────────────────────────────────────── */

  private requireWritable(checkUsage = true): LibraryFailure | null {
    if (this.state === 'unavailable') {
      return fail('LIBRARY_UNAVAILABLE', `Library 不可用(${this.unavailableReason ?? 'io'});不会当作空库处理`);
    }
    if (this.readonlyReason !== null) {
      return fail('LIBRARY_READONLY', `Library 只读(${this.readonlyReason})`);
    }
    if (checkUsage && this.usageTripped) {
      return fail('LIBRARY_UNAVAILABLE', 'Library 结构过大,无法核算占用;请清理后重试');
    }
    if (checkUsage && this.usageScanIncomplete) {
      return fail('LIBRARY_UNAVAILABLE', 'Library 部分条目无法读取,暂时无法核算占用');
    }
    return null;
  }

  /** 磁盘保留水位检查(余量未知时跳过,依赖 ENOSPC 兜底)。 */
  private async checkDiskReserve(extraBytes: number): Promise<LibraryFailure | null> {
    if (!this.deps.getDiskFreeBytes) return null;
    let free: number | null = null;
    try {
      free = await this.deps.getDiskFreeBytes(this.root);
    } catch {
      return null;
    }
    if (free !== null && free - extraBytes < this.limits.diskReserveBytes) {
      return fail('DISK_FULL', `磁盘剩余空间低于保留水位(${this.limits.diskReserveBytes} 字节);请清理磁盘或迁移 Library`);
    }
    return null;
  }

  /** 解析并校验相对路径 → 绝对目标;含越界与祖先 symlink 收敛检查。 */
  private async resolveTarget(relPath: string): Promise<{ target: string; realBase: string; usageTarget: string } | LibraryFailure> {
    const base = this.root;
    let realBase: string;
    try {
      realBase = await fs.promises.realpath(base);
    } catch {
      return fail('LIBRARY_UNAVAILABLE', 'Library 根目录不可访问');
    }
    const target = path.join(base, ...relPath.split('/'));
    if (!isInsideDir(base, target)) return fail('PATH_INVALID', 'path 越界');
    const realTarget = await resolvePathThroughAncestor(realBase, target);
    if (!realTarget) {
      return fail('PATH_INVALID', 'path 越界(中间目录含指向根外的符号链接)');
    }
    return { target, realBase, usageTarget: path.join(base, path.relative(realBase, realTarget)) };
  }

  /** 目标本身不得是 symlink(不穿透);返回 stat 或 null(不存在)。仅用于类型/体积/mtime 检查。 */
  private async lstatTarget(target: string): Promise<fs.Stats | null> {
    try {
      return await fs.promises.lstat(target);
    } catch {
      return null;
    }
  }

  /**
   * dev/ino 身份复验专用 bigint lstat:Windows NTFS 64 位 File ID 超过 2^53 时,
   * 默认 numeric Stats 会在 IEEE-754 float64 舍入下把相邻的不同文件比成相等。
   */
  private async lstatTargetBigInt(target: string): Promise<fs.BigIntStats | null> {
    try {
      return await fs.promises.lstat(target, { bigint: true });
    } catch {
      return null;
    }
  }

  /**
   * 读路径 bigint lstat(可注入)。生产走 lstat({bigint:true}),不存在返回 null。
   * 打开器保持私有,不作为 Agent 工具导出。
   */
  private async lstatIdentityForRead(target: string): Promise<LibraryFileIdentity | null> {
    if (this.deps.lstatForRead) return this.deps.lstatForRead(target);
    try {
      return toLibraryFileIdentity(await fs.promises.lstat(target, { bigint: true }));
    } catch {
      return null;
    }
  }

  /**
   * 读路径打开:O_RDONLY|O_NOFOLLOW,失败不得回落 `open(path,'r')`。
   * 生产包一层 FileHandle;单测可注入。打开器不导出。
   */
  private async openReadHandle(target: string, flags: number): Promise<LibraryReadHandle> {
    if (this.deps.openForRead) return this.deps.openForRead(target, flags);
    const fh = await fs.promises.open(target, flags);
    return {
      stat: async () => toLibraryFileIdentity(await fh.stat({ bigint: true })),
      read: (buffer, offset, length, position) => fh.read(buffer, offset, length, position),
      close: () => fh.close(),
    };
  }

  /* ── 原子写核心 ─────────────────────────────────────────────────── */

  /**
   * 重试等待窗口内复验目标路径边界:祖先目录被换成指向根外(或根内别处)的
   * junction/symlink 时,重新解析结果与首次解析不一致,必须中止,不沿用旧 target。
   */
  private async isTargetBoundaryCurrent(boundary: LibraryTargetBoundary): Promise<boolean> {
    const current = await this.resolveTarget(boundary.relPath);
    return 'target' in current
      && current.target === boundary.target
      && current.usageTarget === boundary.usageTarget;
  }

  private createMutationCurrentGuard(opts?: {
    allowInvalidating?: boolean;
    extra?: LibraryAssertCurrent;
    boundaries?: readonly LibraryTargetBoundary[];
  }): { assertCurrent: () => Promise<boolean>; wasAborted: () => boolean } {
    let aborted = false;
    return {
      wasAborted: () => aborted,
      assertCurrent: async () => {
        if (!opts?.allowInvalidating && (this.invalidating || this.invalidated)) {
          aborted = true;
          return false;
        }
        if (this.usageDirectory !== null && !(await this.isUsageDirectoryCurrent())) {
          aborted = true;
          return false;
        }
        for (const boundary of opts?.boundaries ?? []) {
          if (!(await this.isTargetBoundaryCurrent(boundary))) {
            aborted = true;
            return false;
          }
        }
        if (!opts?.allowInvalidating && this.deps.assertCurrent) {
          try {
            if ((await this.deps.assertCurrent()) === false) {
              aborted = true;
              return false;
            }
          } catch (err) {
            aborted = true;
            throw err;
          }
        }
        if (opts?.extra) {
          try {
            if ((await opts.extra()) === false) {
              aborted = true;
              return false;
            }
          } catch (err) {
            aborted = true;
            throw err;
          }
        }
        return true;
      },
    };
  }

  /**
   * 原子落盘:tmp 独占创建(wx)→ 写 → fsync → rename/link 就位 → identity
   * (dev/ino)复验。ifNotExists 用 link+EEXIST(原子排他);覆盖用 rename
   * (libuv 在 Windows 走 MoveFileEx REPLACE_EXISTING,同为原子替换)。
   * 目录 fsync 在 Windows 不可用(无法 open 目录 fd),跨平台只保证文件体
   * fsync——崩溃最坏留 tmp 残渣(sweepStaleTmp 清理),不留半成品于终位。
   */
  private async atomicWrite(
    target: string,
    bytes: Buffer,
    opts: {
      ifNotExists?: boolean;
      sync?: boolean;
      createParent?: boolean;
      trackUsage?: boolean;
      assertCurrent?: LibraryAssertCurrent;
      allowInvalidating?: boolean;
      boundary?: LibraryTargetBoundary;
    } = {},
  ): Promise<LibraryResult<{ dev: bigint; ino: bigint }>> {
    const tmp = path.join(this.tmpDir, `${randomUUID()}.tmp`);
    let openedStat: fs.BigIntStats | null = null;
    let fh: fs.promises.FileHandle | null = null;
    let renameVerified = false;
    const guard = this.createMutationCurrentGuard({
      allowInvalidating: opts.allowInvalidating,
      extra: opts.assertCurrent,
      boundaries: opts.boundary ? [opts.boundary] : undefined,
    });
    let isTmpChainCurrent: () => Promise<boolean> = async () => true;
    // 退避窗口内 tmp 所在目录链可能被换成库外 junction：清理前复验目录链，不再可信时保留残片
    // （sweepStaleTmp 之后会清），不沿旧路径删到库外同名文件。链未变时该随机名只可能是本次残片。
    const unlinkOwnTmp = async (): Promise<void> => {
      if (!(await isTmpChainCurrent())) {
        this.deps.log?.warn('library atomicWrite tmp cleanup skipped: tmp directory chain replaced');
        return;
      }
      await fs.promises.unlink(tmp).catch(() => {});
    };
    try {
      isTmpChainCurrent = await captureWin32RetryAnchors(toRetryAnchorChain(this.root, tmp));
      if (opts.createParent !== false) await fs.promises.mkdir(path.dirname(target), { recursive: true });
      fh = await fs.promises.open(tmp, 'wx', 0o600);
      await fh.writeFile(bytes);
      if (opts.sync !== false) await fh.sync();
      openedStat = await fh.stat({ bigint: true });
      await fh.close();
      fh = null;
      if (opts.ifNotExists) {
        try {
          await withWin32TransientRetry(() => fs.promises.link(tmp, target), {
            assertCurrent: guard.assertCurrent,
            sourcePath: tmp,
            anchorPaths: toRetryAnchorChain(this.root, tmp, target),
          });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
            return fail('ALREADY_EXISTS', '目标已存在(ifNotExists)');
          }
          throw err;
        }
        await unlinkOwnTmp();
      } else {
        await renameWithTransientRetry(tmp, target, {
          assertCurrent: guard.assertCurrent,
          // 首次 open 写 meta 时 usageDirectory 尚未建立,guard 不复验账本目录;
          // 目录链锚点不依赖它,META_DIR 与库根在首次尝试前就锚定。
          anchorPaths: toRetryAnchorChain(this.root, tmp, target),
        });
      }
      const after = await this.lstatTargetBigInt(target);
      if (!after || !after.isFile() || after.dev !== openedStat.dev || after.ino !== openedStat.ino) {
        if (opts.trackUsage) this.usageNeedsRescan = true;
        // 就位后被换(或落到了非预期对象):如实报内部错误,不静默。
        return fail('INTERNAL', '写入就位校验失败(目标 identity 不一致)');
      }
      renameVerified = !opts.ifNotExists;
      return { ok: true as const, dev: after.dev, ino: after.ino };
    } catch (err) {
      if (guard.wasAborted()) {
        return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，写入已中止');
      }
      return this.tmpFailure(err, '写入失败(主机 IO 错误)');
    } finally {
      if (fh) await fh.close().catch(() => {});
      if (!renameVerified) await unlinkOwnTmp();
    }
  }

  /** 元数据/账本小文件写(meta 目录内,自身也走原子写)。 */
  private async writeJsonAtomic(absFile: string, value: unknown): Promise<LibraryResult<{ dev: bigint; ino: bigint }>> {
    return this.atomicWrite(absFile, Buffer.from(JSON.stringify(value, null, 2), 'utf8'));
  }

  private async writeMetaUnlocked(): Promise<LibraryFailure | null> {
    if (!this.meta) return fail('INTERNAL', 'meta 未初始化');
    const w = await this.writeJsonAtomic(this.metaFile, this.meta);
    return w.ok ? null : w;
  }

  private async inspectUsageDirectory(): Promise<{ dev: bigint; ino: bigint } | null> {
    const root = await this.lstatTarget(this.root);
    if (!root?.isDirectory()) return null;
    const directory = await this.lstatTargetBigInt(this.metaDir);
    return directory?.isDirectory() ? { dev: directory.dev, ino: directory.ino } : null;
  }

  private async isUsageDirectoryCurrent(expected = this.usageDirectory): Promise<boolean> {
    const directory = await this.inspectUsageDirectory();
    return directory !== null && expected !== null
      && directory.dev === expected.dev && directory.ino === expected.ino;
  }

  private async persistUsageUnlocked(
    checkpoint: 'clean' | 'dirty',
    durable: boolean,
    opts?: { assertCurrent?: LibraryAssertCurrent; allowInvalidating?: boolean },
  ): Promise<'ok' | 'io-retryable' | 'io-failed' | 'aborted'> {
    try {
      if (!opts?.allowInvalidating && (this.invalidating || this.invalidated)) return 'aborted';
      if (!(await this.isUsageDirectoryCurrent())) return 'aborted';
      const ledger = {
        files: this.usage.files, bytes: this.usage.bytes, mutations: this.usage.mutations,
        updatedAt: this.now(), checkpoint,
      };
      const result = await this.atomicWrite(this.usageFile, Buffer.from(JSON.stringify(ledger), 'utf8'), {
        sync: durable,
        createParent: false,
        assertCurrent: opts?.assertCurrent,
        allowInvalidating: opts?.allowInvalidating,
      });
      if (!result.ok) {
        if (result.errorCode === 'LIBRARY_UNAVAILABLE') return 'aborted';
        return result.retryable === true ? 'io-retryable' : 'io-failed';
      }
      if (!(await this.isUsageDirectoryCurrent())) return 'aborted';
      return !durable || (await this.fsyncAbsDir(this.metaDir)).ok ? 'ok' : 'io-failed';
    } catch {
      return 'io-failed';
    }
  }

  /**
   * 首次业务变更前写脏标记。脏标记落盘可能在 win32 瞬时锁上退避等待;等待后
   * 调用方沿用的已解析目标可能已被换成指向根外的链接,故落盘后复验 boundaries。
   */
  private async prepareUsageMutationUnlocked(
    assertCurrent?: LibraryAssertCurrent,
    boundaries: readonly LibraryTargetBoundary[] = [],
    anchorTargets: readonly string[] = [],
  ): Promise<LibraryFailure | null> {
    this.usageChanged = true;
    if (!this.usageDirtyOnDisk) {
      // 脏标记在 win32 上可能退避等待：等待期间业务目标的某级目录被移走、同路径重建普通目录时
      // 路径字符串与 realpath 都不变，boundaries 复验识别不了；先记下目录链物理身份，等待后再比。
      const isTargetChainCurrent = await captureWin32DirChainSnapshot(
        toRetryAnchorChain(this.root, ...boundaries.map((boundary) => boundary.target), ...anchorTargets),
      );
      const persisted = await this.persistUsageUnlocked('dirty', true, { assertCurrent });
      if (persisted === 'aborted') {
        return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，写入已中止');
      }
      if (persisted === 'io-retryable') {
        this.usagePrepareFailed = true;
        return fail('LIBRARY_UNAVAILABLE', '无法保存 Library 用量恢复状态，暂不允许写入', {
          retryable: true,
          reason: 'usage-checkpoint-io',
        });
      }
      if (persisted !== 'ok') {
        this.usagePrepareFailed = true;
        return fail('LIBRARY_UNAVAILABLE', '无法保存 Library 用量恢复状态，暂不允许写入');
      }
      this.usageDirtyOnDisk = true;
      if (!(await isTargetChainCurrent())) {
        return fail('LIBRARY_UNAVAILABLE', 'Library 目录已变更，写入已中止');
      }
      for (const boundary of boundaries) {
        if (!(await this.isTargetBoundaryCurrent(boundary))) {
          return fail('LIBRARY_UNAVAILABLE', 'Library 目录已变更，写入已中止');
        }
      }
    }
    this.usagePrepareFailed = false;
    return null;
  }

  private async recordUsageMutationUnlocked(assertCurrent?: LibraryAssertCurrent): Promise<void> {
    this.usage.mutations += 1;
    if (this.usage.mutations % USAGE_BATCH_SIZE === 0 && !this.usageNeedsRescan && this.sqliteUsage.size === 0) {
      if ((await this.persistUsageUnlocked('dirty', false, { assertCurrent })) !== 'ok') {
        this.deps.log?.warn('library usage persist failed', {});
      }
    }
  }

  private async fileUsageSize(target: string): Promise<number | null> {
    try {
      const entry = await fs.promises.lstat(target);
      return entry.isFile() ? entry.size : null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw err;
    }
  }

  private async detectUsageCaseAliasing(): Promise<boolean> {
    if (process.platform === 'win32') return true;
    try {
      const alternate = await fs.promises.lstat(path.join(this.root, META_DIR.toUpperCase()), { bigint: true });
      return alternate.isDirectory() && alternate.ino !== 0n
        && alternate.dev === this.usageDirectory?.dev && alternate.ino === this.usageDirectory.ino;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  private usagePathKey(target: string): string {
    return this.sqliteUsageIgnoreCase ? target.toLowerCase() : foldCase(target);
  }

  private accountFileUsageChange(target: string, priorSize: number | null, nextSize: number | null): void {
    const tracked = this.sqliteUsage.get(this.usagePathKey(target));
    const before = tracked ? tracked.size : priorSize;
    this.usage.bytes = Math.max(0, this.usage.bytes + (nextSize ?? 0) - (before ?? 0));
    this.usage.files = Math.max(0, this.usage.files + Number(nextSize !== null) - Number(before !== null));
    if (tracked) tracked.size = nextSize;
  }

  private async settleSqliteUsageUnlocked(): Promise<void> {
    for (const { target } of this.sqliteUsage.values()) {
      const resolved = await this.resolveTarget(path.relative(this.root, target).split(path.sep).join('/'));
      if (!('target' in resolved)) throw new Error('SQLite usage path unavailable');
      this.accountFileUsageChange(target, null, await this.fileUsageSize(resolved.target));
    }
  }

  /** 清理超龄 staging 残渣(崩溃遗留;龄 > tmpMaxAgeMs)。 */
  private async sweepStaleTmp(): Promise<void> {
    const cutoff = this.now() - this.limits.tmpMaxAgeMs;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(this.tmpDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue; // 非普通条目不动(对齐受管根纪律)
      const full = path.join(this.tmpDir, entry.name);
      try {
        const st = await fs.promises.stat(full);
        if (st.mtimeMs < cutoff) await fs.promises.unlink(full);
      } catch {
        /* 竞态,跳过 */
      }
    }
  }

  /** 用量全量扫描(条数保险丝;触发 fail closed,见 requireWritable)。
   *  宿主命名空间 .cindy-library/ 不计入——那是 meta/账本/staging,不是插件作品。 */
  private async scanUsageUnlocked(): Promise<{ files: number; bytes: number; tripped: boolean; incomplete: boolean }> {
    let files = 0;
    let bytes = 0;
    let visited = 0;
    const trackedSizes = new Map<string, number>();
    const stack: string[] = [this.root];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (dir !== this.root && (err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        if (dir !== this.root) return { files: 0, bytes: 0, tripped: false, incomplete: true };
        throw err;
      }
      for (const entry of entries) {
        if (isLibraryPublishTempName(entry.name)) continue;
        if (dir === this.root && entry.name === META_DIR) continue; // 宿主命名空间不入账
        if (++visited > this.limits.usageScanFuse) return { files: 0, bytes: 0, tripped: true, incomplete: false };
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) {
          try {
            const size = (await fs.promises.stat(full)).size;
            bytes += size;
            if (this.sqliteUsage.size > 0) {
              const key = this.usagePathKey(full);
              if (this.sqliteUsage.has(key)) trackedSizes.set(key, size);
            }
            files += 1;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return { files: 0, bytes: 0, tripped: false, incomplete: true };
          }
        }
      }
    }
    for (const [key, tracked] of this.sqliteUsage) tracked.size = trackedSizes.get(key) ?? null;
    return { files, bytes, tripped: false, incomplete: false };
  }

  /* ── 文件操作 ───────────────────────────────────────────────────── */

  async read(req: { path: unknown; encoding?: unknown; offset?: unknown; length?: unknown }): Promise<LibraryResult<{ path: string; content: string; encoding: 'utf8' | 'base64'; bytes: number; sha256: string }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    const reason = validateLibraryRelPath(req.path, this.limits);
    if (reason) return fail('PATH_INVALID', reason);
    const relPath = req.path as string;
    if (req.encoding !== undefined && req.encoding !== 'utf8' && req.encoding !== 'base64') {
      return fail('PATH_INVALID', 'encoding 只支持 "utf8" / "base64"');
    }
    const resolved = await this.resolveTarget(relPath);
    if (!('target' in resolved)) return resolved;
    // policy-checked 路径的 bigint 身份;打开后再用同 fd fstat 复核。
    // O_NOFOLLOW 只护最终分量;祖先换链靠 dev/ino(ino=0 fail-closed)。
    const expected = await this.lstatIdentityForRead(resolved.target);
    if (!expected) return fail('NOT_FOUND', `文件不存在:${relPath}`);
    if (!expected.isFile()) return fail('PATH_INVALID', `不是文件:${relPath}`);
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    let handle: LibraryReadHandle | null = null;
    try {
      handle = await this.openReadHandle(resolved.target, flags);
      const opened = await handle.stat();
      if (!opened.isFile()) return fail('PATH_INVALID', `不是文件:${relPath}`);
      if (!isSameLibraryFileObject(expected, opened)) {
        return fail('INTERNAL', '读取身份校验失败(目标 identity 不一致)');
      }
      const size = Number(opened.size);
      const offset = typeof req.offset === 'number' && Number.isInteger(req.offset) && req.offset >= 0 ? req.offset : 0;
      if (offset > size) return fail('PATH_INVALID', `offset 超出文件大小(${size})`);
      let length = size - offset;
      if (typeof req.length === 'number' && Number.isInteger(req.length) && req.length >= 0) {
        length = Math.min(length, req.length);
      }
      if (length > this.limits.readMaxBytes) {
        return fail('TOO_LARGE', `读取长度超上限(${length} > ${this.limits.readMaxBytes});请用 offset/length 分段读`);
      }
      const buf = Buffer.alloc(length);
      const { bytesRead } = length === 0 ? { bytesRead: 0 } : await handle.read(buf, 0, length, offset);
      const out = buf.subarray(0, bytesRead);
      const encoding = req.encoding === 'base64' ? ('base64' as const) : ('utf8' as const);
      return {
        ok: true as const,
        path: relPath,
        content: out.toString(encoding),
        encoding,
        bytes: bytesRead,
        sha256: crypto.createHash('sha256').update(out).digest('hex'),
      };
    } catch (err) {
      return this.tmpFailure(err, '读取失败(主机 IO 错误)');
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  async write(req: { path: unknown; content: unknown; encoding?: unknown; ifNotExists?: unknown; assertCurrent?: LibraryAssertCurrent }): Promise<LibraryResult<{ path: string; bytes: number; sha256: string }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    return this.runSerialized(async () => {
      const gate = this.requireWritable();
      if (gate) return gate;
      const reason = validateLibraryRelPath(req.path, this.limits);
      if (reason) return fail('PATH_INVALID', reason);
      const relPath = req.path as string;
      const decoded = decodeContent(req.content, req.encoding, this.limits.writeMaxBytes);
      if (!('bytes' in decoded)) return fail(decoded.errorCode, decoded.message);
      const resolved = await this.resolveTarget(relPath);
      if (!('target' in resolved)) return resolved;
      const st = await this.lstatTarget(resolved.target);
      if (st) {
        if (st.isSymbolicLink()) return fail('PATH_INVALID', '目标是符号链接,拒绝穿透写入');
        if (st.isDirectory()) return fail('PATH_INVALID', `目标是目录:${relPath}`);
      }
      const disk = await this.checkDiskReserve(decoded.bytes.byteLength);
      if (disk) return disk;
      const boundary = { relPath, target: resolved.target, usageTarget: resolved.usageTarget };
      const checkpoint = await this.prepareUsageMutationUnlocked(req.assertCurrent, [boundary]);
      if (checkpoint) return checkpoint;
      const w = await this.atomicWrite(resolved.target, decoded.bytes, {
        ifNotExists: req.ifNotExists === true,
        trackUsage: true,
        assertCurrent: req.assertCurrent,
        boundary,
      });
      if (!w.ok) return w;
      // 用量增量记账(files/bytes);覆盖写扣除旧体积。
      this.accountFileUsageChange(resolved.usageTarget, st?.isFile() ? st.size : null, decoded.bytes.byteLength);
      await this.recordUsageMutationUnlocked(req.assertCurrent);
      return {
        ok: true as const,
        path: relPath,
        bytes: decoded.bytes.byteLength,
        sha256: crypto.createHash('sha256').update(decoded.bytes).digest('hex'),
      };
    });
  }

  async writeBegin(req: { path: unknown; totalBytes: unknown; sha256?: unknown }): Promise<LibraryResult<{ streamId: string }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    return this.runSerialized(async () => {
      const gate = this.requireWritable();
      if (gate) return gate;
      const reason = validateLibraryRelPath(req.path, this.limits);
      if (reason) return fail('PATH_INVALID', reason);
      const relPath = req.path as string;
      if (typeof req.totalBytes !== 'number' || !Number.isInteger(req.totalBytes) || req.totalBytes < 0) {
        return fail('PATH_INVALID', 'totalBytes 必须是非负整数');
      }
      if (req.totalBytes > this.limits.streamMaxTotalBytes) {
        return fail('TOO_LARGE', `分块流总大小超上限(${this.limits.streamMaxTotalBytes} 字节)`);
      }
      if (req.sha256 !== undefined && (typeof req.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(req.sha256))) {
        return fail('PATH_INVALID', 'sha256 必须是 64 位小写十六进制');
      }
      const resolved = await this.resolveTarget(relPath);
      if (!('target' in resolved)) return resolved;
      const st = await this.lstatTarget(resolved.target);
      if (st) {
        if (st.isSymbolicLink()) return fail('PATH_INVALID', '目标是符号链接,拒绝穿透写入');
        if (st.isDirectory()) return fail('PATH_INVALID', `目标是目录:${relPath}`);
      }
      const disk = await this.checkDiskReserve(req.totalBytes);
      if (disk) return disk;
      await this.sweepIdleStreamsUnlocked();
      const streamId = randomUUID();
      const tmpAbs = path.join(this.tmpDir, `${streamId}.stream`);
      let stagedIdentity: StagedIdentity | null;
      const isChainCurrent = await captureWin32RetryAnchors(toRetryAnchorChain(this.root, tmpAbs));
      try {
        const fh = await fs.promises.open(tmpAbs, 'wx', 0o600);
        let handleSt: fs.BigIntStats;
        try {
          handleSt = await fh.stat({ bigint: true });
        } finally {
          await fh.close();
        }
        stagedIdentity = await this.captureStagedIdentityUnlocked(tmpAbs, handleSt, 0n);
      } catch (err) {
        await fs.promises.unlink(tmpAbs).catch(() => {});
        return this.tmpFailure(err, '分块流创建失败(主机 IO 错误)');
      }
      if (!stagedIdentity) {
        await fs.promises.unlink(tmpAbs).catch(() => {});
        return fail('INTERNAL', '分块流暂存文件创建后已变更');
      }
      this.streams.set(streamId, {
        streamId,
        relPath,
        tmpAbs,
        totalBytes: req.totalBytes,
        sha256Declared: (req.sha256 as string | undefined) ?? null,
        hash: crypto.createHash('sha256'),
        written: 0,
        nextSeq: 1,
        ifNotExists: false,
        lastAt: this.now(),
        stagedIdentity,
        isChainCurrent,
      });
      return { ok: true as const, streamId };
    });
  }

  async writeChunk(req: { streamId: unknown; seq: unknown; content: unknown; encoding?: unknown }): Promise<LibraryResult<{ accepted: number }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    // 分块也走串行链:seq 判定与追加落盘之间不允许并发窗口(并发同 seq 会双写)。
    return this.runSerialized(async () => {
      const gate = this.requireWritable();
      if (gate) return gate;
      const stream = typeof req.streamId === 'string' ? this.streams.get(req.streamId) : undefined;
      if (!stream) return fail('STREAM_INVALID', 'streamId 无效或已结束');
      if (stream.digestHex !== undefined) {
        return fail('STREAM_INVALID', '流已进入提交阶段，不能继续追加分块');
      }
      if (typeof req.seq !== 'number' || !Number.isInteger(req.seq) || req.seq !== stream.nextSeq) {
        return fail('STREAM_INVALID', `seq 必须从 1 起连续(期望 ${stream.nextSeq})`);
      }
      const decoded = decodeContent(req.content, req.encoding, this.limits.writeMaxBytes);
      if (!('bytes' in decoded)) return fail(decoded.errorCode, decoded.message);
      if (stream.written + decoded.bytes.byteLength > stream.totalBytes) {
        return fail('STREAM_INVALID', `累计字节数将超出声明的 totalBytes(${stream.totalBytes})`);
      }
      let nextIdentity: StagedIdentity | null = null;
      let stagedChanged = false;
      try {
        const fh = await fs.promises.open(stream.tmpAbs, 'a');
        let handleSt: fs.BigIntStats | null = null;
        try {
          // 两块之间暂存文件可能被替换：追加前确认打开的仍是上一块写完的那个文件。
          if (!matchesStagedIdentity(await fh.stat({ bigint: true }), stream.stagedIdentity)) {
            stagedChanged = true;
          } else {
            await fh.writeFile(decoded.bytes);
            handleSt = await fh.stat({ bigint: true });
          }
        } finally {
          await fh.close();
        }
        if (handleSt) {
          nextIdentity = await this.captureStagedIdentityUnlocked(
            stream.tmpAbs,
            handleSt,
            BigInt(stream.written + decoded.bytes.byteLength),
          );
          if (!nextIdentity) stagedChanged = true;
        }
      } catch (err) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return this.tmpFailure(err, '分块写入失败(主机 IO 错误)');
      }
      if (stagedChanged || !nextIdentity) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return fail('INTERNAL', '暂存文件在分块之间已变更，分块流已中止');
      }
      stream.stagedIdentity = nextIdentity;
      stream.hash.update(decoded.bytes);
      stream.written += decoded.bytes.byteLength;
      stream.nextSeq += 1;
      stream.lastAt = this.now();
      return { ok: true as const, accepted: decoded.bytes.byteLength };
    });
  }

  /** Host-only streaming import. The public writeBegin contract still requires an exact length. */
  async importStream(req: {
    path: string;
    source: AsyncIterable<Uint8Array>;
    totalBytes?: number;
    assertCurrent(): void;
    onProgress?(bytes: number, total?: number): void;
  }): Promise<LibraryResult<{ path: string; bytes: number; sha256: string }>> {
    req.assertCurrent();
    const opened = await this.writeBegin({ path: req.path, totalBytes: req.totalBytes ?? 0 });
    if (!opened.ok) return opened;
    try {
      req.assertCurrent();
      const stream = this.streams.get(opened.streamId);
      if (!stream) return fail('STREAM_INVALID', '文件导入已取消');
      for await (const incoming of req.source) {
        req.assertCurrent();
        for (let offset = 0; offset < incoming.byteLength; offset += this.limits.writeMaxBytes) {
          const bytes = incoming.subarray(offset, offset + this.limits.writeMaxBytes);
          if (stream.written + bytes.byteLength > this.limits.streamMaxTotalBytes) {
            return fail('TOO_LARGE', `文件超出 ${this.limits.streamMaxTotalBytes} 字节上限`);
          }
          const disk = await this.checkDiskReserve(bytes.byteLength);
          req.assertCurrent();
          if (disk) return disk;
          if (req.totalBytes === undefined) stream.totalBytes = stream.written + bytes.byteLength;
          const written = await this.writeChunk({
            streamId: stream.streamId, seq: stream.nextSeq,
            content: Buffer.from(bytes).toString('base64'), encoding: 'base64',
          });
          req.assertCurrent();
          if (!written.ok) return written;
          req.onProgress?.(stream.written, req.totalBytes);
        }
      }
      req.assertCurrent();
      return await this.writeCommit({ streamId: stream.streamId, assertCurrent: req.assertCurrent });
    } finally {
      await this.writeAbort({ streamId: opened.streamId });
    }
  }

  async writeCommit(req: { streamId: unknown; assertCurrent?: LibraryAssertCurrent }): Promise<LibraryResult<{ path: string; bytes: number; sha256: string }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    return this.runSerialized(async () => {
      const gate = this.requireWritable();
      if (gate) return gate;
      const stream = typeof req.streamId === 'string' ? this.streams.get(req.streamId) : undefined;
      if (!stream) return fail('STREAM_INVALID', 'streamId 无效或已结束');
      if (stream.written !== stream.totalBytes) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return fail('STREAM_INVALID', `字节数不完整(已收 ${stream.written} / 声明 ${stream.totalBytes})`);
      }
      // 与 write 一致：检查点落盘前先解析目标并作为边界传入，检查点会在等待前锚定目标目录链、
      // 等待后复验；否则等待期间目标父目录被同路径重建时，下面的 resolveTarget 会把新目录当成可信。
      const preResolved = await this.resolveTarget(stream.relPath);
      if (!('target' in preResolved)) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return preResolved;
      }
      const checkpoint = await this.prepareUsageMutationUnlocked(req.assertCurrent, [
        { relPath: stream.relPath, target: preResolved.target, usageTarget: preResolved.usageTarget },
      ]);
      if (checkpoint) {
        if (checkpoint.retryable === true) {
          stream.lastAt = this.now();
          return checkpoint;
        }
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return checkpoint;
      }
      // 暂存目录链在 writeBegin 时已锚定：上次提交保留流后、或本次检查点等待期间，暂存目录若被换成
      // 库外链接，后续搬运与归位都会落到库外；只撤销内存流、保留残片，不再消费暂存路径。
      if (!(await stream.isChainCurrent())) {
        await this.abortStreamUnlocked(stream.streamId, { keepFile: true }).catch(() => {});
        this.deps.log?.warn('library writeCommit aborted: stream directory chain replaced');
        return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，分块提交已中止');
      }
      // 暂存文件身份在 writeBegin/writeChunk 时已记下：用量检查点退避、两次提交之间等任何等待后，
      // 磁盘上的必须仍是收字节的那个文件，否则摘要不对应磁盘字节。
      if (!matchesStagedIdentity(await this.lstatTargetBigInt(stream.tmpAbs), stream.stagedIdentity)) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return fail('INTERNAL', '暂存文件在等待期间已变更，分块提交已中止');
      }
      const sha256 = stream.digestHex ?? stream.hash.digest('hex');
      stream.digestHex = sha256;
      if (stream.sha256Declared !== null && sha256 !== stream.sha256Declared) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return fail('STREAM_INVALID', 'sha256 校验失败(声明值与实际字节不一致)');
      }
      // fsync staging 后走与 write 相同的就位+复验路径。
      let syncedStaged = false;
      try {
        const fh = await fs.promises.open(stream.tmpAbs, 'r+');
        try {
          syncedStaged = matchesStagedIdentity(await fh.stat({ bigint: true }), stream.stagedIdentity);
          if (syncedStaged) await fh.sync();
        } finally {
          await fh.close();
        }
      } catch (err) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return this.tmpFailure(err, '分块提交失败(主机 IO 错误)');
      }
      if (!syncedStaged) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return fail('INTERNAL', '暂存文件在等待期间已变更，分块提交已中止');
      }
      const resolved = await this.resolveTarget(stream.relPath);
      if (!('target' in resolved)) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return resolved;
      }
      const prior = await this.lstatTarget(resolved.target);
      const publishing = path.join(path.dirname(resolved.target), `.cindy-library-publish-${randomUUID()}.tmp`);
      const guard = this.createMutationCurrentGuard({
        extra: req.assertCurrent,
        boundaries: [{ relPath: stream.relPath, target: resolved.target, usageTarget: resolved.usageTarget }],
      });
      let published = false;
      let movedToPublishing = false;
      // 待发布文件本体身份：退避期间它可能被同目录的其他进程原子替换，
      // 重试或归位前必须复核仍是最初暂存的那个普通文件，否则会把替换内容
      // 发布出去却回执原流缓存的 sha256。
      let publishingIdentity: LibraryFileIdentity | null = null;
      let publishingChanged = false;
      const isPublishingIdentityCurrent = async (): Promise<boolean> => {
        const current = await this.lstatTargetBigInt(publishing);
        const ok = publishingIdentity !== null && current !== null && current.isFile()
          && current.size === BigInt(stream.totalBytes)
          // ino=0(部分网络盘拿不到稳定身份)时只保留类型与大小复验，不误拒存量卷。
          && (publishingIdentity.ino === 0n
            || isSameLibraryFileObject(publishingIdentity, toLibraryFileIdentity(current)));
        if (!ok) publishingChanged = true;
        return ok;
      };
      // 待发布文件与暂存文件所在的目录链：mkdir 之后、首次搬运前锚定。退避窗口内任一级被换成
      // 库外 junction 时，归位与清理都不再沿旧路径执行（否则会改动/删除库外同名文件）。
      let isPublishChainCurrent: () => Promise<boolean> = async () => true;
      // 首次搬运进入退避后才可能出现目录链被换：此后的流中止先复验链，被换时只撤销内存流、保留残片，
      // 不沿旧路径删 stream.tmpAbs（否则会删掉库外同名文件）。
      const abortStreamAfterRetry = async (): Promise<void> => {
        if (await isPublishChainCurrent()) {
          await this.abortStreamUnlocked(stream.streamId).catch(() => {});
          return;
        }
        await this.abortStreamUnlocked(stream.streamId, { keepFile: true });
        this.deps.log?.warn('library writeCommit stream abort cleanup skipped: directory chain replaced');
      };
      try {
        if (!(await guard.assertCurrent())) throw new TransientRetryAbortedError();
        await fs.promises.mkdir(path.dirname(resolved.target), { recursive: true });
        if (!(await guard.assertCurrent())) throw new TransientRetryAbortedError();
        isPublishChainCurrent = await captureWin32RetryAnchors(toRetryAnchorChain(this.root, stream.tmpAbs, publishing));
        // Native Windows replacement requires distinct siblings. A cross-volume
        // mount fails this rename before touching the destination; never copy over it.
        await renameWithTransientRetry(stream.tmpAbs, publishing, {
          assertCurrent: guard.assertCurrent,
          anchorPaths: toRetryAnchorChain(this.root, stream.tmpAbs, publishing),
        });
        movedToPublishing = true;
        // 搬到待发布名后锚定回 writeChunk 记下的身份：fsync 之后到搬运完成之间的替换在这里拦下。
        const stagedSt = await this.lstatTargetBigInt(publishing);
        if (stagedSt === null || !matchesStagedIdentity(stagedSt, stream.stagedIdentity)) {
          publishingChanged = true;
          throw new TransientRetryAbortedError();
        }
        publishingIdentity = toLibraryFileIdentity(stagedSt);
        if (!(await guard.assertCurrent())) throw new TransientRetryAbortedError();
        if (!(await isPublishingIdentityCurrent())) throw new TransientRetryAbortedError();
        await withWin32TransientRetry(() => replaceFile(publishing, resolved.target), {
          assertCurrent: async () => (await guard.assertCurrent()) && (await isPublishingIdentityCurrent()),
          sourcePath: publishing,
          anchorPaths: toRetryAnchorChain(this.root, publishing, resolved.target),
        });
        published = true;
      } catch (err) {
        if (guard.wasAborted()) {
          await abortStreamAfterRetry();
          return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，分块提交已中止');
        }
        if (publishingChanged || err instanceof TransientRetrySourceChangedError) {
          await abortStreamAfterRetry();
          return fail('INTERNAL', '待发布文件在等待期间已变更，分块提交已中止');
        }
        if (isRetryableFsError(err)) {
          let bytesPreserved = !movedToPublishing;
          if (movedToPublishing) {
            let current = false;
            try {
              current = await guard.assertCurrent();
            } catch {
              current = false;
            }
            if (!current) {
              await abortStreamAfterRetry();
              return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，分块提交已中止');
            }
            if (!(await isPublishChainCurrent()) || !(await stream.isChainCurrent())) {
              await abortStreamAfterRetry();
              return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，分块提交已中止');
            }
            if (!(await isPublishingIdentityCurrent())) {
              await abortStreamAfterRetry();
              return fail('INTERNAL', '待发布文件在等待期间已变更，分块提交已中止');
            }
            try {
              // 把待发布临时文件归位回 stream.tmpAbs，保留字节、流状态与缓存摘要供同 streamId 重试。
              await fs.promises.rename(publishing, stream.tmpAbs);
              movedToPublishing = false;
              bytesPreserved = true;
            } catch (restoreErr) {
              this.deps.log?.warn('library writeCommit restore staged stream failed', {
                error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
              });
            }
          }
          if (bytesPreserved) {
            const staged = await this.lstatTarget(stream.tmpAbs);
            if (staged?.isFile() && staged.size === stream.totalBytes) {
              stream.lastAt = this.now();
              return this.tmpFailure(err, '分块提交失败(主机 IO 错误)');
            }
          }
        }
        await abortStreamAfterRetry();
        const failure = this.tmpFailure(err, '分块提交失败(主机 IO 错误)');
        return fail(failure.errorCode, failure.message, failure.reason ? { reason: failure.reason } : undefined);
      } finally {
        // win32 退避后沿旧路径清理前复验目录链；链被换就保留残片，不删到库外同名文件。
        // 链未变时该随机名只可能是本次残片（含被替换的待发布文件），照旧清掉，不留在用户目录。
        if (movedToPublishing && !(await isPublishChainCurrent())) {
          if (published) this.usageNeedsRescan = true;
          this.deps.log?.warn('library writeCommit publish temp cleanup skipped: directory chain replaced');
        } else if (movedToPublishing) {
          await fs.promises.rm(publishing, { force: true }).catch((err) => {
            if (published) this.usageNeedsRescan = true;
            this.deps.log?.warn('library writeCommit publish temp cleanup failed', {
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      }
      // 回执摘要前最后一道：目标必须就是暂存的那个文件(rename 保留对象身份与修改时间)。
      const after = await this.lstatTargetBigInt(resolved.target);
      if (!after || !after.isFile()) {
        this.usageNeedsRescan = true;
        return fail('INTERNAL', '分块提交就位校验失败');
      }
      if (!matchesStagedIdentity(after, stream.stagedIdentity)) {
        this.usageNeedsRescan = true;
        await abortStreamAfterRetry();
        return fail('INTERNAL', '分块提交就位后内容与暂存文件不符，不回执摘要');
      }
      this.streams.delete(stream.streamId);
      this.deps.onStreamClosed?.(stream.streamId);
      this.accountFileUsageChange(resolved.usageTarget, prior?.isFile() ? prior.size : null, stream.totalBytes);
      await this.recordUsageMutationUnlocked(req.assertCurrent);
      return { ok: true as const, path: stream.relPath, bytes: stream.totalBytes, sha256 };
    });
  }

  /** Active writeBegin reservations (declared totalBytes). Staging uses this for hard 8GiB accounting. */
  pendingStreamReservationBytes(): number {
    let total = 0;
    for (const stream of this.streams.values()) total += stream.totalBytes;
    return total;
  }

  /** Leftover .cindy-library/tmp files. ENOENT = 0; permission/corrupt/symlink fail closed. */
  async tmpResidueBytes(): Promise<LibraryResult<{ bytes: number }>> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(this.tmpDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: true as const, bytes: 0 };
      }
      return this.tmpFailure(err, 'staging 残片目录不可读');
    }
    const activeTmp = new Set(Array.from(this.streams.values()).map((stream) => stream.tmpAbs));
    let bytes = 0;
    for (const entry of entries) {
      const full = path.join(this.tmpDir, entry.name);
      if (activeTmp.has(full)) continue;
      let st: fs.Stats;
      try {
        st = await fs.promises.lstat(full);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        return this.tmpFailure(err, 'staging 残片不可读');
      }
      if (st.isSymbolicLink()) {
        return fail('LIBRARY_UNAVAILABLE', 'staging 残片含符号链接');
      }
      if (st.isFile()) bytes += st.size;
    }
    return { ok: true as const, bytes };
  }

  /**
   * Fsync a library-relative directory after durable rename.
   * Reuses resolveTarget identity (symlink/root guard). POSIX failure is not durable.
   * Windows cannot open a directory fd — returns fsynced:false after the same path checks.
   */
  async fsyncDir(relPath: unknown = ''): Promise<LibraryResult<{ fsynced: boolean }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    const rel = relPath === '' || relPath === undefined || relPath === null ? '' : String(relPath);
    let target: string;
    if (rel === '') {
      try {
        target = await fs.promises.realpath(this.root);
      } catch {
        return fail('LIBRARY_UNAVAILABLE', 'Library 根目录不可访问');
      }
    } else {
      const reason = validateLibraryRelPath(rel, this.limits);
      if (reason) return fail('PATH_INVALID', reason);
      const resolved = await this.resolveTarget(rel);
      if (!('target' in resolved)) return resolved;
      target = resolved.target;
    }
    return this.fsyncAbsDir(target);
  }

  async writeAbort(req: { streamId: unknown }): Promise<LibraryResult<{ aborted: boolean }>> {
    const stream = typeof req.streamId === 'string' ? this.streams.get(req.streamId) : undefined;
    if (!stream) return { ok: true as const, aborted: false }; // 幂等
    return this.runSerialized(async () => {
      await this.abortStreamUnlocked(stream.streamId).catch(() => {});
      return { ok: true as const, aborted: true };
    });
  }

  /**
   * 关闭句柄后用路径 lstat 取修改时间(Windows 可能在关句柄时才刷新)，并确认它仍是刚才那个句柄的
   * 文件对象且大小符合预期；不符返回 null。
   */
  private async captureStagedIdentityUnlocked(
    tmpAbs: string,
    handleSt: fs.BigIntStats,
    expectedSize: bigint,
  ): Promise<StagedIdentity | null> {
    const st = await this.lstatTargetBigInt(tmpAbs);
    if (st === null || !st.isFile() || st.size !== expectedSize) return null;
    if (handleSt.ino !== 0n && (st.dev !== handleSt.dev || st.ino !== handleSt.ino)) return null;
    return toStagedIdentity(st);
  }

  private async abortStreamUnlocked(streamId: string, opts?: { keepFile?: boolean }): Promise<void> {
    const stream = this.streams.get(streamId);
    if (!stream) return;
    this.streams.delete(streamId);
    this.deps.onStreamClosed?.(streamId);
    if (opts?.keepFile) return;
    if (!(await stream.isChainCurrent())) {
      this.deps.log?.warn('library stream abort cleanup skipped: directory chain replaced');
      return;
    }
    await fs.promises.unlink(stream.tmpAbs).catch(() => {});
  }

  /** 闲置超时残流清扫(挂在 writeBegin 的串行链上)。 */
  private async sweepIdleStreamsUnlocked(): Promise<void> {
    const cutoff = this.now() - this.limits.streamIdleTimeoutMs;
    for (const stream of Array.from(this.streams.values())) {
      if (stream.lastAt < cutoff) await this.abortStreamUnlocked(stream.streamId).catch(() => {});
    }
  }

  async stat(req: { path: unknown }): Promise<LibraryResult<{ path: string; kind: 'file' | 'dir'; bytes: number; mtime: number }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    const reason = validateLibraryRelPath(req.path, this.limits);
    if (reason) return fail('PATH_INVALID', reason);
    const relPath = req.path as string;
    const resolved = await this.resolveTarget(relPath);
    if (!('target' in resolved)) return resolved;
    const st = await this.lstatTarget(resolved.target);
    if (!st) return fail('NOT_FOUND', `不存在:${relPath}`);
    if (st.isFile()) {
      return { ok: true as const, path: relPath, kind: 'file', bytes: st.size, mtime: Math.round(st.mtimeMs) };
    }
    if (st.isDirectory()) {
      return { ok: true as const, path: relPath, kind: 'dir', bytes: 0, mtime: Math.round(st.mtimeMs) };
    }
    return fail('PATH_INVALID', `不是普通文件或目录:${relPath}`);
  }

  async mkdir(req: { path: unknown; assertCurrent?: LibraryAssertCurrent }): Promise<LibraryResult<{ path: string; existed: boolean }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    return this.runSerialized(async () => {
      const gate = this.requireWritable();
      if (gate) return gate;
      const reason = validateLibraryRelPath(req.path, this.limits);
      if (reason) return fail('PATH_INVALID', reason);
      const relPath = req.path as string;
      const resolved = await this.resolveTarget(relPath);
      if (!('target' in resolved)) return resolved;
      const prior = await this.lstatTarget(resolved.target);
      if (prior) {
        if (!prior.isDirectory()) return fail('ALREADY_EXISTS', `目标已存在且不是目录:${relPath}`);
        return { ok: true as const, path: relPath, existed: true };
      }
      const checkpoint = await this.prepareUsageMutationUnlocked(req.assertCurrent, [
        { relPath, target: resolved.target, usageTarget: resolved.usageTarget },
      ]);
      if (checkpoint) return checkpoint;
      try {
        await fs.promises.mkdir(resolved.target, { recursive: true });
      } catch (err) {
        return this.tmpFailure(err, '创建目录失败(主机 IO 错误)');
      }
      return { ok: true as const, path: relPath, existed: false };
    });
  }

  async list(req: { path?: unknown; recursive?: unknown; cursor?: unknown; limit?: unknown; strict?: unknown }): Promise<LibraryResult<{ entries: Array<{ path: string; kind: 'file' | 'dir'; bytes: number; mtime: number }>; hasMore: boolean; nextCursor: string | null }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    const sub = req.path === undefined || req.path === '' ? '' : String(req.path);
    if (sub !== '') {
      const reason = validateLibraryRelPath(sub, this.limits);
      if (reason) return fail('PATH_INVALID', reason);
    }
    const base = this.root;
    const listRoot = sub === '' ? base : path.join(base, ...sub.split('/'));
    if (!isInsideDir(base, listRoot)) return fail('PATH_INVALID', 'path 越界');
    const recursive = req.recursive === true;
    const strict = req.strict === true;
    const limit = Math.min(
      typeof req.limit === 'number' && Number.isInteger(req.limit) && req.limit > 0 ? req.limit : this.limits.listPageSize,
      this.limits.listPageSize,
    );
    let afterPath: string | null = null;
    if (req.cursor !== undefined && req.cursor !== null) {
      if (typeof req.cursor !== 'string' || req.cursor.length === 0 || !/^[A-Za-z0-9+/=_-]+$/.test(req.cursor)) {
        return fail('PATH_INVALID', 'cursor 非法');
      }
      try {
        const decoded = Buffer.from(req.cursor, 'base64').toString('utf8');
        if (!isSafeGhostRelativePath(decoded)) return fail('PATH_INVALID', 'cursor 非法');
        afterPath = decoded;
      } catch {
        return fail('PATH_INVALID', 'cursor 非法');
      }
    }
    const entries: Array<{ path: string; kind: 'file' | 'dir'; bytes: number; mtime: number }> = [];
    let hasMore = false;
    const push = (rel: string, kind: 'file' | 'dir', bytes: number, mtime: number): boolean => {
      if (afterPath !== null && rel <= afterPath) return true; // 游标之前:跳过但继续走
      if (entries.length >= limit) {
        hasMore = true;
        return false;
      }
      entries.push({ path: rel, kind, bytes, mtime });
      return true;
    };
    try {
      if (!recursive) {
        const dirents = await fs.promises.readdir(listRoot, { withFileTypes: true });
        const names = dirents.map((d) => d.name).filter((n) => !isLibraryPublishTempName(n) && !(listRoot === base && n === META_DIR)).sort();
        for (const name of names) {
          const full = path.join(listRoot, name);
          let st: fs.Stats;
          try {
            st = await fs.promises.lstat(full);
          } catch (err) {
            if (strict && (err as NodeJS.ErrnoException).code !== 'ENOENT') {
              return this.tmpFailure(err, '目录条目不可读');
            }
            continue;
          }
          const rel = path.relative(base, full).split(path.sep).join('/');
          if (st.isSymbolicLink()) {
            if (strict) return fail('LIBRARY_UNAVAILABLE', '目录含符号链接');
            continue;
          }
          if (st.isFile()) {
            if (!push(rel, 'file', st.size, Math.round(st.mtimeMs))) break;
          } else if (st.isDirectory()) {
            if (!push(rel, 'dir', 0, Math.round(st.mtimeMs))) break;
          }
        }
      } else {
        // 递归:先收集全部相对路径(不 stat),全局排序后按游标切片,只为当页
        // 条目取 stat——游标续页要求全局字典序,DFS 逐层排序拼不出全局序。
        const all: Array<{ rel: string; abs: string; isDir: boolean }> = [];
        const stack: string[] = [listRoot];
        while (stack.length > 0) {
          const dir = stack.pop()!;
          let dirents: fs.Dirent[];
          try {
            dirents = await fs.promises.readdir(dir, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const entry of dirents) {
            if (isLibraryPublishTempName(entry.name)) continue;
            if (dir === base && entry.name === META_DIR) continue; // 宿主命名空间不可见
            const full = path.join(dir, entry.name);
            const rel = path.relative(base, full).split(path.sep).join('/');
            if (entry.isDirectory()) {
              all.push({ rel, abs: full, isDir: true });
              stack.push(full);
            } else if (entry.isFile()) {
              all.push({ rel, abs: full, isDir: false });
            }
          }
        }
        all.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
        for (const item of all) {
          if (afterPath !== null && item.rel <= afterPath) continue;
          if (entries.length >= limit) {
            hasMore = true;
            break;
          }
          let st: fs.Stats;
          try {
            st = await fs.promises.lstat(item.abs);
          } catch {
            continue;
          }
          if (item.isDir) entries.push({ path: item.rel, kind: 'dir', bytes: 0, mtime: Math.round(st.mtimeMs) });
          else entries.push({ path: item.rel, kind: 'file', bytes: st.size, mtime: Math.round(st.mtimeMs) });
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: true as const, entries: [], hasMore: false, nextCursor: null };
      }
      return this.tmpFailure(err, '列目录失败(主机 IO 错误)');
    }
    const nextCursor = hasMore && entries.length > 0
      ? Buffer.from(entries[entries.length - 1].path, 'utf8').toString('base64')
      : null;
    return { ok: true as const, entries, hasMore, nextCursor };
  }

  async delete(req: { path: unknown; recursive?: unknown; assertCurrent?: LibraryAssertCurrent }): Promise<LibraryResult<{ path: string; existed: boolean }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    return this.runSerialized(async () => {
      const gate = this.requireWritable();
      if (gate) return gate;
      const reason = validateLibraryRelPath(req.path, this.limits);
      if (reason) return fail('PATH_INVALID', reason);
      const relPath = req.path as string;
      const resolved = await this.resolveTarget(relPath);
      if (!('target' in resolved)) return resolved;
      const st = await this.lstatTarget(resolved.target);
      if (!st) return { ok: true as const, path: relPath, existed: false }; // 幂等
      // 目标本体身份(bigint dev/ino):退避等待期间编辑器原子替换同名文件时,
      // 祖先边界仍一致,只有本体身份能识别「已不是当初要删的那个对象」。
      // 只有确认的 ENOENT 才算「不存在」;EPERM 等瞬时 I/O 错误必须报失败,
      // 否则调用方会把未删除的原件当成已删除(staging 会接着清掉 manifest)。
      let stId: fs.BigIntStats;
      try {
        stId = await fs.promises.lstat(resolved.target, { bigint: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return { ok: true as const, path: relPath, existed: false };
        }
        return this.tmpFailure(err, '删除失败(读取目标身份时主机 IO 错误)');
      }
      const expectedTarget = toLibraryFileIdentity(stId);
      const isTargetIdentityCurrent = async (): Promise<boolean> => {
        const current = await this.lstatTargetBigInt(resolved.target);
        return current !== null
          && current.isDirectory() === stId.isDirectory()
          && current.isSymbolicLink() === stId.isSymbolicLink()
          // ino=0(部分网络盘拿不到稳定身份)时无从比对,只保留类型复验,不误拒删除。
          && (stId.ino === 0n || isSameLibraryFileObject(expectedTarget, toLibraryFileIdentity(current)));
      };
      const boundaries = [{ relPath, target: resolved.target, usageTarget: resolved.usageTarget }];
      const checkpoint = await this.prepareUsageMutationUnlocked(req.assertCurrent, boundaries);
      if (checkpoint) return checkpoint;
      if (!(await isTargetIdentityCurrent())) {
        return fail('INTERNAL', '目标在等待期间已变更，删除已中止');
      }
      const baseGuard = this.createMutationCurrentGuard({ extra: req.assertCurrent, boundaries });
      let targetChanged = false;
      const guard = {
        wasAborted: () => baseGuard.wasAborted() || targetChanged,
        assertCurrent: async (): Promise<boolean> => {
          if (!(await baseGuard.assertCurrent())) return false;
          if (!(await isTargetIdentityCurrent())) {
            targetChanged = true;
            return false;
          }
          return true;
        },
      };
      let removedBytes = 0;
      let removedFiles = 0;
      if (st.isDirectory()) {
        if (req.recursive === true) {
          const usage = await this.scanDirUsage(resolved.usageTarget);
          try {
            await withWin32TransientRetry(
              () => fs.promises.rm(resolved.target, { recursive: true, force: false }),
              // 目标本体由 guard 里的 dev/ino 复验锚定(目录内容会变,不比大小/修改时间)。
              { assertCurrent: guard.assertCurrent, anchorPaths: toRetryAnchorChain(this.root, resolved.target) },
            );
          } catch (err) {
            const remaining = await this.scanDirUsage(resolved.usageTarget);
            this.usage.bytes = Math.max(0, this.usage.bytes - usage.bytes + remaining.bytes);
            this.usage.files = Math.max(0, this.usage.files - usage.files + remaining.files);
            if (targetChanged) return fail('INTERNAL', '目标在重试期间已变更，删除已中止');
            if (guard.wasAborted()) {
              return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，删除已中止');
            }
            return this.tmpFailure(err, '删除目录失败(主机 IO 错误)');
          }
          removedBytes = usage.bytes;
          removedFiles = usage.files;
          for (const [key, { target }] of this.sqliteUsage) {
            if (isInsideDir(this.usagePathKey(resolved.usageTarget), key)) this.accountFileUsageChange(target, null, null);
          }
        } else {
          try {
            await withWin32TransientRetry(
              () => fs.promises.rmdir(resolved.target),
              { assertCurrent: guard.assertCurrent, anchorPaths: toRetryAnchorChain(this.root, resolved.target) },
            );
          } catch (err) {
            if (targetChanged) return fail('INTERNAL', '目标在重试期间已变更，删除已中止');
            if (guard.wasAborted()) {
              return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，删除已中止');
            }
            if ((err as NodeJS.ErrnoException).code === 'ENOTEMPTY') {
              return fail('ALREADY_EXISTS', '目录非空;需要 recursive:true 才能递归删除');
            }
            return this.tmpFailure(err, '删除目录失败(主机 IO 错误)');
          }
        }
      } else if (st.isFile() || st.isSymbolicLink()) {
        // 库内 symlink(插件造不出来,但磁盘可能有):unlink 链接本身,不穿透。
        try {
          await withWin32TransientRetry(
            () => fs.promises.unlink(resolved.target),
            { assertCurrent: guard.assertCurrent, anchorPaths: toRetryAnchorChain(this.root, resolved.target) },
          );
        } catch (err) {
          if (targetChanged) return fail('INTERNAL', '目标在重试期间已变更，删除已中止');
          if (guard.wasAborted()) {
            return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，删除已中止');
          }
          return this.tmpFailure(err, '删除文件失败(主机 IO 错误)');
        }
        this.accountFileUsageChange(resolved.usageTarget, st.isFile() ? st.size : null, null);
        // 空目录剪枝(向上 rmdir 到根为止,遇非空即停):不剪则目录残骸永久
        // 计入用量扫描(与 fsSlot 同教训)。
        let dir = path.dirname(resolved.target);
        while (isInsideDir(this.root, dir) && foldCase(dir) !== foldCase(path.resolve(this.root))) {
          try {
            await fs.promises.rmdir(dir);
          } catch {
            break;
          }
          dir = path.dirname(dir);
        }
      } else {
        return fail('PATH_INVALID', `不是可删除对象:${relPath}`);
      }
      this.usage.bytes = Math.max(0, this.usage.bytes - removedBytes);
      this.usage.files = Math.max(0, this.usage.files - removedFiles);
      await this.recordUsageMutationUnlocked(req.assertCurrent);
      return { ok: true as const, path: relPath, existed: true };
    });
  }

  private async scanDirUsage(dir: string): Promise<{ files: number; bytes: number }> {
    let files = 0;
    let bytes = 0;
    const stack = [dir];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(cur, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.usageNeedsRescan = true;
        continue;
      }
      for (const entry of entries) {
        if (isLibraryPublishTempName(entry.name)) continue;
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile() && !this.sqliteUsage.has(this.usagePathKey(full))) {
          try {
            bytes += (await fs.promises.stat(full)).size;
            files += 1;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.usageNeedsRescan = true;
          }
        }
      }
    }
    return { files, bytes };
  }

  async rename(req: { from: unknown; to: unknown; overwrite?: unknown; assertCurrent?: LibraryAssertCurrent }): Promise<LibraryResult<{ from: string; to: string }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    return this.runSerialized(async () => {
      const gate = this.requireWritable();
      if (gate) return gate;
      for (const p of [req.from, req.to]) {
        const reason = validateLibraryRelPath(p, this.limits);
        if (reason) return fail('PATH_INVALID', reason);
      }
      const from = req.from as string;
      const to = req.to as string;
      if (from === to) return { ok: true as const, from, to };
      const src = await this.resolveTarget(from);
      if (!('target' in src)) return src;
      const dst = await this.resolveTarget(to);
      if (!('target' in dst)) return dst;
      const st = await this.lstatTargetBigInt(src.target);
      if (!st) return fail('NOT_FOUND', `源不存在:${from}`);
      if (!st.isFile()) return fail('PATH_INVALID', `只能重命名文件(目录请逐文件处理):${from}`);
      const prior = await this.lstatTarget(dst.target);
      if (prior) {
        if (prior.isSymbolicLink()) return fail('PATH_INVALID', '目标是符号链接,拒绝覆盖');
        if (prior.isDirectory()) return fail('PATH_INVALID', `目标是目录:${to}`);
        if (req.overwrite !== true) return fail('ALREADY_EXISTS', `目标已存在:${to}(需 overwrite:true 才覆盖)`);
      }
      const disk = await this.checkDiskReserve(0);
      if (disk) return disk;
      const boundaries = [
        { relPath: from, target: src.target, usageTarget: src.usageTarget },
        { relPath: to, target: dst.target, usageTarget: dst.usageTarget },
      ];
      const checkpoint = await this.prepareUsageMutationUnlocked(req.assertCurrent, boundaries);
      if (checkpoint) return checkpoint;
      const guard = this.createMutationCurrentGuard({ extra: req.assertCurrent, boundaries });
      const expectedSrc = toLibraryFileIdentity(st);
      const identity = { dev: st.dev, ino: st.ino };
      let linked = false;
      let sourceChanged = false;
      const isSourceIdentityCurrent = async (): Promise<boolean> => {
        const currentSrc = await this.lstatTargetBigInt(src.target);
        return currentSrc !== null && currentSrc.isFile()
          && isSameLibraryFileObject(expectedSrc, toLibraryFileIdentity(currentSrc));
      };
      const assertSourceIdentityCurrent = async (): Promise<boolean> => {
        if (!(await guard.assertCurrent())) return false;
        if (!(await isSourceIdentityCurrent())) {
          sourceChanged = true;
          return false;
        }
        return true;
      };
      // 检查点(usage.json 脏标记)落盘可能经历 Win32 退避;首次 link/rename 不走
      // 重试回调,须在此复验源仍是当初那个普通文件,否则会把替换物覆到目标上。
      // (会话/祖先边界已由检查点复验,这里只补源本体身份。)
      // ino=0 的卷(部分 Windows/网络盘)无稳定身份:首次校验只要求源仍是普通文件,
      // 保留存量兼容;真正经历退避的重试路径仍 fail-closed。
      const sourceStillValid = expectedSrc.ino === 0n
        ? (await this.lstatTargetBigInt(src.target))?.isFile() === true
        : await isSourceIdentityCurrent();
      if (!sourceStillValid) {
        return fail('INTERNAL', '源文件在等待期间已变更，重命名已中止');
      }
      try {
        await fs.promises.mkdir(path.dirname(dst.target), { recursive: true });
        const moveAnchors = toRetryAnchorChain(this.root, src.target, dst.target);
        if (req.overwrite === true) {
          await renameWithTransientRetry(src.target, dst.target, {
            assertCurrent: async () => {
              if (!(await assertSourceIdentityCurrent())) return false;
              const currentDst = await this.lstatTarget(dst.target);
              if (currentDst && (currentDst.isSymbolicLink() || currentDst.isDirectory())) {
                sourceChanged = true;
                return false;
              }
              return true;
            },
            anchorPaths: moveAnchors,
          });
        } else {
          // 原子排他:link 失败 EEXIST = 目标刚被并发创建;成功后 unlink 源。
          // link+unlink 两步之间崩溃会留下两份同容文件(内容不变,无损坏),
          // 下次覆盖写/rename 自愈——比「先查再 rename」的 TOCTOU 窗口安全。
          await withWin32TransientRetry(() => fs.promises.link(src.target, dst.target), {
            assertCurrent: assertSourceIdentityCurrent,
            sourcePath: src.target,
            anchorPaths: moveAnchors,
          });
          linked = true;
          // 重试 unlink 前还须确认目标仍是刚链接的同一对象:退避期间目标被替换时,
          // 源是原内容的最后一份副本,删掉即丢数据,应保留源并中止。
          await withWin32TransientRetry(() => fs.promises.unlink(src.target), {
            assertCurrent: async () => {
              if (!(await assertSourceIdentityCurrent())) return false;
              const currentDst = await this.lstatTargetBigInt(dst.target);
              if (!currentDst || !currentDst.isFile()
                || !isSameLibraryFileObject(expectedSrc, toLibraryFileIdentity(currentDst))) {
                sourceChanged = true;
                return false;
              }
              return true;
            },
            sourcePath: src.target,
            anchorPaths: moveAnchors,
          });
        }
      } catch (err) {
        if (linked) this.usageNeedsRescan = true;
        if (guard.wasAborted()) {
          return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，重命名已中止');
        }
        if (sourceChanged) {
          return fail('INTERNAL', '源文件或目标在重试期间已变更，重命名已中止');
        }
        const failure = this.tmpFailure(err, '重命名失败(主机 IO 错误)');
        if (linked) {
          return fail(failure.errorCode, failure.message, failure.reason ? { reason: failure.reason } : undefined);
        }
        return failure;
      }
      const after = await this.lstatTargetBigInt(dst.target);
      if (!after || !after.isFile() || after.dev !== identity.dev || after.ino !== identity.ino) {
        this.usageNeedsRescan = true;
        return fail('INTERNAL', '重命名就位校验失败(identity 不一致)');
      }
      // 账本:文件数不变;覆盖替换时扣掉被替换文件的体积与计数。
      const fileBytes = Number(st.size);
      this.accountFileUsageChange(src.usageTarget, fileBytes, null);
      this.accountFileUsageChange(dst.usageTarget, prior?.isFile() ? prior.size : null, fileBytes);
      // 账本落盘可能经历 Win32 退避;期间源祖先乃至库根本身若被换成库外链接,沿旧路径剪枝会删到
      // 库外空目录。库根整体被换时重新解析的路径字符串不变,边界复验识别不了,故先记下
      // 库根到源父目录整条链的物理身份;剪枝前两者都复验,不通过就跳过(剪枝只是整理,跳过无害)。
      const isPruneChainCurrent = await captureWin32DirChainSnapshot(toRetryAnchorChain(this.root, src.target));
      await this.recordUsageMutationUnlocked(req.assertCurrent);
      if (!(await isPruneChainCurrent()) || !(await this.isTargetBoundaryCurrent(boundaries[0]))) {
        return { ok: true as const, from, to };
      }
      // 源空目录剪枝(rename 腾出的父目录不残留)。
      let dir = path.dirname(src.target);
      while (isInsideDir(this.root, dir) && foldCase(dir) !== foldCase(path.resolve(this.root))) {
        try {
          await fs.promises.rmdir(dir);
        } catch {
          break;
        }
        dir = path.dirname(dir);
      }
      return { ok: true as const, from, to };
    });
  }

  /* ── 生命周期与显式状态控制 ─────────────────────────────────────── */

  /** 卸载标记(上层 uninstall 流程调用;数据本体不动,只写独立标记文件)。 */
  async markOrphaned(displayName: string): Promise<LibraryFailure | null> {
    return this.runSerialized(async () => {
      if (!this.meta) return fail('INTERNAL', 'meta 未初始化');
      try {
        return await this.writeOrphanStateUnlocked(this.meta, { state: 'orphaned', name: displayName }, async () => {
          if (this.invalidating || this.invalidated) {
            throw Object.assign(new Error('Library 实例已作废'), { code: 'LIBRARY_ABORTED' });
          }
        });
      } catch (err) {
        return this.tmpFailure(err, 'Library orphaned 标记写入失败');
      }
    });
  }

  /**
   * 仅对**已存在**的 Library 写入卸载 orphaned 标记，绝不为空/缺失目录建库或初始化 meta，
   * 也绝不写入/覆写 meta.json：状态独立落在本代次的 .cindy-library/orphan-<代次哈希>.json，
   * 绑定本次读到的 meta.ghostId + meta.createdAt。meta.json 事后被别的写者原子替换成新对象时，
   * 旧代次的文件不会被新代次读取，旧快照不会覆盖新对象。
   * 每次目录探测、读取、建临时目录、写临时文件与原子替换前均复核 `assertCurrent`；
   * 准入被撤销时立即中止、仅清理本次临时文件并原样上抛准入错误，便于调用方保留待办续办。
   */
  async markExistingOrphaned(
    displayName: string,
    opts?: { assertCurrent?: LibraryAssertCurrent },
  ): Promise<LibraryFailure | null> {
    let admissionAborted = false;
    let admissionError: unknown = null;
    const checkCurrent = async (): Promise<void> => {
      try {
        if (this.invalidating || this.invalidated) {
          throw Object.assign(new Error('Library 实例已作废'), { code: 'LIBRARY_ABORTED' });
        }
        if (this.deps.assertCurrent) {
          if ((await this.deps.assertCurrent()) === false) {
            throw Object.assign(new Error('Library 准入已撤销'), { code: 'LIBRARY_ABORTED' });
          }
        }
        if (opts?.assertCurrent) {
          if ((await opts.assertCurrent()) === false) {
            throw Object.assign(new Error('Library 准入已撤销'), { code: 'LIBRARY_ABORTED' });
          }
        }
      } catch (err) {
        admissionAborted = true;
        admissionError = err;
        throw err;
      }
    };

    /** 只读打开既有 meta.json 并校验；不建库、不建 meta、不写盘。 */
    const readExistingMeta = async (): Promise<
      | { kind: 'missing' }
      | { kind: 'failure'; failure: LibraryFailure }
      | { kind: 'ok'; meta: LibraryMeta }
    > => {
      let pathStat: fs.BigIntStats;
      try {
        pathStat = await fs.promises.lstat(this.metaFile, { bigint: true });
      } catch (err) {
        await checkCurrent();
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
        return { kind: 'failure', failure: this.tmpFailure(err, 'Library meta 不可读') };
      }
      await checkCurrent();
      if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
        return { kind: 'failure', failure: fail('LIBRARY_UNAVAILABLE', 'Library meta 不是普通文件') };
      }
      // 非阻塞有界读：meta.json 被换成 FIFO/超大文件时同样安全放弃，不无限挂起。
      const raw = await readBoundedSettingsFile(this.metaFile, LIBRARY_META_MAX_BYTES);
      await checkCurrent();
      if (raw === null) {
        return { kind: 'failure', failure: fail('LIBRARY_UNAVAILABLE', 'Library meta 不可读或损坏，拒绝覆盖') };
      }
      const value = parseLibraryMeta(raw);
      if (
        !value ||
        (this.deps.ghostId !== undefined && value.ghostId !== this.deps.ghostId)
      ) {
        return { kind: 'failure', failure: fail('LIBRARY_UNAVAILABLE', 'Library meta 损坏，拒绝覆盖') };
      }
      return { kind: 'ok', meta: value };
    };

    await checkCurrent();
    return this.runSerialized(async () => {
      await checkCurrent();

      let rootStat: fs.BigIntStats;
      try {
        rootStat = await fs.promises.lstat(this.root, { bigint: true });
      } catch (err) {
        await checkCurrent();
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        return this.tmpFailure(err, 'Library 根目录不可读');
      }
      await checkCurrent();
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return fail('LIBRARY_UNAVAILABLE', 'Library 根目录不是普通目录');
      }

      let metaDirStat: fs.BigIntStats;
      try {
        metaDirStat = await fs.promises.lstat(this.metaDir, { bigint: true });
      } catch (err) {
        await checkCurrent();
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        return this.tmpFailure(err, 'Library 元数据目录不可读');
      }
      await checkCurrent();
      if (metaDirStat.isSymbolicLink() || !metaDirStat.isDirectory()) {
        return fail('LIBRARY_UNAVAILABLE', 'Library 元数据目录不是普通目录');
      }

      const read = await readExistingMeta();
      if (read.kind === 'missing') return null;
      if (read.kind === 'failure') return read.failure;

      let tmpStat: fs.BigIntStats | null = null;
      try {
        tmpStat = await fs.promises.lstat(this.tmpDir, { bigint: true });
      } catch (err) {
        await checkCurrent();
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          return this.tmpFailure(err, 'Library tmp 目录不可读');
        }
      }
      await checkCurrent();
      if (!tmpStat) {
        try {
          await fs.promises.mkdir(this.tmpDir);
        } catch (err) {
          await checkCurrent();
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
            return this.tmpFailure(err, 'Library tmp 目录创建失败');
          }
        }
        await checkCurrent();
      } else if (tmpStat.isSymbolicLink() || !tmpStat.isDirectory()) {
        return fail('LIBRARY_UNAVAILABLE', 'Library tmp 目录不是普通目录');
      }

      try {
        return await this.writeOrphanStateUnlocked(read.meta, { state: 'orphaned', name: displayName }, checkCurrent);
      } catch (err) {
        if (admissionAborted) throw admissionError;
        await checkCurrent();
        return this.tmpFailure(err, 'Library orphaned 标记写入失败');
      }
    });
  }

  /**
   * 原子写本代次隔离的状态文件（tmp + rename），绝不触碰 meta.json，也不碰别的代次文件。
   * win32 退避在首次尝试前会先异步采集源与锚点身份，所以准入复核放进操作体：
   * 首次与每次重试都在真正 rename 前过 checkCurrent。
   */
  private async writeOrphanStateUnlocked(
    meta: LibraryMeta,
    payload: { state: 'orphaned'; name: string } | { state: 'cleared' },
    checkCurrent: () => Promise<void>,
  ): Promise<LibraryFailure | null> {
    const at = this.now();
    const stateFile = libraryOrphanStateFile(this.metaDir, meta.ghostId, meta.createdAt);
    const record: LibraryOrphanStateRecord = payload.state === 'orphaned'
      ? { version: 1, ghostId: meta.ghostId, metaCreatedAt: meta.createdAt, state: 'orphaned', at, name: payload.name }
      : { version: 1, ghostId: meta.ghostId, metaCreatedAt: meta.createdAt, state: 'cleared', at };
    const tmp = path.join(this.tmpDir, `${randomUUID()}.tmp`);
    let fh: fs.promises.FileHandle | null = null;
    let createdTmp = false;
    let renameVerified = false;
    let isTmpChainCurrent: () => Promise<boolean> = async () => true;
    const unlinkOwnTmp = async (): Promise<void> => {
      if (!createdTmp) return;
      if (!(await isTmpChainCurrent())) return;
      await fs.promises.unlink(tmp).catch(() => {});
    };
    try {
      isTmpChainCurrent = await captureWin32RetryAnchors(toRetryAnchorChain(this.root, tmp));
      await checkCurrent();
      fh = await fs.promises.open(tmp, 'wx', 0o600);
      createdTmp = true;
      await checkCurrent();
      await fh.writeFile(Buffer.from(JSON.stringify(record, null, 2), 'utf8'));
      await checkCurrent();
      await fh.sync();
      const openedStat = await fh.stat({ bigint: true });
      await fh.close();
      fh = null;
      await checkCurrent();
      await withWin32TransientRetry(async () => {
        await checkCurrent();
        await fs.promises.rename(tmp, stateFile);
      }, {
        assertCurrent: async () => {
          await checkCurrent();
          return true;
        },
        sourcePath: tmp,
        anchorPaths: toRetryAnchorChain(this.root, tmp, stateFile),
      });
      const after = await this.lstatTargetBigInt(stateFile);
      if (!after || !after.isFile() || after.dev !== openedStat.dev || after.ino !== openedStat.ino) {
        return fail('INTERNAL', '写入就位校验失败(orphan state identity 不一致)');
      }
      renameVerified = true;
      this.meta = payload.state === 'orphaned'
        ? { version: meta.version, ghostId: meta.ghostId, createdAt: meta.createdAt, orphaned: { at, name: payload.name } }
        : { version: meta.version, ghostId: meta.ghostId, createdAt: meta.createdAt };
      return null;
    } finally {
      if (fh) await fh.close().catch(() => {});
      if (!renameVerified) await unlinkOwnTmp();
    }
  }

  /**
   * 重装清除卸载标记：只把本代次状态文件原子写成 'cleared'，用它屏蔽老布局 meta.json 里的
   * orphaned 字段。全程零 unlink、零覆写 meta.json：并发换入的新代次（含其状态文件）物理路径
   * 不同，绝不可能被误删或覆盖。磁盘 meta.json 缺失/损坏/已换代时只清内存态。
   */
  async clearOrphaned(): Promise<LibraryFailure | null> {
    return this.runSerialized(async () => {
      if (!this.meta) return fail('INTERNAL', 'meta 未初始化');
      const mine = { ghostId: this.meta.ghostId, createdAt: this.meta.createdAt };
      const cleared: LibraryMeta = { version: this.meta.version, ghostId: mine.ghostId, createdAt: mine.createdAt };
      const rawMeta = await readBoundedSettingsFile(this.metaFile, LIBRARY_META_MAX_BYTES);
      const disk = rawMeta === null ? null : parseLibraryMeta(rawMeta);
      if (!disk || disk.ghostId !== mine.ghostId || disk.createdAt !== mine.createdAt) {
        // 磁盘缺失/损坏/已换代：只清内存态；绝不写任何代次文件，也绝不覆写 meta.json。
        this.meta = cleared;
        return null;
      }
      const failure = await this.writeOrphanStateUnlocked(this.meta, { state: 'cleared' }, async () => {
        if (this.invalidating || this.invalidated) {
          throw Object.assign(new Error('Library 实例已作废'), { code: 'LIBRARY_ABORTED' });
        }
      }).catch((err: unknown) => this.tmpFailure(err, 'Library orphaned 标记清理失败'));
      this.meta = cleared;
      return failure;
    });
  }

  getMeta(): Readonly<LibraryMeta> | null {
    return this.meta;
  }

  /** 库根绝对路径(宿主侧代码用:面板路由/备份目标等;不经插件)。 */
  getRootDir(): string {
    return this.root;
  }

  /**
   * 面板投影路由(cindy-ghost://<id>/library/<relPath>)的宿主侧解析:
   * 相对路径 → 已存在普通文件的绝对路径。路径纪律与 read 同源;任何校验
   * 不过(越界/symlink/不存在/是目录)返回 null,调用方统一折叠 404。
   */
  /** Stream the whole file for hash+size; never slurps 8GiB into memory. */
  async hashFile(relPath: string): Promise<LibraryResult<{ path: string; bytes: number; sha256: string }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    const reason = validateLibraryRelPath(relPath, this.limits);
    if (reason) return fail('PATH_INVALID', reason);
    const resolved = await this.resolveTarget(relPath);
    if (!('target' in resolved)) return resolved;
    const expected = await this.lstatIdentityForRead(resolved.target);
    if (!expected) return fail('NOT_FOUND', `文件不存在:${relPath}`);
    if (!expected.isFile()) return fail('PATH_INVALID', `不是文件:${relPath}`);
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    let handle: LibraryReadHandle | null = null;
    try {
      handle = await this.openReadHandle(resolved.target, flags);
      const opened = await handle.stat();
      if (!opened.isFile()) return fail('PATH_INVALID', `不是文件:${relPath}`);
      if (!isSameLibraryFileObject(expected, opened)) {
        return fail('INTERNAL', '读取身份校验失败(目标 identity 不一致)');
      }
      const size = Number(opened.size);
      const hash = crypto.createHash('sha256');
      const buf = Buffer.alloc(Math.min(1024 * 1024, Math.max(size, 1)));
      let pos = 0;
      while (pos < size) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
        if (bytesRead === 0) break;
        hash.update(buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
      if (pos !== size) return fail('INTERNAL', '读取不完整');
      return { ok: true as const, path: relPath, bytes: size, sha256: hash.digest('hex') };
    } catch (err) {
      return this.tmpFailure(err, '读取失败(主机 IO 错误)');
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  async resolveExistingFile(relPath: string): Promise<string | null> {
    const reason = validateLibraryRelPath(relPath, this.limits);
    if (reason) return null;
    const resolved = await this.resolveTarget(relPath);
    if (!('target' in resolved)) return null;
    const st = await this.lstatTarget(resolved.target);
    if (!st || !st.isFile()) return null;
    return resolved.target;
  }

  /**
   * dbPath(库内 .sqlite 相对路径)→ 绝对路径,走与 read 同源的收敛校验
   * (库内预置的目录 symlink 指向根外时,合法相对 dbPath 也拒——SQLite 打开
   * 的文件必须落在库根内,review:dbPath 绕过 symlink 收敛)。文件本体可以
   * 不存在(新建库),校验只针对路径与祖先。
   */
  async resolveDbTarget(relPath: string): Promise<string | null> {
    const reason = validateLibraryRelPath(relPath, this.limits);
    if (reason) return null;
    const resolved = await this.resolveTarget(relPath);
    if (!('target' in resolved)) return null;
    const st = await this.lstatTarget(resolved.target);
    if (st && !st.isFile() && !st.isSymbolicLink()) return null; // 目录/非常规对象不可当库
    if (!st?.isSymbolicLink()) return resolved.usageTarget;
    const real = await fs.promises.realpath(resolved.target).catch(() => null);
    if (!real || !isInsideDir(resolved.realBase, real)) return null;
    return path.join(this.root, path.relative(resolved.realBase, real));
  }

  /** 迁移等场景显式置只读(读写闸见 requireWritable)。 */
  setReadonly(reason: string): void {
    this.readonlyReason = reason;
  }

  clearReadonly(): void {
    this.readonlyReason = null;
  }

  getLiveUsageSnapshot(): { usedBytes: number; fileCount: number } | null {
    if (!this.opened || this.effectiveState() !== 'ready' || this.usageNeedsRescan || this.sqliteUsage.size > 0) return null;
    return { usedBytes: this.usage.bytes, fileCount: this.usage.files };
  }

  /**
   * 供设置页概览使用的串行快照读取：留在 runSerialized 串行链内，
   * 避免 Windows 上与 atomicWrite(meta.json / usage.json) 并发撞锁。
   */
  async readOverviewSnapshot(): Promise<LibraryOverviewSnapshot | null> {
    return this.runSerialized(async () => {
      if (!this.opened || this.invalidated) return null;
      const state = this.effectiveState();
      const reason = this.effectiveReason();
      if (state === 'unavailable') {
        return { meta: this.meta ? { ...this.meta } : null, usage: null, state, reason };
      }
      const live = this.getLiveUsageSnapshot();
      let usage: LibraryOverviewSnapshot['usage'] = live ? { ...live, dirty: false } : null;
      if (!usage) {
        try {
          const snap = await readLibraryUsageSnapshot(this.root);
          if (snap) {
            usage = { usedBytes: snap.bytes, fileCount: snap.files, dirty: snap.checkpoint === 'dirty' };
          }
        } catch {
          usage = null;
        }
      }
      return { meta: this.meta ? { ...this.meta } : null, usage, state, reason };
    });
  }

  /**
   * relPath 给出时:用量脏标记首次落盘可能经历 Win32 退避,等待期间祖先目录
   * 可被换成指向根外的链接;落盘后按 relPath 重新 resolveDbTarget,与调用方
   * 先前解析出的 databasePath 不一致即中止,不把陈旧绝对路径交给 SQLite。
   */
  async prepareExternalMutation(
    databasePath: string,
    assertCurrent?: LibraryAssertCurrent,
    relPath?: string,
  ): Promise<LibraryFailure | null> {
    return this.runSerialized(async () => {
      const gate = this.requireWritable(false);
      if (gate) return gate;
      const pending: { key: string; target: string; size: number | null }[] = [];
      try {
        this.sqliteUsageIgnoreCase ??= await this.detectUsageCaseAliasing();
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
          const target = databasePath + suffix;
          const key = this.usagePathKey(target);
          if (!this.sqliteUsage.has(key)) {
            pending.push({ key, target, size: await this.fileUsageSize(target) });
          }
        }
      } catch (err) {
        return this.tmpFailure(err, '无法读取 SQLite 用量基线');
      }
      const wasDirtyOnDisk = this.usageDirtyOnDisk;
      // 检查点在 win32 上可能退避等待：目录链不变而数据库文件本体被原子替换（或原本不存在、被别人建出）时，
      // 只比路径识别不了。等待前记下数据库文件的物理身份（不存在也记下），落盘后复验再交给 SQLite。
      let databaseBefore: DatabaseFileIdentity;
      try {
        databaseBefore = await readDatabaseFileIdentity(databasePath);
      } catch (err) {
        return this.tmpFailure(err, '无法读取 SQLite 数据库文件身份');
      }
      // SQLite 实际目标及其库内别名的目录链一并锚定：等待期间同路径重建普通目录时，路径字符串复验识别不了。
      const anchorTargets = relPath === undefined ? [databasePath] : [databasePath, path.join(this.root, relPath)];
      const checkpoint = await this.prepareUsageMutationUnlocked(assertCurrent, [], anchorTargets);
      if (checkpoint) return checkpoint;
      if (!wasDirtyOnDisk && relPath !== undefined && (await this.resolveDbTarget(relPath)) !== databasePath) {
        return fail('LIBRARY_UNAVAILABLE', 'Library 目录已变更，写入已中止');
      }
      if (!wasDirtyOnDisk) {
        let databaseAfter: DatabaseFileIdentity;
        try {
          databaseAfter = await readDatabaseFileIdentity(databasePath);
        } catch (err) {
          return this.tmpFailure(err, '无法读取 SQLite 数据库文件身份');
        }
        if (!isSameDatabaseFile(databaseBefore, databaseAfter)) {
          return fail('INTERNAL', 'SQLite 数据库文件在等待期间已变更，已中止');
        }
      }
      for (const { key, target, size } of pending) this.sqliteUsage.set(key, { target, size });
      return null;
    });
  }

  private async rescanUsageUnlocked() {
    const scanned = await this.scanUsageUnlocked();
    this.usageTripped = scanned.tripped;
    this.usageScanIncomplete = scanned.incomplete;
    if (!scanned.tripped && !scanned.incomplete) {
      this.usage = { files: scanned.files, bytes: scanned.bytes, updatedAt: this.now(), mutations: 0 };
    }
    return scanned;
  }

  async reconcileUsage(): Promise<LibraryResult<{ files: number; bytes: number; tripped: boolean }>> {
    return this.runSerialized(async () => {
      if (this.invalidated) return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废');
      try {
        const scanned = await this.rescanUsageUnlocked();
        if (scanned.incomplete) return fail('LIBRARY_UNAVAILABLE', 'Library 用量扫描不完整');
        if (!scanned.tripped) {
          const checkpoint = await this.prepareUsageMutationUnlocked();
          if (checkpoint) return checkpoint;
          if ((await this.persistUsageUnlocked('dirty', false)) !== 'ok') this.deps.log?.warn('library usage persist failed', {});
        }
        return { ok: true as const, files: scanned.files, bytes: scanned.bytes, tripped: scanned.tripped };
      } catch (err) {
        return this.tmpFailure(err, 'Library 用量扫描失败');
      }
    });
  }

  /** owner 切换/宿主收口:作废在途流并拒绝后续操作(实例弃用,不可重开)。 */
  async invalidate(checkpointAllowed = true): Promise<void> {
    this.invalidating = true;
    await this.runSerialized(async () => {
      if (this.invalidated) return;
      this.invalidated = true;
      const canCheckpoint = checkpointAllowed && this.opened && this.state !== 'unavailable' && this.usageChanged
        && !this.usageTripped && !this.usageScanIncomplete;
      this.state = 'unavailable';
      this.unavailableReason = 'io';
      for (const stream of Array.from(this.streams.values())) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
      }
      if (!canCheckpoint) return;
      try {
        if (!(await this.isUsageDirectoryCurrent())) return;
        if (this.usageNeedsRescan) await this.rescanUsageUnlocked();
        else await this.settleSqliteUsageUnlocked();
        if (
          !this.usageTripped
          && !this.usageScanIncomplete
          && (await this.persistUsageUnlocked('clean', true, { allowInvalidating: true })) !== 'ok'
        ) {
          this.deps.log?.warn('library usage checkpoint at close failed', {});
        }
      } catch {
        this.deps.log?.warn('library usage reconcile at close failed', {});
      }
    });
  }
}

/**
 * 默认卷余量探测:优先 fs.statfs(Node ≥ 18.15 / Electron 新版),不可用
 * 返回 null(上层跳过写前硬闸,依赖 ENOSPC 兜底)。独立导出便于测试注入。
 */
export async function statfsFreeBytes(root: string): Promise<number | null> {
  const statfs = (fs.promises as unknown as { statfs?: (p: string) => Promise<{ bsize: number; bavail: number }> }).statfs;
  if (typeof statfs !== 'function') return null;
  try {
    const st = await statfs(root);
    return st.bsize * st.bavail;
  } catch {
    return null;
  }
}
