import { auxiliaryNoticeOperation, type AuxiliaryNoticeOperation } from '../../shared/auxiliaryModelHealth.js';
import { attachUpstreamMessage, extractUpstreamMessage, errorFrames, copyUpstreamDetail } from './auxiliaryUpstreamError.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { matchesDeterministicUsageExhaustionText } from '@cindy/maker-shared/error-redaction';
import { parseAuxiliaryTokens, parseAuxiliaryResponse, type AuxiliaryUsageRecorder, type AuxiliaryAttribution, type AuxiliaryTokens } from '../../shared/auxiliaryUsage.js';
/**
 * Direct one-shot text requests (the auxiliary-model chain and the dedicated Auto-review
 * candidates), shared by Desktop and the Node Host. Moved verbatim from oneShotCandidates.ts,
 * which now builds the Desktop instance. Desktop-only credential, network and settings reads
 * arrive as ports; every other import is unchanged. The exported types and the frozen
 * Auto-review candidate table sit above the factory; everything else is the former module
 * body, created once per launcher.
 */
import { isProviderModelRouteDisabled } from '../maker-host/model-route-availability.js';
import { readUtilityTextStream, streamTextResult } from './streamText.js';
import { isOpenAiSubscriptionProvider, providerCatalogId } from '@cindy/model-providers';
import { randomUUID } from 'node:crypto';

import { type AgentKind, type Maker } from '@cindy/maker-core';
import { normalizeProviderRequest, type CompatibilityHarness } from '@cindy/model-compat';
import {
  appendProviderRequestPath,
  isModelSelectableForNewRoute,
  storedCustomProviderId,
  type CatalogModel,
} from '@cindy/model-providers';

import { createLogger } from '../logger.js';
import { getAppCapabilities } from '../appCapabilities.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import {
  getActiveCatalog,
  isXdGatewayPaymentRequiredRoute,
} from '../maker-host/active-catalog.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { isModelDisabled, isProviderDisabled } from '@cindy/model-providers';
import { getProviderRouteCredentialRevision, isProviderRouteMutationInProgress } from '../maker-host/provider-route.js';
import { resolveCopilotAccountUrl, withCopilotInferenceHeaders } from '../maker-host/copilot-account-url.js';
import { withOpenCodeGoSessionHeader } from '../maker-host/opencode-go-session.js';
import { withProviderAppAttribution } from '../maker-host/provider-app-attribution.js';
import { effectiveXdGatewayBaseUrl } from '../model-access/effectiveEndpoint.js';
import { MANAGED_OLLAMA_PROVIDER_ID, isManagedSidecarProviderId } from '../../shared/localModelRuntime.js';
import { parseAuxiliaryModelRef, type ParsedAuxiliaryModelRef } from '../../shared/auxiliaryModelChain.js';
import { requestUtilityTextWithinTimeout } from './utilityTextTimeout.js';
import {
  MAX_REASONING_REQUESTS,
  buildUtilityRequestPlan,
  compatHasReasoningOff,
  compatMarksNoReasoning,
  forgetUtilityStep,
  isUtilityParameterRejection,
  nextUtilityRequestStep,
  rememberUtilityStep,
  rememberedUtilityStepIndex,
  scopeUtilityMemoryKey,
  utilityReasoningDeclaration,
  utilityReasoningMemoryKey,
  utilityRequestStepKey,
  type UtilityReasoningDeclaration,
  type UtilityReasoningMode,
  type UtilityRequestStep,
} from './utilityReasoningPlan.js';
import { resolveDirectTextRoute, usesDirectTextRoute } from './directTextRoute.js';
import { getUtilityModelProfile, isUtilityModelProviderKind } from '../../shared/utilityModelProfiles.js';
import type { UtilityModelProfile, UtilityModelTransport } from '../../shared/utilityModelProfiles.js';
import type {
  UtilityTextAttempt,
  UtilityTextAttemptReason,
  UtilityTextFailureReason,
  UtilityTextResult,
} from '../../shared/utilityTextResult.js';

export type UtilityTextCapability = {
  transports: readonly UtilityModelTransport[];
};

export interface UtilityTextDispatchRoute {
  providerId: string;
  agentKind: AgentKind;
  model: string;
}

export type UtilityTextCandidate = {
  routeProviderId?: string;
  providerId: string;
  model: string;
  transport: UtilityModelTransport;
  profile: UtilityModelProfile;
  execute: (prompt: string, opts?: UtilityTextRequestOptions) => Promise<string>;
};

export type UtilityTextRequestOptions = {
  /** Host accounting only; never loads task history or enters the provider body. */
  source?: string;
  automaticTitle?: boolean;
  sessionId?: string;
  maxTokens?: number;
  timeoutMs?: number;
  /** Optional lightweight reasoning hint for short internal classifiers. */
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
  /**
   * Use the least thinking the model allows, for strict short-output budgets.
   * Messages and chat routes first try turning thinking off; Responses routes
   * start at the lowest catalog effort because that protocol has no off value.
   * See utilityReasoningPlan.ts for the fallback rules.
   */
  disableReasoning?: boolean;
  /** Abort an in-flight direct HTTP request when the owning workflow ends. */
  signal?: AbortSignal;
  /** Provider-native system/instructions text, kept separate from reference data. */
  systemPrompt?: string;
  onText?: (text: string) => void;
  /** Additional output-shape instruction (mainly for Responses-compatible routes). */
  responseInstructions?: string;
  /** Reject unusable output before selecting a winner, so the configured chain can continue. */
  validateResponse?: (text: string) => boolean;
  /** Final ownership/config guard immediately before an explicit HTTP dispatch. */
  beforeDispatch?: (route: UtilityTextDispatchRoute) => Promise<boolean>;
  /** 显式任务来源；存在时禁止跨来源 fallback。 */
  providerId?: string;
  agentKind?: AgentKind;
  model?: string;
  /**
   * 钉住某一个轻量档位(UTILITY_MODEL_PROFILES 的 key,如 codex-gpt-5.4-nano)。
   * 用于插件把 cindy.text.oneshot 的选型钉到一组供应商×模型上——与图像/视频
   * 的"钉后端"同一口径:**钉了就只用它**,不再沿链回落,否则"我钉了 A 却悄悄
   * 用了 B"比直接失败更伤信任。不认的值忽略(回到跟随默认)。
   */
  pinnedProfileId?: string;
  /** Configuration tests may retry a model that was isolated after runtime failures. */
  bypassAuxiliaryModelHealth?: boolean;
  /**
   * Explicit routes only: when the selected route is the Claude subscription, let the
   * bundled Claude Code CLI answer with its own login (stateless, tool-free) instead
   * of reporting the route as unusable. Cindy still never reads that credential. Opt-in
   * because each request starts a CLI process (slower than direct HTTP); callers with
   * tight budgets such as the 2-second voice exit classifier must not use it.
   */
  nativeSubscriptionCli?: boolean;
};

/**
 * Auto-review 第一阶段的封闭候选表，不跟随主会话的 provider/model。
 * 全部不可用后，路由器才尝试用户明确自定义的辅助模型链；自动／环境变量辅助链不参与。
 * Claude 订阅只供内置 Claude Code CLI 自己使用，Cindy 的直连请求不得借用。
 */
export const DEDICATED_AUTO_REVIEW_CANDIDATES = Object.freeze([
  {
    id: 'cindy-gateway',
    providerId: 'xd',
    agentKind: 'codex',
    model: 'cindy/auto-review',
    transport: 'litellm-chat-completions',
    reasoningEffort: undefined,
  },
  {
    // Codex's own Auto-review model. ChatGPT accounts can call it although it is not a
    // selectable catalog model (gpt-5.4-nano is listed but rejected for ChatGPT accounts).
    id: 'chatgpt-auto-review',
    providerId: 'openai',
    agentKind: 'codex',
    model: 'codex-auto-review',
    transport: 'codex-responses',
    reasoningEffort: 'low',
    catalogExempt: true,
  },
  {
    id: 'chatgpt-luna',
    providerId: 'openai',
    agentKind: 'codex',
    model: 'gpt-6-luna',
    transport: 'codex-responses',
    reasoningEffort: 'low',
  },
] as const satisfies ReadonlyArray<{
  id: string;
  providerId: 'xd' | 'openai';
  agentKind: AgentKind;
  model: string;
  transport: UtilityModelTransport;
  reasoningEffort: 'low' | undefined;
  /** Review-only model that is reachable without being a selectable catalog entry. */
  catalogExempt?: boolean;
}>);

export type DedicatedAutoReviewCandidate = (typeof DEDICATED_AUTO_REVIEW_CANDIDATES)[number];

export type AutoReviewAuxiliaryFallback = (
  prompt: string,
  opts: { timeoutMs: number; signal?: AbortSignal; sessionId?: string; validateResponse: (text: string) => boolean },
) => Promise<UtilityTextResult>;

/** The Desktop-only reads, resolved by each launcher. */
export interface OneShotCandidatesPorts {
  /** Local subscription membership, including account-discovered models. */
  getCatalog?: typeof getActiveCatalog;
  acquireSubscriptionAccount?: typeof import('../subscription-accounts/runtime.js').acquireSubscriptionAccount;
  createUsageRecorder?: (attribution: AuxiliaryAttribution) => AuxiliaryUsageRecorder;

  readClaudeApiKey: typeof import('../maker-host/auth-adapters.js').readClaudeApiKey;
  getChatgptBridgeAuth: typeof import('../maker-host/anthropic-responses-bridge-host.js').getChatgptBridgeAuth;
  getChatgptBridgeAuthForDispatch: typeof import('../maker-host/anthropic-responses-bridge-host.js').getChatgptBridgeAuthForDispatch;
  getGrokAccessToken: typeof import('../maker-host/grok-oauth-login.desktop.js').getGrokAccessToken;
  getGrokOAuthCredentialGeneration: typeof import('../maker-host/grok-oauth-login.desktop.js').getGrokOAuthCredentialGeneration;
  readCachedGenericOAuthAccessToken: typeof import('../maker-host/generic-oauth.desktop.js').readCachedGenericOAuthAccessToken;
  readGenericOAuthAccessToken: typeof import('../maker-host/generic-oauth.desktop.js').readGenericOAuthAccessToken;
  getGenericOAuthLoginGeneration: typeof import('../maker-host/generic-oauth.desktop.js').getGenericOAuthLoginGeneration;
  undiciFetch: typeof import('../maker-host/outbound-fetch.desktop.js').outboundUndiciFetch;
  claudeUpstreamEndpoint: typeof import('../maker-host/runtime-configs.js').claudeUpstreamEndpoint;
  reportCindyGatewayKeyRejected: typeof import('../model-access/gatewayKeyRejection.js').reportCindyGatewayKeyRejected;
  readCustomProviderKey: typeof import('../secrets/providerSecretStore.js').readCustomProviderKey;
  ensureManagedOllamaReadyForSession: typeof import('../local-model-runtime/preflight.js').ensureManagedOllamaReadyForSession;
  getUtilityModelChainProfiles: typeof import('./UtilityModelSelection.js').getUtilityModelChainProfiles;
  getEffectiveAuxiliaryModelChain: typeof import('./resolveAuxiliaryModelChain.js').getEffectiveAuxiliaryModelChain;
  isAuxiliaryModelTemporarilyUnavailable?: (providerId: string, model: string, auxiliaryRef?: string, onClaim?: (release: () => void) => void) => boolean;
  captureAuxiliaryHealthObserver?: (chain?: ReturnType<typeof import('./resolveAuxiliaryModelChain.js').getEffectiveAuxiliaryModelChain>) => (result: UtilityTextResult, options: { sessionId?: string; operation?: AuxiliaryNoticeOperation; routeGuards?: ReadonlyMap<string, () => boolean> }) => void;
  /**
   * Result of each auxiliary-chain request, for the user-facing health notice.
   * Desktop only: the Node Host has no surface to show it and leaves it unset.
   */
  reportAuxiliaryChainOutcome?: (outcome: 'success' | 'no_candidate' | 'failed') => void;
  /**
   * Claude subscription text through the local Claude Code CLI login (see
   * `UtilityTextRequestOptions.nativeSubscriptionCli`). Desktop only; when unset the
   * subscription route stays unavailable to direct requests, as before.
   */
  requestNativeSubscriptionText?: (input: {
    prompt: string;
    /** The selected catalog provider: built-in `anthropic` or an independent Claude connection. */
    providerId: string;
    model: string;
    sessionId?: string;
    systemPrompt?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    disableReasoning?: boolean;
    onText?: (text: string) => void;
    beforeDispatch?: () => Promise<boolean>;
    /** Tokens the CLI reported, per model; recorded in the auxiliary usage ledger. */
    onUsage?: (usage: AuxiliaryTokens & { model?: string }) => Promise<void>;
  }) => Promise<string>;
}

/**
 * Streamed CLI text reaches the caller only while `current()` holds: a voice call speaks
 * each complete line at once, and rejecting the final reply cannot take it back. The
 * first stale update stops forwarding for good and cancels the request.
 */
export function fenceStreamedText(
  onText: ((text: string) => void) | undefined,
  signal: AbortSignal | undefined,
  current: () => boolean,
): { onText?: (text: string) => void; signal?: AbortSignal; stale: () => boolean } {
  if (!onText) return { signal, stale: () => false };
  const controller = new AbortController();
  let stale = false;
  return {
    onText: (text) => {
      if (stale) return;
      if (current()) return onText(text);
      stale = true;
      controller.abort();
    },
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    stale: () => stale,
  };
}

