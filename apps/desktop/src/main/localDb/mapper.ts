import { normalizePrTrigger } from '@cindy/maker-scheduler/pr-trigger';
import { projectHandoffPreview } from '../maker-ipc/agentHandoff.js';
import { richAnswerText } from '@cindy/maker-shared/rich-answer';
/**
 * chat-data-localization F5：IPC 边界 row ↔ camel/ISO 转换。
 *
 * 出口（DB row → IPC payload）：snake_case → camelCase；unix ms → ISO 8601；TEXT → JSON 解析。
 * 入口（IPC payload → DB row）：camelCase → snake_case；ISO 8601 → unix ms；JSON → TEXT。
 *
 * 目的：让上层 sessionService/messageService 函数签名与原 HTTP 响应字段完全一致，hooks 零改动。
 */

import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import { getImSidebarSessionChannel } from '@cindy/maker-shared/session-list';
import { getHostAutoContinuePending, getHostInterruptedTurnStartedAt } from './sessionInterruptionBoot';
import { readTaskMoveStateSafely } from '../task-migration/moveFence';
import { stripInternalWebCitations } from '@cindy/maker-shared/internal-citation';
import { parsePluginSessionSource } from '@cindy/maker-shared/mcp-apps';
import { PLUGIN_PAGE_ACTIVITY_PHASES, PLUGIN_PAGE_LIST_TEXT_MAX_CHARS, type PluginPageActivityPhase } from '@cindy/plugin-protocol';
import { projectMcpAppHistory } from '../mcp-apps/history.js';
import { markdownPreviewText } from '../../shared/markdownPreviewText.js';
import {
  parseOrcaRemoteLead,
  serializeOrcaRemoteLead,
  type OrcaRemoteLead,
} from '../../shared/orcaRemoteWorker.js';
import {
  parseSessionCreatedBy,
  serializeSessionCreatedBy,
  type SessionCreatedBy,
} from '../../shared/sessionOrigin.js';

import type {
  sessions,
  messages,
  schedules,
  projectAutomationConsents,
  scheduleRuns,
} from './schema';
// 类型从 renderer 共享（仅 type-only import，运行时无 import 副作用）
import type {
  Session,
  UsageHistorySession,
  SessionStatus,
  Message,
  MessageRole,
  AgentKind,
  AgentMeta,
  OrcaRole,
  WorkspaceKind,
} from '../../renderer/lib/ccAgent.types';
import type { Effort, PermissionMode } from '../../renderer/lib/userPreferences.types';
// scheduler 模块的纯类型/接口契约——零运行时依赖（package main 是 src/index.ts，
// type-only import 编译期消除）。
import type {
  Schedule,
  ScheduleRun,
  ScheduleStatus,
  RunStatus,
  AgentKind as SchedulerAgentKind,
  ScriptExecutionConfig,
  ScheduleWebhookTrigger,
  ScriptCapability,
  PreRunHookRunResult,
  PreRunPluginFailureAction,
  ScheduleGroupDelivery,
} from '@cindy/maker-scheduler';
import type { ScheduleResidentConfig } from '@cindy/maker-scheduler';
// 值导入走 /types 子路径：types.ts 不引引擎，mapper 不因阈值归一化把整个引擎拖进依赖图。
import { normalizeScheduleResidentConfig } from '@cindy/maker-scheduler/types';
// 子路径只加载这一份无依赖的格式校验，不引入引擎。
import { normalizeScheduleWebhookSource, type ScheduleWebhookSource } from '@cindy/maker-scheduler/webhook-formats';
import { normalizeSessionSource } from '../../shared/sessionSource.js';
import type { SessionSource } from '../../shared/sessionSource.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import { isSyntheticTriggerText } from '../../shared/interruptedTurn.js';
import {
  addRegionalMoney,
  addCompatibleRegionalMoney,
  mixedEstimateAmounts,
  asValueEstimateMoney,
  legacyUsdMoney,
  normalizeRegionalMoney,
  usdMoney,
  zeroUsageMoney,
} from '../../shared/regionalMoney.js';

type SessionRow = typeof sessions.$inferSelect;
type SessionInsert = typeof sessions.$inferInsert;
type SessionUsageRow = Pick<
  SessionRow,
  | 'id'
  | 'title'
  | 'model'
  | 'providerId'
  | 'totalTokenUsage'
  | 'contextTokens'
  | 'contextWindow'
  | 'userSendAt'
  | 'updatedAt'
>;

/**
 * 运行时固定 effort 模型用 `null`；`sessions.effort` 是 NOT NULL 枚举。
 * 空白 / null 表示不落库，UPDATE 保留该行已有的合法档位。
 */
export function persistableSessionEffort(effort: unknown): SessionInsert['effort'] | undefined {
  if (typeof effort !== 'string') return undefined;
  const trimmed = effort.trim();
  return trimmed ? (trimmed as SessionInsert['effort']) : undefined;
}

type MessageRow = typeof messages.$inferSelect;
type MessageInsert = typeof messages.$inferInsert;
type ScheduleRow = typeof schedules.$inferSelect;
type ScheduleInsert = typeof schedules.$inferInsert;
type ProjectAutomationConsentRow = typeof projectAutomationConsents.$inferSelect;
type ProjectAutomationConsentInsert = typeof projectAutomationConsents.$inferInsert;
type ScheduleRunRow = typeof scheduleRuns.$inferSelect;
type ScheduleRunInsert = typeof scheduleRuns.$inferInsert;

type SessionRuntimeFields = Pick<Session, 'id' | 'agentKind' | 'agentDeviceId' | 'model' | 'providerId' | 'effort' | 'fastMode'> & {
  scheduledModelBaseline?: string | null;
  pendingModelChoice?: string | null;
};
export type SessionRuntimeProjector = (session: SessionRuntimeFields) => Partial<Session>;
let sessionRuntimeProjector: SessionRuntimeProjector | null = null;

export function setSessionRuntimeProjector(projector: SessionRuntimeProjector | null): void {
  sessionRuntimeProjector = projector;
}

/** Full reads and committed route patches must publish the same runtime snapshot. */
export function projectSessionRuntimeFields(session: SessionRuntimeFields): Partial<Session> {
  return sessionRuntimeProjector?.(session) ?? {};
}

/**
 * SessionRow + 同 session 下 messages 总条数。IPC handler 必须通过 LEFT JOIN + GROUP BY
 * 或子查询同时带出 messageCount，再交给 `sessionToCamel`。
 *
 * 原服务端响应里 `_count.messages` 是 Prisma `include: { _count: { select: { messages: true } } }`
 * 注入的字段，侧栏的 projectGrouping 依赖该值 > 0 才把 session 归入 Project 分组，
 * 否则一律放"未分类"。本地切层后必须在 mapper 出口处保留这个契约。
 *
 * sidebar-card-mode：latestMessageContent/Role 是最近一条 user/assistant 消息的
 * 原始 content（JSON string）+ role，由 IPC 层 correlated 子查询带出；mapper 出口
 * 提炼成 `Session.preview` 纯文本。两字段可选——单字段 bump 等不带它们的路径
 * preview 落 null，渲染端兜底隐藏。
 */
export type SessionRowWithCount = SessionRow & {
  orcaLeadSessionId?: string | null;
  pluginSessionJson?: string | null;
  imChannel?: string | null;
  companion?: Session['companion'];
  tags?: import('@cindy/maker-shared').TaskTag[];
  messageCount: number;
  latestMessageContent?: string | null;
  latestMessageExtract?: string | null;
  latestMessageRole?: string | null;
};

