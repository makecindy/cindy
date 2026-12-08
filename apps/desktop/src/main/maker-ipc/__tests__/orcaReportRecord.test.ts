import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, expect, it } from 'vitest';

import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import * as schema from '../../localDb/schema.js';
import { readOrcaReportRecord } from '../orcaReportRecord.js';

let client: DbClient | null = null;
let raw: Database.Database | null = null;

afterEach(() => {
  if (client) clearCurrentDbClient(client);
  raw?.close();
  client = null;
  raw = null;
});

const REPORT = `${'中'.repeat(16_000)}结`;

function seed() {
  raw = new Database(':memory:');
  raw.exec(`CREATE TABLE messages (
    id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL,
    content TEXT NOT NULL, agent_meta TEXT, created_at INTEGER NOT NULL, rewind_at INTEGER)`);
  const insert = raw.prepare('INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const orca = (source: 'worker' | 'lead', content: string) => JSON.stringify({ orcaSource: source, content });
  const meta = (displayText: string, senderLabel = 'Backend') =>
    JSON.stringify({ origin: { kind: 'orca', senderLabel, displayText } });
  insert.run('m1', 'report-1', 'lead', 'user', orca('worker', REPORT), meta(REPORT), 100, null);
  insert.run('m2', 'assign-1', 'lead', 'user', orca('lead', '去修登录页'), meta('去修登录页', 'Lead'), 101, null);
  insert.run('m3', 'plain-1', 'lead', 'user', JSON.stringify({ text: '用户的话' }), null, 102, null);
  insert.run('m4', 'report-2', 'other-lead', 'user', orca('worker', '别队的回报'), meta('别队的回报'), 103, null);
  insert.run('m5', 'report-rewound', 'lead', 'user', orca('worker', '已被回退的回报'), meta('已被回退的回报'), 104, 200);
  client = { drizzle: drizzle(raw, { schema }), userId: 'u' } as unknown as DbClient;
  setCurrentDbClient(client, 'u');
}

it('pages one Worker report of the owning Lead by its report_id', async () => {
  seed();
  const first = await readOrcaReportRecord({ leadSessionId: 'lead', reportId: 'report-1' });
  expect(first).toMatchObject({ report_id: 'report-1', from: 'Backend', created_at_ms: 100, total_chars: 16_001, offset: 0, next_offset: 16_000 });
  expect(Array.from(first!.text)).toHaveLength(16_000);
  const second = await readOrcaReportRecord({ leadSessionId: 'lead', reportId: 'report-1', offset: first!.next_offset! });
  expect(second).toMatchObject({ offset: 16_000, text: '结', next_offset: null });
});

it('reads nothing outside the Lead’s own active Worker reports including rewound messages', async () => {
  seed();
  for (const [leadSessionId, reportId] of [
    ['lead', 'assign-1'],
    ['lead', 'plain-1'],
    ['lead', 'report-2'],
    ['other-lead', 'report-1'],
    ['lead', 'report-rewound'],
    ['lead', ' '],
  ]) {
    expect(await readOrcaReportRecord({ leadSessionId: leadSessionId!, reportId: reportId! })).toBeNull();
  }
});
