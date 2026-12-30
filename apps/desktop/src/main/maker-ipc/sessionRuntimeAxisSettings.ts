import { assertStandardSpeedHonored } from './pluginEngineSessionAdmission.js';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import { effectiveSourceIdForModel, findCatalogModel, supportsSubscriptionFastPolicy } from '@cindy/model-providers';
import type { Maker } from '@cindy/maker-core';
import { eq } from 'drizzle-orm';
import { isIpcError } from '../../shared/ipc-errors.js';
import type { ModelGroupResolvedRoute } from '../../shared/modelGroups.js';
import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import type { Logger } from '../logger.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { hasBuiltinAgentKind } from '../maker-host/engineKind.js';
import { withRehydrateCloseSuppressed } from '../maker-host/rehydrateCloseSuppression.js';
import { setSessionEffort, setSessionFastMode } from '../maker-host/session-effort-store.js';
import { getSessionProvider } from '../maker-host/session-provider-store.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { PendingCredentialSwitchService } from './pendingCredentialSwitch.js';
import { commitRuntimeAxisAfterPersistence } from './runtimeSelectionAxes.js';
import { applyRuntimeEffortWithRecovery } from './runtimeSetEffort.js';
import type { ScheduledModelSelection } from './scheduledModelSelection';
import { withSendToSessionLock } from './sendToSessionLock.js';
import {
  isUserPendingAgentSwitchIntent,
  projectPendingAgentSwitchIntent,
  type MakerSessionAgentSwitchHandlerDeps,
  type PendingAgentSwitchIntent,
  type PendingAgentSwitchRegistry,
} from './sessionAgentSwitchHandler.js';
import {
  captureSessionRuntimeControlOwnerEpoch,
  recordRecoveredSessionRuntimeAxisMutation,
  recordUserSessionRuntimeAxisMutation,
  resolveSessionRuntimeAxes,
  sessionRuntimeControlOwnerEpochMatches,
  type SessionRuntimeAxisPatch,
  type SessionRuntimeProfile,
} from './sessionRuntimeControl.js';
import type { createUpdateScheduledPreference } from './sessionRuntimeProjection.js';
import type { createResolvePendingRuntimeAxisPatch } from './pendingRuntimeAxisPatch.js';
import type { createReadSessionRuntimeProfiles } from './sessionRuntimeSelectionLanding.js';
import type { createSharedTaskSettingGuard } from './sharedTaskSetting.js';

export type ReadUsableAgentDeviceProviders = (
  deviceId: string,
  agent: AgentKind,
  model: string,
  providerId: string | null,
  unavailableCode?: 'MODEL_SELECTION_UNAVAILABLE',
) => Promise<ProviderView[]>;
type ProviderListing = () => Pick<ReturnType<typeof import('../maker-host/createDesktopProviderService.js').getDesktopProviderService>, 'listProviders'>;
type PersistSessionFields = typeof import('../localDb/ipc/sessions.js').persistSessionFields;

type PluginEngineAxisTarget = {
  providerId: string | null | undefined; model: string; effort?: unknown; fastMode?: unknown; carriedFastMode?: unknown;
};
type AdmittedPluginEngineAxes = { effort: string; fastMode: boolean | 'ultrafast' };
type AdmitPluginEngineAxes = (target: PluginEngineAxisTarget) => AdmittedPluginEngineAxes | Promise<AdmittedPluginEngineAxes>;
type AdmitRemotePluginEngineAxes = (deviceId: string, target: PluginEngineAxisTarget) => Promise<AdmittedPluginEngineAxes>;

