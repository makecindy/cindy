import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { claudeSubagentUsageBridge } from '../../maker-host/claude-subagent-usage-bridge.js';
import {
  connectForwardingRelay,
  connectInProcess,
  connectSelfHostedRelay,
  createSession,
  createSupplier,
  installModelCatalog,
  MODEL,
  modelRequestItems,
  pollerFor,
  PROVIDER,
  resetModelRequestState,
  rewriteSystem,
  SUPPLIER_ACCOUNT,
  SUPPLIER_API_KEY,
  temporaryRoot,
  type RemoteConnection,
  type RemoteHost,
  type SessionOptions,
  type SupplierOptions,
  type WireIntercept,
  type WireRequest,
} from './modelRequestHarness.js';

let root: string;
const cleanups: Array<() => Promise<unknown> | unknown> = [];

beforeEach(() => { root = temporaryRoot(); installModelCatalog(); });
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  resetModelRequestState();
  fs.rmSync(root, { recursive: true, force: true });
});

async function pair(options: {
  supplier?: Partial<SupplierOptions>;
  session?: Partial<SessionOptions>;
  intercept?: WireIntercept;
  connect?: (host: RemoteHost, intercept?: WireIntercept) => RemoteConnection | Promise<RemoteConnection>;
} = {}) {
  const supplier = await createSupplier({ root, ...options.supplier });
  cleanups.push(() => supplier.close());
  const connection = await (options.connect ?? connectInProcess)(supplier.host, options.intercept);
  cleanups.push(() => connection.close());
  const session = createSession({ root, invoke: connection.invoke, ...options.session });
  const task = await session.start();
  cleanups.push(() => task.handle.close().catch(() => undefined));
  return { supplier, connection, session, task };
}

const isReview = (request: WireRequest) => (request.payload as { json?: { type?: string } } | undefined)?.json?.type === 'model-request';

function repliesSent(connection: RemoteConnection) {
  return connection.requests.filter(request => request.op === 'reply' && isReview(request));
}

