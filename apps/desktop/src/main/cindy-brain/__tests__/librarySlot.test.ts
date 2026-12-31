import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import JSZip from 'jszip';

import {
  GhostLibrarySlot,
  LIBRARY_CLIPBOARD_WRITE_MAX_BYTES,
  libraryAvailableRef,
  mintLibraryEpochIdentity,
  parseLibraryAssetRef,
  registerLibraryQuit,
  resolveLibraryAssetPath,
  type GhostLibrarySlotDeps,
} from '../librarySlot.js';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { LibraryBindingStore, relocateLibraryMetaOwner } from '../libraryBinding.js';
import { LibraryVault, readLibraryOverviewCold, readLibraryUsageSnapshot, type LibraryVaultDeps } from '../libraryVault.js';
import { initCustomLibraryTree, openExistingCustomLibrary, parseExistingStdout } from '../libraryDirFd.js';
import { createLibraryDbCore, type SqliteDatabaseConstructor } from '../libraryDbCore.js';
import { LibrarySqlService } from '../librarySqlService.js';
import { GhostManager } from '../GhostManager.js';
import { findInstalledGhostByInstanceId, installedGhostStoragePart } from '../../../shared/pluginIdentity.js';
import { GhostInstallReceiptStore } from '../ghostInstallReceipt.js';
import { runGhostSnapshotWorkerRequest } from '../ghostSnapshotWorkerProcess.js';
import {
  classifyGhostLibraryOperationSupport,
  GHOST_LIBRARY_CAPABILITIES_V1,
  ghostInstallApprovalToken,
  type InstalledGhost,
} from '../../../shared/ghost.js';

const Ctor = Database as unknown as SqliteDatabaseConstructor;
const GHOST_ID = 'mivo-canvas';

function makeGhost(library: boolean, enabled = true, id = GHOST_ID): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id,
      name: '测试意识',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      ...(library ? { library: true } : {}),
    },
    dir: '/tmp/fake-install-dir',
    enabled,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
  };
}

