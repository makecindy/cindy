import { actualSourceIdForModel, effectiveSourceIdForModel, findCatalogModel, displayNameOfStoredModelId, type ProviderView, type ListedSourceRef } from '@cindy/model-providers';
import { dbToMakerAgentKind, isPluginEngineKind } from '../../../shared/agentKindConversion';
import { providerShareIdOfAgentDeviceId } from '../../../shared/providerShare';
import { pluginEngineHostProviderIdFromProviderId, type PluginEngineView } from '../../../shared/pluginEngines';
import { resolvePluginPageListActivity } from '@cindy/maker-shared/session-list';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { sessionProviderSource } from '../../../shared/sessionProviderSource';
import type { Session } from '@/lib/ccAgent.types';
import { projectSidebarSessionActivity, resolveSessionRowRightStatus } from '@/features/cc-agent/sidebar/sidebarRightStatus';
import type { AgentIslandSessionActivity } from '../../../shared/agentIsland';
import type { AttentionKind } from '@/lib/sessionAttentionStore';

export type ProviderTaskStatus = 'running' | 'awaiting' | 'error' | 'idle';
export interface ProviderTaskRow { session: Session; status: ProviderTaskStatus; activityAt: string; modelName?: string }

const priority: Record<ProviderTaskStatus, number> = { running: 0, awaiting: 1, error: 1, idle: 2 };

/** Local-only callers use the same route attribution as the settings rail. */
export function selectProviderTasks(sessions: readonly Session[], providers: readonly ProviderView[], providerId: string, selfDeviceId: string | null): Session[] {
  const key = providerTaskKey(null, providerId);
  const index: ProviderTaskRouteIndex = {
    selfDeviceId, local: providers, remote: new Map(), shares: [], engines: [],
    visible: new Set([key]), foldedInto: new Map(), groupMembers: new Map(),
  };
  return sessions.filter(session => attributeProviderTask(session, index)?.key === key);
}

/** The settings rail uses one identity key per physical route before folding. */
export function providerTaskKey(deviceId: string | null, providerId: string): string {
  return `${deviceId ?? ''}\n${providerId}`;
}

export interface ProviderTaskRouteIndex {
  selfDeviceId: string | null;
  local: readonly ProviderView[];
  remote: ReadonlyMap<string, { providers: readonly ProviderView[] }>;
  shares: readonly { shareId: string; providerId: string }[];
  engines: readonly { deviceId: string | null; engine: Pick<PluginEngineView, 'providerId' | 'models'> }[];
  visible: ReadonlySet<string>;
  foldedInto: ReadonlyMap<string, ListedSourceRef>;
  groupMembers: ReadonlyMap<string, ListedSourceRef>;
}

export interface ProviderTaskAttribution { key: string; modelName?: string }

/** Map the actual execution route to exactly one visible rail entry. No reads or
 * subscriptions: both folds and group membership come from the rendered rail. */
export function attributeProviderTask(session: Session, index: ProviderTaskRouteIndex): ProviderTaskAttribution | null {
  if (session.status !== 'active' || session.hiddenAt || session.deviceLinkDeviceId
    || (session.remoteHostId && session.agentKind === 'codex')) return null;
  const route = session.runtimeEffective ?? session;
  const explicit = route.providerId?.trim() || null;
  const deviceId = session.agentDeviceId && session.agentDeviceId !== index.selfDeviceId ? session.agentDeviceId : null;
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
    if (!engine && catalog) modelName = findCatalogModel(catalog.find(item => item.id === source), route.model, dbToMakerAgentKind(route.agentKind))?.name;
  } else if (engine) {
    const hostProviderId = !deviceId ? pluginEngineHostProviderIdFromProviderId(explicit) : null;
    if (hostProviderId) {
      const available = catalog ?? [];
      const provider = available.find(item => item.id === hostProviderId);
      const alias = provider?.subscriptionPoolAlias ? provider.subscriptionPoolTarget ?? 'openai' : undefined;
      const targetProvider = alias ? available.find(item => item.id === alias) ?? provider : provider;
      modelName = findCatalogModel(targetProvider, route.model, 'pi')?.name
        ?? findCatalogModel(targetProvider, route.model, 'codex')?.name
        ?? findCatalogModel(targetProvider, route.model, 'claude-code')?.name;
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
      // Same remote implicit-route order as host/providerAccess. Explicit saved
      // routes may still belong to a visible group even if its owner's grant is off.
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
  // Only hidden members fold. A visible group, owned share, or plugin row is
  // its own representation, even if another group also contains that route.
  const seen = new Set<string>();
  while (!index.visible.has(key)) {
    if (seen.has(key)) return null;
    seen.add(key);
    const next = index.groupMembers.get(key) ?? index.foldedInto.get(key);
    if (!next) return null;
    key = providerTaskKey(next.deviceId, next.providerId);
  }
  // Avoid borrowing another device's similarly named model when its catalog is missing.
  return { key, modelName: modelName ?? (!share || key !== providerTaskKey(deviceId, source) ? displayNameOfStoredModelId(route.model) : undefined) };
}

export function rankProviderTasks(
  sessions: readonly Session[],
  runningIds: ReadonlySet<string>,
  activity: ReadonlyMap<string, AgentIslandSessionActivity>,
  attention: ReadonlyMap<string, AttentionKind>,
  schedules: ReadonlyMap<string, { hasUnreadRun: boolean; hasUnreadFailedRun: boolean }>,
  localStatus?: ReadonlyMap<string, { pendingIssueConfirm: boolean; worktreeStatus?: 'creating' | 'failed' | 'done' }>,
): ProviderTaskRow[] {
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
    return { session, status, activityAt: getSessionListActivityAt(session) };
  }).sort((a, b) => priority[a.status] - priority[b.status] || Date.parse(b.activityAt) - Date.parse(a.activityAt));
}

export function providerTaskSummary(rows: readonly ProviderTaskRow[], truncated = false) {
  const counts = { running: 0, awaiting: 0, error: 0, idle: 0 };
  for (const row of rows) counts[row.status]++;
  const status: ProviderTaskStatus = counts.running ? 'running' : counts.awaiting ? 'awaiting' : counts.error ? 'error' : 'idle';
  return { counts, total: rows.length, truncated, status, count: status === 'idle' ? rows.length : counts[status] };
}
