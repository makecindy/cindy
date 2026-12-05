import { withRehydrateCloseSuppressed } from '../maker-host/rehydrateCloseSuppression.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { AgentKind, Effort, EngineKind } from '@cindy/maker-core';
import { hasBuiltinAgentKind } from '../maker-host/engineKind.js';

import {
  getSessionProvider,
  hasSessionProvider,
  normalizeSessionProviderId,
  setSessionProvider,
} from '../maker-host/session-provider-store.js';
import {
  noteExplicitSubscriptionSourceSelection,
  readExplicitSubscriptionSourceSelection,
  restoreExplicitSubscriptionSourceSelection,
} from '../subscription-accounts/sourceSelection.js';
// type-only import:编译期擦除,不会把 codex-proxy-host 的运行时依赖拖进本模块/单测。
import type { CodexProxyAuthInjection } from '../maker-host/codex-proxy-host.desktop.js';
import {
  CredentialModeSwitchBusyError,
  isCredentialModeSwitchBusyError,
  isLocalSessionBusy,
  prepareLocalSessionCredentialModeSwitch,
  shouldCloseSessionForCredentialSwitch,
} from '../maker-host/codex-credential-switch.js';
import type { PendingCredentialSwitch, PendingCredentialSwitchTarget } from './pendingCredentialSwitch.js';

interface RuntimeSetModelSession {
  appliedClaudeToolSearch?: string;
  agentKind: EngineKind;
  remoteHostId?: string | null;
  codexProxyActive?: boolean | null;
  codexThreadModelProviderId?: string | null;
  codexCindyRemoteCompactionCompatible?: boolean | null;
  model: string;
  setModel: (
    model: string,
    opts?: { providerId?: string | null; effort?: Effort; contextWindowBudget?: number | null; thinkingEnabled?: boolean },
  ) => Promise<void>;
  requiresModelSwitchRebuild?: (
    model: string,
    opts?: { providerId?: string | null },
  ) => boolean | Promise<boolean>;
  previewModelSwitch?: (
    model: string,
    opts?: { providerId?: string | null; contextWindowBudget?: number | null },
  ) => Promise<{
    action: 'hot' | 'refresh' | 'rebuild' | 'unavailable';
    targetContextWindow: number | null;
    windowVerified: boolean;
    reason?: string;
    modelNotOffered?: true;
  } | undefined>;
}

interface RuntimeSetModelActiveSession {
  id: string;
  agentKind: EngineKind;
  remoteHostId?: string | null;
  isTurnRunning?: () => boolean;
}

export interface RuntimeSetModelMaker {
  getSession: (sessionId: string) => RuntimeSetModelSession | undefined;
  listActiveSessions: () => RuntimeSetModelActiveSession[];
  closeSession: (sessionId: string, reason?: 'runtime-refresh') => Promise<void>;
}

interface RuntimeSetModelLogger {
  debug: (message: string, meta?: Record<string, unknown>) => void;
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn?: (message: string, meta?: Record<string, unknown>) => void;
}

