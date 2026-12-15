import type { HostIpcEntry } from '../hostIpcRegistry.js';

const verificationFields = { 'channel': { type: 'string', enum: ['sms', 'email'] }, maskedTarget: { type: 'string' } } as const;

const localRead = {
  contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection', params: [],
} as const;

export const WAVE4_ACCOUNT_SAFETY_IPC = [
  { ...localRead, channel: 'auth:account-deletion:get-availability', result: { type: 'oneOf', variants: [
    { type: 'object', properties: { success: { type: 'boolean', literal: true }, value: { type: 'object', properties: {
      available: { type: 'boolean' }, manualAppleRevocationRequired: { type: 'boolean' },
      verification: { optional: true, type: 'object', properties: verificationFields },
    } } } },
    { type: 'object', properties: { success: { type: 'boolean', literal: false }, code: { type: 'string' } } },
  ] } },
  { ...localRead, channel: 'auth:contact-change:get-availability', result: { type: 'object', properties: {
    available: { type: 'boolean' }, type: { type: 'string', enum: ['email', 'phone'], nullable: true },
  } } },
] as const satisfies readonly HostIpcEntry[];
