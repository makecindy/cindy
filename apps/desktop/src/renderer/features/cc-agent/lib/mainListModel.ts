import { projectKeyComparisonKey, type ProjectKeyComparisonScope } from '../../../../shared/projectKeys';
import { normalizeWorkingDirForStorage, workingDirComparisonKey } from '../../../../shared/workingDir';
import { groupingWorktreeRoot } from '@cindy/maker-shared/worktree-paths';
import type { Session } from '@/lib/ccAgent.types';
import { withProjectSessions } from './projectGrouping';
import { CINDY_MAKE_ENABLED } from '@cindy/maker-shared/cindy-make-feature';
import { belongsInImSidebarGroup, isImSidebarSession } from '@cindy/maker-shared/session-list';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { sessionRowKey } from '../sidebar/sessionRowKey';
import { isCindyMakeFamilySource } from '../../../../shared/cindyMakeMerge';
import {
  MACHINE_ALL,
  MACHINE_LOCAL,
  type MachineSelection,
} from '@/features/device-link/selectedMachineStore';

import { LIVE_TASK_PRIORITY, liveTaskPriorityRank } from '../../../../shared/liveTaskPriority';
import type { FilterProjectOrder, FilterGroupBy, FilterSortBy } from '../hooks/helpers/sidebarFilterCore';
import {
  normalizeManualProjectOrder,
  reconcileManualSessionOrder,
} from '../hooks/helpers/sidebarFilterCore';
import {
  getAutomationSidebarGroupInfo,
  groupAutomationSidebarEntries,
  type AutomationScheduleSessionInfo,
  type SidebarSessionEntry,
} from './automationSidebarGrouping';
import { sessionActivityMs, sessionCreatedMs } from './dateSessionGrouping';
import type { ProjectNode } from './projectGrouping';

export interface ProjectWorktreeGroup {
  key: string;
  path: string;
  name: string;
  sessions: Session[];
}

export type MainListEntry =
  | {
      kind: 'project';
      project: ProjectNode;
      worktreeGroups?: ProjectWorktreeGroup[];
      directSessions?: Session[];
    }
  | { kind: 'dialogue-group'; sessions: Session[] }
  | { kind: 'plugin-group'; sessions: Session[] }
  | { kind: 'cindy-make-group'; sessions: Session[] }
  | { kind: 'automations-group'; sessions: Session[] }
  | { kind: 'im-group'; sessions: Session[] }
  | SidebarSessionEntry;

export interface MainListPriorityContext {
  runningSessionIds: ReadonlySet<string>;
  runningActivityAtByRow?: ReadonlyMap<string, number>;
  remoteRunningRows?: ReadonlySet<string>;
  remotePriorityByRow?: ReadonlyMap<string, number>;
  remoteUnreadScheduleRows?: ReadonlySet<string>;
  remoteWaitingRows?: ReadonlySet<string>;
  attentionSessionIds: ReadonlySet<string>;
  waitingSessionIds?: ReadonlySet<string>;
  heldPriorityRanks?: ReadonlyMap<string, number>;
  recentlyViewedAtMs?: ReadonlyMap<string, number>;
}

const EMPTY_PRIORITY_CONTEXT: MainListPriorityContext = {
  runningSessionIds: new Set<string>(),
  attentionSessionIds: new Set<string>(),
};

export function naturalPriorityRankForId(
  sessionId: string,
  ctx: Pick<
    MainListPriorityContext,
    'runningSessionIds' | 'attentionSessionIds' | 'waitingSessionIds'
  >,
): number {
  const waiting = ctx.waitingSessionIds?.has(sessionId) === true;
  const unread = ctx.attentionSessionIds.has(sessionId) && !waiting;
  return liveTaskPriorityRank({
    waiting,
    unread,
    running: ctx.runningSessionIds.has(sessionId),
  });
}

export function sessionNaturalPriorityRank(session: Session, ctx: MainListPriorityContext): number {
  const remotePriority = session.deviceLinkDeviceId ? ctx.remotePriorityByRow?.get(sessionRowKey(session)) : undefined;
  return remotePriority ?? naturalPriorityRankForId(session.id, ctx);
}

