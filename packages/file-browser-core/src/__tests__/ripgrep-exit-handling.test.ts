import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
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

function createFakeChild(exitCode: number, stdoutLines: string[] = [], delimiter = '\n', stderrText = ''): ChildProcessWithoutNullStreams {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  const stdout = new PassThrough();
  (child as any).stdout = stdout;
  (child as any).stderr = new PassThrough();
  (child as any).killed = false;
  (child as any).exitCode = null;

  let ended = false;
  process.nextTick(() => {
    if (ended) return;
    for (const chunk of stderrText.match(/[^]{1,50}/g) ?? []) child.stderr.emit('data', chunk);
    for (const line of stdoutLines) {
      if (ended) break;
      stdout.write(line + delimiter);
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

const FATAL_STDERR = [
  ['a regex error', 'rg: regex parse error:\n    (?:()\n    ^\nerror: unclosed group\n'],
  ['a bad argument', 'rg: unrecognized flag --bogus\n'],
  ['a disk error next to a deleted file', 'rg: ./gone: No such file or directory (os error 2)\nrg: ./disk: Input/output error (os error 1117)\n'],
  ['an endless line', 'x'.repeat(70_000)],
  ['no reason at all', ''],
] as const;

const SKIPPED_STDERR = [
  "rg: ./src/.ignore: line 1: error parsing glob '{a': unclosed alternate group",
  "./src/.ignore: line 2: error parsing glob '{b': unclosed alternate group",
  `rg: ./locked: 拒绝访问。 (os error ${process.platform === 'win32' ? 5 : 13})\r`,
  `rg: ./busy: unavailable (os error ${process.platform === 'win32' ? 32 : 2})`,
].join('\n');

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

  it.each(FATAL_STDERR)('still rejects code 2 with files listed when rg reports %s', async (_reason, stderrText) => {
    spawnHandler = () => createFakeChild(2, ['a.ts'], '\0', stderrText);

    const { listAllFiles } = await import('../listAllFiles.js');
    await expect(
      listAllFiles({ rgPath: '/fake/rg', workdir: '/tmp/work' }),
    ).rejects.toThrow(/ripgrep exited with code 2/);
  });

  it('keeps the listed files when rg only skipped paths, but rejects when it listed none', async () => {
    const { listAllFiles } = await import('../listAllFiles.js');
    spawnHandler = () => createFakeChild(2, ['a.ts'], '\0', SKIPPED_STDERR);
    expect(await listAllFiles({ rgPath: '/fake/rg', workdir: '/tmp/work' })).toMatchObject({ files: ['a.ts'], truncated: false });

    spawnHandler = () => createFakeChild(2, [], '\0', SKIPPED_STDERR);
    await expect(listAllFiles({ rgPath: '/fake/rg', workdir: '/tmp/work' })).rejects.toThrow(/ripgrep exited with code 2/);
  });

  it('passes --no-config and --no-follow only when projectRootOnly is enabled', async () => {
    const calls: (readonly string[])[] = [];
    spawnHandler = (_command, actualArgs) => {
      calls.push(actualArgs ?? []);
      return createFakeChild(0, ['a.ts'], '\0');
    };
    const { listAllFiles } = await import('../listAllFiles.js');
    await listAllFiles({ rgPath: '/fake/rg', workdir: '/tmp/work' });
    await listAllFiles({ rgPath: '/fake/rg', workdir: '/tmp/work', projectRootOnly: true });
    expect(calls[0]).not.toContain('--no-config');
    expect(calls[0]).not.toContain('--no-follow');
    expect(calls[1]).toContain('--no-config');
    expect(calls[1]).toContain('--no-follow');
  });

  it('resolves when rg exits with code 0', async () => {
    spawnHandler = () => createFakeChild(0, ['file1.ts', 'file2.js'], '\0');

    const { listAllFiles } = await import('../listAllFiles.js');
    const result = await listAllFiles({ rgPath: '/fake/rg', workdir: '/tmp/work' });
    expect(result.truncated).toBe(false);
    expect(result.files).toEqual(['file1.ts', 'file2.js']);
  });

  it.skipIf(process.platform === 'win32')('keeps literal backslashes distinct from POSIX path separators', async () => {
    spawnHandler = () => createFakeChild(0, ['./docs\\report.txt', './docs/report.txt'], '\0');
    const { listAllFiles } = await import('../listAllFiles.js');
    const result = await listAllFiles({ rgPath: '/fake/rg', workdir: '/tmp/work' });
    expect(result.files).toEqual(['docs\\report.txt', 'docs/report.txt']);
  });

  it('preserves newlines and split UTF-8 characters in NUL-delimited file names', async () => {
    const child = createSigtermIgnoringChild();
    spawnHandler = (_, args) => {
      expect(args).toContain('--null');
      return child;
    };

    const { listAllFiles } = await import('../listAllFiles.js');
    const result = listAllFiles({ rgPath: '/fake/rg', workdir: '/tmp/work', cap: 2 });
    const data = Buffer.from('./中\n文.ts\0./next.ts\0');
    const stdout = child.stdout as PassThrough;
    stdout.write(data.subarray(0, 3));
    stdout.write(data.subarray(3));
    finishFakeChild(child, 0);

    await expect(result).resolves.toMatchObject({ files: ['中\n文.ts', 'next.ts'], truncated: false });
  });

  it('does not kill rg or truncate when the file count exactly reaches cap', async () => {
    const child = createFakeChild(0, ['file1.ts', 'file2.ts'], '\0');
    spawnHandler = () => child;

    const { listAllFiles } = await import('../listAllFiles.js');
    const result = await listAllFiles({ rgPath: '/fake/rg', workdir: '/tmp/work', cap: 2 });
    expect(result.files).toEqual(['file1.ts', 'file2.ts']);
    expect(result.truncated).toBe(false);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('resolves when truncated (rg killed by us, exit code non-zero is OK)', async () => {
    spawnHandler = () => createFakeChild(1, ['a.ts', 'b.ts'], '\0');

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
    (child.stdout as PassThrough).write('a.ts\0');
    expect(child.kill).not.toHaveBeenCalled();
    (child.stdout as PassThrough).write('b.ts\0');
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

  function expandBraceGlob(pattern: string): string[] {
    const open = pattern.indexOf('{');
    const close = pattern.lastIndexOf('}');
    if (open < 0 || close <= open) return [pattern];
    const prefix = pattern.slice(0, open);
    const suffix = pattern.slice(close + 1);
    return pattern.slice(open + 1, close).split(',').map((item) => `${prefix}${item}${suffix}`);
  }

  it('matches supported file extensions case-insensitively with compact brace globs even for case-sensitive searches', async () => {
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
    expect(globs).toHaveLength(2);
    expect(globs[0]).toMatch(/^\*\.\{[^}]+\}$/);
    expect(globs[1]).toMatch(/^\{[^}]+\}$/);
    const expanded = globs.flatMap(expandBraceGlob);
    expect(expanded).toEqual(expect.arrayContaining([
      '*.txt',
      '*.md',
      '*.mmd',
      '*.mermaid',
      '*.props',
      '*.axaml',
      '*.csproj.user',
      '*.razor',
      '*.graphqls',
      '*.thrift',
      '*.gitignore',
      '*.env.local',
      'dockerfile',
      'makefile',
    ]));
    expect(expanded).not.toContain('*.nupkg');
    expect(args).not.toContain('-i');
    expect(args).toContain('--max-count=100');
  });

  it('emits exact case-appropriate exclude globs, skips glob-ambiguous paths, and filters them before counting', async () => {
    let args: readonly string[] = [];
    spawnHandler = (_command, actualArgs) => {
      args = actualArgs ?? [];
      return createFakeChild(0, [
        JSON.stringify({ type: 'begin', data: { path: { text: '/tmp/work/École/a*[b]{c} /secret.txt' } } }),
        JSON.stringify({ type: 'match', data: { path: { text: '/tmp/work/École/a*[b]{c} /secret.txt' }, lines: { text: 'needle' }, line_number: 1, submatches: [] } }),
        JSON.stringify({ type: 'begin', data: { path: { text: '/tmp/work/École/aXXbXXcX/visible.txt' } } }),
        JSON.stringify({ type: 'match', data: { path: { text: '/tmp/work/École/aXXbXXcX/visible.txt' }, lines: { text: 'needle' }, line_number: 1, submatches: [] } }),
        JSON.stringify({ type: 'begin', data: { path: { text: '/tmp/work/Data/cn/visible.txt' } } }),
        JSON.stringify({ type: 'match', data: { path: { text: '/tmp/work/Data/cn/visible.txt' }, lines: { text: 'needle' }, line_number: 1, submatches: [] } }),
      ]);
    };
    const RipgrepSearcher = await importSearcher();
    const searcher = new RipgrepSearcher({ rgPath: '/fake/rg', logger: makeLogger() });
    const events: SearchEvent[] = [];
    searcher.on('event', (event: SearchEvent) => events.push(event));
    const id = searcher.start({
      query: 'needle',
      workdir: '/tmp/work',
      caseSensitive: false,
      maxMatches: 5,
      exclude: ['data/cn', 'École/a*[b]{c} '],
      excludeCaseInsensitive: false,
    });
    await waitForSearch(searcher, id);
    const globs = args.filter((_arg, index) => index > 0 && args[index - 1] === '--glob');
    expect(globs).toEqual(['!/data/cn', '!/data/cn/**']);
    expect(args).not.toContain('--no-config');
    expect(args).not.toContain('--no-follow');
    expect(events.filter((e) => e.type === 'match').map((e) => (e as any).relPath)).toEqual([
      'École/aXXbXXcX/visible.txt',
      'Data/cn/visible.txt',
    ]);
    expect(events.at(-1)).toMatchObject({ type: 'end', totalMatches: 2, totalFiles: 2, truncated: false });

    spawnHandler = (_command, actualArgs) => {
      args = actualArgs ?? [];
      return createFakeChild(1);
    };
    const idCi = searcher.start({
      query: 'needle',
      workdir: '/tmp/work',
      caseSensitive: false,
      maxMatches: 1,
      exclude: ['data/cn', 'École/a*[b]{c} '],
      excludeCaseInsensitive: true,
    });
    await waitForSearch(searcher, idCi);
    const iglobs = args.filter((_arg, index) => index > 0 && args[index - 1] === '--iglob');
    expect(iglobs.slice(-2)).toEqual(['!/data/cn', '!/data/cn/**']);
  });

  it('normalizes scan paths in linear time without regex backtracking on long slash runs', async () => {
    const { normalizeScanRelPath } = await import('../search/RipgrepSearcher.js');
    expect(normalizeScanRelPath('./foo/bar')).toBe('foo/bar');
    expect(normalizeScanRelPath('.///foo///')).toBe('foo');
    expect(normalizeScanRelPath('///a/b///')).toBe('a/b');
    expect(normalizeScanRelPath('./.hidden/')).toBe('.hidden');
    expect(normalizeScanRelPath('.hidden/')).toBe('.hidden');
    expect(normalizeScanRelPath('./')).toBe('');
    expect(normalizeScanRelPath('/')).toBe('');
    expect(normalizeScanRelPath('.')).toBe('.');
    const slashes = '/'.repeat(100_000);
    expect(normalizeScanRelPath(`${slashes}a/b${slashes}`)).toBe('a/b');
    expect(normalizeScanRelPath(`.${slashes}a${slashes}`)).toBe('a');
    expect(normalizeScanRelPath(slashes)).toBe('');
  });

  it('handles empty lists, singletons, special glob characters, and chunk limits in buildTextFileGlobArgs', async () => {
    const { buildTextFileGlobArgs } = await import('../search/RipgrepSearcher.js');

    expect(buildTextFileGlobArgs([], [])).toEqual([]);
    expect(buildTextFileGlobArgs(['.ts'], ['dockerfile'])).toEqual([
      '--iglob', '*.ts',
      '--iglob', 'dockerfile',
    ]);
    expect(buildTextFileGlobArgs(['.ts', '.js', '.ts', '.a,b', 'rawext'], ['dockerfile', 'makefile', 'weird{name}'])).toEqual([
      '--iglob', '*.{ts,js}',
      '--iglob', '*.a,b',
      '--iglob', '*rawext',
      '--iglob', '{dockerfile,makefile}',
      '--iglob', 'weird{name}',
    ]);

    const chunked = buildTextFileGlobArgs(['.alpha', '.bravo', '.charlie', '.delta'], [], 18);
    const globs = chunked.filter((_arg, index) => index > 0 && chunked[index - 1] === '--iglob');
    expect(globs.length).toBeGreaterThan(1);
    expect(globs.every((glob) => glob.length <= 18)).toBe(true);
    expect(globs.flatMap(expandBraceGlob)).toEqual(['*.alpha', '*.bravo', '*.charlie', '*.delta']);
  });

  it('keeps matches whose line contains Unicode line separators', async () => {
    const lineText = 'needle\u2028middle\u2029tail';
    spawnHandler = () => createFakeChild(0, [
      JSON.stringify({ type: 'match', data: { path: { text: 'a.txt' }, lines: { text: lineText }, line_number: 1, submatches: [] } }),
    ]);
    const RipgrepSearcher = await importSearcher();
    const searcher = new RipgrepSearcher({ rgPath: '/fake/rg', logger: makeLogger() });
    const events: SearchEvent[] = [];
    searcher.on('event', (event: SearchEvent) => events.push(event));
    const id = searcher.start({ query: 'needle', workdir: '/tmp/work', caseSensitive: true, maxMatches: 100 });
    await waitForSearch(searcher, id);
    expect(events).toEqual([
      expect.objectContaining({ type: 'match', lineText }),
      expect.objectContaining({ type: 'end', totalMatches: 1 }),
    ]);
  });

  it('finishes a failed spawn before notifying listeners and ignores its close during a retry', async () => {
    const child = createSigtermIgnoringChild();
    spawnHandler = () => child;
    const RipgrepSearcher = await importSearcher();
    const searcher = new RipgrepSearcher({ rgPath: 'rg', logger: makeLogger() });
    const query = { query: 'needle', workdir: process.cwd(), caseSensitive: false, maxMatches: 100 };
    const events: SearchEvent[] = [];
    searcher.on('event', (event: SearchEvent) => {
      events.push(event);
      if (event.type === 'error') searcher.cancel(event.searchId);
    });

    const failedId = searcher.start(query);
    child.emit('error', new Error('spawn rg EACCES'));
    expect(child.stdout.listenerCount('data')).toBe(0);
    expect(child.kill).toHaveBeenCalledOnce();

    spawnHandler = () => createFakeChild(0, [
      JSON.stringify({ type: 'match', data: { path: { text: 'a.txt' }, lines: { text: 'needle' }, line_number: 1, submatches: [] } }),
    ]);
    const retryId = searcher.start(query);
    finishFakeChild(child, -1);
    await waitForSearch(searcher, retryId);
    expect(events).toEqual([
      { type: 'error', searchId: failedId, message: 'Error: spawn rg EACCES' },
      expect.objectContaining({ type: 'match', searchId: retryId }),
      expect.objectContaining({ type: 'end', searchId: retryId, totalMatches: 1, truncated: false }),
    ]);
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

  it.each([...FATAL_STDERR.map(([reason, text]) => [reason, text, 'error']), ['only skipped paths', SKIPPED_STDERR, 'end']])('finishes a code 2 search with matches when rg reports %s', async (_reason, stderrText, last) => {
    spawnHandler = () =>
      createFakeChild(2, [
        JSON.stringify({ type: 'match', data: { path: { text: 'a.ts' }, lines: { text: 'needle' }, line_number: 1, submatches: [] } }),
      ], '\n', stderrText);

    const RipgrepSearcher = await importSearcher();
    const searcher = new RipgrepSearcher({ rgPath: '/fake/rg', logger: makeLogger() });
    const types: string[] = [];
    searcher.on('event', (ev) => types.push(ev.type));

    const searchId = searcher.start({ query: 'needle', workdir: '/tmp/work', caseSensitive: false, maxMatches: 100 });
    await waitForSearch(searcher, searchId);
    expect(types).toEqual(['match', last]);
  });

  describe('when rg exits with code 2 without a match', () => {
    const denied = process.platform === 'win32' ? 'Access is denied. (os error 5)' : 'Permission denied (os error 13)';
    const workdir = '/tmp/work (a+b)[1]';
    type Case = [name: string, stderr: string, options: { workdir?: string; projectRootOnly?: boolean }];

    async function searchWithStderr(stderr: string, options: Case[2]) {
      const child = createSigtermIgnoringChild();
      spawnHandler = () => child;
      const RipgrepSearcher = await importSearcher();
      const searcher = new RipgrepSearcher({
        rgPath: '/fake/rg', logger: makeLogger(), projectRootOnly: options.projectRootOnly,
      });
      const events: unknown[] = [];
      searcher.on('event', (event) => events.push(event));
      searcher.start({ query: 'absent', workdir: options.workdir ?? workdir, caseSensitive: false, maxMatches: 100 });
      const drained = new Promise((resolve) => child.stderr.once('end', resolve));
      (child.stderr as PassThrough).end(stderr);
      await drained;
      finishFakeChild(child, 2);
      return events;
    }

    it.each<Case>([
      ['rg 14+', `rg: ${workdir}/data: ${denied}\n`, {}],
      ['rg 13', `${workdir}/data: ${denied}\n`, {}],
      ['a workdir with a trailing slash', `rg: ${workdir}/data: ${denied}\n`, { workdir: `${workdir}/` }],
      ['rg 14+ searching .', `rg: ./data: ${denied}\n`, { projectRootOnly: true }],
      ['rg 13 searching .', `./data: ${denied}\n`, { projectRootOnly: true }],
    ])('ends with no results when only paths inside the target were skipped (%s)', async (_name, stderr, options) => {
      expect(await searchWithStderr(stderr, options)).toEqual([
        expect.objectContaining({ type: 'end', totalMatches: 0, truncated: false }),
      ]);
    });

    it.each<Case>([
      ['rg 14+', `rg: ${workdir}: ${denied}\n`, {}],
      ['rg 13', `${workdir}: ${denied}\n`, {}],
      ['a trailing slash', `rg: ${workdir}/: ${denied}\n`, { workdir: `${workdir}/` }],
      ['trailing slashes omitted by rg', `rg: ${workdir}: ${denied}\n`, { workdir: `${workdir}///` }],
      ['internal slashes preserved', `rg: ${workdir}///src: ${denied}\n`, { workdir: `${workdir}///src//` }],
      ['the filesystem root', `rg: /: ${denied}\n`, { workdir: '///' }],
      ['rg 14+ searching .', `rg: .: ${denied}\n`, { projectRootOnly: true }],
      ['rg 13 searching .', `.: ${denied}\n`, { projectRootOnly: true }],
      ['another error besides a skipped path', `rg: ${workdir}/data: ${denied}\nrg: unexpected failure\n`, {}],
      ...(process.platform === 'win32' ? [
        ['Windows separators', `rg: C:\\work: ${denied}\r\n`, { workdir: 'C:/work/' }],
        ['Windows .\\', `rg: .\\: ${denied}\r\n`, { projectRootOnly: true }],
      ] satisfies Case[] : []),
    ])('still fails when the target itself was unreadable or the cause is unknown (%s)', async (_name, stderr, options) => {
      expect(await searchWithStderr(stderr, options)).toEqual([
        expect.objectContaining({ type: 'error', message: expect.stringMatching(/fatal error/) }),
      ]);
    });
  });

  it('emits only type:error and no type:end when the rg process fails with a spawn error', async () => {
    const child = createSigtermIgnoringChild();
    spawnHandler = () => child;

    const RipgrepSearcher = await importSearcher();
    const logger = makeLogger();
    const searcher = new RipgrepSearcher({ rgPath: '/fake/rg', logger });

    const events: any[] = [];
    searcher.on('event', (ev) => events.push(ev));

    const searchId = searcher.start({ query: 'needle', workdir: '/tmp/work', caseSensitive: false, maxMatches: 100 });
    const spawnError = Object.assign(new Error('spawn /fake/rg EACCES'), { code: 'EACCES' });
    child.emit('error', spawnError);

    expect(events.map((e) => e.type)).toEqual(['error']);
    expect(events[0]).toMatchObject({ searchId, message: expect.stringContaining('EACCES') });
    expect(logger.error).toHaveBeenCalledWith('rg child error', { searchId, error: expect.stringContaining('EACCES') });

    finishFakeChild(child, -2);
    await Promise.resolve();
    expect(events.map((e) => e.type)).toEqual(['error']);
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
