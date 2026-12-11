import path from 'node:path';
import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import {
  isTeammateOwnInboxTask,
  taskInboxSection,
  type TaskInboxSection,
} from '@cindy/maker-shared/live-task-priority';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';

import type { DbClient } from './client/DbClient.js';
import { teammateHistoryFilter } from './historyCompanion.js';
import { remoteVisibleSessionSql } from './ipc/botRemoteVisibility.js';
import { botSessionLinks, orcaTeams, orcaWorkers, schedules, sessions } from './schema.js';
import type { PersistedSessionActivityFacts } from './sessionActivityFacts.js';
import { ordinaryTaskSourceFilter } from './sessionVisibility.js';
import { scheduleUnreadSessionStatus } from '../scheduler-host/scheduleUnread.js';
import { matchesVoiceTaskQuery } from '../voice-conversation/taskQuery.js';

export type TaskInboxViewMode = 'inbox' | 'working' | 'needs_attention' | 'snoozed' | 'all';

export interface TaskInboxRow {
  id: string;
  title: string | null;
  status: string;
  source: string;
  workspaceKind: string | null;
  workingDir: string | null;
  projectDir: string | null;
  remoteHostId?: string | null;
  summary: string | null;
  listPreview: string | null;
  pinnedAt: number | null;
  snoozedUntil: number | null;
  snoozedAt: number | null;
  userSendAt: number | null;
  lastActivityAt: number | null;
  inboxHandledAt: number | null;
  activeTurnStartedAt: number | null;
  lastTurnEndedAt: number | null;
  clearedAt: number | null;
  createdAt: number;
  companionBotId?: string | null;
  companionRole: string | null;
  companionName: string | null;
  terminalErrorAt?: number | null;
  scheduleUnread?: 'error' | 'done' | null;
}

export interface TaskInboxViewItem {
  id: string;
  title: string;
  kind: 'companion' | 'task';
  project?: string;
  section: TaskInboxSection | null;
  phase: string;
  attention: boolean;
  waiting?: boolean;
  errored?: boolean;
  unread?: boolean;
  following?: boolean;
  pinned?: boolean;
  snoozedUntil?: string;
  companion?: { id: string; role: string; name?: string };
  queuedCount?: number;
  lastActivityAt?: string;
  isCurrent?: boolean;
  action?: string;
  preview?: string;
}

export interface TaskInboxViewCounts {
  inbox: number;
  working: number;
  needsAttention: number;
  snoozed: number;
}

export interface TaskInboxViewResult {
  view: TaskInboxViewMode;
  totalMatching: number;
  counts: TaskInboxViewCounts;
  tasks: TaskInboxViewItem[];
  queryMatched?: false;
  recentInView?: TaskInboxViewItem[];
}

export interface TaskInboxLiveSessionLike {
  isTurnRunning(): boolean;
  getTurnControlSnapshot?(): { pendingInteractionCount: number };
}

export type TaskInboxActivitySnapshot = SessionActivitySnapshot & {
  turnInboxPolicy?: 'silent' | 'notify';
};

export interface ProjectTaskInboxViewDeps {
  readActivity(sessionId: string): Promise<TaskInboxActivitySnapshot>;
  getLiveSession?(sessionId: string): TaskInboxLiveSessionLike | null | undefined;
  followingSessionIds?: ReadonlySet<string>;
  isProjectMuted?(row: TaskInboxRow): boolean;
  isInflightSilenced?(sessionId: string): boolean;
  queuedCounts?: Readonly<Record<string, number>> | null;
  now?(): number;
}

export interface QueryTaskInboxRowsOptions {
  sessionIds?: readonly string[] | null;
  teammateId?: string;
  remoteVisibleOnly?: boolean;
}

