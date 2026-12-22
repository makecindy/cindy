import { getSessionListActivityAt } from './sessionActivity.js';
import {
  compareSessionListStrings,
  groupAutomationListItems,
  remoteSessionDisplayTitle,
  sessionRowMessagePreview,
  toRemoteSessionListItem,
  type RemoteSessionLiveActivity,
  type RemoteSessionListItem,
  type RemoteSessionListSessionLike,
  type RemoteSessionScheduleInfo,
  type RemoteSessionStatusFilter,
} from './sessionList.js';
import type { PresentationLocalizer } from './presentationLocalization.js';
import { stripTrailingPathSeparators } from './pathText.js';
import { normalizeProjectOrderPath } from './projectOrderSync.js';
import { collapseWorktreeDirForGrouping, sessionTaskProjectDirectory } from './worktreePaths.js';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from './cindyMakeFeature.js';
import { resolveProjectAliasForSessions, type ProjectAliasDisplayIndex } from './projectAliasSync.js';
export { remoteProjectAlias, remoteProjectAliasKey, parseHostProjectAliases,
  PROJECT_ALIASES_LIST_CHANNEL, PROJECT_ALIASES_CHANGED_CHANNEL } from './projectAliases.js';
export type { RemoteProjectAliasIndex } from './projectAliases.js';

export const MOBILE_HOME_ALL_DEVICES = 'all';

export interface MobileHomeDeviceLike {
  canOpen?: boolean;
  deviceId: string;
  name: string;
  state?: string;
  statusDetail?: string;
  statusLabel?: string;
}

export interface MobileHomeSessionLike extends RemoteSessionListSessionLike {
  deviceLinkDeviceId?: string | null;
  deviceLinkDeviceName?: string | null;
  canonicalDeviceId?: string | null;
}

export interface MobileHomeDeviceFilterItem {
  available: boolean;
  deviceId: string | null;
  id: string;
  label: string;
  selected: boolean;
  sessionCount: number;
  state: string;
  statusLabel: string;
  waitingCount: number;
}

export function canBrowseMobileHomeDevice(item: MobileHomeDeviceFilterItem): boolean {
  return item.available || (item.sessionCount > 0 && (item.state === 'offline' || item.state === 'unknown'));
}

export interface MobileHomeProjectGroup {
  kind?: 'cindy-make';
  deviceId: string | null;
  deviceName: string;
  key: string;
  latestActivityAt: string;
  pendingInteractionCount: number;
  sessionCount: number;
  sessions: RemoteSessionListItem[];
  subtitle: string;
  title: string;
  workingDir: string;
}

export interface MobileHomeOverview {
  all: number;
  chats: number;
  devices: number;
  pinned: number;
  projects: number;
  waiting: number;
}

export type MobileHomeEmptyKind = 'search' | 'noDevice' | 'waiting' | 'automation' | 'archived' | 'noSession';

export type MobileHomeNoDeviceReason = 'firstRun' | 'accessRevoked' | 'remoteDisabled' | 'offline';

export interface MobileHomeNoDeviceContext {
  reason: MobileHomeNoDeviceReason;
  devices: Array<{ deviceId: string; name: string; statusDetail: string }>;
}

export interface MobileHomePresentation {
  chats: RemoteSessionListItem[];
  deviceFilters: MobileHomeDeviceFilterItem[];
  emptyCopy: string;
  emptyKind: MobileHomeEmptyKind;
  emptyNoDevice: MobileHomeNoDeviceContext | null;
  emptyTitle: string;
  overview: MobileHomeOverview;
  pinned: RemoteSessionListItem[];
  primaryDevice: MobileHomeDeviceFilterItem | null;
  projects: MobileHomeProjectGroup[];
  selectedDeviceId: string | null;
}

export function mobileHomeSessionItems(home: MobileHomePresentation): RemoteSessionListItem[] {
  const grouped = [...home.chats, ...home.projects.flatMap(project => project.sessions)];
  return home.pinned.length ? [...home.pinned, ...grouped.filter(item => !item.session.pinnedAt)] : grouped;
}

