import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

export const PROFILE_UPDATE_CHANNEL = 'profile:update';
export const PROFILE_AVATAR_MAX_BYTES = 5 * 1024 * 1024;
export const PROFILE_AVATAR_BASE64_LIMIT = 4 * Math.ceil(PROFILE_AVATAR_MAX_BYTES / 3);
export const PROFILE_UPDATE_BODY_LIMIT = PROFILE_AVATAR_BASE64_LIMIT + 4096;

const text = { type: 'string' } as const;
const object = (properties: Record<string, HostIpcSchema>) =>
  ({ type: 'object', properties }) as const;

export const PROFILE_IPC: readonly HostIpcEntry[] = [{
  channel: PROFILE_UPDATE_CHANNEL,
  contractVersion: 1,
  audience: ['local'],
  sender: 'trusted-app-renderer',
  access: 'write',
  awaitsAcceptedWork: true,
  timeoutMs: 120_000,
  params: [object({
    name: { ...text, nullable: true, maxLength: 512 },
    avatar: {
      type: 'oneOf',
      variants: [
        object({ type: { ...text, enum: ['keep', 'reset'] } }),
        object({
          type: { ...text, enum: ['set'] },
          data: { ...text, maxLength: PROFILE_AVATAR_BASE64_LIMIT },
          mimeType: { ...text, enum: ['image/png', 'image/jpeg'] },
        }),
      ],
    },
  })],
  result: object({ ok: { type: 'boolean', literal: true } }),
}];
