/**
 * memory/search.ts — memory_search tool
 *
 * SQLite FTS5 全文检索 (Hermes 风格)。召回分三层: 短语 MATCH → 整串 LIKE →
 * 前两层都为空时按空白拆词 OR (escapeFtsQuery 仍把 MATCH 收成 phrase, 不支持
 * AND/OR/NOT advanced 语法), 保证已有短语命中的结果集不变; 拆词臂按覆盖率过滤
 * 并按覆盖词数排序。
 *
 * 适用场景: LLM 知道想找的内容大概是什么 (关键词), 但不知道哪个文件; 用 search
 * 拿候选 + snippet, 再走 memory_read 拿全文。
 */

import { z } from 'zod';

import { memoryScopeArg, withStore, type MemoryScopeName } from './_shared.js';
import type { MemoryMcpDeps, MemoryProviderHit } from '../types.js';
import type { MemoryToolRegistry } from '../cindy_memoryToolRegistry.js';

export function registerMemorySearchTool(registry: MemoryToolRegistry, deps: MemoryMcpDeps): void {
  registry.register({
    name: 'memory_search',
    category: 'search',
    description:
      '关键词检索当前任务账号级与项目的 memory (按 title/description/body)。优先短语精确匹配; ' +
      '短语无命中时按空格拆词召回: 只保留覆盖至少一半关键词的命中 (无满足者时退回全部; ' +
      '2 个词时再滤掉分数过低的单关键词命中), 覆盖越多排得越前, ' +
      '片段展示命中词附近的上下文并用 <mark> 标记。' +
      '返回按相关度排序的命中列表 (scope / filename / type / title / snippet / score)。' +
      ' 可选 scope (user / project) 限定搜索范围, type 限定类目, limit 默认 10 (上限 50)。' +
      ' 拿到候选后走 memory_read 拉全文。',
    inputShape: {
      query: z.string().min(1).max(200).describe('搜索关键词, 短语优先; 多词用空格分隔 (最多 8 个词)'),
      scope: memoryScopeArg,
      type: z
        .enum(['user', 'feedback', 'project', 'reference', 'digest'])
        .optional()
        .describe('限定类目 (默认排除系统压缩 digest；需检索压缩摘要时显式传 digest)'),
      limit: z.number().int().min(1).max(50).optional().describe('默认 10'),
    },
    handler: async ({ query, scope, type, limit }) =>
      withStore(deps, async (_store, ctx) => {
        const opts: { type?: typeof type; excludeTypes?: readonly ('digest')[]; limit?: number } = {};
        if (type) opts.type = type;
        else opts.excludeTypes = ['digest'];
        if (limit) opts.limit = limit;
        const max = limit ?? 10;
        const searchScope = async (target: MemoryScopeName) => {
          const store = await ctx.open(target, { createIfMissing: false });
          const results = store ? await store.search(query, opts) : [];
          return results.map((hit) => ({ ...hit, scope: target }));
        };
        const projectHits = scope === 'user' ? [] : await searchScope('project');
        const userHits = scope === 'project' ? [] : await searchScope('user');
        const hits: typeof projectHits = [];
        let projectIndex = 0;
        let userIndex = 0;
        while (hits.length < max) {
          const projectHit = projectHits[projectIndex];
          const userHit = userHits[userIndex];
          if (projectHit && (!userHit || projectHit.score <= userHit.score)) {
            hits.push(projectHit);
            projectIndex++;
          } else if (userHit) {
            hits.push(userHit);
            userIndex++;
          } else {
            break;
          }
        }
        let provided: MemoryProviderHit[];
        let truncated = false;
        try {
          const providerOpts = type && type !== 'digest'
            ? { type, ...(limit ? { limit } : {}) }
            : (limit ? { limit } : {});
          const pending = type === 'digest' || scope !== undefined
            ? undefined
            : deps.searchProviders?.(query, providerOpts, deps.getSessionContext?.());
          if (!pending) return { hits, count: hits.length };
          const result = await pending;
          provided = Array.isArray(result) ? result : result.hits;
          truncated = !Array.isArray(result) && result.truncated === true;
        }
        catch { return { hits, count: hits.length }; }
        if (!provided.length) return { hits, count: hits.length };
        // Preserve each source's own ordering; scores from different indexes are
        // not comparable. Cindy and providers alternate within the caller's limit.
        const merged: Array<(typeof hits)[number] | MemoryProviderHit> = [];
        for (let i = 0; merged.length < max && (i < hits.length || i < provided.length); i++) {
          if (i < hits.length) merged.push(hits[i]);
          if (i < provided.length && merged.length < max) merged.push(provided[i]);
        }
        return { hits: merged, count: merged.length, ...(truncated ? { truncated: true } : {}) };
      }, { createIfMissing: false }),
  });
}
