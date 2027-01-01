import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const PROVIDER_SHARE_HOST_COMMAND = 'provider-share:command';
export const PROVIDER_SHARE_HOST_EXPORT_ROSTER = 'provider-share:export-roster';

export const PROVIDER_SHARE_HOST_COMMAND_ACTIONS = [
  'get-fast-policy', 'set-fast-policy', 'get-model-access', 'set-model-access',
  'get-member-token-limit', 'set-member-token-limit', 'get-owner-token-limit', 'set-owner-token-limit', 'get-visibility', 'set-visibility',
  'quota-account', 'insights', 'get-run-limits', 'reset-run-limits', 'set-run-limits', 'owned', 'shared-provider-ids',
  'own-usage', 'usage-history', 'create-link', 'revoke-link', 'approve', 'reject', 'set-member', 'set-member-note', 'reshare-decide',
  'received', 'retry-model-catalog', 'received-snapshot', 'preview', 'send-request', 'get-request', 'withdraw', 'accept-invitation', 'leave',
  'get-credential-consent', 'set-credential-consent', 'get-custody', 'set-custody',
] as const;

export const PROVIDER_SHARE_HOST_READ_ACTIONS = ['get-visibility', 'get-run-limits'] as const;

export function isProviderShareHostCommandAction(value: unknown): boolean {
  return (PROVIDER_SHARE_HOST_COMMAND_ACTIONS as readonly unknown[]).includes(value);
}

const base = {
  contractVersion: 1, audience: ['local'], nativeOnly: true, documentScope: 'connection', sender: 'trusted-app-renderer',
} as const;
const text = { type: 'string' } as const;

export const PROVIDER_SHARE_IPC = [
  {
    ...base, channel: PROVIDER_SHARE_HOST_COMMAND, access: 'write', readActions: PROVIDER_SHARE_HOST_READ_ACTIONS,
    params: [{ type: 'json' }], result: { type: 'json' },
  },
  {
    ...base, channel: PROVIDER_SHARE_HOST_EXPORT_ROSTER, access: 'read',
    params: [
      { type: 'string', nonBlank: true, maxLength: 256 },
      { type: 'object', properties: {
        dataOwnerId: { type: 'string', nonBlank: true, maxLength: 512 }, ownerGeneration: { type: 'number', integer: true },
      } },
    ],
    result: { type: 'object', properties: {
      providerId: text, generation: text, membership: text,
      rows: { type: 'array', items: { type: 'object', properties: {
        shareId: text, memberId: text, displayName: text, note: text, status: text,
      } } },
    } },
  },
] as const satisfies readonly HostIpcEntry[];
