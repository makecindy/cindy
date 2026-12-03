/**
 * 测试价值（宿主预算网关）
 * - 可观察结果：作用域余额不足时网关返回 429，真实上游一次请求都没收到；余额充足时网关改写
 *   max_tokens、转发、从上游用量帧取到回执并结算为 settled。
 * - 规则依据：Pi harness 直连供应商，上限只能落在请求路径上；未确认用量必须保留预留。
 * - 最小失败输入：把余额检查挪到转发之后；不解析上游用量帧；max_tokens 不受上限约束。
 * - tier：unit（本地回环上游，不访问任何供应商）。
 */
import { createServer, type Server } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFileOrcaBudgetStore, openOrcaBudgetScope } from '../../maker-ipc/orcaBudgetStore.js';
import { startOrcaBudgetGateway } from '../orcaBudgetGateway.js';
import { readOpenCodeGoSpendReceipt } from '../opencodeGoSpendReceipt.js';

const servers: Server[] = [];
const gatewayClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(gatewayClosers.splice(0).map((close) => close()));
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

const PRICE = { inputPerMtokUsd: 0.44, outputPerMtokUsd: 1.32 };

async function harness(limitMicrousd: number) {
  const directory = await mkdtemp(join(tmpdir(), 'orca-gateway-'));
  const store = createFileOrcaBudgetStore(join(directory, 'scopes.json'));
  let upstreamCalls = 0;
  let seenBody: Record<string, unknown> | undefined;
  const upstream = createServer((req, res) => {
    upstreamCalls += 1;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      seenBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"ok"}}]}\n\n');
      res.write('data: {"id":"chatcmpl-1","usage":{"cost":0.0005,"opencode":{"billing_source":"balance"}}}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  servers.push(upstream);
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('upstream did not bind');

  const settlements: string[] = [];
  const gateway = await startOrcaBudgetGateway({
    store,
    requestCeilingMicrousd: 200_000,
    onSettled: (sessionId, receipt) => settlements.push(`${sessionId}:${receipt.state}:${receipt.actualMicrousd}`),
  });
  gatewayClosers.push(() => gateway.close());
  await openOrcaBudgetScope(store, 'session-1', limitMicrousd);
  const base = gateway.register({
    sessionId: 'session-1',
    providerId: 'opencode-go',
    upstreamBase: `http://127.0.0.1:${address.port}/zen/go/v1`,
    resolvePrice: () => PRICE,
  });
  if (!base) throw new Error('gateway did not register the route');

  const send = (maxTokens: number) => fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', max_tokens: maxTokens, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });

  return { store, send, settlements, upstreamCalls: () => upstreamCalls, seenBody: () => seenBody };
}

describe('OpenCode Go usage frame', () => {
  it('reads the allowance-charged frame that the real provider returns', () => {
    // 2026-12-02 实测帧（go-plus，余额未扣，按订阅 allowance 计）：
    // allowance 带亚微美元小数，不能因此丢弃整条回执。
    const receipt = readOpenCodeGoSpendReceipt({
      id: '02179618176949647fde1ce057a4e39ca4c3f804f8e42e01e90b9',
      usage: {
        cost: 0,
        opencode: {
          billing_source: 'go-plus',
          list_cost: 0.0040095,
          allowance: 0.0048114,
        },
      },
    });
    expect(receipt).toEqual({
      providerReceiptId: '02179618176949647fde1ce057a4e39ca4c3f804f8e42e01e90b9',
      billingSource: 'go-plus',
      balanceMicrousd: 0,
      allowanceMicrousd: 4811,
    });
  });
});

describe('loopback budget gateway', () => {
  it('blocks before the provider when the scope cannot cover the bound', async () => {
    const test = await harness(100);
    const response = await test.send(64);
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: { code: 'over_budget', type: 'budget_blocked' } });
    expect(test.upstreamCalls()).toBe(0);
    expect(await test.store.update('session-1', (scope) => scope.receipts.length)).toBe(0);
  });

  it('never refuses a request that fits under the cap it is given', async () => {
    // 真实联调踩过：固定 200000 微美元上限下，输出上限按上限本身算，加上输入后必然超额，
    // 于是每一次请求都被判成 over_budget。这里锁住“上限内必须放行”。
    const test = await harness(200_000);
    const response = await test.send(4_096);
    expect(response.status).toBe(200);
    await response.text();
    expect(test.upstreamCalls()).toBe(1);
  });

  it('charges a worker session to the task scope it belongs to', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'orca-gateway-scope-'));
    const store = createFileOrcaBudgetStore(join(directory, 'scopes.json'));
    const upstream = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"id":"chatcmpl-w","usage":{"cost":0.0005,"opencode":{"billing_source":"balance"}}}\n\n');
        res.end();
      });
    });
    servers.push(upstream);
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('upstream did not bind');

    const gateway = await startOrcaBudgetGateway({ store, requestCeilingMicrousd: 200_000 });
    gatewayClosers.push(() => gateway.close());
    // Worker 自身没有作用域额度，额度全在任务作用域 lead-1 上。
    await openOrcaBudgetScope(store, 'worker-1', 0);
    await openOrcaBudgetScope(store, 'lead-1', 1_000_000);
    const base = gateway.register({
      sessionId: 'worker-1',
      providerId: 'opencode-go',
      scopeId: 'lead-1',
      upstreamBase: `http://127.0.0.1:${address.port}/zen/go/v1`,
      resolvePrice: () => PRICE,
    });
    if (!base) throw new Error('gateway did not register the route');

    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(200);
    await response.text();
    const lead = await store.update('lead-1', (scope) => scope.receipts.map((r) => ({ state: r.state, workerId: r.workerId })));
    expect(lead).toEqual([{ state: 'settled', workerId: 'worker-1' }]);
    expect(await store.update('worker-1', (scope) => scope.receipts.length)).toBe(0);
  });

  it('forwards within the cap and settles with the provider usage frame', async () => {
    const test = await harness(1_000_000);
    const response = await test.send(1_000_000);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('chatcmpl-1');
    expect(test.upstreamCalls()).toBe(1);
    // 请求里的 max_tokens 被压回预留上限允许的值。
    const sent = test.seenBody();
    expect(typeof sent?.max_tokens).toBe('number');
    expect(sent!.max_tokens as number).toBeLessThan(1_000_000);
    expect(test.settlements).toEqual(['session-1:settled:500']);
  });
});
