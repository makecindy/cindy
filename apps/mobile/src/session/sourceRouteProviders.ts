import { scrubProviderShareLabel } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers/registry';
import type { AgentKind, CatalogModel } from '@cindy/model-providers/types';
import { CONNECTION_BRANDS, CONNECTION_BRAND_OPTIONS, resolveProviderLogoKind } from '@cindy/model-providers/branding';
import { parseCompanionModelGroups, type CompanionModelGroup } from './companionProfileData';
import {
  isPluginEngineProviderId,
  isPluginEngineSelectable,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  type MobilePluginEngine,
  type MobilePluginEngineModel,
} from './pluginEngines';

const COPY_SUFFIX = /\s\((?:[2-9]|[1-9]\d+)\)$/;
const BRAND_FALLBACK_NAME = new Map<string, string>(
  CONNECTION_BRAND_OPTIONS.map(({ value, label }) => [CONNECTION_BRANDS[value], label]),
);

function mobileSourceRouteShortName(route: Pick<HostSourceRoute, 'id' | 'name' | 'customName'>, logoKind?: string | null): string {
  if (route.customName || !route.id.startsWith('auto:')) return route.name;
  const fallback = (logoKind && BRAND_FALLBACK_NAME.get(logoKind)) || route.name;
  const cleaned = scrubProviderShareLabel(route.name, [], fallback).replace(COPY_SUFFIX, '').trim();
  return cleaned || fallback;
}

export const MOBILE_SOURCE_ROUTE_PROVIDER_PREFIX = 'sroute:';
export const MODEL_GROUPS_FILTER_ID = 'model-groups';
const MAX_EXPANDED_ROUTE_CANDIDATES = 512;

export function isMobileSourceRouteProviderId(providerId: string | null | undefined): boolean {
  return !!providerId && providerId.startsWith(MOBILE_SOURCE_ROUTE_PROVIDER_PREFIX);
}

export interface HostSourceRouteMember {
  providerId: string;
  agentDeviceId?: string;
  accountId?: string;
  off?: boolean;
  sameModelsOnly?: boolean;
}

export interface HostSourceRoute {
  id: string;
  name: string;
  customName?: boolean;
  hidden?: boolean;
  sources: HostSourceRouteMember[];
}

export interface HostExpandedCandidate {
  agentKind: 'cc' | 'codex' | 'pi' | 'acp';
  providerId: string;
  model: string;
  agentDeviceId?: string;
  accountId?: string;
  off?: boolean;
}

export interface HostUserRouteCandidate {
  agentKind: 'cc' | 'codex' | 'pi' | 'acp';
  providerId: string;
  model: string;
  agentDeviceId?: string;
  accountId?: string;
  off?: boolean;
  mergedRouteId?: string;
  mergedModel?: string;
}

export interface HostUserRoute {
  id: string;
  name: string;
  candidates: HostUserRouteCandidate[];
}

export interface HostExpandedRoute {
  id: string;
  name: string;
  hidden?: boolean;
  shown?: boolean;
  parent: { id: string; name: string; model?: string };
  candidates: HostExpandedCandidate[];
}

export interface HostModelGroupsPayload {
  groups: CompanionModelGroup[];
  sourceRoutes: HostSourceRoute[];
  expandedRoutes: HostExpandedRoute[];
  userRoutes?: HostUserRoute[];
}

const rec = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const str = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.trim().slice(0, max) : '';

