import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const MAKER_INPUT_EDIT_IPC: readonly HostIpcEntry[] = [{
  channel: 'maker:input:merge',
  audience: ['local'],
  contractVersion: 1,
  access: 'write',
  sender: 'trusted-app-renderer',
  params: [
    { type: 'string' }, { type: 'array', items: { type: 'string' } },
    { type: 'object', optional: true, properties: {
      expectedClearBoundaryMs: { type: 'number', nullable: true, optional: true },
    } },
  ],
  result: { type: 'json' },
}, {
  channel: 'maker:input:move',
  audience: ['local'],
  contractVersion: 1,
  access: 'write',
  sender: 'trusted-app-renderer',
  params: [
    { type: 'string' }, { type: 'string' }, { type: 'number' },
    { type: 'object', optional: true, properties: {
      expectedClearBoundaryMs: { type: 'number', nullable: true, optional: true },
    } },
  ],
  result: { type: 'json' },
}];
