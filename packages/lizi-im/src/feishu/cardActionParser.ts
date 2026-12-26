import { getScope } from './moduleScope.js';
import { canAnswerQuestion } from './outbound.js';

import { check as inWhitelist } from './ownerGuard.js';
import type { IMCardActionEvent } from '../types.js';

interface RawCardActionPayload {
  operator?: { open_id?: string };
  open_message_id?: string;
  open_chat_id?: string;
  context?: {
    open_message_id?: string;
    open_chat_id?: string;
  };
  action?: {
    value?: unknown;
    tag?: string;
  };
}

export interface ParseCardActionInput {
  raw: unknown;
}

export function parseCardAction(input: ParseCardActionInput): IMCardActionEvent | null {
  const data = input.raw as RawCardActionPayload;
  if (!data) return null;

  const senderId = data.operator?.open_id;
  const messageId = data.context?.open_message_id ?? data.open_message_id;
  const chatId = data.context?.open_chat_id ?? data.open_chat_id;
  if (!senderId || !messageId || !chatId) return null;


  const valueRaw = data.action?.value;
  if (!valueRaw || typeof valueRaw !== 'object') return null;
  const value = valueRaw as Record<string, unknown>;

  const id = typeof value.id === 'string' ? value.id : '';
  if (!id) return null;
  if (id.startsWith('aq:') ? (!canAnswerQuestion(messageId, senderId) || (!inWhitelist(senderId) && !getScope().guestsFor(chatId))) : !inWhitelist(senderId)) return null;

  const { id: _id, ...payload } = value;
  void _id;

  return {
    channelName: 'feishu',
    actorIsOwner: inWhitelist(senderId),
    actorId: senderId,
    senderId,
    chatId,
    messageId,
    buttonId: id,
    payload,
  };
}
