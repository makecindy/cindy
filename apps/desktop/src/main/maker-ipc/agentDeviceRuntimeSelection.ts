import type { AgentKind, ModelCompactionPolicy } from '@cindy/maker-core';
import { effectiveSourceIdForModel, findCatalogModel, type ProviderView } from '@cindy/model-providers';
import { dbToMakerAgentKind } from '../../shared/agentKindConversion.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import { isDeviceLinkInvoke, readDeviceLinkModelSelectionOrigin } from '../device-link/invoke-context.js';
import { readModelCompactionPct } from '../maker-host/model-context-limit-store.js';
import type { resolveDesktopHandoffWindow } from '../maker-host/model-context-settings.js';
import { withRehydrateCloseSuppressed } from '../maker-host/rehydrateCloseSuppression.js';
import { readSessionContextWindowBudget } from '../maker-host/session-context-budget-store.js';
import { resolveProviderShareClientBudget } from '../maker-host/sessionContextBudgetCore.js';
import { getSessionEffort, setSessionEffort, setSessionFastMode } from '../maker-host/session-effort-store.js';
import { getSessionProvider, hasSessionProvider, normalizeSessionProviderId, setSessionProvider } from '../maker-host/session-provider-store.js';
import { unbindModelGroupSession } from '../model-groups/sessionBindings.js';
import { resolveDeviceHandoffWindow, resolveRemoteProviderRoute, type DeviceProviderCatalogRead } from '../remote-agent/controller/deviceCatalog.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { resolveFinalPiSwitchWindow } from './modelSwitchGateInput.js';
import { remoteWindowFailureMessage } from './modelSelectionDiagnosticsCore.js';
import { projectPendingAgentSwitchIntent, rememberExplicitAgentSelection, type PendingAgentSwitchIntent } from './sessionAgentSwitchHandler.js';
import {
  acceptSessionRuntimeMutation, deferSessionRuntimeAxisMutation, getPendingSessionRuntimeMutation,
  getSessionRuntimeControlSnapshot, recordSessionRuntimeRouteChange, recordUserSessionRuntimeMutation,
  resolveSessionRuntimeAxes, settlePendingSessionRuntimeMutation,
  type SessionRuntimeProfile, type SessionRuntimeRouteChangeActor,
} from './sessionRuntimeControl.js';
import type { SessionRuntimeSelectionPorts } from './sessionRuntimeSelectionApply.js';

type ReadAgentDeviceCatalog = (
  deviceId: string, agent: AgentKind, model: string, providerId: string | null,
) => Promise<DeviceProviderCatalogRead>;

type AgentDeviceRuntimeSelectionPorts = Pick<SessionRuntimeSelectionPorts,
  'maker' | 'agentSwitchPending' | 'agentSwitchDeps' | 'wakeSessionInputAfterCredentialSwitch'
  | 'markRemoteSettingPersistedInsideHandler' | 'isSessionInTurn' | 'contextOverflowRolloverHolder'
  | 'persistSessionFields' | 'updateScheduledPreference' | 'reconcileBotModelRoute'
  | 'broadcastSessionPatched' | 'broadcastSessionRuntimeProjection' | 'log'> & {
  assertAgentDeviceRouteUsable: (...args: Parameters<ReadAgentDeviceCatalog>) => Promise<number | null>;
  readUsableAgentDeviceCatalog: ReadAgentDeviceCatalog;
  resolveHandoffWindow: typeof resolveDesktopHandoffWindow;
  verifyExecutionRouteOnApply?: boolean;
  startSelectedDeviceRuntime?: (sessionId: string, profile: SessionRuntimeProfile, assertCurrent: () => void, wireModelId?: string) => Promise<void>;
};

