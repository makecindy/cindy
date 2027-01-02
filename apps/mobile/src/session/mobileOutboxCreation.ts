import { onDemandWorktreeRequest } from '@cindy/maker-shared/worktree-paths';
import {
  isPreconditionFailedRemoteError,
  type CreateSessionAndEnqueueRequest,
} from '@cindy/maker-shared/device-link-contract';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import type { InputProjection, QueuedRemoteMessage, RemoteSession } from './types';
import {
  formatRemoteError,
  isAutoRecoveringRemoteError,
  OutboxCreationError,
} from '@/device-link/remoteStatus';
import { i18n } from '@/i18n';
import { fetchDeviceProvidersFresh, getCachedDeviceProviders, getDeviceFetchEpoch, markDeviceFetchEpoch } from '@/device-link/deviceProvidersCache';
import { getCachedProviderShareCatalogs } from '@/device-link/providerShareCatalogCache';
import { boundByokPickerEngines, findPluginEngine, isBoundByokRoute, isBoundByokSelectionAvailable } from './pluginEngines';
import { isScopedPeer } from '@cindy/device-link';
import { agentAuthGateHint, confirmNewSessionAgentAuth } from './agentAuthGate';
import { buildAgentCapabilitiesCacheKey, getCachedAgentCapabilities } from './agentCapabilitiesCache';
import type { DurableOutboxRecord } from './durableOutbox';
import { settleLateVoiceRefinement } from './lateVoiceRefinement';
import {
  applyHostModelGroupResult,
  applyHostModelGroupRoute,
  isHostModelGroupFallbackBlocked,
  bindHostModelGroupSession,
  buildHostModelGroupRouteNote,
  hostModelGroupUnavailableText,
  resolveHostModelGroup,
  resolveHostModelGroupLocationName,
  type HostModelGroupResult,
} from './hostModelGroups';
import { resolveCreationOrcaEnable } from './orcaEnableOptions';
import { seedOutboxSessionHandoff } from './mobileOutboxSessionAdapter';
import {
  buildRemoteCreateSessionOptions,
  normalizeCreateSessionResult,
  shouldDeferDialogueRuntimeStart,
} from './newSession';
import { createOutboxClientId, isSafelyUnsentOutboxEnqueueError } from './sessionOutbox';
import { revalidateNewSessionDraftAfterAuth } from './newSessionRuntimeReconciliation';
import {
  buildWorktreeCreateRequest,
  formatWorktreeCreateFailure,
  isExplicitRemoteNotFoundError,
  isValidWorktreeBranchPreferenceSnapshot,
  isWorktreeChannelNotAllowedError,
  parseWorktreeCreateResult,
  resolveWorktreeEligibility,
  worktreeEligibilityCaptionKey,
  worktreeSourceBranchFromPreference,
} from './newSessionWorktree';
import { describeOrcaError, enableOrcaTeam, rememberOrcaStartFailure } from './orcaTeam';
import {
  forgetPendingPrecreatedWorktree,
  parseDiscardPrecreatedAck,
  registerPendingPrecreatedWorktree,
} from './precreatedWorktreeRecovery';
import { remoteSessionStore } from './remoteSessionStore';
import { beginSessionStart, cancelSessionStart } from './sessionStarting';
import { withIsoSessionTimes } from './sessionTimestamps';

type UpdateOutboxRecord = (patch: Partial<DurableOutboxRecord>) => Promise<DurableOutboxRecord>;

export interface MobileOutboxCreationDeps {
  ownerAccountKey: string;
  isCurrent(): boolean;
  canRun(record: DurableOutboxRecord): boolean;
  hidden(record: DurableOutboxRecord): boolean;
  getRecords(): readonly DurableOutboxRecord[];
  connectionEpochFor(deviceId: string): number;
  maker(record: DurableOutboxRecord): MobileMakerTransport;
  sessionStore?: Pick<
    typeof remoteSessionStore,
    'getSessions' | 'getDeviceIdentity' | 'applySessionPatch' | 'upsertDeviceSession'
  >;
  seedSessionHandoff?: typeof seedOutboxSessionHandoff;
  registerPrecreatedWorktree?: typeof registerPendingPrecreatedWorktree;
  forgetPrecreatedWorktree?: typeof forgetPendingPrecreatedWorktree;
  confirmAgentAuth?: typeof confirmNewSessionAgentAuth;
  getCachedCapabilities?: typeof getCachedAgentCapabilities;
  resolveModelGroup?: typeof resolveHostModelGroup;
  bindModelGroupSession?: typeof bindHostModelGroupSession;
  applyModelGroupResult?: typeof applyHostModelGroupResult;
  enableOrca?: typeof enableOrcaTeam;
  rememberOrcaFailure?: typeof rememberOrcaStartFailure;
  createSessionId?: () => string;
  now?: () => number;
}

