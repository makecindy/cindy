import { describe, expect, it, vi } from 'vitest';

import { createAsyncQueue } from '../../shared/async-queue.js';
import { UsageTracker } from '../../shared/usage-tracker.js';
import {
  newRuntimeState,
  translateSdkMessage,
  type TurnState,
} from '../translator.js';
import { isTerminalAgentErrorEvent, type AgentEvent } from '../../../types/events.js';

function createTurnState(): TurnState {
  return {
    text: '',
    toolUses: 0,
    apiCalls: 0,
    sawCompactBoundary: false,
    hasEmittedText: false,
    uiEmittedText: '',
    pendingApiError: null,
    interruptRequested: false,
    generation: 0,
    interruptGeneration: 0,
    lastAssistantMsgHadSubstance: true,
  };
}

function createCtx(tracker: UsageTracker, providerId: string | null = 'xd') {
  return {
    rt: newRuntimeState(),
    turn: createTurnState(),
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    getModel: () => 'codex/gpt-5.5',
    getProviderId: () => providerId,
    getEffort: () => 'high' as const,
    getPermissionMode: () => 'auto' as const,
    onSessionId: vi.fn(),
    getSdkSessionId: () => undefined,
    getLogTitle: () => undefined,
    tracker,
    getModelContextWindow: () => 272_000,
  };
}

async function drain(queue: ReturnType<typeof createAsyncQueue<AgentEvent>>): Promise<AgentEvent[]> {
  queue.end();
  const events: AgentEvent[] = [];
  for await (const event of queue) events.push(event);
  return events;
}

describe('Claude session sign-in refusal', () => {
  const firstLine = "Nothing was sent: this session can't continue on your current sign-in.";
  const full = firstLine + ' To continue it here, sign in again with the account or API key it began with. To keep your current sign-in, start a new session.';
  const withFork = full.slice(0, -1) + ", or run /fork to continue in a copy. The copy sends this session's earlier messages with your current sign-in.";
  const native = { apiError: 'stored_login_refused', apiErrorParams: { refusal: 'session_owner_profile' } };
  const envelope = (text: string, extra = {}) => ({
    type: 'assistant', error: 'invalid_request', parent_tool_use_id: null,
    message: { content: [{ type: 'text', text }] }, ...extra,
  });

  const streamed = (refusal: string) => ({ api_error: 'stored_login_refused', api_error_params: { refusal } });

  it.each([envelope(firstLine), envelope(full), envelope(withFork), envelope('private-account', native),
    envelope('private-account', streamed('session_owner')), envelope('private-account', streamed('session_owner_profile'))])(
    'settles the original refusal without exposing account details %#', async assistant => {
      const queue = createAsyncQueue<AgentEvent>();
      const ctx = createCtx(new UsageTracker());
      translateSdkMessage(assistant, queue, ctx);
      translateSdkMessage({ type: 'result', is_error: true, result: 'private-account', errors: ['private-org'] }, queue, ctx);
      const events = await drain(queue);
      expect(events.filter(e => e.type === 'error').map(e => e.data)).toEqual([{
        reason: 'claude-session-login-mismatch', sdkError: 'invalid_request', isTerminal: true,
        message: expect.stringContaining('original account or API key'),
      }]);
      expect(JSON.stringify(events)).not.toContain('private-');
      expect(JSON.stringify(events)).not.toContain('/fork');
      expect(events.at(-1)?.type).toBe('done');
    },
  );

  it.each([
    envelope('messages: field required'), envelope('Refused', streamed('organization_policy')), envelope('Quoted: ' + full), envelope(firstLine + ' Another reason.'),
    envelope(firstLine + " ANTHROPIC_PROFILE or a workload identity sets that sign-in, so a claude.ai login won't take its place."),
    envelope(full, { apiError: 'stored_login_refused' }),
    envelope(full, { ...native, apiErrorParams: { refusal: 'session_owner_moved' } }),
    envelope(full, { ...native, parent_tool_use_id: 'tool-child' }),
    envelope(full, { ...native, error: 'authentication_failed' }),
    envelope(full, { error: undefined }),
  ])('does not infer the session identity from other errors or conversation content %#', async assistant => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker());
    translateSdkMessage(assistant, queue, ctx);
    translateSdkMessage({ type: 'result', is_error: true, result: full }, queue, ctx);
    expect(JSON.stringify(await drain(queue))).not.toContain('claude-session-login-mismatch');
  });

  it('settles a result-only refusal without exposing upstream details', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker());
    translateSdkMessage({ type: 'result', is_error: true, result: full, errors: ['private-org'] }, queue, ctx);
    const events = await drain(queue);
    expect(events.filter(e => e.type === 'error').map(e => e.data)).toEqual([{
      reason: 'claude-session-login-mismatch', sdkError: 'invalid_request', isTerminal: true,
      message: expect.stringContaining('original account or API key'),
    }]);
    expect(JSON.stringify(events)).not.toContain('private-');
    expect(events.at(-1)?.type).toBe('done');
  });

  it('clears provisional evidence on a replacement error or successful recovery', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker());
    translateSdkMessage(envelope(full), queue, ctx);
    translateSdkMessage(envelope('quota', { error: 'rate_limit' }), queue, ctx);
    translateSdkMessage({ type: 'result', is_error: true }, queue, ctx);
    translateSdkMessage(envelope(full), queue, ctx);
    translateSdkMessage({ type: 'result', is_error: false, result: 'Recovered' }, queue, ctx);
    const events = await drain(queue);
    expect(events.filter(e => e.type === 'error').map(e => e.data)).toEqual([
      expect.objectContaining({ sdkError: 'rate_limit' }),
    ]);
    expect(JSON.stringify(events)).not.toContain('claude-session-login-mismatch');
  });
});

