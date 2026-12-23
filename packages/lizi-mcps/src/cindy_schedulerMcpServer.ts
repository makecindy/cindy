import { InvalidArgsFeedback } from './shared/invalidArgs.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { HostToolMcpServer, HostToolRuntime } from './host-tool-runtime.js';
import { z } from 'zod';
import { jsonObjectArg } from './json-object-arg.js';

import { SchedulerToolRegistry } from './cindy_schedulerToolRegistry.js';
import {
  registerScheduleCreateTool,
  registerScheduleDeleteTool,
  registerScheduleGetTool,
  registerScheduleWebhookTools,
  registerScheduleListEventSourcesTool,
  registerScheduleListRunsTool,
  registerScheduleListModelsTool,
  registerScheduleListTool,
  registerScheduleNotifyCurrentRunTool,
  registerSchedulePauseTool,
  registerScheduleResumeTool,
  registerScheduleRunNowTool,
  registerScheduleSetPreRunHookTool,
  registerScheduleSilenceCurrentRunTool,
  registerScheduleUpdateTool,
} from './scheduler/index.js';
import { resolveLiziMcpSessionContext } from './session-context.js';
import { withAccountDataAccess, type AccountDataAccess } from './account-data-access.js';
import { withToolCallAuthority, type ToolCallAuthorizer } from './tool-call-authority.js';
import type { LiziMcpSessionContext, SchedulerMcpDeps } from './types.js';

export interface SchedulerMcpSessionCtx {
  agentKind: 'claude-code' | 'codex' | 'pi';
  workingDir: string;
  getSessionContext?: () => LiziMcpSessionContext | undefined;
  sessionId?: string;
  vendorOptions?: Record<string, unknown>;
  hostCaller?: LiziMcpSessionContext['hostCaller'];
}

const D_LIST_TOOLS =
  '只读查询 cindy_scheduler 的工具元数据，不创建或运行调度、不发送通知。工具发现本身不需要创建调度的授权。' +
  '定时任务保存在各自的电脑上：工具默认只作用于本机，查询与管理其它电脑上的定时任务须传 device。' +
  '不传 category → 返回类目、用途与作用范围、工具数量。' +
  '传 category=scheduler → 返回该类目下每个工具的名称和简介。' +
  '获取工具名后用 call_tool({name, args}) 执行；用 list_tools({name}) 可读取完整参数 schema。';

const D_CALL_TOOL =
  '调用 cindy_scheduler 中的某个具体工具。先用 list_tools 拿工具名 + 简介，再用本工具执行。' +
  '错误码：' +
  '`SCHEDULER_NOT_READY` = scheduler 未启动（用户登出或切账号窗口期），可重试或提示用户登录；' +
  '`NOT_FOUND` = 指定 schedule id 在所查的电脑上不存在；' +
  '`REMOTE_*` / `DEVICE_*` = 目标电脑离线、未开启远程控制、版本不支持或超时，按 code 如实报告；`REMOTE_TIMEOUT` / `REMOTE_RESULT_UNKNOWN` 的写操作可能已生效，先查询再决定是否重试；' +
  '`INVALID_PARAMS` = 参数格式错（cron / timezone / 字段缺失等），按 message 修正；' +
  '`INVALID_ARGS` = zod schema 校验失败（首次返回参数 schema）；' +
  '`INTERNAL` = 其他底层错。';

const CATEGORY_ENUM = ['scheduler'] as const;

export const SCHEDULER_CATEGORY_DESCRIPTIONS: Record<(typeof CATEGORY_ENUM)[number], string> = {
  scheduler:
    '定时任务（自动化 / 心跳）的查询与管理。定时任务保存在各自的电脑上：查询、修改、暂停、恢复、删除、立即运行，以及 schedule_create(device=) 新建，均可指定电脑（查询可传 all）；检查脚本安装、当前运行的通知设置、插件事件来源列表（schedule_list_event_sources）只在本机。Webhook 触发配置可指定电脑；密钥与更换地址由用户在目标电脑详情操作。地址清单与名额释放覆盖账号全部电脑，重新连接可指定电脑。本机定时任务可完整选择本机、远程或分享来源的模型（schedule_list_models 查位置与模型），并为自动化显式指定模型运行位置。',
};

