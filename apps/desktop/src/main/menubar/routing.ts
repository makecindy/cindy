import {
  GOOGLE_GEMINI_PROVIDER_NAME,
  isAntigravityProviderId,
  normalizeAntigravityProviderName,
} from '@cindy/maker-shared/branding';
import { averageRemainingPercent } from '@cindy/maker-shared/mixed-balance';
import { quotaLevelFromRemaining } from '@cindy/maker-shared/quota-level';
import {
  computeWeightedQuotaPool,
  projectPoolPercentAt,
  summarizePoolExpiring,
  type QuotaPoolMemberInput,
} from '@cindy/maker-shared/quota-pool-math';
import { isProviderLogoKind } from '@cindy/model-providers/branding';
import { isGeminiModel } from '@cindy/model-providers/model-identity';
import type { AgentKind, ProviderView } from '@cindy/model-providers';

import {
  type MenubarExpiringItem,
  type MenubarLevel,
  type MenubarQuotaAlert,
  type MenubarRouteNode,
  type MenubarRouting,
  type MenubarRoutingScope,
  type MenubarRoutingScopeId,
  type MenubarSettings,
  type MenubarSourceCell,
} from '../../shared/menubarQuota.js';
import {
  MODEL_GROUP_AUTO_PREFIX,
  type ModelGroupAgentKind,
  type ModelGroupsConfig,
  type ModelGroupSource,
} from '../../shared/modelGroups.js';
import type { PluginEngineView } from '../../shared/pluginEngines.js';
import { formatModelShort } from '../../shared/usageModelLabel.js';
import { countSubscriptionAccounts, unifiedSubscriptionAccountKeys } from './subscriptionIdentity.js';
import {
  compareQuotaReadingPriority,
  earliestExpiringPerAccountDeterministic,
  orderQuotaPoolMembers,
  quotaPoolReadingPriority,
  type QuotaReadingPriority,
} from './quotaPoolSelection.js';
import { knownLogoForKind, monogramLogo, providerLogo } from './logos.js';
import type { MenubarSourceInput, MenubarSubscriptionInput, MenubarTranslate } from './snapshot.js';

export interface MenubarRouteModelRef {
  id: string;
  name: string;
}

export interface MenubarRouteMemberInput {
  providerId: string;
  agentKind?: ModelGroupAgentKind;
  agentDeviceId?: string;
  accountId?: string;
  name: string;
  logoSvg: string;
  models?: MenubarRouteModelRef[];
  partial?: boolean;
}

export interface MenubarRouteSourceInput {
  model: MenubarRouteModelRef;
  name: string;
  logoSvg: string;
  members: MenubarRouteMemberInput[];
}

export type MenubarRouteInput =
  | { kind: 'merged'; id: string; name: string; logoSvg?: string; members: MenubarRouteMemberInput[] }
  | { kind: 'custom'; id: string; name: string; sources: MenubarRouteSourceInput[] };

export interface MenubarRouteCatalog {
  providers: readonly ProviderView[];
  pluginEngines: readonly PluginEngineView[];
  sources?: readonly MenubarSourceInput[];
  modelName(id: string): string | null;
}

function sourceCustomProviderName(source: MenubarSourceInput): string | null {
  if (source.kind === 'subscription' && !source.shared && source.family !== 'plugin') {
    return source.providerName?.trim() || null;
  }
  return sourceFallbackProviderName(source);
}

function sourceFallbackProviderName(source: MenubarSourceInput): string | null {
  if (source.kind === 'subscription') {
    if (source.shared) return source.brand.trim() || null;
    return source.providerName?.trim() || source.brand.trim() || null;
  }
  if (source.kind === 'payg') return source.name.trim() || null;
  return null;
}

function isRawProviderIdFallback(name: string, members: readonly MenubarRouteMemberInput[]): boolean {
  const trimmed = name.trim();
  return !trimmed || members.some((item) => item.providerId === trimmed);
}

function sameProviderHeading(parentName: string, name: string, geminiProvider?: boolean): boolean {
  if (parentName.toLowerCase() === name.toLowerCase()) return true;
  if (!geminiProvider) return false;
  return normalizeAntigravityProviderName(parentName).toLowerCase() === normalizeAntigravityProviderName(name).toLowerCase();
}

function fallbackNameFromProviderId(providerId: string): string | null {
  return isAntigravityProviderId(providerId) ? GOOGLE_GEMINI_PROVIDER_NAME : null;
}

function autoMergedRouteLogo(routeId: string): string | null {
  if (!routeId.startsWith(MODEL_GROUP_AUTO_PREFIX)) return null;
  const family = routeId.slice(MODEL_GROUP_AUTO_PREFIX.length);
  if (family === 'antigravity') return knownLogoForKind('google');
  return isProviderLogoKind(family) ? knownLogoForKind(family) : null;
}

function isMergedRouteLendingCandidate(
  sources: readonly ModelGroupSource[],
  candidate: Pick<ModelGroupSource, 'providerId' | 'agentDeviceId' | 'accountId'>,
): boolean {
  const candidateDevice = candidate.agentDeviceId || undefined;
  const matching = sources.filter(
    (source) =>
      !source.off
      && source.providerId === candidate.providerId
      && (source.agentDeviceId || undefined) === candidateDevice
      && (!source.accountId || !candidate.accountId || source.accountId === candidate.accountId),
  );
  return matching.length > 0 && matching.every((source) => source.sameModelsOnly === true);
}

function matchedProviderName(sources: readonly MenubarSourceInput[]): string | null {
  for (const source of sources) {
    const label = sourceFallbackProviderName(source);
    if (label) return label;
  }
  return null;
}

