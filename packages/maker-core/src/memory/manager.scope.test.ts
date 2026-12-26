import { existsSync, linkSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import DatabaseCtor from 'better-sqlite3';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MakerMemoryManager, MEMORY_STORAGE_MIGRATION_RECEIPT } from './manager.js';
import { loadMemoryContext } from './context.js';
import { buildBotMemoryScopeKey, memoryScopeDirName, USER_MEMORY_SCOPE_KEY } from './storage.js';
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
      const dir = path.join(rootA, 'maker-memory', memoryScopeDirName(scope));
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

  const record = (type: 'user' | 'project', name: string) => ({
    type, name, title: `title-${name}`, description: `about ${name}`, body: `body of ${name}`,
  });

  const headings = (index: string) => index.split('\n').filter((line) => line.startsWith('# '));

  beforeEach(() => {
    manager = createManager();
  });
  afterEach(() => {
    manager.dispose();
  });

  it('keeps colliding projects separate through cold reads, restart, search and reset', async () => {
    const a = path.join(rootB, 'app', 'server-tools');
    const b = path.join(rootB, 'app-server', 'tools');
    expect(memoryScopeDirName(a)).toBe(memoryScopeDirName(b));
    await manager.write(a, record('project', 'amberfinch'));
    const memoryRoot = path.join(rootA, 'maker-memory');
    const cold = await loadMemoryContext({ manager, scopeKey: b });
    expect(cold.index).not.toContain('amberfinch');
    expect(await manager.getStore(b, { createIfMissing: false })).toBeNull();
    expect(await readdir(memoryRoot)).toEqual([memoryScopeDirName(a)]);

    await manager.write(b, record('project', 'silverpine'));
    manager.dispose();
    manager = createManager();
    expect((await manager.listScopes()).filter(s => s.kind === 'project')).toEqual(expect.arrayContaining([
      { scopeKey: a, kind: 'project', count: 1 },
      { scopeKey: b, kind: 'project', count: 1 },
    ]));
    for (const [scopeKey, own, other] of [[a, 'amberfinch', 'silverpine'], [b, 'silverpine', 'amberfinch']] as const) {
      const { index } = await loadMemoryContext({ manager, scopeKey });
      expect(index).toContain(own);
      expect(index).not.toContain(other);
      const store = await manager.getStore(scopeKey);
      expect(await store.search(other)).toEqual([]);
      expect(await store.search(own)).toHaveLength(1);
    }
    await manager.resetWorkdir(b);
    expect(await manager.getPromptIndex(a)).toContain('amberfinch');
    expect(await manager.getPromptIndex(b)).not.toContain('silverpine');
    expect(await manager.resetAll()).toEqual({ removedCount: 2 });
    expect(await readdir(memoryRoot)).toEqual([]);
  });

  it.each([null, 'invalid', '{}'])('does not adopt existing records with missing or damaged owner metadata (%s)', async metadata => {
    await manager.write(WORKDIR, record('project', 'kept'));
    manager.dispose();
    const dir = memoryDirFor(rootA);
    const meta = path.join(dir, 'meta.json');
    if (metadata === null) await rm(meta);
    else await writeFile(meta, metadata);
    const before = await readFile(path.join(dir, 'fts.db'));
    manager = createManager();
    const other = path.resolve(path.sep, 'repo-workdir');
    expect(await manager.getStore(other, { createIfMissing: false })).toBeNull();
    await expect(manager.getStore(other)).rejects.toMatchObject({ code: 'invalid-scope' });
    await expect(manager.resetWorkdir(other)).rejects.toMatchObject({ code: 'invalid-scope' });
    expect(await readFile(path.join(dir, 'fts.db'))).toEqual(before);
    expect(await readFile(meta, 'utf8').catch(() => null)).toBe(metadata);
  });

  it('does not create a store on a cold read if another project claims the path during lookup', async () => {
    await manager.write(WORKDIR, record('project', 'first'));
    manager.dispose();
    const staged = path.join(rootA, 'staged');
    renameSync(memoryDirFor(rootA), staged);
    manager = createManager();
    const pending = manager.getStore(path.resolve(path.sep, 'repo-workdir'), { createIfMissing: false });
    renameSync(staged, memoryDirFor(rootA));
    expect(await pending).toBeNull();
    expect(await readdir(path.join(rootA, 'maker-memory'))).toEqual([SCOPE_DIR]);
    expect(await manager.getPromptIndex(WORKDIR)).toContain('title-first');
  });

  it('keeps a project listed if its own directory appears during a cold read', async () => {
    await manager.write(WORKDIR, record('project', 'first'));
    manager.dispose();
    const staged = path.join(rootA, 'staged');
    renameSync(memoryDirFor(rootA), staged);
    manager = createManager();
    const pending = manager.getStore(WORKDIR, { createIfMissing: false });
    renameSync(staged, memoryDirFor(rootA));
    expect(await pending).not.toBeNull();
    expect(await manager.listScopes()).toContainEqual({ scopeKey: WORKDIR, kind: 'project', count: 1 });
  });

  it('invalidates cached and retained stores after a reset reassigns the directory', async () => {
    const other = path.resolve(path.sep, 'repo-workdir');
    const peer = createManager();
    manager.dispose();
    manager = new MakerMemoryManager({
      basePath: rootA, sqliteFactory: () => new DatabaseCtor(':memory:'), agents: {}, logger: noopLogger, initialEnabled: true,
    });
    try {
      await manager.write(WORKDIR, record('project', 'first'));
      const retained = await manager.getStore(WORKDIR);
      expect(await peer.resetAll()).toEqual({ removedCount: 1 });
      await peer.write(other, record('project', 'second'));
      await expect(retained.list()).rejects.toMatchObject({ code: 'not-ready' });
      await expect(retained.write(record('project', 'stale'))).rejects.toMatchObject({ code: 'not-ready' });
      expect(await manager.getStore(WORKDIR, { createIfMissing: false })).toBeNull();
      await manager.write(WORKDIR, record('project', 'fresh'));
      expect(await manager.getPromptIndex(WORKDIR)).not.toContain('title-second');
      expect(await peer.getPromptIndex(other)).not.toContain('title-fresh');
    } finally {
      peer.dispose();
    }
  });

  it('does not treat a project directory ending in .md as a legacy root note', async () => {
    const other = path.join(rootB, 'notes.md');
    const root = path.parse(rootB).root;
    await manager.write(other, record('project', 'other'));
    await manager.write(root, record('project', 'top'));
    expect(await manager.getPromptIndex(root)).toContain('title-top');
    expect(await manager.getPromptIndex(other)).not.toContain('title-top');
  });

  it('does not merge a reassigned source after repository lookup', async () => {
    const resolver = await import('./scope-resolver.js');
    const repo = path.join(rootB, 'work');
    const child = path.join(repo, 'app');
    const other = path.join(rootB, 'work-app');
    await mkdir(path.join(repo, '.git'), { recursive: true });
    await mkdir(child);
    await manager.write(child, record('project', 'keep'));
    manager.dispose();
    manager = createManager();
    const source = path.join(rootA, 'maker-memory', memoryScopeDirName(child));
    const lookup = vi.spyOn(resolver, 'resolveMemoryScopeKey').mockImplementationOnce(async () => {
      await writeFile(path.join(source, 'meta.json'), JSON.stringify({ absPath: other }));
      return repo;
    });
    try {
      expect(await manager.getPromptIndex(repo)).not.toContain('title-keep');
      expect(lookup).toHaveBeenCalledWith(child);
      expect(await manager.listScopes()).toContainEqual({ scopeKey: other, kind: 'project', count: 1 });
    } finally {
      lookup.mockRestore();
    }
  });

  it('lists and clears legacy filesystem-root notes separately from a hyphen project', async () => {
    const root = path.parse(rootB).root;
    const peer = path.join(root, '-');
    const markdownProject = path.join(root, 'project_docs', 'notes.md');
    const directory = path.join(rootA, 'maker-memory', memoryScopeDirName(root));
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'meta.json'), JSON.stringify({ absPath: root }));
    await manager.write(root, record('project', 'first'));
    await manager.write(root, { ...record('project', 'summary'), type: 'digest' });
    await manager.write(peer, record('project', 'second'));
    await manager.write(markdownProject, record('project', 'third'));
    manager.dispose();
    manager = createManager();
    expect(await manager.listScopes()).toEqual(expect.arrayContaining([
      { scopeKey: root, kind: 'project', count: 1 },
      { scopeKey: peer, kind: 'project', count: 1 },
    ]));
    expect(await manager.resetDigests()).toEqual({ removedCount: 1 });
    expect(await manager.getPromptIndex(root)).not.toContain('title-second');
    expect(await manager.getPromptIndex(peer)).not.toContain('title-first');
    await manager.resetWorkdir(root);
    expect((await manager.listScopes()).map(entry => entry.scopeKey)).not.toContain(root);
    expect(await manager.getPromptIndex(markdownProject)).toContain('title-third');
    expect(await manager.resetAll()).toEqual({ removedCount: 3 });
    expect(await manager.getStore(root, { createIfMissing: false })).toBeNull();
    expect(await manager.getStore(peer, { createIfMissing: false })).toBeNull();
  });

  it.each([true, false])('keeps project folder memory usable with damaged legacy metadata (migration receipt: %s)', async receipt => {
    const scope = path.join(rootB, 'workspace');
    const target = path.join(scope, '.cindy', 'memory');
    const migrated = () => new MakerMemoryManager({
      basePath: rootA, sqliteFactory: trackingSqlite().factory, agents: {}, logger: noopLogger,
      initialEnabled: true, isIndependentScope: key => key === scope,
      resolveStorageDir: key => key === scope ? target : null,
    });
    await manager.write(scope, record('project', 'original'));
    manager.dispose();
    manager = migrated();
    await manager.write(scope, record('project', 'current'));
    manager.dispose();
    const meta = path.join(rootA, 'maker-memory', memoryScopeDirName(scope), 'meta.json');
    await writeFile(meta, '{}');
    const marker = path.join(target, MEMORY_STORAGE_MIGRATION_RECEIPT);
    if (!receipt) await rm(marker);
    manager = migrated();
    const store = await manager.getStore(scope, { createIfMissing: false });
    expect((await store?.list())?.map(note => note.filename).sort()).toEqual(['project_current.md', 'project_original.md']);
    expect(await readFile(meta, 'utf8')).toBe('{}');
    expect(existsSync(marker)).toBe(receipt);
  });

  it('clears digests for a closed legacy project while its colliding peer is open', async () => {
    const other = path.resolve(path.sep, 'repo-workdir');
    for (const project of [WORKDIR, other]) {
      await manager.write(project, { ...record('project', 'summary'), type: 'digest' });
      await manager.write(project, record('project', 'note'));
    }
    manager.dispose();
    manager = createManager();
    await manager.getStore(other);
    expect(await manager.resetDigests()).toEqual({ removedCount: 2 });
    expect(existsSync(path.join(memoryDirFor(rootA), 'digest_summary.md'))).toBe(false);
    expect(await manager.getPromptIndex(WORKDIR)).toContain('title-note');
  });

  it('isolates concurrent first writes from separate managers even with the same filename', async () => {
    const a = path.join(rootB, 'part-one');
    const b = path.join(rootB, 'part', 'one');
    const second = createManager();
    try {
      await Promise.all([manager.write(a, record('project', 'same')), second.write(b, {
        ...record('project', 'same'), body: 'second project',
      })]);
    } finally {
      second.dispose();
    }
    manager.dispose();
    manager = createManager();
    expect((await (await manager.getStore(a)).read('project_same.md')).body.trim()).toBe('body of same');
    expect((await (await manager.getStore(b)).read('project_same.md')).body.trim()).toBe('second project');
  });

  it.each(['list', 'store'])('merges old subdirectories into the correct colliding repository via %s', async entry => {
    const { execFileSync } = await import('node:child_process');
    const a = path.join(rootB, 'web-app');
    const b = path.join(rootB, 'web', 'app');
    const child = path.join(b, 'src');
    await mkdir(child, { recursive: true });
    await manager.write(a, record('project', 'keep'));
    await manager.write(child, record('project', 'legacy'));
    manager.dispose();
    execFileSync('git', ['init', '-q', b]);
    manager = createManager();
    if (entry === 'list') expect(await manager.listScopes()).toContainEqual({ kind: 'project', scopeKey: b, count: 1 });
    const target = await manager.getPromptIndex(b);
    expect(target).toContain('title-legacy');
    expect(target).not.toContain('title-keep');
    expect(await manager.getPromptIndex(a)).not.toContain('title-legacy');
  });

  async function seedAllThree(): Promise<void> {
    await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).write(record('user', 'tone'));
    await (await manager.getStore(WORKDIR)).write(record('project', 'arch'));
    await (await manager.getStore(BOT_SCOPE)).write(record('user', 'bot-habit'));
  }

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
    const canonicalDir = path.join(memoryRoot, memoryScopeDirName(project));
    const shard = await readFile(path.join(canonicalDir, 'project_current.md'), 'utf8');
    const aliases = [[project, ''].join(path.sep), [project, 'child', '..', '.'].join(path.sep)];
    for (const [number, alias] of aliases.entries()) {
      const oldDir = path.join(memoryRoot, memoryScopeDirName(alias));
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
        const oldDir = path.join(memoryRoot, memoryScopeDirName(alias));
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
