import { memoryProjectArg, separatorKey, withStore } from './_shared.js';
import type { MemoryMcpDeps } from '../types.js';
import type { MemoryToolRegistry } from '../cindy_memoryToolRegistry.js';

export function registerMemoryListTool(registry: MemoryToolRegistry, deps: MemoryMcpDeps): void {
  registry.register({
    name: 'memory_list',
    category: 'read',
    description:
      '列出这次任务能用的全部 memory 分片元数据 (scope / filename / type / title / description / updatedAt / sizeBytes),' +
      ' 含 user (每个项目都生效) 和 project (当前仓库或目录) 两份, 外层文件夹有记忆时另带 parent (只读)。' +
      ' 按 type → slug 排序, 不含 body。要看 body 走 memory_read。' +
      ' 传 project (取自 memory_scopes) 时, project 那一份换成另一个项目的记忆。',
    inputShape: { project: memoryProjectArg },
    handler: async ({ project }) =>
      withStore(deps, async (_store, ctx) => {
        const records = [];
        for (const scope of ['user', 'project'] as const) {
          const store = await ctx.open(scope, { createIfMissing: false });
          if (store) for (const r of await store.list()) records.push({ ...r, scope });
        }
        for (const r of ctx.approvedUser) records.push({ ...r, scope: 'user' });
        const shadowed = new Set(records.filter((r) => r.scope === 'project').map((r) => separatorKey(r.filename)));
        for (const parent of ctx.parents) {
          const own = await parent.list();
          for (const r of own) if (!shadowed.has(separatorKey(r.filename))) records.push({ ...r, scope: 'parent' });
          for (const r of own) shadowed.add(separatorKey(r.filename));
        }
        return records.map((r) => ({
          scope: r.scope,
          filename: r.filename,
          type: r.frontmatter.type,
          title: r.frontmatter.title,
          description: r.frontmatter.description,
          updatedAt: r.frontmatter.updatedAt,
          sizeBytes: r.sizeBytes,
        }));
      }, { project: project as string | undefined, createIfMissing: false, reading: true }),
  });
}
