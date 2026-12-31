import { botDmThreadActiveIdsSql } from '../botDmThreadAuthorityCore.js';
import { and, desc, eq, gt, inArray, isNull, lt, lte, ne, not, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import { parseBotGroupIdFromRouteKey } from '../../../shared/botGroupChat.js';
import { parseBotDmThreadRouteKey } from '../../../shared/botDmThread.js';
import { BOT_FAILURE_REASONS, isBotFailureAttentionWorthy, type BotFailureReason } from '../../../shared/botFailureReason.js';
import { botInvitationProgress } from '../../../shared/botInvitation.js';
import { type BotModelRoute, normalizeBotModelChain } from '../../../shared/botModelChain.js';
import { isManagedBotAvatarUrl } from '../../../shared/botAvatarValue.js';
import { readBotProjectMode } from '../../../shared/botProjectMode.js';
import { normalizeBotToolCapabilities } from '../../../shared/botCapabilitySelection.js';
import { inferBotTemplatePresetId } from '../../../shared/botTemplatePreset.js';
import { botProfileDir } from '../../maker-ipc/botProfileFolder.js';
import { collectTaskResponsibilityScopes, readBotResponsibilityScope } from '../../maker-ipc/botTaskResponsibility.js';
import type { DbClient } from '../client/DbClient.js';
import { extractMessagePreview } from '../mapper.js';
import { scanPreviewRows } from '../previewScan.js';
import { messageRowid } from '../retriedUserTurnSupersede.js';
import { botProfiles, botProfileVersions, botRuntimeSnapshots, botSessionLinks, messages, sessions } from '../schema.js';
import { parseJson, readBotGender } from './botProfileWriterCore.js';

export type BotChatRole = 'user' | 'assistant';

export interface BotDirectoryOwner {
  client: DbClient;
  userDataDir: string;
  assertCurrent(): void;
}

interface BotProfileProjectionPorts {
  isTurnRunning(id: string): boolean;
  readTopicActivity(topicSessionIds: readonly string[]): Promise<ReadonlyMap<string, BotTopicActivity>>;
  readModelChain(config: Record<string, unknown>): Promise<BotModelRoute[]>;
}

const CANONICAL_PREVIEW_FIRST_PAGE = 4;
const CANONICAL_PREVIEW_SCAN = 100;

type BotModelOverrideProjection = { model: string; providerId: string | null; effort: string; fastMode: boolean | 'ultrafast' };
function normalizeBotModelOverride(value: unknown): BotModelOverrideProjection | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.model !== 'string' || record.model.trim() === '') return null;
  return {
    model: record.model.trim(),
    providerId: typeof record.providerId === 'string' ? record.providerId : null,
    effort: typeof record.effort === 'string' ? record.effort : '',
    fastMode: record.fastMode === 'ultrafast' ? 'ultrafast' : record.fastMode === true,
  };
}

export function canonicalReplyCompleted() {
  return sql`(json_extract(${messages.agentMeta}, '$.turnCompleted') = 1
    OR json_extract(${messages.agentMeta}, '$.turnMoney.amount') > 0
    OR json_extract(${messages.agentMeta}, '$.turnCostUsd') > 0
    OR json_type(${messages.agentMeta}, '$.turnUsageDetails') IS NOT NULL
    OR (json_type(${messages.agentMeta}, '$.sourceGroup.groupId') = 'text'
      AND length(trim(json_extract(${messages.agentMeta}, '$.sourceGroup.groupId'))) > 0))`;
}

export function canonicalReplyVisibility() {
  return [
    sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.failedSamplingAttempt') IS NULL)`,
    sql`(${messages.agentMeta} IS NULL OR COALESCE(json_extract(${messages.agentMeta}, '$.samplingAttemptPending'), 0) = 0)`,
    sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.assistantPhase') IS NOT 'commentary')`,
    sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.parentToolUseId') IS NULL)`,
    sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.parent_tool_use_id') IS NULL)`,
    sql`(${canonicalReplyCompleted()} OR NOT EXISTS (
      SELECT 1 FROM (
        SELECT subsequent_tool.created_at FROM messages AS subsequent_tool
        WHERE subsequent_tool.session_id = ${messages.sessionId}
          AND subsequent_tool.created_at > ${messages.createdAt}
          AND subsequent_tool.rewind_at IS NULL
          AND subsequent_tool.role IN ('tool_use', 'tool_result', 'thinking')
        ORDER BY subsequent_tool.created_at LIMIT 1
      ) AS first_tool
      WHERE NOT EXISTS (SELECT 1 FROM messages AS next_input
          WHERE next_input.session_id = ${messages.sessionId}
            AND next_input.role = 'user' AND next_input.rewind_at IS NULL
            AND next_input.created_at > ${messages.createdAt}
            AND next_input.created_at < first_tool.created_at
            AND (next_input.agent_meta IS NULL OR json_extract(next_input.agent_meta, '$.autoResume') IS NOT 1)
            AND (next_input.agent_meta IS NULL OR json_extract(next_input.agent_meta, '$.delivery') IS NOT 'steer'))
    ))`,
  ];
}

