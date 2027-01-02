import { actualSourceIdForModel, effectiveSourceIdForModel, findCatalogModel, displayNameOfStoredModelId, unifiedModelKeyId, type ProviderView, type ListedSourceRef } from '@cindy/model-providers';
import { dbToMakerAgentKind, isPluginEngineKind, normalizeDbEngineKind } from '../../../shared/agentKindConversion';
import { isProviderShareAgentDeviceId, providerShareIdOfAgentDeviceId } from '../../../shared/providerShare';
import { isPluginEngineModelDisabled, PLUGIN_ENGINE_DEFAULT_MODEL, pluginEngineHostProviderIdFromProviderId, pluginEngineKeyFromProviderId, type PluginEngineView } from '../../../shared/pluginEngines';
import { resolvePluginPageListActivity } from '@cindy/maker-shared/session-list';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { isPersistentScheduleExecutionBlocker, isScheduleFailureSupersededBySession } from '@cindy/maker-shared/schedule-model';
import type { AutomationScheduleSessionInfo } from '@/features/cc-agent/lib/automationSidebarGrouping';
import { sessionProviderSource } from '../../../shared/sessionProviderSource';
import type { Session } from '@/lib/ccAgent.types';
import type { AgentSwitchIntentRecord } from '@/lib/makerChatStore';
import { findModelGroupRoute, modelGroupSourceKey, type ModelGroupsConfig, type ModelGroupAgentKind, type ModelGroupSelection, type ModelGroupSource } from '../../../shared/modelGroups';
import { projectSidebarSessionActivity, resolveSessionRowRightStatus } from '@/features/cc-agent/sidebar/sidebarRightStatus';
import type { AgentIslandSessionActivity } from '../../../shared/agentIsland';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import { sourceRouteCatalogName } from '@/features/model-groups/sourceRouteProviders';
import { mergeOrcaLeadAttentionKind, type OrcaLeadWorkerAttentionKind } from '@/features/cc-agent/lib/orcaLeadWorkerAttention';

export type ProviderTaskStatus = 'running' | 'awaiting' | 'error' | 'idle';
type TaskProviderName = Pick<ProviderView, 'id' | 'name' | 'subscriptionPoolAlias'>;
type PluginEngineIdentity = Partial<Pick<PluginEngineView, 'name' | 'iconDataUrl'>>;

export interface ProviderTaskNextTurn {
  kind: 'pendingSwitch' | 'pendingRoute' | 'disabledSource';
  disabledReason?: 'source' | 'model';
  modelName?: string;
  source?: TaskProviderName | string;
  engineName?: string;
  agentKind?: ModelGroupAgentKind;
  routing?: ProviderTaskModel['routing'];
}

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
  nextTurn?: ProviderTaskNextTurn;
}
export interface ProviderTaskUsage { rows: readonly ProviderTaskRow[]; summary: ReturnType<typeof providerTaskSummary> }

