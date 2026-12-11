import { installReviewedMarketPlugin, type MarketInstallAccess } from '../plugins/market-install.js';
import { configureHostPluginSourceArchive } from '../plugins/source-archive.js';
import type { PluginObjectUrlOptions } from '@cindy/plugin-protocol';
import { downloadVerifiedPluginObject } from '../../../desktop/src/main/plugin-market/downloadVerifiedPluginCore.js';
import { installSharedPlugin } from '../../../desktop/src/main/plugin-market/localShareInstallCore.js';
import { PluginMarketLedger } from '../../../desktop/src/main/plugin-market/ledger.js';
import { selectMarketRemoval } from '../../../desktop/src/main/plugin-market/marketRemovalCore.js';
import { marketSourceSelection, ownerMarketSources } from '../../../desktop/src/main/plugin-market/marketLifecycleCore.js';
import { MarketSourceStore } from '../../../desktop/src/main/plugin-market/sources/store.js';
import { withGhostInstallLock } from '../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { requireString } from '../../../desktop/src/main/utils/ipcValidate.js';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import { readConfirmedGhostUninstall, assertConfirmedGhostUninstallOwner } from '../../../desktop/src/main/cindy-brain/confirmedGhostUninstall.js';
import { installGithubPluginRelease } from '../../../desktop/src/main/cindy-brain/githubPluginInstallCore.js';
import { inspectLocalPluginInstall, inspectLocalPluginUpdate, selectedLocalPackage, selectedUpdateTarget, type PluginReleaseTarget } from '../../../desktop/src/main/cindy-brain/localPluginPackageCore.js';
import { installApprovedGhostPackage } from '../../../desktop/src/main/cindy-brain/ghostPackageInstallCore.js';
import { obtainGhostInstallConsent, type GhostInstallConsentPrompt } from '../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { ghostInstallTargetContext } from '../../../desktop/src/main/cindy-brain/ghostInstallTarget.js';
import { isReservedConnectionPluginSlug } from '../../../desktop/src/main/cindy-brain/connectionAudienceResolver.js';
import { ghostBrokerRedirectPortInstallError } from '../../../desktop/src/main/cindy-brain/ghostBrokerRedirectPort.js';
import { ghostTokenBrokerInstallError } from '../../../desktop/src/main/cindy-brain/ghostTokenBrokerInstallError.js';
import { builtinSeedStoreInstall } from '../../../desktop/src/main/cindy-brain/builtinSeedStoreInstall.js';
import { listRestorableBuiltinGhosts, readBuiltinTombstones } from '../../../desktop/src/main/cindy-brain/builtinGhostProvisioner.js';
import { restoreBuiltinPlugin, withBuiltinChange, provisionManagedBuiltin } from '../../../desktop/src/main/cindy-brain/restoreBuiltinPluginCore.js';
import type { GhostExclusiveMutation } from '../../../desktop/src/main/cindy-brain/GhostManager.js';
import { listBuiltinSeedIds, readBuiltinSeededIds, listEligibleBuiltinCommands } from '../../../desktop/src/main/cindy-brain/builtinGhostProvisioner.js';
import { recoverLegacyGhostPlugins, scopedPluginMigrationDeps, listLegacyGhostPluginSources, listLegacyGhostTombstoneRoots } from '../../../desktop/src/main/ownerNamespaceMigration.js';
import { readPluginRecoveryStatus, settleRecoveredPlugins } from '../../../desktop/src/main/cindy-brain/legacyPluginRecoveryCore.js';
import type { BuiltinProvisionerLogger, ProvisionIdentity } from '../../../desktop/src/main/cindy-brain/builtinGhostProvisioner.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { GhostManifest, InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { LOCAL_PLUGIN_NAMESPACE, findInstalledGhostForDeliveryTarget, installedGhostPhysicalRelId, installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import type { DownloadProgress } from '../../../desktop/src/shared/downloadProgress.js';
import type { createHostPluginRuntime } from '../plugins/runtime.js';
import { throwHostPluginInstallError } from '../plugins/remote-mutation-errors.js';

type Runtime = Awaited<ReturnType<typeof createHostPluginRuntime>>;
interface AdmissionLease {
  readonly profile: string;
  assertCurrent(): void;
}

