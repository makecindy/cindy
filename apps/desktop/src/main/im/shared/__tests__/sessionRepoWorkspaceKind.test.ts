import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMainLocale } from '../../../i18n.desktop';

vi.mock('../../../localDb/sessionOpening', () => ({
  openSession: vi.fn(
    async (
      input: { body: Record<string, unknown> },
      commit?: (row: Record<string, unknown>, assertCurrent: () => void) => Promise<unknown>,
    ) => {
      const row = {
        ...input.body,
        providerId: input.body.providerId ?? null,
        fastMode: !!input.body.fastMode,
      };
      return { row, value: commit ? await commit(row, () => undefined) : undefined };
    },
  ),
}));
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => '/tmp/never-used-here' },
}));
vi.mock('../../../device-link/broadcast-tap', () => ({
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: vi.fn(),
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  maskPath: (p: string) => p,
}));
vi.mock('../../../maker-host/session-provider-store', () => ({
  setSessionProvider: vi.fn(),
}));
vi.mock('../../defaultSessionSettings', () => ({
  getImDefaultEffortFor: vi.fn(() => 'high'),
  resolveImSessionDefaults: vi.fn(async () => ({
    agentKind: 'claude-code',
    model: 'claude-opus-4-8',
    effort: 'high',
    permissionMode: 'auto',
    fastMode: false,
    providerId: null,
  })),
}));

let db: ReturnType<typeof drizzle>;
const account = vi.hoisted(() => ({ current: {} as object }));
vi.mock('../../../localDb/client/current', () => ({
  getDbClient: () => ({
    drizzle: db,
    tx: async (name: string, args: unknown) => tx(db.$client, { name, args }),
  }),
  getCurrentDbClientSnapshot: () => account.current,
}));

import { broadcastSessionCreated, broadcastSessionPatched } from '../sessionBroadcast';
import { bindImRuntimeFixture } from '../../__tests__/bindImRuntimeFixture';

bindImRuntimeFixture({ sessionCreated: broadcastSessionCreated, sessionPatched: broadcastSessionPatched });

const { imBindings, sessions, sharedTaskEvents } = await import('../../../localDb/schema');
const { tx } = await import('../../../localDb/worker/opHandlers/tx');
const { createImSessionRepo } = await import('../sessionRepo');
const { switchSessionWorkingDir } = await import('../sessionRepo');
import type { ImOrchestratorConfig, ImSessionNamespace } from '../types';

const MANAGED_DIR = '/tmp/im-working-dir/telegram-bot1';
const PROJECT_DIR = '/Users/chris/Code/Github/cindy';

const ns = {
  source: 'telegram',
  workspaceKind: 'dialogue',
  sessionIdFor: (bot: string, user: string) => `tg_${bot}_${user}`,
  defaultTitle: () => 'Telegram',
  ensureWorkingDir: () => MANAGED_DIR,
  extraInsertColumns: (bot: string, user: string) => ({ imBotContextId: bot, imUserId: user }),
} as unknown as ImSessionNamespace;

function createTableSql(table: Parameters<typeof getTableConfig>[0]): string {
  const config = getTableConfig(table);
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

function repo() {
  return createImSessionRepo({ agentKind: 'claude-code' } as ImOrchestratorConfig, ns, {
    projectSwitching: true,
  });
}

function wechatRepo(managedDir: string) {
  return createImSessionRepo({ agentKind: 'claude-code' } as ImOrchestratorConfig, {
    ...ns,
    source: 'wechat',
    ensureWorkingDir: () => managedDir,
  } as unknown as ImSessionNamespace);
}

async function kindOf(id: string): Promise<string> {
  const rows = await db.select().from(sessions);
  return rows.find((r) => r.id === id)!.workspaceKind;
}

beforeEach(() => {
  const raw = new Database(':memory:');
  raw.exec(createTableSql(sessions));
  db = drizzle(raw);
});


beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => setMainLocale('en'));

it('keeps Feishu approval overflow sessions separate from the group and other members', async () => {
  const group = createImSessionRepo({ agentKind: 'claude-code' } as ImOrchestratorConfig, {
    ...ns, source: 'feishu',
    extraInsertColumns: (bot, user) => ({ feishuBotAppId: bot, feishuOpenId: user }),
  });
  const lane = 'g/oc_chat';
  const parent = await group.createSession('bot', lane);
  const bob = group.forFeishuGroupMember!(parent.id, 'ou_bob');
  const other = group.forFeishuGroupMember!(parent.id, 'ou_other');
  const row = await bob.createSession('bot', lane);
  expect(row.id).not.toBe(parent.id);
  expect(row.sdkSessionId).toBeNull();
  expect((await group.findActiveSession('bot', lane))?.id).toBe(parent.id);
  expect((await bob.findActiveSession('bot', lane))?.id).toBe(row.id);
  expect(await other.findActiveSession('bot', lane)).toBeNull();
  expect(await group.forFeishuGroupMember!('new-group-session', 'ou_bob').peekSession('bot', lane)).toBeNull();
});

it('同一飞书话题按发送者查找和轮换任务', async () => {
  db.$client.exec(createTableSql(imBindings));
  db.$client.exec(createTableSql(sharedTaskEvents));
  db.$client.exec(
    'CREATE UNIQUE INDEX shared_task_events_revision_idx ON shared_task_events (shared_task_id, kind, revision)',
  );
  const r = createImSessionRepo({ agentKind: 'claude-code' } as ImOrchestratorConfig, {
    ...ns,
    source: 'feishu',
    sessionIdFor: (bot, user, topic) => `feishu_${bot}_${user}/${topic}`,
    extraInsertColumns: (bot, user, topic) => ({
      feishuBotAppId: bot,
      feishuOpenId: topic,
      imUserId: user,
    }),
  });
  const topic = 'feishu-topic:om_topic:omt_thread:oc_chat';
  const alice = await r.createSession('bot1', 'ou_alice', topic);

  expect(await r.peekSession('bot1', 'ou_bob', topic)).toBeNull();
  const bob = await r.createSession('bot1', 'ou_bob', topic);
  expect(bob.id).not.toBe(alice.id);
  expect((await r.findActiveSession('bot1', 'ou_alice', topic))?.id).toBe(alice.id);
  expect((await r.findActiveSession('bot1', 'ou_bob', topic))?.id).toBe(bob.id);

  const rotated = await r.createFreshSession!('bot1', 'ou_bob', topic);
  expect(rotated.previous?.id).toBe(bob.id);
  expect((await r.findActiveSession('bot1', 'ou_bob', topic))?.id).toBe(rotated.current.id);
  expect((await r.findActiveSession('bot1', 'ou_alice', topic))?.id).toBe(alice.id);
  expect(db.select({ status: sessions.status }).from(sessions).where(eq(sessions.id, bob.id)).get())
    .toEqual({ status: 'archived' });
});

