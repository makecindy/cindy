/**
 * MakerMemoryManager owner 作用域守卫 — issue #2341 修复的回归测试:
 *  - owner 缺失 (resolveBasePath → null) 必须 fail-closed 抛 memory:not-ready,
 *    绝不创建/写入 %TEMP% 式临时目录 (静默丢失根源);
 *  - ownerScopeKey 变化 (登录/登出/切账号) 必须关闭旧 store 池并重建到新根,
 *    杜绝旧 db 句柄与新 owner 数据混用;
 *  - 无 resolveBasePath/ownerScopeKey 的静态 basePath 宿主行为不变。
 *
 * 文件末尾另有一组「账号级与项目两份记忆」(docs/product-rules/cindy-memory.md §1/§2):
 * 任务启动时注入哪几份索引、「清空全部」的范围、伙伴记忆不设索引硬上限。
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import DatabaseCtor from 'better-sqlite3';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MakerMemoryManager } from './manager.js';
import { loadMemoryContext } from './context.js';
import { buildBotMemoryScopeKey, memoryScopeDirName, USER_MEMORY_SCOPE_KEY } from './storage.js';
import type { Logger } from '../interfaces/logger.js';

const noopLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => noopLogger,
};

const WORKDIR = 'D:/repo/workdir';
const SCOPE_DIR = memoryScopeDirName(WORKDIR); // Windows: 'D--repo-workdir'
const memoryDirFor = (root: string) => path.join(root, 'maker-memory', SCOPE_DIR);

// This file opens real better-sqlite3 databases and rebuilds FTS indexes. On
// Windows runners, Defender can make that synchronous file work exceed
// Vitest's default 5s timeout; keep the migration assertions unchanged while
// giving the test a bounded Windows allowance for sqlite setup.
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

/** 真 better-sqlite3, 并统计每个 open 的 db 的 close 次数 */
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
        return db; // better-sqlite3 声明 close(): this
      };
      return db;
    },
  };
}

