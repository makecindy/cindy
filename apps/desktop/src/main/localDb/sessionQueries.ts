import { createSilentGroupRunLookup, scheduledPreviewRun } from './scheduledGroupPreview.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { localAppToolPolicy } from '../local-agent/visibleSessions.js';
import { historyCompanionJson, parseHistoryCompanion } from './historyCompanion';
import { normalizeTaskTags } from '@cindy/maker-shared';
import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import type { DbClient } from './client/DbClient';
import { isAutomationGeneratedSession } from '@cindy/maker-shared/session-list';
import { DrizzleScheduleStorage } from '../scheduler-host/storage';
import { imBindings, sessionImports, sessions } from './schema';
import { ordinaryTaskSourceFilter } from './sessionVisibility.js';
import { SESSION_LIST_IM_CHANNEL_SQL } from './sessionListProjection.sql';
import { LIST_PREVIEW_EXTRACT_SQL, LATEST_VISIBLE_PREVIEW_FILTER_SQL } from './sessionListProjection';
import { finalizePlainPreview, sessionToCamel, type SessionRowWithCount } from './mapper';
import { sessionListRevision } from './ipc/sessionListSingleFlight.js';
import { withSyncReadBatch } from '../readBatchScope.js';
import { scanPreviewRows } from './previewScan.js';
import { projectSessionContextWindow, type ContextWindowSession } from '../../shared/sessionContextWindow';

const OUTER_SESSION_ID_SQL = sql`${sql.identifier('sessions')}.${sql.identifier('id')}`;
const OUTER_SESSION_CLEARED_AT_SQL = sql`${sql.identifier('sessions')}.${sql.identifier('cleared_at')}`;

export function ordinaryTaskListFilter(): SQL | undefined {
  return and(
    or(ordinaryTaskSourceFilter(),
      and(eq(sessions.source, 'bot'), sql`EXISTS (
        SELECT 1 FROM bot_session_links task_link
        JOIN bot_profiles task_bot ON task_bot.id = task_link.bot_id
        WHERE task_link.session_id = ${OUTER_SESSION_ID_SQL} AND task_link.role IN ('routine', 'channel', 'group')
          AND task_bot.status <> 'deleting' AND (task_bot.hidden_at IS NULL OR task_bot.hidden_at = 0)
      )`)),
    isNull(sessions.hiddenAt),
  );
}

const SESSION_MESSAGE_COUNT_SQL = sql<number>`(
  CASE
    WHEN ${sessions.listMessageCount} IS NOT NULL THEN ${sessions.listMessageCount}
    ELSE (
      SELECT count(*) FROM messages m WHERE m.session_id = ${OUTER_SESSION_ID_SQL}
    )
  END
)`.as('message_count');

const LATEST_MSG_EXTRACT_SQL = sql<string | null>`(
  CASE
    WHEN sessions.source = 'plugin-page' THEN NULL
    WHEN NULLIF(${sessions.listPreview}, '') IS NOT NULL THEN NULL
    ELSE (
      SELECT ${sql.raw(LIST_PREVIEW_EXTRACT_SQL)} FROM messages m
      WHERE m.session_id = ${OUTER_SESSION_ID_SQL}
        AND ${sql.raw(LATEST_VISIBLE_PREVIEW_FILTER_SQL)}
        AND (${OUTER_SESSION_CLEARED_AT_SQL} IS NULL OR m.created_at > ${OUTER_SESSION_CLEARED_AT_SQL})
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
    )
  END
)`.as('latest_message_extract');
const LATEST_MSG_ROLE_SQL = sql<string | null>`(
  CASE
    WHEN sessions.source = 'plugin-page' THEN NULL
    WHEN ${sessions.listPreviewRole} IS NOT NULL AND ${sessions.listPreview} IS NOT '' THEN ${sessions.listPreviewRole}
    ELSE (
      SELECT m.role FROM messages m
      WHERE m.session_id = ${OUTER_SESSION_ID_SQL}
        AND ${sql.raw(LATEST_VISIBLE_PREVIEW_FILTER_SQL)}
        AND (${OUTER_SESSION_CLEARED_AT_SQL} IS NULL OR m.created_at > ${OUTER_SESSION_CLEARED_AT_SQL})
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
    )
  END
)`.as('latest_message_role');