describe('Claude Code refusal fallback', () => {
  const fallback = {
    type: 'system', subtype: 'model_refusal_fallback', trigger: 'refusal', direction: 'retry',
    scope: 'session', original_model: 'claude-sonnet-5-5', fallback_model: 'claude-sonnet-5',
    api_refusal_category: 'frontier_llm', api_refusal_explanation: 'private-explanation',
  };
  const missing = {
    type: 'assistant', error: 'model_not_found', parent_tool_use_id: null,
    message: {
      model: '<synthetic>', stop_reason: 'stop_sequence',
      content: [{ type: 'text', text: "There's an issue with the selected model (claude-sonnet-5). It may not exist or you may not have access to it." }],
    },
  };
  const failure = { type: 'result', is_error: true, result: 'HTTP 404 model_not_found' };
  const success = { type: 'result', is_error: false, result: 'Recovered' };

  async function replay(...messages: unknown[]) {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker(), 'anthropic');
    for (const message of messages) translateSdkMessage(message, queue, ctx);
    return drain(queue);
  }

  it.each(['session', undefined])('attributes the CLI synthetic error only at settlement (scope %s)', async scope => {
    const events = await replay({ ...fallback, scope }, missing, failure);
    expect(events.filter(e => e.type === 'error').map(e => e.data)).toEqual([expect.objectContaining({
      reason: 'provider-safety-refusal', isTerminal: true, refusalCategory: 'frontier_llm',
      message: expect.stringMatching(/safety policy.*fallback model.*model_not_found/i),
      sdkError: 'model_not_found', errorStatus: 404,
    })]);
    expect(events.filter(e => e.type === 'done')).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain('private-explanation');
  });

  it('retains retry diagnostics and omits untrusted refusal details and provider prose', async () => {
    const events = await replay(
      { ...fallback, api_refusal_category: 'private-category with sensitive text' },
      { type: 'system', subtype: 'api_retry', error: 'model_not_found', error_status: 404, attempt: 1, max_retries: 2 },
      { ...missing, message: { model: fallback.fallback_model, content: [{ type: 'text', text: 'private-error' }] } },
      { ...failure, result: 'private-error', errors: ['private-error'] },
    );
    const terminal = events.filter(isTerminalAgentErrorEvent);
    expect(terminal.map(e => e.data)).toEqual([expect.objectContaining({
      reason: 'provider-safety-refusal', sdkError: 'model_not_found', errorStatus: 404, retryAttempt: 1, maxRetries: 2,
    })]);
    expect(JSON.stringify(events)).not.toContain('private-');
  });

  it.each([
    ['ordinary 404', []],
    ['local fallback', [{ ...fallback, scope: 'local' }]],
    ['child fallback', [{ ...fallback, parent_tool_use_id: 'child' }]],
    ['reverted fallback', [fallback, { ...fallback, direction: 'revert' }]],
    ['other trigger', [{ ...fallback, trigger: 'capacity' }]],
    ['different target', [{ ...fallback, fallback_model: 'claude-opus-5' }]],
    ['successful assistant', [fallback, { type: 'assistant', message: { content: [] } }]],
    ['new turn', [fallback, success]],
  ] as const)('leaves a model error alone after %s', async (_, prefix) => {
    const events = await replay(...prefix, missing, failure);
    expect(events.filter(e => e.type === 'error').map(e => e.data)).toEqual([{
      isTerminal: true, sdkError: 'model_not_found', errorStatus: 404, message: missing.message.content[0].text,
    }]);
  });

  it('ignores a child error and does not attribute an unrelated main error to the refusal', async () => {
    const child = { ...missing, parent_tool_use_id: 'child' };
    const limit = { type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: 'HTTP 429' }] } };
    for (const sequence of [[fallback, child], [fallback, missing], [fallback]]) {
      const events = await replay(...sequence, limit, { ...failure, result: 'HTTP 429' });
      expect(events.find(e => e.type === 'error')?.data).toEqual({
        isTerminal: true, errorStatus: 429, sdkError: 'rate_limit', message: 'HTTP 429',
      });
    }
    const events = await replay(fallback, child, missing, failure);
    expect(events.find(e => e.type === 'error')?.data).toMatchObject({ reason: 'provider-safety-refusal' });
  });

  it('preserves a matched main failure across concurrent child activity', async () => {
    const child = { parent_tool_use_id: 'child' };
    const events = await replay(
      fallback, missing,
      { ...fallback, scope: 'local' },
      { type: 'assistant', ...child, message: { content: [] } },
      { type: 'system', subtype: 'api_retry', ...child, error_status: 429 },
      { type: 'assistant', ...child, error: 'rate_limit' },
      failure,
    );
    expect(events.filter(isTerminalAgentErrorEvent).map(e => e.data)).toEqual([expect.objectContaining({
      reason: 'provider-safety-refusal', sdkError: 'model_not_found', errorStatus: 404, refusalCategory: 'frontier_llm',
    })]);
  });

  it('allows a successful fallback even after a refusal stop or provisional model error', async () => {
    const refused = { type: 'assistant', message: { stop_reason: 'refusal', content: [] } };
    for (const sequence of [[refused, fallback], [fallback, missing]]) {
      const events = await replay(...sequence, success);
      expect(events.some(e => e.type === 'error')).toBe(false);
      expect(events.find(e => e.type === 'text')?.data).toMatchObject({ text: 'Recovered' });
    }
  });

  it('does not publish a repeated fallback error as a successful reply', async () => {
    const events = await replay(
      fallback, missing,
      { type: 'system', subtype: 'api_retry', error: 'model_not_found', error_status: 404 },
      { ...success, stop_reason: 'end_turn', result: missing.message.content[0].text },
    );
    expect(events.filter(isTerminalAgentErrorEvent).map(e => e.data)).toEqual([expect.objectContaining({
      reason: 'provider-safety-refusal', refusalCategory: 'frontier_llm', sdkError: 'model_not_found', errorStatus: 404,
      message: expect.stringMatching(/safety policy.*fallback model/i),
    })]);
    expect(events.some(e => e.type === 'text')).toBe(false);
    expect(events.find(e => e.type === 'done')?.data).toMatchObject({ result: '' });
  });

  it('drops a cancelled fallback before processing the next turn', async () => {
    const ctx = createCtx(new UsageTracker());
    const queue = createAsyncQueue<AgentEvent>();
    translateSdkMessage(fallback, queue, ctx);
    ctx.turn.interruptRequested = true;
    translateSdkMessage(failure, queue, ctx);
    translateSdkMessage(missing, queue, ctx);
    translateSdkMessage(failure, queue, ctx);
    const errors = (await drain(queue)).filter(e => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data).not.toHaveProperty('reason');
  });
});

