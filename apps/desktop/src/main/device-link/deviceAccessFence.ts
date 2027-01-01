import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { withSecurityBoundaryLock } from './crossProcessLock.js';

const EPOCH_FILE = 'device-control-access-epoch';
const INITIAL_EPOCH = 'uninitialized';

export function deviceAccessProofPath(profileDir: string, nonce: string): string {
  if (!/^[a-f0-9]{32}$/.test(nonce)) throw new Error('invalid profile proof nonce');
  return path.join(profileDir, `.personalization-profile-proof-${nonce}`);
}

export function readDeviceAccessProof(profileDir: string, nonce: string): string {
  const value = readBoundedFileNoFollowSync(deviceAccessProofPath(profileDir, nonce), 64)?.toString('utf8');
  if (!value || !/^[a-f0-9]{64}$/.test(value)) throw new Error('profile proof is unavailable');
  return value;
}

export function readDeviceAccessEpoch(profileDir: string): string {
  const file = path.join(profileDir, EPOCH_FILE);
  try {
    const epoch = fs.readFileSync(file, 'utf8');
    if (!/^[a-f0-9]{64}$/.test(epoch)) throw new Error('invalid device access epoch');
    return epoch;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (fs.existsSync(`${file}.bak`)) throw new Error('device access epoch recovery is required');
    return INITIAL_EPOCH;
  }
}

export function isDeviceAccessFenceArtifactName(name: string): boolean {
  return name === `${EPOCH_FILE}.lock` || name.startsWith(`${EPOCH_FILE}.lock.`);
}

export async function withDeviceAccessFence<T>(profileDir: string, work: () => Promise<T>): Promise<T> {
  return withSecurityBoundaryLock(path.join(profileDir, `${EPOCH_FILE}.lock`), { label: 'device-access-fence' }, async status => {
    if (!status.held) throw new Error('device access fence unavailable');
    return work();
  });
}

export function advanceDeviceAccessEpoch(profileDir: string): void {
  atomicWriteFileSync(path.join(profileDir, EPOCH_FILE), randomBytes(32).toString('hex'), { durable: true });
}
