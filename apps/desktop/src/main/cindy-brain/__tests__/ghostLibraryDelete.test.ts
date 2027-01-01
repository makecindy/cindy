import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ghostInstallApprovalToken, type InstalledGhost } from '../../../shared/ghost.js';
import {
  deliveryNamespaceFields,
  findInstalledGhostByInstanceId,
  installedGhostMutationTargetToken,
  resolvePluginLibraryStorageKey,
  isGhostInstanceId,
} from '../../../shared/pluginIdentity.js';
import { GhostManager } from '../GhostManager.js';
import { GhostMutationCoordinator } from '../ghostMutationCoordinator.js';
import { assertLibraryMetaOwner, LibraryBindingStore, relocateLibraryMetaOwner } from '../libraryBinding.js';
import { isMainShellWindowUrl } from '../scheduleSlot.js';
import { trashGhostLibrary } from '../libraryTrash.js';

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((finish) => { resolve = finish; });
  return { promise, resolve };
}

const loadDelete = createGhostProductionCallbacks<{
  handler: (event: { sender: object }, id: string) => Promise<{ ok: boolean }>;
  deleteGhostLibraryForActiveOwner: (id: string) => Promise<{ ok: boolean }>;
}>({
  functions: [
    'captureGhostMutationOwner', 'beginGhostMutation', 'ghostInstallMutationTargetFor',
    'libraryStorageKeyFor', 'ghostLibraryDeleteTargetFor', 'deleteGhostLibraryForActiveOwner',
    'deleteGhostLibraryLocked',
  ],
  callbacks: { handler: ['ipcMain.handle', 'ghosts:library-delete'] },
});

let directory: string;

function harness() {
  const state = { owner: { mode: 'cloud', dataOwnerId: 'owner', generation: 1 }, lifetime: 0, pending: false };
  const scopeKey = () => state.owner.dataOwnerId + ':' + state.owner.generation;
  const userPath = (...parts: string[]) => path.join(directory, state.owner.dataOwnerId, ...parts);
  const ghost = (namespace: string | null = 'acme', revision = 'original'): InstalledGhost => ({
    manifest: { schemaVersion: 3, id: 'helper', name: namespace ? 'Organization helper' : 'Root helper',
      version: '1.0.0', kind: 'chip', entry: 'main.js', library: true },
    dir: userPath('ghosts', 'helper'), namespace, enabled: true,
    approval: { state: 'approved', revision },
  });
  let ghosts = [ghost()];
  const coordinator = new GhostMutationCoordinator();
  const manager = new GhostManager({ getRootDir: () => userPath('ghosts'), getOwnerContextKey: scopeKey });
  const binding = new LibraryBindingStore({
    getFile: () => userPath('libraries-binding.json'), getManagedRoots: () => [],
    getDefaultRoot: (id) => userPath('libraries', id),
  });
  const removeBinding = vi.spyOn(binding, 'removeBinding');
  const disposeGhost = vi.fn(async () => {});
  const checkMeta = vi.fn(assertLibraryMetaOwner);
  const confirmDialog = deferred<boolean>();
  const confirmationRequested = deferred<void>();
  const requestHostGhostConfirm = vi.fn(() => { confirmationRequested.resolve(); return confirmDialog.promise; });
  const setRelocating = vi.fn();
  const refreshGrant = vi.fn(async () => {});
  const api = loadDelete({
    path, ghostInstallApprovalToken, deliveryNamespaceFields, installedGhostMutationTargetToken, findInstalledGhostByInstanceId,
    resolvePluginLibraryStorageKey, isGhostInstanceId,
    findGhostForInstanceId: (id: string) => findInstalledGhostByInstanceId(ghosts, id) ?? null,
    activeOwnerScopeKey: scopeKey, isAppSessionBoundaryPending: () => state.pending,
    getDataOwnerLifetime: () => state.lifetime, getActiveAppSession: () => ({ ...state.owner }), ghostMutationCoordinator: coordinator,
    getGhostManager: () => manager, getGhostLibrarySlot: () => ({ disposeGhost, setRelocating }),
    getGhostLibraryBindingStore: () => binding, assertLibraryMetaOwner: checkMeta,
    ownerScopedUserDataPath: userPath, trashGhostLibrary,
    refreshMivoLibraryExtraDirGrant: refreshGrant, assertTrustedAppRendererEvent: () => {},
    throwIpcError: (code: string, message: string) => { throw new Error(code + ': ' + message); },
    requestHostGhostConfirm,
    t: (key: string) => key, log: { info: vi.fn(), warn: vi.fn() },
  });
  const createLibrary = (id = 'helper', contents = 'organization data') => {
    const root = userPath('libraries', id);
    fs.mkdirSync(path.join(root, '.cindy-library'), { recursive: true });
    fs.writeFileSync(path.join(root, '.cindy-library', 'meta.json'), JSON.stringify({ version: 1, ghostId: id, createdAt: 1 }));
    fs.writeFileSync(path.join(root, 'data.txt'), contents);
    return root;
  };
  const root = createLibrary();
  return { ...api, state, ghost, manager, binding, removeBinding, disposeGhost, checkMeta, refreshGrant,
    confirmDialog, confirmationRequested, requestHostGhostConfirm, setRelocating, coordinator, createLibrary, root, userPath,
    setGhosts: (next: InstalledGhost[]) => { ghosts = next; },
    invoke: () => api.handler({ sender: { id: 7 } }, 'helper'),
    unchanged: () => {
      expect(fs.readFileSync(path.join(root, 'data.txt'), 'utf8')).toBe('organization data');
      expect(removeBinding).not.toHaveBeenCalled();
      expect(fs.existsSync(userPath('libraries-trash'))).toBe(false);
    },
  };
}

beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-library-delete-')); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(directory, { recursive: true, force: true }); });

describe('Library delete Host confirmation', () => {
  it('does not apply organization confirmation to a root that reuses its physical key', async () => {
    const run = harness();
    const deleting = run.invoke();
    await run.confirmationRequested.promise;
    expect(run.requestHostGhostConfirm).toHaveBeenCalledWith(
      {
        ghostId: 'helper',
        ghostName: 'Organization helper',
        title: 'settings.ghosts.library.deleteConfirmTitle',
        body: 'settings.ghosts.library.deleteConfirmDescription',
        confirmText: 'settings.ghosts.library.deleteConfirmText',
        cancelText: 'settings.ghosts.library.cancel',
        danger: true,
      },
      7,
    );
    const orgId = '_ns__acme__helper';
    fs.renameSync(run.root, run.userPath('libraries', orgId));
    await relocateLibraryMetaOwner(run.userPath('libraries', orgId), 'helper', orgId);
    const organization = { ...run.ghost(), dir: run.userPath('ghosts', '_ns', 'acme', 'helper') };
    run.setGhosts([run.ghost(null, 'new-root'), organization]);
    run.createLibrary('helper', 'root data');
    run.confirmDialog.resolve(true);
    await expect(deleting).rejects.toThrow(/重新确认/);
    expect(fs.readFileSync(path.join(run.root, 'data.txt'), 'utf8')).toBe('root data');
    expect(fs.readFileSync(run.userPath('libraries', orgId, 'data.txt'), 'utf8')).toBe('organization data');
    expect(run.disposeGhost).not.toHaveBeenCalled();
    expect(run.removeBinding).not.toHaveBeenCalled();
  });

  it.each(['receipt', 'owner', 'boundary'] as const)('rejects a stale %s after confirmation', async (change) => {
    const run = harness();
    const deleting = run.invoke();
    await run.confirmationRequested.promise;
    if (change === 'receipt') run.setGhosts([run.ghost('acme', 'replacement')]);
    if (change === 'owner') run.state.owner = { ...run.state.owner, generation: 2 };
    if (change === 'boundary') run.state.pending = true;
    run.confirmDialog.resolve(true);
    await expect(deleting).rejects.toThrow();
    run.unchanged();
    await run.coordinator.waitForIdle();
  });

  it('revalidates the target after waiting for the existing mutation lane', async () => {
    const run = harness();
    const entered = deferred<void>();
    const release = deferred<void>();
    const competing = run.manager.runExclusiveMutation(async () => { entered.resolve(); await release.promise; });
    await entered.promise;
    const deleting = run.invoke();
    await run.confirmationRequested.promise;
    run.confirmDialog.resolve(true);
    await Promise.resolve();
    run.setGhosts([run.ghost(null, 'replacement')]);
    release.resolve();
    await competing;
    await expect(deleting).rejects.toThrow(/重新确认/);
    run.unchanged();
  });

  it.each(['dispose', 'binding', 'meta'] as const)('revalidates after the delete helper awaits %s', async (stage) => {
    const run = harness();
    const entered = deferred<void>();
    const release = deferred<void>();
    const pause = async () => { entered.resolve(); await release.promise; };
    if (stage === 'dispose') run.disposeGhost.mockImplementationOnce(pause);
    if (stage === 'binding') vi.spyOn(run.binding, 'resolveLibraryRoot').mockImplementationOnce(async () => {
      await pause(); return { kind: 'default', root: run.root };
    });
    if (stage === 'meta') run.checkMeta.mockImplementationOnce(async (root, id) => {
      await assertLibraryMetaOwner(root, id); await pause();
    });
    const deleting = run.invoke();
    run.confirmDialog.resolve(true);
    await entered.promise;
    run.setGhosts([run.ghost(null, 'replacement')]);
    release.resolve();
    await expect(deleting).rejects.toThrow(/重新确认/);
    run.unchanged();
    expect(run.setRelocating).toHaveBeenLastCalledWith('helper', false);
  });

  it('keeps installed-instance mutations queued throughout the trash filesystem awaits', async () => {
    const run = harness();
    const entered = deferred<void>();
    const release = deferred<void>();
    const rename = fs.promises.rename.bind(fs.promises);
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (...args) => {
      if (args[0] === run.root) { entered.resolve(); await release.promise; }
      return rename(...args);
    });
    const deleting = run.invoke();
    run.confirmDialog.resolve(true);
    await entered.promise;
    const mutate = vi.fn(() => run.setGhosts([run.ghost(null, 'replacement')]));
    const competing = run.manager.runExclusiveMutation(async () => { mutate(); });
    await Promise.resolve();
    expect(mutate).not.toHaveBeenCalled();
    release.resolve();
    await expect(deleting).resolves.toEqual({ ok: true });
    await competing;
    expect(mutate).toHaveBeenCalledOnce();
    expect(run.removeBinding).toHaveBeenCalledWith('helper', expect.any(Function));
  });

  it.each(['hold', 'revision'] as const)('preserves source bytes when %s changes just before rename', async change => {
    const run = harness();
    const mkdir = fs.promises.mkdir.bind(fs.promises);
    const rename = vi.spyOn(fs.promises, 'rename');
    vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args) => {
      const result = await mkdir(...args);
      if (args[0] === run.userPath('libraries-trash')) {
        if (change === 'hold') run.state.pending = true;
        else run.setGhosts([run.ghost('acme', 'replacement')]);
      }
      return result;
    });
    const deleting = run.invoke();
    await run.confirmationRequested.promise;
    run.confirmDialog.resolve(true);
    await expect(deleting).rejects.toThrow(/重新确认/);
    expect(rename).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(run.root, 'data.txt'), 'utf8')).toBe('organization data');
    expect(fs.readdirSync(run.userPath('libraries-trash'))).toEqual([]);
    expect(run.removeBinding).not.toHaveBeenCalled();
  });

  it.each(['hold', 'active-hold', 'owner', 'round-trip', 'revoked', 'revoked-during-hold'] as const)('settles the committed deletion after %s', async change => {
    const run = harness();
    const trash = run.userPath('libraries-trash');
    run.refreshGrant.mockImplementationOnce(async () => {
      expect(run.removeBinding).toHaveBeenCalledOnce();
      if (change === 'hold') run.state.owner.generation++;
      if (change === 'active-hold' || change === 'revoked-during-hold') {
        run.state.pending = true;
        const current = run.ghost();
        if (change === 'revoked-during-hold') current.approval = { state: 'invalid' };
        vi.spyOn(run.manager, 'listReadOnly').mockReturnValue([current]);
      }
      if (change === 'owner') run.state.owner.dataOwnerId = 'another';
      if (change === 'round-trip') run.state.lifetime += 2;
      if (change === 'revoked') run.setGhosts([{ ...run.ghost(), approval: { state: 'invalid' } }]);
    });
    const deleting = run.invoke();
    await run.confirmationRequested.promise;
    run.confirmDialog.resolve(true);
    if (change === 'hold' || change === 'active-hold') await expect(deleting).resolves.toEqual({ ok: true });
    else await expect(deleting).rejects.toThrow(/PERMISSION_DENIED/);
    expect(fs.existsSync(run.root)).toBe(false);
    const entries = fs.readdirSync(trash);
    expect(entries).toHaveLength(1);
    expect(fs.readFileSync(path.join(trash, entries[0], 'data.txt'), 'utf8')).toBe('organization data');
  });

  it.each(['approved', 'invalid', 'legacy-unapproved', 'orphan'] as const)('retains cleanup of a stable %s Library', async (approval) => {
    const run = harness();
    if (approval === 'orphan') run.setGhosts([]);
    else if (approval !== 'approved') run.setGhosts([{ ...run.ghost(), approval: { state: approval } }]);
    const deleting = run.invoke();
    run.confirmDialog.resolve(true);
    await expect(deleting).resolves.toEqual({ ok: true });
    expect(fs.existsSync(run.root)).toBe(false);
    const names = fs.readdirSync(run.userPath('libraries-trash'));
    expect(fs.readFileSync(run.userPath('libraries-trash', names[0], 'data.txt'), 'utf8')).toBe('organization data');
    expect(run.removeBinding).toHaveBeenCalledWith('helper', expect.any(Function));
    const assertRecord = run.removeBinding.mock.calls[0][1]!;
    expect(() => assertRecord(null)).not.toThrow();
    expect(() => assertRecord({ root: run.root, realPathAtGrant: run.root, identity: null, generation: 2, grantedAt: 1 })).toThrow(/binding changed/);
  });

  it.each(['invalid', 'legacy-unapproved', 'orphan'] as const)('does not apply stale %s cleanup to a newly installed root', async (approval) => {
    const run = harness();
    run.setGhosts(approval === 'orphan' ? [] : [{ ...run.ghost(), approval: { state: approval } }]);
    const deleting = run.invoke();
    run.setGhosts([run.ghost(null, 'replacement')]);
    run.confirmDialog.resolve(true);
    await expect(deleting).rejects.toThrow(/重新确认/);
    run.unchanged();
  });

  it('supports direct orphan cleanup without an approval requirement', async () => {
    const run = harness();
    run.setGhosts([]);
    await expect(run.deleteGhostLibraryForActiveOwner('helper')).resolves.toEqual({ ok: true });
    expect(fs.existsSync(run.root)).toBe(false);
  });

  it('does not start cleanup when the user cancels', async () => {
    const run = harness();
    const deleting = run.invoke();
    run.confirmDialog.resolve(false);
    await expect(deleting).resolves.toEqual({ ok: false, cancelled: true });
    expect(run.disposeGhost).not.toHaveBeenCalled();
    run.unchanged();
  });
});

