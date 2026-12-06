/** Companion directory projection shared by the Desktop and the Node Host. */
import { and, desc, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import { parseBotGroupIdFromRouteKey } from '../../../shared/botGroupChat.js';
import { parseBotDmThreadRouteKey } from '../../../shared/botDmThread.js';
import { BOT_FAILURE_REASONS, isBotFailureAttentionWorthy, type BotFailureReason } from '../../../shared/botFailureReason.js';
import { botInvitationProgress } from '../../../shared/botInvitation.js';
import { type BotModelRoute, normalizeBotModelChain } from '../../../shared/botModelChain.js';
import { isManagedBotAvatarUrl } from '../../../shared/botAvatarValue.js';
import { readBotProjectMode } from '../../../shared/botProjectMode.js';
import { normalizeContextWindowBudget } from '../../../shared/sessionContextWindowBudget.js';
import { normalizeBotToolCapabilities } from '../../../shared/botCapabilitySelection.js';
import { inferBotTemplatePresetId } from '../../../shared/botTemplatePreset.js';
import { botProfileDir } from '../../maker-ipc/botProfileFolder.js';
import { collectTaskResponsibilityScopes, readBotResponsibilityScope } from '../../maker-ipc/botTaskResponsibility.js';
import type { DbClient } from '../client/DbClient.js';
import { extractMessagePreview } from '../mapper.js';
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
  readModelChain(config: Record<string, unknown>): Promise<BotModelRoute[]>;
  // 伙伴级默认预算只进 Desktop 自己的列表面（设置页回读用）。Host 的 local-db:bots:list
  // 契约指纹已锁定（hostIpcRegistry 的 LOCKED_FINGERPRINTS），加字段会改签名，
  // 所以 Host 侧保持缺省不投影这个字段。
  includeContextWindowBudget?: boolean;
}

/** How many candidate rows the preview query inspects (see below). */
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

/** Explicit group deliveries are complete replies independent of the canonical turn.
 * The transcript also accepts persisted usage/cost as a legacy turn seal. */
export function canonicalReplyCompleted() {
  return sql`(json_extract(${messages.agentMeta}, '$.turnCompleted') = 1
    OR json_extract(${messages.agentMeta}, '$.turnMoney.amount') > 0
    OR json_extract(${messages.agentMeta}, '$.turnCostUsd') > 0
    OR json_type(${messages.agentMeta}, '$.turnUsageDetails') IS NOT NULL
    OR (json_type(${messages.agentMeta}, '$.sourceGroup.groupId') = 'text'
      AND length(trim(json_extract(${messages.agentMeta}, '$.sourceGroup.groupId'))) > 0))`;
}

