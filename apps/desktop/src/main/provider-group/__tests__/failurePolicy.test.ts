import {
  AcpActionRequiredError,
  AgentStartupCleanupPendingError,
  AgentStartupStoppedError,
  SESSION_CLOSED_MID_TURN_MESSAGE,
} from '@cindy/maker-core';
import { describe, expect, it } from 'vitest';
import { createPiTranslateContext, disposePiTranslateContext, translatePiEvent } from '../../../../../../packages/maker-core/src/agents/pi/translator';
import { classifyCodexError, newCodexRuntimeState, translateErrorNotification } from '../../../../../../packages/maker-core/src/agents/codex/translator';
import { createAsyncQueue } from '../../../../../../packages/maker-core/src/agents/shared/async-queue';
import { createConsoleLogger } from '../../../../../../packages/maker-core/src/interfaces/logger';
import type { AgentEvent } from '../../../../../../packages/maker-core/src/types/events';

import {
  decideProviderGroupFailure,
  describeProviderGroupFailure,
  isProviderGroupModelUnavailable,
  mixedPoolRecoveryDisposition,
  PROVIDER_GROUP_SUPERSEDED_ERROR,
  PROVIDER_GROUP_UNAVAILABLE_ERROR,
  ProviderGroupCoolingError,
  ProviderGroupUsageLimitError,
  providerGroupFailureSignals,
  providerGroupUnavailableError,
  type ProviderGroupFailurePhase,
} from '../failurePolicy';
import type { InterruptedTurnErrorSignals } from '../../maker-ipc/interruptedTurnAutoResume';

const switchTo = (cause: string, connection: 'lost' | 'check' | null = null) => ({
  action: 'switch',
  cause,
  connection,
  cool: cause === 'usage-limit' || cause === 'auth' || cause === 'overload',
});
const stay = (why: string) => ({ action: 'stay', why });

const PHASES: ProviderGroupFailurePhase[] = ['start', 'run', 'target'];

const gatewayBody = JSON.stringify({ message: JSON.stringify({ error: {
  message: "This request carries 102 images in all; model takes at most 100 per request, earlier turns' images included.",
  type: 'invalid_request_error', code: 'bad_request', param: 'messages',
} }) });

it.each([
  [`400: ${gatewayBody}`, stay('invalid-request')],
  ['400: {"message":"Too many images","type":"invalid_request_error"}', stay('invalid-request')],
  [`HTTP 401: ${gatewayBody}`, switchTo('auth')],
  [`401 ${JSON.stringify({ error: {
    message: 'The API Key appears to be invalid or may have expired. Please verify your credentials and try again.',
    type: 'invalid_authentication_error',
  } })}`, switchTo('auth')],
  [`HTTP 429: ${gatewayBody}`, switchTo('usage-limit')],
  ['400: upstream connection reset', switchTo('failed')],
  [`Connection reset after 400: ${gatewayBody}`, switchTo('failed')],
  ['invalid_authentication_error: The API Key appears to be invalid or may have expired', switchTo('auth')],
] as const)('settles one Pi failure and routes it by cause (%s)', async (errorMessage, expected) => {
  const ctx = createPiTranslateContext(createConsoleLogger());
  const queue = createAsyncQueue<AgentEvent>();
  try {
    translatePiEvent({ type: 'agent_start' }, queue, ctx);
    translatePiEvent({ type: 'message_end', message: {
      role: 'assistant', content: [], stopReason: 'error', errorMessage,
    } }, queue, ctx);
    translatePiEvent({ type: 'agent_end' }, queue, ctx);
    translatePiEvent({ type: 'agent_settled' }, queue, ctx);
    queue.end();
    const decisions = [];
    for await (const event of queue) {
      if (event.type === 'error') {
        expect(event.data).toMatchObject({ isTerminal: true });
        decisions.push(decideProviderGroupFailure(providerGroupFailureSignals(event.data), 'run'));
      }
    }
    expect(decisions).toEqual([expected]);
  } finally {
    disposePiTranslateContext(ctx);
  }
});

