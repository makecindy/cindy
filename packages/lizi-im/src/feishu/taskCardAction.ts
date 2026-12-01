import { createHash } from 'node:crypto';

export interface FeishuTaskCardAction {
  cardId: string;
  action: string;
  formButton?: number;
  revision: number;
  eventKey: string;
  chatId: string;
  messageId: string;
  actorOpenId: string;
  fields: Record<string, unknown>;
}
export function readTaskCardAction(raw: unknown): FeishuTaskCardAction | 'invalid' | undefined {
  const data = raw as {
    header?: { event_id?: unknown }; event_id?: unknown; token?: unknown;
    context?: { open_chat_id?: unknown; open_message_id?: unknown }; operator?: { open_id?: unknown };
    action?: { name?: unknown; value?: { id?: unknown; cardId?: unknown; revision?: unknown; action?: unknown }; form_value?: unknown };
  } | null;
  const value = data?.action?.value;
  const label = data?.action?.name;
  const form = typeof label === 'string' && /^cindy_form_([0-9a-f]{48})_([1-9][0-9]{0,9})_([0-9]{1,2})$/.exec(label);
  if (!form && value?.id !== 'cindy:card') return;
  if (form && value !== undefined) return 'invalid';
  const id = data!.event_id ?? data!.header?.event_id ?? data!.token;
  const cardId = form ? form[1] : value?.cardId;
  const revision = form ? Number(form[2]) : value?.revision;
  const action = form ? '' : value?.action;
  const chatId = data!.context?.open_chat_id, messageId = data!.context?.open_message_id, actorOpenId = data!.operator?.open_id;
  const fields = data!.action?.form_value ?? {};
  const key = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256;
  if (!key(cardId) || typeof action !== 'string' || (!form && !key(action)) || !key(id) || !key(chatId) || !key(messageId) || !key(actorOpenId) ||
      typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 ||
      !fields || typeof fields !== 'object' || Array.isArray(fields)) return 'invalid';
  return { cardId, revision, action, ...(form ? { formButton: Number(form[3]) } : {}), chatId, messageId, actorOpenId,
    eventKey: createHash('sha256').update(id).digest('hex'), fields: fields as Record<string, unknown> };
}
