import { messageContentToPreview } from './messageNormalize.js';
import { stripTrailingPathSeparators } from './pathText.js';
import { presentationDate, presentationText, type PresentationLocalizer } from './presentationLocalization.js';
import { isSyntheticTriggerText } from './syntheticTrigger.js';
import { getSessionListActivityAt, hasPendingSessionInterruption, type SessionActivitySource, type SessionErrorAttentionDeadline, type SessionInterruptionState } from './sessionActivity.js';
import type { RemoteSchedule, RemoteScheduleRun } from './scheduleTypes.js';
import { toMillis, isUnreadScheduleRun, isUnreadFailedScheduleRun, activeScheduleFailures, classifyScheduleFailure, compareFailedScheduleRuns, scheduleRunMissingPlugin, readPrecheckContext, readPrCheckDiagnosis, type FailedScheduleRunSnapshot } from './scheduleModel.js';
import { isTimedAutoRun, parseAutoRunStartedAt } from './liveTaskPriority.js';
import { sessionCollaborationLabel, sessionWorktreeLabel } from './sessionIdentity.js';
import { isDefaultDraftSessionTitle } from './sessionTitle.js';
import { getSessionListCollapseView } from './sessionListCollapse.js';
import { collapseWorktreeDirForGrouping, sessionTaskProjectDirectory } from './worktreePaths.js';
import { normalizeProjectOrderPath } from './projectOrderSync.js';
import { resolveProjectAliasForSessions, type ProjectAliasDisplayIndex } from './projectAliasSync.js';

let sessionListCollator: Intl.Collator | undefined;
export function clearSessionListCollator(): void {
  sessionListCollator = undefined;
}

export function compareSessionListStrings(left: string, right: string): number {
  sessionListCollator ??= new Intl.Collator();
  return sessionListCollator.compare(left, right);
}

export interface RemoteSessionListSessionLike extends SessionInterruptionState {
  archivedSchedule?: { id: string; name: string } | null;
  pluginSession?: import('./mcpApps.js').PluginSessionSource;
  pluginPageActivityPhase?: RemoteSessionLiveActivityPhase | 'idle';
  snoozedUntil?: string | null;
  snoozedAt?: string | null;
  archivedAt?: string | null;
  tags?: import('./taskTags').TaskTag[];
  _count?: { messages?: number } | null;
  agentKind: 'cc' | 'codex' | string;
  agentDeviceId?: string | null;
  createdAt: string;
  effort?: string | null;
  fastMode?: boolean | 'ultrafast';
  id: string;
  model: string;
  orcaRole?: 'lead' | 'worker' | string | null;
  orcaRemoteLead?: {
    leadDeviceId: string;
    leadDeviceName: string;
    leadSessionId: string;
    leadTitle: string;
    workerLabel: string;
    releasedAt?: number;
  } | null;
  createdBySession?: {
    kind: 'session';
    sessionId: string;
    messageClientId?: string;
    title?: string;
    deviceId?: string;
    deviceName?: string;
    botId?: string;
    botName?: string;
    groupId?: string;
    groupName?: string;
  } | null;
  permissionMode?: string | null;
  pinnedAt?: string | null;
  inboxHandledAt?: string | null;
  lastTurnInboxPolicy?: 'silent' | 'notify' | null;
  lastUserMessageOrigin?: string | null;
  source?: string | null;
  imChannel?: string | null;
  status: 'active' | 'archived' | 'deleted' | string;
  title: string;
  updatedAt: string;
  userId?: string;
  userSendAt?: string | null;
  lastActivityAt?: string | null;
  workspaceKind?: 'project' | 'dialogue' | string | null;
  workingDir: string | null;
  projectDir?: string | null;
  companion?: {
    id?: string;
    role?: string;
    channel?: string | null;
    routineId?: string;
    taskProjectDir?: string | null;
  } | null;
  remoteHostId?: string | null;
  deviceLinkDeviceId?: string | null;
  worktreePath?: string | null;
  preview?: string | null;
  summary?: string | null;
}

export interface RemoteSessionListMessageLike {
  agentMeta?: Record<string, unknown> | null;
  clientId?: string | null;
  content?: unknown;
  createdAt?: string;
  id?: string | null;
  role: string;
  sessionId?: string;
  toolUseId?: string | null;
}

export type RemoteSessionListSession = RemoteSessionListSessionLike;
export type RemoteSessionListMessage = RemoteSessionListMessageLike;

export type RemoteSessionLiveActivityPhase = 'running' | 'needs-interaction' | 'completed' | 'error';

export interface RemoteSessionLiveActivity {
  errorAttention?: SessionErrorAttentionDeadline;
  completionToken?: string;
  turnInboxPolicy?: 'silent' | 'notify';
  autoRunStartedAtMs?: number;
  workingPhase?: string;
  sessionId: string;
  phase: RemoteSessionLiveActivityPhase;
  compactDetail: string;
  interactionKind?: string;
  attention?: boolean;
  source?: SessionActivitySource;
}

export function resolvePluginPageListActivity<T extends Pick<RemoteSessionLiveActivity, 'phase' | 'attention'> | null | undefined>(
  session: Pick<RemoteSessionListSessionLike, 'id' | 'source' | 'preview' | 'pluginPageActivityPhase'>,
  live: T,
): T | RemoteSessionLiveActivity {
  const phase = session.pluginPageActivityPhase;
  if (session.source !== 'plugin-page' || !phase || phase === 'idle') return live;
  return {
    sessionId: session.id,
    phase,
    compactDetail: session.preview ?? '',
    attention: live?.attention === true && (phase === 'completed' || live.phase === phase),
    source: 'plugin-page',
  };
}

type RemoteSession = RemoteSessionListSessionLike;
type RemoteMessage = RemoteSessionListMessageLike;

export interface RemoteSessionListItem {
  session: RemoteSession;
  title: string;
  subtitle: string;
  detail: string;
  messagePreview?: string | null;
  liveActivity?: RemoteSessionLiveActivity | null;
  lastActivityAt: string;
  pendingInteractionCount: number;
  scheduleInfo: RemoteSessionScheduleInfo | null;
  worktreeLabel?: string | null;
  automationGroup?: RemoteAutomationSessionGroup;
}

export interface RemoteAutomationSessionGroup {
  key: string;
  baseKey: string;
  title: string;
  sessionIds: string[];
  sessionCount: number;
  primarySessionId: string;
  children: RemoteAutomationGroupChild[];
  items: RemoteSessionListItem[];
}

export interface RemoteAutomationGroupChild {
  sessionId: string;
  title: string;
  subtitle: string;
  detail: string;
  pendingInteractionCount: number;
  running: boolean;
  unreadCount: number;
}

