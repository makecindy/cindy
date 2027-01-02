import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';
import { AcpActionRequiredError, AgentStartupStoppedError, UPSTREAM_OVERLOAD_REASON } from '@cindy/maker-core';
import { REMOTE_RUN_ENDED_REASON, REMOTE_RUN_MANUAL_RECOVERY_REASON } from '@cindy/maker-shared/synthetic-trigger';
import { createIpcError } from '../../../../shared/ipc-errors';
import { setMainLocale } from '../../../i18n.desktop';
import { remoteAgentInvoker, remoteAgentLinkError } from '../../../remote-agent/controller/runClient';
import { bindImRuntimeFixture } from '../../__tests__/bindImRuntimeFixture';
import {
  CHANNEL_OVERLOAD_ACCOUNT_SWITCH_DELAY_MS,
  CHANNEL_OVERLOAD_MODEL_GROUP_MAX_TOTAL_ATTEMPTS,
  CHANNEL_OVERLOAD_RETRY_MAX_ATTEMPTS,
  decideChannelFallbackRecovery,
  decideChannelOverloadRecovery,
  extractChannelTurnErrorSignals,
  formatChannelOverloadSwitchNotice,
  formatChannelRecoveryNotice,
  isAcpTransientRetryableChannelError,
  isChannelFallbackCandidateError,
  isChannelOverloadError,
  isChannelOverloadRetryable,
  isPreDispatchAccountSwitchError,
  isPreDispatchFallbackCandidateError,
  requiresAcpTransientRuntimeRebuild,
} from '../overloadAutoRetry';
import { createChannelModelGroupOverloadFallback } from '../../../maker-ipc/channelModelGroupFallback';
import { ProviderGroupCoolingError } from '../../../provider-group/failurePolicy';

