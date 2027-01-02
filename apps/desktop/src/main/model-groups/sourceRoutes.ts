import { createHash } from 'node:crypto';
import { scrubProviderShareLabel } from '@cindy/device-link';
import { GOOGLE_GEMINI_PROVIDER_NAME, isAntigravityEngine } from '@cindy/maker-shared/branding';
import {
  effectiveSubscriptionAccountKeys,
  listedSourceFolds,
  recommendedAgentForModel,
  resolveWireModelId,
  unifiedModelKeyId,
  type AgentKind,
  type ProviderView,
} from '@cindy/model-providers';
import { CONNECTION_BRANDS, CONNECTION_BRAND_OPTIONS, resolveProviderLogoKind } from '@cindy/model-providers/branding';
import {
  MODEL_GROUP_AUTO_PREFIX,
  MODEL_GROUP_EXPANDED_LIMIT,
  MODEL_GROUP_EXPANDED_PREFIX,
  MODEL_GROUP_LIMITS,
  type ModelGroupAgentKind,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupSource,
  type ModelGroupSourceRoute,
  modelGroupCandidateKey,
  modelGroupMergedSourceId,
  modelGroupSourceKey,
} from '../../shared/modelGroups.js';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isPluginEngineModelDisabled,
  isPluginEngineOfferedRemotely,
  pluginEngineKeyFromProviderId,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';
import { isOrganizationPluginNamespace, parsePluginStoragePart } from '../../shared/pluginIdentity.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';

const GROUP_KIND: Partial<Record<AgentKind, ModelGroupAgentKind>> = { 'claude-code': 'cc', codex: 'codex', pi: 'pi' };

const NOT_A_FAMILY = new Set(['xd', 'cindy']);
const FAMILY_OF: Record<string, string> = { 'openai-spectrum': 'openai' };

export function providerFamily(view: ProviderView): string | null {
  const kind = view.logoKind ?? resolveProviderLogoKind(view.id, view.routing);
  if (!kind || NOT_A_FAMILY.has(kind)) return null;
  return FAMILY_OF[kind] ?? kind;
}

const usable = (view: ProviderView) => view.connected && !view.suspended && !view.removed && !view.subscriptionPoolAlias;

const usableLocalPluginEngine = (engine: PluginEngineView) => !engine.suspended && engine.availability.state !== 'unavailable';
const usableRemotePluginEngine = (engine: PluginEngineView) => isPluginEngineOfferedRemotely(engine);

export function pluginEngineFamily(engine: Pick<PluginEngineView, 'providerId' | 'ghostId' | 'name'>): string | null {
  if (isAntigravityEngine(engine)) return 'antigravity';
  const rawKey = pluginEngineKeyFromProviderId(engine.providerId);
  if (!rawKey) return null;
  const baseKey = rawKey.replace(/~[a-z0-9]{8}$/, '');
  const sep = baseKey.lastIndexOf(':');
  if (sep <= 0 || sep >= baseKey.length - 1) return null;
  const storagePart = baseKey.slice(0, sep);
  const harnessId = baseKey.slice(sep + 1);
  const parsed = parsePluginStoragePart(storagePart);
  if (!parsed) return `acp:${baseKey}`;
  return isOrganizationPluginNamespace(parsed.namespace)
    ? `acp:${storagePart}:${harnessId}`
    : `acp:${parsed.ghostId}:${harnessId}`;
}

export function isPluginEngineModelSelectable(engine: PluginEngineView, modelId: string): boolean {
  const disabledIds = engine.disabledModels?.map((item) => item.id);
  if (isPluginEngineModelDisabled(modelId, disabledIds)) return false;
  if (modelId === PLUGIN_ENGINE_DEFAULT_MODEL) return engine.defaultModelAllowed !== false;
  return engine.models.length === 0 || engine.models.some((item) => item.id === modelId);
}

export interface SourceCatalogAccount {
  id: string;
  label: string;
  accountKey?: string;
  paused?: boolean;
  usable?: boolean;
  supportedModelIds?: ReadonlySet<string>;
  apiConnectionId?: string;
}

export interface SourceCatalog {
  views: readonly ProviderView[];
  agents: readonly string[];
  localAccounts?: ReadonlyMap<string, readonly SourceCatalogAccount[]>;
  pluginEngines?: readonly PluginEngineView[];
  remote?: ReadonlyMap<string, readonly ProviderView[]>;
  remotePluginEngines?: ReadonlyMap<string, readonly PluginEngineView[]>;
  available(candidate: ModelGroupCandidate, views: readonly ProviderView[], agents: readonly string[]): boolean;
  pluginEngineAvailable?(candidate: ModelGroupCandidate, engine: PluginEngineView): boolean;
  usedThrough?(providerId: string): string | null;
}

const REMOTE_AGENTS: readonly string[] = ['codex', 'claude-code', 'pi'];

const locationViews = (catalog: SourceCatalog, agentDeviceId: string | undefined) =>
  (agentDeviceId ? catalog.remote?.get(agentDeviceId) ?? [] : catalog.views);
const locationPluginEngines = (catalog: SourceCatalog, agentDeviceId: string | undefined) =>
  (agentDeviceId ? catalog.remotePluginEngines?.get(agentDeviceId) ?? [] : catalog.pluginEngines ?? []);
const locationAgents = (catalog: SourceCatalog, agentDeviceId: string | undefined) => (agentDeviceId ? REMOTE_AGENTS : catalog.agents);

type FamilyMember = {
  id: string;
  name: string;
  view?: ProviderView;
  agentDeviceId?: string;
  accountId?: string;
  account?: SourceCatalogAccount;
  sameModelsOnly?: true;
};

function activeLocalPluginEngineAccounts(
  catalog: Pick<SourceCatalog, 'localAccounts'>,
  providerId: string,
): readonly SourceCatalogAccount[] | null {
  if (!catalog.localAccounts?.has(providerId)) return null;
  const all = catalog.localAccounts.get(providerId) ?? [];
  return all.filter((account) => account.paused !== true);
}