/** One instance per launcher. */
export function createOneShotCandidates(ports: OneShotCandidatesPorts) {
const getCatalog = ports.getCatalog ?? getActiveCatalog;
const { reportAuxiliaryChainOutcome } = ports;
const { readClaudeApiKey, getChatgptBridgeAuth, getChatgptBridgeAuthForDispatch, getGrokAccessToken, getGrokOAuthCredentialGeneration, readCachedGenericOAuthAccessToken, readGenericOAuthAccessToken, getGenericOAuthLoginGeneration, undiciFetch, claudeUpstreamEndpoint, reportCindyGatewayKeyRejected, readCustomProviderKey, ensureManagedOllamaReadyForSession, getUtilityModelChainProfiles, getEffectiveAuxiliaryModelChain } = ports;


const log = createLogger('utility-model:one-shot');
const diagnosticReads = new AsyncLocalStorage<boolean>();
const usageContext = new AsyncLocalStorage<{ record: AuxiliaryUsageRecorder; route: AuxiliaryAttribution }>();
async function recordUsage(tokens: ReturnType<typeof parseAuxiliaryTokens>, wire: string, model: string, reported?: string, failed = false) {
  const context = usageContext.getStore();
  if (!context || !tokens) return;
  let actualModel = reported ?? model;
  if (failed && reported && reported !== model) {
    const provider = getCatalog().providers.find(item => item.id === context.route.providerId);
    const known = provider && Object.values(provider.models).some(models => models?.some(item => item.id === reported));
    if (!known) actualModel = model;
  }
  try { await context.record(tokens, { ...context.route, model: actualModel, transport: wire }); }
  catch { log.warn('auxiliary usage observer failed'); }
}

function checkProviderEnvelope(raw: string, status: number, secrets: string[], requestText: (string | undefined)[]) {
  if (!/(?:"(?:error|response\.failed)"|^event:\s*(?:error|response\.failed)\s*$)/m.test(raw)) return;
  for (const { data: frame, event } of errorFrames(raw)) {
    let value;
    try { value = JSON.parse(frame); } catch { continue; }
    if (!value || !(event === 'error' || event === 'response.failed' || value.error || value.type === 'error' || value.type === 'response.failed')) continue;
    const quotaExhausted = matchesDeterministicUsageExhaustionText(JSON.stringify([value.code, value.error, value.response?.error, value.message]));
    const failure = new UtilityTextExecutionError({ reason: 'request_failed', ...(quotaExhausted ? { quotaExhausted: true } : {}) });
    if (diagnosticReads.getStore()) {
      const message = Buffer.byteLength(frame) <= 4096 ? extractUpstreamMessage(frame, true, 'application/json', secrets, requestText) : undefined;
      attachUpstreamMessage(failure.failure, message, status);
    }
    return failure;
  }
}

async function observedStream(response: Parameters<typeof readUtilityTextStream>[0], wire: string, model: string, check: (raw: string) => UtilityTextExecutionError | undefined, onText?: (text: string) => void) {
  return readUtilityTextStream(response, onText, async raw => {
    const failure = check(raw);
    const observed = parseAuxiliaryResponse(raw, wire);
    await recordUsage(observed.tokens, wire, model, observed.model, !!failure);
    if (failure) throw failure;
  });
}
/** #8706: classify a bounded prefix in memory, keeping only safe transport metadata.
 * Also retain existing usage accounting for complete error envelopes within that prefix.
 * Never call text(): an error page can be unbounded or never finish streaming.
 */
async function observeRejectedResponse(
  response: Parameters<typeof readUtilityTextStream>[0] & { status: number; headers?: { get(key: string): string | null } },
  wire: string, model: string, secrets: string[], requestText: (string | undefined)[],
): Promise<Extract<UtilityTextExecutionFailure, { reason: 'http_error' }>> {
  const metadata: Extract<UtilityTextExecutionFailure, { reason: 'http_error' }> = { reason: 'http_error', httpStatus: response.status };
  if (response.status === 402) metadata.quotaExhausted = true;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try { reader = response.body?.getReader?.(); } catch { return metadata; }
  if (!reader) return metadata;
  // Once the status is known, a stalled diagnostic body must not hold up a backup.
  let expired = false;
  const checkQuota = [400, 422, 429].includes(response.status);
  const expire = () => { expired = true; void reader.cancel().catch(() => undefined); };
  let deadline = checkQuota ? undefined : setTimeout(expire, 200);
  let complete = false;
  let raw = '';
  let bytes = 0;
  const decoder = new TextDecoder();
  try {
    while (bytes < 4096) {
      const next = await reader.read();
      const chunk = next.value?.subarray(0, 4096 - bytes);
      bytes += chunk?.byteLength ?? 0;
      raw += decoder.decode(chunk, { stream: !next.done });
      if (checkQuota && matchesDeterministicUsageExhaustionText(raw)) {
        metadata.quotaExhausted = true;
        if (!diagnosticReads.getStore()) break;
        deadline ??= setTimeout(expire, 200);
      }
      if (next.done) {
        complete = !expired;
        break;
      }
    }
    if (diagnosticReads.getStore()) {
      attachUpstreamMessage(metadata, extractUpstreamMessage(raw, complete, response.headers?.get?.('content-type') ?? '', secrets, requestText));
    }
    const observed = parseAuxiliaryResponse(raw, wire);
    await recordUsage(observed.tokens, wire, model, observed.model, true);
  } catch {
    // The HTTP status remains the request outcome, even for an incomplete error body.
  } finally {
    clearTimeout(deadline);
    // Cancellation itself must not turn a known HTTP response into a timeout.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return metadata;
}
function metered<Args extends unknown[], Result>(fn: (...args: Args) => Promise<Result>, source?: string) {
  return (...args: Args): Promise<Result> => {
    const opts = args[args.length - 1] as UtilityTextRequestOptions | undefined;
    const route = { providerId: opts?.providerId, model: opts?.model, source: opts?.source ?? source, sessionId: opts?.sessionId };
    const record = ports.createUsageRecorder?.(route);
    if (!record) return fn(...args);
    return usageContext.run({ record, route }, () => fn(...args)).finally(() => { try { record.close(); } catch { log.warn('auxiliary usage recorder cleanup failed'); } });
  };
}

/** Usage-ledger transport label for subscription text answered by the Claude Code CLI. */
const NATIVE_SUBSCRIPTION_CLI_TRANSPORT = 'claude-code-cli';

const XD_UTILITY_ROUTE_AGENTS: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];

/**
 * Utility profiles call the XD chat-completions endpoint directly and therefore
 * have no Session agent rail. A v5 paid deny on any advertised rail is enough
 * to block the same gateway model id here; availability is account/model scoped.
 */
function isXdUtilityModelPaymentRequired(model: string): boolean {
  return XD_UTILITY_ROUTE_AGENTS.some((agent) =>
    isXdGatewayPaymentRequiredRoute(model, agent),
  );
}

/**
 * Shared live entitlement predicate for direct utility consumers. Only XD
 * LiteLLM routes use the Cindy account catalog; Codex and custom BYOK routes
 * keep their own credential plane. Organization catalogs are not subject to
 * personal free/paid gating and arrive as not_applicable with every visible
 * model available, so they never create this deny state.
 */
function isUtilityRoutePaymentRequired(profile: {
  transport?: string;
  model: string;
}): boolean {
  return profile.transport === 'litellm-chat-completions'
    && isXdUtilityModelPaymentRequired(profile.model);
}

/**
 * 实现了 `Agent.oneShot` 的 agent 集合(当前 claude-code / codex)。PiAgent 继承 BaseAgent
 * 的 not-implemented,选中它调 oneShot 会抛错;help 兜底与任务摘要兜底都据此跳过 Pi,避免
 * best-effort 结果被静默丢弃。Pi 实现 oneShot 后把它加入本集合即可。
 */
const ONESHOT_CAPABLE_AGENTS: ReadonlySet<AgentKind> = new Set(['claude-code', 'codex']);
function agentSupportsOneShot(agentKind: AgentKind): boolean {
  return ONESHOT_CAPABLE_AGENTS.has(agentKind);
}

/** Internal resolution result keeps skipped candidates visible to diagnostics. */
type UtilityTextCandidateResolution =
  | { candidate: UtilityTextCandidate }
  | { attempt: UtilityTextAttempt };

/** Credential-safe failure raised by a concrete utility transport. */
type UtilityTextExecutionFailure =
  | { reason: 'http_error'; httpStatus: number; quotaExhausted?: true }
  | {
    reason: Extract<UtilityTextAttemptReason, 'timeout' | 'empty_response' | 'request_failed'>;
    httpStatus?: never;
    quotaExhausted?: true;
    outputRejected?: true;
  };

/** Credential-safe error raised by a concrete utility transport. */
class UtilityTextExecutionError extends Error {
  /**
   * Request format actually used when an HTTP route failed. Logs only: the
   * shared UtilityTextAttempt.transport crosses IPC and scheduler MCP, and its
   * two-value union cannot describe the Cindy AI native Responses / Messages wires.
   */
  wire?: string;

  constructor(readonly failure: UtilityTextExecutionFailure) {
    super(failure.reason);
    this.name = 'UtilityTextExecutionError';
  }
}

/**
 * Resolves text-capable utility models in configured priority order, skipping
 * entries that are unsupported by the caller or not currently credential-ready.
 * Callers still own fallback semantics: try one, try several, or ignore this.
 */
async function getUtilityTextCandidates(
  maker: Maker,
  capability: UtilityTextCapability = { transports: ['codex-responses', 'litellm-chat-completions'] },
): Promise<UtilityTextCandidate[]> {
  return (await resolveUtilityTextCandidates(maker, capability)).candidates;
}

/** Resolve candidates and retain safe reasons for every skipped profile. */
/**
 * utility profile 的真实路由供应商 id(停用 override 的记账主体):
 * codex-responses 经 OpenAI 订阅下单,litellm-chat-completions 经 XD 网关。
 * 未知 transport 回退 profile.id(宁可过滤不命中,不误伤)。
 */
function utilityProfileRouteProviderId(profile: UtilityModelProfile): string {
  return utilityRouteProviderIdFor(profile.transport, profile.id);
}

function utilityRouteProviderIdFor(transport: string | undefined, fallbackId: string): string {
  switch (transport) {
    case 'codex-responses':
      return 'openai';
    case 'litellm-chat-completions':
      return 'xd';
    default:
      return fallbackId;
  }
}

/**
 * 共享 utility 档位形态的直连消费方(voice-input BYOK 精修链等)复用的停用判定:
 * 按真实路由供应商(codex-responses→openai,litellm→xd)查 override,供应商级或
 * 该 (来源, 模型) 条目命中即视为停用(PR #744 review 第十五轮)。
 */
function isUtilityRouteDisabled(profile: {
  id: string;
  transport?: string;
  model: string;
}): boolean {
  const overrides = readModelDisableOverrides();
  const routeProviderId = utilityRouteProviderIdFor(profile.transport, profile.id);
  return (
    isProviderDisabled(overrides, routeProviderId) ||
    isModelDisabled(overrides, routeProviderId, profile.model)
  );
}

async function resolveUtilityTextCandidates(
  maker: Maker,
  capability: UtilityTextCapability,
  pinnedProfileId?: string,
): Promise<{ candidates: UtilityTextCandidate[]; attempts: UtilityTextAttempt[] }> {
  // 钉住某一档时只拿那一个候选:钉了还沿链回落,等于用户的选择被悄悄换掉。
  // 注意不能从链里筛——默认链只有 4 档,而可钉的档位有 9 个,链外的钉不上。
  const pinned = pinnedProfileId && isUtilityModelProviderKind(pinnedProfileId)
    ? getUtilityModelProfile(pinnedProfileId)
    : null;
  if (pinnedProfileId && !pinned) {
    log.warn('utility text pinned profile unknown, falling back to chain', { pinnedProfileId });
  }
  const profiles = pinned ? [pinned] : getUtilityModelChainProfiles();
  const candidates: UtilityTextCandidate[] = [];
  const attempts: UtilityTextAttempt[] = [];
  // 停用轴同样约束 utility one-shot(帮助/摘要/hook 生成):停用的供应商或模型
  // 不再作为候选付费下单,链路自然落到下一个候选(PR #744 review)。
  // 注意:profile.id 是逻辑档位键(codex-gpt-5.4-mini / litellm-gpt-5.4-mini),
  // 而停用 override 按**目录供应商 id** 记账 —— 必须先映射到真实路由供应商
  // (codex-responses 走 OpenAI 订阅,litellm 走 XD 网关),否则过滤恒不命中
  // (PR #744 review 第四轮)。
  const disableOverrides = readModelDisableOverrides();
  for (const profile of profiles) {
    const routeProviderId = utilityProfileRouteProviderId(profile);
    if (
      isProviderDisabled(disableOverrides, routeProviderId) ||
      isModelDisabled(disableOverrides, routeProviderId, profile.model)
    ) {
      log.debug('utility text candidate skipped: disabled in settings', {
        providerId: routeProviderId,
        profileId: profile.id,
        model: profile.model,
      });
      attempts.push(skippedAttempt(profile, 'model_unavailable'));
      continue;
    }
    if (isUtilityRoutePaymentRequired(profile)) {
      log.debug('utility text candidate skipped: paid XD route unavailable', {
        providerId: routeProviderId,
        profileId: profile.id,
        model: profile.model,
      });
      attempts.push(skippedAttempt(profile, 'model_unavailable'));
      continue;
    }
    if (!capability.transports.includes(profile.transport)) {
      log.debug('utility text candidate skipped: unsupported transport', {
        providerId: profile.id,
        transport: profile.transport,
      });
      attempts.push(skippedAttempt(profile, 'unsupported_transport'));
      continue;
    }

    if (profile.transport === 'codex-responses') {
      const codex = await resolveCodexCandidate(maker, profile);
      if ('candidate' in codex) candidates.push(codex.candidate);
      else attempts.push(codex.attempt);
      continue;
    }

    if (profile.transport === 'litellm-chat-completions') {
      const litellm = resolveLiteLlmCandidate(profile);
      if ('candidate' in litellm) candidates.push(litellm.candidate);
      else attempts.push(litellm.attempt);
    }
  }
  return { candidates, attempts };
}

async function requestUtilityText(
  maker: Maker,
  prompt: string,
  opts?: UtilityTextRequestOptions & {
    capability?: UtilityTextCapability;
  },
): Promise<UtilityTextResult> {
  const owner = activeOwnerScopeKey();
  const explicitProviderId = opts?.providerId?.trim()
    || inferUniqueProviderId(opts?.agentKind, opts?.model);
  if (explicitProviderId) {
    // 停用轴:显式点名的 (来源, 模型) 被停用 → fail closed,不派发也不落到
    // 无关的 XD utility fallback chain(与会话路由边界同语义,PR #744 review)。
    const disableOverrides = readModelDisableOverrides();
    const explicitModel = opts?.model?.trim();
    if (
      isProviderDisabled(disableOverrides, explicitProviderId) ||
      (explicitModel && isModelDisabled(disableOverrides, explicitProviderId, explicitModel))
    ) {
      log.warn('utility text route disabled in settings', {
        providerId: explicitProviderId,
        model: explicitModel ?? null,
      });
      return { ok: false, reason: 'no_candidate', attempts: [] };
    }
    return requestExplicitProviderText(prompt, {
      ...opts,
      providerId: explicitProviderId,
    });
  }

  // A caller that supplied an agent/model is asking for that task route. If
  // the catalog cannot resolve it, fail closed instead of leaking the prompt
  // into the unrelated XD utility fallback chain.
  if (opts?.agentKind && opts.model?.trim()) {
    log.warn('utility text selection has no routable provider', {
      agentKind: opts.agentKind,
      model: opts.model.trim(),
    });
    return { ok: false, reason: 'no_candidate', attempts: [] };
  }

  const chain = ports.captureAuxiliaryHealthObserver && !opts?.bypassAuxiliaryModelHealth && !opts?.pinnedProfileId
    ? getEffectiveAuxiliaryModelChain() : null;
  const observe = opts?.bypassAuxiliaryModelHealth ? undefined : ports.captureAuxiliaryHealthObserver?.(chain ?? undefined);
  const chainBefore = chain && stableSnapshot(chain);
  const routeGuards = chain ? new Map(chain.refs.map(ref => [ref, captureAuxiliaryRoutes([ref])])) : undefined;
  const claims: (() => void)[] = [];
  try {
    let cancelled = false;
    const result = await requestDefaultUtilityText(maker, prompt, opts, release => claims.push(release), () => { cancelled = true; });
    if (!cancelled && (chainBefore === null || chainBefore === stableSnapshot(getEffectiveAuxiliaryModelChain()))) {
      if (observe && !opts?.bypassAuxiliaryModelHealth && !opts?.signal?.aborted && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner) {
        try {
          observe(result, {
            sessionId: chain?.source === 'custom' ? opts?.sessionId : undefined,
            operation: auxiliaryNoticeOperation(opts?.source, opts?.automaticTitle),
            routeGuards,
          });
        } catch {
          log.warn('auxiliary model health observer failed');
        }
      }
    }
    return result;
  } finally {
    for (const release of claims) release();
  }
}

/** Execute one exact catalog route; failures never enter the default chain. */
async function requestExplicitUtilityText(
  prompt: string,
  opts: UtilityTextRequestOptions & { providerId: string },
): Promise<UtilityTextResult> {
  const providerId = opts.providerId.trim();
  const explicitModel = opts.model?.trim();
  if (!providerId) return { ok: false, reason: 'no_candidate', attempts: [] };

  const disableOverrides = readModelDisableOverrides();
  if (
    isProviderDisabled(disableOverrides, providerId) ||
    (explicitModel && isModelDisabled(disableOverrides, providerId, explicitModel))
  ) {
    log.warn('utility text route disabled in settings', {
      providerId,
      model: explicitModel ?? null,
    });
    return { ok: false, reason: 'no_candidate', attempts: [] };
  }
  return requestExplicitProviderText(prompt, {
    ...opts,
    providerId,
    ...(explicitModel === undefined ? {} : { model: explicitModel }),
  });
}

const DEDICATED_AUTO_REVIEW_MAX_TOKENS = 384;

function splitAutoReviewPrompt(prompt: string): { systemPrompt?: string; evidence: string } {
  // The reviewer escapes delimiters inside evidence. Keep Host rules on the native
  // system channel, and action/user strings on the user channel for every candidate.
  const boundary = prompt.indexOf('\n<review_input>\n');
  return {
    systemPrompt: boundary >= 0 ? prompt.slice(0, boundary) : undefined,
    evidence: boundary >= 0 ? prompt.slice(boundary + 1) : prompt,
  };
}

function captureAuxiliaryRoutes(refs: readonly string[]) {
  const snapshotRoute = (route: UtilityTextDispatchRoute): string => {
    const provider = getCatalog().providers.find((item) => item.id === route.providerId);
    return stableSnapshot({
      source: provider?.source,
      auth: provider?.auth,
      routing: provider?.routing[route.agentKind],
      advertised: provider?.models[route.agentKind]?.find(model => model.id === route.model)?.defaultEnabled,
      modelPresent: provider?.models[route.agentKind]?.some(model => model.id === route.model),
      disabled: isProviderModelRouteDisabled(route.providerId, route.model),
      // The existing revision survives delete/recreate and covers secret-only edits.
      credentialRevision: getProviderRouteCredentialRevision(route.providerId),
    });
  };
  const routes = refs.flatMap((ref) => {
    const parsed = parseAuxiliaryModelRef(ref);
    if (!parsed || (parsed.kind === 'catalog' && parsed.route.agentDeviceId)) return [];
    const route = auxiliaryRefDispatchRoute(parsed);
    return [{ route, snapshot: snapshotRoute(route) }];
  });
  return () => routes.every(({ route, snapshot }) =>
      !isProviderRouteMutationInProgress(route.providerId) && snapshotRoute(route) === snapshot,
    );
}

/** Capture explicit routing consent before the dedicated chain starts awaiting. */
function createCustomAutoReviewFallback(): AutoReviewAuxiliaryFallback | undefined {
  const chain = getEffectiveAuxiliaryModelChain();
  if (chain.source !== 'custom' || chain.refs.length === 0) return undefined;
  const ownerScopeKey = activeOwnerScopeKey();
  const chainSnapshot = stableSnapshot(chain);
  const routesCurrent = captureAuxiliaryRoutes(chain.refs);
  const stillCurrent = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === ownerScopeKey
    && stableSnapshot(getEffectiveAuxiliaryModelChain()) === chainSnapshot && routesCurrent();

  return async (prompt, opts) => {
    const { systemPrompt, evidence } = splitAutoReviewPrompt(prompt);
    const attempts: UtilityTextAttempt[] = [];
    for (const ref of chain.refs) {
      if (opts.signal?.aborted || !stillCurrent()) break;
      const parsed = parseAuxiliaryModelRef(ref);
      if (!parsed || (parsed.kind === 'catalog' && parsed.route.agentDeviceId)) continue;
      const route = auxiliaryRefDispatchRoute(parsed);
      const routing = getCatalog().providers.find((provider) => provider.id === route.providerId)
        ?.routing[route.agentKind];
      const failure = (reason: 'timeout' | 'request_failed'): UtilityTextResult => ({
        ok: false,
        reason: reason === 'timeout' ? 'timeout' : 'all_candidates_failed',
        attempts: [{
          providerId: route.providerId,
          model: route.model,
          transport: route.agentKind === 'codex' && routing?.wireProtocol !== 'openai-chat'
            ? 'codex-responses' : 'litellm-chat-completions',
          status: 'failed',
          reason,
        }],
      });
      let result: UtilityTextResult;
      try {
        // Normalize legacy profiles into exact catalog HTTP routes too. Never call
        // Agent.oneShot: approval must not start a development Agent or tool loop.
        result = await requestUtilityTextWithinTimeout(
          (signal) => metered(requestExplicitUtilityText)(evidence, {
            source: 'auto-review', sessionId: opts.sessionId,
            ...route,
            systemPrompt,
            maxTokens: DEDICATED_AUTO_REVIEW_MAX_TOKENS,
            timeoutMs: opts.timeoutMs,
            signal,
            reasoningEffort: 'low',
            // Use the auxiliary transport's short-output policy: the least thinking the
            // model allows (Chat / Messages try off first; Responses starts at the
            // lowest catalog effort). See utilityReasoningPlan.ts.
            disableReasoning: true,
            validateResponse: opts.validateResponse,
            beforeDispatch: async () => !signal.aborted && stillCurrent(),
          }),
          opts.timeoutMs,
          opts.signal,
          () => failure('timeout'),
        );
      } catch {
        // A credential/catalog failure must not bypass the next selected model.
        result = failure('request_failed');
      }
      if (opts.signal?.aborted || !stillCurrent()) break;
      if (result.ok) return result;
      attempts.push(...result.attempts);
    }
    return failedChainResult(attempts);
  };
}

/**
 * 执行一个专用 Auto-review 候选。
 *
 * Gateway 别名不属于用户模型目录，必须走这条受限入口绕过普通显式路由的目录
 * 校验；订阅候选反过来必须存在于实时目录，防止对账号不支持的模型盲发请求。
 */
async function requestDedicatedAutoReviewCandidateText(
  prompt: string,
  candidate: DedicatedAutoReviewCandidate,
  opts: { timeoutMs: number; signal?: AbortSignal; sessionId?: string },
): Promise<UtilityTextResult> {
  const { systemPrompt, evidence } = splitAutoReviewPrompt(prompt);
  const profile: UtilityModelProfile = {
    id: candidate.providerId,
    model: candidate.model,
    transport: candidate.transport,
    auth: candidate.providerId === 'xd' ? 'api-key' : 'codex',
    settingsTab: 'providers',
    missingCredentialMessage: 'The Auto-review provider is not authenticated.',
  };

  if (opts.signal?.aborted) return cancelledUtilityTextResult(profile);
  if (isProviderDisabled(readModelDisableOverrides(), candidate.providerId)) {
    return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'model_unavailable')] };
  }

  if (candidate.id === 'cindy-gateway') {
    if (!getAppCapabilities().canUseCindyGateway) {
      return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'not_authenticated')] };
    }
    const apiKey = readClaudeApiKey();
    const baseUrl = effectiveXdGatewayBaseUrl().trim();
    if (!apiKey) {
      return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'api_key_missing')] };
    }
    if (!baseUrl) {
      return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'endpoint_missing')] };
    }
    return executeCandidates([{
      providerId: candidate.providerId,
      model: candidate.model,
      transport: candidate.transport,
      profile,
      // The Gateway alias is not a catalog model: keep its fixed Chat request
      // with no reasoning fields and let the Gateway apply the alias policy.
      execute: (text, requestOpts) => requestProviderHttpText({
        targets: {
          'chat-completions': {
            endpoint: joinProxyPath(baseUrl, '/v1/chat/completions'),
            headers: { Authorization: `Bearer ${apiKey}` },
            model: candidate.model,
          },
        },
        steps: [{ wire: 'chat-completions', rung: { kind: 'omit' } }],
        prompt: text,
        systemPrompt,
        maxTokens: DEDICATED_AUTO_REVIEW_MAX_TOKENS,
        timeoutMs: requestOpts?.timeoutMs ?? opts.timeoutMs,
        signal: requestOpts?.signal ?? opts.signal,
        onUnauthorized: () => reportCindyGatewayKeyRejected(apiKey),
      }),
    }], evidence, [], {
      maxTokens: DEDICATED_AUTO_REVIEW_MAX_TOKENS,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    });
  }

  const provider = getCatalog().providers.find((item) => item.id === candidate.providerId);
  const configured = provider?.models[candidate.agentKind] ?? [];
  if (
    !provider
    || !provider.agents.includes(candidate.agentKind)
    || !provider.routing[candidate.agentKind]
  ) {
    return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'agent_unavailable')] };
  }
  if (!('catalogExempt' in candidate && candidate.catalogExempt) && !configured.some((model) => model.id === candidate.model)) {
    return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'model_unavailable')] };
  }
  if (isProviderModelRouteDisabled(candidate.providerId, candidate.model)) {
    return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'model_unavailable')] };
  }

  return requestBuiltinProviderText(evidence, {
    systemPrompt,
    provider,
    agentKind: candidate.agentKind,
    model: candidate.model,
    transport: candidate.transport,
    maxTokens: DEDICATED_AUTO_REVIEW_MAX_TOKENS,
    timeoutMs: opts.timeoutMs,
    reasoningEffort: candidate.reasoningEffort,
    signal: opts.signal,
  });
}

