import { randomBytes } from 'node:crypto';
import { and, count, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';

import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState.js';
import { createLogger } from '../../logger';
import { getDbClient } from '../../localDb/client/current';
import { botSessionLinks, messages, sessions } from '../../localDb/schema';
import { throwIpcError } from '../../utils/ipcValidate';
import type {
  BotImConnectionLane,
  BotImConnectionLanesPayload,
  BotImConnectionRecord,
  BotImLaneKind,
  BotImTaskArchiveActivity,
} from '../../../shared/botImConnection';
import { archiveBotImTaskRow, listBotImConnections, readBotImConnection, type BotImTaskArchiveCleanup } from './botImConnectionStore';
export { parseLaneRouteKey } from './imBotBindingRoute';
import { companionConnectionRouteKeyPrefix, parseLaneRouteKey } from './imBotBindingRoute';

const log = createLogger('im:bot-lanes');

export interface BotImLaneRuntimeDeps {
  isTurnRunning(sessionId: string): boolean;
  restartSession(sessionId: string): Promise<void>;
}

export interface BotImLaneLink {
  sessionId: string;
  role: 'canonical' | 'channel';
  routeKey: string | null;
}

export interface BotImLaneActivity {
  lastActivityAt: number | null;
  lastTurnFailed: boolean;
  contextMessageCount: number;
  origin: { chatName: string | null; senderName: string | null };
}

export interface BotImLaneStore {
  listLinks(botId: string): Promise<BotImLaneLink[]>;
  readActivity(sessionId: string): Promise<BotImLaneActivity>;
  readArchiveActivity(sessionId: string, archive?: number | BotImTaskArchiveActivity): Promise<{
    messageId: string | null;
    hasNewActivity: boolean;
  }>;
}

export interface BotImLaneListOptions {
  knownGroups?: (record: BotImConnectionRecord) => Promise<Array<{ chatId: string; chatName: string | null }>>;
}

let deps: BotImLaneRuntimeDeps | null = null;

export function configureBotImLaneRuntime(next: BotImLaneRuntimeDeps | null): void {
  deps = next;
}

function readOrigin(agentMeta: string | null): BotImLaneActivity['origin'] {
  if (!agentMeta) return { chatName: null, senderName: null };
  try {
    const origin = (JSON.parse(agentMeta) as { imSource?: { origin?: unknown } } | null)?.imSource?.origin;
    const o = origin && typeof origin === 'object' ? (origin as Record<string, unknown>) : {};
    const chat = o.chat && typeof o.chat === 'object' ? (o.chat as Record<string, unknown>) : {};
    const sender = o.sender && typeof o.sender === 'object' ? (o.sender as Record<string, unknown>) : {};
    const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
    return { chatName: text(chat.name), senderName: text(sender.name) };
  } catch {
    return { chatName: null, senderName: null };
  }
}

async function readLatestActivity(db: ReturnType<typeof getDbClient>['drizzle'], sessionId: string) {
  const [latest] = await db
    .select({ role: messages.role, createdAt: messages.createdAt })
    .from(messages)
    .where(and(
      eq(messages.sessionId, sessionId),
      isNull(messages.rewindAt),
      inArray(messages.role, ['user', 'assistant', 'error']),
      sql`(${messages.role} != 'assistant' OR ${messages.agentMeta} IS NULL OR NOT json_valid(${messages.agentMeta}) OR json_type(${messages.agentMeta}, '$.compactBoundary') IS NULL)`,
    ))
    .orderBy(desc(messages.createdAt), desc(sql<number>`rowid`))
    .limit(1);
  return latest;
}

const dbLaneStore: BotImLaneStore = {
  async listLinks(botId) {
    const rows = await getDbClient()
      .drizzle.select({
        sessionId: botSessionLinks.sessionId,
        role: botSessionLinks.role,
        routeKey: botSessionLinks.routeKey,
      })
      .from(botSessionLinks)
      .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
      .where(and(
        eq(botSessionLinks.botId, botId),
        inArray(botSessionLinks.role, ['canonical', 'channel']),
        isNull(botSessionLinks.archivedAt),
        eq(sessions.source, 'bot'),
        eq(sessions.status, 'active'),
      ));
    return rows.flatMap((row) =>
      row.role === 'canonical' || row.role === 'channel'
        ? [{ sessionId: row.sessionId, role: row.role, routeKey: row.routeKey }]
        : [],
    );
  },

  async readActivity(sessionId) {
    const db = getDbClient().drizzle;
    const messageRowid = sql<number>`rowid`;
    const visible = and(eq(messages.sessionId, sessionId), isNull(messages.rewindAt));
    const [session] = await db
      .select({ clearedAt: sessions.clearedAt })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    const [rebuild] = await db
      .select({ createdAt: messages.createdAt })
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'context_rebuild')))
      .orderBy(desc(messages.createdAt), desc(messageRowid))
      .limit(1);
    const latest = await readLatestActivity(db, sessionId);
    const [lastUser] = await db
      .select({ agentMeta: messages.agentMeta })
      .from(messages)
      .where(and(visible, eq(messages.role, 'user')))
      .orderBy(desc(messages.createdAt), desc(messageRowid))
      .limit(1);
    const rebuiltAt = rebuild?.createdAt ?? 0;
    const contextStart = Math.max(rebuiltAt, session?.clearedAt ?? 0);
    const [counted] = await db
      .select({ n: count() })
      .from(messages)
      .where(and(visible, eq(messages.role, 'user'), gt(messages.createdAt, contextStart)));
    return {
      lastActivityAt: latest?.createdAt ?? null,
      lastTurnFailed: latest?.role === 'error' && latest.createdAt >= rebuiltAt,
      contextMessageCount: Number(counted?.n ?? 0),
      origin: readOrigin(lastUser?.agentMeta ?? null),
    };
  },

  async readArchiveActivity(sessionId, archive) {
    const db = getDbClient().drizzle;
    if (typeof archive === 'number') {
      const latest = await readLatestActivity(db, sessionId);
      return { messageId: null, hasNewActivity: latest !== undefined && latest.createdAt > archive };
    }
    const afterAnchor = archive?.messageId === undefined || archive.messageId === null
      ? undefined
      : sql`rowid > coalesce((select rowid from messages where id = ${archive.messageId} and session_id = ${sessionId}), 0)`;
    const [latest] = await db.select({ id: messages.id }).from(messages).where(and(
      eq(messages.sessionId, sessionId),
      isNull(messages.rewindAt),
      inArray(messages.role, ['user', 'assistant', 'error']),
      sql`(${messages.role} != 'assistant' OR ${messages.agentMeta} IS NULL OR NOT json_valid(${messages.agentMeta}) OR json_type(${messages.agentMeta}, '$.compactBoundary') IS NULL)`,
      afterAnchor,
    )).orderBy(desc(sql<number>`rowid`)).limit(1);
    return { messageId: latest?.id ?? null, hasNewActivity: latest !== undefined };
  },
};

