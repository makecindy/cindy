import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  findConcurrentLiveInstancePids,
  type ConcurrentInstanceScanDeps,
} from '../concurrentInstanceScan.js';
import { assertSameMediaDirectory } from './mediaDirectory.js';

interface EnrolledOutboxRoot {
  readonly assertEnrolledRoot: (blobRoot: string) => void;
}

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

export function getEnrolledOutboxRootAssertion(): ((blobRoot: string) => void) | undefined {
  return enrolledOutboxRoot?.assertEnrolledRoot;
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