export function createUpdateSavedScheduledAxis(ports: {
  readUsableAgentDeviceProviders: ReadUsableAgentDeviceProviders;
  updateScheduledPreference: ReturnType<typeof createUpdateScheduledPreference>;
  getDesktopProviderService: ProviderListing;
  admitPluginEngineTarget?: AdmitPluginEngineAxes;
  admitRemotePluginEngineTarget?: AdmitRemotePluginEngineAxes;
}) {
  const {
    readUsableAgentDeviceProviders,
    updateScheduledPreference,
    getDesktopProviderService,
    admitPluginEngineTarget,
    admitRemotePluginEngineTarget,
  } = ports;
  const updateSavedScheduledAxis = async (
    sessionId: string,
    patch: { effort?: ScheduledModelSelection['effort']; fastMode?: ScheduledModelSelection['fastMode'] },
    assertCurrent: () => void,
  ): Promise<boolean> => {
    const [row] = await getDbClient().drizzle.select({ baseline: sessions.scheduledModelBaseline })
      .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    const baseline = parseScheduledModelBaseline(row?.baseline);
    if (!baseline) return false;
    if (baseline.agentKind === 'acp') {
      if (patch.effort !== undefined || patch.fastMode !== undefined) {
        const target = {
          providerId: baseline.providerId,
          model: baseline.model,
          effort: patch.effort ?? baseline.effort,
          fastMode: patch.fastMode,
        };
        const admitted = baseline.agentDeviceId
          ? admitRemotePluginEngineTarget
            ? await admitRemotePluginEngineTarget(baseline.agentDeviceId, target)
            : throwIpcError('PRECONDITION_FAILED', 'switching to a plugin engine on another computer is not available here')
          : admitPluginEngineTarget
            ? await admitPluginEngineTarget(target)
            : throwIpcError('UNSUPPORTED_CAPABILITY', 'plugin engines are not available here');
        assertStandardSpeedHonored(patch.fastMode, admitted.fastMode);
        assertCurrent();
        await updateScheduledPreference(sessionId, {
          ...(patch.effort !== undefined ? { effort: (admitted.effort || null) as ScheduledModelSelection['effort'] } : {}),
          ...(patch.fastMode !== undefined ? { fastMode: admitted.fastMode } : {}),
        });
        return true;
      }
      assertCurrent();
      await updateScheduledPreference(sessionId, { fastMode: false });
      return true;
    }
    const providers = baseline.agentDeviceId
      ? await readUsableAgentDeviceProviders(baseline.agentDeviceId, baseline.agentKind, baseline.model, baseline.providerId)
      : await getDesktopProviderService().listProviders({
        allowSideEffects: false, catalog: getActiveCatalog(),
      });
    const providerId = baseline.providerId ??
      effectiveSourceIdForModel(providers, null, baseline.model, baseline.agentKind);
    const model = findCatalogModel(providers.find(p => p.id === providerId),
      baseline.model, baseline.agentKind, { exact: true });
    if (!model) throwIpcError('INVALID_PARAMS', `model "${baseline.model}" is unavailable`);
    const axes = resolveSessionRuntimeAxes({
      model, effort: patch.effort ?? baseline.effort,
      fastMode: patch.fastMode ?? baseline.fastMode,
      effortExplicit: patch.effort !== undefined, fastExplicit: patch.fastMode !== undefined,
      allowFixedEffortPlaceholder: true,
    });
    if (!axes.ok) throwIpcError('INVALID_PARAMS', `setting is unavailable for model "${baseline.model}"`);
    assertCurrent();
    await updateScheduledPreference(sessionId, patch);
    return true;
  };
  return updateSavedScheduledAxis;
}

