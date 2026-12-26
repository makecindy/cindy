import { scrubProviderShareLabel } from '@cindy/device-link';
import { BUNDLED_CATALOG, findBaseModel, type AgentKind, type CatalogModel, type ProviderView } from '@cindy/model-providers';
import { CONNECTION_BRANDS, CONNECTION_BRAND_OPTIONS, resolveProviderLogoKind } from '@cindy/model-providers/branding';

import { isPluginEngineSelectable, type PluginEngineChoice } from '@/lib/pluginEngineSelection';
import {
  MODEL_GROUP_AUTO_PREFIX,
  SOURCE_ROUTE_PROVIDER_PREFIX,
  isMergedRouteSource,
  isSourceRouteProviderId,
  modelGroupSourceKey,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupSelection,
  type ModelGroupSourceRoute,
} from '../../../shared/modelGroups';
import { PLUGIN_ENGINE_DEFAULT_MODEL, pluginEngineKeyFromProviderId, type PluginEngineModel } from '../../../shared/pluginEngines';

export { SOURCE_ROUTE_PROVIDER_PREFIX, isSourceRouteProviderId };

export interface SourceRouteHit {
  route: ModelGroupRoute;
  candidate: ModelGroupCandidate;
}

export interface SourceRouteProviders {
  providers: ProviderView[];
  hit(providerId: string | null | undefined, modelId: string): SourceRouteHit | null;
  isModelVisible(
    providerId: string,
    modelId: string,
    agent: AgentKind,
    checkMember: (member: SourceRouteMemberModel) => boolean,
  ): boolean | null;
  shownAs(providerId: string | null | undefined, activeRouteId?: string | null, agentDeviceId?: string | null): string | null;
  shownModelId(providerId: string | null | undefined, modelId: string, activeRouteId?: string | null, agentDeviceId?: string | null): string | null;
  mergedOf(providerId: string, modelId: string, agentDeviceId?: string | null): { providerId: string; modelId: string } | null;
  usageMember(providerId: string): { provider: ProviderView; agentDeviceId: string | null } | null;
  shortName(providerId: string): string | null;
}

const COPY_SUFFIX = /\s\((?:[2-9]|[1-9]\d+)\)$/;
const BRAND_FALLBACK_NAME = new Map<string, string>(
  CONNECTION_BRAND_OPTIONS.map(({ value, label }) => [CONNECTION_BRANDS[value], label]),
);

function sourceRouteShortName(
  route: Pick<ModelGroupSourceRoute, 'id' | 'name' | 'auto' | 'customName'>,
  logoKind?: string | null,
): string {
  if (route.customName || (!route.auto && !route.id.startsWith(MODEL_GROUP_AUTO_PREFIX))) return route.name;
  const fallback = (logoKind && BRAND_FALLBACK_NAME.get(logoKind)) || route.name;
  const cleaned = scrubProviderShareLabel(route.name, [], fallback).replace(COPY_SUFFIX, '').trim();
  return cleaned || fallback;
}

const agentOf = (kind: 'cc' | 'codex' | 'pi'): AgentKind => (kind === 'cc' ? 'claude-code' : kind);

export function sourceRouteCatalogModel(modelId: string) {
  const registry = BUNDLED_CATALOG.modelRegistry;
  const bareModelId = modelId.slice(modelId.lastIndexOf('/') + 1);
  return findBaseModel(registry, modelId)
    ?? findBaseModel(registry, bareModelId)
    ?? findBaseModel(registry, canonicalAutoPriorityModelId(modelId));
}

export function sourceRouteCatalogName(modelId: string): string | undefined {
  return sourceRouteCatalogModel(modelId)?.defaults.name;
}

export function sourceRouteSourceCount(route: Pick<ModelGroupRoute, 'candidates'>): number {
  return new Set(route.candidates.filter((candidate) => !candidate.off).map(modelGroupSourceKey)).size;
}

export interface SourceRouteMemberModel {
  agentDeviceId: string | null;
  providerId: string;
  model: CatalogModel;
  agent: AgentKind;
}