export async function readBotDirectoryChatPreview(
  db: DbClient['drizzle'],
  canonicalSessionId: string | null,
  clearedAt: number | null,
  running: boolean,
  repliesOnly = false,
  assertCurrent?: () => void,
): Promise<{ preview: string | null; createdAt: number | null; role: BotChatRole | null }> {
  if (!canonicalSessionId) return { preview: null, createdAt: null, role: null };
  let scanned = 0;
  let before: SQL | undefined;
  let limit = CANONICAL_PREVIEW_FIRST_PAGE;
  for (;;) {
    const rows = await db
      .select({
        rowid: messageRowid,
        role: messages.role,
        content: messages.content,
        createdAt: messages.createdAt,
        parentUuid: sql<unknown>`json_extract(${messages.agentMeta}, '$.parentUuid')`,
      })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, canonicalSessionId),
          repliesOnly ? eq(messages.role, 'assistant') : inArray(messages.role, ['user', 'assistant']),
          or(eq(messages.role, 'user'), and(...canonicalReplyVisibility())),
          ...(running ? [sql`(${messages.role} != 'assistant' OR ${canonicalReplyCompleted()})`] : []),
          isNull(messages.rewindAt),
          sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.autoResume') IS NOT 1)`,
          sql`(${messages.agentMeta} IS NULL OR json_type(${messages.agentMeta}, '$.botDirectMessage') IS NULL)`,
          sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.botPrivateReply') IS NOT 1)`,
          ...(clearedAt !== null ? [gt(messages.createdAt, clearedAt)] : []),
          before,
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messageRowid))
      .limit(limit);
    assertCurrent?.();
    const latest = await scanPreviewRows(rows, 'bots:directory:preview', assertCurrent, row => {
      if (typeof row.parentUuid === 'string' && isSubagentParentToolUseId(row.parentUuid)) return;
      const preview = extractMessagePreview(row.content, row.role);
      if (!preview) return;
      const role: BotChatRole = row.role === 'user' ? 'user' : 'assistant';
      return { preview, createdAt: row.createdAt ?? null, role };
    });
    if (latest) return latest;
    if (rows.length < limit) break;
    const last = rows[rows.length - 1]!;
    before = sql`(${messages.createdAt}, ${messageRowid}) < (${last.createdAt}, ${last.rowid})`;
    scanned += rows.length;
    limit = scanned < CANONICAL_PREVIEW_SCAN ? CANONICAL_PREVIEW_SCAN - scanned : CANONICAL_PREVIEW_SCAN;
  }
  return { preview: null, createdAt: null, role: null };
}

const CANONICAL_UNREAD_SCAN = 100;

export async function countCanonicalUnread(
  db: DbClient['drizzle'],
  canonicalSessionId: string | null,
  clearedAt: number | null,
  lastReadAt: number | null,
  running: boolean,
  assertCurrent: () => void,
  unreadMessageIds?: string[],
  unreadMessageTimes?: number[],
): Promise<number> {
  if (!canonicalSessionId || lastReadAt === null) return 0;
  const boundary = clearedAt !== null ? Math.max(clearedAt, lastReadAt) : lastReadAt;
  let count = 0;
  let beforeCreatedAt: number | null = null;
  let beforeId: string | null = null;
  for (;;) {
    const rows: Array<{
      id: string;
      createdAt: number;
      content: string;
      parentUuid: unknown;
    }> = await db
      .select({
        id: messages.id,
        createdAt: messages.createdAt,
        content: messages.content,
        parentUuid: sql<unknown>`json_extract(${messages.agentMeta}, '$.parentUuid')`,
      })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, canonicalSessionId),
          eq(messages.role, 'assistant'),
          ...(running ? [canonicalReplyCompleted()] : []),
          ...canonicalReplyVisibility(),
          isNull(messages.rewindAt),
          sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.autoResume') IS NOT 1)`,
          sql`(${messages.agentMeta} IS NULL OR json_type(${messages.agentMeta}, '$.botDirectMessage') IS NULL)`,
          sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.botPrivateReply') IS NOT 1)`,
          gt(messages.createdAt, boundary),
          ...(beforeCreatedAt !== null && beforeId !== null
            ? [or(
                lt(messages.createdAt, beforeCreatedAt),
                and(eq(messages.createdAt, beforeCreatedAt), lt(messages.id, beforeId)),
              )]
            : []),
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(CANONICAL_UNREAD_SCAN);
    assertCurrent();
    await scanPreviewRows(rows, 'bots:directory:unread', assertCurrent, row => {
      if (typeof row.parentUuid === 'string' && isSubagentParentToolUseId(row.parentUuid)) return;
      if (extractMessagePreview(row.content, 'assistant')) {
        count++;
        unreadMessageIds?.push(String(row.id));
        unreadMessageTimes?.push(row.createdAt);
      }
    });
    if (count >= CANONICAL_UNREAD_SCAN || rows.length < CANONICAL_UNREAD_SCAN) return Math.min(count, CANONICAL_UNREAD_SCAN);
    const last = rows[rows.length - 1]!;
    beforeCreatedAt = last.createdAt;
    beforeId = last.id;
  }
}