/** Visibility shared by the local unread count and remote reply watermark. */
export function canonicalReplyVisibility() {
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
export async function readBotDirectoryChatPreview(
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
async function countCanonicalUnread(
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

/** 不带预算字段的投影形状（Host 锁定契约），预算字段只进 Desktop 的 opt-in 面。 */
type BotProfileProjectionPayload = Awaited<ReturnType<typeof readBotProfileProjectionImpl>>;
type BotProfileProjectionWithoutBudget = Omit<BotProfileProjectionPayload, 'capabilities' | 'contextWindowBudget'> & {
  capabilities: Omit<BotProfileProjectionPayload['capabilities'], 'contextWindowBudget'>;
};

export function readBotProfileProjection(
  owner: BotDirectoryOwner,
  profile: typeof botProfiles.$inferSelect,
  canonicalSessionId: string | null,
  lastReadAt: number | null,
  ports: BotProfileProjectionPorts & { includeContextWindowBudget?: false },
): Promise<BotProfileProjectionWithoutBudget>;
export function readBotProfileProjection(
  owner: BotDirectoryOwner,
  profile: typeof botProfiles.$inferSelect,
  canonicalSessionId: string | null,
  lastReadAt: number | null,
  ports: BotProfileProjectionPorts & { includeContextWindowBudget: true },
): Promise<BotProfileProjectionWithoutBudget & { contextWindowBudget: number | null }>;
export function readBotProfileProjection(
  owner: BotDirectoryOwner,
  profile: typeof botProfiles.$inferSelect,
  canonicalSessionId: string | null,
  lastReadAt: number | null,
  ports: BotProfileProjectionPorts,
) {
  return readBotProfileProjectionImpl(owner, profile, canonicalSessionId, lastReadAt, ports);
}

async function readBotProfileProjectionImpl(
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
  // Each batch returns at most one snapshot per linked task. The correlated
  // lookup uses the session/prepared index inside SQLite; historical capability JSON
  // stays in the worker instead of crossing one RPC per link (or all at once).
  const runtimeRows: (typeof botRuntimeSnapshots.$inferSelect)[] = [];
  const runtimeSessionIds = [...new Set(links.map(link => link.sessionId))];
  for (let offset = 0; offset < runtimeSessionIds.length; offset += 100) {
    owner.assertCurrent();
    const batch = runtimeSessionIds.slice(offset, offset + 100);
    runtimeRows.push(...await db.select().from(botRuntimeSnapshots)
      .where(inArray(botRuntimeSnapshots.id, db.select({
        // Keep the outer column qualified: Drizzle strips column qualifiers in
        // single-table projections, which would otherwise bind to latest.id.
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
  const latestMessage = await readBotDirectoryChatPreview(db, canonicalSessionId, canonicalClearedAt, running);
  const unreadCount = await countCanonicalUnread(
    db,
    canonicalSessionId,
    canonicalClearedAt,
    lastReadAt,
    running,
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
  owner.assertCurrent();
  return {
    id: profile.id,
    name: profile.displayName,
    description: profile.description,
    identitySource: version?.identitySource ?? '',
    invitation,
    userContextSource: typeof config.userContextSource === 'string' ? config.userContextSource : '',
    // 与 userContextSource 同款:存在档案 JSON 里,投影成顶层字段。老档案没有这
    // 个键 → undefined → 界面回落「用名字称呼」,与升级前行为一致。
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
    /*
      伙伴的家在磁盘上的位置。文件夹化的全部用户价值就是「能用编辑器改、能备份、
      能复制一份」—— 而在这之前界面上没有一处告诉用户它在哪。

      Hermes 不需要这个:它是命令行,用户本来就站在文件系统里(`~/.hermes/profiles/<名字>/`,
      见 bot-mode.md 的 CLI parity 表)。Cindy 是桌面应用,不给入口就等于没有。
      这一条是 Cindy 自己的产品判断,不是抄来的。
    */
    homeDir: botProfileDir(owner.userDataDir, profile.id),
    lastMessagePreview: latestMessage.preview,
    lastMessageAt: latestMessage.createdAt,
    lastMessageRole: latestMessage.role,
    unreadCount,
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
      // Renderer treats this as the source-of-truth marker: null means the
      // concrete model above is only a resolved cache and must follow the
      // current Gateway/Catalog default.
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
      // 跟随全局时被单独关掉的那几项(见 botProfileRuntime 的 excludedSkills)。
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
      // Stored and enforced elsewhere (input handoff policy, scheduler follow); the settings page reads them
      // back from here, so an explicit choice must survive a reload. Absent keeps the defaults.
      ...(config.inputHandoff === false ? { inputHandoff: false } : {}),
      ...(config.allowSchedulerFollow === true ? { allowSchedulerFollow: true } : {}),
      ...(readBotProjectMode(config) ? { projectMode: true } : {}),
      // 伙伴级默认预算：设置页从这里回读，缺了会把已保存的值显示成「跟随模型默认」，
      // 下一次保存再按「未设置」写回、把仍在生效的上限清掉。只在显式要求的面上投影
      // （见 includeContextWindowBudget；Host 锁定契约不含此字段）。
      ...(ports.includeContextWindowBudget === true
        ? { contextWindowBudget: normalizeContextWindowBudget(config.contextWindowBudget) }
        : {}),
    },
    sessions: links.flatMap((link) => {
      const row = byId.get(link.sessionId);
      if (!row) return [];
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
          // 群专线没有自己的页面:通知 / 灵动岛入口要据此回到它所在的群。
          ...(groupId ? { groupId } : {}),
          // 私聊话题没有自己的页面:通知等入口据此打开私聊并展开这个话题。
          ...(threadRoot ? { threadRoot } : {}),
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

/**
 * The inbox snooze of a teammate's main conversation, in the Session's own ISO fields so
 * controllers reuse the task rule (new input after `snoozedAt` wakes it). `userSendAt` is the
 * latest input: the Session's own value or the newest visible message, whichever is later. A
 * message another task sends with a tool does not move the Session's `userSendAt`, and a
 * teammate asked to get a decision must not stay hidden behind an earlier snooze.
 */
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

/** Explicit acknowledgement can advance an earlier window seed. */
export function mergeBotReadPositions(
  fromRenderer: Map<string, number>,
  host: Record<string, number>,
  acknowledged: Record<string, number>,
): Map<string, number> {
  for (const [key, at] of Object.entries(host)) {
    if (key.startsWith('group:') || key.startsWith('thread:')) continue;
    // A complete window already supplies its earliest seed / explicit ack. Only
    // real reads from other devices may advance it; a later host seed may not.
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
