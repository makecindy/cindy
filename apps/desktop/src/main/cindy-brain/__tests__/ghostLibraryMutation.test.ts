import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';
import { GhostManager } from '../GhostManager.js';
import { GhostMutationCoordinator } from '../ghostMutationCoordinator.js';
import { LibraryBindingStore, assertLibraryMetaOwner } from '../libraryBinding.js';
import { initCustomLibraryTree, initializeMigratedLibraryLayout } from '../libraryDirFd.js';
import { migrateGhostLibrary } from '../libraryMigrate.js';
import { DEFAULT_LIBRARY_LIMITS, LibraryVault, readLibraryOverviewCold } from '../libraryVault.js';
import { requireCurrentPluginInteraction } from '../pluginInteractionCommandsCore.js';
import { captureLibraryRelocationReceipt, finishLibraryRelocation } from '../pluginLibraryCommandsCore.js';
import { ghostInstallApprovalToken, type GhostLibraryOverview, type InstalledGhost } from '../../../shared/ghost.js';
import { deliveryNamespaceFields, installedGhostMutationTargetToken, resolvePluginLibraryStorageKey } from '../../../shared/pluginIdentity.js';
import { PLUGIN_STORAGE_PART_RE } from '../../../shared/pluginStoragePartPattern.js';

const load = createGhostProductionCallbacks<{
  relocateGhostLibraryTo: (id: string, candidate: string) => Promise<{ ok: boolean; message?: string }>;
  relocate: (event: { sender: { isDestroyed(): boolean } }, id: string, candidate: string) => Promise<{ ok: boolean; message?: string }>;
  overview: (event: unknown, id: string) => Promise<GhostLibraryOverview>;
  bind: (event: unknown, id: string, candidate: string) => Promise<{ ok: boolean }>;
  unbind: (event: unknown, id: string) => Promise<{ ok: boolean }>;
  revert: (event: unknown, id: string) => Promise<{ ok: boolean; message?: string }>;
}>({ functions: ['beginGhostMutation', 'ghostInstallMutationTargetFor', 'ghostLibraryDeleteTargetFor',
  'libraryStorageKeyFor', 'withGhostLibraryMutation', 'relocateGhostLibraryToLocked', 'relocateGhostLibraryTo',
  'getGhostLibraryOverview'],
  callbacks: { relocate: ['ipcMain.handle', 'ghosts:library-relocate'],
    overview: ['ipcMain.handle', 'ghosts:library-overview'],
    bind: ['ipcMain.handle', 'ghosts:library-bind'], unbind: ['ipcMain.handle', 'ghosts:library-unbind'],
    revert: ['ipcMain.handle', 'ghosts:library-revert-default'] } });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => { resolve = finish; });
  return { promise, resolve };
}
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });

