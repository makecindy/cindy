import fs from 'node:fs';
import { renameSyncWithRetry } from '../utils/atomicWriteFile.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { createHmac, randomBytes } from 'node:crypto';

// Process-local comparison keys: restarting invalidates all outstanding expectations.
const revisionKey = randomBytes(32);

export type OverrideSettingsSnapshot<T> =
  | (OverrideSettingsState<T> & { status: 'ready'; revision: string })
  | { status: 'unreadable'; revision: null };

export interface OverrideSettingsMutation<T> {
  set?: Partial<T>;
  clear?: Array<keyof T>;
}
type OverrideSettingsPatchOptions = { preserveDefaults?: boolean; repairMalformedFile?: boolean };
/** Internal locked writer context. Raw overrides never enter the public snapshot. */
type OverrideSettingsMutationFactory<T> = (current: OverrideSettingsState<T>, overrides: Readonly<Partial<T> & Record<string, unknown>>) => OverrideSettingsMutation<T>;

export interface OverrideSettingsCommitOptions {
  expectedRevision?: string;
  /** Bound growth from the current file size, including legacy files above the inspection default. */
  maxGrowthBytes?: number;
  /** Recheck authorization/owner after acquiring the actual file lock. */
  assertCurrent?: () => void;
  /** Profile-writability guard checked before mkdir, every lock/recovery attempt, and commit. */
  assertWritable?: () => void;
  applyDependentUpdate?: () => Promise<void>;
}

/** Deliberately contains no path, raw contents or parser detail. */
export class OverrideSettingsError extends Error {
  constructor(readonly code: 'CONFLICT' | 'UNREADABLE' | 'BUSY' | 'SCOPE_CHANGED') {
    super(`Settings ${code.toLowerCase()}`);
  }
}

import { withCrossProcessLock } from '../device-link/crossProcessLock.js';

interface Logger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface OverrideSettingsState<T> {
  value: T;
  isCustomized: boolean;
  defaults: T;
  customizedKeys: string[];
}

export interface OverrideSettingsFile<T> {
  read(): T;
  /** Fresh read for durable decisions: only ENOENT counts as absence. */
  readStrict(): T;
  readState(): OverrideSettingsState<T>;
  /** Fresh, side-effect-free inspection. Never repairs/removes a bad file. */
  inspect(): OverrideSettingsSnapshot<T>;
  /** Explicit set/clear and CAS execute under the SAME lock as legacy atomic writers. */
  commitAtomic(
    mutation: OverrideSettingsMutation<T> | OverrideSettingsMutationFactory<T>,
    options?: OverrideSettingsCommitOptions,
  ): Promise<OverrideSettingsSnapshot<T> & { status: 'ready' }>;
  onChanged(listener: () => void): () => void;
  writePatch(patch: Partial<T>, options?: OverrideSettingsPatchOptions): void;
  /** 跨进程锁内强制现读盘上 overrides，再合并 patch 并原子替换文件。 */
  writePatchAtomic(patch: Partial<T>, options?: { preserveDefaults?: boolean; assertWritable?: () => void }): Promise<void>;
  /** 在同一把跨进程锁内基于最新磁盘快照计算并写入 patch。 */
  updateAtomic(
    updater: (current: OverrideSettingsState<T>) => Partial<T> | null,
    options?: { preserveDefaults?: boolean; assertWritable?: () => void; prepareLockedWrite?: () => void },
  ): Promise<T>;
  reset(): T;
  /** 跨进程锁内删除 override 文件。 */
  resetAtomic(options?: { assertWritable?: () => void }): Promise<T>;
  /**
   * 文件被进程外修改(用户/agent 手改配置)时失效缓存,下次 read 现读。
   * 文件身份守卫(dev/ino/size/mtime):文件没变时零开销(一次 stat),不重读不重复打 loaded 日志。
   * 同一 mtime 刻度内的原子替换(rename 换 inode)或改长度也会失效缓存。
   * 支持"直接改文件即生效"语义的 store 在读取入口调用;不调用 = 原缓存语义。
   * maxAgeMs > 0 时允许复用上次文件核对；默认零保留即时外部变化检测。
   */
  invalidateIfChanged(maxAgeMs?: number): void;
  /** 文件存在但读不了(只有 preserveUnreadableFile 的 store 会区分)；此时 read() 返回的是默认值。 */
  isUnreadable(): boolean;
}

