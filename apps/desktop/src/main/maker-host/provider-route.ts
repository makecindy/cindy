import { createHash } from 'node:crypto';
import { resolveCopilotAccountUrl } from './copilot-account-url.js';
import { withProviderAppAttribution } from './provider-app-attribution.js';

import {
  actualSourceIdForModel,
  modelWithInterface,
  chatEligibleSourcesForModel,
  isExclusiveXaiModelId,
  resolvePiModelRoute,
  runtimeCustomProviderId,
  storedCustomProviderId,
  XAI_MODEL_PREFIX,
  type AgentKind,
  type Provider,
  type ProviderSource,
  type ProviderView,
  type RoutingDescriptor,
  isCustomRoutedProvider,
} from '@cindy/model-providers';
import type { RoutingDecision } from '@cindy/anthropic-compat-proxy';
import { joinAnthropicMessagesUrl } from '@cindy/responses-anthropic-bridge';

import { getActiveCatalog } from './active-catalog.js';
import { getAppCapabilities } from '../appCapabilities.js';
import { sessionModelInterface, assertModelInterfaceAvailable } from './session-model-interface.js';
import { routeLookupModelId } from './claude-model-id.js';
import { anthropicCatalogModelIds, isAnthropicWireModel } from './claude-gateway-config.js';
import { getSessionProvider } from './session-provider-store.js';
import type { OAuthCredentialTiming } from './generic-oauth.js';
import { desktopMakerLogger } from './logger-adapter.js';

type CustomProviderKeyReader = (providerId: string, agent: AgentKind) => string | null;
let customProviderKeyReader: CustomProviderKeyReader = () => null;
type CustomProviderHeaderReader = (
  providerId: string,
  agent: AgentKind,
) => Record<string, string> | null;
let customProviderHeaderReader: CustomProviderHeaderReader = () => null;
const providerRouteMutationCounts = new Map<string, number>();
const providerRouteCredentialRevisions = new Map<string, number>();
let nextProviderRouteCredentialRevision = 1;
const providerRouteMutationWaiters = new Map<string, Set<() => void>>();

export function getProviderRouteMutationStamp(): string {
  return `${nextProviderRouteCredentialRevision}:${providerRouteMutationCounts.size}`;
}

export type ProviderRouteMutationRelease = (() => void) & {
  commit(): void;
};

export function setCustomProviderKeyReader(reader: CustomProviderKeyReader): void {
  customProviderKeyReader = reader;
}

export function setCustomProviderHeaderReader(reader: CustomProviderHeaderReader): void {
  customProviderHeaderReader = reader;
}

export function beginProviderRouteMutation(providerId: string): ProviderRouteMutationRelease {
  providerId = runtimeCustomProviderId(providerId);
  const revision = nextProviderRouteCredentialRevision++;
  providerRouteMutationCounts.set(
    providerId,
    (providerRouteMutationCounts.get(providerId) ?? 0) + 1,
  );
  let finished = false;
  let committed = false;
  const finish = (() => {
    if (finished) return;
    finished = true;
    const remaining = (providerRouteMutationCounts.get(providerId) ?? 1) - 1;
    if (remaining <= 0) {
      providerRouteMutationCounts.delete(providerId);
      const waiters = providerRouteMutationWaiters.get(providerId);
      providerRouteMutationWaiters.delete(providerId);
      for (const resolve of waiters ?? []) resolve();
    }
    else providerRouteMutationCounts.set(providerId, remaining);
  }) as ProviderRouteMutationRelease;
  finish.commit = () => {
    if (finished || committed) return;
    committed = true;
    providerRouteCredentialRevisions.set(providerId, revision);
  };
  return finish;
}

export function getProviderRouteCredentialRevision(providerId: string): number {
  return providerRouteCredentialRevisions.get(runtimeCustomProviderId(providerId)) ?? 0;
}

export function isProviderRouteMutationInProgress(providerId: string): boolean {
  return providerRouteMutationCounts.has(runtimeCustomProviderId(providerId));
}

export type OAuthTokenReader = (
  providerId: string,
  captureTiming?: (timing: OAuthCredentialTiming) => void,
) => string | null | Promise<string | null>;
let oauthTokenReader: OAuthTokenReader = () => null;

export function setOAuthTokenReader(reader: OAuthTokenReader): void {
  oauthTokenReader = reader;
}

async function readRoutedOAuthCredential(
  providerId: string,
  agent: AgentKind,
): Promise<{ token: string | null; forwardLifecycle?: RoutingDecision['forwardLifecycle'] }> {
  if (agent !== 'pi') return { token: await oauthTokenReader(providerId) };
  let timing: OAuthCredentialTiming = { providerId, obtainedAt: null, expiresAt: null, expiresInProvided: null };
  const token = await oauthTokenReader(providerId, captured => { timing = captured; });
  const diagnostic = { ...timing, placeholder: !token };
  const onComplete = (status?: number): void => {
    if (status === 401) desktopMakerLogger.warn('generic oauth 代理认证失败', { ...diagnostic, status });
  };
  return { token, forwardLifecycle: { onComplete, onFailure: (_failure, status) => onComplete(status) } };
}

export function hasCustomProviderKey(providerId: string, agent: AgentKind): boolean {
  if (isProviderRouteMutationInProgress(providerId)) return false;
  return Boolean(customProviderKeyReader(storedCustomProviderId(providerId), agent));
}

export function matchesCustomProviderBearer(providerId: string, agent: AgentKind, authorization: string | undefined): boolean {
  if (!authorization || isProviderRouteMutationInProgress(providerId)) return false;
  const key = customProviderKeyReader(storedCustomProviderId(providerId), agent);
  return !!key && authorization === `Bearer ${key}`;
}

export function customProviderCredentialFingerprint(providerId: string, agent: AgentKind): string | undefined {
  const key = customProviderKeyReader(storedCustomProviderId(providerId), agent);
  return key ? createHash('sha256').update(key).digest('hex') : undefined;
}

export interface ProviderOAuthTokenReadOptions {
  forceRefresh?: boolean;
  staleToken?: string;
  userInitiated?: boolean;
}

type ProviderOAuthTokenReader = (
  providerId: string,
  agent: AgentKind,
  options?: ProviderOAuthTokenReadOptions,
) => string | null | Promise<string | null>;
let providerOAuthTokenReader: ProviderOAuthTokenReader = () => null;