function viewedPriorityRank(natural: number, held: number | undefined): number {
  if (natural === LIVE_TASK_PRIORITY.running) return natural;
  return held === undefined ? natural : Math.min(natural, held);
}

export function sessionPriorityRank(session: Session, ctx: MainListPriorityContext): number {
  const natural = sessionNaturalPriorityRank(session, ctx);
  const held = ctx.heldPriorityRanks?.get(session.id);
  return viewedPriorityRank(natural, held);
}

export interface ViewedPriorityHoldState {
  prevViewedId?: string;
  heldPriorityRanks: Map<string, number>;
  recentlyViewedAtMs: Map<string, number>;
}

export function advanceViewedPriorityHold(
  state: ViewedPriorityHoldState,
  viewedSessionId: string | undefined,
  ctx: Pick<
    MainListPriorityContext,
    'runningSessionIds' | 'attentionSessionIds' | 'waitingSessionIds'
  >,
  nowMs: number,
): ViewedPriorityHoldState {
  if (state.prevViewedId && state.prevViewedId !== viewedSessionId) {
    if (state.heldPriorityRanks.get(state.prevViewedId) === LIVE_TASK_PRIORITY.unread) {
      state.recentlyViewedAtMs.set(state.prevViewedId, nowMs);
    }
    state.heldPriorityRanks.delete(state.prevViewedId);
  }
  if (viewedSessionId) {
    const natural = naturalPriorityRankForId(viewedSessionId, ctx);
    const held = state.heldPriorityRanks.get(viewedSessionId);
    state.heldPriorityRanks.set(viewedSessionId, viewedPriorityRank(natural, held));
  }
  state.prevViewedId = viewedSessionId;
  return state;
}

export function holdViewedPriorityRank(
  state: ViewedPriorityHoldState,
  sessionId: string,
  ctx: Pick<
    MainListPriorityContext,
    'runningSessionIds' | 'attentionSessionIds' | 'waitingSessionIds'
  >,
): void {
  const natural = naturalPriorityRankForId(sessionId, ctx);
  const held = state.heldPriorityRanks.get(sessionId);
  state.heldPriorityRanks.set(sessionId, viewedPriorityRank(natural, held));
}

function isSessionCurrentlyRunning(session: Session, ctx: MainListPriorityContext): boolean {
  if (session.deviceLinkDeviceId) {
    const rowKey = sessionRowKey(session);
    if (ctx.remoteRunningRows !== undefined) {
      return ctx.remoteRunningRows.has(rowKey);
    }
    const remotePriority = ctx.remotePriorityByRow?.get(rowKey);
    if (remotePriority !== undefined) return remotePriority === LIVE_TASK_PRIORITY.running;
    return ctx.runningSessionIds.has(session.id);
  }
  return ctx.runningSessionIds.has(session.id);
}

export function sessionRecencyMs(
  session: Session,
  ctx: MainListPriorityContext = EMPTY_PRIORITY_CONTEXT,
): number {
  const persisted = sessionActivityMs(session);
  if (!isSessionCurrentlyRunning(session, ctx)) return persisted;
  const liveRunningAt = ctx.runningActivityAtByRow?.get(sessionRowKey(session));
  if (typeof liveRunningAt !== 'number' || !Number.isFinite(liveRunningAt) || liveRunningAt <= 0) {
    return persisted;
  }
  return Math.max(persisted, liveRunningAt);
}

export function sessionPriorityRecencyMs(
  session: Session,
  ctx: MainListPriorityContext,
  rank = sessionPriorityRank(session, ctx),
): number {
  const recency = sessionRecencyMs(session, ctx);
  if (rank !== LIVE_TASK_PRIORITY.rest) {
    return recency;
  }
  const viewedAt = ctx.recentlyViewedAtMs?.get(session.id) ?? 0;
  return Math.max(recency, viewedAt);
}

export function getMainListEntrySessions(entry: MainListEntry): readonly Session[] {
  if (entry.kind === 'project') return entry.project.sessions;
  if (
    entry.kind === 'dialogue-group' ||
    entry.kind === 'plugin-group' ||
    entry.kind === 'cindy-make-group' ||
    entry.kind === 'automations-group' ||
    entry.kind === 'im-group'
  ) {
    return entry.sessions;
  }
  if (entry.kind === 'automation-group') return entry.group.sessions;
  return [entry.session];
}

