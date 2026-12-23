import { randomBytes } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AdmissionError } from './handover-error.js';

export { AdmissionError };

export const WRITER_ADMISSION_LEDGER_FILE = 'writer-admission.sqlite';
export const WRITER_ADMISSION_MARKER_FILE = 'writer-admission.adopted.json';

export type AdmissionCheck = 'profile-directory' | 'ledger-identity' | 'ledger-header' |
  'ledger-occupancy' | 'ledger-sqlite-open' | 'ledger-sqlite-transaction' | 'ledger-sqlite-read' |
  'ledger-contents' | 'adoption-marker' | 'migration-manifest';

export type AdmissionDiagnostic = (check: AdmissionCheck, code?: AdmissionDiagnosticCode) => void;

const systemCodes = [
  'EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'EIO', 'EMFILE', 'ENFILE', 'ENOSPC', 'EROFS',
] as const;
const sqliteResults = [
  [1, 'SQLITE_ERROR'], [3, 'SQLITE_PERM'], [5, 'SQLITE_BUSY'], [6, 'SQLITE_LOCKED'],
  [8, 'SQLITE_READONLY'], [10, 'SQLITE_IOERR'], [11, 'SQLITE_CORRUPT'],
  [13, 'SQLITE_FULL'], [14, 'SQLITE_CANTOPEN'], [26, 'SQLITE_NOTADB'],
] as const;
const sqliteCodes = new Map<number, typeof sqliteResults[number][1]>(sqliteResults);

export type AdmissionDiagnosticCode = typeof systemCodes[number] | typeof sqliteResults[number][1];

export function admissionDiagnosticCode(error: unknown): AdmissionDiagnosticCode | undefined {
  if (!(error instanceof Error)) return;
  const { code, errcode } = error as NodeJS.ErrnoException & { errcode?: number };
  if (code === 'ERR_SQLITE_ERROR' && typeof errcode === 'number' && Number.isInteger(errcode)) return sqliteCodes.get(errcode & 255);
  return systemCodes.find(allowed => allowed === code);
}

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