interface CachedState<T> extends OverrideSettingsState<T> {
  overrides: Record<string, unknown>;
  readStatus: 'missing' | 'readable' | 'unreadable';
  malformed?: boolean;
}

/**
 * The process-wide value of `preserveUnreadableFile` for stores that do not set it. The desktop
 * never changes it, so an unreadable file is deleted as before. The Host sets it once at boot:
 * while it shares a settings directory with the desktop window process, it must not delete a
 * user settings file it cannot read. A store's own `preserveUnreadableFile` takes precedence.
 */
let preserveUnreadableFilesByDefault = false;

export function setPreserveUnreadableSettingsFilesByDefault(preserve: boolean): void {
  preserveUnreadableFilesByDefault = preserve;
}

/** The same default, for the settings files read outside createOverrideSettingsFile. */
export function isPreservingUnreadableSettingsFilesByDefault(): boolean {
  return preserveUnreadableFilesByDefault;
}

/**
 * Atomic mutations use the ordinary/advisory lock tier and still require the
 * lock to be held. `scopeKey` guards owner/session drift separately; neither
 * concern is an authorization decision that should inherit the plugin
 * security-boundary lock's process-identity and durable-recovery machinery.
 */
export function createOverrideSettingsFile<T>(options: {
  filePath: () => string;
  defaults: T | (() => T);
  normalize: (raw: unknown) => T;
  mergeOverrides?: (args: {
    patch: Partial<T>;
    next: T;
    defaults: T;
    overrides: Record<string, unknown>;
  }) => Record<string, unknown>;
  log: Logger;
  label: string;
  /** owner/session 跨 await 切换时让原子写 fail closed。 */
  scopeKey?: () => string;
  /** 读写文件的大小硬上限；超限时拒绝读取或落盘，避免主进程无界分配。 */
  maxBytes?: number;
  /** 'until-write' preserves damage on read and repairs saved, known fields on a desktop write. */
  preserveUnreadableFile?: boolean | 'until-write';
  /** 设置值可能含敏感数据时，仅记录加载状态，不把 normalized value 写入日志。 */
  logLoadedValue?: boolean;
  /** 读取错误可能带出原文件片段时，不把错误详情写入日志。 */
  logReadErrorDetails?: boolean;
  validateOverrides?: (overrides: Record<string, unknown>) => void;
  /** Optional write guard (e.g. Node Host profileHold) checked before mkdir, lock attempts, and commits. */
  assertWritable?: () => void;
}): OverrideSettingsFile<T> {
  const listeners = new Set<() => void>();
  let cached: CachedState<T> | null = null;
  let cachedResolvedPath: string | null = null;
  let cachedScopeKey: string | undefined;
  let lastIdentityCheckAt: number | null = null;
  /** 缓存装载时文件的身份;null = 装载时文件不存在(默认态)。 */
  let cachedFileIdentity: string | null = null;

  const defaults = (): T =>
    clone(typeof options.defaults === 'function' ? (options.defaults as () => T)() : options.defaults);

  /**
   * 当前文件身份;文件不存在时 null,其它 stat 错误返回独立哨兵避免与"无文件"混淆。
   * 只比 mtime 不够:文件系统的 mtime 有刻度(Linux 常见 4ms),刻度内的替换或改写 mtime 不变。
   */
  function statFileIdentity(): string | null {
    try {
      return fileIdentity(fs.statSync(options.filePath(), { bigint: true }));
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? null : 'error';
    }
  }

  function readState(strict = false): OverrideSettingsState<T> {
    invalidateIfPathChanged();
    if (strict) {
      cached = null;
      cachedFileIdentity = null;
    }
    if (cached) return toPublicState(cached);
    const file = options.filePath();
    cachedResolvedPath = file;
    cachedScopeKey = options.scopeKey?.();
    lastIdentityCheckAt = Date.now();
    let readStatus: CachedState<T>['readStatus'] = 'missing';
    let malformed = false;
    const preserveUnreadableFile = options.preserveUnreadableFile ?? preserveUnreadableFilesByDefault;
    try {
      let stat: fs.BigIntStats | null;
      if (strict) {
        try { stat = fs.statSync(file, { bigint: true }); }
        catch (err) {
          if ((err as { code?: string })?.code !== 'ENOENT') throw err;
          stat = null;
        }
      } else stat = fs.existsSync(file) ? fs.statSync(file, { bigint: true }) : null;
      if (stat) {
        if (options.maxBytes !== undefined && Number(stat.size) > options.maxBytes) {
          throw new Error(`file exceeds ${options.maxBytes} byte limit`);
        }
        const text = fs.readFileSync(file, 'utf-8');
        let parsed: unknown;
        try { parsed = JSON.parse(text); }
        catch (error) { malformed = error instanceof SyntaxError; throw error; }
        if (preserveUnreadableFile && !isLoggableObject(parsed)) {
          malformed = true;
          throw new Error('settings file root must be an object');
        }
        const overrides = isLoggableObject(parsed) ? parsed : {};
        cachedFileIdentity = fileIdentity(stat);
        cached = {
          value: options.normalize({ ...defaults(), ...overrides }),
          isCustomized: Object.keys(overrides).length > 0,
          defaults: defaults(),
          customizedKeys: Object.keys(overrides),
          overrides,
          readStatus: 'readable',
        };
        options.log.info(`${options.label} settings loaded`, {
          ...(options.logLoadedValue === false
            ? {}
            : isLoggableObject(cached.value)
              ? cached.value
              : { value: cached.value }),
          path: file,
          isCustomized: cached.isCustomized,
        });
        return toPublicState(cached);
      }
    } catch (err) {
      if (strict) throw new Error(`${options.label} settings file is unavailable`);
      if (preserveUnreadableFile) readStatus = 'unreadable';
      options.log.warn(`${options.label} settings read failed; falling back to defaults`, {
        ...(options.logReadErrorDetails === false
          ? {}
          : { error: err instanceof Error ? err.message : String(err) }),
        path: file,
      });
      if (!preserveUnreadableFile) {
        try {
          fs.unlinkSync(file);
        } catch {
          // no-op
        }
      }
    }

    // 保留坏文件时记住它的身份，避免每次读取重复解析/刷日志；用户修复后
    // invalidateIfChanged 会看到文件变化并自动重试。
    cachedFileIdentity = readStatus === 'unreadable' ? statFileIdentity() : null;
    cached = {
      value: defaults(),
      isCustomized: false,
      defaults: defaults(),
      customizedKeys: [],
      overrides: {},
      readStatus,
      malformed,
    };
    return toPublicState(cached);
  }

  function inspect(maxBytes = options.maxBytes ?? 64 * 1024): OverrideSettingsSnapshot<T> {
    const file = options.filePath();
    const currentDefaults = defaults();
    let overrides: Record<string, unknown> = {};
    let readStatus: CachedState<T>['readStatus'] = 'missing';
    try {
      let text: string | undefined;
      try {
        const bytes = readBoundedFileNoFollowSync(file, maxBytes);
        if (bytes === null) return { status: 'unreadable', revision: null };
        text = bytes.toString('utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (text !== undefined) {
        const parsed: unknown = JSON.parse(text);
        if (!isLoggableObject(parsed)) throw new Error('invalid settings');
        overrides = parsed;
        options.validateOverrides?.(overrides);
        readStatus = 'readable';
      }
      const state: CachedState<T> = {
        value: options.normalize({ ...currentDefaults, ...overrides }),
        defaults: currentDefaults,
        customizedKeys: Object.keys(overrides),
        isCustomized: Object.keys(overrides).length > 0,
        overrides,
        readStatus,
      };
      cached = state;
      cachedFileIdentity = null;
      cachedResolvedPath = file;
      cachedScopeKey = options.scopeKey?.();
      lastIdentityCheckAt = Date.now();
      const revision = createHmac('sha256', revisionKey)
        .update(stableStringify({ file, scope: options.scopeKey?.(), defaults: currentDefaults, overrides }))
        .digest('base64url');
      return { ...clone(toPublicState(state)), status: 'ready', revision };
    } catch {
      return { status: 'unreadable', revision: null };
    }
  }

  async function commitAtomic(
    mutation: OverrideSettingsMutation<T> | OverrideSettingsMutationFactory<T>,
    commitOptions: OverrideSettingsCommitOptions = {},
  ): Promise<OverrideSettingsSnapshot<T> & { status: 'ready' }> {
    const checkWritable = () => {
      options.assertWritable?.();
      commitOptions.assertWritable?.();
    };
    const file = options.filePath();
    const scope = options.scopeKey?.();
    checkWritable();
    commitOptions.assertCurrent?.();
    fs.mkdirSync(pathDirname(file), { recursive: true });
    return withCrossProcessLock(
      `${file}.lock`,
      { label: `${options.label}-settings`, waitMs: 12_000, beforeAttempt: checkWritable },
      async (lock) => {
        if (!lock.held) throw new OverrideSettingsError('BUSY');
        if (options.filePath() !== file || options.scopeKey?.() !== scope) {
          throw new OverrideSettingsError('SCOPE_CHANGED');
        }
        checkWritable();
        commitOptions.assertCurrent?.();
        let maxBytes = options.maxBytes;
        if (commitOptions.maxGrowthBytes !== undefined) {
          try {
            const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
            maxBytes = Math.min(maxBytes ?? Infinity, Number(stat?.size ?? 0n) + commitOptions.maxGrowthBytes);
          } catch {
            throw new OverrideSettingsError('UNREADABLE');
          }
        }
        const { applyDependentUpdate } = commitOptions;
        const inspectedIdentity = applyDependentUpdate ? statFileIdentity() : undefined;
        const before = inspect(maxBytes);
        if (before.status !== 'ready') throw new OverrideSettingsError('UNREADABLE');
        if (commitOptions.expectedRevision !== undefined && before.revision !== commitOptions.expectedRevision) {
          throw new OverrideSettingsError('CONFLICT');
        }
        const change = typeof mutation === 'function' ? mutation(before, clone(cached!.overrides) as Partial<T> & Record<string, unknown>) : mutation;
        const applyWithSnapshot = applyDependentUpdate && (async () => {
          if (inspectedIdentity === 'error') throw new OverrideSettingsError('UNREADABLE');
          if (statFileIdentity() !== inspectedIdentity) throw new OverrideSettingsError('CONFLICT');
          await applyDependentUpdate();
          if (statFileIdentity() !== inspectedIdentity) throw new OverrideSettingsError('CONFLICT');
        });
        if (!Object.keys(change.set ?? {}).length && !change.clear?.length) {
          if (applyWithSnapshot) await applyWithSnapshot();
          checkWritable();
          commitOptions.assertCurrent?.();
          return before;
        }
        const overrides = { ...cached!.overrides };
        for (const key of change.clear ?? []) delete overrides[String(key)];
        Object.assign(overrides, change.set ?? {});
        options.validateOverrides?.(overrides);
        // 在发布前完成所有可能失败的解释和回执构造；rename 后不再依赖磁盘回读。
        const prepared = prepareState(overrides, before.defaults);
        const receipt = { ...clone(toPublicState(prepared)), status: 'ready' as const,
          revision: createHmac('sha256', revisionKey).update(stableStringify({ file, scope, defaults: before.defaults, overrides })).digest('base64url') };
        if (applyWithSnapshot) await applyWithSnapshot();
        checkWritable();
        commitOptions.assertCurrent?.();
        writeOverrides(overrides, prepared, maxBytes);
        return receipt;
      },
    );
  }

  function notifyChanged(): void {
    for (const listener of listeners) {
      try { listener(); } catch { /* Subscribers never turn a saved write into a failure. */ }
    }
  }

  function invalidateIfChanged(maxAgeMs = 0): void {
    invalidateIfPathChanged();
    if (!cached) return;
    const at = Date.now();
    const age = lastIdentityCheckAt === null ? Infinity : at - lastIdentityCheckAt;
    if (Number.isFinite(maxAgeMs) && age >= 0 && age < maxAgeMs) return;
    lastIdentityCheckAt = at;
    if (statFileIdentity() !== cachedFileIdentity) {
      cached = null;
      cachedFileIdentity = null;
    }
  }

  function writePatch(patch: Partial<T>, writeOptions?: OverrideSettingsPatchOptions): void {
    const repairOnWrite = options.preserveUnreadableFile === 'until-write' && !preserveUnreadableFilesByDefault;
    if (repairOnWrite || writeOptions?.repairMalformedFile) invalidateIfChanged();
    const current = readWritableState(writeOptions?.repairMalformedFile);
    const next = options.normalize({ ...current.value, ...patch });
    const currentDefaults = defaults();
    const currentOverrides = cached?.overrides ?? {};
    const nextOverrides = options.mergeOverrides
      ? options.mergeOverrides({
          patch,
          next,
          defaults: currentDefaults,
          overrides: currentOverrides,
        })
      : (() => {
          const overrides = { ...currentOverrides };
          for (const key of Object.keys(patch) as Array<keyof T>) {
            const normalizedValue = next[key];
            if (!writeOptions?.preserveDefaults && isEqual(normalizedValue, currentDefaults[key])) {
              delete overrides[String(key)];
            } else {
              overrides[String(key)] = normalizedValue;
            }
          }
          return overrides;
        })();
    if (repairOnWrite) {
      // Recover the domain's typed values without creating absent overrides or removing future keys.
      for (const key in currentDefaults) {
        if (Object.hasOwn(nextOverrides, key)) nextOverrides[key] = next[key];
      }
    }
    if (
      cached?.readStatus !== 'unreadable' &&
      !(Object.keys(nextOverrides).length === 0 && cached?.readStatus === 'readable') &&
      isEqual(nextOverrides, currentOverrides)
    ) {
      return;
    }
    writeOverrides(nextOverrides);
  }

  async function writePatchAtomic(
    patch: Partial<T>,
    writeOptions?: { preserveDefaults?: boolean; assertWritable?: () => void },
  ): Promise<void> {
    const checkWritable = () => {
      options.assertWritable?.();
      writeOptions?.assertWritable?.();
    };
    const file = options.filePath();
    const scopeKey = options.scopeKey?.();
    checkWritable();
    fs.mkdirSync(pathDirname(file), { recursive: true });
    await withCrossProcessLock(
      `${file}.lock`,
      { label: `${options.label}-settings`, waitMs: 12_000, beforeAttempt: checkWritable },
      async (status) => {
        if (!status.held) {
          throw new Error(`${options.label} settings are busy in another process`);
        }
        if (options.filePath() !== file || options.scopeKey?.() !== scopeKey) {
          throw new Error(
            `${options.label} settings scope changed while waiting for the write lock`,
          );
        }
        checkWritable();
        refreshLockedState();
        writePatch(patch, writeOptions);
      },
    );
  }

  async function updateAtomic(
    updater: (current: OverrideSettingsState<T>) => Partial<T> | null,
    writeOptions?: { preserveDefaults?: boolean; assertWritable?: () => void; prepareLockedWrite?: () => void },
  ): Promise<T> {
    const checkWritable = () => {
      options.assertWritable?.();
      writeOptions?.assertWritable?.();
    };
    const file = options.filePath();
    const scopeKey = options.scopeKey?.();
    checkWritable();
    fs.mkdirSync(pathDirname(file), { recursive: true });
    return withCrossProcessLock(
      `${file}.lock`,
      { label: `${options.label}-settings`, waitMs: 12_000, beforeAttempt: checkWritable },
      async (status) => {
        if (!status.held) {
          throw new Error(`${options.label} settings are busy in another process`);
        }
        if (options.filePath() !== file || options.scopeKey?.() !== scopeKey) {
          throw new Error(
            `${options.label} settings scope changed while waiting for the write lock`,
          );
        }
        checkWritable();
        writeOptions?.prepareLockedWrite?.();
        refreshLockedState();
        const current = readWritableState();
        const patch = updater(current);
        if (patch === null) return current.value;
        checkWritable();
        writePatch(patch, writeOptions);
        return readState().value;
      },
    );
  }

  function prepareState(overrides: Record<string, unknown>, currentDefaults = defaults()): CachedState<T> {
    return {
      value: options.normalize({ ...currentDefaults, ...overrides }),
      defaults: currentDefaults,
      isCustomized: Object.keys(overrides).length > 0,
      customizedKeys: Object.keys(overrides),
      overrides,
      readStatus: Object.keys(overrides).length > 0 ? 'readable' : 'missing',
    };
  }

  function writeOverrides(overrides: Record<string, unknown>, prepared = prepareState(overrides), maxBytes = options.maxBytes): void {
    if (Object.keys(overrides).length === 0) {
      reset();
      return;
    }
    const file = options.filePath();
    const tmp = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    const serialized = JSON.stringify(overrides, null, 2);
    if (
      maxBytes !== undefined &&
      Buffer.byteLength(serialized, 'utf-8') > maxBytes
    ) {
      throw new Error(`file exceeds ${maxBytes} byte limit`);
    }
    fs.mkdirSync(pathDirname(file), { recursive: true });
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
      | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    let replaced = false;
    try {
      try {
        fs.writeFileSync(fd, serialized, 'utf-8');
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      renameSyncWithRetry(tmp, file, true);
      replaced = true;
    } finally {
      if (!replaced) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* Preserve the original write error. */ }
      }
    }
    cachedFileIdentity = statFileIdentity();
    cachedResolvedPath = file;
    cachedScopeKey = options.scopeKey?.();
    lastIdentityCheckAt = Date.now();
    cached = prepared;
    notifyChanged();
  }

  function reset(): T {
    const file = options.filePath();
    cachedResolvedPath = file;
    cachedScopeKey = options.scopeKey?.();
    lastIdentityCheckAt = Date.now();
    try {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
      }
    } catch (err) {
      options.log.warn(`${options.label} settings reset failed`, {
        error: err instanceof Error ? err.message : String(err),
        path: file,
      });
      throw err;
    }
    cachedFileIdentity = null;
    cached = {
      value: defaults(),
      isCustomized: false,
      defaults: defaults(),
      customizedKeys: [],
      overrides: {},
      readStatus: 'missing',
    };
    options.log.info(`${options.label} settings reset to defaults`, { path: file });
    notifyChanged();
    return cached.value;
  }

  async function resetAtomic(resetOptions?: { assertWritable?: () => void }): Promise<T> {
    const checkWritable = () => {
      options.assertWritable?.();
      resetOptions?.assertWritable?.();
    };
    const file = options.filePath();
    const scopeKey = options.scopeKey?.();
    checkWritable();
    fs.mkdirSync(pathDirname(file), { recursive: true });
    return withCrossProcessLock(
      `${file}.lock`,
      { label: `${options.label}-settings`, waitMs: 12_000, beforeAttempt: checkWritable },
      async (status) => {
        if (!status.held) {
          throw new Error(`${options.label} settings are busy in another process`);
        }
        if (options.filePath() !== file || options.scopeKey?.() !== scopeKey) {
          throw new Error(
            `${options.label} settings scope changed while waiting for the write lock`,
          );
        }
        checkWritable();
        invalidate();
        return reset();
      },
    );
  }

  return {
    read: () => readState().value,
    readStrict: () => readState(true).value,
    readState,
    inspect,
    commitAtomic,
    onChanged: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    writePatch,
    writePatchAtomic,
    updateAtomic,
    reset,
    resetAtomic,
    invalidateIfChanged,
    isUnreadable: () => {
      readState();
      return cached?.readStatus === 'unreadable';
    },
  };

  function invalidate(): void {
    cached = null;
    cachedFileIdentity = null;
    cachedResolvedPath = null;
    cachedScopeKey = undefined;
    lastIdentityCheckAt = null;
  }

  /**
   * 锁内校验缓存与磁盘身份：仅当路径/scope 未变、上次已成功读出有效文件且磁盘身份（含 ctime/mode）
   * 与当前可读性均未变时复用缓存，避免无外部修改时重复读盘并刷 loaded 日志；
   * 缺失、不可读、权限撤销或身份变化时仍强制失效重读。
   */
  function refreshLockedState(): void {
    invalidateIfPathChanged();
    if (!cached || cached.readStatus !== 'readable' || cachedFileIdentity === null || cachedFileIdentity === 'error') {
      invalidate();
      return;
    }
    const currentIdentity = statFileIdentity();
    lastIdentityCheckAt = Date.now();
    if (currentIdentity !== cachedFileIdentity) {
      invalidate();
      return;
    }
    try {
      fs.accessSync(options.filePath(), fs.constants.R_OK);
    } catch {
      invalidate();
    }
  }

  function invalidateIfPathChanged(): void {
    const currentPath = options.filePath();
    if (cachedResolvedPath === null || (cachedResolvedPath === currentPath && cachedScopeKey === options.scopeKey?.())) return;
    cached = null;
    cachedFileIdentity = null;
    cachedResolvedPath = currentPath;
    cachedScopeKey = options.scopeKey?.();
    lastIdentityCheckAt = null;
  }

  function readWritableState(repairMalformedFile = false): OverrideSettingsState<T> {
    const state = readState();
    if (cached?.readStatus === 'unreadable' &&
        !(repairMalformedFile && cached.malformed) &&
        (options.preserveUnreadableFile !== 'until-write' || preserveUnreadableFilesByDefault)) {
      throw new Error(`${options.label} settings file is unreadable; refusing to overwrite it`);
    }
    return state;
  }
}

