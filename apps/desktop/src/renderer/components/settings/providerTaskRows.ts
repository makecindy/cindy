import { actualSourceIdForModel, effectiveSourceIdForModel, findCatalogModel, displayNameOfStoredModelId, unifiedModelKeyId, type ProviderView, type ListedSourceRef } from '@cindy/model-providers';
import { dbToMakerAgentKind, isPluginEngineKind, normalizeDbEngineKind } from '../../../shared/agentKindConversion';
import { providerShareIdOfAgentDeviceId } from '../../../shared/providerShare';
import { pluginEngineHostProviderIdFromProviderId, pluginEngineKeyFromProviderId, type PluginEngineView } from '../../../shared/pluginEngines';
import { resolvePluginPageListActivity } from '@cindy/maker-shared/session-list';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { sessionProviderSource } from '../../../shared/sessionProviderSource';
import type { Session } from '@/lib/ccAgent.types';
import type { AgentSwitchIntentRecord } from '@/lib/makerChatStore';
import { findModelGroupRoute, isAutoModelGroupId, modelGroupSourceKey, type ModelGroupsConfig, type ModelGroupAgentKind, type ModelGroupCandidate, type ModelGroupSource } from '../../../shared/modelGroups';
import { modelGroupRouteFor } from '../../../shared/modelGroupRouteFor';
import { projectSidebarSessionActivity, resolveSessionRowRightStatus } from '@/features/cc-agent/sidebar/sidebarRightStatus';
import type { AgentIslandSessionActivity } from '../../../shared/agentIsland';
import type { AttentionKind } from '@/lib/sessionAttentionStore';

export type ProviderTaskStatus = 'running' | 'awaiting' | 'error' | 'idle';
type TaskProviderName = Pick<ProviderView, 'id' | 'name' | 'subscriptionPoolAlias'>;
type PluginEngineIdentity = Partial<Pick<PluginEngineView, 'name' | 'iconDataUrl'>>;

export type ProviderTaskNextTurn = { modelName: string } & (
  | { kind: 'pendingSwitch'; source?: TaskProviderName | string }
  | { kind: 'pendingRoute'; routeId?: string }
  | { kind: 'sourceDisabled'; routeId: string }
);

export interface ProviderTaskModel {
  modelName: string;
  routing?: { routeId?: string };
}

export interface ProviderTaskRow {
  session: Session;
  status: ProviderTaskStatus;
  activityAt: string;
  agentKind: ModelGroupAgentKind;
  currentModel: ProviderTaskModel;
  filterModel: ProviderTaskModel;
  pluginEngine?: PluginEngineIdentity;
  routeSourceKey?: string;
  nextTurn?: ProviderTaskNextTurn & ProviderTaskModel;
}
export interface ProviderTaskUsage { rows: readonly ProviderTaskRow[]; summary: ReturnType<typeof providerTaskSummary> }

export function providerTaskModels(
  session: Session, modelName: string, nextTurn: ProviderTaskNextTurn | undefined,
): Pick<ProviderTaskRow, 'currentModel' | 'nextTurn' | 'filterModel'> {
  const binding = session.modelGroupBinding;
  const selection = binding?.pendingSwitch ? undefined : binding?.selection;
  const currentModel: ProviderTaskModel = {
    modelName,
    ...(selection ? { routing: { routeId: selection.deviceId ? undefined : selection.id } } : {}),
  };
  const next = nextTurn && (nextTurn.kind === 'pendingSwitch' ? nextTurn : {
    ...nextTurn, routing: { routeId: nextTurn.routeId },
  });
  return { currentModel, nextTurn: next, filterModel: next ?? currentModel };
}

const priority: Record<ProviderTaskStatus, number> = { running: 0, awaiting: 1, error: 1, idle: 2 };

export function selectProviderTasks(sessions: readonly Session[], providers: readonly ProviderView[], providerId: string, selfDeviceId: string | null): Session[] {
  const key = providerTaskKey(null, providerId);
  const index = localProviderTaskIndex(providers, key, selfDeviceId);
  return sessions.filter(session => attributeProviderTask(session, index)?.key === key);
}

