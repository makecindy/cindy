import { PluginLifecycleInvalidated, PluginRetirement, type PluginRetirementDeps } from '../pluginRetirement.js';
import { createHash } from 'node:crypto';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';
import { describe, expect, it, vi } from 'vitest';
import {
  ghostInstallApprovalToken,
  isGhostInstallApprovalToken,
  type InstalledGhost,
  type GhostTrustInfo,
} from '../../../shared/ghost.js';
import type { PluginMarketInstallationRecord } from '../../plugin-market/ledger.js';
import type { InstallRejection } from '../GhostManager.js';
import {
  deliveryNamespaceFields,
  hasDeliveryNamespace,
  findInstalledGhostByInstanceId,
  findInstalledGhostForLocalUpdate,
  installedGhostPhysicalRelId,
  installedGhostStoragePart,
  isGhostInstanceId,
  resolveInstalledGhost,
} from '../../../shared/pluginIdentity.js';
import { loadGhostFirstPartyFactsLoader } from '../ghostFirstPartyFacts.js';
import { authorizeGhostTokenBroker } from '../ghostFirstPartyPrivilege.js';
import { createGhostInstallReceipt, type GhostInstallReceipt } from '../ghostInstallReceipt.js';
import { classifyGhostLocalUpdateSource } from '../ghostLocalUpdateSource.js';
import { obtainGhostInstallConsent, type GhostInstallConsentPrompt } from '../ghostInstallConsent.js';

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

const callbackChannels = {
  inspect: 'ghosts:inspect', update: 'ghosts:update', exportGhost: 'ghosts:export',
  errandPrefs: 'ghosts:errand-prefs:set',
};
const createCallbacks = createGhostProductionCallbacks<Record<keyof typeof callbackChannels | 'updateLocalFile', Handler>>({
  functions: [
    'readLocalGhostUpdateSource', 'stopGhostNodeRuntimeForUpdate', 'updateLocalGhostPackageLocked', 'rejectUnauthorizedTokenBroker',
    'assertGhostRelocationIdle', 'findGhostForInstanceId', 'isSameGhostMutationOwner', 'throwInstallError',
  ],
  variables: ['packageInspection', 'updateLocalFile'],
  callbacks: Object.fromEntries(Object.entries(callbackChannels).map(([name, channel]) =>
    [name, ['ipcMain.handle', channel] as const],
  )),
});

function productionCallbacks(deps: Record<string, unknown>): Record<string, Handler> {
  const callbacks = createCallbacks(deps);
  return {
    updateLocalFile: callbacks.updateLocalFile,
    ...Object.fromEntries(Object.entries(callbackChannels).map(([name, channel]) =>
      [channel, callbacks[name as keyof typeof callbacks]],
    )),
  };
}

const createRemoteFileInstall = createGhostProductionCallbacks<{
  installRemoteGhostFile: (
    peer: string, attachment: string, target: string | undefined, expectedApproval: string | undefined,
    prompt: GhostInstallConsentPrompt, assertCurrent: () => void,
  ) => Promise<void>;
}>({ functions: ['installRemoteGhostFile'] });

function updateRequest(f: { manager: { update: { mock: { calls: Array<[string, object]> } } } }) {
  return Object.fromEntries(Object.entries(f.manager.update.mock.calls[0]![1]).filter(([, value]) => typeof value !== 'function'));
}

const packageSha256 = 'a'.repeat(64);
const originalRevision = '11111111-1111-4111-8111-111111111111';
const replacementRevision = '22222222-2222-4222-8222-222222222222';
const unsigned: GhostTrustInfo = {
  level: 'unverified',
  publisherSigned: false,
  publisherVerified: false,
  reviewed: false,
};
const signed: GhostTrustInfo = {
  level: 'verified-publisher',
  publisherSigned: true,
  publisherVerified: true,
  reviewed: false,
  publisherKeyId: 'original-publisher',
};

