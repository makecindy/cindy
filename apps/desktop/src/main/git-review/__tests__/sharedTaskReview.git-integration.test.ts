import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000 });

const home = vi.hoisted(() => {
  const { mkdtempSync, realpathSync } = process.getBuiltinModule('node:fs');
  const dir = realpathSync(mkdtempSync(process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), 'guest-review-home-')));
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  return dir;
});
const session = vi.hoisted(() => ({ workingDir: '', edited: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => home, default: { ...actual, homedir: () => home } };
});
vi.mock('electron', () => ({
  app: { once: vi.fn(), on: vi.fn(), getPath: () => home, getAppPath: () => home, getVersion: () => 'test' },
  ipcMain: { handle: vi.fn() }, shell: { openPath: vi.fn() }, nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
}));
vi.mock('../../appSessionState.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../appSessionState.js')>(),
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: 'owner-a', generation: 1 }),
}));
vi.mock('../../git-context/sessionDirResolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../git-context/sessionDirResolver.js')>();
  return { ...actual, resolveSessionGitDirLive: async (input: { fallbackWorkingDir: string | null }) =>
    ({ workdir: session.edited || input.fallbackWorkingDir, head: null, source: session.edited ? 'telemetry' : 'workingDir' }) };
});
vi.mock('../sshReviewBackend.js', async () => {
  const { withSessionReviewRowSnapshot } = await import('../scopeResolver.js');
  return { withSessionReviewExecution: (id: string, task: () => Promise<unknown>) =>
    withSessionReviewRowSnapshot({ id, workingDir: session.workingDir, worktreePath: null, remoteHostId: null }, task) };
});

import { assertSharedTaskInvoke, type SharedTaskPeerCapture } from '../../device-link/sharedTaskDispatch.js';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { dataOwnerStorageKey } from '../../dataOwnerPath.js';
import { configureAppDataDir, configureUserDataDir } from '../../userDataPath.js';
import type { ReviewData, ReviewFileDiffData } from '../types.js';
import { __gitReviewDeviceOpTesting } from '../device-op.js';
import { runGit } from '../gitRunner.js';

const REVIEW = 'git-review:remote-op';
const guest: SharedTaskPeerCapture = {
  author: { sharedTaskId: 'share', sessionId: 'task', memberId: 'member', accountId: 'guest', displayName: 'Guest' },
  isCurrent: () => true, authorize: () => true,
};
const appData = process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
  : process.platform === 'win32' ? path.join(home, 'AppData', 'Roaming') : path.join(home, '.config');
const profileFile = path.relative(home, path.join(appData, 'CindyGlobal', 'settings.json')).split(path.sep).join('/');
const git = (...args: string[]) => runGit(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: home });

async function put(relPath: string, text: string) {
  await fs.mkdir(path.dirname(path.join(home, relPath)), { recursive: true });
  await fs.writeFile(path.join(home, relPath), text);
}
async function review<T>(op: string, more: object, sharedTask?: SharedTaskPeerCapture) {
  const args = { op, payload: { sessionId: 'task', ...more } };
  if (sharedTask) assertSharedTaskInvoke(sharedTask, { channel: REVIEW, args: [args] });
  const reply = await runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: REVIEW, sharedTask },
    () => __gitReviewDeviceOpTesting.handleRemoteOp(args as never)) as { ok: boolean; result: T };
  expect(reply.ok, JSON.stringify(reply)).toBe(true);
  return reply.result;
}

beforeEach(async () => {
  configureAppDataDir(appData);
  configureUserDataDir(path.join(appData, 'CindyGlobal'));
  session.workingDir = home;
  session.edited = '';
  await git('init', '-q');
  await put('notes/plan.md', 'one\n');
  await put(profileFile, 'synthetic-old\n');
  await put('.ssh/moved', 'synthetic-line-1\nsynthetic-line-2\nsynthetic-line-3\nsynthetic-line-4\n');
  await git('add', '-A');
  await git('commit', '-qm', 'start');
  await put('notes/plan.md', 'one\ntwo\n');
  await put(profileFile, 'synthetic-new\n');
  await put('.ssh/config', 'synthetic-untracked\n');
  await git('mv', '.ssh/moved', 'notes/moved');
  await put('notes/moved', 'synthetic-line-1\nsynthetic-line-2\nsynthetic-line-3\n');
  await git('add', 'notes/moved');
});
afterEach(async () => {
  for (const name of await fs.readdir(home)) await fs.rm(path.join(home, name), { recursive: true, force: true, maxRetries: 10 });
});