export interface SessionListRow {
  preparedPreview?: string | null;
  archivedSchedule?: { id: string; name: string } | null;
  session: typeof sessions.$inferSelect;
  messageCount: number;
  scheduledPreviewRun?: string | null;
  latestMessageExtract: string | null;
  latestMessageRole: string | null;
  orcaLeadSessionId?: string | null;
  pluginSessionJson?: string | null;
  importSource?: string | null;
  imChannel?: string | null;
  tagsJson?: string;
  companionJson?: string | null;
}

export const PLUGIN_SESSION_SOURCE_SQL = sql<string | null>`CASE WHEN sessions.source = 'plugin-page' THEN (
  SELECT CASE WHEN json_valid(r.payload) THEN
    json_object('instanceId', r.plugin_id, 'name', json_extract(r.payload, '$.name'),
      'hoverText', json_extract(r.payload, '$.hoverText'), 'phase', json_extract(r.payload, '$.phase')) END
  FROM plugin_task_requests r WHERE r.id = sessions.id AND r.operation = 'createPage'
) END`.as('plugin_session_json');

export const IM_SESSION_CHANNEL_SQL = sql<string | null>`${sql.raw(SESSION_LIST_IM_CHANNEL_SQL)}`.as('resolved_im_channel');

function sessionReadSelection(includePluginSession: boolean) {
  return {
    session: sessions,
    ...(includePluginSession ? { pluginSessionJson: PLUGIN_SESSION_SOURCE_SQL } : {}),
    imChannel: IM_SESSION_CHANNEL_SQL,
    companionJson: historyCompanionJson(OUTER_SESSION_ID_SQL).as('companion_json'),
    tagsJson:
      sql<string>`(SELECT coalesce(json_group_array(json_object('id',t.id,'name',t.name,'nameCustomized',json(CASE WHEN t.name_customized THEN 'true' ELSE 'false' END),'color',t.color,'favoriteOrder',t.favorite_order,'sortOrder',t.sort_order,'revision',t.revision)), '[]') FROM task_tags t JOIN session_task_tags st ON st.tag_id=t.id WHERE st.session_id=${OUTER_SESSION_ID_SQL})`.as(
        'tags_json',
      ),
    messageCount: SESSION_MESSAGE_COUNT_SQL,
    scheduledPreviewRun: scheduledPreviewRun(true),
    latestMessageExtract: LATEST_MSG_EXTRACT_SQL,
    latestMessageRole: LATEST_MSG_ROLE_SQL,
  };
}

function hideSilentGroupPreview(row: SessionListRow, isSilent: ReturnType<typeof createSilentGroupRunLookup>): SessionListRow {
  if (!isSilent(row.scheduledPreviewRun)) return row;
  return {
    ...row,
    session: { ...row.session, listPreview: null, listPreviewRole: null },
    latestMessageExtract: null,
    latestMessageRole: null,
  };
}

export function flattenSessionReadRow(row: SessionListRow): SessionRowWithCount {
  return { ...row.session, ...(row.archivedSchedule !== undefined ? { archivedSchedule: row.archivedSchedule } : {}), pluginSessionJson: row.pluginSessionJson,
    preparedPreview: row.preparedPreview,
    ...(row.imChannel ? { imChannel: row.imChannel } : {}),
    ...(row.importSource ? { importSource: row.importSource } : {}),
    ...(row.orcaLeadSessionId ? { orcaLeadSessionId: row.orcaLeadSessionId } : {}),
    companion: parseHistoryCompanion(row.companionJson),
    tags: normalizeTaskTags(JSON.parse(row.tagsJson ?? '[]')), messageCount: row.messageCount,
    latestMessageExtract: row.latestMessageExtract, latestMessageRole: row.latestMessageRole };
}

