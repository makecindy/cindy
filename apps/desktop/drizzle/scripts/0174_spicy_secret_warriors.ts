import type Database from 'better-sqlite3';

function tableExists(db: Database.Database, tableName: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName),
  );
}

function columnNames(db: Database.Database, tableName: string): Set<string> {
  return new Set(
    db
      .prepare(`PRAGMA table_info('${tableName}')`)
      .all()
      .map((row) => String((row as { name: unknown }).name)),
  );
}

function run(db: Database.Database): void {
  if (!tableExists(db, 'orca_teams')) return;
  if (!columnNames(db, 'orca_teams').has('worker_permission_mode')) {
    db.exec('ALTER TABLE orca_teams ADD COLUMN worker_permission_mode text');
  }
}

module.exports = { run };