/** Older remote/mobile callers may omit providerId; a model unique to one
 * non-XD provider is still enough to preserve the selected route. */
function inferUniqueProviderId(agentKind: AgentKind | undefined, model: string | undefined): string | undefined {
  const normalizedModel = model?.trim();
  if (!agentKind || !normalizedModel) return undefined;
  // 停用的 (来源, 模型) 不参与推断:被推断出来也会在派发前被 fail closed,
  // 提前剔除让「另一家启用的来源」仍能保住所选路由。
  const disableOverrides = readModelDisableOverrides();
  const matches = getCatalog().providers.filter((provider) =>
    provider.agents.includes(agentKind)
    && !isProviderDisabled(disableOverrides, provider.id)
    && !isModelDisabled(disableOverrides, provider.id, normalizedModel)
    && (provider.models[agentKind] ?? []).some((candidate) => candidate.id === normalizedModel),
  );
  const nonXd = matches.filter((provider) => provider.id !== 'xd');
  if (nonXd.length === 1) return nonXd[0]?.id;
  return matches.length === 1 ? matches[0]?.id : undefined;
}

function auxiliaryRefDispatchRoute(parsed: ParsedAuxiliaryModelRef): UtilityTextDispatchRoute {
  if (parsed.kind === 'catalog') {
    return {
      providerId: parsed.route.providerId,
      agentKind: parsed.route.agentKind,
      model: parsed.route.model,
    };
  }
  const profile = getUtilityModelProfile(parsed.id);
  return {
    providerId: profile.transport === 'codex-responses' ? 'openai' : 'xd',
    agentKind: 'codex',
    model: profile.model,
  };
}

async function runDefaultProfileCandidates(
  prompt: string,
  candidates: UtilityTextCandidate[],
  attempts: UtilityTextAttempt[],
  opts?: UtilityTextRequestOptions,
): Promise<Extract<UtilityTextResult, { ok: true }> | null> {
  for (const candidate of candidates) {
    // 逐候选执行前按**当前** override 重查(PR #744 review 第二十一轮):前一个
    // 候选失败/超时可能耗时数十秒,期间本候选可能已被停用 —— 不再对其付费下单,
    // 记 model_unavailable 落到下一候选。
    if (isUtilityRouteDisabled(candidate.profile)) {
      attempts.push(skippedAttempt(candidate.profile, 'model_unavailable'));
      continue;
    }
    // 前一个 fallback 候选可能运行数十秒；在每个 XD 候选真正执行前重读
    // owner-scoped v5 deny，避免订阅状态/模型目录刚变化后继续向网关下单。
    if (isUtilityRoutePaymentRequired(candidate.profile)) {
      attempts.push(skippedAttempt(candidate.profile, 'model_unavailable'));
      continue;
    }
    // Profile candidates may spend time awaiting credential discovery before
    // they reach this loop (for example maker.getAgentAuthState for Codex).
    // Re-check the owning workflow immediately before invoking the candidate;
    // otherwise a profile route can bypass the catalog HTTP path's final
    // beforeDispatch fence and send the old owner's prompt after a switch.
    if (
      opts?.beforeDispatch
      && !(await opts.beforeDispatch({
        providerId: utilityRouteProviderIdFor(candidate.profile.transport, candidate.providerId),
        agentKind: 'codex',
        model: candidate.model,
      }))
    ) {
      log.warn('utility text profile candidate aborted before dispatch', {
        providerId: candidate.providerId,
        model: candidate.model,
      });
      return null;
    }
    // The first guard above only covers the time spent resolving the candidate.
    // Codex candidates can still await host startup inside `oneShot`, so pass a
    // second guard through to the actual dispatch and re-read the profile's
    // live disable state after any caller-owned async checks.
    const candidateOpts: UtilityTextRequestOptions = {
      ...(opts ?? {}),
      beforeDispatch: async (route) => {
        if (isUtilityRouteDisabled(candidate.profile)) return false;
        if (opts?.beforeDispatch && !(await opts.beforeDispatch(route))) return false;
        return !isUtilityRouteDisabled(candidate.profile);
      },
    };
    try {
      const text = (await executeMeteredCandidate(candidate, prompt, candidateOpts)).trim();
      validateUtilityResponse(text, opts);
      return {
        ok: true,
        text,
        providerId: candidate.providerId,
        model: candidate.model,
        transport: candidate.transport,
        ...(attempts.length ? { attempts } : {}),
      };
    } catch (error) {
      const failure = classifyExecutionFailure(error);
      attempts.push(failedAttempt(candidate, failure));
      log.warn('utility text candidate failed, trying next', {
        providerId: candidate.providerId,
        model: candidate.model,
        transport: candidate.transport,
        reason: failure.reason,
        httpStatus: failure.httpStatus,
      });
    }
  }
  return null;
}

function failedChainResult(attempts: UtilityTextAttempt[]): UtilityTextResult {
  const failed = attempts.filter((attempt) => attempt.status === 'failed');
  const reason = failed.length > 0
    ? aggregateFailureReason(failed)
    : attempts.length > 0
      ? 'no_candidate'
      : 'all_candidates_failed';
  log.warn('all utility text candidates failed', { reason, attempts: attempts.length });
  return { ok: false, reason, attempts };
}

function validateUtilityResponse(text: string, opts?: UtilityTextRequestOptions): void {
  if (!text) throw new UtilityTextExecutionError({ reason: 'empty_response' });
  if (opts?.validateResponse && !opts.validateResponse(text)) {
    throw new UtilityTextExecutionError({ reason: 'request_failed', outputRejected: true });
  }
}

