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
  reservation?: { version: 1 | 2; execution: string; state: 'reserved' | 'effect' };
}

export function forkDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function forkRequestIdentity(owner: string, caller: string, request: ForkRequest) {
  return {
    key: forkDigest([owner, caller, request.requestId]),
    fingerprint: forkDigest([request.sourceSessionId, request.messageClientId, request.target ?? null, ...(request.forkTeamContext ? [true] : []), ...(request.allowPluginHandoff ? ['plugin-handoff'] : [])]),
  };
}

export async function readForkRequestRecord(file: string, fingerprint?: string): Promise<ForkRequestRecord | null> {
  const read = () => readBoundedFileNoFollow(file, 32_768, { nonBlocking: true, rejectHardLinks: true });
  let bytes: Buffer | null;
  try {
    bytes = await read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    try {
      const entry = await fs.lstat(file);
      if (!entry.isFile()) throwIpcError('PRECONDITION_FAILED', 'The fork receipt cannot be read safely');
    } catch (lookupError) {
      if ((lookupError as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw lookupError;
    }
    bytes = await read();
  }
  if (!bytes) throwIpcError('PRECONDITION_FAILED', 'The fork receipt cannot be read safely');
  const record = JSON.parse(bytes.toString('utf8')) as ForkRequestRecord;
  if (!record || record.version !== 1 || typeof record.fingerprint !== 'string'
    || (fingerprint !== undefined && record.fingerprint !== fingerprint)
    || typeof record.childId !== 'string' || !record.childId
    || !['preparing', 'native-write', 'failed', 'unknown', 'complete'].includes(record.phase)) {
    throwIpcError('INVALID_PARAMS', 'Fork request does not match its original source, message or target');
  }
  return record;
}