export function createRecoverRemoteRuntimeAxisPersistence(ports: {
  maker: Pick<Maker, 'getSession' | 'closeSession'>;
  broadcastSessionRuntimeProjection: (sessionId: string, baselineOverride?: SessionRuntimeProfile) => Promise<void>;
  log: Logger;
}) {
  const { maker, broadcastSessionRuntimeProjection, log } = ports;
  const recoverRemoteRuntimeAxisPersistence = async (
    sessionId: string,
    previousProfile: SessionRuntimeProfile,
    patch: Pick<Partial<SessionRuntimeProfile>, 'effort' | 'fastMode'>,
    runtimeOwnerEpoch: string,
  ): Promise<void> => {
    if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) return;
    try {
      await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId));
    } catch (recoveryError) {
      if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) return;
      const retainedSession = maker.getSession(sessionId);
      if (retainedSession && hasBuiltinAgentKind(retainedSession)) {
        const retainedProfile: SessionRuntimeProfile = {
          ...previousProfile,
          agentKind: retainedSession.agentKind,
          model: retainedSession.model,
          ...patch,
        };
        if (patch.effort !== undefined) {
          setSessionEffort(sessionId, patch.effort);
        }
        if (patch.fastMode !== undefined) {
          setSessionFastMode(sessionId, patch.fastMode);
        }
        recordRecoveredSessionRuntimeAxisMutation(sessionId, retainedProfile);
        await broadcastSessionRuntimeProjection(sessionId).catch((error) => {
          log.debug('recovered runtime axis projection broadcast failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
      throw recoveryError;
    }
  };
  return recoverRemoteRuntimeAxisPersistence;
}

export function createStagePendingUserRuntimeAxis(ports: {
  agentSwitchDeps: MakerSessionAgentSwitchHandlerDeps;
  readUsableAgentDeviceProviders: ReadUsableAgentDeviceProviders;
  agentSwitchPending: PendingAgentSwitchRegistry;
  getDesktopProviderService: ProviderListing;
  persistSessionFields: PersistSessionFields;
  wakeSessionInputAfterCredentialSwitch: (sessionId: string) => void;
}) {
  const {
    agentSwitchDeps, readUsableAgentDeviceProviders, agentSwitchPending, getDesktopProviderService,
    persistSessionFields, wakeSessionInputAfterCredentialSwitch,
  } = ports;
  const stagePendingUserRuntimeAxis = async (
    sessionId: string,
    intent: PendingAgentSwitchIntent,
    patch: Pick<PendingAgentSwitchIntent, 'effort' | 'fastMode'>,
    assertCurrent: () => void,
  ) => {
    let updated = { ...intent, ...patch };
    const row = await agentSwitchDeps.getSessionRow(sessionId);
    if (!row) throwIpcError('PRECONDITION_FAILED', 'session is unavailable during runtime axis update');
    const targetDeviceId = intent.targetAgentDeviceId === undefined
      ? row.agentDeviceId : intent.targetAgentDeviceId;
    if (intent.targetAgentKind === 'acp') {
      if (!intent.providerId) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'plugin engines are not available here');
      }
      const target = {
        providerId: intent.providerId,
        model: intent.model,
        effort: updated.effort,
        ...(patch.fastMode !== undefined ? { fastMode: patch.fastMode } : { carriedFastMode: intent.fastMode }),
        permissionMode: row.permissionMode ?? null,
      };
      const admitted = targetDeviceId
        ? agentSwitchDeps.admitRemotePluginEngineTarget
          ? await agentSwitchDeps.admitRemotePluginEngineTarget(targetDeviceId, target)
          : throwIpcError('PRECONDITION_FAILED', 'switching to a plugin engine on another computer is not available here')
        : agentSwitchDeps.admitPluginEngineTarget
          ? await agentSwitchDeps.admitPluginEngineTarget(target)
          : throwIpcError('UNSUPPORTED_CAPABILITY', 'plugin engines are not available here');
      assertStandardSpeedHonored(patch.fastMode, admitted.fastMode);
      if (patch.effort !== undefined && admitted.effort !== patch.effort) {
        throwIpcError('INVALID_PARAMS', `effort "${patch.effort}" is unavailable for model "${intent.model}"`);
      }
      updated = { ...updated, effort: admitted.effort || undefined, fastMode: admitted.fastMode };
    } else if (!intent.sameAgentSelection || targetDeviceId) {
      const providers = targetDeviceId
        ? await readUsableAgentDeviceProviders(targetDeviceId, intent.targetAgentKind, intent.model, intent.providerId ?? null)
        : await getDesktopProviderService().listProviders({ allowSideEffects: false, catalog: getActiveCatalog() });
      const providerId = intent.providerId ?? effectiveSourceIdForModel(providers, null, intent.model, intent.targetAgentKind);
      const provider = providers.find(candidate => candidate.id === providerId);
      const model = findCatalogModel(provider, intent.model, intent.targetAgentKind, { exact: true });
      if (!provider?.connected || !model) {
        throwIpcError('INVALID_PARAMS', `model "${intent.model}" is unavailable from provider "${providerId ?? 'default'}"`);
      }
      const axes = resolveSessionRuntimeAxes({
        model,
        effort: (updated.effort ?? null) as SessionRuntimeProfile['effort'],
        fastMode: updated.fastMode ?? false,
        effortExplicit: patch.effort !== undefined,
        fastExplicit: patch.fastMode !== undefined,
        allowFixedEffortPlaceholder: true,
      });
      if (!axes.ok) {
        throwIpcError('INVALID_PARAMS', axes.reason === 'effort-unavailable'
          ? `effort "${patch.effort}" is unavailable for model "${intent.model}"`
          : `Fast is unavailable for model "${intent.model}"`);
      }
      updated = { ...updated, effort: axes.effort ?? undefined, fastMode: axes.fastMode };
    }
    assertCurrent();
    if (intent.resumeFallbackRecovery) {
      await persistSessionFields(sessionId, { effort: updated.effort, fastMode: updated.fastMode });
      assertCurrent();
    }
    if (intent.sameAgentSelection) {
      if (intent.targetAgentKind === 'claude-code' || intent.targetAgentKind === 'codex') {
        updated.credentialSelectionAxes = {
          effort: patch.effort !== undefined ||
            (intent.credentialSelectionAxes?.effort ?? (!intent.configStaged && intent.effort !== undefined)),
          fastMode: patch.fastMode !== undefined ||
            (intent.credentialSelectionAxes?.fastMode ?? (!intent.configStaged && intent.fastMode !== undefined)),
        };
      }
      return agentSwitchDeps.selectSameAgentModel!(sessionId, updated, false);
    }
    await agentSwitchPending.set(sessionId, updated);
    agentSwitchDeps.onPendingSwitchChanged?.(sessionId, projectPendingAgentSwitchIntent(updated));
    wakeSessionInputAfterCredentialSwitch(sessionId);
    return { deferred: true, pendingUntilSend: true };
  };
  return stagePendingUserRuntimeAxis;
}