export function localProviderTaskIndex(providers: readonly ProviderView[], key: string, selfDeviceId: string | null): ProviderTaskRouteIndex {
  return {
    selfDeviceId, local: providers, remote: new Map(), shares: [], engines: [],
    visible: new Set([key]), foldedInto: new Map(), groupMembers: new Map(),
  };
}

export function providerTaskKey(deviceId: string | null, providerId: string): string {
  return `${deviceId ?? ''}\n${providerId}`;
}

export interface ProviderTaskRouteIndex {
  selfDeviceId: string | null;
  local: readonly ProviderView[];
  remote: ReadonlyMap<string, { providers: readonly ProviderView[] }>;
  shares: readonly { shareId: string; providerId: string; providerLabel?: string }[];
  engines: readonly { deviceId: string | null; engine: Pick<PluginEngineView, 'providerId' | 'models'> & PluginEngineIdentity }[];
  engineIdentities?: ProviderTaskRouteIndex['engines'];
  visible: ReadonlySet<string>;
  foldedInto: ReadonlyMap<string, ListedSourceRef>;
  groupMembers: ReadonlyMap<string, ListedSourceRef>;
}

export interface ProviderTaskAttribution { key: string; modelName: string; pluginEngine?: PluginEngineIdentity }

function taskEngine(index: ProviderTaskRouteIndex, providerId: string | null, deviceId: string | null) {
  const engineKey = pluginEngineKeyFromProviderId(providerId);
  return (index.engineIdentities ?? index.engines).find(item =>
    item.deviceId === deviceId && (item.engine.providerId === providerId
      || (engineKey && pluginEngineKeyFromProviderId(item.engine.providerId) === engineKey)),
  )?.engine;
}

function engineIdentity(index: ProviderTaskRouteIndex, providerId: string | null, deviceId: string | null): PluginEngineIdentity | undefined {
  const entry = taskEngine(index, providerId, deviceId);
  if (entry) return { name: entry.name, iconDataUrl: entry.iconDataUrl };
  const share = index.shares.find(item => item.shareId === providerShareIdOfAgentDeviceId(deviceId));
  return share?.providerLabel ? { name: share.providerLabel } : undefined;
}

function providerTaskDeviceId(deviceId: string | null | undefined, index: ProviderTaskRouteIndex): string | null {
  return deviceId && deviceId !== index.selfDeviceId ? deviceId : null;
}

function hostRoutedTaskModelName(catalog: readonly ProviderView[], provider: ProviderView | undefined, model: string) {
  const targetProvider = provider?.subscriptionPoolAlias
    ? catalog.find(item => item.id === (provider.subscriptionPoolTarget ?? 'openai')) ?? provider
    : provider;
  return findCatalogModel(targetProvider, model, 'pi')?.name
    ?? findCatalogModel(targetProvider, model, 'codex')?.name
    ?? findCatalogModel(targetProvider, model, 'claude-code')?.name;
}

function describeProviderTaskTarget(
  index: ProviderTaskRouteIndex,
  catalog: readonly ProviderView[],
  deviceId: string | null,
  { providerId, model, agentKind }: { providerId: string | null; model: string; agentKind: string },
) {
  const engine = taskEngine(index, providerId, deviceId);
  const hostProviderId = pluginEngineHostProviderIdFromProviderId(providerId);
  const provider = catalog.find(item => item.id === (hostProviderId ?? providerId));
  const modelName = (hostProviderId && hostRoutedTaskModelName(catalog, provider, model))
    ?? engine?.models.find(item => item.id === model)?.displayName
    ?? findCatalogModel(provider, model, dbToMakerAgentKind(agentKind))?.name
    ?? displayNameOfStoredModelId(model);
  return { modelName, provider, engine };
}

export const OTHER_ROUTE_TASK_SOURCE = 'other';