export interface MobileHomeOptions {
  inboxMode?: boolean;
  projectAliases?: ProjectAliasDisplayIndex;
  devices?: readonly MobileHomeDeviceLike[];
  messagePreviewIndex?: ReadonlyMap<string, string>;
  liveActivityIndex?: ReadonlyMap<string, RemoteSessionLiveActivity>;
  now?: number;
  pendingInteractionIndex?: ReadonlyMap<string, number>;
  scheduleIndex?: ReadonlyMap<string, RemoteSessionScheduleInfo>;
  searchQuery?: string;
  sessionFilter?: (session: MobileHomeSessionLike) => boolean;
  selectedDeviceId?: string | null;
  sessions: readonly MobileHomeSessionLike[];
  statusFilter?: RemoteSessionStatusFilter;
  unnamedLabel?: string;
  localizer?: PresentationLocalizer;
}

function selectMobileHomeSessions({
  devices = [], liveActivityIndex, messagePreviewIndex, pendingInteractionIndex, projectAliases, scheduleIndex,
  searchQuery = '', selectedDeviceId = null, sessions, sessionFilter, statusFilter = 'active', unnamedLabel,
}: MobileHomeOptions) {
  const visibleSessions = CINDY_MAKE_ENABLED
    ? sessions
    : sessions.filter((session) => !isCindyMakeSource(session.source));
  const knownDeviceIdSet = new Set<string>();
  for (const device of devices) {
    const id = device.deviceId.trim();
    if (id) knownDeviceIdSet.add(id);
  }
  const staleIdentities: Array<{ deviceId?: string | null; name?: string | null }> = [];
  for (const session of visibleSessions) {
    const rawId = session.deviceLinkDeviceId?.trim();
    if (rawId && !knownDeviceIdSet.has(rawId)) {
      staleIdentities.push({ deviceId: session.deviceLinkDeviceId, name: session.deviceLinkDeviceName });
    }
  }
  const deviceIdentity = buildDeviceIdentity(devices, staleIdentities);
  let allCanonical = true;
  for (const session of visibleSessions) {
    if (resolveCanonicalDeviceId(session.deviceLinkDeviceId, session.deviceLinkDeviceName, deviceIdentity) !== session.canonicalDeviceId) {
      allCanonical = false;
      break;
    }
  }
  const normalizedSessions = allCanonical
    ? visibleSessions
    : visibleSessions.map((session) => canonicalizeSessionDevice(session, deviceIdentity));
  const deviceFilters = buildDeviceFilters(devices, normalizedSessions, pendingInteractionIndex, selectedDeviceId);
  const normalizedSelectedDeviceId = normalizeSelectedDeviceId(deviceFilters, selectedDeviceId);
  const query = normalizeSearchQuery(searchQuery);
  const matched: Array<{ session: MobileHomeSessionLike; statusRank: number; activityTime: string }> = [];
  for (let i = 0; i < normalizedSessions.length; i++) {
    const session = normalizedSessions[i]!;
    if (!matchesSelectedDevice(session, normalizedSelectedDeviceId)) continue;
    if (sessionFilter && !sessionFilter(visibleSessions[i]!)) continue;
    if (!matchesStatusFilter(session, statusFilter, pendingInteractionIndex, scheduleIndex)) continue;
    if (query && !matchesSearchQuery(
      session,
      query,
      messagePreviewIndex,
      liveActivityIndex,
      pendingInteractionIndex,
      scheduleIndex,
      unnamedLabel,
      projectAliases,
    )) continue;
    matched.push({
      session,
      statusRank: sessionStatusRank(session.status),
      activityTime: lastActivityTime(session),
    });
  }
  matched.sort((a, b) => {
    const statusDiff = a.statusRank - b.statusRank;
    if (statusDiff !== 0) return statusDiff;
    return compareSessionListStrings(b.activityTime, a.activityTime);
  });
  return { matched, normalizedSessions, deviceFilters, normalizedSelectedDeviceId };
}

export type MobileHomeFilterOptions = Pick<MobileHomeOptions,
  'devices' | 'inboxMode' | 'projectAliases' | 'selectedDeviceId' | 'sessions'>;