export function sourceRouteMembersShow(
  route: Pick<ModelGroupRoute, 'candidates'>,
  modelOf: (candidate: ModelGroupCandidate, agent: AgentKind) => CatalogModel | undefined,
  checkMember: (member: SourceRouteMemberModel) => boolean,
  agent?: AgentKind,
): boolean | null {
  let checked = false;
  for (const candidate of route.candidates) {
    if (candidate.off || candidate.agentKind === 'acp') continue;
    const candidateAgent = agentOf(candidate.agentKind);
    if (agent && candidateAgent !== agent) continue;
    const model = modelOf(candidate, candidateAgent);
    if (!model) continue;
    checked = true;
    if (checkMember({ agentDeviceId: candidate.agentDeviceId ?? null, providerId: candidate.providerId, model, agent: candidateAgent })) return true;
  }
  return checked ? false : null;
}
const memberKey = (agentDeviceId: string | null | undefined, providerId: string) => `${agentDeviceId ?? ''}\u0000${providerId}`;
const isProviderMemberUsable = (provider: ProviderView): boolean =>
  provider.connected !== false && provider.suspended !== true && provider.removed !== true;

export function sourceRouteRowMember<M extends { provider: ProviderView }>(
  route: Pick<ModelGroupRoute, 'candidates'>,
  memberOf: (candidate: ModelGroupCandidate) => M | undefined,
): { candidate: ModelGroupCandidate; agent: AgentKind; model: CatalogModel; member: M } | null {
  let picked: { candidate: ModelGroupCandidate; agent: AgentKind; model: CatalogModel; member: M } | null = null;
  for (const candidate of route.candidates) {
    if (candidate.off || candidate.agentKind === 'acp') continue;
    const agent = agentOf(candidate.agentKind);
    const member = memberOf(candidate);
    const model = member?.provider.models?.[agent]?.find((item) => item.id === candidate.model);
    if (!member || !model) continue;
    const usable = isProviderMemberUsable(member.provider);
    if (usable && member.provider.hidden !== true) return { candidate, agent, model, member };
    if (!picked || (usable && !isProviderMemberUsable(picked.member.provider))) picked = { candidate, agent, model, member };
  }
  return picked;
}

function canonicalAutoPriorityModelId(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed;
}

function sortAutoModelsByPriority<T extends { id: string }>(
  list: T[],
  priorities: Record<string, number> | undefined,
): T[] {
  if (!priorities || list.length < 2) return list;
  const scoreOf = (id: string) => {
    const score = priorities[canonicalAutoPriorityModelId(id)];
    return typeof score === 'number' && Number.isFinite(score) && score > 0 ? score : 0;
  };
  let anyScored = false;
  const indexed = list.map((item, index) => {
    const score = scoreOf(item.id);
    if (score > 0) anyScored = true;
    return { item, index, score };
  });
  if (!anyScored) return list;
  indexed.sort((a, b) => b.score - a.score || a.index - b.index);
  return indexed.map((entry) => entry.item);
}