export function projectSessionReadResult(
  row: SessionRowWithCount,
  resolve?: (session: ContextWindowSession) => number | null,
) {
  return { ...sessionToCamel(projectSessionContextWindow(row, resolve)), localAppToolPolicy: localAppToolPolicy(row.id) };
}

function formatListPreview(row: SessionListRow) {
  return row.session.listPreview
    ? finalizePlainPreview(row.session.listPreview, row.session.listPreviewRole)
    : finalizePlainPreview(row.latestMessageExtract, row.latestMessageRole);
}

export async function readSessionListWithPreviews(
  read: () => Promise<SessionListRow[]>,
  assertCurrent: () => void,
): Promise<SessionListRow[]> {
  const revision = sessionListRevision();
  const rows = await read();
  assertCurrent();
  if (!rows.length) return rows;
  await scanPreviewRows(rows, 'sessions:list:preview', assertCurrent, row => {
    row.preparedPreview = formatListPreview(row);
  });
  if (revision === sessionListRevision()) return rows;

  const current = await read();
  assertCurrent();
  const previous = new Map(rows.map(row => [row.session.id, row]));
  for (const row of current) {
    const old = previous.get(row.session.id);
    row.preparedPreview = old && old.session.listPreview === row.session.listPreview
      && old.session.listPreviewRole === row.session.listPreviewRole
      && old.latestMessageExtract === row.latestMessageExtract && old.latestMessageRole === row.latestMessageRole
      ? old.preparedPreview : formatListPreview(row);
  }
  return current;
}

export function projectSessionListRows(
  rows: readonly SessionListRow[],
  resolve?: (session: ContextWindowSession) => number | null,
) {
  return withSyncReadBatch(() =>
    rows.map((row) => projectSessionReadResult(flattenSessionReadRow(row), resolve)),
  );
}

export function projectSessionDetail(
  row: SessionRowWithCount,
  resolve?: (session: ContextWindowSession) => number | null,
  productStartedAt = row.activeTurnStartedAt,
  settledProductEndedAt?: number | null,
) {
  const start = settledProductEndedAt === undefined ? row.activeTurnStartedAt : productStartedAt;
  const end = settledProductEndedAt === undefined ? row.lastTurnEndedAt : settledProductEndedAt;
  const turnElapsedMs = row.status !== 'deleted' && start != null && start > (row.clearedAt ?? 0)
    ? Math.max(0, (end != null && end >= start ? end : Date.now()) - (productStartedAt ?? start))
    : null;
  return { ...projectSessionReadResult(row, resolve), turnElapsedMs };
}

export async function selectSessionsByIds(
  db: DbClient['drizzle'],
  ids: readonly string[],
  includePluginSession = false,
  includeImportSource = false,
): Promise<SessionRowWithCount[]> {
  const unique = [...new Set(ids)];
  const result = new Map<string, SessionRowWithCount>();
  const isSilent = createSilentGroupRunLookup();
  for (let offset = 0; offset < unique.length; offset += 256) {
    const rows = await db.select(sessionReadSelection(includePluginSession)).from(sessions)
      .where(inArray(sessions.id, unique.slice(offset, offset + 256)));
    for (const row of rows) result.set(row.session.id, flattenSessionReadRow(hideSilentGroupPreview(row, isSilent)));
  }
  if (includeImportSource && result.size > 0) {
    const importSources = await selectSessionImportSources(db, [...result.keys()]);
    for (const [id, source] of importSources) {
      const existing = result.get(id);
      if (existing) existing.importSource = source;
    }
  }
  return unique.flatMap((id) => { const row = result.get(id); return row ? [row] : []; });
}

export async function selectSessionWithCount(
  db: DbClient['drizzle'],
  id: string,
  includePluginSession = false,
  includeImportSource = false,
): Promise<SessionRowWithCount | undefined> {
  return (await selectSessionsByIds(db, [id], includePluginSession, includeImportSource))[0];
}

