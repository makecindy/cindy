import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import DatabaseCtor from 'better-sqlite3';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MakerMemoryManager } from './manager.js';
import { loadMemoryContext } from './context.js';
import { buildBotMemoryScopeKey, memoryScopeDirName } from './storage.js';
import type { Logger } from '../interfaces/logger.js';

const noopLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => noopLogger,
};

const WORKDIR = 'D:/repo/workdir';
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
    } finally { manager.dispose(); }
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
      const ctx = await loadMemoryContext({ manager, scopeKey: workdir });
      expect(ctx.index).toBe(coreText);
      expect(factory).not.toHaveBeenCalled();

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
      const projectScope = path.join(path.sep, 'bot', 'proj', '0123456789abcdef');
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
      const deps = {
        basePath: rootA, sqliteFactory: trackingSqlite().factory,
        ownerScopeKey: () => 'cloud:abc:1',
        agents: {}, logger: noopLogger, initialEnabled: true,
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
      const dir = path.join(rootA, 'maker-memory', memoryScopeDirName(scope));
      const metaPath = path.join(dir, 'meta.json');
      const originalMeta = await readFile(metaPath, 'utf8');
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
