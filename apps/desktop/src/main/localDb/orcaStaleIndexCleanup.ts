import type Database from 'better-sqlite3';

import { createLogger } from '../logger';

const log = createLogger('orca-stale-index-cleanup');

const STALE_INDEX_NAME = 'uniq_orca_workflows_lead_session_id';
const MIN_SCHEMA_VERSION = 36;

export function hasStaleOrcaLeadIndex(db: Database.Database): boolean {
  try {
    const versionRow = db
      .prepare(`SELECT value FROM migration_meta WHERE key='schema_version'`)
      .get() as { value: string } | undefined;
    const version = versionRow ? parseInt(versionRow.value, 10) : -1;
    if (!Number.isFinite(version) || version < MIN_SCHEMA_VERSION) return false;
    return Boolean(
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type='index' AND name=?`).get(STALE_INDEX_NAME),
    );
  } catch {
    return true;
  }
}

export function cleanupStaleOrcaLeadIndex(db: Database.Database): void {
  try {
    const versionRow = db
      .prepare(`SELECT value FROM migration_meta WHERE key='schema_version'`)
      .get() as { value: string } | undefined;
    const version = versionRow ? parseInt(versionRow.value, 10) : -1;
    if (!Number.isFinite(version) || version < MIN_SCHEMA_VERSION) return;

    const indexRow = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type='index' AND name=?`)
      .get(STALE_INDEX_NAME);
    if (!indexRow) return;

    db.exec(`DROP INDEX IF EXISTS \`${STALE_INDEX_NAME}\``);
    log.warn(
      JSON.stringify({
        event: 'localDb.cleanup.staleOrcaLeadIndex.dropped',
        index: STALE_INDEX_NAME,
        reason:
          'index re-appeared after migration 0036; likely a stale worktree recreated it via schemaDriftRepair',
      }),
    );
  } catch (err) {
    log.warn(
      JSON.stringify({
        event: 'localDb.cleanup.staleOrcaLeadIndex.failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}
