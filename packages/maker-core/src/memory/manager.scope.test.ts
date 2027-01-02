import { existsSync, linkSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import DatabaseCtor from 'better-sqlite3';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MakerMemoryManager } from './manager.js';
import { resolveMemoryScopeKey } from './scope-resolver.js';
import { loadMemoryContext } from './context.js';
import { buildBotMemoryScopeKey, MemoryStorage, memoryScopeDirName, sanitizeWorkdir, USER_MEMORY_SCOPE_KEY } from './storage.js';
import type { Logger } from '../interfaces/logger.js';

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, linkSync: vi.fn(fs.linkSync) };
});

const noopLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => noopLogger,
};

const WORKDIR = path.resolve(path.sep, 'repo', 'workdir');
const SCOPE_DIR = memoryScopeDirName(WORKDIR);
const memoryDirFor = (root: string) => path.join(root, 'maker-memory', SCOPE_DIR);

vi.setConfig({ testTimeout: process.platform === 'win32' ? 30_000 : 5_000 });

let rootA: string;
let rootB: string;

beforeEach(async () => {
  rootA = await mkdtemp(path.join(tmpdir(), 'memory-scope-a-'));
  rootB = await mkdtemp(path.join(tmpdir(), 'memory-scope-b-'));
});
afterEach(async () => {
  await rm(rootA, { recursive: true, force: true });
  await rm(rootB, { recursive: true, force: true });
});

function trackingSqlite() {
  const closes: number[] = [];
  return {
    closes,
    factory: (filePath: string): Database.Database => {
      const db = new DatabaseCtor(filePath);
      const originalClose = db.close.bind(db);
      db.close = () => {
        closes.push(closes.length + 1);
        originalClose();
        return db;
      };
      return db;
    },
  };
}

it('closes only the stores inside a folder that is about to be removed', async () => {
  const opened: Database.Database[] = [];
  let whileOpening = () => {};
  const manager = new MakerMemoryManager({
    basePath: rootA, agents: {}, logger: noopLogger, initialEnabled: true,
    sqliteFactory: file => { const db = new DatabaseCtor(file); opened.push(db); whileOpening(); return db; },
    resolveStorageDir: scope => path.join(scope, '.cindy', 'memory'),
  });
  const [removed, sibling] = ['companion', 'companion-2'].map(name => path.join(rootB, name, 'workspace'));
  await manager.getStore(removed!);
  await manager.getStore(sibling!);
  manager.closeStoresUnder(path.join(rootB, 'companion'));
  expect(opened.map(db => db.open)).toEqual([false, true]);
  expect([manager.hasStore(removed!), manager.hasStore(sibling!)]).toEqual([false, true]);

  whileOpening = () => queueMicrotask(() => manager.closeStoresUnder(path.join(rootB, 'companion')));
  await expect(manager.getStore(removed!)).rejects.toThrow();
  expect(opened.map(db => db.open)).toEqual([false, true, false]);
  whileOpening = () => {};
  await (await manager.getStore(removed!)).write({ type: 'user', name: 'kept', title: 'Kept', description: 'Kept', body: 'Kept' });
  manager.dispose();
});

it('defers closing an evicted store sqlite handle until in-flight operations finish and prefers idle victims', async () => {
  const openedByDir = new Map<string, Database.Database>();
  let onOwnerCheck: (() => void) | null = null;
  const manager = new MakerMemoryManager({
    basePath: rootA,
    agents: {},
    logger: noopLogger,
    initialEnabled: true,
    maxOpenStores: 1,
    ownerScopeKey: () => {
      onOwnerCheck?.();
      return 'owner-a';
    },
    sqliteFactory: (file) => {
      const db = new DatabaseCtor(file);
      openedByDir.set(path.dirname(file), db);
      return db;
    },
    resolveStorageDir: (scope) => path.join(scope, '.cindy', 'memory'),
  });
  let inFlightOps: Array<Promise<unknown[]>> = [];
  try {
    const dirA = path.join(rootB, 'proj-a');
    const dirB = path.join(rootB, 'proj-b');
    const storeA = await manager.getStore(dirA);
    await storeA.write({ type: 'project', name: 'note', title: 'Note', description: 'Desc', body: 'oolong tea' });
    const dbA = openedByDir.get(path.join(dirA, '.cindy', 'memory'))!;
    expect(dbA.open).toBe(true);

    let spawning = false;
    onOwnerCheck = () => {
      if (spawning || !openedByDir.has(path.join(dirB, '.cindy', 'memory'))) return;
      spawning = true;
      try {
        inFlightOps.push(storeA.search('oolong'));
      } finally {
        spawning = false;
      }
    };
    await manager.getStore(dirB);
    onOwnerCheck = null;
    expect(inFlightOps.length).toBeGreaterThan(0);
    expect(manager.hasStore(dirA)).toBe(true);
    expect(dbA.open).toBe(true);
    const results = await Promise.all(inFlightOps);
    expect(results.every((hits) => hits.length === 1)).toBe(true);
    expect(manager.hasStore(dirA)).toBe(false);
    expect(dbA.open).toBe(false);
  } finally {
    await Promise.allSettled(inFlightOps);
    manager.dispose();
  }
});

it('prefers evicting an idle store over a busy store when exceeding maxOpenStores', async () => {
  const openedByDir = new Map<string, Database.Database>();
  let onOwnerCheck: (() => void) | null = null;
  const manager = new MakerMemoryManager({
    basePath: rootA,
    agents: {},
    logger: noopLogger,
    initialEnabled: true,
    maxOpenStores: 2,
    ownerScopeKey: () => {
      onOwnerCheck?.();
      return 'owner-a';
    },
    sqliteFactory: (file) => {
      const db = new DatabaseCtor(file);
      openedByDir.set(path.dirname(file), db);
      return db;
    },
    resolveStorageDir: (scope) => path.join(scope, '.cindy', 'memory'),
  });
  const inFlightOps: Array<Promise<unknown[]>> = [];
  try {
    const dirA = path.join(rootB, 'busy-a');
    const dirB = path.join(rootB, 'idle-b');
    const dirC = path.join(rootB, 'new-c');
    const storeA = await manager.getStore(dirA);
    await storeA.write({ type: 'project', name: 'note', title: 'Note', description: 'Desc', body: 'oolong tea' });
    await manager.getStore(dirB);
    const dbA = openedByDir.get(path.join(dirA, '.cindy', 'memory'))!;
    const dbB = openedByDir.get(path.join(dirB, '.cindy', 'memory'))!;

    let spawning = false;
    onOwnerCheck = () => {
      if (spawning || !openedByDir.has(path.join(dirC, '.cindy', 'memory'))) return;
      spawning = true;
      try {
        inFlightOps.push(storeA.search('oolong'));
      } finally {
        spawning = false;
      }
    };
    await manager.getStore(dirC);
    onOwnerCheck = null;
    expect(dbB.open).toBe(false);
    expect(manager.hasStore(dirB)).toBe(false);
    expect(manager.hasStore(dirA)).toBe(true);
    expect(dbA.open).toBe(true);
    const results = await Promise.all(inFlightOps);
    expect(results.every((hits) => hits.length === 1)).toBe(true);
    expect(dbA.open).toBe(true);
  } finally {
    await Promise.allSettled(inFlightOps);
    manager.dispose();
  }
});

it('does not close a cache-hit busy store even if another eviction pass runs before the op finishes', async () => {
  const openedByDir = new Map<string, Database.Database>();
  const manager = new MakerMemoryManager({
    basePath: rootA,
    agents: {},
    logger: noopLogger,
    initialEnabled: true,
    maxOpenStores: 1,
    ownerScopeKey: () => 'owner-a',
    sqliteFactory: (file) => {
      const db = new DatabaseCtor(file);
      openedByDir.set(path.dirname(file), db);
      return db;
    },
    resolveStorageDir: (scope) => path.join(scope, '.cindy', 'memory'),
  });
  const inFlightWrites: Array<Promise<unknown>> = [];
  try {
    const dirA = path.join(rootB, 'rehit-a');
    const dirB = path.join(rootB, 'rehit-b');
    const dirC = path.join(rootB, 'rehit-c');
    const storeA = await manager.getStore(dirA);
    await storeA.write({ type: 'project', name: 'note', title: 'Note', description: 'Desc', body: 'oolong tea' });

    for (let i = 0; i < 6; i += 1) {
      inFlightWrites.push(
        storeA.write({
          type: 'project',
          name: `busy-${i}`,
          title: `Busy ${i}`,
          description: 'Desc',
          body: `oolong ${i}`,
        }),
      );
    }
    expect(storeA.isBusy()).toBe(true);
    const storeB = await manager.getStore(dirB);
    expect(storeA.isBusy()).toBe(true);
    const reacquiredA = await manager.getStore(dirA);
    expect(storeA.isBusy()).toBe(true);
    await manager.getStore(dirC);
    const dbA = openedByDir.get(path.join(dirA, '.cindy', 'memory'))!;
    await Promise.all(inFlightWrites);

    expect(dbA.open).toBe(true);
    expect(reacquiredA).toBe(storeA);
    await expect(reacquiredA.search('oolong')).resolves.toHaveLength(7);
    expect(storeB).toBeDefined();
  } finally {
    await Promise.allSettled(inFlightWrites);
    manager.dispose();
  }
});

