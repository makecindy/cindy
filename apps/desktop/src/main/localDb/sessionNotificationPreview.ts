import path from 'node:path';
import { and, desc, eq, isNull, ne, sql } from 'drizzle-orm';
import { getDbClient, tryGetDbClient } from './client/current.js';
import { getSilentContinuationTiming } from './sessionActiveTurn.js';
import { botProfiles, botSessionLinks, messages, sessions } from './schema.js';
import { botDmThreadAuthoritySql } from './botDmThreadAuthorityCore.js';
import { parseBotDmThreadRouteKey } from '../../shared/botDmThread.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { createLogger } from '../logger.js';
import { isTopLevelTitleAssistant } from './latestMessageText.logic.js';
import { extractText } from '../sessionTaskSummary.logic.js';
import { selectNotificationReply } from './sessionNotificationPreview.logic.js';
import { notificationAvatar } from '../notificationAvatar.js';
import type { NotificationAvatar } from '../notificationAvatar.js';

const log = createLogger('sessionNotificationPreview');

export interface NotificationTeammateIdentity {
  teammateBotId: string;
  teammateAvatar?: NotificationAvatar;
}

export interface SessionNotificationPreview {
  teammateName?: string;
  teammateBotId?: string;
  teammateAvatar?: NotificationAvatar;
  linkToTeammate?: boolean;
  threadRoot?: { rootSessionId: string; rootClientId: string };
  reply?: { clientId: string; text: string };
  eventId?: string;
  suppress?: boolean;
}

export interface HostNotificationSessionSnapshot {
  id: string;
  source?: string | null;
  companion?: { id: string } | null;
  workingDir?: string | null;
  activeTurnStartedAt?: number | null;
  lastTurnEndedAt?: number | null;
  clearedAt?: string | number | null;
}

export interface HostNotificationBotSnapshot {
  id: string;
  name?: string | null;
  displayName?: string | null;
  avatar?: string | null;
  status?: string | null;
  canonicalSessionId?: string | null;
  workingDir?: string | null;
  sessions?: ReadonlyArray<{
    id: string;
    role?: string | null;
    threadLinkArchived?: boolean;
    threadRoot?: { rootSessionId: string; rootClientId: string };
    unreadCount?: number;
  }>;
}

export interface HostNotificationMessageSnapshot {
  clientId?: string | null;
  role: string;
  content: unknown;
  createdAt: string | number;
  agentMeta?: Record<string, unknown> | string | null;
}

export interface HostNotificationPreviewReader {
  readSession(sessionId: string): Promise<HostNotificationSessionSnapshot | null>;
  readBot?(botId: string): Promise<HostNotificationBotSnapshot | null>;
  listBots(): Promise<readonly HostNotificationBotSnapshot[]>;
  listMessages(sessionId: string, limit: number): Promise<readonly HostNotificationMessageSnapshot[]>;
}

let hostPreviewReader: HostNotificationPreviewReader | null = null;

export function configureSessionNotificationPreviewHostReader(
  reader: HostNotificationPreviewReader | null,
): void {
  hostPreviewReader = reader;
}

