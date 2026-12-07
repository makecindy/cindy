import type { AgentKind, Effort, EngineKind } from '@cindy/maker-core';
import type { SessionRuntimeProfile as ToolRuntimeProfile } from '@cindy/mcps';
import { effectiveSourceIdForModel, findCatalogModel, type ProviderView } from '@cindy/model-providers';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { markModelGroupSessionTaskEffort, unbindModelGroupSession } from '../model-groups/sessionBindings.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { withSendToSessionLock } from './sendToSessionLock.js';
import { performSessionAgentSwitch } from './sessionAgentSwitchHandler.js';
import type { SessionControlServiceDeps, SessionRuntimeSetResult } from './sessionControlService.js';
import { captureSessionRuntimeControlOwnerEpoch, getSessionRuntimeControlSnapshot,
  mergeSessionRuntimeProfilePatch, resolveSessionRuntimeAxes, type SessionRuntimeProfile } from './sessionRuntimeControl.js';
import type { ReadUsableAgentDeviceProviders } from './sessionRuntimeAxisSettings.js';
import { setSessionRuntimeHarness, stagedSelectionProfile } from './sessionRuntimeHarnessSelection.js';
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

/** Once a task accepts a choice, retire automation settings that could restore its earlier route. */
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
  /** Optional fallback profile reader for plugin-engine (acp) tasks switching off onto a built-in harness. */
  readAcpSessionRuntimeProfiles?: (sessionId: string) => Promise<{ effective: ToolRuntimeProfile<Kind> } | null>;
  readUsableAgentDeviceProviders: ReadUsableAgentDeviceProviders;
  shouldApplyExclusiveProviderRerouteLive: typeof import('../maker-host/model-route-guard-live.js').shouldApplyExclusiveProviderRerouteLive;
  applySessionRuntimeSelection: ApplySessionRuntimeSelection;
  runtimeSelectionRequiresModelWindowConfirmation: (result: Awaited<ReturnType<ApplySessionRuntimeSelection>>) => boolean;
  /** True when an explicit provider device ID points to this task's own computer; normalized to null. */
  isSelfDeviceId?: (deviceId: string) => boolean;
  /**
   * Applies what is waiting for the turn boundary when the task is already idle. A change accepted
   * as "after this turn" while its turn was ending arrives after the turn-end settlement has run.
   * Called outside the task lock, so the settlement queues behind other work on the task.
   */
  settlePendingRuntimeControlIfIdle?: (sessionId: string) => void;
  /** Optional model-group resolver & binder for `set_session_runtime({ model_group })`. */
  applyModelGroup?: (params: {
    targetSessionId: string;
    modelGroup: string;
    expectedGeneration?: number;
    beforeMutation?: () => Promise<void>;
    effort?: Effort | null;
    fastMode?: boolean | 'ultrafast';
    writeConcrete: (input: {
      targetSessionId: string;
      expectedGeneration?: number;
      beforeMutation?: () => Promise<void>;
      preserveModelGroupBinding?: boolean;
      patch: {
        harness?: AgentKind;
        agentDeviceId?: string | null;
        model?: string;
        providerId?: string | null;
        effort?: Effort | null;
        fastMode?: boolean | 'ultrafast';
      };
    }) => Promise<SessionRuntimeSetResult<AgentKind | Kind>>;
  }) => Promise<SessionRuntimeSetResult<AgentKind | Kind>>;
};

/** The runtime writer of the session control service. The selection function is bound lazily
 * because register.ts replaces its startup implementation after assembling this service. */
