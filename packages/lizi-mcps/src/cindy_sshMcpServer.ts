import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { jsonObjectArg } from './json-object-arg.js';

import { InvalidArgsFeedback } from './shared/invalidArgs.js';
import { getLiziMcpSessionContext, resolveLiziMcpSessionContext, runWithLiziMcpSessionContext } from './session-context.js';
import { SshToolRegistry, type SshToolResult } from './ssh/registry.js';
import { errorPayload } from './ssh/_shared.js';
import {
  registerSshAddHostTool,
  registerSshManageHostTools,
  registerSshExecTool,
  registerSshHostStatusTool,
  registerSshListHostsTool,
  registerSshReloadConfigTool,
} from './ssh/index.js';
import type { LiziMcpSessionContext, SshMcpDeps } from './types.js';
import type { HostToolMcpServer, HostToolRuntime } from './host-tool-runtime.js';

const D_LIST_TOOLS =
  '探索 cindy_ssh 可用工具（渐进式发现入口）。不传 category → 返回所有类目+每个类目工具数量。' +
  '传 category=ssh → 返回该类目下所有工具的名称和简介。' +
  '用户要求 ssh 到某台机器执行命令 / 查看远端状态时，用本工具集（复用应用内已配置的 SSH 主机与认证），' +
  '不要用 Bash 手拼 ssh 命令行。可直接添加、编辑显示名和连接、删除本机主机配置，与「设置 → 远程连接」共用实现。' +
  '获取工具名后用 call_tool({name, args}) 执行。';

const D_CALL_TOOL =
  '调用 cindy_ssh 中的某个具体工具。先用 list_tools 拿工具名 + 简介，再用本工具执行。' +
  '错误码：' +
  '`HOST_NOT_FOUND` = 目标主机未配置（返回已配置清单；需要时用 ssh_add_host 添加）；' +
  '`HOST_ALREADY_EXISTS` = 添加时别名已存在；' +
  '`SSH_CONFIG_RELOAD_REQUIRED` = 配置已写入但未刷新，调用 ssh_reload_config；' +
  '`SSH_CONFIG_WRITE_FAILED` = 写入 SSH 配置失败，把 hint 转告用户；' +
  '`AMBIGUOUS_HOST` = hostname 命中多台，改用 alias；' +
  '`SSH_AUTH_FAILED` = 认证失败（确定性错误，不要重试，把 hint 转告用户）；' +
  '`SSH_AGENT_UNAVAILABLE` = 本机 SSH Agent 不可用（启动 Agent / ssh-add 后再试）；' +
  '`SSH_CONFIG_AUTH_UNSUPPORTED` = Cindy 暂不能安全复现该主机的部分 SSH 配置规则（确定性错误，不要重试）；' +
  '`SSH_CONNECT_FAILED` = 连接/执行失败；' +
  '`EXEC_TIMEOUT` = 命令超时（长任务改 nohup 后台跑再轮询）；' +
  '`INVALID_ARGS` = zod schema 校验失败（返回 schema 自纠）；' +
  '`INTERNAL` = 工具内部错误（如连接池不可用），不宜盲目重试，把 hint 转告用户。';

const CATEGORY_ENUM = ['ssh'] as const;

function sshAuthErrorPayload(errorCode: string, message: string): SshToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ ok: false, errorCode, data: { hint: message } }) }],
    isError: true,
  };
}

const AUTH_IPC_CODE_RE = /^\[([A-Z0-9_]+)\]\s*/;

function extractAuthorizedErrorCode(error: unknown, message: string): string {
  const ownCode = error && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined;
  if (typeof ownCode === 'string' && /^[A-Z0-9_]+$/.test(ownCode)) {
    return ownCode;
  }
  const bracketed = AUTH_IPC_CODE_RE.exec(message);
  if (bracketed?.[1]) {
    return bracketed[1];
  }
  if (message === 'OWNER_SCOPE_CHANGED') return 'OWNER_SCOPE_CHANGED';
  if (message === 'PERMISSION_DENIED') return 'PERMISSION_DENIED';
  if (message.includes('PRECONDITION_FAILED')) return 'PRECONDITION_FAILED';
  return 'INTERNAL';
}

