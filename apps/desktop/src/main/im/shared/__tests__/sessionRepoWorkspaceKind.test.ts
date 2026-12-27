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
