import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLiziMcpProviders } from '@cindy/mcps';
import { createSourceFile, isFunctionDeclaration, ScriptTarget, transpileModule } from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { GhostManager } from '../cindy-brain/GhostManager.js';
import { createHostServiceToolExecutor } from '../cindy-brain/hostServiceCatalog.js';
import { handlePluginHostToolRequest } from '../cindy-brain/hostToolSlot.js';
import { spawnResidentGhost } from '../cindy-brain/residentGhost.js';
import { writeTestCindyPackage } from '../cindy-brain/__tests__/cindyPackageFixture.js';
import { StableOwnerPostCommitCoordinator } from '../stableOwnerPostCommit';
import * as hostTools from '../mcp-integrations/hostToolCaller.js';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import type { StableOwnerPostCommitTask } from '../stableOwnerPostCommit';

const source = readFileSync(new URL('../authManager.ts', import.meta.url), 'utf8');
const bootstrap = readFileSync(new URL('../bootstrap-electron.ts', import.meta.url), 'utf8');
const stableTaskStart = bootstrap.indexOf('authManager.setStableOwnerPostCommitTask(');
const stableTaskCode = transpileModule(bootstrap.slice(stableTaskStart, bootstrap.indexOf('\n});', stableTaskStart) + 4), {
  compilerOptions: { target: ScriptTarget.ES2022 },
}).outputText;
const parsed = createSourceFile('authManager.ts', source, ScriptTarget.ES2022, true);
function productionFunction(name: string): string {
  const declaration = parsed.statements.find(
    (node) => isFunctionDeclaration(node) && node.name?.text === name,
  );
  if (!declaration) throw new Error(`Missing production function: ${name}`);
  return declaration.getText(parsed).replace(/^export /, '');
}

function setup(mode: 'cloud' | 'local' | 'signed-out', passive = false) {
  const state = {
    mode,
    dataOwnerId: mode === 'signed-out' ? null : 'owner',
    canEnterApp: mode !== 'signed-out',
  };
  let stable = true;
  let finish: ((outcome: 'completed') => void) | undefined;
  const task = vi.fn(
    () =>
      new Promise<'completed'>((resolve) => {
        finish = resolve;
      }),
  );
  const coordinator = new StableOwnerPostCommitCoordinator({
    snapshot: () => ({ scopeKey: `${mode}:1`, dataOwnerId: state.dataOwnerId, stable }),
    warn: vi.fn(),
  });
  coordinator.setTask(task);
  const commit = vi.fn(async () => {
    stable = true;
  });
  const deps = {
    authRefreshOverride: null,
    stableOwnerPostCommitCoordinator: coordinator,
    getInstanceConfig: () => null,
    isPassiveSharedUserDataInstance: () => passive,
    getActiveAppSession: () => state,
    isOwnerChangeShellPending: () => !stable,
    isGhostSkillProjectionBoundaryStableForOwner: () => stable,
    accessToken: mode === 'cloud' ? 'test-only-token' : null,
    currentUser: mode === 'cloud' ? { id: 'owner' } : null,
    LOCAL_DATA_OWNER_ID: 'owner',
    snapshotAuthState: () => state,
    snapshotLoggedOutAuthState: () => ({ canEnterApp: false }),
    repairStableCloudOwnerDataReservations: vi.fn(async () => true),
    migrateLocalProviderBindingsAfterCloudCommit: vi.fn(async () => {}),
    commitCloudAppSession: vi.fn(),
    withAccountFreeOwnerCommit: commit,
    log: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
  };
  const compiled = transpileModule(
    [
      productionFunction('requestStableOwnerPostCommit'),
      productionFunction('recoverAccountFreeOwnerAtStartup'),
      productionFunction('initialize'),
      `let authStateEpoch = 0;
       let settledLoginCommitCount = 0;
       let localSessionBlock;
       ${productionFunction('initialize')}`,
      'return { initialize, recoverAccountFreeOwnerAtStartup, requestStableOwnerPostCommit };',
    ].join('\n'),
    { compilerOptions: { target: ScriptTarget.ES2022 } },
  ).outputText;
  const entrypoints = new Function(...Object.keys(deps), compiled)(...Object.values(deps)) as {
    initialize(): Promise<unknown>;
    recoverAccountFreeOwnerAtStartup(mode: string, reason: string): Promise<void>;
    requestStableOwnerPostCommit(reason: string): void;
  };
  return {
    ...entrypoints,
    state,
    task,
    coordinator,
    deps,
    finish: () => finish?.('completed'),
    setStable: (value: boolean) => {
      stable = value;
    },
  };
}