function localPluginEngineAccountsOfferModel(
  accounts: readonly SourceCatalogAccount[] | null,
  modelId: string,
): boolean {
  if (accounts === null) return true;
  if (accounts.length === 0) return false;
  if (modelId === PLUGIN_ENGINE_DEFAULT_MODEL) return true;
  return accounts.some((account) => !account.supportedModelIds || account.supportedModelIds.has(modelId));
}

function pluginEngineModelKeys(
  engine: PluginEngineView,
  activeAccounts: readonly SourceCatalogAccount[] | null = null,
): Set<string> {
  return new Set(
    engine.models
      .filter((model) => isPluginEngineModelSelectable(engine, model.id) && localPluginEngineAccountsOfferModel(activeAccounts, model.id))
      .map((model) => pluginEngineSourceModelKey(model.id)),
  );
}

const memberSourceKey = (member: Pick<FamilyMember, 'id' | 'agentDeviceId' | 'accountId'>) =>
  modelGroupSourceKey({
    providerId: member.id,
    ...(member.agentDeviceId ? { agentDeviceId: member.agentDeviceId } : {}),
    ...(member.accountId ? { accountId: member.accountId } : {}),
  });

const isOwnProviderView = (view: ProviderView | undefined, agentDeviceId: string | undefined): view is ProviderView =>
  Boolean(view) && (!agentDeviceId || !isProviderShareAgentDeviceId(agentDeviceId));

function flattenableAccounts(
  catalog: Pick<SourceCatalog, 'localAccounts'>,
  providerId: string,
): readonly SourceCatalogAccount[] | null {
  const all = catalog.localAccounts?.get(providerId);
  const active = all?.filter((account) => account.paused !== true);
  return all && all.length >= 2 && active && active.length > 0 ? active : null;
}

function accountKeysFor(
  view: ProviderView | undefined,
  accountId: string | undefined,
  account: SourceCatalogAccount | undefined,
): readonly string[] {
  if (accountId) return account?.accountKey ? [account.accountKey] : [];
  return view ? (effectiveSubscriptionAccountKeys(view) ?? []) : [];
}

interface RunnableProviderModel {
  key: string;
  name: string;
  candidate: ModelGroupCandidate;
}

