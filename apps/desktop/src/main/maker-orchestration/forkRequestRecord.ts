import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { ForkOutcome, ForkRequest } from '@cindy/maker-shared/fork-request';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface ForkRequestRecord {
  version: 1;
  fingerprint: string;
  childId: string;
  phase: 'preparing' | 'native-write' | 'failed' | 'unknown' | 'complete';
  snapshot?: string;
  nativeSessionId?: string;
  outcome?: ForkOutcome;
  reservation?: { version: 1; execution: string; state: 'reserved' | 'effect' };
}

export function forkDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function forkRequestIdentity(owner: string, caller: string, request: ForkRequest) {
  return {
    key: forkDigest([owner, caller, request.requestId]),
    fingerprint: forkDigest([request.sourceSessionId, request.messageClientId, request.target ?? null]),
  };
}

export async function readForkRequestRecord(file: string, fingerprint?: string): Promise<ForkRequestRecord | null> {
  let bytes: Buffer | null;
  try {
    bytes = await readBoundedFileNoFollow(file, 32_768, { nonBlocking: true, rejectHardLinks: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    bytes = null;
  }
  if (!bytes) {
    try { await fs.lstat(file); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    throwIpcError('PRECONDITION_FAILED', 'The fork receipt cannot be read safely');
  }
  const record = JSON.parse(bytes.toString('utf8')) as ForkRequestRecord;
  if (!record || record.version !== 1 || typeof record.fingerprint !== 'string'
    || (fingerprint !== undefined && record.fingerprint !== fingerprint)
    || typeof record.childId !== 'string' || !record.childId
    || !['preparing', 'native-write', 'failed', 'unknown', 'complete'].includes(record.phase)) {
    throwIpcError('INVALID_PARAMS', 'Fork request does not match its original source, message or target');
  }
  return record;
}
