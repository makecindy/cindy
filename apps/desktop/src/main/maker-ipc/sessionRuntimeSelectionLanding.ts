import type { Maker } from '@cindy/maker-core';
import { eq } from 'drizzle-orm';
import { dbToMakerAgentKind, isPluginEngineKind } from '../../shared/agentKindConversion.js';
import { isPluginEngineSwitchSourceAllowed } from '../../shared/pluginEngines.js';
import { hasBuiltinAgentKind } from '../maker-host/engineKind.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { getSessionRowSnapshotStrict } from '../localDb/sessionDispatchSnapshot.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { readProvidersForSessionModelRecovery } from '../maker-host/provider-service.js';
import { getSessionEffort, getSessionFastMode } from '../maker-host/session-effort-store.js';
import { getSessionProvider, hasSessionProvider } from '../maker-host/session-provider-store.js';
import type { Logger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { describeErrorChain } from '../utils/errorChain.js';
import { recoverRenamedSessionModelBeforeSend } from './renamedSessionModelRecovery';
import type { MakerSessionAgentSwitchHandlerDeps, PendingAgentSwitchIntent, PendingAgentSwitchRegistry } from './sessionAgentSwitchHandler.js';
import {
  getSessionRuntimeControlSnapshot,
  sessionRuntimeGenerationMatches,
  type SessionRuntimeProfile,
} from './sessionRuntimeControl.js';
import { pendingHarnessRuntimeMutation, userStagedSelectionProjection } from './sessionRuntimeHarnessSelection.js';
import { projectAcpRuntimeProfiles } from './localSessionRuntimeReader.js';
import type { ApplySessionRuntimeSelection, createHandleSetModel } from './sessionRuntimeSelectionApply.js';

export function createSelectSameAgentModel(ports: {
  applySessionRuntimeSelection: ApplySessionRuntimeSelection;
}): NonNullable<MakerSessionAgentSwitchHandlerDeps['selectSameAgentModel']> {
  const { applySessionRuntimeSelection } = ports;
  return async (sessionId, intent, applyNow, assertSelectionCurrent, beforeMutation, pendingSelectionAccess, nextInputChars) => {
    const result = await applySessionRuntimeSelection(sessionId, intent.model, intent.providerId, {
      effort: (intent.effort ?? null) as SessionRuntimeProfile['effort'],
      fastMode: intent.fastMode ?? false,
      ...(intent.thinking !== undefined ? { thinking: intent.thinking } : {}),
      ...(intent.confirmedContextWindow ? { confirmedContextWindow: intent.confirmedContextWindow } : {}),
    }, { source: 'user', sessionLockHeld: true, applyingUserSelectionOnSend: applyNow,
      ...(applyNow ? {} : { useStoredRoute: true }),
      modelChoiceCommit: intent.modelChoiceCommit ?? (applyNow && intent.persistedModelChoice
        ? { expected: intent.persistedModelChoice, binding: null } : undefined),
      ...(applyNow && intent.rememberLocalSelection ? { requireStoredLocalModel: true as const } : {}),
      runtimeSource: intent.runtimeSource, configStaged: intent.configStaged === true,
      reselectBuiltinCodexSource: intent.reselectBuiltinCodexSource,
      ...(intent.preserveModelGroupBinding === true ? { preserveModelGroupBinding: true } : {}),
      ...(intent.modelGroupPickedKey ? { modelGroupPickedKey: intent.modelGroupPickedKey } : {}),
      ...(intent.routeChangeAttribution ? { routeChangeAttribution: intent.routeChangeAttribution } : {}),
      credentialSelectionAxes: intent.credentialSelectionAxes ?? {
        effort: !intent.configStaged && intent.effort !== undefined,
        fastMode: !intent.configStaged && intent.fastMode !== undefined,
      },
      deviceLinkModelSelectionOrigin: intent.deviceLinkModelSelectionOrigin,
      nextInputChars, assertSelectionCurrent, beforeMutation, pendingSelectionAccess });
    if (result.contextWindowConfirmationRequired !== undefined) {
      throwIpcError('PRECONDITION_FAILED', 'Model context window changed or was unknown; select the model again to confirm');
    }
    return result;
  };
}

export function createCanApplyAutomaticRuntimeSelection(ports: {
  agentSwitchPending: PendingAgentSwitchRegistry;
}): (sessionId: string, expectedGeneration?: number) => boolean {
  const { agentSwitchPending } = ports;
  const canApplyAutomaticRuntimeSelection = (sessionId: string, expectedGeneration?: number): boolean =>
    !agentSwitchPending.get(sessionId) &&
    sessionRuntimeGenerationMatches(sessionId, expectedGeneration);
  return canApplyAutomaticRuntimeSelection;
}

export function createReadSessionRuntimeProfiles(ports: {
  maker: Pick<Maker, 'getSessionMeta' | 'getSession'>;
  agentSwitchPending: PendingAgentSwitchRegistry;
  log: Logger;
}) {
  const { maker, agentSwitchPending, log } = ports;
  const readSessionRuntimeProfiles = async (sessionId: string) => {
    const meta = await maker.getSessionMeta(sessionId);
    if (!meta || !hasBuiltinAgentKind(meta)) return null;
    const pendingIntent = agentSwitchPending.get(sessionId);
    let baseline: SessionRuntimeProfile = {
      agentDeviceId: null,
      agentKind: meta.agentKind,
      model: meta.model,
      providerId: null,
      effort: meta.effort ?? null,
      fastMode: (meta.fastMode === 'ultrafast' ? 'ultrafast' : meta.fastMode === true),
    };
    let baselineError: string | undefined;
    try {
      const [row] = await getDbClient()
        .drizzle.select({
          agentKind: sessions.agentKind,
          agentDeviceId: sessions.agentDeviceId,
          model: sessions.model,
          providerId: sessions.providerId,
          effort: sessions.effort,
          fastMode: sessions.fastMode,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      if (row) {
        baseline = {
          agentKind: dbToMakerAgentKind(row.agentKind),
          agentDeviceId: row.agentDeviceId ?? null,
          model: row.model,
          providerId: row.providerId?.trim() || null,
          effort: row.effort,
          fastMode: (row.fastMode === 'ultrafast' ? 'ultrafast' : row.fastMode === true),
        };
      }
    } catch (error) {
      baselineError = describeErrorChain(error);
      log.debug('session runtime baseline lookup failed', {
        sessionId,
        error: baselineError,
      });
    }
    const control = getSessionRuntimeControlSnapshot(sessionId);
    const live = maker.getSession(sessionId);
    const effective: SessionRuntimeProfile = control.effectiveOverride
      ? {
          ...control.effectiveOverride,
          agentDeviceId: control.effectiveOverride.agentDeviceId ?? baseline.agentDeviceId ?? null,
        }
      : {
          agentDeviceId: baseline.agentDeviceId ?? null,
          agentKind: live && hasBuiltinAgentKind(live) ? live.agentKind : meta.agentKind,
          model: live?.model ?? meta.model,
          providerId: hasSessionProvider(sessionId)
            ? getSessionProvider(sessionId)
            : baseline.providerId,
          effort:
            (getSessionEffort(sessionId) as SessionRuntimeProfile['effort']) ?? meta.effort ?? null,
          fastMode: live ? getSessionFastMode(sessionId) : (meta.fastMode ?? false),
        };
    const pendingMutation = pendingHarnessRuntimeMutation(pendingIntent, control.generation, effective.agentDeviceId)
      ?? userStagedSelectionProjection(pendingIntent, control.generation, effective.agentDeviceId)
      ?? control.pending;
    return baselineError !== undefined
      ? { baseline, effective, control, pendingMutation, baselineIncomplete: true, baselineError }
      : { baseline, effective, control, pendingMutation };
  };
  return readSessionRuntimeProfiles;
}

export async function readAcpSessionRuntimeProfiles(
  sessionId: string,
  getLive: Pick<Maker, 'getSession'>['getSession'],
  pendingIntent?: PendingAgentSwitchIntent,
) {
  const row = await getSessionRowSnapshotStrict(sessionId);
  if (!row?.model || !isPluginEngineKind(row.agentKind) || !isPluginEngineSwitchSourceAllowed(row.source) || row.status === 'deleted' || row.remoteHostId) return null;
  const control = getSessionRuntimeControlSnapshot(sessionId);
  const projected = projectAcpRuntimeProfiles({ ...row, model: row.model }, getLive(sessionId));
  const pendingMutation = pendingHarnessRuntimeMutation(pendingIntent, control.generation, projected.effective.agentDeviceId)
    ?? userStagedSelectionProjection(pendingIntent, control.generation, projected.effective.agentDeviceId)
    ?? control.pending;
  return { ...projected, control, pendingMutation };
}

export function createRecoverRenamedSessionModelOnSend(ports: {
  agentSwitchPending: PendingAgentSwitchRegistry;
  getDesktopProviderService: () => Pick<ReturnType<typeof import('../maker-host/createDesktopProviderService.js').getDesktopProviderService>, 'listProviders'>;
  readSessionRuntimeProfiles: ReturnType<typeof createReadSessionRuntimeProfiles>;
  handleSetModel: ReturnType<typeof createHandleSetModel>;
}): (sessionId: string, assertCurrent?: () => void) => Promise<void> {
  const { agentSwitchPending, getDesktopProviderService, readSessionRuntimeProfiles, handleSetModel } = ports;
  return async (sessionId, assertCurrent) => {
    assertCurrent?.();
    if (agentSwitchPending.get(sessionId)) return;
    const [row] = await getDbClient().drizzle.select({
      status: sessions.status,
      model: sessions.model,
      providerId: sessions.providerId,
      agentKind: sessions.agentKind,
      remoteHostId: sessions.remoteHostId,
      agentDeviceId: sessions.agentDeviceId,
      effort: sessions.effort,
      fastMode: sessions.fastMode,
    }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    if (!row || row.status !== 'active' || !row.providerId ||
        row.remoteHostId || row.agentDeviceId || isPluginEngineKind(row.agentKind)) return;
    assertCurrent?.();
    const providers = await readProvidersForSessionModelRecovery(
      getDesktopProviderService(), getActiveCatalog, row.providerId, dbToMakerAgentKind(row.agentKind),
    );
    assertCurrent?.();
    const profiles = await readSessionRuntimeProfiles(sessionId);
    assertCurrent?.();
    await recoverRenamedSessionModelBeforeSend({
      route: { ...row, agentKind: dbToMakerAgentKind(row.agentKind) },
      effectiveRoute: profiles?.effective ?? null,
      hasPendingSelection: !!agentSwitchPending.get(sessionId) || !!profiles?.pendingMutation,
      providers,
      apply: (model, providerId) => handleSetModel(
        sessionId, model, providerId, undefined,
        { effort: row.effort as SessionRuntimeProfile['effort'], fastMode: row.fastMode },
        {
          source: 'agent', sessionLockHeld: true, applyingUserSelectionOnSend: true,
          persistRenamedSessionModel: true,
          assertSelectionCurrent: assertCurrent,
          expectedGeneration: getSessionRuntimeControlSnapshot(sessionId).generation,
        },
      ),
    });
  };
}