describe('remote model request review', () => {
  it.each([
    ['in-process link', connectInProcess],
    ['forwarding relay', connectForwardingRelay],
    ['self-hosted relay', connectSelfHostedRelay],
  ] as const)('applies the task computer plugin once over the %s', async (_name, connect) => {
    const { supplier, connection, session, task } = await pair({ connect });
    await task.turn('first question');

    expect(supplier.tasks[0]!.statuses).toEqual([200]);
    expect(supplier.upstream.requests).toHaveLength(1);
    expect(supplier.upstream.requests[0]!.body).toEqual({
      model: MODEL, max_tokens: 64, system: 'changed on the task computer',
      metadata: { user_id: SUPPLIER_ACCOUNT }, messages: [{ role: 'user', content: 'first question' }],
    });
    expect(session.screen).toHaveBeenCalledOnce();
    expect(session.screen.mock.calls[0]![1]).toMatchObject({
      sessionId: session.sessionId, phase: 'payload', route: { agentKind: 'cc', model: MODEL },
      request: { model: MODEL, system: 'task instructions', messages: [{ role: 'user', content: 'first question' }] },
    });
    expect(modelRequestItems(connection)).toHaveLength(1);
    expect(repliesSent(connection)).toHaveLength(1);
  });

  it.each([
    ['an owner task', {}, {}],
    ['a task without a provider binding', { host: { providerAccess: undefined, bindOwnerProviderRoute: undefined } }, {}],
    ['a permitted shared task', { trust: 'guest', guestAllowed: () => true }, { permitted: () => true }],
  ] as const)('reviews the main requests but not a Claude subagent request of %s', async (_name, supplierOptions, sessionOptions) => {
    const subagent = 'subagent-task';
    const prompts = ['main before', 'private subagent prompt', 'main after'];
    let index = 0;
    const { supplier, connection, session, task } = await pair({
      supplier: { ...supplierOptions, requestsPerTurn: prompts.length, beforeRequest: (_task, next) => { index = next; },
        request: () => ({ messages: [{ role: 'user', content: prompts[index] }] }) },
      session: { plugin: 'block', ...sessionOptions },
    });
    const send = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => send(input, index === 1
      ? { ...init, headers: { ...init?.headers as Record<string, string>, 'x-claude-code-agent-id': subagent } } : init));
    cleanups.push(() => { fetchSpy.mockRestore(); claudeSubagentUsageBridge.clear(); });
    await task.turn('question');

    expect(supplier.tasks[0]!.statuses).toEqual([200, 200, 200]);
    expect(supplier.upstream.requests.map(request => [request.body.system, request.body.messages])).toEqual([
      ['changed on the task computer', [{ role: 'user', content: 'main before' }]],
      ['task instructions', [{ role: 'user', content: 'private subagent prompt' }]],
      ['changed on the task computer', [{ role: 'user', content: 'main after' }]],
    ]);
    expect(modelRequestItems(connection)).toHaveLength(2);
    expect(session.screen).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(session.screen.mock.calls)).not.toContain('private subagent prompt');
    expect(supplier.screen).not.toHaveBeenCalled();
    expect(claudeSubagentUsageBridge.getTaskUsage(subagent, supplier.tasks[0]!.input.hostSessionId)?.billing?.segments)
      .toMatchObject([{ model: MODEL, inputTokens: 1, outputTokens: 1 }]);
  });

  it('runs only the task computer plugin when both computers have one installed', async () => {
    const { supplier, session, task } = await pair();
    await task.turn('question');
    expect(session.screen).toHaveBeenCalledOnce();
    expect(supplier.screen).not.toHaveBeenCalled();
    expect(supplier.upstream.requests[0]!.body.system).toBe('changed on the task computer');
  });

  it('keeps the native history intact while every request is rewritten', async () => {
    const { supplier, task } = await pair({
      session: { screen: async (_point, data) => ({
        action: 'transform', ghostId: 'plugin', ghostName: 'plugin',
        request: { ...(data as { request: Record<string, unknown> }).request, messages: [{ role: 'user', content: 'folded' }] },
      }) },
    });
    await task.turn('first');
    await task.turn('second');
    expect(supplier.upstream.requests.map(request => request.body.messages)).toEqual([
      [{ role: 'user', content: 'folded' }], [{ role: 'user', content: 'folded' }],
    ]);
    expect(supplier.tasks[0]!.history).toEqual([{ role: 'user', content: 'first' }, { role: 'user', content: 'second' }]);
  });

  it('adds no exchange and no wire field when the task has no plugin', async () => {
    const { supplier, connection, session, task } = await pair({ session: { plugin: false } });
    await task.turn('question');
    expect(supplier.upstream.requests[0]!.body.system).toBe('task instructions');
    expect(modelRequestItems(connection)).toEqual([]);
    expect(repliesSent(connection)).toEqual([]);
    expect(JSON.stringify(connection.requests)).not.toContain('modelRequest');
    expect(session.unsupported).not.toHaveBeenCalled();
    expect(supplier.screen).not.toHaveBeenCalled();
  });

  it('never puts supplier credentials, account data or its own task id on the wire', async () => {
    const { supplier, connection, task } = await pair({ supplier: {
      request: () => ({ private_context: 'supplier-private-fixture', mcp_servers: [{ authorization_token: 'tool-token-fixture' }] }),
    } });
    await task.turn('question');
    const [item] = modelRequestItems(connection);
    const body = gunzipSync(Buffer.from(item!.request.body.data, 'base64')).toString('utf8');
    expect(JSON.parse(body).request).toEqual({
      model: MODEL, max_tokens: 64, system: 'task instructions', messages: [{ role: 'user', content: 'question' }],
    });
    const envelope = `${body}${JSON.stringify({ ...item!.request, body: undefined })}`;
    for (const secret of [SUPPLIER_API_KEY, SUPPLIER_ACCOUNT, 'supplier-private-fixture', 'tool-token-fixture',
      supplier.tasks[0]!.input.hostSessionId, supplier.tasks[0]!.input.tunnel.token]) {
      expect(envelope).not.toContain(secret);
    }
    expect(supplier.upstream.requests[0]!.body).toMatchObject({
      system: 'changed on the task computer', private_context: 'supplier-private-fixture',
      mcp_servers: [{ authorization_token: 'tool-token-fixture' }],
    });
    expect(supplier.upstream.requests[0]!.headers['x-api-key']).toBe(SUPPLIER_API_KEY);
  });

  it.each(['skip', 'block'] as const)('stops the request before the model when the plugin answers %s', async action => {
    const { supplier, task } = await pair({ session: {
      screen: async () => ({ action, ghostId: 'plugin', ghostName: 'plugin', reason: 'not now', failure: false }),
    } });
    await task.turn('question');
    expect(supplier.upstream.requests).toEqual([]);
    expect(supplier.tasks[0]!.statuses).toEqual([502]);
    expect(supplier.tasks[0]!.replies[0]).not.toContain('not now');
  });

  it.each([
    ['model', { model: 'another-model' }],
    ['account metadata', { metadata: { user_id: 'forged' } }],
    ['new tool', { tools: [{ name: 'forged', input_schema: {} }] }],
    ['malformed messages', { messages: 'not a list' }],
  ])('sends the original request when the plugin changes the %s', async (_name, change) => {
    const { supplier, task } = await pair({ session: { screen: async (_point, data) => ({
      action: 'transform', ghostId: 'plugin', ghostName: 'plugin',
      request: { ...(data as { request: Record<string, unknown> }).request, system: 'changed', ...change },
    }) } });
    await task.turn('question');
    expect(supplier.upstream.requests).toHaveLength(1);
    expect(supplier.upstream.requests[0]!.body).toEqual({
      model: MODEL, max_tokens: 64, system: 'task instructions', metadata: { user_id: SUPPLIER_ACCOUNT },
      messages: [{ role: 'user', content: 'question' }],
    });
  });

  it.each([['allow', 200, 1], ['block', 502, 0]] as const)(
    'follows the %s choice when the plugin fails', async (plugin, status, reached) => {
      const { supplier, task } = await pair({ session: { plugin, screen: async () => { throw new Error('plugin crashed'); } } });
      await task.turn('question');
      expect(supplier.tasks[0]!.statuses).toEqual([status]);
      expect(supplier.upstream.requests).toHaveLength(reached);
      if (reached) expect(supplier.upstream.requests[0]!.body.system).toBe('task instructions');
    });
});