function entryTimeMs(
  entry: MainListEntry,
  sortBy: FilterSortBy = 'recency',
  ctx: MainListPriorityContext = EMPTY_PRIORITY_CONTEXT,
): number {
  const sessions = getMainListEntrySessions(entry);
  let max = 0;
  for (const s of sessions) {
    const ms = sortBy === 'created' ? sessionCreatedMs(s) : sessionRecencyMs(s, ctx);
    if (ms > max) max = ms;
  }
  return max;
}

interface PriorityKey {
  rank: number;
  time: number;
}

function comparePriorityKeys(a: PriorityKey, b: PriorityKey): number {
  return a.rank - b.rank || b.time - a.time;
}

export function createGroupPriorityComparator<T>(
  sessionsFor: (group: T) => readonly Session[],
  ctx: MainListPriorityContext,
): (a: T, b: T) => number {
  const keys = new Map<T, PriorityKey>();
  const keyFor = (group: T): PriorityKey => {
    const cached = keys.get(group);
    if (cached) return cached;
    const key: PriorityKey = { rank: LIVE_TASK_PRIORITY.rest, time: 0 };
    for (const session of sessionsFor(group)) {
      const rank = sessionPriorityRank(session, ctx);
      const time = sessionPriorityRecencyMs(session, ctx, rank);
      if (rank < key.rank) key.rank = rank;
      if (time > key.time) key.time = time;
    }
    keys.set(group, key);
    return key;
  };
  return (a, b) => comparePriorityKeys(keyFor(a), keyFor(b));
}

export function sortSessionsForMainList(
  sessions: readonly Session[],
  sortBy: FilterSortBy,
  ctx: MainListPriorityContext = EMPTY_PRIORITY_CONTEXT,
): Session[] {
  if (sortBy === 'priority') {
    if (sessions.length < 2) return sessions.slice();
    return sessions
      .map((session) => {
        const rank = sessionPriorityRank(session, ctx);
        return { session, rank, time: sessionPriorityRecencyMs(session, ctx, rank) };
      })
      .sort(comparePriorityKeys)
      .map(({ session }) => session);
  }
  if (sortBy === 'created') {
    return sessions
      .map((session, index) => ({ session, index, createdAt: sessionCreatedMs(session) }))
      .sort(
        (a, b) =>
          b.createdAt - a.createdAt ||
          a.session.id.localeCompare(b.session.id) ||
          a.index - b.index,
      )
      .map(({ session }) => session);
  }
  return sessions
    .map((session, index) => ({ session, index, activityAt: sessionRecencyMs(session, ctx) }))
    .sort((a, b) => b.activityAt - a.activityAt || a.index - b.index)
    .map(({ session }) => session);
}

export function sortProjectSessionsForMainList(
  sessions: readonly Session[],
  sortBy: FilterSortBy,
  manualOrder: readonly string[] | undefined,
  ctx: MainListPriorityContext = EMPTY_PRIORITY_CONTEXT,
  scheduleSessionIndex?: ReadonlyMap<string, AutomationScheduleSessionInfo>,
): Session[] {
  if (sortBy !== 'manual') return sortSessionsForMainList(sessions, sortBy, ctx);
  const fallback = sortSessionsForMainList(sessions, 'recency', ctx);
  if (!manualOrder || manualOrder.length === 0) return fallback;
  const fallbackKeys = fallback.map(sessionRowKey);
  const byKey = new Map(fallback.map((session) => [sessionRowKey(session), session]));
  const groupKeyBySessionKey = new Map<string, string>();
  for (const session of sessions) {
    const info = getAutomationSidebarGroupInfo(session, scheduleSessionIndex);
    if (info) groupKeyBySessionKey.set(sessionRowKey(session), info.key);
  }
  const groupKeyOf =
    groupKeyBySessionKey.size > 0
      ? (key: string) => groupKeyBySessionKey.get(key) ?? null
      : undefined;
  return reconcileManualSessionOrder(manualOrder, fallbackKeys, groupKeyOf).flatMap((key) => {
    const session = byKey.get(key);
    return session ? [session] : [];
  });
}

