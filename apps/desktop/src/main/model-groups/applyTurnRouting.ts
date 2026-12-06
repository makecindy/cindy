import type { SessionModelChoiceCommit, StoredSessionModelChoice } from '../localDb/sessionModelChoice.js';
/**
 * 任务中间持续托管发前执行器(纯 Node，Desktop 与 Node Host 共用)。
 *
 * 组合 `evaluateModelGroupBeforeSend` 与宿主的同引擎/跨引擎/跨位置切换入口：
 * - 在发送锁内执行，不阻断正常发送(任何异常降级记录日志并沿用当前来源)；
 * - 切源成功后原子更新 `model-group-session-bindings.json` 并写入换源说明卡；
 * - 共享任务在宿主上下文下以 owner 权执行，不暴露宿主私密信息给访客。
 */
import { randomUUID } from 'node:crypto';
import { formatUnavailableModelGroup } from '@cindy/maker-shared/error-redaction';
import type { EngineKind } from '@cindy/maker-core';
import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import { dbToMakerEngineKind, makerToDbEngineKind } from '../../shared/agentKindConversion.js';
import {
  isExpandedModelGroupId,
  modelGroupCandidateKey,
  type ModelGroupResolveRequest,
  type ModelGroupResolveResult,
  type ModelGroupAgentKind,
  type ModelGroupRouteNote,
  type ModelGroupSelection,
} from '../../shared/modelGroups.js';
import { createLogger } from '../logger.js';
import type { SessionRuntimeRouteChangeAttribution } from '../maker-ipc/sessionRuntimeControl.js';
import { bindModelGroupSession, isModelGroupSessionDetachedForDispatch, readModelGroupBindingForDispatch, targetMatchesPickedKey } from './sessionBindings.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type {
  ModelGroupTurnContext,
  ModelGroupTurnCurrentRoute,
  ModelGroupTurnDecision,
  ModelGroupTurnDecisionSwitch,
} from './turnRouting.js';

const log = createLogger('model-groups:turn-routing');

/** 检测发送消息正文或待持久化附件信封中是否包含图片输入。 */
export function messageContainsImage(message: unknown, persistUserMessageContent?: unknown): boolean {
  if (message && typeof message === 'object') {
    const content = (message as { content?: unknown }).content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'image') {
          return true;
        }
      }
    }
  }
  if (typeof persistUserMessageContent === 'string' && persistUserMessageContent.startsWith('{')) {
    try {
      const parsed = JSON.parse(persistUserMessageContent) as {
        images?: unknown[];
        files?: Array<{ category?: unknown }>;
      };
      if (Array.isArray(parsed.images) && parsed.images.length > 0) return true;
      if (Array.isArray(parsed.files) && parsed.files.some((f) => f?.category === 'image')) return true;
    } catch {
      // 普通文本消息恰好以 `{` 开头，按无图片处理。
    }
  }
  return false;
}

export interface RunModelGroupBeforeSendSessionRow {
  source?: string | null;
  agentKind?: string | null;
  providerId?: string | null;
  model?: string | null;
  effort?: string | null;
  fastMode?: boolean | 'ultrafast' | null;
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
  sdkSessionId?: string | null;
  lastTurnEndedAt?: number | null;
  contextTokens?: number | null;
  scheduledModelBaseline?: string | null;
  permissionMode?: string | null;
}

