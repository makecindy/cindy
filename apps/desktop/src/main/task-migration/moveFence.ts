import fs from 'node:fs';
import path from 'node:path';
import { throwIpcError } from '../utils/ipcValidate';
import { readAtomicFileSync } from '../utils/atomicWriteFile';
import { activeDataOwnerId, ownerGeneration, ownerScopedPath } from '../ownerContext';
import { invalidateSyncBatchKey, isInSyncReadBatch, readInSyncBatch } from '../readBatchScope.js';
import type { MigrationRecord } from './journal';

const MOVE_RECORDS_BATCH_KEY = Symbol('taskMoveRecords');
type BatchRecordsSnapshot = { ok: true; value: Index | null } | { ok: false; error: unknown };

export interface TaskMoveState {
  state: 'moving' | 'moved';
  deviceId: string;
  deviceName?: string;
  sessionId: string;
}

interface Index {
  owner: string;
  dir: string;
  mtimeMs: number;
  bySession: Map<string, MigrationRecord & { kind: 'outgoing' }>;
}
let index: Index | null = null;
let isRunning: (leadSessionId: string) => boolean = () => false;

export function setTaskMoveRunningProbe(probe: (leadSessionId: string) => boolean): void {
  isRunning = probe;
}

function records(): Index | null {
  const ownerId = activeDataOwnerId();
  if (!ownerId) return null;
  const owner = `${ownerId}:${ownerGeneration()}`;
  const dir = path.join(ownerScopedPath('task-copies'), 'records');
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(dir).mtimeMs;
  } catch {
    return null;
  }
  if (index && index.owner === owner && index.dir === dir && index.mtimeMs === mtimeMs)
    return index;
  const bySession = new Map<string, MigrationRecord & { kind: 'outgoing' }>();
  let complete = true;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    let raw: string | null;
    try {
      raw = readAtomicFileSync(path.join(dir, name));
    } catch {
      complete = false;
      continue;
    }
    if (raw === null) continue;
    let record: MigrationRecord;
    try {
      record = JSON.parse(raw) as MigrationRecord;
    } catch {
      continue;
    }
    if (record?.kind !== 'outgoing' || record.move !== true) continue;
    bySession.set(record.sessionId, record);
    for (const worker of record.workers ?? []) bySession.set(worker.sessionId, record);
  }
  const snapshot = { owner, dir, mtimeMs, bySession };
  index = complete ? snapshot : null;
  return snapshot;
}

export function fenceOf(
  record: MigrationRecord & { kind: 'outgoing' },
  running: boolean,
): TaskMoveState['state'] | null {
  if (record.move !== true) return null;
  if (record.stage === 'complete') return 'moved';
  if (record.waitingForTurn) return null;
  if (record.stage === 'preparing') return running ? 'moving' : null;
  if (record.stage === 'transferring') return 'moving';
  return null;
}

function readBatchRecordsSnapshot(): BatchRecordsSnapshot | undefined {
  if (!isInSyncReadBatch()) return undefined;
  return readInSyncBatch<BatchRecordsSnapshot>(MOVE_RECORDS_BATCH_KEY, () => {
    try {
      return { ok: true, value: records() };
    } catch (error) {
      return { ok: false, error };
    }
  });
}

function projectTaskMoveState(
  record: MigrationRecord & { kind: 'outgoing' },
  sessionId: string,
): TaskMoveState | null {
  const state = fenceOf(record, isRunning(record.sessionId));
  if (!state) return null;
  const worker = record.workers?.find((member) => member.sessionId === sessionId);
  return {
    state,
    deviceId: record.targetDeviceId,
    ...(record.targetDeviceName ? { deviceName: record.targetDeviceName } : {}),
    sessionId: worker?.targetSessionId ?? record.targetSessionId,
  };
}

export function readTaskMoveState(sessionId: string): TaskMoveState | null {
  const batched = readBatchRecordsSnapshot();
  let current: Index | null;
  if (batched) {
    if (!batched.ok) throw batched.error;
    current = batched.value;
  } else {
    current = records();
  }
  const record = current?.bySession.get(sessionId);
  return record ? projectTaskMoveState(record, sessionId) : null;
}

export function taskMoveAddress(state: Pick<TaskMoveState, 'deviceId' | 'sessionId'>): string {
  return `${state.deviceId}::${state.sessionId}`;
}

export function taskMoveInputMessage(state: TaskMoveState): string {
  const where = state.deviceName ? `"${state.deviceName}"` : 'another computer';
  return state.state === 'moved'
    ? `TASK_MOVED: this task now continues on ${where} as ${taskMoveAddress(state)}; this copy is read-only. Send to that task instead.`
    : `TASK_MOVING: this task is moving to ${where} and takes no new input until the move ends. Try again in a moment.`;
}

export function readTaskMoveStateSafely(sessionId: string): TaskMoveState | null {
  const batched = readBatchRecordsSnapshot();
  if (batched) {
    if (!batched.ok) return null;
    const record = batched.value?.bySession.get(sessionId);
    if (!record) return null;
    try {
      return projectTaskMoveState(record, sessionId);
    } catch {
      return null;
    }
  }
  try {
    return readTaskMoveState(sessionId);
  } catch {
    return null;
  }
}

export function movedTaskRejection(sessionId: string):
  | {
      ok: false;
      errorCode: 'TASK_MOVED' | 'TASK_MOVING';
      message: string;
      movedTo?: { deviceId: string; sessionId: string; deviceName?: string };
    }
  | null {
  const state = readTaskMoveStateSafely(sessionId);
  if (!state) return null;
  const message = taskMoveInputMessage(state);
  if (state.state === 'moving') return { ok: false, errorCode: 'TASK_MOVING', message };
  return {
    ok: false,
    errorCode: 'TASK_MOVED',
    message,
    movedTo: {
      deviceId: state.deviceId,
      sessionId: state.sessionId,
      ...(state.deviceName ? { deviceName: state.deviceName } : {}),
    },
  };
}

export function assertTaskAcceptsInput(sessionId: string): void {
  let state: TaskMoveState | null;
  try {
    state = readTaskMoveState(sessionId);
  } catch {
    return;
  }
  if (state) throwIpcError('PRECONDITION_FAILED', taskMoveInputMessage(state));
}

export function resetTaskMoveFenceForTest(): void {
  index = null;
  isRunning = () => false;
  invalidateSyncBatchKey(MOVE_RECORDS_BATCH_KEY);
}
