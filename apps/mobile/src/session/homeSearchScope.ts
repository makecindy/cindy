import { useLayoutEffect, useMemo } from 'react';
import {
  createConversationSearchDirectoryFilter, createConversationSearchSessionFilter,
  type ConversationSearchAgentFilter,
  type ConversationSearchLastActivityFilter,
  type ConversationSearchStatusFilter,
} from '@cindy/maker-shared/conversation-search';
import { automationGroupKey, type RemoteAutomationSessionGroup, type RemoteSessionListItem } from '@cindy/maker-shared/session-list';
import { sessionTaskProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { useOrcaQuestionRows } from './orcaQuestionRows';
import {
  cachedHomeSearchOrigins, createHomeSearchSessionFilter, homeSearchDeviceIdentity, selectedProjectDirectories,
  type ConversationSearchDeviceModel, type ConversationSearchDeviceOrigin,
  type ConversationSearchProjectOption, type ConversationSearchProjectSelection,
} from './conversationSearch';
import type { HomeDeviceRosterState } from './homeDeviceRosterPublisher';
import { excludeOrcaWorkerSessions, sessionMatchesProjectDir } from './mobileHome';
import type { RemoteSession } from './types';
import type { useConversationSearch } from './useConversationSearch';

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

interface ViewAllParams {
  viewAllStatus?: string;
  viewAllAgent?: string;
  viewAllActivity?: string;
  viewAllProjects?: string;
  viewAllDevices?: string;
}

interface AutomationDestination {
  deviceId: string;
  name: string;
}

function automationRouteParams(
  group: RemoteAutomationSessionGroup,
  destination: AutomationDestination,
  workingDir: string | undefined,
  viewAll: ViewAllParams,
) {
  return {
    ...destination,
    ...viewAll,
    automationGroupKey: group.baseKey,
    automationName: group.title,
    ...(workingDir ? { automationWorkingDir: workingDir } : {}),
    automationSessionIds: JSON.stringify(group.sessionIds),
  };
}

export function homeProjectRouteParams(filters: ViewAllParams, { selection, projects }: {
  selection: ConversationSearchProjectSelection;
  projects: readonly ConversationSearchProjectOption[];
}): ViewAllParams {
  if (!filters.viewAllStatus || selection === 'all' || !projects.some(project => project.physicalProjects)) return filters;
  const scopes = [...selectedProjectDirectories(selection, projects, 'home')].flatMap(([id, dirs]) => dirs.map(dir => `${id}\n${dir}`));
  return { ...filters, viewAllDevices: JSON.stringify(scopes).replace(/%/g, '\\u0025') };
}

function physicalProjectMatcher(devices: string) {
  const scopes = parseRouteStringList(devices).flatMap((scope) => {
    const split = scope.indexOf('\n');
    const dir = scope.slice(split + 1);
    return split > 0 && dir.trim() ? [{ id: scope.slice(0, split), matches: createConversationSearchDirectoryFilter([dir]) }] : [];
  });
  return (id: string | undefined, dir: string | null | undefined) => scopes.some(scope => scope.id === id && scope.matches(dir));
}

export function homeAutomationRouteParams(
  group: RemoteAutomationSessionGroup,
  destination: AutomationDestination,
  filters: ViewAllParams,
  scope: {
    allProjects?: boolean;
    selection: ConversationSearchProjectSelection;
    projects: readonly ConversationSearchProjectOption[];
  },
) {
  const { allProjects, selection, projects } = scope;
  const viewAll = homeProjectRouteParams(filters, scope);
  if (!allProjects) return automationRouteParams(group, destination, group.items[0]?.session.workingDir?.trim(), viewAll);
  if (!viewAll.viewAllStatus || selection === 'all') return automationRouteParams(group, destination, undefined, viewAll);
  const selected = selectedProjectDirectories(selection, projects, 'home');
  const directories = new Set(group.items.flatMap(({ session }) => selected.get(session.deviceLinkDeviceId ?? '') ?? []));
  return automationRouteParams(group, destination, undefined, {
    ...viewAll, viewAllProjects: JSON.stringify([...directories]).replace(/%/g, '\\u0025'),
  });
}

export function nestedAutomationRouteParams(
  group: RemoteAutomationSessionGroup,
  destination: AutomationDestination,
  current: ViewAllParams & { search?: string },
) {
  const primary = group.items.find((item) => item.session.id === group.primarySessionId) ?? group.items[0];
  const { search, viewAllStatus, viewAllAgent, viewAllActivity, viewAllDevices } = current;
  return automationRouteParams(group, destination, primary?.session.workingDir?.trim(),
    viewAllStatus && search !== '1' ? { viewAllStatus, viewAllAgent, viewAllActivity, viewAllDevices } : {});
}

export function parseRouteStringList(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export function homeViewAllFilter(
  status?: string | null,
  agent?: string | null,
  activity?: string | null,
  now = Date.now(),
  projects?: string,
  devices?: string,
) {
  if (status !== 'active' && status !== 'archived' && status !== 'all') return undefined;
  if (agent !== 'cc' && agent !== 'codex' && agent !== 'pi' && agent !== 'acp' && agent !== 'all') return undefined;
  if (activity !== '1d' && activity !== '3d' && activity !== '7d' && activity !== '30d' && activity !== 'all') return undefined;
  const workingDirs = projects === undefined ? undefined : parseRouteStringList(projects).filter((dir) => dir.trim());
  if (workingDirs?.length === 0) return () => false;
  const matches = createConversationSearchSessionFilter({ status, agentKind: agent, lastActivity: activity, workingDirs }, now);
  const inScope = devices === undefined ? undefined : physicalProjectMatcher(devices);
  return (session: RemoteSession) => matches(session)
    && (!inScope || inScope(session.deviceLinkDeviceId, sessionTaskProjectDirectory(session)));
}

export function useHomeViewAllFilter(params: {
  workingDir?: string;
  automationGroupKey?: string;
  search?: string;
  viewAllStatus?: string;
  viewAllAgent?: string;
  viewAllActivity?: string;
  viewAllProjects?: string;
  viewAllDevices?: string;
}, tick: number) {
  const status = (params.workingDir || params.automationGroupKey) && params.search !== '1'
    ? params.viewAllStatus : undefined;
  const { viewAllAgent, viewAllActivity, viewAllDevices } = params;
  const projects = params.automationGroupKey ? params.viewAllProjects : undefined;
  return useMemo(() => homeViewAllFilter(status, viewAllAgent, viewAllActivity, tick || Date.now(), projects, viewAllDevices),
    [status, viewAllAgent, viewAllActivity, tick, projects, viewAllDevices]);
}

export function homeViewAllSearchOrigins(origins: ConversationSearchDeviceOrigin[], dir: string | null, devices?: string) {
  if (devices === undefined) return origins;
  const inScope = physicalProjectMatcher(devices);
  return origins.filter(({ deviceId }) => inScope(deviceId, dir)).map(origin => ({ ...origin, physicalOnly: true }));
}

export function useHomeViewAllSearch(search: ReturnType<typeof useConversationSearch>, params?: ViewAllParams) {
  const { setStatusFilter, setAgentFilter, setLastActivityFilter } = search;
  const { viewAllStatus: status = 'all', viewAllAgent: agent = 'all', viewAllActivity: activity = 'all' } = params ?? {};
  useLayoutEffect(() => {
    setStatusFilter(status as ConversationSearchStatusFilter);
    setAgentFilter(agent as ConversationSearchAgentFilter);
    setLastActivityFilter(activity as ConversationSearchLastActivityFilter);
  }, [status, agent, activity, setStatusFilter, setAgentFilter, setLastActivityFilter]);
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
