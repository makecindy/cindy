import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, rmSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import { brotliCompress, brotliDecompress, gzip, gunzip, zstdCompress, zstdDecompress } from 'node:zlib';
import type { RequestTransformCtx, RoutingDecision } from '@cindy/anthropic-compat-proxy';
import {
  compactModelRequestForPlugin,
  rehydrateModelRequestPayload,
  type ModelRequestRetainedItem,
} from '@cindy/maker-core/tool-lifecycle';
import {
  GHOST_MODEL_REQUEST_MAX_CHARS,
  type GhostControlPointData,
  type GhostModelRoute,
  type GhostRuntimePointData,
} from '../../shared/ghost.js';
import {
  assertRuntimeRequestShape,
  type RuntimePluginSettings,
} from '../../shared/pluginRuntime.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { RuntimePluginControlError, type createRuntimePluginControl, type CompanionPayloadTarget } from '../cindy-brain/runtimeControl.js';
import {
  isIncrementalBody,
  meterRouteFor,
  scheduleTokenMeterRecord,
  shouldMeterRequest,
} from './tokenMeter/attach.js';
import {
  defaultRetentionRoot,
  getToolResultRetention,
  isTrustedRetentionFile,
  writeRetainedPayloadFile,
  type ToolResultRetention,
} from '../cindy-brain/toolResultRetention.js';

const decompressors: Record<string, (bytes: Uint8Array) => Promise<Buffer>> = {
  zstd: promisify(zstdDecompress),
  gzip: promisify(gunzip),
  br: promisify(brotliDecompress),
};

const compressors: typeof decompressors = {
  zstd: promisify(zstdCompress),
  gzip: promisify(gzip),
  br: promisify(brotliCompress),
};

const MODEL_REQUEST_PATH_RE = /\/(?:responses|messages|chat\/completions)\/?(?:\?.*)?$/;
/** Per-process CSPRNG key for deterministic, unguessable per-session retention tokens. */
const PROCESS_RETENTION_TOKEN_SECRET = randomBytes(32);

export interface PreRetainedModelRequestItem extends ModelRequestRetainedItem {
  file?: string;
}

export interface ModelRequestPayloadRunInput {
  sessionId: string;
  route: GhostModelRoute;
  request?: Record<string, unknown>;
  preRetained?: readonly PreRetainedModelRequestItem[];
  failure?: 'request-too-large';
  companionPayloadTargets?: readonly CompanionPayloadTarget[];
  onCompanionDispatch?(): void;
  onCompanionRewrite?(isCurrent: () => Promise<boolean>): void;
  signal?: AbortSignal;
  requestBudget?: ReturnType<ReturnType<typeof createRuntimePluginControl>['requestBudget']>;
}

export type ModelRequestPayloadRunResult =
  | { kind: 'unchanged' }
  | { kind: 'degraded' }
  | { kind: 'transformed'; request: Record<string, unknown> }
  | { kind: 'skip'; reason: string; failure: boolean; pluginId: string }
  | { kind: 'block'; reason: string; failure: boolean; pluginId: string };

export interface ModelRequestPayloadRunnerDeps {
  control(): ReturnType<typeof createRuntimePluginControl>;
  readSettings(sessionId: string): RuntimePluginSettings | undefined;
  changed?(sessionId: string, pluginId: string, phase: string): void;
  retention?: ToolResultRetention;
  rootDir?: string;
  readOwnerId?: () => string;
  /** Optional secret override for deterministic unit tests; defaults to the per-process CSPRNG key. */
  tokenSecret?: Buffer | string;
}

/**
 * Shared cross-Harness executor for `will-model-request` (`phase: 'payload'`).
 *
 * Used by Pi (`cindy-bridge` via `runtimePlugins.ts`), Claude Code (`anthropicCompatProxyHostCore`),
 * and Codex (`codex-proxy-host` HTTP + WebSocket). Oversized requests (> 1 MiB) are compacted
 * into `__cindy_retained__:<token>` placeholders backed by Host custody so plugins can fold long
 * histories and page back originals via `cindy.host.call('lifecycle', 'original', ...)` while
 * untouched messages are restored byte-for-byte before dispatch.
 */