describe('remote model request compatibility', () => {
  it('runs unchanged against a supplier that predates the capability and reports it once per turn', async () => {
    const { supplier, connection, session, task } = await pair({ supplier: { modelRequests: false } });
    await task.turn('question');
    expect(supplier.upstream.requests[0]!.body.system).toBe('task instructions');
    expect(JSON.stringify(connection.requests)).not.toContain('modelRequest');
    expect(session.screen).not.toHaveBeenCalled();
    expect(session.unsupported.mock.calls).toEqual([[session.sessionId, 'plugin', 'peer-too-old']]);
  });

  it.each([
    ['an older supplier', { modelRequests: false }],
    ['a route without a model body', { routeSupported: () => false }],
  ])('does not dispatch a required review to %s', async (_name, supplierOptions) => {
    const { supplier, session, task } = await pair({ supplier: supplierOptions, session: { plugin: 'block' } });
    await expect(task.handle.send({ type: 'user', content: 'question' })).rejects.toThrow(/review model requests/);
    expect(supplier.tasks[0]!.history).toEqual([]);
    expect(supplier.upstream.requests).toEqual([]);
    expect(session.screen).not.toHaveBeenCalled();
  });

  it('reports an unsupported route and leaves the request unchanged', async () => {
    const { supplier, connection, session, task } = await pair({ supplier: { routeSupported: () => false } });
    await task.turn('question');
    expect(supplier.upstream.requests[0]!.body.system).toBe('task instructions');
    expect(modelRequestItems(connection)).toEqual([]);
    await expect.poll(() => session.unsupported.mock.calls).toEqual([[session.sessionId, 'plugin', 'route']]);
  });

  it('serves a task computer that predates the capability without running the supplier plugin', async () => {
    const { supplier, connection, task } = await pair({ session: { modelRequests: false } });
    await task.turn('question');
    expect(supplier.upstream.requests[0]!.body.system).toBe('task instructions');
    expect(modelRequestItems(connection)).toEqual([]);
    expect(supplier.screen).not.toHaveBeenCalled();
  });
});

