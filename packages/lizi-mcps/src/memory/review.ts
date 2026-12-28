import { withStore } from './_shared.js';
import type { MemoryMcpDeps } from '../types.js';
import type { MemoryToolRegistry } from '../cindy_memoryToolRegistry.js';

export function registerMemoryReviewTool(registry: MemoryToolRegistry, deps: MemoryMcpDeps): void {
  registry.register({
    name: 'memory_review',
    category: 'maintain',
    description:
      '让 LLM 自审当前 workdir 的所有 memory, 输出 ≤200 字建议: 哪些可合并 / 删除 / 矛盾。' +
      ' 不自动执行 — 调用方 LLM 拿到建议后自行决定调 memory_delete / memory_consolidate。' +
      ' 用设置的辅助模型跑, 几秒钟返回。',
    inputShape: {},
    handler: async () =>
      withStore(
        deps,
        (_store, { manager, scopeKey, projectOnly }) => manager.runReview(scopeKey, projectOnly ? { projectOnly: true } : undefined),
        { createIfMissing: false },
      ),
  });
}
