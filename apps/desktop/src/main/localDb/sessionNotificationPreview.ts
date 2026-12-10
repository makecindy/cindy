import path from 'node:path';
import { and, desc, eq, isNull, ne, sql } from 'drizzle-orm';
import { getDbClient } from './client/current.js';
import { getSilentContinuationTiming } from './sessionActiveTurn.js';
import { botProfiles, botSessionLinks, messages, sessions } from './schema.js';
import { isTopLevelTitleAssistant } from './latestMessageText.logic.js';
import { extractText } from '../sessionTaskSummary.logic.js';
import { selectNotificationReply } from './sessionNotificationPreview.logic.js';
import { notificationAvatar } from '../notificationAvatar.js';
import type { NotifySender } from '@cindy/device-link';

export interface NotificationTeammateIdentity {
  teammateBotId: string;
  teammateAvatar?: NotifySender['avatar'];
}

export interface SessionNotificationPreview {
  teammateName?: string;
  teammateBotId?: string;
  teammateAvatar?: NotifySender['avatar'];
  reply?: { clientId: string; text: string };
  eventId?: string;
  suppress?: boolean;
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
  const db = getDbClient().drizzle;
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
  const db = getDbClient().drizzle;
  const sessionIds = [...new Set([input.sessionId, input.targetSessionId].map(v => v?.trim()).filter((v): v is string => !!v))];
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

export async function readSessionNotificationPreview(sessionId: string, includeReply = true, includeAvatar = includeReply): Promise<SessionNotificationPreview> {
  const client = getDbClient();
  const db = client.drizzle;
  const rows = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  const current = rows[0];
  if (!current) return {};
  const profile = current.source === 'bot' ? await db.select({ id: botProfiles.id, name: botProfiles.displayName, avatar: botProfiles.avatar })
    .from(botProfiles).innerJoin(botSessionLinks, eq(botSessionLinks.botId, botProfiles.id))
    .where(and(eq(botSessionLinks.sessionId, sessionId), eq(botSessionLinks.role, 'canonical'))).get() : undefined;
  const avatar = profile && includeAvatar ? await notificationAvatar(profile.avatar) : undefined;
  const teammate = profile ? {
    teammateName: profile.name, teammateBotId: profile.id,
    ...(avatar ? { teammateAvatar: avatar } : {}),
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