export function buildMobileHomeFilterIndex(options: MobileHomeFilterOptions) {
  const { matched, normalizedSessions } = selectMobileHomeSessions({ ...options, statusFilter: 'all' });
  let dialogueCount = 0;
  const projectItems = [];
  for (const { session, activityTime } of matched) {
    if (session.pinnedAt && !options.inboxMode) continue;
    if (isDialogueSession(session)) dialogueCount++;
    else projectItems.push({ session, lastActivityAt: activityTime, pendingInteractionCount: 0 });
  }
  const projects = buildProjectGroups(projectItems, options.devices ?? [], normalizedSessions, options.projectAliases);
  return { dialogueCount, projects, sessions: matched.map(item => item.session) };
}

export function buildMobileHomePresentation(options: MobileHomeOptions): MobileHomePresentation {
  const {
    inboxMode = false, projectAliases, devices = [], messagePreviewIndex, liveActivityIndex, now = Date.now(),
    pendingInteractionIndex, scheduleIndex, searchQuery = '', statusFilter = 'active', unnamedLabel, localizer,
  } = options;
  const { matched, normalizedSessions, deviceFilters, normalizedSelectedDeviceId } = selectMobileHomeSessions(options);
  const items = matched.map(({ session }) => toRemoteSessionListItem(
    session,
    now,
    scheduleIndex,
    pendingInteractionIndex?.get(session.id) ?? 0,
    messagePreviewIndex?.get(session.id) ?? sessionRowMessagePreview(session),
    liveActivityIndex?.get(session.id) ?? null,
    unnamedLabel,
    localizer,
  ));
  const pinned = items.filter((item) => !!item.session.pinnedAt);
  const groupedItems = inboxMode ? items : items.filter((item) => !item.session.pinnedAt);
  const chats = groupAutomationListItems(
    groupedItems.filter((item) => isDialogueSession(item.session)),
    now,
    !inboxMode,
    (item) => sessionDeviceKey(item.session as MobileHomeSessionLike),
    localizer,
  );
  const projects = buildProjectGroups(
    groupAutomationListItems(
      groupedItems.filter((item) => !isDialogueSession(item.session)),
      now,
      !inboxMode,
      (item) => projectGroupKey(item.session),
      localizer,
    ),
    devices,
    normalizedSessions,
    projectAliases,
  );
  const overview = summarizeHomeOverview(normalizedSessions, projects, pendingInteractionIndex, normalizedSelectedDeviceId);
  const primaryDevice = pickPrimaryDevice(deviceFilters, normalizedSelectedDeviceId);
  const empty = mobileHomeEmptyState({
    deviceCount: deviceFilters.filter((item) => item.deviceId && item.available).length,
    devices,
    searchQuery,
    statusFilter,
  });

  return {
    chats,
    deviceFilters: markSelectedFilter(deviceFilters, normalizedSelectedDeviceId),
    emptyCopy: empty.copy,
    emptyKind: empty.kind,
    emptyNoDevice: empty.noDevice,
    emptyTitle: empty.title,
    overview,
    pinned,
    primaryDevice,
    projects,
    selectedDeviceId: normalizedSelectedDeviceId,
  };
}