function readAdoptionMarker(root: string, diagnostic?: AdmissionDiagnostic): 'absent' | 'adopted' {
  const file = join(root, WRITER_ADMISSION_MARKER_FILE);
  let stat: BigIntStats;
  try {
    stat = lstatSync(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    diagnostic?.('adoption-marker', admissionDiagnosticCode(error));
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  if (!isRegularSingleLink(stat) || stat.size === 0n || stat.size > BigInt(MAX_MARKER_BYTES)) {
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  let fd: number;
  try {
    fd = openSync(file, READ_ONLY_NOFOLLOW);
  } catch (error) {
    diagnostic?.('adoption-marker', admissionDiagnosticCode(error));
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
    diagnostic?.('adoption-marker', admissionDiagnosticCode(error));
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

function openLedger(profile: string, mode: 'shared' | 'exclusive', diagnostic?: AdmissionDiagnostic) {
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
  let check: AdmissionCheck = 'profile-directory';
  try {
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    const root = realpathSync(profile);
    const file = join(root, WRITER_ADMISSION_LEDGER_FILE);
    check = 'ledger-identity';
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
    check = 'ledger-occupancy';
    if (existing && (existing.shared > 0 || existing.exclusive > 0)) {
      if (existing.exclusive > 0) throw new AdmissionError('WRITER_STILL_RUNNING');
      if (existing.shared > 0 && beforeOpen.size > 0n && existing.size === 0n) {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
      if (existing.shared > 0 && mode === 'exclusive') {
        throw new AdmissionError('WRITER_STILL_RUNNING');
      }
    } else if (beforeOpen.size > 0n) {
      check = 'ledger-header';
      verifyLedgerHeader(file, beforeOpen);
    }
    const entry = existing ?? { shared: 0, exclusive: 0, size: beforeOpen.size };
    if (!existing) activeLedgerInodes.set(inodeKey, entry);
    if (mode === 'exclusive') entry.exclusive += 1;
    else entry.shared += 1;
    retained = true;
    check = 'ledger-sqlite-open';
    db = new DatabaseSync(file);
    check = 'ledger-identity';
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
    diagnostic?.(check, admissionDiagnosticCode(error));
    close();
    return fail(error);
  }
}

function readLedger(
  db: DatabaseSync,
  profile: string,
  preloaded?: Array<Record<string, unknown>>,
  checking?: (check: AdmissionCheck) => void,
): 'pending' | 'host' {
  const objects = preloaded ?? db.prepare("SELECT type, name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all();
  if (objects.length !== 1 || objects[0].type !== 'table' || objects[0].name !== 'handover') {
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  checking?.('ledger-sqlite-read');
  const records = db.prepare('SELECT minimum, state, profile FROM handover').all();
  checking?.('ledger-contents');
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
  checking?: (check: AdmissionCheck) => void,
): 'pending' | 'host' | null {
  checking?.('ledger-identity');
  checkIdentity();
  checking?.('ledger-sqlite-read');
  const objects = db.prepare("SELECT type, name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all();
  checking?.('ledger-identity');
  const stat = checkIdentity();
  checking?.('ledger-contents');
  if (stat.size === 0n) {
    if (objects.length !== 0) throw new AdmissionError('HANDOVER_UNVERIFIED');
    return null;
  }
  checking?.('ledger-sqlite-read');
  const mode = db.prepare('PRAGMA journal_mode').get()?.journal_mode;
  checking?.('ledger-contents');
  if (mode !== 'delete') throw new AdmissionError('HANDOVER_UNVERIFIED');
  return readLedger(db, root, objects, checking);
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

export function isHostProfileAdopted(profile: string, diagnostic?: AdmissionDiagnostic): boolean {
  let check: AdmissionCheck = 'profile-directory';
  const unverified = (error?: unknown) => {
    diagnostic?.(check, admissionDiagnosticCode(error));
    return true;
  };
  try {
    let root: string;
    try { root = realpathSync(profile); }
    catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT' && unverified(error); }
    const file = join(root, WRITER_ADMISSION_LEDGER_FILE);
    check = 'ledger-identity';
    let stat: BigIntStats | undefined;
    try { stat = lstatSync(file, { bigint: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return unverified(error);
    }
    if (stat) {
      if (!isRegularSingleLink(stat)) return unverified();
      const active = getActiveLedgerInodes().get(ledgerInodeKey(stat));
      if (active) {
        if (active.exclusive > 0) return true;
        if (active.shared > 0 && stat.size > 0n) return true;
      }
      if (stat.size > 0n) return true;
    }
    check = 'adoption-marker';
    if (readAdoptionMarker(root, diagnostic) === 'adopted') return true;
    check = 'migration-manifest';
    assertUnfencedProfile(root, 'HOST_PROFILE_ADOPTED');
    check = 'adoption-marker';
    if (readAdoptionMarker(root, diagnostic) !== 'absent') return true;
    check = 'ledger-identity';
    if (stat) {
      const now = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!isSameRegularLedger(now, stat) || now.size !== 0n) return unverified();
    }
    check = 'profile-directory';
    return realpathSync(profile) !== root && unverified();
  } catch (error) {
    if (error instanceof AdmissionError && error.code === 'HOST_PROFILE_ADOPTED') return true;
    return unverified(error);
  }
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

export function enterLegacyWriter(profile: string, diagnostic?: AdmissionDiagnostic): Pick<AdmissionLease, 'release'> {
  return admitLegacyProfile(profile, 'shared', diagnostic);
}

export function enterLegacyRecoveryWriter(profile: string, diagnostic?: AdmissionDiagnostic): AdmissionLease {
  return admitLegacyProfile(profile, 'exclusive', diagnostic);
}

function admitLegacyProfile(profile: string, mode: 'shared' | 'exclusive', diagnostic?: AdmissionDiagnostic): AdmissionLease {
  const { db, root, checkIdentity, close } = openLedger(profile, mode, diagnostic);
  let check: AdmissionCheck = 'ledger-sqlite-transaction';
  try {
    db.exec(mode === 'exclusive' ? 'BEGIN EXCLUSIVE' : 'BEGIN');
    if (readLockedLedger(db, root, checkIdentity, current => { check = current; })) {
      check = 'ledger-contents';
      throw new AdmissionError('HOST_PROFILE_ADOPTED');
    }
    check = 'adoption-marker';
    if (readAdoptionMarker(root, diagnostic) === 'adopted') throw new AdmissionError('HOST_PROFILE_ADOPTED');
    check = 'migration-manifest';
    assertUnfencedProfile(root, 'HOST_PROFILE_ADOPTED');
    return lease(root, close, () => {
      if (checkIdentity().size !== 0n || readAdoptionMarker(root) !== 'absent') {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
    });
  } catch (error) {
    diagnostic?.(check, admissionDiagnosticCode(error));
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
