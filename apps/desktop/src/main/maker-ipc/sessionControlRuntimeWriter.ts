import { assertStandardSpeedHonored } from './pluginEngineSessionAdmission.js';
import { acpHarnessKeyFromProviderId, type AgentKind, type Effort, type EngineKind } from '@cindy/maker-core';
import type { SessionRuntimeProfile as ToolRuntimeProfile } from '@cindy/mcps';
import { effectiveSourceIdForModel, findCatalogModel, type ProviderView } from '@cindy/model-providers';
import { isPluginEngineEffort } from '../../shared/pluginEngines.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { markModelGroupSessionTaskEffort, targetMatchesPickedKey, unbindModelGroupSession } from '../model-groups/sessionBindings.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { withSendToSessionLock } from './sendToSessionLock.js';
import { performSessionAgentSwitch } from './sessionAgentSwitchHandler.js';
import type {
  SessionControlServiceDeps,
  SessionRuntimePendingProjection,
  SessionRuntimeSetResult,
} from './sessionControlService.js';
import { captureSessionRuntimeControlOwnerEpoch, getSessionRuntimeControlSnapshot,
  mergeSessionRuntimeProfilePatch, resolveSessionRuntimeAxes, type SessionRuntimeProfile } from './sessionRuntimeControl.js';
import type { ReadUsableAgentDeviceProviders } from './sessionRuntimeAxisSettings.js';
import { pendingHarnessRuntimeMutation, setSessionRuntimeHarness, stagedSelectionProfile } from './sessionRuntimeHarnessSelection.js';
import type { ApplySessionRuntimeSelection, SessionRuntimeSelectionPorts } from './sessionRuntimeSelectionApply.js';
import type { createReadSessionRuntimeProfiles } from './sessionRuntimeSelectionLanding.js';

export function resolveCatalogRuntimeAxes(
  provider: ProviderView | undefined,
  profile: Pick<SessionRuntimeProfile, 'agentKind' | 'model' | 'effort' | 'fastMode'>,
  explicit: { effort: boolean; fast: boolean },
) {
  const model = findCatalogModel(provider, profile.model, profile.agentKind, { exact: true });
  if (!provider?.connected || !model) {
    return { ok: false, message: `model "${profile.model}" is unavailable for harness "${profile.agentKind}"` } as const;
  }
  const axes = resolveSessionRuntimeAxes({
    model, effort: profile.effort, fastMode: profile.fastMode,
    effortExplicit: explicit.effort, fastExplicit: explicit.fast,
  });
  return axes.ok ? axes : {
    ok: false, message: `target model runtime axes unavailable: ${axes.reason}`,
  } as const;
}

type TaskChoicePorts = Pick<SessionRuntimeSelectionPorts, 'reconcileBotModelRoute' | 'updateScheduledPreference'> & {
  onExplicitRouteSelected?: (sessionId: string) => void;
};

export function createKeepSessionTaskChoice({
  reconcileBotModelRoute, updateScheduledPreference, onExplicitRouteSelected,
}: TaskChoicePorts) {
  return async (sessionId: string, choice: {
    changesRoute: boolean;
    preserveModelGroupBinding?: boolean;
    changesEffort?: boolean;
    effort?: string;
  }): Promise<void> => {
    if (choice.changesRoute) {
      onExplicitRouteSelected?.(sessionId);
      if (!choice.preserveModelGroupBinding) unbindModelGroupSession(sessionId);
    } else if (choice.changesEffort) {
      markModelGroupSessionTaskEffort(sessionId, choice.effort);
    }
    await updateScheduledPreference(sessionId, null).catch(() => false);
    await reconcileBotModelRoute.acceptTaskChoice(sessionId).catch(() => {});
  };
}

type RuntimeWriter<Kind extends EngineKind> = (
  input: Parameters<SessionControlServiceDeps['setSessionRuntime']>[0],
) => Promise<SessionRuntimeSetResult<AgentKind | Kind>>;

