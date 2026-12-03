import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { LocalRequestHandler } from '@cindy/anthropic-compat-proxy';
import { createOrcaBudgetedRequest, markInterruptedOrcaSpend, reconcileOrcaSpend } from '../orcaBudgetedRequest.ts';
import { createPiBudgetedTransport } from '../piBudgetedTransport.ts';
import { createPiBudgetProxyPolicy } from '../../maker-host/piBudgetProxyPolicy.ts';
import { createPiWorkerBudgetBindings } from '../../maker-host/piWorkerBudgetBindings.ts';
import { createPiWorkerBudgetCheckpoint } from '../../maker-host/piWorkerBudgetCheckpoint.ts';
import type { OrcaBudgetScope, OrcaBudgetStore, OrcaBoundedModelAdapter } from '../orcaBudgetedRequest.ts';

// The provider and SQLite store are test adapters. Assertions go through the
// main-process execution function, including reservation before any provider call.
function fixture(t: { after: (fn: () => void) => void }, file = ':memory:', initial?: OrcaBudgetScope) {
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec('CREATE TABLE IF NOT EXISTS scope (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  db.prepare('INSERT OR IGNORE INTO scope VALUES (?, ?)').run('root', JSON.stringify(initial ?? { limitMicrousd: 100, receipts: [] }));
  const store: OrcaBudgetStore = {
    async update(id, apply) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db.prepare('SELECT data FROM scope WHERE id = ?').get(id);
        if (!row) throw new Error('Unknown scope');
        const scope = JSON.parse(String(row.data)) as OrcaBudgetScope;
        const result = apply(scope);
        db.prepare('UPDATE scope SET data = ? WHERE id = ?').run(JSON.stringify(scope), id);
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return store;
}

const request = { scopeId: 'root', requestId: 'first', workerId: 'one', route: 'fixture', ceilingMicrousd: 60 };
const settle = (actualMicrousd: number) => ({ actualMicrousd, providerReceiptId: 'observed-by-fake' });

test('two workers share the budget and the same request only runs once', async (t) => {
  let calls = 0;
  let finish!: (value: ReturnType<typeof settle>) => void;
  const adapter: OrcaBoundedModelAdapter = {
    requestWithinCap: () => {
      calls++;
      return new Promise((resolve) => { finish = resolve; });
    },
  };
  const execute = createOrcaBudgetedRequest(fixture(t), new Map([['fixture', adapter]]));
  const first = execute(request);
  const second = await execute({ ...request, requestId: 'second', workerId: 'two' });
  assert.deepEqual(second, { status: 'blocked', reason: 'over_budget' });
  assert.equal((await execute(request)).status, 'existing');
  assert.equal(calls, 1);
  finish(settle(40));
  const result = await first;
  assert.equal(result.status, 'settled');
  if (result.status === 'settled') {
    assert.equal(result.receipt.actualMicrousd, 40);
    assert.equal(result.receipt.providerReceiptId, 'observed-by-fake');
    assert.equal(result.receipt.workerId, 'one');
  }
});

test('reopening the executor retains unknown spend and does not retry it', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'orca-budget-simulation-'));
  const file = join(folder, 'budget.sqlite');
  const store = fixture(t, file);
  const first = createOrcaBudgetedRequest(store, new Map([['fixture', {
    requestWithinCap: async () => { throw new Error('Acknowledgement lost'); },
  }]]));
  assert.equal((await first(request)).status, 'unknown');
  const recovered = createOrcaBudgetedRequest(fixture(t, file), new Map([['fixture', {
    requestWithinCap: async () => { assert.fail('A request escaped the recovered budget guard'); },
  }]]));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  assert.equal((await recovered(request)).status, 'existing');
  assert.deepEqual(await recovered({ ...request, requestId: 'new' }), {
    status: 'blocked', reason: 'unreconciled_scope',
  });
});

