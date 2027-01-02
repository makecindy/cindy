import { describe, expect, it } from 'vitest';

import {
  createInstructionsInjectionTransform,
  createInstructionsRegistry,
  type InstructionsRegistry,
} from './instructions-injection.js';
import type { ProxyLogger, RequestTransformCtx } from './types.js';

function ctx(headers: Record<string, string>, url = '/v1/responses'): RequestTransformCtx {
  return {
    reqId: 1,
    method: 'POST',
    url,
    headers,
  };
}

function developerMessage(text: string) {
  return {
    type: 'message',
    role: 'developer',
    content: [{ type: 'input_text', text }],
  };
}

function makeRegistry(entries: Array<[string, string]>): InstructionsRegistry {
  const registry = createInstructionsRegistry();
  for (const [threadId, text] of entries) registry.set(threadId, text);
  return registry;
}

function makeLogger(): ProxyLogger & {
  debugEntries: Array<Record<string, unknown>>;
  errorEntries: Array<Record<string, unknown>>;
} {
  const debugEntries: Array<Record<string, unknown>> = [];
  const errorEntries: Array<Record<string, unknown>> = [];
  return {
    debugEntries,
    errorEntries,
    debug: (_msg, entry) => {
      if (entry) debugEntries.push(entry);
    },
    error: (_msg, entry) => {
      if (entry) errorEntries.push(entry);
    },
  };
}

