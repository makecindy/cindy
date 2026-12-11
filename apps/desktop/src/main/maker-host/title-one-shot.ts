import { AsyncLocalStorage } from 'node:async_hooks';
import { withAuxiliaryUsage } from '../usage/auxiliaryUsage.js';
import { parseAuxiliaryResponse, parseAuxiliaryTokens, type AuxiliaryUsageRecorder } from '../../shared/auxiliaryUsage.js';
import { readUtilityTextStream } from '../utility-model/streamText.js';
import { isOpenAiSubscriptionProvider } from '@cindy/model-providers';
import { isClaudeSubscriptionProviderId } from './subscription-account-auth.js';

import { randomUUID } from 'node:crypto';

import { fetch as undiciFetch } from 'undici';

import {
  type AgentKind,
  type CatalogModel,
  type Effort,
  type Provider,
  type ProviderView,
  findModelRegistryRoute,
  isModelSelectableForNewRoute,
  nativeDefaultSourceId,
  providerCatalogId,
} from '@cindy/model-providers';
import { toSdkModelString } from '@cindy/maker-core';
import { AUTO_TITLE_MAX_CHARS } from '@cindy/maker-shared/session-title';

import { createLogger } from '../logger.js';
import { getAppCapabilities } from '../appCapabilities.js';

import { getActiveCatalog } from './active-catalog.js';
import { isModelDisabled, isProviderDisabled } from '@cindy/model-providers';
import { readModelDisableOverrides } from './model-disable-store.js';
import { readClaudeApiKey, readCodexOneShotCreds } from './auth-adapters.js';
import { outboundUndiciFetch } from './outbound-fetch.desktop.js';
import { effectiveXdGatewayBaseUrl } from '../model-access/effectiveEndpoint.js';
import { validateTitleOutput } from './title-output-validation.js';

const log = createLogger('maker-host:title-one-shot');

const TITLE_TIMEOUT_MS = 12_000;
const TITLE_MAX_TOKENS = AUTO_TITLE_MAX_CHARS * 4;
const TITLE_GATEWAY_THINKING = { type: 'disabled' } as const;
const TITLE_OUTPUT_MAX_CHARS = 256;
const CODEX_TITLE_INSTRUCTIONS =
  'Output only the short conversation title requested by the user message, without quotation marks or ending punctuation.';

type FetchImpl = typeof undiciFetch;

export type TitleWire = 'anthropic-messages' | 'codex-responses' | 'gateway-chat';

export interface TitleTarget {
  providerId: string;
  model: string;
  effort: Effort | null;
  wire: TitleWire;
  upstream: string;
}

export type TitleOneShotResult =
  | { status: 'ok'; title: string }
  | { status: 'unsupported-provider' }
  | { status: 'failed' };

const TITLE_ONE_SHOT_PROVIDER_IDS = new Set(['anthropic', 'openai', 'xd']);

const OFFICIAL_TITLE_FALLBACK_ID = 'xd';

export interface TitleOneShotDeps {
  fetchImpl?: FetchImpl;
  readSessionProviderId?: (sessionId: string) => Promise<string | null>;
  listConnectedProviders?: (agentKind: AgentKind) => Promise<ProviderView[]>;
  readAnthropicOAuth?: (providerId?: string) =>
    Promise<{ accessToken: string } | null> | { accessToken: string } | null;
  readCodexCreds?: (providerId?: string) => { accessToken: string; accountId: string } | null;
  readGatewayKey?: () => string | null;
  beforeDispatch?: (args: { sessionId: string; agentKind: AgentKind; providerId: string }) => Promise<boolean>;
}

const EFFORT_RANK: Record<Effort, number> = {
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
  ultra: 6,
  persistent: 7,
};

function lowestEffort(efforts: Effort[]): Effort | null {
  if (!efforts.length) return null;
  return [...efforts].sort((a, b) => EFFORT_RANK[a] - EFFORT_RANK[b])[0];
}

function trimTrailingSlash(s: string): string {
  return s.replace(/\/+$/, '');
}

function titleCatalogAgent(providerId: string): 'claude-code' | 'codex' | null {
  if (isClaudeSubscriptionProviderId(providerId)) return 'claude-code';
  if (providerId === 'openai' || isOpenAiSubscriptionProvider(getActiveCatalog().providers.find((p) => p.id === providerId))) return 'codex';
  return null;
}

