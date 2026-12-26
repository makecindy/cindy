import { isTeammateOwnInboxTask, taskInboxSection, taskInboxSignalsFromRank, taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import {
  foldPinnedOrderEntry,
  pinnedEntryFromProjectKey,
} from '@cindy/maker-shared/pinned-order-sync';
import {
  type ProjectAliasesByDevice,
} from '@cindy/maker-shared/project-alias-sync';
import { getSessionArchivedActivityAt, getSessionInboxActivityAt } from '@cindy/maker-shared/session-activity';
import { getMobileOfflineInboxIntent } from './offlineInboxIntents';
import { mobileTaskInboxContextSignals } from './teammateWorkspaceTasks';
import type { HomePinnedSort } from './homeDisplaySettings';
import { i18n } from '@/i18n';
import {
  automationGroupKey,
  compareSessionListStrings,
  groupAutomationListItems,
  inboxAutoRuns,
  inboxAutoRunStartedAt,
  belongsInImSidebarGroup,
  isImSidebarSession,
} from '@cindy/maker-shared/session-list';
import { mobilePresentationLocalizer } from '@/i18n/presentationLocalizer';
import {
  compareSessionsByStatusThenActivityDesc,
  type MobileHomePresentation,
  type MobileHomeProjectGroup,
  type MobileHomeSessionLike,
} from './mobileHome';
import { LIVE_TASK_PRIORITY } from '@cindy/maker-shared/live-task-priority';
import {
  activityMsFromIso,
  collectInboxHomePriorityContext,
  EMPTY_HOME_PRIORITY_CONTEXT,
  naturalPriorityRankForId,
  sessionPriorityRank,
  sessionPriorityRecencyMs,
  type HomeListPriorityContext,
  type HomeListSortBy,
} from './homeListPriority';
import {
  moveVisibleProjectOrder,
  normalizeManualProjectOrder,
  reorderVisibleProjectByDropIndex,
  type HomeProjectOrder,
} from './homeProjectOrder';
import {
  createSessionListTranslator,
  localizeRemoteSessionListItem,
  type RemoteSessionListItem,
} from './sessionList';
import type { RemoteSession } from './types';

export type HomeTaskRow =
  | { key: string; kind: 'project'; project: MobileHomeProjectGroup; pinned?: boolean }
  | { key: string; kind: 'dialogue'; project: MobileHomeProjectGroup }
  | { key: string; kind: 'cindy-make'; project: MobileHomeProjectGroup }
  | { key: string; kind: 'automation'; project: MobileHomeProjectGroup }
  | { key: string; kind: 'im'; project: MobileHomeProjectGroup }
  | {
      key: string;
      kind: 'session';
      item: RemoteSessionListItem;
      source: 'chat' | 'pinned' | 'project' | 'search';
      projectLabel?: string;
      sourceLabel?: string;
    };

export type HomeRow = HomeTaskRow;

export type HomeSection<Row extends HomeRow = HomeRow> = {
  data: Row[];
  key: string;
  title: string | null;
  count?: number;
  projectSummary?: string;
};

export const HOME_MAIN_SECTION_KEY = 'main';

export interface HomeSectionOptions {
  groupDevice?: boolean;
  pinnedSort?: HomePinnedSort;
  pinnedOrder?: readonly string[];
  pinnedProjectKeys?: ReadonlySet<string>;
  pinnedProjects?: readonly MobileHomeProjectGroup[];
  syncedPinnedOrder?: readonly string[];
  groupDialogue?: boolean;
  groupAutomation?: boolean;
  automationTitle?: string;
  groupIm?: boolean;
  imTitle?: string;
  groupCindyMake?: boolean;
  sortBy?: HomeListSortBy;
  projectOrder?: HomeProjectOrder;
  manualProjectOrder?: readonly string[];
  priorityContext?: HomeListPriorityContext;
  dialogueTitle?: string;
  sourceLabel?: string;
}

export type HomePinnedEntry =
  | { kind: 'session'; id: string; item: RemoteSessionListItem }
  | { kind: 'project'; id: string; project: MobileHomeProjectGroup };

function pinnedProjectForSection(
  project: MobileHomeProjectGroup,
  options: HomeSectionOptions,
): MobileHomeProjectGroup {
  const unpinnedSessions = project.sessions.filter((item) => !item.session.pinnedAt);
  const sorted = sortSessionItems(unpinnedSessions, options);
  return {
    ...project,
    latestActivityAt: latestActivityAt(sorted) || project.latestActivityAt,
    pendingInteractionCount: sorted.reduce((sum, item) => sum + item.pendingInteractionCount, 0),
    sessionCount: sorted.reduce((sum, item) => sum + (item.automationGroup?.sessionCount ?? 1), 0),
    sessions: sorted,
  };
}

export function orderedPinnedEntries(
  sessions: readonly RemoteSessionListItem[],
  projects: readonly MobileHomeProjectGroup[],
  sort: HomePinnedSort,
  localKeys: readonly string[],
  syncedOrder: readonly string[] = [],
  options: HomeSectionOptions = {},
): HomePinnedEntry[] {
  const entries: HomePinnedEntry[] = [
    ...sessions.map((item) => ({ kind: 'session' as const, id: item.session.id, item })),
    ...projects.map((project) => ({
      kind: 'project' as const,
      id: pinnedEntryFromProjectKey(project.key),
      project: pinnedProjectForSection(project, options),
    })),
  ];
  const syncedRank = new Map<string, number>();
  syncedOrder.forEach((entry, index) => {
    const folded = foldPinnedOrderEntry(entry);
    if (!syncedRank.has(folded)) syncedRank.set(folded, index);
  });
  const localRank = new Map<string, number>();
  localKeys.forEach((key, index) => {
    if (!localRank.has(key)) localRank.set(key, index);
  });
  const hasSyncedOrder = syncedRank.size > 0;
  const rankOf = (entry: HomePinnedEntry): number => {
    const folded = foldPinnedOrderEntry(entry.id);
    const fromSynced = syncedRank.get(folded);
    if (fromSynced !== undefined) return fromSynced;
    if (entry.kind === 'session') {
      const fromLocalFull = localRank.get(pinnedOrderKey(entry.item));
      if (fromLocalFull !== undefined) return hasSyncedOrder ? syncedRank.size + fromLocalFull : fromLocalFull;
      const fromLocalPlain = localRank.get(entry.id);
      if (fromLocalPlain !== undefined) return hasSyncedOrder ? syncedRank.size + fromLocalPlain : fromLocalPlain;
      return hasSyncedOrder ? Number.MAX_SAFE_INTEGER : -1;
    }
    const fromLocalProject = localRank.get(entry.id) ?? localRank.get(folded);
    if (fromLocalProject !== undefined) return hasSyncedOrder ? syncedRank.size + fromLocalProject : fromLocalProject;
    return hasSyncedOrder ? Number.MAX_SAFE_INTEGER : -1;
  };
  const activityMsOf = (entry: HomePinnedEntry): number =>
    entry.kind === 'session'
      ? activityMsFromIso(entry.item.lastActivityAt)
      : activityMsFromIso(entry.project.latestActivityAt);
  const pinnedMsOf = (entry: HomePinnedEntry): number =>
    entry.kind === 'session'
      ? activityMsFromIso(entry.item.session.pinnedAt ?? undefined)
      : activityMsFromIso(entry.project.latestActivityAt);

  return entries.sort((a, b) => {
    const activity = sort === 'activity' ? activityMsOf(b) - activityMsOf(a) : 0;
    return activity || rankOf(a) - rankOf(b) || pinnedMsOf(b) - pinnedMsOf(a) || compareSessionListStrings(a.id, b.id);
  });
}

export function buildPinnedHomeSections(
  pinned: MobileHomePresentation['pinned'],
  pinnedCollapsed: boolean,
  options: Pick<HomeSectionOptions, 'pinnedSort' | 'pinnedOrder' | 'pinnedProjects' | 'syncedPinnedOrder' | 'sortBy' | 'priorityContext'>,
): HomeSection<HomeTaskRow>[] {
  const pinnedProjects = options.pinnedProjects ?? [];
  if (!pinned.length && !pinnedProjects.length) return [];
  const entries = pinnedCollapsed
    ? []
    : orderedPinnedEntries(
        pinned,
        pinnedProjects,
        options.pinnedSort ?? 'manual',
        options.pinnedOrder ?? [],
        options.syncedPinnedOrder ?? [],
        options,
      ).map((entry): HomeTaskRow =>
        entry.kind === 'session'
          ? { item: entry.item, key: `pinned:${entry.item.session.id}`, kind: 'session', source: 'pinned' }
          : { key: `pinned-project:${entry.project.key}`, kind: 'project', project: entry.project, pinned: true },
      );
  return [{
    data: entries,
    key: 'pinned',
    title: i18n.t('session.row.pinnedSection'),
  }];
}

export function buildHomeSections(
  home: MobileHomePresentation,
  groupByProject: boolean,
  pinnedCollapsed: boolean,
  options: HomeSectionOptions = {},
): HomeSection<HomeTaskRow>[] {
  const pinnedProjectKeys = options.pinnedProjectKeys;
  const pinnedProjects = options.pinnedProjects ?? (
    pinnedProjectKeys && pinnedProjectKeys.size > 0
      ? home.projects.filter((project) => project.kind !== 'cindy-make' && pinnedProjectKeys.has(project.key))
      : []
  );
  const unpinnedProjects = pinnedProjectKeys && pinnedProjectKeys.size > 0
    ? home.projects.filter((project) => project.kind === 'cindy-make' || !pinnedProjectKeys.has(project.key))
    : home.projects;
  const regularHome = unpinnedProjects === home.projects ? home : { ...home, projects: unpinnedProjects };
  const sections = buildPinnedHomeSections(home.pinned, pinnedCollapsed, {
    ...options,
    pinnedProjects,
  });
  if (options.groupDevice) {
    const devices = new Map<string, { chats: RemoteSessionListItem[]; projects: MobileHomeProjectGroup[] }>();
    const bucket = (id: string) => {
      let value = devices.get(id);
      if (!value) {
        value = { chats: [], projects: [] };
        devices.set(id, value);
      }
      return value;
    };
    for (const project of regularHome.projects) bucket(project.deviceId ?? '').projects.push(project);
    for (const chat of regularHome.chats) bucket(homeRowDeviceKey(chat)).chats.push(chat);
    const labels = new Map(regularHome.deviceFilters.map(device => [device.deviceId, device.label]));
    const deviceIds = [...new Set([...labels.keys(), ...devices.keys()])]
      .filter((id): id is string => id !== null && devices.has(id));
    const hideDeviceHeading = regularHome.selectedDeviceId !== null || deviceIds.length === 1;
    for (const id of deviceIds) {
      const contents = devices.get(id);
      if (!contents) continue;
      const key = 'device:' + id;
      const title = hideDeviceHeading
        ? null
        : labels.get(id) ?? contents.projects[0]?.deviceName ?? i18n.t('devices.presentation.home.unknownComputer');
      const rows = buildMainRows({ ...regularHome, ...contents }, groupByProject, options).map(row => {
        if (row.kind !== 'dialogue' && row.kind !== 'automation' && row.kind !== 'im') return row;
        const scopedKey = key + ':' + row.key;
        return { ...row, key: scopedKey, project: { ...row.project, key: scopedKey, deviceId: id || null } };
      });
      sections.push({ key, title, data: rows });
    }
  } else {
    const rows = buildMainRows(regularHome, groupByProject, options);
    if (rows.length) sections.push({ key: HOME_MAIN_SECTION_KEY, title: null, data: rows });
  }
  return sections;
}

function pinnedOrderKey(item: RemoteSessionListItem): string {
  return item.session.id + '\0' + (item.session.pinnedAt ?? '');
}

function retainActivePinnedOrder(
  order: readonly string[],
  current: ReadonlyMap<string, string>,
): string[] {
  return order.filter(key => {
    const [taskId] = key.split('\0');
    return !current.has(taskId) || current.get(taskId) === key;
  });
}

export function movePinnedItem(order: readonly string[], visible: readonly RemoteSessionListItem[], id: string, direction: -1 | 1) {
  const current = new Map(visible.map(item => [item.session.id, pinnedOrderKey(item)]));
  const source = current.get(id);
  if (!source) return null;
  return moveVisibleProjectOrder(retainActivePinnedOrder(order, current), [...current.values()], source, direction);
}

export function reorderPinnedItemByDropIndex(
  order: readonly string[],
  visible: readonly RemoteSessionListItem[],
  id: string,
  dropIndex: number,
): string[] | null {
  const current = new Map(visible.map(item => [item.session.id, pinnedOrderKey(item)]));
  const source = current.get(id);
  if (!source) return null;
  return reorderVisibleProjectByDropIndex(retainActivePinnedOrder(order, current), [...current.values()], source, dropIndex);
}

function pinnedEntryLocalKey(entry: HomePinnedEntry): string {
  return entry.kind === 'session' ? pinnedOrderKey(entry.item) : entry.id;
}

export function movePinnedEntry(
  order: readonly string[],
  visible: readonly HomePinnedEntry[],
  id: string,
  direction: -1 | 1,
): { localOrder: string[]; entryIds: string[] } | null {
  const current = new Map(visible.map((entry) => [entry.id, pinnedEntryLocalKey(entry)]));
  const source = current.get(id);
  if (!source) return null;
  const visibleIds = visible.map((entry) => entry.id);
  const nextEntryIds = moveVisibleProjectOrder(visibleIds, visibleIds, id, direction);
  if (!nextEntryIds) return null;
  const localOrder =
    moveVisibleProjectOrder(retainActivePinnedOrder(order, current), [...current.values()], source, direction)
    ?? nextEntryIds.map((entryId) => current.get(entryId) ?? entryId);
  return { localOrder, entryIds: nextEntryIds };
}

export function reorderPinnedEntryByDropIndex(
  order: readonly string[],
  visible: readonly HomePinnedEntry[],
  id: string,
  dropIndex: number,
): { localOrder: string[]; entryIds: string[] } | null {
  const current = new Map(visible.map((entry) => [entry.id, pinnedEntryLocalKey(entry)]));
  const source = current.get(id);
  if (!source) return null;
  const visibleIds = visible.map((entry) => entry.id);
  const nextEntryIds = reorderVisibleProjectByDropIndex(visibleIds, visibleIds, id, dropIndex);
  if (!nextEntryIds) return null;
  const localOrder =
    reorderVisibleProjectByDropIndex(retainActivePinnedOrder(order, current), [...current.values()], source, dropIndex)
    ?? nextEntryIds.map((entryId) => current.get(entryId) ?? entryId);
  return { localOrder, entryIds: nextEntryIds };
}

export function orderedPinnedItems(items: readonly RemoteSessionListItem[], sort: HomePinnedSort, keys: readonly string[]) {
  const rank = new Map(keys.map((key, index) => [key, index]));
  return [...items].sort((a, b) => {
    const activity = sort === 'activity' ? activityMsFromIso(b.lastActivityAt) - activityMsFromIso(a.lastActivityAt) : 0;
    return activity || (rank.get(pinnedOrderKey(a)) ?? -1) - (rank.get(pinnedOrderKey(b)) ?? -1)
      || activityMsFromIso(b.session.pinnedAt ?? undefined) - activityMsFromIso(a.session.pinnedAt ?? undefined);
  });
}

function buildMainRows(home: MobileHomePresentation, groupByProject: boolean, options: HomeSectionOptions) {
  const automationPartitioned = options.groupAutomation ? partitionAutomationItems(home) : null;
  let listHome = automationPartitioned?.home ?? home;
  const automations = automationPartitioned ? mergeAutomationItems(automationPartitioned.automations) : [];
  const imPartitioned = options.groupIm ? partitionImItems(listHome, groupByProject) : null;
  listHome = imPartitioned?.home ?? listHome;
  const imItems = imPartitioned?.im ?? [];
  const rowOptions = automations.length && options.priorityContext
    ? { ...options, priorityContext: withMergedAutomationPriority(options.priorityContext, automations) }
    : options;
  const rows = groupByProject ? buildGroupedHomeRows(listHome, rowOptions) : buildMixedHomeRows(listHome, rowOptions);
  if (automations.length > 0) {
    rows.push(buildAutomationGroupRow(automations, rowOptions));
  }
  if (imItems.length > 0) {
    rows.push(buildImGroupRow(imItems, rowOptions));
  }
  return automationPartitioned || imPartitioned ? sortHomeRows(rows, rowOptions) : rows;
}

export function homeRowBefore(
  sections: HomeSection[],
  sectionKey: string,
  index: number,
): HomeRow | undefined {
  const sectionIndex = sections.findIndex((section) => section.key === sectionKey);
  if (sectionIndex < 0) return undefined;
  if (index > 0) return sections[sectionIndex].data[index - 1];
  for (let i = sectionIndex - 1; i >= 0; i -= 1) {
    const data = sections[i].data;
    if (data.length > 0) return data[data.length - 1];
  }
  return undefined;
}

export function isFolderHomeRow(
  row: HomeRow | undefined,
): row is Extract<HomeRow, { kind: 'project' | 'dialogue' | 'cindy-make' | 'automation' | 'im' }> {
  return !!row && (row.kind === 'project' || row.kind === 'dialogue' || row.kind === 'cindy-make'
    || row.kind === 'automation' || row.kind === 'im');
}

function isAutomationItem(item: RemoteSessionListItem): boolean {
  return automationGroupKey(item) !== null;
}

export function partitionAutomationItems(home: MobileHomePresentation): {
  home: MobileHomePresentation;
  automations: RemoteSessionListItem[];
} {
  const automations: RemoteSessionListItem[] = [];
  const projects = home.projects.flatMap((project) => {
    if (project.kind === 'cindy-make') return [project];
    const sessions = project.sessions.filter((item) => {
      if (!isAutomationItem(item)) return true;
      automations.push(item);
      return false;
    });
    if (sessions.length === project.sessions.length) return [project];
    if (sessions.length === 0) return [];
    return [{
      ...project,
      latestActivityAt: latestActivityAt(sessions),
      pendingInteractionCount: sessions.reduce((sum, item) => sum + item.pendingInteractionCount, 0),
      sessionCount: sessions.reduce((sum, item) => sum + (item.automationGroup?.sessionCount ?? 1), 0),
      sessions,
    }];
  });
  const chats = home.chats.filter((item) => {
    if (!isAutomationItem(item)) return true;
    automations.push(item);
    return false;
  });
  return { home: { ...home, chats, projects }, automations };
}

function homeRowDeviceKey(item: RemoteSessionListItem): string {
  const session = item.session as { canonicalDeviceId?: string | null; deviceLinkDeviceId?: string | null };
  return session.canonicalDeviceId ?? session.deviceLinkDeviceId ?? '';
}

export function mergeAutomationItems(
  items: readonly RemoteSessionListItem[],
  nowMs = Date.now(),
): RemoteSessionListItem[] {
  const buckets = new Map<string, RemoteSessionListItem[]>();
  for (const item of items) {
    const baseKey = item.automationGroup?.baseKey ?? automationGroupKey(item) ?? `session:${item.session.id}`;
    const key = `${homeRowDeviceKey(item)}|${baseKey}`;
    const bucket = buckets.get(key);
    if (bucket) bucket.push(item);
    else buckets.set(key, [item]);
  }
  let translate: ReturnType<typeof createSessionListTranslator> | null = null;
  const merged: RemoteSessionListItem[] = [];
  for (const bucket of buckets.values()) {
    if (bucket.length === 1) {
      merged.push(bucket[0]);
      continue;
    }
    const runs = bucket
      .flatMap((item) => item.automationGroup?.items ?? [item])
      .sort((a, b) => compareSessionsByStatusThenActivityDesc(a.session as MobileHomeSessionLike, b.session as MobileHomeSessionLike));
    const rows = groupAutomationListItems(runs, nowMs, true, homeRowDeviceKey, mobilePresentationLocalizer);
    if (rows.length !== 1 || !rows[0].automationGroup) {
      merged.push(...bucket);
      continue;
    }
    translate ??= createSessionListTranslator();
    merged.push(localizeRemoteSessionListItem(rows[0], nowMs, translate));
  }
  return merged;
}

export function withMergedAutomationPriority(
  ctx: HomeListPriorityContext,
  items: readonly RemoteSessionListItem[],
): HomeListPriorityContext {
  let waiting: Set<string> | null = null;
  let unread: Set<string> | null = null;
  let running: Set<string> | null = null;
  for (const item of items) {
    const members = item.automationGroup?.items;
    if (!members) continue;
    const id = item.session.id;
    const current = naturalPriorityRankForId(id, ctx);
    const best = members.reduce(
      (rank, member) => Math.min(rank, naturalPriorityRankForId(member.session.id, ctx)),
      current,
    );
    if (best >= current) continue;
    if (best === LIVE_TASK_PRIORITY.waiting) {
      (waiting ??= new Set(ctx.waitingSessionIds)).add(id);
    } else if (best === LIVE_TASK_PRIORITY.unread) {
      (unread ??= new Set(ctx.unreadSessionIds)).add(id);
      if (ctx.runningSessionIds.has(id)) (running ??= new Set(ctx.runningSessionIds)).delete(id);
    } else if (best === LIVE_TASK_PRIORITY.running) {
      (running ??= new Set(ctx.runningSessionIds)).add(id);
    }
  }
  if (!waiting && !unread && !running) return ctx;
  return {
    ...ctx,
    runningSessionIds: running ?? ctx.runningSessionIds,
    unreadSessionIds: unread ?? ctx.unreadSessionIds,
    waitingSessionIds: waiting ?? ctx.waitingSessionIds,
  };
}

export function partitionImItems(home: MobileHomePresentation, groupByProject: boolean): {
  home: MobileHomePresentation;
  im: RemoteSessionListItem[];
} {
  const im: RemoteSessionListItem[] = [];
  const projects = home.projects.flatMap((project) => {
    if (project.kind === 'cindy-make') return [project];
    const sessions = project.sessions.filter((item) => {
      if (!belongsInImSidebarGroup(item.session, groupByProject)) return true;
      im.push(item);
      return false;
    });
    if (sessions.length === project.sessions.length) return [project];
    if (sessions.length === 0) return [];
    return [{
      ...project,
      latestActivityAt: latestActivityAt(sessions),
      pendingInteractionCount: sessions.reduce((sum, item) => sum + item.pendingInteractionCount, 0),
      sessionCount: sessions.reduce((sum, item) => sum + (item.automationGroup?.sessionCount ?? 1), 0),
      sessions,
    }];
  });
  const chats = home.chats.filter((item) => {
    if (!isImSidebarSession(item.session)) return true;
    im.push(item);
    return false;
  });
  return { home: { ...home, chats, projects }, im };
}

export function buildImGroupRow(
  items: readonly RemoteSessionListItem[],
  options: HomeSectionOptions = {},
): HomeTaskRow {
  const title = options.imTitle ?? i18n.t('devices.list.menu.imFolder');
  const sessions = sortSessionItems(items, options);
  return {
    key: 'im',
    kind: 'im',
    project: {
      deviceId: null,
      deviceName: '',
      key: 'im',
      latestActivityAt: latestActivityAt(sessions),
      pendingInteractionCount: sessions.reduce((sum, item) => sum + item.pendingInteractionCount, 0),
      sessionCount: sessions.reduce((sum, item) => sum + (item.automationGroup?.sessionCount ?? 1), 0),
      sessions,
      subtitle: '',
      title,
      workingDir: '',
    },
  };
}

export function buildAutomationGroupRow(
  items: readonly RemoteSessionListItem[],
  options: HomeSectionOptions = {},
): HomeTaskRow {
  const title = options.automationTitle ?? i18n.t('devices.list.menu.automationFolder');
  const sessions = sortSessionItems(items, options);
  return {
    key: 'automation',
    kind: 'automation',
    project: {
      deviceId: null,
      deviceName: '',
      key: 'automation',
      latestActivityAt: latestActivityAt(sessions),
      pendingInteractionCount: sessions.reduce((sum, item) => sum + item.pendingInteractionCount, 0),
      sessionCount: sessions.reduce((sum, item) => sum + (item.automationGroup?.sessionCount ?? 1), 0),
      sessions,
      subtitle: '',
      title,
      workingDir: '',
    },
  };
}

export function homeFolderRowsShareRenderData(previous: HomeRow, next: HomeRow): boolean {
  if (Object.is(previous, next)) return true;
  if (!isFolderHomeRow(previous) || !isFolderHomeRow(next)) return false;
  if (previous.kind !== next.kind || previous.key !== next.key) return false;
  if (
    previous.kind === 'project' &&
    next.kind === 'project' &&
    Boolean(previous.pinned) !== Boolean(next.pinned)
  ) {
    return false;
  }
  const a = previous.project;
  const b = next.project;
  return a.deviceId === b.deviceId
    && a.deviceName === b.deviceName
    && a.key === b.key
    && a.latestActivityAt === b.latestActivityAt
    && a.pendingInteractionCount === b.pendingInteractionCount
    && a.sessionCount === b.sessionCount
    && a.subtitle === b.subtitle
    && a.title === b.title
    && a.workingDir === b.workingDir
    && a.sessions.length === b.sessions.length
    && a.sessions.every((item, index) => item === b.sessions[index]);
}

export function homeRowsShareRenderData(previous: HomeRow, next: HomeRow): boolean {
  if (Object.is(previous, next)) return true;
  if (previous.kind === 'session' && next.kind === 'session') {
    return previous.key === next.key
      && previous.source === next.source
      && previous.sourceLabel === next.sourceLabel
      && previous.projectLabel === next.projectLabel
      && previous.item === next.item;
  }
  return homeFolderRowsShareRenderData(previous, next);
}

export function buildProjectHomeRows(
  home: MobileHomePresentation,
  options: HomeSectionOptions = {},
): HomeTaskRow[] {
  return home.projects.map((project) => ({
    key: project.key,
    kind: project.kind === 'cindy-make' ? 'cindy-make' as const : 'project' as const,
    project: withSortedProjectSessions(project, options),
  }));
}

export function buildDialogueHomeRows(
  home: MobileHomePresentation,
  options: HomeSectionOptions = {},
): HomeTaskRow[] {
  const sourceLabel = options.sourceLabel;
  const items = sortSessionItems(home.chats, options);
  return items.map((item) => ({
    item,
    key: `chat:${item.automationGroup?.key ?? item.session.id}`,
    kind: 'session' as const,
    source: 'chat' as const,
    sourceLabel,
  }));
}

export function buildDialogueGroupRow(
  home: MobileHomePresentation,
  options: HomeSectionOptions = {},
): HomeTaskRow | null {
  if (home.chats.length === 0) return null;
  const title = options.dialogueTitle ?? i18n.t('devices.list.menu.dialogueFolder');
  const sessions = sortSessionItems(home.chats, options);
  return {
    key: 'dialogue',
    kind: 'dialogue',
    project: {
      deviceId: null,
      deviceName: '',
      key: 'dialogue',
      latestActivityAt: latestActivityAt(sessions),
      pendingInteractionCount: sessions.reduce((sum, item) => sum + item.pendingInteractionCount, 0),
      sessionCount: sessions.length,
      sessions,
      subtitle: '',
      title,
      workingDir: '',
    },
  };
}

export function buildMixedHomeRows(
  home: MobileHomePresentation,
  options: HomeSectionOptions = {},
): HomeTaskRow[] {
  const rows: HomeTaskRow[] = home.projects.flatMap((project): HomeTaskRow[] => {
    if (project.kind === 'cindy-make' && options.groupCindyMake !== false) {
      return [{ key: project.key, kind: 'cindy-make', project: withSortedProjectSessions(project, options) }];
    }
    return sortSessionItems(project.sessions, options).map((item) => ({
      item,
      key: `project:${project.key}:${item.automationGroup?.key ?? item.session.id}`,
      kind: 'session' as const,
      source: 'project' as const,
      projectLabel: project.title,
    }));
  });
  if (options.groupDialogue) {
    const folder = buildDialogueGroupRow(home, options);
    if (folder) rows.push(folder);
  } else {
    rows.push(...buildDialogueHomeRows(home, options));
  }
  return sortHomeRows(rows, options);
}

export function buildGroupedHomeRows(
  home: MobileHomePresentation,
  options: HomeSectionOptions = {},
): HomeTaskRow[] {
  const rows: HomeTaskRow[] = [...buildProjectHomeRows(home, options)];
  if (options.groupDialogue) {
    const folder = buildDialogueGroupRow(home, options);
    if (folder) rows.push(folder);
  } else {
    rows.push(...buildDialogueHomeRows(home, options));
  }
  return sortHomeRows(rows, options);
}

function withSortedProjectSessions(
  project: MobileHomeProjectGroup,
  options: HomeSectionOptions,
): MobileHomeProjectGroup {
  const sessions = sortSessionItems(project.sessions, options);
  return {
    ...project,
    latestActivityAt: latestActivityAt(sessions) || project.latestActivityAt,
    sessions,
  };
}

function sortSessionItems(
  items: readonly RemoteSessionListItem[],
  options: HomeSectionOptions,
): RemoteSessionListItem[] {
  const ctx = options.priorityContext ?? EMPTY_HOME_PRIORITY_CONTEXT;
  if (options.sortBy === 'priority') {
    return items.map(item => ({
      item,
      rank: sessionPriorityRank(item.session.id, ctx),
      recency: sessionPriorityRecencyMs(item.session.id, activityMsFromIso(item.lastActivityAt), ctx),
    })).sort((a, b) => a.rank - b.rank || b.recency - a.recency
      || compareSessionListStrings(a.item.session.id, b.item.session.id)).map(entry => entry.item);
  }
  if (options.sortBy === 'created') {
    return sortByNewest(items, sessionCreatedMs, item => item.session.id);
  }
  return items.slice().sort((a, b) =>
    compareSessionListStrings(b.lastActivityAt, a.lastActivityAt) || compareSessionListStrings(a.session.id, b.session.id));
}

function sortHomeRows(rows: HomeTaskRow[], options: HomeSectionOptions): HomeTaskRow[] {
  if (options.projectOrder === 'custom') {
    const projects = rows.filter((row): row is Extract<HomeTaskRow, { kind: 'project' }> => row.kind === 'project');
    const rest = rows.filter((row) => row.kind !== 'project');
    const order = normalizeManualProjectOrder(
      options.manualProjectOrder ?? [],
      projects.map((row) => row.project.key),
    );
    const rank = new Map(order.map((key, index) => [key, index]));
    projects.sort((a, b) =>
      (rank.get(a.project.key) ?? Number.MAX_SAFE_INTEGER)
      - (rank.get(b.project.key) ?? Number.MAX_SAFE_INTEGER)
      || compareSessionListStrings(a.key, b.key));
    return [...projects, ...sortHomeRowsByTaskSort(rest, options)];
  }
  return sortHomeRowsByTaskSort(rows, options);
}

function sortHomeRowsByTaskSort(rows: HomeTaskRow[], options: HomeSectionOptions): HomeTaskRow[] {
  const ctx = options.priorityContext ?? EMPTY_HOME_PRIORITY_CONTEXT;
  if (options.sortBy === 'priority') {
    return rows.map(row => ({
      row, rank: homeRowPriorityRank(row, ctx), recency: homeRowPriorityRecencyMs(row, ctx),
    })).sort((a, b) => a.rank - b.rank || b.recency - a.recency
      || compareSessionListStrings(a.row.key, b.row.key)).map(entry => entry.row);
  }
  if (options.sortBy === 'created') {
    return sortByNewest(rows, homeRowCreatedMs, row => row.key);
  }
  return rows.slice().sort(compareHomeRowsByActivityDesc);
}

function sortByNewest<T>(items: readonly T[], timestamp: (item: T) => number, key: (item: T) => string): T[] {
  if (items.length < 2) return items.slice();
  return items.map(item => ({ item, time: timestamp(item) }))
    .sort((a, b) => b.time - a.time || compareSessionListStrings(key(a.item), key(b.item)))
    .map(entry => entry.item);
}

function homeRowCreatedMs(row: HomeTaskRow): number {
  let max = 0;
  for (const item of homeRowSessionItems(row)) {
    const ms = sessionCreatedMs(item);
    if (ms > max) max = ms;
  }
  return max;
}

function sessionCreatedMs(item: RemoteSessionListItem): number {
  let max = activityMsFromIso(item.session.createdAt);
  for (const run of item.automationGroup?.items ?? []) {
    const ms = activityMsFromIso(run.session.createdAt);
    if (ms > max) max = ms;
  }
  return max;
}

function compareHomeRowsByActivityDesc(a: HomeTaskRow, b: HomeTaskRow): number {
  return compareSessionListStrings(homeRowActivity(b), homeRowActivity(a)) || compareSessionListStrings(a.key, b.key);
}

function homeRowActivity(row: HomeTaskRow): string {
  return row.kind === 'session' ? row.item.lastActivityAt : row.project.latestActivityAt;
}

function homeRowSessionItems(row: HomeTaskRow): readonly RemoteSessionListItem[] {
  return row.kind === 'session' ? [row.item] : row.project.sessions;
}

function homeRowPriorityRank(row: HomeTaskRow, ctx: HomeListPriorityContext): number {
  let min = Number.POSITIVE_INFINITY;
  for (const item of homeRowSessionItems(row)) {
    const rank = sessionPriorityRank(item.session.id, ctx);
    if (rank < min) min = rank;
    if (min === 0) break;
  }
  return Number.isFinite(min) ? min : 3;
}

function homeRowPriorityRecencyMs(row: HomeTaskRow, ctx: HomeListPriorityContext): number {
  let max = 0;
  for (const item of homeRowSessionItems(row)) {
    const ms = sessionPriorityRecencyMs(
      item.session.id,
      activityMsFromIso(item.lastActivityAt),
      ctx,
    );
    if (ms > max) max = ms;
  }
  return max;
}

function latestActivityAt(items: readonly RemoteSessionListItem[]): string {
  return items.reduce((latest, item) => (
    item.lastActivityAt > latest ? item.lastActivityAt : latest
  ), '');
}


function snoozeLabel(until: number, pendingSync = false): string {
  const base = Number.isFinite(until) ? new Date(until).toLocaleString(i18n.language) : i18n.t('devices.list.menu.inbox.indefinite');
  return pendingSync ? `${base} · ${i18n.t('devices.list.menu.inbox.pendingSync')}` : base;
}

function workingProjectSummary(rows: readonly HomeRow[]): string | undefined {
  const names = new Set<string>();
  for (const row of rows) {
    if (row.kind !== 'session' || row.source !== 'project') continue;
    const name = row.projectLabel?.trim();
    if (!name || names.has(name)) continue;
    if (names.size === 3) return [...names].join(' · ') + '…';
    names.add(name);
  }
  return names.size ? [...names].join(' · ') : undefined;
}

export function buildInboxHomeSections(
  home: MobileHomePresentation,
  collapsed: ReadonlySet<string>,
  priorityContext: HomeListPriorityContext,
  nowMs: number,
  extraFollowingSessionKeys?: ReadonlySet<string>,
  projectAliases?: ProjectAliasesByDevice,
  inboxCompletePreviewIds?: ReadonlySet<string>,
): HomeSection[] {
  const original = buildHomeSections(home, false, true, {
    groupDialogue: false, groupCindyMake: false, sortBy: 'priority', priorityContext,
  });
  const sections: HomeSection[] = [];
  const groups = new Map<string, HomeRow[]>(['inbox', 'working', 'snoozed', 'archived'].map(key => [key, []]));
  const items = original.flatMap(section => section.data)
    .flatMap(row => row.kind === 'session' ? [row.item] : []);
  const ctx = collectInboxHomePriorityContext(items, priorityContext.runningSessionIds, {
    heldPriorityRanks: new Map(priorityContext.heldPriorityRanks),
    recentlyViewedAtMs: new Map(priorityContext.recentlyViewedAtMs),
  }, priorityContext.offlineSignals);
  for (const section of original) {
    if (section.key === 'pinned') continue;
    for (const row of section.data) {
      if (row.kind !== 'session') continue;
      for (const item of row.item.automationGroup?.items ?? [row.item]) {
        const task = item.session;
        const group = taskInboxSection(task, {
          ...taskInboxSignalsFromRank(sessionPriorityRank(task.id, ctx), naturalPriorityRankForId(task.id, ctx)),
          ...mobileTaskInboxContextSignals(task as RemoteSession, item.scheduleInfo?.hasActiveFollowUp, {
            projectAliases, orcaLeadFollowingKeys: extraFollowingSessionKeys,
          }),
          teammate: isTeammateOwnInboxTask(task as RemoteSession),
          turnInboxPolicy: item.liveActivity?.turnInboxPolicy
            ?? priorityContext.offlineSignals?.get(task.id)?.turnInboxPolicy,
          autoRuns: inboxAutoRuns(item.scheduleInfo),
          autoRunStartedAtMs: inboxAutoRunStartedAt(
            item.scheduleInfo, item.liveActivity, priorityContext.offlineSignals?.get(task.id),
          ),
        }, nowMs);
        if (!group) continue;
        if (group === 'inbox' && inboxCompletePreviewIds?.has(task.id)) continue;
        const offlineIntent = getMobileOfflineInboxIntent(
          (task as RemoteSession).canonicalDeviceId ?? task.deviceLinkDeviceId,
          task.id,
        );
        const sourceLabel =
          group === 'snoozed'
            ? snoozeLabel(taskSnoozeUntil(task), offlineIntent?.kind === 'snooze')
            : group === 'archived' && offlineIntent?.kind === 'complete'
              ? i18n.t('devices.list.menu.inbox.pendingArchiveSync')
              : row.sourceLabel;
        const displayActivityAt = group === 'archived'
          ? (getSessionArchivedActivityAt(task) ?? item.lastActivityAt)
          : (getSessionInboxActivityAt(task) ?? item.lastActivityAt);
        const rowItem = displayActivityAt !== item.lastActivityAt
          ? { ...item, lastActivityAt: displayActivityAt }
          : item;
        groups.get(group)!.push({ ...row, key: `inbox:${task.deviceLinkDeviceId ?? ''}:${task.id}`, item: rowItem,
          sourceLabel });
      }
    }
  }
  for (const [group, data] of groups) {
    data.sort((a, b) => a.kind === 'session' && b.kind === 'session'
      ? group === 'snoozed'
        ? taskSnoozeUntil(a.item.session) - taskSnoozeUntil(b.item.session)
        : activityMsFromIso(b.item.lastActivityAt) - activityMsFromIso(a.item.lastActivityAt)
          || compareSessionListStrings(a.item.session.id, b.item.session.id)
      : 0);
    const key = `inbox-${group}`;
    sections.push({ key, title: i18n.t(`devices.list.menu.inbox.${group}`), count: data.length,
      projectSummary: group === 'working' ? workingProjectSummary(data) : undefined,
      data: collapsed.has(key) ? [] : data });
  }
  return sections;
}
