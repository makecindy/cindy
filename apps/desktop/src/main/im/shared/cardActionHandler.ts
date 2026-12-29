import type { FastMode } from '@cindy/maker-shared/agent-capabilities';
import { isAcpSpeedNotOfferedError } from '@cindy/maker-shared/error-redaction';
import { getImMaker as getMaker, readImRuntimePorts, type ImRuntimePorts } from './runtimePorts.js';
import type { DesktopCcPrefs } from '../index.js';
import { withSendToSessionLock } from '../../maker-ipc/sendToSessionLock.js';
import { imText } from './imText';
import fs from 'node:fs';

import type { ChannelIM, IMCardActionEvent } from '@cindy/im';
import type {
  Effort,
  EngineKind,
  InteractionDecision,
  PermissionMode,
} from '@cindy/maker-core';

import { createLogger } from '../../logger';
import { isIpcError } from '../../../shared/ipc-errors';
import { PluginEngineUnsupportedError } from '../../maker-host/engineKind';
import {
  getSessionProvider,
  normalizeSessionProviderId,
  setSessionProvider,
} from '../../maker-host/session-provider-store';
import { applyRuntimeSetModelChange } from '../../maker-ipc/runtimeSetModel';
import { cancelPendingSessionRuntimeMutation } from '../../maker-ipc/sessionRuntimeControl';
import { admitPluginEngineSwitchTarget } from '../../maker-ipc/pluginEngineSessionAdmission';
import { admitLocalPluginEngineSwitchTargetFromEngines } from '../../maker-ipc/pluginEngineLocalAdmission';
import {
  captureImAccountGeneration,
  isImAccountScopeClosedError,
  runInImAccountGeneration,
} from '../accountBoundary';
import { FBOT_DRAFT_TITLE } from './fbotTitle';
import { resolvePending, lookupPending } from './pendingInteractions';
import {
  isControlProjectRemoved,
  listProjectsForControl,
  listSessionsForWorkspace,
  readSessionTitle,
  type ControlProject,
  type ControlSession,
} from './controlProjects';
import { projectToken } from './projectToken';
import { exitControl, getDirectPicker } from './controlState';
import { startThreadControlFlow } from './controlFlow';
import { bindingStore, executeDetach, type BindingAttachResult } from '../binding';
import { generateTakeoverSummary } from './sessionSummary';
import { imChatPermissionMode } from './chatOverrides';
import { decodeFeishuLaneUserId, type IdentityKey } from '@cindy/im';
import {
  readModelRouteSnapshot,
  readPermissionMode,
  switchSessionWorkingDir,
  touchUserSent,
  updateModelEffort,
  updatePermissionMode,
} from './sessionRepo';
import { companionManagedCommandFallback } from './botCommands';
import { markImSessionManualRouteOverride } from './manualRouteOverride';
import { changeSessionPermissionMode } from './permissionModeControl';
import type { ImCardBuilders } from './cardBuilders';
import { enqueueAskCardPatch } from './askCardPatchQueue';
import {
  buildAskAnswerDecision,
  buildAskAnswersDecision,
  buildAskNoAnswerDecision,
  buildPermissionAllowAlwaysDecision,
  buildPermissionAllowOnceDecision,
  buildPermissionDenyDecision,
  buildPlanApproveDecision,
  buildPlanDenyDecision,
  encodeAskOptionAnswers,
  formatAskAnswersForDisplay,
  isAlwaysAllowPermissionDecision,
  MAX_OPTIONS,
  PERMISSION_USER_DENIED_REASON,
  PLAN_USER_REJECTED_REASON,
} from './interactionCardModel';
import type { ImTurnRunner } from './turnRunner';
import type { ImChannelAdapter } from './types';

function pickRandom<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

const DESKTOP_CC_DEFAULTS: Omit<DesktopCcPrefs, 'model' | 'providerId'> = {
  effort: 'medium',
  permissionMode: 'acceptEdits',
  fastMode: false,
};

