import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const WRITER_ADMISSION_LEDGER_FILE = 'writer-admission.sqlite';

const guidance = {
  WRITER_RESTART_REQUIRED: '检测到未退场的旧版后台进程，请先完全退出旧版或重启电脑后重试。',
  WRITER_UPGRADE_REQUIRED: '请升级 Cindy 后重新启动。',
  HOST_PROFILE_ADOPTED: '此资料已切换到本机 Host，请关闭旧版桌面并使用客户端模式。',
  WRITER_STILL_RUNNING: '请关闭仍在使用此资料的 Cindy 进程，再重新启动。',
  HANDOVER_UNVERIFIED: '无法确认写者已退出或交接记录完整，请关闭旧版本并核对资料目录。',
};

export class AdmissionError extends Error {
  readonly code: keyof typeof guidance;

  constructor(code: keyof typeof guidance) {
    super(`${code}: ${guidance[code]}`);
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

function openLedger(profile: string) {
  try {
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    const root = realpathSync(profile);
    const file = join(root, WRITER_ADMISSION_LEDGER_FILE);
    try { closeSync(openSync(file, 'wx', 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const identity = lstatSync(file, { bigint: true });
    if (!identity.isFile() || identity.nlink !== 1n) throw new AdmissionError('HANDOVER_UNVERIFIED');
    const checkIdentity = () => {
      const now = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!now?.isFile() || now.nlink !== 1n || now.ino === 0n ||
          now.dev !== identity.dev || now.ino !== identity.ino || realpathSync(profile) !== root)
        throw new AdmissionError('HANDOVER_UNVERIFIED');
    };
    return { db: new DatabaseSync(file), root, checkIdentity };
  } catch (error) { return fail(error); }
}

function readLedger(db: DatabaseSync, profile: string) {
  const objects = db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all();
  if (!objects.length) return null;
  if (objects.length !== 1 || objects[0].name !== 'handover') throw new AdmissionError('HANDOVER_UNVERIFIED');
  const records = db.prepare('SELECT minimum, state, profile FROM handover').all();
  if (records.length !== 1) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const { minimum, state } = records[0];
  if (records[0].profile !== profile) throw new AdmissionError('HANDOVER_UNVERIFIED');
  if (typeof minimum !== 'number' || !Number.isSafeInteger(minimum) || minimum < 1 ||
      (state !== 'pending' && state !== 'host')) throw new AdmissionError('HANDOVER_UNVERIFIED');
  if (minimum > 1) throw new AdmissionError('WRITER_UPGRADE_REQUIRED');
  return state;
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

function lease(profile: string, db: DatabaseSync, assertWritable?: () => void): AdmissionLease {
  let current = true;
  return {
    profile,
    assertCurrent() {
      if (!current) throw new AdmissionError('HANDOVER_UNVERIFIED');
      assertWritable?.();
    },
    release() {
      if (current) { current = false; db.close(); }
    },
  };
}

export function enterLegacyWriter(profile: string): Pick<AdmissionLease, 'release'> {
  const { db, root } = openLedger(profile);
  try {
    db.exec('BEGIN');
    if (readLedger(db, root)) throw new AdmissionError('HOST_PROFILE_ADOPTED');
    assertUnfencedProfile(root, 'HOST_PROFILE_ADOPTED');
    return lease(root, db);
  } catch (error) {
    db.close();
    return fail(error);
  }
}

export async function acquireHostAdmission(profile: string, gate: HandoverGate, firstHandover = false): Promise<ProfileOccupancy> {
  const { db, root, checkIdentity } = openLedger(profile);
  try {
    db.exec('BEGIN');
    if (!firstHandover && !readLedger(db, root)) {
      assertUnfencedProfile(root, 'HANDOVER_UNVERIFIED');
      return { admission: null, release: lease(root, db).release };
    }
    db.exec('ROLLBACK');
    db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE');
    const state = readLedger(db, root);
    if (!firstHandover && state !== 'host') throw new AdmissionError('HANDOVER_UNVERIFIED');
    if (!state) assertUnfencedProfile(root, 'HANDOVER_UNVERIFIED');
    await gate.verifyRetirement(root);
    checkIdentity();
    if (!state) {
      db.exec('CREATE TABLE handover(minimum INTEGER NOT NULL, state TEXT NOT NULL, profile TEXT NOT NULL)');
      db.prepare("INSERT INTO handover VALUES(1, 'pending', ?)").run(root);
    }
    db.exec('COMMIT');
    if (state !== 'host') await gate.prepareProfile?.(root);
    await gate.fenceDatabases(root);
    await gate.verifyRetirement(root);
    checkIdentity();
    gate.sealRetirement?.();
    db.exec("UPDATE handover SET state='host' WHERE state='pending'");
    const admission = lease(root, db, () => { checkIdentity(); gate.assertWritable?.(); });
    return { admission, release: admission.release };
  } catch (error) {
    db.close();
    return fail(error);
  }
}