export interface RemoteScheduleAutoRun {
  scheduleId: string;
  nextFireAt?: number;
}

export interface RemoteSessionScheduleInfo {
  scheduleId: string;
  scheduleName: string;
  scheduleStatus?: RemoteSchedule['status'];
  nextFireAt?: number;
  allSchedulesStopped?: boolean;
  hasActiveFollowUp?: boolean;
  autoRuns?: readonly RemoteScheduleAutoRun[];
  unreadRunIds: string[];
  unreadFailedRunIds?: readonly string[];
  failedScheduleIds?: readonly string[];
  hasUnreadFailedRun?: boolean;
  latestFailedRun?: FailedScheduleRunSnapshot;
  unreadCount: number;
  running: boolean;
  runningBeforeOffline?: boolean;
  latestRunAt: number;
}

export interface RemoteSessionSection {
  key: string;
  title: string;
  data: RemoteSessionListItem[];
}

export interface RemoteSessionOverview {
  active: number;
  all: number;
  archived: number;
  automation: number;
  pinned: number;
  projectCount: number;
  runningAutomation: number;
  waiting: number;
}

export interface RemoteSessionListContext {
  detail: string;
  hint: string;
  resultCount: number;
  rowCount: number;
  title: string;
}

export type RemoteSessionStatusFilter = 'active' | 'waiting' | 'automation' | 'archived' | 'all';

export interface RemoteSessionListOptions {
  projectAliases?: ProjectAliasDisplayIndex;
  projectAliasDeviceId?: string;
  statusFilter?: RemoteSessionStatusFilter;
  messagePreviewIndex?: ReadonlyMap<string, string>;
  liveActivityIndex?: ReadonlyMap<string, RemoteSessionLiveActivity>;
  pendingInteractionIndex?: ReadonlyMap<string, number>;
  searchQuery?: string;
  scheduleIndex?: ReadonlyMap<string, RemoteSessionScheduleInfo>;
  groupAutomations?: boolean;
  unnamedLabel?: string;
  localizer?: PresentationLocalizer;
}

export function buildRemoteSessionSections(
  sessions: readonly RemoteSession[],
  now = Date.now(),
  options: RemoteSessionListOptions = {},
): RemoteSessionSection[] {
  const statusFilter = options.statusFilter ?? 'all';
  const groupAutomations = options.groupAutomations ?? true;
  const query = normalizeSearchQuery(options.searchQuery);
  const items = [...sessions]
    .filter((session) => matchesStatusFilter(session, statusFilter, options))
    .filter((session) => matchesSearchQuery(session, query, {
      messagePreviewIndex: options.messagePreviewIndex,
      liveActivityIndex: options.liveActivityIndex,
      pendingInteractionIndex: options.pendingInteractionIndex,
      scheduleIndex: options.scheduleIndex,
      unnamedLabel: options.unnamedLabel,
    }))
    .sort(compareSessions)
    .map((session) => toRemoteSessionListItem(
      session,
      now,
      options.scheduleIndex,
      options.pendingInteractionIndex?.get(session.id) ?? 0,
      options.messagePreviewIndex?.get(session.id) ?? sessionRowMessagePreview(session),
      options.liveActivityIndex?.get(session.id) ?? null,
      options.unnamedLabel,
      options.localizer,
    ));

  const pinned = items.filter((item) => !!item.session.pinnedAt);
  const rest = items.filter((item) => !item.session.pinnedAt);
  const sections: RemoteSessionSection[] = [];

  if (pinned.length > 0) {
    sections.push({ key: 'pinned', title: '置顶', data: pinned });
  }

  sections.push(...buildProjectSections(rest, now, groupAutomations, options.localizer, options, sessions));

  return sections;
}

export function summarizeRemoteSessionOverview(
  sessions: readonly RemoteSession[],
  pendingInteractionIndex: ReadonlyMap<string, number>,
  scheduleIndex: ReadonlyMap<string, RemoteSessionScheduleInfo>,
): RemoteSessionOverview {
  let active = 0;
  let archived = 0;
  let automation = 0;
  let pinned = 0;
  let waiting = 0;
  const projects = new Set<string>();

  for (const session of sessions) {
    if (session.status === 'deleted') continue;
    if (session.status === 'active') active += 1;
    if (session.status === 'archived') archived += 1;
    if (session.pinnedAt) pinned += 1;
    const projectDir = sessionTaskProjectDirectory(session);
    if (projectDir) projects.add(normalizeProjectOrderPath(projectDir));
    if ((pendingInteractionIndex.get(session.id) ?? 0) > 0) waiting += 1;
    if (isAutomationSession(session, scheduleIndex)) automation += 1;
  }

  return {
    active,
    all: sessions.filter((session) => session.status !== 'deleted').length,
    archived,
    automation,
    pinned,
    projectCount: projects.size,
    runningAutomation: [...scheduleIndex.values()].filter((item) => item.running).length,
    waiting,
  };
}

export function remoteSessionFilterLabel(
  value: RemoteSessionStatusFilter,
  overview: RemoteSessionOverview,
  label = remoteSessionFilterBaseLabel(value),
): string {
  if (value === 'active') return `${label} ${overview.active}`;
  if (value === 'waiting') return `${label} ${overview.waiting}`;
  if (value === 'automation') return `${label} ${overview.automation}`;
  if (value === 'archived') return `${label} ${overview.archived}`;
  return `${label} ${overview.all}`;
}

export function remoteSessionFilterBaseLabel(value: RemoteSessionStatusFilter): string {
  if (value === 'active') return '活跃';
  if (value === 'waiting') return '待处理';
  if (value === 'automation') return '自动化';
  if (value === 'archived') return '归档';
  return '全部';
}

export function remoteSessionControlsSummary(
  statusFilter: RemoteSessionStatusFilter,
  overview: RemoteSessionOverview,
): string {
  return `${remoteSessionFilterLabel(statusFilter, overview)} · 项目分组`;
}

export function buildRemoteSessionListContext({
  overview,
  searchQuery,
  sections,
  statusFilter,
}: {
  overview: RemoteSessionOverview;
  searchQuery: string;
  sections: readonly RemoteSessionSection[];
  statusFilter: RemoteSessionStatusFilter;
}): RemoteSessionListContext {
  const normalizedQuery = normalizeSearchQuery(searchQuery);
  const rowCount = sections.reduce((sum, section) => sum + section.data.length, 0);
  const resultCount = sections.reduce((sum, section) =>
    sum + section.data.reduce((sectionSum, item) => sectionSum + (item.automationGroup?.sessionCount ?? 1), 0), 0);
  const resultCopy = resultCount > 0
    ? `${resultCount} 个${normalizedQuery ? '匹配' : ''}任务`
    : normalizedQuery
      ? '没有匹配任务'
      : '当前筛选无结果';
  const rowCopy = rowCount > 0 && rowCount !== resultCount ? ` · ${rowCount} 行` : '';
  return {
    detail: `${resultCopy}${rowCopy} · ${remoteSessionFilterLabel(statusFilter, overview)} · 项目分组`,
    hint: remoteSessionListHint(statusFilter, normalizedQuery),
    resultCount,
    rowCount,
    title: normalizedQuery ? '搜索结果' : remoteSessionListTitle(statusFilter),
  };
}