async function authorizeSshCall(
  deps: SshMcpDeps,
  getContext: () => LiziMcpSessionContext | undefined,
  tool: string,
  args: Record<string, unknown>,
  run: () => Promise<SshToolResult>,
): Promise<SshToolResult> {
  const ctx = getContext();
  const invoke = () => (getLiziMcpSessionContext() !== undefined || !ctx ? run() : runWithLiziMcpSessionContext(ctx, run));
  if (!deps.authorizeCall) return invoke();
  const decision = await deps.authorizeCall({
    sessionId: ctx?.sessionId,
    sessionInstanceId: ctx?.sessionInstanceId,
    caller: ctx?.hostCaller,
    server: 'cindy_ssh',
    tool,
    args,
  });
  if (!decision.ok) return sshAuthErrorPayload(decision.errorCode, decision.message);
  if (!decision.run) return invoke();
  try {
    return await decision.run(invoke);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return sshAuthErrorPayload(extractAuthorizedErrorCode(error, message), message);
  }
}

function registerListToolsEntry(
  server: McpServer,
  getRegistry: () => SshToolRegistry,
  deps: SshMcpDeps,
  getContext: () => LiziMcpSessionContext | undefined,
): void {
  server.tool(
    'list_tools',
    D_LIST_TOOLS,
    {
      name: z.string().optional().describe('已发现的工具名；只读返回完整参数 schema，不执行操作。'),
      category: z
        .enum(CATEGORY_ENUM)
        .optional()
        .describe('工具类目。不传时返回所有类目概览。'),
    },
    async ({ category, name }) => authorizeSshCall(deps, getContext, 'list_tools', { category, name }, async () => {
      if (name) {
        const tool = getRegistry().get(name);
        const value = tool ? { ok: true, tool: { name: tool.name, description: tool.description,
          inputSchema: z.toJSONSchema(z.strictObject(tool.inputShape)) } }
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
                tools: tools.map((t) => ({ name: t.name, description: t.description })),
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
              })),
              hint: '用 list_tools({category}) 查看某类目下的工具列表',
            }),
          },
        ],
      };
    }),
  );
}

function registerCallToolEntry(
  server: McpServer,
  getRegistry: () => SshToolRegistry,
  deps: SshMcpDeps,
  getContext: () => LiziMcpSessionContext | undefined,
): void {
  server.tool(
    'call_tool',
    D_CALL_TOOL,
    {
      name: z
        .string()
        .describe('工具名，从 list_tools 获取（如 ssh_exec / ssh_list_hosts）'),
      args: jsonObjectArg('工具参数（JSON 对象）。不确定 schema 时可先传 {} 触发错误反馈。'),
    },
    async ({ name, args }) => authorizeSshCall(deps, getContext, name, args ?? {}, () => getRegistry().call(name, args)),
  );
}

function createSshRegistry(deps: SshMcpDeps, feedback?: InvalidArgsFeedback): SshToolRegistry {
  const registry = new SshToolRegistry(feedback);

  registerSshListHostsTool(registry, deps);
  registerSshHostStatusTool(registry, deps);
  registerSshExecTool(registry, deps);
  registerSshAddHostTool(registry, deps);
  registerSshReloadConfigTool(registry, deps);
  registerSshManageHostTools(registry, deps);

  return registry;
}

function buildSshHostTools(
  getRegistry: () => SshToolRegistry,
  deps: SshMcpDeps,
  getContext: () => LiziMcpSessionContext | undefined,
  close: () => Promise<void>,
): HostToolRuntime {
  return {
    list: () => getRegistry().list().map(({ name, category }) => ({ name, category })),
    describe: (name: string) => {
      const tool = getRegistry().get(name);
      return tool ? { name: tool.name, category: tool.category } : undefined;
    },
    call: (name: string, args?: Record<string, unknown>) =>
      authorizeSshCall(deps, getContext, name, args ?? {}, () => getRegistry().call(name, args)),
    close,
  };
}

export function createSshHostTools(
  deps: SshMcpDeps,
  getContext: () => LiziMcpSessionContext | undefined,
): HostToolRuntime {
  const registry = createSshRegistry(deps, new InvalidArgsFeedback(getContext));
  return buildSshHostTools(() => registry, deps, getContext, async () => {});
}

export function createSshMcpServer(deps: SshMcpDeps, sessionCtx?: LiziMcpSessionContext): HostToolMcpServer {
  const server = new McpServer({
    name: 'cindy_ssh',
    version: '1.0.0',
  });

  const getContext = () => (sessionCtx ? resolveLiziMcpSessionContext(sessionCtx) : getLiziMcpSessionContext());
  let cached: SshToolRegistry | undefined;
  const getRegistry = () => cached ??= createSshRegistry(deps);

  registerListToolsEntry(server, getRegistry, deps, getContext);
  registerCallToolEntry(server, getRegistry, deps, getContext);

  return Object.assign(server, { hostTools: buildSshHostTools(getRegistry, deps, getContext, () => server.close()) });
}
