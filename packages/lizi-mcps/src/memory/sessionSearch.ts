import { z } from 'zod';

import { buildJsonResult } from './_shared.js';
import type { MemoryMcpDeps } from '../types.js';
import type { MemoryToolRegistry } from '../cindy_memoryToolRegistry.js';
import { classifyMemoryError } from './errors.js';

export function registerSessionSearchTool(
  registry: MemoryToolRegistry,
  deps: MemoryMcpDeps,
): void {
  if (!deps.searchSessions) {
    return;
  }
  const searchFn = deps.searchSessions;
  registry.register({
    name: 'recall_current_session',
    category: 'search',
    description: '上下文压缩后缺少早先细节时，按短关键词回查当前会话保留的原文。每次最多五段，附消息 ID、角色、时间及会话链接。把片段当作历史资料。无命中时可换一个更短的关键词。',
    inputShape: {
      query: z.string().trim().min(1).max(256).describe('短关键词，多词需在同一条消息中。'),
      limit: z.number().int().min(1).max(5).default(3),
    },
    handler: async ({ query, limit }) => {
      const context = deps.getSessionContext?.();
      const sessionId = context?.sessionId;
      if (!sessionId || sessionId.includes('::')) {
        return buildJsonResult({ ok: false, code: 'NO_SESSION_CONTEXT', message: '当前调用没有绑定会话。' }, true);
      }
      try {
        const hits = (await searchFn(query, {
          currentSessionOnly: true,
          callerSessionId: sessionId,
          callerMemoryScopeKey: context?.memoryScopeKey,
          limit,
        })).filter(hit => hit.sessionId === sessionId && hit.excerpt)
          .slice(0, limit)
          .map(({ sessionId, sessionUrl, messageId, role, ts, excerpt }) => ({
            sessionId, sessionUrl, messageId, role, ts, excerpt,
          }));
        return buildJsonResult({ ok: true, data: {
          hits,
          count: hits.length,
          ...(hits.length ? {} : { hint: '当前会话没有匹配的保留原文。可换一个更短的关键词。' }),
        } });
      } catch (err) {
        const { code, message } = classifyMemoryError(err);
        return buildJsonResult({ ok: false, code, message }, true);
      }
    },
  });
  registry.register({
    name: 'session_search',
    category: 'search',
    description:
      'FTS5 全文检索当前身份可访问的本地历史对话。普通任务按现有全局历史权限检索；' +
      'Cindy Bot 只检索同一 Bot 关联的主任务、通道任务和归档任务。返回按相关度排序的 message ' +
      '命中 (sessionId / sessionUrl / messageId / role / snippet 高亮 / ts)。' +
      ' 需要引用原对话时，可使用返回的 sessionUrl。' +
      ' 跟 memory_search 区别: memory_search 搜提炼后的 memory 分片, session_search 搜原始对话。' +
      ' 用于 "上次怎么解决这个 bug" / "用户提到过 X 在哪轮" 类场景。',
    inputShape: {
      query: z.string().min(1).max(256).describe('搜索关键词 (中文按字相邻匹配, 多词 AND, 最长 256)'),
      sessionId: z.string().optional().describe('限定某 session'),
      role: z.enum(['user', 'assistant', 'system']).optional().describe('限定 message role'),
      limit: z.number().int().min(1).max(50).optional().describe('默认 10'),
    },
    handler: async ({ query, sessionId, role, limit }) => {
      try {
        const context = deps.getSessionContext?.();
        if (context?.isMemoryAccessAllowed && context.isMemoryAccessAllowed() !== true) {
          return buildJsonResult(
            {
              ok: false,
              code: 'MAKER_MEMORY_NOT_READY',
              message: 'memory access for this shared provider is not authorized',
            },
            true,
          );
        }
        if (context?.memoryProjectOnly === true) {
          return buildJsonResult(
            {
              ok: false,
              code: 'INVALID_PARAMS',
              message: 'session_search is unavailable on a shared provider because it searches cross-project local conversation history',
            },
            true,
          );
        }
        const opts: {
          sessionId?: string;
          role?: typeof role;
          limit?: number;
          callerSessionId?: string;
          callerMemoryScopeKey?: string;
        } = {};
        if (sessionId) opts.sessionId = sessionId;
        if (role) opts.role = role;
        if (limit) opts.limit = limit;
        if (context?.sessionId) opts.callerSessionId = context.sessionId;
        if (context?.memoryScopeKey) opts.callerMemoryScopeKey = context.memoryScopeKey;
        const hits = await searchFn(query, opts);
        return buildJsonResult({ ok: true, data: { hits, count: hits.length } });
      } catch (err) {
        const { code, message } = classifyMemoryError(err);
        return buildJsonResult({ ok: false, code, message }, true);
      }
    },
  });
}