function buildDeviceFilters(
  devices: readonly MobileHomeDeviceLike[],
  sessions: readonly MobileHomeSessionLike[],
  pendingInteractionIndex: ReadonlyMap<string, number> | undefined,
  selectedDeviceId: string | null,
): MobileHomeDeviceFilterItem[] {
  const deviceById = new Map<string, MobileHomeDeviceLike>();
  for (const device of devices) deviceById.set(device.deviceId, device);
  const statsByDevice = new Map<string, { sessionCount: number; waitingCount: number }>();
  for (const session of sessions) {
    const deviceId = sessionDeviceKey(session);
    if (!deviceId || session.status === 'deleted') continue;
    const stats = statsByDevice.get(deviceId) ?? { sessionCount: 0, waitingCount: 0 };
    stats.sessionCount += 1;
    if ((pendingInteractionIndex?.get(session.id) ?? 0) > 0) stats.waitingCount += 1;
    statsByDevice.set(deviceId, stats);
  }

  const allWaitingCount = [...statsByDevice.values()].reduce((sum, item) => sum + item.waitingCount, 0);
  const filters: MobileHomeDeviceFilterItem[] = [{
    available: true,
    deviceId: null,
    id: MOBILE_HOME_ALL_DEVICES,
    label: 'All',
    selected: selectedDeviceId === null || selectedDeviceId === MOBILE_HOME_ALL_DEVICES,
    sessionCount: [...statsByDevice.values()].reduce((sum, item) => sum + item.sessionCount, 0),
    state: 'ready',
    statusLabel: allWaitingCount > 0 ? `${allWaitingCount} 待处理` : '全部电脑',
    waitingCount: allWaitingCount,
  }];

  for (const device of devices) {
    const stats = statsByDevice.get(device.deviceId) ?? { sessionCount: 0, waitingCount: 0 };
    filters.push({
      available: device.canOpen !== false,
      deviceId: device.deviceId,
      id: device.deviceId,
      label: device.name,
      selected: selectedDeviceId === device.deviceId,
      sessionCount: stats.sessionCount,
      state: device.state ?? 'unknown',
      statusLabel: stats.waitingCount > 0 ? `${stats.waitingCount} 待处理` : (device.statusLabel ?? ''),
      waitingCount: stats.waitingCount,
    });
  }

  for (const session of sessions) {
    const deviceId = sessionDeviceKey(session);
    if (!deviceId || deviceById.has(deviceId) || filters.some((item) => item.deviceId === deviceId)) continue;
    const stats = statsByDevice.get(deviceId) ?? { sessionCount: 0, waitingCount: 0 };
    filters.push({
      available: false,
      deviceId,
      id: deviceId,
      label: session.deviceLinkDeviceName || deviceId,
      selected: selectedDeviceId === deviceId,
      sessionCount: stats.sessionCount,
      state: 'unknown',
      statusLabel: '',
      waitingCount: stats.waitingCount,
    });
  }

  return filters;
}

function normalizeSelectedDeviceId(
  filters: readonly MobileHomeDeviceFilterItem[],
  selectedDeviceId: string | null | undefined,
): string | null {
  if (!selectedDeviceId || selectedDeviceId === MOBILE_HOME_ALL_DEVICES) return null;
  return filters.some((item) => item.deviceId === selectedDeviceId) ? selectedDeviceId : null;
}

function markSelectedFilter(
  filters: readonly MobileHomeDeviceFilterItem[],
  selectedDeviceId: string | null,
): MobileHomeDeviceFilterItem[] {
  return filters.map((filter) => ({
    ...filter,
    selected: selectedDeviceId ? filter.deviceId === selectedDeviceId : filter.deviceId === null,
  }));
}

function pickPrimaryDevice(
  filters: readonly MobileHomeDeviceFilterItem[],
  selectedDeviceId: string | null,
): MobileHomeDeviceFilterItem | null {
  if (selectedDeviceId) return filters.find((item) => item.deviceId === selectedDeviceId && item.available) ?? null;
  return filters.find((item) => item.deviceId && item.available) ?? null;
}