export function parseHostModelGroupsPayload(raw: unknown): HostModelGroupsPayload | null {
  const data = rec(raw);
  if (!data) return null;
  const groups = parseCompanionModelGroups(raw);
  if (groups === undefined) return null;

  const sourceRoutes: HostSourceRoute[] = Array.isArray(data.sourceRoutes)
    ? data.sourceRoutes.slice(0, 32).flatMap((item): HostSourceRoute[] => {
        const entry = rec(item);
        const id = str(entry?.id, 64);
        const name = str(entry?.name, 40);
        if (!id || !name || !Array.isArray(entry?.sources)) return [];
        const sources = entry.sources.slice(0, 16).flatMap((s): HostSourceRouteMember[] => {
          const member = rec(s);
          const providerId = str(member?.providerId, 256);
          if (!providerId) return [];
          const agentDeviceId = str(member?.agentDeviceId, 256);
          const accountId = str(member?.accountId, 128);
          return [{
            providerId,
            ...(agentDeviceId ? { agentDeviceId } : {}),
            ...(accountId ? { accountId } : {}),
            ...(member?.off === true ? { off: true } : {}),
            ...(member?.sameModelsOnly === true ? { sameModelsOnly: true } : {}),
          }];
        });
        if (sources.length === 0) return [];
        return [{
          id,
          name,
          ...(entry.customName === true ? { customName: true } : {}),
          ...(entry.hidden === true ? { hidden: true } : {}),
          sources,
        }];
      })
    : [];

  const expandedRoutes: HostExpandedRoute[] = Array.isArray(data.expandedRoutes)
    ? data.expandedRoutes.slice(0, 512).flatMap((item): HostExpandedRoute[] => {
        const entry = rec(item);
        const id = str(entry?.id, 128);
        const name = str(entry?.name, 80);
        const parent = rec(entry?.parent);
        const parentId = str(parent?.id, 64);
        const parentName = str(parent?.name, 40);
        const parentModel = str(parent?.model, 128);
        if (!id || !name || !parentId || !parentName || !Array.isArray(entry?.candidates)) return [];
        const candidates = entry.candidates.slice(0, MAX_EXPANDED_ROUTE_CANDIDATES).flatMap((c): HostExpandedCandidate[] => {
          const cand = rec(c);
          const agentKind = cand?.agentKind;
          const providerId = str(cand?.providerId, 256);
          const model = str(cand?.model, 256);
          if ((agentKind !== 'cc' && agentKind !== 'codex' && agentKind !== 'pi' && agentKind !== 'acp') || !providerId || !model) return [];
          const agentDeviceId = str(cand?.agentDeviceId, 256);
          const accountId = str(cand?.accountId, 128);
          return [{
            agentKind,
            providerId,
            model,
            ...(agentDeviceId ? { agentDeviceId } : {}),
            ...(accountId ? { accountId } : {}),
            ...(cand?.off === true ? { off: true } : {}),
          }];
        });
        if (candidates.length === 0) return [];
        return [{
          id,
          name,
          ...(entry.hidden === true ? { hidden: true } : {}),
          ...(entry.shown === true ? { shown: true } : {}),
          parent: { id: parentId, name: parentName, ...(parentModel ? { model: parentModel } : {}) },
          candidates,
        }];
      })
    : [];

  const userRoutes: HostUserRoute[] = Array.isArray(data.routes)
    ? data.routes.slice(0, 32).flatMap((item): HostUserRoute[] => {
        const entry = rec(item);
        const id = str(entry?.id, 64);
        const name = str(entry?.name, 40);
        if (!id || !name || !Array.isArray(entry?.candidates)) return [];
        const candidates = entry.candidates.slice(0, 16).flatMap((c): HostUserRouteCandidate[] => {
          const cand = rec(c);
          const agentKind = cand?.agentKind;
          const providerId = str(cand?.providerId, 256);
          const model = str(cand?.model, 256);
          if ((agentKind !== 'cc' && agentKind !== 'codex' && agentKind !== 'pi' && agentKind !== 'acp') || !providerId || !model) return [];
          const agentDeviceId = str(cand?.agentDeviceId, 256);
          const accountId = str(cand?.accountId, 128);
          const merged = rec(cand?.merged);
          const mergedRouteId = str(merged?.id, 64);
          const mergedModel = str(merged?.model, 128);
          return [{
            agentKind,
            providerId,
            model,
            ...(agentDeviceId ? { agentDeviceId } : {}),
            ...(accountId ? { accountId } : {}),
            ...(cand?.off === true ? { off: true } : {}),
            ...(mergedRouteId ? { mergedRouteId } : {}),
            ...(mergedModel ? { mergedModel } : {}),
          }];
        });
        return candidates.length > 0 ? [{ id, name, candidates }] : [];
      })
    : [];

  return { groups, sourceRoutes, expandedRoutes, ...(userRoutes.length > 0 ? { userRoutes } : {}) };
}

