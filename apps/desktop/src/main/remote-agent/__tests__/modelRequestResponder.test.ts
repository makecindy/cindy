import { randomUUID } from 'node:crypto';

import type { RemoteAgentModelRequest, RemoteAgentReply } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteModelRequestFailureAction, RemoteModelRequestVerdict } from '../../../shared/remoteModelRequest.js';
import { createRemoteModelRequestResponder } from '../controller/modelRequestResponder.js';
import { createHostModelRequestBroker } from '../host/modelRequestBroker.js';
import { decodeModelRequestBody, encodeModelRequestBody, type RemoteModelRequestSessionPort } from '../modelRequest.js';

const ORIGINAL = { model: 'model', messages: [{ role: 'user', content: 'question' }] };
const body = await encodeModelRequestBody({ request: ORIGINAL });

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

function setup(run: RemoteModelRequestSessionPort['run'] = async () => ({ action: 'allow' })) {
  const state = { permitted: true, provider: 'provider-a' as string | null, current: true };
  const port = {
    failurePolicy: vi.fn(async (): Promise<RemoteModelRequestFailureAction | null> => 'allow'),
    run: vi.fn(run),
    onUnsupported: vi.fn(),
  };
  const responder = createRemoteModelRequestResponder({
    sessionId: 'task', kind: 'claude-code', port, newId: randomUUID,
    isPermitted: () => state.permitted, readProviderId: () => state.provider,
  });
  responder.connected(true);
  const request = (generation: string, change: Partial<RemoteAgentModelRequest> = {}): RemoteAgentModelRequest => ({
    type: 'model-request', version: 1, requestId: randomUUID(), requestStartedAt: 1, generation,
    routeGeneration: 0, budgetMs: 1_000, body, ...change,
  });
  const answer = (value: RemoteAgentModelRequest, signal = new AbortController().signal) =>
    responder.answer(value, signal, () => state.current);
  return { state, port, responder, request, answer, turn: async () => (await responder.turnGrant())!.generation };
}

const refused = (reply: RemoteAgentReply) => reply.type === 'error' ? reply.error.code : reply.type;