describe('workspaceKind 在复活 / upsert 冲突时的归属', () => {
  it('`/project` 切出去的行归档后不被 findActiveSession 复活，原行保持项目归属', async () => {
    const r = repo();
    const created = await r.createSession('bot1', 'u1');
    expect(await kindOf(created.id)).toBe('dialogue');

    await switchSessionWorkingDir(created.id, PROJECT_DIR, 'project');
    expect(await kindOf(created.id)).toBe('project');

    await db.update(sessions).set({ status: 'archived' });
    const found = await r.findActiveSession('bot1', 'u1');

    expect(found).toBeNull();
    expect(await kindOf(created.id)).toBe('project');
  });

  it('归档后的老行不再被 findActiveSession 复活，createSession 另起新行', async () => {
    const r = repo();
    const created = await r.createSession('bot1', 'u1');
    await db.update(sessions).set({ workspaceKind: 'project', status: 'archived' });

    expect(await r.findActiveSession('bot1', 'u1')).toBeNull();
    const next = await r.createSession('bot1', 'u1');

    expect(next.id).not.toBe(created.id);
    expect(await kindOf(next.id)).toBe('dialogue');
    expect(await kindOf(created.id)).toBe('project');
  });

  it('老版本刷坏的存量行(dialogue + 项目目录)读出来就是项目, 不用等归档', async () => {
    const r = repo();
    const created = await r.createSession('bot1', 'u1');
    await db
      .update(sessions)
      .set({ workingDir: PROJECT_DIR, workspaceKind: 'dialogue' });

    expect((await r.peekSession('bot1', 'u1'))?.workspaceKind).toBe('project');
    expect((await r.findActiveSession('bot1', 'u1'))?.workspaceKind).toBe('project');
  });

  it('active 的存量脏行就地回写, 不必等它哪天被归档', async () => {
    const r = repo();
    const created = await r.createSession('bot1', 'u1');
    await db
      .update(sessions)
      .set({ workingDir: PROJECT_DIR, workspaceKind: 'dialogue' });

    await r.findActiveSession('bot1', 'u1');

    expect(await kindOf(created.id)).toBe('project');
  });

  it('归属本来就对时不写库, 不是每条消息都产生一次写入与重拉', async () => {
    const r = repo();
    await r.createSession('bot1', 'u1');
    const before = (await db.select().from(sessions))[0]!.updatedAt;
    await r.findActiveSession('bot1', 'u1');
    expect((await db.select().from(sessions))[0]!.updatedAt).toBe(before);
  });

  it('已归档的存量脏行不被 findActiveSession 修改或复活', async () => {
    const r = repo();
    const created = await r.createSession('bot1', 'u1');
    await db
      .update(sessions)
      .set({ workingDir: PROJECT_DIR, workspaceKind: 'dialogue', status: 'archived' });

    expect(await r.findActiveSession('bot1', 'u1')).toBeNull();
    expect(await kindOf(created.id)).toBe('dialogue');
  });

  it('不开 /project 的渠道: 用户改过托管目录后, 已有对话不被判成项目', async () => {
    const OLD_DIR = '/tmp/wechat-working-dir/old';
    const NEW_DIR = '/tmp/wechat-working-dir/new';
    const r = wechatRepo(OLD_DIR);
    const created = await r.createSession('bot1', 'u1');
    expect(await kindOf(created.id)).toBe('dialogue');

    const moved = wechatRepo(NEW_DIR);
    expect((await moved.peekSession('bot1', 'u1'))?.workspaceKind).toBe('dialogue');
    expect((await moved.findActiveSession('bot1', 'u1'))?.workspaceKind).toBe('dialogue');
    expect(await kindOf(created.id)).toBe('dialogue');
  });

  it('路由键自带项目: 设置后已有任务不动, `/new` 才挪进项目; 模型路由交给默认解析', async () => {
    const { resolveImSessionDefaults } = await import('../../defaultSessionSettings');
    const { resetSessionToDefaults } = await import('../sessionRepo');
    const route = {
      agentKind: 'codex',
      model: 'gpt-6.2-sol',
      providerId: null,
      agentDeviceId: null,
      effort: 'low',
    } as const;
    let laneDir: string | null = null;
    const laneRepo = createImSessionRepo(
      { agentKind: 'claude-code' } as ImOrchestratorConfig,
      {
        ...ns,
        routeOverrideFor: (_bot: string, user: string) => (user.startsWith('g/') ? route : null),
        laneWorkingDirFor: async (_bot: string, user: string) => (user.startsWith('g/') ? laneDir : undefined),
      } as unknown as ImSessionNamespace,
      { projectSwitching: true },
    );

    const created = await laneRepo.createSession('bot1', 'g/oc_1');
    expect(created.workingDir).toBe(MANAGED_DIR);
    expect(vi.mocked(resolveImSessionDefaults)).toHaveBeenLastCalledWith(
      expect.anything(),
      undefined,
      'telegram',
      route,
      { newTask: true },
    );

    laneDir = PROJECT_DIR;
    expect((await laneRepo.findActiveSession('bot1', 'g/oc_1'))?.workingDir).toBe(MANAGED_DIR);

    const prepared = await laneRepo.prepareNewSession('bot1', 'g/oc_1');
    await resetSessionToDefaults(created.id, {} as ImOrchestratorConfig, prepared, 'telegram');
    const [row] = await db.select().from(sessions);
    expect(row!.workingDir).toBe(PROJECT_DIR);
    expect(row!.workspaceKind).toBe('project');

    laneDir = null;
    const dialogue = await laneRepo.prepareNewSession('bot1', 'g/oc_1');
    await resetSessionToDefaults(created.id, {} as ImOrchestratorConfig, dialogue, 'telegram');
    const [reset] = await db.select().from(sessions);
    expect(reset).toMatchObject({ workingDir: MANAGED_DIR, workspaceKind: 'dialogue' });
  });

  it('任务落在绑定项目里时按项目设置建; 路由键固定的路由仍优先', async () => {
    const projectDefaults = {
      agentKind: 'claude-code' as const,
      model: 'claude-opus-5-5',
      effort: 'xhigh' as const,
      providerId: 'anthropic',
      agentDeviceId: null,
      permissionMode: 'bypassPermissions' as const,
      fastMode: false,
      fingerprint: 'fp-project',
    };
    const resolveProject = vi.fn(async () => projectDefaults);
    let fixedRoute: { agentKind: 'codex'; model: string; providerId: null; agentDeviceId: null; effort: 'low' } | null = null;
    const permissionModeFor = vi.fn((_user: string, project?: string | null) => project ?? 'auto');
    const laneRepo = createImSessionRepo(
      { agentKind: 'claude-code' } as ImOrchestratorConfig,
      {
        ...ns,
        routeOverrideFor: () => fixedRoute,
        laneWorkingDirFor: async () => PROJECT_DIR,
        laneProjectDefaultsFor: (_bot: string, _user: string, dir: string) =>
          dir === PROJECT_DIR
            ? { fingerprint: 'fp-project', permissionMode: 'bypassPermissions', resolve: resolveProject }
            : null,
        permissionModeFor,
      } as unknown as ImSessionNamespace,
      { projectSwitching: true },
    );

    const followsProject = await laneRepo.prepareNewSession('bot1', 'g/oc_1');
    expect(followsProject).toMatchObject({ model: 'claude-opus-5-5', effort: 'xhigh', permissionMode: 'bypassPermissions' });
    expect(followsProject.defaultRouteFingerprint).toBe('fp-project');
    expect(resolveProject).toHaveBeenCalledWith(undefined, { newTask: true });
    expect(permissionModeFor).toHaveBeenLastCalledWith('g/oc_1', 'bypassPermissions', 'bot1');

    fixedRoute = { agentKind: 'codex', model: 'gpt-6.2-sol', providerId: null, agentDeviceId: null, effort: 'low' };
    resolveProject.mockClear();
    const fixed = await laneRepo.prepareNewSession('bot1', 'g/oc_1');
    expect(resolveProject).not.toHaveBeenCalled();
    expect(fixed.model).toBe('claude-opus-4-8');
    expect(fixed.permissionMode).toBe('bypassPermissions');
  });

  it('createSession 撞上已删残留行时新建独立任务并保留原行记录', async () => {
    const r = repo();
    const created = await r.createSession('bot1', 'u1');
    await switchSessionWorkingDir(created.id, PROJECT_DIR, 'project');
    await db.update(sessions).set({ status: 'deleted' });

    const again = await r.createSession('bot1', 'u1');

    expect(again.id).not.toBe(created.id);
    expect(await kindOf(created.id)).toBe('project');
    expect(await kindOf(again.id)).toBe('dialogue');
    expect(again.workingDir).toBe(MANAGED_DIR);
  });
});