type RuntimeRoutePorts<Kind extends EngineKind> = Pick<SessionRuntimeSelectionPorts,
  'agentSwitchPending' | 'agentSwitchDeps' | 'assertModelRouteUsable' | 'getDesktopProviderService'> & {
  keepSessionTaskChoice: ReturnType<typeof createKeepSessionTaskChoice>;
  readSessionRuntimeProfiles: ReturnType<typeof createReadSessionRuntimeProfiles>;
  readAcpSessionRuntimeProfiles?: (sessionId: string) => Promise<{ effective: ToolRuntimeProfile<Kind> } | null>;
  readUsableAgentDeviceProviders: ReadUsableAgentDeviceProviders;
  shouldApplyExclusiveProviderRerouteLive: typeof import('../maker-host/model-route-guard-live.js').shouldApplyExclusiveProviderRerouteLive;
  applySessionRuntimeSelection: ApplySessionRuntimeSelection;
  runtimeSelectionRequiresModelWindowConfirmation: (result: Awaited<ReturnType<ApplySessionRuntimeSelection>>) => boolean;
  isSelfDeviceId?: (deviceId: string) => boolean;
  settlePendingRuntimeControlIfIdle?: (sessionId: string) => void;
  applyModelGroup?: (params: {
    targetSessionId: string;
    modelGroup: string;
    expectedGeneration?: number;
    beforeMutation?: () => Promise<void>;
    builtinSourceOnly?: true;
    effort?: Effort | null;
    fastMode?: boolean | 'ultrafast';
    writeConcrete: (input: {
      targetSessionId: string;
      expectedGeneration?: number;
      beforeMutation?: () => Promise<void>;
      preserveModelGroupBinding?: boolean;
      modelGroupPickedKey?: string;
      patch: {
        harness?: EngineKind;
        agentDeviceId?: string | null;
        model?: string;
        providerId?: string | null;
        effort?: Effort | null;
        fastMode?: boolean | 'ultrafast';
      };
    }) => Promise<SessionRuntimeSetResult<AgentKind | Kind>>;
  }) => Promise<SessionRuntimeSetResult<AgentKind | Kind>>;
};