async function requestDefaultUtilityText(
  maker: Maker,
  prompt: string,
  opts?: UtilityTextRequestOptions & { capability?: UtilityTextCapability },
  onClaim?: (release: () => void) => void,
  onCancelled?: () => void,
): Promise<UtilityTextResult> {
  // Default-chain resolution and credential discovery can both await. Capture
  // the owner before either starts so callers that do not provide their own
  // workflow guard still fail closed instead of dispatching into a new owner.
  const ownerScopeKey = activeOwnerScopeKey();
  // A fallback chain is a user-selected routing decision. If it changes while
  // an earlier candidate is awaiting credentials or failing, do not dispatch a
  // later candidate from the stale snapshot into the new configuration.
  const initialChain = opts?.pinnedProfileId
    ? null
    : getEffectiveAuxiliaryModelChain();
  const chainSnapshot = initialChain ? stableSnapshot(initialChain) : null;
  const callerBeforeDispatch = opts?.beforeDispatch;
  let callerCancelled = false;
  const requestSnapshotStillCurrent = (): boolean => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey) return false;
    return chainSnapshot === null
      || stableSnapshot(getEffectiveAuxiliaryModelChain()) === chainSnapshot;
  };
  const requestOpts: UtilityTextRequestOptions & { capability?: UtilityTextCapability } = {
    ...opts,
    beforeDispatch: async (route) => {
      if (callerCancelled || opts?.signal?.aborted || !requestSnapshotStillCurrent()) return false;
      if (callerBeforeDispatch && !(await callerBeforeDispatch(route))) {
        callerCancelled = true;
        onCancelled?.();
        return false;
      }
      // The caller guard may await account/database state. Re-check the
      // captured owner, session boundary, and chain after that await so a
      // concurrent account switch cannot turn a true result into permission
      // to dispatch the old owner's prompt.
      return requestSnapshotStillCurrent();
    },
    // Short auxiliary budgets cannot afford provider-default thinking. Callers
    // that need reasoning must pass disableReasoning: false.
    disableReasoning: opts?.disableReasoning ?? true,
  };
  const capability = opts?.capability ?? {
    transports: ['codex-responses', 'litellm-chat-completions'],
  };

  if (opts?.pinnedProfileId) {
    const { candidates, attempts } = await resolveUtilityTextCandidates(
      maker,
      capability,
      opts.pinnedProfileId,
    );
    if (candidates.length === 0) {
      return { ok: false, reason: 'no_candidate', attempts };
    }
    const success = await runDefaultProfileCandidates(prompt, candidates, attempts, requestOpts);
    return success ? { ...success, auxiliaryRef: opts.pinnedProfileId } : failedChainResult(attempts);
  }

  const chain = initialChain!;
  const attempts: UtilityTextAttempt[] = [];
  // Cancelled or superseded requests say nothing about whether the chain works.
  const settle = (result: UtilityTextResult): UtilityTextResult => {
    if (callerCancelled || opts?.signal?.aborted || !requestSnapshotStillCurrent()) return result;
    reportAuxiliaryChainOutcome?.(
      result.ok
        ? 'success'
        : result.attempts.some((attempt) => attempt.status === 'failed') ? 'failed' : 'no_candidate',
    );
    return result;
  };
  for (const ref of chain.refs) {
    const parsed = parseAuxiliaryModelRef(ref);
    if (!parsed || (parsed.kind === 'catalog' && parsed.route.agentDeviceId)) continue;
    if (
      requestOpts.beforeDispatch
      && !(await requestOpts.beforeDispatch(auxiliaryRefDispatchRoute(parsed)))
    ) {
      log.warn('utility text chain aborted before dispatch', { ref, source: chain.source });
      return failedChainResult(attempts);
    }
    const providerId = parsed.kind === 'profile' ? parsed.id : parsed.route.providerId;
    const model = parsed.kind === 'profile' ? getUtilityModelProfile(parsed.id).model : parsed.route.model;
    if (ports.isAuxiliaryModelTemporarilyUnavailable?.(providerId, model, ref, onClaim)) {
      const transport = parsed.kind === 'profile' ? getUtilityModelProfile(parsed.id).transport
        : parsed.route.agentKind === 'codex' ? 'codex-responses' : 'litellm-chat-completions';
      attempts.push({ providerId, model, transport, status: 'skipped', reason: 'model_unavailable', paused: true, auxiliaryRef: ref });
      continue;
    }
    let result: UtilityTextResult;
    if (parsed.kind === 'profile') {
      const resolved = await resolveUtilityTextCandidates(maker, capability, parsed.id);
      const success = await runDefaultProfileCandidates(prompt, resolved.candidates, resolved.attempts, requestOpts);
      result = success ?? failedChainResult(resolved.attempts);
    } else {
      result = await requestExplicitProviderText(prompt, { ...requestOpts, ...parsed.route });
    }
    for (const attempt of result.attempts ?? []) {
      attempt.auxiliaryRef = ref;
      attempts.push(attempt);
    }
    if (result.ok) return settle({ ...result, auxiliaryRef: ref, ...(attempts.length ? { attempts } : {}) });
  }
  return settle(failedChainResult(attempts));
}

function stableSnapshot(value: unknown): string {
  const normalize = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(normalize);
    if (entry && typeof entry === 'object') {
      return Object.keys(entry as Record<string, unknown>)
        .sort()
        .reduce<Record<string, unknown>>((result, key) => {
          result[key] = normalize((entry as Record<string, unknown>)[key]);
          return result;
        }, {});
    }
    return entry;
  };
  return JSON.stringify(normalize(value));
}

/**
 * Explicit task provider path. A selected custom provider is a single route,
 * not another entry in the XD fallback pool: a failed request must not leak
 * the prompt to a different gateway or credential.
 */
async function requestExplicitProviderText(
  prompt: string,
  opts: UtilityTextRequestOptions & { providerId: string },
): Promise<UtilityTextResult> {
  const provider = getCatalog().providers.find((item) => item.id === opts.providerId);
  const agentKind = opts.agentKind ?? inferProviderAgent(provider);
  const configuredModels = agentKind ? provider?.models[agentKind] ?? [] : [];
  const requestedModel = opts.model?.trim();
  // Model resolution is scoped to the selected agent. Never use provider.titleModel
  // here: that legacy field may belong to another runtime (for example Codex),
  // which would silently turn a Claude request into a Codex request.
  const model = requestedModel || configuredModels.find((item) =>
    isModelSelectableForNewRoute(item, { userProvider: provider?.source === 'user' }))?.id || '';
  const catalogModel = configuredModels.find((item) => item.id === model);
  // 预设身份随模型投影带出：从 OpenCode Go 预设创建后再改地址/复制连接时，运行时 id 与
  // URL 都可能对不上，补会话头仍要认得出来（见 opencode-go-session.ts 的三路识别）。
  const catalogPresetId = catalogModel?.catalogPresetId;
  const selectedRouting = provider && agentKind
    ? usesDirectTextRoute(provider)
      ? resolveDirectTextRoute(provider, agentKind, catalogModel)
      : provider.routing[agentKind]
    : undefined;
  const transport: UtilityModelTransport =
    selectedRouting?.wireProtocol === 'openai-responses'
      || (agentKind === 'codex' && selectedRouting?.wireProtocol === undefined)
      ? 'codex-responses'
      : 'litellm-chat-completions';

  if (!provider || !agentKind || !provider.agents.includes(agentKind)) {
    return {
      ok: false,
      reason: 'no_candidate',
      attempts: [{
        providerId: opts.providerId,
        model,
        transport,
        status: 'skipped',
        reason: 'agent_unavailable',
      }],
    };
  }
  if (isProviderRouteMutationInProgress(provider.id)) {
    return {
      ok: false,
      reason: 'all_candidates_failed',
      attempts: [{
        providerId: provider.id,
        model,
        transport,
        status: 'failed',
        reason: 'request_failed',
      }],
    };
  }
  if (!model) {
    return {
      ok: false,
      reason: 'no_candidate',
      attempts: [{
        providerId: provider.id,
        model: '',
        transport,
        status: 'skipped',
        reason: 'model_unavailable',
      }],
    };
  }
  if (requestedModel && !configuredModels.some((item) =>
    item.id === requestedModel
    && isModelSelectableForNewRoute(item, { userProvider: provider.source === 'user' }))) {
    return {
      ok: false,
      reason: 'no_candidate',
      attempts: [{
        providerId: provider.id,
        model: requestedModel,
        transport,
        status: 'skipped',
        reason: 'model_unavailable',
      }],
    };
  }

  // 自定义供应商目录钉同样钳制到模型声明的输出上限(与 builtin 分支同口径,
  // 见 requestBuiltinProviderText 开头)。Codex 2026-08-06。
  const routeSnapshot = stableSnapshot({
    routing: selectedRouting,
    configuredRouting: provider.routing[agentKind],
    modelRoute: catalogModel?.route,
    modelApi: catalogModel?.api ?? catalogModel?.piApi,
    auth: provider.auth,
    source: provider.source,
  });
  const routeStillCurrent = (): boolean => {
    if (isProviderRouteMutationInProgress(provider.id)) return false;
    if (isProviderModelRouteDisabled(provider.id, model)) return false;
    if (provider.id === 'xd' && isXdGatewayPaymentRequiredRoute(model, agentKind)) return false;
    const currentProvider = getCatalog().providers.find((item) => item.id === provider.id);
    if (!currentProvider || !currentProvider.agents.includes(agentKind)) return false;
    const currentModel = currentProvider.models[agentKind]?.find((item) => item.id === model);
    if (
      !currentModel ||
      !isModelSelectableForNewRoute(currentModel, { userProvider: currentProvider.source === 'user' })
    ) return false;
    return stableSnapshot({
      routing: usesDirectTextRoute(currentProvider)
        ? resolveDirectTextRoute(currentProvider, agentKind, currentModel)
        : currentProvider.routing[agentKind],
      configuredRouting: currentProvider.routing[agentKind],
      modelRoute: currentModel.route,
      modelApi: currentModel.api ?? currentModel.piApi,
      auth: currentProvider.auth,
      source: currentProvider.source,
    }) === routeSnapshot;
  };

  if (opts.maxTokens !== undefined && catalogModel?.maxOutput !== undefined) {
    opts = { ...opts, maxTokens: Math.min(opts.maxTokens, catalogModel.maxOutput) };
  }

  if (provider.id === 'xd' || providerCatalogId(provider) === 'anthropic' || isOpenAiSubscriptionProvider(provider) || providerCatalogId(provider) === 'xai') {
    return requestBuiltinProviderText(prompt, {
      provider,
      agentKind,
      model,
      transport,
      maxTokens: opts.maxTokens,
      timeoutMs: opts.timeoutMs,
      reasoningEffort: opts.reasoningEffort,
      disableReasoning: opts.disableReasoning,
      signal: opts.signal,
      systemPrompt: opts.systemPrompt,
      onText: opts.onText,
      responseInstructions: opts.responseInstructions,
      validateResponse: opts.validateResponse,
      beforeDispatch: opts.beforeDispatch,
      routeStillCurrent,
      nativeSubscriptionCli: opts.nativeSubscriptionCli,
      sessionId: opts.sessionId,
    });
  }

  const routing = selectedRouting;
  if (!routing || routing.disabled) {
    return {
      ok: false,
      reason: 'no_candidate',
      attempts: [{
        providerId: provider.id,
        model,
        transport,
        status: 'skipped',
        reason: 'endpoint_missing',
      }],
    };
  }
  if (
    routing?.authStrategy !== 'api-key-header'
    && routing?.authStrategy !== 'oauth-token'
    && routing?.authStrategy !== 'none'
  ) {
    return {
      ok: false,
      reason: 'no_candidate',
      attempts: [{ providerId: provider.id, model, transport, status: 'skipped', reason: 'not_authenticated' }],
    };
  }
  const authStrategy: 'api-key-header' | 'oauth-token' | 'none' = routing.authStrategy;
  if (!routing?.upstream || routing.wireProtocol === 'google-generative-ai') {
    return {
      ok: false,
      reason: 'no_candidate',
      attempts: [{ providerId: provider.id, model, transport, status: 'skipped', reason: 'endpoint_missing' }],
    };
  }
  const isOAuth = authStrategy === 'oauth-token';
  const wireProtocol = routing.wireProtocol;
  const noAuth = authStrategy === 'none';
  const oauthStorageId = storedCustomProviderId(provider.id);
  const loginGeneration = getGenericOAuthLoginGeneration(oauthStorageId);
  let credential: string | null;
  try {
    credential = isOAuth
      ? await readGenericOAuthAccessToken(oauthStorageId, provider.auth.oauth)
      : noAuth ? null : readCustomProviderKey(provider.id, agentKind);
  } catch {
    return { ok: false, reason: 'no_candidate', attempts: [{
      providerId: provider.id, model, transport, status: 'skipped', reason: 'not_authenticated',
    }] };
  }
  const hasLegacyHeaderCredential = (
    authStrategy === 'api-key-header'
    && Object.entries(routing.headerOverride ?? {}).some(([key, value]) => {
      const normalized = key.toLowerCase();
      return (
        (normalized === 'authorization' || normalized === 'x-api-key')
        && value.trim().length > 0
      );
    })
  );
  if (!noAuth && !credential && !hasLegacyHeaderCredential) {
    return {
      ok: false,
      reason: 'no_candidate',
      attempts: [{
        providerId: provider.id,
        model,
        transport,
        status: 'skipped',
        reason: isOAuth ? 'not_authenticated' : 'api_key_missing',
      }],
    };
  }

  const profile: UtilityModelProfile = {
    id: provider.id,
    model,
    transport,
    auth: 'api-key',
    settingsTab: 'providers',
    missingCredentialMessage: 'API key is required for the selected provider.',
  };
  const isOllama = isOllamaProviderRoute(provider.id, routing.upstream);
  const candidate: UtilityTextCandidate = {
    providerId: provider.id,
    model,
    transport,
    profile,
    execute: async (text, requestOpts) => {
      if (isManagedSidecarProviderId(provider.id)) {
        requestOpts?.signal?.throwIfAborted();
        await ensureManagedOllamaReadyForSession({ providerId: provider.id });
        requestOpts?.signal?.throwIfAborted();
      }
      return requestCustomProviderText({
        providerId: provider.id,
        agentKind,
        catalogModel,
        baseUrl: routing.upstream,
        requestPath: routing.requestPath,
        wireProtocol,
        isOllama,
        headers: withOpenCodeGoSessionHeader(routing.headerOverride, {
          providerId: provider.id,
          catalogPresetId,
          upstream: routing.upstream,
        }),
        credential: credential ?? '',
        authStrategy,
        model,
        prompt: text,
        maxTokens: requestOpts?.maxTokens,
        timeoutMs: requestOpts?.timeoutMs,
        reasoningEffort: requestOpts?.reasoningEffort,
        disableReasoning: requestOpts?.disableReasoning,
        signal: requestOpts?.signal,
        systemPrompt: requestOpts?.systemPrompt,
        onText: requestOpts?.onText,
        responseInstructions: requestOpts?.responseInstructions,
        beforeDispatch: async () => {
          if (requestOpts?.beforeDispatch && !(await requestOpts.beforeDispatch({
            providerId: provider.id, agentKind, model,
          }))) return false;
          return routeStillCurrent();
        },
        credentialStillCurrent: () => {
          if (noAuth) return true;
          if (isOAuth) {
            return getGenericOAuthLoginGeneration(oauthStorageId) === loginGeneration
              && readCachedGenericOAuthAccessToken(oauthStorageId, provider.auth.oauth) === credential;
          }
          return readCustomProviderKey(provider.id, agentKind) === credential;
        },
        routeStillCurrent,
      });
    },
  };
  return executeCandidates([candidate], prompt, [], opts);
}

function inferProviderAgent(provider: ReturnType<typeof getActiveCatalog>['providers'][number] | undefined): AgentKind | undefined {
  if (!provider) return undefined;
  if (provider.agents.includes('codex')) return 'codex';
  if (provider.agents.includes('claude-code')) return 'claude-code';
  if (provider.agents.includes('pi')) return 'pi';
  return undefined;
}

