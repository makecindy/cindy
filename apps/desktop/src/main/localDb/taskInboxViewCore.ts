import { createSilentGroupRunLookup, scheduledPreviewRun } from './scheduledGroupPreview.js';
import { imRouteColumns, isBoundInboxSession } from '../hook-control/inboxBinding.js';
import path from 'node:path';
import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import { inferBotTemplatePresetId } from '@cindy/maker-shared/bot-template-preset';
import {
  isTeammateOwnInboxTask,
  liveTaskPriorityRank,
  parseTurnInboxPolicy,
  taskInboxSection,
  taskSnoozeUntil,
  type AutoRunTiming,
  type TaskInboxSection,
} from '@cindy/maker-shared/live-task-priority';
import {
  isSessionErrorAttentionExpired,
  type SessionActivitySnapshot,
} from '@cindy/maker-shared/session-activity';
import { teammateFolderName, teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';

import { parseSessionCreatedBy, type SessionCreatedBy } from '../../shared/sessionOrigin.js';
import { isTeammateTaskSession } from '../../shared/sessionSource.js';
import { queryAutoRunTimings } from './autoRunTimings.js';
import type { DbClient } from './client/DbClient.js';
import { nonTerminalBoundaryMessage } from './sessionTerminal.js';
import { remoteVisibleSessionSql } from './ipc/botRemoteVisibility.js';
import {
  botDelegations,
  botProfiles,
  botProfileVersions,
  botSessionLinks,
  orcaTeams,
  orcaWorkers,
  schedules,
  sessions,
} from './schema.js';
import type { PersistedSessionActivityFacts } from './sessionActivityFacts.js';
import { ordinaryTaskSourceFilter } from './sessionVisibility.js';
import { createdSessionIds, readTaskResponsibilities } from '../maker-ipc/botTaskResponsibility.js';
import { scheduleUnreadSessionStatus } from '../scheduler-host/scheduleUnread.js';
import { matchesVoiceTaskQuery } from '../voice-conversation/taskQuery.js';

export type TaskInboxViewMode =
  | 'inbox'
  | 'working'
  | 'needs_attention'
  | 'snoozed'
  | 'archived'
  | 'all';

export type TaskInboxPhaseFilter =
  | 'provisioning'
  | 'running'
  | 'waiting-permission'
  | 'waiting-answer'
  | 'waiting_interaction'
  | 'errored'
  | 'finished'
  | 'idle'
  | 'needs_attention';

export interface CallerTaskOwnerInfo {
  botId: string | null;
  isCindy: boolean;
  targetIsCindy?: boolean;
}

export interface TaskInboxRow {
  id: string;
  title: string | null;
  status: string;
  source: string;
  workspaceKind: string | null;
  workingDir: string | null;
  projectDir: string | null;
  worktreePath?: string | null;
  remoteHostId?: string | null;
  summary: string | null;
  scheduledPreviewRun?: string | null;
  listPreview: string | null;
  pinnedAt: number | null;
  snoozedUntil: number | null;
  snoozedAt: number | null;
  archivedAt?: number | null;
  userSendAt: number | null;
  lastActivityAt: number | null;
  inboxHandledAt: number | null;
  activeTurnStartedAt: number | null;
  lastTurnEndedAt: number | null;
  lastTurnInboxPolicy?: string | null;
  orcaRole?: string | null;
  clearedAt: number | null;
  createdAt: number;
  updatedAt?: number | null;
  createdBySession?: string | null;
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
  waitingKind?: 'permission' | 'answer';
  attention: boolean;
  waiting?: boolean;
  errored?: boolean;
  unread?: boolean;
  following?: boolean;
  pinned?: boolean;
  archived?: boolean;
  snoozedUntil?: string;
  ownerBotId?: string;
  companion?: { id: string; role: string; name?: string };
  queuedCount?: number;
  idleMinutes?: number;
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
  archived?: number;
}

export interface TaskInboxViewResult<V extends TaskInboxViewMode = TaskInboxViewMode> {
  view: V;
  totalMatching: number;
  counts: TaskInboxViewCounts;
  tasks: TaskInboxViewItem[];
  hasMore?: boolean;
  nextCursor?: string | null;
  queryMatched?: false;
  recentInView?: TaskInboxViewItem[];
}

export interface TaskInboxLiveSessionLike {
  isTurnRunning(): boolean;
  getTurnControlSnapshot?(): { pendingInteractionCount: number };
}

export interface ActiveOrcaWorkerRow {
  leadSessionId: string;
  sessionId: string;
  status: string;
  executionDeviceId: string | null;
  title: string | null;
  activeTurnStartedAt: number | null;
  lastTurnEndedAt: number | null;
  clearedAt: number | null;
}

export interface ProjectTaskInboxViewDeps {
  readActivity(sessionId: string): Promise<SessionActivitySnapshot>;
  getLiveSession?(sessionId: string): TaskInboxLiveSessionLike | null | undefined;
  followingSessionIds?: ReadonlySet<string>;
  runningOrcaLeadIds?: ReadonlySet<string>;
  autoRunTimings?: ReadonlyMap<string, readonly AutoRunTiming[]>;
  isProjectMuted?(row: TaskInboxRow): boolean;
  queuedCounts?: Readonly<Record<string, number>> | null;
  ownerBotBySessionId?: ReadonlyMap<string, string>;
  archivedCount?: number;
  now?(): number;
}

export interface QueryTaskInboxRowsOptions {
  sessionIds?: readonly string[] | null;
  teammateId?: string;
  status?: 'active' | 'archived';
  remoteVisibleOnly?: boolean;
  includeContent?: boolean;
}

const MAX_CURSOR_LEN = 128;

export function encodeTaskInboxCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}

