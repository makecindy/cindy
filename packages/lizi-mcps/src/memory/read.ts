import { z } from 'zod';

import { withStore } from './_shared.js';
import type { MemoryMcpDeps } from '../types.js';
import type { MemoryToolRegistry } from '../cindy_memoryToolRegistry.js';

export function registerMemoryReadTool(registry: MemoryToolRegistry, deps: MemoryMcpDeps): void {
  registry.register({
    name: 'memory_read',
    category: 'read',
    description:
      '读取一条 memory 分片的完整内容 (frontmatter + body)。filename 形如 "user_preferences.md", 可从 MEMORY.md 索引或 memory_list 获取。' +
      ' 不存在返 NOT_FOUND, 文件名格式非法返 INVALID_PARAMS。',
    inputShape: {
      filename: z
        .string()
        .min(1)
        .describe('memory 分片文件名, e.g. "feedback_response_style.md"'),
    },
    handler: async ({ filename }) => withStore(deps, (store) => store.read(filename)),
  });
}
