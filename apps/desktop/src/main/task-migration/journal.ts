import type { ProjectPlacement } from './existingProjectCore.js';
import fs from 'node:fs';
import path from 'node:path';
import {
  ownerScopedUserDataPath,
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
} from '../appSessionState';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile';
import type { MigrationHandoff } from './handoff';
import type { LeftBehind } from './leftBehindCore';
import type { MovedModelNote } from './moveRouteCore';
import type { RestoredBindings, TaskMoveBindingsBundle } from './moveBindingsBundle';

export interface IncomingMigration {
  kind: 'incoming';
  receiverDeviceId?: string;
  id: string;
  sessionId: string;
  sourceDeviceId: string;
  sourceSessionId: string;
  stage: 'receiving' | 'active' | 'cancelled';
  receiveFailed?: true;
  commitPending?: boolean;
  copyProof?: {
    digest: string;
    messageId: string;
    directory: string;
    provider: string;
    dividerId?: string;
    autoContinue?: true;
    prompt?: string;
    accepting?: string;
    images?: import('./taskImageCore.js').TaskImageProof;
    repository?: import('./copyReceiptCore.js').RepositoryProof;
  };
  commitWriter?: { pid: number; nonce: string };
  workingDir: string;
  workers?: Array<{
    sessionId: string;
    sourceSessionId: string;
    workingDir: string;
    sourceWorkingDir?: string;
    note?: MovedModelNote;
  }>;
  retainedWorkingDirs?: string[];
  selectedProject?: ProjectPlacement;
  newProject?: true;
  move?: IncomingMove;
}
export interface IncomingMove extends MovedModelNote {
  autoContinue: boolean;
  sourceDeviceName?: string;
  sourceWorkingDir?: string;
  divided?: true;
  continued?: true;
  changesOnly?: { branch: string | null; push?: { remote: string; branch: string } };
  bindings?: TaskMoveBindingsBundle;
  restored?: RestoredBindings;
  left?: LeftBehind;
}
export type MigrationRecord = (MigrationHandoff & { kind: 'outgoing' }) | IncomingMigration;
const validId = (value: string) => /^[a-zA-Z0-9_-]{1,128}$/.test(value);

export function migrationScope({ repair = true }: { repair?: boolean } = {}) {
  const owner = activeOwnerScopeKey();
  const root = ownerScopedUserDataPath('task-copies');
  const assertCurrent = () => {
    if (!owner || owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending())
      throw new Error('MIGRATION_OWNER_CHANGED');
  };
  const file = (sessionId: string, incoming = false) => {
    if (!validId(sessionId)) throw new Error('MIGRATION_INVALID_ID');
    return path.join(root, incoming ? 'receipts' : 'records', `${sessionId}.json`);
  };
  const readRecord = (sessionId: string, incoming = false): MigrationRecord | null => {
    assertCurrent();
    const raw = readAtomicFileSync(file(sessionId, incoming), { repair });
    if (!raw) return null;
    const record = JSON.parse(raw) as MigrationRecord;
    if (
      record.sessionId !== sessionId ||
      !['outgoing', 'incoming'].includes(record.kind) ||
      !/^[a-f0-9-]{36}$/.test(record.id) ||
      typeof record.workingDir !== 'string' ||
      !path.isAbsolute(record.workingDir) ||
      !validId(record.sourceDeviceId) ||
      (record.workers !== undefined &&
        (!Array.isArray(record.workers) ||
          record.workers.some(
            (worker) =>
              !validId(worker.sessionId) ||
              typeof worker.workingDir !== 'string' ||
              !path.isAbsolute(worker.workingDir) ||
              ('targetSessionId' in worker
                ? !validId(worker.targetSessionId)
                : !validId(worker.sourceSessionId) ||
                  (worker.sourceWorkingDir !== undefined && typeof worker.sourceWorkingDir !== 'string')),
          ))) ||
      (record.kind === 'incoming'
        ? !['receiving', 'active', 'cancelled'].includes(record.stage) ||
          (record.receiveFailed !== undefined && record.receiveFailed !== true) ||
          (record.commitPending !== undefined && typeof record.commitPending !== 'boolean') ||
          !validId(record.sourceSessionId) ||
          (record.retainedWorkingDirs !== undefined &&
            (!Array.isArray(record.retainedWorkingDirs) ||
              record.retainedWorkingDirs.some(
                (dir) => typeof dir !== 'string' || !path.isAbsolute(dir),
              )))
        : !['preparing', 'transferring', 'complete', 'cancelled'].includes(record.stage) ||
          !validId(record.targetDeviceId) ||
          record.targetSessionId !== record.id)
    )
      throw new Error('MIGRATION_JOURNAL_INVALID');
    return record;
  };
  const readIncoming = (id: string) => readRecord(id, true) as IncomingMigration | null;
  const read = (id: string): MigrationRecord | null => readRecord(id) ?? readIncoming(id);
  return {
    root,
    assertCurrent,
    read,
    readIncoming,
    save(record: MigrationRecord, beforeWrite?: () => void) {
      assertCurrent();
      const target = file(record.sessionId, record.kind === 'incoming');
      atomicWriteFileSync(target, JSON.stringify(record), { beforeWrite });
      const sync = (name: string, flags = 'r') => {
        const fd = fs.openSync(name, flags);
        try {
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      };
      sync(target, 'r+');
      if (process.platform !== 'win32') {
        sync(path.dirname(target));
        sync(root);
        sync(path.dirname(root));
      }
    },
  };
}