/** preview 最大长度（字符）。渲染端 3 行 line-clamp 之外的兜底硬上限。 */
const PREVIEW_MAX_CHARS = 140;
/** Bound serialized content before JSON.parse so oversized rows stay valid JSON. */
const PREVIEW_CONTENT_BOUND_CHARS = 4096;
// Cache only this pure projection, never a session row. Exact text/role keys
// keep edits visible; both entry count and input size bound retained memory.
const PREVIEW_CACHE_ENTRIES = 1024;
const plainPreviewCache = new Map<string, string | null>();

/**
 * 从消息 content（DB 存的 JSON string）提炼 sidebar 卡片预览纯文本。
 *  - user 消息：content 是 `{"text":"...","images":[],"files":[]}` → 取 .text
 *  - assistant 消息：content 是 JSON.stringify 后的 markdown 字符串 → 提取可读正文
 *  - 解析失败 / 空文本 → null（渲染端隐藏预览行）
 * 换行折叠成空格——卡片预览是流式 3 行 clamp，不保留消息内排版。
 */
export function finalizePlainPreview(
  text: string | null | undefined,
  role: string | null | undefined,
): string | null {
  if (!text) return null;
  const key = text.length <= PREVIEW_CONTENT_BOUND_CHARS
    ? `${role === 'assistant' ? 'assistant' : 'plain'}:${text}`
    : null;
  if (key !== null && plainPreviewCache.has(key)) {
    const cached = plainPreviewCache.get(key)!;
    plainPreviewCache.delete(key);
    plainPreviewCache.set(key, cached);
    return cached;
  }
  const preview = computePlainPreview(text, role);
  if (key !== null) {
    plainPreviewCache.set(key, preview);
    if (plainPreviewCache.size > PREVIEW_CACHE_ENTRIES) {
      plainPreviewCache.delete(plainPreviewCache.keys().next().value!);
    }
  }
  return preview;
}

function computePlainPreview(text: string, role: string | null | undefined): string | null {
  let next = text;
  // 合成 UI 指令行(隐藏续跑 / 图片按钮)不进 sidebar 预览(review P2):它是
  // role='user' 的正常落库行,但对用户不可见 —— 预览显示隐藏英文指令会暴露
  // 实现细节。返回 null 与"无预览"同渲染语义。
  if (isSyntheticTriggerText(next)) return null;
  if (role === 'assistant') next = richAnswerText(stripInternalWebCitations(next));
  // Strip formatting before the display limit: URLs must not consume the preview budget.
  const collapsed = markdownPreviewText(next);
  if (!collapsed) return null;
  return collapsed.length > PREVIEW_MAX_CHARS ? collapsed.slice(0, PREVIEW_MAX_CHARS) : collapsed;
}

export function extractMessagePreview(
  raw: string | null | undefined,
  role: string | null | undefined,
): string | null {
  if (!raw) return null;
  let text: string | null = null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'string') {
      text = parsed;
    } else if (role === 'user' && parsed !== null && typeof parsed === 'object') {
      const t = (parsed as { text?: unknown }).text;
      if (typeof t === 'string') text = t;
    }
  } catch {
    // 极端情况 content 不是合法 JSON（旧手工写入）——按纯文本兜底
    text = raw;
  }
  return finalizePlainPreview(text, role);
}

/**
 * Bound oversized serialized message bodies before they enter the mapper.
 * Truncate the extracted text, then re-encode, so JSON objects stay valid and
 * `extractMessagePreview` still sees `.text` instead of a cut-off document.
 */
export function boundSerializedMessageContent(
  raw: string | null | undefined,
  maxChars = PREVIEW_CONTENT_BOUND_CHARS,
): string | null | undefined {
  if (raw == null || raw.length <= maxChars) return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'string') {
      return JSON.stringify(parsed.slice(0, maxChars));
    }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as { text?: unknown };
      if (typeof record.text === 'string') {
        return JSON.stringify({
          ...record,
          text: record.text.length > maxChars ? record.text.slice(0, maxChars) : record.text,
        });
      }
    }
    return raw;
  } catch {
    return raw.slice(0, maxChars);
  }
}

/**
 * Session 行 → 与原 HTTP 响应同形的 camel + ISO 对象。
 *
 * 注意：原 HTTP `Session` 类型有 `userId` 字段，本地 db 不存（按 db 文件已经按 userId 隔离）。
 * 出口处补一个空字符串 `userId: ''`，避免类型缺失；上层消费如果需要用户 id 应该读 AuthContext。
 */