export function withSourceRouteProviders(
  providers: ProviderView[],
  config: ModelGroupsConfig | null | undefined,
  remote?: ReadonlyMap<string, readonly ProviderView[]>,
  label?: (name: string, members: number) => string,
): SourceRouteProviders {
  const routes = (config?.sourceRoutes ?? []).filter((route) => !route.hidden);
  const none: SourceRouteProviders = {
    providers,
    hit: () => null,
    isModelVisible: () => null,
    shownAs: () => null,
    shownModelId: () => null,
    mergedOf: () => null,
    usageMember: () => null,
    shortName: () => null,
  };
  if (!config || routes.length === 0) return none;
  const viewsAt = (agentDeviceId: string | undefined) => (agentDeviceId ? remote?.get(agentDeviceId) ?? [] : providers);
  const hits = new Map<string, SourceRouteHit>();
  const memberOf = new Map<string, string>();
  const byRoute = new Map<string, string>();
  const routeRepModel = new Map<string, string>();
  const candidateRepModel = new Map<string, { routeProviderId: string; modelId: string }>();
  const routeMembers = new Map<string, { provider: ProviderView; agentDeviceId: string | undefined }[]>();
  const virtual: { entry: ProviderView }[] = [];
  const usageMembers = new Map<string, { provider: ProviderView; agentDeviceId: string | null }>();
  const shortNames = new Map<string, string>();
  for (const route of routes) {
    const members = route.sources
      .filter(isMergedRouteSource)
      .flatMap((source) => viewsAt(source.agentDeviceId)
        .filter((provider) => provider.id === source.providerId)
        .map((provider) => ({ provider, agentDeviceId: source.agentDeviceId })));
    const id = `${SOURCE_ROUTE_PROVIDER_PREFIX}${route.id}`;
    const models: Partial<Record<AgentKind, CatalogModel[]>> = {};
    for (const child of config.routes) {
      if (child.parent?.id !== route.id || child.hidden) continue;
      const picked = sourceRouteRowMember(child, (candidate) => members.find((item) =>
        item.provider.id === candidate.providerId && (item.agentDeviceId ?? null) === (candidate.agentDeviceId ?? null)));
      if (!picked) continue;
      const name = sourceRouteCatalogName(child.parent.model ?? picked.model.id) ?? child.name;
      (models[picked.agent] ??= []).push({ ...picked.model, name });
      hits.set(`${id}\u0000${picked.model.id}`, { route: child, candidate: picked.candidate });
      byRoute.set(child.id, id);
      routeRepModel.set(child.id, picked.model.id);
      for (const candidate of child.candidates) {
        if (candidate.off || candidate.agentKind === 'acp') continue;
        const key = `${memberKey(candidate.agentDeviceId, candidate.providerId)}\u0000${candidate.model}`;
        if (!candidateRepModel.has(key)) {
          candidateRepModel.set(key, { routeProviderId: id, modelId: picked.model.id });
        }
      }
    }
    const agents = Object.keys(models) as AgentKind[];
    const children = config.routes.filter((child) => child.parent?.id === route.id);
    if (members.length === 0 || (agents.length === 0 && !(children.length > 0 && children.every((child) => child.hidden)))) continue;
    if (route.strategy === 'expiring' && config.autoModelPriorities) {
      for (const agent of agents) {
        const list = models[agent];
        if (list) models[agent] = sortAutoModelsByPriority(list, config.autoModelPriorities);
      }
    }
    routeMembers.set(id, members);
    const usableMembers = members.filter((member) => isProviderMemberUsable(member.provider));
    const base = (usableMembers.find((member) => member.provider.hidden !== true)
      ?? usableMembers[0]
      ?? members.find((member) => member.provider.hidden !== true)
      ?? members[0]).provider;
    const lead = usableMembers[0] ?? members[0];
    if (lead) usageMembers.set(id, { provider: lead.provider, agentDeviceId: lead.agentDeviceId ?? null });
    const logoKind = base.logoKind ?? resolveProviderLogoKind(base.id, base.routing) ?? undefined;
    const cleanName = sourceRouteShortName(route, logoKind);
    shortNames.set(id, cleanName);
    virtual.push({
      entry: {
        ...base,
        id,
        name: label ? label(cleanName, members.length + route.sources.filter((source) => !source.off && source.sameModelsOnly).length) : cleanName,
        agents,
        logoKind,
        models: models as ProviderView['models'],
        routing: Object.assign({}, ...members.map((member) => member.provider.routing)) as ProviderView['routing'],
        connected: usableMembers.length > 0,
        hidden: undefined,
        suspended: undefined,
        removed: undefined,
        subscriptionAccountKeys: undefined,
        subscriptionPool: undefined,
        subscriptionPoolAlias: undefined,
        subscriptionPoolTarget: undefined,
        subscriptionAccountPool: undefined,
        subscriptionAccount: undefined,
        openAiAccount: undefined,
        subscriptionReadUnavailable: undefined,
        subscriptionReadUnreachable: undefined,
        subscriptionModelsConfirmedAt: undefined,
        subscriptionDisplayModels: undefined,
        subscriptionFastPolicy: undefined,
        modelDiscoveryFailure: undefined,
        disableOverrideCount: undefined,
        remoteInvocationEnabled: undefined,
        remoteModelIds: undefined,
        ...({ group: undefined, runLocation: undefined } as object),
      },
    });
    for (const member of members) memberOf.set(memberKey(member.agentDeviceId, member.provider.id), id);
  }
  if (virtual.length === 0) return none;
  return {
    providers: [...virtual.map((item) => item.entry), ...providers],
    hit: (providerId, modelId) => (providerId ? hits.get(`${providerId}\u0000${modelId}`) ?? null : null),
    isModelVisible: (providerId, modelId, agent, checkMember) => {
      if (!isSourceRouteProviderId(providerId)) return null;
      const hit = hits.get(`${providerId}\u0000${modelId}`);
      const members = routeMembers.get(providerId);
      if (!hit || !members) return null;
      if (hit.route.shown) return true;
      return sourceRouteMembersShow(hit.route, (candidate, candidateAgent) => members.find((item) =>
        item.provider.id === candidate.providerId && (item.agentDeviceId ?? null) === (candidate.agentDeviceId ?? null))
        ?.provider.models?.[candidateAgent]?.find((item) => item.id === candidate.model), checkMember, agent);
    },
    shownAs: (_providerId, activeRouteId) => (activeRouteId && byRoute.get(activeRouteId)) || null,
    shownModelId: (_providerId, _modelId, activeRouteId) =>
      (activeRouteId && routeRepModel.has(activeRouteId) ? routeRepModel.get(activeRouteId) ?? null : null),
    mergedOf: (providerId, modelId, agentDeviceId) => {
      const merged = memberOf.get(memberKey(agentDeviceId, providerId));
      if (!merged) return null;
      const mapped = candidateRepModel.get(`${memberKey(agentDeviceId, providerId)}\u0000${modelId}`);
      return { providerId: merged, modelId: mapped?.routeProviderId === merged ? mapped.modelId : modelId };
    },
    usageMember: (providerId) => usageMembers.get(providerId) ?? null,
    shortName: (providerId) => shortNames.get(providerId) ?? null,
  };
}

