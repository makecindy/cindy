import crypto from 'node:crypto';
import nativeFs, { type BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { resolveApprovedUserDataRoot } from '../../../desktop/src/main/utils/approvedUserDataRoot.js';
import { pinDirectory, publishPinnedSibling, replacePinnedSibling } from '../../../desktop/src/main/utils/pinnedDirectory.js';

export interface AsyncJsonSettings<T> {
  read(): Promise<T>;
  update<R>(change: (current: T) => { next: T; result: R }, assertCurrent?: () => void): Promise<R>;
  createIfMissing(value: T, assertCurrent: () => void): Promise<boolean>;
  idle(): Promise<void>;
  reset(assertCurrent?: () => void, validateCurrent?: (value: T) => void): Promise<void>;
}

const RETRYABLE_RENAME = new Set(['EPERM', 'EACCES', 'EBUSY']);
const CONTROLLED_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,31}$/;

interface ControlledFileRead {
  stat: BigIntStats;
  bytes: Buffer;
}

type UpdateBaseline =
  | { kind: 'missing' }
  | { kind: 'existing'; stat: BigIntStats; bytes: Buffer };

interface VerifiedBackup {
  path: string;
  identity: BigIntStats;
}

function sameFile(left: BigIntStats | undefined, right: BigIntStats) {
  return left?.dev === right.dev && right.ino !== 0n && left.ino === right.ino;
}

function matchesSnapshot(current: BigIntStats | undefined, expected: BigIntStats): boolean {
  return Boolean(
    current
    && !current.isSymbolicLink()
    && current.isFile()
    && current.nlink === 1n
    && sameFile(current, expected)
    && current.size === expected.size
    && current.mtimeNs === expected.mtimeNs
    && current.ctimeNs === expected.ctimeNs,
  );
}

function safeErrorCode(error: unknown): string {
  if (error instanceof SyntaxError) return 'INVALID_JSON';
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && CONTROLLED_ERROR_CODE_RE.test(code)) return code;
  return 'UNREADABLE';
}

function inspect(file: string) {
  return nativeFs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

function changed(): never {
  throw Object.assign(new Error('Settings directory or file changed'), { code: 'PRECONDITION_FAILED' });
}

function unsupportedVersion(label: string): never {
  throw Object.assign(
    new Error(`${label} contains an unsupported top-level version or schemaVersion`),
    { code: 'UNSUPPORTED_SETTINGS_VERSION' },
  );
}

function hasUnsupportedTopLevelVersion(parsed: unknown): boolean {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  return Object.hasOwn(parsed, 'version') || Object.hasOwn(parsed, 'schemaVersion');
}

function unlinkIfOwned(filePath: string, identity: BigIntStats, allowLinked = false): void {
  const current = inspect(filePath);
  if (!current || current.isSymbolicLink() || !sameFile(current, identity)) return;
  if (!allowLinked && current.nlink !== 1n) return;
  try {
    nativeFs.unlinkSync(filePath);
  } catch {
  }
}

async function readControlledFile(file: string, check: () => void): Promise<ControlledFileRead | null> {
  check();
  const before = inspect(file);
  if (!before) return null;
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1n) changed();
  const openFlags = nativeFs.constants.O_RDONLY
    | (nativeFs.constants.O_NOFOLLOW ?? 0)
    | (nativeFs.constants.O_NONBLOCK ?? 0);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ELOOP') changed();
    throw error;
  }
  try {
    const stat = await handle.stat({ bigint: true });
    const afterOpen = inspect(file);
    if (
      !stat.isFile()
      || stat.nlink !== 1n
      || !sameFile(before, stat)
      || !afterOpen
      || afterOpen.isSymbolicLink()
      || !afterOpen.isFile()
      || afterOpen.nlink !== 1n
      || !sameFile(afterOpen, stat)
    ) {
      changed();
    }
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size) || size < 0) changed();
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
      if (bytesRead === 0) changed();
      offset += bytesRead;
    }
    const trailing = Buffer.alloc(1);
    const extra = await handle.read(trailing, 0, 1, offset);
    if (extra.bytesRead !== 0) changed();
    const afterHandle = await handle.stat({ bigint: true });
    const afterPath = inspect(file);
    if (
      !afterHandle.isFile()
      || afterHandle.nlink !== 1n
      || !sameFile(stat, afterHandle)
      || afterHandle.size !== stat.size
      || afterHandle.mtimeNs !== stat.mtimeNs
      || afterHandle.ctimeNs !== stat.ctimeNs
      || !afterPath
      || afterPath.isSymbolicLink()
      || !afterPath.isFile()
      || afterPath.nlink !== 1n
      || !sameFile(afterPath, afterHandle)
    ) {
      changed();
    }
    check();
    return { stat: afterHandle, bytes };
  } finally {
    await handle.close();
  }
}

async function verifyBackupFile(
  backupPath: string,
  expectedIdentity: BigIntStats,
  originalStat: BigIntStats,
  expectedBytes: Buffer,
  check: () => void,
): Promise<BigIntStats> {
  const verified = await readControlledFile(backupPath, check);
  if (
    !verified
    || !sameFile(verified.stat, expectedIdentity)
    || sameFile(verified.stat, originalStat)
    || !verified.bytes.equals(expectedBytes)
  ) {
    changed();
  }
  check();
  return verified.stat;
}