export interface RunModelGroupBeforeSendPorts {
  readSession(sessionId: string): Promise<RunModelGroupBeforeSendSessionRow | null>;
  /** 伙伴会话尚无会话级覆盖绑定时，可返回伙伴 profile 主槽配置的 modelGroup。 */
  readBotProfileModelGroup?(sessionId: string): Promise<ModelGroupSelection | null>;
  readTaskAccount?(sessionId: string, providerId: string): string | undefined;
  evaluateTurnRouting(
    sessionId: string,
    current: ModelGroupTurnCurrentRoute,
    turn: ModelGroupTurnContext,
  ): Promise<ModelGroupTurnDecision>;
  readDeferredChoice?(sessionId: string): Promise<StoredSessionModelChoice | null>;
  clearDeferredChoice?(sessionId: string, expected: string): Promise<boolean>;
  restoreScheduledBaseline?(sessionId: string): Promise<void>;
  /**
   * Retire an un-restored scheduled_model_baseline after pre-send smart routing has
   * switched a non-scheduled turn onto another available candidate in the bound route.
   */
  retireScheduledBaseline?(
    sessionId: string,
    expectedBaseline: string,
    target: {
      agentKind: ModelGroupAgentKind;
      providerId: string;
      model: string;
      agentDeviceId: string | null;
    },
  ): Promise<boolean>;
  commitUnchangedDeferredChoice?(sessionId: string, commit: SessionModelChoiceCommit): Promise<void>;
  settleAppliedChoice?(sessionId: string): Promise<void>;
  resolveDeferredSelection?(request: ModelGroupResolveRequest): Promise<ModelGroupResolveResult>;
  commitDeferredSelection?(decisionId: string): void;
  applySameEngineRoute(params: {
    modelChoiceCommit?: SessionModelChoiceCommit;
    sessionId: string;
    model: string;
    providerId: string;
    effort: string | null;
    fastMode: boolean | 'ultrafast';
    effortExplicit?: boolean;
    fastExplicit?: boolean;
    routeChangeAttribution: Required<SessionRuntimeRouteChangeAttribution>;
  }): Promise<{
    deferred?: boolean;
    superseded?: boolean;
    persistedRoute?: boolean;
    effectiveModelId?: string;
    effectiveProviderId?: string | null;
    contextWindowConfirmationRequired?: number;
  }>;
  performCrossSwitch(params: {
    modelChoiceCommit?: SessionModelChoiceCommit;
    sessionId: string;
    targetAgentKind: EngineKind;
    agentDeviceId: string | null;
    model: string;
    providerId: string;
    effort?: string;
    fastMode?: boolean | 'ultrafast';
    skipBootstrap: boolean;
    routeChangeAttribution: Required<SessionRuntimeRouteChangeAttribution>;
    /** 目标是本机某个账号槽位(智能路由按账号拆开的来源)：切换提交后把任务改绑到它。 */
    accountId?: string;
    /** 同一供应商内换账号：引擎、模型、位置不变也要关闭旧原生会话重新交接(原生历史属于原账号)。 */
    accountChanges?: boolean;
    /** Local switch commit point, before a fresh engine can read the route binding. */
    commitLocalRoute?(): void;
  }): Promise<{ switched: boolean }>;
  /** 同引擎原地换模型前固定本机来源：记下选中的账号槽位(不改绑已在别的账号上的任务)，解除同供应商旧电脑组的二次选路。 */
  pinLocalSource?(sessionId: string, route: { providerId: string; accountId?: string }): Promise<void> | void;
  writeSwitchNote?(sessionId: string, note: ModelGroupRouteNote, clientId: string): Promise<void>;
  describeCause?(cause: ModelGroupTurnDecisionSwitch['cause']): string;
  runAsOwner?<T>(work: () => Promise<T>): Promise<T>;
}

const DEFAULT_CAUSE_LABELS: Record<ModelGroupTurnDecisionSwitch['cause'], string> = {
  'preflight-unavailable': 'Current source unavailable before send',
  'image-input': 'Switched to a vision-capable source for images',
  'cache-expired': 'Re-evaluated after prompt cache expired',
};

function asModelGroupAgentKind(value: string | null | undefined): ModelGroupAgentKind | null {
  if (value === 'cc' || value === 'claude-code') return 'cc';
  if (value === 'codex' || value === 'pi' || value === 'acp') return value;
  return null;
}