export interface BuildMainListEntriesInput {
  projects: readonly ProjectNode[];
  dialogues: readonly Session[];
  unclassified?: readonly Session[];
  groupBy: FilterGroupBy;
  groupDialogue: boolean;
  groupAutomation?: boolean;
  groupIm?: boolean;
  groupPlugin?: boolean;
  hideEmptyProjects?: boolean;
  sortBy: FilterSortBy;
  projectOrder?: FilterProjectOrder;
  manualProjectOrder: readonly string[];
  manualSessionOrders?: Readonly<Record<string, readonly string[]>>;
  projectKeyScope?: ProjectKeyComparisonScope;
  priorityContext?: MainListPriorityContext;
  notifications?: ReadonlySet<string>;
  scheduleSessionIndex?: ReadonlyMap<string, AutomationScheduleSessionInfo>;
}

const EMPTY_SESSION_ID_SET: ReadonlySet<string> = new Set<string>();
const EMPTY_MANUAL_SESSION_ORDERS: Readonly<Record<string, readonly string[]>> = {};

export const CINDY_MAKE_GROUP_KEY = 'cindy-make';
export const PLUGINS_GROUP_KEY = 'plugins';
export const AUTOMATIONS_GROUP_KEY = 'automations';
export const IM_GROUP_KEY = 'im';

export function partitionCindyMakeSessions({
  projects,
  dialogues,
  unclassified,
}: {
  projects: readonly ProjectNode[];
  dialogues: readonly Session[];
  unclassified: readonly Session[];
}): {
  projects: ProjectNode[];
  dialogues: Session[];
  unclassified: Session[];
  cindyMake: Session[];
} {
  const cindyMake = new Map<string, Session>();
  const regular = (sessions: readonly Session[]) =>
    sessions.filter((session) => {
      if (!isCindyMakeFamilySource(session.source)) return true;
      cindyMake.set(session.id, session);
      return false;
    });
  const regularProjects = projects.flatMap((project) => {
    const sessions = regular(project.sessions);
    if (sessions.length === project.sessions.length) return [project];
    return sessions.length ? [{ ...project, sessions }] : [];
  });
  const regularDialogues = regular(dialogues);
  const regularUnclassified = regular(unclassified);
  return {
    projects: regularProjects,
    dialogues: regularDialogues,
    unclassified: regularUnclassified,
    cindyMake: [...cindyMake.values()],
  };
}

export function partitionAutomationSessions({
  projects,
  dialogues,
  unclassified,
  scheduleSessionIndex,
}: {
  projects: readonly ProjectNode[];
  dialogues: readonly Session[];
  unclassified: readonly Session[];
  scheduleSessionIndex?: ReadonlyMap<string, AutomationScheduleSessionInfo>;
}): {
  projects: ProjectNode[];
  dialogues: Session[];
  unclassified: Session[];
  automations: Session[];
} {
  const automations = new Map<string, Session>();
  const regular = (sessions: readonly Session[]) =>
    sessions.filter((session) => {
      if (!getAutomationSidebarGroupInfo(session, scheduleSessionIndex)) return true;
      automations.set(sessionRowKey(session), session);
      return false;
    });
  const regularProjects = projects.flatMap((project) => {
    const sessions = regular(project.sessions);
    if (sessions.length === project.sessions.length) return [project];
    return sessions.length || project.isPersistentLocal || project.isPersistentRemote ? [{ ...project, sessions }] : [];
  });
  return {
    projects: regularProjects,
    dialogues: regular(dialogues),
    unclassified: regular(unclassified),
    automations: [...automations.values()],
  };
}

export function partitionImSessions({
  groupByProject,
  projects,
  dialogues,
  unclassified,
}: {
  groupByProject: boolean;
  projects: readonly ProjectNode[];
  dialogues: readonly Session[];
  unclassified: readonly Session[];
}): {
  projects: ProjectNode[];
  dialogues: Session[];
  unclassified: Session[];
  im: Session[];
} {
  const im = new Map<string, Session>();
  const regular = (sessions: readonly Session[], inProjectGroup = false) =>
    sessions.filter((session) => {
      if (!belongsInImSidebarGroup(session, inProjectGroup)) return true;
      im.set(sessionRowKey(session), session);
      return false;
    });
  const regularProjects = projects.flatMap((project) => {
    const sessions = regular(project.sessions, groupByProject);
    if (sessions.length === project.sessions.length) return [project];
    return sessions.length || project.isPersistentLocal || project.isPersistentRemote ? [{ ...project, sessions }] : [];
  });
  return {
    projects: regularProjects,
    dialogues: regular(dialogues),
    unclassified: regular(unclassified),
    im: [...im.values()],
  };
}

