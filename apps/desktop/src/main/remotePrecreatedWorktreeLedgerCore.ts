import {
  coercePendingRemotePrecreatedWorktree,
  coercePendingRemotePrecreatedWorktreeTarget,
  normalizePendingRemotePrecreatedWorktrees,
  parsePersistedPendingRemotePrecreatedWorktreeRecords,
  remotePrecreatedWorktreeRecordKey,
  type PendingRemotePrecreatedWorktree,
  type PendingRemotePrecreatedWorktreeTarget,
  type RemotePrecreatedWorktreeLedgerSnapshot,
} from '../shared/remotePrecreatedWorktreeLedger.js';

export interface LedgerStoreLike {
  get(
    key: 'records',
    defaultValue: PendingRemotePrecreatedWorktree[],
  ): unknown;
  set(key: 'records', value: PendingRemotePrecreatedWorktree[]): void;
}

export function createRemotePrecreatedLedger(currentOwnerId: () => string | null, getStore: () => LedgerStoreLike) {
  const memoryRecordsByOwner = new Map<
    string,
    Map<string, PendingRemotePrecreatedWorktree>
  >();

  function memoryRecordsFor(ownerId: string): Map<string, PendingRemotePrecreatedWorktree> {
    let records = memoryRecordsByOwner.get(ownerId);
    if (!records) {
      records = new Map();
      memoryRecordsByOwner.set(ownerId, records);
    }
    return records;
  }

  function replaceMemoryRecords(
    ownerId: string,
    records: readonly PendingRemotePrecreatedWorktree[],
  ): void {
    const memoryRecords = memoryRecordsFor(ownerId);
    memoryRecords.clear();
    for (const record of records) {
      memoryRecords.set(remotePrecreatedWorktreeRecordKey(record), record);
    }
  }

  function readMergedRecords(): RemotePrecreatedWorktreeLedgerSnapshot {
    const ownerId = currentOwnerId();
    if (!ownerId) {
      return { records: [], storageReadable: false };
    }
    const memoryRecords = memoryRecordsFor(ownerId);
    let persisted: PendingRemotePrecreatedWorktree[];
    try {
      const parsed = parsePersistedPendingRemotePrecreatedWorktreeRecords(
        getStore().get('records', []),
      );
      if (!parsed) {
        return {
          records: normalizePendingRemotePrecreatedWorktrees(
            [...memoryRecords.values()].filter((record) => record.dataOwnerId === ownerId),
          ),
          storageReadable: false,
        };
      }
      persisted = parsed;
    } catch {
      return {
        records: normalizePendingRemotePrecreatedWorktrees(
          [...memoryRecords.values()].filter((record) => record.dataOwnerId === ownerId),
        ),
        storageReadable: false,
      };
    }
    const mergedRecords = normalizePendingRemotePrecreatedWorktrees([
      ...memoryRecords.values(),
      ...persisted,
    ]);
    const hasForeignOrLegacyRecords = mergedRecords.some(
      (record) => record.dataOwnerId !== ownerId,
    );
    const records = mergedRecords.filter((record) => record.dataOwnerId === ownerId);
    replaceMemoryRecords(ownerId, records);
    return {
      records,
      storageReadable: !hasForeignOrLegacyRecords,
    };
  }

  function writeRecords(
    ownerId: string,
    records: readonly PendingRemotePrecreatedWorktree[],
  ): boolean {
    if (records.some((record) => record.dataOwnerId !== ownerId)) return false;
    try {
      getStore().set(
        'records',
        normalizePendingRemotePrecreatedWorktrees(records),
      );
      return true;
    } catch {
      return false;
    }
  }

  function listRemotePrecreatedWorktreeLedger({ persist = true }: { persist?: boolean } = {}): RemotePrecreatedWorktreeLedgerSnapshot {
    const snapshot = readMergedRecords();
    if (persist && snapshot.storageReadable) {
      const ownerId = currentOwnerId();
      if (ownerId) writeRecords(ownerId, snapshot.records);
    }
    return snapshot;
  }

  function registerRemotePrecreatedWorktreeLedgerRecord(
    value: unknown,
  ): boolean {
    const ownerId = currentOwnerId();
    const rawRecord = coercePendingRemotePrecreatedWorktree(value);
    if (!ownerId || !rawRecord || rawRecord.dataOwnerId !== ownerId) return false;
    const record = rawRecord;
    const current = readMergedRecords();
    const next = normalizePendingRemotePrecreatedWorktrees([
      record,
      ...current.records.filter(
        (item) =>
          remotePrecreatedWorktreeRecordKey(item)
          !== remotePrecreatedWorktreeRecordKey(record),
      ),
    ]);
    replaceMemoryRecords(ownerId, next);
    if (!current.storageReadable) return false;
    return writeRecords(ownerId, next);
  }

  function targetMatches(
    item: PendingRemotePrecreatedWorktree,
    target: PendingRemotePrecreatedWorktreeTarget,
  ): boolean {
    if (
      item.dataOwnerId !== target.dataOwnerId
      || item.deviceId !== target.deviceId
      || item.sessionId !== target.sessionId
    ) {
      return false;
    }
    const locatorMatches = target.recoveryKey !== undefined
      ? item.recoveryKey === target.recoveryKey
      : target.path !== undefined && item.path === target.path;
    if (!locatorMatches) return false;
    return target.createdAt === undefined || item.createdAt === target.createdAt;
  }

  function forgetRemotePrecreatedWorktreeLedgerRecord(
    value: unknown,
  ): boolean {
    const ownerId = currentOwnerId();
    const target = coercePendingRemotePrecreatedWorktreeTarget(value);
    if (!ownerId || !target || target.dataOwnerId !== ownerId) return false;
    const current = readMergedRecords();
    if (!current.storageReadable) return false;
    const next = current.records.filter((item) => !targetMatches(item, target));
    if (!writeRecords(ownerId, next)) {
      replaceMemoryRecords(ownerId, current.records);
      return false;
    }
    replaceMemoryRecords(ownerId, next);
    return true;
  }

  return {
    listRemotePrecreatedWorktreeLedger, registerRemotePrecreatedWorktreeLedgerRecord,
    forgetRemotePrecreatedWorktreeLedgerRecord, resetMemory: () => memoryRecordsByOwner.clear(),
  };
}
