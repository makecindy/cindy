import { mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PluginObjectUrlOptions } from '@cindy/plugin-protocol';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { isTrustedBuiltinSeedSource, readBuiltinSeededIds, readBuiltinSeedVersion, readBuiltinTombstones, seedIsNewerThanStore } from '../../../../desktop/src/main/cindy-brain/builtinGhostProvisioner.js';
import { isRetainedSeedMarketTarget } from '../../../../desktop/src/main/cindy-brain/builtinSeedStoreInstall.js';
import { ghostBrokerRedirectPortInstallError } from '../../../../desktop/src/main/cindy-brain/ghostBrokerRedirectPort.js';
import { bindPendingMarketRecordToInspectedPackage } from '../../../../desktop/src/main/cindy-brain/ghostFirstPartyFacts.js';
import { authorizeGhostTokenBroker } from '../../../../desktop/src/main/cindy-brain/ghostFirstPartyPrivilege.js';
import { revokeForgeInstallAutoConsent } from '../../../../desktop/src/main/cindy-brain/ghostInstallAutoConsent.js';
import { verifyGhostPackageApproval } from '../../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { withGhostInstallLock } from '../../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { installApprovedGhostPackage } from '../../../../desktop/src/main/cindy-brain/ghostPackageInstallCore.js';
import { recordGhostAdded } from '../../../../desktop/src/main/cindy-brain/ghostRecommendationStore.js';
import { ghostTokenBrokerInstallError } from '../../../../desktop/src/main/cindy-brain/ghostTokenBrokerInstallError.js';
import { countRunningPluginEngineTurns, onPluginEngineTurnIdle } from '../../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { inspectMarketCommit } from '../../../../desktop/src/main/cindy-brain/pluginSourceReplacementCore.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { PluginMarketApi, type Fetcher } from '../../../../desktop/src/main/plugin-market/api.js';
import { PluginMarketBackgroundSyncScheduler, type PluginMarketRetryTrigger } from '../../../../desktop/src/main/plugin-market/backgroundSyncScheduler.js';
import { downloadVerifiedPluginObject } from '../../../../desktop/src/main/plugin-market/downloadVerifiedPluginCore.js';
import { PluginMarketLedger } from '../../../../desktop/src/main/plugin-market/ledger.js';
import type { PluginMarketRateLimitEvent } from '../../../../desktop/src/main/plugin-market/rateLimit.js';
import type { PluginUpdateAttentionHold } from '../../../../desktop/src/shared/pluginUpdateAttention.js';
import { PluginMarketService, type PluginMarketSnapshotOptions } from '../../../../desktop/src/main/plugin-market/service.js';
import type { PluginMarketServicePorts } from '../../../../desktop/src/main/plugin-market/servicePorts.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import {
  ghostInstallApprovalToken,
  ghostNetworkAuthorizationWithinCap,
  ghostNodeSecretAuthorizationWithinCap,
  ghostSettingsUiWithinCap,
  ghostSetupAuthorizationWithinCap,
  ghostSubscribeAuthorizationWithinCap,
  ghostToolParametersWithinCap,
  ghostUnknownV3FieldsWithinCap,
  unreviewedGhostPermissionItems,
} from '../../../../desktop/src/shared/ghost.js';
import {
  blockedInstanceRegistryMarketError,
  createPluginLogicalIdentity,
  findInstalledGhostByIdentity,
  hasDeliveryNamespace,
  installedGhostPhysicalRelId,
  installedGhostStoragePart,
  organizationMarketPlacementError,
  pluginStoragePart,
} from '../../../../desktop/src/shared/pluginIdentity.js';
import type { PluginMarketSnapshot, PluginRemovalUserNotice } from '../../../../desktop/src/shared/pluginMarket.js';
import { LEGACY_SIMULATOR_ID, validSimulatorMigration } from '../../../../desktop/src/shared/simulatorIdentityMigration.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { hostOutbound } from '../../outbound.mjs';
import { marketSeedRoots } from '../../plugins-installed.js';
import { throwHostPluginInstallError } from '../../plugins/remote-mutation-errors.js';
import { projectGhostRoster } from '../../plugins/roster-changed.js';
import type { createHostPluginRuntime } from '../../plugins/runtime.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import {
  createHostMarketIdleUpgradeGate,
  type HostMarketIdleUpgradePorts,
  type HostMarketSystemIdleSample,
} from './marketIdleUpgradeCore.js';
import { createMarketRemovalFeed, createMarketRemovalOwner, type MarketRemovalPorts } from './marketRemovalOwner.js';

type FullRuntime = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type Runtime = Pick<FullRuntime,
  'manager' | 'root' | 'ownerId' | 'current' | 'profileDir' | 'isAvailableForSessionReadOnly' | 'uninstall'> & {
  readonly acquireMutationLease?: FullRuntime['acquireMutationLease'];
  readonly updateLocalPackage?: FullRuntime['updateLocalPackage'];
  readonly isPluginBusy?: FullRuntime['isPluginBusy'];
  readonly readPluginLastActivityAt?: FullRuntime['readPluginLastActivityAt'];
  readonly readPluginLastAutonomousActivityAt?: FullRuntime['readPluginLastAutonomousActivityAt'];
  readonly reconcileAfterMarketChange?: FullRuntime['reconcileAfterMarketChange'];
  readonly onPluginMarketRouteRemoved?: FullRuntime['onPluginMarketRouteRemoved'];
  readonly onResumeAfterDesktop?: FullRuntime['onResumeAfterDesktop'];
  readonly publish?: FullRuntime['publish'];
  readonly identity?: FullRuntime['identity'];
};
type Lease = NonNullable<ReturnType<MarketRemovalPorts['admission']>>;
type DesktopEffects = NonNullable<PluginMarketServicePorts['desktopEffects']>;

