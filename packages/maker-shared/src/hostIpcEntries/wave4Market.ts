import type { HostIpcEntry } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const nullable = { ...text, nullable: true } as const;
const count = { type: 'number', integer: true } as const;

export const WAVE4_MARKET_IPC: readonly HostIpcEntry[] = [{
  channel: 'plugin-market:list-sources',
  contractVersion: 1,
  audience: ['local'],
  access: 'read',
  sender: 'trusted-app-renderer',
  nativeOnly: true,
  documentScope: 'connection',
  params: [],
  result: {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        name: text, addedAt: text, lastSyncedAt: nullable, lastRevision: nullable,
        source: {
          type: 'oneOf',
          variants: [
            { type: 'object', properties: {
              type: { ...text, enum: ['git'] }, url: text, ref: { ...text, optional: true },
              sparsePaths: { type: 'array', items: text },
            } },
            { type: 'object', properties: { type: { ...text, enum: ['local'] }, path: text } },
          ],
        },
        pluginCount: count, skippedCount: count, unreadableCount: count,
        status: { ...text, enum: ['ok', 'error'] }, errorCode: nullable,
      },
    },
  },
}];
