/**
 * agentSwitchBoundary.test.ts
 * ---------------------------------------------------------------------------
 * 单元测试「位置提示行不是引擎切换边界」的两条判定:
 *   - SQL 片段(NOT_POSITION_HINT_SQL):真实 SQLite 上按 role 过滤边界行,
 *     位置提示行(switchReason='start-failed')被排除,真正的边界行照旧命中;
 *   - 行扫描判定(isPositionHintContent):同一份 content 的两种读法口径一致。
 *
 * 业务背景:供应商组换机后那一台没启动成功时补的「这一轮实际跑在哪」是位置提示行,
 * 不是引擎切换边界,跨过它复制历史不会混引擎,不该拦住回退/分叉/停泊绑定。
 *
 * tier:unit(独立内存 SQLite + 纯函数,不碰真实数据库与进程)。
 */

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
      // 位置提示行被排除；真正的边界行和解析不出来的行都保守地留着。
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
