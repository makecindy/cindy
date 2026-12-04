/**
 * A project-mode teammate's workspace is also where native engines load its rules from
 * (cwd), independently of whether the project catalog lists it — that half is upstream's
 * (#14485). What this file pins down is the other half: an unreadable workspace is not a
 * missing one. Only an absent folder may fall back to a dialogue directory; any other
 * I/O failure has to reach the caller, or the teammate silently moves out of its project.
 *
 * 新增测试的价值门槛（engineering-conventions §3.2）：
 * - 生产入口与可观察结果：`privateBotWorkspace()` 与 `prepareBotWorkspaceRuntime()` 的真实入口；
 *   用户可见的是伙伴会话开不开、会话行的工作目录落哪儿。
 * - Bug／规则依据：#14376。修复前 `isExistingDirectory()` 把所有 stat 失败都当「目录不存在」，
 *   伙伴被静默挪进对话会话，规则与产出落到项目外面。
 * - 现有覆盖缺口：`botWorkspaceRuntimePlan.test.ts` 的 fixture 是纯 `deps` 注入（没有真实目录，
 *   也没有会话行）；`botCanonicalSession.test.ts` 走 IPC 创建会话、fixture 是另一套
 *   `bot_profiles` / `bot_profile_versions` 表。两处都没有「工作区真实存在但 stat 失败」这条路径。
 * - 最小失败输入：伙伴工作区目录存在，`node:fs/promises` 的 `stat` 抛 `EACCES`（桩在 syscall 层，
 *   `isExistingDirectory()` 本身真跑）；修复前返回 `projectDir: null` 并写入对话工作目录，
 *   现在这一轮失败、会话行保持原样。这条失败还要跨 IPC 边界：四个 `localDb/ipc` handler 直接
 *   调 `privateBotWorkspace`，裸 fs 错误会把工作区绝对路径带进 renderer、且 `Error.code`
 *   过不了进程边界，所以对外翻译成 `PRECONDITION_FAILED`，原始 errno 留在 `cause` 上。
 * - tier：unit（进程内 `better-sqlite3` 内存库 + 真实临时目录，不触网、不起子进程）。
 * - 实测耗时：`pnpm --dir apps/desktop exec vitest run src/main/maker-ipc/__tests__/botProjectModeWorkspace.test.ts`
 *   → 4 条用例，墙钟 2.26s（用例本身 18ms，其余是模块收集）。
 *
 * 为什么不并入 `botWorkspaceRuntimePlan.test.ts`（只有 3 条用例的新文件必须说明）：
 * 那个文件用 `/owner-root` 这种静态路径和纯函数 deps 断言「选哪个目录」，没有真实目录、
 * 没有会话行；这里要断言「stat 真的失败时失败要冒出来」，既需要真实 `mkdtemp()` 工作区，
 * 也需要会话行与 `bot_session_links` 才能驱动 `prepareBotWorkspaceRuntime`。把两套 fixture
 * 塞进同一个文件会让原本 20ms 的纯注入用例也付 SQLite 与真实 I/O 的准备成本。
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  sqlite: null as import('better-sqlite3').Database | null,
  client: null as { drizzle: unknown } | null,
  owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  boundary: false,
  dialogueRoot: '',
  // Per-case syscall behaviour: the helper under test must run for real.
  statFails: false,
  /** Only this path fails, so the other probe in the same run still sees a real answer. */
  statFailsFor: '' as string,
}));

// Stub the syscall, not the helper: the regression is the error classification inside
// `isExistingDirectory()`, so that function has to run for real.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: async (...args: Parameters<typeof actual.stat>) => {
      if (h.statFails || (h.statFailsFor && String(args[0]) === h.statFailsFor)) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return actual.stat(...args);
    },
  };
});

vi.mock('electron', () => ({ app: { getPath: () => '/legacy-user-data' } }));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: () => '/owner-root',
  activeOwnerScopeKey: () => 'bot-project-catalog-owner:1',
  getActiveDataOwnerPushStamp: () => ({ ...h.owner }),
  isAppSessionBoundaryPending: () => h.boundary,
}));
vi.mock('../../localDb/client/current.js', () => ({
  // One stable client object: the account guard compares it by identity.
  getDbClient: () => h.client,
  tryGetDbClient: () => h.client,
}));
vi.mock('../../dialogue-workspace-settings.js', () => ({
  dialogueWorkspaceRoots: () => [h.dialogueRoot],
}));
vi.mock('../../sidebarSettingsStoreCore.js', () => ({
  loadSidebarSettingsSnapshot: () => ({ ...h.owner, hiddenProjectKeys: [] }),
  setLocalProjectHidden: vi.fn(),
}));
vi.mock('../../mcp-integrations/projectManagementCore.js', () => ({ registeredTaskProject: vi.fn(async () => null) }));

import { privateBotWorkspace, prepareBotWorkspaceRuntime } from '../botWorkspaceRuntime.js';
import type { MakerSessionCreateOpts } from '../sessionRequest.js';