export async function queryFollowingSessionIds(db: DbClient['drizzle']): Promise<Set<string>> {
  const activeSchedules = await db
    .select({ targetSessionId: schedules.targetSessionId })
    .from(schedules)
    .where(and(eq(schedules.status, 'active'), isNotNull(schedules.targetSessionId)));
  const following = new Set<string>();
  for (const row of activeSchedules) {
    if (row.targetSessionId) following.add(row.targetSessionId);
  }
  if (following.size === 0) return following;
  const workerIds = [...following];
  const leads = await db
    .select({ leadSessionId: orcaTeams.leadSessionId })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .innerJoin(sessions, eq(sessions.id, orcaWorkers.sessionId))
    .where(
      and(
        eq(orcaTeams.status, 'active'),
        isNull(orcaWorkers.executionDeviceId),
        eq(sessions.status, 'active'),
        inArray(orcaWorkers.sessionId, workerIds),
      ),
    );
  for (const lead of leads) {
    if (lead.leadSessionId) following.add(lead.leadSessionId);
  }
  return following;
}

const terminalErrorAtSql = sql<number | null>`(
  SELECT CASE WHEN tail.role = 'error' AND CASE WHEN json_valid(tail.content)
    THEN json_extract(tail.content, '$.dismissed') IS NOT 1 ELSE 1 END
    THEN tail.created_at END
  FROM messages tail
  WHERE tail.session_id = ${sessions.id}
    AND tail.rewind_at IS NULL
    AND (${sessions.clearedAt} IS NULL OR tail.created_at > ${sessions.clearedAt})
  ORDER BY tail.created_at DESC, tail.rowid DESC
  LIMIT 1
)`;

const companionBotIdSql = sql<string | null>`(
  SELECT l.bot_id FROM bot_session_links l WHERE l.session_id = ${sessions.id} LIMIT 1
)`;

const companionRoleSql = sql<string | null>`(
  SELECT l.role FROM bot_session_links l WHERE l.session_id = ${sessions.id} LIMIT 1
)`;

const companionNameSql = sql<string | null>`(
  SELECT p.display_name FROM bot_profiles p
  WHERE p.id = (SELECT l.bot_id FROM bot_session_links l WHERE l.session_id = ${sessions.id} LIMIT 1)
  LIMIT 1
)`;

export async function queryVisibleTaskInboxRows(
  db: DbClient['drizzle'],
  options: QueryTaskInboxRowsOptions = {},
): Promise<TaskInboxRow[]> {
  if (options.sessionIds !== undefined && options.sessionIds !== null && options.sessionIds.length === 0) {
    return [];
  }
  const sourceFilter = or(
    and(ordinaryTaskSourceFilter(), ne(sessions.source, 'plugin-page')),
    eq(sessions.source, 'bot'),
  );
  const conds = [
    eq(sessions.status, 'active'),
    isNull(sessions.hiddenAt),
    sourceFilter,
    or(isNull(sessions.orcaRole), ne(sessions.orcaRole, 'worker')),
    sql.raw(remoteVisibleSessionSql('sessions')),
  ];
  if (options.sessionIds) {
    conds.push(inArray(sessions.id, [...options.sessionIds]));
  }
  if (options.teammateId) {
    conds.push(teammateHistoryFilter(sql`${sessions.id}`, options.teammateId));
  }
  if (options.remoteVisibleOnly) {
    conds.push(isNull(sessions.orcaRemoteLead));
  }
  const rows = await db
    .select({
      id: sessions.id,
      title: sessions.title,
      status: sessions.status,
      source: sessions.source,
      workspaceKind: sessions.workspaceKind,
      workingDir: sessions.workingDir,
      projectDir: sessions.projectDir,
      remoteHostId: sessions.remoteHostId,
      summary: sessions.summary,
      listPreview: sessions.listPreview,
      pinnedAt: sessions.pinnedAt,
      snoozedUntil: sessions.snoozedUntil,
      snoozedAt: sessions.snoozedAt,
      userSendAt: sessions.userSendAt,
      lastActivityAt: sessions.lastActivityAt,
      inboxHandledAt: sessions.inboxHandledAt,
      activeTurnStartedAt: sessions.activeTurnStartedAt,
      lastTurnEndedAt: sessions.lastTurnEndedAt,
      clearedAt: sessions.clearedAt,
      createdAt: sessions.createdAt,
      companionBotId: companionBotIdSql,
      companionRole: companionRoleSql,
      companionName: companionNameSql,
      terminalErrorAt: terminalErrorAtSql,
      scheduleUnread: scheduleUnreadSessionStatus,
    })
    .from(sessions)
    .where(and(...conds));
  return rows;
}

