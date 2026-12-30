import { createHmac, randomBytes } from 'node:crypto';
import { createModelRequestFoldGuard } from './modelRequestFoldGuard.js';
import { existsSync, rmSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import { brotliCompress, brotliDecompress, gzip, gunzip, zstdCompress, zstdDecompress } from 'node:zlib';
import type { RequestTransformCtx, RoutingDecision } from '@cindy/anthropic-compat-proxy';
import {
  compactModelRequestForPlugin,
  createModelRequestIdentity,
  rehydrateModelRequestPayload,
  type ModelRequestIdentity,
  type ModelRequestRetainedItem,
} from '@cindy/maker-core/tool-lifecycle';
import {
  GHOST_MODEL_REQUEST_MAX_CHARS,
  type GhostControlPointData,
  type GhostModelPayloadPointData,
} from '../../shared/ghost.js';
import {
  assertRuntimeRequestShape,
  type RuntimePluginSettings,
} from '../../shared/pluginRuntime.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { RuntimePluginControlError, type createRuntimePluginControl, type CompanionPayloadTarget, type RuntimePluginOptimizationDiagnostic } from '../cindy-brain/runtimeControl.js';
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
const PROCESS_RETENTION_TOKEN_SECRET = randomBytes(32);

export interface PreRetainedModelRequestItem extends ModelRequestRetainedItem {
  file?: string;
}

export interface ModelRequestPayloadRunInput {
  sessionId: string;
  requestIdentity?: ModelRequestIdentity;
  onRequestIdentity?: (identity: ModelRequestIdentity) => void;
  route: GhostModelPayloadPointData['route'];
  request?: Record<string, unknown>;
  preRetained?: readonly PreRetainedModelRequestItem[];
  failure?: 'request-too-large';
  companionPayloadTargets?: readonly CompanionPayloadTarget[];
  explicitTaskSelection?: boolean;
  independentTurnBudget?: boolean;
  isReadbackAvailable?(pluginInstance: string, tool: string): Promise<boolean>;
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

export type ModelRequestDiagnosticReason = RuntimePluginOptimizationDiagnostic;

export interface ModelRequestPayloadRunnerDeps {
  control(): ReturnType<typeof createRuntimePluginControl>;
  readSettings(sessionId: string): RuntimePluginSettings | undefined;
  readTaskSettings?(sessionId: string): RuntimePluginSettings | undefined;
  changed?(sessionId: string, pluginId: string, phase: string): void;
  diagnose(stage: 'payload', reason: ModelRequestDiagnosticReason): void;
  retention?: ToolResultRetention;
  rootDir?: string;
  readOwnerId?: () => string;
  tokenSecret?: Buffer | string;
}

function isModelRequestSelectionChanged(error: unknown): boolean {
  return error instanceof RuntimePluginControlError && error.failure && error.reason === 'selection-changed';
}

const activeModelPayloads = new WeakMap<ToolResultRetention, Map<string, Set<ReadonlySet<string>>>>();

function retainActiveModelPayload(retention: ToolResultRetention, sessionId: string, tokens: ReadonlySet<string>) {
  let sessions = activeModelPayloads.get(retention);
  if (!sessions) { sessions = new Map(); activeModelPayloads.set(retention, sessions); }
  let requests = sessions.get(sessionId);
  if (!requests) { requests = new Set(); sessions.set(sessionId, requests); }
  requests.add(tokens);
  return () => {
    requests.delete(tokens);
    if (!requests.size) sessions.delete(sessionId);
  };
}

function activeModelPayloadTokens(retention: ToolResultRetention, sessionId: string): Set<string> {
  const keep = new Set<string>();
  for (const tokens of activeModelPayloads.get(retention)?.get(sessionId) ?? []) {
    for (const token of tokens) keep.add(token);
  }
  return keep;
}

export function createModelRequestPayloadRunner(deps: ModelRequestPayloadRunnerDeps) {
  const retention = deps.retention ?? getToolResultRetention();
  const resolveRoot = () => deps.rootDir ?? defaultRetentionRoot();
  const readOwnerId = deps.readOwnerId ?? activeOwnerScopeKey;
  const guard = createModelRequestFoldGuard();
  const tokenSecret = deps.tokenSecret ?? PROCESS_RETENTION_TOKEN_SECRET;

  const lastDiagnostic = new Map<string, number>();
  function diagnose(sessionId: string, reason: ModelRequestDiagnosticReason) {
    const key = reason + ':' + sessionId;
    const now = performance.now();
    const last = lastDiagnostic.get(key);
    if (last !== undefined && now - last < 60_000) return;
    lastDiagnostic.delete(key);
    if (lastDiagnostic.size >= 128) lastDiagnostic.delete(lastDiagnostic.keys().next().value!);
    lastDiagnostic.set(key, now);
    deps.diagnose('payload', reason);
  }

  async function runPayload(input: ModelRequestPayloadRunInput): Promise<ModelRequestPayloadRunResult> {
    const activeTokens = new Set<string>();
    const releaseActive = retainActiveModelPayload(retention, input.sessionId, activeTokens);
    try { return await runPayloadWithLease(input, activeTokens); } finally { releaseActive(); }
  }

  async function runPayloadWithLease(input: ModelRequestPayloadRunInput, activeTokens: Set<string>): Promise<ModelRequestPayloadRunResult> {
    const readSettings = input.explicitTaskSelection && deps.readTaskSettings ? deps.readTaskSettings : deps.readSettings;
    const targets = readSettings(input.sessionId)?.['will-model-request'];
    if (!targets?.length && !input.companionPayloadTargets?.length) return { kind: 'unchanged' };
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
        for (const token of keepTokens) activeTokens.add(token);
        retention.pruneSessionPoint(input.sessionId, 'will-model-request', activeModelPayloadTokens(retention, input.sessionId));
        const publicItems: ModelRequestRetainedItem[] = [];
        for (const { token, preview, declaredChars, trustedFile } of parsedItems) {
          if (trustedFile) {
            let chars = declaredChars;
            try { chars = statSync(trustedFile).size / 2; } catch { }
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
                try { rmSync(trustedFile, { force: true }); } catch { }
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
          const keepTokens = new Set<string>(compacted.retained?.map((item) => item.token) ?? []);
          for (const token of keepTokens) activeTokens.add(token);
          retention.pruneSessionPoint(input.sessionId, 'will-model-request', activeModelPayloadTokens(retention, input.sessionId));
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
                continue;
              }
              if (!retention.canPut(item.token, text.length, { sessionId: input.sessionId, point: 'will-model-request' })) {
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
                try { rmSync(file, { force: true }); } catch { }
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
    const { requestId, requestStartedAt } = input.requestIdentity ?? createModelRequestIdentity();
    input.onRequestIdentity?.({ requestId, requestStartedAt });
    const target = targets?.find(item => item.onFailure === 'skip-optimization'
      && (item.pluginId === 'tool-payload-fold' || item.pluginId === '_root__tool-payload-fold'));
    const { agentKind } = input.route;
    const guarded = target && (agentKind === 'codex' || agentKind === 'cc' || agentKind === 'pi');
    const owner = guarded ? readOwnerId() : undefined;
    const regressed = owner && input.request
      ? guard(owner, input.sessionId, agentKind, input.request, input.preRetained?.length ? retainedForPlugin : undefined)
      : undefined;
    const attempt = async (recovery: boolean): Promise<ModelRequestPayloadRunResult> => {
      const initialData: GhostModelPayloadPointData = {
        sessionId: input.sessionId,
        requestId,
        requestStartedAt,
        route: input.route,
        phase: 'payload',
        ...(recovery ? { optimizationRecovery: true } : {}),
        request: pluginRequest,
        ...(retainedForPlugin?.length ? { retained: retainedForPlugin } : {}),
      };
      const { onCompanionRewrite } = input;
      const pending = deps.control().run<GhostModelPayloadPointData>(
        'will-model-request',
        input.sessionId,
        async () => initialData,
        async (verdict, data) => {
          if (verdict.action === 'transform') {
            if (input.isReadbackAvailable && (!verdict.readbackTool ||
              !await input.isReadbackAvailable(verdict.ghostId, verdict.readbackTool).catch(() => false))) return;
            assertRuntimeRequestShape(data.request!, verdict.request);
            deps.changed?.(input.sessionId, verdict.ghostId, 'payload');
            return { ...data, request: verdict.request };
          }
        },
        input.signal,
        inputError,
        recovery ? deps.control().requestBudget() : budget,
        {
          companionPayloadTargets,
          explicitTaskSelection: input.explicitTaskSelection,
          independentTurnBudget: input.independentTurnBudget,
          foldTarget: guarded ? target.pluginId : undefined,
          onCompanionRewrite: onCompanionRewrite && (check => onCompanionRewrite(async () => {
            try {
              return await check();
            } catch (error) {
              if (isModelRequestSelectionChanged(error)) {
                diagnose(input.sessionId, 'selection-changed');
                return false;
              }
              throw error;
            }
          })),
          onDiagnostic: (reason) => diagnose(input.sessionId, reason),
        },
      );

      if (!pending) return { kind: 'unchanged' };

      let finalData: GhostModelPayloadPointData;
      try {
        finalData = await pending;
      } catch (error) {
        if (isModelRequestSelectionChanged(error)) {
          diagnose(input.sessionId, 'selection-changed');
          return { kind: 'unchanged' };
        }
        if (error instanceof RuntimePluginControlError) {
          if (error.action === 'skip-optimization') {
            if (error.diagnostic) diagnose(input.sessionId, error.diagnostic);
            return { kind: 'degraded' };
          }
          if (error.action === 'skip') return { kind: 'skip', reason: error.reason || 'Plugin skipped model request', failure: error.failure, pluginId: error.pluginId };
          if (error.action === 'block') return { kind: 'block', reason: error.reason || 'Plugin blocked model request', failure: error.failure, pluginId: error.pluginId };
        }
        if (skipOptimization) return { kind: 'degraded' };
        throw error;
      }

      if (finalData === initialData || !finalData.request) return { kind: 'unchanged' };

      const outRequest = localKeptTexts
        ? (rehydrateModelRequestPayload(finalData.request, (token) => localKeptTexts!.get(token)) as Record<string, unknown>)
        : finalData.request;
      return { kind: 'transformed', request: outRequest };
    };
    const first = await attempt(false);
    if (!regressed || !target || !input.request || first.kind === 'skip' || first.kind === 'block') return first;
    if (!regressed(first.kind === 'transformed' ? first.request : input.request)) return first;
    const current = () => {
      const selected = readSettings(input.sessionId)?.['will-model-request'];
      return !input.signal?.aborted && readOwnerId() === owner && selected?.length === 1
        && selected[0]?.pluginId === target.pluginId && selected[0].onFailure === 'skip-optimization';
    };
    if (!inputError && !input.companionPayloadTargets?.length && current()) {
      const second = await attempt(true);
      if (second.kind === 'skip' || second.kind === 'block') return second;
      if (current() && second.kind === 'transformed' && !regressed(second.request)) return second;
    }
    return { kind: 'block', pluginId: target.pluginId, failure: false,
      reason: '历史工具输出大幅增加，重新折叠未能恢复。本次请求尚未发送，请稍后重试或压缩会话。' };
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

interface RuntimeModelRequestCompanionScope {
  companionEligible?(): boolean;
}

export interface RuntimeModelRequestProxyIdentity extends RuntimeModelRequestCompanionScope {
  requestEligible?(): boolean;
  isReadbackAvailable?(pluginInstance: string, tool: string): Promise<boolean>;
  onRequestIdentity?: ModelRequestPayloadRunInput['onRequestIdentity'];
  sessionId?: string | null;
  agentKind: 'cc' | 'codex';
  providerId?: string | null;
  independentTurnBudget?: boolean;
}

export function createRuntimeModelRequestProxyPolicy(deps: ModelRequestPayloadRunnerDeps & {
  hasCompanionPayloadPlugins?(): boolean;
  readCompanionPayloadTargets?(sessionId: string, signal?: AbortSignal): Promise<readonly CompanionPayloadTarget[]>;
}) {
  const runner = createModelRequestPayloadRunner(deps);

  function companionTargetsFor(identity: RuntimeModelRequestCompanionScope & { sessionId?: string | null }, signal?: AbortSignal) {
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

  async function prepareManagedModelRequest(
    identity: RuntimeModelRequestCompanionScope & { sessionId: string; harnessId: string; providerId: string },
    request: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    if (signal.aborted || identity.companionEligible?.() === false) return { kind: 'unchanged' } as const;
    const companionPayloadTargets = await companionTargetsFor(identity, signal);
    if (signal.aborted || identity.companionEligible?.() === false) return { kind: 'unchanged' } as const;
    let isCurrent: (() => Promise<boolean>) | undefined;
    const outcome = await runner.runPayload({
      sessionId: identity.sessionId,
      route: { agentKind: 'acp', harnessId: identity.harnessId, providerId: identity.providerId,
        model: typeof request.model === 'string' ? request.model : '' },
      request,
      signal,
      companionPayloadTargets,
      explicitTaskSelection: true,
      onCompanionRewrite: check => { isCurrent = check; },
    });
    return outcome.kind === 'transformed' ? { ...outcome, isCurrent } : outcome;
  }

  async function transformParsedBody(
    parsed: unknown,
    identity: RuntimeModelRequestProxyIdentity,
    signal?: AbortSignal,
    companionPayloadTargets?: readonly CompanionPayloadTarget[],
    onCompanionRewrite?: ModelRequestPayloadRunInput['onCompanionRewrite'],
  ): Promise<Record<string, unknown> | null> {
    if (!identity.sessionId || identity.requestEligible?.() === false || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const bodyObj = parsed as Record<string, unknown>;
    const model = typeof bodyObj.model === 'string' ? bodyObj.model : '';
    const outcome = await runner.runPayload({
      sessionId: identity.sessionId,
      onRequestIdentity: identity.onRequestIdentity,
      route: {
        agentKind: identity.agentKind,
        providerId: identity.providerId ?? '',
        model,
      },
      request: bodyObj,
      independentTurnBudget: identity.independentTurnBudget,
      isReadbackAvailable: identity.isReadbackAvailable,
      signal,
      companionPayloadTargets,
      onCompanionRewrite,
    });
    if (identity.requestEligible?.() === false) return null;
    if (outcome.kind === 'transformed') return outcome.request;
    if (outcome.kind === 'skip' || outcome.kind === 'block') {
      throw new ProxyPluginAbortError(outcome.kind, outcome.reason);
    }
    return null;
  }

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
        if (reencode) {
          try {
            const encoded = await reencode(bytes);
            if (companionRewriteCurrent && !await companionRewriteCurrent()) return upstream;
            if (identity.requestEligible?.() === false) return upstream;
            return { ...upstream, body: encoded };
          } catch { }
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
    prepareManagedModelRequest,
    withRuntimeModelRequestPolicy,
    withScopedRuntimeModelRequestPolicy,
    transformWebSocketModelRequest,
  };
}
