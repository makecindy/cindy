import { it, expect, onTestFinished, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { activeOwnerScopeKey, commitVolatileAppSession, ownerScopedUserDataPath } from '../../appSessionState.js';
import { dataOwnerStorageKey } from '../../dataOwnerPath.js';
import { configureUserDataDir } from '../../userDataPath.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { PluginMarketLedger } from '../../plugin-market/ledger.js';
import { ghostSecretStorageKey } from '../../../shared/providerSecrets.js';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { installedGhostPhysicalRelId, installedGhostStoragePart, parsePluginInstanceId } from '../../../shared/pluginIdentity.js';
import { GhostManager, type GhostManagerOptions } from '../GhostManager.js';
import { readConfirmedGhostUninstall } from '../confirmedGhostUninstall.js';
import { PluginDownloadSlot } from '../downloadSlot.js';
import { GhostInstallReceiptStore } from '../ghostInstallReceipt.js';
import { withGhostInstallLock } from '../ghostInstallLock.js';
import { createGhostKvStore } from '../ghostKvStore.js';
import { runGhostSnapshotWorkerRequest } from '../ghostSnapshotWorkerProcess.js';
import { createDesktopGhostUninstallDataCleanup } from '../ghostUninstallData.desktop.js';
import { createGhostUninstallDataCleanup } from '../ghostUninstallDataCore.js';
import { GhostHandoffStore } from '../handoffStore.js';
import { projectPluginInstallationSource, projectPluginPublishingSource } from '../pluginPublishingSource.js';
import { writeTestCindyPackage } from './cindyPackageFixture.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

const electron = vi.hoisted(() => ({ profile: '' }));
vi.mock('electron', () => ({
  app: { getPath(name: string) {
    if (name !== 'userData' || !electron.profile) throw new Error('Unexpected test path lookup');
    return electron.profile;
  } },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn() {}, info() {} }) }));

const source = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');

it('uninstall waits for actual Node exit before removing plugin files and cache', () => {
  const start = source.indexOf('async function uninstallGhostAndCleanupLocked(');
  const body = source.slice(start, source.indexOf('\n}', start));
  const wait = body.indexOf('await getGhostNodeRuntimeBroker().stopAndWait(storagePart)');
  expect(wait).toBeGreaterThan(0);
  expect(body.indexOf('runtime.stop(storagePart)')).toBeGreaterThan(0);
  expect(body.indexOf('runtime.stop(storagePart)')).toBeLessThan(wait);
  expect(body.indexOf('await mutation.uninstall(')).toBeGreaterThan(wait);
  expect(body.indexOf('cleanupPrivateState: true')).toBeGreaterThan(wait);
});

it('Node receipt handoff rechecks the original logic page identity after acquiring files', () => {
  const start = source.indexOf('const executionPipe = createGhostExecutionPipe(');
  expect(start).toBeGreaterThan(0);
  const assembly = source.slice(start, source.indexOf('\n});', start));
  expect(assembly).toContain('pluginDownloads.withNodeDownloads(');
  expect(assembly).toContain('node: (id, payload, current)');
  expect(assembly).toContain('current)');
  const handlerStart = source.indexOf("ipcMain.handle('ghost-pipe:send'");
  const body = source.slice(handlerStart, source.indexOf('if (coreResult !== undefined)', handlerStart));
  expect(body).toContain('executionPipe(id, payload,');
  expect(body).toContain(
    '!event.sender.isDestroyed() && ghostIdForLogicWebContents(event.sender.id) === id',
  );
});

it('quit awaits download drain and Node exit before removing captured anonymous roots', async () => {
  const start = source.indexOf("onQuit('plugin-downloads'");
  const end = source.indexOf("'async');", start) + "'async');".length;
  const js = ts.transpile(source.slice(start, end), { target: ts.ScriptTarget.ES2022 });
  const events: string[] = [];
  let quit!: () => Promise<void>;
  let finish!: () => void;
  const exited = new Promise<void>((resolve) => {
    finish = resolve;
  });
  new Function(
    'onQuit',
    'pluginDownloads',
    'anonymousDownloadRoots',
    'getGhostNodeRuntimeBroker',
    'stopPluginAppInstance',
    js,
  )(
    (_name: string, fn: () => Promise<void>, phase: string) => {
      expect(phase).toBe('async');
      quit = fn;
    },
    {
      stopAndWait: async () => {
        events.push('drained');
      },
      removePlugin: async (...args: string[]) => {
        expect(args).toEqual(['p', '/captured-anonymous/p', 'old-scope']);
        events.push('removed');
      },
    },
    new Map([['p', { root: '/captured-anonymous/p', scope: 'old-scope' }]]),
    () => ({
      stopAndWait: async () => {
        events.push('stopping');
        await exited;
      },
    }),
    async () => { events.push('mcp-stopped'); },
  );
  const work = quit();
  for (let i = 0; i < 8; i++) await Promise.resolve();
  expect(events).toEqual(['drained', 'mcp-stopped', 'stopping']);
  finish();
  await work;
  expect(events).toEqual(['drained', 'mcp-stopped', 'stopping', 'removed']);
});

