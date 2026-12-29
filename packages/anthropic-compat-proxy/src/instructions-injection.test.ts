import { describe, expect, it } from 'vitest';

import {
  createInstructionsInjectionTransform,
  createInstructionsRegistry,
  createInstructionsSeededHistory,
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

  it('logs an injection error for non-array input values without throwing', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const logger = makeLogger();
    const transform = createInstructionsInjectionTransform({ registry, logger });

    const result = transform(
      { instructions: 'BASE', input: { value: 'hello' } },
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

  it.each([
    ['previous_response_id', { previous_response_id: 'resp_prev' }],
    ['conversation id', { conversation: 'conv_prev' }],
    ['conversation object', { conversation: { id: 'conv_prev' } }],
  ])('injects the first request with an unseeded %s link', (_label, link) => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });
    const body = {
      instructions: 'BASE',
      ...link,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue' }] }],
    };

    expect(transform(body, ctx({ 'thread-id': 'thread-1' }))).toEqual({
      ...body,
      input: [developerMessage('PRODUCT_PROMPT'), ...body.input],
    });
  });

  it('skips linked previous_response_id continuations after the response was accepted', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const logger = makeLogger();
    const seededHistory = createInstructionsSeededHistory();
    const transform = createInstructionsInjectionTransform({ registry, logger, seededHistory });
    const first = {
      instructions: 'BASE',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    };
    expect(transform(first, ctx({ 'thread-id': 'thread-1' }))).toEqual({
      ...first,
      input: [developerMessage('PRODUCT_PROMPT'), ...first.input],
    });
    seededHistory.accept(1, 'resp_prev');

    const continuation = {
      instructions: 'BASE',
      previous_response_id: 'resp_prev',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue' }] }],
    };
    expect(transform(continuation, ctx({ 'thread-id': 'thread-1' }))).toBeNull();
    expect(logger.debugEntries.at(-1)).toMatchObject({
      event: 'codex_proxy_injection',
      registryHit: true,
      appended: false,
      alreadyPresent: true,
    });
  });

  it('injects when previous_response_id references an unaccepted parent after a child injection', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const seededHistory = createInstructionsSeededHistory();
    const transform = createInstructionsInjectionTransform({ registry, seededHistory });
    expect(transform({
      instructions: 'BASE',
      previous_response_id: 'resp_parent',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    }, ctx({ 'thread-id': 'thread-1' }))).not.toBeNull();
    seededHistory.accept(1, 'resp_child');

    const retry = {
      instructions: 'BASE',
      previous_response_id: 'resp_parent',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    };
    expect(transform(retry, { ...ctx({ 'thread-id': 'thread-1' }), reqId: 2 })).toEqual({
      ...retry,
      input: [developerMessage('PRODUCT_PROMPT'), ...retry.input],
    });
  });

  it('injects a retry on a new request id for a rejected request', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const seededHistory = createInstructionsSeededHistory();
    const transform = createInstructionsInjectionTransform({ registry, seededHistory });
    const body = {
      instructions: 'BASE',
      conversation: 'conv_rejected',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    };
    expect(transform(body, ctx({ 'thread-id': 'thread-1' }))).not.toBeNull();

    const retry = {
      instructions: 'BASE',
      conversation: 'conv_rejected',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    };
    expect(transform(retry, { ...ctx({ 'thread-id': 'thread-1' }), reqId: 2 })).toEqual({
      ...retry,
      input: [developerMessage('PRODUCT_PROMPT'), ...retry.input],
    });
  });

  it.each([
    ['conversation id', { conversation: 'conv_prev' }],
    ['conversation object', { conversation: { id: 'conv_prev' } }],
  ])('skips linked %s continuations after the conversation was accepted', (_label, link) => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const seededHistory = createInstructionsSeededHistory();
    const transform = createInstructionsInjectionTransform({ registry, seededHistory });
    const first = {
      instructions: 'BASE',
      ...link,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    };
    expect(transform(first, ctx({ 'thread-id': 'thread-1' }))).toEqual({
      ...first,
      input: [developerMessage('PRODUCT_PROMPT'), ...first.input],
    });
    seededHistory.accept(1, 'resp_conv');

    const continuation = {
      instructions: 'BASE',
      ...link,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue' }] }],
    };
    expect(transform(continuation, { ...ctx({ 'thread-id': 'thread-1' }), reqId: 2 })).toBeNull();
  });

  it('remembers a conversation seeded by an existing developer message after acceptance', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const seededHistory = createInstructionsSeededHistory();
    const transform = createInstructionsInjectionTransform({ registry, seededHistory });
    const first = {
      instructions: 'BASE',
      conversation: { id: 'conv_seen' },
      input: [
        developerMessage('PRODUCT_PROMPT'),
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      ],
    };
    expect(transform(first, ctx({ 'thread-id': 'thread-1' }))).toBeNull();
    seededHistory.accept(1, 'resp_seen');

    const continuation = {
      instructions: 'BASE',
      conversation: { id: 'conv_seen' },
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue' }] }],
    };
    expect(transform(continuation, { ...ctx({ 'thread-id': 'thread-1' }), reqId: 2 })).toBeNull();
  });

  it('acceptVerified commits the conversation key from the dispatched body', () => {
    const seededHistory = createInstructionsSeededHistory();
    seededHistory.stage(1, 'PRODUCT_PROMPT', 'conversation:conv_staged');
    seededHistory.acceptVerified(1, 'resp_dispatched', {
      instructions: 'BASE',
      conversation: { id: 'conv_dispatched' },
      input: [
        developerMessage('PRODUCT_PROMPT'),
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      ],
    });
    expect(seededHistory.hasConversationSeed('conversation:conv_dispatched', 'PRODUCT_PROMPT')).toBe(true);
    expect(seededHistory.hasConversationSeed('conversation:conv_staged', 'PRODUCT_PROMPT')).toBe(false);
    expect(seededHistory.hasResponseSeed('resp_dispatched', 'PRODUCT_PROMPT')).toBe(true);
  });

  it('acceptVerified commits no conversation key when the rewrite removed it', () => {
    const seededHistory = createInstructionsSeededHistory();
    seededHistory.stage(1, 'PRODUCT_PROMPT', 'conversation:conv_staged');
    seededHistory.acceptVerified(1, 'resp_noconv', {
      instructions: 'BASE',
      input: [
        developerMessage('PRODUCT_PROMPT'),
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      ],
    });
    expect(seededHistory.hasConversationSeed('conversation:conv_staged', 'PRODUCT_PROMPT')).toBe(false);
    expect(seededHistory.hasResponseSeed('resp_noconv', 'PRODUCT_PROMPT')).toBe(true);
  });

  it('accepts verified seeds when a provider normalized the developer message to system', () => {
    const seededHistory = createInstructionsSeededHistory();
    seededHistory.stage(1, 'PRODUCT_PROMPT', 'conversation:conv_system');
    seededHistory.acceptVerified(1, 'resp_system', {
      instructions: 'BASE',
      conversation: 'conv_system',
      input: [
        { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'PRODUCT_PROMPT' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      ],
    });
    expect(seededHistory.hasResponseSeed('resp_system', 'PRODUCT_PROMPT')).toBe(true);
    expect(seededHistory.hasConversationSeed('conversation:conv_system', 'PRODUCT_PROMPT')).toBe(true);
  });

  it('rejects verified seeds when only system messages without the product prompt remain', () => {
    const seededHistory = createInstructionsSeededHistory();
    seededHistory.stage(1, 'PRODUCT_PROMPT', 'conversation:conv_stripped');
    seededHistory.acceptVerified(1, 'resp_stripped', {
      instructions: 'BASE',
      conversation: 'conv_stripped',
      input: [
        { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'unrelated' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      ],
    });
    expect(seededHistory.hasResponseSeed('resp_stripped', 'PRODUCT_PROMPT')).toBe(false);
    expect(seededHistory.hasConversationSeed('conversation:conv_stripped', 'PRODUCT_PROMPT')).toBe(false);
  });

  it('keeps a pending seed across transport settlement so late decoder completion can commit it', () => {
    const seededHistory = createInstructionsSeededHistory();
    seededHistory.stage(7, 'PRODUCT_PROMPT', 'conversation:conv_late');
    seededHistory.acceptVerified(7, 'resp_late', {
      instructions: 'BASE',
      conversation: 'conv_late',
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'PRODUCT_PROMPT' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      ],
    });
    expect(seededHistory.hasResponseSeed('resp_late', 'PRODUCT_PROMPT')).toBe(true);
    expect(seededHistory.hasConversationSeed('conversation:conv_late', 'PRODUCT_PROMPT')).toBe(true);
  });

  it('evicts the oldest pending seed once the pending limit is exceeded', () => {
    const seededHistory = createInstructionsSeededHistory();
    seededHistory.stage(0, 'PROMPT_FIRST', null);
    for (let reqId = 1; reqId <= 1024; reqId += 1) {
      seededHistory.stage(reqId, `PROMPT_${reqId}`, null);
    }
    seededHistory.acceptVerified(0, 'resp_evicted', {
      input: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'PROMPT_FIRST' }] }],
    });
    expect(seededHistory.hasResponseSeed('resp_evicted', 'PROMPT_FIRST')).toBe(false);
    seededHistory.acceptVerified(1024, 'resp_kept', {
      input: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'PROMPT_1024' }] }],
    });
    expect(seededHistory.hasResponseSeed('resp_kept', 'PROMPT_1024')).toBe(true);
  });

  it('does not treat top-level instructions as seeded linked history', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });
    const first = {
      instructions: 'PRODUCT_PROMPT',
      conversation: 'conv_instructions',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    };
    expect(transform(first, ctx({ 'thread-id': 'thread-1' }))).toBeNull();

    const continuation = {
      instructions: 'BASE',
      conversation: 'conv_instructions',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue' }] }],
    };
    expect(transform(continuation, ctx({ 'thread-id': 'thread-1' }))).toEqual({
      ...continuation,
      input: [developerMessage('PRODUCT_PROMPT'), ...continuation.input],
    });
  });

  it('injects updated product instructions after a conversation was seeded with the previous prompt', () => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const seededHistory = createInstructionsSeededHistory();
    const transform = createInstructionsInjectionTransform({ registry, seededHistory });
    const first = {
      instructions: 'BASE',
      conversation: 'conv_updated',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    };
    expect(transform(first, ctx({ 'thread-id': 'thread-1' }))).toEqual({
      ...first,
      input: [developerMessage('PRODUCT_PROMPT'), ...first.input],
    });

    seededHistory.accept(1, 'resp_updated');
    registry.set('thread-1', 'UPDATED_PRODUCT_PROMPT');
    const continuation = {
      instructions: 'BASE',
      conversation: 'conv_updated',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue' }] }],
    };
    expect(transform(continuation, ctx({ 'thread-id': 'thread-1' }))).toEqual({
      ...continuation,
      input: [developerMessage('UPDATED_PRODUCT_PROMPT'), ...continuation.input],
    });
  });

  it.each([
    ['previous_response_id is null', { previous_response_id: null }],
    ['previous_response_id is empty', { previous_response_id: '' }],
    ['conversation is null', { conversation: null }],
    ['conversation is empty', { conversation: '' }],
  ])('still injects when %s', (_label, link) => {
    const registry = makeRegistry([['thread-1', 'PRODUCT_PROMPT']]);
    const transform = createInstructionsInjectionTransform({ registry });
    const body = {
      instructions: 'BASE',
      ...link,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    };

    expect(transform(body, ctx({ 'thread-id': 'thread-1' }))).toEqual({
      ...body,
      input: [developerMessage('PRODUCT_PROMPT'), ...body.input],
    });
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
});
