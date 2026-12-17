import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const CONFIG: HostIpcSchema = { type: 'json' };
const KEYS: HostIpcSchema = {
  type: 'record', values: { type: 'string', maxLength: 16_384 }, maxEntries: 3, maxKeyLength: 32,
  optional: true, nullable: true,
};
const OPTIONS: HostIpcSchema = { type: 'json', optional: true, nullable: true };
const PROVIDER_ID: HostIpcSchema = { type: 'string', nonBlank: true, maxLength: 256 };
const OWNER_SCOPE: HostIpcSchema = {
  type: 'object',
  optional: true,
  nullable: true,
  properties: {
    dataOwnerId: { type: 'string', nullable: true },
    ownerGeneration: { type: 'number', integer: true },
  },
};
const UPDATE_RESULT: HostIpcSchema = { type: 'json' };

const write = (params: readonly HostIpcSchema[]): Omit<HostIpcEntry, 'channel'> => ({
  contractVersion: 1,
  audience: ['local'],
  access: 'write',
  sender: 'trusted-app-renderer',
  params,
  result: UPDATE_RESULT,
});

export const PROVIDER_CUSTOM_IPC: readonly HostIpcEntry[] = [
  { channel: 'maker:provider:custom:create', ...write([CONFIG, KEYS, OPTIONS]) },
  { channel: 'maker:provider:custom:delete', ...write([PROVIDER_ID, OWNER_SCOPE, OPTIONS]) },
  { channel: 'maker:provider:custom:disconnect', ...write([PROVIDER_ID, OWNER_SCOPE, OPTIONS]) },
  { channel: 'maker:provider:custom:update', ...write([CONFIG, KEYS, OPTIONS]), documentScope: 'connection',
    documentScopeWhen: ([, , options]) => {
      const receipts = (options as { listingReceipts?: unknown } | undefined)?.listingReceipts;
      return receipts !== null && typeof receipts === 'object' && Object.keys(receipts).length > 0;
    } },
];