it('leaves kept places out of the review a guest sees and keeps the owner view complete', async () => {
  const own = await review<ReviewData>('get', {});
  const ownPaths = own.status!.files.map(file => file.path);
  expect(ownPaths).toEqual(expect.arrayContaining(['notes/plan.md', 'notes/moved', profileFile, '.ssh/config']));
  const seen = await review<ReviewData>('get', {}, guest);
  expect(seen.status!.files.map(file => file.path)).toEqual(['notes/plan.md']);
  expect(seen.diffs.unstaged.map(diff => diff.path)).toEqual(['notes/plan.md']);
  expect(seen.diffs.unstaged[0]!.rawPatch).toContain('+two');
  expect(seen.summary).toMatchObject({ totalFiles: 1, stagedFiles: 0, unstagedFiles: 1, untrackedFiles: 0, dirty: true });
  expect(JSON.stringify(seen)).not.toContain('synthetic-');
});

it('keeps every change of a managed workspace visible wherever the last edit was', async () => {
  const workspace = path.join(appData, 'CindyGlobal', 'dialogues', '2026-12-27', 'task');
  const inside = (name: string) => path.relative(home, path.join(workspace, name));
  await put(inside('README.md'), 'one\n');
  await put(inside('src/a.ts'), 'one\n');
  await runGit(['init', '-q'], { cwd: workspace });
  session.workingDir = workspace;
  session.edited = path.join(workspace, 'src');
  const seen = await review<ReviewData>('get', {}, guest);
  expect(seen.status!.files.map(file => file.path).sort()).toEqual(['README.md', 'src/a.ts']);
  session.workingDir = home;
  session.edited = '';
  expect((await review<ReviewData>('get', {}, guest)).status!.files.map(file => file.path)).toEqual(['notes/plan.md']);
});

it('reviews ordinary sibling changes from a managed task subdirectory without exposing protected links', async () => {
  const managed = (owner: string) => path.join(appData, 'CindyGlobal', 'owners', dataOwnerStorageKey(owner), 'dialogues', '2026-12-27', 'shared');
  const workspace = managed('owner-a');
  const inside = (name: string) => path.relative(home, path.join(workspace, name));
  await put(inside('task/inside.txt'), 'one\n');
  await put(inside('sibling/outside.txt'), 'one\n');
  await runGit(['init', '-q'], { cwd: workspace });
  await runGit(['add', '-A'], { cwd: workspace });
  await put(inside('sibling/outside.txt'), 'two\n');
  await fs.symlink(path.join(home, '.ssh'), path.join(workspace, 'protected'), 'junction');
  session.workingDir = path.join(workspace, 'task');

  const seen = await review<ReviewData>('get', {}, guest);
  expect(seen.status!.files.map(file => file.path).sort()).toEqual(['sibling/outside.txt', 'task/inside.txt']);
  expect(seen.summary).toMatchObject({ totalFiles: 2, stagedFiles: 2, unstagedFiles: 1, untrackedFiles: 0 });
  expect(seen.diffs.staged.map(diff => diff.path).sort()).toEqual(['sibling/outside.txt', 'task/inside.txt']);
  expect(seen.diffs.unstaged.map(diff => diff.path)).toEqual(['sibling/outside.txt']);
  const request = { source: 'unstaged', path: 'sibling/outside.txt' };
  expect((await review<ReviewFileDiffData>('file-diff', request, guest)).diff?.rawPatch).toContain('+two');
  expect(JSON.stringify(seen)).not.toContain('synthetic-');

  const alias = path.join(workspace, 'task-link');
  await fs.symlink(session.workingDir, alias, 'junction');
  session.workingDir = alias;
  session.edited = path.join(workspace, 'sibling');
  expect((await review<ReviewData>('get', {}, guest)).diffs.staged).toEqual(seen.diffs.staged);
  session.edited = '';

  const other = managed('owner-b');
  await fs.mkdir(path.dirname(other), { recursive: true });
  await fs.rename(workspace, other);
  session.workingDir = path.join(other, 'task');
  const hidden = await review<ReviewData>('get', {}, guest);
  expect(hidden.status!.files).toEqual([]);
  expect(hidden.summary.totalFiles).toBe(0);
  expect(hidden.diffs).toMatchObject({ staged: [], unstaged: [] });
  expect((await review<ReviewFileDiffData>('file-diff', request, guest)).diff).toBeNull();
});