function runnableProviderModels(
  catalog: Pick<SourceCatalog, 'views' | 'agents' | 'available' | 'remote' | 'localAccounts'>,
  view: ProviderView,
  source: Pick<ModelGroupSource, 'agentDeviceId' | 'accountId' | 'off' | 'weight' | 'tier' | 'allowCredits'>,
  account?: SourceCatalogAccount,
): RunnableProviderModel[] {
  if (!usable(view)) return [];
  const views = locationViews(catalog as SourceCatalog, source.agentDeviceId);
  const agents = locationAgents(catalog as SourceCatalog, source.agentDeviceId);
  const allowed = agents.filter((agent): agent is AgentKind => agent in GROUP_KIND);
  const seen = new Set<string>();
  const out: RunnableProviderModel[] = [];
  for (const agent of allowed) {
    for (const model of view.models?.[agent] ?? []) {
      const key = sourceModelKey(view, agent, model.id);
      if (model.disabled || seen.has(key)) continue;
      if (account?.supportedModelIds && !account.supportedModelIds.has(model.id.replace(/^chatgpt\//, ''))) continue;
      const own = unifiedModelKeyId(model.id);
      const recommended = recommendedAgentForModel(views as ProviderView[], view.id, own, { agents: allowed });
      const agentKind = recommended ? GROUP_KIND[recommended] : undefined;
      const wire = recommended ? resolveWireModelId(view, own, recommended) : null;
      if (!recommended || !agentKind || !wire) continue;
      const candidate: ModelGroupCandidate = {
        agentKind, providerId: view.id, model: wire,
        ...(source.agentDeviceId ? { agentDeviceId: source.agentDeviceId } : {}),
        ...(source.accountId ? { accountId: source.accountId } : {}),
        ...(source.off ? { off: true } : {}),
        ...(source.weight ? { weight: source.weight } : {}),
        ...(source.tier ? { tier: source.tier } : {}),
        ...(source.allowCredits === true ? { allowCredits: true } : {}),
      };
      if (!catalog.available(candidate, views, agents)) continue;
      seen.add(key);
      out.push({
        key,
        name: view.models?.[recommended]?.find((item) => item.id === wire)?.name ?? model.name ?? key,
        candidate,
      });
    }
  }
  return out;
}

function withoutRepeatedAccounts(
  members: readonly FamilyMember[],
  catalog: Pick<SourceCatalog, 'views' | 'agents' | 'available' | 'remote' | 'localAccounts'>,
  offKeys: ReadonlySet<string>,
): FamilyMember[] {
  const runnableKeys = members.map((member) => (
    isOwnProviderView(member.view, member.agentDeviceId)
      ? new Set(runnableProviderModels(
          catalog,
          member.view,
          {
            ...(member.agentDeviceId ? { agentDeviceId: member.agentDeviceId } : {}),
            ...(member.accountId ? { accountId: member.accountId } : {}),
          },
          member.account,
        ).map((item) => item.key))
      : null
  ));
  const keysOf = members.map((member) => accountKeysFor(member.view, member.accountId, member.account));
  const modelsCoveredBy = (innerModels: ReadonlySet<string>, outerModels: ReadonlySet<string> | null) => {
    if (!outerModels) return false;
    for (const key of innerModels) if (!outerModels.has(key)) return false;
    return true;
  };
  const singleCovers = (outerIndex: number, innerIndex: number) => {
    const outer = members[outerIndex];
    const inner = members[innerIndex];
    if (!isOwnProviderView(outer.view, outer.agentDeviceId) || !isOwnProviderView(inner.view, inner.agentDeviceId)) return false;
    if (!inner.agentDeviceId && outer.agentDeviceId) return false;
    if (offKeys.has(memberSourceKey(outer))) return false;
    const innerKeys = keysOf[innerIndex];
    const outerKeys = keysOf[outerIndex];
    if (innerKeys.length === 0 || outerKeys.length === 0) return false;
    if (!innerKeys.every((key) => outerKeys.includes(key))) return false;
    const innerModels = runnableKeys[innerIndex];
    if (!innerModels) return false;
    return modelsCoveredBy(innerModels, runnableKeys[outerIndex]);
  };
  const coveredByActiveLocals = (innerIndex: number) => {
    const inner = members[innerIndex];
    if (!inner.agentDeviceId || !isOwnProviderView(inner.view, inner.agentDeviceId)) return false;
    const innerKeys = keysOf[innerIndex];
    const innerModels = runnableKeys[innerIndex];
    if (innerKeys.length === 0 || !innerModels) return false;
    return innerKeys.every((key) => members.some((outer, outerIndex) =>
      outerIndex !== innerIndex
      && !outer.agentDeviceId
      && isOwnProviderView(outer.view, outer.agentDeviceId)
      && !offKeys.has(memberSourceKey(outer))
      && keysOf[outerIndex].includes(key)
      && modelsCoveredBy(innerModels, runnableKeys[outerIndex])));
  };
  return members.filter((_, index) => {
    if (coveredByActiveLocals(index)) return false;
    return !members.some((_, at) => at !== index && singleCovers(at, index) && (at < index || !singleCovers(index, at)));
  });
}

const COPY_SUFFIX = /\s\((?:[2-9]|[1-9]\d+)\)$/;
const PLUGIN_ACCOUNT_SUFFIX = /~[a-z0-9]{8}$/;
const FAMILY_FALLBACK_NAME = new Map<string, string>([
  ...CONNECTION_BRAND_OPTIONS.map(({ value, label }): [string, string] => [CONNECTION_BRANDS[value], label]),
  ['antigravity', GOOGLE_GEMINI_PROVIDER_NAME],
]);

function autoSourceRouteName(family: string, own: readonly FamilyMember[]): string {
  const lead = own.find((member) => !member.agentDeviceId && member.id === family)
    ?? own.find((member) => !PLUGIN_ACCOUNT_SUFFIX.test(member.id)) ?? own[0];
  const fallback = FAMILY_FALLBACK_NAME.get(family) ?? lead.name;
  const raw = PLUGIN_ACCOUNT_SUFFIX.test(lead.id)
    ? lead.name.replace(/\s*·[\s\S]*$/, '').trim() || lead.name
    : lead.name;
  const identities = [lead.view?.subscriptionAccount?.identity, lead.view?.openAiAccount?.identity];
  const cleaned = scrubProviderShareLabel(raw, identities, fallback).replace(COPY_SUFFIX, '').trim();
  return (cleaned || fallback).slice(0, MODEL_GROUP_LIMITS.name);
}

function isUnverifiedAnthropicPool(
  view: ProviderView,
  localAccounts?: ReadonlyMap<string, readonly SourceCatalogAccount[]>,
): boolean {
  if ((effectiveSubscriptionAccountKeys(view)?.length ?? 0) > 0) return false;
  if (view.subscriptionAccountPool === 'anthropic' || view.subscriptionPool === 'anthropic') return true;
  const isAnthropic = view.id === 'anthropic' || view.auth?.native === 'claude';
  return isAnthropic && (localAccounts?.get(view.id)?.length ?? 0) >= 2;
}

export function buildAutoSourceRoutes(
  catalog: Pick<SourceCatalog, 'views' | 'agents' | 'available' | 'remote' | 'localAccounts' | 'pluginEngines' | 'remotePluginEngines'>,
  config: Pick<ModelGroupsConfig, 'hiddenAuto' | 'autoName' | 'autoStrategy' | 'autoSwitchOff' | 'autoReservePercent' | 'autoEffort' | 'autoSources' | 'autoExceptions' | 'autoModelShown'>,
  single = false,
): ModelGroupSourceRoute[] {
  const views = catalog.views.filter(view => !view.subscriptionPoolAlias);
  const others = [...(catalog.remote ?? [])].map(([deviceId, providers]) => ({ deviceId, providers: providers.filter(view => !view.subscriptionPoolAlias) }));
  const unverifiedAnthropicLocalIds = new Set(
    views.filter((view) => isUnverifiedAnthropicPool(view, catalog.localAccounts)).map((view) => view.id),
  );
  const folds = listedSourceFolds({
    base: views,
    baseExempt: (id) => unverifiedAnthropicLocalIds.has(id),
    others: others
      .filter((other) => !isProviderShareAgentDeviceId(other.deviceId))
      .map((other) => ({
        ...other,
        providers: other.providers.filter((view) =>
          !isUnverifiedAnthropicPool(view)
          && !(unverifiedAnthropicLocalIds.has(view.id) && !(effectiveSubscriptionAccountKeys(view)?.length)),
        ),
      })),
  });
  const families = new Map<string, FamilyMember[]>();
  const add = (view: ProviderView, agentDeviceId?: string) => {
    const family = usable(view) ? providerFamily(view) : null;
    if (!family) return;
    if (!agentDeviceId) {
      const accounts = flattenableAccounts(catalog, view.id);
      if (accounts) {
        const expanded = accounts.map((account): FamilyMember => ({
          id: view.id,
          name: view.name,
          view,
          accountId: account.id,
          account,
        }));
        families.set(family, [...(families.get(family) ?? []), ...expanded]);
        return;
      }
    }
    families.set(family, [...(families.get(family) ?? []), { id: view.id, name: view.name, view, ...(agentDeviceId ? { agentDeviceId } : {}) }]);
  };
  const engineOffers: { engine: PluginEngineView; agentDeviceId?: string; family: string | null; keys: ReadonlySet<string> }[] = [];
  const addPluginEngine = (engine: PluginEngineView, agentDeviceId?: string) => {
    const activeAccounts = !agentDeviceId ? activeLocalPluginEngineAccounts(catalog, engine.providerId) : null;
    const poolHasActive = activeAccounts === null || activeAccounts.length > 0;
    const ok = poolHasActive && (agentDeviceId ? usableRemotePluginEngine(engine) : usableLocalPluginEngine(engine));
    const hasModels = engine.models.some((model) => isPluginEngineModelSelectable(engine, model.id) && localPluginEngineAccountsOfferModel(activeAccounts, model.id))
      || (engine.models.length === 0 && engine.defaultModelAllowed !== false);
    const family = ok && hasModels ? pluginEngineFamily(engine) : null;
    if (family) {
      const accounts = !agentDeviceId ? flattenableAccounts(catalog, engine.providerId) : null;
      if (accounts) {
        const expanded = accounts.map((account): FamilyMember => ({
          id: engine.providerId,
          name: engine.name,
          accountId: account.id,
          account,
        }));
        families.set(family, [...(families.get(family) ?? []), ...expanded]);
      } else {
        families.set(family, [...(families.get(family) ?? []), { id: engine.providerId, name: engine.name, ...(agentDeviceId ? { agentDeviceId } : {}) }]);
      }
    }
    const keys = ok ? pluginEngineModelKeys(engine, activeAccounts) : null;
    if (keys && keys.size > 0) engineOffers.push({ engine, ...(agentDeviceId ? { agentDeviceId } : {}), family, keys });
  };
  const sameModelSources = (family: string, members: readonly FamilyMember[]): FamilyMember[] => {
    if (engineOffers.length === 0) return [];
    const keys = new Set<string>();
    for (const member of members) {
      if (!member.view) continue;
      const source = {
        ...(member.agentDeviceId ? { agentDeviceId: member.agentDeviceId } : {}),
        ...(member.accountId ? { accountId: member.accountId } : {}),
      };
      for (const item of runnableProviderModels(catalog, member.view, source, member.account)) keys.add(item.key);
    }
    if (keys.size === 0) return [];
    return engineOffers
      .filter((offer) => offer.family !== family && [...offer.keys].some((key) => keys.has(key)))
      .map((offer): FamilyMember => ({
        id: offer.engine.providerId, name: offer.engine.name,
        ...(offer.agentDeviceId ? { agentDeviceId: offer.agentDeviceId } : {}),
        sameModelsOnly: true,
      }));
  };
  for (const view of views) if (!folds.hiddenBase.has(view.id)) add(view);
  for (const { deviceId, providers } of others) {
    for (const view of providers) if (!folds.hiddenOther.get(deviceId)?.has(view.id)) add(view, deviceId);
  }
  for (const engine of catalog.pluginEngines ?? []) addPluginEngine(engine);
  for (const [deviceId, engines] of catalog.remotePluginEngines ?? []) {
    for (const engine of engines) addPluginEngine(engine, deviceId);
  }
  const hidden = new Set(config.hiddenAuto ?? []);
  const switchOff = new Set(config.autoSwitchOff ?? []);
  const routes: ModelGroupSourceRoute[] = [];
  for (const [family, found] of families) {
    const id = `${MODEL_GROUP_AUTO_PREFIX}${family}`.slice(0, MODEL_GROUP_LIMITS.id);
    const saved = config.autoSources?.[id] ?? [];
    const rank = new Map(saved.map((source, index) => [modelGroupSourceKey(source), { index, source }]));
    const savedFor = (source: Pick<ModelGroupSource, 'providerId' | 'agentDeviceId' | 'accountId'>) => {
      const exact = rank.get(modelGroupSourceKey(source));
      if (exact) return { ...exact, exact: true as const };
      const whole = source.accountId ? rank.get(modelGroupSourceKey({ providerId: source.providerId })) : undefined;
      return whole ? { ...whole, exact: false as const } : undefined;
    };
    const offKeys = new Set<string>();
    for (const member of found) {
      const source = {
        providerId: member.id,
        ...(member.agentDeviceId ? { agentDeviceId: member.agentDeviceId } : {}),
        ...(member.accountId ? { accountId: member.accountId } : {}),
      };
      if (savedFor(source)?.source.off) offKeys.add(memberSourceKey(member));
    }
    const own = withoutRepeatedAccounts(found, catalog, offKeys);
    if (own.length === 0) continue;
    const members = [...own, ...sameModelSources(family, own)];
    if (single ? members.length !== 1 : members.length < 2) continue;
    const detected = members.map(({ id: providerId, agentDeviceId, accountId, sameModelsOnly, account }) => ({
      source: {
        providerId,
        ...(agentDeviceId ? { agentDeviceId } : {}),
        ...(accountId ? { accountId } : {}),
        ...(sameModelsOnly ? { sameModelsOnly } : {}),
      } satisfies ModelGroupSource,
      accountPayAsYouGo: Boolean(account?.apiConnectionId),
    }));
    const ordered = detected
      .map(({ source, accountPayAsYouGo }, index) => ({ source, accountPayAsYouGo, index, saved: savedFor(source) }))
      .sort((a, b) => (a.saved ? a.saved.index : saved.length + a.index) - (b.saved ? b.saved.index : saved.length + b.index) || a.index - b.index)
      .map(({ source, accountPayAsYouGo, saved: kept }): ModelGroupSource => ({
        ...source,
        ...(kept?.source.off ? { off: true } : {}),
        ...(kept?.source.weight ? { weight: kept.source.weight } : {}),
        ...(kept?.exact && kept.source.allowCredits === true ? { allowCredits: true } : {}),
        ...(kept?.source.tier && (kept.exact || !accountPayAsYouGo) ? { tier: kept.source.tier } : {}),
      }));
    const customName = config.autoName?.[id]?.trim().slice(0, MODEL_GROUP_LIMITS.name) || '';
    routes.push({
      id,
      name: customName || autoSourceRouteName(family, own),
      strategy: config.autoStrategy?.[id] ?? 'expiring',
      sources: ordered.slice(0, MODEL_GROUP_LIMITS.candidates),
      ...(switchOff.has(id) ? { autoSwitch: false as const } : {}),
      ...(config.autoReservePercent?.[id] !== undefined ? { reservePercent: config.autoReservePercent[id] } : {}),
      ...(config.autoEffort?.[id] ? { effort: config.autoEffort[id] } : {}),
      ...(config.autoExceptions?.[id]?.length ? { exceptions: config.autoExceptions[id] } : {}),
      ...(Object.keys(config.autoModelShown?.[id] ?? {}).length > 0 ? { modelShown: config.autoModelShown![id] } : {}),
      auto: true,
      ...(customName ? { customName: true as const } : {}),
      ...(hidden.has(id) ? { hidden: true as const } : {}),
    });
  }
  return routes;
}

export function sourceModelKey(view: ProviderView, agent: AgentKind, modelId: string): string {
  const declared = view.routing?.[agent]?.modelIdRewrite?.stripPrefix;
  const id = (declared && modelId.startsWith(declared) ? modelId.slice(declared.length) : modelId).toLowerCase();
  return unifiedModelKeyId(id.replace(/^[a-z0-9][a-z0-9._-]*\/([^/]+)$/, '$1'));
}

const expandedIds = new Map<string, string>();
const expandedId = (routeId: string, modelKey: string) => {
  const key = `${routeId}\u0000${modelKey}`;
  let id = expandedIds.get(key);
  if (!id) {
    id = `${MODEL_GROUP_EXPANDED_PREFIX}${createHash('sha256').update(key).digest('hex').slice(0, 40)}`;
    if (expandedIds.size >= 4096) expandedIds.clear();
    expandedIds.set(key, id);
  }
  return id;
};

export function pluginEngineSourceModelKey(modelId: string): string {
  return unifiedModelKeyId(modelId.toLowerCase().replace(/^[a-z0-9][a-z0-9._-]*\/([^/]+)$/, '$1'));
}

export function flattenManualSourceRoute(route: ModelGroupSourceRoute, catalog: SourceCatalog): ModelGroupSourceRoute {
  const settings = new Map(route.accountSettings?.map(source => [modelGroupSourceKey(source), source]));
  let changed = false;
  const seen = new Set<string>();
  const flattened: ModelGroupSource[] = [];
  for (const source of route.sources) {
    if (!source.agentDeviceId && !source.accountId) {
      const pool = catalog.localAccounts?.get(source.providerId);
      const single = pool?.length === 1 ? pool[0] : undefined;
      const singleKey = single && modelGroupSourceKey({ ...source, accountId: single.id });
      const accounts = single && !single.paused && singleKey && (settings.has(singleKey) || route.sourceOrder?.includes(singleKey))
        ? [single] : flattenableAccounts(catalog, source.providerId);
      if (accounts) {
        changed = true;
        for (const account of accounts) {
          const { tier: wholeTier, allowCredits: _wholeCredits, ...sourceRest } = source;
          const item: ModelGroupSource = {
            ...sourceRest,
            ...(wholeTier && !account.apiConnectionId ? { tier: wholeTier } : {}),
            accountId: account.id,
          };
          const key = modelGroupSourceKey(item);
          if (seen.has(key)) continue;
          seen.add(key);
          const override = settings.get(key);
          flattened.push(override ? { ...item, ...override } : item);
        }
        continue;
      }
    }
    const key = modelGroupSourceKey(source);
    if (seen.has(key)) continue;
    seen.add(key);
    flattened.push(source);
  }
  if (route.sourceOrder?.length) {
    const ranks = new Map(route.sourceOrder.map((key, index) => [key, index]));
    const ranked = flattened.filter(row => ranks.has(modelGroupSourceKey(row)))
      .sort((a, b) => ranks.get(modelGroupSourceKey(a))! - ranks.get(modelGroupSourceKey(b))!);
    let index = 0;
    for (const [at, row] of flattened.entries()) {
      if (ranks.has(modelGroupSourceKey(row))) flattened[at] = ranked[index++]!;
    }
    changed = true;
  }
  return changed ? { ...route, sources: flattened.slice(0, MODEL_GROUP_LIMITS.candidates) } : route;
}

function sourceUsableAt(catalog: SourceCatalog, providerId: string, agentDeviceId: string | undefined): boolean {
  if (pluginEngineKeyFromProviderId(providerId)) {
    const engine = locationPluginEngines(catalog, agentDeviceId).find((item) => item.providerId === providerId);
    return Boolean(engine && (agentDeviceId ? usableRemotePluginEngine(engine) : usableLocalPluginEngine(engine)));
  }
  return locationViews(catalog, agentDeviceId).some((view) => view.id === providerId && usable(view));
}

function sharedSourceSettings(rows: readonly ModelGroupSource[]): Pick<ModelGroupSource, 'off' | 'weight' | 'tier' | 'sameModelsOnly'> {
  const [first] = rows;
  const same = (field: 'off' | 'weight' | 'tier' | 'sameModelsOnly') => rows.every((row) => row[field] === first[field]);
  return {
    ...(first.off && same('off') ? { off: first.off } : {}),
    ...(first.weight && same('weight') ? { weight: first.weight } : {}),
    ...(first.tier && same('tier') ? { tier: first.tier } : {}),
    ...(first.sameModelsOnly && same('sameModelsOnly') ? { sameModelsOnly: first.sameModelsOnly } : {}),
  };
}

function sourcesWhereUsed(sources: readonly ModelGroupSource[], catalog: SourceCatalog): readonly ModelGroupSource[] {
  if (!catalog.usedThrough) return sources;
  const taken = new Set(sources.map(modelGroupSourceKey));
  return sources.flatMap((source) => {
    if (source.agentDeviceId) return [source];
    const via = catalog.usedThrough!(source.providerId);
    if (!via || !sourceUsableAt(catalog, source.providerId, via)) return [source];
    const rows = sources.filter((item) => item.providerId === source.providerId && !item.agentDeviceId);
    const there: ModelGroupSource = { providerId: source.providerId, agentDeviceId: via, ...sharedSourceSettings(rows) };
    const key = modelGroupSourceKey(there);
    if (taken.has(key)) return [];
    taken.add(key);
    return [there];
  });
}

export function expandSourceRouteDetail(route: ModelGroupSourceRoute, catalog: SourceCatalog): {
  routes: ModelGroupRoute[];
  stopped: { model: string; name: string }[];
} {
  type ExpandedItem = { candidate: ModelGroupCandidate; view?: ProviderView; account?: SourceCatalogAccount; off?: boolean };
  const byModel = new Map<string, { name: string; items: ExpandedItem[]; whole: boolean }>();
  const stopped = new Map<string, string>();
  const push = (key: string, name: string, item: ExpandedItem, whole: boolean) => {
    const entry = byModel.get(key) ?? { name, items: [], whole };
    if (whole && !entry.whole) { entry.name = name; entry.whole = true; }
    entry.items.push(item);
    byModel.set(key, entry);
  };
  for (const source of sourcesWhereUsed(route.sources, catalog)) {
    const whole = !source.sameModelsOnly;
    if (pluginEngineKeyFromProviderId(source.providerId)) {
      const engine = locationPluginEngines(catalog, source.agentDeviceId).find((item) => item.providerId === source.providerId);
      const ok = engine && (source.agentDeviceId ? usableRemotePluginEngine(engine) : usableLocalPluginEngine(engine));
      if (!engine || !ok) continue;
      for (const model of source.off || !whole ? [] : engine.disabledModels ?? []) {
        const key = pluginEngineSourceModelKey(model.id);
        if (!stopped.has(key)) stopped.set(key, model.displayName || model.id);
      }
      const hasLocalPool = !source.agentDeviceId && Boolean(catalog.localAccounts?.has(source.providerId));
      const poolAccounts = hasLocalPool ? (catalog.localAccounts?.get(source.providerId) ?? []) : null;
      const activePoolAccounts = !source.agentDeviceId ? activeLocalPluginEngineAccounts(catalog, source.providerId) : null;
      if (!source.agentDeviceId && source.accountId && poolAccounts !== null) {
        const named = poolAccounts.find((item) => item.id === source.accountId);
        if (!named || named.paused === true) continue;
      } else if (!source.agentDeviceId && !source.accountId && activePoolAccounts !== null && activePoolAccounts.length === 0) {
        continue;
      }
      const account = !source.agentDeviceId && source.accountId
        ? poolAccounts?.find((item) => item.id === source.accountId)
        : undefined;
      const models = engine.models.length > 0
        ? engine.models
        : (engine.defaultModelAllowed !== false ? [{ id: PLUGIN_ENGINE_DEFAULT_MODEL, displayName: PLUGIN_ENGINE_DEFAULT_MODEL }] : []);
      const seen = new Set<string>();
      for (const model of models) {
        if (!isPluginEngineModelSelectable(engine, model.id)) continue;
        if (source.accountId) {
          if (account?.supportedModelIds && model.id !== PLUGIN_ENGINE_DEFAULT_MODEL && !account.supportedModelIds.has(model.id)) continue;
        } else if (!localPluginEngineAccountsOfferModel(activePoolAccounts, model.id)) {
          continue;
        }
        const key = pluginEngineSourceModelKey(model.id);
        if (seen.has(key)) continue;
        const candidate: ModelGroupCandidate = {
          agentKind: 'acp', providerId: engine.providerId, model: model.id,
          ...(source.agentDeviceId ? { agentDeviceId: source.agentDeviceId } : {}),
          ...(source.accountId ? { accountId: source.accountId } : {}),
          ...(source.off ? { off: true } : {}),
          ...(source.weight ? { weight: source.weight } : {}),
          ...(source.tier ? { tier: source.tier } : {}),
        };
        if (catalog.pluginEngineAvailable && !catalog.pluginEngineAvailable(candidate, engine)) continue;
        seen.add(key);
        push(key, model.displayName || model.id, { candidate, account, off: source.off }, whole);
      }
      continue;
    }
    const views = locationViews(catalog, source.agentDeviceId);
    const view = views.find((item) => item.id === source.providerId);
    if (!view || !usable(view)) continue;
    const account = !source.agentDeviceId && source.accountId
      ? catalog.localAccounts?.get(source.providerId)?.find((item) => item.id === source.accountId)
      : undefined;
    const allowed = locationAgents(catalog, source.agentDeviceId).filter((agent): agent is AgentKind => agent in GROUP_KIND);
    for (const agent of source.off || !whole ? [] : allowed) {
      for (const model of view.models?.[agent] ?? []) {
        const key = sourceModelKey(view, agent, model.id);
        if (model.disabled && !stopped.has(key)) stopped.set(key, model.name ?? key);
      }
    }
    for (const { key, name, candidate } of runnableProviderModels(catalog, view, source, account)) {
      push(key, name, { candidate, view, account, off: source.off }, whole);
    }
  }
  const expanded = [...byModel].filter(([, entry]) => entry.whole);
  const deduplicateCandidates = (items: readonly ExpandedItem[]): ModelGroupCandidate[] => {
    if (!route.auto || items.length < 2) return items.map((item) => item.candidate);
    const keysOf = items.map((item) => accountKeysFor(item.view, item.candidate.accountId, item.account));
    const singleCovers = (outerIndex: number, innerIndex: number) => {
      const outer = items[outerIndex];
      const inner = items[innerIndex];
      if (outer.off) return false;
      if (!isOwnProviderView(outer.view, outer.candidate.agentDeviceId) || !isOwnProviderView(inner.view, inner.candidate.agentDeviceId)) return false;
      if (!inner.candidate.agentDeviceId && outer.candidate.agentDeviceId) return false;
      const innerKeys = keysOf[innerIndex];
      const outerKeys = keysOf[outerIndex];
      return innerKeys.length > 0 && outerKeys.length > 0 && innerKeys.every((key) => outerKeys.includes(key));
    };
    const coveredByActiveLocals = (innerIndex: number) => {
      const inner = items[innerIndex];
      if (!inner.candidate.agentDeviceId || !isOwnProviderView(inner.view, inner.candidate.agentDeviceId)) return false;
      const innerKeys = keysOf[innerIndex];
      if (innerKeys.length === 0) return false;
      return innerKeys.every((key) => items.some((outer, outerIndex) =>
        outerIndex !== innerIndex
        && !outer.off
        && !outer.candidate.agentDeviceId
        && isOwnProviderView(outer.view, outer.candidate.agentDeviceId)
        && keysOf[outerIndex].includes(key)));
    };
    return items
      .filter((_, index) => !coveredByActiveLocals(index)
        && !items.some((_, at) => at !== index && singleCovers(at, index) && (at < index || !singleCovers(index, at))))
      .map((item) => item.candidate);
  };
  const routes = expanded.map(([key, entry]): ModelGroupRoute => ({
    id: expandedId(route.id, key),
    name: entry.name.slice(0, MODEL_GROUP_LIMITS.name),
    strategy: route.strategy,
    candidates: deduplicateCandidates(entry.items),
    ...(route.effort ? { effort: route.effort } : {}),
    ...(route.autoSwitch === false ? { autoSwitch: false as const } : {}),
    ...(route.reservePercent !== undefined ? { reservePercent: route.reservePercent } : {}),
    ...(route.exceptions?.length ? { exceptions: route.exceptions } : {}),
    parent: { id: route.id, name: route.name, model: key },
    ...(route.hidden || route.modelShown?.[key] === false ? { hidden: true as const } : {}),
    ...(route.modelShown?.[key] === true ? { shown: true as const } : {}),
  }));
  return {
    routes,
    stopped: [...stopped].filter(([key]) => !byModel.get(key)?.whole)
      .map(([model, name]) => ({ model, name: name.slice(0, MODEL_GROUP_LIMITS.name) })),
  };
}

export function expandSourceRoute(route: ModelGroupSourceRoute, catalog: SourceCatalog): ModelGroupRoute[] {
  return expandSourceRouteDetail(route, catalog).routes;
}

export function effectiveModelGroupsConfig(stored: ModelGroupsConfig, catalog: SourceCatalog | null, options?: { forSelected?: boolean }): ModelGroupsConfig {
  if (!catalog) return stored;
  const details = [
    ...(stored.sourceRoutes ?? []).map((route) => ({
      route: flattenManualSourceRoute(route, catalog),
      ...expandSourceRouteDetail(flattenManualSourceRoute({ ...route, sources: [...sourcesWhereUsed(route.sources, catalog)] }, catalog), catalog),
    })),
    ...buildAutoSourceRoutes(catalog, stored).map((route) => ({ route, ...expandSourceRouteDetail(route, catalog) })),
  ];
  const sourceRoutes = details.map(({ route, stopped }): ModelGroupSourceRoute => (stopped.length > 0 ? { ...route, stoppedModels: stopped } : route));
  const expanded = details.flatMap((detail) => detail.routes).slice(0, MODEL_GROUP_EXPANDED_LIMIT);
  const kept = options?.forSelected
    ? buildAutoSourceRoutes(catalog, stored, true).flatMap((route) => expandSourceRoute(route, catalog))
      .slice(0, MODEL_GROUP_EXPANDED_LIMIT).map((route): ModelGroupRoute => ({ ...route, hidden: true }))
    : [];
  const anchors = options?.forSelected
    ? catalog.views.filter((view) => !usable(view) && !view.removed && !view.subscriptionPoolAlias && providerFamily(view))
    : [];
  const anchorIds = new Set(anchors.map((view) => view.id));
  const recoveryCatalog: SourceCatalog | null = anchors.length > 0 ? {
    ...catalog,
    views: catalog.views.map((view) => anchorIds.has(view.id) ? { ...view, connected: true, suspended: false } : view),
    available: (candidate, views, agents) =>
      (!candidate.agentDeviceId && anchorIds.has(candidate.providerId)) || catalog.available(candidate, views, agents),
  } : null;
  const recovered = recoveryCatalog
    ? buildAutoSourceRoutes(recoveryCatalog, stored)
      .filter((route) => !sourceRoutes.some((listed) => listed.id === route.id) && route.sources.some((source) => source.sameModelsOnly))
      .flatMap((route) => {
        const lending = new Set(route.sources.filter((source) => source.sameModelsOnly && !source.off).map(modelGroupSourceKey));
        return expandSourceRoute(route, recoveryCatalog).map((child) => ({
          ...child,
          candidates: child.candidates.filter((candidate) => candidate.agentKind === 'acp' && lending.has(modelGroupSourceKey(candidate))),
          hidden: true as const,
        })).filter((child) => child.candidates.length > 0 && !kept.some((item) => item.id === child.id));
      })
    : [];
  return {
    ...stored,
    routes: [...stored.routes, ...expanded, ...kept, ...recovered.slice(0, MODEL_GROUP_EXPANDED_LIMIT)],
    ...(sourceRoutes.length > 0 ? { sourceRoutes } : {}),
  };
}

const BUILTIN_AGENT_BY_GROUP_KIND: Partial<Record<ModelGroupAgentKind, AgentKind>> = {
  cc: 'claude-code',
  codex: 'codex',
  pi: 'pi',
};

export interface SameAccountFailoverExpansion {
  route: ModelGroupRoute;
  failoverCovers: ReadonlyMap<string, readonly string[]>;
}

export function augmentRouteWithSameAccountRemoteFailovers(
  route: ModelGroupRoute,
  catalog: Pick<SourceCatalog, 'views' | 'agents' | 'available' | 'remote' | 'localAccounts'> | null,
  config?: Pick<ModelGroupsConfig, 'autoSources' | 'sourceRoutes'>,
): SameAccountFailoverExpansion {
  const emptyCovers = new Map<string, readonly string[]>();
  if (!catalog?.remote || catalog.remote.size === 0) {
    return { route, failoverCovers: emptyCovers };
  }
  const existingKeys = new Set(route.candidates.map((candidate) => modelGroupCandidateKey(candidate)));
  const disabledRemotesByOwner = new Map<string, ReadonlySet<string>>();
  const sourceRoutesById = new Map((config?.sourceRoutes ?? []).map((item) => [item.id, item]));
  const disabledRemotesForOwner = (ownerId: string | undefined): ReadonlySet<string> | undefined => {
    if (!ownerId) return undefined;
    const cached = disabledRemotesByOwner.get(ownerId);
    if (cached) return cached;
    const disabled = new Set<string>();
    for (const source of config?.autoSources?.[ownerId] ?? []) {
      if (source.off && source.agentDeviceId) {
        disabled.add(modelGroupSourceKey({ providerId: source.providerId, agentDeviceId: source.agentDeviceId }));
      }
    }
    for (const source of sourceRoutesById.get(ownerId)?.sources ?? []) {
      if (source.off && source.agentDeviceId) {
        disabled.add(modelGroupSourceKey({ providerId: source.providerId, agentDeviceId: source.agentDeviceId }));
      }
    }
    disabledRemotesByOwner.set(ownerId, disabled);
    return disabled;
  };
  const localViewsById = new Map(catalog.views.map((view) => [view.id, view]));
  const remoteEntries: { deviceId: string; view: ProviderView; sourceKey: string; keys: readonly string[]; runnable: RunnableProviderModel[] }[] = [];
  for (const [deviceId, views] of catalog.remote) {
    if (isProviderShareAgentDeviceId(deviceId)) continue;
    for (const view of views) {
      if (!usable(view) || view.subscriptionPoolAlias) continue;
      const keys = effectiveSubscriptionAccountKeys(view) ?? [];
      if (keys.length === 0) continue;
      const runnable = runnableProviderModels(catalog, view, { agentDeviceId: deviceId, tier: 'fallback' });
      if (runnable.length === 0) continue;
      remoteEntries.push({
        deviceId,
        view,
        sourceKey: modelGroupSourceKey({ providerId: view.id, agentDeviceId: deviceId }),
        keys,
        runnable,
      });
    }
  }
  if (remoteEntries.length === 0) {
    return { route, failoverCovers: emptyCovers };
  }
  const added: ModelGroupCandidate[] = [];
  const addedIndexByKey = new Map<string, number>();
  const coversByKey = new Map<string, Set<string>>();
  for (const candidate of route.candidates) {
    if (candidate.off || candidate.agentDeviceId || candidate.agentKind === 'acp') continue;
    const localAgent = BUILTIN_AGENT_BY_GROUP_KIND[candidate.agentKind];
    if (!localAgent) continue;
    const localView = localViewsById.get(candidate.providerId);
    if (!localView) continue;
    const localAccount = candidate.accountId
      ? catalog.localAccounts?.get(candidate.providerId)?.find((account) => account.id === candidate.accountId)
      : undefined;
    const localKeys = accountKeysFor(localView, candidate.accountId, localAccount);
    if (localKeys.length === 0) continue;
    const ownerId = route.parent?.id
      ?? candidate.via?.sourceRouteId
      ?? (candidate.via?.key ? modelGroupMergedSourceId(candidate.via.key) : undefined);
    const disabledForCandidate = disabledRemotesForOwner(ownerId);
    const candidateReserve = Math.max(candidate.reservePercent ?? 0, candidate.via?.reservePercent ?? 0);
    const targetModelKey = sourceModelKey(localView, localAgent, candidate.model);
    const localCandidateKey = modelGroupCandidateKey(candidate);
    for (const remoteEntry of remoteEntries) {
      if (disabledForCandidate?.has(remoteEntry.sourceKey)) continue;
      if (!remoteEntry.keys.some((key) => localKeys.includes(key))) continue;
      const matched = remoteEntry.runnable.find((item) => item.key === targetModelKey);
      if (!matched) continue;
      const failover: ModelGroupCandidate = {
        ...matched.candidate,
        tier: 'fallback',
        ...(candidate.via ? { via: candidate.via } : {}),
        ...(candidateReserve > 0 ? { reservePercent: candidateReserve } : {}),
        ...(candidate.allowCredits === true ? { allowCredits: true } : {}),
      };
      const failoverKey = modelGroupCandidateKey(failover);
      if (existingKeys.has(failoverKey)) continue;
      let covered = coversByKey.get(failoverKey);
      if (!covered) {
        covered = new Set<string>();
        coversByKey.set(failoverKey, covered);
        addedIndexByKey.set(failoverKey, added.length);
        added.push(failover);
      } else {
        const idx = addedIndexByKey.get(failoverKey)!;
        const existing = added[idx];
        const nextAllowCredits = existing.allowCredits || candidate.allowCredits === true;
        const nextReserve = Math.max(existing.reservePercent ?? 0, existing.via?.reservePercent ?? 0, candidateReserve);
        if (nextAllowCredits !== Boolean(existing.allowCredits) || nextReserve !== (existing.reservePercent ?? 0)) {
          added[idx] = {
            ...existing,
            ...(nextAllowCredits ? { allowCredits: true } : {}),
            ...(nextReserve > 0 ? { reservePercent: nextReserve } : {}),
          };
        }
      }
      covered.add(localCandidateKey);
    }
  }
  if (added.length === 0) {
    return { route, failoverCovers: emptyCovers };
  }
  const failoverCovers = new Map<string, readonly string[]>(
    [...coversByKey].map(([key, covered]) => [key, [...covered]]),
  );
  return {
    route: { ...route, candidates: [...route.candidates, ...added] },
    failoverCovers,
  };
}