const TOPIC_BATCH = 100;

export interface BotTopicActivity {
  unreadMessageIds?: string[];
  unreadMessageTimes?: number[];
  unreadCount: number;
  lastMessagePreview: string | null;
  lastMessageAt: number | null;
}

function replyEndedInFailure() {
  return sql`(COALESCE(json_extract(${messages.agentMeta}, '$.turnCompleted'), 1) = 0 AND COALESCE((
    SELECT following.role FROM messages AS following
    WHERE following.session_id = ${messages.sessionId} AND following.created_at > ${messages.createdAt}
      AND following.rewind_at IS NULL AND following.role IN ('user', 'assistant', 'error')
    ORDER BY following.created_at LIMIT 1
  ), '') = 'error')`;
}

function startsWithVisibleLetter() {
  return sql`${messages.content} GLOB '"[A-Za-z㐀-䶿一-鿿ぁ-ゖァ-ヺ가-힣]*'`;
}

const topicParentId = sql`json_extract(${messages.agentMeta}, '$.parentUuid')`;

function hasNoVisibleText() {
  return sql`(${messages.content} IN ('', '""') OR (${topicParentId} IS NOT NULL
    AND (${topicParentId} LIKE 'toolu\\_%' ESCAPE '\\' OR ${topicParentId} LIKE 'call\\_%' ESCAPE '\\')))`;
}

const HEX = '[0-9A-Fa-f]';
const UUID_GLOB = [8, 4, 4, 4, 12].map(length => HEX.repeat(length)).join('-');

function hasOrdinaryParent() {
  return sql`(COALESCE(${topicParentId}, '') = '' OR ${topicParentId} GLOB ${UUID_GLOB})`;
}

export const botTopicReadKey = (topicSessionId: string) => `thread:${topicSessionId}`;

function topicReadPositionHoldCondition(
  pendingItemIdsByTopic: Readonly<Record<string, readonly string[]>>,
  unsettledClientIdsByTopic: Readonly<Record<string, readonly string[]>>,
  runningTopicIds: readonly string[],
) {
  const unconfirmed = sql`(COALESCE(json_extract(${messages.agentMeta}, '$.samplingAttemptPending'), 0) != 0
    AND EXISTS (
      SELECT 1 FROM json_each(${JSON.stringify(pendingItemIdsByTopic)}) AS pending_topic
      JOIN json_each(pending_topic.value) AS pending_item
        ON pending_item.value = json_extract(${messages.agentMeta}, '$.agentMessageId')
      WHERE pending_topic.key = ${messages.sessionId}
    ))`;
  const unsettledSettlement = sql`(COALESCE(json_extract(${messages.agentMeta}, '$.samplingAttemptPending'), 0) != 0
    AND json_extract(${messages.agentMeta}, '$.failedSamplingAttempt') IS NULL
    AND EXISTS (
      SELECT 1 FROM json_each(${JSON.stringify(unsettledClientIdsByTopic)}) AS settlement_topic
      JOIN json_each(settlement_topic.value) AS settlement_item
        ON settlement_item.value = ${messages.clientId}
      WHERE settlement_topic.key = ${messages.sessionId}
    ))`;
  const unsettledReplies = or(unconfirmed, unsettledSettlement);
  if (!runningTopicIds.length) return unsettledReplies;
  return or(unsettledReplies, and(
    inArray(messages.sessionId, [...runningTopicIds]),
    sql`${canonicalReplyCompleted()} IS NOT 1`,
    ...canonicalReplyVisibility(),
  ));
}