it('switches source when Codex reports the selected model missing with HTTP 400', async () => {
  const ctx = { rt: newCodexRuntimeState(), log: createConsoleLogger() };
  const queue = createAsyncQueue<AgentEvent>();
  translateErrorNotification({
    threadId: 't1',
    turnId: 'turn-1',
    willRetry: false,
    error: { message: 'unexpected status 400 Bad Request: {"error":{"code":"model_not_found"}}' },
  }, queue, ctx);
  queue.end();
  const decisions = [];
  for await (const event of queue) {
    const data = event.data as { isTerminal?: unknown; reason?: unknown; errorStatus?: unknown } | null;
    if (event.type === 'error' && data?.isTerminal === true) {
      expect(data).toMatchObject({ reason: 'model_unavailable', errorStatus: 400 });
      decisions.push(decideProviderGroupFailure(providerGroupFailureSignals(data), 'run'));
    }
  }
  expect(decisions).toEqual([switchTo('unavailable')]);
});

describe('decideProviderGroupFailure — the account on that computer', () => {
  it.each([
    ['invalid_request_error: The API Key appears to be invalid or may have expired', 'failed'],
    ['other_invalid_authentication_error: The API Key appears to be invalid or may have expired', 'failed'],
  ])('classifies unstructured provider errors by their exact type (%s)', (message, cause) => {
    expect(decideProviderGroupFailure({ message }, 'run')).toEqual(switchTo(cause));
  });

  it.each([
    { sdkError: 'invalid_authentication_error', message: 'The API Key appears to be invalid or may have expired' },
    { message: '{"error":{"type":"invalid_authentication_error","message":"The API Key appears to be invalid or may have expired"}}' },
  ])('recognizes the provider authentication error type without an HTTP status', signals => {
    expect(decideProviderGroupFailure(signals, 'run')).toEqual(switchTo('auth'));
    expect(decideProviderGroupFailure({ ...signals, errorStatus: 503 }, 'run')).toEqual(switchTo('failed'));
  });

  it.each([
    'Check settings',
    'Check quota or usage limit settings',
    'authentication failed',
    'HTTP 529 overloaded_error',
    '[SUBSCRIPTION_ACCOUNT_LIMITED] Link this workspace',
    '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] Link this workspace',
    '[REMOTE_AGENT_DEVICE_UNREACHABLE] Link this workspace',
  ])('keeps an action-required failure on the same account regardless of wording: %s', (message) => {
    const signals = { reason: 'acp-action-required', message };
    for (const phase of PHASES) expect(decideProviderGroupFailure(signals, phase)).toEqual(stay('action-required'));
    expect(mixedPoolRecoveryDisposition(signals, false)).toBeNull();
    expect(describeProviderGroupFailure(signals, decideProviderGroupFailure(signals, 'run'))).not.toHaveProperty('code');
  });

  it.each<[string, InterruptedTurnErrorSignals, ReturnType<typeof switchTo>]>([
    ['ACP quota', { reason: 'acp-usage-limit' }, switchTo('usage-limit')],
    ['ACP login', { reason: 'acp-auth-required' }, switchTo('auth')],
    ['ACP overload', { reason: 'acp-overloaded' }, switchTo('overload')],
    ['legacy quota text', { message: 'quota exhausted' }, switchTo('usage-limit')],
    ['usage limit (Claude tag)', { sdkError: 'rate_limit' }, switchTo('usage-limit')],
    ['usage limit (Codex tag)', { codexErrorInfo: 'usageLimitExceeded' }, switchTo('usage-limit')],
    ['structured payment required', classifyCodexError({ message: '{"code":"400"}', codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 402 } } as never }).data, switchTo('usage-limit')],
    ['rate limit (Codex 0.156 tag)', { codexErrorInfo: 'rateLimitExceeded' }, switchTo('usage-limit')],
    ['billing depleted', { sdkError: 'billing_error' }, switchTo('usage-limit')],
    ['confirmed Codex request budget', { reason: 'request_budget_exceeded', message: 'This request exceeds the available budget.' }, switchTo('usage-limit')],
    ['xAI billing rejection', { errorStatus: 403, message: 'You have run out of credits or need a Grok subscription.' }, switchTo('usage-limit')],
    ['HTTP 429', { errorStatus: 429, message: 'rate limited' }, switchTo('usage-limit')],
    ['signed out (tag)', { sdkError: 'authentication_failed' }, switchTo('auth')],
    ['signed out (401)', { errorStatus: 401 }, switchTo('auth')],
    ['disabled ACP model source', { reason: 'provider_auth_or_access', message: 'The current model source is unavailable.' }, switchTo('auth')],
    ['upstream account denied', { reason: 'account_access_denied', message: 'Access denied' }, switchTo('auth')],
    ['Claude account on hold', {
      sdkError: 'account_on_hold',
      message: "Your account is on hold and can't use Claude Code. View details or appeal: https://claude.ai/restricted",
    }, switchTo('auth')],
    ['signed out (Codex)', { codexErrorInfo: 'unauthorized' }, switchTo('auth')],
    ['invalid API key text', { message: 'Invalid API key provided' }, switchTo('auth')],
    ['underscore authentication_error type', { message: '{"type":"invalid_authentication_error"}' }, switchTo('auth')],
    ['API key appears to be invalid', { message: 'The API Key appears to be invalid or may have expired.' }, switchTo('auth')],
    ['agent not authenticated at start', { message: 'Claude Code is not authenticated' }, switchTo('auth')],
    ['overloaded (529)', { errorStatus: 529 }, switchTo('overload')],
    ['overloaded (Codex)', { codexErrorInfo: 'serverOverloaded' }, switchTo('overload')],
  ])('%s → switch and record it in the group (cool)', (_name, signals, expected) => {
    for (const phase of PHASES) expect(decideProviderGroupFailure(signals, phase)).toEqual(expected);
  });
});

