/**
 * goal-host 单例 + 启停 —— 镜像 scheduler-host/index.ts。
 *
 * 启动时机:与 scheduler 同一就绪点(maker 构造 + 全部 maker:* IPC 注册 + localDb
 * ensureReady 之后),由 bootstrap-electron 调 startGoalController。启动时 resume
 * 所有 active goal(重挂 listener、空闲则再踢一轮)。
 */

import { randomUUID } from 'node:crypto';

import type { Maker } from '@cindy/maker-core';

import { accountUsageLimitFromExhaustedResets } from '../../shared/accountUsageLimit.js';
import { isOpenCodeGoProvider, opencodeGoUsageEndpoint } from '../../shared/opencodeGoUsage.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { readOpenCodeGoAccountUsage } from '../maker-host/provider-account-usage.js';
import { providerRoutingForModel } from '../maker-host/provider-route.js';
import { createLogger } from '../logger.js';
import {
  hasRestoredCodexQuota,
  probeWaitingHostConnectivity,
  readLocalSubscriptionTaskUsageLimit,
  acquirePendingAgentSwitchForDirectSend,
  isSessionInTurn,
  ensureGoalInputReady,
  isGoalInputBlocked,
  resolveSessionRuntimeRoute,
  stopActiveGoalTurnForClear,
  tryGoalModelGroupRecovery,
} from '../maker-ipc/register.js';
import { isSessionSharedTaskActive } from '../device-link/sharedTaskDispatch.js';
import { createMessage } from '../localDb/ipc/messages.js';
import { readGoalSettings, writeGoalSettings } from '../maker-host/goal-settings-store.js';
import { getSessionRowSnapshot, touchSessionActivityInDb } from '../localDb/ipc/sessions.js';
import {
  readAccountUsageLimit,
  sessionUsesOtherMachineAccount,
  subscriptionFamilyOf,
} from '../usage/accountUsageLimit.js';
import { readClaudeAccountUsageSnapshot } from '../usage/claudeAccountUsage.js';
import { isGlmCodingPlanTurnRoute } from '../usage/glmCodingPlanUsage.js';
import { onCodexAutoResetRestored } from '../maker-ipc/usage.js';
import { GoalController, GoalControllerDisposedError } from './controller';
import { createMakerStartupGate } from '../maker-host/startup-gate.js';
import { readGlmCodingPlanCycleResetAt, readTurnUsageResetAt } from './usageLimit.js';
import { restoreSessionForGoal } from './sessionRestore.js';
import { GoalStorage, type GoalDrizzleDb } from './storage';
import { agentHandoffPending } from '../maker-ipc/agentHandoffPendingSingleton.js';
import { onUiSessionIntervention } from '../maker-ipc/uiContinuationSignal.js';
import type { GoalStatusUpdate, SessionLike } from './types';

export interface StartGoalControllerDeps {
  maker: Maker;
  getDb: () => GoalDrizzleDb;
  /** 项目资源漂移回收 seam(pi 本地根任务):空闲时经 Maker 以 runtime-refresh 原因
   * 关闭旧运行时,goal 直派随后的 ensureSession 活化即重扫重建。默认用 deps.maker。 */
  recyclePiRuntimeIfResourcesDrifted?: (sessionId: string) => Promise<boolean>;
  /** 状态变化广播到 renderer(→ GOAL_STATUS_CHANGED)。 */
  broadcastStatus: (update: GoalStatusUpdate) => void;
  beforeDispatchUserTurn?: (sessionId: string, signal?: AbortSignal) => void | Promise<void>;
  onUndispatchedUserTurn?: (sessionId: string) => void;
}

let _controller: GoalController | null = null;
// Reuse the bounded startup gate, with one instance per controller lifetime.
let _controllerReady = createMakerStartupGate();
onCodexAutoResetRestored(async providerId => {
  await _controller?.resumeRestoredQuota(id => hasRestoredCodexQuota(id, providerId));
});

/** Incremented on every resetGoalController call. attemptStartScheduler uses
 * this to bail out if a teardown raced its await. */
let _teardownGeneration = 0;