export async function readBotTopicActivity(
  db: DbClient['drizzle'],
  topicSessionIds: readonly string[],
  options: {
    readPositions: ReadonlyMap<string, number>;
    isTurnRunning(id: string): boolean;
    pendingItemIds(id: string): readonly string[];
    unsettledClientIdsByTopic?: Readonly<Record<string, readonly string[]>>;
    assertCurrent(): void;
    missingReadPositions?: Record<string, number>;
  },
): Promise<Map<string, BotTopicActivity>> {
  const picked = alias(messages, 'picked');
  const activity = new Map<string, BotTopicActivity>();
  const topicIds = [...new Set(topicSessionIds)];
  for (let start = 0; start < topicIds.length; start += TOPIC_BATCH) {
    const batch = topicIds.slice(start, start + TOPIC_BATCH);
    const running = batch.filter(id => options.isTurnRunning(id));
    const readAt = JSON.stringify(Object.fromEntries(batch.flatMap(id => {
      const at = options.readPositions.get(botTopicReadKey(id));
      return at === undefined ? [] : [[id, at]];
    })));
    const surelyVisible = sql`(${startsWithVisibleLetter()} AND ${hasOrdinaryParent()})`;
    const rowsOf = (unread: boolean, sure = false) => sql`FROM ${messages} WHERE ${and(
      sql`${messages.sessionId} = ${sessions.id}`,
      unread ? eq(messages.role, 'assistant') : inArray(messages.role, ['user', 'assistant']),
      sql`${messages.createdAt} > MAX(COALESCE(${sessions.clearedAt}, 0), ${unread
        ? sql`COALESCE((SELECT position.value FROM json_each(${readAt}) AS position WHERE position.key = ${sessions.id}), 0)` : 0})`,
      isNull(messages.rewindAt),
      not(hasNoVisibleText()),
      or(eq(messages.role, 'user'), and(...canonicalReplyVisibility())),
      unread ? sure ? surelyVisible : not(surelyVisible) : undefined,
      unread ? not(replyEndedInFailure()) : undefined,
      running.length ? or(eq(messages.role, 'user'), notInArray(messages.sessionId, running), canonicalReplyCompleted()) : undefined,
      sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.autoResume') IS NOT 1)`,
      sql`(${messages.agentMeta} IS NULL OR json_type(${messages.agentMeta}, '$.botDirectMessage') IS NULL)`,
      sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.botPrivateReply') IS NOT 1)`,
    )}`;
    const readPage = async (ids: string[], unread: boolean, limit: number, offset: number) => {
      const rows = await db
        .select({
          topicId: sessions.id,
          id: picked.id,
          role: picked.role,
          content: picked.content,
          createdAt: picked.createdAt,
          parentUuid: sql<unknown>`json_extract(${picked.agentMeta}, '$.parentUuid')`,
        })
        .from(sessions)
        .innerJoin(picked, sql`${picked.id} IN (SELECT ${messages.id} ${rowsOf(unread)}
          ORDER BY ${messages.createdAt} DESC, ${messages.id} DESC LIMIT ${limit} OFFSET ${offset})`)
        .where(inArray(sessions.id, ids))
        .orderBy(sessions.id, desc(picked.createdAt), desc(picked.id));
      options.assertCurrent();
      const byTopic = new Map<string, { fetched: number; visible: { id: string; preview: string; createdAt: number }[] }>();
      for (const row of rows) {
        const page = byTopic.get(row.topicId) ?? { fetched: 0, visible: [] };
        byTopic.set(row.topicId, page);
        page.fetched += 1;
        if (typeof row.parentUuid === 'string' && isSubagentParentToolUseId(row.parentUuid)) continue;
        const preview = extractMessagePreview(row.content, row.role);
        if (preview) page.visible.push({ id: String(row.id), preview, createdAt: row.createdAt });
      }
      return byTopic;
    };
    for (const id of batch) activity.set(id, { unreadCount: 0, lastMessagePreview: null, lastMessageAt: null });
    for (let ids = batch, offset = 0, limit = 1; ids.length;) {
      const page = await readPage(ids, false, limit, offset);
      for (const [id, { visible }] of page) {
        if (visible[0]) Object.assign(activity.get(id)!, { lastMessagePreview: visible[0].preview, lastMessageAt: visible[0].createdAt });
      }
      ids = ids.filter(id => page.get(id)?.fetched === limit && !page.get(id)?.visible.length);
      offset += limit;
      limit = CANONICAL_PREVIEW_SCAN;
    }
    const missingReadPositions = options.missingReadPositions;
    const missingIds = missingReadPositions
      ? batch.filter(id => options.readPositions.get(botTopicReadKey(id)) === undefined)
      : [];
    if (missingIds.length && missingReadPositions) {
      const pendingItemIdsByTopic = Object.fromEntries(missingIds.map(id => [id, options.pendingItemIds(id)]));
      const unsettledClientIdsByTopic = options.unsettledClientIdsByTopic ?? {};
      const runningIds = missingIds.filter(id => options.isTurnRunning(id));
      const heldRows = await db.select({ topicId: messages.sessionId, createdAt: messages.createdAt }).from(messages).where(and(
        inArray(messages.sessionId, missingIds),
        eq(messages.role, 'assistant'),
        isNull(messages.rewindAt),
        gt(messages.createdAt, sql`COALESCE((SELECT ${sessions.clearedAt} FROM ${sessions}
          WHERE ${sessions.id} = ${messages.sessionId}), 0)`),
        topicReadPositionHoldCondition(pendingItemIdsByTopic, unsettledClientIdsByTopic, runningIds),
      )).orderBy(messages.sessionId, messages.createdAt, messages.id);
      options.assertCurrent();
      const firstHeldAt = new Map<string, number>();
      for (const row of heldRows) if (!firstHeldAt.has(row.topicId)) firstHeldAt.set(row.topicId, row.createdAt);
      for (const id of missingIds) {
        const latest = activity.get(id)?.lastMessageAt ?? 0;
        const heldAt = firstHeldAt.get(id);
        const seedAt = heldAt !== undefined && heldAt <= latest ? heldAt - 1 : latest;
        missingReadPositions[botTopicReadKey(id)] = Math.max(1, seedAt);
      }
    }
    const unreadIds = batch.filter(id => {
      const key = botTopicReadKey(id);
      const readAt = options.readPositions.get(key);
      const latest = activity.get(id)?.lastMessageAt ?? 0;
      if (readAt === undefined && options.missingReadPositions) return false;
      return latest > (readAt ?? 0);
    });
    const counted = unreadIds.length ? await db.select({
      topicId: sessions.id,
      ids: sql<string>`(SELECT json_group_array(json_array(id, at_ms)) FROM (SELECT ${messages.id} AS id, ${messages.createdAt} AS at_ms ${rowsOf(true, true)} LIMIT ${CANONICAL_UNREAD_SCAN}))`,
    }).from(sessions).where(inArray(sessions.id, unreadIds)) : [];
    options.assertCurrent();
    for (const { topicId, ids } of counted) {
      const topic = activity.get(topicId)!;
      const rows = JSON.parse(ids) as [number | string, number][];
      topic.unreadCount = rows.length;
      if (rows.length && rows.length < CANONICAL_UNREAD_SCAN) {
        topic.unreadMessageIds = rows.map(([id]) => String(id));
        topic.unreadMessageTimes = rows.map(([, at]) => at);
      }
    }
    for (let ids = counted.filter(topic => activity.get(topic.topicId)!.unreadCount < CANONICAL_UNREAD_SCAN).map(topic => topic.topicId), offset = 0;
      ids.length; offset += CANONICAL_UNREAD_SCAN) {
      const page = await readPage(ids, true, CANONICAL_UNREAD_SCAN, offset);
      for (const [id, { visible }] of page) {
        const topic = activity.get(id)!;
        topic.unreadCount = Math.min(topic.unreadCount + visible.length, CANONICAL_UNREAD_SCAN);
        if (topic.unreadCount === CANONICAL_UNREAD_SCAN) {
          delete topic.unreadMessageIds;
          delete topic.unreadMessageTimes;
        } else if (visible.length) {
          (topic.unreadMessageIds ??= []).push(...visible.map(row => row.id));
          (topic.unreadMessageTimes ??= []).push(...visible.map(row => row.createdAt));
        }
      }
      ids = ids.filter(id => page.get(id)?.fetched === CANONICAL_UNREAD_SCAN && activity.get(id)!.unreadCount < CANONICAL_UNREAD_SCAN);
    }
  }
  return activity;
}

export async function clampBotTopicReadAt(
  db: DbClient['drizzle'],
  topicSessionId: string,
  at: number,
  lastReadAt: number,
  live: { running: boolean; pendingItemIds: readonly string[] },
): Promise<number> {
  const [topic] = await db.select({ clearedAt: sessions.clearedAt }).from(sessions).where(eq(sessions.id, topicSessionId)).limit(1);
  const clearedAt = topic?.clearedAt ?? null;
  const latest = await readBotDirectoryChatPreview(db, topicSessionId, clearedAt, live.running, true);
  const readAt = Math.min(Math.floor(at), latest.createdAt ?? 0);
  const floor = Math.max(clearedAt ?? 0, lastReadAt);
  if (readAt <= floor) return readAt;
  const [held] = await db.select({ createdAt: messages.createdAt }).from(messages).where(and(
    eq(messages.sessionId, topicSessionId),
    eq(messages.role, 'assistant'),
    isNull(messages.rewindAt),
    gt(messages.createdAt, floor),
    lte(messages.createdAt, readAt),
    topicReadPositionHoldCondition({ [topicSessionId]: live.pendingItemIds }, {}, live.running ? [topicSessionId] : []),
  )).orderBy(messages.createdAt).limit(1);
  return held ? held.createdAt - 1 : readAt;
}

export async function readBotProfileProjection(
  owner: BotDirectoryOwner,
  profile: typeof botProfiles.$inferSelect,
  canonicalSessionId: string | null,
  lastReadAt: number | null,
  ports: BotProfileProjectionPorts,
) {
  owner.assertCurrent();
  const db = owner.client.drizzle;
  const botId = profile.id;
  const links = await db
    .select()
    .from(botSessionLinks)
    .where(eq(botSessionLinks.botId, botId))
    .orderBy(desc(botSessionLinks.createdAt));
  const sessionRows = links.length
    ? await db
        .select()
        .from(sessions)
        .where(
          inArray(
            sessions.id,
            links.map((link) => link.sessionId),
          ),
        )
    : [];
  const byId = new Map(sessionRows.map((row) => [row.id, row]));
  const runtimeRows: (typeof botRuntimeSnapshots.$inferSelect)[] = [];
  const runtimeSessionIds = [...new Set(links.map(link => link.sessionId))];
  for (let offset = 0; offset < runtimeSessionIds.length; offset += 100) {
    owner.assertCurrent();
    const batch = runtimeSessionIds.slice(offset, offset + 100);
    runtimeRows.push(...await db.select().from(botRuntimeSnapshots)
      .where(inArray(botRuntimeSnapshots.id, db.select({
        id: sql<string>`(SELECT latest.id FROM bot_runtime_snapshots AS latest
          WHERE latest.session_id = "sessions"."id"
          ORDER BY latest.prepared_at DESC, latest.applied_at DESC, latest.id DESC LIMIT 1)`,
      }).from(sessions).where(inArray(sessions.id, batch)))));
    owner.assertCurrent();
  }
  const runtimeBySession = new Map<string, (typeof runtimeRows)[number]>();
  for (const row of runtimeRows) {
    if (!runtimeBySession.has(row.sessionId)) runtimeBySession.set(row.sessionId, row);
  }
  const [version] = await db
    .select()
    .from(botProfileVersions)
    .where(
      and(
        eq(botProfileVersions.botId, botId),
        eq(botProfileVersions.version, profile.currentVersion),
      ),
    )
    .limit(1);
  const canonicalClearedAt = byId.get(canonicalSessionId ?? '')?.clearedAt ?? null;
  owner.assertCurrent();
  const running = canonicalSessionId !== null && ports.isTurnRunning(canonicalSessionId);
  const assertCurrent = () => owner.assertCurrent();
  const latestMessage = await readBotDirectoryChatPreview(db, canonicalSessionId, canonicalClearedAt, running, false, assertCurrent);
  const unreadMessageIds: string[] = [];
  const unreadMessageTimes: number[] = [];
  const unreadCount = await countCanonicalUnread(
    db,
    canonicalSessionId,
    canonicalClearedAt,
    lastReadAt,
    running,
    assertCurrent,
    unreadMessageIds, unreadMessageTimes,
  );
  const config = normalizeBotToolCapabilities(parseJson(version?.capabilitiesJson ?? '{}'));
  const modelChain = await ports.readModelChain(config);
  const primaryModelRoute = modelChain[0];
  const invitation = botInvitationProgress(config.invitation);
  if (invitation && isManagedBotAvatarUrl(profile.avatar)) invitation.avatarSkipped = false;
  const failureReason = BOT_FAILURE_REASONS.includes(profile.attentionReason as BotFailureReason)
    ? (profile.attentionReason as BotFailureReason)
    : null;
  const needsAttention =
    profile.attentionAt !== null &&
    failureReason !== null &&
    isBotFailureAttentionWorthy(failureReason);
  const activeTopics = new Set(links.some(link => link.role === 'thread' && byId.get(link.sessionId)?.status === 'active')
    ? (await owner.client.query<{ sessionId: string }>(botDmThreadActiveIdsSql, [botId])).map(topic => topic.sessionId) : []);
  owner.assertCurrent();
  const topicActivity = await ports.readTopicActivity([...activeTopics]);
  owner.assertCurrent();
  return {
    id: profile.id,
    name: profile.displayName,
    description: profile.description,
    identitySource: version?.identitySource ?? '',
    invitation,
    userContextSource: typeof config.userContextSource === 'string' ? config.userContextSource : '',
    ...(readBotGender(config.gender) ? { gender: readBotGender(config.gender) } : {}),
    avatar: profile.avatar,
    avatarColor: profile.avatarColor,
    enabled: profile.status === 'active',
    hiddenAt: profile.hiddenAt,
    pinnedAt: profile.pinnedAt,
    failureReason,
    needsAttention,
    status: profile.status,
    templateId: typeof config.templateId === 'string' ? config.templateId : inferBotTemplatePresetId(version?.identitySource ?? '') ?? undefined,
    currentVersion: profile.currentVersion,
    canonicalSessionId: canonicalSessionId ?? undefined,
    homeDir: botProfileDir(owner.userDataDir, profile.id),
    lastMessagePreview: latestMessage.preview,
    lastMessageAt: latestMessage.createdAt,
    lastMessageRole: latestMessage.role,
    unreadCount,
    ...(unreadCount > 0 && unreadCount < CANONICAL_UNREAD_SCAN ? { unreadMessageIds, unreadMessageTimes } : {}),
    ...(byId.get(canonicalSessionId ?? '') ? { inboxSnooze: botInboxSnooze(byId.get(canonicalSessionId ?? '')!, latestMessage) } : {}),
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
    skills: Array.isArray(config.skills)
      ? config.skills.filter((item): item is string => typeof item === 'string')
      : [],
    capabilities: {
      model:
        primaryModelRoute?.model ??
        (typeof config.model === 'string' ? config.model : 'claude-sonnet-4-6'),
      modelOverride: normalizeBotModelOverride(config.modelOverride),
      providerId:
        primaryModelRoute?.providerId ??
        (typeof config.providerId === 'string'
          ? config.providerId
          : config.providerId === null
            ? null
            : undefined),
      effort: primaryModelRoute?.effort ?? (typeof config.effort === 'string' ? config.effort : ''),
      fastMode: primaryModelRoute?.fastMode ?? config.fastMode === true,
      harness:
        primaryModelRoute?.harness ??
        (config.harness === 'codex' || config.harness === 'pi' || config.harness === 'acp' ? config.harness : 'claude'),
      modelChain,
      modelChainOverride: Array.isArray(config.modelChainOverride)
        ? normalizeBotModelChain(config.modelChainOverride)
        : null,
      skillMode: config.skillMode === 'allowlist' ? 'allowlist' : 'inherit',
      skillsExcluded: Array.isArray(config.skillsExcluded)
        ? config.skillsExcluded.filter((item): item is string => typeof item === 'string')
        : [],
      toolsetMode: config.toolsetMode,
      toolsets: Array.isArray(config.toolsets)
        ? config.toolsets.filter((item): item is string => typeof item === 'string')
        : [],
      mcpMode: config.mcpMode,
      mcpServers: Array.isArray(config.mcpServers)
        ? config.mcpServers.filter((item): item is string => typeof item === 'string')
        : [],
      ...(config.mcpServerNames && typeof config.mcpServerNames === 'object' && !Array.isArray(config.mcpServerNames)
        ? { mcpServerNames: Object.fromEntries(Object.entries(config.mcpServerNames as Record<string, unknown>)
            .filter((entry): entry is [string, string] => typeof entry[1] === 'string')) } : {}),
      memory: config.memory !== false,
      permissions: config.permissions === 'trusted' || config.permissions === 'auto' ? config.permissions : 'ask',
      ...(config.inputHandoff === false ? { inputHandoff: false } : {}),
      ...(config.allowSchedulerFollow === true ? { allowSchedulerFollow: true } : {}),
      ...(readBotProjectMode(config) ? { projectMode: true } : {}),
    },
    sessions: links.flatMap((link) => {
      const row = byId.get(link.sessionId);
      if (!row || (link.role === 'thread' && row.status === 'active' && !activeTopics.has(row.id))) return [];
      const groupId = link.role === 'group' ? parseBotGroupIdFromRouteKey(link.routeKey) : null;
      const threadRoot = link.role === 'thread' ? parseBotDmThreadRouteKey(link.routeKey) : null;
      return [
        {
          id: row.id,
          title: row.title,
          kind:
            link.role === 'canonical'
              ? 'chat'
              : link.role === 'delegation'
                ? 'worker'
                : link.role === 'group'
                  ? 'group'
                  : link.role === 'channel'
                    ? 'channel'
                    : link.role === 'routine'
                      ? 'routine'
                      : link.role === 'thread'
                        ? 'thread'
                        : 'history',
          updatedAt: row.updatedAt,
          status: row.status,
          role: link.role,
          ...(groupId ? { groupId } : {}),
          ...(threadRoot ? { threadRoot } : {}),
          ...(threadRoot && link.archivedAt === null ? topicActivity.get(row.id) : {}),
          ...(threadRoot && link.archivedAt !== null ? { threadLinkArchived: true } : {}),
          profileVersion: link.profileVersion,
          runtimeSnapshot: runtimeBySession.has(row.id)
            ? (() => {
                const runtime = runtimeBySession.get(row.id)!;
                return {
                  profileVersion: runtime.profileVersion,
                  agentKind: runtime.agentKind,
                  status: runtime.status,
                  preparedAt: runtime.preparedAt || runtime.appliedAt || 0,
                  appliedAt: runtime.appliedAt ?? undefined,
                  failedAt: runtime.failedAt ?? undefined,
                  failure: runtime.failureJson ? parseJson(runtime.failureJson) : undefined,
                  configured: parseJson(runtime.configuredJson),
                  resolved: parseJson(runtime.resolvedJson),
                };
              })()
            : undefined,
        },
      ];
    }),
  };
}

export interface BotInboxSnooze {
  snoozedUntil: string | null;
  snoozedAt: string | null;
  userSendAt: string | null;
}

export function botInboxSnooze(
  row: { snoozedUntil: number | null; snoozedAt: number | null; userSendAt: number | null; activeTurnStartedAt: number | null; lastTurnEndedAt: number | null },
  latest: { role: BotChatRole | null; createdAt: number | null },
): BotInboxSnooze {
  const iso = (ms: number | null) => ms == null ? null : new Date(ms).toISOString();
  const replyEndedAt = latest.role === 'assistant' && row.activeTurnStartedAt != null
    && (latest.createdAt ?? 0) >= row.activeTurnStartedAt ? row.lastTurnEndedAt ?? 0 : 0;
  const inputAt = Math.max(row.userSendAt ?? 0, latest.createdAt ?? 0, replyEndedAt);
  return { snoozedUntil: iso(row.snoozedUntil), snoozedAt: iso(row.snoozedAt), userSendAt: iso(inputAt || null) };
}

const MAX_READ_STATE_ENTRIES = 500;

export function readLastReadAtMap(raw: unknown): Map<string, number> {
  const out = new Map<string, number>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const value = (raw as { lastReadAtByBotId?: unknown }).lastReadAtByBotId;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  let ordinary = 0;
  for (const [botId, at] of Object.entries(value as Record<string, unknown>)) {
    if (!botId || botId.length > 128) continue;
    if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) continue;
    if (!botId.startsWith('thread:') && ++ordinary > MAX_READ_STATE_ENTRIES) continue;
    out.set(botId, Math.floor(at));
  }
  return out;
}

export function mergeBotReadPositions(
  fromRenderer: Map<string, number>,
  host: Record<string, number>,
  acknowledged: Record<string, number>,
): Map<string, number> {
  for (const [key, at] of Object.entries(host)) {
    if (key.startsWith('group:')) continue;
    const readAt = fromRenderer.has(key) ? acknowledged[key] ?? 0 : at;
    if (readAt > (fromRenderer.get(key) ?? 0)) fromRenderer.set(key, readAt);
  }
  return fromRenderer;
}

export async function listBotFollowScopes(owner: BotDirectoryOwner) {
  owner.assertCurrent();
  const bots = await owner.client.drizzle.select({ id: botProfiles.id }).from(botProfiles)
    .where(ne(botProfiles.status, 'deleting'));
  owner.assertCurrent();
  const scopes = await collectTaskResponsibilityScopes(bots.map(bot => bot.id),
    botId => readBotResponsibilityScope(owner.userDataDir, botId, owner.client));
  owner.assertCurrent();
  return scopes;
}

export async function hasPastBotSessions(client: DbClient): Promise<boolean> {
  const [past] = await client.drizzle.select({ id: sessions.id }).from(sessions)
    .where(eq(sessions.source, 'bot')).limit(1);
  return !!past;
}
