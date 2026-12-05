/**
 * sessionRepoWorkspaceKind.test.ts
 * ---------------------------------------------------------------------------
 * `/project` 把 IM 会话切到项目目录后, 这条行的 `workspaceKind='project'` 是
 * **用户的显式选择**。它归档后被新消息复活(或撞上 createSession 的 upsert
 * 冲突分支)时, 渠道声明的默认归属曾经无条件盖回 'dialogue' —— 于是:
 *   - sidebar 里会话跳出项目分组, 而 workingDir 仍指着那个项目;
 *   - 两个 bot 的 `/project`、`/settings` 把真项目报成「对话」。
 *
 * 这里跑的是**真 SQLite**, 不是能接住任何写法的假 db: 修复用的是一条
 * `case when ... end` SET 表达式(避免读改写的并发覆盖), 而 CASE 里引用
 * `sessions.working_dir` 在 `ON CONFLICT DO UPDATE` 的 SET 子句里到底指哪一行,
 * 只有真 SQLite 答得准。表结构由 `getTableConfig(sessions)` 从生产 schema
 * 现推, 不手抄 —— 手抄的列会跟着 schema 漂移, 测试照绿。
 */

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMainLocale } from '../../../i18n.desktop';

// 新任务经公共入口 openSession(模型准入)—— 准入本身由 sessionOpening 的测试覆盖, 这里
// 只把准入前的路由原样透传给建行回调。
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
  // openChannelSession 会先问「最终模型接不接受这个渠道默认档位」；这些用例构造的是合法路由，
  // 放行即可（判定细节在 openChannelSession 自己的用例里）。缺这个导出会让 Vitest 在
  // openSession 被调用前抛 missing-export，整个分片红。
  isImEffortAcceptedByModel: vi.fn(() => true),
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
  getDbClient: () => ({ drizzle: db }),
  getCurrentDbClientSnapshot: () => account.current,
}));

import { broadcastSessionCreated, broadcastSessionPatched } from '../sessionBroadcast';
import { bindImRuntimeFixture } from '../../__tests__/bindImRuntimeFixture';

bindImRuntimeFixture({ sessionCreated: broadcastSessionCreated, sessionPatched: broadcastSessionPatched });

const { sessions } = await import('../../../localDb/schema');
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

/** 从生产 schema 现推 CREATE TABLE —— 列跟着 schema 走, 不手抄。 */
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

function repo() {
  return createImSessionRepo({ agentKind: 'claude-code' } as ImOrchestratorConfig, ns, {
    projectSwitching: true,
  });
}

/** 不开 `/project` 的渠道(微信这类): 只有一个托管目录, 而它用户可改。 */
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
  raw.exec(createTableSql());
  db = drizzle(raw);
});


// 这些用例断言中文控制文案：显式切到 zh-CN，结束后复位为 en。
beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => setMainLocale('en'));