async function createIndependentBackup(
  file: string,
  rawBytes: Buffer,
  originalStat: BigIntStats,
  check: () => void,
): Promise<VerifiedBackup> {
  const backupPath = `${file}.corrupt-${crypto.randomUUID()}.bak`;
  check();
  const openFlags = nativeFs.constants.O_WRONLY
    | nativeFs.constants.O_CREAT
    | nativeFs.constants.O_EXCL
    | (nativeFs.constants.O_NOFOLLOW ?? 0);
  const handle = await fs.open(backupPath, openFlags, 0o600);
  let backupIdentity: BigIntStats | undefined;
  let backupComplete = false;
  try {
    try {
      backupIdentity = nativeFs.fstatSync(handle.fd, { bigint: true });
      check();
      const inspected = inspect(backupPath);
      if (
        !backupIdentity.isFile()
        || backupIdentity.nlink !== 1n
        || !inspected
        || inspected.isSymbolicLink()
        || !sameFile(inspected, backupIdentity)
        || sameFile(originalStat, backupIdentity)
      ) {
        changed();
      }
      await fs.writeFile(handle, rawBytes);
      await handle.sync();
      backupIdentity = nativeFs.fstatSync(handle.fd, { bigint: true });
    } finally {
      await handle.close();
    }
    await verifyBackupFile(backupPath, backupIdentity, originalStat, rawBytes, check);
    backupComplete = true;
    return { path: backupPath, identity: backupIdentity };
  } finally {
    if (!backupComplete && backupIdentity) {
      unlinkIfOwned(backupPath, backupIdentity);
    }
  }
}

async function verifyOriginalBaseline(
  file: string,
  baseline: UpdateBaseline,
  check: () => void,
): Promise<BigIntStats | null> {
  check();
  if (baseline.kind === 'missing') {
    if (inspect(file)) changed();
    check();
    return null;
  }
  const current = await readControlledFile(file, check);
  if (
    !current
    || !sameFile(current.stat, baseline.stat)
    || !current.bytes.equals(baseline.bytes)
  ) {
    changed();
  }
  check();
  return current.stat;
}

function bindDirectory(file: string, assertCurrent?: () => void) {
  assertCurrent?.();
  const directory = path.dirname(file);
  const missing: string[] = [];
  let logical = directory;
  while (!inspect(logical)) {
    const parent = path.dirname(logical);
    if (parent === logical) changed();
    missing.unshift(path.basename(logical));
    logical = parent;
  }
  let pin = pinDirectory(logical, logical, { allowChildChanges: true });
  const check = () => {
    assertCurrent?.();
    const resolution = resolveApprovedUserDataRoot(logical);
    if (resolution.status === 'invalidated' || resolution.status === 'missing') changed();
    const current = resolution.status === 'approved' ? resolution.physicalStat : inspect(logical);
    if (!sameFile(current, pin.stat)) changed();
  };
  const descend = (segment: string) => {
    const next = path.join(logical, segment);
    const childPin = pinDirectory(logical, next, { allowChildChanges: true });
    pin.close();
    pin = childPin;
    logical = next;
    missing.shift();
  };
  return {
    check,
    close: () => pin.close(),
    async prepare() {
      check();
      if (!missing.length) await fs.mkdir(pin.path, { recursive: true });
      while (missing.length) {
        const segment = missing[0]!;
        check();
        const child = path.join(pin.path, segment);
        await fs.mkdir(child, { recursive: true });
        check();
        descend(segment);
      }
      check();
      return path.join(pin.path, path.basename(file));
    },
    existingFile() {
      check();
      while (missing.length) {
        const segment = missing[0]!;
        if (!inspect(path.join(pin.path, segment))) return undefined;
        descend(segment);
        check();
      }
      return path.join(pin.path, path.basename(file));
    },
  };
}

async function stageFile(
  file: string,
  contents: string,
  check: () => void,
  exclusive: boolean,
  beforeReplace?: () => Promise<void>,
  beforeReplaceSync?: () => void,
) {
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  check();
  const handle = await fs.open(temporary, 'wx', 0o600);
  let identity: BigIntStats | undefined;
  let published = false;
  try {
    try {
      identity = nativeFs.fstatSync(handle.fd, { bigint: true });
      check();
      const inspected = inspect(temporary);
      if (
        !inspected
        || inspected.isSymbolicLink()
        || !sameFile(inspected, identity)
        || identity.nlink !== 1n
      ) {
        changed();
      }
      await fs.writeFile(handle, contents, 'utf8');
      identity = nativeFs.fstatSync(handle.fd, { bigint: true });
    } finally { await handle.close(); }
    for (let attempt = 0; ; attempt++) {
      if (beforeReplace) await beforeReplace();
      check();
      beforeReplaceSync?.();
      const current = inspect(temporary);
      if (!matchesSnapshot(current, identity)) changed();
      try {
        if (exclusive) await publishPinnedSibling(temporary, file, identity.ino);
        else await replacePinnedSibling(temporary, file, identity.ino, false);
        published = true;
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (exclusive && code === 'EEXIST') return false;
        if (process.platform !== 'win32' || !RETRYABLE_RENAME.has(code) || attempt >= 4) throw error;
        await delay(25 * 2 ** attempt);
      }
    }
  } finally {
    if (identity) unlinkIfOwned(temporary, identity, exclusive && published);
  }
}

