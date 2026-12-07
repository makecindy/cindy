import type { AgentKind } from '@cindy/maker-core';
import { effectiveSourceIdForModel, findCatalogModel, type ProviderView } from '@cindy/model-providers';
import { dbToMakerAgentKind } from '../../shared/agentKindConversion.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import { isDeviceLinkInvoke, readDeviceLinkModelSelectionOrigin } from '../device-link/invoke-context.js';
import type { resolveDesktopHandoffWindow } from '../maker-host/model-context-settings.js';
import { withRehydrateCloseSuppressed } from '../maker-host/rehydrateCloseSuppression.js';
import { getSessionEffort, setSessionEffort, setSessionFastMode } from '../maker-host/session-effort-store.js';
import { getSessionProvider, hasSessionProvider, normalizeSessionProviderId, setSessionProvider } from '../maker-host/session-provider-store.js';
import { unbindModelGroupSession } from '../model-groups/sessionBindings.js';
import { resolveDeviceHandoffWindow, resolveRemoteProviderRoute, type DeviceProviderCatalogRead } from '../remote-agent/controller/deviceCatalog.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { projectPendingAgentSwitchIntent } from './sessionAgentSwitchHandler.js';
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

/**
 * Agent 在另一台电脑上运行的任务：模型目录、来源、思考档与上下文窗口都属于那台电脑，本机目录
 * 不参与校验，由那台的 Agent 在切换时裁决(不认识的模型直接报错，任务保持原模型)。点选仍先
 * 记成意图、在发送时于同一把会话锁里落地，与本机任务一致。
 */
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
      // 那台的目录里没有这个模型(例如控制端列的是任务所在电脑的目录)：现在就拒绝，
      // 不登记一个发送时必然失败、之后每次发送都重试的意图。
      if (runtimeStatus.agentDeviceId) {
        await assertAgentDeviceRouteUsable(runtimeStatus.agentDeviceId, agentKind, model, targetProviderId);
        if (supersededByOwnerBoundary()) return { deferred: false, superseded: true };
        assertRuntimeOwnerCurrent();
        assertSharedTaskCurrent.admit();
      }
      // Axis-only revisions keep the receipt for this exact route, as local selections do.
      // A new model, provider, harness or explicit execution target needs its own confirmation.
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
      const remoteChoice = {
        ...intent,
        ...(runtimeStatus.agentDeviceId && (!isDeviceLinkInvoke() || deviceLinkModelSelectionOrigin === 'owner') &&
          !internalOptions.configStaged && !internalOptions.runtimeSource
          ? { targetAgentDeviceId: runtimeStatus.agentDeviceId, rememberRemoteSelection: true as const }
          : {}),
      };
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
    // An Agent tool (set_session_runtime) changing a task that is working: queue the change for the
    // turn boundary, as a task whose Agent runs on this computer does. 2026-11-28: this path
    // ignored deferWhileRunning and answered "superseded", which the tool reported as a generation
    // conflict although nothing had changed; four running tasks refused an effort-only change.
    if (internalOptions.source !== 'user' && internalOptions.deferWhileRunning &&
        internalOptions.applyingPendingGeneration === undefined &&
        (isSessionInTurn(sessionId) ||
          (internalOptions.routeExplicit === false && getPendingSessionRuntimeMutation(sessionId) !== null))) {
      const axisOnly = internalOptions.routeExplicit === false;
      // An effort or Fast change lands on the route already waiting for the boundary, if there is one.
      const waiting = axisOnly ? getPendingSessionRuntimeMutation(sessionId) : null;
      const routeModel = waiting?.profile.model ?? model;
      const routeProviderId = waiting ? waiting.profile.providerId : targetProviderId;
      // That computer's catalog rules on the model and its effort / Fast values now, so the caller
      // hears a refusal here instead of the task showing a cancelled change after its turn. A new
      // route must be offered there. An effort / Fast change stays on the route the task already
      // runs: when the catalog cannot be read, that computer's Agent rules as the change applies.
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
      // The values above were ruled on for the route waiting when this call began. If that route
      // was replaced, applied or cancelled during either await, they describe a route that will not
      // land: the caller reads the task again.
      const stillWaiting = axisOnly ? getPendingSessionRuntimeMutation(sessionId) : null;
      if (waiting !== stillWaiting) return { deferred: false, superseded: true };
      // The turn may have ended during either await above. With nothing waiting, the idle path
      // below applies the change now; registering it would miss the turn-end settlement. With a
      // route still waiting, the change joins it and lands with it: applying it here instead would
      // put a value ruled on for that route onto the current one and discard the route the caller
      // was already told would take effect (PR #13828 review, 2026-11-29).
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
    const recheckExecutor = (verifyExecutionRouteOnApply || orcaSelectionOnSend || (ownerWindowRebuild && agentKind !== 'codex')) && runtimeStatus.agentDeviceId;
    if (recheckExecutor) {
      // Selection-time metadata may be absent or stale after a queued turn. Read
      // the execution computer again; an acknowledgement is not window metadata.
      const catalog = await readUsableAgentDeviceCatalog(
        recheckExecutor, agentKind, model, targetProviderId,
      );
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
      targetContextWindow = resolveDeviceHandoffWindow(catalog, recheckExecutor, agentKind, model, targetProviderId) ?? undefined;
    }
    let live = maker.getSession(sessionId);
    if (ownerWindowRebuild && agentKind !== 'codex') {
      if (runtimeStatus.sdkSessionId && (!targetContextWindow || agentKind === 'pi')) {
        throwIpcError('PRECONDITION_FAILED', agentKind === 'pi'
          ? 'Pi final context window on the execution computer could not be verified; runtime selection was not changed'
          : 'target context window could not be verified; runtime selection was not changed');
      }
    }
    if (live && isSessionInTurn(sessionId)) {
      // 自动跟随(渠道默认 / 回退)在回合中不改；用户的选择由发送边界在回合外落地。
      if (internalOptions.source !== 'user') return { deferred: false, superseded: true };
      throwIpcError('PRECONDITION_FAILED', 'the agent is still working; change the model after this turn');
    }
    // 换到上下文更小的模型：与本机任务同一套保护——占用超过目标窗口的安全线时先把对话交接
    // 成摘要、关掉当前会话，下一次发送按新模型重新开始。Orca 发送前重读目标窗口，
    // 只有本机确认的具体窗口仍匹配时才允许重建，冷恢复也经过同一保护。
    let rebuiltForWindow = false;
    if (verifyWindowOnSend && targetContextWindow && !contextOverflowRolloverHolder) {
      throwIpcError('PRECONDITION_FAILED', 'model window switch protection is unavailable; runtime selection was not changed');
    }
    if ((live || verifyWindowOnSend) && targetContextWindow && contextOverflowRolloverHolder) {
      const prepared = await contextOverflowRolloverHolder.prepareModelWindowSwitch(sessionId, {
        contextWindow: targetContextWindow,
        verifiedHandoffWindow: recheckExecutor
          ? targetContextWindow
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
      // Cold Pi verification can attach a runtime; use that handle for setModel.
      if (verifyWindowOnSend && !rebuiltForWindow) live = maker.getSession(sessionId);
    }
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
    if (startSelectedDeviceRuntime) {
      const assertCanApply = () => {
        assertRuntimeOwnerCurrent();
        assertSharedTaskCurrent.admit();
      };
      const runtimeAxes = { effort: targetEffort, fastMode: targetFastMode };
      const rebuild = !live || rebuiltForWindow || await live.requiresModelSwitchRebuild(model, {
        providerId: targetProviderId, remoteRuntimeAxes: runtimeAxes,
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
      } else if (live) {
        try {
          await live.setModel(model, { ...scheduledModelGuard, providerId: targetProviderId, remoteRuntimeAxes: runtimeAxes, remoteRuntimeWireModelId: wireModelId,
            ...(targetEffort ? { effort: targetEffort } : {}) });
        } catch (error) {
          await withRehydrateCloseSuppressed(sessionId, () => maker.closeSessionIfCurrent(live, 'runtime-refresh'));
          throw error;
        }
      }
    } else if (live && !rebuiltForWindow) {
      // 那台的 Agent 认为需要换进程(跨来源等)时关掉本次连接，下一次发送按新路由重新启动
      // 并接上原来的对话；否则直接在那台的会话里切换。
      const axisOnly = internalOptions.routeExplicit === false &&
        runtimeStatus.model === model && currentProviderId === targetProviderId;
      const rebuild = axisOnly ? false
        : await live.requiresModelSwitchRebuild?.(model, { providerId: targetProviderId }) ?? false;
      if (internalOptions.beforeMutation) await internalOptions.beforeMutation();
      assertRuntimeOwnerCurrent();
      // Remote preflight may outlive guest membership. Admit only once the first
      // mutation starts; a window rebuild admits earlier via assertCanCommit.
      assertSharedTaskCurrent.admit();
      if (rebuild) {
        await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId, 'runtime-refresh'));
      } else {
        if (!axisOnly) await live.setModel?.(model, {
          ...scheduledModelGuard,
          providerId: targetProviderId,
          ...(targetEffort ? { effort: targetEffort } : {}),
          ...(agentKind === 'pi' && atomicSelection?.thinking !== undefined ? { thinkingEnabled: atomicSelection.thinking } : {}),
        });
        if (atomicSelection) {
          // Codex setModel changes only the route. Axis-only updates need setEffort for every
          // harness; on a route change the other harnesses already apply effort in setModel.
          if (targetEffort && (axisOnly || agentKind === 'codex')) await live.setEffort?.(targetEffort);
          await live.setFastMode?.(targetFastMode);
        }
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
      // The queued change keeps the generation its caller was given; a second number here would
      // turn that caller's next change into a conflict.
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
