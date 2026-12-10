import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { utilityProcess } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { gitMarkers, inspectDirectory } from '../importDirectoryProcess';
import { invalidateImportScan, scanImportSources } from '../scan';
import type { SourceSession } from '../types';

const fixtures = vi.hoisted(() => ({ sessions: [] as SourceSession[] }));
vi.mock('../sources/index.js', () => ({
  SOURCE_ADAPTERS: [{ id: 'codex', label: 'Codex', list: () => ({ sessions: fixtures.sessions, internalCount: 0 }) }],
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
  const same = scanImportSources(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(sent).toEqual(offline.slice(0, 2));
  expect((await readFile(new URL('../../../../package.json', import.meta.url))).length).toBeGreaterThan(0);
  await vi.runAllTimersAsync();
  const result = await initial;
  expect(await same).toBe(result);
  expect(result.candidates.filter(c => c.missingDir).map(c => c.id)).toEqual(['0', '1', '2', 'copy', 'crash', 'send']);
  expect(result.candidates.find(c => c.id === 'online')?.groupKey).toEqual(result.candidates.find(c => c.id === 'local')?.groupKey);
  expect(result.candidates.find(c => c.id === 'dialogue')?.dialogue).toBe(true);
  expect(result.hiddenCounts.imported).toBe(1);
  expect(sent).toEqual([...offline, 'failed-helper', 'failed-send', online, local]);
  expect(children.every(child => child.kill.mock.calls.length === 1)).toBe(true);
  recover = true;
  expect((await scanImportSources(true)).candidates.every(c => !c.missingDir)).toBe(true);
});