describe('decideProviderGroupFailure — the task’s bound subscription account', () => {
  it.each<[string, InterruptedTurnErrorSignals, ReturnType<typeof switchTo>]>([
    ['usage window exhausted', {
      message: '[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset',
    }, switchTo('usage-limit')],
    ['usage window exhausted, with its reset time', {
      message: '[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=1900000000000',
    }, switchTo('usage-limit')],
    ['login required', {
      message: '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login',
    }, switchTo('auth')],
    ['host send wrapper', {
      message: 'LAZY_CREATE_FAILED: [SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset',
    }, switchTo('usage-limit')],
    ['account state unreadable', {
      message: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable',
    }, switchTo('failed')],
    ['unrelated login wording is not the known executor rejection', {
      message: 'Another service requires login',
    }, switchTo('failed')],
    ['account cannot serve this request', {
      message: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account cannot be used for this request',
    }, switchTo('failed')],
    ['signing in there', {
      message: '[SUBSCRIPTION_ACCOUNT_SIGNING_IN] The task subscription account is signing in',
    }, switchTo('failed')],
    ['every account at its concurrency limit', {
      message: '[SUBSCRIPTION_ACCOUNTS_FULL] every available subscription account has reached its concurrency limit',
    }, switchTo('failed')],
  ])('%s', (_name, signals, expected) => {
    for (const phase of PHASES) expect(decideProviderGroupFailure(signals, phase)).toEqual(expected);
  });
});

it.each([
  'The selected OpenAI subscription account requires login',
  'OpenAI/ChatGPT upstream request failed: The selected OpenAI subscription account requires login',
])('keeps an ambiguous old Pi rejection out of auth cooling: %s', message => {
  for (const phase of PHASES)
    expect(decideProviderGroupFailure({ message, sdkError: message }, phase)).toEqual(switchTo('failed'));
});

