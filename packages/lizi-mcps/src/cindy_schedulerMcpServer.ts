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
  sessionInstanceId?: string;
  vendorOptions?: Record<string, unknown>;
  hostCaller?: LiziMcpSessionContext['hostCaller'];
}

const SCHEDULER_LOCAL_ONLY =
  '定时任务工具仅作用于本机：当前宿主尚不支持作为发起端查询或操作其它电脑上的定时任务，重连或升级其它电脑均无效';

const describeListTools = (crossDevice: boolean): string =>
  '只读查询 cindy_scheduler 的工具元数据，不创建或运行调度、不发送通知。工具发现本身不需要创建调度的授权。' +
  (crossDevice
    ? '定时任务保存在各自的电脑上：工具默认只作用于本机，查询与管理其它电脑上的定时任务须传 device。'
    : `${SCHEDULER_LOCAL_ONLY}。`) +
  '不传 category → 返回类目、用途与作用范围、工具数量。' +
  '传 category=scheduler → 返回该类目下每个工具的名称、顶层参数名（带 ? 表示可选）和简介。' +
  '获取工具名后用 call_tool({name, args}) 执行；参数类型、约束或嵌套字段不明确时先调 list_tools({name}) 读取完整参数 schema。';

const describeCallTool = (crossDevice: boolean): string =>
  '调用 cindy_scheduler 中的某个具体工具。先用 list_tools 拿工具名 + 简介，再用本工具执行。' +
  '错误码：' +
  '`SCHEDULER_NOT_READY` = scheduler 未启动（用户登出或切账号窗口期），可重试或提示用户登录；' +
  '`NOT_FOUND` = 指定 schedule id 在所查的电脑上不存在；' +
  (crossDevice ? '`REMOTE_*` / `DEVICE_*` = 目标电脑离线、未开启远程控制、版本不支持或超时，按 code 如实报告；`REMOTE_TIMEOUT` / `REMOTE_RESULT_UNKNOWN` 的写操作可能已生效，先查询再决定是否重试；'
    : '`REMOTE_UNSUPPORTED` = 当前宿主尚不支持作为发起端操作其它电脑，重连或升级目标电脑均无效；') +
  '`INVALID_PARAMS` = 参数格式错（cron / timezone / 字段缺失等），按 message 修正；' +
  '`INVALID_ARGS` = zod schema 校验失败（首次返回参数 schema）；' +
  '`INTERNAL` = 其他底层错。';

const CATEGORY_ENUM = ['scheduler'] as const;

export const SCHEDULER_CATEGORY_DESCRIPTIONS: Record<(typeof CATEGORY_ENUM)[number], string> = {
  scheduler:
    '定时任务（自动化 / 心跳）的查询与管理。定时任务保存在各自的电脑上：查询、修改、暂停、恢复、删除、立即运行，以及 schedule_create(device=) 新建，均可指定电脑（查询可传 all）；检查脚本安装、当前运行的通知设置、插件事件来源列表（schedule_list_event_sources）只在本机。Webhook 触发配置可指定电脑；密钥与更换地址由用户在目标电脑详情操作。地址清单与名额释放覆盖账号全部电脑，重新连接可指定电脑。本机定时任务可完整选择本机、远程或分享来源的模型（schedule_list_models 查位置与模型），并为自动化显式指定模型运行位置。',
};

function registerListToolsEntry(
  server: McpServer,
  getRegistry: () => SchedulerToolRegistry,
  access: AccountDataAccess | undefined,
  getSessionContext: () => LiziMcpSessionContext,
  crossDevice: boolean,
): void {
  server.tool(
    'list_tools',
    describeListTools(crossDevice),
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
                  params: t.params,
                  description: t.description,
                })),
                hint: '调用具体工具用 call_tool({name, args})；params 为顶层参数名（带 ? 表示可选），参数类型、约束或嵌套字段不明确时先调 list_tools({name}) 读取完整参数 schema。',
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
                description: (crossDevice ? '' : `【仅本机】${SCHEDULER_LOCAL_ONLY}。`) + SCHEDULER_CATEGORY_DESCRIPTIONS[c],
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
  crossDevice: boolean,
): void {
  server.tool(
    'call_tool',
    describeCallTool(crossDevice),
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

    registerScheduleListTool(registry, deps, getSessionContext);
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

  registerListToolsEntry(server, getRegistry, deps.withAccountDataAccess, getSessionContext, !!deps.remote);
  registerCallToolEntry(server, call, !!deps.remote);

  return Object.assign(server, { hostTools: buildSchedulerHostTools(getRegistry, call, () => server.close()) });
}
