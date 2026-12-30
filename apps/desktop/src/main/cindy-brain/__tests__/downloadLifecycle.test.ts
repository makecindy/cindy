import { PluginLifecycleInvalidated, PluginRetirement } from '../pluginRetirement.js';
import { it, expect, onTestFinished, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../appSessionState.js';
import { dataOwnerStorageKey } from '../../dataOwnerPath.js';
import { configureUserDataDir } from '../../userDataPath.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { PluginMarketLedger } from '../../plugin-market/ledger.js';
import { ghostSecretStorageKey } from '../../../shared/providerSecrets.js';
import { ghostInstallApprovalToken, type ConfirmedGhostUninstall, type InstalledGhost } from '../../../shared/ghost.js';
import { findInstalledGhostByInstanceId, installedGhostPhysicalRelId, installedGhostStoragePart, LOCAL_PLUGIN_NAMESPACE, parsePluginInstanceId } from '../../../shared/pluginIdentity.js';
import { GhostManager, type GhostManagerOptions, type InstallRejection } from '../GhostManager.js';
import { assertConfirmedGhostUninstallOwner, readConfirmedGhostUninstall } from '../confirmedGhostUninstall.js';
import { PluginDownloadSlot } from '../downloadSlot.js';
import { GhostInstallReceiptStore } from '../ghostInstallReceipt.js';
import { withGhostInstallLock } from '../ghostInstallLock.js';
import { createGhostKvStore } from '../ghostKvStore.js';
import { runGhostSnapshotWorkerRequest } from '../ghostSnapshotWorkerProcess.js';
import { obtainGhostInstallConsent } from '../ghostInstallConsent.js';
import { createDesktopGhostPackageInstaller } from '../ghostPackageInstall.desktop.js';
import { createDesktopGhostUninstallDataCleanup } from '../ghostUninstallData.desktop.js';
import { createGhostUninstallDataCleanup } from '../ghostUninstallDataCore.js';
import {
  connectPluginImBinding, readPluginImBindings, revokeUninstalledPluginImBindings, updatePluginImBinding,
} from '../../im/shared/pluginImConnectionStoreCore.js';
import { GhostHandoffStore } from '../handoffStore.js';
import { projectPluginDefaultSidebarPlacement, projectPluginInstallationSource, projectPluginOrganizationAdopted, projectPluginPublishingSource } from '../pluginPublishingSource.js';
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
  const wait = body.indexOf('await getGhostNodeRuntimeBroker().stopAndWait(storagePart,');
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
  uninstallGhostAndCleanupLocked(id: string, options: { skipMarketLedger: boolean; onNodeStopSettledLate?: () => void },
    withMarketRemoval?: (remove: (commit: () => void) => Promise<void>) => Promise<void>,
    marketTarget?: InstalledGhost): Promise<void>;
}>({ functions: ['uninstallGhostAndCleanupLocked'] });
it.each([{ failed: false, market: false }, { failed: true, market: false },
  { failed: false, market: true }, { failed: true, market: true }])(
  'uninstall drains old work before removing files or committing the ledger ($failed/$market)', async ({ failed, market }) => {
  let finish!: () => void;
  const exit = new Promise<void>(resolve => { finish = resolve; });
  const events: string[] = [];
  const noop = () => {};
  const clear = { clearGhost: noop, dropGhost: noop };
  const privateDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-uninstall-private-'));
  onTestFinished(() => fs.promises.rm(privateDir, { recursive: true, force: true }));
  const cleanup = createGhostUninstallDataCleanup({
    withCredentialMutation: async (_id, remove) => remove(), removeSecrets: noop,
    stores: () => ({ kv: { remove: noop }, 'published-models': { remove: noop }, 'published-harnesses': { remove: noop }, 'mail-records': { remove: noop } }),
    removeDownloads: async () => { events.push('downloads-removed'); },
    privateFiles: () => privateDir,
    removeHandoff: async () => { events.push('handoff-removed'); },
    removeEngineAccounts: async () => { events.push('engine-accounts-removed'); },
  });
  const ghost = { manifest: { id: 'fixture', name: 'Fixture' }, dir: '/plugins/fixture' };
  const manager = { list: () => [], runExclusiveMutation: async (run: (m: unknown) => Promise<void>) =>
    run({ uninstall: async (_id: string, options: { cleanupPrivateState?: boolean }) => {
      expect(gate.admit('fixture')).not.toBeNull();
      expect(() => gate.begin('fixture')).toThrow(PluginLifecycleInvalidated);
      expect(old.generationCurrent()).toBe(false);
      expect(options.cleanupPrivateState).toBe(true);
      await cleanup('fixture', noop);
      events.push('package-removed');
      return { ok: true };
    } }) };
  let retirementStarted!: () => void;
  const retiring = new Promise<void>(resolve => { retirementStarted = resolve; });
  const gate = new PluginRetirement({ log: { warn() {} }, identity: () => ({ owner: 'owner', revision: 'r1' }),
    invalidate: retirementStarted, revoke: async () => {} });
  const old = gate.begin('fixture');
  const clearCandidates = vi.fn();
  const { uninstallGhostAndCleanupLocked } = createUninstall({
    clearPluginImPairingCandidates: clearCandidates,
    pluginRetirement: gate,
    beginGhostMutation: () => noop, requireGhostAvailableForActiveSession: noop,
    withActiveOwnerGhostOauthMutationLock: async (_id: string, task: () => unknown) => task(),
    findGhostForInstanceId: () => ghost, getBotAuthorizationService: () => null,
    getGhostManager: () => ({ ...manager, withInstallApprovalLock: (_id: string, run: () => Promise<void>) => run() }), getGhostRuntime: () => ({ stop: noop }),
    pluginDeviceSync: { beginMutation: () => noop },
    stopPluginAppInstance: async () => { await exit; if (failed) throw new Error('stop failed'); events.push('ui-revoked'); },
    getGhostNodeRuntimeBroker: () => ({ stopAndWait: async () => {} }),
    getGhostAgentSlot: () => clear, harnessSlotSingleton: null,
    getGhostErrandSlot: () => clear, getGhostSubscriptionGateway: () => clear,
    ownerScopedUserDataPath: (...parts: string[]) => '/owner/' + parts.join('/'), activeOwnerScopeKey: () => 'owner',
    getPluginSessionInstallationKey: () => undefined,
    pluginTaskUninstaller: async (_id: string, run: () => Promise<void>) => run(), currentPluginUsageService: () => null,
    log: { warn: noop, info: noop },
    getGhostLibrarySlot: () => { throw new Error('no library'); },
    ledger: { removeRefs: async () => 0 }, forgetGhostRecentUsage: () => null,
    forgetGhostRecommendations: noop, extinguishGhostUnread: noop, badgeSlotSingleton: null,
    broadcastGhostsChanged: noop,
    captureManagedPluginOperation: () => () => { events.push('uninstall-reported'); },
  });
  const withLedger = market ? async (remove: (commit: () => void) => Promise<void>) =>
    remove(() => { events.push('ledger-committed'); }) : undefined;
  const work = uninstallGhostAndCleanupLocked('fixture', { skipMarketLedger: true }, withLedger);
  const result = failed ? expect(work).rejects.toThrow('stop failed') : expect(work).resolves.toBeUndefined();
  await retiring;
  expect(clearCandidates).toHaveBeenCalledExactlyOnceWith('fixture');
  expect(events).toEqual([]);
  expect(old.current()).toBe(false);
  expect(fs.existsSync(privateDir)).toBe(true);
  expect(gate.admit('fixture')).not.toBeNull();
  finish();
  await Promise.resolve();
  expect(events).toEqual([]);
  old.release();
  await result;
  expect(old.generationCurrent()).toBe(false);
  expect(fs.existsSync(privateDir)).toBe(failed);
  expect(events).toEqual(failed ? [] : ['ui-revoked', 'downloads-removed', 'handoff-removed', 'engine-accounts-removed', 'package-removed', ...(market ? ['ledger-committed'] : []), 'uninstall-reported']);
});

