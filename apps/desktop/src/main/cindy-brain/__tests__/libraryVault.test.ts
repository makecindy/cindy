import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import {
  LibraryVault,
  libraryOrphanStateFile,
  readBoundedSettingsFile,
  readBoundedSettingsFileStrict,
  readLibraryOverviewCold,
  readEffectiveLibraryOrphaned,
  readEffectiveLibraryOrphanedStrict,
  validateLibraryRelPath,
  DEFAULT_LIBRARY_LIMITS,
  type LibraryVaultDeps,
  type LibraryLimits,
  type LibraryFileIdentity,
  type LibraryReadHandle,
} from '../libraryVault.js';
import { initCustomLibraryTree, openExistingCustomLibrary, parseExistingStdout, PROVABLE_STAGING_NAME } from '../libraryDirFd.js';
import { relocateLibraryMetaOwner } from '../libraryBinding.js';

const nativeReplace = vi.hoisted(() => vi.fn<(source: string, destination: string) => Promise<void>>());
vi.mock('../../windowsAtomicRename.js', () => ({ atomicReplaceWindowsDirectoryEntry: nativeReplace }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const { promises } = await import('node:fs');
  return { ...actual, rename: (...args: Parameters<typeof actual.rename>) => promises.rename(...args) };
});

const sha256Of = (s: string): string => createHash('sha256').update(s).digest('hex');

describe('validateLibraryRelPath(路径纪律)', () => {
  it('放行画布深度路径,拒穿越/绝对/反斜杠/隐藏段/保留名/尾点/超深/超长', () => {
    expect(validateLibraryRelPath('canvases/c1/assets/objects/ab/abc123.png')).toBeNull();
    expect(validateLibraryRelPath('a.txt')).toBeNull();
    expect(validateLibraryRelPath(Array.from({ length: 32 }, (_v, i) => `d${i}`).join('/'))).toBeNull();
    expect(validateLibraryRelPath('../escape.txt')).not.toBeNull();
    expect(validateLibraryRelPath('a/../b.txt')).not.toBeNull();
    expect(validateLibraryRelPath('/abs/path.txt')).not.toBeNull();
    expect(validateLibraryRelPath('a\\b.txt')).not.toBeNull();
    expect(validateLibraryRelPath('.cindy-library/meta.json')).not.toBeNull();
    expect(validateLibraryRelPath('dir/.env')).not.toBeNull();
    expect(validateLibraryRelPath('NUL.txt')).not.toBeNull();
    expect(validateLibraryRelPath('logs/con')).not.toBeNull();
    expect(validateLibraryRelPath('report./a.txt')).not.toBeNull();
    expect(validateLibraryRelPath('a.txt.')).not.toBeNull();
    expect(validateLibraryRelPath(Array.from({ length: 33 }, (_v, i) => `d${i}`).join('/'))).not.toBeNull();
    expect(validateLibraryRelPath(`a/${'x'.repeat(600)}.txt`)).not.toBeNull();
    expect(validateLibraryRelPath('')).not.toBeNull();
    expect(validateLibraryRelPath(undefined)).not.toBeNull();
  });
});