export function attributeProviderTask(
  session: Session, index: ProviderTaskRouteIndex, routeSourceKeys?: ReadonlySet<string>,
): ProviderTaskAttribution | null {
  if (session.status !== 'active' || session.hiddenAt || session.deviceLinkDeviceId
    || (session.remoteHostId && session.agentKind === 'codex')) return null;
  const route = session.runtimeEffective ?? session;
  const explicit = route.providerId?.trim() || null;
  const deviceId = providerTaskDeviceId(session.agentDeviceId, index);
  const shareId = providerShareIdOfAgentDeviceId(deviceId);
  const share = shareId ? index.shares.find(item => item.shareId === shareId) : undefined;
  if (shareId && !share && !routeSourceKeys) return null;
  const engine = isPluginEngineKind(route.agentKind);
  const catalog = deviceId ? index.remote.get(deviceId)?.providers : index.local;
  let source: string | null = null;
  let modelName: string | undefined;
  if (share) {
    if (explicit && explicit !== share.providerId) return null;
    source = share.providerId;
    modelName = engine
      ? taskEngine(index, source, deviceId)?.models.find(model => model.id === route.model)?.displayName
      : findCatalogModel(catalog?.find(item => item.id === source) ?? catalog?.[0], route.model, dbToMakerAgentKind(route.agentKind))?.name;
  } else if (engine) {
    const hostProviderId = !deviceId ? pluginEngineHostProviderIdFromProviderId(explicit) : null;
    if (hostProviderId) {
      const available = catalog ?? [];
      const provider = available.find(item => item.id === hostProviderId);
      const alias = provider?.subscriptionPoolAlias ? provider.subscriptionPoolTarget ?? 'openai' : undefined;
      modelName = hostRoutedTaskModelName(available, provider, route.model);
      source = alias ?? hostProviderId;
    } else {
      const entry = index.engines.find(item => item.deviceId === deviceId && item.engine.providerId === explicit);
      if (!entry && !routeSourceKeys) return null;
      source = entry?.engine.providerId ?? explicit;
      const modelEngine = entry?.engine ?? (routeSourceKeys ? taskEngine(index, source, deviceId) : undefined);
      modelName = modelEngine?.models.find(model => model.id === route.model)?.displayName;
    }
  } else if (catalog || (deviceId && explicit)) {
    const available = catalog ?? [];
    const agent = dbToMakerAgentKind(route.agentKind);
    if (deviceId) {
      const offered = available.filter(provider => provider.remoteInvocationEnabled === true);
      source = explicit
        ?? effectiveSourceIdForModel(offered, null, route.model, agent)
        ?? actualSourceIdForModel(offered, null, route.model, agent);
    } else {
      source = session.remoteHostId && (route.agentKind === 'cc' || route.agentKind === 'claude-code') && !route.providerId
        ? 'xd' : sessionProviderSource(route, available);
    }
    const provider = available.find(item => item.id === source);
    const alias = provider?.subscriptionPoolAlias ? provider.subscriptionPoolTarget ?? 'openai' : undefined;
    modelName = findCatalogModel(provider, route.model, agent)?.name
      ?? findCatalogModel(available.find(item => item.id === alias), route.model, agent)?.name;
    source = alias ?? source;
  }
  if (!source && !routeSourceKeys) return null;
  const accountId = session.modelGroupBinding?.currentAccountId;
  const routeKeyOf = (providerId: string, agentDeviceId: string | null): string | undefined => {
    if (!routeSourceKeys) return undefined;
    const member: ModelGroupSource = { providerId, agentDeviceId: agentDeviceId ?? undefined };
    const accountKey = accountId && !agentDeviceId ? modelGroupSourceKey({ ...member, accountId }) : undefined;
    if (accountKey && routeSourceKeys.has(accountKey)) return accountKey;
    const key = modelGroupSourceKey(member);
    return routeSourceKeys.has(key) ? key : undefined;
  };
  let key = source ? providerTaskKey(deviceId, source) : '';
  let routeKey = engine && explicit ? routeKeyOf(explicit, deviceId) : undefined;
  if (!routeKey && source) routeKey = routeKeyOf(source, deviceId);
  const seen = new Set<string>();
  while (key && (routeSourceKeys ? !routeKey : !index.visible.has(key))) {
    const next = index.groupMembers.get(key) ?? index.foldedInto.get(key);
    if (!next || seen.has(key)) {
      if (!routeSourceKeys) return null;
      break;
    }
    seen.add(key);
    key = providerTaskKey(next.deviceId, next.providerId);
    routeKey = routeKeyOf(next.providerId, next.deviceId);
  }
  return {
    key: routeSourceKeys ? routeKey ?? OTHER_ROUTE_TASK_SOURCE : key,
    modelName: modelName || displayNameOfStoredModelId(route.model),
    ...(engine ? { pluginEngine: engineIdentity(index, explicit, deviceId) } : {}),
  };
}