export function startGoalController(deps: StartGoalControllerDeps): GoalController {
  if (_controller) return _controller;
  const logger = createLogger('goal-host');
  const storage = new GoalStorage(deps.getDb);
  const controller = new GoalController({
    storage,
    pendingHandoff: agentHandoffPending,
    onIntervention: onUiSessionIntervention,
    // 插件引擎任务同样能设目标(2026-11-25)：每轮按与用户发送相同的路径交给它自己的引擎。
    getSession: (id): SessionLike | undefined => deps.maker.getSession(id),
    // 确保会话活着:已活直接返回;未活按存档 SessionMeta resume(spawn agent),
    // 仿 scheduler 心跳。修"开了对话没发消息 → goal 发不出第一轮"的根因。
    ensureSession: (id): Promise<SessionLike | undefined> =>
      restoreSessionForGoal(id, {
        maker: deps.maker,
        warn: (message, meta) => logger.warn(message, meta),
      }),
    acquirePendingAgentSwitch: acquirePendingAgentSwitchForDirectSend,
    recyclePiRuntimeIfResourcesDrifted: deps.recyclePiRuntimeIfResourcesDrifted,
    isSessionInTurn,
    ensureInputReady: ensureGoalInputReady,
    isInputBlocked: isGoalInputBlocked,
    stopActiveGoalTurn: stopActiveGoalTurnForClear,
    beforeDispatchUserTurn: deps.beforeDispatchUserTurn,
    onUndispatchedUserTurn: deps.onUndispatchedUserTurn,
    emitStatus: deps.broadcastStatus,
    onGoalStopped: (sessionId, atMs) => { void touchSessionActivityInDb(sessionId, atMs); },
    onGoalUserDispatched: (sessionId, atMs) => { void touchSessionActivityInDb(sessionId, atMs); },
    // 护栏默认从 goal-settings-store 读(系统默认 + 用户 override,规则 20);新建 goal
    // 时直接采用最新默认值。
    getDefaults: () => readGoalSettings(),
    // 预留给未来 settings UI;当前 /goal 流程不写全局默认 override。
    persistGoalSettingsOverride: (limits) => writeGoalSettings(limits),
    logger,
    // 首轮落一条干净的目标文案(对话起点);发给模型的仍是完整 directive(在
    // controller.fireTurn 里)。不打 agentMeta.origin —— guard f 区分 goal/user turn
    // 靠事件的 turnOrigin,持久化消息无需重复标记(且 AgentMeta.origin 当前不含 'goal')。
    persistUserMessage: async (sessionId, content, opts) => {
      await createMessage(sessionId, {
        clientId: randomUUID(),
        role: 'user',
        content,
        // /goal 目标设定/更新 → 标记该消息,renderer 在气泡上方渲「目标 / 目标已更新」徽标。
        ...(opts?.goalObjective ? { agentMeta: { goalObjective: opts.goalObjective } } : {}),
      });
    },
    // 达成时落一条持久记录(空 content + agentMeta.goalCompletion),renderer 渲成
    // "目标已达成 · N 轮 · 耗时 X"分隔条。与 persistUserMessage 对称:起点落目标、
    // 终点落达成。agentMeta 是持久 JSON,不进 prompt(规则 10 安全)。
    persistGoalCompletion: async (sessionId, summary) => {
      await createMessage(sessionId, {
        clientId: randomUUID(),
        role: 'assistant',
        content: '',
        agentMeta: { goalCompletion: summary },
      });
    },
    // 按实际订阅账号处理限额错误与重置时刻；其它订阅保留主动配额检测。
    getAccountLimit: async (engineKind, sessionId, turnError) => {
      // Plugin engines use their own CLI's login: Cindy has no account window to read. A rejected turn
      // still stops the goal through the turn error itself (passive path).
      if (engineKind === 'acp') return null;
      const agentKind = engineKind;
      const row = await getSessionRowSnapshot(sessionId);
      const { providerId, modelId } = resolveSessionRuntimeRoute(sessionId, agentKind, row);
      const provider = providerId && getActiveCatalog().providers.find(p => p.id === providerId);
      if (provider && isOpenCodeGoProvider(provider, agentKind)) {
        // Go uses an API key for its subscription. A rejected turn can consult
        // the official allowance for this runtime; successful turns carry on.
        if (turnError === undefined || !row || sessionUsesOtherMachineAccount(row)) return null;
        const route = providerRoutingForModel(provider, agentKind, modelId ?? undefined);
        if (!route || !opencodeGoUsageEndpoint(route.upstream)) return null;
        const result = await readOpenCodeGoAccountUsage({ providerId: provider.id, agent: agentKind }, 'after-limit');
        if (result.status !== 'ready' || result.stale || result.snapshot.kind !== 'opencode-go-quota') return null;
        const exhausted = result.snapshot.windows.filter(w => w.limited);
        return accountUsageLimitFromExhaustedResets(exhausted.map(w => w.resetsAt), Date.now());
      }
      const family = subscriptionFamilyOf(agentKind, providerId);
      // ChatGPT windows do not establish credit-backed admission, and cached credits
      // may be stale or unknown. Let the next normal turn reach the provider; retain
      // snapshot reset lookup after an actual rejection instead of retrying on credits.
      if (family === 'codex' && turnError === undefined) return null;
      const otherMachineAccount = sessionUsesOtherMachineAccount(row);
      if (family) {
        // 报错原文写明的重置时刻只对订阅账号可信(非订阅来源的是分钟级请求限流)。
        if (turnError !== undefined) {
          // SSH 远程会话 / 远程 Agent 的报错用那台机器的本地时间:不带时区的钟点不按本机时区理解。
          const fromError = readTurnUsageResetAt(turnError, Date.now(), {
            localTimeZoneTrusted: !otherMachineAccount,
          });
          if (fromError !== null) return { limited: true, resetAtMs: fromError };
        }
        // SSH 远端主机 / 远程 Agent 所在电脑用自己的登录,本机订阅快照属于另一个账号
        // (与普通任务同一边界)。
        if (otherMachineAccount) return null;
      } else if (turnError !== undefined && !otherMachineAccount) {
        // 智谱 GLM Coding Plan 的周期额度例外:它的 5 小时 / 每周窗口是周期额度而不是分钟级
        // 速率限制,报错原文(1308)写明的重置时刻按例外采信。裸本地时刻按本机时区理解,
        // 所以只在本机会话里成立(远端会话的原文用的是那台机器的本地时间)。
        // 不读账号快照:这条路径没有订阅账号窗口可言。
        const glmResetAt = readGlmCodingPlanCycleResetAt(turnError, Date.now(), {
          isGlmCodingPlan: isGlmCodingPlanTurnRoute(providerId, agentKind, modelId),
          localTimeZoneTrusted: true,
        });
        if (glmResetAt !== null) return { limited: true, resetAtMs: glmResetAt };
      }
      // 远程 Agent 用 Agent 所在电脑自己的登录与来源:本机的订阅 / 网关快照都不是它的账号。
      // 那台的独立账号本机目录认不出(上面判不出订阅家族)时也到这里,同样不读。
      // SSH 沿用原有的网关预算回落。
      if (row?.agentDeviceId && !row.remoteHostId) return null;
      const subscription = await (async () => {
        if (family === 'claude' || family === 'codex') {
          const pooled = await readLocalSubscriptionTaskUsageLimit(
            family,
            { sessionId, nativeSessionId: row?.sdkSessionId, providerId, agentKind, modelId },
            { fresh: turnError !== undefined },
          );
          if (pooled !== undefined) return pooled;
        }
        return readAccountUsageLimit(agentKind, providerId, modelId);
      })().catch(() => null);
      if (subscription !== undefined) return subscription;
      // 非订阅的 Claude Code 会话(Cindy 网关):读 LiteLLM 预算周期。
      if (agentKind === 'claude-code') {
        const snap = readClaudeAccountUsageSnapshot();
        if (!snap) return null;
        const parsed = snap.budgetResetAt ? Date.parse(snap.budgetResetAt) : Number.NaN;
        return {
          limited: snap.maxBudget > 0 && snap.spend >= snap.maxBudget,
          resetAtMs: Number.isFinite(parsed) ? parsed : null,
        };
      }
      return null;
    },
    // usageLimited 到点自动续跑时,落一条"用量已恢复,继续目标"提示(渲染成 system card)。
    isSessionShared: (sessionId) => isSessionSharedTaskActive(sessionId),
    tryModelGroupRecovery: (sessionId, signals) => tryGoalModelGroupRecovery(sessionId, signals),
    probeConnectivity: probeWaitingHostConnectivity,
    persistGoalNotice: async (sessionId, kind) => {
      await createMessage(sessionId, {
        clientId: randomUUID(),
        role: 'assistant',
        content: '',
        agentMeta: { goalNotice: kind },
      });
    },
  });
  _controller = controller;
  _controllerReady.complete();
  logger.info('[goal-host] started');
  // resumeActiveGoals 异步(storage 是 async proxy);fire-and-forget,失败非致命。
  void controller.resumeActiveGoals().catch((err) => {
    logger.warn('[goal-host] resumeActiveGoals failed (non-fatal)', { error: String(err) });
  });
  return controller;
}