interface LifecycleEnvironment {
  runtime: Runtime;
  admission?: () => AdmissionLease | null;
  seedRoots(): string[];
  provisionIdentity(): ProvisionIdentity | null;
  packaged: boolean;
  log: BuiltinProvisionerLogger;
}

function validateManifest(manifest: GhostManifest) {
  if (isReservedConnectionPluginSlug(manifest.id)) throwIpcError('GHOST_ID_RESERVED', 'This plugin ID is reserved');
  const invalid = ghostBrokerRedirectPortInstallError(manifest);
  if (invalid) throwIpcError(invalid.code, invalid.reason);
}

function rejectLocalBroker(manifest: GhostManifest) {
  if (!manifest.network?.secrets?.some(secret => secret.oauth?.tokenBroker !== undefined)) return;
  const error = ghostTokenBrokerInstallError();
  throwIpcError(error.code, error.reason);
}

export function createHostPluginLifecycle(env: LifecycleEnvironment) {
  const { runtime } = env;
  const pendingGithubInstalls = new Set<string>();
  function capture() {
    const lease = env.admission?.();
    if (!lease) throwIpcError('PRECONDITION_FAILED', 'Plugin profile handover is required');
    lease.assertCurrent();
    if (realpathSync.native(runtime.profileDir) !== lease.profile)
      throwIpcError('PRECONDITION_FAILED', 'Plugin profile changed');
    const scope = runtime.captureManagementMutation();
    const owner = runtime.captureMutationOwner();
    function check() {
      lease!.assertCurrent();
      scope();
      const active = getActiveAppSession();
      if (active.dataOwnerId !== runtime.ownerId || active.generation !== owner.generation ||
          active.mode !== owner.mode) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
    }
    check();
    return { owner, check };
  }

  configureHostPluginSourceArchive(runtime, capture);

  function inspection(check: () => void) {
    return { manager: runtime.manager, reject: throwHostPluginInstallError, assertOwner: check, validateManifest };
  }

  async function install(context: ReturnType<typeof capture>, file: string, options: unknown,
    prompt: GhostInstallConsentPrompt, target?: PluginReleaseTarget, share?: { ghostId: string; version: string }) {
    const { owner, check } = context;
    const manifestSource = share ? 'stored-release' : undefined;
    const { expectedPackageSha256, selection } = selectedLocalPackage(file, options);
    const probe = await inspectLocalPluginInstall(inspection(check), file, expectedPackageSha256, target, manifestSource);
    check();
    if (share && (probe.canonicalManifest.id !== share.ghostId || probe.canonicalManifest.version !== share.version))
      throwIpcError('GHOST_FILE_INVALID', 'The downloaded package does not match this share');
    validateManifest(probe.manifest);
    const roster = runtime.manager.listReadOnly();
    const namespace = LOCAL_PLUGIN_NAMESPACE;
    const existing = findInstalledGhostForDeliveryTarget(roster, { ghostId: probe.manifest.id, namespace });
    if (existing && target) throwIpcError('ALREADY_EXISTS', 'Update the plugin from its settings');
    const reviewed = share && existing && runtime.localUpdateSource(existing, probe);
    if (!reviewed) rejectLocalBroker(probe.canonicalManifest);
    const decision = await obtainGhostInstallConsent({ mode: 'prompt', initiator: 'user', origin: 'local-file',
      prompt: share && existing ? Object.assign((request: Parameters<GhostInstallConsentPrompt>[0]) =>
        prompt({ ...request, purpose: 'share-replace' }), prompt) : prompt,
      trust: probe.trust.level, force: Boolean(reviewed),
      target: ghostInstallTargetContext(roster, probe.manifest.id, namespace, share ? existing : undefined, reviewed?.sourceChanged === true),
    }, existing, probe.manifest, expectedPackageSha256);
    check();
    if (reviewed && existing) return { ghost: await runtime.updateLocalPackage(file, existing, probe, decision, check,
      { reviewed, assertMutationCurrent: check, manifestSource }) };
    const release = runtime.acquireMutationLease(owner);
    try {
      const ghost = await installApprovedGhostPackage(runtime.manager, file, {
        ghostId: probe.manifest.id, namespace, enable: selection?.enable === true, expectedPackageSha256, manifestSource,
        registrySource: share ? 'manual' : undefined, consent: { decision, manifest: probe.manifest },
        beforePackagePlacement: check, assertMutationCurrent: check,
      }, { reject: throwHostPluginInstallError, committed() {} });
      return { ghost };
    } finally { release(); }
  }

  function changeSources<T>(run: (sources: ReturnType<typeof ownerMarketSources>) => Promise<T>) {
    const { check, owner } = capture();
    const dir = runtime.root('plugin-market');
    return withGhostInstallLock('plugin-market:sources:' + dir, async () => {
      check();
      const release = runtime.acquireMutationLease(owner);
      try {
        return await run(ownerMarketSources(dir, new MarketSourceStore(join(dir, 'sources.v1.json'), check), check));
      } finally { release(); }
    });
  }

  function recoveryStatus(scope: ReturnType<typeof capture>) {
    const { mode, dataOwnerId } = scope.owner;
    const status = readPluginRecoveryStatus({ mode, dataOwnerId, user: mode === 'cloud' && dataOwnerId ? { id: dataOwnerId } : null },
      runtime.profileDir, false, env.seedRoots(), env.provisionIdentity(), env.packaged, env.log, true);
    scope.check();
    return status;
  }

  function provision(mutation: GhostExclusiveMutation, check: () => void, onlyId?: string) {
    const root = runtime.root('cindy-brain');
    const ledger = new PluginMarketLedger(runtime.root('plugin-market', 'ledger.v1.json'));
    return withBuiltinChange(runtime.manager, runtime.builtinChanges, async (_key, before) => {
      check();
      const result = await provisionManagedBuiltin(mutation, {
        repoRootDir: root, seedRootDirs: env.seedRoots(), identity: env.provisionIdentity(), log: env.log, onlyId, assertCurrent: check,
        storeInstall: (key, installed, seedDir) => builtinSeedStoreInstall(key, installed, { rootDir: root, manager: runtime.manager, ledger, seedDir }),
      }, before, () => {});
      check();
      if (result.retryPending || (onlyId && !result.approved.some(manifest => manifest.id === onlyId)))
        throwIpcError('PRECONDITION_FAILED', 'The bundled Plugin could not be restored');
      for (const manifest of result.approved) {
        const rel = result.approvedInstallRelIds[manifest.id]!;
        await mutation.approveTrustedBundledInstall(manifest, !existsSync(join(root, rel, '.disabled')), {
          sourceDir: result.approvedSourceDirs[manifest.id]!, installedRelId: rel, beforeChange: () => before(rel), assertCurrent: check,
        });
      }
    });
  }

  async function restoreBuiltin(id: string) {
    const { owner, check } = capture();
    const root = runtime.root('cindy-brain');
    const seeds = env.seedRoots();
    const identity = env.provisionIdentity();
    return withGhostInstallLock(id, async () => {
      check();
      const release = runtime.acquireMutationLease(owner);
      try {
        const result = await runtime.manager.runExclusiveMutation(mutation => restoreBuiltinPlugin(id, {
          installationRoot: () => root, seedRoots: () => seeds, log: env.log,
          assertAvailable(target) {
            check();
            if (readBuiltinTombstones(root).includes(target) &&
                !listRestorableBuiltinGhosts({ repoRootDir: root, seedRootDirs: seeds, identity }).some(row => row.id === target))
              throwIpcError('PRECONDITION_FAILED', 'The bundled Plugin is unavailable for this account');
          },
          begin: () => ({ assertCurrent: check, release() {} }),
          reconcile: () => provision(mutation, check, id),
        }));
        return result;
      } finally {
        release();
        if (runtime.current()) await runtime.reconcile();
      }
    });
  }

  return {
    restoreBuiltin,
    install(file: string, options: unknown, prompt: GhostInstallConsentPrompt) {
      return install(capture(), file, options, prompt);
    },
    async update(file: string, options: unknown, prompt: GhostInstallConsentPrompt) {
      const { check } = capture();
      const { expectedPackageSha256, selection } = selectedLocalPackage(file, options);
      const { expectedInstalledApproval, expectedInstalledInstanceId } = selectedUpdateTarget(selection);
      const { inspected, existingForUpdate: existing } = await inspectLocalPluginUpdate(inspection(check), file,
        expectedPackageSha256, expectedInstalledApproval, expectedInstalledInstanceId);
      check();
      const reviewed = runtime.localUpdateSource(existing, inspected);
      const decision = await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'user', origin: 'local-file',
        trust: inspected.trust.level, force: reviewed.sourceChanged, target: ghostInstallTargetContext(runtime.manager.listReadOnly(), inspected.manifest.id, existing.namespace ?? null, existing, reviewed.sourceChanged),
      }, existing, inspected.manifest, expectedPackageSha256);
      check();
      return { ghost: await runtime.updateLocalPackage(file, existing, inspected, decision, check, { reviewed, assertMutationCurrent: check }) };
    },
    async uninstall(id: string, target: unknown) {
      const { check } = capture();
      const confirmed = readConfirmedGhostUninstall(target);
      if (!confirmed) throwIpcError('PRECONDITION_FAILED', 'Plugin uninstall requires a confirmation');
      const findTarget = (): InstalledGhost | undefined => runtime.manager.readUninstallRoster()?.find(item =>
        installedGhostPhysicalRelId(item) === confirmed.physicalId && (id === confirmed.physicalId || id === installedGhostStoragePart(item)));
      assertConfirmedGhostUninstallOwner(confirmed);
      const current = findTarget();
      if (!current || current.manifest.version !== confirmed.version) throwIpcError('PRECONDITION_FAILED', 'Plugin installation changed');
      await runtime.uninstall(installedGhostStoragePart(current), confirmed.approval, () => {
        check();
        assertConfirmedGhostUninstallOwner(confirmed);
      }, confirmed.fingerprint);
      return { ok: true };
    },
    installGithub(url: string, requestId: string, prompt: GhostInstallConsentPrompt, github: {
      fetch: typeof fetch; readToken(): Promise<string | null>; publish(id: string, progress: DownloadProgress): void;
    }) {
      const scope = capture();
      return installGithubPluginRelease('install', url, requestId, {
        fetch: github.fetch, readToken: github.readToken,
        current() { try { scope.check(); return true; } catch { return false; } },
        ownerKey: () => JSON.stringify([runtime.ownerId, scope.owner.generation]),
        tempRoot: tmpdir, pending: pendingGithubInstalls,
        install: (file, options, target) => install(scope, file, options, prompt, target),
        captureProgress: () => github.publish,
      });
    },
    async installLocalShare(snapshotId: string, expected: unknown, prompt: GhostInstallConsentPrompt, access: {
      ticket(id: string): Promise<unknown>; fetch: typeof fetch; urlOptions?: PluginObjectUrlOptions;
    }) {
      const scope = capture();
      const ghost = await installSharedPlugin(snapshotId, expected, prompt, {
        access: () => ({ assertCurrent: scope.check, ticket: access.ticket }),
        tempRoot: tmpdir, urlOptions: () => access.urlOptions,
        download: (url, binding, file) => downloadVerifiedPluginObject(url, binding, file, access.urlOptions, undefined,
          async (url, init) => ({ response: await access.fetch(url, init) })),
        install: async (file, selection) => (await install(scope, file, { enable: true, expectedPackageSha256: selection.sha256 },
          prompt, undefined, selection)).ghost,
      });
      return { ghost };
    },
    installMarket(id: string, selection: unknown, prompt: GhostInstallConsentPrompt, access: MarketInstallAccess) {
      const { owner, check } = capture();
      const dir = runtime.root('plugin-market');
      const sources = ownerMarketSources(dir, new MarketSourceStore(join(dir, 'sources.v1.json'), check), check);
      return installReviewedMarketPlugin(runtime, owner, check, sources, id, selection, prompt, access, env.log);
    },
    async uninstallMarket(pluginId: string, target: unknown) {
      const { check } = capture();
      const confirmed = readConfirmedGhostUninstall(target);
      if (!confirmed) throwIpcError('PRECONDITION_FAILED', 'Market uninstall requires a confirmation');
      assertConfirmedGhostUninstallOwner(confirmed);
      const roster = runtime.manager.readUninstallRoster();
      if (!roster) throwIpcError('PRECONDITION_FAILED', 'Plugin installation roster is unavailable');
      const ledger = new PluginMarketLedger(runtime.root('plugin-market', 'ledger.v1.json'));
      const { record, installed } = selectMarketRemoval(ledger, roster, requireString(pluginId, 'pluginId'), confirmed);
      if (!installed) throwIpcError('NOT_FOUND', 'The market Plugin is not installed');
      await runtime.uninstall(installedGhostStoragePart(installed), confirmed.approval, () => {
        check();
        assertConfirmedGhostUninstallOwner(confirmed);
      }, confirmed.fingerprint, (lockedCheck, remove) =>
        ledger.removeWithInstallation(record, runtime.ownerId, lockedCheck, remove));
      return { ok: true };
    },
    addSource(payload: unknown) {
      return changeSources(sources => sources.addSource(marketSourceSelection(payload)));
    },
    refreshSource(name: unknown) {
      return changeSources(sources => sources.refreshSource(requireString(name, 'name')));
    },
    removeSource(name: unknown) {
      return changeSources(sources => sources.removeSource(requireString(name, 'name')));
    },
    recoveryStatus: () => recoveryStatus(capture()),
    async retryLegacyRecovery() {
      const scope = capture();
      const initial = recoveryStatus(scope);
      if (!initial.canRetry || initial.deferredReason === 'legacy-discovery-incomplete') return initial;
      if (scope.owner.mode !== 'cloud' || !scope.owner.dataOwnerId) return initial;
      const owner: string = scope.owner.dataOwnerId;
      const release = runtime.acquireMutationLease(scope.owner);
      const deps = scopedPluginMigrationDeps(runtime.profileDir, scope.check);
      const sources = listLegacyGhostPluginSources(owner, runtime.profileDir);
      const seedIds = () => [...listBuiltinSeedIds(env.seedRoots()), ...readBuiltinSeededIds(runtime.root('cindy-brain'))];
      const ids = [...new Set([...sources.map(source => source.id), ...seedIds()])].sort();
      const stopped = new Set<string>();
      async function recover() {
        scope.check();
        const status = recoveryStatus(scope);
        if (!status.canRetry || status.deferredReason === 'legacy-discovery-incomplete') return status;
        if (JSON.stringify(sources) !== JSON.stringify(listLegacyGhostPluginSources(owner, runtime.profileDir)) ||
            seedIds().some(id => !ids.includes(id))) throwIpcError('PRECONDITION_FAILED', 'Plugin recovery targets changed');
        const excluded = new Set(listLegacyGhostTombstoneRoots(owner, runtime.profileDir).flatMap(root => readBuiltinTombstones(root)));
        const commands = listEligibleBuiltinCommands(env.seedRoots(), env.provisionIdentity(), excluded, env.log);
        for (const source of sources) {
          const installed = runtime.manager.findInstalledInstance(source.id);
          if (installed && installed.dir === source.dir) {
            stopped.add(source.id);
            await runtime.builtinChanges.stop(source.id);
            scope.check();
          }
        }
        const result = await recoverLegacyGhostPlugins({ mode: 'cloud', user: { id: owner }, dataOwnerId: owner }, deps, {
          shouldAbort() { scope.check(); return false; }, reservedCommands: new Set(commands), rejectReservedIds: env.packaged,
        });
        scope.check();
        await settleRecoveredPlugins(owner, result, runtime.manager, deps, scope.check);
        if ((result.moved || result.provisioningStateMoved || result.recoveredIds?.length) &&
            result.deferredReason !== 'concurrent-live-instances') {
          await runtime.manager.runExclusiveMutation(mutation => provision(mutation, scope.check));
        }
        return recoveryStatus(scope);
      }
      const locked = (i: number): Promise<typeof initial> => i === ids.length ? recover() : withGhostInstallLock(ids[i]!, () => locked(i + 1));
      try { return await locked(0); }
      finally {
        for (const id of stopped) {
          const ghost = runtime.manager.findInstalledInstance(id);
          if (ghost) runtime.builtinChanges.resume(ghost);
        }
        release();
        if (runtime.current()) await runtime.reconcile();
      }
    },
  };
}