const createUninstall = createGhostProductionCallbacks<{
  uninstallGhostAndCleanupLocked(id: string, options: { skipMarketLedger: boolean }): Promise<void>;
}>({ functions: ['uninstallGhostAndCleanupLocked'] });
// MCP can write fs data directly. Uninstall must wait for exit before removing
// either the package or root:data. Existing Node-only ordering missed this owner.
// Chat file handoff copies are plugin-private too and go with the same uninstall.
it.each([false, true])('uninstall cannot delete private data before MCP exits (failed=%s)', async (failed) => {
  let finish!: () => void;
  const exit = new Promise<void>(resolve => { finish = resolve; });
  const events: string[] = [];
  const noop = () => {};
  const clear = { clearGhost: noop, dropGhost: noop };
  const privateDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-uninstall-private-'));
  onTestFinished(() => fs.promises.rm(privateDir, { recursive: true, force: true }));
  const cleanup = createGhostUninstallDataCleanup({
    withCredentialMutation: async (_id, remove) => remove(), removeSecrets: noop, stores: () => [],
    removeDownloads: async () => { events.push('downloads-removed'); },
    privateFiles: () => privateDir,
    removeHandoff: async () => { events.push('handoff-removed'); },
    removeEngineAccounts: async () => { events.push('engine-accounts-removed'); },
  });
  const ghost = { manifest: { id: 'fixture', name: 'Fixture' }, dir: '/plugins/fixture' };
  const manager = { list: () => [], runExclusiveMutation: async (run: (m: unknown) => Promise<void>) =>
    run({ uninstall: async (_id: string, options: { cleanupPrivateState?: boolean }) => {
      expect(options.cleanupPrivateState).toBe(true);
      await cleanup('fixture', noop);
      events.push('package-removed');
      return { ok: true };
    } }) };
  const { uninstallGhostAndCleanupLocked } = createUninstall({
    beginGhostMutation: () => noop, requireGhostAvailableForActiveSession: noop,
    withActiveOwnerGhostOauthMutationLock: async (_id: string, task: () => unknown) => task(),
    findGhostForInstanceId: () => ghost, getBotAuthorizationService: () => null,
    getGhostManager: () => manager, getGhostRuntime: () => ({ stop: noop }),
    pluginDeviceSync: { beginMutation: () => noop },
    stopPluginAppInstance: async () => { await exit; if (failed) throw new Error('stop failed'); events.push('ui-revoked'); },
    getGhostNodeRuntimeBroker: () => ({ stopAndWait: async () => {} }),
    getGhostAgentSlot: () => clear, harnessSlotSingleton: null,
    getGhostErrandSlot: () => clear, getGhostSubscriptionGateway: () => clear,
    ownerScopedUserDataPath: (...parts: string[]) => '/owner/' + parts.join('/'), activeOwnerScopeKey: () => 'owner',
    pluginTaskUninstaller: async (_id: string, run: () => Promise<void>) => run(), currentPluginUsageService: () => null,
    log: { warn: noop, info: noop },
    getGhostLibrarySlot: () => { throw new Error('no library'); },
    ledger: { removeRefs: async () => 0 }, forgetGhostRecentUsage: () => null,
    forgetGhostRecommendations: noop, extinguishGhostUnread: noop, badgeSlotSingleton: null,
    broadcastGhostsChanged: noop,
  });
  const work = uninstallGhostAndCleanupLocked('fixture', { skipMarketLedger: true });
  const result = failed ? expect(work).rejects.toThrow('stop failed') : expect(work).resolves.toBeUndefined();
  await Promise.resolve(); expect(events).toEqual([]);
  expect(fs.existsSync(privateDir)).toBe(true);
  finish(); await result;
  expect(fs.existsSync(privateDir)).toBe(failed);
  expect(events).toEqual(failed ? [] : ['ui-revoked', 'downloads-removed', 'handoff-removed', 'engine-accounts-removed', 'package-removed']);
});

