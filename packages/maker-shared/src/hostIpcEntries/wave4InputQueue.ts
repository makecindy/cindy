import type { HostIpcEntry } from '../hostIpcRegistry.js';

const native = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', nativeOnly: true,
  documentScope: 'connection', access: 'write', awaitsAcceptedWork: true, result: { type: 'json' } } as const;
const id = { type: 'string', nonBlank: true } as const;
const flag = { type: 'boolean' } as const;
const opts = { type: 'json', optional: true } as const;

export const WAVE4_INPUT_QUEUE_IPC: readonly HostIpcEntry[] = [
  { ...native, channel: 'maker:input:cancel-usage-limit-wait', params: [id, opts] },
  { ...native, channel: 'maker:input:clear-session', params: [id, { type: 'string', optional: true }] },
  { ...native, channel: 'maker:input:compact', params: [id, { type: 'json' }, opts] },
  { ...native, channel: 'maker:input:set-edit-lock', params: [id, id, flag, opts] },
  { ...native, channel: 'maker:input:set-interaction-lock', params: [id, id, flag, opts] },
  { ...native, channel: 'maker:input:update-content', params: [id, id, { type: 'json' }, opts] },
  { ...native, channel: 'maker:input:update-text', params: [id, id, { type: 'string' }, opts, opts, opts] },
];