export function remoteSessionOverviewCopy(overview: RemoteSessionOverview): string {
  const parts = [
    overview.pinned > 0 ? `${overview.pinned} 个置顶` : null,
    overview.projectCount > 0 ? `${overview.projectCount} 个项目` : null,
    overview.runningAutomation > 0 ? `${overview.runningAutomation} 个自动化执行中` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : '当前电脑暂无可汇总的任务活动。';
}

export function deviceSessionEmptyState(
  statusFilter: RemoteSessionStatusFilter,
  searchQuery: string,
): { title: string; copy: string } {
  if (searchQuery.trim()) {
    return {
      title: '没有匹配的任务',
      copy: '换一个标题、项目路径、模型或消息关键词再试。',
    };
  }
  if (statusFilter === 'waiting') {
    return {
      title: '没有待处理请求',
      copy: '权限确认、计划审阅和问题选择会在这里集中出现。',
    };
  }
  if (statusFilter === 'automation') {
    return {
      title: '没有自动化生成的任务',
      copy: '自动化运行后，对应任务会聚合到这里。',
    };
  }
  if (statusFilter === 'archived') {
    return {
      title: '没有归档任务',
      copy: '长按任务可以批量归档或删除。',
    };
  }
  return {
    title: '这台电脑暂无活动任务',
    copy: '先在桌面端创建或继续一个任务，手机端会把它镜像到这里。',
  };
}

function remoteSessionListTitle(statusFilter: RemoteSessionStatusFilter): string {
  if (statusFilter === 'active') return '活跃任务';
  if (statusFilter === 'waiting') return '待处理任务';
  if (statusFilter === 'automation') return '自动化生成的任务';
  if (statusFilter === 'archived') return '归档任务';
  return '全部任务';
}

function remoteSessionListHint(statusFilter: RemoteSessionStatusFilter, searchQuery: string): string {
  if (searchQuery) return '搜索范围包含标题、项目路径、模型、自动化名称和消息预览。';
  if (statusFilter === 'waiting') return '这里集中显示需要在手机端确认的权限、计划和问题。';
  if (statusFilter === 'automation') return '自动化生成的任务会按计划聚合，展开后可以进入单次运行。';
  if (statusFilter === 'archived') return '长按归档任务可进入批量选择，然后取消归档或删除。';
  if (statusFilter === 'all') return '活跃、归档和自动化生成的任务会一起显示，适合快速查找。';
  return '点开任务继续控制，长按任务进入批量选择。';
}

function projectGroupKey(session: RemoteSession): string {
  return normalizeProjectOrderPath(sessionTaskProjectDirectory(session) ?? 'unknown');
}

function buildProjectSections(
  items: readonly RemoteSessionListItem[],
  now: number,
  groupAutomations: boolean,
  localizer: PresentationLocalizer | undefined,
  options: RemoteSessionListOptions,
  allSessions: readonly RemoteSession[],
): RemoteSessionSection[] {
  const projectMembers = new Map<string, RemoteSession[]>();
  if (options.projectAliases) {
    for (const session of allSessions) {
      if (session.status === 'deleted' || isDialogueSession(session)) continue;
      const key = projectGroupKey(session);
      const members = projectMembers.get(key) ?? [];
      members.push(session);
      projectMembers.set(key, members);
    }
  }
  const dialogue = groupAutomationListItems(items.filter((item) => isDialogueSession(item.session)), now, groupAutomations, undefined, localizer);
  const sections: RemoteSessionSection[] = [];
  if (dialogue.length > 0) {
    sections.push({ key: 'dialogue', title: '对话', data: dialogue });
  }

  const projectGroups = new Map<string, RemoteSessionListItem[]>();
  for (const item of items) {
    if (isDialogueSession(item.session)) continue;
    const key = projectGroupKey(item.session);
    const list = projectGroups.get(key) ?? [];
    list.push(item);
    projectGroups.set(key, list);
  }
  for (const [workingDir, data] of [...projectGroups].sort(([a], [b]) => compareSessionListStrings(a, b))) {
    const displayDir = collapseWorktreeDirForGrouping((sessionTaskProjectDirectory(data[0].session) ?? workingDir).trim());
    sections.push({
      key: `project:${workingDir}`,
      title: resolveProjectAliasForSessions(projectMembers.get(workingDir) ?? [], options.projectAliases, options.projectAliasDeviceId)
        ?? projectTitle(displayDir),
      data: groupAutomationListItems(data, now, groupAutomations, undefined, localizer),
    });
  }
  return sections;
}

export function remoteSessionDisplayTitle(session: RemoteSession, unnamedLabel?: string): string {
  if (session.source === 'plugin-page' && session.title.trim()) return session.title;
  if (isDefaultDraftSessionTitle(session.title)) {
    return unnamedLabel || session.workingDir || '未命名任务';
  }
  return automationDisplayTitle(session) || session.workingDir || '未命名任务';
}

export function toRemoteSessionListItem(
  session: RemoteSession,
  now = Date.now(),
  scheduleIndex?: ReadonlyMap<string, RemoteSessionScheduleInfo>,
  pendingInteractionCount = 0,
  messagePreview: string | null = null,
  liveActivity: RemoteSessionLiveActivity | null = null,
  unnamedLabel?: string,
  localizer?: PresentationLocalizer,
): RemoteSessionListItem {
  const lastActivityAt = getSessionListActivityAt(session) ?? session.createdAt;
  const scheduleInfo = scheduleIndex?.get(session.id) ?? fallbackScheduleInfo(session);
  const worktreeLabel = sessionWorktreeLabel(session);
  return {
    session,
    title: remoteSessionDisplayTitle(session, unnamedLabel),
    subtitle: [
      sessionCollaborationLabel(session),
      worktreeLabel,
      session.source === 'plugin-page' ? session.pluginSession?.name : agentLabel(session.agentKind, localizer),
      session.model,
      isDialogueSession(session) ? 'dialogue' : null,
    ].filter(Boolean).join(' · '),
    detail: [
      sessionStatusLabel(session.status),
      relativeTime(lastActivityAt, now, localizer),
      scheduleInfo?.running ? '自动化执行中' : null,
      scheduleInfo && scheduleInfo.unreadCount > 0 ? `${scheduleInfo.unreadCount} 个自动化未读` : null,
      pendingInteractionCount > 0 ? `等待处理 ${pendingInteractionCount} 个` : null,
      messageCountLabel(session._count?.messages),
    ].filter(Boolean).join(' · '),
    messagePreview,
    liveActivity: resolvePluginPageListActivity(session, liveActivity),
    lastActivityAt,
    pendingInteractionCount,
    scheduleInfo,
    worktreeLabel,
  };
}

export interface RemoteSessionPreviewCollapseView {
  visibleItems: RemoteSessionListItem[];
  hiddenCount: number;
  totalCount: number;
}

export function getRemoteSessionPreviewCollapse(
  items: readonly RemoteSessionListItem[],
  options: {
    limit: number;
    nowMs?: number;
    isSessionRunning?: (sessionId: string) => boolean;
  },
): RemoteSessionPreviewCollapseView {
  const { visibleEntries, hiddenCount, totalCount } = getSessionListCollapseView({
    entries: items,
    minVisibleCount: options.limit,
    nowMs: options.nowMs ?? Date.now(),
    getActivityMs: (item) => toMillis(item.lastActivityAt),
    showAll: false,
    disableCollapse: false,
    isFiltering: false,
    isActiveEntry: () => false,
    hasAttentionEntry: (item) => remoteSessionListItemExemptFromCollapse(item, options.isSessionRunning),
  });
  return { visibleItems: [...visibleEntries], hiddenCount, totalCount };
}

function remoteSessionListItemExemptFromCollapse(
  item: RemoteSessionListItem,
  isSessionRunning?: (sessionId: string) => boolean,
): boolean {
  if (remoteSessionListItemNeedsAttention(item) || remoteSessionListItemIsRunning(item, isSessionRunning)) {
    return true;
  }
  return (item.automationGroup?.items ?? []).some((member) =>
    remoteSessionListItemNeedsAttention(member) || remoteSessionListItemIsRunning(member, isSessionRunning));
}

function remoteSessionListItemNeedsAttention(item: RemoteSessionListItem): boolean {
  if (hasPendingSessionInterruption(item.session)) return true;
  if (item.pendingInteractionCount > 0) return true;
  if ((item.scheduleInfo?.unreadCount ?? 0) > 0) return true;
  const live = item.liveActivity;
  return (
    !!live &&
    (live.attention === true || live.phase === 'needs-interaction' || live.phase === 'error')
  );
}

function remoteSessionListItemIsRunning(
  item: RemoteSessionListItem,
  isSessionRunning?: (sessionId: string) => boolean,
): boolean {
  if (item.scheduleInfo?.running) return true;
  if (item.liveActivity?.phase === 'running') return true;
  return isSessionRunning?.(item.session.id) === true;
}

export function buildRemoteSessionCardPreview(
  item: RemoteSessionListItem,
  options: { running?: boolean; localizer?: PresentationLocalizer } = {},
): string | null {
  const live = item.liveActivity;
  const awaiting = item.pendingInteractionCount > 0
    || (live != null && isActiveLiveActivity(live) && live.phase === 'needs-interaction');
  if (awaiting) {
    const kind = live?.interactionKind;
    if (kind === 'permission') {
      return presentationText(
        options.localizer,
        'devices.presentation.sessionList.preview.permission',
        '等待授权',
      );
    }
    if (kind === 'plan_review') {
      return presentationText(
        options.localizer,
        'devices.presentation.sessionList.preview.planReview',
        '等待计划审阅',
      );
    }
    if (kind === 'ask_user_question') {
      return presentationText(
        options.localizer,
        'devices.presentation.sessionList.preview.answer',
        '等待你的回复',
      );
    }
    return presentationText(
      options.localizer,
      'devices.presentation.sessionList.preview.attention',
      '等待你处理',
    );
  }
  if (options.running === true) {
    if (live && isActiveLiveActivity(live)) {
      const text = normalizeInlinePreview(live.compactDetail);
      if (text) return text;
    }
    return item.scheduleInfo?.running || item.session.source === 'scheduler'
      ? presentationText(
          options.localizer,
          'devices.presentation.sessionList.preview.automationRunning',
          '自动化执行中',
        )
      : presentationText(
          options.localizer,
          'devices.presentation.sessionList.preview.running',
          '运行中',
        );
  }
  return normalizeInlinePreview(item.messagePreview ?? '');
}

export function buildSessionScheduleIndex(
  schedules: readonly RemoteSchedule[],
  runsBySchedule: ReadonlyMap<string, readonly RemoteScheduleRun[]>,
): Map<string, RemoteSessionScheduleInfo> {
  const schedulesById = new Map(schedules.map((schedule) => [schedule.id, schedule]));
  const scheduleIdsBySession = new Map<string, Set<string>>();
  const failedScheduleIdsBySession = new Map<string, Set<string>>();
  const index = new Map<string, RemoteSessionScheduleInfo>();
  const activeFailures = activeScheduleFailures([...runsBySchedule.values()].flat());
  const failedAnyScheduleIds = new Set<string>();
  for (const [scheduleId, runs] of runsBySchedule) {
    if (runs.some((run) => activeFailures.has(run.id))) failedAnyScheduleIds.add(scheduleId);
  }
  const recordScheduleBinding = (sessionId: string, scheduleId: string) => {
    const scheduleIds = scheduleIdsBySession.get(sessionId) ?? new Set<string>();
    scheduleIds.add(scheduleId);
    scheduleIdsBySession.set(sessionId, scheduleIds);
  };
  for (const schedule of schedules) {
    if (!schedule.targetSessionId) continue;
    recordScheduleBinding(schedule.targetSessionId, schedule.id);
    if (!index.has(schedule.targetSessionId)) {
      index.set(schedule.targetSessionId, {
        scheduleId: schedule.id,
        scheduleName: schedule.name || schedule.id,
        scheduleStatus: schedule.status,
        ...nextFireAtField(schedule),
        allSchedulesStopped: false,
        unreadRunIds: [],
        unreadCount: 0,
        running: false,
        latestRunAt: 0,
      });
    }
  }
  for (const [scheduleId, runs] of runsBySchedule) {
    const schedule = schedulesById.get(scheduleId);
    for (const run of runs) {
      if (!run.sessionId) continue;
      if (schedule?.targetSessionId && run.sessionId !== schedule.targetSessionId) continue;
      recordScheduleBinding(run.sessionId, scheduleId);
      const firedAt = toMillis(run.firedAt);
      const existing = index.get(run.sessionId);
      const unreadRunIds = existing ? [...existing.unreadRunIds] : [];
      const isUnreadFailure = activeFailures.has(run.id) && isUnreadFailedScheduleRun(run);
      const unreadFailedRunIds = isUnreadFailure
        ? [...(existing?.unreadFailedRunIds ?? []), run.id]
        : existing?.unreadFailedRunIds;
      if (isUnreadScheduleRun(run) && (run.status === 'success' || isUnreadFailure)) {
        unreadRunIds.push(run.id);
      }
      if (activeFailures.has(run.id)) {
        const failedIds = failedScheduleIdsBySession.get(run.sessionId) ?? new Set<string>();
        failedIds.add(run.scheduleId);
        failedScheduleIdsBySession.set(run.sessionId, failedIds);
      }
      const candidate = activeFailures.has(run.id) ? {
        runId: run.id, firedAt, finishedAt: toMillis(run.finishedAt) || undefined, scheduleId: run.scheduleId,
        ...(schedule?.status ? { scheduleStatus: schedule.status } : {}),
        ...(schedule?.status === 'active' ? nextFireAtField(schedule) : {}),
        failureKind: classifyScheduleFailure(run),
        ...(run.status === 'failed' && (run.preRunBlocked === true || run.preRunHookResult?.decision === 'block') ? {
          preRunBlocked: true as const,
          scheduleName: schedule?.name,
          precheckContext: readPrecheckContext(run.precheckContext ?? run.preRunHookResult?.precheckContext),
        } : {}),
        errorMsg: run.status === 'failed' ? run.errorMsg : undefined,
        prCheckDiagnosis: run.status === 'failed' ? readPrCheckDiagnosis(run.prCheckDiagnosis ?? run.preRunHookResult?.prCheckDiagnosis) : undefined,
        missingPlugin: run.status === 'failed' ? scheduleRunMissingPlugin(run) : undefined,
      } : undefined;
      const latestFailedRun = candidate && (!existing?.latestFailedRun || compareFailedScheduleRuns(candidate, existing.latestFailedRun) > 0)
        ? candidate : existing?.latestFailedRun;
      const running = (existing?.running ?? false) || run.status === 'running';
      const isLatest = !existing || firedAt >= existing.latestRunAt;
      index.set(run.sessionId, {
        scheduleId: isLatest ? scheduleId : existing.scheduleId,
        scheduleName: isLatest ? schedule?.name || scheduleId : existing.scheduleName,
        scheduleStatus: isLatest ? schedule?.status : existing.scheduleStatus,
        ...(isLatest ? nextFireAtField(schedule) : existing.nextFireAt !== undefined ? { nextFireAt: existing.nextFireAt } : {}),
        allSchedulesStopped: false,
        unreadRunIds,
        unreadCount: unreadRunIds.length,
        latestFailedRun,
        unreadFailedRunIds,
        hasUnreadFailedRun: !!unreadFailedRunIds?.length,
        running,
        latestRunAt: Math.max(existing?.latestRunAt ?? 0, firedAt),
      });
    }
  }
  for (const [sessionId, info] of index) {
    const scheduleIds = scheduleIdsBySession.get(sessionId) ?? new Set<string>();
    const allSchedulesStopped = scheduleIds.size > 0 && Array.from(scheduleIds).every((scheduleId) => {
      const status = schedulesById.get(scheduleId)?.status;
      return status === 'paused' || status === 'expired';
    });
    const followUps = Array.from(scheduleIds).flatMap((scheduleId) => {
      const schedule = schedulesById.get(scheduleId);
      return schedule?.status === 'active' && schedule.targetSessionId === sessionId ? [schedule] : [];
    });
    const autoRuns = followUps.filter((schedule) => isTimedAutoRun(schedule) && !failedAnyScheduleIds.has(schedule.id))
      .map((schedule) => ({ scheduleId: schedule.id, ...nextFireAtField(schedule) }));
    const failedIds = failedScheduleIdsBySession.get(sessionId);
    index.set(sessionId, {
      ...info,
      allSchedulesStopped,
      hasActiveFollowUp: followUps.length > 0,
      ...(autoRuns.length ? { autoRuns } : {}),
      ...(failedIds?.size ? { failedScheduleIds: [...failedIds].sort() } : {}),
    });
  }
  return index;
}

function nextFireAtField(schedule: RemoteSchedule | undefined): { nextFireAt?: number } {
  const nextFireAt = schedule ? toMillis(schedule.nextFireAt) : 0;
  return nextFireAt > 0 ? { nextFireAt } : {};
}

export function inboxAutoRuns(
  info: Pick<RemoteSessionScheduleInfo, 'autoRuns' | 'latestFailedRun' | 'hasUnreadFailedRun'> | null | undefined,
): readonly RemoteScheduleAutoRun[] | undefined {
  return info?.latestFailedRun || info?.hasUnreadFailedRun ? undefined : info?.autoRuns;
}

export function inboxAutoRunStartedAt(
  info: Pick<RemoteSessionScheduleInfo, 'running' | 'runningBeforeOffline' | 'latestRunAt'> | null | undefined,
  live: Pick<RemoteSessionLiveActivity, 'phase' | 'autoRunStartedAtMs'> | null | undefined,
  offline?: { running?: boolean; autoRunStartedAtMs?: number },
): number | undefined {
  if (live?.phase === 'running') return live.autoRunStartedAtMs;
  if (offline?.running) return offline.autoRunStartedAtMs;
  return info?.running || info?.runningBeforeOffline ? parseAutoRunStartedAt(info.latestRunAt) : undefined;
}

export function applyAutoRunTimings(
  autoRuns: readonly RemoteScheduleAutoRun[] | undefined,
  timings: ReadonlyMap<string, { nextFireAt?: number }>,
): readonly RemoteScheduleAutoRun[] | undefined {
  const next = autoRuns?.map((run) => {
    const nextFireAt = timings.get(run.scheduleId)?.nextFireAt ?? 0;
    return nextFireAt > (run.nextFireAt ?? 0) ? { ...run, nextFireAt } : run;
  });
  return next?.some((run, index) => run !== autoRuns![index]) ? next : autoRuns;
}

export function buildSessionMessagePreviewIndex(
  sessionIds: readonly string[],
  getMessages: (sessionId: string) => readonly RemoteMessage[],
): Map<string, string> {
  const index = new Map<string, string>();
  for (const sessionId of sessionIds) {
    const preview = latestSearchableMessagePreview(getMessages(sessionId));
    if (preview) index.set(sessionId, preview);
  }
  return index;
}

function matchesStatusFilter(
  session: RemoteSession,
  filter: RemoteSessionStatusFilter,
  options: RemoteSessionListOptions = {},
): boolean {
  if (filter === 'all') return session.status !== 'deleted';
  if (filter === 'waiting') {
    return (
      session.status !== 'deleted' && (options.pendingInteractionIndex?.get(session.id) ?? 0) > 0
    );
  }
  if (filter === 'automation') {
    return session.status !== 'deleted' && isAutomationSession(session, options.scheduleIndex);
  }
  return session.status === filter;
}

export function matchesSearchQuery(
  session: RemoteSession,
  query: string,
  options: {
    messagePreviewIndex?: ReadonlyMap<string, string>;
    liveActivityIndex?: ReadonlyMap<string, RemoteSessionLiveActivity>;
    pendingInteractionIndex?: ReadonlyMap<string, number>;
    scheduleIndex?: ReadonlyMap<string, RemoteSessionScheduleInfo>;
    unnamedLabel?: string;
  } = {},
): boolean {
  if (!query) return true;
  const scheduleInfo = options.scheduleIndex?.get(session.id) ?? fallbackScheduleInfo(session);
  const haystack = [
    remoteSessionDisplayTitle(session, options.unnamedLabel),
    session.pluginSession?.name,
    session.workingDir,
    session.model,
    session.agentKind,
    session.status,
    session.orcaRole,
    session.worktreePath,
    sessionWorktreeLabel(session),
    scheduleInfo?.scheduleName,
    sessionCollaborationLabel(session),
    (options.pendingInteractionIndex?.get(session.id) ?? 0) > 0 ? '等待处理 waiting attention pending' : null,
    sessionRowMessagePreview(session),
    options.messagePreviewIndex?.get(session.id),
    options.liveActivityIndex?.get(session.id)?.compactDetail,
  ].filter(Boolean).join(' ').toLowerCase();
  return haystack.includes(query);
}

function isActiveLiveActivity(activity: RemoteSessionLiveActivity): boolean {
  return activity.phase === 'running' || activity.phase === 'needs-interaction';
}

function normalizeInlinePreview(value: string): string | null {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > 0 ? text : null;
}

function compareSessions(a: RemoteSession, b: RemoteSession): number {
  const pinnedDiff = Number(!!b.pinnedAt) - Number(!!a.pinnedAt);
  if (pinnedDiff !== 0) return pinnedDiff;
  return compareSessionListStrings(lastActivity(b), lastActivity(a));
}

function normalizeSearchQuery(value: string | undefined): string {
  return value?.trim().toLowerCase() ?? '';
}

function isDialogueSession(session: RemoteSession): boolean {
  return !session.companion?.taskProjectDir && (session.workspaceKind === 'dialogue' || !session.workingDir);
}

function lastActivity(session: RemoteSession): string {
  return getSessionListActivityAt(session) ?? session.createdAt;
}

function projectTitle(workingDir: string): string {
  const trimmed = stripTrailingPathSeparators(workingDir);
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || workingDir;
}

const SCHEDULE_PREFIX = '[Schedule] ';

export function isAutomationGeneratedSession(session: Pick<RemoteSession, 'source' | 'title'>): boolean {
  return session.source === 'scheduler'
    || (typeof session.title === 'string' && session.title.startsWith(SCHEDULE_PREFIX));
}

function isAutomationSession(
  session: RemoteSession,
  scheduleIndex?: ReadonlyMap<string, RemoteSessionScheduleInfo>,
): boolean {
  return isAutomationGeneratedSession(session) || !!scheduleIndex?.get(session.id);
}

function automationDisplayTitle(session: RemoteSession): string {
  const title = typeof session.title === 'string' ? session.title : '';
  if (!isAutomationGeneratedSession(session)) return title;
  return title.startsWith(SCHEDULE_PREFIX)
    ? title.slice(SCHEDULE_PREFIX.length)
    : title;
}

function fallbackScheduleInfo(session: RemoteSession): RemoteSessionScheduleInfo | null {
  if (!isAutomationGeneratedSession(session)) return null;
  const title = automationDisplayTitle(session) || '自动化';
  const archivedSchedule = session.status === 'archived' ? session.archivedSchedule : undefined;
  return {
    scheduleId: archivedSchedule?.id ?? '',
    scheduleName: archivedSchedule?.name ?? title,
    allSchedulesStopped: false,
    unreadRunIds: [],
    unreadCount: 0,
    running: false,
    latestRunAt: 0,
  };
}

export function groupAutomationListItems(
  items: readonly RemoteSessionListItem[],
  now: number,
  enabled = true,
  scopeKey?: (item: RemoteSessionListItem) => string | null | undefined,
  localizer?: PresentationLocalizer,
): RemoteSessionListItem[] {
  if (!enabled) return [...items];
  const groups = new Map<string, RemoteSessionListItem[]>();
  const itemGroupKeys = new Map<string, string>();
  for (const item of items) {
    const baseKey = automationGroupKey(item);
    const key = baseKey && scopeKey ? `${scopeKey(item) ?? ''}|${baseKey}` : baseKey;
    if (!key) continue;
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
    itemGroupKeys.set(item.session.id, key);
  }

  const emitted = new Set<string>();
  const next: RemoteSessionListItem[] = [];
  for (const item of items) {
    const key = itemGroupKeys.get(item.session.id);
    const group = key ? groups.get(key) : undefined;
    if (!key || !group || group.length <= 1) {
      next.push(item);
      continue;
    }
    if (emitted.has(key)) continue;
    emitted.add(key);
    next.push(toAutomationGroupListItem(key, group, now, localizer));
  }
  return next;
}

export function isTeammateRoutineSession(session: RemoteSessionListItem['session']): boolean {
  const like = session as {
    source?: unknown;
    orcaRole?: unknown;
    companion?: { role?: unknown } | null;
  };
  return like.source === 'bot' && like.orcaRole !== 'worker' && like.companion?.role === 'routine';
}

export function isAutomationSidebarSession(session: RemoteSessionListItem['session']): boolean {
  return isAutomationGeneratedSession(session) || isTeammateRoutineSession(session);
}

export function isAutomationHiddenSidebarSession(
  session: Pick<RemoteSessionListSessionLike, 'source' | 'title' | 'orcaRole' | 'companion'>,
): boolean {
  return isAutomationSidebarSession(session as RemoteSessionListItem['session']);
}

export const IM_SESSION_SOURCES: ReadonlySet<string> = new Set([
  'feishu',
  'slack',
  'telegram',
  'x',
  'discord',
  'discord-hook',
  'wechat',
  'dingtalk',
  'wecom',
  'wecom-hook',
  'dingtalk-hook',
  'imessage',
]);

export function getImSidebarSessionChannel(
  session: Pick<RemoteSessionListSessionLike, 'source' | 'imChannel' | 'companion'>,
): string | null {
  if (typeof session.imChannel === 'string' && session.imChannel.trim()) {
    return session.imChannel.trim();
  }
  if (typeof session.source === 'string' && IM_SESSION_SOURCES.has(session.source)) {
    if (session.source === 'discord-hook') return 'discord';
    if (session.source === 'wecom-hook') return 'wecom';
    if (session.source === 'dingtalk-hook') return 'dingtalk';
    return session.source;
  }
  if (session.source === 'bot' && session.companion?.role === 'channel') {
    const channel = session.companion.channel;
    return typeof channel === 'string' && channel.trim() ? channel.trim() : 'im';
  }
  return null;
}

export function isImSidebarSession(
  session: Pick<RemoteSessionListSessionLike, 'source' | 'imChannel' | 'companion'>,
): boolean {
  return getImSidebarSessionChannel(session) !== null;
}

export function belongsInImSidebarGroup(
  session: Pick<RemoteSessionListSessionLike, 'source' | 'imChannel' | 'companion' | 'workspaceKind'>,
  inProjectGroup: boolean,
): boolean {
  if (inProjectGroup && session.source === 'wecom' && session.workspaceKind === 'project') return false;
  return isImSidebarSession(session);
}

function teammateRoutineGroupKey(session: RemoteSessionListItem['session']): string | null {
  if (!isTeammateRoutineSession(session)) return null;
  const companion = (session as { companion?: { id?: string | null; routineId?: string | null } | null }).companion;
  if (!companion?.id || !companion.routineId) return null;
  return `routine:${companion.id}:${companion.routineId}`;
}

export function automationGroupKey(item: RemoteSessionListItem): string | null {
  const routineKey = teammateRoutineGroupKey(item.session);
  if (routineKey) return routineKey;
  if (!isAutomationGeneratedSession(item.session)) return null;
  const scheduleInfo = item.scheduleInfo;
  if (scheduleInfo?.scheduleId) return `schedule:${scheduleInfo.scheduleId}`;
  const workspace = item.session.workspaceKind ?? 'project';
  const dir = sessionTaskProjectDirectory(item.session) ?? '__no_working_dir__';
  return `fallback:${workspace}:${dir}:${item.title}`;
}

function toAutomationGroupListItem(
  key: string,
  group: readonly RemoteSessionListItem[],
  now: number,
  localizer?: PresentationLocalizer,
): RemoteSessionListItem {
  const primary = pickAutomationPrimaryItem(group);
  const scheduleInfo = mergeScheduleInfo(group);
  const sessionIds = group.map((item) => item.session.id);
  const pendingInteractionCount = group.reduce((sum, item) => sum + item.pendingInteractionCount, 0);
  const latestActivityAt = group.reduce(
    (latest, item) =>
      compareSessionListStrings(item.lastActivityAt, latest) > 0 ? item.lastActivityAt : latest,
    primary.lastActivityAt,
  );
  return {
    ...primary,
    lastActivityAt: latestActivityAt,
    title: scheduleInfo?.scheduleName ?? primary.title,
    subtitle: [
      '自动化',
      `${group.length} 个任务`,
      primary.worktreeLabel,
      agentLabel(primary.session.agentKind, localizer),
      primary.session.model,
    ].filter(Boolean).join(' · '),
    detail: [
      `${group.length} 个任务`,
      relativeTime(latestActivityAt, now, localizer),
      scheduleInfo?.running ? '自动化执行中' : null,
      scheduleInfo && scheduleInfo.unreadCount > 0 ? `${scheduleInfo.unreadCount} 个自动化未读` : null,
      pendingInteractionCount > 0 ? `等待处理 ${pendingInteractionCount} 个` : null,
    ].filter(Boolean).join(' · '),
    pendingInteractionCount,
    scheduleInfo,
    automationGroup: {
      key,
      baseKey: automationGroupKey(primary) ?? key,
      title: scheduleInfo?.scheduleName ?? primary.title,
      sessionIds,
      sessionCount: group.length,
      primarySessionId: primary.session.id,
      children: group.map((item) => ({
        sessionId: item.session.id,
        title: item.title,
        subtitle: item.subtitle,
        detail: item.detail,
        pendingInteractionCount: item.pendingInteractionCount,
        running: !!item.scheduleInfo?.running,
        unreadCount: item.scheduleInfo?.unreadCount ?? 0,
      })),
      items: [...group],
    },
  };
}

function pickAutomationPrimaryItem(group: readonly RemoteSessionListItem[]): RemoteSessionListItem {
  return (
    group.find(
      (item) =>
        hasPendingSessionInterruption(item.session) ||
        item.scheduleInfo?.hasUnreadFailedRun ||
        (item.liveActivity?.phase === 'error' && item.liveActivity.attention),
    ) ?? group.reduce((a, b) => (lastActivity(b.session) > lastActivity(a.session) ? b : a))
  );
}

function mergeScheduleInfo(group: readonly RemoteSessionListItem[]): RemoteSessionScheduleInfo | null {
  const primary = pickAutomationPrimaryItem(group);
  const base = primary.scheduleInfo;
  if (!base) return null;
  const unreadRunIds = Array.from(new Set(group.flatMap((item) => item.scheduleInfo?.unreadRunIds ?? [])));
  const unreadFailedRunIds = group.every((item) => !item.scheduleInfo?.hasUnreadFailedRun || item.scheduleInfo.unreadFailedRunIds)
    ? Array.from(new Set(group.flatMap((item) => item.scheduleInfo?.unreadFailedRunIds ?? [])))
    : undefined;
  return {
    ...base,
    hasActiveFollowUp: group.some((item) => item.scheduleInfo?.hasActiveFollowUp === true),
    allSchedulesStopped: group.every((item) => item.scheduleInfo?.allSchedulesStopped === true),
    unreadRunIds,
    unreadFailedRunIds,
    unreadCount: unreadRunIds.length,
    hasUnreadFailedRun: group.some((item) => item.scheduleInfo?.hasUnreadFailedRun === true),
    running: group.some((item) => item.scheduleInfo?.running),
    latestRunAt: Math.max(...group.map((item) => item.scheduleInfo?.latestRunAt ?? 0)),
  };
}

function agentLabel(
  agentKind: RemoteSession['agentKind'],
  localizer?: PresentationLocalizer,
): string {
  if (agentKind === 'codex') return 'Codex';
  if (agentKind === 'pi') return 'Pi';
  if (agentKind === 'acp') {
    return presentationText(localizer, 'models.pluginEngines.genericName', '插件引擎');
  }
  return 'Claude Code';
}

function sessionStatusLabel(status: RemoteSession['status']): string {
  if (status === 'active') return '活跃';
  if (status === 'archived') return '已归档';
  return '已删除';
}

export const SESSION_LIST_MESSAGE_COUNT_CAP = 1001;

function messageCountLabel(count: number | undefined): string | null {
  if (typeof count !== 'number') return null;
  if (count >= SESSION_LIST_MESSAGE_COUNT_CAP) return '1000+ 条消息';
  return `${count} 条消息`;
}

function latestSearchableMessagePreview(messages: readonly RemoteMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!isSearchablePreviewMessage(message)) continue;
    const preview = contentToSessionPreview(message.content);
    if (preview) return preview;
  }
  return null;
}