describe('authentication does not wait for optional plugin provisioning', () => {
  it('commits cloud login without requiring local asset adoption', async () => {
    let authenticated = false;
    let claimed = false;
    let visible = false;
    const rollback = vi.fn();
    const deps = {
      assertNotClientModeLocalAuthWrite: () => {},
      isPassiveSharedUserDataInstance: () => false,
      withGhostSkillProjectionOwnerCommit: async (hooks: {
        prepareCommit(): Promise<void>; commit(): Promise<unknown>;
      }) => {
        await hooks.prepareCommit();
        const result = await hooks.commit();
        visible = authenticated;
        return result;
      },
      reserveCloudOwnerData: () => ({
        finalize: () => { claimed = authenticated; return claimed; }, rollback,
      }),
      adoptLocalProfileAssets: vi.fn(async () => { throw new Error('asset copy unavailable'); }),
      app: { getPath: () => 'test-only-user-data' },
      BRAND_IDENTITY: { dbFilePrefix: 'cindy', executableName: 'cindy' },
      hasExclusiveSharedLegacyUserDataAccess: () => false,
      acquireWindowsPackagedInstanceBarrier: vi.fn(),
      requestStableOwnerPostCommit: vi.fn(),
    };
    const compiled = transpileModule(
      `${productionFunction('withCloudOwnerCommit')}\nreturn withCloudOwnerCommit;`,
      { compilerOptions: { target: ScriptTarget.ES2022 } },
    ).outputText;
    const commit = new Function(...Object.keys(deps), compiled)(...Object.values(deps));
    await commit({ previousOwnerId: 'local-v1', nextOwnerId: 'first-cloud',
      prepareTransition: async () => {}, commit: () => { authenticated = true; } });
    expect({ authenticated, claimed, visible }).toEqual({ authenticated: true, claimed: true, visible: true });
    expect(rollback).not.toHaveBeenCalled();
    expect(deps.adoptLocalProfileAssets).not.toHaveBeenCalled();
    expect(deps.acquireWindowsPackagedInstanceBarrier).not.toHaveBeenCalled();
    expect(deps.requestStableOwnerPostCommit).toHaveBeenCalledWith('owner-commit');
  });

  it.each([
    { liveMaker: true, pending: false, ownerId: 'owner', ready: true },
    { liveMaker: false, pending: false, ownerId: 'owner', ready: false },
    { liveMaker: true, pending: true, ownerId: 'owner', ready: false },
    { liveMaker: true, pending: false, ownerId: 'other-owner', ready: false },
  ])('rebinds only live same-owner Host providers after commit: %j', async scenario => {
    const original = { kind: 'plugin' as const, pluginId: 'dashboard', dataOwnerId: 'owner', ownerGeneration: 1 };
    const recovered = { ...original, dataOwnerId: scenario.ownerId, ownerGeneration: 2 };
    const result = { content: [{ type: 'text' as const, text: 'history' }] };
    const runtime = { describe: () => ({ name: 'list_sessions', category: 'history' }),
      call: vi.fn(async () => result), close: vi.fn(async () => {}) };
    hostTools.setHostToolProviders([{ name: 'cindy_helper', toClaudeSdkConfig: () => null, toHostTools: () => runtime }], original);
    let task!: StableOwnerPostCommitTask;
    const deps = {
      authManager: { setStableOwnerPostCommitTask: (callback: StableOwnerPostCommitTask) => { task = callback; } },
      isAppSessionBoundaryPending: () => scenario.pending,
      activeOwnerScopeKey: () => 'recovered-scope', getActiveAppSession: () => ({ dataOwnerId: scenario.ownerId }),
      getActiveDataOwnerPushStamp: () => recovered, getMakerIfReady: () => scenario.liveMaker ? {} : null,
      refreshHostToolProviderOwner: hostTools.refreshHostToolProviderOwner,
      makerProviderRefreshConfigured: false,
      scheduleNativeHistoryBackupCleanup: () => {},
      builtinPostCommitStep: { run: async () => 'deferred' },
    };
    try {
      new Function(...Object.keys(deps), stableTaskCode)(...Object.values(deps));
      await task({ reason: 'same-owner-projection-recovery', scopeKey: 'recovered-scope', dataOwnerId: scenario.ownerId });
      hostTools.refreshHostToolProviderOwner(original);
      const current = hostTools.createHostToolRuntime('cindy_helper', recovered);
      expect(current !== null).toBe(scenario.ready);
      if (current) {
        expect(await current.call('list_sessions')).toEqual(result);
        expect(hostTools.createHostToolRuntime('cindy_helper', original)).toBeNull();
      } else expect(runtime.call).not.toHaveBeenCalled();
    } finally { hostTools.setHostToolProviders([], original); }
  });

  it('registers the new owner’s Host tools before post-login resident activation', async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cindy-host-login-')));
    const manager = new GhostManager({ getRootDir: () => join(dir, 'plugins') });
    const signedOut = { dataOwnerId: null, ownerGeneration: 1 };
    const loggedIn = { dataOwnerId: 'owner-a', ownerGeneration: 2 };
    let owner: DataOwnerPushStamp = signedOut;
    let pending = false;
    const getGhost = (id: string) => !pending && owner.dataOwnerId === loggedIn.dataOwnerId
      ? manager.findInstalledInstance(id) ?? null : null;
    const request = async (id: string) => {
      const result = await handlePluginHostToolRequest(id, {
        type: 'host-tool-request', server: 'cindy_helper', tool: 'host_services', args: {},
      }, () => true, { getGhost, owner: () => owner, createRuntime: hostTools.createHostToolRuntime });
      const content = result.content[0];
      if (content?.type !== 'text') throw new Error('Expected a Host tool text result');
      return JSON.parse(content.text);
    };
    let maker: object | null = null;
    const getMakerCore = () => {
      if (!maker) {
        const providers = createLiziMcpProviders({ xdtHelper: {
          authorizeCall: hostTools.authorizePluginHostToolCall,
          hostServices: createHostServiceToolExecutor(hostTools.hostServiceCatalog, {
            pluginCall: hostTools.getPluginHostToolCaller, getGhost,
          }),
        } });
        hostTools.setHostToolProviders(providers, owner);
        maker = {};
      }
      return maker;
    };
    try {
      const pkg = await writeTestCindyPackage(join(dir, 'discovery.cindy'), {
        schemaVersion: 3, minCindyVersion: '0.1.72', id: 'test-discovery', name: 'Test discovery',
        version: '1.0.0', kind: 'chip', entry: 'main.js', launch: 'resident',
        agent: { hostTools: ['discovery'] },
      });
      const installed = await manager.install(pkg);
      expect(installed).toHaveProperty('ghost.approval.state', 'approved');
      const ghost = manager.list()[0]!;
      const id = installedGhostStoragePart(ghost);
      getMakerCore();
      expect(await request(id)).toMatchObject({ errorCode: 'PERMISSION_DENIED' });
      pending = true;
      maker = null;
      expect(await request(id)).toMatchObject({ errorCode: 'PERMISSION_DENIED' });
      owner = loggedIn;
      pending = false;

      let firstCall: ReturnType<typeof request> | undefined;
      let task!: StableOwnerPostCommitTask;
      const deps = {
        authManager: { setStableOwnerPostCommitTask: (callback: StableOwnerPostCommitTask) => { task = callback; } },
        isAppSessionBoundaryPending: () => pending,
        activeOwnerScopeKey: () => 'cloud:owner-a:2',
        getActiveAppSession: () => owner,
        getActiveDataOwnerPushStamp: () => owner,
        getMakerIfReady: () => maker,
        makerProviderRefreshConfigured: true,
        getMakerCore,
        ownerBackgroundLog: { warn: vi.fn() },
        refreshHostToolProviderOwner: hostTools.refreshHostToolProviderOwner,
        scheduleNativeHistoryBackupCleanup: () => {},
        builtinPostCommitStep: { run: (_scope: string, provision: () => Promise<unknown>) => provision() },
        runStableOwnerPostCommitTask: async () => {
          spawnResidentGhost(ghost, {
            isAvailable: () => true, startNode: vi.fn(), warn: vi.fn(),
            spawnBrowser: async () => { firstCall = request(id); await firstCall; return { ok: true }; },
          });
          return 'deferred';
        },
      };
      new Function(...Object.keys(deps), stableTaskCode)(...Object.values(deps));
      await task({ reason: 'owner-commit', scopeKey: 'cloud:owner-a:2', dataOwnerId: loggedIn.dataOwnerId });

      getMakerCore();
      const discovery = { ok: true, scope: 'local', services: expect.arrayContaining([
        expect.objectContaining({ group: 'discovery', available: true, declared: true }),
      ]) };
      const afterBackgroundStartup = await request(id);
      expect(afterBackgroundStartup, JSON.stringify(afterBackgroundStartup)).toMatchObject(discovery);
      const firstResult = await firstCall;
      expect(firstResult, JSON.stringify(firstResult)).toMatchObject(discovery);
      expect(hostTools.createHostToolRuntime('cindy_helper', { ...signedOut, kind: 'plugin', pluginId: id })).toBeNull();
      expect(await request('unknown-plugin')).toMatchObject({ errorCode: 'PERMISSION_DENIED' });

      owner = { dataOwnerId: 'owner-b', ownerGeneration: 3 };
      expect(await request(id)).toMatchObject({ errorCode: 'PERMISSION_DENIED' });
      expect(hostTools.createHostToolRuntime('cindy_helper', { ...owner, kind: 'plugin', pluginId: id })).toBeNull();
      owner = { dataOwnerId: null, ownerGeneration: 4 };
      expect(await request(id)).toMatchObject({ errorCode: 'PERMISSION_DENIED' });
    } finally {
      manager.disposeNotificationIndex();
      hostTools.setHostToolProviders([], signedOut);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { configured: false, ownerId: 'owner', attempts: 0 },
    { configured: true, ownerId: null, attempts: 0 },
    { configured: true, ownerId: 'owner', attempts: 1 },
  ])('keeps owner provisioning available when early registration cannot run: %j', async scenario => {
    let task!: StableOwnerPostCommitTask;
    const construct = vi.fn(() => { throw new Error('synthetic initialization failure'); });
    const provision = vi.fn(async () => 'deferred');
    const warn = vi.fn();
    const deps = {
      authManager: { setStableOwnerPostCommitTask: (callback: StableOwnerPostCommitTask) => { task = callback; } },
      isAppSessionBoundaryPending: () => false,
      activeOwnerScopeKey: () => 'stable-scope',
      getActiveAppSession: () => ({ dataOwnerId: scenario.ownerId }),
      getMakerIfReady: () => null,
      makerProviderRefreshConfigured: scenario.configured,
      getMakerCore: construct,
      ownerBackgroundLog: { warn },
      scheduleNativeHistoryBackupCleanup: () => {},
      builtinPostCommitStep: { run: provision },
    };
    new Function(...Object.keys(deps), stableTaskCode)(...Object.values(deps));
    await expect(task({ reason: 'owner-commit', scopeKey: 'stable-scope', dataOwnerId: scenario.ownerId }))
      .resolves.toBe('deferred');
    expect(provision).toHaveBeenCalledOnce();
    expect(construct).toHaveBeenCalledTimes(scenario.attempts);
    expect(warn).toHaveBeenCalledTimes(scenario.attempts);
  });

  it.each([false, true])('settles the startup boundary push even with notify=false (teardown fails: %s)', async (fails) => {
    let mode = 'signed-out';
    let pending = false;
    const projections: Array<{ mode: string; pending: boolean }> = [];
    const deps = {
      LOCAL_DATA_OWNER_ID: 'local-v1',
      assertNotClientModeLocalAuthWrite: () => {},
      assertLifecycleWriteCurrent: () => {},
      getActiveAppSession: () => ({ mode, dataOwnerId: null }),
      isPassiveSharedUserDataInstance: () => false,
      withGhostSkillProjectionOwnerCommit: async (hooks: {
        prepareTransition: (value: { ownerChanged: boolean }) => Promise<void>;
        prepareCommit: () => Promise<void>;
        commit: () => void;
      }) => {
        await hooks.prepareTransition({ ownerChanged: true });
        await hooks.prepareCommit();
        hooks.commit();
      },
      notifyRendererAuthBoundaryPending: () => projections.push({ mode: 'signed-out', pending: true }),
      enterOwnerChangeShellPending: () => { pending = true; },
      leaveOwnerChangeShellPending: () => { pending = false; },
      beginAppSessionBoundary: () => () => {},
      authSessionTeardown: async () => { if (fails) throw new Error('teardown unavailable'); },
      clearAuth: vi.fn(),
      commitActiveAppSession: (nextMode: string) => { mode = nextMode; },
      notifyRenderer: () => projections.push({ mode, pending }),
      notifyAuthListeners: vi.fn(),
      requestStableOwnerPostCommit: vi.fn(),
    };
    const compiled = transpileModule(
      `${productionFunction('withAccountFreeOwnerCommit')}\nreturn withAccountFreeOwnerCommit;`,
      { compilerOptions: { target: ScriptTarget.ES2022 } },
    ).outputText;
    const commit = new Function(...Object.keys(deps), compiled)(...Object.values(deps));
    const completion = commit({ reason: 'cold-start-local-recovery', nextMode: 'local', notify: false });
    if (fails) await expect(completion).rejects.toThrow('teardown unavailable');
    else await completion;
    expect(projections).toEqual([
      { mode: 'signed-out', pending: true },
      { mode: fails ? 'signed-out' : 'local', pending: false },
    ]);
    expect(deps.notifyAuthListeners).not.toHaveBeenCalled();
  });

  it.each([
    'ordinary',
    'handover',
    'handover-other-account',
    'not-in-applications',
    'postponed-busy',
    'postponed-sharing',
    'postponed-unsent',
    'postponed-self-hosted-relay',
    'postponed-check',
  ] as const)('returns through the real startup IPC while the owner task remains pending (%s)', async (mode) => {
    const run = setup('cloud');
    const start = bootstrap.indexOf("ipcMain.handle('auth:initialize',");
    const end = bootstrap.indexOf("ipcMain.handle('auth:get-login-state',", start);
    const compiled = transpileModule(bootstrap.slice(start, end), {
      compilerOptions: { target: ScriptTarget.ES2022 },
    }).outputText;
    let initialize!: () => Promise<unknown>;
    const postponedReasonByMode: Record<string, string | undefined> = {
      'not-in-applications': 'not-in-applications',
      'postponed-busy': 'busy',
      'postponed-sharing': 'sharing',
      'postponed-unsent': 'unsent',
      'postponed-self-hosted-relay': 'self-hosted-relay',
      'postponed-check': 'check',
    };
    const deps = {
      hostClientMode: false,
      hasManagedRetirement: () => mode === 'handover' || mode === 'handover-other-account',
      managedSwitchPostponedReason: () => postponedReasonByMode[mode],
      getActiveAppSession: () => ({ dataOwnerId: mode === 'handover-other-account' ? 'another-account' : 'owner' }),
      routineHandover: { signedIn: vi.fn(async () => {}) },
      authRefreshOverride: null,
      syncHostMirrorOwner: null,
      ipcMain: {
        handle: (_channel: string, handler: typeof initialize) => {
          initialize = handler;
        },
      },
      authManager: run,
      companyReporting: { refresh: vi.fn() },
      authCredentialRecovery: { request: vi.fn() },
      app: { isPackaged: true },
      isCindyVersionLaunchPending: () => false,
      noteAuthColdStartState: vi.fn(),
      noteStructuredDiagnosticsAuthSettled: vi.fn(),
    };
    new Function(...Object.keys(deps), compiled)(...Object.values(deps));
    try {
      await expect(initialize()).resolves.toBe(run.state);
      expect(deps.companyReporting.refresh).toHaveBeenCalledTimes(1);
      expect(run.task).toHaveBeenCalledTimes(1);
      expect(deps.noteAuthColdStartState).toHaveBeenCalledWith(run.state, null);
      expect(deps.noteStructuredDiagnosticsAuthSettled).toHaveBeenCalledTimes(1);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(deps.routineHandover.signedIn).toHaveBeenCalledTimes(
        mode === 'handover' || mode === 'not-in-applications' ? 1 : 0,
      );
    } finally {
      run.finish();
    }
  });

  it.each(['cloud', 'local'] as const)(
    'returns the %s session while provisioning is still pending',
    async (mode) => {
      const run = setup(mode);
      try {
        await expect(run.initialize()).resolves.toBe(run.state);
        await expect(run.initialize()).resolves.toBe(run.state);
        expect(run.task).toHaveBeenCalledTimes(1);
        const completed = vi.fn();
        const completion = run.coordinator.ensure('observer').then(completed);
        await Promise.resolve();
        expect(completed).not.toHaveBeenCalled();
        run.finish();
        await completion;
        expect(completed).toHaveBeenCalledWith('completed');
      } finally {
        run.finish();
      }
    },
  );

  it('returns signed-out recovery without waiting for bundled provisioning', async () => {
    const run = setup('signed-out');
    try {
      await run.recoverAccountFreeOwnerAtStartup('signed-out', 'startup');
      await vi.waitFor(() => expect(run.task).toHaveBeenCalledTimes(1));
    } finally {
      run.finish();
    }
  });

  it('keeps a real owner transition fenced', async () => {
    const run = setup('cloud');
    run.setStable(false);
    await expect(run.initialize()).resolves.toEqual({ canEnterApp: false });
    expect(run.task).not.toHaveBeenCalled();
  });

  it('does not provision from a passive shared profile', async () => {
    const run = setup('cloud', true);
    await expect(run.initialize()).resolves.toBe(run.state);
    run.requestStableOwnerPostCommit('ipc-fallback');
    await Promise.resolve();
    expect(run.task).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'splash runs during pending teardown before owner commit', strayPreCommitMaker: false, configuredBeforeCommit: true },
    { name: 'stray pre-commit Maker is discarded by commit boundary hook', strayPreCommitMaker: true, configuredBeforeCommit: true },
    { name: 'owner commits before Maker IPC configuration finishes', strayPreCommitMaker: false, configuredBeforeCommit: false },
  ])('recovers plugin Host tools across cold-start owner commit races: $name', async (scenario) => {
    const normalizedBootstrap = bootstrap.replace(/\r\n/g, '\n');
    const commitHookStart = normalizedBootstrap.indexOf('setAppSessionCommitBoundaryHook(() => {');
    const commitHookCode = transpileModule(
      normalizedBootstrap.slice(commitHookStart, normalizedBootstrap.indexOf('\n});', commitHookStart) + 4),
      { compilerOptions: { target: ScriptTarget.ES2022 } },
    ).outputText;
    const configuredStart = normalizedBootstrap.indexOf('function markMakerProviderRefreshConfigured(): void {');
    const configuredEnd = normalizedBootstrap.indexOf('\n}\n', configuredStart) + 3;
    const configuredCode = transpileModule(
      `${normalizedBootstrap.slice(configuredStart, configuredEnd)}\nreturn markMakerProviderRefreshConfigured;`,
      { compilerOptions: { target: ScriptTarget.ES2022 } },
    ).outputText;
    const splashEagerStart = normalizedBootstrap.indexOf('if (!isAppSessionBoundaryPending() && getActiveAppSession().dataOwnerId !== null) {');
    const splashEagerEnd = normalizedBootstrap.indexOf('\n      }', splashEagerStart) + 8;
    const splashEagerCode = transpileModule(
      `return async () => {\n${normalizedBootstrap.slice(splashEagerStart, splashEagerEnd)}\n};`,
      { compilerOptions: { target: ScriptTarget.ES2022 } },
    ).outputText;

    const signedOut: DataOwnerPushStamp = { dataOwnerId: null, ownerGeneration: 0 };
    const cloudOwner: DataOwnerPushStamp = { dataOwnerId: 'owner-cloud', ownerGeneration: 1 };
    let owner: DataOwnerPushStamp = signedOut;
    let pending = true;
    let maker: object | null = null;
    let makerProviderRefreshConfigured = false;
    let commitBoundaryHook: (() => void) | null = null;
    let stableTask!: StableOwnerPostCommitTask;

    const scheduleResult = { content: [{ type: 'text' as const, text: '{"ok":true,"data":[]}' }] };
    const runtime = {
      describe: () => ({ name: 'schedule_list', category: 'scheduler' }),
      call: vi.fn(async () => scheduleResult),
      close: vi.fn(async () => {}),
    };
    const getMakerCore = vi.fn(() => {
      if (!maker) {
        hostTools.setHostToolProviders(
          [{ name: 'cindy_scheduler', toClaudeSdkConfig: () => null, toHostTools: () => runtime }],
          owner,
        );
        maker = {};
      }
      return maker;
    });
    const resetMaker = vi.fn(() => {
      maker = null;
      hostTools.clearHostToolProviders();
    });

    const noop = () => {};
    new Function(
      'setAppSessionCommitBoundaryHook', 'notifyPluginIdleOwnerChanged', 'cancelLocalAgentConfirmations',
      'cancelClaudeCliLogin', 'clearAllSessionAttention', 'remoteDesktopViewerWindows', 'deviceTerminalWindows',
      'cloudLoginWindowLifecycle', 'sidebarTabWindowsController', 'clearSecondaryWindowPrewarmTimer',
      'destroySecondaryWindowSpare', 'clearOwnerScopedSessionRuntimeSelection', 'getMakerIfReady', 'resetMaker',
      commitHookCode,
    )(
      (hook: () => void) => { commitBoundaryHook = hook; },
      noop, noop, noop, noop,
      { reset: noop }, { reset: noop }, { reset: noop }, { destroyAllWindows: noop },
      noop, noop, noop, () => maker, resetMaker,
    );

    const markConfigured = new Function(
      'setConfigured', 'getMakerIfReady', 'isAppSessionBoundaryPending', 'getActiveAppSession',
      'getMakerCore', 'ownerBackgroundLog', 'startPendingAccountProviderReadiness',
      'shouldFirePendingReadinessStart', 'shouldKeepPendingReadinessStart',
      `let makerProviderRefreshConfigured = false;
       const fn = (() => { ${configuredCode} })();
       return () => { fn(); setConfigured(makerProviderRefreshConfigured); };`,
    )(
      (value: boolean) => { makerProviderRefreshConfigured = value; },
      () => maker, () => pending, () => owner, getMakerCore,
      { warn: vi.fn() }, null, () => false, () => false,
    ) as () => void;

    const runSplashEagerWarmup = new Function(
      'isAppSessionBoundaryPending', 'getActiveAppSession', 'getMakerCore', 'waitForInitialCustomMcpRefresh',
      splashEagerCode,
    )(() => pending, () => owner, getMakerCore, async () => {}) as () => Promise<void>;

    const runStableTask = async () => {
      const deps = {
        authManager: { setStableOwnerPostCommitTask: (callback: StableOwnerPostCommitTask) => { stableTask = callback; } },
        isAppSessionBoundaryPending: () => pending,
        activeOwnerScopeKey: () => `cloud:${owner.dataOwnerId}:${owner.ownerGeneration}`,
        getActiveAppSession: () => owner,
        getActiveDataOwnerPushStamp: () => owner,
        getMakerIfReady: () => maker,
        get makerProviderRefreshConfigured() { return makerProviderRefreshConfigured; },
        getMakerCore,
        ownerBackgroundLog: { warn: vi.fn() },
        refreshHostToolProviderOwner: hostTools.refreshHostToolProviderOwner,
        scheduleNativeHistoryBackupCleanup: noop,
        builtinPostCommitStep: { run: async () => 'deferred' as const },
      };
      new Function(...Object.keys(deps), stableTaskCode)(...Object.values(deps));
      await stableTask({
        reason: 'owner-commit',
        scopeKey: `cloud:${owner.dataOwnerId}:${owner.ownerGeneration}`,
        dataOwnerId: owner.dataOwnerId,
      });
    };

    try {
      if (scenario.configuredBeforeCommit) {
        await runSplashEagerWarmup();
        expect(getMakerCore).not.toHaveBeenCalled();
        markConfigured();
        expect(getMakerCore).not.toHaveBeenCalled();
      }
      if (scenario.strayPreCommitMaker) {
        getMakerCore();
        expect(hostTools.createHostToolRuntime('cindy_scheduler', { ...cloudOwner, kind: 'plugin', pluginId: 'cindy-github' })).toBeNull();
      }

      commitBoundaryHook!();
      owner = cloudOwner;
      pending = false;
      if (scenario.strayPreCommitMaker) {
        expect(resetMaker).toHaveBeenCalledTimes(1);
        expect(maker).toBeNull();
      }

      await runStableTask();
      if (!scenario.configuredBeforeCommit) {
        expect(getMakerCore).not.toHaveBeenCalled();
        markConfigured();
      }

      const activeRuntime = hostTools.createHostToolRuntime('cindy_scheduler', {
        ...cloudOwner, kind: 'plugin', pluginId: 'cindy-github',
      });
      expect(activeRuntime).not.toBeNull();
      expect(await activeRuntime!.call('schedule_list')).toEqual(scheduleResult);
      expect(hostTools.createHostToolRuntime('cindy_scheduler', {
        ...signedOut, kind: 'plugin', pluginId: 'cindy-github',
      })).toBeNull();

      resetMaker();
      expect(hostTools.createHostToolRuntime('cindy_scheduler', {
        ...cloudOwner, kind: 'plugin', pluginId: 'cindy-github',
      })).toBeNull();
    } finally {
      hostTools.clearHostToolProviders();
    }
  });
});
