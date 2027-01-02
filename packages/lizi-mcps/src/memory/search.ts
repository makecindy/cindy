import { z } from 'zod';

import { MemoryError, type MakerMemoryStore } from '@cindy/maker-core';

import { availableScopes, memoryReadScopeArg, separatorKey, withStore, type MemoryScopeName, type ReadScopeName } from './_shared.js';
import type { MemoryMcpDeps, MemoryProviderHit } from '../types.js';
import type { MemoryToolRegistry } from '../cindy_memoryToolRegistry.js';

export function registerMemorySearchTool(registry: MemoryToolRegistry, deps: MemoryMcpDeps): void {
  registry.register({
    name: 'memory_search',
    category: 'search',
    description:
      '关键词检索当前任务账号级与项目的 memory, 含外层文件夹的 (按 title/description/body)。优先短语精确匹配; ' +
      '短语无命中时按空格拆词召回: 只保留覆盖至少一半关键词的命中 (无满足者时退回全部; ' +
      '2 个词时再滤掉分数过低的单关键词命中), 覆盖越多排得越前, ' +
      '片段展示命中词附近的上下文并用 <mark> 标记。' +
      '返回按相关度排序的命中列表 (scope / filename / type / title / snippet / score)。' +
      ' 可选 scope (user / project / parent) 限定搜索范围, type 限定类目, limit 默认 10 (上限 50)。' +
      ' 拿到候选后走 memory_read 拉全文。',
    inputShape: {
      query: z.string().min(1).max(200).describe('搜索关键词, 短语优先; 多词用空格分隔 (最多 8 个词)'),
      scope: memoryReadScopeArg,
      type: z
        .enum(['user', 'feedback', 'project', 'reference', 'digest'])
        .optional()
        .describe('限定类目 (默认排除系统压缩 digest；需检索压缩摘要时显式传 digest)'),
      limit: z.number().int().min(1).max(50).optional().describe('默认 10'),
    },
    handler: async ({ query, scope, type, limit }) =>
      withStore(deps, async (_store, ctx) => {
        if (scope === 'parent') {
          if (!ctx.parents.length) throw new MemoryError('invalid-scope', 'scope "parent" is unavailable in this task');
        } else availableScopes(ctx, scope as MemoryScopeName | undefined);
        const opts: { type?: typeof type; excludeTypes?: readonly ('digest')[]; limit?: number } = {};
        if (type) opts.type = type;
        else opts.excludeTypes = ['digest'];
        if (limit) opts.limit = limit;
        const max = limit ?? 10;
        const shadowed = new Set<string>();
        if (ctx.parents.length && scope === undefined) {
          const project = await ctx.open('project', { createIfMissing: false }).catch(() => null);
          if (project) for (const record of await project.list()) shadowed.add(separatorKey(record.filename));
        }
        const searchScope = async (target: ReadScopeName) => {
          if (target !== 'parent') {
            const store = await ctx.open(target, { createIfMissing: false });
            return [(store ? await store.search(query, opts) : []).map((hit) => ({ ...hit, scope: target }))];
          }
          const queues: Array<Array<Awaited<ReturnType<MakerMemoryStore['search']>>[number] & { scope: ReadScopeName }>> = [];
          for (const store of ctx.parents) {
            const own = (await store.list()).map((record) => separatorKey(record.filename));
            const hits = await store.search(query, { ...opts, limit: Math.min(50, max + shadowed.size) });
            queues.push(hits.filter((hit) => !shadowed.has(separatorKey(hit.filename))).map((hit) => ({ ...hit, scope: target })));
            for (const name of own) shadowed.add(name);
          }
          return queues;
        };
        const scopes: readonly ReadScopeName[] = scope ? [scope as ReadScopeName] : ['project', 'user', 'parent'];
        const queues: Awaited<ReturnType<typeof searchScope>> = [];
        for (const target of scopes) queues.push(...await searchScope(target));
        const hits: (typeof queues)[number] = [];
        while (hits.length < max) {
          let next: (typeof queues)[number] | undefined;
          for (const queue of queues) if (queue[0] && (!next || queue[0].score < next[0]!.score)) next = queue;
          if (!next) break;
          hits.push(next.shift()!);
        }
        let provided: MemoryProviderHit[];
        let truncated = false;
        try {
          const providerOpts = type && type !== 'digest'
            ? { type, ...(limit ? { limit } : {}) }
            : (limit ? { limit } : {});
          const pending = ctx.projectOnly || type === 'digest' || scope !== undefined
            ? undefined
            : deps.searchProviders?.(query, providerOpts, deps.getSessionContext?.());
          if (!pending) return { hits, count: hits.length };
          const result = await pending;
          provided = Array.isArray(result) ? result : result.hits;
          truncated = !Array.isArray(result) && result.truncated === true;
        }
        catch { return { hits, count: hits.length }; }
        if (!provided.length) return { hits, count: hits.length };
        const merged: Array<(typeof hits)[number] | MemoryProviderHit> = [];
        for (let i = 0; merged.length < max && (i < hits.length || i < provided.length); i++) {
          if (i < hits.length) merged.push(hits[i]);
          if (i < provided.length && merged.length < max) merged.push(provided[i]);
        }
        return { hits: merged, count: merged.length, ...(truncated ? { truncated: true } : {}) };
      }, { createIfMissing: false, reading: true }),
  });
}
