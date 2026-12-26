import type { ModelGroupRecovery, RuntimeFallbackResult } from './botCandidateRecovery.js';

export interface ChannelModelGroupOverloadFallbackOptions {
  hasImages: boolean;
  retryClientId?: string;
  isCurrent?: () => boolean;
  accountUnavailable?: boolean;
  turnPolicyUnsupported?: true;
  excludeCurrentModel?: boolean;
  providerGroupExhausted?: boolean;
  locationUnavailable?: boolean;
  fallbackReason?: string;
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
  readPreSwitchToken(sessionId: string): Promise<PreSwitchToken>;
  onSwitched(sessionId: string, preSwitchToken: PreSwitchToken): Promise<void>;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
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
            ...(options.turnPolicyUnsupported ? { turnPolicyUnsupported: true as const } : {}),
            ...(options.excludeCurrentModel ? { excludeCurrentModel: true as const } : {}),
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
