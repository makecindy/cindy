import { describe, expect, it, vi } from 'vitest';
import { extractNonSecretErrorSignals, redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { MODEL_GROUP_LIMITS } from '../../../shared/modelGroups.js';
import type { AgentEvent } from '@cindy/maker-core';
import { createAsyncQueue } from '../../../../../../packages/maker-core/src/agents/shared/async-queue.js';
import { newCodexRuntimeState, translateErrorNotification } from '../../../../../../packages/maker-core/src/agents/codex/translator.js';
import { createPiTranslateContext, disposePiTranslateContext, translatePiEvent } from '../../../../../../packages/maker-core/src/agents/pi/translator.js';
import {
  canResumeAfterRuntimeFallback, isBotCandidateUnavailable, isConnectionUnreachableError, isModelGroupConnectionOutOfCredit,
  isRemoteDeviceOffline, isRemoteLocationUnavailableError, modelGroupStartupSignals, modelGroupFailureCooldown, modelGroupFailureScope, modelGroupSwitchCause,
} from '../botCandidateRecovery';
import {
  ACP_TRANSIENT_ENTITY_NOT_FOUND_AUTO_RESUME_REASON,
  ACP_TRANSIENT_ENTITY_NOT_FOUND_MAX_CONSECUTIVE_ATTEMPTS,
  ACP_TRANSIENT_EXECUTOR_STEP_AUTO_RESUME_REASON,
  ACP_TRANSIENT_EXECUTOR_STEP_MAX_CONSECUTIVE_ATTEMPTS,
  ACP_TRANSIENT_INVALID_ARGUMENT_AUTO_RESUME_REASON,
  ACP_TRANSIENT_INVALID_ARGUMENT_MAX_CONSECUTIVE_ATTEMPTS,
  InterruptedTurnAutoResumeGuard,
  isInterruptedTurnError,
  isContinuationOnlyAutoResumeReason,
  shouldPreserveRuntimeFallbackAutoResume,
  shouldPreserveWaitingRuntimeRebuildAutoResume,
} from '../interruptedTurnAutoResume';
import {
  ACCOUNT_SWITCH_RESUME_DELAY_MS,
  createInterruptedTurnAutoResumeHooks,
  type InterruptedTurnAutoResumeHookPorts,
} from '../interruptedTurnAutoResumeHooks';
import { isLocalSleepExecution } from '../../sleepAware.js';
import { noteAutoResumeProgress, settleAutoResumeAttemptOnTerminalError } from '../sessionEventAutoResumeSteps';
import { readTerminalTurnErrorSignals, recoveryStopForError } from '../terminalTurnErrorSignals.js';

const malformedToolMarkup = {
  reason: 'malformed-tool-markup',
  message: '模型输出了格式错误的工具调用块,未能解析为结构化调用,本轮工具未执行,可重新发送重试。',
} as const;

const unexecutedToolMarkup = {
  reason: 'unexecuted-tool-markup',
  message: '模型把工具调用写成了文本，无法确认执行结果，本轮未完成。',
} as const;

function harness(bot = true, settlePausedResumeIntoHistory?: true, sleep?: Pick<InterruptedTurnAutoResumeHookPorts<object>, 'sleepGate' | 'isLocalSleepExecution'>) {
  const item = { clientId: 'input', createOpts: {} };
  let current = true;
  let scheduled: (() => Promise<void>) | undefined;
  const resume = vi.fn(async () => 'resumed');
  const fallback = vi.fn(async () => ({ session: null, outcome: 'switched' }));
  const finalize = vi.fn();
  const guard = vi.fn(() => ({ action: 'resume', attempt: 1, maxAttempts: 5,
    episodeAttempt: 1, maxEpisodeAttempts: 10, sessionTotal: 1, attemptToken: 1, delayMs: 1000 }));
  const groupMayHandle = vi.fn((_sessionId: string, _signals: unknown) => false);
  const liveSession = {};
  const rebuildLeases = new WeakMap<object, number>();
  const deps = {
    isInterruptedTurnError, isBotCandidateUnavailable, canResumeAfterRuntimeFallback,
    isContinuationOnlyAutoResumeReason,
    providerGroupService: { mayHandleTurnError: groupMayHandle },
    inputCoordinator: { isExecutionPaused: vi.fn(() => false), isAutoResumeAttemptCurrent: vi.fn(() => true), autoRetryLastError: resume },
    interruptedTurnAutoResumeGuard: { onInterruptedTurn: guard, noteResumeSendFailed: vi.fn() },
    maybeApplySessionRuntimeFallback: fallback,
    autoResumeBookkeeping: {
      beginAttempt: vi.fn(), finalizeSuppressedError: finalize,
      schedule: (_id: string, _token: number, _delay: number, run: (attempt: { isCurrent(): boolean }) => Promise<void>) => {
        scheduled = () => run({ isCurrent: () => current });
      },
    },
    saveTurnStartedAtForDeferred: vi.fn(), beginSchedulerAutoResume: vi.fn(),
    pendingSessionRuntimeFallbackRebuilds: new WeakMap(),
    getStableSessionForTurnBoundary: () => liveSession,
    pendingContinuationOnlyAutoResumeRebuilds: rebuildLeases,
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
  };
  const botFallbackInputs = new WeakSet<object>();
  const hooks = createInterruptedTurnAutoResumeHooks({
    ...deps, botFallbackInputs,
    ...sleep,
    ...(settlePausedResumeIntoHistory && { settlePausedResumeIntoHistory }),
    providerGroupHeldErrors: { stash: vi.fn() }, providerGroupHeldTerminals: { stash: vi.fn() },
    pendingSchedulerAutoResumeRunBySession: new Map(), notifySchedulerAutoResumeFailed: vi.fn(),
    autoResumeAttemptToken: () => null,
  } as never);
  const callbacks = {
    isResumableTurnErrorCandidate: hooks.canRecoverTurn as (...args: unknown[]) => boolean,
    onResumableTurnError: hooks.onResumableTurnError as (...args: unknown[]) => unknown,
  };
  const runtime = { callbacks };
  if (bot) botFallbackInputs.add(item.createOpts);
  return { item, ...runtime.callbacks, resume, fallback, finalize, guard, groupMayHandle, liveSession, rebuildLeases,
    paused: deps.inputCoordinator.isExecutionPaused, startupCurrent: deps.inputCoordinator.isAutoResumeAttemptCurrent,
    releaseGuard: deps.interruptedTurnAutoResumeGuard.noteResumeSendFailed,
    beginSchedulerAutoResume: deps.beginSchedulerAutoResume,
    run: () => scheduled!(), cancel: () => { current = false; } };
}

describe('Bot candidate recovery', () => {
  describe.each(['agent_settled', 'auto_retry_end'] as const)('Pi %s', terminal => {
    const reset = { type: 'invalid_request_error', code: 'ECONNRESET', message: 'Provider request failed' };
    const wrappedReset = JSON.stringify({ error: reset });
    it.each([
      [429, '{"code":"insufficient_quota"}', true, 'connection', 'connection'],
      ...['400 ', '400: '].flatMap(prefix => [
        { message: JSON.stringify(reset) },
        { detail: wrappedReset },
        { error: { message: wrappedReset } },
        { message: JSON.stringify({ message: wrappedReset }) },
      ].map(body => [undefined, { raw: prefix + JSON.stringify(body), exhaustedReason: 'pi-gateway-drop' }, true, null, null] as const)),
      ...(terminal === 'auto_retry_end' ? [
        ...[
          'HTTP 400: Invalid temperature: 503 is outside the allowed range',
          '400: Invalid temperature: 503 is outside the allowed range',
          'provider API error (400): Invalid temperature: 503 is outside the allowed range',
          '400: {"message":"Invalid temperature: 503 is outside the allowed range"}',
        ].map(raw => [400, { raw }, false, null, null] as const),
        [429, { raw: '429: {"error":{"status":404,"message":"Request rejected"}}', usageLimit: false }, true, null, 'transient'] as const,
        [529, {
          raw: '400: ' + JSON.stringify({ error: { error: { type: 'invalid_request_error', status: 529, message: 'Upstream request failed' } } }),
        }, true, null, null] as const,
      ] : []),
      [400, { raw: '400: ' + wrappedReset }, false, null, null],
      [400, { raw: '400: ' + JSON.stringify({ message: wrappedReset }) }, false, null, null],
      [400, { raw: '400: ' + JSON.stringify({ message: JSON.stringify({ type: 'invalid_request_error', message: 'Invalid field' }) }) }, false, null, null],
      [undefined, { raw: '400: ' + JSON.stringify({ message: JSON.stringify({ type: 'invalid_request_error', message: 'Credits exhausted' }) }) }, true, null, null],
      ...[
        { error: reset },
        { type: 'invalid_request_error', error: 'ECONNRESET' },
        { error: { type: 'invalid_request_error', message: 'Request failed', error: 'ECONNRESET' } },
        { type: 'invalid_request_error', message: 'Request failed', error: JSON.stringify({ error: 'ETIMEDOUT' }) },
        { type: 'invalid_request_error', message: 'Request failed', detail: JSON.stringify({ error: { message: 'socket hang up' } }) },
        { type: 'invalid_request_error', code: 503, message: 'Provider request failed' },
        { error: { type: 'invalid_request_error', status: 503, message: 'Upstream request failed' } },
        { error: { type: 'invalid_request_error', statusCode: 502, message: 'Upstream request failed' } },
        { type: 'invalid_request_error', status_code: '504', message: 'Upstream request failed' },
        { error: { type: 'invalid_request_error', httpStatus: 503, message: 'Upstream request failed' } },
        { error: { type: 'invalid_request_error', httpStatusCode: 502, message: 'Upstream request failed' } },
        { error: { type: 'invalid_request_error', statusText: 'Service Unavailable', message: 'Upstream request failed' } },
        { type: 'invalid_request_error', message: JSON.stringify({ error: { statusCode: 503, message: 'Upstream request failed' } }) },
        { error: { type: 'invalid_request_error', cause: { status: 503 }, message: 'Upstream request failed' } },
        { type: 'invalid_request_error', error: { type: 'ETIMEDOUT', message: 'Provider request failed' } },
        { type: 'invalid_request_error', message: JSON.stringify({ error: { detail: 'socket hang up' } }) },
        { type: 'invalid_request_error', error: { message: 'Request failed', detail: 'fetch failed' } },
        { error: { type: 'invalid_request_error', message: 'Provider request failed', cause: { stack: 'Error: read ECONNRESET' } } },
        { error: { type: 'invalid_request_error', message: 'Provider request failed', cause: { cause: { stack: 'Error: connect ETIMEDOUT\n    at TCPConnectWrap' } } } },
        { error: { type: 'invalid_request_error', message: 'Provider request failed', details: [{ stderr: 'socket hang up' }] } },
        { error: { type: 'invalid_request_error', message: JSON.stringify({ error: { type: 'invalid_request_error', message: JSON.stringify({ error: { code: 'ECONNRESET' } }) } }) } },
        {
          error: {
            type: 'invalid_request_error',
            message: 'Provider request failed',
            errors: [
              ...Array.from({ length: 16 }, (_, index) => ({ detail: `item-${index}` })),
              { code: 'ECONNRESET' },
            ],
          },
        },
        {
          error: {
            type: 'invalid_request_error',
            message: 'Provider request failed',
            cause: Array.from({ length: 12 }).reduce<Record<string, unknown>>(
              nested => ({ cause: nested }),
              { code: 'ECONNRESET' },
            ),
          },
        },
        {
          error: {
            type: 'invalid_request_error',
            message: 'Provider request failed',
            ...Object.fromEntries(Array.from({ length: 130 }, (_, index) => [`field_${index}`, `value-${index}`])),
            finalCause: 'ECONNRESET',
          },
        },
      ].map(body => [undefined, { raw: '400 ' + JSON.stringify(body), exhaustedReason: 'pi-gateway-drop' }, true, null, null] as const),
      [undefined, {
        raw: '400: ' + JSON.stringify({ detail: JSON.stringify({ error: { type: 'invalid_request_error', status: 503, message: 'Upstream request failed' } }) }),
        exhaustedReason: 'pi-gateway-drop',
      }, true, null, null],
      [undefined, { raw: '400 {"error":{"type":"invalid_request_error","httpStatusCode":529,"message":"Upstream request failed"}}', interrupted: true }, true, null, null],
      ...[
        { type: 'invalid_request_error', code: 500, message: 'Provider request failed' },
        { error: { type: 'invalid_request_error', status: 500, message: 'Internal Server Error' } },
        { error: { type: 'invalid_request_error', status: 500, message: 'Upstream request failed' } },
        { error: { type: 'invalid_request_error', statusText: 'Internal Server Error', message: 'Upstream request failed' } },
        { error: { type: 'invalid_request_error', cause: { status: 500 }, message: 'Upstream request failed' } },
        { error: { type: 'invalid_request_error', message: 'HTTP 500: Request failed' } },
        { error: { type: 'invalid_request_error', message: 'Request failed with status code 500' } },
        { error: { type: 'invalid_request_error', httpStatusCode: 403, message: 'Forbidden' } },
      ].map(body => [undefined, { raw: '400 ' + JSON.stringify(body), interrupted: false }, false, null, null] as const),
      [400, { raw: '400 {"error":{"type":"invalid_request_error","status":400,"statusText":"Bad Request","message":"Invalid field"}}', interrupted: false }, false, null, null],
      [400, { raw: '400: {"error":{"type":"invalid_request_error","status":503,"message":"Upstream request failed"}}', interrupted: false }, false, null, null],
      [undefined, {
        raw: '400 {"type":"invalid_request_error","code":"CERT_REVOKED","message":"Connection error."}',
        exhaustedReason: 'tls-certificate-error',
      }, true, null, 'connection'],
      [undefined, {
        raw: '400 {"type":"invalid_request_error","code":"CERT_REVOKED","message":"Provider request failed"}',
      }, true, null, 'connection'],
      [undefined, { raw: '400 {"type":"invalid_request_error","detail":"Response API in-stream error"}' }, false, 'transient', 'transient'],
      [400, { raw: '400 ' + JSON.stringify({ type: 'invalid_request_error', message: JSON.stringify({
        error: { param: 'ECONNRESET', request_id: 'req-503', message: 'Invalid field' },
      }) }) }, false, null, null],
      [400, { raw: '400: {"type":"invalid_request_error","code":"ECONNRESET","message":"Invalid field"}' }, false, null, null],
      [400, { raw: '400: {"type":"invalid_request_error","error":"ECONNRESET"}' }, false, null, null],
      [400, { raw: '400 ' + JSON.stringify({ type: 'invalid_request_error', error: JSON.stringify({
        param: 'ECONNRESET', request_id: 'req-503', message: 'Invalid field',
      }) }) }, false, null, null],
      [400, { raw: '400 ' + JSON.stringify({ error: {
        type: 'invalid_request_error', params: Array.from({ length: 20 }, (_, index) => `param_${index}`), message: 'Invalid field',
      } }) }, false, null, null],
      [undefined, {
        raw: '400 {"error":{"type":"insufficient_quota","code":"insufficient_quota","message":"Account unavailable"}}',
        usageLimit: true,
      }, true, 'connection', 'connection'],
      [undefined, {
        raw: '400 {"error":{"type":"invalid_request_error","code":"budget_exceeded","message":"Account unavailable"}}',
        usageLimit: true, gatewayBudget: true,
      }, false, null, null],
      ...['insufficient_quota', 'rate_limit_exceeded', 'billing_error'].map(code => [undefined, {
        raw: '400 ' + JSON.stringify({ error: { type: 'invalid_request_error', code, message: 'Account unavailable' } }),
        usageLimit: code !== 'billing_error',
      }, true, null, null] as const),
      ...[
        { type: 'invalid_request_error', error: { type: 'billing_error', code: 'payment_required', message: 'Account unavailable' } },
        { type: 'billing_error', error: { type: 'invalid_request_error', code: 'payment_required', message: 'Account unavailable' } },
        { type: 'invalid_request_error', code: 'billing_error', error: { code: 'payment_required', message: 'Account unavailable' } },
        { type: 'invalid_request_error', message: JSON.stringify({ type: 'billing_error', code: 'payment_required' }) },
        { type: 'billing_error', message: JSON.stringify({ type: 'invalid_request_error', code: 'payment_required' }) },
        { type: 'invalid_request_error', error: { type: 'insufficient_balance_error', message: 'Insufficient Balance' } },
        { type: 'invalid_request_error', code: 'insufficient_balance_error', message: 'Account unavailable' },
        { type: 'invalid_request_error', message: JSON.stringify({ error: { code: 'spending_cap', message: 'Account unavailable' } }) },
        { type: 'invalid_request_error', message: 'Insufficient funds' },
        { error: { type: 'invalid_request_error', message: 'Credits exhausted' } },
        { error: { type: 'invalid_request_error', message: 'Payment required' } },
        { type: 'invalid_request_error', error: 'Payment required' },
        { type: 'invalid_request_error', message: JSON.stringify({ error: 'Invalid API key' }) },
        { type: 'invalid_request_error', message: 'Request failed', detail: 'Credit balance depleted' },
        { type: 'invalid_request_error', message: JSON.stringify({ error: { detail: 'You have run out of credits or need a Grok subscription.' } }) },
        { type: 'invalid_request_error', error: { message: 'Account unavailable', detail: '账户余额不足' } },
        { error: { type: 'invalid_request_error', message: 'Invalid API key' } },
        { error: { type: 'invalid_request_error', message: 'The caller does not have permission' } },
        { type: 'invalid_request_error', detail: 'Currently overloaded' },
        { type: 'invalid_request_error', error: { message: 'Request failed', detail: 'No available OAuth accounts' } },
        { type: 'invalid_request_error', message: JSON.stringify({ error: { message: 'Credit balance too low' } }) },
        { type: 'invalid_request_error', error: { message: JSON.stringify({ detail: 'Model is at capacity' }) } },
        { error: { type: 'invalid_request_error', code: null, message: 'The model deepseek does not exist' } },
        { error: { type: 'invalid_request_error', message: 'Model gpt-5 not found' } },
        { type: 'invalid_request_error', detail: 'The requested model is unavailable' },
        { error: { type: 'invalid_request_error', message: 'Could not start the pi process' } },
        { error: { type: 'invalid_request_error', message: 'No subscription account is available' } },
        { error: { type: 'invalid_request_error', message: '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] Sign in again' } },
      ].map(body => [undefined, { raw: '400 ' + JSON.stringify(body) }, true, null, null] as const),
      [400, { raw: '400 {"type":"invalid_request_error","param":"The model deepseek does not exist","message":"Invalid field"}' }, false, null, null],
      [400, { raw: '400 ' + JSON.stringify({ type: 'invalid_request_error', message: JSON.stringify({
        error: { param: 'invalid_api_key', message: 'Invalid field' },
      }) }) }, false, null, null],
      [undefined, { raw: '400 {"type":"invalid_request_error","message":"Missing bearer token"}' }, false, null, null],
      [400, { raw: '400: {"type":"invalid_request_error","message":"Invalid API key"}' }, false, null, null],
      [400, { raw: '400 {"type":"invalid_request_error","param":"insufficient_balance_error","message":"Invalid field"}' }, false, null, null],
      [400, { raw: '400 ' + JSON.stringify({ type: 'invalid_request_error', message: JSON.stringify({
        error: { param: 'insufficient_balance_error', message: 'Invalid field' },
      }) }) }, false, null, null],
      ...['TLS handshake timeout', 'ConnectTimeoutError', 'account/rateLimits/read timed out', '[CODEX_ACCOUNT_SERVICE_UNREACHABLE]'].map(message => [
        undefined, { raw: '400 ' + JSON.stringify({ error: { type: 'invalid_request_error', message } }), interrupted: false }, true, null, null,
      ] as const),
      [undefined, {
        raw: '400 ' + JSON.stringify({ error: { type: 'invalid_request_error', message: 'Provider request failed', cause: { name: 'ConnectTimeoutError', message: 'Connection timeout' } } }),
        interrupted: false,
      }, true, null, null],
      [undefined, {
        raw: '400 ' + JSON.stringify({ error: { type: 'invalid_request_error', name: 'ConnectTimeoutError', message: 'Connection timeout' } }),
        interrupted: false,
      }, true, null, null],
      [400, {
        raw: '400 ' + JSON.stringify({ error: { type: 'invalid_request_error', message: 'Invalid field', n_prompt_tokens: 503, trace_id: 'ECONNRESET' } }),
        interrupted: false,
      }, false, null, null],
      [400, {
        raw: '400 ' + JSON.stringify({ error: { type: 'invalid_request_error', name: 'BadRequestError', message: 'Invalid input' } }),
        interrupted: false,
      }, false, null, null],
      [400, { raw: '400 {"type":"invalid_request_error","param":"ConnectTimeoutError","message":"Invalid timeout value"}' }, false, null, null],
      [undefined, { raw: '400 {"error":{"type":"invalid_request_error","message":"529: Overloaded"}}', interrupted: true }, true, null, null],
      [400, { raw: '400 {"type":"invalid_request_error","message":"- free space on that volume: 529 MB"}', interrupted: false }, false, null, null],
      [400, { raw: '400 {"type":"invalid_request_error","message":"Retry budget exhausted"}' }, false, null, null],
      [400, { raw: '400: {"type":"invalid_request_error","code":"insufficient_balance_error"}' }, false, null, null],
      [400, { raw: '400 {"type":"invalid_request_error","param":"billing_error","message":"Invalid field"}' }, false, null, null],
      [400, { raw: '400 {"type":"invalid_request_error","param":"Payment required","request_id":"Credits exhausted","message":"Invalid field"}' }, false, null, null],
      [400, { raw: '400: {"type":"invalid_request_error","message":"Credits exhausted"}' }, false, null, null],
      [undefined, {
        raw: '400 {"type":"invalid_request_error","code":"credit_balance_exhausted","message":"Account unavailable"}',
      }, true, null, null],
      [undefined, {
        raw: '400 {"error":{"type":"invalid_request_error","code":"overloaded_error","message":"Account unavailable"}}',
      }, true, null, null],
      [400, {
        raw: '400: {"error":{"type":"invalid_request_error","code":"insufficient_quota","message":"Account unavailable"}}',
        usageLimit: true,
      }, false, null, null],
      [400, { raw: '400 {"error":{"type":"invalid_request_error","code":"invalid_value","message":"Invalid input"}}' }, false, null, null],
      [401, 'Invalid API key', true, 'connection', 'connection'],
      [502, 'Bad Gateway', true, 'transient', 'model'],
      [404, '{"code":"model_not_found","message":"The model does not exist"}', true, 'model', 'model'],
      [404, '{"error":{"code":"model_not_found","message":"Not found"}}', true, 'model', 'model'],
      [404, '{"type":"invalid_request_error","code":"model_not_found","message":"The model does not exist"}', true, 'model', 'model'],
      [404, '{"type":"model_not_found","message":"The model does not exist"}', true, 'model', 'model'],
      [404, '{"error":{"type":"model_not_found","message":"The model does not exist"}}', true, 'model', 'model'],
      [404, '404 {"code":"model_not_found","type":"invalid_request_error"}', true, 'model', 'model'],
      [400, { raw: '400 {"error":{"type":"invalid_request_error","code":"model_not_found","message":"Unknown model"}}' }, true, 'model', 'model'],
      [404, { raw: '400 {"error":{"type":"invalid_request_error","code":"model_not_found","message":"Request rejected (404)"}}' }, true, 'model', 'model'],
      [terminal === 'auto_retry_end' ? 400 : 404, {
        raw: '400: {"error":{"type":"invalid_request_error","code":"model_not_found","message":"Request rejected (404)"}}',
      }, true, 'model', 'model'],
      [529, {
        raw: '400 {"error":{"type":"invalid_request_error","code":"model_not_found","message":"Request rejected (529)"}}',
        interrupted: true,
      }, true, null, null],
      [400, {
        raw: '400 ' + JSON.stringify({ error: {
          type: 'invalid_request_error', message: JSON.stringify({ error: { code: 'model_not_found', message: 'Unknown model' } }),
        } }),
      }, true, 'model', 'model'],
      [400, { raw: '400 {"error":{"type":"invalid_request_error","message":"model_not_found"}}' }, false, null, null],
      [400, '400 {"code":"model_not_found"}', true, 'model', 'model'],
      [400, '400 {"type":"model_not_found"}', true, 'model', 'model'],
      [400, '400 {"code":"route_not_found","type":"model_not_found"}', false, null, null],
      [404, '404 {"code":"item_not_found","type":"model_not_found"}', false, null, null],
      [404, '400 {"code":"model_not_found"}', false, null, null],
      [400, '{"code":"model_not_found"}', true, 'model', 'model'],
      [400, '{"error":{"code":"model_not_found","type":"invalid_request_error"}}', true, 'model', 'model'],
      [400, '{"type":"model_not_found"}', true, 'model', 'model'],
      [400, '{"error":{"type":"model_not_found"}}', true, 'model', 'model'],
      [400, '{"code":"route_not_found","type":"model_not_found"}', false, null, null],
      [404, '{"error":{"code":"route_not_found","type":"model_not_found"}}', false, null, null],
      [404, '{"code":"item_not_found","type":"model_not_found"}', false, null, null],
      [404, '{"code":"unknown_code","type":"model_not_found"}', false, null, null],
      [404, '{"error":{"type":"route_not_found"}}', false, null, null],
      [404, '{"error":{"type":"item_not_found"}}', false, null, null],
      [400, '{"type":"route_not_found"}', false, null, null],
      [400, '{"code":"item_not_found"}', false, null, null],
      [400, '{"message":"model_not_found"}', false, null, null],
      [400, 'Invalid input', false, null, null],
      [400, '{"code":"content_policy_violation","type":"model_not_found"}', false, 'safety-refusal', 'safety-refusal'],
      [404, '{"error":{"code":"model_not_found","type":"content_policy_violation"}}', false, 'safety-refusal', 'safety-refusal'],
      [400, '{"error":{"code":"model_not_found","type":"context_length_exceeded"}}', false, null, null],
      [404, '{"code":"context_length_exceeded","type":"model_not_found"}', false, null, null],
      [404, '{"code":"route_not_found","message":"No route found"}', false, null, null],
      [404, '{"code":"route_not_found","message":"model_not_found"}', false, null, null],
      [404, '{"type":"invalid_request_error","code":"route_not_found","message":"The model does not exist"}', false, null, null],
      [404, '{"code":"item_not_found","message":"Item with id \'rs_fixture\' not found"}', false, null, null],
      [404, '{"message":"model_not_found"}', false, null, null],
      [404, 'model_not_found', false, null, null],
      [404, 'Not Found', false, null, null],
      [422, 'Invalid input', false, null, null],
    ] as const)('preserves candidate and model-group recovery on Pi terminal HTTP %s (%s)', async (status, body, available, settledScope, exhaustedScope) => {
      const logger: Parameters<typeof createPiTranslateContext>[0] = {
        trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => logger,
      };
      const errorMessage = typeof body === 'string' ? `cindy API error (${status}): ${body}` : body.raw;
      const ctx = createPiTranslateContext(logger);
      const queue = createAsyncQueue<AgentEvent>();
      try {
        translatePiEvent({ type: 'agent_start' }, queue, ctx);
        translatePiEvent({ type: 'message_end', message: {
          role: 'assistant', api: 'openai-responses', content: [], stopReason: 'error', errorMessage,
        } }, queue, ctx);
        if (terminal === 'auto_retry_end') translatePiEvent({ type: 'auto_retry_end', success: false, finalError: errorMessage }, queue, ctx);
        translatePiEvent({ type: 'agent_settled' }, queue, ctx);
        queue.end();
        const errors = (await Array.fromAsync(queue)).filter(event => event.type === 'error');
        expect(errors).toHaveLength(1);
        expect(errors[0].data).toMatchObject({ isTerminal: true });
        const { message, signals } = readTerminalTurnErrorSignals(errors[0], errors[0]);
        expect(signals.errorStatus).toBe(status);
        if (status === undefined) {
          expect(message).toBe(redactSensitiveText(errorMessage));
          expect(signals.sdkError).toBe(message);
        }
        const quota = typeof body === 'object' && 'usageLimit' in body ? body.usageLimit : status === 429;
        expect(signals.usageLimit).toBe(quota ? true : undefined);
        if (typeof body === 'object' && 'interrupted' in body) {
          expect(isInterruptedTurnError({ ...signals, message })).toBe(body.interrupted);
        }
        if (typeof body === 'object' && 'gatewayBudget' in body) {
          const bot = harness();
          expect(bot.isResumableTurnErrorCandidate({ ...signals, message }, bot.item)).toBe(false);
          expect(bot.onResumableTurnError('s', { ...signals, message }, bot.item)).toBeNull();
          expect(bot.fallback).not.toHaveBeenCalled();
          expect(bot.resume).not.toHaveBeenCalled();
        }
        if (typeof body === 'object' && 'exhaustedReason' in body) {
          expect(signals.reason).toBe(terminal === 'auto_retry_end' ? body.exhaustedReason : undefined);
          expect(isInterruptedTurnError({ ...signals, message })).toBe(terminal === 'agent_settled');
        }
        expect(isBotCandidateUnavailable({ ...signals, message })).toBe(available);
        expect(modelGroupFailureScope({ ...signals, message })).toBe(terminal === 'auto_retry_end' ? exhaustedScope : settledScope);
      } finally {
        disposePiTranslateContext(ctx);
      }
    });
  });

  it.each([
    { createOpts: { agentDeviceId: 'other-device' } },
    { createOpts: { remoteHostId: 'remote-host' } },
    { createOpts: {}, sharedTaskAuthor: { displayName: 'Collaborator' } },
  ])('continues an existing remote or shared retry during local sleep (%j)', async route => {
    const subscribeAwake = vi.fn(() => () => {});
    const h = harness(true, undefined, {
      sleepGate: { isHeld: () => true, subscribeAwake },
      isLocalSleepExecution: item => isLocalSleepExecution(item, 'self'),
    });
    Object.assign(h.item, route);
    h.onResumableTurnError('s', { errorStatus: 503 }, h.item);
    await h.run();
    expect(h.fallback).toHaveBeenCalledOnce();
    expect(h.resume).toHaveBeenCalledWith('s', 1);
    expect(subscribeAwake).not.toHaveBeenCalled();
  });

  it.each(['before fallback', 'after fallback'] as const)('holds a local retry if sleep starts %s', async phase => {
    let held = phase === 'before fallback';
    const subscribed = Promise.withResolvers<() => void>();
    const h = harness(true, undefined, {
      sleepGate: { isHeld: () => held, subscribeAwake(listener) { subscribed.resolve(listener); return () => {}; } },
      isLocalSleepExecution: item => isLocalSleepExecution(item, 'self'),
    });
    Object.assign(h.item.createOpts, { agentDeviceId: 'self' });
    if (!held) h.fallback.mockImplementationOnce(async () => {
      held = true;
      return { session: null, outcome: 'switched' };
    });
    h.onResumableTurnError('s', { errorStatus: 503 }, h.item);
    const retry = h.run();
    const awake = await subscribed.promise;
    expect(h.resume).not.toHaveBeenCalled();
    expect(h.fallback).toHaveBeenCalledTimes(phase === 'before fallback' ? 0 : 1);
    held = false;
    awake();
    await retry;
    expect(h.resume).toHaveBeenCalledWith('s', 1);
  });

  it('runs an unpaused retry after route selection without surfacing the held error', async () => {
    const h = harness();
    h.onResumableTurnError('s', { errorStatus: 503 }, h.item);
    await h.run();
    expect(h.fallback).toHaveBeenCalledOnce();
    expect(h.resume).toHaveBeenCalledWith('s', 1);
    expect(h.releaseGuard).not.toHaveBeenCalled();
    expect(h.finalize).not.toHaveBeenCalled();
  });

  it.each(['before', 'during'])('finalizes once without a banner when paused %s route selection', async when => {
    const h = harness(true, true);
    h.onResumableTurnError('s', { errorStatus: 503 }, h.item);
    if (when === 'before') h.paused.mockReturnValue(true);
    else h.fallback.mockImplementationOnce(async () => {
      h.paused.mockReturnValue(true);
      return { session: null, outcome: 'switched' };
    });
    await h.run();
    expect(h.fallback).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
    expect(h.releaseGuard.mock.calls).toEqual([['s', 1]]);
    expect(h.finalize.mock.calls).toEqual([['s', 1, { surfaceBanner: false }]]);
    expect(h.resume).not.toHaveBeenCalled();
  });

  it.each(['attempt', 'startup'])('leaves an expired %s alone even when execution is paused', async kind => {
    const h = harness(true, true);
    h.onResumableTurnError('s', { reason: 'bot-subscription-startup-admission', errorStatus: 429 }, h.item);
    if (kind === 'attempt') h.cancel();
    else h.startupCurrent.mockReturnValue(false);
    h.paused.mockReturnValue(true);
    await h.run();
    expect(h.fallback).not.toHaveBeenCalled();
    expect(h.resume).not.toHaveBeenCalled();
    expect(h.releaseGuard).not.toHaveBeenCalled();
    expect(h.finalize).not.toHaveBeenCalled();
  });

  it('leaves a current paused desktop retry and its held error alone', async () => {
    const h = harness();
    expect(h.onResumableTurnError('s', { reason: 'bot-subscription-startup-admission', errorStatus: 429 }, h.item))
      .not.toBeNull();
    h.paused.mockReturnValue(true);
    await h.run();
    expect(h.releaseGuard).not.toHaveBeenCalled();
    expect(h.finalize).not.toHaveBeenCalled();
    expect(h.fallback).not.toHaveBeenCalled();
    expect(h.resume).not.toHaveBeenCalled();
    expect(h.startupCurrent).not.toHaveBeenCalled();
  });

  it('retains the original cause when claiming recovery for a scheduled run', () => {
    const h = harness();
    const message = "You've hit your session limit";
    const item = { ...h.item, origin: { kind: 'scheduler', scheduleId: 'schedule', runId: 'run' } };
    expect(h.onResumableTurnError('s', { message }, item)).not.toBeNull();
    expect(h.beginSchedulerAutoResume).toHaveBeenCalledExactlyOnceWith('s', 'run', 1, message);
  });

  it('does not turn a text-only permission denial into a provider failure after enrichment', () => {
    const message = 'Permission denied: HTTP 403';
    const signals = { message, ...extractNonSecretErrorSignals(message) };
    const h = harness();
    expect(h.isResumableTurnErrorCandidate(signals, h.item)).toBe(false);
    expect(h.onResumableTurnError('s', signals, h.item)).toBeNull();
    expect(h.fallback).not.toHaveBeenCalled();
    expect(h.guard).not.toHaveBeenCalled();
    expect(h.resume).not.toHaveBeenCalled();
  });

  it.each(['switched', 'exhausted', 'failed'] as const)('handles the reported provider 403 after fallback %s', async (outcome) => {
    const signals = { message: 'HTTP 403: The caller does not have permission' };
    const ordinary = harness(false);
    expect(ordinary.isResumableTurnErrorCandidate(signals, ordinary.item)).toBe(false);
    const h = harness();
    h.fallback.mockResolvedValue({ session: null, outcome });
    expect(h.isResumableTurnErrorCandidate(signals, h.item)).toBe(true);
    expect(h.onResumableTurnError('s', signals, h.item)).not.toBeNull();
    await h.run();
    expect(h.fallback).toHaveBeenCalledWith('s', 1, 1, true, expect.any(Function), undefined, undefined);
    expect(h.resume).toHaveBeenCalledTimes(outcome === 'switched' ? 1 : 0);
    if (outcome !== 'switched') expect(h.finalize).toHaveBeenCalledWith('s', 1, { surfaceBanner: true });
  });

  it.each([
    { message: 'The caller does not have permission' },
    { message: 'HTTP 403: Forbidden' },
  ])('recognizes statusless provider access failure %j', signals => {
    expect(isBotCandidateUnavailable(signals)).toBe(true);
  });

  it.each([
    { reason: 'user_denied', message: 'HTTP 403: The caller does not have permission' },
    { message: 'User denied approval: HTTP 403' },
    { message: 'Permission denied: HTTP 403' },
    { message: 'HTTP 4030' },
    { message: 'tok-403-x' },
  ])('keeps control failures and opaque numbers out of recovery %j', signals => {
    expect(isBotCandidateUnavailable(signals)).toBe(false);
  });

  it.each([
    ['authentication_failed', true], ['rate_limit', true], ['server_error', true],
    ['billing_error', true], ['invalid_request', false], ['max_output_tokens', false],
    ['unknown', false],
  ] as const)('classifies statusless Claude %s envelopes and preserves control reasons', (sdkError, unavailable) => {
    for (const reason of [undefined, 'turn-failed']) {
      expect(isBotCandidateUnavailable({ sdkError, reason, message: `SDK error: ${sdkError}` })).toBe(unavailable);
    }
    for (const reason of ['context_overflow', 'user_denied', 'tool_use_loop_detected']) {
      expect(isBotCandidateUnavailable({ sdkError, reason, errorStatus: 503 })).toBe(false);
    }
  });

  it.each([true, false])('does not retry a Claude session sign-in mismatch (companion: %s)', bot => {
    const h = harness(bot);
    const signals = { reason: 'claude-session-login-mismatch', sdkError: 'invalid_request' };
    expect(modelGroupFailureScope(signals)).toBeNull();
    expect(h.isResumableTurnErrorCandidate(signals, h.item)).toBe(false);
    expect(h.onResumableTurnError('s', signals, h.item)).toBeNull();
    expect(h.guard).not.toHaveBeenCalled();
    expect(h.fallback).not.toHaveBeenCalled();
    expect(h.resume).not.toHaveBeenCalled();
  });

  it.each([undefined, 'unknown'])('recovers a text-only session limit with SDK tag %s', async (sdkError) => {
    const signals = { sdkError, message: "You've hit your session limit · resets 9:30pm (Asia/Shanghai)" };
    const ordinary = harness(false);
    expect(ordinary.isResumableTurnErrorCandidate(signals, ordinary.item)).toBe(false);
    const h = harness();
    expect(h.isResumableTurnErrorCandidate(signals, h.item)).toBe(true);
    expect(h.onResumableTurnError('s', signals, h.item)).not.toBeNull();
    await h.run();
    expect(h.fallback).toHaveBeenCalledWith('s', 1, 1, true, expect.any(Function), undefined, undefined);
    expect(h.resume).toHaveBeenCalledOnce();
  });

  it.each([
    { reason: 'user_denied' }, { reason: 'context_overflow' },
    { sdkError: 'invalid_request' },
  ])('preserves explicit failures despite session-limit text %j', (override) => {
    expect(isBotCandidateUnavailable({ message: "You've hit your session limit", ...override })).toBe(false);
  });

  it.each(['switched', 'exhausted'])('routes a statusless server error through Bot fallback (%s)', async (outcome) => {
    const h = harness();
    const signals = { sdkError: 'server_error', message: 'Internal server error' };
    h.fallback.mockResolvedValue({ session: null, outcome });
    expect(h.isResumableTurnErrorCandidate(signals, h.item)).toBe(true);
    expect(h.onResumableTurnError('s', signals, h.item)).not.toBeNull();
    await h.run();
    expect(h.fallback).toHaveBeenCalledWith('s', 1, 1, true, expect.any(Function), undefined, undefined);
    expect(h.resume).toHaveBeenCalledTimes(outcome === 'switched' ? 1 : 0);
    if (outcome === 'exhausted') expect(h.finalize).toHaveBeenCalledWith('s', 1, { surfaceBanner: true });
  });

  it.each([
    { reason: 'pi-gateway-drop', message: 'Connection error.' },
    { reason: 'user_model_access_denied', sdkError: 'user_model_access_denied', errorStatus: 403 },
    { sdkError: 'user_model_access_denied' },
    { errorStatus: 403, message: 'Permission denied' },
    { reason: 'turn-failed', errorStatus: 403, message: 'Permission denied' },
    { errorStatus: 401 }, { errorStatus: 402 }, { errorStatus: 429 }, { errorStatus: 503 },
    { sdkError: 'authentication_failed' }, { sdkError: 'billing_error' },
    { message: 'model deepseek does not exist' }, { message: 'Failed to start agent' },
    { message: 'Selected model is at capacity. Please try a different model.' },
  ])('allows a different candidate for %j', (signals) => {
    expect(isBotCandidateUnavailable(signals)).toBe(true);
  });

  it.each([
    { reason: 'tool_use_loop_detected', message: 'Connection error.' },
    malformedToolMarkup,
    { reason: 'context_overflow', errorStatus: 503 },
    { reason: 'user_denied', errorStatus: 403, message: 'Permission denied' },
    { message: 'Permission denied' },
    { message: 'User rejected permission', errorStatus: 403 },
    { message: 'Approval required', errorStatus: 403 },
    { message: 'User rejected permission' }, { message: 'Tool business failure' },
    { sdkError: 'invalid_request', message: 'prompt too long' },
    { reason: 'user_denied', usageLimit: true },
    { codexErrorInfo: 'sessionBudgetExceeded', usageLimit: true, message: 'budget_exceeded' },
    { message: 'invalid encrypted content' }, { message: 'thread not found' },
  ])('does not reinterpret control or input failures %j', (signals) => {
    expect(isBotCandidateUnavailable(signals)).toBe(false);
  });

  const budgetExceeded = '429: {"message":"ExceededBudget: User=[REDACTED] over budget. Spend=0.0, Budget=0.0","type":"budget_exceeded","code":"429"}';
  it.each([
    { sdkError: 'rate_limit', message: 'Request failed: budget_exceeded' },
    { errorStatus: 429, message: 'You exceeded your current quota, please check your plan and billing details.' },
    { message: 'insufficient_quota' },
    { usageLimit: true, message: 'Usage limit reached' },
    { codexErrorInfo: 'usageLimitExceeded', message: 'Limit reached' },
  ])('allows configured backups after primary account exhaustion %j', (signals) => {
    expect(isBotCandidateUnavailable(signals)).toBe(true);
  });

  it.each([
    { errorStatus: 429, message: budgetExceeded },
    { errorStatus: 429, message: '{"error":{"type":"insufficient_balance_error"}}' },
    { message: '429: {"error":{"type":"insufficient_balance_error","message":"Insufficient balance"}}' },
    { errorStatus: 429, message: '{"error":{"type":"budget_exceeded","code":"insufficient_quota"}}' },
    { errorStatus: 429, message: '{"error":{"type":"insufficient_balance_error","code":"credit_balance_exhausted"}}' },
    { reason: 'request_budget_exceeded', errorStatus: 429, message: 'This request exceeds the available budget.' },
    { sdkError: 'rate_limit', errorStatus: 429, message: 'API Error: Request rejected (429) · Quota exceeded: this request exceeds the available budget.' },
  ])('stops model group and companion recovery on a gateway budget rejection: %j', (signals) => {
    const h = harness();
    expect(modelGroupFailureScope(signals)).toBeNull();
    expect(h.isResumableTurnErrorCandidate(signals, h.item)).toBe(false);
    expect(h.onResumableTurnError('s', signals, h.item)).toBeNull();
    expect(h.fallback).not.toHaveBeenCalled();
    expect(h.resume).not.toHaveBeenCalled();
  });

  it('allows companion fallback on a legacy request budget signal without a known HTTP status', () => {
    const signals = { reason: 'request_budget_exceeded', message: 'This request exceeds the available budget.' };
    const companion = harness();
    const ordinary = harness(false);
    expect(companion.isResumableTurnErrorCandidate(signals, companion.item)).toBe(true);
    expect(ordinary.isResumableTurnErrorCandidate(signals, ordinary.item)).toBe(false);
  });

  it.each([
    { errorStatus: 429, message: 'Too Many Requests' },
    { errorStatus: 429, message: 'rate limit exceeded, retry after 3s' },
    { sdkError: 'rate_limit', message: 'SDK error: rate_limit' },
  ])('still switches candidates for transient rate limiting %j', (signals) => {
    expect(isBotCandidateUnavailable(signals)).toBe(true);
  });

  it.each(['switched', 'exhausted', 'unchanged', 'failed'])('requires a different route after quota exhaustion: %s', async (outcome) => {
    const signals = { errorStatus: 429, message: 'insufficient_quota' };
    const ordinary = harness(false);
    expect(ordinary.isResumableTurnErrorCandidate(signals, ordinary.item)).toBe(false);
    const h = harness();
    h.fallback.mockResolvedValue({ session: null, outcome });
    expect(h.isResumableTurnErrorCandidate(signals, h.item)).toBe(true);
    expect(h.onResumableTurnError('s', signals, h.item)).not.toBeNull();
    await h.run();
    expect(h.fallback).toHaveBeenCalledWith('s', 1, 1, true, expect.any(Function), undefined, undefined);
    expect(h.resume).toHaveBeenCalledTimes(outcome === 'switched' ? 1 : 0);
    if (outcome !== 'switched') expect(h.finalize).toHaveBeenCalledWith('s', 1, { surfaceBanner: true });
  });

  const drop = { reason: 'pi-gateway-drop', message: 'Connection error.' };
  it('takes over an exhausted Pi route only for a host-identified Bot input', async () => {
    const ordinary = harness(false);
    expect(ordinary.isResumableTurnErrorCandidate(drop, ordinary.item)).toBe(false);
    expect(ordinary.onResumableTurnError('s', drop, ordinary.item)).toBeNull();
    expect(ordinary.guard).not.toHaveBeenCalled();
    const bot = harness();
    expect(bot.isResumableTurnErrorCandidate(drop, bot.item)).toBe(true);
    expect(bot.onResumableTurnError('s', drop, bot.item)).not.toBeNull();
    expect(bot.resume).not.toHaveBeenCalled();
    await bot.run();
    expect(bot.fallback).toHaveBeenCalledWith('s', 1, 1, true, expect.any(Function), undefined, 'pi-gateway-drop');
    expect(bot.resume).toHaveBeenCalledWith('s', 1);
  });

  it.each(['exhausted', 'failed', 'unchanged', 'superseded'])('returns the error without resending when fallback is %s', async (outcome) => {
    const h = harness();
    h.fallback.mockResolvedValue({ session: null, outcome });
    h.onResumableTurnError('s', drop, h.item);
    await h.run();
    expect(h.resume).not.toHaveBeenCalled();
    expect(h.finalize).toHaveBeenCalledWith('s', 1, { surfaceBanner: true });
  });

  it('retains ordinary network auto-resume without requiring a route change', async () => {
    const h = harness(false);
    h.fallback.mockResolvedValue({ session: null, outcome: 'unchanged' });
    expect(h.onResumableTurnError('s', { message: 'Connection error.' }, h.item)).toMatchObject({ recoveryAction: 'retry' });
    await h.run();
    expect(h.fallback).toHaveBeenCalledWith('s', 1, 1, false, expect.any(Function), undefined, undefined);
    expect(h.resume).toHaveBeenCalledOnce();
  });

  it('does not revive recovery after Stop or a newer user turn', async () => {
    const h = harness();
    h.fallback.mockImplementation(async () => { h.cancel(); return { session: null, outcome: 'switched' }; });
    h.onResumableTurnError('s', drop, h.item);
    await h.run();
    expect(h.resume).not.toHaveBeenCalled();
    expect(h.finalize).not.toHaveBeenCalled();
  });

  it('does not bypass the existing episode budget', () => {
    const h = harness();
    h.guard.mockReturnValue({ action: 'stop' } as ReturnType<typeof h.guard>);
    expect(h.onResumableTurnError('s', drop, h.item)).toBeNull();
    expect(h.fallback).not.toHaveBeenCalled();
  });

  const remoteClosed = { reason: 'remote_agent_closed', message: '[REMOTE_AGENT_EXPIRED] The task is no longer running on the other computer.' };
  it.each([
    remoteClosed,
    { reason: 'remote_agent_closed', message: '[REMOTE_AGENT_UNAVAILABLE] The agent on the other computer stopped (controller-gone).' },
    { reason: 'remote_agent_lost', message: '[REMOTE_AGENT_UNAVAILABLE] The agent on the other computer stopped (unreachable).' },
  ])('allows a different candidate when the remote agent of the route is gone %j', (signals) => {
    expect(isBotCandidateUnavailable(signals)).toBe(true);
  });

  it.each([
    { reason: 'user-revoked', message: '[REMOTE_AGENT_UNAVAILABLE] The agent on the other computer stopped (controller-disconnected).' },
    { reason: 'user-revoked', message: '[REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline' },
    { reason: 'remote_agent_restarted', message: '[REMOTE_AGENT_UNAVAILABLE] The provider process stopped; reconnecting to the original conversation.' },
    { message: '[REMOTE_AGENT_TIMEOUT] peer did not reply in time' },
    { message: '[REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE] cannot confirm send' },
  ])('keeps an owner disconnect, same-computer reconnect, or unconfirmed remote timeout out of the model chain %j', (signals) => {
    expect(isBotCandidateUnavailable(signals)).toBe(false);
    if (signals.reason !== 'remote_agent_restarted') {
      expect(modelGroupFailureScope(signals)).toBeNull();
    }
  });

  it.each([
    new Error('target device offline'),
    new Error('[DEVICE_OFFLINE] unavailable'),
    new Error('LAZY_CREATE_FAILED: target device offline'),
    Object.assign(new Error('unavailable'), { code: 'DEVICE_OFFLINE' }),
    Object.assign(new Error('unavailable'), { code: 'DEVICE_LINK_DEVICE_OFFLINE' }),
  ])('recognizes a confirmed offline device during startup (%s)', error => {
    const signals = modelGroupStartupSignals(error);
    if (!signals) throw new Error('missing startup failure signals');
    expect(isRemoteDeviceOffline(error)).toBe(true);
    expect(modelGroupFailureScope(signals)).toBe('connection');
    expect(isRemoteLocationUnavailableError(signals)).toBe(true);
    expect(modelGroupFailureCooldown(signals)).toEqual({ kind: 'device' });
    expect(modelGroupSwitchCause(signals, 'connection')).toBe('unavailable');
  });

  it.each([
    new Error('provider reported target device offline briefly'),
    new Error('[REMOTE_AGENT_TIMEOUT] target device offline'),
    Object.assign(new Error('target device offline'), { code: 'DEVICE_OFFLINE', inFlight: true }),
  ])('does not infer device failure from ambiguous messages (%s)', error => {
    expect(isRemoteDeviceOffline(error)).toBe(false);
  });

  it('classifies offline/denied/paused remote agent errors as connection+locationUnavailable and allows Bot fallback', () => {
    const offline = { message: '[REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline' };
    expect(modelGroupFailureScope(offline)).toBe('connection');
    expect(isRemoteLocationUnavailableError(offline)).toBe(true);
    expect(isBotCandidateUnavailable(offline)).toBe(true);
    expect(modelGroupSwitchCause(offline, 'connection')).toBe('unavailable');

    const sharePaused = { message: 'LAZY_CREATE_FAILED: [REMOTE_AGENT_SHARE_PAUSED] paused' };
    expect(modelGroupFailureScope(sharePaused)).toBe('connection');
    expect(isRemoteLocationUnavailableError(sharePaused)).toBe(true);
    expect(isBotCandidateUnavailable(sharePaused)).toBe(true);

    const budgetPaused = { message: '[REMOTE_AGENT_MEMBER_BUDGET_PAUSED] model budget paused' };
    expect(modelGroupFailureScope(budgetPaused)).toBe('model');
    expect(isRemoteLocationUnavailableError(budgetPaused)).toBe(false);
    expect(isBotCandidateUnavailable(budgetPaused)).toBe(true);

    const groupCooling = {
      message: '[REMOTE_AGENT_GROUP_COOLING] provider group members for this model are cooling down\nmodel=claude-fable-5-2\nresetAtMs=1900000000000',
    };
    expect(modelGroupFailureScope(groupCooling)).toBe('model');
    expect(isRemoteLocationUnavailableError(groupCooling)).toBe(false);
    expect(isBotCandidateUnavailable(groupCooling)).toBe(true);
    expect(modelGroupSwitchCause(groupCooling, 'model')).toBe('unavailable');

    const lazyGroupCooling = {
      reason: 'LAZY_CREATE_FAILED',
      message: 'LAZY_CREATE_FAILED: [REMOTE_AGENT_GROUP_COOLING] provider group members for this model are cooling down\nmodel=claude-fable-5-2\nresetAtMs=1900000000000',
    };
    expect(modelGroupFailureScope(lazyGroupCooling)).toBe('model');
    expect(modelGroupSwitchCause(lazyGroupCooling, 'model')).toBe('unavailable');
  });

  it('moves a Bot to its next route after the remote agent closed', async () => {
    const ordinary = harness(false);
    expect(ordinary.isResumableTurnErrorCandidate(remoteClosed, ordinary.item)).toBe(false);
    expect(ordinary.onResumableTurnError('s', remoteClosed, ordinary.item)).toBeNull();
    const h = harness();
    expect(h.isResumableTurnErrorCandidate(remoteClosed, h.item)).toBe(true);
    expect(h.onResumableTurnError('s', remoteClosed, h.item)).not.toBeNull();
    expect(h.rebuildLeases.get(h.liveSession)).toBe(1);
    await h.run();
    expect(h.fallback).toHaveBeenCalledWith('s', 1, 1, true, expect.any(Function), undefined, 'remote_agent_closed');
    expect(h.resume).toHaveBeenCalledOnce();
  });

  it('never retries the closed remote route itself when no other route exists', async () => {
    const h = harness();
    h.fallback.mockResolvedValue({ session: null, outcome: 'unchanged' });
    h.onResumableTurnError('s', remoteClosed, h.item);
    await h.run();
    expect(h.resume).not.toHaveBeenCalled();
    expect(h.finalize).toHaveBeenCalledWith('s', 1, { surfaceBanner: true });
  });

  it('moves a Bot on even when its route belongs to a provider group', async () => {
    const h = harness();
    h.groupMayHandle.mockReturnValue(true);
    expect(h.onResumableTurnError('s', remoteClosed, h.item)).not.toBeNull();
    await h.run();
    expect(h.fallback).toHaveBeenCalledWith('s', 1, 1, true, expect.any(Function), undefined, 'remote_agent_closed');
    expect(h.resume).toHaveBeenCalledOnce();
  });

  const overload = { reason: 'upstream-overload', message: 'Selected model is at capacity. Please try a different model.' };
  it('keeps the ordinary same-route retry for a Bot that has no other route', async () => {
    const h = harness();
    h.fallback.mockResolvedValue({ session: null, outcome: 'unchanged' });
    expect(h.onResumableTurnError('s', overload, h.item)).not.toBeNull();
    await h.run();
    expect(h.fallback).toHaveBeenCalledWith('s', 1, 1, true, expect.any(Function), undefined, 'upstream-overload');
    expect(h.resume).toHaveBeenCalledOnce();
  });

  it('does not retry the failed route after other configured routes were exhausted', async () => {
    const h = harness();
    h.fallback.mockResolvedValue({ session: null, outcome: 'exhausted' });
    h.onResumableTurnError('s', overload, h.item);
    await h.run();
    expect(h.resume).not.toHaveBeenCalled();
    expect(h.finalize).toHaveBeenCalledWith('s', 1, { surfaceBanner: true });
  });

  it.each([
    ['switched', false, true], ['unchanged', false, false], ['exhausted', false, false],
    ['unchanged', true, true], ['exhausted', true, false], ['failed', true, false], ['superseded', true, false],
  ] as const)('resumes a required route change after %s (same route retryable: %s) = %s', (outcome, retryable, expected) => {
    expect(canResumeAfterRuntimeFallback(true, { session: null, outcome }, retryable)).toBe(expected);
  });
});

it.each([
  ['{"error":{"code":"insufficient_quota"}}', true],
  ['{"error":{"code":"rate_limit_exceeded"}}', false],
])('classifies the connection scope of 429 %s', (message, expected) => {
  expect(isModelGroupConnectionOutOfCredit({ errorStatus: 429, message })).toBe(expected);
});

it.each([
  [{ reason: 'acp-agent-exited', message: 'The agent process ended unexpectedly.' }, true],
  [{ reason: 'acp-auth-required', message: 'The agent needs you to sign in again.' }, true],
  [{ reason: 'acp-overloaded', errorStatus: 529, message: 'The plugin engine service is currently overloaded.' }, true],
  [{ reason: 'acp-request-failed', errorStatus: 429, message: 'Rate limit exceeded' }, true],
  [{ reason: 'acp-request-failed', message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.' }, true],
  [{ reason: 'acp-request-failed', errorStatus: 404, message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.' }, true],
  [{ reason: 'acp-request-failed', errorStatus: 404, message: 'ACP session/prompt failed (-32603): Resource not found' }, false],
  [{ reason: 'acp-request-failed', message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Request contains an invalid argument.' }, true],
  [{ reason: 'acp-request-failed', errorStatus: 400, message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Request contains an invalid argument.' }, true],
  [{ reason: 'acp-request-failed', errorStatus: 400, providerId: 'acp-plugin:_root__other:dsh', message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Request contains an invalid argument.' }, false],
  [{ reason: 'acp-request-failed', errorStatus: 400, message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Invalid value at contents[0]' }, false],
  [{ reason: 'acp-request-failed', sdkError: 'invalid_request', message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Request contains an invalid argument.' }, false],
  [{ reason: 'acp-request-failed', message: 'ACP session/prompt failed (-32603): agent executor error: expected tool step at index 250, got CORTEX_STEP_TYPE_UNSPECIFIED' }, true],
  [{ reason: 'acp-request-failed', providerId: 'acp-plugin:_root__other:dsh', message: 'ACP session/prompt failed (-32603): agent executor error: expected tool step at index 250, got CORTEX_STEP_TYPE_UNSPECIFIED' }, false],
  [{ reason: 'acp-request-failed', message: 'User denied permission' }, false],
  [{ reason: 'acp-request-failed', message: 'Prompt too long for context window' }, false],
] as const)('classifies plugin engine failure %j for companion candidate fallback = %s', async (signals, expected) => {
  expect(isBotCandidateUnavailable(signals)).toBe(expected);
  const h = harness();
  expect(h.isResumableTurnErrorCandidate(signals, h.item)).toBe(expected);
});

it.each([
  ['the Antigravity upstream transient 404',
    { reason: 'acp-request-failed', message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.' },
    ACP_TRANSIENT_ENTITY_NOT_FOUND_AUTO_RESUME_REASON, 1],
  ['the Antigravity upstream transient 400',
    { reason: 'acp-request-failed', message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Request contains an invalid argument.' },
    ACP_TRANSIENT_INVALID_ARGUMENT_AUTO_RESUME_REASON, 1],
  ['the Antigravity executor missing-tool-step error',
    { reason: 'acp-request-failed', message: 'ACP session/prompt failed (-32603): agent executor error: expected tool step at index 250, got CORTEX_STEP_TYPE_UNSPECIFIED' },
    ACP_TRANSIENT_EXECUTOR_STEP_AUTO_RESUME_REASON, 1],
  ['an ACP gateway 503',
    { reason: 'acp-request-failed', errorStatus: 503, message: 'ACP session/prompt failed (-32603): 503 Service Unavailable' },
    'acp-request-failed', undefined],
] as const)('records %s so its resume follows the drain close only when CONTINUE-only', (_label, signals, reason, lease) => {
  const h = harness(false);
  expect(h.onResumableTurnError('s', signals, h.item)).toMatchObject({ reason, error: signals.message });
  expect(isContinuationOnlyAutoResumeReason(reason)).toBe(lease !== undefined);
  expect(h.rebuildLeases.get(h.liveSession)).toBe(lease);
});

describe('model group failure handling', () => {
  const retiredNimErrors = [
    ['structured provider status', { errorStatus: 410 }],
    ['Pi bodyless NIM response', { message: '410 status code (no body)' }],
    ['HTTP status line', { message: 'HTTP 410 Gone' }],
    ['API error prefix', { message: 'API Error: 410: Gone' }],
    ['NIM retirement response', {
      message: '410 {"title":"Gone","status":410,"detail":"The model has reached its end of life"}',
    }],
  ] as const;

  it.each([
    'Your entire account has exhausted its quota.',
    'The provider group has exhausted its quota.',
    'The plugin engine account has reached its usage limit.',
  ])('excludes and cools the whole ACP connection for %s', (message) => {
    const signals = { reason: 'acp-usage-limit', usageLimit: true, message };
    expect(modelGroupFailureScope(signals)).toBe('connection');
    expect(modelGroupFailureCooldown(signals)?.kind).toBe('connection');
  });

  it('cools only the failed ACP model for a quota error with no connection-wide evidence', () => {
    const signals = { reason: 'acp-usage-limit', usageLimit: true,
      message: 'ACP session/prompt failed (-32003): Quota exceeded: 429 个人额度已耗尽' };
    expect(modelGroupFailureCooldown(signals)).toEqual({ kind: 'model' });
  });

  it.each([
    ['a gateway 503', { errorStatus: 503 }, 'transient'],
    ['an embedded 410 number in an upstream message', { reason: 'turn-failed', message: 'The provider reports 410 generated tokens.' }, 'transient'],
    ['a leading token count', { message: '410 tokens remaining' }, 'transient'],
    ['a structured status taking priority over text', { errorStatus: 503, message: '410 status code (no body)' }, 'transient'],
    ['a local business error mentioning 410', { reason: 'WORKDIR_MISSING', message: 'The working directory report-410 is missing.' }, null],
    ['an overload', { reason: 'upstream-overload' }, 'overload'],
    ['an ACP overload', { reason: 'acp-overloaded', errorStatus: 529 }, 'overload'],
    ['a Codex serverOverloaded tag', { codexErrorInfo: 'serverOverloaded' }, 'overload'],
    ['an HTTP 529 overload', { errorStatus: 529 }, 'overload'],
    ['a capacity message', { message: 'Selected model is at capacity. Please try a different model.' }, 'overload'],
    ['translator-classified malformed tool markup', malformedToolMarkup, 'transient'],
    ['a provider 5xx', { reason: 'provider_server_error' }, 'transient'],
    ['a verified Codex SSE server error', { reason: 'upstream-server-error', message: 'The upstream model service returned a server error.' }, 'transient'],
    ['an idle upstream', { reason: 'upstream_response_idle_timeout' }, 'transient'],
    ['a turn without events', { reason: 'turn_no_event_timeout' }, 'transient'],
    ['a stalled Codex reconnect', { reason: 'codex_reconnect_stalled' }, 'transient'],
    ['an ACP agent exit mid-turn', { reason: 'acp-agent-exited', message: 'The agent process ended unexpectedly.' }, 'transient'],
    ['a short rate limit', { errorStatus: 429, sdkError: 'rate_limit' }, 'transient'],
    ['a short rate limit enriched with usageLimit by translator', { errorStatus: 429, sdkError: 'rate_limit', usageLimit: true, message: '429 Too Many Requests: rate_limit_exceeded' }, 'transient'],
    ['a Codex rateLimitExceeded tag', { codexErrorInfo: 'rateLimitExceeded', errorStatus: 429, usageLimit: true, message: 'Too Many Requests' }, 'transient'],
    ['a rate limit reported only as text', { message: 'rate limit exceeded' }, 'transient'],
    ['an unclassified upstream error', { message: 'weird upstream boom' }, 'transient'],
    ['an unclassified failed turn', { reason: 'turn-failed', message: 'weird upstream boom' }, 'transient'],
    ['out of credit', { errorStatus: 402 }, 'connection'],
    ['an account quota', { usageLimit: true }, 'connection'],
    ['a Claude subscription window limit with usageResetAt', { sdkError: 'rate_limit', usageLimit: true, usageResetAt: 1_900_000_000_000, message: "You've hit your session limit" }, 'connection'],
    ['a Codex usageLimitExceeded tag', { codexErrorInfo: 'usageLimitExceeded', errorStatus: 429, usageLimit: true, message: 'usage_limit_reached' }, 'connection'],
    ['a dead login', { reason: 'provider_auth_or_access' }, 'connection'],
    ['a Claude account on hold', { sdkError: 'account_on_hold',
      message: "Your account is on hold and can't use Claude Code. View details or appeal: https://claude.ai/restricted" }, 'connection'],
    ['an unauthorized key', { errorStatus: 401 }, 'connection'],
    ['an ACP model or pool quota', { reason: 'acp-usage-limit', usageLimit: true,
      message: 'ACP session/prompt failed (-32003): Quota exceeded: 429 个人额度已耗尽' }, 'model'],
    ['an ACP request failure with explicit quota exhaustion', { reason: 'acp-request-failed',
      message: 'ACP session/prompt failed (-32003): Quota exceeded: 429 个人额度已耗尽' }, 'model'],
    ['an ACP account quota', { reason: 'acp-usage-limit', message: 'Account quota exhausted' }, 'connection'],
    ['an ACP billing failure classified as quota', { reason: 'acp-usage-limit', message: '402 Payment Required' }, 'connection'],
    ['an ACP login failure classified as quota', { reason: 'acp-usage-limit', errorStatus: 401 }, 'connection'],
    ['an ACP unreachable connection classified as quota', { reason: 'acp-usage-limit', message: 'connect ECONNREFUSED' }, 'connection'],
    ['an ACP agent quota', { reason: 'acp-usage-limit' }, 'connection'],
    ['a dead key reported only as text', { sdkError: '401: {"code":"","message":"Invalid token (request id: x)","type":"AgnesAI_error"}',
      message: '401: {"code":"","message":"Invalid token (request id: x)","type":"AgnesAI_error"}' }, 'connection'],
    ['an OpenAI account pool with no account left', { message: 'No subscription account is available' }, 'connection'],
    ['every pooled account limited for this model', { message: '[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model' }, 'connection'],
    ['every pooled account busy', { message: '[SUBSCRIPTION_ACCOUNTS_FULL] every available subscription account has reached its concurrency limit' }, 'connection'],
    ['a task account that must sign in again', { message: '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The plugin engine account requires login' }, 'connection'],
    ['a task account still signing in', { message: '[SUBSCRIPTION_ACCOUNT_SIGNING_IN] The task subscription account is signing in' }, 'connection'],
    ['a startup refused for a login', { reason: 'LAZY_CREATE_FAILED', message: '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login' }, 'connection'],
    ['a startup refused for quota', { reason: 'REHYDRATE_FAILED', message: '[SUBSCRIPTION_ACCOUNT_LIMITED] The plugin engine account has reached its usage limit' }, 'connection'],
    ['a source that would not start for another reason', { reason: 'LAZY_CREATE_FAILED', message: 'spawn antigravity ENOENT' }, 'model'],
    ['a resume the host asks to retry shortly', { reason: 'REHYDRATE_FAILED', message: "REHYDRATE_FAILED: [CODEX_RESUME_NOT_READY] Codex can't resume this task right now. Try again shortly." }, 'transient'],
    ['a prefixed startup refused for a login', { reason: 'LAZY_CREATE_FAILED', message: 'LAZY_CREATE_FAILED: [SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login' }, 'connection'],
    ['a startup with a prompt too long for any source', { reason: 'LAZY_CREATE_FAILED', message: 'prompt too long' }, null],
    ['a missing working directory', { reason: 'WORKDIR_MISSING', message: 'working directory is missing' }, null],
    ['an unreadable buddy work directory at startup', { reason: 'LAZY_CREATE_FAILED',
      message: 'LAZY_CREATE_FAILED: [PRECONDITION_FAILED] [BOT_WORKDIR_UNAVAILABLE] 伙伴的工作目录不可用，请检查存放伙伴工作区的磁盘或权限' }, null],
    ['an unreadable buddy work directory with English errno text', { reason: 'LAZY_CREATE_FAILED',
      message: "LAZY_CREATE_FAILED: [PRECONDITION_FAILED] [BOT_WORKDIR_UNAVAILABLE] EACCES: permission denied, stat '/x/workspace'" }, null],
    ['a busy credential switch', { reason: 'CREDENTIAL_SWITCH_BUSY', message: 'another Codex task is running' }, null],
    ['a removed model', { reason: 'model_unavailable' }, 'model'],
    ['a restarted remote agent that did not recover', { reason: 'remote_agent_restarted' }, 'model'],
    ['Pi giving up after its own retries', { reason: 'pi-gateway-drop' }, 'model'],
    ['Pi certificate verification failed after native retries', { reason: 'tls-certificate-error' }, 'connection'],
    ['an engine that would not start', { reason: 'agent-start-failed' }, 'model'],
    ['a prompt too long for any source', { errorStatus: 400, message: 'prompt too long' }, null],
    ['a structured context error', { reason: 'turn-failed', codexErrorInfo: 'contextWindowExceeded' }, null],
    ['a statusless content block', { reason: 'turn-failed', message: 'content_policy_violation' }, 'safety-refusal'],
    ['a misalignment policy block', { codexErrorInfo: 'misalignmentPolicyViolation', errorStatus: 403 }, 'safety-refusal'],
    ['a provider safety refusal reason', { reason: 'provider-safety-refusal', errorStatus: 403, message: 'Output blocked by content filtering policy' }, 'safety-refusal'],
    ['a Claude safety refusal with an invalid request tag', { reason: 'provider-safety-refusal', sdkError: 'invalid_request', message: 'This request was flagged for possible cybersecurity risk.' }, 'safety-refusal'],
    ['an ordinary invalid request', { reason: 'turn-failed', sdkError: 'invalid_request', message: 'Invalid request parameters' }, null],
    ['an ordinary invalid request error', { reason: 'turn-failed', sdkError: 'invalid_request_error' }, null],
    ['a context length error alongside a refusal', { reason: 'provider-safety-refusal', sdkError: 'context_length_exceeded' }, null],
    ['a tool loop alongside a refusal', { reason: 'provider-safety-refusal', sdkError: 'invalid_request', toolLoop: true }, null],
    ['an output limit alongside a refusal', { reason: 'provider-safety-refusal', sdkError: 'invalid_request', outputLimit: true }, null],
    ['a rejected approval', { reason: 'acp-request-failed', message: 'User denied permission' }, null],
    ['a transient ACP upstream entity-not-found 404 without status', { reason: 'acp-request-failed', message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.' }, 'transient'],
    ['a transient ACP upstream entity-not-found 404 with status', { reason: 'acp-request-failed', errorStatus: 404, message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.' }, 'transient'],
    ['a transient ACP upstream invalid-argument 400 without status', { reason: 'acp-request-failed', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy', message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Request contains an invalid argument.' }, 'transient'],
    ['a transient ACP upstream invalid-argument 400 with status', { reason: 'acp-request-failed', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy', errorStatus: 400, message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Request contains an invalid argument.' }, 'transient'],
    ['an Antigravity stale model catalog is not eligible for generic model-group recovery', { reason: 'acp-request-failed', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy', message: 'ACP session/prompt failed (-32603): agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M535: model not found' }, null],
    ['a non-Antigravity engine reporting the same model key text', { reason: 'acp-request-failed', providerId: 'acp-plugin:_root__other:dsh', message: 'ACP session/prompt failed (-32603): agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M535: model not found' }, 'model'],
    ['a non-Antigravity ACP 400 with the same text', { reason: 'acp-request-failed', providerId: 'acp-plugin:_root__other:dsh', errorStatus: 400, message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Request contains an invalid argument.' }, null],
    ['a deterministic ACP invalid-argument 400 with field detail', { reason: 'acp-request-failed', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy', errorStatus: 400, message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Request contains an invalid argument: unsupported tool' }, null],
    ['an explicit invalid_request tag alongside Antigravity 400 text', { reason: 'acp-request-failed', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy', sdkError: 'invalid_request', message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Request contains an invalid argument.' }, null],
    ['a local permission denial', { sdkError: 'permission_error' }, null],
    ['a provider permission denial', { sdkError: 'permission_error', errorStatus: 403 }, 'model'],
    ['a malformed request', { reason: 'turn-failed', errorStatus: 422 }, null],
    ['an unknown control failure', { reason: 'user-cancelled' }, null],
  ] as const)('sorts %s', (_name, signals, scope) => {
    expect(modelGroupFailureScope(signals as never)).toBe(scope);
  });

  function groupHarness(policy: 'enabled' | 'disabled' = 'enabled', interruptedResumeEnabled = true, isBot = false) {
    const observeSleepDecision = vi.fn();
    const item = { clientId: 'input', createOpts: {} };
    const botFallbackInputs = new WeakSet<object>();
    if (isBot) botFallbackInputs.add(item.createOpts);
    const scheduled: Array<() => Promise<void>> = [];
    const delays: number[] = [];
    const fallback = vi.fn(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({ session: null, outcome: 'unchanged' }));
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const guard = new InterruptedTurnAutoResumeGuard({
      isEnabled: () => policy === 'disabled' || interruptedResumeEnabled,
      log,
      random: () => 0.5,
    });
    let lastDispatchedToken: number | undefined;
    const resume = vi.fn(async (sessionId: string, token: number, ..._extra: unknown[]) => {
      guard.noteAttemptEvent(sessionId, token);
      lastDispatchedToken = token;
      return 'resumed';
    });
    const finalize = vi.fn();
    const hooks = createInterruptedTurnAutoResumeHooks({
      observeSleepDecision,
      inputCoordinator: { isExecutionPaused: vi.fn(() => false), isAutoResumeAttemptCurrent: vi.fn(() => true),
        autoRetryLastError: resume },
      interruptedTurnAutoResumeGuard: guard,
      maybeApplySessionRuntimeFallback: fallback,
      autoResumeBookkeeping: {
        beginAttempt: vi.fn(), finalizeSuppressedError: finalize,
        schedule: (_id: string, _token: number, delay: number, run: (attempt: { isCurrent(): boolean }) => Promise<void>) => {
          delays.push(delay);
          scheduled.push(() => run({ isCurrent: () => true }));
        },
      },
      saveTurnStartedAtForDeferred: vi.fn(), beginSchedulerAutoResume: vi.fn(),
      pendingSessionRuntimeFallbackRebuilds: new WeakMap(),
      getStableSessionForTurnBoundary: () => ({}),
      pendingContinuationOnlyAutoResumeRebuilds: new WeakMap(),
      log,
      botFallbackInputs,
      modelGroupInputs: {
        get: (opts: object) => opts === item.createOpts ? policy : undefined,
        isInterruptedTurnAutoResumeEnabled: () => interruptedResumeEnabled,
      },
      providerGroupHeldErrors: { stash: vi.fn() }, providerGroupHeldTerminals: { stash: vi.fn() },
      pendingSchedulerAutoResumeRunBySession: new Map(), notifySchedulerAutoResumeFailed: vi.fn(),
      autoResumeAttemptToken: () => null,
    } as never);
    let lastResume: unknown;
    const fail = async (signals: Record<string, unknown>, onContinuedInput = false) => {
      const failedItem = onContinuedInput ? { ...item, autoResume: true, autoResumeInfo: lastResume } : item;
      const progress = (hooks.onResumableTurnError as (...args: unknown[]) => unknown)('s', signals, failedItem);
      lastResume = progress;
      if (!progress) return null;
      await scheduled.shift()!();
      const call = fallback.mock.calls.at(-1)!;
      return {
        progress,
        requireRouteChange: call[3],
        recovery: call[5] as { retrySameSource?: boolean; accountUnavailable: boolean; excludeCurrentModel?: true },
        fallbackReason: call[6],
      };
    };
    const failAfterText = async (signals: Record<string, unknown>) => {
      const steps = { interruptedTurnAutoResumeGuard: guard, autoResumeBookkeeping: { settleOutcome: vi.fn() } } as never;
      const turn = { source: 'claude-code', turnAttemptToken: lastDispatchedToken } as const;
      const session = { id: 's' };
      for (const text of ['<｜｜DSML｜｜ calls>', '<｜｜DSML｜｜ invoke name="Read">']) {
        noteAutoResumeProgress(steps, session, { ...turn, type: 'text', data: { text } });
      }
      settleAutoResumeAttemptOnTerminalError(steps, session, { ...turn, type: 'error', data: { ...signals, isTerminal: true } });
      return fail(signals, lastDispatchedToken !== undefined);
    };
    return { fail, failAfterText, fallback, delays, resume, finalize, log, observeSleepDecision, noteProgress: () => guard.noteProgress('s', lastDispatchedToken) };
  }

  it.each([
    ['disabled', false, 1], ['disabled', true, 2], ['enabled', false, 2],
  ] as const)('recovers repeated reconnect with group=%s progress=%s', async (policy, progress, expectedSends) => {
    const h = groupHarness(policy);
    const signals = { reason: 'codex_reconnect_stalled' };
    await h.fail(signals);
    if (progress) expect(h.noteProgress()).toBe(true);
    await h.fail(signals, true);
    expect(h.resume).toHaveBeenCalledTimes(expectedSends);
  });

  it('observes retry budget and immediate source switch without changing the recovery', async () => {
    const h = groupHarness();
    h.fallback.mockResolvedValueOnce({ session: null, outcome: 'switched' });
    expect(await h.fail({ errorStatus: 403, sdkError: 'permission_error' })).toMatchObject({
      requireRouteChange: true, progress: { recoveryAction: 'switch-source', attempt: 1 },
    });
    expect(h.observeSleepDecision.mock.calls).toEqual([
      ['would-not-count', { sessionId: 's', attempt: 1 }],
      ['would-not-switch', { sessionId: 's', attempt: 1 }],
    ]);
    expect(h.delays).toEqual([0]);
    expect(h.resume).toHaveBeenCalledOnce();
  });

  it('retries a transient failure on the same source twice before switching, and gives the new source its own retries', async () => {
    const h = groupHarness();
    const sameSource: boolean[] = [];
    for (let i = 0; i < 6; i += 1) {
      h.fallback.mockResolvedValueOnce({ session: null, outcome: i % 3 === 2 ? 'switched' : 'unchanged' });
      sameSource.push((await h.fail({ errorStatus: 503 }))!.recovery.retrySameSource === true);
    }
    expect(sameSource).toEqual([true, true, false, true, true, false]);
    expect(h.resume).toHaveBeenCalledTimes(6);
    expect(h.delays).toEqual([3000, 6000, 0, 3000, 6000, 0]);
  });

  it.each([false, true])('does not automatically resubmit Codex’s final tool-call warning (observed progress: %s)', async progress => {
    const h = groupHarness();
    if (progress) h.noteProgress();
    const message = 'stream disconnected before completion: Model output contains an unrecoverable tool call. Previously delivered tool calls must not be executed again on retry.';
    const queue = createAsyncQueue<AgentEvent>();
    translateErrorNotification({ threadId: 't', turnId: 'u', willRetry: false, error: { message, codexErrorInfo: 'other' } },
      queue, { rt: newCodexRuntimeState(), log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() } });
    queue.end();
    const events: AgentEvent[] = [];
    for await (const event of queue) events.push(event);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'error', source: 'codex', data: { message, isTerminal: true, willRetry: false } });
    const parsed = readTerminalTurnErrorSignals(events[0], events[0]);
    expect(await h.fail({ message: parsed.message, ...parsed.signals })).toBeNull();
    expect(h.resume).not.toHaveBeenCalled();
    expect(h.fallback).not.toHaveBeenCalled();
    expect(h.delays).toEqual([]);
  });

  it('keeps the retry count through malformed text and starts fresh after switching sources', async () => {
    const h = groupHarness();
    for (const attempt of [1, 2, 3, 1, 2, 3]) {
      const switching = attempt === 3;
      h.fallback.mockResolvedValueOnce({ session: null, outcome: switching ? 'switched' : 'unchanged' });
      expect(await h.failAfterText(malformedToolMarkup)).toMatchObject({
        progress: { attempt, recoveryAction: switching ? 'switch-source' : 'retry-source' },
        requireRouteChange: switching,
      });
    }
    expect(h.delays).toEqual([3000, 6000, 0, 3000, 6000, 0]);
  });

  it('keeps the ordinary retry bound when every attempt emits malformed text', async () => {
    const h = groupHarness('disabled');
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(await h.failAfterText(malformedToolMarkup)).toMatchObject({ progress: { attempt } });
    }
    expect(await h.failAfterText(malformedToolMarkup)).toBeNull();
    expect(h.resume).toHaveBeenCalledTimes(5);
  });

  it('keeps malformed tool markup on the existing non-model-group retry budget', async () => {
    const h = harness(false);
    const signals = malformedToolMarkup;
    expect(isBotCandidateUnavailable(signals)).toBe(false);
    expect(h.isResumableTurnErrorCandidate(signals, h.item)).toBe(true);
    expect(h.onResumableTurnError('s', signals, h.item)).toMatchObject({
      recoveryAction: 'retry', attempt: 1, maxAttempts: 5,
    });
    await h.run();
    expect(h.resume).toHaveBeenCalledWith('s', 1);
  });

  it('recovers a Pi turn that wrote a tool call as plain text in a model group', async () => {
    const logger: Parameters<typeof createPiTranslateContext>[0] = {
      trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => logger,
    };
    const ctx = createPiTranslateContext(logger);
    const queue = createAsyncQueue<AgentEvent>();
    const markup = '<｜DSML｜ calls><｜DSML｜ invoke name="Read"><｜DSML｜ parameter name="path" string="true">a.txt</｜DSML｜ parameter></｜DSML｜ invoke></｜DSML｜ calls>';
    const text = `先读取文件。\n${markup}`;
    try {
      translatePiEvent({ type: 'agent_start' }, queue, ctx);
      translatePiEvent({ type: 'message_start', message: { role: 'assistant' } }, queue, ctx);
      translatePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } }, queue, ctx);
      translatePiEvent({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
        content: [{ type: 'text', text }], usage: { input: 10, output: 5 } } }, queue, ctx);
      translatePiEvent({ type: 'agent_settled' }, queue, ctx);
      queue.end();
      const errors = (await Array.fromAsync(queue)).filter(event => event.type === 'error');
      expect(errors).toHaveLength(1);
      const data = errors[0].data as { reason?: string; message?: string };
      expect(data).toMatchObject(unexecutedToolMarkup);
      expect(modelGroupFailureScope(data)).toBe('transient');
      expect(isInterruptedTurnError(data)).toBe(true);
    } finally {
      disposePiTranslateContext(ctx);
    }
  });

  it('keeps Pi unexecuted tool markup through visible text and starts fresh after switching sources', async () => {
    const h = groupHarness();
    for (const attempt of [1, 2, 3, 1, 2, 3]) {
      const switching = attempt === 3;
      h.fallback.mockResolvedValueOnce({ session: null, outcome: switching ? 'switched' : 'unchanged' });
      expect(await h.failAfterText(unexecutedToolMarkup)).toMatchObject({
        progress: { attempt, recoveryAction: switching ? 'switch-source' : 'retry-source' },
        requireRouteChange: switching,
      });
    }
    expect(h.delays).toEqual([3000, 6000, 0, 3000, 6000, 0]);
  });

  it('keeps Pi unexecuted tool markup on the existing non-model-group retry budget', async () => {
    const h = harness(false);
    expect(isBotCandidateUnavailable(unexecutedToolMarkup)).toBe(false);
    expect(h.isResumableTurnErrorCandidate(unexecutedToolMarkup, h.item)).toBe(true);
    expect(h.onResumableTurnError('s', unexecutedToolMarkup, h.item)).toMatchObject({
      recoveryAction: 'retry', attempt: 1, maxAttempts: 5,
    });
    await h.run();
    expect(h.resume).toHaveBeenCalledWith('s', 1);
  });

  it('gives the same source a fresh retry after substantive output', async () => {
    const h = groupHarness();
    const signals = { errorStatus: 503 };
    await h.fail(signals);
    await h.fail(signals);
    expect(h.noteProgress()).toBe(true);
    expect(await h.fail(signals)).toMatchObject({ requireRouteChange: false, recovery: { retrySameSource: true } });
    expect(h.delays.at(-1)).toBe(3000);
  });

  it.each([
    ['an unclassified provider error', { message: 'weird upstream boom' }, 'failed'],
    ['a transient ACP request failure', { reason: 'acp-request-failed', message: 'Temporary upstream failure' }, 'failed'],
    ['translator-classified malformed tool markup', malformedToolMarkup, 'failed'],
    ['an interrupted stream', { reason: 'upstream-stream-interrupted', message: 'Response API in-stream error' }, 'failed'],
    ['a verified upstream server error', { reason: 'upstream-server-error', message: 'The upstream model service returned a server error.' }, 'overload'],
  ] as const)('retries twice and then switches on %s', async (_name, signals, expectedCause) => {
    const h = groupHarness('enabled', false);
    for (let retry = 0; retry < 2; retry += 1) {
      expect(await h.fail(signals)).toMatchObject({ requireRouteChange: false, progress: { recoveryAction: 'retry-source', attempt: retry + 1, maxAttempts: 2 }, recovery: { retrySameSource: true } });
    }
    h.fallback.mockResolvedValueOnce({
      session: null, outcome: 'switched', sourceSwitch: { from: 'Model · A', to: 'Model · B' },
    });
    expect(await h.fail(signals)).toMatchObject({ requireRouteChange: true, progress: { recoveryAction: 'switch-source' }, recovery: { retrySameSource: false } });
    expect(h.delays).toEqual([3000, 6000, 0]);
    expect(h.resume.mock.calls.at(-1)).toEqual(['s', 3, {
      agentSwitch: { from: 'Model · A', to: 'Model · B', cause: expectedCause },
    }]);
  });

  it('releases only the final route evaluation after two ACP retries', async () => {
    const h = groupHarness();
    const quota = { reason: 'acp-usage-limit', message: 'ACP session/prompt failed (-32003): Quota exceeded: 429 个人额度已耗尽' };
    const transient = { reason: 'acp-request-failed', message: 'ACP session/prompt failed (-32603): Internal error: OpenCode Go is active. Switch to an OpenCode Go model to keep going.' };
    h.fallback.mockResolvedValueOnce({ session: null, outcome: 'switched' });
    const first = await h.fail(quota);
    for (const attempt of [1, 2]) {
      expect(await h.fail(transient, true)).toMatchObject({ progress: { recoveryAction: 'retry-source', attempt } });
    }
    expect(h.finalize).not.toHaveBeenCalled();
    const modelGroupRecoveryStop = {
      stop: 'candidates-exhausted', candidates: [{ modelName: 'one', reason: 'limited' }, { modelName: 'two', reason: 'retryLimit' }],
    };
    h.fallback.mockResolvedValueOnce({ session: null, outcome: 'exhausted', modelGroupRecoveryStop });
    const last = await h.fail(transient, true);
    expect(h.finalize).toHaveBeenCalledExactlyOnceWith('s', 4, { surfaceBanner: true, modelGroupRecoveryStop });
    expect(first?.recovery).toMatchObject({ failureReason: 'limited', accountUnavailable: false });
    expect(last?.recovery).toMatchObject({ failureReason: 'retryLimit', accountUnavailable: false });
    expect(h.resume).toHaveBeenCalledTimes(3);
  });

  it('records budget exhaustion before trying another model-group candidate', async () => {
    const h = groupHarness();
    const quota = { reason: 'acp-usage-limit', message: 'Quota exceeded: 429 个人额度已耗尽' };
    const budget = MODEL_GROUP_LIMITS.candidates * 3;
    for (let index = 0; index < budget; index++) {
      h.fallback.mockResolvedValueOnce({ session: null, outcome: 'switched' });
      expect(await h.fail(quota)).toMatchObject({ requireRouteChange: true, recovery: { accountUnavailable: false } });
    }
    expect(await h.fail(quota)).toBeNull();
    expect(h.fallback).toHaveBeenCalledTimes(budget);
    expect(recoveryStopForError(quota)).toEqual({ stop: 'recovery-budget-exhausted', budget: 'episode' });
    expect(h.log.debug).toHaveBeenCalledWith('interrupted-turn auto-resume not granted',
      expect.objectContaining({ stop: 'recovery-budget-exhausted', budget: 'episode' }));
  });

  it('recognizes upstream-server-error for companion bot fallback and bounds disabled-group consecutive retries to 2', async () => {
    const signals = { reason: 'upstream-server-error', message: 'The upstream model service returned a server error.' };
    expect(isBotCandidateUnavailable(signals)).toBe(true);
    const h = groupHarness('disabled', true);
    expect(await h.fail(signals)).toMatchObject({
      requireRouteChange: false,
      progress: { attempt: 1, maxAttempts: 2 },
      recovery: { retrySameSource: true },
    });
    expect(await h.fail(signals)).toMatchObject({
      requireRouteChange: false,
      progress: { attempt: 2, maxAttempts: 2 },
      recovery: { retrySameSource: true },
    });
    expect(await h.fail(signals)).toBeNull();
    expect(h.resume).toHaveBeenCalledTimes(2);
  });

  it('retries a translator-enriched 429 twice on the same source before switching with cause overload', async () => {
    const h = groupHarness('enabled', false);
    const rateLimitSignals = {
      errorStatus: 429,
      sdkError: 'rate_limit',
      usageLimit: true,
      codexErrorInfo: 'rateLimitExceeded',
      message: '429 Too Many Requests: rate_limit_exceeded',
    };
    for (let retry = 0; retry < 2; retry += 1) {
      expect(await h.fail(rateLimitSignals)).toMatchObject({
        requireRouteChange: false,
        progress: { recoveryAction: 'retry-source', attempt: retry + 1, maxAttempts: 2 },
        recovery: { retrySameSource: true, accountUnavailable: false },
      });
    }
    h.fallback.mockResolvedValueOnce({
      session: null, outcome: 'switched', sourceSwitch: { from: 'GPT · A', to: 'GPT · B' },
    });
    expect(await h.fail(rateLimitSignals)).toMatchObject({
      requireRouteChange: true,
      progress: { recoveryAction: 'switch-source' },
      recovery: { retrySameSource: false, accountUnavailable: false },
    });
    expect(h.resume.mock.calls.at(-1)).toEqual(['s', 3, {
      agentSwitch: { from: 'GPT · A', to: 'GPT · B', cause: 'overload' },
    }]);
  });

  it.each([
    { codexErrorInfo: 'misalignmentPolicyViolation', errorStatus: 403, message: 'Forbidden' },
    { reason: 'provider-safety-refusal', sdkError: 'invalid_request', message: 'This request was flagged for possible cybersecurity risk.' },
    { reason: 'provider-safety-refusal', sdkError: 'invalid_request_error', errorStatus: 400, message: 'Output blocked by content filtering policy' },
    { reason: 'provider-safety-refusal', errorStatus: 403, message: 'Output blocked by content filtering policy' },
    { errorStatus: 403, message: '{"error":{"code":"safety_violation","message":"Blocked"}}' },
  ])('switches immediately to a different model on safety refusal for auto-switch Smart Routing while keeping bot pool and disabled routes off (%j)', async (signals) => {
    expect(isBotCandidateUnavailable(signals)).toBe(false);

    const enabled = groupHarness('enabled', false);
    enabled.fallback.mockResolvedValueOnce({
      session: null,
      outcome: 'switched',
      sourceSwitch: { from: 'GPT-5.4 · OpenAI', to: 'Claude Opus 4.6 · Anthropic' },
    });
    expect(await enabled.fail(signals)).toMatchObject({
      requireRouteChange: true,
      progress: { recoveryAction: 'switch-source' },
      fallbackReason: 'provider_safety_refusal',
      recovery: {
        retrySameSource: false,
        accountUnavailable: false,
        excludeCurrentModel: true,
      },
    });
    expect(enabled.delays).toEqual([0]);
    expect(enabled.resume).toHaveBeenCalledOnce();

    enabled.noteProgress();
    enabled.fallback.mockResolvedValueOnce({ session: null, outcome: 'exhausted' });
    expect(await enabled.fail(signals, true)).toMatchObject({
      requireRouteChange: true,
      recovery: { retrySameSource: false, excludeCurrentModel: true },
    });
    expect(enabled.finalize).toHaveBeenCalledWith('s', 2, { surfaceBanner: true });

    const disabled = groupHarness('disabled', true);
    expect(await disabled.fail(signals)).toBeNull();
    expect(disabled.resume).not.toHaveBeenCalled();
  });

  it('never retries a safety refusal on the same model even with an ordinarily retryable status, and keeps other deterministic failures visible', async () => {
    const disabled = groupHarness('disabled', true);
    expect(await disabled.fail({ codexErrorInfo: 'cyberPolicy', errorStatus: 503 })).toBeNull();
    expect(disabled.resume).not.toHaveBeenCalled();

    const enabled = groupHarness('enabled', true);
    expect(await enabled.fail({ codexErrorInfo: 'contextWindowExceeded', errorStatus: 503 })).toBeNull();
    expect(enabled.resume).not.toHaveBeenCalled();
  });

  it.each(['exhausted', 'failed', 'unchanged'])('surfaces the error after two retries when choosing a new source returns %s', async outcome => {
    const h = groupHarness();
    const signals = { errorStatus: 503 };
    await h.fail(signals);
    await h.fail(signals);
    h.fallback.mockResolvedValueOnce({ session: null, outcome });
    await h.fail(signals);
    expect(h.resume).toHaveBeenCalledTimes(2);
    expect(h.finalize).toHaveBeenCalledWith('s', 3, { surfaceBanner: true });
  });

  it('keeps same-source continuation for a disabled model group without invoking catalog fallback', async () => {
    const h = groupHarness('disabled');
    const signals = { errorStatus: 503 };
    await h.fail(signals);
    expect(await h.fail(signals)).toMatchObject({ requireRouteChange: false, recovery: { retrySameSource: true } });
    expect(h.resume).toHaveBeenCalledTimes(2);
  });

  it.each([
    { errorStatus: 503 },
    malformedToolMarkup,
  ])('a disabled model group does not inherit global fallback when interrupted-turn resume is off (%j)', async signals => {
    const h = groupHarness('disabled', false);
    expect(isInterruptedTurnError(signals)).toBe(true);
    expect(await h.fail(signals)).toBeNull();
    expect(h.resume).not.toHaveBeenCalled();
  });

  it.each(retiredNimErrors)('does not switch sources for %s when automatic switching is disabled', async (_name, signals) => {
    const h = groupHarness('disabled');
    expect(await h.fail(signals)).toBeNull();
    expect(h.fallback).not.toHaveBeenCalled();
    expect(h.resume).not.toHaveBeenCalled();
    expect(h.delays).toEqual([]);
  });

  it.each(['switched', 'unchanged', 'exhausted'] as const)('requires a new source for a confirmed Codex request budget error when fallback is %s', async outcome => {
    const h = groupHarness();
    h.fallback.mockResolvedValueOnce({
      session: null, outcome,
      ...(outcome === 'switched' && { sourceSwitch: { from: 'A', to: 'B' } }),
    });
    const result = await h.fail({ reason: 'request_budget_exceeded', message: 'This request exceeds the available budget.' });
    expect(result).toMatchObject({ requireRouteChange: true, recovery: { retrySameSource: false, accountUnavailable: true } });
    expect(h.delays).toEqual([0]);
    if (outcome === 'switched') {
      expect(h.resume.mock.calls).toEqual([['s', 1, { agentSwitch: { from: 'A', to: 'B', cause: 'usage-limit' } }]]);
    } else {
      expect(h.resume).not.toHaveBeenCalled();
      expect(h.finalize).toHaveBeenCalledWith('s', 1, { surfaceBanner: true });
    }
  });

  it.each([
    ['a removed model', { reason: 'model_unavailable' }, false],
    ['Pi certificate verification failed', { reason: 'tls-certificate-error' }, true],
    ['out of credit', { errorStatus: 402 }, true],
  ] as const)('switches source at once on %s, skipping the connection only when it is the connection that failed', async (_name, signals, wholeConnection) => {
    const h = groupHarness();
    const { requireRouteChange, recovery } = (await h.fail(signals))!;
    expect(requireRouteChange).toBe(true);
    expect(recovery).toMatchObject({ retrySameSource: false, accountUnavailable: wholeConnection });
    expect(h.delays).toEqual([0]);
  });

  it.each(retiredNimErrors)('switches directly to another model for %s without disabling the connection', async (_name, signals) => {
    expect(modelGroupFailureScope(signals)).toBe('model');
    expect(modelGroupSwitchCause(signals, 'model')).toBe('unavailable');

    const h = groupHarness('enabled', false);
    h.fallback.mockResolvedValueOnce({
      session: null,
      outcome: 'switched',
      sourceSwitch: { from: 'Pi · NVIDIA NIM', to: 'GPT · B' },
    });
    expect(await h.fail(signals)).toMatchObject({
      requireRouteChange: true,
      progress: { recoveryAction: 'switch-source' },
      recovery: { retrySameSource: false, accountUnavailable: false },
    });
    expect(h.delays).toEqual([0]);
    expect(h.resume.mock.calls.at(-1)).toEqual(['s', 1, {
      agentSwitch: { from: 'Pi · NVIDIA NIM', to: 'GPT · B', cause: 'unavailable' },
    }]);
  });

  it.each([
    ['an account quota', { usageLimit: true }, 'usage-limit'],
    ['a dead login', { reason: 'provider_auth_or_access' }, 'auth'],
    ['a removed model', { reason: 'model_unavailable' }, 'unavailable'],
    ['a dead key reported only as text', { message: '401: {"message":"Invalid token"}' }, 'auth'],
    ['a task account that must sign in again', { reason: 'LAZY_CREATE_FAILED', message: '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] requires login' }, 'auth'],
    ['a task account at its limit', { reason: 'REHYDRATE_FAILED', message: '[SUBSCRIPTION_ACCOUNT_LIMITED] usage limit' }, 'usage-limit'],
  ] as const)('says on the continuation which source it moved to after %s', async (_name, signals, cause) => {
    const h = groupHarness();
    h.fallback.mockResolvedValueOnce({ session: null, outcome: 'switched', sourceSwitch: { from: 'Claude · A', to: 'GPT · B' } });
    expect(await h.fail(signals)).toMatchObject({ progress: { recoveryAction: 'switch-source' } });
    expect(h.resume.mock.calls.at(-1)).toEqual(['s', 1, { agentSwitch: { from: 'Claude · A', to: 'GPT · B', cause } }]);
  });

  it('records nothing extra when the source stayed', async () => {
    const h = groupHarness();
    await h.fail({ errorStatus: 503 });
    expect(h.resume.mock.calls.at(-1)).toEqual(['s', 1]);
  });

  it('retries the same model twice on overload before switching with cause overload, then gives the next source its own retries', async () => {
    const h = groupHarness('enabled', false);
    const signals = { reason: 'upstream-overload', message: 'Selected model is at capacity. Please try a different model.' };

    for (let retry = 0; retry < 2; retry += 1) {
      expect(await h.fail(signals)).toMatchObject({
        progress: { recoveryAction: 'retry-source', attempt: retry + 1, maxAttempts: 2 },
        requireRouteChange: false,
        recovery: { retrySameSource: true, accountUnavailable: false },
      });
    }
    expect(h.delays).toEqual([3000, 6000]);

    h.fallback.mockResolvedValueOnce({
      session: null, outcome: 'switched', sourceSwitch: { from: 'GPT · A', to: 'GPT · B' },
    });
    expect(await h.fail(signals)).toMatchObject({
      progress: { recoveryAction: 'switch-source' },
      requireRouteChange: true,
      recovery: { retrySameSource: false, accountUnavailable: false },
    });
    expect(h.delays).toEqual([3000, 6000, 0]);
    expect(h.resume.mock.calls.at(-1)).toEqual(['s', 3, {
      agentSwitch: { from: 'GPT · A', to: 'GPT · B', cause: 'overload' },
    }]);

    for (let retry = 0; retry < 2; retry += 1) {
      expect(await h.fail(signals)).toMatchObject({
        requireRouteChange: false,
        recovery: { retrySameSource: true, accountUnavailable: false },
      });
    }
    h.fallback.mockResolvedValueOnce({ session: null, outcome: 'exhausted' });
    await h.fail(signals);
    expect(h.delays).toEqual([3000, 6000, 0, 3000, 6000, 0]);
    expect(h.resume).toHaveBeenCalledTimes(5);
    expect(h.finalize).toHaveBeenCalledWith('s', 6, { surfaceBanner: true });
  });

  it.each(['exhausted', 'unchanged'] as const)(
    'retries a sole source twice on overload then surfaces the error when route returns %s',
    async outcome => {
      const h = groupHarness('enabled', false);
      const signals = { reason: 'upstream-overload', errorStatus: 529 };
      h.fallback.mockResolvedValue({ session: null, outcome });

      await h.fail(signals);
      await h.fail(signals);
      expect(h.resume).toHaveBeenCalledTimes(2);
      expect(h.resume.mock.calls[0]).toEqual(['s', 1]);
      expect(h.resume.mock.calls[1]).toEqual(['s', 2]);
      expect(h.delays).toEqual([3000, 6000]);

      await h.fail(signals);
      expect(h.resume).toHaveBeenCalledTimes(2);
      expect(h.delays).toEqual([3000, 6000, 0]);
      expect(h.finalize).toHaveBeenCalledWith('s', 3, { surfaceBanner: true });

      const progressed = groupHarness('enabled', false);
      progressed.fallback.mockResolvedValue({ session: null, outcome });
      await progressed.fail(signals);
      await progressed.fail(signals);
      expect(progressed.noteProgress()).toBe(true);
      await progressed.fail(signals);
      expect(progressed.resume).toHaveBeenCalledTimes(3);
      expect(progressed.finalize).not.toHaveBeenCalled();
    },
  );

  it('retries acp-agent-exited in place with backoff on a sole model-group source and logs the effective schedule delay', async () => {
    const h = groupHarness('enabled', false);
    const signals = { reason: 'acp-agent-exited', message: 'The agent process ended unexpectedly.' };
    h.fallback.mockResolvedValue({ session: null, outcome: 'exhausted' });

    await h.fail(signals);
    await h.fail(signals);
    expect(h.resume).toHaveBeenCalledTimes(2);
    expect(h.finalize).not.toHaveBeenCalled();
    expect(h.delays).toEqual([3000, 6000]);

    await h.fail(signals);
    expect(h.resume).toHaveBeenCalledTimes(2);
    expect(h.delays).toEqual([3000, 6000, 0]);
    expect(h.finalize).toHaveBeenCalledWith('s', 3, { surfaceBanner: true });

    const loggedDelays = h.log.info.mock.calls
      .filter(([msg]) => msg === 'interrupted-turn auto-resume scheduled')
      .map(([, meta]) => (meta as { delayMs?: number })?.delayMs);
    expect(loggedDelays).toEqual([3000, 6000, 0]);
  });

  it.each([
    ['expedites when a sibling account is ready', undefined, () => Promise.resolve(true), 1, 1],
    ['keeps normal backoff when no sibling account is ready', undefined, () => Promise.resolve(false), 1, 0],
    ['keeps normal backoff when the probe rejects', undefined, () => Promise.reject(new Error('probe failed')), 1, 0],
    ['expedites same-model sibling account switch during Smart Routing same-source overload retries', 'enabled' as const, () => Promise.resolve(true), 1, 1],
  ])('%s on upstream overload', async (_label, modelGroupPolicy, probeFactory, expectedProbes, expectedReschedules) => {
    const canSwitchAccountNow = vi.fn(() => probeFactory());
    const rescheduleWaitingDelay = vi.fn(() => true);
    const guard = new InterruptedTurnAutoResumeGuard({
      isEnabled: () => true,
      log: { debug: vi.fn(), warn: vi.fn() },
      random: () => 0.5,
    });
    const item = { clientId: 'i1', createOpts: {} } as never;
    const modelGroupMap = new WeakMap<object, 'enabled' | 'disabled'>();
    if (modelGroupPolicy) modelGroupMap.set((item as { createOpts: object }).createOpts, modelGroupPolicy);
    const hooks = createInterruptedTurnAutoResumeHooks({
      inputCoordinator: {
        isExecutionPaused: () => false,
        isAutoResumeAttemptCurrent: () => true,
        autoRetryLastError: vi.fn(async () => 'resumed' as const),
      },
      interruptedTurnAutoResumeGuard: guard,
      autoResumeBookkeeping: {
        takeDeferredError: vi.fn(() => null),
        surfaceSuppressedError: vi.fn(() => false),
        flushSuppressedError: vi.fn(() => false),
        beginAttempt: vi.fn(),
        schedule: vi.fn(),
        rescheduleWaitingDelay,
        finalizeSuppressedError: vi.fn(() => true),
        abandonUnconfirmedPersistedResume: vi.fn(() => true),
        surfaceSuppressedErrorForRetry: vi.fn(() => true),
      },
      botFallbackInputs: new WeakSet<object>(),
      ...(modelGroupPolicy ? {
        modelGroupInputs: {
          get: (createOpts: object) => modelGroupMap.get(createOpts),
          isInterruptedTurnAutoResumeEnabled: () => true,
        },
      } : {}),
      canSwitchAccountNow,
      saveTurnStartedAtForDeferred: vi.fn(),
      beginSchedulerAutoResume: vi.fn(),
      getStableSessionForTurnBoundary: () => null,
      pendingContinuationOnlyAutoResumeRebuilds: new WeakMap(),
      maybeApplySessionRuntimeFallback: vi.fn(async () => ({ session: null, outcome: 'unchanged' as const })),
      pendingSessionRuntimeFallbackRebuilds: new WeakMap(),
      providerGroupHeldErrors: { stash: vi.fn() },
      providerGroupHeldTerminals: { stash: vi.fn() },
      pendingSchedulerAutoResumeRunBySession: new Map(),
      notifySchedulerAutoResumeFailed: vi.fn(),
      autoResumeAttemptToken: () => null,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });
    const result = hooks.onResumableTurnError(
      's1',
      { reason: 'upstream-overload', message: 'Selected model is at capacity.' },
      item,
    );
    expect(result).toBeTruthy();
    await Promise.resolve();
    await Promise.resolve();
    expect(canSwitchAccountNow).toHaveBeenCalledTimes(expectedProbes);
    expect(rescheduleWaitingDelay).toHaveBeenCalledTimes(expectedReschedules);
    if (expectedReschedules > 0) {
      expect(rescheduleWaitingDelay).toHaveBeenCalledWith('s1', 1, ACCOUNT_SWITCH_RESUME_DELAY_MS);
    }
  });

  it.each([
    ['usage limit', { reason: 'rate_limit', errorStatus: 429, usageLimit: true }],
    ['auth failure', { sdkError: 'authentication_failed', errorStatus: 401 }],
  ])('does not loop same-source retries for a companion when Smart Routing autoSwitch is disabled (%s)', async (_label, signals) => {
    const h = groupHarness('disabled', true, true);
    expect(await h.fail(signals)).toBeNull();
    expect(h.fallback).not.toHaveBeenCalled();
    expect(h.resume).not.toHaveBeenCalled();
    expect(h.delays).toEqual([]);
  });

  it('classifies REMOTE_AGENT_GROUP_USAGE_LIMIT and provider-rejected-before-dispatch accurately', () => {
    expect(modelGroupFailureScope({
      reason: 'turn-failed',
      providerGroupUsageLimit: { resetAtMs: null },
      message: 'all computers limited',
    })).toBe('connection');
    expect(modelGroupFailureScope({
      reason: 'turn-failed',
      message: '[REMOTE_AGENT_GROUP_USAGE_LIMIT] exhausted',
    })).toBe('connection');
    expect(modelGroupFailureScope({
      reason: 'provider-rejected-before-dispatch',
      errorStatus: 429,
      usageLimit: true,
      message: 'quota exceeded',
    })).toBe('connection');
    expect(modelGroupFailureScope({
      reason: 'provider-rejected-before-dispatch',
      message: 'acp-image-prompt-too-large',
    })).toBeNull();
  });

  it('treats ACP 404 Requested entity was not found as recoverable transient candidate failure', () => {
    const withStatus = {
      reason: 'acp-request-failed',
      errorStatus: 404,
      message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
    };
    const statusless = {
      reason: 'acp-request-failed',
      message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
    };
    expect(isBotCandidateUnavailable(withStatus)).toBe(true);
    expect(isBotCandidateUnavailable(statusless)).toBe(true);
    expect(isBotCandidateUnavailable({
      reason: 'user_denied',
      errorStatus: 404,
      message: 'Requested entity was not found.',
    })).toBe(false);
    expect(isBotCandidateUnavailable({ message: 'thread not found' })).toBe(false);
    expect(modelGroupFailureScope(withStatus)).toBe('transient');
    expect(modelGroupFailureScope({
      reason: 'acp-request-failed',
      errorStatus: 404,
      message: 'HTTP 404: model does not exist',
    })).toBe('model');
  });

  it.each([
    [
      'transient 404s',
      'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      ACP_TRANSIENT_ENTITY_NOT_FOUND_AUTO_RESUME_REASON,
      ACP_TRANSIENT_ENTITY_NOT_FOUND_MAX_CONSECUTIVE_ATTEMPTS,
    ],
    [
      'transient 400s',
      'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Request contains an invalid argument.',
      ACP_TRANSIENT_INVALID_ARGUMENT_AUTO_RESUME_REASON,
      ACP_TRANSIENT_INVALID_ARGUMENT_MAX_CONSECUTIVE_ATTEMPTS,
    ],
    [
      'executor missing-tool-step errors',
      'ACP session/prompt failed (-32603): agent executor error: expected tool step at index 250, got CORTEX_STEP_TYPE_UNSPECIFIED',
      ACP_TRANSIENT_EXECUTOR_STEP_AUTO_RESUME_REASON,
      ACP_TRANSIENT_EXECUTOR_STEP_MAX_CONSECUTIVE_ATTEMPTS,
    ],
  ])('rebuilds broken Antigravity ACP runtime and stops after 2 consecutive %s', async (_label, transientMsg, expectedReason, expectedMaxAttempts) => {
    const AGY_PROVIDER = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const sid = 'agy-s1';
    const guard = new InterruptedTurnAutoResumeGuard({
      isEnabled: () => true,
      log: { debug: vi.fn(), warn: vi.fn() },
      now: () => 10_000,
      random: () => 0.5,
    });
    const pendingRuntimeRebuildAutoResumes = new WeakMap<object, number>();
    const pendingSessionRuntimeFallbackRebuilds = new WeakMap<object, number>();
    let liveSession: { id: string; incarnation: number } | null = { id: sid, incarnation: 1 };
    const closedIncarnations: number[] = [];
    const resumedOnIncarnations: Array<{ incarnation: number | null; resumeSessionId: string }> = [];
    const scheduledRuns: Array<{ token: number; run: () => Promise<void> }> = [];
    let currentToken: number | null = null;
    let liveScheduleToken: number | null = null;

    const closeSessionForRebuild = vi.fn(async () => {
      const closing = liveSession;
      if (!closing) return;
      expect(shouldPreserveRuntimeFallbackAutoResume({
        closeReason: 'runtime-refresh',
        leasedAttemptToken: pendingSessionRuntimeFallbackRebuilds.get(closing),
        guardIsCurrentAttempt: currentToken !== null && guard.isCurrentAttempt(sid, currentToken),
        bookIsCurrentAttempt: currentToken !== null,
        coordinatorAttemptToken: currentToken,
        isAutoResumePending: true,
        hasLiveSchedule: liveScheduleToken === currentToken,
      })).toBe(true);
      closedIncarnations.push(closing.incarnation);
      liveSession = null;
    });

    const hooks = createInterruptedTurnAutoResumeHooks<{ id: string; incarnation: number }>({
      inputCoordinator: {
        isExecutionPaused: () => false,
        isAutoResumeAttemptCurrent: (_id, token) => token === currentToken,
        autoRetryLastError: vi.fn(async () => {
          expect(liveSession).toBeNull();
          const nextIncarnation = closedIncarnations.length + 1;
          liveSession = { id: sid, incarnation: nextIncarnation };
          resumedOnIncarnations.push({ incarnation: nextIncarnation, resumeSessionId: 'agy-native-1' });
          return 'resumed' as const;
        }),
      },
      interruptedTurnAutoResumeGuard: guard,
      autoResumeBookkeeping: {
        takeDeferredError: vi.fn(),
        surfaceSuppressedError: vi.fn(),
        flushSuppressedError: vi.fn(),
        beginAttempt: (_id, token) => { currentToken = token; },
        schedule: (_id, token, _delay, run) => {
          liveScheduleToken = token;
          scheduledRuns.push({
            token,
            run: async () => {
              await run?.({ isCurrent: () => currentToken === token });
              if (liveScheduleToken === token) liveScheduleToken = null;
            },
          });
        },
        finalizeSuppressedError: vi.fn(),
        abandonUnconfirmedPersistedResume: vi.fn(),
        surfaceSuppressedErrorForRetry: vi.fn(),
      },
      botFallbackInputs: new WeakSet(),
      saveTurnStartedAtForDeferred: vi.fn(),
      beginSchedulerAutoResume: vi.fn(),
      getStableSessionForTurnBoundary: () => liveSession,
      pendingContinuationOnlyAutoResumeRebuilds: new WeakMap(),
      pendingRuntimeRebuildAutoResumes,
      closeSessionForRebuild,
      maybeApplySessionRuntimeFallback: vi.fn(async () => ({ session: null, outcome: 'unchanged' as const })),
      pendingSessionRuntimeFallbackRebuilds,
      providerGroupHeldErrors: { stash: vi.fn() },
      providerGroupHeldTerminals: { stash: vi.fn() },
      pendingSchedulerAutoResumeRunBySession: new Map(),
      notifySchedulerAutoResumeFailed: vi.fn(),
      autoResumeAttemptToken: () => null,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    const freshItem = {
      clientId: 'u-fresh',
      createOpts: { agentKind: 'acp' as const, providerId: AGY_PROVIDER, workingDir: '/w', model: 'gemini-4-neon' },
    } as never;
    expect(hooks.canRecoverTurn({ reason: 'acp-request-failed', message: transientMsg, hasRecoverableSessionContext: false }, freshItem)).toBe(false);
    expect(hooks.onResumableTurnError!(sid, { reason: 'acp-request-failed', message: transientMsg, hasRecoverableSessionContext: false }, freshItem)).toBeNull();

    const attempt1 = hooks.onResumableTurnError!(
      sid,
      { reason: 'acp-request-failed', message: transientMsg, hasRecoverableSessionContext: true },
      freshItem,
    );
    expect(attempt1).toMatchObject({
      reason: expectedReason,
      attempt: 1,
      maxAttempts: expectedMaxAttempts,
    });
    const drainingSession = liveSession!;
    expect(shouldPreserveWaitingRuntimeRebuildAutoResume({
      closeReason: 'unexpected',
      closedByRuntime: true,
      leasedAttemptToken: pendingRuntimeRebuildAutoResumes.get(drainingSession),
      guardIsCurrentAttempt: guard.isCurrentAttempt(sid, 1),
      bookIsCurrentAttempt: currentToken === 1,
      coordinatorAttemptToken: currentToken,
      hasLiveSchedule: liveScheduleToken === 1,
    })).toBe(true);
    closedIncarnations.push(drainingSession.incarnation);
    liveSession = null;

    await scheduledRuns.shift()!.run();
    expect(closeSessionForRebuild).not.toHaveBeenCalled();
    expect(resumedOnIncarnations).toEqual([{ incarnation: 2, resumeSessionId: 'agy-native-1' }]);

    guard.noteAttemptEvent(sid, 1);
    guard.noteAttemptSettled(sid, 1);
    const resumedItem = {
      clientId: 'u-resumed',
      createOpts: {
        agentKind: 'acp' as const,
        providerId: AGY_PROVIDER,
        workingDir: '/w',
        model: 'gemini-4-neon',
        resumeSessionId: 'agy-native-1',
      },
    } as never;
    const attempt2 = hooks.onResumableTurnError!(
      sid,
      { reason: 'acp-request-failed', message: transientMsg, hasRecoverableSessionContext: false },
      resumedItem,
    );
    expect(attempt2).toMatchObject({
      reason: expectedReason,
      attempt: 2,
      maxAttempts: expectedMaxAttempts,
    });
    await scheduledRuns.shift()!.run();
    expect(closeSessionForRebuild).toHaveBeenCalledTimes(1);
    expect(closedIncarnations).toEqual([1, 2]);
    expect(resumedOnIncarnations).toEqual([
      { incarnation: 2, resumeSessionId: 'agy-native-1' },
      { incarnation: 3, resumeSessionId: 'agy-native-1' },
    ]);

    guard.noteAttemptEvent(sid, 2);
    guard.noteAttemptSettled(sid, 2);
    expect(hooks.onResumableTurnError!(sid, { reason: 'acp-request-failed', message: transientMsg }, resumedItem)).toBeNull();
  });

  it('preserves Bot and model-group fallback for text-only model_not_found alongside 404 entity-not-found', async () => {
    const signals = {
      reason: 'acp-request-failed',
      errorStatus: 404,
      message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found (model_not_found)',
    };
    const textOnlySignals = {
      reason: 'acp-request-failed',
      errorStatus: 404,
      message: 'HTTP 404: model_not_found',
    };

    expect(isInterruptedTurnError(signals)).toBe(false);
    expect(isInterruptedTurnError(textOnlySignals)).toBe(false);
    expect(isBotCandidateUnavailable(signals)).toBe(true);
    expect(isBotCandidateUnavailable(textOnlySignals)).toBe(true);
    expect(modelGroupFailureScope(signals)).toBe('model');
    expect(modelGroupFailureScope(textOnlySignals)).toBe('model');
    expect(modelGroupSwitchCause(signals, 'model')).toBe('unavailable');
    expect(modelGroupSwitchCause(textOnlySignals, 'model')).toBe('unavailable');

    const switched = harness(true);
    expect(switched.isResumableTurnErrorCandidate(signals, switched.item)).toBe(true);
    expect(switched.onResumableTurnError('s-bot-model-not-found', signals, switched.item)).not.toBeNull();
    await switched.run();
    expect(switched.fallback).toHaveBeenCalledWith(
      's-bot-model-not-found',
      1,
      1,
      true,
      expect.any(Function),
      undefined,
      'acp-request-failed',
    );
    expect(switched.resume).toHaveBeenCalledTimes(1);

    const unchanged = harness(true);
    unchanged.fallback.mockResolvedValueOnce({ session: null, outcome: 'unchanged' });
    expect(unchanged.onResumableTurnError('s-bot-unchanged', signals, unchanged.item)).not.toBeNull();
    await unchanged.run();
    expect(unchanged.fallback).toHaveBeenCalledWith(
      's-bot-unchanged',
      1,
      1,
      true,
      expect.any(Function),
      undefined,
      'acp-request-failed',
    );
    expect(unchanged.resume).not.toHaveBeenCalled();
  });

  it('classifies structured subscription startup quota refusals consistently across model-group and companion fallback', () => {
    const signals = {
      message: '[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=1900000000000',
    };
    expect(isBotCandidateUnavailable(signals)).toBe(true);
    expect(modelGroupFailureScope(signals)).toBe('connection');
    expect(modelGroupSwitchCause(signals, 'connection')).toBe('usage-limit');
  });

  it('maps the ACP source-unavailable notice to source-unavailable instead of auth', () => {
    const notice = { reason: 'provider_auth_or_access', message: 'The current model source is unavailable.' };
    expect(modelGroupSwitchCause(notice, 'model')).toBe('source-unavailable');
    expect(modelGroupSwitchCause({ ...notice, message: 'OAuth token revoked' }, 'model')).toBe('auth');
    expect(modelGroupSwitchCause({ reason: 'acp-auth-required', message: notice.message }, 'model')).toBe('auth');
  });
});

it.each(['quota exceeded', 'invalid request', 'model-not-found', 'rate limit', 'authentication failed', 'test/insufficient_quota'])(
  'does not treat a provider group cooling model label as a separate failure (%s)',
  (model) => {
    const failure = { message: '[REMOTE_AGENT_GROUP_COOLING] provider group members for this model are cooling down\nmodel=' + model + '\nresetAtMs=1900000000000' };
    expect(modelGroupFailureScope(failure)).toBe('model');
    expect(modelGroupSwitchCause(failure, 'model')).toBe('unavailable');
  },
);

it.each(['AWS CodePipeline', 'Tools 503', 'ENOTFOUND', 'authentication failed', 'quota exceeded'])(
  'does not cool down or switch a provider for an MCP setup failure (%s)',
  (label) => {
    const diagnostic = `ACP session/new failed (-32603): [ACP_MCP_SETUP_FAILED] MCP server "${label}" could not initialize or sync tools, so this task did not start. Check this connection in Settings → Tools → External tools, then retry.`;
    for (const reason of ['LAZY_CREATE_FAILED', 'REHYDRATE_FAILED', 'agent-start-failed']) {
      const failure = { reason, message: `${reason}: ${diagnostic}` };
      expect(isConnectionUnreachableError(failure)).toBe(false);
      expect(isModelGroupConnectionOutOfCredit(failure)).toBe(false);
      expect(isBotCandidateUnavailable(failure)).toBe(false);
      expect(modelGroupFailureScope(failure)).toBeNull();
      expect(modelGroupFailureCooldown(failure)).toBeNull();
      expect(modelGroupFailureCooldown(failure, 'connection')).toBeNull();
      expect(modelGroupSwitchCause(failure, null)).toBe('failed');
    }
  },
);

it('classifies connection-unreachable, billing depletion, and revoked-key errors as connection failures', () => {
  for (const signals of [
    { reason: 'LAZY_CREATE_FAILED', message: '[CODEX_ACCOUNT_SERVICE_UNREACHABLE] account/rateLimits/read timed out' },
    { reason: 'turn-failed', message: 'fetch failed: getaddrinfo ENOTFOUND api.openai.com' },
    { reason: 'turn-failed', message: 'connect ECONNREFUSED 127.0.0.1:7890' },
    { reason: 'turn-failed', message: 'TLS handshake timeout connecting to upstream' },
    { reason: 'turn-failed', message: 'You exceeded your current quota, please check your plan and billing details' },
    { reason: 'turn-failed', message: 'Billing hard limit has been reached' },
    { reason: 'turn-failed', message: 'API key has been revoked' },
  ]) {
    expect(modelGroupFailureScope(signals)).toBe('connection');
  }
  expect(modelGroupFailureScope({ reason: 'turn-failed', codexErrorInfo: 'sessionBudgetExceeded', message: 'spending limit reached' })).toBeNull();
  for (const localGateMessage of [
    '[MODEL_CONTEXT_USAGE_UNKNOWN] current context usage is unknown and the target window cannot be verified to retain it',
    '[MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN] target window unverified',
  ]) {
    expect(modelGroupFailureScope({ reason: 'LAZY_CREATE_FAILED', message: localGateMessage })).toBeNull();
    expect(modelGroupFailureCooldown({ reason: 'LAZY_CREATE_FAILED', message: localGateMessage })).toBeNull();
  }
  const policyRefusal = { reason: 'acp-policy-refusal', message: 'HTTP 529 overloaded_error. Policy blocked.' };
  expect(isBotCandidateUnavailable(policyRefusal)).toBe(false);
  expect(modelGroupFailureScope(policyRefusal)).toBeNull();
});

it('classifies Pi BYOM missing-model startup failures and custom 400 model_not_found turns for companion fallback', () => {
  const byomStartupMissing = {
    reason: 'LAZY_CREATE_FAILED',
    message: "pi: BYOM provider 'my-relay' cannot serve model 'deepseek-v4.1-flash-1214' (provider absent, or it no longer offers this model); refusing to fall back to the Cindy gateway (would send prompts to the wrong endpoint).",
  };
  expect(isBotCandidateUnavailable(byomStartupMissing)).toBe(true);
  expect(modelGroupFailureScope(byomStartupMissing)).toBe('model');
  expect(modelGroupSwitchCause(byomStartupMissing, 'model')).toBe('unavailable');

  const byomRehydrateMissing = {
    reason: 'REHYDRATE_FAILED',
    message: "pi: BYOM provider 'my-relay' cannot serve model 'deepseek-v4.1-flash-1214' (provider absent, or it no longer offers this model); refusing to fall back to the Cindy gateway (would send prompts to the wrong endpoint).",
  };
  expect(isBotCandidateUnavailable(byomRehydrateMissing)).toBe(true);
  expect(modelGroupFailureScope(byomRehydrateMissing)).toBe('model');
  expect(modelGroupSwitchCause(byomRehydrateMissing, 'model')).toBe('unavailable');

  const byomResolveFailed = {
    reason: 'LAZY_CREATE_FAILED',
    message: "pi: BYOM provider 'my-relay' cannot serve model 'deepseek-v4.1-flash-1214' (native provider resolution failed); refusing to fall back to the Cindy gateway (would send prompts to the wrong endpoint).",
  };
  expect(isBotCandidateUnavailable(byomResolveFailed)).toBe(false);

  const custom400ModelNotFound = {
    reason: 'model_unavailable',
    errorStatus: 400,
    message: '400: {"message":"unknown provider for model deepseek-v4.1-flash-1214","type":"invalid_request_error","code":"model_not_found","param":"model"}',
  };
  expect(isBotCandidateUnavailable(custom400ModelNotFound)).toBe(true);
  expect(modelGroupFailureScope(custom400ModelNotFound)).toBe('model');
  expect(modelGroupSwitchCause(custom400ModelNotFound, 'model')).toBe('unavailable');

  const plain400InvalidRequest = {
    reason: 'turn-failed',
    errorStatus: 400,
    message: '400: {"message":"bad parameter","type":"invalid_request_error","code":"invalid_parameter"}',
  };
  expect(isBotCandidateUnavailable(plain400InvalidRequest)).toBe(false);
});