describe('decideProviderGroupFailure — that computer cannot be reached or cannot take the task', () => {
  it.each<[string, InterruptedTurnErrorSignals, ReturnType<typeof switchTo>]>([
    ['device unreachable', { message: '[REMOTE_AGENT_DEVICE_UNREACHABLE] unreachable' }, switchTo('unavailable', 'lost')],
    ['Cindy restarted there (expired)', { message: '[REMOTE_AGENT_EXPIRED] session expired' }, switchTo('unavailable', 'lost')],
    ['Cindy restarted there (not found)', { message: '[REMOTE_AGENT_NOT_FOUND] no such session' }, switchTo('unavailable', 'lost')],
    ['reader gave up (2 minutes)', {
      message: '[REMOTE_AGENT_UNAVAILABLE] The computer running this agent is unreachable.',
      reason: 'remote_agent_closed',
    }, switchTo('unavailable', 'check')],
    ['agent there stopped unexpectedly', { reason: 'remote_agent_closed', message: 'stream broke' }, switchTo('unavailable', 'check')],
    ['shared computer unreachable', { message: '[REMOTE_AGENT_SHARE_UNAVAILABLE] not available' }, switchTo('unavailable', 'check')],
    ['too busy', { message: '[REMOTE_AGENT_BUSY] too many tasks' }, switchTo('unavailable', 'check')],
    ['remote invocation turned off', { message: '[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] not allowed' }, switchTo('unavailable')],
    ['model not offered there', { message: '[REMOTE_AGENT_MODEL_UNAVAILABLE] no such model' }, switchTo('unavailable')],
    ['share paused', { message: '[REMOTE_AGENT_SHARE_PAUSED] paused' }, switchTo('unavailable')],
    ['share removed', { message: '[REMOTE_AGENT_SHARE_REMOVED] removed' }, switchTo('unavailable')],
    ['account changed there', { message: '[REMOTE_AGENT_ACCOUNT_CHANGED] changed' }, switchTo('unavailable')],
    ['Cindy too old there', { message: '[REMOTE_AGENT_PEER_TOO_OLD] too old' }, switchTo('unavailable')],
    ['agent not installed there', { message: '[REMOTE_AGENT_UNSUPPORTED] codex is not available on this computer' }, switchTo('unavailable')],
    ['wrapped code in the middle', { message: 'open failed: [REMOTE_AGENT_DEVICE_UNREACHABLE] gone' }, switchTo('unavailable', 'lost')],
  ])('%s → switch (no cooling)', (_name, signals, expected) => {
    for (const phase of PHASES) expect(decideProviderGroupFailure(signals, phase)).toEqual(expected);
  });
});

describe('decideProviderGroupFailure — this member cannot run the selected model', () => {
  it.each([
    ['local Codex modelNotFound', { codexErrorInfo: 'modelNotFound', message: 'model not found' }],
    ['local Codex model_unavailable reason', { reason: 'model_unavailable', message: 'model unavailable' }],
    ['local Codex modelNotFound with badRequest tag', {
      codexErrorInfo: 'badRequest',
      message: '[MODEL_SELECTION_UNAVAILABLE] The selected model is unavailable for this connection.',
    }],
    ['local MODEL_SELECTION_UNAVAILABLE', {
      message: '[MODEL_SELECTION_UNAVAILABLE] The selected model is unavailable for this connection.',
    }],
    ['local model no longer offered', {
      message: '[MODEL_SELECTION_UNAVAILABLE] the saved model is no longer offered by its execution computer',
    }],
    ['Claude explicit model access denial', {
      reason: 'user_model_access_denied',
      sdkError: 'user_model_access_denied',
      errorStatus: 403,
      message: 'The upstream account cannot access this model. Select another model or check its access with the provider.',
    }],
    ['remote model not offered', {
      message: '[REMOTE_AGENT_MODEL_UNAVAILABLE] that computer does not offer this model to other computers',
    }],
    ['explicit remote-task model refusal', {
      errorStatus: 403,
      sdkError: 'invalid_request',
      message: 'unexpected status 403 Forbidden: {"error":{"code":"remote_model_not_allowed","message":"This model is not available for this remote task."}}',
    }],
    ['explicit remote-task model refusal by message', {
      errorStatus: 403,
      sdkError: 'invalid_request',
      message: '403 Forbidden: This model is not available for this remote task.',
    }],
    ['explicit remote-task model refusal in sdkError', {
      errorStatus: 403,
      message: '403 Forbidden',
      sdkError: 'API Error: 403 {"error":{"code":"remote_model_not_allowed"}}',
    }],
  ] as const)('%s → switch as unavailable without cooling', (_label, signals) => {
    for (const phase of PHASES) expect(decideProviderGroupFailure(signals, phase)).toEqual(switchTo('unavailable'));
  });

  it('does not treat generic 403, unrelated model selection failures, or short 502 as a member model mismatch', () => {
    for (const phase of PHASES) {
      expect(decideProviderGroupFailure({ errorStatus: 403, message: 'Forbidden' }, phase)).toEqual(switchTo('failed'));
      expect(decideProviderGroupFailure({
        errorStatus: 403, sdkError: 'invalid_request', message: 'Forbidden',
      }, phase)).toEqual(stay('invalid-request'));
      expect(decideProviderGroupFailure({ errorStatus: 502, message: 'Bad Gateway' }, phase)).toEqual(switchTo('failed'));
      expect(decideProviderGroupFailure({
        message: '[MODEL_SELECTION_UNAVAILABLE] No subscription account is available',
      }, phase)).toEqual(switchTo('failed'));
      expect(decideProviderGroupFailure({
        message: '[MODEL_SELECTION_UNAVAILABLE] Model catalog unavailable',
      }, phase)).toEqual(switchTo('failed'));
    }
  });

  it('keeps a legacy cooling peer eligible for later recovery', () => {
    const message = '[REMOTE_AGENT_MODEL_UNAVAILABLE] provider group members for this model are cooling down';
    expect(isProviderGroupModelUnavailable({ message })).toBe(false);
    expect(isProviderGroupModelUnavailable({ sdkError: message })).toBe(false);
    for (const phase of PHASES) expect(decideProviderGroupFailure({ message }, phase)).toEqual(switchTo('unavailable'));
  });

  it('keeps a temporarily disconnected provider eligible instead of treating it as a missing model', () => {
    const signals = {
      message: '[REMOTE_AGENT_MODEL_UNAVAILABLE] The selected provider (anthropic) is disconnected on the execution computer.',
    };
    expect(isProviderGroupModelUnavailable(signals)).toBe(false);
    for (const phase of PHASES) expect(decideProviderGroupFailure(signals, phase)).toEqual(switchTo('unavailable'));
    expect(isProviderGroupModelUnavailable({
      message: '[REMOTE_AGENT_MODEL_UNAVAILABLE] that computer does not offer this model to other computers',
    })).toBe(true);
  });
});

