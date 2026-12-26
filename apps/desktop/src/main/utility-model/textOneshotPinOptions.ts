import { isOpenAiSubscriptionProvider } from '@cindy/model-providers';

import {
  classifyModel,
  isModelSelectableForNewRoute,
  isModelDisabled,
  isProviderDisabled,
  type AgentKind,
  type Catalog,
  type CatalogModel,
  type ModelDisableOverrides,
  type Provider,
} from '@cindy/model-providers';

import { applyProviderOrder } from '../../shared/providerOrder.js';
import { resolveDirectTextRoute, usesDirectTextRoute } from './directTextRoute.js';
import {
  decodeCatalogModelPin,
  encodeCatalogModelPin,
} from '../../shared/catalogModelPin.js';

const ONESHOT_ROUTE_AGENTS = ['codex', 'claude-code', 'pi'] as const;

const ONESHOT_EXECUTABLE_BUILTIN_PROVIDERS = new Set(['xd', 'openai', 'xai']);

export type OneshotRoute = {
  kind: 'catalog';
  providerId?: string;
  agentKind: AgentKind;
  model: string;
};

export function encodeCatalogPin(providerId: string, agentKind: AgentKind, model: string): string {
  if (agentKind !== 'codex' && agentKind !== 'claude-code' && agentKind !== 'pi') {
    throw new Error(`unsupported catalog pin agent: ${agentKind}`);
  }
  return encodeCatalogModelPin({ providerId, agentKind, model });
}

export function decodeCatalogPin(
  raw: string,
): { providerId: string; agentKind: AgentKind; model: string } | null {
  const route = decodeCatalogModelPin(raw);
  return route?.agentDeviceId ? null : route;
}

function isRoutableForOneshot(provider: Provider, agentKind: AgentKind): boolean {
  if (!provider.agents.includes(agentKind)) return false;
  const routing = provider.routing[agentKind];
  if (!routing || routing.disabled) return false;
  if (provider.auth.native === 'claude') return false;
  if (isOpenAiSubscriptionProvider(provider) || provider.auth.native === 'xai') return true;
  if (provider.source === 'builtin') return ONESHOT_EXECUTABLE_BUILTIN_PROVIDERS.has(provider.id);
  if (agentKind === 'claude-code') {
    if (routing.wireProtocol !== undefined && routing.wireProtocol !== 'anthropic-messages') return false;
  } else if (
    (routing.wireProtocol === 'anthropic-messages' && agentKind === 'codex')
    || routing.wireProtocol === 'google-generative-ai'
  ) return false;
  return (
    (routing.authStrategy === 'api-key-header'
      || routing.authStrategy === 'oauth-token'
      || routing.authStrategy === 'none')
    && typeof routing.upstream === 'string'
    && routing.upstream.length > 0
  );
}

function isChatModel(model: CatalogModel, provider: Provider): boolean {
  return isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' });
}

const AGENT_LABEL: Record<AgentKind, string> = {
  codex: 'Codex',
  'claude-code': 'Claude Code',
  pi: 'Pi',
};

function routingForRenderer(routing: Provider['routing']): Provider['routing'] {
  return Object.fromEntries(
    Object.entries(routing).map(([agent, descriptor]) => {
      if (!descriptor) return [agent, descriptor];
      const { headerOverride: _secretHeaders, ...safeDescriptor } = descriptor;
      return [agent, safeDescriptor];
    }),
  ) as Provider['routing'];
}

export interface TextOneshotPinOption {
  id: string;
  label: string;
  group: string;
  providerId: string;
  agentKind: AgentKind;
  modelId: string;
  modelName: string;
  defaultEnabled?: boolean;
  icon?: string;
  budget: boolean;
  subscription: boolean;
  routing?: Provider['routing'];
  agentSuffix: string;
}

function orderedProviders(catalog: Catalog, providerOrder: readonly string[] | undefined): Provider[] {
  return applyProviderOrder(
    catalog.providers,
    providerOrder && providerOrder.length > 0 ? providerOrder : ['xd'],
  );
}

function displayOrderedModels(models: readonly CatalogModel[]): CatalogModel[] {
  return [...models].sort(
    (a, b) => (a.sortOrder ?? Number.POSITIVE_INFINITY) - (b.sortOrder ?? Number.POSITIVE_INFINITY),
  );
}

export function displayProviderName(provider: Provider): string {
  return provider.id === 'xd' && !provider.name?.startsWith('Cindy AI · ')
    ? 'Cindy AI' : provider.name;
}

export type OneshotCredentialProbe = (provider: Provider, agentKind: AgentKind) => boolean;