export function sessionToCamel(row: SessionRowWithCount): Session {
  const legacyMoney = row.totalCostUsd > 0 ? { ...legacyUsdMoney(row.totalCostUsd), approximate: !!row.totalCostUsdIsApproximate } : undefined;
  const currentMoney =
    row.totalCostCurrency && row.totalCostAmount > 0
      ? normalizeRegionalMoney({
          amount: row.totalCostAmount,
          currency: row.totalCostCurrency,
          approximate: row.totalCostIsApproximate,
          kind: 'actual-cost',
        })
      : undefined;
  const totalMoney =
    legacyMoney && currentMoney
      ? legacyMoney.currency === currentMoney.currency
        ? addRegionalMoney([legacyMoney, currentMoney])
        : currentMoney
      : (currentMoney ?? legacyMoney ?? zeroUsageMoney());
  // 旧字段兼容投影,与 totalMoney 同一 combine 语义:结构化累计仍是 USD 时并入,
  // 否则(CNY 无法表达进 USD 字段)保持冻结历史值。只消费 totalCostUsd 的读方
  // (device-link v1 / 手机端)在全量 reseed 后才不会丢本构建新增的 USD 花费。
  const legacyUsdProjection =
    row.totalCostUsd + (row.totalCostCurrency === 'USD' ? row.totalCostAmount : 0);
  const pageMetadata = row.source === 'plugin-page' && row.pluginSessionJson
    ? JSON.parse(row.pluginSessionJson) as { hoverText?: unknown; phase?: unknown } : null;
  const pluginSession = parsePluginSessionSource(pageMetadata);
  const source = row.source === 'side-chat' && row.sideChatPromoted ? 'desktop' : normalizeSessionSource(row.source);
  const imChannel = getImSidebarSessionChannel({ source, imChannel: row.imChannel, companion: row.companion });
  const base: Session & { lastUserTurnFromAutomation: false } = {
    id: row.id,
    ...(pluginSession ? { pluginSession } : {}),
    ...(typeof pageMetadata?.hoverText === 'string' && pageMetadata.hoverText.length <= PLUGIN_PAGE_LIST_TEXT_MAX_CHARS
      ? { pluginPageHoverText: pageMetadata.hoverText } : {}),
    ...((PLUGIN_PAGE_ACTIVITY_PHASES as readonly unknown[]).includes(pageMetadata?.phase)
      ? { pluginPageActivityPhase: pageMetadata?.phase as PluginPageActivityPhase } : {}),
    ...(row.companion ? { companion: row.companion } : {}),
    ...(row.tags ? { tags: row.tags } : {}),
    userId: '', // 本地 db 已按 user 隔离，无需冗余存储
    title: row.title,
    workingDir: row.workingDir,
    projectDir: row.projectDir,
    workspaceKind: normalizeWorkspaceKind(row.workspaceKind),
    model: row.model,
    effort: row.effort as Effort,
    permissionMode: row.permissionMode as PermissionMode,
    providerId: row.providerId,
    status: row.status as SessionStatus,
    sdkSessionId: row.sdkSessionId,
    totalTokenUsage: row.totalTokenUsage,
    totalCostUsd: legacyUsdProjection,
    ...(row.totalCostUsdIsApproximate && { totalCostUsdIsApproximate: true }),
    totalMoney,
    contextTokens: row.contextTokens,
    contextWindow: row.contextWindow,
    fastMode: (row.fastMode ?? false),
    planModeEnabled: !!row.planModeEnabled,
    clearedAt: msToIso(row.clearedAt),
    pinnedAt: msToIso(row.pinnedAt),
    snoozedUntil: msToIso(row.snoozedUntil),
    snoozedAt: msToIso(row.snoozedAt),
    archivedAt: msToIso(row.archivedAt),
    inboxHandledAt: msToIso(row.inboxHandledAt),
    hiddenAt: msToIso(row.hiddenAt),
    notificationsMuted: !!row.notificationsMuted,
    userSendAt: msToIso(row.userSendAt),
    lastActivityAt: msToIso(row.lastActivityAt),
    agentKind: row.agentKind as AgentKind,
    source,
    // Older controllers fall back to hiding active follow-ups when this is absent.
    // They still recognize scheduler-created tasks by source before consulting it.
    lastUserTurnFromAutomation: false,
    ...(imChannel ? { imChannel } : {}),
    ...(row.source === 'side-chat' && row.sideChatPromoted && { sideChatPromoted: true as const }),
    ...(row.orcaLeadSessionId ? { orcaLeadSessionId: row.orcaLeadSessionId } : {}),
    orcaRole: row.orcaRole as OrcaRole | null,
    parentSessionId: row.parentSessionId,
    forkedAtMessageId: row.forkedAtMessageId,
    worktreePath: row.worktreePath,
    usedProjectContext: !!row.usedProjectContext,
    extraDirs: safeParseStringArray(row.extraDirs),
    writableDirs: safeParseStringArray(row.writableDirs),
    remoteHostId: row.remoteHostId ?? null,
    agentDeviceId: row.agentDeviceId ?? null,
    orcaRemoteLead: parseOrcaRemoteLead(row.orcaRemoteLead ?? null),
    createdBySession: parseSessionCreatedBy(row.createdBySession ?? null),
    // interrupted-turn-resume:「疑似中断」判定的两个时间戳(unix ms 原样透出,
    // renderer 打开会话时比较 startedAt > endedAt,见 sessionActiveTurn.ts)。
    activeTurnStartedAt: row.activeTurnStartedAt ?? null,
    lastTurnEndedAt: row.lastTurnEndedAt ?? null,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
    _count: { messages: row.messageCount },
    preview:
      row.listPreview
        ? finalizePlainPreview(row.listPreview, row.listPreviewRole)
        : row.latestMessageExtract != null
          ? finalizePlainPreview(row.latestMessageExtract, row.latestMessageRole)
          : extractMessagePreview(
              boundSerializedMessageContent(row.latestMessageContent),
              row.latestMessageRole,
            ),
    summary: row.summary ?? null,
  };
  // Only the owning host can distinguish a pre-boot interruption from a live
  // turn. Keep the generation so existing ended/clear patches revoke it without
  // another query; a normal read acknowledgement must not revoke this evidence.
  base.interruptedTurnStartedAt = getHostInterruptedTurnStartedAt(row.source, base, row.id);
  // Being continued automatically after restart: shown as waiting, not as an error.
  if (getHostAutoContinuePending(row.source, base, row.id)) base.autoContinuePending = true;
  const taskMove = readTaskMoveStateSafely(row.id);
  if (taskMove) base.taskMove = taskMove;
  if (row.source === 'plugin-page') return base;
  return { ...base, ...projectSessionRuntimeFields({ ...base, scheduledModelBaseline: row.scheduledModelBaseline, pendingModelChoice: row.pendingModelChoice }) };
}

function importedReplyText(content: unknown): unknown {
  if (!Array.isArray(content) || !content.length) return content;
  const texts: string[] = [];
  for (const block of content) {
    const record = block && typeof block === 'object' ? (block as { type?: unknown; text?: unknown }) : null;
    if (record?.type !== 'text' || typeof record.text !== 'string') return content;
    texts.push(record.text);
  }
  return texts.join('');
}

export function messageToCamel(row: MessageRow): Message {
  let content: unknown = row.content;
  try {
    content = JSON.parse(row.content);
  } catch {
    // 容错：极端情况下 content 可能不是合法 JSON（例如旧手工写入），保留原字符串
    content = row.content;
  }
  // Replies imported from the cloud room (`cloud-history:`, companion-cloud/mirror.ts) were once
  // stored as text blocks; every reader expects a reply as a plain string, so they read as one.
  if (row.role === 'assistant' && row.clientId?.startsWith('cloud-history:')) {
    content = importedReplyText(content);
  }
  if (row.role === 'assistant' && typeof content === 'string') {
    content = stripInternalWebCitations(content);
  }
  // agent_meta 列存的是 JSON.stringify 后的字符串，老消息为 NULL。
  // 解析失败时返回 null 而非抛——容错保证历史消息能正常加载。
  let agentMeta: AgentMeta | null = null;
  if (row.agentMeta !== null && row.agentMeta !== undefined) {
    try {
      agentMeta = JSON.parse(row.agentMeta) as AgentMeta;
    } catch {
      agentMeta = null;
    }
  }
  const rebuild = (agentMeta as (AgentMeta & { contextRebuild?: unknown }) | null)?.contextRebuild;
  if (rebuild) {
    const contextRebuild = projectHandoffPreview(rebuild);
    if (contextRebuild !== rebuild) agentMeta = { ...agentMeta, contextRebuild } as AgentMeta;
  }
  return {
    id: row.id,
    clientId: row.clientId,
    sessionId: row.sessionId,
    role: row.role as MessageRole,
    content: row.role === 'agent_switch'
      ? projectHandoffPreview(content)
      : projectMcpAppHistory(content, agentMeta?.mcpApp === true),
    toolUseId: row.toolUseId,
    agentMeta,
    agentKind: (row.agentKind as 'cc' | 'codex' | 'pi' | null) ?? null,
    createdAt: new Date(row.createdAt).toISOString(),
  };
}

/**
 * 规范化 remoteHostId 边界值：只有 trim 后非空的字符串才算有效 remote host，
 * 其余(undefined / null / 空串 / 纯空白)一律落 null。
 *
 * 为什么放在 main 边界层：renderer 正常路径已 trim，但 IPC 是信任边界——后续脚本、
 * 测试或新入口可能传入 `''`。若空串原样入库，renderer grouping 用
 * `s.remoteHostId ? 'remote' : 'local'` 仍会把它当本地，但 maker send 等路径却拿着
 * 一个"看似 remote 实则空"的值，行为不一致。统一在此收敛成 null，单一真相。
 */
