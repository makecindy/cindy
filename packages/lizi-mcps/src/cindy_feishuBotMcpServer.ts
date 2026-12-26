import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { jsonObjectArg } from './json-object-arg.js';

import { FeishuBotToolRegistry, type FeishuBotToolResult } from './cindy_feishuBotToolRegistry';
import { registerFeishuCardTool, type FeishuCardToolInput } from './feishuCardTool.js';
import { registerFeishuLaneTools } from './cindy_feishuBotLaneTools.js';
import { registerManagedFeishuCardTools, type ManagedFeishuCardTools } from './cindy_feishuManagedCards.js';
import type { FeishuBotLaneScope, FeishuBotMcpHostDeps, FeishuReplyFileScope } from './types.js';

import descListTools from './prompts/cindy_feishu_bot/tools/list_tools.md?raw';
import descCallTool from './prompts/cindy_feishu_bot/tools/call_tool.md?raw';
import descSendFileToUser from './prompts/cindy_feishu_bot/tools/send_file_to_user.md?raw';
import descSendMessageToUser from './prompts/cindy_feishu_bot/tools/send_message_to_user.md?raw';

const D = {
  list_tools: descListTools.trim(),
  call_tool: descCallTool.trim(),
  send_file_to_user: descSendFileToUser.trim(),
  send_message_to_user: descSendMessageToUser.trim(),
} as const;

type FeishuBotToolDescriptions = { [K in keyof typeof D]: string };

export const SLACK_HOOK_SESSION_CHANNEL_NOTE =
  '\n\n⚠️ 当前是 Slack 会话:文字回复直接输出即可(会自动回贴到当前 Slack thread,无需工具);把文件发给用户是在最终回复文本里写 `[文件名](xdt-file:///绝对路径)`(文件须位于当前工作目录内),图片直接引用其地址 `![说明](本机图片绝对路径或 cindy-media://…)`,系统自动作为 Slack 附件发回,不要用本工具;仅当用户明确说「发飞书或 Lark / 通过飞书或 Lark 通知我」时才走该 IM 通道。';

export const TELEGRAM_HOOK_SESSION_CHANNEL_NOTE =
  '\n\n⚠️ 当前是 Telegram 会话:文字回复直接输出即可(会自动回贴到当前 Telegram 对话或回复链,无需工具);把文件发给用户是在最终回复文本里写 `[文件名](xdt-file:///绝对路径)`(文件须位于当前工作目录内),图片直接引用其地址 `![说明](本机图片绝对路径或 cindy-media://…)`,系统自动作为 Telegram 附件发回,不要用本工具;仅当用户明确说「发飞书或 Lark / 通过飞书或 Lark 通知我」时才走该 IM 通道。';

export const X_HOOK_SESSION_CHANNEL_NOTE =
  '\n\n⚠️ 当前是 X 会话:当前账号为付费账号,不受 280 个字符限制,无需针对当前渠道调整回答篇幅;文字回复直接输出即可(系统会自动发回当前 X 会话,无需工具);正文可以使用标题、列表、表格、普通段落或代码块组织内容,发布时会转换为纯文本;附件引用不受此限制。在 X 中除附件引用外,尽量避免输出其他 URL 链接,也不要解释或复述这些格式要求;把文件发给用户是在最终回复文本里写 `[文件名](xdt-file:///绝对路径)`(文件须位于当前工作目录内),图片直接引用其地址 `![说明](本机图片绝对路径或 cindy-media://…)`;仅当用户明确说「发飞书 / 飞书通知我」时才走飞书通道。';

export const FEISHU_HOOK_SESSION_CHANNEL_NOTE =
  '\n\n⚠️ 当前是飞书 / Lark 官方机器人会话:文字回复直接输出即可(会自动回复到当前飞书 / Lark 对话或话题,无需工具);把文件发给用户是在最终回复文本里写 `[文件名](xdt-file:///绝对路径)`(文件须位于当前工作目录内),图片直接引用其地址 `![说明](本机图片绝对路径或 cindy-media://…)`,系统自动作为附件发回,不要用本工具;本工具发往用户另行配置的个人飞书机器人,仅当用户明确要求通过个人机器人发送时才使用。';

export const WECOM_SESSION_CHANNEL_NOTE =
  '\n\n⚠️ 当前是企业微信会话:文字回复直接输出即可(会自动回复到当前企业微信会话,无需工具);把文件发给用户是在最终回复文本里写 `[文件名](xdt-file:///绝对路径)`(文件须位于当前工作目录内),图片直接引用其地址 `![说明](本机图片绝对路径或 cindy-media://…)`,系统自动作为企业微信附件发回,不要用本工具;仅当用户明确说「发飞书 / 飞书通知我」时才走飞书通道。';