function harness(opts?: { storageKey?: string; namespace?: string; manifestId?: string }) {
  const storageKey = opts?.storageKey ?? 'helper';
  const manifestId = opts?.manifestId ?? 'helper';
  const namespace = opts?.namespace ?? 'acme';
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-library-mutation-'));
  directories.push(directory);
  const userPath = (...parts: string[]) => path.join(directory, ...parts);
  const authority = { hold: false, lifetime: 1 };
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const manager = new GhostManager({ getRootDir: () => userPath('ghosts'), getOwnerContextKey: () => 'owner' });
  const binding = new LibraryBindingStore({ getFile: () => userPath('libraries-binding.json'),
    assertCurrent: requireCurrentPluginInteraction, getManagedRoots: () => [], getDefaultRoot: (id) => userPath('libraries', id) });
  const ghost: InstalledGhost = { manifest: { schemaVersion: 3, id: manifestId, name: 'Helper', version: '1', kind: 'chip',
    entry: 'main.js', library: true }, namespace, dir: userPath('ghosts', manifestId),
    ...(opts?.storageKey ? { instanceKey: storageKey } : {}),
    enabled: true, approval: { state: 'approved', revision: 'original' } };
  vi.spyOn(manager, 'readInstalledInstanceTarget').mockImplementation(() => {
    const approval = ghost.approval;
    return approval.state === 'approved' ? { ...ghost, approval, instanceKey: storageKey, namespaceState: 'confirmed' } : null;
  });
  const root = userPath('libraries', storageKey);
  fs.mkdirSync(path.join(root, '.cindy-library'), { recursive: true });
  fs.writeFileSync(path.join(root, '.cindy-library', 'meta.json'), JSON.stringify({ version: 1, ghostId: storageKey, createdAt: 1 }));
  fs.writeFileSync(path.join(root, 'data.sqlite'), 'original data');
  const candidate = userPath('chosen');
  fs.mkdirSync(candidate);
  const copied = deferred(), resume = deferred();
  const slot = { setRelocating: vi.fn(), disposeGhost: vi.fn(async () => {}) };
  const refreshGrant = vi.fn(async () => requireCurrentPluginInteraction());
  const api = load({ fs, path, getGhostManager: () => manager, findGhostForInstanceId: () => ghost,
    ghostInstallApprovalToken, deliveryNamespaceFields, installedGhostMutationTargetToken, resolvePluginLibraryStorageKey,
    getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: 'owner', generation: 1 }),
    activeOwnerScopeKey: () => 'owner', isAppSessionBoundaryPending: () => authority.hold,
    captureGhostMutationOwner: () => { if (authority.hold) throw new Error('PRECONDITION_FAILED'); },
    getDataOwnerLifetime: () => authority.lifetime, isGhostAvailableForActiveSession: () => true,
    ghostMutationCoordinator: new GhostMutationCoordinator(),
    getGhostLibrarySlot: () => slot, assertTrustedAppRendererEvent: () => {}, isGhostInstanceId: () => true,
    getGhostLibraryBindingStore: () => binding, ownerScopedUserDataPath: userPath,
    assertLibraryMetaOwner, initializeMigratedLibraryLayout, migrateGhostLibrary, captureLibraryRelocationReceipt, finishLibraryRelocation,
    DEFAULT_LIBRARY_LIMITS, readLibraryOverviewCold, librarySlotSingleton: null,
    finishPendingLegacyLibraryReattach: () => undefined,
    findLegacyLibraryUsage: async () => ({ legacyLibrary: null, legacyLibraryInUse: false }),
    app: { getPath: () => userPath('managed') },
    statfsFreeBytes: async () => 1e12, refreshMivoLibraryExtraDirGrant: refreshGrant,
    createBetterSqliteDatabase: (file: string) => ({ backup: async (to: string) => {
      await fs.promises.copyFile(file, to); copied.resolve(); await resume.promise;
    }, prepare: () => ({ get: () => ({ quick_check: 'ok' }) }), close: () => {} }),
    throwIpcError: (code: string) => { throw new Error(code); }, log: { warn: vi.fn(), info: vi.fn() },
  });
  return { ...api, ghost, manager, binding, candidate, userPath, copied, resume, slot, authority, refreshGrant, sender };
}

