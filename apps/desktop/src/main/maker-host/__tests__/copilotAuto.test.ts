import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import type { RequestTransformCtx } from '@cindy/anthropic-compat-proxy';
import { parseModelsListResponse } from '@cindy/model-providers';
import { withCopilotAutoModel } from '../copilot-account-url.js';
import { copilotAutoDecision } from '../copilot-auto.js';
import { OwnerBoundaryPendingError } from '../owner-boundary-error.js';

const origin = 'https://api.business.githubcopilot.com';
const models = {
  data: [
    { id: 'fixture-chat', auto: true, model_picker_enabled: false, supported_endpoints: ['/chat/completions'],
      capabilities: { type: 'chat', limits: { max_context_window_tokens: 32_000, max_output_tokens: 4096 } } },
    { id: 'fixture-fixed', supported_endpoints: ['/responses'], capabilities: { type: 'chat' } },
    { id: 'fixture-disabled', auto: true, capabilities: { type: 'chat' }, policy: { state: 'disabled' } },
  ],
};

const testToken = 'fixture-session-secret';
type OutboundFetch = Parameters<typeof copilotAutoDecision>[1];
const pick = () => ({
  selected_model: { id: 'fixture-chat' }, session_token: testToken, expires_at: Math.ceil(Date.now() / 1000) + 60,
});

const stream = [
  { id: 'fixture-reply', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }] },
  { id: 'fixture-reply', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } },
].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';

async function runDecision(fetchImpl: OutboundFetch, options: {
  host?: string;
  active?: () => boolean;
  assertOwnerCurrent?: () => void;
  headers?: Record<string, string>;
  stream?: boolean;
  input?: unknown;
} = {}) {
  const res = Object.assign(new EventEmitter(), {
    destroyed: false, headersSent: false, writeHead: vi.fn(), end: vi.fn(),
  });
  const decision = copilotAutoDecision({
    upstreamOverride: options.host ?? origin, headerOverride: { authorization: 'Bearer fixture-account', ...options.headers },
    dispatchGenerationValid: options.active,
  }, fetchImpl, options.assertOwnerCurrent);
  await decision.localHandler!({
    rawBody: Buffer.alloc(0),
    parsedBody: { model: 'auto', stream: options.stream, input: options.input ?? [{ role: 'user', content: [
      { type: 'input_text', text: 'route this' },
    ] }] },
    ctx: {} as RequestTransformCtx,
    res: res as unknown as ServerResponse,
  });
  return res;
}