describe('overloadAutoRetry decision matrix', () => {
  it('stops retries and account changes for plugin action-required and policy-refusal even if prose describes quota or overload', () => {
    for (const reason of ['acp-action-required', 'acp-policy-refusal'] as const) {
      const failure = { reason, message: 'HTTP 529 overloaded_error. [SUBSCRIPTION_ACCOUNT_LIMITED] Contact support.' };
      expect(isChannelOverloadError(failure)).toBe(false);
      expect(isChannelFallbackCandidateError(failure)).toBe(false);
      expect(isPreDispatchAccountSwitchError(failure)).toBe(false);
      expect(isPreDispatchFallbackCandidateError(failure)).toBe(false);
    }

    const startupFailure = new AgentStartupStoppedError(new AcpActionRequiredError({
      kind: 'action-required',
      userMessage: 'HTTP 529 overloaded_error. [SUBSCRIPTION_ACCOUNT_LIMITED] Configure plugin settings.',
    }));
    expect(extractChannelTurnErrorSignals(startupFailure, 'LAZY_CREATE_FAILED').reason).toBe('acp-action-required');
    expect(isChannelOverloadError(startupFailure, 'LAZY_CREATE_FAILED')).toBe(false);
    expect(isChannelFallbackCandidateError(startupFailure, 'LAZY_CREATE_FAILED')).toBe(false);
    expect(isPreDispatchAccountSwitchError(startupFailure, 'LAZY_CREATE_FAILED')).toBe(false);
    expect(isPreDispatchFallbackCandidateError(startupFailure, 'LAZY_CREATE_FAILED')).toBe(false);
    expect(isPreDispatchFallbackCandidateError(startupFailure, 'REHYDRATE_FAILED')).toBe(false);
  });

  let unbind: (() => void) | null = null;

  afterEach(() => {
    unbind?.();
    unbind = null;
    setMainLocale('en');
  });

  it.each([
    ['upstream-overload reason', { reason: UPSTREAM_OVERLOAD_REASON, message: 'busy' }, undefined, true],
    ['acp-overloaded reason in data', { reason: 'acp-overloaded', message: 'busy' }, undefined, true],
    ['acp-overloaded reason arg', { message: 'busy' }, 'acp-overloaded', true],
    ['codex serverOverloaded', { codexErrorInfo: 'serverOverloaded', message: 'at capacity' }, undefined, true],
    ['HTTP 529 status', { errorStatus: 529, message: 'Overloaded' }, undefined, true],
    ['at capacity text', { message: 'Selected model is at capacity. Please try a different model.' }, undefined, true],
    ['display-only uppercase UPSTREAM_OVERLOADED', { reason: 'UPSTREAM_OVERLOADED', message: 'at capacity' }, 'UPSTREAM_OVERLOADED', false],
    ['usage limit is not overload', { reason: 'acp-usage-limit', message: 'quota exceeded' }, 'acp-usage-limit', false],
  ])('classifies %s -> %s', (_label, data, reason, expected) => {
    expect(isChannelOverloadError(data, reason)).toBe(expected);
  });

  it('respects interruptedTurnsResume=false for non-group tasks but still recovers Smart Routing tasks (model-groups.md §4.5)', () => {
    unbind = bindImRuntimeFixture({
      interruptedTurnsResume: () => false,
    });
    const err = { reason: UPSTREAM_OVERLOAD_REASON, message: 'Selected model is at capacity.' };

    expect(isChannelOverloadRetryable(err)).toBe(false);
    expect(
      decideChannelOverloadRecovery({
        errorData: err,
        sameSourceAttempt: 0,
        hasOutput: true,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: true,
        modelGroupAutoSwitch: false,
      }),
    ).toEqual({ action: 'stop' });

    expect(isChannelOverloadRetryable(err, undefined, { modelGroupAutoSwitch: true })).toBe(true);
    expect(
      decideChannelOverloadRecovery({
        errorData: err,
        sameSourceAttempt: 0,
        hasOutput: false,
        hadInTurnOverloadRetry: true,
        canSwitchAccount: false,
        modelGroupAutoSwitch: true,
      }),
    ).toEqual({
      action: 'switch-model-group',
      delayMs: 0,
      maxTotalAttempts: CHANNEL_OVERLOAD_MODEL_GROUP_MAX_TOTAL_ATTEMPTS,
    });
  });

  it('never retries or switches on display-only UPSTREAM_OVERLOADED even for Smart Routing tasks', () => {
    expect(
      decideChannelOverloadRecovery({
        errorData: { reason: 'UPSTREAM_OVERLOADED', message: 'at capacity' },
        errorReason: 'UPSTREAM_OVERLOADED',
        sameSourceAttempt: 0,
        hasOutput: false,
        hadInTurnOverloadRetry: true,
        canSwitchAccount: false,
        modelGroupAutoSwitch: true,
      }),
    ).toEqual({ action: 'stop' });
  });

  it('switches immediately at 0ms for single-account Smart Routing when zero-output in-turn retries are exhausted', () => {
    const err = { reason: UPSTREAM_OVERLOAD_REASON, message: 'Selected model is at capacity.' };
    expect(
      decideChannelOverloadRecovery({
        errorData: err,
        sameSourceAttempt: 0,
        hasOutput: false,
        hadInTurnOverloadRetry: true,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
      }),
    ).toEqual({ action: 'stop' });

    expect(
      decideChannelOverloadRecovery({
        errorData: err,
        sameSourceAttempt: 0,
        totalAttempt: 0,
        hasOutput: false,
        hadInTurnOverloadRetry: true,
        canSwitchAccount: false,
        modelGroupAutoSwitch: true,
      }),
    ).toEqual({
      action: 'switch-model-group',
      delayMs: 0,
      maxTotalAttempts: CHANNEL_OVERLOAD_MODEL_GROUP_MAX_TOTAL_ATTEMPTS,
    });
  });

  it('retries same source twice for Smart Routing before switching at 0ms, and enforces total attempt cap', () => {
    const err = { reason: UPSTREAM_OVERLOAD_REASON, message: 'Overloaded' };
    const d1 = decideChannelOverloadRecovery({
      errorData: err,
      sameSourceAttempt: 0,
      totalAttempt: 0,
      hasOutput: true,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: true,
      modelGroupAutoSwitch: true,
    });
    expect(d1).toEqual({
      action: 'retry-same-source',
      attempt: 1,
      maxAttempts: 2,
      delayMs: CHANNEL_OVERLOAD_ACCOUNT_SWITCH_DELAY_MS,
    });

    const d2 = decideChannelOverloadRecovery({
      errorData: err,
      sameSourceAttempt: 1,
      totalAttempt: 1,
      hasOutput: true,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: true,
      random: () => 0.5,
    });
    expect(d2).toMatchObject({ action: 'retry-same-source', attempt: 2, maxAttempts: 2 });

    const d3 = decideChannelOverloadRecovery({
      errorData: err,
      sameSourceAttempt: 2,
      totalAttempt: 2,
      hasOutput: true,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: true,
    });
    expect(d3).toEqual({
      action: 'switch-model-group',
      delayMs: 0,
      maxTotalAttempts: CHANNEL_OVERLOAD_MODEL_GROUP_MAX_TOTAL_ATTEMPTS,
    });

    expect(
      decideChannelOverloadRecovery({
        errorData: err,
        sameSourceAttempt: 0,
        totalAttempt: CHANNEL_OVERLOAD_MODEL_GROUP_MAX_TOTAL_ATTEMPTS,
        hasOutput: true,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: true,
      }),
    ).toEqual({ action: 'stop' });

    expect(
      decideChannelOverloadRecovery({
        errorData: err,
        sameSourceAttempt: CHANNEL_OVERLOAD_RETRY_MAX_ATTEMPTS - 1,
        hasOutput: true,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
        random: () => 0.5,
      }),
    ).toMatchObject({ action: 'retry-same-source', attempt: 4, maxAttempts: 4 });
  });

  describe('inline media budget failures', () => {
    const message = 'ACP session/prompt failed (-32603): resolving message[503] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824';
    const fields = { reason: 'acp-request-failed', sdkError: 'invalid_request', usageLimit: false };
    const recovery = {
      sameSourceAttempt: 0, hasOutput: false, hadInTurnOverloadRetry: false, canSwitchAccount: true, botFallback: true,
    };

    it.each([
      ['terminal event', { ...fields, message }],
      ['Error', Object.assign(new Error(message), fields)],
      ['unclassified Error', new Error(message)],
      ['legacy error field', { error: message }],
      ['plain text', message],
    ] as const)('stops before account or source recovery for %s', (_label, errorData) => {
      expect(extractChannelTurnErrorSignals(errorData)).toMatchObject({ message, sdkError: 'invalid_request', usageLimit: false });
      expect(isChannelFallbackCandidateError(errorData)).toBe(false);
      expect(isPreDispatchAccountSwitchError(errorData)).toBe(false);
      for (const modelGroupAutoSwitch of [false, true]) {
        expect(decideChannelFallbackRecovery({ ...recovery, errorData, modelGroupAutoSwitch })).toEqual({ action: 'stop' });
      }
    });

    it.each([
      [{ reason: 'acp-usage-limit', usageLimit: true, message }, 'usage-limit'],
      [{ usageLimit: true, message }, 'usage-limit'],
      [{ reason: 'acp-auth-required', message }, 'auth'],
      [{ reason: 'acp-overloaded', errorStatus: 529, message }, 'overload'],
      [{ usageLimit: false, message: 'account budget exceeded' }, 'usage-limit'],
      [{ message: `${message}; quota exhausted` }, 'usage-limit'],
      [{ message: `${message}; account budget exhausted` }, 'usage-limit'],
    ] as const)('preserves independent recovery signals for %j', (errorData, cause) => {
      expect(decideChannelFallbackRecovery({
        ...recovery, errorData, modelGroupAutoSwitch: true, hadInTurnOverloadRetry: true, canSwitchAccount: false,
      })).toMatchObject({ action: 'switch-model-group', cause });
    });

    it('keeps a network failure recoverable and an ordinary invalid request terminal', () => {
      const unreachable = { reason: 'acp-request-failed', message: 'Network error: upstream unreachable (ECONNREFUSED)' };
      const transient = { reason: 'acp-request-failed', message: 'Network error: upstream connection reset (ECONNRESET)' };
      const invalid = { ...fields, message: 'invalid argument' };
      expect(decideChannelFallbackRecovery({ ...recovery, errorData: unreachable, modelGroupAutoSwitch: true }))
        .toMatchObject({ action: 'switch-model-group', accountUnavailable: true, cause: 'unavailable' });
      expect(decideChannelFallbackRecovery({ ...recovery, errorData: transient, modelGroupAutoSwitch: true }))
        .toMatchObject({ action: 'retry-same-source' });
      expect(isChannelFallbackCandidateError(invalid)).toBe(false);
    });
  });

  it('shows same-source retries, pending switches and confirmed destinations', () => {
    setMainLocale('zh-CN');
    expect(
      formatChannelOverloadSwitchNotice({
        from: 'gpt-6.2-astra · OpenAI-Codex',
        to: 'claude-opus-5-5 · Claude',
      }),
    ).toBe('gpt-6.2-astra · OpenAI-Codex 的服务繁忙，已换到 claude-opus-5-5 · Claude 继续');
    expect(formatChannelOverloadSwitchNotice({ from: 'Model A', to: 'Model A' })).toBe('已切换到其他来源');
    const err = { errorStatus: 503, message: 'gateway error' };
    const input = { errorData: err, modelGroupAutoSwitch: true, hasOutput: false,
      hadInTurnOverloadRetry: false, canSwitchAccount: false };
    const retry = decideChannelFallbackRecovery({ ...input, sameSourceAttempt: 0 });
    const switching = decideChannelFallbackRecovery({ ...input, sameSourceAttempt: 2 });
    expect(retry.action !== 'stop' && formatChannelRecoveryNotice(retry, err)).toBe('正在重试当前来源 · 1/2');
    expect(switching.action !== 'stop' && formatChannelRecoveryNotice(switching, err)).toBe('正在尝试其他来源…');
  });
});