export function createAsyncJsonSettings<T>(options: {
  filePath(): string;
  defaults(): T;
  normalize(raw: unknown): T;
  log: { warn(message: string, meta?: unknown): void };
  label: string;
}): AsyncJsonSettings<T> {
  let tail: Promise<unknown> = Promise.resolve();
  const inOrder = <R>(task: () => Promise<R>): Promise<R> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };
  const load = async (file: string): Promise<T> => {
    let text: string;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return options.defaults();
      throw error;
    }
    try {
      return options.normalize(JSON.parse(text));
    } catch (error) {
      options.log.warn(`${options.label} is unreadable; using defaults`, {
        event: 'read_fallback',
        code: safeErrorCode(error),
      });
      return options.defaults();
    }
  };
  const write = async <R>(assertCurrent: (() => void) | undefined, action: (dir: ReturnType<typeof bindDirectory>) => Promise<R>) => {
    const dir = bindDirectory(options.filePath(), assertCurrent);
    try { return await inOrder(() => action(dir)); } finally { dir.close(); }
  };
  return {
    read: () => inOrder(() => load(options.filePath())),
    update: (change, assertCurrent) => write(assertCurrent, async dir => {
      const file = await dir.prepare();
      const read = await readControlledFile(file, dir.check);
      let baseline: UpdateBaseline;
      let current: T;
      let syntaxCorrupt = false;
      if (!read) {
        baseline = { kind: 'missing' };
        current = options.defaults();
      } else {
        baseline = { kind: 'existing', stat: read.stat, bytes: read.bytes };
        let parsed: unknown;
        try {
          parsed = JSON.parse(read.bytes.toString('utf8'));
        } catch (error) {
          if (error instanceof SyntaxError) {
            syntaxCorrupt = true;
          } else {
            throw error;
          }
        }
        if (syntaxCorrupt) {
          current = options.defaults();
        } else {
          if (hasUnsupportedTopLevelVersion(parsed)) unsupportedVersion(options.label);
          current = options.normalize(parsed);
        }
      }
      dir.check();
      const { next, result } = change(current);
      const serialized = `${JSON.stringify(next, null, 2)}\n`;
      dir.check();
      let backup: VerifiedBackup | undefined;
      if (syntaxCorrupt && baseline.kind === 'existing') {
        backup = await createIndependentBackup(file, baseline.bytes, baseline.stat, dir.check);
        options.log.warn(`${options.label} has invalid JSON; backed up before saving`, {
          event: 'corrupt_backup',
          code: 'INVALID_JSON',
        });
      }
      let latestMainStat: BigIntStats | null = baseline.kind === 'existing' ? baseline.stat : null;
      let latestBackupStat: BigIntStats | undefined = backup?.identity;
      const beforeReplace = async () => {
        latestMainStat = await verifyOriginalBaseline(file, baseline, dir.check);
        if (backup && baseline.kind === 'existing') {
          latestBackupStat = await verifyBackupFile(backup.path, backup.identity, baseline.stat, baseline.bytes, dir.check);
        }
        dir.check();
      };
      const beforeReplaceSync = () => {
        dir.check();
        const currentMain = inspect(file);
        if (baseline.kind === 'missing') {
          if (currentMain) changed();
        } else if (!latestMainStat || !matchesSnapshot(currentMain, latestMainStat)) {
          changed();
        }
        if (backup && baseline.kind === 'existing') {
          const currentBackup = inspect(backup.path);
          if (
            !latestBackupStat
            || !latestMainStat
            || !matchesSnapshot(currentBackup, latestBackupStat)
            || sameFile(currentBackup, latestMainStat)
          ) {
            changed();
          }
        }
      };
      const published = await stageFile(
        file,
        serialized,
        dir.check,
        baseline.kind === 'missing',
        beforeReplace,
        beforeReplaceSync,
      );
      if (!published) changed();
      return result;
    }),
    createIfMissing: (value, assertCurrent) => write(assertCurrent, async dir => {
      const existing = dir.existingFile();
      if (existing && inspect(existing)) return false;
      const file = await dir.prepare();
      return stageFile(file, `${JSON.stringify(value, null, 2)}\n`, dir.check, true);
    }),
    async idle() {
      for (let settled = tail; ; settled = tail) {
        await settled;
        if (settled === tail) return;
      }
    },
    reset: (assertCurrent, validateCurrent) => write(assertCurrent, async dir => {
      const file = dir.existingFile();
      if (validateCurrent) validateCurrent(file ? await load(file) : options.defaults());
      dir.check();
      if (file) await fs.rm(file, { force: true });
    }),
  };
}
