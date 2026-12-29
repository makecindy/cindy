import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import {
  findConcurrentLiveInstancePids,
  type ConcurrentInstanceScanDeps,
} from '../concurrentInstanceScan.js';
import { dataOwnerStorageKey } from '../dataOwnerPath.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { ownerDatabasePath } from '../localDb/modelDefaultsProfile.js';
import type { LedgerDb } from './ledger.js';
import { assertSameMediaDirectory } from './mediaDirectory.js';

interface EnrolledOutboxRoot {
  readonly profile: string;
  readonly assertEnrolledRoot: (blobRoot: string) => void;
}

const PROFILE_LOCK_RE = /^(?:handover-reboot\.sqlite|[A-Za-z0-9_.-]+\.(?:mutation-)?lock\.(?:db|sqlite))$/;
const DATABASE_ENTRY_RE = /\.(?:db|sqlite3?)(?:$|[.-])/i;
const VALID_OWNER_ID_RE = /^[a-zA-Z0-9_-]+$/;

let enrolledOutboxRoot: EnrolledOutboxRoot | null = null;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const nodeConcurrentScanDeps: ConcurrentInstanceScanDeps = {
  readdir: (dir) => fs.readdir(dir),
  readFile: (file) => fs.readFile(file, 'utf8'),
  readlink: (file) => fs.readlink(file),
  lstat: async (file) => {
    const stat = await fs.lstat(file, { bigint: true });
    return {
      isDirectory: () => stat.isDirectory(),
      isFile: () => stat.isFile(),
      isSymbolicLink: () => stat.isSymbolicLink(),
      mtimeMs: Number(stat.mtimeMs),
    };
  },
  selfPid: () => process.pid,
  isPidAlive,
  samePhysicalDirectory: async (left, right) => {
    try {
      return (await fs.realpath(left)) === (await fs.realpath(right));
    } catch {
      return false;
    }
  },
};

function regularIdentity(target: string, directory: boolean): string {
  const info = fsSync.lstatSync(target, { bigint: true });
  if (
    !info.ino
    || info.isSymbolicLink()
    || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n)
    || fsSync.realpathSync.native(target) !== target
  ) {
    throw new Error('Unexpected media ledger filesystem entry');
  }
  return [info.dev, info.ino, info.birthtimeNs].join('/');
}

function inspectSingleDesktopMediaLedger(profileDir: string, db?: LedgerDb): string {
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot || !snapshot.userId) {
    throw new Error('Active media ledger owner unavailable');
  }
  if (db !== undefined && snapshot.client.drizzle !== db) {
    throw new Error('Media ledger does not match active owner');
  }
  const owner = snapshot.userId;
  if (!VALID_OWNER_ID_RE.test(owner)) {
    throw new Error('Unsupported media ledger owner');
  }
  const realProfile = fsSync.realpathSync.native(profileDir);
  const expectedFile = ownerDatabasePath(realProfile, owner);
  const expectedName = path.basename(expectedFile);
  const entries = fsSync.readdirSync(realProfile);
  if (
    !entries.includes(expectedName)
    || entries.some((entry) => entry.toLowerCase() === 'profiles')
  ) {
    throw new Error('Profile does not have a single owner ledger');
  }
  const values = [
    String(snapshot.clientEpoch),
    owner,
    regularIdentity(realProfile, true),
    regularIdentity(expectedFile, false),
  ];
  for (const entry of entries) {
    if (entry === expectedName || entry === `${expectedName}.model-defaults-origin.v1.json`) {
      continue;
    }
    if (entry === `${expectedName}.migration-runtime.json` || entry === `${expectedName}.schema-writer.lock`) {
      regularIdentity(path.join(realProfile, entry), false);
      continue;
    }
    if (entry === `${expectedName}.schema-readers`) {
      const readersDir = path.join(realProfile, entry);
      values.push(regularIdentity(readersDir, true));
      for (const reader of fsSync.readdirSync(readersDir, { withFileTypes: true })) {
        if (!reader.isFile() || DATABASE_ENTRY_RE.test(reader.name)) {
          throw new Error('Unexpected schema reader metadata entry');
        }
      }
      continue;
    }
    const base = entry.replace(/-(wal|shm|journal)$/, '');
    if (base === expectedName || base === WRITER_ADMISSION_LEDGER_FILE || PROFILE_LOCK_RE.test(base)) {
      regularIdentity(path.join(realProfile, entry), false);
      continue;
    }
    if (DATABASE_ENTRY_RE.test(entry)) {
      throw new Error('Multiple or unrecognized databases in profile');
    }
  }
  const ownersDir = path.join(realProfile, 'owners');
  const ownersStat = fsSync.lstatSync(ownersDir, { bigint: true, throwIfNoEntry: false });
  if (ownersStat) {
    values.push(regularIdentity(ownersDir, true));
    const key = dataOwnerStorageKey(owner);
    const ownerDirs: string[] = [];
    for (const entry of fsSync.readdirSync(ownersDir, { withFileTypes: true })) {
      if (entry.isFile()) continue;
      if (!entry.isDirectory()) throw new Error('Unexpected owners entry');
      ownerDirs.push(entry.name);
    }
    if (ownerDirs.length > 1 || (ownerDirs.length === 1 && ownerDirs[0] !== key)) {
      throw new Error('Multiple owner directories in profile');
    }
    if (ownerDirs.length === 1) {
      values.push(regularIdentity(path.join(ownersDir, key), true));
    }
  }
  return values.join(':');
}