it('answers a guest file diff only for places the guest can reach', async () => {
  for (const request of [
    { source: 'unstaged', path: profileFile }, { source: 'unstaged', path: '.ssh/config' }, { source: 'staged', path: 'notes/moved' },
  ]) {
    expect((await review<ReviewFileDiffData>('file-diff', request)).diff, request.path).not.toBeNull();
    expect((await review<ReviewFileDiffData>('file-diff', request, guest)).diff, request.path).toBeNull();
  }
  expect((await review<ReviewFileDiffData>('file-diff', { source: 'unstaged', path: 'notes/plan.md' }, guest)).diff?.rawPatch).toContain('+two');
});

it('follows links before showing a change to a guest', async () => {
  const repo = path.join(home, 'code', 'repo');
  const inRepo = (name: string) => 'code/repo/' + name;
  const link = (target: string, name: string, type: 'dir' | 'file' = 'dir') =>
    fs.symlink(path.join(home, target), path.join(repo, name), type === 'dir' && process.platform === 'win32' ? 'junction' : type);
  for (const name of ['null', 'old.txt', 'page.txt']) await put('outside/' + name, 'synthetic-outside\n');
  for (const name of ['pages/plain.txt', 'moved/old.txt', 'inner/note.txt']) await put(inRepo(name), 'one\n');
  const fileLinks = process.platform !== 'win32';
  if (fileLinks) await fs.symlink('plain.txt', path.join(repo, 'pages', 'tracked'));
  await runGit(['init', '-q'], { cwd: repo });
  await runGit(['add', '-A'], { cwd: repo });
  await runGit(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'start'], { cwd: repo });
  await put(inRepo('pages/plain.txt'), 'one\ntwo\n');
  await fs.rm(path.join(repo, 'moved'), { recursive: true });
  for (const [target, name] of [['outside', 'moved'], ['outside', 'folder'], ['.ssh', 'kept'], ['code/repo/inner', 'inside']]) await link(target!, name!);
  if (fileLinks) {
    await fs.rm(path.join(repo, 'pages', 'tracked'));
    for (const name of ['tracked', 'added']) await link('outside/page.txt', 'pages/' + name, 'file');
    await link('.ssh/config', 'pages/kept', 'file');
  }
  session.workingDir = repo;

  const under = (paths: string[], name: string) => paths.some(item => item === name || item.startsWith(name + '/'));
  const own = await review<ReviewData>('get', {});
  const ownPaths = own.status!.files.map(file => file.path);
  for (const name of ['folder', 'kept', 'inside', 'moved', ...(fileLinks ? ['pages/kept'] : [])]) expect(under(ownPaths, name), name).toBe(true);
  expect(JSON.stringify(own)).toContain('synthetic-outside');

  const seen = await review<ReviewData>('get', {}, guest);
  const seenPaths = seen.status!.files.map(file => file.path);
  for (const name of ['folder', 'kept', 'pages/kept']) expect(under(seenPaths, name), name).toBe(false);
  expect(under(seenPaths, 'inside')).toBe(true);
  expect(seen.diffs.unstaged.find(diff => diff.path === 'pages/plain.txt')?.rawPatch).toContain('+two');
  expect(JSON.stringify(seen)).not.toContain('synthetic-');
  expect(seen.summary.totalFiles).toBe(seenPaths.length);
  for (const name of ownPaths.filter(item => !seenPaths.includes(item))) {
    expect((await review<ReviewFileDiffData>('file-diff', { source: 'unstaged', path: name })).diff, name).not.toBeNull();
    expect((await review<ReviewFileDiffData>('file-diff', { source: 'unstaged', path: name }, guest)).diff, name).toBeNull();
  }
  if (!fileLinks) return;
  expect(seenPaths.sort()).toEqual(['inside', 'moved/old.txt', 'pages/added', 'pages/plain.txt', 'pages/tracked']);
  for (const name of ['pages/added', 'pages/tracked']) {
    expect((await review<ReviewFileDiffData>('file-diff', { source: 'unstaged', path: name }, guest)).diff?.rawPatch).toContain('/outside/page.txt');
  }
});
