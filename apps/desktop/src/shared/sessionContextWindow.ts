import { catalogModelIdCandidates, type AgentKind, type Catalog, type CatalogModel, type Provider } from '@cindy/model-providers';
import { dbToMakerAgentKind } from './agentKindConversion';
import { MANAGED_LLAMACPP_PROVIDER_ID } from './llamaCpp';

type CustomContextLimitProvider = Pick<Provider, 'id' | 'source' | 'auth' | 'subscriptionPool'> & {
  subscriptionPoolAlias?: boolean;
  subscriptionAccountPool?: string;
};

export function allowsCustomModelContextLimitOverride(
  provider: CustomContextLimitProvider | null | undefined,
): boolean {
  if (!provider || provider.source !== 'user') return false;
  if (provider.id === 'xd' || provider.id === 'cindy' || provider.id === MANAGED_LLAMACPP_PROVIDER_ID) return false;
  if (provider.auth?.native) return false;
  if (provider.subscriptionPool || provider.subscriptionAccountPool || provider.subscriptionPoolAlias) return false;
  if (
    provider.auth?.method === 'oauth' &&
    (provider.id === 'openai' || provider.id === 'anthropic' || provider.id === 'xai')
  ) {
    return false;
  }
  return true;
}

export function findContextWindowModels(provider: Provider, agent: AgentKind, modelId: string): CatalogModel[] {
  const ids = catalogModelIdCandidates(modelId, provider.routing?.[agent]?.modelIdRewrite?.stripPrefix, { exact: true });
  for (const id of ids) {
    const matches = (provider.models[agent] ?? []).filter(model => model.id === id);
    if (matches.length) return matches;
  }
  return [];
}

export interface ContextWindowSession {
  agentKind?: string | null;
  model?: string | null;
  providerId?: string | null;
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
}

export function resolveVerifiedContextWindow(
  catalog: Pick<Catalog, 'providers'>,
  agent: AgentKind,
  providerId: string | null | undefined,
  modelId: string,
  workingBudget?: number | null,
): number | null {
  const candidates: CatalogModel[] = [];
  for (const provider of catalog.providers) {
    if (provider.routing[agent]?.disabled === true) continue;
    if (providerId && provider.id !== providerId) continue;
    candidates.push(...findContextWindowModels(provider, agent, modelId));
  }
  if (candidates.length !== 1) return null;
  const only = candidates[0];
  if (only.contextWindowVerified !== true) return null;
  if (!Number.isFinite(only.contextWindow) || only.contextWindow <= 0) return null;
  const maximum = typeof only.contextWindowMax === 'number' &&
    Number.isFinite(only.contextWindowMax) && only.contextWindowMax > 0
    ? only.contextWindowMax : only.contextWindow;
  const budget = typeof workingBudget === 'number' && Number.isFinite(workingBudget) && workingBudget > 0
    ? workingBudget : only.contextWindow;
  return Math.min(budget, maximum);
}