export interface SourceRoutePluginEngines {
  engines: PluginEngineChoice[];
  hit(providerId: string | null | undefined, modelId: string): SourceRouteHit | null;
  shownAs(providerId: string | null | undefined, activeRouteId?: string | null, deviceId?: string | null): string | null;
  shownModelId(activeRouteId?: string | null): string | null;
  mergedOf(providerId: string, modelId: string, deviceId?: string | null): { providerId: string; modelId: string } | null;
  shortName(providerId: string): string | null;
}

export function withSourceRoutePluginEngines(
  engines: readonly PluginEngineChoice[],
  config: ModelGroupsConfig | null | undefined,
  _current?: { providerId: string; modelId: string; deviceId?: string | null; keepMember?: boolean } | null,
  label?: (name: string, members: number) => string,
  _keepMembers = false,
): SourceRoutePluginEngines {
  const routes = (config?.sourceRoutes ?? []).filter((route) => !route.hidden);
  const none: SourceRoutePluginEngines = {
    engines: [...engines],
    hit: () => null,
    shownAs: () => null,
    shownModelId: () => null,
    mergedOf: () => null,
    shortName: () => null,
  };
  if (!config || routes.length === 0 || engines.length === 0) return none;
  const hits = new Map<string, SourceRouteHit>();
  const byRoute = new Map<string, string>();
  const routeRepModel = new Map<string, string>();
  const candidateRepModel = new Map<string, { routeProviderId: string; modelId: string }>();
  const shortNames = new Map<string, string>();
  const virtual: PluginEngineChoice[] = [];
  for (const route of routes) {
    if (route.sources.some((source) => !source.off && !pluginEngineKeyFromProviderId(source.providerId))) continue;
    const activeSources = route.sources.filter(isMergedRouteSource);
    const seenMembers = new Set<string>();
    const members: PluginEngineChoice[] = [];
    for (const source of activeSources) {
      for (const engine of engines) {
        if (engine.providerId !== source.providerId || (engine.deviceId ?? null) !== (source.agentDeviceId ?? null)) continue;
        const key = memberKey(engine.deviceId, engine.providerId);
        if (seenMembers.has(key)) continue;
        seenMembers.add(key);
        members.push(engine);
      }
    }
    if (members.length === 0) continue;
    const id = `${SOURCE_ROUTE_PROVIDER_PREFIX}${route.id}`;
    const isMemberUsable = (engine: PluginEngineChoice) => isPluginEngineSelectable(engine) && !engine.suspended;
    const models: PluginEngineModel[] = [];
    let allowDefault = false;
    let hasUsableCandidate = false;
    for (const child of config.routes) {
      if (child.parent?.id !== route.id || child.hidden) continue;
      let picked: { candidate: ModelGroupCandidate; member: PluginEngineChoice; model?: PluginEngineModel } | null = null;
      for (const candidate of child.candidates) {
        if (candidate.off || candidate.agentKind !== 'acp') continue;
        const member = members.find((engine) =>
          engine.providerId === candidate.providerId && (engine.deviceId ?? null) === (candidate.agentDeviceId ?? null));
        if (!member) continue;
        if (candidate.model === PLUGIN_ENGINE_DEFAULT_MODEL) {
          if (member.defaultModelAllowed === false) continue;
          if (isMemberUsable(member)) {
            picked = { candidate, member };
            break;
          }
          picked ??= { candidate, member };
          continue;
        }
        const model = member.models.find((item) => item.id === candidate.model);
        if (!model) continue;
        if (isMemberUsable(member)) {
          picked = { candidate, member, model };
          break;
        }
        picked ??= { candidate, member, model };
      }
      if (!picked) continue;
      if (isMemberUsable(picked.member)) hasUsableCandidate = true;
      const repModelId = picked.model ? picked.model.id : PLUGIN_ENGINE_DEFAULT_MODEL;
      if (picked.model) {
        models.push({ ...picked.model, displayName: child.name });
      } else {
        allowDefault = true;
      }
      hits.set(`${id}\u0000${repModelId}`, { route: child, candidate: picked.candidate });
      byRoute.set(child.id, id);
      routeRepModel.set(child.id, repModelId);
      for (const candidate of child.candidates) {
        if (candidate.off || candidate.agentKind !== 'acp') continue;
        const identity = memberKey(candidate.agentDeviceId, candidate.providerId);
        if (!seenMembers.has(identity)) continue;
        const key = `${identity}\u0000${candidate.model}`;
        if (!candidateRepModel.has(key)) {
          candidateRepModel.set(key, { routeProviderId: id, modelId: repModelId });
        }
      }
    }
    const children = config.routes.filter((child) => child.parent?.id === route.id);
    if (models.length === 0 && !allowDefault && !(children.length > 0 && children.every((child) => child.hidden))) continue;
    const orderedModels = route.strategy === 'expiring' && config.autoModelPriorities
      ? sortAutoModelsByPriority(models, config.autoModelPriorities)
      : models;
    const base = members.find((member) => isMemberUsable(member) && member.hidden !== true)
      ?? members.find(isMemberUsable)
      ?? members[0];
    const cleanName = sourceRouteShortName(route);
    shortNames.set(id, cleanName);
    virtual.push({
      ...base,
      key: id,
      providerId: id,
      deviceId: undefined,
      deviceName: undefined,
      name: label ? label(cleanName, activeSources.length) : cleanName,
      models: orderedModels,
      defaultModelAllowed: allowDefault,
      availability: hasUsableCandidate
        ? (isPluginEngineSelectable(base) ? base.availability : { state: 'available' })
        : (base.availability.state === 'unavailable' ? base.availability : { state: 'unavailable' }),
      reportsUsage: undefined,
      hidden: undefined,
      suspended: undefined,
    });
  }
  if (virtual.length === 0) return none;
  return {
    engines: [...virtual, ...engines],
    hit: (providerId, modelId) => (providerId ? hits.get(`${providerId}\u0000${modelId}`) ?? null : null),
    shownAs: (_providerId, activeRouteId) => (activeRouteId ? byRoute.get(activeRouteId) ?? null : null),
    shownModelId: (activeRouteId) => (activeRouteId ? routeRepModel.get(activeRouteId) ?? null : null),
    mergedOf: (providerId, modelId, deviceId) => {
      const mapped = candidateRepModel.get(`${memberKey(deviceId, providerId)}\u0000${modelId}`);
      return mapped ? { providerId: mapped.routeProviderId, modelId: mapped.modelId } : null;
    },
    shortName: (providerId) => shortNames.get(providerId) ?? null,
  };
}

