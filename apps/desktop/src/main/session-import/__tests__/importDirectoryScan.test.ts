import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { utilityProcess } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { gitMarkers, inspectDirectory } from '../importDirectoryProcess';
import { invalidateImportScan, scanImportSources } from '../scan';
import type { SourceSession } from '../types';
import { installImportRuntime } from '../sessionImportOwnership';
import * as desktopRuntime from '../sessionImportRuntime.desktop';

installImportRuntime(desktopRuntime);

const fixtures = vi.hoisted(() => ({ sessions: [] as SourceSession[], otherList: vi.fn(() => ({ sessions: [], internalCount: 0 })) }));
vi.mock('../sources/index.js', () => ({
  SOURCE_ADAPTERS: [
    { id: 'codex', label: 'Codex', list: () => ({ sessions: fixtures.sessions, internalCount: 0 }) },
    { id: 'pi', label: 'Pi', list: fixtures.otherList },
  ],
}));
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientUserId: () => 'fixture',
  getCurrentDbClientSnapshot: () => null,
  getDbClient: () => ({
    query: async (sql: string) => sql.includes('JOIN sessions')
      ? [{ sessionId: 'existing', source: 'codex', sourceSessionId: 'imported', status: 'active' }]
      : [],
  }),
}));

afterEach(() => {
  invalidateImportScan();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each(['\\\\server\\share', '\\\\?\\UNC\\server\\share', '\\\\?\\unc\\server\\share', '\\\\wsl.localhost\\Debian'])(
  'stops at the share root for %s', (root) => {
    expect([...gitMarkers(root + '\\repo', 'win32')]).toEqual([root + '\\repo\\.git', root + '\\.git']);
  },
);

it('distinguishes missing directories, ordinary repositories and linked worktrees on disk', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-directory-test-'));
  try {
    const ordinary = path.join(dir, 'ordinary');
    const linked = path.join(dir, 'linked');
    await mkdir(path.join(ordinary, '.git'), { recursive: true });
    await mkdir(path.join(linked, 'src'), { recursive: true });
    await writeFile(path.join(linked, '.git'), 'gitdir: ../ordinary/.git/worktrees/linked\n');
    expect(await inspectDirectory(ordinary)).toEqual({ exists: true, worktreeRoot: null });
    expect(await inspectDirectory(dir)).toEqual({ exists: true, worktreeRoot: null });
    vi.spyOn(fs, 'stat').mockRejectedValueOnce(Object.assign(new Error('Access denied'), { code: 'EACCES' }));
    expect((await inspectDirectory(dir)).exists).toBeNull();
    expect(await inspectDirectory(path.join(dir, 'gone'))).toEqual({ exists: false, worktreeRoot: null });
    expect(await inspectDirectory(path.join(linked, 'removed'))).toEqual({
      exists: false, worktreeRoot: ordinary.replace(/\\/g, '/'),
    });
    expect(await inspectDirectory(path.join(linked, 'src'))).toEqual({
      exists: true, worktreeRoot: ordinary.replace(/\\/g, '/'),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('bounds silent helpers, deduplicates directories and retries from the forced scan entry', async () => {
  const offline = ['\\\\?\\UNC\\offline\\share\\repo', '\\\\wsl.localhost\\Offline\\repo', 'Z:\\repo'];
  const online = '\\\\online\\share\\repo';
  const local = path.join(os.homedir(), 'fixture-project');
  function session(sourceSessionId: string, cwd: string, dialogue = false): SourceSession {
    return { source: 'codex', sourceSessionId, cwd, dialogue, title: sourceSessionId,
      createdAt: 0, updatedAt: 0, archived: false, sizeBytes: 0, locator: '' };
  }
  fixtures.sessions = [
    ...offline.map((cwd, index) => session(String(index), cwd)),
    session('copy', offline[0]!), session('crash', 'failed-helper'), session('send', 'failed-send'), session('online', online), session('local', local),
    session('dialogue', 'unused-dialogue', true), session('imported', 'unused-imported'),
  ];
  const sent: string[] = [];
  let recover = false;
  class Child extends EventEmitter {
    kill = vi.fn(() => true);
    postMessage(cwd: string) {
      sent.push(cwd);
      if (!recover && cwd === 'failed-helper') {
        queueMicrotask(() => {
          this.emit('error', new Error('fatal'));
          this.emit('exit', 1);
        });
        return;
      }
      if (!recover && cwd === 'failed-send') throw new Error('closed');
      if (recover || !offline.includes(cwd)) {
        queueMicrotask(() => this.emit('message', { exists: true, worktreeRoot: cwd === online ? local : null }));
      }
    }
  }
  const children: Child[] = [];
  vi.spyOn(utilityProcess, 'fork').mockImplementation(() => {
    const child = new Child();
    children.push(child);
    return child as unknown as Electron.UtilityProcess;
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const initial = scanImportSources();
  const same = scanImportSources();
  await vi.advanceTimersByTimeAsync(1);
  expect(sent).toEqual(offline.slice(0, 2));
  expect((await readFile(new URL('../../../../package.json', import.meta.url))).length).toBeGreaterThan(0);
  await vi.runAllTimersAsync();
  const result = await initial;
  expect(await same).toBe(result);
  const missing = new Map(result.candidates.map(c => [c.id, c.missingDir]));
  expect(['0', '1', '2', 'copy'].map(id => missing.get(id))).toEqual([true, true, true, true]);
  expect(['crash', 'send'].map(id => missing.get(id))).toEqual([null, null]);
  expect(['online', 'local'].map(id => missing.get(id))).toEqual([false, false]);
  expect(result.candidates.find(c => c.id === 'online')?.groupKey).toEqual(result.candidates.find(c => c.id === 'local')?.groupKey);
  expect(result.candidates.find(c => c.id === 'dialogue')?.dialogue).toBe(true);
  expect(result.hiddenCounts.imported).toBe(1);
  expect(sent).toEqual([...offline, 'failed-helper', 'failed-send', online, local]);
  expect(children.every(child => child.kill.mock.calls.length === 1)).toBe(true);
  recover = true;
  expect((await scanImportSources(true)).candidates.every(c => c.missingDir === false)).toBe(true);
});

it('retries timed-out Windows directories when a forced scan joins an in-flight scan', async () => {
  const offline = '\\\\?\\UNC\\offline\\share\\repo';
  fixtures.sessions = [{
    source: 'codex', sourceSessionId: 'offline', cwd: offline, title: 'offline', createdAt: 0, updatedAt: 0,
    archived: false, sizeBytes: 0, locator: '',
  }];
  const sent: string[] = [];
  let recover = false;
  class Child extends EventEmitter {
    kill = vi.fn(() => true);
    postMessage(cwd: string) {
      sent.push(cwd);
      if (recover) queueMicrotask(() => this.emit('message', { exists: true, worktreeRoot: null }));
    }
  }
  vi.spyOn(utilityProcess, 'fork').mockImplementation(() => new Child() as unknown as Electron.UtilityProcess);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const initial = scanImportSources();
  const forced = scanImportSources(true);
  await vi.runAllTimersAsync();
  expect((await initial).candidates.map(c => c.missingDir)).toEqual([true]);
  expect((await forced).candidates.map(c => c.missingDir)).toEqual([true]);
  expect(sent).toEqual([offline, offline]);
  recover = true;
  expect((await scanImportSources(true)).candidates.map(c => c.missingDir)).toEqual([false]);
});

it('retains confirmed existence when Git lookup stalls and gives an unresolved forced probe a bounded second deadline', async () => {
  vi.useFakeTimers();
  const roots = ['slow', 'git-stalled', 'offline', 'gone'];
  fixtures.sessions = roots.map(cwd => ({
    source: 'codex', sourceSessionId: cwd, cwd, title: cwd, createdAt: 0, updatedAt: 0,
    archived: false, sizeBytes: 0, locator: '',
  }));
  const lifetimes: Array<[string, number]> = [];
  class Child extends EventEmitter {
    lastRequest = '';
    started = 0;
    kill() {
      lifetimes.push([this.lastRequest, Date.now() - this.started]);
      return true;
    }
    postMessage(cwd: string) {
      this.started = Date.now();
      this.lastRequest = cwd;
      if (cwd === 'git-stalled') this.emit('message', { partial: { exists: true, worktreeRoot: null } });
      if (cwd === 'gone') this.emit('message', { exists: false, worktreeRoot: null });
      if (cwd === 'slow') setTimeout(() => this.emit('message', { exists: true, worktreeRoot: 'slow-root' }), 3000);
    }
  }
  vi.spyOn(utilityProcess, 'fork').mockImplementation(() => new Child() as unknown as Electron.UtilityProcess);
  const initial = scanImportSources();
  const forced = scanImportSources(true);
  const secondForced = scanImportSources(true);
  await vi.runAllTimersAsync();
  const status = (scan: Awaited<typeof initial>) => scan.candidates.map(c => [c.id, c.missingDir, c.groupKey]);
  expect(status(await initial)).toEqual([
    ['slow', null, 'slow'], ['git-stalled', false, 'git-stalled'], ['offline', null, 'offline'], ['gone', true, 'gone'],
  ]);
  expect(status(await forced)).toEqual([
    ['slow', false, 'slow-root'], ['git-stalled', false, 'git-stalled'], ['offline', null, 'offline'], ['gone', true, 'gone'],
  ]);
  expect(await secondForced).toBe(await forced);
  expect(lifetimes.filter(([cwd]) => cwd === 'git-stalled')).toEqual([['git-stalled', 2000], ['git-stalled', 2000]]);
  expect(lifetimes.filter(([cwd]) => cwd === 'offline')).toEqual([['offline', 2000], ['offline', 5000]]);
});

it('lists no other-tool sessions in an isolated development sandbox unless host history is allowed', async () => {
  fixtures.sessions = [{ source: 'codex', sourceSessionId: 'host-task', cwd: '', dialogue: true, title: 'Host task',
    createdAt: 0, updatedAt: 1, archived: false, sizeBytes: 0, locator: '' }];
  vi.stubEnv('XDT_ISOLATED', '1');
  try {
    expect((await scanImportSources(true)).candidates).toEqual([]);
    vi.stubEnv('XDT_ISOLATED_HOST_HISTORY', '1');
    expect((await scanImportSources(true)).candidates.map(c => c.title)).toEqual(['Host task']);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('uses only fixture sources and fails closed when a fixture source is linked outside', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'cindy-import-fixture-'));
  try {
    const root = await realpath(temp);
    const home = path.join(root, 'home');
    const external = path.join(root, 'external');
    for (const directory of ['.codex', '.claude/projects']) {
      await mkdir(path.join(home, directory), { recursive: true });
    }
    await mkdir(external);
    await symlink(external, path.join(home, '.claude', 'skills'), 'junction');
    await symlink(external, path.join(home, '.codex', 'skills'), 'junction');
    fixtures.sessions = [
      { source: 'codex', sourceSessionId: 'fixture', cwd: '', dialogue: true, title: 'Fixture task',
        createdAt: 0, updatedAt: 1, archived: false, sizeBytes: 0, locator: '' },
    ];
    fixtures.otherList.mockClear();
    vi.stubEnv('XDT_ISOLATED', '1');
    vi.stubEnv('XDT_ISOLATED_HOST_HISTORY', '1');
    vi.stubEnv('XDT_ISOLATED_HISTORY_FIXTURE_HOME', home);
    expect((await scanImportSources(true)).candidates.map(c => c.id)).toEqual(['fixture']);
    expect(fixtures.otherList).not.toHaveBeenCalled();
    await symlink(external, path.join(home, '.codex', 'sessions'), 'junction');
    expect((await scanImportSources(true)).candidates).toEqual([]);
    expect(fixtures.otherList).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    await rm(temp, { recursive: true, force: true });
  }
});
