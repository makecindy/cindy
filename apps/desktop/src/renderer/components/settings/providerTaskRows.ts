import { actualSourceIdForModel, effectiveSourceIdForModel, findCatalogModel, displayNameOfStoredModelId, unifiedModelKeyId, type ProviderView, type ListedSourceRef } from '@cindy/model-providers';
import { dbToMakerAgentKind, isPluginEngineKind, normalizeDbEngineKind } from '../../../shared/agentKindConversion';
import { providerShareIdOfAgentDeviceId } from '../../../shared/providerShare';
import { pluginEngineHostProviderIdFromProviderId, pluginEngineKeyFromProviderId, type PluginEngineView } from '../../../shared/pluginEngines';
import { resolvePluginPageListActivity } from '@cindy/maker-shared/session-list';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { sessionProviderSource } from '../../../shared/sessionProviderSource';
import type { Session } from '@/lib/ccAgent.types';
import type { AgentSwitchIntentRecord } from '@/lib/makerChatStore';
import { findModelGroupRoute, isAutoModelGroupId, type ModelGroupsConfig, type ModelGroupAgentKind, type ModelGroupSelection } from '../../../shared/modelGroups';
import { disabledModelGroupNextTurn } from '../../../shared/modelGroupNextTurn';
import { projectSidebarSessionActivity, resolveSessionRowRightStatus } from '@/features/cc-agent/sidebar/sidebarRightStatus';
import type { AgentIslandSessionActivity } from '../../../shared/agentIsland';
import type { AttentionKind } from '@/lib/sessionAttentionStore';

export type ProviderTaskStatus = 'running' | 'awaiting' | 'error' | 'idle';
type TaskProviderName = Pick<ProviderView, 'id' | 'name' | 'subscriptionPoolAlias'>;
type PluginEngineIdentity = Partial<Pick<PluginEngineView, 'name' | 'iconDataUrl'>>;