function findTitleCatalogModel(provider: Provider, modelId: string) {
  const titleAgent = titleCatalogAgent(provider.id);
  if (titleAgent) return (provider.models[titleAgent] ?? []).find((model) => model.id === modelId);
  for (const agent of provider.agents) {
    const hit = (provider.models[agent] ?? []).find((m) => m.id === modelId);
    if (hit) return hit;
  }
  return undefined;
}

type TitleRouteUnavailableReason = 'disabled' | 'retired' | 'capability-model' | 'provider-unavailable';

function titleRouteUnavailableReason(
  model: CatalogModel,
  userProvider: boolean,
): TitleRouteUnavailableReason | null {
  if (isModelSelectableForNewRoute(model, { userProvider })) return null;
  if (model.status === 'retired') return 'retired';
  return model.disabled === true ? 'disabled' : 'capability-model';
}

function pickXdTitleModel(provider: Provider): CatalogModel | null {
  const disableOverrides = readModelDisableOverrides();
  const candidates: CatalogModel[] = [];
  for (const agent of provider.agents) {
    for (const model of provider.models[agent] ?? []) {
      if (!isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' })) {
        continue;
      }
      if (model.mode === 'responses') continue;
      if (isModelDisabled(disableOverrides, provider.id, model.id)) continue;
      candidates.push(model);
    }
  }
  if (candidates.length === 0) return null;
  const costRank = (m: CatalogModel): number => {
    const c = m.cost;
    if (!c) return Number.POSITIVE_INFINITY;
    return (typeof c.input === 'number' ? c.input : 0) + (typeof c.output === 'number' ? c.output : 0);
  };
  return [...candidates].sort((a, b) => costRank(a) - costRank(b))[0];
}

export function buildTitleTarget(providerId: string): TitleTarget | null {
  const provider = getActiveCatalog().providers.find((p) => p.id === providerId);
  if (!provider) return null;

  switch (isOpenAiSubscriptionProvider(provider) ? 'openai' : provider.auth.native === 'claude' ? 'anthropic' : provider.id) {
    case 'anthropic': {
      if (!provider.titleModel) return null;
      const model = provider.titleModel;
      const effort = lowestEffort(findTitleCatalogModel(provider, model)?.efforts ?? []);
      const routing = provider.routing['claude-code'];
      return routing
        ? { providerId, model, effort, wire: 'anthropic-messages', upstream: routing.upstream }
        : null;
    }
    case 'openai': {
      if (!provider.titleModel) return null;
      const model = provider.titleModel;
      const effort = lowestEffort(findTitleCatalogModel(provider, model)?.efforts ?? []);
      const routing = provider.routing['codex'];
      return routing
        ? { providerId, model, effort, wire: 'codex-responses', upstream: routing.upstream }
        : null;
    }
    case 'xd': {
      if (!getAppCapabilities().canUseCindyGateway) return null;
      const base = effectiveXdGatewayBaseUrl().trim();
      if (!base) return null;
      const model = pickXdTitleModel(provider);
      if (!model) {
        log.debug('oneShot skipped: no usable chat model in xd gateway catalog', {
          providerId,
        });
        return null;
      }
      return {
        providerId,
        model: model.id,
        effort: lowestEffort(model.efforts ?? []),
        wire: 'gateway-chat',
        upstream: `${trimTrailingSlash(base)}/v1`,
      };
    }
    default:
      return null;
  }
}