export type HostMarketSyncOutcome = 'completed' | 'deferred' | 'failed';

export function hostMarketSyncOutcome(
  snapshot: PluginMarketSnapshot,
  reconciliationOutcome: 'completed' | 'failed' = 'completed',
): HostMarketSyncOutcome {
  const organizationRetryable =
    Boolean(snapshot.organizationAccessError)
    && snapshot.organizationAccessError !== 'PLUGIN_NAMESPACE_CLIENT_REQUIRED';
  if (
    (snapshot.unavailableReason === null || snapshot.unavailableReason === 'not-configured')
    && reconciliationOutcome === 'completed'
    && !organizationRetryable
  ) {
    return 'completed';
  }
  if (
    snapshot.unavailableReason === 'session-switching'
    || snapshot.unavailableReason === 'authentication-required'
  ) {
    return 'deferred';
  }
  return 'failed';
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Market removal reconciliation unavailable');
}

function unsupportedDesktopEffect(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Desktop-only market effect is unavailable in Host removal reconciliation');
}

export function createHostMarketRemovalEffects(ports: {
  runtime: Runtime;
  ledger?: PluginMarketLedger;
  readWriteAssert(): (() => void) | null;
  assertDeliveryCurrent(): void;
  tempRoot?: () => string;
  urlOptions?: () => PluginObjectUrlOptions | undefined;
  downloadFetch?: typeof fetch;
  onRosterRepublished?: () => void;
}): DesktopEffects {
  const { runtime } = ports;
  const isBusy = (id: string): boolean => runtime.isPluginBusy?.(id) ?? (countRunningPluginEngineTurns(id) > 0);
  const resolveTempRoot = () => {
    const dir = ports.tempRoot?.() ?? path.join(realpathSync.native(tmpdir()), 'cindy-host-market-sync');
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  return {
    async uninstallGhostAndCleanup(id, options, track) {
      const checkWrite = ports.readWriteAssert() ?? unavailable();
      checkWrite();
      if (!track || !options?.skipMarketLedger || !options.confirmed || options.confirmed.physicalId !== id) {
        unavailable();
      }
      const confirmed = options.confirmed;
      const roster = runtime.manager.readUninstallRoster();
      if (!roster) unavailable();
      const target = roster.find(item => installedGhostPhysicalRelId(item) === id);
      if (!target || target.manifest.version !== confirmed.version || ghostInstallApprovalToken(target.approval) !== confirmed.approval) {
        throwIpcError('PRECONDITION_FAILED', 'Confirmed server-removal target changed');
      }
      await runtime.uninstall(
        installedGhostStoragePart(target),
        confirmed.approval,
        () => {
          checkWrite();
          options.assertCurrent?.();
        },
        confirmed.fingerprint,
        (_lockedCheck, remove) => track(remove),
      );
    },
    isBuiltinGhostRemovedByUser(ghostId) {
      try {
        return readBuiltinTombstones(runtime.root('cindy-brain')).includes(ghostId);
      } catch {
        return false;
      }
    },
    republishGhostRoster() {
      ports.assertDeliveryCurrent();
      runtime.manager.notifyRosterChanged();
      ports.onRosterRepublished?.();
    },
    async refreshPluginUsageBindings() {},
    confirmLegacyLibraryReattach: unsupportedDesktopEffect,
    hasAdditionalGhostActivity: isBusy,
    hasPendingGhostCalls: isBusy,
    hasRunningGhostCindyWork: isBusy,
    hasRunningGhostErrand: isBusy,
    async installOrUpdateMarketGhostPackage(cindyFilePath, expected) {
      if (expected.consent.mode === 'confirmed' && expected.consent.grantForgeAlwaysAllow) {
        throwIpcError('PRECONDITION_FAILED', 'Unexpected Forge auto-consent grant');
      }
      const runLocked = async () => {
        const checkWrite = ports.readWriteAssert() ?? unavailable();
        const checkAll = () => {
          checkWrite();
          expected.assertCurrent?.();
        };
        checkAll();
        const registryError = blockedInstanceRegistryMarketError(runtime.manager.isInstanceRegistryBlocked());
        if (registryError) throwIpcError('PRECONDITION_FAILED', registryError);
        const manifestSource = expected.pendingMarketRecord?.source === 'market' ? 'stored-release' as const : undefined;
        const inspected = await runtime.manager.inspect(cindyFilePath, manifestSource);
        if ('rejection' in inspected) throwHostPluginInstallError(inspected.rejection);
        checkAll();
        const commitEvidence = inspectMarketCommit(inspected, expected);
        const trustOverride =
          expected.officialCindyGithub === true && expected.ghostId === 'cindy-github' && expected.namespace == null
            ? 'cindy-official' as const
            : undefined;
        if (!runtime.isAvailableForSessionReadOnly(expected.ghostId)) {
          throwIpcError('PERMISSION_DENIED', 'Plugin is unavailable for the active session');
        }
        const marketNamespace: string | null = hasDeliveryNamespace(expected) ? expected.namespace : null;
        const installIdentity = createPluginLogicalIdentity(marketNamespace, expected.ghostId);
        const allInstalled = runtime.manager.listReadOnly();
        const directInstalled = findInstalledGhostByIdentity(allInstalled, installIdentity);
        const previousRelId = expected.simulatorPreviousRelId;
        if (previousRelId !== undefined && (!validSimulatorMigration(previousRelId, expected.ghostId, marketNamespace) ||
            expected.pendingMarketRecord?.scope !== 'public' || !expected.pluginId || expected.sourceChanged || directInstalled ||
            expected.simulatorMarketRelease?.pluginId !== expected.pluginId)) {
          throwIpcError('PRECONDITION_FAILED', 'Simulator migration target changed');
        }
        const installed = previousRelId
          ? allInstalled.find(ghost => installedGhostPhysicalRelId(ghost) === previousRelId && ghost.namespace == null)
          : directInstalled;
        if (previousRelId && !installed) {
          throwIpcError('PRECONDITION_FAILED', 'Simulator migration source disappeared');
        }
        const placementError = organizationMarketPlacementError({
          scope: expected.pendingMarketRecord?.scope ?? null,
          requestedNamespace: marketNamespace,
          installedRelId: installed ? installedGhostPhysicalRelId(installed) : null,
        });
        if (placementError) throwIpcError('PRECONDITION_FAILED', placementError);
        if (expected.manifestCap) {
          const undeclared = unreviewedGhostPermissionItems(expected.manifestCap, undefined, inspected.canonicalManifest);
          if (
            undeclared.length > 0 ||
            !ghostNetworkAuthorizationWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
            !ghostNodeSecretAuthorizationWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
            !ghostSetupAuthorizationWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
            !ghostSettingsUiWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
            !ghostSubscribeAuthorizationWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
            !ghostToolParametersWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
            !ghostUnknownV3FieldsWithinCap(expected.manifestCap, inspected.canonicalManifest)
          ) {
            throwIpcError('GHOST_FILE_INVALID', 'Downloaded Plugin package capabilities exceed the market manifest');
          }
        }
        const invalidBrokerPort = ghostBrokerRedirectPortInstallError(inspected.canonicalManifest);
        if (invalidBrokerPort) throwIpcError(invalidBrokerPort.code, invalidBrokerPort.reason);
        const brokerSlugs = (inspected.canonicalManifest.network?.secrets ?? [])
          .map(secret => secret.oauth?.tokenBroker)
          .filter((slug): slug is string => slug !== undefined);
        if (brokerSlugs.length > 0) {
          if (!runtime.identity) unavailable();
          const facts = runtime.identity.loadFirstPartyFacts(expected.ghostId, 'install', {
            namespace: marketNamespace,
            legacyFirstPartyEligible: !expected.sourceChanged && installed != null &&
              runtime.manager.readLegacyFirstPartyEligible(installedGhostStoragePart(installed)),
            ...(expected.pendingMarketRecord !== undefined
              ? {
                  marketRecord: bindPendingMarketRecordToInspectedPackage(
                    expected.pendingMarketRecord,
                    inspected.packageSha256,
                  ),
                }
              : {}),
          });
          if (brokerSlugs.some(slug => !authorizeGhostTokenBroker(expected.ghostId, facts, slug))) {
            const brokerError = ghostTokenBrokerInstallError();
            throwIpcError(brokerError.code, brokerError.reason);
          }
        }
        verifyGhostPackageApproval(expected.consent, installed, inspected.manifest, inspected.packageSha256);

        if (!installed) {
          if (!runtime.acquireMutationLease) unavailable();
          const session = getActiveAppSession();
          const release = runtime.acquireMutationLease(session);
          try {
            const installedGhost = await installApprovedGhostPackage(runtime.manager, cindyFilePath, {
              ghostId: expected.ghostId,
              namespace: marketNamespace,
              enable: true,
              registrySource: 'market',
              ...(expected.pluginId ? { pluginId: expected.pluginId } : {}),
              ...(expected.reclaimLegacyBareInstance ? { reclaimLegacyBareInstance: true } : {}),
              expectedPackageSha256: inspected.packageSha256,
              manifestSource,
              ...(trustOverride ? { trustOverride } : {}),
              consent: { decision: expected.consent, manifest: inspected.manifest },
              beforePackagePlacement: () => {
                checkAll();
                expected.beforeCommitInLock?.();
              },
              assertMutationCurrent: checkAll,
              notify: false,
            }, {
              reject: throwHostPluginInstallError,
              committed(ghost) {
                try { recordGhostAdded(installedGhostStoragePart(ghost)); } catch {}
              },
            });
            const storagePart = installedGhostStoragePart(installedGhost);
            const logicalPart = pluginStoragePart({ namespace: installedGhost.namespace ?? null, ghostId: installedGhost.manifest.id });
            try {
              await revokeForgeInstallAutoConsent(storagePart, checkAll);
              if (logicalPart !== storagePart) await revokeForgeInstallAutoConsent(logicalPart, checkAll);
            } catch {}
            await expected.afterCommitInLock?.(installedGhost, commitEvidence);
            await runtime.reconcileAfterMarketChange?.().catch(() => undefined);
            runtime.publish?.('ghosts:changed', { ghosts: projectGhostRoster(runtime.manager.listReadOnly()) });
            return installedGhost;
          } finally {
            release();
          }
        }

        if (!runtime.updateLocalPackage) unavailable();
        if (!expected.expectedInstalledApproval) {
          throwIpcError('PRECONDITION_FAILED', 'Plugin approval state was not bound to the market update');
        }
        const retainedMarketRecord = expected.pendingMarketRecord?.source === 'market' &&
          installed.namespaceState === 'unconfirmed' && typeof marketNamespace === 'string'
          ? ports.ledger?.installationForAuthorization({ ghostId: expected.ghostId, namespace: marketNamespace }) ?? null
          : null;
        const seedRoots = [...marketSeedRoots(runtime.manager)];
        const recoverySource = retainedMarketRecord &&
          retainedMarketRecord.pluginId === expected.pluginId && !expected.sourceChanged &&
          isRetainedSeedMarketTarget(installed, retainedMarketRecord, runtime.manager) &&
          (() => {
            try {
              if (!readBuiltinSeededIds(runtime.root('cindy-brain')).includes(expected.ghostId)) return false;
            } catch {
              return false;
            }
            const seed = readBuiltinSeedVersion(seedRoots, expected.ghostId);
            return seed === null || !seedIsNewerThanStore(seed, expected.version);
          })()
          ? seedRoots.map(root => path.join(root, expected.ghostId))
            .find(source => isTrustedBuiltinSeedSource(seedRoots, expected.ghostId, source))
          : undefined;
        const seededMarketRecovery = recoverySource && expected.pluginId
          ? { pluginId: expected.pluginId, sourceDir: recoverySource }
          : undefined;
        expected.beforeCommitInLock?.();
        let updatedGhost = await runtime.updateLocalPackage(
          cindyFilePath,
          installed,
          inspected,
          expected.consent,
          checkAll,
          {
            assertMutationCurrent: checkAll,
            manifestSource,
            market: {
              sourceChanged: Boolean(expected.sourceChanged),
              trustOverride,
              seededMarketRecovery,
              ...(previousRelId && expected.simulatorMarketRelease
                ? {
                    simulator: { previousRelId, previousPackageSha256: expected.simulatorMarketRelease.previousPackageSha256 },
                    simulatorRelease: expected.simulatorMarketRelease,
                  }
                : {}),
              beforeRuntimeStop: expected.beforeRuntimeStopInLock,
              beforeCommit: expected.beforeRuntimeStopInLock,
              onPackagePlaced: expected.onPackagePlacedInLock,
            },
          },
        );
        await expected.afterCommitInLock?.(updatedGhost, commitEvidence);
        if (updatedGhost.namespaceState === 'unconfirmed') {
          checkAll();
          updatedGhost = await runtime.manager.confirmUpdatedInstanceNamespace(
            updatedGhost,
            expected.sourceChanged && expected.pendingMarketRecord?.source === 'market' ? expected.pluginId : undefined,
          );
        }
        runtime.publish?.('ghosts:changed', { ghosts: projectGhostRoster(runtime.manager.listReadOnly()) });
        return updatedGhost;
      };
      return withGhostInstallLock(expected.ghostId, () =>
        expected.simulatorPreviousRelId
          ? withGhostInstallLock(LEGACY_SIMULATOR_ID, runLocked)
          : runLocked(),
      );
    },
    packCustomMarketPlugin: unsupportedDesktopEffect,
    commitCustomMarketPlugin: unsupportedDesktopEffect,
    tempRoot: resolveTempRoot,
    selectDirectory: unsupportedDesktopEffect,
    async downloadVerifiedPlugin(url, expected, destPath, progress) {
      const checkWrite = ports.readWriteAssert() ?? unavailable();
      checkWrite();
      const fetcher = ports.downloadFetch ?? ((target: string, init?: RequestInit) =>
        hostOutbound.outboundFetch(target, { ...init, credentials: 'omit', redirect: 'error' }, checkWrite));
      await downloadVerifiedPluginObject(
        url,
        expected,
        destPath,
        ports.urlOptions?.(),
        progress,
        async (target, init) => {
          checkWrite();
          const response = await fetcher(target, init);
          try {
            checkWrite();
            return { response };
          } catch (error) {
            void response.body?.cancel().catch(() => {});
            throw error;
          }
        },
        { assertBeforeWrite: checkWrite, onPublished() {} },
      );
    },
    capturePluginUsageOperationReporter: () => undefined,
  };
}

export interface HostMarketRemovalRuntimePorts {
  runtime: Runtime;
  ledger: PluginMarketLedger;
  owner: HostIpcOwnerStamp;
  endpoint(): string;
  version(): string;
  locale(): string;
  fetcher: Fetcher;
  authState(): ReturnType<PluginMarketServicePorts['getAuthState']>;
  accessToken(): string | null;
  assertDeliveryCurrent(): void;
  assertWritable(): void;
  isWriteHeld?: () => boolean;
  captureWriteCheck?: () => { check(): void; release(): void; wasHoldChanged?: () => boolean };
  idleUpgrade?: HostMarketIdleUpgradePorts;
  tempRoot?: () => string;
  urlOptions?: () => PluginObjectUrlOptions | undefined;
  downloadFetch?: typeof fetch;
  withWriteLock?: <T>(task: () => Promise<T>) => Promise<T>;
  onRemovalNoticeAvailable?: () => void;
  onUpdateConsentHoldsChanged?: () => void;
  onRosterRepublished?: () => void;
}

export function createHostMarketRemovalRuntime(ports: HostMarketRemovalRuntimePorts) {
  const { runtime, ledger, owner } = ports;
  let closed = false;
  let activeWriteAssert: (() => void) | null = null;
  let activeScopeHoldInterrupted: (() => boolean) | null = null;
  let localQueue = Promise.resolve();
  let scheduler: PluginMarketBackgroundSyncScheduler | null = null;
  let pendingResumeSync = false;
  let lastSyncConfig: { scopeKey: string; legacyCatalog: boolean } | null = null;
  let resumeInFlight: Promise<Awaited<ReturnType<typeof reconcileServerRemovals>> | null> | null = null;

  function runSerialized<T>(task: () => Promise<T>): Promise<T> {
    if (ports.withWriteLock) return ports.withWriteLock(task);
    const next = localQueue.then(task);
    localQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  const assertLiveDelivery = () => {
    if (closed) unavailable();
    ports.assertDeliveryCurrent();
  };

  function isOwnerCurrent(): boolean {
    if (closed) return false;
    try {
      assertLiveDelivery();
      const session = getActiveAppSession();
      return session.dataOwnerId === owner.dataOwnerId && session.generation === owner.ownerGeneration;
    } catch {
      return false;
    }
  }

  function isWriteCurrentlyHeld(): boolean {
    return Boolean(ports.isWriteHeld?.() || activeScopeHoldInterrupted?.());
  }

  async function runWithWriteScope<T>(
    task: () => Promise<T>,
    options: { beforeWrite?: () => void; deferIfHeld?: boolean } = {},
  ): Promise<{ held: true } | { held: false; value: T }> {
    return runSerialized(async () => {
      if (closed) unavailable();
      if (ports.isWriteHeld?.()) {
        pendingResumeSync = true;
        if (options.deferIfHeld) return { held: true };
        unavailable();
      }
      const captured = ports.captureWriteCheck?.();
      let scopeHoldInterrupted = false;
      const noteHoldIfChanged = () => {
        if (ports.isWriteHeld?.() || captured?.wasHoldChanged?.()) {
          scopeHoldInterrupted = true;
          pendingResumeSync = true;
          return true;
        }
        return false;
      };
      const checkWrite = () => {
        assertLiveDelivery();
        if (noteHoldIfChanged()) unavailable();
        try {
          captured?.check();
          ports.assertWritable();
        } catch (error) {
          noteHoldIfChanged();
          throw error;
        }
        options.beforeWrite?.();
        const session = getActiveAppSession();
        if (session.dataOwnerId !== owner.dataOwnerId || session.generation !== owner.ownerGeneration) unavailable();
      };
      const previous = activeWriteAssert;
      const previousHoldReader = activeScopeHoldInterrupted;
      activeWriteAssert = checkWrite;
      activeScopeHoldInterrupted = () => scopeHoldInterrupted || Boolean(captured?.wasHoldChanged?.());
      try {
        checkWrite();
        const value = await task();
        return { held: false, value };
      } catch (error) {
        noteHoldIfChanged();
        throw error;
      } finally {
        activeWriteAssert = previous;
        activeScopeHoldInterrupted = previousHoldReader;
        captured?.release();
        signalIfPending();
      }
    });
  }

  const effects = createHostMarketRemovalEffects({
    runtime,
    ledger,
    readWriteAssert: () => activeWriteAssert,
    assertDeliveryCurrent: assertLiveDelivery,
    tempRoot: ports.tempRoot,
    urlOptions: ports.urlOptions,
    downloadFetch: ports.downloadFetch,
    onRosterRepublished: ports.onRosterRepublished,
  });

  const api = new PluginMarketApi(
    ports.fetcher,
    ports.version,
    ports.endpoint,
    Date.now,
    undefined,
    ports.urlOptions,
  );
  const service = new PluginMarketService(api, ledger, undefined, undefined, {
    endpoint: ports.endpoint,
    getAuthState: ports.authState,
    getAccessToken: ports.accessToken,
    locale: () => ports.locale() as ReturnType<PluginMarketServicePorts['locale']>,
    getGhostManager: () => runtime.manager,
    readInitializedGhostUninstallRoster: () => runtime.manager.readUninstallRoster(),
    isGhostAvailableForActiveSession: id => runtime.isAvailableForSessionReadOnly(id),
    builtinSeedYieldsToStoreVersion(id, storeVersion) {
      try {
        if (!readBuiltinSeededIds(runtime.root('cindy-brain')).includes(id)) return false;
      } catch {
        return false;
      }
      const seed = readBuiltinSeedVersion([...marketSeedRoots(runtime.manager)], id);
      return seed === null || !seedIsNewerThanStore(seed, storeVersion);
    },
    defaultInstallSubject(session) {
      assertLiveDelivery();
      if (session.dataOwnerId !== owner.dataOwnerId || session.generation !== owner.ownerGeneration) unavailable();
      return owner.dataOwnerId!;
    },
    desktopEffects: effects,
  });

  const idleGate = createHostMarketIdleUpgradeGate({
    ports: ports.idleUpgrade,
    readRuntimeLastActivityAt: runtime.readPluginLastActivityAt,
    readRuntimeLastAutonomousActivityAt: runtime.readPluginLastAutonomousActivityAt,
    isClosed: () => closed,
    isOwnerCurrent,
    isWriteHeld: isWriteCurrentlyHeld,
    async runDrain(drain) {
      if (closed) return;
      try {
        await runWithWriteScope(drain, { deferIfHeld: true });
      } catch {
        if (ports.isWriteHeld?.()) pendingResumeSync = true;
      }
    },
  });
  service.configureIdleUpgradeGate(idleGate.config);
  service.setConsentHoldsChangedListener(() => {
    if (!closed) ports.onUpdateConsentHoldsChanged?.();
  });

  function signalIfPending(): void {
    try {
      assertLiveDelivery();
      if (service.hasPendingRemovalNotice()) ports.onRemovalNoticeAvailable?.();
    } catch {}
  }

  async function reconcileServerRemovals(options: {
    trigger?: PluginMarketSnapshotOptions['trigger'];
    legacyCatalog?: boolean;
    onRateLimited?: (info: PluginMarketRateLimitEvent) => void;
    beforeSnapshot?: () => void;
  } = {}) {
    let reconciliationOutcome: 'completed' | 'failed' = 'completed';
    const scoped = await runWithWriteScope(async () => {
      const snapshot = await service.snapshot({
        legacyCatalog: options.legacyCatalog ?? true,
        trigger: options.trigger ?? 'background',
        onDefaultReconciliationOutcome: (outcome) => {
          reconciliationOutcome = outcome;
        },
        onRateLimited: options.onRateLimited,
        onConsentHoldsChanged: () => {
          if (!closed) ports.onUpdateConsentHoldsChanged?.();
        },
      });
      assertLiveDelivery();
      const outcome = hostMarketSyncOutcome(snapshot, reconciliationOutcome);
      if (outcome === 'completed' && !isWriteCurrentlyHeld()) {
        pendingResumeSync = false;
      } else if (isWriteCurrentlyHeld()) {
        pendingResumeSync = true;
      }
      return {
        outcome,
        snapshot,
        hasPendingRemovalNotice: service.hasPendingRemovalNotice(),
      };
    }, { beforeWrite: options.beforeSnapshot });
    if (scoped.held) unavailable();
    return scoped.value;
  }

  function consumeRemovalNotice(assertWritable: () => void, assertDelivery: () => void): Promise<PluginRemovalUserNotice | null> {
    return runSerialized(async () => {
      assertLiveDelivery();
      assertWritable();
      const notice = service.consumeRemovalNotice();
      assertDelivery();
      return notice;
    });
  }

  async function runScheduledSync(trigger: PluginMarketRetryTrigger, scopeKey: string, legacyCatalog: boolean) {
    if (closed) return null;
    if (ports.isWriteHeld?.()) {
      pendingResumeSync = true;
      return null;
    }
    const rateLimit: { event: PluginMarketRateLimitEvent | null } = { event: null };
    try {
      const result = await reconcileServerRemovals({
        trigger,
        legacyCatalog,
        onRateLimited: info => { rateLimit.event = info; },
      });
      if (closed) return result;
      if (result.outcome === 'completed') {
        scheduler?.recordSyncCompleted(scopeKey);
      } else if (result.outcome === 'failed' && rateLimit.event) {
        scheduler?.scheduleRateLimitRetry(scopeKey, rateLimit.event.retryAt, trigger, {
          suppressedByCooldown: rateLimit.event.suppressedByCooldown,
        });
      } else if (result.outcome === 'failed') {
        scheduler?.recordSyncNonRateLimitOutcome(scopeKey);
      }
      return result;
    } catch {
      if (ports.isWriteHeld?.()) {
        pendingResumeSync = true;
      } else if (!closed) {
        scheduler?.recordSyncNonRateLimitOutcome(scopeKey);
      }
      return null;
    }
  }

  function onWriteAuthorityResumed() {
    if (closed) return Promise.resolve(null);
    signalIfPending();
    if (resumeInFlight) return resumeInFlight;
    if (ports.isWriteHeld?.()) return Promise.resolve(null);
    if (!pendingResumeSync) {
      if (service.pendingIdleUpgradeCount() > 0) {
        void service.runIdleUpgradeCheck().catch(() => {});
      }
      return Promise.resolve(null);
    }
    pendingResumeSync = false;
    const scopeKey = lastSyncConfig?.scopeKey ?? `${owner.dataOwnerId}:${owner.ownerGeneration}`;
    const legacyCatalog = lastSyncConfig?.legacyCatalog ?? false;
    const running = runScheduledSync('resume', scopeKey, legacyCatalog).finally(() => {
      if (resumeInFlight === running) resumeInFlight = null;
    });
    resumeInFlight = running;
    return running;
  }

  const unsubscribeMarketRouteRemoval = runtime.onPluginMarketRouteRemoved?.(runtimeId => {
    if (isOwnerCurrent()) service.clearUninstalledPluginAttention(runtimeId, getActiveAppSession());
  });
  const unsubscribeResume = runtime.onResumeAfterDesktop?.(() => {
    void onWriteAuthorityResumed().catch(() => {});
  });
  const unsubscribeIdle = onPluginEngineTurnIdle((runtimeId) => {
    if (closed || ports.isWriteHeld?.()) return;
    service.notifyPluginEngineIdle(runtimeId);
  });

  function startBackgroundSync(options: {
    scopeKey: string;
    periodicBaseMs?: number;
    periodicJitterMs?: number;
    legacyCatalog?: boolean;
    initialTrigger?: PluginMarketRetryTrigger;
  }) {
    if (closed || scheduler) return;
    const legacyCatalog = options.legacyCatalog ?? false;
    lastSyncConfig = { scopeKey: options.scopeKey, legacyCatalog };
    scheduler = new PluginMarketBackgroundSyncScheduler({
      periodicBaseMs: options.periodicBaseMs,
      periodicJitterMs: options.periodicJitterMs,
      isScopeCurrent: scope => !closed && scope === options.scopeKey && (() => {
        try { assertLiveDelivery(); return true; } catch { return false; }
      })(),
      onPeriodicSync: () => { void runScheduledSync('periodic', options.scopeKey, legacyCatalog); },
      onRetrySync: (_scope, trigger) => { void runScheduledSync(trigger, options.scopeKey, legacyCatalog); },
    });
    scheduler.onOwnerScopeChange(options.scopeKey);
    scheduler.startPeriodic();
    void runScheduledSync(options.initialTrigger ?? 'owner-ready', options.scopeKey, legacyCatalog);
  }

  function hasPendingRemovalNotice(): boolean {
    if (closed) return false;
    try {
      assertLiveDelivery();
      return service.hasPendingRemovalNotice();
    } catch {
      return false;
    }
  }

  function listAutomaticUpdateAttention(): PluginUpdateAttentionHold[] {
    if (closed) return [];
    try {
      assertLiveDelivery();
      return service.listAutomaticUpdateAttention();
    } catch {
      return [];
    }
  }

  function hasPendingResumeSync(): boolean {
    return !closed && pendingResumeSync;
  }

  function pendingIdleUpgradeCount(): number {
    return closed ? 0 : service.pendingIdleUpgradeCount();
  }

  function runIdleUpgradeCheck(): Promise<void> {
    if (closed) return Promise.resolve();
    return service.runIdleUpgradeCheck();
  }

  function notifyIdleGlobalBusyActivity(): void {
    if (closed) return;
    service.notifyIdleGlobalBusyActivity();
  }

  function notifyIdleSystemResume(): void {
    if (closed) return;
    idleGate.notifySystemResume();
    service.notifyIdleSystemResume();
  }

  function notifyIdleScreenLocked(): void {
    if (closed) return;
    idleGate.notifyScreenLocked();
    service.notifyIdleScreenLocked();
  }

  function recordSystemIdleSample(sample: HostMarketSystemIdleSample | null | undefined): void {
    if (closed) return;
    idleGate.recordSystemIdleSample(sample);
  }

  function notifyPluginEngineIdle(runtimeId: string): void {
    if (closed) return;
    service.notifyPluginEngineIdle(runtimeId);
  }

  function settleManualMarketInstall(pluginId: string, deferred: boolean, runtimeId?: string, releaseId?: string): void {
    if (closed || !isOwnerCurrent()) return;
    const completedReleaseId = releaseId ?? Object.values(ledger.read().installations)
      .find(record => record.pluginId === pluginId && record.installed)?.releaseId;
    service.settleManualMarketInstall(pluginId, deferred, runtimeId, completedReleaseId, getActiveAppSession());
  }

  function resolvePendingIdleUpgradeByRuntimeId(runtimeId: string): void {
    if (closed) return;
    service.resolvePendingIdleUpgradeByRuntimeId(runtimeId);
  }

  function close(): void {
    if (closed) return;
    closed = true;
    pendingResumeSync = false;
    idleGate.dispose();
    service.notifyIdleOwnerChanged();
    service.disposeIdleUpgradeGate();
    unsubscribeMarketRouteRemoval?.();
    unsubscribeResume?.();
    unsubscribeIdle();
    scheduler?.dispose();
    scheduler = null;
  }

  return {
    service,
    ledger,
    owner,
    withWriteLock: runSerialized,
    reconcileServerRemovals,
    consumeRemovalNotice,
    startBackgroundSync,
    onWriteAuthorityResumed,
    hasPendingRemovalNotice,
    listAutomaticUpdateAttention,
    hasPendingResumeSync,
    pendingIdleUpgradeCount,
    runIdleUpgradeCheck,
    notifyIdleGlobalBusyActivity,
    notifyIdleSystemResume,
    notifyIdleScreenLocked,
    recordSystemIdleSample,
    notifyPluginEngineIdle,
    settleManualMarketInstall,
    resolvePendingIdleUpgradeByRuntimeId,
    close,
  };
}

export interface MarketRemovalReconcilePorts {
  runtime(): Runtime | null;
  admission(): Lease | null;
  authority: HostTaskWriteAdmissionDeps;
  endpoint(): string;
  version(): string;
  locale(): string;
  fetcher: Fetcher;
  authState(): ReturnType<PluginMarketServicePorts['getAuthState']>;
  accessToken(): string | null;
  captureDocument(ctx: HostIpcHandlerContext, lease: { assertCurrent(): void }): RequestDocumentScope | null;
  publishRemovalAvailable(target: DocumentRegistration): void;
  idleUpgrade?: HostMarketIdleUpgradePorts;
  withWriteLock?: <T>(task: () => Promise<T>) => Promise<T>;
  onRosterRepublished?: () => void;
}

export function createMarketRemovalReconcileCore(ports: MarketRemovalReconcilePorts) {
  const runtime = ports.runtime() ?? unavailable();
  const lease = ports.admission() ?? unavailable();
  const db = getCurrentDbClientSnapshot() ?? unavailable();
  const owner = Object.freeze({ ...getActiveDataOwnerPushStamp() });
  if (!owner.dataOwnerId || runtime.ownerId !== owner.dataOwnerId || db.userId !== owner.dataOwnerId) {
    unavailable();
  }
  const ledger = new PluginMarketLedger(runtime.root('plugin-market', 'ledger.v1.json'));
  const retired = new AbortController();
  const feed = createMarketRemovalFeed();
  let closed = false;

  function isOwnerCurrent(): boolean {
    if (closed || retired.signal.aborted) return false;
    if (ports.runtime() !== runtime || !runtime.current() || runtime.ownerId !== owner.dataOwnerId) return false;
    if (ports.admission() !== lease || getCurrentDbClientSnapshot() !== db) return false;
    if (isAppSessionBoundaryPending() || ports.authority.isOwnerBoundaryPending()) return false;
    if (!matchesHostIpcOwnerStamp(owner, getActiveDataOwnerPushStamp()) || !matchesHostIpcOwnerStamp(owner, ports.authority.readOwnerStamp())) {
      return false;
    }
    try {
      if (realpathSync.native(getUserDataDir()) !== lease.profile || realpathSync.native(runtime.profileDir) !== lease.profile) {
        return false;
      }
      lease.assertDeliveryCurrent();
      return true;
    } catch {
      return false;
    }
  }

  function assertDeliveryCurrent(): void {
    if (!isOwnerCurrent()) unavailable();
  }

  const removalRuntime = createHostMarketRemovalRuntime({
    runtime,
    ledger,
    owner,
    endpoint: ports.endpoint,
    version: ports.version,
    locale: ports.locale,
    fetcher: ports.fetcher,
    authState: ports.authState,
    accessToken: ports.accessToken,
    assertDeliveryCurrent,
    assertWritable() {
      const admit = captureHostTaskWriteAdmission(ports.authority, { owner });
      admit();
      assertDeliveryCurrent();
      lease.assertCurrent();
    },
    idleUpgrade: ports.idleUpgrade,
    withWriteLock: ports.withWriteLock,
    onRosterRepublished: ports.onRosterRepublished,
  });

  const removalSource = {
    service: removalRuntime.service,
    ledger,
    owner,
    retired: retired.signal,
    current: isOwnerCurrent,
    onSnapshotSettled: feed.onSnapshotSettled,
  };

  const removalOwner = createMarketRemovalOwner({
    runtime: () => (isOwnerCurrent() ? removalSource : null),
    admission: () => ports.admission(),
    authority: ports.authority,
    captureDocument: ports.captureDocument,
    publish: (target) => ports.publishRemovalAvailable(target),
  });

  async function reconcileServerRemovals(options: { legacyCatalog?: boolean } = {}) {
    const admit = captureHostTaskWriteAdmission(ports.authority, { owner });
    const result = await feed.observe(
      removalRuntime.service,
      removalRuntime.reconcileServerRemovals({
        legacyCatalog: options.legacyCatalog ?? true,
        trigger: 'background',
        beforeSnapshot: () => {
          admit();
          lease.assertCurrent();
        },
      }),
    );
    return {
      snapshot: result.snapshot,
      hasPendingRemovalNotice: result.hasPendingRemovalNotice,
    };
  }

  function consumeRemovalNotice(ctx: HostIpcHandlerContext): Promise<PluginRemovalUserNotice | null> {
    return removalRuntime.withWriteLock(() => removalOwner.consumeRemovalNotice(ctx));
  }

  function subscribe(ctx: HostIpcHandlerContext) {
    return removalOwner.subscribe(ctx);
  }

  function hasPendingRemovalNotice(): boolean {
    if (!isOwnerCurrent()) return false;
    return removalRuntime.hasPendingRemovalNotice();
  }

  function close(): void {
    if (closed) return;
    closed = true;
    retired.abort();
    removalRuntime.close();
    removalOwner.close();
  }

  return {
    owner,
    ledger,
    reconcileServerRemovals,
    consumeRemovalNotice,
    subscribe,
    hasPendingRemovalNotice,
    close,
  };
}
