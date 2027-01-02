import { createHash } from 'node:crypto';

import {
  buildUserProvider,
  isCustomRoutedProvider,
  isOrganizationManagedProvider,
  storedCustomProviderId,
  type Catalog,
  type CustomProviderConfig,
  type Effort,
  type Provider,
  type RoutingDescriptor,
} from '@cindy/model-providers';

import {
  CODEX_GATEWAY_ENV_KEY,
  CODEX_PROVIDER_OAUTH_PLACEHOLDER_KEY,
  type CodexProxySpawnAuthMode,
} from './codex-gateway-config.js';
import { getProviderRouteCredentialRevision } from './provider-route.js';

export const CODEX_IMAGE_GENERATION_ACTOR_HEADER = 'x-openai-actor-authorization';
export const CODEX_IMAGE_GENERATION_ACTOR_VALUE = 'local-image-extension';
export const CODEX_CUSTOM_PROVIDER_ROUTE_ROOT = '/_cindy/custom-provider';
const RETIRED_IMAGE_GENERATION_ROUTE_ROOT = '/_cindy/imagegen';
const RETIRED_IMAGE_GENERATION_PROVIDER_PREFIX = 'cindy_imagegen_';

export interface CodexCustomProviderCapabilities {
  readonly imageGeneration?: boolean;
  readonly [capability: string]: boolean | undefined;
}

export interface CodexCustomProviderRoute {
  providerId: string;
  routeId: string;
  modelProviderId: string;
  capabilities: CodexCustomProviderCapabilities;
  responseModels: readonly string[];
  routing: RoutingDescriptor;
  responseRoutingByModel: Readonly<Record<string, RoutingDescriptor>>;
  responseEffortsByModel: Readonly<Record<string, readonly Effort[]>>;
  credentialRevision: number;
}

let appliedCustomProviderRoutes: readonly CodexCustomProviderRoute[] = [];
const scopedAppliedCustomProviderRoutes = new Map<string, readonly CodexCustomProviderRoute[]>();

export function registerCodexScopedCustomProviderRoutes(
  scopeKey: string,
  routes: readonly CodexCustomProviderRoute[],
): () => void {
  const snapshot = [...routes];
  scopedAppliedCustomProviderRoutes.set(scopeKey, snapshot);
  return () => {
    if (scopedAppliedCustomProviderRoutes.get(scopeKey) === snapshot) {
      scopedAppliedCustomProviderRoutes.delete(scopeKey);
    }
  };
}

export function setCodexAppliedCustomProviderRoutes(
  routes: readonly CodexCustomProviderRoute[],
): void {
  appliedCustomProviderRoutes = [...routes];
}

export function findCodexAppliedCustomProviderRoute(
  routeId: string,
): CodexCustomProviderRoute | undefined {
  return appliedCustomProviderRoutes.find((route) => route.routeId === routeId);
}

export function hasCodexAppliedCustomProviderCapability(
  providerId: string,
  capability: keyof CodexCustomProviderCapabilities,
): boolean {
  const storedProviderId = storedCustomProviderId(providerId);
  return [...appliedCustomProviderRoutes, ...Array.from(scopedAppliedCustomProviderRoutes.values()).flat()].some(
    (route) =>
      storedCustomProviderId(route.providerId) === storedProviderId &&
      route.capabilities[capability] === true,
  );
}

function stableRouteId(providerId: string): string {
  return createHash('sha256').update(providerId, 'utf8').digest('hex').slice(0, 20);
}

function effectiveModelWireProtocol(
  model: { route?: { wireProtocol: string } },
  routing: RoutingDescriptor,
): string {
  return model.route?.wireProtocol ?? routing.wireProtocol ?? 'openai-responses';
}

function frozenRoutingDescriptor(
  routing: RoutingDescriptor,
  keepImageModel: boolean,
): RoutingDescriptor {
  const frozen = {
    ...routing,
    ...(keepImageModel && routing.imageModel ? { imageModel: { ...routing.imageModel } } : {}),
  };
  if (!keepImageModel) delete frozen.imageModel;
  delete frozen.headerOverride;
  delete frozen.supportsImageGeneration;
  delete frozen.supportsWebSockets;
  delete frozen.modelsUrl;
  return frozen;
}