export async function selectOrdinarySessionWithCount(
  db: DbClient['drizzle'],
  id: string,
  includePluginSession = false,
  includeImportSource = false,
): Promise<SessionRowWithCount | undefined> {
  const [row] = await db.select(sessionReadSelection(includePluginSession)).from(sessions)
    .where(and(eq(sessions.id, id), ne(sessions.status, 'deleted'), ordinaryTaskListFilter()))
    .limit(1);
  if (!row) return undefined;
  const importSource = includeImportSource
    ? (await selectSessionImportSources(db, [row.session.id])).get(row.session.id)
    : undefined;
  const nextRow = importSource ? { ...row, importSource } : row;
  return flattenSessionReadRow(hideSilentGroupPreview(nextRow, createSilentGroupRunLookup()));
}

export async function selectSessionImportSources(
  db: DbClient['drizzle'],
  sessionIds: readonly string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(sessionIds)];
  const sources = new Map<string, string>();
  if (unique.length === 0) return sources;
  try {
    for (let offset = 0; offset < unique.length; offset += 256) {
      const rows = await db
        .select({ sessionId: sessionImports.sessionId, source: sessionImports.source })
        .from(sessionImports)
        .where(
          and(
            inArray(sessionImports.sessionId, unique.slice(offset, offset + 256)),
            ne(sessionImports.source, 'shared'),
          ),
        );
      for (const row of rows) {
        const trimmed = row.source?.trim();
        if (row.sessionId && trimmed) sources.set(row.sessionId, trimmed);
      }
    }
    return sources;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('no such table: session_imports')) return sources;
    throw err;
  }
}

export async function selectImAttachedSessionIds(
  db: DbClient['drizzle'],
  sessionIds: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(sessionIds)];
  const attached = new Set<string>();
  if (unique.length === 0) return attached;
  try {
    for (let offset = 0; offset < unique.length; offset += 256) {
      const rows = await db
        .select({ targetSessionId: imBindings.targetSessionId })
        .from(imBindings)
        .where(inArray(imBindings.targetSessionId, unique.slice(offset, offset + 256)));
      for (const row of rows) {
        if (row.targetSessionId) attached.add(row.targetSessionId);
      }
    }
    return attached;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('no such table: im_bindings')) return attached;
    throw err;
  }
}

export async function isSessionImAttachedInDb(
  db: DbClient['drizzle'],
  sessionId: string,
): Promise<boolean> {
  return (await selectImAttachedSessionIds(db, [sessionId])).has(sessionId);
}

export async function selectOrdinarySessionListRows(
  db: DbClient['drizzle'],
  query: {
    cap: number;
    statusFilter: 'active' | 'archived' | null;
    includePinned?: boolean;
    separatePinned?: boolean;
    includePluginSession?: boolean;
    includeImportSource?: boolean;
    before?: { updatedAt: number; id: string };
    ids?: readonly string[];
  },
): Promise<SessionListRow[]> {
  if (query.ids?.length === 0) return [];
  const where = and(
    ordinaryTaskListFilter(),
    query.statusFilter ? eq(sessions.status, query.statusFilter) : ne(sessions.status, 'deleted'),
    query.ids ? inArray(sessions.id, [...query.ids]) : undefined,
  );
  const isSilent = createSilentGroupRunLookup();
  const windowFilter = query.separatePinned ? and(where, isNull(sessions.pinnedAt)) : where;
  const rows = await selectSessionListRows(
    db,
    windowFilter,
    query.cap,
    query.before,
    query.includePluginSession,
    isSilent,
    query.includeImportSource,
  );
  if (query.includePinned) {
    const pinnedRows = await selectSessionListRows(
      db,
      and(where, isNotNull(sessions.pinnedAt)),
      null,
      undefined,
      query.includePluginSession,
      isSilent,
      query.includeImportSource,
    );
    const seen = new Set(rows.map(row => row.session.id));
    for (const row of pinnedRows) {
      if (seen.has(row.session.id)) continue;
      seen.add(row.session.id);
      rows.push(row);
    }
  }
  if (query.statusFilter === 'archived') await attachArchivedScheduleBindings(db, rows);
  return rows;
}