export function buildPersistedActivityFactsMap(
  rows: readonly TaskInboxRow[],
): Map<string, PersistedSessionActivityFacts> {
  return new Map<string, PersistedSessionActivityFacts>(
    rows.map((row) => [
      row.id,
      {
        status: row.status,
        title: row.title,
        startedAt: row.activeTurnStartedAt,
        endedAt: row.lastTurnEndedAt,
        clearedAt: row.clearedAt,
      },
    ]),
  );
}

const toIso = (ms: number | null | undefined): string | null =>
  ms == null ? null : new Date(ms).toISOString();

export async function projectTaskInboxView(
  rows: readonly TaskInboxRow[],
  input: {
    view?: TaskInboxViewMode;
    query?: string;
    limit?: number;
    maxLimit?: number;
    defaultLimit?: number;
    currentSessionId?: string;
    teammateId?: string;
  },
  deps: ProjectTaskInboxViewDeps,
): Promise<TaskInboxViewResult> {
  const view: TaskInboxViewMode = input.view ?? 'all';
  const maxLimit = input.maxLimit ?? 100;
  const defaultLimit = input.defaultLimit ?? 30;
  const limit = Number.isFinite(input.limit)
    ? Math.max(1, Math.min(maxLimit, Math.floor(input.limit!)))
    : defaultLimit;
  const needle = input.query?.trim().toLowerCase() ?? '';
  const nowMs = (deps.now ?? Date.now)();
  const followingIds = deps.followingSessionIds;
  const teammateFiltered = Boolean(input.teammateId?.trim());

  type RankedEntry = {
    item: TaskInboxViewItem;
    rank: number;
    sortAt: number;
    needsAttention: boolean;
    working: boolean;
    inInbox: boolean;
    snoozed: boolean;
    searchHaystack: string;
  };

  const entries: RankedEntry[] = await Promise.all(
    rows.map(async (row) => {
      const activity = await deps.readActivity(row.id);
      const live = deps.getLiveSession?.(row.id);
      const control = live?.getTurnControlSnapshot?.();
      const pendingInteraction = (control?.pendingInteractionCount ?? 0) > 0;
      const running = Boolean(
        live?.isTurnRunning()
          || activity.currentTurnActive
          || activity.phase === 'running'
          || activity.phase === 'provisioning',
      );
      const waiting =
        pendingInteraction
        || activity.phase === 'waiting_interaction'
        || activity.phase === 'needs-interaction';
      const errored = (activity.phase === 'error' && Boolean(activity.attention)) || row.scheduleUnread === 'error';
      const unread = (activity.phase === 'completed' && Boolean(activity.attention)) || row.scheduleUnread === 'done';
      const canonical = row.companionRole === 'canonical';
      const inputAt = canonical
        ? Math.max(row.userSendAt ?? 0, row.lastTurnEndedAt ?? 0) || null
        : row.userSendAt;
      const isTeammateTask =
        !canonical &&
        isTeammateOwnInboxTask({
          source: row.source,
          companion: row.companionRole ? { role: row.companionRole } : null,
          projectDir: row.projectDir,
          workingDir: row.workingDir,
        });
      const following = followingIds ? followingIds.has(row.id) : false;
      const quietRun = deps.isInflightSilenced?.(row.id) === true;
      const projectMuted = deps.isProjectMuted?.(row) === true;
      const turnInboxPolicy = activity.turnInboxPolicy;
      const section = canonical
        ? waiting || errored || unread
          ? 'inbox'
          : running
            ? 'working'
            : null
        : taskInboxSection(
            {
              status: row.status,
              pinnedAt: toIso(row.pinnedAt),
              snoozedUntil: toIso(row.snoozedUntil),
              snoozedAt: toIso(row.snoozedAt),
              userSendAt: toIso(inputAt),
              lastActivityAt: toIso(row.lastActivityAt),
              inboxHandledAt: toIso(row.inboxHandledAt),
            },
            {
              waiting: waiting || errored,
              running,
              unread,
              following,
              quietRun,
              teammate: teammateFiltered ? false : isTeammateTask,
              projectMuted,
              ...(turnInboxPolicy ? { turnInboxPolicy } : {}),
            },
            nowMs,
          );
      const phase = waiting
        ? 'waiting_interaction'
        : running
          ? activity.phase === 'provisioning'
            ? 'provisioning'
            : 'running'
          : errored
            ? 'error'
            : activity.phase || 'idle';
      const needsAttention = waiting || errored || unread || Boolean(activity.attention);
      const dir =
        row.workspaceKind === 'dialogue'
          ? ''
          : (row.projectDir || row.workingDir || '').trim();
      const project = dir ? path.basename(dir) : undefined;
      const title = (
        canonical
          ? row.companionName || row.title || 'Cindy'
          : row.title || row.companionName || 'Untitled task'
      )
        .trim()
        .slice(0, 100);
      const action = (activity.currentActionSummary ?? '').trim().slice(0, 100) || undefined;
      const preview = (row.summary || row.listPreview || '').trim().slice(0, 120) || undefined;
      const sortAt = Math.max(
        row.lastActivityAt ?? 0,
        row.userSendAt ?? 0,
        row.lastTurnEndedAt ?? 0,
        row.createdAt ?? 0,
      );
      const rank = waiting || errored ? 0 : running ? 1 : section === 'inbox' ? 2 : 3;
      const snoozedUntilIso = section === 'snoozed' ? toIso(row.snoozedUntil) ?? undefined : undefined;
      const queuedCount = deps.queuedCounts?.[row.id];
      const companion =
        row.companionBotId && row.companionRole
          ? {
              id: row.companionBotId,
              role: row.companionRole,
              ...(row.companionName ? { name: row.companionName } : {}),
            }
          : undefined;
      const item: TaskInboxViewItem = {
        id: row.id,
        title,
        kind: canonical ? 'companion' : 'task',
        ...(project ? { project } : {}),
        section,
        phase,
        attention: needsAttention,
        ...(waiting ? { waiting: true } : {}),
        ...(errored ? { errored: true } : {}),
        ...(unread ? { unread: true } : {}),
        ...(following ? { following: true } : {}),
        ...(row.pinnedAt != null ? { pinned: true } : {}),
        ...(snoozedUntilIso ? { snoozedUntil: snoozedUntilIso } : {}),
        ...(companion ? { companion } : {}),
        ...(typeof queuedCount === 'number' && queuedCount > 0 ? { queuedCount } : {}),
        ...(sortAt > 0 ? { lastActivityAt: new Date(sortAt).toISOString() } : {}),
        ...(input.currentSessionId === row.id ? { isCurrent: true } : {}),
        ...(action ? { action } : {}),
        ...(preview ? { preview } : {}),
      };
      return {
        item,
        rank,
        sortAt,
        needsAttention,
        working: running || section === 'working',
        inInbox: section === 'inbox',
        snoozed: section === 'snoozed',
        searchHaystack: `${title} ${project ?? ''} ${preview ?? ''} ${action ?? ''}`.toLowerCase(),
      };
    }),
  );

  const counts: TaskInboxViewCounts = {
    inbox: entries.filter((e) => e.inInbox).length,
    working: entries.filter((e) => e.working).length,
    needsAttention: entries.filter((e) => e.needsAttention).length,
    snoozed: entries.filter((e) => e.snoozed).length,
  };

  const viewEntries = entries.filter((entry) => {
    if (view === 'inbox') return entry.inInbox;
    if (view === 'working') return entry.working;
    if (view === 'needs_attention') return entry.needsAttention;
    if (view === 'snoozed') return entry.snoozed;
    return true;
  });
  const filtered = needle
    ? viewEntries.filter((entry) => matchesVoiceTaskQuery(entry.searchHaystack, needle))
    : viewEntries;
  filtered.sort((a, b) => a.rank - b.rank || b.sortAt - a.sortAt);
  const recentInView =
    needle && filtered.length === 0 && viewEntries.length > 0
      ? [...viewEntries]
          .sort((a, b) => a.rank - b.rank || b.sortAt - a.sortAt)
          .slice(0, Math.min(limit, 5))
          .map((e) => e.item)
      : undefined;

  return {
    view,
    totalMatching: filtered.length,
    counts,
    tasks: filtered.slice(0, limit).map((e) => e.item),
    ...(recentInView ? { queryMatched: false as const, recentInView } : {}),
  };
}

