import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { walkFiles } from '../sources/common';

vi.mock('../../localDb/betterSqliteFactory.js', () => ({
  createBetterSqliteDatabase: () => { throw new Error('This test only needs file metadata'); },
}));

describe('session import walkFiles', () => {
  it('bounds metadata concurrency without changing depth-first order, filtering or missing-file handling', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-import-walk-'));
    const nested = path.join(root, 'm-nested');
    const hidden = path.join(root, 'skip-here');
    const stat = fs.stat.bind(fs);
    try {
      await Promise.all([fs.mkdir(nested), fs.mkdir(hidden)]);
      await Promise.all(Array.from({ length: 12 }, (_, i) => fs.writeFile(
        path.join(root, i < 6 ? 'a-' + i + '.jsonl' : 'z-' + i + '.jsonl'), 'row ' + i,
      )));
      await Promise.all([
        fs.writeFile(path.join(nested, 'nested.jsonl'), 'nested'),
        fs.writeFile(path.join(hidden, 'hidden.jsonl'), 'hidden'),
        fs.writeFile(path.join(root, 'nonmatch.txt'), 'excluded'),
        fs.writeFile(path.join(root, 'vanishing.jsonl'), 'simulate disappearance'),
      ]);
      const expected = (await fs.readdir(root, { withFileTypes: true })).flatMap((entry) => {
        if (entry.name === 'm-nested') return [path.join(nested, 'nested.jsonl')];
        if (entry.isFile() && entry.name.endsWith('.jsonl') && entry.name !== 'vanishing.jsonl')
          return [path.join(root, entry.name)];
        return [];
      });
      let current = 0;
      let peak = 0;
      const spy = vi.spyOn(fs, 'stat').mockImplementation(async (...args) => {
        current += 1;
        peak = Math.max(peak, current);
        try {
          if (args[0] === path.join(root, 'vanishing.jsonl')) {
            throw Object.assign(new Error('file disappeared'), { code: 'ENOENT' });
          }
          return await stat(...args);
        } finally {
          current -= 1;
        }
      });
      try {
        const actual = await walkFiles(root, (name) => name.endsWith('.jsonl'), {
          skipDir: (name) => name === 'skip-here',
        });
        expect(actual.map((file) => file.file)).toEqual(expected);
        expect(actual.every((file) => Number.isFinite(file.mtimeMs) && file.size > 0)).toBe(true);
        expect(peak).toBeGreaterThan(1);
        expect(peak).toBeLessThanOrEqual(4);
        expect(spy.mock.calls.map(([file]) => file)).not.toContain(path.join(hidden, 'hidden.jsonl'));
      } finally {
        spy.mockRestore();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps maxDepth exact, ignores symlinks and returns no rows for a missing root', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-import-walk-depth-'));
    try {
      await fs.mkdir(path.join(root, 'one', 'two'), { recursive: true });
      const top = path.join(root, 'top.jsonl');
      const child = path.join(root, 'one', 'child.jsonl');
      const grandchild = path.join(root, 'one', 'two', 'grandchild.jsonl');
      await Promise.all([top, child, grandchild].map((file) => fs.writeFile(file, 'fixture')));
      if (process.platform !== 'win32') {
        await fs.symlink(top, path.join(root, 'linked-file.jsonl'));
        await fs.symlink(path.join(root, 'one'), path.join(root, 'linked-directory'));
      }
      const paths = async (maxDepth: number) =>
        (await walkFiles(root, (name) => name.endsWith('.jsonl'), { maxDepth })).map((row) => row.file).sort();
      expect(await paths(0)).toEqual([top]);
      expect(await paths(1)).toEqual([child, top].sort());
      expect(await paths(2)).toEqual([grandchild, child, top].sort());
      expect(await walkFiles(path.join(root, 'missing'), () => true)).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