describe('Copilot Auto', () => {
  it('derives Auto for the account pool without dropping fixed models', () => {
    const discovered = parseModelsListResponse(models, `${origin}/models`)!;
    expect(withCopilotAutoModel(discovered, models)).toEqual([
      ...discovered,
      { id: 'auto', name: 'Auto', contextWindow: 32_000,
        discoveredMetadata: { mode: 'chat', nativeApi: 'openai-responses', contextWindow: 32_000, maxOutputTokens: 4096 } },
    ]);
    expect(withCopilotAutoModel(discovered, { data: models.data.slice(1) })).toEqual(discovered);
  });

  it('uses the lowest valid candidate budgets even when some candidates omit limits', () => {
    const catalog = { data: [
      ...models.data,
      { id: 'fixture-limited', auto: true, capabilities: { type: 'chat', limits: {
        max_context_window_tokens: 64_000, max_prompt_tokens: 24_000, max_output_tokens: 2048,
      } } },
      { id: 'fixture-unknown', auto: true, capabilities: { type: 'chat', limits: {
        max_context_window_tokens: '1024', max_prompt_tokens: 0, max_output_tokens: 1.5,
      } } },
    ] };
    const discovered = parseModelsListResponse(catalog, `${origin}/models`)!;
    expect(withCopilotAutoModel(discovered, catalog).at(-1)).toMatchObject({
      id: 'auto', contextWindow: 24_000,
      discoveredMetadata: { contextWindow: 24_000, maxOutputTokens: 2048 },
    });
  });

  it('routes for images in earlier input while sending only the latest user text to Auto', async () => {
    const input = [
      { role: 'user', content: [{ type: 'input_image',
        image_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' }] },
      { role: 'user', content: 'what does that image show?' },
    ];
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(models))
      .mockResolvedValueOnce(Response.json(pick()))
      .mockResolvedValueOnce(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }));
    const res = await runDecision(fetchImpl, { input });
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toEqual({
      prompt: 'what does that image show?', has_image: true,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(res.writeHead.mock.calls[0]?.[0]).toBe(200);
  });

  it('inserts the session token only at the selected model endpoint', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      expect(init?.redirect).toBe('error');
      const headers = new Headers(init?.headers);
      expect(headers.get('editor-version')).toBe('test-editor');
      expect(headers.get('copilot-integration-id')).toBe('test-integration');
      expect(headers.get('cookie')).toBeNull();
      if (String(input) === `${origin}/models`) {
        expect(headers.get('copilot-session-token')).toBeNull();
        return Response.json(models);
      }
      if (String(input) === `${origin}/auto`) {
        expect(headers.get('copilot-session-token')).toBeNull();
        expect(headers.get('authorization')).toBe('Bearer fixture-account');
        expect(JSON.parse(String(init?.body))).toEqual({ prompt: 'route this' });
        return Response.json(pick());
      }
      expect(String(input)).toBe(`${origin}/chat/completions`);
      expect(headers.get('copilot-session-token')).toBe(testToken);
      expect(headers.get('authorization')).toBe('Bearer fixture-account');
      expect(JSON.parse(String(init?.body)).model).toBe('fixture-chat');
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    });
    const res = await runDecision(fetchImpl, {
      headers: { 'Editor-Version': 'test-editor', 'CopILot-Integration-Id': 'test-integration',
        'Copilot-Session-Token': 'untrusted-token', Cookie: 'untrusted-cookie' },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(res.writeHead.mock.calls[0]?.[0]).toBe(200);
    expect(res.end.mock.calls[0]?.[0]).toContain('ok');
    expect(res.end.mock.calls[0]?.[0]).not.toContain(testToken);
  });

  it.each([false, true])('surfaces the owner boundary before inference headers (stream: %s)', async stream => {
    let dispatches = 0;
    let current = true;
    const request = runDecision(async (input, _init, admit) => {
      if (String(input).endsWith('/chat/completions')) current = false;
      admit?.();
      dispatches++;
      return Response.json(dispatches === 1 ? models : pick());
    }, { stream, assertOwnerCurrent: () => {
      if (!current) throw new OwnerBoundaryPendingError();
    } });
    await expect(request).rejects.toBeInstanceOf(OwnerBoundaryPendingError);
    expect(dispatches).toBe(2);
  });

  it.each([
    ['fixture-chat', ['/chat/completions', '/v1/messages'], '/v1/messages'],
    ['claude-fable-5', undefined, '/v1/messages'],
    ['fixture-chat', ['/unsupported'], undefined],
  ] as const)('selects a supported fallback for %s from %j', async (id, endpoints, path) => {
    const requested: string[] = [];
    const fetchImpl: OutboundFetch = async input => {
      const pathname = new URL(String(input)).pathname;
      requested.push(pathname);
      if (pathname === '/models') return Response.json({ data: [{
        ...models.data[0], id, supported_endpoints: endpoints,
      }] });
      if (pathname === '/auto') return Response.json({ ...pick(), selected_model: { id } });
      return new Response(null, { status: 400 });
    };
    await runDecision(fetchImpl);
    expect(requested).toEqual(['/models', '/auto', ...(path ? [path] : [])]);
  });

  it('uses the account output limit for a selected model in the bundled catalog', async () => {
    const id = 'claude-fable-5';
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{
        id, auto: true, supported_endpoints: ['/v1/messages'],
        capabilities: { type: 'chat', limits: { max_output_tokens: 1536 } },
      }] }))
      .mockResolvedValueOnce(Response.json({ ...pick(), selected_model: { id } }))
      .mockResolvedValueOnce(new Response(null, { status: 400 }));
    await runDecision(fetchImpl);
    expect(new URL(String(fetchImpl.mock.calls[2]?.[0]))).toMatchObject({ origin, pathname: '/v1/messages' });
    expect(JSON.parse(String(fetchImpl.mock.calls[2]?.[1]?.body))).toMatchObject({ model: id, max_tokens: 1536 });
  });

  it('fails closed if the account changes while resolving Auto', async () => {
    let active = true;
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(models)).mockImplementationOnce(async () => {
      active = false;
      return Response.json(pick());
    });
    const res = await runDecision(fetchImpl, { active: () => active });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(res.writeHead.mock.calls[0]?.[0]).toBe(502);
    expect(res.end.mock.calls[0]?.[0]).not.toContain(testToken);
  });

  it('retains the inference overflow marker without exposing the upstream message', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(models))
      .mockResolvedValueOnce(Response.json(pick()))
      .mockResolvedValueOnce(Response.json({
        error: { code: 'context_length_exceeded', message: 'private upstream details' },
      }, { status: 400 }));
    const res = await runDecision(fetchImpl);
    expect(res.end.mock.calls[0]?.[0]).toContain('reason=context_length_exceeded');
    expect(res.end.mock.calls[0]?.[0]).not.toContain('private upstream details');
  });

  it.each([401, 403, 429, 500])('preserves only known setup statuses (%i)', async status => {
    for (const stage of ['models', 'routing']) {
      const fetchImpl = vi.fn<typeof fetch>();
      if (stage === 'routing') fetchImpl.mockResolvedValueOnce(Response.json(models));
      fetchImpl.mockResolvedValueOnce(new Response('private upstream details', { status }));
      const res = await runDecision(fetchImpl);
      expect(res.writeHead.mock.calls[0]?.[0]).toBe(status === 500 ? 502 : status);
      expect(res.end.mock.calls[0]?.[0]).not.toContain('private upstream details');
    }
  });

  it('refuses an untrusted destination before issuing any request', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const res = await runDecision(fetchImpl, { host: 'https://api.business.githubcopilot.com.example.org' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(res.writeHead.mock.calls[0]?.[0]).toBe(502);
  });

  it('rechecks the account when the outbound transport is ready to dispatch', async () => {
    let active = true;
    const outbound = vi.fn<typeof fetch>();
    const res = await runDecision(async (_input, _init, admit) => {
      await Promise.resolve();
      active = false;
      admit?.();
      return outbound(_input, _init);
    }, { active: () => active });
    expect(outbound).not.toHaveBeenCalled();
    expect(res.writeHead.mock.calls[0]?.[0]).toBe(502);
  });
});