describe('createChannelModelGroupOverloadFallback', () => {
  it('forwards retryClientId/hasImages, cleans pending rebuild lease, and waits through brief drain grace', async () => {
    const fakeSession = { id: 'sess-1' };
    const rebuilds = new Map<typeof fakeSession, number>([[fakeSession, 1]]);
    let busyChecks = 0;
    const maybeApply = vi.fn(async () => ({
      session: fakeSession,
      outcome: 'switched' as const,
      sourceSwitch: { from: 'gpt-6.2-astra · OpenAI', to: 'claude-opus-5-5 · Claude' },
    }));
    const runFallback = createChannelModelGroupOverloadFallback<typeof fakeSession>({
      canUseModelGroupOverloadFallback: async () => true,
      isSessionBusy: () => {
        busyChecks += 1;
        return busyChecks < 3;
      },
      maybeApplySessionRuntimeFallback: maybeApply,
      pendingSessionRuntimeFallbackRebuilds: rebuilds,
      readPreSwitchToken: async () => null,
      onSwitched: async () => {},
      log: { warn: vi.fn() },
      settleTimeoutMs: 50,
      settlePollMs: 1,
    });

    const result = await runFallback('sess-1', {
      hasImages: true,
      retryClientId: 'user-msg-1',
    });

    expect(result).toEqual({
      outcome: 'switched',
      sourceSwitch: { from: 'gpt-6.2-astra · OpenAI', to: 'claude-opus-5-5 · Claude' },
    });
    expect(maybeApply).toHaveBeenCalledWith(
      'sess-1',
      1,
      expect.any(Number),
      true,
      expect.any(Function),
      {
        retrySameSource: false,
        accountUnavailable: false,
        hasImages: true,
        retryClientId: 'user-msg-1',
      },
      'overload',
      'user-msg-1',
    );
    expect(rebuilds.has(fakeSession)).toBe(false);
  });

  it('returns failed without calling fallback when session stays busy past settle budget (avoids poisoning candidates)', async () => {
    const maybeApply = vi.fn();
    const warn = vi.fn();
    const runFallback = createChannelModelGroupOverloadFallback({
      canUseModelGroupOverloadFallback: async () => true,
      isSessionBusy: () => true,
      maybeApplySessionRuntimeFallback: maybeApply,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      readPreSwitchToken: async () => null,
      onSwitched: async () => {},
      log: { warn },
      settleTimeoutMs: 10,
      settlePollMs: 2,
    });

    const result = await runFallback('sess-busy', { hasImages: false });
    expect(result).toEqual({ outcome: 'failed' });
    expect(maybeApply).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('aborts with superseded when isCurrent becomes false during drain wait', async () => {
    let current = true;
    const maybeApply = vi.fn();
    const runFallback = createChannelModelGroupOverloadFallback({
      canUseModelGroupOverloadFallback: async () => true,
      isSessionBusy: () => {
        current = false;
        return true;
      },
      maybeApplySessionRuntimeFallback: maybeApply,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      readPreSwitchToken: async () => null,
      onSwitched: async () => {},
      log: { warn: vi.fn() },
      settleTimeoutMs: 50,
      settlePollMs: 1,
    });

    const result = await runFallback('sess-cancel', {
      hasImages: false,
      isCurrent: () => current,
    });
    expect(result).toEqual({ outcome: 'superseded' });
    expect(maybeApply).not.toHaveBeenCalled();
  });

  it('routes non-overload Smart Routing and companion failures via decideChannelFallbackRecovery and channelModelGroupFallback', async () => {
    expect(extractChannelTurnErrorSignals(new Error('401: invalid api key'))).toMatchObject({
      errorStatus: 401,
      message: '401: invalid api key',
    });
    expect(isChannelFallbackCandidateError({ reason: 'UPSTREAM_OVERLOADED', message: 'busy' })).toBe(false);
    expect(isChannelFallbackCandidateError({ errorStatus: 400, message: 'prompt too long' })).toBe(false);
    expect(isChannelFallbackCandidateError({ errorStatus: 429, usageLimit: true, message: 'quota exceeded' })).toBe(true);

    expect(decideChannelFallbackRecovery({
      errorData: { errorStatus: 429, usageLimit: true, message: '[REMOTE_AGENT_GROUP_USAGE_LIMIT] exhausted' },
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: true,
    })).toMatchObject({
      action: 'switch-model-group',
      accountUnavailable: true,
      providerGroupExhausted: true,
      cause: 'usage-limit',
    });

    expect(decideChannelFallbackRecovery({
      errorData: { errorStatus: 503, message: 'service unavailable' },
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: true,
      random: () => 0.5,
    })).toMatchObject({ action: 'retry-same-source', attempt: 1, maxAttempts: 2 });

    expect(decideChannelFallbackRecovery({
      errorData: { errorStatus: 503, message: 'service unavailable' },
      sameSourceAttempt: 2,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: true,
    })).toMatchObject({ action: 'switch-model-group', accountUnavailable: false });

    expect(decideChannelFallbackRecovery({
      errorData: {
        sdkError: 'rate_limit',
        errorStatus: 429,
        usageLimit: true,
        usageResetAt: 1_800_000_000_000,
        message: 'Rate limit reached',
      },
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: true,
    })).toMatchObject({
      action: 'switch-model-group',
      accountUnavailable: true,
      cause: 'usage-limit',
      forceContinuation: false,
    });

    for (const reason of ['turn_no_event_timeout', 'upstream_response_idle_timeout', 'acp-agent-exited', 'remote_agent_lost', 'remote_agent_restarted']) {
      const decision = decideChannelFallbackRecovery({
        errorData: { reason, message: 'stalled after accept' },
        sameSourceAttempt: 0,
        hasOutput: false,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: true,
      });
      expect(decision.action).not.toBe('stop');
      if (decision.action !== 'stop') {
        expect(decision.forceContinuation).toBe(true);
      }
    }

    for (const [reason, modelGroupAutoSwitch] of [
      [REMOTE_RUN_MANUAL_RECOVERY_REASON, true],
      [REMOTE_RUN_ENDED_REASON, true],
      ['remote_agent_restarted', false],
    ] as const) {
      expect(decideChannelFallbackRecovery({
        errorData: { reason, message: '[REMOTE_AGENT_UNAVAILABLE] The remote run has ended.' },
        sameSourceAttempt: 0,
        hasOutput: true,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch,
      })).toEqual({ action: 'stop' });
    }

    const unconfirmedErr = Object.assign(new Error('Pi prompt acceptance timed out'), {
      name: 'TurnDispatchUnconfirmedError',
      code: 'TURN_DISPATCH_UNCONFIRMED',
    });
    expect(isChannelFallbackCandidateError(unconfirmedErr)).toBe(false);
    expect(decideChannelFallbackRecovery({
      errorData: unconfirmedErr,
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: true,
      botFallback: true,
      fromStartupFailure: true,
    })).toEqual({ action: 'stop' });

    expect(decideChannelFallbackRecovery({
      errorData: { errorStatus: 401, message: 'invalid api key' },
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: false,
      botFallback: true,
    })).toMatchObject({
      action: 'switch-model-group',
      allowBotFallback: true,
      cause: 'auth',
    });

    const maybeApply = vi.fn(async () => ({ session: null, outcome: 'switched' as const }));
    const runFallback = createChannelModelGroupOverloadFallback({
      canUseModelGroupOverloadFallback: async () => false,
      canUseBotFallback: async () => true,
      isSessionBusy: () => false,
      maybeApplySessionRuntimeFallback: maybeApply,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      readPreSwitchToken: async () => null,
      onSwitched: async () => {},
      log: { warn: vi.fn() },
    });
    expect(await runFallback('bot-sess', {
      hasImages: false,
      allowBotFallback: true,
      fallbackReason: 'auth',
      retryClientId: 'bot-msg-anchor-1',
    })).toEqual({ outcome: 'switched' });
    expect(maybeApply).toHaveBeenCalledWith(
      'bot-sess',
      1,
      expect.any(Number),
      true,
      expect.any(Function),
      undefined,
      'auth',
      'bot-msg-anchor-1',
    );
  });

  it('keeps an ACP inline media budget failure on the current companion and account', () => {
    const message = 'ACP session/prompt failed (-32603): agent executor error: generating and executing: resolving message[204] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824';
    const failure = { message, reason: 'acp-request-failed', sdkError: 'invalid_request', usageLimit: false };
    for (const errorData of [failure, Object.assign(new Error(message), failure), message]) {
      expect(decideChannelFallbackRecovery({
        errorData,
        errorReason: failure.reason,
        sameSourceAttempt: 0,
        hasOutput: false,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        botFallback: true,
        modelGroupAutoSwitch: false,
      })).toEqual({ action: 'stop' });
      expect(extractChannelTurnErrorSignals(errorData).usageLimit).not.toBe(true);
    }
    expect(extractChannelTurnErrorSignals(failure)).toMatchObject({ message, sdkError: 'invalid_request' });
  });

  it('switches sibling pool account on non-overload usage limit when Smart Routing auto-switch is off', () => {
    const thirdPartyQuota = {
      reason: 'acp-request-failed',
      message: 'ACP session/prompt failed (-32603): Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h7m52s.',
    };

    const unbindLocal = bindImRuntimeFixture({ interruptedTurnsResume: () => false });
    try {
      expect(decideChannelFallbackRecovery({
        errorData: thirdPartyQuota,
        sameSourceAttempt: 0,
        hasOutput: true,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: true,
        modelGroupAutoSwitch: false,
      })).toEqual({
        action: 'retry-same-source',
        attempt: 1,
        maxAttempts: CHANNEL_OVERLOAD_RETRY_MAX_ATTEMPTS,
        delayMs: CHANNEL_OVERLOAD_ACCOUNT_SWITCH_DELAY_MS,
        forceContinuation: true,
        requireAccountSwitch: true,
      });

      expect(decideChannelFallbackRecovery({
        errorData: { sdkError: 'billing_error', message: 'credit balance too low' },
        sameSourceAttempt: 0,
        hasOutput: false,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: true,
        modelGroupAutoSwitch: false,
      })).toEqual({
        action: 'retry-same-source',
        attempt: 1,
        maxAttempts: CHANNEL_OVERLOAD_RETRY_MAX_ATTEMPTS,
        delayMs: CHANNEL_OVERLOAD_ACCOUNT_SWITCH_DELAY_MS,
        forceContinuation: false,
        requireAccountSwitch: true,
      });
    } finally {
      unbindLocal();
    }

    expect(decideChannelFallbackRecovery({
      errorData: thirdPartyQuota,
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: false,
    })).toEqual({ action: 'stop' });

    expect(decideChannelFallbackRecovery({
      errorData: { errorStatus: 429, usageLimit: true, message: '[REMOTE_AGENT_GROUP_USAGE_LIMIT] exhausted' },
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: true,
      modelGroupAutoSwitch: false,
    })).toEqual({ action: 'stop' });

    expect(decideChannelFallbackRecovery({
      errorData: { errorStatus: 400, message: 'invalid_request: quota parameter invalid' },
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: true,
      modelGroupAutoSwitch: false,
    })).toEqual({ action: 'stop' });

    expect(decideChannelFallbackRecovery({
      errorData: thirdPartyQuota,
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: true,
      modelGroupAutoSwitch: false,
      fromStartupFailure: true,
    })).toEqual({ action: 'stop' });

    expect(decideChannelFallbackRecovery({
      errorData: thirdPartyQuota,
      sameSourceAttempt: CHANNEL_OVERLOAD_RETRY_MAX_ATTEMPTS,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: true,
      modelGroupAutoSwitch: false,
    })).toEqual({ action: 'stop' });
  });

  it('stops a session login mismatch even with account and model failover available', () => {
    const errorData = { reason: 'claude-session-login-mismatch', sdkError: 'invalid_request', isTerminal: true };
    expect(decideChannelFallbackRecovery({
      errorData, sameSourceAttempt: 0, hasOutput: false, hadInTurnOverloadRetry: false,
      canSwitchAccount: true, modelGroupAutoSwitch: true,
    })).toEqual({ action: 'stop' });
  });

  it('stops gateway budget exhaustion even with model and account failover enabled', () => {
    const errorData = { errorStatus: 429, sdkError: 'rate_limit', message: '{"error":{"type":"budget_exceeded","code":"429"}}' };
    expect(isPreDispatchAccountSwitchError(errorData)).toBe(false);
    expect(decideChannelFallbackRecovery({
      errorData, sameSourceAttempt: 0, hasOutput: false, hadInTurnOverloadRetry: false,
      canSwitchAccount: true, modelGroupAutoSwitch: true, botFallback: true,
    })).toEqual({ action: 'stop' });
  });

  it('requires an available replacement account to recover a legacy request budget signal', () => {
    const errorData = { reason: 'request_budget_exceeded', message: 'This request exceeds the available budget.' };
    const input = { errorData, sameSourceAttempt: 0, hasOutput: false, hadInTurnOverloadRetry: false, canSwitchAccount: true };
    expect(isPreDispatchAccountSwitchError(errorData)).toBe(true);
    expect(isPreDispatchAccountSwitchError({ message: errorData.message })).toBe(false);
    expect(decideChannelFallbackRecovery(input)).toMatchObject({ action: 'retry-same-source', requireAccountSwitch: true, forceContinuation: false });
    expect(decideChannelFallbackRecovery({ ...input, hasOutput: true })).toMatchObject({ action: 'retry-same-source', requireAccountSwitch: true, forceContinuation: true });
    expect(decideChannelFallbackRecovery({ ...input, canSwitchAccount: false })).toEqual({ action: 'stop' });
    expect(decideChannelFallbackRecovery({ ...input, errorData: { ...errorData, providerGroupUsageLimit: true } })).toEqual({ action: 'stop' });
  });

  it('switches Smart Routing off an offline remote computer with locationUnavailable while blocking unconfirmed/local startup errors', async () => {
    const offlineErr = new Error('[REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline');
    const timeoutErr = new Error('[REMOTE_AGENT_TIMEOUT] peer did not reply in time');
    const closedErr = Object.assign(new Error('session closed'), { code: 'SESSION_CLOSED' });

    expect(isPreDispatchFallbackCandidateError(offlineErr)).toBe(true);
    expect(isPreDispatchFallbackCandidateError(new Error('[REMOTE_AGENT_SHARE_PAUSED] paused'))).toBe(true);
    expect(isPreDispatchFallbackCandidateError(timeoutErr)).toBe(false);
    expect(isPreDispatchFallbackCandidateError(closedErr)).toBe(false);
    expect(isPreDispatchFallbackCandidateError(new Error('SQLITE_BUSY: database is locked'))).toBe(false);

    for (const errorData of [new Error('connect ECONNRESET'), { errorStatus: 503, message: 'gateway error' }]) {
      expect(isPreDispatchFallbackCandidateError(errorData)).toBe(false);
      for (const modelGroupAutoSwitch of [true, false]) {
        expect(decideChannelFallbackRecovery({
          errorData,
          sameSourceAttempt: 0,
          hasOutput: false,
          hadInTurnOverloadRetry: false,
          canSwitchAccount: false,
          modelGroupAutoSwitch,
          botFallback: true,
          fromStartupFailure: true,
        })).toEqual({ action: 'stop' });
      }
    }

    const decision = decideChannelFallbackRecovery({
      errorData: offlineErr,
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: true,
      fromStartupFailure: true,
    });
    expect(decision).toMatchObject({
      action: 'switch-model-group',
      accountUnavailable: true,
      locationUnavailable: true,
      cause: 'unavailable',
    });

    expect(decideChannelFallbackRecovery({
      errorData: timeoutErr,
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: true,
      botFallback: true,
      fromStartupFailure: true,
    })).toEqual({ action: 'stop' });

    const maybeApply = vi.fn(async () => ({ session: null, outcome: 'switched' as const }));
    const runFallback = createChannelModelGroupOverloadFallback({
      canUseModelGroupOverloadFallback: async () => true,
      isSessionBusy: () => false,
      maybeApplySessionRuntimeFallback: maybeApply,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      readPreSwitchToken: async () => null,
      onSwitched: async () => {},
      log: { warn: vi.fn() },
    });
    await runFallback('sess-offline', {
      hasImages: false,
      accountUnavailable: true,
      locationUnavailable: true,
      fallbackReason: 'unavailable',
    });
    expect(maybeApply).toHaveBeenCalledWith(
      'sess-offline',
      1,
      expect.any(Number),
      true,
      expect.any(Function),
      expect.objectContaining({
        accountUnavailable: true,
        locationUnavailable: true,
      }),
      'unavailable',
      undefined,
    );

    const runBotFallback = createChannelModelGroupOverloadFallback({
      canUseModelGroupOverloadFallback: async () => false,
      canUseBotFallback: async () => true,
      isSessionBusy: () => false,
      maybeApplySessionRuntimeFallback: maybeApply,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      readPreSwitchToken: async () => null,
      onSwitched: async () => {},
      log: { warn: vi.fn() },
    });
    await runBotFallback('bot-offline', { hasImages: false, allowBotFallback: true, locationUnavailable: true });
    expect(maybeApply).toHaveBeenLastCalledWith(
      'bot-offline', 1, expect.any(Number), true, expect.any(Function),
      expect.objectContaining({ locationUnavailable: true, botOnly: true }), 'fallback', undefined,
    );
  });

  it.each([
    ['written open', ['open'], true, false],
    ['unwritten open', ['open'], false, true],
    ['written capability probe', ['caps'], true, true],
    ['capability probe batched with open', ['caps', 'open'], true, false],
  ] as const)('classifies a disconnect for a %s before switching routes', async (_name, ops, inFlight, canSwitch) => {
    const offline = new DeviceLinkError('DEVICE_OFFLINE', 'Agent-Net session closed');
    offline.inFlight = inFlight;
    const invoke = remoteAgentInvoker('peer-mac-mini', async () => { throw offline; });
    const errorData = await invoke(ops.map((op) => ({ op }))).catch((error: unknown) => error);

    expect(errorData).toMatchObject({ code: 'DEVICE_OFFLINE', cause: offline });
    expect(isPreDispatchFallbackCandidateError(errorData)).toBe(canSwitch);
    expect(decideChannelFallbackRecovery({
      errorData,
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: true,
      botFallback: true,
      fromStartupFailure: true,
    })).toMatchObject(canSwitch
      ? { action: 'switch-model-group', locationUnavailable: true }
      : { action: 'stop' });
  });

  it('allows only confirmed pre-dispatch remote offline errors with .code and blocks broad/unconfirmed/control codes', () => {
    const unsentDeviceOffline = new DeviceLinkError('DEVICE_OFFLINE', 'target device offline');
    unsentDeviceOffline.inFlight = false;
    const allowedErrors = [
      remoteAgentLinkError(new DeviceLinkError('DEVICE_OFFLINE', 'target device offline'), 'peer-mac-mini'),
      remoteAgentLinkError(unsentDeviceOffline, 'peer-mac-mini'),
      remoteAgentLinkError({ code: 'DEVICE_LINK_DEVICE_OFFLINE', message: 'target device offline' }, 'peer-mac-mini'),
    ];
    for (const errorData of allowedErrors) {
      expect(isPreDispatchFallbackCandidateError(errorData)).toBe(true);
      expect(decideChannelFallbackRecovery({
        errorData,
        sameSourceAttempt: 0,
        hasOutput: false,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: true,
        fromStartupFailure: true,
      })).toMatchObject({
        action: 'switch-model-group',
        accountUnavailable: true,
        locationUnavailable: true,
        cause: 'unavailable',
      });
      expect(decideChannelFallbackRecovery({
        errorData,
        sameSourceAttempt: 0,
        hasOutput: false,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
        botFallback: false,
        fromStartupFailure: true,
      })).toEqual({ action: 'stop' });
    }

    const blockedErrors = [
      createIpcError('DEVICE_LINK_DEVICE_OFFLINE', 'target device offline'),
      remoteAgentLinkError({ code: 'IPC_ERROR', message: '[REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline' }, 'peer-mac-mini'),
      remoteAgentLinkError({ code: 'IPC_ERROR', message: '[REMOTE_AGENT_SHARE_PAUSED] share paused' }, 'peer-mac-mini'),
      remoteAgentLinkError(new DeviceLinkError('ACCESS_REVOKED', 'revoked'), 'peer-mac-mini'),
      remoteAgentLinkError(new DeviceLinkError('REMOTE_DISABLED', 'disabled'), 'peer-mac-mini'),
      remoteAgentLinkError(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'), 'peer-mac-mini'),
      remoteAgentLinkError({ code: 'DEVICE_UNRESPONSIVE', message: 'unresponsive' }, 'peer-mac-mini'),
      remoteAgentLinkError({ code: 'UNKNOWN_REMOTE_CODE', message: 'unknown' }, 'peer-mac-mini'),
      Object.assign(new Error('[REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline'), { code: 'DEVICE_OFFLINE', inFlight: true }),
      Object.assign(new Error('[REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline'), {
        code: 'DEVICE_OFFLINE',
        cause: Object.assign(new DeviceLinkError('DEVICE_OFFLINE', 'session DEVICE_OFFLINE'), { inFlight: true }),
      }),
      Object.assign(new Error('LAZY_CREATE_FAILED: [REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline'), {
        code: 'LAZY_CREATE_FAILED',
        cause: Object.assign(new DeviceLinkError('DEVICE_OFFLINE', 'session DEVICE_OFFLINE'), { inFlight: true }),
      }),
      Object.assign(new Error('Device offline: emulator-5554'), { code: 'DEVICE_OFFLINE' }),
      Object.assign(new Error('[REMOTE_AGENT_TIMEOUT] peer did not reply in time'), { code: 'DEVICE_OFFLINE' }),
      Object.assign(new Error('unconfirmed dispatch'), { code: 'TURN_DISPATCH_UNCONFIRMED', name: 'TurnDispatchUnconfirmedError' }),
      Object.assign(new Error('pending'), { code: 'HARNESS_SWITCH_NOT_READY' }),
    ];
    for (const errorData of blockedErrors) {
      expect(isPreDispatchFallbackCandidateError(errorData)).toBe(false);
      expect(decideChannelFallbackRecovery({
        errorData,
        sameSourceAttempt: 0,
        hasOutput: false,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: true,
        botFallback: true,
        fromStartupFailure: true,
      })).toEqual({ action: 'stop' });
    }
  });

  it.each([
    ['subscription limited', new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=1900000000000'), true, true],
    ['subscription login required', new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] requires login'), true, true],
    ['remote provider group exhausted', new Error('[REMOTE_AGENT_GROUP_USAGE_LIMIT] group exhausted'), true, false],
    ['remote provider group cooling', new ProviderGroupCoolingError({ model: 'claude-fable-5-2', resetAtMs: 1_900_000_000_000 }), true, false],
    ['remote provider group cooling with usageLimit flag', Object.assign(new ProviderGroupCoolingError({ model: 'claude-fable-5-2', resetAtMs: 1_900_000_000_000 }), { usageLimit: true }), true, false],
    ['plain unknown internal error', new Error('sqlite busy /private/path'), false, false],
    ['IPC PRECONDITION_FAILED', Object.assign(new Error('请先选择已开启的伙伴模型'), { code: 'PRECONDITION_FAILED' }), false, false],
    ['SESSION_CLOSED', Object.assign(new Error('session closed during prepare'), { code: 'SESSION_CLOSED' }), false, false],
    ['BotRouteWaitingForIdleError', Object.assign(new Error('waiting for idle'), { name: 'BotRouteWaitingForIdleError' }), false, false],
    ['ScheduledModelSelectionBusyError', Object.assign(new Error('busy'), { name: 'ScheduledModelSelectionBusyError' }), false, false],
    ['HARNESS_SWITCH_NOT_READY', Object.assign(new Error('pending'), { code: 'HARNESS_SWITCH_NOT_READY' }), false, false],
  ] as const)('pre-dispatch predicates classify %s -> fallback=%s accountSwitch=%s', (_label, err, expectedFallback, expectedAccountSwitch) => {
    expect(isPreDispatchFallbackCandidateError(err)).toBe(expectedFallback);
    expect(isPreDispatchAccountSwitchError(err)).toBe(expectedAccountSwitch);
  });

  it('recovers cold IM startup via Smart Routing or bot fallback when a provider group is cooling', () => {
    const cooling = new ProviderGroupCoolingError({ model: 'claude-fable-5-2', resetAtMs: 1_900_000_000_000 });
    expect(decideChannelFallbackRecovery({
      errorData: cooling,
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: true,
      fromStartupFailure: true,
    })).toMatchObject({
      action: 'switch-model-group',
      delayMs: 0,
      accountUnavailable: false,
      locationUnavailable: false,
      providerGroupExhausted: false,
      cause: 'unavailable',
    });

    expect(decideChannelFallbackRecovery({
      errorData: cooling,
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: false,
      botFallback: true,
      fromStartupFailure: true,
    })).toMatchObject({
      action: 'switch-model-group',
      delayMs: 0,
      accountUnavailable: false,
      locationUnavailable: false,
      providerGroupExhausted: false,
      cause: 'unavailable',
      allowBotFallback: true,
    });
  });

  it('recovers Antigravity transient 404 and 400 with continuation-only bounded retries and blocks non-Antigravity or fresh first beats', () => {
    const agyProvider = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const otherAcpProvider = 'acp-plugin:grok-acp:grok';
    const agy404 = {
      reason: 'acp-request-failed',
      message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      providerId: agyProvider,
    };
    const agy400 = {
      reason: 'acp-request-failed',
      message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Request contains an invalid argument.',
      providerId: agyProvider,
    };

    expect(extractChannelTurnErrorSignals(agy404)).toMatchObject({
      reason: 'acp-request-failed',
      errorStatus: 404,
      providerId: agyProvider,
    });
    expect(extractChannelTurnErrorSignals(Object.assign(new Error(agy404.message), {
      reason: 'acp-request-failed',
      providerId: agyProvider,
    }))).toMatchObject({
      reason: 'acp-request-failed',
      errorStatus: 404,
      providerId: agyProvider,
    });

    expect(requiresAcpTransientRuntimeRebuild(agy404)).toBe(true);
    expect(requiresAcpTransientRuntimeRebuild(agy400)).toBe(true);
    expect(requiresAcpTransientRuntimeRebuild({ ...agy404, providerId: otherAcpProvider })).toBe(false);
    expect(requiresAcpTransientRuntimeRebuild({
      reason: 'acp-request-failed',
      message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
    }, undefined, otherAcpProvider)).toBe(false);
    expect(requiresAcpTransientRuntimeRebuild({
      reason: 'acp-request-failed',
      errorStatus: 404,
      message: 'ACP session/prompt failed (-32603): Resource not found',
      providerId: agyProvider,
    })).toBe(false);

    expect(decideChannelFallbackRecovery({
      errorData: agy404,
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: true,
      random: () => 0.5,
    })).toMatchObject({
      action: 'retry-same-source',
      attempt: 1,
      maxAttempts: 2,
      forceContinuation: true,
    });

    const unbindEnabled = bindImRuntimeFixture({ interruptedTurnsResume: () => true });
    try {
      expect(isAcpTransientRetryableChannelError(agy404)).toBe(true);
      expect(decideChannelFallbackRecovery({
        errorData: agy404,
        sameSourceAttempt: 0,
        hasOutput: true,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
        random: () => 0.5,
      })).toMatchObject({
        action: 'retry-same-source',
        attempt: 1,
        maxAttempts: 2,
        forceContinuation: true,
      });

      expect(decideChannelFallbackRecovery({
        errorData: agy400,
        sameSourceAttempt: 1,
        hasOutput: false,
        hasRecoverableSessionContext: true,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
        random: () => 0.5,
      })).toMatchObject({
        action: 'retry-same-source',
        attempt: 2,
        maxAttempts: 2,
        forceContinuation: true,
      });

      expect(decideChannelFallbackRecovery({
        errorData: agy404,
        sameSourceAttempt: 2,
        hasOutput: true,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
      })).toEqual({ action: 'stop' });

      expect(decideChannelFallbackRecovery({
        errorData: agy404,
        sameSourceAttempt: 0,
        hasOutput: false,
        hasRecoverableSessionContext: false,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
      })).toEqual({ action: 'stop' });

      expect(decideChannelFallbackRecovery({
        errorData: { ...agy404, providerId: otherAcpProvider },
        sameSourceAttempt: 0,
        hasOutput: true,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
      })).toEqual({ action: 'stop' });

      for (const blocked of [
        { ...agy400, sdkError: 'invalid_request' },
        { ...agy404, sdkError: 'model_not_found' },
        { ...agy404, sdkError: 'authentication_failed' },
        { ...agy404, usageLimit: true },
        { ...agy404, toolLoop: { repeatedToolName: 'Bash', count: 5 } },
        { ...agy404, outputLimit: { kind: 'max_tokens' } },
      ]) {
        expect(requiresAcpTransientRuntimeRebuild(blocked)).toBe(false);
        expect(decideChannelFallbackRecovery({
          errorData: blocked,
          sameSourceAttempt: 0,
          hasOutput: true,
          hadInTurnOverloadRetry: false,
          canSwitchAccount: false,
          modelGroupAutoSwitch: false,
        })).toEqual({ action: 'stop' });
      }

      expect(isChannelFallbackCandidateError({
        reason: 'acp-request-failed',
        errorStatus: 400,
        message: agy400.message,
      }, undefined, otherAcpProvider)).toBe(false);

      expect(decideChannelFallbackRecovery({
        errorData: agy404,
        sameSourceAttempt: 0,
        hasOutput: true,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
        botFallback: true,
        random: () => 0.5,
      })).toMatchObject({
        action: 'retry-same-source',
        attempt: 1,
        maxAttempts: 2,
        forceContinuation: true,
      });

      expect(decideChannelFallbackRecovery({
        errorData: agy404,
        sameSourceAttempt: 2,
        hasOutput: true,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
        botFallback: true,
      })).toMatchObject({
        action: 'switch-model-group',
        allowBotFallback: true,
        forceContinuation: true,
      });

      expect(decideChannelFallbackRecovery({
        errorData: agy404,
        sameSourceAttempt: 0,
        hasOutput: false,
        hasRecoverableSessionContext: false,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
        botFallback: true,
      })).toMatchObject({
        action: 'switch-model-group',
        allowBotFallback: true,
        forceContinuation: true,
      });
    } finally {
      unbindEnabled();
    }

    const unbindDisabled = bindImRuntimeFixture({ interruptedTurnsResume: () => false });
    try {
      expect(isAcpTransientRetryableChannelError(agy404)).toBe(false);
      expect(decideChannelFallbackRecovery({
        errorData: agy404,
        sameSourceAttempt: 0,
        hasOutput: true,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
      })).toEqual({ action: 'stop' });
    } finally {
      unbindDisabled();
    }
  });

  it.each([undefined, 'invalid_request', 'invalid_request_error'])('switches to a different model immediately on provider safety refusal with SDK tag %s when Smart Routing auto-switch is enabled', (sdkError) => {
    const refusal = {
      reason: 'provider-safety-refusal',
      sdkError,
      message: 'This content was flagged for possible cybersecurity risk.',
    };
    expect(isPreDispatchFallbackCandidateError(refusal)).toBe(false);
    expect(decideChannelFallbackRecovery({
      errorData: refusal,
      sameSourceAttempt: 0,
      hasOutput: true,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: true,
      modelGroupAutoSwitch: false,
      botFallback: true,
    })).toEqual({ action: 'stop' });

    expect(decideChannelFallbackRecovery({
      errorData: refusal,
      sameSourceAttempt: 0,
      hasOutput: true,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: true,
      modelGroupAutoSwitch: true,
      botFallback: true,
    })).toMatchObject({
      action: 'switch-model-group',
      delayMs: 0,
      allowBotFallback: false,
      excludeCurrentModel: true,
      fallbackReason: 'provider_safety_refusal',
      forceContinuation: false,
    });
  });

  it.each([false, true])('rebuilds Antigravity after a stale model catalog up to twice without switching sources (model group: %s)', (modelGroupAutoSwitch) => {
    const agyProvider = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const staleCatalog = {
      reason: 'acp-request-failed',
      message: 'ACP session/prompt failed (-32603): agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M535: model not found',
      providerId: agyProvider,
    };

    expect(extractChannelTurnErrorSignals(staleCatalog).errorStatus).toBeUndefined();
    expect(requiresAcpTransientRuntimeRebuild(staleCatalog)).toBe(true);
    expect(requiresAcpTransientRuntimeRebuild({ ...staleCatalog, providerId: 'acp-plugin:grok-acp:grok' })).toBe(false);

    const baseInput = {
      errorData: staleCatalog,
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch,
      botFallback: true,
      random: () => 0.5,
    };

    const unbind = bindImRuntimeFixture({ interruptedTurnsResume: () => true });
    try {
      expect(isAcpTransientRetryableChannelError(staleCatalog)).toBe(true);
      expect(decideChannelFallbackRecovery({
        ...baseInput,
        hasRecoverableSessionContext: true,
      })).toMatchObject({ action: 'retry-same-source', attempt: 1, maxAttempts: 2, forceContinuation: true });
      expect(decideChannelFallbackRecovery({
        ...baseInput,
        hasOutput: true,
      })).toMatchObject({ action: 'retry-same-source', attempt: 1, maxAttempts: 2, forceContinuation: true });
      expect(decideChannelFallbackRecovery({
        ...baseInput,
        hasRecoverableSessionContext: false,
      })).toMatchObject({ action: 'retry-same-source', attempt: 1, maxAttempts: 2, forceContinuation: false, firstBeatCatalog: true });
      expect(decideChannelFallbackRecovery({
        ...baseInput,
        sameSourceAttempt: 1,
        hasRecoverableSessionContext: false,
      })).toMatchObject({ action: 'retry-same-source', attempt: 2, maxAttempts: 2, forceContinuation: false, firstBeatCatalog: true });
      expect(decideChannelFallbackRecovery({
        ...baseInput,
        hasRecoverableSessionContext: true,
      })).not.toHaveProperty('firstBeatCatalog');
      expect(decideChannelFallbackRecovery({
        ...baseInput,
        sameSourceAttempt: 1,
        hasRecoverableSessionContext: true,
        maxSameSourceAttempts: 4,
      })).toMatchObject({ action: 'retry-same-source', attempt: 2, maxAttempts: 2, forceContinuation: true });
      expect(decideChannelFallbackRecovery({
        ...baseInput,
        sameSourceAttempt: 2,
        hasRecoverableSessionContext: true,
        maxSameSourceAttempts: 4,
      })).toEqual({ action: 'stop' });
      expect(decideChannelFallbackRecovery({
        ...baseInput,
        sameSourceAttempt: 2,
        hasRecoverableSessionContext: false,
        maxSameSourceAttempts: 4,
      })).toEqual({ action: 'stop' });
    } finally {
      unbind();
    }
  });

  it('rebuilds Antigravity after an executor missing-tool-step error up to twice and falls over in model groups after exhaustion', () => {
    const agyProvider = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const executorStepError = {
      reason: 'acp-request-failed',
      message: 'ACP session/prompt failed (-32603): agent executor error: expected tool step at index 250, got CORTEX_STEP_TYPE_UNSPECIFIED',
      providerId: agyProvider,
    };

    expect(extractChannelTurnErrorSignals(executorStepError).errorStatus).toBeUndefined();
    expect(requiresAcpTransientRuntimeRebuild(executorStepError)).toBe(true);
    expect(requiresAcpTransientRuntimeRebuild({ ...executorStepError, providerId: 'acp-plugin:grok-acp:grok' })).toBe(false);

    const unbind = bindImRuntimeFixture({ interruptedTurnsResume: () => true });
    try {
      expect(isAcpTransientRetryableChannelError(executorStepError)).toBe(true);
      expect(decideChannelFallbackRecovery({
        errorData: executorStepError,
        sameSourceAttempt: 0,
        hasOutput: false,
        hasRecoverableSessionContext: true,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
        botFallback: false,
        random: () => 0.5,
      })).toMatchObject({ action: 'retry-same-source', attempt: 1, maxAttempts: 2, forceContinuation: true });
      expect(decideChannelFallbackRecovery({
        errorData: executorStepError,
        sameSourceAttempt: 1,
        hasOutput: false,
        hasRecoverableSessionContext: true,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
        botFallback: false,
        random: () => 0.5,
      })).toMatchObject({ action: 'retry-same-source', attempt: 2, maxAttempts: 2, forceContinuation: true });
      expect(decideChannelFallbackRecovery({
        errorData: executorStepError,
        sameSourceAttempt: 2,
        hasOutput: false,
        hasRecoverableSessionContext: true,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
        botFallback: false,
        random: () => 0.5,
      })).toEqual({ action: 'stop' });
      expect(decideChannelFallbackRecovery({
        errorData: executorStepError,
        sameSourceAttempt: 0,
        hasOutput: false,
        hasRecoverableSessionContext: false,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
        botFallback: false,
        random: () => 0.5,
      })).toEqual({ action: 'stop' });
      expect(decideChannelFallbackRecovery({
        errorData: executorStepError,
        sameSourceAttempt: 2,
        hasOutput: true,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: true,
        botFallback: false,
        random: () => 0.5,
      })).toMatchObject({ action: 'switch-model-group', forceContinuation: true, cause: 'failed' });
    } finally {
      unbind();
    }
  });

  it('retries upstream-server-error on the same source twice before switching model group in IM channels', () => {
    const errorData = {
      reason: 'upstream-server-error',
      message: 'The upstream model service returned a server error.',
    };
    expect(decideChannelFallbackRecovery({
      errorData,
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: true,
      random: () => 0.5,
    })).toMatchObject({
      action: 'retry-same-source',
      attempt: 1,
      maxAttempts: 2,
    });
    expect(decideChannelFallbackRecovery({
      errorData,
      sameSourceAttempt: 2,
      hasOutput: true,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: true,
    })).toMatchObject({
      action: 'switch-model-group',
      cause: 'overload',
      accountUnavailable: false,
      forceContinuation: true,
    });
    expect(decideChannelFallbackRecovery({
      errorData,
      sameSourceAttempt: 0,
      hasOutput: false,
      hadInTurnOverloadRetry: false,
      canSwitchAccount: false,
      modelGroupAutoSwitch: false,
      botFallback: true,
    })).toMatchObject({
      action: 'switch-model-group',
      allowBotFallback: true,
    });
  });
});