function isSearchablePreviewMessage(message: RemoteMessage): boolean {
  if (message.role === 'user' && message.agentMeta?.autoResume === true) return false;
  return (
    message.role === 'user' ||
    message.role === 'assistant' ||
    message.role === 'system' ||
    message.role === 'ask_user' ||
    message.role === 'plan_review'
  );
}

export function sessionRowMessagePreview(session: RemoteSession): string | null {
  const record = session as RemoteSession & {
    lastMessagePreview?: unknown;
    lastMessageText?: unknown;
    lastMessageContent?: unknown;
    messagePreview?: unknown;
  };
  if (typeof record.preview === 'string') {
    const text = normalizeInlinePreview(record.preview);
    if (text) return text;
  }
  for (const value of [
    record.lastMessagePreview,
    record.lastMessageText,
    record.messagePreview,
    record.lastMessageContent,
  ]) {
    const preview = contentToSessionPreview(value);
    if (preview) return preview;
  }
  return null;
}

function contentToSessionPreview(content: unknown): string {
  const preview = rawContentToSessionPreview(content);
  return isSyntheticTriggerText(preview) ? '' : preview;
}

function rawContentToSessionPreview(content: unknown): string {
  const structured = structuredContentPreview(content);
  if (structured) return structured;
  if (typeof content === 'string') {
    const text = content.trim();
    const parsed = parseStructuredJsonString(text);
    if (parsed.didParse) {
      const parsedStructured = structuredContentPreview(parsed.value);
      if (parsedStructured) return parsedStructured;
      const parsedPreview = messageContentToPreview(parsed.value).trim();
      if (parsedPreview && !looksLikeSerializedJson(parsedPreview)) return parsedPreview;
      return parsedPreview ? '结构化内容' : '';
    }
    return text;
  }
  return messageContentToPreview(content).trim();
}