export function createModelRequestPayloadRunner(deps: ModelRequestPayloadRunnerDeps) {
  const retention = deps.retention ?? getToolResultRetention();
  const resolveRoot = () => deps.rootDir ?? defaultRetentionRoot();
  const readOwnerId = deps.readOwnerId ?? activeOwnerScopeKey;
  const tokenSecret = deps.tokenSecret ?? PROCESS_RETENTION_TOKEN_SECRET;

  async function runPayload(input: ModelRequestPayloadRunInput): Promise<ModelRequestPayloadRunResult> {
    const targets = deps.readSettings(input.sessionId)?.['will-model-request'];
    if (!targets?.length && !input.companionPayloadTargets?.length) return { kind: 'unchanged' };

    // 只在这个会话确实挂了 will-model-request 插件（payload 或 companion 域）时才计量：
    // 没有挂载就没有旁路开销。companion-only 的 payload 改写会被 runtimeControl
    // 回写到主请求，折叠真实发生，同样计量（Codex round-23）。
    const meterRoute = {
      agentKind: input.route.agentKind,
      providerId: input.route.providerId,
      model: input.route.model,
    };
    const noteMeter = (sentRequest?: Record<string, unknown>): void => {
      // request-too-large 等路径拿不到原始体：插件回退后原生钩子直发原体，
      // 这里若记零特征样本会拿真实用量去训练零字符请求，漏计优于污染路由。
      if (!input.request) return;
      // 计量准入：payload 或 companion 域任一在场才计量（shouldMeterRequest）。
      // 上方早退已滤掉双空；这行是计量语义的防御性声明，防上游后续放开早退时静默扩面。
      if (!shouldMeterRequest(targets, input.companionPayloadTargets)) return;
      scheduleTokenMeterRecord({
        sessionId: input.sessionId,
        route: meterRouteFor(meterRoute, sentRequest),
        origBody: input.request,
        sentBody: sentRequest,
        restorePlaceholders: Boolean(input.preRetained?.length),
        // 转发外部化清单：供 resolver 区分「持久化失败的线上还原」（fail-closed）
        // 与「已剪除的字面量回声」（按字面量计）——不转发则集合恒空，活性判定失效。
        preRetained: input.preRetained,
        retention,
        readOwnerId,
        // 增量口径按发送侧体判定：插件改写 previous_response_id 会翻转
        // full/body-only，用变换前的体标注会让用量配错估计口径。
        bodyOnly: isIncrementalBody(sentRequest ?? input.request),
      });
    };

    const skipOptimization = targets?.some((target) => target.onFailure === 'skip-optimization');

    let pluginRequest = input.request;
    let retainedForPlugin: ModelRequestRetainedItem[] | undefined;
    let localKeptTexts: Map<string, string> | undefined;
    let inputError: Error | undefined = input.failure
      ? new Error('Model request exceeds the transport frame budget')
      : undefined;

    if (!inputError && pluginRequest) {
      const rootDir = resolveRoot();
      const ownerId = readOwnerId();
      if (input.preRetained?.length) {
        // Pi bridge already compacted oversized strings into local `tool-retention` files.
        // Keep only tokens present in this latest request for this session before checking disk caps.
        const keepTokens = new Set<string>();
        const parsedItems: Array<{
          token: string;
          preview: string;
          declaredChars: number;
          trustedFile?: string;
        }> = [];
        for (const item of input.preRetained) {
          if (typeof item.token !== 'string' || !/^[0-9a-f]{16}$/.test(item.token)) continue;
          const preview = typeof item.preview === 'string' ? item.preview : '';
          const declaredChars = typeof item.chars === 'number' && Number.isFinite(item.chars) && item.chars >= 0
            ? item.chars : 0;
          const trustedFile = typeof item.file === 'string' && isTrustedRetentionFile(item.file, item.token, rootDir)
            ? item.file
            : undefined;
          if (trustedFile) keepTokens.add(item.token);
          parsedItems.push({ token: item.token, preview, declaredChars, trustedFile });
        }
        retention.pruneSessionPoint(input.sessionId, 'will-model-request', keepTokens);
        const publicItems: ModelRequestRetainedItem[] = [];
        for (const { token, preview, declaredChars, trustedFile } of parsedItems) {
          if (trustedFile) {
            let chars = declaredChars;
            try { chars = statSync(trustedFile).size / 2; } catch { /* keep declared */ }
            const existing = retention.meta(token);
            const alreadyCurrent = Boolean(
              existing
              && existing.sessionId === input.sessionId
              && existing.ownerId === ownerId
              && existing.chars === chars
              && existing.point === 'will-model-request'
              && existing.file === trustedFile,
            );
            if (!alreadyCurrent) {
              const stored = retention.put(token, {
                sessionId: input.sessionId,
                toolUseId: '',
                file: trustedFile,
                chars,
                ownerId,
                point: 'will-model-request',
              });
              if (!stored && !retention.meta(token)) {
                try { rmSync(trustedFile, { force: true }); } catch { /* best effort */ }
              }
            }
            publicItems.push({ token, chars, preview });
          } else {
            publicItems.push({ token, chars: declaredChars, preview });
          }
        }
        if (publicItems.length) retainedForPlugin = publicItems;
      } else {
        try {
          const compacted = compactModelRequestForPlugin(
            pluginRequest,
            (text, disambiguator = 0) => createHmac('sha256', tokenSecret)
              .update(input.sessionId)
              .update('\0')
              .update(disambiguator ? `${disambiguator}\0` : '')
              .update(text)
              .digest('hex')
              .slice(0, 16),
            GHOST_MODEL_REQUEST_MAX_CHARS,
          );
          pluginRequest = compacted.request;
          // Retain only the latest request's externalized set for this session; free stale files before cap checks.
          const keepTokens = new Set<string>(compacted.retained?.map((item) => item.token) ?? []);
          retention.pruneSessionPoint(input.sessionId, 'will-model-request', keepTokens);
          if (compacted.retained?.length) {
            retainedForPlugin = compacted.retained;
            localKeptTexts = compacted.keptTexts;
            for (const item of compacted.retained) {
              const text = compacted.keptTexts.get(item.token);
              if (text === undefined) continue;
              const existing = retention.meta(item.token);
              if (
                existing
                && existing.sessionId === input.sessionId
                && existing.ownerId === ownerId
                && existing.chars === text.length
                && existing.point === 'will-model-request'
                && existsSync(existing.file)
                && isTrustedRetentionFile(existing.file, item.token, rootDir)
              ) {
                // Stable cross-request handle already stored on disk; zero write.
                continue;
              }
              if (!retention.canPut(item.token, text.length, { sessionId: input.sessionId, point: 'will-model-request' })) {
                // Host disk cap reached: skip writing before touching disk; readback truthfully reports unretained.
                continue;
              }
              const file = writeRetainedPayloadFile(rootDir, item.token, text);
              if (!file) continue;
              const stored = retention.put(item.token, {
                sessionId: input.sessionId,
                toolUseId: '',
                file,
                chars: text.length,
                ownerId,
                point: 'will-model-request',
              });
              if (!stored) {
                try { rmSync(file, { force: true }); } catch { /* best effort */ }
              }
            }
          }
        } catch (error) {
          inputError = error instanceof Error ? error : new Error('Model request exceeds the transport budget');
        }
      }
    }

    const budget = input.requestBudget ?? deps.control().requestBudget();
    const companionPayloadTargets = input.companionPayloadTargets?.map(target => {
      const scope = target.payloadScope;
      return { ...target, payloadScope: {
        ...scope,
        prepareDelivery(data: GhostControlPointData, installationCurrent: () => boolean) {
          input.onCompanionDispatch?.();
          if (!('phase' in data) || data.phase !== 'payload' || !data.retained?.length) return;
          const aliasesByToken = new Map<string, string>();
          const tokensByAlias = new Map<string, string>();
          const retained = data.retained.map(item => {
            const entry = retention.meta(item.token);
            const alias = (entry?.sessionId === input.sessionId && entry.ownerId === readOwnerId()
              ? retention.bindCompanionReader(item.token, {
                grant: scope.grant,
                pluginId: target.pluginId,
                isCurrent: async () => await scope.isConversationCurrent()
                  && scope.isGrantCurrent() && installationCurrent(),
              }) : undefined) ?? randomBytes(8).toString('hex');
            aliasesByToken.set(item.token, alias);
            tokensByAlias.set(alias, item.token);
            return { ...item, token: alias };
          });
          const remap = (request: Record<string, unknown>, tokens: ReadonlyMap<string, string>) =>
            rehydrateModelRequestPayload(request, token => {
              const replacement = tokens.get(token);
              return replacement ? `__cindy_retained__:${replacement}` : undefined;
            }) as Record<string, unknown>;
          return {
            data: { ...data, retained, request: data.request && remap(data.request, aliasesByToken) },
            restoreRequest: (request: Record<string, unknown>) => remap(request, tokensByAlias),
          };
        },
      } };
    });
    const initialData: GhostRuntimePointData = {
      sessionId: input.sessionId,
      route: input.route,
      phase: 'payload',
      request: pluginRequest,
      ...(retainedForPlugin?.length ? { retained: retainedForPlugin } : {}),
    };
    const pending = deps.control().run<GhostRuntimePointData>(
      'will-model-request',
      input.sessionId,
      async () => initialData,
      async (verdict, data) => {
        if (verdict.action === 'transform') {
          assertRuntimeRequestShape(data.request!, verdict.request);
          deps.changed?.(input.sessionId, verdict.ghostId, 'payload');
          return { ...data, request: verdict.request };
        }
      },
      input.signal,
      inputError,
      budget,
      { companionPayloadTargets, onCompanionRewrite: input.onCompanionRewrite },
    );

    if (!pending) {
      // 预算不足没发起插件调用：请求原样发出，仍计入“折叠前”基线。
      noteMeter();
      return { kind: 'unchanged' };
    }

    let finalData: GhostRuntimePointData;
    try {
      finalData = await pending;
    } catch (error) {
      if (error instanceof RuntimePluginControlError) {
        if (error.failure && error.reason === 'selection-changed') {
          // 退回原样但仍会发出请求：漏记会让配对数量与真实用量对不上。
          noteMeter();
          return { kind: 'unchanged' };
        }
        if (error.action === 'skip-optimization') {
          noteMeter();
          return { kind: 'degraded' };
        }
        if (error.action === 'skip') {
          // 调用方会就地中止，不发这次请求：记特征会让配对数量与真实用量对不上。
          return { kind: 'skip', reason: error.reason || 'Plugin skipped model request', failure: error.failure, pluginId: error.pluginId };
        }
        if (error.action === 'block') return { kind: 'block', reason: error.reason || 'Plugin blocked model request', failure: error.failure, pluginId: error.pluginId };
      }
      if (skipOptimization) {
        noteMeter();
        return { kind: 'degraded' };
      }
      throw error;
    }

    if (finalData === initialData || !finalData.request) {
      noteMeter();
      return { kind: 'unchanged' };
    }

    // For in-process callers (Claude Code / Codex proxies), restore surviving placeholders
    // strictly from THIS request's own `localKeptTexts` map before forwarding upstream.
    // For Pi bridge (`preRetained`), return the compact request so the bridge rehydrates locally.
    const outRequest = localKeptTexts
      ? (rehydrateModelRequestPayload(finalData.request, (token) => localKeptTexts!.get(token)) as Record<string, unknown>)
      : finalData.request;

    noteMeter(outRequest);
    return { kind: 'transformed', request: outRequest };
  }

  return { runPayload };
}

