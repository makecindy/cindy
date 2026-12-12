import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
    commit = git('rev-parse', 'HEAD');
    await fs.writeFile(path.join(repo, 'src', 'one [a].ts'), 'uncommitted\n');
  });
  afterAll(async () => { if (repo) await fs.rm(repo, { recursive: true, force: true }); });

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
});