export interface MobileSourceRouteHit {
  route: HostExpandedRoute;
  candidate: HostExpandedCandidate & { agentKind: 'cc' | 'codex' | 'pi' };
  providerSource: ProviderView['source'];
}

export interface MobileSourceRouteProviders {
  providers: ProviderView[];
  hit(providerId: string | null | undefined, modelId: string, agent?: AgentKind): MobileSourceRouteHit | null;
  isModelVisible(
    providerId: string,
    modelId: string,
    agent: AgentKind,
    checkMember: (member: {
      agentDeviceId: string | null;
      providerId: string;
      model: CatalogModel;
      agent: AgentKind;
    }) => boolean,
  ): boolean | null;
  shownAs(providerId: string | null | undefined, activeRouteId?: string | null, agentDeviceId?: string | null): string | null;
  shownModelId(providerId: string | null | undefined, modelId: string, activeRouteId?: string | null, agentDeviceId?: string | null): string | null;
  mergedOf(providerId: string, modelId: string, agentDeviceId?: string | null): { providerId: string; modelId: string } | null;
  usageMember(providerId: string): { provider: ProviderView; agentDeviceId: string | null } | null;
}

const agentOf = (kind: 'cc' | 'codex' | 'pi'): AgentKind =>
  (kind === 'cc' ? 'claude-code' : kind);
const memberKey = (agentDeviceId: string | null | undefined, providerId: string) =>
  `${agentDeviceId ?? ''}\u0000${providerId}`;
const isProviderMemberUsable = (provider: ProviderView): boolean =>
  provider.connected !== false && provider.suspended !== true && provider.removed !== true;
const isProviderRuntimeDisabled = (provider: ProviderView, agent: AgentKind): boolean =>
  (Array.isArray(provider.agents) && !provider.agents.includes(agent)) || provider.routing?.[agent]?.disabled === true;
const routeCandidateRank = (provider: ProviderView, agent: AgentKind): number => {
  if (isProviderRuntimeDisabled(provider, agent)) return 0;
  if (!isProviderMemberUsable(provider)) return 1;
  return provider.hidden === true ? 2 : 3;
};
const pluginCandidateRank = (engine: MobilePluginEngine): number => {
  if (!isPluginEngineSelectable(engine)) return 1;
  return engine.hidden === true ? 2 : 3;
};

function mergeRouteMemberRouting(
  members: readonly { provider: ProviderView }[],
): ProviderView['routing'] {
  const out: ProviderView['routing'] = {};
  const usable = members.filter((member) => isProviderMemberUsable(member.provider));
  const pool = usable.length > 0 ? usable : members;
  const keys = new Set<AgentKind>();
  for (const member of members) {
    if (!member.provider.routing) continue;
    for (const key of Object.keys(member.provider.routing) as AgentKind[]) keys.add(key);
  }
  for (const key of keys) {
    const enabled = pool.find((member) => {
      const descriptor = member.provider.routing?.[key];
      return (!Array.isArray(member.provider.agents) || member.provider.agents.includes(key))
        && descriptor !== undefined && descriptor.disabled !== true;
    })?.provider.routing?.[key];
    if (enabled) {
      out[key] = enabled;
      continue;
    }
    const fallback = pool.find((member) => member.provider.routing?.[key] !== undefined)?.provider.routing?.[key]
      ?? members.find((member) => member.provider.routing?.[key] !== undefined)?.provider.routing?.[key];
    if (fallback) {
      out[key] = usable.length > 0 && fallback.disabled !== true ? { ...fallback, disabled: true } : fallback;
    }
  }
  return out;
}