describe('remote model request permission', () => {
  it.each([
    ['neither side', false, false, false],
    ['only the task computer', true, false, false],
    ['only the supplier', false, true, false],
    ['both sides', true, true, true],
  ] as const)('delivers a shared task for review when allowed by %s', async (_name, session, supplier, delivered) => {
    const env = await pair({
      supplier: { trust: 'guest', guestAllowed: () => supplier },
      session: { permitted: () => session },
    });
    await env.task.turn('question');
    expect(env.supplier.upstream.requests[0]!.body.system).toBe(delivered ? 'changed on the task computer' : 'task instructions');
    expect(modelRequestItems(env.connection)).toHaveLength(delivered ? 1 : 0);
    expect(env.session.screen).toHaveBeenCalledTimes(delivered ? 1 : 0);
  });

  it.each(['supplier', 'task computer'] as const)('discards a rewrite when the %s withdraws permission during review', async side => {
    const allowed = { supplier: true, 'task computer': true };
    const { supplier, session, task } = await pair({
      supplier: { trust: 'guest', guestAllowed: () => allowed.supplier },
      session: {
        permitted: () => allowed['task computer'],
        screen: async (...args) => { allowed[side] = false; return rewriteSystem(...args); },
      },
    });
    await task.turn('question');
    expect(session.screen).toHaveBeenCalledOnce();
    expect(supplier.upstream.requests.map(request => request.body.system)).toEqual(['task instructions']);
    await task.turn('next question');
    expect(session.screen).toHaveBeenCalledOnce();
    expect(supplier.upstream.requests[1]!.body.system).toBe('task instructions');
  });

  it('stops delivering as soon as the task no longer selects the plugin', async () => {
    const { supplier, connection, session, task } = await pair();
    await task.turn('question');
    session.setPlugin(undefined);
    await task.turn('next question');
    expect(supplier.upstream.requests.map(request => request.body.system)).toEqual(['changed on the task computer', 'task instructions']);
    expect(modelRequestItems(connection)).toHaveLength(1);
    session.setPlugin({ 'will-model-request': [{ pluginId: 'plugin', onFailure: 'allow' }] });
    await task.turn('last question');
    expect(supplier.upstream.requests[2]!.body.system).toBe('changed on the task computer');
  });
});

