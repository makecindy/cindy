import type Database from 'better-sqlite3';

export function registerUnicodeLower(db: Database.Database): void {
  db.function('cindy_unicode_lower', { deterministic: true }, (value: unknown) =>
    typeof value === 'string' ? value.toLowerCase() : null);
}
