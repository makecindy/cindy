import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const PROVIDER_DIRECTORY_IPC = [{
  channel: 'maker:provider-share:received-catalogs',
  audience: ['local'], nativeOnly: true, documentScope: 'connection', sender: 'trusted-app-renderer',
  access: 'read', contractVersion: 1,
  params: [{ type: 'object', optional: true, properties: {
    includeCatalog: { type: 'boolean', optional: true },
    capabilities: { type: 'array', optional: true, maxItems: 64, items: { type: 'string', nonBlank: true, maxLength: 128 } },
  } }],
  result: { type: 'object', properties: {
    ready: { type: 'boolean' }, shares: { type: 'array', items: { type: 'json' } },
  } },
}] as const satisfies readonly HostIpcEntry[];