function isOllamaProviderRoute(providerId: string, upstream: string): boolean {
  const normalizedId = providerId.trim().toLowerCase();
  return providerId === MANAGED_OLLAMA_PROVIDER_ID
    || normalizedId === 'ollama'
    || normalizedId.includes('ollama')
    || /(?:127\.0\.0\.1|localhost):11434(?:\/|$)/i.test(upstream);
}

/** Matches the xAI bridge capability gate: coding/build variants reject `reasoning`. */
function supportsXaiReasoning(model: string): boolean {
  const normalized = model.replace(/^xai\//, '');
  return !(normalized.startsWith('grok-code') || normalized.startsWith('grok-build'));
}

function cancelledUtilityTextResult(profile: UtilityModelProfile): UtilityTextResult {
  return {
    ok: false,
    reason: 'timeout',
    attempts: [{
      providerId: profile.id,
      model: profile.model,
      transport: profile.transport,
      status: 'failed',
      reason: 'timeout',
    }],
  };
}

// 内置供应商的执行分支只认下面硬编码的 xd/anthropic/openai/xai 四家;钉档
// 清单侧(textOneshotPinOptions.isRoutableForOneshot)按同一集合过滤——新增
// 第五个聊天型内置供应商时两边一起动,否则清单会列出这里接不住的模型。
async function requestBuiltinProviderText(
  prompt: string,
  input: {
    provider: ReturnType<typeof getActiveCatalog>['providers'][number];
    agentKind: AgentKind;
    model: string;
    transport: UtilityModelTransport;
    maxTokens?: number;
    timeoutMs?: number;
    reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
    disableReasoning?: boolean;
    signal?: AbortSignal;
    systemPrompt?: string;
    onText?: (text: string) => void;
    responseInstructions?: string;
    validateResponse?: (text: string) => boolean;
    beforeDispatch?: (route: UtilityTextDispatchRoute) => Promise<boolean>;
    routeStillCurrent?: () => boolean;
    nativeSubscriptionCli?: boolean;
    sessionId?: string;
  },
): Promise<UtilityTextResult> {
  const profile: UtilityModelProfile = {
    id: input.provider.id,
    model: input.model,
    transport: input.transport,
    auth: input.provider.id === 'xd' ? 'api-key' : 'codex',
    settingsTab: 'providers',
    missingCredentialMessage: 'The selected provider is not authenticated.',
  };
  if (input.signal?.aborted) return cancelledUtilityTextResult(profile);
  const routing = input.provider.routing[input.agentKind];
  if (!routing) {
    return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'agent_unavailable')] };
  }
  // 内置供应商同样要尊重 routing.disabled:目录钉指向的 runtime 被停用后,
  // 不应再把 prompt 发过去(与自定义分支 430-431 同一判据,reason 同口径)。
  // Codex 2026-08-06。
  if (routing.disabled) {
    return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'endpoint_missing')] };
  }
  // XD catalog entries can lose entitlement after they are selected. Recheck
  // the owner-scoped payment snapshot before resolving credentials or creating
  // an HTTP candidate, matching the profile-chain guard above.
  if (input.provider.id === 'xd' && isXdGatewayPaymentRequiredRoute(input.model, input.agentKind)) {
    return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'model_unavailable')] };
  }

  // 插件显式传了 maxTokens 时,钳到该模型目录声明的输出上限(maxOutput),
  // 避免发送超过模型能力的值被 provider 拒绝。缺省(未传)不钳,走模型自然输出。
  const catalogModel = findProviderModel(input.provider, input.agentKind, input.model);
  if (input.maxTokens !== undefined && catalogModel?.maxOutput !== undefined) {
    input = { ...input, maxTokens: Math.min(input.maxTokens, catalogModel.maxOutput) };
  }

  if (input.provider.id === 'xd') {
    const apiKey = readClaudeApiKey();
    const baseUrl = effectiveXdGatewayBaseUrl().trim();
    if (!apiKey) return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'api_key_missing')] };
    if (!baseUrl) return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'endpoint_missing')] };
    // Cindy AI serves every model on all three request formats; send each model
    // in its native format so the Gateway does not have to translate reasoning
    // parameters, and fall back to Chat on parameter / format errors.
    const nativeWire: ProviderWire = catalogModel?.nativeApi === 'openai-responses'
      ? 'responses'
      : catalogModel?.nativeApi === 'anthropic-messages'
        ? 'anthropic-messages'
        : 'chat-completions';
    const authorization = { Authorization: `Bearer ${apiKey}` };
    return executeCandidates([{
      providerId: input.provider.id,
      model: input.model,
      transport: 'litellm-chat-completions',
      profile,
      execute: (text, requestOpts) => requestProviderHttpText({
        targets: {
          'chat-completions': {
            endpoint: joinProxyPath(baseUrl, '/v1/chat/completions'),
            headers: authorization,
            model: input.model,
          },
          responses: {
            endpoint: joinProxyPath(baseUrl, '/v1/responses'),
            headers: authorization,
            model: input.model,
          },
          'anthropic-messages': {
            endpoint: joinProxyPath(baseUrl, '/v1/messages'),
            headers: { ...authorization, 'anthropic-version': '2023-06-01' },
            model: toAnthropicApiModelId(input.model),
            // Chat sent no output limit when the caller set none; keep Messages'
            // required max_tokens within the model's own limit.
            ...(catalogModel?.maxOutput !== undefined ? { defaultMaxTokens: catalogModel.maxOutput } : {}),
          },
        },
        ...utilityRequestPlan({
          providerId: input.provider.id,
          agentKind: input.agentKind,
          model: input.model,
          catalogModel,
          wire: nativeWire,
          upstreamBase: baseUrl,
          chatFallback: true,
          disableReasoning: requestOpts?.disableReasoning ?? input.disableReasoning,
          reasoningEffort: requestOpts?.reasoningEffort ?? input.reasoningEffort,
        }),
        prompt: text,
        maxTokens: requestOpts?.maxTokens ?? input.maxTokens,
        timeoutMs: requestOpts?.timeoutMs ?? input.timeoutMs,
        signal: requestOpts?.signal ?? input.signal,
        systemPrompt: requestOpts?.systemPrompt,
        onText: requestOpts?.onText,
        responseInstructions: requestOpts?.responseInstructions,
        beforeDispatch: requestOpts?.beforeDispatch
          ? () => requestOpts.beforeDispatch!({
              providerId: input.provider.id,
              agentKind: input.agentKind,
              model: input.model,
            })
          : undefined,
        credentialStillCurrent: requestOpts?.beforeDispatch
          ? () => readClaudeApiKey() === apiKey && effectiveXdGatewayBaseUrl().trim() === baseUrl
          : undefined,
        routeStillCurrent: requestOpts?.beforeDispatch ? input.routeStillCurrent : undefined,
        onUnauthorized: () => reportCindyGatewayKeyRejected(apiKey),
      }),
    }], prompt, [], input);
  }

  if (providerCatalogId(input.provider) === 'anthropic') {
    // Claude 订阅只供内置 Claude Code CLI 用它自己的登录发起请求;Cindy 进程不持有也不借用
    // 这份凭证,辅助模型 / 标题等直连调用不走它(调用方按候选链回落到其它来源)。
    // 显式选择了该路由且明确允许走 CLI 的调用方(伙伴语音通话),由 CLI 无工具、无状态地
    // 作答;凭证仍只在 CLI 内部。
    const requestNative = ports.requestNativeSubscriptionText;
    if (!input.nativeSubscriptionCli || input.agentKind !== 'claude-code' || !requestNative) {
      return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'not_authenticated')] };
    }
    return executeCandidates([{
      providerId: input.provider.id,
      model: input.model,
      transport: input.transport,
      profile,
      execute: async (text, requestOpts) => {
        const guard = requestOpts?.beforeDispatch;
        const routeCurrent = () => input.routeStillCurrent?.() ?? true;
        // The caller's own route read (a voice call rereads the companion's provider/model).
        const callerRouteCurrent = async () => !guard || await guard({
          providerId: input.provider.id,
          agentKind: input.agentKind,
          model: input.model,
        });
        const stream = fenceStreamedText(requestOpts?.onText, requestOpts?.signal ?? input.signal, routeCurrent);
        let reply: string;
        try {
          reply = await requestNative({
            prompt: text,
            providerId: input.provider.id,
            model: input.model,
            sessionId: input.sessionId,
            systemPrompt: requestOpts?.systemPrompt,
            timeoutMs: requestOpts?.timeoutMs ?? input.timeoutMs,
            signal: stream.signal,
            disableReasoning: requestOpts?.disableReasoning ?? input.disableReasoning,
            onText: stream.onText,
            beforeDispatch: async () => routeCurrent() && await callerRouteCurrent() && routeCurrent(),
            // Runs inside the metered context: keeps the caller's source and task.
            onUsage: ({ model, ...tokens }) => recordUsage(tokens, NATIVE_SUBSCRIPTION_CLI_TRANSPORT, input.model, model),
          });
        } catch (error) {
          if (stream.stale()) throw new UtilityTextExecutionError({ reason: 'request_failed' });
          throw error;
        }
        // Like the HTTP path: a complete reply cannot outlive the route that sent it,
        // whether the catalog route (provider disabled, reconfigured or its model
        // removed) or the caller's route (another provider or model selected).
        if (stream.stale() || !routeCurrent() || !(await callerRouteCurrent()) || !routeCurrent()) {
          throw new UtilityTextExecutionError({ reason: 'request_failed' });
        }
        return reply;
      },
    }], prompt, [], input);
  }

  if (isOpenAiSubscriptionProvider(input.provider)) {
    return requestUtilityTextWithinTimeout(async (signal) => {
      let lease: Awaited<ReturnType<NonNullable<OneShotCandidatesPorts['acquireSubscriptionAccount']>>> = null;
      try {
        let creds: Awaited<ReturnType<typeof getChatgptBridgeAuth>>;
        let credentialStillCurrent: (() => boolean) | undefined;
        try {
          lease = await ports.acquireSubscriptionAccount?.(
            input.provider.id, catalogModel ? input.model.replace(/^chatgpt\//, '').replace(/\[1m\]$/, '') : undefined,
            [], false, { resuming: false },
          ) ?? null;
          if (signal.aborted) return cancelledUtilityTextResult(profile);
          if (lease) {
            lease.assertDispatchable();
            lease.running(true);
          }
          if (input.beforeDispatch || lease) {
            // Created pools keep their source id in selection/results. The bridge's
            // native provider is OpenAI; the lease supplies this pool's exact account.
            const auth = await getChatgptBridgeAuthForDispatch(
              lease && input.provider.subscriptionPool === 'openai' ? 'openai' : input.provider.id,
              lease?.account,
            );
            creds = auth;
            credentialStillCurrent = () => {
              try { lease?.assertDispatchable(); return auth.canDispatch(); }
              catch { return false; }
            };
          } else {
            creds = await (input.provider.id === 'openai' ? getChatgptBridgeAuth() : getChatgptBridgeAuth(input.provider.id));
          }
        } catch {
          return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'not_authenticated')] };
        }
        if (signal.aborted) return cancelledUtilityTextResult(profile);
        if (!creds.accountId) {
          return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'not_authenticated')] };
        }
        const accountId = creds.accountId;
        const result = await executeCandidates([{
          providerId: input.provider.id,
          model: input.model,
          transport: 'codex-responses',
          profile,
          execute: (text, requestOpts) => requestProviderHttpText({
            targets: {
              responses: {
                endpoint: joinProxyPath(routing.upstream, '/responses'),
                headers: {
                  Authorization: `Bearer ${creds.accessToken}`,
                  'chatgpt-account-id': accountId,
                  'OpenAI-Beta': 'responses=experimental',
                  originator: 'codex_cli_rs',
                  session_id: randomUUID(),
                  accept: 'text/event-stream',
                },
                // ChatGPT only accepts the bare official model id: drop the bridge prefix
                // and the `[1m]` context-profile suffix, matching the conversation path
                // (maker-host/anthropic-responses-bridge-host.ts withOpenaiContextProfileModel).
                model: input.model.replace(/^chatgpt\//, '').replace(/\[1m\]$/, ''),
              },
            },
            ...utilityRequestPlan({
              providerId: input.provider.id,
              agentKind: input.agentKind,
              model: input.model.replace(/^chatgpt\//, ''),
              catalogModel,
              wire: 'responses',
              upstreamBase: routing.upstream,
              disableReasoning: requestOpts?.disableReasoning ?? input.disableReasoning,
              reasoningEffort: requestOpts?.reasoningEffort ?? input.reasoningEffort,
            }),
            prompt: text,
            maxTokens: requestOpts?.maxTokens ?? input.maxTokens,
            timeoutMs: requestOpts?.timeoutMs ?? input.timeoutMs,
            // ChatGPT's private Codex Responses endpoint rejects this public API
            // parameter with HTTP 400. The Auto reviewer enforces its own compact
            // output ceiling after the response instead.
            supportsMaxOutputTokens: false,
            signal,
            systemPrompt: requestOpts?.systemPrompt,
            onText: requestOpts?.onText,
            responseInstructions: requestOpts?.responseInstructions,
            beforeDispatch: requestOpts?.beforeDispatch
              ? () => requestOpts.beforeDispatch!({
                  providerId: input.provider.id,
                  agentKind: input.agentKind,
                  model: input.model,
                })
              : undefined,
            credentialStillCurrent,
            routeStillCurrent: requestOpts?.beforeDispatch ? input.routeStillCurrent : undefined,
          }),
        }], prompt, [], { ...input, signal });
        if (lease && !result.ok && !signal.aborted) {
          const failure = result.attempts.find(attempt => attempt.httpStatus !== undefined);
          if (failure) lease.observeFailure({ errorStatus: failure.httpStatus }, input.model, 'run');
        }
        return result;
      } finally {
        lease?.release();
      }
    }, input.timeoutMs ?? 90_000, input.signal, () => cancelledUtilityTextResult(profile));
  }

  if (providerCatalogId(input.provider) === 'xai') {
    const credentialGeneration = input.beforeDispatch
      ? getGrokOAuthCredentialGeneration(input.provider.id) : undefined;
    let accessToken: string;
    try {
      accessToken = await (input.provider.id === 'xai' ? getGrokAccessToken() : getGrokAccessToken(input.provider.id));
    } catch {
      return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'not_authenticated')] };
    }
    if (input.signal?.aborted) return cancelledUtilityTextResult(profile);
    return executeCandidates([{
      providerId: input.provider.id,
      model: input.model,
      transport: 'codex-responses',
      profile,
      execute: (text, requestOpts) => requestProviderHttpText({
        targets: {
          responses: {
            endpoint: joinProxyPath(routing.upstream, '/responses'),
            headers: { Authorization: `Bearer ${accessToken}` },
            model: input.model.replace(/^xai\//, ''),
          },
        },
        ...utilityRequestPlan({
          providerId: input.provider.id,
          agentKind: input.agentKind,
          model: input.model.replace(/^xai\//, ''),
          catalogModel,
          wire: 'responses',
          upstreamBase: routing.upstream,
          disableReasoning: requestOpts?.disableReasoning ?? input.disableReasoning,
          reasoningEffort: requestOpts?.reasoningEffort ?? input.reasoningEffort,
          supportsReasoning: supportsXaiReasoning(input.model),
        }),
        prompt: text,
        maxTokens: requestOpts?.maxTokens ?? input.maxTokens,
        timeoutMs: requestOpts?.timeoutMs ?? input.timeoutMs,
        signal: requestOpts?.signal ?? input.signal,
        systemPrompt: requestOpts?.systemPrompt,
        onText: requestOpts?.onText,
        responseInstructions: requestOpts?.responseInstructions,
        beforeDispatch: requestOpts?.beforeDispatch
          ? () => requestOpts.beforeDispatch!({
              providerId: input.provider.id,
              agentKind: input.agentKind,
              model: input.model,
            })
          : undefined,
        credentialStillCurrent: requestOpts?.beforeDispatch
          ? async () => {
              if (getGrokOAuthCredentialGeneration(input.provider.id) !== credentialGeneration) return false;
              try {
                await (input.provider.id === 'xai' ? getGrokAccessToken() : getGrokAccessToken(input.provider.id));
                // Token refresh stays within the same login. Logout/reconnect must
                // invalidate the request even when a cached token is unchanged.
                return getGrokOAuthCredentialGeneration(input.provider.id) === credentialGeneration;
              } catch {
                return false;
              }
            }
          : undefined,
        routeStillCurrent: requestOpts?.beforeDispatch ? input.routeStillCurrent : undefined,
      }),
    }], prompt, [], input);
  }

  return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'agent_unavailable')] };
}