export function withMobileSourceRouteProviders(
  providers: readonly ProviderView[],
  payload: HostModelGroupsPayload | null | undefined,
  remote?: ReadonlyMap<string, readonly ProviderView[]>,
  label?: (name: string, members: number) => string,
): MobileSourceRouteProviders {
  const routes = (payload?.sourceRoutes ?? []).filter((route) => !route.hidden);
  const none: MobileSourceRouteProviders = {
    providers: [...providers],
    hit: () => null,
    isModelVisible: () => null,
    shownAs: () => null,
    shownModelId: () => null,
    mergedOf: () => null,
    usageMember: () => null,
  };
  if (!payload || routes.length === 0 || payload.expandedRoutes.length === 0) return none;
  const viewsAt = (agentDeviceId: string | undefined) => (agentDeviceId ? remote?.get(agentDeviceId) ?? [] : providers);
  const hits = new Map<string, MobileSourceRouteHit>();
  const hitPlainRank = new Map<string, number>();
  const hitsByAgent = new Map<string, MobileSourceRouteHit>();
  const hitAgentRank = new Map<string, number>();
  const memberOf = new Map<string, string>();
  const byRoute = new Map<string, string>();
  const routeRepModel = new Map<string, string>();
  const candidateRepModel = new Map<string, { routeProviderId: string; modelId: string }>();
  const routeMembers = new Map<string, { provider: ProviderView; agentDeviceId: string | undefined }[]>();
  const virtual: ProviderView[] = [];
  const usageMembers = new Map<string, { provider: ProviderView; agentDeviceId: string | null }>();

  for (const route of routes) {
    const members = route.sources
      .filter((source) => !source.off && !source.sameModelsOnly)
      .flatMap((source) =>
        viewsAt(source.agentDeviceId)
          .filter((provider) => provider.id === source.providerId)
          .map((provider) => ({ provider, agentDeviceId: source.agentDeviceId })),
      );
    const id = `${MOBILE_SOURCE_ROUTE_PROVIDER_PREFIX}${route.id}`;
    const models: Partial<Record<AgentKind, CatalogModel[]>> = {};
    const bestModelByKey = new Map<string, { index: number; rank: number }>();
    for (const child of payload.expandedRoutes) {
      if (child.parent.id !== route.id || child.hidden) continue;
      let picked: {
        candidate: HostExpandedCandidate & { agentKind: 'cc' | 'codex' | 'pi' };
        agent: AgentKind;
        model: CatalogModel;
        member: { provider: ProviderView; agentDeviceId: string | undefined };
        rank: number;
      } | null = null;
      for (const candidate of child.candidates) {
        if (candidate.off || candidate.agentKind === 'acp') continue;
        const agent = agentOf(candidate.agentKind);
        const member = members.find(
          (item) => item.provider.id === candidate.providerId && (item.agentDeviceId ?? null) === (candidate.agentDeviceId ?? null),
        );
        const model = member?.provider.models?.[agent]?.find((item) => item.id === candidate.model);
        if (!member || !model) continue;
        const rank = routeCandidateRank(member.provider, agent);
        if (rank === 0) continue;
        const nativeCandidate = candidate as HostExpandedCandidate & { agentKind: 'cc' | 'codex' | 'pi' };
        if (!picked || rank > picked.rank) {
          picked = { candidate: nativeCandidate, agent, model, member, rank };
          if (rank === 3) break;
        }
      }
      if (!picked) continue;
      const modelDedupKey = `${picked.agent}\u0000${picked.model.id}`;
      const existingModel = bestModelByKey.get(modelDedupKey);
      const modelEntry = { ...picked.model, name: child.name };
      if (!existingModel) {
        const list = (models[picked.agent] ??= []);
        bestModelByKey.set(modelDedupKey, { index: list.length, rank: picked.rank });
        list.push(modelEntry);
      } else if (picked.rank > existingModel.rank) {
        models[picked.agent]![existingModel.index] = modelEntry;
        existingModel.rank = picked.rank;
      }
      const hit = { route: child, candidate: picked.candidate, providerSource: picked.member.provider.source };
      const agentHitKey = `${id}\u0000${picked.agent}\u0000${picked.model.id}`;
      if (picked.rank > (hitAgentRank.get(agentHitKey) ?? 0)) {
        hitAgentRank.set(agentHitKey, picked.rank);
        hitsByAgent.set(agentHitKey, hit);
      }
      const plainHitKey = `${id}\u0000${picked.model.id}`;
      if (picked.rank > (hitPlainRank.get(plainHitKey) ?? 0)) {
        hitPlainRank.set(plainHitKey, picked.rank);
        hits.set(plainHitKey, hit);
      }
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
    const children = payload.expandedRoutes.filter((child) => child.parent.id === route.id);
    if (members.length === 0 || (agents.length === 0 && !(children.length > 0 && children.every((child) => child.hidden)))) continue;
    routeMembers.set(id, members);
    const usableMembers = members.filter((member) => isProviderMemberUsable(member.provider));
    const base = (usableMembers.find((member) => member.provider.hidden !== true)
      ?? usableMembers[0]
      ?? members.find((member) => member.provider.hidden !== true)
      ?? members[0]).provider;
    const lead = usableMembers[0] ?? members[0];
    if (lead) usageMembers.set(id, { provider: lead.provider, agentDeviceId: lead.agentDeviceId ?? null });
    const logoKind = base.logoKind ?? resolveProviderLogoKind(base.id, base.routing) ?? undefined;
    const cleanName = mobileSourceRouteShortName(route, logoKind);
    virtual.push({
      ...base,
      id,
      name: label ? label(cleanName, members.length + route.sources.filter((source) => !source.off && source.sameModelsOnly).length) : cleanName,
      agents,
      logoKind,
      models: models as ProviderView['models'],
      routing: mergeRouteMemberRouting(members),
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
    });
    for (const member of members) memberOf.set(memberKey(member.agentDeviceId, member.provider.id), id);
  }
  if (virtual.length === 0) return none;
  return {
    providers: [...virtual, ...providers],
    hit: (providerId, modelId, agent) => {
      if (!providerId) return null;
      if (agent) {
        const exact = hitsByAgent.get(`${providerId}\u0000${agent}\u0000${modelId}`);
        if (exact) return exact;
      }
      return hits.get(`${providerId}\u0000${modelId}`) ?? null;
    },
    isModelVisible: (providerId, modelId, agent, checkMember) => {
      if (!isMobileSourceRouteProviderId(providerId)) return null;
      const hit = hitsByAgent.get(`${providerId}\u0000${agent}\u0000${modelId}`)
        ?? hits.get(`${providerId}\u0000${modelId}`);
      const members = routeMembers.get(providerId);
      if (!hit || !members) return null;
      if (hit.route.shown) return true;
      let checked = false;
      for (const candidate of hit.route.candidates) {
        if (candidate.off || candidate.agentKind === 'acp') continue;
        const candidateAgent = agentOf(candidate.agentKind);
        if (candidateAgent !== agent) continue;
        const member = members.find((item) =>
          item.provider.id === candidate.providerId && (item.agentDeviceId ?? null) === (candidate.agentDeviceId ?? null));
        const candidateModel = member?.provider.models?.[candidateAgent]?.find((item) => item.id === candidate.model);
        if (!member || !candidateModel) continue;
        checked = true;
        if (checkMember({
          agentDeviceId: candidate.agentDeviceId ?? null,
          providerId: candidate.providerId,
          model: candidateModel,
          agent: candidateAgent,
        })) {
          return true;
        }
      }
      return checked ? false : null;
    },
    shownAs: (_providerId, activeRouteId) => (activeRouteId && byRoute.get(activeRouteId)) || null,
    shownModelId: (_providerId, _modelId, activeRouteId) =>
      (activeRouteId && routeRepModel.has(activeRouteId) ? routeRepModel.get(activeRouteId) ?? null : null),
    mergedOf: (providerId, modelId, agentDeviceId) => {
      const merged = memberOf.get(memberKey(agentDeviceId, providerId));
      if (!merged) return null;
      const mapped = candidateRepModel.get(`${memberKey(agentDeviceId, providerId)}\u0000${modelId}`);
      return mapped?.routeProviderId === merged ? { providerId: merged, modelId: mapped.modelId } : null;
    },
    usageMember: (providerId) => usageMembers.get(providerId) ?? null,
  };
}

export interface MobileSourceRoutePluginEngineHit {
  route: HostExpandedRoute;
  candidate: HostExpandedCandidate & { agentKind: 'acp' };
}

export interface MobileSourceRoutePluginEngines {
  engines: MobilePluginEngine[];
  hit(providerId: string | null | undefined, modelId: string): MobileSourceRoutePluginEngineHit | null;
  shownAs(providerId: string | null | undefined, activeRouteId?: string | null, deviceId?: string | null): string | null;
  mergedOf(providerId: string, modelId: string, agentDeviceId?: string | null): { providerId: string; modelId: string } | null;
}

export function withMobileSourceRoutePluginEngines(
  engines: readonly MobilePluginEngine[],
  payload: HostModelGroupsPayload | null | undefined,
  label?: (name: string, members: number) => string,
): MobileSourceRoutePluginEngines {
  const routes = (payload?.sourceRoutes ?? []).filter((route) => !route.hidden);
  const none: MobileSourceRoutePluginEngines = {
    engines: [...engines],
    hit: () => null,
    shownAs: () => null,
    mergedOf: () => null,
  };
  if (!payload || routes.length === 0 || engines.length === 0) return none;
  const hits = new Map<string, MobileSourceRoutePluginEngineHit>();
  const byRoute = new Map<string, string>();
  const memberOf = new Map<string, string>();
  const candidateRepModel = new Map<string, { routeProviderId: string; modelId: string }>();
  const virtual: MobilePluginEngine[] = [];
  for (const route of routes) {
    if (route.sources.some((source) => !source.off && !isPluginEngineProviderId(source.providerId))) continue;
    const activeSources = route.sources.filter((source) => !source.off && !source.sameModelsOnly);
    const seenMembers = new Set<string>();
    const members: MobilePluginEngine[] = [];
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
    const id = `${MOBILE_SOURCE_ROUTE_PROVIDER_PREFIX}${route.id}`;
    const models: MobilePluginEngineModel[] = [];
    const bestModelById = new Map<string, { index: number; rank: number }>();
    const hitRankByKey = new Map<string, number>();
    let allowDefault = false;
    let hasUsableCandidate = false;
    for (const child of payload.expandedRoutes) {
      if (child.parent.id !== route.id || child.hidden) continue;
      let picked: { candidate: HostExpandedCandidate & { agentKind: 'acp' }; member: MobilePluginEngine; model?: MobilePluginEngineModel; rank: number } | null = null;
      for (const candidate of child.candidates) {
        if (candidate.off || candidate.agentKind !== 'acp') continue;
        const acpCandidate: HostExpandedCandidate & { agentKind: 'acp' } = { ...candidate, agentKind: 'acp' };
        const member = members.find((engine) =>
          engine.providerId === acpCandidate.providerId && (engine.deviceId ?? null) === (acpCandidate.agentDeviceId ?? null));
        if (!member) continue;
        const rank = pluginCandidateRank(member);
        if (acpCandidate.model === PLUGIN_ENGINE_DEFAULT_MODEL) {
          if (member.defaultModelAllowed === false) continue;
          if (!picked || rank > picked.rank) {
            picked = { candidate: acpCandidate, member, rank };
            if (rank === 3) break;
          }
          continue;
        }
        const model = member.models.find((item) => item.id === acpCandidate.model);
        if (!model) continue;
        if (!picked || rank > picked.rank) {
          picked = { candidate: acpCandidate, member, model, rank };
          if (rank === 3) break;
        }
      }
      if (!picked) continue;
      if (isPluginEngineSelectable(picked.member)) hasUsableCandidate = true;
      const repModelId = picked.model ? picked.model.id : PLUGIN_ENGINE_DEFAULT_MODEL;
      if (picked.model) {
        const existingModel = bestModelById.get(picked.model.id);
        const modelEntry = { ...picked.model, displayName: child.name || picked.model.displayName };
        if (!existingModel) {
          bestModelById.set(picked.model.id, { index: models.length, rank: picked.rank });
          models.push(modelEntry);
        } else if (picked.rank > existingModel.rank) {
          models[existingModel.index] = modelEntry;
          existingModel.rank = picked.rank;
        }
      } else {
        allowDefault = true;
      }
      const hitKey = `${id}\u0000${repModelId}`;
      if (picked.rank > (hitRankByKey.get(hitKey) ?? 0)) {
        hitRankByKey.set(hitKey, picked.rank);
        hits.set(hitKey, { route: child, candidate: picked.candidate });
      }
      byRoute.set(child.id, id);
      for (const candidate of child.candidates) {
        if (candidate.off || candidate.agentKind !== 'acp') continue;
        const key = `${memberKey(candidate.agentDeviceId, candidate.providerId)}\u0000${candidate.model}`;
        if (!candidateRepModel.has(key)) {
          candidateRepModel.set(key, { routeProviderId: id, modelId: repModelId });
        }
      }
    }
    const children = payload.expandedRoutes.filter((child) => child.parent.id === route.id);
    if (models.length === 0 && !allowDefault && !(children.length > 0 && children.every((child) => child.hidden))) continue;
    const usableMembers = members.filter(isPluginEngineSelectable);
    const base = usableMembers.find((member) => !member.hidden)
      ?? usableMembers[0]
      ?? members.find((member) => !member.hidden)
      ?? members[0];
    const cleanName = mobileSourceRouteShortName(route);
    const totalSources = members.length + route.sources.filter((source) => !source.off && source.sameModelsOnly).length;
    virtual.push({
      ...base,
      key: id,
      providerId: id,
      deviceId: undefined,
      deviceName: undefined,
      favoriteSource: undefined,
      name: label ? label(cleanName, totalSources) : cleanName,
      models,
      defaultModelAllowed: allowDefault ? undefined : false,
      availability: hasUsableCandidate
        ? (isPluginEngineSelectable(base) ? base.availability : { state: 'available' })
        : (base.availability.state === 'unavailable' ? base.availability : { state: 'unavailable' }),
      reportsUsage: undefined,
      hidden: undefined,
    });
    for (const member of members) memberOf.set(memberKey(member.deviceId, member.providerId), id);
  }
  if (virtual.length === 0) return none;
  return {
    engines: [...virtual, ...engines],
    hit: (providerId, modelId) => (providerId ? hits.get(`${providerId}\u0000${modelId}`) ?? null : null),
    shownAs: (_providerId, activeRouteId) => (activeRouteId && byRoute.get(activeRouteId)) || null,
    mergedOf: (providerId, modelId, agentDeviceId) => {
      const merged = memberOf.get(memberKey(agentDeviceId, providerId));
      if (!merged) return null;
      const mapped = candidateRepModel.get(`${memberKey(agentDeviceId, providerId)}\u0000${modelId}`);
      return mapped?.routeProviderId === merged ? { providerId: merged, modelId: mapped.modelId } : null;
    },
  };
}

export function resolveMobileSourceRouteStoredIdentity(
  sourceRoutes: Pick<MobileSourceRouteProviders, 'hit'>,
  providerId: string,
  modelId: string,
  agent?: AgentKind,
): { providerId: string; modelId: string; agentDeviceId: string | null } | null {
  if (!isMobileSourceRouteProviderId(providerId)) {
    return { providerId, modelId, agentDeviceId: null };
  }
  const hit = sourceRoutes.hit(providerId, modelId, agent);
  if (!hit) return null;
  return {
    providerId: hit.candidate.providerId,
    modelId: hit.candidate.model,
    agentDeviceId: hit.candidate.agentDeviceId ?? null,
  };
}

export function implicitMobileSourceRouteSelection(
  payload: HostModelGroupsPayload | null | undefined,
  current: { providerId?: string | null; model: string; agentDeviceId?: string | null },
): { type: 'route'; id: string } | null {
  if (!payload || !current.providerId) return null;
  const hiddenParents = new Set(payload.sourceRoutes.filter((route) => route.hidden).map((route) => route.id));
  const listedAlone = new Set(
    payload.sourceRoutes.flatMap((route) =>
      route.sources
        .filter((source) => source.sameModelsOnly)
        .map((source) => `${route.id}\u0000${memberKey(source.agentDeviceId, source.providerId)}`),
    ),
  );
  const route = payload.expandedRoutes.find((item) =>
    !item.hidden
    && !hiddenParents.has(item.parent.id)
    && item.candidates.some((candidate) =>
      !candidate.off
      && (candidate.agentDeviceId ?? null) === (current.agentDeviceId ?? null)
      && candidate.providerId === current.providerId
      && candidate.model === current.model
      && !listedAlone.has(`${item.parent.id}\u0000${memberKey(candidate.agentDeviceId, candidate.providerId)}`),
    ),
  );
  return route ? { type: 'route', id: route.id } : null;
}