function routeForProvider(provider: Provider): CodexCustomProviderRoute | null {
  if (!isCustomRoutedProvider(provider) || !provider.agents.includes('codex')) return null;
  const routing = provider.routing.codex;
  if (!routing || routing.disabled || routing.headerOverrideState === 'unknown') return null;
  const capabilities: CodexCustomProviderCapabilities = {
    ...(routing.supportsImageGeneration === true ? { imageGeneration: true } : {}),
    ...(routing.supportsWebSockets === true ? { websockets: true } : {}),
  };
  if (!Object.values(capabilities).some((enabled) => enabled === true)) return null;
  const responseModels = (provider.models.codex ?? []).filter(
    (model) => effectiveModelWireProtocol(model, routing) === 'openai-responses',
  );
  const responseModelIds = responseModels.map((model) => model.id);
  if (responseModelIds.length === 0) return null;
  const routeId = stableRouteId(storedCustomProviderId(provider.id));
  const frozenRouting = frozenRoutingDescriptor(routing, isOrganizationManagedProvider(provider));
  return {
    providerId: provider.id,
    routeId,
    modelProviderId: `cindy_custom_${routeId}`,
    capabilities,
    responseModels: responseModelIds,
    credentialRevision: getProviderRouteCredentialRevision(provider.id),
    routing: frozenRouting,
    responseEffortsByModel: Object.fromEntries(
      responseModels.map(model => [model.id, [...model.efforts]]),
    ),
    responseRoutingByModel: Object.fromEntries(
      responseModels.map((model) => {
        const inherited = { ...frozenRouting };
        if (
          provider.source === 'user'
          && effectiveModelWireProtocol(model, routing) === 'openai-responses'
          && frozenRouting.authStrategy !== 'oauth-passthrough'
          && inherited.supportsResponsesCustomTools === undefined
        ) {
          inherited.supportsResponsesCustomTools = false;
        }
        if (!model.route) return [model.id, inherited];
        delete inherited.requestPath;
        return [
          model.id,
          {
            ...inherited,
            ...(model.selectedInterface ? { modelInterface: model.selectedInterface } : {}),
            upstream: model.route.baseUrl,
            wireProtocol: model.route.wireProtocol,
            ...(model.route.requestPath ? { requestPath: model.route.requestPath } : {}),
          },
        ];
      }),
    ),
  };
}

export function codexCustomProviderConfigSignature(config: CustomProviderConfig): string {
  const codexRuntime = config.runtimes.codex;
  if (codexRuntime?.supportsImageGeneration !== true && codexRuntime?.supportsWebSockets !== true) return '';
  const route = routeForProvider(buildUserProvider(config));
  if (!route) return '';
  return createHash('sha256')
    .update(
      JSON.stringify({
        providerId: route.providerId,
        modelProviderId: route.modelProviderId,
        capabilities: Object.fromEntries(
          Object.entries(route.capabilities).sort(([left], [right]) =>
            left.localeCompare(right),
          ),
        ),
        responseModels: [...route.responseModels].sort(),
        responseEffortsByModel: Object.fromEntries(
          Object.entries(route.responseEffortsByModel).sort(([left], [right]) => left.localeCompare(right)),
        ),
        routing: route.routing,
        responseRoutingByModel: Object.fromEntries(
          Object.entries(route.responseRoutingByModel).sort(([left], [right]) =>
            left.localeCompare(right),
          ),
        ),
      }),
      'utf8',
    )
    .digest('hex');
}

export function toCodexCustomProviderHostRoutes(
  routes: readonly CodexCustomProviderRoute[],
): Array<
  Pick<
    CodexCustomProviderRoute,
    'providerId' | 'modelProviderId' | 'capabilities' | 'responseModels'
  >
> {
  return routes.map(({ providerId, modelProviderId, capabilities, responseModels }) => ({
    providerId,
    modelProviderId,
    capabilities: { ...capabilities },
    responseModels: [...responseModels],
  }));
}

export function deriveCodexCustomProviderRoutes(catalog: Catalog): CodexCustomProviderRoute[] {
  return catalog.providers.flatMap((provider) => {
    const route = routeForProvider(provider);
    return route ? [route] : [];
  });
}

export function codexCustomProviderRoutesSignature(
  routes: readonly CodexCustomProviderRoute[],
): string {
  const snapshot = routes
    .map((route) => ({
      providerId: route.providerId,
      modelProviderId: route.modelProviderId,
      capabilities: Object.fromEntries(
        Object.entries(route.capabilities).sort(([left], [right]) => left.localeCompare(right)),
      ),
      responseModels: [...route.responseModels].sort(),
      routing: route.routing,
      responseRoutingByModel: route.responseRoutingByModel,
      responseEffortsByModel: route.responseEffortsByModel,
      credentialRevision: route.credentialRevision,
    }))
    .sort((left, right) => left.modelProviderId.localeCompare(right.modelProviderId));
  return snapshot.length === 0
    ? ''
    : createHash('sha256').update(JSON.stringify(snapshot), 'utf8').digest('hex');
}

