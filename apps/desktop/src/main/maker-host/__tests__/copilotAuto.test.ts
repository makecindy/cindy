import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import type { RequestTransformCtx } from '@cindy/anthropic-compat-proxy';
import { parseModelsListResponse } from '@cindy/model-providers';
import { withCopilotAutoModel } from '../copilot-account-url.js';
import { copilotAutoDecision } from '../copilot-auto.js';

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

async function runDecision(fetchImpl: OutboundFetch, options: { host?: string; active?: () => boolean } = {}) {
  const res = Object.assign(new EventEmitter(), {
    destroyed: false, headersSent: false, writeHead: vi.fn(), end: vi.fn(),
  });
  const decision = copilotAutoDecision({
    upstreamOverride: options.host ?? origin, headerOverride: { authorization: 'Bearer fixture-account' },
    dispatchGenerationValid: options.active,
  }, fetchImpl);
  await decision.localHandler!({
    rawBody: Buffer.alloc(0),
    parsedBody: { model: 'auto', input: [{ role: 'user', content: [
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
      expect.objectContaining({ id: 'auto', discoveredMetadata: expect.objectContaining({ nativeApi: 'openai-responses' }) }),
    ]);
    expect(withCopilotAutoModel(discovered, { data: models.data.slice(1) })).toEqual(discovered);
  });

  it('inserts the session token only at the selected model endpoint', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      expect(init?.redirect).toBe('error');
      const headers = new Headers(init?.headers);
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
    const res = await runDecision(fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(res.writeHead.mock.calls[0]?.[0]).toBe(200);
    expect(res.end.mock.calls[0]?.[0]).toContain('ok');
    expect(res.end.mock.calls[0]?.[0]).not.toContain(testToken);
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