function sameModelsOnlyKeys(config: ModelGroupsConfig): Set<string> {
  return new Set((config.sourceRoutes ?? []).flatMap((route) => route.sources
    .filter((source) => source.sameModelsOnly).map((source) => `${route.id}\u0000${modelGroupSourceKey(source)}`)));
}

function sourceRouteMatchesMember(
  route: ModelGroupRoute,
  listedAlone: ReadonlySet<string>,
  current: { providerId?: string | null; model: string; agentDeviceId?: string | null; agentKind?: 'acp' },
): boolean {
  if (!route.parent || route.hidden || !current.providerId) return false;
  return route.candidates.some((candidate) =>
    !candidate.off
    && (!current.agentKind || candidate.agentKind === current.agentKind)
    && (candidate.agentDeviceId ?? null) === (current.agentDeviceId ?? null)
    && candidate.providerId === current.providerId
    && candidate.model === current.model
    && !listedAlone.has(`${route.parent!.id}\u0000${modelGroupSourceKey(candidate)}`));
}

export function implicitSourceRouteSelection(
  config: ModelGroupsConfig,
  current: { providerId?: string | null; model: string; agentDeviceId?: string | null; agentKind?: 'acp' },
): ModelGroupSelection | null {
  if (!current.providerId) return null;
  const listedAlone = sameModelsOnlyKeys(config);
  const route = config.routes.find((item) => sourceRouteMatchesMember(item, listedAlone, current));
  return route ? { type: 'route', id: route.id } : null;
}