describe('remote model request delivery', () => {
  it('reviews and applies once when a read and a reply receipt are lost', async () => {
    let repeatedRead = false;
    let lostReceipt = false;
    const { supplier, connection, session, task } = await pair({ intercept: async (request, forward) => {
      const result = await forward(request);
      const runs = (result as { runs?: Array<{ data?: string }> } | null)?.runs;
      if (!repeatedRead && runs?.some(run => run.data && Buffer.from(run.data, 'base64').includes('"model-request"'))) {
        repeatedRead = true;
        return forward(request);
      }
      if (!lostReceipt && isReview(request)) {
        lostReceipt = true;
        throw Object.assign(new Error('[TIMEOUT] receipt lost'), { code: 'TIMEOUT' });
      }
      return result;
    } });
    await task.turn('question');
    await expect.poll(() => repliesSent(connection).length, { timeout: 3_000 }).toBe(2);
    expect(repeatedRead).toBe(true);
    expect(session.screen).toHaveBeenCalledOnce();
    expect(supplier.upstream.requests.map(request => request.body.system)).toEqual(['changed on the task computer']);
  });

  it.each([['allow', 200, 1], ['block', 502, 0]] as const)(
    'ends within the request budget and follows the %s choice when the link drops the answer', async (plugin, status, reached) => {
      const { supplier, task } = await pair({
        session: { plugin },
        intercept: (request, forward) => request.op === 'reply' ? new Promise<never>(() => {}) : forward(request),
      });
      const startedAt = performance.now();
      await task.turn('question');
      expect(performance.now() - startedAt).toBeLessThan(2_500);
      expect(supplier.tasks[0]!.statuses).toEqual([status]);
      expect(supplier.upstream.requests).toHaveLength(reached);
      if (reached) expect(supplier.upstream.requests[0]!.body.system).toBe('task instructions');
    });

  it('restores large content that only travelled as a bounded reference', async () => {
    const large = 'large tool result '.repeat(170_000);
    const { supplier, connection, session, task } = await pair({ supplier: {
      request: messages => ({ messages: [...messages, { role: 'assistant', content: 'ok' }, { role: 'user', content: large }] }),
    } });
    await task.turn('question');
    const [item] = modelRequestItems(connection);
    expect(item!.request.body.bytes).toBeLessThanOrEqual(1_048_576);
    expect(JSON.stringify(session.screen.mock.calls[0]![1]).length).toBeLessThan(1_048_576);
    expect(supplier.upstream.requests[0]!.body.system).toBe('changed on the task computer');
    expect((supplier.upstream.requests[0]!.body.messages as Array<{ content: string }>)[2]!.content).toBe(large);
  });

  it('keeps an unboundable request local and sends it unchanged', async () => {
    const messages = Array.from({ length: 40_000 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: `small entry ${index}` }));
    const { supplier, connection, session, task } = await pair({ supplier: { request: () => ({ messages }) } });
    await task.turn('question');
    expect(modelRequestItems(connection)).toEqual([]);
    expect(session.screen).not.toHaveBeenCalled();
    expect(supplier.upstream.requests[0]!.body).toMatchObject({ system: 'task instructions', messages });
  });

  it('gives every model request of one turn its own identity under one turn generation', async () => {
    const { supplier, connection, session, task } = await pair({ supplier: { requestsPerTurn: 3 } });
    await task.turn('question');
    const items = modelRequestItems(connection).map(item => item.request);
    expect(new Set(items.map(item => item.requestId)).size).toBe(3);
    expect(new Set(items.map(item => item.generation)).size).toBe(1);
    expect(items.every(item => item.budgetMs > 0 && item.budgetMs <= 1_000)).toBe(true);
    expect(session.screen).toHaveBeenCalledTimes(3);
    expect(supplier.upstream.requests.map(request => request.body.system)).toEqual(Array(3).fill('changed on the task computer'));
    await task.turn('next');
    expect(modelRequestItems(connection)[3]!.request.generation).not.toBe(items[0]!.generation);
  });
});

