import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { redactSensitiveTextDeep } from '@cindy/maker-shared/error-redaction';
import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { XdtHelperHistoryDeps } from './_history_types.js';
import { DEFAULT_HISTORY_ROLES, HISTORY_ROLES } from './_history_roles.js';
import { okPayload, errorPayload } from './_payload.js';
import { parseIsoMs } from './_history_time.js';
import { stringArrayParam } from './_array-param.js';
import { encodeCursor, decodeCursor } from './_history_cursor.js';
import { resolveHistoryScope } from './_history_scope.js';
import { containsManagedImageReference, HISTORY_IMAGE_VIEW_HINT } from './historyImageHint.js';

const DEFAULT_WORKDIR_WINDOW_DAYS = 180;
const DEFAULT_WORKDIR_WINDOW_MS = DEFAULT_WORKDIR_WINDOW_DAYS * 24 * 60 * 60 * 1000;

const describe = (history: XdtHelperHistoryDeps): string => [
  'sessions 元数据中的 sessionUrl 是可直接引用的任务链接；用 [任务标题](sessionUrl) 返回给用户。',
  ...(history.remote ? [
    'Cross-device read-only history reads one session_id in the form deviceId::sessionId per call.',
    'The source device must be online with an active authorized device-link.',
    'When session_ids mixes local ids with device-qualified ids, local sessions are read normally and each remote id is listed unread in unread_remote_sessions with its errorCode and message; read each remote id again on its own. Multiple remote ids without local ids are rejected together.',
  ] : ['Reads tasks on this computer only. This host does not support cross-device history queries as an initiator yet; reconnecting or updating other computers does not help.']),
  '拉取本地数据库里的原始 message 数据 (raw role + JSON.parse 后的 content + agentMeta),',
  '按 session_ids / workdir / 时间段 / agent_kind / roles 任意组合过滤。',
  '',
  '【何时调用】用户想"看某个 session 的完整聊天 / 总结某个 workdir 某段时间的对话 /',
  '帮我把昨天和 agent 的讨论整理成 memory 条目"等需要原始对话数据的场景。',
  '',
  '【必须至少满足一个主过滤】session_ids / workdir / from / to 至少传一个, 否则返',
  'INVALID_FILTER。这是为了防止误调用一次性拉全库。要"全量"语义请用游标分页串联。',
  '',
  '【workdir 模式自带 180 天默认窗口】只带 workdir(不带 session_ids / from)调用时,',
  '自动套最近 180 天的 from, 防止误触发跨年扫描。若用户明确说"全量历史/不限时间",',
  '传 include_full_history=true 解锁。响应里的 query.auto_window_days 会标明窗口是否生效。',
  '',
  '【默认只返问答类 role】不传 roles = 只返 user / assistant / ask_user / plan_review,',
  '排除 tool_use / tool_result / thinking / error 这些开发者 debug 用的技术性 role(体积大且',
  '对"回顾对话"无价值)。需要工具调用 / 思考链等技术 role 时, 在 roles 里显式列出',
  '(例如要全量就传 roles=["user","assistant","tool_use","tool_result","ask_user","plan_review","thinking","error"])。',
  '',
  '【error 是技术性 role, 需显式列出】role="error" 是终端错误诊断行(worker 派发成功后',
  '无输出就终止等技术性终止会落一行), 默认集不含它——roles 数组里包含 "error" 就会返回,',
  '可以和其他 role 一起传(例如 roles=["user","error"]), 不要求 roles 只含 error 一项。',
  'error 行 content 在出口统一过 redactSensitiveTextDeep 递归脱敏(凭据值呈现为 [REDACTED]',
  '或 [REDACTED_KEY], Bearer 形态保留前缀如 "Bearer [REDACTED]"); 写入侧只脱敏过 message /',
  'sdkError, reason 等其余字段是入库原样内容, 但出口这一层会把整条 content 连同它们一起脱敏,',
  '所以这里拿到的 reason 等字段同样是脱敏后的结果, 不是入库原文, 没有任何路径能取回原始值。',
  '仍只用于判断"这轮是不是技术性失败", 不应当作对话正文渲染给用户。',
  '',
  '【返回原始数据】content 是 JSON.parse 后的原始结构 (按 role 形态不同, 调用方自己解析),',
  '不做任何 markdown / 文本拼装。',
  '',
  '【输出结构】顶层有两个字段:',
  '  - sessions: { [sessionId]: { workingDir, agentKind, title } } —— 涉及到的 session 元数据,',
  '    按 id 索引一次, 避免在每条 message 上重复(同 session 拉 N 条消息 → 元数据只出现一次)。',
  '  - messages: 数组, 每行字段 id / sessionId / role / content(已 JSON 解析) / createdAt(ISO);',
  '    可选字段: clientId（源记录提供时返回）/ toolUseId / agentMeta(已 JSON 解析) / rewindAt(ISO)。',
  '  要拿某条 message 的 workdir / agentKind / title, 用 sessions[message.sessionId] 查。',
  '【用户消息链接】取目标用户消息的 clientId，在原 sessionUrl 上设置 message 查询参数并保留 device 等现有参数，例如 cindy://session/s1?device=d1&message=c1。',
  '  示例：const url = new URL(sessionUrl); url.searchParams.set("message", clientId); 使用 url.href。clientId 缺失时引用原任务链接。消息行 id 和 agentMeta.uuid 不能用作消息锚点。',
  '',
  '【分页】游标分页, 默认 200/次, 最大 1000。串联 nextCursor 多次调用拿全量, 信息不丢。',
  '源设备可按完整记录的 64 KiB 软预算提前分页；单条超大记录仍完整返回。limit 是条数上限，继续读 nextCursor，不要按返回条数判断结束。',
  '默认按 createdAt desc + id desc, 同毫秒多消息靠 id 兜底排序稳定。',
  '【伙伴云端历史】伙伴读取自己的主对话历史（传自己的主对话 session_ids 或按时间范围读取，且未设 workdir / agent_kind 过滤）时，会自动合并本机与自己云端房间中尚未落盘的记录并去重，统一按时间排序和游标分页。首页云端读取失败时仍可读取本机历史；合并分页期间如果 cloud_incomplete 且 nextCursor 与传入游标相同，请稍后用同一个游标重试。',
].join('\n');

