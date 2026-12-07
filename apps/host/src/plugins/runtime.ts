import { AsyncLocalStorage } from 'node:async_hooks';
import { holdError, holdRefusal, releaseFailure, type ProfileHold } from '../agent/profile-hold.js';
import { createRequire } from 'node:module';
import { setMaxListeners } from 'node:events';
import type { GhostManager, GhostUninstallStateContext } from '../../../desktop/src/main/cindy-brain/GhostManager.js';
import { createGhostUninstallDataCleanup } from '../../../desktop/src/main/cindy-brain/ghostUninstallDataCore.js';
import { GhostBrowserExtensionSlot } from '../../../desktop/src/main/cindy-brain/browserExtensionSlot.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { GhostRuntime } from '../../../desktop/src/main/cindy-brain/runtime/GhostRuntime.js';
import { GhostPipeDispatcher } from '../../../desktop/src/main/cindy-brain/pipeDispatcher.js';
import { createGhostExecutionPipe } from '../../../desktop/src/main/cindy-brain/executionPipe.js';
import { createGhostKvStore, removeGhostKvBestEffort } from '../../../desktop/src/main/cindy-brain/ghostKvStore.js';
import { createGhostPageHandler } from '../../../desktop/src/main/cindy-brain/runtime/ghostPageHandler.js';
import { handleGhostSecretsRequest } from '../../../desktop/src/main/cindy-brain/runtime/ghostSecretsEndpoint.js';
import { handleGhostModelsRequest } from '../../../desktop/src/main/cindy-brain/runtime/ghostModelsEndpoint.js';
import { handleGhostHarnessesRequest } from '../../../desktop/src/main/cindy-brain/runtime/ghostHarnessesEndpoint.js';
import { configurePluginHarnessRegistry, PLUGIN_USAGE_WORKER_FAILURE, reconcilePluginHarnesses } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { pluginEngineAccountRoot } from '../../../desktop/src/main/plugin-engine-accounts/paths.js';
import { forgetPluginEngineAccountsOfPlugin } from '../../../desktop/src/main/plugin-engine-accounts/store.js';
import { checkGhostSecret } from '../../../desktop/src/main/cindy-brain/runtime/ghostSecretCheck.js';
import { mediaTypeForLibraryPath } from '../../../desktop/src/main/cindy-brain/runtime/ghostFiles.js';
import { GhostLibrarySlot } from '../../../desktop/src/main/cindy-brain/librarySlot.js';
import { LibraryBindingStore } from '../../../desktop/src/main/cindy-brain/libraryBinding.js';
import { LibraryVault, statfsFreeBytes } from '../../../desktop/src/main/cindy-brain/libraryVault.js';
import { LibrarySqlService } from '../../../desktop/src/main/cindy-brain/librarySqlService.js';
import { LibraryStagingStore } from '../../../desktop/src/main/cindy-brain/libraryStaging.js';
import { GhostNetworkSlot } from '../../../desktop/src/main/cindy-brain/networkSlot.js';
import { GhostCardService } from '../../../desktop/src/main/cindy-brain/cardService.js';
import { MailCardService } from '../../../desktop/src/main/cindy-brain/mailCards.js';
import { sanitizeGhostCardHtml } from '../../../desktop/src/main/cindy-brain/cardSanitizer.js';
import { getGhostCard, listGhostCardsBySession, upsertGhostCard } from '../../../desktop/src/main/cindy-brain/cardStoreDb.js';
import { trackCardPrRefs } from '../../../desktop/src/main/git-context/prRefsStore.js';
import { resolveGhostFsSessionSnapshot } from '../../../desktop/src/main/maker-ipc/ghostFsSessionSnapshot.js';
import { recordGhostCallMedia } from '../../../desktop/src/main/cindy-brain/ghostMediaLedger.js';
import type { GhostGrantConfirmBridge } from '../../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.js';
import type { Session } from '@cindy/maker-core';
import { GhostFsSlot } from '../../../desktop/src/main/cindy-brain/fsSlot.js';
import { getGhostPickedDirectory } from '../../../desktop/src/main/cindy-brain/pickGrantsStore.js';
import { HostStorageService } from '../../../desktop/src/main/cindy-brain/storageService.js';
import { createHostStorageProviders } from '../../../desktop/src/main/cindy-brain/storageProviders.js';
import { GhostNotifySlot } from '../../../desktop/src/main/cindy-brain/notifySlot.js';
import { GhostBadgeSlot } from '../../../desktop/src/main/cindy-brain/badgeSlot.js';
import { forgetGhostRecentUsage } from '../../../desktop/src/main/cindy-brain/ghostRecentUsageStore.js';
import { clearGhostUnread, loadGhostUnread, markGhostUnread, readGhostUnread } from '../../../desktop/src/main/cindy-brain/ghostUnreadStore.js';
import { forgetGhostRecommendations, replaceGhostRecommendations } from '../../../desktop/src/main/cindy-brain/ghostRecommendationStore.js';
import { setPluginRuntimeProbe } from '../../../desktop/src/main/scheduler-host/webhook/pluginEvents.js';
import { getDirDepositVault, getSaveDepositVault } from '../../../desktop/src/main/cindy-brain/dirDeposit.js';
import { PluginDownloadSlot } from '../../../desktop/src/main/cindy-brain/downloadSlot.js';
import { createDownloader } from '../../../desktop/src/main/downloader/service.js';
import { createPluginFileAccessCore } from '../../../desktop/src/main/mcp-apps/pluginFileAccessCore.js';
import { GhostMutationCoordinator } from '../../../desktop/src/main/cindy-brain/ghostMutationCoordinator.js';
import { ghostDeclaresBadge, isGhostUnreadProjectable, selectRevokedGhostUnreadIds } from '../../../desktop/src/main/cindy-brain/ghostUnreadProjection.js';
import { PostUninstallSupersededError, runPostUninstallSteps, type PostUninstallStep } from './post-uninstall-cleanup.js';
import { bindAgentPluginUninstall, createAgentPluginUninstallPreparer } from '../../../desktop/src/main/cindy-brain/agentPluginUninstall.js';
import { GhostHandoffStore } from '../../../desktop/src/main/cindy-brain/handoffStore.js';
import { spawnResidentGhost } from '../../../desktop/src/main/cindy-brain/residentGhost.js';
import { setPluginEnabled } from '../../../desktop/src/main/cindy-brain/pluginEnableService.js';
import { ghostInstallApprovalToken, ghostRequiresCindyAccount, type InstalledGhost, type GhostAppContextResult } from '../../../desktop/src/shared/ghost.js';
import type { SupportedLocale } from '../../../desktop/src/shared/locale.js';
import { installedGhostStoragePart, installedGhostPhysicalRelId, findInstalledGhostByInstanceId, findInstalledGhostByIdentity, createPluginLogicalIdentity, LOCAL_PLUGIN_NAMESPACE } from '../../../desktop/src/shared/pluginIdentity.js';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getAppCapabilities } from '../../../desktop/src/main/appCapabilities.js';
import { activeOwnerScopeKey, getActiveAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated, type ActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import {
  availableGhostsIn,
  findGhostForInstanceIdIn,
  isGhostAvailableForSessionIn,
  listAvailableGhostsFrom,
  listInstalledGhostsForOwner,
} from '../../../desktop/src/main/cindy-brain/ghostAvailability.js';
import type { ApprovedPluginSkillSnapshot } from '../../../desktop/src/main/cindy-brain/ghostInstallReceipt.js';
import { createManagedSkills } from '../../../desktop/src/main/maker-host/managedSkillsCore.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createLogger, type Logger } from '../../../desktop/src/main/logger.js';
import { hostBlobStore, hostMediaIngest } from '../media-store.js';
import * as ledger from '../../../desktop/src/main/cindy-media/ledger.js';
import { createHeadlessPluginSandbox } from './chromium-sandbox.js';
import type { HostChromiumReadiness } from './chromium-readiness.js';
import {
  buildGhostHostCapabilities,
  type GhostHostCapabilitiesResult,
  type GhostHostCatalogServiceEntry,
  GHOST_FEATURE_MODELS_PUBLIC_PRICES,
} from '@cindy/plugin-protocol';
import { createHostNodeRuntimeBroker } from './node-process.js';
import { createHostPluginSecrets } from './secrets.js';
import { createHostPluginIdentity } from './identity.js';
import { createHostPluginAuthorization, type PluginAccountPorts } from './authorization.js';
import { handleGhostOauthRequest } from '../../../desktop/src/main/cindy-brain/runtime/ghostOauthEndpoint.js';
import { handleGhostConnectionsRequest } from '../../../desktop/src/main/cindy-brain/runtime/ghostConnectionsEndpoint.js';
import type { User } from '../../../desktop/src/shared/authUser.js';
import { hostOutbound } from '../outbound.mjs';
import { githubConnection } from '../../../desktop/src/main/git-context/githubConnection.js';
import { createGithubSetup, type GithubDeviceFlowResult } from '../../../desktop/src/main/git-context/githubSetup.js';
import { getSharedGhCliTokenSource } from '../../../desktop/src/main/git-context/ghCliTokenSource.js';
import type { GithubConnectionState, GithubSetupStartOptions } from '../../../desktop/src/shared/githubSetup.js';
import { prepareHostPluginAssets } from './assets.mjs';
import type { GhostNodeRuntimeBrokerDeps } from '../../../desktop/src/main/cindy-brain/nodeRuntimeBroker.js';

import { createRuntimePluginHost, setRuntimePluginDefaultsFrom, type RuntimePluginHostPorts } from '../../../desktop/src/main/cindy-brain/runtimePluginHostCore.js';
import { summarizeLegacyPluginApprovals, type LegacyPluginApprovals } from './legacy-approvals.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { withGhostInstallLock } from '../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { assertGhostEngineInterruptionConsent, verifyGhostPackageApproval, type GhostInstallConsentDecision } from '../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { classifyGhostLocalUpdateSource } from '../../../desktop/src/main/cindy-brain/ghostLocalUpdateSource.js';
import { throwHostPluginInstallError, throwHostPluginMutationError } from './remote-mutation-errors.js';
import { revealAllPluginHiddenTasks, revokePluginTaskOwnership } from '../../../desktop/src/main/maker-ipc/pluginHiddenTasks.js';
import { createSetSessionHidden } from '../../../desktop/src/main/localDb/ipc/sessionHiddenCore.js';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.js';

type InspectedPackage = Exclude<Awaited<ReturnType<GhostManager['inspect']>>, { rejection: unknown }>;
let activeRuntimeProbe: ((id: string) => boolean) | null = null;

interface PluginRuntimeOptions {
  modelRouteSources: RuntimePluginHostPorts['modelRouteSources'];
  /** Coexistence plan A: whether a Cindy desktop app running on its own uses this profile (plugin OAuth). */
  isProfileHeld?(): boolean;
  assertWritable?(): void;
  profileDir: string;
  ownerId: string;
  manager: GhostManager;
  credentials: Parameters<typeof createHostPluginSecrets>[2];
  getLoginEmail(): string | null;
  getUser?(): User | null;
  account?: PluginAccountPorts;
  confirmConnectionHost?(id: string, label: string, host: string): Promise<boolean>;
  appContext(): GhostAppContextResult;
  /** Optional Tier 0 capability builder; defaults to honest headless baseline without host tool catalog. */
  hostCapabilities?(ghost: InstalledGhost): GhostHostCapabilitiesResult;
  hostVersion?: string;
  catalogServicesForCapabilities?(): readonly GhostHostCatalogServiceEntry[];
  hasScheduler?: boolean;
  /** Whether a model registry is wired into the ghost host-tool ports. Gates
   * the 'models.publicPrices' capability bit so plugins can feature-detect
   * the model-prices channel before calling it. Accepts a lazy getter because
   * the registry catalog loads after runtime construction. */
  hasModelRegistry?: boolean | (() => boolean);
  getSession(id: string): Session | undefined;
  requestFileConfirmation: GhostGrantConfirmBridge['request'];
  publish(channel: string, payload: unknown, ownerStamp: HostIpcOwnerStamp): void;
  hostToolRequest?: GhostNodeRuntimeBrokerDeps['hostToolRequest'];
  onPluginStopped?(id: string): void;
  onTaskRevealed?(id: string, time: string, status: string): void;
  log?: Logger;
  chromium?: HostChromiumReadiness;
  chromiumExecutable?: string;
  /** Built/release paths only, never plugin-provided. */
  assets?: Awaited<ReturnType<typeof prepareHostPluginAssets>>;
}

/** Production installed-plugin execution. All persistent stores use the same
 * owner roots and records as Desktop; no installation or approval is fabricated.
 * UI and account-dependent slots are attached separately by their owning services. */
export async function createHostPluginRuntime(options: PluginRuntimeOptions) {
  const owner = activeOwnerScopeKey();
  const runtimeOwner = getActiveDataOwnerPushStamp();
  const assets = options.assets ?? await prepareHostPluginAssets();
  if (activeOwnerScopeKey() !== owner) {
    if (!options.assets) await assets.close();
    throw new Error('PLUGIN_OWNER_CHANGED');
  }
  const log = options.log ?? createLogger('host-plugins');
  const root = (...parts: string[]) => ownerScopedPath(options.profileDir, options.ownerId, ...parts);
  const mutation = new GhostMutationCoordinator();
  const handoff = new GhostHandoffStore({ root: () => root('ghost-handoff') });
  const stopSignal = new AbortController();
  const pending = new Set<Promise<unknown>>();
  const known = new Map<string, string>();
  const suspended = new Set<string>();
  const newDeliveryController = () => {
    const controller = new AbortController();
    setMaxListeners(0, controller.signal); // one listener per pending hook
    return controller;
  };
  let delivery = newDeliveryController();
  type CleanupJob = { id: string; kind: 'node' | 'library'; run(): Promise<void> };
  type Pause = { reason: ProfileHold; cleanup: Promise<CleanupJob[]>; resuming: boolean; signal: AbortSignal };
  let desktopPause: Pause | null = null;
  const unknownDelivery = {
    ok: false as const, errorCode: 'PLUGIN_DELIVERY_UNKNOWN',
    message: 'This tool call was running when the plugin paused and may have taken effect. Check the outcome before retrying.',
  };
  let closed = false;
  let closing: Promise<void> | undefined;
  let reconciliation: Promise<void> = Promise.resolve();
  let legacyApprovals: LegacyPluginApprovals | null = null;
  let installationChanges: Promise<unknown> = Promise.resolve();
  const current = () => !closed && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner;
  const assertCurrent = () => { if (!current()) throw new Error('PLUGIN_OWNER_CHANGED'); };
  const ghTokenSource = getSharedGhCliTokenSource();
  const githubSetup = createGithubSetup(() => ghTokenSource.invalidate());
  // Keep external tool admission closed while reconcile restores resident runtimes.
  let restoring: Pause | null = null;
  const uninstallRecovery = new AsyncLocalStorage<Pause>();
  const pausedReason = () => desktopPause?.reason ?? restoring?.reason;
  const profileLeaseHeld = () => options.isProfileHeld?.() === true;
  const profileLeaseHoldReason = 'HOST_PROFILE_IN_USE_BY_DESKTOP: profile is held';
  const canWritePluginProjection = () => current() && !pausedReason() && !profileLeaseHeld();
  function pauseForHeldLease(): void {
    if (profileLeaseHeld() && current() && !desktopPause) pauseForDesktop(profileLeaseHoldReason);
  }
  const profileHoldMessage = () => {
    const held = pausedReason();
    return held ? holdRefusal(held).message : null;
  };
  const pluginPauseFailure = () => {
    const reason = pausedReason();
    if (!reason) return null;
    const { code: errorCode, ...detail } = holdRefusal(reason);
    return { ok: false as const, errorCode, ...detail };
  };
  const assertPluginAvailable = () => {
    assertCurrent();
    const held = pausedReason();
    if (held) throw holdError(held);
  };
  const publish = (channel: string, payload: unknown, ownerStamp = runtimeOwner) => {
    if (current() && !pausedReason() && matchesHostIpcOwnerStamp(ownerStamp, getActiveDataOwnerPushStamp())) {
      options.publish(channel, payload, ownerStamp);
    }
  };
  const findGhost = (id: string) => current() ? options.manager.findInstalledInstance(id)
    ?? findInstalledGhostByInstanceId(options.manager.list(), id) ?? null : null;
  const getGhost = (id: string) => {
    const ghost = findGhost(id);
    return ghost && suspended.has(installedGhostStoragePart(ghost)) ? { ...ghost, enabled: false } : ghost;
  };
  // A cache miss must stay in the read-only projection. The normal fallback
  // reconciles the identity registry and may quarantine malformed bytes.
  // One scan serves every lookup of a display query, so they agree with each other.
  // `readFacts` runs the manager's registry readers (first-party facts) over the same projection.
  const readOnlyRoster = (locale?: SupportedLocale) => {
    const roster = current() ? options.manager.readOnlyRoster(locale) : null;
    return {
      lookup: (id: string): InstalledGhost | null => {
        if (!current() || !roster) return null;
        const ghost = findInstalledGhostByInstanceId(roster.ghosts, id);
        return ghost ? withSuspension(ghost) : null;
      },
      readFacts: <T>(run: () => T): T => {
        if (!roster) throw new Error('PLUGIN_OWNER_CHANGED');
        return roster.readFacts(run);
      },
    };
  };
  const readOnlyGhostLookup = () => readOnlyRoster().lookup;
  const getGhostReadOnly = (id: string) => readOnlyGhostLookup()(id);
  const getHostToolGhost = (id: string) => {
    if (!current()) return null;
    const target = options.manager.readInstalledInstanceTarget?.(id);
    if (target === null) return null;
    if (target) {
      return suspended.has(target.instanceKey) ? { ...target, enabled: false } : target;
    }
    return getGhost(id);
  };
  const verifyPluginApp = typeof options.manager.readInstalledInstanceAppAuth === 'function'
    ? (id: string) => {
        if (!current()) return null;
        const auth = options.manager.readInstalledInstanceAppAuth(id);
        if (auth === undefined) return undefined;
        if (!auth) return null;
        return suspended.has(id) ? { ...auth, enabled: false } : auth;
      }
    : undefined;
  const revision = (ghost: InstalledGhost | null) => ghost
    ? JSON.stringify([ghost.dir, ghost.manifest.version, ghost.enabled, ghostInstallApprovalToken(ghost.approval)]) : '';
  const isCurrent = (ghost: InstalledGhost) => current() && ghost.enabled && revision(getGhost(installedGhostStoragePart(ghost))) === revision(ghost);
  const guard = (id: string) => {
    const ghost = getGhost(id);
    const signal = delivery.signal;
    return () => {
      const held = pausedReason();
      if (held) throw holdError(held);
      if (signal.aborted || !ghost || !isCurrent(ghost)) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
    };
  };
  const track = <T>(job: Promise<T>) => {
    pending.add(job);
    void job.then(() => pending.delete(job), () => pending.delete(job));
    return job;
  };
  const secret = createHostPluginSecrets(options.profileDir, options.ownerId, options.credentials);
  const kv = createGhostKvStore({ getRootDir: () => root('ghost-kv'), log });
  const models = createGhostKvStore({ getRootDir: () => root('ghost-published-models'), log });
  const harnesses = createGhostKvStore({ getRootDir: () => root('ghost-published-harnesses'), log });
  // Desktop's findGhostForInstanceId over this owner's manager (ghostAvailability.ts),
  // including its account-availability check. Identity reads use it; the runtime's
  // getGhost keeps its suspension overlay for everything else.
  const identityLookup = {
    getGhostManager: () => options.manager,
    isGhostAvailableForActiveSession: (id: string) => isGhostAvailableForSessionIn(options.manager, id),
    availableGhosts: () => availableGhostsIn(() => options.manager),
  };
  const identity = createHostPluginIdentity({ manager: options.manager, root,
    findGhost: id => (current() ? findGhostForInstanceIdIn(identityLookup, id) : null),
    getUser: options.getUser ?? (() => null), assertCurrent });
  // Desktop ghostOwnerScope (cindy-brain/index.ts): capture fails during an account
  // boundary; owner and generation must still match after the scan. The Host also
  // requires this runtime to be current.
  const sameAppSession = (a: ActiveAppSession, b: ActiveAppSession) =>
    a.mode === b.mode && a.dataOwnerId === b.dataOwnerId && a.generation === b.generation;
  const listingScope = {
    capture: () => {
      if (isAppSessionBoundaryPending()) throw new Error('账号切换中，已取消本次 Plugin 操作');
      return getActiveAppSession();
    },
    isCurrent: (scope: unknown) => current() && !!scope && sameAppSession(scope as ActiveAppSession, getActiveAppSession()),
    isStable: (scope: unknown) => current() && !!scope && !isAppSessionBoundaryPending()
      && sameAppSession(scope as ActiveAppSession, getActiveAppSession()),
  };
  // The desktop managed Skill catalog (managedSkillsCore.ts) over this owner's plugins.
  const listAvailableGhosts = () => listAvailableGhostsFrom(() => listInstalledGhostsForOwner(listingScope, () => options.manager));
  const listApprovedPluginSkills = async (expected?: ApprovedPluginSkillSnapshot) => {
    const ownerScope = listingScope.capture();
    if (!listingScope.isStable(ownerScope)) return [];
    const skills = await options.manager.listApprovedSkillSnapshotsReadOnly(
      manifest => getAppCapabilities().canUseCindyAccountServices || !ghostRequiresCindyAccount(manifest), expected);
    return listingScope.isStable(ownerScope) ? skills : [];
  };
  const managedSkills = createManagedSkills({
    listApprovedPluginSkills,
    listAvailableGhosts,
    getGhostManager: () => options.manager,
    loadGhostFirstPartyFactsForGhost: (id, purpose) => identity.loadFirstPartyFacts(id, purpose),
  });
  const unavailable = () => { throw new Error('PLUGIN_ACCOUNT_SERVICE_UNAVAILABLE'); };
  const authorization = createHostPluginAuthorization({ owner, root, current, assertCurrent,
    getGhost, list: () => options.manager.list(), secret, kv, identity, isProfileHeld: options.isProfileHeld,
    account: options.account ?? { hasLogin: () => false, post: unavailable, endpoint: unavailable,
      openExternal: unavailable },
    publish, signal: stopSignal.signal });
  const require = createRequire(import.meta.url);
  const library = new GhostLibrarySlot({
    getGhost, captureOwnerScope: () => current() ? owner : null,
    bindingStore: new LibraryBindingStore({ getFile: () => root('libraries-binding.json'),
      getManagedRoots: () => [options.profileDir], getDefaultRoot: id => root('libraries', id), log }),
    getDefaultRoot: id => root('libraries', id), getStagingRoot: id => root('library-staging', id),
    createVault: deps => new LibraryVault(deps), createSqlService: deps => new LibrarySqlService(deps),
    createStagingStore: deps => new LibraryStagingStore(deps), getDiskFreeBytes: statfsFreeBytes,
    workerScriptPath: () => assets.libraryWorker!, betterSqliteModulePath: () => require.resolve('better-sqlite3'),
    captureMutationOwner: () => owner,
    beginMutation: expected => { assertCurrent(); if (expected !== owner) throw new Error('PLUGIN_OWNER_CHANGED'); return mutation.acquire(); }, log,
  });
  const files = createPluginFileAccessCore(hostBlobStore, {
    openHandoff: (id, ref) => handoff.openForPage(id, ref),
    libraryPath: (id, file) => library.resolvePanelFilePath(id, file), libraryMime: mediaTypeForLibraryPath,
  });
  const cards = new GhostCardService({
    hasCardSlot: id => { const ghost = getGhost(id); return Boolean(ghost?.enabled && ghost.manifest.card); },
    sanitize: sanitizeGhostCardHtml,
    // Shutdown closes admission before draining already accepted writes. Storage
    // stays mounted until close() completes; never resolve a replacement owner.
    persist: async row => {
      if (activeOwnerScopeKey() !== owner) throw new Error('PLUGIN_OWNER_CHANGED');
      await upsertGhostCard(row);
      // Same as the desktop card write: a card that declares a PR joins its task's PR list.
      if (current()) trackCardPrRefs(row);
    },
    broadcast: payload => { if (current()) publish('ghosts:card-updated', payload); }, log,
  });
  const mailCards = new MailCardService({
    cards,
    read: async callId => (activeOwnerScopeKey() === owner ? getGhostCard(callId) : null),
    list: async sessionId => (activeOwnerScopeKey() === owner ? listGhostCardsBySession(sessionId) : []),
    persist: async row => {
      if (activeOwnerScopeKey() !== owner) throw new Error('PLUGIN_OWNER_CHANGED');
      await upsertGhostCard(row);
    },
    broadcast: payload => { if (current()) publish('ghosts:card-updated', payload); },
    log,
  });
  const fsSlot = new GhostFsSlot({ getGhost, dataRootDir: () => root('ghost-fs'),
    ownerKey: () => owner, resolvePickedDirectory: getGhostPickedDirectory,
    callInfo: id => current() ? cards.callInfoOf(id) : null,
    inFlightCallInfo: id => current() ? cards.inFlightCallInfoOf(id) : null,
    getSessionSnapshot: async (id, instance) => current() ? resolveGhostFsSessionSnapshot(options.getSession, id, instance) : null,
    requestWriteConfirm: (id, payload) => { assertCurrent(); return options.requestFileConfirmation(id, payload); },
    writeSaveDeposit: (id, token, name, bytes) => getSaveDepositVault().write(id, token, name, bytes), log });
  const storage = new HostStorageService({ ownerKey: () => owner, getGhost, handoff, listGhosts: () => options.manager.list(),
    providers: createHostStorageProviders({ kv, files: fsSlot, library, handoff, media: files,
      kvChanged: id => authorization.changes.emit(id, { source: 'kv' }) }),
  });
  const network = new GhostNetworkSlot({ getGhost, captureRequestGuard: guard,
    inFlightCallInfo: id => current() ? cards.inFlightCallInfoOf(id) : null,
    getCallSignal: (id, callId) => dispatcher.getPendingCallSignal(id, callId) ?? undefined,
    resolveWebSocketAgent: hostOutbound.createOutboundHttpAgent,
    readSecret: secret.readGhostSecret, getLoginEmail: options.getLoginEmail,
    readGhCliToken: () => ghTokenSource.readToken(),
    invalidateGhCliToken: () => ghTokenSource.invalidate(),
    resolveSavedCredential: (id, key) => authorization.resolveSavedCredential(id, key),
    fetchImpl: (url, init) => hostOutbound.outboundFetch(url, { ...init, signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), stopSignal.signal]) } as RequestInit),
    fetchPublicImpl: (url, init, before) => hostOutbound.guardedOutboundFetch(url, { ...init, signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), stopSignal.signal]) } as RequestInit, before),
    readHandoffFile: (id, ref) => { assertCurrent(); return handoff.read(id, ref); },
    touchHandoffFiles: (id, refs) => handoff.touch(id, refs),
    readLibraryFile: (id, file, signal) => files.read(id, `library:${file}`, new Request('https://cindy.invalid/', { signal })),
    saveLibraryStream: (id, input) => library.importStream(id, input),
    isSupportedMediaMime: hostBlobStore.supportedMime,
    readGhostMedia: async (id, hash) => {
      const check = guard(id); check();
      if (!await ledger.ghostCanRead(hash, id)) return null;
      const info = await ledger.getBlobInfo(hash); if (!info) return null;
      const { buffer } = await hostBlobStore.readFile(hostBlobStore.blobUrl(hash, info.ext));
      check(); return { buffer, mimeType: info.mimeType, ext: info.ext };
    },
    saveGhostMedia: async ({ ghostId, buffer, mimeType, label, callId, assertStillValid }) => {
      const check = guard(ghostId);
      const result = await hostMediaIngest.ingestMedia({ buffer, mimeType, isCache: false,
        refs: [{ refKind: 'ghost-gallery', refId: ghostId, originKind: 'ghost', originId: ghostId, ...(label ? { label } : {}) }],
        assertStillValid: () => { check(); assertStillValid?.(); } });
      recordGhostCallMedia(ghostId, callId, result.url);
      return { url: result.url, hash: result.hash, ext: result.ext };
    },
    takeDirDeposit: (id, token, callId) => getDirDepositVault().take(id, token, callId),
    writeSaveDeposit: (id, token, name, bytes) => getSaveDepositVault().write(id, token, name, bytes), log,
    oauthTokens: {
      getFreshAccessToken: (...args) => authorization.oauth.getFreshAccessToken(...args),
      invalidateAccessToken: (...args) => authorization.oauth.invalidateAccessToken(...args),
    },
    connectionTokens: {
      resolve: identity.connectionAudience,
      getToken: input => authorization.connectionTokens.getToken(input),
      invalidate: input => authorization.connectionTokens.invalidate(input),
    },
    connections: {
      hostsFor: id => [...new Set((getGhost(id)?.manifest.network?.connections ?? [])
        .flatMap(decl => authorization.connections.hostsOf(id, decl.key)))],
      tokenFor: (id, hostname) => {
        for (const decl of getGhost(id)?.manifest.network?.connections ?? []) {
          const value = authorization.connections.resolveTokenByHost(id, decl.key, hostname);
          if (value !== null) return { value, header: decl.inject.header, format: decl.inject.format };
        }
        return null;
      },
    },
  });
  // The execution owner, not a UI attachment, owns the browser bridge. The same
  // slot keeps pairing/provenance rules and stops accepted jobs on owner change.
  const browserExtensions = new GhostBrowserExtensionSlot({
    getGhost, policyDir: () => root('browser-extension'), ownerScopeKey: () => owner,
    assertAdmission: () => {
      assertPluginAvailable();
      if (!matchesHostIpcOwnerStamp(runtimeOwner, getActiveDataOwnerPushStamp())) throw new Error('PLUGIN_OWNER_CHANGED');
      if (options.isProfileHeld?.()) throwIpcError('PRECONDITION_FAILED', 'Plugin profile is held');
    },
    isVerifiedOfficial: ghost => !hostRuntimeLayout().packaged || identity.isVerifiedPublicMarket(installedGhostStoragePart(ghost)),
    sendToGhost: async (id, payload) => { assertPluginAvailable(); return sandbox.deliver(id, payload, { failOnUncertain: true }); },
    wake: async id => { assertPluginAvailable(); const ghost = getGhost(id); return Boolean(ghost?.enabled && (await runtime.spawn(ghost)).ok); },
    // No trusted native confirmation surface is attached to Node Host yet. A
    // conflicting native registration is retained; never approve a takeover.
    confirmNativeTakeover: async () => false,
    log,
  });
  const ownerScope = { capture: () => owner, isCurrent: (value: unknown) => value === owner && current(), isStable: (value: unknown) => value === owner && current() };
  const disposeRuntimeHostServices = (id: string) => {
    network.disposeGhost(id); fsSlot.disposePlugin(id);
    // A profile hold stops plugin runtimes. An existing plugin terminal is
    // outside this boundary and keeps its original lifetime.
    if (!desktopPause || closed) options.onPluginStopped?.(id);
  };
  const hostToolRequest = options.hostToolRequest;
  const requestHostTool: PluginRuntimeOptions['hostToolRequest'] = hostToolRequest && ((id, payload, isPageCurrent) => {
    const refusal = pluginPauseFailure();
    if (refusal) return Promise.resolve(refusal);
    const signal = delivery.signal;
    return hostToolRequest(id, payload, () => !signal.aborted && isPageCurrent());
  });
  const node = createHostNodeRuntimeBroker(assets.nodeWorker!, { getGhost, ownerScope, startBlockedReason: profileHoldMessage,
    hostToolRequest: requestHostTool, onStopped: disposeRuntimeHostServices,
    // A stop that timed out left the reconcile unfinished; once the old processes are gone,
    // rerun it so the plugin returns to its expected state instead of staying gated.
    onStopSettledLate: () => { void reconcile().catch(error => log.warn('plugin reconcile after late stop failed', { error: String(error) })); },
    readSecret: secret.readGhostSecret, secretSaved: secret.ghostSecretSaved,
    resolveOauthSecret: async (id, key, accountId) => {
      const decl = getGhost(id)?.manifest.network?.secrets?.find(item => item.key === key && item.source === 'oauth')?.oauth;
      if (!decl) return { ok: false, error: 'NO_ACCOUNT' };
      return authorization.oauth.getNodeAccessToken(id, key, decl, accountId);
    },
    getCallSignal: (id, callId) => dispatcher.getPendingCallSignal(id, callId),
    getCallSessionId: (id, callId) => dispatcher.getPendingCallSessionId(id, callId),
    authenticatedFetch: async (id, request, authorization, check, signal) =>
      pluginPauseFailure() ?? network.handleAuthenticatedNodeFetch(id, request, authorization, check, signal),
    networkRequest: async (id, request) => pluginPauseFailure() ?? (request.op === 'fetch'
      ? network.handleFetchRequest(id, request) : network.handleNetworkRequest(id, request)),
    sendToGhost: (id, payload) => { void sandbox.deliver(id, payload); }, log,
  });
  const download = new PluginDownloadSlot({ getGhost, root: id => root('plugin-downloads', id), scope: () => owner,
    send: (id, event) => { void sandbox.deliver(id, event); }, download: createDownloader(), guardedFetch: hostOutbound.guardedOutboundFetch });
  const cleanupUninstalledData = createGhostUninstallDataCleanup({
    withCredentialMutation: (id, remove) => authorization.withMutationLock(id, remove),
    removeSecrets: id => secret.removeGhostSecrets(id, { requireRemoved: true }),
    stores: () => ({ kv, 'published-models': models, 'published-harnesses': harnesses }),
    removeDownloads: (id, check) => download.removePlugin(id, undefined, undefined, check),
    privateFiles: id => root('ghost-fs', id),
    removeHandoff: (id, check) => handoff.removeInstance(id, check),
    removeEngineAccounts: (id, check) => forgetPluginEngineAccountsOfPlugin(id, check),
    warn: (message, details) => log.warn(message, details),
  });
  const notify = new GhostNotifySlot({ getGhost, broadcast: payload => publish('ghosts:notify', payload), log });
  const badge = new GhostBadgeSlot({
    getGhost,
    mark: (ghostId, summary, at) => {
      if (!canWritePluginProjection()) return false;
      try {
        for (const evictedId of markGhostUnread(ghostId, summary, at).evicted) {
          publish('ghosts:badge', { ghostId: evictedId, unread: false });
        }
        return true;
      } catch (error) {
        log.warn('ghost unread persist failed', {
          ghostId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    },
    clear: (ghostId) => {
      if (!canWritePluginProjection()) return false;
      try {
        return clearGhostUnread(ghostId) !== null;
      } catch (error) {
        log.warn('ghost unread clear failed', {
          ghostId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    },
    broadcast: payload => publish('ghosts:badge', payload),
    log,
  });
  const pipe = createGhostExecutionPipe({ dispatcher: () => dispatcher,
    hostTools: requestHostTool,
    fetch: (id, payload) => network.handleFetchRequest(id, payload), files: (id, payload, check) => fsSlot.handleFsRequest(id, payload, check),
    network: (id, payload) => network.handleNetworkRequest(id, payload),
    library: (id, payload) => library.handleLibraryRequest(id, payload),
    download: (id, payload, check) => download.handle(id, payload, check),
    node: (id, payload, check) => download.withNodeDownloads(id, payload as Record<string, unknown>, request => node.handleRequest(id, request), check),
    warn: (message, details) => log.warn(message, details),
  });
  const chromiumFailure = options.chromium?.available === false ? options.chromium : undefined;
  const sandbox = createHeadlessPluginSandbox({ ...assets, executablePath: options.chromiumExecutable ?? assets.executablePath ?? undefined, ownerKey: () => owner,
    isCurrent: ghost => isCurrent(ghost), profileHoldMessage,
    send(ghost, payload) {
      const refusal = pluginPauseFailure();
      if (refusal) return Promise.resolve(refusal);
      const signal = delivery.signal;
      const id = installedGhostStoragePart(ghost);
      const result = pipe(id, payload, () => !signal.aborted && isCurrent(ghost));
      if (result) return track(result);
      const request = payload as { type?: string; kind?: string } | null;
      if (request?.type === 'browser-extension-request') return track(browserExtensions.handleRequest(id, payload));
      if (request?.type === 'event-verdict') {
        // The sandbox supplies the installation id. The shared gateway ignores stale or
        // mismatched replies and returns no information about pending requests to the page.
        taskPlugins.getGhostSubscriptionGateway().handleVerdict(id, payload);
        return Promise.resolve({ ok: true });
      }
      if (request?.type === 'mail-draft-update' || request?.type === 'mail-draft-read') {
        const liveGhost = getGhost(id);
        if (!liveGhost?.enabled || (liveGhost.manifest as { mail?: unknown }).mail !== true) {
          return Promise.resolve({ ok: false });
        }
        const isMailCurrent = () => !signal.aborted && canWritePluginProjection() && isCurrent(ghost);
        return track(
          request.type === 'mail-draft-read'
            ? mailCards.restore(id, payload, isMailCurrent)
            : mailCards.handle(id, payload, isMailCurrent),
        );
      }
      if (request?.type === 'card-update') { cards.handleCardUpdate(id, payload); return Promise.resolve({ ok: true }); }
      if (request?.type === 'host-request' && request.kind === 'app-context') return Promise.resolve(options.appContext());
      if (request?.type === 'host-request' && request.kind === 'capabilities') {
        if (options.hostCapabilities) return Promise.resolve(options.hostCapabilities(ghost));
        const hasScheduler = options.hasScheduler === true;
        return Promise.resolve(buildGhostHostCapabilities({
          hostVersion: options.hostVersion ?? '0.0.0',
          hostKind: 'headless',
          surfaces: {
            card: true,
            mcpApps: true,
            nativeUi: false,
            pick: false,
            form: false,
            mobileRelay: true,
          },
          features: {
            'task.autoRenameGuard': false,
            'task.contextSnapshot': true,
            'scheduler.dedicatedSession': hasScheduler,
            'scheduler.modelGroup': hasScheduler,
            'scheduler.prTrigger': false,
            'models.remoteRoutes': false,
            [GHOST_FEATURE_MODELS_PUBLIC_PRICES]: typeof options.hasModelRegistry === 'function'
              ? options.hasModelRegistry()
              : options.hasModelRegistry === true,
            'tasks.hiddenTasks': false,
            'tasks.pluginDefaultModel': false,
            'card.liveSlots': true,
            'card.taskArchive': true,
            'card.copyLink': true,
          },
          manifest: ghost.manifest,
          catalogServices: options.catalogServicesForCapabilities?.() ?? [],
        }));
      }
      if (request?.type === 'notify') return Promise.resolve(notify.handleNotify(id, payload));
      if (request?.type === 'badge') return Promise.resolve(badge.handleBadge(id, payload));
      if (request?.type === 'recommendations-update') {
        const liveGhost = getGhost(id);
        if (!liveGhost || !liveGhost.enabled) return Promise.resolve({ ok: false, errorCode: 'GHOST_ASLEEP' });
        if (!canWritePluginProjection()) return Promise.resolve(pluginPauseFailure() ?? { ok: false, errorCode: 'PRECONDITION_FAILED' });
        const updated = replaceGhostRecommendations(id, (payload as { items?: unknown }).items);
        if (updated.ok) publish('ghosts:recommendations-changed', {});
        return Promise.resolve(updated);
      }
      return Promise.reject(new Error('UNSUPPORTED_CAPABILITY: this Host service is not connected'));
    },
    pageHandler: (ghost, origin, pageCurrent) => createGhostPageHandler({ ghost, origin, isCurrent: () => !pausedReason() && pageCurrent(),
      ghostKvStore: { read: id => { guard(id)(); return kv.read(id); }, write: (id, value) => { guard(id)(); kv.write(id, value); authorization.changes.emit(id, { source: 'kv' }); },
        captureTarget: id => revision(getGhost(id)), isTargetCurrent: (id, target) => !pausedReason() && current() && target === revision(getGhost(id)) },
      ghostWakeHandler: async id => { assertPluginAvailable(); const item = getGhost(id); if (!item) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
        const spawned = await runtime.spawn(item); return { state: spawned.ok ? spawned.state : runtime.stateOf(id) }; },
      ghostAppContextProvider: options.appContext,
      ghostModelsHandler: input => handleGhostModelsRequest({ ...input, needs: () => getGhost(input.ghostId)?.manifest.models ?? null,
        store: models, onChanged: () => publish('ghosts:changed', { ghosts: options.manager.list() }) }),
      ghostHarnessesHandler: input => handleGhostHarnessesRequest({
        ...input,
        declared: () => { const item = getGhost(input.ghostId); return item ? item.manifest.harnesses : null; },
        store: harnesses,
        onChanged: () => reconcilePluginHarnesses(),
      }),
      ghostSecretsHandler: async input => {
        const item = getGhost(input.ghostId); if (!item) return { status: 404 };
        const declared = item.manifest.network?.secrets ?? [];
        return handleGhostSecretsRequest({ ...input, userSecretKeys: declared.filter(s => !['login-email', 'oauth', 'oidc-token'].includes(s.source ?? 'user')).map(s => s.key)
          .concat((item.manifest.node?.secretBindings ?? []).filter(s => !s.oauthSecret).map(s => s.key)),
          identitySecretKeys: declared.filter(s => s.source === 'login-email').map(s => s.key), getLoginEmail: options.getLoginEmail,
          checkSecretKeys: declared.filter(s => s.check && (!s.source || s.source === 'user')).map(s => s.key),
          checkSecret: (key, value) => checkGhostSecret({ instanceKey: input.ghostId, secret: declared.find(s => s.key === key)!, value,
            isCurrent: input.isCurrent, fetch: hostOutbound.outboundFetch }),
          vault: { saved: secret.ghostSecretSaved, tail: secret.readGhostSecretTail,
            store: (id, key, value) => { const saved = secret.storeGhostSecret(id, key, value); if (saved) authorization.changed(id, 'secret', key); return saved; },
            remove: (id, key) => { secret.removeGhostSecret(id, key); authorization.changed(id, 'secret', key); } }, log });
      },
      ghostOauthHandler: input => {
        const ghost = getGhost(input.ghostId); if (!ghost) return Promise.resolve({ status: 404 });
        return handleGhostOauthRequest({ ...input, manager: authorization.oauth,
          oauthSecrets: new Map((ghost.manifest.network?.secrets ?? []).flatMap(item => item.source === 'oauth' && item.oauth ? [[item.key, item.oauth]] : [])),
          networkHosts: ghost.manifest.network?.hosts, isTokenBrokerAuthorized: identity.brokerAuthorized,
          withMutationLock: authorization.withMutationLock,
          onChanged: key => authorization.changed(input.ghostId, 'oauth', key), log });
      },
      ghostConnectionsHandler: input => {
        const ghost = getGhost(input.ghostId); if (!ghost) return Promise.resolve({ status: 404 });
        return handleGhostConnectionsRequest({ ...input, manager: authorization.connections,
          decls: new Map((ghost.manifest.network?.connections ?? []).map(decl => [decl.key,
            { label: decl.label, maxConnections: decl.maxConnections ?? 8 }])),
          confirmAddHost: async (label, host) => options.confirmConnectionHost?.(input.ghostId, label, host) ?? false,
          onChanged: key => authorization.changed(input.ghostId, 'connection', key), log });
      },
      ghostModelPickerProvider: null,
      ghostAgentModelsProvider: null, ghostModelPreferencesProvider: null, ghostMediaModelsProvider: null,
      serveGhostMedia: (id, file, range) => files.read(id, `cindy-media://blobs/${file}`, new Request(origin, { headers: range ? { range } : {} })),
      serveGhostLibraryFile: (id, file, range) => files.read(id, `library:${file}`, new Request(origin, { headers: range ? { range } : {} })),
      serveGhostGallery: async id => {
        const items = await ledger.listGhostGallery(id); guard(id)();
        return Response.json(items.map(item => ({ src: `${origin}/media/${item.hash}${item.ext}`, caption: item.label ?? '' })),
          { headers: { 'Cache-Control': 'no-cache' } });
      }, log,
    }),
  });
  const runtime = new GhostRuntime({ adapter: sandbox.adapter, log,
    isInstallCurrent: isCurrent,
    startBlockedReason: () => profileHoldMessage() ?? chromiumFailure?.message ?? null,
    onStateChanged: (id, state) => {
      if (state !== 'running' && state !== 'starting') disposeRuntimeHostServices(id);
      dispatcher?.onRuntimeState(id, state); publish('ghosts:runtime-changed', { states: runtime.listStates() });
    } });
  const runtimeProbe = (id: string) => {
    if (!current()) return false;
    const state = runtime.stateOf(id);
    return state === 'running' || state === 'starting';
  };
  activeRuntimeProbe = runtimeProbe;
  setPluginRuntimeProbe(runtimeProbe);
  const withSuspension = (ghost: InstalledGhost) =>
    suspended.has(installedGhostStoragePart(ghost)) ? { ...ghost, enabled: false } : ghost;
  /** 花名册变化后刷新默认生效快照(宿主进程没有 Desktop 的花名册广播)。 */
  const refreshRuntimePluginDefaults = () => {
    try {
      setRuntimePluginDefaultsFrom((current() ? identityLookup.availableGhosts() : []).map(withSuspension));
    } catch { /* 花名册暂不可用时不阻塞安装状态通知 */ }
  };
  const stampCurrent: RuntimePluginHostPorts['isGhostOwnerStampCurrent'] = stamp => {
    if (!current() || !stamp) return false;
    return matchesHostIpcOwnerStamp(stamp, getActiveDataOwnerPushStamp());
  };
  const taskPlugins = createRuntimePluginHost({
    getGhostRuntime: () => runtime,
    availableGhosts: () => current() ? identityLookup.availableGhosts().map(withSuspension) : [],
    listGhostNotificationCandidates: () => listAvailableGhostsFrom(() => listInstalledGhostsForOwner(listingScope,
      () => ({ listAsync: () => options.manager.listNotificationCandidatesAsync() }))).then(items => items.map(withSuspension)),
    findGhostNotificationTarget: id => {
      if (!current()) return null;
      const ghost = options.manager.findInstalledInstance(id);
      return ghost && identityLookup.isGhostAvailableForActiveSession(id) ? withSuspension(ghost) : null;
    },
    findGhostForInstanceId: (id, namespace) => {
      const ghost = current() ? findGhostForInstanceIdIn(identityLookup, id, namespace) : null;
      return ghost ? withSuspension(ghost) : null;
    },
    sendToGhostLogic: sandbox.acceptGatewayDelivery,
    // Discovery and the owner/approval checks still see the same exact plugin
    // during a hold. Only the gateway's delivery is suspended.
    hookDeliveryPauseSignal: () => (desktopPause ?? restoring)?.signal ?? delivery.signal,
    ghostOwnerScope: { ...listingScope, onInvalidated: id => runtime.stop(id) },
    getGhostOwnerPushStamp: () => runtimeOwner,
    isGhostOwnerStampCurrent: stampCurrent,
    broadcastGhostWindowPush: (channel, payload, stamp) => {
      publish(channel, payload, stamp);
    },
    warmNodeWorker: ghost => node.warmOnDemand(ghost),
    modelRouteSources: options.modelRouteSources,
    log,
  });
  refreshRuntimePluginDefaults();
  class HostGhostPipeDispatcher extends GhostPipeDispatcher {
    override async callGhostTool(request: Parameters<GhostPipeDispatcher['callGhostTool']>[0]) {
      const refusal = pluginPauseFailure();
      if (refusal) return refusal;
      const signal = delivery.signal;
      const result = await super.callGhostTool(request);
      // A stopped tool may already have made changes the host cannot observe.
      // Calls refused at admission and tools that returned a result keep theirs.
      return !result.ok && signal.aborted && current() ? unknownDelivery : result;
    }
  }
  const dispatcher = new HostGhostPipeDispatcher({ getGhost, runtimeStateOf: id => runtime.stateOf(id),
    spawn: ghost => runtime.spawnForTool(ghost), sendToGhost: sandbox.deliver, ownerScope, log });
  configurePluginHarnessRegistry({
    listGhosts: () => (current() ? identityLookup.availableGhosts().map(withSuspension) : []),
    isAvailable: id => current() && identityLookup.isGhostAvailableForActiveSession(id) && !suspended.has(id),
    readAvailability: id => (current() ? harnesses.read(id) : {}),
    uiLocale: () => {
      const result = options.appContext();
      const ctx = result.ok ? (result.context as { uiLocale?: string; locale?: string }) : undefined;
      return ctx?.uiLocale ?? ctx?.locale ?? 'en';
    },
    spawn: async (ghostId, harnessId, spawnOptions) => {
      assertPluginAvailable();
      return node.spawnHarness(ghostId, harnessId, spawnOptions);
    },
    requestRefresh: ghostId => {
      if (!current() || pausedReason()) return false;
      try { return sandbox.acceptGatewayDelivery(ghostId, { type: 'harnesses-refresh-requested' }); }
      catch { return false; }
    },
    readUsage: async (ghostId, harnessId, accountDir) => {
      if (!current() || pausedReason()) return null;
      const response = await node.handleRequest(ghostId, {
        type: 'node-request', method: 'usage',
        params: { harnessId, ...(accountDir !== undefined ? { accountDir } : {}) },
        timeoutMs: 26_000,
      });
      if (!current()) return null;
      if (response.ok) return response.result;
      switch (response.errorCode) {
        case 'TIMEOUT':
        case 'RATE_LIMITED':
        case 'PROCESS_START_FAILED':
        case 'PROCESS_EXITED':
        case 'PROTOCOL_ERROR':
        case 'INTERNAL':
          return PLUGIN_USAGE_WORKER_FAILURE;
        default:
          return null;
      }
    },
    callAccount: async (ghostId, method, params, timing) => {
      if (!current() || pausedReason()) return null;
      const response = await node.handleRequest(ghostId, {
        type: 'node-request', method, params, ...timing,
      });
      return response.ok && current() ? response.result : null;
    },
    accountRoot: (ghostId, harnessId) => (current() ? pluginEngineAccountRoot(ghostId, harnessId) : null),
    ownerScopeKey: activeOwnerScopeKey,
    log,
  });
  function startResident(ghost: InstalledGhost) {
    // Mirror Desktop's spawnIfResident (cindy-brain/index.ts): lift the harness spawn gate
    // set by node.stopAndWait() whenever an enabled, available plugin (resident or on-demand)
    // is safely back in place after re-enable, update, or desktop-hold recovery.
    const storagePart = installedGhostStoragePart(ghost);
    if (!pausedReason() && isCurrent(ghost) && identityLookup.isGhostAvailableForActiveSession(storagePart)) {
      node.resumeHarnesses(storagePart);
    }
    spawnResidentGhost(ghost, {
      isAvailable: () => !pausedReason() && isCurrent(ghost),
      startNode: item => track(node.startResident(item)),
      spawnBrowser: item => track(runtime.spawn(item)),
      warn: (message, fields) => log.warn(message, fields),
    });
  }
  const canSweepRevokedUnread = () =>
    canWritePluginProjection() &&
    matchesHostIpcOwnerStamp(runtimeOwner, getActiveDataOwnerPushStamp());
  function sweepRevokedUnread(ghosts: readonly InstalledGhost[]): void {
    if (!canSweepRevokedUnread()) return;
    if (options.manager.hasPendingMutationRecovery?.()) return;
    let entries;
    try {
      entries = loadGhostUnread();
    } catch (error) {
      log.warn('ghost unread sweep read failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    for (const id of selectRevokedGhostUnreadIds(entries, ghosts, true)) {
      if (!canSweepRevokedUnread()) return;
      badge.forget(id);
      try {
        if (clearGhostUnread(id) !== null) {
          publish('ghosts:badge', { ghostId: id, unread: false });
        }
      } catch (error) {
        log.warn('ghost unread revoke failed', {
          ghostId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  async function reconcileInstalled() {
    assertCurrent();
    if (desktopPause) return;
    const ghosts = await options.manager.listAsync(); assertCurrent();
    if (desktopPause) return;
    const approvals = summarizeLegacyPluginApprovals(ghosts);
    if (legacyApprovals === null) log.info('legacy plugin approval census: %j', approvals);
    legacyApprovals = approvals;
    // Mirror Desktop's broadcastGhostsChanged sweep on an authoritative scan:
    // retire persisted unread entries whose badge capability was revoked or removed,
    // while keeping disabled plugins that still declare badge.
    sweepRevokedUnread(ghosts);
    const effectiveGhosts = ghosts.map(ghost => getGhost(installedGhostStoragePart(ghost)) ?? { ...ghost, enabled: false });
    browserExtensions.reconcile(effectiveGhosts);
    reconcilePluginHarnesses(effectiveGhosts);
    for (const [id, previous] of known) {
      if (desktopPause) return;
      if (previous === revision(getGhost(id))) continue;
      authorization.changes.emit(id, { source: 'manifest' });
      taskPlugins.dropGhost(id); runtime.stop(id); await node.stopAndWait(id); await library.disposeGhost(id); known.delete(id);
      assertCurrent();
    }
    await sandbox.revokeStale();
    assertCurrent();
    for (const ghost of ghosts) {
      const id = installedGhostStoragePart(ghost);
      if (desktopPause) return;
      if (!known.has(id)) await authorization.reconcile(ghost);
      assertCurrent(); known.set(id, revision(ghost));
      if (!restoring) startResident(ghost);
    }
  }
  function reconcile() {
    const next = reconciliation.then(reconcileInstalled);
    reconciliation = next.catch(() => {});
    return next;
  }
  async function cleanPausedPlugins(jobs: CleanupJob[]): Promise<CleanupJob[]> {
    const results = await Promise.all(jobs.map(async job => {
      try {
        await job.run();
        return null;
      } catch (error) {
        log.warn('paused plugin cleanup failed', {
          id: job.id, kind: job.kind, error: error instanceof Error ? error.message : String(error),
        });
        return job;
      }
    }));
    return results.filter(job => job !== null);
  }
  function pauseForDesktop(reason: ProfileHold): void {
    if (closed) return;
    if (desktopPause) {
      desktopPause.reason = reason;
      return;
    }
    const ids = new Set([...known.keys(), ...Object.keys(runtime.listStates())]);
    const pause = { reason, signal: delivery.signal, cleanup: Promise.resolve<CleanupJob[]>([]), resuming: false };
    desktopPause = pause;
    // Mark this generation before any synchronous stop callback can report
    // delivery failure. Aborting removes the gateway's pending verdicts.
    delivery.abort();
    for (const id of ids) runtime.stop(id);
    // The Node stop starts synchronously. Library teardown aborts open staging
    // uploads and leaves committed receipts queryable by stagingId.
    pause.cleanup = cleanPausedPlugins([
      ...[...ids].map(id => ({ id, kind: 'node' as const, run: () => node.stopAndWait(id) })),
      ...[...ids].map(id => ({ id, kind: 'library' as const, run: () => library.disposeGhost(id) })),
    ]);
    download.abortAll();
    track(pause.cleanup);
  }
  async function resumeAfterDesktop(): Promise<boolean> {
    const pause = desktopPause;
    const canResume = () => current() && !profileLeaseHeld();
    if (!pause || pause.resuming || !canResume()) return false;
    pause.resuming = true;
    try {
      const failed = await pause.cleanup;
      if (!canResume()) return false;
      if (failed.length) {
        // Retry only what failed. A Node stop timeout isn't proof of exit.
        pause.cleanup = track(cleanPausedPlugins(failed));
        if ((await pause.cleanup).length) {
          if (canResume()) pause.reason = releaseFailure();
          return false;
        }
        if (!canResume()) return false;
      }
      delivery = newDeliveryController();
      const resumedSignal = delivery.signal;
      restoring = pause;
      desktopPause = null;
      try {
        if (options.manager.hasPendingMutationRecovery()) {
          await uninstallRecovery.run(pause, () => options.manager.retryInterruptedMutationsAfterDbReady());
          assertCurrent();
          if (options.manager.hasPendingMutationRecovery()) {
            log.warn('some plugin mutations remain isolated after recovery');
          }
        }
        // Preserve the browser partition and the gateway fuses. The usual
        // resident policy starts residents; on-demand plugins wait for a call.
        await reconcile();
        // 旧卸载可能在 hold 前就已提交、卡在账本清理上，直到本轮恢复解除 hold 才继续，
        // 并把剩余步骤登记成待办（restoring 仍在时守卫按 hold 处理）。先让在途安装链收尾，
        // 再排空待办，否则这次登记会漏到下一次 hold→resume。
        await installationChanges.catch(() => {});
        // Keep restoring active while flushing deferred post-uninstall cleanup so
        // concurrent management or reinstall work cannot interleave before it settles.
        try {
          await flushDeferredUninstallCleanup(pause);
        } catch (error) {
          log.warn('plugin deferred post-uninstall cleanup failed', { error: String(error) });
        }
        const ghosts = await options.manager.listAsync();
        if (resumedSignal.aborted) return false;
        if (!canResume()) {
          pauseForDesktop(pause.reason);
          return false;
        }
        // Residents can use their approved services as soon as their entry runs.
        // Finish recovery before starting them, just as on an ordinary startup.
        restoring = null;
        for (const push of recoveryCleanupPushes.splice(0)) {
          if (!isInstanceInstalled(push.id)) publish(push.channel, push.payload);
        }
        sweepRevokedUnread(ghosts);
        for (const ghost of ghosts) {
          if (known.get(installedGhostStoragePart(ghost)) === revision(ghost)) startResident(ghost);
        }
        publish('ghosts:changed', { ghosts });
        refreshRuntimePluginDefaults();
        publish('ghosts:runtime-changed', { states: runtime.listStates() });
        return true;
      } catch (error) {
        if (current() && !resumedSignal.aborted) pauseForDesktop(releaseFailure());
        throw error;
      }
    } finally {
      if (restoring === pause) restoring = null;
      pause.resuming = false;
    }
  }
  const setSessionHidden = createSetSessionHidden((sessionId, hidden, time, status) => {
    if (!hidden) options.onTaskRevealed?.(sessionId, time, status);
  });
  function captureManagementMutation() {
    const check = () => { assertPluginAvailable(); options.assertWritable?.(); };
    check();
    const signal = delivery.signal;
    return () => {
      check();
      if (signal.aborted) throwIpcError('PRECONDITION_FAILED', 'Plugin management authorization expired');
    };
  }
  function scheduleInstallationChange<T>(run: () => Promise<T>) {
    const next = installationChanges.then(run);
    installationChanges = next.catch(() => {});
    return next;
  }
  async function stopInstallation(key: string, reason?: 'plugin-update') {
    // Gate new execution before stopping existing processes and revoking pages.
    suspended.add(key);
    taskPlugins.dropGhost(key);
    network.disposeGhost(key);
    const effectiveGhosts = options.manager.list().map(ghost => getGhost(installedGhostStoragePart(ghost)) ?? { ...ghost, enabled: false });
    browserExtensions.reconcile(effectiveGhosts);
    reconcilePluginHarnesses(effectiveGhosts);
    runtime.stop(key);
    await node.stopAndWait(key, reason);
    await library.disposeGhost(key);
    await sandbox.revokeStale();
  }
  async function restoreAfterRejectedChange(id: string) {
    if (!current() || pausedReason() || options.isProfileHeld?.()) return;
    const ghost = findGhost(id);
    if (!ghost?.enabled || ghost.approval.state !== 'approved') return;
    suspended.delete(id);
    runtime.resetFuse(id);
    await reconcile().catch(() => log.warn('plugin runtime recovery after rejected management change failed'));
  }
  async function setEnabled(id: string, enabled: boolean, approval?: string, checkPeer?: () => void) {
    const available = captureManagementMutation();
    const check = () => { available(); checkPeer?.(); };
    return scheduleInstallationChange(async () => {
      let stopped: string | undefined;
      let targetStoragePart: string | undefined;
      let committed = false;
      try {
        return await setPluginEnabled({
          find: findGhost, requireAvailable: assertPluginAvailable,
          notFound: message => { throw new Error(message); },
          acquire: key => { targetStoragePart = key; check(); return mutation.acquire(); },
          stop: async key => { stopped = key; await stopInstallation(key); },
          persist: async (relId, next, token, check) => {
            const result = await options.manager.setEnabled(relId, next, token, check);
            if ('rejection' in result) {
              if (checkPeer) throwHostPluginMutationError(result.rejection);
              throw new Error(`PLUGIN_ENABLE_REJECTED: ${result.rejection.code}`);
            }
            committed = true;
          },
          start: key => { suspended.delete(key); runtime.resetFuse(key); },
          didChange: async (_targetId, nextEnabled) => {
            pauseForHeldLease();
            if (targetStoragePart && canWritePluginProjection()) {
              if (!nextEnabled) {
                badge.forget(targetStoragePart);
                publish('ghosts:badge', { ghostId: targetStoragePart, unread: false });
              } else {
                // The roster is authoritative right after the enable committed:
                // filter the replayed badge by the current declaration and retire
                // records whose badge capability was revoked by an update.
                const target = getGhost(targetStoragePart);
                if (isGhostUnreadProjectable(target)) {
                  try {
                    const entry = readGhostUnread(targetStoragePart);
                    if (entry) {
                      publish('ghosts:badge', {
                        ghostId: targetStoragePart,
                        unread: true,
                        ...(entry.summary ? { summary: entry.summary } : {}),
                        at: entry.at,
                      });
                    }
                  } catch (error) {
                    log.warn('ghost unread resume failed', {
                      ghostId: targetStoragePart,
                      error: error instanceof Error ? error.message : String(error),
                    });
                  }
                } else if (target && !ghostDeclaresBadge(target)) {
                  badge.forget(targetStoragePart);
                  try {
                    if (clearGhostUnread(targetStoragePart) !== null)
                      publish('ghosts:badge', { ghostId: targetStoragePart, unread: false });
                  } catch (error) {
                    log.warn('ghost unread revoke failed', {
                      ghostId: targetStoragePart,
                      error: error instanceof Error ? error.message : String(error),
                    });
                  }
                }
              }
            }
            try { await reconcile(); }
            catch (error) {
              if (!checkPeer) throw error;
              log.warn('plugin runtime reconciliation after enable change failed');
            }
          },
        }, id, enabled, approval, check);
      } finally {
        if (stopped && !committed) await restoreAfterRejectedChange(stopped);
      }
    });
  }
  /**
   * Derived-view cleanup after a committed uninstall. Every step re-checks the
   * original account, hold state, and absence of a reinstall before its write or
   * push; a hold keeps the rest for the same account instead of writing under a
   * paused or switched owner, while reinstall/account switch discards it forever.
   */
  interface DeferredUninstallEntry {
    ghostId: string;
    generation: number;
    steps: readonly PostUninstallStep[];
  }
  const deferredUninstallCleanup = new Map<string, DeferredUninstallEntry>();
  const recoveryCleanupPushes: Array<{ id: string; channel: string; payload: unknown }> = [];
  const isInstanceInstalled = (id: string) =>
    options.manager.findInstalledInstance?.(id) != null ||
    options.manager.list().some(ghost => installedGhostStoragePart(ghost) === id);
  const publishUninstallStep = (id: string, channel: string, payload: unknown) => {
    if (restoring) {
      recoveryCleanupPushes.push({ id, channel, payload });
      return;
    }
    publish(channel, payload);
  };
  async function settleUninstallCleanup(id: string, entry: DeferredUninstallEntry, recoveryPause?: Pause): Promise<number> {
    const canContinueInPhase = () => !desktopPause && restoring === (recoveryPause ?? null);
    let steps = entry.steps;
    for (;;) {
      let leaseInterrupted = false;
      const assertStepCurrent = () => {
        if (!current() || getActiveAppSession().generation !== entry.generation) {
          throw new PostUninstallSupersededError('PLUGIN_OWNER_CHANGED');
        }
        if (deferredUninstallCleanup.get(id) !== entry) {
          throw new PostUninstallSupersededError('PLUGIN_UNINSTALL_SUPERSEDED');
        }
        if (isInstanceInstalled(id)) {
          throw new PostUninstallSupersededError('PLUGIN_REINSTALLED');
        }
        leaseInterrupted ||= profileLeaseHeld();
        if (leaseInterrupted || !canContinueInPhase()) throw holdError(pausedReason() ?? profileLeaseHoldReason);
      };
      const outcome = await runPostUninstallSteps(steps, { assertCurrent: assertStepCurrent, log });
      if (deferredUninstallCleanup.get(id) !== entry) return 0;
      if (outcome.superseded || !outcome.pending.length) {
        deferredUninstallCleanup.delete(id);
        return 0;
      }
      if (leaseInterrupted && !profileLeaseHeld() && canContinueInPhase()) {
        steps = outcome.pending;
        continue;
      }
      deferredUninstallCleanup.set(id, { ...entry, steps: outcome.pending });
      if (leaseInterrupted) pauseForHeldLease();
      return outcome.pending.length;
    }
  }
  function uninstallCleanupSteps(
    id: string, name: string, finishMarketUninstall: (() => unknown) | null | undefined,
  ): PostUninstallStep[] {
    return [
      ...(finishMarketUninstall ? [{ name: 'market-uninstall', run: finishMarketUninstall }] : []),
      { name: 'deposit-ledger', run: () => ledger.removeRefs({ refKind: 'ghost-deposit', refId: id }) },
      { name: 'recent-usage', run: (assertStepCurrent) => {
          assertStepCurrent();
          const ids = forgetGhostRecentUsage(id);
          publishUninstallStep(id, 'ghosts:recent-usage-changed', { ids });
        } },
      { name: 'recommendations', run: (assertStepCurrent) => {
          assertStepCurrent();
          forgetGhostRecommendations(id);
          publishUninstallStep(id, 'ghosts:recommendations-changed', {});
        } },
      { name: 'unread', run: (assertStepCurrent) => {
          assertStepCurrent();
          badge.forget(id);
          if (clearGhostUnread(id) !== null) publishUninstallStep(id, 'ghosts:badge', { ghostId: id, unread: false });
        } },
      // Works in the library survive uninstall. Mark only an existing default vault,
      // never synthesize a fresh vault during uninstall or while held/reinstalled.
      { name: 'library-orphan', run: async (assertStepCurrent) => {
          const vault = new LibraryVault({ rootDir: () => root('libraries', id), ghostId: id, log });
          const failure = await vault.markExistingOrphaned(name, { assertCurrent: assertStepCurrent });
          if (failure) log.warn('plugin library orphan marker unavailable', { id, errorCode: failure.errorCode });
        } },
    ];
  }
  async function runUninstallCleanup(
    id: string, ghostId: string, name: string, generation: number,
    finishMarketUninstall: (() => unknown) | null | undefined,
  ): Promise<void> {
    const entry = { ghostId, generation, steps: uninstallCleanupSteps(id, name, finishMarketUninstall) };
    deferredUninstallCleanup.set(id, entry);
    const pending = await settleUninstallCleanup(id, entry);
    if (pending) {
      log.warn('plugin post-uninstall cleanup deferred until resume', { id, pending });
      // 若此刻已无 hold/恢复窗口，这条待办等不到下一次 resume：立即独立排队再消费一次，
      // 让晚到的登记在本轮安装链之后清净。仍有 hold 时交给 resume 负责，避免重复调度。
      if (canWritePluginProjection()) {
        void flushDeferredUninstallCleanup().catch(error => {
          log.warn('plugin deferred post-uninstall cleanup failed', { error: String(error) });
        });
      }
    }
  }
  /** Replay only for the original account, serialized with install changes, while the instance stays gone. */
  async function flushDeferredUninstallCleanup(recoveryPause?: Pause): Promise<void> {
    for (const [id, entry] of [...deferredUninstallCleanup]) {
      await scheduleInstallationChange(() => withGhostInstallLock(entry.ghostId, async () => {
        if (deferredUninstallCleanup.get(id) !== entry) return;
        await settleUninstallCleanup(id, entry, recoveryPause);
      }));
    }
  }
  function requireInstallation(id: string, approval: string) {
    const ghost = findGhost(id);
    if (!ghost || installedGhostStoragePart(ghost) !== id ||
        ghostInstallApprovalToken(ghost.approval) !== approval)
      throwIpcError('PRECONDITION_FAILED', 'Plugin installation changed');
    return ghost;
  }
  async function uninstall(id: string, approval: string, checkPeer: () => void) {
    const available = captureManagementMutation();
    const generation = getActiveAppSession().generation;
    const check = () => { checkPeer(); available(); };
    const ghost = requireInstallation(id, approval);
    await scheduleInstallationChange(() => withGhostInstallLock(ghost.manifest.id, async () => {
      check();
      const target = requireInstallation(id, approval);
      const finishMarketUninstall = identity.prepareLocalUninstall(target, options.ownerId);
      const release = mutation.acquire();
      let committed = false;
      try {
        await stopInstallation(id);
        await options.manager.runExclusiveMutation(async manager => {
          check();
          if (requireInstallation(id, approval).dir !== target.dir)
            throwIpcError('PRECONDITION_FAILED', 'Plugin installation changed');
          const db = getDbClient();
          await revealAllPluginHiddenTasks(db, id, sessionId =>
            setSessionHidden({ sessionId, db, hidden: false, assertCurrent: check }));
          check();
          await revokePluginTaskOwnership(db, id);
          const result = await manager.uninstall(installedGhostPhysicalRelId(target), {
            cleanupPrivateState: true, assertCurrent: check,
          });
          if ('rejection' in result) throwHostPluginMutationError(result.rejection);
          committed = true;
        });
        suspended.delete(id);
        await runUninstallCleanup(id, target.manifest.id, target.manifest.name, generation, finishMarketUninstall);
      } finally {
        try { if (!committed) await restoreAfterRejectedChange(id); }
        finally { release(); }
      }
    }));
  }
  const prepareAgentPluginUninstall = createAgentPluginUninstallPreparer(
    () => {
      assertPluginAvailable();
      return availableGhostsIn(() => options.manager, { readOnly: true });
    },
    ghost => {
      const checkOwner = captureManagementMutation();
      return bindAgentPluginUninstall(ghost, id => findGhostForInstanceIdIn(identityLookup, id),
        (id, approval, assertCurrent) => uninstall(id, approval, () => { checkOwner(); assertCurrent(); }));
    },
  );
  function assertLocalPackageUpdate(ghost: InstalledGhost, inspected: InspectedPackage) {
    const pendingUninstall = options.manager.startupUninstallRejection(installedGhostPhysicalRelId(ghost));
    if (pendingUninstall) throwHostPluginInstallError(pendingUninstall);
    const id = installedGhostStoragePart(ghost);
    const receipt = ghost.approval.state === 'approved'
      ? options.manager.readApprovedInstallReceipt(id, ghost.approval.revision) : null;
    const market = identity.marketInstallation(ghost);
    if (ghost.namespace !== LOCAL_PLUGIN_NAMESPACE || ghost.builtin || market?.installed ||
        classifyGhostLocalUpdateSource({
          existingSourceChanged: false, nextInstallOrigin: 'manual', previousApprovedReceipt: receipt,
          inspectedPackage: { ghostId: inspected.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE,
            packageSha256: inspected.packageSha256, trust: inspected.trust },
        }).sourceChanged)
      throwIpcError('PRECONDITION_FAILED', 'Use the original source to update this plugin');
  }
  async function updateLocalPackage(
    file: string, existing: InstalledGhost, inspected: InspectedPackage,
    consent: GhostInstallConsentDecision, check: () => void,
  ) {
    const id = installedGhostStoragePart(existing);
    const token = ghostInstallApprovalToken(existing.approval);
    await scheduleInstallationChange(() => withGhostInstallLock(inspected.manifest.id, async () => {
      check();
      const previous = requireInstallation(id, token);
      assertLocalPackageUpdate(previous, inspected);
      const approval = verifyGhostPackageApproval(consent, previous, inspected.manifest, inspected.packageSha256);
      assertGhostEngineInterruptionConsent(consent, previous);
      const release = mutation.acquire();
      let committed = false;
      let safeToResume = true;
      try {
        await stopInstallation(id, 'plugin-update');
        check();
        if (requireInstallation(id, token).dir !== previous.dir)
          throwIpcError('PRECONDITION_FAILED', 'Plugin installation changed');
        const result = await options.manager.update(file, {
          ...approval,
          expectedInstalledApproval: token, expectedInstalledInstanceId: id,
          expectedPackageSha256: inspected.packageSha256, namespace: LOCAL_PLUGIN_NAMESPACE,
          installOrigin: 'manual',
          withCredentialMutation: run => authorization.withMutationLock(id, run),
          beforePackageCommit: () => {
            check();
            return authorization.oauth.prepareAccountsForChangedClients(previous.manifest, inspected.canonicalManifest, id);
          },
        });
        if ('rejection' in result) {
          safeToResume = !(result.rejection.code === 'io' && result.rejection.rollbackFailed);
          throwHostPluginInstallError(result.rejection);
        }
        committed = true;
        suspended.delete(id);
        runtime.resetFuse(id);
        await reconcile().catch(() => log.warn('plugin runtime reconciliation after update failed'));
      } finally {
        try { if (!committed && safeToResume) await restoreAfterRejectedChange(id); }
        finally { release(); }
      }
    }));
  }
  async function dispose() {
    closed = true; stopSignal.abort(); runtime.destroyAll();
    stopGithubSetupOnOwnerChange();
    if (activeRuntimeProbe === runtimeProbe) {
      activeRuntimeProbe = null;
      setPluginRuntimeProbe(null);
    }
    reconcilePluginHarnesses([]);
    fsSlot.disposeAll();
    const errors: unknown[] = [];
    const finish = async (work: () => Promise<unknown>) => { try { await work(); } catch (error) { errors.push(error); } };
    await finish(() => githubSetup.cancel());
    await finish(() => network.disposeAll());
    await finish(() => browserExtensions.dispose());
    await finish(() => authorization.close());
    await finish(() => installationChanges);
    await finish(() => reconciliation);
    await finish(() => download.stopAndWait());
    await finish(() => sandbox.close());
    await Promise.all([...known.keys()].map(id => finish(() => node.stopAndWait(id))));
    node.destroyAll();
    while (pending.size) await Promise.allSettled([...pending]);
    await finish(() => cards.flushWrites());
    await finish(() => mutation.waitForIdle());
    await finish(() => library.disposeAll());
    await finish(() => assets.close());
    if (errors.length) throw new AggregateError(errors, 'Plugin runtime cleanup failed');
  }
  const stopGithubSetupOnOwnerChange = onAppSessionInvalidated(() => { void githubSetup.cancel(); });
  const gitlabIdentity = createPluginLogicalIdentity(null, 'cindy-gitlab');
  const gitlabConnection = 'gitlab_conn';
  const readGitlabPlugin = () => {
    if (!current()) return null;
    const plugin = findInstalledGhostByIdentity(options.manager.listReadOnly(), gitlabIdentity);
    if (!plugin?.enabled || plugin.approval?.state !== 'approved'
      || suspended.has(installedGhostStoragePart(plugin))
      || (!getAppCapabilities().canUseCindyAccountServices && ghostRequiresCindyAccount(plugin.manifest))
      || !plugin.manifest.network?.connections?.some(declaration => declaration.key === gitlabConnection)) return null;
    return plugin;
  };
  const captureGitlabCredentialReader = () => {
    const plugin = readGitlabPlugin();
    if (!plugin) return null;
    const instance = installedGhostStoragePart(plugin);
    const isTargetCurrent = () => current() && !suspended.has(instance)
      && (getAppCapabilities().canUseCindyAccountServices || !ghostRequiresCindyAccount(plugin.manifest))
      && options.manager.isReadOnlyRosterTargetCurrent(plugin);
    return (host: string) => {
      if (!isTargetCurrent()) return null;
      const credential = authorization.connections.captureTokenByHost(instance, gitlabConnection, host);
      if (!credential) return null;
      return { token: credential.token, isCurrent: () => isTargetCurrent() && credential.isCurrent() };
    };
  };
  return {
    list: () => options.manager.listAsync(), listAvailableGhosts, reconcile, cards, mailCards, library, fsSlot, storage, network, secret, node, authorization,
    captureGitlabCredentialReader,
    async readGithubConnection(fallback?: { instanceId: string; key: string }): Promise<GithubConnectionState> {
      assertCurrent();
      ghTokenSource.invalidate();
      const gh = await ghTokenSource.readTokenDetailed();
      assertCurrent();
      const result = await githubConnection({
        readGh: async () => gh.ok ? gh.token : null,
        readFallback: () => current() && fallback ? secret.readGhostSecret(fallback.instanceId, fallback.key) : null,
        fetch: (url, init) => hostOutbound.outboundFetch(url, {
          ...init, signal: AbortSignal.any([stopSignal.signal, ...(init?.signal ? [init.signal] : [])]),
        }),
      });
      assertCurrent();
      if (result.status === 'missing' && !gh.ok && (gh.reason === 'gh-timeout' || gh.reason === 'gh-exec-failed')) {
        return { status: 'network', source: 'gh-cli' };
      }
      return result;
    },
    async startGithubDeviceFlow(options?: GithubSetupStartOptions, signal?: AbortSignal): Promise<GithubDeviceFlowResult> {
      if (!current() || signal?.aborted) return { status: 'cancelled' };
      const result = await githubSetup.startDeviceFlow(options, signal);
      return current() ? result : { status: 'cancelled' };
    },
    browserExtensions, taskPlugins, kv,
    readPublishedModels: (id: string) => (current() ? models.read(id) : {}),
    availableGhosts: () => (current() ? identityLookup.availableGhosts().map(withSuspension) : []),
    /**
     * Held-profile reads use these: the same roster rules, with
     * the instance registry projected in memory so a read cannot rebuild it.
     */
    availableGhostsReadOnly: (projection: { roster?: readonly InstalledGhost[]; locale?: SupportedLocale } = {}) => (current()
      ? availableGhostsIn(() => options.manager, { readOnly: true, ...projection }).map(withSuspension) : []),
    isAvailableForSession: (id: string) => current() && identityLookup.isGhostAvailableForActiveSession(id),
    isAvailableForSessionReadOnly: (id: string, roster?: readonly InstalledGhost[]) => current()
      && isGhostAvailableForSessionIn(options.manager, id, { readOnly: true, roster }),
    ownerId: options.ownerId,
    profileDir: options.profileDir,
    root,
    appContext: options.appContext,
    publish,
    async reload(id: string): Promise<{ state: string }> {
      const assertRunEpoch = captureManagementMutation();
      if (!identityLookup.isGhostAvailableForActiveSession(id)) {
        throwIpcError('NOT_FOUND', `未装入意识 ${id}`);
      }
      const ghost = getGhost(id);
      if (!ghost) throwIpcError('NOT_FOUND', `未装入意识 ${id}`);
      if (!ghost.enabled) throwIpcError('INVALID_PARAMS', `意识 ${id} 处于沉睡态`);
      const storagePart = installedGhostStoragePart(ghost);
      const expectedRevision = revision(ghost);
      runtime.resetFuse(storagePart);
      const result = await runtime.spawn(ghost);
      // Starting crosses an await: the original delivery generation and installation
      // revision must still hold, so a full hold->resume cycle or replacement cannot
      // let this call borrow a later runtime under the same key.
      assertRunEpoch();
      if (revision(getGhost(storagePart)) !== expectedRevision) {
        throwIpcError('PRECONDITION_FAILED', 'Plugin installation changed');
      }
      if (!result.ok) throwIpcError('INTERNAL', result.reason);
      const state = runtime.stateOf(storagePart);
      // 'starting' is an honest concurrent answer; a stopped or missing sandbox is not.
      if (state !== 'running' && state !== 'starting') throwIpcError('INTERNAL', '意识未能启动');
      return { state };
    },
    legacyPluginApprovals: () => current() ? legacyApprovals : null,
    manager: options.manager, getGhost, getGhostReadOnly, readOnlyGhostLookup, readOnlyRoster, getHostToolGhost, verifyPluginApp, current, assertCurrent, assertPluginAvailable, pluginPauseFailure, dispatcher, handoff, files,
    /** Built-in and approved plugin Skills, as Desktop's listCindyManagedSkills. */
    listManagedSkills: () => managedSkills.listCindyManagedSkills(),
    verifySkillSnapshot: async (expected: ApprovedPluginSkillSnapshot) => (await listApprovedPluginSkills(expected)).length === 1,
    identity,
    async cleanupUninstalledSource(part: string, context: GhostUninstallStateContext) {
      const pause = uninstallRecovery.getStore();
      const check = () => {
        if (pause) {
          assertCurrent();
          if (desktopPause) throw holdError(desktopPause.reason);
          if (pause !== restoring || options.isProfileHeld?.()) throw new Error('Plugin recovery was superseded');
        } else {
          assertPluginAvailable();
        }
        context.assertCurrent();
      };
      check();
      const release = mutation.acquire();
      try {
        await authorization.cleanupSourceReferences(part, check);
        check();
        if (context.cleanupPrivateState) return await cleanupUninstalledData(part, check);
        // Older journals had no explicit request to clear the user's data.
        removeGhostKvBestEffort(harnesses, part, log);
        await forgetPluginEngineAccountsOfPlugin(part, check).catch(error =>
          log.warn('plugin engine account cleanup failed', { part, error: error instanceof Error ? error.message : String(error) }));
        check();
      } finally { release(); }
    },
    captureMutationOwner() { assertPluginAvailable(); return getActiveAppSession(); },
    acquireMutationLease(expected: ActiveAppSession) {
      assertPluginAvailable();
      const active = getActiveAppSession();
      if (active.mode !== expected.mode || active.dataOwnerId !== expected.dataOwnerId || active.generation !== expected.generation)
        throw new Error('PLUGIN_OWNER_CHANGED');
      return mutation.acquire();
    },
    runtimeStates: () => ({ states: runtime.listStates() }),
    callTool(request: Parameters<GhostPipeDispatcher['callGhostTool']>[0]) {
      assertCurrent();
      return track(dispatcher.callGhostTool(request));
    },
    async openPage(id: string, file: string) {
      assertPluginAvailable();
      if (chromiumFailure) throwIpcError('UNSUPPORTED_CAPABILITY', chromiumFailure.message);
      const ghost = getGhost(id);
      if (!ghost?.enabled) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      return sandbox.openPage(ghost, file);
    },
    pauseForDesktop, resumeAfterDesktop,
    setEnabled, uninstall, prepareAgentPluginUninstall, captureManagementMutation, assertLocalPackageUpdate, updateLocalPackage,
    close() { return closing ??= dispose(); },
  };
}
