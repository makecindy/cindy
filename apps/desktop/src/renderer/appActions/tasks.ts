import {
  parseSharedTaskPeer,
  sharedTaskAccountName,
  sharedTaskHostPeer,
  type SharedTaskCloseResult,
  type SharedTaskDetail,
  type SharedTaskHostState,
  type SharedTaskListItem,
  type SharedTaskOwnedItem,
  type SharedTaskSettings,
  type TaskMigrationView,
} from '@cindy/device-link';
import { isSessionProjectNotificationsMuted } from '@cindy/maker-shared/project-alias-sync';
import { hasPendingSessionInterruption } from '@cindy/maker-shared/session-activity';
import type { AppActionArgs, AppActionHandlers } from '../../shared/appActions/define';
import type { tasksActions } from '../../shared/appActions/tasks';
import type { ProjectArchiveMember } from '../../shared/projectArchive';
import { projectIdentityKey } from '../../shared/projectKeys';
import { getAccountActions } from '@/contexts/accountActions';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { parseQualifiedSessionRef } from '@/features/bots/botFollowScopes';
import * as filters from '@/features/cc-agent/hooks/helpers/sidebarFilterCore';
import { markSessionsReadAndSync } from '@/features/cc-agent/hooks/useMarkSessionsRead';
import {
  applyProjectArchive,
  archiveBlockReason,
  requestProjectArchive,
  type ProjectArchiveTarget,
} from '@/features/cc-agent/lib/projectArchive';
import { projectIdentityKeyForSession } from '@/features/cc-agent/lib/projectGrouping';
import { isEmptyDraftSession } from '@/features/cc-agent/lib/sessionDisplayTitle';
import { taskMoveBannerKind } from '@/features/cc-agent/TaskMoveBanner';
import { setSessionNotificationsMuted } from '@/features/cc-agent/sidebar/sessionNotificationMute';
import {
  canContinueElsewhere,
  readTaskMoveAutoContinue,
  requestTaskMove,
  taskMoveErrorCode,
} from '@/features/cc-agent/sidebar/taskMoveClient';
import {
  checkTaskMoveTarget, listTaskMoveTargets, startTaskMove, taskMoveModelBlock, type TaskMoveTarget,
} from '@/features/cc-agent/sidebar/taskMoveTargets';
import { readWakeableComputers, wakeComputer, wakeFailureText } from '@/features/cc-agent/sidebar/taskMoveWake';
import { closeOwnedSharedTask } from '@/features/device-link/closeOwnedSharedTask';
import { getRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { sharedTaskErrorKey } from '@/features/device-link/sharedTaskCompatibility';
import {
  announceSharedTasksChanged,
  joinSharedTask,
  leaveSharedTask,
  requestSharedTaskHost,
} from '@/features/device-link/sharedTaskMembership';
import {
  disconnectSharedTaskPeer,
  excludeClosedOwnedShares,
  filterVisibleSharedTasks,
  recordOwnedShareClosures,
} from '@/features/device-link/sharedTaskVisibility';
import { archiveScheduleWarningMany } from '@/features/scheduler/lib/archiveScheduleWarning';
import { sidebarModeKey } from '@/hooks/sidebarModeKey';
import { getTaskListMode, setTaskListMode, type TaskListMode } from '@/hooks/useTaskListMode';
import { i18n } from '@/i18n';
import type { Session } from '@/lib/ccAgent.types';
import { makerChatStore } from '@/lib/makerChatStore';
import { isTaskListSession } from '@/lib/orcaSessionIdentity';
import { askRepositoryTrust } from '@/lib/repositoryTrust';
import { getSessionAttentionKind, markSessionUnread } from '@/lib/sessionAttentionStore';
import * as sessionService from '@/lib/sessionService';
import { emitRefresh } from '@/lib/sessionsBus';
import { sessionsStore } from '@/lib/sessionsStore';
import { sidebarOwnerStorageKey } from '@/lib/sidebarOwnerStorage';
import { summarizeWorktreesForRemoval } from '@/lib/worktreeRemovalWarning';
import { extractIpcError } from '@/utils/ipcError';
import { AppActionError, pinAccount, requireApplied, unavailable } from './error';

type Args<Id extends keyof typeof tasksActions> = AppActionArgs<(typeof tasksActions)[Id]>;
type Owner = ReturnType<typeof getDataOwnerGeneration>;

const SETTLE_MS = 1_000;
const api = () => window.electronAPI;

function signedInOwner(): { generation: Owner; current: () => boolean } {
  const generation = getDataOwnerGeneration();
  if (!generation.dataOwnerId) unavailable('请先登录 Cindy。');
  return { generation, current: () => isDataOwnerGenerationCurrent(generation) };
}

function accountChanged(): never {
  throw new AppActionError('ACCOUNT_CHANGED', '操作期间账号发生了变化，请重新查看结果。');
}

export async function findTask(raw: string): Promise<Session> {
  const { sessionId, deviceId } = parseQualifiedSessionRef(raw);
  const local = deviceId ? null : await sessionService.get(sessionId).catch(() => null);
  const task = local ?? remoteProjectsStore.getVisibleMergedRemoteSessions()
    .find(session => session.id === sessionId && (!deviceId || session.deviceLinkDeviceId === deviceId));
  if (!task || task.status === 'deleted') throw new AppActionError('TASK_NOT_FOUND', '没有找到这个任务。');
  return task;
}

const isGuest = (task: Session) => parseSharedTaskPeer(task.deviceLinkDeviceId ?? '')?.role === 'host';

async function findOwnTask(raw: string): Promise<Session> {
  const task = await findTask(raw);
  if (isGuest(task)) unavailable('这是别人的共享任务，只有发起人能这样做。');
  return task;
}

async function mutedByProject(task: Session): Promise<boolean> {
  return !task.deviceLinkDeviceId && isSessionProjectNotificationsMuted(task, undefined, {
    localSnapshot: await api().localDb.projectAliases.snapshot(),
  });
}

async function readState(task: Session) {
  return {
    taskId: task.id, title: task.title, status: task.status,
    computer: task.deviceLinkDeviceId ? { deviceId: task.deviceLinkDeviceId, name: task.deviceLinkDeviceName ?? null } : 'this',
    muted: task.notificationsMuted === true, mutedByProject: await mutedByProject(task),
    attention: getSessionAttentionKind(task.id, task.deviceLinkDeviceId) ?? null,
    joinedFromSomeoneElse: isGuest(task),
  };
}

async function setMuted({ taskId, muted }: Args<'task.set-muted'>) {
  const sameAccount = pinAccount();
  sameAccount();
  const task = await findOwnTask(taskId);
  if (task.deviceLinkDeviceId) unavailable('只能静音这台电脑上的任务，请在任务所在的电脑上操作。');
  if (task.status === 'archived' || isEmptyDraftSession(task)) unavailable('已归档或还没开始的任务不能静音。');
  sameAccount();
  if (await mutedByProject(task)) throw new AppActionError('MUTED_BY_PROJECT', '整个项目已静音，要先恢复项目的通知。');
  sameAccount();
  await setSessionNotificationsMuted(task, muted);
  sameAccount();
  const next = await sessionService.get(task.id);
  requireApplied((next.notificationsMuted === true) === muted);
  sameAccount();
  return readState(next);
}

function isBusy(task: Session): boolean {
  if (task.deviceLinkDeviceId) return getRemoteSessionActivity(task.id, task.deviceLinkDeviceId) !== undefined;
  const running = makerChatStore.getRunningSnapshot().get(task.id);
  return Boolean(running && (running.isRunning || running.hasError || running.hasPendingAskUser || running.hasPendingPermission
    || running.hasPendingPlanReview || running.hasPendingPluginSetup || running.hasPendingInputHandoff || running.hasActionableInputHandoff));
}

async function setUnread({ taskId, unread }: Args<'task.set-unread'>) {
  const sameAccount = pinAccount();
  sameAccount();
  const task = await findTask(taskId);
  const deviceId = task.deviceLinkDeviceId ?? undefined;
  if (!unread) {
    sameAccount();
    const result = await markSessionsReadAndSync([task.id], deviceId);
    if (result.status === 'stale') accountChanged();
    if (result.failure) throw new AppActionError('NOT_APPLIED', '部分提醒没能标为已读。');
    sameAccount();
    return readState(task);
  }
  if (isGuest(task) || task.source === 'plugin-page' || task.status === 'archived' || isEmptyDraftSession(task))
    unavailable('这个任务不能标为未读。');
  sameAccount();
  if (getSessionAttentionKind(task.id, deviceId)) return { ...await readState(task), alreadyUnread: true };
  if (isBusy(task) || hasPendingSessionInterruption(task))
    throw new AppActionError('TASK_BUSY', '任务正在运行或等待处理，现在不能标为未读。');
  requireApplied(markSessionUnread(task.id, { deviceId }));
  if (deviceId) return { taskId: task.id, status: 'requested', note: '已请求那台电脑标为未读，还没有收到确认。' };
  sameAccount();
  await new Promise(resolve => setTimeout(resolve, SETTLE_MS));
  requireApplied(getSessionAttentionKind(task.id) !== undefined);
  sameAccount();
  return readState(task);
}

function moveFailure(error: unknown): never {
  if (error instanceof AppActionError) throw error;
  const code = taskMoveErrorCode(error);
  throw new AppActionError(code, i18n.t(`taskMigration.errors.${code}`, { defaultValue: i18n.t('taskMigration.failed', { code }) }));
}

const moveView = (task: Session, view: TaskMigrationView) => ({
  state: taskMoveBannerKind(task, view) ?? 'none', stage: view.stage ?? 'none', moving: view.moving === true, running: view.running === true,
  waitingForCurrentTurn: view.waitingForTurn === true, confirming: view.confirming === true,
  cancellable: view.cancellable === true, cancelling: view.cancelling === true, progress: view.progress ?? null,
  targetDeviceId: view.targetDeviceId ?? null, targetDeviceName: view.targetDeviceName ?? null, targetTaskId: view.targetSessionId ?? null,
  error: view.error ? { code: view.error, message: i18n.t(`taskMigration.errors.${view.error}`, { defaultValue: '' }), path: view.errorPath ?? null } : null,
  pausedBindings: view.pausedBindings ?? [], skippedFiles: view.skipped ?? null,
});

const readMove = async (task: Session) => moveView(task, await requestTaskMove(task, { action: 'status', sessionId: task.id }).catch(moveFailure));

function requireMovable(task: Session): void {
  if (!canContinueElsewhere(task)) moveFailure(new Error('MIGRATION_TASK_UNSUPPORTED'));
}

async function moveTargets(task: Session, current: () => boolean) {
  const sameAccount = pinAccount();
  sameAccount();
  const listed = await listTaskMoveTargets(task, current).catch(moveFailure) ?? accountChanged();
  sameAccount();
  const wakeable = await readWakeableComputers(listed.targets.map(({ device }) => device));
  return { ...listed, wakeable };
}

const moveBlock = (task: Session, target: TaskMoveTarget, info: TaskMigrationView['moveInfo'] | null, sourceIsHost: boolean) =>
  target.unavailable ?? taskMoveModelBlock(target, info, sourceIsHost, !!task.agentDeviceId);

async function listMoveTargets({ taskId }: Args<'task.list-move-targets'>) {
  const { current } = signedInOwner();
  const task = await findOwnTask(taskId);
  requireMovable(task);
  const [{ targets, sourceIsHost, wakeable }, { moveInfo }] = await Promise.all([
    moveTargets(task, current).then(async listed => ({ ...listed,
      targets: await Promise.all(listed.targets.map(({ device }) => checkTaskMoveTarget(task, device))) })),
    requestTaskMove(task, { action: 'move-info', sessionId: task.id }).catch(moveFailure),
  ]);
  return {
    running: moveInfo?.running === true, blocked: moveInfo?.blocked ?? null, bindings: moveInfo?.bindings ?? [],
    computers: targets.map(target => {
      const reason = moveBlock(task, target, moveInfo ?? null, sourceIsHost);
      const asleep = reason === 'offline' && wakeable.has(target.device.deviceId);
      return { deviceId: target.device.deviceId, name: target.device.name, available: reason === null || asleep,
        unavailableReason: asleep ? null : reason, ...(asleep ? { asleep, note: '移动时会先唤醒它。' } : {}),
        projects: target.projects, reusesRepository: target.gitMove };
    }),
  };
}

async function wakeMoveTarget({ deviceId, name }: TaskMoveTarget['device']) {
  const sameAccount = pinAccount();
  sameAccount();
  const outcome = await wakeComputer(deviceId, new AbortController().signal);
  if (outcome === 'online') return;
  sameAccount();
  throw new AppActionError('WAKE_FAILED', outcome === 'cancelled' ? `没有唤醒「${name}」。` : wakeFailureText(i18n.t, outcome, name));
}

async function moveTask({ taskId, targetDeviceId, targetProject, autoContinue, whenRunning }: Args<'task.move'>) {
  const sameAccount = pinAccount();
  const { current } = signedInOwner();
  sameAccount();
  const task = await findOwnTask(taskId);
  requireMovable(task);
  sameAccount();
  const { targets, sourceIsHost, wakeable } = await moveTargets(task, current);
  const listed = targets.find(item => item.device.deviceId === targetDeviceId) ?? unavailable('没有找到这台电脑，或任务本来就在那里。');
  const asleep = listed.unavailable === 'offline' && wakeable.has(targetDeviceId);
  sameAccount();
  if (asleep) await wakeMoveTarget(listed.device);
  sameAccount();
  const target = await checkTaskMoveTarget(task, asleep ? { ...listed.device, online: true } : listed.device);
  sameAccount();
  const { moveInfo } = await requestTaskMove(task, { action: 'move-info', sessionId: task.id }).catch(moveFailure);
  const reason = moveBlock(task, target, moveInfo ?? null, sourceIsHost);
  if (reason) throw new AppActionError('TARGET_NOT_AVAILABLE', `这台电脑现在不能接收任务（${reason}）。`);
  if (targetProject && !target.projects.includes(targetProject)) throw new AppActionError('PROJECT_NOT_FOUND', '目标电脑上没有这个项目。');
  if (moveInfo?.blocked) moveFailure(new Error(moveInfo.blocked));
  if (!current()) accountChanged();
  sameAccount();
  await startTaskMove(task, targetDeviceId, targetProject ?? null, {
    autoContinue: autoContinue ?? readTaskMoveAutoContinue(),
    ...(moveInfo?.running ? { whenRunning: moveInfo.queued ? 'wait' : whenRunning ?? 'wait' } : {}),
  }, current).catch(moveFailure);
  if (!current()) accountChanged();
  sameAccount();
  const view = await readMove(task);
  if (view.state === 'failed' && view.error) throw new AppActionError(view.error.code, view.error.message);
  if (view.state === 'none') throw new AppActionError('NOT_CONFIRMED', '还没能确认移动已经开始，请用 task.read-move 再查一次。');
  return { ...view, note: '移动在后台进行，完成前任务还在原来的电脑上。' };
}

async function changeMove(taskId: string, action: 'retry' | 'cancel') {
  const sameAccount = pinAccount();
  sameAccount();
  const task = await findOwnTask(taskId);
  sameAccount();
  const { state, cancellable } = await readMove(task);
  const stuck = state === 'confirming' || state === 'interrupted';
  if (action === 'retry' && !stuck) throw new AppActionError('NOT_AVAILABLE', '没有中断的移动；已经失败的请用 task.move 重新移动。');
  if (action === 'cancel' && !stuck && state !== 'waiting' && !(state === 'moving' && cancellable))
    throw new AppActionError('NOT_AVAILABLE', '现在没有可以取消的移动。');
  sameAccount();
  await requestTaskMove(task, { action, sessionId: task.id }).catch(moveFailure);
  sameAccount();
  return readMove(task);
}

function archiveTarget({ directory, remoteHostId, archived }: Args<'project.set-archived'>): ProjectArchiveTarget {
  return { directory, remoteHostId: remoteHostId ?? null, deviceId: null, action: archived ? 'archive' : 'unarchive' };
}

async function archiveMembers(target: ProjectArchiveTarget, current: () => boolean) {
  const preview = await requestProjectArchive(target, { operation: 'preview' });
  if (!current()) accountChanged();
  if (!Array.isArray(preview)) throw new AppActionError('REQUEST_FAILED', '没能读取这个项目的任务。');
  const members = (preview as ProjectArchiveMember[]).filter(({ id }) => {
    const row = sessionsStore.findById(id);
    return !row || isTaskListSession(row);
  });
  if (!members.length) throw new AppActionError('NO_MATCHING_TASKS', target.action === 'archive'
    ? '这个项目没有可归档的任务，也可能路径不对。' : '这个项目没有已归档的任务，也可能路径不对。');
  const skipped = { running: 0, pinned: 0, takenOver: 0, unknown: 0 };
  const ready: ProjectArchiveMember[] = [];
  for (const member of members) {
    const reason = member.blocked ?? (target.action === 'archive' && api().hostClientMode ? await archiveBlockReason(member) : null);
    if (!reason) ready.push(member);
    else skipped[reason === 'attached' ? 'takenOver' : reason === 'unavailable' ? 'unknown' : reason]++;
  }
  return { ready, skipped };
}

async function previewArchive(args: Args<'project.preview-archive'>) {
  const { current } = signedInOwner();
  const { ready, skipped } = await archiveMembers(archiveTarget(args), current);
  if (!args.archived) return { tasks: ready.length, skipped };
  const worktrees = await summarizeWorktreesForRemoval(ready, 'archive');
  return {
    tasks: ready.length, skipped, scheduleWarning: await archiveScheduleWarningMany(i18n.t, ready) || null,
    worktrees: { unsavedChanges: worktrees.dirtyCount, unfinishedGitOperation: worktrees.gitOperationCount, unknown: worktrees.unverifiedCount },
  };
}

async function setProjectArchived(args: Args<'project.set-archived'>) {
  const sameAccount = pinAccount();
  const { generation, current } = signedInOwner();
  const target = archiveTarget(args);
  sameAccount();
  const { ready, skipped } = await archiveMembers(target, current);
  const changedTaskIds: string[] = [];
  const failedTaskIds: string[] = [];
  const patchLocal = (id: string, patch: Partial<Session>) => sessionsStore.patchLocal(id, patch);
  for (const { id } of ready) {
    if (!current()) accountChanged();
    try {
      sameAccount();
      const receipt = await applyProjectArchive(target, id, generation, patchLocal);
      if (receipt === 'updated') changedTaskIds.push(id);
      else if (receipt === 'changed') failedTaskIds.push(id);
      else skipped[receipt === 'attached' ? 'takenOver' : receipt]++;
    } catch {
      failedTaskIds.push(id);
    }
  }
  sameAccount();
  emitRefresh();
  if (!changedTaskIds.length) throw new AppActionError('NOT_APPLIED', `没有任务被${args.archived ? '归档' : '恢复'}：${ready.length} 个可处理，${failedTaskIds.length} 个失败。`);
  return { complete: failedTaskIds.length === 0, changedTaskIds, failedTaskIds, skipped };
}

const notifyFilterChanged = (key: string) => window.dispatchEvent(new StorageEvent('storage', { key }));

function knownSessions(): Session[] {
  const local = new Map((['active', 'archived', 'all'] as const)
    .flatMap(status => sessionsStore.getByFilter(status) ?? []).map(session => [session.id, session]));
  return [...local.values(), ...remoteProjectsStore.getVisibleMergedRemoteSessions()].filter(session => session.status !== 'deleted');
}

async function knownProjects(): Promise<string[]> {
  const registered = (await api().localDb.recentWorkdirs.list()).map(row => projectIdentityKey('local', row.path, null));
  const hidden = new Set(api().sidebarSettings.loadSnapshot().hiddenProjectKeys);
  return [...new Set([...registered, ...knownSessions().filter(session => session.workspaceKind !== 'dialogue')
    .flatMap(session => projectIdentityKeyForSession(session) ?? [])])].filter(key => !hidden.has(key));
}

const knownHarnesses = () => [...new Set<string>([...filters.BUILTIN_HARNESS_KEYS, ...knownSessions().map(filters.sessionHarnessKey)])];

function taskList(owner: string, view: TaskListMode) {
  const creators = filters.loadCreators(owner, view);
  return {
    view, shownView: getTaskListMode(), status: filters.loadStatus(),
    projects: filters.loadProjects(owner, view), harnesses: filters.loadVendor(view), lastActivity: filters.loadLastActivity(view),
    teammateTasks: creators === 'all' ? 'show' : creators === 'none' ? 'hide' : { onlyTeammates: creators.length },
    pluginTasks: filters.loadPluginSources(owner, view),
    hideAutomations: filters.loadHideAutomations(view), hideChatApps: filters.loadHideIm(view),
    hideTaskCreated: filters.loadHideTaskCreated(view), hideGroupChat: filters.loadHideGroupChat(view),
    hideEmptyProjects: filters.loadHideEmptyProjects(view),
    groupBy: filters.loadGroupBy(), groupDialogue: filters.loadGroupDialogue(), groupAutomations: filters.loadGroupAutomation(),
    groupChatApps: filters.loadGroupIm(), groupPlugins: filters.loadGroupPlugin(), groupComputers: filters.loadGroupDevice(),
    sortBy: filters.loadSortBy(), pinnedSortBy: filters.loadPinnedSortBy(), projectOrder: filters.loadProjectOrder(),
    taskInfo: filters.loadTaskInfoFields(view),
  };
}

const ownerId = () => signedInOwner().generation.dataOwnerId ?? unavailable('请先登录 Cindy。');

async function resolveProjects(projects: string[]): Promise<string[]> {
  const known = await knownProjects();
  return [...new Set(projects.map(project => {
    if (project === filters.DIALOGUE_FILTER_KEY) return project;
    const key = known.find(item => item === project || item === projectIdentityKey('local', project, null));
    if (!key) throw new AppActionError('PROJECT_NOT_FOUND', `没有找到项目：${project}`);
    return key;
  }))];
}

async function updateTaskList({ view = getTaskListMode(), ...changes }: Args<'task-list.update'>) {
  const sameAccount = pinAccount();
  const { current } = signedInOwner();
  const owner = ownerId();
  const { projects } = changes;
  const harnesses = Array.isArray(changes.harnesses) ? [...new Set(changes.harnesses)] : changes.harnesses;
  const taskInfo = changes.taskInfo && [...new Set(changes.taskInfo)];
  sameAccount();
  const selected = projects && projects !== 'all' ? await resolveProjects(projects) : projects;
  const missing = harnesses && harnesses !== 'all' ? harnesses.find(key => !knownHarnesses().includes(key)) : undefined;
  if (missing) throw new AppActionError('HARNESS_NOT_FOUND', `没有找到引擎：${missing}`);
  if (!current()) accountChanged();
  const ownerKey = (key: string) => sidebarOwnerStorageKey(sidebarModeKey(key, view), owner);
  const save = <T>(value: T | undefined, key: string, persist: (value: T) => unknown) => {
    if (value === undefined) return;
    persist(value);
    notifyFilterChanged(key);
  };
  sameAccount();
  save(changes.status, filters.STATUS_KEY, filters.persistStatus);
  sameAccount();
  save(selected, ownerKey(filters.PROJECTS_KEY), value => filters.persistProjects(value, owner, view));
  sameAccount();
  save(harnesses, sidebarModeKey(filters.VENDOR_KEY, view), value => filters.persistVendor(value, view));
  sameAccount();
  save(changes.lastActivity, sidebarModeKey(filters.LAST_ACTIVITY_KEY, view), value => filters.persistLastActivity(value, view));
  sameAccount();
  save(changes.teammateTasks, ownerKey(filters.CREATORS_KEY), value => filters.persistCreators(value === 'show' ? 'all' : 'none', owner, view));
  sameAccount();
  save(changes.pluginTasks, filters.pluginSourcesStorageKey(owner, view), value => filters.persistPluginSources(owner, view, value));
  sameAccount();
  save(changes.hideAutomations, filters.HIDE_AUTOMATIONS_KEYS[view], value => filters.persistHideAutomations(value, view));
  sameAccount();
  save(changes.hideChatApps, filters.HIDE_IM_KEYS[view], value => filters.persistHideIm(value, view));
  sameAccount();
  save(changes.hideTaskCreated, filters.HIDE_TASK_CREATED_KEYS[view], value => filters.persistHideTaskCreated(value, view));
  sameAccount();
  save(changes.hideGroupChat, filters.HIDE_GROUP_CHAT_KEYS[view], value => filters.persistHideGroupChat(value, view));
  sameAccount();
  save(changes.hideEmptyProjects, sidebarModeKey(filters.HIDE_EMPTY_PROJECTS_KEY, view), value => filters.persistHideEmptyProjects(value, view));
  sameAccount();
  save(changes.groupBy, filters.GROUP_BY_KEY, filters.persistGroupBy);
  sameAccount();
  save(changes.groupDialogue, filters.GROUP_DIALOGUE_KEY, filters.persistGroupDialogue);
  sameAccount();
  save(changes.groupAutomations, filters.GROUP_AUTOMATION_KEY, filters.persistGroupAutomation);
  sameAccount();
  save(changes.groupChatApps, filters.GROUP_IM_KEY, filters.persistGroupIm);
  sameAccount();
  save(changes.groupPlugins, filters.GROUP_PLUGIN_KEY, filters.persistGroupPlugin);
  sameAccount();
  save(changes.groupComputers, filters.GROUP_DEVICE_KEY, filters.persistGroupDevice);
  sameAccount();
  save(changes.sortBy, filters.SORT_BY_KEY, filters.persistSortBy);
  sameAccount();
  save(changes.pinnedSortBy, filters.PINNED_SORT_BY_KEY, filters.persistPinnedSortBy);
  sameAccount();
  save(changes.projectOrder, filters.PROJECT_ORDER_KEY, filters.persistProjectOrder);
  sameAccount();
  save(taskInfo, sidebarModeKey(filters.TASK_INFO_KEY, view), value => filters.persistTaskInfoFields(value, view));
  const next = taskList(owner, view);
  const wanted: Record<string, unknown> = { ...changes, projects: selected, harnesses, taskInfo };
  const comparable = (value: unknown) => JSON.stringify(Array.isArray(value) ? [...value].sort() : value);
  requireApplied(Object.entries(wanted).every(([key, value]) => value === undefined
    || comparable(value) === comparable((next as Record<string, unknown>)[key])));
  return next;
}

async function resetTaskList({ view = getTaskListMode() }: Args<'task-list.reset-filters'>) {
  const owner = ownerId();
  return updateTaskList({
    view, projects: 'all', harnesses: 'all', lastActivity: 'all', pluginTasks: 'all',
    ...(filters.loadCreators(owner, view) === 'none' ? {} : { teammateTasks: 'show' as const }),
  });
}

function shareFailure(context: 'join' | 'operation' = 'operation') {
  return (error: unknown): never => {
    if (error instanceof AppActionError) throw error;
    throw new AppActionError(extractIpcError(error)?.code ?? 'REQUEST_FAILED', i18n.t(sharedTaskErrorKey(error, context)));
  };
}

const shareAccount = <T>(command: Parameters<typeof window.electronAPI.sharedTask.account>[0]) =>
  api().sharedTask.account(command).catch(shareFailure()) as Promise<T>;

async function listShares() {
  const { current } = signedInOwner();
  const { devices } = await api().deviceLink.listDevices().catch(() => ({ devices: null }));
  const [owned, joined] = await Promise.all([
    shareAccount<SharedTaskOwnedItem[]>({ action: 'owned' }).then(items => filterVisibleSharedTasks(items, current, { devices })),
    shareAccount<SharedTaskListItem[]>({ action: 'list' }).then(items => filterVisibleSharedTasks(items, current, { devices })),
  ]);
  if (!current()) accountChanged();
  return { owned: excludeClosedOwnedShares(owned), joined };
}

export async function findShare(sharedTaskId: string): Promise<{ owned?: SharedTaskOwnedItem; joined?: SharedTaskListItem }> {
  const shares = await listShares();
  const owned = shares.owned.find(item => item.sharedTaskId === sharedTaskId);
  const joined = shares.joined.find(item => item.sharedTaskId === sharedTaskId);
  if (!owned && !joined) throw new AppActionError('SHARED_TASK_NOT_FOUND', '没有找到这个共享任务，可能已经结束。');
  return { owned, joined };
}

async function findOwnedShare(sharedTaskId: string): Promise<SharedTaskOwnedItem> {
  return (await findShare(sharedTaskId)).owned ?? unavailable('这是别人发起的共享任务，只有发起人能这样做。');
}

const shareSummary = (item: SharedTaskListItem) => ({
  sharedTaskId: item.sharedTaskId, taskId: item.sessionId, title: item.title, hostDeviceId: item.hostDeviceId,
  computer: remoteProjectsStore.getDeviceName(item.hostDeviceId) ?? null,
});

function shareDetail(detail: SharedTaskDetail) {
  return {
    sharedTaskId: detail.sharedTaskId, taskId: detail.sessionId, title: detail.title, status: detail.status,
    members: detail.memberLabels.map(({ memberId, displayName, joinedAt }) => ({ memberId, name: displayName, joinedAt })),
  };
}

export const readShare = (sharedTaskId: string) => shareAccount<SharedTaskDetail>({ action: 'get', sharedTaskId });
const shareDevice = (item: SharedTaskOwnedItem) => item.local ? undefined : item.hostDeviceId;

async function hostShare<T>(deviceId: string | null | undefined, command: Parameters<typeof requestSharedTaskHost>[1]): Promise<T> {
  try {
    if (deviceId) await api().deviceLink.openLink(deviceId);
    return await requestSharedTaskHost(deviceId, command) as T;
  } catch (error) {
    return shareFailure()(error);
  }
}

async function startShare({ taskId }: Args<'shared-task.start'>) {
  const sameAccount = pinAccount();
  const { current } = signedInOwner();
  sameAccount();
  const task = await findOwnTask(taskId);
  if (task.status !== 'active') unavailable('已归档的任务不能共享。');
  const deviceId = task.deviceLinkDeviceId;
  const state = () => hostShare<SharedTaskHostState>(deviceId, { action: 'state', sessionId: task.id });
  sameAccount();
  const before = await state();
  if (!before.available) unavailable('任务所在的电脑不支持共享，请先更新那台电脑上的 Cindy。');
  if (before.detail?.status === 'active') return { alreadyShared: true, ...shareDetail(before.detail) };
  if (!current()) accountChanged();
  sameAccount();
  await hostShare(deviceId, { action: 'open', sessionId: task.id });
  announceSharedTasksChanged();
  sameAccount();
  const { detail } = await state();
  if (detail?.status !== 'active') throw new AppActionError('NOT_CONFIRMED', '还没能确认共享已经开启，请稍后再查。');
  sameAccount();
  return { alreadyShared: false, ...shareDetail(detail) };
}

async function closeShares({ sharedTaskIds }: Args<'shared-task.close'>) {
  const { current } = signedInOwner();
  const { owned } = await listShares();
  const targets = [...new Set(sharedTaskIds)].map(id => owned.find(item => item.sharedTaskId === id)
    ?? (() => { throw new AppActionError('SHARED_TASK_NOT_FOUND', '没有找到其中一个由用户发起的共享，可能已经结束；这次没有取消任何共享。'); })());
  const closed: SharedTaskOwnedItem[] = [];
  const failed: string[] = [];
  for (const item of targets) {
    const succeeded = await closeOwnedSharedTask(item.sharedTaskId, shareDevice(item), current).catch(() => false);
    if (!current()) accountChanged();
    if (succeeded) closed.push(item);
    else failed.push(item.sharedTaskId);
  }
  recordOwnedShareClosures(closed);
  if (closed.length) announceSharedTasksChanged();
  else throw new AppActionError('NOT_CONFIRMED', '没能确认共享已经取消，请先用 shared-task.list 查看。');
  return { closed: closed.map(item => item.sharedTaskId), failed } satisfies { closed: SharedTaskCloseResult['closed']; failed: string[] };
}

async function joinShare({ invitation }: Args<'shared-task.join'>) {
  const sameAccount = pinAccount();
  const { current } = signedInOwner();
  sameAccount();
  const joined = await joinSharedTask(invitation, sharedTaskAccountName(getAccountActions()?.user?.name), current).catch(shareFailure('join'));
  if (!joined) accountChanged();
  if (!joined.visible) throw new AppActionError('INVITATION_UNAVAILABLE', i18n.t('sharedTask.invitationUnavailable'));
  sameAccount();
  return shareDetail(joined.detail);
}

async function leaveShare({ sharedTaskId }: Args<'shared-task.leave'>) {
  const { current } = signedInOwner();
  const { joined } = await findShare(sharedTaskId);
  if (!joined) unavailable('这是用户自己发起的共享，要结束它请取消共享。');
  await leaveSharedTask(sharedTaskId).catch(shareFailure());
  if (!current()) accountChanged();
  disconnectSharedTaskPeer(sharedTaskHostPeer(sharedTaskId, joined.hostDeviceId));
  announceSharedTasksChanged();
  return { left: shareSummary(joined) };
}

async function guestDelegation(allowed?: boolean) {
  const settings = await shareAccount<SharedTaskSettings>({ action: 'settings', ...(allowed === undefined ? {} : { guestDelegation: allowed }) });
  return { guestDelegationAllowed: settings.guestDelegation };
}

async function setImportFolder({ taskId, directory }: Args<'session-import.set-folder'>) {
  const sameAccount = pinAccount();
  const { current } = signedInOwner();
  sameAccount();
  const task = await findOwnTask(taskId);
  if (task.deviceLinkDeviceId) unavailable('只能处理导入到这台电脑的任务。');
  sameAccount();
  await askRepositoryTrust(directory);
  if (!current()) accountChanged();
  sameAccount();
  await api().localDb.sessionImport.relocate(task.id, directory);
  sameAccount();
  emitRefresh();
  sameAccount();
  const next = await sessionService.get(task.id);
  return { taskId: next.id, title: next.title, directory: next.workingDir };
}

export const tasksHandlers: AppActionHandlers<typeof tasksActions> = {
  'task.read-state': async ({ taskId }) => readState(await findTask(taskId)),
  'task.set-muted': setMuted,
  'task.set-unread': setUnread,
  'task.open-window': async ({ taskId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const task = await findTask(taskId);
    sameAccount();
    await api().maker.openSessionInNewWindow(task.id, task.deviceLinkDeviceId);
    return { opened: task.id };
  },

  'task.list-move-targets': listMoveTargets,
  'task.move': moveTask,
  'task.read-move': async ({ taskId }) => readMove(await findTask(taskId)),
  'task.retry-move': ({ taskId }) => changeMove(taskId, 'retry'),
  'task.cancel-move': ({ taskId }) => changeMove(taskId, 'cancel'),

  'project.list-hidden': async () => ({
    projects: api().sidebarSettings.loadSnapshot().hiddenProjectKeys.map(key => key.replace(/^local:/, '')),
    note: '要放回侧边栏，用 create_project 传入同一个路径。',
  }),
  'project.preview-archive': previewArchive,
  'project.set-archived': setProjectArchived,

  'task-list.read': async ({ view = getTaskListMode() }) => ({
    ...taskList(ownerId(), view), availableProjects: await knownProjects(), availableHarnesses: knownHarnesses(),
  }),
  'task-list.show': async ({ view }) => {
    setTaskListMode(view);
    requireApplied(getTaskListMode() === view);
    return { shownView: view };
  },
  'task-list.update': updateTaskList,
  'task-list.reset-filters': resetTaskList,

  'shared-task.list': async () => {
    const { owned, joined } = await listShares();
    return { owned: owned.map(item => ({ ...shareSummary(item), onThisComputer: item.local })), joined: joined.map(shareSummary) };
  },
  'shared-task.read': async ({ sharedTaskId }) => {
    const { owned } = await findShare(sharedTaskId);
    return { startedByUser: owned !== undefined, ...shareDetail(await readShare(sharedTaskId)) };
  },
  'shared-task.start': startShare,
  'shared-task.create-invite': async ({ sharedTaskId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const share = await findOwnedShare(sharedTaskId);
    sameAccount();
    const { invitation, invitationLink } = await hostShare<{ invitation: string; invitationLink?: string }>(
      shareDevice(share), { action: 'invite', sharedTaskId });
    return { title: share.title, invitation: invitationLink ?? invitation, note: '拿到它的人都能加入，只交给用户指定的人。' };
  },
  'shared-task.remove-member': async ({ sharedTaskId, memberId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const share = await findOwnedShare(sharedTaskId);
    sameAccount();
    const member = (await readShare(sharedTaskId)).memberLabels.find(item => item.memberId === memberId);
    if (!member) throw new AppActionError('MEMBER_NOT_FOUND', '这个共享任务里没有这位访客。');
    sameAccount();
    await hostShare(shareDevice(share), { action: 'remove', sharedTaskId, memberId });
    sameAccount();
    const detail = await readShare(sharedTaskId);
    if (detail.memberLabels.some(item => item.memberId === memberId))
      throw new AppActionError('NOT_CONFIRMED', '还没能确认访客已被移除，请稍后再查。');
    sameAccount();
    return { removed: member.displayName, ...shareDetail(detail) };
  },
  'shared-task.close': closeShares,
  'shared-task.join': joinShare,
  'shared-task.leave': leaveShare,
  'shared-task.reconnect': async ({ sharedTaskId }) => {
    const sameAccount = pinAccount();
    if (api().hostClientMode) unavailable();
    sameAccount();
    if (sharedTaskId) await findShare(sharedTaskId);
    sameAccount();
    await shareAccount({ action: 'retry', ...(sharedTaskId ? { sharedTaskId } : {}) });
    return { status: 'requested', note: '已请求重新连接，是否连上请稍后再查。' };
  },
  'shared-task.read-settings': () => guestDelegation(),
  'shared-task.set-guest-delegation': async ({ allowed }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const settings = await guestDelegation(allowed);
    requireApplied(settings.guestDelegationAllowed === allowed);
    return settings;
  },

  'session-import.cancel': async ({ requestId }) => {
    const sameAccount = pinAccount();
    const { sessionImport } = api().localDb;
    sameAccount();
    const job = await sessionImport.status(requestId);
    if (!job) throw new AppActionError('IMPORT_NOT_FOUND', '没有找到这次导入。');
    if (job.status !== 'running') throw new AppActionError('NOT_AVAILABLE', '这次导入已经结束，不需要停止。');
    sameAccount();
    if (!await sessionImport.cancel(requestId)) throw new AppActionError('NOT_APPLIED', '没能停止这次导入，它可能刚刚结束。');
    sameAccount();
    const next = await sessionImport.status(requestId);
    return { requestId, status: next?.status === 'running' ? 'stopping' : next?.status ?? 'cancelled',
      imported: next?.items.filter(item => item.status === 'ready' || item.status === 'action').length ?? null };
  },
  'session-import.set-folder': setImportFolder,
};
