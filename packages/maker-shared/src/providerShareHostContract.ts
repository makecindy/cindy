import type { HostIpcEntry } from './hostIpcRegistry.js';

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

export const PROVIDER_SHARE_HOST_CONTRACT_NOTES = {
  dormant: 'Host 分享入口与桌面半边共用的唯一合同，目前没有登记。合同一登记，客户端模式的桌面就会退役旧分享运行时，所以前置未齐时只由休眠装配和测试引用。',
  placement: '不放进 hostIpcEntries 目录：渠道统计把该目录下的每个文件都算作已声明合同，提前放进去会让 provider-share:command 只靠改分类就离开 A。',
  registration: '登记时两条通道同一个数组一起进：本文件移入 hostIpcEntries，HOST_IPC_FAMILIES 与 Host 装配清单同包加入 provider-share，指纹锁移到 fingerprints/provider-share.json。',
} as const;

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