describe('MakerMemoryManager · owner scope guard (#2341)', () => {
  it.each(['write', 'update', 'delete', 'consolidate', 'resetAll'] as const)(
    'finds an unchanged file restored after %s without reopening the store', async (operation) => {
      const workdir = path.join(rootA, 'project');
      const directory = path.join(workdir, '.cindy', 'memory');
      const manager = new MakerMemoryManager({
        basePath: rootA, sqliteFactory: trackingSqlite().factory, agents: {}, logger: noopLogger,
        initialEnabled: true, resolveStorageDir: () => directory,
      });
      try {
        const store = await manager.getStore(workdir);
        const original = { type: 'user' as const, name: 'drink', title: 'Drink', description: 'Preferred drink', body: 'oolong' };
        const { filename } = await store.write(original);
        const file = path.join(directory, filename);
        const bytes = await readFile(file);
        expect(await store.search('oolong')).toHaveLength(1);
        if (operation === 'write') await store.write({ ...original, body: 'sencha', mode: 'update' });
        if (operation === 'update') {
          const record = await store.read(filename);
          await store.update(filename, record.frontmatter.updatedAt, { ...original, body: 'sencha' });
        }
        if (operation === 'delete') await store.delete(filename);
        if (operation === 'consolidate') await store.consolidate({ sources: [filename], target: { ...original, body: 'sencha' } });
        if (operation === 'resetAll') await store.resetAll();
        await writeFile(file, bytes);
        expect(await store.search('oolong')).toHaveLength(1);
        expect(await store.search('sencha')).toHaveLength(0);
      } finally { manager.dispose(); }
    },
  );
  it('loads project memory on demand and refreshes native edits without a service restart', async () => {
    const workdir = path.join(rootA, 'project');
    const directory = path.join(workdir, '.cindy', 'memory');
    const factory = vi.fn(trackingSqlite().factory);
    const manager = new MakerMemoryManager({
      basePath: rootA, sqliteFactory: factory, agents: {}, logger: noopLogger, initialEnabled: true,
      resolveStorageDir: (scope) => scope === workdir ? directory : null,
    });
    try {
      const context = await loadMemoryContext({ manager, scopeKey: workdir, snapshot: 'PRIVATE_INDEX_CANARY' });
      expect(context.index).toBe('');
      expect(context.rules).toContain(JSON.stringify(directory));
      expect(context.rules).not.toContain('cindy_memory');
      expect(factory).not.toHaveBeenCalled();
      expect(existsSync(workdir)).toBe(false);
      const store = await manager.getStore(workdir);
      await store.write({ type: 'user', name: 'drink', title: 'Drink', description: 'Preferred drink', body: 'oolong' });
      expect(await store.search('oolong')).toHaveLength(1);
      const file = path.join(directory, 'user_drink.md');
      await writeFile(file, (await readFile(file, 'utf8')).replace('oolong', 'sencha'));
      expect(await store.search('oolong')).toHaveLength(0);
      expect(await store.search('sencha')).toHaveLength(1);
      await rm(file);
      expect(await store.search('sencha')).toHaveLength(0);
      const hosted = await loadMemoryContext({ manager, scopeKey: '/remote', hosted: true, projectDirectory: directory, snapshot: '# Core\n- Conclusions first' });
      expect(hosted.index).toBe('# Core\n- Conclusions first');
      expect(hosted.rules).toBe(context.rules);
      expect(hosted.projectDirectory).toBe(directory);
      const ordinary = await loadMemoryContext({ manager, scopeKey: path.join(rootB, 'ordinary'), snapshot: 'ordinary index' });
      expect(ordinary.index).toBe('ordinary index');
      expect(ordinary.rules).toContain('cindy_memory');
      expect(ordinary.rules).not.toContain('consult project notes');
    } finally { manager.dispose(); }
  });
  it('guides on-demand recall from a path-only project index without inlining the notes', async () => {
    const projectDirectory = path.join(rootA, '.cindy', 'memory');
    const input = { scopeKey: rootA, projectDirectory, snapshot: '' };
    const empty = await loadMemoryContext(input);
    await mkdir(path.join(projectDirectory, 'history'), { recursive: true });
    const index = '- history/session-01.md';
    await writeFile(path.join(projectDirectory, 'MEMORY.md'), index);
    await writeFile(path.join(projectDirectory, 'history', 'session-01.md'), 'I prefer a quiet room.');

    const local = await loadMemoryContext(input);
    expect(local.index).toBe(index);
    expect(local.rules).toContain('personalized advice');
    expect(local.rules).toContain('search by topic only within this folder');
    expect(local.rules).toContain('at most two relevant notes');
    expect(local.rules).toContain("current speaker's own preferences");
    expect(local.rules).toBe(empty.rules);
    expect(local.rules).not.toContain('cindy_memory');
    const hosted = await loadMemoryContext({ ...input, hosted: true, snapshot: '- Prefers short answers' });
    expect(hosted.index).toBe('- Prefers short answers');
    expect(hosted.rules).toBe(local.rules);
  });
  it('preserves authored MEMORY.md, injects bounded core index, and indexes freeform project markdown', async () => {
    const workdir = path.join(rootA, 'project-freeform');
    const directory = path.join(workdir, '.cindy', 'memory');
    await mkdir(directory, { recursive: true });
    const coreText = '# Core Memory\n- Always lead with conclusions.\n- See `notes.md` for release rules.';
    await writeFile(path.join(directory, 'MEMORY.md'), coreText);
    const largeBody = `# Release Notes\n\nDeploy window is Tuesday 10:00.\n${'detail '.repeat(1400)}`;
    await writeFile(path.join(directory, 'notes.md'), largeBody);

    const factory = vi.fn(trackingSqlite().factory);
    const manager = new MakerMemoryManager({
      basePath: rootA, sqliteFactory: factory, agents: {}, logger: noopLogger, initialEnabled: true,
      resolveStorageDir: (scope) => scope === workdir ? directory : null,
    });
    try {
      const userStore = await manager.getStore(USER_MEMORY_SCOPE_KEY);
      await userStore.write({ type: 'user', name: 'preferences', title: 'About you', description: 'Prefer examples', body: 'Short examples.' });
      const account = await manager.getPromptIndex(workdir);
      expect(account).toContain('Prefer examples');
      factory.mockClear();
      const ctx = await loadMemoryContext({ manager, scopeKey: workdir });
      expect(ctx.index).toBe(account.trimEnd() + '\n\n' + coreText);
      expect(factory).not.toHaveBeenCalled();
      const shared = await loadMemoryContext({ manager, scopeKey: workdir, snapshot: '' });
      expect(shared.index).toBe(coreText);

      const store = await manager.getStore(workdir);
      expect(await readFile(path.join(directory, 'MEMORY.md'), 'utf8')).toBe(coreText);
      const list = await store.list();
      expect(list.map((r) => r.filename)).toEqual(['notes.md']);
      expect(list[0].frontmatter.title).toBe('Release Notes');
      expect(list[0].freeform).toBe(true);
      expect(await store.search('Tuesday')).toHaveLength(1);

      const updated = await store.update('notes.md', list[0].frontmatter.updatedAt, {
        title: 'Release Notes',
        description: 'Deploy window',
        body: largeBody.replace('Tuesday', 'Thursday'),
      });
      expect(updated.body).toContain('Thursday');
      expect(await readFile(path.join(directory, 'MEMORY.md'), 'utf8')).toBe(coreText);
      expect(await store.search('Thursday')).toHaveLength(1);
      expect(await store.search('Tuesday')).toHaveLength(0);
    } finally { manager.dispose(); }
  });
  it.each(['resetAll', 'resetDigests'] as const)(
    '%s preserves unopened legacy Bot memory until lazy Home migration',
    async (resetMethod) => {
      const botScope = buildBotMemoryScopeKey('bot-not-opened');
      const projectScope = path.resolve(path.sep, 'bot', 'proj', '0123456789abcdef');
      const deps = {
        basePath: rootA,
        resolveBasePath: () => rootA,
        ownerScopeKey: () => 'cloud:abc:1',
        sqliteFactory: trackingSqlite().factory,
        agents: {},
        logger: noopLogger,
        initialEnabled: true,
      };
      const legacyManager = new MakerMemoryManager(deps);
      try {
        for (const scope of [botScope, projectScope]) {
          await legacyManager.write(scope, {
            type: 'user', name: 'keep', title: 'Preference',
            description: 'Durable preference', body: 'Keep this preference.',
          });
          await legacyManager.write(scope, {
            type: 'digest', name: 'summary', title: 'Summary',
            description: 'Compaction summary', body: 'Keep this Bot summary.',
          });
        }
      } finally {
        legacyManager.dispose();
      }
      const legacyDir = path.join(rootA, 'maker-memory', memoryScopeDirName(botScope));
      const homeMemory = path.join(rootA, 'bots', 'bot-not-opened', 'memories');
      const manager = new MakerMemoryManager({
        ...deps,
        isIndependentScope: (scope) => scope === botScope,
        resolveStorageDir: (scope) => scope === botScope ? homeMemory : null,
      });
      try {
        expect(existsSync(homeMemory)).toBe(false);
        expect(await manager[resetMethod]()).toEqual({ removedCount: 1 });
        expect(existsSync(path.join(legacyDir, 'user_keep.md'))).toBe(true);
        expect(existsSync(path.join(legacyDir, 'digest_summary.md'))).toBe(true);
        const projectDir = path.join(rootA, 'maker-memory', memoryScopeDirName(projectScope));
        expect(existsSync(path.join(projectDir, 'digest_summary.md'))).toBe(false);
        expect(existsSync(path.join(projectDir, 'user_keep.md'))).toBe(resetMethod === 'resetDigests');

        const migrated = await manager.getStore(botScope);
        expect((await migrated.list()).map((record) => record.filename)).toEqual([
          'digest_summary.md', 'user_keep.md',
        ]);
        expect((await migrated.read('user_keep.md')).body.trim()).toBe('Keep this preference.');
        expect(await migrated.getIndex()).toContain('user_keep.md');
        expect(existsSync(path.join(homeMemory, 'user_keep.md'))).toBe(true);
      } finally {
        manager.dispose();
      }
    },
  );

  it.each(['resetAll', 'resetDigests'] as const)(
    '%s refuses ambiguous directory ownership without reporting a successful clear',
    async (resetMethod) => {
      const scope = path.join(path.sep, 'bot-project-0123456789abcdef');
      const dir = path.join(rootA, 'maker-memory', sanitizeWorkdir(scope));
      const deps = {
        basePath: rootA, sqliteFactory: trackingSqlite().factory,
        ownerScopeKey: () => 'cloud:abc:1',
        agents: {}, logger: noopLogger, initialEnabled: true, resolveStorageDir: () => dir,
      };
      const writer = new MakerMemoryManager(deps);
      try {
        await writer.write(scope, {
          type: 'digest', name: 'summary', title: 'Summary',
          description: 'Project summary', body: 'Project data.',
        });
      } finally {
        writer.dispose();
      }
      const metaPath = path.join(dir, 'meta.json');
      const originalMeta = JSON.stringify({ absPath: scope });
      const manager = new MakerMemoryManager(deps);
      try {
        const previouslyOpen = resetMethod === 'resetAll' ? await manager.getStore(scope) : null;
        for (const metadata of [null, '{broken', JSON.stringify({ absPath: buildBotMemoryScopeKey('wrong-bot') })]) {
          if (metadata === null) await rm(metaPath);
          else await writeFile(metaPath, metadata, 'utf8');
          await expect(manager[resetMethod]()).rejects.toThrow(/cannot determine memory scope/);
          expect(existsSync(path.join(dir, 'digest_summary.md'))).toBe(true);
          if (previouslyOpen) await expect(previouslyOpen.list()).rejects.toThrow(/memory was reset/);
        }
        await writeFile(metaPath, originalMeta, 'utf8');
        expect(await manager[resetMethod]()).toEqual({ removedCount: 1 });
        expect(existsSync(path.join(dir, 'digest_summary.md'))).toBe(false);
      } finally {
        manager.dispose();
      }
    },
  );

  it('keeps an independent Bot store available in Bot Home and copies legacy data', async () => {
    const botScope = buildBotMemoryScopeKey('bot-a');
    const legacyManager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => rootA,
      ownerScopeKey: () => 'cloud:abc:1',
      sqliteFactory: trackingSqlite().factory,
      agents: {},
      logger: noopLogger,
      initialEnabled: true,
    });
    const legacyStore = await legacyManager.getStore(botScope);
    await legacyStore.write({
      type: 'user',
      name: 'preference',
      title: 'Preference',
      description: 'legacy Bot memory',
      body: 'Keep this record.',
    });
    legacyManager.dispose();

    const homeMemory = path.join(rootA, 'bots', 'bot-a', 'memories');
    await mkdir(homeMemory, { recursive: true });
    await writeFile(path.join(homeMemory, 'USER.md'), 'Owner-scoped user profile.', 'utf8');
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => rootA,
      ownerScopeKey: () => 'cloud:abc:1',
      reloadEnabled: () => false,
      sqliteFactory: trackingSqlite().factory,
      agents: {},
      logger: noopLogger,
      initialEnabled: false,
      resolveStorageDir: (scopeKey) => scopeKey === botScope ? homeMemory : null,
      isIndependentScope: (scopeKey) => scopeKey === botScope,
    });

    const migrated = await manager.getStore(botScope);
    expect((await migrated.read('user_preference.md')).body.trim()).toBe('Keep this record.');
    expect(await readFile(path.join(homeMemory, 'USER.md'), 'utf8')).toBe('Owner-scoped user profile.');
    expect(existsSync(homeMemory)).toBe(true);
    expect(existsSync(path.join(rootA, 'maker-memory', memoryScopeDirName(botScope)))).toBe(true);
    expect(manager.getState()).toEqual({ enabled: false, activeWorkdirs: [] });
    manager.dispose();
  });

  it('global reset leaves an open Bot store and its Home memory intact', async () => {
    const botScope = buildBotMemoryScopeKey('bot-a');
    const homeMemory = path.join(rootA, 'bots', 'bot-a', 'memories');
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => rootA,
      ownerScopeKey: () => 'cloud:abc:1',
      reloadEnabled: () => true,
      sqliteFactory: trackingSqlite().factory,
      agents: {},
      logger: noopLogger,
      initialEnabled: true,
      resolveStorageDir: (scopeKey) => scopeKey === botScope ? homeMemory : null,
      isIndependentScope: (scopeKey) => scopeKey === botScope,
    });
    const botStore = await manager.getStore(botScope);
    await botStore.write({
      type: 'user',
      name: 'preference',
      title: 'Preference',
      description: 'Bot-owned memory',
      body: 'Keep this record.',
    });
    const globalStore = await manager.getStore(WORKDIR);
    await globalStore.write({
      type: 'project',
      name: 'temporary',
      title: 'Temporary',
      description: 'Global memory',
      body: 'Remove this record.',
    });

    expect((await manager.resetAll()).removedCount).toBe(1);
    expect((await botStore.read('user_preference.md')).body.trim()).toBe('Keep this record.');
    expect(existsSync(path.join(homeMemory, 'user_preference.md'))).toBe(true);
    expect(existsSync(memoryDirFor(rootA))).toBe(false);
    manager.dispose();
  });

  it('owner 缺失时 getStore 抛 memory:not-ready, 且不创建任何存储目录', async () => {
    const sqlite = trackingSqlite();
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => null,
      ownerScopeKey: () => 'signed-out:none:0',
      sqliteFactory: sqlite.factory,
      agents: {},
      logger: noopLogger,
    });

    await expect(manager.getStore(WORKDIR)).rejects.toThrow(/memory:not-ready/);
    expect(existsSync(memoryDirFor(rootA))).toBe(false);
    expect(existsSync(path.join(rootA, 'maker-memory'))).toBe(false);
    expect(sqlite.closes).toHaveLength(0);
  });

  it('owner 缺失时 write / list 同路径 fail-closed (不经 getStore 成功)', async () => {
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => null,
      ownerScopeKey: () => 'signed-out:none:0',
      sqliteFactory: () => { throw new Error('must not open sqlite when owner missing'); },
      agents: {},
      logger: noopLogger,
    });

    await expect(
      manager.write(WORKDIR, {
        type: 'project',
        name: 'leak',
        title: '不应落盘',
        description: 'owner 缺失时禁止写临时库',
        body: 'xxx',
      }),
    ).rejects.toThrow(/memory:not-ready/);
    expect(existsSync(memoryDirFor(rootA))).toBe(false);
  });

  it('scope 稳定时复用同一 store 实例 (行为回归)', async () => {
    const sqlite = trackingSqlite();
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => rootA,
      ownerScopeKey: () => 'cloud:abc:1',
      sqliteFactory: sqlite.factory,
      agents: {},
      logger: noopLogger,
    });

    const store1 = await manager.getStore(WORKDIR);
    const store2 = await manager.getStore(WORKDIR);
    expect(store1).toBe(store2);
    expect(sqlite.closes).toHaveLength(0);
    manager.dispose();
  });

  it('scope 变化时关闭旧 db 并重建到新根 (owner 提交/切换)', async () => {
    let currentRoot = rootA;
    let currentScope = 'signed-out:none:0';
    const sqlite = trackingSqlite();
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => currentRoot,
      ownerScopeKey: () => currentScope,
      sqliteFactory: sqlite.factory,
      agents: {},
      logger: noopLogger,
    });

    const storeA = await manager.getStore(WORKDIR);
    await storeA.write({
      type: 'project', name: 'note', title: 'A', description: 'desc', body: 'content-A',
    });
    expect(existsSync(memoryDirFor(rootA))).toBe(true);

    currentRoot = rootB;
    currentScope = 'cloud:abc:2';
    const storeB = await manager.getStore(WORKDIR);

    expect(sqlite.closes.length).toBeGreaterThan(0);
    expect(storeB).not.toBe(storeA);
    expect((await storeB.list()).length).toBe(0);
    expect(existsSync(memoryDirFor(rootB))).toBe(true);

    await storeB.write({
      type: 'project', name: 'note-b', title: 'B', description: 'desc', body: 'content-B',
    });
    expect(existsSync(path.join(memoryDirFor(rootA), 'project_note.md'))).toBe(true);
    expect(existsSync(path.join(memoryDirFor(rootB), 'project_note-b.md'))).toBe(true);
    manager.dispose();
  });

  it('getPromptIndex 读两份索引期间账号切换: 拒绝, 不拼出旧账号的账号级加新账号的项目记忆', async () => {
    let currentRoot = rootA;
    let currentScope = 'cloud:abc:1';
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => currentRoot,
      ownerScopeKey: () => currentScope,
      sqliteFactory: trackingSqlite().factory,
      agents: {},
      logger: noopLogger,
      initialEnabled: true,
    });
    await manager.write(USER_MEMORY_SCOPE_KEY, {
      type: 'user', name: 'tone', title: 'tone', description: 'account a tone', body: 'a',
    });
    await manager.write(WORKDIR, {
      type: 'project', name: 'arch', title: 'arch', description: 'account a arch', body: 'a',
    });

    const realGetStore = manager.getStore.bind(manager);
    let calls = 0;
    vi.spyOn(manager, 'getStore').mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 2) {
        currentRoot = rootB;
        currentScope = 'cloud:abc:2';
      }
      return realGetStore(...args);
    });

    await expect(manager.getPromptIndex(WORKDIR)).rejects.toThrow(/not-ready|owner scope changed/);
    manager.dispose();
  });

  it('无 resolveBasePath/ownerScopeKey 的静态 basePath 宿主行为不变 (回归)', async () => {
    const sqlite = trackingSqlite();
    const manager = new MakerMemoryManager({
      basePath: rootA,
      sqliteFactory: sqlite.factory,
      agents: {},
      logger: noopLogger,
    });

    const store = await manager.getStore(WORKDIR);
    await store.write({
      type: 'project', name: 'plain', title: 'P', description: 'desc', body: 'content-P',
    });
    expect((await store.list()).length).toBe(1);
    expect(existsSync(memoryDirFor(rootA))).toBe(true);
    expect(sqlite.closes).toHaveLength(0);
    manager.dispose();
  });

  it('getStore 异步 init 期间 owner 切换 → 抛 not-ready 且旧 store 不入池', async () => {
    let currentRoot = rootA;
    let currentScope = 'cloud:old:1';
    const sqlite = trackingSqlite();
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => currentRoot,
      ownerScopeKey: () => currentScope,
      sqliteFactory: (filePath) => {
        currentRoot = rootB;
        currentScope = 'cloud:new:2';
        return sqlite.factory(filePath);
      },
      agents: {},
      logger: noopLogger,
    });

    await expect(manager.getStore(WORKDIR)).rejects.toThrow(/memory:not-ready/);

    const store = await manager.getStore(WORKDIR);
    expect(store).toBeDefined();
    expect(existsSync(memoryDirFor(rootB))).toBe(true);
    manager.dispose();
  });

  it('owner 切换后 resetAll 扫新根, 不删旧 owner 数据', async () => {
    let currentRoot = rootA;
    let currentScope = 'cloud:old:1';
    const sqlite = trackingSqlite();
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => currentRoot,
      ownerScopeKey: () => currentScope,
      sqliteFactory: sqlite.factory,
      agents: {},
      logger: noopLogger,
    });

    const storeA = await manager.getStore(WORKDIR);
    await storeA.write({
      type: 'project', name: 'keep', title: 'A', description: 'desc', body: 'content-A',
    });
    expect(existsSync(path.join(memoryDirFor(rootA), 'project_keep.md'))).toBe(true);

    currentRoot = rootB;
    currentScope = 'cloud:new:2';
    const result = await manager.resetAll();
    expect(result.removedCount).toBe(0);
    expect(existsSync(path.join(memoryDirFor(rootA), 'project_keep.md'))).toBe(true);
    manager.dispose();
  });

  it('owner 切换后 resetDigests 用新根, 不动旧 owner digest 文件', async () => {
    let currentRoot = rootA;
    let currentScope = 'cloud:old:1';
    const sqlite = trackingSqlite();
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => currentRoot,
      ownerScopeKey: () => currentScope,
      sqliteFactory: sqlite.factory,
      agents: {},
      logger: noopLogger,
    });

    const storeA = await manager.getStore(WORKDIR);
    await storeA.write({
      type: 'digest', name: 'pi-drop', title: 'D', description: 'digest', body: 'summary',
    });
    await storeA.write({
      type: 'project', name: 'keep', title: 'K', description: 'curated', body: 'content-K',
    });
    expect(existsSync(path.join(memoryDirFor(rootA), 'digest_pi-drop.md'))).toBe(true);

    currentRoot = rootB;
    currentScope = 'cloud:new:2';
    const result = await manager.resetDigests();
    expect(result.removedCount).toBe(0);
    expect(existsSync(path.join(memoryDirFor(rootA), 'digest_pi-drop.md'))).toBe(true);
    expect(existsSync(path.join(memoryDirFor(rootA), 'project_keep.md'))).toBe(true);
    manager.dispose();
  });

  it('同 workdir 并发 getStore 复用池内实例, 多余 db 被关闭', async () => {
    const sqlite = trackingSqlite();
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => rootA,
      ownerScopeKey: () => 'cloud:abc:1',
      sqliteFactory: sqlite.factory,
      agents: {},
      logger: noopLogger,
    });

    const [s1, s2] = await Promise.all([
      manager.getStore(WORKDIR),
      manager.getStore(WORKDIR),
    ]);
    expect(s1).toBe(s2);
    expect(sqlite.closes.length).toBeGreaterThan(0);
    manager.dispose();
  });

  it('store 级 mutation 前置守卫: scope 变化后 write 抛 not-ready (review Codex 5th P1)', async () => {
    let currentScope = 'cloud:old:1';
    const sqlite = trackingSqlite();
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => rootA,
      ownerScopeKey: () => currentScope,
      sqliteFactory: sqlite.factory,
      agents: {},
      logger: noopLogger,
    });
    const store = await manager.getStore(WORKDIR);
    currentScope = 'cloud:new:2';
    await expect(
      store.write({
        type: 'project', name: 'x', title: 'X', description: 'd', body: 'b',
      }),
    ).rejects.toThrow(/memory:not-ready/);
    manager.dispose();
  });

  it('store 级只读守卫: scope 变化后 getIndex 抛 not-ready (review Codex 6th P1)', async () => {
    let currentScope = 'cloud:old:1';
    const sqlite = trackingSqlite();
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => rootA,
      ownerScopeKey: () => currentScope,
      sqliteFactory: sqlite.factory,
      agents: {},
      logger: noopLogger,
    });
    const store = await manager.getStore(WORKDIR);
    currentScope = 'cloud:new:2';
    await expect(store.getIndex()).rejects.toThrow(/memory:not-ready/);
    await expect(store.list()).rejects.toThrow(/memory:not-ready/);
    manager.dispose();
  });

  it('rebind 到 disabled owner 后 getStore fail-closed (review Codex 5th P1)', async () => {
    let currentScope = 'cloud:enabled:1';
    let enabledForOwner = true;
    const sqlite = trackingSqlite();
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => rootA,
      ownerScopeKey: () => currentScope,
      reloadEnabled: () => enabledForOwner,
      initialEnabled: true,
      sqliteFactory: sqlite.factory,
      agents: {},
      logger: noopLogger,
    });
    const storeA = await manager.getStore(WORKDIR);
    expect(storeA).toBeDefined();
    currentScope = 'cloud:disabled:2';
    enabledForOwner = false;
    await expect(manager.getStore(WORKDIR)).rejects.toThrow(/memory:not-ready/);
    manager.dispose();
  });

  it('disabled owner 下 resetAll/resetWorkdir 仍可清空 (review Codex 10th P2)', async () => {
    let currentScope = 'cloud:disabled:2';
    let enabledForOwner = false;
    const sqlite = trackingSqlite();
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => rootA,
      ownerScopeKey: () => currentScope,
      reloadEnabled: () => enabledForOwner,
      initialEnabled: false,
      sqliteFactory: sqlite.factory,
      agents: {},
      logger: noopLogger,
    });
    await expect(manager.getStore(WORKDIR)).rejects.toThrow(/memory:not-ready/);
    const viaManager = await manager.resetAll();
    expect(viaManager.removedCount).toBe(0);
    const viaWorkdir = await manager.resetWorkdir(WORKDIR);
    expect(viaWorkdir.removedCount).toBe(0);
    manager.dispose();
  });

  it('isEnabled 读取前同步 scope, 不残留旧 owner flag (review Codex 11th P1)', async () => {
    let currentScope = 'cloud:disabled:1';
    let enabledForOwner = false;
    const sqlite = trackingSqlite();
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => rootA,
      ownerScopeKey: () => currentScope,
      reloadEnabled: () => enabledForOwner,
      initialEnabled: false,
      sqliteFactory: sqlite.factory,
      agents: {},
      logger: noopLogger,
    });
    expect(manager.isEnabled()).toBe(false);
    currentScope = 'cloud:enabled:2';
    enabledForOwner = true;
    expect(manager.isEnabled()).toBe(true);
    currentScope = 'cloud:disabled:3';
    enabledForOwner = false;
    expect(manager.isEnabled()).toBe(false);
    manager.dispose();
  });

  it('resetAll 清空目录并重建 store (review Greptile 16th)', async () => {
    const sqlite = trackingSqlite();
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => rootA,
      ownerScopeKey: () => 'cloud:abc:1',
      sqliteFactory: sqlite.factory,
      agents: {},
      logger: noopLogger,
    });
    const storeA = await manager.getStore(WORKDIR);
    await storeA.write({
      type: 'project', name: 'a', title: 'A', description: 'd', body: 'b',
    });
    expect(existsSync(memoryDirFor(rootA))).toBe(true);

    const result = await manager.resetAll();
    expect(result.removedCount).toBeGreaterThan(0);
    expect(existsSync(memoryDirFor(rootA))).toBe(false);

    const storeB = await manager.getStore(WORKDIR);
    expect(storeB).not.toBe(storeA);
    expect(existsSync(memoryDirFor(rootA))).toBe(true);
    manager.dispose();
  }, 20_000);

  it('resetAll 后旧 store 任何操作抛 not-ready, 不碰已关 db (review Greptile 20th P1)', async () => {
    const sqlite = trackingSqlite();
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => rootA,
      ownerScopeKey: () => 'cloud:abc:1',
      sqliteFactory: sqlite.factory,
      agents: {},
      logger: noopLogger,
    });
    const store = await manager.getStore(WORKDIR);
    await store.write({
      type: 'project', name: 'a', title: 'A', description: 'd', body: 'b',
    });
    await manager.resetAll();
    await expect(store.list()).rejects.toThrow(/memory:not-ready/);
    await expect(store.search('a')).rejects.toThrow(/memory:not-ready/);
    await expect(store.getIndex()).rejects.toThrow(/memory:not-ready/);
    manager.dispose();
  });

  it('preserves custom YAML fields, updates H1 title on heading-only notes, and caps single large review record', async () => {
    const workdir = path.join(rootA, 'project-greptile');
    const projectMemoryDir = path.join(workdir, '.cindy', 'memory');
    await mkdir(projectMemoryDir, { recursive: true });
    const seenPrompts: string[] = [];
    const manager = new MakerMemoryManager({
      basePath: rootA,
      initialEnabled: true,
      resolveStorageDir: (scope) => (scope === workdir ? projectMemoryDir : null),
      sqliteFactory: trackingSqlite().factory,
      agents: {},
      logger: noopLogger,
      reviewOneShot: async (prompt) => {
        seenPrompts.push(prompt);
        return 'fine';
      },
    });
    const store = await manager.getStore(workdir);

    await store.writeRaw('huge-note.md', `# Huge\n\n${'a'.repeat(54_000)}\n`);
    await manager.runReview(workdir);
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]!.length).toBeLessThan(49_500);
    expect(seenPrompts[0]!).toContain('### huge-note.md');
    expect(seenPrompts[0]!).toContain('truncated due to review size budget');

    await store.writeRaw('notes.md', '---\ntitle: Old Note\ntags:\n  - release\nsource: slack\n---\nOriginal body\n');
    const yamlNote = await store.read('notes.md');
    await store.update('notes.md', yamlNote.frontmatter.updatedAt, {
      title: 'Updated Note',
      description: 'Updated body',
      body: 'Updated body',
    });
    const rawAfterYaml = await readFile(path.join(projectMemoryDir, 'notes.md'), 'utf8');
    expect(rawAfterYaml).toContain('source: slack');
    expect(rawAfterYaml).toContain('- release');
    expect(rawAfterYaml).toContain('Updated Note');

    await store.writeRaw('heading-note.md', '# Old Heading\n\nBody text\n');
    const headingNote = await store.read('heading-note.md');
    await store.update('heading-note.md', headingNote.frontmatter.updatedAt, {
      title: 'Price $& / $\' Heading',
      description: 'Body text',
      body: '# Old Heading\n\nBody text',
    });
    const rereadHeading = await store.read('heading-note.md');
    expect(rereadHeading.frontmatter.title).toBe('Price $& / $\' Heading');

    manager.dispose();
  });
});