export function providerTaskAutoRouteSelection(session: Session, selfDeviceId: string | null) {
  const binding = session.modelGroupBinding;
  if (!binding?.parentId || !isAutoModelGroupId(binding.parentId) || binding.pendingSwitch || session.source === 'review'
    || (binding.selection.deviceId && binding.selection.deviceId !== selfDeviceId)) return null;
  return binding.selection;
}

export function providerTaskPendingLocalRouteSelection(session: Session, selfDeviceId: string | null) {
  const binding = session.modelGroupBinding;
  if (!binding?.pendingSwitch || (binding.selection.deviceId && binding.selection.deviceId !== selfDeviceId)) return null;
  return binding.selection;
}

export function resolveProviderTaskNextTurn(
  session: Session,
  index: ProviderTaskRouteIndex,
  config: ModelGroupsConfig,
  intent: AgentSwitchIntentRecord | null,
  now = Date.now(),
): ProviderTaskNextTurn | undefined {
  const current = session.runtimeEffective ?? session;
  const currentDeviceId = providerTaskDeviceId(session.agentDeviceId, index);
  const pendingProfile = session.runtimePending?.source === 'agent' ? session.runtimePending.profile : null;
  const binding = session.modelGroupBinding;
  if (binding?.pendingSwitch) {
    const selection = providerTaskPendingLocalRouteSelection(session, index.selfDeviceId);
    const route = findModelGroupRoute(config, selection);
    const modelName = route?.name ?? (binding.isSourceRoute
      ? (pendingProfile && displayNameOfStoredModelId(pendingProfile.model))
      : binding.routeName);
    return modelName ? { kind: 'pendingRoute', modelName, ...(selection ? { routeId: selection.id } : {}) } : undefined;
  }
  const pending = intent?.preparation !== 'failed' && intent
    ? { agentKind: intent.target, model: intent.model, providerId: intent.providerId,
      deviceId: intent.agentDeviceId === undefined ? currentDeviceId : providerTaskDeviceId(intent.agentDeviceId, index) }
    : pendingProfile ? { ...pendingProfile,
      deviceId: pendingProfile.agentDeviceId === undefined ? currentDeviceId : providerTaskDeviceId(pendingProfile.agentDeviceId, index) } : null;
  if (pending && (
    pending.model !== current.model || pending.providerId !== (current.providerId ?? null) ||
    normalizeDbEngineKind(pending.agentKind) !== normalizeDbEngineKind(current.agentKind) || pending.deviceId !== currentDeviceId
  )) {
    const catalog = pending.deviceId ? index.remote.get(pending.deviceId)?.providers ?? [] : index.local;
    const share = index.shares.find(item => item.shareId === providerShareIdOfAgentDeviceId(pending.deviceId));
    const providerId = pending.providerId
      ?? share?.providerId
      ?? sessionProviderSource(pending, catalog);
    const { modelName, provider, engine } = describeProviderTaskTarget(index, catalog, pending.deviceId, { ...pending, providerId });
    const currentCatalog = currentDeviceId ? index.remote.get(currentDeviceId)?.providers ?? [] : index.local;
    const currentProviderId = current.providerId ?? sessionProviderSource(current, currentCatalog);
    const sourceChanged = currentDeviceId !== pending.deviceId || currentProviderId !== providerId;
    const sameModel = unifiedModelKeyId(pending.model) === unifiedModelKeyId(current.model);
    const source = sameModel && sourceChanged
      ? share?.providerLabel ?? provider ?? engine?.name ?? providerId ?? undefined
      : undefined;
    return { kind: 'pendingSwitch', modelName, ...(source ? { source } : {}) };
  }

  const selection = providerTaskAutoRouteSelection(session, index.selfDeviceId);
  const route = findModelGroupRoute(config, selection);
  if (!selection || !route?.parent || !isAutoModelGroupId(route.parent.id)) return undefined;
  const target = modelGroupRouteFor(config, selection, now);
  if (target.outcome !== 'found') return undefined;
  const currentAccountId = binding?.currentAccountId;
  const matchesCurrent = (candidate: ModelGroupCandidate) => candidate.providerId === current.providerId
    && (!currentAccountId || candidate.accountId === currentAccountId)
    && candidate.model === current.model && candidate.agentKind === normalizeDbEngineKind(current.agentKind)
    && providerTaskDeviceId(candidate.agentDeviceId, index) === currentDeviceId;
  const effectiveMatches = target.route.candidates.filter(matchesCurrent);
  const currentCandidates = effectiveMatches.length ? effectiveMatches : route.candidates.filter(matchesCurrent);
  if (effectiveMatches.length && !isAutoModelGroupId(target.route.parent?.id ?? '')) return undefined;
  if (!currentCandidates.length || currentCandidates.some(candidate => !candidate.off)) return undefined;
  const alternatives = target.route.candidates.filter(candidate => !candidate.off && !matchesCurrent(candidate));
  const next = alternatives[0];
  if (!next) return undefined;
  const routeId = target.route.id;
  if (target.via.length === 0) return { kind: 'sourceDisabled', modelName: route.name, routeId };
  const modelId = unifiedModelKeyId(next.model);
  if (alternatives.some(candidate => unifiedModelKeyId(candidate.model) !== modelId)) return undefined;
  const deviceId = providerTaskDeviceId(next.agentDeviceId, index);
  const catalog = deviceId ? index.remote.get(deviceId)?.providers ?? [] : index.local;
  const { modelName } = describeProviderTaskTarget(index, catalog, deviceId, next);
  return { kind: 'sourceDisabled', modelName, routeId };
}

