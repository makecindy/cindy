import { isSharedTaskPeer } from '@cindy/device-link';
import { matchesPluginSessionSource } from '@cindy/maker-shared/mcp-apps';
import { mobileHomeSessionProjectKey } from '@cindy/maker-shared/mobile-home';
import { getSessionListActivityAt, isSessionRightStatusWaitingOrError } from '@cindy/maker-shared/session-activity';
import {
  groupAutomationListItems,
  isAutomationHiddenSidebarSession,
  isGroupChatSidebarSession,
  isImSidebarSession,
} from '@cindy/maker-shared/session-list';
import { mobilePresentationLocalizer } from '@/i18n/presentationLocalizer';
import {
  DAY_MS,
  HOME_DIALOGUE_FILTER_KEY,
  isTaskCreatedSession,
  LAST_ACTIVITY_DAYS,
  matchesVendorFilter,
  projectFilterIncludes,
  type HomeContentFilters,
} from './homeDisplaySettings';
import { activityMsFromIso } from './homeListPriority';
import type { MobileHomePresentation } from './mobileHome';
import {
  createSessionListTranslator,
  localizeRemoteSessionListItem,
  type RemoteSessionListItem,
  type RemoteSessionLiveActivity,
} from './sessionList';
import { resolveMobileSessionRightStatus } from './sessionRightStatus';
import { isSharedHomeSession } from './sharedHomeGroup';
import type { RemoteSession } from './types';

type HomeTaskFilterRow = Pick<RemoteSessionListItem, 'session' | 'lastActivityAt'>
  & Partial<Pick<RemoteSessionListItem, 'liveActivity' | 'pendingInteractionCount' | 'scheduleInfo'>>;

function isTaskCreatedRowWaitingOrError(row: HomeTaskFilterRow): boolean {
  return isSessionRightStatusWaitingOrError(resolveMobileSessionRightStatus({
    interruption: row.session,
    livePhase: row.liveActivity?.phase,
    liveAttention: row.liveActivity?.attention === true,
    pendingInteractionCount: row.pendingInteractionCount ?? 0,
    running: row.liveActivity?.phase === 'running' || row.scheduleInfo?.running === true,
    scheduleUnreadCount: row.scheduleInfo?.unreadCount ?? 0,
    scheduleHasUnreadFailedRun: row.scheduleInfo?.hasUnreadFailedRun,
  }));
}

export function createHomeTaskContentPredicate(filters: HomeContentFilters, nowMs: number) {
  const cutoff = filters.lastActivity === 'all'
    ? null
    : nowMs - LAST_ACTIVITY_DAYS[filters.lastActivity] * DAY_MS;
  return (
    row: HomeTaskFilterRow,
    teammateKey: () => string | undefined,
    isGroupAssistant?: () => boolean,
    isGroupChatDerived?: () => boolean,
  ) => {
    const { session, lastActivityAt } = row;
    if (filters.hideAutomations && isAutomationHiddenSidebarSession(session)) return false;
    if (filters.hideIm && isImSidebarSession(session)) return false;
    if (filters.hideTaskCreated && isTaskCreatedSession(session)
      && !isTaskCreatedRowWaitingOrError(row) && !filters.wasWaitingBeforeOffline?.(session.id)) return false;
    if (filters.hideGroupChat && !isSharedTaskPeer(session.deviceLinkDeviceId)
      && (isGroupChatSidebarSession(session) || isGroupAssistant?.() || isGroupChatDerived?.())) return false;
    if (filters.teammates === 'none') {
      if (!isSharedTaskPeer(session.deviceLinkDeviceId)
        && (teammateKey() || session.createdBySession?.groupId || isGroupAssistant?.())) return false;
    } else if (filters.teammates && filters.teammates !== 'all'
      && !filters.teammates.includes(teammateKey() ?? '')) return false;
    if (!matchesPluginSessionSource(session, filters.plugins)) return false;
    if (!matchesVendorFilter(session, filters.vendor)) return false;
    return cutoff === null || activityMsFromIso(lastActivityAt) >= cutoff;
  };
}