export async function runModelGroupBeforeSend(
  ports: RunModelGroupBeforeSendPorts,
  sessionId: string,
  options: {
    hasImages?: boolean;
    autoResume?: boolean;
    bootstrapAfterSwitch?: boolean;
    scheduled?: boolean;
    /** 会话本身无绑定且未被主动解除托管时，用作兜底的路由选择（如绑定自动化的 modelGroup）。 */
    fallbackSelection?: ModelGroupSelection;
    /** 调用方已确认当前路线准入失败（如远端设备离线），强制按不可用触发选源恢复。 */
    forceCurrentUnavailable?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<{ switched: boolean; decision?: ModelGroupTurnDecisionSwitch }> {
  if (options.signal?.aborted) return { switched: false };

  let applyingDeferredChoice = false;
  const execute = async (): Promise<{ switched: boolean; decision?: ModelGroupTurnDecisionSwitch }> => {
    const row = await ports.readSession(sessionId);
    const binding = ports.resolveDeferredSelection || (options.forceCurrentUnavailable && row?.scheduledModelBaseline)
      ? await readModelGroupBindingForDispatch(sessionId) : null;
    const stored = ports.resolveDeferredSelection ? await ports.readDeferredChoice?.(sessionId) : null;
    const deferred = stored?.choice.kind === 'route' ? stored.choice : undefined;
    applyingDeferredChoice = !!stored;
    // Scheduled runs with an active temporary model override must not be re-routed.
    if (row?.scheduledModelBaseline && options.scheduled && !options.forceCurrentUnavailable) {
      applyingDeferredChoice = false;
      return { switched: false };
    }
    if (stored?.choice.kind === 'manual') {
      throwIpcError('HARNESS_SWITCH_NOT_READY', 'Model selection changed; retry with the latest selection');
    }
    if (stored?.choice.kind === 'applied') {
      await ports.settleAppliedChoice?.(sessionId);
      applyingDeferredChoice = false;
      if (row?.scheduledModelBaseline) return { switched: false };
    }
    if (!row || ((!row.model || !row.providerId) && !applyingDeferredChoice)) return { switched: false };
    const agentKind = asModelGroupAgentKind(row.agentKind);
    if (!agentKind) return { switched: false };

    // On a non-scheduled send, restoreBeforeSend has already run. If scheduledModelBaseline
    // is still present (e.g. its remote computer is offline), evaluate the task's bound smart
    // route against that baseline instead of bailing out onto the temporary scheduled model.
    const savedScheduledBaseline = !deferred && row.scheduledModelBaseline
      ? parseScheduledModelBaseline(row.scheduledModelBaseline)
      : null;
    if (!deferred && row.scheduledModelBaseline && (!savedScheduledBaseline || savedScheduledBaseline.pendingBotProfileVersion)) {
      return { switched: false };
    }
    const recoveringScheduledBaseline = savedScheduledBaseline !== null;

    const detached = await isModelGroupSessionDetachedForDispatch(sessionId);
    const baselineSelection = options.forceCurrentUnavailable && savedScheduledBaseline && binding
      && targetMatchesPickedKey(binding.pickedKey, {
        ...savedScheduledBaseline,
        agentDeviceId: savedScheduledBaseline.agentDeviceId === undefined ? row.agentDeviceId : savedScheduledBaseline.agentDeviceId,
      }) ? binding.selection : null;
    const overrideSelection = detached ? null : baselineSelection ?? (
      row.source === 'bot' ? await ports.readBotProfileModelGroup?.(sessionId).catch(() => null) : null
    ) ?? options.fallbackSelection ?? null;

    const current: ModelGroupTurnCurrentRoute = {
      source: row.source,
      agentKind,
      providerId: row.providerId ?? '',
      model: row.model ?? '',
      agentDeviceId: row.agentDeviceId ?? null,
      effort: row.effort ?? null,
      fastMode: row.fastMode ?? false,
      remoteHostId: row.remoteHostId ?? null,
      sdkSessionId: row.sdkSessionId ?? null,
      lastTurnEndedAt: row.lastTurnEndedAt ?? null,
      contextTokens: row.contextTokens ?? null,
    };
    const evaluationCurrent: ModelGroupTurnCurrentRoute = recoveringScheduledBaseline && !options.forceCurrentUnavailable
      ? {
          ...current,
          agentKind: makerToDbEngineKind(savedScheduledBaseline.agentKind),
          providerId: savedScheduledBaseline.providerId ?? '',
          model: savedScheduledBaseline.model,
          agentDeviceId: savedScheduledBaseline.agentDeviceId !== undefined
            ? savedScheduledBaseline.agentDeviceId
            : (row.agentDeviceId ?? null),
          effort: savedScheduledBaseline.effort ?? null,
          fastMode: savedScheduledBaseline.agentKind === 'acp' ? false : savedScheduledBaseline.fastMode,
        }
      : current;
    let decision: ModelGroupTurnDecision;
    let decisionId: string | undefined;
    let deferredBindingOptions: { taskEffort: boolean; taskEffortLevel?: string } | undefined;
    if (deferred && stored && ports.resolveDeferredSelection) {
      const explicitDeferredTaskEffort = deferred.options.taskEffort === true && !!deferred.options.effort;
      const keepTaskEffort = !deferred.options.effort && !explicitDeferredTaskEffort
        && binding?.taskEffort && binding.selection.type === deferred.selection.type
        && binding.selection.id === deferred.selection.id && binding.selection.deviceId === deferred.selection.deviceId
        && deferred.options.taskEffort !== undefined;
      const effectiveDeferredEffort = explicitDeferredTaskEffort
        ? deferred.options.effort
        : keepTaskEffort
          ? (binding?.taskEffortLevel ?? current.effort ?? undefined)
          : deferred.options.effort;
      const useTaskEffort = explicitDeferredTaskEffort || !!keepTaskEffort;
      deferredBindingOptions = useTaskEffort
        ? { taskEffort: true, ...(effectiveDeferredEffort ? { taskEffortLevel: effectiveDeferredEffort } : {}) }
        : { taskEffort: false };
      const resolved = await ports.resolveDeferredSelection({
        selection: deferred.selection,
        ...(row.remoteHostId ? { sshHostId: row.remoteHostId } : {}),
        ...(deferred.options.location ? { location: deferred.options.location } : {}),
        context: {
          effort: effectiveDeferredEffort,
          ...(useTaskEffort ? { taskEffort: true } : {}),
          fastMode: deferred.options.fastMode || undefined,
          ...(options.hasImages ? { hasImages: true } : {}),
          ...(options.scheduled ? { scheduled: true } : {}),
        },
      });
      options.signal?.throwIfAborted();
      // Expanded model routes are rebuilt from live sources. An absent child
      // says nothing about deletion, so retain the choice and stop this send.
      if (resolved.outcome === 'missing' && !isExpandedModelGroupId(deferred.selection.id)) {
        if (!await ports.clearDeferredChoice?.(sessionId, stored.raw)) {
          throwIpcError('HARNESS_SWITCH_NOT_READY', 'Model selection changed; retry with the latest selection');
        }
        if (row.scheduledModelBaseline) {
          await ports.restoreScheduledBaseline?.(sessionId);
          if ((await ports.readSession(sessionId))?.scheduledModelBaseline) {
            throwIpcError('HARNESS_SWITCH_NOT_READY', 'The scheduled model has not been restored; retry the send');
          }
        }
        return { switched: false };
      }
      if (resolved.outcome !== 'routed') {
        const reasons = [...new Set(resolved.trace.filter(entry => entry.state === 'skipped').map(entry => entry.why))];
        throwIpcError('MODEL_SELECTION_UNAVAILABLE', formatUnavailableModelGroup(resolved.groupName, reasons));
      }
      const target = { ...resolved.route, agentDeviceId: resolved.route.agentDeviceId ?? null };
      const targetFastMode = deferred.options.fastMode === false ? false : target.fastMode;
      decisionId = resolved.decisionId;
      const currentAccountId = current.providerId ? ports.readTaskAccount?.(sessionId, current.providerId) : undefined;
      const pickedKey = modelGroupCandidateKey(resolved.route);
      const savedPermission = parseScheduledModelBaseline(row.scheduledModelBaseline)?.permissionMode;
      if (targetMatchesPickedKey(pickedKey, { ...current, accountId: currentAccountId }) &&
          (target.accountId ?? null) === (currentAccountId ?? null) &&
          (savedPermission === undefined || savedPermission === row.permissionMode) &&
          (!target.effort || target.effort === current.effort) &&
          (targetFastMode === undefined || targetFastMode === current.fastMode)) {
        await ports.commitUnchangedDeferredChoice?.(sessionId, {
          expected: stored.raw, scheduledBaseline: row.scheduledModelBaseline,
          binding: { selection: deferred.selection, pickedKey, options: deferredBindingOptions },
        });
        await ports.settleAppliedChoice?.(sessionId);
        if (decisionId) ports.commitDeferredSelection?.(decisionId);
        return { switched: false };
      }
      const crossEngine = target.agentKind !== current.agentKind ||
        (target.agentKind === 'acp' && target.providerId !== current.providerId);
      const crossLocation = target.agentDeviceId !== current.agentDeviceId;
      decision = {
        action: 'switch', cause: 'preflight-unavailable', selection: deferred.selection,
        groupName: resolved.groupName, fromLabel: current.model, toLabel: resolved.modelName, target, crossEngine, crossLocation,
        ...(target.accountId && !crossLocation && current.providerId === target.providerId &&
          target.accountId !== currentAccountId ? { crossAccount: true } : {}),
      };
    } else {
      decision = await ports.evaluateTurnRouting(sessionId, evaluationCurrent, {
        hasImages: options.hasImages === true,
        autoResume: options.autoResume === true,
        scheduled: options.scheduled === true,
        overrideSelection,
        ...(options.forceCurrentUnavailable ? { forceCurrentUnavailable: true } : {}),
      });
    }

    const applySwitchDecision = async (
      switchDecision: ModelGroupTurnDecisionSwitch,
    ): Promise<{ switched: boolean; decision?: ModelGroupTurnDecisionSwitch; stopRetry?: true }> => {
      const targetMakerAgent = dbToMakerEngineKind(switchDecision.target.agentKind);
      let committedModel = switchDecision.target.model;
      let committedProviderId = switchDecision.target.providerId;
      let switched = false;
      let stopRetry = false;
      const selectedFastMode = deferred?.options.fastMode === false ? false : switchDecision.target.fastMode;
      const fallbackFastMode = recoveringScheduledBaseline
        ? (savedScheduledBaseline.agentKind === 'acp' ? false : savedScheduledBaseline.fastMode)
        : (row.fastMode ?? false);
      const nextFastMode = switchDecision.target.agentKind === 'acp'
        ? false
        : (selectedFastMode ?? fallbackFastMode);

      // When recovering from an un-restored scheduledModelBaseline, switchDecision.crossEngine/crossLocation
      // reflect the delta from the baseline, whereas actual runtime execution must compare against the live DB row.
      const rowAccountId = recoveringScheduledBaseline && row.providerId
        ? ports.readTaskAccount?.(sessionId, row.providerId)
        : undefined;
      const effectiveCrossEngine = recoveringScheduledBaseline
        ? (switchDecision.target.agentKind !== agentKind
          || (switchDecision.target.agentKind === 'acp' && switchDecision.target.providerId !== (row.providerId ?? '')))
        : switchDecision.crossEngine;
      const effectiveCrossLocation = recoveringScheduledBaseline
        ? ((switchDecision.target.agentDeviceId ?? null) !== (row.agentDeviceId ?? null))
        : switchDecision.crossLocation;
      const effectiveCrossAccount = recoveringScheduledBaseline
        ? (!effectiveCrossLocation && switchDecision.target.providerId === (row.providerId ?? '')
          && (switchDecision.target.accountId ?? null) !== (rowAccountId ?? null)
          && Boolean(switchDecision.target.accountId || rowAccountId))
        : switchDecision.crossAccount === true;
      const useCrossPath = effectiveCrossEngine || effectiveCrossLocation || effectiveCrossAccount || switchDecision.requiresHandoffForWindow === true;
      const modelChoiceCommit = deferred && stored ? {
        expected: stored.raw, scheduledBaseline: row.scheduledModelBaseline,
        binding: { selection: switchDecision.selection, pickedKey: modelGroupCandidateKey(switchDecision.target), options: deferredBindingOptions },
      } : undefined;
      const choiceOptions = modelChoiceCommit ? { modelChoiceCommit } : {};
      const routeChangeAttribution: Required<SessionRuntimeRouteChangeAttribution> = modelChoiceCommit
        ? { by: 'user', reason: 'explicit' }
        : { by: 'model-group', reason: switchDecision.cause };
      let routeCommitted = false;
      const commitRoute = () => {
        if (routeCommitted || modelChoiceCommit) return;
        routeCommitted = bindModelGroupSession(
          sessionId,
          switchDecision.selection,
          modelGroupCandidateKey({
            agentKind: makerToDbEngineKind(targetMakerAgent),
            providerId: committedProviderId,
            model: committedModel,
            agentDeviceId: switchDecision.target.agentDeviceId || undefined,
            accountId: switchDecision.target.accountId,
          }),
        );
      };
      const localRoute = switchDecision.target.agentDeviceId ? {} : {
        ...(switchDecision.target.accountId ? { accountId: switchDecision.target.accountId } : {}),
        ...(effectiveCrossAccount ? { accountChanges: true } : {}),
        ...(!modelChoiceCommit ? { commitLocalRoute: commitRoute } : {}),
      };
      const fallbackEffort = recoveringScheduledBaseline
        ? (savedScheduledBaseline.effort ?? row.effort ?? null)
        : (row.effort ?? null);
      const nextEffort = switchDecision.target.effort ?? fallbackEffort;
      const crossEffort = recoveringScheduledBaseline ? nextEffort ?? undefined : switchDecision.target.effort;
      const crossFastMode = recoveringScheduledBaseline || switchDecision.target.agentKind === 'acp'
        ? nextFastMode
        : selectedFastMode;
      if (!useCrossPath) {
        if (!switchDecision.target.agentDeviceId && ports.pinLocalSource) {
          await ports.pinLocalSource(sessionId, {
            providerId: switchDecision.target.providerId,
            ...(switchDecision.target.accountId ? { accountId: switchDecision.target.accountId } : {}),
          });
        }
        const sameRes = await ports.applySameEngineRoute({
          ...choiceOptions,
          sessionId,
          model: switchDecision.target.model,
          providerId: switchDecision.target.providerId,
          effort: nextEffort,
          fastMode: nextFastMode,
          effortExplicit: Boolean(switchDecision.target.effort),
          fastExplicit: selectedFastMode !== undefined,
          routeChangeAttribution,
        });
        if (sameRes.contextWindowConfirmationRequired) {
          // 触发窗口缩容确认时自动升级为有界交接，避免阻塞任务发送。
          const crossRes = await ports.performCrossSwitch({
            ...choiceOptions,
            sessionId,
            targetAgentKind: targetMakerAgent,
            agentDeviceId: switchDecision.target.agentDeviceId,
            model: switchDecision.target.model,
            providerId: switchDecision.target.providerId,
            effort: crossEffort,
            fastMode: crossFastMode,
            skipBootstrap: !options.bootstrapAfterSwitch,
            routeChangeAttribution,
            ...localRoute,
          });
          switched = crossRes.switched;
        } else if (sameRes.deferred || sameRes.superseded) {
          stopRetry = true;
        } else {
          switched = true;
          committedModel = sameRes.effectiveModelId ?? committedModel;
          if (sameRes.effectiveProviderId) committedProviderId = sameRes.effectiveProviderId;
        }
      } else {
        const crossRes = await ports.performCrossSwitch({
          ...choiceOptions,
          sessionId,
          targetAgentKind: targetMakerAgent,
          agentDeviceId: switchDecision.target.agentDeviceId,
          model: switchDecision.target.model,
          providerId: switchDecision.target.providerId,
          effort: crossEffort,
          fastMode: crossFastMode,
          skipBootstrap: !options.bootstrapAfterSwitch,
          routeChangeAttribution,
          ...localRoute,
        });
        switched = crossRes.switched;
      }

      if (!switched) {
        if (applyingDeferredChoice) throwIpcError('MODEL_SELECTION_UNAVAILABLE', 'The selected route could not be applied');
        return { switched: false, ...(stopRetry ? { stopRetry: true } : {}) };
      }

      commitRoute();

      if (recoveringScheduledBaseline && row.scheduledModelBaseline) {
        await ports.retireScheduledBaseline?.(sessionId, row.scheduledModelBaseline, {
          agentKind: makerToDbEngineKind(targetMakerAgent),
          providerId: committedProviderId,
          model: committedModel,
          agentDeviceId: switchDecision.target.agentDeviceId,
        }).catch((error) => {
          log.warn('model group failed to retire scheduled baseline after switch', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }

      if (applyingDeferredChoice) {
        await ports.settleAppliedChoice?.(sessionId);
        if (decisionId) ports.commitDeferredSelection?.(decisionId);
        return { switched: true, decision: switchDecision };
      }

      if (ports.writeSwitchNote) {
        const reason = ports.describeCause?.(switchDecision.cause) ?? DEFAULT_CAUSE_LABELS[switchDecision.cause];
        const note: ModelGroupRouteNote = {
          pluginName: switchDecision.groupName,
          outcome: 'routed',
          modelName: switchDecision.toLabel,
          ...(switchDecision.target.effort ? { effort: switchDecision.target.effort } : {}),
          reason: `${switchDecision.fromLabel} → ${reason}`,
          source: 'model-group',
        };
        await ports.writeSwitchNote(sessionId, note, `model-group-turn:${sessionId}:${randomUUID()}`).catch((error) => {
          log.warn('model group mid-task switch note failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }

      log.info('model group mid-task switch applied before send', {
        sessionId,
        cause: switchDecision.cause,
        from: switchDecision.fromLabel,
        to: switchDecision.toLabel,
        crossEngine: switchDecision.crossEngine,
        crossLocation: switchDecision.crossLocation,
      });
      return { switched: true, decision: switchDecision };
    };

    if (applyingDeferredChoice) {
      if (decision.action !== 'switch' || options.signal?.aborted) {
        return { switched: false };
      }
      return applySwitchDecision(decision);
    }

    const excludedCandidateKeys = new Set<string>();
    const MAX_PRE_SEND_SWITCH_ATTEMPTS = 4;
    for (let attempt = 0; attempt < MAX_PRE_SEND_SWITCH_ATTEMPTS; attempt++) {
      if (options.signal?.aborted) return { switched: false };
      const currentDecision = attempt === 0
        ? decision
        : await ports.evaluateTurnRouting(sessionId, evaluationCurrent, {
            hasImages: options.hasImages === true,
            autoResume: options.autoResume === true,
            scheduled: options.scheduled === true,
            overrideSelection,
            excludedCandidateKeys,
            ...(options.forceCurrentUnavailable ? { forceCurrentUnavailable: true } : {}),
          });
      if (currentDecision.action !== 'switch' || options.signal?.aborted) {
        return { switched: false };
      }
      const canRetryNextCandidate =
        currentDecision.cause === 'preflight-unavailable' || currentDecision.cause === 'image-input';
      try {
        const applied = await applySwitchDecision(currentDecision);
        if (applied.stopRetry) return { switched: false };
        if (applied.switched || !canRetryNextCandidate) return applied;
      } catch (error) {
        if (!canRetryNextCandidate) throw error;
        log.warn('model group pre-send switch candidate failed; trying next candidate', {
          sessionId,
          cause: currentDecision.cause,
          target: currentDecision.toLabel,
          attempt: attempt + 1,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      const failedKey = modelGroupCandidateKey(currentDecision.target);
      if (excludedCandidateKeys.has(failedKey)) return { switched: false };
      excludedCandidateKeys.add(failedKey);
    }
    return { switched: false };
  };

  try {
    return ports.runAsOwner ? await ports.runAsOwner(execute) : await execute();
  } catch (error) {
    if (applyingDeferredChoice) throw error;
    log.warn('model group pre-send evaluation skipped after error', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { switched: false };
  }
}