describe('model request answers on the task computer', () => {
  it('reviews a repeated request once, including while the first answer is pending', async () => {
    const gate = Promise.withResolvers<RemoteModelRequestVerdict>();
    const { port, request, answer, turn } = setup(() => gate.promise);
    const repeated = request(await turn());
    const first = answer(repeated);
    const second = answer(repeated);
    gate.resolve({ action: 'transform', request: { ...ORIGINAL, system: 'changed' } });
    const replies = await Promise.all([first, second, answer(repeated)]);
    expect(port.run).toHaveBeenCalledOnce();
    expect(new Set(replies).size).toBe(1);
    expect(replies[0]).toMatchObject({ type: 'model-request', requestId: repeated.requestId, outcome: { action: 'transform' } });
  });

  it('never answers a reused request id with the verdict of another turn or connection', async () => {
    let count = 0;
    const { port, responder, request, answer, turn } = setup(async () => {
      count += 1;
      return { action: 'transform', request: { ...ORIGINAL, system: `review ${count}` } };
    });
    const requestId = randomUUID();
    const read = async (reply: RemoteAgentReply) => reply.type === 'model-request' && reply.outcome.action === 'transform'
      ? (await decodeModelRequestBody(reply.outcome.body)).system : refused(reply);
    const first = await turn();
    expect(await read(await answer(request(first, { requestId })))).toBe('review 1');
    const second = await turn();
    expect(await read(await answer(request(second, { requestId })))).toBe('review 2');
    expect(refused(await answer(request(first, { requestId })))).toBe('MODEL_REQUEST_EXPIRED');
    responder.connected(true);
    expect(refused(await answer(request(second, { requestId })))).toBe('MODEL_REQUEST_EXPIRED');
    expect(await read(await answer(request(await turn(), { requestId })))).toBe('review 3');
    expect(port.run).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['permission', 'MODEL_REQUEST_NOT_PERMITTED', (env: ReturnType<typeof setup>) => { env.state.permitted = false; }],
    ['the connection', 'MODEL_REQUEST_EXPIRED', (env: ReturnType<typeof setup>) => { env.state.current = false; }],
    ['the selected provider', 'MODEL_REQUEST_ROUTE_CHANGED', (env: ReturnType<typeof setup>) => { env.state.provider = 'provider-b'; }],
    ['the model route', 'MODEL_REQUEST_CANCELLED', (env: ReturnType<typeof setup>) => { env.responder.beginRouteSwitch()(); }],
    ['the running turn', 'MODEL_REQUEST_CANCELLED', (env: ReturnType<typeof setup>) => { env.responder.interrupt(); }],
    ['the task', 'MODEL_REQUEST_CANCELLED', (env: ReturnType<typeof setup>) => { env.responder.close(); }],
  ])('withholds a finished rewrite after losing %s', async (_name, code, lose) => {
    const reviewing = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<RemoteModelRequestVerdict>();
    const env = setup(() => { reviewing.resolve(); return gate.promise; });
    const reply = env.answer(env.request(await env.turn()));
    await reviewing.promise;
    lose(env);
    gate.resolve({ action: 'transform', request: { ...ORIGINAL, system: 'late' } });
    expect(refused(await reply)).toBe(code);
  });

  it('does not replay a verdict obtained before a route switch', async () => {
    const env = setup(async () => ({ action: 'transform', request: { ...ORIGINAL, system: 'old route' } }));
    const repeated = env.request(await env.turn());
    expect((await env.answer(repeated)).type).toBe('model-request');
    const end = env.responder.beginRouteSwitch();
    expect(refused(await env.answer(repeated))).toBe('MODEL_REQUEST_ROUTE_CHANGED');
    end();
    expect(refused(await env.answer(repeated))).toBe('MODEL_REQUEST_EXPIRED');
    expect(env.port.run).toHaveBeenCalledOnce();
  });

  it('refuses an older route once a newer one was seen', async () => {
    const env = setup();
    const generation = await env.turn();
    expect((await env.answer(env.request(generation, { routeGeneration: 2 }))).type).toBe('model-request');
    expect(refused(await env.answer(env.request(generation, { routeGeneration: 1 })))).toBe('MODEL_REQUEST_ROUTE_CHANGED');
    expect(env.port.run).toHaveBeenCalledOnce();
  });

  it('limits one request to its budget and one turn to five seconds in total', async () => {
    let started = Promise.withResolvers<AbortSignal>();
    const env = setup(({ signal }) => { started.resolve(signal); return new Promise(() => {}); });
    const generation = await env.turn();
    for (let index = 0; index < 5; index += 1) {
      started = Promise.withResolvers();
      const reply = env.answer(env.request(generation));
      const signal = await started.promise;
      await vi.advanceTimersByTimeAsync(999);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(refused(await reply)).toBe('MODEL_REQUEST_TIMEOUT');
      expect(signal.aborted).toBe(true);
    }
    expect(refused(await env.answer(env.request(generation)))).toBe('MODEL_REQUEST_BUDGET_EXHAUSTED');
    expect(env.port.run).toHaveBeenCalledTimes(5);
    started = Promise.withResolvers();
    void env.answer(env.request(await env.turn()));
    await started.promise;
    expect(env.port.run).toHaveBeenCalledTimes(6);
  });

  it('stops the review when the supplier cancels the request', async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const env = setup(({ signal }) => { started.resolve(signal); return new Promise(() => {}); });
    const cancel = new AbortController();
    const reply = env.answer(env.request(await env.turn()), cancel.signal);
    const signal = await started.promise;
    cancel.abort();
    expect(refused(await reply)).toBe('MODEL_REQUEST_CANCELLED');
    expect(signal.aborted).toBe(true);
  });

  it('grants nothing for an unselected task and only reports unsupported when a turn starts', async () => {
    const env = setup();
    env.responder.connected(false);
    expect(await env.responder.openGrant()).toBeUndefined();
    expect(env.port.onUnsupported).not.toHaveBeenCalled();
    expect(await env.responder.turnGrant()).toBeUndefined();
    expect(env.port.onUnsupported).toHaveBeenCalledExactlyOnceWith('task', 'peer-too-old');
    env.port.failurePolicy.mockResolvedValue('block');
    await expect(env.responder.turnGrant()).rejects.toThrow(/review model requests/);
    env.port.failurePolicy.mockResolvedValue(null);
    expect(await env.responder.turnGrant()).toBeUndefined();
    expect(env.port.onUnsupported).toHaveBeenCalledTimes(2);
  });
});

