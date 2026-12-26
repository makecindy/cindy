import fs from 'node:fs';
import { renameSyncWithRetry } from '../utils/atomicWriteFile.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { createHmac, randomBytes } from 'node:crypto';

const revisionKey = randomBytes(32);

export type OverrideSettingsSnapshot<T> =
  | (OverrideSettingsState<T> & { status: 'ready'; revision: string })
  | { status: 'unreadable'; revision: null };

export interface OverrideSettingsMutation<T> {
  set?: Partial<T>;
  clear?: Array<keyof T>;
}
type OverrideSettingsPatchOptions = { preserveDefaults?: boolean; repairMalformedFile?: boolean };
type PrepareWrite = () => (() => void) | undefined;
type UpdateReservation = ReturnType<PrepareWrite> | false;
type LockedSettingsMutation<T> = OverrideSettingsMutation<T> & { prepareWrite?: PrepareWrite };
type OverrideSettingsMutationFactory<T> = (current: OverrideSettingsState<T>, overrides: Readonly<Partial<T> & Record<string, unknown>>) => LockedSettingsMutation<T>;

export interface OverrideSettingsCommitOptions {
  expectedRevision?: string;
  compactIfOversized?: boolean;
  maxGrowthBytes?: number;
  assertCurrent?: () => void;
  assertWritable?: () => void;
  beforePublish?: () => Promise<void>;
  coordinatePublish?: (publish: () => string) => Promise<void>;
}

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

export type LockedPublication = (publish: () => void) => Promise<void>;

type AtomicUpdateOptions<T> = {
  preserveDefaults?: boolean;
  assertWritable?: () => void;
  prepareLockedWrite?: () => void;
  prepareWrite?: (current: OverrideSettingsState<T>, patch: Partial<T>) => UpdateReservation;
  publishLocked?: LockedPublication;
};

function writeWithReservation(undo: ReturnType<PrepareWrite>, write: () => void): void {
  try {
    write();
  } catch (error) {
    undo?.();
    throw error;
  }
}

export interface OverrideSettingsFile<T> {
  read(): T;
  readStrict(): T;
  readState(): OverrideSettingsState<T>;
  readCachedOverrides(): Readonly<Record<string, unknown>> | null;
  inspect(): OverrideSettingsSnapshot<T>;
  commitAtomic(
    mutation: OverrideSettingsMutation<T> | OverrideSettingsMutationFactory<T>,
    options?: OverrideSettingsCommitOptions,
  ): Promise<OverrideSettingsSnapshot<T> & { status: 'ready' }>;
  onChanged(listener: () => void): () => void;
  writePatch(patch: Partial<T>, options?: OverrideSettingsPatchOptions, beforePublish?: () => void): void;
  writePatchAtomic(patch: Partial<T>, options?: { preserveDefaults?: boolean; assertWritable?: () => void }): Promise<void>;
  updateAtomic(
    updater: (current: OverrideSettingsState<T>) => Partial<T> | null,
    options?: AtomicUpdateOptions<T>,
  ): Promise<T>;
  reset(): T;
  resetAtomic(options?: { assertWritable?: () => void }): Promise<T>;
  invalidateIfChanged(maxAgeMs?: number): void;
  isUnreadable(options?: { ignoreMalformed?: boolean }): boolean;
}

interface CachedState<T> extends OverrideSettingsState<T> {
  overrides: Record<string, unknown>;
  readStatus: 'missing' | 'readable' | 'unreadable';
  malformed?: boolean;
}

let preserveUnreadableFilesByDefault = false;

export function setPreserveUnreadableSettingsFilesByDefault(preserve: boolean): void {
  preserveUnreadableFilesByDefault = preserve;
}

