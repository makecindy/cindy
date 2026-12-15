import type { GhostProviderInfoRequest } from '@cindy/plugin-protocol';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import { providerShareIdOfAgentDeviceId } from '../../shared/providerShare.js';
import { isBailianPersonalUsageRoute } from '../../shared/bailianPersonalUsage.js';
import { isDedicatedBailianCodingUsageConnection } from '../../shared/bailianCodingUsage.js';
import { isQianfanPersonalUsageRoute } from '../../shared/qianfanPersonalUsage.js';
import { isPayAsYouGoProvider, providerWeeklyQuotaSource, routingPlanReaders } from '../../shared/providerQuotaSource.js';
import { findModelGroupRoute, isAutoModelGroupId, isExpandedModelGroupId, SOURCE_ROUTE_PROVIDER_PREFIX, type ModelGroupAgentKind } from '../../shared/modelGroups.js';
import { getDeviceId } from '../authManager.js';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { findReceivedShare } from '../device-link/providerShareGuest.js';
import { getCurrentDbClientUserId } from '../localDb/client/current.js';
import { getSessionRowSnapshotStrict, type SessionRowSnapshot } from '../localDb/sessionDispatchSnapshot.js';
import { peekMeteredProviderAccountUsage } from '../maker-host/provider-account-usage.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { listPluginEngineViews } from '../maker-ipc/pluginEnginesIpc.js';
import { claudeSource, codexPoolPayload, codexSource, pluginEnginePoolSources, xaiSource } from '../menubar/collect.js';
import { poolAccountId } from '../menubar/routing.js';
import type { MenubarSubscriptionInput } from '../menubar/snapshot.js';
import { readModelGroupsConfigForSelected } from '../model-groups/store.js';
import { listPluginEnginePoolSources, readPluginEnginePoolSnapshot, readPluginEngineTaskAccount } from '../plugin-engine-accounts/runtime.js';
import { getQuotaOverviewService, type QuotaOverviewBuild } from '../quota-overview/service.js';
import { pinnedOwnAccount, resolveSubscriptionPoolProvider } from '../subscription-accounts/placement.js';
import { listSubscriptionPoolSources, readCachedSubscriptionPoolUsage, readSessionBoundSubscriptionAccount } from '../subscription-accounts/runtime.js';
import { readPool } from '../subscription-accounts/store.js';
import {
  readClaudeSubscriptionUsageSnapshot, readCodexAccountUsageSnapshot, readXaiSubscriptionUsageSnapshot,
} from '../usageBroadcaster.js';
import { readClaudeCapacityEstimates, readCodexCapacityEstimates, readMenubarCapacityEstimates } from '../usage/subscriptionCapacityQuota.js';
import type { ProviderInfoReading } from './providerInfoSlot.js';

type Topology = ProviderInfoReading['topology'];
type Route = { providerId: string; deviceId?: string; accountId?: string; modelId?: string; agentKind?: ModelGroupAgentKind };

const unknown = (topology: Topology, connected = false): ProviderInfoReading =>
  ({ topology, connected, accessKind: 'unknown', billingMode: 'unknown' });

function routeAgent(agentKind: string | undefined): AgentKind | undefined {
  if (agentKind === 'cc') return 'claude-code';
  return agentKind === 'claude-code' || agentKind === 'codex' || agentKind === 'pi' ? agentKind : undefined;
}

function quotaSource(
  build: QuotaOverviewBuild | null, route: Route, agent: AgentKind | undefined,
  eligible: (source: MenubarSubscriptionInput) => boolean = () => true,
): MenubarSubscriptionInput | undefined {
  const inputs = [...(build?.routing?.subscriptions ?? []), ...(build?.input.sources ?? [])];
  const candidates = inputs.filter((item): item is MenubarSubscriptionInput =>
    item.kind === 'subscription' && !item.shared && item.providerId === route.providerId
    && item.device?.id === route.deviceId
    && (item.routingAgent === undefined || agent === undefined || item.routingAgent === agent) && eligible(item));
  const accountId = route.accountId ?? null;
  return candidates.find(item => poolAccountId(item) === accountId)
    ?? (accountId === 'default' ? candidates.find(item => !item.pooled) : undefined);
}

const routePlan = (provider: ProviderView, agent: AgentKind | undefined): boolean => {
  const routes = agent ? [provider.routing[agent]] : Object.values(provider.routing);
  return Object.values(routingPlanReaders).some(matches => matches(provider, agent))
    || (provider.auth.method === 'apiKey' && (
      routes.some(isBailianPersonalUsageRoute) || routes.some(isQianfanPersonalUsageRoute)
      || isDedicatedBailianCodingUsageConnection(routes)
      || provider.access?.kind === 'api' && !isPayAsYouGoProvider(provider, agent)
    ));
};