export function createHomeContentFilter(
  filters: HomeContentFilters,
  nowMs: number,
): ((item: RemoteSessionListItem) => RemoteSessionListItem | null) | null {
  if (
    !filters.hideAutomations
    && !filters.hideIm
    && !filters.hideTaskCreated
    && !filters.hideGroupChat
    && (filters.vendor === 'all' || filters.vendor.length === 0)
    && filters.lastActivity === 'all'
    && (!filters.teammates || filters.teammates === 'all')
    && (!filters.plugins || filters.plugins === 'all')
  ) return null;
  const matches = createHomeTaskContentPredicate(filters, nowMs);
  const keep = (item: RemoteSessionListItem) => matches(
    item,
    () => filters.teammateKey?.(item),
    () => filters.isGroupAssistantSession?.(item) === true,
    () => filters.isGroupChatDerivedSession?.(item) === true,
  );
  let translate: ReturnType<typeof createSessionListTranslator> | null = null;
  return (item) => {
    const group = item.automationGroup;
    if (!group) return keep(item) ? item : null;
    const runs = group.items.filter(keep);
    if (runs.length === group.items.length) return item;
    if (runs.length === 0) return null;
    if (runs.length === 1) return runs[0];
    const regroupedRows = groupAutomationListItems(runs, nowMs, true, undefined, mobilePresentationLocalizer);
    const regrouped = regroupedRows.length === 1 ? regroupedRows[0] : undefined;
    if (!regrouped?.automationGroup) return item;
    translate ??= createSessionListTranslator();
    return {
      ...localizeRemoteSessionListItem(regrouped, nowMs, translate),
      automationGroup: { ...regrouped.automationGroup, key: group.key, baseKey: group.baseKey },
    };
  };
}

function filterItems(
  items: readonly RemoteSessionListItem[],
  filter: (item: RemoteSessionListItem) => RemoteSessionListItem | null,
): RemoteSessionListItem[] {
  const next: RemoteSessionListItem[] = [];
  for (const item of items) {
    const kept = filter(item);
    if (kept) next.push(kept);
  }
  return next;
}

export function applyHomeContentFilters(
  home: MobileHomePresentation,
  filters: HomeContentFilters,
  nowMs: number,
): MobileHomePresentation {
  const filter = createHomeContentFilter(filters, nowMs);
  if (!filter && filters.projects === 'all') return home;
  const narrow = (items: readonly RemoteSessionListItem[]) => (filter ? filterItems(items, filter) : [...items]);
  const projects = home.projects.flatMap((project) => {
    if (!projectFilterIncludes(filters.projects, project.key)) return [];
    const sessions = narrow(project.sessions);
    if (sessions.length === 0) return [];
    const unchanged = sessions.length === project.sessions.length
      && sessions.every((item, index) => item === project.sessions[index]);
    const sessionCount = sessions.reduce((sum, item) => sum + (item.automationGroup?.sessionCount ?? 1), 0);
    return [unchanged ? project : { ...project, sessionCount, sessions }];
  });
  return {
    ...home,
    chats: projectFilterIncludes(filters.projects, HOME_DIALOGUE_FILTER_KEY) ? narrow(home.chats) : [],
    pinned: home.pinned,
    projects,
  };
}

export function filterSharedHomeRows<Row extends { item?: RemoteSessionListItem }>(
  rows: readonly Row[],
  filters: HomeContentFilters,
  nowMs: number,
): readonly Row[] {
  const filter = createHomeContentFilter(filters, nowMs);
  if (!filter) return rows;
  return rows.flatMap((row) => {
    if (!row.item) return Array.isArray(filters.teammates) ? [] : [row];
    const item = filter(row.item);
    if (!item) return [];
    return [item === row.item ? row : { ...row, item }];
  });
}

export function createOrcaLeadHomeVisibilityPredicate(options: {
  selectedDeviceId: string | null;
  filters: HomeContentFilters;
  nowMs: number;
  ownedSharedSessions?: ReadonlySet<string>;
  teammateKey?: (session: RemoteSession) => string | undefined;
  isGroupAssistantSession?: (session: RemoteSession) => boolean;
  isGroupChatDerivedSession?: (session: RemoteSession) => boolean;
  readLiveActivity?: (session: RemoteSession) => RemoteSessionLiveActivity | null | undefined;
  readPendingInteractionCount?: (session: RemoteSession) => number;
  readScheduleInfo?: (session: RemoteSession) => RemoteSessionListItem['scheduleInfo'] | undefined;
}): (session: RemoteSession) => boolean {
  const matchesContent = createHomeTaskContentPredicate(options.filters, options.nowMs);
  return (session) => {
    const device = session.canonicalDeviceId ?? session.deviceLinkDeviceId;
    if (options.selectedDeviceId && !isSharedTaskPeer(options.selectedDeviceId) && options.selectedDeviceId !== device) {
      return false;
    }
    const shared = isSharedHomeSession(session, options.ownedSharedSessions);
    if (session.pinnedAt && !shared) return true;
    if (!shared && !projectFilterIncludes(
      options.filters.projects,
      mobileHomeSessionProjectKey(session) ?? HOME_DIALOGUE_FILTER_KEY,
    )) {
      return false;
    }
    return matchesContent(
      {
        session,
        lastActivityAt: getSessionListActivityAt(session) ?? session.createdAt,
        liveActivity: options.readLiveActivity?.(session) ?? null,
        pendingInteractionCount: options.readPendingInteractionCount?.(session) ?? 0,
        scheduleInfo: options.readScheduleInfo?.(session) ?? null,
      },
      () => options.teammateKey?.(session),
      () => options.isGroupAssistantSession?.(session) === true,
      () => options.isGroupChatDerivedSession?.(session) === true,
    );
  };
}