function harness(
  options: {
    broker?: boolean;
    namespace?: string | null;
    approval?: 'approved' | 'invalid' | 'legacy-unapproved';
    missingReceipt?: boolean;
    fsBusy?: boolean;
    networkBusy?: boolean;
    revoke?: PluginRetirementDeps['revoke'];
    consentPrompt?: GhostInstallConsentPrompt;
  } = {},
) {
  const manifest: InstalledGhost['manifest'] = {
    schemaVersion: 2,
    id: 'filo-local',
    name: 'Local',
    version: '1.0.0',
    kind: 'chip',
    entry: 'main.js',
    ...(options.broker
      ? {
          network: {
            hosts: ['api.example.com'],
            secrets: [
              {
                key: 'oauth',
                source: 'oauth',
                label: 'OAuth',
                inject: {
                  header: 'Authorization',
                  format: 'Bearer {value}',
                  hosts: ['api.example.com'],
                },
                oauth: {
                  authorizeUrl: 'https://api.example.com/auth',
                  tokenUrl: 'https://api.example.com/token',
                  scopes: [],
                  tokenBroker: 'feishu',
                  redirectPort: 8123,
                },
              },
            ],
          },
        }
      : {}),
  };
  const ghost: InstalledGhost = {
    manifest,
    namespace: options.namespace ?? null,
    dir: options.namespace
      ? '/plugins/_ns/' + options.namespace + '/filo-local'
      : '/plugins/filo-local',
    enabled: true,
    trust: unsigned,
    approval:
      options.approval && options.approval !== 'approved'
        ? { state: options.approval }
        : { state: 'approved', revision: originalRevision },
  };
  const installed = new Map([[installedGhostStoragePart(ghost), ghost]]);
  const receipts = new Map<string, GhostInstallReceipt>();
  const marketRecords = new Map<string, PluginMarketInstallationRecord>();
  if (options.namespace)
    marketRecords.set(installedGhostStoragePart(ghost), {
      pluginId: 'organization-resource',
      ghostId: manifest.id,
      namespace: options.namespace,
      releaseId: 'original-release',
      version: manifest.version,
      scope: 'organization',
      organizationId: 'org-xd',
      source: 'market',
      installed: true,
      sha256: packageSha256,
      updatedAt: '2026-09-30T00:00:00Z',
    });
  if (ghost.approval.state === 'approved' && !options.missingReceipt)
    receipts.set(
      installedGhostStoragePart(ghost),
      createGhostInstallReceipt({
        manifest,
        namespace: ghost.namespace,
        localeResources: {},
        enabled: true,
        trust: unsigned,
        revision: ghost.approval.revision,
        skillContentSha256: {},
        packageSha256,
        legacyFirstPartyEligible: options.broker === true && !options.namespace,
      }),
    );
  let inspected = {
    manifest,
    canonicalManifest: manifest,
    trust: unsigned,
    packageSha256,
    unsupportedLegacySlots: [],
  };
  const ledger = {
    bind: () => ledger,
    installationForPlugin: vi.fn(() => null),
    markRemovedRecord: vi.fn(),
    restoreInstallation: vi.fn(),
  };
  const manager = {
    list: () => [...installed.values()],
    startupUninstallRejection: vi.fn<(_: string) => InstallRejection | undefined>(),
    inspect: vi.fn(async (_path?: string, _source?: 'stored-release') => inspected),
    readApprovedInstallReceipt: vi.fn((id: string, revision: string) =>
      receipts.get(id)?.revision === revision ? receipts.get(id) : null,
    ),
    update: vi.fn(async (_path: string, updateOptions: { onPackagePlaced?: () => void }): Promise<{ ghost: InstalledGhost }> => {
      updateOptions.onPackagePlaced?.();
      return { ghost: { ...ghost, approval: { state: 'approved', revision: 'new-receipt' } } };
    }),
  };
  const loader = loadGhostFirstPartyFactsLoader({
    readInstalledBuiltin: () => false,
    readMarketInstallation: (id) => marketRecords.get(id) ?? null,
    readApprovedPackageSha256: (id) => {
      const target = findInstalledGhostByInstanceId(manager.list(), id);
      return receipts.get(target ? installedGhostStoragePart(target) : id)?.packageSha256 ?? null;
    },
    readInstallNamespace: (id) => findInstalledGhostByInstanceId(manager.list(), id)?.namespace,
    readInstallOrigin: () => 'manual',
    readLegacyFirstPartyEligible: (id) => receipts.get(id)?.legacyFirstPartyEligible === true,
    lookupOrganizationPrefix: () => ({ kind: 'absent' }),
  });
  const runtime = { stop: vi.fn(), resetFuse: vi.fn() };
  const release = vi.fn();
  const session = { mode: 'local', dataOwnerId: 'owner', generation: 1 };
  let exportMutation: (() => void) | undefined;
  const exportBytes = Buffer.from('host-produced-export-snapshot');
  const exportDigest = createHash('sha256').update(exportBytes).digest('hex');
  const exportPackage = vi.fn(
    async (
      _id: string,
      deps: {
        listInstalled: () => InstalledGhost[];
        writeFile: (path: string, bytes: Buffer) => Promise<void>;
        inspectPackage: (path: string) => Promise<boolean>;
      },
    ) => {
      expect(deps.listInstalled().some((candidate) => candidate.dir === ghost.dir)).toBe(true);
      await deps.writeFile('/exports/snapshot.tmp', exportBytes);
      inspected = { ...inspected, packageSha256: exportDigest };
      exportMutation?.();
      return (await deps.inspectPackage('/exports/snapshot.tmp'))
        ? { status: 'saved', savedPath: '/exports/plugin.cindy' }
        : { status: 'error', code: 'verify_failed' };
    },
  );
  const pluginPageActivityCleaner = vi.fn(async () => {});
  const gate = new PluginRetirement({
    log: { warn() {} },
    identity: id => { const current = installed.get(id); return current?.enabled && current.approval.state === 'approved'
      ? { owner: session.dataOwnerId, revision: current.approval.revision } : null; },
    scopeOwner: () => session.dataOwnerId, invalidate() {}, revoke: options.revoke ?? (async () => {}),
  });
  const stopPluginAppInstance = vi.fn(async () => {});
  const spawnIfResident = vi.fn();
  const callbacks = productionCallbacks({
    pluginRetirement: gate,
    manager,
    assertTrustedAppRendererEvent: vi.fn(),
    captureGhostMutationOwner: () => ({ ...session }),
    beginGhostMutation: () => release,
    pluginDeviceSync: { beginMutation: vi.fn(() => vi.fn()) },
    getGhostBrowserExtensionSlot: () => ({ prepareUpdate: vi.fn(async () => () => undefined) }),
    broadcastGhostsChanged: vi.fn(),
    getActiveAppSession: () => session,
    isAppSessionBoundaryPending: () => false,
    isSameAppSession: (left: typeof session, right: typeof session) =>
      left.generation === right.generation && left.dataOwnerId === right.dataOwnerId,
    ghostOwnerScope: {
      isStable: (owner: typeof session) => owner.generation === session.generation,
    },
    throwIpcError: (code: string, message: string) => {
      throw Object.assign(new Error(message), { code });
    },
    rejectReservedGhostId: vi.fn(),
    rejectBrokerWithoutDeclaredRedirectPort: vi.fn(),
    ghostTokenBrokerInstallError: () => ({ code: 'PERMISSION_DENIED', reason: 'Broker denied' }),
    isGhostTokenBrokerAuthorized: (
      id: string,
      purpose: 'runtime' | 'install',
      overrides: Parameters<typeof loader.load>[3],
      brokerSlug?: string,
    ) =>
      authorizeGhostTokenBroker(
        id,
        loader.load(
          id,
          purpose,
          options.namespace
            ? { membershipKind: 'org', orgId: 'org-xd', orgSlug: options.namespace }
            : { membershipKind: 'personal', orgId: null },
          overrides,
        ),
        brokerSlug,
      ),
    findInstalledGhostForLocalUpdate,
    findInstalledGhostByInstanceId,
    installedGhostPhysicalRelId,
    installedGhostStoragePart,
    resolveInstalledGhost,
    availableGhosts: () => Array.from(installed.values()),
    findGhostForUsageInstance: (id: string) => installed.get(id),
    writePluginTaskConfig: vi.fn((id: string) => ({ id })),
    validatePluginTaskConfig: vi.fn(async () => {}),
    getGhostSetupChangeBus: () => ({ emit: vi.fn() }),
    ghostInstallApprovalToken,
    isGhostInstanceId,
    isGhostInstallApprovalToken,
    deliveryNamespaceFields,
    hasDeliveryNamespace,
    classifyGhostLocalUpdateSource,
    getPluginMarketLedger: () => ledger,
    ownerScopedUserDataPath: () => '/owner/ledger.json',
    obtainGhostInstallConsent,
    createWindowGhostInstallConsentPrompt: () => options.consentPrompt ?? (async () => true),
    withGhostInstallLock: async (_id: string, task: () => unknown) => task(),
    withActiveOwnerGhostOauthMutationLock: async (_id: string, task: () => unknown) => task(),
    getGhostRuntime: () => runtime,
    hasPendingGhostCalls: () => false,
    hasRunningGhostErrand: () => false,
    hasRunningGhostCindyWork: () => false,
    hasRunningPluginEngineTurn: () => false,
    fsSlotSingleton: { hasInFlightRequests: () => options.fsBusy === true },
    networkSlotSingleton: { hasInFlightRequests: () => options.networkBusy === true },
    isGhostHandoffBusy: () => false,
    stopPluginAppInstance,
    getGhostNodeRuntimeBroker: () => ({ stopAndWait: vi.fn(), whenProcessesExited: vi.fn() }),
    getGhostAgentSlot: () => ({ clearGhost: vi.fn() }),
    getGhostErrandSlot: () => ({ clearGhost: vi.fn() }),
    getGhostOauthAccountManager: () => ({ prepareAccountsForChangedClients: vi.fn() }),
    sourceArchiveOptions: (changed: boolean) => changed ? { sourceStateArchiveId: '_ns__cindy-archive-test__filo-local' } : {},
    getPluginSessionCleanupKey: (candidate: InstalledGhost) =>
      candidate === ghost ? 'prev-source-key' : 'next-local-key',
    getPluginSessionInstallationKey: (candidate: InstalledGhost) =>
      candidate === ghost ? 'prev-source-key' : 'next-local-key',
    pluginPageActivityCleaner,
    getLayoutStore: () => ({ getLayout: () => ({}), setLayout: vi.fn() }),
    layoutWithGhostPanel: () => null,
    spawnIfResident,
    bindPluginUsage: vi.fn(async () => {}),
    exportGhostPackage: exportPackage,
    BrowserWindow: { fromWebContents: () => null },
    dialog: { showSaveDialog: vi.fn() },
    app: { getPath: () => '/exports' },
    t: (key: string) => key,
    fs: { promises: { writeFile: vi.fn() } },
    createHash,
    findConflictingGhostCommand: () => null,
    log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
  });
  const target = {
    expectedInstalledInstanceId: installedGhostStoragePart(ghost),
    expectedInstalledApproval: ghostInstallApprovalToken(ghost.approval),
  };
  return {
    callbacks, gate, stopPluginAppInstance, spawnIfResident,
    ghost,
    manager,
    receipts,
    installed,
    target,
    updateOptions: { ...target, expectedPackageSha256: packageSha256 },
    addSameNameRoot: () => installed.set(manifest.id, {
      ...ghost, namespace: null, dir: '/plugins/filo-local',
    }),
    runtime,
    release,
    session,
    pluginPageActivityCleaner,
    replacePackage: (values: Partial<typeof inspected>) => {
      inspected = { ...inspected, ...values };
    },
    mutateExport: (mutation: () => void) => {
      exportMutation = mutation;
    },
  };
}