export function createSetSessionEffort(ports: {
  maker: Pick<Maker, 'getSession' | 'closeSession' | 'closeSessionIfCurrent'>;
  updateScheduledPreference: ReturnType<typeof createUpdateScheduledPreference>;
  agentSwitchPending: PendingAgentSwitchRegistry;
  stagePendingUserRuntimeAxis: ReturnType<typeof createStagePendingUserRuntimeAxis>;
  updateSavedScheduledAxis: ReturnType<typeof createUpdateSavedScheduledAxis>;
  resolvePendingRuntimeAxisPatch: ReturnType<typeof createResolvePendingRuntimeAxisPatch>;
  readSessionRuntimeProfiles: ReturnType<typeof createReadSessionRuntimeProfiles>;
  recoverRemoteRuntimeAxisPersistence: ReturnType<typeof createRecoverRemoteRuntimeAxisPersistence>;
  assertReviewSettingsUnlocked: (sessionId: string, sendLockHeld?: boolean) => Promise<void>;
  broadcastSessionRuntimeProjection: (sessionId: string, baselineOverride?: SessionRuntimeProfile) => Promise<void>;
  captureSharedTaskSettingGuard: (sessionId: string) => ReturnType<typeof createSharedTaskSettingGuard>;
  markRemoteSettingPersistedInsideHandler: typeof import('../device-link/dispatch.desktop.js').markRemoteSettingPersistedInsideHandler;
  persistSessionFields: PersistSessionFields;
  getPendingCredentialSwitchHolder: () => PendingCredentialSwitchService | null;
  updateRouteEffort: ((sessionId: string, effort: string, assertCurrent: () => void) => Promise<boolean>) | undefined;
  reconcileThreadBeforeAxis?: ReturnType<typeof import('./botModelRouteReconciler.js').createBotModelRouteReconciler>['reconcileThreadBeforeAxis'];
  rememberTaskEffort?: (sessionId: string, effort: string) => void | Promise<void>;
  log: Logger;
}) {
  const {
    maker, updateScheduledPreference, agentSwitchPending, stagePendingUserRuntimeAxis, updateSavedScheduledAxis,
    resolvePendingRuntimeAxisPatch, readSessionRuntimeProfiles, recoverRemoteRuntimeAxisPersistence,
    assertReviewSettingsUnlocked, broadcastSessionRuntimeProjection, captureSharedTaskSettingGuard,
    markRemoteSettingPersistedInsideHandler, persistSessionFields, getPendingCredentialSwitchHolder,
    updateRouteEffort, rememberTaskEffort, log,
  } = ports;
  return async (sessionId: unknown, effort: unknown, taskChoice = false) => {
    if (typeof sessionId !== 'string' || typeof effort !== 'string') {
      throwIpcError('INVALID_PARAMS', 'sessionId + effort required');
    }
    const runtimeOwnerEpoch = captureSessionRuntimeControlOwnerEpoch();
    const assertSharedTaskCurrent = captureSharedTaskSettingGuard(sessionId);
    const assertOwnerCurrent = () => {
      assertSharedTaskCurrent();
      if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) {
        throwIpcError(
          'PRECONDITION_FAILED',
          'app session changed during runtime effort update; request dropped',
        );
      }
    };
    const remoteInvoke = isDeviceLinkInvoke();
    const remoteResponse = remoteInvoke ? {} : undefined;
    let nextTopicProfile: SessionRuntimeProfile | undefined;
    const persistEffort = async () => {
      assertOwnerCurrent();
      assertSharedTaskCurrent.admit();
      await persistSessionFields(sessionId, { effort });
      assertOwnerCurrent();
      getPendingCredentialSwitchHolder()?.noteCommittedAxis(sessionId, { effort: true });
      await updateScheduledPreference(sessionId, { effort: effort as ScheduledModelSelection['effort'] });
      if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
    };
    const applyEffort = async () => {
      const [runtimeStatus] = await getDbClient()
        .drizzle.select({ status: sessions.status, source: sessions.source })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      if (!runtimeStatus) {
        if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
        return remoteResponse;
      }
      if (runtimeStatus.status !== 'active' && runtimeStatus.status !== 'archived') {
        throwIpcError(
          'PRECONDITION_FAILED',
          'deleted task cannot change runtime effort',
        );
      }
      assertOwnerCurrent();
      await agentSwitchPending.restore?.(sessionId);
      assertOwnerCurrent();
      if (taskChoice && runtimeStatus.source === 'bot' && runtimeStatus.status === 'active'
        && !agentSwitchPending.get(sessionId) && ports.reconcileThreadBeforeAxis) {
        await ports.reconcileThreadBeforeAxis(sessionId, {
          effort,
          async saveForNextSend(profile) {
            await persistEffort();
            setSessionEffort(sessionId, effort);
            nextTopicProfile = profile;
          },
        });
        assertOwnerCurrent();
        if (nextTopicProfile) return remoteResponse;
      }
      const userIntent = agentSwitchPending.get(sessionId);
      const resetRouteEffort = taskChoice && effort === '';
      if (userIntent?.rememberAgentSelection || isUserPendingAgentSwitchIntent(userIntent)) {
        if (resetRouteEffort) throwIpcError('PRECONDITION_FAILED', 'The selected route is no longer active');
        assertOwnerCurrent();
        assertSharedTaskCurrent.admit();
        const result = await stagePendingUserRuntimeAxis(sessionId, userIntent, { effort }, assertOwnerCurrent);
        if (taskChoice && !('superseded' in result && result.superseded)) {
          assertOwnerCurrent();
          await rememberTaskEffort?.(sessionId, effort);
        }
        if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
        return remoteResponse ?? result;
      }
      if (taskChoice && await updateRouteEffort?.(sessionId, effort, () => {
        assertOwnerCurrent();
        assertSharedTaskCurrent.admit();
      })) {
        if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
        return remoteResponse;
      }
      if (resetRouteEffort) throwIpcError('PRECONDITION_FAILED', 'The selected route is no longer active');
      if (await updateSavedScheduledAxis(sessionId, { effort: effort as ScheduledModelSelection['effort'] }, () => {
        assertOwnerCurrent();
        assertSharedTaskCurrent.admit();
      })) {
        if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
        return remoteResponse;
      }
      if (runtimeStatus.status === 'archived') {
        await persistEffort();
        assertOwnerCurrent();
        if (taskChoice) await rememberTaskEffort?.(sessionId, effort);
        return remoteResponse;
      }
      const livePatch: SessionRuntimeAxisPatch = {
        effort: effort as SessionRuntimeProfile['effort'],
      };
      const pendingPatch = await resolvePendingRuntimeAxisPatch(sessionId, livePatch);
      const commitEffort = async () => {
        recordUserSessionRuntimeAxisMutation(sessionId, livePatch, pendingPatch);
        setSessionEffort(sessionId, effort);
        if (taskChoice) await rememberTaskEffort?.(sessionId, effort);
      };
      const sess = maker.getSession(sessionId);
      if (!sess) {
        await commitRuntimeAxisAfterPersistence({
          persist: persistEffort,
          commit: commitEffort,
          assertCanCommit: assertOwnerCurrent,
        });
        log.debug('set-effort: session not found, no-op', { sessionId });
        return remoteResponse;
      }
      if (getPendingCredentialSwitchHolder()?.has(sessionId)) {
        await commitRuntimeAxisAfterPersistence({
          persist: persistEffort,
          commit: commitEffort,
          assertCanCommit: assertOwnerCurrent,
        });
        log.debug('set-effort: skipped live push (pending credential switch)', { sessionId });
        return remoteResponse;
      }
      try {
        const previousProfile = (await readSessionRuntimeProfiles(sessionId))?.effective;
        const result = await applyRuntimeEffortWithRecovery({
          applyRuntime: () => {
            assertOwnerCurrent();
            assertSharedTaskCurrent.admit();
            return sess.setEffort(
              effort as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent',
            );
          },
          terminateSession: async () => {
            if (sess.agentDeviceId && sess.isTurnRunning()) {
              await maker.closeSessionIfCurrent(sess, 'runtime-refresh', { afterCurrentTurn: true });
              return;
            }
            await maker.closeSession(sessionId);
          },
        });
        if (result === 'session-terminated') {
          log.warn('set-effort: timed-out runtime session terminated for lazy rebuild', {
            sessionId,
          });
        }
        await commitRuntimeAxisAfterPersistence({
          persist: persistEffort,
          commit: commitEffort,
          assertCanCommit: assertOwnerCurrent,
          ...(result === 'applied' && previousProfile
            ? {
                recoverAfterPersistenceFailure: () =>
                  recoverRemoteRuntimeAxisPersistence(
                    sessionId,
                    previousProfile,
                    { effort: effort as SessionRuntimeProfile['effort'] },
                    runtimeOwnerEpoch,
                  ),
              }
            : {}),
        });
        return remoteResponse;
      } catch (error) {
        if (isIpcError(error)) throw error;
        log.warn('set-effort runtime update failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        throwIpcError('INTERNAL', 'Runtime effort update failed');
      }
    };
    return withSendToSessionLock(sessionId, async () => {
      await assertReviewSettingsUnlocked(sessionId, true);
      assertOwnerCurrent();
      try {
        return await applyEffort();
      } finally {
        if (sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) {
          await broadcastSessionRuntimeProjection(sessionId, nextTopicProfile).catch((error) => {
            log.debug('set-effort runtime projection broadcast failed', {
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
      }
    });
  };
}

export function createSetSessionThinkingEnabled(ports: {
  maker: Pick<Maker, 'getSession'>;
  assertReviewSettingsUnlocked: (sessionId: string, sendLockHeld?: boolean) => Promise<void>;
  captureSharedTaskSettingGuard: (sessionId: string) => ReturnType<typeof createSharedTaskSettingGuard>;
}) {
  const { maker, assertReviewSettingsUnlocked, captureSharedTaskSettingGuard } = ports;
  return async (sessionId: unknown, enabled: unknown) => {
    if (typeof sessionId !== 'string' || typeof enabled !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'sessionId + enabled required');
    }
    const assertSharedTaskCurrent = captureSharedTaskSettingGuard(sessionId);
    await assertReviewSettingsUnlocked(sessionId);
    assertSharedTaskCurrent();
    const sess = maker.getSession(sessionId);
    if (!sess) return;
    assertSharedTaskCurrent.admit();
    await sess.setThinkingEnabled(enabled);
  };
}

export function createSetSessionFastMode(ports: {
  readSessionRuntimeProfiles: ReturnType<typeof createReadSessionRuntimeProfiles>;
  updateScheduledPreference: ReturnType<typeof createUpdateScheduledPreference>;
  agentSwitchPending: PendingAgentSwitchRegistry;
  readUsableAgentDeviceProviders: ReadUsableAgentDeviceProviders;
  admitPluginEngineTarget?: AdmitPluginEngineAxes;
  admitRemotePluginEngineTarget?: AdmitRemotePluginEngineAxes;
  stagePendingUserRuntimeAxis: ReturnType<typeof createStagePendingUserRuntimeAxis>;
  updateSavedScheduledAxis: ReturnType<typeof createUpdateSavedScheduledAxis>;
  resolvePendingRuntimeAxisPatch: ReturnType<typeof createResolvePendingRuntimeAxisPatch>;
  maker: Pick<Maker, 'getSession' | 'closeSession' | 'closeSessionIfCurrent'>;
  recoverRemoteRuntimeAxisPersistence: ReturnType<typeof createRecoverRemoteRuntimeAxisPersistence>;
  assertReviewSettingsUnlocked: (sessionId: string, sendLockHeld?: boolean) => Promise<void>;
  broadcastSessionRuntimeProjection: (sessionId: string, baselineOverride?: SessionRuntimeProfile) => Promise<void>;
  captureSharedTaskSettingGuard: (sessionId: string) => ReturnType<typeof createSharedTaskSettingGuard>;
  markRemoteSettingPersistedInsideHandler: typeof import('../device-link/dispatch.desktop.js').markRemoteSettingPersistedInsideHandler;
  persistSessionFields: PersistSessionFields;
  getDesktopProviderService: ProviderListing;
  createSubscriptionFastPolicy: typeof import('../maker-host/subscription-fast-policy.js').createSubscriptionFastPolicy;
  reconcileThreadBeforeAxis?: (sessionId: string) => Promise<void>;
  rememberThreadFastMode?: (sessionId: string, fastMode: boolean | 'ultrafast') => Promise<void>;
  updateDeferredRouteFastMode: ((
    sessionId: string,
    fastMode: boolean | 'ultrafast',
    assertCurrent: () => void,
    isFastAllowed: (target: Pick<ModelGroupResolvedRoute, 'providerId' | 'agentDeviceId'>) => boolean,
    sshHostId?: string,
  ) => Promise<boolean>) | undefined;
  getPendingCredentialSwitchHolder: () => PendingCredentialSwitchService | null;
  log: Logger;
}) {
  const {
    readSessionRuntimeProfiles, updateScheduledPreference, agentSwitchPending, readUsableAgentDeviceProviders,
    stagePendingUserRuntimeAxis, updateSavedScheduledAxis, resolvePendingRuntimeAxisPatch, maker,
    recoverRemoteRuntimeAxisPersistence, assertReviewSettingsUnlocked, broadcastSessionRuntimeProjection,
    captureSharedTaskSettingGuard, markRemoteSettingPersistedInsideHandler, persistSessionFields,
    getDesktopProviderService, createSubscriptionFastPolicy, getPendingCredentialSwitchHolder, updateDeferredRouteFastMode,
    admitPluginEngineTarget, admitRemotePluginEngineTarget, log,
  } = ports;
  return async (sessionId: unknown, requestedSpeed: unknown) => {
    if (typeof sessionId !== 'string' || (typeof requestedSpeed !== 'boolean' && requestedSpeed !== 'ultrafast')) {
      throwIpcError('INVALID_PARAMS', 'sessionId + enabled required');
    }
    let enabled: boolean | 'ultrafast' = requestedSpeed;
    const runtimeOwnerEpoch = captureSessionRuntimeControlOwnerEpoch();
    const assertSharedTaskCurrent = captureSharedTaskSettingGuard(sessionId);
    const assertOwnerCurrent = () => {
      assertSharedTaskCurrent();
      if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) {
        throwIpcError(
          'PRECONDITION_FAILED',
          'app session changed during runtime Fast mode update; request dropped',
        );
      }
    };
    const remoteInvoke = isDeviceLinkInvoke();
    const remoteResponse = remoteInvoke ? {} : undefined;
    const persistFastMode = async () => {
      assertOwnerCurrent();
      assertSharedTaskCurrent.admit();
      await persistSessionFields(sessionId, { fastMode: enabled });
      assertOwnerCurrent();
      getPendingCredentialSwitchHolder()?.noteCommittedAxis(sessionId, { fastMode: enabled });
      await updateScheduledPreference(sessionId, { fastMode: enabled });
      if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
    };
    const applyFastMode = async () => {
      const readStatus = () => getDbClient()
        .drizzle.select({
          status: sessions.status, source: sessions.source, remoteHostId: sessions.remoteHostId, agentKind: sessions.agentKind, model: sessions.model,
          providerId: sessions.providerId, agentDeviceId: sessions.agentDeviceId, baseline: sessions.scheduledModelBaseline,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      let [runtimeStatus] = await readStatus();
      if (!runtimeStatus) {
        if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
        return remoteResponse;
      }
      if (runtimeStatus.status !== 'active' && runtimeStatus.status !== 'archived') {
        throwIpcError(
          'PRECONDITION_FAILED',
          'deleted task cannot change runtime Fast mode',
        );
      }
      assertOwnerCurrent();
      await agentSwitchPending.restore?.(sessionId);
      assertOwnerCurrent();
      if (runtimeStatus.source === 'bot' && runtimeStatus.status === 'active'
        && !agentSwitchPending.get(sessionId) && ports.reconcileThreadBeforeAxis) {
        await ports.reconcileThreadBeforeAxis(sessionId);
        assertOwnerCurrent();
        [runtimeStatus] = await readStatus();
        assertOwnerCurrent();
        if (runtimeStatus?.source !== 'bot' || runtimeStatus.status !== 'active') {
          throwIpcError('PRECONDITION_FAILED', 'Session changed while updating Fast mode');
        }
      }
      const userIntent = agentSwitchPending.get(sessionId);
      const isFastAllowed = (target: { providerId?: string | null; agentDeviceId?: string | null }) =>
        !!target.agentDeviceId || createSubscriptionFastPolicy(sessionId, () => target.providerId).isAllowed();
      if (!userIntent?.rememberAgentSelection && !isUserPendingAgentSwitchIntent(userIntent) && await updateDeferredRouteFastMode?.(
        sessionId, enabled, () => {
          assertOwnerCurrent();
          assertSharedTaskCurrent.admit();
        }, isFastAllowed, runtimeStatus.remoteHostId ?? undefined,
      )) {
        if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
        return remoteResponse;
      }
      const profiles = await readSessionRuntimeProfiles(sessionId);
      const pendingSelection = userIntent?.rememberAgentSelection || isUserPendingAgentSwitchIntent(userIntent) ? userIntent : null;
      const fastProfile = pendingSelection
        ? { providerId: pendingSelection.providerId,
            agentDeviceId: pendingSelection.targetAgentDeviceId === undefined
              ? profiles?.baseline.agentDeviceId : pendingSelection.targetAgentDeviceId }
        : profiles?.effective;
      assertOwnerCurrent();
      if (!isFastAllowed({ agentDeviceId: fastProfile?.agentDeviceId,
        providerId: pendingSelection ? fastProfile?.providerId : fastProfile?.providerId ?? getSessionProvider(sessionId) })) enabled = false;
      const targetAgentKind = pendingSelection?.targetAgentKind;
      const targetsPluginEngine = (targetAgentKind ?? parseScheduledModelBaseline(runtimeStatus.baseline)?.agentKind
        ?? runtimeStatus.agentKind) === 'acp';
      if (enabled === 'ultrafast' && !targetsPluginEngine) {
        const profile = pendingSelection && targetAgentKind
          ? { ...pendingSelection, agentKind: targetAgentKind,
              agentDeviceId: pendingSelection.targetAgentDeviceId === undefined
                ? profiles?.baseline.agentDeviceId : pendingSelection.targetAgentDeviceId }
          : profiles?.pendingMutation?.profile ?? profiles?.effective;
        if (profile?.agentKind === 'acp') {
          throwIpcError('PRECONDITION_FAILED', 'Ultrafast is unavailable for the selected account and model');
        }
        const providers = profile?.agentDeviceId
          ? await readUsableAgentDeviceProviders(profile.agentDeviceId, profile.agentKind, profile.model, profile.providerId ?? null)
          : await getDesktopProviderService().listProviders({
              allowSideEffects: false, catalog: getActiveCatalog(),
            });
        const providerId = profile?.providerId ?? (profile
          ? effectiveSourceIdForModel(providers, null, profile.model, profile.agentKind) : null);
        const model = profile ? findCatalogModel(providers.find(p => p.id === providerId),
          profile.model, profile.agentKind, { exact: true }) : null;
        if (profile?.agentKind !== 'codex' || model?.supportsUltrafastMode !== true) {
          throwIpcError('PRECONDITION_FAILED', 'Ultrafast is unavailable for the selected account and model');
        }
        assertOwnerCurrent();
      }
      if (userIntent?.rememberAgentSelection || isUserPendingAgentSwitchIntent(userIntent)) {
        assertOwnerCurrent();
        assertSharedTaskCurrent.admit();
        const result = await stagePendingUserRuntimeAxis(sessionId, userIntent, { fastMode: enabled }, assertOwnerCurrent);
        if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
        return remoteResponse ?? result;
      }
      if (await updateSavedScheduledAxis(sessionId, { fastMode: enabled }, () => {
        assertOwnerCurrent();
        assertSharedTaskCurrent.admit();
      })) {
        if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
        return remoteResponse;
      }
      if (runtimeStatus.agentKind === 'acp' && (runtimeStatus.status === 'archived' || !maker.getSession(sessionId))) {
        const target = { providerId: runtimeStatus.providerId, model: runtimeStatus.model, fastMode: enabled };
        const admitted = runtimeStatus.agentDeviceId
          ? await admitRemotePluginEngineTarget?.(runtimeStatus.agentDeviceId, target)
          : await admitPluginEngineTarget?.(target);
        if (!admitted) throwIpcError('UNSUPPORTED_CAPABILITY', 'plugin engines are not available here');
        assertStandardSpeedHonored(enabled, admitted.fastMode);
        enabled = admitted.fastMode;
        assertOwnerCurrent();
      }
      if (runtimeStatus.status === 'archived') {
        await persistFastMode();
        return remoteResponse;
      }
      const livePatch: SessionRuntimeAxisPatch = { fastMode: enabled };
      const pendingPatch = await resolvePendingRuntimeAxisPatch(sessionId, livePatch);
      const commitFastMode = () => {
        recordUserSessionRuntimeAxisMutation(sessionId, livePatch, pendingPatch);
        setSessionFastMode(sessionId, enabled);
        if (runtimeStatus.source === 'bot') return ports.rememberThreadFastMode?.(sessionId, enabled);
      };
      const sess = maker.getSession(sessionId);
      if (!sess) {
        await commitRuntimeAxisAfterPersistence({
          persist: persistFastMode,
          commit: commitFastMode,
          assertCanCommit: assertOwnerCurrent,
        });
        log.debug('set-fast-mode: session not found, no-op', { sessionId });
        return remoteResponse;
      }
      const claudeSubscription = sess.agentKind === 'claude-code' && !fastProfile?.agentDeviceId &&
        supportsSubscriptionFastPolicy(getActiveCatalog().providers.find(
          provider => provider.id === (fastProfile?.providerId ?? getSessionProvider(sessionId)),
        ));
      if (sess.agentKind !== 'codex' && sess.agentKind !== 'pi' && sess.agentKind !== 'acp' && !claudeSubscription) {
        await commitRuntimeAxisAfterPersistence({
          persist: persistFastMode,
          commit: commitFastMode,
          assertCanCommit: assertOwnerCurrent,
        });
        log.debug('set-fast-mode: agent does not implement fast mode, no-op', {
          sessionId,
          agentKind: sess.agentKind,
        });
        return remoteResponse;
      }
      if (getPendingCredentialSwitchHolder()?.has(sessionId)) {
        await commitRuntimeAxisAfterPersistence({
          persist: persistFastMode,
          commit: commitFastMode,
          assertCanCommit: assertOwnerCurrent,
        });
        log.debug('set-fast-mode: skipped live push (pending credential switch)', { sessionId });
        return remoteResponse;
      }
      const previousProfile = (await readSessionRuntimeProfiles(sessionId))?.effective;
      assertOwnerCurrent();
      assertSharedTaskCurrent.admit();
      const previousPluginSpeed = sess.agentKind === 'acp' ? sess.getFastMode() ?? false : undefined;
      await sess.setFastMode(enabled);
      enabled = sess.getFastMode() ?? enabled;
      livePatch.fastMode = enabled;
      if ('fastMode' in pendingPatch) pendingPatch.fastMode = enabled;
      await commitRuntimeAxisAfterPersistence({
        persist: persistFastMode,
        commit: commitFastMode,
        assertCanCommit: assertOwnerCurrent,
        ...(previousProfile
          ? {
              recoverAfterPersistenceFailure: () =>
                recoverRemoteRuntimeAxisPersistence(
                  sessionId,
                  previousProfile,
                  { fastMode: enabled },
                  runtimeOwnerEpoch,
                ),
            }
          : previousPluginSpeed !== undefined
            ? { recoverAfterPersistenceFailure: () => sess.setFastMode(previousPluginSpeed) }
            : {}),
      });
      return remoteResponse;
    };
    return withSendToSessionLock(sessionId, async () => {
      await assertReviewSettingsUnlocked(sessionId, true);
      assertOwnerCurrent();
      try {
        return await applyFastMode();
      } finally {
        if (sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) {
          await broadcastSessionRuntimeProjection(sessionId).catch((error) => {
            log.debug('set-fast-mode runtime projection broadcast failed', {
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
      }
    });
  };
}