export function menubarRouteInputs(config: ModelGroupsConfig, catalog: MenubarRouteCatalog): MenubarRouteInput[] {
  const providerNames = new Map(catalog.providers.map((provider) => [provider.id, provider]));
  const engines = new Map(catalog.pluginEngines.map((engine) => [engine.providerId, engine]));
  const sourceKey = (providerId: string, agentDeviceId?: string): string =>
    `${agentDeviceId ? `${agentDeviceId}:` : ''}${providerId}`;
  const sourcesByLocation = new Map<string, MenubarSourceInput>();
  const sharedSourcesById = new Map<string, MenubarSourceInput>();
  const sourcesByProvider = new Map<string, MenubarSourceInput>();
  for (const source of catalog.sources ?? []) {
    if (source.kind === 'balance') continue;
    const loc = locationOf(source);
    if (source.kind === 'subscription' && source.shared) {
      sharedSourcesById.set(source.id, source);
    } else {
      const key = sourceKey(source.providerId, loc);
      if (!sourcesByLocation.has(key)) sourcesByLocation.set(key, source);
    }
    if (!sourcesByProvider.has(source.providerId)) sourcesByProvider.set(source.providerId, source);
  }
  const exactSourceFor = (providerId: string, agentDeviceId?: string): MenubarSourceInput | undefined =>
    (agentDeviceId ? sharedSourcesById.get(agentDeviceId) : undefined)
    ?? sourcesByLocation.get(sourceKey(providerId, agentDeviceId));
  const nameOf = (providerId: string, agentDeviceId?: string): string => {
    const exact = exactSourceFor(providerId, agentDeviceId);
    if (agentDeviceId) {
      const localProvider = providerNames.get(providerId);
      const builtinLocalName = localProvider && !localProvider.customName ? localProvider.name?.trim() : null;
      const anySource = sourcesByProvider.get(providerId);
      return (
        (exact ? sourceCustomProviderName(exact) : null)
        || builtinLocalName
        || engines.get(providerId)?.name?.trim()
        || (exact ? sourceFallbackProviderName(exact) : null)
        || (anySource ? sourceFallbackProviderName(anySource) : null)
        || fallbackNameFromProviderId(providerId)
        || providerId
      );
    }
    return (
      providerNames.get(providerId)?.name?.trim()
      || engines.get(providerId)?.name?.trim()
      || (exact ? sourceFallbackProviderName(exact) : null)
      || fallbackNameFromProviderId(providerId)
      || providerId
    );
  };
  const logoOf = (providerId: string, agentDeviceId?: string): string => {
    const exact = exactSourceFor(providerId, agentDeviceId);
    if (exact?.logoSvg) return exact.logoSvg;
    const provider = providerNames.get(providerId);
    if (provider) return providerLogo(provider.id, provider.name, provider.routing as never, provider.logoKind);
    const anySource = sourcesByProvider.get(providerId);
    if (anySource?.logoSvg) return anySource.logoSvg;
    return providerLogo(providerId, nameOf(providerId, agentDeviceId));
  };
  const modelRef = (id: string): MenubarRouteModelRef => ({ id, name: catalog.modelName(id) ?? formatModelShort(id) });
  const member = (
    source: Pick<ModelGroupSource, 'providerId' | 'agentDeviceId' | 'accountId'>,
    extra: Pick<MenubarRouteMemberInput, 'agentKind' | 'models' | 'partial'> = {},
  ): MenubarRouteMemberInput => ({
    providerId: source.providerId,
    ...(source.agentDeviceId ? { agentDeviceId: source.agentDeviceId } : {}),
    ...(source.accountId ? { accountId: source.accountId } : {}),
    name: nameOf(source.providerId, source.agentDeviceId),
    logoSvg: logoOf(source.providerId, source.agentDeviceId),
    ...extra,
  });

  const expanded = config.routes.filter((route) => route.parent);
  const routes: MenubarRouteInput[] = [];
  const mergedNames = new Map<string, string>();
  const mergedLogos = new Map<string, string>();
  const mergedSources = new Map<string, readonly ModelGroupSource[]>();
  for (const route of config.sourceRoutes ?? []) {
    mergedNames.set(route.id, route.name);
    mergedSources.set(route.id, route.sources);
    const activeSources = route.sources.filter((source) => !source.off);
    const primarySource = route.sources.find((source) => !source.off && !source.sameModelsOnly)
      ?? route.sources.find((source) => !source.sameModelsOnly);
    const mergedLogo = autoMergedRouteLogo(route.id)
      ?? (primarySource ? logoOf(primarySource.providerId, primarySource.agentDeviceId) : '');
    if (mergedLogo) mergedLogos.set(route.id, mergedLogo);
    if (route.hidden) continue;
    const children = expanded.filter((child) => child.parent?.id === route.id);
    const geminiProvider = isGeminiMenubarRoute(
      route.id,
      activeSources
        .filter((source) => !source.sameModelsOnly)
        .map((source) => ({ providerId: source.providerId, name: nameOf(source.providerId, source.agentDeviceId) })),
    );
    const members = activeSources.map((source) => {
      if (!source.sameModelsOnly && !geminiProvider) return member(source);
      const sourceDevice = source.agentDeviceId || undefined;
      const models = new Map<string, MenubarRouteModelRef>();
      for (const child of children) {
        for (const candidate of child.candidates) {
          if (candidate.off || candidate.providerId !== source.providerId || (candidate.agentDeviceId || undefined) !== sourceDevice) continue;
          if (source.accountId && candidate.accountId !== source.accountId) continue;
          const ref = modelRef(candidate.model);
          if (geminiProvider && !isGoogleGeminiModel(candidate.model, ref.name)) continue;
          models.set(candidate.model, ref);
        }
      }
      return member(source, {
        models: [...models.values()],
        ...(source.sameModelsOnly ? { partial: true } : {}),
      });
    });
    if (members.length > 0) {
      routes.push({
        kind: 'merged',
        id: route.id,
        name: route.name,
        ...(mergedLogo ? { logoSvg: mergedLogo } : {}),
        members,
      });
    }
  }
  for (const route of config.routes) {
    if (route.parent || route.hidden) continue;
    const sources = route.candidates.filter((candidate) => !candidate.off).map((candidate): MenubarRouteSourceInput => {
      const model = modelRef(candidate.merged?.model ?? candidate.model);
      if (!candidate.merged) {
        return {
          model,
          name: nameOf(candidate.providerId, candidate.agentDeviceId),
          logoSvg: logoOf(candidate.providerId, candidate.agentDeviceId),
          members: [member(candidate, { agentKind: candidate.agentKind, models: [model] })],
        };
      }
      const merged = candidate.merged;
      const child = mergedNames.has(merged.id)
        ? expanded.find((item) => item.parent?.id === merged.id && (item.parent.model ?? item.id) === merged.model)
        : undefined;
      const ownerSources = mergedSources.get(merged.id) ?? [];
      return {
        model,
        name: mergedNames.get(merged.id) ?? nameOf(candidate.providerId, candidate.agentDeviceId),
        logoSvg: mergedLogos.get(merged.id) ?? autoMergedRouteLogo(merged.id) ?? logoOf(candidate.providerId, candidate.agentDeviceId),
        members: child?.candidates.filter((item) => !item.off).map((item) => member(item, {
          agentKind: item.agentKind,
          models: [modelRef(item.model)],
          ...(isMergedRouteLendingCandidate(ownerSources, item) ? { partial: true } : {}),
        })) ?? [],
      };
    });
    if (sources.length > 0) routes.push({ kind: 'custom', id: route.id, name: route.name, sources });
  }
  return routes;
}

