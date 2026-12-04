import { randomUUID } from 'node:crypto';
import type { LocalRequestHandler } from '@cindy/anthropic-compat-proxy';
import {
  createOrcaBudgetedRequest,
  type OrcaBudgetStore,
  type OrcaSpendReceipt,
} from '../maker-ipc/orcaBudgetedRequest.js';
import type { OpenCodeGoSpendReceipt } from './opencodeGoSpendReceipt.js';

const ROUTE = 'opencode-go';
const RECEIPT_TIMEOUT_MS = 120_000;
const MIN_REQUEST_CEILING_MICROUSD = 100;

export interface OrcaBudgetRouteInput {
  sessionId: string;
  model: string;
  providerId: string;
}

/** 单价以「微美元 / token」计，与存储里的金额单位一致。 */
export interface OrcaBudgetPrice {
  inputPerMtokUsd: number;
  outputPerMtokUsd: number;
}

interface WorkerGrantView {
  setGrant(leadId: string, grant: {
    selectSender: (
      route: { agent: string; model: string; providerId: string | null; remote: boolean },
      workerSessionId: string,
    ) => LocalRequestHandler | undefined;
  }): void;
  bind(
    leadId: string,
    workerSessionId: string,
    route: { agent: string; model: string; providerId: string | null; remote: boolean },
  ): Promise<boolean>;
  hasGrant(leadId: string): boolean;
  beginInner(sessionId: string): (() => void) | null;
}

export interface OrcaBudgetServiceDeps {
  store: OrcaBudgetStore;
  /** 回环代理地址；复用现有凭证、协议转换与路由，不另造发送器。 */
  resolveProxyBase: () => string | null;
  resolvePrice: (providerId: string, model: string) => OrcaBudgetPrice | null;
  bindings: WorkerGrantView;
  /** 单次请求允许预留的上限；真实上限仍由作用域余额决定。 */
  requestCeilingMicrousd: number;
  onSettled?: (sessionId: string, receipt: OrcaSpendReceipt) => void;
}

interface PendingReceipt {
  resolve: (value: OpenCodeGoSpendReceipt) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** 成本上界：输入 token 用请求字节数除以 2 保守高估，输出用改写后的 max_tokens。 */
export function boundRequestMicrousd(options: {
  requestBytes: number;
  maxOutputTokens: number;
  price: OrcaBudgetPrice;
}): number {
  const promptTokensUpperBound = Math.ceil(options.requestBytes / 2);
  const microusd =
    promptTokensUpperBound * options.price.inputPerMtokUsd +
    options.maxOutputTokens * options.price.outputPerMtokUsd;
  // 1.25 的余量吸收 tokenizer 与供应商计费口径的差异；只允许高估。
  return Math.ceil(microusd * 1.25);
}

/**
 * 给定预留上限时，可以安全请求的输出 token 数。
 * 必须同时扣掉输入 token 的预留，否则固定上限下每一次请求算出的上界都会超过上限本身，
 * 结果是所有请求都被判成超预算（真实联调中曾经踩到）。
 */
export function outputTokensWithinCeiling(
  ceilingMicrousd: number,
  price: OrcaBudgetPrice,
  promptTokensUpperBound = 0,
): number {
  if (!(price.outputPerMtokUsd > 0)) return 0;
  const available = ceilingMicrousd / 1.25 - promptTokensUpperBound * price.inputPerMtokUsd;
  if (!(available > 0)) return 0;
  return Math.floor(available / price.outputPerMtokUsd);
}

function reply(
  res: Parameters<LocalRequestHandler>[0]['res'],
  status: number,
  code: string,
) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: { code } }));
}

