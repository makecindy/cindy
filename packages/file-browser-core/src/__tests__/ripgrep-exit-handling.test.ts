import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SearchEvent } from '../search/types.js';

function finishFakeChild(
  child: ChildProcessWithoutNullStreams,
  exitCode: number | null,
  signal: NodeJS.Signals | null = null,
): void {
  (child as any).exitCode = exitCode;
  (child as any).signalCode = signal;
  (child.stdout as PassThrough).end();
  child.emit('close', exitCode, signal);
}

function createSigtermIgnoringChild(): ChildProcessWithoutNullStreams {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  (child as any).stdout = new PassThrough();
  (child as any).stderr = new PassThrough();
  (child as any).killed = false;
  (child as any).exitCode = null;
  (child as any).signalCode = null;

  child.kill = vi.fn((signal: NodeJS.Signals) => {
    (child as any).killed = true;
    if (signal === 'SIGKILL') finishFakeChild(child, null, signal);
    return true;
  }) as any;

  return child;
}

afterEach(() => {
  vi.useRealTimers();
});

type SpawnHandler = (
  command: string,
  args?: readonly string[],
  options?: Record<string, unknown>,
) => ChildProcessWithoutNullStreams;

let spawnHandler: SpawnHandler = () => {
  throw new Error('spawnHandler not set');
};

vi.mock('node:child_process', () => ({
  spawn: (...args: Parameters<SpawnHandler>) => spawnHandler(...args),
}));

function createFakeChild(exitCode: number, stdoutLines: string[] = []): ChildProcessWithoutNullStreams {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  const stdout = new PassThrough();
  (child as any).stdout = stdout;
  (child as any).stderr = new PassThrough();
  (child as any).killed = false;
  (child as any).exitCode = null;

  let ended = false;
  process.nextTick(() => {
    if (ended) return;
    for (const line of stdoutLines) {
      if (ended) break;
      stdout.write(line + '\n');
    }
    if (!ended) {
      ended = true;
      stdout.end();
    }
    (child as any).exitCode = exitCode;
    child.emit('close', exitCode, null);
  });

  child.kill = vi.fn(() => {
    (child as any).killed = true;
    if (!ended) {
      ended = true;
      stdout.end();
    }
    return true;
  }) as any;

  return child;
}

describe('listAllFiles error handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects when rg exits with non-zero code', async () => {
    spawnHandler = () => createFakeChild(2);

    const { listAllFiles } = await import('../listAllFiles.js');
    await expect(
      listAllFiles({ rgPath: '/fake/rg', workdir: '/tmp/work' }),
    ).rejects.toThrow(/ripgrep exited with code 2/);
  });

  it('resolves when rg exits with code 0', async () => {
    spawnHandler = () => createFakeChild(0, ['file1.ts', 'file2.js']);

    const { listAllFiles } = await import('../listAllFiles.js');
    const result = await listAllFiles({ rgPath: '/fake/rg', workdir: '/tmp/work' });
    expect(result.truncated).toBe(false);
    expect(result.files).toEqual(['file1.ts', 'file2.js']);
  });

  it('does not kill rg or truncate when the file count exactly reaches cap', async () => {
    const child = createFakeChild(0, ['file1.ts', 'file2.ts']);
    spawnHandler = () => child;

    const { listAllFiles } = await import('../listAllFiles.js');
    const result = await listAllFiles({ rgPath: '/fake/rg', workdir: '/tmp/work', cap: 2 });
    expect(result.files).toEqual(['file1.ts', 'file2.ts']);
    expect(result.truncated).toBe(false);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('resolves when truncated (rg killed by us, exit code non-zero is OK)', async () => {
    spawnHandler = () => createFakeChild(1, ['a.ts', 'b.ts']);

    const { listAllFiles } = await import('../listAllFiles.js');
    const result = await listAllFiles({ rgPath: '/fake/rg', workdir: '/tmp/work', cap: 1 });
    expect(result.files.length).toBe(1);
    expect(result.truncated).toBe(true);
  });

  it('escalates to SIGKILL when capped rg ignores SIGTERM', async () => {
    vi.useFakeTimers();
    const child = createSigtermIgnoringChild();
    spawnHandler = () => child;

    const { listAllFiles } = await import('../listAllFiles.js');
    const resultPromise = listAllFiles({ rgPath: '/fake/rg', workdir: '/tmp/work', cap: 1 });
    (child.stdout as PassThrough).write('a.ts\n');
    expect(child.kill).not.toHaveBeenCalled();
    (child.stdout as PassThrough).write('b.ts\n');
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');

    await vi.advanceTimersByTimeAsync(200);
    if (child.exitCode === null && child.signalCode === null) {
      finishFakeChild(child, null, 'SIGKILL');
    }
    const result = await resultPromise;

    expect(result.truncated).toBe(true);
    expect(child.kill).toHaveBeenNthCalledWith(2, 'SIGKILL');
  });
});

