import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const MAKER_PROJECT_AUTOMATION_IPC: readonly HostIpcEntry[] = [{
  channel: 'maker:project-automation:list-consents',
  contractVersion: 1,
  audience: ['local'],
  access: 'read',
  sender: 'trusted-app-renderer',
  nativeOnly: true,
  params: [],
  result: { type: 'array', items: { type: 'object', properties: {
    workingDir: { type: 'string' },
    consentedAt: { type: 'number' },
    configHash: { type: 'string' },
  } } },
}];
