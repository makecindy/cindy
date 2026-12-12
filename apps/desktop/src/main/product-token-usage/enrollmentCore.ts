import { createHash, randomBytes } from 'node:crypto';
import type { DbClient } from '../localDb/client/DbClient.js';
import { newGrant, readLedger, type Grant } from './ledger.js';

export interface TokenEnrollment {
  legacy: Grant;
  account: Grant & { startsAt: number; choices: Record<string, string[]> };
}

export const reportingWindowId = (secret: string) => createHash('sha256').update(secret).digest('hex');

export async function enrollTokenReporting(db: Pick<DbClient, 'exec' | 'query'>, check: () => void): Promise<TokenEnrollment> {
  const startsAt = Date.now();
  const start = new Date(startsAt).toISOString().slice(0, 10);
  const generation = randomBytes(32).toString('hex');
  const window = reportingWindowId(generation);
  check();
  await db.exec(
    `INSERT INTO token_reporting_window(id,generation,day,starts_at) VALUES(1,?,?,?)
    ON CONFLICT(id) DO UPDATE SET generation=excluded.generation,day=excluded.day,starts_at=excluded.starts_at`,
    [window, start, startsAt], check,
  );
  check();
  await db.exec(
    `DELETE FROM token_reporting_first_day WHERE generation<>? AND
    EXISTS (SELECT 1 FROM token_reporting_window WHERE id=1 AND generation=?)`,
    [window, window], check,
  );
  check();
  const rows = await readLedger(db, start);
  check();
  return { legacy: newGrant(randomBytes(32).toString('hex'), start, rows),
    account: { ...newGrant(generation, start, []), startsAt, choices: {} } };
}