export function createSessionControlRuntimeWriter<Kind extends EngineKind = AgentKind>(ports: RuntimeRoutePorts<Kind>): RuntimeWriter<Kind> {
  const { agentSwitchPending, agentSwitchDeps, assertModelRouteUsable, getDesktopProviderService,
    keepSessionTaskChoice, readSessionRuntimeProfiles, readAcpSessionRuntimeProfiles, readUsableAgentDeviceProviders,
    shouldApplyExclusiveProviderRerouteLive, applySessionRuntimeSelection, runtimeSelectionRequiresModelWindowConfirmation,
    isSelfDeviceId, settlePendingRuntimeControlIfIdle, applyModelGroup } = ports;
  const writeConcrete: RuntimeWriter<Kind> = async ({
    targetSessionId, expectedGeneration, patch, beforeMutation, preserveModelGroupBinding, builtinSourceOnly,
  }) => {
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
    // 只调 effort / fast(不改路线)或由模型组选路发起时，保留模型组托管绑定，防止误脱管。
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
    // A selection staged for the next send (by the user's picker or a complete agent selection)
    // owns the next route boundary; the turn-end override path would only be superseded by it.
    // Revise that selection instead, as choosing again in the picker does.
    const revisesStagedSelection = normalizedPatch.harness === undefined && normalizedPatch.agentDeviceId === undefined &&
      stagedSelectionProfile(agentSwitchPending.get(targetSessionId)) !== null;
    if (normalizedPatch.harness !== undefined || normalizedPatch.agentDeviceId !== undefined || revisesStagedSelection) {
      return keepAsTaskChoice(await setSessionRuntimeHarness<AgentKind | Kind>({
        withSessionLock: withSendToSessionLock,
        ownerEpoch: captureSessionRuntimeControlOwnerEpoch,
        generation: (id) => getSessionRuntimeControlSnapshot(id).generation,
        pendingRevision: (id) => agentSwitchPending.revision!(id),
        pending: (id) => agentSwitchPending.get(id),
        read: async (id) => (await readSessionRuntimeProfiles(id))?.effective
          ?? (builtinSourceOnly ? null : (await readAcpSessionRuntimeProfiles?.(id))?.effective)
          ?? null,
        resolve: async (profile, explicit) => {
          const reroute = profile.agentDeviceId ? undefined
            : await assertModelRouteUsable(profile.agentKind, profile.model, profile.providerId);
          const providers = profile.agentDeviceId
            ? await readUsableAgentDeviceProviders(profile.agentDeviceId, profile.agentKind, profile.model, profile.providerId)
            : await getDesktopProviderService().listProviders({ allowSideEffects: false, catalog: getActiveCatalog() });
          const providerId = reroute && shouldApplyExclusiveProviderRerouteLive(profile.providerId)
            ? reroute
            : profile.providerId ?? effectiveSourceIdForModel(providers, null, profile.model, profile.agentKind);
          const provider = providers.find((candidate) => candidate.id === providerId);
          const axes = resolveCatalogRuntimeAxes(provider, profile, explicit);
          if (!axes.ok) throwIpcError('INVALID_PARAMS', axes.message);
          return { ...profile, providerId: providerId ?? null, effort: axes.effort, fastMode: axes.fastMode };
        },
        stage: async (id, profile, assertSelectionCurrent, beforeMutation, source) => {
          // An axes-only revision of a picker choice keeps its original binding decision.
          const previous = !changesRoute ? agentSwitchPending.get(id) : undefined;
          const pickedKey = previous?.modelGroupPickedKey;
          const preserveBinding = Boolean(pickedKey) || (!changesRoute && source === 'user'
            ? previous?.preserveModelGroupBinding === true
            : keepModelGroupBinding);
          return performSessionAgentSwitch(agentSwitchDeps, {
            sessionId: id, targetAgentKind: profile.agentKind, model: profile.model,
            providerId: profile.providerId, effort: profile.effort, fastMode: profile.fastMode,
            ...(profile.agentDeviceId !== undefined ? { agentDeviceId: profile.agentDeviceId } : {}),
            ...(preserveBinding ? { preserveModelGroupBinding: true } : {}),
            ...(pickedKey ? { modelGroupPickedKey: pickedKey } : {}),
            runtimeSource: source === 'user' ? undefined : 'agent',
            routeChangeAttribution: { by: source === 'user' ? 'user' : 'agent', reason: 'explicit' },
            assertSelectionCurrent, beforeMutation,
          });
        },
      }, { targetSessionId, expectedGeneration, beforeMutation, patch: normalizedPatch }));
    }
    const profiles = await readSessionRuntimeProfiles(targetSessionId);
    if (beforeMutation) await beforeMutation();
    if (!profiles) {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        message: `session ${targetSessionId} not found`,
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
        code === 'REMOTE_AGENT_SHARE_LEGACY_DISABLED'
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
      // Say which it was: a caller told "generation changed" re-reads, sees the same number and
      // has nothing to act on.
      const generationChanged = expectedGeneration !== undefined &&
        getSessionRuntimeControlSnapshot(targetSessionId).generation !== expectedGeneration;
      return {
        ok: false,
        errorCode: 'CONFLICT',
        message: generationChanged
          ? `session runtime generation changed; read it again before retrying`
          : `the task did not take this change: it is archived or deleted, or another runtime selection is already waiting for its next message; read it again before retrying`,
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
      generation: response.generation ?? control.generation,
      effectiveProfile: control.effectiveOverride ?? profiles.effective,
      pendingMutation: control.pending,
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
        ...(input.patch.effort !== undefined ? { effort: input.patch.effort } : {}),
        ...(input.patch.fastMode !== undefined ? { fastMode: input.patch.fastMode } : {}),
        writeConcrete: (choice) => writeConcrete({ ...choice, builtinSourceOnly: input.builtinSourceOnly }),
      });
    }
    return writeConcrete(input);
  };
}
