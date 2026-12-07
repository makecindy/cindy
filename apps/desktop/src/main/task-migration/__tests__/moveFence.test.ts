import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MigrationRecord } from '../journal';

const state = vi.hoisted(() => ({ root: '', owner: 'owner' as string | null }));
vi.mock('../../ownerContext', () => ({
  ownerScopedPath: (...parts: string[]) => path.join(state.root, ...parts),
  activeDataOwnerId: () => state.owner,
  ownerGeneration: () => 1,
}));
import {
  assertTaskAcceptsInput,
  fenceOf,
  readTaskMoveState,
  resetTaskMoveFenceForTest,
  setTaskMoveRunningProbe,
  movedTaskRejection,
} from '../moveFence';

type Outgoing = MigrationRecord & { kind: 'outgoing' };
const record = (patch: Partial<Outgoing> = {}): Outgoing =>
  ({
    kind: 'outgoing',
    id: 'move',
    sessionId: 'lead',
    sourceDeviceId: 'A',
    targetDeviceId: 'B',
    targetSessionId: 'moved-lead',
    targetProject: null,
    workingDir: '/project',
    stage: 'preparing',
    move: true,
    ...patch,
  }) as Outgoing;

function save(value: Outgoing) {
  const dir = path.join(state.root, 'task-copies', 'records');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${value.sessionId}.json`), JSON.stringify(value));
  // Same-millisecond rewrites must still be seen (the index keys on the directory mtime).
  const stamp = new Date(Date.now() + Math.random() * 1000);
  fs.utimesSync(dir, stamp, stamp);
}

beforeEach(() => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-move-fence-'));
  state.owner = 'owner';
  resetTaskMoveFenceForTest();
});
afterEach(() => {
  fs.rmSync(state.root, { recursive: true, force: true });
});

it.each<[string, Partial<Outgoing>, boolean, ReturnType<typeof fenceOf>]>([
  ['a copy', { move: undefined, stage: 'transferring' }, true, null],
  ['a move waiting for its turn', { waitingForTurn: 1 }, false, null],
  ['a move being packed', {}, true, 'moving'],
  ['a move whose packing stopped', {}, false, null],
  ['a move the target may have', { stage: 'transferring' }, false, 'moving'],
  ['a finished move', { stage: 'complete' }, false, 'moved'],
  ['a finished move with a stale wait mark', { stage: 'complete', waitingForTurn: 1 }, false, 'moved'],
  ['a cancelled move', { stage: 'cancelled', error: 'MIGRATION_NO_SPACE' }, false, null],
])('fences %s accordingly', (_label, patch, running, expected) => {
  expect(fenceOf(record(patch), running)).toBe(expected);
});

it('locks the lead and every Worker, each pointing at its own task on the target', () => {
  save(
    record({
      stage: 'complete',
      targetDeviceName: 'Studio',
      workers: [{ sessionId: 'worker', targetSessionId: 'moved-worker', workingDir: '/w' }],
    }),
  );
  expect(readTaskMoveState('lead')).toEqual({
    state: 'moved',
    deviceId: 'B',
    deviceName: 'Studio',
    sessionId: 'moved-lead',
  });
  expect(readTaskMoveState('worker')?.sessionId).toBe('moved-worker');
  expect(() => assertTaskAcceptsInput('worker')).toThrow(/TASK_MOVED.*"Studio"/);
  expect(readTaskMoveState('unrelated')).toBeNull();
  expect(() => assertTaskAcceptsInput('unrelated')).not.toThrow();
});

it('tells a sender where a moved task continues, and only to try later while it moves', () => {
  save(record({ stage: 'complete', targetDeviceName: 'Studio' }));
  expect(movedTaskRejection('lead')).toEqual({
    ok: false,
    errorCode: 'TASK_MOVED',
    message: expect.stringContaining('as B::moved-lead'),
    movedTo: { deviceId: 'B', sessionId: 'moved-lead', deviceName: 'Studio' },
  });
  expect(() => assertTaskAcceptsInput('lead')).toThrow(/Send to that task instead/);
  save(record({ stage: 'transferring' }));
  expect(movedTaskRejection('lead')).toEqual({ ok: false, errorCode: 'TASK_MOVING', message: expect.stringMatching(/^TASK_MOVING:/) });
  expect(movedTaskRejection('unrelated')).toBeNull();
});

it('reads packing as moving only while this process runs the move', () => {
  const running = new Set<string>();
  setTaskMoveRunningProbe((lead) => running.has(lead));
  save(record());
  expect(readTaskMoveState('lead')).toBeNull();
  running.add('lead');
  expect(() => assertTaskAcceptsInput('lead')).toThrow(/TASK_MOVING/);
});

it('sees a record rewritten after it was first read', () => {
  save(record({ stage: 'transferring' }));
  expect(readTaskMoveState('lead')?.state).toBe('moving');
  save(record({ stage: 'cancelled' }));
  expect(readTaskMoveState('lead')).toBeNull();
});

it('fences nothing without an account or with an unreadable record', () => {
  save(record({ stage: 'complete' }));
  state.owner = null;
  expect(readTaskMoveState('lead')).toBeNull();
  state.owner = 'owner';
  fs.writeFileSync(path.join(state.root, 'task-copies', 'records', 'lead.json'), '{not json');
  const stamp = new Date(Date.now() + 5_000);
  fs.utimesSync(path.join(state.root, 'task-copies', 'records'), stamp, stamp);
  expect(() => assertTaskAcceptsInput('lead')).not.toThrow();
});
