import type Database from 'better-sqlite3';

export function carryForwardSkillUsageSources(
  db: Database.Database,
  fromVersion: string,
  toVersion: string,
  rawFilePaths: readonly string[],
): void {
  db.transaction(() => {
    for (const table of ['skill_usage_exposures', 'skill_usage_sources']) {
      db.prepare(`
        UPDATE ${table}
        SET analyzer_version = ?
        WHERE analyzer_version = ?
          AND raw_file_path IN (SELECT CAST(value AS TEXT) FROM json_each(?))
      `).run(toVersion, fromVersion, JSON.stringify(rawFilePaths));
    }
  })();
}