export interface ProviderTaskNextTurn {
  kind: 'pendingSwitch' | 'pendingRoute' | 'sourceDisabled';
  modelName?: string;
  source?: TaskProviderName | string;
  sourceChange?: 'source' | 'account';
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

function currentTaskRouteSelection(session: Session) {
  const binding = session.modelGroupBinding;
  return binding?.pendingSwitch ? binding.currentSelection : binding?.selection;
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

export function attributeProviderTask(session: Session, index: ProviderTaskRouteIndex): ProviderTaskAttribution | null {
  if (session.status !== 'active' || session.hiddenAt || session.deviceLinkDeviceId
    || (session.remoteHostId && session.agentKind === 'codex')) return null;
  const route = session.runtimeEffective ?? session;
  const explicit = route.providerId?.trim() || null;
  const deviceId = currentTaskDeviceId(session, index);
  const shareId = providerShareIdOfAgentDeviceId(deviceId);
  const share = shareId ? index.shares.find(item => item.shareId === shareId) : undefined;
  if (shareId && !share) return null;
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
      if (!entry) return null;
      source = entry.engine.providerId;
      modelName = entry.engine.models.find(model => model.id === route.model)?.displayName;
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
  if (!source) return null;
  let key = providerTaskKey(deviceId, source);
  const seen = new Set<string>();
  while (!index.visible.has(key)) {
    if (seen.has(key)) return null;
    seen.add(key);
    const next = index.groupMembers.get(key) ?? index.foldedInto.get(key);
    if (!next) return null;
    key = providerTaskKey(next.deviceId, next.providerId);
  }
  return {
    key,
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
  return { catalog, share, providerId, modelKey };
}

function taskRouteChanges(
  index: ProviderTaskRouteIndex,
  current: TaskRouteTarget,
  targets: readonly TaskRouteTarget[],
  kind: ProviderTaskNextTurn['kind'],
  routing?: ProviderTaskNextTurn['routing'],
  confirmed = kind === 'pendingSwitch',
): ProviderTaskNextTurn | undefined {
  const destinations = targets.map(target => ({ target, ...taskRouteProvider(index, target) }));
  const [destination] = destinations;
  if (!destination) return routing ? { kind, routing } : undefined;
  const { target: next, catalog, share, providerId, modelKey } = destination;
  const currentProvider = taskRouteProvider(index, current);
  const nextAgent = normalizeDbEngineKind(next.agentKind);
  const sourceChanged = destinations.every(({ target, providerId }) =>
    target.deviceId !== current.deviceId || providerId !== currentProvider.providerId);
  const accountChanged = targets.every(target => !!target.accountId && target.accountId !== current.accountId);
  const modelChanged = modelKey !== currentProvider.modelKey
    && destinations.every(target => target.modelKey === modelKey);
  const engineChanged = nextAgent !== normalizeDbEngineKind(current.agentKind)
    && targets.every(target => normalizeDbEngineKind(target.agentKind) === nextAgent);
  if (!sourceChanged && !accountChanged && !modelChanged && !engineChanged && !routing && kind !== 'sourceDisabled') return undefined;
  const { modelName, provider, engine } = describeProviderTaskTarget(index, catalog, next.deviceId, { ...next, providerId });
  const source = confirmed && sourceChanged ? share?.providerLabel ?? provider ?? engine?.name : null;
  return {
    kind,
    ...(modelChanged ? { modelName } : {}),
    ...(source ? { source } : {}),
    ...(sourceChanged ? { sourceChange: 'source' } : accountChanged ? { sourceChange: 'account' }
      : kind === 'sourceDisabled' && !modelChanged && !engineChanged ? { sourceChange: 'source' } : {}),
    ...(engineChanged ? { agentKind: nextAgent, ...(engine?.name ? { engineName: engine.name } : {}) } : {}),
    ...(routing ? { routing } : {}),
  };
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
  now = Date.now(),
): ProviderTaskNextTurn | undefined {
  const current = session.runtimeEffective ?? session;
  const currentDeviceId = currentTaskDeviceId(session, index);
  const pendingProfile = session.runtimePending?.source === 'agent' ? session.runtimePending.profile : null;
  const binding = session.modelGroupBinding;
  const currentTarget = { ...current, providerId: current.providerId ?? null, deviceId: currentDeviceId, accountId: binding?.currentAccountId };
  const alignmentTarget = !pendingProfile && (!intent || intent.preparation === 'failed') ? binding?.alignmentTarget : undefined;
  const pending = intent?.preparation !== 'failed' && intent
    ? { agentKind: intent.target, model: intent.model, providerId: intent.providerId,
      deviceId: intent.agentDeviceId === undefined ? currentDeviceId : providerTaskDeviceId(intent.agentDeviceId, index) }
    : pendingProfile ? { ...pendingProfile,
      deviceId: pendingProfile.agentDeviceId === undefined ? currentDeviceId : providerTaskDeviceId(pendingProfile.agentDeviceId, index) }
    : alignmentTarget ? { ...alignmentTarget, deviceId: null } : null;
  if (binding?.pendingSwitch) {
    const selection = providerTaskPendingLocalRouteSelection(session, index.selfDeviceId);
    const route = findModelGroupRoute(config, selection);
    const routing = taskRouteSelectionChange(currentTaskRouteSelection(session), binding.selection, index);
    const candidates = route?.candidates.filter(candidate => !candidate.off);
    if (selection && !candidates?.length && !pending) return undefined;
    const targets = pending ? [{ ...pending, accountId: binding.pendingAccountId }] : (candidates ?? [])
      .map(candidate => ({ ...candidate, deviceId: providerTaskDeviceId(candidate.agentDeviceId, index) }));
    return taskRouteChanges(index, currentTarget, targets, 'pendingRoute', routing, !!pending);
  }
  if (pending) return taskRouteChanges(index, currentTarget, [pending], 'pendingSwitch');

  const selection = providerTaskAutoRouteSelection(session, index.selfDeviceId);
  const nextTurn = disabledModelGroupNextTurn(config, selection, { ...current, agentDeviceId: currentDeviceId,
    accountId: binding?.currentAccountId }, now, index.selfDeviceId);
  if (!nextTurn) return undefined;
  if (!currentDeviceId && !session.remoteHostId && nextTurn.target.via.length === 0 && (nextTurn.target.route.strategy === 'weighted' || nextTurn.target.route.strategy === 'rotate')) return undefined;
  const { route, target, alternatives } = nextTurn;
  if (!alternatives.length) return undefined;
  const routing = target.route.id !== route.id && selection
    ? taskRouteSelectionChange(selection, { type: 'route', id: target.route.id }, index) : undefined;
  return taskRouteChanges(index, currentTarget, alternatives.map(candidate => ({
    ...candidate, deviceId: providerTaskDeviceId(candidate.agentDeviceId, index),
  })), 'sourceDisabled', routing);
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