export function rankProviderTasks(
  sessions: readonly Session[],
  runningIds: ReadonlySet<string>,
  activity: ReadonlyMap<string, AgentIslandSessionActivity>,
  attention: ReadonlyMap<string, AttentionKind>,
  schedules: ReadonlyMap<string, { hasUnreadRun: boolean; hasUnreadFailedRun: boolean }>,
  localStatus?: ReadonlyMap<string, { pendingIssueConfirm: boolean; worktreeStatus?: 'creating' | 'failed' | 'done' }>,
): Pick<ProviderTaskRow, 'session' | 'status' | 'activityAt' | 'agentKind'>[] {
  return sessions.map(session => {
    const schedule = schedules.get(session.id);
    const local = localStatus?.get(session.id);
    const projected = projectSidebarSessionActivity({
      sessionId: session.id, title: session.title, recordStatus: session.status,
      interruption: session, liveActivity: resolvePluginPageListActivity(session, activity.get(session.id)),
      pendingIssueConfirm: local?.pendingIssueConfirm,
      attentionKind: attention.get(session.id),
      isUrgentFromContext: schedule?.hasUnreadFailedRun === true || local?.worktreeStatus === 'failed',
      isRunning: runningIds.has(session.id) || local?.worktreeStatus === 'creating',
      hasAttentionNotification: attention.has(session.id) || schedule?.hasUnreadRun === true,
    });
    const kind = resolveSessionRowRightStatus(projected, false);
    const status: ProviderTaskStatus = kind === 'running' || kind === 'awaiting' || kind === 'error' ? kind : 'idle';
    return {
      session, status, activityAt: getSessionListActivityAt(session),
      agentKind: normalizeDbEngineKind(session.runtimeEffective?.agentKind ?? session.agentKind),
    };
  }).sort((a, b) => priority[a.status] - priority[b.status] || Date.parse(b.activityAt) - Date.parse(a.activityAt));
}

export function providerTaskSummary(rows: readonly Pick<ProviderTaskRow, 'status'>[], truncated = false) {
  const counts = { running: 0, awaiting: 0, error: 0, idle: 0 };
  for (const row of rows) counts[row.status]++;
  const status: ProviderTaskStatus = counts.running ? 'running' : counts.awaiting ? 'awaiting' : counts.error ? 'error' : 'idle';
  return { counts, total: rows.length, truncated, status, count: status === 'idle' ? rows.length : counts[status] };
}