export function decodeTaskInboxCursor(raw: string | undefined): number | null {
  if (!raw || raw.length > MAX_CURSOR_LEN) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const offset = (parsed as Record<string, unknown>).o;
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > 100_000) {
      return null;
    }
    return offset;
  } catch {
    return null;
  }
}

function parseTemplateIdFromCapabilities(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { templateId?: unknown };
    return typeof parsed?.templateId === 'string' ? parsed.templateId : null;
  } catch {
    return null;
  }
}

async function isBotCindyInDb(
  db: DbClient['drizzle'],
  botId: string,
): Promise<boolean> {
  if (botId === 'cindy-default') return true;
  const [row] = await db
    .select({
      capabilitiesJson: botProfileVersions.capabilitiesJson,
      identitySource: botProfileVersions.identitySource,
    })
    .from(botProfiles)
    .leftJoin(
      botProfileVersions,
      and(
        eq(botProfileVersions.botId, botProfiles.id),
        eq(botProfileVersions.version, botProfiles.currentVersion),
      ),
    )
    .where(eq(botProfiles.id, botId))
    .limit(1);
  if (!row) return false;
  return (
    parseTemplateIdFromCapabilities(row.capabilitiesJson) === 'cindy' ||
    inferBotTemplatePresetId(row.identitySource ?? '') === 'cindy'
  );
}

async function listCindyBotIdsInDb(
  db: DbClient['drizzle'],
  remoteVisibleOnly: boolean,
): Promise<Set<string>> {
  const rows = await db
    .select({
      id: botProfiles.id,
      status: botProfiles.status,
      hiddenAt: botProfiles.hiddenAt,
      capabilitiesJson: botProfileVersions.capabilitiesJson,
      identitySource: botProfileVersions.identitySource,
    })
    .from(botProfiles)
    .leftJoin(
      botProfileVersions,
      and(
        eq(botProfileVersions.botId, botProfiles.id),
        eq(botProfileVersions.version, botProfiles.currentVersion),
      ),
    )
    .where(ne(botProfiles.status, 'deleting'));
  const ids = new Set<string>();
  for (const row of rows) {
    if (remoteVisibleOnly && (row.hiddenAt || row.status === 'archived')) continue;
    if (
      row.id === 'cindy-default' ||
      parseTemplateIdFromCapabilities(row.capabilitiesJson) === 'cindy' ||
      inferBotTemplatePresetId(row.identitySource ?? '') === 'cindy'
    ) {
      ids.add(row.id);
    }
  }
  return ids;
}

export async function resolveCallerTaskOwnerFromDb(
  db: DbClient['drizzle'],
  args: { callerSessionId?: string; teammateId?: string },
): Promise<CallerTaskOwnerInfo> {
  let botId: string | null = null;
  let isCindy = false;
  if (args.callerSessionId) {
    const [row] = await db
      .select({
        source: sessions.source,
        botId: botSessionLinks.botId,
        role: botSessionLinks.role,
        linkArchivedAt: botSessionLinks.archivedAt,
      })
      .from(sessions)
      .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
      .where(eq(sessions.id, args.callerSessionId))
      .limit(1);
    if (row?.botId && (row.source === 'bot' || (row.role === 'collab' && row.linkArchivedAt === null))) {
      botId = row.botId;
      isCindy = await isBotCindyInDb(db, row.botId);
    }
  }
  const targetIsCindy = args.teammateId
    ? (args.teammateId === botId ? isCindy : await isBotCindyInDb(db, args.teammateId))
    : undefined;
  return {
    botId,
    isCindy,
    ...(targetIsCindy !== undefined ? { targetIsCindy } : {}),
  };
}

interface BotOwnershipIndex {
  sessionOwners: Map<string, Set<string>>;
  folderOwners: Map<string, string>;
  visibleBotIds: ReadonlySet<string>;
  hiddenLocalBotIds: ReadonlySet<string>;
}

