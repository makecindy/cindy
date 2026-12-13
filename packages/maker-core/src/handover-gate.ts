import { randomBytes } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const WRITER_ADMISSION_LEDGER_FILE = 'writer-admission.sqlite';
export const WRITER_ADMISSION_MARKER_FILE = 'writer-admission.adopted.json';

const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const READ_ONLY_NOFOLLOW = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
const MAX_MARKER_BYTES = 16 * 1024;
const ACTIVE_LEDGER_INODES_KEY = Symbol.for('cindy.activeLedgerInodes');

interface ActiveLedgerState {
  shared: number;
  exclusive: number;
  size: bigint;
}

function getActiveLedgerInodes(): Map<string, ActiveLedgerState> {
  const holder = globalThis as Record<PropertyKey, unknown>;
  let map = holder[ACTIVE_LEDGER_INODES_KEY] as Map<string, ActiveLedgerState> | undefined;
  if (!(map instanceof Map)) {
    map = new Map<string, ActiveLedgerState>();
    holder[ACTIVE_LEDGER_INODES_KEY] = map;
  }
  return map;
}

const guidance = {
  WRITER_RESTART_REQUIRED: '检测到未退场的旧版后台进程，请先完全退出旧版或重启电脑后重试。',
  WRITER_UPGRADE_REQUIRED: '请升级 Cindy 后重新启动。',
  HOST_PROFILE_ADOPTED: '此资料已切换到本机 Host，请关闭旧版桌面并使用客户端模式。',
  WRITER_STILL_RUNNING: '请关闭仍在使用此资料的 Cindy 进程，再重新启动。',
  HANDOVER_UNVERIFIED: '无法确认写者已退出或交接记录完整，请关闭旧版本并核对资料目录。',
};

const ADMISSION_ERROR_TAG = Symbol.for('cindy.AdmissionError');

export class AdmissionError extends Error {
  readonly code: keyof typeof guidance;
  readonly [ADMISSION_ERROR_TAG] = true;

  static [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof Error && (value as { [ADMISSION_ERROR_TAG]?: boolean })[ADMISSION_ERROR_TAG] === true;
  }

  constructor(code: keyof typeof guidance) {
    super(`${code}: ${guidance[code]}`);
    this.name = 'AdmissionError';
    this.code = code;
  }
}

export interface AdmissionLease {
  readonly profile: string;
  assertCurrent(): void;
  release(): void;
}

export interface ProfileOccupancy {
  readonly admission: AdmissionLease | null;
  release(): void;
}

export interface HandoverGate {
  assertWritable?(): void;
  verifyRetirement(profile: string): Promise<void>;
  fenceDatabases(profile: string): Promise<void>;
  prepareProfile?(profile: string): Promise<void>;
  sealRetirement?(): void;
}

function isRegularSingleLink(stat: BigIntStats | undefined): stat is BigIntStats {
  return Boolean(stat?.isFile() && stat.nlink === 1n && stat.ino !== 0n);
}

function isSameRegularLedger(stat: BigIntStats | undefined, expected: BigIntStats): stat is BigIntStats {
  return isRegularSingleLink(stat) && stat.dev === expected.dev && stat.ino === expected.ino;
}