async function readNative(provider: ProviderView, accountId: string, now: number): Promise<MenubarSubscriptionInput | undefined> {
  const cached = readCachedSubscriptionPoolUsage(provider.id, accountId);
  if (cached?.codex) {
    const payload = codexPoolPayload(cached.codex);
    return { ...codexSource(provider, payload, now),
      capacity: readCodexCapacityEstimates(accountId, payload, now, undefined, { includeShort: true }) };
  }
  if (cached?.claude) {
    return { ...claudeSource(provider, cached.claude, now),
      capacity: readClaudeCapacityEstimates(accountId, cached.claude, now, undefined, { includeShort: true }) };
  }
  if (accountId !== 'default') return undefined;
  const kind = providerWeeklyQuotaSource(provider);
  if (kind === 'codex') {
    const payload = await readCodexAccountUsageSnapshot(provider.id);
    return { ...codexSource(provider, payload, now),
      capacity: readCodexCapacityEstimates('default', payload, now, undefined, { includeShort: true }) };
  }
  if (provider.id === 'anthropic' && kind === 'claude') {
    const snapshot = await readClaudeSubscriptionUsageSnapshot();
    return { ...claudeSource(provider, snapshot, now),
      capacity: readClaudeCapacityEstimates('default', snapshot, now, undefined, { includeShort: true }) };
  }
  if (provider.id === 'xai' && kind === 'xai') return xaiSource(provider, await readXaiSubscriptionUsageSnapshot(), now);
  return undefined;
}

function groupRoute(build: QuotaOverviewBuild | null, { providerId: id, modelId, agentKind }: GhostProviderInfoRequest): {
  connected: boolean; route?: Route;
} {
  const groupId = id.startsWith(SOURCE_ROUTE_PROVIDER_PREFIX) ? id.slice(SOURCE_ROUTE_PROVIDER_PREFIX.length) : id;
  const expanded = isExpandedModelGroupId(id)
    ? findModelGroupRoute(readModelGroupsConfigForSelected(), { type: 'route', id }) : null;
  const group = build?.input.routes?.find(item => item.id === groupId);
  const groupAgent = agentKind === 'claude-code' ? 'cc' : agentKind === 'acp' || agentKind === 'cc' ? agentKind : routeAgent(agentKind);
  const members: Route[] = expanded?.parent
    ? expanded.candidates.filter(item => !item.off && (!groupAgent || item.agentKind === groupAgent)
      && (!modelId || modelId === expanded.parent?.model || modelId === id || modelId === item.model))
      .map(item => ({ providerId: item.providerId, deviceId: item.agentDeviceId, accountId: item.accountId,
        modelId: item.model, agentKind: item.agentKind }))
    : group?.kind === 'custom'
    ? group.sources.flatMap(source => source.members.filter(item => !groupAgent || item.agentKind === groupAgent)
      .flatMap(item => (item.models ?? [source.model])
      .filter(model => !modelId || modelId === id || modelId === groupId || modelId === source.model.id || modelId === model.id)
      .map(model => ({ providerId: item.providerId, deviceId: item.agentDeviceId, accountId: item.accountId,
        modelId: model.id, agentKind: item.agentKind }))))
    : (group?.members ?? [])
      .filter(item => !modelId || !item.partial || item.models?.some(model => model.id === modelId))
      .map(item => ({ providerId: item.providerId, deviceId: item.agentDeviceId, accountId: item.accountId }));
  const distinct = new Map(members.map(item => [JSON.stringify(item), item]));
  return { connected: distinct.size > 0, ...(distinct.size === 1 ? { route: [...distinct.values()][0] } : {}) };
}

function readShare(shareId: string, expectedProviderId: string | undefined): ProviderInfoReading | null {
  const share = findReceivedShare(shareId);
  if (share?.status !== 'active' || (expectedProviderId && expectedProviderId !== share.providerId)) return null;
  const view = getQuotaOverviewService().cachedSharedQuota(shareId);
  const quota = view?.capabilities.quota && view.status.quota === 'ready' ? view.quota : null;
  const account = quota && !quota.partial && !quota.group && quota.accounts.length === 1 ? quota.accounts[0] : null;
  const updatedAt = account?.updatedAt ?? null;
  const windows = account?.state === 'ready' ? account.windows.map(window => ({
    kind: window.kind, label: window.label, models: window.models, usedPercent: 100 - window.remainingPercent,
    resetsAtMs: window.resetsAt, windowMinutes: window.windowMinutes,
  })) : [];
  const source: ProviderInfoReading['source'] = {
    id: '', providerId: share.providerId, kind: 'subscription', family: 'shared', logoSvg: '', brand: '',
    account: null, plan: null, windows, credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: updatedAt,
  };
  const balance = account?.state === 'ready' ? account.balance : null;
  return {
    connected: true, topology: 'shared', accessKind: balance ? 'managed' : windows.length ? 'subscription' : 'unknown',
    billingMode: 'quota', updatedAt, source,
    ...(balance ? { balances: [balance] } : {}), unlimited: account?.state === 'unlimited',
  };
}

