/**
 * 测试价值：
 * - 生产入口与可观察结果：经 `createDedicatedScheduleSessionProvisioner`（Desktop 与 Node Host 共用唯一实现）
 *   验证 `schedule_create({ dedicatedSession })` 的 DB 建行、权限继承、worktree 自动/严格/禁用分流、
 *   commit 延迟广播、rollback 清理及来源任务安全拒绝。
 * - 回归依据：多 PR 并行或 /goal 中自动跟进需零 LLM 轮次原子新建独立任务并绑定调度，避免降级依赖
 *   Agent 读 todo 调 send_to_session 或误将多个 PR 绑进同一会话。
 * - 既有覆盖缺口：此前无原生 dedicatedSession 宿主配置器的单测，未覆盖非 git 工作区 'auto' 回退、
 *   未登记 worktree fail-closed、权限档防提权、异步/快路径回滚及来源会话准入。
 * - 最小失败输入：内存 SQLite + 伪造 worktree 端口，分别以普通 git 仓、非 git 目录、
 *   未登记 worktree、已有托管 worktree、对话任务和受限来源任务调用 provisioner。tier: unit。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq } from 'drizzle-orm';
import { getTableConfig, type AnySQLiteTable } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../localDb/dialogueWorkspace.js', () => ({
  ensureDialogueWorkspaceDir: (id: string) => `/dialogue/${id}`,
}));

import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import * as schema from '../../localDb/schema.js';
import { setSessionOpeningModelAdmission } from '../../localDb/sessionOpening.js';
import { sessionCreateToRow } from '../../localDb/mapper.js';
import type { CreateWorktreeResp, DetectCwdResp, WorktreeMeta } from '../../worktree/types.js';
import { createDedicatedScheduleSessionProvisioner } from '../dedicatedScheduleSession.js';

const { botSessionLinks, messages, sessions } = schema;

function createSqliteTableFromDrizzle(db: Database.Database, table: AnySQLiteTable): void {
  const config = getTableConfig(table);
  const cols = config.columns.map((col) => {
    const parts = [`"${col.name}"`, col.getSQLType()];
    if (col.primary) parts.push('PRIMARY KEY');
    return parts.join(' ');
  });
  db.exec(`CREATE TABLE "${config.name}" (${cols.join(', ')})`);
}

describe('createDedicatedScheduleSessionProvisioner', () => {
  let tmpDir = '';
  let sqlite: Database.Database | null = null;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dedicated-schedule-session-'));
    sqlite = new Database(':memory:');
    createSqliteTableFromDrizzle(sqlite, sessions);
    createSqliteTableFromDrizzle(sqlite, botSessionLinks);
    createSqliteTableFromDrizzle(sqlite, messages);
    const client = createDbClientForHandle({
      db: sqlite,
      drizzle: drizzle(sqlite, { schema }),
    });
    setCurrentDbClient(client, 'test-owner');
    setSessionOpeningModelAdmission(async (body) => ({
      ...body,
      model: body.model || 'claude-sonnet-4-6',
      effort: body.effort ?? '',
    }));
  });

  afterEach(() => {
    clearCurrentDbClient();
    sqlite?.close();
    sqlite = null;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function seedSourceSession(
    id: string,
    overrides: Partial<typeof sessions.$inferInsert> = {},
  ) {
    const db = drizzle(sqlite!, { schema });
    const base = sessionCreateToRow(id, {
      title: 'Source task',
      agentKind: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
      permissionMode: 'auto',
      workspaceKind: 'project',
      projectDir: '/repo',
      workingDir: '/repo',
    }, Date.now());
    await db
      .insert(sessions)
      .values({ ...base, ...overrides })
      .run();
  }

  function makeWorktreeMeta(sessionId: string, wtPath: string, baseRepo = '/repo'): WorktreeMeta {
    return {
      sessionId,
      baseRepo,
      path: wtPath,
      branch: `cindy/${sessionId}`,
      name: sessionId,
      sourceBranch: 'origin/main',
      createdAt: new Date().toISOString(),
    };
  }

  function makeHarness(opts: {
    detectCwd?: (cwd: string) => Promise<DetectCwdResp>;
    getForSession?: (id: string) => WorktreeMeta | null;
    projectDir?: string | null;
    createWorktree?: () => Promise<CreateWorktreeResp>;
    modelGroupStart?: NonNullable<Parameters<typeof createDedicatedScheduleSessionProvisioner>[0]['modelGroupStart']>;
  } = {}) {
    const broadcastCreated = vi.fn();
    const discardedWorktrees = new Set<string>();
    const discardWorktree = vi.fn(async (sessionId: string, worktreePath: string) => {
      const db = drizzle(sqlite!, { schema });
      const row = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId)).get();
      if (!row) discardedWorktrees.add(worktreePath);
    });
    const removeEmptyDialogueDir = vi.fn();
    let seq = 0;

    const provision = createDedicatedScheduleSessionProvisioner({
      captureOwner: () => () => {},
      resolveSessionProject: async () => {
        const dir = opts.projectDir === undefined ? '/repo' : opts.projectDir;
        return dir === null ? { ok: true as const, projectDir: null } : { ok: true as const, projectDir: dir };
      },
      validateWorkingDir: async (dir) => ({ ok: true as const, dir }),
      worktree: {
        getForSession: opts.getForSession ?? (() => null),
        listAll: () => [],
        detectCwd:
          opts.detectCwd ??
          (async () => ({
            gitInstalled: true,
            isGitRepo: true,
            repoRoot: '/repo',
            isInsideWorktree: false,
            currentBranch: 'main',
          })),
        suggestName: async () => 'pr-follow',
        listBranches: async () => ({ current: 'main', branches: ['main'] }),
        resolveCommit: async () => 'abc123',
        createWorktree: async (req) => {
          if (opts.createWorktree) return opts.createWorktree();
          return {
            ok: true as const,
            meta: makeWorktreeMeta(req.sessionId, `/repo/.cindy-worktrees/${req.name}`, req.baseRepo),
          };
        },
      },
      discardWorktree,
      removeEmptyDialogueDir,
      ...(opts.modelGroupStart ? { modelGroupStart: opts.modelGroupStart } : {}),
      broadcastCreated,
      createId: () => `dedicated-${++seq}`,
    });

    return { provision, broadcastCreated, discardWorktree, discardedWorktrees, removeEmptyDialogueDir };
  }

  it('waits for checkout before publishing a schedulable session and inherits permissionMode without escalation', async () => {
    await seedSourceSession('src-1', {
      permissionMode: 'ask',
      title: 'Main PR work',
      agentDeviceId: 'dev-remote',
    });
    const meta = makeWorktreeMeta('dedicated-1', '/repo/.cindy-worktrees/pr-647');
    const checkoutStarted = Promise.withResolvers<void>();
    const checkoutResult = Promise.withResolvers<CreateWorktreeResp>();
    const harness = makeHarness({
      createWorktree: () => {
        checkoutStarted.resolve();
        return checkoutResult.promise;
      },
    });

    const pending = harness.provision({
      sourceSessionId: 'src-1',
      title: '#647 Mac dmg build',
      useWorktree: 'auto',
    });
    await checkoutStarted.promise;
    const db = drizzle(sqlite!, { schema });
    const [beforeCheckout] = await db.select().from(sessions).where(eq(sessions.id, 'dedicated-1')).limit(1);
    expect(beforeCheckout).toBeUndefined();

    checkoutResult.resolve({ ok: true, meta });
    const result = await pending;

    expect(result.sessionId).toBe('dedicated-1');
    expect(result.worktreeStatus).toBe('ready');
    expect(result.worktreePath).toBe('/repo/.cindy-worktrees/pr-647');
    expect(harness.broadcastCreated).not.toHaveBeenCalled();

    const [row] = await db.select().from(sessions).where(eq(sessions.id, 'dedicated-1')).limit(1);
    expect(row).toBeDefined();
    expect(row!.permissionMode).toBe('ask');
    expect(row!.agentDeviceId).toBe('dev-remote');
    expect(row!.title).toBe('#647 Mac dmg build');
    expect(row!.createdBySession).toContain('src-1');
    expect(row!.workingDir).toBe(meta.path);
    expect(row!.worktreePath).toBe(meta.path);

    result.commit?.();
    expect(harness.broadcastCreated).toHaveBeenCalledExactlyOnceWith('dedicated-1');

    await result.rollback();
    expect(harness.discardWorktree).toHaveBeenCalledWith('dedicated-1', meta.path);
    const [afterRollback] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.id, 'dedicated-1'))
      .limit(1);
    expect(afterRollback).toBeUndefined();
  });

  it('fails closed without a schedulable session if checkout fails in auto mode', async () => {
    await seedSourceSession('src-bg', { permissionMode: 'plan' });
    const harness = makeHarness({
      createWorktree: async () => ({ ok: false, error: { kind: 'unknown', message: 'Checkout failed' } }),
    });

    await expect(harness.provision({
      sourceSessionId: 'src-bg',
      title: '#648 Huge repo PR',
      useWorktree: 'auto',
    })).rejects.toThrow('[WORKTREE_UNAVAILABLE] Checkout failed');
    expect(harness.broadcastCreated).not.toHaveBeenCalled();
    const db = drizzle(sqlite!, { schema });
    const [after] = await db.select().from(sessions).where(eq(sessions.id, 'dedicated-1')).limit(1);
    expect(after).toBeUndefined();
  });

  it('allows non-git workspace directories under useWorktree="auto" but fails closed when useWorktree=true or inside an unregistered worktree', async () => {
    await seedSourceSession('src-multirepo', {
      projectDir: '/workspace/Cindy',
      workingDir: '/workspace/Cindy',
    });
    const nonGit = makeHarness({
      projectDir: '/workspace/Cindy',
      detectCwd: async () => ({
        gitInstalled: true,
        isGitRepo: false,
        isInsideWorktree: false,
      }),
    });

    const autoOk = await nonGit.provision({
      sourceSessionId: 'src-multirepo',
      title: 'Multi-repo PR',
      useWorktree: 'auto',
    });
    expect(autoOk.worktreeStatus).toBe('skipped-non-git');
    expect(autoOk.worktreePath).toBeNull();

    await expect(
      nonGit.provision({
        sourceSessionId: 'src-multirepo',
        title: 'Strict worktree',
        useWorktree: true,
      }),
    ).rejects.toThrow('[WORKTREE_UNAVAILABLE]');

    const unreg = makeHarness({
      projectDir: '/workspace/Cindy',
      detectCwd: async () => ({
        gitInstalled: true,
        isGitRepo: true,
        repoRoot: '/tmp/unreg-wt',
        isInsideWorktree: true,
        currentBranch: 'feat/x',
      }),
    });
    await expect(
      unreg.provision({
        sourceSessionId: 'src-multirepo',
        title: 'Unregistered worktree',
        useWorktree: 'auto',
      }),
    ).rejects.toThrow('[WORKTREE_UNAVAILABLE]');
  });

  it('uses baseRepo instead of source task worktree when useWorktree=false', async () => {
    await seedSourceSession('src-wt', {
      projectDir: '/repo',
      workingDir: '/repo/.cindy-worktrees/src-wt',
    });
    const h = makeHarness({
      getForSession: (id) =>
        id === 'src-wt' ? makeWorktreeMeta('src-wt', '/repo/.cindy-worktrees/src-wt', '/repo') : null,
    });

    const res = await h.provision({
      sourceSessionId: 'src-wt',
      title: 'No worktree task',
      useWorktree: false,
    });
    const db = drizzle(sqlite!, { schema });
    const [row] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(row!.workingDir).toBe('/repo');
    expect(row!.worktreePath).toBeNull();
  });

  it('rejects deleted, hidden, SSH, review, plugin-page, and internal group source sessions', async () => {
    await seedSourceSession('src-deleted', { status: 'deleted' });
    await seedSourceSession('src-hidden', { hiddenAt: Date.now() });
    await seedSourceSession('src-ssh', { remoteHostId: 'ssh-1' });
    await seedSourceSession('src-review', { source: 'review' });
    await seedSourceSession('src-page', { source: 'plugin-page', agentKind: '' });
    await seedSourceSession('src-group');
    const db = drizzle(sqlite!, { schema });
    await db
      .insert(botSessionLinks)
      .values({
        id: 'link-1',
        sessionId: 'src-group',
        botId: 'bot-1',
        role: 'group',
        createdAt: Date.now(),
      })
      .run();

    const h = makeHarness();
    await expect(h.provision({ sourceSessionId: 'missing' })).rejects.toThrow('[NOT_FOUND]');
    await expect(h.provision({ sourceSessionId: 'src-deleted' })).rejects.toThrow('[NOT_FOUND]');
    await expect(h.provision({ sourceSessionId: 'src-hidden' })).rejects.toThrow('[NOT_FOUND]');
    await expect(h.provision({ sourceSessionId: 'src-ssh' })).rejects.toThrow('[UNSUPPORTED_CAPABILITY]');
    await expect(h.provision({ sourceSessionId: 'src-review' })).rejects.toThrow('[UNSUPPORTED_CAPABILITY]');
    await expect(h.provision({ sourceSessionId: 'src-page' })).rejects.toThrow('[UNSUPPORTED_CAPABILITY]');
    await expect(h.provision({ sourceSessionId: 'src-group' })).rejects.toThrow('[UNSUPPORTED_CAPABILITY]');
  });

  it('removes the unsent row before the worktree guard checks for references', async () => {
    await seedSourceSession('src-base', { permissionMode: 'auto' });
    const h = makeHarness();

    const res = await h.provision({
      sourceSessionId: 'src-base',
      title: '#650 Explicit base',
      useWorktree: true,
      baseRef: 'origin/release-1.0',
    });
    expect(res.worktreeStatus).toBe('ready');
    expect(res.worktreePath).toBe('/repo/.cindy-worktrees/pr-follow');

    const db = drizzle(sqlite!, { schema });
    const [row] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(row!.workingDir).toBe('/repo/.cindy-worktrees/pr-follow');
    expect(row!.worktreePath).toBe('/repo/.cindy-worktrees/pr-follow');

    await res.rollback();
    expect(h.discardWorktree).toHaveBeenCalledWith(res.sessionId, '/repo/.cindy-worktrees/pr-follow');
    expect(h.discardedWorktrees.has('/repo/.cindy-worktrees/pr-follow')).toBe(true);
    const [after] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(after).toBeUndefined();
  });

  it('preserves the worktree when rollback cannot remove a task that has been used', async () => {
    await seedSourceSession('src-used');
    const harness = makeHarness();
    const result = await harness.provision({ sourceSessionId: 'src-used', useWorktree: true });
    const db = drizzle(sqlite!, { schema });
    const usedAt = Date.now();
    await db.update(sessions).set({ userSendAt: usedAt }).where(eq(sessions.id, result.sessionId));

    await result.rollback();

    const row = await db.select().from(sessions).where(eq(sessions.id, result.sessionId)).get();
    expect(row?.userSendAt).toBe(usedAt);
    expect(row?.worktreePath).toBe(result.worktreePath);
    expect(harness.discardWorktree).not.toHaveBeenCalled();
  });

  it('opens a fresh dialogue session for a dialogue source under useWorktree="auto" and cleans up on rollback', async () => {
    await seedSourceSession('src-dlg', {
      workspaceKind: 'dialogue',
      projectDir: null,
      workingDir: '/dialogues/src-dlg',
      permissionMode: 'ask',
    });
    const h = makeHarness({ projectDir: null });

    const res = await h.provision({
      sourceSessionId: 'src-dlg',
      title: 'Dialogue follow',
      useWorktree: 'auto',
    });
    expect(res.worktreeStatus).toBe('skipped-non-git');
    expect(res.worktreePath).toBeNull();

    const db = drizzle(sqlite!, { schema });
    const [row] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(row!.workspaceKind).toBe('dialogue');
    expect(row!.workingDir).toBe(`/dialogue/${res.sessionId}`);

    await res.rollback();
    expect(h.removeEmptyDialogueDir).toHaveBeenCalledWith(res.sessionId, row!.workingDir);
    const [after] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(after).toBeUndefined();
  });

  // 回归依据：schedule_create({ dedicatedSession, modelGroup }) 此前建出的独立任务照抄来源会话模型且不绑 modelGroup，
  // 导致触发时 runner 按既有会话跳过 modelGroup 选路；须在建行前 prepare、写入解析出的路由，并仅在 commit 时 attach（rollback 不留脏绑定）。tier: unit。
  it('resolves modelGroup onto the dedicated session row and attaches only on commit', async () => {
    await seedSourceSession('src-mg', {
      agentKind: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      agentDeviceId: 'dev-old',
    });
    const prepare = vi.fn(async () => ({
      route: {
        agentKind: 'codex' as const,
        model: 'gpt-6.2-sol',
        providerId: 'openai-b',
        effort: 'xhigh',
        fastMode: 'ultrafast' as const,
        agentDeviceId: null,
      },
      token: 'tok-dedicated-1',
    }));
    const attach = vi.fn();
    const h = makeHarness({ modelGroupStart: { prepare, attach } });

    const res = await h.provision({
      sourceSessionId: 'src-mg',
      title: 'PR #700 follow',
      useWorktree: false,
      modelGroup: 'src:auto:openai:gpt-6.2-sol',
      modelRoute: {
        agentKind: 'codex',
        model: 'gpt-6.2-sol',
        providerId: 'openai-a',
        effort: 'xhigh',
        fastMode: 'ultrafast',
        agentDeviceId: '',
        localOnly: true,
      },
    });
    expect(prepare).toHaveBeenCalledWith('src:auto:openai:gpt-6.2-sol', {
      scheduled: true,
      keptModelName: 'gpt-6.2-sol',
      localOnly: true,
      context: { effort: 'xhigh', fastMode: 'ultrafast' },
    });
    // Must not attach before scheduler.create commits.
    expect(attach).not.toHaveBeenCalled();

    const db = drizzle(sqlite!, { schema });
    const [row] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(row).toMatchObject({
      agentKind: 'codex',
      model: 'gpt-6.2-sol',
      providerId: 'openai-b',
      effort: 'xhigh',
      fastMode: 'ultrafast',
      agentDeviceId: null,
    });

    await res.commit?.();
    expect(attach).toHaveBeenCalledExactlyOnceWith(res.sessionId, 'tok-dedicated-1');
    expect(h.broadcastCreated).toHaveBeenCalledExactlyOnceWith(res.sessionId);
  });

  it('falls back to schedule modelRoute when modelGroup has no route, and never attaches on rollback', async () => {
    await seedSourceSession('src-mg-fallback', {
      agentKind: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
    });
    const prepare = vi.fn(async () => ({ token: 'tok-unavailable' }));
    const attach = vi.fn();
    const h = makeHarness({ modelGroupStart: { prepare, attach } });

    const res = await h.provision({
      sourceSessionId: 'src-mg-fallback',
      title: 'PR #701 follow',
      useWorktree: false,
      modelGroup: 'daily',
      modelRoute: {
        agentKind: 'codex',
        model: 'gpt-fallback',
        providerId: 'openai-fallback',
        effort: 'high',
        fastMode: true,
        agentDeviceId: '',
      },
    });
    const db = drizzle(sqlite!, { schema });
    const [row] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(row).toMatchObject({
      agentKind: 'codex',
      model: 'gpt-fallback',
      providerId: 'openai-fallback',
      effort: 'high',
      fastMode: true,
      agentDeviceId: null,
    });

    await res.rollback();
    expect(attach).not.toHaveBeenCalled();
    const [after] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(after).toBeUndefined();
  });
});