describe('Claude Code translator is_error result guard', () => {
  it('preserves provider 403 from an assistant error through result settlement', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker(), 'custom-provider');
    translateSdkMessage({ type: 'assistant', error: 'authentication_failed',
      message: { content: [{ type: 'text', text: 'Authorization: Bearer secret-token, HTTP 403: Forbidden' }] },
    }, queue, ctx);
    translateSdkMessage({ type: 'result', is_error: true }, queue, ctx);
    const errors = (await drain(queue)).filter(event => event.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].data).toMatchObject({ errorStatus: 403, isTerminal: true });
    expect(JSON.stringify(errors)).not.toContain('secret-token');
  });

  it.each(['toolu_child', null])('keeps query failure terminal after an API envelope from %s', async (parent) => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker());
    translateSdkMessage({
      type: 'assistant', uuid: 'error-envelope', parent_tool_use_id: parent,
      error: 'server_error', message: { content: [{ type: 'text', text: 'Upstream unavailable' }] },
    }, queue, ctx);
    translateSdkMessage({ type: 'result', is_error: true }, queue, ctx);
    const events = await drain(queue);
    const errors = events.filter((event) => event.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].data).toMatchObject({ message: 'Upstream unavailable', isTerminal: true });
    expect(errors[0].agentMeta?.parentUuid).toBeUndefined();
    if (parent) expect(errors[0].agentMeta).toBeUndefined();
    else expect(errors[0].agentMeta?.uuid).toBe('error-envelope');
    expect(events.filter((event) => event.type === 'text')).toHaveLength(0);
    expect(events.at(-1)?.type).toBe('done');
  });

  it.each([
    'Failed to authenticate. API Error: 403 user not allowed to access model. This user can only access models=[private-model]. Tried to access claude-opus-5',
    'API Error: 403 {"error":{"type":"user_model_access_denied","message":"Access denied"}}',
    'API Error: 403 {"error":{"code":"user_model_access_denied","param":"model","message":"Access denied"}}',
    'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Access to Anthropic models is not allowed for this account."},"request_id":"fixture"}',
  ])('classifies model access denial separately from SDK authentication_failed: %s', async (message) => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker(), 'custom-provider');
    translateSdkMessage({ type: 'assistant', error: 'authentication_failed',
      message: { content: [{ type: 'text', text: message }] } }, queue, ctx);
    translateSdkMessage({ type: 'result', is_error: true, result: message }, queue, ctx);
    const events = await drain(queue);
    expect(events.find((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'user_model_access_denied', errorStatus: 403,
      sdkError: 'user_model_access_denied', isTerminal: true,
    });
    expect(JSON.stringify(events)).not.toContain('Failed to authenticate');
    expect(JSON.stringify(events)).not.toContain('private-model');
    expect(events.filter((event) => event.type === 'error')).toHaveLength(1);
    expect(events.some((event) => event.type === 'done')).toBe(true);
  });

  it.each([
    'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"max_tokens is too large"}}',
    'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Access to Anthropic models is not allowed for this account."}}',
  ])('keeps other upstream rejections out of model access denial: %s', async (message) => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker(), 'custom-provider');
    translateSdkMessage({ type: 'assistant', error: 'unknown',
      message: { content: [{ type: 'text', text: message }] } }, queue, ctx);
    translateSdkMessage({ type: 'result', is_error: true, result: message }, queue, ctx);
    const error = (await drain(queue)).find((event) => event.type === 'error');
    expect(error?.data).toMatchObject({ isTerminal: true });
    expect(error?.data).not.toMatchObject({ reason: 'user_model_access_denied' });
  });

  it('carries the assistant API message id into done for Vertex lag detection', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      {
        type: 'assistant',
        message: {
          id: 'msg_vrtx_123',
          content: [{ type: 'text', text: '完成' }],
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        result: '完成',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 20_000, output_tokens: 7 },
        modelUsage: {
          'claude-opus-4-8': {
            inputTokens: 20_000,
            outputTokens: 7,
            costUSD: 0,
            contextWindow: 200_000,
          },
        },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const done = events.find((event) => event.type === 'done');
    expect(done?.data).toMatchObject({ assistant_message_id: 'msg_vrtx_123' });
  });

  it.each([
    'API Error: 401 invalid API key',
    'API Error: 403 permission denied',
    'API Error: 401 user not allowed to access model',
    'Connection error',
    'API Error: 403 {"error":{"type":"authentication_error","message":"Invalid credentials"}}',
  ])('does not turn a different failure into model access denial: %s', async (message) => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker(), 'custom-provider');
    translateSdkMessage({ type: 'assistant', error: 'authentication_failed',
      message: { content: [{ type: 'text', text: 'API Error: 403 user not allowed to access model' }] },
    }, queue, ctx);
    translateSdkMessage({ type: 'assistant', error: 'authentication_failed',
      message: { content: [{ type: 'text', text: message }] } }, queue, ctx);
    translateSdkMessage({ type: 'result', is_error: true, result: message }, queue, ctx);
    const events = await drain(queue);
    expect(events.find((event) => event.type === 'error')?.data).toMatchObject({
      sdkError: 'authentication_failed', message,
    });
    expect(events.find((event) => event.type === 'error')?.data).not.toHaveProperty('reason');
  });

  it('classifies a result-only model denial without losing usage accounting', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker(), 'custom-provider');
    translateSdkMessage({ type: 'result', is_error: true,
      result: 'API Error: 403 user not allowed to access model',
      total_cost_usd: 0.25, usage: { input_tokens: 100, output_tokens: 2 },
    }, queue, ctx);
    const events = await drain(queue);
    expect(events.find((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'user_model_access_denied', errorStatus: 403,
    });
    expect(events.find((event) => event.type === 'done')?.data).toMatchObject({
      total_cost_usd: 0.25, usage: { input_tokens: 100, output_tokens: 2 },
    });
  });

  it('keeps a structured denial signal across redaction and SDK retry metadata', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker(), 'custom-provider');
    translateSdkMessage({ type: 'assistant', error: 'authentication_failed',
      message: { content: [{ type: 'text', text:
        'API Error: 403 {"error":{"type":"user_model_access_denied","message":"Denied","api_key":"fake-never-valid-key"}}',
      }] } }, queue, ctx);
    translateSdkMessage({ type: 'system', subtype: 'api_retry', error: 'authentication_failed',
      error_status: 403, attempt: 1, max_retries: 2, retry_delay_ms: 1,
    }, queue, ctx);
    translateSdkMessage({ type: 'result', is_error: true, result: '' }, queue, ctx);
    const events = await drain(queue);
    expect(events.findLast((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'user_model_access_denied', errorStatus: 403,
    });
    expect(JSON.stringify(events)).not.toContain('fake-never-valid-key');
  });

  it('surfaces a terminal error AND keeps the Done/done tail when is_error arrives without a prior envelope', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'codex/gpt-5.5', usage: { input_tokens: 100 } } } },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: 'API request failed: model not available',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 100, output_tokens: 2 },
        modelUsage: { 'codex/gpt-5.5': { inputTokens: 100, outputTokens: 2, costUSD: 0, contextWindow: 272_000 } },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const errIdx = events.findIndex((e) => e.type === 'error');
    const doneIdx = events.findIndex((e) => e.type === 'done');
    expect(errIdx, 'is_error result must surface a terminal error').toBeGreaterThanOrEqual(0);
    expect(events[errIdx]?.data).toMatchObject({ message: 'API request failed: model not available', isTerminal: true });
    expect(doneIdx, 'done must still be emitted for usage accounting').toBeGreaterThan(errIdx);
    expect(
      events.some((e) => e.type === 'status' && (e.data as { status?: string }).status === 'Done'),
      'Done status preserved',
    ).toBe(true);
    expect(events.some((e) => e.type === 'text'), 'error detail must NOT be duplicated as a text event').toBe(false);
  });

  it('redacts credentials from Claude API error envelopes and terminal results', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      {
        type: 'assistant',
        error: 'authentication_failed',
        message: {
          content: [
            {
              type: 'text',
              text: 'Invalid proxy server token; Received API Key = sk-live-123456789; Key Hash (Token) = hash-abc',
            },
          ],
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: 'Authorization: Bearer secret-token',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: { 'codex/gpt-5.5': { inputTokens: 1, outputTokens: 1, costUSD: 0, contextWindow: 272_000 } },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const error = events.find((event) => event.type === 'error');
    const serialized = JSON.stringify(error);
    expect(serialized).not.toContain('sk-live-123456789');
    expect(serialized).not.toContain('secret-token');
    expect(serialized).not.toContain('hash-abc');
    expect(serialized).toContain('[REDACTED]');
    expect(error?.data).toMatchObject({
      reason: 'gateway-proxy-token-invalid',
    });
    expect(JSON.stringify(ctx.log.debug.mock.calls)).not.toContain('secret-token');
    expect(JSON.stringify(ctx.log.warn.mock.calls)).not.toContain('secret-token');
    expect(ctx.log.warn).toHaveBeenCalledWith(
      'SDK ◀ turn ended with error',
      expect.objectContaining({ output: 'Authorization: [REDACTED]' }),
    );
  });

  it('does not classify a custom LiteLLM provider error as a Cindy credential failure', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker, 'custom-litellm');

    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result:
          'Invalid proxy server token; Unable to find token in LiteLLM_VerificationTokenTable',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 0 },
        modelUsage: {
          'codex/gpt-5.5': {
            inputTokens: 1,
            outputTokens: 0,
            costUSD: 0,
            contextWindow: 272_000,
          },
        },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const error = events.find((event) => event.type === 'error');
    expect(error?.data).toMatchObject({
      message: 'Invalid proxy server token; Unable to find token in LiteLLM_VerificationTokenTable',
      isTerminal: true,
    });
    expect(error?.data).not.toHaveProperty('reason');
  });

  it('preserves non-secret status and quota signals from a redacted terminal result', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: 'Authorization: Bearer secret-token, status=429, quota exhausted',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: {
          'codex/gpt-5.5': {
            inputTokens: 1,
            outputTokens: 1,
            costUSD: 0,
            contextWindow: 272_000,
          },
        },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const error = events.find((event) => event.type === 'error');
    expect(error?.data).toMatchObject({
      message: 'Authorization: [REDACTED]',
      errorStatus: 429,
      usageLimit: true,
      isTerminal: true,
    });
    expect(JSON.stringify(events)).not.toContain('secret-token');
  });

  it('preserves non-secret signals from an error envelope when the terminal result is empty', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      {
        type: 'assistant',
        error: 'rate_limit',
        message: {
          content: [
            {
              type: 'text',
              text: 'Authorization: Bearer secret-token, status=429, quota exhausted',
            },
          ],
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: '',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 0 },
        modelUsage: {
          'codex/gpt-5.5': {
            inputTokens: 1,
            outputTokens: 0,
            costUSD: 0,
            contextWindow: 272_000,
          },
        },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const error = events.find((event) => event.type === 'error');
    expect(error?.data).toMatchObject({
      message: 'Authorization: [REDACTED]',
      errorStatus: 429,
      usageLimit: true,
      isTerminal: true,
    });
    expect(JSON.stringify(events)).not.toContain('secret-token');
  });

  describe('rate-limit reset time on limit errors', () => {
    const limitTurn = async (ctx: ReturnType<typeof createCtx>): Promise<AgentEvent | undefined> => {
      const queue = createAsyncQueue<AgentEvent>();
      translateSdkMessage({ type: 'assistant', error: 'rate_limit',
        message: { content: [{ type: 'text', text: "You've hit your session limit · resets 1:20am" }] } }, queue, ctx);
      translateSdkMessage({ type: 'result', is_error: true, result: "You've hit your session limit · resets 1:20am" }, queue, ctx);
      return (await drain(queue)).find((event) => event.type === 'error');
    };
    const rateLimitEvent = (
      ctx: ReturnType<typeof createCtx>,
      status: string,
      rateLimitType: string,
      resetsAt: number,
    ): void => {
      translateSdkMessage({ type: 'rate_limit_event', rate_limit_info: { status, resetsAt, rateLimitType } },
        createAsyncQueue<AgentEvent>(), ctx);
    };

    it('keeps the rejected window reset across turns until that window recovers', async () => {
      const ctx = createCtx(new UsageTracker(), 'anthropic');
      const resetsAtSec = Math.floor(Date.now() / 1000) + 3600;
      rateLimitEvent(ctx, 'rejected', 'five_hour', resetsAtSec);
      expect((await limitTurn(ctx))?.data).toMatchObject({ sdkError: 'rate_limit', usageResetAt: resetsAtSec * 1000 });
      expect((await limitTurn(ctx))?.data).toMatchObject({ usageResetAt: resetsAtSec * 1000 });

      rateLimitEvent(ctx, 'allowed', 'five_hour', resetsAtSec);
      expect((await limitTurn(ctx))?.data).not.toHaveProperty('usageResetAt');
    });

    it('ignores allowed events from other windows and reports the latest rejected reset', async () => {
      const ctx = createCtx(new UsageTracker(), 'anthropic');
      const nowSec = Math.floor(Date.now() / 1000);
      rateLimitEvent(ctx, 'rejected', 'five_hour', nowSec + 3600);
      rateLimitEvent(ctx, 'allowed_warning', 'seven_day', nowSec + 86_400);
      expect((await limitTurn(ctx))?.data).toMatchObject({ usageResetAt: (nowSec + 3600) * 1000 });

      rateLimitEvent(ctx, 'rejected', 'seven_day', nowSec + 86_400);
      expect((await limitTurn(ctx))?.data).toMatchObject({ usageResetAt: (nowSec + 86_400) * 1000 });
    });

    it('reports a reset time that already passed once, then drops it to avoid an immediate-retry loop', async () => {
      const ctx = createCtx(new UsageTracker(), 'anthropic');
      const pastSec = Math.floor(Date.now() / 1000) - 60;
      rateLimitEvent(ctx, 'rejected', 'five_hour', pastSec);
      expect((await limitTurn(ctx))?.data).toMatchObject({ usageResetAt: pastSec * 1000 });
      expect((await limitTurn(ctx))?.data).not.toHaveProperty('usageResetAt');
    });

    it('preserves main weekly limit reset time when a subagent emits api_retry afterward', async () => {
      const ctx = { ...createCtx(new UsageTracker(), 'anthropic'), nativeSubscription: true };
      const resetsAtSec = Math.floor(Date.now() / 1000) + 86_400;
      const weeklyText = "You've hit your weekly limit · resets May 1 at 1am";
      rateLimitEvent(ctx, 'rejected', 'seven_day', resetsAtSec);
      const queue = createAsyncQueue<AgentEvent>();
      translateSdkMessage({
        type: 'assistant',
        uuid: 'main-weekly-limit',
        parent_tool_use_id: null,
        error: 'rate_limit',
        message: { content: [{ type: 'text', text: weeklyText }] },
      }, queue, ctx);
      translateSdkMessage({
        type: 'system',
        subtype: 'api_retry',
        parent_tool_use_id: 'toolu_child',
        attempt: 1,
        max_retries: 2,
        error_status: 429,
        error: 'rate_limit',
      }, queue, ctx);
      translateSdkMessage({
        type: 'result',
        is_error: true,
        terminal_reason: 'api_error',
        result: weeklyText,
      }, queue, ctx);
      const events = await drain(queue);
      const terminal = events.filter(isTerminalAgentErrorEvent);
      expect(terminal).toHaveLength(1);
      expect(terminal[0]?.data).toMatchObject({
        sdkError: 'rate_limit',
        usageResetAt: resetsAtSec * 1000,
      });
    });
  });

  it('falls back to reason=turn-failed when is_error carries no result text', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'codex/gpt-5.5', usage: { input_tokens: 100 } } } },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 100, output_tokens: 0 },
        modelUsage: { 'codex/gpt-5.5': { inputTokens: 100, outputTokens: 0, costUSD: 0, contextWindow: 272_000 } },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const err = events.find((e) => e.type === 'error');
    expect(err).toBeDefined();
    expect(err?.data).toMatchObject({ reason: 'turn-failed', isTerminal: true });
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });

  it('discards a provisional API-error envelope when the SDK retry later succeeds', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      {
        type: 'assistant',
        error: 'unknown',
        uuid: 'retry-error-envelope',
        message: {
          model: 'codex/gpt-5.5',
          content: [{ type: 'text', text: 'API Error: The operation timed out.' }],
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'system',
        subtype: 'api_retry',
        attempt: 1,
        max_retries: 3,
        retry_delay_ms: 1_000,
        error_status: null,
        error: 'unknown',
      },
      queue,
      ctx,
    );

    expect(queue.pending, 'the SDK retry reports progress').toBe(1);

    translateSdkMessage(
      {
        type: 'result',
        is_error: false,
        result: 'Recovered after retry.',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 100, output_tokens: 5 },
        modelUsage: { 'codex/gpt-5.5': { inputTokens: 100, outputTokens: 5, costUSD: 0, contextWindow: 272_000 } },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(events.filter(e => e.type === 'error').map(e => e.data)).toEqual([
      expect.objectContaining({ isTerminal: false, willRetry: true, retryAttempt: 1 }),
    ]);
    expect(events.some((e) => e.type === 'text' && (e.data as { text?: string }).text === 'Recovered after retry.')).toBe(true);
    expect(events.some((e) => e.type === 'done')).toBe(true);
    expect(ctx.turn.pendingApiError).toBeNull();
    expect(ctx.rt.lastAssistantMeta, 'error envelope must not become a transcript anchor').toBeNull();
    expect(ctx.log.info).toHaveBeenCalledWith('SDK API request retrying', expect.objectContaining({
      attempt: 1,
      errorStatus: null,
    }));
  });

  it('surfaces one detailed terminal error when an API-error envelope ends in an error result', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'codex/gpt-5.5', usage: { input_tokens: 100 } } } },
      queue,
      ctx,
    );
    const pendingBeforeEnvelope = queue.pending;
    translateSdkMessage(
      {
        type: 'assistant',
        error: 'rate_limit',
        message: {
          model: 'codex/gpt-5.5',
          content: [{ type: 'text', text: 'Rate limited — retry later.' }],
        },
      },
      queue,
      ctx,
    );
    expect(queue.pending, 'envelope alone is provisional').toBe(pendingBeforeEnvelope);
    translateSdkMessage(
      {
        type: 'system',
        subtype: 'api_retry',
        attempt: 1,
        max_retries: 3,
        retry_delay_ms: 1_000,
        error_status: 500,
        error: 'server_error',
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: 'Rate limited — retry later. Authorization: Basic dXNlcjpwYXNz; status=429',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 100, output_tokens: 2 },
        modelUsage: { 'codex/gpt-5.5': { inputTokens: 100, outputTokens: 2, costUSD: 0, contextWindow: 272_000 } },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const errors = events.filter((e) => e.type === 'error' && (e.data as { isTerminal?: boolean }).isTerminal === true);
    expect(errors, 'exactly one terminal error (at result)').toHaveLength(1);
    expect(errors[0]?.data).toMatchObject({
      message: 'Rate limited — retry later.',
      sdkError: 'rate_limit',
      errorStatus: 429,
      isTerminal: true,
    });
    const done = events.find((e) => e.type === 'done');
    expect(done, 'done tail preserved for envelope-closed turns').toBeDefined();
    expect((done?.data as { result?: string }).result).toBe(
      'Rate limited — retry later. Authorization: [REDACTED]; status=429',
    );
  });

  it('keeps api_retry details when the final failure has no assistant error envelope', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      {
        type: 'system',
        subtype: 'api_retry',
        attempt: 3,
        max_retries: 3,
        retry_delay_ms: 4_000,
        error_status: null,
        error: 'unknown',
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 100, output_tokens: 0 },
        modelUsage: { 'codex/gpt-5.5': { inputTokens: 100, outputTokens: 0, costUSD: 0, contextWindow: 272_000 } },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const errors = events.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(2);
    expect(errors[0]?.data).toMatchObject({ isTerminal: false, willRetry: true, retryAttempt: 3, maxRetries: 3 });
    expect(errors[1]?.data).toMatchObject({
      message: 'SDK API request failed: unknown (connection error, retry 3/3)',
      sdkError: 'unknown',
      errorStatus: null,
      retryAttempt: 3,
      maxRetries: 3,
      isTerminal: true,
    });
    expect(errors[1]?.agentMeta, 'api_retry has no assistant transcript anchor').toBeUndefined();
    expect(events.some((e) => e.type === 'done'), 'done tail remains available for usage accounting').toBe(true);
  });

  it('reports the first SDK retry as progress while the turn remains active', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      {
        type: 'system',
        subtype: 'api_retry',
        attempt: 1,
        max_retries: 10,
        retry_delay_ms: 1_000,
        error_status: 529,
        error: 'overloaded_error',
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(events.map(e => e.data)).toEqual([expect.objectContaining({ isTerminal: false, willRetry: true, retryAttempt: 1, maxRetries: 10 })]);
  });

  it.each([
    { label: '429 rate limit', error_status: 429, error: 'rate_limit_error' },
    { label: 'connection error', error_status: null, error: 'unknown' },
  ])('reports non-overload SDK retry progress ($label)', async ({ error_status, error }) => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      {
        type: 'system',
        subtype: 'api_retry',
        attempt: 3,
        max_retries: 10,
        retry_delay_ms: 2_000,
        error_status,
        error,
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(events.map(e => e.data)).toEqual([expect.objectContaining({ isTerminal: false, willRetry: true, retryAttempt: 3, maxRetries: 10 })]);
  });

  it.each([500, 502, 503, 504])('surfaces HTTP %i retries and preserves recovery', async (errorStatus) => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker());
    for (const attempt of [1, 2, 3]) {
      translateSdkMessage({ type: 'system', subtype: 'api_retry', attempt,
        max_retries: 10, retry_delay_ms: 1_000, error_status: errorStatus,
        error: 'api_error Authorization: Bearer secret-token',
      }, queue, ctx);
      expect(queue.pending).toBe(attempt);
    }
    translateSdkMessage({ type: 'result', is_error: false, result: 'Recovered.',
      stop_reason: 'end_turn', total_cost_usd: 0,
    }, queue, ctx);
    const events = await drain(queue);
    const errors = events.filter((event) => event.type === 'error');
    expect(errors.map((event) => event.data)).toEqual([1, 2, 3].map((attempt) => expect.objectContaining({
      message: expect.stringContaining(`Reconnecting... ${attempt}/10`),
      errorStatus, isTerminal: false, willRetry: true,
    })));
    expect(JSON.stringify(errors)).not.toContain('secret-token');
    expect(events.some((event) => event.type === 'text' && (event.data as { text?: string }).text === 'Recovered.')).toBe(true);
    expect(events.at(-1)?.type).toBe('done');
    expect(ctx.turn.pendingApiError).toBeNull();
  });

  it('settles repeated HTTP 500 retries with one terminal error and done', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker());
    translateSdkMessage({ type: 'system', subtype: 'api_retry', attempt: 2,
      max_retries: 10, retry_delay_ms: 1_000, error_status: 500, error: 'api_error',
    }, queue, ctx);
    translateSdkMessage({ type: 'result', is_error: true }, queue, ctx);
    const events = await drain(queue);
    const errors = events.filter((event) => event.type === 'error');
    expect(errors).toHaveLength(2);
    expect(errors[0].data).toMatchObject({ isTerminal: false, willRetry: true });
    expect(errors[1].data).toMatchObject({ isTerminal: true, errorStatus: 500 });
    expect(events.filter((event) => event.type === 'done')).toHaveLength(1);
    expect(ctx.turn.pendingApiError).toBeNull();
  });

  it('surfaces 529 overload retries as non-terminal progress carrying errorStatus', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      {
        type: 'system',
        subtype: 'api_retry',
        attempt: 2,
        max_retries: 10,
        retry_delay_ms: 2_000,
        error_status: 529,
        error: 'overloaded_error',
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const errors = events.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data).toMatchObject({
      errorStatus: 529,
      isTerminal: false,
      willRetry: true,
    });
    expect((errors[0]?.data as { message: string }).message).toContain('(auto-retry 2/10)');
    expect((errors[0]?.data as { message: string }).message).toContain('HTTP 529');
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });

  it('does NOT emit a fallback error for an interrupted turn (user stop / watchdog)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'codex/gpt-5.5', usage: { input_tokens: 100 } } } },
      queue,
      ctx,
    );
    ctx.turn.interruptRequested = true;
    translateSdkMessage(
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        stop_reason: null,
        total_cost_usd: 0,
        usage: { input_tokens: 100, output_tokens: 2 },
        modelUsage: { 'codex/gpt-5.5': { inputTokens: 100, outputTokens: 2, costUSD: 0, contextWindow: 272_000 } },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(events.some((e) => e.type === 'error'), 'interrupted turn must stay quiet (no fallback error)').toBe(false);
    expect(events.some((e) => e.type === 'done')).toBe(true);
    expect(ctx.turn.interruptRequested).toBe(false);
  });

  it('drops a stale interrupted result entirely when a newer send has taken over', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    ctx.turn.interruptRequested = true;
    ctx.turn.interruptGeneration = 0;
    ctx.turn.generation = 1;
    translateSdkMessage(
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        stop_reason: null,
        total_cost_usd: 0,
        usage: { input_tokens: 100, output_tokens: 2 },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(events, 'stale interrupted result must be dropped entirely').toEqual([]);
    expect(ctx.turn.interruptRequested).toBe(false);
  });

  it('does not affect a normal non-error turn (Done/done, no error)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'codex/gpt-5.5', usage: { input_tokens: 100 } } } },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        result: 'all good',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 100, output_tokens: 5 },
        modelUsage: { 'codex/gpt-5.5': { inputTokens: 100, outputTokens: 5, costUSD: 0, contextWindow: 272_000 } },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });

  it.each([
    ['bare upstream text', 'This request was flagged for possible cybersecurity risk.'],
    [
      'API Error JSON envelope',
      'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"This request was flagged for possible cybersecurity risk."}}',
    ],
  ] as const)('classifies Claude upstream cybersecurity refusal (%s) as provider-safety-refusal while keeping Done/done accounting', async (_mode, upstreamMessage) => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker(), 'anthropic');
    translateSdkMessage(
      {
        type: 'assistant',
        error: 'invalid_request',
        message: { content: [{ type: 'text', text: upstreamMessage }] },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: upstreamMessage,
        total_cost_usd: 0.02,
        usage: { input_tokens: 150, output_tokens: 0 },
      },
      queue,
      ctx,
    );
    const events = await drain(queue);
    const errors = events.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data).toMatchObject({
      isTerminal: true,
      reason: 'provider-safety-refusal',
      sdkError: 'invalid_request',
      message: upstreamMessage,
    });
    expect(errors[0]?.data).not.toHaveProperty('usageLimit');
    expect(events.some((e) => e.type === 'text')).toBe(false);
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });

  it('does not classify a local plugin error quoting the cybersecurity phrase as provider-safety-refusal', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker(), 'anthropic');
    const localPluginFailure =
      'Local plugin hook failed while scanning log: "This request was flagged for possible cybersecurity risk."';
    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: localPluginFailure,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
      queue,
      ctx,
    );
    const events = await drain(queue);
    const errorData = events.find((e) => e.type === 'error')?.data as Record<string, unknown>;
    expect(errorData).toMatchObject({ message: localPluginFailure, isTerminal: true });
    expect(errorData.reason).toBeUndefined();
  });

  it('classifies Opus 5.5 safeguards flagged + stop_details refusal (even after leaked markup) as provider-safety-refusal with refusalCategory', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker(), 'anthropic');
    const refusalText =
      "API Error: Opus 5.5's safeguards flagged this message. This may be a false positive. Try rephrasing or starting a new session. Details: [reasoning_extraction]";
    translateSdkMessage(
      {
        type: 'assistant',
        message: {
          id: 'msg-refusal-1',
          role: 'assistant',
          stop_reason: 'refusal',
          stop_details: { type: 'refusal', category: 'reasoning_extraction' },
          content: [{ type: 'text', text: '<invoke name="ToolSearch"></invoke>' }],
          usage: { input_tokens: 120, output_tokens: 15 },
        },
        error: 'invalid_request',
      } as never,
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        is_error: false,
        stop_reason: 'refusal',
        result: refusalText,
        usage: { input_tokens: 120, output_tokens: 15 },
      } as never,
      queue,
      ctx,
    );
    const events = await drain(queue);
    const errors = events.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data).toMatchObject({
      isTerminal: true,
      reason: 'provider-safety-refusal',
      refusalCategory: 'reasoning_extraction',
    });
    expect(events.some((e) => e.type === 'text')).toBe(false);
    const done = events.find((e) => e.type === 'done');
    expect(done).toBeDefined();
    expect((done?.data as Record<string, unknown>)?.result).toBe('');
  });

  it.each([
    { outcome: 'fails', isError: true, stopReason: 'end_turn', result: 'API request failed', refusal: true },
    { outcome: 'succeeds', isError: false, stopReason: 'end_turn', result: 'Recovered after retry.', refusal: false },
    { outcome: 'explicitly refuses', isError: false, stopReason: 'refusal', result: 'Blocked response text', refusal: true },
    { outcome: 'returns no output', isError: false, stopReason: 'end_turn', result: '', refusal: true },
    { outcome: 'repeats the error envelope', isError: false, stopReason: 'end_turn', result: 'Blocked', refusal: true },
    { outcome: 'returns a provider refusal', isError: false, stopReason: 'end_turn', result: 'This request was flagged for possible cybersecurity risk.', refusal: true },
  ])('settles a provisional refusal when the SDK reports that the turn $outcome', async ({ isError, stopReason, result, refusal }) => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker(), 'anthropic');
    translateSdkMessage(
      {
        type: 'assistant',
        error: 'invalid_request',
        message: {
          id: 'msg-refusal-retry',
          role: 'assistant',
          stop_reason: 'refusal',
          stop_details: { type: 'refusal', category: 'reasoning_extraction' },
          content: [{ type: 'text', text: 'Blocked' }],
        },
      } as never,
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'system',
        subtype: 'api_retry',
        attempt: 1,
        max_retries: 1,
        retry_delay_ms: 100,
        error_status: 400,
        error: 'invalid_request',
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        is_error: isError,
        result,
        stop_reason: stopReason,
        usage: { input_tokens: 50, output_tokens: 5 },
      } as never,
      queue,
      ctx,
    );

    const events = await drain(queue);
    const errors = events.filter((event) => event.type === 'error').map((event) => event.data);
    expect(errors).toHaveLength(refusal ? 2 : 1);
    expect(errors[0]).toMatchObject({ isTerminal: false, willRetry: true });
    if (refusal) {
      expect(errors[1]).toMatchObject({
        message: 'Blocked',
        isTerminal: true,
        reason: 'provider-safety-refusal',
        refusalCategory: 'reasoning_extraction',
        ...(isError ? { retryAttempt: 1, maxRetries: 1 } : {}),
      });
      expect(events.filter((event) => event.type === 'text')).toEqual([]);
    } else {
      expect(events.find((event) => event.type === 'text')?.data).toMatchObject({ text: result });
    }
    expect(events.find((event) => event.type === 'done')?.data).toMatchObject({
      result: refusal && !isError ? '' : result,
    });
  });

  it('drops stale refusal metadata when a later API-error envelope is not a refusal', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker(), 'anthropic');
    translateSdkMessage(
      {
        type: 'assistant',
        error: 'invalid_request',
        message: {
          id: 'msg-refusal-retry-1',
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: "API Error: Opus 5.5's safeguards flagged this message. This may be a false positive. Try rephrasing or starting a new session. Details: [reasoning_extraction]",
            },
          ],
        },
      } as never,
      queue,
      ctx,
    );
    expect(ctx.turn.pendingApiError).toMatchObject({ safetyRefusal: true, refusalCategory: 'reasoning_extraction' });
    translateSdkMessage(
      {
        type: 'system',
        subtype: 'api_retry',
        attempt: 1,
        max_retries: 1,
        retry_delay_ms: 100,
        error_status: 400,
        error: 'invalid_request',
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        error: 'rate_limit',
        message: {
          id: 'msg-rate-limit-1',
          role: 'assistant',
          content: [{ type: 'text', text: 'Rate limited — retry later. status=429' }],
        },
      } as never,
      queue,
      ctx,
    );
    expect(ctx.turn.pendingApiError?.safetyRefusal).toBeUndefined();
    expect(ctx.turn.pendingApiError?.refusalCategory).toBeUndefined();
    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: 'Rate limited — retry later. status=429',
        stop_reason: 'end_turn',
        usage: { input_tokens: 50, output_tokens: 0 },
      } as never,
      queue,
      ctx,
    );
    const events = await drain(queue);
    const errors = events.filter((event) => event.type === 'error');
    expect(errors.map((event) => event.data)).toMatchObject([
      { isTerminal: false, willRetry: true },
      { isTerminal: true },
    ]);
    const errorData = errors[1]?.data as Record<string, unknown>;
    expect(errorData).toMatchObject({ sdkError: 'rate_limit', errorStatus: 429, isTerminal: true });
    expect(errorData.reason).not.toBe('provider-safety-refusal');
    expect(errorData.refusalCategory).toBeUndefined();
  });

  it('ignores subagent assistant messages when tracking root pendingRefusal state', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker(), 'anthropic');
    translateSdkMessage(
      {
        type: 'system',
        subtype: 'model_refusal_no_fallback',
        api_refusal_category: 'reasoning_extraction',
      } as never,
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        parent_tool_use_id: 'tool-subagent-1',
        message: {
          id: 'msg-child-1',
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Subagent finished normally.' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      } as never,
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        is_error: false,
        result: '',
        usage: { input_tokens: 80, output_tokens: 0 },
      } as never,
      queue,
      ctx,
    );
    const events = await drain(queue);
    expect(events.find((e) => e.type === 'error')?.data).toMatchObject({
      isTerminal: true,
      reason: 'provider-safety-refusal',
      refusalCategory: 'reasoning_extraction',
    });
  });

  it('captures system model_refusal_no_fallback into provider-safety-refusal on terminal result', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker(), 'anthropic');
    translateSdkMessage(
      {
        type: 'system',
        subtype: 'model_refusal_no_fallback',
        api_refusal_category: 'reasoning_extraction',
      } as never,
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        is_error: false,
        result: '',
        usage: { input_tokens: 80, output_tokens: 0 },
      } as never,
      queue,
      ctx,
    );
    const events = await drain(queue);
    const errorData = events.find((e) => e.type === 'error')?.data as Record<string, unknown>;
    expect(errorData).toMatchObject({
      isTerminal: true,
      reason: 'provider-safety-refusal',
      refusalCategory: 'reasoning_extraction',
    });
  });
});

