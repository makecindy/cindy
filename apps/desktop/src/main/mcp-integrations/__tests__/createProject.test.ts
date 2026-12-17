import { mkdir, realpath, mkdtemp, readdir, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  dialogueRoot: '',
  historicalRoots: [] as string[],
  inaccessibleRoots: {} as Record<string, string>,
  duringValidation: undefined as ((directory: string) => Promise<void>) | undefined,
  owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  ownerRoot: '',
  profile: '',
  visibilityReady: true,
  boundary: false,
  ready: true,
  query: vi.fn(),
  imported: vi.fn(),
  botLinks: vi.fn(),
  upsert: vi.fn(),
  restore: vi.fn(),
  send: vi.fn(),
  untrustedSend: vi.fn(),
  registered: [] as Array<{ path: string }>,
  list: vi.fn(),
  aliases: vi.fn(),
  updateInfo: vi.fn(),
  rename: vi.fn(),
  visibility: vi.fn(),
  hiddenKeys: [] as string[],
  projectsRoot: null as string | null,
  home: '',
}));
vi.mock('../../dialogue-workspace-settings.js', () => ({
  dialogueWorkspaceRootDir: () => h.dialogueRoot,
  dialogueWorkspaceRoots: () => [h.dialogueRoot, ...h.historicalRoots],
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    realpath: async (target: Parameters<typeof actual.realpath>[0]) => {
      await h.duringValidation?.(String(target));
      const code = h.inaccessibleRoots[path.normalize(String(target))];
      if (code) throw Object.assign(new Error('workspace unavailable'), { code });
      return actual.realpath(target);
    },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => h.home },
  BrowserWindow: {
    getAllWindows: () => [
      { trusted: true, webContents: { send: h.send } },
      { trusted: false, webContents: { send: h.untrustedSend } },
    ],
  },
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  isTrustedAppRendererWindow: (window: { trusted: boolean }) => window.trusted,
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => h.owner.dataOwnerId,
  getActiveDataOwnerPushStamp: () => ({ ...h.owner }),
  isAppSessionBoundaryPending: () => h.boundary,
}));
vi.mock('../../userDataPath.js', () => ({ getUserDataDir: () => h.profile }));
vi.mock('../../localDb/client/current.js', async () => {
  const { botSessionLinks } = await import('../../localDb/schema.js');
  const client = {
    drizzle: {
      select: () => ({
        from: (table: unknown) =>
          Object.assign(Promise.resolve(h.registered), {
            where: () => ({ limit: table === botSessionLinks ? h.botLinks : h.query }),
            innerJoin: () => ({ where: () => ({ limit: h.imported }) }),
          }),
      }),
    },
  };
  return { tryGetDbClient: () => (h.ready ? client : null) };
});
vi.mock('../../localDb/ipc/recentWorkdirsCore.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../localDb/ipc/recentWorkdirsCore.js')>();
  return {
    normalizeRecentWorkdirPath: actual.normalizeRecentWorkdirPath,
    upsertRecentWorkdir: h.upsert,
    listRecentWorkdirs: h.list,
  };
});
vi.mock('../../localDb/ipc/projectAliasesCore.js', () => ({
  listProjectAliases: h.aliases,
  upsertProjectAlias: h.rename,
}));
vi.mock('../../projectInfoCore.js', () => ({ updateProjectInfo: h.updateInfo }));
vi.mock('../../localDb/ipc/projectAliases.js', () => ({ broadcastProjectAliasesChanged: vi.fn() }));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => h.home,
}));
vi.mock('../../sidebarSettingsStoreCore.js', () => ({
  restoreLocalProjectVisibility: h.restore,
  setLocalProjectHidden: h.visibility,
  loadSidebarSettingsSnapshot: () => ({ ...h.owner, hiddenProjectKeys: h.hiddenKeys }),
  inspectSidebarHiddenProjectKeys: () => h.visibilityReady ? h.hiddenKeys : null,
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('../../projects-root-settings.js', () => ({ readProjectsRootDirectory: () => h.projectsRoot }));

import { projectForNewTask, validateGroupProjectDir } from '../projectManagementCore.js';
import { ownerScopedPath } from '../../dataOwnerPath.js';
import { recoverWorkspaceMovesAtStartup, requestWorkspaceMove, workspaceMoveStatus } from '../../workspace-migration/service.js';
import { createProject } from '../createProject.js';
import { listProjects, renameProject, removeProject, resolveSessionProject, readCurrentSessionProject } from '../projectManagement.js';

describe('createProject', () => {
  let directory: string;
  beforeEach(async () => {
    vi.clearAllMocks();
    directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cindy-create-project-')));
    h.dialogueRoot = path.join(directory, 'dialogues');
    h.historicalRoots = [];
    h.inaccessibleRoots = {};
    h.owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
    h.profile = directory;
    h.ownerRoot = ownerScopedPath(directory, h.owner.dataOwnerId);
    h.visibilityReady = true;
    h.duringValidation = undefined;
    h.boundary = false;
    h.ready = true;
    h.query.mockResolvedValue([{ id: 'caller', remoteHostId: null }]);
    h.botLinks.mockResolvedValue([]);
    h.upsert.mockResolvedValue(true);
    h.restore.mockResolvedValue(false);
    h.registered = [{ path: directory.replaceAll('\\', '/') }];
    h.hiddenKeys = [];
    h.list.mockResolvedValue([
      { path: directory.replaceAll('\\', '/'), exists: true, lastUsedAt: '2026-09-17T00:00:00Z' },
    ]);
    h.aliases.mockResolvedValue([]);
    h.rename.mockResolvedValue(null);
    h.visibility.mockResolvedValue(true);
    h.projectsRoot = null;
    h.home = path.join(directory, 'home');
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const run = (workingDir: string) => createProject({ callerSessionId: 'caller', workingDir });

  it('only asks to add a project when the selected folder is unregistered', async () => {
    const folder = path.join(directory, 'selected');
    await mkdir(folder);
    expect(await validateGroupProjectDir(folder)).toMatchObject({ ok: false, errorCode: 'PROJECT_NOT_REGISTERED' });
    expect(h.upsert).not.toHaveBeenCalled();
    h.registered.push({ path: folder });
    expect(await validateGroupProjectDir(folder)).toEqual({ ok: true, dir: folder });
    await rm(folder, { recursive: true });
    expect(await validateGroupProjectDir(folder)).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
  });

  it('creates by name or repository through the form entry and preserves existing settings when naming a selected folder', async () => {
    h.updateInfo.mockResolvedValue({ createdProjectKey: 'local:/Projects/Demo-2' });
    expect(
      await createProject({
        callerSessionId: 'caller',
        name: 'Demo',
        repositoryUrl: 'https://gitlab.com/g/demo',
      }),
    ).toEqual({ ok: true, workingDir: '/Projects/Demo-2' });
    expect(h.updateInfo).toHaveBeenLastCalledWith(
      {
        ...h.owner,
        create: true,
        projectKey: 'local:',
        repositoryUrl: 'https://gitlab.com/g/demo',
        field: 'profile',
        value: { name: 'Demo' },
      },
      { kind: 'host', assertCurrent: expect.any(Function) },
    );
    await createProject({ callerSessionId: 'caller', workingDir: directory, name: 'Renamed' });
    expect(h.updateInfo).toHaveBeenLastCalledWith(
      {
        ...h.owner,
        create: true,
        projectKey: `local:${directory}`,
        repositoryUrl: undefined,
        field: 'profile',
        value: { name: 'Renamed' },
      },
      { kind: 'host', assertCurrent: expect.any(Function) },
    );
  });

  it.each([
    { projectDir: '/repo', workingDir: '/sibling-worktree', workspaceKind: 'project', expected: '/repo', remoteHostId: null },
    { projectDir: null, workingDir: '/repo/.cindy-worktrees/task', workspaceKind: 'project', expected: '/repo', remoteHostId: null },
    { projectDir: '/old-project', workingDir: '/dialogue', workspaceKind: 'dialogue', expected: null, remoteHostId: null },
    { projectDir: '/remote/repo', workingDir: '/remote/worktree', workspaceKind: 'project', expected: '/remote/repo', remoteHostId: 'ssh-host' },
  ])('reads membership without registering cwd: $workingDir', async ({ expected, ...row }) => {
    h.query.mockResolvedValue([row]);
    expect(await readCurrentSessionProject('caller')).toEqual({
      projectDir: expected, workspaceKind: row.workspaceKind, remoteHostId: row.remoteHostId,
    });
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.restore).not.toHaveBeenCalled();
  });

  it('discards project membership when the account changes during lookup', async () => {
    h.query.mockImplementationOnce(async () => {
      h.owner.ownerGeneration += 1;
      return [{ projectDir: '/private', workingDir: '/private', workspaceKind: 'project', remoteHostId: null }];
    });
    await expect(readCurrentSessionProject('caller')).rejects.toThrow('Active account changed');
  });

  it('round-trips an explicitly registered worktree project through self-inspection', async () => {
    const projectDir = path.join(directory, '.worktrees', 'feature');
    await mkdir(projectDir, { recursive: true });
    const normalized = projectDir.replaceAll('\\', '/');
    h.registered = [{ path: normalized }];
    h.query.mockResolvedValue([{
      id: 'caller', projectDir: normalized, workingDir: directory,
      workspaceKind: 'project', remoteHostId: null,
    }]);
    const current = await readCurrentSessionProject('caller');
    expect(current.projectDir).toBe(normalized);
    expect(await resolveSessionProject({ callerSessionId: 'caller', projectDir: current.projectDir! }))
      .toEqual({ ok: true, projectDir: normalized });
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.restore).not.toHaveBeenCalled();
  });

  it('resolves an existing visible project without changing the catalog', async () => {
    expect(await resolveSessionProject({ callerSessionId: 'caller', projectDir: directory }))
      .toEqual({ ok: true, projectDir: h.registered[0].path });
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.restore).not.toHaveBeenCalled();
  });

  it('opens a directory as a dialogue until it is registered and never revives hidden projects', async () => {
    h.registered = [];
    expect(await projectForNewTask(directory)).toEqual({ workspaceKind: 'dialogue', projectDir: null });
    await expect(projectForNewTask(directory, directory)).rejects.toThrow();
    h.registered = [{ path: directory }];
    expect(await projectForNewTask(path.join(directory, 'child'))).toEqual({ workspaceKind: 'project', projectDir: directory });
    h.hiddenKeys = [`local:${directory}`];
    expect(await projectForNewTask(directory)).toEqual({ workspaceKind: 'dialogue', projectDir: null });
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.restore).not.toHaveBeenCalled();
  });

  it('hands off from the buddy’s private chat to its already registered project', async () => {
    const home = path.join(directory, 'owners', 'owner-a', 'bots', 'bot-1', 'workspace');
    await mkdir(home, { recursive: true });
    h.registered.push({ path: home });
    h.query.mockResolvedValue([{ id: 'caller', source: 'bot', workspaceKind: 'dialogue', workingDir: home }]);
    h.botLinks.mockResolvedValue([{ botId: 'bot-1', role: 'canonical' }]);
    expect(await resolveSessionProject({ callerSessionId: 'caller' })).toEqual({ ok: true, projectDir: home });
    h.botLinks.mockResolvedValue([{ botId: 'bot-1', role: 'group' }]);
    expect(await resolveSessionProject({ callerSessionId: 'caller' })).toEqual({ ok: true, projectDir: null });
  });

  async function restartAfterMoveRequest() {
    const journal = path.join(h.ownerRoot, 'workspace-migrations');
    const file = path.join(journal, (await readdir(journal)).find(name => name.endsWith('.json'))!);
    const receipt = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...receipt, processToken: 'previous-process', pid: 2147483000 }));
    await recoverWorkspaceMovesAtStartup(h.ownerRoot, true);
  }

  async function movedBuddy() {
    const botId = 'bot-1';
    const home = path.join(h.ownerRoot, 'bots', botId, 'workspace');
    const destination = path.join(directory, 'moved');
    await mkdir(home, { recursive: true });
    await requestWorkspaceMove(h.ownerRoot, botId, destination, () => {});
    await restartAfterMoveRequest();
    const target = (await realpath(home)).replaceAll('\\', '/');
    expect(target).toBe(destination.replaceAll('\\', '/'));
    const caller = { id: 'caller', source: 'bot', workspaceKind: 'dialogue', workingDir: home };
    h.query.mockResolvedValue([caller]);
    h.botLinks.mockResolvedValue([{ botId, role: 'canonical' }]);
    h.registered = [{ path: target }];
    return { home, target, caller, botId };
  }

  it('defaults a private handoff to the registered moved root, preserving explicit choices and the logical root', async () => {
    const { home, target } = await movedBuddy();
    const resolve = (options: { projectDir?: string | null; workingDir?: string } = {}) =>
      resolveSessionProject({ callerSessionId: 'caller', ...options });
    expect(await resolve()).toEqual({ ok: true, projectDir: target });
    expect(await resolve({ projectDir: null })).toEqual({ ok: true, projectDir: null });
    expect(await resolve({ workingDir: home })).toEqual({ ok: true, projectDir: null });
    h.registered.push({ path: home });
    expect(await resolve()).toEqual({ ok: true, projectDir: home });
    expect(await resolve({ projectDir: target })).toEqual({ ok: true, projectDir: target });
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.restore).not.toHaveBeenCalled();
  });

  it('requires a matching local private caller and a unique visible workspace root', async () => {
    const { caller, botId, target, home } = await movedBuddy();
    const resolve = () => resolveSessionProject({ callerSessionId: 'caller' });
    const independent = { ok: true, projectDir: null };
    h.botLinks.mockResolvedValue([{ botId, role: 'group' }]);
    expect(await resolve()).toEqual(independent);
    h.botLinks.mockResolvedValue([{ botId: 'other', role: 'canonical' }]);
    expect(await resolve()).toEqual(independent);
    h.botLinks.mockResolvedValue([{ botId, role: 'canonical' }]);
    h.query.mockResolvedValue([{ ...caller, source: 'desktop' }]);
    expect(await resolve()).toEqual(independent);
    h.query.mockResolvedValue([{ ...caller, remoteHostId: 'ssh' }]);
    expect(await resolve()).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    h.query.mockResolvedValue([{ ...caller, workingDir: ownerScopedPath(directory, 'owner-b', 'bots', botId, 'workspace') }]);
    expect(await resolve()).toEqual(independent);
    h.query.mockResolvedValue([caller]);
    h.visibilityReady = false;
    expect(await resolve()).toEqual(independent);
    h.visibilityReady = true;
    h.hiddenKeys = [`local:${target}`];
    expect(await resolve()).toEqual(independent);
    h.hiddenKeys = [];
    h.registered.push({ path: target + '/' });
    expect(await resolve()).toEqual(independent);
    h.registered = [{ path: path.dirname(target) }, { path: path.dirname(home) }];
    expect(await resolve()).toEqual(independent);
    expect(h.restore).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it.each(['account', 'junction'] as const)('rechecks the %s after validating the registered target', async change => {
    const { home, target } = await movedBuddy();
    h.duringValidation = async dir => {
      if (dir !== target) return;
      if (change === 'account') h.owner.ownerGeneration++;
      else await unlink(home);
    };
    const result = await resolveSessionProject({ callerSessionId: 'caller' });
    if (change === 'account') expect(result).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    else expect(result).toEqual({ ok: true, projectDir: null });
  });

  it('rejects replaced targets, redirected links and an unrecorded junction even when registered', async () => {
    const { home, target } = await movedBuddy();
    const resolve = () => resolveSessionProject({ callerSessionId: 'caller' });
    const other = path.join(directory, 'other');
    await rename(target, other);
    await mkdir(target);
    expect(await resolve()).toEqual({ ok: true, projectDir: null });
    await unlink(home);
    await symlink(other, home, process.platform === 'win32' ? 'junction' : 'dir');
    h.registered.push({ path: other });
    expect(await resolve()).toEqual({ ok: true, projectDir: null });
    await rename(path.join(h.ownerRoot, 'workspace-migrations'), path.join(directory, 'saved'));
    expect(await resolve()).toEqual({ ok: true, projectDir: null });
  });

  it('does not infer a project from the previous target while another move is pending or failed', async () => {
    const { botId } = await movedBuddy();
    const next = path.join(directory, 'next');
    await requestWorkspaceMove(h.ownerRoot, botId, next, () => {});
    expect(await resolveSessionProject({ callerSessionId: 'caller' })).toEqual({ ok: true, projectDir: null });
    await mkdir(next);
    await restartAfterMoveRequest();
    expect(await workspaceMoveStatus(h.ownerRoot, botId)).toMatchObject({ phase: 'failed', error: 'TARGET_EXISTS' });
    expect(await resolveSessionProject({ callerSessionId: 'caller' })).toEqual({ ok: true, projectDir: null });
  });

  it.each(['project', 'legacy', 'dialogue', 'explicit-dialogue'] as const)(
    'resolves inherited or projectless membership: %s', async mode => {
      const projectDir = h.registered[0].path;
      h.query.mockResolvedValue([{
        id: 'caller', remoteHostId: null,
        workspaceKind: mode === 'dialogue' ? 'dialogue' : 'project',
        projectDir: mode === 'legacy' ? null : projectDir,
        workingDir: mode === 'legacy' ? path.join(directory, '.cindy-worktrees', 'child') : '/other-checkout',
      }]);
      expect(await resolveSessionProject({ callerSessionId: 'caller',
        ...(mode === 'explicit-dialogue' ? { projectDir: null } : {}),
      })).toEqual({ ok: true, projectDir: mode.includes('dialogue') ? null : projectDir });
      expect(h.upsert).not.toHaveBeenCalled();
      expect(h.restore).not.toHaveBeenCalled();
    },
  );

  it.each([
    { name: 'a subdirectory of the project', workingDir: ['packages', 'app'], expected: 'project' },
    { name: 'a managed worktree of the project', workingDir: ['.cindy-worktrees', 'task'], expected: 'project' },
    { name: 'the nearer of two nested projects', workingDir: ['inner', 'src'], expected: 'inner' },
    { name: 'the repository, not a sibling registered worktree', workingDir: ['.worktrees', 'b'], siblingFirst: true, expected: 'project' },
    { name: 'the visible ancestor of a removed project', workingDir: ['inner', 'src'], hideInner: true, expected: 'project' },
    { name: 'the available ancestor of a missing project', workingDir: ['gone', 'src'], expected: 'project' },
    { name: 'no project for a directory outside the catalog', workingDir: ['..'], expected: null },
    { name: 'no project when the caller passes null', workingDir: ['packages', 'app'], explicit: null, expected: null },
    { name: 'the inherited project over the execution directory', workingDir: ['inner', 'src'], source: 'project', expected: 'project' },
  ] as const)('places a projectless source task by execution directory: $name', async row => {
    const project = h.registered[0].path;
    const inner = `${project}/inner`;
    await mkdir(path.join(directory, 'inner', 'src'), { recursive: true });
    await mkdir(path.join(directory, 'packages', 'app'), { recursive: true });
    await mkdir(path.join(directory, '.worktrees', 'a'), { recursive: true });
    await mkdir(path.join(directory, '.worktrees', 'b'), { recursive: true });
    const catalog = [{ path: project }, { path: inner }, { path: `${project}/gone` }];
    h.registered = 'siblingFirst' in row
      ? [{ path: `${project}/.worktrees/a` }, ...catalog] : [...catalog, { path: `${project}/.worktrees/a` }];
    if ('hideInner' in row) h.hiddenKeys = [`local:${inner}`];
    h.query.mockResolvedValue([{
      id: 'caller', remoteHostId: null, workingDir: '/dialogue',
      ...('source' in row ? { workspaceKind: 'project', projectDir: project } : { workspaceKind: 'dialogue', projectDir: null }),
    }]);
    const expected = row.expected === null ? null : row.expected === 'inner' ? inner : project;
    expect(await resolveSessionProject({
      callerSessionId: 'caller', workingDir: path.join(directory, ...row.workingDir),
      ...('explicit' in row ? { projectDir: row.explicit } : {}),
    })).toEqual({
      ok: true, projectDir: expected,
      ...(expected !== null && !('source' in row) ? { projectFromWorkingDir: true } : {}),
    });
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.restore).not.toHaveBeenCalled();
  });

  it('rejects unknown inherited membership instead of using an execution directory', async () => {
    h.query.mockResolvedValue([{ id: 'caller', remoteHostId: null, workspaceKind: null,
      projectDir: null, workingDir: directory }]);
    expect(await resolveSessionProject({ callerSessionId: 'caller' })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('checks imports only for unregistered inheritance and fails closed on removal, lookup failure or owner change', async () => {
    const projectDir = h.registered[0].path;
    h.query.mockResolvedValue([{ id: 'caller', source: 'desktop', workspaceKind: 'project', projectDir, remoteHostId: null }]);
    const inherit = () => resolveSessionProject({ callerSessionId: 'caller' });
    expect(await inherit()).toEqual({ ok: true, projectDir });
    h.registered = [];
    expect(await resolveSessionProject({ callerSessionId: 'caller', projectDir })).toMatchObject({ errorCode: 'NOT_FOUND' });
    expect(h.imported).not.toHaveBeenCalled();
    h.hiddenKeys = [`local:${projectDir}`];
    h.imported.mockResolvedValueOnce([{ id: 'import' }]);
    expect(await inherit()).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    h.hiddenKeys = [];
    h.imported.mockRejectedValueOnce(new Error('database unavailable'));
    expect(await inherit()).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
    h.imported.mockImplementationOnce(async () => {
      h.owner.ownerGeneration += 1;
      return [{ id: 'import' }];
    });
    expect(await inherit()).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.restore).not.toHaveBeenCalled();
  });

  it.each(['unregistered', 'hidden', 'missing'] as const)('rejects a %s project without registering or restoring it', async state => {
    if (state === 'unregistered') h.registered = [];
    if (state === 'hidden') h.hiddenKeys = [`local:${h.registered[0].path}`];
    const target = state === 'missing' ? path.join(directory, 'missing') : directory;
    if (state === 'missing') h.registered = [{ path: target.replaceAll('\\', '/') }];
    expect(await resolveSessionProject({ callerSessionId: 'caller', projectDir: target }))
      .toMatchObject({ ok: false });
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.restore).not.toHaveBeenCalled();
  });

  describe.each(['current', 'historical'])('%s workspace', (kind) => {
    it.each(['EIO', 'ENOTCONN', 'EACCES', 'EPERM', 'ENODEV', 'ESTALE', 'ETIMEDOUT'])(
      'permits unrelated projects but rejects managed paths when the root reports %s',
      async (code) => {
        const root = kind === 'current' ? h.dialogueRoot : path.join(directory, 'old-dialogues');
        if (kind === 'historical') h.historicalRoots = [root];
        h.inaccessibleRoots[root] = code;
        expect(await run(root)).toMatchObject({ errorCode: 'INVALID_ARGS' });
        expect(await run(path.join(root, '2026-09-18', 'task'))).toMatchObject({ errorCode: 'INVALID_ARGS' });
        expect(h.upsert).not.toHaveBeenCalled();
        expect(await run(directory)).toMatchObject({ ok: true });
        expect(h.upsert).toHaveBeenCalledTimes(1);
      },
    );
  });

  it('permits unrelated projects when a historical root ancestor is now a file', async () => {
    const oldLocation = path.join(directory, 'removed-volume');
    await writeFile(oldLocation, 'keep');
    h.historicalRoots = [path.join(oldLocation, 'dialogues')];
    expect(await run(directory)).toMatchObject({ ok: true });
    expect(await readFile(oldLocation, 'utf8')).toBe('keep');
  });

  it('retains physical containment checks for accessible historical workspace aliases', async () => {
    const oldRoot = path.join(directory, 'old-dialogues');
    const managed = path.join(oldRoot, '2026-09-18', 'task');
    await mkdir(managed, { recursive: true });
    h.historicalRoots = [oldRoot];
    const alias = path.join(directory, 'old-alias');
    await symlink(managed, alias, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await run(alias)).toMatchObject({ errorCode: 'INVALID_ARGS' });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it.each(['EIO', 'ENOTCONN', 'EACCES'])(
    'still rejects the requested project when its own realpath reports %s',
    async (code) => {
      h.inaccessibleRoots = { [h.dialogueRoot]: code, [directory]: code };
      expect(await run(directory)).toMatchObject({ errorCode: 'INTERNAL' });
      expect(h.upsert).not.toHaveBeenCalled();
    },
  );

  it('rejects managed dialogue roots, descendants and symlink aliases but permits adjacent projects', async () => {
    const managed = path.join(h.dialogueRoot, '2026-09-18', 'task');
    await mkdir(managed, { recursive: true });
    expect(await run(h.dialogueRoot)).toMatchObject({ ok: false });
    expect(await run(managed)).toMatchObject({ ok: false });
    const alias = path.join(directory, 'alias');
    await symlink(managed, alias, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await run(alias)).toMatchObject({ ok: false });
    expect(h.upsert).not.toHaveBeenCalled();
    const adjacent = `${h.dialogueRoot}-project`;
    await mkdir(adjacent);
    expect(await run(adjacent)).toMatchObject({ ok: true });
  });

  it('registers an existing directory, restores visibility and refreshes with the captured owner', async () => {
    await writeFile(path.join(directory, 'keep.txt'), 'unchanged');
    const workingDir = directory.replaceAll('\\', '/');
    expect(await run(directory)).toEqual({ ok: true, workingDir });
    expect(h.upsert).toHaveBeenCalledWith(
      workingDir,
      expect.any(Number),
      process.platform,
      expect.any(Object),
    );
    expect(h.restore).toHaveBeenCalledWith(workingDir, h.owner, expect.any(Function));
    expect(h.send).toHaveBeenCalledWith(
      'local-db:recent-workdirs:changed',
      { path: workingDir },
      h.owner,
    );
    expect(h.untrustedSend).not.toHaveBeenCalled();
    expect(await readFile(path.join(directory, 'keep.txt'), 'utf8')).toBe('unchanged');
    expect(await run(directory)).toEqual({ ok: true, workingDir });
  });

  it.each(['source', 'link'])(
    'lets Bot %s callers manage account projects',
    async (signal) => {
      h.query.mockResolvedValue([
        { id: 'caller', remoteHostId: null, source: signal === 'source' ? 'bot' : null },
      ]);
      h.botLinks.mockResolvedValue(signal === 'link' ? [{ botId: 'bot' }] : []);
      expect(await run(directory)).toMatchObject({ ok: true });
      expect(
        await listProjects({ callerSessionId: 'caller', includeHidden: true, offset: 0, limit: 100 }),
      ).toMatchObject({ ok: true });
      expect(
        await renameProject({ callerSessionId: 'caller', workingDir: directory, name: 'changed' }),
      ).toMatchObject({ ok: true });
      expect(await removeProject({ callerSessionId: 'caller', workingDir: directory })).toMatchObject({
        ok: true,
        removed: true,
      });
      expect(h.upsert).toHaveBeenCalled();
      expect(h.list).toHaveBeenCalled();
      expect(h.rename).toHaveBeenCalled();
      expect(h.visibility).toHaveBeenCalled();
    },
  );

  it('allows ordinary delegated callers but fences owner changes during Bot lookup', async () => {
    h.query.mockResolvedValue([{ id: 'caller', parentSessionId: 'bot-task' }]);
    expect(await run(directory)).toMatchObject({ ok: true });
    h.upsert.mockClear();
    h.botLinks.mockImplementationOnce(async () => {
      h.owner.ownerGeneration++;
      return [];
    });
    expect(await run(directory)).toMatchObject({ errorCode: 'PRECONDITION_FAILED' });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('does not create a missing directory', async () => {
    expect(await run(path.join(directory, 'missing'))).toMatchObject({
      ok: false,
      errorCode: 'NOT_FOUND',
    });
    expect(h.upsert).not.toHaveBeenCalled();
  });
  it.for(['.cindy-worktrees', '.xdt-worktrees'])(
    'rejects %s aliases before registration',
    async (managedName, ctx) => {
      const managed = path.join(directory, managedName, 'task');
      await mkdir(managed, { recursive: true });
      const alias = path.join(directory, 'alias');
      try {
        await symlink(managed, alias, process.platform === 'win32' ? 'junction' : 'dir');
      } catch (error) {
        if (['EPERM', 'EACCES', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          ctx.skip();
          return;
        }
        throw error;
      }
      expect(await run(alias)).toMatchObject({ errorCode: 'INVALID_ARGS' });
      expect(h.upsert).not.toHaveBeenCalled();
      expect(h.restore).not.toHaveBeenCalled();
      await rm(alias);
      await symlink(directory, alias, process.platform === 'win32' ? 'junction' : 'dir');
      expect(await run(alias)).toMatchObject({ ok: false, errorCode: 'WRITABLE_DIRECTORY_TARGET_CHANGED' });
      expect(await run(directory)).toMatchObject({ ok: true, workingDir: directory.replaceAll('\\', '/') });
    },
  );
  it('rejects files, relative paths and managed task worktrees', async () => {
    const file = path.join(directory, 'file');
    await writeFile(file, 'contents');
    expect(await run(file)).toMatchObject({ errorCode: 'NOT_A_DIRECTORY' });
    expect(await run('relative')).toMatchObject({ errorCode: 'INVALID_ARGS' });
    expect(await run(path.join(directory, '.cindy-worktrees', 'task'))).toMatchObject({
      errorCode: 'INVALID_ARGS',
    });
    expect(h.upsert).not.toHaveBeenCalled();
  });
  it('rejects unavailable storage and callers outside the local account', async () => {
    h.ready = false;
    expect(await run(directory)).toMatchObject({ errorCode: 'HOST_NOT_READY' });
    h.ready = true;
    h.query.mockResolvedValueOnce([]);
    expect(await run(directory)).toMatchObject({ errorCode: 'NO_SESSION_CONTEXT' });
    h.query.mockResolvedValueOnce([{ id: 'caller', remoteHostId: 'ssh-host' }]);
    expect(await run(directory)).toMatchObject({ errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(h.upsert).not.toHaveBeenCalled();
  });
  it.skipIf(process.platform === 'win32')(
    'rejects literal POSIX backslashes instead of registering another path',
    async () => {
      expect(await run(path.join(directory, 'a\\b'))).toMatchObject({ errorCode: 'INVALID_ARGS' });
      expect(h.query).not.toHaveBeenCalled();
      expect(h.upsert).not.toHaveBeenCalled();
    },
  );
  it('does not report successful registration after a persistence failure', async () => {
    h.upsert.mockResolvedValueOnce(false);
    expect(await run(directory)).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
    expect(h.restore).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });
  it('fences an account change before persistence', async () => {
    h.query.mockImplementationOnce(async () => {
      h.owner.ownerGeneration++;
      return [{ id: 'caller', remoteHostId: null }];
    });
    expect(await run(directory)).toMatchObject({ errorCode: 'PRECONDITION_FAILED' });
    expect(h.upsert).not.toHaveBeenCalled();
  });
  it('does not restore or broadcast into a new account after persistence', async () => {
    h.upsert.mockImplementationOnce(async () => {
      h.owner.ownerGeneration++;
      return true;
    });
    expect(await run(directory)).toMatchObject({ errorCode: 'PRECONDITION_FAILED' });
    expect(h.restore).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });
  it('does not announce success if restoring the project fails', async () => {
    h.restore.mockRejectedValueOnce(new Error('write failed'));
    expect(await run(directory)).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
    expect(h.send).not.toHaveBeenCalled();
  });
  it('lists empty and hidden projects with aliases and explicit pagination', async () => {
    const workingDir = directory.replaceAll('\\', '/');
    h.hiddenKeys = [`local:${workingDir}`];
    h.aliases.mockResolvedValue([{ projectKey: `local:${workingDir}`, alias: 'My project' }]);
    h.list.mockResolvedValue([
      { path: workingDir, exists: false, lastUsedAt: '2026-09-17T00:00:00Z' },
      { path: `${workingDir}/second`, exists: true, lastUsedAt: '2026-09-16T00:00:00Z' },
    ]);
    expect(
      await listProjects({ callerSessionId: 'caller', includeHidden: true, offset: 0, limit: 1 }),
    ).toMatchObject({
      ok: true,
      total: 2,
      nextOffset: 1,
      projects: [
        {
          workingDir,
          directoryName: path.basename(directory),
          alias: 'My project',
          hidden: true,
          exists: false,
        },
      ],
    });
    expect(
      await listProjects({
        callerSessionId: 'caller',
        includeHidden: false,
        offset: 0,
        limit: 100,
      }),
    ).toMatchObject({
      ok: true,
      total: 1,
      nextOffset: null,
      projects: [{ directoryName: 'second', alias: null, hidden: false }],
    });
  });
  it('suggests the shared parent of visible projects, then ~/Projects, and prefers the stored choice', async () => {
    const parent = path.join(directory, 'code');
    const elsewhere = path.join(directory, 'elsewhere');
    await mkdir(parent);
    h.hiddenKeys = [`local:${path.join(elsewhere, 'a')}`, `local:${path.join(elsewhere, 'b')}`];
    h.list.mockResolvedValue([
      { path: path.join(elsewhere, 'a'), exists: true, lastUsedAt: '2026-09-19T00:00:00Z' },
      { path: path.join(elsewhere, 'b'), exists: true, lastUsedAt: '2026-09-18T00:00:00Z' },
      { path: path.join(parent, 'one'), exists: true, lastUsedAt: '2026-09-17T00:00:00Z' },
      { path: path.join(parent, 'two'), exists: true, lastUsedAt: '2026-09-16T00:00:00Z' },
    ]);
    const list = () => listProjects({ callerSessionId: 'caller', includeHidden: true, offset: 0, limit: 100 });
    expect(await list()).toMatchObject({ projectsRoot: { path: parent, source: 'inferred', exists: true } });

    h.list.mockResolvedValue([{ path: path.join(parent, 'one'), exists: true, lastUsedAt: '2026-09-17T00:00:00Z' }]);
    expect(await list()).toMatchObject({
      projectsRoot: { path: path.join(h.home, 'Projects'), source: 'default', exists: false },
    });

    h.projectsRoot = directory;
    expect(await list()).toMatchObject({ projectsRoot: { path: directory, source: 'setting', exists: true } });
  });
  it('renames a registered offline project and clears the alias without changing its directory or visibility', async () => {
    const workingDir = directory.replaceAll('\\', '/');
    await rm(directory, { recursive: true });
    h.rename.mockResolvedValueOnce({ alias: 'New name' });
    expect(
      await renameProject({ callerSessionId: 'caller', workingDir, name: 'New name' }),
    ).toEqual({ ok: true, workingDir, alias: 'New name' });
    expect(h.rename).toHaveBeenCalledWith(
      `local:${workingDir}`,
      'New name',
      process.platform,
      expect.objectContaining({ assertCurrent: expect.any(Function), client: expect.any(Object) }),
    );
    expect(await renameProject({ callerSessionId: 'caller', workingDir, name: '' })).toEqual({
      ok: true,
      workingDir,
      alias: null,
    });
    expect(h.visibility).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });
  it('removes project grouping idempotently and restores it through createProject', async () => {
    const workingDir = directory.replaceAll('\\', '/');
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await removeProject({ callerSessionId: 'caller', workingDir })).toEqual({
        ok: true,
        workingDir,
        removed: true,
      });
      expect(h.visibility).toHaveBeenLastCalledWith(workingDir, true, h.owner, expect.any(Function));
    }
    expect(h.rename).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
    expect(await createProject({ callerSessionId: 'caller', workingDir })).toEqual({
      ok: true,
      workingDir,
    });
    expect(h.restore).toHaveBeenCalledWith(workingDir, h.owner, expect.any(Function));
  });
  it('rejects metadata edits for unregistered projects', async () => {
    h.registered = [];
    expect(
      await renameProject({ callerSessionId: 'caller', workingDir: directory, name: 'Wrong' }),
    ).toMatchObject({ errorCode: 'NOT_FOUND' });
    expect(
      await removeProject({
        callerSessionId: 'caller',
        workingDir: directory,
      }),
    ).toMatchObject({ errorCode: 'NOT_FOUND' });
    expect(h.rename).not.toHaveBeenCalled();
    expect(h.visibility).not.toHaveBeenCalled();
  });
  it('discards project list results after the active account changes', async () => {
    h.list.mockImplementationOnce(async () => {
      h.owner.ownerGeneration++;
      return [];
    });
    expect(
      await listProjects({ callerSessionId: 'caller', includeHidden: true, offset: 0, limit: 100 }),
    ).toMatchObject({ errorCode: 'PRECONDITION_FAILED' });
  });
});
