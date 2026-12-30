import { assertStandardSpeedHonored, pluginEngineSelectionSpeed } from './pluginEngineSessionAdmission.js';
import { acpHarnessKeyFromProviderId } from '@cindy/maker-core';
import {
  effectiveSourceIdForModel,
  findCatalogModel,
  isLocalOnlyProviderForAgent,
  type ProviderView,
} from '@cindy/model-providers';
import { isPluginEngineEffort } from '../../shared/pluginEngines.js';
import type { ScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import {
  resolveExclusiveSetModelReroute,
  resolveSetModelGuardProviderId,
} from '../maker-host/model-route-guard.js';
import { normalizeSessionProviderId } from '../maker-host/session-provider-store.js';
import { markModelGroupSessionTaskEffort, unbindModelGroupSession } from '../model-groups/sessionBindings.js';
import { assertSshCodexModel, readSshCodexModelList } from '../remote-ssh/codex-model-list.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  recordSessionRuntimeRouteChange,
  recordUserSessionRuntimeMutation,
  resolveSessionRuntimeAxes,
  type SessionRuntimeProfile,
} from './sessionRuntimeControl.js';
import type {
  InternalRuntimeSelectionOptions,
  SessionRuntimeSelectionPorts,
} from './sessionRuntimeSelectionApply.js';
import type { createSharedTaskSettingGuard } from './sharedTaskSetting.js';