async function loadBotOwnershipIndex(
  db: DbClient['drizzle'],
  userDataDir: string | null,
  remoteVisibleOnly: boolean,
): Promise<BotOwnershipIndex> {
  const sessionOwners = new Map<string, Set<string>>();
  const folderOwners = new Map<string, string>();
  const hiddenLocalBotIds = new Set<string>();
  const addOwner = (sessionId: string, botId: string) => {
    const existing = sessionOwners.get(sessionId);
    if (existing) existing.add(botId);
    else sessionOwners.set(sessionId, new Set([botId]));
  };

  const botRows = await db
    .select({ id: botProfiles.id, status: botProfiles.status, hiddenAt: botProfiles.hiddenAt })
    .from(botProfiles);
  const visibleBotIds = new Set<string>();
  for (const row of botRows) {
    if (row.status === 'deleting' || (remoteVisibleOnly && (row.hiddenAt || row.status === 'archived'))) {
      if (remoteVisibleOnly) hiddenLocalBotIds.add(row.id);
      continue;
    }
    visibleBotIds.add(row.id);
    folderOwners.set(teammateFolderName(row.id), row.id);
  }

  const delegationRows = await db
    .select({
      requestingBotId: botDelegations.requestingBotId,
      childSessionId: botDelegations.childSessionId,
    })
    .from(botDelegations)
    .where(isNotNull(botDelegations.childSessionId));
  for (const row of delegationRows) {
    if (row.childSessionId && !hiddenLocalBotIds.has(row.requestingBotId)) addOwner(row.childSessionId, row.requestingBotId);
  }

  if (userDataDir && visibleBotIds.size > 0) {
    await Promise.all([...visibleBotIds].map(async (botId) => {
      try {
        const records = await readTaskResponsibilities(userDataDir, botId);
        for (const id of createdSessionIds(records)) addOwner(id, botId);
      } catch {
      }
    }));
  }

  return { sessionOwners, folderOwners, visibleBotIds, hiddenLocalBotIds };
}

function resolveRowOwnerBotIds(
  row: TaskInboxRow,
  createdBy: SessionCreatedBy | null,
  ownership: BotOwnershipIndex,
): Set<string> {
  const owners = new Set<string>();
  const companion = row.companionBotId && row.companionRole
    ? { id: row.companionBotId, role: row.companionRole }
    : null;
  if (
    companion &&
    (isTeammateTaskSession({ source: row.source, companion }) ||
      companion.role === 'delegation' ||
      companion.role === 'thread' ||
      companion.role === 'collab')
  ) {
    owners.add(companion.id);
  }
  if (createdBy?.botId) owners.add(createdBy.botId);
  const direct = ownership.sessionOwners.get(row.id);
  if (direct) {
    for (const id of direct) owners.add(id);
  }
  const folder = teammateFolderOfProjectPath(
    sessionProjectDirectory({
      projectDir: row.projectDir,
      workingDir: row.workingDir,
    }),
  );
  if (folder) {
    const folderBot = ownership.folderOwners.get(folder);
    if (folderBot) owners.add(folderBot);
  }
  for (const id of owners) {
    if (ownership.hiddenLocalBotIds.has(id)) owners.delete(id);
  }
  return owners;
}

