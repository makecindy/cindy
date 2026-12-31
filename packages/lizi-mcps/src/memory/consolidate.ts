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
      '合并多个 memory 分片，先写入或更新目标，再清理来源。deletedSources 列出实际删除项，retainedSources 列出未能删除的来源（如有）。' +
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
        const own = new Map<string, string>();
        const foreign = new Map<string, string>();
        let targetMustBeNew = false;
        for (const source of new Set(sources)) {
          const isTarget = source === target.name || source === `${target.type}_${target.name}.md`;
          let inDest = dest ? await readIfPresent(dest, source) : null;
          const inOther = other ? await readIfPresent(other, source) : null;
          if (isTarget && dest && !inDest && !inOther) {
            const resolved = await dest.resolveFilename(target.type, target.name);
            if (resolved !== source) inDest = await readIfPresent(dest, resolved);
          }
          if (inDest && inOther) {
            throw new MemoryError('ambiguous-address', `source ${source} exists in both memory scopes`);
          }
          if (inOther) {
            foreign.set(inOther.filename, inOther.frontmatter.updatedAt);
          } else if (inDest) {
            if (!own.has(inDest.filename)) own.set(inDest.filename, inDest.frontmatter.updatedAt);
          } else if (isTarget) {
            targetMustBeNew = true;
          } else {
            throw new MemoryError('not-found', `source not found: ${source}`);
          }
        }
        const targetStore = dest ?? (await ctx.open(destScope, { createIfMissing: true }))!;
        const merged = await targetStore.consolidate({
          sources: [...own.keys()], sourceVersions: own, target: { ...target }, targetMustBeNew,
        });
        written = merged;
        const retainedSources = merged.retainedSources ?? [];
        for (const [filename, expectedUpdatedAt] of foreign) {
          try {
            await other!.deleteConsolidationSource(filename, expectedUpdatedAt);
            merged.deletedSources.push(filename);
          } catch (e) {
            if (e instanceof MemoryError && e.code === 'not-ready') throw e;
            if (e instanceof MemoryError && e.code === 'not-found') continue;
            retainedSources.push(filename);
            deps.logger?.warn('consolidate: source retained', { code: e instanceof MemoryError ? e.code : 'unknown' });
          }
        }
        if (foreign.size > 0 && other) {
          try {
            await other.repairIndexIfDirty();
          } catch (e) {
            if (e instanceof MemoryError && e.code === 'not-ready') throw e;
            deps.logger?.warn('consolidate: index refresh failed', { code: e instanceof MemoryError ? e.code : 'unknown' });
          }
        }
        if ((ctx.scopes.user || ctx.projectOnly) && !(project && destScope === 'project')) writtenScope = destScope;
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
