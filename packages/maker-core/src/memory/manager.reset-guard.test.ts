import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import DatabaseCtor from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Logger } from '../interfaces/logger.js';
import { MakerMemoryManager } from './manager.js';
import { memoryScopeDirName, USER_MEMORY_SCOPE_KEY } from './storage.js';

const logger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => logger,
};
const PROJECTS = ['alpha', 'beta'].map((name) => path.resolve(path.sep, 'repo', name));
const record = (type: 'user' | 'project', name: string) => ({
  type, name, title: `title-${name}`, description: `about ${name}`, body: `body of ${name}`,
});

describe('MakerMemoryManager.resetAll · writer revocation between directory removals', () => {
  let root: string;
  let manager: MakerMemoryManager;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'memory-reset-guard-'));
    manager = new MakerMemoryManager({
      basePath: root, sqliteFactory: (file) => new DatabaseCtor(file), agents: {}, logger, initialEnabled: true,
    });
    await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).write(record('user', 'tone'));
    for (const project of PROJECTS) await (await manager.getStore(project)).write(record('project', 'arch'));
  });
  afterEach(async () => {
    manager.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const projectDirs = () => PROJECTS.map((project) => path.join(root, 'maker-memory', memoryScopeDirName(project)));

  it('stops before the next directory once the writer is revoked and reports the partial reset as a failure', async () => {
    const revoked = Object.assign(new Error('writer revoked'), { code: 'PRECONDITION_FAILED' });
    const seen: boolean[] = [];
    let checks = 0;
    const assertWritable = () => {
      checks += 1;
      seen.push(existsSync(path.join(root, 'user-memory')));
      if (checks > 1) throw revoked;
    };

    await expect(manager.resetAll(assertWritable)).rejects.toBe(revoked);
    expect(checks).toBe(2);
    expect(seen).toEqual([true, false]);
    expect(existsSync(path.join(root, 'user-memory'))).toBe(false);
    expect(projectDirs().map(existsSync)).toEqual([true, true]);
    expect((await readdir(path.join(root, 'maker-memory'))).sort()).toEqual(PROJECTS.map(memoryScopeDirName).sort());
  });

  it('checks the writer before every removal and still removes everything while it stays valid', async () => {
    let checks = 0;
    expect(await manager.resetAll(() => { checks += 1; })).toEqual({ removedCount: 3 });
    expect(checks).toBe(3);
    expect([path.join(root, 'user-memory'), ...projectDirs()].map(existsSync)).toEqual([false, false, false]);
  });

  it('a writer revoked before the first removal leaves every directory in place', async () => {
    const revoked = new Error('held');
    await expect(manager.resetAll(() => { throw revoked; })).rejects.toBe(revoked);
    expect([path.join(root, 'user-memory'), ...projectDirs()].map(existsSync)).toEqual([true, true, true]);
  });
});
