import { z } from 'zod';
import {
  feishuPermissionGuidance,
  PersonalFeishuCardPermissionError,
  RepeatedScheduledFeishuPermissionError,
  ScheduledFeishuGroupPermissionError,
} from '@cindy/maker-shared/feishu-card-setup';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const label = z.union([z.string().max(16000), z.object({ text: z.string().max(16000), i18n: z.record(z.string(), z.string()) })]);
const name = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
const field = z.strictObject({ name, label, required: z.boolean().optional(),
  type: z.enum(['input', 'select', 'multiSelect', 'person', 'people', 'date', 'time', 'datetime', 'checkbox']),
  options: z.array(z.strictObject({ value: z.string(), label })).max(50).optional() });
const card = z.strictObject({ title: label.optional(), markdown: label.optional(),
  forms: z.array(z.strictObject({ name, fields: z.array(field).max(30) })).max(12).optional(),
  actions: z.array(z.strictObject({ name, label, mode: z.enum(['once', 'repeat']), form: name.optional() })).max(30).optional(),
  links: z.array(z.strictObject({ label, url: z.string().url() })).max(20).optional() });
const input = z.strictObject({
  op: z.enum(['create', 'update', 'stream', 'close']),
  operationId: z.string().min(1).max(128).describe('每个操作取一个不同标识。重试时沿用相同标识和参数。'),
  cardId: z.string().optional().describe('更新时提供发卡返回的标识。'),
  revision: z.number().int().positive().optional().describe('更新时取上次返回版本加一。'),
  card: card.optional().describe('可组合标题、正文、链接、独立或可重复按钮及具名表单。'), text: z.string().max(16000).optional().describe('stream 和 close 传当前完整文本。'),
  streaming: z.boolean().optional().describe('流式写入先 create(streaming=true)，再 stream、close，关闭成功后用 update 给同一卡片添加表单。'), expiresAt: z.number().int().positive().optional(),
  audience: z.union([z.strictObject({ kind: z.enum(['respondent', 'chat']) }),
    z.strictObject({ kind: z.literal('members'), openIds: z.array(z.string()).min(1).max(100) })]).optional().describe('默认由本轮应答人操作，提交作为原任务的普通输入。'),
});
export type FeishuCardToolInput = z.infer<typeof input>;
function cardErrorMessage(code: string, op: FeishuCardToolInput['op'], error: unknown) {
  if (error instanceof RepeatedScheduledFeishuPermissionError) {
    return op === 'create' ? '卡片没有发出。请用文字完成这次回复。' : '本次卡片操作未执行。请用文字补充最新结果。';
  }
  if (error instanceof ScheduledFeishuGroupPermissionError) {
    const outcome = op === 'create' ? '卡片没有发出。' : '本次卡片操作未执行。';
    const guidance = feishuPermissionGuidance(error.service, error.appId, error.permissions, 'group-membership');
    return `请告诉用户：${outcome}${guidance}请先用文字完成这次回复。`;
  }
  let notice: string;
  switch (code) {
    case 'CARD_SCHEDULE_NEEDS_CONFIRMATION':
      return '这项计划的飞书投递需要用户在计划详情确认。本次结果保留在任务内。';
    case 'CARD_SCHEDULE_TOPIC_UNAVAILABLE':
      return '本次卡片没有发出，因为无法确认原飞书话题的回复位置。请不要发到群主流。请告诉用户在目标话题里重新 @ 机器人，并将计划绑定到该话题对应的任务。';
    case 'CARD_SCHEDULE_UNSUPPORTED':
      return '当前服务端还不支持定时任务新建飞书卡片，请改用文字回复。';
    case 'CARD_SCOPE_UNAVAILABLE':
      if (op === 'create' && error instanceof Error && error.cause === 'NO_SCHEDULED_FEISHU_TARGET') return '请告诉用户：本次计划没有可用于发卡的飞书对话。请在目标飞书对话里让机器人创建计划，或在桌面编辑计划，选择「绑定已有任务」并选中该飞书对话对应的任务。';
      if (op !== 'create') return '请用文字补充最新结果，不要重试这次卡片操作。';
      return '只有正在进行的飞书 / Lark 对话可以新建交互卡片。本轮无法执行这次卡片操作，请直接用文字回复。';
    case 'CARD_GROUP_PERMISSION_MISSING_STORE_APP':
      return '卡片没有发出。请用文字完成这次回复，并告诉用户：机器人缺少查询群成员的权限，请联系 Cindy。';
    case 'CARD_GROUP_PERMISSION_MISSING_ORG_APP':
      return '卡片没有发出。请用文字完成这次回复，并告诉用户：机器人缺少查询群成员的权限。开通候选权限中的一项即可，建议管理员在 Cindy 企业后台的飞书机器人配置中，按指引开通「获取群组信息」（im:chat:readonly），并按飞书提示发布应用版本。';
    case 'CARD_PERMISSION_MISSING_STORE_APP':
      notice = '这个机器人暂时还不能发卡片（缺少卡片权限）。';
      break;
    case 'CARD_PERMISSION_MISSING_ORG_APP':
      notice = '这个飞书机器人还没开通“创建与更新卡片”权限，请企业管理员在飞书开发者后台开通，如有提示再发布新版本。';
      break;
    case 'CARD_PERMISSION_MISSING_PERSONAL_APP': {
      const app = error instanceof PersonalFeishuCardPermissionError ? error : undefined;
      return '请先用文字完成这次回复，并把下面的配置提示告诉用户。\n' +
        feishuPermissionGuidance(app?.service, app?.appId, app?.permissions ?? []);
    }
    default:
      if (code === 'CARD_DELIVERY_UNKNOWN' || code === 'CARD_SEND_UNKNOWN' || code === 'OUTCOME_UNKNOWN') return op === 'create'
        ? '卡片可能已经发出，请勿重发，用文字继续回复。'
        : '卡片可能已经更新，请勿重试，用文字补充最新结果。';
      if (op !== 'create') return '请用文字补充最新结果，不要重试这次卡片操作。';
      return '请勿重试同一张卡片，直接用文字回复；需要对方选择时用普通提问（ask_user_question）。';
  }
  return '请改用文字完成这次回复；需要对方选择时可改用普通提问（ask_user_question），并把下面这句告诉用户。\n' + notice + '普通对话不受影响，这次先用文字回复。';
}

export function registerFeishuCardTool(server: McpServer, run: (v: FeishuCardToolInput) => Promise<unknown>) {
  server.registerTool('interactive_card', {
    description: '在当前飞书对话里发交互卡片，也可由绑定了飞书对话的定时计划发到该对话。用于普通提问（ask_user_question）做不到的场景：一次填写多项的表单、可反复点击的按钮、会持续更新的卡片，或用户明确要求用卡片。简单的选择或确认用普通提问，普通回复直接发文字。',
    inputSchema: input,
  }, async args => {
    try { return { content: [{ type: 'text', text: JSON.stringify({ ok: true, data: await run(args) }) }] }; }
    catch (err) {
      const code = err instanceof Error && (/^FEISHU_\d{1,12}$/.test(err.message) || /^[A-Z_]+$/.test(err.message)) ? err.message : 'CARD_DELIVERY_UNKNOWN';
      const guidanceCode = err instanceof Error && err.cause === 'CARD_DELIVERY_UNKNOWN' ? 'CARD_DELIVERY_UNKNOWN' : code;
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, errorCode: code, message: cardErrorMessage(guidanceCode, args.op, err) }) }] };
    }
  });
}