async function attachArchivedScheduleBindings(db: DbClient['drizzle'], rows: SessionListRow[]) {
  const candidates = rows.filter(row => isAutomationGeneratedSession(row.session));
  if (!candidates.length) return;
  const bindings = await DrizzleScheduleStorage.archivedPageBindings(db, candidates.map(row => row.session));
  for (const row of candidates) row.archivedSchedule = bindings.get(row.session.id) ?? null;
}

export async function selectSessionListRows(
  db: DbClient['drizzle'],
  where: SQL | undefined,
  cap: number | null,
  before?: { updatedAt: number; id: string },
  includePluginSession = false,
  isSilent = createSilentGroupRunLookup(),
  includeImportSource = false,
): Promise<SessionListRow[]> {
  if (before) where = and(where, sql`(${sessions.updatedAt} < ${before.updatedAt}
    OR (${sessions.updatedAt} = ${before.updatedAt} AND ${sessions.id} < ${before.id}))`);
  const pickedBase = db.select({ id: sessions.id }).from(sessions).where(where);
  const picked = db
    .$with('picked')
    .as(
      cap === null
        ? pickedBase.orderBy(desc(sessions.updatedAt), desc(sessions.id))
        : pickedBase.orderBy(desc(sessions.updatedAt), desc(sessions.id)).limit(cap),
    );
  const rows = await db
    .with(picked)
    .select({
      ...sessionReadSelection(includePluginSession),
      orcaLeadSessionId: sql<string | null>`CASE WHEN sessions.orca_role = 'worker' THEN (
        SELECT t.lead_session_id FROM orca_workers w JOIN orca_teams t ON t.id = w.team_id
        WHERE w.session_id = ${OUTER_SESSION_ID_SQL} AND t.status = 'active'
      ) END`.as('orca_lead_session_id'),
    })
    .from(sessions)
    .innerJoin(picked, eq(picked.id, sessions.id))
    .orderBy(desc(sessions.updatedAt), desc(sessions.id));
  if (rows.length === 0) return [];
  if (!includeImportSource) return rows.map((row) => hideSilentGroupPreview(row, isSilent));
  const importSources = await selectSessionImportSources(db, rows.map((row) => row.session.id));
  return rows.map((row) => {
    const importSource = importSources.get(row.session.id);
    return hideSilentGroupPreview(importSource ? { ...row, importSource } : row, isSilent);
  });
}

export function userSendTimestamp(atMs?: number): number {
  const ts = typeof atMs === 'number' && Number.isFinite(atMs) && atMs > 0 ? Math.floor(atMs) : Date.now();
  if (ts > 8_640_000_000_000_000) throwIpcError('INVALID_PARAMS', 'Send time exceeds the Date range');
  return ts;
}

export async function touchUserSendRow(db: DbClient['drizzle'], id: string, ts: number) {
  return db
    .update(sessions)
    .set({
      userSendAt: ts,
      lastActivityAt: sql`MAX(COALESCE(${sessions.lastActivityAt}, 0), ${ts})`,
      updatedAt: sql`MAX(${sessions.updatedAt}, ${ts})`,
    })
    .where(
      and(
        eq(sessions.id, id),
        sql`(${sessions.userSendAt} IS NULL OR ${sessions.userSendAt} < ${ts})`,
      ),
    )
    .returning({
      userSendAt: sessions.userSendAt,
      lastActivityAt: sessions.lastActivityAt,
      updatedAt: sessions.updatedAt,
      workingDir: sessions.workingDir,
      projectDir: sessions.projectDir,
      workspaceKind: sessions.workspaceKind,
      remoteHostId: sessions.remoteHostId,
      source: sessions.source,
      orcaRole: sessions.orcaRole,
    }).all();
}
