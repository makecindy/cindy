import { z } from 'zod';
import type { FeishuBotToolRegistry } from './cindy_feishuBotToolRegistry.js';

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
  card: card.optional(), text: z.string().max(16000).optional().describe('stream 和 close 传当前完整文本。'),
  streaming: z.boolean().optional(), expiresAt: z.number().int().positive().optional(),
  audience: z.union([z.strictObject({ kind: z.enum(['respondent', 'chat']) }),
    z.strictObject({ kind: z.literal('members'), openIds: z.array(z.string()).min(1).max(100) })]).optional(),
});
export type FeishuCardToolInput = z.infer<typeof input>;
export function registerFeishuCardTool(registry: FeishuBotToolRegistry, run: (v: FeishuCardToolInput) => Promise<unknown>) {
  registry.register({ name: 'task_card', category: 'bot', inputShape: input.shape,
    description: '仅向本轮飞书会话发卡；桌面任务仅在用户要求发到其飞书时，发给已绑定的机器人主人。其他 IM 会话调用会被拒绝。需要对方点选、填写表单或用户明确要求卡片时才用；普通回复、进度和通知直接发文字。展示、链接、独立或可重复按钮、具名表单可组合。流式先 create(streaming=true)，再 stream、close，关闭成功后 update 同一卡片添加表单。默认本轮应答人，提交作为原任务普通输入。',
    handler: async args => {
      try { return { content: [{ type: 'text', text: JSON.stringify({ ok: true, data: await run(args) }) }] }; }
      catch (err) {
        const code = err instanceof Error && /^[A-Z_]+$/.test(err.message) ? err.message : 'CARD_DELIVERY_UNKNOWN';
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, errorCode: code }) }] };
      }
    },
  });
}