const NOTE_BY_SOURCE: Record<string, string> = {
  'slack-hook': SLACK_HOOK_SESSION_CHANNEL_NOTE,
  telegram: TELEGRAM_HOOK_SESSION_CHANNEL_NOTE,
  wecom: WECOM_SESSION_CHANNEL_NOTE,
  x: X_HOOK_SESSION_CHANNEL_NOTE,
  'feishu-hook': FEISHU_HOOK_SESSION_CHANNEL_NOTE,
};

function buildDescriptions(sessionSource: string | undefined): FeishuBotToolDescriptions {
  const note =
    sessionSource !== undefined && Object.hasOwn(NOTE_BY_SOURCE, sessionSource)
      ? NOTE_BY_SOURCE[sessionSource]
      : undefined;
  if (note === undefined) return D;
  return {
    list_tools: D.list_tools + note,
    call_tool: D.call_tool + note,
    send_file_to_user: D.send_file_to_user + note,
    send_message_to_user: D.send_message_to_user + note,
  };
}

const FEISHU_MESSAGE_MAX_CHARS = 30_000;

const RULES: Record<string, string> = {};

/**
 * MCP-server-side deps. The MCP layer never touches `getOwnerOpenId` directly
 * — the provider closure (in providers.ts) already collapses "current session
 * chatId or bot owner fallback" into a single `getChatId` result. So this
 * interface omits the host-only accessor and adds the resolved closure.
 */
export type FeishuBotMcpDeps = Omit<FeishuBotMcpHostDeps,
  'getOwnerOpenId' | 'readLaneScope' | 'readReplyFileScope' | 'interactiveCard' | 'hasScheduledCardDelivery'
> & {
  interactiveCard?: (input: FeishuCardToolInput) => Promise<unknown>;
  hasScheduledCardDelivery?: () => boolean;
  managedCards?: ManagedFeishuCardTools;
  getLaneScope?: () => FeishuBotLaneScope | null;
  getReplyFileScope?: () => FeishuReplyFileScope | null;
  getChatId: () => string | null | undefined | Promise<string | null | undefined>;
  sessionSource?: string;
};

function buildJsonResult(payload: unknown, isError = false): FeishuBotToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function isImageExt(absPath: string): boolean {
  const m = absPath.toLowerCase().match(/\.([a-z0-9]+)$/);
  if (!m) return false;
  return ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(m[1]);
}

function registerSendFileToUser(
  registry: FeishuBotToolRegistry,
  deps: FeishuBotMcpDeps,
  d: FeishuBotToolDescriptions,
): void {
  registry.register({
    name: 'send_file_to_user',
    category: 'bot',
    description: d.send_file_to_user,
    inputShape: {
      absPath: z
        .string()
        .min(1)
        .describe('本地绝对路径(必填)。Windows 反斜杠或正斜杠都行;Unix 必须 / 开头'),
      displayName: z
        .string()
        .optional()
        .describe('发送给用户看到的文件名,默认用 basename(absPath)'),
    },
    handler: async ({ absPath, displayName }) => {
      const chatId = await deps.getChatId();
      if (!chatId) {
        return buildJsonResult(
          {
            ok: false,
            errorCode: 'NO_CHAT_CONTEXT',
            error: `既没有当前飞书 / Lark session 的 chatId,bot 也没有绑定过 owner(用户从未私聊过 bot)。请让用户先在已配置的 IM 服务里私聊机器人一次完成绑定,再重试。`,
          },
          true,
        );
      }

      const result = await deps.sendFile(chatId, absPath, displayName);

      if (!result.ok) {
        const codeMap: Record<string, string> = {
          NOT_FOUND: 'FILE_NOT_FOUND',
          EMPTY: 'FILE_EMPTY',
          TOO_LARGE: 'FILE_TOO_LARGE',
          UPLOAD_FAIL: 'UPLOAD_FAILED',
          SEND_FAIL: 'SEND_FAILED',
        };
        const errorCode = codeMap[result.reason ?? ''] ?? 'SEND_FAILED';
        return buildJsonResult(
          {
            ok: false,
            errorCode,
            error: result.reason ?? 'unknown',
            request: { absPath, displayName },
          },
          true,
        );
      }

      return buildJsonResult({
        ok: true,
        sent: {
          absPath,
          displayName: result.reason ?? displayName,
          kind: isImageExt(absPath) ? 'image' : 'file',
        },
      });
    },
  });
}

