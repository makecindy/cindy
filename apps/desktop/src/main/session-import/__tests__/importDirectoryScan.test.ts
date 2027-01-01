import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { utilityProcess } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { gitMarkers, inspectDirectory } from '../importDirectoryProcess';
import { invalidateImportScan, resolveSourceSessions, scanImportSources } from '../scan';
import type { SourceSession } from '../types';
import { installImportRuntime } from '../sessionImportOwnership';
import * as desktopRuntime from '../sessionImportRuntime.desktop';

installImportRuntime(desktopRuntime);

const fixtures = vi.hoisted(() => ({ sessions: [] as SourceSession[], encodedProject: null as string | null, listDelayMs: 0, lists: 0, imported: [] as string[] }));
vi.mock('../sources/index.js', async () => {
  const { withDecodedProjectPaths } = await import('../directoryProbe');
  return { SOURCE_ADAPTERS: [{ id: 'codex', label: 'Codex', list: withDecodedProjectPaths(async (_ctx, decode) => {
    fixtures.lists += 1;
    if (fixtures.listDelayMs) await new Promise(resolve => setTimeout(resolve, fixtures.listDelayMs));
    const decoded = fixtures.encodedProject ? await decode(fixtures.encodedProject).catch(() => undefined) : null;
    const sessions = fixtures.sessions.flatMap(session => {
      if (session.cwd !== 'decoded') return [session];
      return decoded === undefined ? [] : [{ ...session, cwd: decoded }];
    });
    return { sessions, internalCount: 0, unreadableCount: 0 };
  }) }] };
});
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientUserId: () => 'fixture',
  getCurrentDbClientSnapshot: () => null,
  getDbClient: () => ({
    query: async (sql: string) => sql.includes('JOIN sessions')
      ? ['imported', ...fixtures.imported].map(id => ({ sessionId: id, source: 'codex', sourceSessionId: id, status: 'active' }))
      : [],
  }),
}));

afterEach(() => {
  invalidateImportScan();
  fixtures.encodedProject = null;
  fixtures.listDelayMs = 0;
  fixtures.imported = [];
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
      this.emit('message', { started: true });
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
  expect(['0', '1', '2', 'copy'].map(id => missing.get(id))).toEqual([null, null, null, null]);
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
      this.emit('message', { started: true });
      sent.push(cwd);
      if (recover) queueMicrotask(() => this.emit('message', { exists: true, worktreeRoot: null }));
    }
  }
  vi.spyOn(utilityProcess, 'fork').mockImplementation(() => new Child() as unknown as Electron.UtilityProcess);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const initial = scanImportSources();
  const forced = scanImportSources(true);
  await vi.runAllTimersAsync();
  expect((await initial).candidates.map(c => c.missingDir)).toEqual([null]);
  expect((await forced).candidates.map(c => c.missingDir)).toEqual([null]);
  expect(sent).toEqual([offline, offline]);
  recover = true;
  expect((await scanImportSources(true)).candidates.map(c => c.missingDir)).toEqual([false]);
});