export function createOrcaBudgetService(deps: OrcaBudgetServiceDeps) {
  const pending = new Map<string, PendingReceipt>();

  function takeReceipt(sessionId: string): Promise<OpenCodeGoSpendReceipt> {
    return new Promise<OpenCodeGoSpendReceipt>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(sessionId);
        reject(new Error('OpenCode Go usage was not confirmed'));
      }, RECEIPT_TIMEOUT_MS);
      timer.unref?.();
      pending.set(sessionId, { resolve, reject, timer });
    });
  }

  /** 上游观察器只回答「这次请求真实花了多少」，不参与放行。 */
  function noteReceipt(sessionId: string, receipt: OpenCodeGoSpendReceipt) {
    const entry = pending.get(sessionId);
    if (!entry) return;
    pending.delete(sessionId);
    clearTimeout(entry.timer);
    entry.resolve(receipt);
  }

  function createHandler(
    input: OrcaBudgetRouteInput & { scopeId: string; maxOutputTokens: number; price: OrcaBudgetPrice },
  ): LocalRequestHandler {
    return async (inbound) => {
      const base = deps.resolveProxyBase();
      if (!base) {
        reply(inbound.res, 503, 'budget_proxy_unavailable');
        return;
      }
      const body = inbound.parsedBody;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        reply(inbound.res, 429, 'unsupported_route');
        return;
      }
      const rewritten = Buffer.from(JSON.stringify({ ...(body as Record<string, unknown>), max_tokens: input.maxOutputTokens }));
      const ceilingMicrousd = boundRequestMicrousd({
        requestBytes: rewritten.byteLength,
        maxOutputTokens: input.maxOutputTokens,
        price: input.price,
      });
      if (ceilingMicrousd < MIN_REQUEST_CEILING_MICROUSD) {
        reply(inbound.res, 429, 'unsupported_route');
        return;
      }

      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(inbound.ctx.headers)) {
        if (typeof value !== 'string') continue;
        if (key === 'host' || key === 'content-length' || key === 'connection') continue;
        headers[key] = value;
      }
      const target = new URL(inbound.ctx.url, base).toString();

      const adapter = {
        // 只有插入预留的那次事务会走到这里；发送前不重试、不换源、不改模型。
        requestWithinCap: async () => {
          const receipt = takeReceipt(input.sessionId);
          const release = deps.bindings.beginInner(input.sessionId);
          try {
            const response = await fetch(target, { method: inbound.ctx.method, headers, body: rewritten });
            const reader = response.body?.getReader();
            if (!reader) throw new Error('Missing upstream response body');
            inbound.res.writeHead(response.status, {
              'content-type': response.headers.get('content-type') ?? 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            });
            try {
              for (;;) {
                const next = await reader.read();
                if (next.done) break;
                if (inbound.res.destroyed) throw new Error('Client closed before settlement');
                if (!inbound.res.write(Buffer.from(next.value))) {
                  await new Promise<void>((resolve, reject) => {
                    const cleanup = () => {
                      inbound.res.off('drain', onDrain);
                      inbound.res.off('close', onClose);
                    };
                    const onDrain = () => { cleanup(); resolve(); };
                    const onClose = () => { cleanup(); reject(new Error('Client closed before settlement')); };
                    inbound.res.once('drain', onDrain);
                    inbound.res.once('close', onClose);
                  });
                }
              }
            } finally {
              reader.releaseLock();
            }
            const final = await receipt;
            return {
              actualMicrousd: final.balanceMicrousd,
              allowanceMicrousd: final.allowanceMicrousd,
              providerReceiptId: final.providerReceiptId,
            };
          } finally {
            release?.();
          }
        },
      };

      const execute = createOrcaBudgetedRequest(deps.store, new Map([[ROUTE, adapter]]));
      const result = await execute({
        // Worker 的花费记在发起任务的作用域上，回执里仍保留是谁花的。
        scopeId: input.scopeId,
        requestId: randomUUID(),
        workerId: input.sessionId,
        route: ROUTE,
        ceilingMicrousd,
      });
      if (result.status !== 'blocked') deps.onSettled?.(input.sessionId, result.receipt);
      if (inbound.res.destroyed) return;
      if (!inbound.res.headersSent) {
        reply(
          inbound.res,
          result.status === 'blocked' ? 429 : 502,
          result.status === 'blocked' ? result.reason : 'usage_not_confirmed',
        );
        return;
      }
      inbound.res.end();
    };
  }

  return {
    noteReceipt,
    hasPending: (sessionId: string) => pending.has(sessionId),
    /**
     * 把一个已建好的作用域绑定到某个 Pi 会话。绑定前必须先选定模型与单价：
     * 找不到可信单价就拒绝，绝不用平均值或猜测代替。
     */
    async bindSession(input: OrcaBudgetRouteInput): Promise<boolean> {
      if (deps.bindings.hasGrant(input.sessionId)) return true;
      const price = deps.resolvePrice(input.providerId, input.model);
      if (!price) return false;
      const maxOutputTokens = outputTokensWithinCeiling(deps.requestCeilingMicrousd, price);
      if (maxOutputTokens < 1) return false;
      const sessionId = input.sessionId;
      deps.bindings.setGrant(sessionId, {
        selectSender: (route, workerSessionId) => {
          if (route.agent !== 'pi' || route.remote || route.providerId !== ROUTE) return undefined;
          // 本会话与它派出的 Worker 都用同一个作用域；发送方是发起请求的那个会话。
          return createHandler({
            sessionId: workerSessionId,
            scopeId: sessionId,
            model: route.model,
            providerId: ROUTE,
            maxOutputTokens,
            price,
          });
        },
      });
      const bound = await deps.bindings.bind(sessionId, sessionId, {
        agent: 'pi',
        model: input.model,
        providerId: ROUTE,
        remote: false,
      });
      return bound;
    },
  };
}

export type OrcaBudgetService = ReturnType<typeof createOrcaBudgetService>;