function buildProjectGroups<T extends Pick<RemoteSessionListItem,
  'session' | 'lastActivityAt' | 'pendingInteractionCount' | 'automationGroup'>>(
  items: readonly T[],
  devices: readonly MobileHomeDeviceLike[],
  allSessions: readonly MobileHomeSessionLike[],
  projectAliases?: ProjectAliasDisplayIndex,
): Array<Omit<MobileHomeProjectGroup, 'sessions'> & { sessions: T[] }> {
  const projectMembers = new Map<string, MobileHomeSessionLike[]>();
  if (projectAliases) {
    for (const session of allSessions) {
      if (session.status === 'deleted' || isDialogueSession(session)) continue;
      const key = projectGroupKey(session);
      const members = projectMembers.get(key) ?? [];
      members.push(session);
      projectMembers.set(key, members);
    }
  }
  const deviceNames = new Map(devices.map((device) => [device.deviceId, device.name]));
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const key = projectGroupKey(item.session);
    const list = grouped.get(key) ?? [];
    list.push(item);
    grouped.set(key, list);
  }

  return [...grouped.entries()]
    .map(([key, group]) => {
      const first = group[0];
      const firstSession = first.session as MobileHomeSessionLike;
      const deviceId = sessionDeviceKey(firstSession) ?? null;
      const cindyMake = isCindyMakeSession(firstSession);
      const workingDir = cindyMake ? '' : normalizeProjectWorkingDir(sessionTaskProjectDirectory(firstSession));
      const deviceName = firstSession.deviceLinkDeviceName
        ?? (deviceId ? deviceNames.get(deviceId) : null)
        ?? '未知电脑';
      return {
        ...(cindyMake ? { kind: 'cindy-make' as const } : {}),
        deviceId,
        deviceName,
        key,
        latestActivityAt: group.reduce((latest, item) =>
          compareSessionListStrings(item.lastActivityAt, latest) > 0 ? item.lastActivityAt : latest,
        first.lastActivityAt),
        pendingInteractionCount: group.reduce((sum, item) => sum + item.pendingInteractionCount, 0),
        sessionCount: group.reduce((sum, item) => sum + (item.automationGroup?.sessionCount ?? 1), 0),
        sessions: group,
        subtitle: [deviceName, workingDir].filter(Boolean).join(' · '),
        title: cindyMake ? 'Cindy Make' : resolveProjectAliasForSessions(
          projectMembers.get(key) ?? [],
          projectAliases,
        ) ?? projectTitle(workingDir),
        workingDir,
      };
    })
    .sort((a, b) => compareSessionListStrings(b.latestActivityAt, a.latestActivityAt));
}

export function mobileHomeSessionProjectKey(session: RemoteSessionListSessionLike): string | null {
  return isDialogueSession(session) ? null : projectGroupKey(session);
}

function projectGroupKey(session: RemoteSessionListSessionLike): string {
  const deviceId = sessionDeviceKey(session as MobileHomeSessionLike)?.trim() || '__unknown_device__';
  if (isCindyMakeSession(session)) return `cindy-make:${encodeURIComponent(deviceId)}`;
  return `device:${encodeURIComponent(deviceId)}:${normalizePathKey(sessionTaskProjectDirectory(session) ?? '__unknown_project__')}`;
}

export interface DeviceIdentityIndex {
  knownDeviceIds: ReadonlySet<string>;
  uniqueDeviceIdByName: ReadonlyMap<string, string>;
}

export function buildDeviceIdentity(
  devices: readonly MobileHomeDeviceLike[],
  rawIdentities: readonly { deviceId?: string | null; name?: string | null }[] = [],
): DeviceIdentityIndex {
  const knownDeviceIds = new Set<string>();
  const deviceIdsByName = new Map<string, string[]>();
  for (const device of devices) {
    const deviceId = device.deviceId.trim();
    if (!deviceId) continue;
    knownDeviceIds.add(deviceId);
    const name = normalizeDeviceNameKey(device.name);
    if (!name) continue;
    const ids = deviceIdsByName.get(name) ?? [];
    ids.push(deviceId);
    deviceIdsByName.set(name, ids);
  }

  const staleIdsByName = new Map<string, Set<string>>();
  for (const raw of rawIdentities) {
    const deviceId = raw.deviceId?.trim();
    if (!deviceId || knownDeviceIds.has(deviceId)) continue;
    const name = normalizeDeviceNameKey(raw.name);
    if (!name) continue;
    const ids = staleIdsByName.get(name) ?? new Set<string>();
    ids.add(deviceId);
    staleIdsByName.set(name, ids);
  }

  const uniqueDeviceIdByName = new Map<string, string>();
  for (const [name, ids] of deviceIdsByName) {
    if (ids.length !== 1) continue;
    if ((staleIdsByName.get(name)?.size ?? 0) > 1) continue;
    uniqueDeviceIdByName.set(name, ids[0]);
  }
  return { knownDeviceIds, uniqueDeviceIdByName };
}