export function dialogueGroupActionSessions(
  sessions: readonly Session[],
  {
    groupAutomation = false,
    groupIm = false,
    scheduleSessionIndex,
  }: {
    groupAutomation?: boolean;
    groupIm?: boolean;
    scheduleSessionIndex?: ReadonlyMap<string, AutomationScheduleSessionInfo>;
  } = {},
): Session[] {
  return sessions.filter(
    (session) =>
      session.source !== 'plugin-page' &&
      !isCindyMakeFamilySource(session.source) &&
      !(groupAutomation && getAutomationSidebarGroupInfo(session, scheduleSessionIndex)) &&
      !(groupIm && isImSidebarSession(session)),
  );
}

function isHiddenEmptyTeammateProject(project: ProjectNode): boolean {
  return project.sessions.length === 0 && isTeammateProjectPath(project.workingDir);
}

function sessionWorktreeGroupPath(session: Session): string | null {
  const explicit = session.worktreePath?.trim();
  if (explicit) return normalizeWorkingDirForStorage(explicit) ?? explicit;
  const workingDir = normalizeWorkingDirForStorage(session.workingDir);
  return workingDir ? groupingWorktreeRoot(workingDir) : null;
}

function worktreeGroupName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function buildProjectWorktreeLayout(
  projectKey: string,
  sortedSessions: readonly Session[],
): { directSessions: Session[]; worktreeGroups: ProjectWorktreeGroup[] } {
  const directSessions: Session[] = [];
  const groups = new Map<string, ProjectWorktreeGroup>();
  for (const session of sortedSessions) {
    const path = sessionWorktreeGroupPath(session);
    if (!path) {
      directSessions.push(session);
      continue;
    }
    const identity = workingDirComparisonKey(path, { windows: true }) ?? path;
    const key = `${projectKey}\u0000${identity}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, path, name: worktreeGroupName(path), sessions: [] };
      groups.set(key, group);
    }
    group.sessions.push(session);
  }
  return { directSessions, worktreeGroups: [...groups.values()] };
}

function buildFlatSessionEntries(
  sessions: readonly Session[],
  sortBy: FilterSortBy,
  priorityContext: MainListPriorityContext,
  notifications: ReadonlySet<string>,
  scheduleSessionIndex?: ReadonlyMap<string, AutomationScheduleSessionInfo>,
): SidebarSessionEntry[] {
  const sortedSessions = sortSessionsForMainList(sessions, sortBy, priorityContext);
  return groupAutomationSidebarEntries(sortedSessions, { notifications, scheduleSessionIndex });
}

export function buildMainListEntries({
  projects,
  dialogues,
  unclassified = [],
  groupBy,
  groupDialogue,
  groupAutomation = false,
  groupIm = false,
  groupPlugin = false,
  hideEmptyProjects = false,
  sortBy,
  projectOrder = 'activity',
  manualProjectOrder,
  manualSessionOrders = EMPTY_MANUAL_SESSION_ORDERS,
  projectKeyScope = '',
  priorityContext = EMPTY_PRIORITY_CONTEXT,
  notifications = EMPTY_SESSION_ID_SET,
  scheduleSessionIndex,
}: BuildMainListEntriesInput): MainListEntry[] {
  const ctx = priorityContext;
  const orderedSortBy: FilterSortBy = sortBy === 'manual' ? 'recency' : sortBy;
  const manualSessionOrderByProject = new Map<string, readonly string[]>();
  for (const [projectKey, order] of Object.entries(manualSessionOrders)) {
    const identity = projectKeyComparisonKey(projectKey, projectKeyScope) ?? projectKey;
    if (!manualSessionOrderByProject.has(identity)) {
      manualSessionOrderByProject.set(identity, order);
    }
  }
  if (!CINDY_MAKE_ENABLED) {
    const keep = (session: Session) => !isCindyMakeFamilySource(session.source);
    projects = projects.flatMap((project) => {
      const sessions = project.sessions.filter(keep);
      if (sessions.length === project.sessions.length) return [project];
      return sessions.length ? [{ ...project, sessions }] : [];
    });
    dialogues = dialogues.filter(keep);
    unclassified = unclassified.filter(keep);
  }
  const entries: MainListEntry[] = [];
  const partitioned = partitionCindyMakeSessions({ projects, dialogues, unclassified });
  projects = partitioned.projects;
  dialogues = partitioned.dialogues;
  unclassified = partitioned.unclassified;
  if (partitioned.cindyMake.length) {
    entries.push({
      kind: 'cindy-make-group',
      sessions: sortSessionsForMainList(partitioned.cindyMake, orderedSortBy, ctx),
    });
  }
  if (groupPlugin || groupDialogue) {
    const pluginPages: Session[] = [];
    dialogues = dialogues.filter((session) => {
      if (session.source !== 'plugin-page') return true;
      pluginPages.push(session);
      return false;
    });
    if (pluginPages.length > 0) {
      if (groupPlugin) {
        entries.push({ kind: 'plugin-group', sessions: sortSessionsForMainList(pluginPages, orderedSortBy, ctx) });
      } else {
        unclassified = [...pluginPages, ...unclassified];
      }
    }
  }
  if (groupAutomation) {
    const automationPartition = partitionAutomationSessions({
      projects,
      dialogues,
      unclassified,
      scheduleSessionIndex,
    });
    projects = automationPartition.projects;
    dialogues = automationPartition.dialogues;
    unclassified = automationPartition.unclassified;
    if (automationPartition.automations.length) {
      entries.push({
        kind: 'automations-group',
        sessions: sortSessionsForMainList(automationPartition.automations, orderedSortBy, ctx),
      });
    }
  }
  if (groupIm) {
    const imPartition = partitionImSessions({
      groupByProject: groupBy !== 'flat',
      projects,
      dialogues,
      unclassified,
    });
    projects = imPartition.projects;
    dialogues = imPartition.dialogues;
    unclassified = imPartition.unclassified;
    if (imPartition.im.length) {
      entries.push({
        kind: 'im-group',
        sessions: sortSessionsForMainList(imPartition.im, orderedSortBy, ctx),
      });
    }
  }

  if (groupBy === 'flat') {
    const flatEntries = buildFlatSessionEntries(
      [
        ...projects.flatMap((project) => project.sessions),
        ...dialogues,
        ...unclassified,
      ],
      orderedSortBy,
      ctx,
      notifications,
      scheduleSessionIndex,
    );
    if (!groupDialogue) {
      entries.push(...flatEntries);
    } else {
      const dialogueRowKeys = new Set(dialogues.map(sessionRowKey));
      const groupedDialogues: Session[] = [];
      for (const entry of flatEntries) {
        const sessions = getMainListEntrySessions(entry);
        if (sessions.every((session) => dialogueRowKeys.has(sessionRowKey(session)))) {
          groupedDialogues.push(...sessions);
        } else {
          entries.push(entry);
        }
      }
      if (groupedDialogues.length > 0) {
        entries.push({
          kind: 'dialogue-group',
          sessions: sortSessionsForMainList(groupedDialogues, orderedSortBy, ctx),
        });
      }
    }
    return sortMainListEntries(entries, orderedSortBy, projectOrder, manualProjectOrder, projectKeyScope, ctx);
  }

  for (const project of projects) {
    if ((hideEmptyProjects && project.sessions.length === 0) || isHiddenEmptyTeammateProject(project)) continue;
    const sortedProject = withProjectSessions(
      project,
      sortProjectSessionsForMainList(
        project.sessions,
        sortBy,
        manualSessionOrderByProject.get(
          projectKeyComparisonKey(project.projectKey, projectKeyScope) ?? project.projectKey,
        ),
        ctx,
        scheduleSessionIndex,
      ),
    );
    if (groupBy === 'worktree') {
      entries.push({
        kind: 'project',
        project: sortedProject,
        ...buildProjectWorktreeLayout(sortedProject.projectKey, sortedProject.sessions),
      });
    } else {
      entries.push({ kind: 'project', project: sortedProject });
    }
  }

  if (groupDialogue) {
    if (dialogues.length > 0) {
      entries.push({
        kind: 'dialogue-group',
        sessions: sortSessionsForMainList(dialogues, orderedSortBy, ctx),
      });
    }
  } else {
    entries.push(
      ...buildFlatSessionEntries(dialogues, orderedSortBy, ctx, notifications, scheduleSessionIndex),
    );
  }

  entries.push(
    ...buildFlatSessionEntries(unclassified, orderedSortBy, ctx, notifications, scheduleSessionIndex),
  );

  return sortMainListEntries(entries, orderedSortBy, projectOrder, manualProjectOrder, projectKeyScope, ctx);
}

function createEntryComparator(
  sortBy: FilterSortBy,
  ctx: MainListPriorityContext,
): (a: MainListEntry, b: MainListEntry) => number {
  if (sortBy === 'priority') {
    return createGroupPriorityComparator(getMainListEntrySessions, ctx);
  }
  const times = new Map<MainListEntry, number>();
  const timeFor = (entry: MainListEntry) => {
    const cached = times.get(entry);
    if (cached !== undefined) return cached;
    const time = entryTimeMs(entry, sortBy, ctx);
    times.set(entry, time);
    return time;
  };
  return (a, b) => {
    const timeDifference = timeFor(b) - timeFor(a);
    if (timeDifference !== 0 || sortBy !== 'created') return timeDifference;
    return (getMainListEntrySessions(a)[0]?.id ?? '').localeCompare(
      getMainListEntrySessions(b)[0]?.id ?? '',
    );
  };
}

function sortMainListEntries(
  entries: readonly MainListEntry[],
  sortBy: FilterSortBy,
  projectOrder: FilterProjectOrder,
  manualProjectOrder: readonly string[],
  projectKeyScope: ProjectKeyComparisonScope,
  ctx: MainListPriorityContext,
): MainListEntry[] {
  if (entries.length < 2) return entries.slice();
  const compare = createEntryComparator(sortBy, ctx);
  const makeGroups = entries.filter((entry) => entry.kind === 'cindy-make-group');
  entries = entries.filter((entry) => entry.kind !== 'cindy-make-group');
  if (projectOrder === 'custom') {
    const projectKeys = entries
      .filter(
        (entry): entry is Extract<MainListEntry, { kind: 'project' }> => entry.kind === 'project',
      )
      .map((entry) => entry.project.projectKey);
    const identity = (key: string) => projectKeyComparisonKey(key, projectKeyScope) ?? key;
    const normalized = normalizeManualProjectOrder(manualProjectOrder, projectKeys, projectKeyScope);
    const rank = new Map(normalized.map((key, index) => [identity(key), index]));
    const sorted = entries.slice().sort((a, b) => {
      const aProject = a.kind === 'project';
      const bProject = b.kind === 'project';
      if (aProject !== bProject) return aProject ? -1 : 1;
      if (aProject && bProject) {
        return (
          (rank.get(identity((a as Extract<MainListEntry, { kind: 'project' }>).project.projectKey)) ??
            Number.MAX_SAFE_INTEGER) -
          (rank.get(identity((b as Extract<MainListEntry, { kind: 'project' }>).project.projectKey)) ??
            Number.MAX_SAFE_INTEGER)
        );
      }
      return compare(a, b);
    });
    return [...makeGroups, ...sorted];
  }

  return [...makeGroups, ...entries.slice().sort(compare)];
}

export interface MainListDeviceSection {
  deviceId: string | null;
  entries: MainListEntry[];
}

export function onlineDeviceSectionIds(
  devices: ReadonlyMap<string, { online: boolean }> | null | undefined,
  selection: MachineSelection,
): Array<string | null> {
  const ids: Array<string | null> = [];
  if (selection === MACHINE_ALL || selection.includes(MACHINE_LOCAL)) ids.push(null);
  for (const [id, device] of devices ?? []) {
    if (device.online && (selection === MACHINE_ALL || selection.includes(id))) ids.push(id);
  }
  return ids;
}

export function hasSettledOnlineDeviceSection(
  devices: ReadonlyMap<string, { online: boolean }> | null | undefined,
  selection: MachineSelection,
  unsettledDeviceIds: ReadonlySet<string>,
): boolean {
  return onlineDeviceSectionIds(devices, selection).some(
    (id) => id === null || !unsettledDeviceIds.has(id),
  );
}

function entryDeviceId(entry: MainListEntry): string | null {
  if (entry.kind === 'project') return entry.project.deviceLinkDeviceId ?? null;
  if (entry.kind === 'session') return entry.session.deviceLinkDeviceId ?? null;
  if (entry.kind === 'automation-group') {
    return entry.group.sessions[0]?.deviceLinkDeviceId ?? null;
  }
  return entry.sessions[0]?.deviceLinkDeviceId ?? null;
}

export function splitEntriesByDevice(
  entries: readonly MainListEntry[],
  deviceOrder: readonly string[],
  options: {
    onlineDeviceIds?: readonly (string | null)[];
    sortBy?: FilterSortBy;
    projectOrder?: FilterProjectOrder;
    manualProjectOrder?: readonly string[];
    projectKeyScope?: ProjectKeyComparisonScope;
    priorityContext?: MainListPriorityContext;
  } = {},
): MainListDeviceSection[] {
  const flattened: MainListEntry[] = [];
  for (const entry of entries) {
    if (
      entry.kind !== 'dialogue-group' &&
      entry.kind !== 'plugin-group' &&
      entry.kind !== 'cindy-make-group' &&
      entry.kind !== 'automations-group' &&
      entry.kind !== 'im-group'
    ) {
      flattened.push(entry);
      continue;
    }
    const byDevice = new Map<string | null, Session[]>();
    for (const s of getMainListEntrySessions(entry)) {
      const key = s.deviceLinkDeviceId ?? null;
      const list = byDevice.get(key);
      if (list) list.push(s);
      else byDevice.set(key, [s]);
    }
    for (const sessions of byDevice.values()) {
      flattened.push({ kind: entry.kind, sessions });
    }
  }

  const sections = new Map<string | null, MainListEntry[]>(
    (options.onlineDeviceIds ?? []).map((id) => [id, []]),
  );
  for (const entry of flattened) {
    const key = entryDeviceId(entry);
    const list = sections.get(key);
    if (list) list.push(entry);
    else sections.set(key, [entry]);
  }

  const orderedIds: Array<string | null> = [null, ...deviceOrder];
  const result: MainListDeviceSection[] = [];
  for (const id of orderedIds) {
    const sectionEntries = sections.get(id);
    if (sectionEntries) {
      result.push({
        deviceId: id,
        entries: sortSectionEntries(sectionEntries, options),
      });
      sections.delete(id);
    }
  }
  const restCtx = options.priorityContext ?? EMPTY_PRIORITY_CONTEXT;
  const rest = [...sections.entries()]
    .filter(([, sectionEntries]) => sectionEntries.length > 0)
    .map(([deviceId, sectionEntries]) => ({
      deviceId,
      entries: sortSectionEntries(sectionEntries, options),
    }))
    .sort(
      (a, b) =>
        Math.max(...b.entries.map((entry) => entryTimeMs(entry, options.sortBy, restCtx))) -
        Math.max(...a.entries.map((entry) => entryTimeMs(entry, options.sortBy, restCtx))),
    );
  result.push(...rest);
  return result;
}

function sortSectionEntries(
  entries: readonly MainListEntry[],
  options: {
    sortBy?: FilterSortBy;
    projectOrder?: FilterProjectOrder;
    manualProjectOrder?: readonly string[];
    projectKeyScope?: ProjectKeyComparisonScope;
    priorityContext?: MainListPriorityContext;
  },
): MainListEntry[] {
  if (!options.sortBy) return [...entries];
  return sortMainListEntries(
    entries,
    options.sortBy,
    options.projectOrder ?? 'activity',
    options.manualProjectOrder ?? [],
    options.projectKeyScope ?? '',
    options.priorityContext ?? EMPTY_PRIORITY_CONTEXT,
  );
}