export interface GetChatHistoryToolDeps {
  history: XdtHelperHistoryDeps;
  getSessionContext?: () => import('../types.js').LiziMcpSessionContext | undefined;
}

export function registerGetChatHistoryTool(
  registry: XdtHelperToolRegistry,
  deps: GetChatHistoryToolDeps,
): void {
  registry.register({
    name: 'get_chat_history',
    category: 'history',
    description: describe(deps.history),
    inputShape: {
      session_ids: stringArrayParam(z.array(z.string().min(1)).max(50))
        .optional()
        .describe('一批 sessionId(最多 50 个)。与 workdir / 时间段可叠加(AND)。'),
      workdir: z
        .string()
        .optional()
        .describe('精确匹配 sessions.workingDir。与 session_ids 同时传 = AND。'),
      from: z
        .string()
        .optional()
        .describe('ISO 8601 (含): 过滤 messages.createdAt >= from。'),
      to: z
        .string()
        .optional()
        .describe('ISO 8601 (不含): 过滤 messages.createdAt < to。'),
      agent_kind: z
        .enum(['cc', 'codex', 'pi', 'acp'])
        .optional()
        .describe('按 session.agentKind 过滤; 不传 = 全部返。'),
      roles: stringArrayParam(z.array(z.enum(HISTORY_ROLES)))
        .optional()
        .describe(
          '只返这些 role 的消息。传 [] 表示不限角色。不传 = 默认只返问答类(user/assistant/ask_user/plan_review),' +
            '排除 tool_use/tool_result/thinking/error 等技术性 role。需要技术 role 时, 在数组里显式列出。' +
            'role="error" 是终端错误诊断行(默认不返), 数组里包含 "error" 即返回, 可与其他 role 混合;' +
            '其 content 在出口统一过 redactSensitiveTextDeep 递归脱敏(写入侧只脱敏过 message / sdkError),' +
            '返回的是脱敏结果而非入库原文, 不存在取回原始值的路径。',
        ),
      include_rewound: z
        .boolean()
        .default(false)
        .describe('默认 false (排除被 rewind 软删的消息); true = 含已 rewind 消息。'),
      include_full_history: z
        .boolean()
        .default(false)
        .describe(
          '默认 false。仅在 workdir 模式 (workdir 是唯一主过滤、未传 from) 下生效: ' +
            '默认会自动套 180 天窗口防止扫全库; 设为 true 解除该窗口拉全量历史。' +
            '仅在用户明确说"全量历史 / 不限时间 / 所有记录"等语义时才传 true。',
        ),
      limit: z.number().int().min(1).max(1000).default(200).describe('单次返回条数, 1-1000, 默认 200。'),
      cursor: z.string().optional().describe('上次响应的 nextCursor。坏 cursor 自动 fallback。'),
      order: z
        .enum(['asc', 'desc'])
        .default('desc')
        .describe('按 (messages.createdAt, messages.id) 排序; desc = 最新在前(默认)。'),
    },
    handler: async ({
      session_ids,
      workdir,
      from,
      to,
      agent_kind,
      roles,
      include_rewound,
      include_full_history,
      limit,
      cursor,
      order,
    }) => {
      const scope = await resolveHistoryScope(
        deps.history,
        deps.getSessionContext,
        session_ids ?? null,
      );
      if (!scope.ok) return errorPayload(scope.errorCode, scope.message);
      if (
        session_ids !== undefined
        && session_ids.length > 0
        && scope.sessionIds?.length === 0
        && scope.deniedSessionIds.length > 0
      ) {
        return errorPayload(
          'HISTORY_SCOPE_DENIED',
          '请求的任务不在当前伙伴可读取的历史范围内。不要把空结果解释成对方没有回复；请改用伙伴状态或任务摘要（get_task_digest）。',
          { denied_session_ids: scope.deniedSessionIds },
        );
      }
      const hasMainFilter =
        (session_ids !== undefined && session_ids.length > 0) ||
        (workdir !== undefined && workdir.length > 0) ||
        (from !== undefined && from.length > 0) ||
        (to !== undefined && to.length > 0);
      if (!hasMainFilter) {
        return errorPayload(
          'INVALID_FILTER',
          '至少要提供 session_ids / workdir / from / to 其中一个, 防止误调用扫全库。' +
            '若要拉全量, 先用 list_workdirs / list_sessions 定位后再分批调用。',
        );
      }

      const fromMs = parseIsoMs(from);
      if (fromMs === 'invalid') {
        return errorPayload('INVALID_ARGS', `from 不是合法 ISO 8601 时间字符串: "${from}"`);
      }
      const toMs = parseIsoMs(to);
      if (toMs === 'invalid') {
        return errorPayload('INVALID_ARGS', `to 不是合法 ISO 8601 时间字符串: "${to}"`);
      }
      const cursorObj = decodeCursor(cursor);

      const effectiveRoles = roles ?? [...DEFAULT_HISTORY_ROLES];

      const workdirOnly =
        workdir !== undefined && workdir.length > 0 &&
        (session_ids === undefined || session_ids.length === 0);
      const autoWindowApplied =
        workdirOnly && fromMs === null && !include_full_history;
      const effectiveFromMs = autoWindowApplied
        ? Date.now() - DEFAULT_WORKDIR_WINDOW_MS
        : fromMs;

      const remoteHistory = deps.history.remote;
      const remoteSessionId = session_ids?.length === 1 ? session_ids[0] : undefined;
      const separator = remoteSessionId?.indexOf('::') ?? -1;
      if (remoteHistory && remoteHistory.available?.() === false &&
          separator > 0 && separator < (remoteSessionId?.length ?? 0) - 2) {
        return errorPayload(
          'REMOTE_UNSUPPORTED',
          '当前宿主尚不支持作为发起端跨设备读取聊天记录（目标电脑在线也一样）；重连或升级目标电脑均无效。',
        );
      }

      const sessionContext = deps.getSessionContext?.();
      const result = await deps.history.getMessages({
        sessionIds: scope.sessionIds,
        workdir: workdir ?? null,
        fromMs: effectiveFromMs,
        toMs,
        agentKind: agent_kind ?? null,
        roles: effectiveRoles,
        rolesDefaulted: roles === undefined,
        includeRewound: include_rewound,
        limit,
        cursor: cursorObj,
        order,
        ...(sessionContext?.sessionId ? { callerSessionId: sessionContext.sessionId } : {}),
        ...(sessionContext?.memoryScopeKey ? { callerMemoryScopeKey: sessionContext.memoryScopeKey } : {}),
        requestedSessionIds: session_ids ?? null,
        scopeUnrestricted: scope.unrestricted,
      });
      if (!result.ok) {
        if (result.errorCode === 'HOST_NOT_READY') {
          return errorPayload(
            'HOST_NOT_READY',
            `${BRAND_NAME} 本地数据库尚未就绪(典型: app 仍在启动或用户未登录), 请告知用户稍等几秒后重试。`,
          );
        }
        return errorPayload(result.errorCode, result.message);
      }
      const { page, cloudIncomplete, cloudFailed, unreadRemoteSessions } = result;
      const sessionsMap: Record<string, { workingDir: string | null; agentKind: string; title: string; sessionUrl?: string }> = {};
      const messagesOut = page.items.map((m) => {
        if (!sessionsMap[m.sessionId]) {
          sessionsMap[m.sessionId] = {
            workingDir: m.sessionWorkingDir,
            agentKind: m.sessionAgentKind,
            title: m.sessionTitle,
            ...(deps.history.sessionUrl ? { sessionUrl: deps.history.sessionUrl(m.sessionId) } : {}),
          };
        }
        const out: Record<string, unknown> = {
          id: m.id,
          sessionId: m.sessionId,
          role: m.role,
          content: m.role === 'error' ? redactSensitiveTextDeep(m.content) : m.content,
          createdAt: new Date(m.createdAt).toISOString(),
        };
        if (m.toolUseId !== null) out.toolUseId = m.toolUseId;
        if (m.clientId !== undefined) out.clientId = m.clientId;
        if (m.agentMeta !== null && m.agentMeta !== undefined) out.agentMeta = m.agentMeta;
        if (m.rewindAt !== null) out.rewindAt = new Date(m.rewindAt).toISOString();
        return out;
      });
      const imageViewHint = containsManagedImageReference(messagesOut) ? { image_view_hint: HISTORY_IMAGE_VIEW_HINT } : {};
      return okPayload({
        sessions: sessionsMap,
        messages: messagesOut,
        ...(cloudIncomplete ? { cloud_incomplete: true } : {}),
        ...(cloudFailed?.length ? { cloud_failed: cloudFailed } : {}),
        ...(unreadRemoteSessions?.length ? { unread_remote_sessions: unreadRemoteSessions } : {}),
        ...imageViewHint,
        nextCursor: page.nextCursor ? encodeCursor(page.nextCursor) : null,
        hasMore: page.hasMore,
        query: {
          session_ids,
          workdir,
          from,
          to,
          agent_kind,
          roles: effectiveRoles,
          roles_defaulted: roles === undefined,
          include_rewound,
          include_full_history,
          auto_window_days: autoWindowApplied ? DEFAULT_WORKDIR_WINDOW_DAYS : 0,
          effective_from: effectiveFromMs !== null
            ? new Date(effectiveFromMs).toISOString()
            : null,
          limit,
          order,
          ...(scope.deniedSessionIds.length > 0
            ? { scope_filtered_session_ids: scope.deniedSessionIds }
            : {}),
        },
        ...(cursor && !cursorObj ? { warning: 'INVALID_CURSOR_FALLBACK_TO_FIRST_PAGE' } : {}),
      });
    },
  });
}
