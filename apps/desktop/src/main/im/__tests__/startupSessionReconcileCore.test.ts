import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { describe, expect, it, vi } from 'vitest';

import { sessions } from '../../localDb/schema';
import { discordWorkingDirectoryLeaf } from '../discord/adapterCore';
import {
  backfillDiscordDialogueWorkspaceKinds,
  reconcileOwnerScopedImWorkingDirsCore,
  type OwnerScopedImWorkingDirResolvers,
  type StartupReconcileDb,
} from '../startupSessionReconcileCore';
import { wechatManagedWorkingDirName } from '../wechat/channelSettings';

const DISCORD_CHANNEL_LANE = 'g/200000000000000001/300000000000000001';
const DISCORD_THREAD_LANE = `${DISCORD_CHANNEL_LANE}/400000000000000001`;

function createSessionsTableSql(): string {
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

function createTestDb() {
  const raw = new Database(':memory:');
  raw.exec(createSessionsTableSql());
  return { raw, db: drizzle(raw) };
}

function makeSessionRow(
  overrides: Omit<Partial<typeof sessions.$inferInsert>, 'id' | 'source' | 'createdAt' | 'updatedAt'> & {
    id: string;
    source: NonNullable<(typeof sessions.$inferInsert)['source']>;
  },
): typeof sessions.$inferInsert {
  return {
    title: overrides.id,
    status: 'active',
    agentKind: 'cc',
    model: 'm',
    permissionMode: 'auto',
    workingDir: '/projects/my-project',
    workspaceKind: 'project',
    ...overrides,
    id: overrides.id,
    source: overrides.source,
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeOwnerScopedResolvers(ownerRoot = '/data/owners/o1') {
  const feishu = vi.fn((botId: string) => `${ownerRoot}/im-working-dir/${botId}`);
  const discord = vi.fn(
    (botId: string, userId?: string) => `${ownerRoot}/im-working-dir/${discordWorkingDirectoryLeaf(botId, userId)}`,
  );
  const telegram = vi.fn((botId: string) => `${ownerRoot}/im-working-dir/telegram-${botId}`);
  const wechat = vi.fn((botId: string) => `${ownerRoot}/im-working-dir/${wechatManagedWorkingDirName(botId)}`);
  const resolvers: OwnerScopedImWorkingDirResolvers = { feishu, discord, telegram, wechat };
  return { resolvers, spies: { feishu, discord, telegram, wechat } };
}

describe('startupSessionReconcileCore', () => {
  it('preserves user project workingDir and workspaceKind across restart for all IM channels', async () => {
    const { raw, db } = createTestDb();
    try {
      const projectDir = '/projects/my-project';
      const winProjectDir = 'C:\\work\\my-project';
      const discordLookalikeDir = '/projects/im-working-dir/discord-dc_app1-project';
      const wechatLookalikeDir = '/projects/im-working-dir/wechat-wx_bot1-project';
      await db.insert(sessions).values([
        makeSessionRow({ id: 'feishu-proj', source: 'feishu', feishuBotAppId: 'cli_bot1', workingDir: projectDir }),
        makeSessionRow({ id: 'telegram-proj', source: 'telegram', imBotContextId: 'tg_bot1', workingDir: projectDir }),
        makeSessionRow({ id: 'discord-dm-proj', source: 'discord', imBotContextId: 'dc_app1', imUserId: '100001', workingDir: projectDir }),
        makeSessionRow({ id: 'discord-lane-proj', source: 'discord', imBotContextId: 'dc_app1', imUserId: DISCORD_CHANNEL_LANE, workingDir: projectDir }),
        makeSessionRow({ id: 'discord-win-proj', source: 'discord', imBotContextId: 'dc_app1', imUserId: '100001', workingDir: winProjectDir }),
        makeSessionRow({ id: 'discord-lookalike', source: 'discord', imBotContextId: 'dc_app1', imUserId: '100001', workingDir: discordLookalikeDir }),
        makeSessionRow({ id: 'discord-no-bot-proj', source: 'discord', imBotContextId: null, imUserId: null, workingDir: projectDir }),
        makeSessionRow({ id: 'discord-hook-proj', source: 'discord-hook', imBotContextId: 'dc_app1', workingDir: projectDir }),
        makeSessionRow({ id: 'wechat-proj', source: 'wechat', imBotContextId: 'wx_bot1', workingDir: projectDir }),
        makeSessionRow({ id: 'wechat-ext-proj', source: 'wechat', imBotContextId: 'wx_bot@im.bot', workingDir: projectDir }),
        makeSessionRow({ id: 'wechat-win-proj', source: 'wechat', imBotContextId: 'wx_bot1', workingDir: winProjectDir }),
        makeSessionRow({ id: 'wechat-lookalike', source: 'wechat', imBotContextId: 'wx_bot1', workingDir: wechatLookalikeDir }),
      ]);

      const { resolvers, spies } = makeOwnerScopedResolvers();
      const warn = vi.fn();

      await reconcileOwnerScopedImWorkingDirsCore(db, resolvers, { warn });
      await backfillDiscordDialogueWorkspaceKinds(db, { warn });

      const byId = Object.fromEntries((await db.select().from(sessions)).map((row) => [row.id, row]));
      expect(byId['feishu-proj']).toMatchObject({ workingDir: projectDir, workspaceKind: 'project' });
      expect(byId['telegram-proj']).toMatchObject({ workingDir: projectDir, workspaceKind: 'project' });
      expect(byId['discord-dm-proj']).toMatchObject({ workingDir: projectDir, workspaceKind: 'project' });
      expect(byId['discord-lane-proj']).toMatchObject({ workingDir: projectDir, workspaceKind: 'project' });
      expect(byId['discord-win-proj']).toMatchObject({ workingDir: winProjectDir, workspaceKind: 'project' });
      expect(byId['discord-lookalike']).toMatchObject({ workingDir: discordLookalikeDir, workspaceKind: 'project' });
      expect(byId['discord-no-bot-proj']).toMatchObject({ workingDir: projectDir, workspaceKind: 'project' });
      expect(byId['discord-hook-proj']).toMatchObject({ workingDir: projectDir, workspaceKind: 'project' });
      expect(byId['wechat-proj']).toMatchObject({ workingDir: projectDir, workspaceKind: 'project' });
      expect(byId['wechat-ext-proj']).toMatchObject({ workingDir: projectDir, workspaceKind: 'project' });
      expect(byId['wechat-win-proj']).toMatchObject({ workingDir: winProjectDir, workspaceKind: 'project' });
      expect(byId['wechat-lookalike']).toMatchObject({ workingDir: wechatLookalikeDir, workspaceKind: 'project' });
      expect(spies.feishu).not.toHaveBeenCalled();
      expect(spies.telegram).not.toHaveBeenCalled();
      expect(spies.discord).not.toHaveBeenCalled();
      expect(spies.wechat).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      raw.close();
    }
  });

  it('migrates legacy managed IM chat dirs including Windows paths and backfills managed Discord sessions to dialogue', async () => {
    const { raw, db } = createTestDb();
    try {
      const extBotId = 'wx_bot@im.bot';
      const extWechatLeaf = wechatManagedWorkingDirName(extBotId);
      const laneLeaf = discordWorkingDirectoryLeaf('dc_app1', DISCORD_CHANNEL_LANE);
      const threadLeaf = discordWorkingDirectoryLeaf('dc_app1', DISCORD_THREAD_LANE);

      await db.insert(sessions).values([
        makeSessionRow({
          id: 'feishu-legacy',
          source: 'feishu',
          feishuBotAppId: 'cli_bot1',
          workingDir: '/data/im-working-dir/cli_bot1',
          workspaceKind: 'dialogue',
        }),
        makeSessionRow({
          id: 'telegram-legacy-posix',
          source: 'telegram',
          imBotContextId: 'tg_bot1',
          workingDir: '/data/im-working-dir/telegram-tg_bot1',
          workspaceKind: 'dialogue',
        }),
        makeSessionRow({
          id: 'telegram-legacy-win',
          source: 'telegram',
          imBotContextId: 'tg_bot1',
          workingDir: 'C:\\data\\Cindy\\im-working-dir\\telegram-tg_bot1',
          workspaceKind: 'dialogue',
        }),
        makeSessionRow({
          id: 'discord-dm-legacy-posix',
          source: 'discord',
          imBotContextId: 'dc_app1',
          imUserId: '100001',
          workingDir: '/data/im-working-dir/discord-dc_app1',
          workspaceKind: 'project',
        }),
        makeSessionRow({
          id: 'discord-dm-legacy-win',
          source: 'discord',
          imBotContextId: 'dc_app1',
          imUserId: '100001',
          workingDir: 'C:\\data\\Cindy\\im-working-dir\\discord-dc_app1\\',
          workspaceKind: 'project',
        }),
        makeSessionRow({
          id: 'discord-lane-legacy-posix',
          source: 'discord',
          imBotContextId: 'dc_app1',
          imUserId: DISCORD_CHANNEL_LANE,
          workingDir: `/data/im-working-dir/${laneLeaf}`,
          workspaceKind: 'project',
        }),
        makeSessionRow({
          id: 'discord-thread-legacy-win',
          source: 'discord',
          imBotContextId: 'dc_app1',
          imUserId: DISCORD_THREAD_LANE,
          workingDir: `C:\\data\\Cindy\\im-working-dir\\${threadLeaf}`,
          workspaceKind: 'project',
        }),
        makeSessionRow({
          id: 'discord-lane-bot-root-legacy',
          source: 'discord',
          imBotContextId: 'dc_app1',
          imUserId: DISCORD_CHANNEL_LANE,
          workingDir: '/data/im-working-dir/discord-dc_app1',
          workspaceKind: 'project',
        }),
        makeSessionRow({
          id: 'discord-null-dir',
          source: 'discord',
          imBotContextId: 'dc_app1',
          imUserId: '100001',
          workingDir: null,
          workspaceKind: 'project',
        }),
        makeSessionRow({
          id: 'discord-null-bot-and-dir',
          source: 'discord',
          imBotContextId: null,
          imUserId: null,
          workingDir: null,
          workspaceKind: 'project',
        }),
        makeSessionRow({
          id: 'wechat-legacy-posix',
          source: 'wechat',
          imBotContextId: 'wx_bot1',
          workingDir: '/data/im-working-dir/wechat-wx_bot1',
          workspaceKind: 'dialogue',
        }),
        makeSessionRow({
          id: 'wechat-legacy-win',
          source: 'wechat',
          imBotContextId: 'wx_bot1',
          workingDir: 'C:\\data\\Cindy\\im-working-dir\\wechat-wx_bot1',
          workspaceKind: 'dialogue',
        }),
        makeSessionRow({
          id: 'wechat-ext-legacy-posix',
          source: 'wechat',
          imBotContextId: extBotId,
          workingDir: `/data/im-working-dir/${extWechatLeaf}`,
          workspaceKind: 'dialogue',
        }),
        makeSessionRow({
          id: 'wechat-ext-legacy-win',
          source: 'wechat',
          imBotContextId: extBotId,
          workingDir: `C:\\data\\Cindy\\im-working-dir\\${extWechatLeaf}`,
          workspaceKind: 'dialogue',
        }),
        makeSessionRow({
          id: 'wechat-null-dir',
          source: 'wechat',
          imBotContextId: 'wx_bot1',
          workingDir: null,
          workspaceKind: 'dialogue',
        }),
      ]);

      const { resolvers } = makeOwnerScopedResolvers();
      const warn = vi.fn();

      await reconcileOwnerScopedImWorkingDirsCore(db, resolvers, { warn });
      await backfillDiscordDialogueWorkspaceKinds(db, { warn });

      const byId = Object.fromEntries((await db.select().from(sessions)).map((row) => [row.id, row]));
      expect(byId['feishu-legacy']).toMatchObject({
        workingDir: '/data/owners/o1/im-working-dir/cli_bot1',
        workspaceKind: 'dialogue',
      });
      expect(byId['telegram-legacy-posix']).toMatchObject({
        workingDir: '/data/owners/o1/im-working-dir/telegram-tg_bot1',
      });
      expect(byId['telegram-legacy-win']).toMatchObject({
        workingDir: '/data/owners/o1/im-working-dir/telegram-tg_bot1',
      });
      expect(byId['discord-dm-legacy-posix']).toMatchObject({
        workingDir: '/data/owners/o1/im-working-dir/discord-dc_app1',
        workspaceKind: 'dialogue',
      });
      expect(byId['discord-dm-legacy-win']).toMatchObject({
        workingDir: '/data/owners/o1/im-working-dir/discord-dc_app1',
        workspaceKind: 'dialogue',
      });
      expect(byId['discord-lane-legacy-posix']).toMatchObject({
        workingDir: `/data/owners/o1/im-working-dir/${laneLeaf}`,
        workspaceKind: 'dialogue',
      });
      expect(byId['discord-thread-legacy-win']).toMatchObject({
        workingDir: `/data/owners/o1/im-working-dir/${threadLeaf}`,
        workspaceKind: 'dialogue',
      });
      expect(byId['discord-lane-bot-root-legacy']).toMatchObject({
        workingDir: `/data/owners/o1/im-working-dir/${laneLeaf}`,
        workspaceKind: 'dialogue',
      });
      expect(byId['discord-null-dir']).toMatchObject({
        workingDir: '/data/owners/o1/im-working-dir/discord-dc_app1',
        workspaceKind: 'dialogue',
      });
      expect(byId['discord-null-bot-and-dir']).toMatchObject({
        workingDir: null,
        workspaceKind: 'dialogue',
      });
      expect(byId['wechat-legacy-posix']).toMatchObject({
        workingDir: '/data/owners/o1/im-working-dir/wechat-wx_bot1',
      });
      expect(byId['wechat-legacy-win']).toMatchObject({
        workingDir: '/data/owners/o1/im-working-dir/wechat-wx_bot1',
      });
      expect(byId['wechat-ext-legacy-posix']).toMatchObject({
        workingDir: `/data/owners/o1/im-working-dir/${extWechatLeaf}`,
      });
      expect(byId['wechat-ext-legacy-win']).toMatchObject({
        workingDir: `/data/owners/o1/im-working-dir/${extWechatLeaf}`,
      });
      expect(byId['wechat-null-dir']).toMatchObject({
        workingDir: '/data/owners/o1/im-working-dir/wechat-wx_bot1',
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      raw.close();
    }
  });

  it('does not move an existing managed WeChat dialogue session into a newly configured default project dir', async () => {
    const { raw, db } = createTestDb();
    try {
      const existingManagedDir = '/data/owners/o1/im-working-dir/wechat-wx_bot1';
      await db.insert(sessions).values([
        makeSessionRow({
          id: 'wechat-existing-dialogue',
          source: 'wechat',
          imBotContextId: 'wx_bot1',
          workingDir: existingManagedDir,
          workspaceKind: 'dialogue',
        }),
      ]);

      const warn = vi.fn();
      await reconcileOwnerScopedImWorkingDirsCore(
        db,
        { wechat: () => '/projects/newly-selected-default-project' },
        { warn },
      );

      const [row] = await db.select().from(sessions);
      expect(row).toMatchObject({
        id: 'wechat-existing-dialogue',
        workingDir: existingManagedDir,
        workspaceKind: 'dialogue',
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      raw.close();
    }
  });

  it('logs warnings instead of throwing when database queries fail', async () => {
    const failingDb = {
      select: () => {
        throw new Error('db unavailable');
      },
      update: () => {
        throw new Error('db unavailable');
      },
    } as unknown as StartupReconcileDb;
    const warn = vi.fn();

    await expect(
      reconcileOwnerScopedImWorkingDirsCore(failingDb, { discord: () => '/data/owners/o1/im-working-dir/discord-a' }, { warn }),
    ).resolves.toBeUndefined();
    await expect(backfillDiscordDialogueWorkspaceKinds(failingDb, { warn })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