export function setProviderOAuthTokenReader(reader: ProviderOAuthTokenReader): void {
  providerOAuthTokenReader = reader;
}

type ProviderViewsReader = () => Promise<ProviderView[]>;
let providerViewsReader: ProviderViewsReader = async () => [];

export function setProviderViewsReader(reader: ProviderViewsReader): void {
  providerViewsReader = reader;
}

export function readProviderOAuthToken(
  providerId: string,
  agent: AgentKind,
  options?: ProviderOAuthTokenReadOptions,
): Promise<string | null> {
  return Promise.resolve(providerOAuthTokenReader(providerId, agent, options)).catch(() => null);
}

const MISSING_PROVIDER_OAUTH_TOKEN = 'xdt-missing-provider-oauth-token';

const CODEX_ACCOUNT_HEADERS = ['chatgpt-account-id', 'openai-beta', 'originator', 'session_id'];
const CINDY_CODEX_ORIGINATOR = 'cindy';
const CLIENT_AUTH_HEADERS = ['authorization', 'x-api-key'];
const MISSING_CUSTOM_PROVIDER_API_KEY = 'cindy-missing-custom-provider-api-key';
const DISABLED_PROVIDER_ROUTE_ERROR = 'provider_route_disabled';
const UPDATING_PROVIDER_ROUTE_ERROR = 'provider_route_updating';
const PENDING_PROVIDER_SWITCH_ERROR = 'provider_switch_pending';

type PendingCredentialSwitchReader = (
  sessionId: string,
) => { model: string; providerId: string | null; previousModel?: string } | undefined;
let pendingCredentialSwitchReader: PendingCredentialSwitchReader = () => undefined;

export function setPendingCredentialSwitchReader(reader: PendingCredentialSwitchReader): void {
  pendingCredentialSwitchReader = reader;
}

function disabledProviderRouteDecision(providerId?: string): RoutingDecision {
  return {
    localHandler: async ({ res }) => {
      const providerLabel = providerId ? `Provider '${providerId}'` : 'The selected provider';
      const payload = JSON.stringify({
        type: 'error',
        error: {
          type: DISABLED_PROVIDER_ROUTE_ERROR,
          code: DISABLED_PROVIDER_ROUTE_ERROR,
          message: `${providerLabel} is disabled; update its endpoint or authentication settings before retrying.`,
        },
      });
      res.writeHead(503, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(payload);
    },
  };
}

function updatingProviderRouteDecision(providerId: string): RoutingDecision {
  return {
    localHandler: async ({ res }) => {
      const payload = JSON.stringify({
        type: 'error',
        error: {
          type: UPDATING_PROVIDER_ROUTE_ERROR,
          code: UPDATING_PROVIDER_ROUTE_ERROR,
          message: `Provider '${providerId}' is updating; retry after the configuration change completes.`,
        },
      });
      res.writeHead(503, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': '1',
      });
      res.end(payload);
    },
  };
}

function pendingProviderSwitchRouteDecision(providerId: string | null): RoutingDecision {
  return {
    localHandler: async ({ res }) => {
      const source = providerId ? `Provider '${providerId}'` : 'The default Provider route';
      const payload = JSON.stringify({
        type: 'error',
        error: {
          type: PENDING_PROVIDER_SWITCH_ERROR,
          code: PENDING_PROVIDER_SWITCH_ERROR,
          message: `${source} has a pending Provider switch; retry after the current turn completes.`,
        },
      });
      res.writeHead(503, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': '1',
      });
      res.end(payload);
    },
  };
}

export function oauthRefreshFailedDecision(): RoutingDecision {
  return {
    localHandler: async ({ res }) => {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ type: 'error', error: {
        type: 'authentication_error', code: 'provider_oauth_refresh_failed',
        message: 'Provider authentication refresh failed.',
      } }));
    },
  };
}

function samePendingSwitchModel(left: string, right: string): boolean {
  const leftBare = left.endsWith('[1m]') ? left.slice(0, -'[1m]'.length) : left;
  const rightBare = right.endsWith('[1m]') ? right.slice(0, -'[1m]'.length) : right;
  return leftBare === rightBare;
}

export function resolvePendingSessionRouteDecision(
  sessionId: string,
  wireModel: string | undefined,
): RoutingDecision | null {
  const providerId = getSessionProvider(sessionId);
  const pendingSwitch = pendingCredentialSwitchReader(sessionId);
  return wireModel &&
    pendingSwitch &&
    samePendingSwitchModel(pendingSwitch.model, wireModel) &&
    (!pendingSwitch.previousModel ||
      !samePendingSwitchModel(pendingSwitch.previousModel, wireModel))
    ? pendingProviderSwitchRouteDecision(providerId)
    : null;
}

function withoutClientAuthHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const blocked = new Set(CLIENT_AUTH_HEADERS);
  return Object.fromEntries(
    Object.entries(headers ?? {}).filter(([name]) => !blocked.has(name.toLowerCase())),
  );
}

function normalizeLegacyClientAuthHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const normalized: Record<string, string> = {};
  const clientAuthHeaders = new Set(CLIENT_AUTH_HEADERS);
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    normalized[clientAuthHeaders.has(lower) ? lower : name] = value;
  }
  return normalized;
}

function hasHeader(headers: Record<string, string> | undefined, expectedName: string): boolean {
  return Object.keys(headers ?? {}).some((name) => name.toLowerCase() === expectedName);
}

function hasNonEmptyHeader(
  headers: Readonly<Record<string, string>> | undefined,
  expectedName: string,
): boolean {
  let matched: string | undefined;
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (name.toLowerCase() === expectedName) matched = value;
  }
  return typeof matched === 'string' && matched.trim().length > 0;
}

function setHeaderCaseInsensitive(
  headers: Record<string, string>,
  name: string,
  value: string,
): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key];
  }
  headers[name] = value;
}

function mergeHeadersCaseInsensitive(
  base: Readonly<Record<string, string>>,
  overrides: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged: Record<string, string> = { ...base };
  for (const [name, value] of Object.entries(overrides)) {
    setHeaderCaseInsensitive(merged, name, value);
  }
  return merged;
}

