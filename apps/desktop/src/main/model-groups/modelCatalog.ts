import { createHash } from 'node:crypto';
import type { OrcaMcpDeps } from '@cindy/mcps';
import { isModelVisible, type AgentKind, type ProviderView } from '@cindy/model-providers';
import { expandMergedSources, type ModelGroupCandidate, type ModelGroupsConfig } from '../../shared/modelGroups.js';
import { pluginEngineHostProviderIdFromProviderId, type PluginEngineView } from '../../shared/pluginEngines.js';
import { isLocalCandidateUsable, resolveModelLabel } from './aiDiscovery.js';

type List = OrcaMcpDeps['listAvailableModels'];
type Request = Parameters<List>[0];
type Catalog = Extract<Awaited<ReturnType<List>>, { ok: true }>;
export type CatalogQuery = NonNullable<Request['overview']>;
export type Source = { provider: string; device: string; account?: string; agent: string; model: string; label: string; sourceName?: string };
export type Facts = Record<string, unknown>;
export interface CatalogContext {
  config: ModelGroupsConfig;
  providers: ProviderView[];
  pluginEngines: PluginEngineView[];
  quota: (source: Source) => { origin: string; billing: string; shared_out?: boolean; pools: Map<string, Facts>; reason?: string };
  visibility?: (agent: AgentKind, provider: string, model: string) => boolean | undefined;
  activity: Facts;
  defaults: Facts;
}

export function safeProviderId(id: string | null | undefined) {
  if (!id || /[\s\p{Cc}]|:\/\//u.test(id)) return undefined;
  return !id.includes('@') || pluginEngineHostProviderIdFromProviderId(id) ? id : undefined;
}

export function catalogRef(...parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 14);
}

export function sourceRef(device: string, provider: string) {
  return catalogRef('source', device, provider);
}

