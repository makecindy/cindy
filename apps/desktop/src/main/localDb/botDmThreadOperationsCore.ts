import { randomUUID } from 'node:crypto';
import { DEFAULT_DRAFT_SESSION_TITLE, normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import { BOT_DM_THREAD_ANCHOR_PREFIX } from '@cindy/maker-shared';
import { and, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { botDmThreadRouteKey, buddyChatRouteKey, parseBotDmThreadRouteKey, type BotDmThreadSummary } from '../../shared/botDmThread.js';
import type { BotModelRoute } from '../../shared/botModelChain.js';
import { readBotProjectMode } from '../../shared/botProjectMode.js';
import { privateBotWorkspace } from '../maker-ipc/botWorkspaceRuntime.js';
import { resolveBusinessSessionId } from '../sessionIds.js';
import type { DbClient } from './client/DbClient.js';
import type { BotGroupsCreateLaneResult } from './client/tx/types.js';
import { canonicalReplyCompleted, canonicalReplyVisibility } from './ipc/botDirectoryCore.js';
import { parseJson } from './ipc/botProfileWriterCore.js';
import { botSessionPayload, botSessionRouteFields } from './ipc/botSessionCore.js';
import { extractMessagePreview, messageToCamel } from './mapper.js';
import { botProfiles, botProfileVersions, botSessionLinks, messages, sessions } from './schema.js';
import { openSession } from './sessionOpening.js';
import { botDmThreadAnchorVisibleSql } from './botDmThreadAuthorityCore.js';

interface Scope {
  client: DbClient;
  assertCurrent(): void;
  assertDeliveryCurrent(): void;
  guard?: () => void;
}

interface CreatePorts extends Scope {
  userDataDir: string;
  readPrimaryRoute(config: Record<string, unknown>): Promise<BotModelRoute | null>;
  syncBotLanePermission(id: string): Promise<void>;
  syncBotLinkedLanePermissions(id: string): Promise<void>;
  onCreated?(id: string, subject: string, title: string): void;
  onAnchor?(message: ReturnType<typeof messageToCamel>): void;
}

interface ListPorts extends Scope {
  flushAssistantSamplingMetadata(id: string, guard?: () => void): Promise<boolean>;
  isTurnRunning(id: string): boolean;
}

export type EnsureBotDmThreadResult =
  | { ok: true; sessionId: string; created: boolean }
  | { ok: false; errorCode: 'BOT_UNAVAILABLE' | 'NO_MODEL' | 'ROOT_UNAVAILABLE' | 'IDEMPOTENCY_CONFLICT' | 'PERMISSION_DENIED'; message: string };

export async function ensureDmThread(owner: CreatePorts, input: {
  botId: string;
  rootSessionId: string;
  rootClientId: string;
  independent?: boolean;
  caller?: { sessionId: string; clearedAt: number | null };
  summary?: string;
}): Promise<EnsureBotDmThreadResult> {
  const { client, guard } = owner;
  const db = client.drizzle;
  const routeKey = input.independent ? buddyChatRouteKey(input.rootClientId) : botDmThreadRouteKey(input.rootSessionId, input.rootClientId);
  if (input.independent) {
    const [home] = await db.select({ id: botProfiles.id }).from(botProfiles).where(and(
      eq(botProfiles.id, input.botId), eq(botProfiles.status, 'active'), isNull(botProfiles.hiddenAt),
      eq(botProfiles.canonicalSessionId, input.rootSessionId),
    )).limit(1);
    if (!home) return { ok: false, errorCode: 'BOT_UNAVAILABLE', message: '伙伴当前不可用' };
  }
  const findExisting = async () => (await db
    .select({ sessionId: botSessionLinks.sessionId })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(
      eq(botSessionLinks.botId, input.botId),
      eq(botSessionLinks.role, 'thread'),
      eq(botSessionLinks.routeKey, routeKey),
      isNull(botSessionLinks.archivedAt),
      eq(sessions.source, 'bot'),
      eq(sessions.status, 'active'),
      input.caller ? isNull(sessions.remoteHostId) : undefined,
    ))
    .limit(1))[0];
  const existing = await findExisting();
  async function readRoot() {
    const [root] = await db.select({ role: messages.role, content: messages.content })
      .from(messages).innerJoin(sessions, eq(messages.sessionId, sessions.id))
      .where(and(eq(messages.sessionId, input.rootSessionId), eq(messages.clientId, input.rootClientId),
        sql.raw(botDmThreadAnchorVisibleSql('messages')),
        sql`(${sessions.clearedAt} IS NULL OR ${messages.createdAt} > ${sessions.clearedAt})`,
        input.caller?.clearedAt != null ? gt(messages.createdAt, input.caller.clearedAt) : undefined)).limit(1);
    return root;
  }
  const rootUnavailable = { ok: false, errorCode: 'ROOT_UNAVAILABLE', message: '原消息已不在私聊里' } as const;
  const conflictingSummary = { ok: false, errorCode: 'IDEMPOTENCY_CONFLICT',
    message: 'Idempotency key already used for a different summary' } as const;
  const root = input.independent ? undefined : await readRoot();
  if (!input.independent && !root && (existing || input.summary === undefined)) return rootUnavailable;
  if (!input.independent && input.summary !== undefined && root && (root.role !== 'assistant' || root.content !== JSON.stringify(input.summary))) {
    return conflictingSummary;
  }
  if (existing) {
    owner.assertCurrent();
    await owner.syncBotLanePermission(existing.sessionId);
    if (input.independent) {
      owner.assertDeliveryCurrent();
      return { ok: true, sessionId: existing.sessionId, created: false };
    }
    const stillVisible = (await findExisting())?.sessionId === existing.sessionId && await readRoot();
    owner.assertDeliveryCurrent();
    if (!stillVisible) return rootUnavailable;
    return { ok: true, sessionId: existing.sessionId, created: false };
  }
  const [profile] = await db.select().from(botProfiles).where(eq(botProfiles.id, input.botId)).limit(1);
  if (!profile || profile.status !== 'active') {
    return { ok: false, errorCode: 'BOT_UNAVAILABLE', message: '伙伴当前不可用' };
  }
  const [profileVersion] = await db
    .select()
    .from(botProfileVersions)
    .where(and(
      eq(botProfileVersions.botId, input.botId),
      eq(botProfileVersions.version, profile.currentVersion),
    ))
    .limit(1);
  if (!profileVersion) return { ok: false, errorCode: 'BOT_UNAVAILABLE', message: '伙伴资料版本不存在' };
  const config = parseJson(profileVersion.capabilitiesJson);
  const primaryRoute = await owner.readPrimaryRoute(config);
  if (!primaryRoute) return { ok: false, errorCode: 'NO_MODEL', message: '伙伴还没有可用模型' };
  const [canonical] = await db
    .select({ permissionMode: sessions.permissionMode })
    .from(sessions)
    .where(eq(sessions.id, input.rootSessionId))
    .limit(1);
  owner.assertCurrent();
  const workspace = await privateBotWorkspace(input.botId, readBotProjectMode(config), { ownerUserDataPath: () => owner.userDataDir, assertWritable: owner.assertCurrent });
  const now = Date.now();
  const rootMessage = root;
  const subject = input.independent ? '' : input.summary ?? (rootMessage ? extractMessagePreview(rootMessage.content, rootMessage.role) ?? '' : '');
  const title = normalizeAutoTitle(subject) || DEFAULT_DRAFT_SESSION_TITLE;
  owner.assertCurrent();
  const sessionId = resolveBusinessSessionId(undefined);
  let committed = false;
  let result: BotGroupsCreateLaneResult & { anchorCreated?: boolean };
  const anchor = input.summary === undefined ? undefined : { id: randomUUID(), summary: input.summary };
  try {
    ({ value: result } = await openSession({
      id: sessionId, now, source: 'bot',
      assertCurrent: () => committed ? owner.assertDeliveryCurrent() : owner.assertCurrent(),
      assertWritable: guard,
      body: { title, ...workspace, ...botSessionRouteFields(config, primaryRoute) },
    }, async row => {
      const saved = await client.tx<typeof result>('bots.createThreadLane', {
        botId: input.botId,
        routeKey,
        rootSessionId: input.rootSessionId,
        rootClientId: input.rootClientId,
        ...(input.independent ? { independent: true } : {}),
        ...(input.caller ? { caller: input.caller } : {}),
        ...(anchor ? { anchor } : {}),
        session: { ...botSessionPayload(row), permissionMode: canonical?.permissionMode ?? row.permissionMode },
      }, undefined, guard);
      committed = true;
      if (input.caller && saved.created) {
        owner.assertDeliveryCurrent();
        if (saved.anchorCreated && anchor && owner.onAnchor) {
          const [row] = await db.select().from(messages).where(eq(messages.id, anchor.id)).limit(1);
          owner.assertDeliveryCurrent();
          if (row && row.rewindAt === null) owner.onAnchor(messageToCamel(row));
        }
        if (subject) owner.onCreated?.(saved.sessionId, subject, title);
      }
      return saved;
    }));
  } catch (cause) {
    const code = (cause as { code?: unknown } | null)?.code;
    const message = cause instanceof Error ? cause.message : '';
    if (code === 'ROOT_UNAVAILABLE' || message.includes('原消息已不在私聊里')) {
      return rootUnavailable;
    }
    if (code === 'BOT_UNAVAILABLE' || message.includes('伙伴当前不可用')) {
      return { ok: false, errorCode: 'BOT_UNAVAILABLE', message: '伙伴当前不可用' };
    }
    if (code === 'IDEMPOTENCY_CONFLICT') return conflictingSummary;
    if (code === 'PERMISSION_DENIED') {
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Private conversation authority changed' };
    }
    throw cause;
  }
  owner.assertDeliveryCurrent();
  if (result.permissionRepairCanonicalSessionId) {
    await owner.syncBotLinkedLanePermissions(result.permissionRepairCanonicalSessionId);
    owner.assertDeliveryCurrent();
  }
  if (!input.caller && result.created && subject) owner.onCreated?.(result.sessionId, subject, title);
  return { ok: true, sessionId: result.sessionId, created: result.created };
}

const DM_THREAD_STATS_SCAN = 500;

export async function listDmThreads(owner: ListPorts, botId: string, rootSessionId: string): Promise<BotDmThreadSummary[]> {
  const db = owner.client.drizzle;
  const links = await db
    .select({
      sessionId: botSessionLinks.sessionId,
      routeKey: botSessionLinks.routeKey,
      createdAt: botSessionLinks.createdAt,
      clearedAt: sessions.clearedAt,
    })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(
      eq(botSessionLinks.botId, botId),
      eq(botSessionLinks.role, 'thread'),
      isNull(botSessionLinks.archivedAt),
      eq(sessions.source, 'bot'),
      eq(sessions.status, 'active'),
    ));
  const visibleRoots = async () => new Set((await owner.client.query<{ clientId: string }>(`
    SELECT anchor.client_id AS clientId FROM messages anchor
    JOIN sessions root ON root.id = anchor.session_id
    JOIN bot_session_links link ON link.route_key = 'dm-thread:' || root.id || ':' || anchor.client_id
      AND link.bot_id = ? AND link.role = 'thread' AND link.archived_at IS NULL
    WHERE anchor.session_id = ? AND ${botDmThreadAnchorVisibleSql('anchor')}
      AND (root.cleared_at IS NULL OR anchor.created_at > root.cleared_at)
  `, [botId, rootSessionId])).map(row => row.clientId));
  const roots = await visibleRoots();
  const result: BotDmThreadSummary[] = [];
  for (const link of links) {
    const root = parseBotDmThreadRouteKey(link.routeKey);
    if (!root || root.rootSessionId !== rootSessionId || !roots.has(root.rootClientId)) continue;
    owner.assertCurrent();
    await owner.flushAssistantSamplingMetadata(link.sessionId, owner.guard && owner.assertCurrent);
    owner.assertDeliveryCurrent();
    const running = owner.isTurnRunning(link.sessionId);
    const rows = await db
      .select({ role: messages.role, content: messages.content, createdAt: messages.createdAt })
      .from(messages)
      .where(and(
        eq(messages.sessionId, link.sessionId),
        inArray(messages.role, ['user', 'assistant']),
        or(eq(messages.role, 'user'), and(...canonicalReplyVisibility())),
        ...(running ? [sql`(${messages.role} != 'assistant' OR ${canonicalReplyCompleted()})`] : []),
        isNull(messages.rewindAt),
        sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.autoResume') IS NOT 1)`,
        ...(link.clearedAt !== null ? [gt(messages.createdAt, link.clearedAt)] : []),
      ))
      .orderBy(desc(messages.createdAt))
      .limit(DM_THREAD_STATS_SCAN);
    let replyCount = 0;
    let lastReplyAt: number | null = null;
    let lastAssistantAt: number | null = null;
    for (const row of rows) {
      if (!extractMessagePreview(row.content, row.role)) continue;
      replyCount += 1;
      lastReplyAt ??= row.createdAt;
      if (row.role === 'assistant') lastAssistantAt ??= row.createdAt;
    }
    if (replyCount === 0 && !root.rootClientId.startsWith(BOT_DM_THREAD_ANCHOR_PREFIX)) continue;
    result.push({
      sessionId: link.sessionId,
      rootSessionId: root.rootSessionId,
      rootClientId: root.rootClientId,
      replyCount,
      lastReplyAt,
      lastAssistantAt,
      createdAt: link.createdAt,
    });
  }
  const currentRoots = await visibleRoots();
  owner.assertDeliveryCurrent();
  return result.filter(thread => currentRoots.has(thread.rootClientId));
}