describe('an unreadable project-mode workspace is not a missing one', () => {
  let ownerRoot: string;
  let workspace: string;

  beforeEach(async () => {
    const { drizzle } = await import('drizzle-orm/better-sqlite3');
    h.statFails = false;
    h.statFailsFor = '';
    ownerRoot = await mkdtemp(path.join(os.tmpdir(), 'cindy-bot-project-'));
    workspace = path.join(ownerRoot, 'bots', 'mimi', 'workspace');
    await mkdir(workspace, { recursive: true });
    h.dialogueRoot = path.join(ownerRoot, 'dialogues');
    h.owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
    h.boundary = false;
    h.sqlite = new Database(':memory:');
    h.client = { drizzle: drizzle(h.sqlite) };
    h.sqlite.exec(`
      CREATE TABLE recent_workdirs (path TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, working_dir TEXT, workspace_kind TEXT, project_dir TEXT,
        source TEXT, remote_host_id TEXT, agent_kind TEXT, orca_role TEXT, created_at INTEGER
      );
      CREATE TABLE bot_session_links (
        id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, session_id TEXT NOT NULL, profile_version INTEGER,
        role TEXT NOT NULL, route_key TEXT, created_at INTEGER, archived_at INTEGER
      );
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, current_version INTEGER NOT NULL);
      CREATE TABLE bot_profile_versions (bot_id TEXT NOT NULL, version INTEGER NOT NULL, capabilities_json TEXT NOT NULL);
      INSERT INTO bot_profiles VALUES ('mimi', 1);
      INSERT INTO bot_profile_versions VALUES ('mimi', 1, '{"projectMode":true}');
      INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key) VALUES ('l1', 'mimi', 'mimi-main', 'canonical', NULL);
      INSERT INTO sessions (id, working_dir, workspace_kind, project_dir, created_at) VALUES ('mimi-main', '/dialogues/mimi-main', 'dialogue', NULL, 1);
    `);
  });

  afterEach(async () => {
    h.client = null;
    h.sqlite?.close();
    h.sqlite = null;
    await rm(ownerRoot, { recursive: true, force: true });
  });

  it('opening the teammate chat fails instead of moving it into a dialogue directory', async () => {
    h.statFails = true;

    // 这四个 handler 都在 IPC 边界上：裸 fs 错误会把工作区的绝对路径带到 renderer，
    // 而且跨进程后 `Error.code` 已经丢了。对外只留可识别的 IPC code。
    const error = (await privateBotWorkspace('mimi', true, {
      ownerUserDataPath: () => ownerRoot,
    }).catch((cause: unknown) => cause)) as { code?: string; message?: string; cause?: { code?: string } };
    expect(error.code).toBe('PRECONDITION_FAILED');
    expect(error.message).not.toContain(ownerRoot);
    // main 自己排障仍拿得到原始的 errno。
    expect(error.cause?.code).toBe('EACCES');
  });

  it('leaves the session in place when the workspace cannot be read', async () => {
    const opts = { id: 'mimi-main', workingDir: '/dialogues/mimi-main', workspaceKind: 'dialogue' } as MakerSessionCreateOpts;
    h.statFails = true;

    await expect(prepareBotWorkspaceRuntime(opts, {
      ownerUserDataPath: () => ownerRoot,
    })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    // The session keeps its own workspace: no silent move into a dialogue directory.
    expect(h.sqlite!.prepare('SELECT workspace_kind, project_dir, working_dir FROM sessions WHERE id = ?').get('mimi-main'))
      .toEqual({ workspace_kind: 'dialogue', project_dir: null, working_dir: '/dialogues/mimi-main' });
  });

  // 反面：目录真的不在（伙伴还没有工作区）仍然退到对话会话，这是既有行为。
  it('still falls back when the workspace folder is absent', async () => {
    await rm(workspace, { recursive: true, force: true });

    await expect(prepareBotWorkspaceRuntime(
      { id: 'mimi-main', workingDir: '/dialogues/mimi-main', workspaceKind: 'dialogue' } as MakerSessionCreateOpts,
      { ownerUserDataPath: () => ownerRoot, dialogueWorkspace: () => '/dialogues/mimi-main' },
    )).resolves.toBeUndefined();

    expect(h.sqlite!.prepare('SELECT workspace_kind, working_dir FROM sessions WHERE id = ?').get('mimi-main'))
      .toEqual({ workspace_kind: 'dialogue', working_dir: '/dialogues/mimi-main' });
  });

  // 伙伴工作区不在、退回已保存的对话目录时还要再探一次；那一路同样是 IPC 边界。
  it('sanitizes an unreadable stored dialogue directory too', async () => {
    // 伙伴自己的工作区不存在，才会退到已保存的对话目录。
    await rm(workspace, { recursive: true, force: true });
    // 受管对话目录的形状是 <root>/<dayKey>/<sessionId>。
    const stored = path.join(ownerRoot, 'dialogues', '2026-01-01', 'mimi-main');
    await mkdir(stored, { recursive: true });
    h.sqlite!.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(stored, 'mimi-main');
    // 伙伴工作区那条走真实 ENOENT，只有已保存的对话目录读不出来。
    h.statFailsFor = stored;

    const error = (await prepareBotWorkspaceRuntime(
      { id: 'mimi-main', workingDir: stored, workspaceKind: 'dialogue' } as MakerSessionCreateOpts,
      { ownerUserDataPath: () => ownerRoot },
    ).catch((cause: unknown) => cause)) as { code?: string; message?: string };
    expect(error.code).toBe('PRECONDITION_FAILED');
    expect(error.message).not.toContain(ownerRoot);
  });
});