describe('GhostLibrarySlot', () => {
  let tmp: string;
  let defaultRootBase: string;
  let bindingFile: string;
  let candidate: string;
  let scopeKey: string | null = 'local:owner-a:1';
  let ghosts: Map<string, InstalledGhost>;
  let ghost: InstalledGhost;
  let slot: GhostLibrarySlot;
  let bindingStore: LibraryBindingStore;
  let showItemInFolder: ReturnType<typeof vi.fn>;
  let showSaveDialog: ReturnType<typeof vi.fn>;
  let writeClipboardPng: ReturnType<typeof vi.fn>;
  let syncAgentReadonlyExtraDir: ReturnType<typeof vi.fn>;
  let captureOwnerScope: ReturnType<typeof vi.fn>;
  let resolveLibraryRoot: ReturnType<typeof vi.fn>;
  let createVault: ReturnType<typeof vi.fn>;
  let createSqlService: ReturnType<typeof vi.fn>;
  let getGhost: GhostLibrarySlotDeps['getGhost'];
  let slotDeps: GhostLibrarySlotDeps;
  let clock: number;

  beforeEach(async () => {
    tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-library-slot-'));
    defaultRootBase = path.join(tmp, 'owners', 'a', 'libraries');
    bindingFile = path.join(tmp, 'owners', 'a', 'libraries-binding.json');
    candidate = path.join(tmp, 'picked');
    scopeKey = 'local:owner-a:1';
    clock = 0;
    await fs.promises.mkdir(candidate, { recursive: true });
    ghost = makeGhost(true);
    ghosts = new Map([[GHOST_ID, ghost]]);
    getGhost = (id) => ghosts.get(id) ?? null;
    bindingStore = new LibraryBindingStore({
      getFile: () => bindingFile,
      getManagedRoots: () => [path.join(tmp, 'managed')],
      getDefaultRoot: (id) => path.join(defaultRootBase, id),
    });
    captureOwnerScope = vi.fn(() => scopeKey);
    const originalResolve = bindingStore.resolveLibraryRoot.bind(bindingStore);
    resolveLibraryRoot = vi.fn((ghostId: string) => originalResolve(ghostId));
    bindingStore.resolveLibraryRoot = ((ghostId: string) => resolveLibraryRoot(ghostId)) as LibraryBindingStore['resolveLibraryRoot'];
    createVault = vi.fn((d) => new LibraryVault(d));
    createSqlService = vi.fn((d) =>
      new LibrarySqlService({
        ...d,
        createCore: (ctor) => createLibraryDbCore({ DatabaseCtor: ctor }),
        inProcessCtor: Ctor,
      }),
    );
    const deps: GhostLibrarySlotDeps = {
      getGhost: (id) => getGhost(id),
      bindingStore,
      getDefaultRoot: (id) => path.join(defaultRootBase, id),
      captureOwnerScope: () => captureOwnerScope(),
      createVault: (d) => createVault(d),
      createSqlService: (d) => createSqlService(d),
      getDiskFreeBytes: async () => 1024 ** 4,
      workerScriptPath: () => path.join(tmp, 'unused-worker.js'),
      betterSqliteModulePath: () => 'better-sqlite3',
      showItemInFolder: (...args: unknown[]) => showItemInFolder(...args),
      showSaveDialog: (...args: unknown[]) => showSaveDialog(...args),
      writeClipboardPng: (...args: unknown[]) => writeClipboardPng(...args),
      syncAgentReadonlyExtraDir: (...args: unknown[]) => syncAgentReadonlyExtraDir(...args),
      getStagingRoot: (id) => path.join(tmp, 'library-staging', id),
      now: () => clock,
    };
    showItemInFolder = vi.fn();
    showSaveDialog = vi.fn(async () => ({ canceled: true }));
    writeClipboardPng = vi.fn(async () => {});
    syncAgentReadonlyExtraDir = vi.fn(async () => {});
    slotDeps = deps;
    slot = new GhostLibrarySlot(deps);
  });

  afterEach(async () => {
    await slot.disposeAll();
    await fs.promises.rm(tmp, { recursive: true, force: true });
  });

  it('bounds installed plugin lookups for read and write on an existing default session', async () => {
    const lookup = vi.fn(getGhost);
    getGhost = lookup;
    await expect(slot.handleLibraryRequest(GHOST_ID, { op: 'open' })).resolves.toMatchObject({ ok: true });
    await fs.promises.writeFile(path.join(defaultRootBase, GHOST_ID, 'one.txt'), 'before');

    lookup.mockClear();
    await expect(slot.handleLibraryRequest(GHOST_ID, { op: 'read', path: 'one.txt' }))
      .resolves.toMatchObject({ ok: true, content: 'before' });
    const readLookups = lookup.mock.calls.length;
    lookup.mockClear();
    await expect(slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'one.txt', content: 'after' }))
      .resolves.toMatchObject({ ok: true, bytes: 5 });
    expect(await fs.promises.readFile(path.join(defaultRootBase, GHOST_ID, 'one.txt'), 'utf8')).toBe('after');
    expect({ read: readLookups, write: lookup.mock.calls.length }).toEqual({ read: 5, write: 6 });
  });

  it('rejects an uninstall during host preparation before writing', async () => {
    await slot.disposeAll();
    slot = new GhostLibrarySlot({
      ...slotDeps,
      prepareRequest: () => Promise.resolve().then(() => { ghosts.delete(GHOST_ID); }),
    });
    await expect(slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'late.txt', content: 'late' }))
      .resolves.toMatchObject({ ok: false, errorCode: 'NOT_DECLARED', reason: 'PERMISSION_DENIED' });
    expect(resolveLibraryRoot).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(defaultRootBase, GHOST_ID))).toBe(false);
  });

  it('does not reuse the pre-queue lookup when a plugin is disabled before writing', async () => {
    await expect(slot.handleLibraryRequest(GHOST_ID, { op: 'open' })).resolves.toMatchObject({ ok: true });
    const pending = slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'late.txt', content: 'late' });
    ghosts.set(GHOST_ID, { ...ghost, enabled: false });
    await expect(pending).resolves.toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE', reason: 'CANCELLED' });
    expect(fs.existsSync(path.join(defaultRootBase, GHOST_ID, 'late.txt'))).toBe(false);
  });

  it.each([
    { boundary: 'binding resolution', microtasks: 1, change: 'revision' },
    { boundary: 'default root confirmation', microtasks: 2, change: 'relocation' },
    { boundary: 'session acquisition', microtasks: 3, change: 'owner' },
  ])('rejects a changed $change while awaiting $boundary before writing', async ({ microtasks, change }) => {
    await expect(slot.handleLibraryRequest(GHOST_ID, { op: 'open' })).resolves.toMatchObject({ ok: true });
    const resolve = LibraryBindingStore.prototype.resolveLibraryRoot.bind(bindingStore);
    resolveLibraryRoot.mockImplementationOnce(async (id: string) => {
      const root = await resolve(id);
      const changeTarget = (remaining: number): void => {
        if (remaining > 0) {
          queueMicrotask(() => changeTarget(remaining - 1));
        } else if (change === 'revision') {
          ghosts.set(GHOST_ID, { ...ghost, approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000003' } });
        } else if (change === 'relocation') {
          slot.setRelocating(GHOST_ID, true);
        } else {
          scopeKey = 'local:owner-b:2';
        }
      };
      changeTarget(microtasks);
      return root;
    });
    await expect(slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'late.txt', content: 'late' }))
      .resolves.toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE', reason: 'CANCELLED' });
    expect(fs.existsSync(path.join(defaultRootBase, GHOST_ID, 'late.txt'))).toBe(false);
  });

  it('Desktop 异步退出等待已打开的作品库收尾，不新建会话', async () => {
    const root = path.join(defaultRootBase, GHOST_ID);
    const register = vi.fn<(name: string, disposer: () => Promise<void>, phase: 'async') => void>();
    registerLibraryQuit(register, () => slot);
    const [name, dispose, phase] = register.mock.calls[0]!;
    expect({ name, phase }).toEqual({ name: 'plugin-library', phase: 'async' });
    expect(slot.getLiveUsageSnapshot(GHOST_ID, root)).toBeNull();
    expect(createVault).not.toHaveBeenCalled();
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'asset.txt', content: 'abc' })).toMatchObject({ ok: true });
    expect(slot.getLiveUsageSnapshot(GHOST_ID, root)).toEqual({ fileCount: 1, usedBytes: 3 });
    expect(await readLibraryUsageSnapshot(root)).toBeNull();
    await dispose();
    expect(await readLibraryUsageSnapshot(root)).toMatchObject({ checkpoint: 'clean', files: 1, bytes: 3 });
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'late.txt', content: 'abc' })).toMatchObject({ ok: false });
    expect(createVault).toHaveBeenCalledTimes(1);
  });

  it('文件用量重扫超限时仍可查询已有 SQLite 数据', async () => {
    const root = path.join(defaultRootBase, GHOST_ID);
    await fs.promises.mkdir(path.join(root, '.cindy-library'), { recursive: true });
    const dbPath = 'library.sqlite';
    const db = new Database(path.join(root, dbPath));
    try {
      db.exec("CREATE TABLE works (title TEXT); INSERT INTO works VALUES ('draft')");
    } finally {
      db.close();
    }
    const ledgerPath = path.join(root, '.cindy-library', 'usage.json');
    const ledger = JSON.stringify({ files: 1, bytes: 8192, checkpoint: 'dirty' });
    await fs.promises.writeFile(ledgerPath, ledger);
    createVault.mockImplementationOnce((deps: LibraryVaultDeps) => new LibraryVault({
      ...deps, limits: { usageScanFuse: 0 },
    }));
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'open' })).toMatchObject({
      ok: true, state: 'readonly', reason: 'usage-scan-limit',
    });
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'blocked.txt', content: 'no' }))
      .toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'db.open', dbPath })).toMatchObject({ ok: true });
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'db.check', dbPath }))
      .toMatchObject({ ok: true, healthy: true });
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'db.exec', dbPath, sql: 'SELECT title FROM works' }))
      .toMatchObject({ ok: true, rows: [{ title: 'draft' }] });
    await slot.disposeAll();
    expect(await fs.promises.readFile(ledgerPath, 'utf8')).toBe(ledger);
  });

  it('超限旧库正常关闭 SQLite 后仍可写，且账本计入数据库增长', async () => {
    const root = path.join(defaultRootBase, GHOST_ID);
    const metadata = path.join(root, '.cindy-library');
    await fs.promises.mkdir(metadata, { recursive: true });
    const dbPath = 'library.sqlite';
    const filename = path.join(root, dbPath);
    const db = new Database(filename);
    try {
      db.exec('CREATE TABLE works (data BLOB)');
    } finally {
      db.close();
    }
    await fs.promises.writeFile(path.join(metadata, 'usage.json'), JSON.stringify({
      files: 1, bytes: (await fs.promises.stat(filename)).size, mutations: 1, updatedAt: 1,
    }));
    createVault.mockImplementation((deps: LibraryVaultDeps) => new LibraryVault({
      ...deps, limits: { usageScanFuse: 0 },
    }));
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'db.open', dbPath })).toMatchObject({ ok: true });
    expect(await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.exec', dbPath, sql: 'INSERT INTO works VALUES (zeroblob(16384))',
    })).toMatchObject({ ok: true });
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'asset.txt', content: 'abc' }))
      .toMatchObject({ ok: true });
    await slot.disposeAll();
    const usedBytes = (await fs.promises.stat(filename)).size + 3;
    expect(await readLibraryUsageSnapshot(root)).toMatchObject({ checkpoint: 'clean', files: 2, bytes: usedBytes });
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'open' }))
      .toMatchObject({ ok: true, state: 'ready', fileCount: 2, usedBytes });
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'asset.txt', content: 'abcd' }))
      .toMatchObject({ ok: true });
  });

  function pauseNextLibraryRootResolution() {
    let resume!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const original = LibraryBindingStore.prototype.resolveLibraryRoot.bind(bindingStore);
    resolveLibraryRoot.mockImplementationOnce(async (id: string) => {
      const resolution = await original(id);
      entered();
      await gate;
      return resolution;
    });
    return { resume, started };
  }

  it('settles host preparation before a request resolves the library root', async () => {
    let release!: () => void;
    const prepared = new Promise<void>((resolve) => { release = resolve; });
    await slot.disposeAll();
    const prepareRequest = vi.fn(() => prepared);
    slot = new GhostLibrarySlot({ ...slotDeps, prepareRequest });
    const pending = slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    expect(prepareRequest).toHaveBeenCalledWith(GHOST_ID);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(resolveLibraryRoot).not.toHaveBeenCalled();
    release();
    await expect(pending).resolves.toMatchObject({ ok: true });
    expect(resolveLibraryRoot).toHaveBeenCalled();
  });

  it('does not run host preparation for capability queries, invalid ops or undeclared plugins', async () => {
    const prepareRequest = vi.fn(() => Promise.resolve());
    await slot.disposeAll();
    slot = new GhostLibrarySlot({ ...slotDeps, prepareRequest });
    await expect(slot.handleLibraryRequest(GHOST_ID, { op: 'capabilities' })).resolves.toMatchObject({ ok: true });
    await expect(slot.handleLibraryRequest(GHOST_ID, { op: 'nope' })).resolves.toMatchObject({ ok: false });
    ghosts.set(GHOST_ID, makeGhost(false));
    await expect(slot.handleLibraryRequest(GHOST_ID, { op: 'open' })).resolves.toMatchObject({ errorCode: 'NOT_DECLARED' });
    await expect(slot.resolvePanelFilePath(GHOST_ID, 'a.txt')).resolves.toBeNull();
    expect(prepareRequest).not.toHaveBeenCalled();
  });

  it('资格审:未声明 library 能力/停用 → NOT_DECLARED', async () => {
    ghosts.set(GHOST_ID, makeGhost(false));
    const r = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errorCode).toBe('NOT_DECLARED');
      expect(r.reason).toBe('PERMISSION_DENIED');
    }
    ghosts.set(GHOST_ID, makeGhost(true, false));
    const r2 = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.errorCode).toBe('NOT_DECLARED');
      expect(r2.reason).toBe('PERMISSION_DENIED');
    }
    const deniedCaps = await slot.handleLibraryRequest(GHOST_ID, { op: 'capabilities' });
    expect(deniedCaps).toMatchObject({
      ok: false,
      errorCode: 'NOT_DECLARED',
      reason: 'PERMISSION_DENIED',
    });
    expect(JSON.stringify(deniedCaps)).not.toContain(defaultRootBase);
    expect(JSON.stringify(deniedCaps)).not.toContain('local:owner');
    expect(captureOwnerScope).not.toHaveBeenCalled();
    expect(resolveLibraryRoot).not.toHaveBeenCalled();
    ghosts.set(GHOST_ID, makeGhost(true));
  });

  it('does not publish a Host import after its owner changes', async () => {
    async function* changed() { yield Buffer.from('a'); scopeKey = 'local:owner-b:1'; yield Buffer.from('b'); }
    await expect(slot.importStream(GHOST_ID, { path: 'input.txt', source: changed(), assertCurrent() {} })).rejects.toThrow('Library 请求目标已变化');
    await expect(fs.promises.stat(path.join(defaultRootBase, GHOST_ID, 'input.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.promises.readdir(path.join(defaultRootBase, GHOST_ID, '.cindy-library', 'tmp'))).toEqual([]);
  });

  it('capabilities: 资格审后、会话创建前返回 v1 清单,首请求零副作用', async () => {
    const sessionCount = () => (slot as unknown as { sessions: Map<string, unknown> }).sessions.size;
    const vaultOpen = vi.spyOn(LibraryVault.prototype, 'open');
    const vaultClear = vi.spyOn(LibraryVault.prototype, 'clearOrphaned');
    const vaultWriteBegin = vi.spyOn(LibraryVault.prototype, 'writeBegin');
    const vaultWriteAbort = vi.spyOn(LibraryVault.prototype, 'writeAbort');
    try {
    expect(sessionCount()).toBe(0);
    const r = await slot.handleLibraryRequest(GHOST_ID, { op: 'capabilities' });
    expect(r).toEqual({
      ok: true,
      op: 'capabilities',
      capabilities: {
        version: 1,
        operations: [...GHOST_LIBRARY_CAPABILITIES_V1.operations],
        staging: { ...GHOST_LIBRARY_CAPABILITIES_V1.staging },
      },
    });
    expect(classifyGhostLibraryOperationSupport(r, 'clipboardWrite')).toBe('supported');
    expect(classifyGhostLibraryOperationSupport(r, 'saveAs')).toBe('supported');
    expect(classifyGhostLibraryOperationSupport(
      { ok: true, op: 'capabilities', capabilities: { version: 1, operations: ['clipboardWrite', 'saveAs', 'futureOp'], extra: true } },
      'clipboardWrite',
    )).toBe('supported');
    expect(classifyGhostLibraryOperationSupport(
      { ok: true, op: 'capabilities', capabilities: { version: 1, operations: ['saveAs'] } },
      'clipboardWrite',
    )).toBe('unsupported');
    expect(classifyGhostLibraryOperationSupport(
      { ok: false, errorCode: 'PATH_INVALID', message: 'unknown op' },
      'clipboardWrite',
    )).toBe('unknown');
    expect(classifyGhostLibraryOperationSupport(
      { ok: true, op: 'capabilities', capabilities: { version: 2, operations: ['clipboardWrite'] } },
      'clipboardWrite',
    )).toBe('unknown');
    expect(classifyGhostLibraryOperationSupport(
      { ok: true, op: 'capabilities', capabilities: { operations: ['clipboardWrite'] } },
      'clipboardWrite',
    )).toBe('unknown');
    expect(classifyGhostLibraryOperationSupport(
      { ok: true, op: 'capabilities', capabilities: { version: 1, operations: 'clipboardWrite' } },
      'clipboardWrite',
    )).toBe('unknown');
    const mixedTypes = {
      ok: true,
      op: 'capabilities',
      capabilities: { version: 1, operations: ['saveAs', 123] },
    };
    expect(classifyGhostLibraryOperationSupport(mixedTypes, 'clipboardWrite')).toBe('unknown');
    expect(classifyGhostLibraryOperationSupport(mixedTypes, 'saveAs')).toBe('unknown');
    expect(classifyGhostLibraryOperationSupport(
      { ok: true, op: 'capabilities', capabilities: { version: 1, operations: [123] } },
      'saveAs',
    )).toBe('unknown');
    expect(classifyGhostLibraryOperationSupport(
      { ok: true, op: 'capabilities', capabilities: { version: 1, operations: ['clipboardWrite', null] } },
      'clipboardWrite',
    )).toBe('unknown');
    expect(sessionCount()).toBe(0);
    expect(captureOwnerScope).not.toHaveBeenCalled();
    expect(resolveLibraryRoot).not.toHaveBeenCalled();
    expect(createVault).not.toHaveBeenCalled();
    expect(createSqlService).not.toHaveBeenCalled();
    expect(vaultOpen).not.toHaveBeenCalled();
    expect(vaultClear).not.toHaveBeenCalled();
    expect(vaultWriteBegin).not.toHaveBeenCalled();
    expect(vaultWriteAbort).not.toHaveBeenCalled();
    expect(syncAgentReadonlyExtraDir).not.toHaveBeenCalled();
    expect(writeClipboardPng).not.toHaveBeenCalled();
    expect(showSaveDialog).not.toHaveBeenCalled();
    expect(showItemInFolder).not.toHaveBeenCalled();
    expect(JSON.stringify(r)).not.toContain(defaultRootBase);
    expect(JSON.stringify(r)).not.toContain(tmp);
    expect(JSON.stringify(r)).not.toContain('local:owner');
    const libraryRoot = path.join(defaultRootBase, GHOST_ID);
    expect(fs.existsSync(libraryRoot)).toBe(false);
    } finally {
    vaultOpen.mockRestore();
    vaultClear.mockRestore();
    vaultWriteBegin.mockRestore();
    vaultWriteAbort.mockRestore();
    }
  });

  it('管道级全链路:open/status/write/read/rename/delete(默认根)', async () => {
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    expect(open.state).toBe('ready');
    expect(open.location).toBe('default');

    const w = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'write', path: 'canvases/c1/state.json', content: 'hello',
    });
    if (!w.ok || w.op !== 'write') throw new Error(JSON.stringify(w));
    expect(w.bytes).toBe(5);

    const st = await slot.handleLibraryRequest(GHOST_ID, { op: 'status' });
    if (!st.ok || st.op !== 'status') throw new Error(JSON.stringify(st));
    expect(st.usedBytes).toBe(5);

    const r = await slot.handleLibraryRequest(GHOST_ID, { op: 'read', path: 'canvases/c1/state.json' });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.op === 'read' && r.content).toBe('hello');

    const ren = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'rename', from: 'canvases/c1/state.json', to: 'canvases/c1/state-v2.json',
    });
    expect(ren.ok).toBe(true);

    const del = await slot.handleLibraryRequest(GHOST_ID, { op: 'delete', path: 'canvases/c1/state-v2.json' });
    if (!del.ok) throw new Error(JSON.stringify(del));
    expect(del.op === 'delete' && del.existed).toBe(true);
  });

  it('db 子集:open/exec/batch 往返;ATTACH 拒;migrate 前 自动备份', async () => {
    const dbo = await slot.handleLibraryRequest(GHOST_ID, { op: 'db.open', dbPath: 'library.sqlite' });
    expect(dbo.ok).toBe(true);
    const exec = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.exec', dbPath: 'library.sqlite', sql: 'CREATE TABLE t (a TEXT)',
    });
    expect(exec.ok).toBe(true);
    const batch = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.batch', dbPath: 'library.sqlite',
      statements: [{ sql: 'INSERT INTO t VALUES (?)', params: ['v'] }],
    });
    expect(batch.ok).toBe(true);
    const sel = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.exec', dbPath: 'library.sqlite', sql: 'SELECT a FROM t',
    });
    if (!sel.ok || sel.op !== 'db.exec') throw new Error(JSON.stringify(sel));
    expect(sel.rows).toEqual([{ a: 'v' }]);
    const attach = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.exec', dbPath: 'library.sqlite', sql: "ATTACH DATABASE 'x' AS y",
    });
    expect(attach.ok).toBe(false);
    if (!attach.ok) expect(attach.errorCode).toBe('DB_STATEMENT_REJECTED');
    const mig = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.migrate', dbPath: 'library.sqlite', targetVersion: 1,
      steps: [{ toVersion: 1, sql: ['CREATE TABLE v1 (a TEXT)'] }],
    });
    expect(mig.ok).toBe(true);
    const backupsDir = path.join(defaultRootBase, GHOST_ID, '.cindy-library', 'backups');
    const backups = await fs.promises.readdir(backupsDir);
    expect(backups.some((f) => f.startsWith('pre-migrate-'))).toBe(true);
  });

  it('磁盘低于保留水位时 db.exec 放行只读查询并拦截写语句', async () => {
    let diskFree = 1024 ** 4;
    await slot.disposeAll();
    slot = new GhostLibrarySlot({
      ...slotDeps,
      getDiskFreeBytes: async () => diskFree,
    });
    const dbPath = 'library.sqlite';
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'db.open', dbPath })).toMatchObject({ ok: true });
    expect(await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.exec', dbPath, sql: 'CREATE TABLE works (title TEXT)',
    })).toMatchObject({ ok: true });
    expect(await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.exec', dbPath, sql: 'INSERT INTO works VALUES (?)', params: ['draft'],
    })).toMatchObject({ ok: true });

    diskFree = 512 * 1024 * 1024;

    expect(await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.exec', dbPath, sql: 'SELECT title FROM works',
    })).toMatchObject({ ok: true, op: 'db.exec', rows: [{ title: 'draft' }] });
    expect(await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.exec', dbPath, sql: 'WITH listed AS (SELECT title FROM works) SELECT title FROM listed',
    })).toMatchObject({ ok: true, op: 'db.exec', rows: [{ title: 'draft' }] });

    const blockedStatements = [
      "INSERT INTO works VALUES ('new')",
      "INSERT INTO works VALUES ('ret') RETURNING title",
      "UPDATE works SET title = 'changed'",
      'DELETE FROM works',
      "WITH target AS (SELECT 'draft' AS title) DELETE FROM works WHERE title IN (SELECT title FROM target)",
      'REINDEX',
      'PRAGMA user_version = 99',
      'SELECT 1; DELETE FROM works',
    ];
    for (const sql of blockedStatements) {
      expect(await slot.handleLibraryRequest(GHOST_ID, {
        op: 'db.exec', dbPath, sql,
      })).toMatchObject({ ok: false, errorCode: 'DISK_FULL' });
    }
    expect(await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.batch', dbPath, statements: [{ sql: 'SELECT title FROM works' }],
    })).toMatchObject({ ok: false, errorCode: 'DISK_FULL' });
    expect(await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.migrate', dbPath, targetVersion: 1, steps: [{ toVersion: 1, sql: ['SELECT 1'] }],
    })).toMatchObject({ ok: false, errorCode: 'DISK_FULL' });
    expect(await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.exec', dbPath, sql: 'SELECT title FROM works',
    })).toMatchObject({ ok: true, op: 'db.exec', rows: [{ title: 'draft' }] });
  });

  it('磁盘低于保留水位且数据库未打开或文件不存在时 db.exec 按 DISK_FULL 拦截且不建新文件', async () => {
    await slot.disposeAll();
    slot = new GhostLibrarySlot({
      ...slotDeps,
      getDiskFreeBytes: async () => 512 * 1024 * 1024,
    });
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'open' })).toMatchObject({ ok: true });
    const root = path.join(defaultRootBase, GHOST_ID);
    const missingDb = path.join(root, 'missing.sqlite');
    expect(await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.exec', dbPath: 'missing.sqlite', sql: 'SELECT 1',
    })).toMatchObject({ ok: false, errorCode: 'DISK_FULL' });
    expect(fs.existsSync(missingDb)).toBe(false);
    expect(fs.existsSync(path.join(root, '.cindy-library', 'usage.json'))).toBe(false);
  });

  async function relocateLibraryState(
    fromPart: string,
    toPart: string,
    afterRelocate?: () => Promise<void>,
  ): Promise<void> {
    slot.setRelocating(fromPart, true);
    slot.setRelocating(toPart, true);
    try {
      await slot.disposeGhost(fromPart);
      await slot.disposeGhost(toPart);
      const binding = await bindingStore.getBinding(fromPart);
      let destination: string;
      if (binding) {
        await bindingStore.relocateBinding(fromPart, toPart);
        destination = path.join(binding.realPathAtGrant, toPart);
      } else {
        destination = path.join(defaultRootBase, toPart);
        if (fs.existsSync(destination)) throw new Error('Library relocation destination already exists');
        await fs.promises.rename(path.join(defaultRootBase, fromPart), destination);
      }
      await relocateLibraryMetaOwner(destination, fromPart, toPart);
      await afterRelocate?.();
    } finally {
      try {
        await slot.disposeGhost(fromPart);
        await slot.disposeGhost(toPart);
      } finally {
        slot.setRelocating(fromPart, false);
        slot.setRelocating(toPart, false);
      }
    }
  }

  async function seedSourceDatabase(value: string, instanceId = GHOST_ID): Promise<void> {
    const opened = await slot.handleLibraryRequest(instanceId, { op: 'db.open', dbPath: 'library.sqlite' });
    expect(opened, JSON.stringify(opened))
      .toMatchObject({ ok: true, op: 'db.open' });
    expect(await slot.handleLibraryRequest(instanceId, {
      op: 'db.exec', dbPath: 'library.sqlite', sql: 'CREATE TABLE source_state (value TEXT)',
    })).toMatchObject({ ok: true, op: 'db.exec' });
    expect(await slot.handleLibraryRequest(instanceId, {
      op: 'db.exec', dbPath: 'library.sqlite', sql: 'INSERT INTO source_state VALUES (?)', params: [value],
    })).toMatchObject({ ok: true, op: 'db.exec' });
    expect(await slot.handleLibraryRequest(instanceId, {
      op: 'db.exec', dbPath: 'library.sqlite', sql: 'SELECT value FROM source_state',
    })).toMatchObject({ ok: true, op: 'db.exec', rows: [{ value }] });
  }

  function useInProcessCustomTreeForArchiveTests(): void {
    const readIfPresent = async (file: string): Promise<string | null> => {
      try {
        return await fs.promises.readFile(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    };
    createVault.mockImplementation((deps: LibraryVaultDeps) => {
      const metaDir = path.join(deps.rootDir(), '.cindy-library');
      const metaFile = path.join(metaDir, 'meta.json');
      return new LibraryVault({
        ...deps,
        openExistingCustom: async () => {
          const meta = await readIfPresent(metaFile);
          if (meta === null) return { ok: false, code: 'MISSING' };
          const usage = await readIfPresent(path.join(metaDir, 'usage.json'));
          return parseExistingStdout(`OK\n${meta}\n${usage ?? ''}`);
        },
        initCustomTree: async ({ metaJson }) => {
          await fs.promises.mkdir(path.join(metaDir, 'tmp'), { recursive: true });
          await fs.promises.mkdir(path.join(metaDir, 'backups'), { recursive: true });
          try {
            await fs.promises.writeFile(metaFile, metaJson, { flag: 'wx' });
            return { ok: true, createdMeta: true };
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { ok: true, createdMeta: false };
            throw error;
          }
        },
      });
    });
  }

  it.each(['default', 'custom'] as const)('source archive wrapper isolates the real SQLite %s Library from a replacement source', async (location) => {
    useInProcessCustomTreeForArchiveTests();
    if (location === 'custom') {
      expect((await bindingStore.setBinding(GHOST_ID, candidate)).ok).toBe(true);
    }
    await seedSourceDatabase('old-source');
    const archivePart = '_ns__cindy-archive-00000000-0000-4000-8000-000000000002__mivo-canvas';
    await relocateLibraryState(GHOST_ID, archivePart);
    ghosts.set(GHOST_ID, {
      ...makeGhost(true),
      approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000003' },
    });
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'open' })).toMatchObject({ ok: true, state: 'ready' });
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'db.open', dbPath: 'library.sqlite' }))
      .toMatchObject({ ok: true, op: 'db.open' });
    expect(await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.exec', dbPath: 'library.sqlite',
      sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'source_state'",
    })).toMatchObject({ ok: true, op: 'db.exec', rows: [] });
    await seedSourceDatabase('new-source');
    const archivedRoot = location === 'custom' ? candidate : defaultRootBase;
    const archived = new Database(path.join(archivedRoot, archivePart, 'library.sqlite'), { readonly: true });
    try {
      expect(archived.prepare('SELECT value FROM source_state').all()).toEqual([{ value: 'old-source' }]);
    } finally {
      archived.close();
    }
    expect(await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.exec', dbPath: 'library.sqlite', sql: 'SELECT value FROM source_state',
    })).toMatchObject({ ok: true, op: 'db.exec', rows: [{ value: 'new-source' }] });
  });

  it.each(['default', 'custom'] as const)('source archive wrapper restores the real SQLite %s Library on inverse after failure', async (location) => {
    useInProcessCustomTreeForArchiveTests();
    if (location === 'custom') {
      expect((await bindingStore.setBinding(GHOST_ID, candidate)).ok).toBe(true);
    }
    await seedSourceDatabase('original-source');
    const initialService = createSqlService.mock.results[0].value as LibrarySqlService;
    const archivePart = '_ns__cindy-archive-00000000-0000-4000-8000-000000000002__mivo-canvas';
    await expect(relocateLibraryState(GHOST_ID, archivePart, async () => {
      expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'db.open', dbPath: 'library.sqlite' }))
        .toMatchObject({ ok: false, errorCode: 'LIBRARY_READONLY' });
      throw new Error('failure before source receipt commit');
    })).rejects.toThrow('failure before source receipt commit');
    expect(await initialService.exec(path.join(defaultRootBase, GHOST_ID, 'library.sqlite'), 'SELECT 1'))
      .toMatchObject({ ok: false, code: 'DB_ERROR' });
    const originalRoot = location === 'custom' ? candidate : defaultRootBase;
    expect(fs.existsSync(path.join(originalRoot, GHOST_ID))).toBe(false);
    await relocateLibraryState(archivePart, GHOST_ID);
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'db.open', dbPath: 'library.sqlite' }))
      .toMatchObject({ ok: true, op: 'db.open' });
    expect(await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.exec', dbPath: 'library.sqlite', sql: 'SELECT value FROM source_state',
    })).toMatchObject({ ok: true, op: 'db.exec', rows: [{ value: 'original-source' }] });
    expect(await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.exec', dbPath: 'library.sqlite', sql: 'INSERT INTO source_state VALUES (?)', params: ['after-rollback'],
    })).toMatchObject({ ok: true, op: 'db.exec', changes: 1 });
    expect(fs.existsSync(path.join(originalRoot, archivePart))).toBe(false);
    const restored = new Database(path.join(originalRoot, GHOST_ID, 'library.sqlite'), { readonly: true });
    try {
      expect(restored.prepare('SELECT value FROM source_state ORDER BY rowid').all())
        .toEqual([{ value: 'original-source' }, { value: 'after-rollback' }]);
    } finally {
      restored.close();
    }
  });

  it.each(['default', 'custom'] as const)('delayed session creation does not block real Manager %s source archive rollback', async (location) => {
    useInProcessCustomTreeForArchiveTests();
    const manager = new GhostManager({
      getRootDir: () => path.join(tmp, 'ghosts'),
      onArchiveSourceState: relocateLibraryState,
      mutateSnapshot: async ({ parentDir, ...request }) => runGhostSnapshotWorkerRequest(request, parentDir),
    });
    getGhost = (id) => findInstalledGhostByInstanceId(manager.list(), id) ?? null;
    const pack = async (version: string): Promise<string> => {
      const zip = new JSZip();
      zip.file('ghost.json', JSON.stringify({
        schemaVersion: 2, id: GHOST_ID, name: 'Library regression', version,
        kind: 'chip', entry: 'main.js', slots: ['library'],
      }));
      const file = path.join(tmp, version + '.cindy');
      await fs.promises.writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
      return file;
    };
    expect(await manager.install(await pack('1.0.0'))).toHaveProperty('ghost');
    const instanceId = installedGhostStoragePart(manager.list()[0]);
    if (location === 'custom') expect((await bindingStore.setBinding(instanceId, candidate)).ok).toBe(true);
    await seedSourceDatabase('original-source', instanceId);
    await slot.disposeGhost(instanceId);
    const { resume, started } = pauseNextLibraryRootResolution();
    const pending = slot.handleLibraryRequest(instanceId, { op: 'db.open', dbPath: 'late.sqlite' });
    await started;
    const store = (manager as unknown as { receiptStore: GhostInstallReceiptStore }).receiptStore;
    const write = vi.spyOn(store, 'write').mockImplementationOnce(async () => {
      expect(manager.list()[0]?.approval.state).toBe('invalid');
      resume();
      await pending;
      throw new Error('simulated receipt write failure');
    });
    const archivePart = '_ns__cindy-archive-00000000-0000-4000-8000-000000000002__mivo-canvas';
    let result;
    try {
      result = await manager.update(await pack('2.0.0'), {
        expectedInstalledApproval: ghostInstallApprovalToken(manager.list()[0]?.approval),
        sourceStateArchiveId: archivePart,
      });
    } finally {
      resume();
      write.mockRestore();
    }
    expect(await pending).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE', reason: 'CANCELLED' });
    expect(result).toMatchObject({ rejection: { code: 'io', reason: 'simulated receipt write failure' } });
    expect(result).not.toHaveProperty('rejection.rollbackFailed');
    await manager.retryInterruptedMutationsAfterDbReady();
    expect(manager.list()[0]).toMatchObject({ manifest: { version: '1.0.0' }, approval: { state: 'approved' } });
    expect(store.readPendingMutationSync('_ns/_root/' + GHOST_ID).state).toBe('missing');
    const restoredRoot = path.join(location === 'custom' ? candidate : defaultRootBase, instanceId);
    expect(fs.existsSync(path.join(restoredRoot, 'late.sqlite'))).toBe(false);
    expect(fs.existsSync(path.join(location === 'custom' ? candidate : defaultRootBase, archivePart))).toBe(false);
    const restored = new Database(path.join(restoredRoot, 'library.sqlite'), { readonly: true });
    try {
      expect(restored.prepare('SELECT value FROM source_state').all()).toEqual([{ value: 'original-source' }]);
    } finally {
      restored.close();
    }
    expect(await slot.handleLibraryRequest(instanceId, { op: 'db.open', dbPath: 'library.sqlite' })).toMatchObject({ ok: true });
  });

  it.each(['open', 'db.open'] as const)('delayed %s and queued writes stay cancelled after relocation flags clear', async (op) => {
    await seedSourceDatabase('original-source');
    await slot.disposeGhost(GHOST_ID);
    const { resume, started } = pauseNextLibraryRootResolution();
    const pending = slot.handleLibraryRequest(GHOST_ID, { op, dbPath: 'late.sqlite' });
    await started;
    const queued = op === 'db.open'
      ? slot.handleLibraryRequest(GHOST_ID, { op: 'db.open', dbPath: 'queued.sqlite' })
      : undefined;
    const archivePart = '_ns__cindy-archive-00000000-0000-4000-8000-000000000002__mivo-canvas';
    try {
      await relocateLibraryState(GHOST_ID, archivePart);
    } finally {
      resume();
    }
    expect(await pending).toMatchObject({ ok: false, reason: 'CANCELLED' });
    if (queued) expect(await queued).toMatchObject({ ok: false, reason: 'CANCELLED' });
    expect(fs.existsSync(path.join(defaultRootBase, GHOST_ID))).toBe(false);
    await relocateLibraryState(archivePart, GHOST_ID);
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'db.open', dbPath: 'library.sqlite' })).toMatchObject({ ok: true });
  });

  it.each(['receipt', 'unapproved', 'directory'] as const)('delayed session creation rejects a changed %s target without relocation', async (change) => {
    const { resume, started } = pauseNextLibraryRootResolution();
    const pending = slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    await started;
    ghosts.set(GHOST_ID, {
      ...ghost,
      ...(change === 'directory' ? { dir: '/tmp/replaced-install' } : {
        approval: change === 'unapproved'
          ? { state: 'invalid' }
          : { state: 'approved', revision: '00000000-0000-4000-8000-000000000003' },
      }),
    });
    resume();
    expect(await pending).toMatchObject({ ok: false, reason: 'CANCELLED' });
    expect(createVault).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(defaultRootBase, GHOST_ID))).toBe(false);
  });

  it('locale projection changes keep the same approved Library request and session current', async () => {
    const original = LibraryBindingStore.prototype.resolveLibraryRoot.bind(bindingStore);
    resolveLibraryRoot.mockImplementationOnce(async (id: string) => {
      const resolution = await original(id);
      ghosts.set(GHOST_ID, {
        ...ghost, manifest: { ...ghost.manifest, name: 'Localized Library', resolvedLocale: 'en' },
      });
      return resolution;
    });
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'open' })).toMatchObject({ ok: true, state: 'ready' });
    ghosts.set(GHOST_ID, { ...ghost, manifest: { ...ghost.manifest, resolvedLocale: 'zh-CN' } });
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'db.open', dbPath: 'library.sqlite' })).toMatchObject({ ok: true });
    expect(createVault).toHaveBeenCalledTimes(1);
    expect(createSqlService).toHaveBeenCalledTimes(1);
  });

  it('queued vault open cannot publish a disposed session after archive', async () => {
    await seedSourceDatabase('original-source');
    await slot.disposeGhost(GHOST_ID);
    let resume!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const original = LibraryVault.prototype.open;
    const open = vi.spyOn(LibraryVault.prototype, 'open').mockImplementationOnce(async function (this: LibraryVault) {
      entered();
      await gate;
      return original.call(this);
    });
    const pending = slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    await started;
    const archivePart = '_ns__cindy-archive-00000000-0000-4000-8000-000000000002__mivo-canvas';
    try {
      await relocateLibraryState(GHOST_ID, archivePart);
    } finally {
      resume();
      open.mockRestore();
    }
    expect(await pending).toMatchObject({ ok: false, reason: 'CANCELLED' });
    expect(fs.existsSync(path.join(defaultRootBase, GHOST_ID))).toBe(false);
    expect(syncAgentReadonlyExtraDir).not.toHaveBeenCalledWith(GHOST_ID, path.join(defaultRootBase, GHOST_ID));
    await relocateLibraryState(archivePart, GHOST_ID);
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'open' })).toMatchObject({ ok: true, state: 'ready' });
  });

  it('delayed db path resolution cannot recreate the original root after relocation', async () => {
    await seedSourceDatabase('original-source');
    syncAgentReadonlyExtraDir.mockClear();
    let resume!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const original = LibraryVault.prototype.resolveDbTarget;
    const resolve = vi.spyOn(LibraryVault.prototype, 'resolveDbTarget').mockImplementationOnce(async function (this: LibraryVault, relativePath: string) {
      const target = await original.call(this, relativePath);
      entered();
      await gate;
      return target;
    });
    const pending = slot.handleLibraryRequest(GHOST_ID, { op: 'db.open', dbPath: 'late.sqlite' });
    await started;
    const archivePart = '_ns__cindy-archive-00000000-0000-4000-8000-000000000002__mivo-canvas';
    try {
      await relocateLibraryState(GHOST_ID, archivePart);
    } finally {
      resume();
      resolve.mockRestore();
    }
    expect(await pending).toMatchObject({ ok: false, reason: 'CANCELLED' });
    expect(fs.existsSync(path.join(defaultRootBase, GHOST_ID))).toBe(false);
    await relocateLibraryState(archivePart, GHOST_ID);
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'db.open', dbPath: 'library.sqlite' })).toMatchObject({ ok: true });
  });

  it('open during relocation cannot create an empty default root', async () => {
    slot.setRelocating(GHOST_ID, true);
    try {
      expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'open' })).toMatchObject({ ok: false });
      expect(createVault).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(defaultRootBase, GHOST_ID))).toBe(false);
    } finally {
      slot.setRelocating(GHOST_ID, false);
    }
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'open' })).toMatchObject({ ok: true, state: 'ready' });
  });

  it('dbPath 非法/越界 → PATH_INVALID + INVALID_REQUEST', async () => {
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    const missing = await slot.handleLibraryRequest(GHOST_ID, { op: 'db.open' });
    expect(missing).toMatchObject({ ok: false, errorCode: 'PATH_INVALID', reason: 'INVALID_REQUEST' });
    const escaped = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'db.open', dbPath: '../escape.sqlite',
    });
    expect(escaped).toMatchObject({ ok: false, errorCode: 'PATH_INVALID', reason: 'INVALID_REQUEST' });
  });

  it('open/status vault LIBRARY_UNAVAILABLE 透传稳定 reason', async () => {
    const openSpy = vi.spyOn(LibraryVault.prototype, 'open').mockResolvedValue({
      ok: false, errorCode: 'LIBRARY_UNAVAILABLE', message: 'Library 实例已作废',
    });
    try {
      const r = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
      expect(r).toMatchObject({
        ok: false, errorCode: 'LIBRARY_UNAVAILABLE', reason: 'LIBRARY_UNAVAILABLE',
      });
    } finally {
      openSpy.mockRestore();
    }
    const statusSpy = vi.spyOn(LibraryVault.prototype, 'status').mockResolvedValue({
      ok: false, errorCode: 'LIBRARY_UNAVAILABLE', message: 'Library 根目录不可访问',
    });
    try {
      const st = await slot.handleLibraryRequest(GHOST_ID, { op: 'status' });
      expect(st).toMatchObject({
        ok: false, errorCode: 'LIBRARY_UNAVAILABLE', reason: 'LIBRARY_UNAVAILABLE',
      });
    } finally {
      statusSpy.mockRestore();
    }
  });

  it('binding 漂移:目录删除 → open 报 unavailable(disk-missing),写拒', async () => {
    const store = new LibraryBindingStore({
      getFile: () => bindingFile,
      getManagedRoots: () => [path.join(tmp, 'managed')],
      getDefaultRoot: (id) => path.join(defaultRootBase, id),
    });
    await store.setBinding(GHOST_ID, candidate);
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    expect(open.location).toBe('custom');

    await fs.promises.rm(candidate, { recursive: true });
    await slot.disposeAll();
    const open2 = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open2.ok || open2.op !== 'open') throw new Error(JSON.stringify(open2));
    expect(open2.state).toBe('unavailable');
    expect(open2.reason).toBe('disk-missing');
    const w = await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'a.txt', content: 'x' });
    expect(w.ok).toBe(false);
    if (!w.ok) {
      expect(w.errorCode).toBe('LIBRARY_UNAVAILABLE');
      expect(w.reason).toBe('LIBRARY_UNAVAILABLE');
    }
    const capsWhileUnavailable = await slot.handleLibraryRequest(GHOST_ID, { op: 'capabilities' });
    expect(capsWhileUnavailable).toEqual({
      ok: true,
      op: 'capabilities',
      capabilities: {
        version: 1,
        operations: [...GHOST_LIBRARY_CAPABILITIES_V1.operations],
        staging: { ...GHOST_LIBRARY_CAPABILITIES_V1.staging },
      },
    });
    expect(fs.existsSync(path.join(defaultRootBase, GHOST_ID, 'a.txt'))).toBe(false);
  });

  it('cached custom session: missing root stays unavailable without mkdir; same disk recovers; recreated path is binding-moved', async () => {
    const bound = await bindingStore.setBinding(GHOST_ID, candidate);
    expect(bound.ok).toBe(true);
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    expect(open.state).toBe('ready');
    expect(open.location).toBe('custom');
    const live = open as unknown as { libraryGeneration: number; libraryIdentity: string };
    expect(live.libraryGeneration).toBe(1);
    const keep = await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'keep.txt', content: 'keep-me' });
    expect(keep.ok).toBe(true);
    const customRoot = path.join(candidate, GHOST_ID);
    expect(fs.existsSync(path.join(customRoot, 'keep.txt'))).toBe(true);

    const parked = `${candidate}.parked`;
    await fs.promises.rename(candidate, parked);
    expect(fs.existsSync(customRoot)).toBe(false);

    const missingOpen = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!missingOpen.ok || missingOpen.op !== 'open') throw new Error(JSON.stringify(missingOpen));
    expect(missingOpen.state).toBe('unavailable');
    expect(missingOpen.reason).toBe('disk-missing');
    expect(missingOpen.location).toBe('custom');
    const missingStatus = await slot.handleLibraryRequest(GHOST_ID, { op: 'status' });
    if (!missingStatus.ok || missingStatus.op !== 'status') throw new Error(JSON.stringify(missingStatus));
    expect(missingStatus.state).toBe('unavailable');
    expect(missingStatus.reason).toBe('disk-missing');
    const blocked = await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'empty.txt', content: 'nope' });
    expect(blocked).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
    expect(fs.existsSync(customRoot)).toBe(false);
    expect(fs.existsSync(candidate)).toBe(false);
    expect(fs.existsSync(path.join(defaultRootBase, GHOST_ID, 'keep.txt'))).toBe(false);
    expect(fs.existsSync(path.join(defaultRootBase, GHOST_ID, 'empty.txt'))).toBe(false);

    await fs.promises.rename(parked, candidate);
    const recovered = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!recovered.ok || recovered.op !== 'open') throw new Error(JSON.stringify(recovered));
    expect(recovered.state).toBe('ready');
    expect(recovered.reason).toBeUndefined();
    expect(recovered.location).toBe('custom');
    expect((recovered as unknown as { libraryIdentity: string }).libraryIdentity).toBe(live.libraryIdentity);
    expect((recovered as unknown as { libraryGeneration: number }).libraryGeneration).toBe(live.libraryGeneration);
    const recoveredStatus = await slot.handleLibraryRequest(GHOST_ID, { op: 'status' });
    if (!recoveredStatus.ok || recoveredStatus.op !== 'status') throw new Error(JSON.stringify(recoveredStatus));
    expect(recoveredStatus.state).toBe('ready');
    const reread = await slot.handleLibraryRequest(GHOST_ID, { op: 'read', path: 'keep.txt' });
    if (!reread.ok || reread.op !== 'read') throw new Error(JSON.stringify(reread));
    expect(reread.content).toBe('keep-me');
    const retryWrite = await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'retry.txt', content: 'after-restore' });
    expect(retryWrite.ok).toBe(true);
    expect(fs.existsSync(path.join(customRoot, 'retry.txt'))).toBe(true);

    if (process.platform === 'win32') return;
    const replaced = `${candidate}.replaced`;
    await fs.promises.rename(candidate, replaced);
    await fs.promises.mkdir(candidate, { recursive: true });
    const moved = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!moved.ok || moved.op !== 'open') throw new Error(JSON.stringify(moved));
    expect(moved.state).toBe('unavailable');
    expect(moved.reason).toBe('binding-moved');
    expect(moved.location).toBe('custom');
    const movedWrite = await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'wrong-root.txt', content: 'nope' });
    expect(movedWrite).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
    expect(fs.existsSync(path.join(candidate, GHOST_ID, 'wrong-root.txt'))).toBe(false);
    expect(fs.existsSync(path.join(candidate, GHOST_ID, 'keep.txt'))).toBe(false);
  });

  it('custom 已 ready 后只丢 ghost 子目录: dispose 后再 open 不得重建空库', async () => {
    const bound = await bindingStore.setBinding(GHOST_ID, candidate);
    expect(bound.ok).toBe(true);
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    expect(open.state).toBe('ready');
    expect((await bindingStore.getBinding(GHOST_ID))?.libraryReady).toBe(true);
    const keep = await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'keep.txt', content: 'keep-me' });
    expect(keep.ok).toBe(true);
    const customRoot = path.join(candidate, GHOST_ID);
    await fs.promises.rename(customRoot, `${customRoot}.parked`);
    await slot.disposeAll();
    const after = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!after.ok || after.op !== 'open') throw new Error(JSON.stringify(after));
    expect(after.state).toBe('unavailable');
    expect(after.reason).toBe('disk-missing');
    expect(fs.existsSync(path.join(customRoot, '.cindy-library', 'meta.json'))).toBe(false);
    expect(fs.existsSync(path.join(`${customRoot}.parked`, 'keep.txt'))).toBe(true);
    const blocked = await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'empty.txt', content: 'nope' });
    expect(blocked).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
  });
  it('delayed resolveLibraryRoot: stale custom after parent rename is disk-missing without recreating empty library', async () => {
    const bound = await bindingStore.setBinding(GHOST_ID, candidate);
    expect(bound.ok).toBe(true);
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    expect(open.state).toBe('ready');
    const keep = await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'keep.txt', content: 'keep-me' });
    expect(keep.ok).toBe(true);
    const customRoot = path.join(candidate, GHOST_ID);
    expect(fs.existsSync(path.join(customRoot, 'keep.txt'))).toBe(true);
    const parked = `${candidate}.parked`;
    resolveLibraryRoot.mockImplementation(async (ghostId: string) => {
      const resolution = await LibraryBindingStore.prototype.resolveLibraryRoot.call(bindingStore, ghostId);
      if (resolution.kind === 'custom' && resolution.root !== null) {
        if (fs.existsSync(candidate)) await fs.promises.rename(candidate, parked);
      }
      return resolution;
    });
    const after = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!after.ok || after.op !== 'open') throw new Error(JSON.stringify(after));
    expect(after.state).toBe('unavailable');
    expect(after.reason).toBe('disk-missing');
    expect(fs.existsSync(candidate)).toBe(false);
    expect(fs.existsSync(customRoot)).toBe(false);
    expect(fs.existsSync(path.join(parked, GHOST_ID, 'keep.txt'))).toBe(true);
    expect(fs.existsSync(path.join(defaultRootBase, GHOST_ID, 'keep.txt'))).toBe(false);
    const blocked = await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'empty.txt', content: 'nope' });
    expect(blocked).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
  });

  it('stale resolve 后 rename+同路径新 inode:不得建空库或授权错误根', async () => {
    if (process.platform === 'win32') return;
    const bound = await bindingStore.setBinding(GHOST_ID, candidate);
    expect(bound.ok).toBe(true);
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    expect(open.state).toBe('ready');
    const keep = await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'keep.txt', content: 'keep-me' });
    expect(keep.ok).toBe(true);
    const parked = `${candidate}.parked`;
    resolveLibraryRoot.mockImplementation(async (ghostId: string) => {
      const resolution = await LibraryBindingStore.prototype.resolveLibraryRoot.call(bindingStore, ghostId);
      if (resolution.kind === 'custom' && resolution.root !== null && fs.existsSync(candidate)) {
        await fs.promises.rename(candidate, parked);
        await fs.promises.mkdir(candidate, { recursive: true });
      }
      return resolution;
    });
    const after = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!after.ok || after.op !== 'open') throw new Error(JSON.stringify(after));
    expect(after.state).toBe('unavailable');
    expect(after.reason).toBe('binding-moved');
    expect(fs.existsSync(path.join(candidate, GHOST_ID, '.cindy-library', 'meta.json'))).toBe(false);
    expect(fs.existsSync(path.join(parked, GHOST_ID, 'keep.txt'))).toBe(true);
    expect(after.authorizedReadonly).toBe(false);
    const extraRoots = syncAgentReadonlyExtraDir.mock.calls.filter((call) => call[0] === GHOST_ID).map((call) => call[1]);
    expect(extraRoots.at(-1) ?? 'none').not.toBe(path.join(candidate, GHOST_ID));
  });

  it('最后一次 inspect 后骨架 mkdir 前父目录被移走: disk-missing, keep 留 parked, 不授权空根', async () => {
    const bound = await bindingStore.setBinding(GHOST_ID, candidate);
    expect(bound.ok).toBe(true);
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    expect(open.state).toBe('ready');
    const keep = await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'keep.txt', content: 'keep-me' });
    expect(keep.ok).toBe(true);
    await slot.disposeAll();
    const parked = `${candidate}.parked`;
    let injected = false;
    createVault.mockImplementation((d) => new LibraryVault({
      ...d,
      openExistingCustom: async (req) => {
        if (!injected) {
          injected = true;
          if (fs.existsSync(candidate)) await fs.promises.rename(candidate, parked);
        }
        return openExistingCustomLibrary(req);
      },
    }));
    const after = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!after.ok || after.op !== 'open') throw new Error(JSON.stringify(after));
    expect(injected).toBe(true);
    expect(after.state).toBe('unavailable');
    expect(after.reason).toBe('disk-missing');
    expect(after.authorizedReadonly).toBe(false);
    expect(fs.existsSync(candidate)).toBe(false);
    expect(fs.existsSync(path.join(candidate, GHOST_ID, '.cindy-library', 'meta.json'))).toBe(false);
    expect(fs.existsSync(path.join(parked, GHOST_ID, 'keep.txt'))).toBe(true);
    expect(fs.existsSync(path.join(defaultRootBase, GHOST_ID, 'keep.txt'))).toBe(false);
    const extraRoots = syncAgentReadonlyExtraDir.mock.calls.filter((call) => call[0] === GHOST_ID).map((call) => call[1]);
    expect(extraRoots.at(-1) ?? 'none').not.toBe(path.join(candidate, GHOST_ID));
  });

  it('最后一次成功 inspect 后换成同路径新 inode:不得 mkdir/meta/授权替换根', async () => {
    if (process.platform === 'win32') return;
    const bound = await bindingStore.setBinding(GHOST_ID, candidate);
    expect(bound.ok).toBe(true);
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    expect(open.state).toBe('ready');
    const keep = await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'keep.txt', content: 'keep-me' });
    expect(keep.ok).toBe(true);
    await slot.disposeAll();
    const parked = `${candidate}.parked`;
    const custom = path.join(candidate, GHOST_ID);
    let injected = false;
    createVault.mockImplementation((d) => new LibraryVault({
      ...d,
      openExistingCustom: async (req) => {
        if (!injected) {
          injected = true;
          if (fs.existsSync(candidate)) await fs.promises.rename(candidate, parked);
          await fs.promises.mkdir(candidate);
        }
        return openExistingCustomLibrary(req);
      },
    }));
    const after = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!after.ok || after.op !== 'open') throw new Error(JSON.stringify(after));
    expect(injected).toBe(true);
    expect(after.state).toBe('unavailable');
    expect(after.reason).toBe('binding-moved');
    expect(after.authorizedReadonly).toBe(false);
    expect(fs.existsSync(custom)).toBe(false);
    expect(fs.existsSync(path.join(custom, '.cindy-library', 'meta.json'))).toBe(false);
    expect(fs.existsSync(path.join(parked, GHOST_ID, 'keep.txt'))).toBe(true);
    const extraRoots = syncAgentReadonlyExtraDir.mock.calls.filter((call) => call[0] === GHOST_ID).map((call) => call[1]);
    expect(extraRoots.at(-1) ?? 'none').not.toBe(custom);
  });

  it('D: helper 后 tmp readdir 换根不得写 usage.json 且拒授权替换根', async () => {
    if (process.platform === 'win32') return;
    const bound = await bindingStore.setBinding(GHOST_ID, candidate);
    expect(bound.ok).toBe(true);
    const parked = `${candidate}.parked`;
    const custom = path.join(candidate, GHOST_ID);
    let afterInit = false;
    let swapped = false;
    const origReaddir = fs.promises.readdir.bind(fs.promises);
    const origRename = fs.promises.rename.bind(fs.promises);
    const origMkdir = fs.promises.mkdir.bind(fs.promises);
    const origWriteFile = fs.promises.writeFile.bind(fs.promises);
    const readdirSpy = vi.spyOn(fs.promises, 'readdir').mockImplementation(async (target, options) => {
      const dest = String(target);
      if (afterInit && !swapped && dest.includes(`${path.sep}${GHOST_ID}${path.sep}.cindy-library${path.sep}tmp`)) {
        swapped = true;
        if (fs.existsSync(candidate)) await origRename(candidate, parked);
        await origMkdir(candidate);
        await origMkdir(custom);
        await origMkdir(path.join(custom, '.cindy-library', 'tmp'), { recursive: true });
        await origWriteFile(path.join(custom, '.cindy-library', 'meta.json'), JSON.stringify({
          version: 1, ghostId: GHOST_ID, createdAt: 1,
        }));
        await origWriteFile(path.join(custom, 'user-keep.txt'), 'user');
      }
      return origReaddir(target, options);
    });
    createVault.mockImplementation((d) => new LibraryVault({
      ...d,
      initCustomTree: async (req) => {
        const r = await initCustomLibraryTree(req);
        afterInit = true;
        return r;
      },
    }));
    const opened = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    readdirSpy.mockRestore();
    if (!opened.ok || opened.op !== 'open') throw new Error(JSON.stringify(opened));
    expect(fs.existsSync(path.join(custom, '.cindy-library', 'usage.json'))).toBe(false);
    if (swapped) {
      expect(fs.existsSync(path.join(custom, 'user-keep.txt'))).toBe(true);
      expect(opened.authorizedReadonly).toBe(false);
    }
  });

  it('旧 session teardown 只删自己捕获的引用,不踩并发新建的 session', async () => {
    const bound = await bindingStore.setBinding(GHOST_ID, candidate);
    expect(bound.ok).toBe(true);
    const first = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!first.ok || first.op !== 'open') throw new Error(JSON.stringify(first));
    expect(first.state).toBe('ready');
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let n = 0;
    const origResolve = LibraryBindingStore.prototype.resolveLibraryRoot.bind(bindingStore);
    resolveLibraryRoot.mockImplementation(async (id: string) => {
      const i = ++n;
      const res = await origResolve(id);
      if (i >= 2) await gate;
      return res;
    });
    const other = path.join(tmp, 'picked-concurrent');
    await fs.promises.mkdir(other);
    const pendingA = slot.handleLibraryRequest(GHOST_ID, { op: 'status' });
    await Promise.resolve();
    await bindingStore.setBinding(GHOST_ID, other);
    const pendingB = slot.handleLibraryRequest(GHOST_ID, { op: 'status' });
    release();
    const [a, b] = await Promise.all([pendingA, pendingB]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    const later = await slot.handleLibraryRequest(GHOST_ID, { op: 'status' });
    expect(later.ok).toBe(true);
    if (later.ok && later.op === 'status') {
      expect(later.state === 'ready' || later.state === 'unavailable').toBe(true);
    }
  });

  it('已挂 extraDir 时 confirm 与 vault.open 间 disk-missing 必须撤 grant', async () => {
    const bound = await bindingStore.setBinding(GHOST_ID, candidate);
    expect(bound.ok).toBe(true);
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    expect(open.authorizedReadonly).toBe(true);
    const grantedRoot = syncAgentReadonlyExtraDir.mock.calls.find((call) => call[0] === GHOST_ID && call[1] !== null)?.[1];
    expect(typeof grantedRoot).toBe('string');
    const parked = `${candidate}.parked`;
    const vault = createVault.mock.results.at(-1)?.value as LibraryVault;
    const orig = vault.open.bind(vault);
    vault.open = async () => {
      if (fs.existsSync(candidate)) await fs.promises.rename(candidate, parked);
      return orig();
    };
    const raced = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!raced.ok || raced.op !== 'open') throw new Error(JSON.stringify(raced));
    expect(raced.state).toBe('unavailable');
    expect(raced.reason).toBe('disk-missing');
    expect(raced.authorizedReadonly).toBe(false);
    const nullGrants = syncAgentReadonlyExtraDir.mock.calls.filter((call) => call[0] === GHOST_ID && call[1] === null);
    expect(nullGrants.length).toBeGreaterThan(0);
  });

  it('auto-open 失败后同盘归位只 status 须恢复', async () => {
    const bound = await bindingStore.setBinding(GHOST_ID, candidate);
    expect(bound.ok).toBe(true);
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'keep.txt', content: 'keep-me' });
    const parked = `${candidate}.parked`;
    let vanishOnOpen = true;
    createVault.mockImplementation((deps) => {
      const vault = new LibraryVault(deps);
      const orig = vault.open.bind(vault);
      vault.open = async () => {
        if (vanishOnOpen && fs.existsSync(candidate)) await fs.promises.rename(candidate, parked);
        return orig();
      };
      return vault;
    });
    await slot.disposeAll();
    const statusMissing = await slot.handleLibraryRequest(GHOST_ID, { op: 'status' });
    if (!statusMissing.ok || statusMissing.op !== 'status') throw new Error(JSON.stringify(statusMissing));
    expect(statusMissing.state).toBe('unavailable');
    expect(statusMissing.reason).toBe('disk-missing');
    vanishOnOpen = false;
    await fs.promises.rename(parked, candidate);
    const statusRestored = await slot.handleLibraryRequest(GHOST_ID, { op: 'status' });
    if (!statusRestored.ok || statusRestored.op !== 'status') throw new Error(JSON.stringify(statusRestored));
    expect(statusRestored.state).toBe('ready');
    const reread = await slot.handleLibraryRequest(GHOST_ID, { op: 'read', path: 'keep.txt' });
    if (!reread.ok || reread.op !== 'read') throw new Error(JSON.stringify(reread));
    expect(reread.content).toBe('keep-me');
  });

  it('重装自愈:meta 带 orphaned 标记时,会话建立后有效标记清除且不改写 meta.json', async () => {
    const root = path.join(defaultRootBase, GHOST_ID);
    const metaPath = path.join(root, '.cindy-library', 'meta.json');
    await fs.promises.mkdir(path.join(root, '.cindy-library'), { recursive: true });
    const legacyMeta = JSON.stringify({
      version: 1, ghostId: GHOST_ID, createdAt: 1, orphaned: { at: 2, name: '旧名' },
    });
    await fs.promises.writeFile(metaPath, legacyMeta);
    expect(await readLibraryOverviewCold(root, GHOST_ID)).toMatchObject({ orphaned: true });
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    expect(await readLibraryOverviewCold(root, GHOST_ID)).toMatchObject({ orphaned: false });
    expect(await fs.promises.readFile(metaPath, 'utf8')).toBe(legacyMeta);
  });

  it('owner scope 切换:旧会话作废,写入落新根,不串旧 owner 数据', async () => {
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'a.txt', content: 'owner-a' });
    const ownerARoot = path.join(defaultRootBase, GHOST_ID);
    expect(fs.existsSync(path.join(ownerARoot, 'a.txt'))).toBe(true);

    scopeKey = 'local:owner-b:1';
    defaultRootBase = path.join(tmp, 'owners', 'b', 'libraries');
    const w2 = await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'a.txt', content: 'owner-b' });
    expect(w2.ok).toBe(true);
    const ownerBRoot = path.join(defaultRootBase, GHOST_ID);
    expect(fs.existsSync(path.join(ownerBRoot, 'a.txt'))).toBe(true);
    const r = await slot.handleLibraryRequest(GHOST_ID, { op: 'read', path: 'a.txt' });
    if (!r.ok || r.op !== 'read') throw new Error(JSON.stringify(r));
    expect(r.content).toBe('owner-b');
  });

  it('reveal: 在文件夹中显示库内已有文件',
    async () => {
      await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
      await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'exports/a.psd', content: 'psd' });
      const r = await slot.handleLibraryRequest(GHOST_ID, { op: 'reveal', path: 'exports/a.psd' });
      expect(r.ok).toBe(true);
      if (!r.ok || r.op !== 'reveal') throw new Error(JSON.stringify(r));
      expect(showItemInFolder).toHaveBeenCalledTimes(1);
      const abs = String(showItemInFolder.mock.calls[0]?.[0] ?? '');
      expect(abs.endsWith(`${path.sep}exports${path.sep}a.psd`)).toBe(true);
    },
  );

  it('reveal: 库内没有该文件 → NOT_FOUND,不调用 Finder',
    async () => {
      await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
      const r = await slot.handleLibraryRequest(GHOST_ID, { op: 'reveal', path: 'exports/missing.psd' });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errorCode).toBe('NOT_FOUND');
      expect(showItemInFolder).not.toHaveBeenCalled();
    },
  );

  it('reveal: 同插件两次请求间隔不足 = RATE_LIMITED(按尝试记账)', async () => {
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'exports/a.psd', content: 'psd' });
    const first = await slot.handleLibraryRequest(GHOST_ID, { op: 'reveal', path: 'exports/a.psd' });
    expect(first.ok).toBe(true);
    clock += 1_000;
    const second = await slot.handleLibraryRequest(GHOST_ID, { op: 'reveal', path: 'exports/a.psd' });
    expect(second).toMatchObject({ ok: false, errorCode: 'RATE_LIMITED' });
    expect(showItemInFolder).toHaveBeenCalledTimes(1);
  });

  it('reveal: 解析期间账号切换则不打开文件夹', async () => {
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'exports/a.psd', content: 'psd' });
    const orig = LibraryVault.prototype.resolveExistingFile;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const opened = new Promise<void>((resolve) => {
      started = resolve;
    });
    const spy = vi.spyOn(LibraryVault.prototype, 'resolveExistingFile').mockImplementation(async function (
      this: LibraryVault,
      relPath: string,
    ) {
      started();
      await gate;
      return orig.call(this, relPath);
    });
    try {
      const pending = slot.handleLibraryRequest(GHOST_ID, { op: 'reveal', path: 'exports/a.psd' });
      await opened;
      scopeKey = 'local:owner-b:1';
      await slot.disposeAll();
      release();
      const r = await pending;
      expect(r).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
      expect(showItemInFolder).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('saveAs: 用户取消不复制;确认则拷到所选路径,成功只回库内相对键',
    async () => {
      await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
      await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'exports/a.psd', content: 'psd-bytes' });
      showSaveDialog.mockResolvedValueOnce({ canceled: true });
      const cancelled = await slot.handleLibraryRequest(GHOST_ID, {
        op: 'saveAs', path: 'exports/a.psd', name: 'layers.psd',
      });
      expect(cancelled).toEqual({ ok: true, op: 'saveAs', cancelled: true });
      expect(showSaveDialog).toHaveBeenCalledWith({
        defaultPath: 'layers.psd',
        ghostName: '测试意识',
      });

      clock += 4_000;
      const dest = path.join(tmp, 'Desktop', 'out.psd');
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: dest });
      const saved = await slot.handleLibraryRequest(GHOST_ID, {
        op: 'saveAs', path: 'exports/a.psd', name: 'layers.psd',
      });
      expect(saved.ok).toBe(true);
      if (!saved.ok || saved.op !== 'saveAs' || saved.cancelled) throw new Error(JSON.stringify(saved));
      expect(saved.path).toBe('exports/a.psd');
      expect(saved.bytes).toBeGreaterThan(0);
      expect(JSON.stringify(saved)).not.toContain(dest);
      expect(fs.readFileSync(dest, 'utf8')).toBe('psd-bytes');
    },
  );

  it('saveAs: 覆盖已有目标时先写临时文件;拷贝失败则原文件原样', async () => {
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'exports/a.psd', content: 'new-psd' });
    const dest = path.join(tmp, 'Desktop', 'existing.psd');
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await fs.promises.writeFile(dest, 'keep-me');

    clock += 4_000;
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: dest });
    const copy = vi.spyOn(fs.promises, 'copyFile').mockRejectedValueOnce(new Error('ENOSPC'));
    try {
      const r = await slot.handleLibraryRequest(GHOST_ID, { op: 'saveAs', path: 'exports/a.psd' });
      expect(r).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
      expect(fs.readFileSync(dest, 'utf8')).toBe('keep-me');
    } finally {
      copy.mockRestore();
    }

    clock += 4_000;
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: dest });
    const saved = await slot.handleLibraryRequest(GHOST_ID, { op: 'saveAs', path: 'exports/a.psd' });
    expect(saved.ok).toBe(true);
    expect(fs.readFileSync(dest, 'utf8')).toBe('new-psd');
  });

  it('saveAs: 同插件两次请求间隔不足 = RATE_LIMITED(按尝试记账)', async () => {
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'exports/a.psd', content: 'psd' });
    showSaveDialog.mockResolvedValue({ canceled: true });
    expect((await slot.handleLibraryRequest(GHOST_ID, { op: 'saveAs', path: 'exports/a.psd' })).ok).toBe(true);
    clock += 1_000;
    const second = await slot.handleLibraryRequest(GHOST_ID, { op: 'saveAs', path: 'exports/a.psd' });
    expect(second).toMatchObject({ ok: false, errorCode: 'RATE_LIMITED' });
    expect(showSaveDialog).toHaveBeenCalledTimes(1);
  });

  it('saveAs: 已有另存为窗口在场 = BUSY,不排队', async () => {
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'exports/a.psd', content: 'psd' });
    let release: (value: { canceled: boolean; filePath?: string }) => void = () => {};
    const gate = new Promise<{ canceled: boolean; filePath?: string }>((resolve) => {
      release = resolve;
    });
    let dialogOpened!: () => void;
    const opened = new Promise<void>((resolve) => {
      dialogOpened = resolve;
    });
    showSaveDialog.mockImplementationOnce(() => {
      dialogOpened();
      return gate;
    });
    const first = slot.handleLibraryRequest(GHOST_ID, { op: 'saveAs', path: 'exports/a.psd' });
    await opened;
    clock += 4_000;
    const second = await slot.handleLibraryRequest(GHOST_ID, { op: 'saveAs', path: 'exports/a.psd' });
    expect(second).toMatchObject({ ok: false, errorCode: 'BUSY' });
    release({ canceled: true });
    expect(await first).toEqual({ ok: true, op: 'saveAs', cancelled: true });
  });

  it('saveAs: 拷贝期间账号切换则不替换已有目标', async () => {
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'exports/a.psd', content: 'new-psd' });
    const dest = path.join(tmp, 'Desktop', 'existing.psd');
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await fs.promises.writeFile(dest, 'keep-me');
    clock += 4_000;
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: dest });

    const origCopy = fs.promises.copyFile.bind(fs.promises);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const opened = new Promise<void>((resolve) => {
      started = resolve;
    });
    const spy = vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (src, dst, mode) => {
      started();
      await gate;
      return origCopy(src, dst, mode);
    });
    try {
      const pending = slot.handleLibraryRequest(GHOST_ID, { op: 'saveAs', path: 'exports/a.psd' });
      await opened;
      scopeKey = 'local:owner-b:1';
      await slot.disposeAll();
      release();
      const r = await pending;
      expect(r).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE', reason: 'CANCELLED' });
      expect(fs.readFileSync(dest, 'utf8')).toBe('keep-me');
    } finally {
      spy.mockRestore();
    }
  });

  it('saveAs: 对话框期间账号切换则拒绝拷贝,不把源文件拷出', async () => {
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'exports/a.psd', content: 'secret-psd' });
    const dest = path.join(tmp, 'Desktop', 'leaked.psd');
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    let release: (value: { canceled: boolean; filePath?: string }) => void = () => {};
    const gate = new Promise<{ canceled: boolean; filePath?: string }>((resolve) => {
      release = resolve;
    });
    let dialogOpened!: () => void;
    const opened = new Promise<void>((resolve) => {
      dialogOpened = resolve;
    });
    showSaveDialog.mockImplementationOnce(() => {
      dialogOpened();
      return gate;
    });
    const pending = slot.handleLibraryRequest(GHOST_ID, { op: 'saveAs', path: 'exports/a.psd' });
    await opened;
    scopeKey = 'local:owner-b:1';
    await slot.disposeAll();
    release({ canceled: false, filePath: dest });
    const r = await pending;
    expect(r).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE', reason: 'CANCELLED' });
    expect(fs.existsSync(dest)).toBe(false);
  });

  const MIN_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR42mNgAAAAAgAB5Sfe/AAAAABJRU5ErkJggg==',
    'base64',
  );
  const pngB64 = MIN_PNG.toString('base64');
  const truncatedPng = MIN_PNG.subarray(0, 24);

  it('clipboardWrite: 成功写回 bytes,不调用 Finder/saveAs',
    async () => {
      await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
      const r = await slot.handleLibraryRequest(GHOST_ID, {
        op: 'clipboardWrite', content: pngB64, encoding: 'base64',
      });
      expect(r).toEqual({ ok: true, op: 'clipboardWrite', bytes: MIN_PNG.byteLength });
      expect(writeClipboardPng).toHaveBeenCalledTimes(1);
      expect(Buffer.from(writeClipboardPng.mock.calls[0]?.[0] as Buffer)).toEqual(MIN_PNG);
      expect(showItemInFolder).not.toHaveBeenCalled();
      expect(showSaveDialog).not.toHaveBeenCalled();
      expect(JSON.stringify(r)).not.toContain(tmp);
    },
  );

  it('clipboardWrite: 空字节失败,不调用 writeClipboardPng', async () => {
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    const r = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'clipboardWrite', content: '', encoding: 'base64',
    });
    expect(r).toMatchObject({ ok: false, errorCode: 'PATH_INVALID', reason: 'INVALID_REQUEST' });
    expect(writeClipboardPng).not.toHaveBeenCalled();
  });

  it('clipboardWrite: 非法 encoding / 非 base64 / 非 PNG 失败,不调用 writeClipboardPng', async () => {
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    const utf8 = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'clipboardWrite', content: pngB64, encoding: 'utf8',
    });
    expect(utf8).toMatchObject({ ok: false, errorCode: 'PATH_INVALID', reason: 'INVALID_REQUEST' });
    const badB64 = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'clipboardWrite', content: '%%%not-base64%%%', encoding: 'base64',
    });
    expect(badB64).toMatchObject({ ok: false, errorCode: 'PATH_INVALID', reason: 'INVALID_REQUEST' });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]).toString('base64');
    const notPng = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'clipboardWrite', content: jpeg, encoding: 'base64',
    });
    expect(notPng).toMatchObject({ ok: false, errorCode: 'PATH_INVALID', reason: 'INVALID_REQUEST' });
    const padded = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'clipboardWrite', content: `${pngB64}=AAAA`, encoding: 'base64',
    });
    expect(padded).toMatchObject({ ok: false, errorCode: 'PATH_INVALID', reason: 'INVALID_REQUEST' });
    const truncated = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'clipboardWrite', content: truncatedPng.toString('base64'), encoding: 'base64',
    });
    expect(truncated).toMatchObject({ ok: false, errorCode: 'PATH_INVALID', reason: 'INVALID_REQUEST' });
    const iendInIdat = Buffer.concat([
      MIN_PNG.subarray(0, 41),
      Buffer.from('IEND', 'ascii'),
      MIN_PNG.subarray(41),
    ]);
    const embedded = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'clipboardWrite', content: iendInIdat.toString('base64'), encoding: 'base64',
    });
    expect(embedded).toMatchObject({ ok: false, errorCode: 'PATH_INVALID', reason: 'INVALID_REQUEST' });
    const trailing = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'clipboardWrite', content: Buffer.concat([MIN_PNG, Buffer.from([0x00])]).toString('base64'), encoding: 'base64',
    });
    expect(trailing).toMatchObject({ ok: false, errorCode: 'PATH_INVALID', reason: 'INVALID_REQUEST' });
    expect(writeClipboardPng).not.toHaveBeenCalled();
    expect(showItemInFolder).not.toHaveBeenCalled();
    expect(showSaveDialog).not.toHaveBeenCalled();
  });

  it('clipboardWrite: 超限 payload 失败且上限是有限整数', async () => {
    expect(Number.isFinite(LIBRARY_CLIPBOARD_WRITE_MAX_BYTES)).toBe(true);
    expect(LIBRARY_CLIPBOARD_WRITE_MAX_BYTES).toBeGreaterThan(0);
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    const tooBig = 'A'.repeat(Math.floor((LIBRARY_CLIPBOARD_WRITE_MAX_BYTES * 4) / 3) + 16);
    const r = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'clipboardWrite', content: tooBig, encoding: 'base64',
    });
    expect(r).toMatchObject({ ok: false, errorCode: 'TOO_LARGE' });
    expect(writeClipboardPng).not.toHaveBeenCalled();
  });

  function paddedPng(totalBytes: number): Buffer {
    const iendAt = MIN_PNG.byteLength - 12;
    const type = Buffer.from('miVo', 'ascii');
    const data = Buffer.alloc(totalBytes - MIN_PNG.byteLength - 12);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(data.byteLength);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([type, data])) >>> 0);
    const png = Buffer.concat([MIN_PNG.subarray(0, iendAt), header, type, data, crc, MIN_PNG.subarray(iendAt)]);
    expect(png.byteLength).toBe(totalBytes);
    return png;
  }

  it('clipboardWrite: 上限是十进制 20MB,旧 16MiB 以上可写,边界 +1 与 20MiB 拒绝', async () => {
    expect(LIBRARY_CLIPBOARD_WRITE_MAX_BYTES).toBe(20_000_000);
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    for (const size of [16 * 1024 * 1024 + 1, 19_999_999, 20_000_000]) {
      clock += 4_000;
      const r = await slot.handleLibraryRequest(GHOST_ID, {
        op: 'clipboardWrite', content: paddedPng(size).toString('base64'), encoding: 'base64',
      });
      expect(r).toEqual({ ok: true, op: 'clipboardWrite', bytes: size });
    }
    expect(writeClipboardPng).toHaveBeenCalledTimes(3);
    const overByOne = paddedPng(20_000_001).toString('base64');
    expect(overByOne.length).toBe(paddedPng(20_000_000).toString('base64').length);
    for (const content of [overByOne, paddedPng(20 * 1024 * 1024).toString('base64')]) {
      clock += 4_000;
      const r = await slot.handleLibraryRequest(GHOST_ID, {
        op: 'clipboardWrite', content, encoding: 'base64',
      });
      expect(r).toMatchObject({ ok: false, errorCode: 'TOO_LARGE' });
    }
    expect(writeClipboardPng).toHaveBeenCalledTimes(3);
  });

  it('clipboardWrite: 生产注入无主壳窗 → UNSUPPORTED,不伪装 INTERNAL', async () => {
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    clock += 4_000;
    writeClipboardPng.mockImplementationOnce(async () => {
      throw new Error('没有可挂靠的宿主窗口');
    });
    const r = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'clipboardWrite', content: pngB64, encoding: 'base64',
    });
    expect(r).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED', reason: 'NO_VISIBLE_WINDOW' });
    expect(writeClipboardPng).toHaveBeenCalledTimes(1);
  });

  it('clipboardWrite: 无 handler → UNSUPPORTED + IMPLEMENTATION_UNSUPPORTED,不等于旧宿主', async () => {
    const noHandler = new GhostLibrarySlot({
      getGhost: (id) => ghosts.get(id) ?? null,
      bindingStore,
      getDefaultRoot: (id) => path.join(defaultRootBase, id),
      captureOwnerScope: () => captureOwnerScope(),
      createVault: (d) => createVault(d),
      createSqlService: (d) => createSqlService(d),
      getDiskFreeBytes: async () => 1024 ** 4,
      workerScriptPath: () => path.join(tmp, 'unused-worker.js'),
      betterSqliteModulePath: () => 'better-sqlite3',
      showSaveDialog: (...args: unknown[]) => showSaveDialog(...args),
      now: () => clock,
    });
    try {
      await noHandler.handleLibraryRequest(GHOST_ID, { op: 'open' });
      const r = await noHandler.handleLibraryRequest(GHOST_ID, {
        op: 'clipboardWrite', content: pngB64, encoding: 'base64',
      });
      expect(r).toMatchObject({
        ok: false,
        errorCode: 'UNSUPPORTED',
        reason: 'IMPLEMENTATION_UNSUPPORTED',
      });
      const caps = await noHandler.handleLibraryRequest(GHOST_ID, { op: 'capabilities' });
      expect(classifyGhostLibraryOperationSupport(caps, 'clipboardWrite')).toBe('supported');
    } finally {
      await noHandler.disposeAll();
    }
  });

  it('saveAs: 无可见窗口 → INTERNAL + NO_VISIBLE_WINDOW,能力查询仍 supported', async () => {
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'exports/a.psd', content: 'psd' });
    clock += 4_000;
    showSaveDialog.mockImplementationOnce(async () => {
      throw new Error('没有可挂靠的宿主窗口');
    });
    const r = await slot.handleLibraryRequest(GHOST_ID, { op: 'saveAs', path: 'exports/a.psd' });
    expect(r).toMatchObject({ ok: false, errorCode: 'INTERNAL', reason: 'NO_VISIBLE_WINDOW' });
    const caps = await slot.handleLibraryRequest(GHOST_ID, { op: 'capabilities' });
    expect(classifyGhostLibraryOperationSupport(caps, 'saveAs')).toBe('supported');
  });

  it('clipboardWrite: 未知 op 仍拒,不调用 writeClipboardPng', async () => {
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    const r = await slot.handleLibraryRequest(GHOST_ID, { op: 'clipboardPaste' });
    expect(r).toMatchObject({ ok: false, errorCode: 'PATH_INVALID', reason: 'INVALID_REQUEST' });
    expect(writeClipboardPng).not.toHaveBeenCalled();
  });

  it('clipboardWrite: 同插件两次请求间隔不足 = RATE_LIMITED(按尝试记账)', async () => {
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    const first = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'clipboardWrite', content: pngB64, encoding: 'base64',
    });
    expect(first.ok).toBe(true);
    clock += 1_000;
    const second = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'clipboardWrite', content: pngB64, encoding: 'base64',
    });
    expect(second).toMatchObject({ ok: false, errorCode: 'RATE_LIMITED' });
    expect(writeClipboardPng).toHaveBeenCalledTimes(1);
  });

  it('clipboardWrite: 账号切换后旧会话不得继续写', async () => {
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const opened = new Promise<void>((resolve) => {
      started = resolve;
    });
    writeClipboardPng.mockImplementationOnce(async () => {
      started();
      await gate;
    });
    const pending = slot.handleLibraryRequest(GHOST_ID, {
      op: 'clipboardWrite', content: pngB64, encoding: 'base64',
    });
    await opened;
    scopeKey = 'local:owner-b:1';
    await slot.disposeAll();
    release();
    const r = await pending;
    expect(r).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE', reason: 'CANCELLED' });
    expect(showSaveDialog).not.toHaveBeenCalled();
  });

  it('open/status 握手含 authorizedReadonly 与 generation/identity,JSON 不含绝对库根', async () => {
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    const openHs = open as unknown as {
      authorizedReadonly: boolean;
      libraryGeneration: number;
      libraryIdentity: string;
    };
    expect(openHs.authorizedReadonly).toBe(true);
    expect(openHs.libraryGeneration).toBe(0);
    expect(openHs.libraryIdentity).toMatch(/^[0-9a-f]{64}$/);
    expect(openHs.libraryIdentity).toBe(mintLibraryEpochIdentity({
      ghostId: GHOST_ID,
      ownerScopeKey: 'local:owner-a:1',
      generation: 0,
      rootDir: path.join(defaultRootBase, GHOST_ID),
      grantedAt: 0,
    }));
    const dumped = JSON.stringify(open);
    expect(dumped).not.toContain(defaultRootBase);
    expect(dumped).not.toMatch(/\/Users\//);
    expect(dumped).not.toContain(tmp);

    const st = await slot.handleLibraryRequest(GHOST_ID, { op: 'status' });
    expect((st as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(true);
    const probeDump = JSON.stringify({ open, status: st });
    expect(probeDump).not.toContain(defaultRootBase);
    expect(probeDump).not.toMatch(/\/Users\/.*\/libraries\//);
  });

  it('open 把库根交给 extraDirs 同步;dispose 时撤槽', async () => {
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    expect(syncAgentReadonlyExtraDir).toHaveBeenCalledWith(
      GHOST_ID,
      path.join(defaultRootBase, GHOST_ID),
    );
    await slot.disposeGhost(GHOST_ID);
    expect(syncAgentReadonlyExtraDir).toHaveBeenCalledWith(GHOST_ID, null);
  });

  it.each([
    ['SQL disposal fails', 'SQL close failed'],
    ['the hold retires after vault invalidation', 'Library hold expired'],
    ['extra-dir revocation fails', 'extra-dir revoke failed'],
  ])('a successor maintenance hold revokes the old extra-dir grant when %s', async (failure, message) => {
    const root = path.join(defaultRootBase, GHOST_ID);
    const opened = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    expect(opened).toMatchObject({ ok: true, authorizedReadonly: true });
    const sql = createSqlService.mock.results[0].value as LibrarySqlService;
    const vault = createVault.mock.results[0].value as LibraryVault;
    let generation = 1;
    const assertHeld = (expected: number) => () => {
      if (generation !== expected) throw new Error('Library hold expired');
    };
    syncAgentReadonlyExtraDir.mockClear();
    if (failure === 'SQL disposal fails') {
      vi.spyOn(sql, 'disposeStrict').mockRejectedValueOnce(new Error(message));
    } else if (failure === 'the hold retires after vault invalidation') {
      const invalidate = vault.invalidateStrict.bind(vault);
      vi.spyOn(vault, 'invalidateStrict').mockImplementationOnce(async () => {
        await invalidate();
        generation = 2;
      });
    } else {
      syncAgentReadonlyExtraDir.mockRejectedValueOnce(new Error(message));
    }

    await expect(slot.closeForMaintenance(GHOST_ID, undefined, assertHeld(1))).rejects.toThrow(message);
    expect(slot['sessions'].has(GHOST_ID)).toBe(false);
    expect(slot['extraDirGrant']).toEqual({ ghostId: GHOST_ID, root });
    generation = 2;
    syncAgentReadonlyExtraDir.mockClear();

    await slot.closeForMaintenance(GHOST_ID, undefined, assertHeld(2));
    expect(syncAgentReadonlyExtraDir).toHaveBeenCalledExactlyOnceWith(GHOST_ID, null);
    expect(slot['extraDirGrant']).toBeNull();
    expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'open' })).toMatchObject({ ok: true });
    expect(createSqlService).toHaveBeenCalledTimes(2);
    expect(createVault).toHaveBeenCalledTimes(2);
  });

  it('bind generation 变了:握手换身份,extraDirs 同步新根不留旧根', async () => {
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    const defaultRoot = path.join(defaultRootBase, GHOST_ID);
    expect(syncAgentReadonlyExtraDir).toHaveBeenCalledWith(GHOST_ID, defaultRoot);

    const bound = await bindingStore.setBinding(GHOST_ID, candidate);
    expect(bound.ok).toBe(true);
    await slot.disposeGhost(GHOST_ID);
    syncAgentReadonlyExtraDir.mockClear();

    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    const hs = open as unknown as {
      authorizedReadonly: boolean;
      libraryGeneration: number;
      libraryIdentity: string;
    };
    expect(hs.authorizedReadonly).toBe(true);
    expect(hs.libraryGeneration).toBe(1);
    expect(hs.libraryIdentity).toMatch(/^[0-9a-f]{64}$/);
    const boundRecord = await bindingStore.getBinding(GHOST_ID);
    expect(boundRecord).not.toBeNull();
    expect(hs.libraryIdentity).toBe(mintLibraryEpochIdentity({
      ghostId: GHOST_ID,
      ownerScopeKey: 'local:owner-a:1',
      generation: 1,
      rootDir: path.join(await fs.promises.realpath(candidate), GHOST_ID),
      grantedAt: boundRecord!.grantedAt,
    }));
    const dumped = JSON.stringify(open);
    expect(dumped).not.toContain(candidate);
    expect(dumped).not.toContain(defaultRoot);
    expect(dumped).not.toMatch(/\/Users\/.*\/libraries\//);

    const newRoot = path.join(await fs.promises.realpath(candidate), GHOST_ID);
    expect(syncAgentReadonlyExtraDir).toHaveBeenCalledWith(GHOST_ID, newRoot);
    expect(syncAgentReadonlyExtraDir.mock.calls.map((call) => call[1])).not.toContain(defaultRoot);
  });

  it('extraDirs 同步失败则握手 authorizedReadonly=false,不假装授权', async () => {
    syncAgentReadonlyExtraDir.mockRejectedValue(new Error('require app-server 0.144.6 or newer'));
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    expect((open as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(false);
    expect(JSON.stringify(open)).not.toContain(defaultRootBase);
  });

  it('extraDirs 同步 no-op/未实写则握手 authorizedReadonly=false,不假装授权', async () => {
    syncAgentReadonlyExtraDir.mockResolvedValue('not-granted');
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    expect((open as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(false);
    expect(JSON.stringify(open)).not.toContain(defaultRootBase);
    expect(syncAgentReadonlyExtraDir).toHaveBeenCalledWith(
      GHOST_ID,
      path.join(defaultRootBase, GHOST_ID),
    );
  });

  it('extraDirs 后来实写成功,status 握手改为 authorizedReadonly=true', async () => {
    syncAgentReadonlyExtraDir.mockResolvedValue('not-granted');
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    expect((open as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(false);
    syncAgentReadonlyExtraDir.mockResolvedValue('granted');
    const st = await slot.handleLibraryRequest(GHOST_ID, { op: 'status' });
    expect((st as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(true);
  });

  it('extraDirs 被更新一轮取代时,已授权握手不回退成 false', async () => {
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    expect((open as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(true);
    syncAgentReadonlyExtraDir.mockResolvedValueOnce('superseded');
    const st = await slot.handleLibraryRequest(GHOST_ID, { op: 'status' });
    expect((st as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(true);
  });

  it('A 已授权后 B 被 superseded,B 不得把 A 的根当成自己已授权', async () => {
    const otherId = 'other-library';
    ghosts.set(otherId, makeGhost(true, true, otherId));
    const openA = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    expect((openA as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(true);
    syncAgentReadonlyExtraDir.mockResolvedValue('superseded');
    const openB = await slot.handleLibraryRequest(otherId, { op: 'open' });
    expect((openB as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(false);
    const stA = await slot.handleLibraryRequest(GHOST_ID, { op: 'status' });
    expect((stA as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(true);
  });

  it('A granted 后 B granted,A 被 superseded 不得再报已授权', async () => {
    const otherId = 'other-library';
    ghosts.set(otherId, makeGhost(true, true, otherId));
    const openA = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    expect((openA as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(true);
    syncAgentReadonlyExtraDir.mockResolvedValue('granted');
    const openB = await slot.handleLibraryRequest(otherId, { op: 'open' });
    expect((openB as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(true);
    syncAgentReadonlyExtraDir.mockResolvedValue('superseded');
    const stA = await slot.handleLibraryRequest(GHOST_ID, { op: 'status' });
    expect((stA as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(false);
    const stB = await slot.handleLibraryRequest(otherId, { op: 'status' });
    expect((stB as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(true);
  });

  it('B granted 后 A 漂移 open 不得撤掉 B 的槽', async () => {
    const otherId = 'other-library';
    ghosts.set(otherId, makeGhost(true, true, otherId));
    syncAgentReadonlyExtraDir.mockResolvedValue('granted');
    const openB = await slot.handleLibraryRequest(otherId, { op: 'open' });
    expect((openB as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(true);
    const store = new LibraryBindingStore({
      getFile: () => bindingFile,
      getManagedRoots: () => [path.join(tmp, 'managed')],
      getDefaultRoot: (id) => path.join(defaultRootBase, id),
    });
    await store.setBinding(GHOST_ID, candidate);
    await fs.promises.rm(candidate, { recursive: true });
    syncAgentReadonlyExtraDir.mockClear();
    const openA = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    expect((openA as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(false);
    expect(syncAgentReadonlyExtraDir).not.toHaveBeenCalled();
    const stB = await slot.handleLibraryRequest(otherId, { op: 'status' });
    expect((stB as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(true);
  });

  it('仅 status 不挂 extraDirs;A open 后 B status 不得抢槽', async () => {
    const first = await slot.handleLibraryRequest(GHOST_ID, { op: 'status' });
    expect((first as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(false);
    expect(syncAgentReadonlyExtraDir).not.toHaveBeenCalled();

    const otherId = 'other-library';
    ghosts.set(otherId, makeGhost(true, true, otherId));
    const openA = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    expect((openA as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(true);
    syncAgentReadonlyExtraDir.mockClear();
    const stB = await slot.handleLibraryRequest(otherId, { op: 'status' });
    expect((stB as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(false);
    expect(syncAgentReadonlyExtraDir).not.toHaveBeenCalled();
    const stA = await slot.handleLibraryRequest(GHOST_ID, { op: 'status' });
    expect((stA as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(true);
  });

  it('B granted 后 A dispose 不得撤掉 B 的槽', async () => {
    const otherId = 'other-library';
    ghosts.set(otherId, makeGhost(true, true, otherId));
    syncAgentReadonlyExtraDir.mockResolvedValue('granted');
    const openB = await slot.handleLibraryRequest(otherId, { op: 'open' });
    expect((openB as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(true);
    syncAgentReadonlyExtraDir.mockClear();
    await slot.disposeGhost(GHOST_ID);
    expect(syncAgentReadonlyExtraDir).not.toHaveBeenCalled();
    const stB = await slot.handleLibraryRequest(otherId, { op: 'status' });
    expect((stB as unknown as { authorizedReadonly: boolean }).authorizedReadonly).toBe(true);
  });

  it.each(['expiry', 'io', 'abort', 'dispose'] as const)('releases stream epochs on %s without commit', async (reason) => {
    createVault.mockImplementation((d) => new LibraryVault({ ...d, now: () => clock }));
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    const begin = await slot.handleLibraryRequest(GHOST_ID, { op: 'writeBegin', path: 'stream.txt', totalBytes: 1 });
    if (!begin.ok || begin.op !== 'writeBegin') throw new Error(JSON.stringify(begin));
    const epochs = (slot as unknown as { writeEpochByStream: Map<string, unknown> }).writeEpochByStream;
    expect(epochs.has(begin.streamId)).toBe(true);
    const invalid = await slot.handleLibraryRequest(GHOST_ID, { op: 'writeChunk', streamId: begin.streamId, seq: 2, content: 'x' });
    expect(invalid.ok).toBe(false);
    expect(epochs.has(begin.streamId)).toBe(true);
    if (reason === 'expiry') {
      clock += 300_001;
      const next = await slot.handleLibraryRequest(GHOST_ID, { op: 'writeBegin', path: 'next.txt', totalBytes: 1 });
      expect(next.ok).toBe(true);
    } else if (reason === 'io') {
      const open = vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(new Error('task IO failure'));
      try {
        const failed = await slot.handleLibraryRequest(GHOST_ID, { op: 'writeChunk', streamId: begin.streamId, seq: 1, content: 'x' });
        expect(failed.ok).toBe(false);
      } finally { open.mockRestore(); }
    } else if (reason === 'abort') {
      await slot.handleLibraryRequest(GHOST_ID, { op: 'writeAbort', streamId: begin.streamId });
    } else {
      await slot.disposeAll();
    }
    expect(epochs.has(begin.streamId)).toBe(false);
  });

  it('writeCommit ACK 含 64-hex sha256 与捕获的 epoch,旧插件可忽略新字段', async () => {
    const body = 'pixel-bytes';
    const sha = createHash('sha256').update(body).digest('hex');
    const rel = 'assets/ab/abc123def456abc123def456abc123de/blob.png';
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    const begin = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'writeBegin', path: rel, totalBytes: Buffer.byteLength(body), sha256: sha,
    });
    if (!begin.ok || begin.op !== 'writeBegin') throw new Error(JSON.stringify(begin));
    const chunk = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'writeChunk', streamId: begin.streamId, seq: 1, content: body,
    });
    expect(chunk.ok).toBe(true);
    const commit = await slot.handleLibraryRequest(GHOST_ID, { op: 'writeCommit', streamId: begin.streamId });
    const expectedIdentity = mintLibraryEpochIdentity({
      ghostId: GHOST_ID,
      ownerScopeKey: 'local:owner-a:1',
      generation: 0,
      rootDir: path.join(defaultRootBase, GHOST_ID),
      grantedAt: 0,
    });
    expect(commit).toEqual({
      ok: true,
      op: 'writeCommit',
      path: rel,
      bytes: Buffer.byteLength(body),
      sha256: sha,
      libraryGeneration: 0,
      libraryIdentity: expectedIdentity,
    });
    expect(commit.ok && 'sha256' in commit && /^[0-9a-f]{64}$/.test(commit.sha256)).toBe(true);
    const { libraryGeneration, libraryIdentity, ...legacy } = commit as {
      ok: true; op: 'writeCommit'; path: string; bytes: number; sha256: string;
      libraryGeneration?: number; libraryIdentity?: string;
    };
    expect(legacy).toEqual({
      ok: true, op: 'writeCommit', path: rel, bytes: Buffer.byteLength(body), sha256: sha,
    });
    expect(libraryGeneration).toBe(0);
    expect(libraryIdentity).toBe(expectedIdentity);
    expect(JSON.stringify(commit)).not.toContain('local:owner');
    expect(JSON.stringify(commit)).not.toContain(defaultRootBase);
    expect(fs.existsSync(path.join(tmp, 'libraryConfirmed.ts'))).toBe(false);
    expect(fs.existsSync(path.join(process.cwd(), 'apps/desktop/src/main/cindy-brain/libraryConfirmed.ts'))).toBe(false);
  });

  it('available 引用:授权相对键,未授权 cindy-media,SVG 未授权不可读', () => {
    const hash = 'c'.repeat(64);
    expect(libraryAvailableRef({ authorized: true, hash, ext: 'png', confirmed: true }))
      .toBe(`library:assets/${hash.slice(0, 2)}/${hash}/blob.png`);
    expect(libraryAvailableRef({ authorized: false, hash, ext: 'png', confirmed: true }))
      .toBe(`cindy-media://blobs/${hash}.png`);
    expect(libraryAvailableRef({ authorized: false, hash, ext: 'svg', confirmed: true })).toBeNull();
    expect(libraryAvailableRef({ authorized: true, hash, ext: 'png', confirmed: false })).toBeNull();
  });

  it('write 回执 epoch 来自写入 session,owner 切换后新写入不换绑旧回执', async () => {
    const first = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'write', path: 'assets/aa/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/blob.png', content: 'a',
    });
    if (!first.ok || first.op !== 'write') throw new Error(JSON.stringify(first));
    const firstIdentity = first.libraryIdentity;
    expect(first.libraryGeneration).toBe(0);
    expect(firstIdentity).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(first)).not.toContain('local:owner');

    scopeKey = 'local:owner-b:1';
    defaultRootBase = path.join(tmp, 'owners', 'b', 'libraries');
    const second = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'write', path: 'assets/bb/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/blob.png', content: 'b',
    });
    if (!second.ok || second.op !== 'write') throw new Error(JSON.stringify(second));
    const ownerBRoot = path.join(tmp, 'owners', 'b', 'libraries', GHOST_ID);
    expect(second.libraryIdentity).not.toBe(firstIdentity);
    expect(second.libraryIdentity).toBe(mintLibraryEpochIdentity({
      ghostId: GHOST_ID,
      ownerScopeKey: 'local:owner-b:1',
      generation: 0,
      rootDir: ownerBRoot,
      grantedAt: 0,
    }));
    expect(first.libraryIdentity).toBe(firstIdentity);
    expect(JSON.stringify(second)).not.toContain('local:owner');
  });

  it('writeCommit epoch 在 writeBegin 捕获,切根后不得拼当前身份', async () => {
    const body = 'stream-pixel';
    const sha = createHash('sha256').update(body).digest('hex');
    const rel = `assets/${sha.slice(0, 2)}/${sha}/blob.png`;
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    const begin = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'writeBegin', path: rel, totalBytes: Buffer.byteLength(body), sha256: sha,
    });
    if (!begin.ok || begin.op !== 'writeBegin') throw new Error(JSON.stringify(begin));
    const beginIdentity = mintLibraryEpochIdentity({
      ghostId: GHOST_ID,
      ownerScopeKey: 'local:owner-a:1',
      generation: 0,
      rootDir: path.join(defaultRootBase, GHOST_ID),
      grantedAt: 0,
    });
    await slot.handleLibraryRequest(GHOST_ID, {
      op: 'writeChunk', streamId: begin.streamId, seq: 1, content: body,
    });
    const bound = await bindingStore.setBinding(GHOST_ID, candidate);
    expect(bound.ok).toBe(true);
    await slot.disposeGhost(GHOST_ID);
    const openB = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!openB.ok || openB.op !== 'open') throw new Error(JSON.stringify(openB));
    expect(openB.libraryIdentity).not.toBe(beginIdentity);
    const stale = await slot.handleLibraryRequest(GHOST_ID, { op: 'writeCommit', streamId: begin.streamId });
    expect(stale).toMatchObject({ ok: false, errorCode: 'STREAM_INVALID' });
    expect(JSON.stringify(stale)).not.toContain(openB.libraryIdentity);
  });

  it('默认 D→自定义 C→默认 D:两端绑定身份可复用,中间握手不同,旧回执不得当当前激活', async () => {
    const first = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'write', path: 'assets/aa/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/blob.png', content: 'd1',
    });
    if (!first.ok || first.op !== 'write') throw new Error(JSON.stringify(first));
    const defaultEpoch = {
      libraryGeneration: first.libraryGeneration,
      libraryIdentity: first.libraryIdentity,
    };
    expect(defaultEpoch.libraryGeneration).toBe(0);
    expect(defaultEpoch.libraryIdentity).toMatch(/^[0-9a-f]{64}$/);

    const bound = await bindingStore.setBinding(GHOST_ID, candidate);
    expect(bound.ok).toBe(true);
    await slot.disposeGhost(GHOST_ID);
    const customOpen = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!customOpen.ok || customOpen.op !== 'open') throw new Error(JSON.stringify(customOpen));
    expect(customOpen.libraryIdentity).not.toBe(defaultEpoch.libraryIdentity);
    expect(customOpen.libraryGeneration).toBe(1);

    await bindingStore.removeBinding(GHOST_ID);
    await slot.disposeGhost(GHOST_ID);
    const defaultAgain = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!defaultAgain.ok || defaultAgain.op !== 'open') throw new Error(JSON.stringify(defaultAgain));
    expect(defaultAgain.libraryIdentity).toBe(defaultEpoch.libraryIdentity);
    expect(defaultAgain.libraryGeneration).toBe(0);
    expect(JSON.stringify({ first, customOpen, defaultAgain })).not.toContain('local:owner');
    expect(JSON.stringify({ first, customOpen, defaultAgain })).not.toContain(defaultRootBase);
    expect(JSON.stringify({ first, customOpen, defaultAgain })).not.toContain(candidate);
  });

  it('owner X→Y→X 回到同一默认 binding:X 两端身份相同,Y 介入后旧 X 回执不再是当前激活', async () => {
    const writeX1 = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'write', path: 'assets/aa/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/blob.png', content: 'x1',
    });
    if (!writeX1.ok || writeX1.op !== 'write') throw new Error(JSON.stringify(writeX1));
    const xEpoch = writeX1.libraryIdentity;
    const xRoot = path.join(tmp, 'owners', 'a', 'libraries', GHOST_ID);

    scopeKey = 'local:owner-b:1';
    defaultRootBase = path.join(tmp, 'owners', 'b', 'libraries');
    const writeY = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'write', path: 'assets/bb/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/blob.png', content: 'y',
    });
    if (!writeY.ok || writeY.op !== 'write') throw new Error(JSON.stringify(writeY));
    expect(writeY.libraryIdentity).not.toBe(xEpoch);

    scopeKey = 'local:owner-a:1';
    defaultRootBase = path.join(tmp, 'owners', 'a', 'libraries');
    const openX2 = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!openX2.ok || openX2.op !== 'open') throw new Error(JSON.stringify(openX2));
    expect(openX2.libraryIdentity).toBe(xEpoch);
    expect(openX2.libraryIdentity).toBe(mintLibraryEpochIdentity({
      ghostId: GHOST_ID,
      ownerScopeKey: 'local:owner-a:1',
      generation: 0,
      rootDir: xRoot,
      grantedAt: 0,
    }));
    expect(JSON.stringify({ writeX1, writeY, openX2 })).not.toContain('local:owner');
  });

  it('opaque identity 区分 owner / 迁根 / A→B→A,不暴露 owner 原值', () => {
    const rootA = '/tmp/lib-a/mivo-canvas';
    const rootB = '/tmp/lib-b/mivo-canvas';
    const ownerA = mintLibraryEpochIdentity({
      ghostId: GHOST_ID, ownerScopeKey: 'local:owner-a:1', generation: 0, rootDir: rootA, grantedAt: 0,
    });
    const ownerB = mintLibraryEpochIdentity({
      ghostId: GHOST_ID, ownerScopeKey: 'local:owner-b:1', generation: 0, rootDir: rootA, grantedAt: 0,
    });
    const moved = mintLibraryEpochIdentity({
      ghostId: GHOST_ID, ownerScopeKey: 'local:owner-a:1', generation: 1, rootDir: rootB, grantedAt: 11,
    });
    const aba = mintLibraryEpochIdentity({
      ghostId: GHOST_ID, ownerScopeKey: 'local:owner-a:1', generation: 3, rootDir: rootA, grantedAt: 33,
    });
    expect(new Set([ownerA, ownerB, moved, aba]).size).toBe(4);
    for (const id of [ownerA, ownerB, moved, aba]) {
      expect(id).toMatch(/^[0-9a-f]{64}$/);
      expect(id).not.toContain('local:owner');
      expect(id).not.toContain(rootA);
      expect(id).not.toContain(rootB);
    }
  });

  it('host-owned 相对键解析用最新根,拒绝 sidecar / cindy-media / 绝对路径', () => {
    const hash = 'd'.repeat(64);
    const rel = `assets/${hash.slice(0, 2)}/${hash}/blob.png`;
    const ref = `library:${rel}`;
    const rootA = path.join(tmp, 'root-a');
    const rootB = path.join(tmp, 'root-b');
    expect(parseLibraryAssetRef(ref)).toBe(rel);
    expect(resolveLibraryAssetPath(rootA, ref)).toBe(path.join(rootA, ...rel.split('/')));
    expect(resolveLibraryAssetPath(rootB, ref)).toBe(path.join(rootB, ...rel.split('/')));
    expect(resolveLibraryAssetPath(rootA, `library:assets/${hash.slice(0, 2)}/${hash}/preview.webp`)).toBeNull();
    expect(resolveLibraryAssetPath(rootA, `cindy-media://blobs/${hash}.png`)).toBeNull();
    expect(resolveLibraryAssetPath(rootA, path.join(rootA, rel))).toBeNull();
    expect(resolveLibraryAssetPath('relative-root', ref)).toBeNull();
  });

  it('staging 在 Library 根不可用时仍可 commit;release 只认当前 Library ACK', async () => {
    const body = 'pixel-bytes';
    const sha = createHash('sha256').update(body).digest('hex');
    const rel = `assets/${sha.slice(0, 2)}/${sha}/blob.png`;
    const recovery = { sceneId: 's1', nodeId: 'n1' };
    const begin = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'staging.begin',
      taskId: 'task-1',
      sourceRevision: 'rev-1',
      totalBytes: Buffer.byteLength(body),
      sha256: sha,
      mime: 'image/png',
      recovery,
    });
    if (!begin.ok || begin.op !== 'staging.begin') throw new Error(JSON.stringify(begin));
    expect(resolveLibraryRoot).not.toHaveBeenCalled();
    const chunk = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'staging.chunk', stagingId: begin.stagingId, seq: 1, content: Buffer.from(body).toString('base64'), encoding: 'base64',
    });
    expect(chunk).toMatchObject({ ok: true, op: 'staging.chunk', accepted: Buffer.byteLength(body) });
    const commit = await slot.handleLibraryRequest(GHOST_ID, { op: 'staging.commit', stagingId: begin.stagingId });
    expect(commit).toMatchObject({
      ok: true, op: 'staging.commit', stagingId: begin.stagingId, taskId: 'task-1',
      sourceRevision: 'rev-1', sha256: sha, bytes: Buffer.byteLength(body), mime: 'image/png', durable: true,
    });
    const listed = await slot.handleLibraryRequest(GHOST_ID, { op: 'staging.list' });
    if (!listed.ok || listed.op !== 'staging.list') throw new Error(JSON.stringify(listed));
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]?.recovery).toEqual(recovery);

    const bound = await bindingStore.setBinding(GHOST_ID, candidate);
    expect(bound.ok).toBe(true);
    await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    await fs.promises.rename(candidate, `${candidate}.parked`);
    const missingRelease = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'staging.release',
      stagingId: begin.stagingId,
      path: rel,
      sha256: sha,
      bytes: Buffer.byteLength(body),
      libraryIdentity: '0'.repeat(64),
      libraryGeneration: 1,
    });
    expect(missingRelease).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
    await fs.promises.rename(`${candidate}.parked`, candidate);

    const archived = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'write', path: rel, content: Buffer.from(body).toString('base64'), encoding: 'base64',
    });
    if (!archived.ok || archived.op !== 'write') throw new Error(JSON.stringify(archived));
    const released = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'staging.release',
      stagingId: begin.stagingId,
      path: rel,
      sha256: sha,
      bytes: Buffer.byteLength(body),
      libraryIdentity: archived.libraryIdentity,
      libraryGeneration: archived.libraryGeneration,
    });
    expect(released).toEqual({ ok: true, op: 'staging.release', stagingId: begin.stagingId, released: true });
    const listedAfter = await slot.handleLibraryRequest(GHOST_ID, { op: 'staging.list' });
    if (!listedAfter.ok || listedAfter.op !== 'staging.list') throw new Error(JSON.stringify(listedAfter));
    expect(listedAfter.items).toEqual([]);
    expect(fs.existsSync(path.join(tmp, 'library-staging', GHOST_ID, 'tasks', begin.stagingId, 'blob.bin'))).toBe(false);
  });

  it('staging.release 在 hash 期间 relocate/dispose 后不得删原件', async () => {
    const body = 'pixel-bytes';
    const sha = createHash('sha256').update(body).digest('hex');
    const rel = `assets/${sha.slice(0, 2)}/${sha}/blob.png`;
    const begin = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'staging.begin', taskId: 'task-relocate', sourceRevision: 'rev-1',
      totalBytes: Buffer.byteLength(body), sha256: sha, mime: 'image/png', recovery: { n: 1 },
    });
    if (!begin.ok || begin.op !== 'staging.begin') throw new Error(JSON.stringify(begin));
    await slot.handleLibraryRequest(GHOST_ID, {
      op: 'staging.chunk', stagingId: begin.stagingId, seq: 1,
      content: Buffer.from(body).toString('base64'), encoding: 'base64',
    });
    await slot.handleLibraryRequest(GHOST_ID, { op: 'staging.commit', stagingId: begin.stagingId });
    const archived = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'write', path: rel, content: Buffer.from(body).toString('base64'), encoding: 'base64',
    });
    if (!archived.ok || archived.op !== 'write') throw new Error(JSON.stringify(archived));
    const orig = LibraryVault.prototype.hashFile;
    const spy = vi.spyOn(LibraryVault.prototype, 'hashFile').mockImplementation(async function (this: LibraryVault, relPath: string) {
      slot.setRelocating(GHOST_ID, true);
      return orig.call(this, relPath);
    });
    try {
      const released = await slot.handleLibraryRequest(GHOST_ID, {
        op: 'staging.release',
        stagingId: begin.stagingId,
        path: rel,
        sha256: sha,
        bytes: Buffer.byteLength(body),
        libraryIdentity: archived.libraryIdentity,
        libraryGeneration: archived.libraryGeneration,
      });
      expect(released).toMatchObject({ ok: false, errorCode: 'ACK_MISMATCH' });
    } finally {
      spy.mockRestore();
      slot.setRelocating(GHOST_ID, false);
    }
    const still = await slot.handleLibraryRequest(GHOST_ID, { op: 'staging.list' });
    if (!still.ok || still.op !== 'staging.list') throw new Error(JSON.stringify(still));
    expect(still.items.map((item) => item.stagingId)).toContain(begin.stagingId);
  });

  it('staging.release 路径形状对但 hash 前缀不符则 ACK_MISMATCH', async () => {
    const body = 'pixel-bytes';
    const sha = createHash('sha256').update(body).digest('hex');
    const wrong = `assets/aa/${'a'.repeat(64)}/blob.png`;
    const begin = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'staging.begin', taskId: 'task-path', sourceRevision: 'rev-1',
      totalBytes: Buffer.byteLength(body), sha256: sha, mime: 'image/png', recovery: { n: 1 },
    });
    if (!begin.ok || begin.op !== 'staging.begin') throw new Error(JSON.stringify(begin));
    await slot.handleLibraryRequest(GHOST_ID, {
      op: 'staging.chunk', stagingId: begin.stagingId, seq: 1,
      content: Buffer.from(body).toString('base64'), encoding: 'base64',
    });
    await slot.handleLibraryRequest(GHOST_ID, { op: 'staging.commit', stagingId: begin.stagingId });
    await slot.handleLibraryRequest(GHOST_ID, {
      op: 'write', path: wrong, content: Buffer.from(body).toString('base64'), encoding: 'base64',
    });
    const open = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
    if (!open.ok || open.op !== 'open') throw new Error(JSON.stringify(open));
    const released = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'staging.release',
      stagingId: begin.stagingId,
      path: wrong,
      sha256: sha,
      bytes: Buffer.byteLength(body),
      libraryIdentity: (open as { libraryIdentity?: string }).libraryIdentity,
      libraryGeneration: (open as { libraryGeneration?: number }).libraryGeneration,
    });
    expect(released).toMatchObject({ ok: false, errorCode: 'ACK_MISMATCH' });
  });

  async function commitAndArchive(taskId: string, payload = 'pixel-bytes') {
    const sha = createHash('sha256').update(payload).digest('hex');
    const rel = `assets/${sha.slice(0, 2)}/${sha}/blob.png`;
    const begin = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'staging.begin', taskId, sourceRevision: 'rev-1',
      totalBytes: Buffer.byteLength(payload), sha256: sha, mime: 'image/png', recovery: { n: 1 },
    });
    if (!begin.ok || begin.op !== 'staging.begin') throw new Error(JSON.stringify(begin));
    await slot.handleLibraryRequest(GHOST_ID, {
      op: 'staging.chunk', stagingId: begin.stagingId, seq: 1,
      content: Buffer.from(payload).toString('base64'), encoding: 'base64',
    });
    await slot.handleLibraryRequest(GHOST_ID, { op: 'staging.commit', stagingId: begin.stagingId });
    const archived = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'write', path: rel, content: Buffer.from(payload).toString('base64'), encoding: 'base64',
    });
    if (!archived.ok || archived.op !== 'write') throw new Error(JSON.stringify(archived));
    return { stagingId: begin.stagingId, sha, rel, archived, payload };
  }

  it('staging.release ACK 后 tombstone 写入前切根则保留原件', async () => {
    const { stagingId, sha, rel, archived } = await commitAndArchive('task-ack-then-root');
    const origWrite = LibraryVault.prototype.write;
    const spy = vi.spyOn(LibraryVault.prototype, 'write').mockImplementation(async function (this: LibraryVault, req) {
      if (typeof req.path === 'string' && req.path.endsWith('tombstone.json')) {
        const sessions = (slot as unknown as { sessions: Map<string, { identity: string; generation: number }> }).sessions;
        const live = sessions.get(GHOST_ID);
        if (live) {
          live.identity = 'f'.repeat(64);
          live.generation = live.generation + 1;
        }
      }
      return origWrite.call(this, req);
    });
    try {
      const released = await slot.handleLibraryRequest(GHOST_ID, {
        op: 'staging.release',
        stagingId,
        path: rel,
        sha256: sha,
        bytes: Buffer.byteLength('pixel-bytes'),
        libraryIdentity: archived.libraryIdentity,
        libraryGeneration: archived.libraryGeneration,
      });
      expect(released).toMatchObject({ ok: false, errorCode: 'ACK_MISMATCH' });
    } finally {
      spy.mockRestore();
    }
    const still = await slot.handleLibraryRequest(GHOST_ID, { op: 'staging.list' });
    if (!still.ok || still.op !== 'staging.list') throw new Error(JSON.stringify(still));
    expect(still.items.map((item) => item.stagingId)).toContain(stagingId);
    expect(fs.existsSync(path.join(tmp, 'library-staging', GHOST_ID, 'tasks', stagingId, 'blob.bin'))).toBe(true);
  });

  it('owner lease 覆盖 ACK await,切账号后不得删原件', async () => {
    let leaseHeld = false;
    let leaseReleased = false;
    await slot.disposeAll();
    slot = new GhostLibrarySlot({
      getGhost: (id) => ghosts.get(id) ?? null,
      bindingStore,
      getDefaultRoot: (id) => path.join(defaultRootBase, id),
      captureOwnerScope: () => captureOwnerScope(),
      createVault: (d) => createVault(d),
      createSqlService: (d) => createSqlService(d),
      getDiskFreeBytes: async () => 1024 ** 4,
      workerScriptPath: () => path.join(tmp, 'unused-worker.js'),
      betterSqliteModulePath: () => 'better-sqlite3',
      showItemInFolder: (...args: unknown[]) => showItemInFolder(...args),
      showSaveDialog: (...args: unknown[]) => showSaveDialog(...args),
      writeClipboardPng: (...args: unknown[]) => writeClipboardPng(...args),
      syncAgentReadonlyExtraDir: (...args: unknown[]) => syncAgentReadonlyExtraDir(...args),
      getStagingRoot: (id) => path.join(tmp, 'library-staging', id),
      now: () => clock,
      captureMutationOwner: () => ({ mode: 'local', dataOwnerId: 'a', generation: 1 }),
      beginMutation: () => {
        leaseHeld = true;
        return () => { leaseReleased = true; leaseHeld = false; };
      },
    });
    const { stagingId, sha, rel, archived } = await commitAndArchive('task-lease-switch');
    expect(leaseHeld).toBe(false);
    const orig = LibraryVault.prototype.hashFile;
    const spy = vi.spyOn(LibraryVault.prototype, 'hashFile').mockImplementation(async function (this: LibraryVault, relPath: string) {
      expect(leaseHeld).toBe(true);
      if (relPath.startsWith('assets/')) scopeKey = 'local:owner-b:1';
      return orig.call(this, relPath);
    });
    try {
      const released = await slot.handleLibraryRequest(GHOST_ID, {
        op: 'staging.release',
        stagingId,
        path: rel,
        sha256: sha,
        bytes: Buffer.byteLength('pixel-bytes'),
        libraryIdentity: archived.libraryIdentity,
        libraryGeneration: archived.libraryGeneration,
      });
      expect(released).toMatchObject({ ok: false, errorCode: 'OWNER_CHANGED' });
      expect(leaseReleased).toBe(true);
    } finally {
      spy.mockRestore();
      scopeKey = 'local:owner-a:1';
    }
    const still = await slot.handleLibraryRequest(GHOST_ID, { op: 'staging.list' });
    if (!still.ok || still.op !== 'staging.list') throw new Error(JSON.stringify(still));
    expect(still.items.map((item) => item.stagingId)).toContain(stagingId);
  });

  it('disposeGhost 等待在途 release 完成后再切会话', async () => {
    const { stagingId, sha, rel, archived } = await commitAndArchive('task-drain');
    let disposeDone = false;
    let disposeDuringWrite = false;
    let pendingDispose: Promise<void> | undefined;
    const origWrite = LibraryVault.prototype.write;
    const spy = vi.spyOn(LibraryVault.prototype, 'write').mockImplementation(async function (this: LibraryVault, req) {
      if (typeof req.path === 'string' && req.path.endsWith('tombstone.json')) {
        pendingDispose = slot.disposeGhost(GHOST_ID).then(() => { disposeDone = true; });
        await new Promise((resolve) => setTimeout(resolve, 20));
        disposeDuringWrite = disposeDone;
      }
      return origWrite.call(this, req);
    });
    try {
      const released = await slot.handleLibraryRequest(GHOST_ID, {
        op: 'staging.release',
        stagingId,
        path: rel,
        sha256: sha,
        bytes: Buffer.byteLength('pixel-bytes'),
        libraryIdentity: archived.libraryIdentity,
        libraryGeneration: archived.libraryGeneration,
      });
      expect(released).toEqual({ ok: true, op: 'staging.release', stagingId, released: true });
      expect(disposeDuringWrite).toBe(false);
      await pendingDispose;
      expect(disposeDone).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('disposeAll 在 tombstone 窗口先置 relocating 并排空,新 release 不得进入', async () => {
    const { stagingId, sha, rel, archived } = await commitAndArchive('task-dispose-all');
    let disposeAllDuringWrite = false;
    let pendingDispose: Promise<void> | undefined;
    const origWrite = LibraryVault.prototype.write;
    const spy = vi.spyOn(LibraryVault.prototype, 'write').mockImplementation(async function (this: LibraryVault, req) {
      if (typeof req.path === 'string' && req.path.endsWith('tombstone.json')) {
        pendingDispose = slot.disposeAll();
        await new Promise((resolve) => setTimeout(resolve, 20));
        const racing = await slot.handleLibraryRequest(GHOST_ID, {
          op: 'staging.release',
          stagingId,
          path: rel,
          sha256: sha,
          bytes: Buffer.byteLength('pixel-bytes'),
          libraryIdentity: archived.libraryIdentity,
          libraryGeneration: archived.libraryGeneration,
        });
        disposeAllDuringWrite = racing.ok === false && (racing as { errorCode?: string }).errorCode === 'ACK_MISMATCH';
      }
      return origWrite.call(this, req);
    });
    try {
      const released = await slot.handleLibraryRequest(GHOST_ID, {
        op: 'staging.release',
        stagingId,
        path: rel,
        sha256: sha,
        bytes: Buffer.byteLength('pixel-bytes'),
        libraryIdentity: archived.libraryIdentity,
        libraryGeneration: archived.libraryGeneration,
      });
      expect(released).toEqual({ ok: true, op: 'staging.release', stagingId, released: true });
      expect(disposeAllDuringWrite).toBe(true);
      await pendingDispose;
    } finally {
      spy.mockRestore();
    }
  });

  it('staging.release 首次 hash 后正本被删: ACK_MISMATCH 且保留 staging 原件', async () => {
    const body = 'pixel-bytes';
    const sha = createHash('sha256').update(body).digest('hex');
    const rel = `assets/${sha.slice(0, 2)}/${sha}/blob.png`;
    const begin = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'staging.begin', taskId: 'task-hash-delete', sourceRevision: 'rev-1',
      totalBytes: Buffer.byteLength(body), sha256: sha, mime: 'image/png', recovery: { n: 1 },
    });
    if (!begin.ok || begin.op !== 'staging.begin') throw new Error(JSON.stringify(begin));
    await slot.handleLibraryRequest(GHOST_ID, {
      op: 'staging.chunk', stagingId: begin.stagingId, seq: 1,
      content: Buffer.from(body).toString('base64'), encoding: 'base64',
    });
    await slot.handleLibraryRequest(GHOST_ID, { op: 'staging.commit', stagingId: begin.stagingId });
    const archived = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'write', path: rel, content: Buffer.from(body).toString('base64'), encoding: 'base64',
    });
    if (!archived.ok || archived.op !== 'write') throw new Error(JSON.stringify(archived));
    const orig = LibraryVault.prototype.hashFile;
    let seen = 0;
    const spy = vi.spyOn(LibraryVault.prototype, 'hashFile').mockImplementation(async function (this: LibraryVault, relPath: string) {
      const hashed = await orig.call(this, relPath);
      seen += 1;
      if (seen === 1 && relPath === rel) {
        await fs.promises.rm(path.join(defaultRootBase, GHOST_ID, rel), { force: true });
      }
      return hashed;
    });
    try {
      const released = await slot.handleLibraryRequest(GHOST_ID, {
        op: 'staging.release',
        stagingId: begin.stagingId,
        path: rel,
        sha256: sha,
        bytes: Buffer.byteLength(body),
        libraryIdentity: archived.libraryIdentity,
        libraryGeneration: archived.libraryGeneration,
      });
      expect(released).toMatchObject({ ok: false, errorCode: 'ACK_MISMATCH' });
    } finally {
      spy.mockRestore();
    }
    const still = await slot.handleLibraryRequest(GHOST_ID, { op: 'staging.list' });
    if (!still.ok || still.op !== 'staging.list') throw new Error(JSON.stringify(still));
    expect(still.items.map((item) => item.stagingId)).toContain(begin.stagingId);
    expect(fs.existsSync(path.join(tmp, 'library-staging', GHOST_ID, 'tasks', begin.stagingId, 'blob.bin'))).toBe(true);
  });

  it.each(['delete', 'import'] as const)('staging.release 与并发 %s 互斥', async (operation) => {
    const body = 'pixel-bytes';
    const sha = createHash('sha256').update(body).digest('hex');
    const rel = `assets/${sha.slice(0, 2)}/${sha}/blob.png`;
    const begin = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'staging.begin', taskId: 'task-release-mutex', sourceRevision: 'rev-1',
      totalBytes: Buffer.byteLength(body), sha256: sha, mime: 'image/png', recovery: { n: 1 },
    });
    if (!begin.ok || begin.op !== 'staging.begin') throw new Error(JSON.stringify(begin));
    await slot.handleLibraryRequest(GHOST_ID, {
      op: 'staging.chunk', stagingId: begin.stagingId, seq: 1,
      content: Buffer.from(body).toString('base64'), encoding: 'base64',
    });
    await slot.handleLibraryRequest(GHOST_ID, { op: 'staging.commit', stagingId: begin.stagingId });
    const archived = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'write', path: rel, content: Buffer.from(body).toString('base64'), encoding: 'base64',
    });
    if (!archived.ok || archived.op !== 'write') throw new Error(JSON.stringify(archived));
    const canonical = path.join(defaultRootBase, GHOST_ID, rel);
    let resume!: () => void;
    const held = new Promise<void>((resolve) => { resume = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const orig = LibraryVault.prototype.hashFile;
    let heldOnce = false;
    const spy = vi.spyOn(LibraryVault.prototype, 'hashFile').mockImplementation(async function (this: LibraryVault, relPath: string) {
      if (relPath === rel && !heldOnce) {
        heldOnce = true;
        entered();
        await held;
      }
      return orig.call(this, relPath);
    });
    try {
      const releaseP = slot.handleLibraryRequest(GHOST_ID, {
        op: 'staging.release',
        stagingId: begin.stagingId,
        path: rel,
        sha256: sha,
        bytes: Buffer.byteLength(body),
        libraryIdentity: archived.libraryIdentity,
        libraryGeneration: archived.libraryGeneration,
      });
      await started;
      const mutation = operation === 'delete'
        ? slot.handleLibraryRequest(GHOST_ID, { op: 'delete', path: rel })
        : slot.importStream(GHOST_ID, { path: rel, totalBytes: 11, assertCurrent() {},
            source: (async function* () { yield Buffer.from('replacement'); })() });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(fs.existsSync(canonical)).toBe(true);
      resume();
      const released = await releaseP;
      expect(released).toEqual({
        ok: true, op: 'staging.release', stagingId: begin.stagingId, released: true,
      });
      expect(await mutation).toMatchObject({ ok: true });
      if (operation === 'delete') expect(fs.existsSync(canonical)).toBe(false);
      else expect(await fs.promises.readFile(canonical, 'utf8')).toBe('replacement');
      expect(fs.existsSync(path.join(tmp, 'library-staging', GHOST_ID, 'tasks', begin.stagingId, 'blob.bin'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('disposeAll 释放 stagingStores', async () => {
    const body = 'pixel-bytes';
    const sha = createHash('sha256').update(body).digest('hex');
    const begin = await slot.handleLibraryRequest(GHOST_ID, {
      op: 'staging.begin', taskId: 'task-dispose-stores', sourceRevision: 'rev-1',
      totalBytes: Buffer.byteLength(body), sha256: sha, mime: 'image/png', recovery: { n: 1 },
    });
    if (!begin.ok || begin.op !== 'staging.begin') throw new Error(JSON.stringify(begin));
    const stores = (slot as unknown as { stagingStores: Map<string, unknown> }).stagingStores;
    expect(stores.size).toBeGreaterThan(0);
    await slot.disposeAll();
    expect(stores.size).toBe(0);
  });

  it('LIBRARY_UNAVAILABLE 原样透传 retryable: true 与 reason: usage-checkpoint-io，且 writeCommit 可重试不丢 epoch', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const driveTimers = async <T>(start: () => Promise<T>): Promise<T> => {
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
          if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
          else {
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
    };
    try {
      expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'seed.txt', content: 'ok' }))
        .toMatchObject({ ok: true });
      await slot.disposeAll();
      expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'open' })).toMatchObject({ ok: true, state: 'ready' });

      const usageFile = path.join(defaultRootBase, GHOST_ID, '.cindy-library', 'usage.json');
      const blockedTarget = path.join(defaultRootBase, GHOST_ID, 'always-locked.txt');
      const streamPublishTarget = path.join(defaultRootBase, GHOST_ID, 'stream-publish-retry.txt');
      const realRename = fs.promises.rename.bind(fs.promises);
      let blockUsage = true;
      let blockStreamPublish = false;
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (blockUsage && String(dst) === usageFile) {
          throw Object.assign(new Error('usage locked'), { code: 'EPERM' });
        }
        if (String(dst) === blockedTarget) {
          throw Object.assign(new Error('target locked'), { code: 'EPERM' });
        }
        if (blockStreamPublish && String(src).endsWith('.stream') && String(dst).includes('.cindy-library-publish-')) {
          throw Object.assign(new Error('publish stage locked'), { code: 'EBUSY' });
        }
        await realRename(src, dst);
      });
      try {
        const res = await driveTimers(() =>
          slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'blocked.txt', content: 'x' }),
        );
        expect(res).toMatchObject({
          ok: false,
          errorCode: 'LIBRARY_UNAVAILABLE',
          retryable: true,
          reason: 'usage-checkpoint-io',
        });
        expect(fs.existsSync(path.join(defaultRootBase, GHOST_ID, 'blocked.txt'))).toBe(false);

        const began = await slot.handleLibraryRequest(GHOST_ID, {
          op: 'writeBegin', path: 'stream-retry.txt', totalBytes: 4,
        });
        if (!began.ok || began.op !== 'writeBegin') throw new Error(JSON.stringify(began));
        expect(await slot.handleLibraryRequest(GHOST_ID, {
          op: 'writeChunk', streamId: began.streamId, seq: 1, content: 'data',
        })).toMatchObject({ ok: true, accepted: 4 });
        const commitFail = await driveTimers(() =>
          slot.handleLibraryRequest(GHOST_ID, { op: 'writeCommit', streamId: began.streamId }),
        );
        expect(commitFail).toMatchObject({
          ok: false,
          errorCode: 'LIBRARY_UNAVAILABLE',
          retryable: true,
          reason: 'usage-checkpoint-io',
        });
        blockUsage = false;
        const commitRetry = await slot.handleLibraryRequest(GHOST_ID, {
          op: 'writeCommit', streamId: began.streamId,
        });
        expect(commitRetry).toMatchObject({ ok: true, op: 'writeCommit', path: 'stream-retry.txt', bytes: 4 });

        const writeExhausted = await driveTimers(() =>
          slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'always-locked.txt', content: 'x' }),
        );
        expect(writeExhausted).toMatchObject({
          ok: false,
          errorCode: 'INTERNAL',
          retryable: true,
        });

        blockStreamPublish = true;
        const beganPublish = await slot.handleLibraryRequest(GHOST_ID, {
          op: 'writeBegin', path: 'stream-publish-retry.txt', totalBytes: 5,
        });
        if (!beganPublish.ok || beganPublish.op !== 'writeBegin') throw new Error(JSON.stringify(beganPublish));
        expect(await slot.handleLibraryRequest(GHOST_ID, {
          op: 'writeChunk', streamId: beganPublish.streamId, seq: 1, content: 'hello',
        })).toMatchObject({ ok: true, accepted: 5 });
        const publishFail = await driveTimers(() =>
          slot.handleLibraryRequest(GHOST_ID, { op: 'writeCommit', streamId: beganPublish.streamId }),
        );
        expect(publishFail).toMatchObject({
          ok: false,
          errorCode: 'INTERNAL',
          retryable: true,
        });
        blockStreamPublish = false;
        const publishRetry = await slot.handleLibraryRequest(GHOST_ID, {
          op: 'writeCommit', streamId: beganPublish.streamId,
        });
        expect(publishRetry).toMatchObject({
          ok: true,
          op: 'writeCommit',
          path: 'stream-publish-retry.txt',
          bytes: 5,
        });
        expect(await fs.promises.readFile(streamPublishTarget, 'utf8')).toBe('hello');
      } finally {
        renameSpy.mockRestore();
      }
    } finally {
      platform.mockRestore();
      vi.useRealTimers();
    }
  });

  it('Win32 db.open 的用量脏标记落盘退避期间数据库父目录被换成库外链接时中止，不在库外建库', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const root = path.join(defaultRootBase, GHOST_ID);
    const outside = path.join(path.dirname(defaultRootBase), `outside-db-${GHOST_ID}`);
    try {
      expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'data/seed.txt', content: 'ok' }))
        .toMatchObject({ ok: true });
      await slot.disposeAll();
      expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'open' })).toMatchObject({ ok: true, state: 'ready' });
      await fs.promises.mkdir(outside, { recursive: true });

      const usageFile = path.join(root, '.cindy-library', 'usage.json');
      const data = path.join(root, 'data');
      const realRename = fs.promises.rename.bind(fs.promises);
      let usageAttempts = 0;
      let hit!: () => void;
      const hitPromise = new Promise<void>((resolve) => { hit = resolve; });
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === usageFile && usageAttempts === 0) {
          usageAttempts += 1;
          await realRename(data, path.join(root, 'data-old'));
          await fs.promises.symlink(outside, data, 'junction');
          hit();
          throw Object.assign(new Error('usage locked'), { code: 'EPERM' });
        }
        await realRename(src, dst);
      });
      let resolveTimer!: () => void;
      const timerScheduled = new Promise<void>((resolve) => { resolveTimer = resolve; });
      const fakeSetTimeout = globalThis.setTimeout;
      const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        cb: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        const handle = fakeSetTimeout(cb, ms, ...args);
        resolveTimer();
        return handle;
      }) as typeof globalThis.setTimeout);
      const pending = slot.handleLibraryRequest(GHOST_ID, { op: 'db.open', dbPath: 'data/escape.sqlite' });
      try {
        await hitPromise;
        await Promise.race([
          timerScheduled,
          pending.then(() => { throw new Error('db.open settled before scheduling retry timer'); }),
        ]);
        await vi.advanceTimersToNextTimerAsync();
        const res = await pending;
        expect(usageAttempts).toBe(1);
        expect(res).toMatchObject({ ok: false, errorCode: 'LIBRARY_UNAVAILABLE' });
        expect(fs.existsSync(path.join(outside, 'escape.sqlite'))).toBe(false);
      } finally {
        timeoutSpy.mockRestore();
        renameSpy.mockRestore();
        await pending.catch(() => {});
      }
    } finally {
      platform.mockRestore();
      vi.useRealTimers();
      await fs.promises.rm(outside, { recursive: true, force: true });
    }
  });

  it('Win32 重试等待期间触发迁库/作废即立即中止并回 CANCELLED，不执行后续写盘；活跃会话经 readOverviewSnapshot 读取', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    try {
      const root = path.join(defaultRootBase, GHOST_ID);
      expect(await slot.readOverviewSnapshot(GHOST_ID, root)).toBeNull();
      expect(await slot.handleLibraryRequest(GHOST_ID, { op: 'write', path: 'seed.txt', content: 'abc' }))
        .toMatchObject({ ok: true });

      const readFileSpy = vi.spyOn(fs.promises, 'readFile');
      const liveOverview = await slot.readOverviewSnapshot(GHOST_ID, root);
      expect(liveOverview).toMatchObject({
        state: 'ready',
        meta: { ghostId: GHOST_ID },
        usage: { usedBytes: 3, fileCount: 1, dirty: false },
      });
      expect(readFileSpy.mock.calls.some(([p]) => String(p).endsWith('meta.json'))).toBe(false);
      readFileSpy.mockRestore();

      const target = path.join(root, 'stale-retry.txt');
      const realRename = fs.promises.rename.bind(fs.promises);
      let firstHit!: () => void;
      const hitPromise = new Promise<void>((resolve) => { firstHit = resolve; });
      let attempts = 0;
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === target) {
          attempts += 1;
          firstHit();
          throw Object.assign(new Error('locked'), { code: 'EPERM' });
        }
        await realRename(src, dst);
      });
      let resolveTimer!: () => void;
      const timerScheduled = new Promise<void>((resolve) => { resolveTimer = resolve; });
      const fakeSetTimeout = globalThis.setTimeout;
      const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        cb: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        const handle = fakeSetTimeout(cb, ms, ...args);
        resolveTimer();
        return handle;
      }) as typeof globalThis.setTimeout);
      const pending = slot.handleLibraryRequest(GHOST_ID, {
        op: 'write', path: 'stale-retry.txt', content: 'late',
      });
      try {
        await hitPromise;
        await Promise.race([
          timerScheduled,
          pending.then(() => { throw new Error('request settled before scheduling retry timer'); }),
        ]);
        slot.setRelocating(GHOST_ID, true);
        await vi.advanceTimersToNextTimerAsync();
        const res = await pending;
        expect(attempts).toBe(1);
        expect(res).toMatchObject({
          ok: false,
          errorCode: 'LIBRARY_UNAVAILABLE',
          reason: 'CANCELLED',
        });
        expect(res.ok === false && res.retryable).toBeUndefined();
        expect(fs.existsSync(target)).toBe(false);
      } finally {
        timeoutSpy.mockRestore();
        slot.setRelocating(GHOST_ID, false);
        renameSpy.mockRestore();
        await pending.catch(() => {});
      }
      await slot.disposeAll();
      expect(await slot.readOverviewSnapshot(GHOST_ID, root)).toBeNull();
    } finally {
      platform.mockRestore();
      vi.useRealTimers();
    }
  });

  it('tolerates reboot st_dev drift in confirmLiveCustomRoot while rejecting same-run drift on an active session', async () => {
    if (process.platform === 'win32') return;
    const bound = await bindingStore.setBinding(GHOST_ID, candidate);
    expect(bound.ok).toBe(true);
    if (!bound.ok) throw new Error('expected binding');
    const realCandidate = await fs.promises.realpath(candidate);
    const grandParent = path.dirname(realCandidate);
    const realLstat = fs.promises.lstat.bind(fs.promises);
    const realStat = fs.promises.stat.bind(fs.promises);
    const baseDev = (await realLstat(realCandidate, { bigint: true })).dev;
    let devShift = 0n;
    const rewriteStat = <T extends fs.Stats | fs.BigIntStats>(target: string, st: T): T => {
      const resolved = path.resolve(target);
      if (resolved !== realCandidate && resolved !== grandParent && !resolved.startsWith(realCandidate + path.sep)) {
        return st;
      }
      const curDev = typeof st.dev === 'bigint' ? st.dev : BigInt(st.dev);
      if (curDev !== baseDev) return st;
      const nextDev = baseDev + devShift;
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
        dev: typeof st.dev === 'bigint' ? nextDev : Number(nextDev),
      });
    };
    vi.spyOn(fs.promises, 'lstat').mockImplementation((async (target: fs.PathLike, options?: fs.StatOptions) => {
      const st = await realLstat(target, options as never);
      return typeof target === 'string' ? rewriteStat(target, st) : st;
    }) as typeof fs.promises.lstat);
    vi.spyOn(fs.promises, 'stat').mockImplementation((async (target: fs.PathLike, options?: fs.StatOptions) => {
      const st = await realStat(target, options as never);
      return typeof target === 'string' ? rewriteStat(target, st) : st;
    }) as typeof fs.promises.stat);
    const probeHandle = await fs.promises.open(realCandidate, 'r');
    const fileHandleProto = Object.getPrototypeOf(probeHandle) as { stat: (...args: unknown[]) => Promise<fs.Stats | fs.BigIntStats> };
    await probeHandle.close();
    const origHandleStat = fileHandleProto.stat;
    fileHandleProto.stat = async function (this: unknown, ...args: unknown[]) {
      const st = await Reflect.apply(origHandleStat, this, args) as fs.Stats | fs.BigIntStats;
      return rewriteStat(realCandidate, st);
    };
    try {
      devShift = 9n;
      const firstOpen = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
      expect(firstOpen).toMatchObject({ ok: true, state: 'ready', location: 'custom' });

      devShift = 18n;
      const secondOpen = await slot.handleLibraryRequest(GHOST_ID, { op: 'open' });
      expect(secondOpen).toMatchObject({ ok: true, state: 'unavailable', reason: 'binding-moved' });
      await slot.disposeAll();
    } finally {
      fileHandleProto.stat = origHandleStat;
    }
  });
});