function executeMeteredCandidate(candidate: UtilityTextCandidate, prompt: string, opts?: UtilityTextRequestOptions) {
  const current = usageContext.getStore();
  if (!current) return candidate.execute(prompt, opts);
  return usageContext.run({ ...current, route: { ...current.route, providerId: candidate.routeProviderId ?? candidate.providerId, model: candidate.model } }, () => candidate.execute(prompt, { ...opts, source: current.route.source, sessionId: current.route.sessionId }));
}

async function executeCandidates(
  candidates: UtilityTextCandidate[],
  prompt: string,
  attempts: UtilityTextAttempt[],
  opts?: UtilityTextRequestOptions,
): Promise<UtilityTextResult> {
  for (const candidate of candidates) {
      // 逐候选执行前按**当前** override 重查(PR #744 review 第二十一轮):前一个
      // 候选失败/超时可能耗时数十秒,期间本候选可能已被停用 —— 不再对其付费下单,
      // 记 model_unavailable 落到下一候选。
      // 本函数只服务显式来源路径(custom / builtin),candidate.providerId 就是目录
      // 供应商 id —— 直接按 (来源, 模型) 查 override,不做 transport 推断:显式
      // anthropic/custom 走 litellm wire、xai 走 responses wire,按 transport 推断
      // 会查到 xd/openai 的 override 上(PR #744 review 第二十二轮)。
      if (isProviderModelRouteDisabled(candidate.providerId, candidate.model)) {
        attempts.push(skippedAttempt(candidate.profile, 'model_unavailable'));
        continue;
      }
    try {
      const text = (await executeMeteredCandidate(candidate, prompt, opts)).trim();
      validateUtilityResponse(text, opts);
      log.info('explicit utility text provider succeeded', {
        providerId: candidate.providerId,
        model: candidate.model,
        transport: candidate.transport,
      });
      return {
        ok: true,
        text,
        providerId: candidate.providerId,
        model: candidate.model,
        transport: candidate.transport,
        attempts: attempts.length > 0 ? attempts : undefined,
      };
    } catch (error) {
      const failure = classifyExecutionFailure(error);
      attempts.push(failedAttempt(candidate, failure));
      log.warn('explicit utility text provider failed', {
        providerId: candidate.providerId,
        model: candidate.model,
        transport: candidate.transport,
        // The wire actually used; `transport` above is the coarse shared label.
        wire: error instanceof UtilityTextExecutionError ? error.wire : undefined,
        reason: failure.reason,
        httpStatus: failure.httpStatus,
      });
    }
  }
  const reason = aggregateFailureReason(attempts.filter((attempt) => attempt.status === 'failed'));
  return { ok: false, reason, attempts };
}

async function resolveCodexCandidate(
  maker: Maker,
  profile: UtilityModelProfile,
): Promise<UtilityTextCandidateResolution> {
  const agentKind: AgentKind = 'codex';
  if (!maker.listAvailableAgents().includes(agentKind)) {
    log.debug('utility text candidate skipped: codex agent unavailable', { providerId: profile.id });
    return { attempt: skippedAttempt(profile, 'agent_unavailable') };
  }
  try {
    const auth = await maker.getAgentAuthState(agentKind);
    if (!auth.authenticated) {
      log.debug('utility text candidate skipped: codex not authenticated', {
      providerId: profile.id,
        reason: auth.errorReason,
      });
      return { attempt: skippedAttempt(profile, 'not_authenticated') };
    }
  } catch (error) {
    log.debug('utility text candidate skipped: codex auth probe failed', {
      providerId: profile.id,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return { attempt: skippedAttempt(profile, 'auth_probe_failed') };
  }
  return {
    candidate: {
      routeProviderId: utilityProfileRouteProviderId(profile),
      providerId: profile.id,
      model: profile.model,
      transport: profile.transport,
      profile,
      execute: (prompt, opts) => maker.oneShot(agentKind, prompt, {
        source: opts?.source,
        sessionId: opts?.sessionId,
        providerId: utilityProfileRouteProviderId(profile),
        model: profile.model,
        maxTokens: opts?.maxTokens,
        timeoutMs: opts?.timeoutMs,
        signal: opts?.signal,
        systemPrompt: opts?.systemPrompt,
        responseInstructions: opts?.responseInstructions,
        beforeDispatch: opts?.beforeDispatch
          ? () => opts.beforeDispatch!({
            providerId: utilityProfileRouteProviderId(profile),
            agentKind,
            model: profile.model,
          })
          : undefined,
      }),
    },
  };
}

function resolveLiteLlmCandidate(profile: UtilityModelProfile): UtilityTextCandidateResolution {
  const apiKey = readClaudeApiKey();
  const baseUrl = claudeUpstreamEndpoint().trim();
  if (!apiKey || !baseUrl) {
    log.debug('utility text candidate skipped: LiteLLM credentials missing', {
      providerId: profile.id,
      apiKeyPresent: Boolean(apiKey),
      baseUrlPresent: Boolean(baseUrl),
    });
    return { attempt: skippedAttempt(profile, !apiKey ? 'api_key_missing' : 'endpoint_missing') };
  }
  return {
    candidate: {
      routeProviderId: utilityProfileRouteProviderId(profile),
      providerId: profile.id,
      model: profile.model,
      transport: profile.transport,
      profile,
      execute: (prompt, opts) => requestLiteLlmText({
        apiKey,
        baseUrl,
        model: profile.model,
        prompt,
        maxTokens: opts?.maxTokens,
        timeoutMs: opts?.timeoutMs,
        reasoningEffort: opts?.reasoningEffort,
        disableReasoning: opts?.disableReasoning,
        signal: opts?.signal,
        systemPrompt: opts?.systemPrompt,
        onText: opts?.onText,
        responseInstructions: opts?.responseInstructions,
        beforeDispatch: opts?.beforeDispatch
          ? () => opts.beforeDispatch!({
            providerId: utilityProfileRouteProviderId(profile),
            agentKind: 'codex',
            model: profile.model,
          })
          : undefined,
        routeStillAllowed: () => !isUtilityRoutePaymentRequired(profile),
      }),
    },
  };
}

async function requestLiteLlmText(input: {
  apiKey: string;
  baseUrl: string;
  model: string;
  prompt: string;
  maxTokens?: number;
  timeoutMs?: number;
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
  disableReasoning?: boolean;
  signal?: AbortSignal;
  systemPrompt?: string;
  onText?: (text: string) => void;
  responseInstructions?: string;
  /** Async final dispatch fence, including owner/settings checks. */
  beforeDispatch?: () => Promise<boolean>;
  /** Synchronous owner entitlement fence immediately before the HTTP request. */
  routeStillAllowed?: () => boolean;
}): Promise<string> {
  const controller = new AbortController();
  const timeoutMs = input.timeoutMs ?? 20_000;
  const abortFromParent = () => controller.abort();
  if (input.signal?.aborted) abortFromParent();
  else input.signal?.addEventListener('abort', abortFromParent, { once: true });
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const instructions = [input.systemPrompt, input.responseInstructions]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .join('\n');
    let maxTokens = input.maxTokens;
    const send = async () => {
      if (input.beforeDispatch && !(await input.beforeDispatch())) {
        throw new UtilityTextExecutionError({ reason: 'request_failed' });
      }
      if (input.routeStillAllowed && !input.routeStillAllowed()) {
        throw new UtilityTextExecutionError({ reason: 'request_failed' });
      }
      return undiciFetch(joinProxyPath(input.baseUrl, '/v1/chat/completions'), {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${input.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: input.model,
          ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
          ...(input.disableReasoning
            ? { thinking: { type: 'disabled' } }
            : input.reasoningEffort
              ? { reasoning_effort: input.reasoningEffort }
              : {}),
          messages: [
            ...(instructions
              ? [{
                  role: 'system',
                  content: instructions,
                }]
              : []),
            { role: 'user', content: input.prompt },
          ],
        }),
      });
    };
    const response = await send();
    if (!response.ok) {
      // This path always carries the Cindy AI key to the Cindy gateway.
      if (response.status === 401) reportCindyGatewayKeyRejected(input.apiKey);
      const metadata = await observeRejectedResponse(response, 'chat-completions', input.model, [input.apiKey], [input.prompt, instructions]);
      throw new UtilityTextExecutionError(metadata);
    }
    const readBody = async (reply: typeof response) => {
      const parsed = await reply.json() as ChatCompletionBody;
      const failed = parsed && 'error' in parsed && parsed.error != null;
      const failure = failed ? checkProviderEnvelope(JSON.stringify({ error: parsed.error, message: parsed.message, code: parsed.code }),
        reply.status, [input.apiKey], [input.prompt, instructions]) : undefined;
      await recordUsage(parseAuxiliaryTokens(parsed, 'chat-completions'), 'chat-completions', input.model,
        typeof parsed?.model === 'string' ? parsed.model : undefined, failed);
      if (failure) throw failure;
      return parsed;
    };
    let parsed = await readBody(response);
    let text = chatCompletionChoicesText(parsed);
    const retryBudget = !text && maxTokens !== undefined
      && outputBudgetExhausted('chat-completions', parsed)
      ? reasoningRetryBudget(parsed, maxTokens)
      : 0;
    if (retryBudget > 0) {
      maxTokens = retryBudget;
      log.warn('utility text reasoning burned the output budget, retrying larger', {
        model: input.model,
        from: input.maxTokens,
        to: retryBudget,
      });
      const budgeted = await send();
      if (budgeted.ok) {
        parsed = await readBody(budgeted);
        text = chatCompletionChoicesText(parsed);
      } else {
        if (budgeted.status === 401) reportCindyGatewayKeyRejected(input.apiKey);
        const metadata = await observeRejectedResponse(budgeted, 'chat-completions', input.model, [input.apiKey], [input.prompt, instructions]);
        throw new UtilityTextExecutionError(metadata);
      }
    }
    if (!text) {
      log.warn('utility text chat-completions empty content', chatCompletionEmptyFingerprint(parsed));
      throw new UtilityTextExecutionError({ reason: 'empty_response' });
    }
    return text;
  } catch (error) {
    if (error instanceof UtilityTextExecutionError) throw error;
    if (error instanceof Error && error.name === 'AbortError') {
      throw new UtilityTextExecutionError({ reason: 'timeout' });
    }
    throw new UtilityTextExecutionError({ reason: 'request_failed' });
  } finally {
    clearTimeout(timeout);
    input.signal?.removeEventListener('abort', abortFromParent);
  }
}

type ProviderWire = 'chat-completions' | 'anthropic-messages' | 'responses';

/** Look up runtime-specific metadata without borrowing another agent's model. */
function findProviderModel(
  provider: ReturnType<typeof getActiveCatalog>['providers'][number],
  agentKind: AgentKind,
  model: string,
) {
  return (provider.models[agentKind] ?? []).find((candidate) => candidate.id === model);
}

/**
 * Append an API path to a configured absolute URL while keeping its query
 * parameters in the URL query component. String concatenation would turn a
 * valid `...?tenant=foo` base into a path such as `...?tenant=foo/messages`.
 */
function appendProviderPath(baseUrl: string, suffix: string): string {
  const url = new URL(baseUrl);
  const basePath = url.pathname.replace(/\/+$/, '');
  const normalizedSuffix = `/${suffix.replace(/^\/+|\/+$/g, '')}`;
  const lowerBasePath = basePath.toLowerCase();
  const lowerSuffix = normalizedSuffix.toLowerCase();
  if (lowerBasePath === lowerSuffix || lowerBasePath.endsWith(lowerSuffix)) {
    url.pathname = basePath || normalizedSuffix;
  } else {
    url.pathname = `${basePath}${normalizedSuffix}`;
  }
  // Fragments are client-side only and must not be sent as part of an API URL.
  url.hash = '';
  return url.toString();
}

/**
 * catalog model id → 内置 Anthropic `/v1/messages` 直连请求体的 API model id。
 *
 * `[1m]` 是 Claude Code SDK 的 beta 通道后缀(由 toSdkModelString 按目录
 * contextWindow 追加),不是 Anthropic API 模型名;直连 Messages API 时携带它
 * 会被上游以 404 not_found 拒绝,进而让 Auto-review 持续 fail-closed(#2429)。
 * 该转换仅用于内置 anthropic 直连分支——不对自定义供应商做全局字符串剥离,
 * 部分兼容网关可能把 `[1m]` 作为自己的路由 id。
 */
function toAnthropicApiModelId(model: string): string {
  return model.endsWith('[1m]') ? model.slice(0, -'[1m]'.length) : model;
}

/** Claude providers may configure either the host root or an existing `/v1` base. */
function joinAnthropicMessagesPath(baseUrl: string): string {
  const url = new URL(baseUrl);
  const basePath = url.pathname.replace(/\/+$/, '');
  const lowerBasePath = basePath.toLowerCase();
  if (lowerBasePath.endsWith('/v1/messages')) {
    url.pathname = basePath || '/v1/messages';
  } else {
    const suffix = /\/v1$/i.test(basePath) ? '/messages' : '/v1/messages';
    url.pathname = `${basePath}${suffix}` || '/v1/messages';
  }
  url.hash = '';
  return url.toString();
}

/** Endpoint, headers and model id for one request format of the selected route. */
type ProviderWireTarget = {
  endpoint: string;
  headers?: Record<string, string>;
  model: string;
  /** Messages requires max_tokens; the model's declared output limit when the caller sets none. */
  defaultMaxTokens?: number;
};

/** OpenAI Responses rejects `max_output_tokens` below this value. */
const RESPONSES_MIN_OUTPUT_TOKENS = 16;

/**
 * Execute one provider-native request plan and classify failures without
 * retaining arbitrary upstream response bodies. Each plan step picks the wire
 * (request shape and response parser) and the reasoning parameters; only
 * parameter-class rejections advance the plan (see utilityReasoningPlan.ts).
 * Callers remain responsible for provider fallback semantics.
 */