async function isRemoteTaskOriginHidden(
  db: DbClient['drizzle'],
  originId: string,
): Promise<boolean> {
  const [row] = await db.select({
    hiddenAt: sessions.hiddenAt,
    status: sessions.status,
    orcaRole: sessions.orcaRole,
    orcaRemoteLead: sessions.orcaRemoteLead,
    visible: sql<number>`${sql.raw(remoteVisibleSessionSql('sessions'))}`,
  }).from(sessions).where(eq(sessions.id, originId)).limit(1);
  return Boolean(row && (row.hiddenAt != null || row.status !== 'active'
    || row.orcaRole === 'worker' || row.orcaRemoteLead || !row.visible));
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

export async function queryActiveOrcaWorkersByLead(
  db: DbClient['drizzle'],
  leadSessionIds?: readonly string[],
): Promise<Map<string, ActiveOrcaWorkerRow[]>> {
  if (leadSessionIds && leadSessionIds.length === 0) return new Map();
  const rows = await db
    .select({
      leadSessionId: orcaTeams.leadSessionId,
      sessionId: orcaWorkers.sessionId,
      status: orcaWorkers.status,
      executionDeviceId: orcaWorkers.executionDeviceId,
      title: sessions.title,
      activeTurnStartedAt: sessions.activeTurnStartedAt,
      lastTurnEndedAt: sessions.lastTurnEndedAt,
      clearedAt: sessions.clearedAt,
    })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .innerJoin(sessions, eq(sessions.id, orcaWorkers.sessionId))
    .where(
      and(
        eq(orcaTeams.status, 'active'),
        eq(sessions.status, 'active'),
        isNull(orcaWorkers.remoteReleasedAt),
        leadSessionIds ? inArray(orcaTeams.leadSessionId, [...leadSessionIds]) : undefined,
      ),
    );
  const byLead = new Map<string, ActiveOrcaWorkerRow[]>();
  for (const row of rows) {
    const list = byLead.get(row.leadSessionId);
    if (list) list.push(row);
    else byLead.set(row.leadSessionId, [row]);
  }
  return byLead;
}

export async function resolveRunningOrcaLeadIds(
  workersByLead: ReadonlyMap<string, readonly ActiveOrcaWorkerRow[]>,
  deps: Pick<ProjectTaskInboxViewDeps, 'readActivity' | 'getLiveSession'>,
): Promise<Set<string>> {
  const runningLeads = new Set<string>();
  await Promise.all(
    [...workersByLead.entries()].map(async ([leadSessionId, workers]) => {
      for (const worker of workers) {
        if (worker.executionDeviceId != null) {
          if (worker.status === 'running') {
            runningLeads.add(leadSessionId);
            return;
          }
          continue;
        }
        if (deps.getLiveSession?.(worker.sessionId)?.isTurnRunning()) {
          runningLeads.add(leadSessionId);
          return;
        }
        const activity = await deps.readActivity(worker.sessionId);
        if (
          activity?.currentTurnActive
          || activity?.phase === 'running'
          || activity?.phase === 'provisioning'
        ) {
          runningLeads.add(leadSessionId);
          return;
        }
      }
    }),
  );
  return runningLeads;
}

const terminalErrorAtSql = sql<number | null>`(
  SELECT CASE WHEN tail.role = 'error' AND CASE WHEN json_valid(tail.content)
    THEN json_extract(tail.content, '$.dismissed') IS NOT 1 ELSE 1 END
    THEN tail.created_at END
  FROM messages tail
  WHERE tail.session_id = sessions.id
    AND tail.rewind_at IS NULL
    AND (sessions.cleared_at IS NULL OR tail.created_at > sessions.cleared_at)
    AND ${nonTerminalBoundaryMessage('tail')}
  ORDER BY tail.created_at DESC, tail.rowid DESC
  LIMIT 1
)`;

const companionBotIdSql = sql<string | null>`(
  SELECT l.bot_id FROM bot_session_links l WHERE l.session_id = sessions.id LIMIT 1
)`;

const companionRoleSql = sql<string | null>`(
  SELECT l.role FROM bot_session_links l WHERE l.session_id = sessions.id LIMIT 1
)`;

const companionNameSql = sql<string | null>`(
  SELECT p.display_name FROM bot_profiles p
  WHERE p.id = (SELECT l.bot_id FROM bot_session_links l WHERE l.session_id = sessions.id LIMIT 1)
  LIMIT 1
)`;

export async function queryVisibleTaskInboxRows(
  db: DbClient['drizzle'],
  options: QueryTaskInboxRowsOptions = {},
): Promise<TaskInboxRow[]> {
  if (options.sessionIds !== undefined && options.sessionIds !== null && options.sessionIds.length === 0) {
    return [];
  }
  const targetStatus = options.status ?? 'active';
  const includeContent = options.includeContent !== false;
  const sourceFilter = or(
    and(ordinaryTaskSourceFilter(), ne(sessions.source, 'plugin-page')),
    eq(sessions.source, 'bot'),
  );
  const conds = [
    eq(sessions.status, targetStatus),
    isNull(sessions.hiddenAt),
    sourceFilter,
    or(isNull(sessions.orcaRole), ne(sessions.orcaRole, 'worker')),
    isNull(sessions.orcaRemoteLead),
    sql.raw(remoteVisibleSessionSql('sessions')),
  ];
  if (options.sessionIds) {
    conds.push(inArray(sessions.id, [...options.sessionIds]));
  }
  const baseQuery = db
    .select({
      id: sessions.id,
      title: sessions.title,
      status: sessions.status,
      source: sessions.source,
      ...imRouteColumns(sessions),
      workspaceKind: sessions.workspaceKind,
      workingDir: sessions.workingDir,
      projectDir: sessions.projectDir,
      worktreePath: sessions.worktreePath,
      remoteHostId: sessions.remoteHostId,
      summary: includeContent ? sessions.summary : sql<null>`NULL`,
      scheduledPreviewRun: includeContent ? scheduledPreviewRun(false) : sql<null>`NULL`,
      listPreview: includeContent ? sessions.listPreview : sql<null>`NULL`,
      pinnedAt: sessions.pinnedAt,
      snoozedUntil: sessions.snoozedUntil,
      snoozedAt: sessions.snoozedAt,
      archivedAt: sessions.archivedAt,
      userSendAt: sessions.userSendAt,
      lastActivityAt: sessions.lastActivityAt,
      inboxHandledAt: sessions.inboxHandledAt,
      activeTurnStartedAt: sessions.activeTurnStartedAt,
      lastTurnEndedAt: sessions.lastTurnEndedAt,
      lastTurnInboxPolicy: sessions.lastTurnInboxPolicy,
      orcaRole: sessions.orcaRole,
      clearedAt: sessions.clearedAt,
      createdAt: sessions.createdAt,
      updatedAt: sessions.updatedAt,
      createdBySession: sessions.createdBySession,
      companionBotId: companionBotIdSql,
      companionRole: companionRoleSql,
      companionName: includeContent ? companionNameSql : sql<null>`NULL`,
      ...(targetStatus === 'active'
        ? {
            terminalErrorAt: terminalErrorAtSql,
            scheduleUnread: scheduleUnreadSessionStatus,
          }
        : {}),
    })
    .from(sessions)
    .where(and(...conds));
  if (targetStatus === 'archived') {
    const archivedSort = sql<number>`COALESCE(${sessions.archivedAt}, ${sessions.lastActivityAt}, ${sessions.userSendAt}, ${sessions.updatedAt})`;
    return baseQuery.orderBy(desc(archivedSort), desc(sessions.id));
  }
  return baseQuery;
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

function matchesPhaseFilter(
  item: TaskInboxViewItem,
  phaseFilter: TaskInboxPhaseFilter | undefined,
): boolean {
  if (!phaseFilter) return true;
  if (phaseFilter === 'needs_attention') return item.attention;
  if (phaseFilter === 'waiting-permission') {
    return item.waiting === true && item.waitingKind === 'permission';
  }
  if (phaseFilter === 'waiting-answer') {
    return item.waiting === true && item.waitingKind !== 'permission';
  }
  if (phaseFilter === 'waiting_interaction') {
    return item.waiting === true || item.phase === 'waiting_interaction';
  }
  if (phaseFilter === 'errored') {
    return item.errored === true || item.phase === 'error';
  }
  if (phaseFilter === 'finished') {
    return item.phase === 'completed';
  }
  return item.phase === phaseFilter;
}

export async function projectTaskInboxView<V extends TaskInboxViewMode = TaskInboxViewMode>(
  rows: readonly TaskInboxRow[],
  input: {
    view?: V;
    query?: string;
    phase?: TaskInboxPhaseFilter;
    idleAtLeastMinutes?: number;
    activeWithinMinutes?: number;
    cursor?: string;
    limit?: number;
    maxLimit?: number;
    defaultLimit?: number;
    currentSessionId?: string;
    teammateId?: string;
  },
  deps: ProjectTaskInboxViewDeps,
): Promise<TaskInboxViewResult<V>> {
  const view = (input.view ?? 'all') as V;
  const maxLimit = input.maxLimit ?? 100;
  const defaultLimit = input.defaultLimit ?? 30;
  const limit = Number.isFinite(input.limit)
    ? Math.max(1, Math.min(maxLimit, Math.floor(input.limit!)))
    : defaultLimit;
  const needle = input.query?.trim().toLowerCase() ?? '';
  const nowMs = (deps.now ?? Date.now)();
  const followingIds = deps.followingSessionIds;
  const isSilentGroupRun = createSilentGroupRunLookup();
  const teammateFiltered = Boolean(input.teammateId?.trim());
  const offset = input.cursor !== undefined ? (decodeTaskInboxCursor(input.cursor) ?? 0) : 0;

  type RankedEntry = {
    item: TaskInboxViewItem;
    rank: number;
    sortAt: number;
    snoozeUntilMs: number;
    needsAttention: boolean;
    working: boolean;
    inInbox: boolean;
    snoozed: boolean;
    archived: boolean;
    searchHaystack: string;
  };

  const entries: RankedEntry[] = await Promise.all(
    rows.map(async (row) => {
      const isArchived = row.status === 'archived';
      const activity = isArchived ? null : await deps.readActivity(row.id);
      const live = isArchived ? null : deps.getLiveSession?.(row.id);
      const control = live?.getTurnControlSnapshot?.();
      const pendingInteraction = (control?.pendingInteractionCount ?? 0) > 0;
      const workerRunning = !isArchived && row.orcaRole === 'lead' && deps.runningOrcaLeadIds?.has(row.id) === true;
      const running = !isArchived && Boolean(
        live?.isTurnRunning()
          || activity?.currentTurnActive
          || activity?.phase === 'running'
          || activity?.phase === 'provisioning'
          || workerRunning,
      );
      const waiting = !isArchived && Boolean(
        pendingInteraction
        || activity?.phase === 'waiting_interaction'
        || activity?.phase === 'needs-interaction',
      );
      const waitingKind: 'permission' | 'answer' | undefined = waiting
        ? (/permission|approval/i.test(activity?.interactionKind ?? '') ? 'permission' : 'answer')
        : undefined;
      const persistedErrorExpired =
        activity?.phase === 'error' &&
        activity.source !== 'live' &&
        isSessionErrorAttentionExpired(activity.lastActivityAtMs ?? row.terminalErrorAt, nowMs);
      const errored = !isArchived && (
        (activity?.phase === 'error' && Boolean(activity.attention) && !persistedErrorExpired) ||
        row.scheduleUnread === 'error'
      );
      const unread = !isArchived && (
        (activity?.phase === 'completed' && Boolean(activity.attention)) ||
        row.scheduleUnread === 'done'
      );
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
      const following = !isArchived && (followingIds ? followingIds.has(row.id) : false);
      const quietRun = !isArchived && activity?.inflightSilenced === true;
      const projectMuted = !isArchived && deps.isProjectMuted?.(row) === true;
      const turnInboxPolicy = activity?.turnInboxPolicy;
      const section: TaskInboxSection | null = isArchived
        ? 'archived'
        : canonical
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
                imInboxBound: isBoundInboxSession(row),
                worktreePath: row.worktreePath ?? null,
                lastTurnInboxPolicy: parseTurnInboxPolicy(row.lastTurnInboxPolicy),
              },
              {
                waiting: waiting || errored,
                running,
                unread,
                following,
                quietRun,
                teammate: teammateFiltered ? false : isTeammateTask,
                projectMuted,
                autoRuns: row.terminalErrorAt == null ? deps.autoRunTimings?.get(row.id) : undefined,
                ...(turnInboxPolicy ? { turnInboxPolicy } : {}),
              },
              nowMs,
            );
      const phase = isArchived
        ? 'idle'
        : waiting
          ? 'waiting_interaction'
          : running
            ? activity?.phase === 'provisioning'
              ? 'provisioning'
              : 'running'
            : errored
              ? 'error'
              : activity?.phase === 'error'
                ? 'idle'
                : activity?.phase || 'idle';
      const needsAttention = !isArchived && (waiting || errored || unread || Boolean(activity?.attention && !persistedErrorExpired));
      const dir =
        row.workspaceKind === 'dialogue'
          ? ''
          : (row.projectDir || row.workingDir || '').trim();
      const project = dir && teammateFolderOfProjectPath(dir) === null ? path.basename(dir) : undefined;
      const title = (
        canonical
          ? row.companionName || row.title || 'Cindy'
          : row.title || row.companionName || 'Untitled task'
      )
        .trim()
        .slice(0, 100);
      const isShared = row.source === 'shared';
      const action = isShared || isArchived
        ? undefined
        : (activity?.currentActionSummary ?? '').trim().slice(0, 100) || undefined;
      const preview = isShared
        ? undefined
        : (row.summary || (isSilentGroupRun(row.scheduledPreviewRun) ? '' : row.listPreview) || '').trim().slice(0, 120) || undefined;
      const inProcessedSection = section === 'archived';
      const sortAt = inProcessedSection
        ? isArchived
          ? row.archivedAt ?? row.lastActivityAt ?? row.userSendAt ?? row.updatedAt ?? row.createdAt ?? 0
          : Math.max(
              row.inboxHandledAt ?? 0,
              row.lastActivityAt ?? 0,
              row.userSendAt ?? 0,
              row.createdAt ?? 0,
            )
        : Math.max(
            activity?.lastActivityAtMs ?? 0,
            row.lastActivityAt ?? 0,
            row.userSendAt ?? 0,
            row.lastTurnEndedAt ?? 0,
            row.createdAt ?? 0,
          );
      const idleMinutes = sortAt > 0
        ? Math.max(0, Math.floor((nowMs - sortAt) / 60_000))
        : undefined;
      const rank = inProcessedSection ? 4 : liveTaskPriorityRank({ waiting: waiting || errored, unread, running });
      const snoozedUntilIso = section === 'snoozed' ? toIso(row.snoozedUntil) ?? undefined : undefined;
      const snoozeUntilMs = section === 'snoozed'
        ? taskSnoozeUntil({
            snoozedUntil: toIso(row.snoozedUntil),
            snoozedAt: toIso(row.snoozedAt),
            userSendAt: toIso(inputAt),
          })
        : 0;
      const queuedCount = isArchived ? undefined : deps.queuedCounts?.[row.id];
      const companion =
        row.companionBotId && row.companionRole
          ? {
              id: row.companionBotId,
              role: row.companionRole,
              ...(row.companionName ? { name: row.companionName } : {}),
            }
          : undefined;
      const ownerBotId = deps.ownerBotBySessionId?.get(row.id);
      const item: TaskInboxViewItem = {
        id: row.id,
        title,
        kind: canonical ? 'companion' : 'task',
        ...(project ? { project } : {}),
        section,
        phase,
        ...(waitingKind ? { waitingKind } : {}),
        attention: needsAttention,
        ...(waiting ? { waiting: true } : {}),
        ...(errored ? { errored: true } : {}),
        ...(unread ? { unread: true } : {}),
        ...(following ? { following: true } : {}),
        ...(row.pinnedAt != null ? { pinned: true } : {}),
        ...(isArchived ? { archived: true } : {}),
        ...(snoozedUntilIso ? { snoozedUntil: snoozedUntilIso } : {}),
        ...(ownerBotId ? { ownerBotId } : {}),
        ...(companion ? { companion } : {}),
        ...(typeof queuedCount === 'number' && queuedCount > 0 ? { queuedCount } : {}),
        ...(idleMinutes !== undefined ? { idleMinutes } : {}),
        ...(sortAt > 0 ? { lastActivityAt: new Date(sortAt).toISOString() } : {}),
        ...(input.currentSessionId === row.id ? { isCurrent: true } : {}),
        ...(action ? { action } : {}),
        ...(preview ? { preview } : {}),
      };
      return {
        item,
        rank,
        sortAt,
        snoozeUntilMs,
        needsAttention,
        working: running || section === 'working',
        inInbox: section === 'inbox',
        snoozed: section === 'snoozed',
        archived: inProcessedSection,
        searchHaystack: `${title} ${project ?? ''} ${preview ?? ''} ${action ?? ''}`.toLowerCase(),
      };
    }),
  );

  const archivedCount = deps.archivedCount === undefined
    ? entries.filter((e) => e.archived).length
    : deps.archivedCount + entries.filter((e) => e.archived && !e.item.archived).length;
  const counts: TaskInboxViewCounts = {
    inbox: entries.filter((e) => e.inInbox).length,
    working: entries.filter((e) => e.working).length,
    needsAttention: entries.filter((e) => e.needsAttention).length,
    snoozed: entries.filter((e) => e.snoozed).length,
    ...(deps.archivedCount !== undefined || entries.some((e) => e.archived) ? { archived: archivedCount } : {}),
  };

  const viewEntries = entries.filter((entry) => {
    if (view === 'inbox') return entry.inInbox;
    if (view === 'working') return entry.working;
    if (view === 'needs_attention') return entry.needsAttention;
    if (view === 'snoozed') return entry.snoozed;
    if (view === 'archived') return entry.archived;
    return !entry.archived;
  });
  const attributeFiltered = viewEntries.filter((entry) => {
    if (!matchesPhaseFilter(entry.item, input.phase)) return false;
    if (input.idleAtLeastMinutes !== undefined) {
      if (entry.item.idleMinutes === undefined || entry.item.idleMinutes < input.idleAtLeastMinutes) return false;
    }
    if (input.activeWithinMinutes !== undefined) {
      if (entry.sortAt <= 0 || entry.sortAt < nowMs - input.activeWithinMinutes * 60_000) return false;
    }
    return true;
  });
  const filtered = needle
    ? attributeFiltered.filter((entry) => matchesVoiceTaskQuery(entry.searchHaystack, needle))
    : attributeFiltered;
  if (view === 'snoozed') {
    filtered.sort((a, b) => a.snoozeUntilMs - b.snoozeUntilMs || a.item.id.localeCompare(b.item.id));
  } else {
    filtered.sort((a, b) => a.rank - b.rank || b.sortAt - a.sortAt || b.item.id.localeCompare(a.item.id));
  }
  const page = filtered.slice(offset, offset + limit);
  const hasMore = offset + page.length < filtered.length;
  const nextCursor = hasMore ? encodeTaskInboxCursor(offset + page.length) : null;
  const recentInView =
    needle && filtered.length === 0 && attributeFiltered.length > 0 && offset === 0
      ? [...attributeFiltered]
          .sort((a, b) => a.rank - b.rank || b.sortAt - a.sortAt)
          .slice(0, Math.min(limit, 5))
          .map((e) => e.item)
      : undefined;

  return {
    view,
    totalMatching: filtered.length,
    counts,
    tasks: page.map((e) => e.item),
    ...(hasMore ? { hasMore: true, nextCursor } : {}),
    ...(recentInView ? { queryMatched: false as const, recentInView } : {}),
  };
}