test('verified late receipts settle once and release the unused reservation', async (t) => {
  const store = fixture(t);
  const execute = createOrcaBudgetedRequest(store, new Map([['fixture', {
    requestWithinCap: async ({ requestId }) => {
      if (requestId === request.requestId) throw new Error('Response lost');
      return { actualMicrousd: 60, providerReceiptId: 'second' };
    },
  }]]));
  assert.equal((await execute(request)).status, 'unknown');
  await assert.rejects(reconcileOrcaSpend(store, { ...request, workerId: 'wrong' }, settle(40)), /does not match/);
  const receipt = await reconcileOrcaSpend(store, request, settle(40));
  assert.equal(receipt.state, 'settled');
  assert.equal(receipt.actualMicrousd, 40);
  assert.deepEqual(await reconcileOrcaSpend(store, request, settle(40)), receipt);
  await assert.rejects(reconcileOrcaSpend(store, request, settle(41)), /Conflicting/);
  assert.equal((await execute({ ...request, requestId: 'second' })).status, 'settled');
});

test('a lost executor can be reconciled without a second provider request', async (t) => {
  const store = fixture(t);
  let calls = 0;
  const execute = createOrcaBudgetedRequest(store, new Map([['fixture', {
    requestWithinCap: () => {
      calls++;
      return new Promise(() => {});
    },
  }]]));
  void execute(request);
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.deepEqual(await markInterruptedOrcaSpend(store, request.scopeId, new Set(['another'])), []);
  const [lost] = await markInterruptedOrcaSpend(store, request.scopeId, new Set([request.requestId]));
  assert.equal(lost.state, 'unknown');
  assert.equal(lost.ceilingMicrousd, 60);
  assert.equal((await execute(request)).status, 'existing');
  assert.equal((await reconcileOrcaSpend(store, request, settle(40))).actualMicrousd, 40);
  assert.equal(calls, 1);
});

test('a provider cap violation is recorded and freezes the scope', async (t) => {
  const execute = createOrcaBudgetedRequest(fixture(t), new Map([['fixture', {
    requestWithinCap: async () => settle(61),
  }]]));
  const result = await execute(request);
  assert.equal(result.status, 'cap_breached');
  if (result.status === 'cap_breached') assert.equal(result.receipt.actualMicrousd, 61);
  assert.deepEqual(await execute({ ...request, requestId: 'another', ceilingMicrousd: 1 }), {
    status: 'blocked', reason: 'unreconciled_scope',
  });
});

test('unsupported routes block before a provider call', async (t) => {
  const execute = createOrcaBudgetedRequest(fixture(t), new Map());
  assert.deepEqual(await execute(request), { status: 'blocked', reason: 'unsupported_route' });
});

test('each subsequent provider request uses the remaining settled budget', async (t) => {
  let calls = 0;
  const execute = createOrcaBudgetedRequest(fixture(t), new Map([['fixture', {
    requestWithinCap: async () => { calls++; return settle(60); },
  }]]));
  assert.equal((await execute(request)).status, 'settled');
  assert.deepEqual(await execute({ ...request, requestId: 'tool-follow-up' }), {
    status: 'blocked', reason: 'over_budget',
  });
  assert.equal(calls, 1);
});

test('the Pi sender reserves rounded token costs before transmission', async (t) => {
  let calls = 0;
  const send = createPiBudgetedTransport(fixture(t), new Map([['fixture', {
    tariffMicrousdPerMillion: { inputTokens: 2_000_001, outputTokens: 4_000_000 },
    transport: {
      send: async (input) => {
        calls++;
        assert.equal(input.ceilingMicrousd, 61);
        assert.deepEqual(input.limits, { inputTokens: 10, outputTokens: 10 });
        return { usage: { inputTokens: 10, outputTokens: 5 }, providerReceiptId: 'pi-usage' };
      },
    },
  }]]));
  const result = await send(request, { inputTokens: 10, outputTokens: 10 });
  assert.equal(result.status, 'settled');
  if (result.status === 'settled') assert.equal(result.receipt.actualMicrousd, 41);
  assert.deepEqual(await send({ ...request, requestId: 'follow-up' }, { inputTokens: 10, outputTokens: 10 }),
    { status: 'blocked', reason: 'over_budget' });
  assert.deepEqual(await send({ ...request, route: 'unregistered' }, { inputTokens: 0, outputTokens: 0 }),
    { status: 'blocked', reason: 'unsupported_route' });
  assert.equal(calls, 1);
});