export function resolveConfiguredContextWindowValue(input: {
  catalog: Pick<Catalog, 'providers'>;
  agent: AgentKind;
  sourceProviderId: string | null | undefined;
  modelId: string;
  sessionBudget?: number | null;
  modelLimit?: number | null;
  verification?: 'required';
  allowCustomModelLimitOverride?: boolean;
}): number | null {
  const {
    catalog,
    agent,
    sourceProviderId,
    modelId,
    sessionBudget,
    modelLimit,
    verification,
    allowCustomModelLimitOverride,
  } = input;
  const matches = catalog.providers
    .filter(provider => provider.id === sourceProviderId && provider.routing?.[agent]?.disabled !== true)
    .flatMap(provider => findContextWindowModels(provider, agent, modelId).map(model => ({ provider, model })));
  const rows = matches.map(match => match.model);
  const requested = typeof sessionBudget === 'number' && Number.isFinite(sessionBudget) && sessionBudget > 0
    ? Math.round(sessionBudget) : null;
  const explicitModelLimit = typeof modelLimit === 'number' && Number.isFinite(modelLimit) && modelLimit > 0
    ? Math.round(modelLimit) : null;
  if (
    allowCustomModelLimitOverride !== false &&
    matches.length === 1 &&
    explicitModelLimit !== null &&
    allowsCustomModelContextLimitOverride(matches[0]!.provider)
  ) {
    return requested !== null ? Math.min(requested, explicitModelLimit) : explicitModelLimit;
  }
  const declaredMax = rows.length === 1
    && typeof rows[0]!.contextWindowMax === 'number'
    && Number.isFinite(rows[0]!.contextWindowMax)
    && rows[0]!.contextWindowMax > 0
    ? Math.round(rows[0]!.contextWindowMax)
    : null;
  const clampedByCatalog = requested !== null && declaredMax !== null
    ? Math.min(requested, declaredMax) : requested;
  const limit = modelLimit === undefined ? null : modelLimit;
  const budget = clampedByCatalog === null ? limit : limit === null ? clampedByCatalog : Math.min(clampedByCatalog, limit);
  const budgetValue = typeof budget === 'number' && Number.isFinite(budget) && budget > 0 ? budget : null;
  const verified = resolveVerifiedContextWindow(catalog, agent, sourceProviderId, modelId, budget);
  if (verified !== null) return verified;
  if (verification === 'required') {
    return rows.length === 1 && limit !== null && budgetValue !== null ? budgetValue : null;
  }
  if (budgetValue === null) return null;
  return rows.length === 1 && rows[0]!.contextWindowVerified !== true ? budgetValue : null;
}

export function resolveConfiguredMaxEffectiveWindow(input: {
  catalog: Pick<Catalog, 'providers'>;
  agent: AgentKind;
  sourceProviderId: string | null | undefined;
  modelId: string;
  modelLimit?: number | null;
  allowCustomModelLimitOverride?: boolean;
}): number | null {
  const { catalog, agent, sourceProviderId, modelId, modelLimit, allowCustomModelLimitOverride } = input;
  const matches = catalog.providers
    .filter(provider => provider.id === sourceProviderId && provider.routing?.[agent]?.disabled !== true)
    .flatMap(provider => findContextWindowModels(provider, agent, modelId).map(model => ({ provider, model })));
  const explicitModelLimit = typeof modelLimit === 'number' && Number.isFinite(modelLimit) && modelLimit > 0
    ? Math.round(modelLimit) : null;
  if (
    allowCustomModelLimitOverride !== false &&
    matches.length === 1 &&
    explicitModelLimit !== null &&
    allowsCustomModelContextLimitOverride(matches[0]!.provider)
  ) {
    return explicitModelLimit;
  }
  return resolveVerifiedContextWindow(
    catalog, agent, sourceProviderId, modelId, Number.MAX_SAFE_INTEGER,
  );
}

export function resolveRemoteContextWindow(input: {
  catalog: Pick<Catalog, 'providers'>;
  agent: AgentKind;
  providerId: string | null | undefined;
  modelId: string;
  workingBudget?: number | null;
  isProviderShare: boolean;
}): number | null {
  const { catalog, agent, providerId, modelId, workingBudget, isProviderShare } = input;
  if (!isProviderShare && providerId) {
    const matches = catalog.providers
      .filter(provider => provider.id === providerId && provider.routing?.[agent]?.disabled !== true)
      .flatMap(provider => findContextWindowModels(provider, agent, modelId).map(model => ({ provider, model })));
    const override = matches.length === 1 ? matches[0]!.model.contextWindowOverride : undefined;
    if (
      matches.length === 1 &&
      allowsCustomModelContextLimitOverride(matches[0]!.provider) &&
      typeof override === 'number' &&
      Number.isFinite(override) &&
      override > 0
    ) {
      return resolveConfiguredContextWindowValue({
        catalog,
        agent,
        sourceProviderId: providerId,
        modelId,
        sessionBudget: workingBudget,
        modelLimit: override,
        verification: 'required',
      });
    }
  }
  return resolveVerifiedContextWindow(catalog, agent, providerId, modelId, workingBudget);
}