async function requestProviderHttpText(input: {
  targets: Partial<Record<ProviderWire, ProviderWireTarget>>;
  steps: readonly UtilityRequestStep[];
  /** Remembers the step that succeeded for this route; omitted when there is no choice. */
  memoryKey?: string;
  /**
   * model-compat route facts for Chat / Responses bodies. `chatOffViaCompat`
   * means the vendor profile has its own spelling for "thinking off".
   */
  compat?: { harness: CompatibilityHarness; upstreamBase: string; chatOffViaCompat: boolean };
  prompt: string;
  maxTokens?: number;
  timeoutMs?: number;
  /** Ollama's OpenAI-compatible chat wire uses `reasoning_effort: "none"` to disable thinking. */
  isOllama?: boolean;
  /** Some private Responses-compatible endpoints reject max_output_tokens. */
  supportsMaxOutputTokens?: boolean;
  /** Owning workflow cancellation; linked with the candidate timeout below. */
  signal?: AbortSignal;
  /** Provider-native system text, never concatenated with untrusted reference data. */
  systemPrompt?: string;
  onText?: (text: string) => void;
  /** Additional output-shape instructions. */
  responseInstructions?: string;
  /** Session/owner/config guard, evaluated immediately before each HTTP dispatch. */
  beforeDispatch?: () => Promise<boolean>;
  /** Re-read the credential captured by the request closure after the async guard. */
  credentialStillCurrent?: () => boolean | Promise<boolean>;
  /** Synchronous catalog/override snapshot guard. */
  routeStillCurrent?: () => boolean;
  /**
   * Called when a response is HTTP 401. Only the Cindy AI (xd) gateway branches
   * pass it, so a stale Cindy AI key can be re-synced; other providers keep plain 401s.
   */
  onUnauthorized?: () => void;
}): Promise<string> {
  const controller = new AbortController();
  const timeoutMs = input.timeoutMs ?? 90_000;
  const abortFromParent = () => controller.abort();
  if (input.signal?.aborted) abortFromParent();
  else input.signal?.addEventListener('abort', abortFromParent, { once: true });
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let currentWire: ProviderWire | undefined;
  try {
    const instructions = [input.systemPrompt, input.responseInstructions]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .join('\n');
    const targetFor = (step: UtilityRequestStep): ProviderWireTarget => {
      const target = input.targets[step.wire];
      if (!target) throw new UtilityTextExecutionError({ reason: 'request_failed' });
      return target;
    };
    const secretsFor = (step: UtilityRequestStep) => Object.entries(targetFor(step).headers ?? {})
        .filter(([name]) => !['content-type', 'accept', 'user-agent', 'anthropic-version', 'openai-beta'].includes(name.toLowerCase()))
        .flatMap(([, value]) => [value, value.replace(/^[A-Za-z][A-Za-z0-9._-]*\s+/, '')]);
    const rejected = (response: Awaited<ReturnType<typeof undiciFetch>>, step: UtilityRequestStep) =>
      observeRejectedResponse(response, step.wire, targetFor(step).model, secretsFor(step), [input.prompt, instructions]);
    const read = (response: Awaited<ReturnType<typeof undiciFetch>>, step: UtilityRequestStep) =>
      observedStream(response, step.wire, targetFor(step).model, raw => checkProviderEnvelope(raw, response.status, secretsFor(step), [input.prompt, instructions]), input.onText);
    const buildBody = (step: UtilityRequestStep, raisedBudget?: number): Record<string, unknown> => {
      const { model, defaultMaxTokens } = targetFor(step);
      const minimal = step.minimalBody === true;
      const rung = step.rung;
      const effort = rung.kind === 'effort' ? rung.effort : undefined;
      const maxTokens = raisedBudget ?? (minimal ? undefined : input.maxTokens);
      if (step.wire === 'anthropic-messages') {
        return {
          model,
          // Anthropic API 协议必填 max_tokens。缺省由调用方以模型目录声明的
          // maxOutput 兜底(模型自身输出能力);81920 只是模型不在目录时的最后
          // 回退,不是宿主承诺的输出上限。
          max_tokens: maxTokens ?? defaultMaxTokens ?? 81_920,
          ...(instructions ? { system: instructions } : {}),
          ...(rung.kind === 'off' ? { thinking: { type: 'disabled' } } : {}),
          ...(effort ? { output_config: { effort } } : {}),
          ...(input.onText ? { stream: true } : {}),
          messages: [{ role: 'user', content: input.prompt }],
        };
      }
      const chatOffViaCompat = step.wire === 'chat-completions'
        && rung.kind === 'off'
        && input.isOllama !== true
        && input.compat?.chatOffViaCompat === true;
      const body: Record<string, unknown> = step.wire === 'responses'
        ? {
          model,
          input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: input.prompt }] }],
          ...(instructions ? { instructions } : {}),
          ...(!minimal ? { store: false, stream: true } : {}),
          ...(maxTokens !== undefined && input.supportsMaxOutputTokens !== false
            ? { max_output_tokens: Math.max(maxTokens, RESPONSES_MIN_OUTPUT_TOKENS) }
            : {}),
          // Responses has no reasoning "off" value; the plan never asks for one here.
          ...(effort ? { reasoning: { effort } } : {}),
        }
        : {
          model,
          ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
          // Keep both off signals: OpenAI-compatible gateways honour one or the
          // other, and Cindy AI's chat-native models have always received this pair.
          // A vendor profile with its own "off" spelling gets only `none` and lets
          // model-compat write the vendor fields, so no generic `thinking` rides along.
          ...(rung.kind === 'off'
            ? input.isOllama === true || chatOffViaCompat
              ? { reasoning_effort: 'none' }
              : { thinking: { type: 'disabled' }, reasoning_effort: 'minimal' }
            : {}),
          ...(effort ? { reasoning_effort: effort } : {}),
          ...(input.onText ? { stream: true, ...(!minimal ? { stream_options: { include_usage: true } } : {}) } : {}),
          messages: [
            ...(instructions ? [{ role: 'system', content: instructions }] : []),
            { role: 'user', content: input.prompt },
          ],
        };
      // The minimal body exists to drop fields an endpoint rejected; vendor
      // normalisation could add some back (for example `store`). Without a
      // vendor "off" spelling, the off pair is sent as is: effort mapping would
      // read `minimal` as a request for some thinking (low / budget / enabled).
      if (minimal || !input.compat) return body;
      if (step.wire === 'chat-completions' && rung.kind === 'off' && !chatOffViaCompat) return body;
      const normalized = normalizeProviderRequest(body, {
        harness: input.compat.harness,
        protocol: step.wire === 'responses' ? 'openai-responses' : 'openai-chat',
        upstreamBase: input.compat.upstreamBase,
        model,
      });
      return normalized && typeof normalized === 'object' && !Array.isArray(normalized)
        ? normalized as Record<string, unknown>
        : body;
    };
    const canDispatch = async (): Promise<boolean> => {
      if (input.routeStillCurrent && !input.routeStillCurrent()) return false;
      if (input.beforeDispatch && !(await input.beforeDispatch())) return false;
      if (input.credentialStillCurrent && !(await input.credentialStillCurrent())) return false;
      if (input.routeStillCurrent && !input.routeStillCurrent()) return false;
      if (input.beforeDispatch && !(await input.beforeDispatch())) return false;
      return !input.routeStillCurrent || input.routeStillCurrent();
    };
    const send = async (step: UtilityRequestStep, body: Record<string, unknown>) => {
      if (!(await canDispatch())) {
        throw new UtilityTextExecutionError({ reason: 'request_failed' });
      }
      const target = targetFor(step);
      return undiciFetch(target.endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          ...withProviderAppAttribution(target.endpoint, target.headers),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    };

    // Remembered steps are scoped to this route's endpoints and plan, so an
    // edited address or changed catalog tiers start from the first step again.
    const memoryKey = input.memoryKey
      ? scopeUtilityMemoryKey(input.memoryKey, input.steps, {
        'chat-completions': input.targets['chat-completions']?.endpoint,
        responses: input.targets.responses?.endpoint,
        'anthropic-messages': input.targets['anthropic-messages']?.endpoint,
      })
      : undefined;
    let index = rememberedUtilityStepIndex(memoryKey, input.steps);
    // A remembered step rejected on its first try means the upstream changed:
    // forget it and walk its wire's steps again from the first one instead of
    // only moving on.
    let restartFromFirst = index > 0;
    const tried = new Set<number>([index]);
    let step = input.steps[index];
    if (!step) throw new UtilityTextExecutionError({ reason: 'request_failed' });
    currentWire = step.wire;
    let body = buildBody(step);
    let response = await send(step, body);
    let requests = 1;
    while (!response.ok) {
      // Gateways also wrap deterministic quota failures in 400/422. Classify
      // before the compatibility ladder so a billing failure cannot spend its
      // request budget retrying different parameters against the same account.
      const metadata = await rejected(response, step);
      if (metadata.quotaExhausted) {
        if (response.status === 401) input.onUnauthorized?.();
        throw new UtilityTextExecutionError(metadata);
      }
      // Only parameter-class rejections advance the plan. Steps already tried
      // in this call, and bodies identical to the rejected one (for example a
      // minimal body with nothing to strip), would only be rejected again.
      let next: number | null = null;
      if (requests < MAX_REASONING_REQUESTS && isUtilityParameterRejection(step, response.status)) {
        if (restartFromFirst) {
          forgetUtilityStep(memoryKey);
          // Restart at the first step of the rejected step's wire: a remembered
          // Chat fallback means the native wire was already rejected, so keep the
          // request budget for Chat. A missing native endpoint stays missing, so
          // a native 404 restarts on the Chat steps as well.
          const restartWire = response.status === 404 ? 'chat-completions' : step.wire;
          const restart = input.steps.findIndex((candidate) => candidate.wire === restartWire);
          next = restart >= 0 ? restart : null;
        } else {
          next = nextUtilityRequestStep(input.steps, index, response.status);
        }
      }
      restartFromFirst = false;
      let nextBody: Record<string, unknown> | undefined;
      while (next !== null) {
        const candidate = input.steps[next]!;
        if (!tried.has(next)) {
          const candidateBody = buildBody(candidate);
          if (candidate.wire !== step.wire || stableSnapshot(candidateBody) !== stableSnapshot(body)) {
            nextBody = candidateBody;
            break;
          }
        }
        next = next + 1 < input.steps.length ? next + 1 : null;
      }
      if (next === null || !nextBody) {
        if (response.status === 401) input.onUnauthorized?.();
        throw new UtilityTextExecutionError(metadata);
      }
      tried.add(next);
      log.debug('utility text request rejected, trying the next reasoning step', {
        status: response.status,
        from: utilityRequestStepKey(step),
        to: utilityRequestStepKey(input.steps[next]!),
      });
      index = next;
      step = input.steps[index]!;
      currentWire = step.wire;
      body = nextBody;
      response = await send(step, body);
      requests += 1;
    }
    let raw = await read(response, step);
    const parsed = responseStructure(step.wire, raw);
    let text = wireResponseText(step.wire, raw);
    // thinking:disabled 只是请求侧建议,BYOM 网关可以无视;max_tokens 是含思考的
    // 总预算,思考吃光就只剩空正文。放大预算重发一次,而不是直接丢掉这个候选。
    const budgetIsSent = step.wire !== 'responses' || input.supportsMaxOutputTokens !== false;
    const retryBudget = !text
      && input.maxTokens !== undefined
      && budgetIsSent
      && outputBudgetExhausted(step.wire, parsed)
      ? reasoningRetryBudget(parsed, input.maxTokens)
      : 0;
    if (retryBudget > 0) {
      log.warn('utility text reasoning burned the output budget, retrying larger', {
        wire: step.wire,
        model: targetFor(step).model,
        from: input.maxTokens,
        to: retryBudget,
      });
      // 预算重试沿用刚才成功的那一步(写法与档位都不变),只放大预算;已被网关拒过
      // 的可选字段不重新加回去(原样重来只会再被拒一次)。
      const budgeted = await send(step, buildBody(step, retryBudget));
      if (budgeted.ok) {
        raw = await read(budgeted, step);
        text = wireResponseText(step.wire, raw);
      } else {
        if (budgeted.status === 401) input.onUnauthorized?.();
        const metadata = await rejected(budgeted, step);
        throw new UtilityTextExecutionError(metadata);
      }
    }
    // The step was accepted by the provider; remember it even when the model
    // produced no usable text, because the wording itself was not rejected.
    if (input.steps.length > 1) rememberUtilityStep(memoryKey, step);
    log.info('utility text request accepted', {
      wire: step.wire,
      step: utilityRequestStepKey(step),
      requests,
    });
    if (!text) {
      if (step.wire === 'chat-completions') {
        log.warn('utility text chat-completions empty content', chatCompletionEmptyFingerprint(parsed));
      }
      throw new UtilityTextExecutionError({ reason: 'empty_response' });
    }
    // A valid response cannot outlive the route or authorization that sent it.
    // Recheck credentials and routing after the complete response, including retries.
    if (
      (input.credentialStillCurrent && !(await input.credentialStillCurrent()))
      || (input.routeStillCurrent && !input.routeStillCurrent())
    ) throw new UtilityTextExecutionError({ reason: 'request_failed' });
    return text;
  } catch (error) {
    const failure = error instanceof UtilityTextExecutionError
      ? error
      : new UtilityTextExecutionError({
        reason: error instanceof Error && error.name === 'AbortError' ? 'timeout' : 'request_failed',
      });
    failure.wire ??= currentWire;
    throw failure;
  } finally {
    clearTimeout(timeout);
    input.signal?.removeEventListener('abort', abortFromParent);
  }
}

/**
 * Build the request plan for one route: entry wire from the caller, reasoning
 * values from the model catalog (see utilityReasoningPlan.ts for the rules).
 */
function utilityRequestPlan(input: {
  providerId: string;
  agentKind: AgentKind;
  model: string;
  catalogModel: CatalogModel | undefined;
  wire: ProviderWire;
  upstreamBase: string;
  /** Cindy AI native wires fall back to Chat on parameter / format errors. */
  chatFallback?: boolean;
  /** Custom routes keep the legacy "drop every optional field" last resort. */
  minimalBodyFallback?: boolean;
  disableReasoning?: boolean;
  reasoningEffort?: string;
  /** Some coding-specialized models reject their wire's reasoning field. */
  supportsReasoning?: boolean;
}): Pick<Parameters<typeof requestProviderHttpText>[0], 'steps' | 'memoryKey' | 'compat'> {
  const harness: CompatibilityHarness = input.agentKind;
  let mode: UtilityReasoningMode;
  if (input.disableReasoning) {
    const declaration: UtilityReasoningDeclaration =
      input.supportsReasoning === false
      || compatMarksNoReasoning({
        wire: input.wire,
        harness,
        upstreamBase: input.upstreamBase,
        model: input.model,
      })
        ? { kind: 'no-reasoning' }
        : utilityReasoningDeclaration(input.catalogModel);
    mode = { kind: 'ladder', declaration };
  } else {
    mode = {
      kind: 'fixed',
      rung: input.reasoningEffort && input.supportsReasoning !== false
        ? { kind: 'effort', effort: input.reasoningEffort }
        : { kind: 'omit' },
    };
  }
  const steps = buildUtilityRequestPlan({
    wire: input.wire,
    mode,
    chatFallback: input.chatFallback,
    minimalBodyFallback: input.minimalBodyFallback,
  });
  return {
    steps,
    memoryKey: steps.length > 1
      ? utilityReasoningMemoryKey({
        providerId: input.providerId,
        agentKind: input.agentKind,
        model: input.model,
        wire: input.wire,
        mode,
        routeRevision: getProviderRouteCredentialRevision(input.providerId),
        ownerScope: activeOwnerScopeKey(),
      })
      : undefined,
    compat: {
      harness,
      upstreamBase: input.upstreamBase,
      chatOffViaCompat: compatHasReasoningOff({ harness, upstreamBase: input.upstreamBase, model: input.model }),
    },
  };
}