export interface ApplyRuntimeSetModelChangeInput {
  maker: RuntimeSetModelMaker;
  sessionId: string;
  model: string;
  providerId?: string | null;
  effort?: Effort;
  /**
   * Pi-only:目标模型的思考开关意图(renderer 的 providerModelMemory 记忆，缺省开)。
   * Pi 的 set_model 不会重置 thinking level，不收敛就会让上一个模型的 off/旧档位
   * 漂移给新模型(实报：切模后模型把推理写进正文)。非 Pi 引擎忽略。
   */
  thinkingEnabled?: boolean;
  /**
   * Orca Worker 的 live model/provider 属于执行单元身份，不能热切。即使凭证
   * 形态相同，也必须沿用 credential-switch 的 idle close / busy defer 边界。
   */
  forceSessionRebuild?: boolean;
  /**
   * 任务级工作上下文预算：host 已按**目标路由**重新收敛（含目录上限与模型级上限）。
   * 只在会话已有显式预算且目标路由变化时下发；缺席 = 引擎保持当前预算。
   */
  contextWindowBudget?: number | null;
  /** Re-evaluate the current Pi descriptor, including immutable spawn inputs. */
  refreshPiConfiguration?: boolean;
  /** Fail closed before an otherwise-required runtime replacement mutates route state. */
  assertSessionCloseSupported?: () => void;
  /** Called after async preflight, immediately before the first setting side effect. */
  admit?: () => void;
  /** Host authorization refreshed after async route preparation, before admission. */
  beforeMutation?: () => Promise<void>;
  isSessionInTurn?: (sessionId: string) => boolean;
  /**
   * 会话自己正在跑 turn 时的延迟生效登记(PendingCredentialSwitchService.register)。
   * 未注入时退回旧 fail-closed 行为(抛 busy)——只有 register.ts 主链路注入。
   */
  registerPendingCredentialSwitch?: (
    sessionId: string,
    target: PendingCredentialSwitchTarget,
  ) => void | Promise<void>;
  /** A configured route stays in the send-time selection registry when busy. */
  deferBusyCredentialSwitch?: boolean;
  deferredSelection?: PendingCredentialSwitch['deferredSelection'];
  /**
   * 「无需切换」分支清掉旧 pending(后选覆盖先选)。典型场景:deferred 登记后
   * renderer 持久化失败发起回滚 set-model、用户改选回与当前进程同族的来源、或
   * model-only 变更后 pending 的目标形态与当前进程重新同族(如从折扣模型切回
   * 普通模型)—— 不清会让已被放弃的 pending 在 turn 结束时照样生效。
   */
  clearPendingCredentialSwitch?: (sessionId: string, opts?: { wake?: boolean }) => void;
  /**
   * 空闲切换分支收尾唤醒:关会话 + 写新 route 完成后恢复该会话输入队列的派发。
   * 不能依赖 clear 钩子的默认唤醒 —— 那发生在 close **之前**,drain 会趁 await
   * 窗口把队首派发到还活着的旧会话/旧凭证上(review P2 2026-07-04)。
   */
  wakeSessionInputQueue?: (sessionId: string) => void;
  /**
   * 读取该会话当前登记的 pending 目标。model-only 调用(providerId=undefined)时
   * pending.providerId 代表用户已选定、尚未生效的来源意图,必须以它为基准评估新
   * 模型是否仍需切换 —— 仍需则更新 pending 的模型,不需则取消 pending(review
   * P1 2026-07-04:折扣模型 pending 后切回普通模型,旧实现不清 pending)。
   */
  getPendingCredentialSwitch?: (
    sessionId: string,
  ) => PendingCredentialSwitchTarget | undefined;
  /**
   * 当前本地 Codex spawn 的鉴权注入形态(getCodexProxyAuthInjectionState())。
   * shouldCloseSessionForCredentialSwitch 用它解析隐式来源的凭证家族,精确判定
   * 是否跨「远端压缩身份」边界;不传时该判定按未知保守处理(倾向关会话重建)。
   */
  codexAuthInjection?: CodexProxyAuthInjection | null;
  /**
   * The host found a native writer in another local process. Closing the business
   * handle may retain that writer, so verify release or relink before publishing.
   */
  requiresCodexThreadRelink?: boolean | (() => Promise<boolean>);
  /** Closes over the captured Profile DB and atomically commits thread + full target route. */
  relinkCodexThread?: () => Promise<void>;
  /**
   * True only for a real source-selection entry (user set-model / model picker).
   * Internal refreshes may pass the current providerId (budget reconcile, catalog
   * context refresh) and must not record an explicit reselection (#14486).
   */
  explicitSubscriptionSourceSelection?: boolean;
  logger?: RuntimeSetModelLogger;
}

export type ApplyRuntimeSetModelChangeResult =
  /** 直接生效(热切 route / 或已关会话待下次发送重建)。 */
  | { status: 'applied'; persistedRoute?: true; retiredRuntime?: true }
  /** 凭证形态要换但会话自己在跑:已登记 pending,turn 结束后自动生效。 */
  | { status: 'deferred'; persistedRoute?: never };

export async function closeRejectedRuntimeAndRestoreControlStores(input: {
  closeRuntime: () => Promise<void>;
  restoreControlStores: () => void;
  reportCloseError: (error: unknown) => void;
  assertRuntimeClosed: () => void;
}): Promise<void> {
  try {
    await input.closeRuntime();
  } catch (error) {
    input.reportCloseError(error);
  } finally {
    // The old control route must match the unchanged persistent route even when
    // teardown rejects. The caller then verifies that no rejected handle remains.
    input.restoreControlStores();
  }
  input.assertRuntimeClosed();
}