class ProxyPluginAbortError extends Error {
  constructor(
    readonly kind: 'skip' | 'block',
    message: string,
  ) {
    super(message);
    this.name = 'ProxyPluginAbortError';
  }
}

function writeLocalPluginAbortResponse(
  res: { headersSent?: boolean; destroyed?: boolean; writeHead(status: number, headers: Record<string, string>): unknown; end(body: string): unknown },
  kind: 'skip' | 'block',
  reason: string,
): void {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(422, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify({
    type: 'error',
    error: {
      type: kind === 'skip' ? 'plugin_request_skipped' : 'plugin_request_blocked',
      message: reason || 'The selected runtime plugin stopped this model request.',
    },
  }));
}

export interface RuntimeModelRequestProxyIdentity {
  sessionId?: string | null;
  agentKind: 'cc' | 'codex';
  providerId?: string | null;
  /** The route can prove this request belongs to the local root session. */
  companionEligible?(): boolean;
}

export function createRuntimeModelRequestProxyPolicy(deps: ModelRequestPayloadRunnerDeps & {
  hasCompanionPayloadPlugins?(): boolean;
  readCompanionPayloadTargets?(sessionId: string, signal?: AbortSignal): Promise<readonly CompanionPayloadTarget[]>;
}) {
  const runner = createModelRequestPayloadRunner(deps);

  function companionTargetsFor(identity: RuntimeModelRequestProxyIdentity, signal?: AbortSignal) {
    const isRouteCurrent = identity.companionEligible;
    if (!identity.sessionId || !isRouteCurrent || signal?.aborted
      || !deps.hasCompanionPayloadPlugins?.()) return;
    const eligible = () => {
      try { return isRouteCurrent(); }
      catch { return false; }
    };
    if (!eligible()) return;
    return deps.readCompanionPayloadTargets?.(identity.sessionId, signal)
      .then(targets => targets.map(target => ({
        ...target,
        payloadScope: {
          ...target.payloadScope,
          isGrantCurrent: () => target.payloadScope.isGrantCurrent() && eligible(),
        },
      }))).catch(() => []);
  }

  async function transformParsedBody(
    parsed: unknown,
    identity: RuntimeModelRequestProxyIdentity,
    signal?: AbortSignal,
    companionPayloadTargets?: readonly CompanionPayloadTarget[],
    onCompanionRewrite?: ModelRequestPayloadRunInput['onCompanionRewrite'],
  ): Promise<Record<string, unknown> | null> {
    if (!identity.sessionId || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const bodyObj = parsed as Record<string, unknown>;
    const model = typeof bodyObj.model === 'string' ? bodyObj.model : '';
    const outcome = await runner.runPayload({
      sessionId: identity.sessionId,
      route: {
        agentKind: identity.agentKind,
        providerId: identity.providerId ?? '',
        model,
      },
      request: bodyObj,
      signal,
      companionPayloadTargets,
      onCompanionRewrite,
    });
    if (outcome.kind === 'transformed') return outcome.request;
    if (outcome.kind === 'skip' || outcome.kind === 'block') {
      throw new ProxyPluginAbortError(outcome.kind, outcome.reason);
    }
    return null;
  }

  /**
   * Wrap a proxy `RoutingDecision` for Claude Code / Codex local HTTP requests.
   * Fast-path synchronous no-op when no `will-model-request` plugin is selected for the session.
   */
  function withRuntimeModelRequestPolicy(
    decision: RoutingDecision | null,
    identity: RuntimeModelRequestProxyIdentity,
    ctx?: RequestTransformCtx,
    companionPayloadTargets?: readonly CompanionPayloadTarget[],
  ): RoutingDecision | null {
    if (ctx && (ctx.method !== 'POST' || !MODEL_REQUEST_PATH_RE.test(ctx.url))) return decision;
    if (!identity.sessionId) return decision;
    const ordinarySelection = !!deps.readSettings(identity.sessionId)?.['will-model-request']?.length;
    if (!ordinarySelection && !companionPayloadTargets?.length) return decision;

    const encoding = ctx?.headers['content-encoding']?.toLowerCase();
    const decodeForwarded =
      encoding && Object.hasOwn(decompressors, encoding) ? decompressors[encoding] : undefined;

    if (decision?.localHandler) {
      const handler = decision.localHandler;
      return {
        ...decision,
        localHandler: async (args) => {
          if (!args.rawBody.length) return handler(args);
          let parsedBody = args.parsedBody;
          if (parsedBody === undefined) {
            const rawEncoding = args.ctx.headers['content-encoding']?.toLowerCase();
            const decode =
              rawEncoding && Object.hasOwn(decompressors, rawEncoding)
                ? decompressors[rawEncoding]
                : undefined;
            try {
              const bytes = decode ? await decode(args.rawBody) : args.rawBody;
              parsedBody = JSON.parse(bytes.toString('utf8'));
            } catch { return handler(args); }
          }
          let transformed: Record<string, unknown> | null;
          try {
            transformed = await transformParsedBody(parsedBody, identity, undefined, companionPayloadTargets);
          } catch (error) {
            if (error instanceof ProxyPluginAbortError) {
              writeLocalPluginAbortResponse(args.res, error.kind, error.message);
              return;
            }
            throw error;
          }
          if (!transformed) return handler(args);
          const headers = { ...args.ctx.headers };
          delete headers['content-encoding'];
          delete headers['content-length'];
          return handler({
            ...args,
            rawBody: Buffer.from(JSON.stringify(transformed)),
            parsedBody: transformed,
            ctx: { ...args.ctx, headers },
          });
        },
      };
    }

    return {
      ...decision,
      ...(decodeForwarded && ordinarySelection
        ? {
            headerDelete: [
              ...new Set([...(decision?.headerDelete ?? []), 'content-encoding', 'content-length']),
            ],
          }
        : {}),
      transformRequestBody: async (body, transformCtx) => {
        const upstream = decision?.transformRequestBody
          ? await decision.transformRequestBody(body, transformCtx)
          : { body };
        if (!upstream.body.length) return upstream;
        let parsed: unknown;
        let decoded = false;
        try {
          parsed = JSON.parse(upstream.body.toString('utf8'));
        } catch (error) {
          if (!decodeForwarded) return upstream;
          try {
            parsed = JSON.parse((await decodeForwarded(upstream.body)).toString('utf8'));
            decoded = true;
          } catch {
            return upstream;
          }
        }
        const reencode = decoded && !ordinarySelection && encoding ? compressors[encoding] : undefined;
        let companionRewriteCurrent: (() => Promise<boolean>) | undefined;
        const transformed = await transformParsedBody(parsed, identity, undefined, companionPayloadTargets,
          reencode ? isCurrent => { companionRewriteCurrent = isCurrent; } : undefined);
        if (!transformed) return upstream;
        const bytes = Buffer.from(JSON.stringify(transformed));
        // Scoped-only routes retain their original headers even if authorization
        // disappears before delivery. Keep the encoding if the bytes used it.
        if (reencode) {
          try {
            const encoded = await reencode(bytes);
            if (companionRewriteCurrent && !await companionRewriteCurrent()) return upstream;
            return { ...upstream, body: encoded };
          } catch { /* Preserve the original encoding and bytes on failure. */ }
          return upstream;
        }
        return { ...upstream, body: bytes };
      },
    };
  }

  function withScopedRuntimeModelRequestPolicy(
    decision: RoutingDecision | null,
    identity: RuntimeModelRequestProxyIdentity,
    ctx?: RequestTransformCtx,
  ): RoutingDecision | null | Promise<RoutingDecision | null> {
    if (ctx && (ctx.method !== 'POST' || !MODEL_REQUEST_PATH_RE.test(ctx.url))) return decision;
    const targets = companionTargetsFor(identity);
    return targets
      ? targets.then(selection => withRuntimeModelRequestPolicy(decision, identity, ctx, selection))
      : withRuntimeModelRequestPolicy(decision, identity, ctx);
  }

  /** Transform a Codex WebSocket Responses frame when `will-model-request` is selected. */
  async function transformWebSocketModelRequest(
    request: Buffer,
    parsed: unknown,
    identity: RuntimeModelRequestProxyIdentity,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    if (!identity.sessionId) return request;
    const pending = companionTargetsFor(identity, signal);
    const companionPayloadTargets = pending ? await pending : undefined;
    if (!companionPayloadTargets?.length && !deps.readSettings(identity.sessionId)?.['will-model-request']?.length) return request;
    const transformed = await transformParsedBody(parsed, identity, signal, companionPayloadTargets);
    return transformed ? Buffer.from(JSON.stringify(transformed)) : request;
  }

  return {
    runPayload: runner.runPayload,
    withRuntimeModelRequestPolicy,
    withScopedRuntimeModelRequestPolicy,
    transformWebSocketModelRequest,
  };
}
