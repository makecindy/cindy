import type { ModelGroupRecovery, RuntimeFallbackResult } from './botCandidateRecovery.js';

/**
 * 渠道侧（官方 Hook / 个人 IM）上游过载触发智能路由换源时的调用参数。
 * 由 Desktop `register.ts` 与 Node Host `runtime-selection.ts` 共用，无 Electron 依赖。
 */
export interface ChannelModelGroupOverloadFallbackOptions {
  hasImages: boolean;
  /**
   * 零产出重放原用户消息时传入该条已落库 user 消息的 clientId：
   * 跨引擎切换会把该消息从交接摘要里剔除，避免新引擎看到两份相同提问。
   */
  retryClientId?: string;
  /** 取消/停跑/切账号探针；返回 false 时立刻中止并返回 superseded。 */
  isCurrent?: () => boolean;
  /** 连接级故障（限额耗尽/欠费/鉴权失败）时传 true，跳过同一连接下的其余模型。 */
  accountUnavailable?: boolean;
  /** 供应商组整组额度耗尽（REMOTE_AGENT_GROUP_USAGE_LIMIT）时传 true，跳过该组其余电脑成员。 */
  providerGroupExhausted?: boolean;
  /** 当前远端电脑或分享位置离线/不可达时传 true，跳过该位置下的全部候选。 */
  locationUnavailable?: boolean;
  /** 切源原因（默认 'overload'，用于归因与状态行展示）。 */
  fallbackReason?: string;
  /** 允许未绑智能路由的伙伴任务回落到伙伴静态备用链。 */
  allowBotFallback?: boolean;
}

export interface ChannelModelGroupOverloadFallbackResult {
  outcome: RuntimeFallbackResult<unknown>['outcome'];
  sourceSwitch?: { from: string; to: string };
}

export interface ChannelModelGroupOverloadFallbackPorts<RuntimeSession, PreSwitchToken = string | null> {
  canUseModelGroupOverloadFallback(sessionId: string): Promise<boolean>;
  canUseBotFallback?(sessionId: string): Promise<boolean>;
  isSessionBusy(sessionId: string): boolean;
  maybeApplySessionRuntimeFallback(
    sessionId: string,
    episodeAttempt: number,
    attemptToken: number,
    requireRouteChange?: boolean,
    isCurrent?: () => boolean,
    groupRecovery?: ModelGroupRecovery,
    fallbackReason?: string,
    retryClientId?: string,
  ): Promise<RuntimeFallbackResult<RuntimeSession>>;
  pendingSessionRuntimeFallbackRebuilds: { delete(session: RuntimeSession): unknown };
  /**
   * Required pre-switch snapshot hook captured immediately before applying fallback so
   * `onSwitched` can compare-and-set durable markers (such as `pendingBotProfileVersion`
   * and config-staged switch intents) without clobbering newer concurrent edits.
   */
  readPreSwitchToken(sessionId: string): Promise<PreSwitchToken>;
  /**
   * Required post-switch handoff called once after a fallback switch commits (`outcome === 'switched'`)
   * so the host acknowledges the current companion route configuration, CAS-clears any matching
   * pending profile marker, and clears any stale config-staged switch intent before the immediate
   * follow-up send guard / lock runs.
   */
  onSwitched(sessionId: string, preSwitchToken: PreSwitchToken): Promise<void>;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
  /**
   * 终态 error 事件可能比底层 `Session` 的 drain grace（250ms）早到一步：
   * 若会话此刻仍显示运行中，最多短暂等待它收尾，避免误触发 `SESSION_RUNNING` 把健康候选标成失败。
   */
  settleTimeoutMs?: number;
  settlePollMs?: number;
}

const DEFAULT_SETTLE_TIMEOUT_MS = 600;
const DEFAULT_SETTLE_POLL_MS = 25;

let nextFallbackAttemptToken = 1;

