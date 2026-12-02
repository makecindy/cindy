import { and, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import type { DbClient } from '../client/DbClient.js';
import { extractMessagePreview } from '../mapper.js';
import { messages } from '../schema.js';

type BotChatRole = 'user' | 'assistant';

/** How many candidate rows the preview query inspects (see below). */
const CANONICAL_PREVIEW_SCAN = 100;

/** Explicit group deliveries are complete replies independent of the canonical turn.
 * The transcript also accepts persisted usage/cost as a legacy turn seal. */
function canonicalReplyCompleted() {
  return sql`(json_extract(${messages.agentMeta}, '$.turnCompleted') = 1
    OR json_extract(${messages.agentMeta}, '$.turnMoney.amount') > 0
    OR json_extract(${messages.agentMeta}, '$.turnCostUsd') > 0
    OR json_type(${messages.agentMeta}, '$.turnUsageDetails') IS NOT NULL
    OR (json_type(${messages.agentMeta}, '$.sourceGroup.groupId') = 'text'
      AND length(trim(json_extract(${messages.agentMeta}, '$.sourceGroup.groupId'))) > 0))`;
}

/** Visibility shared by the local unread count and remote reply watermark. */
function canonicalReplyVisibility() {
  return [
    // Failed Codex sampling output is work history, not an addressed reply.
    sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.failedSamplingAttempt') IS NULL)`,
    // Unconfirmed output remains work history after its native runtime closes.
    sql`(${messages.agentMeta} IS NULL OR COALESCE(json_extract(${messages.agentMeta}, '$.samplingAttemptPending'), 0) = 0)`,
    sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.assistantPhase') IS NOT 'commentary')`,
    sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.parentToolUseId') IS NULL)`,
    sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.parent_tool_use_id') IS NULL)`,
    // A completed reply remains visible even when the same turn continues with tools.
    // Only unsealed pre-tool narration is hidden by the companion transcript.
    // Only the nearest live tool matters: if a new user turn precedes it, every
    // later tool is also outside this reply's turn. Stop the indexed tool scan at
    // that first row, then bound the input scan by its time. Searching for the next
    // input first would rescan the entire tail for each narration in a long turn.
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

/**
 * Latest visible message of a Bot's canonical chat, for the Bots list rows.
 *
 * Read-only Bot projection with the ordinary preview
 * boundaries plus companion reply visibility: only
 * user / assistant rows, no rewind-truncated rows, no hidden auto-resume
 * prompts, and nothing before the session's `/clear` boundary. Indexed
 * batches skip empty content without hiding a preceding real reply.
 *
 * A small window instead of `LIMIT 1`: `content` is a serialized structure, and
 * rows whose text cannot be extracted (attachment-only sends, synthetic UI
 * triggers) must be skipped rather than shown as an empty preview.
 */
export async function readCanonicalChatPreview(
  db: DbClient['drizzle'],
  canonicalSessionId: string | null,
  clearedAt: number | null,
  running: boolean,
  repliesOnly = false,
): Promise<{ preview: string | null; createdAt: number | null; role: BotChatRole | null }> {
  if (!canonicalSessionId) return { preview: null, createdAt: null, role: null };
  let offset = 0;
  for (;;) {
    const rows = await db
      .select({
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
          // During generation, prose blocks are progress. Only a sealed answer is a reply preview.
          ...(running ? [sql`(${messages.role} != 'assistant' OR ${canonicalReplyCompleted()})`] : []),
          isNull(messages.rewindAt),
          sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.autoResume') IS NOT 1)`,
          sql`(${messages.agentMeta} IS NULL OR json_type(${messages.agentMeta}, '$.botDirectMessage') IS NULL)`,
          sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.botPrivateReply') IS NOT 1)`,
          ...(clearedAt !== null ? [gt(messages.createdAt, clearedAt)] : []),
        ),
      )
      .orderBy(desc(messages.createdAt))
      .limit(CANONICAL_PREVIEW_SCAN).offset(offset);
    for (const row of rows) {
      // Share the transcript's classifier: legacy imports also used parentUuid
      // for ordinary message links, so field presence alone would hide replies.
      if (typeof row.parentUuid === 'string' && isSubagentParentToolUseId(row.parentUuid)) continue;
      const preview = extractMessagePreview(row.content, row.role);
      if (preview) {
        return {
          preview,
          createdAt: row.createdAt ?? null,
          role: row.role === 'user' ? 'user' : 'assistant',
        };
      }
    }
    if (rows.length < CANONICAL_PREVIEW_SCAN) break;
    offset += rows.length;
  }
  return { preview: null, createdAt: null, role: null };
}

/** Anything above this is rendered as `99+`, so counting further is wasted work. */
const CANONICAL_UNREAD_SCAN = 100;

/**
 * How many replies landed in a Bot's canonical chat after the user last read it.
 *
 * Read position is renderer state (see `features/bots/botReadState.ts`) and is
 * passed in per request — main never persists it, so this stays a pure read.
 * Only the Bot's own `assistant` output counts: the user's sends and internal
 * Bot-to-Bot conversation traces are never "unread". The remaining visibility
 * rules are exactly the preview's (no rewind-truncated rows, no hidden
 * auto-resume prompts, nothing before the `/clear` boundary). One indexed
 * range scan per Bot on `idx_messages_session_created`, stopping after
 * `CANONICAL_UNREAD_SCAN` visible replies; empty rows cannot consume the cap.
 */
export async function countCanonicalUnread(
  db: DbClient['drizzle'],
  canonicalSessionId: string | null,
  clearedAt: number | null,
  lastReadAt: number | null,
  running: boolean,
): Promise<number> {
  if (!canonicalSessionId || lastReadAt === null) return 0;
  const boundary = clearedAt !== null ? Math.max(clearedAt, lastReadAt) : lastReadAt;
  let count = 0;
  let offset = 0;
  for (;;) {
    const rows = await db
      .select({ content: messages.content, parentUuid: sql<unknown>`json_extract(${messages.agentMeta}, '$.parentUuid')` })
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
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(CANONICAL_UNREAD_SCAN).offset(offset);
    count += rows.filter(row => !(typeof row.parentUuid === 'string' && isSubagentParentToolUseId(row.parentUuid))
      && Boolean(extractMessagePreview(row.content, 'assistant'))).length;
    if (count >= CANONICAL_UNREAD_SCAN || rows.length < CANONICAL_UNREAD_SCAN) return Math.min(count, CANONICAL_UNREAD_SCAN);
    offset += rows.length;
  }
}

/** Rows a topic summary inspects; a topic longer than this still shows the latest activity. */
const DM_THREAD_STATS_SCAN = 500;

export async function readBotThreadActivity(db: DbClient['drizzle'], sessionId: string, clearedAt: number | null, running: boolean) {
  const rows = await db
    .select({ role: messages.role, content: messages.content, createdAt: messages.createdAt })
    .from(messages)
    .where(and(
      eq(messages.sessionId, sessionId),
      inArray(messages.role, ['user', 'assistant']),
      or(eq(messages.role, 'user'), and(...canonicalReplyVisibility())),
      ...(running ? [sql`(${messages.role} != 'assistant' OR ${canonicalReplyCompleted()})`] : []),
      isNull(messages.rewindAt),
      sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.autoResume') IS NOT 1)`,
      ...(clearedAt !== null ? [gt(messages.createdAt, clearedAt)] : []),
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
  return { replyCount, lastReplyAt, lastAssistantAt };
}

/** Upper bound on how many Bot read positions one list call may carry. */
const MAX_READ_STATE_ENTRIES = 500;

/**
 * Parse the optional `{ lastReadAtByBotId }` body of `local-db:bots:list`.
 *
 * Hostile or stale renderer input must never break the Bots list, so anything
 * unparseable is dropped silently instead of failing the whole projection.
 */
export function readLastReadAtMap(raw: unknown): Map<string, number> {
  const out = new Map<string, number>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const value = (raw as { lastReadAtByBotId?: unknown }).lastReadAtByBotId;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [botId, at] of Object.entries(value as Record<string, unknown>)) {
    if (out.size >= MAX_READ_STATE_ENTRIES) break;
    if (!botId || botId.length > 128) continue;
    if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) continue;
    out.set(botId, Math.floor(at));
  }
  return out;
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
  // Streamed text keeps its start timestamp. Use the terminal timestamp only when
  // the visible reply belongs to that turn, so old replies cannot wake a later snooze.
  const replyEndedAt = latest.role === 'assistant' && row.activeTurnStartedAt != null
    && (latest.createdAt ?? 0) >= row.activeTurnStartedAt ? row.lastTurnEndedAt ?? 0 : 0;
  const inputAt = Math.max(row.userSendAt ?? 0, latest.createdAt ?? 0, replyEndedAt);
  return { snoozedUntil: iso(row.snoozedUntil), snoozedAt: iso(row.snoozedAt), userSendAt: iso(inputAt || null) };
}
