import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createOrcaBudgetedRequest, type OrcaBudgetStore, type OrcaSpendReceipt } from '../maker-ipc/orcaBudgetedRequest.js';
import { boundRequestMicrousd, outputTokensWithinCeiling, type OrcaBudgetPrice } from './orcaBudgetService.js';
import { readOpenCodeGoSpendReceipt, type OpenCodeGoSpendReceipt } from './opencodeGoSpendReceipt.js';

const PREFIX = '/budget';

interface Route {
  scopeId: string;
  upstreamBase: string;
  resolvePrice: (model: string) => OrcaBudgetPrice | null;
  requestCeilingMicrousd: number;
}

/** 从上游响应里取最终用量：OpenAI 兼容流式的最后一帧，或非流式的完整 JSON。 */
function createUsageTap(stream: boolean) {
  let buffer = '';
  let tail = '';
  let receipt: OpenCodeGoSpendReceipt | null = null;
  const consumeJson = (text: string) => {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object') return;
      const value = readOpenCodeGoSpendReceipt(parsed as Parameters<typeof readOpenCodeGoSpendReceipt>[0]);
      if (value) receipt = value;
    } catch { /* 不完整的帧不参与结算 */ }
  };
  return {
    push(chunk: Buffer) {
      buffer += chunk.toString('utf8');
      tail = `${tail}${chunk.toString('utf8')}`.slice(-2048);
      if (!stream) return;
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        consumeJson(payload);
      }
    },
    finish(): OpenCodeGoSpendReceipt | null {
      if (!stream) consumeJson(buffer);
      buffer = '';
      return receipt;
    },
    tail: () => tail,
  };
}

function reply(res: ServerResponse, status: number, code: string) {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: { code, type: 'budget_blocked' } }));
}

export interface OrcaBudgetGateway {
  /** 受预算会话的供应商 baseUrl；未绑定或不可用时返回 undefined（调用方保持原地址）。 */
  register(input: {
    sessionId: string;
    providerId: string;
    /** 花费归属的预算作用域；Worker 与会话共用同一任务的额度。 */
    scopeId?: string;
    upstreamBase: string;
    resolvePrice: (model: string) => OrcaBudgetPrice | null;
  }): string | undefined;
  close(): Promise<void>;
}

/**
 * 宿主预算网关：Pi harness 直接请求供应商，只有把 baseUrl 指到这里，
 * 预留、上限与回执才真正落在请求路径上。网关只在本机回环监听，
 * 转发的凭证来自请求本身，不额外读取或保存供应商密钥。
 */
export async function startOrcaBudgetGateway(deps: {
  store: OrcaBudgetStore;
  requestCeilingMicrousd: number;
  onSettled?: (sessionId: string, receipt: OrcaSpendReceipt) => void;
  /** 开发期诊断：结算拿不到用量时，交回上游尾部字节供人工核对（不含请求体）。 */
  onUsageMiss?: (sessionId: string, tail: string) => void;
}): Promise<OrcaBudgetGateway> {
  const routes = new Map<string, Route>();
  const key = (sessionId: string, providerId: string) => `${sessionId}\u0000${providerId}`;

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!url.pathname.startsWith(`${PREFIX}/`)) return reply(res, 404, 'not_found');
    const [rawSession, rawProvider, ...rest] = url.pathname.slice(PREFIX.length + 1).split('/');
    const sessionId = decodeURIComponent(rawSession ?? '');
    const providerId = decodeURIComponent(rawProvider ?? '');
    const route = routes.get(key(sessionId, providerId));
    if (!route) return reply(res, 403, 'budget_route_unavailable');

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return reply(res, 400, 'invalid_request');
      body = parsed as Record<string, unknown>;
    } catch {
      return reply(res, 400, 'invalid_request');
    }

    // 单价随请求的模型变化；查不到可信单价就不发送。
    const price = route.resolvePrice(typeof body.model === 'string' ? body.model : '');
    if (!price) return reply(res, 429, 'unsupported_route');
    const requested = typeof body.max_tokens === 'number' && Number.isSafeInteger(body.max_tokens) ? body.max_tokens : undefined;
    // 输入 token 用原始请求字节数保守高估；输出上限必须和它一起装进预留上限。
    const promptTokensUpperBound = Math.ceil(Buffer.concat(chunks).byteLength / 2);
    const allowed = outputTokensWithinCeiling(route.requestCeilingMicrousd, price, promptTokensUpperBound);
    if (allowed < 1) return reply(res, 429, 'over_budget');
    const maxOutputTokens = Math.max(1, Math.min(requested ?? allowed, allowed));
    const rewritten = Buffer.from(JSON.stringify({ ...body, max_tokens: maxOutputTokens }));
    const ceilingMicrousd = boundRequestMicrousd({
      requestBytes: rewritten.byteLength,
      maxOutputTokens,
      price,
    });

    const remainingPath = rest.length ? `/${rest.join('/')}` : '';
    const target = `${route.upstreamBase.replace(/\/$/, '')}${remainingPath}${url.search}`;
    const stream = body.stream === true;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value !== 'string') continue;
      if (['host', 'content-length', 'connection', 'accept-encoding'].includes(name)) continue;
      headers[name] = value;
    }

    const adapter = {
      requestWithinCap: async () => {
        const response = await fetch(target, { method: req.method ?? 'POST', headers, body: rewritten });
        const tap = createUsageTap(stream);
        if (!response.body) throw new Error('Missing upstream response body');
        res.writeHead(response.status, {
          'content-type': response.headers.get('content-type') ?? 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        const reader = response.body.getReader();
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            const chunk = Buffer.from(next.value);
            tap.push(chunk);
            if (!res.write(chunk)) {
              await new Promise<void>((resolve) => res.once('drain', () => resolve()));
            }
          }
        } finally {
          reader.releaseLock();
        }
        const receipt = tap.finish();
        if (!receipt) {
          deps.onUsageMiss?.(sessionId, tap.tail());
          throw new Error('OpenCode Go usage was not confirmed');
        }
        return {
          actualMicrousd: receipt.balanceMicrousd,
          allowanceMicrousd: receipt.allowanceMicrousd,
          providerReceiptId: receipt.providerReceiptId,
        };
      },
    };

    const execute = createOrcaBudgetedRequest(deps.store, new Map([[providerId, adapter]]));
    const result = await execute({
      scopeId: route.scopeId,
      requestId: randomUUID(),
      workerId: sessionId,
      route: providerId,
      ceilingMicrousd,
    });
    if (result.status !== 'blocked') deps.onSettled?.(sessionId, result.receipt);
    if (!res.headersSent) {
      reply(res, result.status === 'blocked' ? 429 : 502,
        result.status === 'blocked' ? result.reason : 'usage_not_confirmed');
      return;
    }
    res.end();
  };

  const server: Server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) reply(res, 502, error instanceof Error ? error.message : 'gateway_failed');
      else res.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Budget gateway did not bind a loopback port');

  return {
    register({ sessionId, providerId, scopeId, upstreamBase, resolvePrice }) {
      // 只拒绝把网关自己再当成上游，避免自环；其它回环地址（本机代理/本地模型）保持原样转发。
      if (!upstreamBase || upstreamBase.replace(/\/$/, '') === `http://127.0.0.1:${address.port}`) return undefined;
      routes.set(key(sessionId, providerId), {
        scopeId: scopeId ?? sessionId,
        upstreamBase,
        resolvePrice,
        requestCeilingMicrousd: deps.requestCeilingMicrousd,
      });
      return `http://127.0.0.1:${address.port}${PREFIX}/${encodeURIComponent(sessionId)}/${encodeURIComponent(providerId)}`;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