test('the loopback proxy sends a scoped session only through its registered sender', async () => {
  let calls = 0;
  let status = 0;
  const response = { writeHead: (value: number) => { status = value; }, end: () => {} };
  const args = { res: response } as unknown as Parameters<LocalRequestHandler>[0];
  let grant: { handle?: LocalRequestHandler } | undefined;
  const policy = createPiBudgetProxyPolicy((sessionId) => sessionId === 'worker' ? grant : undefined);
  assert.equal(policy.httpRoute('ordinary'), null);
  grant = {};
  assert.equal(policy.requiresHttp('worker'), true);
  await policy.httpRoute('worker')?.localHandler?.(args);
  assert.equal(status, 503);
  grant = { handle: async () => { calls++; } };
  const route = policy.httpRoute('worker');
  await route?.localHandler?.(args);
  grant = {};
  await route?.localHandler?.(args);
  assert.equal(calls, 1);
  assert.equal(status, 503);
});

test('a scoped Worker must bind a supported local route before it can reach the proxy', async () => {
  const bindings = createPiWorkerBudgetBindings();
  const route = { agent: 'pi', model: 'fixture', providerId: 'fixture', remote: false };
  let sends = 0;
  bindings.setGrant('lead', {
    selectSender: (candidate) => candidate.providerId === 'fixture' ? async () => { sends++; } : undefined,
  });
  const policy = createPiBudgetProxyPolicy(bindings.resolve);
  assert.equal(await bindings.bind('lead', 'remote', { ...route, remote: true }), false);
  assert.equal(await bindings.bind('lead', 'codex', { ...route, agent: 'codex' }), false);
  assert.equal(await bindings.bind('lead', 'wrong-provider', { ...route, providerId: 'other' }), false);
  assert.equal(await bindings.bind('lead', 'worker', route), true);
  assert.equal(await bindings.bind('lead', 'worker', route), false);
  assert.equal(policy.requiresHttp('worker'), true);
  let status = 0;
  const response = { writeHead: (value: number) => { status = value; }, end: () => {} };
  const args = { res: response } as unknown as Parameters<LocalRequestHandler>[0];
  await policy.httpRoute('worker')?.localHandler?.(args);
  bindings.disable('worker');
  await policy.httpRoute('worker')?.localHandler?.(args);
  assert.equal(policy.requiresHttp('worker'), true);
  assert.equal(sends, 1);
  assert.equal(status, 503);
});

test('a restarted proxy protects previously budgeted Workers without restoring a sender', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'orca-worker-checkpoint-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const directory = join(folder, 'checkpoint');
  const firstStore = createPiWorkerBudgetCheckpoint(directory);
  const first = createPiWorkerBudgetBindings(true);
  let calls = 0;
  const grant = { selectSender: () => async () => { calls++; } };
  assert.throws(() => first.setGrant('lead', grant), /checkpoint/);
  await first.restore(firstStore);
  first.setGrant('lead', grant);
  assert.equal(await first.bind('lead', 'worker', { agent: 'pi', model: 'fixture', providerId: 'fixture', remote: false }), true);
  await assert.rejects(firstStore.rememberProtectedWorker('../escape'), /Invalid protected Worker ID/);
  const nextStore = createPiWorkerBudgetCheckpoint(directory);
  const restarted = createPiWorkerBudgetBindings(true);
  await restarted.restore(nextStore);
  const policy = createPiBudgetProxyPolicy(restarted.resolve);
  assert.equal(policy.requiresHttp('worker'), true);
  let status = 0;
  const response = { writeHead: (value: number) => { status = value; }, end: () => {} };
  await policy.httpRoute('worker')?.localHandler?.({ res: response } as unknown as Parameters<LocalRequestHandler>[0]);
  assert.equal(status, 503);
  assert.equal(calls, 0);
});

