import { useMemo } from 'react';
import {
  createConversationSearchSessionFilter,
  type ConversationSearchAgentFilter,
  type ConversationSearchLastActivityFilter,
  type ConversationSearchStatusFilter,
} from '@cindy/maker-shared/conversation-search';
import { automationGroupKey, type RemoteSessionListItem } from '@cindy/maker-shared/session-list';
import { useOrcaQuestionRows } from './orcaQuestionRows';
import { cachedHomeSearchOrigins, createHomeSearchSessionFilter, type ConversationSearchDeviceOrigin, homeSearchDeviceIdentity, type ConversationSearchDeviceModel } from './conversationSearch';
import type { HomeDeviceRosterState } from './homeDeviceRosterPublisher';
import { excludeOrcaWorkerSessions, sessionMatchesProjectDir } from './mobileHome';
import type { RemoteSession } from './types';

export function homeSearchScope(
  sessions: readonly RemoteSession[],
  visibleWorkerIds: ReadonlySet<string>,
  devices: readonly (ConversationSearchDeviceModel & { name: string })[],
  selectedDeviceId: string | null,
  revokedDeviceIds: ReadonlySet<string>,
  rosterState: HomeDeviceRosterState,
  budgetExpired: boolean,
) {
  const displaySessions = excludeOrcaWorkerSessions(sessions, visibleWorkerIds);
  const searchDeviceScope = {
    selectedDeviceId, revokedDeviceIds, identity: homeSearchDeviceIdentity(devices, displaySessions),
  };
  const options = { rosterState, budgetExpired, ...searchDeviceScope };
  const cachedSearchOrigins = cachedHomeSearchOrigins(displaySessions, devices, options);
  const additionalWorkerOrigins = (visible: ReadonlySet<string>) => cachedHomeSearchOrigins(
    sessions.filter(row => visible.has(row.id) && !visibleWorkerIds.has(row.id)), devices, options,
  );
  return { displaySessions, searchDeviceScope, cachedSearchOrigins, additionalWorkerOrigins };
}

type SearchArgs = Parameters<typeof createHomeSearchSessionFilter>;
const EMPTY_SESSIONS: readonly RemoteSession[] = [];

export function useFilteredHomeQuestions(
  sessions: readonly RemoteSession[],
  version: number,
  isLeadVisible: (session: RemoteSession) => boolean,
  display: ReturnType<typeof useOrcaQuestionRows>,
  scope: ReturnType<typeof homeSearchScope>,
  input?: {
    origins: readonly ConversationSearchDeviceOrigin[];
    filters: SearchArgs[1];
    now: number;
    sharing: SearchArgs[3];
  },
) {
  const leadFilter = useMemo(() => input && createHomeSearchSessionFilter(
    input.origins, input.filters, input.now, input.sharing,
  ), [input]);
  const filtered = useOrcaQuestionRows(leadFilter ? sessions : EMPTY_SESSIONS, version, isLeadVisible, leadFilter);
  const rows = leadFilter ? filtered : display;
  const visible = rows.visibleWorkerIds;
  const sessionFilter = useMemo(() => {
    if (!input || !leadFilter || !visible.size) return leadFilter;
    const extra = scope.additionalWorkerOrigins(visible);
    if (!extra.length) return leadFilter;
    const matchesWorker = createHomeSearchSessionFilter(extra, input.filters, input.now, input.sharing);
    return (session: Parameters<typeof leadFilter>[0]) => leadFilter(session)
      || (visible.has(session.id) && matchesWorker(session));
  }, [input, leadFilter, visible, scope]);
  const homeSessions = useMemo(() => leadFilter
    ? excludeOrcaWorkerSessions(sessions, visible) : scope.displaySessions,
  [leadFilter, sessions, visible, scope]);
  return { rows, homeSessions, sessionFilter };
}

export function homeViewAllParams(
  enabled: boolean,
  status: ConversationSearchStatusFilter,
  agent: ConversationSearchAgentFilter,
  activity: ConversationSearchLastActivityFilter,
) {
  return enabled ? { viewAllStatus: status, viewAllAgent: agent, viewAllActivity: activity } : {};
}

export function homeViewAllFilter(
  status?: string | null,
  agent?: string | null,
  activity?: string | null,
  now = Date.now(),
) {
  if (status !== 'active' && status !== 'archived' && status !== 'all') return undefined;
  if (agent !== 'cc' && agent !== 'codex' && agent !== 'pi' && agent !== 'acp' && agent !== 'all') return undefined;
  if (activity !== '1d' && activity !== '3d' && activity !== '7d' && activity !== '30d' && activity !== 'all') return undefined;
  return createConversationSearchSessionFilter({ status, agentKind: agent, lastActivity: activity }, now);
}

export function useHomeViewAllFilter(params: {
  workingDir?: string;
  automationGroupKey?: string;
  search?: string;
  viewAllStatus?: string;
  viewAllAgent?: string;
  viewAllActivity?: string;
}, tick: number) {
  const status = (params.workingDir || params.automationGroupKey) && params.search !== '1'
    ? params.viewAllStatus : undefined;
  const { viewAllAgent, viewAllActivity } = params;
  return useMemo(() => homeViewAllFilter(status, viewAllAgent, viewAllActivity, tick || Date.now()),
    [status, viewAllAgent, viewAllActivity, tick]);
}

export function automationScopeItems(
  allItems: readonly RemoteSessionListItem[],
  automationScopeSessionIds: readonly string[],
  automationScopeKey: string,
  automationScopeDir: string | null,
) {
  const scopeIdSet = new Set(automationScopeSessionIds);
  const scopeKeys = new Set<string>([automationScopeKey]);
  for (const item of allItems) {
    if (!scopeIdSet.has(item.session.id)) continue;
    const key = automationGroupKey(item);
    if (key) scopeKeys.add(key);
  }
  return allItems.filter((item) => {
    if (scopeIdSet.has(item.session.id)) return true;
    const key = automationGroupKey(item);
    if (!key || !scopeKeys.has(key)) return false;
    return !automationScopeDir || sessionMatchesProjectDir(item.session, automationScopeDir);
  });
}