function addUnoverriddenCodexAccountHeaderDeletes(
  headerDelete: Set<string>,
  headers: Readonly<Record<string, string>> | undefined,
  options?: { preserveOriginator?: boolean },
): void {
  for (const name of CODEX_ACCOUNT_HEADERS) {
    if (name === 'originator' && options?.preserveOriginator) continue;
    if (hasNonEmptyHeader(headers, name)) continue;
    headerDelete.add(name);
  }
}

export function buildRouteDecision(...args: Parameters<typeof buildRouteDecisionBase>): RoutingDecision | null {
  const decision = buildRouteDecisionBase(...args);
  if (decision && !decision.localHandler) {
    const headers = withProviderAppAttribution(decision.upstreamOverride ?? args[0].upstream,
      decision.headerOverride, {}, decision.headerDelete);
    if (Object.keys(headers).length > 0) decision.headerOverride = headers;
  }
  const selected = args[0].modelInterface;
  if (!decision || !selected || decision.localHandler) return decision;
  return { ...decision, compatibilityProfiles: selected.compatibility,
    transformRequestBody: rewriteRequestBodyModel(selected.wireModelId),
  };
}

export function rewriteRequestBodyModel(model: string): NonNullable<RoutingDecision['transformRequestBody']> {
  return (body) => {
    let parsed: unknown;
    try { parsed = JSON.parse(body.toString('utf8')); } catch { return { body }; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { body };
    const object = parsed as Record<string, unknown>;
    if (typeof object.model === 'string') object.model = model;
    return { body: Buffer.from(JSON.stringify(parsed)) };
  };
}

function buildRouteDecisionBase(
  routing: RoutingDescriptor,
  gatewayKey: string | null,
  agent: AgentKind,
  apiKey?: string | null,
  oauthToken?: string | null,
): RoutingDecision | null {
  if (routing.disabled) return disabledProviderRouteDecision();
  if (routing.headerOverrideState === 'unknown') return null;
  switch (routing.authStrategy) {
    case 'none': {
      const headerOverride = withoutClientAuthHeaders(routing.headerOverride);
      const headerDelete = new Set([
        ...(routing.headerDelete ?? []),
        ...CLIENT_AUTH_HEADERS,
      ]);
      if (agent === 'codex') {
        addUnoverriddenCodexAccountHeaderDeletes(headerDelete, headerOverride);
      }
      return {
        upstreamOverride: routing.upstream,
        ...(Object.keys(headerOverride).length > 0 ? { headerOverride } : {}),
        headerDelete: [...headerDelete],
      };
    }

    case 'oauth-token': {
      const headerOverride: Record<string, string> = {
        ...withoutClientAuthHeaders(routing.headerOverride),
        authorization: `Bearer ${oauthToken || MISSING_PROVIDER_OAUTH_TOKEN}`,
      };
      const decision: RoutingDecision = { headerOverride };
      if (routing.upstream) decision.upstreamOverride = routing.upstream;
      if (routing.upstream && oauthToken) {
        decision.upstreamOverride = resolveCopilotAccountUrl(routing.upstream, oauthToken);
      }
      const del = new Set(routing.headerDelete ?? []);
      if (agent === 'claude-code' || agent === 'pi') del.add('x-api-key');
      if (agent === 'codex') addUnoverriddenCodexAccountHeaderDeletes(del, headerOverride);
      if (del.size > 0) decision.headerDelete = [...del];
      return decision;
    }
    case 'oauth-passthrough':
      return { upstreamOverride: routing.upstream };

    case 'provider-oauth-header': {
      const headerOverride: Record<string, string> = {
        ...withoutClientAuthHeaders(routing.headerOverride),
        authorization: `Bearer ${oauthToken || MISSING_PROVIDER_OAUTH_TOKEN}`,
      };
      const decision: RoutingDecision = {
        upstreamOverride: routing.upstream,
        headerOverride,
      };
      if (routing.headerDelete?.length) decision.headerDelete = routing.headerDelete;
      return decision;
    }

    case 'gateway-key': {
      if (!gatewayKey) return null;
      const headerOverride: Record<string, string> =
        agent !== 'codex'
          ? { 'x-api-key': gatewayKey, authorization: `Bearer ${gatewayKey}` }
          : { authorization: `Bearer ${gatewayKey}` };
      if (routing.headerOverride) Object.assign(headerOverride, routing.headerOverride);
      const decision: RoutingDecision = { headerOverride };
      if (routing.headerDelete?.length) decision.headerDelete = routing.headerDelete;
      return decision;
    }

    case 'api-key-header': {
      const hasLegacyAuthorization = hasHeader(routing.headerOverride, 'authorization');
      const hasLegacyApiKey = hasHeader(routing.headerOverride, 'x-api-key');
      const hasLegacyCredential = hasLegacyAuthorization || hasLegacyApiKey;
      const headerOverride =
        apiKey || !hasLegacyCredential
          ? withoutClientAuthHeaders(routing.headerOverride)
          : normalizeLegacyClientAuthHeaders(routing.headerOverride);
      if (apiKey) {
        if (agent !== 'codex') {
          headerOverride['x-api-key'] = apiKey;
          headerOverride['authorization'] = `Bearer ${apiKey}`;
        } else {
          headerOverride['authorization'] = `Bearer ${apiKey}`;
        }
      } else {
        if (!hasLegacyAuthorization) {
          headerOverride.authorization = `Bearer ${MISSING_CUSTOM_PROVIDER_API_KEY}`;
        }
        if (agent !== 'codex' && !hasLegacyApiKey) {
          headerOverride['x-api-key'] = MISSING_CUSTOM_PROVIDER_API_KEY;
        }
      }
      const forceCindyOriginator = agent === 'codex' && routing.forceCindyCodexOriginator === true;
      if (forceCindyOriginator) {
        setHeaderCaseInsensitive(headerOverride, 'originator', CINDY_CODEX_ORIGINATOR);
      }
      const decision: RoutingDecision = {};
      if (Object.keys(headerOverride).length > 0) decision.headerOverride = headerOverride;
      if (routing.upstream) decision.upstreamOverride = routing.upstream;
      const headerDelete = new Set(routing.headerDelete ?? []);
      if (agent === 'codex') {
        addUnoverriddenCodexAccountHeaderDeletes(headerDelete, headerOverride, {
          preserveOriginator: forceCindyOriginator,
        });
      }
      if (headerDelete.size > 0) decision.headerDelete = [...headerDelete];
      return decision.headerOverride || decision.upstreamOverride || decision.headerDelete
        ? decision
        : null;
    }

    default:
      return null;
  }
}

export function gatewayDefaultRouteDecision(
  agent: AgentKind,
  gatewayKey: string | null,
): RoutingDecision | null {
  if (!getAppCapabilities().canUseCindyGateway) return null;
  const xd = getActiveCatalog().providers.find((p) => p.id === 'xd');
  const routing = xd?.routing[agent];
  if (!routing) return null;
  return buildRouteDecision(routing, gatewayKey, agent);
}

export function routingServesWireModel(
  routing: RoutingDescriptor,
  wireModel: string | undefined,
): boolean {
  if (routing.disabled) return false;
  if (!routing.modelPrefixes?.length) return true;
  if (!wireModel) return true;
  return routing.modelPrefixes.some(
    (prefix) =>
      wireModel.startsWith(prefix)
      || (prefix === XAI_MODEL_PREFIX && isExclusiveXaiModelId(wireModel)),
  );
}

export function providerRoutingForModel(
  provider: Provider,
  agent: AgentKind,
  wireModel: string | undefined,
): RoutingDescriptor | null {
  const routing = provider.routing[agent];
  if (!routing) return null;
  const model = wireModel
    ? provider.models[agent]?.find((candidate) => candidate.id === wireModel)
    : undefined;
  if (model?.interfaceUnavailable) throw new Error('MODEL_INTERFACE_UNAVAILABLE');
  const modelRoute = model?.route;
  const piRoute =
    agent === 'pi'
      ? resolvePiModelRoute(model, {
          baseUrl: routing.upstream,
          wireProtocol: routing.wireProtocol,
        })
      : undefined;
  if (agent === 'pi' && piRoute === null) return null;
  const inherited = { ...routing };
  const effectiveWireProtocol = modelRoute?.wireProtocol
    ?? routing.wireProtocol
    ?? (agent === 'codex' ? 'openai-responses' : undefined);
  if (agent === 'codex' && provider.source === 'user'
    && effectiveWireProtocol === 'openai-responses'
    && routing.authStrategy !== 'oauth-passthrough'
    && inherited.supportsResponsesCustomTools === undefined) {
    inherited.supportsResponsesCustomTools = false;
  }
  if (
    !modelRoute &&
    (agent !== 'pi' ||
      (piRoute?.baseUrl === routing.upstream && piRoute.wireProtocol === routing.wireProtocol))
  )
    return inherited;

  delete inherited.requestPath;
  return {
    ...inherited,
    ...(model?.selectedInterface ? { modelInterface: model.selectedInterface } : {}),
    upstream: agent === 'pi' ? piRoute!.baseUrl : modelRoute!.baseUrl,
    wireProtocol: agent === 'pi' ? piRoute!.wireProtocol : modelRoute!.wireProtocol,
    ...(agent === 'pi'
      ? piRoute!.requestPath
        ? { requestPath: piRoute!.requestPath }
        : {}
      : modelRoute?.requestPath
        ? { requestPath: modelRoute.requestPath }
        : {}),
  };
}

export function sessionProviderRoutingForModel(
  sessionId: string, provider: Provider, agent: AgentKind, wireModel?: string, options?: { readOnly?: boolean },
): RoutingDescriptor | null {
  const model = provider.models[agent]?.find(m => m.id === wireModel);
  const selected = model && sessionModelInterface(sessionId, provider.id, agent, model, getActiveCatalog().modelRegistry, undefined, options);
  const pinned = selected ? { ...provider, models: { ...provider.models,
    [agent]: provider.models[agent]?.map(m => m.id === wireModel ? modelWithInterface(m, selected) : m),
  } } : provider;
  return providerRoutingForModel(pinned, agent, wireModel);
}

export function providerRoutingServesWireModel(
  providerId: string,
  agent: AgentKind,
  wireModel: string | undefined,
): boolean {
  if (providerId === 'xd' && !getAppCapabilities().canUseCindyGateway) return false;
  const provider = getActiveCatalog().providers.find((p) => p.id === providerId);
  const routing = provider ? providerRoutingForModel(provider, agent, wireModel) : null;
  if (!routing) return false;
  return routingServesWireModel(routing, wireModel);
}

export function getSessionRoutingDescriptor(
  sessionId: string,
  agent: AgentKind,
  wireModel?: string,
): RoutingDescriptor | null {
  const providerId = getSessionProvider(sessionId);
  if (!providerId) return null;
  if (isProviderRouteMutationInProgress(providerId)) return null;
  const provider = getActiveCatalog().providers.find((candidate) => candidate.id === providerId);
  const routing = provider ? sessionProviderRoutingForModel(sessionId, provider, agent, wireModel) : null;
  if (!routing || !routingServesWireModel(routing, wireModel)) return null;
  return routing;
}

export function getProviderRoutingDescriptor(
  providerId: string | null | undefined,
  agent: AgentKind,
  wireModel?: string,
  sessionId?: string,
): RoutingDescriptor | null {
  const id = providerId?.trim();
  if (!id || isProviderRouteMutationInProgress(id)) return null;
  if (id === 'xd' && !getAppCapabilities().canUseCindyGateway) return null;
  const provider = getActiveCatalog().providers.find((candidate) => candidate.id === id);
  const routing = provider
    ? (sessionId
      ? sessionProviderRoutingForModel(sessionId, provider, agent, wireModel)
      : providerRoutingForModel(provider, agent, wireModel))
    : null;
  if (!routing || !routingServesWireModel(routing, wireModel)) return null;
  return routing;
}

export async function captureCodexLocalAuthPolicy(
  providerId: string | null | undefined,
  modelId: string,
  signal?: AbortSignal,
): Promise<{ policy: 'isolated' | 'legacy-shared'; isCurrent: () => boolean }> {
  while (true) {
    signal?.throwIfAborted();
    const pending = providerId
      ? [runtimeCustomProviderId(providerId)].filter(isProviderRouteMutationInProgress)
      : [...providerRouteMutationCounts.keys()];
    if (pending.length === 0) break;
    await Promise.all(pending.map((id) => new Promise<void>((resolve, reject) => {
      const waiters = providerRouteMutationWaiters.get(id) ?? new Set<() => void>();
      const done = () => {
        signal?.removeEventListener('abort', cancel);
        waiters.delete(done);
        if (waiters.size === 0) providerRouteMutationWaiters.delete(id);
        resolve();
      };
      const cancel = () => {
        signal?.removeEventListener('abort', cancel);
        waiters.delete(done);
        if (waiters.size === 0) providerRouteMutationWaiters.delete(id);
        reject(signal?.reason);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      waiters.add(done);
      providerRouteMutationWaiters.set(id, waiters);
    })));
  }
  const source = providerId ?? inferProviderIdForModel(modelId, 'codex');
  const routing = getProviderRoutingDescriptor(source, 'codex', modelId);
  const revision = nextProviderRouteCredentialRevision;
  return {
    policy: routing?.authStrategy === 'api-key-header' || routing?.authStrategy === 'gateway-key'
      ? 'isolated' : 'legacy-shared',
    isCurrent: () => revision === nextProviderRouteCredentialRevision,
  };
}

export async function resolveCodexLocalAuthPolicy(
  providerId: string | null | undefined,
  modelId: string,
): Promise<'isolated' | 'legacy-shared'> {
  return (await captureCodexLocalAuthPolicy(providerId, modelId)).policy;
}

export interface ResolvedSessionRoute {
  providerId: string;
  providerSource: ProviderSource;
  routing: RoutingDescriptor;
  apiKey: string | null;
  oauthToken: string | null;
}

export async function resolveProviderRouteById(
  providerId: string,
  agent: AgentKind,
  wireModel?: string,
): Promise<ResolvedSessionRoute | null> {
  if (isProviderRouteMutationInProgress(providerId)) return null;
  const provider = getActiveCatalog().providers.find((candidate) => candidate.id === providerId);
  const routing = provider ? providerRoutingForModel(provider, agent, wireModel) : null;
  if (!provider || !routing || routing.headerOverrideState === 'unknown' || !routingServesWireModel(routing, wireModel)) return null;
  const revision = getProviderRouteCredentialRevision(providerId);
  const { apiKey, oauthToken } = await readProviderRouteCredentials(provider, routing, agent);
  if (isProviderRouteMutationInProgress(providerId)
    || getProviderRouteCredentialRevision(providerId) !== revision) {
    throw new Error('provider_oauth_login_changed');
  }
  return {
    providerId,
    providerSource: provider.source,
    routing,
    apiKey,
    oauthToken,
  };
}

export async function resolveSessionRoute(
  sessionId: string,
  agent: AgentKind,
  wireModel?: string,
): Promise<ResolvedSessionRoute | null> {
  const providerId = getSessionProvider(sessionId);
  if (!providerId) return null;
  if (isProviderRouteMutationInProgress(providerId)) return null;
  const provider = getActiveCatalog().providers.find(p => p.id === providerId);
  const routing = provider ? sessionProviderRoutingForModel(sessionId, provider, agent, wireModel) : null;
  if (!provider || !routing || routing.headerOverrideState === 'unknown' || !routingServesWireModel(routing, wireModel)) return null;
  const revision = getProviderRouteCredentialRevision(providerId);
  const credentials = await readProviderRouteCredentials(provider, routing, agent);
  if (isProviderRouteMutationInProgress(providerId)
    || getProviderRouteCredentialRevision(providerId) !== revision
    || getSessionProvider(sessionId) !== providerId) {
    throw new Error('provider_oauth_login_changed');
  }
  return { providerId, providerSource: provider.source, routing, ...credentials };
}

export function buildLocalHandlerHeaders(
  route: ResolvedSessionRoute,
  agent: AgentKind,
): {
  headers: Record<string, string>;
  headerDelete: string[];
} {
  const hostManagedAuth =
    route.routing.authStrategy === 'none' ||
    route.routing.authStrategy === 'api-key-header' ||
    route.routing.authStrategy === 'oauth-token' ||
    route.routing.authStrategy === 'provider-oauth-header';
  const initialHeaders = mergeHeadersCaseInsensitive(
    {},
    hostManagedAuth
      ? withoutClientAuthHeaders(route.routing.headerOverride)
      : (route.routing.headerOverride ?? {}),
  );
  let headers: Record<string, string> = withProviderAppAttribution(
    route.routing.upstream,
    initialHeaders,
    {},
    route.routing.headerDelete,
  );
  const headerDelete = new Set(route.routing.headerDelete ?? []);
  switch (route.routing.authStrategy) {
    case 'none':
      for (const name of CLIENT_AUTH_HEADERS) headerDelete.add(name);
      break;
    case 'api-key-header':
      {
        const decision = buildRouteDecision(route.routing, null, agent, route.apiKey);
        headers = mergeHeadersCaseInsensitive(headers, decision?.headerOverride ?? {});
        for (const name of decision?.headerDelete ?? []) headerDelete.add(name);
      }
      break;
    case 'oauth-token':
    case 'provider-oauth-header':
      setHeaderCaseInsensitive(headers, 'authorization', `Bearer ${route.oauthToken || MISSING_PROVIDER_OAUTH_TOKEN}`);
      break;
    case 'gateway-key':
    case 'oauth-passthrough':
      break;
  }
  if (agent === 'codex') {
    addUnoverriddenCodexAccountHeaderDeletes(headerDelete, headers, {
      preserveOriginator:
        route.routing.authStrategy === 'api-key-header'
        && route.routing.forceCindyCodexOriginator === true,
    });
  }
  const normalizedDelete = new Set([...headerDelete].map((name) => name.toLowerCase()));
  for (const name of Object.keys(headers)) {
    if (normalizedDelete.has(name.toLowerCase())) delete headers[name];
  }
  return { headers, headerDelete: [...headerDelete] };
}
export interface ResolvedProviderRouteDecision {
  providerId: string;
  routing: RoutingDescriptor;
  decision: RoutingDecision | null;
}

interface ProviderRouteCredentials {
  apiKey: string | null;
  oauthToken: string | null;
  forwardLifecycle?: RoutingDecision['forwardLifecycle'];
}

async function readProviderRouteCredentials(
  provider: Pick<Provider, 'id' | 'source'>,
  routing: RoutingDescriptor,
  agent: AgentKind,
): Promise<ProviderRouteCredentials> {
  const credentialProviderId =
    isCustomRoutedProvider(provider) ? storedCustomProviderId(provider.id) : provider.id;
  const apiKey =
    isCustomRoutedProvider(provider) ? customProviderKeyReader(credentialProviderId, agent) : null;
  let oauthToken: string | null = null;
  if (routing.authStrategy === 'oauth-token') {
    const { token, forwardLifecycle } = await readRoutedOAuthCredential(credentialProviderId, agent);
    return { apiKey, oauthToken: token, forwardLifecycle };
  } else if (routing.authStrategy === 'provider-oauth-header') {
    try {
      oauthToken = await providerOAuthTokenReader(provider.id, agent);
    } catch {
      oauthToken = null;
    }
  }
  return { apiKey, oauthToken };
}

export async function resolveProviderRouteDecision(
  providerId: string | null | undefined,
  agent: AgentKind,
  gatewayKey: string | null,
  wireModel?: string,
  sessionId?: string,
): Promise<ResolvedProviderRouteDecision | null> {
  const id = providerId?.trim() || null;
  if (!id) return null;
  if (isProviderRouteMutationInProgress(id)) return null;
  if (id === 'xd' && !getAppCapabilities().canUseCindyGateway) return null;
  const provider = getActiveCatalog().providers.find((p) => p.id === id);
  const routing = provider ? (sessionId ? sessionProviderRoutingForModel(sessionId, provider, agent, wireModel) : providerRoutingForModel(provider, agent, wireModel)) : null;
  if (!provider || !routing || !routingServesWireModel(routing, wireModel)) return null;
  const revision = getProviderRouteCredentialRevision(id);
  let credentials: ProviderRouteCredentials;
  try {
    credentials = await readProviderRouteCredentials(provider, routing, agent);
  } catch {
    return { providerId: id, routing, decision: oauthRefreshFailedDecision() };
  }
  if (isProviderRouteMutationInProgress(id) || getProviderRouteCredentialRevision(id) !== revision) {
    return { providerId: id, routing, decision: updatingProviderRouteDecision(id) };
  }
  const { apiKey, oauthToken, forwardLifecycle } = credentials;
  const decision = buildRouteDecision(routing, gatewayKey, agent, apiKey, oauthToken);
  if (decision && forwardLifecycle) decision.forwardLifecycle = forwardLifecycle;
  return {
    providerId: id,
    routing,
    decision: decision && wireModel && routing.requestPath
      ? { ...decision, pathOverride: routing.requestPath }
      : decision,
  };
}

export async function resolveFrozenProviderRouteDecision(
  providerId: string,
  routing: RoutingDescriptor,
  credentialRevision: number,
  agent: AgentKind,
  gatewayKey: string | null,
  wireModel?: string,
): Promise<ResolvedProviderRouteDecision | null> {
  const id = providerId.trim();
  if (!id || isProviderRouteMutationInProgress(id)) return null;
  if (getProviderRouteCredentialRevision(id) !== credentialRevision) return null;
  const provider = getActiveCatalog().providers.find((candidate) => candidate.id === id);
  if (!provider || !isCustomRoutedProvider(provider) || !provider.agents.includes(agent)) return null;
  if (!routingServesWireModel(routing, wireModel)) return null;
  if (routing.modelInterface && wireModel) assertModelInterfaceAvailable(routing.modelInterface, wireModel, getActiveCatalog().modelRegistry);
  let credentials: ProviderRouteCredentials;
  try {
    credentials = await readProviderRouteCredentials(provider, routing, agent);
  } catch {
    return { providerId: id, routing, decision: oauthRefreshFailedDecision() };
  }
  const { apiKey, oauthToken, forwardLifecycle } = credentials;
  const customHeaders = provider.source === 'user'
    ? customProviderHeaderReader(storedCustomProviderId(provider.id), agent)
    : null;
  if (
    isProviderRouteMutationInProgress(id) ||
    getProviderRouteCredentialRevision(id) !== credentialRevision
  ) {
    return null;
  }
  const hasCustomHeaders = Boolean(customHeaders && Object.keys(customHeaders).length > 0);
  if (routing.headerOverrideState && !hasCustomHeaders) return null;
  const requestRouting = hasCustomHeaders
    ? { ...routing, headerOverride: customHeaders!, headerOverrideState: 'configured' as const }
    : routing;
  const decision = buildRouteDecision(requestRouting, gatewayKey, agent, apiKey, oauthToken);
  if (decision && forwardLifecycle) decision.forwardLifecycle = forwardLifecycle;
  const dispatchGenerationValid = (): boolean => {
    if (isProviderRouteMutationInProgress(id)) return false;
    if (getProviderRouteCredentialRevision(id) !== credentialRevision) return false;
    return getActiveCatalog().providers.some(
      (candidate) =>
        candidate.id === id && isCustomRoutedProvider(candidate) && candidate.agents.includes(agent),
    );
  };
  return {
    providerId: id,
    routing,
    decision: decision ? { ...decision, dispatchGenerationValid } : decision,
  };
}

export function resolveSessionRouteDecision(
  sessionId: string,
  agent: AgentKind,
  gatewayKey: string | null,
  wireModel?: string,
): RoutingDecision | null | Promise<RoutingDecision | null> {
  const providerId = getSessionProvider(sessionId);
  const pendingDecision = resolvePendingSessionRouteDecision(sessionId, wireModel);
  if (!providerId) return pendingDecision;
  if (isProviderRouteMutationInProgress(providerId)) {
    return updatingProviderRouteDecision(providerId);
  }
  if (providerId === 'xd' && !getAppCapabilities().canUseCindyGateway) return null;
  const provider = getActiveCatalog().providers.find((p) => p.id === providerId);
  const routing = provider ? sessionProviderRoutingForModel(sessionId, provider, agent, wireModel) : null;
  if (!routing) return null;
  if (routing.disabled) return disabledProviderRouteDecision(providerId);
  if (pendingDecision) return pendingDecision;
  if (!routingServesWireModel(routing, wireModel)) return null;
  const credentialProviderId =
    isCustomRoutedProvider(provider) ? storedCustomProviderId(providerId) : providerId;
  const apiKey =
    isCustomRoutedProvider(provider) ? customProviderKeyReader(credentialProviderId, agent) : null;
  const withRequestPath = (decision: RoutingDecision | null): RoutingDecision | null =>
    decision && wireModel && routing.requestPath
      ? { ...decision, pathOverride: routing.requestPath }
      : decision;
  if (routing.authStrategy === 'oauth-token') {
    const revision = getProviderRouteCredentialRevision(providerId);
    const stillCurrent = () => !isProviderRouteMutationInProgress(providerId)
      && getProviderRouteCredentialRevision(providerId) === revision
      && getSessionProvider(sessionId) === providerId;
    return Promise.resolve().then(() => readRoutedOAuthCredential(credentialProviderId, agent)).then(({ token, forwardLifecycle }) => {
      if (!stillCurrent()) return updatingProviderRouteDecision(providerId);
      const decision = withRequestPath(buildRouteDecision(routing, gatewayKey, agent, apiKey, token));
      if (decision && forwardLifecycle) decision.forwardLifecycle = forwardLifecycle;
      return decision ? { ...decision, dispatchGenerationValid: stillCurrent } : decision;
    }).catch(() => oauthRefreshFailedDecision());
  }
  if (routing.authStrategy !== 'provider-oauth-header') {
    return withRequestPath(buildRouteDecision(routing, gatewayKey, agent, apiKey));
  }
  return Promise.resolve(providerOAuthTokenReader(providerId, agent))
    .then((token) => withRequestPath(buildRouteDecision(routing, gatewayKey, agent, apiKey, token)))
    .catch(() => withRequestPath(buildRouteDecision(routing, gatewayKey, agent, apiKey, null)));
}

function providersForModel(modelId: string, agent: AgentKind) {
  return getActiveCatalog().providers.filter(
    (provider) =>
      !isProviderRouteMutationInProgress(provider.id) &&
      (provider.id !== 'xd' || getAppCapabilities().canUseCindyGateway) &&
      provider.agents.includes(agent) &&
      Boolean(
        provider.routing[agent] &&
        !provider.routing[agent]?.disabled &&
        provider.routing[agent]?.headerOverrideState !== 'unknown',
      ) &&
      (provider.models[agent] ?? []).some((model) => model.id === modelId),
  );
}

type ConnectedDefaultProviderResolution =
  | { kind: 'provider'; provider: ProviderView }
  | { kind: 'ambiguous' }
  | { kind: 'none' };

async function connectedDefaultProviderForModel(
  modelId: string,
  agent: AgentKind,
): Promise<ConnectedDefaultProviderResolution> {
  const providers = await providerViewsReader();
  const eligible = chatEligibleSourcesForModel(providers, modelId, agent, {
    includeDisabled: true,
  });
  if (agent === 'claude-code' && eligible.length > 1) return { kind: 'ambiguous' };
  const defaultId = actualSourceIdForModel(providers, null, modelId, agent);
  const provider = eligible.find((candidate) => candidate.id === defaultId);
  return provider ? { kind: 'provider', provider } : { kind: 'none' };
}

export async function resolveConnectedDefaultProviderIdForModel(
  modelId: string,
  agent: AgentKind,
): Promise<string | null> {
  const source = await connectedDefaultProviderForModel(modelId.replace(/\[1m\]$/, ''), agent);
  if (source.kind === 'ambiguous') throw new Error('Model source is ambiguous; select a provider');
  return source.kind === 'provider' ? source.provider.id : null;
}

function implicitBridgeWire(
  routing: RoutingDescriptor | null,
  agent: AgentKind,
): RoutingDescriptor['wireProtocol'] {
  if (routing?.wireProtocol) return routing.wireProtocol;
  if (agent === 'claude-code') return 'anthropic-messages';
  if (agent === 'codex') return 'openai-responses';
  return undefined;
}

function hasImplicitLocalBridgeCandidate(modelId: string, agent: AgentKind): boolean {
  return providersForModel(modelId, agent).some((provider) => {
    const wire = implicitBridgeWire(providerRoutingForModel(provider, agent, modelId), agent);
    return wire === 'openai-chat' || wire === 'anthropic-messages' || wire === 'google-generative-ai' || (agent === 'claude-code' && wire === 'openai-responses');
  });
}

export function needsClaudeMidConversationSystemFallback(opts: {
  sessionId?: string;
  providerId?: string | null;
  wireModel: string;
}): boolean | Promise<boolean> {
  const agent = 'claude-code';
  const catalog = getActiveCatalog();
  const boundProvider = opts.providerId === undefined && opts.sessionId
    ? getSessionProvider(opts.sessionId) : opts.providerId;
  if (boundProvider) return matchesCommandCodeMessagesRoute(boundProvider, opts.wireModel, opts.sessionId);
  if (isAnthropicWireModel(opts.wireModel, anthropicCatalogModelIds(catalog))) return false;
  const model = opts.wireModel.replace(/\[1m\]$/, '');
  if (!hasImplicitLocalBridgeCandidate(model, agent)) return false;
  return connectedDefaultProviderForModel(model, agent).then(source =>
    source.kind === 'provider' && matchesCommandCodeMessagesRoute(source.provider.id, opts.wireModel),
  );
}

function matchesCommandCodeMessagesRoute(providerId: string, wireModel: string, sessionId?: string): boolean {
  const agent = 'claude-code';
  if (providerId === 'xd' || isProviderRouteMutationInProgress(providerId)) return false;
  const provider = getActiveCatalog().providers.find(p => p.id === providerId);
  if (!provider) return false;
  const modelId = routeLookupModelId(provider, wireModel);
  const routing = sessionId
    ? sessionProviderRoutingForModel(sessionId, provider, agent, modelId, { readOnly: true })
    : providerRoutingForModel(provider, agent, modelId);
  if (!routing?.upstream || routing.disabled || routing.authStrategy === 'gateway-key'
    || !routingServesWireModel(routing, modelId) || implicitBridgeWire(routing, agent) !== 'anthropic-messages') {
    return false;
  }
  const model = provider.models[agent]?.find(m => m.id === modelId);
  const api = model && modelWithInterface(model, routing.modelInterface).api;
  if (api && api !== 'anthropic-messages') return false;
  try {
    const url = new URL(joinAnthropicMessagesUrl(routing.upstream, routing.requestPath ?? '/v1/messages'));
    return url.origin === 'https://api.commandcode.ai' && url.pathname === '/provider/v1/messages';
  } catch {
    return false;
  }
}

function uniqueProviderForModel(modelId: string, agent: AgentKind) {
  const providers = providersForModel(modelId, agent);
  return providers.length === 1 ? providers[0] : null;
}

export function inferProviderIdForModel(modelId: string, agent: AgentKind): string | null {
  return uniqueProviderForModel(modelId, agent)?.id ?? null;
}

export type ImplicitLocalBridgeRouteResolution =
  | { kind: 'route'; route: ResolvedSessionRoute }
  | { kind: 'ambiguous' }
  | { kind: 'none' };

export async function resolveImplicitLocalBridgeRouteResolution(
  modelId: string,
  agent: AgentKind,
): Promise<ImplicitLocalBridgeRouteResolution> {
  const catalogModelId = modelId.replace(/\[1m\]$/, '');
  if (!hasImplicitLocalBridgeCandidate(catalogModelId, agent)) {
    return { kind: 'none' };
  }
  const source = await connectedDefaultProviderForModel(catalogModelId, agent);
  if (source.kind !== 'provider') return source;
  const lookupModelId = agent === 'claude-code' ? routeLookupModelId(source.provider, modelId) : modelId;
  const routing = providerRoutingForModel(source.provider, agent, lookupModelId);
  const wire = implicitBridgeWire(routing, agent);
  if (wire !== 'openai-chat' && wire !== 'anthropic-messages' && wire !== 'google-generative-ai' && !(agent === 'claude-code' && wire === 'openai-responses')) {
    return { kind: 'none' };
  }
  const route = await resolveProviderRouteById(source.provider.id, agent, lookupModelId);
  return route ? { kind: 'route', route } : { kind: 'none' };
}

export function resolveImplicitLocalBridgeRoute(
  modelId: string,
  agent: AgentKind,
): Promise<ResolvedSessionRoute | null> {
  return resolveImplicitLocalBridgeRouteResolution(modelId, agent).then((resolution) =>
    resolution.kind === 'route' ? resolution.route : null,
  );
}

export function resolveImplicitProviderOAuthRouteDecision(
  modelId: string,
  agent: AgentKind,
  gatewayKey: string | null,
): RoutingDecision | null | Promise<RoutingDecision | null> {
  const provider = uniqueProviderForModel(modelId, agent);
  const routing = provider?.routing[agent];
  if (!provider || !routing || routing.authStrategy !== 'provider-oauth-header') return null;
  const apiKey = isCustomRoutedProvider(provider) ? customProviderKeyReader(provider.id, agent) : null;
  const withRequestPath = (decision: RoutingDecision | null): RoutingDecision | null =>
    decision && routing.requestPath ? { ...decision, pathOverride: routing.requestPath } : decision;
  return Promise.resolve(providerOAuthTokenReader(provider.id, agent))
    .then((token) => withRequestPath(buildRouteDecision(routing, gatewayKey, agent, apiKey, token)))
    .catch(() => withRequestPath(buildRouteDecision(routing, gatewayKey, agent, apiKey, null)));
}

export function resolveProviderOAuthControlRouteDecision(
  agent: AgentKind,
  gatewayKey: string | null,
): RoutingDecision | null | Promise<RoutingDecision | null> {
  const providers = getActiveCatalog().providers.filter((provider) => {
    const routing = provider.routing[agent];
    return (
      !isProviderRouteMutationInProgress(provider.id) &&
      provider.agents.includes(agent) &&
      routing?.authStrategy === 'provider-oauth-header' &&
      (routing.wireProtocol === undefined || routing.wireProtocol === 'openai-responses')
    );
  });
  if (providers.length !== 1) return null;
  const provider = providers[0];
  const routing = provider.routing[agent];
  if (!routing) return null;
  const apiKey = isCustomRoutedProvider(provider) ? customProviderKeyReader(provider.id, agent) : null;
  return Promise.resolve(providerOAuthTokenReader(provider.id, agent))
    .then((token) => buildRouteDecision(routing, gatewayKey, agent, apiKey, token))
    .catch(() => buildRouteDecision(routing, gatewayKey, agent, apiKey, null));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function rewriteModelIdForProvider(
  providerId: string | null,
  agent: AgentKind,
  body: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!providerId) return null;
  const model = body.model;
  if (typeof model !== 'string' || model.length === 0) return null;
  const provider = getActiveCatalog().providers.find((p) => p.id === providerId);
  const stripPrefix = provider?.routing[agent]?.modelIdRewrite?.stripPrefix;
  if (!stripPrefix || !model.startsWith(stripPrefix)) return null;
  const rewritten = model.slice(stripPrefix.length);
  if (!rewritten) return null;
  return { ...body, model: rewritten };
}

export function rewriteProviderModelIdInBody(
  providerId: string | null | undefined,
  agent: AgentKind,
  body: unknown,
): Record<string, unknown> | null {
  if (!isPlainObject(body)) return null;
  return rewriteModelIdForProvider(providerId?.trim() || null, agent, body);
}

export function rewriteSessionModelIdForRoute(
  sessionId: string,
  agent: AgentKind,
  body: unknown,
): Record<string, unknown> | null {
  if (!isPlainObject(body)) return null;
  const providerId = getSessionProvider(sessionId);
  return rewriteModelIdForProvider(providerId, agent, body);
}

export function rewriteImplicitModelIdForRoute(
  agent: AgentKind,
  body: unknown,
): Record<string, unknown> | null {
  if (!isPlainObject(body)) return null;
  const model = body.model;
  if (typeof model !== 'string' || model.length === 0) return null;
  return rewriteModelIdForProvider(inferProviderIdForModel(model, agent), agent, body);
}

export function isUserProviderSession(sessionId: string, providerId = getSessionProvider(sessionId)): boolean {
  return getUserProviderIdForSession(sessionId, providerId) !== null;
}

export function getUserProviderIdForSession(sessionId: string, providerId = getSessionProvider(sessionId)): string | null {
  if (!providerId) return null;
  const provider = getActiveCatalog().providers.find((p) => p.id === providerId);
  return isCustomRoutedProvider(provider) ? providerId : null;
}

export function isHostInjectedAuthSession(sessionId: string, agent: AgentKind): boolean {
  const providerId = getSessionProvider(sessionId);
  if (!providerId) return false;
  const strategy = getActiveCatalog().providers.find((p) => p.id === providerId)?.routing[agent]
    ?.authStrategy;
  return strategy === 'provider-oauth-header' || strategy === 'oauth-token';
}