test('OpenCode final usage distinguishes credit charges from allowance and rejects incomplete evidence', async () => {
  const { readOpenCodeGoSpendReceipt } = await import('../../maker-host/opencodeGoSpendReceipt.ts');
  const chunk = { id: 'fixture', usage: { cost: 0, opencode: { billing_source: 'go', allowance: 0.00412 } } };
  assert.deepEqual(readOpenCodeGoSpendReceipt(chunk), {
    providerReceiptId: 'fixture', billingSource: 'go', balanceMicrousd: 0, allowanceMicrousd: 4120,
  });
  assert.equal(readOpenCodeGoSpendReceipt({ ...chunk, usage: { cost: 0, opencode: { billing_source: 'go' } } }), null);
  assert.equal(readOpenCodeGoSpendReceipt({ id: 'fixture', usage: null }), null);
  assert.equal(readOpenCodeGoSpendReceipt({ ...chunk, usage: { cost: 0.00412, opencode: { billing_source: 'balance', estimated: true } } }), null);
  assert.equal(readOpenCodeGoSpendReceipt({ ...chunk, usage: { cost: 0.00412, opencode: { billing_source: 'balance' } } })?.balanceMicrousd, 4120);
});

test('proxy receipt observer emits only complete authenticated Go response evidence', async () => {
  const { createOpenCodeGoSpendObserver } = await import('../../maker-host/opencodeGoSpendObserver.ts');
  const seen: Array<[string, number | null]> = [];
  const observe = createOpenCodeGoSpendObserver(
    headers => headers['session'] === 'fixture' ? 'worker' : null,
    (session, receipt) => { seen.push([session, receipt.allowanceMicrousd]); },
  );
  const context = {
    status: 200,
    upstreamBase: 'https://opencode.ai/inference/go',
    requestHeaders: { session: 'fixture' },
    responseHeaders: { 'content-type': 'text/event-stream' },
  } as Parameters<typeof observe>[0];
  const response = JSON.stringify({ id: 'reply', usage: { cost: 0, opencode: { billing_source: 'go', allowance: 0.00412 } } });
  const complete = Buffer.from(`data: ${response}\r\n\r\ndata: [DONE]\r\n\r\n`);
  const sink = observe(context);
  for (const byte of complete) sink?.onData?.(Buffer.from([byte]));
  sink?.onEnd?.();
  assert.deepEqual(seen, [['worker', 4120]]);
  const truncated = observe(context);
  truncated?.onData?.(Buffer.from(`data: ${response}\n\n`));
  truncated?.onEnd?.();
  const failed = observe(context);
  failed?.onData?.(complete);
  failed?.onError?.(new Error('Disconnected'));
  failed?.onEnd?.();
  assert.equal(observe({ ...context, upstreamBase: 'https://other.example/inference/go' }), null);
  assert.equal(observe({ ...context, requestHeaders: {} }), null);
  assert.equal(seen.length, 1);
});

