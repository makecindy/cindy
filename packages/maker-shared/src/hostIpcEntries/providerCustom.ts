/**
 * Registry entries for custom provider writes:
 * - `maker:provider:custom:create` / `:update` (config, keys?, options?)
 * - `maker:provider:custom:delete` / `:disconnect` (providerId, ownerScope?, options?)
 * Sorted by channel name.
 *
 * The connection config and the change options keep the embedded handler's own validation
 * (providerMutationCore.ts); the schema bounds what reaches it. A positional argument the
 * window left undefined before a later one arrives as null and means "not given".
 */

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
/** CustomProviderUpdateResult: saved, or a reload of busy local Codex tasks needs confirmation. */
const UPDATE_RESULT: HostIpcSchema = { type: 'json' };

// Each entry names its channel as a literal so the channel coverage scan (scripts/host-channel-coverage.mjs) sees it.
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
  { channel: 'maker:provider:custom:update', ...write([CONFIG, KEYS, OPTIONS]) },
];