let store: BotImLaneStore = dbLaneStore;

export function readBotImLaneActivity(sessionId: string) {
  return store.readActivity(sessionId);
}

export function readBotImLaneArchiveActivity(sessionId: string, messageId?: string | null) {
  return store.readArchiveActivity(sessionId, messageId === undefined ? undefined : { messageId, generation: '' });
}

export function isBotImLaneRunning(sessionId: string): boolean {
  return deps?.isTurnRunning(sessionId) === true;
}

export async function restartBotImLaneSession(sessionId: string, assertCurrent?: () => void): Promise<void> {
  if (!deps) throwIpcError('PRECONDITION_FAILED', 'LANE_RESET_UNAVAILABLE');
  assertCurrent?.();
  await deps.restartSession(sessionId);
  assertCurrent?.();
}

type ScopedLink = { sessionId: string; kind: BotImLaneKind; chatId: string | null; threadId: string | null };

async function listScopedLinks(record: BotImConnectionRecord): Promise<ScopedLink[]> {
  if (!record.botContextId) return [];
  const prefix = companionConnectionRouteKeyPrefix(record.channel, record.botContextId);
  const scoped: ScopedLink[] = [];
  for (const link of await store.listLinks(record.botId)) {
    if (link.role === 'canonical') {
      scoped.push({ sessionId: link.sessionId, kind: 'owner-dm', chatId: null, threadId: null });
      continue;
    }
    const lane = parseLaneRouteKey(prefix, link.routeKey);
    if (lane) scoped.push({ sessionId: link.sessionId, ...lane });
  }
  return scoped;
}

function requireRecord(id: string): BotImConnectionRecord {
  const record = readBotImConnection(id);
  if (!record) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  return record;
}

function archiveBoundary(record: BotImConnectionRecord, sessionId: string, cutoff: number): number | BotImTaskArchiveActivity {
  return record.archivedTaskActivity && Object.hasOwn(record.archivedTaskActivity, sessionId)
    ? record.archivedTaskActivity[sessionId]
    : cutoff;
}