async function fetchAnthropicTitle(
  upstream: string,
  modelId: string,
  prompt: string,
  oauthToken: string,
  fetchImpl: FetchImpl,
  signal: AbortSignal,
  maxTokens: number = TITLE_MAX_TOKENS,
  systemPrompt?: string,
  thinking?: typeof TITLE_GATEWAY_THINKING | null,
): Promise<string> {
  const body: Record<string, unknown> = {
    model: toSdkModelString(modelId),
    max_tokens: maxTokens,
    messages: [{ role: 'user', content: prompt }],
  };
  if (systemPrompt) {
    body.system = systemPrompt;
  }
  if (thinking) {
    body.thinking = thinking;
  }
  const res = await fetchImpl(`${trimTrailingSlash(upstream)}/v1/messages`, {
    method: 'POST',
    signal,
    headers: {
      authorization: `Bearer ${oauthToken}`,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'oauth-2025-04-20',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(error => { if (res.ok) throw error; return null; }) as { content?: Array<{ type?: string; text?: string }> };
  await observeTitleBody(json, 'anthropic-messages', modelId);
  if (!res.ok) throw new Error(`anthropic messages HTTP ${res.status}`);
  return (json.content ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('')
    .trim();
}

async function fetchCodexTitle(
  upstream: string,
  modelId: string,
  effort: Effort | null,
  prompt: string,
  creds: { accessToken: string; accountId: string },
  fetchImpl: FetchImpl,
  signal: AbortSignal,
  instructions: string = CODEX_TITLE_INSTRUCTIONS,
  systemPrompt?: string,
): Promise<string> {
  const effectiveInstructions = systemPrompt
    ? `${systemPrompt}\n\n${instructions}`
    : instructions;
  const body: Record<string, unknown> = {
    model: modelId,
    instructions: effectiveInstructions,
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] }],
    tools: [],
    tool_choice: 'auto',
    parallel_tool_calls: false,
    store: false,
    stream: true,
  };
  if (effort) body.reasoning = { effort };

  const res = await fetchImpl(`${trimTrailingSlash(upstream)}/responses`, {
    method: 'POST',
    signal,
    headers: {
      authorization: `Bearer ${creds.accessToken}`,
      'chatgpt-account-id': creds.accountId,
      'OpenAI-Beta': 'responses=experimental',
      originator: 'codex_cli_rs',
      session_id: randomUUID(),
      'content-type': 'application/json',
      accept: 'text/event-stream',
    },
    body: JSON.stringify(body),
  });
  const raw = await readUtilityTextStream(res, undefined, text => observeTitleUsage(text, 'responses', modelId));
  if (!res.ok) throw new Error(`codex responses HTTP ${res.status}`);
  return parseResponsesSse(raw);
}

async function fetchGatewayTitle(
  upstream: string,
  modelId: string,
  prompt: string,
  gatewayKey: string,
  fetchImpl: FetchImpl,
  signal: AbortSignal,
  maxTokens: number = TITLE_MAX_TOKENS,
  systemPrompt?: string,
  thinking?: typeof TITLE_GATEWAY_THINKING | null,
  effort?: Effort | null,
): Promise<string> {
  const messages: Array<{ role: string; content: string }> = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  messages.push({ role: 'user', content: prompt });

  const res = await fetchImpl(`${trimTrailingSlash(upstream)}/chat/completions`, {
    method: 'POST',
    signal,
    headers: {
      authorization: `Bearer ${gatewayKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: modelId,
      max_tokens: maxTokens,
      ...(thinking ? { thinking } : {}),
      ...(effort ? { reasoning_effort: effort } : {}),
      messages,
    }),
  });
  const json = await res.json().catch(error => { if (res.ok) throw error; return null; }) as { choices?: Array<{ message?: { content?: unknown } }> };
  await observeTitleBody(json, 'chat-completions', modelId);
  if (!res.ok) throw new Error(`gateway chat HTTP ${res.status}`);
  return (json.choices ?? [])
    .map((c) => (typeof c.message?.content === 'string' ? c.message.content : ''))
    .join('')
    .trim();
}

export function parseResponsesSse(raw: string): string {
  let delta = '';
  let final = '';
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const ev = JSON.parse(payload) as {
        type?: string;
        delta?: string;
        response?: { output?: Array<{ content?: Array<{ type?: string; text?: string }> }> };
      };
      if (ev.type === 'response.output_text.delta' && typeof ev.delta === 'string') {
        delta += ev.delta;
      } else if (ev.type === 'response.completed' && ev.response) {
        final = (ev.response.output ?? [])
          .flatMap((o) => o.content ?? [])
          .filter((c) => c.type === 'output_text')
          .map((c) => c.text ?? '')
          .join('');
      }
    } catch {
    }
  }
  return (final || delta).trim();
}

export interface OneShotOpts {
  maxTokens?: number;
  codexInstructions?: string;
  maxOutputChars?: number;
  maxVisualChars?: number;
  systemPrompt?: string;
}

async function generateTitleViaProviderResultUnmetered(
  args: { sessionId: string; agentKind: AgentKind; prompt: string; signal?: AbortSignal },
  deps: TitleOneShotDeps = {},
  opts?: OneShotOpts,
): Promise<TitleOneShotResult> {
  const fetchImpl = deps.fetchImpl ?? outboundUndiciFetch;
  const readSessionProviderId = deps.readSessionProviderId ?? (async () => null);
  const listConnectedProviders = deps.listConnectedProviders ?? (async () => []);
  const readCodexCreds = deps.readCodexCreds ?? ((providerId?: string) => readCodexOneShotCreds(undefined, providerId));
  const readAnthropicOAuth = deps.readAnthropicOAuth ?? (async () => null);
  const readGatewayKey = deps.readGatewayKey ?? readClaudeApiKey;

  const explicitFromDb = args.sessionId ? await readSessionProviderId(args.sessionId) : null;
  const rail = await listConnectedProviders(args.agentKind);
  let providerId: string | null;
  if (explicitFromDb) {
    providerId = rail.some((p) => p.id === explicitFromDb) ? explicitFromDb : null;
  } else {
    providerId = nativeDefaultSourceId(rail, args.agentKind);
  }

  if (!providerId) {
    log.debug('oneShot skipped: no connected provider', { agentKind: args.agentKind });
    return { status: 'failed' };
  }

  const sessionProviderId = providerId;
  let target = buildTitleTarget(providerId);
  if (!target && !(TITLE_ONE_SHOT_PROVIDER_IDS.has(providerId) || isClaudeSubscriptionProviderId(providerId) || isOpenAiSubscriptionProvider(rail.find((p) => p.id === providerId)))) {
    const officialConnected = rail.some((p) => p.id === OFFICIAL_TITLE_FALLBACK_ID);
    const officialTarget = officialConnected
      ? buildTitleTarget(OFFICIAL_TITLE_FALLBACK_ID)
      : null;
    if (officialTarget) {
      log.info('title oneShot falling back to official provider', {
        sessionProviderId,
        providerId: OFFICIAL_TITLE_FALLBACK_ID,
        agentKind: args.agentKind,
      });
      providerId = OFFICIAL_TITLE_FALLBACK_ID;
      target = officialTarget;
    }
  }
  if (!target) {
    const status = (TITLE_ONE_SHOT_PROVIDER_IDS.has(sessionProviderId) || isClaudeSubscriptionProviderId(sessionProviderId) || isOpenAiSubscriptionProvider(rail.find((p) => p.id === sessionProviderId)))
      ? 'failed'
      : 'unsupported-provider';
log.debug('title oneShot skipped: no title target', {
      providerId: sessionProviderId,
      agentKind: args.agentKind,
      status,
    });
    return { status };
  }
  const railProvider = rail.find((p) => p.id === providerId);
  const titleCatalogModel = railProvider
    ? findTitleCatalogModel(railProvider, target.model)
    : undefined;
  const initialUnavailableReason = titleCatalogModel
    ? titleRouteUnavailableReason(titleCatalogModel, railProvider?.source === 'user')
    : null;
  if (initialUnavailableReason) {
    log.debug('oneShot skipped: title model unavailable for new route', {
      providerId,
      model: target.model,
      reason: initialUnavailableReason,
    });
    return { status: 'failed' };
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TITLE_TIMEOUT_MS);
  const onExternalAbort = () => controller.abort();
  args.signal?.addEventListener('abort', onExternalAbort);

  const routeUnavailableNow = (): TitleRouteUnavailableReason | null => {
    const overrides = readModelDisableOverrides();
    if (
      isProviderDisabled(overrides, providerId) ||
      isModelDisabled(overrides, providerId, target.model)
    ) {
      return 'disabled';
    }
    const currentCatalog = getActiveCatalog();
    const currentProvider = currentCatalog.providers.find((provider) => provider.id === providerId);
    if (!currentProvider) return 'provider-unavailable';
    const currentModel = currentProvider
      ? findTitleCatalogModel(currentProvider, target.model)
      : undefined;
    if (currentModel) {
      return titleRouteUnavailableReason(currentModel, currentProvider?.source === 'user');
    }
    return findModelRegistryRoute(
      currentCatalog.modelRegistry,
      providerCatalogId(currentProvider),
      target.model,
      titleCatalogAgent(providerId) ?? undefined,
    )?.entry.status === 'retired'
      ? 'retired'
      : null;
  };
  const canDispatchNow = (stage: string): boolean => {
    const reason = routeUnavailableNow();
    if (!reason) return true;
    log.debug('oneShot skipped: route unavailable before dispatch', {
      providerId,
      model: target.model,
      reason,
      stage,
    });
    return false;
  };
  const preDispatchEligible = async (stage: string): Promise<boolean> => {
    if (!canDispatchNow(stage)) return false;
    if (
      deps.beforeDispatch &&
      !(await deps.beforeDispatch({ sessionId: args.sessionId, agentKind: args.agentKind, providerId }))
    ) {
      log.debug('oneShot skipped: pre-dispatch eligibility check failed', {
        providerId,
        model: target.model,
        stage,
      });
      return false;
    }
    return true;
  };
  const maxTokens = opts?.maxTokens ?? TITLE_MAX_TOKENS;
  const codexInstructions = opts?.codexInstructions ?? CODEX_TITLE_INSTRUCTIONS;
  const maxOutputChars = opts?.maxOutputChars ?? TITLE_OUTPUT_MAX_CHARS;
  const maxVisualChars = opts?.maxVisualChars ?? AUTO_TITLE_MAX_CHARS;
  const context = titleUsage.getStore();
  if (context) context.providerId = providerId;
  try {
    let text = '';
    switch (target.wire) {
      case 'anthropic-messages': {
        const oauth = await readAnthropicOAuth(providerId);
        if (!oauth?.accessToken) {
          log.debug('oneShot skipped: no anthropic OAuth', { providerId });
          return { status: 'failed' };
        }
        const oauthRecheck = await readAnthropicOAuth(providerId);
        if (oauthRecheck?.accessToken !== oauth.accessToken) {
          log.debug('oneShot skipped: credential changed during OAuth read', {
            providerId,
          });
          return { status: 'failed' };
        }
        if (!(await preDispatchEligible('after-credential-recheck'))) {
          return { status: 'failed' };
        }
        const oauthPostEligibility = await readAnthropicOAuth(providerId);
        if (oauthPostEligibility?.accessToken !== oauth.accessToken) {
          log.debug('oneShot skipped: credential changed during eligibility check', {
            providerId,
          });
          return { status: 'failed' };
        }
        if (
          deps.beforeDispatch &&
          !(await deps.beforeDispatch({
            sessionId: args.sessionId,
            agentKind: args.agentKind,
            providerId,
          }))
        ) {
          log.debug('oneShot skipped: session eligibility changed during final OAuth check', {
            providerId,
          });
          return { status: 'failed' };
        }
        text = await fetchAnthropicTitle(
          target.upstream,
          target.model,
          args.prompt,
          oauth.accessToken,
          fetchImpl,
          controller.signal,
          maxTokens,
          opts?.systemPrompt,
          TITLE_GATEWAY_THINKING,
        );
        break;
      }
      case 'codex-responses': {
        const creds = readCodexCreds(providerId === 'openai' ? undefined : providerId);
        if (!creds) {
          log.debug('oneShot skipped: no codex creds', { providerId });
          return { status: 'failed' };
        }
        const credsRecheck = readCodexCreds(providerId === 'openai' ? undefined : providerId);
        if (
          !credsRecheck ||
          credsRecheck.accountId !== creds.accountId ||
          credsRecheck.accessToken !== creds.accessToken
        ) {
          log.debug('oneShot skipped: credential changed during creds read', {
            providerId,
          });
          return { status: 'failed' };
        }
        if (!(await preDispatchEligible('after-credential-recheck'))) {
          return { status: 'failed' };
        }
        const credsPostEligibility = readCodexCreds(providerId === 'openai' ? undefined : providerId);
        if (
          !credsPostEligibility ||
          credsPostEligibility.accountId !== creds.accountId ||
          credsPostEligibility.accessToken !== creds.accessToken
        ) {
          log.debug('oneShot skipped: credential changed during eligibility check', {
            providerId,
          });
          return { status: 'failed' };
        }
        if (
          deps.beforeDispatch &&
          !(await deps.beforeDispatch({
            sessionId: args.sessionId,
            agentKind: args.agentKind,
            providerId,
          }))
        ) {
          log.debug('oneShot skipped: session eligibility changed during final creds check', {
            providerId,
          });
          return { status: 'failed' };
        }
        text = await fetchCodexTitle(
          target.upstream,
          target.model,
          target.effort,
          args.prompt,
          creds,
          fetchImpl,
          controller.signal,
          codexInstructions,
          opts?.systemPrompt,
        );
        break;
      }
      case 'gateway-chat': {
        const key = readGatewayKey();
        if (!key) {
          log.debug('oneShot skipped: no gateway key', { providerId });
          return { status: 'failed' };
        }
        if (readGatewayKey() !== key) {
          log.debug('oneShot skipped: credential changed during key read', {
            providerId,
          });
          return { status: 'failed' };
        }
        if (!(await preDispatchEligible('after-credential-recheck'))) {
          return { status: 'failed' };
        }
        if (readGatewayKey() !== key) {
          log.debug('oneShot skipped: gateway key changed during eligibility check', {
            providerId,
          });
          return { status: 'failed' };
        }
        if (
          deps.beforeDispatch &&
          !(await deps.beforeDispatch({
            sessionId: args.sessionId,
            agentKind: args.agentKind,
            providerId,
          }))
        ) {
          log.debug('oneShot skipped: session eligibility changed during final key check', {
            providerId,
          });
          return { status: 'failed' };
        }
        text = await fetchGatewayTitle(
          target.upstream,
          target.model,
          args.prompt,
          key,
          fetchImpl,
          controller.signal,
          maxTokens,
          opts?.systemPrompt,
          TITLE_GATEWAY_THINKING,
          target.effort,
        );
        break;
      }
    }
    const normalized =
      maxOutputChars > 0 ? validateTitleOutput(text, maxOutputChars) : text.trim() || null;
    const title =
      normalized && maxVisualChars > 0
        ? Array.from(normalized).slice(0, maxVisualChars).join('')
        : normalized;
    if (!title) {
      log.warn('oneShot rejected invalid model output', {
        providerId,
        model: target.model,
        wire: target.wire,
        elapsedMs: Date.now() - startedAt,
      });
      return { status: 'failed' };
    }
    log.info('oneShot done', {
      providerId,
      model: target.model,
      wire: target.wire,
      elapsedMs: Date.now() - startedAt,
      chars: Array.from(title).length,
    });
    return { status: 'ok', title };
  } catch (err) {
    log.warn('oneShot failed', {
      providerId,
      model: target.model,
      wire: target.wire,
      elapsedMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    });
    return { status: 'failed' };
  } finally {
    clearTimeout(timeout);
    args.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export async function generateTitleViaProvider(
  args: { sessionId: string; agentKind: AgentKind; prompt: string; signal?: AbortSignal },
  deps: TitleOneShotDeps = {},
): Promise<string | null> {
  const result = await generateTitleViaProviderResult(args, deps);
  return result.status === 'ok' ? result.title : null;
}

const titleUsage = new AsyncLocalStorage<{ record: AuxiliaryUsageRecorder; providerId?: string }>();
async function observeTitleUsage(raw: string, wire: string, model: string) {
  const observed = parseAuxiliaryResponse(raw, wire);
  const context = titleUsage.getStore();
  if (observed.tokens && context) await context.record(observed.tokens, { providerId: context.providerId, model: observed.model ?? model, transport: wire });
}
export async function generateTitleViaProviderResult(
  ...args: Parameters<typeof generateTitleViaProviderResultUnmetered>
): Promise<TitleOneShotResult> {
  return withAuxiliaryUsage({ source: 'title', sessionId: args[0].sessionId }, record =>
    titleUsage.run({ record }, () => generateTitleViaProviderResultUnmetered(...args)));
}

async function observeTitleBody(body: unknown, wire: string, model: string) {
  const tokens = parseAuxiliaryTokens(body, wire);
  const context = titleUsage.getStore();
  const served = body && typeof body === 'object' && 'model' in body && typeof body.model === 'string' ? body.model : model;
  if (tokens && context) await context.record(tokens, { providerId: context.providerId, model: served, transport: wire });
}