export function providerTaskModels(
  session: Session, modelName: string, nextTurn: ProviderTaskNextTurn | undefined,
): Pick<ProviderTaskRow, 'currentModel' | 'nextTurn' | 'filterModel'> {
  const selection = currentTaskRouteSelection(session);
  const currentModel: ProviderTaskModel = {
    modelName,
    ...(selection ? { routing: { routeId: selection.deviceId ? undefined : selection.id } } : {}),
  };
  const routing = nextTurn?.routing ?? (nextTurn?.kind === 'pendingSwitch' ? undefined : currentModel.routing);
  return {
    currentModel, nextTurn,
    filterModel: { modelName: nextTurn?.modelName ?? modelName, ...(routing ? { routing } : {}) },
  };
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
  remote: ReadonlyMap<string, { providers: readonly ProviderView[]; retained?: boolean }>;
  shares: readonly { shareId: string; providerId: string; providerLabel?: string }[];
  engines: readonly { deviceId: string | null; engine: Pick<PluginEngineView, 'providerId' | 'models'> & PluginEngineIdentity
    & Partial<Pick<PluginEngineView, 'suspended' | 'disabledModels' | 'defaultModelAllowed'>> }[];
  sourceLabels?: ReadonlyMap<string, string>;
  deviceNames?: ReadonlyMap<string, string>;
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

export function currentTaskRouteSelection(session: Session) {
  const binding = session.modelGroupBinding;
  return session.modelGroupCurrentBinding?.currentSelection
    ?? (binding?.pendingSwitch ? binding.currentSelection : binding?.selection);
}

function currentTaskDeviceId(session: Session, index: ProviderTaskRouteIndex) {
  const effective = session.runtimeEffective?.agentDeviceId;
  return providerTaskDeviceId(effective === undefined ? session.agentDeviceId : effective, index);
}

function hostRoutedTaskModelName(catalog: readonly ProviderView[], provider: ProviderView | undefined, model: string) {
  const targetProvider = provider?.subscriptionPoolAlias
    ? catalog.find(item => item.id === (provider.subscriptionPoolTarget ?? 'openai')) ?? provider
    : provider;
  return findCatalogModel(targetProvider, model, 'pi')?.name
    ?? findCatalogModel(targetProvider, model, 'codex')?.name
    ?? findCatalogModel(targetProvider, model, 'claude-code')?.name;
}

export function describeProviderTaskTarget(
  index: ProviderTaskRouteIndex,
  deviceId: string | null,
  { providerId, model, agentKind }: { providerId: string | null; model: string; agentKind: string },
) {
  const catalog = deviceId ? index.remote.get(deviceId)?.providers ?? [] : index.local;
  const engine = taskEngine(index, providerId, deviceId);
  const hostProviderId = pluginEngineHostProviderIdFromProviderId(providerId);
  const provider = catalog.find(item => item.id === (hostProviderId ?? providerId));
  const providerModel = findCatalogModel(provider, model, dbToMakerAgentKind(agentKind));
  const catalogName = (hostProviderId && hostRoutedTaskModelName(catalog, provider, model))
    ?? engine?.models.find(item => item.id === model)?.displayName
    ?? providerModel?.name;
  const fallbackName = deviceId && (!isPluginEngineKind(agentKind) || hostProviderId)
    && (!catalogName || catalogName === model || catalogName === providerModel?.id)
    ? sourceRouteCatalogName(model) : undefined;
  const modelName = fallbackName ?? catalogName ?? displayNameOfStoredModelId(model);
  const source = hostProviderId && provider ? provider : engine?.name ?? provider;
  return { modelName, provider, engine, source };
}

export const OTHER_ROUTE_TASK_SOURCE = 'other';

export function attributeProviderTask(
  session: Session, index: ProviderTaskRouteIndex, routeSourceKeys?: ReadonlySet<string>,
): ProviderTaskAttribution | null {
  if (session.status !== 'active' || session.hiddenAt || session.deviceLinkDeviceId
    || (session.remoteHostId && session.agentKind === 'codex')) return null;
  const route = session.runtimeEffective ?? session;
  const explicit = route.providerId?.trim() || null;
  const deviceId = currentTaskDeviceId(session, index);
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
  const accountId = session.modelGroupCurrentBinding?.currentAccountId ?? session.modelGroupBinding?.currentAccountId;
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

export function providerTaskPendingLocalRouteSelection(session: Session, selfDeviceId: string | null) {
  const binding = session.modelGroupBinding;
  if (!binding?.pendingSwitch || (binding.selection.deviceId && binding.selection.deviceId !== selfDeviceId)) return null;
  return binding.selection;
}

type TaskRouteTarget = {
  agentKind: string;
  model: string;
  providerId: string | null;
  deviceId: string | null;
  accountId?: string;
};

function taskRouteProvider(index: ProviderTaskRouteIndex, route: TaskRouteTarget) {
  const catalog = route.deviceId ? index.remote.get(route.deviceId)?.providers ?? [] : index.local;
  const share = index.shares.find(item => item.shareId === providerShareIdOfAgentDeviceId(route.deviceId));
  const providerId = route.providerId || share?.providerId || sessionProviderSource(route, catalog);
  const agent = dbToMakerAgentKind(route.agentKind);
  const prefix = catalog.find(provider => provider.id === providerId)?.routing?.[agent]?.modelIdRewrite?.stripPrefix;
  const modelKey = unifiedModelKeyId(prefix && route.model.startsWith(prefix) ? route.model.slice(prefix.length) : route.model);
  return { share, providerId, modelKey };
}

export function recordedProviderTaskSource(
  index: ProviderTaskRouteIndex,
  target: { providerId: string; deviceId: string | null; accountId?: string },
  { source }: ReturnType<typeof describeProviderTaskTarget>,
  fallback?: string,
): string | TaskProviderName | undefined {
  const { providerId, deviceId, accountId } = target;
  const key = modelGroupSourceKey({ providerId, agentDeviceId: deviceId ?? undefined, accountId });
  const label = index.sourceLabels?.get(key);
  if (label) return label;
  const location = deviceId ? index.deviceNames?.get(deviceId) : undefined;
  const name = typeof source === 'string' ? source : source?.name ?? providerId;
  if (location) return `${name} · ${location}`;
  return fallback ?? (deviceId ? name : accountId ? undefined : source);
}

function taskRouteChanges(
  index: ProviderTaskRouteIndex,
  current: TaskRouteTarget,
  target: TaskRouteTarget,
  recordedAlignment: boolean,
): ProviderTaskNextTurn | undefined {
  if (!target.model.trim()) return undefined;
  const { share, providerId, modelKey } = taskRouteProvider(index, target);
  if (!target.providerId && !share) return undefined;
  const currentProvider = taskRouteProvider(index, current);
  const sourceChanged = target.deviceId !== current.deviceId || providerId !== currentProvider.providerId
    || (target.accountId !== undefined && target.accountId !== current.accountId);
  const modelChanged = modelKey !== currentProvider.modelKey;
  const agentKind = normalizeDbEngineKind(target.agentKind);
  const engineChanged = agentKind !== normalizeDbEngineKind(current.agentKind);
  if (!sourceChanged && !modelChanged && !engineChanged) return undefined;
  const description = describeProviderTaskTarget(index, target.deviceId, { ...target, providerId });
  const { modelName, engine } = description;
  const sourceKey = providerId ? modelGroupSourceKey({
    providerId, agentDeviceId: target.deviceId ?? undefined, accountId: target.accountId,
  }) : undefined;
  const labeledSource = sourceKey && (target.accountId || target.deviceId) ? index.sourceLabels?.get(sourceKey) : undefined;
  const recordedSource = recordedAlignment && providerId
    ? recordedProviderTaskSource(index, { ...target, providerId }, description) : undefined;
  const source = sourceChanged
    ? labeledSource ?? recordedSource ?? (target.accountId ? undefined : share?.providerLabel ?? description.source)
    : undefined;
  if (sourceChanged && !source && !modelChanged && !engineChanged) return undefined;
  const hostEngineChanged = engine?.name && description.provider && pluginEngineHostProviderIdFromProviderId(providerId)
    && (engineChanged || pluginEngineKeyFromProviderId(providerId) !== pluginEngineKeyFromProviderId(currentProvider.providerId));
  return {
    kind: 'pendingSwitch',
    ...(modelChanged || source ? { modelName } : {}),
    ...(source ? { source } : {}),
    ...((engineChanged && !source) || hostEngineChanged ? { agentKind, ...(engine?.name ? { engineName: engine.name } : {}) } : {}),
  };
}

function recordedRouteModel(
  config: ModelGroupsConfig,
  selection: ModelGroupSelection | null,
  index: ProviderTaskRouteIndex,
): string | undefined {
  const route = findModelGroupRoute(config, selection);
  const activeCandidates = route?.candidates.filter(candidate => !candidate.off) ?? [];
  if (!route || route.exceptions?.length || activeCandidates.length === 0) return undefined;
  const models = new Set(activeCandidates.map(candidate => taskRouteProvider(index, {
    ...candidate, deviceId: providerTaskDeviceId(candidate.agentDeviceId, index),
  }).modelKey));
  const [model] = models;
  if (models.size !== 1 || !model) return undefined;
  return route.parent ? route.name : displayNameOfStoredModelId(model);
}

function taskRouteSelectionChange(
  current: ModelGroupSelection | undefined,
  target: ModelGroupSelection,
  index: ProviderTaskRouteIndex,
): ProviderTaskNextTurn['routing'] {
  const deviceId = providerTaskDeviceId(target.deviceId, index);
  return current?.type === target.type && current.id === target.id && providerTaskDeviceId(current.deviceId, index) === deviceId
    ? undefined : { routeId: deviceId ? undefined : target.id };
}

export function resolveProviderTaskNextTurn(
  session: Session,
  index: ProviderTaskRouteIndex,
  config: ModelGroupsConfig,
  intent: AgentSwitchIntentRecord | null,
): ProviderTaskNextTurn | undefined {
  const current = session.runtimeEffective ?? session;
  const currentDeviceId = currentTaskDeviceId(session, index);
  const pendingProfile = session.runtimePending?.source === 'agent' ? session.runtimePending.profile : null;
  const binding = session.modelGroupBinding;
  const currentTarget = { ...current, providerId: current.providerId ?? null, deviceId: currentDeviceId, accountId: binding?.currentAccountId ?? session.modelGroupCurrentBinding?.currentAccountId };
  const alignmentTarget = !pendingProfile && (!intent || intent.preparation === 'failed') ? binding?.alignmentTarget : undefined;
  const pending: TaskRouteTarget | null = intent?.preparation !== 'failed' && intent
    ? { agentKind: intent.target, model: intent.model, providerId: intent.providerId,
      deviceId: intent.agentDeviceId === undefined ? currentDeviceId : providerTaskDeviceId(intent.agentDeviceId, index) }
    : pendingProfile ? { ...pendingProfile,
      deviceId: pendingProfile.agentDeviceId === undefined ? currentDeviceId : providerTaskDeviceId(pendingProfile.agentDeviceId, index) }
    : alignmentTarget ? { ...alignmentTarget, deviceId: providerTaskDeviceId(alignmentTarget.agentDeviceId, index) } : null;
  const target = pending && { ...pending, accountId: binding?.pendingAccountId ?? pending.accountId };
  if (binding?.pendingSwitch) {
    const routing = taskRouteSelectionChange(currentTaskRouteSelection(session), binding.selection, index);
    if (routing) {
      const modelName = target?.model.trim()
        ? describeProviderTaskTarget(index, target.deviceId, target).modelName
        : recordedRouteModel(config, providerTaskPendingLocalRouteSelection(session, index.selfDeviceId), index);
      return modelName ? { kind: 'pendingRoute', modelName, routing } : undefined;
    }
  }
  if (target) return taskRouteChanges(index, currentTarget, target, !!alignmentTarget);
  const providerId = current.providerId?.trim();
  if (!providerId || !currentTaskRouteSelection(session) || isProviderShareAgentDeviceId(currentDeviceId)) return undefined;
  const remote = currentDeviceId ? index.remote.get(currentDeviceId) : undefined;
  if (currentDeviceId && (!remote || remote.retained)) return undefined;
  const catalog = remote?.providers ?? index.local;
  const hostProviderId = pluginEngineHostProviderIdFromProviderId(providerId);
  const provider = catalog.find(view => view.id === (hostProviderId ?? providerId));
  const isPlugin = isPluginEngineKind(current.agentKind);
  const engine = isPlugin ? taskEngine(index, providerId, currentDeviceId) : undefined;
  if (provider?.suspended === true || provider?.removed === true || engine?.suspended === true) {
    return { kind: 'disabledSource', disabledReason: 'source' };
  }
  const disabledModel = isPlugin
    ? (current.model === PLUGIN_ENGINE_DEFAULT_MODEL && engine?.defaultModelAllowed === false)
      || isPluginEngineModelDisabled(current.model, engine?.disabledModels?.map(model => model.id))
    : findCatalogModel(provider, current.model, dbToMakerAgentKind(current.agentKind), { exact: true })?.disabled === true;
  if (disabledModel) return { kind: 'disabledSource', disabledReason: 'model' };
  return undefined;
}

export function rankProviderTasks(
  sessions: readonly Session[],
  runningIds: ReadonlySet<string>,
  activity: ReadonlyMap<string, AgentIslandSessionActivity>,
  attention: ReadonlyMap<string, AttentionKind>,
  schedules: ReadonlyMap<string, Pick<AutomationScheduleSessionInfo, 'hasUnreadRun' | 'hasUnreadFailedRun' | 'latestFailedRun'>>,
  localStatus?: ReadonlyMap<string, { pendingIssueConfirm: boolean; worktreeStatus?: 'creating' | 'failed' | 'done' }>,
  workerAttention?: ReadonlyMap<string, OrcaLeadWorkerAttentionKind>,
): Pick<ProviderTaskRow, 'session' | 'status' | 'activityAt' | 'agentKind'>[] {
  return sessions.map(session => {
    const schedule = schedules.get(session.id);
    const local = localStatus?.get(session.id);
    const live = activity.get(session.id);
    const liveActivity = resolvePluginPageListActivity(session, live);
    const running = runningIds.has(session.id) || liveActivity?.phase === 'running' || live?.currentTurnActive === true;
    const currentError = liveActivity?.phase === 'error';
    const failure = schedule?.latestFailedRun;
    const restartedAfterScheduleFailure = running && !!failure?.finishedAt
      && (session.activeTurnStartedAt ?? live?.startedAtMs ?? 0) > failure.finishedAt
      && (!failure.failureKind || failure.failureKind === 'execution')
      && !failure.preRunBlocked
      && !/^pre-run hook\b/i.test(failure.errorMsg?.trim() ?? '')
      && !isPersistentScheduleExecutionBlocker(failure.errorMsg);
    const scheduleError = schedule?.hasUnreadFailedRun === true
      && !restartedAfterScheduleFailure
      && !isScheduleFailureSupersededBySession(failure, { ...session, hasErrorTail: currentError });
    const ownAttention = attention.get(session.id);
    const recoveredFromOwnError = ownAttention === 'error' && (running || liveActivity?.phase === 'completed');
    const attentionKind = mergeOrcaLeadAttentionKind(
      recoveredFromOwnError ? undefined : ownAttention,
      workerAttention?.get(session.id),
    );
    const projected = projectSidebarSessionActivity({
      sessionId: session.id, title: session.title, recordStatus: session.status,
      interruption: session, liveActivity,
      pendingIssueConfirm: local?.pendingIssueConfirm,
      attentionKind,
      isUrgentFromContext: scheduleError || local?.worktreeStatus === 'failed',
      isRunning: running || local?.worktreeStatus === 'creating',
      hasAttentionNotification: currentError
        ? attentionKind === 'error'
        : attentionKind !== undefined || schedule?.hasUnreadRun === true,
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