describe('清空上下文时丢弃列表计数缓存', () => {
  it('三条清空路径都让下一次列表读取按清空触发器删除后的真实条数重新计数', async () => {
    const { clearContext, resetSessionToDefaults } = await import('../sessionRepo');
    const created = await repo().createSession('bot1', 'u1');
    const seed = () => db.update(sessions).set({ listPreview: 'old', listMessageCount: 4 }).where(eq(sessions.id, created.id));
    const cached = async () => (await db.select().from(sessions).where(eq(sessions.id, created.id)))[0]!;

    await seed();
    await clearContext(created.id);
    expect(await cached()).toMatchObject({ listPreview: null, listMessageCount: null });

    await seed();
    await switchSessionWorkingDir(created.id, PROJECT_DIR, 'project');
    expect(await cached()).toMatchObject({ listPreview: null, listMessageCount: null });

    await seed();
    await resetSessionToDefaults(created.id, {} as ImOrchestratorConfig, undefined, 'telegram');
    expect(await cached()).toMatchObject({ listPreview: null, listMessageCount: null });
  });
});

describe('新任务写库前复核账号代次', () => {
  it('准入后等锁期间换了账号: 抛错且不写库', async () => {
    const { openSession } = await import('../../../localDb/sessionOpening');
    vi.mocked(openSession).mockImplementationOnce(async (input, commit) => {
      const row = { ...input.body, providerId: null, fastMode: false } as never;
      const value = await commit!(row, () => {
        throw new Error('account changed');
      });
      return { row, value };
    });
    await expect(repo().createSession('bot1', 'u1')).rejects.toThrow('account changed');
    expect(await db.select().from(sessions)).toHaveLength(0);
  });

  it('先 prepare、再 createSession 之间换了账号: 抛错且不写库', async () => {
    const r = repo();
    const prepared = await r.prepareNewSession('bot1', 'u1');
    account.current = {};
    await expect(r.createSession('bot1', 'u1', undefined, prepared)).rejects.toThrow(
      '账号已变化',
    );
    expect(await db.select().from(sessions)).toHaveLength(0);
  });
});