describe('workspaceKind 在复活 / upsert 冲突时的归属', () => {
  it('`/project` 切出去的行复活后仍留在项目分组', async () => {
    const r = repo();
    const created = await r.createSession('bot1', 'u1');
    expect(await kindOf(created.id)).toBe('dialogue');

    // 用户 /project 切到真实项目目录
    await switchSessionWorkingDir(created.id, PROJECT_DIR, 'project');
    expect(await kindOf(created.id)).toBe('project');

    // 桌面端归档 → 用户从 Telegram 再发一条消息
    await db.update(sessions).set({ status: 'archived' });
    const revived = await r.findActiveSession('bot1', 'u1');

    expect(await kindOf(created.id)).toBe('project');
    // 返回值必须与库里一致 —— caller 拿它直接渲染 /project、/settings 的显示名
    expect(revived?.workspaceKind).toBe('project');
    expect(revived?.workingDir).toBe(PROJECT_DIR);
  });

  it('还留在托管目录里的老行, 复活时照旧被校正成渠道归属', async () => {
    const r = repo();
    const created = await r.createSession('bot1', 'u1');
    // 老版本留下的默认值
    await db.update(sessions).set({ workspaceKind: 'project', status: 'archived' });

    const revived = await r.findActiveSession('bot1', 'u1');

    expect(await kindOf(created.id)).toBe('dialogue');
    expect(revived?.workspaceKind).toBe('dialogue');
  });

  it('老版本刷坏的存量行(dialogue + 项目目录)读出来就是项目, 不用等归档', async () => {
    // 这批行是老版本的复活/upsert 无条件写 'dialogue' 留下的: workingDir 还在项目
    // 里, 归属却成了「对话」。只保护未来的复活救不了它们 —— 只要用户不再归档一次
    // 就永远显示成「对话」。只读路径按目录现算, 立刻自愈。
    const r = repo();
    const created = await r.createSession('bot1', 'u1');
    await db
      .update(sessions)
      .set({ workingDir: PROJECT_DIR, workspaceKind: 'dialogue' });

    expect((await r.peekSession('bot1', 'u1'))?.workspaceKind).toBe('project');
    expect((await r.findActiveSession('bot1', 'u1'))?.workspaceKind).toBe('project');
  });

  it('active 的存量脏行就地回写, 不必等它哪天被归档', async () => {
    // sidebar 的分组直接投影 DB 那一列(localDb/mapper.ts), 只在返回值上现算的话,
    // 桌面端看到的这条会话会一直待在「对话」分组 —— 而它是 active, 可能永远等不到
    // 那次归档。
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

  it('存量脏行下一次复活时把库里那一列也修好', async () => {
    const r = repo();
    const created = await r.createSession('bot1', 'u1');
    await db
      .update(sessions)
      .set({ workingDir: PROJECT_DIR, workspaceKind: 'dialogue', status: 'archived' });

    await r.findActiveSession('bot1', 'u1');

    // sidebar 的归组读的是这一列, 不修它会话就一直待在「对话」分组。
    expect(await kindOf(created.id)).toBe('project');
  });

  it('不开 /project 的渠道: 用户改过托管目录后, 已有对话不被判成项目', async () => {
    // 微信的「新对话工作目录」用户可以在设置页改或重置, 而已有会话按产品契约保留
    // 旧目录直到 /new。此时 ensureWorkingDir 返回的是新目录 —— 按「目录不等于托管
    // 目录 ⟺ 项目」去判, 一条合法的对话会话立刻被判成项目, 还会被写进库里, 下一条
    // 普通消息就把它挪进项目分组。
    const OLD_DIR = '/tmp/wechat-working-dir/old';
    const NEW_DIR = '/tmp/wechat-working-dir/new';
    const r = wechatRepo(OLD_DIR);
    const created = await r.createSession('bot1', 'u1');
    expect(await kindOf(created.id)).toBe('dialogue');

    // 用户在设置页改了目录; 已有会话仍留在旧目录。
    const moved = wechatRepo(NEW_DIR);
    expect((await moved.peekSession('bot1', 'u1'))?.workspaceKind).toBe('dialogue');
    expect((await moved.findActiveSession('bot1', 'u1'))?.workspaceKind).toBe('dialogue');
    expect(await kindOf(created.id)).toBe('dialogue');
  });

  /**
   * 个人飞书 bot 的按群设置(2026-11-23): 生产入口 prepareNewSession / resetSessionToDefaults。
   * 群设置的项目只在新建与 `/new` 时生效, 设置之后已有任务不被悄悄挪走(与微信「工作目录」
   * 同一规则); 群固定的模型路由交给默认解析。缺口: 现有用例只有渠道托管目录与 `/project`。
   * 最小失败输入: 群 lane 建好任务后给它设项目, 再查一次、再 `/new` 一次。tier: unit(真 SQLite)。
   */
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
    );

    laneDir = PROJECT_DIR;
    expect((await laneRepo.findActiveSession('bot1', 'g/oc_1'))?.workingDir).toBe(MANAGED_DIR);

    const prepared = await laneRepo.prepareNewSession('bot1', 'g/oc_1');
    await resetSessionToDefaults(created.id, {} as ImOrchestratorConfig, prepared, 'telegram');
    const [row] = await db.select().from(sessions);
    expect(row!.workingDir).toBe(PROJECT_DIR);
    expect(row!.workspaceKind).toBe('project');

    // PR #12287: 解除群项目绑定后，下次 /new 应回到托管对话目录并更新侧栏归组。
    laneDir = null;
    const dialogue = await laneRepo.prepareNewSession('bot1', 'g/oc_1');
    await resetSessionToDefaults(created.id, {} as ImOrchestratorConfig, dialogue, 'telegram');
    const [reset] = await db.select().from(sessions);
    expect(reset).toMatchObject({ workingDir: MANAGED_DIR, workspaceKind: 'dialogue' });
  });

  /**
   * 绑定项目的群新任务跟随那个项目的设置(2026-11-23 用户裁决: 只有没绑项目的群才用渠道
   * 「新对话配置」)。生产入口 prepareNewSession: 路由键固定的路由 > 项目设置 > 渠道设置; 项目
   * 的权限档交给渠道的 permissionModeFor 按自己的优先级采用。缺口: 上一条只覆盖固定路由。
   * 最小失败输入: 同一个项目群, 先不固定路由、再固定路由各建一次。tier: unit(真 SQLite)。
   */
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
    expect(permissionModeFor).toHaveBeenLastCalledWith('g/oc_1', 'bypassPermissions', 'bot1');

    fixedRoute = { agentKind: 'codex', model: 'gpt-6.2-sol', providerId: null, agentDeviceId: null, effort: 'low' };
    resolveProject.mockClear();
    const fixed = await laneRepo.prepareNewSession('bot1', 'g/oc_1');
    expect(resolveProject).not.toHaveBeenCalled();
    // 固定路由走渠道解析(这里的替身返回 claude-opus-4-8), 权限仍按项目档位交给渠道决定。
    expect(fixed.model).toBe('claude-opus-4-8');
    expect(fixed.permissionMode).toBe('bypassPermissions');
  });

  it('createSession 撞上残留行时同样不动用户选的项目归属', async () => {
    const r = repo();
    const created = await r.createSession('bot1', 'u1');
    await switchSessionWorkingDir(created.id, PROJECT_DIR, 'project');
    await db.update(sessions).set({ status: 'deleted' });

    // 并发首消息 / 桌面端软删后的重建都会走 onConflictDoUpdate 分支
    const again = await r.createSession('bot1', 'u1');

    expect(again.id).toBe(created.id);
    expect(await kindOf(created.id)).toBe('project');
    expect(again.workingDir).toBe(PROJECT_DIR);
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