export async function listBotImConnectionLanes(
  id: string,
  options: BotImLaneListOptions = {},
): Promise<BotImConnectionLanesPayload> {
  const record = requireRecord(id);
  const links = await listScopedLinks(record);
  if (links.length === 0) return { connectionId: id, lanes: [] };
  const groupNames = new Map<string, string>();
  if (options.knownGroups && links.some((link) => link.kind === 'group' || link.kind === 'topic')) {
    try {
      for (const group of await options.knownGroups(record)) {
        if (group.chatName) groupNames.set(group.chatId, group.chatName);
      }
    } catch (err) {
      log.warn(`bot im connection ${id}: known groups unavailable: ${String(err)}`);
    }
  }
  const rows = await Promise.all(
    links.map(async (link): Promise<BotImConnectionLane | null> => {
      const archivedAt = record.archivedTaskRows?.[link.sessionId];
      if (typeof archivedAt === 'number') {
        const activity = await store.readArchiveActivity(link.sessionId, archiveBoundary(record, link.sessionId, archivedAt));
        if (!activity.hasNewActivity) return null;
      }
      const activity = await store.readActivity(link.sessionId);
      const running = isBotImLaneRunning(link.sessionId);
      const name =
        link.kind === 'owner-dm'
          ? null
          : link.kind === 'guest-dm'
            ? activity.origin.senderName
            : (groupNames.get(link.chatId ?? '') ?? activity.origin.chatName);
      return {
        sessionId: link.sessionId,
        kind: link.kind,
        chatId: link.chatId,
        threadId: link.threadId,
        name,
        state: running ? 'running' : activity.lastTurnFailed ? 'failed' : 'idle',
        lastActivityAt: activity.lastActivityAt,
        contextMessageCount: activity.contextMessageCount,
      };
    }),
  );
  const lanes = rows.filter((lane): lane is BotImConnectionLane => lane !== null);
  lanes.sort((a, b) => {
    if (a.kind === 'owner-dm' || b.kind === 'owner-dm') return a.kind === 'owner-dm' ? -1 : 1;
    return (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);
  });
  return { connectionId: id, lanes };
}

export async function resetBotImConnectionLane(
  id: string,
  sessionId: string,
  options: BotImLaneListOptions = {},
): Promise<BotImConnectionLanesPayload> {
  const record = requireRecord(id);
  const links = await listScopedLinks(record);
  const link = links.find((item) => item.sessionId === sessionId);
  if (!link) throwIpcError('NOT_FOUND', 'LANE_NOT_FOUND');
  if (!deps) throwIpcError('PRECONDITION_FAILED', 'LANE_RESET_UNAVAILABLE');
  try {
    await restartBotImLaneSession(sessionId);
  } catch (err) {
    log.warn(`bot im connection ${id}: reset lane ...${sessionId.slice(-8)} (${link.kind}) failed: ${String(err)}`);
    throwIpcError('PRECONDITION_FAILED', 'LANE_RESET_FAILED');
  }
  log.info(`bot im connection ${id}: lane ...${sessionId.slice(-8)} (${link.kind}) restarted`);
  return listBotImConnectionLanes(id, options);
}

export async function archiveBotImConnectionLane(
  id: string,
  sessionId: string,
  options: BotImLaneListOptions = {},
): Promise<BotImConnectionLanesPayload> {
  const owner = activeOwnerScopeKey();
  const assertCurrent = () => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) {
      throwIpcError('PRECONDITION_FAILED', 'OWNER_CHANGED');
    }
  };
  assertCurrent();
  const record = requireRecord(id);
  const links = await listScopedLinks(record);
  const link = links.find((item) => item.sessionId === sessionId);
  assertCurrent();
  if (!link) throwIpcError('NOT_FOUND', 'LANE_NOT_FOUND');
  const activity = await store.readArchiveActivity(sessionId);
  assertCurrent();
  const archiveActivity = { messageId: activity.messageId, generation: randomBytes(6).toString('hex') };
  const reclaimable: BotImTaskArchiveCleanup[] = [];
  for (const candidate of [record, ...listBotImConnections().filter((item) => item.id !== id)]) {
    if (!candidate.archivedTaskRows) continue;
    let candidateLinks: ScopedLink[];
    try {
      candidateLinks = candidate.id === id ? links : await listScopedLinks(candidate);
    } catch {
      assertCurrent();
      continue;
    }
    assertCurrent();
    const linkedIds = new Set(candidateLinks.map((item) => item.sessionId));
    const cutoffs: Record<string, number> = Object.create(null);
    for (const [archivedId, cutoff] of Object.entries(candidate.archivedTaskRows)) {
      if (candidate.id === id && archivedId === sessionId) continue;
      if (!linkedIds.has(archivedId)) {
        cutoffs[archivedId] = cutoff;
        continue;
      }
      let hasNewActivity = false;
      try {
        hasNewActivity = (await store.readArchiveActivity(archivedId, archiveBoundary(candidate, archivedId, cutoff))).hasNewActivity;
      } catch {
      }
      assertCurrent();
      if (hasNewActivity) cutoffs[archivedId] = cutoff;
    }
    if (Object.keys(cutoffs).length) reclaimable.push({ connection: candidate, cutoffs });
  }
  assertCurrent();
  const current = requireRecord(id);
  if (current.botId !== record.botId || current.botContextId !== record.botContextId || current.channel !== record.channel) {
    throwIpcError('NOT_FOUND', 'LANE_NOT_FOUND');
  }
  if (!await archiveBotImTaskRow(record, sessionId, reclaimable, archiveActivity)) throwIpcError('NOT_FOUND', 'LANE_NOT_FOUND');
  assertCurrent();
  const payload = await listBotImConnectionLanes(id, options);
  assertCurrent();
  return payload;
}

export const __testing = {
  setStore(next: BotImLaneStore | null): void {
    store = next ?? dbLaneStore;
  },
};