describe('MakerMemoryManager · owner scope guard (#2341)', () => {
  // PR #10294 / discussion_r4559490483: existing native-edit coverage bypassed store
  // mutations. Minimal real-SQLite unit: search A, mutate its index, restore identical bytes;
  // the same open store must find A again (as after Git restore), without stale search hits.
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
  // Native project-file recall: startup must not create a store or inline its index; an external
  // same-name edit and deletion must be visible to the compatibility search (real SQLite, unit).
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
  // 测试价值:
  // - 生产入口与可观察结果: loadMemoryContext / MakerMemoryStore (nativeFileEdits) 在伙伴项目目录下读写自由命名 .md、保留手写 MEMORY.md 并向启动上下文注入有界核心记忆。
  // - Bug/规则依据: V2 伙伴记忆自由 Markdown + MEMORY.md 常驻入口重设计（不覆盖手写 MEMORY.md、不静默丢弃非 type_slug 文件或 >8KB 笔记）。
  // - 现有覆盖缺口: 原有测试只验证标准 user_drink.md 且断言 context.index 恒为空。
  // - 最小失败输入: 写入自由文件 notes.md (无 frontmatter, >8KB) 与手写 MEMORY.md 后打开 store 并检索。
  // - tier: unit (临时目录真实文件与内存 SQLite)。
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
      // Opening store must NOT overwrite authored MEMORY.md
      expect(await readFile(path.join(directory, 'MEMORY.md'), 'utf8')).toBe(coreText);
      const list = await store.list();
      expect(list.map((r) => r.filename)).toEqual(['notes.md']);
      expect(list[0].frontmatter.title).toBe('Release Notes');
      expect(list[0].freeform).toBe(true);
      expect(await store.search('Tuesday')).toHaveLength(1);

      // Update freeform file in place (>8KB allowed in project memory) without clobbering MEMORY.md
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
      // A normal project's sanitized path matches the legacy Bot name shape.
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
        // Reuse the directory under test: an extra project could be removed
        // before or after the ambiguous entry depending on filesystem order.
        const previouslyOpen = resetMethod === 'resetAll' ? await manager.getStore(scope) : null;
        for (const metadata of [null, '{broken', JSON.stringify({ absPath: buildBotMemoryScopeKey('wrong-bot') })]) {
          if (metadata === null) await rm(metaPath);
          else await writeFile(metaPath, metadata, 'utf8');
          await expect(manager[resetMethod]()).rejects.toThrow(/cannot determine memory scope/);
          expect(existsSync(path.join(dir, 'digest_summary.md'))).toBe(true);
          if (previouslyOpen) await expect(previouslyOpen.list()).rejects.toThrow(/memory was reset/);
        }
        // Recovering authoritative metadata restores the normal clear path.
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
      resolveBasePath: () => null, // 模拟 signed-out / 认证未落定
      ownerScopeKey: () => 'signed-out:none:0',
      sqliteFactory: sqlite.factory,
      agents: {},
      logger: noopLogger,
    });

    await expect(manager.getStore(WORKDIR)).rejects.toThrow(/memory:not-ready/);
    // 止血: 不得落盘 — 连 maker-memory 根目录都不该出现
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
    expect(store1).toBe(store2); // 同 scope 复用池内实例
    expect(sqlite.closes).toHaveLength(0); // 不应触发关闭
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

    // 首次 getStore → rootA 建库
    const storeA = await manager.getStore(WORKDIR);
    await storeA.write({
      type: 'project', name: 'note', title: 'A', description: 'desc', body: 'content-A',
    });
    expect(existsSync(memoryDirFor(rootA))).toBe(true);

    // owner 就绪/切换: root 与 scope 同时变化
    currentRoot = rootB;
    currentScope = 'cloud:abc:2';
    const storeB = await manager.getStore(WORKDIR);

    // 旧 store 的 db 已关闭, 新 store 指向新根且看不到旧数据
    expect(sqlite.closes.length).toBeGreaterThan(0);
    expect(storeB).not.toBe(storeA);
    expect((await storeB.list()).length).toBe(0);
    expect(existsSync(memoryDirFor(rootB))).toBe(true);

    // 再写一条 → 落在新根 (验证没有写回旧 owner 的库)
    await storeB.write({
      type: 'project', name: 'note-b', title: 'B', description: 'desc', body: 'content-B',
    });
    expect(existsSync(path.join(memoryDirFor(rootA), 'project_note.md'))).toBe(true);
    expect(existsSync(path.join(memoryDirFor(rootB), 'project_note-b.md'))).toBe(true);
    manager.dispose();
  });

  // 评审 (Codex P1): 账号级和项目两份索引分两次打开, 中间切账号不能拼出两个账号的记忆。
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
      // 账号级索引已读完, 打开项目 store 之前切换: 这一次打开会重新绑定到新账号。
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

  // ── 异步竞态 (review #2388 P1) ──────────────────────────────────────────

  it('getStore 异步 init 期间 owner 切换 → 抛 not-ready 且旧 store 不入池', async () => {
    let currentRoot = rootA;
    let currentScope = 'cloud:old:1';
    const sqlite = trackingSqlite();
    const manager = new MakerMemoryManager({
      basePath: rootA,
      resolveBasePath: () => currentRoot,
      ownerScopeKey: () => currentScope,
      sqliteFactory: (filePath) => {
        // 模拟「初始化 await 窗口内 owner commit」: factory 在 mkdir 后、
        // store.init 前被调用, 此时切换 scope/root 等效于窗口期切换账号。
        currentRoot = rootB;
        currentScope = 'cloud:new:2';
        return sqlite.factory(filePath);
      },
      agents: {},
      logger: noopLogger,
    });

    // 旧 owner 的 getStore 必须 fail-closed, 不得把旧 root store 提交入池
    await expect(manager.getStore(WORKDIR)).rejects.toThrow(/memory:not-ready/);

    // 当前 scope 已是 new/rootB: 后续 getStore 建在新根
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

    // 旧 owner 在 rootA 写入一条 memory
    const storeA = await manager.getStore(WORKDIR);
    await storeA.write({
      type: 'project', name: 'keep', title: 'A', description: 'desc', body: 'content-A',
    });
    expect(existsSync(path.join(memoryDirFor(rootA), 'project_keep.md'))).toBe(true);

    // 切换 owner → resetAll 入口 ensureOwnerScope 换根到 rootB, 只扫 rootB (空)
    currentRoot = rootB;
    currentScope = 'cloud:new:2';
    const result = await manager.resetAll();
    expect(result.removedCount).toBe(0);
    // rootA (旧 owner) 数据完好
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

    // 旧 owner 在 rootA 写入一条 digest + 一条 curated
    const storeA = await manager.getStore(WORKDIR);
    await storeA.write({
      type: 'digest', name: 'pi-drop', title: 'D', description: 'digest', body: 'summary',
    });
    await storeA.write({
      type: 'project', name: 'keep', title: 'K', description: 'curated', body: 'content-K',
    });
    expect(existsSync(path.join(memoryDirFor(rootA), 'digest_pi-drop.md'))).toBe(true);

    // 切换 owner → resetDigests 入口换根到 rootB (空), 不扫旧根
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
    expect(s1).toBe(s2); // 池内单实例
    // 后完成的那次打开了多余 db, 发现池中已有实例后必须关闭 (不泄漏句柄)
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
    // 调用方拿到裸 store 后, owner 切换发生在 write 之前 — mutation 前置守卫拦截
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
    // session 启动路径: getStore().getIndex() 直接拼 prompt, 边界窗口不得注入旧 owner 索引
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
      reloadEnabled: () => enabledForOwner, // desktop: 按新 owner 根读 settings
      initialEnabled: true,
      sqliteFactory: sqlite.factory,
      agents: {},
      logger: noopLogger,
    });
    // owner A: enabled → 正常拿到 store
    const storeA = await manager.getStore(WORKDIR);
    expect(storeA).toBeDefined();
    // 切到关闭 maker memory 的 owner B: 调用方可能已持过期 enabled=true 快照,
    // getStore 必须 fail-closed, 不得打开 B 的 store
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
    // 打开 store 被拒 (disabled) — 正常工具/会话路径
    await expect(manager.getStore(WORKDIR)).rejects.toThrow(/memory:not-ready/);
    // 清理路径仍允许: 用户关闭 memory 后要能删掉已有记忆
    const viaManager = await manager.resetAll();
    expect(viaManager.removedCount).toBe(0);
    const viaWorkdir = await manager.resetWorkdir(WORKDIR);
    expect(viaWorkdir.removedCount).toBe(0);
    manager.dispose();
  });

  it('isEnabled 读取前同步 scope, 不残留旧 owner flag (review Codex 11th P1)', async () => {
    let currentScope = 'cloud:disabled:1'; // owner A: maker:false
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
    // 冷启动: owner 未就绪时 isEnabled 读的是初始值 (false) — withStore 会短路
    expect(manager.isEnabled()).toBe(false);
    // owner B 就绪且 maker:true: 无需任何 getStore, isEnabled 必须刷新
    currentScope = 'cloud:enabled:2';
    enabledForOwner = true;
    expect(manager.isEnabled()).toBe(true);
    // 反向: 切回 disabled owner, 再次同步
    currentScope = 'cloud:disabled:3';
    enabledForOwner = false;
    expect(manager.isEnabled()).toBe(false);
    manager.dispose();
  });

  // Windows runner 上 SQLite 文件关闭后，Defender 仍可能短暂占用目录；这个用例
  // 覆盖真实磁盘删除与重建，采用独立的 I/O 预算，避免拖宽整个 suite 的默认超时。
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

    // resetAll: 开头关闭入口池 (避免 fs.rm EBUSY) + 并发拒绝 → 删除全部目录
    const result = await manager.resetAll();
    expect(result.removedCount).toBeGreaterThan(0);
    expect(existsSync(memoryDirFor(rootA))).toBe(false);

    // 再次 getStore: 池已清空 → 全新 store + 目录重建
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
    // resetAll 完整执行 → 旧 store 的 db 已被 closeAllStores 关闭
    await manager.resetAll();
    // 调用方持有的旧世代 store: 读/搜均 fail-closed 抛 not-ready,
    // 不得访问已关句柄抛裸 database is closed
    await expect(store.list()).rejects.toThrow(/memory:not-ready/);
    await expect(store.search('a')).rejects.toThrow(/memory:not-ready/);
    await expect(store.getIndex()).rejects.toThrow(/memory:not-ready/);
    manager.dispose();
  });

  // Teammate memory v3 (Greptile P1/P2 fixes, unit): freeform updates preserve unknown YAML fields,
  // sync H1 title edits on heading-only notes, and runReview truncates even a single >48 KB record.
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

    // Exercise first-entry truncation with the 54 KB note as the only record.
    // Once the edit fixtures exist, equal filesystem mtimes can make the note an older entry.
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