it('caches unconfirmed Windows directories until a rescan verifies them despite late replies', async () => {
  vi.useFakeTimers();
  const slow = 'Z:\\projects\\slow';
  const gone = 'Z:\\projects\\gone';
  fixtures.sessions = [slow, gone].map(cwd => ({
    source: 'codex', sourceSessionId: cwd, cwd, title: cwd, createdAt: 0, updatedAt: 0,
    archived: false, sizeBytes: 0, locator: '',
  }));
  const delays = [2500, 5500, 2500];
  class Child extends EventEmitter {
    kill = vi.fn(() => true);
    postMessage(cwd: string) {
      this.emit('message', { started: true });
      if (cwd === gone) this.emit('message', { exists: false, worktreeRoot: null });
      else setTimeout(() => this.emit('message', { exists: true, worktreeRoot: null }), delays.shift());
    }
  }
  vi.spyOn(utilityProcess, 'fork').mockImplementation(() => new Child() as unknown as Electron.UtilityProcess);
  const scan = async (force: boolean) => {
    const pending = scanImportSources(force);
    await vi.runAllTimersAsync();
    return (await pending).candidates.map(c => [c.id, c.missingDir]);
  };
  const initial = await scan(false);
  expect(initial).toEqual([[slow, null], [gone, true]]);
  expect(await scan(false)).toEqual(initial);
  expect(delays).toHaveLength(2);
  expect(await scan(true)).toEqual([[slow, null], [gone, true]]);
  const recovered = await scan(true);
  expect(recovered).toEqual([[slow, false], [gone, true]]);
  expect(await scan(false)).toEqual(recovered);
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
      this.emit('message', { started: true });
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

it('keeps directories confirmed when the helper process itself starts slowly', async () => {
  vi.useFakeTimers();
  const folders = ['first', 'second'];
  fixtures.sessions = folders.map(cwd => ({
    source: 'codex', sourceSessionId: cwd, cwd, title: cwd, createdAt: 0, updatedAt: 0,
    archived: false, sizeBytes: 0, locator: '',
  }));
  class Child extends EventEmitter {
    kill() { return true; }
    postMessage() {
      setTimeout(() => {
        this.emit('message', { started: true });
        this.emit('message', { exists: true, worktreeRoot: null });
      }, 6000);
    }
  }
  vi.spyOn(utilityProcess, 'fork').mockImplementation(() => new Child() as unknown as Electron.UtilityProcess);
  const scan = scanImportSources();
  await vi.runAllTimersAsync();
  expect((await scan).candidates.map(c => c.missingDir)).toEqual([false, false]);
});

const SCAN_LIMIT_MS = 20_010;

function folders(count: number) {
  fixtures.sessions = Array.from({ length: count }, (_, index) => ({
    source: 'codex' as const, sourceSessionId: String(index), cwd: 'folder-' + index, title: String(index), createdAt: 0,
    updatedAt: -index, archived: false, sizeBytes: 0, locator: '',
  }));
}

function mockHelpers(answer: (child: EventEmitter, request: unknown, index: number) => void) {
  let started = 0;
  vi.spyOn(utilityProcess, 'fork').mockImplementation(() => {
    const index = started++;
    const child = Object.assign(new EventEmitter(), {
      kill: () => true,
      postMessage: (request: unknown) => answer(child, request, index),
    });
    return child as unknown as Electron.UtilityProcess;
  });
}

async function elapsed<T>(run: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const startedAt = Date.now();
  const pending = run().then(value => ({ ms: Date.now() - startedAt, value }));
  await vi.runAllTimersAsync();
  return pending;
}

it.each([
  ['a decoded project and one folder', 'Z-repo', 1],
  ['many folders', null, 13],
  ['a decoded project and many folders', 'Z-repo', 60],
])('finishes a scan by one deadline when helpers never answer: %s', async (_name, encodedProject, count) => {
  vi.useFakeTimers();
  fixtures.encodedProject = encodedProject;
  folders(count);
  mockHelpers(() => undefined);
  const { ms, value } = await elapsed(() => scanImportSources());
  expect(value.candidates.map(c => c.missingDir)).toEqual(Array(count).fill(null));
  expect(ms).toBeLessThanOrEqual(SCAN_LIMIT_MS);
});

it('finishes a cold import with a vanished key by one deadline', async () => {
  vi.useFakeTimers();
  fixtures.encodedProject = 'Z-repo';
  folders(3);
  mockHelpers(() => undefined);
  const { ms, value } = await elapsed(() => resolveSourceSessions(['codex:0', 'codex:gone']));
  expect([...value.keys()]).toEqual(['codex:0']);
  expect(ms).toBeLessThanOrEqual(SCAN_LIMIT_MS);
});

it('finishes a forced scan by its own deadline after joining one already running', async () => {
  vi.useFakeTimers();
  folders(3);
  mockHelpers(() => undefined);
  const { ms } = await elapsed(() => Promise.all([scanImportSources(), scanImportSources(true)]));
  expect(ms).toBeLessThanOrEqual(SCAN_LIMIT_MS);
});

it.each([
  [false, 0], [false, 100], [false, 1100], [false, 2500], [false, 6000],
  [true, 0], [true, 100], [true, 1100], [true, 2500], [true, 4500], [true, 6000],
])('finishes a scan by one deadline when every folder hangs (forced %s, start %dms)', async (force, startMs) => {
  vi.useFakeTimers();
  folders(40);
  mockHelpers(child => { setTimeout(() => child.emit('message', { started: true }), startMs); });
  const { ms, value } = await elapsed(() => scanImportSources(force));
  expect(value.candidates.map(c => c.missingDir)).toEqual(Array(40).fill(null));
  expect(ms).toBeLessThanOrEqual(SCAN_LIMIT_MS);
});

it('confirms the remaining folders with the healthy helper when the other never starts', async () => {
  vi.useFakeTimers();
  folders(6);
  mockHelpers((child, request, index) => {
    if (typeof request !== 'string' || index === 0) return;
    child.emit('message', { started: true });
    child.emit('message', { exists: true, worktreeRoot: null });
  });
  const { value } = await elapsed(() => scanImportSources());
  expect(value.candidates.map(c => c.missingDir)).toEqual([null, false, false, false, false, false]);
});

it('counts the time spent creating helpers that fail to launch', async () => {
  vi.useFakeTimers();
  folders(40);
  const fork = vi.spyOn(utilityProcess, 'fork').mockImplementation(() => {
    vi.advanceTimersByTime(3000);
    throw new Error('launch failed');
  });
  const { value } = await elapsed(() => scanImportSources());
  expect(value.candidates.map(c => c.missingDir)).toEqual(Array(40).fill(null));
  expect(fork).toHaveBeenCalledTimes(7);
});

it('finishes by one deadline when the last helpers start slowly after a run of hung folders', async () => {
  vi.useFakeTimers();
  folders(24);
  mockHelpers((child, _request, index) => {
    setTimeout(() => child.emit('message', { started: true }), index < 22 ? 100 : 10_000);
  });
  const { ms, value } = await elapsed(() => scanImportSources());
  expect(value.candidates.map(c => c.missingDir)).toEqual(Array(24).fill(null));
  expect(ms).toBeLessThanOrEqual(SCAN_LIMIT_MS);
});

it('does not wait past the deadline for a stopped helper that never exits', async () => {
  vi.useFakeTimers();
  folders(3);
  installImportRuntime({
    ...desktopRuntime,
    startProbe: () => Object.assign(new EventEmitter(), {
      kill: () => true, closed: new Promise<void>(() => {}), postMessage() {},
    }) as unknown as ReturnType<typeof desktopRuntime.startProbe>,
  });
  try {
    const { ms } = await elapsed(() => Promise.all([scanImportSources(), scanImportSources(true), scanImportSources(true)]));
    expect(ms).toBeLessThanOrEqual(SCAN_LIMIT_MS);
  } finally {
    installImportRuntime(desktopRuntime);
  }
});

it.each([
  ['no time', 20], ['little time', 4],
])('keeps confirmed folders when a forced scan joins a running one that leaves %s', async (_name, hung) => {
  vi.useFakeTimers();
  folders(5 + hung);
  mockHelpers((child, request, index) => {
    const answer = () => {
      child.emit('message', { started: true });
      if (Number(String(request).slice('folder-'.length)) < 5) child.emit('message', { exists: true, worktreeRoot: 'root' });
    };
    if (index < 2) answer();
    else setTimeout(answer, 6000);
  });
  const { ms, value: [initial, forced] } = await elapsed(() => Promise.all([scanImportSources(), scanImportSources(true)]));
  const expected = [...Array(5).fill(false), ...Array(hung).fill(null)];
  const groups = initial.candidates.map(c => c.groupKey);
  expect(initial.candidates.map(c => c.missingDir)).toEqual(expected);
  expect(new Set(groups.slice(0, 5)).size).toBe(1);
  for (const later of [forced, await scanImportSources()]) {
    expect(later.candidates.map(c => c.missingDir)).toEqual(expected);
    expect(later.candidates.map(c => c.groupKey)).toEqual(groups);
  }
  expect(ms).toBeLessThanOrEqual(SCAN_LIMIT_MS);
});

it('keeps restored projects and confirmed folders when an import lists a cached scan again', async () => {
  vi.useFakeTimers();
  fixtures.encodedProject = 'Z-repo';
  folders(3);
  fixtures.sessions[0]!.cwd = 'decoded';
  let healthy = true;
  mockHelpers((child, request) => {
    if (!healthy) return;
    child.emit('message', { started: true });
    child.emit('message', typeof request === 'string' ? { exists: true, worktreeRoot: null } : 'folder-restored');
  });
  await elapsed(() => scanImportSources());
  healthy = false;
  await vi.advanceTimersByTimeAsync(1000);
  fixtures.sessions.push({ ...fixtures.sessions[1]!, sourceSessionId: 'added', cwd: 'folder-added' });
  const lists = fixtures.lists;
  const { ms, value } = await elapsed(() => resolveSourceSessions(['codex:0', 'codex:added']));
  expect(fixtures.lists).toBe(lists + 1);
  expect([...value.values()]).toMatchObject([{ cwd: 'folder-restored' }, { cwd: 'folder-added' }]);
  expect(ms).toBeLessThanOrEqual(25_000);
  expect((await scanImportSources()).candidates.map(c => [c.id, c.dialogue, c.missingDir]).sort()).toEqual([
    ['0', false, false], ['1', false, false], ['2', false, false], ['added', false, null],
  ]);
});

it('lists again for a missing key after the project helper crashed instead of importing it as a dialogue', async () => {
  vi.useFakeTimers();
  fixtures.encodedProject = 'Z-repo';
  folders(2);
  fixtures.sessions[0]!.cwd = 'decoded';
  mockHelpers((child, request, index) => {
    if (index === 0) return void child.emit('exit', 1);
    child.emit('message', { started: true });
    child.emit('message', typeof request === 'string' ? { exists: true, worktreeRoot: null } : 'folder-restored');
  });
  const { value } = await elapsed(() => resolveSourceSessions(['codex:0', 'codex:1', 'codex:gone']));
  expect([...value.values()].map(s => s.cwd)).toEqual(['folder-restored', 'folder-1']);
});

it('updates folder groups from any repository found and drops a group that no longer applies', async () => {
  vi.useFakeTimers();
  folders(1);
  let info: { exists: boolean | null; worktreeRoot: string | null } = { exists: null, worktreeRoot: 'root' };
  mockHelpers(child => {
    child.emit('message', { started: true });
    child.emit('message', info);
  });
  const [grouped] = (await elapsed(() => scanImportSources())).value.candidates;
  expect(grouped).toMatchObject({ missingDir: null, groupName: 'root' });
  await vi.advanceTimersByTimeAsync(1000);
  info = { exists: true, worktreeRoot: null };
  await elapsed(() => resolveSourceSessions(['codex:gone']));
  expect((await scanImportSources()).candidates).toMatchObject([{ missingDir: false, groupName: 'folder-0' }]);
});

it.each([[true, 'folder-0'], [false, 'root']])('drops a repository group on a joined recheck only after a complete answer (%s)', async (complete, group) => {
  vi.useFakeTimers();
  folders(2);
  let answered = 0;
  mockHelpers((child, request) => {
    child.emit('message', { started: true });
    if (request !== 'folder-0') return;
    const info = { exists: true, worktreeRoot: answered++ === 0 ? 'root' : null };
    child.emit('message', complete || info.worktreeRoot ? info : { partial: info });
  });
  const { value: [, forced] } = await elapsed(() => Promise.all([scanImportSources(), scanImportSources(true)]));
  expect(answered).toBe(2);
  expect(forced.candidates[0]).toMatchObject({ missingDir: false, groupName: group });
});

it('does not offer a task that was imported while its source stopped being listed', async () => {
  vi.useFakeTimers();
  folders(1);
  mockHelpers(child => {
    child.emit('message', { started: true });
    child.emit('message', { exists: true, worktreeRoot: null });
  });
  await elapsed(() => scanImportSources());
  fixtures.sessions = [];
  const listed = await elapsed(() => resolveSourceSessions(['codex:0', 'codex:gone']));
  expect([...listed.value.keys()]).toEqual(['codex:0']);
  invalidateImportScan();
  folders(1);
  await elapsed(() => scanImportSources());
  fixtures.sessions = [];
  fixtures.imported = ['0'];
  const imported = await elapsed(() => resolveSourceSessions(['codex:0', 'codex:gone']));
  expect([...imported.value.keys()]).toEqual([]);
});

it.each([true, false])('does not offer a wrapper whose native task is imported once the wrapper stops being listed (imported before %s)', async (before) => {
  vi.useFakeTimers();
  mockHelpers(child => {
    child.emit('message', { started: true });
    child.emit('message', { exists: true, worktreeRoot: null });
  });
  folders(1);
  const wrapper: SourceSession = { ...fixtures.sessions[0]!, source: 'paseo', sourceSessionId: 'w', underlyingNativeKey: 'codex:n' };
  fixtures.sessions = [wrapper];
  fixtures.imported = before ? ['n'] : [];
  await elapsed(() => scanImportSources());
  fixtures.imported = ['n'];
  fixtures.sessions = [];
  const keys = ['paseo:w', 'codex:gone'];
  expect([...(await elapsed(() => resolveSourceSessions(keys))).value.keys()]).toEqual([]);
  fixtures.sessions = [wrapper];
  expect([...(await elapsed(() => resolveSourceSessions(keys))).value.keys()]).toEqual([]);
  expect([...(await elapsed(() => resolveSourceSessions(keys, { includeImported: true }))).value.keys()]).toEqual(['paseo:w']);
});

it('leaves a folder unconfirmed when its task turns from a dialogue into a project before the folder is checked', async () => {
  vi.useFakeTimers();
  folders(1);
  fixtures.sessions[0]!.dialogue = true;
  mockHelpers(child => { child.emit('message', { started: true }); });
  expect((await elapsed(() => scanImportSources())).value.candidates).toMatchObject([{ dialogue: true, missingDir: false }]);
  folders(1);
  await elapsed(() => resolveSourceSessions(['codex:gone']));
  expect((await scanImportSources()).candidates).toMatchObject([{ dialogue: false, missingDir: null }]);
});

it.each([
  ['a partial answer', { partial: { exists: true, worktreeRoot: null } }, 'root'],
  ['no answer', null, 'root'],
  ['a complete answer', { exists: true, worktreeRoot: null }, 'folder-0'],
])('groups old and new tasks of one folder together when listing the sources again gets %s', async (_label, answer, groupName) => {
  vi.useFakeTimers();
  folders(1);
  let reply: object | null = { exists: true, worktreeRoot: 'root' };
  mockHelpers(child => {
    child.emit('message', { started: true });
    if (reply) child.emit('message', reply);
  });
  await elapsed(() => scanImportSources());
  reply = answer;
  await vi.advanceTimersByTimeAsync(1000);
  fixtures.sessions.push({ ...fixtures.sessions[0]!, sourceSessionId: 'added' });
  await elapsed(() => resolveSourceSessions(['codex:added']));
  expect((await scanImportSources()).candidates).toMatchObject(Array(2).fill({ missingDir: false, groupName }));
});

it('does not list sources again once a joined recheck has used up the request', async () => {
  vi.useFakeTimers();
  folders(18);
  let recovered = false;
  mockHelpers((child, request) => {
    setTimeout(() => {
      child.emit('message', { started: true });
      if (recovered && request === 'folder-0') child.emit('message', { exists: true, worktreeRoot: null });
    }, 100);
  });
  const lists = fixtures.lists;
  const initial = scanImportSources();
  const resolved = resolveSourceSessions(['codex:0', 'codex:gone']);
  await vi.advanceTimersByTimeAsync(15_000);
  const forced = scanImportSources(true);
  recovered = true;
  await vi.runAllTimersAsync();
  await initial;
  expect([...(await resolved).keys()]).toEqual(['codex:0']);
  expect((await forced).candidates[0]!.missingDir).toBe(false);
  expect(fixtures.lists).toBe(lists + 1);
  expect((await scanImportSources()).candidates[0]!.missingDir).toBe(false);
});

it.each([false, true])('gives a reused helper the full start window (forced %s)', async (force) => {
  vi.useFakeTimers();
  folders(4);
  const used = new Set<EventEmitter>();
  mockHelpers(child => {
    setTimeout(() => {
      child.emit('message', { started: true });
      child.emit('message', { exists: true, worktreeRoot: null });
    }, used.has(child) ? 2300 : 10);
    used.add(child);
  });
  const { value } = await elapsed(() => scanImportSources(force));
  expect(value.candidates.map(c => c.missingDir)).toEqual([false, false, false, false]);
});

it('answers an import on time when listing the sources again stalls', async () => {
  vi.useFakeTimers();
  folders(1);
  mockHelpers(child => {
    child.emit('message', { started: true });
    child.emit('message', { exists: true, worktreeRoot: null });
  });
  await elapsed(() => scanImportSources());
  fixtures.listDelayMs = 60_000;
  const startedAt = Date.now();
  fixtures.sessions.push({ ...fixtures.sessions[0]!, sourceSessionId: 'added' });
  const settled = vi.fn();
  const pending = resolveSourceSessions(['codex:0', 'codex:added']).then(value => ({ value, ms: Date.now() - startedAt }));
  void pending.then(settled);
  await vi.advanceTimersByTimeAsync(24_999);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  const { ms, value } = await pending;
  expect([...value.keys()]).toEqual(['codex:0']);
  expect(ms).toBe(25_000);
  await vi.runAllTimersAsync();
  expect((await scanImportSources()).candidates).toHaveLength(2);
});

it('does not cache a scan that was still running when its results were invalidated', async () => {
  folders(1);
  const release = Promise.withResolvers<void>();
  mockHelpers((child, _request, index) => {
    void (index === 0 ? release.promise : Promise.resolve()).then(() => {
      child.emit('message', { started: true });
      child.emit('message', { exists: true, worktreeRoot: null });
    });
  });
  const stale = scanImportSources();
  await vi.waitFor(() => expect(utilityProcess.fork).toHaveBeenCalledTimes(1));
  invalidateImportScan();
  folders(2);
  release.resolve();
  expect((await stale).candidates).toHaveLength(1);
  expect((await scanImportSources()).candidates).toHaveLength(2);
});