export function isPreservingUnreadableSettingsFilesByDefault(): boolean {
  return preserveUnreadableFilesByDefault;
}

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
  scopeKey?: () => string;
  maxBytes?: number;
  preserveUnreadableFile?: boolean | 'until-write';
  logLoadedValue?: boolean;
  logReadErrorDetails?: boolean;
  validateOverrides?: (overrides: Record<string, unknown>) => void;
  assertWritable?: () => void;
}): OverrideSettingsFile<T> {
  const listeners = new Set<() => void>();
  let cached: CachedState<T> | null = null;
  let cachedResolvedPath: string | null = null;
  let cachedScopeKey: string | undefined;
  let lastIdentityCheckAt: number | null = null;
  let cachedFileIdentity: string | null = null;
  let lastReadFailureLogKey: string | null = null;

  function readFailureLogKey(file: string, err: unknown, malformed: boolean): string {
    if (malformed) return `${file}\0malformed:${err instanceof SyntaxError ? 'syntax' : 'root'}`;
    const code = (err as NodeJS.ErrnoException)?.code;
    if (typeof code === 'string' && code.length > 0) return `${file}\0code:${code}`;
    return `${file}\0error:${err instanceof Error ? `${err.name}:${err.message}` : String(err)}`;
  }

  const defaults = (): T =>
    clone(typeof options.defaults === 'function' ? (options.defaults as () => T)() : options.defaults);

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
      if (strict || preserveUnreadableFile) {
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
        lastReadFailureLogKey = null;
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
      lastReadFailureLogKey = null;
    } catch (err) {
      if (strict) throw new Error(`${options.label} settings file is unavailable`);
      if (preserveUnreadableFile) readStatus = 'unreadable';
      const failureKey = readFailureLogKey(file, err, malformed);
      if (!preserveUnreadableFile || lastReadFailureLogKey !== failureKey) {
        if (preserveUnreadableFile) lastReadFailureLogKey = failureKey;
        options.log.warn(`${options.label} settings read failed; falling back to defaults`, {
          ...(options.logReadErrorDetails === false
            ? {}
            : { error: err instanceof Error ? err.message : String(err) }),
          path: file,
        });
      }
      if (!preserveUnreadableFile) {
        try {
          fs.unlinkSync(file);
        } catch {
        }
      }
    }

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
      lastReadFailureLogKey = null;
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
        const before = inspect(maxBytes);
        if (before.status !== 'ready') throw new OverrideSettingsError('UNREADABLE');
        if (commitOptions.expectedRevision !== undefined && before.revision !== commitOptions.expectedRevision) {
          throw new OverrideSettingsError('CONFLICT');
        }
        const coordinate = commitOptions.coordinatePublish;
        const check = () => {
          checkWritable();
          commitOptions.assertCurrent?.();
          if (options.filePath() !== file || options.scopeKey?.() !== scope) throw new OverrideSettingsError('SCOPE_CHANGED');
        };
        const publish = async (coordinateWrite: NonNullable<typeof coordinate>, revision: string, write?: () => void) => {
          let open = true;
          let completed = false;
          try {
            await coordinateWrite(() => {
              if (!open) throw new OverrideSettingsError('CONFLICT');
              open = false;
              check();
              write?.();
              completed = true;
              return revision;
            });
            if (!completed) throw new OverrideSettingsError('CONFLICT');
          } finally {
            open = false;
          }
        };
        const change: LockedSettingsMutation<T> = typeof mutation === 'function' ? mutation(before, clone(cached!.overrides) as Partial<T> & Record<string, unknown>) : mutation;
        if (!Object.keys(change.set ?? {}).length && !change.clear?.length) {
          if (coordinate) await publish(coordinate, before.revision);
          else {
            checkWritable();
            commitOptions.assertCurrent?.();
          }
          return before;
        }
        const overrides = { ...cached!.overrides };
        for (const key of change.clear ?? []) delete overrides[String(key)];
        Object.assign(overrides, change.set ?? {});
        options.validateOverrides?.(overrides);
        const prepared = prepareState(overrides, before.defaults);
        const receipt = { ...clone(toPublicState(prepared)), status: 'ready' as const,
          revision: createHmac('sha256', revisionKey).update(stableStringify({ file, scope, defaults: before.defaults, overrides })).digest('base64url') };
        const serialized = coordinate ? serializeOverrides(overrides, maxBytes, commitOptions.compactIfOversized) : undefined;
        if (commitOptions.beforePublish) await commitOptions.beforePublish();
        const write = (guard: () => void) => writeWithReservation(change.prepareWrite?.(), () => {
          writeOverrides(overrides, prepared, maxBytes, commitOptions.compactIfOversized, guard, serialized);
        });
        if (coordinate) {
          await publish(coordinate, receipt.revision, () => write(check));
        } else {
          checkWritable();
          commitOptions.assertCurrent?.();
          write(checkWritable);
        }
        return receipt;
      },
    );
  }

  function notifyChanged(): void {
    for (const listener of listeners) {
      try { listener(); } catch { }
    }
  }

  function invalidateIfChanged(maxAgeMs = 0): void {
    invalidateIfPathChanged();
    if (!cached) return;
    const at = Date.now();
    const age = lastIdentityCheckAt === null ? Infinity : at - lastIdentityCheckAt;
    if (Number.isFinite(maxAgeMs) && age >= 0 && age < maxAgeMs) return;
    lastIdentityCheckAt = at;
    if ((cached.readStatus === 'unreadable' && !cached.malformed) || statFileIdentity() !== cachedFileIdentity) {
      cached = null;
      cachedFileIdentity = null;
    }
  }

  function writePatch(
    patch: Partial<T>,
    writeOptions?: OverrideSettingsPatchOptions,
    beforePublish?: () => void,
    prepareWrite?: () => UpdateReservation,
  ): void {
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
      for (const key in currentDefaults) {
        if (Object.hasOwn(nextOverrides, key)) nextOverrides[key] = next[key];
      }
    }
    if (
      cached?.readStatus !== 'unreadable' &&
      !(Object.keys(nextOverrides).length === 0 && cached?.readStatus === 'readable') &&
      isEqual(nextOverrides, currentOverrides)
    ) {
      options.assertWritable?.();
      beforePublish?.();
      return;
    }
    const reservation = prepareWrite && Object.keys(patch).length > 0 ? prepareWrite() : undefined;
    if (reservation === false) {
      options.assertWritable?.();
      beforePublish?.();
      return;
    }
    writeWithReservation(reservation, () => writeOverrides(nextOverrides, undefined, undefined, false, beforePublish));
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
        writePatch(patch, writeOptions, checkWritable);
      },
    );
  }

  async function updateAtomic(
    updater: (current: OverrideSettingsState<T>) => Partial<T> | null,
    writeOptions?: AtomicUpdateOptions<T>,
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
        const commit = () => {
          if (options.filePath() !== file || options.scopeKey?.() !== scopeKey) {
            throw new Error(`${options.label} settings scope changed while waiting for the write lock`);
          }
          checkWritable();
          writeOptions?.prepareLockedWrite?.();
          refreshLockedState();
          const current = readWritableState();
          const patch = updater(current);
          if (patch === null) return current.value;
          checkWritable();
          const prepare = writeOptions?.prepareWrite;
          writePatch(patch, writeOptions, checkWritable, prepare && (() => prepare(current, patch)));
          return readState().value;
        };
        if (!writeOptions?.publishLocked) return commit();
        let available = true;
        let result: { value: T } | undefined;
        try {
          await writeOptions.publishLocked(() => {
            if (!available) throw new Error('Expired settings publication');
            available = false;
            result = { value: commit() };
          });
        } finally {
          available = false;
        }
        if (!result) throw new Error('Missing settings publication');
        return result.value;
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

  function serializeOverrides(overrides: Record<string, unknown>, maxBytes?: number, compactIfOversized = false) {
    let serialized = JSON.stringify(overrides, null, 2);
    if (maxBytes !== undefined && Buffer.byteLength(serialized, 'utf-8') > maxBytes) {
      if (compactIfOversized) serialized = JSON.stringify(overrides);
      if (!compactIfOversized || Buffer.byteLength(serialized, 'utf-8') > maxBytes) {
        throw new Error(`file exceeds ${maxBytes} byte limit`);
      }
    }
    return serialized;
  }

  function writeOverrides(
    overrides: Record<string, unknown>,
    prepared = prepareState(overrides),
    maxBytes = options.maxBytes,
    compactIfOversized = false,
    beforePublish?: () => void,
    validated?: string,
  ): void {
    if (Object.keys(overrides).length === 0) {
      reset(beforePublish);
      return;
    }
    const file = options.filePath();
    const checkPublish = () => {
      options.assertWritable?.();
      beforePublish?.();
      if (options.filePath() !== file) {
        throw new Error(`${options.label} settings target path changed before publish`);
      }
    };
    const tmp = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    const serialized = validated ?? serializeOverrides(overrides, maxBytes, compactIfOversized);
    fs.mkdirSync(pathDirname(file), { recursive: true });
    checkPublish();
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
      | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    let replaced = false;
    let identity: fs.BigIntStats | undefined;
    try {
      try {
        identity = fs.fstatSync(fd, { bigint: true });
        checkPublish();
        fs.writeFileSync(fd, serialized, 'utf-8');
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      renameSyncWithRetry(tmp, file, true, checkPublish);
      replaced = true;
    } finally {
      if (!replaced && identity) {
        try {
          const entry = fs.lstatSync(tmp, { bigint: true, throwIfNoEntry: false });
          if (entry && entry.dev === identity.dev && entry.ino === identity.ino && entry.ino !== 0n) fs.rmSync(tmp, { force: true });
        } catch { }
      }
    }
    cachedFileIdentity = statFileIdentity();
    cachedResolvedPath = file;
    cachedScopeKey = options.scopeKey?.();
    lastIdentityCheckAt = Date.now();
    lastReadFailureLogKey = null;
    cached = prepared;
    notifyChanged();
  }

  function reset(beforePublish?: () => void): T {
    const file = options.filePath();
    const checkPublish = () => {
      options.assertWritable?.();
      beforePublish?.();
      if (options.filePath() !== file) {
        throw new Error(`${options.label} settings target path changed before publish`);
      }
    };
    checkPublish();
    cachedResolvedPath = file;
    cachedScopeKey = options.scopeKey?.();
    lastIdentityCheckAt = Date.now();
    try {
      if (fs.existsSync(file)) {
        checkPublish();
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
    lastReadFailureLogKey = null;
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
        return reset(checkWritable);
      },
    );
  }

  return {
    read: () => readState().value,
    readStrict: () => readState(true).value,
    readState,
    readCachedOverrides: () => {
      if (cached?.readStatus !== 'readable' || cachedResolvedPath !== options.filePath() ||
          cachedScopeKey !== options.scopeKey?.()) return null;
      return clone(cached.overrides);
    },
    inspect,
    commitAtomic,
    onChanged: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    writePatch,
    writePatchAtomic,
    updateAtomic,
    reset,
    resetAtomic,
    invalidateIfChanged,
    isUnreadable: (unreadableOptions) => {
      readState();
      return cached?.readStatus === 'unreadable' && !(unreadableOptions?.ignoreMalformed && cached.malformed);
    },
  };

  function invalidate(): void {
    cached = null;
    cachedFileIdentity = null;
    cachedResolvedPath = null;
    cachedScopeKey = undefined;
    lastIdentityCheckAt = null;
    lastReadFailureLogKey = null;
  }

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
    lastReadFailureLogKey = null;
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

export interface PortableOverrideSettings {
  readCustomized(): Record<string, unknown>;
  applyPatch(
    select: (customizedHere: Record<string, unknown>) => Record<string, unknown>,
    assertWritable?: () => void,
    publishLocked?: LockedPublication,
    reportWritten?: (names: readonly string[]) => void,
  ): Promise<boolean>;
}

class NothingToWrite extends Error {}

const PORTABLE_SETTINGS_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,127}$/;

export type PortableSettingsFile<T> = Pick<OverrideSettingsFile<T>, 'readState' | 'invalidateIfChanged' | 'updateAtomic'>;

export function portableOverrideSettings<T>(
  file: PortableSettingsFile<T> | (() => PortableSettingsFile<T>),
  options: {
    omitKeys?: readonly string[];
    optionalKeys?: readonly string[];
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
      const current = resolve();
      current.invalidateIfChanged();
      return customizedOf(current.readState());
    },
    async applyPatch(select, assertWritable, publishLocked) {
      try {
        await resolve().updateAtomic((state) => {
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
        }, { preserveDefaults: true, assertWritable, publishLocked });
        return true;
      } catch (error) {
        if (error instanceof NothingToWrite) return false;
        throw error;
      }
    },
  };
}

function fileIdentity(stat: fs.BigIntStats): string {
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
