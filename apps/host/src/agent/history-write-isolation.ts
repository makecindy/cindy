import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import { rmSync, statSync } from 'node:fs';

export interface HistoryWriteTarget {
  resources: readonly string[];
  executor: string;
  baseline: string;
}

export interface HistoryWriteEvidence {
  execution: string;
  claimId: string;
  executor: string;
  baseline: string;
  resources: string[];
}

export interface HistoryWriteVerifier {
  terminated(operation: HistoryWriteEvidence): Promise<boolean>;
  consistent(operation: HistoryWriteEvidence): Promise<boolean>;
}

export function physicalHistoryDirectory(directory: string): string {
  const stat = statSync(directory, { bigint: true });
  if (!stat.isDirectory() || stat.ino === 0n) throw new Error('History write directory identity is unavailable');
  return JSON.stringify(['directory', stat.dev.toString(), stat.ino.toString()]);
}

export class HistoryWriteTargetBusy extends Error {
  readonly code = 'PRECONDITION_FAILED';

  constructor() { super('History write target is pending reconciliation'); }
}

export class HistoryWriteIsolation {
  private readonly db: Database.Database;

  constructor(private readonly file: string) {
    this.db = new Database(file);
    try {
      this.db.pragma('synchronous = FULL');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS history_write (
          resource TEXT PRIMARY KEY, execution TEXT NOT NULL, executor TEXT NOT NULL, baseline TEXT NOT NULL, claim_id TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS history_write_execution ON history_write(execution);
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  claim(execution: string, target: HistoryWriteTarget): void {
    const resources = [...new Set(target.resources)];
    if (!execution || !target.executor || !target.baseline || resources.length === 0 || resources.some(key => !key)) {
      throw new Error('Incomplete history write target');
    }
    const insert = this.db.prepare('INSERT INTO history_write VALUES (?, ?, ?, ?, ?)');
    const claimId = randomUUID();
    this.db.transaction(() => {
      if (this.inspect(execution)) throw new Error('History write has already been dispatched');
      for (const resource of resources) {
        if (this.db.prepare('SELECT 1 FROM history_write WHERE resource = ?').get(resource)) {
          throw new HistoryWriteTargetBusy();
        }
        insert.run(resource, execution, target.executor, target.baseline, claimId);
      }
    }).immediate();
  }

  private inspect(execution: string): HistoryWriteEvidence | undefined {
    const rows = this.db.prepare('SELECT resource, executor, baseline, claim_id FROM history_write WHERE execution = ? ORDER BY resource')
      .all(execution) as Array<{ resource: string; executor: string; baseline: string; claim_id: string }>;
    if (!rows.length) return undefined;
    return { execution, claimId: rows[0].claim_id, executor: rows[0].executor, baseline: rows[0].baseline, resources: rows.map(row => row.resource) };
  }

  pending(resource: string): string | undefined {
    const row = this.db.prepare('SELECT execution FROM history_write WHERE resource = ?').get(resource) as
      { execution: string } | undefined;
    return row?.execution;
  }

  hasExecution(execution: string): boolean {
    return this.inspect(execution) !== undefined;
  }

  async reconcile(execution: string, verify: HistoryWriteVerifier): Promise<boolean> {
    const operation = this.inspect(execution);
    if (!operation) return true;
    const lockFile = this.file + '.' + operation.claimId + '.reconcile.db';
    const lease = createSqliteExclusiveFileLock(lockFile, file => new Database(file, { timeout: 0 }));
    if (!lease.tryAcquire()) return false;
    try {
      const current = this.inspect(execution);
      if (!current) return true;
      if (current.claimId !== operation.claimId) return false;
      if (!await verify.terminated(operation)) return false;
      if (!await verify.consistent(operation)) return false;
      this.db.prepare('DELETE FROM history_write WHERE execution = ? AND claim_id = ?').run(execution, operation.claimId);
      return !this.hasExecution(execution);
    } finally {
      lease.release();
      if (this.inspect(execution)?.claimId !== operation.claimId) rmSync(lockFile, { force: true });
    }
  }

  close(): void {
    this.db.close();
  }
}
