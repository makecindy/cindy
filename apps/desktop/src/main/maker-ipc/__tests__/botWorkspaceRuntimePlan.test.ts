import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sqlite: null as import('better-sqlite3').Database | null }));

vi.mock('../../mcp-integrations/projectManagementCore.js', () => ({ registeredTaskProject: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => '/legacy-user-data' } }));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: () => '/owner-root',
  activeOwnerScopeKey: () => 'bot-workspace-test-owner:1',
}));
vi.mock('../../localDb/client/current.js', async () => {
  const { drizzle } = await import('drizzle-orm/better-sqlite3');
  return { getDbClient: () => ({ drizzle: drizzle(h.sqlite!) }) };
});

import { BotPlanWorkDirUnavailableError, prepareBotWorkspaceRuntime } from '../botWorkspaceRuntime.js';
import type { MakerSessionCreateOpts } from '../sessionRequest.js';

function opts(id: string): MakerSessionCreateOpts {
  return { id, workingDir: '/somewhere/else', workspaceKind: 'project', remoteHostId: 'remote-1' } as MakerSessionCreateOpts;
}

describe('prepareBotWorkspaceRuntime for 分工 Sessions', () => {
  const ensureWorkspaceDir = vi.fn(async () => '/owner-root/bots/mimi/workspace');
  const directories = new Set(['/work/site-wt']);
  const deps = { ensureWorkspaceDir, ownerUserDataPath: () => '/owner-root', dialogueWorkspace: () => '/dialogues/session', registeredProject: async (dir: string) => dir, isDirectory: async (dir: string) => directories.has(dir) };

  beforeEach(() => {
    ensureWorkspaceDir.mockClear();
    h.sqlite = new Database(':memory:');
    h.sqlite.exec(`
      CREATE TABLE bot_session_links (
        id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, session_id TEXT NOT NULL, profile_version INTEGER,
        role TEXT NOT NULL, route_key TEXT, created_at INTEGER, archived_at INTEGER
      );
      CREATE TABLE bot_group_plans (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL, status TEXT NOT NULL, request_text TEXT NOT NULL,
        organizer_bot_id TEXT NOT NULL, organizer_name TEXT NOT NULL, current_step INTEGER,
        work_dir TEXT, branch TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO bot_group_plans VALUES
        ('p1', 'g1', 'running', 'x', 'mimi', '咪咪', 0, '/work/site-wt', 'cindy/a', 1, 1),
        ('p2', 'g1', 'running', 'x', 'mimi', '咪咪', 0, '/work/gone', NULL, 1, 1),
        ('p3', 'g1', 'proposed', 'x', 'mimi', '咪咪', NULL, NULL, NULL, 1, 1);
      INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key) VALUES
        ('a', 'mimi', 'canonical', 'canonical', NULL),
        ('b', 'mimi', 'lane', 'group', 'group:g1'),
        ('c', 'mimi', 'step', 'group', 'group:g1:plan:p1'),
        ('d', 'mimi', 'step-gone', 'group', 'group:g1:plan:p2'),
        ('e', 'mimi', 'step-unstarted', 'group', 'group:g1:plan:p3'),
        ('f', 'mimi', 'step-wrong-group', 'group', 'group:g2:plan:p1'),
        ('g', 'v2', 'v2-main', 'canonical', NULL);
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, current_version INTEGER NOT NULL);
      CREATE TABLE bot_profile_versions (bot_id TEXT NOT NULL, version INTEGER NOT NULL, capabilities_json TEXT NOT NULL);
      INSERT INTO bot_profiles VALUES ('mimi', 1), ('v2', 2);
      INSERT INTO bot_profile_versions VALUES ('mimi', 1, '{}'), ('v2', 1, '{}'), ('v2', 2, '{"projectMode":true}');
      CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT, workspace_kind TEXT, project_dir TEXT, created_at INTEGER);
      INSERT INTO sessions VALUES ('v2-main', '/owner-root/bots/v2/workspace', 'dialogue', NULL, 1);
    `);
  });

  afterEach(() => h.sqlite?.close());

  it('keeps Bot main Sessions and group lanes in the Home workspace', async () => {
    for (const id of ['canonical', 'lane']) {
      const o = opts(id);
      await prepareBotWorkspaceRuntime(o, deps);
      expect(o).toMatchObject({ workingDir: '/owner-root/bots/mimi/workspace', workspaceKind: 'dialogue', remoteHostId: undefined });
    }
  });

  it('runs a V2 teammate\'s chats as project sessions so the tasks they open stay in its project', async () => {
    const o = opts('v2-main');
    await prepareBotWorkspaceRuntime(o, deps);
    expect(o).toMatchObject({ workingDir: path.join('/owner-root', 'bots', 'v2', 'workspace'), workspaceKind: 'project', projectDir: path.join('/owner-root', 'bots', 'v2', 'workspace') });
    expect(h.sqlite!.prepare('SELECT workspace_kind, project_dir FROM sessions WHERE id = ?').get('v2-main'))
      .toEqual({ workspace_kind: 'project', project_dir: path.join('/owner-root', 'bots', 'v2', 'workspace') });
  });

  it('falls back to dialogue storage when the unregistered buddy directory is missing on resume', async () => {
    const o = opts('v2-main');
    await prepareBotWorkspaceRuntime(o, { ...deps, registeredProject: async () => null });
    expect(o).toMatchObject({ workspaceKind: 'dialogue', projectDir: undefined, workingDir: '/dialogues/session' });
    expect(ensureWorkspaceDir).not.toHaveBeenCalled();
    expect(h.sqlite!.prepare('SELECT project_dir FROM sessions WHERE id = ?').get('v2-main'))
      .toEqual({ project_dir: null });
  });

  it("runs a 分工 Session in its plan's recorded directory", async () => {
    const o = opts('step');
    await prepareBotWorkspaceRuntime(o, deps);
    expect(o).toMatchObject({ workingDir: '/work/site-wt', workspaceKind: 'project', remoteHostId: undefined });
    expect(ensureWorkspaceDir).not.toHaveBeenCalled();
  });

  it('fails instead of falling back to Home when the plan directory is unusable', async () => {
    for (const id of ['step-gone', 'step-unstarted', 'step-wrong-group']) {
      const o = opts(id);
      await expect(prepareBotWorkspaceRuntime(o, deps)).rejects.toBeInstanceOf(BotPlanWorkDirUnavailableError);
      expect(o.workingDir).toBe('/somewhere/else');
    }
  });

  it('leaves Sessions without a Bot link untouched', async () => {
    const o = opts('plain');
    await prepareBotWorkspaceRuntime(o, deps);
    expect(o).toMatchObject({ workingDir: '/somewhere/else', workspaceKind: 'project', remoteHostId: 'remote-1' });
  });

  // 测试价值
  // - 生产入口与可观察结果：prepareBotWorkspaceRuntime 在伙伴项目目录探测抛 EACCES 时抛出的错误——
  //   IPC code 仍是 PRECONDITION_FAILED，同时 message 带 BOT_WORKDIR_UNAVAILABLE 标记。
  // - Bug／规则依据：#14502 review（chatgpt-codex-connector，2026-12-04）：坏目录被压成
  //   LAZY_CREATE_FAILED 后，modelGroupFailureScope 会把没有标记的文本当模型故障，逐个换候选重试同一个读不出的目录。
  // - 现有覆盖缺口：既有用例只覆盖「目录不在」与分组计划目录不可用，没有覆盖项目目录探测抛 errno。
  // - 最小失败输入：isDirectory 抛 { code: 'EACCES' }，项目模式下 resume 一个未登记项目的伙伴主聊。
  // - tier：unit（进程内假 fs 与内存 SQLite，无真实等待）。
  it('marks an unreadable buddy project directory so model fallback leaves it alone', async () => {
    const o = opts('v2-main');
    const unreadable = Object.assign(new Error('EACCES: permission denied, stat /owner-root/bots/v2/workspace'), { code: 'EACCES' });
    await expect(prepareBotWorkspaceRuntime(o, {
      ...deps,
      registeredProject: async () => null,
      isDirectory: async () => { throw unreadable; },
    })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringContaining('[BOT_WORKDIR_UNAVAILABLE]'),
      cause: unreadable,
    });
    expect(o.workingDir).toBe('/somewhere/else');
  });
});