function registerSendMessageToUser(
  registry: FeishuBotToolRegistry,
  deps: FeishuBotMcpDeps,
  d: FeishuBotToolDescriptions,
): void {
  registry.register({
    name: 'send_message_to_user',
    category: 'bot',
    description: d.send_message_to_user,
    inputShape: {
      text: z
        .string()
        .min(1)
        .max(FEISHU_MESSAGE_MAX_CHARS)
        .describe(
          `markdown 正文(必填,${FEISHU_MESSAGE_MAX_CHARS} 字符上限)。飞书 / Lark lark_md 支持 **bold** / _italic_ / \`code\` / 链接 / 列表 / > 引用 / # 标题。`,
        ),
    },
    handler: async ({ text }) => {
      const chatId = await deps.getChatId();
      if (!chatId) {
        return buildJsonResult(
          {
            ok: false,
            errorCode: 'NO_CHAT_CONTEXT',
            error: `既没有当前飞书 / Lark session 的 chatId,bot 也没有绑定过 owner(用户从未私聊过 bot)。请让用户先在已配置的 IM 服务里私聊机器人一次完成绑定,再重试。`,
          },
          true,
        );
      }

      if (text.trim().length === 0) {
        return buildJsonResult(
          {
            ok: false,
            errorCode: 'EMPTY_TEXT',
            error: 'text 为空或纯空白,不发送',
          },
          true,
        );
      }

      const result = await deps.sendMessage(chatId, text);

      if (!result.ok) {
        const codeMap: Record<string, string> = {
          SEND_FAIL: 'SEND_FAILED',
        };
        const errorCode = codeMap[result.reason ?? ''] ?? 'SEND_FAILED';
        return buildJsonResult(
          {
            ok: false,
            errorCode,
            error: result.reason ?? 'unknown',
          },
          true,
        );
      }

      return buildJsonResult({
        ok: true,
        messageId: result.messageId,
        ...(result.sessionLinked !== undefined ? { sessionLinked: result.sessionLinked } : {}),
        ...(result.sessionLinked === false ? {
          warning: '消息已发送，但回复关联保存失败；不要重新发送这条消息。请告知用户在 Cindy 原任务中继续。',
        } : {}),
      });
    },
  });
}

const CATEGORY_ENUM = ['bot'] as const;

function registerListToolsEntry(
  server: McpServer,
  registry: FeishuBotToolRegistry,
  d: FeishuBotToolDescriptions,
): void {
  server.tool(
    'list_tools',
    d.list_tools,
    {
      category: z.enum(CATEGORY_ENUM).optional().describe('工具类目。不传时返回所有类目概览。'),
    },
    async ({ category }) => {
      if (category) {
        const tools = registry.list(category);
        const ruleKeys = registry.collectRuleKeys(category);
        const bundledRules: Record<string, string> = {};
        for (const key of ruleKeys) {
          const body = RULES[key];
          if (body) bundledRules[key] = body;
        }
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
                  ...(t.rules && t.rules.length > 0 ? { rules: t.rules } : {}),
                })),
                ...(Object.keys(bundledRules).length > 0 ? { rules: bundledRules } : {}),
                hint: '调用具体工具用 call_tool({name, args})。每个 tool 的 rules 数组列出它必须遵守的共享规则键,完整规则在顶层 rules 字段。',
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
              })),
              hint: '用 list_tools({category}) 查看某类目下的工具列表',
            }),
          },
        ],
      };
    },
  );
}

function registerCallToolEntry(
  server: McpServer,
  registry: FeishuBotToolRegistry,
  d: FeishuBotToolDescriptions,
): void {
  server.tool(
    'call_tool',
    d.call_tool,
    {
      name: z.string().describe('工具名,从 list_tools 获取(如 send_file_to_user)'),
      args: jsonObjectArg('工具参数(JSON 对象)。不确定 schema 时可先传 {} 触发错误反馈。'),
    },
    async ({ name, args }) => registry.call(name, args),
  );
}

export function createFeishuBotMcpServer(deps: FeishuBotMcpDeps): McpServer {
  const server = new McpServer({
    name: 'cindy_feishu_bot',
    version: '1.0.0',
  });

  const d = buildDescriptions(deps.sessionSource);
  const registry = new FeishuBotToolRegistry();
  registerSendFileToUser(registry, deps, d);
  registerSendMessageToUser(registry, deps, d);
  if (deps.managedCards) registerManagedFeishuCardTools(
    registry, deps.managedCards, d.send_message_to_user.slice(D.send_message_to_user.length),
  );

  if (deps.interactiveCard) registerFeishuCardTool(server, deps.interactiveCard);
  registerListToolsEntry(server, registry, d);
  registerCallToolEntry(server, registry, d);
  if (deps.getLaneScope) registerFeishuLaneTools(server, deps.getLaneScope, deps.getReplyFileScope, deps.hasScheduledCardDelivery);

  return server;
}

export function createFeishuCardOnlyMcpServer(interactiveCard: (input: FeishuCardToolInput) => Promise<unknown>) {
  const server = new McpServer({ name: 'cindy_feishu_bot', version: '1.0.0' });
  registerFeishuCardTool(server, interactiveCard);
  return server;
}