it('releases a timed-out uninstall and hands off only after the Node worker exits', async () => {
  const noop = () => {};
  const ghost = { manifest: { id: 'fixture', name: 'Fixture' }, dir: '/plugins/fixture' };
  const onNodeStopSettledLate = vi.fn();
  const clearCandidates = vi.fn();
  const remove = vi.fn();
  const { promise: exited, resolve: exit } = Promise.withResolvers<void>();
  const { uninstallGhostAndCleanupLocked } = createUninstall({
    clearPluginImPairingCandidates: clearCandidates,
    beginGhostMutation: () => noop, requireGhostAvailableForActiveSession: noop,
    findGhostForInstanceId: () => ghost, captureManagedPluginOperation: noop,
    getBotAuthorizationService: () => null,
    getGhostManager: () => ({
      runExclusiveMutation: (run: (mutation: unknown) => Promise<void>) => run({ uninstall: remove }),
      withInstallApprovalLock: (_id: string, run: () => Promise<void>) => run(),
    }),
    pluginRetirement: { holdAdmission: () => noop, retire: async () => {} },
    getGhostRuntime: () => ({ stop: noop }),
    pluginDeviceSync: { beginMutation: () => noop },
    stopPluginAppInstance: async () => {},
    getGhostNodeRuntimeBroker: () => ({
      stopAndWait: async (_id: string, _reason: undefined, _update: undefined, done: () => void) => {
        void exited.then(done);
        throw new Error('Node stop timed out');
      },
    }),
  });
  await expect(uninstallGhostAndCleanupLocked('fixture', { skipMarketLedger: true, onNodeStopSettledLate })).rejects.toThrow('Node stop timed out');
  expect(clearCandidates).toHaveBeenCalledExactlyOnceWith('fixture');
  expect(remove).not.toHaveBeenCalled();
  expect(onNodeStopSettledLate).not.toHaveBeenCalled();
  exit();
  await exited;
  expect(onNodeStopSettledLate).toHaveBeenCalledOnce();
  expect(remove).not.toHaveBeenCalled();
});