export interface MenubarRoutingHost {
  nowMs: number;
  t: MenubarTranslate;
  settings: MenubarSettings;
  visible: readonly MenubarSourceInput[];
  routable: readonly MenubarSourceInput[];
  read(source: MenubarSourceInput, models?: readonly MenubarRouteModelRef[]): {
    cell: MenubarSourceCell;
    remaining: number | null;
    backed: boolean;
    shortWindowBlocked?: boolean;
    poolMember?: QuotaPoolMemberInput;
    sharedPoolMembers?: QuotaPoolMemberInput[];
    cycleExpiring?: { remaining: number; resetsAtMs: number; level: Exclude<MenubarLevel, 'normal'> };
    detailGroupId?: string;
  };
  shortDuration(ms: number): string;
  displayName(name: string): string;
  providerName?(source: MenubarSourceInput): string | null;
  expiringMeta?(source: MenubarSourceInput, models?: readonly MenubarRouteModelRef[]): {
    title: string;
    subtitle?: string;
    detailGroupId?: string;
  };
  flat: { primary: string; secondary: string | null; alert: boolean };
  quotaAlert?(tubes: readonly MenubarAlertTube[]): MenubarQuotaAlert | undefined;
  routeLogo: string;
}

export interface MenubarAlertTube {
  cell: MenubarSourceCell;
  title: string;
  shortWindowBlocked?: boolean;
  source?: MenubarSourceInput;
}

interface ExpiringLeaf {
  key: string;
  poolKey: string;
  name: string;
  remaining: number;
  resetsAt: number;
  priority: QuotaReadingPriority;
  item: MenubarExpiringItem;
}

interface Built {
  node: MenubarRouteNode;
  value: number | null;
  backed: boolean;
  shortWindowBlocked?: boolean;
  accountIds: ReadonlySet<string | MenubarSubscriptionInput>;
  poolMembers: readonly QuotaPoolMemberInput[];
  ownPoolMembers: readonly QuotaPoolMemberInput[];
  expiring: readonly ExpiringLeaf[];
  nextResetAtMs: number | null;
  order: number;
  source?: MenubarSourceInput;
}

function optionalAlert(alert: MenubarQuotaAlert | undefined): { quotaAlert?: MenubarQuotaAlert } {
  return alert ? { quotaAlert: alert } : {};
}

function remoteDeviceName(sources: readonly MenubarSourceInput[]): string | null {
  let device: string | null = null;
  for (const source of sources) {
    if (source.kind !== 'subscription' || source.shared || !source.device?.name?.trim()) return null;
    const current = source.device.name.trim();
    if (device === null) device = current;
    else if (device !== current) return null;
  }
  return device;
}

function levelOf(remaining: number): MenubarLevel {
  const level = quotaLevelFromRemaining(remaining);
  return level === 'crit' ? 'error' : level;
}

export function poolAccountId(source: MenubarSourceInput): string | null {
  if (source.kind !== 'subscription' || !source.pooled) return null;
  const local = source.device ? source.id.slice(`remote:${source.device.id}:`.length) : source.id;
  const marker = local.lastIndexOf(':account:');
  return marker < 0 ? 'default' : local.slice(marker + ':account:'.length);
}

function locationOf(source: MenubarSourceInput): string | undefined {
  if (source.kind !== 'subscription') return undefined;
  return source.shared ? source.id : source.device?.id;
}

function invitationsOf(leaves: readonly ExpiringLeaf[]): ExpiringLeaf[] {
  return earliestExpiringPerAccountDeterministic(leaves)
    .sort((a, b) => a.resetsAt - b.resetsAt || b.remaining - a.remaining
      || compareQuotaReadingPriority(a.priority, b.priority));
}

function routeAgentKind(agentKind: ModelGroupAgentKind | undefined): AgentKind | null {
  if (agentKind === 'cc') return 'claude-code';
  return agentKind === 'codex' || agentKind === 'pi' ? agentKind : null;
}

function routeSeenKey(source: MenubarSourceInput): string {
  if (source.kind !== 'subscription' || !source.routingAgent) return source.id;
  return source.device
    ? ['agent', 'remote', source.device.id, source.providerId].join(':')
    : ['agent', 'local', source.providerId].join(':');
}

function matches(source: MenubarSourceInput, member: MenubarRouteMemberInput): boolean {
  if (source.kind === 'balance') return false;
  if (locationOf(source) !== member.agentDeviceId) return false;
  if (source.kind === 'subscription' && source.shared) return true;
  if (source.providerId !== member.providerId) return false;
  const memberAgent = routeAgentKind(member.agentKind);
  if (source.kind === 'subscription' && source.routingAgent && memberAgent && source.routingAgent !== memberAgent) return false;
  if (!member.accountId) return true;
  return (poolAccountId(source) ?? 'default') === member.accountId;
}