export async function applyScheduledBaselineSelection(input: {
  sessionId: string;
  model: string;
  providerId: string | null | undefined;
  atomicSelection:
    | { effort: SessionRuntimeProfile['effort']; fastMode: boolean | 'ultrafast'; thinking?: boolean; taskChoice?: true }
    | undefined;
  routeExplicit: boolean;
  explicitBotSelection: boolean;
  remoteHostId: string | null;
  currentAgentDeviceId: string | null;
  rawScheduledModelBaseline: string | null;
  baseline: ScheduledModelBaseline;
  internalOptions: InternalRuntimeSelectionOptions;
  ports: Pick<
    SessionRuntimeSelectionPorts,
    | 'agentSwitchPending'
    | 'agentSwitchDeps'
    | 'assertModelRouteUsable'
    | 'readUsableAgentDeviceProviders'
    | 'updateScheduledPreference'
    | 'reconcileBotModelRoute'
    | 'broadcastSessionPatched'
    | 'broadcastSessionRuntimeProjection'
    | 'markRemoteSettingPersistedInsideHandler'
    | 'getDesktopProviderService'
    | 'listSshCodexProviders'
    | 'log'
  >;
  assertRuntimeOwnerCurrent: () => void;
  assertSharedTaskCurrent: ReturnType<typeof createSharedTaskSettingGuard>;
  supersededByOwnerBoundary: () => boolean;
}): Promise<{
  deferred: boolean;
  superseded: boolean;
  generation?: number;
  persistedRoute?: true;
  effectiveProviderId?: string | null;
  effectiveModelId?: string;
}> {
  const {
    sessionId, model, providerId, atomicSelection, routeExplicit, remoteHostId,
    currentAgentDeviceId, rawScheduledModelBaseline, baseline, internalOptions, ports,
    assertRuntimeOwnerCurrent, assertSharedTaskCurrent, supersededByOwnerBoundary,
  } = input;
  const {
    agentSwitchPending, agentSwitchDeps, assertModelRouteUsable, readUsableAgentDeviceProviders,
    updateScheduledPreference, reconcileBotModelRoute, broadcastSessionPatched,
    broadcastSessionRuntimeProjection, markRemoteSettingPersistedInsideHandler,
    getDesktopProviderService, listSshCodexProviders, log,
  } = ports;
  const baselineDeviceId = baseline.agentDeviceId === undefined
    ? (currentAgentDeviceId ?? null)
    : baseline.agentDeviceId;

  if (baseline.agentKind === 'acp') {
    if (!baseline.providerId || !acpHarnessKeyFromProviderId(baseline.providerId)
      || (providerId != null && providerId !== baseline.providerId)) {
      throwIpcError('PRECONDITION_FAILED', 'a plugin engine task cannot switch to another engine or model source');
    }
    const engineElsewhere = !!baselineDeviceId && !remoteHostId;
    if (engineElsewhere && !agentSwitchDeps.admitRemotePluginEngineTarget) {
      throwIpcError('PRECONDITION_FAILED', 'switching to a plugin engine on another computer is not available here');
    }
    if (!engineElsewhere && !agentSwitchDeps.admitPluginEngineTarget) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'plugin engines are not available here');
    }
    if (internalOptions.beforeMutation) await internalOptions.beforeMutation();
    assertRuntimeOwnerCurrent();
    assertSharedTaskCurrent.admit();
    const requestedSpeed = pluginEngineSelectionSpeed({
      selection: atomicSelection, stored: baseline.fastMode, sameModel: model === baseline.model,
      explicit: internalOptions.fastExplicit ?? (internalOptions.configStaged === true ? false : undefined),
    });
    const speed = requestedSpeed.explicit
      ? { fastMode: requestedSpeed.fastMode } : { carriedFastMode: requestedSpeed.fastMode };
    const target = engineElsewhere
      ? await agentSwitchDeps.admitRemotePluginEngineTarget!(baselineDeviceId, {
          providerId: baseline.providerId,
          model,
          effort: atomicSelection?.effort,
          ...speed,
        })
      : await agentSwitchDeps.admitPluginEngineTarget!({
          providerId: baseline.providerId,
          model,
          effort: atomicSelection?.effort,
          ...speed,
        });
    assertStandardSpeedHonored(speed.fastMode, target.fastMode);
    assertRuntimeOwnerCurrent();
    assertSharedTaskCurrent.admit();
    const effort = isPluginEngineEffort(target.effort) ? target.effort : undefined;
    const sameAcpModelOnly =
      atomicSelection?.taskChoice === true
      && target.model === baseline.model
      && (providerId == null || providerId === baseline.providerId);
    const saved = await updateScheduledPreference(
      sessionId,
      { model: target.model, effort: effort ?? null, fastMode: target.fastMode },
      rawScheduledModelBaseline,
      routeExplicit && !sameAcpModelOnly,
    );
    if (saved === false) {
      return { deferred: false, superseded: true };
    }
    assertRuntimeOwnerCurrent();
    if (agentSwitchPending.get(sessionId)) {
      await agentSwitchPending.clear(sessionId);
      broadcastSessionPatched(sessionId, {
        agentSwitchIntent: null,
        agentSwitchIntentCanceled: true,
      });
    }
    if (input.explicitBotSelection && !atomicSelection?.taskChoice) {
      await reconcileBotModelRoute.acceptTaskChoice(sessionId, 'user');
      assertRuntimeOwnerCurrent();
    }
    if (sameAcpModelOnly) {
      if (effort) markModelGroupSessionTaskEffort(sessionId, effort);
    } else if (!internalOptions.preserveModelGroupBinding) {
      unbindModelGroupSession(sessionId);
      if (await agentSwitchPending.clearDeferredRoute?.(sessionId)) {
        await broadcastSessionRuntimeProjection(sessionId).catch((error) => {
          log.debug('acp runtime projection broadcast failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    }
    assertRuntimeOwnerCurrent();
    const generation = recordUserSessionRuntimeMutation(sessionId);
    recordSessionRuntimeRouteChange(sessionId, {
      by:
        internalOptions.routeChangeAttribution?.by ??
        (internalOptions.runtimeSource === 'agent' ? 'agent' : 'user'),
      reason: internalOptions.routeChangeAttribution?.reason ?? 'explicit',
      from: {
        agentKind: 'acp',
        model: baseline.model,
        providerId: baseline.providerId,
        agentDeviceId: baselineDeviceId,
      },
      to: {
        agentKind: 'acp',
        model: target.model,
        providerId: baseline.providerId,
        agentDeviceId: baselineDeviceId,
      },
    });
    const response = {
      deferred: false,
      superseded: false,
      generation,
      persistedRoute: true as const,
      effectiveModelId: target.model,
      effectiveProviderId: baseline.providerId,
    };
    if (isDeviceLinkInvoke()) markRemoteSettingPersistedInsideHandler(response);
    return response;
  }

  if (!model.trim()) {
    throwIpcError('INVALID_PARAMS', 'model is required');
  }
  const baselineAgent = baseline.agentKind;
  const requestedProviderId = normalizeSessionProviderId(
    typeof providerId === 'string' || providerId === null ? providerId : undefined,
  );
  const guardProviderId = resolveSetModelGuardProviderId(
    requestedProviderId,
    baseline.providerId,
  );
  let effectiveProviderId = requestedProviderId;
  const sshCodexProviders = remoteHostId && baselineAgent === 'codex'
    ? await readSshCodexModelList({ id: remoteHostId }, listSshCodexProviders)
    : null;
  let nextEffort = atomicSelection ? atomicSelection.effort : baseline.effort;
  let nextFastMode = atomicSelection ? atomicSelection.fastMode : baseline.fastMode;
  let runtimeProviders: ProviderView[];

  if (baselineDeviceId && !remoteHostId) {
    if (!readUsableAgentDeviceProviders) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'remote execution is not available here');
    }
    runtimeProviders = await readUsableAgentDeviceProviders(
      baselineDeviceId,
      baselineAgent,
      model,
      guardProviderId,
    );
    if (supersededByOwnerBoundary()) {
      return { deferred: false, superseded: true };
    }
  } else {
    runtimeProviders = sshCodexProviders ?? await getDesktopProviderService().listProviders({
      allowSideEffects: false,
      catalog: getActiveCatalog(),
    });
    if (sshCodexProviders) {
      assertSshCodexModel(sshCodexProviders, model, guardProviderId);
    } else if (routeExplicit) {
      const reroute = await assertModelRouteUsable(baselineAgent, model, guardProviderId);
      effectiveProviderId = resolveExclusiveSetModelReroute(
        requestedProviderId,
        baseline.providerId,
        reroute,
        true,
        getActiveCatalog().providers,
      );
    }
    if (remoteHostId) {
      const targetId = effectiveProviderId === undefined ? baseline.providerId : effectiveProviderId;
      const target = (sshCodexProviders ?? getActiveCatalog().providers).find((provider) => provider.id === targetId);
      if (target && isLocalOnlyProviderForAgent(target, baselineAgent)) {
        throwIpcError('INVALID_PARAMS', 'This provider requires local execution');
      }
    }
  }

  const selectedProviderId =
    effectiveProviderId === null
      ? null
      : (normalizeSessionProviderId(effectiveProviderId) ?? baseline.providerId);
  const actualProviderId =
    selectedProviderId ?? effectiveSourceIdForModel(runtimeProviders, null, model, baselineAgent);
  const provider = runtimeProviders.find((candidate) => candidate.id === actualProviderId);
  const catalogModel = findCatalogModel(provider, model, baselineAgent, { exact: true });
  if (atomicSelection) {
    if ((!provider?.connected && routeExplicit) || !catalogModel) {
      throwIpcError(
        baselineAgent === 'pi' && provider?.connected && !catalogModel
          ? 'MODEL_SELECTION_UNAVAILABLE'
          : 'INVALID_PARAMS',
        `model "${model}" is unavailable from provider "${actualProviderId ?? 'default'}"`,
      );
    }
    const axes = resolveSessionRuntimeAxes({
      model: catalogModel,
      effort: atomicSelection.effort,
      fastMode: atomicSelection.fastMode,
      effortExplicit: true,
      fastExplicit: true,
      allowFixedEffortPlaceholder: true,
    });
    if (!axes.ok && axes.reason === 'effort-unavailable') {
      throwIpcError('INVALID_PARAMS', `effort "${atomicSelection.effort}" is unavailable for model "${model}"`);
    }
    if (!axes.ok) {
      throwIpcError('INVALID_PARAMS', `Fast is unavailable for model "${model}"`);
    }
    nextEffort = axes.effort;
    nextFastMode = axes.fastMode;
  } else if (catalogModel) {
    const axes = resolveSessionRuntimeAxes({
      model: catalogModel,
      effort: baseline.effort,
      fastMode: baseline.fastMode,
      effortExplicit: false,
      fastExplicit: false,
      allowFixedEffortPlaceholder: true,
    });
    if (axes.ok) {
      nextEffort = axes.effort;
      nextFastMode = axes.fastMode;
    }
  }

  if (internalOptions.beforeMutation) await internalOptions.beforeMutation();
  assertRuntimeOwnerCurrent();
  assertSharedTaskCurrent.admit();
  const nextProviderId = effectiveProviderId === undefined ? baseline.providerId : effectiveProviderId;
  const saved = await updateScheduledPreference(
    sessionId,
    {
      model,
      providerId: nextProviderId,
      effort: nextEffort ?? null,
      fastMode: nextFastMode,
      ...(baselineAgent === 'pi' ? {
        thinking: atomicSelection?.thinking ?? (
          model === baseline.model && nextProviderId === baseline.providerId ? baseline.thinking : undefined
        ),
      } : {}),
    },
    rawScheduledModelBaseline,
    routeExplicit,
  );
  if (saved === false) {
    return { deferred: false, superseded: true };
  }
  assertRuntimeOwnerCurrent();
  if (agentSwitchPending.get(sessionId)) {
    await agentSwitchPending.clear(sessionId);
    broadcastSessionPatched(sessionId, {
      agentSwitchIntent: null,
      agentSwitchIntentCanceled: true,
    });
  }
  if (input.explicitBotSelection) {
    await reconcileBotModelRoute.acceptTaskChoice(sessionId, 'user');
    assertRuntimeOwnerCurrent();
  } else {
    await reconcileBotModelRoute.acceptTaskChoice(sessionId).catch(() => {});
  }
  if (!internalOptions.preserveModelGroupBinding) {
    unbindModelGroupSession(sessionId);
    if (await agentSwitchPending.clearDeferredRoute?.(sessionId)) {
      await broadcastSessionRuntimeProjection(sessionId).catch((error) => {
        log.debug('scheduled baseline runtime projection broadcast failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }
  assertRuntimeOwnerCurrent();
  const generation = recordUserSessionRuntimeMutation(sessionId);
  recordSessionRuntimeRouteChange(sessionId, {
    by:
      internalOptions.routeChangeAttribution?.by ??
      (internalOptions.runtimeSource === 'agent' ? 'agent' : 'user'),
    reason: internalOptions.routeChangeAttribution?.reason ?? 'explicit',
    from: {
      agentKind: baselineAgent,
      model: baseline.model,
      providerId: baseline.providerId,
      agentDeviceId: baselineDeviceId,
    },
    to: {
      agentKind: baselineAgent,
      model,
      providerId: nextProviderId,
      agentDeviceId: baselineDeviceId,
    },
  });
  const response = {
    deferred: false,
    superseded: false,
    generation,
    persistedRoute: true as const,
    effectiveModelId: model,
    effectiveProviderId: nextProviderId,
  };
  if (isDeviceLinkInvoke()) markRemoteSettingPersistedInsideHandler(response);
  return response;
}