describe('Host Library mutation isolation', () => {
  it('holds the existing mutation lane until copying and binding commit finish', async () => {
    const fixture = harness();
    const relocating = fixture.relocateGhostLibraryTo('helper', fixture.candidate);
    await fixture.copied.promise;
    let archived = false;
    const archive = fixture.manager.runExclusiveMutation(async () => {
      archived = true;
      await fixture.binding.relocateBinding('helper', '_ns__archive__helper');
      fixture.ghost.approval = { state: 'approved', revision: 'replacement' };
    });
    await Promise.resolve();
    const archiveWaited = !archived;
    fixture.resume.resolve();
    await expect(relocating).resolves.toMatchObject({ ok: true });
    await archive;
    expect(archiveWaited).toBe(true);
    expect(await fixture.binding.getBinding('helper')).toBeNull();
    const retained = await fixture.binding.getBinding('_ns__archive__helper');
    expect(retained).not.toBeNull();
    expect(fs.readFileSync(path.join(retained!.root, '_ns__archive__helper', 'data.sqlite'), 'utf8')).toBe('original data');
  });

  it('rejects a settings operation queued for an installation that was replaced', async () => {
    const fixture = harness(), entered = deferred(), release = deferred();
    const replacement = fixture.manager.runExclusiveMutation(async () => {
      entered.resolve(); await release.promise;
      fixture.ghost.approval = { state: 'approved', revision: 'replacement' };
    });
    await entered.promise;
    const relocating = fixture.relocateGhostLibraryTo('helper', fixture.candidate);
    const rejected = expect(relocating).rejects.toThrow('PRECONDITION_FAILED');
    fixture.resume.resolve();
    release.resolve();
    await replacement;
    await rejected;
    expect(await fixture.binding.getBinding('helper')).toBeNull();
    expect(fs.existsSync(path.join(fixture.candidate, 'helper'))).toBe(false);
  });

  it.each(['copy', 'binding-only'] as const)('acknowledges a committed %s relocation across a hold without granting new access', async (kind) => {
    const fixture = harness();
    const root = fixture.userPath('libraries', 'helper');
    if (kind === 'binding-only') fs.renameSync(root, fixture.userPath('saved-source'));
    const set = fixture.binding.setBinding.bind(fixture.binding);
    vi.spyOn(fixture.binding, 'setBinding').mockImplementation(async (...args) => {
      const result = await set(...args);
      expect(result.ok).toBe(true);
      fixture.authority.hold = true;
      return result;
    });
    fixture.resume.resolve();
    await expect(fixture.relocate({ sender: fixture.sender }, 'helper', fixture.candidate)).resolves.toEqual({ ok: true });
    expect(await fixture.binding.getBinding('helper')).toMatchObject({ root: fixture.candidate });
    expect(fixture.slot.disposeGhost).toHaveBeenCalledTimes(2);
    expect(fixture.slot.setRelocating).toHaveBeenLastCalledWith('helper', false);
    expect(fixture.refreshGrant).not.toHaveBeenCalled();
    if (kind === 'copy') {
      expect(fs.readFileSync(path.join(root, 'data.sqlite'), 'utf8')).toBe('original data');
      expect(fs.readFileSync(path.join(fixture.candidate, 'helper', 'data.sqlite'), 'utf8')).toBe('original data');
    }
  });

  it('does not switch bindings when a hold starts before the commit', async () => {
    const fixture = harness();
    const relocation = fixture.relocate({ sender: fixture.sender }, 'helper', fixture.candidate);
    const rejected = expect(relocation).rejects.toThrow('PRECONDITION_FAILED');
    await fixture.copied.promise;
    fixture.authority.hold = true;
    fixture.resume.resolve();
    await rejected;
    expect(await fixture.binding.getBinding('helper')).toBeNull();
    expect(fs.readFileSync(fixture.userPath('libraries', 'helper', 'data.sqlite'), 'utf8')).toBe('original data');
    expect(fixture.refreshGrant).not.toHaveBeenCalled();
  });

  it('refreshes grants after a relocation that remains current', async () => {
    const fixture = harness();
    fixture.resume.resolve();
    await expect(fixture.relocate({ sender: fixture.sender }, 'helper', fixture.candidate)).resolves.toEqual({ ok: true });
    expect(fixture.refreshGrant).toHaveBeenCalledTimes(1);
  });

  it.each(['lifetime', 'document', 'approval'] as const)('rejects delivery of a committed relocation after %s changes', async (boundary) => {
    const fixture = harness();
    const set = fixture.binding.setBinding.bind(fixture.binding);
    vi.spyOn(fixture.binding, 'setBinding').mockImplementation(async (...args) => {
      const result = await set(...args);
      expect(result.ok).toBe(true);
      fixture.authority.hold = true;
      if (boundary === 'approval') fixture.ghost.approval = { state: 'approved', revision: 'replacement' };
      else if (boundary === 'document') fixture.sender.emit('render-process-gone');
      else fixture.authority.lifetime++;
      return result;
    });
    fixture.resume.resolve();
    await expect(fixture.relocate({ sender: fixture.sender }, 'helper', fixture.candidate)).rejects.toThrow('PERMISSION_DENIED');
    expect(await fixture.binding.getBinding('helper')).toMatchObject({ root: fixture.candidate });
    expect(fixture.slot.disposeGhost).toHaveBeenCalledTimes(2);
    expect(fixture.refreshGrant).not.toHaveBeenCalled();
  });

  it.each(['bind', 'unbind', 'revert'] as const)('rejects stale queued %s before touching the Library', async (operation) => {
    const fixture = harness(), entered = deferred(), release = deferred();
    const replacement = fixture.manager.runExclusiveMutation(async () => {
      entered.resolve(); await release.promise;
      fixture.ghost.approval = { state: 'approved', revision: 'replacement' };
    });
    await entered.promise;
    const updating = fixture[operation](undefined, 'helper', fixture.candidate);
    const rejected = expect(updating).rejects.toThrow('PRECONDITION_FAILED');
    release.resolve();
    await replacement;
    await rejected;
    expect(fixture.slot.disposeGhost).not.toHaveBeenCalled();
    expect(await fixture.binding.getBinding('helper')).toBeNull();
  });

  it('writes ownership metadata before switching so overview is immediately ready and revert succeeds without reopening', async () => {
    const fixture = harness();
    fixture.resume.resolve();
    await expect(fixture.relocate({ sender: fixture.sender }, 'helper', fixture.candidate)).resolves.toEqual({ ok: true });
    const customRoot = path.join(fixture.candidate, 'helper');
    await expect(fixture.overview(undefined, 'helper')).resolves.toMatchObject({
      state: 'ready',
      reason: null,
      location: 'custom',
      customCandidate: fixture.candidate,
      orphaned: false,
    });
    await expect(assertLibraryMetaOwner(customRoot, 'helper')).resolves.toBeUndefined();
    expect(fs.statSync(path.join(customRoot, '.cindy-library', 'tmp')).isDirectory()).toBe(true);
    expect(fs.statSync(path.join(customRoot, '.cindy-library', 'backups')).isDirectory()).toBe(true);
    const resolution = await fixture.binding.resolveLibraryRoot('helper');
    expect(resolution).toMatchObject({ kind: 'custom', record: { root: fixture.candidate, libraryReady: true } });
    if (resolution.kind !== 'custom' || resolution.root === null) throw new Error('expected custom root');
    const customVault = new LibraryVault({
      rootDir: () => resolution.root,
      ghostId: 'helper',
      locationKind: resolution.kind,
      customParentGrant: {
        realPathAtGrant: resolution.record.realPathAtGrant,
        identity: resolution.record.identity,
      },
      allowCustomInit: resolution.record.libraryReady === false,
    });
    await expect(customVault.open()).resolves.toMatchObject({
      ok: true,
      state: 'ready',
      reason: null,
      fileCount: 1,
      usedBytes: Buffer.byteLength('original data'),
    });
    await expect(fixture.revert(undefined, 'helper')).resolves.toEqual({ ok: true });
    await expect(fixture.overview(undefined, 'helper')).resolves.toMatchObject({
      state: 'ready',
      reason: null,
      location: 'default',
      customCandidate: null,
      orphaned: false,
    });
    const defaultRoot = fixture.userPath('libraries', 'helper');
    await expect(assertLibraryMetaOwner(defaultRoot, 'helper')).resolves.toBeUndefined();
    expect(fs.readFileSync(path.join(defaultRoot, 'data.sqlite'), 'utf8')).toBe('original data');
    const defaultVault = new LibraryVault({
      rootDir: () => defaultRoot,
      ghostId: 'helper',
      locationKind: 'default',
    });
    await expect(defaultVault.open()).resolves.toMatchObject({
      ok: true,
      state: 'ready',
      reason: null,
      fileCount: 1,
      usedBytes: Buffer.byteLength('original data'),
    });
  });

  it('migrates, reopens, and reverts a namespaced library whose storage key exceeds 128 characters', async () => {
    const namespace = 'a'.repeat(128);
    const storageKey = `_ns__${namespace}__h`;
    expect(storageKey.length).toBeGreaterThan(128);
    expect(PLUGIN_STORAGE_PART_RE.test(storageKey)).toBe(true);
    const fixture = harness({ storageKey, namespace, manifestId: 'h' });
    fixture.resume.resolve();
    await expect(fixture.relocate({ sender: fixture.sender }, storageKey, fixture.candidate)).resolves.toEqual({ ok: true });
    await expect(fixture.overview(undefined, storageKey)).resolves.toMatchObject({
      state: 'ready',
      reason: null,
      location: 'custom',
      customCandidate: fixture.candidate,
      orphaned: false,
    });
    const resolution = await fixture.binding.resolveLibraryRoot(storageKey);
    expect(resolution).toMatchObject({ kind: 'custom', record: { root: fixture.candidate, libraryReady: true } });
    if (resolution.kind !== 'custom' || resolution.root === null) throw new Error('expected custom root');
    const customVault = new LibraryVault({
      rootDir: () => resolution.root,
      ghostId: storageKey,
      locationKind: resolution.kind,
      customParentGrant: {
        realPathAtGrant: resolution.record.realPathAtGrant,
        identity: resolution.record.identity,
      },
      allowCustomInit: resolution.record.libraryReady === false,
    });
    await expect(customVault.open()).resolves.toMatchObject({
      ok: true,
      state: 'ready',
      reason: null,
      fileCount: 1,
      usedBytes: Buffer.byteLength('original data'),
    });
    await expect(fixture.revert(undefined, storageKey)).resolves.toEqual({ ok: true });
    await expect(fixture.overview(undefined, storageKey)).resolves.toMatchObject({
      state: 'ready',
      reason: null,
      location: 'default',
      customCandidate: null,
      orphaned: false,
    });
    const defaultRoot = fixture.userPath('libraries', storageKey);
    await expect(assertLibraryMetaOwner(defaultRoot, storageKey)).resolves.toBeUndefined();
    expect(fs.readFileSync(path.join(defaultRoot, 'data.sqlite'), 'utf8')).toBe('original data');

    const maxOwner = `_ns__${'a'.repeat(128)}__${'p'.repeat(32)}`;
    expect(maxOwner.length).toBe(167);
    expect(PLUGIN_STORAGE_PART_RE.test(maxOwner)).toBe(true);
    const probeParent = fixture.userPath('probe-parent');
    fs.mkdirSync(probeParent);
    let openFlags = fs.constants.O_RDONLY;
    if (fs.constants.O_DIRECTORY) openFlags |= fs.constants.O_DIRECTORY;
    if (fs.constants.O_NOFOLLOW) openFlags |= fs.constants.O_NOFOLLOW;
    const handle = await fs.promises.open(await fs.promises.realpath(probeParent), openFlags);
    try {
      await expect(initCustomLibraryTree({
        parentFd: handle.fd,
        ghostId: 'max-owner',
        metaJson: JSON.stringify({ version: 1, ghostId: maxOwner, createdAt: 1 }),
      })).resolves.toEqual({ ok: true, createdMeta: true });
      await expect(initCustomLibraryTree({
        parentFd: handle.fd,
        ghostId: 'over-max',
        metaJson: JSON.stringify({ version: 1, ghostId: `${maxOwner}x`, createdAt: 1 }),
      })).resolves.toEqual({ ok: false, code: 'INVALID' });
    } finally {
      await handle.close();
    }
  });

  it('rejects relocating or reverting when library ownership metadata does not match', async () => {
    const first = harness();
    first.resume.resolve();
    fs.writeFileSync(
      first.userPath('libraries', 'helper', '.cindy-library', 'meta.json'),
      JSON.stringify({ version: 1, ghostId: 'other-plugin', createdAt: 1 }),
    );
    await expect(first.relocate({ sender: first.sender }, 'helper', first.candidate)).resolves.toEqual({
      ok: false,
      message: 'Library 归属无法确认，请先恢复原位置',
    });
    expect(await first.binding.getBinding('helper')).toBeNull();
    expect(fs.existsSync(path.join(first.candidate, 'helper'))).toBe(false);

    const second = harness();
    second.resume.resolve();
    await expect(second.relocate({ sender: second.sender }, 'helper', second.candidate)).resolves.toEqual({ ok: true });
    fs.writeFileSync(
      path.join(second.candidate, 'helper', '.cindy-library', 'meta.json'),
      JSON.stringify({ version: 1, ghostId: 'other-plugin', createdAt: 1 }),
    );
    await expect(second.overview(undefined, 'helper')).resolves.toMatchObject({
      state: 'unavailable',
      reason: 'corrupt',
    });
    await expect(second.revert(undefined, 'helper')).resolves.toEqual({
      ok: false,
      message: 'Library 归属无法确认，请先恢复原位置',
    });
    expect(await second.binding.getBinding('helper')).toMatchObject({ root: second.candidate });
  });

  it('binds, unbinds and reverts through the shared lane without nesting it', async () => {
    const fixture = harness();
    await expect(fixture.bind(undefined, 'helper', fixture.candidate)).resolves.toMatchObject({ ok: true });
    expect(await fixture.binding.getBinding('helper')).not.toBeNull();
    await expect(fixture.unbind(undefined, 'helper')).resolves.toMatchObject({ ok: true });
    expect(await fixture.binding.getBinding('helper')).toBeNull();
    fixture.resume.resolve();
    await expect(fixture.relocateGhostLibraryTo('helper', fixture.candidate)).resolves.toMatchObject({ ok: true });
    await expect(fixture.revert(undefined, 'helper')).resolves.toEqual({ ok: true });
    expect(await fixture.binding.getBinding('helper')).toBeNull();
    expect(fs.readFileSync(fixture.userPath('libraries', 'helper', 'data.sqlite'), 'utf8')).toBe('original data');
  });

  it('rejects relocating a custom library into itself or its subdirectory and keeps the binding readable', async () => {
    const fixture = harness();
    fixture.resume.resolve();
    await expect(fixture.relocate({ sender: fixture.sender }, 'helper', fixture.candidate)).resolves.toEqual({ ok: true });
    const customRoot = path.join(fixture.candidate, 'helper');
    const metadata = path.join(customRoot, '.cindy-library');
    fs.mkdirSync(metadata, { recursive: true });
    fs.writeFileSync(path.join(metadata, 'meta.json'), JSON.stringify({ version: 1, ghostId: 'helper', createdAt: 1 }));
    const bindingBefore = await fixture.binding.getBinding('helper');

    for (const target of [customRoot, path.join(customRoot, 'nested-sub')]) {
      const res = await fixture.relocate({ sender: fixture.sender }, 'helper', target);
      expect(res).toMatchObject({ ok: false, message: expect.stringContaining('作品库') });
    }

    expect(await fixture.binding.getBinding('helper')).toEqual(bindingBefore);
    const resolved = await fixture.binding.resolveLibraryRoot('helper');
    expect(resolved).toMatchObject({ kind: 'custom', root: path.join(fs.realpathSync(fixture.candidate), 'helper') });
    expect(fs.readFileSync(path.join(customRoot, 'data.sqlite'), 'utf8')).toBe('original data');
    expect(fs.existsSync(path.join(customRoot, 'nested-sub'))).toBe(false);
    expect(fs.readdirSync(fixture.candidate).some((entry) => entry.startsWith('helper.migrated-'))).toBe(false);
  });
});