describe('instructions injection transform', () => {
  it('prepends registry instructions as a developer message while preserving top-level instructions', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });
    const body = {
      model: 'gpt-5.4',
      instructions: 'BASE_PROMPT',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    };

    const result = transform(body, ctx({ 'thread-id': 'thread-1' }));

    expect(result).toEqual({
      ...body,
      instructions: 'BASE_PROMPT',
      input: [developerMessage('PRODUCT_PROMPT'), ...body.input],
    });
  });

  it('extends the Lite base message after tool declarations once across streaming retries', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });
    const request = ctx({ 'thread-id': 'thread-1', 'X-OpenAI-Internal-Codex-Responses-Lite': 'true' });
    const tools = { type: 'additional_tools', role: 'developer', id: 'tools_1', tools: [] };
    const base = {
      type: 'message', id: 'msg_base', role: 'developer',
      content: [{ type: 'input_text', text: 'BASE' }],
    };
    const permissions = { type: 'message', role: 'developer', content: 'PERMISSIONS' };
    const user = { role: 'user', content: 'hello' };
    const body = { stream: true, input: [tools, base, permissions, user] };

    const result = transform(body, request);

    expect(result).toEqual({
      stream: true,
      input: [
        tools,
        { ...base, content: [{ type: 'input_text', text: 'BASE\n\nPRODUCT_PROMPT' }] },
        permissions,
        user,
      ],
    });
    expect(base.content[0].text).toBe('BASE');
    expect(transform(result, request)).toBeNull();
  });

  it('adds Lite rules before user input without promoting user text or relying on a prior response', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });
    const request = ctx({ 'thread-id': 'thread-1', 'x-openai-internal-codex-responses-lite': 'true' });
    const user = { role: 'user', content: 'PRODUCT_PROMPT' };
    const body = { previous_response_id: 'resp_1', input: [user] };

    expect(transform(body, request)).toEqual({
      ...body,
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'PRODUCT_PROMPT' }] },
        user,
      ],
    });
  });

  it('moves existing Lite instructions into input without duplicating a registered prompt', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });
    const body = { instructions: 'BASE\n\nPRODUCT_PROMPT', input: 'hello' };
    const headers = { 'thread-id': 'thread-1', 'x-openai-internal-codex-responses-lite': 'true' };

    expect(transform(body, ctx(headers))).toEqual({
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: body.instructions }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      ],
    });
    expect(transform({ input: 'hello' }, ctx({ ...headers, 'x-openai-internal-codex-responses-lite': 'false' })))
      .toEqual({
        input: [
          { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'PRODUCT_PROMPT' }] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
        ],
      });
  });

  it('keeps Lite developer rules on replay and leaves malformed input untouched', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const logger = makeLogger();
    const transform = createInstructionsInjectionTransform({ registry, logger });
    const request = ctx({ 'thread-id': 'thread-1', 'x-openai-internal-codex-responses-lite': 'true' });
    const base = { role: 'developer', content: 'BASE' };
    const replay = { input: [{ ...base, content: 'BASE\n\nPRODUCT_PROMPT' }] };

    expect(transform({ instructions: 'BASE', input: [base] }, request)).toEqual(replay);
    expect(transform({ ...replay, instructions: 'PRODUCT_PROMPT' }, request)).toEqual(replay);
    expect(transform({ input: 42 }, request)).toBeNull();
    expect(logger.errorEntries).toHaveLength(1);
  });

  it('uses header priority and supports case-insensitive header lookup', () => {
    const registry = makeRegistry([
      ['thread-primary', 'PRIMARY_PROMPT'],
      ['thread-secondary', 'SECONDARY_PROMPT'],
    ]);
    const transform = createInstructionsInjectionTransform({ registry });

    const priorityResult = transform(
      { instructions: 'BASE', input: [] },
      ctx({
        'THREAD-ID': 'thread-primary',
        'x-client-request-id': 'thread-secondary',
      }),
    );
    expect(priorityResult).toMatchObject({
      instructions: 'BASE',
      input: [developerMessage('PRIMARY_PROMPT')],
    });

    const requestIdResult = transform(
      { instructions: 'BASE', input: [] },
      ctx({ 'X-Client-Request-ID': 'thread-secondary' }),
    );
    expect(requestIdResult).toMatchObject({
      instructions: 'BASE',
      input: [developerMessage('SECONDARY_PROMPT')],
    });
  });

  it('does not use session-id as a fallback registry key', () => {
    const registry = makeRegistry([['thread-session', 'SESSION_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });

    expect(transform(
      { instructions: 'BASE', input: [] },
      ctx({ 'Session-Id': 'thread-session' }),
    )).toBeNull();
  });

  it('is idempotent for the same body', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });

    const first = transform({ instructions: 'BASE', input: [] }, ctx({ 'thread-id': 'thread-1' }));
    expect(first).toMatchObject({ instructions: 'BASE', input: [developerMessage('PRODUCT_PROMPT')] });

    const second = transform(first, ctx({ 'thread-id': 'thread-1' }));
    expect(second).toBeNull();
  });

  it('does not inject on registry miss and does not use any fallback', () => {
    const registry = makeRegistry([['other-thread', 'WRONG_PROMPT']]);
    const logger = makeLogger();
    const transform = createInstructionsInjectionTransform({ registry, logger });
    const body = { instructions: 'BASE', input: [] };

    const result = transform(body, ctx({ 'thread-id': 'missing-thread' }));

    expect(result).toBeNull();
    expect(body.instructions).toBe('BASE');
    expect(logger.debugEntries.at(-1)).toMatchObject({
      event: 'codex_proxy_injection',
      selectedHeaderName: 'thread-id',
      selectedThreadId: 'missing-thread',
      registryHit: false,
      appended: false,
    });
  });

  it('injects only when pathMatch matches /responses', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });

    const responseResult = transform(
      { instructions: 'BASE', input: [] },
      ctx({ 'thread-id': 'thread-1' }, '/v1/responses?stream=true'),
    );
    expect(responseResult).toMatchObject({ instructions: 'BASE', input: [developerMessage('PRODUCT_PROMPT')] });

    const trailingSlashResult = transform(
      { instructions: 'BASE', input: [] },
      ctx({ 'thread-id': 'thread-1' }, '/v1/responses/'),
    );
    expect(trailingSlashResult).toMatchObject({ instructions: 'BASE', input: [developerMessage('PRODUCT_PROMPT')] });

    const compactResult = transform(
      { instructions: 'BASE', input: [] },
      ctx({ 'thread-id': 'thread-1' }, '/v1/responses/compact'),
    );
    expect(compactResult).toBeNull();
  });

  it('logs inputDeveloperCount for validation', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const logger = makeLogger();
    const transform = createInstructionsInjectionTransform({ registry, logger });

    transform(
      {
        instructions: 'BASE',
        input: [
          { role: 'developer', content: 'dev 1' },
          { role: 'user', content: 'hello' },
          { role: 'developer', content: 'dev 2' },
        ],
      },
      ctx({ 'thread-id': 'thread-1' }),
    );

    expect(logger.debugEntries.at(-1)).toMatchObject({
      event: 'codex_proxy_injection',
      registryHit: true,
      inputDeveloperCount: 2,
      appended: true,
    });
  });

  it('logs structured errors and does not throw on injection failure', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const logger = makeLogger();
    const transform = createInstructionsInjectionTransform({ registry, logger });

    const result = transform(
      { instructions: ['not', 'a', 'string'], input: [] },
      ctx({ 'thread-id': 'thread-1' }),
    );

    expect(result).toBeNull();
    expect(logger.debugEntries.at(-1)).toMatchObject({
      event: 'codex_proxy_injection',
      selectedHeaderName: 'thread-id',
      selectedThreadId: 'thread-1',
      registryHit: true,
      appended: false,
    });
    expect(logger.errorEntries.at(-1)).toMatchObject({
      event: 'codex_proxy_injection_error',
      selectedHeaderName: 'thread-id',
      selectedThreadId: 'thread-1',
      registryHit: true,
      appended: false,
    });
  });

  it('wraps a supported single-object input and injects before it', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });
    const body = { input: { role: 'user', content: 'hi' } };

    const result = transform(body, ctx({ 'thread-id': 'thread-1' }));

    expect(result).toEqual({
      input: [developerMessage('PRODUCT_PROMPT'), { role: 'user', content: 'hi' }],
    });
  });

  it('treats a single-object developer input as already carrying the prompt', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });
    const body = { input: { role: 'developer', content: 'PRODUCT_PROMPT' } };

    expect(transform(body, ctx({ 'thread-id': 'thread-1' }))).toBeNull();
  });

  it('injects a developer message when the body has no instructions field', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });

    const result = transform({ input: [] }, ctx({ 'thread-id': 'thread-1' }));

    expect(result).toEqual({ input: [developerMessage('PRODUCT_PROMPT')] });
  });

  it('preserves string input as a user message after the injected developer message', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });

    const result = transform(
      { instructions: 'BASE', input: 'hello' },
      ctx({ 'thread-id': 'thread-1' }),
    );

    expect(result).toEqual({
      instructions: 'BASE',
      input: [
        developerMessage('PRODUCT_PROMPT'),
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      ],
    });
  });

  it('logs an injection error for non-array non-object input values without throwing', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const logger = makeLogger();
    const transform = createInstructionsInjectionTransform({ registry, logger });

    const result = transform(
      { instructions: 'BASE', input: 42 },
      ctx({ 'thread-id': 'thread-1' }),
    );

    expect(result).toBeNull();
    expect(logger.errorEntries.at(-1)).toMatchObject({
      event: 'codex_proxy_injection_error',
      err: 'responses body input field is not an array or string',
    });
  });

  it('skips injection when body.input already contains product instructions in a developer message array', () => {
    const largePrompt = 'HOST PRODUCT PROMPT\n' + 'x'.repeat(20_000);
    const registry = makeRegistry([['thread-ws', largePrompt]]);
    const logger = makeLogger();
    const transform = createInstructionsInjectionTransform({ registry, logger });
    const body = {
      model: 'gpt-5.4',
      instructions: 'BASE_PROMPT',
      input: [
        {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: largePrompt }],
        },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      ],
    };

    const result = transform(body, ctx({ 'thread-id': 'thread-ws' }));

    expect(result).toBeNull();
    expect(logger.debugEntries.at(-1)).toMatchObject({
      event: 'codex_proxy_injection',
      registryHit: true,
      inputDeveloperCount: 1,
      instructionsBeforeBytes: Buffer.byteLength('BASE_PROMPT', 'utf8'),
      instructionsAfterBytes: Buffer.byteLength('BASE_PROMPT', 'utf8'),
      appended: false,
      alreadyPresent: true,
    });
  });

  it('skips injection when body.input contains product instructions as developer string, wrapped text, or multi-part content', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });

    expect(transform(
      { instructions: 'BASE', input: [{ role: 'developer', content: 'PRODUCT_PROMPT' }] },
      ctx({ 'thread-id': 'thread-1' }),
    )).toBeNull();

    expect(transform(
      {
        instructions: 'BASE',
        input: [{
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: '<!-- marker -->\n\nPRODUCT_PROMPT' }],
        }],
      },
      ctx({ 'thread-id': 'thread-1' }),
    )).toBeNull();

    expect(transform(
      {
        instructions: 'BASE',
        input: [{
          type: 'message',
          role: 'developer',
          content: [
            { type: 'input_text', text: 'PRODUCT_' },
            { type: 'text', text: 'PROMPT' },
          ],
        }],
      },
      ctx({ 'thread-id': 'thread-1' }),
    )).toBeNull();
  });

  it('still injects when matching text only appears in user or assistant messages or when developer messages differ', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });

    const result = transform(
      {
        instructions: 'BASE',
        input: [
          { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'codex scaffolding' }] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'PRODUCT_PROMPT' }] },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'PRODUCT_PROMPT' }] },
        ],
      },
      ctx({ 'thread-id': 'thread-1' }),
    );

    expect(result).toEqual({
      instructions: 'BASE',
      input: [
        developerMessage('PRODUCT_PROMPT'),
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'codex scaffolding' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'PRODUCT_PROMPT' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'PRODUCT_PROMPT' }] },
      ],
    });
  });

  it('treats empty string registry entries as route-only without mutating instructions or logging errors', () => {
    const registry = makeRegistry([['thread-ws', '']]);
    const logger = makeLogger();
    const transform = createInstructionsInjectionTransform({ registry, logger });

    expect(transform({ instructions: 'BASE', input: [] }, ctx({ 'thread-id': 'thread-ws' }))).toBeNull();
    expect(transform({ instructions: ['not', 'a', 'string'], input: [] }, ctx({ 'thread-id': 'thread-ws' }))).toBeNull();
    expect(logger.errorEntries).toHaveLength(0);
    expect(logger.debugEntries.at(-1)).toMatchObject({
      event: 'codex_proxy_injection',
      registryHit: false,
      appended: false,
      alreadyPresent: false,
    });
  });

  it('appends turn-scoped top-level instructions for previous_response_id continuations', () => {
    const registry = makeRegistry([['thread-cont', 'PRODUCT_PROMPT']]);
    const logger = makeLogger();
    const transform = createInstructionsInjectionTransform({ registry, logger });
    const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next turn' }] }];
    const body = {
      model: 'gpt-5.4',
      instructions: 'BASE_PROMPT',
      previous_response_id: 'resp_prev',
      input,
    };

    const result = transform(body, ctx({ 'thread-id': 'thread-cont' }));

    expect(result).toEqual({
      model: 'gpt-5.4',
      instructions: 'BASE_PROMPT\n\nPRODUCT_PROMPT',
      previous_response_id: 'resp_prev',
      input,
    });
    expect(logger.debugEntries.at(-1)).toMatchObject({
      event: 'codex_proxy_injection',
      appended: true,
      alreadyPresent: false,
      linkedContinuation: true,
    });
  });

  it('appends turn-scoped top-level instructions for conversation continuations without a developer message', () => {
    const registry = makeRegistry([['thread-conv', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });
    const body = {
      model: 'gpt-5.4',
      conversation: { id: 'conv-1' },
      input: 'plain user turn',
    };

    const result = transform(body, ctx({ 'thread-id': 'thread-conv' }));

    expect(result).toEqual({
      model: 'gpt-5.4',
      conversation: { id: 'conv-1' },
      instructions: 'PRODUCT_PROMPT',
      input: 'plain user turn',
    });
  });

  it('keeps fresh requests on the developer-message path when continuation fields are empty', () => {
    const registry = makeRegistry([['thread-fresh', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });
    const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fresh' }] }];
    const body = {
      model: 'gpt-5.4',
      previous_response_id: '',
      conversation: '',
      input,
    };

    const result = transform(body, ctx({ 'thread-id': 'thread-fresh' }));

    expect(result).toEqual({
      model: 'gpt-5.4',
      previous_response_id: '',
      conversation: '',
      input: [developerMessage('PRODUCT_PROMPT'), ...input],
    });
  });

  it('keeps a Lite continuation on the Lite branch instead of appending top-level instructions', () => {
    const registry = makeRegistry([['thread-lite-link', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });
    const body = { previous_response_id: 'resp_prev', instructions: 'BASE', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] };

    const lite = transform(body, ctx({ 'thread-id': 'thread-lite-link', 'x-openai-internal-codex-responses-lite': 'true' }));
    expect(lite).toEqual({
      previous_response_id: 'resp_prev',
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'BASE\n\nPRODUCT_PROMPT' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      ],
    });
    expect(lite && typeof lite === 'object' ? 'instructions' in lite : lite).toBe(false);

    const conversation = transform(
      { ...body, previous_response_id: undefined, conversation: { id: 'conv-1' } },
      ctx({ 'thread-id': 'thread-lite-link', 'x-openai-internal-codex-responses-lite': 'true' }),
    );
    expect(conversation && typeof conversation === 'object' ? 'instructions' in conversation : conversation).toBe(false);
  });

  it('appends top-level instructions for a non-Lite continuation and keeps the input untouched', () => {
    const registry = makeRegistry([['thread-link', 'PRODUCT_PROMPT']]);
    const logger = makeLogger();
    const transform = createInstructionsInjectionTransform({ registry, logger });
    const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }];
    const body = { previous_response_id: 'resp_prev', instructions: 'BASE', input };

    expect(transform(body, ctx({ 'thread-id': 'thread-link' }))).toEqual({
      previous_response_id: 'resp_prev',
      instructions: 'BASE\n\nPRODUCT_PROMPT',
      input,
    });
    expect(logger.debugEntries.at(-1)).toMatchObject({
      event: 'codex_proxy_injection',
      appended: true,
      linkedContinuation: true,
    });
  });

  it('inserts the developer message after leading additional_tools entries on a fresh request', () => {
    const registry = makeRegistry([['thread-tools', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });
    const additionalTools = { type: 'additional_tools', tools: [] };
    const input = [additionalTools, { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }];

    expect(transform({ input }, ctx({ 'thread-id': 'thread-tools' }))).toEqual({
      input: [additionalTools, developerMessage('PRODUCT_PROMPT'), input[1]],
    });
  });

  it('treats a continuation whose top-level instructions already carry the prompt as already present', () => {
    const registry = makeRegistry([['thread-dupe', 'PRODUCT_PROMPT']]);
    const logger = makeLogger();
    const transform = createInstructionsInjectionTransform({ registry, logger });
    const body = {
      previous_response_id: 'resp_prev',
      instructions: 'BASE\n\nPRODUCT_PROMPT',
      input: [],
    };

    expect(transform(body, ctx({ 'thread-id': 'thread-dupe' }))).toBeNull();
    expect(logger.debugEntries.at(-1)).toMatchObject({
      event: 'codex_proxy_injection',
      appended: false,
      alreadyPresent: true,
      linkedContinuation: false,
    });
  });
});