describe('createFreshSession 按配置切换目录并保留 /project 临时项目', () => {
  const PROJECT_DIR_B = '/tmp/im-projects/project-b';
  const WECHAT_CUSTOM_DIR = '/tmp/im-projects/wechat-custom';

  function initRotateTables() {
    db.$client.exec(createTableSql(imBindings));
    db.$client.exec(createTableSql(sharedTaskEvents));
    db.$client.exec(
      'CREATE UNIQUE INDEX shared_task_events_revision_idx ON shared_task_events (shared_task_id, kind, revision)',
    );
  }

  function makeProjectDefaults(
    dir: string,
    model: string,
    permissionMode: 'auto' | 'bypassPermissions',
    fingerprint: string,
  ) {
    return {
      fingerprint,
      permissionMode,
      resolve: async () => ({
        agentKind: 'claude-code' as const,
        model,
        effort: 'high' as const,
        providerId: 'anthropic',
        agentDeviceId: null,
        permissionMode,
        fastMode: false,
        fingerprint,
      }),
    };
  }

  it('已有对话在设置默认项目或切换项目后发 /new 落入新配置目录并与模型权限一致', async () => {
    initRotateTables();
    let configuredDir: string | null | undefined = undefined;
    const laneRepo = createImSessionRepo(
      { agentKind: 'claude-code' } as ImOrchestratorConfig,
      {
        ...ns,
        laneWorkingDirFor: async () => configuredDir,
        laneProjectDefaultsFor: (_bot: string, _user: string, dir: string) => {
          if (dir === PROJECT_DIR) {
            return makeProjectDefaults(PROJECT_DIR, 'claude-opus-project-a', 'bypassPermissions', 'telegram-channel-project:a');
          }
          if (dir === PROJECT_DIR_B) {
            return makeProjectDefaults(PROJECT_DIR_B, 'claude-sonnet-project-b', 'auto', 'telegram-channel-project:b');
          }
          return null;
        },
      } as unknown as ImSessionNamespace,
      { projectSwitching: true },
    );

    const initial = await laneRepo.createSession('bot1', 'u1');
    expect(initial).toMatchObject({ workingDir: MANAGED_DIR, model: 'claude-opus-4-8', permissionMode: 'auto' });

    configuredDir = PROJECT_DIR;
    const preparedA = await laneRepo.prepareNewSession('bot1', 'u1');
    const rotatedA = await laneRepo.createFreshSession!('bot1', 'u1', undefined, preparedA);
    expect(rotatedA.previous?.id).toBe(initial.id);
    expect(rotatedA.current).toMatchObject({
      workingDir: PROJECT_DIR,
      workspaceKind: 'project',
      model: 'claude-opus-project-a',
      permissionMode: 'bypassPermissions',
    });
    expect(await kindOf(rotatedA.current.id)).toBe('project');

    configuredDir = PROJECT_DIR_B;
    const preparedB = await laneRepo.prepareNewSession('bot1', 'u1');
    const rotatedB = await laneRepo.createFreshSession!('bot1', 'u1', undefined, preparedB);
    expect(rotatedB.previous?.id).toBe(rotatedA.current.id);
    expect(rotatedB.current).toMatchObject({
      workingDir: PROJECT_DIR_B,
      workspaceKind: 'project',
      model: 'claude-sonnet-project-b',
      permissionMode: 'auto',
    });
    expect(await kindOf(rotatedB.current.id)).toBe('project');

    configuredDir = undefined;
    const preparedReset = await laneRepo.prepareNewSession('bot1', 'u1');
    const rotatedReset = await laneRepo.createFreshSession!('bot1', 'u1', undefined, preparedReset);
    expect(rotatedReset.previous?.id).toBe(rotatedB.current.id);
    expect(rotatedReset.current).toMatchObject({
      workingDir: MANAGED_DIR,
      workspaceKind: 'dialogue',
      model: 'claude-opus-4-8',
      permissionMode: 'auto',
    });
    expect(await kindOf(rotatedReset.current.id)).toBe('dialogue');
  });

  it('群路由设置群项目和清回对话目录后发 /new 同步更新目录与 workspaceKind', async () => {
    initRotateTables();
    let groupDir: string | null = null;
    const laneRepo = createImSessionRepo(
      { agentKind: 'claude-code' } as ImOrchestratorConfig,
      {
        ...ns,
        laneWorkingDirFor: async (_bot: string, user: string) => (user.startsWith('g/') ? groupDir : undefined),
        laneProjectDefaultsFor: (_bot: string, _user: string, dir: string) =>
          dir === PROJECT_DIR
            ? makeProjectDefaults(PROJECT_DIR, 'claude-opus-group', 'bypassPermissions', 'telegram-group-project:g1')
            : null,
      } as unknown as ImSessionNamespace,
      { projectSwitching: true },
    );

    const created = await laneRepo.createSession('bot1', 'g/oc_1');
    expect(created.workingDir).toBe(MANAGED_DIR);
    expect(await kindOf(created.id)).toBe('dialogue');

    groupDir = PROJECT_DIR;
    const toProject = await laneRepo.createFreshSession!(
      'bot1',
      'g/oc_1',
      undefined,
      await laneRepo.prepareNewSession('bot1', 'g/oc_1'),
    );
    expect(toProject.current).toMatchObject({
      workingDir: PROJECT_DIR,
      workspaceKind: 'project',
      model: 'claude-opus-group',
      permissionMode: 'bypassPermissions',
    });

    groupDir = null;
    const backToDialogue = await laneRepo.createFreshSession!(
      'bot1',
      'g/oc_1',
      undefined,
      await laneRepo.prepareNewSession('bot1', 'g/oc_1'),
    );
    expect(backToDialogue.current).toMatchObject({
      workingDir: MANAGED_DIR,
      workspaceKind: 'dialogue',
      model: 'claude-opus-4-8',
      permissionMode: 'auto',
    });
  });

  it('无 /project 能力的渠道清空默认项目或更改目录后发 /new 回到新配置目录', async () => {
    initRotateTables();
    let configuredDir: string | undefined = PROJECT_DIR;
    let wechatDir = MANAGED_DIR;
    const discordLikeRepo = createImSessionRepo(
      { agentKind: 'claude-code' } as ImOrchestratorConfig,
      {
        ...ns,
        source: 'wechat',
        ensureWorkingDir: () => wechatDir,
        laneWorkingDirFor: async () => configuredDir,
        laneProjectDefaultsFor: (_bot: string, _user: string, dir: string) =>
          dir === PROJECT_DIR
            ? makeProjectDefaults(PROJECT_DIR, 'claude-opus-wechat', 'bypassPermissions', 'wechat-channel-project:a')
            : null,
      } as unknown as ImSessionNamespace,
    );

    const inProject = await discordLikeRepo.createSession('bot1', 'u1');
    expect(inProject.workingDir).toBe(PROJECT_DIR);
    expect(await kindOf(inProject.id)).toBe('project');

    configuredDir = undefined;
    wechatDir = WECHAT_CUSTOM_DIR;
    const rotatedCustom = await discordLikeRepo.createFreshSession!(
      'bot1',
      'u1',
      undefined,
      await discordLikeRepo.prepareNewSession('bot1', 'u1'),
    );
    expect(rotatedCustom.current).toMatchObject({
      workingDir: WECHAT_CUSTOM_DIR,
      workspaceKind: 'dialogue',
      model: 'claude-opus-4-8',
      permissionMode: 'auto',
    });
    expect(await kindOf(rotatedCustom.current.id)).toBe('dialogue');

    wechatDir = MANAGED_DIR;
    const rotatedManaged = await discordLikeRepo.createFreshSession!(
      'bot1',
      'u1',
      undefined,
      await discordLikeRepo.prepareNewSession('bot1', 'u1'),
    );
    expect(rotatedManaged.current).toMatchObject({
      workingDir: MANAGED_DIR,
      workspaceKind: 'dialogue',
    });
  });

  it('支持 /project 的渠道临时切项目后发 /new 保留该项目，且接管先前的默认项目来源', async () => {
    initRotateTables();
    let configuredDir: string | undefined = PROJECT_DIR;
    const laneRepo = createImSessionRepo(
      { agentKind: 'claude-code' } as ImOrchestratorConfig,
      {
        ...ns,
        laneWorkingDirFor: async () => configuredDir,
        laneProjectDefaultsFor: (_bot: string, _user: string, dir: string) =>
          dir === PROJECT_DIR
            ? makeProjectDefaults(PROJECT_DIR, 'claude-opus-project-a', 'bypassPermissions', 'telegram-channel-project:a')
            : null,
      } as unknown as ImSessionNamespace,
      { projectSwitching: true },
    );

    const fromDefault = await laneRepo.createSession('bot1', 'u1');
    expect(fromDefault.workingDir).toBe(PROJECT_DIR);

    await switchSessionWorkingDir(fromDefault.id, PROJECT_DIR_B, 'project');
    configuredDir = undefined;

    const afterManualSwitch = await laneRepo.createFreshSession!(
      'bot1',
      'u1',
      undefined,
      await laneRepo.prepareNewSession('bot1', 'u1'),
    );
    expect(afterManualSwitch.current).toMatchObject({
      workingDir: PROJECT_DIR_B,
      workspaceKind: 'project',
    });
    expect(await kindOf(afterManualSwitch.current.id)).toBe('project');

    const dialogueStart = await repo().createSession('bot1', 'u2');
    await switchSessionWorkingDir(dialogueStart.id, PROJECT_DIR, 'project');
    const keptAfterNew = await repo().createFreshSession!(
      'bot1',
      'u2',
      undefined,
      await repo().prepareNewSession('bot1', 'u2'),
    );
    expect(keptAfterNew.current).toMatchObject({
      workingDir: PROJECT_DIR,
      workspaceKind: 'project',
    });
  });

  it('未配置默认项目的群路由（laneWorkingDirFor 返回 null）通过 /project 手动选项目后连续发 /new 保留该项目', async () => {
    initRotateTables();
    const { resolveImSessionDefaults } = await import('../../defaultSessionSettings');
    const { parseImDefaultRouteRecord } = await import('../channelDefaultRoute');
    const withFingerprint = {
      agentKind: 'claude-code' as const,
      model: 'claude-opus-4-8',
      effort: 'high' as const,
      permissionMode: 'auto' as const,
      fastMode: false,
      providerId: null,
      fingerprint: 'fp-group-default',
    };
    const origResolve = vi.mocked(resolveImSessionDefaults).getMockImplementation();
    vi.mocked(resolveImSessionDefaults).mockResolvedValue(withFingerprint);
    try {
      let groupDir: string | null = null;
      const groupRepo = createImSessionRepo(
        { agentKind: 'claude-code' } as ImOrchestratorConfig,
        {
          ...ns,
          laneWorkingDirFor: async (_bot: string, user: string) => (user.startsWith('g/') ? groupDir : undefined),
          laneProjectDefaultsFor: (_bot: string, _user: string, dir: string) =>
            dir === PROJECT_DIR
              ? makeProjectDefaults(PROJECT_DIR, 'claude-opus-group', 'bypassPermissions', 'telegram-group-project:g1')
              : null,
        } as unknown as ImSessionNamespace,
        { projectSwitching: true },
      );

      const unconfigured = await groupRepo.createSession('bot1', 'g/oc_manual');
      expect(unconfigured.workingDir).toBe(MANAGED_DIR);
      await switchSessionWorkingDir(unconfigured.id, PROJECT_DIR, 'project');

      const firstNew = await groupRepo.createFreshSession!(
        'bot1',
        'g/oc_manual',
        undefined,
        await groupRepo.prepareNewSession('bot1', 'g/oc_manual'),
      );
      expect(firstNew.current).toMatchObject({
        workingDir: PROJECT_DIR,
        workspaceKind: 'project',
      });
      expect(await kindOf(firstNew.current.id)).toBe('project');
      const firstStored = (await db.select({ imDefaultRoute: sessions.imDefaultRoute }).from(sessions).where(eq(sessions.id, firstNew.current.id)))[0]!;
      expect(parseImDefaultRouteRecord(firstStored.imDefaultRoute)?.workspaceOrigin).toBe('manual');

      const secondNew = await groupRepo.createFreshSession!(
        'bot1',
        'g/oc_manual',
        undefined,
        await groupRepo.prepareNewSession('bot1', 'g/oc_manual'),
      );
      expect(secondNew.current).toMatchObject({
        workingDir: PROJECT_DIR,
        workspaceKind: 'project',
      });
      expect(await kindOf(secondNew.current.id)).toBe('project');

      groupDir = PROJECT_DIR;
      const fromConfigured = await groupRepo.createSession('bot1', 'g/oc_override');
      expect(fromConfigured.workingDir).toBe(PROJECT_DIR);
      await switchSessionWorkingDir(fromConfigured.id, PROJECT_DIR_B, 'project');
      groupDir = null;

      const keptOverride = await groupRepo.createFreshSession!(
        'bot1',
        'g/oc_override',
        undefined,
        await groupRepo.prepareNewSession('bot1', 'g/oc_override'),
      );
      expect(keptOverride.current).toMatchObject({
        workingDir: PROJECT_DIR_B,
        workspaceKind: 'project',
      });
      const keptOverrideAgain = await groupRepo.createFreshSession!(
        'bot1',
        'g/oc_override',
        undefined,
        await groupRepo.prepareNewSession('bot1', 'g/oc_override'),
      );
      expect(keptOverrideAgain.current).toMatchObject({
        workingDir: PROJECT_DIR_B,
        workspaceKind: 'project',
      });
    } finally {
      if (origResolve) vi.mocked(resolveImSessionDefaults).mockImplementation(origResolve);
    }
  });

  it('从默认项目进入后即便手动改过模型，清掉默认项目再发 /new 仍回到对话目录', async () => {
    initRotateTables();
    const { buildImManualRouteOverrideRecord, parseImDefaultRouteRecord } = await import('../channelDefaultRoute');
    let configuredDir: string | undefined = PROJECT_DIR;
    const laneRepo = createImSessionRepo(
      { agentKind: 'claude-code' } as ImOrchestratorConfig,
      {
        ...ns,
        laneWorkingDirFor: async () => configuredDir,
        laneProjectDefaultsFor: (_bot: string, _user: string, dir: string) =>
          dir === PROJECT_DIR
            ? makeProjectDefaults(PROJECT_DIR, 'claude-opus-project-a', 'bypassPermissions', 'telegram-channel-project:a')
            : null,
      } as unknown as ImSessionNamespace,
      { projectSwitching: true },
    );

    const inProject = await laneRepo.createSession('bot1', 'u1');
    const stored = (await db.select({ imDefaultRoute: sessions.imDefaultRoute }).from(sessions).where(eq(sessions.id, inProject.id)))[0]!;
    const parsed = parseImDefaultRouteRecord(stored.imDefaultRoute);
    expect(parsed?.workspaceOrigin).toBe('settings');

    await db
      .update(sessions)
      .set({
        imDefaultRoute: buildImManualRouteOverrideRecord(parsed!.route, { workspaceOrigin: 'settings' }),
      })
      .where(eq(sessions.id, inProject.id));

    configuredDir = undefined;
    const reset = await laneRepo.createFreshSession!(
      'bot1',
      'u1',
      undefined,
      await laneRepo.prepareNewSession('bot1', 'u1'),
    );
    expect(reset.current).toMatchObject({
      workingDir: MANAGED_DIR,
      workspaceKind: 'dialogue',
    });
    expect(await kindOf(reset.current.id)).toBe('dialogue');
  });

  it('switchSessionWorkingDir 与默认路由同步并发时不覆盖新路由且串行写入 workspaceOrigin=manual', async () => {
    const { buildImDefaultRouteRecord, parseImDefaultRouteRecord } = await import('../channelDefaultRoute');
    const { setSessionRouteLockImplementation } = await import('../../../localDb/sessionRouteLock');
    const { withSendToSessionLock } = await import('../../../maker-ipc/sendToSessionLock');
    const routeA = { agentKind: 'claude-code' as const, model: 'claude-opus-4-8', providerId: null, effort: 'high' };
    const routeB = { agentKind: 'codex' as const, model: 'gpt-6.2-sol', providerId: 'openai', effort: 'low' };
    const created = await repo().createSession('bot1', 'u1');
    const recordA = buildImDefaultRouteRecord('fp-a', routeA, undefined, { workspaceOrigin: 'settings' });
    const recordB = buildImDefaultRouteRecord('fp-b', routeB, undefined, { workspaceOrigin: 'settings' });
    await db.update(sessions).set({ imDefaultRoute: recordA }).where(eq(sessions.id, created.id));

    const origSelect = db.select.bind(db);
    let concurrentWriteApplied = false;
    const selectSpy = vi.spyOn(db, 'select').mockImplementation((...args: Parameters<typeof db.select>) => {
      const builder = origSelect(...args);
      const origFrom = builder.from.bind(builder);
      builder.from = ((...fromArgs: Parameters<typeof builder.from>) => {
        const fromBuilder = origFrom(...fromArgs);
        const origWhere = fromBuilder.where.bind(fromBuilder);
        fromBuilder.where = ((...whereArgs: Parameters<typeof fromBuilder.where>) => {
          const whereBuilder = origWhere(...whereArgs);
          const origLimit = whereBuilder.limit.bind(whereBuilder);
          whereBuilder.limit = ((...limitArgs: Parameters<typeof whereBuilder.limit>) => {
            const result = origLimit(...limitArgs);
            return result.then(async (rows: unknown) => {
              if (!concurrentWriteApplied) {
                concurrentWriteApplied = true;
                await db.update(sessions).set({ imDefaultRoute: recordB }).where(eq(sessions.id, created.id));
              }
              return rows;
            }) as ReturnType<typeof whereBuilder.limit>;
          }) as typeof whereBuilder.limit;
          return whereBuilder;
        }) as typeof fromBuilder.where;
        return fromBuilder;
      }) as typeof builder.from;
      return builder;
    });

    let selectCallCount = 0;
    try {
      await switchSessionWorkingDir(created.id, PROJECT_DIR_B, 'project');
    } finally {
      selectCallCount = selectSpy.mock.calls.length;
      selectSpy.mockRestore();
    }

    const afterRaceRow = (await db.select({ imDefaultRoute: sessions.imDefaultRoute }).from(sessions).where(eq(sessions.id, created.id)))[0]!;
    expect(selectCallCount).toBe(0);
    expect(parseImDefaultRouteRecord(afterRaceRow.imDefaultRoute)).toEqual({
      v: 1,
      fp: concurrentWriteApplied ? 'fp-b' : 'fp-a',
      route: concurrentWriteApplied ? routeB : routeA,
      workspaceOrigin: 'manual',
    });

    await db.update(sessions).set({ imDefaultRoute: recordA }).where(eq(sessions.id, created.id));
    setSessionRouteLockImplementation(withSendToSessionLock);
    try {
      let releaseSync!: () => void;
      const syncEntered = new Promise<void>((resolve) => {
        void withSendToSessionLock(created.id, async () => {
          resolve();
          await new Promise<void>((done) => {
            releaseSync = done;
          });
          await db.update(sessions).set({ imDefaultRoute: recordB }).where(eq(sessions.id, created.id));
        });
      });
      await syncEntered;
      const switching = switchSessionWorkingDir(created.id, PROJECT_DIR, 'project');
      await Promise.resolve();
      await Promise.resolve();
      releaseSync();
      await switching;
    } finally {
      setSessionRouteLockImplementation(null);
    }

    const afterSerializedRow = (await db.select({ imDefaultRoute: sessions.imDefaultRoute }).from(sessions).where(eq(sessions.id, created.id)))[0]!;
    expect(parseImDefaultRouteRecord(afterSerializedRow.imDefaultRoute)).toEqual({
      v: 1,
      fp: 'fp-b',
      route: routeB,
      workspaceOrigin: 'manual',
    });

    await db.update(sessions).set({ imDefaultRoute: 'not-json' }).where(eq(sessions.id, created.id));
    await switchSessionWorkingDir(created.id, MANAGED_DIR, 'dialogue');
    const invalidJsonRow = (await db.select({ imDefaultRoute: sessions.imDefaultRoute }).from(sessions).where(eq(sessions.id, created.id)))[0]!;
    expect(invalidJsonRow.imDefaultRoute).toBe('not-json');
  });

  it('默认项目 A 始终配置时，私聊经 /project 选 B 后连续两次 /new 均留在 B', async () => {
    initRotateTables();
    const laneRepo = createImSessionRepo(
      { agentKind: 'claude-code' } as ImOrchestratorConfig,
      {
        ...ns,
        laneWorkingDirFor: async () => PROJECT_DIR,
        laneProjectDefaultsFor: (_bot: string, _user: string, dir: string) =>
          dir === PROJECT_DIR
            ? makeProjectDefaults(PROJECT_DIR, 'claude-opus-project-a', 'bypassPermissions', 'telegram-channel-project:a')
            : null,
      } as unknown as ImSessionNamespace,
      { projectSwitching: true },
    );

    const created = await laneRepo.createSession('bot1', 'u1');
    expect(created.workingDir).toBe(PROJECT_DIR);

    await switchSessionWorkingDir(created.id, PROJECT_DIR_B, 'project');

    const firstNew = await laneRepo.createFreshSession!(
      'bot1',
      'u1',
      undefined,
      await laneRepo.prepareNewSession('bot1', 'u1'),
    );
    expect(firstNew.current).toMatchObject({
      workingDir: PROJECT_DIR_B,
      workspaceKind: 'project',
    });
    expect(await kindOf(firstNew.current.id)).toBe('project');

    const secondNew = await laneRepo.createFreshSession!(
      'bot1',
      'u1',
      undefined,
      await laneRepo.prepareNewSession('bot1', 'u1'),
    );
    expect(secondNew.current).toMatchObject({
      workingDir: PROJECT_DIR_B,
      workspaceKind: 'project',
    });
    expect(await kindOf(secondNew.current.id)).toBe('project');
  });

  it('默认项目 A 始终配置时，群聊经 /project 选 B 后连续两次 /new 均留在 B', async () => {
    initRotateTables();
    const groupRepo = createImSessionRepo(
      { agentKind: 'claude-code' } as ImOrchestratorConfig,
      {
        ...ns,
        laneWorkingDirFor: async (_bot: string, user: string) => (user.startsWith('g/') ? PROJECT_DIR : undefined),
        laneProjectDefaultsFor: (_bot: string, _user: string, dir: string) =>
          dir === PROJECT_DIR
            ? makeProjectDefaults(PROJECT_DIR, 'claude-opus-group', 'bypassPermissions', 'telegram-group-project:g1')
            : null,
      } as unknown as ImSessionNamespace,
      { projectSwitching: true },
    );

    const created = await groupRepo.createSession('bot1', 'g/oc_1');
    expect(created.workingDir).toBe(PROJECT_DIR);

    await switchSessionWorkingDir(created.id, PROJECT_DIR_B, 'project');

    const firstNew = await groupRepo.createFreshSession!(
      'bot1',
      'g/oc_1',
      undefined,
      await groupRepo.prepareNewSession('bot1', 'g/oc_1'),
    );
    expect(firstNew.current).toMatchObject({
      workingDir: PROJECT_DIR_B,
      workspaceKind: 'project',
    });
    expect(await kindOf(firstNew.current.id)).toBe('project');

    const secondNew = await groupRepo.createFreshSession!(
      'bot1',
      'g/oc_1',
      undefined,
      await groupRepo.prepareNewSession('bot1', 'g/oc_1'),
    );
    expect(secondNew.current).toMatchObject({
      workingDir: PROJECT_DIR_B,
      workspaceKind: 'project',
    });
    expect(await kindOf(secondNew.current.id)).toBe('project');
  });

  it('默认项目 A 始终配置时，经 /project 选回对话目录后连续两次 /new 留在对话目录', async () => {
    initRotateTables();
    const laneRepo = createImSessionRepo(
      { agentKind: 'claude-code' } as ImOrchestratorConfig,
      {
        ...ns,
        laneWorkingDirFor: async () => PROJECT_DIR,
        laneProjectDefaultsFor: (_bot: string, _user: string, dir: string) =>
          dir === PROJECT_DIR
            ? makeProjectDefaults(PROJECT_DIR, 'claude-opus-project-a', 'bypassPermissions', 'telegram-channel-project:a')
            : null,
      } as unknown as ImSessionNamespace,
      { projectSwitching: true },
    );

    const created = await laneRepo.createSession('bot1', 'u1');
    expect(created.workingDir).toBe(PROJECT_DIR);

    await switchSessionWorkingDir(created.id, MANAGED_DIR, 'dialogue');

    const firstNew = await laneRepo.createFreshSession!(
      'bot1',
      'u1',
      undefined,
      await laneRepo.prepareNewSession('bot1', 'u1'),
    );
    expect(firstNew.current).toMatchObject({
      workingDir: MANAGED_DIR,
      workspaceKind: 'dialogue',
    });
    expect(await kindOf(firstNew.current.id)).toBe('dialogue');

    const secondNew = await laneRepo.createFreshSession!(
      'bot1',
      'u1',
      undefined,
      await laneRepo.prepareNewSession('bot1', 'u1'),
    );
    expect(secondNew.current).toMatchObject({
      workingDir: MANAGED_DIR,
      workspaceKind: 'dialogue',
    });
    expect(await kindOf(secondNew.current.id)).toBe('dialogue');
  });

  it('imDefaultRoute 为 null 的旧任务在默认项目 A 始终配置时，经 /project 选 B 后发 /new 仍留在 B', async () => {
    initRotateTables();
    const laneRepo = createImSessionRepo(
      { agentKind: 'claude-code' } as ImOrchestratorConfig,
      {
        ...ns,
        laneWorkingDirFor: async () => PROJECT_DIR,
        laneProjectDefaultsFor: (_bot: string, _user: string, dir: string) =>
          dir === PROJECT_DIR
            ? makeProjectDefaults(PROJECT_DIR, 'claude-opus-project-a', 'bypassPermissions', 'telegram-channel-project:a')
            : null,
      } as unknown as ImSessionNamespace,
      { projectSwitching: true },
    );

    const created = await laneRepo.createSession('bot1', 'u1');
    await db.update(sessions).set({ imDefaultRoute: null }).where(eq(sessions.id, created.id));
    await switchSessionWorkingDir(created.id, PROJECT_DIR_B, 'project');

    const rotated = await laneRepo.createFreshSession!(
      'bot1',
      'u1',
      undefined,
      await laneRepo.prepareNewSession('bot1', 'u1'),
    );
    expect(rotated.current).toMatchObject({
      workingDir: PROJECT_DIR_B,
      workspaceKind: 'project',
    });
    expect(await kindOf(rotated.current.id)).toBe('project');
  });

  it('默认项目 A 始终配置时，经 /project 选 B 后再经历手动改模型或默认路由同步重写记录，/new 仍留在 B', async () => {
    initRotateTables();
    const {
      buildImDefaultRouteRecord,
      buildImManualRouteOverrideRecord,
      parseImDefaultRouteRecord,
      preserveImWorkspaceOrigin,
    } = await import('../channelDefaultRoute');
    const laneRepo = createImSessionRepo(
      { agentKind: 'claude-code' } as ImOrchestratorConfig,
      {
        ...ns,
        laneWorkingDirFor: async () => PROJECT_DIR,
        laneProjectDefaultsFor: (_bot: string, _user: string, dir: string) =>
          dir === PROJECT_DIR
            ? makeProjectDefaults(PROJECT_DIR, 'claude-opus-project-a', 'bypassPermissions', 'telegram-channel-project:a')
            : null,
      } as unknown as ImSessionNamespace,
      { projectSwitching: true },
    );

    const created = await laneRepo.createSession('bot1', 'u1');
    await switchSessionWorkingDir(created.id, PROJECT_DIR_B, 'project');

    const afterSwitch = (await db.select({ imDefaultRoute: sessions.imDefaultRoute }).from(sessions).where(eq(sessions.id, created.id)))[0]!;
    const parsedAfterSwitch = parseImDefaultRouteRecord(afterSwitch.imDefaultRoute);
    expect(parsedAfterSwitch?.workspaceOrigin).toBe('manual');

    await db
      .update(sessions)
      .set({
        imDefaultRoute: buildImDefaultRouteRecord(
          'fp-synced',
          { agentKind: 'codex', model: 'gpt-6.2-sol', providerId: 'openai', effort: 'high' },
          undefined,
          preserveImWorkspaceOrigin(parsedAfterSwitch),
        ),
      })
      .where(eq(sessions.id, created.id));

    const afterSyncNew = await laneRepo.createFreshSession!(
      'bot1',
      'u1',
      undefined,
      await laneRepo.prepareNewSession('bot1', 'u1'),
    );
    expect(afterSyncNew.current).toMatchObject({
      workingDir: PROJECT_DIR_B,
      workspaceKind: 'project',
    });

    const afterFirstNewRow = (await db.select({ imDefaultRoute: sessions.imDefaultRoute }).from(sessions).where(eq(sessions.id, afterSyncNew.current.id)))[0]!;
    await db
      .update(sessions)
      .set({
        imDefaultRoute: buildImManualRouteOverrideRecord(
          { agentKind: 'claude-code', model: 'claude-sonnet-5', providerId: 'anthropic', effort: 'high' },
          preserveImWorkspaceOrigin(afterFirstNewRow.imDefaultRoute),
        ),
      })
      .where(eq(sessions.id, afterSyncNew.current.id));

    const afterManualModelNew = await laneRepo.createFreshSession!(
      'bot1',
      'u1',
      undefined,
      await laneRepo.prepareNewSession('bot1', 'u1'),
    );
    expect(afterManualModelNew.current).toMatchObject({
      workingDir: PROJECT_DIR_B,
      workspaceKind: 'project',
    });
  });
});