test('out-of-order Go receipts settle their own reservations and preserve allowance separately', async (t) => {
  const { createOpenCodeGoBudgetedSender } = await import('../../maker-host/opencodeGoBudgetedSender.ts');
  type Receipt = import('../../maker-host/opencodeGoSpendReceipt.ts').OpenCodeGoSpendReceipt;
  const pending = new Map<string, (value: Receipt | null) => void>();
  const send = createOpenCodeGoBudgetedSender(fixture(t), ({ requestId, route }) => route === 'fixture' ? {
    ceilingMicrousd: 50,
    send: () => new Promise(resolve => pending.set(requestId, resolve)),
  } : null);
  const a = send(request);
  const b = send({ ...request, requestId: 'second' });
  assert.deepEqual(await send({ ...request, requestId: 'third' }), { status: 'blocked', reason: 'over_budget' });
  assert.deepEqual(await send({ ...request, route: 'unbounded' }), { status: 'blocked', reason: 'unsupported_route' });
  pending.get('second')!({ providerReceiptId: 'b', billingSource: 'go', balanceMicrousd: 0, allowanceMicrousd: 13 });
  const rb = await b;
  pending.get(request.requestId)!({ providerReceiptId: 'a', billingSource: 'balance', balanceMicrousd: 20, allowanceMicrousd: null });
  const ra = await a;
  assert.equal(ra.status, 'settled');
  assert.equal(rb.status, 'settled');
  if (ra.status !== 'settled' || rb.status !== 'settled') assert.fail();
  assert.deepEqual([ra.receipt.providerReceiptId, ra.receipt.actualMicrousd], ['a', 20]);
  assert.deepEqual([rb.receipt.providerReceiptId, rb.receipt.actualMicrousd, rb.receipt.allowanceMicrousd], ['b', 0, 13]);
  assert.equal(pending.size, 2);
});

test('parallel Workers atomically reserve cash and allowance in the same scope', async (t) => {
  const scope = { limitMicrousd: 100, allowance: { windowId: 'go-week', limitMicrousd: 100 }, receipts: [] };
  const store = fixture(t, ':memory:', scope);
  let calls = 0;
  let finish!: (amount: number) => void;
  const execute = createOrcaBudgetedRequest(store, new Map([['fixture', {
    requestWithinCap: async () => {
      calls++;
      const allowanceMicrousd = await new Promise<number>((resolve) => { finish = resolve; });
      return { actualMicrousd: 0, providerReceiptId: `receipt-${calls}`, allowanceMicrousd };
    },
  }]]));
  const bounded = { ...request, ceilingMicrousd: 0, allowanceReservation: { windowId: 'go-week', ceilingMicrousd: 60 } };
  const first = execute(bounded);
  const second = { ...bounded, requestId: 'second', workerId: 'two' };
  assert.deepEqual(await execute(second), { status: 'blocked', reason: 'over_allowance' });
  assert.deepEqual(await execute({ ...second, allowanceReservation: undefined }),
    { status: 'blocked', reason: 'allowance_unverified' });
  assert.deepEqual(await execute({ ...second, allowanceReservation: { windowId: 'stale', ceilingMicrousd: 1 } }),
    { status: 'blocked', reason: 'allowance_unverified' });
  assert.equal(calls, 1);
  finish(40);
  assert.equal((await first).status, 'settled');
  const later = execute(second);
  await Promise.resolve();
  finish(61);
  assert.equal((await later).status, 'cap_breached');
  assert.deepEqual(await execute({ ...bounded, requestId: 'third' }),
    { status: 'blocked', reason: 'unreconciled_scope' });
  assert.equal(calls, 2);
});