export async function readTaskInboxViewFromDb(
  db: DbClient['drizzle'],
  args: {
    sessionIds?: readonly string[] | null;
    callerSessionId?: string;
    teammateId?: string;
    remoteVisibleOnly?: boolean;
    view?: TaskInboxViewMode;
    query?: string;
    limit?: number;
    maxLimit?: number;
    defaultLimit?: number;
  },
  deps: {
    createActivityReader(
      persisted: ReadonlyMap<string, PersistedSessionActivityFacts>,
      rows: readonly TaskInboxRow[],
    ): (sessionId: string) => Promise<TaskInboxActivitySnapshot>;
    getLiveSession?(sessionId: string): TaskInboxLiveSessionLike | null | undefined;
    isProjectMuted?(row: TaskInboxRow): boolean;
    isInflightSilenced?(sessionId: string): boolean;
    listQueuedCounts?(sessionIds: string[]): Promise<Record<string, number> | null>;
    now?(): number;
  },
): Promise<TaskInboxViewResult> {
  const [rows, followingSessionIds] = await Promise.all([
    queryVisibleTaskInboxRows(db, {
      sessionIds: args.sessionIds,
      teammateId: args.teammateId,
      remoteVisibleOnly: args.remoteVisibleOnly,
    }),
    queryFollowingSessionIds(db),
  ]);
  const readActivity = deps.createActivityReader(buildPersistedActivityFactsMap(rows), rows);
  const queuedCounts =
    deps.listQueuedCounts && rows.length > 0
      ? await deps.listQueuedCounts(rows.map((row) => row.id))
      : null;
  return projectTaskInboxView(
    rows,
    {
      ...args,
      ...(args.callerSessionId ? { currentSessionId: args.callerSessionId } : {}),
    },
    {
    readActivity,
    getLiveSession: deps.getLiveSession,
    followingSessionIds,
    isProjectMuted: deps.isProjectMuted,
    isInflightSilenced: deps.isInflightSilenced,
    queuedCounts,
    now: deps.now,
  });
}

export async function queryVisibleOpenSessionTarget(
  db: DbClient['drizzle'],
  sessionId: string,
): Promise<{ id: string; title: string | null; companionRole: string | null; companionName: string | null } | null> {
  const [row] = await db
    .select({
      id: sessions.id,
      title: sessions.title,
      companionRole: companionRoleSql,
      companionName: companionNameSql,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, sessionId),
        ne(sessions.status, 'deleted'),
        isNull(sessions.hiddenAt),
        or(isNull(sessions.orcaRole), ne(sessions.orcaRole, 'worker')),
        sql.raw(remoteVisibleSessionSql('sessions')),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function querySessionBotLinkRole(
  db: DbClient['drizzle'],
  sessionId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ role: botSessionLinks.role })
    .from(botSessionLinks)
    .where(eq(botSessionLinks.sessionId, sessionId))
    .limit(1);
  return row?.role ?? null;
}
