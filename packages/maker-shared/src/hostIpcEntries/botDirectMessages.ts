import type { HostIpcEntry } from '../hostIpcRegistry.js';

const id = { type: 'string', maxLength: 128 } as const;
const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const count = { ...number, integer: true } as const;

export const BOT_DIRECT_MESSAGES_IPC: readonly HostIpcEntry[] = [
  { channel: 'maker:bot-direct-message-thread:get', contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
    access: 'read', params: [id, id], result: { type: 'oneOf', variants: [
      { type: 'object', properties: { ok: { type: 'boolean', literal: true }, thread: { type: 'object', properties: {
        id: text, botAId: text, botAName: text, botBId: text, botBName: text,
        status: { type: 'string', enum: ['active', 'closed'] },
        closeReason: { type: 'string', enum: ['message-limit', 'idle-timeout'], nullable: true },
        messageCount: count, maxMessages: count, createdAt: number, updatedAt: number,
        closedAt: { ...number, nullable: true },
        messages: { type: 'array', items: { type: 'object', properties: {
          id: text, sequence: count, senderBotId: text, senderBotName: text, recipientBotId: text, recipientBotName: text,
          content: text, createdAt: number,
        } } },
      } } } },
      { type: 'object', properties: { ok: { type: 'boolean', literal: false }, errorCode: text, message: text } },
    ] } },
];