test('a bound Worker settles complete Go usage through the proxy and blocks a second send', async (t) => {
  const { createOpenCodeGoBudgetedSender } = await import('../../maker-host/opencodeGoBudgetedSender.ts');
  const { createOpenCodeGoSpendObserver } = await import('../../maker-host/opencodeGoSpendObserver.ts');
  type Receipt = import('../../maker-host/opencodeGoSpendReceipt.ts').OpenCodeGoSpendReceipt;
  const store = fixture(t, ':memory:', {
    limitMicrousd: 0, allowance: { windowId: 'go-week', limitMicrousd: 10 }, receipts: [],
  });
  let sent = 0;
  const route = { agent: 'pi', model: 'fixture', providerId: 'opencode-go', remote: false };
  const send = createOpenCodeGoBudgetedSender(store, () => ({
    ceilingMicrousd: 0,
    allowanceReservation: { windowId: 'go-week', ceilingMicrousd: 7 },
    send: async () => {
      sent++;
      let receipt: Receipt | null = null;
      const observe = createOpenCodeGoSpendObserver(() => 'worker', (_session, usage) => { receipt = usage; });
      const sink = observe({
        status: 200, upstreamBase: 'https://opencode.ai/inference/go', requestHeaders: {},
        responseHeaders: { 'content-type': 'text/event-stream' },
      } as Parameters<typeof observe>[0]);
      sink?.onData?.(Buffer.from('data: {"id":"go-example","usage":{"cost":0,"opencode":{"billing_source":"go","allowance":0.000005}}}\n\n'));
      sink?.onData?.(Buffer.from('data: [DONE]\n\n'));
      sink?.onEnd?.();
      return receipt;
    },
  }));
  const bindings = createPiWorkerBudgetBindings();
  let sequence = 0;
  const results: Awaited<ReturnType<typeof send>>[] = [];
  bindings.setGrant('lead', {
    selectSender: (_route, workerId) => async () => {
      results.push(await send({ scopeId: 'root', workerId, route: 'fixture', requestId: String(++sequence) }));
    },
  });
  assert.equal(await bindings.bind('lead', 'worker', route), true);
  const policy = createPiBudgetProxyPolicy(bindings.resolve);
  const handle = policy.httpRoute('worker')?.localHandler;
  assert.ok(handle);
  const args = {} as Parameters<LocalRequestHandler>[0];
  await handle(args);
  await handle(args);
  const [first, second] = results;
  assert.equal(first.status, 'settled');
  if (first.status !== 'settled') assert.fail();
  assert.deepEqual([first.receipt.workerId, first.receipt.actualMicrousd, first.receipt.allowanceMicrousd], ['worker', 0, 5]);
  assert.deepEqual(second, { status: 'blocked', reason: 'over_allowance' });
  assert.equal(sent, 1);
});

test('bounded Worker HTTP sender relays the stream and rejects a second call before upstream', async (t) => {
  const { createServer } = await import('node:http');
  const { createOpenCodeGoBudgetedHttpHandler } = await import('../../maker-host/opencodeGoBudgetedHttpHandler.ts');
  let calls = 0;
  const store = fixture(t, ':memory:', { limitMicrousd: 0, allowance: { windowId: 'go-week', limitMicrousd: 10 }, receipts: [] });
  const events = 'data: {"id":"fixture","usage":{"cost":0,"opencode":{"billing_source":"go","allowance":0.000005}}}\n\ndata: [DONE]\n\n';
  const handler = createOpenCodeGoBudgetedHttpHandler({
    scopeId: 'root', workerId: 'local-worker', route: 'go', store,
    prepare: () => ({
      ceilingMicrousd: 0, allowanceReservation: { windowId: 'go-week', ceilingMicrousd: 7 },
      upstreamBase: 'https://opencode.ai/inference/go',
      send: async () => {
        calls++;
        return new Response(events, { headers: { 'content-type': 'text/event-stream' } });
      },
    }),
  });
  const server = createServer((req, res) => {
    void handler({ res, rawBody: Buffer.alloc(0), parsedBody: undefined, ctx: {
      reqId: 1, method: req.method ?? 'GET', url: req.url ?? '/', headers: {},
    } }).catch((error) => res.destroy(error));
  });
  t.after(() => server.close());
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/`;
  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.equal(await first.text(), events);
  const second = await fetch(url);
  assert.equal(second.status, 429);
  assert.deepEqual(await second.json(), { error: { code: 'over_allowance' } });
  assert.equal(calls, 1);
  const receipts = await store.update('root', scope => scope.receipts);
  assert.deepEqual(receipts.map(r => [r.state, r.actualMicrousd, r.allowanceMicrousd]), [['settled', 0, 5]]);
});
