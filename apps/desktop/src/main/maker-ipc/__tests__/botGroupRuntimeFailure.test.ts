import { describe, expect, it, vi } from 'vitest';
import { botGroupRuntimeFailureCode, buildBotGroupLocalFailureDiagnostic, readBotGroupRuntimeFailureDetail, settleUndispatchedBotGroupTurn } from '../botGroupRuntimeFailure.js';

describe('group runtime failure diagnostics', () => {
  it('only falls back to known ACP runtime limits without exposing provider output', () => {
    const data = { type: 'acp/prompt_end', stopReason: 'max_tokens', result: 'partial output' };
    const diagnostic = buildBotGroupLocalFailureDiagnostic(data, 'runtime');
    expect(diagnostic.summary).toBe('max_tokens');
    expect(diagnostic.errorCode).toBeUndefined();
    expect(buildBotGroupLocalFailureDiagnostic({ ...data, message: 'explicit failure' }, 'runtime').summary).toBe('explicit failure');
    expect(buildBotGroupLocalFailureDiagnostic({ ...data, code: 'existing_code' }, 'runtime').summary).toBe('existing_code');
    expect(buildBotGroupLocalFailureDiagnostic(data, 'dispatch').summary).toBe('Unknown runtime failure');
    for (const input of [
      { ...data, type: 'other' },
      { ...data, stopReason: 'max_tokens private details' },
      { ...data, stopReason: 'end_turn' },
      { ...data, stopReason: { message: 'private details' } },
    ]) {
      expect(buildBotGroupLocalFailureDiagnostic(input, 'runtime').summary).toBe('Unknown runtime failure');
    }
  });

  it('keeps explicit runtime errors ahead of stop statuses and still redacts and bounds the summary', () => {
    const failure = { stopReason: 'cancelled', message: 'Failed in /home/private/repo ' + 'x'.repeat(500) };
    const { summary } = buildBotGroupLocalFailureDiagnostic(failure, 'runtime');
    expect(summary).toMatch(/^Failed in <path> x+…$/);
    expect(summary).toHaveLength(400);
    expect(buildBotGroupLocalFailureDiagnostic({ status: 'failed', code: 'NETWORK_ERROR' }, 'runtime').summary).toBe('NETWORK_ERROR');
  });

  it('never projects arbitrary status text, reply content or non-runtime statuses into a diagnostic', () => {
    const failure = { stopReason: 'private value', status: 'completed', raw: { status: 'private' }, result: 'partial reply' };
    expect(buildBotGroupLocalFailureDiagnostic(failure, 'runtime').summary).toBe('Unknown runtime failure');
    expect(buildBotGroupLocalFailureDiagnostic({ status: 'max_tokens', raw: { status: 'max_turn_requests' } }, 'runtime').summary).toBe('Unknown runtime failure');
    expect(buildBotGroupLocalFailureDiagnostic({ status: 'cancelled' }, 'dispatch').summary).toBe('Unknown runtime failure');
  });

  it.each([
    ['NO_MODEL', 'MODEL_UNAVAILABLE'],
    ['[REMOTE_AGENT_BUSY] [DEVICE_LIMIT] private preparation details', 'REMOTE_DEVICE_LIMIT'],
    ['[REMOTE_AGENT_BUSY] [TOTAL_LIMIT] private preparation details', 'REMOTE_TOTAL_LIMIT'],
    ['[REMOTE_AGENT_BUSY] private preparation details', 'RUNTIME_ERROR'],
    ['[DEVICE_LIMIT] private preparation details', 'RUNTIME_ERROR'],
    ['Selected model is at capacity. Please try a different model.', 'UPSTREAM_OVERLOADED'],
    ['overloaded_error', 'UPSTREAM_OVERLOADED'],
    ['the private queue is overloaded', 'RUNTIME_ERROR'],
    ['[PI_IMAGE_INPUT_UNSUPPORTED] private model details', 'IMAGE_INPUT_UNSUPPORTED'],
    ['[MODEL_IMAGE_INPUT_UNSUPPORTED] private model details', 'IMAGE_INPUT_UNSUPPORTED'],
    ['[MODEL_NOT_FOUND] private route', 'MODEL_UNAVAILABLE'],
    ['[INVALID_TOKEN] private token', 'AUTH_REQUIRED'],
    ['[RATE_LIMIT_EXCEEDED] private response', 'RATE_LIMITED'],
    ['[INSUFFICIENT_BALANCE] private account', 'QUOTA_EXCEEDED'],
    ['ECONNRESET private endpoint', 'NETWORK_ERROR'],
    ['RUNTIME_TIMEOUT', 'RUNTIME_TIMEOUT'],
    ['pi rpc timeout after 30000ms: prompt', 'RUNTIME_TIMEOUT'],
    ['pi rpc timeout after 30000ms: set_model', 'RUNTIME_ERROR'],
    ['unexpected status 422 Unprocessable Entity: provider_invalid_request', 'RUNTIME_ERROR'],
    ['Request rejected (429): ExceededBudget private account', 'QUOTA_EXCEEDED'],
    ['budget_exceeded private account', 'QUOTA_EXCEEDED'],
    ['quota exceeded private account', 'QUOTA_EXCEEDED'],
    ['unknown private prompt, path and credentials', 'RUNTIME_ERROR'],
  ])('classifies %s without returning the diagnostic text', (error, code) => {
    expect(botGroupRuntimeFailureCode(new Error(error))).toBe(code);
  });

  it.each([
    [{ message: '[PI_IMAGE_INPUT_UNSUPPORTED] private model details' }, 'IMAGE_INPUT_UNSUPPORTED'],
    [{ message: '[MODEL_IMAGE_INPUT_UNSUPPORTED] private model details' }, 'IMAGE_INPUT_UNSUPPORTED'],
    [{ code: 'INVALID_TOKEN', message: 'private response' }, 'AUTH_REQUIRED'],
    [{ reason: 'rate_limit_error', message: 'private response' }, 'RATE_LIMITED'],
    [{ code: 'ECONNRESET', message: 'private endpoint' }, 'NETWORK_ERROR'],
    [{ message: 'Authorization: [REDACTED]', errorStatus: 429, usageLimit: true }, 'QUOTA_EXCEEDED'],
    [{ sdkError: 'billing_error' }, 'QUOTA_EXCEEDED'],
    [{ reason: 'provider_quota_limit' }, 'QUOTA_EXCEEDED'],
    [{ status: 429 }, 'RATE_LIMITED'],
    [{ status: 429, errorStatus: 401 }, 'AUTH_REQUIRED'],
    [{ status: 402, message: 'HTTP 429' }, 'QUOTA_EXCEEDED'],
    [{ status: '429' }, 'RUNTIME_ERROR'],
    [{ status: Number.NaN, message: 'HTTP 401' }, 'AUTH_REQUIRED'],
    [{ status: 'failed', message: 'HTTP 401' }, 'AUTH_REQUIRED'],
    [{ status: 429, code: 'NETWORK_ERROR' }, 'NETWORK_ERROR'],
    [{ status: 403, reason: 'provider-safety-refusal' }, 'RUNTIME_ERROR'],
    [{ errorStatus: 402 }, 'QUOTA_EXCEEDED'],
    [{ errorStatus: 401 }, 'AUTH_REQUIRED'],
    [{ errorStatus: 403 }, 'AUTH_REQUIRED'],
    [{ sdkError: 'authentication_failed' }, 'AUTH_REQUIRED'],
    [{ reason: 'provider_auth_or_access' }, 'AUTH_REQUIRED'],
    [{ sdkError: 'rate_limit', errorStatus: 429, usageLimit: true }, 'RATE_LIMITED'],
    [{ reason: 'provider_rate_limit', usageLimit: true }, 'RATE_LIMITED'],
    [{ errorStatus: 429, usageLimit: false }, 'RATE_LIMITED'],
    [{ message: 'Too many requests', errorStatus: 429, usageLimit: true }, 'RATE_LIMITED'],
    [{ sdkError: 'rate_limit', message: 'ExceededBudget', errorStatus: 429, usageLimit: true }, 'QUOTA_EXCEEDED'],
    [{ sdkError: 'model_not_found' }, 'MODEL_UNAVAILABLE'],
    [{ code: 'NO_MODEL', message: 'private preparation details' }, 'MODEL_UNAVAILABLE'],
    [{ code: 'LAZY_CREATE_FAILED', message: '[REMOTE_AGENT_BUSY] [DEVICE_LIMIT] private preparation details' }, 'REMOTE_DEVICE_LIMIT'],
    [{ code: 'LAZY_CREATE_FAILED', message: '[REMOTE_AGENT_BUSY] [TOTAL_LIMIT] private preparation details' }, 'REMOTE_TOTAL_LIMIT'],
    [{ code: 'LAZY_CREATE_FAILED', message: '[REMOTE_AGENT_BUSY] private preparation details' }, 'RUNTIME_ERROR'],
    [{ codexErrorInfo: 'serverOverloaded', message: '[REDACTED]' }, 'UPSTREAM_OVERLOADED'],
    [{ reason: 'upstream-overload', message: '[REDACTED]' }, 'UPSTREAM_OVERLOADED'],
    [{ errorStatus: 529, message: '[REDACTED]' }, 'UPSTREAM_OVERLOADED'],
    [{ modelAccessDenied: true, errorStatus: 403 }, 'MODEL_UNAVAILABLE'],
    [{ sdkError: 'user_model_access_denied' }, 'MODEL_UNAVAILABLE'],
    [{ codexErrorInfo: 'usageLimitExceeded', message: '[REDACTED]' }, 'QUOTA_EXCEEDED'],
    [{ codexErrorInfo: 'rateLimitExceeded', usageLimit: true, message: '[REDACTED]' }, 'RATE_LIMITED'],
    [{ codexErrorInfo: 'sessionBudgetExceeded', message: '[REDACTED]' }, 'QUOTA_EXCEEDED'],
    [{ codexErrorInfo: 'unauthorized', message: '[REDACTED]' }, 'AUTH_REQUIRED'],
    [{ codexErrorInfo: 'cyberPolicy', errorStatus: 403, message: '[REDACTED]' }, 'RUNTIME_ERROR'],
    [{ codexErrorInfo: 'misalignmentPolicyViolation', errorStatus: 403, message: '[REDACTED]' }, 'RUNTIME_ERROR'],
    [{ reason: 'provider-safety-refusal', errorStatus: 403, message: 'Output blocked by content filtering policy' }, 'RUNTIME_ERROR'],
    [{ codexErrorInfo: 'usageLimitExceeded', errorStatus: 401, sdkError: 'rate_limit' }, 'QUOTA_EXCEEDED'],
    [{ codexErrorInfo: 'unauthorized', sdkError: 'billing_error' }, 'AUTH_REQUIRED'],
    [{ codexErrorInfo: 'httpConnectionFailed', message: '[REDACTED]' }, 'NETWORK_ERROR'],
    [{ codexErrorInfo: 'responseStreamConnectionFailed' }, 'NETWORK_ERROR'],
    [{ codexErrorInfo: 'responseStreamDisconnected' }, 'NETWORK_ERROR'],
    [{ codexErrorInfo: 'httpConnectionFailed', errorStatus: 401 }, 'AUTH_REQUIRED'],
    [{ codexErrorInfo: 'httpConnectionFailed', errorStatus: 422 }, 'RUNTIME_ERROR'],
    [{
      codexErrorInfo: 'httpConnectionFailed',
      message: 'unexpected status 422 Unprocessable Entity: provider_invalid_request',
    }, 'RUNTIME_ERROR'],
    [{ codexErrorInfo: 'httpConnectionFailed', errorStatus: 407 }, 'NETWORK_ERROR'],
    [{ codexErrorInfo: 'httpConnectionFailed', errorStatus: 408 }, 'NETWORK_ERROR'],
    [{ codexErrorInfo: 'httpConnectionFailed', errorStatus: 503 }, 'NETWORK_ERROR'],
    [{ codexErrorInfo: 'responseStreamConnectionFailed', errorStatus: 422 }, 'NETWORK_ERROR'],
    [{ codexErrorInfo: 'responseStreamDisconnected', errorStatus: 422 }, 'NETWORK_ERROR'],
    [{ codexErrorInfo: 'unknown private diagnostic' }, 'RUNTIME_ERROR'],
    [{ reason: 'turn_no_event_timeout', message: '[REDACTED]' }, 'RUNTIME_TIMEOUT'],
    [{ reason: 'bridge_turn_no_event_timeout' }, 'RUNTIME_TIMEOUT'],
    [{ reason: 'upstream_response_idle_timeout', message: '[REDACTED]' }, 'RUNTIME_TIMEOUT'],
    [{ reason: 'bridge_upstream_response_idle_timeout' }, 'RUNTIME_TIMEOUT'],
    [{ reason: 'pi-prompt-timeout', message: '[REDACTED]' }, 'RUNTIME_TIMEOUT'],
    [{ sdkError: 'pi rpc timeout after 60000ms: prompt' }, 'RUNTIME_TIMEOUT'],
    [{ code: 'unknown', message: 'private prompt' }, 'RUNTIME_ERROR'],
    [{ reason: 'provider_auth_or_access', message: 'The current model source is unavailable.' }, 'RUNTIME_ERROR'],
    [{ reason: 'provider_auth_or_access', message: 'The current model source is unavailable' }, 'AUTH_REQUIRED'],
    [{ reason: 'provider_auth_or_access', message: 'Invalid access token' }, 'AUTH_REQUIRED'],
  ])('classifies structured terminal diagnostics %j', (error, code) => {
    expect(botGroupRuntimeFailureCode(error)).toBe(code);
  });

  it('uses the generic runtime failure for the fixed ACP source-unavailable notice', () => {
    const notice = Object.assign(new Error('The current model source is unavailable.'), { reason: 'provider_auth_or_access' });
    expect(botGroupRuntimeFailureCode(notice)).toBe('RUNTIME_ERROR');
    expect(botGroupRuntimeFailureCode({ code: 'provider_auth_or_access', message: 'The current model source is unavailable.' })).toBe('AUTH_REQUIRED');
  });

  it('accepts only exact public codes from stored failure details', () => {
    expect(readBotGroupRuntimeFailureDetail('cindy-runtime-error:IMAGE_INPUT_UNSUPPORTED')).toBe('IMAGE_INPUT_UNSUPPORTED');
    for (const value of ['raw private error', 'cindy-runtime-error:secret-token', 'cindy-runtime-error:AUTH_REQUIRED private data', null]) {
      expect(readBotGroupRuntimeFailureDetail(value)).toBeUndefined();
    }
  });

  it('settles the exact failed input and leaves explicit cancellation to Stop', async () => {
    const service = { settleLaneTurn: vi.fn(async () => true) };
    expect(await settleUndispatchedBotGroupTurn(service, 'lane', 'failed-input', 'failed', '[PI_IMAGE_INPUT_UNSUPPORTED] private details')).toBe(true);
    expect(service.settleLaneTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: 'lane',
      activeInputClientId: 'failed-input',
      outcome: 'error',
      resultText: '',
      failureCode: 'IMAGE_INPUT_UNSUPPORTED',
      undispatched: true,
      failureDiagnostic: expect.objectContaining({ stage: 'dispatch', sessionId: 'lane' }),
    }));
    expect(await settleUndispatchedBotGroupTurn(service, 'lane', 'stopped-input', 'cancelled', 'private details')).toBe(false);
    expect(service.settleLaneTurn).toHaveBeenCalledTimes(1);
  });

  it('recognizes the workdir marker after the send failure flattened the error', async () => {
    const service = { settleLaneTurn: vi.fn(async (_terminal: unknown) => true) };
    await settleUndispatchedBotGroupTurn(
      service, 'lane', 'cold-input', 'failed',
      'LAZY_CREATE_FAILED: [BOT_GROUP_WORKDIR_UNAVAILABLE] 分工的工作目录不可用',
    );
    expect(service.settleLaneTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ workdirUnavailable: true }),
    );
    await settleUndispatchedBotGroupTurn(service, 'lane', 'other-input', 'failed', 'LAZY_CREATE_FAILED: rehydrate failed');
    expect(service.settleLaneTurn).toHaveBeenLastCalledWith(expect.objectContaining({ workdirUnavailable: false }));
  });

  it.each([
    'LAZY_CREATE_FAILED: Read-only project access is not supported by plugin engines',
    'LAZY_CREATE_FAILED: Read-only project access requires a supported local engine',
    'LAZY_CREATE_FAILED: Read-only project access requires a local Codex runtime',
    '[UNSUPPORTED_CAPABILITY] READ_ONLY_ENGINE_UNSUPPORTED: Read-only project access requires a supported local engine',
  ])('flags readOnlyEngineUnsupported for undispatched failure: %s', async (error) => {
    const service = { settleLaneTurn: vi.fn(async (_terminal: unknown) => true) };
    await settleUndispatchedBotGroupTurn(service, 'lane', 'ro-input', 'failed', error);
    expect(service.settleLaneTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ readOnlyEngineUnsupported: true }),
    );
  });

  it('keeps readOnlyEngineUnsupported false for ordinary undispatched failures', async () => {
    const service = { settleLaneTurn: vi.fn(async (_terminal: unknown) => true) };
    await settleUndispatchedBotGroupTurn(service, 'lane', 'other-input', 'failed', 'LAZY_CREATE_FAILED: network error');
    expect(service.settleLaneTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ readOnlyEngineUnsupported: false }),
    );
  });

  it('marks an ACP tool-free refusal as a chat-only engine capability notice', async () => {
    const service = { settleLaneTurn: vi.fn(async (_terminal: unknown) => true) };
    await settleUndispatchedBotGroupTurn(service, 'lane', 'guest-input', 'failed',
      'SEND_FAILED: The ACP engine cannot enforce a tool-free turn.');
    expect(service.settleLaneTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: 'lane', activeInputClientId: 'guest-input', outcome: 'error', failureCode: 'RUNTIME_ERROR',
      capabilityNotice: 'CHAT_ONLY_ENGINE_UNSUPPORTED', undispatched: true,
    }));
    await settleUndispatchedBotGroupTurn(service, 'lane', 'other-input', 'failed', 'SEND_FAILED: session not found');
    const last = service.settleLaneTurn.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
    expect(last).not.toHaveProperty('capabilityNotice');
  });

  it('uses the same Pi prompt timeout signal for an undispatched input and redacts local diagnostics', async () => {
    const service = { settleLaneTurn: vi.fn(async (_terminal: unknown) => true) };
    await settleUndispatchedBotGroupTurn(
      service,
      'lane',
      'input',
      'failed',
      'pi rpc timeout after 30000ms: prompt /Users/alice/secret/repo Authorization: Bearer test-redaction-placeholder-token',
    );
    expect(service.settleLaneTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: 'lane',
      activeInputClientId: 'input',
      outcome: 'error',
      resultText: '',
      failureCode: 'RUNTIME_TIMEOUT',
      undispatched: true,
    }));
    const call = service.settleLaneTurn.mock.calls[0]?.[0] as { failureDiagnostic?: { summary: string; stage: string } } | undefined;
    expect(call?.failureDiagnostic?.stage).toBe('dispatch');
    expect(call?.failureDiagnostic?.summary).toContain('pi rpc timeout');
    expect(call?.failureDiagnostic?.summary).not.toContain('/Users/alice/secret/repo');
    expect(call?.failureDiagnostic?.summary).not.toContain('test-redaction-placeholder-token');
  });

  it('redacts non-default POSIX, Windows drive, and UNC paths in local failure diagnostics', async () => {
    const service = { settleLaneTurn: vi.fn(async (_terminal: unknown) => true) };
    await settleUndispatchedBotGroupTurn(
      service,
      'lane',
      'input-paths',
      'failed',
      'failed opening /Volumes/private-project/repo and /root/work/repo and D:\\work\\repo and \\\\fileserver\\team\\secret\\repo via https://api.example.com/v1/chat',
    );
    const call = service.settleLaneTurn.mock.calls[0]?.[0] as { failureDiagnostic?: { summary: string } } | undefined;
    expect(call?.failureDiagnostic?.summary).not.toContain('/Volumes/private-project/repo');
    expect(call?.failureDiagnostic?.summary).not.toContain('/root/work/repo');
    expect(call?.failureDiagnostic?.summary).not.toContain('D:\\work\\repo');
    expect(call?.failureDiagnostic?.summary).not.toContain('\\\\fileserver\\team\\secret\\repo');
    expect(call?.failureDiagnostic?.summary).toContain('https://api.example.com/v1/chat');
  });
});
