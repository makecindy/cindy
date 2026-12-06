/**
 * 测试价值：
 * - 生产入口与可观察结果：经 `readSessionSenderMessageAnchor` / `resolveSenderMessageAnchor` /
 *   `isVisibleSenderAnchorRow`（Desktop 主进程与 Node Host 共用的来源锚点解析器）验证：
 *   1) 显式锚点（如 `/review` 卡片或远端 Worker inputClientId）直接生效且清洗非法值；
 *   2) 活跃输入 / 重试来源若为隐藏行（合成触发、自动续跑、异步提问回执、伙伴内部协调、子 Agent 行）
 *      会被跳过并回退到最近的可见用户/助手消息，确保点击来源总能滚动并高亮；
 *   3) 遵循 `sessions.clearedAt` 与 `messages.rewindAt`，不指向已清空或已回退的历史消息。
 * - 规则依据：docs/product-rules/message-source.md「来源对话段定位（2026-12-05）」。
 * - 最小失败输入：内存 SQLite 会话表与消息表，含隐藏合成触发、清空/回退边界与正常可见消息。tier: unit。
 */

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig, type AnySQLiteTable } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX } from '@cindy/maker-shared/interaction';
import {
  REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX,
  UI_ACTION_TRIGGER_PREFIX,
} from '@cindy/maker-shared/synthetic-trigger';

import * as schema from '../../localDb/schema.js';
import {
  isVisibleSenderAnchorRow,
  readSessionSenderMessageAnchor,
  setSessionSenderAnchorCandidateReader,
} from '../senderMessageAnchor.js';

const { messages, sessions } = schema;

function createSqliteTableFromDrizzle(db: Database.Database, table: AnySQLiteTable): void {
  const config = getTableConfig(table);
  const cols = config.columns.map((col) => {
    const parts = [`"${col.name}"`, col.getSQLType()];
    if (col.primary) parts.push('PRIMARY KEY');
    return parts.join(' ');
  });
  db.exec(`CREATE TABLE "${config.name}" (${cols.join(', ')})`);
}

