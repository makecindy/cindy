import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { XdtHelperHistoryDeps, HistoryRole } from './_history_types.js';
import { okPayload, errorPayload } from './_payload.js';
import { parseIsoMs } from './_history_time.js';
import { stringArrayParam } from './_array-param.js';
import { resolveHistoryScope } from './_history_scope.js';
import { containsManagedImageReference, HISTORY_IMAGE_VIEW_HINT } from './historyImageHint.js';
import { historyDeviceShape, HISTORY_DEVICE_DESCRIPTION, queryHistoryDevices } from './_history_devices.js';

const ROLE_VALUES = [
  'user',
  'assistant',
  'tool_use',
  'tool_result',
  'ask_user',
  'plan_review',
  'thinking',
] as const satisfies readonly HistoryRole[];

const DEFAULT_QA_ROLES = ['user', 'assistant', 'ask_user', 'plan_review'] as const satisfies readonly HistoryRole[];

const DESCRIPTION = [
  'sessions 元数据中的 sessionUrl 是可直接引用的任务链接；用 [任务标题](sessionUrl) 返回给用户。',
  HISTORY_DEVICE_DESCRIPTION,
  '跨所有 session 用自然语言语义检索历史聊天记录, 返回相关命中 + 上下文窗口的原始数据。',
  '',
  '【何时调用】用户"我之前聊过 X / 上次怎么解决那个 bug / 关于 Y 我们讨论过啥"等',
  '只记得内容、不知道在哪个 session / 什么时候 的场景。若已知 session/时间段要精确',
  '拉全文, 用 get_chat_history。',
  '',
  '【混合检索】FTS5 全文(全量历史、永远可用)+ 向量语义(用户开启"聊天记录语义索引"',
  '后生效, 能召回同义/改写/跨语言)RRF 融合排序。用户没开 embedding 也能正常搜, 只是',
  '退化为纯 FTS —— 响应里 vector_used 标明向量是否生效, vector_skip_reason 给出未生效原因。',
  '',
  '【过滤】query 必填; session_ids / workdir / from / to / agent_kind / roles 可任意叠加',
  '(AND), 语义同 get_chat_history。roles 不传 = 只命中问答类(user/assistant/ask_user/plan_review)。',
  '',
  '【返回结构】顶层:',
  '  - hits: 数组, 每条 { messageId, sessionId, role, createdAt(ISO), snippet(FTS 高亮或 null),',
  '    score(RRF 融合分), ftsRank/vectorRank/vectorDistance(命中来源, 可选), context }。',
  '  - context: 该命中前后 ±context_radius 条同 session 邻居(含命中本身, isHit 标记),',
  '    按 createdAt 升序, content 为 JSON.parse 后原始结构。',
  '  - sessions: { [sessionId]: { workingDir, agentKind, title } } 命中涉及的 session 元数据。',
  '  - vector_used / vector_skip_reason / pool_size / pool_capped 诊断字段。',
  '',
  '【云端伙伴】伙伴查自己的历史时，首页自动补充自己云端房间里本机尚未收录的记录（自动与本机去重，换机后不丢）；具备全局历史权限的调用方还会附带主力电脑在别处的伙伴的云端对话（那台电脑离线也能查）。首页另带 cloud_hits、cloud_failed（没查到的伙伴）和 cloud_incomplete（还可能有更多，用 teammate_id、from、to 或更具体的关键词缩小范围，不要当成已经全部列出）。有 cloud_continue_to 时，把它作为 to 再查一次可读后面的云端结果。',
  '云端只做关键词子串匹配，自然语言整句通常搜不到，没结果时换短关键词再试。支持 teammate_id、from、to、roles 过滤（以及伙伴自己主对话 session_ids）；用了 workdir / agent_kind / source 时不查云端。device=all 且那台电脑在线时，可能与该电脑的结果重复。',
  '',
  '【分页】游标分页, 默认 limit=10(最大 50)。hasMore=true 时用 nextCursor 再调拿下一页。',
  '源设备可按完整命中及其上下文的 64 KiB 软预算提前分页；不截断单个命中，单条超大命中仍完整返回。limit 是上限，结束以 hasMore 为准。',
  'pool_capped=true 表示候选池已达上限, 更靠后的相关结果可能未进池(可缩小过滤范围再搜)。',
].join('\n');

export interface SearchChatHistoryToolDeps {
  history: XdtHelperHistoryDeps;
  getSessionContext?: () => import('../types.js').LiziMcpSessionContext | undefined;
}

