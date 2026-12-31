import { getGhostGithubReleaseRepository } from '@cindy/plugin-protocol';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createPluginCompletion } from '../agent/wave4/plugin43/lifecycle.js';
import { installReviewedMarketPlugin, type MarketInstallAccess } from '../plugins/market-install.js';
import { configureHostPluginSourceArchive } from '../plugins/source-archive.js';
import { bindLocalShareInstall, type LocalShareReceiver } from './plugin-local-share-install-stage5.js';
import { PluginMarketLedger } from '../../../desktop/src/main/plugin-market/ledger.js';
import { selectMarketRemoval } from '../../../desktop/src/main/plugin-market/marketRemovalCore.js';
import { marketSourceSelection, ownerMarketSources } from '../../../desktop/src/main/plugin-market/marketLifecycleCore.js';
import type { MarketSourceSelection } from '../../../desktop/src/main/host-window-adapters/marketSourcePickWindowCore.js';
import { MarketSourceStore } from '../../../desktop/src/main/plugin-market/sources/store.js';
import { withGhostInstallLock } from '../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { requireString } from '../../../desktop/src/main/utils/ipcValidate.js';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import { readConfirmedGhostUninstall, assertConfirmedGhostUninstallOwner } from '../../../desktop/src/main/cindy-brain/confirmedGhostUninstall.js';
import { installGithubPluginRelease } from '../../../desktop/src/main/cindy-brain/githubPluginInstallCore.js';
import { checkGithubPluginRelease, downloadGithubPluginRelease, installCheckedGithubPluginRelease } from '../../../desktop/src/main/cindy-brain/githubPluginRelease.js';
import { inspectLocalPluginInstall, inspectLocalPluginUpdate, selectedLocalPackage, selectedUpdateTarget, type PluginReleaseTarget } from '../../../desktop/src/main/cindy-brain/localPluginPackageCore.js';
import { installApprovedGhostPackage } from '../../../desktop/src/main/cindy-brain/ghostPackageInstallCore.js';
import { revokeForgeInstallAutoConsent } from '../../../desktop/src/main/cindy-brain/ghostInstallAutoConsent.js';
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
import { ghostInstallApprovalToken, type GhostManifest, type InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { LOCAL_PLUGIN_NAMESPACE, findInstalledGhostByInstanceId, findInstalledGhostForDeliveryTarget, installedGhostPhysicalRelId, installedGhostStoragePart, pluginStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import type { DownloadProgress } from '../../../desktop/src/shared/downloadProgress.js';
import type { GithubPluginReleaseResult } from '../../../desktop/src/shared/githubPluginRelease.js';
import type { createHostPluginRuntime } from '../plugins/runtime.js';
import { throwHostPluginInstallError } from '../plugins/remote-mutation-errors.js';

type Runtime = Awaited<ReturnType<typeof createHostPluginRuntime>>;
interface AdmissionLease {
  readonly profile: string;
  assertCurrent(): void;
  assertDeliveryCurrent?(): void;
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
  const completion = createPluginCompletion(runtime, env.log);
  const pendingGithubInstalls = new Set<string>();
  const pendingGithubUpdates = new Set<string>();
  function capture() {
    const lease = env.admission?.();
    if (!lease) throwIpcError('PRECONDITION_FAILED', 'Plugin profile handover is required');
    lease.assertCurrent();
    if (realpathSync.native(runtime.profileDir) !== lease.profile)
      throwIpcError('PRECONDITION_FAILED', 'Plugin profile changed');
    const scope = runtime.captureManagementMutation();
    const owner = runtime.captureMutationOwner();
    const db = getCurrentDbClientSnapshot();
    function deliver() {
      if (lease!.assertDeliveryCurrent) lease!.assertDeliveryCurrent();
      else lease!.assertCurrent();
      runtime.assertCurrent();
      if (getCurrentDbClientSnapshot() !== db || (db && db.userId !== runtime.ownerId))
        throwIpcError('PRECONDITION_FAILED', 'Plugin database changed');
      const active = getActiveAppSession();
      if (active.dataOwnerId !== runtime.ownerId || active.generation !== owner.generation ||
          active.mode !== owner.mode) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
    }
    function check() {
      lease!.assertCurrent();
      scope();
      deliver();
    }
    check();
    return { owner, check, deliver };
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
    if (reviewed && existing) runtime.assertRestartNotRequired(installedGhostStoragePart(existing));
    const decision = await obtainGhostInstallConsent({ mode: 'prompt', initiator: 'user', origin: 'local-file',
      prompt: share && existing ? Object.assign((request: Parameters<GhostInstallConsentPrompt>[0]) =>
        prompt({ ...request, purpose: 'share-replace' }), prompt) : prompt,
      trust: probe.trust.level, force: Boolean(reviewed),
      target: ghostInstallTargetContext(roster, probe.manifest.id, namespace, share ? existing : undefined, reviewed?.sourceChanged === true),
    }, existing, probe.manifest, expectedPackageSha256);
    check();
    if (decision.mode === 'confirmed' && decision.grantForgeAlwaysAllow) {
      throwIpcError('PRECONDITION_FAILED', 'Unexpected Forge auto-consent grant');
    }
    if (reviewed && existing) return completion.finish(context, await runtime.updateLocalPackage(file, existing, probe, decision, check,
      { reviewed, assertMutationCurrent: check, manifestSource }), false);
    const release = runtime.acquireMutationLease(owner);
    try {
      const ghost = await installApprovedGhostPackage(runtime.manager, file, {
        ghostId: probe.manifest.id, namespace, enable: selection?.enable === true, expectedPackageSha256, manifestSource,
        registrySource: share ? 'manual' : undefined, consent: { decision, manifest: probe.manifest },
        beforePackagePlacement: check, assertMutationCurrent: check, notify: false,
      }, { reject: throwHostPluginInstallError, async committed(installed, before) {
        await completion.finish(context, installed, !before, true);
      } });
      const storagePart = installedGhostStoragePart(ghost);
      const logicalPart = pluginStoragePart({ namespace: ghost.namespace ?? null, ghostId: ghost.manifest.id });
      try {
        await revokeForgeInstallAutoConsent(storagePart, check);
        if (logicalPart !== storagePart) await revokeForgeInstallAutoConsent(logicalPart, check);
      } catch { env.log.warn('plugin forge auto consent cleanup unavailable'); }
      context.deliver();
      return { ghost };
    } finally { release(); }
  }

  function changeSources<T>(run: (sources: ReturnType<typeof ownerMarketSources>) => Promise<T>, peer?: () => void) {
    const scope = capture();
    const { owner } = scope;
    const check = peer ? () => { scope.check(); peer(); } : scope.check;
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

  async function update(scope: ReturnType<typeof capture>, file: string, options: unknown,
    prompt: GhostInstallConsentPrompt, target?: PluginReleaseTarget) {
    const { check } = scope;
    const { expectedPackageSha256, selection } = selectedLocalPackage(file, options);
    const { expectedInstalledApproval, expectedInstalledInstanceId } = selectedUpdateTarget(selection);
    const { inspected, existingForUpdate: existing } = await inspectLocalPluginUpdate(inspection(check), file,
      expectedPackageSha256, expectedInstalledApproval, expectedInstalledInstanceId, target);
    check();
    const previousReceipt = target && existing.approval.state === 'approved'
      ? runtime.manager.readApprovedInstallReceipt(expectedInstalledInstanceId, existing.approval.revision)
      : null;
    const installOrigin = previousReceipt?.installOrigin === 'agent-forge' ? 'agent-forge' : undefined;
    const reviewed = runtime.localUpdateSource(existing, inspected, installOrigin);
    if (target && reviewed.sourceChanged) {
      throwIpcError('PRECONDITION_FAILED', 'GitHub release cannot replace the existing installation source');
    }
    runtime.assertRestartNotRequired(installedGhostStoragePart(existing));
    const decision = await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'user', origin: 'local-file',
      trust: inspected.trust.level, force: reviewed.sourceChanged || (selection && 'alwaysConfirm' in selection && selection.alwaysConfirm === true),
      target: ghostInstallTargetContext(runtime.manager.listReadOnly(), inspected.manifest.id, existing.namespace ?? null, existing, reviewed.sourceChanged),
    }, existing, inspected.manifest, expectedPackageSha256);
    check();
    if (decision.mode === 'confirmed' && decision.grantForgeAlwaysAllow) {
      throwIpcError('PRECONDITION_FAILED', 'Unexpected Forge auto-consent grant');
    }
    const ghost = await runtime.updateLocalPackage(file, existing, inspected, decision, check, {
      reviewed,
      assertMutationCurrent: check,
      ...(installOrigin ? { forge: { installOrigin } } : {}),
    });
    return completion.finish(scope, ghost, false);
  }

  return {
    restoreBuiltin,
    packages(create: Parameters<typeof completion.bindPackages>[0]) {
      return completion.bindPackages(create, capture);
    },
    install(file: string, options: unknown, prompt: GhostInstallConsentPrompt) {
      return install(capture(), file, options, prompt);
    },
    update(file: string, options: unknown, prompt: GhostInstallConsentPrompt) {
      return update(capture(), file, options, prompt);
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
    async githubRelease(action: 'check' | 'update', instanceId: string, expectedAssetId: number | undefined,
      prompt: GhostInstallConsentPrompt, github: {
        fetch: typeof fetch; readToken(): Promise<string | null>; publish(id: string, progress: DownloadProgress): void;
      }): Promise<GithubPluginReleaseResult> {
      const scope = capture();
      const target = runtime.manager.findInstalledInstance(instanceId)
        ?? findInstalledGhostByInstanceId(runtime.manager.listReadOnly(), instanceId);
      const repository = target && getGhostGithubReleaseRepository(target.manifest);
      if (!target || !repository || target.namespace !== LOCAL_PLUGIN_NAMESPACE ||
          target.namespaceState !== 'confirmed') {
        throwIpcError('PRECONDITION_FAILED', 'Local plugin with a GitHub release source not found');
      }
      if (action !== 'check' && action !== 'update') {
        throwIpcError('INVALID_PARAMS', 'Unknown release action');
      }
      if (action === 'update' && (typeof expectedAssetId !== 'number' ||
          !Number.isSafeInteger(expectedAssetId) || expectedAssetId <= 0)) {
        throwIpcError('INVALID_PARAMS', 'Select a checked GitHub release first');
      }
      const token = await github.readToken();
      scope.check();
      const { check, authenticated } = await checkGithubPluginRelease(
        github.fetch, token, repository, target.manifest.id, target.manifest.version,
      );
      scope.check();
      if (action === 'check' || typeof expectedAssetId !== 'number') return check;
      const instance = installedGhostStoragePart(target);
      const approval = ghostInstallApprovalToken(target.approval);
      return installCheckedGithubPluginRelease({
        check,
        expectedAssetId,
        pending: pendingGithubUpdates,
        updateKey: JSON.stringify([runtime.ownerId, scope.owner.generation, instance]),
        tempRoot: tmpdir(),
        isCurrentOwner: () => { try { scope.check(); return true; } catch { return false; } },
        emit(progress) {
          try {
            scope.check();
            github.publish(instance, progress);
          } catch {
          }
        },
        download: (file, release, callbacks) => downloadGithubPluginRelease(
          github.fetch, authenticated ? token : null, repository,
          { ...release, pluginId: target.manifest.id }, file, callbacks,
        ),
        async install(file, release) {
          const updated = await update(scope, file, {
            expectedPackageSha256: release.sha256,
            expectedInstalledApproval: approval,
            expectedInstalledInstanceId: instance,
          }, prompt, { pluginId: target.manifest.id, version: release.version, repository });
          return updated.ghost.manifest.version;
        },
      });
    },
    bindLocalShare(receiver: LocalShareReceiver, prompt: GhostInstallConsentPrompt) {
      const scope = capture();
      if (scope.owner.mode !== 'cloud') throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Sign in to install a local share');
      return bindLocalShareInstall(receiver, runtime.ownerId, scope.check, async (file, snapshot, check) =>
        install({ ...scope, check }, file, { enable: true, expectedPackageSha256: snapshot.sha256 },
          prompt, undefined, snapshot));
    },
    async installMarket(id: string, selection: unknown, prompt: GhostInstallConsentPrompt, access: MarketInstallAccess) {
      const scope = capture();
      const { owner, check } = scope;
      const dir = runtime.root('plugin-market');
      const sources = ownerMarketSources(dir, new MarketSourceStore(join(dir, 'sources.v1.json'), check), check);
      const before = new Set(runtime.manager.listReadOnly().map(installedGhostStoragePart));
      const result = await installReviewedMarketPlugin(runtime, owner, check, sources, id, selection, prompt, access, env.log);
      scope.deliver();
      if (!result.deferred) {
        const fresh = !before.has(installedGhostStoragePart(result.ghost));
        await completion.finish(scope, result.ghost, fresh, false, fresh && !access.effects);
      }
      return result;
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
    addSource(payload: unknown, peer?: () => void) {
      return changeSources(sources => sources.addSource(marketSourceSelection(payload)), peer);
    },
    async addPickedSource(selected: MarketSourceSelection) {
      const verify = () => {
        const stat = statSync(selected.path, { bigint: true, throwIfNoEntry: false });
        if (!stat?.isDirectory() || String(stat.dev) !== selected.dev || String(stat.ino) !== selected.ino)
          throwIpcError('PRECONDITION_FAILED', 'Plugin source folder changed; choose it again');
      };
      return changeSources(sources => sources.addSource({ source: selected.path }), verify);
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
