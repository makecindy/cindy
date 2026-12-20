import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const SELF_HOSTED_RELAY_HOST_COMMAND = 'self-hosted-relay:command';
export const SELF_HOSTED_RELAY_HOST_HANDOVER = 'self-hosted-relay:handover';

const base = {
  contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'write',
  nativeOnly: true, documentScope: 'connection',
} as const;
const id = { type: 'string', nonBlank: true, maxLength: 256 } as const;
const handBack = { type: 'string', enum: ['returned', 'unconfirmed', 'busy', 'not-found'] } as const;

export const SELF_HOSTED_RELAY_IPC = [
  {
    ...base, channel: SELF_HOSTED_RELAY_HOST_COMMAND, readActionField: 'type', readActions: ['state'],
    params: [{ type: 'json' }], result: { type: 'json' },
  },
  {
    ...base, channel: SELF_HOSTED_RELAY_HOST_HANDOVER, timeoutMs: 60_000,
    params: [{ type: 'oneOf', variants: [
      { type: 'object', properties: {
        action: { type: 'string', enum: ['take-over'] },
        port: { type: 'number', integer: true },
        proof: { type: 'object', properties: {
          status: { type: 'string', enum: ['released'] },
          handoverId: id,
          owner: id,
          lockFile: { type: 'string', nonBlank: true, maxLength: 4096 },
          releasedAt: { type: 'number' },
        } },
      } },
      { type: 'object', properties: { action: { type: 'string', enum: ['hand-back'] }, handoverId: id } },
    ] }],
    result: { type: 'object', properties: {
      status: { type: 'string', enum: [
        'running', 'returned', 'unconfirmed', 'busy', 'not-found', 'not-released', 'window-retired', 'held', 'stop-unconfirmed',
        'failed',
      ] },
      handoverId: { ...id, optional: true },
      generation: { type: 'number', integer: true, optional: true },
      returned: { type: 'object', optional: true, properties: { status: handBack, handoverId: { ...id, optional: true } } },
      code: { type: 'string', maxLength: 128, optional: true },
    } },
  },
] as const satisfies readonly HostIpcEntry[];