describe('decideProviderGroupFailure — everything else is that computer’s problem (default: switch)', () => {
  it.each<[string, InterruptedTurnErrorSignals]>([
    ['agent ended mid-turn', {
      message: 'Session event loop stopped unexpectedly without a terminal event',
      reason: 'session_event_loop_crashed',
    }],
    ['agent event loop crashed', { message: 'Session event loop stopped unexpectedly: boom', reason: 'session_event_loop_crashed' }],
    ['no error details', { message: '任务执行失败（模型未返回错误详情）。', reason: 'turn-failed' }],
    ['502 after retries', { message: 'API Error: 502 Bad Gateway', errorStatus: 502 }],
    ['503 after retries', { message: 'Service Unavailable', errorStatus: 503 }],
    ['stream cut after retries', { message: 'API Error: Connection closed mid-response.', sdkError: 'server_error' }],
    ['network timeout after retries', { message: 'Request timed out' }],
    ['stalled turn after retries', { message: 'no events', reason: 'turn_no_event_timeout' }],
    ['Codex reconnect stalled', { message: 'stalled', reason: 'codex_reconnect_stalled' }],
    ['SDK stream crashed', { message: 'crash', reason: 'sdk_stream_crashed' }],
    ['unknown agent start error', { message: 'spawn ENOENT' }],
  ])('%s → switch with cause failed, not recorded in the group', (_name, signals) => {
    for (const phase of PHASES) expect(decideProviderGroupFailure(signals, phase)).toEqual(switchTo('failed'));
  });
});