export function captureOutboxWriterFence(profileDir: string): string {
  let names: string[] = [];
  try {
    names = fsSync.readdirSync(path.join(profileDir, '.dev-instances')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let lock: string | null = null;
  try {
    lock = fsSync.readlinkSync(path.join(profileDir, 'SingletonLock'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && !(process.platform === 'win32' && code === 'EINVAL')) throw error;
  }
  return JSON.stringify([names, lock]);
}

export async function assertNoConcurrentOutboxWriters(profileDir: string): Promise<void> {
  const pids = await findConcurrentLiveInstancePids(nodeConcurrentScanDeps, profileDir);
  if (pids.length > 0) throw new Error('Concurrent Cindy instance active');
}

export function enrollOutboxBlobRoot(
  profileDir: string,
  assertValid?: () => void,
): () => void {
  const realProfile = fsSync.realpathSync.native(profileDir);
  const mediaDir = path.join(realProfile, 'cindy-media');
  const blobs = path.join(mediaDir, 'blobs');
  fsSync.mkdirSync(blobs, { recursive: true });
  const expectedMedia = fsSync.lstatSync(mediaDir, { bigint: true });
  if (!expectedMedia.isDirectory() || expectedMedia.isSymbolicLink() || expectedMedia.ino === 0n) {
    throw new Error('Invalid outbox media directory');
  }
  const expected = fsSync.lstatSync(blobs, { bigint: true });
  if (!expected.isDirectory() || expected.isSymbolicLink() || expected.ino === 0n) {
    throw new Error('Invalid outbox blob root');
  }
  const expectedReal = fsSync.realpathSync.native(blobs);
  const entry: EnrolledOutboxRoot = {
    profile: realProfile,
    assertEnrolledRoot(currentBlobRoot: string) {
      assertValid?.();
      const actual = fsSync.lstatSync(currentBlobRoot, { bigint: true });
      if (actual.ino === 0n) throw new Error('Invalid outbox blob root');
      assertSameMediaDirectory(expected, actual);
      if (fsSync.realpathSync.native(currentBlobRoot) !== expectedReal) {
        throw new Error('Outbox blob root path changed');
      }
    },
  };
  enrolledOutboxRoot = entry;
  return () => {
    if (enrolledOutboxRoot === entry) enrolledOutboxRoot = null;
  };
}

export function getEnrolledOutboxRootAssertion(db?: LedgerDb): ((blobRoot: string) => void) | undefined {
  const enrolled = enrolledOutboxRoot;
  if (!enrolled) return undefined;
  let singleLedgerStamp: string | undefined;
  return (blobRoot: string) => {
    enrolled.assertEnrolledRoot(blobRoot);
    const currentStamp = inspectSingleDesktopMediaLedger(enrolled.profile, db);
    if (singleLedgerStamp === undefined) singleLedgerStamp = currentStamp;
    else if (singleLedgerStamp !== currentStamp) {
      throw new Error('Desktop media ledger state changed');
    }
  };
}

export function enrollDesktopOutboxRootOnLockAcquired(input: {
  profileDir: string;
  hostClientMode: boolean;
  env: NodeJS.ProcessEnv;
  hasSingleInstanceLock: () => boolean;
  isHostProfileAdopted: (profileDir: string) => boolean;
  onWillQuit: (revoke: () => void) => void;
  onError?: (error: unknown) => void;
}): boolean {
  if (
    input.hostClientMode
    || input.env.XDT_OFFICIAL_SHARED_PROFILE === '1'
    || input.env.XDT_SCHEDULER_PASSIVE === '1'
  ) {
    return false;
  }
  try {
    const revoke = enrollOutboxBlobRoot(input.profileDir, () => {
      if (
        input.hostClientMode
        || !input.hasSingleInstanceLock()
        || input.isHostProfileAdopted(input.profileDir)
      ) {
        throw new Error('Desktop outbox profile ownership is no longer active');
      }
    });
    input.onWillQuit(revoke);
    return true;
  } catch (error) {
    input.onError?.(error);
    return false;
  }
}