function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * 在 send 锁外执行渠道侧智能路由过载换源（Desktop 与 Node Host 共用主体）。
 *
 * 注意：`maybeApplySessionRuntimeFallback` 内部会按需获取 `withSendToSessionLock`，
 * 调用方必须在未持有 send 锁时调用本函数，否则会死锁。
 */
export function createChannelModelGroupOverloadFallback<RuntimeSession, PreSwitchToken = string | null>(
  ports: ChannelModelGroupOverloadFallbackPorts<RuntimeSession, PreSwitchToken>,
) {
  const settleTimeoutMs = ports.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS;
  const settlePollMs = ports.settlePollMs ?? DEFAULT_SETTLE_POLL_MS;

  return async function tryChannelModelGroupOverloadFallback(
    sessionId: string,
    options: ChannelModelGroupOverloadFallbackOptions,
  ): Promise<ChannelModelGroupOverloadFallbackResult> {
    const isCurrent = options.isCurrent ?? (() => true);
    if (!isCurrent()) return { outcome: 'superseded' };
    const modelGroupEligible = await ports.canUseModelGroupOverloadFallback(sessionId).catch(() => false);
    if (!isCurrent()) return { outcome: 'superseded' };
    const botEligible = !modelGroupEligible && options.allowBotFallback === true && ports.canUseBotFallback
      ? await ports.canUseBotFallback(sessionId).catch(() => false)
      : false;
    if (!isCurrent()) return { outcome: 'superseded' };
    if (!modelGroupEligible && !botEligible) return { outcome: 'unchanged' };

    if (ports.isSessionBusy(sessionId)) {
      const deadline = Date.now() + settleTimeoutMs;
      while (ports.isSessionBusy(sessionId) && isCurrent() && Date.now() < deadline) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await sleepUnref(Math.min(settlePollMs, remaining));
      }
      if (!isCurrent()) return { outcome: 'superseded' };
      if (ports.isSessionBusy(sessionId)) {
        ports.log.warn('channel model-group overload fallback skipped while session remained busy', {
          sessionId,
        });
        return { outcome: 'failed' };
      }
    }

    const attemptToken = nextFallbackAttemptToken++;
    let fallbackSession: RuntimeSession | null = null;
    try {
      const preSwitchToken = await ports.readPreSwitchToken(sessionId);
      const groupRecovery: ModelGroupRecovery | undefined = modelGroupEligible || options.locationUnavailable
        ? {
            retrySameSource: false,
            accountUnavailable: options.accountUnavailable === true,
            hasImages: options.hasImages,
            ...(options.providerGroupExhausted ? { providerGroupExhausted: true as const } : {}),
            ...(options.locationUnavailable ? { locationUnavailable: true as const } : {}),
            ...(!modelGroupEligible ? { botOnly: true as const } : {}),
            ...(options.retryClientId ? { retryClientId: options.retryClientId } : {}),
          }
        : undefined;
      const fallback = await ports.maybeApplySessionRuntimeFallback(
        sessionId,
        1,
        attemptToken,
        true,
        isCurrent,
        groupRecovery,
        options.fallbackReason ?? (modelGroupEligible ? 'overload' : 'fallback'),
        options.retryClientId,
      );
      fallbackSession = fallback.session;
      if (fallback.outcome === 'switched') {
        try {
          await ports.onSwitched(sessionId, preSwitchToken);
        } catch (onSwitchedError) {
          ports.log.warn('channel model-group overload fallback onSwitched handoff failed', {
            sessionId,
            error: onSwitchedError instanceof Error ? onSwitchedError.message : String(onSwitchedError),
          });
        }
      }
      return {
        outcome: fallback.outcome,
        ...(fallback.sourceSwitch ? { sourceSwitch: fallback.sourceSwitch } : {}),
      };
    } catch (error) {
      ports.log.warn('channel model-group overload fallback failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { outcome: 'failed' };
    } finally {
      if (fallbackSession) {
        ports.pendingSessionRuntimeFallbackRebuilds.delete(fallbackSession);
      }
    }
  };
}
