import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';

import { migrateGhostLibrary, type LibraryMigrateDeps } from '../libraryMigrate.js';

const GHOST_ID = 'mivo-canvas';

describe('migrateGhostLibrary', () => {
  let tmp: string;
  let fromRoot: string;
  let candidate: string;
  let appliedBindings: string[];
  let copySqliteCalls: Array<{ from: string; to: string }>;
  let sqliteHealthy: (to: string) => Promise<boolean>;
  let diskFree: number | null;
  let deps: LibraryMigrateDeps;

  beforeEach(async () => {
    tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-library-migrate-'));
    fromRoot = path.join(tmp, 'owners', 'a', 'libraries', GHOST_ID);
    candidate = path.join(tmp, 'picked');
    await fs.promises.mkdir(path.join(fromRoot, 'canvases', 'c1'), { recursive: true });
    await fs.promises.writeFile(path.join(fromRoot, 'canvases', 'c1', 'a.png'), 'asset-bytes');
    await fs.promises.writeFile(path.join(fromRoot, 'canvases', 'c1', 'canvas.sqlite'), 'fake-sqlite');
    appliedBindings = [];
    copySqliteCalls = [];
    sqliteHealthy = async () => true;
    diskFree = 1024 ** 4;
    deps = {
      getFile: () => path.join(tmp, 'binding.json'),
      getManagedRoots: () => [path.join(tmp, 'managed')],
      getDefaultRoot: (id) => path.join(tmp, 'default', id),
      getDiskFreeBytes: async () => diskFree,
      checkSqliteHealthy: (to) => sqliteHealthy(to),
      copySqlite: async (from, to) => {
        copySqliteCalls.push({ from, to });
        await fs.promises.copyFile(from, to);
      },
    };
  });

  afterEach(async () => {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  });

  const run = (afterBinding = () => {}) =>
    migrateGhostLibrary({
      ghostId: GHOST_ID,
      fromRoot,
      candidate,
      deps,
      applyBinding: async (c) => {
        appliedBindings.push(c);
        afterBinding();
        return { ok: true };
      },
    });

  it('全链路:文件与 sqlite 各走各的复制路径,binding 切换,旧目录进 grace', async () => {
    const staging = '.cindy-library-publish-11111111-2222-3333-4444-555555555555.tmp';
    await fs.promises.writeFile(path.join(fromRoot, 'canvases', 'c1', staging), 'unpublished');
    const res = await run();
    if (!res.ok) throw new Error(res.message);
    expect(res.files).toBe(2);
    expect(fs.existsSync(path.join(candidate, GHOST_ID, 'canvases', 'c1', staging))).toBe(false);
    expect(appliedBindings).toEqual([candidate]);
    expect(await fs.promises.readFile(path.join(candidate, GHOST_ID, 'canvases', 'c1', 'a.png'), 'utf8')).toBe('asset-bytes');
    expect(copySqliteCalls).toHaveLength(1);
    const entries = await fs.promises.readdir(path.join(fromRoot, '..'));
    expect(entries.some((e) => e.startsWith(`${GHOST_ID}.migrated-`))).toBe(true);
    expect(fs.existsSync(fromRoot)).toBe(false);
  });

  it('copies SQLite through its backup without copying its WAL or shared memory files', async () => {
    const dir = path.join(fromRoot, 'canvases', 'c1');
    await fs.promises.writeFile(path.join(dir, 'canvas.sqlite-wal'), 'wal');
    await fs.promises.writeFile(path.join(dir, 'canvas.sqlite-shm'), 'shm');
    await fs.promises.writeFile(path.join(dir, 'canvas.sqlite-journal'), 'journal');
    await fs.promises.writeFile(path.join(dir, 'other.sqlite-wal'), 'ordinary file');
    deps.copySqlite = async (_from, to) => {
      await fs.promises.writeFile(to, 'backup with different size');
      await fs.promises.writeFile(`${to}-shm`, 'created by SQLite');
    };
    const res = await run();
    expect(res.ok).toBe(true);
    const dest = path.join(candidate, GHOST_ID, 'canvases', 'c1');
    expect(await fs.promises.readFile(path.join(dest, 'canvas.sqlite-shm'), 'utf8')).toBe('created by SQLite');
    expect(fs.existsSync(path.join(dest, 'canvas.sqlite-wal'))).toBe(false);
    expect(fs.existsSync(path.join(dest, 'canvas.sqlite-journal'))).toBe(false);
    expect(await fs.promises.readFile(path.join(dest, 'other.sqlite-wal'), 'utf8')).toBe('ordinary file');
  });

  it('preserves uppercase suffixes while filtering lowercase sidecars for uppercase SQLite extensions', async () => {
    const dir = path.join(fromRoot, 'canvases', 'c1');
    await fs.promises.writeFile(path.join(dir, 'upper.SQLITE'), 'fake-sqlite');
    await fs.promises.writeFile(path.join(dir, 'upper.SQLITE-wal'), 'sidecar');
    for (const suffix of ['WAL', 'SHM', 'JOURNAL']) {
      await fs.promises.writeFile(path.join(dir, `canvas.sqlite-${suffix}`), `ordinary ${suffix}`);
    }
    const res = await run();
    expect(res.ok).toBe(true);
    const dest = path.join(candidate, GHOST_ID, 'canvases', 'c1');
    expect(fs.existsSync(path.join(dest, 'upper.SQLITE-wal'))).toBe(false);
    for (const suffix of ['WAL', 'SHM', 'JOURNAL']) {
      expect(await fs.promises.readFile(path.join(dest, `canvas.sqlite-${suffix}`), 'utf8')).toBe(`ordinary ${suffix}`);
    }
  });

  it('round trips a real WAL database and preserves its committed rows', async () => {
    const dbPath = path.join(fromRoot, 'canvases', 'c1', 'canvas.sqlite');
    await fs.promises.rm(dbPath);
    const db = new Database(dbPath);
    try {
      db.pragma('journal_mode = WAL');
      db.exec("CREATE TABLE items (value TEXT); INSERT INTO items VALUES ('preserved')");
      expect(fs.existsSync(`${dbPath}-wal`)).toBe(true);
      deps.copySqlite = async (from, to) => {
        const source = new Database(from, { readonly: true });
        try { await source.backup(to); } finally { source.close(); }
        if (from === dbPath && db.open) db.close();
      };
      deps.checkSqliteHealthy = async (file) => {
        const copied = new Database(file, { readonly: true });
        try { return copied.pragma('quick_check', { simple: true }) === 'ok'; } finally { copied.close(); }
      };
      const first = await run();
      expect(first.ok).toBe(true);
      expect(fs.existsSync(fromRoot)).toBe(false);
      const migrated = path.join(candidate, GHOST_ID);
      const back = await migrateGhostLibrary({
        ghostId: GHOST_ID, fromRoot: migrated, candidate: path.dirname(fromRoot), deps,
        applyBinding: async () => ({ ok: true }),
      });
      expect(back.ok).toBe(true);
      const restored = new Database(dbPath, { readonly: true });
      try { expect(restored.prepare('SELECT value FROM items').all()).toEqual([{ value: 'preserved' }]); }
      finally { restored.close(); }
    } finally { if (db.open) db.close(); }
  });

  it('目标已存在同名目录 → precheck 拒,不动原位置', async () => {
    await fs.promises.mkdir(path.join(candidate, GHOST_ID), { recursive: true });
    const res = await run();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.phase).toBe('precheck');
      expect(appliedBindings).toEqual([]);
    }
    expect(fs.existsSync(path.join(fromRoot, 'canvases', 'c1', 'a.png'))).toBe(true);
  });

  it('keeps the committed binding and preserves the source when the cleanup lease expires', async () => {
    let current = true;
    deps.assertCurrent = () => { if (!current) throw new Error('lease expired'); };
    const warn = vi.fn();
    deps.log = { info: vi.fn(), warn };
    await expect(run(() => { current = false; })).resolves.toMatchObject({ ok: true, fromRoot });
    expect(appliedBindings).toEqual([candidate]);
    expect(warn).toHaveBeenCalledOnce();
    const relative = path.join('canvases', 'c1', 'a.png');
    expect(await fs.promises.readFile(path.join(fromRoot, relative), 'utf8')).toBe('asset-bytes');
    expect(await fs.promises.readFile(path.join(candidate, GHOST_ID, relative), 'utf8')).toBe('asset-bytes');
  });

  it('空间不足 → precheck 拒', async () => {
    diskFree = 1024;
    const res = await run();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.phase).toBe('precheck');
  });

  it('sqlite 完整性校验失败 → verifying 中止,binding 未切换,原位置原样', async () => {
    sqliteHealthy = async () => false;
    const res = await run();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.phase).toBe('verifying');
      expect(appliedBindings).toEqual([]);
    }
    expect(fs.existsSync(path.join(fromRoot, 'canvases', 'c1', 'canvas.sqlite'))).toBe(true);
  });

  it('目标位置为当前作品库目录自身(含尾部斜杠) → precheck 拒，原目录与位置记录完好且不产生 .migrated-*', async () => {
    for (const target of [fromRoot, `${fromRoot}${path.sep}`]) {
      candidate = target;
      const res = await run();
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.phase).toBe('precheck');
        expect(res.message).toContain('作品库');
      }
      expect(appliedBindings).toEqual([]);
      expect(fs.existsSync(path.join(fromRoot, 'canvases', 'c1', 'a.png'))).toBe(true);
      expect(fs.existsSync(path.join(fromRoot, GHOST_ID))).toBe(false);
      const siblings = await fs.promises.readdir(path.dirname(fromRoot));
      expect(siblings.some((entry) => entry.startsWith(`${GHOST_ID}.migrated-`))).toBe(false);
    }
  });

  it('目标目录展开后等于当前作品库目录(选中当前父目录) → precheck 拒，原目录与位置记录完好', async () => {
    candidate = path.dirname(fromRoot);
    const res = await run();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.phase).toBe('precheck');
    expect(appliedBindings).toEqual([]);
    expect(await fs.promises.readFile(path.join(fromRoot, 'canvases', 'c1', 'a.png'), 'utf8')).toBe('asset-bytes');
    const siblings = await fs.promises.readdir(path.dirname(fromRoot));
    expect(siblings.some((entry) => entry.startsWith(`${GHOST_ID}.migrated-`))).toBe(false);
  });

  it('目标位置为当前作品库内部已存在或尚未创建的子目录 → precheck 拒且不写入新目录，原目录完好', async () => {
    const existingSub = path.join(fromRoot, 'canvases');
    const missingSub = path.join(fromRoot, 'not-yet-created', 'deeper');
    for (const target of [existingSub, missingSub]) {
      candidate = target;
      const res = await run();
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.phase).toBe('precheck');
    }
    expect(appliedBindings).toEqual([]);
    expect(fs.existsSync(path.join(fromRoot, 'not-yet-created'))).toBe(false);
    expect(fs.existsSync(path.join(existingSub, GHOST_ID))).toBe(false);
    expect(await fs.promises.readFile(path.join(fromRoot, 'canvases', 'c1', 'a.png'), 'utf8')).toBe('asset-bytes');
    const siblings = await fs.promises.readdir(path.dirname(fromRoot));
    expect(siblings.some((entry) => entry.startsWith(`${GHOST_ID}.migrated-`))).toBe(false);
  });

  it('目标位置经符号链接指向当前作品库、其内部子目录或当前父目录 → precheck 拒，原目录完好', async () => {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const linkToRoot = path.join(tmp, 'link-to-root');
    const linkToSub = path.join(tmp, 'link-to-sub');
    const linkToParent = path.join(tmp, 'link-to-parent');
    await fs.promises.symlink(fromRoot, linkToRoot, linkType);
    await fs.promises.symlink(path.join(fromRoot, 'canvases'), linkToSub, linkType);
    await fs.promises.symlink(path.dirname(fromRoot), linkToParent, linkType);

    const targets = [
      linkToRoot,
      path.join(linkToRoot, 'nested-new'),
      linkToSub,
      path.join(linkToSub, 'nested-new'),
      linkToParent,
    ];
    for (const target of targets) {
      candidate = target;
      const res = await run();
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.phase).toBe('precheck');
    }
    expect(appliedBindings).toEqual([]);
    expect(fs.existsSync(path.join(fromRoot, 'nested-new'))).toBe(false);
    expect(fs.existsSync(path.join(fromRoot, 'canvases', 'nested-new'))).toBe(false);
    expect(await fs.promises.readFile(path.join(fromRoot, 'canvases', 'c1', 'a.png'), 'utf8')).toBe('asset-bytes');
    const siblings = await fs.promises.readdir(path.dirname(fromRoot));
    expect(siblings.some((entry) => entry.startsWith(`${GHOST_ID}.migrated-`))).toBe(false);
  });

  it('大小写不敏感文件系统下仅大小写不同的当前作品库路径及子目录 → precheck 拒', async () => {
    const upperRoot = path.join(path.dirname(fromRoot), GHOST_ID.toUpperCase());
    const caseInsensitive = fs.existsSync(upperRoot);
    if (!caseInsensitive) return;
    for (const target of [upperRoot, path.join(upperRoot, 'fresh-sub')]) {
      candidate = target;
      const res = await run();
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.phase).toBe('precheck');
    }
    expect(appliedBindings).toEqual([]);
    expect(fs.existsSync(path.join(fromRoot, 'fresh-sub'))).toBe(false);
  });

  it('边界对照:同级前缀相似目录 → 正常允许迁移，不误拦', async () => {
    candidate = `${fromRoot}-2`;
    const res = await run();
    if (!res.ok) throw new Error(res.message);
    expect(res.files).toBe(2);
    expect(appliedBindings).toEqual([candidate]);
    expect(await fs.promises.readFile(path.join(candidate, GHOST_ID, 'canvases', 'c1', 'a.png'), 'utf8')).toBe('asset-bytes');
    const siblings = await fs.promises.readdir(path.dirname(fromRoot));
    expect(siblings.some((entry) => entry.startsWith(`${GHOST_ID}.migrated-`))).toBe(true);
    expect(fs.existsSync(fromRoot)).toBe(false);
  });

  it('目标位置经符号链接配合 .. 穿越回受管目录或当前作品库(含已存在与未创建目标) → precheck 拒，原目录完好', async () => {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const managedRoot = path.join(tmp, 'managed');
    const managedSub = path.join(managedRoot, 'sub');
    const managedTarget = path.join(managedRoot, 'target');
    await fs.promises.mkdir(managedSub, { recursive: true });
    await fs.promises.mkdir(managedTarget, { recursive: true });

    const fromTarget = path.join(fromRoot, 'target');
    await fs.promises.mkdir(fromTarget, { recursive: true });

    const outsideDir = path.join(tmp, 'outside');
    await fs.promises.mkdir(path.join(outsideDir, 'target'), { recursive: true });
    const linkToManaged = path.join(outsideDir, 'link-managed');
    const linkToCurrent = path.join(outsideDir, 'link-current');
    await fs.promises.symlink(managedSub, linkToManaged, linkType);
    await fs.promises.symlink(path.join(fromRoot, 'canvases'), linkToCurrent, linkType);

    const resolvesDotDotThroughLink =
      (await fs.promises.realpath(`${linkToManaged}${path.sep}..`)).toLowerCase() ===
      (await fs.promises.realpath(managedRoot)).toLowerCase();

    const targets = [
      `${linkToManaged}${path.sep}..${path.sep}newdir`,
      `${linkToCurrent}${path.sep}..${path.sep}newdir`,
      ...(resolvesDotDotThroughLink
        ? [
          `${linkToManaged}${path.sep}..${path.sep}target`,
          `${linkToCurrent}${path.sep}..`,
          `${linkToCurrent}${path.sep}..${path.sep}target`,
          `${linkToCurrent}${path.sep}..${path.sep}..`,
        ]
        : []),
    ];

    for (const target of targets) {
      candidate = target;
      const res = await run();
      expect(res.ok, target).toBe(false);
      if (!res.ok) expect(res.phase, target).toBe('precheck');
    }
    expect(appliedBindings).toEqual([]);
    expect(fs.existsSync(path.join(managedRoot, 'newdir'))).toBe(false);
    expect(fs.existsSync(path.join(fromRoot, 'newdir'))).toBe(false);
    expect(await fs.promises.readFile(path.join(fromRoot, 'canvases', 'c1', 'a.png'), 'utf8')).toBe('asset-bytes');
    const siblings = await fs.promises.readdir(path.dirname(fromRoot));
    expect(siblings.some((entry) => entry.startsWith(`${GHOST_ID}.migrated-`))).toBe(false);
  });

  it('受管目录为符号链接别名且目标含链接/.. 落回受管目录时 → precheck 拒且不动原目录与受管目录；普通符号链接迁移正常', async () => {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const realManaged = path.join(tmp, 'real-managed');
    const managedAlias = path.join(tmp, 'user-data-alias');
    const managedNew = path.join(realManaged, 'new');
    const externalDir = path.join(tmp, 'external-dest');
    const externalSub = path.join(externalDir, 'sub');
    await fs.promises.mkdir(managedNew, { recursive: true });
    await fs.promises.mkdir(externalSub, { recursive: true });
    await fs.promises.symlink(realManaged, managedAlias, linkType);

    const linkInManaged = path.join(realManaged, 'link');
    await fs.promises.symlink(externalSub, linkInManaged, linkType);
    deps.getManagedRoots = () => [managedAlias];

    candidate = `${linkInManaged}${path.sep}..${path.sep}new`;
    const rejected = await run();
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.phase).toBe('precheck');
    expect(appliedBindings).toEqual([]);
    expect(fs.existsSync(path.join(managedNew, GHOST_ID))).toBe(false);
    expect(fs.existsSync(path.join(externalDir, 'new'))).toBe(false);
    expect(await fs.promises.readFile(path.join(fromRoot, 'canvases', 'c1', 'a.png'), 'utf8')).toBe('asset-bytes');
    const siblingsBefore = await fs.promises.readdir(path.dirname(fromRoot));
    expect(siblingsBefore.some((entry) => entry.startsWith(`${GHOST_ID}.migrated-`))).toBe(false);

    const normalLink = path.join(tmp, 'normal-dest-link');
    await fs.promises.symlink(externalSub, normalLink, linkType);
    candidate = normalLink;
    const okRes = await run();
    if (!okRes.ok) throw new Error(okRes.message);
    expect(appliedBindings).toEqual([normalLink]);
    expect(await fs.promises.readFile(path.join(externalSub, GHOST_ID, 'canvases', 'c1', 'a.png'), 'utf8')).toBe('asset-bytes');
  });
});