export function codexCustomProviderRouteSignature(catalog: Catalog): string {
  return codexCustomProviderRoutesSignature(deriveCodexCustomProviderRoutes(catalog));
}

export function resolveCodexCustomProviderModelProviderId(
  routes: readonly CodexCustomProviderRoute[],
  providerId: string | null | undefined,
  model: string | null | undefined,
): string | null {
  if (!providerId || !model) return null;
  const route = routes.find((candidate) => candidate.providerId === providerId);
  return route?.responseModels.includes(model) ? route.modelProviderId : null;
}

export interface CodexAppliedCustomProviderIdentityInput {
  agentKind: string;
  remoteHostId?: string | null;
  currentCodexProxyActive?: boolean | null;
  currentThreadModelProviderId?: string | null;
  targetProviderId?: string | null;
  targetModel?: string | null;
}

export function crossesCodexAppliedCustomProviderIdentity(
  input: CodexAppliedCustomProviderIdentityInput,
): boolean {
  if (input.agentKind !== 'codex' || input.remoteHostId || input.currentCodexProxyActive !== true) {
    return false;
  }

  const actual = input.currentThreadModelProviderId?.trim() || null;
  const appliedRoutes = [...appliedCustomProviderRoutes, ...Array.from(scopedAppliedCustomProviderRoutes.values()).flat()];
  const target = resolveCodexCustomProviderModelProviderId(
    appliedRoutes,
    input.targetProviderId?.trim() || null,
    input.targetModel?.trim() || null,
  );
  const actualIsAppliedCustomProviderIdentity = appliedRoutes.some(
    (route) => route.modelProviderId === actual,
  );
  const actualIsRetiredPrototypeIdentity =
    actual?.startsWith(RETIRED_IMAGE_GENERATION_PROVIDER_PREFIX) === true;

  return target !== null
    ? actual !== target
    : actualIsAppliedCustomProviderIdentity || actualIsRetiredPrototypeIdentity;
}

export function isAppliedCodexCustomProviderIdentity(providerId: string | null | undefined): boolean {
  const actual = providerId?.trim() || null;
  if (actual === null) return false;
  return [...appliedCustomProviderRoutes, ...Array.from(scopedAppliedCustomProviderRoutes.values()).flat()].some(
    (route) => route.modelProviderId === actual,
  );
}

export function buildCodexCustomProviderArgs(
  proxyEndpoint: string,
  authMode: CodexProxySpawnAuthMode,
  routes: readonly CodexCustomProviderRoute[],
): { extraArgs: string[]; extraEnv: Record<string, string> } {
  const endpoint = proxyEndpoint.replace(/\/+$/, '');
  const extraArgs: string[] = [];
  for (const route of routes) {
    const baseUrl = `${endpoint}${CODEX_CUSTOM_PROVIDER_ROUTE_ROOT}/${route.routeId}`;
    const p = route.modelProviderId;
    extraArgs.push(
      '-c',
      `model_providers.${p}.name="Cindy Custom Provider"`,
      '-c',
      `model_providers.${p}.base_url="${baseUrl}"`,
      '-c',
      `model_providers.${p}.wire_api="responses"`,
      '-c',
      `model_providers.${p}.env_key="${CODEX_GATEWAY_ENV_KEY}"`,
      '-c',
      `model_providers.${p}.supports_websockets=${route.capabilities.websockets === true}`,
    );
    if (route.capabilities.imageGeneration === true) {
      extraArgs.push(
        '-c',
        `model_providers.${p}.http_headers={ ${CODEX_IMAGE_GENERATION_ACTOR_HEADER} = "${CODEX_IMAGE_GENERATION_ACTOR_VALUE}" }`,
      );
    }
  }
  return {
    extraArgs,
    extraEnv:
      authMode === 'oauth-bearer'
        ? { [CODEX_GATEWAY_ENV_KEY]: CODEX_PROVIDER_OAUTH_PLACEHOLDER_KEY }
        : {},
  };
}

export type ParsedCodexCustomProviderPath =
  | { kind: 'not-custom-provider-route' }
  | { kind: 'invalid' }
  | { kind: 'route'; routeId: string; upstreamPath: string; pathKind: 'responses' | 'images' };

