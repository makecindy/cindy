import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const WAVE4_CREDENTIALS_IPC: readonly HostIpcEntry[] = [{
  channel: 'maker:llamacpp:files',
  contractVersion: 1,
  audience: ['local'],
  access: 'read',
  sender: 'trusted-app-renderer',
  nativeOnly: true,
  documentScope: 'connection',
  params: [{ type: 'string' }],
  result: {
    type: 'array',
    items: { type: 'object', properties: { name: { type: 'string' }, size: { type: 'number', integer: true } } },
  },
}, {
  channel: 'maker:lsp-mode:set',
  contractVersion: 1,
  audience: ['local'],
  access: 'write',
  sender: 'trusted-app-renderer',
  nativeOnly: true,
  documentScope: 'connection',
  params: [{ type: 'boolean' }],
  result: { type: 'object', properties: { effective: { type: 'string', enum: ['next-session'] } } },
}];
