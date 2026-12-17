import type { HostIpcEntry } from '../hostIpcRegistry.js';

const boolean = { type: 'boolean' } as const;
const write = {
  audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write',
  contractVersion: 1, sender: 'trusted-app-renderer',
  result: { type: 'object', properties: {
    privacyConsentAccepted: boolean, analyticsEnabled: boolean, analyticsEnabledCustomized: boolean,
    allowed: boolean, legalTermsUpdateRequired: boolean,
  } },
} as const;

export const ANALYTICS_WRITES = [
  { ...write, channel: 'analytics:consent-accept', params: [] },
  { ...write, channel: 'analytics:legal-terms-accept', params: [] },
  { ...write, channel: 'analytics:settings-set-enabled', params: [boolean] },
  { ...write, channel: 'analytics:settings-reset-enabled', params: [] },
] as const satisfies readonly HostIpcEntry[];