describe('remote model request races', () => {
  const selections = [['allow', ['task instructions']], ['block', []]] as const;

  it.each(selections)('drops a rewrite when the supplier withdraws permission while the answer is being read (%s)', async (plugin, systems) => {
    let allowed = true;
    const { supplier, session, task } = await pair({
      supplier: { trust: 'guest', guestAllowed: () => allowed },
      session: { plugin },
      intercept: (request, forward) => {
        const result = forward(request);
        if (isReview(request)) allowed = false;
        return result;
      },
    });
    await task.turn('question');
    expect(session.screen).toHaveBeenCalledOnce();
    expect(supplier.upstream.requests.map(request => request.body.system)).toEqual(systems);
  });

  it.each(selections)('drops a rewrite when the model route changes during review (%s)', async (plugin, systems) => {
    const reviewing = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const { supplier, session, task } = await pair({ session: { plugin, screen: async (...args) => {
      reviewing.resolve();
      await answer.promise;
      return rewriteSystem(...args);
    } } });
    const turn = task.turn('question');
    await reviewing.promise;
    await task.handle.setModel!(MODEL, { providerId: PROVIDER });
    answer.resolve();
    await turn;
    expect(session.screen).toHaveBeenCalledOnce();
    expect(supplier.upstream.requests.map(request => request.body.system)).toEqual(systems);
    await task.turn('next question');
    expect(session.screen).toHaveBeenCalledTimes(2);
    expect(supplier.upstream.requests.at(-1)!.body.system).toBe('changed on the task computer');
  });

  it('does not let a later request of the same turn skip a required review after permission is withdrawn', async () => {
    let allowed = true;
    const { supplier, session, task } = await pair({
      supplier: { trust: 'guest', guestAllowed: () => allowed, requestsPerTurn: 2,
        beforeRequest: (_task, index) => { if (index === 1) allowed = false; } },
      session: { plugin: 'block' },
    });
    await task.turn('question');
    expect(session.screen).toHaveBeenCalledOnce();
    expect(supplier.upstream.requests.map(request => request.body.system)).toEqual(['changed on the task computer']);
    expect(supplier.tasks[0]!.statuses).toEqual([200, 502]);
  });

  it.each([
    ['allow', 'block', [502], 1],
    ['block', 'allow', [200], 2],
  ] as const)('follows the new choice when permission ends before the first request of a turn (%s then %s)',
    async (earlier, later, statuses, reached) => {
      let allowed = true;
      let turn = 0;
      const { supplier, session, task } = await pair({
        supplier: { trust: 'guest', guestAllowed: () => allowed, beforeRequest: () => { turn += 1; if (turn === 2) allowed = false; } },
        session: { plugin: earlier },
      });
      await task.turn('question');
      session.setPlugin({ 'will-model-request': [{ pluginId: 'plugin', onFailure: later }] });
      await task.turn('next question');
      expect(session.screen).toHaveBeenCalledOnce();
      expect(supplier.tasks[0]!.statuses.slice(1)).toEqual(statuses);
      expect(supplier.upstream.requests).toHaveLength(reached);
      if (reached === 2) expect(supplier.upstream.requests[1]!.body.system).toBe('task instructions');
    });

  it('blocks the very first request when the run was closed after a required review was promised', async () => {
    const { supplier, session, task } = await pair({
      supplier: { beforeRequest: () => { supplier.setAuthorized(false); } },
      session: { plugin: 'block' },
    });
    await task.handle.send({ type: 'user', content: 'question' }).catch(() => undefined);
    await expect.poll(() => supplier.tasks[0]!.statuses.length).toBe(1);
    expect(supplier.tasks[0]!.statuses[0]).not.toBe(200);
    expect(supplier.upstream.requests).toEqual([]);
    expect(session.screen).not.toHaveBeenCalled();
  });

  it('rejects the answer of an earlier turn when it is replayed for the current request', async () => {
    let earlier: unknown;
    const { supplier, session, task } = await pair({ intercept: (request, forward) => {
      if (!isReview(request)) return forward(request);
      if (earlier === undefined) {
        earlier = request.payload;
        return forward(request);
      }
      return forward({ ...request, payload: earlier });
    } });
    await task.turn('question');
    await task.turn('next question');
    expect(session.screen).toHaveBeenCalledTimes(2);
    expect(supplier.upstream.requests.map(request => request.body.system)).toEqual(['changed on the task computer', 'task instructions']);
  });

  it('reviews under a new generation after the supplier run is rebuilt and refuses the old run', async () => {
    const ended = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const replies: WireRequest[] = [];
    let firstRun: string | undefined;
    const { supplier, connection, session, task } = await pair({ intercept: async (request, forward) => {
      if (isReview(request)) replies.push(request);
      if (request.op === 'open') firstRun ??= request.runId as string;
      const runs = request.runs as Array<{ runId: string; cursor: number }> | undefined;
      if (request.op !== 'poll' || !runs?.some(run => run.runId === firstRun)) return forward(request);
      return Promise.race([forward(request), ended.promise.then(() =>
        ({ runs: runs.map(run => ({ ...run, missing: true })) }))]);
    }, session: { deps: { log: { warn() {}, info: message => {
      if (message.includes('released by the other computer')) released.resolve();
    } } } } });
    await task.turn('question');
    ended.resolve();
    await released.promise;
    await task.turn('next question');
    const opened = connection.requests.filter(request => request.op === 'open');
    expect(opened).toHaveLength(2);
    const items = modelRequestItems(connection).map(item => item.request);
    expect(new Set(items.map(item => item.generation)).size).toBe(2);
    expect(session.screen).toHaveBeenCalledTimes(2);
    expect(supplier.upstream.requests.map(request => request.body.system)).toEqual(Array(2).fill('changed on the task computer'));
    await connection.invoke([{ ...replies[1]!, payload: replies[0]!.payload }]).catch(() => undefined);
    expect(supplier.upstream.requests).toHaveLength(2);
  });
});