function parseStructuredJsonString(value: string): { didParse: boolean; value: unknown } {
  if (!looksLikeSerializedJson(value)) return { didParse: false, value };
  try {
    return { didParse: true, value: JSON.parse(value) };
  } catch {
    return { didParse: false, value };
  }
}

function looksLikeSerializedJson(value: string): boolean {
  const first = value.trimStart()[0];
  return first === '{' || first === '[';
}

function structuredContentPreview(content: unknown): string | null {
  if (Array.isArray(content)) {
    const parts = content.map(structuredContentPreview).filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : null;
  }
  if (!content || typeof content !== 'object') return null;

  const record = content as Record<string, unknown>;
  const text = typeof record.text === 'string' ? record.text.trim() : '';
  const images = summarizeContentRefs(record.images, '图片');
  const files = summarizeContentRefs(record.files ?? record.attachments, '附件');
  const media = summarizeContentRefs(record.media, '媒体');
  const parts = [text, images, files, media].filter((part): part is string => !!part);
  return parts.length > 0 ? parts.join(' · ') : null;
}

function summarizeContentRefs(value: unknown, label: string): string | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const first = value[0];
  const name = contentRefName(first);
  const more = value.length > 1 ? ` +${value.length - 1}` : '';
  return name ? `${label} ${name}${more}` : `${label} ${value.length}`;
}