export function createAgentDeviceRuntimeSelection(bind: () => AgentDeviceRuntimeSelectionPorts):
  SessionRuntimeSelectionPorts['applyAgentDeviceRuntimeSelection'] {
  return async (input) => {
    const {
      maker, agentSwitchPending, assertAgentDeviceRouteUsable, readUsableAgentDeviceCatalog,
      agentSwitchDeps, wakeSessionInputAfterCredentialSwitch, markRemoteSettingPersistedInsideHandler,
      isSessionInTurn, contextOverflowRolloverHolder, resolveHandoffWindow,
      persistSessionFields, updateScheduledPreference, reconcileBotModelRoute,
      broadcastSessionPatched, broadcastSessionRuntimeProjection, log, verifyExecutionRouteOnApply,
      startSelectedDeviceRuntime,
    } = bind();
    const {
      sessionId, model, providerId, atomicSelection, internalOptions, runtimeStatus,
      assertRuntimeOwnerCurrent, assertSharedTaskCurrent, supersededByOwnerBoundary,
    } = input;
    let targetContextWindow = typeof input.confirmedContextWindow === 'number' && input.confirmedContextWindow > 0
      ? input.confirmedContextWindow
      : undefined;
    const currentProviderId = hasSessionProvider(sessionId)
      ? getSessionProvider(sessionId)
      : runtimeStatus.providerId?.trim() || null;
    await agentSwitchPending.restore?.(sessionId);
    assertRuntimeOwnerCurrent();
    const pendingSelection = agentSwitchPending.get(sessionId);
    let targetProviderId =
      typeof providerId === 'string' || providerId === null
        ? (normalizeSessionProviderId(providerId) ?? null)
        : internalOptions.source === 'user' && pendingSelection?.sameAgentSelection
          ? (pendingSelection.providerId ?? null)
          : currentProviderId;
    let targetEffort = atomicSelection
      ? atomicSelection.effort
      : ((runtimeStatus.effort ?? null) as SessionRuntimeProfile['effort']);
    let targetFastMode = atomicSelection?.fastMode ?? runtimeStatus.fastMode;
    const agentKind = dbToMakerAgentKind(runtimeStatus.agentKind as 'cc' | 'codex' | 'pi');
    if (internalOptions.source === 'user' && !internalOptions.applyingUserSelectionOnSend) {
      assertRuntimeOwnerCurrent();
      assertSharedTaskCurrent.admit();
      if (runtimeStatus.agentDeviceId) {
        await assertAgentDeviceRouteUsable(runtimeStatus.agentDeviceId, agentKind, model, targetProviderId);
        if (supersededByOwnerBoundary()) return { deferred: false, superseded: true };
        assertRuntimeOwnerCurrent();
        assertSharedTaskCurrent.admit();
      }
      const previousIntent = agentSwitchPending.get(sessionId);
      const acknowledgedWindow = targetContextWindow ?? (
        previousIntent?.sameAgentSelection && previousIntent.model === model &&
        previousIntent.targetAgentKind === agentKind && previousIntent.providerId === targetProviderId &&
        (previousIntent.targetAgentDeviceId === undefined || previousIntent.targetAgentDeviceId === runtimeStatus.agentDeviceId)
          ? previousIntent.confirmedContextWindow : undefined);
      const deviceLinkModelSelectionOrigin = readDeviceLinkModelSelectionOrigin();
      const scheduledBaseline = parseScheduledModelBaseline(runtimeStatus.scheduledModelBaseline);
      const currentAgentDeviceId = runtimeStatus.agentDeviceId ?? null;
      const projectedAgentDeviceId =
        scheduledBaseline?.agentDeviceId !== undefined
          ? scheduledBaseline.agentDeviceId
          : currentAgentDeviceId;
      const intent = {
        ...(deviceLinkModelSelectionOrigin ? { deviceLinkModelSelectionOrigin } : {}),
        ...(internalOptions.runtimeSource ? { runtimeSource: internalOptions.runtimeSource } : {}),
        ...(internalOptions.configStaged === true ? { configStaged: true } : {}),
        ...(internalOptions.preserveModelGroupBinding ? { preserveModelGroupBinding: true } : {}),
        ...(internalOptions.modelGroupPickedKey ? { modelGroupPickedKey: internalOptions.modelGroupPickedKey } : {}),
        ...(internalOptions.routeChangeAttribution ? { routeChangeAttribution: internalOptions.routeChangeAttribution } : {}),
        sameAgentSelection: true,
        targetAgentKind: agentKind,
        model,
        providerId: targetProviderId,
        effort: targetEffort ?? undefined,
        fastMode: targetFastMode,
        ...(currentAgentDeviceId !== projectedAgentDeviceId ? { targetAgentDeviceId: currentAgentDeviceId } : {}),
        ...(acknowledgedWindow !== undefined ? { confirmedContextWindow: acknowledgedWindow } : {}),
      };
      const remoteChoice: PendingAgentSwitchIntent = {
        ...intent,
        ...(runtimeStatus.agentDeviceId && (!isDeviceLinkInvoke() || deviceLinkModelSelectionOrigin === 'owner') &&
          !internalOptions.configStaged && !internalOptions.runtimeSource
          ? { targetAgentDeviceId: runtimeStatus.agentDeviceId, rememberRemoteSelection: true as const }
          : {}),
      };
      rememberExplicitAgentSelection(agentSwitchPending, remoteChoice, currentAgentDeviceId);
      await agentSwitchPending.set(sessionId, remoteChoice, {
        beforeMutation: internalOptions.beforeMutation, assertSelectionCurrent: assertRuntimeOwnerCurrent,
      });
      agentSwitchDeps.onPendingSwitchChanged?.(sessionId, projectPendingAgentSwitchIntent(remoteChoice));
      wakeSessionInputAfterCredentialSwitch(sessionId);
      const response = { deferred: true, superseded: false, pendingUntilSend: true };
      if (isDeviceLinkInvoke()) markRemoteSettingPersistedInsideHandler(response);
      return response;
    }
    if (supersededByOwnerBoundary()) return { deferred: false, superseded: true };
    if (internalOptions.source !== 'user' && internalOptions.deferWhileRunning &&
        internalOptions.applyingPendingGeneration === undefined &&
        (isSessionInTurn(sessionId) ||
          (internalOptions.routeExplicit === false && getPendingSessionRuntimeMutation(sessionId) !== null))) {
      const axisOnly = internalOptions.routeExplicit === false;
      const waiting = axisOnly ? getPendingSessionRuntimeMutation(sessionId) : null;
      const routeModel = waiting?.profile.model ?? model;
      const routeProviderId = waiting ? waiting.profile.providerId : targetProviderId;
      const catalogViews = await readUsableAgentDeviceCatalog(runtimeStatus.agentDeviceId!, agentKind, routeModel, routeProviderId)
        .then((catalog) => catalog.views, (error: unknown) => {
          if (!axisOnly) throw error;
          log.debug('agent-device catalog unavailable for a deferred axis change', {
            sessionId, error: error instanceof Error ? error.message : String(error),
          });
          return [] as ProviderView[];
        });
      if (supersededByOwnerBoundary()) return { deferred: false, superseded: true };
      const catalogModel = findCatalogModel(
        catalogViews.find((view) => view.id === (routeProviderId ?? effectiveSourceIdForModel(catalogViews, null, routeModel, agentKind))),
        routeModel, agentKind, { exact: true });
      const axes = catalogModel && atomicSelection ? resolveSessionRuntimeAxes({
        model: catalogModel, effort: targetEffort, fastMode: targetFastMode,
        effortExplicit: internalOptions.effortExplicit === true, fastExplicit: internalOptions.fastExplicit === true,
      }) : undefined;
      if (axes && !axes.ok) {
        throwIpcError('INVALID_PARAMS', axes.reason === 'effort-unavailable'
          ? `effort "${targetEffort}" is unavailable for model "${routeModel}"`
          : `Fast is unavailable for model "${routeModel}"`);
      }
      const deferredEffort = axes?.ok ? axes.effort : targetEffort;
      const deferredFastMode = axes?.ok ? axes.fastMode : targetFastMode;
      if (internalOptions.beforeMutation) await internalOptions.beforeMutation();
      if (supersededByOwnerBoundary()) return { deferred: false, superseded: true };
      assertRuntimeOwnerCurrent();
      const stillWaiting = axisOnly ? getPendingSessionRuntimeMutation(sessionId) : null;
      if (waiting !== stillWaiting) return { deferred: false, superseded: true };
      if (isSessionInTurn(sessionId) || stillWaiting) {
        assertSharedTaskCurrent.admit();
        const generation = axisOnly
          ? deferSessionRuntimeAxisMutation({
              sessionId,
              source: internalOptions.source,
              effectiveProfile: {
                ...(internalOptions.effectiveProfile ?? {
                  agentKind, model: runtimeStatus.model ?? model, providerId: currentProviderId,
                  effort: (runtimeStatus.effort ?? null) as SessionRuntimeProfile['effort'], fastMode: runtimeStatus.fastMode,
                }),
                agentDeviceId: runtimeStatus.agentDeviceId,
              },
              pendingPatch: {
                ...(internalOptions.effortExplicit === true && atomicSelection ? { effort: deferredEffort } : {}),
                ...(internalOptions.fastExplicit === true && atomicSelection ? { fastMode: deferredFastMode } : {}),
              },
            })
          : acceptSessionRuntimeMutation({
              sessionId,
              source: internalOptions.source,
              previousProfile: internalOptions.previousProfile,
              deferred: true,
              profile: {
                agentKind, agentDeviceId: runtimeStatus.agentDeviceId, model, providerId: targetProviderId,
                effort: deferredEffort, fastMode: deferredFastMode,
              },
            });
        await broadcastSessionRuntimeProjection(sessionId).catch((error) => {
          log.debug('deferred agent-device runtime projection broadcast failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
        return { deferred: true, superseded: false, generation, effectiveModelId: model, effectiveProviderId: targetProviderId };
      }
    }
    const ownerWindowRebuild = internalOptions.deviceLinkModelSelectionOrigin === 'owner' &&
      !isProviderShareAgentDeviceId(runtimeStatus.agentDeviceId) &&
      (runtimeStatus.model !== model || currentProviderId !== targetProviderId);
    const orcaSelectionOnSend = !!runtimeStatus.orcaRole && internalOptions.source === 'user' &&
      internalOptions.applyingUserSelectionOnSend === true;
    const verifyWindowOnSend = orcaSelectionOnSend || ownerWindowRebuild;
    let wireModelId: string | undefined;
    let verifiedCurrentWindow: number | undefined;
    let remoteCatalogStale: boolean | undefined;
    const remoteTargetScope = isProviderShareAgentDeviceId(runtimeStatus.agentDeviceId)
      ? runtimeStatus.agentDeviceId
      : null;
    const verifyOwnerPiWindow = ownerWindowRebuild && agentKind === 'pi' && !!runtimeStatus.sdkSessionId;
    const sessionContextWindowBudget = remoteTargetScope || verifyOwnerPiWindow ? readSessionContextWindowBudget(sessionId) : null;
    let resolvedShareTargetProviderId = remoteTargetScope ? targetProviderId : null;
    let rawRemoteContextWindowBudget = remoteTargetScope
      ? resolveProviderShareClientBudget({
          agentDeviceId: remoteTargetScope,
          agentKind,
          providerId: resolvedShareTargetProviderId,
          model,
          sessionBudget: sessionContextWindowBudget,
        })
      : null;
    const recheckExecutor = (verifyExecutionRouteOnApply || orcaSelectionOnSend || (ownerWindowRebuild && agentKind !== 'codex')) && runtimeStatus.agentDeviceId;
    if (recheckExecutor) {
      const catalog = await readUsableAgentDeviceCatalog(
        recheckExecutor, agentKind, model, targetProviderId,
      );
      remoteCatalogStale = catalog.stale;
      if (supersededByOwnerBoundary()) return { deferred: false, superseded: true };
      assertRuntimeOwnerCurrent();
      if (startSelectedDeviceRuntime) {
        const route = resolveRemoteProviderRoute({
          agentDeviceId: recheckExecutor, agentKind, model, providerId: targetProviderId,
        }, catalog);
        const axes = resolveSessionRuntimeAxes({
          model: route.model, effort: targetEffort, fastMode: targetFastMode, effortExplicit: true, fastExplicit: true,
        });
        if (!axes.ok) throwIpcError('INVALID_PARAMS', `The execution computer does not support this model's ${axes.reason === 'effort-unavailable' ? 'effort' : 'Fast setting'}`);
        targetProviderId = route.provider.id;
        wireModelId = route.model.selectedInterface?.wireModelId;
        targetEffort = axes.effort;
        targetFastMode = axes.fastMode;
      }
      if (remoteTargetScope) {
        resolvedShareTargetProviderId = targetProviderId ?? effectiveSourceIdForModel(catalog.views, null, model, agentKind);
        rawRemoteContextWindowBudget = resolveProviderShareClientBudget({
          agentDeviceId: remoteTargetScope,
          agentKind,
          providerId: resolvedShareTargetProviderId,
          model,
          sessionBudget: sessionContextWindowBudget,
        });
      }
      targetContextWindow = resolveDeviceHandoffWindow(
        catalog, recheckExecutor, agentKind, model, targetProviderId, rawRemoteContextWindowBudget,
      ) ?? undefined;
      if (verifyOwnerPiWindow && targetContextWindow !== undefined && sessionContextWindowBudget !== null) {
        targetContextWindow = Math.min(targetContextWindow, sessionContextWindowBudget);
      }
      const currentShareProviderId = remoteTargetScope && runtimeStatus.model
        ? (currentProviderId ?? effectiveSourceIdForModel(catalog.views, null, runtimeStatus.model, agentKind))
        : null;
      const rawCurrentWindowBudget = remoteTargetScope && runtimeStatus.model
        ? resolveProviderShareClientBudget({
            agentDeviceId: remoteTargetScope,
            agentKind,
            providerId: currentShareProviderId,
            model: runtimeStatus.model,
            sessionBudget: sessionContextWindowBudget,
          })
        : null;
      verifiedCurrentWindow =
        runtimeStatus.model === model && (currentProviderId === targetProviderId || currentProviderId === null) && targetContextWindow !== undefined
          ? targetContextWindow
          : runtimeStatus.model
            ? (resolveDeviceHandoffWindow(
                catalog, recheckExecutor, agentKind, runtimeStatus.model, currentProviderId, rawCurrentWindowBudget,
              ) ?? undefined)
            : undefined;
    }
    let live = maker.getSession(sessionId);
    if (ownerWindowRebuild && agentKind !== 'codex' && runtimeStatus.sdkSessionId && !targetContextWindow) {
      const requiresReselection = agentKind === 'pi' && remoteCatalogStale === false;
      throwIpcError(
        requiresReselection ? 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' : 'PRECONDITION_FAILED',
        remoteWindowFailureMessage(runtimeStatus.model, model, remoteCatalogStale),
      );
    }
    if (live && isSessionInTurn(sessionId)) {
      if (internalOptions.source !== 'user') return { deferred: false, superseded: true };
      throwIpcError('PRECONDITION_FAILED', 'the agent is still working; change the model after this turn');
    }
    let prefetchedHandoffWindow: number | null | undefined;
    if (!recheckExecutor && remoteTargetScope && (live || verifyWindowOnSend) && contextOverflowRolloverHolder) {
      prefetchedHandoffWindow = await resolveHandoffWindow(sessionId, {
        agentKind, model, providerId: targetProviderId, agentDeviceId: runtimeStatus.agentDeviceId,
      });
      if (prefetchedHandoffWindow !== null) {
        targetContextWindow = prefetchedHandoffWindow;
      } else if (rawRemoteContextWindowBudget !== null && targetContextWindow !== undefined) {
        targetContextWindow = Math.min(targetContextWindow, rawRemoteContextWindowBudget);
      }
    }
    let rebuiltForWindow = false;
    if (verifyWindowOnSend && targetContextWindow && !contextOverflowRolloverHolder) {
      throwIpcError('PRECONDITION_FAILED', 'model window switch protection is unavailable; runtime selection was not changed');
    }
    if ((live || verifyWindowOnSend) && targetContextWindow && contextOverflowRolloverHolder) {
      const prepared = await contextOverflowRolloverHolder.prepareModelWindowSwitch(sessionId, {
        contextWindow: targetContextWindow,
        ...(verifiedCurrentWindow !== undefined ? { verifiedCurrentWindow } : {}),
        verifiedHandoffWindow: recheckExecutor
          ? targetContextWindow
          : prefetchedHandoffWindow !== undefined
            ? prefetchedHandoffWindow
            : await resolveHandoffWindow(sessionId, {
                agentKind, model, providerId: targetProviderId, agentDeviceId: runtimeStatus.agentDeviceId,
              }),
        nextInputChars: internalOptions.nextInputChars,
        recheckTargetPressure: true,
        confirmedTargetPressure: ownerWindowRebuild ||
          (!internalOptions.deviceLinkModelSelectionOrigin && (
            orcaSelectionOnSend ? input.confirmedContextWindow === targetContextWindow
              : internalOptions.applyingUserSelectionOnSend === true
          )),
        assertCanCommit: () => {
          assertRuntimeOwnerCurrent();
          assertSharedTaskCurrent.admit();
        },
      });
      if (prepared === 'busy') {
        throwIpcError('PRECONDITION_FAILED', 'the agent is still working; change the model after this turn');
      }
      if (prepared === 'confirmation-required') {
        return { deferred: false, superseded: false, contextWindowConfirmationRequired: targetContextWindow };
      }
      if (verifyWindowOnSend && prepared !== 'not-needed' && prepared !== 'rebuilt') {
        throwIpcError('PRECONDITION_FAILED', 'model window switch could not be verified; runtime selection was not changed');
      }
      if (verifyWindowOnSend) {
        if (supersededByOwnerBoundary()) return { deferred: false, superseded: true };
        assertRuntimeOwnerCurrent();
      }
      rebuiltForWindow = prepared === 'rebuilt';
      if (verifyWindowOnSend && !rebuiltForWindow) live = maker.getSession(sessionId);
    }
    const previousPiUsage = verifyOwnerPiWindow && !rebuiltForWindow ? live?.getUsageSnapshot() : undefined;
    let switchedPiRuntime: typeof live;
    const checkFire = internalOptions.assertScheduledModelCurrent;
    const scheduledModelGuard = checkFire ? {
      assertScheduledModelCurrent: () => {
        checkFire();
        assertRuntimeOwnerCurrent();
        if (maker.getSession(sessionId) !== live || isSessionInTurn(sessionId)) {
          throw new Error('Scheduled model selection is no longer current');
        }
      },
    } : undefined;
    const remoteClientCompactionPct = remoteTargetScope && resolvedShareTargetProviderId
      ? readModelCompactionPct(resolvedShareTargetProviderId, model, remoteTargetScope)
      : null;
    const remoteCompactionPolicy: ModelCompactionPolicy | undefined = remoteTargetScope && resolvedShareTargetProviderId
      ? (remoteClientCompactionPct !== null ? { mode: 'pct', pct: remoteClientCompactionPct } : { mode: 'native' })
      : undefined;
    const verifiedShareTargetWindow = recheckExecutor
      ? targetContextWindow
      : (prefetchedHandoffWindow ?? undefined);
    const remoteContextWindowBudget: number | null | undefined = remoteTargetScope && resolvedShareTargetProviderId
      ? (rawRemoteContextWindowBudget !== null
          ? (verifiedShareTargetWindow ?? rawRemoteContextWindowBudget)
          : null)
      : undefined;
    const remoteModelSwitchPrefs = {
      ...(remoteCompactionPolicy ? { compactionPolicy: remoteCompactionPolicy } : {}),
      ...(remoteContextWindowBudget !== undefined ? { contextWindowBudget: remoteContextWindowBudget } : {}),
    };
    if (startSelectedDeviceRuntime) {
      const assertCanApply = () => {
        assertRuntimeOwnerCurrent();
        assertSharedTaskCurrent.admit();
      };
      const runtimeAxes = { effort: targetEffort, fastMode: targetFastMode };
      const rebuild = !live || rebuiltForWindow || await live.requiresModelSwitchRebuild(model, {
        providerId: targetProviderId, remoteRuntimeAxes: runtimeAxes, ...remoteModelSwitchPrefs,
      });
      await internalOptions.beforeMutation?.();
      assertCanApply();
      if (rebuild) {
        if (live && !rebuiltForWindow) {
          await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId, 'runtime-refresh'));
        }
        assertCanApply();
        await startSelectedDeviceRuntime(sessionId, {
          agentKind, model, providerId: targetProviderId, agentDeviceId: runtimeStatus.agentDeviceId, ...runtimeAxes,
        }, assertCanApply, wireModelId);
        if (verifyOwnerPiWindow && !rebuiltForWindow) switchedPiRuntime = maker.getSession(sessionId);
      } else if (live) {
        try {
          await live.setModel(model, { ...scheduledModelGuard, providerId: targetProviderId, remoteRuntimeAxes: runtimeAxes, remoteRuntimeWireModelId: wireModelId,
            ...(targetEffort ? { effort: targetEffort } : {}), ...remoteModelSwitchPrefs });
          if (verifyOwnerPiWindow) switchedPiRuntime = live;
        } catch (error) {
          await withRehydrateCloseSuppressed(sessionId, () => maker.closeSessionIfCurrent(live, 'runtime-refresh'));
          throw error;
        }
      }
    } else if (live && !rebuiltForWindow) {
      const axisOnly = internalOptions.routeExplicit === false &&
        runtimeStatus.model === model && currentProviderId === targetProviderId;
      const rebuild = axisOnly ? false
        : await live.requiresModelSwitchRebuild?.(model, { providerId: targetProviderId, ...remoteModelSwitchPrefs }) ?? false;
      if (internalOptions.beforeMutation) await internalOptions.beforeMutation();
      assertRuntimeOwnerCurrent();
      assertSharedTaskCurrent.admit();
      if (rebuild) {
        await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId, 'runtime-refresh'));
      } else {
        if (!axisOnly) await live.setModel?.(model, {
          ...scheduledModelGuard,
          providerId: targetProviderId,
          ...(targetEffort ? { effort: targetEffort } : {}),
          ...(agentKind === 'pi' && atomicSelection?.thinking !== undefined ? { thinkingEnabled: atomicSelection.thinking } : {}),
          ...remoteModelSwitchPrefs,
        });
        if (atomicSelection) {
          if (targetEffort && (axisOnly || agentKind === 'codex')) await live.setEffort?.(targetEffort);
          await live.setFastMode?.(targetFastMode);
        }
        if (verifyOwnerPiWindow) switchedPiRuntime = live;
      }
    }
    if (switchedPiRuntime && targetContextWindow && contextOverflowRolloverHolder) {
      const switched = switchedPiRuntime;
      try {
        assertRuntimeOwnerCurrent();
        const usage = await switched.getContextUsage();
        assertRuntimeOwnerCurrent();
        if (maker.getSession(sessionId) !== switched || isSessionInTurn(sessionId)) {
          throwIpcError('PRECONDITION_FAILED', 'The Pi session changed during window verification');
        }
        const finalWindow = resolveFinalPiSwitchWindow(usage.maxTokens, targetContextWindow, true);
        if (usage.model !== model || finalWindow === undefined) {
          throwIpcError('MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN', 'Pi did not confirm the requested model and context window');
        }
        if (!Number.isFinite(usage.totalTokens) || usage.totalTokens < 0) {
          throwIpcError('MODEL_CONTEXT_USAGE_UNKNOWN', 'Pi did not confirm the current context usage');
        }
        if (finalWindow < targetContextWindow || usage.totalTokens > (previousPiUsage?.contextTokens ?? 0)) {
          const prepared = await contextOverflowRolloverHolder.prepareModelWindowSwitch(sessionId, {
            contextWindow: finalWindow,
            verifiedHandoffWindow: finalWindow,
            minimumContextTokens: Math.max(previousPiUsage?.contextTokens ?? 0, usage.totalTokens),
            nextInputChars: internalOptions.nextInputChars,
            recheckTargetPressure: true,
            confirmedTargetPressure: true,
            assertCanCommit: () => {
              assertRuntimeOwnerCurrent();
              assertSharedTaskCurrent.admit();
            },
          });
          if (prepared !== 'not-needed' && prepared !== 'rebuilt') {
            throwIpcError('PRECONDITION_FAILED', 'Pi final context window could not be verified; runtime selection was not changed');
          }
        }
      } catch (error) {
        await withRehydrateCloseSuppressed(sessionId, () => maker.closeSessionIfCurrent(switched, 'runtime-refresh', { afterCurrentTurn: true }));
        throw error;
      }
    }
    assertRuntimeOwnerCurrent();
    assertSharedTaskCurrent.admit();
    setSessionProvider(sessionId, targetProviderId);
    if (atomicSelection || startSelectedDeviceRuntime) {
      setSessionEffort(sessionId, targetEffort);
      setSessionFastMode(sessionId, targetFastMode);
    }
    const patch: Record<string, unknown> = { model, providerId: targetProviderId };
    if (atomicSelection || startSelectedDeviceRuntime) {
      if (startSelectedDeviceRuntime || targetEffort !== null) patch.effort = targetEffort;
      patch.fastMode = targetFastMode;
    }
    try {
      await input.applyModelChoicePermission?.();
      await persistSessionFields(sessionId, patch, internalOptions.modelChoiceCommit
        ? { modelChoiceCommit: internalOptions.modelChoiceCommit } : undefined);
    } catch (error) {
      const current = internalOptions.modelChoiceCommit && maker.getSession(sessionId);
      if (current) await withRehydrateCloseSuppressed(sessionId, () => maker.closeSessionIfCurrent(current, 'runtime-refresh'));
      throw error;
    }
    if (targetProviderId !== currentProviderId) {
      const keepLocalBinding =
        currentProviderId === null && typeof targetProviderId === 'string'
          ? { agentDeviceId: runtimeStatus.agentDeviceId ?? null, providerId: targetProviderId }
          : undefined;
      try {
        if (keepLocalBinding) await agentSwitchDeps.clearProviderGroupBinding?.(sessionId, { keepLocalBinding });
        else await agentSwitchDeps.clearProviderGroupBinding?.(sessionId);
      } catch (error) {
        log.warn('agent-device-selection: provider group binding clear failed after selection committed', {
          sessionId,
          err: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (internalOptions.source === 'user' && !internalOptions.configStaged) {
      await updateScheduledPreference(sessionId, null);
      await reconcileBotModelRoute.acceptTaskChoice(sessionId).catch(() => {});
      if (!internalOptions.preserveModelGroupBinding) {
        unbindModelGroupSession(sessionId);
        await agentSwitchPending.clearDeferredRoute?.(sessionId);
      }
    }
    if (!internalOptions.applyingUserSelectionOnSend) {
      await agentSwitchPending.clear(sessionId);
      broadcastSessionPatched(sessionId, { agentSwitchIntent: null, agentSwitchIntentCanceled: true });
    }
    const profile: SessionRuntimeProfile = {
      agentKind,
      agentDeviceId: runtimeStatus.agentDeviceId,
      model,
      providerId: targetProviderId,
      effort: targetEffort ?? (getSessionEffort(sessionId) as SessionRuntimeProfile['effort']) ?? null,
      fastMode: targetFastMode,
    };
    let generation: number;
    if (internalOptions.source === 'user') {
      generation = recordUserSessionRuntimeMutation(sessionId);
    } else if (internalOptions.applyingPendingGeneration !== undefined) {
      settlePendingSessionRuntimeMutation(sessionId, internalOptions.applyingPendingGeneration);
      generation = getSessionRuntimeControlSnapshot(sessionId).generation;
    } else {
      generation = acceptSessionRuntimeMutation({
        sessionId,
        source: internalOptions.source,
        previousProfile: internalOptions.previousProfile,
        deferred: false,
        profile,
      });
    }
    const remoteCommitActor: SessionRuntimeRouteChangeActor =
      internalOptions.routeChangeAttribution?.by ??
      (internalOptions.source === 'fallback'
        ? 'fallback'
        : internalOptions.source === 'agent'
          ? 'agent'
          : internalOptions.runtimeSource === 'agent'
            ? 'agent'
            : internalOptions.configStaged
              ? 'config-sync'
              : 'user');
    recordSessionRuntimeRouteChange(sessionId, {
      by: remoteCommitActor,
      reason:
        internalOptions.routeChangeAttribution?.reason ??
        (internalOptions.source === 'fallback'
          ? 'fallback'
          : internalOptions.configStaged
            ? 'config-sync'
            : 'explicit'),
      from: {
        agentKind,
        model: runtimeStatus.model,
        providerId: currentProviderId,
        agentDeviceId: runtimeStatus.agentDeviceId ?? null,
      },
      to: {
        agentKind,
        model,
        providerId: targetProviderId,
        agentDeviceId: runtimeStatus.agentDeviceId ?? null,
      },
    });
    wakeSessionInputAfterCredentialSwitch(sessionId);
    await broadcastSessionRuntimeProjection(sessionId, internalOptions.source === 'user' ? profile : undefined)
      .catch((error) => {
        log.debug('agent-device runtime projection broadcast failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return { deferred: false, superseded: false, generation, persistedRoute: true, effectiveProviderId: targetProviderId };
  };
}