function canonicalizeSessionDevice(
  session: MobileHomeSessionLike,
  identity: DeviceIdentityIndex,
): MobileHomeSessionLike {
  const canonicalDeviceId = resolveCanonicalDeviceId(session.deviceLinkDeviceId, session.deviceLinkDeviceName, identity);
  if (canonicalDeviceId === session.canonicalDeviceId) return session;
  return {
    ...session,
    canonicalDeviceId,
  };
}

export function resolveCanonicalDeviceId(
  rawDeviceId: string | null | undefined,
  deviceName: string | null | undefined,
  { knownDeviceIds, uniqueDeviceIdByName }: DeviceIdentityIndex,
): string | null | undefined {
  const raw = rawDeviceId?.trim() ?? '';
  if (raw && !knownDeviceIds.has(raw)) {
    const name = normalizeDeviceNameKey(deviceName);
    const claimed = name ? uniqueDeviceIdByName.get(name) : undefined;
    if (claimed) return claimed;
  }
  return raw || rawDeviceId;
}

function sessionDeviceKey(session: MobileHomeSessionLike): string | null | undefined {
  return session.canonicalDeviceId ?? session.deviceLinkDeviceId;
}

function normalizeDeviceNameKey(value: string | null | undefined): string {
  const trimmed = (value ?? '').trim();
  const lower = trimmed.toLowerCase();
  return lower === 'unknown' || lower === 'no' ? '' : trimmed;
}

function summarizeHomeOverview(
  sessions: readonly MobileHomeSessionLike[],
  projects: readonly MobileHomeProjectGroup[],
  pendingInteractionIndex: ReadonlyMap<string, number> | undefined,
  selectedDeviceId: string | null,
): MobileHomeOverview {
  const scoped = sessions.filter((session) =>
    session.status !== 'deleted' && matchesSelectedDevice(session, selectedDeviceId));
  const chats = scoped.filter(isDialogueSession).length;
  const pinned = scoped.filter((session) => !!session.pinnedAt).length;
  const waiting = scoped.filter((session) => (pendingInteractionIndex?.get(session.id) ?? 0) > 0).length;
  const devices = new Set(scoped.map((session) => sessionDeviceKey(session)).filter(Boolean)).size;
  return {
    all: scoped.length,
    chats,
    devices,
    pinned,
    projects: projects.length,
    waiting,
  };
}

function matchesSelectedDevice(session: MobileHomeSessionLike, selectedDeviceId: string | null): boolean {
  return !selectedDeviceId || sessionDeviceKey(session) === selectedDeviceId;
}

function matchesStatusFilter(
  session: MobileHomeSessionLike,
  filter: RemoteSessionStatusFilter,
  pendingInteractionIndex: ReadonlyMap<string, number> | undefined,
  scheduleIndex: ReadonlyMap<string, RemoteSessionScheduleInfo> | undefined,
): boolean {
  if (filter === 'all') return session.status !== 'deleted';
  if (filter === 'waiting') {
    return session.status !== 'deleted' && (pendingInteractionIndex?.get(session.id) ?? 0) > 0;
  }
  if (filter === 'automation') {
    return session.status !== 'deleted' && isAutomationSession(session, scheduleIndex);
  }
  return session.status === filter;
}

function matchesSearchQuery(
  session: MobileHomeSessionLike,
  query: string,
  messagePreviewIndex: ReadonlyMap<string, string> | undefined,
  liveActivityIndex: ReadonlyMap<string, RemoteSessionLiveActivity> | undefined,
  pendingInteractionIndex: ReadonlyMap<string, number> | undefined,
  scheduleIndex: ReadonlyMap<string, RemoteSessionScheduleInfo> | undefined,
  unnamedLabel: string | undefined,
  projectAliases?: ProjectAliasDisplayIndex,
): boolean {
  if (!query) return true;
  const scheduleInfo = scheduleIndex?.get(session.id) ?? fallbackScheduleInfo(session);
  const haystack = [
    resolveProjectAliasForSessions([session], projectAliases),
    remoteSessionDisplayTitle(session, unnamedLabel),
    session.workingDir,
    session.model,
    session.agentKind,
    session.status,
    session.workspaceKind,
    session.worktreePath,
    session.deviceLinkDeviceName,
    scheduleInfo?.scheduleName,
    (pendingInteractionIndex?.get(session.id) ?? 0) > 0 ? '等待处理 waiting pending attention' : null,
    messagePreviewIndex?.get(session.id) ?? sessionRowMessagePreview(session),
    liveActivityIndex?.get(session.id)?.compactDetail,
  ].filter(Boolean).join(' ').toLowerCase();
  return haystack.includes(query);
}