export function describeModelCatalog(request: Request, catalog: Catalog, context?: CatalogContext, selfDeviceId?: string): Facts {
  const { query, offset } = request.overview!;
  const needle = query.toLowerCase();
  const matches = (...values: (string | undefined)[]) => values.some(value => value?.toLowerCase().includes(needle));
  const device = !request.executionDeviceId || request.executionDeviceId === selfDeviceId ? 'local' : request.executionDeviceId;
  const location = (catalog.agentDeviceId === undefined ? request.agentDeviceId : catalog.agentDeviceId) ?? 'local';
  const localProviderNames = new Map(context?.providers.map(provider => [provider.id, provider.name]));
  for (const engine of context?.pluginEngines ?? []) localProviderNames.set(engine.providerId, engine.name);
  const providerNames = location === 'local' ? localProviderNames : new Map<string, string>();
  for (const models of [catalog.codex, catalog.claude_code, catalog.pi]) {
    for (const model of models ?? []) {
      for (const provider of model.providers ?? []) providerNames.set(provider.id, provider.name);
    }
  }
  for (const engine of catalog.pluginEngines ?? []) providerNames.set(engine.providerId, engine.name);
  const sourceName = (device: string, provider: string) => device === 'local' ? localProviderNames.get(provider)
    : device === location ? providerNames.get(provider) : undefined;
  const sources = new Map<string, Facts>();
  const pools = new Map<string, Facts>();
  const members = new Map<string, Facts>();
  const member = (s: Source, available?: boolean, evidence?: string) => {
    const id = catalogRef(s.device, s.provider, s.agent, s.model, s.account);
    const previous = members.get(id);
    if (previous) {
      if (evidence) previous.membership_source = evidence;
      return id;
    }
    const ref = sourceRef(s.device, s.provider);
    const facts = context?.quota(s);
    sources.set(ref, { provider_id: safeProviderId(s.provider), provider_device_id: s.device, origin: facts?.origin ?? 'unknown',
      shared_out: facts?.shared_out ?? null });
    for (const [key, pool] of facts?.pools ?? []) {
      const previous = pools.get(key);
      if (!previous || (typeof pool.updated_at === 'number'
        && (typeof previous.updated_at !== 'number' || pool.updated_at > previous.updated_at))) pools.set(key, pool);
    }
    members.set(id, { source: ref, agent_kind: s.agent, model: s.model, available: available ?? null,
      membership_source: evidence, billing: facts?.billing, pools: facts ? [...facts.pools.keys()] : [],
      quota_unknown: facts ? facts.reason : 'details_unavailable' });
    return id;
  };
  const merged: (() => Facts)[] = [];
  const custom: (() => Facts)[] = [];
  const direct: (() => Facts)[] = [];
  const routes = [...(catalog.mergedProviderRoutes ?? []).map(item => ({ ...item, kind: 'merged_provider' })),
    ...(catalog.customRoutes ?? []).map(item => ({ ...item, kind: 'custom' }))];
  const groups = routes.length ? routes : catalog.modelGroups ?? [];
  for (const group of groups) {
    const route = context?.config.routes.find(r => !r.hidden && r.id === group.id);
    const candidates = route && context ? expandMergedSources(route, context.config).candidates.filter(c => !c.off) : [];
    const describe = (c: ModelGroupCandidate): Source => ({
      provider: c.providerId, device: c.agentDeviceId ?? 'local', account: c.accountId,
      agent: c.agentKind === 'cc' ? 'claude-code' : c.agentKind, model: c.model,
      label: context ? resolveModelLabel(c, context.config, context) ?? c.model : c.model,
      sourceName: sourceName(c.agentDeviceId ?? 'local', c.providerId),
    });
    const entries = candidates.map(c => ({ c, s: describe(c) }));
    const labels = [...new Set(entries.map(({ s }) => s.label))];
    const hit = entries.filter(({ s }) => (!request.agent || request.agent === s.agent)
      && matches(s.label, s.model, s.provider, s.sourceName));
    if (request.agent && entries.length && !entries.some(({ s }) => s.agent === request.agent)) continue;
    const fallback = 'models' in group ? group.models ?? [] : [];
    if (!hit.length && !matches(group.name, group.id, ...fallback, 'parentName' in group ? group.parentName : undefined)) continue;
    const fixed = group.kind === 'merged_provider';
    (fixed ? merged : custom).push(() => {
      const availability = new Map(entries.map(entry => [entry, isLocalCandidateUsable(entry.c, context)]));
      const usability = [...availability.values()];
      const limit = 48;
      const matched = entries.length > limit ? new Set(hit) : null;
      const selected = matched?.size
        ? [...hit.slice(0, limit), ...entries.filter(entry => !matched.has(entry)).slice(0, Math.max(0, limit - hit.length))]
        : entries.slice(0, limit);
      const rows = selected.map(entry => {
        const { s, c } = entry;
        return { member: member(s, availability.get(entry)), tier: c.via ? c.via.tier ?? 'primary' : c.tier ?? 'primary',
          inner_tier: c.via ? c.tier ?? 'primary' : undefined, allow_credits: c.allowCredits };
      });
      return { kind: group.kind ?? 'group', name: group.name, select: { device, model_group: group.id },
        match: !route ? 'summary_only' : !hit.length ? 'group' : fixed ? 'fixed_model' : hit.length === entries.length ? 'all_members' : 'includes',
        models: labels.length ? labels : fallback, strategy: group.strategy, auto_switch: route ? route.autoSwitch !== false : null,
        exceptions: route?.exceptions?.map(item => item.when.type), combinations: entries.length || group.sources,
        unique_sources: route ? new Set(entries.map(({ s }) => sourceRef(s.device, s.provider))).size : null,
        available: 'available' in group && group.available !== undefined ? group.available
          : usability.includes(true) ? true
          : usability.length && usability.every(value => value === false) ? false : null, members: rows,
        incomplete: !route || entries.length > rows.length || undefined };
    });
  }
  const add = (agent: string, model: string, label: string, provider: string, name: string, available: boolean,
    evidence?: string, isDefault?: boolean) => {
    if (!matches(model, label, provider, name)) return;
    if (location === 'local' && context && agent !== 'acp') {
      const kind = agent as AgentKind;
      const view = context.providers.find(p => p.id === provider);
      const item = view?.models[kind]?.find(m => m.id === model);
      if (view?.hidden || !isModelVisible(context.visibility?.(kind, provider, model), item?.defaultEnabled)) return;
    }
    const pin = safeProviderId(provider) !== undefined && (agent === 'acp' || (location === 'local' && device === 'local'));
    direct.push(() => ({ kind: 'direct', label, select: { device, provider_device_id: location, agent_kind: agent,
      provider_id: pin ? provider : undefined, model }, source_pinned: pin, default_provider: isDefault,
      member: member({ agent, model, label, provider, device: location, sourceName: name }, available, evidence) }));
  };
  for (const key of ['codex', 'claude_code', 'pi'] as const) {
    for (const model of catalog[key] ?? []) {
      for (const p of model.providers ?? []) add(key === 'claude_code' ? 'claude-code' : key, model.id, model.label,
        p.id, p.name, true, p.modelDetails?.membershipSource, model.defaultProviderId ? model.defaultProviderId === p.id : undefined);
    }
  }
  for (const engine of catalog.pluginEngines ?? []) {
    for (const m of engine.models)
      add('acp', m.id, m.label, engine.providerId, engine.name, engine.available);
  }
  const pages = [];
  for (let i = 0; i < Math.max(merged.length, custom.length, direct.length); i++) {
    for (const entry of [merged[i], custom[i], direct[i]]) if (entry) pages.push(entry);
  }
  const choices = [];
  for (const build of pages.slice(offset, offset + 16)) {
    choices.push(build());
    if (choices.length >= 3 && (members.size >= 40 || pools.size >= 48)) break;
  }
  return { device, provider_device_id: location, query, choices, members: Object.fromEntries(members),
    sources: Object.fromEntries(sources), pools: Object.fromEntries(pools),
    locations: catalog.locations?.map(item => item.agentDeviceId),
    total: pages.length, next_offset: offset + choices.length < pages.length ? offset + choices.length : undefined,
    plugin_engine_catalog_unavailable: catalog.pluginEngineCatalogUnavailable,
    defaults: context?.defaults, activity: context?.activity, details_unavailable: context ? undefined : 'remote_or_restricted' };
}
