import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const owner: HostIpcSchema = { type: 'object', properties: {
  dataOwnerId: { type: 'string', nullable: true }, ownerGeneration: { type: 'number', integer: true },
} };
const result: HostIpcSchema = { type: 'object', properties: {
  initialized: { type: 'boolean' }, userPrompt: { type: 'string' }, revision: { type: 'string' }, acceptsLegacy: { type: 'boolean' },
} };

export const PERSONALIZATION_IPC: readonly HostIpcEntry[] = [
  { channel: 'personalization:device-save', contractVersion: 1, audience: ['local'], access: 'write', sender: 'trusted-app-renderer', awaitsAcceptedWork: true, params: [owner, { type: 'string', maxLength: 8000 }, { type: 'string', nonBlank: true }, { type: 'string', nonBlank: true, maxLength: 512 }, { type: 'string', nonBlank: true, maxLength: 64 }, { type: 'string', nonBlank: true, maxLength: 32 }], result },
  { channel: 'personalization:get', contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer', params: [owner], result },
  { channel: 'personalization:migrate', contractVersion: 1, audience: ['local'], access: 'write', sender: 'trusted-app-renderer', params: [owner, { type: 'string', nullable: true, maxLength: 16777216 }], result },
  { channel: 'personalization:profile-proof', contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer', params: [owner, { type: 'string', nonBlank: true, maxLength: 32 }], result: { type: 'object', properties: { proof: { type: 'string' } } } },
  { channel: 'personalization:save', contractVersion: 1, audience: ['local'], access: 'write', sender: 'trusted-app-renderer', params: [owner, { type: 'string', maxLength: 8000 }, { type: 'string', nonBlank: true }], result },
  { channel: 'personalization:web-save', contractVersion: 1, audience: ['local'], access: 'write', sender: 'trusted-app-renderer', awaitsAcceptedWork: true, params: [owner, { type: 'string', maxLength: 8000 }, { type: 'string', nonBlank: true }, { type: 'number', integer: true }, { type: 'string', nonBlank: true, maxLength: 32 }], result },
];