export function compareSessionsByStatusThenActivityDesc(a: MobileHomeSessionLike, b: MobileHomeSessionLike): number {
  const statusDiff = sessionStatusRank(a.status) - sessionStatusRank(b.status);
  if (statusDiff !== 0) return statusDiff;
  return compareSessionListStrings(lastActivityTime(b), lastActivityTime(a));
}

function sessionStatusRank(status: string): number {
  if (status === 'active') return 0;
  if (status === 'archived') return 1;
  return 2;
}

function isDialogueSession(session: RemoteSessionListSessionLike): boolean {
  return !isCindyMakeSession(session) && !session.companion?.taskProjectDir
    && (session.workspaceKind === 'dialogue' || !session.workingDir);
}

function isCindyMakeSession(session: RemoteSessionListSessionLike): boolean {
  return session.source === 'cindy-make' || session.source === 'cindy-make-merge';
}

function isAutomationSession(
  session: RemoteSessionListSessionLike,
  scheduleIndex: ReadonlyMap<string, RemoteSessionScheduleInfo> | undefined,
): boolean {
  return session.source === 'scheduler' || session.title.startsWith('[Schedule] ') || !!scheduleIndex?.get(session.id);
}

function fallbackScheduleInfo(session: RemoteSessionListSessionLike): RemoteSessionScheduleInfo | null {
  if (session.source !== 'scheduler' && !session.title.startsWith('[Schedule] ')) return null;
  const title = session.title.startsWith('[Schedule] ') ? session.title.slice('[Schedule] '.length) : session.title;
  return {
    latestRunAt: 0,
    running: false,
    scheduleId: '',
    scheduleName: title || '自动化',
    allSchedulesStopped: false,
    unreadCount: 0,
    unreadRunIds: [],
  };
}

function normalizeSearchQuery(value: string): string {
  return value.trim().toLowerCase();
}

function normalizePathKey(value: string): string {
  return normalizeProjectOrderPath(value);
}

function normalizeProjectWorkingDir(value: string | null | undefined): string {
  const trimmed = (value ?? '').trim();
  let end = trimmed.length;
  while (end > 0 && (trimmed[end - 1] === '/' || trimmed[end - 1] === '\\')) end -= 1;
  if (end === 2 && trimmed.length > 2 && trimmed[1] === ':' && isAsciiLetter(trimmed[0])) end = 3;
  const withoutTrailingSeparators = end > 0 ? trimmed.slice(0, end) : trimmed;
  return collapseWorktreeDirForGrouping(withoutTrailingSeparators);
}