describe('local file recovery and source gates through production IPC callbacks', () => {
  it('keeps the approved file after a short stop timeout and permits a new update after drain', async () => {
    const exit = Promise.withResolvers<void>();
    const revoke = vi.fn<PluginRetirementDeps['revoke']>()
      .mockImplementationOnce(async (_id, _reason, wait) => {
        wait!.onTimeout(new Error('process wait expired'), () => true);
        await exit.promise;
      }).mockResolvedValue(undefined);
    const f = harness({ revoke });
    const id = f.target.expectedInstalledInstanceId;
    const old = f.gate.begin(id);
    const update = () => f.callbacks['ghosts:update']({}, '/local.cindy', f.updateOptions);
    await expect(update()).rejects.toThrow('process wait expired');
    expect(f.gate.hasFailed(id)).toBe(false);
    expect(f.installed.get(id)).toBe(f.ghost);
    expect(f.manager.update).not.toHaveBeenCalled();
    expect(f.gate.admit(id)).not.toBeNull();
    exit.resolve(); old.release();
    await vi.waitFor(() => expect(f.spawnIfResident).toHaveBeenCalledWith(f.ghost));
    const fresh = f.gate.begin(id);
    expect(fresh.current()).toBe(true);
    fresh.release();
    await update();
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(f.manager.update).toHaveBeenCalledOnce();
    expect(old.generationCurrent()).toBe(false);
  });

  it('lets a self-updating plugin refuse at the last moment, with new operations held and nothing stopped yet', async () => {
    const f = harness();
    const id = f.target.expectedInstalledInstanceId;
    const seen: unknown[] = [];
    const update = (beforeStop: () => Promise<void>) =>
      f.callbacks.updateLocalFile(null, { ...f.session }, '/local.cindy', f.updateOptions, undefined, beforeStop);
    await expect(update(async () => {
      seen.push(f.gate.admit(id) !== null, f.runtime.stop.mock.calls.length);
      throw new Error('tool call started');
    })).rejects.toThrow('tool call started');
    expect(seen).toEqual([true, 0]);
    expect(f.runtime.stop).not.toHaveBeenCalled();
    expect(f.manager.update).not.toHaveBeenCalled();
    expect(f.gate.admit(id)).toBeNull();
    await update(async () => { expect(f.runtime.stop).not.toHaveBeenCalled(); });
    expect(f.runtime.stop).toHaveBeenCalledOnce();
    expect(f.manager.update).toHaveBeenCalledOnce();
  });

  it.each(['deadline', 'revoke-error'] as const)('requires restart after permanent update retirement failure: %s', async failure => {
    vi.useFakeTimers();
    const exit = Promise.withResolvers<void>();
    const f = harness({ revoke: async (_id, _reason, wait) => {
      if (failure === 'revoke-error') throw new Error('exit unknown');
      wait!.onTimeout(new Error('process wait expired'), () => true);
      await exit.promise;
    } });
    const id = f.target.expectedInstalledInstanceId;
    const old = f.gate.begin(id);
    const update = () => f.callbacks['ghosts:update']({}, '/local.cindy', f.updateOptions);
    try {
      if (failure === 'deadline') {
        await expect(update()).rejects.toThrow('process wait expired');
        await vi.advanceTimersByTimeAsync(15_000);
      } else {
        await expect(update()).rejects.toMatchObject({ code: 'GHOST_RESTART_REQUIRED' });
      }
      exit.resolve();
      old.release();
      await vi.advanceTimersByTimeAsync(0);
      await expect(update()).rejects.toMatchObject({ code: 'GHOST_RESTART_REQUIRED' });
      expect(f.gate.admit(id)).not.toBeNull();
      expect(f.installed.get(id)).toBe(f.ghost);
      expect(f.spawnIfResident).not.toHaveBeenCalled();
      expect(f.manager.update).not.toHaveBeenCalled();
    } finally {
      exit.resolve();
      old.release();
      vi.useRealTimers();
    }
  });

  it.each(['commit', 'rollback', 'stop-error', 'post-commit-error'] as const)(
    'keeps local update admission closed through %s and resumes only a settled receipt', async outcome => {
      const f = harness(), id = f.target.expectedInstalledInstanceId;
      const old = f.gate.begin(id); old.release();
      const blocked = () => {
        expect(f.gate.admit(id)).not.toBeNull();
        expect(() => f.gate.begin(id)).toThrow(PluginLifecycleInvalidated);
        expect(old.generationCurrent()).toBe(false);
      };
      f.stopPluginAppInstance.mockImplementation(async () => {
        await Promise.resolve(); blocked();
        if (outcome === 'stop-error') throw new Error('stop rejected');
      });
      const replacement: InstalledGhost = { ...f.ghost, approval: { state: 'approved', revision: replacementRevision } };
      f.manager.update.mockImplementation(async (_path, options) => {
        blocked(); await Promise.resolve(); blocked();
        if (outcome === 'rollback') throw new Error('rolled back');
        f.installed.set(id, replacement);
        options.onPackagePlaced?.();
        blocked();
        if (outcome === 'post-commit-error') throw new Error('notification failed');
        return { ghost: replacement };
      });
      f.pluginPageActivityCleaner.mockImplementation(async () => { blocked(); });
      f.spawnIfResident.mockImplementation((ghost: InstalledGhost) => {
        expect(f.gate.admit(id)).toBeNull();
        expect(ghost).toBe(f.installed.get(id));
      });
      const updating = f.callbacks['ghosts:update']({}, '/local.cindy', f.updateOptions);
      if (outcome === 'rollback' || outcome === 'stop-error') await expect(updating).rejects.toThrow(outcome === 'rollback' ? 'rolled back' : 'stop rejected');
      else await updating;
      expect(f.spawnIfResident).toHaveBeenCalledOnce();
      const next = f.gate.begin(id);
      expect(next.current()).toBe(true); next.release();
      expect(old.generationCurrent()).toBe(false);
    });

  it('asks before a file-open update even when the package adds no permissions', async () => {
    const silent = vi.fn<GhostInstallConsentPrompt>(async () => true);
    const unchanged = harness({ consentPrompt: silent });
    await unchanged.callbacks['ghosts:update']({}, '/local.cindy', unchanged.updateOptions);
    expect(silent).not.toHaveBeenCalled();
    expect(unchanged.manager.update).toHaveBeenCalledOnce();

    const accepted = vi.fn<GhostInstallConsentPrompt>(async () => true);
    const confirmed = harness({ consentPrompt: accepted });
    await confirmed.callbacks['ghosts:update']({}, '/local.cindy', { ...confirmed.updateOptions, alwaysConfirm: true });
    expect(accepted).toHaveBeenCalledOnce();
    expect(updateRequest(confirmed)).toEqual(updateRequest(unchanged));

    const declined = vi.fn<GhostInstallConsentPrompt>(async () => false);
    const opened = harness({ consentPrompt: declined });
    await expect(opened.callbacks['ghosts:update']({}, '/local.cindy', { ...opened.updateOptions, alwaysConfirm: true }))
      .rejects.toMatchObject({ code: 'MUTATION_CANCELLED' });
    expect(declined).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      initiator: 'user', origin: 'local-file',
      facts: expect.objectContaining({ kind: 'update', previousVersion: '1.0.0', version: '1.0.0', added: [] }),
    }));
    expect(opened.manager.update).not.toHaveBeenCalled();
    expect(opened.installed.get(opened.target.expectedInstalledInstanceId)).toBe(opened.ghost);
  });

  it('asks before a file sent from another device replaces an installed plugin without new permissions', async () => {
    const f = harness();
    const updateLocalGhostPackageLocked = vi.fn();
    const prompt = vi.fn<GhostInstallConsentPrompt>(async () => false);
    const { installRemoteGhostFile } = createRemoteFileInstall({
      parsePeerAttachmentRef: () => ({ size: 1 }),
      PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES: 1024,
      captureGhostMutationOwner: () => ({ ...f.session }),
      fs: { promises: { mkdtemp: async () => '/tmp/remote-plugin', rm: async () => {} } },
      path: { join: (...parts: string[]) => parts.join('/') },
      app: { getPath: () => '/tmp' },
      takePeerAttachment: async () => {},
      getGhostManager: () => f.manager,
      throwInstallError: (rejection: unknown) => { throw rejection; },
      rejectReservedGhostId: vi.fn(),
      rejectBrokerWithoutDeclaredRedirectPort: vi.fn(),
      findInstalledGhostForLocalUpdate,
      readLocalGhostUpdateSource: () => ({ sourceChanged: false, authorizationOverrides: { namespace: null } }),
      rejectUnauthorizedTokenBroker: vi.fn(),
      obtainGhostInstallConsent,
      beginGhostMutation: () => vi.fn(),
      withGhostInstallLock: async (_id: string, task: () => unknown) => task(),
      updateLocalGhostPackageLocked,
      installAndDock: vi.fn(),
      isSameGhostMutationOwner: () => true,
      broadcastGhostsChanged: vi.fn(),
      log: { warn: vi.fn() },
    });
    await expect(installRemoteGhostFile(
      'peer', 'attachment', f.target.expectedInstalledInstanceId, f.target.expectedInstalledApproval, prompt, () => {},
    )).rejects.toMatchObject({ code: 'MUTATION_CANCELLED' });
    expect(prompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      facts: expect.objectContaining({ kind: 'update', added: [] }),
    }));
    expect(updateLocalGhostPackageLocked).not.toHaveBeenCalled();
  });

  it('blocks a file update while the selected instance is awaiting startup cleanup', async () => {
    const target = harness({ approval: 'invalid' });
    target.manager.startupUninstallRejection.mockReturnValue({
      code: 'uninstall-startup-cleanup-pending',
      reason: 'Fixture awaiting startup cleanup',
    });
    await expect(
      target.callbacks['ghosts:update']({}, '/local.cindy', target.updateOptions),
    ).rejects.toMatchObject({ code: 'GHOST_REINSTALL_STARTUP_CLEANUP_PENDING' });
    expect(target.manager.startupUninstallRejection).toHaveBeenCalledWith(installedGhostPhysicalRelId(target.ghost));
    expect(target.runtime.stop).not.toHaveBeenCalled();
    expect(target.manager.update).not.toHaveBeenCalled();
  });

  it.each(['invalid', 'legacy-unapproved'] as const)(
    'repairs %s receipt without inheriting source state',
    async (approval) => {
      const target = harness({ approval });
      await expect(
        target.callbacks['ghosts:update']({}, '/local.cindy', target.updateOptions),
      ).resolves.toMatchObject({ ghost: { approval: { state: 'approved' } } });
      expect(target.manager.update).toHaveBeenCalledWith(
        '/local.cindy',
        expect.objectContaining({ sourceStateArchiveId: '_ns__cindy-archive-test__filo-local' }),
      );
      expect(target.pluginPageActivityCleaner).toHaveBeenCalledWith(
        '_ns__cindy-archive-test__filo-local',
        'prev-source-key',
      );
      expect(target.release).toHaveBeenCalledTimes(2);
    },
  );
  it('treats missing approved receipt as source replacement, not inherited approval', async () => {
    const target = harness({ missingReceipt: true });
    await expect(
      target.callbacks['ghosts:update']({}, '/local.cindy', target.updateOptions),
    ).resolves.toBeTruthy();
    expect(target.manager.update).toHaveBeenCalledWith(
      '/local.cindy',
      expect.objectContaining({ sourceStateArchiveId: '_ns__cindy-archive-test__filo-local' }),
    );
  });
  it.each(['invalid', 'legacy-unapproved'] as const)(
    'cannot restore legacy Broker qualification from %s receipt',
    async (approval) => {
      const target = harness({ approval, broker: true });
      await expect(
        target.callbacks['ghosts:update']({}, '/local.cindy', target.updateOptions),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      expect(target.manager.update).not.toHaveBeenCalled();
      expect(target.runtime.stop).not.toHaveBeenCalled();
    },
  );
  it('rejects a root Broker package even with an exact same-source legacy receipt', async () => {
    const target = harness({ broker: true });
    await expect(
      target.callbacks['ghosts:inspect']({}, '/local.cindy', target.target),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
  it('inspects a verified update signed by the previously pinned publisher', async () => {
    const target = harness();
    target.receipts.get('filo-local')!.trust = signed;
    target.replacePackage({ trust: signed, packageSha256: 'b'.repeat(64) });
    await expect(
      target.callbacks['ghosts:inspect']({}, '/local.cindy', target.target),
    ).resolves.toMatchObject({ packageSha256: 'b'.repeat(64) });
  });
  it.each([undefined, 'target'])(
    'rejects a new unsigned same-name Broker package with context %s',
    async (context) => {
      const target = harness({ broker: true });
      target.replacePackage({ packageSha256: 'b'.repeat(64) });
      await expect(
        target.callbacks['ghosts:inspect']({}, '/local.cindy', context ? target.target : undefined),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    },
  );
  it('does not silently replace a mismatched inspect receiver', async () => {
    const target = harness();
    await expect(
      target.callbacks['ghosts:inspect']({}, '/local.cindy', {
        ...target.target,
        expectedInstalledApproval: 'approved:' + replacementRevision,
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });
  it('keeps old one-argument inspect working for an ordinary package', async () => {
    await expect(harness().callbacks['ghosts:inspect']({}, '/local.cindy')).resolves.toMatchObject({
      packageSha256,
    });
  });
  it('rejects root Broker export even when the legacy receipt qualifies its source', async () => {
    const target = harness({ broker: true });
    await expect(target.callbacks['ghosts:export']({}, 'filo-local')).rejects.toMatchObject({
      code: 'INTERNAL',
    });
  });
  it('exports a historical snapshot whose UI is no longer available', async () => {
    const target = harness();
    const inspect = target.manager.inspect.getMockImplementation()!;
    target.manager.inspect.mockImplementation(async (file, source) => source === 'stored-release'
      ? inspect(file, source)
      : { rejection: { code: 'file-invalid', reason: 'mcpApps.ui.resources 文件 ui/page.html 缺失' } } as never);
    await expect(target.callbacks['ghosts:export']({}, 'filo-local')).resolves.toMatchObject({ status: 'saved' });
  });
  it('does not export a Broker merely because an ordinary root has the same name', async () => {
    const target = harness({ broker: true });
    target.receipts.get('filo-local')!.legacyFirstPartyEligible = false;
    await expect(target.callbacks['ghosts:export']({}, 'filo-local')).rejects.toMatchObject({
      code: 'INTERNAL',
    });
  });
  it('rejects export after the selected receipt changes', async () => {
    const target = harness();
    target.mutateExport(() =>
      target.installed.set('filo-local', {
        ...target.ghost,
        approval: { state: 'approved', revision: 'replacement' },
      }),
    );
    await expect(target.callbacks['ghosts:export']({}, 'filo-local')).rejects.toMatchObject({
      code: 'INTERNAL',
    });
  });
  it('rejects export bytes replaced after the Host wrote its snapshot', async () => {
    const target = harness();
    target.mutateExport(() => target.replacePackage({ packageSha256: 'b'.repeat(64) }));
    await expect(target.callbacks['ghosts:export']({}, 'filo-local')).rejects.toMatchObject({
      code: 'INTERNAL',
    });
  });

  it('exports the qualified organization instance without borrowing a same-name root', async () => {
    const target = harness({ broker: true, namespace: 'xd' });
    target.addSameNameRoot();
    await expect(
      target.callbacks['ghosts:export']({}, target.target.expectedInstalledInstanceId),
    ).resolves.toMatchObject({ status: 'saved' });
  });

  it.each(['fsBusy', 'networkBusy'] as const)('rejects source replacement before stopping the runtime while %s is in flight', async (busy) => {
    const target = harness({ approval: 'invalid', [busy]: true });
    await expect(target.callbacks['ghosts:update']({}, '/local.cindy', target.updateOptions))
      .rejects.toThrow('waiting for active work');
    expect(target.runtime.stop).not.toHaveBeenCalled();
    expect(target.manager.update).not.toHaveBeenCalled();
    expect(target.release).toHaveBeenCalledOnce();
  });

  it('binds plugin model and task preferences to the current physical instance and rejects missing targets', async () => {
    const target = harness({ namespace: 'xd', approval: 'invalid' });
    const handler = target.callbacks['ghosts:errand-prefs:set'];
    expect(await handler({}, 'filo-local', null)).toMatchObject({ config: { id: '_ns__xd__filo-local' } });
    target.installed.clear();
    await expect(Promise.resolve().then(() => handler({}, 'filo-local', null))).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('does not update an enterprise instance from a local file', async () => {
    const target = harness({ namespace: 'xd', approval: 'invalid' });
    target.addSameNameRoot();
    await expect(target.callbacks['ghosts:update']({}, '/local.cindy', target.updateOptions))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(target.manager.update).not.toHaveBeenCalled();
    expect(target.runtime.stop).not.toHaveBeenCalled();
  });

  it.each([
    null,
    {},
    { legacyFirstPartyEligible: true },
    { expectedInstalledInstanceId: 'filo-local' },
  ])('rejects unbound inspect options %j', async (options) => {
    await expect(
      harness({ broker: true }).callbacks['ghosts:inspect']({}, '/local.cindy', options),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });

  it('cancels targeted inspect when the owner changes while inspecting bytes', async () => {
    const target = harness({ broker: true });
    const original = target.manager.inspect.getMockImplementation()!;
    target.manager.inspect.mockImplementation(async () => {
      const result = await original();
      target.session.generation += 1;
      return result;
    });
    await expect(
      target.callbacks['ghosts:inspect']({}, '/local.cindy', target.target),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('cancels export when the owner changes after the snapshot is captured', async () => {
    const target = harness();
    target.mutateExport(() => {
      target.session.generation += 1;
    });
    await expect(target.callbacks['ghosts:export']({}, 'filo-local')).rejects.toMatchObject({
      code: 'INTERNAL',
    });
  });
});
