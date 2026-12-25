import type Database from 'better-sqlite3';
import { createLogger } from '../logger';
import { getDrizzleDir } from './migrate';
import {
  type DriftEntry,
  type DriftReport,
  type DriftStatus,
  detectSchemaDriftInDir,
} from './schemaDriftCore';

const log = createLogger('schema-drift-detector');

export type { DriftEntry, DriftReport, DriftStatus };

export function detectSchemaDrift(db: Database.Database): DriftReport {
  let drizzleDir: string;
  try {
    drizzleDir = getDrizzleDir();
  } catch (err) {
    log.warn(
      JSON.stringify({
        event: 'schema-drift-detector.resolveDirFailed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return { status: 'unknown', entries: [] };
  }

  return detectSchemaDriftInDir(db, drizzleDir, (warning) => {
    if (warning.kind === 'queryFailed') {
      log.warn(
        JSON.stringify({
          event: 'schema-drift-detector.queryFailed',
          error: warning.error instanceof Error ? warning.error.message : String(warning.error),
        }),
      );
      return;
    }
    log.warn(
      JSON.stringify({
        event: 'schema-drift-detector.hashFailed',
        fileName: warning.fileName,
        error: warning.error instanceof Error ? warning.error.message : String(warning.error),
      }),
    );
  });
}
