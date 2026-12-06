import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runMigrationReplay } from '../migrationRunner';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

// Migration companion scripts intentionally use CommonJS so the runtime loader can replay them.
const { default: migration0085 } = (await import(
  '../../../../drizzle/scripts/0085_skinny_iron_man'
)) as { default: { run(db: Database.Database): void } };

function setupDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE daily_spend (
      day TEXT NOT NULL,
      cost_usd REAL NOT NULL DEFAULT 0,
      cost_amount REAL NOT NULL DEFAULT 0,
      cost_currency TEXT NOT NULL DEFAULT 'USD',
      cost_is_approximate INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, cost_currency)
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY NOT NULL,
      created_at INTEGER,
      rewind_at INTEGER,
      agent_meta TEXT
    );
  `);
  return db;
}

function dayTs(day: string, hour: number): number {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(year, month - 1, date, hour, 0, 0, 0).getTime();
}

function insertMessage(
  db: Database.Database,
  id: string,
  ts: number,
  turnCost: unknown,
  rewindAt: number | null = null,
): void {
  db.prepare('INSERT INTO messages (id, created_at, rewind_at, agent_meta) VALUES (?, ?, ?, ?)').run(
    id,
    ts,
    rewindAt,
    JSON.stringify({ turnCost }),
  );
}

const usd = (amount: number) => ({
  amount,
  currency: 'USD',
  approximate: false,
  kind: 'actual-cost',
});

const cny = (amount: number) => ({
  amount,
  currency: 'CNY',
  approximate: false,
  kind: 'actual-cost',
});

function spendRows(db: Database.Database): Array<Record<string, unknown>> {
  return db
    .prepare('SELECT day, cost_currency, cost_amount FROM daily_spend ORDER BY day, cost_currency')
    .all() as Array<Record<string, unknown>>;
}

describe('0085 daily_spend rebuild from message ledger', () => {
  it('restores a day total that the old single-row schema had overwritten', () => {
    // 复现真实事故:当天先累计了 CNY,账本币种翻成 USD 后旧写入路径用新金额覆盖整行,
    // 149.13 永久消失、只剩 15.44。消息级 turnCost 从未丢过,据此重建。
    const db = setupDb();
    db.prepare(
      `INSERT INTO daily_spend (day, cost_amount, cost_currency, updated_at) VALUES (?, ?, ?, ?)`,
    ).run('2026-07-31', 15.44, 'USD', 1);

    insertMessage(db, 'm1', dayTs('2026-07-31', 9), cny(100));
    insertMessage(db, 'm2', dayTs('2026-07-31', 10), cny(49.13));
    insertMessage(db, 'm3', dayTs('2026-07-31', 20), usd(15.44));

    migration0085.run(db);

    expect(spendRows(db)).toEqual([
      { day: '2026-07-31', cost_currency: 'CNY', cost_amount: 149.13 },
      { day: '2026-07-31', cost_currency: 'USD', cost_amount: 15.44 },
    ]);
  });

  it('never lowers an existing total', () => {
    // 有些费用不挂在消息上(scheduler 直接归因、历史 legacy 列),重建拿不到它们。
    // 单调不减:重建只补齐被覆盖掉的部分,不会因为消息侧看不见就抹掉已记的账。
    const db = setupDb();
    db.prepare(
      `INSERT INTO daily_spend (day, cost_amount, cost_currency, updated_at) VALUES (?, ?, ?, ?)`,
    ).run('2026-07-30', 500, 'USD', 1);
    insertMessage(db, 'm1', dayTs('2026-07-30', 9), usd(12));

    migration0085.run(db);

    expect(spendRows(db)).toEqual([
      { day: '2026-07-30', cost_currency: 'USD', cost_amount: 500 },
    ]);
  });

  it('skips rewound messages', () => {
    const db = setupDb();
    insertMessage(db, 'm1', dayTs('2026-07-29', 9), usd(10));
    insertMessage(db, 'm2', dayTs('2026-07-29', 10), usd(99), 123);

    migration0085.run(db);

    expect(spendRows(db)).toEqual([
      { day: '2026-07-29', cost_currency: 'USD', cost_amount: 10 },
    ]);
  });

  it('is idempotent', () => {
    const db = setupDb();
    insertMessage(db, 'm1', dayTs('2026-07-28', 9), usd(3));
    insertMessage(db, 'm2', dayTs('2026-07-28', 11), usd(4));

    migration0085.run(db);
    const first = spendRows(db);
    migration0085.run(db);

    expect(spendRows(db)).toEqual(first);
    expect(first).toEqual([{ day: '2026-07-28', cost_currency: 'USD', cost_amount: 7 }]);
  });

  it('ignores malformed or zero money without throwing', () => {
    const db = setupDb();
    insertMessage(db, 'm1', dayTs('2026-07-27', 9), { amount: 0, currency: 'USD' });
    insertMessage(db, 'm2', dayTs('2026-07-27', 10), { amount: 'nope', currency: 'USD' });
    insertMessage(db, 'm3', dayTs('2026-07-27', 11), { amount: 5, currency: 'JPY' });
    insertMessage(db, 'm4', dayTs('2026-07-27', 12), usd(2));
    db.prepare('INSERT INTO messages (id, created_at, agent_meta) VALUES (?, ?, ?)').run(
      'm5',
      dayTs('2026-07-27', 13),
      '{"turnCost": not json',
    );

    expect(() => migration0085.run(db)).not.toThrow();
    expect(spendRows(db)).toEqual([
      { day: '2026-07-27', cost_currency: 'USD', cost_amount: 2 },
    ]);
  });

  it('does nothing when the messages table has no cost data', () => {
    const db = setupDb();
    db.prepare(
      `INSERT INTO daily_spend (day, cost_amount, cost_currency, updated_at) VALUES (?, ?, ?, ?)`,
    ).run('2026-07-26', 42, 'USD', 1);

    migration0085.run(db);

    expect(spendRows(db)).toEqual([
      { day: '2026-07-26', cost_currency: 'USD', cost_amount: 42 },
    ]);
  });
});

// Migration tier. Only the runner executes the frozen SQL and companion together.
// A pre-0085 daily payment can be smaller than the subscription estimate alone.
it('preserves paid spend across an interrupted upgrade and excludes only subscription value', () => {
  const db = new Database(':memory:');
  const dir = mkdtempSync(path.join(tmpdir(), 'cindy-0085-'));
  try {
    const name = '0085_skinny_iron_man';
    const source = path.resolve(__dirname, '../../../../drizzle');
    mkdirSync(path.join(dir, 'scripts'));
    for (const file of [name + '.sql', 'scripts/' + name + '.ts']) {
      copyFileSync(path.join(source, file), path.join(dir, file));
    }
    db.exec(`
      CREATE TABLE migration_meta(key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO migration_meta VALUES ('schema_version', '84');
      CREATE TABLE daily_spend(day TEXT PRIMARY KEY, cost_usd REAL DEFAULT 0,
        cost_amount REAL DEFAULT 0, cost_currency TEXT, cost_is_approximate INTEGER DEFAULT 0,
        updated_at INTEGER);
      INSERT INTO daily_spend VALUES ('2026-07-31', 0, 8, 'CNY', 1, 1);
      CREATE TABLE messages(id TEXT PRIMARY KEY, created_at INTEGER, rewind_at INTEGER, agent_meta TEXT);
    `);
    const ts = dayTs('2026-07-31', 12);
    insertMessage(db, 'subscription', ts, { ...cny(10), approximate: true, kind: 'value-estimate' });
    insertMessage(db, 'only-estimate', dayTs('2026-07-30', 12), {
      ...cny(10), approximate: true, kind: 'value-estimate',
    });
    insertMessage(db, 'api', ts, { ...usd(3), approximate: true });
    insertMessage(db, 'legacy', ts, { amount: 2, currency: 'USD' });
    const replay = () => runMigrationReplay(db, { drizzleDir: dir, scriptLoader: () => migration0085 });
    db.exec(`CREATE TEMP TRIGGER interrupt BEFORE UPDATE ON migration_meta
      BEGIN SELECT RAISE(ABORT, 'interrupt upgrade'); END`);
    expect(replay).toThrow('interrupt upgrade');
    expect(spendRows(db)).toEqual([{ day: '2026-07-31', cost_currency: 'CNY', cost_amount: 8 }]);
    db.exec('DROP TRIGGER interrupt');
    expect(replay().finalVersion).toBe(85);
    expect(replay().applied).toHaveLength(0);
    expect(spendRows(db)).toEqual([
      { day: '2026-07-31', cost_currency: 'CNY', cost_amount: 8 },
      { day: '2026-07-31', cost_currency: 'USD', cost_amount: 5 },
    ]);
    expect(db.prepare('SELECT COUNT(*) FROM messages').pluck().get()).toBe(4);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
