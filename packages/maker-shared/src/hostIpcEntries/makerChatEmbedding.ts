import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const OWNER_STAMP_PARAM: HostIpcSchema = {
  type: 'object',
  properties: {
    dataOwnerId: { type: 'string', nullable: true },
    ownerGeneration: { type: 'number', integer: true },
  },
};

const CHAT_EMBEDDING_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean' },
    isCustomized: { type: 'boolean' },
    defaultEnabled: { type: 'boolean' },
    configuredEnabled: { type: 'boolean' },
    available: { type: 'boolean' },
  },
};

export const MAKER_CHAT_EMBEDDING_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:chat-embedding:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: CHAT_EMBEDDING_RESULT,
  },
  {
    channel: 'maker:chat-embedding:reset',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [OWNER_STAMP_PARAM],
    result: CHAT_EMBEDDING_RESULT,
  },
  {
    channel: 'maker:chat-embedding:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'boolean' }, OWNER_STAMP_PARAM],
    result: CHAT_EMBEDDING_RESULT,
  },
];