export function normalizeRemoteHostId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Session create 入口字段映射。生成 timestamps + 默认值由调用方保证必填。 */
export function sessionCreateToRow(
  id: string,
  body:
    | {
        id?: string;
        title?: string;
        workingDir?: string;
        projectDir?: string | null;
        workspaceKind?: WorkspaceKind;
        model?: string;
        effort?: string;
        permissionMode?: string;
        fastMode?: boolean | 'ultrafast';
        planModeEnabled?: boolean;
        agentKind?: AgentKind | 'acp';
        orcaRole?: OrcaRole | null;
        parentSessionId?: string | null;
        forkedAtMessageId?: string | null;
        extraDirs?: string[];
        writableDirs?: string[];
        /** Remote codex (P2): 远端 SSH host alias; null/undefined = 本地。 */
        remoteHostId?: string | null;
        /** Agent 在同账号另一台电脑上运行时那台电脑的 deviceId; null/undefined = Agent 在本机。 */
        agentDeviceId?: string | null;
        /** 仅运行设备上的协同远端 Worker 入口写入(见 shared/orcaRemoteWorker.ts)。 */
        orcaRemoteLead?: OrcaRemoteLead | null;
        /** 仅 send_to_session（create 模式）入口写入（见 shared/sessionOrigin.ts）。 */
        createdBySession?: SessionCreatedBy | null;
        /**
         * per-session 来源(供应商)显式选择,落盘 sessions.provider_id(与 update 同列)。
         * null/undefined = 不显式选,跟随该 agent 的原生默认路由(no-break)。草稿态首次
         * create 由 renderer 透传用户在草稿里选定的来源,使新会话首个请求就走对供应商。
         */
        providerId?: string | null;
        /** Main-owned purposes only; the renderer create IPC validates which values it accepts. */
        source?: 'bot' | 'cindy-make' | 'cindy-make-merge';
      }
    | undefined,
  now: number,
): SessionInsert {
  return {
    id,
    title:
      typeof body?.title === 'string' && body.title.trim().length > 0
        ? body.title.trim()
        : DEFAULT_DRAFT_SESSION_TITLE,
    titleSource: 'default',
    workingDir: normalizeWorkingDirForStorage(body?.workingDir),
    projectDir: normalizeWorkingDirForStorage(body?.projectDir),
    workspaceKind: body?.workspaceKind ?? 'project',
    model: body?.model ?? 'claude-sonnet-4-6',
    effort: (body?.effort as SessionInsert['effort']) ?? 'high',
    permissionMode: (body?.permissionMode as SessionInsert['permissionMode']) ?? 'ask',
    status: 'active',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    // 新建 session 默认 Fast Mode OFF；调用方显式传 true 时才打开。
    fastMode: (body?.fastMode ?? false),
    // 计划模式默认 OFF；草稿里开了计划模式的会话显式传 true。
    planModeEnabled: !!body?.planModeEnabled,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: null,
    agentKind: body?.agentKind ?? 'cc',
    orcaRole: body?.orcaRole ?? null,
    parentSessionId: body?.parentSessionId ?? null,
    forkedAtMessageId: body?.forkedAtMessageId ?? null,
    worktreePath: null,
    extraDirs: safeStringify(body?.extraDirs ?? []),
    writableDirs: safeStringify(body?.writableDirs ?? []),
    remoteHostId: normalizeRemoteHostId(body?.remoteHostId),
    // Agent 运行在另一台电脑时与 SSH 远端互斥：两者同时给出时以 SSH 远端为准、不记录设备。
    agentDeviceId: normalizeRemoteHostId(body?.remoteHostId) ? null : normalizeRemoteHostId(body?.agentDeviceId),
    orcaRemoteLead: body?.orcaRemoteLead ? serializeOrcaRemoteLead(body.orcaRemoteLead) : null,
    createdBySession: body?.createdBySession ? serializeSessionCreatedBy(body.createdBySession) : null,
    // 显式来源:trim 后非空才入库,其余(undefined / null / 空串 / 纯空白)一律落 null,
    // 与 session-provider-store 的 null 语义对齐(null → 回落默认路由,字节级不变)。
    providerId:
      typeof body?.providerId === 'string' && body.providerId.trim().length > 0
        ? body.providerId.trim()
        : null,
    source: body?.source ?? 'desktop',
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Session patch 入口字段映射。
 * - 仅写入显式提供的字段（undefined 跳过）
 * - 时间字段 ISO ↔ unix ms
 * - `updatedAt` 总是刷新为当前时间
 */
export function sessionPatchToRow(
  patch: {
    title?: string;
    titleSource?: 'default' | 'auto' | 'user' | null;
    workingDir?: string;
    projectDir?: string | null;
    workspaceKind?: WorkspaceKind;
    model?: string;
    effort?: string | null;
    permissionMode?: string;
    providerId?: string | null;
    fastMode?: boolean | 'ultrafast';
    planModeEnabled?: boolean;
    sdkSessionId?: string | null;
    totalTokenUsage?: number;
    totalCostUsd?: number;
    contextTokens?: number;
    contextWindow?: number;
    clearedAt?: string | null;
    pinnedAt?: string | null;
    notificationsMuted?: boolean;
    snoozedUntil?: string | null;
    /** Inbox Done on a task that stays open: the host stamps its own time. */
    inboxHandled?: string | null;
    status?: SessionStatus;
    orcaRole?: OrcaRole | null;
    extraDirs?: string[];
    writableDirs?: string[];
  },
  opts?: { bumpUpdatedAt?: boolean; allowEmptyEffort?: boolean; archivedAt?: number | null },
): Partial<SessionInsert> {
  const out: Partial<SessionInsert> = {};
  if (patch.title !== undefined) out.title = patch.title;
  if (patch.titleSource !== undefined) out.titleSource = patch.titleSource;
  if (patch.workingDir !== undefined)
    out.workingDir = normalizeWorkingDirForStorage(patch.workingDir);
  if (patch.workspaceKind !== undefined) out.workspaceKind = patch.workspaceKind;
  // Move controls explicitly set workspaceKind; an execution-only cwd update
  // (e.g. attaching a worktree) must preserve the chosen project.
  if (patch.projectDir !== undefined) {
    out.projectDir = normalizeWorkingDirForStorage(patch.projectDir);
  } else if (patch.workspaceKind === 'dialogue' || (patch.workspaceKind === 'project' && patch.workingDir !== undefined)) {
    out.projectDir = null;
  }
  if (patch.model !== undefined) out.model = patch.model;
  const persistableEffort = opts?.allowEmptyEffort && patch.effort === ''
    ? ('' as SessionInsert['effort'])
    : persistableSessionEffort(patch.effort);
  if (persistableEffort !== undefined) out.effort = persistableEffort;
  if (patch.permissionMode !== undefined)
    out.permissionMode = patch.permissionMode as SessionInsert['permissionMode'];
  if (patch.providerId !== undefined) out.providerId = patch.providerId;
  if (patch.fastMode !== undefined) out.fastMode = (patch.fastMode ?? false);
  if (patch.planModeEnabled !== undefined) out.planModeEnabled = !!patch.planModeEnabled;
  if (patch.sdkSessionId !== undefined) out.sdkSessionId = patch.sdkSessionId;
  if (patch.totalTokenUsage !== undefined) out.totalTokenUsage = patch.totalTokenUsage;
  if (patch.totalCostUsd !== undefined) out.totalCostUsd = patch.totalCostUsd;
  if (patch.contextTokens !== undefined) out.contextTokens = patch.contextTokens;
  if (patch.contextWindow !== undefined) out.contextWindow = patch.contextWindow;
  if (patch.clearedAt !== undefined) out.clearedAt = isoToMs(patch.clearedAt);
  if (patch.pinnedAt !== undefined) out.pinnedAt = isoToMs(patch.pinnedAt);
  if (patch.snoozedUntil !== undefined) {
    out.snoozedUntil = isoToMs(patch.snoozedUntil);
    out.snoozedAt = patch.snoozedUntil === null ? null : Date.now();
  }
  if (patch.notificationsMuted !== undefined) out.notificationsMuted = !!patch.notificationsMuted;
  if (patch.inboxHandled !== undefined) out.inboxHandledAt = Date.now();
  if (patch.status !== undefined) {
    out.status = patch.status;
    out.snoozedUntil = null;
    out.snoozedAt = null;
    out.archivedAt = patch.status === 'archived'
      ? (opts?.archivedAt !== undefined ? opts.archivedAt : Date.now())
      : null;
  }
  if (patch.orcaRole !== undefined) out.orcaRole = patch.orcaRole;
  if (patch.extraDirs !== undefined) out.extraDirs = safeStringify(patch.extraDirs);
  if (patch.writableDirs !== undefined) out.writableDirs = safeStringify(patch.writableDirs);
  if (opts?.bumpUpdatedAt !== false) out.updatedAt = Date.now();
  return out;
}

/**
 * 序列化 messages.agent_meta：省略事件准备阶段每轮附带的默认 false 标记
 * （`botPrivateReply: false`、`botTaskCoordination: false`），空对象收敛为 NULL。
 * 实时事件流仍保留显式 false 供渲染层与提醒覆盖上一轮状态；持久层所有查询与历史
 * 加载对缺省与 false 语义一致，不省略 `samplingAttemptPending: false` 或
 * `turnCompleted: false` 这类显式终态覆盖字段。
 */
export function serializePersistedAgentMeta(
  agentMeta: AgentMeta | Record<string, unknown> | null | undefined,
): string | null {
  if (agentMeta === undefined || agentMeta === null) return null;
  if (typeof agentMeta !== 'object' || Array.isArray(agentMeta)) {
    return safeStringify(agentMeta);
  }
  const source = agentMeta as Record<string, unknown>;
  if (source.botPrivateReply !== false && source.botTaskCoordination !== false) {
    const serialized = safeStringify(source);
    return serialized === '{}' ? null : serialized;
  }
  const compact: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if ((key === 'botPrivateReply' || key === 'botTaskCoordination') && value === false) {
      continue;
    }
    compact[key] = value;
  }
  const serialized = safeStringify(compact);
  return serialized === '{}' ? null : serialized;
}

/** Message create 入口字段映射。content / agentMeta 序列化为 JSON 字符串。 */
export function messageCreateToRow(
  id: string,
  sessionId: string,
  body: {
    clientId: string;
    role: MessageRole;
    content: unknown;
    toolUseId?: string;
    agentMeta?: AgentMeta | null;
    agentKind?: 'cc' | 'codex' | 'pi' | 'acp' | null;
    createdAt?: number;
  },
  now: number,
): MessageInsert {
  return {
    id,
    clientId: body.clientId,
    sessionId,
    role: body.role as MessageInsert['role'],
    content: safeStringify(body.content),
    toolUseId: body.toolUseId ?? null,
    agentMeta: serializePersistedAgentMeta(body.agentMeta),
    agentKind: body.agentKind ?? null,
    createdAt: body.createdAt ?? now,
  };
}

function msToIso(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined) return null;
  return new Date(ms).toISOString();
}