export function createCardActionHandler(
  adapter: ImChannelAdapter,
  cards: ImCardBuilders,
  turnRunner: ImTurnRunner,
  inbound?: ImRuntimePorts['runInbound'],
): (im: ChannelIM) => () => void {
  const runtime = readImRuntimePorts();
  const { getTaskDefaults: getDesktopCcPrefs, resolveLenientSessionRoute, listPluginEngineViewsForAdmission } = runtime;
  const {
    applyPiImModelSelectionUnderLock, cancelPendingAgentSwitchForSession,
    clearPendingCredentialSwitchForSession, getPendingCredentialSwitchTarget,
    isSessionInTurn, registerPendingCredentialSwitchForSession, wakeSessionInputAfterCredentialSwitch,
  } = runtime.sessionControl;
  const { ui, channel, threadScoped } = adapter;
  const log = createLogger(`im:${channel}:card`);
  const threadUi = ui.thread;

  function requireThreadUi() {
    if (!threadUi)
      throw new Error(`${channel} thread UI is required for thread-scoped control cards`);
    return threadUi;
  }

  function isGroupCardWithLostLane(event: IMCardActionEvent): boolean {
    if (channel !== 'feishu') return false;
    if (!event.chatId.startsWith('oc_')) return false;
    return decodeFeishuLaneUserId(event.senderId) === null;
  }

  async function rejectStaleGroupCard(
    im: ChannelIM,
    event: IMCardActionEvent,
    where: string,
  ): Promise<void> {
    log.warn(
      `${where}: group card lane unresolved (senderId=...${event.senderId.slice(-8)} is not a lane) — ` +
        'refusing to attach so the takeover cannot land on the DM identity',
    );
    const body =
      ui.cards.control.staleGroupCard ??
      ui.cards.control.attachFailed('card lane unresolved (app restarted)');
    try {
      await im.updateInteractiveCard(event.messageId, cards.buildResolvedCard(body));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`${where}: stale group card patch failed (non-fatal): ${msg}`);
    }
  }

  function takeoverExitButton(botContextId: string) {
    return {
      id: 'control:thread-exit',
      label: requireThreadUi().btnExitTakeover,
      payload: { botAppId: botContextId },
    };
  }

  function startControlButton(botContextId: string) {
    return {
      id: 'control:start',
      label: requireThreadUi().btnStartControl,
      payload: { botAppId: botContextId },
    };
  }

  async function bindTakeoverToAnchor(
    im: ChannelIM,
    args: {
      botContextId: string;
      userId: string;
      sessionId: string;
      anchorMessageId: string;
      scopeKey: string;
      card: { title: string; body: string };
    },
  ): Promise<BindingAttachResult | null> {
    let attachResult: BindingAttachResult;
    try {
      attachResult = await bindingStore.attachWithResult(
        {
          channel,
          botContextId: args.botContextId,
          userId: args.userId,
          scopeKey: args.scopeKey,
        },
        args.sessionId,
        { attachedViaCardMessageId: args.anchorMessageId },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`anchor takeover attach failed: ${msg}`);
      try {
        await im.updateInteractiveCard(
          args.anchorMessageId,
          cards.buildResolvedCard(ui.cards.control.attachFailed(msg)),
        );
      } catch {
      }
      return null;
    }
    try {
      await im.updateInteractiveCard(args.anchorMessageId, {
        title: args.card.title,
        body: args.card.body,
        buttons: [takeoverExitButton(args.botContextId)],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`anchor card morph failed (non-fatal): ${msg}`);
    }
    return attachResult;
  }

  async function establishThreadTakeover(
    im: ChannelIM,
    args: {
      botContextId: string;
      userId: string;
      sessionId: string;
      card: { title: string; body: string };
    },
  ): Promise<{
    scopeKey: string;
    rootMessageId: string;
    displaced: BindingAttachResult['displaced'];
  } | null> {
    if (!threadUi || !im.threadKeyForMessage) return null;
    let rootMessageId: string;
    try {
      const r = await im.sendInteractiveCard(args.userId, {
        title: args.card.title,
        body: args.card.body,
        buttons: [
          {
            id: 'control:thread-exit',
            label: threadUi.btnExitTakeover,
            payload: { botAppId: args.botContextId },
          },
        ],
      });
      rootMessageId = r.messageId;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`thread takeover root card send failed: ${msg}`);
      return null;
    }
    const scopeKey = im.threadKeyForMessage(rootMessageId);
    let attachResult: BindingAttachResult;
    try {
      attachResult = await bindingStore.attachWithResult(
        { channel, botContextId: args.botContextId, userId: args.userId, scopeKey },
        args.sessionId,
        { attachedViaCardMessageId: rootMessageId },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`thread takeover attach failed: ${msg}`);
      try {
        await im.updateInteractiveCard(
          rootMessageId,
          cards.buildResolvedCard(ui.cards.control.attachFailed(msg)),
        );
      } catch {
      }
      return null;
    }
    return { scopeKey, rootMessageId, displaced: attachResult.displaced };
  }

  async function handleModelPick(im: ChannelIM, event: IMCardActionEvent): Promise<void> {
    const sessionId = String(event.payload.sessionId ?? '');
    const modelId = String(event.payload.modelId ?? '');
    const modelLabel = String(event.payload.modelLabel ?? modelId);
    const effort = (event.payload.effort ?? null) as Effort | null;
    const providerId = normalizeSessionProviderId(
      typeof event.payload.providerId === 'string' ? event.payload.providerId : undefined,
    );

    if (!sessionId || !modelId) {
      log.warn('model:pick missing sessionId/modelId — ignoring');
      return;
    }

    const patchModelPickFailed = async (reason: string): Promise<void> => {
      try {
        await im.updateInteractiveCard(
          event.messageId,
          cards.buildResolvedCard(ui.cards.model.failed(reason)),
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`model:pick failure card patch failed (non-fatal): ${msg}`);
      }
    };

    const failureReason = await withSendToSessionLock(sessionId, async () => {
      let previousRoute: Awaited<ReturnType<typeof readModelRouteSnapshot>> = null;
      try {
        previousRoute = await readModelRouteSnapshot(sessionId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`model:pick route snapshot failed (non-fatal): ${msg}`);
      }
      const previousProviderId = previousRoute
        ? previousRoute.providerId
        : getSessionProvider(sessionId);
      const liveBeforePick = turnRunner.getMakerSessionById(sessionId);
      const sessionAgentKind = liveBeforePick?.agentKind ??
        (await getMaker().getSessionMeta?.(sessionId))?.agentKind;
      const isPluginEngineSession = sessionAgentKind === 'acp';
      if (isPluginEngineSession && (providerId ?? previousProviderId) !== previousProviderId) {
        return new PluginEngineUnsupportedError('IM channels').message;
      }
      const isPiSession = sessionAgentKind === 'pi';
      let admittedPluginTarget: { model: string; effort: Effort | ''; fastMode: FastMode } | null = null;
      if (isPluginEngineSession) {
        const targetProviderId = previousRoute?.providerId ?? (providerId ?? null);
        const agentDeviceId = previousRoute?.agentDeviceId ?? null;
        try {
          const engines = agentDeviceId
            ? await readImRuntimePorts().readRemotePluginEngines(agentDeviceId, true)
            : await listPluginEngineViewsForAdmission(targetProviderId, modelId);
          const admitted = agentDeviceId
            ? admitPluginEngineSwitchTarget(
                { providerId: targetProviderId, model: modelId, effort, carriedFastMode: previousRoute?.fastMode },
                engines,
                undefined,
              )
            : admitLocalPluginEngineSwitchTargetFromEngines(
                { providerId: targetProviderId, model: modelId, effort, carriedFastMode: previousRoute?.fastMode },
                engines,
              );
          admittedPluginTarget = { model: admitted.model, effort: admitted.effort, fastMode: admitted.fastMode };
        } catch (error) {
          if (isIpcError(error) && error.code === 'MODEL_CATALOG_UNCONFIRMED') {
            return '模型列表暂无法确认，已保留所选模型，稍后刷新重试。';
          }
          return error instanceof Error ? error.message : String(error);
        }
      }
      if (previousRoute?.agentDeviceId && sessionAgentKind && !isPluginEngineSession) {
        try {
          await readImRuntimePorts().readRemoteProviderRoute({
            agentDeviceId: previousRoute.agentDeviceId,
            agentKind: sessionAgentKind,
            providerId: providerId === undefined ? previousRoute.providerId : providerId,
            model: modelId,
          });
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      }
      const restorePersistentRoute = async (reason: string): Promise<void> => {
        if (!previousRoute) return;
        try {
          await updateModelEffort(
            sessionId,
            previousRoute.model,
            previousRoute.effort,
            providerId !== undefined ? previousRoute.providerId : undefined,
            ...(isPluginEngineSession ? [previousRoute.fastMode ?? false] as const : []),
          );
        } catch (restoreErr) {
          const restoreMsg = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
          log.warn(`model:pick DB rollback after ${reason} failed (non-fatal): ${restoreMsg}`);
        }
      };
      const rollbackRuntimeChange = async (reason: string): Promise<void> => {
        if (!isPluginEngineSession) setSessionProvider(sessionId, previousProviderId);
        const liveForRollback = turnRunner.getMakerSessionById(sessionId);
        if (!previousRoute) return;
        try {
          if (isPiSession) {
            await applyPiImModelSelectionUnderLock(sessionId, previousRoute.model,
              previousRoute.providerId, { model: modelId, providerId: providerId ?? previousProviderId });
          } else if (liveForRollback) {
            await liveForRollback.setModel(previousRoute.model, {
              providerId: previousRoute.providerId,
            });
          }
          if (liveForRollback && effort && previousRoute.effort) {
            await liveForRollback.setEffort(previousRoute.effort);
          }
          if (isPluginEngineSession && liveForRollback
            && (liveForRollback.getFastMode?.() ?? false) !== (previousRoute.fastMode ?? false)) {
            await liveForRollback.setFastMode(previousRoute.fastMode ?? false);
          }
        } catch (rollbackErr) {
          const rollbackMsg =
            rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
          log.warn(`model:pick live rollback after ${reason} failed (non-fatal): ${rollbackMsg}`);
        }
      };

      if (!isPiSession) {
        try {
          const nextModel = admittedPluginTarget ? admittedPluginTarget.model : modelId;
          const nextEffort = admittedPluginTarget
            ? admittedPluginTarget.effort
            : (effort ?? (isPluginEngineSession ? '' : 'high'));
          await updateModelEffort(sessionId, nextModel, nextEffort, isPluginEngineSession ? undefined : providerId,
            ...(admittedPluginTarget ? [admittedPluginTarget.fastMode] : []));
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.error(`model:pick DB update failed: ${msg}`);
          return msg;
        }
      }

      let piDeferredGeneration: number | undefined;
      const rollbackPiSelection = async (reason: string): Promise<void> => {
        if (piDeferredGeneration !== undefined) {
          cancelPendingSessionRuntimeMutation(sessionId, piDeferredGeneration);
          return;
        }
        await rollbackRuntimeChange(reason);
      };
      try {
        const runtimeChange = isPiSession
          ? await applyPiImModelSelectionUnderLock(sessionId, modelId, providerId, previousRoute)
          : isPluginEngineSession
            ? await (async () => {
                const live = turnRunner.getMakerSessionById(sessionId);
                const nextModel = admittedPluginTarget ? admittedPluginTarget.model : modelId;
                const nextEffort = admittedPluginTarget?.effort || undefined;
                if (live) {
                  await live.setModel(nextModel, nextEffort ? { effort: nextEffort } : undefined);
                  const speed = admittedPluginTarget?.fastMode ?? false;
                  if ((live.getFastMode?.() ?? false) !== speed) {
                    try {
                      await live.setFastMode(speed);
                    } catch (error) {
                      const notOffered = isAcpSpeedNotOfferedError(error instanceof Error ? error.message : String(error));
                      if (!notOffered) await rollbackRuntimeChange('setFastMode');
                      if (!notOffered) throw error;
                      log.warn(`model:pick speed is not offered: session=${sessionId.slice(-8)} code=ACP_SPEED_NOT_OFFERED`);
                      await updateModelEffort(sessionId, nextModel, admittedPluginTarget?.effort ?? '', undefined, live.getFastMode() ?? false);
                    }
                  }
                }
                return { status: 'applied' as const };
              })()
            : await applyRuntimeSetModelChange({
          maker: getMaker(),
          sessionId,
          model: modelId,
          providerId,
          isSessionInTurn,
          registerPendingCredentialSwitch: registerPendingCredentialSwitchForSession,
          clearPendingCredentialSwitch: clearPendingCredentialSwitchForSession,
          wakeSessionInputQueue: wakeSessionInputAfterCredentialSwitch,
          getPendingCredentialSwitch: getPendingCredentialSwitchTarget,
          logger: log,
          });
        if (isPiSession && runtimeChange.status === 'deferred' && 'generation' in runtimeChange) {
          piDeferredGeneration = runtimeChange.generation;
        }

        if (isPiSession) {
          try {
            await updateModelEffort(sessionId,
              'effectiveModelId' in runtimeChange ? runtimeChange.effectiveModelId ?? modelId : modelId,
              effort ?? 'high',
              'effectiveProviderId' in runtimeChange ? runtimeChange.effectiveProviderId : providerId);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log.error(`model:pick DB update failed after Pi selection: ${msg}`);
            await restorePersistentRoute('Pi DB update');
            await rollbackPiSelection('Pi DB update');
            return msg;
          }
        }

        const liveAfterModel = turnRunner.getMakerSessionById(sessionId);
        if (runtimeChange.status !== 'deferred' && liveAfterModel && effort) {
          try {
            await liveAfterModel.setEffort(effort);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log.warn(`model:pick live setEffort failed: ${msg}`);
            await restorePersistentRoute('setEffort');
            await rollbackPiSelection('setEffort');
            return msg;
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`model:pick runtime setModel failed: ${msg}`);
        await restorePersistentRoute('runtime setModel');
        return msg;
      }

      const liveAfterModel = turnRunner.getMakerSessionById(sessionId);
      if (!liveAfterModel) {
        log.info(`model:pick: no live session for ${sessionId.slice(-8)} — DB updated only`);
      }
      try {
        await markImSessionManualRouteOverride(sessionId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`model:pick manual override marker failed: ${msg}`);
        clearPendingCredentialSwitchForSession(sessionId);
        await restorePersistentRoute('manual override marker');
        if (isPiSession) await rollbackPiSelection('manual override marker');
        else await rollbackRuntimeChange('manual override marker');
        return msg;
      }
      cancelPendingAgentSwitchForSession(sessionId);
      return null;
    });

    if (failureReason !== null) {
      await patchModelPickFailed(failureReason);
      return;
    }

    try {
      await im.updateInteractiveCard(
        event.messageId,
        cards.buildResolvedCard(ui.cards.model.resolved(modelLabel, effort)),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`model:pick card patch failed (non-fatal): ${msg}`);
    }
  }

  async function resolveTaskPermissionModes(sessionId: string, payloadAgentKind: unknown) {
    const task = await getMaker().getSessionMeta?.(sessionId).catch(() => null);
    const agentKind: EngineKind = task?.agentKind === 'acp' || payloadAgentKind === 'acp'
      ? 'acp'
      : payloadAgentKind === 'codex'
        ? 'codex'
        : payloadAgentKind === 'pi'
          ? 'pi'
          : adapter.config.agentKind;
    const permissionModes = task?.agentKind === 'acp'
      ? await turnRunner.getPermissionModes('acp', {
          sessionId,
          providerId: task.providerId,
          agentDeviceId: task.agentDeviceId,
        })
      : agentKind === 'acp'
        ? []
        : getMaker().getCapabilities(agentKind).permissionModes;
    return { agentKind, permissionModes };
  }

  async function handlePermissionModePick(im: ChannelIM, event: IMCardActionEvent): Promise<void> {
    const sessionId = String(event.payload.sessionId ?? '');
    const mode = String(event.payload.mode ?? '') as PermissionMode;
    const modeLabel = String(event.payload.modeLabel ?? mode);
    const { agentKind, permissionModes } = await resolveTaskPermissionModes(sessionId, event.payload.agentKind);

    if (event.buttonId === 'permmode:confirm-full-access' && mode !== 'bypassPermissions') {
      log.warn(`permmode:confirm-full-access received non-full mode=${mode} — ignoring`);
      return;
    }

    const result = await changeSessionPermissionMode({
      sessionId,
      mode,
      modes: permissionModes,
      confirmedFullAccess: event.buttonId === 'permmode:confirm-full-access',
      readPreviousMode: () => readPermissionMode(sessionId),
      getLiveSession: () => turnRunner.getMakerSessionById(sessionId),
      persist: (nextMode) => updatePermissionMode(sessionId, nextMode),
    });

    if (result.kind === 'confirmation-required') {
      try {
        await im.updateInteractiveCard(event.messageId, {
          title: ui.cards.permissionMode.fullAccessConfirmTitle,
          body: ui.cards.permissionMode.fullAccessConfirmBody,
          buttons: [
            {
              id: 'permmode:confirm-full-access',
              label: ui.cards.permissionMode.btnConfirmFullAccess,
              type: 'danger',
              payload: { sessionId, mode, modeLabel, agentKind },
            },
            {
              id: 'permmode:cancel-full-access',
              label: ui.cards.permissionMode.btnCancelFullAccess,
              type: 'default',
              payload: { sessionId },
            },
          ],
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`permmode:pick confirmation card patch failed: ${msg}`);
      }
      return;
    }

    if (result.kind === 'invalid') {
      log.warn(`permmode:pick invalid sessionId=${sessionId} mode=${mode}: ${result.reason}`);
      return;
    }

    if (result.kind === 'failed') {
      log.error(`permmode:pick update failed: ${result.reason}`);
      try {
        await im.updateInteractiveCard(
          event.messageId,
          cards.buildResolvedCard(ui.cards.permissionMode.failed(result.reason)),
        );
      } catch {
      }
      return;
    }

    if (!result.live) {
      log.info(`permmode:pick: no live session for ${sessionId.slice(-8)} — DB updated only`);
    }
    try {
      await im.updateInteractiveCard(
        event.messageId,
        cards.buildResolvedCard(ui.cards.permissionMode.resolved(modeLabel)),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`permmode:pick card patch failed (non-fatal): ${msg}`);
    }
  }

  async function handlePermissionModeCancel(
    im: ChannelIM,
    event: IMCardActionEvent,
  ): Promise<void> {
    try {
      await im.updateInteractiveCard(
        event.messageId,
        cards.buildResolvedCard(ui.cards.permissionMode.fullAccessCancelled),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`permmode:cancel card patch failed (non-fatal): ${msg}`);
    }
  }

  async function handlePermissionModeFixToAuto(
    im: ChannelIM,
    event: IMCardActionEvent,
  ): Promise<void> {
    const fixUi = ui.cards.permissionModeFix;
    const sessionId = String(event.payload.sessionId ?? '');
    if (!sessionId || !fixUi) {
      log.warn('permissionMode:fix-auto missing sessionId/fixUi — ignoring');
      return;
    }
    const { permissionModes } = await resolveTaskPermissionModes(sessionId, event.payload.agentKind);
    const result = await changeSessionPermissionMode({
      sessionId,
      mode: 'auto',
      modes: permissionModes,
      confirmedFullAccess: false,
      readPreviousMode: () => readPermissionMode(sessionId),
      getLiveSession: () => turnRunner.getMakerSessionById(sessionId),
      persist: (nextMode) => updatePermissionMode(sessionId, nextMode),
    });
    const label =
      result.kind === 'changed'
        ? fixUi.resolved
        : fixUi.failed(result.kind === 'invalid' || result.kind === 'failed' ? result.reason : '');
    try {
      await im.updateInteractiveCard(event.messageId, cards.buildResolvedCard(label));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`permissionMode:fix-auto card patch failed (non-fatal): ${msg}`);
    }
  }

  async function handleControlPick(im: ChannelIM, event: IMCardActionEvent): Promise<void> {
    const botContextId = String(event.payload.botAppId ?? '');
    const workingDir = String(event.payload.workingDir ?? '');
    const displayName = String(event.payload.displayName ?? workingDir);
    if (!workingDir || !botContextId) {
      log.warn('control:pick missing workingDir/botAppId — ignoring');
      return;
    }
    log.info(`control:pick workingDir=${workingDir} displayName=${displayName}`);

    let sessions: ControlSession[];
    try {
      sessions = await listSessionsForWorkspace(workingDir);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`control:pick listSessions failed: ${msg}`);
      sessions = [];
    }

    try {
      await im.updateInteractiveCard(
        event.messageId,
        cards.buildControlSessionPickerCard({
          botAppId: botContextId,
          workingDir,
          displayName,
          sessions,
          anchorMessageId: String(event.payload.anchorMessageId ?? '') || undefined,
        }),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`control:pick card update failed (non-fatal): ${msg}`);
    }
  }

  async function handleControlBack(im: ChannelIM, event: IMCardActionEvent): Promise<void> {
    const botContextId = String(event.payload.botAppId ?? '');
    if (!botContextId) {
      log.warn('control:back missing botAppId — ignoring');
      return;
    }
    log.info(`control:back (sender=...${event.senderId.slice(-8)})`);
    let projects: ControlProject[];
    try {
      projects = await listProjectsForControl();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`control:back listProjects failed: ${msg}`);
      projects = [];
    }
    const attachedSessionId = bindingStore.get({
      channel,
      botContextId,
      userId: event.senderId,
      ...(event.scopeKey ? { scopeKey: event.scopeKey } : {}),
    });
    const currentAttachedTitle = attachedSessionId
      ? await readSessionTitle(attachedSessionId)
      : null;
    try {
      await im.updateInteractiveCard(
        event.messageId,
        cards.buildControlPickerCard({
          botAppId: botContextId,
          projects,
          currentAttachedTitle,
          anchorMessageId: String(event.payload.anchorMessageId ?? '') || undefined,
        }),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`control:back card update failed (non-fatal): ${msg}`);
    }
  }

  async function handleControlSessionPick(im: ChannelIM, event: IMCardActionEvent): Promise<void> {
    const botContextId = String(event.payload.botAppId ?? '');
    const sessionId = String(event.payload.sessionId ?? '');
    const sessionTitle = String(event.payload.sessionTitle ?? sessionId);
    const displayName = String(event.payload.displayName ?? '');
    if (!sessionId || !botContextId) {
      log.warn('control:session-pick missing sessionId/botAppId — ignoring');
      return;
    }
    log.info(`control:session-pick sessionId=...${sessionId.slice(-8)} displayName=${displayName}`);

    if (threadScoped && threadUi) {
      try {
        await im.patchMarkdownCard(
          event.messageId,
          pickRandom(ui.cards.control.takeoverLoadingPrompts)(sessionTitle),
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`session-pick loading patch failed (non-fatal): ${msg}`);
      }

      const anchorMessageId = String(event.payload.anchorMessageId ?? '');
      let established: {
        scopeKey: string;
        displaced: BindingAttachResult['displaced'];
      } | null = null;
      if (anchorMessageId && event.scopeKey) {
        const attachResult = await bindTakeoverToAnchor(im, {
          botContextId,
          userId: event.senderId,
          sessionId,
          anchorMessageId,
          scopeKey: event.scopeKey,
          card: threadUi.takeoverCard(sessionTitle, displayName),
        });
        established = attachResult
          ? { scopeKey: event.scopeKey, displaced: attachResult.displaced }
          : null;
      } else {
        established = await establishThreadTakeover(im, {
          botContextId,
          userId: event.senderId,
          sessionId,
          card: threadUi.takeoverCard(sessionTitle, displayName),
        });
      }
      exitControl(botContextId, event.senderId);
      if (!established) {
        try {
          await im.updateInteractiveCard(
            event.messageId,
            cards.buildResolvedCard(ui.cards.control.attachFailed('takeover failed')),
          );
        } catch {
        }
        return;
      }

      const anchorIdInPayload = String(event.payload.anchorMessageId ?? '');
      const displacedAnchorId = established.displaced?.attachedViaCardMessageId;
      if (
        established.displaced &&
        displacedAnchorId &&
        established.displaced.identity.channel === channel &&
        displacedAnchorId !== anchorIdInPayload
      ) {
        try {
          await im.updateInteractiveCard(
            displacedAnchorId,
            cards.buildResolvedCard(threadUi.takeoverReplaced(sessionTitle)),
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn(`session-pick replace: old anchor patch failed (non-fatal): ${msg}`);
        }
      }

      try {
        await im.updateInteractiveCard(
          event.messageId,
          cards.buildResolvedCard(ui.cards.control.resolvedSessionPick(sessionTitle, displayName)),
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`session-pick picker resolve patch failed (non-fatal): ${msg}`);
      }

      let summary: string | null = null;
      try {
        summary = await generateTakeoverSummary(sessionId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`generateTakeoverSummary threw (non-fatal): ${msg}`);
      }
      try {
        await im.sendMarkdownText(
          event.senderId,
          summary ?? imText('imBot.text.shared.takeover.summaryFailedThread'),
          { threadTs: established.scopeKey },
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`session-pick thread brief send failed (non-fatal): ${msg}`);
      }

      try {
        await turnRunner.prewireAttachedSession(botContextId, event.senderId, established.scopeKey);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`session-pick prewire failed (non-fatal): ${msg}`);
      }
      return;
    }

    try {
      await im.patchMarkdownCard(
        event.messageId,
        pickRandom(ui.cards.control.takeoverLoadingPrompts)(sessionTitle),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`control:session-pick loading patch failed (non-fatal): ${msg}`);
    }

    const identity: IdentityKey = {
      channel,
      botContextId,
      userId: event.senderId,
    };
    let attachErr: string | null = null;
    try {
      await bindingStore.attach(identity, sessionId, {
        attachedViaCardMessageId: event.messageId,
      });
    } catch (err) {
      attachErr = err instanceof Error ? err.message : String(err);
      log.error(`control:session-pick bindingStore.attach failed: ${attachErr}`);
    }

    if (attachErr) {
      exitControl(botContextId, event.senderId);
      try {
        await im.updateInteractiveCard(
          event.messageId,
          cards.buildResolvedCard(ui.cards.control.attachFailed(attachErr)),
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`control:session-pick card patch failed (non-fatal): ${msg}`);
      }
      return;
    }

    const headerText = ui.cards.control.resolvedSessionPick(sessionTitle, displayName);
    let summary: string | null = null;
    try {
      summary = await generateTakeoverSummary(sessionId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`generateTakeoverSummary threw (non-fatal): ${msg}`);
    }

    const summaryBody = summary
      ? `${headerText}\n\n${summary}`
      : `${headerText}\n\n${imText('imBot.text.shared.takeover.summaryFailed')}`;
    try {
      await im.patchMarkdownCard(event.messageId, summaryBody);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`control:session-pick final patch failed (non-fatal): ${msg}`);
    }

    try {
      await turnRunner.prewireAttachedSession(botContextId, event.senderId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`control:session-pick prewire failed (non-fatal): ${msg}`);
    }

    exitControl(botContextId, event.senderId);
  }

  async function handleControlNewSession(im: ChannelIM, event: IMCardActionEvent): Promise<void> {
    const botContextId = String(event.payload.botAppId ?? '');
    const workingDir = String(event.payload.workingDir ?? '');
    const displayName = String(event.payload.displayName ?? workingDir);
    if (!botContextId || !workingDir) {
      log.warn('control:new missing botAppId/workingDir — ignoring');
      return;
    }
    log.info(
      `control:new workingDir=${workingDir} displayName=${displayName} sender=...${event.senderId.slice(-8)}`,
    );

    const newTaskDefault = await runtime.resolveNewTaskDefaultModelRoute('claude-code').catch(() => null);
    const checks: Array<() => void> = [];
    const desktopPrefs: DesktopCcPrefs = await getDesktopCcPrefs(check => checks.push(check)) ?? {
      ...DESKTOP_CC_DEFAULTS,
      model: newTaskDefault?.model ?? '',
      providerId: newTaskDefault?.providerId ?? null,
    };
    const feishuControlLane = channel === 'feishu' ? decodeFeishuLaneUserId(event.senderId) : null;
    const isFeishuGroupControl = feishuControlLane !== null;
    const controlNewPermissionMode = isFeishuGroupControl
      ? imChatPermissionMode(
          'feishu',
          botContextId,
          feishuControlLane.chatId,
        ) ?? desktopPrefs.permissionMode
      : desktopPrefs.permissionMode;
    log.info(
      `control:new permission mode=${controlNewPermissionMode} group=${isFeishuGroupControl} ` +
        `sender=...${event.senderId.slice(-8)}`,
    );
    const route = await resolveLenientSessionRoute(
      'claude-code',
      desktopPrefs.model,
      desktopPrefs.providerId ?? null,
      {
        fallbackModel: newTaskDefault?.model,
        desiredEffort: desktopPrefs.effort,
        desiredFastMode: desktopPrefs.fastMode ?? false,
      },
    );
    if (await isControlProjectRemoved(workingDir)) {
      log.warn('control:new project is no longer available; refreshing the picker');
      await handleControlBack(im, event);
      return;
    }
    const routeFastMode = route.fastMode ?? desktopPrefs.fastMode;
    const routeEffort: Effort | undefined =
      route.model === desktopPrefs.model
        ? (desktopPrefs.effort as Effort)
        : (route.effort as Effort | undefined);
    if (route.degraded) {
      log.warn(
        `control:new saved route degraded (disabled in settings): model=${desktopPrefs.model} providerId=${desktopPrefs.providerId ?? 'null'}`,
      );
    }
    const requireRouteModel = (): string => {
      for (const check of checks) check();
      if (!route.model) {
        throw new Error('control:new has no enabled chat model (all models disabled in settings)');
      }
      return route.model;
    };
    const closeCreatedSessionAfterSetupFailure = async (sessionId: string): Promise<void> => {
      try {
        await getMaker().closeSession(sessionId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`control:new cleanup created session failed: ${msg}`);
      }
    };
    const persistCreatedSessionProvider = async (session: {
      id: string;
      model: string;
    }): Promise<void> => {
      await updateModelEffort(
        session.id,
        route.model ?? session.model,
        routeEffort ?? ('medium' as Effort),
        route.providerId,
      );
      setSessionProvider(session.id, route.providerId);
    };

    if (threadScoped && threadUi) {
      let created: string | null = null;
      let createErr: string | null = null;
      try {
        const newSession = await getMaker().createSession({
          agentKind: 'claude-code',
          workingDir,
          model: requireRouteModel(),
          providerId: route.providerId ?? undefined,
          ...(routeEffort ? { effort: routeEffort } : {}),
          permissionMode: controlNewPermissionMode as PermissionMode,
          fastMode: routeFastMode,
          title: FBOT_DRAFT_TITLE,
        });
        created = newSession.id;
        await persistCreatedSessionProvider(newSession);
        await touchUserSent(newSession.id);
        runtime.sessionCreated(newSession.id);
      } catch (err) {
        createErr = err instanceof Error ? err.message : String(err);
        log.error(`control:new(thread) setup failed: ${createErr}`);
        if (created) {
          await closeCreatedSessionAfterSetupFailure(created);
          created = null;
        }
      }

      const anchorMessageId = String(event.payload.anchorMessageId ?? '');
      let established: { scopeKey: string } | null = null;
      if (created && !createErr) {
        if (anchorMessageId && event.scopeKey) {
          const ok = await bindTakeoverToAnchor(im, {
            botContextId,
            userId: event.senderId,
            sessionId: created,
            anchorMessageId,
            scopeKey: event.scopeKey,
            card: threadUi.takeoverNewSessionCard(displayName),
          });
          established = ok ? { scopeKey: event.scopeKey } : null;
        } else {
          established = await establishThreadTakeover(im, {
            botContextId,
            userId: event.senderId,
            sessionId: created,
            card: threadUi.takeoverNewSessionCard(displayName),
          });
        }
      }
      exitControl(botContextId, event.senderId);
      try {
        await im.updateInteractiveCard(
          event.messageId,
          cards.buildResolvedCard(
            createErr || !established
              ? ui.cards.control.attachFailed(createErr ?? 'takeover failed')
              : ui.cards.control.resolvedNewSession(displayName),
          ),
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`control:new(thread) picker patch failed (non-fatal): ${msg}`);
      }
      if (established) {
        try {
          await turnRunner.prewireAttachedSession(
            botContextId,
            event.senderId,
            established.scopeKey,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn(`control:new(thread) prewire failed (non-fatal): ${msg}`);
        }
      }
      return;
    }

    let newSessionId: string | null = null;
    let attachErr: string | null = null;
    try {
      const newSession = await getMaker().createSession({
        agentKind: 'claude-code',
        workingDir,
        model: requireRouteModel(),
        providerId: route.providerId ?? undefined,
        ...(routeEffort ? { effort: routeEffort } : {}),
        permissionMode: controlNewPermissionMode as PermissionMode,
        fastMode: routeFastMode,
        title: FBOT_DRAFT_TITLE,
      });
      newSessionId = newSession.id;
      await persistCreatedSessionProvider(newSession);
      await touchUserSent(newSession.id);
      runtime.sessionCreated(newSession.id);
    } catch (err) {
      attachErr = err instanceof Error ? err.message : String(err);
      log.error(`control:new setup failed: ${attachErr}`);
      if (newSessionId) {
        await closeCreatedSessionAfterSetupFailure(newSessionId);
        newSessionId = null;
      }
    }

    if (newSessionId && !attachErr) {
      const identity: IdentityKey = {
        channel,
        botContextId,
        userId: event.senderId,
      };
      try {
        await bindingStore.attach(identity, newSessionId, {
          attachedViaCardMessageId: event.messageId,
        });
      } catch (err) {
        attachErr = err instanceof Error ? err.message : String(err);
        log.error(`control:new bindingStore.attach failed: ${attachErr}`);
      }
    }

    exitControl(botContextId, event.senderId);
    try {
      await im.updateInteractiveCard(
        event.messageId,
        cards.buildResolvedCard(
          attachErr
            ? ui.cards.control.attachFailed(attachErr)
            : pickRandom(ui.cards.control.newSessionWelcomePrompts)(displayName),
        ),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`control:new card patch failed (non-fatal): ${msg}`);
    }
  }

  async function handleControlThreadExit(im: ChannelIM, event: IMCardActionEvent): Promise<void> {
    const botContextId = String(event.payload.botAppId ?? '');
    const scopeKey = event.scopeKey;
    if (!botContextId || !scopeKey || !threadUi) {
      log.warn('control:thread-exit missing botAppId/scopeKey — ignoring');
      return;
    }
    log.info(`control:thread-exit scope=${scopeKey} sender=...${event.senderId.slice(-8)}`);
    let exitedSessionId: string | null = null;
    try {
      const r = await executeDetach(
        { channel, botContextId, userId: event.senderId, scopeKey },
        `${channel}-slash`,
      );
      exitedSessionId = r.targetSessionId;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`control:thread-exit executeDetach threw: ${msg}`);
    }
    let exitedTitle: string | null = null;
    if (exitedSessionId) {
      try {
        exitedTitle = await readSessionTitle(exitedSessionId);
      } catch {
      }
    }
    try {
      const card = threadUi.takeoverExited(exitedTitle);
      await im.updateInteractiveCard(event.messageId, {
        ...card,
        buttons: [startControlButton(botContextId)],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`control:thread-exit card patch failed (non-fatal): ${msg}`);
    }
  }

  async function handleControlStart(im: ChannelIM, event: IMCardActionEvent): Promise<void> {
    const botContextId = String(event.payload.botAppId ?? '');
    if (!botContextId || !threadUi) {
      log.warn('control:start missing botAppId — ignoring');
      return;
    }
    log.info(`control:start (sender=...${event.senderId.slice(-8)})`);
    await startThreadControlFlow(im, adapter, cards, {
      botContextId,
      userId: event.senderId,
    });
  }

  async function patchProjectCard(im: ChannelIM, messageId: string, label: string): Promise<void> {
    try {
      await im.updateInteractiveCard(messageId, cards.buildResolvedCard(label));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`project card patch failed (non-fatal): ${msg}`);
    }
  }

  async function handleProjectSwitch(
    im: ChannelIM,
    event: IMCardActionEvent,
    kind: 'project' | 'dialogue',
  ): Promise<void> {
    const projectUi = adapter.ui.cards.project;
    if (!projectUi) return;
    const botContextId = String(event.payload.botAppId ?? '');
    if (!botContextId) {
      log.warn('project switch missing botAppId — ignoring');
      return;
    }
    const attached = bindingStore.get({
      channel,
      botContextId,
      userId: event.senderId,
    });
    if (attached) {
      await patchProjectCard(im, event.messageId, projectUi.attachedUnsupported);
      return;
    }
    if (turnRunner.companionBotIdFor?.(botContextId)) {
      await patchProjectCard(
        im,
        event.messageId,
        adapter.ui.slash.companionManagedCommand ?? companionManagedCommandFallback(),
      );
      return;
    }

    let workingDir: string;
    let displayName: string;
    let workspaceKind: 'project' | 'dialogue';
    if (kind === 'project') {
      const token = String(event.payload.projectToken ?? '');
      const picked = token
        ? (await listProjectsForControl({ projectsOnly: true, all: true })).find(
            (project) => projectToken(project.workingDir) === token,
          )
        : undefined;
      workingDir = picked?.workingDir ?? (token ? '' : String(event.payload.workingDir ?? ''));
      displayName = picked?.displayName ?? String(event.payload.displayName ?? workingDir);
      workspaceKind = 'project';
      if (token && !picked) {
        await patchProjectCard(im, event.messageId, projectUi.switchFailed(displayName));
        return;
      }
      if (!workingDir) {
        log.warn('project:pick missing workingDir — ignoring');
        return;
      }
      if (await isControlProjectRemoved(workingDir)) {
        await patchProjectCard(im, event.messageId, projectUi.switchFailed(displayName));
        return;
      }
      let isDirectory = false;
      try {
        isDirectory = fs.statSync(workingDir).isDirectory();
      } catch {
        isDirectory = false;
      }
      if (!isDirectory) {
        await patchProjectCard(im, event.messageId, projectUi.switchFailed(displayName));
        return;
      }
    } else {
      workingDir = adapter.sessions.ensureWorkingDir(botContextId);
      displayName = projectUi.dialogueName;
      workspaceKind = 'dialogue';
    }

    const target = await turnRunner.resolveRouteTarget(botContextId, event.senderId);
    if (!target) {
      await patchProjectCard(im, event.messageId, projectUi.switchFailed(displayName));
      return;
    }
    log.info(
      `project switch session=...${target.row.id.slice(-8)} kind=${workspaceKind} sender=...${event.senderId.slice(-8)}`,
    );
    await switchSessionWorkingDir(target.row.id, workingDir, workspaceKind);
    await turnRunner.disposeOneSession(target.row.id);
    await patchProjectCard(
      im,
      event.messageId,
      kind === 'project' ? projectUi.resolvedPick(displayName) : projectUi.resolvedDialogue,
    );
  }

  async function handleControlExit(im: ChannelIM, event: IMCardActionEvent): Promise<void> {
    const botContextId = String(event.payload.botAppId ?? '');
    if (!botContextId) {
      log.warn('control:exit missing botAppId — ignoring');
      return;
    }
    log.info(`control:exit (sender=...${event.senderId.slice(-8)})`);
    exitControl(botContextId, event.senderId);
    try {
      await im.updateInteractiveCard(
        event.messageId,
        cards.buildResolvedCard(ui.cards.control.resolvedExit),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`control:exit card patch failed (non-fatal): ${msg}`);
    }
    const anchorMessageId = String(event.payload.anchorMessageId ?? '');
    if (threadScoped && threadUi && anchorMessageId) {
      try {
        await im.updateInteractiveCard(anchorMessageId, {
          body: threadUi.controlCancelled,
          buttons: [startControlButton(botContextId)],
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`control:exit anchor patch failed (non-fatal): ${msg}`);
      }
    }
  }

  async function handleAskMultiToggle(im: ChannelIM, event: IMCardActionEvent): Promise<void> {
    const requestId = String(event.payload.requestId ?? '');
    const entry = requestId ? lookupPending(requestId) : null;
    if (!entry?.askQuestions || !entry.askSelections) {
      log.warn('ask:multi without live multi ask — ignoring (resolved or timed out?)');
      return;
    }
    const qi = Number(event.payload.q);
    const oi = Number(event.payload.o);
    if (!Number.isInteger(qi) || !Number.isInteger(oi) || qi < 0 || oi < 0 || oi >= MAX_OPTIONS) {
      return;
    }
    const question = entry.askQuestions[qi];
    if (!question || !question.options?.[oi]) return;
    const selected = entry.askSelections.get(qi) ?? new Set<number>();
    if (question.multiSelect) {
      if (selected.has(oi)) selected.delete(oi);
      else selected.add(oi);
    } else {
      selected.clear();
      selected.add(oi);
    }
    entry.askSelections.set(qi, selected);
    log.info(`ask:multi toggle q=${qi} o=${oi} multiSelect=${question.multiSelect === true}`);
    const questions = entry.askQuestions;
    const selections = entry.askSelections;
    await enqueueAskCardPatch(requestId, async () => {
      if (!lookupPending(requestId)) return;
      try {
        await im.updateInteractiveCard(
          event.messageId,
          cards.buildAskMultiCard({ requestId, questions, selections }),
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`ask:multi card patch failed (non-fatal): ${msg}`);
      }
    });
  }

  function decisionFromPress(event: IMCardActionEvent): InteractionDecision | null {
    const p = event.payload;
    const requestId = String(p.requestId ?? '');
    switch (event.buttonId) {
      case 'permission:allow:once':
        return buildPermissionAllowOnceDecision();
      case 'permission:allow:always': {
        const entry = requestId ? lookupPending(requestId) : null;
        const request = entry?.permissionRequest;
        if (!request) {
          return buildPermissionAllowOnceDecision();
        }
        return buildPermissionAllowAlwaysDecision(request);
      }
      case 'permission:deny':
        return buildPermissionDenyDecision(PERMISSION_USER_DENIED_REASON);
      case 'plan:approve':
        return buildPlanApproveDecision();
      case 'plan:reject':
        return buildPlanDenyDecision(PLAN_USER_REJECTED_REASON);
      case 'ask:pick':
      case 'ask:noop': {
        const qKey = String(p.questionText ?? p.questionHeader ?? 'q');
        const label = String(p.optionLabel ?? '');
        return buildAskAnswerDecision(qKey, label);
      }
      case 'ask:multi-submit': {
        const requestId = String(p.requestId ?? '');
        const entry = requestId ? lookupPending(requestId) : null;
        if (!entry?.askQuestions || !entry.askSelections) {
          return buildAskNoAnswerDecision();
        }
        const answers: Record<string, string> = {};
        entry.askQuestions.forEach((question, qi) => {
          const selected = entry.askSelections!.get(qi);
          if (!selected || selected.size === 0) return;
          const labels = [...selected]
            .filter((oi) => oi < MAX_OPTIONS && question.options?.[oi] != null)
            .sort((a, b) => a - b)
            .map((oi) => question.options![oi]!.label);
          if (labels.length > 0) {
            answers[question.question] = encodeAskOptionAnswers(
              question.multiSelect === true,
              labels,
            );
          }
        });
        return buildAskAnswersDecision(answers);
      }
      default:
        return null;
    }
  }

  function describeDecision(d: InteractionDecision): string {
    switch (d.kind) {
      case 'permission':
        if (d.behavior === 'deny') return ui.cards.permission.resolvedDeny;
        return isAlwaysAllowPermissionDecision(d)
          ? ui.cards.permission.resolvedAllowAlways
          : ui.cards.permission.resolvedAllowOnce;
      case 'plan_review':
        return d.behavior === 'allow'
          ? ui.cards.plan.resolvedApproved
          : ui.cards.plan.resolvedRejected;
      case 'ask_user_question': {
        const joined = formatAskAnswersForDisplay(d.answers);
        return joined ? ui.cards.ask.resolved(joined) : imText('imBot.text.shared.card.askResolvedContinue');
      }
    }
  }

  const pickerActions = new Map([
    ['control:pick', handleControlPick],
    ['control:back', handleControlBack],
    ['control:session-pick', handleControlSessionPick],
    ['control:new', handleControlNewSession],
    ['control:exit', handleControlExit],
  ]);

  return function attachCardActionHandler(im: ChannelIM): () => void {
    const handle = async (event: IMCardActionEvent) => {
      const accountGeneration = captureImAccountGeneration();
      if (accountGeneration === null) {
        log.info(`drop card action after account boundary closed channel=${channel}`);
        return;
      }
      try {
        await runInImAccountGeneration(accountGeneration, async () => {
          log.info(
            `card action sender=...${event.senderId.slice(-8)} button=${event.buttonId} payload=${JSON.stringify(event.payload).slice(0, 200)}`,
          );

          if (
            (event.buttonId.startsWith('control:') || event.buttonId.startsWith('project:')) &&
            adapter.blocksLocalTaskAccess?.(event.senderId)
          ) {
            log.warn(`ignored local-task card action in public conversation button=${event.buttonId}`);
            return;
          }

          if (event.buttonId === 'model:pick') {
            await handleModelPick(im, event);
            return;
          }

          if (
            event.buttonId === 'permmode:pick'
            || event.buttonId === 'permmode:confirm-full-access'
          ) {
            await handlePermissionModePick(im, event);
            return;
          }
          if (event.buttonId === 'permmode:cancel-full-access') {
            await handlePermissionModeCancel(im, event);
            return;
          }
          if (event.buttonId === 'permissionMode:fix-auto') {
            await handlePermissionModeFixToAuto(im, event);
            return;
          }

          if (event.buttonId === 'ask:multi') {
            await handleAskMultiToggle(im, event);
            return;
          }

          const pickerAction = pickerActions.get(event.buttonId);
          if (pickerAction) {
            const botId = String(event.payload.botAppId ?? '');
            const picker = channel === 'feishu' ? getDirectPicker(botId, event.senderId) : undefined;
            const stale = picker
              ? picker.messageId !== event.messageId || picker.chatId !== event.chatId
              : isGroupCardWithLostLane(event);
            if (stale) {
              await rejectStaleGroupCard(im, event, event.buttonId);
              return;
            }
            if (picker?.finishing) return;
            const terminal = event.buttonId !== 'control:pick' && event.buttonId !== 'control:back';
            if (picker && terminal) picker.finishing = true;
            try {
              await pickerAction(im, event);
            } finally {
              if (picker && terminal && getDirectPicker(botId, event.senderId) === picker) {
                exitControl(botId, event.senderId);
              }
            }
            return;
          }
          if (event.buttonId === 'control:thread-exit') {
            await handleControlThreadExit(im, event);
            return;
          }
          if (event.buttonId === 'control:start') {
            await handleControlStart(im, event);
            return;
          }

          if (event.buttonId === 'project:pick') {
            await handleProjectSwitch(im, event, 'project');
            return;
          }
          if (event.buttonId === 'project:dialogue') {
            await handleProjectSwitch(im, event, 'dialogue');
            return;
          }
          if (event.buttonId === 'project:cancel') {
            const projectUi = adapter.ui.cards.project;
            if (projectUi) {
              await patchProjectCard(im, event.messageId, projectUi.resolvedCancel);
            }
            return;
          }

          const decision = decisionFromPress(event);
          if (!decision) {
            log.warn(`unknown buttonId=${event.buttonId} — ignoring`);
            return;
          }

          const requestId = String(event.payload.requestId ?? '');
          if (!requestId) {
            log.warn('no requestId in payload — ignoring');
            return;
          }

          const resolved = resolvePending(requestId, decision, event);
          if (!resolved) {
            log.warn(
              `no pending interaction for requestId=...${requestId.slice(-8)} (already resolved? user double-tapped?)`,
            );
            return;
          }

          const resolvedLabel = describeDecision(decision);
          if (resolved.shared) return;
          const spec = resolved.permissionCard
            ? cards.buildResolvedPermissionCard(resolved.permissionCard, resolvedLabel)
            : cards.buildResolvedCard(resolvedLabel);
          const patchResolved = async () => {
            try {
              await im.updateInteractiveCard(event.messageId, spec);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              log.warn(`updateInteractiveCard failed (non-fatal): ${msg}`);
            }
          };
          if (event.buttonId === 'ask:multi-submit') {
            await enqueueAskCardPatch(requestId, patchResolved);
          } else {
            await patchResolved();
          }
        });
      } catch (err) {
        if (isImAccountScopeClosedError(err)) {
          log.info(`drop card action from stale account generation channel=${channel}`);
          return;
        }
        throw err;
      }
    };
    const runInbound = inbound ?? runtime.runInbound;
    return im.onCardAction(event => runInbound
      ? runInbound(channel, () => handle(event))
      : handle(event));
  };
}
