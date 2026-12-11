import type { MigrationRecord } from './journal';

type ScopeJournal = {
  assertCurrent(): void;
  save(record: MigrationRecord): void;
};

type MoveScopePorts<Journal extends ScopeJournal, Database, Executor> = {
  journal: Journal;
  db: Database;
  currentDb(): Database | null;
  executor: Executor;
  currentExecutor(): Executor;
  caller: { controllerDeviceId: string; sharedTask?: unknown } | null;
  readSettings(): { remoteControlEnabled: boolean; revokedControllers: readonly string[] };
  isSharedTaskPeer(deviceId: string): boolean;
  checkRequest?: () => void;
  checkOperation?: () => void;
};

export function createMoveScope<Journal extends ScopeJournal, Database, Executor>(
  ports: MoveScopePorts<Journal, Database, Executor>,
) {
  const { journal, db, executor, caller, checkRequest, checkOperation } = ports;
  const assertLease = () => {
    checkOperation?.();
    if (executor !== ports.currentExecutor()) throw new Error('MIGRATION_OWNER_CHANGED');
    journal.assertCurrent();
    if (db !== ports.currentDb()) throw new Error('MIGRATION_OWNER_CHANGED');
    if (caller) {
      const settings = ports.readSettings();
      if (
        caller.sharedTask ||
        ports.isSharedTaskPeer(caller.controllerDeviceId) ||
        !settings.remoteControlEnabled ||
        settings.revokedControllers.includes(caller.controllerDeviceId)
      )
        throw new Error('MIGRATION_ACCESS_REVOKED');
    }
  };
  const assertCurrent = () => {
    checkRequest?.();
    assertLease();
  };
  const guarded = (check: () => void) => ({
    ...journal,
    db,
    assertCurrent: check,
    save(record: MigrationRecord) {
      check();
      journal.save(record);
    },
  });
  assertCurrent();
  return { ...guarded(assertCurrent), forWaitingMove: () => guarded(assertLease) };
}

type WaitingMoveRecord = Extract<MigrationRecord, { kind: 'outgoing' }> & {
  move: true;
  waitingForTurn: number;
  stage: 'preparing';
};

export function isWaitingMoveRecord(
  record: MigrationRecord | null,
  expectedId: string,
): record is WaitingMoveRecord {
  return (
    record?.id === expectedId &&
    record.kind === 'outgoing' &&
    Boolean(record.move) &&
    !!record.waitingForTurn &&
    record.stage === 'preparing'
  );
}