describe('model request delivery from the supplier', () => {
  function broker(reply: (request: RemoteAgentModelRequest) => RemoteAgentReply | Promise<RemoteAgentReply>) {
    const state = { permitted: true, current: true, unread: 0 };
    const exchange = vi.fn(async (request: RemoteAgentModelRequest) => reply(request));
    const value = createHostModelRequestBroker({
      trust: 'guest', exchange, isRunCurrent: () => state.current, isPermitted: () => state.permitted,
      unreadBytes: () => state.unread,
    });
    const grant = () => {
      const generation = randomUUID();
      value.activate({ version: 1, generation, onFailure: 'allow' });
      return generation;
    };
    const send = (generation: string) => value.channel.exchange({
      requestId: randomUUID(), requestStartedAt: 1, generation, budgetMs: 1_000, agentKind: 'cc', request: ORIGINAL,
    }, new AbortController().signal);
    return { state, exchange, value, grant, send };
  }
  const changed = async (request: RemoteAgentModelRequest): Promise<RemoteAgentReply> => ({
    type: 'model-request', version: 1, requestId: request.requestId, generation: request.generation,
    outcome: { action: 'transform', body: await encodeModelRequestBody({ ...ORIGINAL, system: 'changed' }) },
  });

  it('accepts only the answer bound to the same request and turn', async () => {
    const good = broker(changed);
    expect(await good.send(good.grant())).toEqual({ action: 'transform', request: { ...ORIGINAL, system: 'changed' } });
    for (const forged of [{ requestId: randomUUID() }, { generation: randomUUID() }]) {
      const bad = broker(async request => ({ ...await changed(request), ...forged }) as RemoteAgentReply);
      await expect(bad.send(bad.grant())).rejects.toMatchObject({ code: 'MISMATCH' });
    }
  });

  it.each([
    ['permission', 'NOT_PERMITTED', (env: ReturnType<typeof broker>) => { env.state.permitted = false; }],
    ['the run', 'EXPIRED', (env: ReturnType<typeof broker>) => { env.state.current = false; }],
    ['the route', 'ROUTE_CHANGED', (env: ReturnType<typeof broker>) => { env.value.routeChanged(); }],
    ['the turn', 'EXPIRED', (env: ReturnType<typeof broker>) => { env.grant(); }],
    ['the grant', 'EXPIRED', (env: ReturnType<typeof broker>) => { env.value.activate(undefined); }],
  ])('discards an answer whose body is still being read after losing %s', async (_name, code, lose) => {
    const env: ReturnType<typeof broker> = broker(async request => {
      const reply = await changed(request);
      queueMicrotask(() => queueMicrotask(() => lose(env)));
      return reply;
    });
    await expect(env.send(env.grant())).rejects.toMatchObject({ code });
  });

  it('refuses to queue behind an unread backlog', async () => {
    const env = broker(changed);
    env.state.unread = 16 * 1024 * 1024 + 1;
    await expect(env.send(env.grant())).rejects.toMatchObject({ code: 'BUSY' });
    expect(env.exchange).not.toHaveBeenCalled();
  });

  it('bounds concurrent deliveries', async () => {
    const gate = Promise.withResolvers<void>();
    const env = broker(async request => { await gate.promise; return changed(request); });
    const generation = env.grant();
    const accepted = Array.from({ length: 8 }, () => env.send(generation));
    await expect(env.send(generation)).rejects.toMatchObject({ code: 'BUSY' });
    gate.resolve();
    await expect(Promise.all(accepted)).resolves.toHaveLength(8);
  });

  it('rejects a body that expands past the limit or is not an object', async () => {
    const { gzipSync } = await import('node:zlib');
    const pack = (value: string, bytes = Buffer.byteLength(value)) =>
      ({ encoding: 'gzip-base64' as const, bytes, data: gzipSync(value).toString('base64') });
    await expect(decodeModelRequestBody(pack(JSON.stringify({ text: 'a'.repeat(4 * 1024 * 1024) })))).rejects.toMatchObject({ code: 'INVALID_BODY' });
    await expect(decodeModelRequestBody(pack('{"a":1}', 8))).rejects.toMatchObject({ code: 'INVALID_BODY' });
    await expect(decodeModelRequestBody(pack('[1]'))).rejects.toMatchObject({ code: 'INVALID_BODY' });
    await expect(encodeModelRequestBody({ text: 'a'.repeat(4 * 1024 * 1024) })).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });
});