describe('decideProviderGroupFailure — any computer would fail the same way (stay)', () => {
  it.each<[string, InterruptedTurnErrorSignals, string]>([
    ['prompt too long', { sdkError: 'invalid_request', message: 'prompt is too long' }, 'context'],
    ['context overflow reason', { reason: 'context-overflow', message: 'too long' }, 'context'],
    ['Codex context window', { codexErrorInfo: 'contextWindowExceeded', message: 'x' }, 'context'],
    ['Codex history oversized', { reason: 'codex_history_oversized', message: 'x' }, 'context'],
    ['output limit', { reason: 'output-limit', message: 'x' }, 'context'],
    ['Claude output limit without a reason or message', { sdkError: 'max_output_tokens' }, 'context'],
    ['Claude output limit with opaque terminal wording', { sdkError: 'max_output_tokens', message: 'SDK request failed', reason: 'api_error' }, 'context'],
    ['invalid request', { sdkError: 'invalid_request', message: 'messages: field required' }, 'invalid-request'],
    ['HTTP 400', { errorStatus: 400, message: 'bad request' }, 'invalid-request'],
    ['HTTP 413', { errorStatus: 413, message: 'too large' }, 'invalid-request'],
    ['Codex bad request', { codexErrorInfo: 'badRequest', message: 'x' }, 'invalid-request'],
    ['content policy', { codexErrorInfo: 'cyberPolicy', message: 'x' }, 'policy'],
    ['Codex misalignment policy', { codexErrorInfo: 'misalignmentPolicyViolation', errorStatus: 403, message: 'Policy violation' }, 'policy'],
    ['translator safety refusal reason', { reason: 'provider-safety-refusal', errorStatus: 403, message: 'Blocked' }, 'policy'],
    ['ACP policy refusal reason', { reason: 'acp-policy-refusal', message: 'Guest turn declined' }, 'policy'],
    ['Anthropic content filtering policy text', { errorStatus: 403, message: 'Output blocked by content filtering policy' }, 'policy'],
    ['OpenAI safety_violation JSON', { message: '{"error":{"code":"safety_violation","message":"Blocked"}}' }, 'policy'],
    ['shared provider scope', { message: 'unexpected status 403 Forbidden: [SHARED_PROVIDER_SCOPE_DENIED] This request is outside the provider shared with you.' }, 'policy'],
    ['shared scope with SDK auth wrapper', { errorStatus: 403, sdkError: 'authentication_failed', message: '[SHARED_PROVIDER_SCOPE_DENIED] This request is outside the provider shared with you.' }, 'policy'],
    ['tool loop', { reason: 'tool_use_loop_detected', message: 'loop' }, 'tool-loop'],
    ['permission denied by user', { message: 'Permission denied by user' }, 'user'],
    ['tool execution failed', { reason: 'turn-failed', message: 'Tool execution failed' }, 'local'],
    ['cancelled before dispatch', { reason: 'cancelled-before-dispatch', message: 'x' }, 'user'],
  ])('%s → stay (%s)', (_name, signals, why) => {
    for (const phase of PHASES) expect(decideProviderGroupFailure(signals, phase)).toEqual(stay(why));
  });

  it('does not count usage limits wrapped as invalid_request as a request problem', () => {
    expect(decideProviderGroupFailure({ sdkError: 'invalid_request', errorStatus: 429, message: 'rate limited' }, 'run'))
      .toEqual(switchTo('usage-limit'));
  });

  it('keeps ambiguous upstream 403s eligible for the existing group recovery', () => {
    for (const phase of PHASES) {
      expect(decideProviderGroupFailure({ errorStatus: 403, message: 'Forbidden' }, phase)).toEqual(switchTo('failed'));
      expect(decideProviderGroupFailure({ errorStatus: 403, message: 'This request is outside the provider shared with you.' }, phase))
        .toEqual(switchTo('failed'));
      expect(decideProviderGroupFailure({ errorStatus: 403, sdkError: 'authentication_failed' }, phase)).toEqual(switchTo('auth'));
    }
  });
});