function normalizeWorkspaceDir(dir: string): string {
  const resolved = path.resolve(dir).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function botIdFromWorkspacePath(dir: string): string | undefined {
  const normalized = path.resolve(dir).replace(/[\\/]+$/, '');
  if (path.basename(normalized).toLowerCase() !== 'workspace') return undefined;
  const botDir = path.dirname(normalized);
  if (path.basename(path.dirname(botDir)).toLowerCase() !== 'bots') return undefined;
  const candidate = path.basename(botDir).trim();
  return candidate || undefined;
}

function parseTimestampMs(value: string | number | null | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function hostBotName(bot: HostNotificationBotSnapshot): string {
  return (bot.displayName ?? bot.name ?? '').trim();
}

interface HostBotMatch {
  bot: HostNotificationBotSnapshot;
  canonical: boolean;
  threadRoot?: SessionNotificationPreview['threadRoot'];
}

function matchHostBotForSession(
  bots: readonly HostNotificationBotSnapshot[],
  sessionId: string,
): HostBotMatch | undefined {
  let fallback: HostBotMatch | undefined;
  for (const bot of bots) {
    if (bot.status === 'deleting') continue;
    if (bot.canonicalSessionId === sessionId) return { bot, canonical: true };
    const link = bot.sessions?.find(row => row.id === sessionId && row.threadLinkArchived !== true);
    if (!link) continue;
    if (link.role === 'canonical') return { bot, canonical: true };
    fallback ??= { bot, canonical: false, ...(link.threadRoot && link.unreadCount !== undefined ? { threadRoot: link.threadRoot } : {}) };
  }
  return fallback;
}

function hostBotReadFailureCode(error: unknown): string | undefined {
  if (isIpcError(error)) {
    return error.code === 'UNSUPPORTED_CAPABILITY' || error.code === 'NOT_FOUND' ? undefined : error.code;
  }
  if (error instanceof Error && error.name === 'AbortError') return undefined;
  if (error instanceof Error && error.name === 'TimeoutError') return 'TIMEOUT';
  if (error instanceof SyntaxError) return 'INVALID_JSON';
  return error instanceof TypeError ? 'FETCH_FAILED' : 'REQUEST_FAILED';
}

async function hostNotificationBots(reader: HostNotificationPreviewReader, botId?: string): Promise<readonly HostNotificationBotSnapshot[]> {
  if (botId && reader.readBot) {
    try {
      const bot = await reader.readBot(botId);
      if (bot) return bot.id === botId ? [bot] : [];
    } catch (error) {
      const code = hostBotReadFailureCode(error);
      if (code) log.warn(`Host notification preview fallback stage=readBot code=${code}`);
    }
  }
  const bots = await reader.listBots();
  return botId ? bots.filter(bot => bot.id === botId) : bots;
}

async function encodeTeammateIdentity(profile: { id: string; avatar: string }): Promise<NotificationTeammateIdentity> {
  const avatar = await notificationAvatar(profile.avatar);
  return {
    teammateBotId: profile.id,
    ...(avatar ? { teammateAvatar: avatar } : {}),
  };
}

export async function readBotNotificationIdentity(botId: string): Promise<NotificationTeammateIdentity | undefined> {
  const trimmed = botId.trim();
  if (!trimmed) return undefined;
  const dbClient = tryGetDbClient();
  if (!dbClient && hostPreviewReader) {
    const bots = await hostNotificationBots(hostPreviewReader, trimmed);
    const matched = bots.find(bot => bot.id === trimmed && bot.status !== 'deleting');
    return matched ? encodeTeammateIdentity({ id: matched.id, avatar: matched.avatar ?? '' }) : undefined;
  }
  const db = (dbClient ?? getDbClient()).drizzle;
  const profile = await db
    .select({ id: botProfiles.id, avatar: botProfiles.avatar })
    .from(botProfiles)
    .where(and(eq(botProfiles.id, trimmed), ne(botProfiles.status, 'deleting')))
    .get();
  return profile ? encodeTeammateIdentity(profile) : undefined;
}

export async function readScheduleNotificationTeammate(input: {
  sessionId?: string;
  targetSessionId?: string;
  workingDir?: string;
  botId?: string;
}): Promise<NotificationTeammateIdentity | undefined> {
  if (input.botId?.trim()) {
    const byId = await readBotNotificationIdentity(input.botId);
    if (byId) return byId;
  }
  const dbClient = tryGetDbClient();
  const sessionIds = [...new Set([input.sessionId, input.targetSessionId].map(v => v?.trim()).filter((v): v is string => !!v))];
  if (!dbClient && hostPreviewReader) {
    const bots = (await hostPreviewReader.listBots()).filter(bot => bot.status !== 'deleting');
    for (const sid of sessionIds) {
      const matched = matchHostBotForSession(bots, sid);
      if (matched) return encodeTeammateIdentity({ id: matched.bot.id, avatar: matched.bot.avatar ?? '' });
    }
    if (input.workingDir?.trim()) {
      const targetDir = normalizeWorkspaceDir(input.workingDir);
      const matchedByDir = bots.filter(bot => bot.workingDir && normalizeWorkspaceDir(bot.workingDir) === targetDir);
      if (matchedByDir.length === 1) {
        return encodeTeammateIdentity({ id: matchedByDir[0]!.id, avatar: matchedByDir[0]!.avatar ?? '' });
      }
      const candidateBotId = botIdFromWorkspacePath(input.workingDir);
      if (candidateBotId) {
        const matched = bots.find(bot => bot.id === candidateBotId);
        if (matched) return encodeTeammateIdentity({ id: matched.id, avatar: matched.avatar ?? '' });
      }
    }
    return undefined;
  }
  const db = (dbClient ?? getDbClient()).drizzle;
  for (const sid of sessionIds) {
    const links = await db
      .select({ id: botProfiles.id, avatar: botProfiles.avatar, role: botSessionLinks.role })
      .from(botSessionLinks)
      .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
      .where(and(
        eq(botSessionLinks.sessionId, sid),
        isNull(botSessionLinks.archivedAt),
        ne(botProfiles.status, 'deleting'),
      ))
      .all();
    const matched = links.find(row => row.role === 'canonical') ?? links[0];
    if (matched) return encodeTeammateIdentity(matched);
  }
  if (input.workingDir?.trim()) {
    const targetDir = normalizeWorkspaceDir(input.workingDir);
    const canonicalRows = await db
      .select({ id: botProfiles.id, avatar: botProfiles.avatar, workingDir: sessions.workingDir })
      .from(botProfiles)
      .innerJoin(sessions, eq(botProfiles.canonicalSessionId, sessions.id))
      .where(ne(botProfiles.status, 'deleting'))
      .all();
    const matchedByCanonical = canonicalRows.filter(
      row => row.workingDir && normalizeWorkspaceDir(row.workingDir) === targetDir,
    );
    if (matchedByCanonical.length === 1) return encodeTeammateIdentity(matchedByCanonical[0]!);
    const candidateBotId = botIdFromWorkspacePath(input.workingDir);
    if (candidateBotId) return readBotNotificationIdentity(candidateBotId);
  }
  return undefined;
}

async function readPreviewAvatar(
  profile: { id: string; avatar: string },
  previous?: SessionNotificationPreview,
): Promise<NotificationAvatar | undefined> {
  const avatar = previous?.teammateAvatar;
  if (avatar?.mediaVersion && previous?.teammateBotId === profile.id && avatar.mediaVersion === profile.avatar) return avatar;
  return notificationAvatar(profile.avatar);
}

async function readSessionNotificationPreviewFromHost(
  reader: HostNotificationPreviewReader,
  sessionId: string,
  includeReply: boolean,
  includeAvatar: boolean,
  previous?: SessionNotificationPreview,
): Promise<SessionNotificationPreview> {
  const current = await reader.readSession(sessionId);
  if (!current) return {};
  let profile: { id: string; name: string; avatar: string; canonical: boolean; threadRoot?: SessionNotificationPreview['threadRoot'] } | undefined;
  if (current.source === 'bot') {
    const matched = matchHostBotForSession(await hostNotificationBots(reader, current.companion?.id), sessionId);
    if (matched) {
      profile = {
        id: matched.bot.id,
        name: hostBotName(matched.bot),
        avatar: matched.bot.avatar ?? '',
        canonical: matched.canonical,
        threadRoot: matched.threadRoot,
      };
    }
  }
  const avatar = profile && includeAvatar ? await readPreviewAvatar(profile, previous) : undefined;
  const teammate = profile ? {
    ...(profile.name ? { teammateName: profile.name } : {}),
    teammateBotId: profile.id,
    ...(avatar ? { teammateAvatar: avatar } : {}),
    ...(profile.canonical ? {} : { linkToTeammate: false }),
    ...(profile.threadRoot ? { threadRoot: profile.threadRoot } : {}),
  } : {};
  const startedAt = current.activeTurnStartedAt ?? 0;
  const endedAt = current.lastTurnEndedAt ?? 0;
  if (startedAt > endedAt) return { ...teammate, suppress: true };
  if (startedAt <= 0) return teammate;
  const eventId = `turn:${startedAt}:${endedAt}`;
  if (!includeReply) return { ...teammate, eventId };
  const recent = await reader.listMessages(sessionId, 100);
  const reply = selectNotificationReply(recent.map((row) => {
    let meta: Record<string, unknown> = {};
    if (typeof row.agentMeta === 'string') {
      try { meta = JSON.parse(row.agentMeta); } catch { }
    } else if (row.agentMeta && typeof row.agentMeta === 'object') {
      meta = row.agentMeta;
    }
    const rawContent = JSON.stringify(row.content ?? '');
    return {
      clientId: row.clientId ?? '',
      role: row.role,
      createdAt: parseTimestampMs(row.createdAt),
      text: extractText(rawContent, row.role),
      agentMeta: meta,
      topLevel: isTopLevelTitleAssistant(meta),
    };
  }), Math.max(startedAt, parseTimestampMs(current.clearedAt)));
  return { ...teammate, reply, eventId };
}

export async function readSessionNotificationPreview(
  sessionId: string, includeReply = true, includeAvatar = includeReply, previous?: SessionNotificationPreview,
): Promise<SessionNotificationPreview> {
  const existingClient = tryGetDbClient();
  if (!existingClient && hostPreviewReader) {
    return readSessionNotificationPreviewFromHost(hostPreviewReader, sessionId, includeReply, includeAvatar, previous);
  }
  const client = existingClient ?? getDbClient();
  const db = client.drizzle;
  const rows = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  const current = rows[0];
  if (!current) return {};
  const links = current.source === 'bot' ? await db
    .select({ id: botProfiles.id, name: botProfiles.displayName, avatar: botProfiles.avatar, role: botSessionLinks.role, routeKey: botSessionLinks.routeKey })
    .from(botSessionLinks)
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(and(
      eq(botSessionLinks.sessionId, sessionId),
      isNull(botSessionLinks.archivedAt),
      ne(botProfiles.status, 'deleting'),
    ))
    .all() : [];
  const profile = links.find(row => row.role === 'canonical') ?? links[0];
  const avatar = profile && includeAvatar ? await readPreviewAvatar(profile, previous) : undefined;
  const topicRoot = profile?.role === 'thread' ? parseBotDmThreadRouteKey(profile.routeKey) : null;
  const threadRoot = topicRoot && (await client.query(botDmThreadAuthoritySql, [sessionId])).length ? topicRoot : null;
  const teammate = profile ? {
    teammateName: profile.name, teammateBotId: profile.id,
    ...(avatar ? { teammateAvatar: avatar } : {}),
    ...(profile.role === 'canonical' ? {} : { linkToTeammate: false }),
    ...(threadRoot ? { threadRoot } : {}),
  } : {};
  const timing = getSilentContinuationTiming(sessionId, current.activeTurnStartedAt, client);
  const startedAt = (timing ? timing.startedAt : current.activeTurnStartedAt) ?? 0;
  const endedAt = (timing ? timing.endedAt : current.lastTurnEndedAt) ?? 0;
  if (startedAt > endedAt) return { ...teammate, suppress: true };
  if (startedAt <= 0) return teammate;
  const eventId = `turn:${startedAt}:${endedAt}`;
  if (!includeReply) return { ...teammate, eventId };
  const recent = await db.select().from(messages).where(and(eq(messages.sessionId, sessionId), isNull(messages.rewindAt)))
    .orderBy(desc(messages.createdAt), desc(sql`rowid`)).limit(100);
  const reply = selectNotificationReply(recent.map((row) => {
    let meta: Record<string, unknown> = {};
    try { meta = row.agentMeta ? JSON.parse(row.agentMeta) : {}; } catch { }
    return {
      clientId: row.clientId, role: row.role, createdAt: row.createdAt,
      text: extractText(row.content, row.role), agentMeta: meta,
      topLevel: isTopLevelTitleAssistant(meta),
    };
  }), Math.max(startedAt, current.clearedAt ?? 0));
  return { ...teammate, reply, eventId };
}
