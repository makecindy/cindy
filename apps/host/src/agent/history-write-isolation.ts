import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import { rmSync, statSync } from 'node:fs';
import {
  samePersistedDirectoryAuthorization,
  samePersistedIdentity,
} from '../../../desktop/src/main/restartStableIdentityCore.js';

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
  if (process.platform !== 'win32' && stat.birthtimeNs > 0n) {
    return JSON.stringify(['directory', stat.dev.toString(), stat.ino.toString(), stat.birthtimeNs.toString()]);
  }
  return JSON.stringify(['directory', stat.dev.toString(), stat.ino.toString()]);
}

function parseDirectoryResource(value: string): { dev: string; ino: string; birthtimeNs?: string } | null {
  if (!value.startsWith('["directory",')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed[0] !== 'directory' || (parsed.length !== 3 && parsed.length !== 4)) {
    return null;
  }
  const dev = parsed[1];
  const ino = parsed[2];
  if (typeof dev !== 'string' || typeof ino !== 'string') return null;
  if (parsed.length === 4) {
    const birthtimeNs = parsed[3];
    if (typeof birthtimeNs !== 'string') return null;
    return { dev, ino, birthtimeNs };
  }
  return { dev, ino };
}

export function samePersistedHistoryResource(
  live: string,
  recorded: string,
  options?: { readonly platform?: NodeJS.Platform },
): boolean {
  if (live === recorded) return true;
  const platform = options?.platform ?? process.platform;
  if (platform === 'win32') return false;
  const liveParts = parseDirectoryResource(live);
  const recParts = parseDirectoryResource(recorded);
  if (!liveParts || !recParts || !liveParts.birthtimeNs) return false;
  if (recParts.birthtimeNs !== undefined) {
    return samePersistedIdentity(
      `${liveParts.dev}:${liveParts.ino}:${liveParts.birthtimeNs}`,
      `${recParts.dev}:${recParts.ino}:${recParts.birthtimeNs}`,
      { expectedParts: 3, requirePositiveBirthtimeIndex: 2, platform },
    );
  }
  if (!/^-?\d+$/.test(liveParts.dev) || !/^-?[1-9]\d*$/.test(liveParts.ino) || !/^[1-9]\d*$/.test(liveParts.birthtimeNs)) {
    return false;
  }
  return samePersistedDirectoryAuthorization(
    {
      dev: BigInt(liveParts.dev),
      ino: BigInt(liveParts.ino),
      birthtimeNs: BigInt(liveParts.birthtimeNs),
      isVolumeRoot: false,
    },
    { dev: recParts.dev, ino: recParts.ino },
    { platform },
  );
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

  private findPendingExecution(resource: string): string | undefined {
    const exact = this.db.prepare('SELECT execution FROM history_write WHERE resource = ?').get(resource) as
      { execution: string } | undefined;
    if (exact) return exact.execution;
    if (process.platform === 'win32' || !resource.startsWith('["directory",')) return undefined;
    const rows = this.db.prepare('SELECT resource, execution FROM history_write WHERE resource LIKE ?')
      .all('["directory",%') as Array<{ resource: string; execution: string }>;
    for (const row of rows) {
      if (samePersistedHistoryResource(resource, row.resource)) return row.execution;
    }
    return undefined;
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
        if (this.findPendingExecution(resource) !== undefined) {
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
    return this.findPendingExecution(resource);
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
