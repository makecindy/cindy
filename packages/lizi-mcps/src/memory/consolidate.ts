/**
 * memory/consolidate.ts — memory_consolidate tool
 *
 * 把多个分片合并成一个新分片 (写新条目 + 删源 + 重建索引, 原子化)。
 * LLM 收到 size warning ('shard-size-exceeded' / 'index-size-exceeded') 后调,
 * 或者 review 工具发现可合并条目主动调。
 *
 * 防呆: 不允许把 target 写到正要被删的 source (会自删) — store 层已处理。
 */

import { z } from 'zod';
import { MemoryError, type MakerMemoryStore } from '@cindy/maker-core';

import { shardNameSchema, memoryProjectArg, memoryScopeArg, findStoreHolding, storeForNew, withStore, type MemoryScopeName } from './_shared.js';
import type { MemoryMcpDeps } from '../types.js';
import type { MemoryToolRegistry } from '../cindy_memoryToolRegistry.js';

export function registerMemoryConsolidateTool(registry: MemoryToolRegistry, deps: MemoryMcpDeps): void {
  registry.register({
    name: 'memory_consolidate',
    category: 'maintain',
    description:
      '原子化合并多个 memory 分片 — 写一个新的 (或更新现有) + 删源 + 一次性重建索引/FTS。' +
      ' 用于 size warning 后的瘦身, 或 review 发现可合并冗余时。' +
      ' target 字段同 memory_write (含 type/name/title/description/body); sources 是要删的源 filename 列表。' +
      ' scope 是合并结果放哪一份 (规则同 memory_write); sources 可以来自另一份, 例如把项目里的通用偏好并进 user。',
    inputShape: {
      sources: z
        .array(z.string().min(1))
        .min(1)
        .describe('要删除的源分片 filename 列表 (target 自身会被自动跳过)'),
      target: z.object({
        type: z.enum(['user', 'feedback', 'project', 'reference']),
        name: shardNameSchema,
        title: z.string().min(1).max(100),
        description: z.string().min(1).max(200),
        body: z.string().min(1),
      }),
      scope: memoryScopeArg,
      project: memoryProjectArg,
    },
    handler: async ({ sources, target, scope, project }) => {
      const saved = deps.beginWrite?.(deps.getSessionContext?.());
      let written: { filename: string } | undefined;
      let writtenScope: MemoryScopeName | undefined;
      const result = await withStore(deps, async (_store, ctx) => {
        const wanted = scope as MemoryScopeName | undefined;
        const targetFile = target.name;
        // 结果放哪一份: 指定的优先; 目标已存在就跟着它; 否则按新条目的规则。
        // 两份里都有同名目标又没指明 scope 时, findStoreHolding 报「要指明 scope」: 原样返回给调用方,
        // 不替它挑一份去覆盖。
        const existing = wanted ? null : await findStoreHolding(ctx, targetFile, undefined, target.type);
        const dest = existing ?? await storeForNew(ctx, wanted, target.type);
        const other = await ctx.open(dest.scope === 'user' ? 'project' : 'user', { createIfMissing: false });
        // 源文件在结果那一份里的走原子合并; 只在另一份里的, 记录读取时的 updatedAt,
        // 合并成功后按版本校验从那一份删掉 (另一任务并发改过时保留新版, 不误删)。
        const readIfPresent = async (store: MakerMemoryStore, filename: string) => {
          try {
            return await store.read(filename);
          } catch (e) {
            if (e instanceof MemoryError && e.code === 'not-ready') throw e;
            return null;
          }
        };
        const own: string[] = [];
        const foreign: Array<{ filename: string; expectedUpdatedAt: string }> = [];
        const seenForeign = new Set<string>();
        for (const source of sources) {
          const inDest = await readIfPresent(dest.store, source);
          if (inDest) {
            own.push(source);
            continue;
          }
          const inOther = other ? await readIfPresent(other, source) : null;
          if (inOther) {
            if (!seenForeign.has(inOther.filename)) {
              seenForeign.add(inOther.filename);
              foreign.push({
                filename: inOther.filename,
                expectedUpdatedAt: inOther.frontmatter.updatedAt,
              });
            }
          } else {
            own.push(source);
          }
        }
        const merged = await dest.store.consolidate({ sources: own, target: { ...target } });
        written = merged;
        const retainedSources: string[] = [];
        for (const source of foreign) {
          try {
            await other!.delete(source.filename, source.expectedUpdatedAt);
            merged.deletedSources.push(source.filename);
          } catch (e) {
            if (e instanceof MemoryError && e.code === 'not-ready') throw e;
            if (e instanceof MemoryError && e.code === 'not-found') continue;
            if (e instanceof MemoryError && e.code === 'version-conflict') {
              retainedSources.push(source.filename);
              continue;
            }
            throw e;
          }
        }
        // 合并进另一个项目时回执不带 scope (理由见 memory_write)。
        if (ctx.scopes.user && !(project && dest.scope === 'project')) writtenScope = dest.scope;
        return {
          ...merged,
          scope: dest.scope,
          ...(retainedSources.length > 0 ? { retainedSources } : {}),
        };
      }, { project: project as string | undefined, createIfMissing: false, mutating: true });
      if (!result.isError && written) saved?.({ key: written.filename, title: target.title, action: 'updated',
        ...(writtenScope ? { scope: writtenScope } : {}) });
      return result;
    },
  });
}