/**
 * 用量历史榜单的最小行映射。
 *
 * 与 sessionToCamel 分开，避免全量 usageHistory 查询把 workingDir、SDK
 * 标识、远程主机等只属于会话管理的字段泄露到 Renderer。
 */
export function sessionUsageToCamel(row: SessionUsageRow): UsageHistorySession {
  return {
    id: row.id,
    title: row.title,
    model: row.model,
    providerId: row.providerId,
    totalTokenUsage: row.totalTokenUsage,
    contextTokens: row.contextTokens,
    contextWindow: row.contextWindow,
    userSendAt: msToIso(row.userSendAt),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

function isoToMs(iso: string | null): number | null {
  if (iso === null || iso === undefined) return null;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : null;
}

export function safeStringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify(String(value));
  }
}

/**
 * 把 JSON 字符串解析成 string[];失败/格式不对返回空数组。
 * 用于 sessions.extra_dirs 这类 TEXT JSON 列的反序列化兜底。
 */
export function safeParseStringArray(raw: string | null | undefined): string[] {
  if (raw == null || raw === '') return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
      return parsed;
    }
    return [];
  } catch {
    return [];
  }
}

function normalizeWorkspaceKind(raw: unknown): WorkspaceKind {
  return raw === 'dialogue' ? 'dialogue' : 'project';
}

// =============================================================================
// scheduler 模块 mapper (Phase 2)
// -----------------------------------------------------------------------------
// 与 sessions/messages mapper 风格一致：DB row 是 snake_case + unix ms；
// 出口对象是 camelCase + unix ms（**不转 ISO**——Schedule 类型本身就用 number ms，
// 与 IPC 边界由 mapper 转 ISO 的旧约定刻意不一致；scheduler 引擎内部就是 ms 算的）。
//
// 关键约束（Phase 2 plan 硬规则）：
//   1. `Schedule.notify` 在内存里是嵌套对象 `{ desktop, feishu, wecomGroup? }`，
//      DB 端拆成三列；mapper 出口合成回对象，入口拆成对应列。
//   2. patch mapper（`schedulePatchToRow`）必须区分：
//        - key 不存在 → SQL 不更新该列
//        - key 存在但值是 undefined → 显式写 NULL
//      这是 Scheduler 引擎语义（参见 Phase 1 changelog L1173）：`patch.nextFireAt`
//      未传 vs 传 undefined，意义不同。Drizzle 把 undefined 当作"忽略"，所以遇到
//      "值是 undefined" 的可空字段必须显式写 null。
//   3. mapper 不做任何业务逻辑（不重算 nextFireAt、不调 cron 引擎）。
// =============================================================================

/** 内部小工具：判断对象自身是否真的有这个 key（而不是值为 undefined）。 */
function hasKey<T extends object>(obj: T, key: keyof T): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function parseResidentConfig(raw: string | null): ScheduleResidentConfig | null {
  if (!raw) return null;
  try {
    // 与 parseScriptConfig 同思路：只做结构归一，白名单/范围是引擎写入侧职责
    const normalized = normalizeScheduleResidentConfig(JSON.parse(raw));
    return normalized ?? null;
  } catch {
    // 损坏的配置按「全部默认」处理，不让一行脏数据拖死整张列表
    return null;
  }
}

function parseScriptConfig(raw: string | null): ScriptExecutionConfig | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (typeof value.command !== 'string' || !value.command.trim()) return undefined;
    // 只做结构校验(string 数组),不做能力白名单过滤:白名单是引擎写入侧
    // (normalizeScriptConfig)的业务职责,mapper 复制一份必然漂移——review
    // 实锤过这里漏登记 feishu.read,导致该能力落库后每次回读被静默丢弃。
    const capabilities = Array.isArray(value.capabilities)
      ? value.capabilities.filter(
          (capability): capability is ScriptCapability => typeof capability === 'string',
        )
      : [];
    const timeoutMs =
      typeof value.timeoutMs === 'number' && Number.isFinite(value.timeoutMs) && value.timeoutMs > 0
        ? Math.floor(value.timeoutMs)
        : undefined;
    return { command: value.command, capabilities, ...(timeoutMs ? { timeoutMs } : {}) };
  } catch {
    return undefined;
  }
}

const PRE_RUN_HOOK_STATUSES = new Set(['passed', 'skipped', 'failed', 'timed_out', 'aborted']);
const PRE_RUN_HOOK_DECISIONS = new Set(['run', 'skip', 'block']);

/** 本文件只做 type-only import,取值表在此重复声明;未知值按最严格的 block 读。 */
function isPreRunPluginFailureAction(value: string | null): value is PreRunPluginFailureAction {
  return value === 'allow' || value === 'skip' || value === 'block';
}

/** 兼容损坏/手工写入的 JSON：非法结果不应让整个运行历史加载失败。 */
function parsePreRunHookResult(raw: string | null): PreRunHookRunResult | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (!PRE_RUN_HOOK_STATUSES.has(String(value.status))) return undefined;
    if (!PRE_RUN_HOOK_DECISIONS.has(String(value.decision))) return undefined;
    if (value.exitCode !== null && typeof value.exitCode !== 'number') return undefined;
    if (typeof value.durationMs !== 'number' || !Number.isFinite(value.durationMs))
      return undefined;
    if (typeof value.stdout !== 'string' || typeof value.stderr !== 'string') return undefined;
    if (
      typeof value.stdoutTruncated !== 'boolean' ||
      typeof value.stderrTruncated !== 'boolean' ||
      typeof value.timedOut !== 'boolean' ||
      typeof value.aborted !== 'boolean'
    ) {
      return undefined;
    }
    if (value.spawnError !== undefined && typeof value.spawnError !== 'string') return undefined;
    if (value.error !== undefined && typeof value.error !== 'string') return undefined;
    return value as unknown as PreRunHookRunResult;
  } catch {
    return undefined;
  }
}