describe('decideProviderGroupFailure — not that computer’s problem (stay)', () => {
  it('keeps the provider when the Orca Lead archived the Worker', () => {
    expect(decideProviderGroupFailure({ message: `${SESSION_CLOSED_MID_TURN_MESSAGE} (Orca Lead requested Worker archive)`,
      reason: 'orca_worker_archived_mid_turn' }, 'run')).toEqual(stay('local'));
  });

  it('this computer closed the running session itself (Library sync, setting change, …)', () => {
    expect(decideProviderGroupFailure({ message: SESSION_CLOSED_MID_TURN_MESSAGE, reason: 'session_event_loop_crashed' }, 'run'))
      .toEqual(stay('local'));
  });

  it('the user took over during the switch', () => {
    for (const phase of PHASES) {
      expect(decideProviderGroupFailure({ message: PROVIDER_GROUP_SUPERSEDED_ERROR }, phase)).toEqual(stay('user'));
    }
  });

  it('the whole group is unavailable', () => {
    expect(decideProviderGroupFailure({ message: PROVIDER_GROUP_UNAVAILABLE_ERROR }, 'run')).toEqual(stay('group-unavailable'));
    const error = providerGroupUnavailableError({ usageLimit: { resetAtMs: 5_000_000 } });
    for (const phase of PHASES) {
      expect(decideProviderGroupFailure({ message: error.message }, phase)).toEqual(stay('group-unavailable'));
    }
    const coolingError = providerGroupUnavailableError({
      cooling: { model: 'claude-fable-5-2', resetAtMs: 1_900_000_000_000 },
    });
    expect(coolingError).toBeInstanceOf(ProviderGroupCoolingError);
    expect(coolingError).not.toBeInstanceOf(ProviderGroupUsageLimitError);
    expect(coolingError.message).toContain('[REMOTE_AGENT_GROUP_COOLING]');
    expect(coolingError.message).toContain('\nmodel=claude-fable-5-2\nresetAtMs=1900000000000');
    expect(coolingError.message).not.toContain('usage_limit_reached');
    for (const phase of PHASES) {
      expect(decideProviderGroupFailure({ message: coolingError.message }, phase)).toEqual(stay('group-unavailable'));
    }
  });

  it('the task itself cannot be switched right now (start / target only)', () => {
    for (const code of ['SESSION_RUNNING', 'NOT_FOUND', 'PRECONDITION_FAILED', 'UNSUPPORTED_CAPABILITY']) {
      const signals = { message: `[${code}] nope` };
      expect(decideProviderGroupFailure(signals, 'start')).toEqual(stay('task-state'));
      expect(decideProviderGroupFailure(signals, 'target')).toEqual(stay('task-state'));
    }
  });

  it('nothing to decide on', () => {
    expect(decideProviderGroupFailure(undefined, 'run')).toEqual(stay('no-signal'));
    expect(decideProviderGroupFailure({}, 'run')).toEqual(stay('no-signal'));
  });
});

describe('providerGroupFailureSignals', () => {
  it('reads thrown errors and plain records the same way', () => {
    expect(providerGroupFailureSignals(new Error('[REMOTE_AGENT_BUSY] x'))).toEqual({ message: '[REMOTE_AGENT_BUSY] x' });
    expect(providerGroupFailureSignals('boom')).toEqual({ message: 'boom' });
    expect(providerGroupFailureSignals({ sdkError: 'rate_limit' })).toEqual({ sdkError: 'rate_limit' });
    expect(providerGroupFailureSignals(null)).toEqual({});
  });

  it('extracts acp-action-required from bare, wrapped, and cross-module error chains', () => {
    const actionError = new AcpActionRequiredError({
      kind: 'action-required',
      userMessage: '[SUBSCRIPTION_ACCOUNT_LIMITED] Configure plugin settings',
    });
    const crossModule = Object.assign(new Error('HTTP 529 overloaded_error'), { name: 'AcpActionRequiredError' });
    const stopped = new AgentStartupStoppedError(actionError);
    const cleanupPending = new AgentStartupCleanupPendingError('cleanup pending', {
      cause: actionError,
      whenStopped: Promise.resolve(),
    });
    const nested = new Error('[REMOTE_AGENT_OFFLINE] wrapper', { cause: stopped });

    for (const err of [actionError, crossModule, stopped, cleanupPending, nested]) {
      const signals = providerGroupFailureSignals(err);
      expect(signals).toEqual({ message: 'acp-action-required', reason: 'acp-action-required' });
      for (const phase of PHASES) {
        expect(decideProviderGroupFailure(signals, phase)).toEqual(stay('action-required'));
      }
    }
  });
});

