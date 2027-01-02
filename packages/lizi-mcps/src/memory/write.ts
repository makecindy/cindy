import { z } from 'zod';

import { shardNameSchema, memoryProjectArg, memoryScopeArg, storeForNew, storeHolding, withStore, type MemoryScopeName } from './_shared.js';
import type { MemoryMcpDeps } from '../types.js';
import type { MemoryToolRegistry } from '../cindy_memoryToolRegistry.js';
import type { MakerMemoryStore, WriteOptions, WriteResult } from '@cindy/maker-core';

const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
const RECENT_MAX = 5;
const CORRECTED_AGAIN_HINT =
  'The user had to repeat a correction that was already saved, so the note alone is not enough. Finish the current request first, then propose one concrete change that does not depend on memory being read — a setting, a step in a Skill, or an automated check — and say what it would do. Do not make that change until the user agrees.';

async function recentlySaved(
  store: MakerMemoryStore,
  justWritten: string,
): Promise<Array<{ filename: string; title: string }>> {
  const since = Date.now() - RECENT_WINDOW_MS;
  return (await store.list())
    .filter((record) => record.filename !== justWritten && record.frontmatter.type !== 'digest')
    .filter((record) => (Date.parse(record.frontmatter.updatedAt) || 0) >= since)
    .sort((a, b) => b.frontmatter.updatedAt.localeCompare(a.frontmatter.updatedAt))
    .slice(0, RECENT_MAX)
    .map((record) => ({ filename: record.filename, title: record.frontmatter.title }));
}

export function registerMemoryWriteTool(registry: MemoryToolRegistry, deps: MemoryMcpDeps): void {
  registry.register({
    name: 'memory_write',
    category: 'write',
    description:
      '写入一条 memory 分片。type 必须是 user/feedback/project/reference 之一; ' +
      'name 是 filename slug 或直接用 MEMORY.md 索引里的文件名 (如 project_foo.md), ' +
      '两种写法指向同一个分片; title 显示标题 (中英均可); ' +
      'description 一行 hook (用作 MEMORY.md 索引行, 无换行, ≤ 200 字符); body 主体内容。' +
      'mode 默认 create (撞名拒绝), 可选 update/append。' +
      ' scope 选哪一份记忆: user = 关于用户本人、每个项目都生效; project = 只属于当前仓库或目录;' +
      ' 不传时 user 类进 user, 其余进 project。' +
      ' 写入后 MEMORY.md 自动重建; 软超 size 上限返 warning + warningDetail' +
      ' (sizeBytes/softLimitBytes/hardLimitBytes), 按超限幅度决定不动 / 微剪 / memory_consolidate;' +
      ' 会让索引越过硬上限的写入被拒绝 (INVALID_PARAMS), 先合并或删除再写。' +
      ' 新建成功后若返回 savedRecently, 那是这份记忆里最近 24 小时保存的其它条目 (你上下文里的索引快照可能还没有它们):' +
      ' 其中有说同一件事的, 用 memory_consolidate 合并, 不要留两条。' +
      ' 注意: 记忆只是被动便签, 不会自动运行、监听事件或发通知; 需要告警/定时检查/流程拦截时请落地真实机制(CI/定时任务/代码/仓库文档), 不要靠写记忆代替实现; 旧条目作废或已迁入机制/仓库文档时用 memory_delete 删除, 不留“已被取代”条目。',
    inputShape: {
      type: z.enum(['user', 'feedback', 'project', 'reference']),
      name: shardNameSchema,
      title: z.string().min(1).max(100),
      description: z
        .string()
        .min(1)
        .max(200)
        .describe('一行 hook, 无换行, 用作 MEMORY.md 索引'),
      body: z.string().min(1),
      mode: z.enum(['create', 'update', 'append']).optional(),
      correctedAgain: z
        .boolean()
        .optional()
        .describe('用户又纠正了一次已经记过的事时传 true (配合 mode: update/append); 返回里会说明下一步该提议什么'),
      scope: memoryScopeArg,
      project: memoryProjectArg,
    },
    handler: async ({ scope, project, correctedAgain, ...args }) => {
      const saved = deps.beginWrite?.(deps.getSessionContext?.());
      let written: WriteResult | undefined;
      let writtenScope: MemoryScopeName | undefined;
      const result = await withStore(deps, async (_store, ctx) => {
        const target = args.mode === 'update' || args.mode === 'append'
          ? await storeHolding(ctx, args.name as string, scope as MemoryScopeName | undefined, args.type as WriteOptions['type'])
          : await storeForNew(ctx, scope as MemoryScopeName | undefined, args.type as string);
        written = await target.store.write(args as WriteOptions);
        if ((ctx.scopes.user || ctx.projectOnly) && !(project && target.scope === 'project')) writtenScope = target.scope;
        const savedRecently = args.mode === 'update' || args.mode === 'append'
          ? []
          : await recentlySaved(target.store, written.filename).catch(() => []);
        const repeated = correctedAgain === true && (args.mode === 'update' || args.mode === 'append');
        return {
          ...written,
          scope: target.scope,
          ...(savedRecently.length ? { savedRecently } : {}),
          ...(repeated ? { nextStep: CORRECTED_AGAIN_HINT } : {}),
        };
      }, { project: project as string | undefined, createIfMissing: false, mutating: true });
      if (!result.isError && written) saved?.({ key: written.filename, title: args.title as string,
        action: args.mode === 'update' || args.mode === 'append' ? 'updated' : 'created',
        ...(writtenScope ? { scope: writtenScope } : {}) });
      return result;
    },
  });
}