/** null-safe 取单例 —— 在 startGoalController 之前调用(如审批 hook 早触发)返回 null。 */
export function getGoalController(): GoalController | null {
  return _controller;
}

/** Wait for this lifetime only; Scheduler failure must not strand Goal queries. */
export async function waitForGoalController(): Promise<GoalController | null> {
  if (_controller) return _controller;
  const generation = _teardownGeneration;
  const ready = await _controllerReady.wait(30_000);
  if (generation !== _teardownGeneration) throw new GoalControllerDisposedError();
  return ready ? _controller : null;
}

/** Wake network-waiting Goals immediately when connectivity recovers. */
export function notifyGoalConnectivityRecovered(): void {
  void _controller?.notifyConnectivityRecovered().catch(() => undefined);
}

/** 切账号 / 登出时调(与 resetScheduler 对齐;当前 bootstrap 不联动)。 */
export async function resetGoalController(): Promise<void> {
  const controller = _controller;
  _controller = null;
  _teardownGeneration++;
  // Wake old callers so they reject as superseded, never join the next owner.
  _controllerReady.complete();
  _controllerReady = createMakerStartupGate();
  if (controller) await controller.dispose();
}

/** Return current teardown generation. Callers that await across a teardown
 * boundary should compare before/after to detect stale continuations. */
export function getGoalTeardownGeneration(): number {
  return _teardownGeneration;
}