function ledgerInodeKey(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}`;
}

function verifyLedgerHeader(file: string, expected: BigIntStats): void {
  if (!isRegularSingleLink(expected) || expected.size < 100n) {
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  const fd = openSync(file, READ_ONLY_NOFOLLOW);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!isSameRegularLedger(opened, expected) || opened.size < 100n) {
      throw new AdmissionError('HANDOVER_UNVERIFIED');
    }
    const header = Buffer.alloc(100);
    let offset = 0;
    while (offset < 100) {
      const bytes = readSync(fd, header, offset, 100 - offset, offset);
      if (bytes <= 0) throw new AdmissionError('HANDOVER_UNVERIFIED');
      offset += bytes;
    }
    if (!header.subarray(0, 16).equals(SQLITE_HEADER_MAGIC) || header[18] !== 1 || header[19] !== 1) {
      throw new AdmissionError('HANDOVER_UNVERIFIED');
    }
  } finally {
    closeSync(fd);
  }
}

function readAdoptionMarker(root: string): 'absent' | 'adopted' {
  const file = join(root, WRITER_ADMISSION_MARKER_FILE);
  let stat: BigIntStats;
  try {
    stat = lstatSync(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  if (!isRegularSingleLink(stat) || stat.size === 0n || stat.size > BigInt(MAX_MARKER_BYTES)) {
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  let fd: number;
  try {
    fd = openSync(file, READ_ONLY_NOFOLLOW);
  } catch {
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!isSameRegularLedger(opened, stat) || opened.size === 0n || opened.size > BigInt(MAX_MARKER_BYTES)) {
      throw new AdmissionError('HANDOVER_UNVERIFIED');
    }
    const size = Number(opened.size);
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const bytes = readSync(fd, buffer, offset, size - offset, offset);
      if (bytes <= 0) throw new AdmissionError('HANDOVER_UNVERIFIED');
      offset += bytes;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, size) !== 0) {
      throw new AdmissionError('HANDOVER_UNVERIFIED');
    }
    const parsed = JSON.parse(buffer.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AdmissionError('HANDOVER_UNVERIFIED');
    }
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1 || record.profile !== root) {
      throw new AdmissionError('HANDOVER_UNVERIFIED');
    }
    return 'adopted';
  } catch (error) {
    if (error instanceof AdmissionError) throw error;
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  } finally {
    closeSync(fd);
  }
}

function ensureAdoptionMarker(root: string): void {
  if (readAdoptionMarker(root) === 'adopted') return;
  const marker = join(root, WRITER_ADMISSION_MARKER_FILE);
  const temp = join(root, `.${WRITER_ADMISSION_MARKER_FILE}.${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  const payload = JSON.stringify({ version: 1, profile: root });
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = openSync(temp, 'wx', 0o600);
    writeFileSync(fd, payload, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, marker);
    renamed = true;
    try {
      const dirFd = openSync(root, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0));
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    } catch {}
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    if (!renamed) { try { unlinkSync(temp); } catch {} }
  }
}