const READ_ONLY_REMOTE_SCHEDULER_DESCRIPTION =
  '定时任务（自动化 / 心跳）的查询与管理。定时任务保存在各自的电脑上：当前宿主支持跨电脑只读查询（schedule_list / schedule_get / schedule_list_runs 可传 device="all" 或目标电脑的 deviceId）；创建、修改、暂停、恢复、删除、立即运行与 Webhook 重连仅支持本机，跨电脑写操作会返回 REMOTE_UNSUPPORTED。检查脚本安装、当前运行的通知设置、插件事件来源列表（schedule_list_event_sources）只在本机。';

const READ_AND_RUN_NOW_REMOTE_SCHEDULER_DESCRIPTION =
  '定时任务（自动化 / 心跳）的查询与管理。定时任务保存在各自的电脑上：当前宿主支持跨电脑只读查询（schedule_list / schedule_get / schedule_list_runs 可传 device="all" 或目标电脑的 deviceId），以及对指定单台已授权在线电脑上的已有定时任务立即运行（schedule_run_now 传单台 deviceId，返回受理 runId，不支持 all）；跨电脑创建、修改、暂停、恢复、删除与 Webhook 重连仍仅支持本机，传其它 deviceId 会返回 REMOTE_UNSUPPORTED。检查脚本安装、当前运行的通知设置、插件事件来源列表（schedule_list_event_sources）只在本机。';

function registerListToolsEntry(
  server: McpServer,
  getRegistry: () => SchedulerToolRegistry,
  access: AccountDataAccess | undefined,
  getSessionContext: () => LiziMcpSessionContext,
  remoteMode: 'full' | 'read-only' | 'read-and-run-now',
): void {
  server.tool(
    'list_tools',
    D_LIST_TOOLS,
    {
      name: z.string().optional().describe('已发现的工具名；只读返回完整参数 schema，不执行操作。'),
      category: z
        .enum(CATEGORY_ENUM)
        .optional()
        .describe('工具类目。不传时返回类目概览。'),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ category, name }) => withAccountDataAccess(access, getSessionContext().sessionId, async () => {
      if (name) {
        const tool = getRegistry().get(name);
        const value = tool ? { ok: true, tool: { name: tool.name, description: tool.description,
          inputSchema: z.toJSONSchema(z.strictObject(tool.inputShape), { io: 'input' }) } }
          : { ok: false, errorCode: 'UNKNOWN_TOOL' };
        return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
      }
      if (category) {
        const tools = getRegistry().list(category);
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                ok: true,
                category,
                tools: tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                })),
                hint: '调用具体工具用 call_tool({name, args})。',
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
                description:
                  c === 'scheduler' && remoteMode === 'read-and-run-now'
                    ? READ_AND_RUN_NOW_REMOTE_SCHEDULER_DESCRIPTION
                    : c === 'scheduler' && remoteMode === 'read-only'
                      ? READ_ONLY_REMOTE_SCHEDULER_DESCRIPTION
                      : SCHEDULER_CATEGORY_DESCRIPTIONS[c],
              })),
              hint: '用 list_tools({category}) 查看某类目下的工具列表',
            }),
          },
        ],
      };
    }),
  );
}

function createSchedulerCallHandler(
  getRegistry: () => SchedulerToolRegistry,
  access: AccountDataAccess | undefined,
  getSessionContext: () => LiziMcpSessionContext,
  authorizeCall: ToolCallAuthorizer | undefined,
): HostToolRuntime['call'] {
  return async (name, args) => {
    const context = getSessionContext();
    const sessionId = context.sessionId;
    return withToolCallAuthority(
      authorizeCall,
      { sessionId, server: 'cindy_scheduler', tool: name, args,
        ...(context.hostCaller ? { caller: context.hostCaller } : {}) },
      () => withAccountDataAccess(access, sessionId, () => getRegistry().call(name, args)),
    );
  };
}

