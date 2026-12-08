import Database from 'better-sqlite3';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';

import { messages } from '../schema';
import * as schema from '../schema';
import { isPositionHintContent, NOT_POSITION_HINT_SQL } from '../agentSwitchBoundary';

function openMessagesDb() {
  const sqlite = new Database(':memory:');
  const config = getTableConfig(messages);
  sqlite.exec(`CREATE TABLE "${config.name}" (${config.columns.map(column =>
    `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`);
  const db = drizzle(sqlite, { schema });
  db.insert(messages).values([
    { id: 'hint', clientId: 'hint', sessionId: 's1', role: 'agent_switch',
      content: JSON.stringify({ fromAgentKind: 'codex', toAgentKind: 'codex', switchReason: 'start-failed' }),
      createdAt: 100 },
    { id: 'real', clientId: 'real', sessionId: 's1', role: 'agent_switch',
      content: JSON.stringify({ fromAgentKind: 'codex', toAgentKind: 'codex', handoff: '上一段交接' }),
      createdAt: 200 },
    { id: 'broken', clientId: 'broken', sessionId: 's1', role: 'agent_switch',
      content: 'not json', createdAt: 300 },
    { id: 'user', clientId: 'user', sessionId: 's1', role: 'user', content: '"hi"', createdAt: 400 },
  ]).run();
  return { sqlite, db };
}

describe('NOT_POSITION_HINT_SQL (位置提示行不是引擎切换边界)', () => {
  it('keeps real switch boundaries and drops the position hint row', () => {
    const { sqlite, db } = openMessagesDb();
    try {
      const rows = db
        .select({ id: messages.id })
        .from(messages)
        .where(and(
          eq(messages.sessionId, 's1'),
          eq(messages.role, 'agent_switch'),
          isNull(messages.rewindAt),
          sql.raw(NOT_POSITION_HINT_SQL),
        ))
        .all()
        .map(row => row.id);
      expect(rows).toEqual(['real', 'broken']);
    } finally {
      sqlite.close();
    }
  });
});

describe('isPositionHintContent (位置提示行判定)', () => {
  it('recognizes only the position hint row', () => {
    expect(isPositionHintContent(JSON.stringify({ switchReason: 'start-failed' }))).toBe(true);
    expect(isPositionHintContent(JSON.stringify({ switchReason: 'quota-rebalance' }))).toBe(false);
    expect(isPositionHintContent(JSON.stringify({ handoff: 'x' }))).toBe(false);
    expect(isPositionHintContent('not json')).toBe(false);
    expect(isPositionHintContent('"just a string"')).toBe(false);
  });
});