async function readOwnedTask(sessionId: string | undefined): Promise<SessionRowSnapshot | null> {
  const ownerId = getActiveAppSession().dataOwnerId;
  if (isAppSessionBoundaryPending() || !ownerId) throw new Error('PERMISSION_DENIED');
  if (sessionId === undefined) return null;
  if (getCurrentDbClientUserId() !== ownerId) throw new Error('PERMISSION_DENIED');
  const row = await getSessionRowSnapshotStrict(sessionId);
  if (isAppSessionBoundaryPending() || !row || getCurrentDbClientUserId() !== ownerId
    || getActiveAppSession().dataOwnerId !== ownerId) throw new Error('PERMISSION_DENIED');
  return row;
}

export async function readDesktopProviderInfo(query: GhostProviderInfoRequest): Promise<ProviderInfoReading | null> {
  const row = await readOwnedTask(query.sessionId);
  const now = Date.now();
  const build = getQuotaOverviewService().latest();
  const device = /^device:([^:]+):(.+)$/.exec(query.providerId);
  const group = isExpandedModelGroupId(query.providerId) || isAutoModelGroupId(query.providerId)
    || query.providerId.startsWith(SOURCE_ROUTE_PROVIDER_PREFIX) || build?.input.routes?.some(item => item.id === query.providerId);
  if (row?.remoteHostId) return unknown(group ? 'group' : 'device');
  let route: Route = { providerId: device?.[2] ?? query.providerId, deviceId: device?.[1] ?? row?.agentDeviceId ?? undefined };
  if (group) {
    const result = groupRoute(build, query);
    if (!result.route) return unknown('group', result.connected);
    route = result.route;
  }
  if (route.deviceId === getDeviceId()) delete route.deviceId;
  const agent = routeAgent(route.agentKind ?? query.agentKind);
  const resolvedModel = route.modelId ? { resolvedModelId: route.modelId } : {};
  const directShareId = providerShareIdOfAgentDeviceId(route.providerId);
  const shareId = directShareId ?? providerShareIdOfAgentDeviceId(route.deviceId);
  if (shareId) {
    const reading = readShare(shareId, directShareId ? undefined : route.providerId);
    return reading && group ? { ...reading, topology: 'group', ...resolvedModel } : reading;
  }
  const topology = group ? 'group' : route.deviceId ? 'device' : 'local';
  if (route.deviceId) {
    if (!build?.devices?.some(item => item.deviceId === route.deviceId && item.controlEnabled && item.remoteControlEnabled)) {
      return unknown(topology);
    }
    const pool = build.routing?.pools.find(item => item.deviceId === route.deviceId && item.providerId === route.providerId);
    const serving = pool?.accounts.filter(account => !account.paused && (account.status === 'ready' || account.status === 'limited'));
    const accountId = route.accountId ?? (serving?.length === 1 ? serving[0].id : undefined);
    const source = !pool || accountId
      ? quotaSource(build, { ...route, accountId }, agent, item => !pool || item.pooled === true) : undefined;
    return source ? { connected: true, topology, accessKind: 'subscription', billingMode: 'subscription', source, ...resolvedModel }
      : unknown(topology, Boolean(serving?.length));
  }
  const engine = listPluginEngineViews().find(item => item.providerId === route.providerId);
  if (engine) {
    const connected = !engine.suspended && engine.availability.state !== 'unavailable';
    const engineKey = engine.accountProviderOf ?? engine.key;
    const pool = readPluginEnginePoolSnapshot(route.providerId, query.sessionId);
    const usesPool = Boolean(engine.accounts?.methods.length);
    const currentRoute = row?.providerId === route.providerId;
    const binding = query.sessionId && !route.accountId
      ? readPluginEngineTaskAccount(engineKey, query.sessionId, currentRoute ? row?.sdkSessionId ?? undefined : undefined) : undefined;
    const boundAccount = binding && (currentRoute || pool.accounts.some(account => account.id === binding.accountId))
      ? binding.accountId : undefined;
    const routedAccount = route.accountId ?? boundAccount;
    const serving = connected && usesPool && !routedAccount
      ? listPluginEnginePoolSources(route.providerId, route.modelId ?? query.modelId)?.filter(account => account.admissible ?? account.usable)
      : undefined;
    const accountId = routedAccount ?? (serving?.length === 1 ? serving[0].id : undefined) ?? (usesPool ? undefined : 'default');
    const source = connected && accountId
      ? quotaSource(build, { ...route, accountId }, agent, item => !usesPool || item.pooled === true)
      ?? pluginEnginePoolSources(engine, pool, now).find(item => poolAccountId(item) === accountId) : undefined;
    const plan = source?.plan ?? (connected ? pool.accounts.find(account => account.id === accountId)?.plan : undefined);
    return {
      connected, topology, accessKind: plan ? 'subscription' : 'unknown', plan,
      billingMode: engine.reportsUsage || source ? 'quota' : 'unknown', source, ...resolvedModel,
    };
  }
  const providers = await getDesktopProviderService({ allowSideEffects: false }).listProviders({
    allowSideEffects: false, snapshotOnly: true,
  });
  const provider = providers.find(item => item.id === route.providerId);
  if (!provider) return null;
  const connected = provider.connected && !provider.suspended && !provider.removed;
  const ref = resolveSubscriptionPoolProvider(route.providerId);
  const routedAccount = route.accountId ?? (query.sessionId && row?.providerId === route.providerId
    ? readSessionBoundSubscriptionAccount(query.sessionId, route.providerId) : undefined)
    ?? (ref && ref.providerId !== ref.kind ? pinnedOwnAccount(ref) : undefined);
  const serving = connected && ref && !ref.apiKey && !routedAccount ? listSubscriptionPoolSources(route.providerId) : null;
  const usable = serving?.filter(account => account.usable);
  const selected = usable?.length === 1 ? usable[0] : undefined;
  const accountId = routedAccount ?? selected?.id ??
    (!ref || ref.providerId === ref.kind && serving === null && !readPool(ref.kind) ? 'default' : undefined);
  const cached = connected && accountId ? quotaSource(build, { ...route, accountId }, agent, source => {
    if (!agent) return true;
    if (source.family === 'qianfan-personal') return isQianfanPersonalUsageRoute(provider.routing[agent]);
    if (source.family === 'bailian-personal') return isBailianPersonalUsageRoute(provider.routing[agent]);
    if (source.family === 'bailian-coding') return isDedicatedBailianCodingUsageConnection([provider.routing[agent]]);
    return true;
  }) : undefined;
  const pool = build?.routing?.pools.find(item => !item.deviceId && item.providerId === route.providerId);
  const payAsYouGoAccount = ref?.apiKey || selected?.apiConnectionId || pool?.accounts.some(account => account.id === accountId && account.payAsYouGo);
  const managed = provider.access?.kind === 'managed' || provider.auth.method === 'managed' || provider.id === 'xd';
  if (managed) {
    const balance = connected && build?.input.sources.find(item => item.kind === 'balance' && item.id === 'cindy');
    return { connected, topology, accessKind: 'managed', billingMode: 'quota',
      ...(balance && balance.kind === 'balance' ? { updatedAt: balance.observedAtMs, balances: [{
        currency: balance.currency, remaining: balance.available, total: balance.fullAmount,
        resetsAt: balance.quota?.resetsAtMs ?? null,
      }] } : {}) };
  }
  const subscription = !payAsYouGoAccount && (provider.access?.kind === 'subscription'
    || Boolean(provider.subscriptionPool || provider.subscriptionAccountPool || cached || routePlan(provider, agent)));
  if (!subscription) {
    const metered = payAsYouGoAccount || provider.auth.method === 'apiKey' || provider.access?.kind === 'api';
    const balance = connected && metered ? peekMeteredProviderAccountUsage({ providerId: provider.id, agent }) : null;
    return {
      connected, topology, accessKind: metered ? 'api' : 'unknown', billingMode: metered ? 'metered' : 'unknown',
      ...(balance?.balances.length ? { updatedAt: balance.fetchedAt, balances: balance.balances.map(item => ({
        currency: item.currency, remaining: Number(item.totalBalance), total: null, resetsAt: null,
      })) } : {}),
    };
  }
  const native = connected && accountId && (!cached || !cached.windows.length) ? await readNative(provider, accountId, now) : undefined;
  const source = cached?.windows.length ? cached : native?.windows.length ? native : cached ?? native;
  const capacity = source?.capacity ?? (source ? readMenubarCapacityEstimates(source, now) : []);
  return { connected, topology, accessKind: 'subscription', billingMode: 'subscription',
    source: source && { ...source, capacity }, ...resolvedModel };
}