describe('decideProviderGroupFailure — acp-action-required never switches or cools', () => {
  it.each([
    ['subscription limited bracket code', { reason: 'acp-action-required', message: '[SUBSCRIPTION_ACCOUNT_LIMITED] Please verify settings' }],
    ['subscription login bracket code', { reason: 'acp-action-required', message: '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] Reconnect plugin' }],
    ['subscription unavailable bracket code', { reason: 'acp-action-required', message: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Open plugin settings' }],
    ['remote offline bracket code', { reason: 'acp-action-required', message: '[REMOTE_AGENT_OFFLINE] Check plugin' }],
    ['overload and quota prose with HTTP status', { reason: 'acp-action-required', errorStatus: 529, message: 'HTTP 529 overloaded_error quota exceeded unauthorized' }],
    ['billing depletion prose', { reason: 'acp-action-required', errorStatus: 429, message: 'credit balance is too low; resets in 5 minutes' }],
  ] as const)('stays without switching for %s across all phases', (_label, signals) => {
    for (const phase of PHASES) {
      const decision = decideProviderGroupFailure(signals, phase);
      expect(decision).toEqual(stay('action-required'));
      const described = describeProviderGroupFailure(signals, decision);
      expect(described).not.toHaveProperty('code');
      expect(described).toMatchObject({ action: 'stay', why: 'action-required', reason: 'acp-action-required' });
    }
    expect(mixedPoolRecoveryDisposition(signals, false, false)).toBeNull();
    expect(mixedPoolRecoveryDisposition(signals, false, true)).toBeNull();
    expect(mixedPoolRecoveryDisposition(signals, true, true)).toBeNull();
  });
});

describe('describeProviderGroupFailure', () => {
  it('logs codes and structured fields only, never the error text', () => {
    const signals = { message: '[REMOTE_AGENT_BUSY] secret prompt text', reason: 'remote_agent_closed', errorStatus: 503 };
    const described = describeProviderGroupFailure(signals, decideProviderGroupFailure(signals, 'run'));
    expect(described).toEqual({
      action: 'switch', cause: 'unavailable', connection: 'check', cool: false,
      code: 'REMOTE_AGENT_BUSY', reason: 'remote_agent_closed', errorStatus: 503,
    });
    expect(JSON.stringify(described)).not.toContain('secret');
  });
});

describe('mixedPoolRecoveryDisposition', () => {
  it.each([
    ['upstream-overload', { reason: 'upstream-overload', message: 'Selected model is at capacity.' }],
    ['serverOverloaded', { codexErrorInfo: 'serverOverloaded', message: 'capacity' }],
    ['HTTP 529', { errorStatus: 529, message: 'Overloaded' }],
    ['confirmed Codex request budget', { reason: 'request_budget_exceeded', message: 'This request exceeds the available budget.' }],
  ] as const)('allows immediate mixed-pool failover for %s', (_label, signals) => {
    expect(mixedPoolRecoveryDisposition(signals, false, false)).toBe('retry');
    expect(mixedPoolRecoveryDisposition(signals, false, true)).toBe('retry');
    expect(mixedPoolRecoveryDisposition(signals, true, true)).toBe('continue');
    expect(mixedPoolRecoveryDisposition(signals, true, false)).toBeNull();
    expect(mixedPoolRecoveryDisposition(signals, undefined, true)).toBeNull();
  });

  it('keeps non-overload, non-rejection failures out of mixed-pool immediate retry', () => {
    expect(mixedPoolRecoveryDisposition({ message: 'This request exceeds the available budget.' }, false, true)).toBeNull();
    expect(mixedPoolRecoveryDisposition({ errorStatus: 503, message: 'Service Unavailable' }, false, false)).toBeNull();
    expect(mixedPoolRecoveryDisposition({ errorStatus: 400, sdkError: 'invalid_request', message: 'bad' }, false, true)).toBeNull();
  });
});

it('preserves the model and the exact reset time for a local provider group cooling diagnosis', () => {
  const error = providerGroupUnavailableError({ cooling: { model: 'team/model-x:preview', resetAtMs: 1_900_000_000_000 } });
  expect(error.message).toBe('[REMOTE_AGENT_GROUP_COOLING] provider group members for this model are cooling down\nmodel=team/model-x:preview\nresetAtMs=1900000000000');
});

it('omits unsafe cooling metadata from both the error text and the attached object', () => {
  for (const model of ['api_key=fixture-value', 'Bearer sample', 'demo\nresetAtMs=1', 'demo\u202ealias', 'x{{resetAt}}']) {
    const error = providerGroupUnavailableError({ cooling: { model, resetAtMs: 1_900_000_000_000 } });
    expect(error.message).not.toContain(model);
    expect(JSON.stringify(error)).not.toContain(model);
  }
});