describe('MakerMemoryManager · 账号级与项目两份记忆', () => {
  const BOT_SCOPE = buildBotMemoryScopeKey('bot-a');
  const DIALOGUE_DIR = path.resolve(path.sep, 'dialogues', 'one-off');
  let manager: MakerMemoryManager;

  function createManager(config?: { hardIndexBytes: number }): MakerMemoryManager {
    return new MakerMemoryManager({
      basePath: rootA,
      sqliteFactory: trackingSqlite().factory,
      agents: {},
      logger: noopLogger,
      initialEnabled: true,
      isIndependentScope: (scope) => scope === BOT_SCOPE,
      isProjectlessScope: (scope) => scope === DIALOGUE_DIR,
      ...(config ? { config } : {}),
    });
  }

  const record = (type: 'user' | 'feedback' | 'project' | 'reference', name: string) => ({
    type, name, title: `title-${name}`, description: `about ${name}`, body: `body of ${name}`,
  });

  const headings = (index: string) => index.split('\n').filter((line) => line.startsWith('# '));

  beforeEach(() => {
    manager = createManager();
  });
  afterEach(() => {
    manager.dispose();
  });

  async function seedAllThree(): Promise<void> {
    await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).write(record('user', 'tone'));
    await (await manager.getStore(WORKDIR)).write(record('project', 'arch'));
    await (await manager.getStore(BOT_SCOPE)).write(record('user', 'bot-habit'));
  }

  it('isolates concurrent first writes, indexes, searches and resets across colliding paths after restart', async () => {
    const projects = await Promise.all(['ink-blue', 'ink/blue'].map(async (name) => {
      const dir = path.join(rootB, name);
      await mkdir(dir, { recursive: true });
      return resolveMemoryScopeKey(dir);
    }));
    const [a, b] = projects;
    expect(a).not.toBe(b);
    expect(sanitizeWorkdir(a)).toBe(sanitizeWorkdir(b));
    const first = record('project', 'sapphire');
    const second = record('project', 'turquoise');
    await Promise.all([manager.write(a, first), manager.write(b, second)]);
    manager.dispose();
    manager = createManager();
    const scopes = (await manager.listScopes()).filter(({ kind }) => kind === 'project');
    expect(scopes).toHaveLength(2);
    for (const [key, own, other] of [[a, first, second], [b, second, first]] as const) {
      expect(scopes).toContainEqual({ scopeKey: key, kind: 'project', count: 1 });
      const index = await manager.getPromptIndex(key);
      expect(index).toContain(own.title);
      expect(index).not.toContain(other.title);
      const store = await manager.getStore(key);
      expect((await store.list()).map((r) => r.filename)).toEqual([`project_${own.name}.md`]);
      expect((await store.read(`project_${own.name}.md`)).body.trim()).toBe(own.body);
      await expect(store.read(`project_${other.name}.md`)).rejects.toThrow();
      expect(await store.search(own.name)).toHaveLength(1);
      expect(await store.search(other.name)).toEqual([]);
    }
    expect(await manager.resetWorkdir(a)).toEqual({ removedCount: 1 });
    manager.dispose();
    manager = createManager();
    expect(await (await manager.getStore(a)).list()).toEqual([]);
    expect(await (await manager.getStore(b)).search(second.name)).toHaveLength(1);
    await manager.write(a, first);
    expect(await manager.resetWorkdir(b)).toEqual({ removedCount: 1 });
    expect(await (await manager.getStore(a)).search(first.name)).toHaveLength(1);
  });

  it('keeps a verified legacy store in place when the colliding project is opened first', async () => {
    const a = path.join(rootB, 'ink-blue');
    const b = path.join(rootB, 'ink', 'blue');
    const root = path.join(rootA, 'maker-memory');
    const old = path.join(root, sanitizeWorkdir(a));
    await manager.write(a, record('project', 'sapphire'));
    manager.dispose();
    await rename(path.join(root, memoryScopeDirName(a)), old);
    manager = createManager();
    expect(await manager.getStore(b, { createIfMissing: false })).toBeNull();
    expect(await manager.resetWorkdir(b)).toEqual({ removedCount: 0 });
    await manager.write(b, record('project', 'turquoise'));
    expect(await (await manager.getStore(a)).search('sapphire')).toHaveLength(1);
    expect(await (await manager.getStore(b)).search('sapphire')).toEqual([]);
    await manager.write(a, record('project', 'another'));
    expect(existsSync(path.join(old, 'project_another.md'))).toBe(true);
    expect(existsSync(path.join(root, memoryScopeDirName(a)))).toBe(false);
    expect(await manager.listScopes()).toEqual([
      { scopeKey: USER_MEMORY_SCOPE_KEY, kind: 'user', count: 0 },
      { scopeKey: a, kind: 'project', count: 2 },
      { scopeKey: b, kind: 'project', count: 1 },
    ]);
  });

  it.each([null, '{broken', JSON.stringify({ absPath: WORKDIR })])(
    'preserves unowned legacy shards with metadata %s during open, enumeration and reset',
    async (metadata) => {
      const key = path.join(rootB, 'ink-blue');
      const dir = path.join(rootA, 'maker-memory', sanitizeWorkdir(key));
      await mkdir(dir, { recursive: true });
      const shard = path.join(dir, 'project_private.md');
      await writeFile(shard, 'private');
      const meta = path.join(dir, 'meta.json');
      if (metadata) await writeFile(meta, metadata);
      expect(await manager.getStore(key, { createIfMissing: false })).toBeNull();
      await manager.write(key, record('project', 'fresh'));
      expect((await manager.listScopes()).filter(({ kind }) => kind === 'project')).toEqual([
        { scopeKey: key, kind: 'project', count: 1 },
      ]);
      expect(await manager.resetWorkdir(key)).toEqual({ removedCount: 1 });
      await expect(manager.resetAll()).rejects.toThrow(/cannot determine memory scope/);
      expect(await readFile(shard, 'utf8')).toBe('private');
      if (metadata) expect(await readFile(meta, 'utf8')).toBe(metadata);
      else expect(existsSync(meta)).toBe(false);
    },
  );

  it('refuses a mismatched current directory before opening SQLite or clearing cached records', async () => {
    const key = path.join(rootB, 'project');
    const dir = path.join(rootA, 'maker-memory', memoryScopeDirName(key));
    await manager.write(key, record('project', 'sapphire'));
    await writeFile(path.join(dir, 'meta.json'), JSON.stringify({ absPath: WORKDIR }));
    await expect(manager.resetWorkdir(key)).rejects.toThrow(/cannot determine memory scope/);
    await expect(manager.resetDigests()).rejects.toThrow(/cannot determine memory scope/);
    manager.dispose();
    manager = createManager();
    await rm(path.join(dir, 'fts.db'));
    await expect(manager.getStore(key)).rejects.toThrow(/cannot determine memory scope/);
    expect(existsSync(path.join(dir, 'fts.db'))).toBe(false);
    expect(existsSync(path.join(dir, 'project_sapphire.md'))).toBe(true);
  });

  it('clears verified root-level legacy files without treating the shared memory root as a project directory', async () => {
    const root = path.join(rootA, 'maker-memory');
    const legacy = new MemoryStorage(root);
    await legacy.init('/');
    await legacy.write(record('project', 'sapphire'));
    await legacy.write({ ...record('project', 'summary'), type: 'digest' });
    await writeFile(path.join(root, 'unrelated.txt'), 'keep');
    await manager.write(BOT_SCOPE, record('project', 'independent'));
    expect(await manager.resetDigests()).toEqual({ removedCount: 1 });
    expect(existsSync(path.join(root, 'digest_summary.md'))).toBe(false);
    expect(existsSync(path.join(root, 'project_sapphire.md'))).toBe(true);
    expect(await manager.resetAll()).toEqual({ removedCount: 1 });
    expect(existsSync(path.join(root, 'project_sapphire.md'))).toBe(false);
    expect(existsSync(path.join(root, 'meta.json'))).toBe(false);
    expect(await readFile(path.join(root, 'unrelated.txt'), 'utf8')).toBe('keep');
    expect(await (await manager.getStore(BOT_SCOPE)).list()).toHaveLength(1);
    expect((await manager.listScopes()).filter(({ kind }) => kind === 'project')).toEqual([]);
  });

  it('resets unopened legacy project directories named like shared root files', async () => {
    const root = path.join(rootA, 'maker-memory');
    const names = ['digest_blue.md', 'MEMORY.md', 'meta.json', 'fts.db'];
    for (const name of names) {
      const legacy = new MemoryStorage(path.join(root, name));
      await legacy.init(`/${name}`);
      await legacy.write(record('project', 'sapphire'));
      await legacy.write({ ...record('project', 'summary'), type: 'digest' });
    }
    expect(await manager.resetDigests()).toEqual({ removedCount: names.length });
    for (const name of names) {
      expect(existsSync(path.join(root, name, 'digest_summary.md'))).toBe(false);
      expect(existsSync(path.join(root, name, 'project_sapphire.md'))).toBe(true);
    }
    expect(await manager.resetAll()).toEqual({ removedCount: names.length });
    for (const name of names) expect(existsSync(path.join(root, name))).toBe(false);
  });

  it('普通任务: 账号级索引在前、项目索引在后, 各带自己的 scope 标题, 不含伙伴记忆', async () => {
    await seedAllThree();
    const { index } = await loadMemoryContext({ manager, scopeKey: WORKDIR });

    const [userHeading, projectHeading, ...rest] = headings(index);
    expect(rest).toEqual([]);
    expect(userHeading).toContain('scope "user"');
    expect(projectHeading).toContain('scope "project"');
    const at = (needle: string) => index.indexOf(needle);
    expect(at(userHeading!)).toBeLessThan(at('[user_tone.md]'));
    expect(at('[user_tone.md]')).toBeLessThan(at(projectHeading!));
    expect(at(projectHeading!)).toBeLessThan(at('[project_arch.md]'));
    expect(index).not.toContain('bot-habit');
  });

  it('一次性对话目录: 只注入账号级索引, 也不为这个目录建项目记忆', async () => {
    await seedAllThree();
    const index = await manager.getPromptIndex(DIALOGUE_DIR);

    expect(headings(index)).toEqual([expect.stringContaining('scope "user"')]);
    expect(index).toContain('[user_tone.md]');
    expect(index).not.toContain('[project_arch.md]');
    expect(existsSync(path.join(rootA, 'maker-memory', memoryScopeDirName(DIALOGUE_DIR)))).toBe(false);
  });

  it('旧式伙伴记忆 (bot: 键): 只注入它自己那份索引, 读不到账号级记忆', async () => {
    await seedAllThree();
    const index = await manager.getPromptIndex(BOT_SCOPE);

    expect(index).toBe(await (await manager.getStore(BOT_SCOPE)).getIndex());
    expect(index).toContain('[user_bot-habit.md]');
    expect(index).not.toContain('[user_tone.md]');
    expect(index).not.toContain('scope "user"');
  });

  it('withholdUser: 账号级索引不进提示词, 只留一句说明; 项目索引照常', async () => {
    await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).write(record('user', 'home-address'));
    await (await manager.getStore(WORKDIR)).write(record('project', 'arch'));

    const index = await manager.getPromptIndex(WORKDIR, { withholdUser: true });

    expect(index).not.toContain('home-address');
    expect(index).toContain('scope "user"');
    expect(index).toContain('memory_list');
    expect(index).toContain('[project_arch.md]');
    const dialogue = await manager.getPromptIndex(DIALOGUE_DIR, { withholdUser: true });
    expect(dialogue).not.toContain('home-address');
    expect(dialogue).toContain('memory_list');
    await (await manager.getStore(BOT_SCOPE)).write(record('user', 'bot-habit'));
    expect(await manager.getPromptIndex(BOT_SCOPE, { withholdUser: true })).toContain('[user_bot-habit.md]');
  });

  it('projectOnly: 仅注入当前项目索引, 不读取账号级存储且不引导查询 user 记忆', async () => {
    await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).write(record('user', 'home-address'));
    await (await manager.getStore(WORKDIR)).write(record('project', 'arch'));

    const index = await manager.getPromptIndex(WORKDIR, { projectOnly: true });

    expect(index).not.toContain('home-address');
    expect(index).not.toContain('memory_list');
    expect(index).toContain('shared provider');
    expect(index).toContain('[project_arch.md]');
    expect(await manager.getPromptIndex(DIALOGUE_DIR, { projectOnly: true })).toBe('');
    const ctx = await loadMemoryContext({ manager, scopeKey: WORKDIR, projectOnly: true });
    expect(ctx.index).toBe(index);
  });

  describe('受信任的共享来源: 只带用户逐条批准过的「你的要求」', () => {
    const share = async (filename: string, shared = true) => {
      const { frontmatter } = await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).read(filename);
      return manager.setUserMemorySharing({ filename, expectedUpdatedAt: frontmatter.updatedAt, shared });
    };
    const sharedIndex = () => manager.getPromptIndex(WORKDIR, { projectOnly: true });

    it('批准后进入索引, 取消后移出; 没批准的始终不出现', async () => {
      const store = await manager.getStore(USER_MEMORY_SCOPE_KEY);
      await store.write(record('feedback', 'reply-in-chinese'));
      await store.write(record('feedback', 'private-habit'));
      expect(await sharedIndex()).not.toContain('reply-in-chinese');

      await share('feedback_reply-in-chinese.md');
      const index = await sharedIndex();
      expect(index).toContain('[feedback_reply-in-chinese.md]');
      expect(index).not.toContain('private-habit');
      expect(index).toContain('read-only here');

      await share('feedback_reply-in-chinese.md', false);
      expect(await sharedIndex()).not.toContain('reply-in-chinese');
    });

    it.each(['user', 'project', 'reference'] as const)('%s 类不能批准', async (type) => {
      await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).write(record(type, 'account'));
      await expect(share(`${type}_account.md`)).rejects.toMatchObject({ code: 'invalid-type' });
      expect(await sharedIndex()).not.toContain(`${type}_account.md`);
    });

    it('批准后内容被改过就失效, 批准别的条目也不会让它复活', async () => {
      const store = await manager.getStore(USER_MEMORY_SCOPE_KEY);
      await store.write(record('feedback', 'tone'));
      await store.write(record('feedback', 'other'));
      await share('feedback_tone.md');
      await store.write({ ...record('feedback', 'tone'), body: 'now mentions a home address', mode: 'update' });
      expect(await sharedIndex()).not.toContain('feedback_tone.md');
      await share('feedback_other.md');
      expect((await manager.listSharedUserMemories()).map((item) => item.filename)).toEqual(['feedback_other.md']);
    });

    it('打开后被改过的条目、写入许可已收回时都不落批准', async () => {
      await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).write(record('feedback', 'tone'));
      await expect(manager.setUserMemorySharing({
        filename: 'feedback_tone.md', expectedUpdatedAt: '2020-01-01T00:00:00.000Z', shared: true,
      })).rejects.toMatchObject({ code: 'version-conflict' });
      const { frontmatter } = await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).read('feedback_tone.md');
      await expect(manager.setUserMemorySharing(
        { filename: 'feedback_tone.md', expectedUpdatedAt: frontmatter.updatedAt, shared: true },
        () => { throw new Error('held'); },
      )).rejects.toThrow('held');
      expect(await manager.listSharedUserMemories()).toEqual([]);
    });

    it('批准文件损坏时当作都没批准; 清空全部一并删除批准', async () => {
      await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).write(record('feedback', 'tone'));
      await share('feedback_tone.md');
      const file = path.join(rootA, 'user-memory', 'shared-approvals.json');
      const saved = await readFile(file, 'utf8');
      await writeFile(file, '{');
      expect(await sharedIndex()).not.toContain('feedback_tone.md');
      await writeFile(file, saved);
      expect(await sharedIndex()).toContain('feedback_tone.md');
      await manager.resetAll();
      expect(existsSync(file)).toBe(false);
    });
  });

  describe('仓库外层文件夹的记忆', () => {
    const seed = async (dir: string, name: string) => {
      await mkdir(dir, { recursive: true });
      await (await manager.getStore(dir)).write(record('project', name));
    };

    it('带上外面每一层有记忆的文件夹, 近的在前, 排在项目之后', async () => {
      const outer = path.join(rootB, 'work');
      const nearest = path.join(outer, 'game');
      const repo = path.join(nearest, 'client', 'repo');
      await seed(outer, 'outer');
      await seed(nearest, 'nearest');
      await seed(repo, 'own');
      const index = await manager.getPromptIndex(repo);
      expect(headings(index)).toEqual([
        expect.stringContaining('scope "user"'),
        expect.stringContaining('scope "project"'),
        expect.stringContaining('scope "parent": "game"'),
        expect.stringContaining('scope "parent": "work"'),
      ]);
      expect(index).toContain('[project_nearest.md]');
      expect(index).toContain('[project_outer.md]');
    });

    it('同名时近的优先, 被覆盖的外层条目不进启动索引, _ 和 - 算同一个名字', async () => {
      const outer = path.join(rootB, 'work');
      const nearest = path.join(outer, 'game');
      const repo = path.join(nearest, 'client');
      await seed(outer, 'shared-rule');
      await seed(outer, 'only-outer');
      await seed(nearest, 'shared_rule');
      await seed(repo, 'own');
      const index = await manager.getPromptIndex(repo);
      expect(index).toContain('[project_shared_rule.md]');
      expect(index).not.toContain('[project_shared-rule.md]');
      expect(index).toContain('[project_only-outer.md]');
    });

    it('共享来源、别人也能说话的对话不带', async () => {
      const repo = path.join(rootB, 'folder', 'repo');
      await seed(path.dirname(repo), 'folder-note');
      await seed(repo, 'own');
      expect(await manager.getPromptIndex(repo, { projectOnly: true })).not.toContain('folder-note');
      expect(await manager.getPromptIndex(repo, { withholdUser: true })).not.toContain('folder-note');
      expect(await manager.getPromptIndex(repo)).toContain('folder-note');
    });

    it('主目录和它以上的记忆不算任何仓库的上级', async () => {
      const home = path.join(rootB, 'home');
      const atHome = new MakerMemoryManager({
        basePath: rootA, sqliteFactory: trackingSqlite().factory, agents: {}, logger: noopLogger,
        initialEnabled: true, homeDir: () => home,
      });
      try {
        for (const dir of [rootB, home]) {
          await mkdir(dir, { recursive: true });
          await (await atHome.getStore(dir)).write(record('project', 'too-wide'));
        }
        expect(await atHome.findParentScopes(path.join(home, 'code', 'repo'))).toEqual([]);
        expect(await atHome.findParentScopes(home)).toEqual([]);
      } finally {
        atHome.dispose();
      }
    });

    it('没有外层记忆时索引与原来一致, 也不建目录', async () => {
      const repo = path.join(rootB, 'alone', 'repo');
      await seed(repo, 'own');
      expect(headings(await manager.getPromptIndex(repo))).toHaveLength(2);
      expect(existsSync(path.join(rootA, 'maker-memory', memoryScopeDirName(path.dirname(repo))))).toBe(false);
    });
  });

  it('伙伴的项目: 带账号级索引和读写说明, 不带项目索引; 别人也能说话时只留说明; 总开关关着时只剩自己那一份', async () => {
    const project = path.join(rootA, 'teammate', 'workspace');
    const directory = path.join(project, '.cindy', 'memory');
    const teammate = new MakerMemoryManager({
      basePath: rootA, sqliteFactory: trackingSqlite().factory, agents: {}, logger: noopLogger, initialEnabled: true,
      resolveStorageDir: (scope) => scope === project ? directory : null,
      isIndependentScope: (scope) => scope === project,
    });
    try {
      await (await teammate.getStore(USER_MEMORY_SCOPE_KEY)).write(record('user', 'tone'));
      await (await teammate.getStore(project)).write(record('project', 'arch'));
      expect(teammate.memoryScopesFor(project)).toEqual({ user: USER_MEMORY_SCOPE_KEY, project });

      const context = await loadMemoryContext({ manager: teammate, scopeKey: project });
      expect(headings(context.index)).toEqual([expect.stringContaining('scope "user"')]);
      expect(context.index).toContain('[user_tone.md]');
      expect(context.index).not.toContain('[project_arch.md]');
      expect(context.rules).toContain(JSON.stringify(directory));
      expect(context.rules).toContain('cindy_memory');

      const shared = await teammate.getPromptIndex(project, { withholdUser: true });
      expect(shared).toContain('memory_list');
      expect(shared).not.toContain('[user_tone.md]');
      expect(shared).not.toContain('[project_arch.md]');

      const hosted = await loadMemoryContext({
        manager: teammate, scopeKey: '/remote', hosted: true, projectDirectory: directory, snapshot: context.index,
      });
      expect(hosted).toEqual(context);

      await teammate.disable();
      expect(teammate.memoryScopesFor(project)).toEqual({ user: null, project });
      const off = await loadMemoryContext({ manager: teammate, scopeKey: project });
      expect(off.index).toBe('');
      expect(off.rules).toContain(JSON.stringify(directory));
      expect(off.rules).not.toContain('cindy_memory');
    } finally { teammate.dispose(); }
  });

  it('resetAll 连账号级记忆一起清空', async () => {
    await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).write(record('user', 'tone'));
    await (await manager.getStore(WORKDIR)).write(record('project', 'arch'));
    expect(existsSync(path.join(rootA, 'user-memory', 'user_tone.md'))).toBe(true);

    expect(await manager.resetAll()).toEqual({ removedCount: 2 });
    expect(existsSync(path.join(rootA, 'user-memory'))).toBe(false);
    expect(await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).list()).toEqual([]);
  });

  it('索引硬上限只管 Cindy 记忆: 同一配置下项目写入被拒, 伙伴写入照常', async () => {
    manager.dispose();
    manager = createManager({ hardIndexBytes: 1 });

    await expect((await manager.getStore(WORKDIR)).write(record('project', 'arch')))
      .rejects.toThrow(/memory:index-too-large/);
    const written = await (await manager.getStore(BOT_SCOPE)).write(record('user', 'bot-habit'));
    expect(written.ok).toBe(true);
  });

  it('升级前记在一次性对话目录名下的记忆并入账号级, 之后不再作为项目列出', async () => {
    const legacy = new MakerMemoryManager({
      basePath: rootA, sqliteFactory: trackingSqlite().factory, agents: {}, logger: noopLogger, initialEnabled: true,
    });
    await (await legacy.getStore(DIALOGUE_DIR)).write(record('project', 'from-dialogue'));
    await (await legacy.getStore(WORKDIR)).write(record('project', 'arch'));
    legacy.dispose();

    const scopes = await manager.listScopes();
    expect(scopes.map((s) => `${s.kind}:${s.count}`)).toEqual(['user:1', 'project:1']);
    expect(scopes[1]?.scopeKey).toBe(WORKDIR);
    expect(await manager.getPromptIndex(DIALOGUE_DIR)).toContain('[project_from-dialogue.md]');
    manager.dispose();
    manager = createManager();
    expect((await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).list()).map((r) => r.filename))
      .toEqual(['project_from-dialogue.md']);
  });

  it('does not migrate legacy dialogue memory while resetAll clears the account', async () => {
    const deps = {
      basePath: rootA, sqliteFactory: trackingSqlite().factory, agents: {}, logger: noopLogger, initialEnabled: true,
    };
    const legacy = new MakerMemoryManager(deps);
    try {
      await legacy.write(DIALOGUE_DIR, record('project', 'from-dialogue'));
    } finally {
      legacy.dispose();
    }
    let reset: ReturnType<MakerMemoryManager['resetAll']> | undefined;
    manager.dispose();
    manager = new MakerMemoryManager({
      ...deps,
      isProjectlessScope: (scope) => {
        if (scope !== DIALOGUE_DIR) return false;
        reset ??= manager.resetAll();
        return true;
      },
    });

    try {
      await expect(manager.listScopes()).rejects.toThrow(/memory reset in progress/);
    } finally {
      await reset;
    }
    expect(existsSync(path.join(rootA, 'user-memory'))).toBe(false);
    expect(await manager.listScopes()).toEqual([{ scopeKey: USER_MEMORY_SCOPE_KEY, kind: 'user', count: 0 }]);
  });

  it('preserves concurrent winners and linked destinations and reuses an identical shard on retry', async () => {
    const legacy = new MakerMemoryManager({
      basePath: rootA, sqliteFactory: trackingSqlite().factory, agents: {}, logger: noopLogger, initialEnabled: true,
    });
    try {
      await legacy.write(DIALOGUE_DIR, record('project', 'from-dialogue'));
    } finally {
      legacy.dispose();
    }
    const src = path.join(rootA, 'maker-memory', memoryScopeDirName(DIALOGUE_DIR));
    const original = await readFile(path.join(src, 'project_from-dialogue.md'));
    const account = path.join(rootA, 'user-memory');
    await mkdir(account);
    const external = path.join(rootA, 'link-target');
    await mkdir(external);
    await writeFile(path.join(external, 'keep'), 'unchanged');
    await symlink(external, path.join(account, 'project_from-dialogue-2.md'), process.platform === 'win32' ? 'junction' : 'dir');
    const { linkSync: publish } = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(linkSync).mockImplementationOnce((staged, destination) => {
      writeFileSync(destination, 'another writer', { flag: 'wx' });
      publish(staged, destination);
    });
    await manager.getPromptIndex(DIALOGUE_DIR);
    const receipt = path.join(src, '.cindy-memory-merged-v1.json');
    expect(JSON.parse(await readFile(receipt, 'utf8')).mergedInto).toBe(USER_MEMORY_SCOPE_KEY);
    expect(await readFile(path.join(account, 'project_from-dialogue.md'), 'utf8')).toBe('another writer');
    expect(await readFile(path.join(account, 'project_from-dialogue-3.md'))).toEqual(original);
    expect(await readFile(path.join(src, 'project_from-dialogue.md'))).toEqual(original);
    expect(await readFile(path.join(external, 'keep'), 'utf8')).toBe('unchanged');
    await rm(receipt);
    manager.dispose();
    manager = createManager();
    await manager.getPromptIndex(DIALOGUE_DIR);
    expect(existsSync(receipt)).toBe(true);
    expect(existsSync(path.join(account, 'project_from-dialogue-4.md'))).toBe(false);
  });

  it('同名分片的后缀 -2…-99 都被占用时继续找空名, 不丢分片也不提前写回执', async () => {
    const legacy = new MakerMemoryManager({
      basePath: rootA, sqliteFactory: trackingSqlite().factory, agents: {}, logger: noopLogger, initialEnabled: true,
    });
    await (await legacy.getStore(DIALOGUE_DIR)).write(record('project', 'from-dialogue'));
    legacy.dispose();
    const userDir = path.join(rootA, 'user-memory');
    await mkdir(userDir, { recursive: true });
    for (let n = 1; n < 100; n += 1) {
      const suffix = n === 1 ? '' : `-${n}`;
      await writeFile(path.join(userDir, `project_from-dialogue${suffix}.md`), `occupied ${n}\n`, 'utf8');
    }

    await manager.getPromptIndex(DIALOGUE_DIR);

    expect(existsSync(path.join(userDir, 'project_from-dialogue-100.md'))).toBe(true);
    const receipt = path.join(rootA, 'maker-memory', memoryScopeDirName(DIALOGUE_DIR), '.cindy-memory-merged-v1.json');
    expect(existsSync(receipt)).toBe(true);
  });

  it('普通文件夹 (不是 Git 仓库) 里已删除的子文件夹不并入上级', async () => {
    const gone = path.join(WORKDIR, 'deleted-project');
    await (await manager.getStore(gone)).write(record('project', 'old'));
    manager.dispose();
    manager = createManager();

    expect(await (await manager.getStore(WORKDIR)).list()).toEqual([]);
    expect((await manager.listScopes()).map((s) => s.scopeKey)).toContain(gone);
  });

  it('索引已到硬上限时仍能合并: 来源马上被删, 不按「先写结果」那一刻的大小拒绝', async () => {
    const first = await manager.getStore(WORKDIR);
    await first.write(record('project', 'a'));
    await first.write(record('project', 'b'));
    const full = await first.getIndexSize();
    manager.dispose();
    manager = createManager({ hardIndexBytes: full });

    const store = await manager.getStore(WORKDIR);
    await expect(store.write(record('project', 'c'))).rejects.toThrow(/memory:index-too-large/);
    await store.consolidate({
      sources: ['project_a.md', 'project_b.md'],
      target: record('project', 'ab'),
    });
    expect((await store.list()).map((r) => r.filename)).toEqual(['project_ab.md']);
  });

  it.each(['store', 'list'] as const)('migrates a legacy repository subdirectory opened through an external link via %s', async (entryPoint) => {
    const { execFileSync } = await import('node:child_process');
    const actualRoot = await realpath(rootA);
    const repo = path.join(actualRoot, 'repo');
    const nested = path.join(repo, 'nested');
    const otherRepo = path.join(actualRoot, 'outer-repo');
    const alias = path.join(otherRepo, 'alias');
    await mkdir(nested, { recursive: true });
    await mkdir(otherRepo);
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['init', '-q', otherRepo]);
    await symlink(nested, alias, 'junction');
    await manager.write(alias, record('project', 'through-link'));
    await manager.write(otherRepo, record('project', 'separate-repo'));
    manager.dispose();
    manager = createManager();

    if (entryPoint === 'list') {
      expect(await manager.listScopes()).toContainEqual({ scopeKey: repo, kind: 'project', count: 1 });
    }
    const store = await manager.getStore(repo, { createIfMissing: false });
    expect((await store?.list())?.map(({ filename }) => filename)).toEqual(['project_through-link.md']);
    const otherStore = await manager.getStore(otherRepo, { createIfMissing: false });
    expect((await otherStore?.list())?.map(({ filename }) => filename)).toEqual(['project_separate-repo.md']);
    const legacyDir = path.join(rootA, 'maker-memory', memoryScopeDirName(alias));
    expect(existsSync(path.join(legacyDir, 'project_through-link.md'))).toBe(true);
    expect(existsSync(path.join(legacyDir, '.cindy-memory-merged-v1.json'))).toBe(true);
  });

  it.each(['store', 'list'] as const)('Windows 旧路径别名经 %s 归并到同一目录', async (entryPoint) => {
    const project = path.join(rootA, 'project');
    await mkdir(project);
    await manager.write(project, record('project', 'current'));
    manager.dispose();
    const memoryRoot = path.join(rootA, 'maker-memory');
    const canonicalDir = path.join(memoryRoot, sanitizeWorkdir(project));
    await rename(path.join(memoryRoot, memoryScopeDirName(project)), canonicalDir);
    const shard = await readFile(path.join(canonicalDir, 'project_current.md'), 'utf8');
    const aliases = [[project, ''].join(path.sep), [project, 'child', '..', '.'].join(path.sep)];
    for (const [number, alias] of aliases.entries()) {
      const oldDir = path.join(memoryRoot, sanitizeWorkdir(alias));
      await mkdir(oldDir);
      await writeFile(path.join(oldDir, 'meta.json'), JSON.stringify({ absPath: alias }));
      await writeFile(path.join(oldDir, 'project_legacy.md'), shard.replace('body of current', 'legacy ' + number));
    }
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    manager = createManager();
    try {
      if (entryPoint === 'list') {
        expect((await manager.listScopes()).filter(({ kind }) => kind === 'project')).toEqual([
          { scopeKey: project, kind: 'project', count: 3 },
        ]);
      }
      const store = await manager.getStore(aliases[1], { createIfMissing: false });
      expect((await store?.list())?.map(({ filename }) => filename).sort()).toEqual([
        'project_current.md', 'project_legacy-2.md', 'project_legacy.md',
      ]);
      for (const alias of aliases) {
        const oldDir = path.join(memoryRoot, sanitizeWorkdir(alias));
        expect(existsSync(path.join(oldDir, 'project_legacy.md'))).toBe(true);
        expect(existsSync(path.join(oldDir, '.cindy-memory-merged-v1.json'))).toBe(true);
      }
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('Windows 路径别名复用已经打开的记忆存储', async () => {
    const dir = path.join(rootA, 'RepoCase');
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const store = await manager.getStore(dir);
      const alias = dir.toLowerCase().split(path.sep).join('/');
      expect(await manager.getStore(alias)).toBe(store);
      expect(manager.getState().activeWorkdirs).toEqual([dir]);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('Windows 路径大小写不同时仍把旧子目录记忆并入仓库根', async () => {
    const { execFileSync } = await import('node:child_process');
    const repoBase = await mkdtemp(path.join(tmpdir(), 'cindy-win-case-'));
    const upperRepo = path.join(repoBase, 'RepoCase');
    const lowerRepo = path.join(repoBase, 'repocase');
    const subDir = path.join(upperRepo, 'sub');
    await mkdir(subDir, { recursive: true });
    execFileSync('git', ['init', '-q', upperRepo]);
    if (!existsSync(lowerRepo)) {
      await symlink(upperRepo, lowerRepo, 'junction');
    }

    const legacy = createManager();
    const legacyPath = subDir.split(path.sep).join('/');
    await (await legacy.getStore(legacyPath)).write(record('project', 'from-upper-sub'));
    legacy.dispose();
    const memoryRoot = path.join(rootA, 'maker-memory');
    await rename(path.join(memoryRoot, memoryScopeDirName(legacyPath)), path.join(memoryRoot, sanitizeWorkdir(legacyPath)));

    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      manager.dispose();
      manager = createManager();
      const rootStore = await manager.getStore(lowerRepo);
      expect((await rootStore.list()).map((r) => r.filename)).toEqual(['project_from-upper-sub.md']);
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      await rm(repoBase, { recursive: true, force: true });
    }
  });

  it('只读路径 (getPromptIndex / getStore createIfMissing=false / runReview / listScopes) 绝不为冷作用域建空目录或 fts.db', async () => {
    const coldWorkdir = path.join(rootA, 'never-written-eval-dir');
    const coldStorageDir = path.join(rootA, 'maker-memory', memoryScopeDirName(coldWorkdir));
    const userStorageDir = path.join(rootA, 'user-memory');

    const promptIndex = await manager.getPromptIndex(coldWorkdir);
    expect(promptIndex).toContain('scope "user"');
    expect(promptIndex).toContain('scope "project"');
    expect(promptIndex).toContain('_(empty — no memories saved yet)_');

    expect(await manager.getStore(coldWorkdir, { createIfMissing: false })).toBeNull();
    expect(await manager.runReview(coldWorkdir)).toEqual({ suggestions: 'No memories in this workdir yet.' });
    expect(await manager.listScopes()).toEqual([{ scopeKey: USER_MEMORY_SCOPE_KEY, kind: 'user', count: 0 }]);

    expect(existsSync(coldStorageDir)).toBe(false);
    expect(existsSync(userStorageDir)).toBe(false);

    await manager.write(coldWorkdir, record('project', 'first'));
    expect(existsSync(path.join(coldStorageDir, 'project_first.md'))).toBe(true);
    expect(existsSync(userStorageDir)).toBe(false);
  });

  it('evicts least-recently-used SQLite memory stores beyond maxOpenStores and closes their handles', async () => {
    const tracker = trackingSqlite();
    const bounded = new MakerMemoryManager({
      basePath: rootB,
      sqliteFactory: tracker.factory,
      agents: {},
      logger: noopLogger,
      initialEnabled: true,
      maxOpenStores: 2,
    });
    try {
      const dir1 = path.join(rootB, 'proj-1');
      const dir2 = path.join(rootB, 'proj-2');
      const dir3 = path.join(rootB, 'proj-3');
      await bounded.getStore(dir1);
      await bounded.getStore(dir2);
      expect(tracker.closes).toHaveLength(0);
      await bounded.getStore(dir1);
      await bounded.getStore(dir3);
      expect(tracker.closes).toHaveLength(1);
    } finally {
      bounded.dispose();
    }
  });
});
