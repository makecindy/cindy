import fs from 'node:fs';
import path from 'node:path';
import { throwIpcError } from '../utils/ipcValidate';
import { readAtomicFileSync } from '../utils/atomicWriteFile';
// The owner context, not appSessionState: task rows read this fence, and the database layer must
// not load the app session state with its startup side effects.
import { activeDataOwnerId, ownerGeneration, ownerScopedPath } from '../ownerContext';
import type { MigrationRecord } from './journal';

/**
 * Whether a task accepts input while it moves to another computer, read from the same move
 * journal the copy service writes (`task-copies/records/<lead>.json`), so every admission path
 * and the task projection agree without a second store.
 *
 * - `moving`: from packing to the target's confirmation. The task takes no new input, so what
 *   the target continues is exactly what was packed.
 * - `moved`: the target has the task. This copy stays readable and never takes input again.
 *
 * A move waiting for its turn to end is not fenced: the turn runs on, and a new message keeps the
 * task here. A move that failed before the target could have committed is not fenced either.
 */
export interface TaskMoveState {
  state: 'moving' | 'moved';
  deviceId: string;
  deviceName?: string;
  /** The task on the target computer (the lead's, for an Orca Worker). */
  sessionId: string;
}

interface Index {
  owner: string;
  dir: string;
  mtimeMs: number;
  /** Lead or Worker session id → the lead's record. */
  bySession: Map<string, MigrationRecord & { kind: 'outgoing' }>;
}
let index: Index | null = null;
let isRunning: (leadSessionId: string) => boolean = () => false;

/** The copy service reports which moves are running in this process. */
export function setTaskMoveRunningProbe(probe: (leadSessionId: string) => boolean): void {
  isRunning = probe;
}

function records(): Index | null {
  // Moves are recorded under an account; without one there is nothing to fence.
  const ownerId = activeDataOwnerId();
  if (!ownerId) return null;
  const owner = `${ownerId}:${ownerGeneration()}`;
  const dir = path.join(ownerScopedPath('task-copies'), 'records');
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(dir).mtimeMs;
  } catch {
    // No copy or move ever started under this account.
    return null;
  }
  // Atomic writes rename into this directory, so its mtime changes with every saved record,
  // including saves by another instance of the app under the same account.
  if (index && index.owner === owner && index.dir === dir && index.mtimeMs === mtimeMs)
    return index;
  const bySession = new Map<string, MigrationRecord & { kind: 'outgoing' }>();
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    let record: MigrationRecord;
    try {
      record = JSON.parse(readAtomicFileSync(path.join(dir, name)) ?? 'null') as MigrationRecord;
    } catch {
      continue;
    }
    if (record?.kind !== 'outgoing' || record.move !== true) continue;
    bySession.set(record.sessionId, record);
    for (const worker of record.workers ?? []) bySession.set(worker.sessionId, record);
  }
  index = { owner, dir, mtimeMs, bySession };
  return index;
}

/** Whether a move record fences its tasks right now. */
export function fenceOf(
  record: MigrationRecord & { kind: 'outgoing' },
  running: boolean,
): TaskMoveState['state'] | null {
  if (record.move !== true) return null;
  if (record.stage === 'complete') return 'moved';
  if (record.waitingForTurn) return null;
  // Packing only reads the task. Once it fails or the app stops, nothing reached the target.
  if (record.stage === 'preparing') return running ? 'moving' : null;
  // The target may have committed: stay fenced until it confirms either way.
  if (record.stage === 'transferring') return 'moving';
  return null;
}

export function readTaskMoveState(sessionId: string): TaskMoveState | null {
  const record = records()?.bySession.get(sessionId);
  if (!record) return null;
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

/** Where a moved task continues, as `send_to_session` addresses a task on another computer. */
export function taskMoveAddress(state: Pick<TaskMoveState, 'deviceId' | 'sessionId'>): string {
  return `${state.deviceId}::${state.sessionId}`;
}

/**
 * Message carried by the coded error. Older controllers show it as is; agents read the new
 * address from it, so it names the task id to send to instead.
 */
export function taskMoveInputMessage(state: TaskMoveState): string {
  const where = state.deviceName ? `"${state.deviceName}"` : 'another computer';
  return state.state === 'moved'
    ? `TASK_MOVED: this task now continues on ${where} as ${taskMoveAddress(state)}; this copy is read-only. Send to that task instead.`
    : `TASK_MOVING: this task is moving to ${where} and takes no new input until the move ends. Try again in a moment.`;
}

/** The move state, or null when the journal cannot be read (it then fences nothing). */
export function readTaskMoveStateSafely(sessionId: string): TaskMoveState | null {
  try {
    return readTaskMoveState(sessionId);
  } catch {
    return null;
  }
}

/**
 * A sender's answer for a task that moved: where it continues (send there instead), or that it is
 * moving now (try again shortly). Null for a task that takes input here.
 */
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

/** Every input admission path calls this before accepting a message or starting a turn. */
export function assertTaskAcceptsInput(sessionId: string): void {
  let state: TaskMoveState | null;
  try {
    state = readTaskMoveState(sessionId);
  } catch {
    // An unreadable journal must not lock every task; the copy service reports its own errors.
    return;
  }
  if (state) throwIpcError('PRECONDITION_FAILED', taskMoveInputMessage(state));
}

/** Test seam: forget the cached index. */
export function resetTaskMoveFenceForTest(): void {
  index = null;
  isRunning = () => false;
}