interface RawRequestTarget {
  pathname: string;
  search: string;
  hasFragment: boolean;
}

function splitRawRequestTarget(rawUrl: string): RawRequestTarget | null {
  let target = rawUrl;
  const absoluteMatch = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.exec(target);
  if (absoluteMatch) {
    const authorityStart = absoluteMatch[0].length;
    const pathStart = target.slice(authorityStart).search(/[/?#\\]/);
    if (pathStart < 0) return { pathname: '/', search: '', hasFragment: false };
    target = target.slice(authorityStart + pathStart);
    if (!target.startsWith('/')) target = `/${target}`;
  }
  if (!target.startsWith('/')) return null;
  const fragmentIndex = target.indexOf('#');
  const beforeFragment = fragmentIndex < 0 ? target : target.slice(0, fragmentIndex);
  const queryIndex = beforeFragment.indexOf('?');
  return {
    pathname: queryIndex < 0 ? beforeFragment : beforeFragment.slice(0, queryIndex),
    search: queryIndex < 0 ? '' : beforeFragment.slice(queryIndex),
    hasFragment: fragmentIndex >= 0,
  };
}

function decodePercentBytesForOwnership(pathname: string): string {
  return pathname.replace(/%([0-9A-Fa-f]{2})/g, (_match, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

function beginsWithCustomProviderNamespace(segments: readonly string[]): boolean {
  return (
    segments[0] === '_cindy' &&
    (segments[1] === 'custom-provider' ||
      segments[1] === RETIRED_IMAGE_GENERATION_ROUTE_ROOT.slice('/_cindy/'.length))
  );
}

export function isCodexCustomProviderNamespacePath(rawUrl: string): boolean {
  const target = splitRawRequestTarget(rawUrl);
  if (!target) return false;
  const decoded = decodePercentBytesForOwnership(target.pathname).replace(/\\/g, '/').toLowerCase();
  const lexicalSegments = decoded.split('/').filter((segment) => segment && segment !== '.');
  if (beginsWithCustomProviderNamespace(lexicalSegments)) return true;

  const semanticSegments: string[] = [];
  for (const segment of decoded.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') semanticSegments.pop();
    else semanticSegments.push(segment);
  }
  return beginsWithCustomProviderNamespace(semanticSegments);
}

export function parseCodexCustomProviderPath(rawUrl: string): ParsedCodexCustomProviderPath {
  const owned = isCodexCustomProviderNamespacePath(rawUrl);
  const target = splitRawRequestTarget(rawUrl);
  if (!target || target.hasFragment) {
    return owned ? { kind: 'invalid' } : { kind: 'not-custom-provider-route' };
  }
  const { pathname, search } = target;
  if (!pathname.startsWith(`${CODEX_CUSTOM_PROVIDER_ROUTE_ROOT}/`)) {
    return isCodexCustomProviderNamespacePath(rawUrl)
      ? { kind: 'invalid' }
      : { kind: 'not-custom-provider-route' };
  }
  const rest = pathname.slice(CODEX_CUSTOM_PROVIDER_ROUTE_ROOT.length + 1);
  const slash = rest.indexOf('/');
  if (slash <= 0) return { kind: 'invalid' };
  const routeId = rest.slice(0, slash);
  const upstreamPath = rest.slice(slash);
  if (!/^[a-f0-9]{20}$/.test(routeId)) return { kind: 'invalid' };
  const pathKind =
    upstreamPath === '/responses'
      ? 'responses'
      : upstreamPath === '/images/generations' || upstreamPath === '/images/edits'
        ? 'images'
        : null;
  if (!pathKind) return { kind: 'invalid' };
  return { kind: 'route', routeId, upstreamPath: `${upstreamPath}${search}`, pathKind };
}

export function relativeProviderRequestPath(upstream: string, requestPath: string): string | null {
  let basePath: string;
  try {
    basePath = new URL(upstream).pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
  const queryIndex = requestPath.indexOf('?');
  const pathname = queryIndex >= 0 ? requestPath.slice(0, queryIndex) : requestPath;
  const query = queryIndex >= 0 ? requestPath.slice(queryIndex) : '';
  if (!pathname.startsWith('/') || pathname.startsWith('//')) return null;
  if (basePath && (pathname === basePath || pathname.startsWith(`${basePath}/`))) {
    return `${pathname.slice(basePath.length) || '/'}${query}`;
  }
  return requestPath;
}