/**
 * 更新版本写入的预设本机可能不认识：原样保留，不当作 GitHub，否则下次同步会覆盖服务器上的格式。
 */
function parseWebhookSource(value: unknown): Pick<ScheduleWebhookTrigger, 'source'> {
  if (value === undefined) return {};
  try {
    return { source: normalizeScheduleWebhookSource(value) };
  } catch {
    const preset = (value as { preset?: unknown } | null)?.preset;
    return typeof preset === 'string' && preset ? { source: value as ScheduleWebhookSource } : {};
  }
}

function parsePrTrigger(raw: string): Schedule['prTrigger'] {
  try {
    const value = JSON.parse(raw);
    return value === null ? null : normalizePrTrigger(value);
  } catch {
    // A damaged or unknown explicit rule never falls back to matching a shell command.
    return null;
  }
}

function parseGroupDelivery(raw: string | null): ScheduleGroupDelivery | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const groupId = typeof value.groupId === 'string' ? value.groupId.trim() : '';
    const sender = value.sender === 'assistant' || value.sender === 'bot' ? value.sender : null;
    if (!groupId || !sender) return undefined;
    const botId = sender === 'bot' && typeof value.botId === 'string' ? value.botId.trim() : undefined;
    if (sender === 'bot' && !botId) return undefined;
    const threadRootId = typeof value.threadRootId === 'string' && value.threadRootId.trim() ? value.threadRootId.trim() : undefined;
    const groupName = typeof value.groupName === 'string' && value.groupName.trim() ? value.groupName.trim().slice(0, 128) : undefined;
    return {
      groupId,
      ...(threadRootId ? { threadRootId } : {}),
      sender,
      ...(botId ? { botId } : {}),
      ...(groupName ? { groupName } : {}),
    };
  } catch {
    return undefined;
  }
}

function parseWebhookTrigger(raw: string | null): ScheduleWebhookTrigger | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (typeof value.endpointId !== 'string' || !value.endpointId) return undefined;
    const events = Array.isArray(value.events)
      ? value.events.filter((event): event is string => typeof event === 'string')
      : [];
    const maxRuns = typeof value.maxRuns === 'number' && Number.isInteger(value.maxRuns) && value.maxRuns >= 1
      ? value.maxRuns
      : undefined;
    return {
      endpointId: value.endpointId,
      ...(events.length ? { events } : {}),
      ...parseWebhookSource(value.source),
      ...(maxRuns !== undefined ? { maxRuns } : {}),
    };
  } catch {
    return undefined;
  }
}

function serializeScriptConfig(config: ScriptExecutionConfig | undefined): string | null {
  return config ? JSON.stringify(config) : null;
}

/** Schedule 行 → 内存对象。`notify` 由两列合成。 */
export function scheduleToCamel(row: ScheduleRow): Schedule {
  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    jobType: row.jobType,
    jobConfig: row.jobConfig ?? undefined,
    executionMode: row.executionMode === 'script' ? 'script' : 'agent',
    scriptConfig: parseScriptConfig(row.scriptConfig),
    lifecycle: row.lifecycle === 'resident' ? 'resident' : 'oneshot',
    residentConfig: parseResidentConfig(row.residentConfig),
    ...(row.prTrigger ? { prTrigger: parsePrTrigger(row.prTrigger) } : {}),
    webhookTrigger: parseWebhookTrigger(row.webhookTrigger),
    source: row.source === 'project' ? 'project' : row.source === 'bot' ? 'bot' : 'user',
    projectConfigId: row.projectConfigId ?? undefined,
    kind: row.kind,
    cronExpr: row.cronExpr,
    timezone: row.timezone,
    recurring: !!row.recurring,
    manual: !!row.manual,
    intervalMs: row.intervalMs ?? undefined,
    agentKind: row.agentKind as SchedulerAgentKind,
    modelAgentKind: row.modelAgentKind ?? undefined,
    modelAgentDeviceId: row.modelAgentDeviceId ?? undefined,
    model: row.model ?? undefined,
    providerId: row.providerId ?? undefined,
    agentDeviceId: row.agentDeviceId ?? undefined,
    effort: row.effort ?? undefined,
    modelGroup: row.modelGroup ?? undefined,
    fastMode: (row.fastMode ?? false),
    workspaceKind: normalizeWorkspaceKind(row.workspaceKind),
    inheritedProjectDir: row.inheritedProjectDir ?? undefined,
    workingDir: row.workingDir ?? undefined,
    useWorktree: !!row.useWorktree,
    targetSessionId: row.targetSessionId ?? undefined,
    persistentSession: !!row.persistentSession,
    silentWhenIdle: !!row.silentWhenIdle,
    // preRunHook 与 notify 同模式:DB 拆列,内存合成嵌套对象。command 为空即未启用。
    preRunHook: row.preRunHookCommand
      ? {
          command: row.preRunHookCommand,
          timeoutMs: row.preRunHookTimeoutMs ?? undefined,
        }
      : undefined,
    primaryHostKey: row.primaryHostKey ?? undefined,
    preRunPlugin: row.preRunPluginId
      ? {
          pluginId: row.preRunPluginId,
          onFailure: isPreRunPluginFailureAction(row.preRunPluginOnFailure) ? row.preRunPluginOnFailure : 'block',
        }
      : undefined,
    groupDelivery: parseGroupDelivery(row.groupDelivery),
    notify: {
      desktop: !!row.notifyDesktop,
      feishu: !!row.notifyFeishu,
      ...(row.notifyWecomGroup ? { wecomGroup: true } : {}),
    },
    status: row.status as ScheduleStatus,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    scheduleRevision: row.scheduleRevision,
    lastFiredAt: row.lastFiredAt ?? undefined,
    lastFinishedAt: row.lastFinishedAt ?? undefined,
    nextFireAt: row.nextFireAt ?? undefined,
    expireAt: row.expireAt ?? undefined,
  };
}

/** Schedule 全字段 insert（用于 storage.insert）。`notify` 拆成两列。 */
export function scheduleCreateToRow(s: Schedule): ScheduleInsert {
  return {
    id: s.id,
    name: s.name,
    prompt: s.prompt,
    jobType: s.jobType ?? 'prompt',
    jobConfig: s.jobConfig ?? null,
    executionMode: s.executionMode ?? 'agent',
    scriptConfig: serializeScriptConfig(s.scriptConfig),
    lifecycle: s.lifecycle ?? 'oneshot',
    residentConfig: s.residentConfig ? JSON.stringify(s.residentConfig) : null,
    prTrigger: s.prTrigger === undefined ? null : JSON.stringify(s.prTrigger),
    webhookTrigger: s.webhookTrigger ? JSON.stringify(s.webhookTrigger) : null,
    source: s.source ?? 'user',
    projectConfigId: s.projectConfigId ?? null,
    kind: s.kind,
    cronExpr: s.cronExpr,
    timezone: s.timezone,
    recurring: s.recurring,
    manual: s.manual,
    intervalMs: s.intervalMs ?? null,
    agentKind: s.agentKind,
    modelAgentKind: s.modelAgentKind ?? null,
    modelAgentDeviceId: s.modelAgentDeviceId ?? null,
    model: s.model ?? null,
    providerId: s.providerId ?? null,
    agentDeviceId: s.agentDeviceId ?? null,
    effort: (s.effort as ScheduleInsert['effort']) ?? null,
    modelGroup: s.modelGroup ?? null,
    fastMode: (s.fastMode ?? false),
    workspaceKind: s.workspaceKind ?? 'project',
    inheritedProjectDir: s.inheritedProjectDir ?? null,
    workingDir: s.workingDir ?? null,
    useWorktree: s.useWorktree,
    targetSessionId: s.targetSessionId ?? null,
    persistentSession: !!s.persistentSession,
    silentWhenIdle: !!s.silentWhenIdle,
    preRunHookCommand: s.preRunHook?.command ?? null,
    preRunHookTimeoutMs: s.preRunHook?.timeoutMs ?? null,
    primaryHostKey: s.primaryHostKey ?? null,
    preRunPluginId: s.preRunPlugin?.pluginId ?? null,
    preRunPluginOnFailure: s.preRunPlugin?.onFailure ?? null,
    groupDelivery: s.groupDelivery ? JSON.stringify(s.groupDelivery) : null,
    notifyDesktop: s.notify.desktop,
    notifyFeishu: s.notify.feishu,
    notifyWecomGroup: s.notify.wecomGroup === true,
    status: s.status,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    lastFiredAt: s.lastFiredAt ?? null,
    lastFinishedAt: s.lastFinishedAt ?? null,
    nextFireAt: s.nextFireAt ?? null,
    expireAt: s.expireAt ?? null,
  };
}