export function isRemoteModelSwitchRouteChangeError(error: unknown): boolean {
  return (
    (error as { code?: unknown } | null)?.code === 'REMOTE_MODEL_SWITCH_ROUTE_CHANGE' ||
    (error instanceof Error && error.message.includes('[REMOTE_MODEL_SWITCH_ROUTE_CHANGE]'))
  );
}

/**
 * 应用本地运行时 model/provider 切换。
 *
 * provider route 写在 sess.setModel 前,因为运行时切模型可能立即读取路由；若后续
 * setModel 失败,这里负责把 route 恢复到旧值,避免 renderer 看到失败但下一轮已走新来源。
 *
 * 凭证形态切换(shouldCloseSessionForCredentialSwitch=true)语义:
 *   - 会话空闲 → 只关**本会话**(claude / codex 一致;codex 共享 host 的重启延迟到
 *     下一次发送的 getHost 仲裁,其它 codex 会话不再被一刀切 close——它们继续跑旧
 *     形态,直到各自也需要切换)。
 *   - 会话在跑 → 登记 pending(见 PendingCredentialSwitchService),turn 结束自动
 *     生效;不再拒绝丢弃用户选择(2026-07-04 实报:切换被拒未察觉,数小时后发消息
 *     才发现来源仍是旧值)。
 * 即使凭证形态可复用，Codex 跨 provider 的 route 也不能 mid-turn 改写：一个 turn
 * 可能包含多次上游请求，统一延迟到 turn 边界，避免后续工具回合误路由。
 */
