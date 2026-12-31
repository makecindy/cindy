import path from 'node:path';
import { FILE_PEER_MAX_BYTES, type MigrationResources } from '@cindy/device-link';
import { withCrossProcessLock } from '../device-link/crossProcessLock';
import type { DbClient } from '../localDb/client/DbClient';
import type { IncomingMigration, migrationScope } from './journal';
import { assertDiskCapacity, assertMemoryCapacity } from './resources';

type Scope = ReturnType<typeof migrationScope> & { db: DbClient };
export type IncomingRequest = { id: string; sourceSessionId: string };

export function createTaskReceiver({ fs, getPath, getSelfDeviceId }: {
  fs: typeof import('node:fs/promises');
  getPath(name: 'home' | 'temp'): string;
  getSelfDeviceId?(): string;
}) {
  async function projects(scope: Scope): Promise<string[]> {
    const rows = await scope.db.query<{ path: string }>(
      'SELECT path FROM recent_workdirs ORDER BY last_used_at DESC LIMIT 100',
      [],
    );
    scope.assertCurrent();
    const available: string[] = [];
    for (const row of rows) {
      scope.assertCurrent();
      if (
        await fs.stat(row.path).then(
          (stat) => stat.isDirectory(),
          () => false,
        )
      )
        available.push(row.path);
    }
    scope.assertCurrent();
    return available;
  }
  async function checkTargetResources(
    scope: Scope,
    targetProject: string | null,
    destination: string | null,
    resources: MigrationResources,
  ) {
    if (targetProject && !(await projects(scope)).includes(targetProject))
      throw new Error('MIGRATION_TARGET_UNKNOWN');
    assertMemoryCapacity(resources.contextBytes + resources.manifestBytes);
    scope.assertCurrent();
    await fs.mkdir(scope.root, { recursive: true });
    await assertDiskCapacity([
      { path: scope.root, bytes: resources.transferBytes * 2 + resources.contextBytes * 2 },
      ...(destination
        ? [
            {
              path: destination,
              bytes:
                resources.unpackedBytes + resources.repositoryBytes * 3 + resources.entries * 4096,
            },
          ]
        : []),
      {
        path: getPath('temp'),
        bytes: Math.min(resources.transferBytes, FILE_PEER_MAX_BYTES) * 2,
      },
      ...(resources.transcriptBytes
        ? [{ path: getPath('home'), bytes: resources.transcriptBytes }]
        : []),
    ]);
    scope.assertCurrent();
  }
  function incomingRecord(scope: Scope, request: IncomingRequest, peer: string) {
    const record = scope.readIncoming(request.id);
    if (record && (record.kind !== 'incoming' || record.id !== request.id || record.sourceDeviceId !== peer || record.sourceSessionId !== request.sourceSessionId))
      throw new Error('MIGRATION_ID_CONFLICT');
    return record;
  }

  async function withIncomingLock<T>(scope: Scope, id: string, run: () => Promise<T>): Promise<T> {
    scope.assertCurrent();
    await fs.mkdir(scope.root, { recursive: true, mode: 0o700 });
    scope.assertCurrent();
    return withCrossProcessLock(path.join(scope.root, id + '.lock'),
      { label: 'task-migration', waitMs: 0, beforeAttempt: scope.assertCurrent }, async (lock) => {
        if (!lock.held) throw new Error('MIGRATION_TARGET_BUSY');
        scope.assertCurrent();
        return run();
      });
  }

  async function committedImport(scope: Scope, id: string, record: IncomingMigration | null) {
    const existing = await scope.db.queryOne<{ workingDir: string }>(
      'SELECT working_dir AS workingDir FROM sessions WHERE id = ?', [id],
    );
    scope.assertCurrent();
    if (!existing) return null;
    if (!record || existing.workingDir !== record.workingDir) throw new Error('MIGRATION_ID_CONFLICT');
    for (const worker of record.workers ?? []) {
      const row = await scope.db.queryOne<{ workingDir: string }>(
        'SELECT working_dir AS workingDir FROM sessions WHERE id = ?', [worker.sessionId],
      );
      scope.assertCurrent();
      if (row?.workingDir !== worker.workingDir) throw new Error('MIGRATION_ID_CONFLICT');
    }
    return record;
  }

  function mayHavePendingImport(record: IncomingMigration | null): boolean {
    return !!record && (record.commitPending ?? !record.receiveFailed);
  }

  async function saveCancellation(scope: Scope, request: IncomingRequest, peer: string, record: IncomingMigration | null) {
    if (mayHavePendingImport(record)) throw new Error('MIGRATION_CANNOT_CANCEL');
    for (const worker of record?.workers ?? []) {
      const existing = await scope.db.queryOne('SELECT id FROM sessions WHERE id = ?', [worker.sessionId]);
      scope.assertCurrent();
      if (existing) throw new Error('MIGRATION_CANNOT_CANCEL');
    }
    const cancelled: IncomingMigration = {
      kind: 'incoming', id: request.id, sessionId: request.id, receiverDeviceId: record?.receiverDeviceId ?? getSelfDeviceId?.(),
      sourceDeviceId: peer, sourceSessionId: request.sourceSessionId,
      stage: 'cancelled', workingDir: record?.workingDir ?? scope.root,
    };
    scope.assertCurrent();
    scope.save(cancelled);
    return cancelled;
  }

  return { projects, checkTargetResources, incomingRecord, withIncomingLock, committedImport,
    mayHavePendingImport, saveCancellation };
}
