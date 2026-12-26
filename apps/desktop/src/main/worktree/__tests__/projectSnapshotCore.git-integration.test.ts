import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readProjectSnapshot } from '../projectSnapshotCore';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

describe('fixed project snapshot', () => {
  let repo: string;
  let commit: string;
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const read = async (operation: string, args: Record<string, unknown>) =>
    JSON.parse(await readProjectSnapshot(repo, commit, 'snapshot_' + operation, args));
  beforeAll(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-project-snapshot-'));
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    await fs.mkdir(path.join(repo, 'src'));
    await fs.writeFile(path.join(repo, 'src', 'one [a].ts'), 'start\nneedle.* match\nneedle.* end\n');
    await fs.writeFile(path.join(repo, 'src', 'test.ts'), 'needle has no pattern\n');
    await fs.writeFile(path.join(repo, '.env'), 'needle.* restricted\n');
    await fs.writeFile(path.join(repo, 'src', '.env.local'), 'needle.* restricted\n');
    await fs.writeFile(path.join(repo, 'binary'), 'needle.*\0binary');
    await fs.writeFile(path.join(repo, 'wide'), ('x'.repeat(4000) + 'word\n').repeat(100));
    if (process.platform !== 'win32') {
      await fs.symlink('.env', path.join(repo, 'linked'));
      await fs.writeFile(path.join(repo, 'odd\npath'), 'needle.* restricted\n');
    }
    git('add', '-f', '.');
    git('commit', '-qm', 'snapshot');
    git('branch', 'previous');
    await fs.appendFile(path.join(repo, 'src', 'test.ts'), 'second\n');
    git('commit', '-qam', 'second');
    commit = git('rev-parse', 'HEAD');
    await fs.writeFile(path.join(repo, 'src', 'one [a].ts'), 'uncommitted\n');
  });
  afterAll(async () => { if (repo) await fs.rm(repo, { recursive: true, force: true }); });

  it('pages local history and safe changes without checking out or touching dirty files', async () => {
    const state = () => [git('worktree', 'list', '--porcelain'), git('status', '--porcelain'), git('diff')];
    const before = state();
    const previous = git('rev-parse', 'HEAD^');
    const log = await read('log', { limit: 1 });
    expect(log.items).toEqual([expect.objectContaining({ sha: commit, subject: 'second' })]);
    expect(log.nextOffset).toBe(1);
    expect((await read('log', { offset: log.nextOffset })).items[0]).toMatchObject({ sha: previous, subject: 'snapshot' });
    const changes = await read('show', { sha: previous });
    expect(changes.items.map((item: { path: string }) => item.path)).toEqual(['binary', 'src/one [a].ts', 'src/test.ts', 'wide']);
    expect(JSON.stringify(changes)).not.toMatch(/restricted|\.env/);
    expect((await read('show', {})).items).toEqual([{ path: 'src/test.ts', status: 'M' }]);
    expect((await read('branches', { sha: previous })).items).toContainEqual({ branch: 'previous' });
    expect((await read('branches', {})).items).not.toContainEqual({ branch: 'previous' });
    expect(state()).toEqual(before);
  });

  it('limits history to exact ancestor commits and keeps file reads pinned', async () => {
    const previous = git('rev-parse', 'HEAD^');
    for (const operation of ['snapshot_log', 'snapshot_show', 'snapshot_branches']) {
      for (const sha of [commit, 'HEAD', previous.slice(0, 8), previous + '^', [previous], git('rev-parse', 'HEAD^{tree}')]) {
        await expect(readProjectSnapshot(repo, previous, operation, { sha })).rejects.toThrow();
      }
      await expect(readProjectSnapshot(repo, previous, operation, { args: '--all' })).rejects.toThrow();
    }
    await expect(read('read', { path: 'src/test.ts', sha: previous })).rejects.toThrow();
  });

  it('lists changed files at a shallow clone boundary commit', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-snapshot-shallow-'));
    const source = path.join(base, 'source');
    const shallow = path.join(base, 'shallow');
    try {
      const g = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
      await fs.mkdir(source);
      g(source, 'init', '-q');
      g(source, 'config', 'user.name', 'Test');
      g(source, 'config', 'user.email', 'test@example.invalid');
      g(source, 'config', 'commit.gpgsign', 'false');
      await fs.writeFile(path.join(source, 'a.txt'), 'one\n');
      g(source, 'add', '.');
      g(source, 'commit', '-qm', 'first');
      await fs.writeFile(path.join(source, 'a.txt'), 'two\n');
      await fs.writeFile(path.join(source, 'b.txt'), 'new\n');
      g(source, 'add', '.');
      g(source, 'commit', '-qm', 'second');
      execFileSync('git', ['clone', '-q', '--depth=1', pathToFileURL(source).href, shallow], { encoding: 'utf8' });
      const head = g(shallow, 'rev-parse', 'HEAD');
      expect(g(shallow, 'rev-parse', '--is-shallow-repository')).toBe('true');
      expect(JSON.parse(await readProjectSnapshot(shallow, head, 'snapshot_show', {})).items)
        .toEqual([{ path: 'a.txt', status: 'A' }, { path: 'b.txt', status: 'A' }]);
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it('lists only readable entries and reads committed lines with a literal path', async () => {
    const root = await read('list', {});
    expect(root.items.map((entry: { path: string }) => entry.path)).toEqual(['binary', 'src', 'wide']);
    const page = await read('list', { path: 'src', limit: 1 });
    expect(page.items).toEqual([{ kind: 'file', path: 'src/one [a].ts' }]);
    expect(page.nextOffset).toBe(1);
    const file = await read('read', { path: page.items[0].path, offset: 1, limit: 1 });
    expect(file.items).toEqual([{ path: page.items[0].path, line: 2, text: 'needle.* match' }]);
    expect(file.nextOffset).toBe(2);
    expect(await fs.readFile(path.join(repo, 'src', 'one [a].ts'), 'utf8')).toBe('uncommitted\n');
  });

  it('searches literal text with line numbers and omits restricted hits before paging', async () => {
    const hits = await read('search', { query: 'needle.*' });
    expect(hits.items).toEqual([
      { path: 'src/one [a].ts', line: 2, text: 'needle.* match' },
      { path: 'src/one [a].ts', line: 3, text: 'needle.* end' },
    ]);
    const last = await read('search', { query: 'needle.*', path: 'src/one [a].ts', offset: 1 });
    expect(last.items).toEqual([hits.items[1]]);
    expect((await read('search', { query: '-not-a-switch' })).items).toEqual([]);
  });

  it('caps responses and keeps the matched text visible in long lines', async () => {
    const result = await read('search', { query: 'word' });
    expect(result.items[0].text).toContain('word');
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(24 * 1024);
    expect(result.nextOffset).toBeGreaterThan(0);
    expect(result.nextOffset).toBeLessThan(100);
  });

  it('reads full lines beyond 1024 characters and paginates oversized lines without truncation', async () => {
    const wideFirst = await read('read', { path: 'wide', offset: 0, limit: 1 });
    expect(wideFirst.items).toEqual([{ path: 'wide', line: 1, text: 'x'.repeat(4000) + 'word' }]);
    const isolated = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-snapshot-long-line-'));
    try {
      const g = (...args: string[]) => execFileSync('git', ['-C', isolated, ...args], { encoding: 'utf8' }).trim();
      g('init', '-q');
      g('config', 'user.name', 'Test');
      g('config', 'user.email', 'test@example.invalid');
      g('config', 'commit.gpgsign', 'false');
      const sourceLine = 'A'.repeat(12_270) + '\u{1F600}'.repeat(20) + 'B'.repeat(18_000) + '\u7ED3\u675F';
      await fs.writeFile(path.join(isolated, 'bundle.min.js'), sourceLine);
      g('add', 'bundle.min.js');
      g('commit', '-qm', 'long line');
      const rev = g('rev-parse', 'HEAD');
      const chunks: Array<{ path: string; line: number; part?: number; text: string }> = [];
      let offset: number | null = 0;
      while (offset !== null) {
        const page = JSON.parse(await readProjectSnapshot(isolated, rev, 'snapshot_read', { path: 'bundle.min.js', offset }));
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(24 * 1024);
        expect(page.items.length).toBeGreaterThan(0);
        chunks.push(...page.items);
        offset = page.nextOffset;
      }
      expect(chunks.length).toBeGreaterThan(2);
      expect(chunks.every((item, idx) => item.line === 1 && item.part === idx + 1)).toBe(true);
      expect(chunks.map((item) => item.text).join('')).toBe(sourceLine);
    } finally {
      await fs.rm(isolated, { recursive: true, force: true });
    }
  });

  it('rejects revision expressions, non-text blobs, links and unsafe paths before disclosing any content', async () => {
    for (const target of ['HEAD', commit + '^', git('rev-parse', 'HEAD^{tree}')]) {
      await expect(readProjectSnapshot(repo, target, 'snapshot_list', {})).rejects.toThrow();
    }
    for (const target of ['.env', 'src/.env.local', 'src/../.env', '.Git/config', '/external', 'C:\\file', 'binary', 'linked']) {
      await expect(read('read', { path: target })).rejects.toThrow();
    }
    await expect(read('search', { query: 'a\nb' })).rejects.toThrow();
    await expect(read('search', { query: 'needle', path: '.env' })).rejects.toThrow();
    await expect(read('list', { path: '', ref: 'HEAD' })).rejects.toThrow();
    await expect(read('list', { offset: -1 })).rejects.toThrow();
  });

  it.each([
    ['.cargo', '', 'credentials.toml'],
    ['.config', 'gh', 'hosts.yml'],
  ])('filters repository credentials inside a %s snapshot', async (projectSubdir, directory, name) => {
    const folder = path.join(repo, projectSubdir, directory);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, name), 'fixture-match');
    await fs.writeFile(path.join(repo, projectSubdir, 'safe.txt'), 'fixture-match');
    const sibling = path.posix.join('src', 'sibling-' + projectSubdir.slice(1) + '.txt');
    await fs.writeFile(path.join(repo, sibling), 'fixture-match');
    git('add', '-f', projectSubdir, sibling);
    git('commit', '-qm', 'synthetic subproject');
    const revision = git('rev-parse', 'HEAD');
    const snapshot = async (operation: string, args: Record<string, unknown>) => JSON.parse(
      await readProjectSnapshot(repo, revision, operation, args, { projectSubdir, sourceBranch: 'fixture' }));
    const safe = 'safe.txt';
    expect.soft((await snapshot('snapshot_list', {})).items).toEqual([{ path: safe, kind: 'file' }]);
    if (directory) await expect(snapshot('snapshot_list', { path: directory })).rejects.toThrow();
    expect.soft((await snapshot('snapshot_search', { query: 'fixture-match' })).items).toEqual([
      { path: safe, line: 1, text: 'fixture-match' },
    ]);
    expect.soft((await snapshot('snapshot_show', {})).items).toEqual([{ path: safe, status: 'A' }]);
    await expect(snapshot('snapshot_read', { path: path.posix.join(directory, name) })).rejects.toThrow();
  });
});