function contentRefName(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  for (const key of ['name', 'originalName', 'fileName', 'path', 'url']) {
    const item = record[key];
    if (typeof item === 'string' && item.trim()) return item.trim().split(/[\\/]/).pop() ?? item.trim();
  }
  return null;
}

function relativeTime(iso: string, now: number, localizer?: PresentationLocalizer): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) {
    return presentationText(localizer, 'devices.presentation.sessionList.time.unknown', 'Recent activity time unknown');
  }
  const diffMinutes = Math.max(0, Math.floor((now - ts) / 60_000));
  if (diffMinutes < 1) {
    return presentationText(localizer, 'devices.presentation.sessionList.time.justNow', 'Just now');
  }
  if (diffMinutes < 60) {
    return presentationText(
      localizer,
      'devices.presentation.sessionList.time.minutesAgo',
      diffMinutes === 1 ? '1 minute ago' : `${diffMinutes} minutes ago`,
      { count: diffMinutes },
    );
  }
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) {
    return presentationText(
      localizer,
      'devices.presentation.sessionList.time.hoursAgo',
      diffHours === 1 ? '1 hour ago' : `${diffHours} hours ago`,
      { count: diffHours },
    );
  }
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) {
    return presentationText(
      localizer,
      'devices.presentation.sessionList.time.daysAgo',
      diffDays === 1 ? '1 day ago' : `${diffDays} days ago`,
      { count: diffDays },
    );
  }
  return presentationDate(localizer, new Date(ts));
}