const createDesktopUninstall = createGhostProductionCallbacks<{
  getGhostManager(): GhostManager;
  uninstall(event: unknown, id: string): Promise<{ ok: true }>;
}>({
  functions: ['getGhostManager', 'uninstallGhostAndCleanup', 'uninstallGhostAndCleanupLocked', 'throwUninstallError'],
  variables: ['publishedModelsStore', 'publishedHarnessesStore', 'cleanupUninstalledGhostData'],
  callbacks: { uninstall: ['ipcMain.handle', 'ghosts:uninstall'] },
  initialize: 'let managerSingleton = null;',
});

// #13809 D1 / §3.2, unit. The old fixture substitutes the manager and its
// state callback. Run the real IPC handler, manager assembly and Desktop store
// cleanup here. A single blocked KV unlink or vault unlink separates the two
// results and exercises startup replay using a second production manager.
it.each(['kv', 'credential'] as const)('Desktop uninstall recovers a blocked %s unlink after restart', async failure => {
  const profile = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-uninstall-desktop-')));
  onTestFinished(async () => {
    electron.profile = '';
    await fs.promises.rm(profile, { recursive: true, force: true });
  });
  electron.profile = profile;
  configureUserDataDir(profile);
  const owner = 'uninstall-fixture-owner';
  commitVolatileAppSession('cloud', owner, true);
  const scope = activeOwnerScopeKey();
  const noop = () => {};
  const warnings: Array<{ message: string; details: Record<string, unknown> }> = [];
  const log = { warn: (message: string, details: Record<string, unknown>) => warnings.push({ message, details }), info: noop };
  const stop = { clearGhost: noop, dropGhost: noop, disposeGhost: async () => {} };
  const download = new PluginDownloadSlot({
    root: id => ownerScopedUserDataPath('plugin-downloads', id), scope: activeOwnerScopeKey,
    getGhost: () => null, send: noop,
    download: async () => { throw new Error('Unexpected download'); },
    guardedFetch: async () => { throw new Error('Unexpected request'); },
  });
  const handoff = new GhostHandoffStore({ root: () => ownerScopedUserDataPath('ghost-handoff') });
  const marketLedger = new PluginMarketLedger(ownerScopedUserDataPath('plugin-market', 'ledger.v1.json'));
  const boot = () => {
    const desktop = createDesktopUninstall({
      GhostManager: class extends GhostManager {
        constructor(options: GhostManagerOptions) {
          super({ ...options, mutateSnapshot: ({ parentDir, ...request }) => runGhostSnapshotWorkerRequest(request, parentDir) });
        }
      },
      createDesktopGhostUninstallDataCleanup, createGhostKvStore, ownerScopedUserDataPath, activeOwnerScopeKey,
      brainRootDir: () => ownerScopedUserDataPath('cindy-brain'), getResolvedMainLocale: () => 'en',
      loadGhostTrustRegistry: () => ({}), isTrustedBundledSource: () => false,
      listBuiltinSeedIds: () => [], builtinSeedRootDirs: () => [], readBuiltinSeededIds: () => [],
      getPluginMarketLedger: () => marketLedger, projectPluginInstallationSource, projectPluginPublishingSource,
      getGhostSetupManifestTracker: () => ({ seed: noop }), log,
      pluginDownloads: download, getGhostHandoffStore: () => handoff,
      captureGhostMutationOwner: activeOwnerScopeKey, isSameGhostMutationOwner: (ownerScope: string) => ownerScope === scope,
      beginGhostMutation: () => noop, withActiveOwnerGhostOauthMutationLock: async (_id: string, run: () => void) => run(),
      relocateGhostAccountReuseReferences: async () => {},
      assertTrustedAppRendererEvent: noop, readConfirmedGhostUninstall, throwIpcError, withGhostInstallLock, parsePluginInstanceId,
      requireGhostAvailableForActiveSession: noop,
      findGhostForInstanceId: (id: string): InstalledGhost | undefined => desktop.getGhostManager().findInstalledInstance(id),
      getBotAuthorizationService: () => null, prepareGhostUninstallLedgerCompletion: null,
      getGhostRuntime: () => ({ stop: noop }), pluginDeviceSync: { beginMutation: () => noop },
      stopPluginAppInstance: async () => {}, getGhostNodeRuntimeBroker: () => ({ stopAndWait: async () => {} }),
      getGhostAgentSlot: () => stop, getGhostErrandSlot: () => stop, getGhostSubscriptionGateway: () => stop,
      pluginTaskUninstaller: async (_id: string, run: () => Promise<void>) => run(), currentPluginUsageService: () => null,
      getGhostLibrarySlot: () => stop, refreshMivoLibraryExtraDirGrant: async () => {},
      LibraryVault: class { async open() {} async markOrphaned() {} }, ledger: { removeRefs: async () => 0 },
      forgetGhostRecentUsage: () => null, forgetGhostRecommendations: noop, extinguishGhostUnread: noop,
      badgeSlotSingleton: null, broadcastGhostsChanged: noop,
    });
    const manager = desktop.getGhostManager();
    onTestFinished(() => manager.disposeNotificationIndex());
    return { ...desktop, manager };
  };
  const desktop = boot();
  const packageFile = await writeTestCindyPackage(path.join(profile, 'fixture.cindy'), {
    schemaVersion: 2, id: 'fixture', kind: 'chip', name: 'Fixture', version: '1.0.0',
    entry: 'main.js', slots: ['tool'], tools: [{ name: 'noop', description: 'No-op' }],
  });
  const installed = await desktop.manager.install(packageFile, { namespace: 'test' });
  const neighbor = await desktop.manager.install(packageFile, { namespace: 'neighbor' });
  if (!('ghost' in installed) || !('ghost' in neighbor)) throw new Error('Plugin fixture install failed');
  const { ghost } = installed;
  const part = installedGhostStoragePart(ghost);
  const relId = installedGhostPhysicalRelId(ghost);
  const receipts = new GhostInstallReceiptStore(() => desktop.manager.approvalStateRoot());
  const kv = ownerScopedUserDataPath('ghost-kv', `${part}.json`);
  const secret = path.join(profile, 'safe-storage', `owner_${dataOwnerStorageKey(owner)}_${ghostSecretStorageKey(part, 'sample')}.enc`);
  const blocked = failure === 'kv' ? kv : secret;
  const privateFiles = ['ghost-fs', 'plugin-downloads', 'ghost-handoff', 'plugin-engine-accounts']
    .map(dir => ownerScopedUserDataPath(dir, part, 'fixture.txt'));
  const retained = [ownerScopedUserDataPath('libraries', part, 'work.txt'),
    ownerScopedUserDataPath('ghost-kv', `${installedGhostStoragePart(neighbor.ghost)}.json`)];
  for (const file of [kv, secret, ...privateFiles, ...retained]) {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    if (file === blocked) await fs.promises.mkdir(file); // The file-only deletion rejects a directory.
    else await fs.promises.writeFile(file, 'fixture');
  }

  const removal = desktop.uninstall({}, part);
  if (failure === 'kv') {
    await expect(removal).resolves.toEqual({ ok: true });
    expect(warnings).toContainEqual({
      message: 'plugin uninstall private data cleanup failed; journal retained',
      details: { id: part, stage: 'kv', code: expect.stringMatching(/^[A-Z][A-Z0-9_]*$/) },
    });
    expect(fs.existsSync(ghost.dir)).toBe(false);
    expect(fs.existsSync(secret)).toBe(false);
    expect(privateFiles.every(file => !fs.existsSync(file))).toBe(true);
  } else {
    await expect(removal).rejects.toMatchObject({ code: 'INTERNAL', message: expect.stringContaining('Plugin credential removal failed') });
    expect(warnings).not.toContainEqual(expect.objectContaining({
      message: 'plugin uninstall private data cleanup failed; journal retained',
    }));
    expect(fs.existsSync(ghost.dir)).toBe(true);
    expect(fs.existsSync(kv)).toBe(true);
    await expect(desktop.manager.install(packageFile, { namespace: 'test' })).resolves.toHaveProperty('rejection');
  }
  expect(receipts.readPendingMutationSync(relId)).toEqual({
    state: 'valid', mutation: { kind: 'uninstall', privateStateStoragePart: part },
  });
  await fs.promises.rmdir(blocked);
  await fs.promises.writeFile(blocked, 'fixture');
  desktop.manager.disposeNotificationIndex();
  const restarted = boot().manager;
  await restarted.retryInterruptedMutationsAfterDbReady();
  expect(receipts.readPendingMutationSync(relId)).toEqual({ state: 'missing' });
  expect(restarted.findInstalledInstance(part)).toBeUndefined();
  expect([ghost.dir, kv, secret, ...privateFiles].every(file => !fs.existsSync(file))).toBe(true);
  for (const file of retained) expect(await fs.promises.readFile(file, 'utf8')).toBe('fixture');
  expect(restarted.findInstalledInstance(installedGhostStoragePart(neighbor.ghost)))
    .toMatchObject({ approval: neighbor.ghost.approval, enabled: true });
  if (failure === 'credential') {
    await expect(restarted.install(packageFile, { namespace: 'test' })).resolves.toHaveProperty('ghost');
  }
});