export function createMobileOutboxCreationHandlers(deps: MobileOutboxCreationDeps) {
  const sessionStore = deps.sessionStore ?? remoteSessionStore;
  const seedSessionHandoff = deps.seedSessionHandoff ?? seedOutboxSessionHandoff;
  const registerPrecreatedWorktree = deps.registerPrecreatedWorktree ?? registerPendingPrecreatedWorktree;
  const forgetPrecreatedWorktree = deps.forgetPrecreatedWorktree ?? forgetPendingPrecreatedWorktree;
  const confirmAgentAuth = deps.confirmAgentAuth ?? confirmNewSessionAgentAuth;
  const getCachedCapabilities = deps.getCachedCapabilities ?? getCachedAgentCapabilities;
  const resolveModelGroup = deps.resolveModelGroup ?? resolveHostModelGroup;
  const bindModelGroupSession = deps.bindModelGroupSession ?? bindHostModelGroupSession;
  const applyModelGroupResult = deps.applyModelGroupResult ?? applyHostModelGroupResult;
  const enableOrca = deps.enableOrca ?? enableOrcaTeam;
  const rememberOrcaFailure = deps.rememberOrcaFailure ?? rememberOrcaStartFailure;
  const createSessionId = deps.createSessionId ?? createOutboxClientId;
  const now = deps.now ?? Date.now;
  const locationNameFor = (deviceId: string) => (agentDeviceId: string) =>
    resolveHostModelGroupLocationName(agentDeviceId, {
      cachedShares: getCachedProviderShareCatalogs(deviceId),
      devices: sessionStore.getDeviceIdentity(),
    }, i18n.t);

  const confirmBoundByokCreation = async (record: DurableOutboxRecord, host: MobileMakerTransport) => {
    const selection = record.creation?.draft.pluginEngine;
    if (!selection) return true;
    const unavailable = () => new OutboxCreationError('model', i18n.t('session.common.boundByokReselect'));
    const { deviceId } = record;
    if (isScopedPeer(deviceId) || selection.agentDeviceId || record.creation?.draft.agentDeviceId) throw unavailable();
    const epoch = deps.connectionEpochFor(deviceId);
    const cached = getDeviceFetchEpoch(deviceId) === epoch ? getCachedDeviceProviders(deviceId) : undefined;
    const catalog = cached ?? await fetchDeviceProvidersFresh(deviceId, () => host.listProviders());
    if (deps.connectionEpochFor(deviceId) !== epoch || !deps.canRun(record) || deps.hidden(record)) return false;
    if (!cached) markDeviceFetchEpoch(deviceId, epoch);
    const engine = findPluginEngine(boundByokPickerEngines(deviceId, catalog.mobileBoundByok), selection.providerId);
    if (!isBoundByokSelectionAvailable(engine, selection.model, selection.effort)) throw unavailable();
    return true;
  };

  const forgetWorktreeLedger = async (
    record: DurableOutboxRecord,
    worktree: NonNullable<NonNullable<DurableOutboxRecord['creation']>['worktree']>,
  ) => {
    if (!worktree.worktreeAccountId || !worktree.recoveryKey) return;
    await forgetPrecreatedWorktree(worktree.worktreeAccountId, {
      sessionId: record.item.sessionId,
      recoveryKey: worktree.recoveryKey,
      ...(worktree.createdAt !== undefined ? { createdAt: worktree.createdAt } : {}),
    }).catch(() => undefined);
  };

  const discardStartedWorktree = async (
    host: MobileMakerTransport,
    record: DurableOutboxRecord,
    worktree: NonNullable<NonNullable<DurableOutboxRecord['creation']>['worktree']>,
  ) => {
    try {
      const ack = await host.worktree.discardPrecreated({
        sessionId: record.item.sessionId,
        recoveryKey: worktree.recoveryKey,
      });
      if (!parseDiscardPrecreatedAck(ack)) {
        throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeCleanupPending'));
      }
    } catch (error) {
      if (isAutoRecoveringRemoteError(error)) throw error;
      if (error instanceof OutboxCreationError) throw error;
      throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeCleanupPending'), error);
    }
  };

  const createMissingSession = async (
    record: DurableOutboxRecord,
    updateRecord: UpdateOutboxRecord,
  ): Promise<boolean> => {
    if (deps.hidden(record)) return false;
    let currentRecord = record;
    let effectiveDraft = currentRecord.creation!.draft;
    let host = deps.maker(currentRecord);
    const persistCreation = async (
      patch: Partial<NonNullable<DurableOutboxRecord['creation']>>,
    ) => {
      currentRecord = await updateRecord({
        creation: { ...currentRecord.creation!, ...patch },
      });
      host = deps.maker(currentRecord);
      return currentRecord;
    };

    const modelRoute = currentRecord.creation?.modelRoute;
    if (modelRoute && !modelRoute.resolved) {
      const hasImages = currentRecord.item.slotMeta.some((slot) => slot.kind === 'image')
        || currentRecord.uploads.some((u) => u.kind === 'image');
      const draftEffort = effectiveDraft.pluginEngine?.effort || effectiveDraft.effort;
      let resolvedResult: HostModelGroupResult | null = null;
      try {
        resolvedResult = await resolveModelGroup(
          host,
          modelRoute.routeId,
          {
            hasImages,
            ...(modelRoute.taskEffort
              ? { effort: modelRoute.taskEffort, taskEffort: true as const }
              : modelRoute.isSourceRoute && draftEffort ? { effort: draftEffort } : {}),
            ...(modelRoute.isSourceRoute && !effectiveDraft.pluginEngine && effectiveDraft.fastMode
              ? { fastMode: effectiveDraft.fastMode }
              : {}),
          },
          undefined,
          undefined,
          { throwOnError: true },
        );
      } catch (error) {
        if (isAutoRecoveringRemoteError(error)) throw error;
        resolvedResult = null;
      }
      if (!deps.canRun(currentRecord) || deps.hidden(currentRecord)) return false;
      if (modelRoute.requiresRouted && resolvedResult?.outcome !== 'routed') {
        throw new OutboxCreationError(
          'model',
          hostModelGroupUnavailableText(
            resolvedResult,
            resolvedResult?.groupName ?? modelRoute.keptModelName,
            i18n.t,
            locationNameFor(currentRecord.deviceId),
            i18n.resolvedLanguage ?? i18n.language,
          ),
        );
      }
      if (resolvedResult && isHostModelGroupFallbackBlocked(
        resolvedResult, effectiveDraft, effectiveDraft.providerId ? undefined : getCachedDeviceProviders(currentRecord.deviceId)?.providers,
      )) {
        throw new OutboxCreationError(
          'model',
          hostModelGroupUnavailableText(resolvedResult, resolvedResult.groupName, i18n.t, locationNameFor(currentRecord.deviceId),
            i18n.resolvedLanguage ?? i18n.language),
        );
      }
      if (resolvedResult) {
        effectiveDraft = applyHostModelGroupRoute(effectiveDraft, resolvedResult);
      }
      await persistCreation({
        draft: effectiveDraft,
        modelRoute: {
          ...modelRoute,
          resolved: true,
          ...(resolvedResult ? { resolvedResult } : {}),
        },
      });
      if (resolvedResult?.outcome === 'routed') {
        const resolvedAgentDeviceId = effectiveDraft.pluginEngine
          ? (effectiveDraft.pluginEngine.agentDeviceId ?? effectiveDraft.agentDeviceId ?? null)
          : (effectiveDraft.agentDeviceId ?? null);
        sessionStore.applySessionPatch(currentRecord.deviceId, currentRecord.item.sessionId, {
          agentKind: effectiveDraft.pluginEngine
            ? 'acp'
            : effectiveDraft.agentKind === 'claude-code' ? 'cc' : effectiveDraft.agentKind,
          model: effectiveDraft.pluginEngine?.model ?? effectiveDraft.model,
          providerId: effectiveDraft.pluginEngine?.providerId ?? effectiveDraft.providerId ?? undefined,
          ...(effectiveDraft.effort ? { effort: effectiveDraft.effort } : {}),
          ...(resolvedAgentDeviceId ? { agentDeviceId: resolvedAgentDeviceId } : {}),
          modelGroupBinding: {
            selection: { type: 'route', id: modelRoute.routeId },
            routeName: resolvedResult.groupName,
            ...(modelRoute.isSourceRoute ? { isSourceRoute: true as const } : {}),
            autoSwitch: false,
            ...(modelRoute.taskEffort
              ? { taskEffort: true as const, taskEffortLevel: modelRoute.taskEffort }
              : {}),
          },
        });
      } else {
        sessionStore.applySessionPatch(currentRecord.deviceId, currentRecord.item.sessionId, {
          modelGroupBinding: null,
        });
      }
    }

    if (!effectiveDraft.agentDeviceId && !effectiveDraft.pluginEngine) {
      const authVerdict = await confirmAgentAuth(
        currentRecord.deviceId,
        effectiveDraft.agentKind,
        () => host.listProviders(),
      );
      if (authVerdict.unauthenticated) {
        throw new OutboxCreationError('auth', agentAuthGateHint(effectiveDraft.agentKind));
      }
      if (authVerdict.fresh) {
        let routePatch: Partial<typeof effectiveDraft> | null = null;
        try {
          routePatch = revalidateNewSessionDraftAfterAuth(
            effectiveDraft,
            authVerdict.fresh,
            () => getCachedCapabilities(buildAgentCapabilitiesCacheKey(currentRecord.deviceId, effectiveDraft.agentKind))?.hasFastMode === true,
            (key, values) => i18n.t(key, values),
          );
        } catch (error) {
          throw new OutboxCreationError(
            'model',
            error instanceof Error ? error.message : formatRemoteError(error),
            error,
          );
        }
        if (routePatch) {
          effectiveDraft = { ...effectiveDraft, ...routePatch };
          await persistCreation({ draft: effectiveDraft });
        }
      }
    }

    if (!deps.canRun(currentRecord) || deps.hidden(currentRecord)) return false;

    let wt = currentRecord.creation?.worktree;
    if (wt && !wt.fallbackToBaseDir) {
      if (wt.createdPath) {
        if (effectiveDraft.workingDir !== wt.createdPath) {
          effectiveDraft = { ...effectiveDraft, workingDir: wt.createdPath };
          await persistCreation({
            draft: effectiveDraft,
            originalWorkingDir: wt.workingDir,
          });
        }
      } else {
        let detected;
        try {
          detected = await host.worktree.detectCwd(wt.workingDir);
        } catch (error) {
          if (isWorktreeChannelNotAllowedError(error)) {
            throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeUnsupported'), error);
          }
          if (isAutoRecoveringRemoteError(error)) throw error;
          throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeDetectFailed'), error);
        }
        const eligibility = resolveWorktreeEligibility(detected, wt.workingDir);
        if (eligibility.status === 'ineligible') {
          if (wt.onDemand || wt.baseRepo) {
            throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeDetectFailed'));
          }
          const previousWorktree = wt;
          if (previousWorktree.createStarted) {
            await discardStartedWorktree(host, currentRecord, previousWorktree);
          }
          effectiveDraft = { ...effectiveDraft, workingDir: wt.workingDir };
          wt = { ...wt, fallbackToBaseDir: true, createStarted: false, createdPath: undefined };
          await persistCreation({
            draft: effectiveDraft,
            originalWorkingDir: undefined,
            worktree: wt,
          });
          if (previousWorktree.createStarted) await forgetWorktreeLedger(currentRecord, previousWorktree);
          sessionStore.applySessionPatch(currentRecord.deviceId, currentRecord.item.sessionId, {
            workingDir: wt.workingDir,
            projectDir: undefined,
          });
        } else if (eligibility.status !== 'eligible') {
          const captionKey = worktreeEligibilityCaptionKey(eligibility) ?? 'session.new.worktreeDetectFailed';
          throw new OutboxCreationError('worktree', i18n.t(captionKey));
        } else {
          const baseRepo = wt.baseRepo?.trim() || eligibility.baseRepo;
          let sourceBranch = wt.sourceBranch?.trim();
          if (!sourceBranch) {
            let preference = null;
            try {
              preference = await host.getNewMakerWorktreeBranchPref(baseRepo);
            } catch (error) {
              if (!isWorktreeChannelNotAllowedError(error)) throw error;
            }
            if (preference !== null && !isValidWorktreeBranchPreferenceSnapshot(preference, baseRepo)) {
              throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeBranchSyncFailed'));
            }
            sourceBranch = worktreeSourceBranchFromPreference(preference, eligibility);
          }
          let recoveryKey = wt.recoveryKey;
          let createdAt = wt.createdAt ?? now();
          if (wt.createStarted) {
            const previousWorktree = wt;
            await discardStartedWorktree(host, currentRecord, previousWorktree);
            recoveryKey = createSessionId();
            createdAt = now();
            wt = { ...wt, baseRepo, sourceBranch, recoveryKey, createdAt, createStarted: false };
            await persistCreation({ worktree: wt });
            await forgetWorktreeLedger(currentRecord, previousWorktree);
          }
          if (!wt.worktreeAccountId) {
            throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeRecoveryStateFailed'));
          }
          const reservationRecorded = await registerPrecreatedWorktree(wt.worktreeAccountId, {
            sessionId: currentRecord.item.sessionId,
            deviceId: currentRecord.deviceId,
            recoveryKey,
            createdAt,
            phase: 'reserved',
          });
          if (!reservationRecorded) {
            throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeRecoveryStateFailed'));
          }
          const alreadyStarted = wt.createStarted === true;
          if (!alreadyStarted || wt.baseRepo !== baseRepo || wt.sourceBranch !== sourceBranch) {
            wt = { ...wt, baseRepo, sourceBranch, recoveryKey, createdAt, createStarted: true };
            await persistCreation({ worktree: wt });
          }
          let suggestedName: string | null = null;
          if (!alreadyStarted) {
            try {
              suggestedName = await host.worktree.suggestName(baseRepo).then((res) => res.name);
            } catch {
              suggestedName = null;
            }
          }
          const createRequest = buildWorktreeCreateRequest({
            ...onDemandWorktreeRequest(wt.onDemand === true && detected.supportsOnDemand === true && !effectiveDraft.pluginEngine, effectiveDraft.agentKind, effectiveDraft.agentDeviceId),
            sessionId: currentRecord.item.sessionId,
            eligibility: { status: 'eligible', baseRepo, sourceBranch },
            sourceBranch,
            suggestedName,
            recoveryKey,
          });
          let rawCreateResp: unknown;
          try {
            rawCreateResp = await host.worktree.create(createRequest);
          } catch (error) {
            if (isWorktreeChannelNotAllowedError(error)) {
              throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeUnsupported'), error);
            }
            if (isAutoRecoveringRemoteError(error)) throw error;
            throw new OutboxCreationError('worktree', formatWorktreeCreateFailure({ message: formatRemoteError(error) }), error);
          }
          const createResp = parseWorktreeCreateResult(rawCreateResp, createRequest);
          if (!createResp) {
            throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeCleanupPending'));
          }
          if (!createResp.ok) {
            throw new OutboxCreationError('worktree', formatWorktreeCreateFailure(createResp.error));
          }
          await registerPrecreatedWorktree(wt.worktreeAccountId, {
            sessionId: currentRecord.item.sessionId,
            deviceId: currentRecord.deviceId,
            path: createResp.meta.path,
            recoveryKey,
            createdAt,
            phase: 'precreated',
          }).catch(() => undefined);
          wt = { ...wt, createdPath: createResp.meta.path, createdAt, createStarted: true };
          effectiveDraft = { ...effectiveDraft, workingDir: createResp.meta.path };
          await persistCreation({
            draft: effectiveDraft,
            originalWorkingDir: wt.workingDir,
            worktree: wt,
          });
          sessionStore.applySessionPatch(currentRecord.deviceId, currentRecord.item.sessionId, {
            workingDir: createResp.meta.path,
            projectDir: wt.workingDir,
          });
        }
      }
    } else if (wt?.fallbackToBaseDir) {
      if (wt.createStarted || wt.createdPath) {
        await discardStartedWorktree(host, currentRecord, wt);
      }
      effectiveDraft = { ...effectiveDraft, workingDir: wt.workingDir };
      await persistCreation({
        draft: effectiveDraft,
        originalWorkingDir: undefined,
        worktree: { ...wt, createStarted: false, createdPath: undefined },
      });
      if (wt.createStarted || wt.createdPath) await forgetWorktreeLedger(currentRecord, wt);
    }

    if (!deps.canRun(currentRecord) || deps.hidden(currentRecord)) return false;

    const latestModelRoute = currentRecord.creation?.modelRoute;
    if (latestModelRoute?.resolvedResult?.outcome === 'routed' && !latestModelRoute.applied) {
      const prebound = await bindModelGroupSession(
        host,
        currentRecord.item.sessionId,
        latestModelRoute.routeId,
        latestModelRoute.resolvedResult,
        {
          ...(latestModelRoute.taskEffort
            ? { taskEffort: true, taskEffortLevel: latestModelRoute.taskEffort }
            : {}),
          throwOnError: isAutoRecoveringRemoteError,
        },
      );
      if (prebound && !latestModelRoute.prebound) {
        await persistCreation({
          modelRoute: { ...latestModelRoute, prebound: true },
        });
      }
      if (!deps.canRun(currentRecord) || deps.hidden(currentRecord)) return false;
    }

    const deferRuntimeStart = shouldDeferDialogueRuntimeStart(effectiveDraft);
    const epochBeforeCreate = deps.connectionEpochFor(currentRecord.deviceId);
    const projectDir = currentRecord.creation?.worktree?.fallbackToBaseDir
      ? undefined
      : currentRecord.creation?.originalWorkingDir ?? currentRecord.creation?.worktree?.workingDir;
    if (isBoundByokRoute(effectiveDraft.pluginEngine?.providerId)
      && !await confirmBoundByokCreation(currentRecord, host)) return false;
    if (!currentRecord.creation?.hostCreateStarted) await persistCreation({ hostCreateStarted: true });
    if (!deps.canRun(currentRecord) || deps.hidden(currentRecord)) return false;
    beginSessionStart(currentRecord.item.sessionId, currentRecord.item.clientId);
    const result = normalizeCreateSessionResult(await host.createSession({
      ...buildRemoteCreateSessionOptions(effectiveDraft, projectDir),
      id: currentRecord.item.sessionId,
      ...(deferRuntimeStart ? { deferRuntimeStart: true } : {}),
    }));
    if (result?.sessionId !== currentRecord.item.sessionId) throw new Error(i18n.t('session.new.sessionIdNotAdopted'));
    const latestRecord = deps.getRecords().find(
      (entry) => entry.item.clientId === currentRecord.item.clientId,
    );
    if (!deps.isCurrent() || (latestRecord && (deps.hidden(latestRecord) || latestRecord.cancelRequested))) {
      cancelSessionStart(currentRecord.item.sessionId, currentRecord.item.clientId);
      return false;
    }
    const epochAfterCreate = deps.connectionEpochFor(currentRecord.deviceId);
    if (result.session) {
      sessionStore.upsertDeviceSession(currentRecord.deviceId, currentRecord.creation?.deviceName ?? '', {
        ...result.session,
        ...(result.session.source === undefined ? { source: null } : {}),
        pendingLocalCreation: false,
        creationPreviewOnly: false,
      });
      if (epochBeforeCreate === epochAfterCreate) {
        seedSessionHandoff({
          accountKey: deps.ownerAccountKey,
          deviceId: currentRecord.deviceId,
          sessionId: currentRecord.item.sessionId,
          clientId: currentRecord.item.clientId,
          connectionEpoch: epochAfterCreate,
          session: result.session,
        });
      }
    } else {
      const row = sessionStore.getSessions()
        .find((session) => session.id === currentRecord.item.sessionId && session.deviceLinkDeviceId === currentRecord.deviceId);
      sessionStore.applySessionPatch(currentRecord.deviceId, currentRecord.item.sessionId, {
        pendingLocalCreation: false,
        creationPreviewOnly: false,
        ...(row && row.source === undefined ? { source: null } : {}),
        ...(result.workDir ? { workingDir: result.workDir } : {}),
      });
    }
    return true;
  };

  const afterHostSessionReady = async (
    record: DurableOutboxRecord,
    updateRecord: UpdateOutboxRecord,
  ): Promise<void> => {
    let currentRecord = record;
    const wt = currentRecord.creation?.worktree;
    if (wt?.worktreeAccountId && wt.recoveryKey) {
      await forgetWorktreeLedger(currentRecord, wt);
    }
    const modelRoute = currentRecord.creation?.modelRoute;
    if (modelRoute?.resolvedResult && !modelRoute.applied) {
      const note = buildHostModelGroupRouteNote(
        modelRoute.resolvedResult,
        modelRoute.keptModelName,
        i18n.t,
        i18n.resolvedLanguage ?? i18n.language,
        locationNameFor(currentRecord.deviceId),
      );
      await applyModelGroupResult(
        deps.maker(currentRecord),
        currentRecord.item.sessionId,
        modelRoute.routeId,
        modelRoute.resolvedResult,
        note,
        {
          ...(modelRoute.taskEffort
            ? { taskEffort: true, taskEffortLevel: modelRoute.taskEffort }
            : {}),
          ...(modelRoute.prebound ? { skipBind: true } : {}),
          throwOnError: isAutoRecoveringRemoteError,
        },
      );
      currentRecord = await updateRecord({
        creation: {
          ...currentRecord.creation!,
          modelRoute: { ...modelRoute, applied: true },
        },
      });
    }
    const orcaEnable = resolveCreationOrcaEnable(currentRecord.creation);
    if (orcaEnable) {
      try {
        await enableOrca(deps.maker(currentRecord), currentRecord.item.sessionId, orcaEnable);
      } catch (error) {
        if (isAutoRecoveringRemoteError(error)) throw error;
        rememberOrcaFailure(
          currentRecord.item.sessionId,
          describeOrcaError(error, null),
        );
      }
      await updateRecord({
        creation: {
          ...currentRecord.creation!,
          collabApplied: true,
        },
      });
    }
  };

  const cancelUncreatedSession = async (
    record: DurableOutboxRecord,
    _updateRecord: UpdateOutboxRecord,
  ): Promise<boolean> => {
    if (!deps.isCurrent() || !deps.canRun(record)) return false;
    const host = deps.maker(record);
    const sessionId = record.item.sessionId;
    const wt = record.creation?.worktree;

    const deleteHostSessionIfPresent = async (): Promise<boolean> => {
      let found: { id?: string; status?: string } | null = null;
      try {
        found = await host.getSession(sessionId);
      } catch (error) {
        if (isExplicitRemoteNotFoundError(error)) found = null;
        else throw error;
      }
      if (found?.id === sessionId) {
        if (found.status === 'deleted') return true;
        try {
          await host.patchSessionMeta(sessionId, { status: 'deleted' });
        } catch (error) {
          if (!isExplicitRemoteNotFoundError(error)) throw error;
        }
        return true;
      }
      if (found !== null) throw new Error(i18n.t('session.screen.deleteUnconfirmed'));
      return false;
    };

    const deletedOnHost = await deleteHostSessionIfPresent();
    if (!deletedOnHost && wt && (wt.createStarted || wt.createdPath)) {
      const discardInput = { sessionId, recoveryKey: wt.recoveryKey };
      let ack: unknown;
      try {
        try {
          ack = host.worktree.cancelPrecreated
            ? await host.worktree.cancelPrecreated(discardInput)
            : await host.worktree.discardPrecreated(discardInput);
        } catch (error) {
          if (host.worktree.cancelPrecreated && isWorktreeChannelNotAllowedError(error)) {
            ack = await host.worktree.discardPrecreated(discardInput);
          } else {
            throw error;
          }
        }
      } catch (error) {
        if (isPreconditionFailedRemoteError(error)) {
          if (await deleteHostSessionIfPresent()) {
            await forgetWorktreeLedger(record, wt);
            sessionStore.applySessionPatch(record.deviceId, sessionId, { status: 'deleted' });
            return true;
          }
        }
        throw error;
      }
      if (!parseDiscardPrecreatedAck(ack)) {
        throw new Error(i18n.t('session.new.worktreeCleanupPending'));
      }
    }
    if (wt) {
      await forgetWorktreeLedger(record, wt);
    }
    sessionStore.applySessionPatch(record.deviceId, sessionId, { status: 'deleted' });
    return true;
  };

  const onDeletedSessionRetired = async (record: DurableOutboxRecord): Promise<void> => {
    if (!deps.isCurrent()) return;
    const wt = record.creation?.worktree;
    if (wt) await forgetWorktreeLedger(record, wt);
  };

  const unsupportedAtomicCreateEpochs = new Map<string, number>();

  const isAtomicCreateChannelUnsupportedError = (error: unknown): boolean => {
    const text = formatRemoteError(error);
    return (
      text.includes('CHANNEL_NOT_ALLOWED') ||
      text.includes('UNKNOWN_CHANNEL') ||
      text.includes('no local IPC handler')
    );
  };

  const isAtomicCreateCapabilityUnsupportedError = (error: unknown): boolean =>
    formatRemoteError(error).includes('UNSUPPORTED_CAPABILITY');

  const createSessionAndEnqueue = async (
    record: DurableOutboxRecord,
    firstMessage: QueuedRemoteMessage,
    updateRecord: UpdateOutboxRecord,
    sendAtMs?: number,
  ): Promise<
    | { kind: 'unsupported' }
    | { kind: 'paused' }
    | { kind: 'deleted' }
    | { kind: 'archived'; session?: RemoteSession }
    | {
        kind: 'accepted';
        projection?: InputProjection;
        modelRouteApplied?: boolean;
        orcaApplied?: boolean;
      }
  > => {
    if (deps.hidden(record) || !record.creation) return { kind: 'paused' };
    const epoch = deps.connectionEpochFor(record.deviceId);
    if (unsupportedAtomicCreateEpochs.get(record.deviceId) === epoch) {
      return { kind: 'unsupported' };
    }
    if (typeof deps.maker(record).createSessionAndEnqueue !== 'function') {
      return { kind: 'unsupported' };
    }
    const effectiveDraft = record.creation.draft;
    const wt = record.creation.worktree;
    const modelRoute = record.creation.modelRoute;
    const projectDir = wt?.fallbackToBaseDir
      ? undefined
      : record.creation.originalWorkingDir ?? wt?.workingDir;
    const baseOpts = buildRemoteCreateSessionOptions(effectiveDraft, projectDir);
    const hasImages = record.item.slotMeta.some((slot) => slot.kind === 'image')
      || record.uploads.some((u) => u.kind === 'image');

    const request: CreateSessionAndEnqueueRequest = {
      ...baseOpts,
      id: record.item.sessionId,
      deferRuntimeStart: true,
      ...(record.creation.planModeArm ? { planMode: true } : {}),
      ...(modelRoute && !modelRoute.resolved
        ? {
            modelRoute: {
              routeId: modelRoute.routeId,
              isSourceRoute: modelRoute.isSourceRoute,
              ...(modelRoute.taskEffort ? { taskEffort: modelRoute.taskEffort } : {}),
              hasImages,
              keptModelName: modelRoute.keptModelName,
              ...(modelRoute.requiresRouted ? { requiresRouted: true } : {}),
            },
          }
        : {}),
      ...(wt && !wt.fallbackToBaseDir && !wt.createdPath && !wt.createStarted
        ? {
            worktree: {
              workingDir: wt.workingDir,
              ...onDemandWorktreeRequest(wt.onDemand === true && !effectiveDraft.pluginEngine, effectiveDraft.agentKind, effectiveDraft.agentDeviceId),
              ...(wt.baseRepo ? { baseRepo: wt.baseRepo } : {}),
              ...(wt.sourceBranch ? { sourceBranch: wt.sourceBranch } : {}),
              recoveryKey: wt.recoveryKey,
            },
          }
        : {}),
      ...(() => {
        const orcaEnable = resolveCreationOrcaEnable(record.creation);
        return orcaEnable ? { orcaEnable: orcaEnable as unknown as Record<string, unknown> } : {};
      })(),
      firstMessage: {
        ...firstMessage,
        durableDelivery: true,
        createOpts: {
          ...firstMessage.createOpts,
          planMode: record.creation.planModeArm,
        },
      } as unknown as Record<string, unknown>,
      ...((sendAtMs ?? record.sendAtMs) !== undefined
        ? { enqueueOpts: { sendAtMs: sendAtMs ?? record.sendAtMs } }
        : {}),
    };

    if (isBoundByokRoute(effectiveDraft.pluginEngine?.providerId)
      && !await confirmBoundByokCreation(record, deps.maker(record))) return { kind: 'paused' };
    if (request.worktree && !request.modelRoute && !record.creation.hostCreateStarted
      && !record.enqueueStarted && record.sendAtMs === undefined
      && (request.agentDeviceId || request.agentKind === 'acp')) {
      return { kind: 'unsupported' };
    }
    let currentRecord = record;
    const hadAtomicEnqueueStarted = currentRecord.creation?.atomicEnqueueStarted === true;
    const clearAtomicEnqueueStarted = async () => {
      if (hadAtomicEnqueueStarted) return;
      currentRecord = await updateRecord({
        creation: { ...currentRecord.creation!, atomicEnqueueStarted: undefined },
      });
    };
    if (!currentRecord.creation?.hostCreateStarted || !hadAtomicEnqueueStarted) {
      currentRecord = await updateRecord({
        creation: {
          ...currentRecord.creation!,
          hostCreateStarted: true,
          atomicEnqueueStarted: true,
        },
      });
    }
    if (!deps.canRun(currentRecord) || deps.hidden(currentRecord)) {
      await clearAtomicEnqueueStarted().catch(() => undefined);
      return { kind: 'paused' };
    }
    const host = deps.maker(currentRecord);
    if (typeof host.createSessionAndEnqueue !== 'function') {
      await clearAtomicEnqueueStarted().catch(() => undefined);
      return { kind: 'unsupported' };
    }

    let response;
    try {
      response = await host.createSessionAndEnqueue(request);
    } catch (error) {
      if (isAtomicCreateChannelUnsupportedError(error)) {
        unsupportedAtomicCreateEpochs.set(record.deviceId, epoch);
        await clearAtomicEnqueueStarted().catch(() => undefined);
        return { kind: 'unsupported' };
      }
      if (isAtomicCreateCapabilityUnsupportedError(error)) {
        await clearAtomicEnqueueStarted().catch(() => undefined);
        return { kind: 'unsupported' };
      }
      const message = formatRemoteError(error);
      if (message.includes('[AUTH_REQUIRED]') && !effectiveDraft.pluginEngine) {
        await clearAtomicEnqueueStarted().catch(() => undefined);
        throw new OutboxCreationError('auth', agentAuthGateHint(effectiveDraft.agentKind), error);
      }
      if (message.includes('[WORKTREE_UNAVAILABLE]')) {
        await clearAtomicEnqueueStarted().catch(() => undefined);
        throw new OutboxCreationError('worktree', message.replace(/^.*\[WORKTREE_UNAVAILABLE\]\s*/, ''), error);
      }
      if (isSafelyUnsentOutboxEnqueueError(error)) {
        await clearAtomicEnqueueStarted().catch(() => undefined);
        throw error;
      }
      settleLateVoiceRefinement(currentRecord.item.clientId);
      throw error;
    }

    if (response.status === 'deleted') {
      return { kind: 'deleted' };
    }
    if (response.status === 'archived') {
      const archivedSession = response.session as RemoteSession | undefined;
      if (archivedSession?.id === currentRecord.item.sessionId) {
        sessionStore.applySessionPatch(currentRecord.deviceId, archivedSession.id, { status: 'archived' });
      }
      return { kind: 'archived', session: archivedSession };
    }

    if (wt?.worktreeAccountId && wt.recoveryKey) {
      await forgetWorktreeLedger(currentRecord, wt);
    }
    if (!deps.isCurrent() || !deps.getRecords().includes(currentRecord) || deps.hidden(currentRecord)) {
      return { kind: 'paused' };
    }
    if (response.orcaError) {
      rememberOrcaFailure(currentRecord.item.sessionId, response.orcaError);
    }
    const createdSession = response.session as RemoteSession | undefined;
    const row = sessionStore.getSessions()
      .find((session) => session.id === currentRecord.item.sessionId && session.deviceLinkDeviceId === currentRecord.deviceId);
    if (createdSession?.id === currentRecord.item.sessionId) {
      const queuedAt = new Date(currentRecord.createdAt).toISOString();
      sessionStore.upsertDeviceSession(currentRecord.deviceId, currentRecord.creation?.deviceName ?? '', {
        ...withIsoSessionTimes(createdSession, row ?? { userSendAt: null, createdAt: queuedAt, updatedAt: queuedAt }),
        ...(createdSession.source === undefined ? { source: null } : {}),
        pendingLocalCreation: false,
        creationPreviewOnly: false,
      });
    } else {
      sessionStore.applySessionPatch(currentRecord.deviceId, currentRecord.item.sessionId, {
        pendingLocalCreation: false,
        creationPreviewOnly: false,
        ...(row && row.source === undefined ? { source: null } : {}),
        ...(response.workDir ? { workingDir: response.workDir } : {}),
        ...(response.worktreeFallbackToBaseDir ? { projectDir: undefined } : {}),
      });
    }

    return {
      kind: 'accepted',
      projection: response.projection as InputProjection | undefined,
      modelRouteApplied: response.modelRouteApplied === true,
      orcaApplied: response.orcaApplied === true
        || Boolean(response.orcaError)
        || createdSession?.orcaRole === 'lead',
    };
  };

  return {
    createSessionAndEnqueue,
    createMissingSession,
    afterHostSessionReady,
    cancelUncreatedSession,
    onDeletedSessionRetired,
  };
}
