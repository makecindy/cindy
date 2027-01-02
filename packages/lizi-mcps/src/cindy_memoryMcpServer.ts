import { InvalidArgsFeedback } from './shared/invalidArgs.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { withAccountDataAccess } from './account-data-access.js';
import { jsonObjectArg } from './json-object-arg.js';

import { MemoryToolRegistry } from './cindy_memoryToolRegistry.js';
import {
  registerMemoryConsolidateTool,
  registerMemoryDeleteTool,
  registerMemoryListTool,
  registerMemoryScopesTool,
  registerMemoryReadTool,
  registerMemoryReviewTool,
  registerMemorySearchTool,
  registerMemoryWriteTool,
  registerSessionSearchTool,
} from './memory/index.js';
import type { MemoryMcpDeps } from './types.js';

const D_LIST_TOOLS =
  '探索 cindy_memory 可用工具 (渐进式发现入口)。不传 category → 返回所有类目+每个类目工具数量。' +
  '传 category=read/write/maintain/search → 返回该类目下所有工具的名称和简介。' +
  '上下文压缩后需要当前会话的旧消息原文时，在 search 类目查找 recall_current_session。' +
  '获取工具名后用 call_tool({name, args}) 执行;参数错误会返回完整 JSON Schema 自纠。';

const D_CALL_TOOL =
  '调用 cindy_memory 中的某个具体工具。常用的可以直接调, 不必先查: ' +
  '读一条 = {name:"memory_read", args:{filename:"索引里的文件名"}}; ' +
  '按关键词找 = {name:"memory_search", args:{query:"关键词"}}。' +
  '其它工具或参数再用 list_tools 查。' +
  '错误码:' +
  '`MAKER_MEMORY_NOT_READY` = maker memory 未启用 (mode != "maker"), 提示用户切换 settings;' +
  '`NOT_FOUND` = 指定 memory 文件不存在;' +
  '`ALREADY_EXISTS` = create 撞名 — 改 mode:"update" 或 "append";' +
  '`INVALID_PARAMS` = schema/路径/size 等业务校验失败, 按 message 修正;' +
  '`INVALID_ARGS` = zod 校验失败 (返 schema 自纠);' +
  '`INTERNAL` = 其他底层错。';

const CATEGORY_ENUM = ['read', 'write', 'maintain', 'search'] as const;

function registerListToolsEntry(server: McpServer, getRegistry: () => MemoryToolRegistry, deps: MemoryMcpDeps): void {
  server.tool(
    'list_tools',
    D_LIST_TOOLS,
    {
      category: z.enum(CATEGORY_ENUM).optional().describe('工具类目, 不传时返回所有类目概览'),
    },
    async ({ category }) => withAccountDataAccess(deps.withAccountDataAccess, deps.getSessionContext?.().sessionId, async () => {
      if (category) {
        const tools = getRegistry().list(category);
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                ok: true,
                category,
                tools: tools.map((t) => ({ name: t.name, description: t.description })),
                hint: '调用具体工具用 call_tool({name, args})',
              }),
            },
          ],
        };
      }
      const counts: Record<string, number> = {};
      for (const t of getRegistry().list()) {
        counts[t.category] = (counts[t.category] ?? 0) + 1;
      }
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              ok: true,
              categories: getRegistry().listCategories().map((c) => ({
                name: c,
                tool_count: counts[c] ?? 0,
              })),
              hint: '用 list_tools({category}) 查看某类目工具列表',
            }),
          },
        ],
      };
    }),
  );
}

function registerCallToolEntry(server: McpServer, getRegistry: () => MemoryToolRegistry, deps: MemoryMcpDeps): void {
  server.tool(
    'call_tool',
    D_CALL_TOOL,
    {
      name: z.string().describe('工具名 (e.g. memory_read / memory_search / memory_write); 其它的从 list_tools 获取'),
      args: jsonObjectArg('工具参数 JSON; 不确定 schema 可先传 {} 触发反馈'),
    },
    async ({ name, args }) => withAccountDataAccess(deps.withAccountDataAccess, deps.getSessionContext?.().sessionId, async () => getRegistry().call(name, args)),
  );
}

export function createCindyMemoryMcpServer(deps: MemoryMcpDeps): McpServer {
  const server = new McpServer({
    name: 'cindy_memory',
    version: '1.0.0',
  });

  let cached: MemoryToolRegistry | undefined;
  const getRegistry = () => {
    if (cached) return cached;
    const registry = new MemoryToolRegistry(new InvalidArgsFeedback(deps.getSessionContext));

    registerMemoryListTool(registry, deps);
    registerMemoryScopesTool(registry, deps);
    registerMemoryReadTool(registry, deps);
    registerMemorySearchTool(registry, deps);
    registerSessionSearchTool(registry, deps);
    registerMemoryWriteTool(registry, deps);
    registerMemoryDeleteTool(registry, deps);
    registerMemoryConsolidateTool(registry, deps);
    registerMemoryReviewTool(registry, deps);
    cached = registry;
    return registry;
  };

  registerListToolsEntry(server, getRegistry, deps);
  registerCallToolEntry(server, getRegistry, deps);

  return server;
}
