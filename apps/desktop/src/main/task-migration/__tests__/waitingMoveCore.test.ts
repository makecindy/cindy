import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../device-link/crossProcessLock.js', () => ({
  withCrossProcessLock: (_file: string, _options: unknown, run: (lock: { held: boolean }) => unknown) =>
    run({ held: true }),
}));
vi.mock('../../localDb/sessionRouteLock.js', () => ({
  withSessionRouteLocks: (_ids: string[], run: () => unknown) => run(),
}));
import type { MigrationRecord } from '../journal';
import { createWaitingMoveSettlement } from '../waitingMoveCore';

type Outgoing = Extract<MigrationRecord, { kind: 'outgoing' }>;
const records = new Map<string, Outgoing>();
const publish = vi.fn();
const launch = vi.fn();
const scope = {
  root: '/journal',
  db: {},
  read: (id: string) => records.get(id) ?? null,
  save: (next: Outgoing) => void records.set(next.sessionId, next),
  assertCurrent: () => {},
};

beforeEach(() => {
  records.clear();
  publish.mockReset();
  launch.mockReset();
});

it('announces that a move now waits for the folder, so the banner follows', async () => {
  const settlement = createWaitingMoveSettlement<typeof scope>({
    host: () => ({ hasInputSince: async () => false }),
    boundary: () => ({ drain: async () => {} }),
    running: () => false,
    busy: () => false,
    members: (record) => [record.sessionId],
    inspect: async () => {
      throw new Error('MIGRATION_SHARED_DIRECTORY_BUSY');
    },
    publish: (_scope, next) => {
      publish(next);
      scope.save(next);
    },
    launch,
    failed: (_id, code) => {
      throw new Error(code);
    },
  });
  const record = {
    kind: 'outgoing',
    id: 'move-task',
    sessionId: 'task',
    stage: 'preparing',
    move: true,
    waitingForTurn: 1,
  } as Outgoing;
  records.set('task', record);
  await settlement.settle(settlement.watch(record, ['task'], scope));
  expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ waitingFor: 'directory' }));
  expect(launch).not.toHaveBeenCalled();
});