/**
 * Schedule patch → 部分行字段。
 *
 * 行为契约：
 *   - 调用方传入的 `patch` 里 **没有** 这个 key → 不进结果（drizzle 跳过）
 *   - 调用方传入了这个 key 但值是 `undefined` → 出口 `null`（写 NULL）
 *   - 调用方传入 `null` → 出口 `null`
 *   - 其它值原样透传
 *
 * `notify` 是嵌套对象，patch 里只要出现就视为整体替换（拆成两列写入）。
 */
export function schedulePatchToRow(patch: Partial<Schedule>): Partial<ScheduleInsert> {
  const out: Partial<ScheduleInsert> = {};
  if (hasKey(patch, 'name')) out.name = patch.name as string;
  if (hasKey(patch, 'prompt')) out.prompt = patch.prompt as string;
  if (hasKey(patch, 'jobType')) out.jobType = patch.jobType ?? 'prompt';
  if (hasKey(patch, 'jobConfig')) out.jobConfig = patch.jobConfig ?? null;
  if (hasKey(patch, 'executionMode')) out.executionMode = patch.executionMode ?? 'agent';
  if (hasKey(patch, 'scriptConfig')) out.scriptConfig = serializeScriptConfig(patch.scriptConfig);
  if (hasKey(patch, 'lifecycle')) out.lifecycle = patch.lifecycle ?? 'oneshot';
  if (hasKey(patch, 'residentConfig')) {
    out.residentConfig = patch.residentConfig ? JSON.stringify(patch.residentConfig) : null;
  }
  if (hasKey(patch, 'prTrigger')) out.prTrigger = patch.prTrigger === undefined ? null : JSON.stringify(patch.prTrigger);
  if (hasKey(patch, 'webhookTrigger')) out.webhookTrigger = patch.webhookTrigger ? JSON.stringify(patch.webhookTrigger) : null;
  if (hasKey(patch, 'source')) out.source = patch.source ?? 'user';
  if (hasKey(patch, 'projectConfigId')) out.projectConfigId = patch.projectConfigId ?? null;
  if (hasKey(patch, 'kind')) out.kind = patch.kind as ScheduleInsert['kind'];
  if (hasKey(patch, 'cronExpr')) out.cronExpr = patch.cronExpr as string;
  if (hasKey(patch, 'timezone')) out.timezone = patch.timezone as string;
  if (hasKey(patch, 'recurring')) out.recurring = patch.recurring as boolean;
  if (hasKey(patch, 'manual')) out.manual = patch.manual as boolean;
  // intervalMs：undefined → null（清空，回退到 cron 槽位语义）；数字原样写
  if (hasKey(patch, 'intervalMs')) out.intervalMs = patch.intervalMs ?? null;
  if (hasKey(patch, 'agentKind')) out.agentKind = patch.agentKind as ScheduleInsert['agentKind'];
  if (hasKey(patch, 'modelAgentKind')) out.modelAgentKind = patch.modelAgentKind ?? null;
  if (hasKey(patch, 'modelAgentDeviceId')) out.modelAgentDeviceId = patch.modelAgentDeviceId ?? null;
  if (hasKey(patch, 'model')) out.model = patch.model ?? null;
  if (hasKey(patch, 'providerId')) out.providerId = patch.providerId ?? null;
  if (hasKey(patch, 'agentDeviceId')) out.agentDeviceId = patch.agentDeviceId ?? null;
  if (hasKey(patch, 'effort')) out.effort = (patch.effort as ScheduleInsert['effort']) ?? null;
  if (hasKey(patch, 'modelGroup')) out.modelGroup = patch.modelGroup ?? null;
  if (hasKey(patch, 'fastMode')) out.fastMode = (patch.fastMode ?? false);
  if (hasKey(patch, 'workspaceKind')) out.workspaceKind = patch.workspaceKind ?? 'project';
  if (hasKey(patch, 'inheritedProjectDir')) out.inheritedProjectDir = patch.inheritedProjectDir ?? null;
  if (hasKey(patch, 'workingDir')) out.workingDir = patch.workingDir ?? null;
  if (hasKey(patch, 'useWorktree')) out.useWorktree = patch.useWorktree as boolean;
  if (hasKey(patch, 'targetSessionId')) out.targetSessionId = patch.targetSessionId ?? null;
  if (hasKey(patch, 'persistentSession')) out.persistentSession = !!patch.persistentSession;
  if (hasKey(patch, 'silentWhenIdle')) out.silentWhenIdle = !!patch.silentWhenIdle;
  if (hasKey(patch, 'preRunHook')) {
    // 嵌套对象整体替换(同 notify):出现即两列同写;undefined = 关闭 hook,双列清 NULL
    out.preRunHookCommand = patch.preRunHook?.command ?? null;
    out.preRunHookTimeoutMs = patch.preRunHook?.timeoutMs ?? null;
  }
  if (hasKey(patch, 'preRunPlugin')) {
    out.preRunPluginId = patch.preRunPlugin?.pluginId ?? null;
    out.preRunPluginOnFailure = patch.preRunPlugin?.onFailure ?? null;
  }
  if (hasKey(patch, 'groupDelivery')) {
    out.groupDelivery = patch.groupDelivery ? JSON.stringify(patch.groupDelivery) : null;
  }
  if (hasKey(patch, 'notify')) {
    const n = patch.notify;
    if (n == null) {
      out.notifyDesktop = false;
      out.notifyFeishu = false;
      out.notifyWecomGroup = false;
    } else {
      // 兼容不知道新通知渠道的旧客户端：对象内只更新实际出现的 key。
      if (hasKey(n, 'desktop')) out.notifyDesktop = !!n.desktop;
      if (hasKey(n, 'feishu')) out.notifyFeishu = !!n.feishu;
      if (hasKey(n, 'wecomGroup')) out.notifyWecomGroup = !!n.wecomGroup;
    }
  }
  if (hasKey(patch, 'status')) out.status = patch.status as ScheduleStatus;
  if (hasKey(patch, 'createdAt')) out.createdAt = patch.createdAt as number;
  if (hasKey(patch, 'updatedAt')) out.updatedAt = patch.updatedAt as number;
  // 三个可空时间戳：undefined 也要写成 null（业务语义"清空 nextFireAt"）
  if (hasKey(patch, 'lastFiredAt')) out.lastFiredAt = patch.lastFiredAt ?? null;
  if (hasKey(patch, 'lastFinishedAt')) out.lastFinishedAt = patch.lastFinishedAt ?? null;
  if (hasKey(patch, 'nextFireAt')) out.nextFireAt = patch.nextFireAt ?? null;
  if (hasKey(patch, 'expireAt')) out.expireAt = patch.expireAt ?? null;
  return out;
}

