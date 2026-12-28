import { createProjectPluginContexts, type ProjectSelection, type ProjectSkillUpdate } from '../../../desktop/src/main/skillhub/projectCapabilitiesCore.js';
import { invalidateAgentSkillListCache } from '../../../desktop/src/main/maker-ipc/agentSkillListCacheCore.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getAppCapabilities } from '../../../desktop/src/main/appCapabilities.js';
import { verifiedHandoffDirectory } from '../../../desktop/src/main/cindy-brain/handoffFolder.js';
import { listReusableAccounts } from '../../../desktop/src/main/cindy-brain/listReusableAccounts.js';

import type { GhostReadmeContent } from '@cindy/plugin-protocol';
import type { HostIpcFocusRequest, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type {
  GhostControlPointCandidate,
  GhostControlPointId,
  GhostControlPointInfo,
  GhostEventSourceCandidate,
  GhostPickerModel,
  GhostSetupStatus,
  InstalledGhost,
} from '../../../desktop/src/shared/ghost.js';
import { ghostInstallApprovalToken, ghostRequiresCindyAccount, isGhostControlPointId } from '../../../desktop/src/shared/ghost.js';
import { modernLocaleOf, type SupportedLocale } from '../../../desktop/src/shared/locale.js';
import {
  projectGhostComposerEntries,
  type GhostComposerEntry,
} from '../../../desktop/src/shared/ghostComposer.js';
import type { HomePluginRecommendationsSnapshot } from '../../../desktop/src/shared/homePluginRecommendations.js';
import {
  findInstalledGhostByInstanceId, installedGhostStoragePart, resolvePluginInstanceQuery,
  isGhostInstanceId,
} from '../../../desktop/src/shared/pluginIdentity.js';
import {
  listBuiltinSeedIds,
  listEnterpriseSeedIds,
  listRestorableBuiltinGhosts,
  type ProvisionIdentity,
  type RestorableBuiltinGhost,
} from '../../../desktop/src/main/cindy-brain/builtinGhostProvisioner.js';
import { parseCardHeightReport } from '../../../desktop/src/main/cindy-brain/cardService.js';
import {
  isPluginTaskAgentDeviceId,
  isUnchangedSavedRemotePluginTaskRoute,
} from '../../../desktop/src/shared/pluginTasks.js';
import { prepareGhostCardHeightUpdate } from '../../../desktop/src/main/cindy-brain/cardStoreDb.js';
import {
  isPluginFileOpenerEnabled,
  setPluginFileOpenerEnabled,
} from '../../../desktop/src/main/cindy-brain/fileOpenerPrefs.js';
import { readGhostReadmeFromDir } from '../../../desktop/src/main/cindy-brain/ghostReadme.js';
import {
  loadGhostRecentIds,
  markGhostRecentlyUsed,
} from '../../../desktop/src/main/cindy-brain/ghostRecentUsageStore.js';
import { buildGhostRecommendationSnapshot } from '../../../desktop/src/main/cindy-brain/ghostRecommendationSnapshot.js';
import {
  readGhostComposerOrderHints,
  readMarketGhostUpdatedAtById,
} from '../../../desktop/src/main/cindy-brain/ghostOrderMetadata.js';
import {
  consumeGhostRecommendationPriority,
  readGhostRecommendationEntries,
} from '../../../desktop/src/main/cindy-brain/ghostRecommendationStore.js';
import {
  getGhostControlPointInfo,
  listGhostControlPointCandidates,
  listGhostEventSourceCandidates,
  listGhostPickerModels,
  listGhostUiPrompts,
  type GhostUiPromptSummary,
} from '../../../desktop/src/main/cindy-brain/ghostRuntimeQueriesCore.js';
import { handleGhostSetupStatusRequest } from '../../../desktop/src/main/cindy-brain/ghostSetupStatus.js';
import { projectVisibleGhostUnread } from '../../../desktop/src/main/cindy-brain/ghostUnreadProjection.js';
import {
  clearGhostUnread,
  loadGhostUnread,
  type GhostUnreadEntry,
} from '../../../desktop/src/main/cindy-brain/ghostUnreadStore.js';
import {
  listDisabledGhostIdsForWorkdir,
  normalizeWorkdirKey,
  readAllDisabledGhostIdsByWorkdir,
  updateGhostWorkdirPolicy,
} from '../../../desktop/src/main/cindy-brain/ghostWorkdirPrefs.js';
import {
  readAllPluginTaskConfigsStrict,
  readPluginTaskConfig,
  setPluginTaskConfigValidator,
  validatePluginTaskConfig,
  writePluginTaskConfig,
  type PluginTaskConfig,
} from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import {
  readDeclinedPluginUiPrompts,
} from '../../../desktop/src/main/cindy-brain/pluginUiPreferences.js';
import {
  createGhostPrimarySessionFocusTracker,
  resolveGhostPrimarySessionId,
} from '../../../desktop/src/main/cindy-brain/subscriptionGateway.js';
import { createPluginBackgroundTaskHandlers, listPluginBackgroundTasks } from '../../../desktop/src/main/maker-ipc/pluginHiddenTasks.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { getTeamByWorkerSession } from '../../../desktop/src/main/localDb/orcaTeamStore.js';
import { getSessionRowSnapshot } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { createLogger, type Logger } from '../../../desktop/src/main/logger.js';
import { pluginEventSourceStatus } from '../../../desktop/src/main/scheduler-host/webhook/pluginEvents.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostPluginRuntime } from './runtime.js';

type PluginRuntime = Awaited<ReturnType<typeof createHostPluginRuntime>>;

export interface GhostMirrorsSnapshot {
  recommendations: HomePluginRecommendationsSnapshot;
  recentUsage: { ids: string[] };
  unread: { entries: GhostUnreadEntry[] };
  builtinStatus: {
    builtinIds: string[];
    enterpriseIds: string[];
    restorable: RestorableBuiltinGhost[];
  };
  workdirPrefs: {
    disabledByWorkdir: Record<string, string[]>;
  };
  errandPrefs: {
    byGhostId: Record<string, PluginTaskConfig>;
    auxiliaryModelLabel: string | null;
    ready: boolean;
  };
}

export interface HostGhostsIpcServiceDeps {
  getPlugins(): PluginRuntime | null;
  getMaker(): { getSession(id: string): { isTurnRunning(): boolean } | undefined | null } | null;
  getOwnerId(): string | null;
  getProvisionIdentity(): ProvisionIdentity | null;
  getBuiltinGhostsDir(): string;
  getAuxiliaryModelLabel(): string | null;
  assertWritable(): void;
  isOwnerCurrent(owner: HostIpcOwnerStamp): boolean;
  isOwnerBoundaryPending(): boolean;
  validateTaskConfig(config: PluginTaskConfig, previous?: PluginTaskConfig): Promise<void>;
  publishPush(channel: string, payload: unknown, owner: HostIpcOwnerStamp): void;
  log?: Logger;
}

export function createHostGhostsIpcService(deps: HostGhostsIpcServiceDeps) {
  const log = deps.log ?? createLogger('host-ghosts-ipc');
  const publishPush: HostGhostsIpcServiceDeps['publishPush'] = (channel, payload, owner) => {
    if (deps.isOwnerCurrent(owner) && !deps.isOwnerBoundaryPending()) deps.publishPush(channel, payload, owner);
  };

  setPluginTaskConfigValidator((config, previous) => deps.validateTaskConfig(config, previous));

  type WindowFocus = {
    runtime: PluginRuntime;
    current(): boolean;
    tracker: ReturnType<typeof createGhostPrimarySessionFocusTracker>;
    generation: number;
    prepared?: { ticket: string; sessionId: string | null; commit(signal: AbortSignal): Promise<boolean> };
  };
  const focus = new Map<string, WindowFocus>();
  const legacyFocus = new Map<string, WindowFocus>();
  const clearedFocusGenerations = new Map<string, number>();

  function focusGeneration(document: string): number {
    return focus.get(document)?.generation ?? clearedFocusGenerations.get(document) ?? 0;
  }

  function clearDocumentFocus(document: string, generation: number): void {
    if (generation <= focusGeneration(document)) return;
    focus.delete(document);
    clearedFocusGenerations.set(document, generation);
    deps.getPlugins()?.noteDocumentFocus?.(document, null);
  }

  function resetFocusTracker(): void {
    focus.clear();
    legacyFocus.clear();
    clearedFocusGenerations.clear();
  }

  function ensureFocusTracker(runtime: PluginRuntime, owner: HostIpcOwnerStamp, document: string,
    trackers: Map<string, WindowFocus>): WindowFocus {
    const existing = trackers.get(document);
    if (existing?.runtime === runtime && existing.current()) return existing;
    const assertRunEpoch = runtime.captureManagementMutation();
    const database = getCurrentDbClientSnapshot();
    const current = (): boolean => {
      if (trackers.get(document)?.current !== current || getCurrentDbClientSnapshot() !== database
        || !database || database.userId !== owner.dataOwnerId) return false;
      try {
        assertMutationStillValid(runtime, owner);
        assertRunEpoch();
        return true;
      } catch {
        return false;
      }
    };
    const tracker = createGhostPrimarySessionFocusTracker(
      (sessionId, isLatest) => current() && isLatest()
        ? resolveGhostPrimarySessionId(
          sessionId,
          id => current() && isLatest() ? getSessionRowSnapshot(id) : Promise.resolve(null),
          async workerId => current() && isLatest() ? (await getTeamByWorkerSession(workerId))?.leadSessionId ?? null : null,
        )
        : Promise.resolve(null),
      async (sessionId, claim, releaseRaw, isLatest) => {
        const mayDeliver = () => current() && isLatest();
        if (!mayDeliver()) return;
        let publish;
        try {
          publish = await runtime.taskPlugins.getGhostSubscriptionGateway().preparePublish('session');
        } catch {
          if (mayDeliver()) releaseRaw(true);
          return;
        }
        if (!mayDeliver()) return;
        if (!publish) {
          await claim();
          return;
        }
        const info = await runtime.taskPlugins.isGhostEligibleSession(sessionId, 'session-switch');
        if (!mayDeliver()) return;
        if (info.outcome !== 'eligible') {
          if (info.outcome === 'retry') releaseRaw();
          return;
        }
        await claim(() => {
          if (!mayDeliver()) return false;
          publish('did-session-switched', { sessionId, ...(info.workdir !== undefined && { workdir: info.workdir }) });
          return true;
        });
      },
    );
    const state = { runtime, current, tracker, generation: existing?.generation ?? 0 };
    if (trackers === legacyFocus) {
      trackers.delete(document);
      if (trackers.size >= 128) trackers.delete(trackers.keys().next().value!);
    }
    trackers.set(document, state);
    return state;
  }

  const projectContexts = createProjectPluginContexts();
  function projectCaller(ctx: import('@cindy/maker-shared/host-ipc-registry').HostIpcHandlerContext) {
    if (!ctx.callerDocument) throwIpcError('PERMISSION_DENIED', 'Missing document');
    return { picked: ctx.pickedProject, document: ctx.callerDocument, owner: ctx.owner.dataOwnerId, check() {
      if (!deps.isOwnerCurrent(ctx.owner) || deps.isOwnerBoundaryPending()) throwIpcError('OWNER_CHANGED', 'Account changed');
    } };
  }
  function requireRuntime(): PluginRuntime {
    const runtime = deps.getPlugins();
    if (!runtime || !runtime.current()) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin runtime is not ready');
    }
    return runtime;
  }

  function readSavedPluginTaskConfig(storagePart: string): PluginTaskConfig | null {
    try {
      return readPluginTaskConfig(storagePart, { allowMigrate: false });
    } catch {
      return null;
    }
  }

  function builtinSeedRootDirs(): string[] {
    const base = deps.getBuiltinGhostsDir();
    return [path.join(base, 'official'), path.join(base, 'xd')];
  }

  function uiLocaleOf(runtime: PluginRuntime): string {
    const appCtx = runtime.appContext();
    const ctx = appCtx.ok ? (appCtx.context as { uiLocale?: string; locale?: string }) : undefined;
    return ctx?.uiLocale ?? ctx?.locale ?? 'en';
  }

  function buildRecommendationsSnapshot(runtime: PluginRuntime): HomePluginRecommendationsSnapshot {
    try {
      const ghosts = runtime.availableGhostsReadOnly();
      return buildGhostRecommendationSnapshot(
        deps.getOwnerId(),
        ghosts,
        readGhostRecommendationEntries(),
        loadGhostRecentIds(),
        readMarketGhostUpdatedAtById(ghosts, runtime.root('plugin-market', 'ledger.v1.json')),
      );
    } catch {
      log.warn('ghost recommendation snapshot unavailable');
      return { ownerId: null, sources: [], recentIds: [], newlyInstalledId: null };
    }
  }

  function readVisibleUnread(runtime: PluginRuntime): GhostUnreadEntry[] {
    try {
      return projectVisibleGhostUnread(loadGhostUnread(), runtime.availableGhostsReadOnly());
    } catch (error) {
      log.warn('ghost unread read failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  function readMirrorsSnapshot(): GhostMirrorsSnapshot {
    const runtime = deps.getPlugins();
    if (!runtime || !runtime.current()) {
      return {
        recommendations: { ownerId: null, sources: [], recentIds: [], newlyInstalledId: null },
        recentUsage: { ids: [] },
        unread: { entries: [] },
        builtinStatus: { builtinIds: [], enterpriseIds: [], restorable: [] },
        workdirPrefs: { disabledByWorkdir: {} },
        errandPrefs: { byGhostId: {}, auxiliaryModelLabel: deps.getAuxiliaryModelLabel(), ready: false },
      };
    }

    let recentIds: string[] = [];
    try {
      recentIds = loadGhostRecentIds();
    } catch (error) {
      log.warn('ghost recent usage read failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    let builtinStatus: GhostMirrorsSnapshot['builtinStatus'] = {
      builtinIds: [],
      enterpriseIds: [],
      restorable: [],
    };
    try {
      const seedRootDirs = builtinSeedRootDirs();
      builtinStatus = {
        builtinIds: listBuiltinSeedIds(seedRootDirs).filter((id) => runtime.isAvailableForSessionReadOnly(id)),
        enterpriseIds: listEnterpriseSeedIds(seedRootDirs, log).filter((id) => runtime.isAvailableForSessionReadOnly(id)),
        restorable: listRestorableBuiltinGhosts({
          seedRootDirs,
          repoRootDir: runtime.root('cindy-brain'),
          identity: deps.getProvisionIdentity(),
          log,
        }).filter((ghost) => runtime.isAvailableForSessionReadOnly(ghost.id)),
      };
    } catch (error) {
      log.warn('ghost builtin status read failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    let disabledByWorkdir: Record<string, string[]> = {};
    try {
      disabledByWorkdir = readAllDisabledGhostIdsByWorkdir();
    } catch (error) {
      log.warn('ghost workdir prefs read failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    let errandPrefs: GhostMirrorsSnapshot['errandPrefs'] = {
      byGhostId: {},
      auxiliaryModelLabel: deps.getAuxiliaryModelLabel(),
      ready: false,
    };
    try {
      errandPrefs = {
        byGhostId: readAllPluginTaskConfigsStrict(),
        auxiliaryModelLabel: deps.getAuxiliaryModelLabel(),
        ready: true,
      };
    } catch (error) {
      log.warn('ghost errand prefs read failed; snapshot stays non-authoritative', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return {
      recommendations: buildRecommendationsSnapshot(runtime),
      recentUsage: { ids: recentIds },
      unread: { entries: readVisibleUnread(runtime) },
      builtinStatus,
      workdirPrefs: { disabledByWorkdir },
      errandPrefs,
    };
  }

  function listComposerGhosts(workingDir?: unknown): GhostComposerEntry[] {
    if (
      workingDir !== undefined &&
      (typeof workingDir !== 'string' || workingDir.length > 32_768 || workingDir.includes('\0'))
    ) {
      throwIpcError('INVALID_PARAMS', 'Invalid working directory');
    }
    const runtime = requireRuntime();
    const disabled =
      typeof workingDir === 'string' && workingDir.trim().length > 0
        ? listDisabledGhostIdsForWorkdir(workingDir)
        : [];
    const ghosts = runtime.availableGhostsReadOnly();
    return projectGhostComposerEntries(
      ghosts,
      disabled,
      readGhostComposerOrderHints(ghosts, runtime.root('plugin-market', 'ledger.v1.json')),
    );
  }

  function assertMutationStillValid(runtime: PluginRuntime, owner: HostIpcOwnerStamp): void {
    deps.assertWritable();
    if (!deps.isOwnerCurrent(owner) || deps.isOwnerBoundaryPending() || !runtime.current()) {
      throwIpcError('OWNER_CHANGED', 'Active account changed');
    }
    runtime.assertPluginAvailable();
  }

  function isBackgroundTaskPluginInstalled(runtime: PluginRuntime, pluginId: string): boolean {
    const { ghosts } = runtime.manager.readOnlyRoster();
    const exact = findInstalledGhostByInstanceId(ghosts, pluginId);
    return exact ? runtime.isAvailableForSessionReadOnly(installedGhostStoragePart(exact), ghosts)
      : resolvePluginInstanceQuery(runtime.availableGhostsReadOnly({ roster: ghosts }), pluginId).status === 'unique';
  }

  return {
    readMirrorsSnapshot,
    listComposerGhosts,
    onOwnerChanged: resetFocusTracker,
    dispose() {
      resetFocusTracker();
      setPluginTaskConfigValidator(async () => {
        throw new Error('模型服务尚未就绪，请稍后重试');
      });
    },

    listBackgroundTasks(id: unknown, { owner, registerReplyCheck }: Pick<HostIpcHandlerContext, 'owner' | 'registerReplyCheck'>) {
      const runtime = requireRuntime();
      const database = getCurrentDbClientSnapshot();
      const maker = deps.getMaker();
      if (!maker || !database || database.userId !== owner.dataOwnerId || runtime.ownerId !== owner.dataOwnerId) {
        throwIpcError('PRECONDITION_FAILED', 'Plugin task runtime is unavailable');
      }
      const current = () => deps.isOwnerCurrent(owner) && !deps.isOwnerBoundaryPending() && runtime.current()
        && database === getCurrentDbClientSnapshot() && maker === deps.getMaker();
      registerReplyCheck?.(current);
      return listPluginBackgroundTasks({
        currentDb: () => current() ? database.client : null,
        isInstalled: pluginId => isBackgroundTaskPluginInstalled(runtime, pluginId),
        isRunning: taskId => maker.getSession(taskId)?.isTurnRunning() === true,
      }, id);
    },

    revealBackgroundTask(id: unknown, taskId: unknown, { owner, registerReplyCheck }: Pick<HostIpcHandlerContext, 'owner' | 'registerReplyCheck'>) {
      const runtime = requireRuntime();
      assertMutationStillValid(runtime, owner);
      const database = getCurrentDbClientSnapshot();
      const maker = deps.getMaker();
      if (!maker || !database || database.userId !== owner.dataOwnerId || runtime.ownerId !== owner.dataOwnerId) {
        throwIpcError('PRECONDITION_FAILED', 'Plugin task runtime is unavailable');
      }
      const current = () => deps.isOwnerCurrent(owner) && !deps.isOwnerBoundaryPending() && runtime.current()
        && database === getCurrentDbClientSnapshot() && maker === deps.getMaker();
      registerReplyCheck?.(current);
      return createPluginBackgroundTaskHandlers({
        currentDb: () => current() ? database.client : null,
        isInstalled: pluginId => isBackgroundTaskPluginInstalled(runtime, pluginId),
        isRunning: sessionId => maker.getSession(sessionId)?.isTurnRunning() === true,
        setHidden: input => {
          assertMutationStillValid(runtime, owner);
          if (!current()) throwIpcError('OWNER_CHANGED', 'Active account changed');
          return runtime.setSessionHidden({
            ...input,
            assertCurrent: () => {
              assertMutationStillValid(runtime, owner);
              input.assertCurrent();
            },
          });
        },
      }).reveal(id, taskId);
    },

    async activateBrowser(id: string, owner: HostIpcOwnerStamp, signal?: AbortSignal): Promise<{ ok: boolean }> {
      if (!isGhostInstanceId(id)) {
        throwIpcError('INVALID_PARAMS', 'Invalid plugin instance');
      }
      const runtime = requireRuntime();
      assertMutationStillValid(runtime, owner);
      signal?.throwIfAborted();
      const assertRunEpoch = runtime.captureManagementMutation();
      const assertAdmission = () => {
        assertMutationStillValid(runtime, owner);
        assertRunEpoch();
        signal?.throwIfAborted();
      };
      assertAdmission();
      if (!runtime.isAvailableForSession(id)) {
        throwIpcError('NOT_FOUND', `意识 ${id} 未安装`);
      }
      const ok = await runtime.browserExtensions.activate(id, assertAdmission);
      assertAdmission();
      return { ok };
    },

    reportCardHeight(
      callId: string,
      height: number,
      owner: HostIpcOwnerStamp,
      signal?: AbortSignal,
    ): { ok: true } {
      const parsed = parseCardHeightReport(callId, height);
      if (!parsed.ok) {
        throwIpcError('INVALID_PARAMS', parsed.error);
      }
      const runtime = requireRuntime();
      assertMutationStillValid(runtime, owner);
      const assertRunEpoch = runtime.captureManagementMutation();
      const database = getCurrentDbClientSnapshot();
      if (!database) return { ok: true };
      const update = prepareGhostCardHeightUpdate(parsed.callId, parsed.height, database.client.drizzle);
      signal?.throwIfAborted();
      assertMutationStillValid(runtime, owner);
      assertRunEpoch();
      if (database !== getCurrentDbClientSnapshot() || database.userId !== owner.dataOwnerId) {
        throwIpcError('PRECONDITION_FAILED', 'Plugin card database changed');
      }
      try {
        update.run();
      } catch (err) {
        log.warn('ghosts:card:report-height failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return { ok: true };
    },

    clearUnread(id: string, seenAt: number | undefined, owner: HostIpcOwnerStamp): { ok: true } {
      if (!isGhostInstanceId(id)) {
        throwIpcError('INVALID_PARAMS', 'id must be a valid Ghost id');
      }
      if (seenAt !== undefined && (!Number.isFinite(seenAt))) {
        throwIpcError('INVALID_PARAMS', 'seenAt must be a finite number when provided');
      }
      const runtime = requireRuntime();
      assertMutationStillValid(runtime, owner);
      try {
        if (clearGhostUnread(id, seenAt) !== null) {
          publishPush('ghosts:badge', { ghostId: id, unread: false }, owner);
        }
      } catch (error) {
        log.warn('ghost unread clear failed', {
          ghostId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return { ok: true };
    },

    listControlPointCandidates(point: string, locale?: SupportedLocale): GhostControlPointCandidate[] {
      if (!isGhostControlPointId(point)) {
        throwIpcError('INVALID_PARAMS', 'unknown control point');
      }
      const runtime = requireRuntime();
      return listGhostControlPointCandidates(runtime.availableGhostsReadOnly({ locale }), point);
    },

    getControlPoints(id: string): GhostControlPointInfo[] {
      const runtime = requireRuntime();
      const roster = runtime.manager.listReadOnly();
      if (!runtime.isAvailableForSessionReadOnly(id, roster)) {
        throwIpcError('NOT_FOUND', `意识 ${id} 未安装`);
      }
      return getGhostControlPointInfo(runtime.availableGhostsReadOnly({ roster }), id).filter((point) => point.declared);
    },

    async setErrandPrefs(
      ghostId: string,
      config: PluginTaskConfig | null,
      owner: HostIpcOwnerStamp,
      signal?: AbortSignal,
    ): Promise<{ config: PluginTaskConfig }> {
      const runtime = requireRuntime();
      signal?.throwIfAborted();
      assertMutationStillValid(runtime, owner);
      const assertRunEpoch = runtime.captureManagementMutation();
      const expectedOwner = runtime.captureMutationOwner();
      const target = runtime.getGhostReadOnly(ghostId);
      if (!target) throwIpcError('NOT_FOUND', '插件实例已变化，请刷新后重试');
      const storagePart = installedGhostStoragePart(target);
      const previous = isPluginTaskAgentDeviceId(config?.agentDeviceId)
        ? readSavedPluginTaskConfig(storagePart) : null;
      const retainsSavedRemoteRoute = isUnchangedSavedRemotePluginTaskRoute(previous, config);
      try {
        await validatePluginTaskConfig(config, previous);
      } catch (error) {
        signal?.throwIfAborted();
        throwIpcError('INVALID_PARAMS', error instanceof Error ? error.message : '任务配置不可用');
      }
      assertMutationStillValid(runtime, owner);
      assertRunEpoch();
      signal?.throwIfAborted();
      const release = runtime.acquireMutationLease(expectedOwner);
      try {
        assertMutationStillValid(runtime, owner);
        assertRunEpoch();
        const ghost = runtime.getGhostReadOnly(ghostId);
        if (!ghost || installedGhostStoragePart(ghost) !== storagePart) {
          throwIpcError('NOT_FOUND', '插件实例已变化，请刷新后重试');
        }
        if (retainsSavedRemoteRoute && !isUnchangedSavedRemotePluginTaskRoute(previous, readSavedPluginTaskConfig(storagePart))) {
          throwIpcError('PRECONDITION_FAILED', '已保存的运行位置或模型已变化，请刷新后重试');
        }
        signal?.throwIfAborted();
        const written = writePluginTaskConfig(storagePart, config);
        publishPush('ghosts:errand-prefs-changed', {
          ghostId: storagePart,
          config: written,
          auxiliaryModelLabel: deps.getAuxiliaryModelLabel(),
        }, owner);
        return { config: written };
      } finally {
        release();
      }
    },

    listEventSources(locale?: SupportedLocale): GhostEventSourceCandidate[] {
      const runtime = requireRuntime();
      return listGhostEventSourceCandidates(
        runtime.availableGhostsReadOnly({ locale }),
        (plugin) => pluginEventSourceStatus(plugin).state,
      );
    },

    getFileOpener(ghostId: string): { declared: boolean; enabled: boolean } {
      const runtime = requireRuntime();
      const ghost = runtime.getGhostReadOnly(ghostId);
      if (!ghost?.approvedFileOpenerExtensions?.length) {
        return { declared: false, enabled: false };
      }
      return { declared: true, enabled: isPluginFileOpenerEnabled(installedGhostStoragePart(ghost)) };
    },

    async setFileOpener(
      ghostId: string,
      enabled: boolean,
      owner: HostIpcOwnerStamp,
      signal?: AbortSignal,
    ): Promise<{ declared: boolean; enabled: boolean }> {
      signal?.throwIfAborted();
      const runtime = requireRuntime();
      assertMutationStillValid(runtime, owner);
      const assertRunEpoch = runtime.captureManagementMutation();
      const expectedOwner = runtime.captureMutationOwner();
      const release = runtime.acquireMutationLease(expectedOwner);
      try {
        assertMutationStillValid(runtime, owner);
        const ghost = runtime.getGhost(ghostId);
        if (!ghost?.approvedFileOpenerExtensions?.length) {
          throwIpcError('NOT_FOUND', '插件实例已变化，请刷新后重试');
        }
        const storagePart = installedGhostStoragePart(ghost);
        const assertWritable = () => {
          signal?.throwIfAborted();
          assertMutationStillValid(runtime, owner);
          assertRunEpoch();
          const current = runtime.getGhost(ghostId);
          if (!current?.approvedFileOpenerExtensions?.length || installedGhostStoragePart(current) !== storagePart) {
            throwIpcError('NOT_FOUND', '插件实例已变化，请刷新后重试');
          }
        };
        await setPluginFileOpenerEnabled(storagePart, enabled, assertWritable);
        assertWritable();
        return { declared: true, enabled };
      } finally {
        release();
      }
    },

    markUsed(id: string, owner: HostIpcOwnerStamp): { ids: string[] } {
      if (!isGhostInstanceId(id)) {
        throwIpcError('INVALID_PARAMS', 'id must be a valid Ghost id');
      }
      const runtime = requireRuntime();
      assertMutationStillValid(runtime, owner);
      if (!runtime.getGhost(id)) {
        throwIpcError('NOT_FOUND', `意识 ${id} 未安装`);
      }
      try {
        consumeGhostRecommendationPriority(id);
      } catch {
        log.warn('ghost recommendation priority cleanup unavailable', { id });
      }
      try {
        const ids = markGhostRecentlyUsed(id);
        publishPush('ghosts:recent-usage-changed', { ids }, owner);
        publishPush('ghosts:recommendations-changed', buildRecommendationsSnapshot(runtime), owner);
        return { ids };
      } catch (error) {
        log.warn('ghost recent usage write failed', {
          id,
          error: error instanceof Error ? error.message : String(error),
        });
        return { ids: [] };
      }
    },

    listPickerModels(locale?: SupportedLocale): GhostPickerModel[] {
      const runtime = requireRuntime();
      const resourceLocale = locale ? modernLocaleOf(locale) : undefined;
      return listGhostPickerModels(
        runtime.availableGhostsReadOnly({ locale: resourceLocale }),
        runtime.readPublishedModels,
        resourceLocale ?? uiLocaleOf(runtime),
      );
    },

    handoffFolder(id: string, key: string, identity: string, owner: HostIpcOwnerStamp,
      checkBeforeReply?: (check: () => boolean) => void) {
      if (!isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
      const runtime = deps.getPlugins();
      if (!runtime) return null;
      const read = () => {
        if (deps.getPlugins() !== runtime || !runtime.current() || deps.isOwnerBoundaryPending() || !deps.isOwnerCurrent(owner)) return null;
        if (runtime.manager.readHandoffStorageKey(id, manifest =>
          getAppCapabilities().canUseCindyAccountServices || !ghostRequiresCindyAccount(manifest)) !== key) return null;
        return verifiedHandoffDirectory(runtime.handoff.currentRoot(), key, identity);
      };
      const folder = read();
      if (folder) checkBeforeReply?.(() => read() === folder);
      return folder;
    },

    async readReadme(
      id: string,
      locale: string | null | undefined,
    ): Promise<GhostReadmeContent | null> {
      if (!isGhostInstanceId(id)) {
        throwIpcError('INVALID_PARAMS', '非法插件 id');
      }
      const runtime = requireRuntime();
      const ghost = runtime.getGhostReadOnly(id);
      if (!ghost?.manifest.readme) return null;
      const effectiveLocale =
        typeof locale === 'string' && locale.length > 0 && locale.length <= 32
          ? locale
          : uiLocaleOf(runtime);
      return readGhostReadmeFromDir(ghost.dir, ghost.manifest, effectiveLocale);
    },

    async reload(id: string, owner: HostIpcOwnerStamp): Promise<{ state: string }> {
      const runtime = requireRuntime();
      assertMutationStillValid(runtime, owner);
      const result = await runtime.reload(id);
      if (!deps.isOwnerCurrent(owner) || !runtime.current()) {
        throwIpcError('OWNER_CHANGED', 'Active account changed');
      }
      return result;
    },

    async noteSessionFocused(sessionId: string | null | undefined, owner: HostIpcOwnerStamp, signal: AbortSignal,
      document = '', request?: HostIpcFocusRequest): Promise<string | undefined> {
      if (request && !request.ticket && sessionId === null) {
        signal.throwIfAborted();
        if (!deps.isOwnerCurrent(owner) || deps.isOwnerBoundaryPending()) {
          throwIpcError('OWNER_CHANGED', 'Active account changed');
        }
        clearDocumentFocus(document, request.generation);
        return;
      }
      const runtime = requireRuntime();
      assertMutationStillValid(runtime, owner);
      const normalized =
        typeof sessionId === 'string' && sessionId.trim().length > 0 && sessionId.trim().length <= 128
          ? sessionId.trim()
          : null;
      signal.throwIfAborted();
      if (request?.ticket) {
        const state = focus.get(document);
        const prepared = state?.prepared;
        if (!state?.current() || request.generation !== state.generation || prepared?.ticket !== request.ticket
          || prepared.sessionId !== normalized) return;
        state.prepared = undefined;
        await prepared.commit(signal);
        return;
      }
      if (request) {
        if (normalized === null) {
          clearDocumentFocus(document, request.generation);
          return;
        }
        if (request.generation <= focusGeneration(document)) return;
      }
      runtime.noteDocumentFocus?.(document, normalized);
      const state = ensureFocusTracker(runtime, owner, document, request ? focus : legacyFocus);
      const generation = state.generation = request?.generation ?? state.generation + 1;
      if (request) clearedFocusGenerations.delete(document);
      state.prepared = undefined;
      let ticket: string | undefined;
      await state.tracker.note(normalized, signal, request && (commit => {
        if (!state.current() || state.generation !== generation) return;
        ticket = randomUUID();
        state.prepared = { ticket, sessionId: normalized, commit };
      }));
      return ticket;
    },

    reusableAccounts(id: string, locale: SupportedLocale | undefined, registerReplyCheck: (check: () => boolean) => void) {
      if (!isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', 'Invalid plugin instance');
      const runtime = requireRuntime();
      const read = () => {
        runtime.assertCurrent();
        const roster = runtime.readOnlyRoster(locale);
        const available = (key: string) => runtime.isAvailableForSessionReadOnly(key, roster.ghosts);
        if (!available(id)) throwIpcError('PERMISSION_DENIED', 'This Plugin requires a Cindy account.');
        const ghost = roster.lookup(id);
        if (!ghost) throwIpcError('NOT_FOUND', 'Plugin not found');
        const visible = runtime.availableGhostsReadOnly({ roster: roster.ghosts });
        const views = runtime.authorization.reuseViews({
          lookup: key => available(key) ? roster.lookup(key) : null, readFacts: roster.readFacts,
        }, visible.map(installedGhostStoragePart));
        const groups = listReusableAccounts(id, ghost, () => views.saved, () => views.oauth);
        const ids = new Set([id, ...groups.flatMap(group => group.options.map(option => option.instanceKey))]);
        const revisions = Array.from(ids, key => {
          const item = roster.lookup(key)!;
          return [installedGhostStoragePart(item), item.dir, item.enabled, ghostInstallApprovalToken(item.approval)];
        });
        return { groups, revisions };
      };
      const captured = read();
      registerReplyCheck(() => isDeepStrictEqual(captured, read()));
      return captured.groups;
    },

    getSetupStatus(id: string, locale?: SupportedLocale): GhostSetupStatus {
      const runtime = requireRuntime();
      let ghost: InstalledGhost | null = null;
      const roster = runtime.readOnlyRoster(locale);
      const oauth = runtime.authorization.oauthReadOnly(roster);
      return handleGhostSetupStatusRequest({
        id,
        getRuntimeManifest: (ghostId) => {
          ghost = roster.lookup(ghostId);
          return ghost?.manifest ?? null;
        },
        probesFor: (runtimeManifest) => {
          const ghostId = ghost ? installedGhostStoragePart(ghost) : runtimeManifest.id;
          let kvSnapshot: Record<string, unknown> | null = null;
          return {
            secretSaved: (key) => runtime.secret.ghostSecretSaved(ghostId, key),
            oauthStatus: (key) => {
              const decl = runtimeManifest.network?.secrets?.find((s) => s.key === key)?.oauth;
              const accounts = oauth.listAccounts(ghostId, key);
              return {
                clientConfigured: oauth.clientConfigured(ghostId, key, decl),
                connected: accounts.filter((a) => a.status === 'connected').length,
                expired: accounts.filter((a) => a.status === 'expired').length,
              };
            },
            connectionCount: (key) => runtime.authorization.connections.count(ghostId, key),
            kvValue: (key) => {
              if (kvSnapshot === null) kvSnapshot = runtime.kv.readStrict(ghostId);
              return kvSnapshot[key];
            },
          };
        },
      });
    },

    listUiPrompts(locale?: SupportedLocale): GhostUiPromptSummary[] {
      const runtime = requireRuntime();
      const declined = readDeclinedPluginUiPrompts();
      return listGhostUiPrompts(runtime.availableGhostsReadOnly({ locale }), (id, version) => declined[id] === version);
    },

    async projectPrefs(ctx: import('@cindy/maker-shared/host-ipc-registry').HostIpcHandlerContext, input: ProjectSelection) {
      const { target, contextId } = await projectContexts.select(projectCaller(ctx), input);
      target.check();
      return { contextId, disabled: listDisabledGhostIdsForWorkdir(target) };
    },
    async setProjectPrefs(ctx: import('@cindy/maker-shared/host-ipc-registry').HostIpcHandlerContext, input: ProjectSkillUpdate) {
      const target = await projectContexts.resolve(projectCaller(ctx), input);
      target.check();
      ctx.signal.throwIfAborted();
      const ghost = requireRuntime().getGhost(input.id);
      if (!ghost?.enabled || ghost.retirement) throwIpcError('PRECONDITION_FAILED', 'Plugin unavailable');
      return this.setWorkdirPrefs(target, input.id, input.disabled, ctx.owner);
    },
    getWorkdirPrefs(workdir: string): { disabled: string[]; workdirKey: string } {
      requireRuntime();
      return {
        disabled: listDisabledGhostIdsForWorkdir(workdir),
        workdirKey: normalizeWorkdirKey(workdir),
      };
    },

    setWorkdirPrefs(
      workdir: import('../../../desktop/src/main/cindy-brain/ghostWorkdirPrefs.js').GhostWorkdir,
      ghostId: string,
      disabled: boolean,
      owner: HostIpcOwnerStamp,
    ): { disabled: string[] } {
      const runtime = requireRuntime();
      assertMutationStillValid(runtime, owner);
      const target = runtime.getGhost(ghostId);
      const storedId = target ? installedGhostStoragePart(target) : ghostId;
      const next = updateGhostWorkdirPolicy(workdir, storedId, disabled);
      if (next.changes.length) {
        invalidateAgentSkillListCache();
        runtime.authorization.changes.emit(storedId, { source: 'workdir_policy' });
        for (const change of next.changes) publishPush('ghosts:workdir-prefs-changed', change, owner);
      }
      return { disabled: next.disabled };
    },
  };
}

export function assertGhostComposerOwner(
  requested: { ownerId?: unknown; ownerGeneration?: unknown } | undefined,
  current: HostIpcOwnerStamp,
): void {
  if (!requested || typeof requested.ownerId !== 'string'
    || typeof requested.ownerGeneration !== 'number' || !Number.isFinite(requested.ownerGeneration)
    || requested.ownerId !== current.dataOwnerId || requested.ownerGeneration !== current.ownerGeneration) {
    throwIpcError('OWNER_CHANGED', 'Active account changed');
  }
}

export type HostGhostsIpcService = ReturnType<typeof createHostGhostsIpcService>;