export function buildTextOneshotPinOptions(
  catalog: Catalog,
  overrides: ModelDisableOverrides | undefined,
  providerOrder?: readonly string[],
  hasCredential?: OneshotCredentialProbe,
  purpose: 'plugin' | 'auxiliary' = 'plugin',
): TextOneshotPinOption[] {
  const entries: { provider: Provider; agentKind: AgentKind; model: CatalogModel; direct: boolean }[] = [];
  const seenRoutes = new Set<string>();
  for (const provider of orderedProviders(catalog, providerOrder)) {
    if (isProviderDisabled(overrides, provider.id)) continue;
    const direct = purpose === 'auxiliary' && usesDirectTextRoute(provider);
    const agents: readonly AgentKind[] = direct ? ['codex', 'claude-code', 'pi'] : ONESHOT_ROUTE_AGENTS;
    for (const agentKind of agents) {
      if (!direct && !isRoutableForOneshot(provider, agentKind)) continue;
      if (hasCredential && !hasCredential(provider, agentKind)) continue;
      for (const model of displayOrderedModels(provider.models[agentKind] ?? [])) {
        if (direct && !resolveDirectTextRoute(provider, agentKind, model)) continue;
        if (!isChatModel(model, provider)) continue;
        if (isModelDisabled(overrides, provider.id, model.id)) continue;
        const routeKey = `${provider.id}\n${agentKind}\n${model.id}`;
        if (seenRoutes.has(routeKey)) continue;
        seenRoutes.add(routeKey);
        entries.push({ provider, agentKind, model, direct });
      }
    }
  }
  return entries.map((e) => {
    const providerName = displayProviderName(e.provider);
    const base = `${e.model.name} · ${providerName}`;
    return {
      id: encodeCatalogModelPin({ providerId: e.provider.id, agentKind: e.agentKind, model: e.model.id }),
      label: `${AGENT_LABEL[e.agentKind]} · ${base}`,
      group: providerName,
      providerId: e.provider.id,
      agentKind: e.agentKind,
      modelId: e.model.id,
      modelName: e.model.name,
      ...(e.direct
        ? { defaultEnabled: e.model.userModelConfig?.defaultEnabled ?? true }
        : e.model.defaultEnabled !== undefined ? { defaultEnabled: e.model.defaultEnabled } : {}),
      ...(e.model.icon !== undefined ? { icon: e.model.icon } : {}),
      budget: classifyModel(e.model) === 'gpt-budget',
      subscription: e.provider.access?.kind === 'subscription',
      ...(e.provider.routing !== undefined ? { routing: routingForRenderer(e.provider.routing) } : {}),
      agentSuffix: AGENT_LABEL[e.agentKind],
    };
  });
}

export function resolveOneshotCatalogModel(
  catalog: Catalog,
  overrides: ModelDisableOverrides | undefined,
  modelId: string,
  providerOrder?: readonly string[],
  hasCredential?: OneshotCredentialProbe,
): { providerId: string; agentKind: AgentKind; model: string } | null {
  const wanted = modelId.trim();
  if (!wanted) return null;
  for (const provider of orderedProviders(catalog, providerOrder)) {
    if (isProviderDisabled(overrides, provider.id)) continue;
    for (const agentKind of ONESHOT_ROUTE_AGENTS) {
      if (!isRoutableForOneshot(provider, agentKind)) continue;
      if (hasCredential && !hasCredential(provider, agentKind)) continue;
      const hit = (provider.models[agentKind] ?? []).find(
        (m) => m.id === wanted && isChatModel(m, provider) && !isModelDisabled(overrides, provider.id, m.id),
      );
      if (hit) return { providerId: provider.id, agentKind, model: hit.id };
    }
  }
  return null;
}

export function resolveOneshotSessionRoute(
  catalog: Catalog,
  overrides: ModelDisableOverrides | undefined,
  session: { providerId?: string | null; agentKind?: string | null; model?: string | null },
  hasCredential?: OneshotCredentialProbe,
): { providerId: string; agentKind: AgentKind; model: string } | null {
  const explicitProviderId = session.providerId?.trim() ?? '';
  const wanted = session.model?.trim() ?? '';
  if (!explicitProviderId || !wanted || !session.agentKind || session.agentKind === 'acp') return null;

  const agentKind: AgentKind | null =
    session.agentKind === 'cc' || session.agentKind === 'claude-code'
      ? 'claude-code'
      : session.agentKind === 'codex' || session.agentKind === 'pi'
        ? session.agentKind
        : null;
  if (!agentKind) return null;

  const provider = catalog.providers.find((p) => p.id === explicitProviderId);
  if (!provider || isProviderDisabled(overrides, provider.id)) return null;
  if (!isRoutableForOneshot(provider, agentKind)) return null;
  if (hasCredential && !hasCredential(provider, agentKind)) return null;

  const hit = (provider.models[agentKind] ?? []).find(
    (m) => m.id === wanted && isChatModel(m, provider) && !isModelDisabled(overrides, provider.id, m.id),
  );
  if (!hit) return null;

  if (usesDirectTextRoute(provider)) {
    const directRoute = resolveDirectTextRoute(provider, agentKind, hit);
    if (!directRoute || directRoute.disabled || !directRoute.upstream || directRoute.wireProtocol === 'google-generative-ai') {
      return null;
    }
  }

  return { providerId: provider.id, agentKind, model: hit.id };
}
