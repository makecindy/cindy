import type { HostIpcEntry } from '../hostIpcRegistry.js';

const id = { type: 'string', maxLength: 128 } as const;
const text = { type: 'string' } as const;

export const BOT_DIRECT_MESSAGES_IPC: readonly HostIpcEntry[] = [
  { channel: 'maker:bot-direct-message-thread:get', contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
    access: 'read', params: [id, id], result: { type: 'oneOf', variants: [
      { type: 'object', properties: { ok: { type: 'boolean', literal: true }, thread: { type: 'json' } } },
      { type: 'object', properties: { ok: { type: 'boolean', literal: false }, errorCode: text, message: text } },
    ] } },
];
