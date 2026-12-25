import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listAllFiles, listAllFilesWalk } from '../listAllFiles.js';
import { RipgrepSearcher } from '../search/RipgrepSearcher.js';
import type { SearchEvent } from '../search/types.js';

const canRun = process.platform !== 'win32' && process.getuid?.() !== 0
  && spawnSync('rg', ['--version'], { stdio: 'ignore' }).status === 0;

let workdir: string;

beforeEach(async () => {
  workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'rg-unreadable-'));
  await fs.mkdir(path.join(workdir, 'src'));
  await fs.mkdir(path.join(workdir, 'locked'));
  await fs.writeFile(path.join(workdir, 'src', 'a.txt'), 'needle\n');
  await fs.writeFile(path.join(workdir, 'src', '.ignore'), '{broken\n');
  await fs.writeFile(path.join(workdir, 'locked', 'b.txt'), 'needle\n');
  await fs.chmod(path.join(workdir, 'locked'), 0o000);
});

afterEach(async () => {
  await fs.chmod(workdir, 0o755);
  await fs.chmod(path.join(workdir, 'locked'), 0o755);
  await fs.rm(workdir, { recursive: true, force: true });
});

function search(query: string): Promise<SearchEvent[]> {
  const searcher = new RipgrepSearcher({
    rgPath: 'rg',
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  const events: SearchEvent[] = [];
  return new Promise((resolve) => {
    searcher.on('event', (event: SearchEvent) => {
      events.push(event);
      if (event.type !== 'match') resolve(events);
    });
    searcher.start({ query, workdir, caseSensitive: false, maxMatches: 100 });
  });
}

describe.skipIf(!canRun)('ripgrep with an unreadable folder', () => {
  it('lists the readable files and fails only when nothing could be listed', async () => {
    const listed = await listAllFiles({ rgPath: 'rg', workdir });
    expect(listed.files.sort()).toEqual(['src/.ignore', 'src/a.txt']);
    expect(listed.truncated).toBe(false);
    expect(listed.skippedPaths).toBe(true);
    expect((await listAllFilesWalk({ workdir })).skippedPaths).toBe(true);

    await fs.chmod(workdir, 0o311);
    await expect(listAllFiles({ rgPath: 'rg', workdir })).rejects.toThrow(/ripgrep exited with code 2/);
  });

  it('finishes a search with or without matches and fails only when the project itself is unreadable', async () => {
    const found = await search('needle');
    expect(found).toMatchObject([
      { type: 'match', relPath: 'src/a.txt' },
      { type: 'end', truncated: false, totalMatches: 1, skippedPaths: true },
    ]);

    expect(await search('absent')).toMatchObject([{ type: 'end', truncated: false, totalMatches: 0, skippedPaths: true }]);
    await fs.chmod(path.join(workdir, 'locked'), 0o755);
    expect((await listAllFiles({ rgPath: 'rg', workdir })).skippedPaths).toBeUndefined();
    expect((await listAllFilesWalk({ workdir })).skippedPaths).toBeUndefined();
    expect(await search('absent')).toMatchObject([{ type: 'end', truncated: false, totalMatches: 0 }]);
    expect((await search('absent')).at(-1)).not.toHaveProperty('skippedPaths');
    await fs.chmod(workdir, 0o311);
    expect(await search('needle')).toMatchObject([{ type: 'error' }]);
  });
});