export function resolveShareClientDefaultWindow(clientLimit: number | null, catalogDefault: number | null, catalogMax: number | null): number | null {
  if (clientLimit === null || !Number.isFinite(clientLimit) || clientLimit <= 0) return catalogDefault;
  const rounded = Math.round(clientLimit);
  return catalogMax === null ? rounded : Math.min(rounded, catalogMax);
}

export function resolveRouteContextWindowBounds(
  catalog: Pick<Catalog, 'providers'>,
  agent: AgentKind,
  providerId: string | null | undefined,
  modelId: string,
  source: 'catalog' | 'remote' | 'share' = 'catalog',
  options?: { allowCustomModelLimitOverride?: boolean },
): { providerId: string; defaultWindow: number; maxWindow: number | null } | null {
  const candidates: { provider: Provider; providerId: string; model: CatalogModel }[] = [];
  for (const provider of catalog.providers) {
    if (provider.routing[agent]?.disabled === true) continue;
    if (providerId && provider.id !== providerId) continue;
    for (const model of findContextWindowModels(provider, agent, modelId)) {
      candidates.push({ provider, providerId: provider.id, model });
    }
  }
  if (candidates.length !== 1) return null;
  const { provider, providerId: sourceProviderId, model } = candidates[0];
  const contextWindow = Number.isFinite(model.contextWindow) && model.contextWindow > 0
    ? Math.round(model.contextWindow)
    : null;
  const declaredMax = typeof model.contextWindowMax === 'number' &&
    Number.isFinite(model.contextWindowMax) && model.contextWindowMax > 0
      ? Math.round(model.contextWindowMax)
      : null;
  const maxWindow = declaredMax ?? (model.contextWindowVerified === true ? contextWindow : null);
  const override = model.contextWindowOverride;
  const validOverride = typeof override === 'number' && Number.isFinite(override) && override > 0
    ? Math.round(override)
    : null;
  const customOverride = options?.allowCustomModelLimitOverride !== false
    && validOverride !== null
    && allowsCustomModelContextLimitOverride(provider);
  if (validOverride !== null && (source === 'remote' || source === 'share')) {
    const effective = source === 'remote' && customOverride
      ? validOverride
      : Math.min(validOverride, maxWindow ?? validOverride);
    return {
      providerId: sourceProviderId,
      defaultWindow: effective,
      maxWindow: source === 'share' ? (maxWindow ?? effective) : effective,
    };
  }
  if (customOverride && source === 'catalog') {
    return {
      providerId: sourceProviderId,
      defaultWindow: validOverride,
      maxWindow: validOverride,
    };
  }
  const anchor = maxWindow ?? contextWindow;
  if (anchor === null) return null;
  const defaultWindow = contextWindow === null ? anchor : Math.min(contextWindow, anchor);
  return { providerId: sourceProviderId, defaultWindow, maxWindow };
}

export function resolveSessionContextWindow(
  catalog: Pick<Catalog, 'providers'>,
  session: ContextWindowSession,
): number | null {
  if (!session.model || session.agentKind === 'pi' || session.agentKind === 'codex') return null;
  return resolveVerifiedContextWindow(
    catalog,
    dbToMakerAgentKind(session.agentKind),
    session.providerId,
    session.model,
  );
}

export function projectSessionContextWindow<
  T extends ContextWindowSession & { contextWindow: number; contextWindowRuntime?: number | null },
>(session: T, resolve?: (session: ContextWindowSession) => number | null): T {
  if (Number.isFinite(session.contextWindow) && session.contextWindow > 0 &&
      session.contextWindowRuntime === session.contextWindow) return session;
  if (!session.remoteHostId && session.agentDeviceId) return session;
  const window = resolve?.(session);
  return window && Number.isFinite(window) && window > 0 && window !== session.contextWindow
    ? { ...session, contextWindow: window }
    : session;
}
