/**
 * cindy_schedulerMcpServer.ts
 * ---------------------------------------------------------------------------
 * In-process MCP server exposing xdt-maker's local Scheduler to cc / codex
 * agents. Mirrors the shape of `cindy_feishuBotMcpServer.ts` /
 * `feishu/mcp/server.ts`：
 *
 *  - server only exposes two entry tools: `list_tools` / `call_tool`
 *  - fine-grained tools live in scheduler/*.ts and register on a registry
 *
 * Phase 5 hard rules satisfied here:
 *  - server name is **cindy_scheduler**（独立，不复用 cindy_feishu_bot）
 *  - 没有 import any maker-core agent code（cc/codex 文件零修改 — 加 provider
 *    自动被 host:63&73 注入）
 *  - 只通过 `deps.getScheduler()` 操作，不直接 new 引擎类
 *  - 每个 tool handler 入口 try/catch，把 `'scheduler not started'` 翻成
 *    `SCHEDULER_NOT_READY` —— 见 scheduler/_shared.ts withScheduler
 *  - 错误码集复用 IPC 层 NOT_FOUND/INVALID_PARAMS/INTERNAL + 新增
 *    SCHEDULER_NOT_READY，与 IPC 嗅探规则同源（scheduler/errors.ts）
 *  - 读 tool（list/get/list_runs）payload 与 maker.schedule.list() 同形透传
 */

import { TELEGRAM_DELIVERY_TOOL_NAMES, registerTelegramDeliveryTools } from './scheduler/telegramDelivery.js';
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

/**
 * Per-session 上下文(在 providers.ts 的 toClaudeSdkConfig(ctx) 时绑定到闭包,
 * 与 XdtHelperMcpSessionCtx / OrcaMcpSessionCtx 同形)。schedule_silence_current_run /
 * schedule_notify_current_run 需要 —— 它们据 sessionId 反查本会话当前 in-flight run,
 * 免去 agent 传 runId。
 * codex 路径下闭包 ctx 为空 sessionId,运行时由 AsyncLocalStorage 经
 * resolveLiziMcpSessionContext 补回当前 thread 的 ctx。
 */
export interface SchedulerMcpSessionCtx {
  agentKind: 'claude-code' | 'codex' | 'pi';
  workingDir: string;
  getSessionContext?: () => LiziMcpSessionContext | undefined;
  sessionId?: string;
  vendorOptions?: Record<string, unknown>;
  hostCaller?: LiziMcpSessionContext['hostCaller'];
}

// ── Entry-tool descriptions ─────────────────────────────────────────────────
//
// 内嵌 string，不走 prompts/*.md ?raw 模板：scheduler 工具家族短小，没有共享
// rules 文档需要 bundle，inline 比额外建 prompts 目录更轻。cindy_feishu_bot 的
// markdown 模板是为了未来扩 chat_meta / reaction 等家族留 slot，scheduler 暂
// 不需要。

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

/** 类目概览的一句话用途 + 作用范围(本机 / 可跨电脑);改工具作用范围时同步改这里。 */
export const SCHEDULER_CATEGORY_DESCRIPTIONS: Record<(typeof CATEGORY_ENUM)[number], string> = {
  scheduler:
    '定时任务（自动化 / 心跳）的查询与管理。定时任务保存在各自的电脑上：查询、修改、暂停、恢复、删除、立即运行，以及 schedule_create(device=) 新建，均可指定电脑（查询可传 all）；检查脚本安装、当前运行的通知设置、插件事件来源列表（schedule_list_event_sources）只在本机。Webhook 触发配置可指定电脑；密钥与更换地址由用户在目标电脑详情操作。地址清单与名额释放覆盖账号全部电脑，重新连接可指定电脑。本机定时任务可完整选择本机、远程或分享来源的模型（schedule_list_models 查位置与模型），并为自动化显式指定模型运行位置。',
};

