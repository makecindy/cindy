import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MigrationRecord } from '../journal';

const state = vi.hoisted(() => ({ root: '', owner: 'owner' as string | null, generation: 1 }));
vi.mock('../../ownerContext', () => ({
  ownerScopedPath: (...parts: string[]) => path.join(state.root, ...parts),
  activeDataOwnerId: () => state.owner,
  ownerGeneration: () => state.generation,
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

function writeRecord(sessionId: string, contents: string) {
  const dir = path.join(state.root, 'task-copies', 'records');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date(Math.max(Date.now(), fs.statSync(dir).mtimeMs) + 1_000);
  fs.writeFileSync(path.join(dir, `${sessionId}.json`), contents);
  fs.utimesSync(dir, stamp, stamp);
}

function save(value: Outgoing) {
  writeRecord(value.sessionId, JSON.stringify(value));
}

beforeEach(() => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-move-fence-'));
  state.owner = 'owner';
  state.generation = 1;
  resetTaskMoveFenceForTest();
});
afterEach(() => {
  vi.restoreAllMocks();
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
  writeRecord('lead', '{not json');
  expect(() => assertTaskAcceptsInput('lead')).not.toThrow();
});

function failReads(sessionId: string, ...codes: string[]) {
  const read = fs.readFileSync.bind(fs);
  const target = path.join(state.root, 'task-copies', 'records', `${sessionId}.json`);
  return vi.spyOn(fs, 'readFileSync').mockImplementation(((file, options) => {
    const code = String(file) === target ? codes.shift() : undefined;
    if (code) throw Object.assign(new Error(code), { code });
    return read(file, options);
  }) as typeof fs.readFileSync);
}

it.each(['EIO', 'EMFILE', 'EBUSY'])('retries an incomplete index without disk changes after %s', code => {
  save(record({ stage: 'complete', workers: [
    { sessionId: 'w1', targetSessionId: 'target1', workingDir: '/w1' },
    { sessionId: 'w2', targetSessionId: 'target2', workingDir: '/w2' },
  ] }));
  save(record({ sessionId: 'other', stage: 'transferring' }));
  const dir = path.join(state.root, 'task-copies', 'records');
  const stamp = fs.statSync(dir).mtimeMs;
  failReads('lead', code);
  expect(readTaskMoveState('other')?.state).toBe('moving');
  for (const [id, target] of [['lead', 'moved-lead'], ['w1', 'target1'], ['w2', 'target2']]) {
    expect(readTaskMoveState(id)).toMatchObject({ state: 'moved', sessionId: target });
    expect(() => assertTaskAcceptsInput(id)).toThrow(/TASK_MOVED/);
  }
  expect(fs.statSync(dir).mtimeMs).toBe(stamp);
});

it('retries a failed index rebuild and clears a cancelled move', () => {
  save(record({ stage: 'transferring' }));
  expect(readTaskMoveState('lead')?.state).toBe('moving');
  save(record({ sessionId: 'other', stage: 'complete' }));
  failReads('lead', 'EIO');
  expect(readTaskMoveState('lead')).toBeNull();
  expect(readTaskMoveState('lead')?.state).toBe('moving');
  save(record({ stage: 'cancelled' }));
  expect(readTaskMoveState('lead')).toBeNull();
});

it('keeps readable records during a read fault and scopes the rebuilt index', () => {
  save(record({ stage: 'complete' }));
  save(record({ sessionId: 'other', stage: 'transferring' }));
  save(record({ sessionId: 'gone', stage: 'complete' }));
  writeRecord('broken', '{not json');
  const dir = path.join(state.root, 'task-copies', 'records');
  const gone = path.join(dir, 'gone.json');
  const list = fs.readdirSync.bind(fs);
  vi.spyOn(fs, 'readdirSync').mockImplementationOnce(((file: fs.PathLike) => {
    const names = list(file);
    fs.unlinkSync(gone);
    return names;
  }) as typeof fs.readdirSync);
  const reads = failReads('lead', 'EACCES', 'EACCES', 'EACCES', 'EACCES');
  expect(readTaskMoveState('other')?.state).toBe('moving');
  expect(readTaskMoveState('broken')).toBeNull();
  expect(readTaskMoveState('gone')).toBeNull();
  expect(() => assertTaskAcceptsInput('lead')).not.toThrow();
  reads.mockRestore();
  expect(readTaskMoveState('lead')?.state).toBe('moved');
  const lead = path.join(dir, 'lead.json');
  fs.writeFileSync(lead, JSON.stringify(record({ stage: 'cancelled' })));
  state.generation++;
  expect(readTaskMoveState('lead')).toBeNull();
  fs.writeFileSync(lead, JSON.stringify(record({ stage: 'complete' })));
  state.owner = 'different-owner';
  expect(readTaskMoveState('lead')?.state).toBe('moved');
  state.owner = null;
  expect(readTaskMoveState('lead')).toBeNull();
});