export function attachedSourceRouteForPluginEngine(
  config: ModelGroupsConfig,
  selection: ModelGroupSelection | null | undefined,
  engine: { providerId: string; modelId: string; deviceId?: string | null },
): ModelGroupSelection | null {
  if (!selection || selection.deviceId) return null;
  const route = config.routes.find((item) => item.id === selection.id);
  if (!route) return null;
  return sourceRouteMatchesMember(route, sameModelsOnlyKeys(config), {
    agentKind: 'acp',
    providerId: engine.providerId,
    model: engine.modelId,
    agentDeviceId: engine.deviceId ?? null,
  })
    ? selection
    : null;
}

export function resolveDraftPluginSourceRoute(
  config: ModelGroupsConfig,
  options: {
    activeModelGroup: ModelGroupSelection | null | undefined;
    sourceRoutesImplicit: boolean;
    pluginEngine: { providerId: string; modelId: string; deviceId?: string | null } | null | undefined;
  },
): ModelGroupSelection | null {
  const { activeModelGroup, sourceRoutesImplicit, pluginEngine } = options;
  if (!pluginEngine || !sourceRoutesImplicit) return null;
  return attachedSourceRouteForPluginEngine(config, activeModelGroup, pluginEngine)
    ?? implicitSourceRouteSelection(config, {
      agentKind: 'acp',
      providerId: pluginEngine.providerId,
      model: pluginEngine.modelId,
      agentDeviceId: pluginEngine.deviceId ?? null,
    });
}

export function isLocalCustomModelGroupSelection(
  config: ModelGroupsConfig,
  selection: ModelGroupSelection | null | undefined,
  isRemoteDraft: boolean,
): boolean {
  if (isRemoteDraft || !selection || selection.deviceId) {
    return false;
  }
  const route = config.routes.find((item) => item.id === selection.id);
  return Boolean(route && !route.parent);
}

export function userDefinedModelGroupRoutes(config: ModelGroupsConfig | null | undefined): ModelGroupRoute[] {
  return (config?.routes ?? []).filter((route) => !route.parent && !route.hidden);
}

export function filterRemoteDeviceModelGroupsConfig(
  config: ModelGroupsConfig | null | undefined,
  options?: {
    remoteInvocableProviderIds?: ReadonlySet<string>;
    remoteInvocablePluginProviderIds?: ReadonlySet<string>;
    activeRouteId?: string | null;
  },
): ModelGroupsConfig {
  const userDefined = userDefinedModelGroupRoutes(config);
  if (!options?.remoteInvocableProviderIds) return { routes: userDefined };
  const byId = new Map(userDefined.map((route) => [route.id, route]));
  const isRouteCallable = (route: ModelGroupRoute, seen = new Set<string>()): boolean => {
    if (seen.has(route.id)) return false;
    seen.add(route.id);
    if (route.candidates.length === 0) return true;
    const hasCallableCandidate = route.candidates.some((candidate) => {
      if (candidate.off || candidate.agentDeviceId) return false;
      if (candidate.agentKind === 'acp') {
        return options.remoteInvocablePluginProviderIds
          ? options.remoteInvocablePluginProviderIds.has(candidate.providerId)
          : true;
      }
      return options.remoteInvocableProviderIds!.has(candidate.providerId);
    });
    if (hasCallableCandidate) return true;
    return (route.exceptions ?? []).some((exception) => {
      if (exception.when.type !== 'hours' || typeof exception.use !== 'object' || exception.use.type !== 'route') return false;
      const target = byId.get(exception.use.routeId);
      return !!target && isRouteCallable(target, seen);
    });
  };
  return {
    routes: userDefined.filter((route) => route.id === options.activeRouteId || isRouteCallable(route)),
  };
}