function isGoogleGeminiModel(id: string, displayName?: string | null): boolean {
  return isGeminiModel({ id, displayName });
}

function isGeminiMenubarRoute(
  routeId: string,
  sources: readonly { providerId: string; name?: string }[],
): boolean {
  if (routeId === 'auto:antigravity') return true;
  return sources.length > 0
    && sources.some((source) => isAntigravityProviderId(source.providerId, source.name))
    && sources.every((source) => isAntigravityProviderId(source.providerId, source.name) || source.providerId === 'google');
}

export function antigravityGeminiModels(
  source: Pick<MenubarSubscriptionInput, 'family' | 'providerId' | 'brand' | 'windows'>,
): MenubarRouteModelRef[] | null {
  if (
    (source.family !== 'plugin' && source.family !== 'shared')
    || !isAntigravityProviderId(source.providerId, source.brand)
  ) {
    return null;
  }
  const ids = [...new Set(source.windows.flatMap((window) => window.models ?? []))];
  const models = ids
    .filter((id) => isGoogleGeminiModel(id))
    .map((id) => ({ id, name: formatModelShort(id) }));
  return models.length ? models : [{ id: 'gemini', name: 'Gemini' }];
}

export function quotaOverview(routing: MenubarRouting | undefined) {
  const scopes = routing?.scopes.flatMap(({ id, label, nodeIds }) => {
    const nodes = nodeIds.map(key => routing.nodes[key]!).filter(node => node.cell.fill !== null);
    return nodes.some(node => node.cell.kind === 'subscription') ? [{ id, label, nodes }] : [];
  }) ?? [];
  const selected = routing?.defaultScope === 'all' ? undefined
    : scopes.find(scope => scope.id === routing?.defaultScope) ?? scopes[0];
  return { scopes, selected };
}