const loadReattachDialogs = createGhostProductionCallbacks<{
  confirmLegacyLibraryReattach: (plugin: {
    ghostId: string;
    namespace: string | null;
    pluginId: string;
    name: string;
    iconDataUrl?: string;
  }) => Promise<boolean>;
  selectGhostConfirmWindow: (targetWebContentsId?: number) => unknown;
  reattachHandler: (
    event: { sender: { id: number } },
    id: string,
  ) => Promise<{ ok: boolean; cancelled?: boolean; message?: string }>;
}>({
  functions: ['confirmLegacyLibraryReattach', 'isGhostConfirmHostWindowUrl', 'selectGhostConfirmWindow'],
  callbacks: { reattachHandler: ['ipcMain.handle', 'ghosts:library-reattach-legacy'] },
});

describe('Library legacy reattach Cindy dialogs', () => {
  it('asks via Cindy host confirm dialog on market install reattach, restoring a minimized hidden shell and returning false when no host window exists', async () => {
    const requestHostGhostConfirm = vi.fn(async () => true);
    const restore = vi.fn();
    const show = vi.fn();
    const focus = vi.fn();
    let minimized = false;
    let visible = true;
    const hostWindow = {
      isDestroyed: () => false,
      isVisible: () => visible,
      isMinimized: () => minimized,
      restore,
      show,
      focus,
      webContents: { id: 18, getURL: () => 'http://localhost:5176/#/' },
    };
    let allWindows = [hostWindow];
    const userPath = (...parts: string[]) => path.join(directory, 'owner', ...parts);
    fs.mkdirSync(userPath('libraries', 'xd-feishu'), { recursive: true });
    const api = loadReattachDialogs({
      fs,
      isValidGhostId: () => true,
      isMainShellWindowUrl,
      getGhostManager: () => ({ canOfferBareReclaim: () => true }),
      getNamespaceMigrationHost: () => ({ canReclaimLegacyBareInstance: () => false }),
      ownerScopedUserDataPath: userPath,
      getGhostLibraryBindingStore: () => ({ getBinding: async () => null }),
      mainShellWindows: () => allWindows,
      BrowserWindow: {
        getAllWindows: () => allWindows,
        getFocusedWindow: () => (visible && !minimized ? hostWindow : null),
      },
      isTrustedAppRendererWindow: (window: unknown) => window === hostWindow,
      requestHostGhostConfirm,
      t: (key: string) => key,
    });

    await expect(
      api.confirmLegacyLibraryReattach({
        ghostId: 'xd-feishu',
        namespace: 'xd',
        pluginId: 'plugin-feishu',
        name: 'XD Feishu',
      }),
    ).resolves.toBe(true);
    expect(requestHostGhostConfirm).toHaveBeenCalledWith(
      {
        ghostId: 'xd-feishu',
        ghostName: 'XD Feishu',
        title: 'settings.ghosts.library.reattachTitle',
        body: 'settings.ghosts.library.reattachDescription',
        confirmText: 'settings.ghosts.library.reattachConfirm',
        cancelText: 'settings.ghosts.library.reattachSkip',
        danger: false,
      },
      18,
    );
    expect(restore).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledTimes(1);

    minimized = true;
    visible = false;
    requestHostGhostConfirm.mockClear();
    await expect(
      api.confirmLegacyLibraryReattach({
        ghostId: 'xd-feishu',
        namespace: 'xd',
        pluginId: 'plugin-feishu',
        name: 'XD Feishu',
      }),
    ).resolves.toBe(true);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(2);
    expect(requestHostGhostConfirm).toHaveBeenCalledTimes(1);

    allWindows = [];
    requestHostGhostConfirm.mockClear();
    await expect(
      api.confirmLegacyLibraryReattach({
        ghostId: 'xd-feishu',
        namespace: 'xd',
        pluginId: 'plugin-feishu',
        name: 'XD Feishu',
      }),
    ).resolves.toBe(false);
    expect(requestHostGhostConfirm).not.toHaveBeenCalled();
  });

  it('asks via Cindy host confirm dialog for settings legacy reattach including unknown provenance warning', async () => {
    const requestHostGhostConfirm = vi.fn(async () => false);
    const candidate = { kind: 'candidate', fromId: 'xd-feishu', toId: '_ns__xd__xd-feishu', oldLocation: 'default', provenance: 'unknown' };
    const findLegacyLibraryCandidate = vi.fn(async () => candidate);
    const reattachLegacyLibraryForActiveOwner = vi.fn(async (_id, _expected, verify) => {
      await verify(candidate);
      return { ok: true as const };
    });
    const api = loadReattachDialogs({
      assertTrustedAppRendererEvent: () => {},
      isGhostInstanceId,
      throwIpcError: (code: string, message: string) => { throw new Error(`${code}: ${message}`); },
      captureGhostMutationOwner: () => ({ scope: 'owner:1' }),
      ghostLibraryDeleteTargetFor: () => ({ key: '_ns__xd__xd-feishu' }),
      findGhostForInstanceId: () => ({
        manifest: { name: 'XD Feishu' },
        iconDataUrl: 'data:image/png;base64,ICON',
      }),
      findLegacyLibraryCandidate,
      path, libraryStorageKeyFor: (id: string) => id, ghostInstallMutationTargetFor: (id: string) => id,
      ownerScopedUserDataPath: (...parts: string[]) => path.join(directory, ...parts),
      getGhostLibraryBindingStore: () => ({ getBinding: async () => null }),
      requestHostGhostConfirm,
      beginGhostMutation: () => () => {},
      reattachLegacyLibraryForActiveOwner,
      LibrarySwapNeedsRestartError: class extends Error {},
      t: (key: string) => key,
      log: { warn: vi.fn() },
    });

    await expect(api.reattachHandler({ sender: { id: 25 } }, '_ns__xd__xd-feishu')).resolves.toEqual({
      ok: false,
      cancelled: true,
    });
    expect(requestHostGhostConfirm).toHaveBeenCalledWith(
      {
        ghostId: '_ns__xd__xd-feishu',
        ghostName: 'XD Feishu',
        iconDataUrl: 'data:image/png;base64,ICON',
        title: 'settings.ghosts.library.legacyReattachConfirmTitle',
        body: 'settings.ghosts.library.legacyReattachConfirmDescription\n\nsettings.ghosts.library.legacyReattachUnknownSource',
        confirmText: 'settings.ghosts.library.legacyReattachConfirmText',
        cancelText: 'settings.ghosts.library.cancel',
        danger: false,
      },
      25,
    );
    expect(reattachLegacyLibraryForActiveOwner).not.toHaveBeenCalled();

    requestHostGhostConfirm.mockResolvedValueOnce(true);
    await expect(api.reattachHandler({ sender: { id: 25 } }, '_ns__xd__xd-feishu')).resolves.toEqual({
      ok: true,
    });
    expect(reattachLegacyLibraryForActiveOwner).toHaveBeenCalledTimes(1);

    findLegacyLibraryCandidate.mockImplementationOnce(async () => ({ ...candidate, provenance: 'uninstalled' }));
    requestHostGhostConfirm.mockResolvedValueOnce(true);
    await expect(api.reattachHandler({ sender: { id: 25 } }, '_ns__xd__xd-feishu')).resolves.toEqual({
      ok: false, cancelled: false, message: '请刷新作品库状态后重试',
    });

    findLegacyLibraryCandidate.mockImplementationOnce(async () => ({ ...candidate, kind: 'in-use' }));
    requestHostGhostConfirm.mockResolvedValueOnce(true);
    await expect(api.reattachHandler({ sender: { id: 25 } }, '_ns__xd__xd-feishu')).resolves.toEqual({
      ok: false, cancelled: false, message: '没有可以接回的作品数据',
    });
    expect(reattachLegacyLibraryForActiveOwner).toHaveBeenCalledTimes(2);
  });

  it('targets a trusted secondary session window before falling back to main shell windows and ignores sidebar windows', () => {
    const mainShell = {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      webContents: { id: 10, getURL: () => 'http://localhost:5176/#/settings' },
    };
    const secondarySession = {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      webContents: { id: 25, getURL: () => 'http://localhost:5176/?secondaryWindow=1#/settings' },
    };
    const sidebarWindow = {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      webContents: { id: 30, getURL: () => 'http://localhost:5176/?sidebarWindow=1#/sidebar-window' },
    };
    const api = loadReattachDialogs({
      isMainShellWindowUrl,
      mainShellWindows: () => [mainShell],
      BrowserWindow: {
        getAllWindows: () => [mainShell, secondarySession, sidebarWindow],
        getFocusedWindow: () => mainShell,
      },
      isTrustedAppRendererWindow: (window: unknown) =>
        window === mainShell || window === secondarySession || window === sidebarWindow,
    });

    expect(api.selectGhostConfirmWindow(25)).toBe(secondarySession);
    expect(api.selectGhostConfirmWindow(30)).toBe(mainShell);
    expect(api.selectGhostConfirmWindow()).toBe(mainShell);
  });
});
