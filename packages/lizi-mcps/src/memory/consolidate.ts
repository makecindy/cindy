import { z } from 'zod';
import { MemoryError, type MakerMemoryStore } from '@cindy/maker-core';

import { shardNameSchema, memoryProjectArg, memoryScopeArg, findStoreHolding, scopeForNew, withStore, type MemoryScopeName } from './_shared.js';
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
        const existing = wanted ? null : await findStoreHolding(ctx, targetFile, undefined, target.type);
        const destScope = existing?.scope ?? scopeForNew(ctx, wanted, target.type);
        const dest = existing?.store ?? await ctx.open(destScope, { createIfMissing: false });
        const other = await ctx.open(destScope === 'user' ? 'project' : 'user', { createIfMissing: false });
        const readIfPresent = async (store: MakerMemoryStore, filename: string) => {
          try {
            return await store.read(filename);
          } catch (e) {
            if (e instanceof MemoryError && (e.code === 'not-found' || e.code === 'invalid-filename')) return null;
            throw e;
          }
        };
        const own: string[] = [];
        const foreign: Array<{ filename: string; expectedUpdatedAt: string }> = [];
        const seenForeign = new Set<string>();
        for (const source of sources) {
          const inDest = dest ? await readIfPresent(dest, source) : null;
          const inOther = other ? await readIfPresent(other, source) : null;
          if (inDest && inOther) {
            throw new MemoryError('ambiguous-address', `source ${source} exists in both memory scopes`);
          }
          if (inOther) {
            if (!seenForeign.has(inOther.filename)) {
              seenForeign.add(inOther.filename);
              foreign.push({
                filename: inOther.filename,
                expectedUpdatedAt: inOther.frontmatter.updatedAt,
              });
            }
          } else if (inDest) {
            own.push(inDest.filename);
          } else if (source !== target.name && source !== `${target.type}_${target.name}.md`) {
            throw new MemoryError('not-found', `source not found: ${source}`);
          }
        }
        const targetStore = dest ?? (await ctx.open(destScope, { createIfMissing: true }))!;
        const merged = await targetStore.consolidate({ sources: own, target: { ...target } });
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
        if (ctx.scopes.user && !(project && destScope === 'project')) writtenScope = destScope;
        return {
          ...merged,
          scope: destScope,
          ...(retainedSources.length > 0 ? { retainedSources } : {}),
        };
      }, { project: project as string | undefined, createIfMissing: false, mutating: true });
      if (!result.isError && written) saved?.({ key: written.filename, title: target.title, action: 'updated',
        ...(writtenScope ? { scope: writtenScope } : {}) });
      return result;
    },
  });
}