function openLedger(profile: string, mode: 'shared' | 'exclusive') {
  let db: DatabaseSync | undefined;
  let retained = false;
  let currentMode: 'shared' | 'exclusive' = mode;
  let key: string | undefined;
  let closed = false;
  const activeLedgerInodes = getActiveLedgerInodes();
  const close = () => {
    if (closed) return;
    closed = true;
    try { db?.close(); } finally {
      if (retained && key) {
        retained = false;
        const entry = activeLedgerInodes.get(key);
        if (entry) {
          if (currentMode === 'exclusive') entry.exclusive = Math.max(0, entry.exclusive - 1);
          else entry.shared = Math.max(0, entry.shared - 1);
          if (entry.shared === 0 && entry.exclusive === 0) activeLedgerInodes.delete(key);
        }
      }
    }
  };
  try {
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    const root = realpathSync(profile);
    const file = join(root, WRITER_ADMISSION_LEDGER_FILE);
    let identity = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!identity) {
      try { closeSync(openSync(file, 'wx', 0o600)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      identity = lstatSync(file, { bigint: true });
    }
    if (!isRegularSingleLink(identity)) throw new AdmissionError('HANDOVER_UNVERIFIED');
    const checkIdentity = (): BigIntStats => {
      const now = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!isSameRegularLedger(now, identity) || realpathSync(profile) !== root) {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
      return now;
    };
    const inodeKey = ledgerInodeKey(identity);
    key = inodeKey;
    const beforeOpen = checkIdentity();
    const existing = activeLedgerInodes.get(inodeKey);
    if (existing && (existing.shared > 0 || existing.exclusive > 0)) {
      if (existing.exclusive > 0) throw new AdmissionError('WRITER_STILL_RUNNING');
      if (existing.shared > 0 && beforeOpen.size > 0n && existing.size === 0n) {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
      if (existing.shared > 0 && mode === 'exclusive') {
        throw new AdmissionError('WRITER_STILL_RUNNING');
      }
    } else if (beforeOpen.size > 0n) {
      verifyLedgerHeader(file, beforeOpen);
    }
    const entry = existing ?? { shared: 0, exclusive: 0, size: beforeOpen.size };
    if (!existing) activeLedgerInodes.set(inodeKey, entry);
    if (mode === 'exclusive') entry.exclusive += 1;
    else entry.shared += 1;
    retained = true;
    db = new DatabaseSync(file);
    checkIdentity();
    const upgradeToExclusive = () => {
      if (currentMode === 'exclusive') return;
      const current = activeLedgerInodes.get(inodeKey);
      if (!current || current.exclusive > 0 || current.shared > 1) {
        throw new AdmissionError('WRITER_STILL_RUNNING');
      }
      current.shared -= 1;
      current.exclusive += 1;
      currentMode = 'exclusive';
    };
    const updateSize = (size: bigint) => {
      const current = activeLedgerInodes.get(inodeKey);
      if (current) current.size = size;
    };
    return { db, root, checkIdentity, close, upgradeToExclusive, updateSize };
  } catch (error) {
    close();
    return fail(error);
  }
}

function readLedger(
  db: DatabaseSync,
  profile: string,
  preloaded?: Array<Record<string, unknown>>,
): 'pending' | 'host' {
  const objects = preloaded ?? db.prepare("SELECT type, name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all();
  if (objects.length !== 1 || objects[0].type !== 'table' || objects[0].name !== 'handover') {
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  const records = db.prepare('SELECT minimum, state, profile FROM handover').all();
  if (records.length !== 1) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const { minimum, state } = records[0];
  if (records[0].profile !== profile) throw new AdmissionError('HANDOVER_UNVERIFIED');
  if (typeof minimum !== 'number' || !Number.isSafeInteger(minimum) || minimum < 1 ||
      (state !== 'pending' && state !== 'host')) {
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  if (minimum > 1) throw new AdmissionError('WRITER_UPGRADE_REQUIRED');
  return state;
}

function readLockedLedger(
  db: DatabaseSync,
  root: string,
  checkIdentity: () => BigIntStats,
): 'pending' | 'host' | null {
  checkIdentity();
  const objects = db.prepare("SELECT type, name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all();
  const stat = checkIdentity();
  if (stat.size === 0n) {
    if (objects.length !== 0) throw new AdmissionError('HANDOVER_UNVERIFIED');
    return null;
  }
  const mode = db.prepare('PRAGMA journal_mode').get()?.journal_mode;
  if (mode !== 'delete') throw new AdmissionError('HANDOVER_UNVERIFIED');
  return readLedger(db, root, objects);
}

function assertUnfencedProfile(root: string, code: 'HOST_PROFILE_ADOPTED' | 'HANDOVER_UNVERIFIED'): void {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!/^cindy-.+\.db\.migration-runtime\.json$/.test(entry.name)) continue;
    if (!entry.isFile()) throw new AdmissionError('HANDOVER_UNVERIFIED');
    const { version } = JSON.parse(readFileSync(join(root, entry.name), 'utf8'));
    if (version === 2) throw new AdmissionError(code);
    if (version !== 1) throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
}

function fail(error: unknown): never {
  if (error instanceof AdmissionError) throw error;
  const code = (error as { errcode?: number } | null)?.errcode;
  throw new AdmissionError(code !== undefined && [5, 6].includes(code & 255)
    ? 'WRITER_STILL_RUNNING' : 'HANDOVER_UNVERIFIED');
}

function lease(profile: string, close: () => void, assertWritable?: () => void): AdmissionLease {
  let current = true;
  return {
    profile,
    assertCurrent() {
      if (!current) throw new AdmissionError('HANDOVER_UNVERIFIED');
      assertWritable?.();
    },
    release() {
      if (current) { current = false; close(); }
    },
  };
}

export function isHostProfileAdopted(profile: string): boolean {
  try {
    let root: string;
    try { root = realpathSync(profile); }
    catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
    const file = join(root, WRITER_ADMISSION_LEDGER_FILE);
    let stat: BigIntStats | undefined;
    try { stat = lstatSync(file, { bigint: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true;
    }
    if (stat) {
      if (!isRegularSingleLink(stat)) return true;
      const active = getActiveLedgerInodes().get(ledgerInodeKey(stat));
      if (active) {
        if (active.exclusive > 0) return true;
        if (active.shared > 0 && stat.size > 0n) return true;
      }
      if (stat.size > 0n) return true;
    }
    if (readAdoptionMarker(root) === 'adopted') return true;
    assertUnfencedProfile(root, 'HOST_PROFILE_ADOPTED');
    if (readAdoptionMarker(root) !== 'absent') return true;
    if (stat) {
      const now = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      return !isSameRegularLedger(now, stat) || now.size !== 0n || realpathSync(profile) !== root;
    }
    return realpathSync(profile) !== root;
  } catch { return true; }
}

export function withUnadoptedProfile(profile: string, operation: (pending: boolean) => void): void {
  const { db, root, checkIdentity, close } = openLedger(profile, 'exclusive');
  try {
    db.exec('BEGIN EXCLUSIVE');
    const state = readLockedLedger(db, root, checkIdentity);
    const marker = readAdoptionMarker(root);
    if (!state) {
      if (marker !== 'absent') throw new AdmissionError('HANDOVER_UNVERIFIED');
      assertUnfencedProfile(root, 'HANDOVER_UNVERIFIED');
    }
    if (state === 'host') throw new AdmissionError('HOST_PROFILE_ADOPTED');
    operation(state === 'pending');
    checkIdentity();
  } catch (error) { return fail(error); }
  finally { close(); }
}

export function enterLegacyWriter(profile: string): Pick<AdmissionLease, 'release'> {
  const { db, root, checkIdentity, close } = openLedger(profile, 'shared');
  try {
    db.exec('BEGIN');
    if (readLockedLedger(db, root, checkIdentity)) throw new AdmissionError('HOST_PROFILE_ADOPTED');
    if (readAdoptionMarker(root) === 'adopted') throw new AdmissionError('HOST_PROFILE_ADOPTED');
    assertUnfencedProfile(root, 'HOST_PROFILE_ADOPTED');
    return lease(root, close);
  } catch (error) {
    close();
    return fail(error);
  }
}

export async function acquireHostAdmission(profile: string, gate: HandoverGate, firstHandover = false): Promise<ProfileOccupancy> {
  const { db, root, checkIdentity, close, upgradeToExclusive, updateSize } = openLedger(profile, firstHandover ? 'exclusive' : 'shared');
  try {
    if (!firstHandover) {
      db.exec('BEGIN');
      if (!readLockedLedger(db, root, checkIdentity)) {
        if (readAdoptionMarker(root) !== 'absent') throw new AdmissionError('HANDOVER_UNVERIFIED');
        assertUnfencedProfile(root, 'HANDOVER_UNVERIFIED');
        return { admission: null, release: lease(root, close).release };
      }
      db.exec('ROLLBACK');
      upgradeToExclusive();
    }
    db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE');
    const state = readLockedLedger(db, root, checkIdentity);
    if (!firstHandover && state !== 'host') throw new AdmissionError('HANDOVER_UNVERIFIED');
    const marker = readAdoptionMarker(root);
    if (!state) {
      if (marker !== 'absent') throw new AdmissionError('HANDOVER_UNVERIFIED');
      assertUnfencedProfile(root, 'HANDOVER_UNVERIFIED');
    }
    await gate.verifyRetirement(root);
    checkIdentity();
    if (!state) {
      db.exec('CREATE TABLE handover(minimum INTEGER NOT NULL, state TEXT NOT NULL, profile TEXT NOT NULL)');
      db.prepare("INSERT INTO handover VALUES(1, 'pending', ?)").run(root);
    }
    db.exec('COMMIT');
    updateSize(checkIdentity().size);
    ensureAdoptionMarker(root);
    if (state !== 'host') await gate.prepareProfile?.(root);
    await gate.fenceDatabases(root);
    await gate.verifyRetirement(root);
    checkIdentity();
    gate.sealRetirement?.();
    const completed = db.prepare("UPDATE handover SET state = 'host' WHERE state IN ('pending', 'host') AND profile = ?").run(root);
    if (completed.changes !== 1) throw new AdmissionError('HANDOVER_UNVERIFIED');
    const admission = lease(root, close, () => { checkIdentity(); gate.assertWritable?.(); });
    return { admission, release: admission.release };
  } catch (error) {
    close();
    return fail(error);
  }
}
