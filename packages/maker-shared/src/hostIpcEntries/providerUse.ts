import type { HostIpcEntry } from '../hostIpcRegistry.js';

const local = { contractVersion: 1, nativeOnly: true, audience: ['local'], sender: 'trusted-app-renderer' } as const;
const json = { type: 'json' } as const;

export const PROVIDER_USE_IPC = [
  { ...local, access: 'write', channel: 'maker:provider-use:keys-act', params: [json], result: json },
  { ...local, access: 'write', channel: 'maker:provider-use:set-cell', params: [json], result: json },
  { ...local, access: 'write', channel: 'maker:provider-use:set-enabled',
    params: [{ type: 'object', properties: { enabled: { type: 'boolean' } } }], result: json },
  { ...local, access: 'read', channel: 'maker:provider-use:view', params: [], result: json },
] as const satisfies readonly HostIpcEntry[];