describe('LibraryVault', () => {
  let tmpRoot: string;
  let libraryRoot: string;
  let diskFree: number | null = 1024 ** 4;
  let limitsOverride: Partial<LibraryLimits> = {};

  const makeVault = (over: Partial<LibraryVaultDeps> = {}): LibraryVault => {
    const deps: LibraryVaultDeps = {
      rootDir: () => libraryRoot,
      ghostId: 'test-ghost',
      getDiskFreeBytes: async () => diskFree,
      locationKind: 'default',
      limits: limitsOverride,
      ...over,
    };
    return new LibraryVault(deps);
  };

  const identityStub = (
    size: number,
    isFile = true,
    ino = 1,
    dev = 1,
  ): LibraryFileIdentity => ({
    size: BigInt(size),
    isFile: () => isFile,
    ino: BigInt(ino),
    dev: BigInt(dev),
  });

  const fakeReadHandle = (opts: {
    statSize: number;
    isFile?: boolean;
    data?: Buffer;
    ino?: number;
    dev?: number;
    readSpy?: () => void;
  }): LibraryReadHandle => {
    const data = opts.data ?? Buffer.alloc(opts.statSize);
    return {
      stat: async () => identityStub(opts.statSize, opts.isFile ?? true, opts.ino ?? 1, opts.dev ?? 1),
      read: async (buffer, offset, length, position) => {
        opts.readSpy?.();
        const bytesRead = data.copy(buffer, offset, position, position + length);
        return { bytesRead };
      },
      close: async () => undefined,
    };
  };

  beforeEach(async () => {
    tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-library-vault-'));
    libraryRoot = path.join(tmpRoot, 'libraries', 'test-ghost');
    diskFree = 1024 ** 4;
    limitsOverride = {};
  });

  afterEach(async () => {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  });

  describe('open / status / meta', () => {
    it('imports unknown-length Host streams atomically and aborts stale/oversize streams', async () => {
      const vault = makeVault({ limits: { streamMaxTotalBytes: 5 } });
      await vault.open();
      const progress: number[] = [];
      async function* source() { yield Buffer.from('ab'); yield Buffer.from('c'); }
      expect(await vault.importStream({ path: 'input.txt', source: source(), assertCurrent: () => {}, onProgress: n => progress.push(n) }))
        .toMatchObject({ ok: true, bytes: 3 });
      expect(progress).toEqual([2, 3]);
      expect(await fs.promises.readFile(path.join(libraryRoot, 'input.txt'), 'utf8')).toBe('abc');
      async function* oversized() { yield Buffer.from('abcdef'); }
      expect(await vault.importStream({ path: 'large.txt', source: oversized(), assertCurrent: () => {} })).toMatchObject({ ok: false, errorCode: 'TOO_LARGE' });
      let current = true;
      async function* revoked() { yield Buffer.from('a'); current = false; yield Buffer.from('b'); }
      await expect(vault.importStream({ path: 'stale.txt', source: revoked(), assertCurrent: () => { if (!current) throw new Error('revoked'); } })).rejects.toThrow('revoked');
      await expect(fs.promises.stat(path.join(libraryRoot, 'stale.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.promises.readdir(path.join(libraryRoot, '.cindy-library', 'tmp'))).toEqual([]);
    });
    it.each(['importStream', 'writeCommit'] as const)('publishes %s through a sibling-only Windows replacement', async entry => {
      const vault = makeVault();
      await vault.open();
      expect(await vault.write({ path: 'docs/input.txt', content: 'previous' })).toMatchObject({ ok: true });
      const target = path.join(libraryRoot, 'docs', 'input.txt');
      expect((await fs.promises.stat(path.join(libraryRoot, '.cindy-library', 'tmp'))).dev)
        .toBe((await fs.promises.stat(path.dirname(target))).dev);
      const rename = fs.promises.rename.bind(fs.promises);
      nativeReplace.mockImplementation(async (source, destination) => {
        if (source === destination || path.dirname(source) !== path.dirname(destination))
          throw new Error('source and destination must be distinct siblings');
        await rename(source, destination);
      });
      const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
        if (destination === target) throw Object.assign(new Error('cannot overwrite'), { code: entry === 'importStream' ? 'EPERM' : 'EEXIST' });
        await rename(source, destination);
      });
      try {
        async function* source() { yield Buffer.from('new'); }
        let result;
        if (entry === 'importStream') result = await vault.importStream({ path: 'docs/input.txt', source: source(), assertCurrent: () => {} });
        else {
          const begin = await vault.writeBegin({ path: 'docs/input.txt', totalBytes: 3 });
          if (!begin.ok) throw new Error(begin.message);
          await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: 'new' });
          result = await vault.writeCommit({ streamId: begin.streamId });
        }
        expect(nativeReplace).toHaveBeenCalledOnce();
        expect(result).toMatchObject({ ok: true, bytes: 3, sha256: sha256Of('new') });
        expect(await fs.promises.readFile(target, 'utf8')).toBe('new');
        expect(await fs.promises.readdir(path.dirname(target))).toEqual(['input.txt']);
        expect(await fs.promises.readdir(path.join(libraryRoot, '.cindy-library', 'tmp'))).toEqual([]);
      } finally {
        platform.mockRestore();
        renameSpy.mockRestore();
        nativeReplace.mockReset();
      }
    });
    it.each(['publish-error', 'cancel-after-move', 'cross-device'] as const)('cleans both staging locations on %s', async mode => {
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'docs/input.txt', content: 'previous' });
      const target = path.join(libraryRoot, 'docs', 'input.txt');
      const rename = fs.promises.rename.bind(fs.promises);
      let current = true;
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
        if (mode === 'publish-error' && destination === target) throw new Error('publication failed');
        const isMove = String(source).endsWith('.stream');
        if (mode === 'cross-device' && isMove) throw Object.assign(new Error('different volume'), { code: 'EXDEV' });
        await rename(source, destination);
        if (mode === 'cancel-after-move' && isMove) current = false;
      });
      try {
        async function* source() { yield Buffer.from('new'); }
        const result = await vault.importStream({ path: 'docs/input.txt', source: source(), assertCurrent: () => {
          if (!current) throw new Error('cancelled');
        } });
        expect(result).toMatchObject({ ok: false });
        expect(await fs.promises.readFile(target, 'utf8')).toBe('previous');
        expect(await fs.promises.readdir(path.dirname(target))).toEqual(['input.txt']);
        expect(await fs.promises.readdir(path.join(libraryRoot, '.cindy-library', 'tmp'))).toEqual([]);
        expect(vault.pendingStreamReservationBytes()).toBe(0);
      } finally { renameSpy.mockRestore(); }
    });
    it('keeps sibling staging out of lists and reconciled/deleted user usage', async () => {
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'docs/input.txt', content: 'new' });
      await vault.write({ path: 'keep.txt', content: 'keep' });
      await fs.promises.writeFile(path.join(libraryRoot, 'docs', '.cindy-library-publish-11111111-2222-3333-4444-555555555555.tmp'), 'staged');
      for (const recursive of [false, true]) {
        const list = await vault.list({ path: 'docs', recursive });
        if (!list.ok) throw new Error(list.message);
        expect(list.entries.map(e => e.path)).toEqual(['docs/input.txt']);
      }
      expect(await vault.reconcileUsage()).toMatchObject({ ok: true, files: 2, bytes: 7 });
      expect(await vault.delete({ path: 'docs', recursive: true })).toMatchObject({ ok: true });
      expect(await vault.status()).toMatchObject({ ok: true, fileCount: 1, usedBytes: 4 });
    });
    it('does not open a default library whose persisted owner differs from the plugin', async () => {
      const previous = makeVault({ ghostId: 'other-plugin' });
      expect(await previous.open()).toMatchObject({ ok: true, state: 'ready' });
      await fs.promises.writeFile(path.join(libraryRoot, 'keep.txt'), 'private');
      const current = makeVault();
      expect(await current.open()).toMatchObject({ ok: true, state: 'unavailable', reason: 'corrupt' });
      expect(await fs.promises.readFile(path.join(libraryRoot, 'keep.txt'), 'utf8')).toBe('private');
    });

    it('opens a physically relocated library after its owner meta is migrated', async () => {
      const original = path.join(tmpRoot, 'libraries', 'hello');
      const previous = makeVault({ rootDir: () => original, ghostId: 'hello' });
      expect(await previous.open()).toMatchObject({ ok: true, state: 'ready' });
      await fs.promises.writeFile(path.join(original, 'keep.txt'), 'org');
      const destination = path.join(tmpRoot, 'libraries', '_ns__acme__hello');
      await fs.promises.rename(original, destination);
      expect(await relocateLibraryMetaOwner(destination, 'hello', '_ns__acme__hello')).toBe(true);
      const current = makeVault({ rootDir: () => destination, ghostId: '_ns__acme__hello' });
      expect(await current.open()).toMatchObject({ ok: true, state: 'ready' });
      expect(await fs.promises.readFile(path.join(destination, 'keep.txt'), 'utf8')).toBe('org');
    });

    it('does not open a custom library whose persisted owner differs from the plugin', async () => {
      const parent = path.join(tmpRoot, 'picked-owner');
      const custom = path.join(parent, 'test-ghost');
      await fs.promises.mkdir(parent, { recursive: true });
      const previous = makeVault({ rootDir: () => custom, ghostId: 'other-plugin' });
      expect(await previous.open()).toMatchObject({ ok: true, state: 'ready' });
      const metaFile = path.join(custom, '.cindy-library', 'meta.json');
      const persistedMeta = await fs.promises.readFile(metaFile, 'utf8');
      const keepFile = path.join(custom, 'keep.txt');
      await fs.promises.writeFile(keepFile, 'private');
      const openExistingCustom = vi.fn(async () => ({
        ok: true as const,
        meta: JSON.parse(await fs.promises.readFile(metaFile, 'utf8')),
        usage: null,
      }));
      const current = makeVault({ rootDir: () => custom, locationKind: 'custom', openExistingCustom });
      expect(await current.open()).toMatchObject({ ok: true, state: 'unavailable', reason: 'binding-moved' });
      expect(openExistingCustom).toHaveBeenCalledOnce();
      expect(await fs.promises.readFile(metaFile, 'utf8')).toBe(persistedMeta);
      expect(await fs.promises.readFile(keepFile, 'utf8')).toBe('private');
    });

    it('open 建骨架并写 meta;重复 open 幂等', async () => {
      const vault = makeVault();
      const first = await vault.open();
      expect(first.ok).toBe(true);
      if (first.ok) expect(first.state).toBe('ready');
      const metaRaw = JSON.parse(await fs.promises.readFile(path.join(libraryRoot, '.cindy-library', 'meta.json'), 'utf8'));
      expect(metaRaw.ghostId).toBe('test-ghost');
      expect(metaRaw.version).toBe(1);
      const again = await vault.open();
      expect(again.ok).toBe(true);
      const stat = await fs.promises.stat(path.join(libraryRoot, '.cindy-library', 'tmp'));
      expect(stat.isDirectory()).toBe(true);
    });

    it('custom 已建过(allowCustomInit=false)且新 vault: ghost 子目录 MISSING 不得空库重建', async () => {
      const parent = path.join(tmpRoot, 'picked-no-init');
      const custom = path.join(parent, 'mivo-canvas');
      await fs.promises.mkdir(parent, { recursive: true });
      const openExistingCustom = vi.fn(async () => ({ ok: false as const, code: 'MISSING' as const }));
      const initCustomTree = vi.fn(async () => ({ ok: false as const, code: 'UNSUPPORTED' as const }));
      const vault = makeVault({
        rootDir: () => custom,
        locationKind: 'custom',
        allowCustomInit: false,
        openExistingCustom,
        initCustomTree,
      });
      const missing = await vault.open();
      expect(missing).toMatchObject({ ok: true, state: 'unavailable', reason: 'disk-missing' });
      expect(openExistingCustom).toHaveBeenCalledOnce();
      expect(initCustomTree).not.toHaveBeenCalled();
      expect(fs.existsSync(custom)).toBe(false);
      expect(fs.existsSync(path.join(custom, '.cindy-library', 'meta.json'))).toBe(false);
    });

    it('custom 已 open 后 ghost 子目录消失: 再 open 报 disk-missing 且不重建空库', async () => {
      const parent = path.join(tmpRoot, 'picked-ghost-gone');
      const custom = path.join(parent, 'mivo-canvas');
      const seed = makeVault({ rootDir: () => custom });
      expect(await seed.open()).toMatchObject({ ok: true, state: 'ready' });
      await fs.promises.writeFile(path.join(custom, 'keep.txt'), 'keep-me');
      const metaFile = path.join(custom, '.cindy-library', 'meta.json');
      const openExistingCustom = vi.fn(async () => {
        try {
          return { ok: true as const, meta: JSON.parse(await fs.promises.readFile(metaFile, 'utf8')), usage: null };
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          return { ok: false as const, code: 'MISSING' as const };
        }
      });
      const initCustomTree = vi.fn(async () => ({ ok: false as const, code: 'IO' as const }));
      const vault = makeVault({ rootDir: () => custom, locationKind: 'custom', openExistingCustom, initCustomTree });
      expect(await vault.open()).toMatchObject({ ok: true, state: 'ready' });
      await fs.promises.rename(custom, `${custom}.parked`);
      const missing = await vault.open();
      expect(missing).toMatchObject({ ok: true, state: 'unavailable', reason: 'disk-missing' });
      expect(openExistingCustom).toHaveBeenCalledTimes(2);
      expect(initCustomTree).not.toHaveBeenCalled();
      expect(fs.existsSync(custom)).toBe(false);
      expect(fs.existsSync(path.join(parent, 'mivo-canvas', '.cindy-library', 'meta.json'))).toBe(false);
      expect(fs.existsSync(path.join(`${custom}.parked`, 'keep.txt'))).toBe(true);
    });
    it('custom 用户父目录消失: open 报 disk-missing 且不重建空库; keep 仍在 rename 走的目录', async () => {
      const parent = path.join(tmpRoot, 'picked');
      const custom = path.join(parent, 'mivo-canvas');
      const seed = makeVault({ rootDir: () => custom });
      expect(await seed.open()).toMatchObject({ ok: true, state: 'ready' });
      await fs.promises.writeFile(path.join(custom, 'keep.txt'), 'keep-me');
      const metaFile = path.join(custom, '.cindy-library', 'meta.json');
      const openExistingCustom = vi.fn(async () => ({
        ok: true as const,
        meta: JSON.parse(await fs.promises.readFile(metaFile, 'utf8')),
        usage: null,
      }));
      const initCustomTree = vi.fn(async () => ({ ok: false as const, code: 'IO' as const }));
      const first = makeVault({
        rootDir: () => custom,
        locationKind: 'custom',
        openExistingCustom,
        initCustomTree,
      });
      const opened = await first.open();
      expect(opened).toMatchObject({ ok: true, state: 'ready' });
      await fs.promises.rename(parent, `${parent}.parked`);
      const second = makeVault({ rootDir: () => custom, locationKind: 'custom' });
      const missing = await second.open();
      expect(missing).toMatchObject({ ok: true, state: 'unavailable', reason: 'disk-missing' });
      expect(fs.existsSync(parent)).toBe(false);
      expect(fs.existsSync(custom)).toBe(false);
      expect(fs.existsSync(path.join(`${parent}.parked`, 'mivo-canvas', 'keep.txt'))).toBe(true);
      expect(openExistingCustom).toHaveBeenCalledOnce();
      expect(initCustomTree).not.toHaveBeenCalled();
    });

    it('custom 最后一次 inspect 后、骨架 mkdir 前父目录被移走:不得 recursive 重建空库', async () => {
      const parent = path.join(tmpRoot, 'picked-411');
      const custom = path.join(parent, 'mivo-canvas');
      await fs.promises.mkdir(custom, { recursive: true });
      await fs.promises.writeFile(path.join(custom, 'keep.txt'), 'keep-me');
      const parentStat = await fs.promises.lstat(parent);
      const grant = {
        realPathAtGrant: await fs.promises.realpath(parent),
        identity: { dev: parentStat.dev, ino: parentStat.ino },
      };
      const first = makeVault({ rootDir: () => custom, locationKind: 'custom', customParentGrant: grant });
      expect(await first.open()).toMatchObject({ ok: true, state: 'ready' });
      const parked = `${parent}.parked`;
      let injected = false;
      const raced = makeVault({
        rootDir: () => custom,
        locationKind: 'custom',
        customParentGrant: grant,
        openExistingCustom: async (req) => {
          if (!injected) {
            injected = true;
            if (fs.existsSync(parent)) await fs.promises.rename(parent, parked);
          }
          return openExistingCustomLibrary(req);
        },
      });
      const missing = await raced.open();
      expect(injected).toBe(true);
      expect(missing).toMatchObject({ ok: true, state: 'unavailable', reason: 'disk-missing' });
      expect(fs.existsSync(parent)).toBe(false);
      expect(fs.existsSync(path.join(custom, '.cindy-library', 'meta.json'))).toBe(false);
      expect(fs.existsSync(path.join(parked, 'mivo-canvas', 'keep.txt'))).toBe(true);
    });

    it('最后一次成功 inspect 后、mkdir(root) 前换成同路径新 inode:不得在替换目录创建/写 meta', async () => {
      if (process.platform === 'win32') return;
      const parent = path.join(tmpRoot, 'picked-379');
      const custom = path.join(parent, 'mivo-canvas');
      await fs.promises.mkdir(custom, { recursive: true });
      await fs.promises.writeFile(path.join(custom, 'keep.txt'), 'keep-me');
      const parentStat = await fs.promises.lstat(parent);
      const grant = {
        realPathAtGrant: await fs.promises.realpath(parent),
        identity: { dev: parentStat.dev, ino: parentStat.ino },
      };
      const first = makeVault({ rootDir: () => custom, locationKind: 'custom', customParentGrant: grant });
      expect(await first.open()).toMatchObject({ ok: true, state: 'ready' });
      const parked = `${parent}.parked`;
      let injected = false;
      const raced = makeVault({
        rootDir: () => custom,
        locationKind: 'custom',
        customParentGrant: grant,
        openExistingCustom: async (req) => {
          if (!injected) {
            injected = true;
            if (fs.existsSync(parent)) await fs.promises.rename(parent, parked);
            await fs.promises.mkdir(parent);
          }
          return openExistingCustomLibrary(req);
        },
      });
      const opened = await raced.open();
      expect(injected).toBe(true);
      expect(opened).toMatchObject({ ok: true, state: 'unavailable', reason: 'binding-moved' });
      expect(fs.existsSync(custom)).toBe(false);
      expect(fs.existsSync(path.join(custom, '.cindy-library', 'meta.json'))).toBe(false);
      expect(fs.existsSync(path.join(parked, 'mivo-canvas', 'keep.txt'))).toBe(true);
    });

    it('D: initCustomLibraryTree 后 sweep readdir 换根不得写 replacement usage.json', async () => {
      if (process.platform === 'win32') return;
      const parent = path.join(tmpRoot, 'picked-D');
      const custom = path.join(parent, 'mivo-canvas');
      await fs.promises.mkdir(parent);
      const parentStat = await fs.promises.lstat(parent);
      const grant = {
        realPathAtGrant: await fs.promises.realpath(parent),
        identity: { dev: parentStat.dev, ino: parentStat.ino },
      };
      const parked = `${parent}.parked`;
      let afterInit = false;
      let swapped = false;
      const origReaddir = fs.promises.readdir.bind(fs.promises);
      const origRename = fs.promises.rename.bind(fs.promises);
      const origMkdir = fs.promises.mkdir.bind(fs.promises);
      const origWriteFile = fs.promises.writeFile.bind(fs.promises);
      const readdirSpy = vi.spyOn(fs.promises, 'readdir').mockImplementation(async (target, options) => {
        const dest = String(target);
        if (afterInit && !swapped && dest.includes(`${path.sep}mivo-canvas${path.sep}.cindy-library${path.sep}tmp`)) {
          swapped = true;
          if (fs.existsSync(parent)) await origRename(parent, parked);
          await origMkdir(parent);
          await origMkdir(custom);
          await origMkdir(path.join(custom, '.cindy-library'));
          await origMkdir(path.join(custom, '.cindy-library', 'tmp'));
          await origWriteFile(path.join(custom, '.cindy-library', 'meta.json'), JSON.stringify({
            version: 1, ghostId: 'mivo-canvas', createdAt: 1,
          }));
          await origWriteFile(path.join(custom, 'user-keep.txt'), 'user');
          await origWriteFile(path.join(custom, '.cindy-library', 'tmp', 'old.tmp'), 'stale');
        }
        return origReaddir(target, options);
      });
      const vault = makeVault({
        rootDir: () => custom,
        locationKind: 'custom',
        customParentGrant: grant,
        ghostId: 'mivo-canvas',
        initCustomTree: async (req) => {
          const r = await initCustomLibraryTree(req);
          afterInit = true;
          return r;
        },
      });
      const opened = await vault.open();
      readdirSpy.mockRestore();
      expect(opened.ok).toBe(true);
      expect(fs.existsSync(path.join(custom, '.cindy-library', 'usage.json'))).toBe(false);
      if (swapped) {
        expect(fs.existsSync(path.join(custom, 'user-keep.txt'))).toBe(true);
        expect(opened).toMatchObject({ state: 'unavailable' });
      } else {
        expect(opened).toMatchObject({ state: 'ready' });
        expect(fs.existsSync(path.join(parent, 'mivo-canvas', '.cindy-library', 'usage.json'))).toBe(false);
      }
    });

    it('已有 custom 再 open 走 existing,不调用 create helper', async () => {
      const parent = path.join(tmpRoot, 'picked-exist');
      const custom = path.join(parent, 'mivo-canvas');
      await fs.promises.mkdir(custom, { recursive: true });
      const parentStat = await fs.promises.lstat(parent);
      const grant = {
        realPathAtGrant: await fs.promises.realpath(parent),
        identity: { dev: parentStat.dev, ino: parentStat.ino },
      };
      const first = makeVault({
        rootDir: () => custom, locationKind: 'custom', customParentGrant: grant, ghostId: 'mivo-canvas',
      });
      expect(await first.open()).toMatchObject({ ok: true, state: 'ready' });
      const init = vi.fn(async () => ({ ok: false as const, code: 'UNSUPPORTED' as const }));
      const second = makeVault({
        rootDir: () => custom, locationKind: 'custom', customParentGrant: grant, ghostId: 'mivo-canvas',
        initCustomTree: init,
      });
      expect(await second.open()).toMatchObject({ ok: true, state: 'ready' });
      expect(init).not.toHaveBeenCalled();
    });

    it('existing UNSUPPORTED 且无完整结构: permission 且不 mkdir', async () => {
      const parent = path.join(tmpRoot, 'picked-win');
      await fs.promises.mkdir(parent);
      const custom = path.join(parent, 'mivo-canvas');
      const parentStat = await fs.promises.lstat(parent);
      const grant = {
        realPathAtGrant: await fs.promises.realpath(parent),
        identity: { dev: parentStat.dev, ino: parentStat.ino },
      };
      const vault = makeVault({
        rootDir: () => custom, locationKind: 'custom', customParentGrant: grant, ghostId: 'mivo-canvas',
        openExistingCustom: async () => ({ ok: false as const, code: 'UNSUPPORTED' as const }),
        initCustomTree: async () => ({ ok: false as const, code: 'UNSUPPORTED' as const }),
      });
      const opened = await vault.open();
      expect(opened).toMatchObject({ ok: true, state: 'unavailable', reason: 'permission' });
      expect(fs.existsSync(custom)).toBe(false);
    });

    it('custom 正常收尾后直接复用用量，不重扫作品树', async () => {
      const parent = path.join(tmpRoot, 'picked-ledger');
      const custom = path.join(parent, 'mivo-canvas');
      await fs.promises.mkdir(custom, { recursive: true });
      const parentStat = await fs.promises.lstat(parent);
      const grant = {
        realPathAtGrant: await fs.promises.realpath(parent),
        identity: { dev: parentStat.dev, ino: parentStat.ino },
      };
      const first = makeVault({
        rootDir: () => custom, locationKind: 'custom', customParentGrant: grant, ghostId: 'mivo-canvas',
      });
      expect(await first.open()).toMatchObject({ ok: true, state: 'ready' });
      expect(await first.write({ path: 'keep.txt', content: 'abcdef' })).toMatchObject({ ok: true });
      await first.invalidate();
      const second = makeVault({
        rootDir: () => custom, locationKind: 'custom', customParentGrant: grant, ghostId: 'mivo-canvas',
        limits: { usageScanFuse: 0 },
      });
      const opened = await second.open();
      expect(opened).toMatchObject({ ok: true, state: 'ready', usedBytes: 6, fileCount: 1 });
    });

    it('existing-open payload: pretty 与 compact 合法 meta 都读, malformed 仍 CORRUPT', () => {
      const compact = 'OK\n{"version":1,"ghostId":"mivo-canvas","createdAt":1}\n{"files":2,"bytes":10,"updatedAt":1,"mutations":0}';
      const prettyMeta = JSON.stringify({ version: 1, ghostId: 'mivo-canvas', createdAt: 1 }, null, 2);
      const prettyUsage = JSON.stringify({ files: 2, bytes: 10, updatedAt: 1, mutations: 0 }, null, 2);
      const pretty = `OK\n${prettyMeta}\n${prettyUsage}`;
      expect(parseExistingStdout(compact)).toMatchObject({
        ok: true, meta: { version: 1, ghostId: 'mivo-canvas', createdAt: 1 }, usage: { files: 2, bytes: 10 },
      });
      expect(parseExistingStdout(pretty)).toMatchObject({
        ok: true, meta: { version: 1, ghostId: 'mivo-canvas', createdAt: 1 }, usage: { files: 2, bytes: 10 },
      });
      expect(parseExistingStdout('OK\n{"version":1,"ghostId":"mivo-canvas","createdAt":1}')).toMatchObject({
        ok: true, usage: null,
      });
      expect(parseExistingStdout('OK\n{not json')).toMatchObject({ ok: false, code: 'CORRUPT' });
      expect(parseExistingStdout('OK\n{"version":2,"ghostId":"mivo-canvas","createdAt":1}')).toMatchObject({ ok: false, code: 'CORRUPT' });
      expect(parseExistingStdout('OK\n{"version":1,"ghostId":"mivo-canvas","createdAt":1}\n{nope')).toMatchObject({ ok: false, code: 'CORRUPT' });
      expect(parseExistingStdout('MISSING')).toMatchObject({ ok: false, code: 'MISSING' });
    });

    it('pretty-printed 落盘 meta 再 open 仍 ready,不降校验', async () => {
      const parent = path.join(tmpRoot, 'picked-pretty');
      const custom = path.join(parent, 'mivo-canvas');
      await fs.promises.mkdir(custom, { recursive: true });
      const parentStat = await fs.promises.lstat(parent);
      const grant = {
        realPathAtGrant: await fs.promises.realpath(parent),
        identity: { dev: parentStat.dev, ino: parentStat.ino },
      };
      const first = makeVault({
        rootDir: () => custom, locationKind: 'custom', customParentGrant: grant, ghostId: 'mivo-canvas',
      });
      expect(await first.open()).toMatchObject({ ok: true, state: 'ready' });
      const metaPath = path.join(custom, '.cindy-library', 'meta.json');
      const compact = JSON.parse(await fs.promises.readFile(metaPath, 'utf8'));
      await fs.promises.writeFile(metaPath, JSON.stringify(compact, null, 2));
      const second = makeVault({
        rootDir: () => custom, locationKind: 'custom', customParentGrant: grant, ghostId: 'mivo-canvas',
      });
      expect(await second.open()).toMatchObject({ ok: true, state: 'ready' });
      await fs.promises.writeFile(metaPath, '{not json');
      const third = makeVault({
        rootDir: () => custom, locationKind: 'custom', customParentGrant: grant, ghostId: 'mivo-canvas',
      });
      expect(await third.open()).toMatchObject({ ok: true, state: 'unavailable', reason: 'corrupt' });
    });

    it('可证 staging 名只匹配 uuid.tmp/stream,不匹配 old.tmp 或原件', () => {
      expect(PROVABLE_STAGING_NAME.test('25ae5922-06f7-46dd-99f1-6d914d53af33.tmp')).toBe(true);
      expect(PROVABLE_STAGING_NAME.test('25ae5922-06f7-46dd-99f1-6d914d53af33.stream')).toBe(true);
      expect(PROVABLE_STAGING_NAME.test('old.tmp')).toBe(false);
      expect(PROVABLE_STAGING_NAME.test('keep.txt')).toBe(false);
      expect(PROVABLE_STAGING_NAME.test('meta.json')).toBe(false);
    });

    it('Windows 新建 custom 走稳定 parent handle 首建 ready', async () => {
      if (process.platform !== 'win32') return;
      const parent = path.join(tmpRoot, 'picked-win-new');
      await fs.promises.mkdir(parent);
      const custom = path.join(parent, 'mivo-canvas');
      const parentStat = await fs.promises.lstat(parent);
      const grant = {
        realPathAtGrant: await fs.promises.realpath(parent),
        identity: { dev: parentStat.dev, ino: parentStat.ino },
      };
      const vault = makeVault({
        rootDir: () => custom, locationKind: 'custom', customParentGrant: grant, ghostId: 'mivo-canvas',
      });
      const opened = await vault.open();
      expect(opened).toMatchObject({ ok: true, state: 'ready' });
      expect(fs.existsSync(path.join(custom, '.cindy-library', 'meta.json'))).toBe(true);
    });

    it('default 缺失根仍可首次创建', async () => {
      const missing = path.join(tmpRoot, 'brand-new-default', 'ghost');
      const vault = makeVault({ rootDir: () => missing, locationKind: 'default' });
      const opened = await vault.open();
      expect(opened).toMatchObject({ ok: true, state: 'ready' });
      expect(fs.existsSync(path.join(missing, '.cindy-library', 'meta.json'))).toBe(true);
    });

    it('meta 损坏 → unavailable(corrupt),绝不静默重建空库', async () => {
      await fs.promises.mkdir(path.join(libraryRoot, '.cindy-library'), { recursive: true });
      await fs.promises.writeFile(path.join(libraryRoot, '.cindy-library', 'meta.json'), '{not json');
      const vault = makeVault();
      const res = await vault.open();
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.state).toBe('unavailable');
        expect(res.reason).toBe('corrupt');
      }
      const raw = await fs.promises.readFile(path.join(libraryRoot, '.cindy-library', 'meta.json'), 'utf8');
      expect(raw).toBe('{not json');
    });

    it('用量账本缺失时 open 全量重扫', async () => {
      await fs.promises.mkdir(path.join(libraryRoot, 'canvases', 'c1'), { recursive: true });
      await fs.promises.writeFile(path.join(libraryRoot, 'canvases', 'c1', 'a.png'), 'hello');
      const vault = makeVault();
      const res = await vault.open();
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.fileCount).toBe(1);
      const st = await vault.status();
      if (st.ok) expect(st.usedBytes).toBe(Buffer.byteLength('hello'));
    });

    it.each(['success', 'rename failure', 'identity mismatch', '64-bit identity mismatch'] as const)('preserves atomic write guarantees on %s', async (outcome) => {
      const vault = makeVault();
      await expect(vault.open()).resolves.toMatchObject({ ok: true });
      const target = path.join(vault.getRootDir(), 'one.txt');
      await fs.promises.writeFile(target, 'before');
      const calls: string[] = [];
      const open = fs.promises.open;
      const rename = fs.promises.rename;
      const lstat = fs.promises.lstat;
      const unlink = fs.promises.unlink;
      const highIno = 1n << 54n;
      const opened = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (args[1] === 'wx') {
          calls.push('create');
          const sync = handle.sync.bind(handle);
          vi.spyOn(handle, 'sync').mockImplementation(async () => {
            calls.push('sync');
            await sync();
          });
          if (outcome === '64-bit identity mismatch') {
            const stat = handle.stat.bind(handle);
            vi.spyOn(handle, 'stat').mockImplementation((async (...statArgs: Parameters<typeof stat>) => {
              const stats = await stat(...statArgs);
              return Object.assign(stats, {
                ino: typeof stats.ino === 'bigint' ? highIno : Number(highIno),
              });
            }) as typeof stat);
          }
        }
        return handle;
      });
      const renamed = vi.spyOn(fs.promises, 'rename').mockImplementation(async (...args) => {
        calls.push('rename');
        if (outcome === 'rename failure') throw Object.assign(new Error('rename failed'), { code: 'EIO' });
        await rename(...args);
      });
      const inspected = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (...args: Parameters<typeof lstat>) => {
        const stats = await lstat(...args);
        if (args[0] === target && calls.at(-1) === 'rename') {
          calls.push('verify');
          if (outcome === 'identity mismatch') {
            return Object.assign(stats, {
              ino: typeof stats.ino === 'bigint' ? stats.ino + 1n : stats.ino + 1,
            });
          }
          if (outcome === '64-bit identity mismatch') {
            return Object.assign(stats, {
              ino: typeof stats.ino === 'bigint' ? highIno + 1n : Number(highIno + 1n),
            });
          }
        }
        return stats;
      }) as typeof lstat);
      const unlinked = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (...args) => {
        calls.push('unlink');
        await unlink(...args);
      });
      try {
        const result = await vault.write({ path: 'one.txt', content: 'after' });
        if (outcome === 'success') {
          expect(result).toMatchObject({ ok: true, bytes: 5 });
          expect(calls).toEqual(['create', 'sync', 'rename', 'verify']);
        } else {
          expect(result).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
          expect(calls).toEqual(outcome === 'rename failure'
            ? ['create', 'sync', 'rename', 'unlink']
            : ['create', 'sync', 'rename', 'verify', 'unlink']);
        }
        expect(await fs.promises.readFile(target, 'utf8')).toBe(outcome === 'rename failure' ? 'before' : 'after');
        expect(await fs.promises.readdir(path.join(vault.getRootDir(), '.cindy-library', 'tmp'))).toEqual([]);
      } finally {
        opened.mockRestore();
        renamed.mockRestore();
        inspected.mockRestore();
        unlinked.mockRestore();
      }
    });

    it('24 次作品写入只同步作品本身，凑满一批才写账本', async () => {
      const vault = makeVault();
      await vault.open();
      const realOpen = fs.promises.open;
      const syncs = vi.fn();
      const opened = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
        const handle = await realOpen(...args);
        if (args[1] === 'wx') {
          const sync = handle.sync.bind(handle);
          vi.spyOn(handle, 'sync').mockImplementation(async () => {
            syncs();
            await sync();
          });
        }
        return handle;
      });
      try {
        const ledger = path.join(libraryRoot, '.cindy-library', 'usage.json');
        for (let index = 0; index < 24; index += 1) {
          const target = `asset-${index}.txt`;
          expect(await vault.write({ path: target, content: 'abc' })).toEqual({
            ok: true, path: target, bytes: 3, sha256: sha256Of('abc'),
          });
        }
        expect(syncs).toHaveBeenCalledTimes(24);
        expect(fs.existsSync(ledger)).toBe(false);
        for (let index = 24; index < 32; index += 1) {
          expect(await vault.write({ path: `asset-${index}.txt`, content: 'abc' })).toMatchObject({ ok: true });
        }
        expect(syncs).toHaveBeenCalledTimes(32);
        expect(JSON.parse(await fs.promises.readFile(ledger, 'utf8'))).toMatchObject({ files: 32, bytes: 96, checkpoint: 'dirty' });
        await vault.invalidate();
        expect(syncs).toHaveBeenCalledTimes(33);
      } finally {
        opened.mockRestore();
      }
    });

    it('重开先消费正常收尾标记，下一次异常退出后不复用陈旧账本', async () => {
      const first = makeVault();
      await first.open();
      await first.write({ path: 'first.txt', content: 'one' });
      await first.invalidate();

      const next = makeVault();
      const readdir = vi.spyOn(fs.promises, 'readdir');
      try {
        expect(await next.open()).toMatchObject({ ok: true, state: 'ready', fileCount: 1, usedBytes: 3 });
        expect(readdir.mock.calls.some(([dir]) => dir === libraryRoot)).toBe(false);
        expect(await next.write({ path: 'second.txt', content: 'next' })).toMatchObject({ ok: true });
        expect(await next.open()).toMatchObject({ ok: true, state: 'ready', fileCount: 2, usedBytes: 7 });
        expect(readdir.mock.calls.some(([dir]) => dir === libraryRoot)).toBe(false);
        expect(await makeVault().open()).toMatchObject({ ok: true, state: 'ready', fileCount: 2, usedBytes: 7 });
        expect(readdir.mock.calls.some(([dir]) => dir === libraryRoot)).toBe(true);
      } finally {
        readdir.mockRestore();
      }
    });

    it('重扫超限时不发布半截计数，清理后同一会话重开恢复写入', async () => {
      const first = makeVault();
      await first.open();
      await first.write({ path: 'first.txt', content: 'one' });
      await first.write({ path: 'second.txt', content: 'two' });
      const ledger = path.join(libraryRoot, '.cindy-library', 'usage.json');
      const stale = JSON.stringify({ files: 1, bytes: 3, updatedAt: 1, mutations: 1, checkpoint: 'dirty' });
      await fs.promises.writeFile(ledger, stale);

      const tight = makeVault({ limits: { usageScanFuse: 1 } });
      expect(await tight.open()).toMatchObject({ ok: true, state: 'readonly', reason: 'usage-scan-limit' });
      expect(await tight.read({ path: 'first.txt' })).toMatchObject({ ok: true, content: 'one' });
      expect(await tight.write({ path: 'third.txt', content: 'three' })).toMatchObject({
        ok: false, errorCode: 'LIBRARY_UNAVAILABLE',
      });
      await tight.invalidate();
      expect(await fs.promises.readFile(ledger, 'utf8')).toBe(stale);
      const reopened = makeVault({ limits: { usageScanFuse: 1 } });
      expect(await reopened.open()).toMatchObject({ ok: true, state: 'readonly' });
      expect(await reopened.delete({ path: 'first.txt' })).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
      await fs.promises.unlink(path.join(libraryRoot, 'second.txt'));
      expect(await reopened.open()).toMatchObject({ ok: true, state: 'ready', fileCount: 1, usedBytes: 3 });
      expect(await reopened.write({ path: 'first.txt', content: 'updated' })).toMatchObject({ ok: true });
    });

    it('收尾核对绕过 Vault 的文件变化，保持流提交、改名和删除回执', async () => {
      const vault = makeVault();
      await vault.open();
      const stream = await vault.writeBegin({ path: 'stream.txt', totalBytes: 3 });
      if (!stream.ok) throw new Error(stream.message);
      await vault.writeChunk({ streamId: stream.streamId, seq: 1, content: 'abc' });
      expect(await vault.writeCommit({ streamId: stream.streamId })).toEqual({
        ok: true, path: 'stream.txt', bytes: 3, sha256: sha256Of('abc'),
      });
      expect(await vault.rename({ from: 'stream.txt', to: 'renamed.txt' })).toEqual({
        ok: true, from: 'stream.txt', to: 'renamed.txt',
      });
      expect(await vault.delete({ path: 'renamed.txt' })).toEqual({ ok: true, path: 'renamed.txt', existed: true });
      const db = path.join(libraryRoot, 'external.sqlite');
      expect(await vault.prepareExternalMutation(db)).toBeNull();
      await fs.promises.writeFile(db, 'database');
      await fs.promises.writeFile(db + '-wal', 'journal');
      expect(await vault.delete({ path: 'external.sqlite-wal' })).toMatchObject({ ok: true, existed: true });
      await vault.invalidate();
      expect(await makeVault({ limits: { usageScanFuse: 0 } }).open()).toMatchObject({
        ok: true, state: 'ready', fileCount: 1, usedBytes: 8,
      });
    });

    it('从目录别名访问的数据库只从用量扣减一次', async () => {
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'data/db.sqlite', content: 'database' });
      await vault.write({ path: 'keep.txt', content: 'yes' });
      await fs.promises.symlink(path.join(libraryRoot, 'data'), path.join(libraryRoot, 'alias'),
        process.platform === 'win32' ? 'junction' : 'dir');

      const database = await vault.resolveDbTarget('alias/db.sqlite');
      if (!database) throw new Error('库内目录别名应正常解析');
      expect(await vault.prepareExternalMutation(database)).toBeNull();
      expect(await vault.delete({ path: 'data', recursive: true })).toMatchObject({ ok: true, existed: true });
      await vault.invalidate();
      expect(await makeVault({ limits: { usageScanFuse: 0 } }).open()).toMatchObject({
        ok: true, state: 'ready', fileCount: 1, usedBytes: 3,
      });
    });

    it('SQLite 用量按卷的大小写规则归并文件名', async () => {
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'db.sqlite', content: 'database' });
      await vault.write({ path: 'keep.txt', content: 'yes' });
      const aliases = fs.existsSync(path.join(libraryRoot, 'DB.sqlite'));
      if (!aliases) await vault.write({ path: 'DB.sqlite', content: 'separate' });
      const database = await vault.resolveDbTarget('DB.sqlite');
      if (!database) throw new Error('无法定位数据库');
      expect(await vault.prepareExternalMutation(database)).toBeNull();
      expect(await vault.delete({ path: 'db.sqlite' })).toMatchObject({ ok: true, existed: true });
      const pending = await vault.resolveDbTarget('FUTURE.sqlite');
      if (!pending) throw new Error('无法定位待创建的数据库');
      expect(await vault.prepareExternalMutation(pending)).toBeNull();
      expect(await vault.write({ path: 'future.sqlite', content: 'future' })).toMatchObject({ ok: true });
      await vault.invalidate();
      expect(await makeVault({ limits: { usageScanFuse: 0 } }).open()).toMatchObject({
        ok: true, state: 'ready', fileCount: aliases ? 2 : 3, usedBytes: aliases ? 9 : 17,
      });
    });

    it('悬空目录别名不能登记 SQLite 用量', async () => {
      const vault = makeVault();
      await vault.open();
      await fs.promises.symlink(path.join(libraryRoot, 'missing'), path.join(libraryRoot, 'alias'),
        process.platform === 'win32' ? 'junction' : 'dir');
      expect(await vault.resolveDbTarget('alias/db.sqlite')).toBeNull();
    });

    it('SQLite 用量基线读失败不破坏旧账本', async () => {
      const initial = makeVault();
      await initial.open();
      await fs.promises.writeFile(path.join(libraryRoot, 'keep.txt'), 'yes');
      const ledgerPath = path.join(libraryRoot, '.cindy-library', 'usage.json');
      const legacy = JSON.stringify({ files: 1, bytes: 3, updatedAt: 1, mutations: 1 });
      await fs.promises.writeFile(ledgerPath, legacy);
      const vault = makeVault({ limits: { usageScanFuse: 0 } });
      await vault.open();
      const target = path.join(libraryRoot, 'blocked.sqlite');
      const lstat = fs.promises.lstat;
      const spy = vi.spyOn(fs.promises, 'lstat').mockImplementation(((...args: Parameters<typeof lstat>) => {
        if (args[0] === target + '-wal') throw Object.assign(new Error('access denied'), { code: 'EACCES' });
        return lstat(...args);
      }) as typeof lstat);
      try {
        expect(await vault.prepareExternalMutation(target)).toMatchObject({ ok: false });
      } finally {
        spy.mockRestore();
      }
      await vault.invalidate();
      expect(await fs.promises.readFile(ledgerPath, 'utf8')).toBe(legacy);
      expect(await makeVault({ limits: { usageScanFuse: 0 } }).open()).toMatchObject({
        ok: true, state: 'ready', fileCount: 1, usedBytes: 3,
      });
    });

    it('SQLite 父路径改为普通文件时不存在数据库用量', async () => {
      const vault = makeVault();
      await vault.open();
      const database = await vault.resolveDbTarget('folder/db.sqlite');
      if (!database) throw new Error('应允许解析尚未创建的数据库');
      expect(await vault.prepareExternalMutation(database)).toBeNull();
      expect(await vault.write({ path: 'folder', content: 'yes' })).toMatchObject({ ok: true });
      await vault.invalidate();
      expect(await makeVault({ limits: { usageScanFuse: 0 } }).open()).toMatchObject({
        ok: true, state: 'ready', fileCount: 1, usedBytes: 3,
      });
    });

    it('超限的旧版合法账本可读写，新版首次变更先持久写下未收尾状态', async () => {
      const initial = makeVault();
      await initial.open();
      await fs.promises.writeFile(path.join(libraryRoot, 'old.txt'), 'one');
      const ledgerFile = path.join(libraryRoot, '.cindy-library', 'usage.json');
      const legacy = JSON.stringify({ files: 1, bytes: 3, updatedAt: 1, mutations: 1 });
      await fs.promises.writeFile(ledgerFile, legacy);

      const upgraded = makeVault({ limits: { usageScanFuse: 0 } });
      expect(await upgraded.open()).toMatchObject({ ok: true, state: 'ready', fileCount: 1, usedBytes: 3 });
      expect(await fs.promises.readFile(ledgerFile, 'utf8')).toBe(legacy);
      expect(await upgraded.write({ path: 'new.txt', content: 'second' })).toMatchObject({ ok: true });
      expect(JSON.parse(await fs.promises.readFile(ledgerFile, 'utf8'))).toMatchObject({
        checkpoint: 'dirty', files: 1, bytes: 3,
      });
      await upgraded.invalidate();
      expect(await makeVault({ limits: { usageScanFuse: 0 } }).open()).toMatchObject({
        ok: true, state: 'ready', fileCount: 2, usedBytes: 9,
      });
    });

    it.each(['write', 'writeCommit', 'rename'])('%s 发布前失败不误降超限旧库', async (operation) => {
      const initial = makeVault();
      await initial.open();
      const existing = path.join(libraryRoot, 'existing.txt');
      const blocked = path.join(libraryRoot, 'blocked.txt');
      await fs.promises.writeFile(existing, 'yes');
      await fs.promises.writeFile(path.join(libraryRoot, '.cindy-library', 'usage.json'),
        JSON.stringify({ files: 1, bytes: 3, updatedAt: 1, mutations: 1 }));
      const upgraded = makeVault({ limits: { usageScanFuse: 0 } });
      expect(await upgraded.open()).toMatchObject({ ok: true, state: 'ready' });

      const rename = fs.promises.rename;
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
        if (destination === blocked) throw Object.assign(new Error('i/o error'), { code: 'EIO' });
        await rename(source, destination);
      });
      try {
        if (operation === 'writeCommit') {
          const stream = await upgraded.writeBegin({ path: 'blocked.txt', totalBytes: 3 });
          if (!stream.ok) throw new Error(stream.message);
          await upgraded.writeChunk({ streamId: stream.streamId, seq: 1, content: 'new' });
          expect(await upgraded.writeCommit({ streamId: stream.streamId })).toMatchObject({ ok: false });
        } else if (operation === 'rename') {
          expect(await upgraded.rename({ from: 'existing.txt', to: 'blocked.txt', overwrite: true })).toMatchObject({ ok: false });
        } else {
          expect(await upgraded.write({ path: 'blocked.txt', content: 'new' })).toMatchObject({ ok: false });
        }
      } finally {
        renameSpy.mockRestore();
      }
      await upgraded.invalidate();
      expect(await fs.promises.readFile(existing, 'utf8')).toBe('yes');
      expect(fs.existsSync(blocked)).toBe(false);
      expect(await makeVault({ limits: { usageScanFuse: 0 } }).open()).toMatchObject({
        ok: true, state: 'ready', fileCount: 1, usedBytes: 3,
      });
    });

    it.each([false, true])('递归删除失败后按实际删除量恢复旧账本（部分删除=%s）', async (partial) => {
      const initial = makeVault();
      await initial.open();
      const dir = path.join(libraryRoot, 'folder');
      const file = path.join(dir, 'asset.txt');
      await fs.promises.mkdir(dir);
      await fs.promises.writeFile(file, 'asset');
      await fs.promises.writeFile(path.join(libraryRoot, 'keep.txt'), 'yes');
      await fs.promises.writeFile(path.join(libraryRoot, '.cindy-library', 'usage.json'),
        JSON.stringify({ files: 2, bytes: 8, mutations: 2, updatedAt: 1 }));
      const vault = makeVault({ limits: { usageScanFuse: 0 } });
      await vault.open();
      const rm = fs.promises.rm;
      const spy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, options) => {
        if (target !== dir) return rm(target, options);
        if (partial) await fs.promises.unlink(file);
        throw Object.assign(new Error('i/o error'), { code: 'EIO' });
      });
      try {
        expect(await vault.delete({ path: 'folder', recursive: true })).toMatchObject({ ok: false });
      } finally {
        spy.mockRestore();
      }
      await vault.invalidate();
      expect(await makeVault({ limits: { usageScanFuse: 0 } }).open()).toMatchObject({
        ok: true, state: 'ready', fileCount: partial ? 1 : 2, usedBytes: partial ? 3 : 8,
      });
    });

    it.skipIf(process.platform === 'win32')('目录同步失败后正常关闭可重试可信账本落盘', async () => {
      const initial = makeVault();
      await initial.open();
      await fs.promises.writeFile(path.join(libraryRoot, 'keep.txt'), 'yes');
      const metadata = path.join(libraryRoot, '.cindy-library');
      const ledgerPath = path.join(metadata, 'usage.json');
      await fs.promises.writeFile(ledgerPath, JSON.stringify({ files: 1, bytes: 3, mutations: 1, updatedAt: 1 }));
      const vault = makeVault({ limits: { usageScanFuse: 0 } });
      await vault.open();
      const open = fs.promises.open;
      const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
        if (args[0] === metadata) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
        return open(...args);
      });
      try {
        expect(await vault.write({ path: 'blocked.txt', content: 'no' })).toMatchObject({ ok: false });
        expect(JSON.parse(await fs.promises.readFile(ledgerPath, 'utf8'))).toMatchObject({ checkpoint: 'dirty' });
      } finally {
        spy.mockRestore();
      }
      await vault.invalidate();
      expect(await makeVault({ limits: { usageScanFuse: 0 } }).open()).toMatchObject({
        ok: true, state: 'ready', fileCount: 1, usedBytes: 3,
      });
      expect(fs.existsSync(path.join(libraryRoot, 'blocked.txt'))).toBe(false);
    });

    it('标记异常且子目录不可读时保留其他文件，既不放行写入也不覆盖账本', async () => {
      const initial = makeVault();
      await initial.open();
      await fs.promises.writeFile(path.join(libraryRoot, 'keep.txt'), 'readable');
      const inaccessible = path.join(libraryRoot, 'inaccessible');
      await fs.promises.mkdir(inaccessible);
      const ledgerFile = path.join(libraryRoot, '.cindy-library', 'usage.json');
      const stale = JSON.stringify({ files: 5, bytes: 21, checkpoint: 'invalid' });
      await fs.promises.writeFile(ledgerFile, stale);

      const readdir = fs.promises.readdir;
      const spy = vi.spyOn(fs.promises, 'readdir').mockImplementation(((...args: Parameters<typeof readdir>) => {
        if (args[0] === inaccessible) return Promise.reject(Object.assign(new Error('access denied'), { code: 'EACCES' }));
        return readdir(...args);
      }) as typeof readdir);
      const reopened = makeVault();
      try {
        expect(await reopened.open()).toMatchObject({
          ok: true, state: 'readonly', reason: 'usage-scan-incomplete', fileCount: 5, usedBytes: 21,
        });
        expect(await reopened.read({ path: 'keep.txt' })).toMatchObject({ ok: true, content: 'readable' });
        expect(await reopened.write({ path: 'new.txt', content: 'denied' })).toMatchObject({
          ok: false, errorCode: 'LIBRARY_UNAVAILABLE',
        });
        expect(await fs.promises.readFile(ledgerFile, 'utf8')).toBe(stale);
      } finally {
        spy.mockRestore();
      }
      expect(await reopened.open()).toMatchObject({ ok: true, state: 'ready', fileCount: 1, usedBytes: 8 });
      expect(await reopened.write({ path: 'new.txt', content: 'allowed' })).toMatchObject({ ok: true });
    });

    it('markOrphaned / clearOrphaned 往返：代次状态文件可清除、可重新置回;invalidate 后 open 拒绝', async () => {
      const vault = makeVault();
      await vault.open();
      const createdAt = vault.getMeta()!.createdAt;
      const metaDir = path.join(libraryRoot, '.cindy-library');
      const metaPath = path.join(metaDir, 'meta.json');
      const stateFile = libraryOrphanStateFile(metaDir, 'test-ghost', createdAt);
      const metaBefore = fs.readFileSync(metaPath, 'utf8');
      expect(await vault.markOrphaned('测试意识')).toBeNull();
      expect(vault.getMeta()?.orphaned?.name).toBe('测试意识');
      expect(JSON.parse(fs.readFileSync(stateFile, 'utf8'))).toMatchObject({
        version: 1, ghostId: 'test-ghost', metaCreatedAt: createdAt, state: 'orphaned', name: '测试意识',
      });
      expect((JSON.parse(metaBefore) as { orphaned?: unknown }).orphaned).toBeUndefined();
      expect(await vault.clearOrphaned()).toBeNull();
      expect(vault.getMeta()?.orphaned).toBeUndefined();
      expect(fs.readFileSync(metaPath, 'utf8')).toBe(metaBefore);
      expect(JSON.parse(fs.readFileSync(stateFile, 'utf8'))).toMatchObject({
        version: 1, ghostId: 'test-ghost', metaCreatedAt: createdAt, state: 'cleared',
      });
      expect(await readLibraryOverviewCold(libraryRoot, 'test-ghost')).toMatchObject({ orphaned: false });
      expect(await vault.markOrphaned('再次卸载')).toBeNull();
      expect(await readLibraryOverviewCold(libraryRoot, 'test-ghost')).toMatchObject({ orphaned: true });
      await vault.invalidate();
      const res = await vault.open();
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.errorCode).toBe('LIBRARY_UNAVAILABLE');
    });

    it('markExistingOrphaned: 空库零建目录/零写盘，held 在 lstat/写前拦截并保留原 meta', async () => {
      const absentVault = makeVault();
      let held = false;
      const realLstat = fs.promises.lstat;
      const lstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation(async (target, opts) => {
        try {
          return await realLstat(target, opts as Parameters<typeof fs.promises.lstat>[1]);
        } finally {
          if (!held && String(target) === libraryRoot) held = true;
        }
      });
      const mkdirSpy = vi.spyOn(fs.promises, 'mkdir');
      try {
        await expect(absentVault.markExistingOrphaned('测试意识', {
          assertCurrent: () => { if (held) throw new Error('HELD_DURING_LSTAT'); },
        })).rejects.toThrow('HELD_DURING_LSTAT');
        expect(mkdirSpy).not.toHaveBeenCalled();
        expect(fs.existsSync(path.join(libraryRoot, '.cindy-library', 'meta.json'))).toBe(false);
      } finally {
        lstatSpy.mockRestore();
        mkdirSpy.mockRestore();
      }

      const mkdirCleanSpy = vi.spyOn(fs.promises, 'mkdir');
      try {
        expect(await absentVault.markExistingOrphaned('测试意识', { assertCurrent: () => {} })).toBeNull();
        expect(mkdirCleanSpy).not.toHaveBeenCalled();
        expect(fs.existsSync(libraryRoot)).toBe(false);
      } finally {
        mkdirCleanSpy.mockRestore();
      }

      const existing = makeVault();
      await existing.open();
      const metaPath = path.join(libraryRoot, '.cindy-library', 'meta.json');
      const beforeMeta = fs.readFileSync(metaPath, 'utf8');
      const createdAt = (JSON.parse(beforeMeta) as { createdAt: number }).createdAt;
      held = false;
      const realOpen = fs.promises.open;
      const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (target, flags, mode) => {
        const fh = await realOpen(target, flags, mode);
        if (!held && String(target).endsWith('.tmp')) held = true;
        return fh;
      });
      try {
        await expect(existing.markExistingOrphaned('已存意识', {
          assertCurrent: () => { if (held) throw new Error('HELD_BEFORE_WRITE'); },
        })).rejects.toThrow('HELD_BEFORE_WRITE');
      } finally {
        openSpy.mockRestore();
      }
      expect(fs.readFileSync(metaPath, 'utf8')).toBe(beforeMeta);
      expect(fs.readdirSync(path.join(libraryRoot, '.cindy-library', 'tmp'))).toEqual([]);

      expect(await existing.markExistingOrphaned('已存意识', { assertCurrent: () => {} })).toBeNull();
      expect(fs.readFileSync(metaPath, 'utf8')).toBe(beforeMeta);
      const marker = JSON.parse(fs.readFileSync(
        libraryOrphanStateFile(path.join(libraryRoot, '.cindy-library'), 'test-ghost', createdAt), 'utf8',
      )) as { version: number; ghostId: string; metaCreatedAt: number; state: string; name: string };
      expect(marker).toMatchObject({ version: 1, ghostId: 'test-ghost', state: 'orphaned', name: '已存意识' });
      expect(marker.metaCreatedAt).toBe(createdAt);
    });

    it('markExistingOrphaned: win32 首次 rename 前采集源身份的窗口内 held 仍零 rename 并原样上抛', async () => {
      const vault = makeVault();
      await vault.open();
      const metaPath = path.join(libraryRoot, '.cindy-library', 'meta.json');
      const before = fs.readFileSync(metaPath, 'utf8');
      let held = false;
      const renames: string[] = [];
      const realLstat = fs.promises.lstat;
      const realRename = fs.promises.rename;
      const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
      const lstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (target, opts) => {
        const result = await realLstat(target, opts as Parameters<typeof fs.promises.lstat>[1]);
        if (!held && String(target).endsWith('.tmp') && fs.existsSync(String(target))) held = true;
        return result;
      }) as typeof fs.promises.lstat);
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation((async (from, to) => {
        renames.push(String(to));
        return realRename(from, to);
      }) as typeof fs.promises.rename);
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        await expect(vault.markExistingOrphaned('窗口意识', {
          assertCurrent: () => { if (held) throw new Error('HELD_DURING_IDENTITY'); },
        })).rejects.toThrow('HELD_DURING_IDENTITY');
        expect(renames.filter((to) => to === metaPath)).toHaveLength(0);
        expect(renames).toHaveLength(0);
      } finally {
        Object.defineProperty(process, 'platform', platformDescriptor!);
        renameSpy.mockRestore();
        lstatSpy.mockRestore();
      }
      expect(fs.readFileSync(metaPath, 'utf8')).toBe(before);
      expect((JSON.parse(before) as { orphaned?: unknown }).orphaned).toBeUndefined();
      const metaDirNames = fs.readdirSync(path.join(libraryRoot, '.cindy-library'));
      expect(metaDirNames.filter((name) => name.startsWith('orphan-'))).toEqual([]);
      expect(fs.readdirSync(path.join(libraryRoot, '.cindy-library', 'tmp'))).toEqual([]);
    });

    it('markExistingOrphaned: 并发原子替换 meta.json 后旧代次文件自动失效，且零覆写新对象', async () => {
      const vault = makeVault();
      await vault.open();
      const metaDir = path.join(libraryRoot, '.cindy-library');
      const metaPath = path.join(metaDir, 'meta.json');
      const markerPath = libraryOrphanStateFile(metaDir, 'test-ghost', 100);
      fs.writeFileSync(metaPath, JSON.stringify({ version: 1, ghostId: 'test-ghost', createdAt: 100 }, null, 2));
      let replaced = false;
      const realOpen = fs.promises.open;
      const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation((async (target, flags, mode) => {
        if (!replaced && String(target).endsWith('.tmp')) {
          replaced = true;
          const replacement = path.join(metaDir, 'concurrent.json');
          fs.writeFileSync(replacement, JSON.stringify({ version: 1, ghostId: 'test-ghost', createdAt: 999 }, null, 2));
          fs.renameSync(replacement, metaPath);
        }
        return realOpen(target, flags, mode);
      }) as typeof fs.promises.open);
      try {
        expect(await vault.markExistingOrphaned('并存意识', { assertCurrent: () => {} })).toBeNull();
      } finally {
        openSpy.mockRestore();
      }
      expect(replaced).toBe(true);
      expect(JSON.parse(fs.readFileSync(metaPath, 'utf8'))).toEqual({ version: 1, ghostId: 'test-ghost', createdAt: 999 });
      expect(JSON.parse(fs.readFileSync(markerPath, 'utf8'))).toMatchObject({
        version: 1, ghostId: 'test-ghost', metaCreatedAt: 100, state: 'orphaned', name: '并存意识',
      });
      expect(await readLibraryOverviewCold(libraryRoot, 'test-ghost')).toMatchObject({ orphaned: false });
      const reopened = makeVault();
      await reopened.open();
      expect(reopened.getMeta()?.createdAt).toBe(999);
      expect(reopened.getMeta()?.orphaned).toBeUndefined();
      expect(fs.readdirSync(path.join(metaDir, 'tmp'))).toEqual([]);
    });

    it('markExistingOrphaned: 正常写入代次状态文件，冷概览与新实例可见，clearOrphaned 双清且不写 meta.json', async () => {
      const vault = makeVault();
      await vault.open();
      const metaDir = path.join(libraryRoot, '.cindy-library');
      const metaPath = path.join(metaDir, 'meta.json');
      const createdAt = vault.getMeta()!.createdAt;
      const markerPath = libraryOrphanStateFile(metaDir, 'test-ghost', createdAt);
      const metaBefore = fs.readFileSync(metaPath, 'utf8');
      expect(await vault.markExistingOrphaned('正常孤立', { assertCurrent: () => {} })).toBeNull();
      expect(fs.readFileSync(metaPath, 'utf8')).toBe(metaBefore);
      expect(await readLibraryOverviewCold(libraryRoot, 'test-ghost')).toMatchObject({ orphaned: true });
      const reopened = makeVault();
      await reopened.open();
      expect(reopened.getMeta()?.orphaned?.name).toBe('正常孤立');
      expect(await reopened.clearOrphaned()).toBeNull();
      expect(reopened.getMeta()?.orphaned).toBeUndefined();
      expect(JSON.parse(fs.readFileSync(markerPath, 'utf8'))).toMatchObject({ state: 'cleared' });
      expect(fs.readFileSync(metaPath, 'utf8')).toBe(metaBefore);
      expect(await readLibraryOverviewCold(libraryRoot, 'test-ghost')).toMatchObject({ orphaned: false });
    });

    it('老布局 meta.json 自带 orphaned 仍被识别，clearOrphaned 用 cleared 状态屏蔽老字段且不改写 meta.json', async () => {
      const metaDir = path.join(libraryRoot, '.cindy-library');
      const metaPath = path.join(metaDir, 'meta.json');
      fs.mkdirSync(metaDir, { recursive: true });
      const legacyMeta = JSON.stringify({
        version: 1, ghostId: 'test-ghost', createdAt: 77, orphaned: { at: 5, name: '老标记' },
      }, null, 2);
      fs.writeFileSync(metaPath, legacyMeta);
      expect(await readLibraryOverviewCold(libraryRoot, 'test-ghost')).toMatchObject({ orphaned: true });
      const vault = makeVault();
      await vault.open();
      expect(vault.getMeta()?.orphaned?.name).toBe('老标记');
      expect(await vault.clearOrphaned()).toBeNull();
      expect(vault.getMeta()?.orphaned).toBeUndefined();
      expect(fs.readFileSync(metaPath, 'utf8')).toBe(legacyMeta);
      expect(JSON.parse(fs.readFileSync(
        libraryOrphanStateFile(metaDir, 'test-ghost', 77), 'utf8',
      ))).toMatchObject({ version: 1, ghostId: 'test-ghost', metaCreatedAt: 77, state: 'cleared' });
      expect(await readLibraryOverviewCold(libraryRoot, 'test-ghost')).toMatchObject({ orphaned: false });
      expect(await vault.markOrphaned('再次卸载')).toBeNull();
      expect(await readLibraryOverviewCold(libraryRoot, 'test-ghost')).toMatchObject({ orphaned: true });
    });

    it.each(['EIO', 'malformed JSON', 'invalid schema'] as const)(
      'clearOrphaned: meta 读取失败（%s）时保留孤立标记并允许重试', async (failure) => {
        const vault = makeVault();
        await vault.open();
        expect(await vault.markOrphaned('保留的标记')).toBeNull();
        const metaDir = path.join(libraryRoot, '.cindy-library');
        const metaPath = path.join(metaDir, 'meta.json');
        const statePath = libraryOrphanStateFile(metaDir, 'test-ghost', vault.getMeta()!.createdAt);
        const originalMeta = await fs.promises.readFile(metaPath, 'utf8');
        const originalState = await fs.promises.readFile(statePath, 'utf8');
        const realOpen = fs.promises.open;
        const openSpy = failure === 'EIO' ? vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
          if (args[0] === metaPath) throw Object.assign(new Error(failure), { code: failure });
          return realOpen(...args);
        }) : null;
        if (!openSpy) await fs.promises.writeFile(metaPath, failure === 'malformed JSON' ? '{' : '{}');
        try {
          expect(await vault.clearOrphaned()).toMatchObject({ ok: false });
          expect(vault.getMeta()?.orphaned?.name).toBe('保留的标记');
          expect(await fs.promises.readFile(statePath, 'utf8')).toBe(originalState);
        } finally {
          openSpy?.mockRestore();
          if (!openSpy) await fs.promises.writeFile(metaPath, originalMeta);
        }
        expect(await vault.clearOrphaned()).toBeNull();
        expect(vault.getMeta()?.orphaned).toBeUndefined();
        expect(JSON.parse(await fs.promises.readFile(statePath, 'utf8'))).toMatchObject({ state: 'cleared' });
      },
    );

    it('clearOrphaned: meta 真正缺失时只清内存，不写入代次状态', async () => {
      const vault = makeVault();
      await vault.open();
      expect(await vault.markOrphaned('已卸载')).toBeNull();
      const metaDir = path.join(libraryRoot, '.cindy-library');
      const statePath = libraryOrphanStateFile(metaDir, 'test-ghost', vault.getMeta()!.createdAt);
      const originalState = await fs.promises.readFile(statePath, 'utf8');
      await fs.promises.unlink(path.join(metaDir, 'meta.json'));
      expect(await vault.clearOrphaned()).toBeNull();
      expect(vault.getMeta()?.orphaned).toBeUndefined();
      expect(await fs.promises.readFile(statePath, 'utf8')).toBe(originalState);
    });

    it('clearOrphaned: 磁盘 meta.json 已换代时零覆写、不删新代次状态文件', async () => {
      const metaDir = path.join(libraryRoot, '.cindy-library');
      const metaPath = path.join(metaDir, 'meta.json');
      fs.mkdirSync(metaDir, { recursive: true });
      fs.writeFileSync(metaPath, JSON.stringify({
        version: 1, ghostId: 'test-ghost', createdAt: 100, orphaned: { at: 1, name: '旧代次' },
      }, null, 2));
      const vault = makeVault();
      await vault.open();
      expect(vault.getMeta()?.orphaned?.name).toBe('旧代次');
      const replacement = path.join(metaDir, 'next.json');
      fs.writeFileSync(replacement, JSON.stringify({
        version: 1, ghostId: 'test-ghost', createdAt: 999, orphaned: { at: 5, name: '新代次' },
      }, null, 2));
      fs.renameSync(replacement, metaPath);
      const newStateFile = libraryOrphanStateFile(metaDir, 'test-ghost', 999);
      fs.writeFileSync(newStateFile, JSON.stringify({
        version: 1, ghostId: 'test-ghost', metaCreatedAt: 999, state: 'orphaned', at: 6, name: '新代次标记',
      }, null, 2));
      const beforeMeta = fs.readFileSync(metaPath, 'utf8');
      const beforeMarker = fs.readFileSync(newStateFile, 'utf8');

      expect(await vault.clearOrphaned()).toBeNull();
      expect(vault.getMeta()?.orphaned).toBeUndefined();
      expect(fs.readFileSync(metaPath, 'utf8')).toBe(beforeMeta);
      expect(fs.readFileSync(newStateFile, 'utf8')).toBe(beforeMarker);
      expect(await readLibraryOverviewCold(libraryRoot, 'test-ghost')).toMatchObject({ orphaned: true });
    });

    it('clearOrphaned: 在写本代次 cleared 状态期间并发换入 createdAt=999 也不触碰新代次', async () => {
      const metaDir = path.join(libraryRoot, '.cindy-library');
      const metaPath = path.join(metaDir, 'meta.json');
      const oldMeta = JSON.stringify({
        version: 1, ghostId: 'test-ghost', createdAt: 100, orphaned: { at: 1, name: '旧代次' },
      }, null, 2);
      fs.mkdirSync(metaDir, { recursive: true });
      fs.writeFileSync(metaPath, oldMeta);
      const vault = makeVault();
      await vault.open();
      const newStateFile = libraryOrphanStateFile(metaDir, 'test-ghost', 999);
      let swapped = false;
      const realOpen = fs.promises.open;
      const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation((async (target, flags, mode) => {
        if (!swapped && String(target).includes('cindy-library') && String(target).endsWith('.tmp')) {
          swapped = true;
          const replacement = path.join(metaDir, 'next.json');
          fs.writeFileSync(replacement, JSON.stringify({
            version: 1, ghostId: 'test-ghost', createdAt: 999, orphaned: { at: 5, name: '新代次' },
          }, null, 2));
          fs.renameSync(replacement, metaPath);
          fs.writeFileSync(newStateFile, JSON.stringify({
            version: 1, ghostId: 'test-ghost', metaCreatedAt: 999, state: 'orphaned', at: 6, name: '新代次标记',
          }, null, 2));
        }
        return realOpen(target, flags, mode);
      }) as typeof fs.promises.open);
      try {
        expect(await vault.clearOrphaned()).toBeNull();
      } finally {
        openSpy.mockRestore();
      }
      expect(swapped).toBe(true);
      expect(vault.getMeta()?.orphaned).toBeUndefined();
      expect(JSON.parse(fs.readFileSync(metaPath, 'utf8'))).toMatchObject({ createdAt: 999 });
      expect(JSON.parse(fs.readFileSync(newStateFile, 'utf8'))).toMatchObject({
        metaCreatedAt: 999, state: 'orphaned', name: '新代次标记',
      });
      expect(await readLibraryOverviewCold(libraryRoot, 'test-ghost')).toMatchObject({ orphaned: true });
      expect(fs.readFileSync(metaPath, 'utf8')).not.toBe(oldMeta);
    });

    it('clearOrphaned: 本代次状态写成 cleared、别的代次状态文件不动', async () => {
      const vault = makeVault();
      await vault.open();
      const metaDir = path.join(libraryRoot, '.cindy-library');
      const createdAt = vault.getMeta()!.createdAt;
      const foreignStateFile = libraryOrphanStateFile(metaDir, 'test-ghost', createdAt + 1);
      fs.writeFileSync(foreignStateFile, JSON.stringify({
        version: 1, ghostId: 'test-ghost', metaCreatedAt: createdAt + 1, state: 'orphaned', at: 8, name: '别的代次',
      }, null, 2));
      const foreignMarker = fs.readFileSync(foreignStateFile, 'utf8');
      expect(await vault.clearOrphaned()).toBeNull();
      expect(fs.readFileSync(foreignStateFile, 'utf8')).toBe(foreignMarker);
      expect(await readLibraryOverviewCold(libraryRoot, 'test-ghost')).toMatchObject({ orphaned: false });
    });

    it('readEffectiveLibraryOrphaned: 非阻塞有界读，超尺寸与非普通文件安全回退', async () => {
      const metaDir = path.join(libraryRoot, '.cindy-library');
      fs.mkdirSync(metaDir, { recursive: true });
      const meta = { ghostId: 'test-ghost', createdAt: 1 };
      const markerPath = libraryOrphanStateFile(metaDir, meta.ghostId, meta.createdAt);
      fs.writeFileSync(markerPath, JSON.stringify({
        version: 1, ghostId: 'test-ghost', metaCreatedAt: 1, state: 'orphaned', at: 1, name: 'x'.repeat(70 * 1024),
      }));
      expect(await readEffectiveLibraryOrphaned(metaDir, meta)).toBeUndefined();
      fs.rmSync(markerPath, { force: true });
      fs.mkdirSync(markerPath);
      expect(await readEffectiveLibraryOrphaned(metaDir, meta)).toBeUndefined();
      fs.rmdirSync(markerPath);
      fs.writeFileSync(markerPath, JSON.stringify({
        version: 1, ghostId: 'test-ghost', metaCreatedAt: 1, state: 'orphaned', at: 2, name: 'ok',
      }));
      const flagsSeen: number[] = [];
      const realOpen = fs.promises.open;
      const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation((async (target, flags, mode) => {
        if (String(target) === markerPath) flagsSeen.push(Number(flags));
        return realOpen(target, flags, mode);
      }) as typeof fs.promises.open);
      try {
        expect(await readEffectiveLibraryOrphaned(metaDir, meta)).toEqual({ at: 2, name: 'ok' });
      } finally {
        openSpy.mockRestore();
      }
      expect(flagsSeen).toHaveLength(1);
      if (fs.constants.O_NOFOLLOW) {
        expect(flagsSeen[0] & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW);
      }
      if (process.platform !== 'win32') {
        expect(flagsSeen[0] & fs.constants.O_NONBLOCK).toBe(fs.constants.O_NONBLOCK);
      }
      fs.writeFileSync(markerPath, JSON.stringify({
        version: 1, ghostId: 'test-ghost', metaCreatedAt: 1, state: 'cleared', at: 3,
      }));
      expect(await readEffectiveLibraryOrphaned(metaDir, { ...meta, orphaned: { at: 9, name: 'legacy' } })).toBeUndefined();
      fs.rmSync(markerPath, { force: true });
      expect(await readEffectiveLibraryOrphaned(metaDir, { ...meta, orphaned: { at: 9, name: 'legacy' } }))
        .toEqual({ at: 9, name: 'legacy' });
    });

    it('readEffectiveLibraryOrphanedStrict: 仅 ENOENT 回退老布局，I/O 失败/畸形/错代拒绝', async () => {
      const metaDir = path.join(libraryRoot, '.cindy-library');
      fs.mkdirSync(metaDir, { recursive: true });
      const meta = { ghostId: 'test-ghost', createdAt: 1 };
      expect(await readEffectiveLibraryOrphanedStrict(metaDir, { ...meta, orphaned: { at: 4, name: 'legacy' } }))
        .toEqual({ at: 4, name: 'legacy' });
      const markerPath = libraryOrphanStateFile(metaDir, meta.ghostId, meta.createdAt);
      fs.writeFileSync(markerPath, JSON.stringify({
        version: 1, ghostId: 'test-ghost', metaCreatedAt: 1, state: 'cleared', at: 2,
      }));
      expect(await readEffectiveLibraryOrphanedStrict(metaDir, { ...meta, orphaned: { at: 4, name: 'legacy' } }))
        .toBeUndefined();
      fs.writeFileSync(markerPath, '{not json');
      await expect(readEffectiveLibraryOrphanedStrict(metaDir, meta))
        .rejects.toMatchObject({ code: 'LIBRARY_ORPHAN_STATE_UNAVAILABLE' });
      fs.writeFileSync(markerPath, JSON.stringify({
        version: 1, ghostId: 'test-ghost', metaCreatedAt: 999, state: 'cleared', at: 2,
      }));
      await expect(readEffectiveLibraryOrphanedStrict(metaDir, meta))
        .rejects.toMatchObject({ code: 'LIBRARY_ORPHAN_STATE_UNAVAILABLE' });
      expect(await readEffectiveLibraryOrphaned(metaDir, { ...meta, orphaned: { at: 4, name: 'legacy' } }))
        .toEqual({ at: 4, name: 'legacy' });
      fs.writeFileSync(markerPath, JSON.stringify({
        version: 1, ghostId: 'test-ghost', metaCreatedAt: 1, state: 'orphaned', at: 2, name: 'ok',
      }));
      const realOpen = fs.promises.open;
      const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation((async (target, flags, mode) => {
        if (String(target) === markerPath) throw Object.assign(new Error('injected read failure'), { code: 'EIO' });
        return realOpen(target, flags, mode);
      }) as typeof fs.promises.open);
      try {
        await expect(readEffectiveLibraryOrphanedStrict(metaDir, meta)).rejects.toMatchObject({ code: 'EIO' });
        expect(await readEffectiveLibraryOrphaned(metaDir, { ...meta, orphaned: { at: 4, name: 'legacy' } }))
          .toEqual({ at: 4, name: 'legacy' });
      } finally {
        openSpy.mockRestore();
      }
      expect(await readEffectiveLibraryOrphanedStrict(metaDir, meta)).toEqual({ at: 2, name: 'ok' });
    });

    it('readBoundedSettingsFile*: 无 O_NOFOLLOW 时拒绝有效/悬空符号链接，只有真正 ENOENT 才算缺失', async () => {
      const metaDir = path.join(libraryRoot, '.cindy-library');
      fs.mkdirSync(metaDir, { recursive: true });
      const meta = { ghostId: 'test-ghost', createdAt: 1 };
      const markerPath = libraryOrphanStateFile(metaDir, meta.ghostId, meta.createdAt);
      const outside = path.join(tmpRoot, 'outside-cleared.json');
      if (process.platform === 'win32') {
        fs.mkdirSync(outside);
        fs.symlinkSync(outside, markerPath, 'junction');
      } else {
        fs.writeFileSync(outside, JSON.stringify({
          version: 1, ghostId: 'test-ghost', metaCreatedAt: 1, state: 'cleared', at: 2,
        }));
        fs.symlinkSync(outside, markerPath, 'file');
      }
      const openSpy = vi.spyOn(fs.promises, 'open');
      try {
        await expect(readBoundedSettingsFileStrict(markerPath, 65536, { noFollowFlag: null }))
          .rejects.toMatchObject({ code: 'LIBRARY_ORPHAN_STATE_UNAVAILABLE' });
        expect(openSpy.mock.calls.some(([target]) => target === markerPath)).toBe(false);
      } finally {
        openSpy.mockRestore();
      }
      expect(await readBoundedSettingsFile(markerPath, 65536, { noFollowFlag: null })).toBeNull();
      await expect(readEffectiveLibraryOrphanedStrict(
        metaDir, { ...meta, orphaned: { at: 9, name: 'legacy' } }, { noFollowFlag: null },
      )).rejects.toMatchObject({ code: 'LIBRARY_ORPHAN_STATE_UNAVAILABLE' });
      expect(await readEffectiveLibraryOrphaned(
        metaDir, { ...meta, orphaned: { at: 9, name: 'legacy' } }, { noFollowFlag: null },
      )).toEqual({ at: 9, name: 'legacy' });

      fs.rmSync(markerPath);
      fs.symlinkSync(path.join(tmpRoot, 'missing-target.json'), markerPath, 'junction');
      await expect(readBoundedSettingsFileStrict(markerPath, 65536, { noFollowFlag: null }))
        .rejects.toMatchObject({ code: 'LIBRARY_ORPHAN_STATE_UNAVAILABLE' });
      expect(await readBoundedSettingsFile(markerPath, 65536, { noFollowFlag: null })).toBeNull();
      await expect(readEffectiveLibraryOrphanedStrict(
        metaDir, { ...meta, orphaned: { at: 9, name: 'legacy' } }, { noFollowFlag: null },
      )).rejects.toMatchObject({ code: 'LIBRARY_ORPHAN_STATE_UNAVAILABLE' });

      expect(await readBoundedSettingsFileStrict(path.join(metaDir, 'absent.json'), 65536, { noFollowFlag: null }))
        .toEqual({ kind: 'missing' });
      fs.rmSync(markerPath);
      fs.writeFileSync(markerPath, JSON.stringify({
        version: 1, ghostId: 'test-ghost', metaCreatedAt: 1, state: 'orphaned', at: 3, name: 'ok',
      }));
      expect(await readBoundedSettingsFileStrict(markerPath, 65536, { noFollowFlag: null }))
        .toMatchObject({ kind: 'ok' });
    });
  });

  describe('write / read / stat / mkdir', () => {
    it('utf8 与 base64 往返;sha256 由宿主实算返回', async () => {
      const vault = makeVault();
      await vault.open();
      const content = '画布正文-测试';
      const w = await vault.write({ path: 'canvases/c1/state.json', content });
      expect(w.ok).toBe(true);
      if (w.ok) {
        expect(w.bytes).toBe(Buffer.byteLength(content));
        expect(w.sha256).toBe(sha256Of(content));
      }
      const r = await vault.read({ path: 'canvases/c1/state.json' });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.content).toBe(content);
        expect(r.encoding).toBe('utf8');
        expect(r.sha256).toBe(sha256Of(content));
      }
      const binary = Buffer.from([0, 255, 16, 32]);
      const wb = await vault.write({
        path: 'canvases/c1/bin.dat',
        content: binary.toString('base64'),
        encoding: 'base64',
      });
      expect(wb.ok).toBe(true);
      const rb = await vault.read({ path: 'canvases/c1/bin.dat', encoding: 'base64' });
      if (rb.ok) expect(Buffer.from(rb.content, 'base64')).toEqual(binary);
    });

    it('offset/length 分段读', async () => {
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'blob.bin', content: '0123456789' });
      const r = await vault.read({ path: 'blob.bin', offset: 3, length: 4 });
      if (r.ok) expect(r.content).toBe('3456');
    });

    it('ifNotExists 冲突 → ALREADY_EXISTS;默认覆盖写', async () => {
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'a.txt', content: 'v1' });
      const conflict = await vault.write({ path: 'a.txt', content: 'v2', ifNotExists: true });
      expect(conflict.ok).toBe(false);
      if (!conflict.ok) expect(conflict.errorCode).toBe('ALREADY_EXISTS');
      const overwrite = await vault.write({ path: 'a.txt', content: 'v2' });
      expect(overwrite.ok).toBe(true);
      const r = await vault.read({ path: 'a.txt' });
      if (r.ok) expect(r.content).toBe('v2');
    });

    it('写入后 staging 无残渣;目录自动创建', async () => {
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'deep/nested/file.txt', content: 'x' });
      const tmpEntries = await fs.promises.readdir(path.join(libraryRoot, '.cindy-library', 'tmp'));
      expect(tmpEntries).toEqual([]);
      const s = await vault.stat({ path: 'deep/nested/file.txt' });
      if (s.ok) {
        expect(s.kind).toBe('file');
        expect(s.bytes).toBe(1);
      }
    });

    it('stat NOT_FOUND;mkdir 幂等;目标是目录时 write 拒绝', async () => {
      const vault = makeVault();
      await vault.open();
      const s = await vault.stat({ path: 'nope.txt' });
      expect(s.ok).toBe(false);
      if (!s.ok) expect(s.errorCode).toBe('NOT_FOUND');
      const m1 = await vault.mkdir({ path: 'dirs/a' });
      if (m1.ok) expect(m1.existed).toBe(false);
      const m2 = await vault.mkdir({ path: 'dirs/a' });
      if (m2.ok) expect(m2.existed).toBe(true);
      const w = await vault.write({ path: 'dirs/a', content: 'x' });
      expect(w.ok).toBe(false);
      if (!w.ok) expect(w.errorCode).toBe('PATH_INVALID');
    });

    it('超单次上限 → TOO_LARGE', async () => {
      const vault = makeVault();
      await vault.open();
      const big = 'x'.repeat(DEFAULT_LIBRARY_LIMITS.writeMaxBytes + 1);
      const w = await vault.write({ path: 'big.txt', content: big });
      expect(w.ok).toBe(false);
      if (!w.ok) expect(w.errorCode).toBe('TOO_LARGE');
    });
  });

  describe('分块流', () => {
    it('begin/chunk/commit 往返,sha256 校验通过', async () => {
      const vault = makeVault();
      await vault.open();
      const partA = 'a'.repeat(1024);
      const partB = 'b'.repeat(512);
      const whole = partA + partB;
      const begin = await vault.writeBegin({
        path: 'assets/video.bin',
        totalBytes: Buffer.byteLength(whole),
        sha256: sha256Of(whole),
      });
      expect(begin.ok).toBe(true);
      if (!begin.ok) return;
      await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: partA });
      await vault.writeChunk({ streamId: begin.streamId, seq: 2, content: partB });
      const commit = await vault.writeCommit({ streamId: begin.streamId });
      expect(commit.ok).toBe(true);
      if (commit.ok) expect(commit.sha256).toBe(sha256Of(whole));
      const r = await vault.read({ path: 'assets/video.bin' });
      if (r.ok) expect(r.content).toBe(whole);
      const tmpEntries = await fs.promises.readdir(path.join(libraryRoot, '.cindy-library', 'tmp'));
      expect(tmpEntries).toEqual([]);
      const dirSync = await vault.fsyncDir('assets');
      expect(dirSync.ok).toBe(true);
      if (dirSync.ok) {
        if (process.platform === 'win32') expect(dirSync.fsynced).toBe(false);
        else expect(dirSync.fsynced).toBe(true);
      }
      const residue = await vault.tmpResidueBytes();
      expect(residue).toEqual({ ok: true, bytes: 0 });
    });

    it('fsyncCreatedAncestors 同步新建根的父目录项,只 fsync 根不等于根 entry 已耐久', async () => {
      const nestedRoot = path.join(tmpRoot, 'owners', 'a', 'library-staging', 'test-ghost');
      const vault = makeVault({ rootDir: () => nestedRoot });
      const opened = await vault.open();
      expect(opened.ok).toBe(true);
      const parent = path.dirname(nestedRoot);
      expect(fs.existsSync(parent)).toBe(true);
      const synced = new Set<string>();
      const origOpen = fs.promises.open.bind(fs.promises);
      const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
        const handle = await origOpen(file, flags, mode);
        if (typeof file === 'string' && flags === 'r') {
          const origSync = handle.sync.bind(handle);
          handle.sync = async () => {
            synced.add(path.resolve(file));
            return origSync();
          };
        }
        return handle;
      });
      try {
        const ok = await vault.fsyncCreatedAncestors();
        expect(ok.ok).toBe(true);
        if (process.platform === 'win32') {
          if (ok.ok) expect(ok.fsynced).toBe(false);
        } else {
          if (ok.ok) expect(ok.fsynced).toBe(true);
          expect(synced.has(path.resolve(parent))).toBe(true);
        }
      } finally {
        spy.mockRestore();
      }
    });

    it('fsyncCreatedAncestors 父目录 fsync 失败则 INTERNAL,不得当耐久', async () => {
      const nestedRoot = path.join(tmpRoot, 'owners', 'b', 'library-staging', 'test-ghost');
      const vault = makeVault({ rootDir: () => nestedRoot });
      await vault.open();
      const parent = path.resolve(path.dirname(nestedRoot));
      const origOpen = fs.promises.open.bind(fs.promises);
      const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
        if (typeof file === 'string' && path.resolve(file) === parent && flags === 'r') {
          throw Object.assign(new Error('EIO'), { code: 'EIO' });
        }
        return origOpen(file, flags, mode);
      });
      try {
        const failed = await vault.fsyncCreatedAncestors();
        if (process.platform === 'win32') {
          expect(failed).toEqual({ ok: true, fsynced: false });
        } else {
          expect(failed.ok).toBe(false);
          if (!failed.ok) expect(failed.errorCode).toBe('INTERNAL');
        }
      } finally {
        spy.mockRestore();
      }
    });

    it('sha256 声明不符 → STREAM_INVALID 且不留目标文件', async () => {
      const vault = makeVault();
      await vault.open();
      const body = 'payload';
      const begin = await vault.writeBegin({
        path: 'assets/bad.bin',
        totalBytes: Buffer.byteLength(body),
        sha256: '0'.repeat(64),
      });
      if (!begin.ok) throw new Error('begin failed');
      await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: body });
      const commit = await vault.writeCommit({ streamId: begin.streamId });
      expect(commit.ok).toBe(false);
      if (!commit.ok) expect(commit.errorCode).toBe('STREAM_INVALID');
      const s = await vault.stat({ path: 'assets/bad.bin' });
      expect(s.ok).toBe(false);
    });

    it('seq 跳号 → STREAM_INVALID;字节数超出声明拒绝;abort 幂等清残', async () => {
      const vault = makeVault();
      await vault.open();
      const begin = await vault.writeBegin({ path: 'a.bin', totalBytes: 10 });
      if (!begin.ok) throw new Error('begin failed');
      const gap = await vault.writeChunk({ streamId: begin.streamId, seq: 2, content: 'xx' });
      expect(gap.ok).toBe(false);
      if (!gap.ok) expect(gap.errorCode).toBe('STREAM_INVALID');
      await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: 'x'.repeat(10) });
      const over = await vault.writeChunk({ streamId: begin.streamId, seq: 2, content: 'y' });
      expect(over.ok).toBe(false);
      const abort = await vault.writeAbort({ streamId: begin.streamId });
      if (abort.ok) expect(abort.aborted).toBe(true);
      const again = await vault.writeAbort({ streamId: begin.streamId });
      if (again.ok) expect(again.aborted).toBe(false);
      const commit = await vault.writeCommit({ streamId: begin.streamId });
      expect(commit.ok).toBe(false);
      const tmpEntries = await fs.promises.readdir(path.join(libraryRoot, '.cindy-library', 'tmp'));
      expect(tmpEntries).toEqual([]);
    });
  });

  describe('list 游标分页', () => {
    it('recursive 分页可续且不重不漏;非递归只列单层', async () => {
      const vault = new LibraryVault({
        rootDir: () => libraryRoot,
        ghostId: 'test-ghost',
        limits: { listPageSize: 3 },
      });
      await vault.open();
      for (let i = 0; i < 7; i += 1) {
        await vault.write({ path: `canvases/c${i}/state.json`, content: `s${i}` });
      }
      await vault.write({ path: 'root.txt', content: 'r' });

      const seen: string[] = [];
      let cursor: string | null = null;
      for (;;) {
        const page = await vault.list({ recursive: true, cursor });
        if (!page.ok) throw new Error('list failed');
        seen.push(...page.entries.map((e) => e.path));
        if (!page.hasMore || page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      expect(seen.length).toBe(16);
      expect(new Set(seen).size).toBe(16);
      expect(seen).toEqual([...seen].sort());

      const flat = await vault.list({ path: 'canvases/c1' });
      if (flat.ok) expect(flat.entries.map((e) => e.path)).toEqual(['canvases/c1/state.json']);
      const compatible = await vault.list({ recursive: false });
      expect(compatible.ok).toBe(true);
    });
  });

  describe('delete / rename', () => {
    it('delete 幂等;递归删目录并核账;非空目录无 recursive 拒绝', async () => {
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'canvases/c1/a.png', content: 'aaa' });
      await vault.write({ path: 'canvases/c1/b.png', content: 'bb' });
      const deny = await vault.delete({ path: 'canvases/c1' });
      expect(deny.ok).toBe(false);
      if (!deny.ok) expect(deny.errorCode).toBe('ALREADY_EXISTS');
      const del = await vault.delete({ path: 'canvases/c1', recursive: true });
      expect(del.ok).toBe(true);
      const st = await vault.status();
      if (st.ok) {
        expect(st.fileCount).toBe(0);
        expect(st.usedBytes).toBe(0);
      }
      const again = await vault.delete({ path: 'canvases/c1' });
      if (again.ok) expect(again.existed).toBe(false);
    });

    it('rename:默认拒覆盖,overwrite 原子替换;源空目录剪枝', async () => {
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'canvases/c1/a.png', content: 'A' });
      await vault.write({ path: 'canvases/c1/b.png', content: 'B' });
      const conflict = await vault.rename({ from: 'canvases/c1/a.png', to: 'canvases/c1/b.png' });
      expect(conflict.ok).toBe(false);
      if (!conflict.ok) expect(conflict.errorCode).toBe('ALREADY_EXISTS');
      const ok = await vault.rename({ from: 'canvases/c1/a.png', to: 'canvases/c1/sub/b.png', overwrite: true });
      expect(ok.ok).toBe(true);
      const r = await vault.read({ path: 'canvases/c1/sub/b.png' });
      if (r.ok) expect(r.content).toBe('A');
      const gone = await vault.stat({ path: 'canvases/c1/a.png' });
      expect(gone.ok).toBe(false);
      const st = await vault.status();
      if (st.ok) expect(st.fileCount).toBe(2);
    });
  });

  describe('水位与状态', () => {
    it('磁盘低于保留水位 → DISK_FULL(读不受影响)', async () => {
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'a.txt', content: 'x' });
      diskFree = 512 * 1024 * 1024;
      const w = await vault.write({ path: 'b.txt', content: 'y' });
      expect(w.ok).toBe(false);
      if (!w.ok) expect(w.errorCode).toBe('DISK_FULL');
      const r = await vault.read({ path: 'a.txt' });
      expect(r.ok).toBe(true);
    });

    it('setReadonly → 写拒绝 LIBRARY_READONLY,读照常;clear 恢复', async () => {
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'a.txt', content: 'x' });
      vault.setReadonly('migration');
      const st = await vault.status();
      if (st.ok) expect(st.state).toBe('readonly');
      const w = await vault.write({ path: 'b.txt', content: 'y' });
      expect(w.ok).toBe(false);
      if (!w.ok) expect(w.errorCode).toBe('LIBRARY_READONLY');
      const r = await vault.read({ path: 'a.txt' });
      expect(r.ok).toBe(true);
      vault.clearReadonly();
      const w2 = await vault.write({ path: 'b.txt', content: 'y' });
      expect(w2.ok).toBe(true);
    });

    it('软水位只在 status 告警,不阻断写', async () => {
      const vault = new LibraryVault({
        rootDir: () => libraryRoot,
        ghostId: 'test-ghost',
        limits: { softLimitBytes: 2 },
      });
      await vault.open();
      await vault.write({ path: 'a.txt', content: 'xxxx' });
      const st = await vault.status();
      if (st.ok) expect(st.softLimitExceeded).toBe(true);
      const w = await vault.write({ path: 'b.txt', content: 'y' });
      expect(w.ok).toBe(true);
    });

    it('未 open 先操作 → LIBRARY_UNAVAILABLE(不当作空库)', async () => {
      const vault = makeVault();
      const w = await vault.write({ path: 'a.txt', content: 'x' });
      expect(w.ok).toBe(false);
      if (!w.ok) expect(w.errorCode).toBe('LIBRARY_UNAVAILABLE');
    });
  });

  describe('symlink 逃逸(能力探针)', () => {
    let probeDir: string;
    let supportsSymlink = false;

    beforeAll(async () => {
      probeDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-library-probe-'));
      try {
        await fs.promises.symlink(path.join(probeDir, 'self'), path.join(probeDir, 'link'));
        supportsSymlink = true;
      } catch {
        supportsSymlink = false;
      }
    });
    afterAll(async () => {
      await fs.promises.rm(probeDir, { recursive: true, force: true });
    });

    it('目标是符号链接拒绝写;中间目录指向根外拒绝读/写/删', async ({ skip }) => {
      if (!supportsSymlink) skip();
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'real.txt', content: 'x' });
      await fs.promises.symlink(
        path.join(libraryRoot, 'real.txt'),
        path.join(libraryRoot, 'alias.txt'),
      );
      const w = await vault.write({ path: 'alias.txt', content: 'y' });
      expect(w.ok).toBe(false);
      if (!w.ok) expect(w.errorCode).toBe('PATH_INVALID');
      await fs.promises.symlink(tmpRoot, path.join(libraryRoot, 'escape-door'));
      const w2 = await vault.write({ path: 'escape-door/stolen.txt', content: 'y' });
      expect(w2.ok).toBe(false);
      if (!w2.ok) expect(w2.errorCode).toBe('PATH_INVALID');
      const r = await vault.read({ path: 'escape-door/anything' });
      expect(r.ok).toBe(false);
      const d = await vault.delete({ path: 'escape-door/anything' });
      expect(d.ok).toBe(false);
      const compatible = await vault.list({ recursive: false });
      expect(compatible.ok).toBe(true);
      const strict = await vault.list({ recursive: false, strict: true });
      expect(strict.ok).toBe(false);
      if (!strict.ok) expect(strict.errorCode).toBe('LIBRARY_UNAVAILABLE');
    });
  });

  describe('read 路径 O_NOFOLLOW + identity 复核', () => {
    it('常规 blob 可读(真实 fs,正本 assets/<2>/<hash>/blob.ext)', async () => {
      const vault = makeVault();
      await vault.open();
      const rel = 'assets/ab/abc123def456abc123def456abc123de/blob.png';
      const body = 'pixel-bytes';
      const w = await vault.write({ path: rel, content: body });
      expect(w.ok).toBe(true);
      const r = await vault.read({ path: rel });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.content).toBe(body);
        expect(r.sha256).toBe(sha256Of(body));
        expect(r.bytes).toBe(Buffer.byteLength(body));
      }
      const hashed = await vault.hashFile(rel);
      expect(hashed).toEqual({ ok: true, path: rel, bytes: Buffer.byteLength(body), sha256: sha256Of(body) });
    });

    it('打开后目标 identity 变化 → INTERNAL 且不得返回字节', async () => {
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'assets/ab/deadbeefdeadbeefdeadbeefdeadbeef/blob.bin', content: 'secret' });
      let readCalled = false;
      const vaultSwap = makeVault({
        lstatForRead: async () => identityStub(6, true, 1, 1),
        openForRead: async () =>
          fakeReadHandle({
            statSize: 6,
            data: Buffer.from('secret'),
            ino: 999,
            readSpy: () => {
              readCalled = true;
            },
          }),
      });
      await vaultSwap.open();
      const r = await vaultSwap.read({ path: 'assets/ab/deadbeefdeadbeefdeadbeefdeadbeef/blob.bin' });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errorCode).toBe('INTERNAL');
      expect(r).not.toHaveProperty('content');
      expect(readCalled).toBe(false);
    });

    it('ino=0 身份不可用 → fail-closed INTERNAL,不得返回字节', async () => {
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'assets/cd/cafecafecafecafecafecafecafecafe/blob.bin', content: 'leak' });
      let readCalled = false;
      const vaultZero = makeVault({
        lstatForRead: async () => identityStub(4, true, 0, 1),
        openForRead: async () =>
          fakeReadHandle({
            statSize: 4,
            data: Buffer.from('leak'),
            ino: 0,
            readSpy: () => {
              readCalled = true;
            },
          }),
      });
      await vaultZero.open();
      const r = await vaultZero.read({ path: 'assets/cd/cafecafecafecafecafecafecafecafe/blob.bin' });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errorCode).toBe('INTERNAL');
      expect(r).not.toHaveProperty('content');
      expect(readCalled).toBe(false);
    });

    it('openForRead 收到 O_RDONLY|O_NOFOLLOW;失败不得回落无复核 read', async () => {
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'assets/ef/efefefefefefefefefefefefefefefef/blob.bin', content: 'payload' });
      const seenFlags: number[] = [];
      const vaultFlags = makeVault({
        lstatForRead: async () => identityStub(7, true, 1, 1),
        openForRead: async (_abs, flags) => {
          seenFlags.push(flags);
          const err = new Error('ELOOP') as NodeJS.ErrnoException;
          err.code = 'ELOOP';
          throw err;
        },
      });
      await vaultFlags.open();
      const r = await vaultFlags.read({ path: 'assets/ef/efefefefefefefefefefefefefefefef/blob.bin' });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errorCode).toBe('INTERNAL');
      expect(r).not.toHaveProperty('content');
      expect(seenFlags).toHaveLength(1);
      expect(seenFlags[0] & fs.constants.O_RDONLY).toBe(fs.constants.O_RDONLY);
      if (typeof fs.constants.O_NOFOLLOW === 'number') {
        expect(seenFlags[0] & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW);
      }
    });
  });

  describe('Win32 瞬时锁冲突退避重试与概览串行读 (#14943)', () => {
    const errno = (code: string, message = code): NodeJS.ErrnoException =>
      Object.assign(new Error(message), { code });

    async function findStreamFile(streamId: string): Promise<string> {
      const found: string[] = [];
      const walk = async (dir: string): Promise<void> => {
        for (const ent of await fs.promises.readdir(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) await walk(full);
          else if (ent.name === `${streamId}.stream`) found.push(full);
        }
      };
      await walk(tmpRoot);
      if (found.length !== 1) throw new Error(`expected 1 staged stream file, got ${found.length}`);
      return found[0];
    }

    async function driveFakeRetryTimers<T>(start: () => Promise<T>): Promise<T> {
      let settled = false;
      let wake: (() => void) | null = null;
      const notify = () => {
        const fn = wake;
        wake = null;
        fn?.();
      };
      const fakeSetTimeout = globalThis.setTimeout;
      const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        cb: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        const handle = fakeSetTimeout(cb, ms, ...args);
        notify();
        return handle;
      }) as typeof globalThis.setTimeout);

      try {
        const pending = start().finally(() => {
          settled = true;
          notify();
        });
        pending.catch(() => {});
        while (!settled) {
          if (vi.getTimerCount() > 0) {
            await vi.advanceTimersToNextTimerAsync();
          } else {
            await new Promise<void>((resolve) => {
              if (settled || vi.getTimerCount() > 0) {
                resolve();
                return;
              }
              wake = resolve;
            });
          }
        }
        return await pending;
      } finally {
        timeoutSpy.mockRestore();
      }
    }

    function watchNextFakeTimer(): { timerScheduled: Promise<void>; dispose: () => void } {
      let resolveTimer!: () => void;
      const timerScheduled = new Promise<void>((resolve) => { resolveTimer = resolve; });
      const fakeSetTimeout = globalThis.setTimeout;
      const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        cb: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        const handle = fakeSetTimeout(cb, ms, ...args);
        resolveTimer();
        return handle;
      }) as typeof globalThis.setTimeout);
      return { timerScheduled, dispose: () => spy.mockRestore() };
    }

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      nativeReplace.mockReset();
    });

    it.each(['clear', 'mark'] as const)('win32 孤立状态 %s 退避期间撤销宿主准入时不发布', async (operation) => {
      let admitted = true;
      const assertCurrent = vi.fn(async () => admitted);
      const vault = makeVault({ assertCurrent });
      await vault.open();
      expect(await vault.markOrphaned('原标记')).toBeNull();
      const metaDir = path.join(libraryRoot, '.cindy-library');
      const statePath = libraryOrphanStateFile(metaDir, 'test-ghost', vault.getMeta()!.createdAt);
      const originalState = await fs.promises.readFile(statePath, 'utf8');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const realRename = fs.promises.rename.bind(fs.promises);
      let attempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (to === statePath && ++attempts === 1) throw errno('EPERM');
        await realRename(from, to);
      });
      const timer = watchNextFakeTimer();
      const result = operation === 'clear' ? vault.clearOrphaned() : vault.markOrphaned('不应发布');
      await timer.timerScheduled;
      timer.dispose();
      admitted = false;
      await vi.runOnlyPendingTimersAsync();
      expect(await result).toMatchObject({ ok: false });
      expect(attempts).toBe(1);
      expect(vault.getMeta()?.orphaned?.name).toBe('原标记');
      expect(await fs.promises.readFile(statePath, 'utf8')).toBe(originalState);
      expect(await fs.promises.readdir(path.join(metaDir, 'tmp'))).toEqual([]);
    });

    it('首次 open 写 meta 退避期间 .cindy-library 被换成外部链接时停止重试，不覆盖外部 meta.json', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const metaDir = path.join(libraryRoot, '.cindy-library');
      const metaTarget = path.join(metaDir, 'meta.json');
      const outsideMetaDir = path.join(tmpRoot, 'outside', '.cindy-library');
      const outsideMeta = path.join(outsideMetaDir, 'meta.json');
      const realRename = fs.promises.rename.bind(fs.promises);
      let metaAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === metaTarget) {
          metaAttempts += 1;
          if (metaAttempts === 1) {
            await fs.promises.mkdir(path.join(outsideMetaDir, 'tmp'), { recursive: true });
            await fs.promises.writeFile(outsideMeta, 'OUTSIDE-SENTINEL');
            await realRename(src, path.join(outsideMetaDir, 'tmp', path.basename(String(src))));
            await realRename(metaDir, path.join(tmpRoot, 'parked-meta-dir'));
            await fs.promises.symlink(outsideMetaDir, metaDir, 'junction');
            throw errno('EPERM', 'defender lock');
          }
        }
        await realRename(src, dst);
      });

      const vault = makeVault();
      const res = await driveFakeRetryTimers(() => vault.open());
      expect(res).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
      expect(metaAttempts).toBe(1);
      expect(await fs.promises.readFile(outsideMeta, 'utf8')).toBe('OUTSIDE-SENTINEL');
    });

    it.each([2, 5] as const)(
      'win32 write(atomicWrite) 前 %i 次 rename 抛 EPERM 后恢复成功并每次校验 assertCurrent',
      async (failures) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
        const assertCurrent = vi.fn();
        const vault = makeVault({ assertCurrent });
        await vault.open();

        const target = path.join(libraryRoot, 'docs', 'retry.txt');
        const realRename = fs.promises.rename.bind(fs.promises);
        let targetAttempts = 0;
        vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
          if (String(dst) === target) {
            targetAttempts += 1;
            if (targetAttempts <= failures) throw errno('EPERM', 'defender lock');
          }
          await realRename(src, dst);
        });

        const res = await driveFakeRetryTimers(() => vault.write({ path: 'docs/retry.txt', content: 'recovered' }));
        expect(res).toMatchObject({ ok: true, path: 'docs/retry.txt', bytes: 9 });
        expect(targetAttempts).toBe(failures + 1);
        expect(assertCurrent).toHaveBeenCalledTimes(failures);
        expect(await fs.promises.readFile(target, 'utf8')).toBe('recovered');
      },
    );

    it('win32 write 重试耗尽返回 INTERNAL + retryable: true；非 win32 与 ENOENT 不重试', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const assertCurrent = vi.fn();
      const vault = makeVault({ assertCurrent });
      await vault.open();

      const target = path.join(libraryRoot, 'exhaust.txt');
      const realRename = fs.promises.rename.bind(fs.promises);
      let attempts = 0;
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === target) {
          attempts += 1;
          throw errno('EPERM', 'persistent lock');
        }
        await realRename(src, dst);
      });

      const exhausted = await driveFakeRetryTimers(() => vault.write({ path: 'exhaust.txt', content: 'x' }));
      expect(exhausted).toMatchObject({ ok: false, errorCode: 'INTERNAL', retryable: true });
      expect(attempts).toBe(7);
      expect(assertCurrent).toHaveBeenCalledTimes(6);

      platform.mockReturnValue('darwin');
      attempts = 0;
      assertCurrent.mockClear();
      const darwinFail = await vault.write({ path: 'exhaust.txt', content: 'x' });
      expect(darwinFail).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
      expect(darwinFail.ok === false && darwinFail.retryable).toBeUndefined();
      expect(attempts).toBe(1);
      expect(assertCurrent).not.toHaveBeenCalled();

      platform.mockReturnValue('win32');
      attempts = 0;
      renameSpy.mockImplementation(async (src, dst) => {
        if (String(dst) === target) {
          attempts += 1;
          throw errno('ENOENT', 'missing');
        }
        await realRename(src, dst);
      });
      const enoentFail = await vault.write({ path: 'exhaust.txt', content: 'x' });
      expect(enoentFail).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
      expect(enoentFail.ok === false && enoentFail.retryable).toBeUndefined();
      expect(attempts).toBe(1);
      expect(assertCurrent).not.toHaveBeenCalled();
    });

    it('win32 writeCommit(:1386 rename 与 :1388 replaceFile) 命中瞬时锁后退避恢复', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const assertCurrent = vi.fn();
      const vault = makeVault({ assertCurrent });
      await vault.open();

      const begin = await vault.writeBegin({ path: 'stream/item.bin', totalBytes: 5 });
      if (!begin.ok) throw new Error(begin.message);
      await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: 'hello' });

      const target = path.join(libraryRoot, 'stream', 'item.bin');
      const realRename = fs.promises.rename.bind(fs.promises);
      let stageAttempts = 0;
      let publishAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(src).endsWith('.stream')) {
          stageAttempts += 1;
          if (stageAttempts <= 2) throw errno('EPERM', 'stage lock');
        } else if (String(dst) === target) {
          publishAttempts += 1;
          if (publishAttempts <= 2) throw errno('EBUSY', 'publish lock');
        }
        await realRename(src, dst);
      });

      const committed = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin.streamId }));
      expect(committed).toMatchObject({ ok: true, path: 'stream/item.bin', bytes: 5 });
      expect(stageAttempts).toBe(3);
      expect(publishAttempts).toBe(3);
      expect(assertCurrent).toHaveBeenCalledTimes(7);
      expect(await fs.promises.readFile(target, 'utf8')).toBe('hello');
    });

    it('win32 writeCommit 发布退避期间待发布文件被原子替换时中止，不发布替换内容、旧目标保留', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();
      expect(await vault.write({ path: 'stream/keep.bin', content: 'old!!' })).toMatchObject({ ok: true });

      const begin = await vault.writeBegin({ path: 'stream/keep.bin', totalBytes: 5 });
      if (!begin.ok) throw new Error(begin.message);
      await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: 'hello' });

      const target = path.join(libraryRoot, 'stream', 'keep.bin');
      const realRename = fs.promises.rename.bind(fs.promises);
      let publishAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === target) {
          publishAttempts += 1;
          if (publishAttempts === 1) {
            const swap = path.join(path.dirname(String(src)), 'swap.tmp');
            await fs.promises.writeFile(swap, 'evil!');
            await realRename(swap, src);
            throw errno('EBUSY', 'publish lock');
          }
        }
        await realRename(src, dst);
      });

      const committed = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin.streamId }));
      expect(committed).toMatchObject({ ok: false });
      expect(publishAttempts).toBe(1);
      expect(await fs.promises.readFile(target, 'utf8')).toBe('old!!');
      expect((await fs.promises.readdir(path.dirname(target))).filter(n => n.startsWith('.cindy-library-publish-'))).toEqual([]);
    });

    it('win32 writeCommit 首次搬运(暂存→待发布)退避期间暂存文件被原子替换时中止，不发布替换内容、旧目标保留', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();
      expect(await vault.write({ path: 'stream/keep.bin', content: 'old!!' })).toMatchObject({ ok: true });

      const begin = await vault.writeBegin({ path: 'stream/keep.bin', totalBytes: 5 });
      if (!begin.ok) throw new Error(begin.message);
      await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: 'hello' });

      const target = path.join(libraryRoot, 'stream', 'keep.bin');
      const realRename = fs.promises.rename.bind(fs.promises);
      let moveAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (path.basename(String(dst)).startsWith('.cindy-library-publish-')) {
          moveAttempts += 1;
          if (moveAttempts === 1) {
            const swap = `${String(src)}.swap`;
            await fs.promises.writeFile(swap, 'evil!');
            await realRename(swap, src);
            throw errno('EBUSY', 'stage lock');
          }
        }
        await realRename(src, dst);
      });

      const committed = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin.streamId }));
      expect(committed).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
      expect(moveAttempts).toBe(1);
      expect(await fs.promises.readFile(target, 'utf8')).toBe('old!!');
      expect((await fs.promises.readdir(path.dirname(target))).filter(n => n.startsWith('.cindy-library-publish-'))).toEqual([]);
    });

    it('win32 writeCommit 重试耗尽保留流后、两次提交之间 .stream 被同长度文件原子替换时，第二次提交中止且不复用旧摘要、旧目标保留', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();
      expect(await vault.write({ path: 'stream/keep.bin', content: 'old!!' })).toMatchObject({ ok: true });

      const begin = await vault.writeBegin({ path: 'stream/keep.bin', totalBytes: 5 });
      if (!begin.ok) throw new Error(begin.message);
      await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: 'hello' });

      const target = path.join(libraryRoot, 'stream', 'keep.bin');
      const realRename = fs.promises.rename.bind(fs.promises);
      let blockTarget = true;
      let stagedPath = '';
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(src).endsWith('.stream')) stagedPath = String(src);
        if (blockTarget && String(dst) === target) throw errno('EBUSY', 'publishing locked');
        await realRename(src, dst);
      });
      const exhausted = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin.streamId }));
      expect(exhausted).toMatchObject({ ok: false, errorCode: 'INTERNAL', retryable: true });
      expect(stagedPath).not.toBe('');
      expect(await fs.promises.readFile(stagedPath, 'utf8')).toBe('hello');

      const swap = `${stagedPath}.swap`;
      await fs.promises.writeFile(swap, 'evil!');
      await realRename(swap, stagedPath);
      blockTarget = false;

      const retried = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin.streamId }));
      expect(retried).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
      expect(retried.ok === false && retried.retryable).toBeUndefined();
      expect(await fs.promises.readFile(target, 'utf8')).toBe('old!!');
      expect(await vault.writeCommit({ streamId: begin.streamId })).toMatchObject({
        ok: false,
        errorCode: 'STREAM_INVALID',
      });
      renameSpy.mockRestore();
    });

    it('win32 clean 账本重开后首次 writeCommit 的用量检查点退避期间 .stream 被同长度文件原子替换时中止，不发布替换内容、不回执摘要', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const seed = makeVault();
      await seed.open();
      expect(await seed.write({ path: 'stream/keep.bin', content: 'old!!' })).toMatchObject({ ok: true });
      await seed.invalidate();
      const vault = makeVault();
      await vault.open();
      const begin = await vault.writeBegin({ path: 'stream/keep.bin', totalBytes: 5 });
      if (!begin.ok) throw new Error(begin.message);
      expect(await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: 'GOOD!' })).toMatchObject({ ok: true });

      const target = path.join(libraryRoot, 'stream', 'keep.bin');
      const usageFile = path.join(libraryRoot, '.cindy-library', 'usage.json');
      const stagedPath = await findStreamFile(begin.streamId);
      const realRename = fs.promises.rename.bind(fs.promises);
      let usageAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === usageFile && usageAttempts === 0) {
          usageAttempts += 1;
          const swap = `${stagedPath}.swap`;
          await fs.promises.writeFile(swap, 'EVIL!');
          await realRename(swap, stagedPath);
          throw errno('EPERM', 'usage ledger lock');
        }
        await realRename(src, dst);
      });

      const committed = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin.streamId }));
      expect(usageAttempts).toBe(1);
      expect(committed).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
      expect(await fs.promises.readFile(target, 'utf8')).toBe('old!!');
      expect(await vault.writeCommit({ streamId: begin.streamId })).toMatchObject({ ok: false, errorCode: 'STREAM_INVALID' });
    });

    it('分块之间 .stream 被同长度文件原子替换时，下一块拒绝追加并中止流，不发布拼接内容', async () => {
      const vault = makeVault();
      await vault.open();
      expect(await vault.write({ path: 'stream/keep.bin', content: 'old!!!' })).toMatchObject({ ok: true });
      const begin = await vault.writeBegin({ path: 'stream/keep.bin', totalBytes: 6 });
      if (!begin.ok) throw new Error(begin.message);
      expect(await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: 'GOO' })).toMatchObject({ ok: true });
      const stagedPath = await findStreamFile(begin.streamId);
      const swap = `${stagedPath}.swap`;
      await fs.promises.writeFile(swap, 'EVI');
      await fs.promises.rename(swap, stagedPath);

      expect(await vault.writeChunk({ streamId: begin.streamId, seq: 2, content: 'D!!' })).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
      expect(await vault.writeCommit({ streamId: begin.streamId })).toMatchObject({ ok: false, errorCode: 'STREAM_INVALID' });
      expect(await fs.promises.readFile(path.join(libraryRoot, 'stream', 'keep.bin'), 'utf8')).toBe('old!!!');
    });

    it('win32 write 原子就位(临时文件→目标)退避期间临时文件被原子替换时中止，不就位替换内容、旧目标保留', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();
      expect(await vault.write({ path: 'docs/keep.txt', content: 'old!!' })).toMatchObject({ ok: true });

      const target = path.join(libraryRoot, 'docs', 'keep.txt');
      const realRename = fs.promises.rename.bind(fs.promises);
      let placeAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === target) {
          placeAttempts += 1;
          if (placeAttempts === 1) {
            const swap = `${String(src)}.swap`;
            await fs.promises.writeFile(swap, 'evil!');
            await realRename(swap, src);
            throw errno('EBUSY', 'place lock');
          }
        }
        await realRename(src, dst);
      });

      const written = await driveFakeRetryTimers(() => vault.write({ path: 'docs/keep.txt', content: 'new!!' }));
      expect(written).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
      expect(placeAttempts).toBe(1);
      expect(await fs.promises.readFile(target, 'utf8')).toBe('old!!');
    });

    it.each(['delete-file', 'delete-dir', 'rename-overwrite', 'rename-exclusive'] as const)(
      'win32 %s 热点遇瞬时锁后退避重试并成功',
      async (mode) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
        const assertCurrent = vi.fn();
        const vault = makeVault({ assertCurrent });
        await vault.open();
        await vault.write({ path: 'dir/a.txt', content: 'aaa' });
        await vault.write({ path: 'dir/b.txt', content: 'bbb' });

        if (mode === 'delete-file') {
          const target = path.join(libraryRoot, 'dir', 'a.txt');
          const realUnlink = fs.promises.unlink.bind(fs.promises);
          let attempts = 0;
          vi.spyOn(fs.promises, 'unlink').mockImplementation(async (p) => {
            if (String(p) === target) {
              attempts += 1;
              if (attempts <= 2) throw errno('EACCES');
            }
            await realUnlink(p);
          });
          const r = await driveFakeRetryTimers(() => vault.delete({ path: 'dir/a.txt' }));
          expect(r).toEqual({ ok: true, path: 'dir/a.txt', existed: true });
          expect(attempts).toBe(3);
          expect(assertCurrent).toHaveBeenCalledTimes(2);
        } else if (mode === 'delete-dir') {
          const target = path.join(libraryRoot, 'dir');
          const realRm = fs.promises.rm.bind(fs.promises);
          let attempts = 0;
          vi.spyOn(fs.promises, 'rm').mockImplementation(async (p, opts) => {
            if (String(p) === target) {
              attempts += 1;
              if (attempts <= 2) throw errno('EBUSY');
            }
            await realRm(p, opts);
          });
          const r = await driveFakeRetryTimers(() => vault.delete({ path: 'dir', recursive: true }));
          expect(r).toEqual({ ok: true, path: 'dir', existed: true });
          expect(attempts).toBe(3);
          expect(assertCurrent).toHaveBeenCalledTimes(2);
        } else if (mode === 'rename-overwrite') {
          const target = path.join(libraryRoot, 'dir', 'b.txt');
          const realRename = fs.promises.rename.bind(fs.promises);
          let attempts = 0;
          vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
            if (String(dst) === target) {
              attempts += 1;
              if (attempts <= 2) throw errno('EPERM');
            }
            await realRename(src, dst);
          });
          const r = await driveFakeRetryTimers(() => vault.rename({ from: 'dir/a.txt', to: 'dir/b.txt', overwrite: true }));
          expect(r).toEqual({ ok: true, from: 'dir/a.txt', to: 'dir/b.txt' });
          expect(attempts).toBe(3);
          expect(assertCurrent).toHaveBeenCalledTimes(2);
          expect(await fs.promises.readFile(target, 'utf8')).toBe('aaa');
        } else {
          const srcPath = path.join(libraryRoot, 'dir', 'a.txt');
          const dstPath = path.join(libraryRoot, 'dir', 'c.txt');
          const realLink = fs.promises.link.bind(fs.promises);
          const realUnlink = fs.promises.unlink.bind(fs.promises);
          let linkAttempts = 0;
          let unlinkAttempts = 0;
          vi.spyOn(fs.promises, 'link').mockImplementation(async (src, dst) => {
            if (String(dst) === dstPath) {
              linkAttempts += 1;
              if (linkAttempts <= 2) throw errno('EPERM');
            }
            await realLink(src, dst);
          });
          vi.spyOn(fs.promises, 'unlink').mockImplementation(async (p) => {
            if (String(p) === srcPath) {
              unlinkAttempts += 1;
              if (unlinkAttempts <= 2) throw errno('EBUSY');
            }
            await realUnlink(p);
          });
          const r = await driveFakeRetryTimers(() => vault.rename({ from: 'dir/a.txt', to: 'dir/c.txt' }));
          expect(r).toEqual({ ok: true, from: 'dir/a.txt', to: 'dir/c.txt' });
          expect(linkAttempts).toBe(3);
          expect(unlinkAttempts).toBe(3);
          expect(assertCurrent).toHaveBeenCalledTimes(4);
          expect(await fs.promises.readFile(dstPath, 'utf8')).toBe('aaa');
        }
      },
    );

    it('重试等待期间 vault 被 invalidate 即立即中止，不再执行后续 rename 且不标 retryable', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();

      const target = path.join(libraryRoot, 'aborted.txt');
      const realRename = fs.promises.rename.bind(fs.promises);
      let hitFirstFailure!: () => void;
      const firstFailure = new Promise<void>((resolve) => { hitFirstFailure = resolve; });
      let attempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === target) {
          attempts += 1;
          hitFirstFailure();
          throw errno('EPERM', 'locked');
        }
        await realRename(src, dst);
      });

      const timerWatch = watchNextFakeTimer();
      const pendingWrite = vault.write({ path: 'aborted.txt', content: 'should-not-land' });
      try {
        await firstFailure;
        await Promise.race([
          timerWatch.timerScheduled,
          pendingWrite.then(() => { throw new Error('write settled before scheduling retry timer'); }),
        ]);
        const pendingInvalidate = vault.invalidate(false);
        await vi.advanceTimersToNextTimerAsync();
        const res = await pendingWrite;
        await pendingInvalidate;

        expect(attempts).toBe(1);
        expect(res).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
        expect(res.ok === false && res.retryable).toBeUndefined();
        expect(fs.existsSync(target)).toBe(false);
      } finally {
        timerWatch.dispose();
        await pendingWrite.catch(() => {});
      }
    });

    it('win32 writeCommit replaceFile 命中 native helper (os error 32) 重试恢复，且 finally 清理受锁时不吞掉 retryable: true', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const assertCurrent = vi.fn();
      const vault = makeVault({ assertCurrent });
      await vault.open();

      const begin1 = await vault.writeBegin({ path: 'native/a.bin', totalBytes: 3 });
      if (!begin1.ok) throw new Error(begin1.message);
      await vault.writeChunk({ streamId: begin1.streamId, seq: 1, content: 'abc' });

      const target1 = path.join(libraryRoot, 'native', 'a.bin');
      const realRename = fs.promises.rename.bind(fs.promises);
      let nativeAttempts = 0;
      nativeReplace.mockImplementation(async (src, dst) => {
        nativeAttempts += 1;
        if (nativeAttempts <= 2) {
          throw Object.assign(new Error('Command failed'), {
            code: 1,
            stderr: 'atomic directory entry replacement failed: sharing violation (os error 32)',
          });
        }
        await realRename(src, dst);
      });
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === target1) throw errno('EPERM', 'cannot overwrite');
        await realRename(src, dst);
      });
      const okRes = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin1.streamId }));
      expect(okRes).toMatchObject({ ok: true, path: 'native/a.bin', bytes: 3 });
      expect(nativeAttempts).toBe(3);
      expect(assertCurrent).toHaveBeenCalledTimes(5);
      expect(await fs.promises.readFile(target1, 'utf8')).toBe('abc');

      const begin2 = await vault.writeBegin({ path: 'native/b.bin', totalBytes: 3 });
      if (!begin2.ok) throw new Error(begin2.message);
      await vault.writeChunk({ streamId: begin2.streamId, seq: 1, content: 'xyz' });

      const target2 = path.join(libraryRoot, 'native', 'b.bin');
      let blockTarget2 = true;
      renameSpy.mockImplementation(async (src, dst) => {
        if (blockTarget2 && String(dst) === target2) throw errno('EBUSY', 'publishing locked');
        await realRename(src, dst);
      });
      const exhausted = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin2.streamId }));
      expect(exhausted).toMatchObject({ ok: false, errorCode: 'INTERNAL', retryable: true });
      expect(await vault.writeChunk({ streamId: begin2.streamId, seq: 2, content: '' })).toMatchObject({
        ok: false,
        errorCode: 'STREAM_INVALID',
      });
      blockTarget2 = false;
      const retried = await vault.writeCommit({ streamId: begin2.streamId });
      expect(retried).toMatchObject({
        ok: true,
        path: 'native/b.bin',
        bytes: 3,
        sha256: sha256Of('xyz'),
      });
      expect(await fs.promises.readFile(target2, 'utf8')).toBe('xyz');

      const begin3 = await vault.writeBegin({ path: 'native/c.bin', totalBytes: 3 });
      if (!begin3.ok) throw new Error(begin3.message);
      await vault.writeChunk({ streamId: begin3.streamId, seq: 1, content: 'uvw' });

      const target3 = path.join(libraryRoot, 'native', 'c.bin');
      renameSpy.mockImplementation(async (src, dst) => {
        if (String(dst) === target3) throw errno('EBUSY', 'publishing locked');
        if (String(src).includes('.cindy-library-publish-') && String(dst).endsWith('.stream')) {
          throw errno('EPERM', 'restore locked');
        }
        await realRename(src, dst);
      });
      const realRm = fs.promises.rm.bind(fs.promises);
      const rmSpy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (p, opts) => {
        if (String(p).includes('.cindy-library-publish-')) throw errno('EPERM', 'cleanup locked');
        await realRm(p, opts);
      });
      const unrecoverable = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin3.streamId }));
      expect(unrecoverable).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
      expect(unrecoverable.ok === false && unrecoverable.retryable).toBeUndefined();
      expect(await vault.writeCommit({ streamId: begin3.streamId })).toMatchObject({
        ok: false,
        errorCode: 'STREAM_INVALID',
      });
      rmSpy.mockRestore();
      renameSpy.mockRestore();
    });

    it('win32 rename 退避期间源文件被原子替换时中止重试并保留新文件；link 已就位后 unlink 耗尽不标 retryable', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();

      expect(await vault.write({ path: 'swap/src.txt', content: 'old-content' })).toMatchObject({ ok: true });
      const srcPath = path.join(libraryRoot, 'swap', 'src.txt');
      const dstPath = path.join(libraryRoot, 'swap', 'dst.txt');
      const realUnlink = fs.promises.unlink.bind(fs.promises);
      let unlinkAttempts = 0;
      let hitFirstUnlink!: () => void;
      const firstUnlinkHit = new Promise<void>((resolve) => { hitFirstUnlink = resolve; });
      const unlinkSpy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (p) => {
        if (String(p) === srcPath) {
          unlinkAttempts += 1;
          if (unlinkAttempts === 1) {
            hitFirstUnlink();
            throw errno('EPERM', 'source locked');
          }
        }
        await realUnlink(p);
      });
      const timerWatch = watchNextFakeTimer();
      const pendingRename = vault.rename({ from: 'swap/src.txt', to: 'swap/dst.txt' });
      try {
        await firstUnlinkHit;
        await Promise.race([
          timerWatch.timerScheduled,
          pendingRename.then(() => { throw new Error('rename settled before scheduling unlink retry timer'); }),
        ]);
        const replacementTmp = path.join(libraryRoot, 'swap', '.editor-atomic-save.tmp');
        await fs.promises.writeFile(replacementTmp, 'new-user-save');
        await fs.promises.rename(replacementTmp, srcPath);

        await vi.advanceTimersToNextTimerAsync();
        const res = await pendingRename;
        expect(unlinkAttempts).toBe(1);
        expect(res).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
        expect(res.ok === false && res.retryable).toBeUndefined();
        expect(await fs.promises.readFile(srcPath, 'utf8')).toBe('new-user-save');
        expect(await fs.promises.readFile(dstPath, 'utf8')).toBe('old-content');
      } finally {
        timerWatch.dispose();
        unlinkSpy.mockRestore();
        await pendingRename.catch(() => {});
      }

      expect(await vault.write({ path: 'exhaust/src.txt', content: 'stay' })).toMatchObject({ ok: true });
      const exhaustSrc = path.join(libraryRoot, 'exhaust', 'src.txt');
      const exhaustSpy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (p) => {
        if (String(p) === exhaustSrc) throw errno('EPERM', 'still locked');
        await realUnlink(p);
      });
      try {
        const exhausted = await driveFakeRetryTimers(() =>
          vault.rename({ from: 'exhaust/src.txt', to: 'exhaust/dst.txt' }),
        );
        expect(exhausted).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
        expect(exhausted.ok === false && exhausted.retryable).toBeUndefined();
      } finally {
        exhaustSpy.mockRestore();
      }

      expect(await vault.write({ path: 'ow/src.txt', content: 'v1' })).toMatchObject({ ok: true });
      expect(await vault.write({ path: 'ow/dst.txt', content: 'old-dst' })).toMatchObject({ ok: true });
      const owSrc = path.join(libraryRoot, 'ow', 'src.txt');
      const owDst = path.join(libraryRoot, 'ow', 'dst.txt');
      const realRename = fs.promises.rename.bind(fs.promises);
      let owAttempts = 0;
      let hitOwRename!: () => void;
      const owRenameHit = new Promise<void>((resolve) => { hitOwRename = resolve; });
      const owSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (s, d) => {
        if (String(s) === owSrc && String(d) === owDst) {
          owAttempts += 1;
          if (owAttempts === 1) {
            hitOwRename();
            throw errno('EPERM', 'dst locked');
          }
        }
        await realRename(s, d);
      });
      const owTimer = watchNextFakeTimer();
      const pendingOw = vault.rename({ from: 'ow/src.txt', to: 'ow/dst.txt', overwrite: true });
      try {
        await owRenameHit;
        await Promise.race([
          owTimer.timerScheduled,
          pendingOw.then(() => { throw new Error('overwrite rename settled before scheduling retry timer'); }),
        ]);
        const owTmp = path.join(libraryRoot, 'ow', '.editor-atomic-save.tmp');
        await fs.promises.writeFile(owTmp, 'v2-user-save');
        await realRename(owTmp, owSrc);

        await vi.advanceTimersToNextTimerAsync();
        const owRes = await pendingOw;
        expect(owAttempts).toBe(1);
        expect(owRes).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
        expect(owRes.ok === false && owRes.retryable).toBeUndefined();
        expect(await fs.promises.readFile(owSrc, 'utf8')).toBe('v2-user-save');
        expect(await fs.promises.readFile(owDst, 'utf8')).toBe('old-dst');
      } finally {
        owTimer.dispose();
        owSpy.mockRestore();
        await pendingOw.catch(() => {});
      }
    });

    it('win32 非覆盖 rename 已 link、首次 unlink 遇锁后退避期间目标被原子替换时保留源文件', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();
      expect(await vault.write({ path: 'lk/src.txt', content: 'original' })).toMatchObject({ ok: true });
      const srcPath = path.join(libraryRoot, 'lk', 'src.txt');
      const dstPath = path.join(libraryRoot, 'lk', 'dst.txt');
      const realUnlink = fs.promises.unlink.bind(fs.promises);
      let unlinkAttempts = 0;
      let hitFirstUnlink!: () => void;
      const firstUnlinkHit = new Promise<void>((resolve) => { hitFirstUnlink = resolve; });
      const unlinkSpy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (p) => {
        if (String(p) === srcPath) {
          unlinkAttempts += 1;
          if (unlinkAttempts === 1) {
            hitFirstUnlink();
            throw errno('EPERM', 'source locked');
          }
        }
        await realUnlink(p);
      });
      const timerWatch = watchNextFakeTimer();
      const pendingRename = vault.rename({ from: 'lk/src.txt', to: 'lk/dst.txt' });
      try {
        await firstUnlinkHit;
        await Promise.race([
          timerWatch.timerScheduled,
          pendingRename.then(() => { throw new Error('rename settled before scheduling unlink retry timer'); }),
        ]);
        const replacementTmp = path.join(libraryRoot, 'lk', '.editor-atomic-save.tmp');
        await fs.promises.writeFile(replacementTmp, 'editor-save');
        await fs.promises.rename(replacementTmp, dstPath);

        await vi.advanceTimersToNextTimerAsync();
        const res = await pendingRename;
        expect(unlinkAttempts).toBe(1);
        expect(res).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
        expect(await fs.promises.readFile(srcPath, 'utf8')).toBe('original');
        expect(await fs.promises.readFile(dstPath, 'utf8')).toBe('editor-save');
      } finally {
        timerWatch.dispose();
        unlinkSpy.mockRestore();
        await pendingRename.catch(() => {});
      }
    });

    it('win32 rename 后批量账本落盘退避期间源祖先被换成库外链接时，不剪枝库外空目录', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();
      expect(await vault.write({ path: 'mv/deep/src.txt', content: 'payload' })).toMatchObject({ ok: true });

      const usageFile = path.join(libraryRoot, '.cindy-library', 'usage.json');
      const realRename = fs.promises.rename.bind(fs.promises);
      let usagePersists = 0;
      let swapOnNextPersist = false;
      const outside = path.join(tmpRoot, 'outside-prune');
      await fs.promises.mkdir(path.join(outside, 'deep'), { recursive: true });
      const mv = path.join(libraryRoot, 'mv');
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (s, d) => {
        if (String(d) === usageFile) {
          usagePersists += 1;
          if (swapOnNextPersist) {
            swapOnNextPersist = false;
            await realRename(mv, path.join(libraryRoot, 'mv-old'));
            await fs.promises.symlink(outside, mv, 'junction');
            throw errno('EPERM', 'usage ledger lock');
          }
        }
        await realRename(s, d);
      });
      let n = 0;
      while (usagePersists === 0 && n < 64) {
        expect(await vault.write({ path: `fill/${n}.txt`, content: 'x' })).toMatchObject({ ok: true });
        n += 1;
      }
      expect(usagePersists).toBeGreaterThan(0);
      for (let i = 0; i < 31; i += 1) {
        expect(await vault.write({ path: `fill/${n + i}.txt`, content: 'x' })).toMatchObject({ ok: true });
      }
      const before = usagePersists;
      swapOnNextPersist = true;

      const res = await driveFakeRetryTimers(() => vault.rename({ from: 'mv/deep/src.txt', to: 'keep/dst.txt' }));
      expect(usagePersists).toBeGreaterThan(before);
      expect(res).toMatchObject({ ok: true });
      expect(await fs.promises.readFile(path.join(libraryRoot, 'keep', 'dst.txt'), 'utf8')).toBe('payload');
      expect(fs.existsSync(path.join(outside, 'deep'))).toBe(true);
    });

    it('win32 rename 后批量账本落盘退避期间整个库根被换成库外链接时，不剪枝库外同名空目录', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();
      expect(await vault.write({ path: 'mv/deep/src.txt', content: 'payload' })).toMatchObject({ ok: true });

      const usageFile = path.join(libraryRoot, '.cindy-library', 'usage.json');
      const realRename = fs.promises.rename.bind(fs.promises);
      let usagePersists = 0;
      let swapOnNextPersist = false;
      const outside = path.join(tmpRoot, 'outside-root-prune');
      await fs.promises.mkdir(path.join(outside, 'mv', 'deep'), { recursive: true });
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (s, d) => {
        if (String(d) === usageFile) {
          usagePersists += 1;
          if (swapOnNextPersist) {
            swapOnNextPersist = false;
            await realRename(libraryRoot, `${libraryRoot}-old`);
            await fs.promises.symlink(outside, libraryRoot, 'junction');
            throw errno('EPERM', 'usage ledger lock');
          }
        }
        await realRename(s, d);
      });
      let n = 0;
      while (usagePersists === 0 && n < 64) {
        expect(await vault.write({ path: `fill/${n}.txt`, content: 'x' })).toMatchObject({ ok: true });
        n += 1;
      }
      expect(usagePersists).toBeGreaterThan(0);
      for (let i = 0; i < 31; i += 1) {
        expect(await vault.write({ path: `fill/${n + i}.txt`, content: 'x' })).toMatchObject({ ok: true });
      }
      const before = usagePersists;
      swapOnNextPersist = true;

      const res = await driveFakeRetryTimers(() => vault.rename({ from: 'mv/deep/src.txt', to: 'keep/dst.txt' }));
      expect(usagePersists).toBeGreaterThan(before);
      expect(res).toMatchObject({ ok: true });
      expect(await fs.promises.readFile(path.join(`${libraryRoot}-old`, 'keep', 'dst.txt'), 'utf8')).toBe('payload');
      expect(fs.existsSync(path.join(outside, 'mv', 'deep'))).toBe(true);
    });

    it('ino=0 卷上无锁冲突的覆盖与非覆盖 rename 照旧成功（存量兼容）', async () => {
      const vault = makeVault();
      await vault.open();
      expect(await vault.write({ path: 'z/a.txt', content: 'aaa' })).toMatchObject({ ok: true });
      expect(await vault.write({ path: 'z/b.txt', content: 'bbb' })).toMatchObject({ ok: true });
      const realLstat = fs.promises.lstat.bind(fs.promises) as (p: fs.PathLike, o?: fs.StatOptions) => Promise<fs.Stats | fs.BigIntStats>;
      const lstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (p: fs.PathLike, opts?: fs.StatOptions) => {
        const st = await realLstat(p, opts);
        if (!opts?.bigint) return st;
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
      }) as typeof fs.promises.lstat);
      try {
        expect(await vault.rename({ from: 'z/a.txt', to: 'z/c.txt' })).toMatchObject({ ok: true });
        expect(await vault.rename({ from: 'z/c.txt', to: 'z/b.txt', overwrite: true })).toMatchObject({ ok: true });
      } finally {
        lstatSpy.mockRestore();
      }
      expect(await fs.promises.readFile(path.join(libraryRoot, 'z', 'b.txt'), 'utf8')).toBe('aaa');
      await expect(fs.promises.access(path.join(libraryRoot, 'z', 'a.txt'))).rejects.toThrow();
      await expect(fs.promises.access(path.join(libraryRoot, 'z', 'c.txt'))).rejects.toThrow();
    });

    it('delete 读取目标身份遇 EPERM 时报失败而非 existed:false，原件保留', async () => {
      const vault = makeVault();
      await vault.open();
      expect(await vault.write({ path: 'del/keep.txt', content: 'keep' })).toMatchObject({ ok: true });
      const target = path.join(libraryRoot, 'del', 'keep.txt');
      const realLstat = fs.promises.lstat.bind(fs.promises) as (p: fs.PathLike, o?: fs.StatOptions) => Promise<fs.Stats | fs.BigIntStats>;
      let injected = false;
      const lstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (p: fs.PathLike, opts?: fs.StatOptions) => {
        if (!injected && opts?.bigint && path.resolve(String(p)) === path.resolve(target)) {
          injected = true;
          throw errno('EPERM');
        }
        return realLstat(p, opts);
      }) as typeof fs.promises.lstat);
      let result: Awaited<ReturnType<typeof vault.delete>>;
      try {
        result = await vault.delete({ path: 'del/keep.txt' });
      } finally {
        lstatSpy.mockRestore();
      }
      expect(injected).toBe(true);
      expect(result.ok).toBe(false);
      expect(await fs.promises.readFile(target, 'utf8')).toBe('keep');
    });

    it('win32 退避期间父目录被换成指向库外的链接时，write 与 delete 的重试都中止且不碰库外文件', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'docs/victim.txt', content: 'inside' });

      const outside = path.join(tmpRoot, 'outside');
      await fs.promises.mkdir(outside);
      await fs.promises.writeFile(path.join(outside, 'victim.txt'), 'outside-original');
      const docs = path.join(libraryRoot, 'docs');
      const realRename = fs.promises.rename.bind(fs.promises);
      const swapDocsToOutside = async () => {
        await realRename(docs, path.join(libraryRoot, 'docs-old'));
        await fs.promises.symlink(outside, docs, 'junction');
      };

      const writeTarget = path.join(docs, 'escape.txt');
      let writeAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === writeTarget) {
          writeAttempts += 1;
          if (writeAttempts === 1) await swapDocsToOutside();
          throw errno('EPERM', 'defender lock');
        }
        await realRename(src, dst);
      });
      const w = await driveFakeRetryTimers(() => vault.write({ path: 'docs/escape.txt', content: 'escaped' }));
      expect(writeAttempts).toBe(1);
      expect(w).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
      expect(fs.existsSync(path.join(outside, 'escape.txt'))).toBe(false);

      await fs.promises.unlink(docs);
      await realRename(path.join(libraryRoot, 'docs-old'), docs);
      const deleteTarget = path.join(docs, 'victim.txt');
      const realUnlink = fs.promises.unlink.bind(fs.promises);
      let unlinkAttempts = 0;
      vi.spyOn(fs.promises, 'unlink').mockImplementation(async (p) => {
        if (String(p) === deleteTarget) {
          unlinkAttempts += 1;
          if (unlinkAttempts === 1) {
            await swapDocsToOutside();
            throw errno('EBUSY', 'indexer lock');
          }
        }
        await realUnlink(p);
      });
      const d = await driveFakeRetryTimers(() => vault.delete({ path: 'docs/victim.txt' }));
      expect(unlinkAttempts).toBe(1);
      expect(d).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
      expect(await fs.promises.readFile(path.join(outside, 'victim.txt'), 'utf8')).toBe('outside-original');
    });

    it.each(['write', 'write-commit', 'rename-overwrite', 'rename-exclusive'] as const)(
      'win32 %s 退避期间目标父目录被同名新目录替换时停止重试，不写进新目录',
      async (mode) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
        const vault = makeVault();
        await vault.open();
        await vault.write({ path: 'src/a.txt', content: 'aaa' });
        await vault.write({ path: 'out/b.txt', content: 'bbb' });
        const out = path.join(libraryRoot, 'out');
        const target = path.join(out, mode === 'rename-exclusive' ? 'c.txt' : 'b.txt');
        const realRename = fs.promises.rename.bind(fs.promises);
        const realLink = fs.promises.link.bind(fs.promises);
        const replaceOut = async () => {
          await realRename(out, path.join(libraryRoot, 'out-old'));
          await fs.promises.mkdir(out);
        };
        let attempts = 0;
        vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
          if (String(dst) === target) {
            attempts += 1;
            if (attempts === 1) await replaceOut();
            throw errno('EPERM', 'defender lock');
          }
          await realRename(src, dst);
        });
        vi.spyOn(fs.promises, 'link').mockImplementation(async (src, dst) => {
          if (String(dst) === target) {
            attempts += 1;
            if (attempts === 1) await replaceOut();
            throw errno('EPERM', 'defender lock');
          }
          await realLink(src, dst);
        });

        let res: unknown;
        if (mode === 'write') {
          res = await driveFakeRetryTimers(() => vault.write({ path: 'out/b.txt', content: 'new!' }));
        } else if (mode === 'write-commit') {
          const begin = await vault.writeBegin({ path: 'out/b.txt', totalBytes: 4 });
          if (!begin.ok) throw new Error(begin.message);
          await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: 'new!' });
          res = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin.streamId }));
        } else {
          res = await driveFakeRetryTimers(() => vault.rename({
            from: 'src/a.txt',
            to: mode === 'rename-exclusive' ? 'out/c.txt' : 'out/b.txt',
            overwrite: mode === 'rename-overwrite',
          }));
        }
        expect(res).toMatchObject({ ok: false });
        expect(attempts).toBe(1);
        expect(await fs.promises.readdir(out)).toEqual([]);
        expect(await fs.promises.readFile(path.join(libraryRoot, 'out-old', 'b.txt'), 'utf8')).toBe('bbb');
        if (mode.startsWith('rename')) {
          expect(await fs.promises.readFile(path.join(libraryRoot, 'src', 'a.txt'), 'utf8')).toBe('aaa');
        }
      },
    );

    it('win32 writeCommit 发布退避期间目标父目录被换成库外链接时，中止后的清理不删库外同名文件', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'docs/seed.txt', content: 'seed' });
      const begin = await vault.writeBegin({ path: 'docs/item.bin', totalBytes: 5 });
      if (!begin.ok) throw new Error(begin.message);
      await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: 'hello' });

      const outside = path.join(tmpRoot, 'outside');
      await fs.promises.mkdir(outside);
      const docs = path.join(libraryRoot, 'docs');
      const target = path.join(docs, 'item.bin');
      const realRename = fs.promises.rename.bind(fs.promises);
      let outsideTwin = '';
      let attempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === target) {
          attempts += 1;
          if (attempts === 1) {
            outsideTwin = path.join(outside, path.basename(String(src)));
            await fs.promises.writeFile(outsideTwin, 'outside-original');
            await realRename(docs, path.join(libraryRoot, 'docs-old'));
            await fs.promises.symlink(outside, docs, 'junction');
          }
          throw errno('EBUSY', 'publish lock');
        }
        await realRename(src, dst);
      });

      const res = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin.streamId }));
      expect(attempts).toBe(1);
      expect(res).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
      expect(outsideTwin).toMatch(/\.cindy-library-publish-.+\.tmp$/);
      expect(await fs.promises.readFile(outsideTwin, 'utf8')).toBe('outside-original');
    });

    it('win32 clean 重开后首次 writeCommit 的用量检查点退避期间元数据目录被换成库外链接时，中止流不删库外同名文件', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const seed = makeVault();
      await seed.open();
      await seed.write({ path: 'docs/seed.txt', content: 'seed' });
      await seed.invalidate();
      const vault = makeVault();
      await vault.open();
      const begin = await vault.writeBegin({ path: 'docs/item.bin', totalBytes: 5 });
      if (!begin.ok) throw new Error(begin.message);
      await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: 'hello' });

      const metaDir = path.join(libraryRoot, '.cindy-library');
      const usageFile = path.join(metaDir, 'usage.json');
      const outside = path.join(tmpRoot, 'outside');
      const outsideTwin = path.join(outside, 'tmp', `${begin.streamId}.stream`);
      await fs.promises.mkdir(path.dirname(outsideTwin), { recursive: true });
      await fs.promises.writeFile(outsideTwin, 'outside-original');
      const realRename = fs.promises.rename.bind(fs.promises);
      let usageAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === usageFile) {
          usageAttempts += 1;
          if (usageAttempts === 1) {
            await realRename(metaDir, `${metaDir}-old`);
            await fs.promises.symlink(outside, metaDir, 'junction');
          }
          throw errno('EPERM', 'usage ledger lock');
        }
        await realRename(src, dst);
      });

      const res = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin.streamId }));
      expect(usageAttempts).toBe(1);
      expect(res.ok).toBe(false);
      expect(await fs.promises.readFile(outsideTwin, 'utf8')).toBe('outside-original');
    });

    it('win32 clean 重开后首次 write 的用量检查点退避期间目标父目录被换成同名普通目录时，不覆盖新目录里的用户文件', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const seed = makeVault();
      await seed.open();
      await seed.write({ path: 'docs/item.txt', content: 'old' });
      await seed.invalidate();
      const vault = makeVault();
      await vault.open();

      const docsDir = path.join(libraryRoot, 'docs');
      const usageFile = path.join(libraryRoot, '.cindy-library', 'usage.json');
      const realRename = fs.promises.rename.bind(fs.promises);
      let usageAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === usageFile) {
          usageAttempts += 1;
          if (usageAttempts === 1) {
            await realRename(docsDir, `${docsDir}-old`);
            await fs.promises.mkdir(docsDir);
            await fs.promises.writeFile(path.join(docsDir, 'item.txt'), 'user-new');
            throw errno('EPERM', 'usage ledger lock');
          }
        }
        await realRename(src, dst);
      });

      const res = await driveFakeRetryTimers(() => vault.write({ path: 'docs/item.txt', content: 'agent' }));
      expect(usageAttempts).toBe(2);
      expect(res).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
      expect(await fs.promises.readFile(path.join(docsDir, 'item.txt'), 'utf8')).toBe('user-new');
    });

    it('win32 clean 重开后首次 mkdir 的用量检查点退避期间父目录被换成库外链接时中止，不在库外建目录', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const seed = makeVault();
      await seed.open();
      await seed.write({ path: 'docs/item.txt', content: 'old' });
      await seed.invalidate();
      const vault = makeVault();
      await vault.open();

      const docsDir = path.join(libraryRoot, 'docs');
      const outside = path.join(tmpRoot, 'outside-docs');
      await fs.promises.mkdir(outside);
      const usageFile = path.join(libraryRoot, '.cindy-library', 'usage.json');
      const realRename = fs.promises.rename.bind(fs.promises);
      let usageAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === usageFile) {
          usageAttempts += 1;
          if (usageAttempts === 1) {
            await realRename(docsDir, `${docsDir}-old`);
            await fs.promises.symlink(outside, docsDir, 'junction');
            throw errno('EPERM', 'usage ledger lock');
          }
        }
        await realRename(src, dst);
      });

      const res = await driveFakeRetryTimers(() => vault.mkdir({ path: 'docs/sub' }));
      expect(usageAttempts).toBe(2);
      expect(res).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
      expect(await fs.promises.readdir(outside)).toEqual([]);
    });

    it('win32 clean 重开后首次 writeCommit 的用量检查点退避期间目标父目录被同路径重建时，不覆盖新目录里的用户文件', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const seed = makeVault();
      await seed.open();
      await seed.write({ path: 'docs/item.txt', content: 'old' });
      await seed.invalidate();
      const vault = makeVault();
      await vault.open();
      const begin = await vault.writeBegin({ path: 'docs/item.txt', totalBytes: 4 });
      if (!begin.ok) throw new Error(begin.message);
      await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: 'GOOD' });

      const docsDir = path.join(libraryRoot, 'docs');
      const usageFile = path.join(libraryRoot, '.cindy-library', 'usage.json');
      const realRename = fs.promises.rename.bind(fs.promises);
      let usageAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === usageFile) {
          usageAttempts += 1;
          if (usageAttempts === 1) {
            await realRename(docsDir, `${docsDir}-old`);
            await fs.promises.mkdir(docsDir);
            await fs.promises.writeFile(path.join(docsDir, 'item.txt'), 'user-new');
            throw errno('EPERM', 'usage ledger lock');
          }
        }
        await realRename(src, dst);
      });

      const res = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin.streamId }));
      expect(usageAttempts).toBe(2);
      expect(res).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
      expect(await fs.promises.readFile(path.join(docsDir, 'item.txt'), 'utf8')).toBe('user-new');
    });

    it('win32 clean 重开后首次 SQLite 外部变更的用量检查点退避期间库父目录被同路径重建时，拒绝打开新目录里的库', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const seed = makeVault();
      await seed.open();
      await seed.write({ path: 'dbs/keep.txt', content: 'old' });
      await seed.invalidate();
      const vault = makeVault();
      await vault.open();
      const database = await vault.resolveDbTarget('dbs/app.sqlite');
      if (!database) throw new Error('resolveDbTarget returned null');

      const dbsDir = path.join(libraryRoot, 'dbs');
      const usageFile = path.join(libraryRoot, '.cindy-library', 'usage.json');
      const realRename = fs.promises.rename.bind(fs.promises);
      let usageAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === usageFile) {
          usageAttempts += 1;
          if (usageAttempts === 1) {
            await realRename(dbsDir, `${dbsDir}-old`);
            await fs.promises.mkdir(dbsDir);
            await fs.promises.writeFile(path.join(dbsDir, 'app.sqlite'), 'user-db');
            throw errno('EPERM', 'usage ledger lock');
          }
        }
        await realRename(src, dst);
      });

      const res = await driveFakeRetryTimers(() => vault.prepareExternalMutation(database, undefined, 'dbs/app.sqlite'));
      expect(usageAttempts).toBe(2);
      expect(res).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
    });

    it('win32 clean 重开后首次 SQLite 外部变更的用量检查点退避期间数据库文件被原子替换时，拒绝打开替换后的库', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const seed = makeVault();
      await seed.open();
      await seed.write({ path: 'dbs/keep.txt', content: 'old' });
      await seed.write({ path: 'dbs/app.sqlite', content: 'plugin-db' });
      await seed.invalidate();
      const vault = makeVault();
      await vault.open();
      const database = await vault.resolveDbTarget('dbs/app.sqlite');
      if (!database) throw new Error('resolveDbTarget returned null');

      const usageFile = path.join(libraryRoot, '.cindy-library', 'usage.json');
      const realRename = fs.promises.rename.bind(fs.promises);
      let usageAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === usageFile) {
          usageAttempts += 1;
          if (usageAttempts === 1) {
            const replacement = path.join(libraryRoot, 'dbs', 'app.sqlite.new');
            await fs.promises.writeFile(replacement, 'user-db');
            await realRename(replacement, path.join(libraryRoot, 'dbs', 'app.sqlite'));
            throw errno('EPERM', 'usage ledger lock');
          }
        }
        await realRename(src, dst);
      });

      const res = await driveFakeRetryTimers(() => vault.prepareExternalMutation(database, undefined, 'dbs/app.sqlite'));
      expect(usageAttempts).toBe(2);
      expect(res).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
      expect(await fs.promises.readFile(path.join(libraryRoot, 'dbs', 'app.sqlite'), 'utf8')).toBe('user-db');
    });

    it('win32 clean 重开后首次 SQLite 外部变更的用量检查点退避期间原本不存在的数据库文件被建出时，拒绝打开该库', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const seed = makeVault();
      await seed.open();
      await seed.write({ path: 'dbs/keep.txt', content: 'old' });
      await seed.invalidate();
      const vault = makeVault();
      await vault.open();
      const database = await vault.resolveDbTarget('dbs/app.sqlite');
      if (!database) throw new Error('resolveDbTarget returned null');

      const usageFile = path.join(libraryRoot, '.cindy-library', 'usage.json');
      const realRename = fs.promises.rename.bind(fs.promises);
      let usageAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === usageFile) {
          usageAttempts += 1;
          if (usageAttempts === 1) {
            await fs.promises.writeFile(path.join(libraryRoot, 'dbs', 'app.sqlite'), 'user-db');
            throw errno('EPERM', 'usage ledger lock');
          }
        }
        await realRename(src, dst);
      });

      const res = await driveFakeRetryTimers(() => vault.prepareExternalMutation(database, undefined, 'dbs/app.sqlite'));
      expect(usageAttempts).toBe(2);
      expect(res).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
      expect(await fs.promises.readFile(path.join(libraryRoot, 'dbs', 'app.sqlite'), 'utf8')).toBe('user-db');
    });

    it('win32 clean 重开后首次经库内目录别名 write，用量检查点退避期间别名指向的目录被重建时，不覆盖新目录里的用户文件', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const seed = makeVault();
      await seed.open();
      await seed.write({ path: 'data/keep.txt', content: 'old' });
      await seed.invalidate();
      const actual = path.join(libraryRoot, 'data');
      await fs.promises.symlink(actual, path.join(libraryRoot, 'alias'), 'junction');
      const vault = makeVault();
      await vault.open();

      const usageFile = path.join(libraryRoot, '.cindy-library', 'usage.json');
      const realRename = fs.promises.rename.bind(fs.promises);
      let usageAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === usageFile) {
          usageAttempts += 1;
          if (usageAttempts === 1) {
            await realRename(actual, `${actual}-old`);
            await fs.promises.mkdir(actual);
            await fs.promises.writeFile(path.join(actual, 'keep.txt'), 'user-new');
            throw errno('EPERM', 'usage ledger lock');
          }
        }
        await realRename(src, dst);
      });

      const res = await driveFakeRetryTimers(() => vault.write({ path: 'alias/keep.txt', content: 'agent' }));
      expect(usageAttempts).toBe(2);
      expect(res).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
      expect(await fs.promises.readFile(path.join(actual, 'keep.txt'), 'utf8')).toBe('user-new');
    });

    it('win32 writeCommit 重试耗尽保留流后、下次提交前暂存目录被换成库外链接时，中止流不删库外同名文件', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'docs/seed.txt', content: 'seed' });
      const begin = await vault.writeBegin({ path: 'docs/item.bin', totalBytes: 5 });
      if (!begin.ok) throw new Error(begin.message);
      await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: 'hello' });

      const realRename = fs.promises.rename.bind(fs.promises);
      let locked = true;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (locked && String(dst).includes('.cindy-library-publish-')) throw errno('EBUSY', 'stream move lock');
        await realRename(src, dst);
      });
      const first = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin.streamId }));
      expect(first).toMatchObject({ ok: false, retryable: true });
      locked = false;

      const tmpDir = path.join(libraryRoot, '.cindy-library', 'tmp');
      const outside = path.join(tmpRoot, 'outside');
      await fs.promises.mkdir(outside);
      const outsideTwin = path.join(outside, `${begin.streamId}.stream`);
      await fs.promises.writeFile(outsideTwin, 'outside-original');
      await realRename(tmpDir, `${tmpDir}-old`);
      await fs.promises.symlink(outside, tmpDir, 'junction');

      const second = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin.streamId }));
      expect(second.ok).toBe(false);
      expect(await fs.promises.readFile(outsideTwin, 'utf8')).toBe('outside-original');
    });

    it('win32 writeCommit 重试耗尽归位保留流后、下次提交前暂存目录连同暂存文件被移到库外并接回时，不再消费暂存路径', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'docs/seed.txt', content: 'seed' });
      const begin = await vault.writeBegin({ path: 'docs/item.bin', totalBytes: 5 });
      if (!begin.ok) throw new Error(begin.message);
      await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: 'hello' });

      const target = path.join(libraryRoot, 'docs', 'item.bin');
      const tmpDir = path.join(libraryRoot, '.cindy-library', 'tmp');
      const outside = path.join(tmpRoot, 'outside-tmp');
      const outsideTwin = path.join(outside, `${begin.streamId}.stream`);
      const realRename = fs.promises.rename.bind(fs.promises);
      let secondCall = false;
      let secondPublishAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === target) {
          if (secondCall) {
            secondPublishAttempts += 1;
            if (!fs.existsSync(outsideTwin)) await fs.promises.writeFile(outsideTwin, 'outside-new');
          }
          throw errno('EBUSY', 'publishing locked');
        }
        await realRename(src, dst);
      });
      const first = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin.streamId }));
      expect(first).toMatchObject({ ok: false, retryable: true });

      await realRename(tmpDir, outside);
      await fs.promises.symlink(outside, tmpDir, 'junction');

      secondCall = true;
      const second = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin.streamId }));
      expect(second).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
      expect(secondPublishAttempts).toBe(0);
      expect(await fs.promises.readFile(outsideTwin, 'utf8')).toBe('hello');
    });

    it('win32 ino=0 卷上未遇锁的分块写取消与 ifNotExists 写入照旧回收暂存残片（存量兼容）', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'docs/seed.txt', content: 'seed' });
      const realLstat = fs.promises.lstat.bind(fs.promises) as (p: fs.PathLike, o?: fs.StatOptions) => Promise<fs.Stats | fs.BigIntStats>;
      vi.spyOn(fs.promises, 'lstat').mockImplementation((async (p: fs.PathLike, opts?: fs.StatOptions) => {
        const st = await realLstat(p, opts);
        if (!opts?.bigint || !st.isDirectory()) return st;
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
      }) as typeof fs.promises.lstat);

      const begin = await vault.writeBegin({ path: 'docs/item.bin', totalBytes: 5 });
      if (!begin.ok) throw new Error(begin.message);
      await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: 'he' });
      expect(await vault.writeAbort({ streamId: begin.streamId })).toMatchObject({ ok: true });
      expect(await vault.write({ path: 'docs/once.txt', content: 'once', ifNotExists: true })).toMatchObject({ ok: true });

      const tmpDir = path.join(libraryRoot, '.cindy-library', 'tmp');
      expect(await fs.promises.readdir(tmpDir)).toEqual([]);
    });

    it('win32 write 清理锚点首次读取短暂失败、重试锚定成功后进入退避时，退避期间临时目录被换也不删库外同名文件', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'docs/seed.txt', content: 'seed' });

      const tmpDir = path.join(libraryRoot, '.cindy-library', 'tmp');
      const outside = path.join(tmpRoot, 'outside');
      await fs.promises.mkdir(outside);
      const target = path.join(libraryRoot, 'docs', 'item.txt');
      const realLstat = fs.promises.lstat.bind(fs.promises) as typeof fs.promises.lstat;
      let lstatFailures = 0;
      vi.spyOn(fs.promises, 'lstat').mockImplementation((async (p: fs.PathLike, opts?: fs.StatOptions) => {
        if (String(p) === tmpDir && lstatFailures === 0) {
          lstatFailures += 1;
          throw errno('EPERM', 'lstat lock');
        }
        return realLstat(p, opts);
      }) as typeof fs.promises.lstat);
      const realRename = fs.promises.rename.bind(fs.promises);
      let outsideTwin = '';
      let attempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === target) {
          attempts += 1;
          if (attempts === 1) {
            outsideTwin = path.join(outside, path.basename(String(src)));
            await fs.promises.writeFile(outsideTwin, 'outside-original');
            await realRename(tmpDir, `${tmpDir}-old`);
            await fs.promises.symlink(outside, tmpDir, 'junction');
          }
          throw errno('EPERM', 'defender lock');
        }
        await realRename(src, dst);
      });

      const res = await driveFakeRetryTimers(() => vault.write({ path: 'docs/item.txt', content: 'new!' }));
      expect(lstatFailures).toBe(1);
      expect(attempts).toBe(1);
      expect(res).toMatchObject({ ok: false });
      expect(outsideTwin).not.toBe('');
      expect(await fs.promises.readFile(outsideTwin, 'utf8')).toBe('outside-original');
    });

    it('win32 writeCommit 首次搬运退避期间流暂存目录被换成库外链接时，中止流不删库外同名文件', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'docs/seed.txt', content: 'seed' });
      const begin = await vault.writeBegin({ path: 'docs/item.bin', totalBytes: 5 });
      if (!begin.ok) throw new Error(begin.message);
      await vault.writeChunk({ streamId: begin.streamId, seq: 1, content: 'hello' });

      const outside = path.join(tmpRoot, 'outside');
      await fs.promises.mkdir(outside);
      const realRename = fs.promises.rename.bind(fs.promises);
      let outsideTwin = '';
      let attempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst).includes('.cindy-library-publish-')) {
          attempts += 1;
          if (attempts === 1) {
            const streamDir = path.dirname(String(src));
            outsideTwin = path.join(outside, path.basename(String(src)));
            await fs.promises.writeFile(outsideTwin, 'outside-original');
            await realRename(streamDir, `${streamDir}-old`);
            await fs.promises.symlink(outside, streamDir, 'junction');
          }
          throw errno('EBUSY', 'stream move lock');
        }
        await realRename(src, dst);
      });

      const res = await driveFakeRetryTimers(() => vault.writeCommit({ streamId: begin.streamId }));
      expect(attempts).toBe(1);
      expect(res.ok).toBe(false);
      expect(outsideTwin).not.toBe('');
      expect(await fs.promises.readFile(outsideTwin, 'utf8')).toBe('outside-original');
    });

    it('win32 write 退避期间临时目录被换成库外链接时，中止后的清理不删库外同名文件', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'docs/seed.txt', content: 'seed' });

      const outside = path.join(tmpRoot, 'outside');
      await fs.promises.mkdir(outside);
      const target = path.join(libraryRoot, 'docs', 'item.txt');
      const realRename = fs.promises.rename.bind(fs.promises);
      let outsideTwin = '';
      let attempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === target) {
          attempts += 1;
          if (attempts === 1) {
            const tmpDir = path.dirname(String(src));
            outsideTwin = path.join(outside, path.basename(String(src)));
            await fs.promises.writeFile(outsideTwin, 'outside-original');
            await realRename(tmpDir, `${tmpDir}-old`);
            await fs.promises.symlink(outside, tmpDir, 'junction');
          }
          throw errno('EPERM', 'defender lock');
        }
        await realRename(src, dst);
      });

      const res = await driveFakeRetryTimers(() => vault.write({ path: 'docs/item.txt', content: 'new!' }));
      expect(attempts).toBe(1);
      expect(res).toMatchObject({ ok: false });
      expect(outsideTwin).toMatch(/\.tmp$/);
      expect(await fs.promises.readFile(outsideTwin, 'utf8')).toBe('outside-original');
      expect(fs.existsSync(target)).toBe(false);
    });

    it('win32 经库内目录别名写入时，退避期间别名指向的目录被换掉，不覆盖新目录里的用户文件', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'data/keep.txt', content: 'old' });
      const actual = path.join(libraryRoot, 'data');
      await fs.promises.symlink(actual, path.join(libraryRoot, 'alias'), 'junction');

      const realRename = fs.promises.rename.bind(fs.promises);
      let attempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (path.basename(String(dst)) === 'keep.txt') {
          attempts += 1;
          if (attempts === 1) {
            await realRename(actual, `${actual}-old`);
            await fs.promises.mkdir(actual);
            await fs.promises.writeFile(path.join(actual, 'keep.txt'), 'user-new');
          }
          throw errno('EPERM', 'defender lock');
        }
        await realRename(src, dst);
      });

      const res = await driveFakeRetryTimers(() => vault.write({ path: 'alias/keep.txt', content: 'new!' }));
      expect(attempts).toBe(1);
      expect(res).toMatchObject({ ok: false });
      expect(await fs.promises.readFile(path.join(actual, 'keep.txt'), 'utf8')).toBe('user-new');
    });

    it.each(['write', 'delete'] as const)(
      'win32 首次变更的用量脏标记落盘退避期间父目录被换成库外链接时，%s 中止且不碰库外文件',
      async (op) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
        const seed = makeVault();
        await seed.open();
        await seed.write({ path: 'docs/victim.txt', content: 'inside' });
        await seed.invalidate();

        const outside = path.join(tmpRoot, 'outside');
        await fs.promises.mkdir(outside);
        await fs.promises.writeFile(path.join(outside, 'victim.txt'), 'outside-original');
        const vault = makeVault();
        await vault.open();

        const docs = path.join(libraryRoot, 'docs');
        const usageFile = path.join(libraryRoot, '.cindy-library', 'usage.json');
        const realRename = fs.promises.rename.bind(fs.promises);
        let usageAttempts = 0;
        vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
          if (String(dst) === usageFile && usageAttempts === 0) {
            usageAttempts += 1;
            await realRename(docs, path.join(libraryRoot, 'docs-old'));
            await fs.promises.symlink(outside, docs, 'junction');
            throw errno('EPERM', 'usage ledger lock');
          }
          await realRename(src, dst);
        });

        const res = await driveFakeRetryTimers((): Promise<unknown> => (op === 'write'
          ? vault.write({ path: 'docs/victim.txt', content: 'escaped' })
          : vault.delete({ path: 'docs/victim.txt' })));
        expect(usageAttempts).toBe(1);
        expect(res).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
        expect(await fs.promises.readFile(path.join(outside, 'victim.txt'), 'utf8')).toBe('outside-original');
      },
    );

    it('win32 delete 首次 unlink 遇锁、退避期间文件被编辑器原子替换时中止重试，保留新保存的文件', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const vault = makeVault();
      await vault.open();
      await vault.write({ path: 'notes/draft.txt', content: 'v1' });

      const target = path.join(libraryRoot, 'notes', 'draft.txt');
      const realRename = fs.promises.rename.bind(fs.promises);
      const realUnlink = fs.promises.unlink.bind(fs.promises);
      let unlinkAttempts = 0;
      vi.spyOn(fs.promises, 'unlink').mockImplementation(async (p) => {
        if (String(p) === target) {
          unlinkAttempts += 1;
          if (unlinkAttempts === 1) {
            const tmp = path.join(libraryRoot, 'notes', '.editor-atomic-save.tmp');
            await fs.promises.writeFile(tmp, 'v2-user-save');
            await realRename(tmp, target);
            throw errno('EPERM', 'editor lock');
          }
        }
        await realUnlink(p);
      });
      const res = await driveFakeRetryTimers(() => vault.delete({ path: 'notes/draft.txt' }));
      expect(unlinkAttempts).toBe(1);
      expect(res).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
      expect(await fs.promises.readFile(target, 'utf8')).toBe('v2-user-save');
    });

    it('win32 首次 delete 的用量脏标记落盘退避期间文件被原子替换时不删新文件', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const seed = makeVault();
      await seed.open();
      await seed.write({ path: 'notes/draft.txt', content: 'v1' });
      await seed.invalidate();
      const vault = makeVault();
      await vault.open();

      const target = path.join(libraryRoot, 'notes', 'draft.txt');
      const usageFile = path.join(libraryRoot, '.cindy-library', 'usage.json');
      const realRename = fs.promises.rename.bind(fs.promises);
      let usageAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === usageFile && usageAttempts === 0) {
          usageAttempts += 1;
          const tmp = path.join(libraryRoot, 'notes', '.editor-atomic-save.tmp');
          await fs.promises.writeFile(tmp, 'v2-user-save');
          await realRename(tmp, target);
          throw errno('EPERM', 'usage ledger lock');
        }
        await realRename(src, dst);
      });
      const res = await driveFakeRetryTimers(() => vault.delete({ path: 'notes/draft.txt' }));
      expect(usageAttempts).toBe(1);
      expect(res).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
      expect(await fs.promises.readFile(target, 'utf8')).toBe('v2-user-save');
    });

    it('win32 首次覆盖 rename 的用量脏标记落盘退避期间源被换成链接时中止，不覆盖目标', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const seed = makeVault();
      await seed.open();
      await seed.write({ path: 'mv/src.txt', content: 'src' });
      await seed.write({ path: 'mv/dst.txt', content: 'keep-dst' });
      await seed.invalidate();
      const vault = makeVault();
      await vault.open();

      const outside = path.join(tmpRoot, 'outside-secret.txt');
      await fs.promises.writeFile(outside, 'secret');
      const src = path.join(libraryRoot, 'mv', 'src.txt');
      const dst = path.join(libraryRoot, 'mv', 'dst.txt');
      const usageFile = path.join(libraryRoot, '.cindy-library', 'usage.json');
      const realRename = fs.promises.rename.bind(fs.promises);
      let usageAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (String(to) === usageFile && usageAttempts === 0) {
          usageAttempts += 1;
          await fs.promises.unlink(src);
          await fs.promises.symlink(outside, src);
          throw errno('EPERM', 'usage ledger lock');
        }
        await realRename(from, to);
      });
      const res = await driveFakeRetryTimers(() =>
        vault.rename({ from: 'mv/src.txt', to: 'mv/dst.txt', overwrite: true }),
      );
      expect(usageAttempts).toBe(1);
      expect(res).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
      expect((await fs.promises.lstat(dst)).isFile()).toBe(true);
      expect(await fs.promises.readFile(dst, 'utf8')).toBe('keep-dst');
    });

    it('win32 atomicWrite(ifNotExists link) 与非递归 delete(rmdir) 遇瞬时锁后退避恢复', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const assertCurrent = vi.fn();
      const vault = makeVault({ assertCurrent });
      await vault.open();

      const exclusiveTarget = path.join(libraryRoot, 'only-once.txt');
      const realLink = fs.promises.link.bind(fs.promises);
      let linkAttempts = 0;
      vi.spyOn(fs.promises, 'link').mockImplementation(async (src, dst) => {
        if (String(dst) === exclusiveTarget) {
          linkAttempts += 1;
          if (linkAttempts <= 2) throw errno('EPERM');
        }
        await realLink(src, dst);
      });
      const w = await driveFakeRetryTimers(() =>
        vault.write({ path: 'only-once.txt', content: 'once', ifNotExists: true }),
      );
      expect(w).toMatchObject({ ok: true, path: 'only-once.txt', bytes: 4 });
      expect(linkAttempts).toBe(3);

      await vault.mkdir({ path: 'empty-dir' });
      const dirTarget = path.join(libraryRoot, 'empty-dir');
      const realRmdir = fs.promises.rmdir.bind(fs.promises);
      let rmdirAttempts = 0;
      vi.spyOn(fs.promises, 'rmdir').mockImplementation(async (p) => {
        if (String(p) === dirTarget) {
          rmdirAttempts += 1;
          if (rmdirAttempts <= 2) throw errno('EBUSY');
        }
        await realRmdir(p);
      });
      const d = await driveFakeRetryTimers(() => vault.delete({ path: 'empty-dir' }));
      expect(d).toEqual({ ok: true, path: 'empty-dir', existed: true });
      expect(rmdirAttempts).toBe(3);
      expect(assertCurrent).toHaveBeenCalledTimes(4);
    });

    it('prepareUsageMutationUnlocked 写脏标记失败：win32 瞬时锁耗尽返 retryable+usage-checkpoint-io；非 win32、确定性错误与目录替换不标 retryable', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const first = makeVault();
      await first.open();
      await first.write({ path: 'seed.txt', content: 'ok' });
      await first.invalidate();

      const usageFile = path.join(libraryRoot, '.cindy-library', 'usage.json');
      const realRename = fs.promises.rename.bind(fs.promises);

      const winVault = makeVault();
      await winVault.open();
      let usageAttempts = 0;
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === usageFile) {
          usageAttempts += 1;
          throw errno('EPERM', 'usage locked');
        }
        await realRename(src, dst);
      });
      const res = await driveFakeRetryTimers(() => winVault.write({ path: 'blocked.txt', content: 'no' }));
      expect(res).toMatchObject({
        ok: false,
        errorCode: 'LIBRARY_UNAVAILABLE',
        retryable: true,
        reason: 'usage-checkpoint-io',
      });
      expect(usageAttempts).toBe(7);
      expect(fs.existsSync(path.join(libraryRoot, 'blocked.txt'))).toBe(false);

      platform.mockReturnValue('darwin');
      usageAttempts = 0;
      const darwinVault = makeVault();
      await darwinVault.open();
      const darwinRes = await darwinVault.write({ path: 'blocked-darwin.txt', content: 'no' });
      expect(darwinRes).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
      expect(darwinRes.ok === false && darwinRes.retryable).toBeUndefined();
      expect(darwinRes.ok === false && darwinRes.reason).toBeUndefined();
      expect(usageAttempts).toBe(1);

      platform.mockReturnValue('win32');
      usageAttempts = 0;
      renameSpy.mockImplementation(async (src, dst) => {
        if (String(dst) === usageFile) {
          usageAttempts += 1;
          throw errno('ENOSPC', 'no space');
        }
        await realRename(src, dst);
      });
      const enospcVault = makeVault();
      await enospcVault.open();
      const enospcRes = await enospcVault.write({ path: 'blocked-enospc.txt', content: 'no' });
      expect(enospcRes).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
      expect(enospcRes.ok === false && enospcRes.retryable).toBeUndefined();
      expect(enospcRes.ok === false && enospcRes.reason).toBeUndefined();
      expect(usageAttempts).toBe(1);

      renameSpy.mockRestore();
      const replacedVault = makeVault();
      await replacedVault.open();
      const metaDir = path.join(libraryRoot, '.cindy-library');
      const movedMetaDir = path.join(libraryRoot, '.cindy-library-moved');
      await fs.promises.rename(metaDir, movedMetaDir);
      const replacedRes = await replacedVault.write({ path: 'blocked-moved.txt', content: 'no' });
      await fs.promises.rename(movedMetaDir, metaDir);
      expect(replacedRes).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
      expect(replacedRes.ok === false && replacedRes.retryable).toBeUndefined();
      expect(replacedRes.ok === false && replacedRes.reason).toBeUndefined();
    });

    it('readOverviewSnapshot 在 runSerialized 内串行读取且不裸读 meta.json；冷读先短重试再降级为只读暂不可用', async () => {
      const vault = makeVault({ ghostId: 'plugin-a' });
      await vault.open();

      let releaseRename!: () => void;
      const renameGate = new Promise<void>((resolve) => { releaseRename = resolve; });
      let enteredRename!: () => void;
      const renameStarted = new Promise<void>((resolve) => { enteredRename = resolve; });
      const target = path.join(libraryRoot, 'in-flight.txt');
      const realRename = fs.promises.rename.bind(fs.promises);
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === target) {
          enteredRename();
          await renameGate;
        }
        await realRename(src, dst);
      });
      const readFileSpy = vi.spyOn(fs.promises, 'readFile');

      const writeP = vault.write({ path: 'in-flight.txt', content: '1234' });
      await renameStarted;
      let overviewDone = false;
      const overviewP = vault.readOverviewSnapshot().then((snap) => {
        overviewDone = true;
        return snap;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(overviewDone).toBe(false);

      releaseRename();
      await writeP;
      const snap = await overviewP;
      expect(snap).toMatchObject({
        state: 'ready',
        reason: null,
        meta: { ghostId: 'plugin-a' },
        usage: { usedBytes: 4, fileCount: 1, dirty: false },
      });
      expect(
        readFileSpy.mock.calls.some(([p]) => String(p).endsWith('meta.json')),
      ).toBe(false);

      renameSpy.mockRestore();
      readFileSpy.mockRestore();

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const realReadFile = fs.promises.readFile.bind(fs.promises);
      let transientReads = 0;
      const coldSpy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (p, opts) => {
        if (String(p).endsWith('meta.json') && ++transientReads === 1) {
          throw errno('EBUSY', 'brief meta lock');
        }
        return realReadFile(p, opts as Parameters<typeof realReadFile>[1]);
      });
      const recovered = await driveFakeRetryTimers(() => readLibraryOverviewCold(libraryRoot, 'plugin-a'));
      expect(recovered).toMatchObject({ state: 'ready', reason: null, orphaned: false });
      expect(transientReads).toBe(2);

      coldSpy.mockRejectedValue(errno('EBUSY', 'meta locked'));
      const degraded = await driveFakeRetryTimers(() => readLibraryOverviewCold(libraryRoot, 'plugin-a'));
      expect(degraded).toEqual({
        state: 'readonly',
        reason: 'temporarily-unavailable',
        orphaned: false,
        usedBytes: 0,
        fileCount: 0,
      });
    });

    it('tolerates reboot st_dev drift in customParentGrant while rejecting same-run drift and swapped volume root', async () => {
      if (process.platform === 'win32') return;
      const customParent = path.join(tmpRoot, 'custom-drive');
      await fs.promises.mkdir(customParent, { recursive: true });
      const realParent = await fs.promises.realpath(customParent);
      const grandParent = path.dirname(realParent);
      const customLib = path.join(realParent, 'mivo-canvas');
      const initialStat = await fs.promises.lstat(realParent, { bigint: true });
      const grant = {
        realPathAtGrant: realParent,
        identity: {
          dev: Number(initialStat.dev),
          ino: Number(initialStat.ino),
          birthtimeNs: initialStat.birthtimeNs.toString(),
        },
      };

      const realLstat = fs.promises.lstat.bind(fs.promises);
      let devShift = 0n;
      let simulateVolumeRoot = false;
      let birthOverride: bigint | null = null;
      const rewriteParentStat = <T extends fs.Stats | fs.BigIntStats>(st: T, isParent: boolean, isGrand: boolean): T => {
        let nextDev = typeof st.dev === 'bigint' ? st.dev : BigInt(st.dev);
        if (isParent || (isGrand && !simulateVolumeRoot)) {
          if (nextDev === initialStat.dev) nextDev = initialStat.dev + devShift;
        }
        const hasBirth = 'birthtimeNs' in st && typeof st.birthtimeNs === 'bigint';
        const nextBirth = isParent && birthOverride !== null ? birthOverride : (hasBirth ? st.birthtimeNs : undefined);
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          dev: typeof st.dev === 'bigint' ? nextDev : Number(nextDev),
          ...(hasBirth && nextBirth !== undefined ? { birthtimeNs: nextBirth } : {}),
        });
      };
      vi.spyOn(fs.promises, 'lstat').mockImplementation((async (target: fs.PathLike, options?: fs.StatOptions) => {
        const st = await realLstat(target, options as never);
        if (typeof target !== 'string') return st;
        const resolved = path.resolve(target);
        const isParent = resolved === realParent;
        const isGrand = resolved === grandParent;
        if (!isParent && !isGrand) return st;
        return rewriteParentStat(st, isParent, isGrand);
      }) as typeof fs.promises.lstat);
      const probeHandle = await fs.promises.open(realParent, 'r');
      const fileHandleProto = Object.getPrototypeOf(probeHandle) as { stat: (...args: unknown[]) => Promise<fs.Stats | fs.BigIntStats> };
      await probeHandle.close();
      const origHandleStat = fileHandleProto.stat;
      fileHandleProto.stat = async function (this: unknown, ...args: unknown[]) {
        const st = await Reflect.apply(origHandleStat, this, args) as fs.Stats | fs.BigIntStats;
        const curIno = typeof st.ino === 'bigint' ? st.ino : BigInt(st.ino);
        return curIno === initialStat.ino ? rewriteParentStat(st, true, false) : st;
      };
      try {
        const first = makeVault({
          rootDir: () => customLib,
          locationKind: 'custom',
          allowCustomInit: true,
          customParentGrant: grant,
          ghostId: 'mivo-canvas',
        });
        const firstOpen = await first.open();
        expect(firstOpen).toMatchObject({ ok: true, state: 'ready' });
        await first.invalidate();

        devShift = 11n;
        const afterReboot = makeVault({
          rootDir: () => customLib,
          locationKind: 'custom',
          allowCustomInit: false,
          customParentGrant: grant,
          ghostId: 'mivo-canvas',
        });
        expect(await afterReboot.open()).toMatchObject({ ok: true, state: 'ready' });

        devShift = 22n;
        expect(await afterReboot.open()).toMatchObject({ ok: true, state: 'unavailable', reason: 'binding-moved' });
        await afterReboot.invalidate();

        simulateVolumeRoot = true;
        const legacyVault = makeVault({
          rootDir: () => customLib,
          locationKind: 'custom',
          allowCustomInit: false,
          customParentGrant: {
            realPathAtGrant: realParent,
            identity: { dev: Number(initialStat.dev), ino: Number(initialStat.ino) },
          },
          ghostId: 'mivo-canvas',
        });
        expect(await legacyVault.open()).toMatchObject({ ok: true, state: 'unavailable', reason: 'binding-moved' });
        await legacyVault.invalidate();

        birthOverride = initialStat.birthtimeNs + 500n;
        const swappedVault = makeVault({
          rootDir: () => customLib,
          locationKind: 'custom',
          allowCustomInit: false,
          customParentGrant: grant,
          ghostId: 'mivo-canvas',
        });
        expect(await swappedVault.open()).toMatchObject({ ok: true, state: 'unavailable', reason: 'binding-moved' });
        await swappedVault.invalidate();
      } finally {
        fileHandleProto.stat = origHandleStat;
      }
    });
  });
});