export function registerSearchChatHistoryTool(
  registry: XdtHelperToolRegistry,
  deps: SearchChatHistoryToolDeps,
): void {
  registry.register({
    name: 'search_chat_history',
    category: 'history',
    description: DESCRIPTION,
    inputShape: {
      ...historyDeviceShape,
      teammate_id: z.string().min(1).max(256).optional().describe('限定已保存归属的伙伴聊天（含历史、话题、渠道专线），使用 get_teammate_state 的 profile.id。不限制当前 workdir；未关联的旧 IM 记录不自动认领。'),
      source: z.string().min(1).max(64).optional().describe('精确匹配任务原始 source，如 telegram（旧独立机器人）或 bot（伙伴）。不指定则跨来源搜索。'),
      query: z.string().min(1).max(256).describe('自然语言查询(必填, 最长 256)。例: "上次怎么修的语音输入授权问题"。'),
      session_ids: stringArrayParam(z.array(z.string().min(1)).max(50))
        .optional()
        .describe('限定一批 sessionId(最多 50)。与其它过滤叠加(AND)。'),
      workdir: z.string().optional().describe('精确匹配 sessions.workingDir。'),
      from: z.string().optional().describe('ISO 8601(含): 过滤 messages.createdAt >= from。'),
      to: z.string().optional().describe('ISO 8601(不含): 过滤 messages.createdAt < to。'),
      agent_kind: z
        .enum(['cc', 'codex', 'pi', 'acp'])
        .optional()
        .describe('按 session.agentKind 过滤; 不传 = 全部搜。'),
      roles: stringArrayParam(z.array(z.enum(ROLE_VALUES)))
        .optional()
        .describe(
          '只命中这些 role 的消息(也用于上下文窗口过滤)。不传 = 问答类' +
            '(user/assistant/ask_user/plan_review)。',
        ),
      context_radius: z
        .number()
        .int()
        .min(0)
        .max(10)
        .default(2)
        .describe('每条命中前后各取多少条同 role 邻居; 0 = 不带上下文。默认 2。'),
      limit: z.number().int().min(1).max(50).default(10).describe('融合后返回命中条数, 1-50, 默认 10。'),
      cursor: z.string().optional().describe('上次响应的 nextCursor; 不传 = 第一页。坏 cursor 自动回第一页。'),
    },
    handler: async (args) => {
      if (args.device !== 'local') return queryHistoryDevices(registry, deps, 'search_chat_history', args);
      if (args.session_ids?.some((id) => id.includes('::'))) return errorPayload('INVALID_ARGS', '远程 session_ids 必须指定对应 device，不能作为本机 ID 查询。');
      const {
        query,
        session_ids,
        workdir,
        from,
        to,
        agent_kind,
        roles,
        context_radius,
        limit,
        cursor,
      } = args;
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
      const fromMs = parseIsoMs(from);
      if (fromMs === 'invalid') {
        return errorPayload('INVALID_ARGS', `from 不是合法 ISO 8601 时间字符串: "${from}"`);
      }
      const toMs = parseIsoMs(to);
      if (toMs === 'invalid') {
        return errorPayload('INVALID_ARGS', `to 不是合法 ISO 8601 时间字符串: "${to}"`);
      }

      const offset = decodeOffsetCursor(cursor);
      const cursorWasBad = cursor !== undefined && cursor !== '' && offset === null;
      const effectiveRoles: HistoryRole[] = roles ?? [...DEFAULT_QA_ROLES];

      const searchArgs = {
        query: query.trim(),
        sessionIds: scope.sessionIds,
        ...(args.teammate_id ? { teammateId: args.teammate_id } : {}),
        ...(args.source ? { source: args.source } : {}),
        workdir: workdir ?? null,
        fromMs,
        toMs,
        agentKind: agent_kind ?? null,
        roles: effectiveRoles,
        contextRadius: context_radius,
        limit,
        offset: offset ?? 0,
        historyToolPageBudget: true,
      };
      const res = await deps.history.searchChatHistory(searchArgs);
      if (!res.ok) {
        if (res.errorCode === 'HOST_NOT_READY') {
          return errorPayload(
            'HOST_NOT_READY',
            `${BRAND_NAME} 本地数据库尚未就绪(典型: app 仍在启动或用户未登录), 请告知用户稍等几秒后重试。`,
          );
        }
        return errorPayload('INTERNAL', res.message);
      }

      const { result } = res;
      const sessionContext = deps.getSessionContext?.();
      const callerSessionId = sessionContext?.sessionId;
      const canQueryCloud = scope.sessionIds === null ? scope.unrestricted : scope.sessionIds.length > 0;
      const cloud = callerSessionId && deps.history.searchCompanionRooms && (offset ?? 0) === 0
        && canQueryCloud && !workdir && !agent_kind && !args.source
        && effectiveRoles.some((role) => role === 'user' || role === 'assistant')
        ? await deps.history.searchCompanionRooms({
          query: query.trim(),
          localCandidateIds: result.candidateMessageIds ?? result.hits.map((hit) => hit.messageId),
          callerSessionId,
          ...(sessionContext?.memoryScopeKey ? { callerMemoryScopeKey: sessionContext.memoryScopeKey } : {}),
          requestedSessionIds: session_ids ?? null,
          scopedSessionIds: scope.sessionIds,
          scopeUnrestricted: scope.unrestricted,
          fromMs,
          toMs,
          roles: effectiveRoles.filter((role): role is 'user' | 'assistant' => role === 'user' || role === 'assistant'),
          ...(args.teammate_id ? { teammateId: args.teammate_id } : {}),
        }).catch(() => null)
        : null;
      const cloudPage = cloud ? cloudHitsPage(cloud.hits, limit) : null;
      const outputHits = result.hits.map((h) => {
        const out: Record<string, unknown> = {
          messageId: h.messageId,
          sessionId: h.sessionId,
          role: h.role,
          createdAt: new Date(h.createdAt).toISOString(),
          score: h.score,
          context: h.context.map((c) => {
            const cm: Record<string, unknown> = {
              id: c.id,
              sessionId: c.sessionId,
              role: c.role,
              content: c.content,
              createdAt: new Date(c.createdAt).toISOString(),
              isHit: c.isHit,
            };
            if (c.toolUseId !== null) cm.toolUseId = c.toolUseId;
            if (c.agentMeta !== null && c.agentMeta !== undefined) cm.agentMeta = c.agentMeta;
            if (c.rewindAt !== null) cm.rewindAt = new Date(c.rewindAt).toISOString();
            return cm;
          }),
        };
        if (h.snippet !== null) out.snippet = h.snippet;
        if (h.ftsRank !== null) out.ftsRank = h.ftsRank;
        if (h.vectorRank !== null) out.vectorRank = h.vectorRank;
        if (h.vectorDistance !== null) out.vectorDistance = h.vectorDistance;
        return out;
      });
      return okPayload({
        ...(cloudPage?.hits.length ? { cloud_hits: cloudPage.hits } : {}),
        ...(cloud?.incomplete || cloudPage?.continueTo ? { cloud_incomplete: true } : {}),
        ...(cloudPage?.continueTo ? { cloud_continue_to: cloudPage.continueTo } : {}),
        ...(cloud?.failed.length ? { cloud_failed: cloud.failed } : {}),
        hits: outputHits,
        ...(containsManagedImageReference([outputHits, cloudPage?.hits ?? []])
          ? { image_view_hint: HISTORY_IMAGE_VIEW_HINT } : {}),
        sessions: Object.fromEntries(Object.entries(result.sessions).map(([id, meta]) => [id, {
          ...meta,
          ...(deps.history.sessionUrl ? { sessionUrl: deps.history.sessionUrl(id) } : {}),
        }])),
        vector_used: result.vectorUsed,
        ...(result.vectorSkipReason ? { vector_skip_reason: result.vectorSkipReason } : {}),
        pool_size: result.poolSize,
        pool_capped: result.poolCapped,
        nextCursor: result.nextOffset !== null ? encodeOffsetCursor(result.nextOffset) : null,
        hasMore: result.hasMore,
        query: {
          query: query.trim(),
          teammate_id: args.teammate_id,
          source: args.source,
          session_ids,
          workdir,
          from,
          to,
          agent_kind,
          roles: effectiveRoles,
          roles_defaulted: roles === undefined,
          context_radius,
          limit,
          ...(scope.deniedSessionIds.length > 0
            ? { scope_filtered_session_ids: scope.deniedSessionIds }
            : {}),
        },
        ...(cursorWasBad ? { warning: 'INVALID_CURSOR_FALLBACK_TO_FIRST_PAGE' } : {}),
      });
    },
  });
}

const CLOUD_PAGE_BUDGET_BYTES = 64 * 1024;
function cloudHitsPage(hits: NonNullable<Awaited<ReturnType<NonNullable<XdtHelperHistoryDeps['searchCompanionRooms']>>>>['hits'], limit: number) {
  const page: Array<Omit<(typeof hits)[number], 'createdAt'> & { createdAt: string }> = [];
  let bytes = 0;
  for (const hit of hits) {
    const entry = { ...hit, createdAt: new Date(hit.createdAt).toISOString() };
    bytes += Buffer.byteLength(JSON.stringify(entry));
    if (page.length && (bytes > CLOUD_PAGE_BUDGET_BYTES || page.length >= limit) && entry.createdAt !== page.at(-1)!.createdAt) {
      return { hits: page, continueTo: page.at(-1)!.createdAt };
    }
    page.push(entry);
  }
  return { hits: page, continueTo: null };
}

function encodeOffsetCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}

function decodeOffsetCursor(raw: string | undefined | null): number | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const obj = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { o?: unknown };
    if (typeof obj.o !== 'number' || !Number.isInteger(obj.o) || obj.o < 0) return null;
    return obj.o;
  } catch {
    return null;
  }
}