export function formatRemoteSessionSidebarTime(
  iso: string | undefined,
  now = Date.now(),
  localizer?: PresentationLocalizer,
): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';

  const diffMs = Math.max(0, now - ts);
  const minuteMs = 60_000;
  const hourMs = 60 * minuteMs;
  const dayMs = 24 * hourMs;
  const weekMs = 7 * dayMs;
  const monthMs = 30 * dayMs;
  const yearMs = 365 * dayMs;

  if (diffMs < minuteMs) {
    return presentationText(localizer, 'devices.presentation.sessionList.time.justNow', 'Just now');
  }
  if (diffMs < hourMs) {
    const count = Math.max(1, Math.floor(diffMs / minuteMs));
    return presentationText(localizer, 'devices.presentation.sessionList.time.minutes', `${count} min`, { count });
  }
  if (diffMs < dayMs) {
    const count = Math.max(1, Math.floor(diffMs / hourMs));
    return presentationText(localizer, 'devices.presentation.sessionList.time.hours', `${count} hr`, { count });
  }
  if (diffMs < weekMs) {
    const count = Math.max(1, Math.floor(diffMs / dayMs));
    return presentationText(localizer, 'devices.presentation.sessionList.time.days', `${count} d`, { count });
  }
  if (diffMs < monthMs) {
    const count = Math.max(1, Math.floor(diffMs / weekMs));
    return presentationText(localizer, 'devices.presentation.sessionList.time.weeks', `${count} wk`, { count });
  }
  if (diffMs < yearMs) {
    const count = Math.max(1, Math.floor(diffMs / monthMs));
    return presentationText(localizer, 'devices.presentation.sessionList.time.months', `${count} mo`, { count });
  }
  const count = Math.max(1, Math.floor(diffMs / yearMs));
  return presentationText(localizer, 'devices.presentation.sessionList.time.years', `${count} yr`, { count });
}