export function createSessionControlRuntimeWriter<Kind extends EngineKind = AgentKind>(ports: RuntimeRoutePorts<Kind>): RuntimeWriter<Kind> {
  const { agentSwitchPending, agentSwitchDeps, assertModelRouteUsable, getDesktopProviderService,
    keepSessionTaskChoice, readSessionRuntimeProfiles, readAcpSessionRuntimeProfiles, readUsableAgentDeviceProviders,
    shouldApplyExclusiveProviderRerouteLive, applySessionRuntimeSelection, runtimeSelectionRequiresModelWindowConfirmation,
    isSelfDeviceId, settlePendingRuntimeControlIfIdle, applyModelGroup } = ports;
  const writeConcrete: RuntimeWriter<Kind> = async ({
    targetSessionId, expectedGeneration, patch, beforeMutation, preserveModelGroupBinding, modelGroupPickedKey, builtinSourceOnly,
  }) => {
    if (builtinSourceOnly && patch.harness === 'acp') {
      return {
        ok: false,
        errorCode: 'UNSUPPORTED_CAPABILITY',
        message: 'Plugin engines are unavailable for this built-in runtime control.',
      };
    }
    const normalizedAgentDeviceId =
      typeof patch.agentDeviceId === 'string' && isSelfDeviceId?.(patch.agentDeviceId)
        ? null
        : patch.agentDeviceId;
    const normalizedPatch = normalizedAgentDeviceId === patch.agentDeviceId
      ? patch
      : { ...patch, agentDeviceId: normalizedAgentDeviceId };
    const changesRoute = normalizedPatch.harness !== undefined ||
      normalizedPatch.agentDeviceId !== undefined ||
      normalizedPatch.model !== undefined ||
      normalizedPatch.providerId !== undefined;
    const keepModelGroupBinding = !changesRoute || preserveModelGroupBinding === true;
    const keepAsTaskChoice = async <T extends { ok: boolean }>(result: T): Promise<T> => {
      if (result.ok) {
        await keepSessionTaskChoice(targetSessionId, {
          changesRoute,
          preserveModelGroupBinding,
          changesEffort: normalizedPatch.effort !== undefined,
          ...(typeof normalizedPatch.effort === 'string' ? { effort: normalizedPatch.effort } : {}),
        });
      }
      return result;
    };
    const runHarnessSwitch = async (switchPatch: typeof normalizedPatch, revisesSshSelection = false) => keepAsTaskChoice(await setSessionRuntimeHarness<AgentKind | Kind>({
      withSessionLock: withSendToSessionLock,
      ownerEpoch: captureSessionRuntimeControlOwnerEpoch,
      generation: (id) => getSessionRuntimeControlSnapshot(id).generation,
      pendingRevision: (id) => agentSwitchPending.revision!(id),
      pending: (id) => agentSwitchPending.get(id),
      read: async (id) => (await readSessionRuntimeProfiles(id))?.effective
        ?? (builtinSourceOnly ? null : (await readAcpSessionRuntimeProfiles?.(id))?.effective)
        ?? null,
      resolve: async (profile, explicit) => {
        if (revisesSshSelection) return profile;
        if (profile.agentKind === 'acp') {
          if (builtinSourceOnly) {
            throwIpcError('UNSUPPORTED_CAPABILITY', 'Plugin engines are unavailable for this built-in runtime control.');
          }
          if (!profile.providerId || !acpHarnessKeyFromProviderId(profile.providerId)) {
            throwIpcError('INVALID_PARAMS', 'harness "acp" requires a valid plugin engine provider_id (acp-plugin:...)');
          }
          const target = {
            providerId: profile.providerId,
            model: profile.model,
            effort: profile.effort ?? '',
            ...(explicit.fast ? { fastMode: profile.fastMode } : { carriedFastMode: profile.fastMode }),
          };
          const admitted = profile.agentDeviceId
            ? (agentSwitchDeps.admitRemotePluginEngineTarget
                ? await agentSwitchDeps.admitRemotePluginEngineTarget(profile.agentDeviceId, target)
                : throwIpcError('UNSUPPORTED_CAPABILITY', 'Remote plugin engines are unavailable on this host'))
            : (agentSwitchDeps.admitPluginEngineTarget
                ? await agentSwitchDeps.admitPluginEngineTarget(target)
                : throwIpcError('UNSUPPORTED_CAPABILITY', 'Plugin engines are unavailable on this host'));
          if (explicit.fast) assertStandardSpeedHonored(profile.fastMode, admitted.fastMode);
          const admittedEffort = isPluginEngineEffort(admitted.effort) ? (admitted.effort as Effort) : null;
          if (explicit.effort && profile.effort !== null && admittedEffort !== profile.effort) {
            throwIpcError('INVALID_PARAMS', 'target model runtime axes unavailable: effort-unavailable');
          }
          return {
            ...profile,
            model: admitted.model,
            providerId: profile.providerId,
            effort: admittedEffort,
            fastMode: admitted.fastMode,
          };
        }
        const builtinProfile: SessionRuntimeProfile = {
          ...(profile.agentDeviceId !== undefined ? { agentDeviceId: profile.agentDeviceId } : {}),
          agentKind: profile.agentKind,
          model: profile.model,
          providerId: profile.providerId,
          effort: profile.effort,
          fastMode: profile.fastMode,
        };
        const reroute = builtinProfile.agentDeviceId ? undefined
          : await assertModelRouteUsable(builtinProfile.agentKind, builtinProfile.model, builtinProfile.providerId);
        const providers = builtinProfile.agentDeviceId
          ? await readUsableAgentDeviceProviders(builtinProfile.agentDeviceId, builtinProfile.agentKind, builtinProfile.model, builtinProfile.providerId)
          : await getDesktopProviderService().listProviders({ allowSideEffects: false, catalog: getActiveCatalog() });
        const providerId = reroute && shouldApplyExclusiveProviderRerouteLive(builtinProfile.providerId)
          ? reroute
          : builtinProfile.providerId ?? effectiveSourceIdForModel(providers, null, builtinProfile.model, builtinProfile.agentKind);
        const provider = providers.find((candidate) => candidate.id === providerId);
        const axes = resolveCatalogRuntimeAxes(provider, builtinProfile, explicit);
        if (!axes.ok) throwIpcError('INVALID_PARAMS', axes.message);
        return { ...builtinProfile, providerId: providerId ?? null, effort: axes.effort, fastMode: axes.fastMode };
      },
      stage: async (id, profile, assertSelectionCurrent, beforeMutation, source) => {
        const previous = !changesRoute ? agentSwitchPending.get(id) : undefined;
        const pickedKey = modelGroupPickedKey && targetMatchesPickedKey(modelGroupPickedKey, profile)
          ? modelGroupPickedKey : previous?.modelGroupPickedKey;
        const preserveBinding = Boolean(pickedKey) || (!changesRoute && (source === 'user' || previous)
          ? previous?.preserveModelGroupBinding === true
          : keepModelGroupBinding);
        if (revisesSshSelection) {
          const staged = agentSwitchPending.get(id);
          const retainedThinking = staged?.model === profile.model && (staged.providerId ?? null) === profile.providerId
            ? staged.thinking : undefined;
          const response = await applySessionRuntimeSelection(
            id,
            profile.model,
            profile.providerId,
            {
              effort: profile.effort, fastMode: profile.fastMode,
              ...(retainedThinking !== undefined ? { thinking: retainedThinking } : {}),
            },
            {
              source: 'user',
              ...(source === 'user' ? {} : { runtimeSource: 'agent' as const }),
              useStoredRoute: true,
              sessionLockHeld: true,
              deferWhileRunning: true,
              beforeMutation,
              assertSelectionCurrent,
              effortExplicit: normalizedPatch.effort !== undefined,
              fastExplicit: normalizedPatch.fastMode !== undefined,
              ...(preserveBinding ? { preserveModelGroupBinding: true } : {}),
              ...(pickedKey ? { modelGroupPickedKey: pickedKey } : {}),
              routeChangeAttribution: { by: source === 'user' ? 'user' : 'agent', reason: 'explicit' },
            },
          );
          if (response.superseded) return { sameEngineSuperseded: true };
          if (runtimeSelectionRequiresModelWindowConfirmation(response)) {
            throwIpcError('PRECONDITION_FAILED', 'model-window confirmation is required; runtime selection was not changed');
          }
          if (response.deferred) {
            return { deferred: true, pendingMutation: response.pendingUntilSend ? null : getSessionRuntimeControlSnapshot(id).pending };
          }
          const effectiveProfile = (await readSessionRuntimeProfiles(id))?.effective;
          return effectiveProfile ? { applied: true, effectiveProfile } : { sameEngineSuperseded: true };
        }
        const switchResult = await performSessionAgentSwitch(agentSwitchDeps, {
          sessionId: id, targetAgentKind: profile.agentKind, model: profile.model,
          providerId: profile.providerId, effort: profile.effort, fastMode: profile.fastMode,
          ...(profile.agentDeviceId !== undefined ? { agentDeviceId: profile.agentDeviceId } : {}),
          ...(preserveBinding ? { preserveModelGroupBinding: true } : {}),
          ...(pickedKey ? { modelGroupPickedKey: pickedKey } : {}),
          runtimeSource: source === 'user' ? undefined : 'agent',
          routeChangeAttribution: { by: source === 'user' ? 'user' : 'agent', reason: 'explicit' },
          assertSelectionCurrent, beforeMutation,
        });
        if (!switchResult.deferred && !switchResult.sameEngineSuperseded && profile.agentKind === 'acp') {
          const applyResult = await applySessionRuntimeSelection(
            id,
            profile.model,
            profile.providerId,
            { effort: profile.effort, fastMode: profile.fastMode },
            {
              source: 'agent',
              sessionLockHeld: true,
              deferWhileRunning: true,
              beforeMutation,
              routeExplicit: true,
              ...(preserveBinding ? { preserveModelGroupBinding: true } : {}),
              routeChangeAttribution: { by: source === 'user' ? 'user' : 'agent', reason: 'explicit' },
            },
          );
          if (applyResult.superseded) return { sameEngineSuperseded: true };
          if (applyResult.deferred) {
            const control = getSessionRuntimeControlSnapshot(id);
            if (control.pending) settlePendingRuntimeControlIfIdle?.(id);
            return { deferred: true, pendingMutation: control.pending };
          }
          return {
            applied: true,
            effectiveProfile: {
              ...profile,
              model: applyResult.effectiveModelId ?? profile.model,
            },
          };
        }
        return switchResult;
      },
    }, { targetSessionId, expectedGeneration, beforeMutation, patch: switchPatch }));
    const revisesStagedSelection = normalizedPatch.harness === undefined && normalizedPatch.agentDeviceId === undefined &&
      stagedSelectionProfile(agentSwitchPending.get(targetSessionId)) !== null;
    if (normalizedPatch.harness !== undefined || normalizedPatch.agentDeviceId !== undefined || revisesStagedSelection) {
      return runHarnessSwitch(normalizedPatch, revisesStagedSelection &&
        Boolean((await agentSwitchDeps.getSessionRow(targetSessionId))?.remoteHostId));
    }
    const profiles = await readSessionRuntimeProfiles(targetSessionId);
    if (beforeMutation) await beforeMutation();
    if (!profiles) {
      const acpProfiles = builtinSourceOnly ? null : await readAcpSessionRuntimeProfiles?.(targetSessionId);
      if (beforeMutation) await beforeMutation();
      if (!acpProfiles) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          message: `session ${targetSessionId} not found`,
        };
      }
      if (normalizedPatch.providerId !== undefined && normalizedPatch.providerId !== acpProfiles.effective.providerId) {
        if (!normalizedPatch.providerId || !acpHarnessKeyFromProviderId(normalizedPatch.providerId)) {
          return {
            ok: false,
            errorCode: 'INVALID_ARGS',
            message: 'Plugin engine tasks require a valid acp-plugin provider_id, or specify harness to switch engines.',
          };
        }
        return runHarnessSwitch({ ...normalizedPatch, harness: 'acp' });
      }
      const routeExplicit = normalizedPatch.model !== undefined || normalizedPatch.providerId !== undefined;
      const controlBefore = getSessionRuntimeControlSnapshot(targetSessionId);
      const mergeBase = controlBefore.pending?.profile.agentKind === 'acp'
        ? controlBefore.pending.profile
        : acpProfiles.effective;
      const nextModel = normalizedPatch.model?.trim() || mergeBase.model;
      const nextEffort = normalizedPatch.effort !== undefined ? normalizedPatch.effort : mergeBase.effort;
      const nextFastMode = normalizedPatch.fastMode ?? mergeBase.fastMode;
      let response: Awaited<ReturnType<typeof applySessionRuntimeSelection>>;
      try {
        response = await applySessionRuntimeSelection(
          targetSessionId,
          nextModel,
          acpProfiles.effective.providerId,
          { effort: nextEffort, fastMode: nextFastMode },
          {
            source: 'agent',
            beforeMutation,
            expectedGeneration,
            deferWhileRunning: true,
            effortExplicit: normalizedPatch.effort !== undefined,
            fastExplicit: normalizedPatch.fastMode !== undefined,
            routeExplicit,
            ...(preserveModelGroupBinding ? { persistRoute: true } : {}),
            ...(keepModelGroupBinding ? { preserveModelGroupBinding: true } : {}),
            ...(modelGroupPickedKey ? { modelGroupPickedKey } : {}),
            routeChangeAttribution: { by: 'agent', reason: 'explicit' },
          },
        );
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (
          code === 'INVALID_PARAMS' ||
          code === 'PRECONDITION_FAILED' ||
          code === 'UNSUPPORTED_CAPABILITY' ||
          code === 'MODEL_SELECTION_UNAVAILABLE' ||
          code === 'PROVIDER_ROUTE_UNAVAILABLE' ||
          code === 'REMOTE_AGENT_DEVICE_UNREACHABLE' ||
          code === 'REMOTE_AGENT_MODEL_UNAVAILABLE'
        ) {
          return {
            ok: false,
            errorCode: 'ROUTE_UNAVAILABLE',
            message: error instanceof Error ? error.message : String(error),
          };
        }
        throw error;
      }
      if (response.superseded) {
        const generationChanged = expectedGeneration !== undefined &&
          getSessionRuntimeControlSnapshot(targetSessionId).generation !== expectedGeneration;
        return {
          ok: false,
          errorCode: 'CONFLICT',
          message: generationChanged
            ? 'session runtime generation changed; read it again before retrying'
            : 'the task did not take this change: it is deleted, or another runtime selection is already waiting for its next message; read it again before retrying',
        };
      }
      await keepAsTaskChoice({ ok: true });
      const acpControl = getSessionRuntimeControlSnapshot(targetSessionId);
      if (response.deferred && acpControl.pending) settlePendingRuntimeControlIfIdle?.(targetSessionId);
      const effectiveProfile = response.deferred
        ? acpProfiles.effective
        : ((await readAcpSessionRuntimeProfiles?.(targetSessionId))?.effective ?? {
            ...acpProfiles.effective,
            model: response.effectiveModelId ?? nextModel,
            effort: nextEffort,
            fastMode: nextFastMode,
          });
      return {
        ok: true,
        status: response.deferred ? 'deferred' : 'applied',
        ...(response.deferred && response.pendingUntilSend ? { effectiveBoundary: 'next_send' as const } : {}),
        generation: response.generation ?? acpControl.generation,
        effectiveProfile,
        pendingMutation: acpControl.pending as SessionRuntimePendingProjection<AgentKind | Kind> | null,
      };
    }
    const routeExplicit = patch.model !== undefined || patch.providerId !== undefined;
    const mergeBase = routeExplicit
      ? (profiles.control.pending?.profile ?? profiles.effective)
      : profiles.effective;
    const next = mergeSessionRuntimeProfilePatch(mergeBase, patch);
    let response: Awaited<ReturnType<typeof applySessionRuntimeSelection>>;
    try {
      response = await applySessionRuntimeSelection(
        targetSessionId,
        next.model,
        next.providerId,
        { effort: next.effort, fastMode: next.fastMode },
        {
          source: 'agent',
          beforeMutation,
          expectedGeneration,
          deferWhileRunning: true,
          effectiveProfile: profiles.effective,
          effortExplicit: patch.effort !== undefined,
          fastExplicit: patch.fastMode !== undefined,
          routeExplicit,
          ...(preserveModelGroupBinding ? { persistRoute: true } : {}),
          ...(keepModelGroupBinding ? { preserveModelGroupBinding: true } : {}),
          ...(modelGroupPickedKey ? { modelGroupPickedKey } : {}),
          routeChangeAttribution: { by: 'agent', reason: 'explicit' },
        },
      );
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (
        code === 'INVALID_PARAMS' ||
        code === 'PRECONDITION_FAILED' ||
        code === 'MODEL_SELECTION_UNAVAILABLE' ||
        code === 'CREDENTIAL_SWITCH_BUSY' ||
        code === 'REMOTE_MODEL_SWITCH_ROUTE_CHANGE' ||
        code === 'REMOTE_PROVIDER_UPDATING' ||
        code === 'REMOTE_PROVIDER_UNSUPPORTED' ||
        code === 'REMOTE_NATIVE_OAUTH_UNAVAILABLE' ||
        code === 'PROVIDER_ROUTE_UNAVAILABLE' ||
        code === 'PROVIDER_GROUP_UNAVAILABLE' ||
        code === 'REMOTE_AGENT_DEVICE_UNREACHABLE' ||
        code === 'REMOTE_AGENT_MODEL_UNAVAILABLE' ||
        code === 'REMOTE_AGENT_SHARE_PAUSED' ||
        code === 'REMOTE_AGENT_SHARE_REMOVED' ||
        code === 'REMOTE_AGENT_SHARE_UNAVAILABLE' ||
        code === 'REMOTE_AGENT_SHARE_LEGACY_DISABLED' ||
        code === 'HARNESS_SWITCH_NOT_READY'
      ) {
        return {
          ok: false,
          errorCode: code === 'HARNESS_SWITCH_NOT_READY' ? 'CONFLICT' : 'ROUTE_UNAVAILABLE',
          message: error instanceof Error ? error.message : String(error),
        };
      }
      throw error;
    }
    if (response.superseded) {
      const generationChanged = expectedGeneration !== undefined &&
        getSessionRuntimeControlSnapshot(targetSessionId).generation !== expectedGeneration;
      return {
        ok: false,
        errorCode: 'CONFLICT',
        message: generationChanged
          ? `session runtime generation changed; read it again before retrying`
          : `the task did not take this change: it is deleted, or another runtime selection is already waiting for its next message; read it again before retrying`,
      };
    }
    if (runtimeSelectionRequiresModelWindowConfirmation(response)) {
      return {
        ok: false,
        errorCode: 'ROUTE_UNAVAILABLE',
        message: 'model-window confirmation is required; runtime selection was not changed',
      };
    }
    await keepAsTaskChoice({ ok: true });
    const control = getSessionRuntimeControlSnapshot(targetSessionId);
    if (response.deferred && control.pending) settlePendingRuntimeControlIfIdle?.(targetSessionId);
    return {
      ok: true,
      status: response.deferred ? 'deferred' : 'applied',
      ...(response.deferred && response.pendingUntilSend ? { effectiveBoundary: 'next_send' as const } : {}),
      generation: response.generation ?? control.generation,
      effectiveProfile: control.effectiveOverride ?? profiles.effective,
      pendingMutation: (control.pending ?? (response.pendingUntilSend
        ? pendingHarnessRuntimeMutation(
            agentSwitchPending.get(targetSessionId), control.generation, profiles.effective.agentDeviceId,
          )
        : null)) as SessionRuntimePendingProjection<AgentKind | Kind> | null,
    };
  };
  return async (input) => {
    const requestedModelGroup = input.patch.modelGroup?.trim() || undefined;
    if (requestedModelGroup) {
      if (
        input.patch.harness !== undefined
        || input.patch.agentDeviceId !== undefined
        || input.patch.model !== undefined
        || input.patch.providerId !== undefined
      ) {
        return {
          ok: false,
          errorCode: 'INVALID_ARGS',
          message: 'model_group 不能与 harness / model / provider_id / provider_device_id 同时提供。',
        };
      }
      if (!applyModelGroup) {
        return {
          ok: false,
          errorCode: 'UNSUPPORTED_CAPABILITY',
          message: 'Model groups are unavailable on this Host.',
        };
      }
      return applyModelGroup({
        targetSessionId: input.targetSessionId,
        modelGroup: requestedModelGroup,
        expectedGeneration: input.expectedGeneration,
        beforeMutation: input.beforeMutation,
        ...(input.builtinSourceOnly ? { builtinSourceOnly: input.builtinSourceOnly } : {}),
        ...(input.patch.effort !== undefined ? { effort: input.patch.effort } : {}),
        ...(input.patch.fastMode !== undefined ? { fastMode: input.patch.fastMode } : {}),
        writeConcrete: (choice) => writeConcrete({ ...choice, builtinSourceOnly: input.builtinSourceOnly }),
      });
    }
    return writeConcrete(input);
  };
}