const createDesktopUninstall = createGhostProductionCallbacks<{
  getGhostManager(): GhostManager;
  uninstall(event: unknown, id: string, confirmed?: ConfirmedGhostUninstall): Promise<{ ok: true }>;
  throwInstallError(rejection: InstallRejection): never;
}>({
  functions: ['getGhostManager', 'uninstallGhostAndCleanup', 'uninstallGhostAndCleanupLocked', 'throwUninstallError', 'throwInstallError'],
  variables: ['publishedModelsStore', 'publishedHarnessesStore', 'cleanupUninstalledGhostData'],
  callbacks: { uninstall: ['ipcMain.handle', 'ghosts:uninstall'] },
  initialize: 'let managerSingleton = null;',
});

const createDesktopInstall = createGhostProductionCallbacks<{
  install(event: unknown, file: string, opts: unknown): Promise<{ ghost: InstalledGhost }>;
}>({ variables: ['packageInspection', 'installLocalFile'], callbacks: { install: ['ipcMain.handle', 'ghosts:install'] } });

it.each([
  'restart-kv', 'restart-credential', 'reinstall', 'reinstall-blocked',
  'corrupt-before-check', 'corrupt-before-lock', 'corrupt-unchanged', 'legacy-confirmation',
] as const)('Desktop uninstall cleanup: %s', async scenario => {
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
  const invalidatePlugin = vi.fn();
  const uninstallTasks = vi.fn(async (_id: string, run: () => Promise<void>) => run());
  const boot = () => {
    const desktop = createDesktopUninstall({
      clearPluginImPairingCandidates: noop,
      revokeUninstalledPluginImBindings,
      GhostManager: class extends GhostManager {
        constructor(options: GhostManagerOptions) {
          super({ ...options, mutateSnapshot: ({ parentDir, ...request }) => runGhostSnapshotWorkerRequest(request, parentDir) });
        }
      },
      createDesktopGhostUninstallDataCleanup, createGhostKvStore, ownerScopedUserDataPath, activeOwnerScopeKey,
      brainRootDir: () => ownerScopedUserDataPath('cindy-brain'), getResolvedMainLocale: () => 'en',
      loadGhostTrustRegistry: () => ({}), isTrustedBundledSource: () => false,
      listBuiltinSeedIds: () => [], builtinSeedRootDirs: () => [], readBuiltinSeededIds: () => [],
      getPluginMarketLedger: () => marketLedger, getActiveAppSession,
      resolveDefaultInstallSubject: (session: { dataOwnerId: string | null }) => session.dataOwnerId,
      projectPluginDefaultSidebarPlacement, projectPluginInstallationSource, projectPluginOrganizationAdopted, projectPluginPublishingSource,
      getGhostSetupManifestTracker: () => ({ seed: noop }), log,
      pluginDownloads: download, getGhostHandoffStore: () => handoff,
      captureGhostMutationOwner: activeOwnerScopeKey, isSameGhostMutationOwner: (ownerScope: string) => ownerScope === scope,
      beginGhostMutation: () => noop, withActiveOwnerGhostOauthMutationLock: async (_id: string, run: () => void) => run(),
      relocateGhostAccountReuseReferences: async () => {},
      assertTrustedAppRendererEvent: noop, readConfirmedGhostUninstall, throwIpcError, withGhostInstallLock, parsePluginInstanceId,
      requireGhostAvailableForActiveSession: noop,
      findGhostForInstanceId: (id: string): InstalledGhost | undefined => desktop.getGhostManager().findInstalledInstance(id),
      getBotAuthorizationService: () => ({ invalidatePlugin }), prepareGhostUninstallLedgerCompletion: null,
      findInstalledGhostByInstanceId, assertConfirmedGhostUninstallOwner,
      getGhostRuntime: () => ({ stop: noop }), pluginDeviceSync: { beginMutation: () => noop },
      stopPluginAppInstance: async () => {}, getGhostNodeRuntimeBroker: () => ({ stopAndWait: async () => {} }),
      getGhostAgentSlot: () => stop, getGhostErrandSlot: () => stop, getGhostSubscriptionGateway: () => stop,
      getPluginSessionInstallationKey: () => undefined,
      pluginTaskUninstaller: uninstallTasks, currentPluginUsageService: () => null,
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
  const installed = await desktop.manager.install(packageFile, { namespace: LOCAL_PLUGIN_NAMESPACE });
  if (!('ghost' in installed)) throw new Error('Plugin fixture install failed');
  const { ghost } = installed;
  const part = installedGhostStoragePart(ghost);
  const relId = installedGhostPhysicalRelId(ghost);
  const receipts = new GhostInstallReceiptStore(() => desktop.manager.approvalStateRoot());
  const imPair = { channel: 'plugin', botId: 'fixture-buddy', pluginId: part,
    ownerSenderId: 'fixture-sender', ownerRouteKey: 'fixture-route' } as const;
  const originalBinding = await connectPluginImBinding(imPair, 'Fixture');
  const imBinding = () => readPluginImBindings().find(binding => binding.pluginId === part);

  if (scenario.startsWith('corrupt-') || scenario === 'legacy-confirmation') {
    const receipt = path.join(desktop.manager.approvalStateRoot(), relId + '.json');
    const manifestFile = path.join(ghost.dir, 'ghost.json');
    const originalManifest = fs.readFileSync(manifestFile);
    const replacement = '{broken-b';
    fs.writeFileSync(receipt, '{broken-a');
    const approval = receipts.read(relId);
    if (approval.state !== 'invalid' || !approval.fingerprint) throw new Error('Expected corrupt receipt fingerprint');
    const confirmed: ConfirmedGhostUninstall = {
      owner: getActiveDataOwnerPushStamp(), physicalId: relId, version: ghost.manifest.version,
      approval: 'invalid', ...(scenario === 'legacy-confirmation' ? {} : { fingerprint: approval.fingerprint }),
    };
    const withApprovalLock = desktop.manager.withInstallApprovalLock.bind(desktop.manager);
    const approvalLock = vi.spyOn(desktop.manager, 'withInstallApprovalLock');
    if (scenario === 'corrupt-before-lock') {
      approvalLock.mockImplementationOnce((id, run) => {
        fs.writeFileSync(receipt, replacement);
        return withApprovalLock(id, run);
      });
    } else if (scenario !== 'corrupt-unchanged') {
      fs.writeFileSync(receipt, replacement);
    }
    const removal = desktop.uninstall({}, part, confirmed);
    if (scenario === 'corrupt-before-check' || scenario === 'corrupt-before-lock') {
      await expect(removal).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(approvalLock).toHaveBeenCalledTimes(scenario === 'corrupt-before-lock' ? 1 : 0);
      expect(uninstallTasks).not.toHaveBeenCalled();
      expect(invalidatePlugin).not.toHaveBeenCalled();
      expect(fs.readFileSync(manifestFile)).toEqual(originalManifest);
      expect(fs.readFileSync(receipt, 'utf8')).toBe(replacement);
      expect(receipts.readPendingMutationSync(relId).state).toBe('missing');
    } else if (scenario === 'legacy-confirmation') {
      await expect(removal).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(uninstallTasks).not.toHaveBeenCalled();
      expect(invalidatePlugin).not.toHaveBeenCalled();
      expect(fs.readFileSync(manifestFile)).toEqual(originalManifest);
      expect(fs.readFileSync(receipt, 'utf8')).toBe(replacement);
      expect(receipts.readPendingMutationSync(relId).state).toBe('missing');
    } else {
      await expect(removal).resolves.toEqual({ ok: true });
      expect(uninstallTasks).toHaveBeenCalledOnce();
      expect(invalidatePlugin).toHaveBeenCalledOnce();
      expect(fs.existsSync(ghost.dir)).toBe(false);
      if (scenario === 'corrupt-unchanged') {
        expect(fs.existsSync(receipt)).toBe(false);
        expect(receipts.readPendingMutationSync(relId).state).toBe('missing');
      }
    }
    expect(imBinding()?.generation).toBe(scenario === 'corrupt-unchanged' ? undefined : originalBinding.generation);
    return;
  }

  const neighbor = await desktop.manager.install(packageFile, { namespace: 'neighbor' });
  if (!('ghost' in neighbor)) throw new Error('Neighbor fixture install failed');
  const neighborBinding = await connectPluginImBinding({
    ...imPair, pluginId: installedGhostStoragePart(neighbor.ghost),
  }, 'Neighbor');
  const kv = ownerScopedUserDataPath('ghost-kv', `${part}.json`);
  const secret = path.join(profile, 'safe-storage', `owner_${dataOwnerStorageKey(owner)}_${ghostSecretStorageKey(part, 'sample')}.enc`);
  const blocked = scenario === 'restart-credential' ? secret : kv;
  const privateFiles = [
    ...['ghost-fs', 'plugin-downloads', 'ghost-handoff', 'plugin-engine-accounts']
      .map(dir => ownerScopedUserDataPath(dir, part, 'fixture.txt')),
    ownerScopedUserDataPath('ghost-mail-records', `${part}.json`),
  ];
  const retained = [
    ownerScopedUserDataPath('libraries', part, 'work.txt'),
    ownerScopedUserDataPath('ghost-kv', `${installedGhostStoragePart(neighbor.ghost)}.json`),
    ownerScopedUserDataPath('ghost-mail-records', `${installedGhostStoragePart(neighbor.ghost)}.json`),
  ];
  const history = ownerScopedUserDataPath('fixture-history', 'fixture-dm.txt');
  await updatePluginImBinding(originalBinding, binding => {
    binding.lanes.push({
      botId: imPair.botId, target: 'channel', chatType: 'direct', isOwnerLane: true,
      routeKey: imPair.ownerRouteKey, title: 'Fixture DM', sessionId: 'fixture-dm', revision: 1,
    });
  }, noop);
  retained.push(history);
  for (const file of [kv, secret, ...privateFiles, ...retained]) {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    if (file === blocked) await fs.promises.mkdir(file);
    else await fs.promises.writeFile(file, 'fixture');
  }
  const installAndDock = createDesktopGhostPackageInstaller({
    reject: desktop.throwInstallError, rememberAddition: noop, startIfResident: noop,
    bindUsage: async () => {}, warn: noop,
  });
  const prompt = vi.fn(async () => true);
  const { install } = createDesktopInstall({
    isSameGhostMutationOwner: (ownerScope: string) => ownerScope === activeOwnerScopeKey(),
    broadcastGhostsChanged: noop,
    manager: desktop.manager, installAndDock, obtainGhostInstallConsent,
    createWindowGhostInstallConsentPrompt: () => prompt,
    assertTrustedAppRendererEvent: noop, captureGhostMutationOwner: activeOwnerScopeKey,
    beginGhostMutation: () => noop, rejectReservedGhostId: noop,
    rejectBrokerWithoutDeclaredRedirectPort: noop, rejectUnauthorizedTokenBroker: noop,
    throwIpcError, throwInstallError: desktop.throwInstallError, markGhostRecommendationInstalled: noop, log,
  });
  const inspected = await desktop.manager.inspect(packageFile);
  if ('rejection' in inspected) throw new Error(`Plugin fixture inspection failed: ${inspected.rejection.reason}`);
  const installFixture = () => install({ sender: {} }, packageFile, {
    enable: true, expectedPackageSha256: inspected.packageSha256,
  });

  const removal = desktop.uninstall({}, part);
  if (blocked === kv) {
    await expect(removal).resolves.toEqual({ ok: true });
    expect(warnings).toContainEqual({
      message: 'plugin uninstall private data cleanup failed; journal retained',
      details: { id: part, stage: 'kv', code: expect.stringMatching(/^[A-Z][A-Z0-9_]*$/) },
    });
    expect(fs.existsSync(ghost.dir)).toBe(false);
    expect(fs.existsSync(secret)).toBe(false);
    expect(privateFiles.every(file => !fs.existsSync(file))).toBe(true);
    expect(imBinding()).toBeUndefined();
    await expect(updatePluginImBinding(originalBinding, vi.fn(), noop)).rejects.toThrow('IM_BINDING_REQUIRED');
  } else {
    await expect(removal).rejects.toMatchObject({ code: 'INTERNAL', message: expect.stringContaining('Plugin credential removal failed') });
    expect(warnings).not.toContainEqual(expect.objectContaining({
      message: 'plugin uninstall private data cleanup failed; journal retained',
    }));
    expect(fs.existsSync(ghost.dir)).toBe(true);
    expect(fs.existsSync(kv)).toBe(true);
    expect(imBinding()?.generation).toBe(originalBinding.generation);
    await fs.promises.rmdir(secret);
    await fs.promises.writeFile(secret, 'fixture');
    await expect(installFixture()).rejects.toMatchObject({
      code: 'GHOST_REINSTALL_STARTUP_CLEANUP_PENDING',
      message: expect.stringContaining('下次启动时继续清理'),
    });
    expect(await fs.promises.readFile(secret, 'utf8')).toBe('fixture');
    expect(fs.existsSync(ghost.dir)).toBe(true);
  }
  const pending = {
    state: 'valid', mutation: { kind: 'uninstall', approval: ghostInstallApprovalToken(ghost.approval), privateStateStoragePart: part },
  };
  expect(receipts.readPendingMutationSync(relId)).toEqual(pending);

  if (scenario === 'reinstall' || scenario === 'reinstall-blocked') {
    if (scenario === 'reinstall-blocked') {
      warnings.length = 0;
      await expect(installFixture()).rejects.toMatchObject({
        code: 'GHOST_REINSTALL_CLEANUP_PENDING',
        message: expect.stringContaining('请稍后重试安装'),
      });
      expect(warnings.filter(({ details }) => details.stage === 'kv')).toHaveLength(1);
      expect(receipts.readPendingMutationSync(relId)).toEqual(pending);
      expect(fs.existsSync(ghost.dir)).toBe(false);
      expect(fs.statSync(kv).isDirectory()).toBe(true);
    } else {
      await fs.promises.rmdir(kv);
      await fs.promises.writeFile(kv, 'old-data');
      const replacement = await installFixture();
      expect(replacement.ghost).toMatchObject({ instanceKey: part, enabled: true, approval: { state: 'approved' } });
      expect(replacement.ghost.approval).not.toEqual(ghost.approval);
      expect(receipts.readPendingMutationSync(relId)).toEqual({ state: 'missing' });
      expect(fs.existsSync(kv)).toBe(false);
      expect(fs.existsSync(path.join(ghost.dir, 'ghost.json'))).toBe(true);
      expect(imBinding()).toBeUndefined();
      const rebound = await connectPluginImBinding(imPair, 'Replacement');
      expect(rebound.id).not.toBe(originalBinding.id);
      expect(rebound.lanes).toEqual([]);
    }
    expect(prompt).toHaveBeenCalledOnce();
    expect(readPluginImBindings()).toContainEqual(neighborBinding);
    for (const file of retained) expect(await fs.promises.readFile(file, 'utf8')).toBe('fixture');
    expect(desktop.manager.findInstalledInstance(installedGhostStoragePart(neighbor.ghost)))
      .toMatchObject({ approval: neighbor.ghost.approval, enabled: true });
    return;
  }

  if (blocked === kv) {
    await fs.promises.rmdir(kv);
    await fs.promises.writeFile(kv, 'fixture');
  }
  desktop.manager.disposeNotificationIndex();
  const restarted = boot().manager;
  await restarted.retryInterruptedMutationsAfterDbReady();
  expect(receipts.readPendingMutationSync(relId)).toEqual({ state: 'missing' });
  expect(restarted.findInstalledInstance(part)).toBeUndefined();
  expect(imBinding()).toBeUndefined();
  expect(readPluginImBindings()).toContainEqual(neighborBinding);
  expect([ghost.dir, kv, secret, ...privateFiles].every(file => !fs.existsSync(file))).toBe(true);
  for (const file of retained) expect(await fs.promises.readFile(file, 'utf8')).toBe('fixture');
  expect(restarted.findInstalledInstance(installedGhostStoragePart(neighbor.ghost)))
    .toMatchObject({ approval: neighbor.ghost.approval, enabled: true });
  if (scenario === 'restart-credential') {
    await expect(restarted.install(packageFile, { namespace: LOCAL_PLUGIN_NAMESPACE })).resolves.toHaveProperty('ghost');
  }
});
