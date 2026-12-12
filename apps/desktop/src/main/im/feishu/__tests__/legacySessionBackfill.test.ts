import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { describe, expect, it, vi } from 'vitest';

import { sessions } from '../../../localDb/schema';
import { backfillPersonalFeishuSessions } from '../legacySessionBackfill';

function createTableSql(): string {
  const config = getTableConfig(sessions);
  const cols = config.columns.map((col) => {
    const parts = [`"${col.name}"`, col.getSQLType()];
    if (col.primary) parts.push('PRIMARY KEY');
    if (col.notNull) parts.push('NOT NULL');
    const dflt = col.default;
    if (dflt !== undefined && typeof dflt !== 'object') {
      parts.push(`DEFAULT ${typeof dflt === 'string' ? `'${dflt}'` : Number(dflt)}`);
    }
    return parts.join(' ');
  });
  return `CREATE TABLE "${config.name}" (${cols.join(', ')})`;
}

describe('backfillPersonalFeishuSessions', () => {
  it('补写个人飞书会话的分组与旧标题, 不动官方飞书 hook 任务与已切进项目的会话', async () => {
    const raw = new Database(':memory:');
    raw.exec(createTableSql());
    const db = drizzle(raw);
    const managedDir = '/data/owners/o1/im-working-dir/cli_personal_bot';
    const row = (
      id: string,
      title: string,
      feishuBotAppId: string | null,
      workingDir: string,
    ) =>
      ({
        id,
        title,
        status: 'active',
        agentKind: 'cc',
        model: 'm',
        permissionMode: 'auto',
        workingDir,
        workspaceKind: 'project',
        source: 'feishu',
        feishuBotAppId,
        createdAt: 1,
        updatedAt: 1,
      }) as typeof sessions.$inferInsert;
    await db.insert(sessions).values([
      row('personal', '飞书 · 567890', 'cli_personal_bot', managedDir),
      row('personal-in-project', '[飞书·DM] 123456', 'cli_personal_bot', '/code/my-project'),
      row('personal-lookalike', '[飞书·DM] 222222', 'cli_personal_bot', '/code/im-working-dir/cliXpersonal_bot'),
      row('official', '飞书 · 周报整理', null, '/code/my-project'),
    ]);

    const warn = vi.fn();
    await backfillPersonalFeishuSessions(db, { warn });

    const rows = Object.fromEntries(
      (await db.select().from(sessions)).map((r) => [r.id, r]),
    );
    expect(rows.personal).toMatchObject({ workspaceKind: 'dialogue', title: '[飞书·DM] 567890', updatedAt: 1 });
    expect(rows['personal-in-project']).toMatchObject({ workspaceKind: 'project', updatedAt: 1 });
    expect(rows['personal-lookalike']).toMatchObject({ workspaceKind: 'project', updatedAt: 1 });
    expect(rows.official).toMatchObject({ workspaceKind: 'project', title: '飞书 · 周报整理', updatedAt: 1 });
    expect(warn).not.toHaveBeenCalled();
  });
});