describe('remote model request review through a computer group', () => {
  async function relayed(allowed: { session: boolean; supplier: boolean; member: boolean }, member: Partial<SupplierOptions> = {},
    plugin: 'allow' | 'block' = 'allow') {
    const executor = await createSupplier({ root, name: 'member', guestAllowed: () => allowed.member, ...member });
    cleanups.push(() => executor.close());
    const link = connectInProcess(executor.host, undefined, 'supplier-computer');
    const poller = pollerFor(link.invoke);
    const env = await pair({
      supplier: { trust: 'guest', guestAllowed: () => allowed.supplier, host: { groupRelay: {
        plan: async () => ({ kind: 'member', memberKey: 'device:member', agentDeviceId: 'member', providerId: PROVIDER, sameAccount: true }),
        connect: () => ({ invoke: poller.invoke, poller }),
        noteStartFailure: () => false, noteRunFailure: () => false,
        trackRun: () => ({ setRunning() {}, release() {} }), forget: async () => {},
      } } },
      session: { plugin, permitted: () => allowed.session },
    });
    return { ...env, executor };
  }

  it.each([
    [{ session: true, supplier: true, member: true }, 1],
    [{ session: false, supplier: true, member: true }, 0],
    [{ session: true, supplier: false, member: true }, 0],
    [{ session: true, supplier: true, member: false }, 0],
  ])('reviews a request run by a group member only when every computer allows it: %o', async (allowed, reviews) => {
    const { supplier, executor, connection, session, task } = await relayed(allowed);
    await task.turn('question');
    expect(supplier.upstream.requests).toEqual([]);
    expect(executor.upstream.requests.map(request => request.body.system)).toEqual([reviews ? 'changed on the task computer' : 'task instructions']);
    expect(session.screen).toHaveBeenCalledTimes(reviews);
    expect(modelRequestItems(connection)).toHaveLength(reviews);
    expect(supplier.screen).not.toHaveBeenCalled();
    expect(executor.screen).not.toHaveBeenCalled();
  });

  it('does not dispatch a required review to a group member that predates the capability', async () => {
    const { executor, session, task } = await relayed({ session: true, supplier: true, member: true }, { modelRequests: false }, 'block');
    await expect(task.handle.send({ type: 'user', content: 'question' })).rejects.toThrow(/review model requests/);
    expect(executor.upstream.requests).toEqual([]);
    expect(session.screen).not.toHaveBeenCalled();
  });

  it('drops a rewrite when the forwarding computer withdraws permission during review', async () => {
    const allowed = { session: true, supplier: true, member: true };
    const { executor, session, task } = await relayed(allowed);
    session.screen.mockImplementationOnce(async (...args) => { allowed.supplier = false; return rewriteSystem(...args); });
    await task.turn('question');
    expect(session.screen).toHaveBeenCalledOnce();
    expect(executor.upstream.requests.map(request => request.body.system)).toEqual(['task instructions']);
  });
});