function registerListToolsEntry(
  server: McpServer,
  registry: SchedulerToolRegistry,
  access: AccountDataAccess | undefined,
  getSessionContext: () => LiziMcpSessionContext,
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
        const tool = registry.get(name);
        const value = tool ? { ok: true, tool: { name: tool.name, description: tool.description,
          inputSchema: z.toJSONSchema(z.strictObject(tool.inputShape), { io: 'input' }) } }
          : { ok: false, errorCode: 'UNKNOWN_TOOL' };
        return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
      }
      if (category) {
        const tools = registry.list(category);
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
      for (const t of registry.list()) {
        counts[t.category] = (counts[t.category] ?? 0) + 1;
      }
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              ok: true,
              categories: registry.listCategories().map((c) => ({
                name: c,
                tool_count: counts[c] ?? 0,
                description: SCHEDULER_CATEGORY_DESCRIPTIONS[c],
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
  registry: SchedulerToolRegistry,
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
      () => withAccountDataAccess(access, sessionId, () => registry.call(name, args)),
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

// ── Factory ────────────────────────────────────────────────────────────────

function createSchedulerCore(
  deps: SchedulerMcpDeps,
  sessionCtx?: SchedulerMcpSessionCtx,
): {
  registry: SchedulerToolRegistry;
  getSessionContext: () => LiziMcpSessionContext;
  call: HostToolRuntime['call'];
} {
  // 解析"是谁在调我":cc 路径取闭包 ctx,codex 路径由 AsyncLocalStorage 补回当前
  // thread 的 ctx。未绑定 session 时回退到 sessionId:undefined,silence 工具会退回
  // 到 agent 传的 runId。
  const fallbackCtx: LiziMcpSessionContext = sessionCtx ?? {
    agentKind: 'claude-code',
    workingDir: '',
  };
  const getSessionContext = (): LiziMcpSessionContext =>
    resolveLiziMcpSessionContext(fallbackCtx);

  const registry = new SchedulerToolRegistry(new InvalidArgsFeedback(sessionCtx ? getSessionContext : undefined));

  // 注册顺序 = list_tools 里的位次。读优先 → 写次之 → 危险写在最后。
  registerTelegramDeliveryTools(registry, deps);
  registerScheduleListTool(registry, deps);
  registerScheduleGetTool(registry, deps);
  registerScheduleWebhookTools(registry, deps);
  // 本机插件事件来源;host 未注入 pluginEventSources 时内部跳过注册。
  registerScheduleListEventSourcesTool(registry, deps);
  registerScheduleListRunsTool(registry, deps);
  // 运行位置与模型目录;host 未注入 listModels 时内部跳过注册。
  registerScheduleListModelsTool(registry, deps);
  // create / update 都注入 ctx:bindToCurrentSession 据 sessionId 自动填 targetSessionId,
  // 免去 agent 自己查 / 抄 session id(同 silence,避免绑错会话)。
  registerScheduleCreateTool(registry, deps, getSessionContext);
  registerScheduleUpdateTool(registry, deps, getSessionContext);
  // 前置检查脚本统一安装通道;host 未注入 hookScript 服务时内部自动跳过注册。
  registerScheduleSetPreRunHookTool(registry, deps);
  // pause / delete 注入 ctx:caller-ownership 豁免 —— agent 在任务 run 内
  // pause/delete 自己所属的 schedule 时,发起方这轮 run 不被 abort(见 delete.ts)。
  registerSchedulePauseTool(registry, deps, getSessionContext);
  registerScheduleResumeTool(registry, deps);
  registerScheduleRunNowTool(registry, deps);
  registerScheduleSilenceCurrentRunTool(registry, deps, getSessionContext);
  registerScheduleNotifyCurrentRunTool(registry, deps, getSessionContext);
  registerScheduleDeleteTool(registry, deps, getSessionContext);

  const call = createSchedulerCallHandler(
    registry,
    deps.withAccountDataAccess,
    getSessionContext,
    deps.authorizeCall,
  );
  return { registry, getSessionContext, call };
}

// Telegram sends reach a real person. Only the MCP tool path runs the Host's per-call approval
// policy; host-tools runtimes (plugins granted `scheduler`, desktop internals) authorize by
// category, so they never see or call these tools.
const MCP_ONLY_TOOLS: ReadonlySet<string> = new Set(TELEGRAM_DELIVERY_TOOL_NAMES);

function buildSchedulerHostTools(
  registry: SchedulerToolRegistry,
  call: HostToolRuntime['call'],
  close: () => Promise<void>,
): HostToolRuntime {
  return {
    list: () => registry.list()
      .filter(({ name }) => !MCP_ONLY_TOOLS.has(name))
      .map(({ name, category }) => ({ name, category })),
    describe: (name: string) => {
      const tool = MCP_ONLY_TOOLS.has(name) ? undefined : registry.get(name);
      return tool ? { name: tool.name, category: tool.category } : undefined;
    },
    call: (name, args, signal) => MCP_ONLY_TOOLS.has(name)
      ? Promise.resolve({ content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, code: 'PERMISSION_DENIED' }) }], isError: true })
      : call(name, args, signal),
    close,
  };
}

export function createSchedulerHostTools(
  deps: SchedulerMcpDeps,
  sessionCtx?: SchedulerMcpSessionCtx,
): HostToolRuntime {
  const { registry, call } = createSchedulerCore(deps, sessionCtx);
  return buildSchedulerHostTools(registry, call, async () => {});
}

export function createSchedulerMcpServer(
  deps: SchedulerMcpDeps,
  sessionCtx?: SchedulerMcpSessionCtx,
): HostToolMcpServer {
  const server = new McpServer({
    name: 'cindy_scheduler',
    version: '1.0.0',
  });
  const { registry, getSessionContext, call } = createSchedulerCore(deps, sessionCtx);

  registerListToolsEntry(server, registry, deps.withAccountDataAccess, getSessionContext);
  registerCallToolEntry(server, call);

  return Object.assign(server, { hostTools: buildSchedulerHostTools(registry, call, () => server.close()) });
}
