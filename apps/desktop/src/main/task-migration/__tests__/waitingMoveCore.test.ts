import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../device-link/crossProcessLock.js', () => ({
  withCrossProcessLock: (_file: string, _options: unknown, run: (lock: { held: boolean }) => unknown) =>
    run({ held: true }),
}));
vi.mock('../../localDb/sessionRouteLock.js', () => ({
  withSessionRouteLocks: (_ids: string[], run: () => unknown) => run(),
}));
import type { MigrationRecord } from '../journal';
import { QUEUE_QUIET_MS } from '../moveRetryCore';
import { createWaitingMoveSettlement } from '../waitingMoveCore';

type Outgoing = Extract<MigrationRecord, { kind: 'outgoing' }>;
const records = new Map<string, Outgoing>();
let busy: boolean;
const publish = vi.fn();
let inspect: ReturnType<typeof vi.fn<(scope: object, id: string, carriesQueue: boolean) => Promise<void>>>;
const launch = vi.fn();

const scope = {
  root: '/journal',
  db: {},
  read: (id: string) => records.get(id)!,
  save: (next: Outgoing) => void records.set(next.sessionId, next),
  assertCurrent: () => {},
};

const waitingRecord = (sessionId: string, patch: Partial<Outgoing> = {}) => {
  const record = {
    kind: 'outgoing',
    id: `move-${sessionId}`,
    sessionId,
    stage: 'preparing',
    move: true,
    mayCarryQueue: true,
    waitingForTurn: 1,
    waitingFor: 'queue',
    ...patch,
  } as Outgoing;
  records.set(sessionId, record);
  return record;
};

function watch(patch: Partial<Outgoing> = {}) {
  const settlement = createWaitingMoveSettlement<typeof scope>({
    host: () => ({ hasInputSince: async () => false }),
    boundary: () => ({ drain: async () => {} }),
    running: () => false,
    busy: () => busy,
    members: (record) => [record.sessionId],
    inspect,
    publish: (_scope, next) => {
      publish(next);
      scope.save(next);
    },
    launch,
    failed: (_id, code) => {
      throw new Error(code);
    },
  });
  return { settlement, pending: settlement.watch(waitingRecord('task', patch), ['task'], scope) };
}

beforeEach(() => {
  vi.useFakeTimers();
  launch.mockReset();
  publish.mockReset();
  busy = false;
  inspect = vi.fn(async (_scope, _id, carriesQueue) => {
    if (!carriesQueue) throw new Error('MIGRATION_TASK_QUEUED');
  });
});
afterEach(() => vi.useRealTimers());

it('takes a paused queue along only after nothing ran for a while', async () => {
  const { settlement, pending } = watch();
  await settlement.settle(pending);
  await vi.advanceTimersByTimeAsync(QUEUE_QUIET_MS - 1);
  expect(launch).not.toHaveBeenCalled();
  expect(records.get('task')).toMatchObject({ waitingFor: 'queue' });
  await vi.advanceTimersByTimeAsync(1);
  expect(launch).toHaveBeenCalledExactlyOnceWith(scope, expect.objectContaining({ carriesQueue: true }));
  expect(records.get('task')!.waitingFor).toBeUndefined();
  expect(records.get('task')!.waitingForTurn).toBeUndefined();
});

it('keeps waiting when the next queued message started meanwhile, and counts anew afterwards', async () => {
  const { settlement, pending } = watch();
  await settlement.settle(pending);
  busy = true;
  await vi.advanceTimersByTimeAsync(QUEUE_QUIET_MS * 3);
  expect(launch).not.toHaveBeenCalled();
  busy = false;
  await settlement.settle(pending, 'turn-ended');
  await vi.advanceTimersByTimeAsync(QUEUE_QUIET_MS - 1);
  expect(launch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(launch).toHaveBeenCalledOnce();
});

it('is not held back by someone looking at the task, only by its own turns', async () => {
  const { settlement, pending } = watch();
  await settlement.settle(pending);
  for (let looked = 0; looked < 3; looked++) {
    await vi.advanceTimersByTimeAsync(QUEUE_QUIET_MS / 4);
    await settlement.settle(pending);
  }
  await settlement.settle(pending, 'turn-ended');
  await vi.advanceTimersByTimeAsync(QUEUE_QUIET_MS / 2);
  await settlement.settle(pending);
  await vi.advanceTimersByTimeAsync(QUEUE_QUIET_MS / 2 - 1);
  expect(launch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(launch).toHaveBeenCalledOnce();
});

it('announces that it now waits for the folder, and looks again when that was freed meanwhile', async () => {
  const { settlement, pending } = watch({ waitingFor: undefined });
  let free!: () => void;
  const freed = new Promise<void>((resolve) => {
    free = resolve;
  });
  inspect.mockReset();
  inspect.mockImplementationOnce(async () => {
    await freed;
    throw new Error('MIGRATION_SHARED_DIRECTORY_BUSY');
  });
  inspect.mockResolvedValue(undefined);
  const first = settlement.settle(pending);
  await vi.waitFor(() => expect(inspect).toHaveBeenCalledOnce());
  await settlement.settle(pending);
  free();
  await first;
  expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ waitingFor: 'directory' }));
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
});

it('moves without carrying anything once the queue is empty', async () => {
  const { settlement, pending } = watch();
  await settlement.settle(pending);
  inspect.mockResolvedValue(undefined);
  await settlement.settle(pending);
  expect(launch).toHaveBeenCalledOnce();
  expect(records.get('task')!.carriesQueue).toBeUndefined();
  await vi.advanceTimersByTimeAsync(QUEUE_QUIET_MS);
  expect(launch).toHaveBeenCalledOnce();
});

it('leaves the queue waiting for a computer that cannot take it along', async () => {
  const { settlement, pending } = watch({ mayCarryQueue: undefined });
  await settlement.settle(pending);
  await vi.advanceTimersByTimeAsync(QUEUE_QUIET_MS * 3);
  expect(launch).not.toHaveBeenCalled();
  expect(records.get('task')).toMatchObject({ stage: 'preparing', waitingFor: 'queue' });
});

it('wakes every move waiting for a folder when a task that is itself waiting frees it', async () => {
  const { settlement } = watch({ waitingFor: 'directory' });
  settlement.watch(waitingRecord('other', { waitingFor: 'directory' }), ['other'], scope);
  inspect.mockResolvedValue(undefined);
  settlement.turnEnded('task');
  await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(2));
  expect(launch.mock.calls.map(([, record]) => record.sessionId)).toEqual(['task', 'other']);
});