export function buildMenubarRouting(routes: readonly MenubarRouteInput[], host: MenubarRoutingHost): MenubarRouting | undefined {
  const accountIdentityKeys = unifiedSubscriptionAccountKeys(
    [...host.visible, ...host.routable].filter((source): source is MenubarSubscriptionInput => source.kind === 'subscription'),
  );
  const accountKeyOf = (source: MenubarSourceInput): string => {
    if (source.kind !== 'subscription') return source.id;
    return accountIdentityKeys.get(source) ?? source.accountKeys?.[0] ?? source.id;
  };
  const subscriptionById = new Map<string, MenubarSubscriptionInput>();
  for (const source of [...host.visible, ...host.routable]) {
    if (source.kind === 'subscription') subscriptionById.set(source.id, source);
  }
  const sourceOfPoolMember = (member: QuotaPoolMemberInput) => subscriptionById.get(member.id);
  const routable = new Set(host.routable);
  const visibleRoutable = host.visible.filter(source => routable.has(source));
  const liveAntigravityGeminiModels = new Map(host.visible.flatMap((source) => {
    if (source.kind !== 'subscription') return [];
    const models = antigravityGeminiModels(source);
    if (!models) return [];
    return host.read(source, models).cell.fill !== null ? [[source.id, models] as const] : [];
  }));
  if (host.visible.length === 0 || (routes.length === 0 && liveAntigravityGeminiModels.size === 0)) return undefined;
  const { t, displayName } = host;
  const nodes: Record<string, MenubarRouteNode> = {};
  const builtById = new Map<string, Built>();
  const keep = (built: Built): Built => {
    nodes[built.node.id] = built.node;
    builtById.set(built.node.id, built);
    return built;
  };
  const orderOf = new Map(host.visible.map((source, index) => [source.id, index]));
  const visibleById = new Map(host.visible.map((source) => [source.id, source]));

  const expiringLine = (count: number): string => t('headline.sentence', { text: t('routing.expiring', { count, n: count }) });
  const alertFor = (built: readonly Built[]): MenubarQuotaAlert | undefined =>
    host.quotaAlert?.(built.map((item) => ({
      cell: item.node.cell,
      title: item.node.title,
      ...(item.shortWindowBlocked ? { shortWindowBlocked: true } : {}),
      ...(item.source ? { source: item.source } : {}),
    })));
  const expiringBadge = (count: number): string => t('routing.expiringBadge', { count, n: count });

  const leaf = (id: string, source: MenubarSourceInput, models?: readonly MenubarRouteModelRef[]): Built => {
    const {
      cell: baseCell,
      remaining: value,
      backed,
      shortWindowBlocked,
      poolMember,
      sharedPoolMembers,
      cycleExpiring,
      detailGroupId: readDetailGroupId,
    } = host.read(source, models);
    const liveReset = !baseCell.stale && typeof baseCell.resetsAtMs === 'number' && baseCell.resetsAtMs > host.nowMs
      ? baseCell.resetsAtMs
      : null;
    const isShared = source.kind === 'subscription' && Boolean(source.shared);
    const cellShowsExpiring = !isShared && baseCell.unusedAtReset === true && baseCell.whenLevel !== 'normal'
      && value !== null && liveReset !== null;
    const expiringInfo = !isShared && !baseCell.stale
      ? (cycleExpiring ?? (cellShowsExpiring ? { remaining: Math.round(value), resetsAtMs: liveReset, level: baseCell.whenLevel as Exclude<MenubarLevel, 'normal'> } : null))
      : null;
    const cell: MenubarSourceCell = {
      ...baseCell,
      id,
      emphasized: false,
      ...(cellShowsExpiring ? { expiringPercent: Math.round(value) } : {}),
    };
    const meta = expiringInfo || (models?.length && !readDetailGroupId) ? host.expiringMeta?.(source, models) : undefined;
    const nodeDetailGroupId = models?.length ? (readDetailGroupId ?? meta?.detailGroupId) : undefined;
    const expiringKey = accountKeyOf(source);
    const { cycleFill: _droppedCycleFill, ...expiringBaseCell } = cell;
    const expiring: ExpiringLeaf[] = expiringInfo
      ? [{
          key: expiringKey,
          poolKey: poolMember?.dedupeKey ?? expiringKey,
          name: cell.name,
          remaining: expiringInfo.remaining,
          resetsAt: expiringInfo.resetsAtMs,
          priority: quotaPoolReadingPriority(
            poolMember ?? { id: source.id, name: source.id },
            source.kind === 'subscription' ? source : undefined,
            host.nowMs,
          ),
          item: {
            id: source.id,
            cell: {
              ...expiringBaseCell,
              id: `exp:${source.id}`,
              emphasized: false,
              when: host.shortDuration(expiringInfo.resetsAtMs - host.nowMs),
              whenLevel: expiringInfo.level,
              resetsAtMs: expiringInfo.resetsAtMs,
              unusedAtReset: true,
              expiringPercent: expiringInfo.remaining,
            },
            title: meta?.title || cell.name,
            ...(meta?.subtitle ? { subtitle: meta.subtitle } : {}),
            detailId: source.id,
            ...(meta?.detailGroupId ? { detailGroupId: meta.detailGroupId } : {}),
            resetsAtMs: expiringInfo.resetsAtMs,
          },
        }]
      : [];
    const node: MenubarRouteNode = {
      id,
      cell,
      title: cell.name,
      subtitle: '',
      headlinePrimary: '',
      headlineSecondary: null,
      headlineAlert: false,
      childIds: [],
      detailId: source.id,
      ...(nodeDetailGroupId ? { detailGroupId: nodeDetailGroupId } : {}),
    };
    const accountIds = new Set<string | MenubarSubscriptionInput>(sharedPoolMembers?.map(member => member.id)
      ?? (value !== null && source.kind === 'subscription' ? [source] : []));
    const poolMembers = sharedPoolMembers ?? (poolMember ? [poolMember] : []);
    const ownPoolMembers = poolMember && !isShared ? [poolMember] : [];
    return keep({ node, value, backed, ...(shortWindowBlocked ? { shortWindowBlocked: true } : {}), accountIds, poolMembers, ownPoolMembers, expiring, nextResetAtMs: liveReset, order: orderOf.get(source.id) ?? Number.MAX_SAFE_INTEGER, source });
  };

  const unread = (id: string, name: string, logoSvg: string): Built => {
    const node: MenubarRouteNode = {
      id,
      cell: {
        id, kind: 'subscription', logoSvg, name, value: null, valueUnit: null, valueLabel: '—',
        level: 'normal', fill: null, reserve: false, emphasized: false, active: false,
        when: t('routing.unreadable'), whenLevel: 'normal', accessibilityLabel: t('a11y.noData', { name }),
      },
      title: name, subtitle: '', headlinePrimary: '', headlineSecondary: null, headlineAlert: false, childIds: [],
    };
    return keep({ node, value: null, backed: false, accountIds: new Set<string>(), poolMembers: [], ownPoolMembers: [], expiring: [], nextResetAtMs: null, order: Number.MAX_SAFE_INTEGER });
  };

  const group = (
    id: string,
    name: string,
    logoSvg: string,
    children: Built[],
    countKey: 'routing.accounts' | 'routing.sources' | 'routing.models',
  ): Built => {
    const groupPoolMembers = children.flatMap((child) => child.poolMembers);
    const ownPoolMembers = children.flatMap((child) => child.ownPoolMembers);
    const pool = groupPoolMembers.length > 0
      ? computeWeightedQuotaPool(orderQuotaPoolMembers(groupPoolMembers, host.nowMs, sourceOfPoolMember), host.nowMs)
      : null;
    const value = pool?.usableNowPercent ?? averageRemainingPercent(children.map((child) => child.value));
    const shortThrottled = pool?.shortThrottled === true;
    const backed = children.some((child) => child.backed);
    const accountIds = new Set(children.flatMap(child => [...child.accountIds]));
    const subscriptions = [...accountIds].filter(account => typeof account !== 'string');
    const distinctAccounts = accountIds.size - subscriptions.length + countSubscriptionAccounts(subscriptions);
    const accountCount = distinctAccounts > 1 ? distinctAccounts : undefined;
    const expiringBuckets = children.flatMap((child) => child.expiring);
    const uniqueExpiring = invitationsOf(expiringBuckets);
    const expiringPercent = summarizePoolExpiring(uniqueExpiring, pool)?.poolPercent ?? null;
    const expiringItems = uniqueExpiring.map((entry) => entry.item);
    const earliestExpiringAtMs = uniqueExpiring.length > 0
      ? Math.min(...uniqueExpiring.map((item) => item.resetsAt))
      : null;
    const nextUnlockAtMs = shortThrottled ? (pool?.recovery.nextWave?.atMs ?? null) : null;
    const cycleResetTimes = pool
      ? pool.members
          .map((m) => m.mainWindow?.resetsAtMs ?? null)
          .filter((ms): ms is number => ms !== null && ms > host.nowMs)
      : [];
    const earliestCycleResetAtMs = cycleResetTimes.length > 0 ? Math.min(...cycleResetTimes) : null;
    const nextCycleRecoveryAtMs = !shortThrottled && pool?.recovery.nextWave && pool.recovery.nextWave.atMs > host.nowMs
      ? pool.recovery.nextWave.atMs
      : null;
    const childResetTimes = children
      .map((child) => child.nextResetAtMs)
      .filter((ms): ms is number => ms !== null && ms > host.nowMs);
    const nextResetAtMs = shortThrottled ? null : nextCycleRecoveryAtMs ?? earliestCycleResetAtMs ?? (childResetTimes.length > 0 ? Math.min(...childResetTimes) : null);
    const best = children.filter((child) => (child.value ?? 0) > 0).sort((a, b) => (b.value ?? 0) - (a.value ?? 0))[0];
    const valued = children.filter((child) => child.value !== null).length;
    const count = countKey === 'routing.accounts' && distinctAccounts > 0 ? distinctAccounts : children.length;
    const countText = t(countKey, { count, n: count });
    const hasExpiring = earliestExpiringAtMs !== null && expiringPercent !== null;
    const showUnlockWhen = shortThrottled && nextUnlockAtMs !== null;
    const showExpiringOnCell = hasExpiring && !shortThrottled;
    const when = showUnlockWhen
      ? host.shortDuration(nextUnlockAtMs - host.nowMs)
      : showExpiringOnCell
        ? host.shortDuration(earliestExpiringAtMs - host.nowMs)
        : nextResetAtMs !== null
          ? host.shortDuration(nextResetAtMs - host.nowMs)
          : countText;
    const resetsAtMs = showUnlockWhen ? nextUnlockAtMs : (showExpiringOnCell ? earliestExpiringAtMs : nextResetAtMs);
    const projectedAtT =
      value !== null && pool && shortThrottled
        ? (resetsAtMs !== null && resetsAtMs > host.nowMs
            ? projectPoolPercentAt(pool, resetsAtMs, host.nowMs)
            : pool.cycleRemainingPercent)
        : null;
    const cycleFill =
      value !== null && projectedAtT !== null && projectedAtT > value + 0.5
        ? Math.max(value / 100, Math.min(1, projectedAtT / 100))
        : undefined;
    const accountSummary = accountCount !== undefined && countKey !== 'routing.accounts'
      ? `${countText} · ${t('routing.accounts', { count: accountCount, n: accountCount })}`
      : countText;
    const a11yDetail = showExpiringOnCell
      ? `${accountSummary} · ${t('routing.expiringShort')} ${when}`
      : resetsAtMs !== null
        ? `${accountSummary} · ${when}`
        : accountSummary;
    const cell: MenubarSourceCell = value === null
      ? {
          id, kind: 'subscription', logoSvg, name, value: null, valueUnit: null, valueLabel: '—', level: 'normal', fill: null,
          reserve: false, emphasized: false, active: false, when: countText, whenLevel: 'normal',
          accessibilityLabel: t('a11y.noData', { name }),
        }
      : {
          id, kind: 'subscription', logoSvg, name, value: String(value), valueUnit: '%', valueLabel: null,
          level: levelOf(value), fill: value / 100,
          ...(cycleFill !== undefined ? { cycleFill } : {}),
          reserve: false, emphasized: false,
          ...(levelOf(value) !== 'normal' && !backed ? { low: true } : {}),
          active: children.some((child) => child.node.cell.active === true),
          when,
          whenLevel: showExpiringOnCell ? 'warn' : 'normal',
          resetsAtMs,
          ...(showExpiringOnCell ? { unusedAtReset: true, expiringPercent } : {}),
          ...(accountCount !== undefined ? { accountCount } : {}),
          accessibilityLabel: t('routing.a11y', { name, n: value, detail: a11yDetail }),
        };
    const node: MenubarRouteNode = {
      id,
      cell,
      title: name,
      subtitle: countText,
      headlinePrimary: value === null ? t('routing.unread', { name }) : t('routing.left', { name, n: value }),
      headlineSecondary: uniqueExpiring.length > 0
        ? expiringLine(uniqueExpiring.length)
        : best && valued > 1 ? t('headline.recommend', { name: best.node.title }) : null,
      headlineAlert: uniqueExpiring.length > 0,
      ...(expiringPercent !== null ? {
        headlineExpiringPercent: expiringPercent,
        headlineExpiringBadge: expiringBadge(uniqueExpiring.length),
        expiringItems,
      } : {}),
      childIds: children.map((child) => child.node.id),
    };
    return keep({
      node,
      value,
      backed,
      ...(shortThrottled ? { shortWindowBlocked: true } : {}),
      accountIds,
      poolMembers: groupPoolMembers,
      ownPoolMembers,
      expiring: expiringBuckets,
      nextResetAtMs,
      order: Math.min(...children.map((child) => child.order)),
    });
  };

  const memberNode = (
    prefix: string,
    members: readonly MenubarRouteMemberInput[],
    name: string,
    logoSvg: string,
    options: {
      sources: readonly MenubarSourceInput[];
      listUnread: boolean;
      parentName?: string;
      geminiProvider?: boolean;
      rawName?: string;
      preferLogoOnPartialOnly?: boolean;
    },
  ): Built | null => {
    const seen = new Set<string>();
    const accounts: Built[] = [];
    const primaryAccounts: Built[] = [];
    const matchedSources: MenubarSourceInput[] = [];
    for (const item of members) {
      for (const source of options.sources) {
        const seenKey = routeSeenKey(source);
        if (seen.has(seenKey) || !matches(source, item)) continue;
        seen.add(seenKey);
        matchedSources.push(source);
        const models = item.models?.length
          ? item.models
          : options.geminiProvider && !item.partial && source.kind === 'subscription' && antigravityGeminiModels(source)
            ? liveAntigravityGeminiModels.get(source.id)
            : item.models;
        const built = leaf(`${prefix}/a:${source.id}`, source, models);
        accounts.push(built);
        if (!item.partial) primaryAccounts.push(built);
      }
    }
    const usePartialOverrideLogo = Boolean(
      options.preferLogoOnPartialOnly
      && primaryAccounts.length === 0
      && members.some((item) => item.partial)
      && logoSvg,
    );
    if (accounts.length === 0) return options.listUnread ? unread(prefix, name, logoSvg) : null;
    if (accounts.length === 1) {
      const only = accounts[0]!;
      delete nodes[only.node.id];
      builtById.delete(only.node.id);
      return keep({
        ...only,
        node: {
          ...only.node,
          id: prefix,
          cell: {
            ...only.node.cell,
            id: prefix,
            ...(usePartialOverrideLogo ? { logoSvg } : {}),
          },
        },
      });
    }
    accounts.sort((a, b) => a.order - b.order);
    const device = remoteDeviceName(matchedSources);
    const resolvedName = options.rawName !== undefined && isRawProviderIdFallback(options.rawName, members)
      ? displayName(matchedProviderName(matchedSources) ?? fallbackNameFromProviderId(options.rawName) ?? options.rawName)
      : name;
    const groupName = device && !resolvedName.toLowerCase().includes(device.toLowerCase()) ? `${resolvedName} · ${device}` : resolvedName;
    const groupLogo =
      primaryAccounts.find((account) => account.node.cell.logoSvg)?.node.cell.logoSvg
      || (usePartialOverrideLogo ? logoSvg : '')
      || accounts.find((account) => account.node.cell.logoSvg)?.node.cell.logoSvg
      || logoSvg;
    const built = group(prefix, groupName, groupLogo, accounts, 'routing.accounts');
    if (device && options.parentName && sameProviderHeading(options.parentName, resolvedName, options.geminiProvider)) {
      built.node = { ...built.node, cell: { ...built.node.cell, name: device } };
      keep(built);
    }
    return built;
  };

  const resolveMergedRouteLogo = (
    route: Extract<MenubarRouteInput, { kind: 'merged' }>,
    connectionEntries: readonly { built: Built; primary: boolean }[],
    routeName: string,
  ): string => (
    autoMergedRouteLogo(route.id)
    || connectionEntries.find((entry) => entry.primary && entry.built.node.cell.logoSvg)?.built.node.cell.logoSvg
    || route.members.find((item) => !item.partial && item.logoSvg)?.logoSvg
    || route.logoSvg
    || connectionEntries.find((entry) => entry.built.node.cell.logoSvg)?.built.node.cell.logoSvg
    || monogramLogo(routeName)
  );

  const covered = new Set<string>();
  const mergedBuilt: Built[] = [];
  const routeBuilt: Built[] = [];
  for (const route of routes) {
    const routeName = displayName(route.name);
    if (route.kind === 'merged') {
      const byConnection = new Map<string, MenubarRouteMemberInput[]>();
      for (const item of route.members) {
        const key = `${item.agentDeviceId ? `${item.agentDeviceId}:` : ''}${item.providerId}`;
        byConnection.set(key, [...(byConnection.get(key) ?? []), item]);
      }
      const id = `m:${route.id}`;
      const geminiProvider = isGeminiMenubarRoute(
        route.id,
        route.members.filter((item) => !item.partial),
      );
      const connectionEntries = [...byConnection].flatMap(([key, members]) => {
        const built = memberNode(`${id}/s:${key}`, members, displayName(members[0]!.name), members[0]!.logoSvg, {
          sources: visibleRoutable,
          listUnread: false,
          parentName: routeName,
          geminiProvider,
          rawName: members[0]!.name,
        });
        return built ? [{ built, primary: members.some((item) => !item.partial) }] : [];
      });
      const connections = connectionEntries.map((entry) => entry.built);
      if (connections.length === 0) continue;
      if (connections.length === 1 && connections[0]!.node.childIds.length === 0) {
        delete nodes[connections[0]!.node.id];
        builtById.delete(connections[0]!.node.id);
        continue;
      }
      for (const item of route.members) {
        if (item.partial) continue;
        for (const source of visibleRoutable) if (matches(source, item)) covered.add(source.id);
      }
      const mergedLogo = resolveMergedRouteLogo(route, connectionEntries, routeName);
      connections.sort((a, b) => a.order - b.order);
      const only = connections.length === 1 ? connections[0]! : null;
      if (only && only.node.childIds.length > 0) {
        const lifted = only.node.childIds.map((childId) => builtById.get(childId)!);
        delete nodes[only.node.id];
        builtById.delete(only.node.id);
        mergedBuilt.push(group(id, routeName, mergedLogo, lifted, 'routing.accounts'));
      } else {
        mergedBuilt.push(group(id, routeName, mergedLogo, connections, 'routing.sources'));
      }
    } else {
      const id = `r:${route.id}`;
      const rows = route.sources.map((source, index) => {
        const resolvedSourceName = isRawProviderIdFallback(source.name, source.members)
          ? (
            matchedProviderName(host.routable.filter((candidate) => source.members.some((item) => matches(candidate, item))))
            ?? fallbackNameFromProviderId(source.name)
            ?? source.name
          )
          : source.name;
        const title = t('routing.modelSource', { model: source.model.name, name: displayName(resolvedSourceName) });
        const built = memberNode(`${id}/c:${index}`, source.members, title, source.logoSvg, {
          sources: host.routable,
          listUnread: true,
          preferLogoOnPartialOnly: true,
        })!;
        const resolvedTitle = built.node.childIds.length > 0 ? built.node.title : title;
        const node: MenubarRouteNode = {
          ...built.node,
          title: resolvedTitle,
          cell: { ...built.node.cell, name: source.model.name },
          ...(built.node.childIds.length > 0 && built.value !== null
            ? { headlinePrimary: t('routing.left', { name: resolvedTitle, n: built.value }) }
            : {}),
        };
        return keep({ ...built, node });
      });
      routeBuilt.push(group(id, routeName, host.routeLogo, rows, 'routing.models'));
    }
  }

  const pools = new Map<string, MenubarSourceInput[]>();
  const loose: Built[] = [];
  const standaloneLeaves: { built: Built; providerLabel: string }[] = [];
  const standaloneModels = (source: MenubarSourceInput) => liveAntigravityGeminiModels.get(source.id);
  const pushLooseLeaf = (source: MenubarSourceInput): void => {
    const built = leaf(`a:${source.id}`, source, standaloneModels(source));
    loose.push(built);
    const providerLabel = host.providerName?.(source)?.trim();
    if (providerLabel) standaloneLeaves.push({ built, providerLabel });
  };
  for (const source of host.visible) {
    if (covered.has(source.id)) continue;
    if (source.kind === 'subscription' && source.pooled && !source.shared) {
      const key = `p:${source.device ? `remote:${source.device.id}:` : ''}${source.providerId}`;
      pools.set(key, [...(pools.get(key) ?? []), source]);
    } else {
      pushLooseLeaf(source);
    }
  }
  for (const [id, members] of pools) {
    if (members.length === 1) {
      pushLooseLeaf(members[0]!);
      continue;
    }
    const first = members[0]!;
    const name = first.kind === 'subscription'
      ? [displayName(first.providerName?.trim() || first.brand), first.device?.name].filter(Boolean).join(' · ')
      : '';
    loose.push(group(id, name, first.logoSvg, members.map((source) => leaf(`${id}/a:${source.id}`, source, standaloneModels(source))), 'routing.accounts'));
  }

  const topNameCounts = new Map<string, number>();
  const countTopName = (name: string) => {
    const key = name.trim().toLowerCase();
    if (key) topNameCounts.set(key, (topNameCounts.get(key) ?? 0) + 1);
  };
  for (const item of mergedBuilt) countTopName(item.node.title);
  for (const item of loose) {
    const leafEntry = standaloneLeaves.find((entry) => entry.built === item);
    countTopName(leafEntry ? leafEntry.providerLabel : item.node.title);
  }
  for (const { built, providerLabel } of standaloneLeaves) {
    if (topNameCounts.get(providerLabel.toLowerCase()) !== 1) continue;
    if (built.node.cell.name === providerLabel && built.node.title === providerLabel) continue;
    built.node = { ...built.node, title: providerLabel, cell: { ...built.node.cell, name: providerLabel } };
    keep(built);
  }

  const scope = (id: MenubarRoutingScopeId, label: string, built: Built[]): MenubarRoutingScope => {
    const top = built.filter((item) => (item.value ?? 0) > 0).sort((a, b) => (b.value ?? 0) - (a.value ?? 0))[0];
    const expiringBuckets = built.flatMap((item) => item.expiring);
    const uniqueExpiring = invitationsOf(expiringBuckets);
    const measured = built.flatMap((item) => item.ownPoolMembers);
    const invitations = new Map(uniqueExpiring.map((item) => [item.key, item]));
    const byAccount = new Map<string, QuotaPoolMemberInput[]>();
    if (id !== 'routes') for (const member of measured) {
      const source = visibleById.get(member.id);
      const key = source ? accountKeyOf(source) : (member.dedupeKey ?? member.id);
      const accounts = byAccount.get(key) ?? [];
      accounts.push(member);
      byAccount.set(key, accounts);
    }
    const scopeMembers = id === 'routes' ? measured : [...byAccount].flatMap(([key, accounts]) => {
      const invitation = invitations.get(key);
      const first = accounts[0]!;
      const invited = invitation && accounts.find((member) =>
        member.id === invitation.item.detailId && (member.dedupeKey ?? member.id) === invitation.poolKey,
      );
      if (invited) return [{ ...invited, dedupeKey: key }];
      if (accounts.length === 1) return [{ ...first, dedupeKey: key }];
      return [...new Map(accounts.map((member) => [member.id, member])).values()].map((member) => {
        const source = visibleById.get(member.id);
        const canonical = source ? host.read(source).poolMember : undefined;
        return { ...(canonical ?? member), dedupeKey: key };
      });
    });
    const scopePool = scopeMembers.length > 0
      ? computeWeightedQuotaPool(orderQuotaPoolMembers(scopeMembers, host.nowMs, sourceOfPoolMember), host.nowMs)
      : null;
    const scopeExpiring = id === 'routes'
      ? uniqueExpiring
      : uniqueExpiring.map(({ key, name, remaining }) => ({ key, name, remaining }));
    const expiringPercent = summarizePoolExpiring(scopeExpiring, scopePool)?.poolPercent ?? null;
    const expiringItems = uniqueExpiring.map((entry) => entry.item);
    return {
      id,
      label,
      headlinePrimary: top ? t('headline.recommend', { name: top.node.title }) : host.flat.primary,
      headlineSecondary: uniqueExpiring.length > 0 ? expiringLine(uniqueExpiring.length) : host.flat.secondary,
      headlineAlert: uniqueExpiring.length > 0 ? true : host.flat.alert,
      ...(expiringPercent !== null ? {
        headlineExpiringPercent: expiringPercent,
        headlineExpiringBadge: expiringBadge(uniqueExpiring.length),
        expiringItems,
      } : {}),
      ...optionalAlert(alertFor(built)),
      nodeIds: built.map((item) => item.node.id),
    };
  };

  const scopes: MenubarRoutingScope[] = [];
  if (mergedBuilt.length > 0) {
    const top = [...mergedBuilt, ...loose].sort((a, b) => a.order - b.order);
    scopes.push(scope('merged', t('routing.scopeMerged'), top));
  }
  if (routeBuilt.length > 0 || liveAntigravityGeminiModels.size > 0) {
    if (scopes.length === 0) {
      const top = [...loose].sort((a, b) => a.order - b.order);
      scopes.push(scope('accounts', t('routing.scopeMerged'), top));
    }
    if (routeBuilt.length > 0) scopes.push(scope('routes', t('routing.scopeRoutes'), routeBuilt));
  }
  if (scopes.length === 0) return undefined;

  const reachable = new Set<string>();
  const visit = (id: string): void => {
    if (reachable.has(id) || !nodes[id]) return;
    reachable.add(id);
    for (const child of nodes[id]!.childIds) visit(child);
  };
  for (const item of scopes) for (const id of item.nodeIds) visit(id);
  for (const id of Object.keys(nodes)) if (!reachable.has(id)) delete nodes[id];

  const preferred = host.settings.routingScope;
  return {
    defaultScope: preferred && scopes.some((item) => item.id === preferred) ? preferred : scopes[0]!.id,
    scopes,
    nodes,
  };
}