function registerCallToolEntry(
  server: McpServer,
  call: HostToolRuntime['call'],
): void {
  server.tool(
    'call_tool',
    D_CALL_TOOL,
    {
      name: z
        .string()
        .describe('工具名，从 list_tools 获取（如 schedule_create / schedule_list）'),
      args: jsonObjectArg('工具参数（JSON 对象）。用 list_tools({name}) 查看参数 schema。'),
    },
    ({ name, args }) => call(name, args),
  );
}

function createSchedulerCore(
  deps: SchedulerMcpDeps,
  sessionCtx?: SchedulerMcpSessionCtx,
): {
  getRegistry: () => SchedulerToolRegistry;
  getSessionContext: () => LiziMcpSessionContext;
  call: HostToolRuntime['call'];
} {
  const fallbackCtx: LiziMcpSessionContext = sessionCtx ?? {
    agentKind: 'claude-code',
    workingDir: '',
  };
  const getSessionContext = (): LiziMcpSessionContext =>
    resolveLiziMcpSessionContext(fallbackCtx);

  let cached: SchedulerToolRegistry | undefined;
  const getRegistry = () => {
    if (cached) return cached;
    const registry = new SchedulerToolRegistry(new InvalidArgsFeedback(sessionCtx ? getSessionContext : undefined));

    registerScheduleListTool(registry, deps);
    registerScheduleGetTool(registry, deps);
    registerScheduleWebhookTools(registry, deps);
    registerScheduleListEventSourcesTool(registry, deps);
    registerScheduleListRunsTool(registry, deps);
    registerScheduleListModelsTool(registry, deps);
    registerScheduleCreateTool(registry, deps, getSessionContext);
    registerScheduleUpdateTool(registry, deps, getSessionContext);
    registerScheduleSetPreRunHookTool(registry, deps);
    registerSchedulePauseTool(registry, deps, getSessionContext);
    registerScheduleResumeTool(registry, deps);
    registerScheduleRunNowTool(registry, deps);
    registerScheduleSilenceCurrentRunTool(registry, deps, getSessionContext);
    registerScheduleNotifyCurrentRunTool(registry, deps, getSessionContext);
    registerScheduleDeleteTool(registry, deps, getSessionContext);
    cached = registry;
    return registry;
  };

  const call = createSchedulerCallHandler(
    getRegistry,
    deps.withAccountDataAccess,
    getSessionContext,
    deps.authorizeCall,
  );
  return { getRegistry, getSessionContext, call };
}

function buildSchedulerHostTools(
  getRegistry: () => SchedulerToolRegistry,
  call: HostToolRuntime['call'],
  close: () => Promise<void>,
): HostToolRuntime {
  return {
    list: () => getRegistry().list().map(({ name, category }) => ({ name, category })),
    describe: (name: string) => {
      const tool = getRegistry().get(name);
      return tool ? { name: tool.name, category: tool.category } : undefined;
    },
    call,
    close,
  };
}

export function createSchedulerHostTools(
  deps: SchedulerMcpDeps,
  sessionCtx?: SchedulerMcpSessionCtx,
): HostToolRuntime {
  const { getRegistry, call } = createSchedulerCore(deps, sessionCtx);
  return buildSchedulerHostTools(getRegistry, call, async () => {});
}

export function createSchedulerMcpServer(
  deps: SchedulerMcpDeps,
  sessionCtx?: SchedulerMcpSessionCtx,
): HostToolMcpServer {
  const server = new McpServer({
    name: 'cindy_scheduler',
    version: '1.0.0',
  });
  const { getRegistry, getSessionContext, call } = createSchedulerCore(deps, sessionCtx);

  const remoteMode = deps.remote?.readOnly
    ? (deps.remote.allowedWriteOps?.includes('run-now') ? 'read-and-run-now' : 'read-only')
    : 'full';
  registerListToolsEntry(server, getRegistry, deps.withAccountDataAccess, getSessionContext, remoteMode);
  registerCallToolEntry(server, call);

  return Object.assign(server, { hostTools: buildSchedulerHostTools(getRegistry, call, () => server.close()) });
}