export async function readTaskInboxViewFromDb(
  db: DbClient['drizzle'],
  args: {
    sessionIds?: readonly string[] | null;
    callerSessionId?: string;
    teammateId?: string;
    includeCindyPeers?: boolean;
    originSessionId?: string;
    remoteVisibleOnly?: boolean;
    view?: TaskInboxViewMode;
    query?: string;
    phase?: TaskInboxPhaseFilter;
    idleAtLeastMinutes?: number;
    activeWithinMinutes?: number;
    cursor?: string;
    limit?: number;
    maxLimit?: number;
    defaultLimit?: number;
  },
  deps: {
    createActivityReader(
      persisted: ReadonlyMap<string, PersistedSessionActivityFacts>,
      rows: readonly TaskInboxRow[],
    ): (sessionId: string) => Promise<SessionActivitySnapshot>;
    getLiveSession?(sessionId: string): TaskInboxLiveSessionLike | null | undefined;
    isProjectMuted?(row: TaskInboxRow): boolean;
    listQueuedCounts?(sessionIds: string[]): Promise<Record<string, number> | null>;
    getUserDataDir?(): string | null;
    now?(): number;
  },
): Promise<TaskInboxViewResult> {
  const remoteVisibleOnly = args.remoteVisibleOnly === true;
  const userDataDir = deps.getUserDataDir?.() ?? null;
  const matchedBotIds = new Set<string>();
  if (args.teammateId) {
    matchedBotIds.add(args.teammateId);
    if (args.includeCindyPeers) {
      for (const cindyId of await listCindyBotIdsInDb(db, remoteVisibleOnly)) {
        matchedBotIds.add(cindyId);
      }
    }
  }

  const needArchivedRows =
    args.view === 'archived' ||
    matchedBotIds.size > 0 ||
    Boolean(args.originSessionId);

  const [activeRows, archivedRows, followingSessionIds, autoRunTimings, ownership, originHidden] = await Promise.all([
    queryVisibleTaskInboxRows(db, {
      sessionIds: args.sessionIds,
      status: 'active',
      remoteVisibleOnly,
    }),
    needArchivedRows
      ? queryVisibleTaskInboxRows(db, {
          sessionIds: args.sessionIds,
          status: 'archived',
          remoteVisibleOnly,
          includeContent: args.view === 'archived',
        })
      : Promise.resolve<TaskInboxRow[]>([]),
    queryFollowingSessionIds(db),
    queryAutoRunTimings(db),
    loadBotOwnershipIndex(db, userDataDir, remoteVisibleOnly),
    remoteVisibleOnly && args.originSessionId && !args.originSessionId.includes('::')
      ? isRemoteTaskOriginHidden(db, args.originSessionId)
      : Promise.resolve(false),
  ]);

  let archivedCountSql: number | undefined;
  if (!needArchivedRows) {
    const conds = [
      eq(sessions.status, 'archived'),
      isNull(sessions.hiddenAt),
      or(
        and(ordinaryTaskSourceFilter(), ne(sessions.source, 'plugin-page')),
        eq(sessions.source, 'bot'),
      ),
      or(isNull(sessions.orcaRole), ne(sessions.orcaRole, 'worker')),
      sql.raw(remoteVisibleSessionSql('sessions')),
    ];
    if (args.sessionIds) {
      if (args.sessionIds.length === 0) {
        archivedCountSql = 0;
      } else {
        conds.push(inArray(sessions.id, [...args.sessionIds]));
      }
    }
    conds.push(isNull(sessions.orcaRemoteLead));
    if (archivedCountSql === undefined) {
      const [counted] = await db
        .select({ total: sql<number>`count(*)` })
        .from(sessions)
        .where(and(...conds));
      archivedCountSql = Number(counted?.total ?? 0);
    }
  }

  const ownerBotBySessionId = new Map<string, string>();
  const teammateHidden = Boolean(args.teammateId && ownership.hiddenLocalBotIds.has(args.teammateId));
  const matchesOwnerScope = (row: TaskInboxRow): boolean => {
    if (originHidden || teammateHidden) return false;
    const createdBy = parseSessionCreatedBy(row.createdBySession ?? null);
    if (args.originSessionId && (
      createdBy?.sessionId !== args.originSessionId
        || (createdBy.botId && ownership.hiddenLocalBotIds.has(createdBy.botId))
    )) return false;
    const owners = resolveRowOwnerBotIds(row, createdBy, ownership);
    let preferredOwner: string | null = null;
    if (args.teammateId && owners.has(args.teammateId)) {
      preferredOwner = args.teammateId;
    } else if (
      row.companionRole &&
      row.companionRole !== 'canonical' &&
      row.companionRole !== 'history' &&
      row.companionBotId
    ) {
      preferredOwner = row.companionBotId;
    } else if (createdBy?.botId) {
      preferredOwner = createdBy.botId;
    } else {
      preferredOwner = [...owners][0] ?? null;
    }
    if (preferredOwner && (!remoteVisibleOnly || ownership.visibleBotIds.has(preferredOwner))) {
      ownerBotBySessionId.set(row.id, preferredOwner);
    }

    if (matchedBotIds.size === 0) return true;
    if (row.companionRole === 'canonical' || row.companionRole === 'history') return false;
    return [...owners].some(id => matchedBotIds.has(id));
  };

  const projectVisibleCompanion = (row: TaskInboxRow): TaskInboxRow => (
    remoteVisibleOnly && row.companionBotId && !ownership.visibleBotIds.has(row.companionBotId)
      ? { ...row, companionBotId: null, companionRole: null, companionName: null }
      : row
  );
  const filteredActive = activeRows.filter(matchesOwnerScope).map(projectVisibleCompanion);
  const filteredArchived = archivedRows.filter(matchesOwnerScope).map(projectVisibleCompanion);
  const allRows = args.view === 'archived'
    ? [...filteredActive, ...filteredArchived]
    : filteredActive;

  const activeLeadIds = filteredActive
    .filter((row) => row.orcaRole === 'lead')
    .map((row) => row.id);
  const activeWorkersByLead = activeLeadIds.length > 0
    ? await queryActiveOrcaWorkersByLead(db, activeLeadIds)
    : new Map<string, ActiveOrcaWorkerRow[]>();
  const persistedFacts = buildPersistedActivityFactsMap(filteredActive);
  for (const workers of activeWorkersByLead.values()) {
    for (const worker of workers) {
      if (worker.executionDeviceId != null || persistedFacts.has(worker.sessionId)) continue;
      persistedFacts.set(worker.sessionId, {
        status: 'active',
        title: worker.title,
        startedAt: worker.activeTurnStartedAt,
        endedAt: worker.lastTurnEndedAt,
        clearedAt: worker.clearedAt,
      });
    }
  }
  const readActivity = deps.createActivityReader(persistedFacts, filteredActive);
  const [runningOrcaLeadIds, queuedCounts] = await Promise.all([
    activeWorkersByLead.size > 0
      ? resolveRunningOrcaLeadIds(activeWorkersByLead, {
          readActivity,
          getLiveSession: deps.getLiveSession,
        })
      : Promise.resolve<ReadonlySet<string> | undefined>(undefined),
    deps.listQueuedCounts && filteredActive.length > 0
      ? deps.listQueuedCounts(filteredActive.map((row) => row.id))
      : Promise.resolve<Record<string, number> | null>(null),
  ]);

  return projectTaskInboxView(
    allRows,
    {
      ...args,
      ...(args.callerSessionId ? { currentSessionId: args.callerSessionId } : {}),
    },
    {
      readActivity,
      getLiveSession: deps.getLiveSession,
      followingSessionIds,
      runningOrcaLeadIds,
      autoRunTimings,
      isProjectMuted: deps.isProjectMuted,
      queuedCounts,
      ownerBotBySessionId,
      archivedCount: archivedCountSql ?? filteredArchived.length,
      now: deps.now,
    },
  );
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