describe('Claude Code premature max_tokens and output-limit classification', () => {
  const maxOutputErr =
    "API Error: Claude's response exceeded the 128000 output token maximum. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable.";

  it('reclassifies 1-token zero-progress max_tokens truncation instead of blaming CLAUDE_CODE_MAX_OUTPUT_TOKENS', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker(), 'custom-token-plan');
    translateSdkMessage(
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'msg_premature',
          stop_reason: 'max_tokens',
          usage: { input_tokens: 640000, output_tokens: 1 },
          content: [
            { type: 'thinking', thinking: 'We', signature: '' },
            { type: 'redacted_thinking', data: 'cindy-provider-hash/#id=rs_1#cindy-pi-history-v1:eyJ0ZXN0IjoxfQ==' },
          ],
        },
      } as never,
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        error: 'max_output_tokens',
        parent_tool_use_id: null,
        message: { content: [{ type: 'text', text: maxOutputErr }] },
      } as never,
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: maxOutputErr,
        usage: { input_tokens: 640000, output_tokens: 1 },
      } as never,
      queue,
      ctx,
    );
    const events = await drain(queue);
    const errorData = events.find((e) => e.type === 'error')?.data as Record<string, unknown>;
    expect(errorData).toMatchObject({
      isTerminal: true,
      reason: 'premature-max-tokens',
    });
    expect(errorData.outputLimit).toBeUndefined();
    expect(String(errorData.message)).toContain('stopped prematurely with max_tokens');
    expect(String(errorData.message)).toContain('switching models or lowering reasoning effort');
    expect(String(errorData.message)).not.toContain('set the CLAUDE_CODE_MAX_OUTPUT_TOKENS');
  });

  it('classifies genuine budget-exhausted max_output_tokens errors as output-limit with outputTokens', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker(), 'custom-token-plan');
    translateSdkMessage(
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'msg_budget',
          stop_reason: 'max_tokens',
          usage: { input_tokens: 100000, output_tokens: 4096 },
          content: [{ type: 'thinking', thinking: 'Long reasoning '.repeat(100), signature: '' }],
        },
      } as never,
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: maxOutputErr,
        usage: { input_tokens: 100000, output_tokens: 4096 },
      } as never,
      queue,
      ctx,
    );
    const events = await drain(queue);
    const errorData = events.find((e) => e.type === 'error')?.data as Record<string, unknown>;
    expect(errorData).toMatchObject({
      isTerminal: true,
      reason: 'output-limit',
      outputLimit: { outputTokens: 4096 },
    });
  });

  it('classifies bridge premature-max-tokens error text as premature-max-tokens', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker(), 'custom-token-plan');
    const bridgeErr =
      'API Error: Upstream model stopped prematurely with max_tokens after 1 output token(s) without visible text or tool calls (requested max_tokens: 128000). Try switching models or lowering reasoning effort.';
    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: bridgeErr,
        usage: { input_tokens: 640000, output_tokens: 0 },
      } as never,
      queue,
      ctx,
    );
    const events = await drain(queue);
    const errorData = events.find((e) => e.type === 'error')?.data as Record<string, unknown>;
    expect(errorData).toMatchObject({
      isTerminal: true,
      reason: 'premature-max-tokens',
    });
    expect(errorData.outputLimit).toBeUndefined();
  });
});