export interface ProjectAutomationConsent {
  workingDir: string;
  consentedAt: number;
  configHash: string;
}

export function projectAutomationConsentToCamel(
  row: ProjectAutomationConsentRow,
): ProjectAutomationConsent {
  return {
    workingDir: row.workingDir,
    consentedAt: row.consentedAt,
    configHash: row.configHash,
  };
}

export function projectAutomationConsentToRow(
  consent: ProjectAutomationConsent,
): ProjectAutomationConsentInsert {
  return {
    workingDir: consent.workingDir,
    consentedAt: consent.consentedAt,
    configHash: consent.configHash,
  };
}

/** ScheduleRun 行 → 内存对象。 */
export function scheduleRunToCamel(row: ScheduleRunRow): ScheduleRun {
  const legacyCost = row.costUsd > 0 ? legacyUsdMoney(row.costUsd) : undefined;
  const currentCost =
    row.costCurrency && row.costAmount > 0
      ? normalizeRegionalMoney({
          amount: row.costAmount,
          currency: row.costCurrency,
          approximate: row.costIsApproximate,
          kind: 'actual-cost',
        })
      : undefined;
  const costMoney =
    legacyCost && currentCost
      ? legacyCost.currency === currentCost.currency
        ? addRegionalMoney([legacyCost, currentCost])
        : currentCost
      : (currentCost ?? legacyCost ?? zeroUsageMoney());
  const legacyEstimate =
    row.estimatedValueUsd > 0
      ? usdMoney(row.estimatedValueUsd, 'value-estimate', 'legacy-usd')
      : undefined;
  const currentEstimate =
    row.costCurrency && row.estimatedValueAmount > 0
      ? normalizeRegionalMoney({
          amount: row.estimatedValueAmount,
          currency: row.costCurrency,
          approximate: true,
          kind: 'value-estimate',
          estimateReasons: ['subscription-value'],
        })
      : undefined;
  const estimateAmounts = [
    ...(currentEstimate ? [currentEstimate] : []),
    ...(legacyEstimate ? [legacyEstimate] : []),
    ...(row.otherEstimatedValueAmount > 0 && row.costCurrency ? [{
      ...asValueEstimateMoney(legacyUsdMoney(row.otherEstimatedValueAmount)),
      currency: row.costCurrency === 'USD' ? 'CNY' as const : 'USD' as const,
    }] : []),
  ];
  const estimatedValueMoney = addCompatibleRegionalMoney(estimateAmounts, currentEstimate?.currency)
    ?? zeroUsageMoney('value-estimate');
  return {
    id: row.id,
    scheduleId: row.scheduleId,
    sessionId: row.sessionId ?? undefined,
    firedAt: row.firedAt,
    finishedAt: row.finishedAt ?? undefined,
    status: row.status as RunStatus,
    errorMsg: row.errorMsg ?? undefined,
    costUsd: row.costUsd,
    estimatedValueUsd: row.estimatedValueUsd,
    costMoney,
    estimatedValueMoney,
    ...mixedEstimateAmounts(estimateAmounts),
    costAttribution: row.costAttribution,
    resultText: row.resultText ?? undefined,
    preRunHookResult: parsePreRunHookResult(row.preRunHookResult),
    triggerSource: row.triggerSource === 'webhook' || row.triggerSource === 'pr-status' || row.triggerSource === 'pr-check' ? row.triggerSource : undefined,
    readAt: row.readAt ?? undefined,
    heartbeatAt: row.heartbeatAt ?? undefined,
  };
}

/** ScheduleRun 全字段 insert。 */
export function scheduleRunCreateToRow(r: ScheduleRun): ScheduleRunInsert {
  return {
    id: r.id,
    scheduleId: r.scheduleId,
    sessionId: r.sessionId || null,
    firedAt: r.firedAt,
    finishedAt: r.finishedAt ?? null,
    status: r.status,
    errorMsg: r.errorMsg ?? null,
    costUsd: r.costUsd ?? 0,
    estimatedValueUsd: r.estimatedValueUsd ?? 0,
    costAmount: r.costMoney?.amount ?? 0,
    estimatedValueAmount: r.estimatedValueMoney?.amount ?? 0,
    costCurrency: r.costMoney?.currency ?? r.estimatedValueMoney?.currency ?? null,
    costIsApproximate: r.costMoney?.approximate ?? false,
    // 新写入的 run 从创建起就带 runId origin；迁移前旧行由列默认值标为 legacy。
    costAttribution: r.costAttribution ?? 'exact',
    resultText: r.resultText ?? null,
    preRunHookResult: r.preRunHookResult ? JSON.stringify(r.preRunHookResult) : null,
    triggerSource: r.triggerSource ?? null,
    mrObservation: r.mrObservation ?? null,
    readAt: r.readAt ?? null,
    heartbeatAt: r.heartbeatAt ?? null,
  };
}

/**
 * ScheduleRun patch → 部分行字段。
 * 与 schedulePatchToRow 同样的 hasOwn 语义：key 不存在 = 不更新；
 * key 存在但 undefined = 写 NULL。
 */
export function scheduleRunPatchToRow(patch: Partial<ScheduleRun>): Partial<ScheduleRunInsert> {
  const out: Partial<ScheduleRunInsert> = {};
  if (hasKey(patch, 'scheduleId')) out.scheduleId = patch.scheduleId as string;
  // 空字符串等同 null：FireResult.sessionId 是 required string，但 runner
  // 在无实际 session 时可能返回 ''；schedule_runs.session_id 是 FK，写空串会触发 FK 违反。
  if (hasKey(patch, 'sessionId')) out.sessionId = patch.sessionId || null;
  if (hasKey(patch, 'firedAt')) out.firedAt = patch.firedAt as number;
  if (hasKey(patch, 'finishedAt')) out.finishedAt = patch.finishedAt ?? null;
  if (hasKey(patch, 'status')) out.status = patch.status as ScheduleRunInsert['status'];
  if (hasKey(patch, 'errorMsg')) out.errorMsg = patch.errorMsg ?? null;
  if (hasKey(patch, 'costUsd')) out.costUsd = patch.costUsd ?? 0;
  if (hasKey(patch, 'estimatedValueUsd')) {
    out.estimatedValueUsd = patch.estimatedValueUsd ?? 0;
  }
  if (hasKey(patch, 'costMoney')) {
    out.costAmount = patch.costMoney?.amount ?? 0;
    out.costCurrency = patch.costMoney?.currency ?? null;
    out.costIsApproximate = patch.costMoney?.approximate ?? false;
  }
  if (hasKey(patch, 'estimatedValueMoney')) {
    out.estimatedValueAmount = patch.estimatedValueMoney?.amount ?? 0;
    out.costCurrency = patch.estimatedValueMoney?.currency ?? out.costCurrency ?? null;
  }
  if (hasKey(patch, 'costAttribution')) {
    out.costAttribution = patch.costAttribution ?? 'legacy';
  }
  if (hasKey(patch, 'resultText')) out.resultText = patch.resultText ?? null;
  if (hasKey(patch, 'preRunHookResult')) {
    out.preRunHookResult = patch.preRunHookResult ? JSON.stringify(patch.preRunHookResult) : null;
  }
  if (hasKey(patch, 'readAt')) out.readAt = patch.readAt ?? null;
  if (hasKey(patch, 'heartbeatAt')) out.heartbeatAt = patch.heartbeatAt ?? null;
  return out;
}