type ChatCompletionBody = { model?: unknown; error?: unknown; message?: unknown; code?: unknown; choices?: Array<{ message?: { content?: unknown } }> };

/**
 * 放大预算的硬上限。辅助调用是短输出任务(自动审查 384、记忆 review 800 tokens),
 * 放大到几万 token 既不像这类调用该有的量级,也容易越过模型自身输出上限。
 */
const REASONING_RETRY_BUDGET_CEILING = 16_384;

function chatCompletionChoicesText(parsed: ChatCompletionBody): string {
  return (parsed.choices ?? [])
    .map((choice) => chatCompletionContentText(choice.message?.content))
    .join('')
    .trim();
}

function parseChatCompletionText(raw: string): string {
  try {
    return chatCompletionChoicesText(JSON.parse(raw) as ChatCompletionBody);
  } catch {
    return '';
  }
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * 只供判据用的响应结构:缓冲 JSON 直接返回;responses wire 的正常形态是 SSE,
 * 这里取最后一个带 response 对象的终止事件(response.completed / response.incomplete),
 * 否则 SSE 会被当成「不是 JSON」而看不到截断原因。不读正文,也不记录内容。
 */
function responseStructure(wire: ProviderWire, raw: string): unknown {
  const parsed = safeJsonParse(raw);
  if (parsed !== null || wire !== 'responses') return parsed;
  let terminal: unknown = null;
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const event = safeJsonParse(line.slice(5).trim()) as { response?: unknown } | null;
    if (event?.response) terminal = event.response;
  }
  return terminal;
}

function wireResponseText(wire: ProviderWire, raw: string): string {
  if (raw.trimStart().startsWith('data:') || raw.trimStart().startsWith('event:')) {
    const streamed = streamTextResult(raw);
    if (streamed) return streamed.trim();
  }
  return wire === 'responses'
    ? parseCodexResponseText(raw)
    : wire === 'anthropic-messages'
      ? parseAnthropicResponseText(raw)
      : parseChatCompletionText(raw);
}

/**
 * 空正文是否由「输出预算(含思考)被截断」造成——thinking:disabled 只是请求侧建议,
 * 网关可以无视;此时放大预算重试一次就能拿到正文,不该直接丢掉候选。
 * 判据只认「输出被长度上限截断」这一个形状(各 wire 的对应字段见下),不猜模型。
 */
function outputBudgetExhausted(wire: ProviderWire, parsed: unknown): boolean {
  if (typeof parsed !== 'object' || parsed === null) return false;
  if (wire === 'responses') {
    return (parsed as { incomplete_details?: { reason?: unknown } }).incomplete_details?.reason
      === 'max_output_tokens';
  }
  if (wire === 'anthropic-messages') {
    return (parsed as { stop_reason?: unknown }).stop_reason === 'max_tokens';
  }
  return chatCompletionEmptyFingerprint(parsed).finishReason === 'length';
}

/**
 * 放大后的预算:网关给了 usage 就按它烧掉的量给(原值×2 与 观测值+余量 取大);
 * 多数 BYOM 网关不给 usage,退回 max(原值×4, 4096) 的下限。
 * 返回 0 = 没有增长空间,不重试:调用方本来就给的是大预算,翻倍会越过模型
 * maxOutput 被 provider 拒,只会让用户多等一次。
 */
function reasoningRetryBudget(parsed: unknown, requested: number): number {
  const usage = (parsed as { usage?: { completion_tokens?: unknown } } | null)?.usage;
  const burned = typeof usage?.completion_tokens === 'number' ? usage.completion_tokens : 0;
  const raised = burned > 0
    ? Math.max(requested * 2, requested + burned + 512)
    : Math.max(requested * 4, 4096);
  const capped = Math.min(raised, REASONING_RETRY_BUDGET_CEILING);
  return capped > requested ? capped : 0;
}

/**
 * chat-completions 的 message.content 归一:字符串直取;思考模型的 content 可能是
 * parts 数组([{type:'text',text:…}]),只拼正文段——type 为 'text' 或缺省(最老
 * 形态),字符串元素(旧网关偶见)直取。reasoning/thinking/tool_result 等带 text
 * 的非正文段刻意跳过,与顶层 reasoning_content 不取同一立场:思维链不是答案,
 * 拼进去 expectJson 必挂、普通调用被思维链污染。
 */
function chatCompletionContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (typeof part !== 'object' || part === null) return '';
        const type = (part as { type?: unknown }).type;
        if (type !== undefined && type !== 'text') return '';
        const text = (part as { text?: unknown }).text;
        return typeof text === 'string' ? text : '';
      })
      .join('');
  }
  return '';
}

/**
 * 2xx 但取不到正文时的结构指纹:只记形状(content 类型/finish_reason/字段名),
 * 不记内容——错误响应体可能回显请求元数据,模型正文不落盘全文。
 * (2026-08-05 实证:deepseek-v4-flash 这类思考模型 200 空 content → empty_response,
 * 没有指纹时无从区分"思考烧光预算"与"返回结构不认"。)
 */
function chatCompletionEmptyFingerprint(parsed: unknown): Record<string, unknown> {
  if (typeof parsed !== 'object' || parsed === null) return { shape: 'non-object' };
  const choices = (parsed as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return { shape: 'no-choices', topKeys: Object.keys(parsed).slice(0, 8) };
  }
  const first = choices[0] as { message?: unknown; finish_reason?: unknown };
  const message = (
    typeof first?.message === 'object' && first.message !== null ? first.message : {}
  ) as Record<string, unknown>;
  const content = message.content;
  return {
    contentType: Array.isArray(content) ? 'array' : content === null ? 'null' : typeof content,
    contentPartTypes: Array.isArray(content)
      ? content
          .slice(0, 6)
          .map((part) => (typeof part === 'object' && part !== null ? (part as { type?: unknown }).type : typeof part))
      : undefined,
    hasReasoningContent: typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0,
    hasReasoning: typeof message.reasoning === 'string' && message.reasoning.length > 0,
    finishReason: first?.finish_reason,
    messageKeys: Object.keys(message).slice(0, 8),
  };
}

/** Direct request for a user provider runtime selected by the schedule. */
async function requestCustomProviderText(input: {
  providerId: string;
  agentKind: AgentKind;
  catalogModel: CatalogModel | undefined;
  baseUrl: string;
  requestPath?: string;
  wireProtocol?: 'anthropic-messages' | 'openai-responses' | 'openai-chat';
  isOllama?: boolean;
  headers?: Record<string, string>;
  credential: string;
  authStrategy: 'api-key-header' | 'oauth-token' | 'none';
  model: string;
  prompt: string;
  maxTokens?: number;
  timeoutMs?: number;
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
  disableReasoning?: boolean;
  signal?: AbortSignal;
  systemPrompt?: string;
  onText?: (text: string) => void;
  responseInstructions?: string;
  beforeDispatch?: () => Promise<boolean>;
  credentialStillCurrent?: () => boolean | Promise<boolean>;
  routeStillCurrent?: () => boolean;
}): Promise<string> {
  // A token can select an account tier only for an official Copilot inference root.
  const copilot = input.authStrategy === 'oauth-token'
    && /^https:\/\/api\.(?:(?:individual|business|enterprise)\.)?githubcopilot\.com(?:\/v1)?\/?$/i.test(input.baseUrl);
  const baseUrl = copilot ? resolveCopilotAccountUrl(input.baseUrl, input.credential) : input.baseUrl;
  const headers: Record<string, string> = {
    ...(copilot ? withCopilotInferenceHeaders(baseUrl, input.headers) : input.headers),
    'Content-Type': 'application/json',
  };
  if (copilot) {
    const explicit = new Set(Object.keys(headers).map(key => key.toLowerCase()));
    if (!explicit.has('x-initiator')) headers['X-Initiator'] = 'user';
    if (!explicit.has('openai-intent')) headers['Openai-Intent'] = 'conversation-edits';
  }
  const wire: ProviderWire =
    input.wireProtocol === 'anthropic-messages'
      || (input.wireProtocol === undefined && input.agentKind === 'claude-code')
      ? 'anthropic-messages'
      : input.wireProtocol === 'openai-chat'
        ? 'chat-completions'
        : 'responses';
  // safeStorage 有当前凭证时覆盖历史 header；没有时仅 api-key 策略允许保留旧版
  // header-only 配置，以便用户升级后继续可用。OAuth 与 none 仍必须清掉复制进来的凭证头。
  const preserveLegacyApiKeyHeaders =
    input.authStrategy === 'api-key-header' && input.credential.length === 0;
  if (!preserveLegacyApiKeyHeaders) {
    for (const key of Object.keys(headers)) {
      const normalized = key.toLowerCase();
      if (normalized === 'x-api-key' || normalized === 'authorization') delete headers[key];
    }
  }
  if (input.credential) {
    headers.Authorization = `Bearer ${input.credential}`;
    if (wire === 'anthropic-messages' && input.authStrategy === 'api-key-header') {
      headers['x-api-key'] = input.credential;
    }
  }
  if (wire === 'anthropic-messages') {
    headers['anthropic-version'] = headers['anthropic-version'] ?? '2023-06-01';
  }
  return requestProviderHttpText({
    targets: {
      [wire]: {
        endpoint: input.requestPath
          ? appendProviderRequestPath(baseUrl, input.requestPath)
          : wire === 'responses'
            ? joinProxyPath(baseUrl, '/responses')
            : wire === 'chat-completions'
              ? joinProxyPath(baseUrl, '/chat/completions')
              : joinAnthropicMessagesPath(baseUrl),
        headers,
        model: input.model,
      },
    },
    ...utilityRequestPlan({
      providerId: input.providerId,
      agentKind: input.agentKind,
      model: input.model,
      catalogModel: input.catalogModel,
      wire,
      upstreamBase: baseUrl,
      // Unknown custom routes may reject optional fields from an otherwise compatible wire.
      minimalBodyFallback: true,
      disableReasoning: input.disableReasoning,
      reasoningEffort: input.reasoningEffort,
    }),
    prompt: input.prompt,
    maxTokens: input.maxTokens,
    timeoutMs: input.timeoutMs,
    isOllama: input.isOllama,
    signal: input.signal,
    systemPrompt: input.systemPrompt,
    onText: input.onText,
    responseInstructions: input.responseInstructions,
    beforeDispatch: input.beforeDispatch,
    credentialStillCurrent: input.credentialStillCurrent,
    routeStillCurrent: input.routeStillCurrent,
  });
}

function parseCodexResponseText(raw: string): string {
  // Responses-compatible gateways may return either SSE (the normal Codex
  // shape) or a buffered JSON response in test/dev deployments.
  if (raw.trimStart().startsWith('{')) {
    try {
      const json = JSON.parse(raw) as { output_text?: unknown; output?: Array<{ content?: Array<{ text?: unknown }> }> };
      if (typeof json.output_text === 'string') return json.output_text.trim();
      return (json.output ?? [])
        .flatMap((item) => item.content ?? [])
        .map((part) => typeof part.text === 'string' ? part.text : '')
        .join('')
        .trim();
    } catch {
      return '';
    }
  }
  let delta = '';
  let final = '';
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const event = JSON.parse(payload) as {
        type?: string;
        delta?: string;
        response?: { output_text?: unknown; output?: Array<{ content?: Array<{ text?: unknown }> }> };
      };
      if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') delta += event.delta;
      if (event.type === 'response.completed' && event.response) {
        if (typeof event.response.output_text === 'string') final = event.response.output_text;
        else {
          final = (event.response.output ?? [])
            .flatMap((item) => item.content ?? [])
            .map((part) => typeof part.text === 'string' ? part.text : '')
            .join('');
        }
      }
    } catch {
      // Ignore keepalive / malformed SSE lines; the final empty check is fail-closed.
    }
  }
  return (final || delta).trim();
}

function parseAnthropicResponseText(raw: string): string {
  if (raw.trimStart().startsWith('data:') || raw.includes('\nevent:')) return streamTextResult(raw).trim();
  try {
    const json = JSON.parse(raw) as { content?: Array<{ type?: string; text?: unknown }> };
    return (json.content ?? [])
      .filter((part) => part.type === 'text')
      .map((part) => typeof part.text === 'string' ? part.text : '')
      .join('')
      .trim();
  } catch {
    return '';
  }
}

/** Build a safe diagnostic entry for a profile skipped before execution. */
function skippedAttempt(
  profile: UtilityModelProfile,
  reason: Extract<UtilityTextAttemptReason,
    | 'unsupported_transport'
    | 'agent_unavailable'
    | 'model_unavailable'
    | 'not_authenticated'
    | 'auth_probe_failed'
    | 'api_key_missing'
    | 'endpoint_missing'>,
): UtilityTextAttempt {
  return {
    providerId: profile.id,
    model: profile.model,
    transport: profile.transport,
    status: 'skipped',
    reason,
  };
}

/** Classify candidate failures without exposing arbitrary exception messages. */
function classifyExecutionFailure(error: unknown): UtilityTextExecutionFailure {
  if (error instanceof UtilityTextExecutionError) {
    return error.failure;
  }
  if (error instanceof Error && (error.name === 'AbortError' || /timed?\s*out|timeout/i.test(error.message))) {
    return { reason: 'timeout' };
  }
  return { reason: 'request_failed' };
}

/** Attach HTTP status only to the matching discriminated-union branch. */
function failedAttempt(
  candidate: UtilityTextCandidate,
  failure: UtilityTextExecutionFailure,
): UtilityTextAttempt {
  const base = {
    providerId: candidate.providerId,
    model: candidate.model,
    transport: candidate.transport,
    status: 'failed' as const,
  };
  const attempt = { ...base, ...failure };
  copyUpstreamDetail(failure, attempt);
  return attempt;
}

/** Collapse homogeneous terminal failures while preserving per-candidate attempts. */
function aggregateFailureReason(failedAttempts: UtilityTextAttempt[]): UtilityTextFailureReason {
  if (failedAttempts.length > 0 && failedAttempts.every((attempt) => attempt.reason === 'empty_response')) {
    return 'empty_response';
  }
  if (failedAttempts.length > 0 && failedAttempts.every((attempt) => attempt.reason === 'timeout')) {
    return 'timeout';
  }
  return 'all_candidates_failed';
}

function joinProxyPath(baseUrl: string, suffix: string): string {
  return appendProviderPath(baseUrl, suffix);
}

const meteredUtilityText = metered(requestUtilityText);
function requestWithDiagnostics(...args: Parameters<typeof requestUtilityText>) {
  const opts = args[2];
  const collect = opts?.source === 'auxiliary-model-connection-test'
    || (!!ports.captureAuxiliaryHealthObserver && !opts?.providerId && !opts?.agentKind && !opts?.bypassAuxiliaryModelHealth);
  return diagnosticReads.run(collect, () => meteredUtilityText(...args));
}

return { captureAuxiliaryRoutes, isUtilityRoutePaymentRequired, agentSupportsOneShot, getUtilityTextCandidates, isUtilityRouteDisabled, requestUtilityText: requestWithDiagnostics, requestExplicitUtilityText: metered(requestExplicitUtilityText), createCustomAutoReviewFallback, requestDedicatedAutoReviewCandidateText: metered(requestDedicatedAutoReviewCandidateText, 'auto-review'), toAnthropicApiModelId };
}
