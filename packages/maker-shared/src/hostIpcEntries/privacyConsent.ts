import type { HostIpcEntry } from '../hostIpcRegistry.js';

const ticket = { type: 'string', maxLength: 36 } as const;
const consent = {
  audience: ['local'], nativeOnly: true, access: 'write',
  contractVersion: 1, sender: 'trusted-app-renderer',
  params: [{ type: 'object', properties: {
    role: { type: 'string', enum: ['main', 'secondary'] }, ticket, proof: { type: 'string', maxLength: 86 },
  } }],
  result: { type: 'object', properties: { ticket, committed: { type: 'boolean' } } },
} as const;
export const PRIVACY_CONSENT_IPC = [
  { ...consent, channel: 'analytics:consent-accept' },
  { ...consent, channel: 'analytics:legal-terms-accept' },
] as const satisfies readonly HostIpcEntry[];