/**
 * 账号级与项目两份记忆 (docs/product-rules/cindy-memory.md §1/§2)。
 *
 * 入口是 agent 启动会话时调的 `getPromptIndex(scopeKey)` 与设置页的 `resetAll()`。
 * 保护的规则: 普通任务两份索引都注入且账号级在前; 一次性对话目录只用账号级, 不为它
 * 建项目记忆; 旧式伙伴记忆 (`bot:`) 只读自己那份; 伙伴的项目与普通项目一样带账号级那一份
 * (§9);「清空全部」连账号级一起清; 伙伴记忆不设索引硬上限。
 */
describe('MakerMemoryManager · 账号级与项目两份记忆', () => {
  const BOT_SCOPE = buildBotMemoryScopeKey('bot-a');
  const DIALOGUE_DIR = path.join(path.sep, 'dialogues', 'one-off');
  let manager: MakerMemoryManager;

  /** 宿主接线与 desktop 一致: 伙伴是独立作用域, 一次性对话目录不属于任何项目。 */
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

  /** 每份索引的标题行; 标题里带着 memory 工具的 scope 取值, 模型靠它知道往哪一份写。 */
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

  it('普通任务: 账号级索引在前、项目索引在后, 各带自己的 scope 标题, 不含伙伴记忆', async () => {
    await seedAllThree();
    // 经三种引擎启动时共用的入口取: 它拿到的必须是两份索引, 不是只有项目那一份。
    const { index } = await loadMemoryContext({ manager, scopeKey: WORKDIR });

    const [userHeading, projectHeading, ...rest] = headings(index);
    expect(rest).toEqual([]);
    expect(userHeading).toContain('scope "user"');
    expect(projectHeading).toContain('scope "project"');
    // 每条记忆落在自己那份的标题之下。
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
    // 对话里别人也能说话的任务 (cindy-memory.md §7): 索引里的标题和摘要不能交给访客。
    await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).write(record('user', 'home-address'));
    await (await manager.getStore(WORKDIR)).write(record('project', 'arch'));

    const index = await manager.getPromptIndex(WORKDIR, { withholdUser: true });

    expect(index).not.toContain('home-address');
    expect(index).toContain('scope "user"');
    expect(index).toContain('memory_list');
    expect(index).toContain('[project_arch.md]');
    // 一次性对话只有账号级一份: 提示词里只剩说明。
    const dialogue = await manager.getPromptIndex(DIALOGUE_DIR, { withholdUser: true });
    expect(dialogue).not.toContain('home-address');
    expect(dialogue).toContain('memory_list');
    // 伙伴只有自己那一份, 不受影响。
    await (await manager.getStore(BOT_SCOPE)).write(record('user', 'bot-habit'));
    expect(await manager.getPromptIndex(BOT_SCOPE, { withholdUser: true })).toContain('[user_bot-habit.md]');
  });

  // 伙伴的项目 (cindy-memory.md §9, 2026-11-19 裁决: 伙伴就是一个项目)。入口是三种引擎启动时共用的
  // loadMemoryContext 与渠道用的 getPromptIndex。此前这类项目只有自己那一份, 提示词里没有账号级记忆。
  // 最小失败输入: 记忆放在项目文件夹里的独立作用域。真 SQLite, unit。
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

      // 在另一台电脑上运行: 只用随启动带来的账号级快照。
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

    // 账号级目录 + 一个项目目录。
    expect(await manager.resetAll()).toEqual({ removedCount: 2 });
    expect(existsSync(path.join(rootA, 'user-memory'))).toBe(false);
    expect(await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).list()).toEqual([]);
  });

  it('索引硬上限只管 Cindy 记忆: 同一配置下项目写入被拒, 伙伴写入照常', async () => {
    // 伙伴有自己的整理流程和导入入口, 硬上限会让一次导入中途被拒。
    manager.dispose();
    manager = createManager({ hardIndexBytes: 1 });

    await expect((await manager.getStore(WORKDIR)).write(record('project', 'arch')))
      .rejects.toThrow(/memory:index-too-large/);
    const written = await (await manager.getStore(BOT_SCOPE)).write(record('user', 'bot-habit'));
    expect(written.ok).toBe(true);
  });

  it('升级前记在一次性对话目录名下的记忆并入账号级, 之后不再作为项目列出', async () => {
    // 这类任务现在只读写账号级记忆; 不并入的话旧版本记下的内容再也读不到
    // (cindy-memory.md §1「存量数据迁移」)。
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
    // 再开一次不产生副本。
    manager.dispose();
    manager = createManager();
    expect((await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).list()).map((r) => r.filename))
      .toEqual(['project_from-dialogue.md']);
  });

  it('同名分片的后缀 -2…-99 都被占用时继续找空名, 不丢分片也不提前写回执', async () => {
    // 旧版本在许多对话目录里各存过一份同名分片时, 并入要给每一份找到名字;
    // 悄悄跳过并写回执, 这份记忆就既不在账号级里、也不再被列出。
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
    // 普通文件夹按目录各存一份。并入的话, 在主目录开过任务的人, 所有已删除项目的
    // 记忆都会涌进主目录那一份。仓库内已删除子目录的并入见 git-integration 测试。
    const gone = path.join(WORKDIR, 'deleted-project');
    await (await manager.getStore(gone)).write(record('project', 'old'));
    manager.dispose();
    manager = createManager();

    expect(await (await manager.getStore(WORKDIR)).list()).toEqual([]);
    expect((await manager.listScopes()).map((s) => s.scopeKey)).toContain(gone);
  });

  it('索引已到硬上限时仍能合并: 来源马上被删, 不按「先写结果」那一刻的大小拒绝', async () => {
    // 合并是先写结果再删来源; 硬上限若按中间态算, 超限的库连整理都做不了,
    // 而拒绝写入时给模型的指引正是「先合并」(cindy-memory.md §2)。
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

  it('Windows 路径大小写不同时仍把旧子目录记忆并入仓库根', async () => {
    const { execFileSync } = await import('node:child_process');
    const repoBase = await mkdtemp(path.join(tmpdir(), 'cindy-win-case-'));
    const upperRepo = path.join(repoBase, 'RepoCase');
    const lowerRepo = path.join(repoBase, 'repocase');
    const subDir = path.join(upperRepo, 'sub');
    await mkdir(subDir, { recursive: true });
    execFileSync('git', ['init', '-q', upperRepo]);
    // 在区分大小写的 Linux 文件系统上建一条不同大小写的软链, 模拟 Windows 上按不同大小写打开同一仓库
    if (!existsSync(lowerRepo)) {
      const { symlink } = await import('node:fs/promises');
      await symlink(upperRepo, lowerRepo);
    }

    const legacy = createManager();
    await (await legacy.getStore(subDir)).write(record('project', 'from-upper-sub'));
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

    // 首次写入才真正建目录并落盘
    await manager.write(coldWorkdir, record('project', 'first'));
    expect(existsSync(path.join(coldStorageDir, 'project_first.md'))).toBe(true);
    expect(existsSync(userStorageDir)).toBe(false);
  });
});
