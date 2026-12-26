import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import * as schema from '../../localDb/schema.js';
import { readSessionDelegationDepth } from '../sessionDelegationDepthCore.js';

function createTestDb() {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY NOT NULL,
      created_by_session TEXT
    );
  `);
  const db = drizzle(sqlite, { schema });
  const insert = sqlite.prepare('INSERT INTO sessions (id, created_by_session) VALUES (?, ?)');
  return {
    sqlite,
    client: { drizzle: db },
    insertRow(id: string, createdBySession: Record<string, unknown> | string | null) {
      const value =
        createdBySession === null
          ? null
          : typeof createdBySession === 'string'
            ? createdBySession
            : JSON.stringify(createdBySession);
      insert.run(id, value);
    },
  };
}

describe('readSessionDelegationDepth', () => {
  const openDbs: Database.Database[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
  });

  it('measures local ancestor chain depth up to maxHops using indexed primary-key lookup', async () => {
    const testDb = createTestDb();
    openDbs.push(testDb.sqlite);
    testDb.insertRow('s0', null);
    testDb.insertRow('s1', { kind: 'session', sessionId: 's0' });
    testDb.insertRow('s2', { kind: 'session', sessionId: 's1' });
    testDb.insertRow('s3', { kind: 'session', sessionId: 's2' });
    testDb.insertRow('s4', { kind: 'session', sessionId: 's3' });
    testDb.insertRow('s5', { kind: 'session', sessionId: 's4' });

    const plan = testDb.sqlite
      .prepare('EXPLAIN QUERY PLAN SELECT created_by_session FROM sessions WHERE id = ? LIMIT 1')
      .all('s4') as Array<{ detail: string }>;
    expect(plan.some((row) => /USING INDEX|USING PRIMARY KEY/i.test(row.detail))).toBe(true);
    expect(plan.some((row) => /^SCAN /i.test(row.detail))).toBe(false);

    expect(await readSessionDelegationDepth(testDb.client, 's0', 4)).toBe(0);
    expect(await readSessionDelegationDepth(testDb.client, 's1', 4)).toBe(1);
    expect(await readSessionDelegationDepth(testDb.client, 's3', 4)).toBe(3);
    expect(await readSessionDelegationDepth(testDb.client, 's4', 4)).toBe(4);
    expect(await readSessionDelegationDepth(testDb.client, 's5', 4)).toBe(4);
    expect(await readSessionDelegationDepth(testDb.client, 'missing', 4)).toBe(0);
    expect(await readSessionDelegationDepth(null, 's4', 4)).toBe(0);
  });

  it('terminates cleanly on cycles, remote origins, and malformed JSON', async () => {
    const testDb = createTestDb();
    openDbs.push(testDb.sqlite);
    testDb.insertRow('cyc-a', { kind: 'session', sessionId: 'cyc-b' });
    testDb.insertRow('cyc-b', { kind: 'session', sessionId: 'cyc-a' });
    testDb.insertRow('remote-parent', { kind: 'session', sessionId: 'dev-1::remote-root', deviceId: 'dev-1' });
    testDb.insertRow('child-of-remote', { kind: 'session', sessionId: 'remote-parent' });
    testDb.insertRow('bad-json', '{not-json');

    expect(await readSessionDelegationDepth(testDb.client, 'cyc-a', 10)).toBe(2);
    expect(await readSessionDelegationDepth(testDb.client, 'child-of-remote', 10)).toBe(2);
    expect(await readSessionDelegationDepth(testDb.client, 'bad-json', 10)).toBe(0);
  });
});
