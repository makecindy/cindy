import type Database from 'better-sqlite3';

import type { DriftEntry, DriftReport } from './schemaDriftCore';

interface KnownEquivalentMigrationHash {
  seq: number;
  fileName: string;
  from: string;
  to: string;
}

const KNOWN_EQUIVALENT_MIGRATION_HASHES: readonly KnownEquivalentMigrationHash[] = [
  {
    seq: 67,
    fileName: '0067_freezing_molecule_man.sql',
    from: '5f7a4e6b5fa4ac55299acab47e9d085eeabfc488e642a9c0af7e4c20c9b9e02f',
    to: '71a1a1f0c17cb33012d1f6f30c471708772bbe77418aa9bf2ef096e74953a06e',
  },
];

export interface ReconciledMigrationHash {
  seq: number;
  fileName: string;
  from: string;
  to: string;
}

export interface MigrationHashReconcileFailure {
  entry: DriftEntry;
  error: unknown;
}

export interface MigrationHashReconcileResult {
  report: DriftReport;
  reconciled: ReconciledMigrationHash[];
  failures: MigrationHashReconcileFailure[];
}

export function reconcileKnownEquivalentMigrationHashes(
  db: Database.Database,
  report: DriftReport,
): MigrationHashReconcileResult {
  if (report.status !== 'drifted') {
    return { report, reconciled: [], failures: [] };
  }

  const remaining: DriftEntry[] = [];
  const reconciled: ReconciledMigrationHash[] = [];
  const failures: MigrationHashReconcileFailure[] = [];
  let update: Database.Statement;
  try {
    update = db.prepare(
      `UPDATE migration_history
       SET content_hash = ?
       WHERE seq = ? AND file_name = ? AND content_hash = ?`,
    );
  } catch (error) {
    return {
      report,
      reconciled,
      failures: report.entries.map((entry) => ({ entry, error })),
    };
  }

  for (const entry of report.entries) {
    const known = KNOWN_EQUIVALENT_MIGRATION_HASHES.find(
      (candidate) =>
        candidate.seq === entry.seq &&
        candidate.fileName === entry.fileName &&
        candidate.from === entry.recordedHash &&
        candidate.to === entry.currentHash,
    );
    if (!known) {
      remaining.push(entry);
      continue;
    }

    try {
      const result = update.run(known.to, known.seq, known.fileName, known.from);
      if (result.changes !== 1) {
        remaining.push(entry);
        failures.push({
          entry,
          error: new Error('migration_history changed before compatibility update'),
        });
        continue;
      }
      reconciled.push({
        seq: known.seq,
        fileName: known.fileName,
        from: known.from,
        to: known.to,
      });
    } catch (error) {
      remaining.push(entry);
      failures.push({ entry, error });
    }
  }

  return {
    report:
      remaining.length > 0
        ? { status: 'drifted', entries: remaining }
        : { status: 'clean', entries: [] },
    reconciled,
    failures,
  };
}