describe('senderMessageAnchor', () => {
  let sqlite: Database.Database;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let seq = 0;

  function insertSession(id: string, clearedAt: number | null = null): void {
    db.insert(sessions)
      .values({
        id,
        title: id,
        model: 'claude-sonnet-4-6',
        workingDir: '/repo',
        status: 'active',
        createdAt: 1_000,
        updatedAt: 1_000,
        clearedAt,
      })
      .run();
  }

  function insertMessage(opts: {
    sessionId: string;
    clientId: string;
    role: 'user' | 'assistant';
    content: string;
    agentMeta?: Record<string, unknown> | null;
    createdAt?: number;
    rewindAt?: number | null;
  }): void {
    seq += 1;
    db.insert(messages)
      .values({
        id: `row-${seq}`,
        sessionId: opts.sessionId,
        clientId: opts.clientId,
        role: opts.role,
        content: opts.content,
        agentMeta: opts.agentMeta ? JSON.stringify(opts.agentMeta) : null,
        createdAt: opts.createdAt ?? 1_000 + seq * 10,
        rewindAt: opts.rewindAt ?? null,
      })
      .run();
  }

  beforeEach(() => {
    seq = 0;
    sqlite = new Database(':memory:');
    createSqliteTableFromDrizzle(sqlite, sessions);
    createSqliteTableFromDrizzle(sqlite, messages);
    db = drizzle(sqlite, { schema });
    setSessionSenderAnchorCandidateReader(null);
  });

  afterEach(() => {
    setSessionSenderAnchorCandidateReader(null);
    sqlite.close();
  });

  it('filters hidden synthetic, auto-resume, answered async-question, coordination, private, and subagent rows', () => {
    expect(isVisibleSenderAnchorRow({
      clientId: 'u-normal', role: 'user', content: '请帮我查一下', agentMeta: null,
    })).toBe(true);
    expect(isVisibleSenderAnchorRow({
      clientId: 'a-card', role: 'assistant', content: '', agentMeta: { systemCardType: 'review-card' },
    })).toBe(true);
    expect(isVisibleSenderAnchorRow({
      clientId: 'u-trigger', role: 'user', content: `${UI_ACTION_TRIGGER_PREFIX} continue`, agentMeta: null,
    })).toBe(false);
    expect(isVisibleSenderAnchorRow({
      clientId: 'u-json-trigger', role: 'user', content: JSON.stringify({ text: `${UI_ACTION_TRIGGER_PREFIX} retry` }), agentMeta: null,
    })).toBe(false);
    expect(isVisibleSenderAnchorRow({
      clientId: 'u-auto', role: 'user', content: '继续', agentMeta: { autoResume: true },
    })).toBe(false);
    expect(isVisibleSenderAnchorRow({
      clientId: 'u-coord', role: 'user', content: 'internal', agentMeta: { botTaskCoordinationInput: true },
    })).toBe(false);
    expect(isVisibleSenderAnchorRow({
      clientId: `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}req-1`, role: 'user', content: 'yes', agentMeta: null,
    })).toBe(false);
    expect(isVisibleSenderAnchorRow({
      clientId: `${REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX}bg-1`, role: 'user', content: 'exited', agentMeta: null,
    })).toBe(false);
    expect(isVisibleSenderAnchorRow({
      clientId: 'u-sub', role: 'user', content: 'subagent prompt', agentMeta: { parentUuid: 'tool-1' },
    })).toBe(false);
    expect(isVisibleSenderAnchorRow({
      clientId: 'a-priv', role: 'assistant', content: 'private', agentMeta: { botPrivateReply: true },
    })).toBe(false);
    expect(isVisibleSenderAnchorRow({
      clientId: 'a-empty', role: 'assistant', content: '   ', agentMeta: null,
    })).toBe(false);
  });

  it('returns explicit sanitized anchors immediately without requiring a local DB match', async () => {
    await expect(
      readSessionSenderMessageAnchor(db, 'missing-session', { explicitClientId: '  remote-turn-9  ' }),
    ).resolves.toBe('remote-turn-9');
    await expect(
      readSessionSenderMessageAnchor(db, 'missing-session', { explicitClientId: 'invalid id' }),
    ).resolves.toBeUndefined();
  });

  it('prefers visible live candidate, skips hidden candidate to retry source, and falls back to newest visible user/assistant', async () => {
    insertSession('s-1');
    insertMessage({ sessionId: 's-1', clientId: 'u-1', role: 'user', content: '先排查构建失败', createdAt: 2_000 });
    insertMessage({ sessionId: 's-1', clientId: 'a-1', role: 'assistant', content: '正在排查', createdAt: 2_100 });
    insertMessage({
      sessionId: 's-1',
      clientId: 'u-hidden',
      role: 'user',
      content: `${UI_ACTION_TRIGGER_PREFIX} retry`,
      createdAt: 2_200,
    });
    insertMessage({ sessionId: 's-1', clientId: 'u-2', role: 'user', content: '把结论发给前端任务', createdAt: 2_300 });

    // Live reader prefers the active visible candidate over the newest DB row (e.g. steering/turn input).
    setSessionSenderAnchorCandidateReader((sid) => (sid === 's-1' ? ['u-hidden', 'u-1'] : []));
    await expect(readSessionSenderMessageAnchor(db, 's-1')).resolves.toBe('u-1');

    // When all candidates are hidden or absent, falls back to newest visible user row (skipping u-hidden).
    setSessionSenderAnchorCandidateReader(() => ['u-hidden', 'missing-id']);
    await expect(readSessionSenderMessageAnchor(db, 's-1')).resolves.toBe('u-2');

    // Assistant fallback when a session only has visible assistant messages (e.g. system card / reply).
    insertSession('s-assistant-only');
    insertMessage({
      sessionId: 's-assistant-only',
      clientId: 'a-visible',
      role: 'assistant',
      content: '已汇报结论',
      createdAt: 3_000,
    });
    await expect(readSessionSenderMessageAnchor(db, 's-assistant-only')).resolves.toBe('a-visible');
  });

  it('respects sessions.clearedAt and messages.rewindAt boundaries', async () => {
    insertSession('s-cleared', 5_000);
    insertMessage({ sessionId: 's-cleared', clientId: 'u-old', role: 'user', content: '清空前', createdAt: 4_000 });
    insertMessage({
      sessionId: 's-cleared',
      clientId: 'u-rewound',
      role: 'user',
      content: '已回退',
      createdAt: 6_000,
      rewindAt: 6_100,
    });
    insertMessage({ sessionId: 's-cleared', clientId: 'u-live', role: 'user', content: '清空后的新对话', createdAt: 7_000 });

    await expect(
      readSessionSenderMessageAnchor(db, 's-cleared', { candidateClientIds: ['u-old', 'u-rewound'] }),
    ).resolves.toBe('u-live');
  });

  it('anchors a captured retry only to a visible message from the same turn', async () => {
    insertSession('worker');
    insertMessage({ sessionId: 'worker', clientId: 'original', role: 'user', content: 'Run tests', rewindAt: 2_000 });
    insertMessage({ sessionId: 'worker', clientId: 'retry', role: 'user', content: 'Run tests' });
    insertMessage({ sessionId: 'worker', clientId: 'next-turn', role: 'user', content: 'Different assignment' });
    setSessionSenderAnchorCandidateReader(() => ['next-turn']);

    await expect(readSessionSenderMessageAnchor(db, 'worker', {
      candidateClientIds: ['original', 'retry'], capturedTurnOnly: true,
    })).resolves.toBe('retry');
    await expect(readSessionSenderMessageAnchor(db, 'worker', {
      candidateClientIds: ['original'], capturedTurnOnly: true,
    })).resolves.toBeUndefined();
  });
});