export async function applyRuntimeSetModelChange(
  input: ApplyRuntimeSetModelChangeInput,
): Promise<ApplyRuntimeSetModelChangeResult> {
  const { maker, sessionId, model, providerId, effort, isSessionInTurn, logger } = input;
  const previousExplicitSourceSelection = readExplicitSubscriptionSourceSelection(sessionId);
  const registerDeferredSwitch = input.deferBusyCredentialSwitch === false
    ? undefined : input.registerPendingCredentialSwitch;
  const restorePending = async (target: PendingCredentialSwitchTarget) => {
    try {
      await input.registerPendingCredentialSwitch?.(sessionId, target);
    } catch (error) {
      logger?.warn?.('set-model: could not restore pending credential switch', {
        sessionId, error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const normalizedProviderId = normalizeSessionProviderId(providerId);
  const pluginEngineSession = maker.getSession(sessionId);
  if (pluginEngineSession && pluginEngineSession.agentKind === 'acp') {
    // Plugin engines list and switch their own models (ACP config option); there is
    // no catalog route, credential family or rebuild decision to make here.
    await pluginEngineSession.setModel(model, effort ? { effort } : undefined);
    logger?.info('runtime set-model applied to plugin engine', { sessionId, model });
    return { status: 'applied' };
  }
  const sess = pluginEngineSession && hasBuiltinAgentKind(pluginEngineSession) ? pluginEngineSession : undefined;
  const currentProviderId = getSessionProvider(sessionId);
  // model-only 调用以 pending 的 providerId 为「当前来源意图」:用户先 deferred 选了
  // 新来源、再换模型时,决策与登记都要沿用那个来源,不能回落到 store 里的旧值
  // (否则会把 pending 的来源覆盖丢)。
  const pendingTarget =
    normalizedProviderId === undefined ? input.getPendingCredentialSwitch?.(sessionId) : undefined;
  const nextProviderId =
    normalizedProviderId !== undefined
      ? normalizedProviderId
      : pendingTarget !== undefined
        ? pendingTarget.providerId
        : currentProviderId;
  const credentialModeRequiresRebuild = sess
    ? shouldCloseSessionForCredentialSwitch({
        sessionId,
        agentKind: sess.agentKind,
        remoteHostId: sess.remoteHostId,
        currentProviderId,
        nextProviderId,
        currentModel: sess.model,
        nextModel: model,
        currentCodexProxyActive: sess.codexProxyActive,
        appliedClaudeToolSearch: sess.appliedClaudeToolSearch,
        currentCodexThreadModelProviderId: sess.codexThreadModelProviderId,
        currentCodexCindyRemoteCompactionCompatible: sess.codexCindyRemoteCompactionCompatible,
        codexAuthInjection: input.codexAuthInjection,
      })
    : false;
  // Pi owns the decision about its live model directory, proxy bridge and
  // spawn-time inputs. A provider id or credential family alone cannot prove
  // that its native session needs replacement.
  const piRouteChanged = sess?.agentKind === 'pi' &&
    (sess.model !== model || currentProviderId !== nextProviderId);
  // 预算必须与下面 setModel 拿到的**同一份**目标值：外层预演决定要不要重建，而
  // switchModel 会先把预算写成新值再预演。用旧预算就会判「可热切」，内层按新预算
  // 发现保留量不匹配便抛错，宿主此时已错过重建分支 —— 首次发送必失败（Greptile P1）。
  const piPreview = piRouteChanged || (sess?.agentKind === 'pi' && input.refreshPiConfiguration === true)
    ? await sess.previewModelSwitch?.(model, {
        providerId: nextProviderId,
        ...(typeof input.contextWindowBudget === 'number'
          ? { contextWindowBudget: input.contextWindowBudget }
          : {}),
      })
    : undefined;
  if ((piRouteChanged || (sess?.agentKind === 'pi' && input.refreshPiConfiguration === true)) && !piPreview) {
    throw new Error('Pi model switch preview is unavailable; runtime selection was not changed');
  }
  if (piPreview?.action === 'unavailable') {
    if (piPreview.modelNotOffered) throwIpcError('MODEL_SELECTION_UNAVAILABLE', piPreview.reason ?? 'Select an available model');
    throw new Error(piPreview.reason ?? 'Pi target model is unavailable; runtime selection was not changed');
  }
  let requiresCodexThreadRelink = typeof input.requiresCodexThreadRelink === 'function'
    ? await input.requiresCodexThreadRelink() : input.requiresCodexThreadRelink === true;
  const modelSwitchRequiresRebuild =
    sess &&
    sess.agentKind !== 'pi' &&
    input.forceSessionRebuild !== true &&
    !credentialModeRequiresRebuild &&
    !requiresCodexThreadRelink
      ? await sess.requiresModelSwitchRebuild?.(model, { providerId: nextProviderId }) ?? false
      : false;
  const shouldCloseSession = Boolean(sess) && (
    input.forceSessionRebuild === true ||
    modelSwitchRequiresRebuild ||
    credentialModeRequiresRebuild ||
    piPreview?.action === 'rebuild'
  );
  if (shouldCloseSession && typeof input.requiresCodexThreadRelink === 'function') {
    requiresCodexThreadRelink = await input.requiresCodexThreadRelink();
  }
  if (requiresCodexThreadRelink && !input.relinkCodexThread) {
    throw new Error(`Codex provider thread relink is required for session ${sessionId}`);
  }
  let selfBusyMemo: boolean | undefined;
  const isSelfBusy = (): boolean => {
    if (selfBusyMemo !== undefined) return selfBusyMemo;
    const active = maker.listActiveSessions().find((candidate) => candidate.id === sessionId);
    selfBusyMemo = active
      ? isLocalSessionBusy(active, isSessionInTurn)
      : isSessionInTurn?.(sessionId) === true;
    return selfBusyMemo;
  };

  if (requiresCodexThreadRelink && isSelfBusy()) {
    throw new CredentialModeSwitchBusyError(
      [sessionId],
      `Cannot rebuild Codex provider thread while the session is busy: ${sessionId}`,
    );
  }

  if (!sess && requiresCodexThreadRelink) {
    if (input.beforeMutation) await input.beforeMutation();
    input.admit?.();
    await input.relinkCodexThread?.();
    if (providerId !== undefined) {
      setSessionProvider(sessionId, nextProviderId);
      if (input.explicitSubscriptionSourceSelection && nextProviderId) {
        noteExplicitSubscriptionSourceSelection(sessionId, nextProviderId);
      }
    }
    input.wakeSessionInputQueue?.(sessionId);
    return { status: 'applied', persistedRoute: true };
  }

  if (
    (sess?.agentKind === 'codex' || sess?.agentKind === 'pi') &&
    !sess.remoteHostId &&
    !shouldCloseSession &&
    currentProviderId !== nextProviderId &&
    isSelfBusy()
  ) {
    // Codex/Pi 可以复用已装配的账号路由，不代表 route 可以在 turn 中途热切。一个
    // turn 可能包含多次上游请求；立即改 provider store 会让后续工具回合带着旧
    // wire model 命中新来源，造成同 turn 跨计费，甚至因模型不受支持而 4xx。
    // 把 route/model 的生效边界固定在 turn 结束；pending 收口只关闭本 Session，
    // 当前账号保持到回合边界，不能让工具续轮命中新账号。
    if (registerDeferredSwitch) {
      if (input.beforeMutation) await input.beforeMutation();
      input.admit?.();
      await registerDeferredSwitch(sessionId, {
        model,
        providerId: nextProviderId,
        ...(input.deferredSelection ? { deferredSelection: input.deferredSelection } : {}),
      });
      logger?.info('set-model: provider route switch deferred until turn end', {
        sessionId,
        currentProviderId,
        nextProviderId,
        fromModel: sess.model,
        toModel: model,
      });
      return { status: 'deferred' };
    }
    throw new CredentialModeSwitchBusyError(
      [sessionId],
      `Cannot switch provider route while the session is busy: ${sessionId}`,
    );
  }

  if (sess && (shouldCloseSession || requiresCodexThreadRelink)) {
    input.assertSessionCloseSupported?.();
    if (input.beforeMutation) await input.beforeMutation();
    input.admit?.();
    const busy = isSelfBusy();
    if (busy && input.deferBusyCredentialSwitch === false) {
      throw new CredentialModeSwitchBusyError([sessionId]);
    }
    if (busy && registerDeferredSwitch) {
      // A required credential rebuild must also survive close failure: keeping
      // the old process alive cannot be treated as applying the new account.
      await registerDeferredSwitch(sessionId, {
        model,
        providerId: nextProviderId,
        ...(input.deferredSelection ? { deferredSelection: input.deferredSelection } : {}),
        ...(shouldCloseSession ? { forceSessionRebuild: true } : {}),
      });
      logger?.info('set-model: session rebuild deferred until turn end', {
        sessionId,
        agentKind: sess.agentKind,
        reason: input.forceSessionRebuild === true
          ? 'forced'
          : modelSwitchRequiresRebuild
            ? 'model-context-host'
            : 'credential-mode',
        currentProviderId,
        nextProviderId,
        fromModel: sess.model,
        toModel: model,
      });
      return { status: 'deferred' };
    }
    // 关会话前先清可能存在的 stale pending(后选覆盖先选):close 会触发宿主的
    // onSessionClosed 钩子,pending 若还在会被它以**旧目标**抢先 finalize 并广播,
    // 与本次显式选择打架(review P1 2026-07-04 第三轮);先清让两条 apply 路径读到
    // undefined 提前返回,本分支随后同步写入新 route。wake:false —— 此刻唤醒会让
    // drain 趁下面 await close 的窗口把队首派发到旧会话/旧凭证上,唤醒挪到收尾。
    // 记下清除前的值:后续失败(非 busy)时恢复,不让用户的待定选择随异常丢失
    // (Greptile review #1035)。
    const clearedPending = input.getPendingCredentialSwitch?.(sessionId);
    input.clearPendingCredentialSwitch?.(sessionId, { wake: false });
    try {
      if (sess.remoteHostId && shouldCloseSession) {
        // A configuration reload targets this task's remote handle only. The
        // local-only credential helper deliberately does not close SSH handles.
        if (isSelfBusy()) throw new CredentialModeSwitchBusyError([sessionId]);
        await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId, 'runtime-refresh'));
      } else {
        await prepareLocalSessionCredentialModeSwitch({
          maker,
          sessionId,
          isSessionInTurn,
        });
      }
    } catch (err) {
      // 空闲判定与 close 之间的竞态(恰好起了新 turn):有 pending 通道就转延迟,
      // 没有(老调用方)保持抛 busy 的旧语义。
      if (
        !requiresCodexThreadRelink &&
        isCredentialModeSwitchBusyError(err) &&
        registerDeferredSwitch
      ) {
        await registerDeferredSwitch(sessionId, {
          model,
          providerId: nextProviderId,
          ...(input.deferredSelection ? { deferredSelection: input.deferredSelection } : {}),
          ...(shouldCloseSession ? { forceSessionRebuild: true } : {}),
        });
        logger?.info('set-model: credential switch deferred after busy race', {
          sessionId,
          agentKind: sess.agentKind,
        });
        return { status: 'deferred' };
      }
      // 非 busy 失败:恢复被清除的 pending,用户的待定来源选择不随异常丢失。
      if (clearedPending && input.registerPendingCredentialSwitch) {
        await restorePending(clearedPending);
      }
      throw err;
    }
    let relinkAfterClose = false;
    try {
      relinkAfterClose = requiresCodexThreadRelink ||
        (typeof input.requiresCodexThreadRelink === 'function' && await input.requiresCodexThreadRelink());
      if (relinkAfterClose) {
        if (!input.relinkCodexThread) throw new Error(`Codex provider thread relink is required for session ${sessionId}`);
        await input.relinkCodexThread();
      }
    } catch (error) {
      // A failed history transfer must not discard an earlier accepted pending route.
      if (clearedPending && input.registerPendingCredentialSwitch) {
        await restorePending(clearedPending);
      }
      throw error;
    }
    if (providerId !== undefined) {
      setSessionProvider(sessionId, nextProviderId);
      if (input.explicitSubscriptionSourceSelection && nextProviderId) {
        noteExplicitSubscriptionSourceSelection(sessionId, nextProviderId);
      }
    }
    // close + route 都落定后再唤醒队列:排队消息按新凭证形态 lazy-create 派发。
    input.wakeSessionInputQueue?.(sessionId);
    logger?.info('set-model: closed live session for route rebuild', {
      sessionId,
      agentKind: sess.agentKind,
      reason: input.forceSessionRebuild === true
        ? 'forced'
        : requiresCodexThreadRelink
          ? 'provider-thread-relink'
          : modelSwitchRequiresRebuild
            ? 'model-context-host'
            : 'credential-mode',
      currentProviderId,
      nextProviderId,
      fromModel: sess.model,
      toModel: model,
    });
    return relinkAfterClose && input.relinkCodexThread
      ? { status: 'applied', persistedRoute: true, retiredRuntime: true }
      : { status: 'applied', retiredRuntime: true };
  }

  if (input.beforeMutation) await input.beforeMutation();
  input.admit?.();
  if (providerId !== undefined) {
    setSessionProvider(sessionId, nextProviderId);
    if (input.explicitSubscriptionSourceSelection && nextProviderId) {
        noteExplicitSubscriptionSourceSelection(sessionId, nextProviderId);
      }
    // 显式选源且无需切换 → 取消尚未兑现的 pending(后选覆盖先选)。
    input.clearPendingCredentialSwitch?.(sessionId);
  } else if (pendingTarget !== undefined) {
    // model-only 变更 + 已有 pending:能走到无需切换分支,说明按 pending 来源 +
    // 新模型评估后凭证形态已与当前进程同族(典型:折扣模型 pending 后切回普通
    // 模型)→ 切换意图不复存在,取消 pending(review P1)。
    input.clearPendingCredentialSwitch?.(sessionId);
    logger?.info('set-model: cancelled stale pending credential switch after model-only change', {
      sessionId,
      pendingProviderId: pendingTarget.providerId,
      toModel: model,
    });
  }
  if (!sess) {
    logger?.debug('set-model: session not found, no-op', { sessionId });
    return { status: 'applied' };
  }
  try {
    await sess.setModel(model, {
      // model-only 且内存尚未确认来源时不要把 providerId:null 传进 runtime,
      // 否则未 hydrate 的 custom 会话会被清成默认网关。
      ...(normalizedProviderId !== undefined ||
      hasSessionProvider(sessionId) ||
      pendingTarget !== undefined
        ? { providerId: nextProviderId }
        : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(input.contextWindowBudget !== undefined
        ? { contextWindowBudget: input.contextWindowBudget }
        : {}),
      ...(input.thinkingEnabled !== undefined ? { thinkingEnabled: input.thinkingEnabled } : {}),
    });
  } catch (err) {
    if (providerId !== undefined) {
      setSessionProvider(sessionId, currentProviderId);
      if (input.explicitSubscriptionSourceSelection) {
        restoreExplicitSubscriptionSourceSelection(sessionId, previousExplicitSourceSelection);
      }
    }
    // 热切失败:仅 model-only 分支(pendingTarget)恢复 pending —— 显式选源
    // (providerId !== undefined)时旧 pending 已被本次明确选择覆盖,恢复它会静默
    // 撤销用户最后一次选择(Greptile review #1035 七轮)。
    if (pendingTarget && input.registerPendingCredentialSwitch) {
      await restorePending(pendingTarget);
    }
    throw err;
  }
  return { status: 'applied' };
}

/** Apply budget edits or changed catalog defaults only to their live routes. */
export async function refreshActiveModelContextSettings(input: {
  runtime: Omit<ApplyRuntimeSetModelChangeInput, 'sessionId' | 'model' | 'providerId'>;
  targets?: readonly { agent: AgentKind; providerId: string; modelId: string }[];
  inferProviderId: (model: string, agent: AgentKind) => string | null;
  assertCurrent: () => void;
  hasPendingSelection: (sessionId: string) => boolean;
  withSessionLock: (sessionId: string, run: () => Promise<void>) => Promise<void>;
  /** Called under the caller's session lock; Pi shares the full model-window transaction. */
  applyPiRefresh?: (sessionId: string, model: string, providerId: string | null) => Promise<void>;
}): Promise<void> {
  const { runtime, targets, inferProviderId, assertCurrent } = input;
  for (const active of runtime.maker.listActiveSessions()) {
    await input.withSessionLock(active.id, async () => {
      assertCurrent();
      const session = runtime.maker.getSession(active.id);
      // Plugin engines have no catalog route or context settings to refresh.
      if (!session || !hasBuiltinAgentKind(session)) return;
      const source = getSessionProvider(active.id) ?? inferProviderId(session.model, session.agentKind);
      if (targets && !targets.some((t) => t.agent === session.agentKind &&
        (source === null || t.providerId === source) && t.modelId === session.model)) return;
      // The pending route is a later user choice; its rebuild reads current settings.
      const hasPending = () => input.hasPendingSelection(active.id) || !!runtime.getPendingCredentialSwitch?.(active.id);
      if (hasPending()) return;
      if (session.agentKind === 'pi') {
        if (!input.applyPiRefresh) {
          throw new Error('Pi model settings refresh requires the model-window host transaction');
        }
        const budgetChanged = await session.requiresModelSwitchRebuild?.(
          session.model, { providerId: source },
        ) ?? false;
        const preview = await session.previewModelSwitch?.(session.model, { providerId: source });
        assertCurrent();
        if (hasPending() || runtime.maker.getSession(active.id) !== session) return;
        if (!preview || preview.action === 'unavailable') {
          runtime.logger?.info('Pi catalog refresh requires explicit runtime action', {
            sessionId: active.id,
            reason: preview?.reason ?? 'model switch preview unavailable',
          });
          return;
        }
        if (!targets && !budgetChanged && preview.action === 'hot') return;
        if (isLocalSessionBusy(active, runtime.isSessionInTurn)) {
          // Catalog updates must wait for the turn boundary. A later user
          // selection takes priority through the existing pending registry.
          await runtime.registerPendingCredentialSwitch?.(active.id, {
            model: session.model,
            providerId: getSessionProvider(active.id),
            selectionSource: 'agent',
          });
          return;
        }
        try {
          await input.applyPiRefresh(active.id, session.model, getSessionProvider(active.id));
        } catch (error) {
          assertCurrent();
          runtime.logger?.info('Pi catalog refresh failed', {
            sessionId: active.id,
            error: error instanceof Error ? error.message : String(error),
          });
          if (targets) throw error;
        }
        return;
      }
      if ((!targets || source === null) && !await session.requiresModelSwitchRebuild?.(session.model, { providerId: source })) return;
      assertCurrent();
      if (hasPending() || runtime.maker.getSession(active.id) !== session) return;
      try {
        await applyRuntimeSetModelChange({ ...runtime, sessionId: active.id, model: session.model,
          providerId: getSessionProvider(active.id), forceSessionRebuild: true });
      } catch (error) {
        // Catalog notifications have no caller to retry a failed idle close. Keep
        // this task pending and continue the batch, without replacing newer choices.
        if (targets || !runtime.registerPendingCredentialSwitch) throw error;
        assertCurrent();
        if (!hasPending() && runtime.maker.getSession(active.id) === session) {
          await runtime.registerPendingCredentialSwitch(active.id, {
            model: session.model, providerId: getSessionProvider(active.id), forceSessionRebuild: true,
          });
        }
        runtime.logger?.info('catalog context reload failed; continuing remaining tasks', {
          sessionId: active.id, error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }
  assertCurrent();
}
