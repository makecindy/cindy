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
import { resolveSessionProject } from '../../mcp-integrations/projectManagementCore.js';
import type { CreateWorktreeResp, DetectCwdResp, WorktreeMeta } from '../../worktree/types.js';
import {
  createDedicatedScheduleSessionProvisioner,
  readDirGitHubRepos,
} from '../dedicatedScheduleSession.js';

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
    createSqliteTableFromDrizzle(sqlite, schema.recentWorkdirs);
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

  const posix = (value: string | null | undefined) => value?.replace(/\\/g, '/');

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
    listAllWorktrees?: () => WorktreeMeta[];
    projectDir?: string | null;
    resolveSessionProject?: Parameters<typeof createDedicatedScheduleSessionProvisioner>[0]['resolveSessionProject'];
    resolveGitHubRepos?: (dir: string) => Promise<ReadonlySet<string>>;
    readRecycleRecord?: Parameters<typeof createDedicatedScheduleSessionProvisioner>[0]['readRecycleRecord'];
    listBranches?: (repoDir: string) => Promise<{ current: string; branches: string[] }>;
    createWorktree?: (req: { sessionId: string; baseRepo: string; name: string; sourceBranch: string }) => Promise<CreateWorktreeResp>;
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
      captureBotCreation: async () => null,
      resolveSessionProject: opts.resolveSessionProject ?? (async () => {
        const dir = opts.projectDir === undefined ? '/repo' : opts.projectDir;
        return dir === null ? { ok: true as const, projectDir: null } : { ok: true as const, projectDir: dir };
      }),
      validateWorkingDir: async (dir) => ({ ok: true as const, dir }),
      ...(opts.resolveGitHubRepos ? { resolveGitHubRepos: opts.resolveGitHubRepos } : {}),
      readRecycleRecord: opts.readRecycleRecord ?? (async () => null),
      worktree: {
        getForSession: opts.getForSession ?? (() => null),
        listAll: opts.listAllWorktrees ?? (() => []),
        detectCwd:
          opts.detectCwd ??
          (async (cwd) => ({
            gitInstalled: true,
            isGitRepo: true,
            repoRoot: cwd,
            isInsideWorktree: false,
            currentBranch: 'main',
          })),
        suggestName: async () => 'pr-follow',
        listBranches: opts.listBranches ?? (async () => ({ current: 'main', branches: ['main'] })),
        resolveCommit: async () => 'abc123',
        createWorktree: async (req) => {
          if (opts.createWorktree) return opts.createWorktree(req);
          return {
            ok: true as const,
            meta: makeWorktreeMeta(req.sessionId, `${req.baseRepo}/.cindy-worktrees/${req.name}`, req.baseRepo),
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

  it('inherits a ready imported project without registering it for dedicated tasks', async () => {
    const directory = posix(fs.realpathSync(tmpDir))!;
    createSqliteTableFromDrizzle(sqlite!, schema.sessionImports);
    await seedSourceSession('history', { workingDir: directory, projectDir: null });
    await seedSourceSession('caller', { workingDir: directory, projectDir: directory, permissionMode: 'ask' });
    sqlite!.prepare('INSERT INTO session_imports (session_id, source, status) VALUES (?, ?, ?)').run('history', 'shared', 'ready');
    expect(await resolveSessionProject({ callerSessionId: 'caller' })).toMatchObject({ ok: false });
    sqlite!.prepare("UPDATE session_imports SET source = 'codex' WHERE session_id = 'history'").run();
    const harness = makeHarness({ resolveSessionProject });
    const result = await harness.provision({ sourceSessionId: 'caller', title: 'Follow up', useWorktree: false });
    const db = drizzle(sqlite!, { schema });
    expect(await db.select().from(sessions).where(eq(sessions.id, result.sessionId)).get())
      .toMatchObject({ projectDir: directory, workingDir: directory, workspaceKind: 'project', permissionMode: 'ask' });
    expect(await db.select().from(schema.recentWorkdirs)).toEqual([]);
  });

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
    const h = makeHarness({ modelGroupStart: { prepare, attach, readSourceBinding: vi.fn(async () => null) } });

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
    const h = makeHarness({ modelGroupStart: { prepare, attach, readSourceBinding: vi.fn(async () => null) } });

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

  it('keeps a cross-repo PR task in the source project while running in the target worktree', async () => {
    const clientRepo = path.join(tmpDir, 'cindy');
    const sourceDir = path.join(clientRepo, 'feature');
    const pluginsRepo = path.join(tmpDir, 'cindy-official-plugins');
    await seedSourceSession('src-client', {
      projectDir: clientRepo,
      workingDir: sourceDir,
    });
    await seedSourceSession('other-plugins', {
      projectDir: pluginsRepo,
      workingDir: pluginsRepo,
    });
    const createdBaseRepos: string[] = [];
    const h = makeHarness({
      resolveSessionProject: async ({ projectDir }) => ({
        ok: true as const,
        projectDir: projectDir ?? clientRepo,
      }),
      resolveGitHubRepos: async (dir) => {
        if (dir === sourceDir) return new Set(['makecindy/cindy']);
        if (dir === pluginsRepo) return new Set(['makecindy/cindy-official-plugins']);
        return new Set();
      },
      createWorktree: async (req) => {
        createdBaseRepos.push(req.baseRepo);
        return {
          ok: true as const,
          meta: makeWorktreeMeta(req.sessionId, path.join(req.baseRepo, '.cindy-worktrees', req.name), req.baseRepo),
        };
      },
    });

    const res = await h.provision({
      sourceSessionId: 'src-client',
      title: '#602 feat(slack)',
      useWorktree: 'auto',
      expectedRepo: 'makecindy/cindy-official-plugins',
    });

    expect(res.worktreeStatus).toBe('ready');
    expect(createdBaseRepos).toEqual([pluginsRepo]);
    expect(posix(res.worktreePath)).toBe(posix(path.join(pluginsRepo, '.cindy-worktrees', 'pr-follow')));
    const db = drizzle(sqlite!, { schema });
    const [row] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(row!.workspaceKind).toBe('project');
    expect(posix(row!.projectDir)).toBe(posix(clientRepo));
    expect(posix(row!.worktreePath)).toBe(posix(res.worktreePath));
    expect(posix(row!.workingDir)).toBe(posix(path.join(pluginsRepo, '.cindy-worktrees', 'pr-follow')));
  });

  it('redirects to a matching checkout nested inside the source checkout', async () => {
    const clientRepo = path.join(tmpDir, 'cindy');
    const nestedPlugins = path.join(clientRepo, 'plugins', 'official');
    await seedSourceSession('src-nested', { projectDir: clientRepo, workingDir: clientRepo });
    await seedSourceSession('nested-plugins', { projectDir: nestedPlugins, workingDir: nestedPlugins });
    const createdBaseRepos: string[] = [];
    const h = makeHarness({
      resolveSessionProject: async ({ projectDir }) => ({
        ok: true as const,
        projectDir: projectDir ?? clientRepo,
      }),
      resolveGitHubRepos: async (dir) => {
        if (dir === clientRepo) return new Set(['makecindy/cindy']);
        if (dir === nestedPlugins) return new Set(['makecindy/cindy-official-plugins']);
        return new Set();
      },
      createWorktree: async (req) => {
        createdBaseRepos.push(req.baseRepo);
        return {
          ok: true as const,
          meta: makeWorktreeMeta(req.sessionId, path.join(req.baseRepo, '.cindy-worktrees', req.name), req.baseRepo),
        };
      },
    });

    const res = await h.provision({
      sourceSessionId: 'src-nested',
      title: '#602 feat(slack)',
      useWorktree: 'auto',
      expectedRepo: 'makecindy/cindy-official-plugins',
    });

    expect(res.worktreeStatus).toBe('ready');
    expect(createdBaseRepos).toEqual([nestedPlugins]);
  });

  it('keeps searching when the first matching checkout is not a usable project', async () => {
    const clientRepo = path.join(tmpDir, 'cindy');
    const hiddenPlugins = path.join(tmpDir, 'plugins-hidden');
    const visiblePlugins = path.join(tmpDir, 'plugins-visible');
    await seedSourceSession('src-skip', { projectDir: clientRepo, workingDir: clientRepo });
    await seedSourceSession('hidden-plugins', { projectDir: hiddenPlugins, workingDir: hiddenPlugins });
    await seedSourceSession('visible-plugins', { projectDir: visiblePlugins, workingDir: visiblePlugins });
    const createdBaseRepos: string[] = [];
    const h = makeHarness({
      resolveSessionProject: async ({ projectDir }) =>
        projectDir === hiddenPlugins
          ? { ok: false as const, errorCode: 'INVALID_ARGS', message: 'hidden' }
          : { ok: true as const, projectDir: projectDir ?? clientRepo },
      resolveGitHubRepos: async (dir) => {
        if (dir === clientRepo) return new Set(['makecindy/cindy']);
        if (dir === hiddenPlugins || dir === visiblePlugins) return new Set(['makecindy/cindy-official-plugins']);
        return new Set();
      },
      createWorktree: async (req) => {
        createdBaseRepos.push(req.baseRepo);
        return {
          ok: true as const,
          meta: makeWorktreeMeta(req.sessionId, path.join(req.baseRepo, '.cindy-worktrees', req.name), req.baseRepo),
        };
      },
    });

    const res = await h.provision({
      sourceSessionId: 'src-skip',
      title: '#602 feat(slack)',
      useWorktree: 'auto',
      expectedRepo: 'makecindy/cindy-official-plugins',
    });

    expect(res.worktreeStatus).toBe('ready');
    expect(createdBaseRepos).toEqual([visiblePlugins]);
  });

  it('finds a matching checkout even when many sessions share the source project', async () => {
    const clientRepo = path.join(tmpDir, 'cindy');
    const pluginsRepo = path.join(tmpDir, 'plugins-late');
    await seedSourceSession('src-many', { projectDir: clientRepo, workingDir: clientRepo });
    for (let i = 0; i < 150; i += 1) {
      await seedSourceSession(`older-${i}`, { projectDir: clientRepo, workingDir: clientRepo });
    }
    await seedSourceSession('late-plugins', { projectDir: pluginsRepo, workingDir: pluginsRepo });
    const createdBaseRepos: string[] = [];
    const h = makeHarness({
      resolveSessionProject: async ({ projectDir }) => ({
        ok: true as const,
        projectDir: projectDir ?? clientRepo,
      }),
      resolveGitHubRepos: async (dir) => {
        if (dir === clientRepo) return new Set(['makecindy/cindy']);
        if (dir === pluginsRepo) return new Set(['makecindy/cindy-official-plugins']);
        return new Set();
      },
      createWorktree: async (req) => {
        createdBaseRepos.push(req.baseRepo);
        return {
          ok: true as const,
          meta: makeWorktreeMeta(req.sessionId, path.join(req.baseRepo, '.cindy-worktrees', req.name), req.baseRepo),
        };
      },
    });

    const res = await h.provision({
      sourceSessionId: 'src-many',
      title: '#602 feat(slack)',
      useWorktree: 'auto',
      expectedRepo: 'makecindy/cindy-official-plugins',
    });

    expect(res.worktreeStatus).toBe('ready');
    expect(createdBaseRepos).toEqual([pluginsRepo]);
  });

  it('finds a registered project that has no sessions or worktrees yet', async () => {
    const clientRepo = path.join(tmpDir, 'cindy');
    const registeredPlugins = path.join(tmpDir, 'plugins-registered');
    await seedSourceSession('src-reg', { projectDir: clientRepo, workingDir: clientRepo });
    drizzle(sqlite!, { schema }).insert(schema.recentWorkdirs).values({ path: registeredPlugins, lastUsedAt: 1 }).run();
    const createdBaseRepos: string[] = [];
    const h = makeHarness({
      resolveSessionProject: async ({ projectDir }) => ({
        ok: true as const,
        projectDir: projectDir ?? clientRepo,
      }),
      resolveGitHubRepos: async (dir) => {
        if (dir === clientRepo) return new Set(['makecindy/cindy']);
        if (dir === registeredPlugins) return new Set(['makecindy/cindy-official-plugins']);
        return new Set();
      },
      createWorktree: async (req) => {
        createdBaseRepos.push(req.baseRepo);
        return {
          ok: true as const,
          meta: makeWorktreeMeta(req.sessionId, path.join(req.baseRepo, '.cindy-worktrees', req.name), req.baseRepo),
        };
      },
    });

    const res = await h.provision({
      sourceSessionId: 'src-reg',
      title: '#602 feat(slack)',
      useWorktree: 'auto',
      expectedRepo: 'makecindy/cindy-official-plugins',
    });

    expect(res.worktreeStatus).toBe('ready');
    expect(createdBaseRepos).toEqual([registeredPlugins]);
  });

  it('falls back to a dialogue workspace with skipped-repo-mismatch when no local checkout matches expectedRepo', async () => {
    const clientRepo = path.join(tmpDir, 'cindy');
    await seedSourceSession('src-client-only', {
      projectDir: clientRepo,
      workingDir: clientRepo,
    });
    const createWorktree = vi.fn();
    const h = makeHarness({
      projectDir: clientRepo,
      resolveGitHubRepos: async (dir) =>
        dir === clientRepo ? new Set(['makecindy/cindy']) : new Set(),
      createWorktree,
    });

    const res = await h.provision({
      sourceSessionId: 'src-client-only',
      title: '#602 feat(slack)',
      useWorktree: 'auto',
      expectedRepo: 'makecindy/cindy-official-plugins',
    });

    expect(res.worktreeStatus).toBe('skipped-repo-mismatch');
    expect(res.worktreePath).toBeNull();
    expect(createWorktree).not.toHaveBeenCalled();
    const db = drizzle(sqlite!, { schema });
    const [row] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(row!.workspaceKind).toBe('dialogue');
    expect(row!.workingDir).toBe(`/dialogue/${res.sessionId}`);
    expect(row!.worktreePath).toBeNull();
  });

  it('readDirGitHubRepos extracts lowercase GitHub remotes from regular repos and linked git worktrees', async () => {
    const mainRepo = path.join(tmpDir, 'main-repo');
    const wtRepo = path.join(tmpDir, 'linked-wt');
    const wtGitDir = path.join(mainRepo, '.git', 'worktrees', 'linked-wt');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.mkdirSync(wtRepo, { recursive: true });
    fs.writeFileSync(
      path.join(mainRepo, '.git', 'config'),
      [
        '[core]',
        '\trepositoryformatversion = 0',
        '[remote "origin"]',
        '\turl = https://github.com/MakeCindy/cindy-official-plugins.git',
        '[remote "fork"]',
        '\turl = git@github.com:DashHuang/cindy-official-plugins.git',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n');
    fs.writeFileSync(path.join(wtRepo, '.git'), `gitdir: ${wtGitDir}\n`);

    const mainRepos = await readDirGitHubRepos(mainRepo);
    const wtRepos = await readDirGitHubRepos(wtRepo);
    expect([...mainRepos].sort()).toEqual([
      'dashhuang/cindy-official-plugins',
      'makecindy/cindy-official-plugins',
    ]);
    expect([...wtRepos].sort()).toEqual([
      'dashhuang/cindy-official-plugins',
      'makecindy/cindy-official-plugins',
    ]);
  });

  it('readDirGitHubRepos accepts quoted remote urls', async () => {
    const repo = path.join(tmpDir, 'quoted-repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.git', 'config'),
      ['[remote "origin"]', '\turl = "https://github.com/MakeCindy/cindy.git"'].join('\n'),
    );
    expect([...(await readDirGitHubRepos(repo))]).toEqual(['makecindy/cindy']);
  });

  it('inherits parent smart-routing binding when modelGroup and modelRoute are omitted', async () => {
    const repo = path.join(tmpDir, 'inherited-route-repo');
    await seedSourceSession('src-routed', {
      projectDir: repo,
      workingDir: repo,
      agentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:agy:agy',
      effort: 'high',
    });
    const prepare = vi.fn(async () => ({
      token: 'tok-inherited',
      route: {
        agentKind: 'acp' as const,
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:agy:agy',
        effort: 'high',
        fastMode: false,
        agentDeviceId: 'peer-healthy',
      },
    }));
    const attach = vi.fn();
    const readSourceBinding = vi.fn(async () => ({
      selection: { type: 'route' as const, id: 'src:merged:neon' },
      taskEffort: true,
      taskEffortLevel: 'high',
    }));
    const h = makeHarness({
      projectDir: repo,
      modelGroupStart: { prepare, attach, readSourceBinding },
    });

    const res = await h.provision({
      sourceSessionId: 'src-routed',
      title: 'PR follow-up',
      useWorktree: false,
    });

    expect(readSourceBinding).toHaveBeenCalledOnce();
    expect(prepare).toHaveBeenCalledWith('src:merged:neon', expect.objectContaining({
      scheduled: true,
      context: { effort: 'high', taskEffort: true },
    }));
    expect(attach).not.toHaveBeenCalled();
    res.commit?.();
    expect(attach).toHaveBeenCalledWith(res.sessionId, 'tok-inherited');
    const db = drizzle(sqlite!, { schema });
    const [row] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(row!.agentDeviceId).toBe('peer-healthy');
  });

  it('does not inherit parent smart-routing binding when modelRoute is explicitly specified', async () => {
    const repo = path.join(tmpDir, 'explicit-route-repo');
    await seedSourceSession('src-explicit', {
      projectDir: repo,
      workingDir: repo,
      agentKind: 'cc',
      model: 'claude-opus-5-6',
      providerId: 'anthropic',
    });
    const prepare = vi.fn();
    const attach = vi.fn();
    const readSourceBinding = vi.fn(async () => ({
      selection: { type: 'route' as const, id: 'src:merged:opus' },
    }));
    const h = makeHarness({
      projectDir: repo,
      modelGroupStart: { prepare, attach, readSourceBinding },
    });

    await h.provision({
      sourceSessionId: 'src-explicit',
      title: 'Pinned schedule',
      useWorktree: false,
      modelRoute: {
        agentKind: 'codex',
        model: 'gpt-6.2',
        providerId: 'openai',
      },
    });

    expect(readSourceBinding).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
  });

  it('resolves baseRepo instead of inheriting a recycled managed worktree path under useWorktree="auto"', async () => {
    const baseRepo = path.join(tmpDir, 'xd-games');
    const recycledWorktree = path.join(baseRepo, '.cindy-worktrees', 'wise-pasteur');
    await seedSourceSession('src-recycled', {
      status: 'archived',
      projectDir: baseRepo,
      workingDir: recycledWorktree,
      worktreePath: recycledWorktree,
    });
    const createdBaseRepos: string[] = [];
    const seenGitHubRepoDirs: string[] = [];
    const h = makeHarness({
      projectDir: baseRepo,
      getForSession: () => null,
      listAllWorktrees: () => [],
      detectCwd: async (cwd) => {
        if (posix(cwd) === posix(recycledWorktree)) {
          return { gitInstalled: true, isGitRepo: false, isInsideWorktree: false };
        }
        return { gitInstalled: true, isGitRepo: true, repoRoot: cwd, isInsideWorktree: false, currentBranch: 'main' };
      },
      resolveGitHubRepos: async (dir) => {
        seenGitHubRepoDirs.push(dir);
        return posix(dir) === posix(baseRepo) ? new Set(['xd/xd-games']) : new Set();
      },
      createWorktree: async (req) => {
        createdBaseRepos.push(req.baseRepo);
        return {
          ok: true as const,
          meta: makeWorktreeMeta(req.sessionId, path.join(req.baseRepo, '.cindy-worktrees', req.name), req.baseRepo),
        };
      },
    });

    const res = await h.provision({
      sourceSessionId: 'src-recycled',
      title: 'PR #2377 follow',
      useWorktree: 'auto',
      expectedRepo: 'xd/xd-games',
    });

    expect(res.worktreeStatus).toBe('ready');
    expect(seenGitHubRepoDirs.map(posix)).toEqual([posix(baseRepo)]);
    expect(createdBaseRepos.map(posix)).toEqual([posix(baseRepo)]);
    expect(posix(res.worktreePath)).toBe(posix(path.join(baseRepo, '.cindy-worktrees', 'pr-follow')));

    const db = drizzle(sqlite!, { schema });
    const [row] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(posix(row!.workingDir)).toBe(posix(path.join(baseRepo, '.cindy-worktrees', 'pr-follow')));
    expect(posix(row!.worktreePath)).toBe(posix(path.join(baseRepo, '.cindy-worktrees', 'pr-follow')));
    expect(posix(row!.workingDir)).not.toBe(posix(recycledWorktree));
  });

  it('unwraps a recycled managed worktree path via recycle record and when useWorktree=false', async () => {
    const realBaseRepo = path.join(tmpDir, 'canonical-repo');
    const recycledWorktree = path.join(tmpDir, 'alias-repo', '.cindy-worktrees', 'wise-pasteur');
    await seedSourceSession('src-recycled-record', {
      status: 'archived',
      projectDir: path.join(tmpDir, 'alias-repo'),
      workingDir: recycledWorktree,
      worktreePath: recycledWorktree,
    });
    const h = makeHarness({
      projectDir: path.join(tmpDir, 'alias-repo'),
      getForSession: () => null,
      listAllWorktrees: () => [],
      detectCwd: async (cwd) =>
        posix(cwd) === posix(recycledWorktree)
          ? { gitInstalled: true, isGitRepo: false, isInsideWorktree: false }
          : { gitInstalled: true, isGitRepo: true, repoRoot: cwd, isInsideWorktree: false, currentBranch: 'main' },
      readRecycleRecord: async (worktreePath, sessionId) =>
        posix(worktreePath) === posix(recycledWorktree) && sessionId === 'src-recycled-record'
          ? {
              version: 1,
              id: 'a'.repeat(64),
              generation: 'gen-1',
              meta: makeWorktreeMeta('src-recycled-record', recycledWorktree, realBaseRepo),
              requestedAt: new Date().toISOString(),
              phase: 'removed',
              attempts: 1,
              nextAttemptAt: 0,
            }
          : null,
    });

    const res = await h.provision({
      sourceSessionId: 'src-recycled-record',
      title: 'No worktree after recycle',
      useWorktree: false,
    });

    const db = drizzle(sqlite!, { schema });
    const [row] = await db.select().from(sessions).where(eq(sessions.id, res.sessionId)).limit(1);
    expect(posix(row!.workingDir)).toBe(posix(realBaseRepo));
    expect(row!.worktreePath).toBeNull();
  });

  it('preserves a live source worktree branch baseline when creating a dedicated worktree', async () => {
    const baseRepo = path.join(tmpDir, 'live-repo');
    const sourceWt = path.join(baseRepo, '.cindy-worktrees', 'src-feature');
    await seedSourceSession('src-live-wt', {
      projectDir: baseRepo,
      workingDir: sourceWt,
      worktreePath: sourceWt,
    });
    const createdReqs: Array<{ baseRepo: string; sourceBranch: string }> = [];
    const h = makeHarness({
      projectDir: baseRepo,
      getForSession: (id) =>
        id === 'src-live-wt' ? { ...makeWorktreeMeta('src-live-wt', sourceWt, baseRepo), branch: 'cindy/feature' } : null,
      listBranches: async (dir) =>
        posix(dir) === posix(sourceWt)
          ? { current: 'cindy/feature', branches: ['main', 'cindy/feature'] }
          : { current: 'main', branches: ['main'] },
      createWorktree: async (req) => {
        createdReqs.push({ baseRepo: req.baseRepo, sourceBranch: req.sourceBranch });
        return {
          ok: true as const,
          meta: makeWorktreeMeta(req.sessionId, path.join(req.baseRepo, '.cindy-worktrees', req.name), req.baseRepo),
        };
      },
    });

    const res = await h.provision({
      sourceSessionId: 'src-live-wt',
      title: 'Live baseline follow',
      useWorktree: 'auto',
    });

    expect(res.worktreeStatus).toBe('ready');
    expect(createdReqs).toEqual([{ baseRepo, sourceBranch: 'cindy/feature' }]);
  });

  it('preserves a nested standalone git repo inside another registered worktree instead of unwrapping to the outer baseRepo', async () => {
    const outerRepo = path.join(tmpDir, 'outer-repo');
    const outerWt = path.join(outerRepo, '.cindy-worktrees', 'feature');
    const nestedRepo = path.join(outerWt, 'plugins', 'official');
    await seedSourceSession('src-nested-standalone', {
      projectDir: nestedRepo,
      workingDir: nestedRepo,
      worktreePath: null,
    });
    const createdReqs: Array<{ baseRepo: string; sourceBranch: string }> = [];
    const h = makeHarness({
      projectDir: nestedRepo,
      getForSession: () => null,
      listAllWorktrees: () => [makeWorktreeMeta('other-session', outerWt, outerRepo)],
      detectCwd: async (cwd) => {
        if (posix(cwd) === posix(nestedRepo)) {
          return {
            gitInstalled: true,
            isGitRepo: true,
            repoRoot: nestedRepo,
            isInsideWorktree: false,
            currentBranch: 'nested-dev',
          };
        }
        return {
          gitInstalled: true,
          isGitRepo: true,
          repoRoot: outerWt,
          isInsideWorktree: true,
          currentBranch: 'cindy/feature',
        };
      },
      listBranches: async (dir) =>
        posix(dir) === posix(nestedRepo)
          ? { current: 'nested-dev', branches: ['main', 'nested-dev'] }
          : { current: 'main', branches: ['main'] },
      createWorktree: async (req) => {
        createdReqs.push({ baseRepo: req.baseRepo, sourceBranch: req.sourceBranch });
        return {
          ok: true as const,
          meta: makeWorktreeMeta(req.sessionId, path.join(req.baseRepo, '.cindy-worktrees', req.name), req.baseRepo),
        };
      },
    });

    const autoRes = await h.provision({
      sourceSessionId: 'src-nested-standalone',
      title: 'Nested standalone auto',
      useWorktree: 'auto',
    });
    expect(autoRes.worktreeStatus).toBe('ready');
    expect(createdReqs).toEqual([{ baseRepo: nestedRepo, sourceBranch: 'nested-dev' }]);

    const plainRes = await h.provision({
      sourceSessionId: 'src-nested-standalone',
      title: 'Nested standalone no worktree',
      useWorktree: false,
    });
    const db = drizzle(sqlite!, { schema });
    const [plainRow] = await db.select().from(sessions).where(eq(sessions.id, plainRes.sessionId)).limit(1);
    expect(posix(plainRow!.workingDir)).toBe(posix(nestedRepo));
    expect(plainRow!.worktreePath).toBeNull();
  });

  it('unwraps a non-repo subdirectory inside another live registered worktree to its baseRepo', async () => {
    const outerRepo = path.join(tmpDir, 'outer-repo-subdir');
    const outerWt = path.join(outerRepo, '.cindy-worktrees', 'feature');
    const subdir = path.join(outerWt, 'apps', 'desktop');
    await seedSourceSession('src-outer-subdir', {
      projectDir: outerRepo,
      workingDir: subdir,
      worktreePath: null,
    });
    const createdBaseRepos: string[] = [];
    const h = makeHarness({
      projectDir: outerRepo,
      getForSession: () => null,
      listAllWorktrees: () => [makeWorktreeMeta('other-session', outerWt, outerRepo)],
      detectCwd: async (cwd) =>
        posix(cwd) === posix(subdir)
          ? {
              gitInstalled: true,
              isGitRepo: true,
              repoRoot: outerWt,
              isInsideWorktree: true,
              currentBranch: 'cindy/feature',
            }
          : {
              gitInstalled: true,
              isGitRepo: true,
              repoRoot: cwd,
              isInsideWorktree: false,
              currentBranch: 'main',
            },
      createWorktree: async (req) => {
        createdBaseRepos.push(req.baseRepo);
        return {
          ok: true as const,
          meta: makeWorktreeMeta(req.sessionId, path.join(req.baseRepo, '.cindy-worktrees', req.name), req.baseRepo),
        };
      },
    });

    const res = await h.provision({
      sourceSessionId: 'src-outer-subdir',
      title: 'Outer subdir follow',
      useWorktree: 'auto',
    });
    expect(res.worktreeStatus).toBe('ready');
    expect(createdBaseRepos.map(posix)).toEqual([posix(outerRepo)]);
  });
});