describe('RipgrepSearcher fatal exit handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeLogger() {
    return {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
  }

  async function importSearcher() {
    const mod = await import('../search/RipgrepSearcher.js');
    return mod.RipgrepSearcher;
  }

  function waitForSearch(
    searcher: InstanceType<Awaited<ReturnType<typeof importSearcher>>>,
    searchId: string,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      const handler = (ev: any) => {
        if (ev.searchId === searchId && (ev.type === 'end' || ev.type === 'error')) {
          searcher.removeListener('event', handler);
          resolve();
        }
      };
      searcher.on('event', handler);
    });
  }

  it('matches supported file extensions case-insensitively even for case-sensitive searches', async () => {
    let args: readonly string[] = [];
    spawnHandler = (_command, actualArgs) => {
      args = actualArgs ?? [];
      return createFakeChild(1);
    };
    const RipgrepSearcher = await importSearcher();
    const searcher = new RipgrepSearcher({ rgPath: '/fake/rg', logger: makeLogger() });
    const id = searcher.start({ query: 'needle', workdir: '/tmp/work', caseSensitive: true, maxMatches: 100 });
    await waitForSearch(searcher, id);
    const globs = args.filter((_arg, index) => index > 0 && args[index - 1] === '--iglob');
    expect(globs).toEqual(expect.arrayContaining(['*.txt', '*.md', '*.props', '*.axaml', '*.csproj.user', '*.razor', '*.graphqls', '*.thrift']));
    expect(args).not.toContain('*.nupkg');
    expect(args).not.toContain('-i');
  });

  it('emits only type:error when rg fails to spawn asynchronously', async () => {
    const { spawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const RipgrepSearcher = await importSearcher();
    const workdir = await mkdtemp(path.join(tmpdir(), 'rg-spawn-'));

    try {
      const closed = new Promise<void>((resolve) => {
        spawnHandler = (command, args, options) => {
          const child = spawn(command, args, options);
          child.once('close', () => resolve());
          return child;
        };
      });
      const searcher = new RipgrepSearcher({ rgPath: path.join(workdir, 'missing-rg'), logger: makeLogger() });
      const events: SearchEvent[] = [];
      searcher.on('event', (event: SearchEvent) => events.push(event));

      const searchId = searcher.start({ query: 'needle', workdir, caseSensitive: false, maxMatches: 100 });
      await closed;

      const searchEvents = events.filter((event) => event.searchId === searchId);
      expect(searchEvents.map((event) => event.type)).toEqual(['error']);
      expect(searchEvents[0]).toMatchObject({ message: expect.stringContaining('ENOENT') });
    } finally {
      await rmdir(workdir);
    }
  });

  it('emits type:error when rg exits with code 2', async () => {
    spawnHandler = () => createFakeChild(2);

    const RipgrepSearcher = await importSearcher();
    const logger = makeLogger();
    const searcher = new RipgrepSearcher({ rgPath: '/fake/rg', logger });

    const events: unknown[] = [];
    searcher.on('event', (ev) => events.push(ev));

    const searchId = searcher.start({ query: 'needle', workdir: '/tmp/work', caseSensitive: false, maxMatches: 100 });
    await waitForSearch(searcher, searchId);

    const errorEvents = events.filter(
      (e: any) => e.type === 'error' && e.searchId === searchId,
    );
    expect(errorEvents.length).toBe(1);
    expect((errorEvents[0] as any).message).toMatch(/fatal error/);

    const endEvents = events.filter(
      (e: any) => e.type === 'end' && e.searchId === searchId,
    );
    expect(endEvents.length).toBe(0);
  });

  it('emits type:end when rg exits with code 1 (no matches)', async () => {
    spawnHandler = () => createFakeChild(1);

    const RipgrepSearcher = await importSearcher();
    const logger = makeLogger();
    const searcher = new RipgrepSearcher({ rgPath: '/fake/rg', logger });

    const events: unknown[] = [];
    searcher.on('event', (ev) => events.push(ev));

    const searchId = searcher.start({ query: 'needle', workdir: '/tmp/work', caseSensitive: false, maxMatches: 100 });
    await waitForSearch(searcher, searchId);

    const errorEvents = events.filter(
      (e: any) => e.type === 'error' && e.searchId === searchId,
    );
    expect(errorEvents.length).toBe(0);

    const endEvents = events.filter(
      (e: any) => e.type === 'end' && e.searchId === searchId,
    );
    expect(endEvents.length).toBe(1);
    expect((endEvents[0] as any).truncated).toBe(false);
  });

  it('escalates cancellation to SIGKILL when rg ignores SIGTERM', async () => {
    vi.useFakeTimers();
    const child = createSigtermIgnoringChild();
    spawnHandler = () => child;

    const RipgrepSearcher = await importSearcher();
    const searcher = new RipgrepSearcher({ rgPath: '/fake/rg', logger: makeLogger() });
    const searchId = searcher.start({
      query: 'needle',
      workdir: '/tmp/work',
      caseSensitive: false,
      maxMatches: 100,
    });

    searcher.cancel(searchId);
    await vi.advanceTimersByTimeAsync(200);

    expect(child.kill).toHaveBeenNthCalledWith(1, 'SIGTERM');
    expect(child.kill).toHaveBeenNthCalledWith(2, 'SIGKILL');
  });

  it('emits type:end when rg exits with code 0', async () => {
    spawnHandler = () =>
      createFakeChild(0, [
        JSON.stringify({ type: 'match', data: { path: { text: 'a.ts' }, lines: { text: 'needle' }, line_number: 1, submatches: [] } }),
        JSON.stringify({ type: 'summary', data: { stats: { matches: 1 }, elapsed_total: { human: '0.01s' } } }),
      ]);

    const RipgrepSearcher = await importSearcher();
    const logger = makeLogger();
    const searcher = new RipgrepSearcher({ rgPath: '/fake/rg', logger });

    const events: unknown[] = [];
    searcher.on('event', (ev) => events.push(ev));

    const searchId = searcher.start({ query: 'needle', workdir: '/tmp/work', caseSensitive: false, maxMatches: 100 });
    await waitForSearch(searcher, searchId);

    const errorEvents = events.filter(
      (e: any) => e.type === 'error' && e.searchId === searchId,
    );
    expect(errorEvents.length).toBe(0);

    const endEvents = events.filter(
      (e: any) => e.type === 'end' && e.searchId === searchId,
    );
    expect(endEvents.length).toBe(1);
    expect((endEvents[0] as any).totalMatches).toBe(1);
  });
});