function isAsciiLetter(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

function isWindowsStylePath(value: string): boolean {
  return /^[a-z]:[\\/]/i.test(value) || value.startsWith('\\\\') || value.startsWith('//') || value.includes('\\');
}

export function sessionMatchesProjectDir(
  session: string | null | undefined | Pick<RemoteSessionListSessionLike, 'workingDir' | 'projectDir' | 'companion'>,
  projectWorkingDir: string | null | undefined,
): boolean {
  const directory = typeof session === 'object' && session !== null ? sessionTaskProjectDirectory(session) : session;
  return normalizePathKey(directory ?? '__unknown_project__')
    === normalizePathKey(projectWorkingDir ?? '__unknown_project__');
}

function projectTitle(workingDir: string): string {
  const trimmed = stripTrailingPathSeparators(workingDir);
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || workingDir || '未分类项目';
}

function lastActivityTime(session: RemoteSessionListSessionLike): string {
  return getSessionListActivityAt(session) ?? session.createdAt;
}

function mobileHomeEmptyState({
  deviceCount,
  devices,
  searchQuery,
  statusFilter,
}: {
  deviceCount: number;
  devices: readonly MobileHomeDeviceLike[];
  searchQuery: string;
  statusFilter: RemoteSessionStatusFilter;
}): { kind: MobileHomeEmptyKind; noDevice: MobileHomeNoDeviceContext | null; title: string; copy: string } {
  if (searchQuery.trim()) {
    return {
      kind: 'search',
      noDevice: null,
      title: '没有匹配结果',
      copy: '换一个项目名、任务标题、电脑名或消息关键词再试。',
    };
  }
  if (deviceCount === 0) {
    const noDevice = classifyNoDevice(devices);
    return { kind: 'noDevice', noDevice, ...noDeviceEmptyText(noDevice) };
  }
  if (statusFilter === 'waiting') {
    return {
      kind: 'waiting',
      noDevice: null,
      title: '没有待处理请求',
      copy: '权限确认、计划审阅和问题选择会在这里集中出现。',
    };
  }
  if (statusFilter === 'automation') {
    return {
      kind: 'automation',
      noDevice: null,
      title: '没有自动化生成的任务',
      copy: '自动化运行后，对应任务会按项目聚合到这里。',
    };
  }
  if (statusFilter === 'archived') {
    return {
      kind: 'archived',
      noDevice: null,
      title: '没有归档任务',
      copy: '切到全部或活跃筛选，继续查看当前项目和任务。',
    };
  }
  return {
    kind: 'noSession',
    noDevice: null,
    title: '还没有任务',
    copy: '先在桌面端创建或继续一个任务，手机端会直接显示对应项目和任务。',
  };
}

function classifyNoDevice(devices: readonly MobileHomeDeviceLike[]): MobileHomeNoDeviceContext {
  const byReason = (state: string): MobileHomeNoDeviceContext['devices'] => devices
    .filter((device) => device.state === state)
    .map((device) => ({
      deviceId: device.deviceId,
      name: device.name,
      statusDetail: device.statusDetail ?? device.statusLabel ?? '',
    }));
  const revoked = byReason('access_revoked');
  if (revoked.length > 0) return { reason: 'accessRevoked', devices: revoked };
  const remoteDisabled = byReason('remote_disabled');
  if (remoteDisabled.length > 0) return { reason: 'remoteDisabled', devices: remoteDisabled };
  if (devices.length > 0) {
    return {
      reason: 'offline',
      devices: devices.map((device) => ({
        deviceId: device.deviceId,
        name: device.name,
        statusDetail: device.statusDetail ?? device.statusLabel ?? '',
      })),
    };
  }
  return { reason: 'firstRun', devices: [] };
}

function joinDeviceNames(devices: MobileHomeNoDeviceContext['devices']): string {
  const names = devices.map((device) => `「${device.name}」`);
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]}和${names[1]}`;
  return `${names[0]}等 ${names.length} 台电脑`;
}

function noDeviceEmptyText(context: MobileHomeNoDeviceContext): { title: string; copy: string } {
  switch (context.reason) {
    case 'accessRevoked':
      return {
        title: '访问权限已被撤销',
        copy: `${joinDeviceNames(context.devices)}撤销了这台手机的远程访问。可以重试申请，或在电脑上重新允许后自动恢复。`,
      };
    case 'remoteDisabled':
      return {
        title: '在电脑上允许远程控制',
        copy: `${joinDeviceNames(context.devices)}已经在线，还差最后一步：在电脑上打开允许手机控制的开关。`,
      };
    case 'offline':
      return {
        title: '打开电脑上的 Cindy',
        copy: '连接过的电脑现在都不在线。在电脑上打开 Cindy 并保持登录，手机会自动连上。',
      };
    default:
      return {
        title: '连接你电脑上的 Cindy',
        copy: '目前 Cindy 都运行在你的电脑上，手机版通过远程访问来让你使用电脑上的 Agent。',
      };
  }
}
