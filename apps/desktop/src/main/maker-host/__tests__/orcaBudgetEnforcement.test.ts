/**
 * 测试价值（预算硬上限，隔离开发版入口）
 * - 可观察结果：作用域余额不足时，真实代理 handler 直接返回 429，回环上游一次请求都没收到；
 *   余额充足时，一次请求在发送前写入 in_flight 预留，收到供应商回执后结算为 settled；
 *   发送期间该会话被标记为 inner，嵌套请求不会再次进入预算路径。
 * - 规则依据：用户授权的费用上限必须在第一个请求发出前就已经强制生效；不确定的用量必须
 *   保留预留（unknown），不能把已花掉的钱重新当成可用额度。
 * - 最小失败输入：把余额检查挪到发送之后；预留不落盘；inner 标记不生效导致递归。
 * - tier：unit（真实文件存储 + 本地回环服务，不访问任何供应商）。
 */
import { createServer, type Server } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFileOrcaBudgetStore, openOrcaBudgetScope } from '../../maker-ipc/orcaBudgetStore.js';
import { createPiWorkerBudgetBindings } from '../piWorkerBudgetBindings.js';
import { createPiWorkerBudgetCheckpoint } from '../piWorkerBudgetCheckpoint.js';
import { boundRequestMicrousd, createOrcaBudgetService } from '../orcaBudgetService.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

function fakeResponse(res: import('node:http').ServerResponse, body: string) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(body);
}

async function harness(options: { limitMicrousd: number; onRequest?: () => void }) {
  const directory = await mkdtemp(join(tmpdir(), 'orca-budget-'));
  const store = createFileOrcaBudgetStore(join(directory, 'scopes.json'));
  const bindings = createPiWorkerBudgetBindings(false);
  let received = 0;
  let innerDuringSend = 0;
  const server = createServer((req, res) => {
    received += 1;
    innerDuringSend = bindings.resolve('session-1')?.inner ?? 0;
    options.onRequest?.();
    req.resume();
    req.on('end', () => fakeResponse(res, '{"ok":true}'));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('loopback is unavailable');

  const service = createOrcaBudgetService({
    store,
    bindings,
    requestCeilingMicrousd: 200_000,
    resolvePrice: () => ({ inputPerMtokUsd: 0.44, outputPerMtokUsd: 1.32 }),
    resolveProxyBase: () => `http://127.0.0.1:${address.port}`,
  });
  await openOrcaBudgetScope(store, 'session-1', options.limitMicrousd);
  expect(await service.bindSession({ sessionId: 'session-1', model: 'deepseek-v4.1-flash', providerId: 'opencode-go' }))
    .toBe(true);
  const handler = bindings.resolve('session-1')?.handle;
  if (!handler) throw new Error('budget sender was not bound');

  const run = (statusSink?: (status: number) => void) => handler({
    rawBody: Buffer.from('{}'),
    parsedBody: { model: 'deepseek-v4.1-flash', max_tokens: 8, messages: [] },
    ctx: { reqId: 'req-1', method: 'POST', url: '/v1/messages', headers: { 'x-cindy-pi-session-id': 'session-1' } },
    res: {
      destroyed: false,
      headersSent: false,
      writeHead(status: number) { statusSink?.(status); this.headersSent = true; return this; },
      write() { return true; },
      end() { this.headersSent = true; },
    } as unknown as Parameters<typeof handler>[0]['res'],
  });

  return { store, service, run, received: () => received, innerDuringSend: () => innerDuringSend };
}

describe('budgeted Pi session', () => {
  it('rejects before the upstream request when the scope cannot cover the bound', async () => {
    const test = await harness({ limitMicrousd: 100 });
    const statuses: number[] = [];
    await test.run((status) => statuses.push(status));
    expect(test.received()).toBe(0);
    expect(statuses).toEqual([429]);
    // 被拒绝的请求不会留下任何预留，也不会产生回执。
    expect(await test.store.update('session-1', (scope) => scope.receipts.length)).toBe(0);
  });

  it('reserves before sending and settles with the provider receipt', async () => {
    const test = await harness({
      limitMicrousd: 1_000_000,
      onRequest: () => {
        // 回执必须在响应结束前出现：这里用同步回调模拟供应商的最终用量记录。
        test.service.noteReceipt('session-1', {
          providerReceiptId: 'receipt-1',
          billingSource: 'go-plus',
          balanceMicrousd: 1234,
          allowanceMicrousd: 1234,
        });
      },
    });
    await test.run();
    expect(test.received()).toBe(1);
    expect(test.innerDuringSend()).toBe(1);
    const settled = await test.store.update('session-1', (scope) => scope.receipts.map((receipt) => ({
      state: receipt.state,
      actualMicrousd: receipt.actualMicrousd,
      providerReceiptId: receipt.providerReceiptId,
    })));
    expect(settled).toEqual([{ state: 'settled', actualMicrousd: 1234, providerReceiptId: 'receipt-1' }]);
  });
});

describe('worker dispatch inside one task scope', () => {
  it('binds a Worker to the lead scope instead of refusing it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'orca-worker-bind-'));
    const store = createFileOrcaBudgetStore(join(directory, 'scopes.json'));
    const bindings = createPiWorkerBudgetBindings(false);
    const service = createOrcaBudgetService({
      store,
      bindings,
      requestCeilingMicrousd: 200_000,
      resolvePrice: () => ({ inputPerMtokUsd: 0.44, outputPerMtokUsd: 1.32 }),
      resolveProxyBase: () => 'http://127.0.0.1:1',
    });
    await openOrcaBudgetScope(store, 'lead-1', 1_000_000);
    expect(await service.bindSession({ sessionId: 'lead-1', model: 'deepseek-v4.1-flash', providerId: 'opencode-go' }))
      .toBe(true);
    expect(await bindings.bind('lead-1', 'worker-1', {
      agent: 'pi', model: 'deepseek-v4.1-flash', providerId: 'opencode-go', remote: false,
    })).toBe(true);
    expect(bindings.scopeOf('worker-1')).toBe('lead-1');
    // Worker 自己拿到的发送方是它自己的会话身份，花费记在 lead-1 上。
    expect(typeof bindings.resolve('worker-1')?.handle).toBe('function');
  });
});

describe('worker scope survives a restart', () => {
  it('restores the task scope so a resumed worker still spends from the same budget', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'orca-scope-'));
    const checkpoint = join(directory, 'checkpoint');
    const first = createPiWorkerBudgetBindings(true);
    await first.restore(createPiWorkerBudgetCheckpoint(checkpoint));
    first.setGrant('lead-1', { selectSender: () => async () => {} });
    expect(await first.bind('lead-1', 'worker-1', {
      agent: 'pi', model: 'deepseek-v4.1-flash', providerId: 'opencode-go', remote: false,
    })).toBe(true);
    expect(first.scopeOf('worker-1')).toBe('lead-1');

    const restarted = createPiWorkerBudgetBindings(true);
    await restarted.restore(createPiWorkerBudgetCheckpoint(checkpoint));
    expect(restarted.scopeOf('worker-1')).toBe('lead-1');
    expect(restarted.resolve('worker-1')?.handle).toBeUndefined();
  });
});

describe('cost bound', () => {
  it('only overestimates: prompt bytes and output tokens both count', () => {
    const bound = boundRequestMicrousd({
      requestBytes: 8_000,
      maxOutputTokens: 64,
      price: { inputPerMtokUsd: 0.44, outputPerMtokUsd: 1.32 },
    });
    expect(bound).toBe(Math.ceil((4_000 * 0.44 + 64 * 1.32) * 1.25));
  });
});