/**
 * Narrow handle for new-computer setup (docs/product-rules/new-device-setup-migration.md):
 * read only the values the user changed here, and apply another computer's changed values
 * through this store's own normalize/merge rules and atomic write. Excluded keys (absolute
 * paths, device-bound values) are neither exported nor accepted.
 */
export interface PortableOverrideSettings {
  /** Values the user changed on this computer (normalized), minus excluded keys. */
  readCustomized(): Record<string, unknown>;
  /**
   * Writes another computer's changed values; the store still normalizes every key.
   * `select` runs inside this store's cross-process write lock and receives the values
   * customized here at that moment, so a key changed after the preview (in any process) is
   * never overwritten. Resolves whether anything was written.
   */
  applyPatch(select: (customizedHere: Record<string, unknown>) => Record<string, unknown>): Promise<boolean>;
}

/** Thrown inside the write lock to leave the file untouched when nothing remains to write. */
class NothingToWrite extends Error {}

const PORTABLE_SETTINGS_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,127}$/;

export function portableOverrideSettings<T>(
  file: OverrideSettingsFile<T> | (() => OverrideSettingsFile<T>),
  options: {
    omitKeys?: readonly string[];
    /**
     * Keys this store accepts that its defaults leave out (optional fields). Without them a
     * fresh computer would not recognize, and would drop, these values.
     */
    optionalKeys?: readonly string[];
    /** Drops values that only make sense on the source computer. */
    filter?: (values: Record<string, unknown>) => Record<string, unknown>;
  } = {},
): PortableOverrideSettings {
  const resolve = typeof file === 'function' ? file : () => file;
  const omitted = new Set(options.omitKeys ?? []);
  const keep = (values: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(values)) {
      if (!omitted.has(key) && PORTABLE_SETTINGS_KEY_RE.test(key) && value !== undefined) {
        out[key] = clone(value);
      }
    }
    return options.filter ? options.filter(out) : out;
  };
  const customizedOf = (state: OverrideSettingsState<T>): Record<string, unknown> => {
    const value = state.value as Record<string, unknown>;
    const changed: Record<string, unknown> = {};
    for (const key of state.customizedKeys) {
      if (Object.prototype.hasOwnProperty.call(value, key)) changed[key] = value[key];
    }
    return keep(changed);
  };
  return {
    readCustomized() {
      return customizedOf(resolve().readState());
    },
    async applyPatch(select) {
      try {
        // An explicit choice on the other computer stays explicit here, even when it equals
        // this version's default.
        await resolve().updateAtomic((state) => {
          // Keys this version does not know would normalize to nothing yet still mark the
          // store as customized; only accept keys this store can represent.
          const known = new Set([
            ...Object.keys(state.defaults as Record<string, unknown>),
            ...Object.keys(state.value as Record<string, unknown>),
            ...(options.optionalKeys ?? []),
          ]);
          const values = keep(
            Object.fromEntries(Object.entries(select(customizedOf(state))).filter(([key]) => known.has(key))),
          );
          if (Object.keys(values).length === 0) throw new NothingToWrite();
          return values as Partial<T>;
        }, { preserveDefaults: true });
        return true;
      } catch (error) {
        if (error instanceof NothingToWrite) return false;
        throw error;
      }
    },
  };
}

function fileIdentity(stat: fs.BigIntStats): string {
  // Windows file IDs are 64-bit; number-valued Stats can round distinct IDs to
  // one value, so keep the bigint form. Include ctimeNs and mode so metadata/
  // permission changes (e.g. revoking read permission) invalidate the cache.
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}`;
}

function pathDirname(filePath: string): string {
  const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return slash < 0 ? '.' : filePath.slice(0, slash);
}

function toPublicState<T>(state: CachedState<T>): OverrideSettingsState<T> {
  return {
    value: state.value,
    isCustomized: state.isCustomized,
    defaults: state.defaults,
    customizedKeys: state.customizedKeys,
  };
}

function clone<T>(value: T): T {
  if (Array.isArray(value) || (value && typeof value === 'object')) {
    return JSON.parse(JSON.stringify(value)) as T;
  }
  return value;
}

function isEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortObjectKeys(value));
}

function sortObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortObjectKeys);
  }
  if (isLoggableObject(value)) {
    // Null-prototype accumulator preserves own '__proto__' keys instead of mutating Object.prototype.
    const acc = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value).sort()) {
      acc[key] = sortObjectKeys(value[key]);
    }
    return acc;
  }
  return value;
}

function isLoggableObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
