import type { HostIpcEntry } from '../hostIpcRegistry.js';

const local = {
  contractVersion: 1, audience: ['local'], access: 'write', nativeOnly: true, timeoutMs: 120_000,
  sender: 'trusted-app-renderer', documentScope: 'connection', awaitsAcceptedWork: true,
  params: [], result: { type: 'json' },
} as const;
const transfer = { ...local, timeoutMs: 86_400_000 };
const model = { type: 'string', maxLength: 512 } as const;

export const MAKER_OLLAMA_IPC: readonly HostIpcEntry[] = [
  { ...local, channel: 'maker:local-model:abort', params: [{ type: 'string', enum: ['pause', 'cancel'] }, model] },
  { ...local, channel: 'maker:local-model:delete', params: [model] },
  { ...local, channel: 'maker:local-model:discard-paused', params: [model] },
  { ...local, channel: 'maker:local-model:ensure' },
  { ...transfer, channel: 'maker:local-model:install', params: [{ type: 'object', properties: { consent: { type: 'boolean' } } }] },
  { ...local, channel: 'maker:local-model:install-abort' },
  { ...local, channel: 'maker:local-model:list' },
  { ...transfer, channel: 'maker:local-model:pull', params: [model] },
  { ...local, channel: 'maker:local-model:start', timeoutMs: 240_000 },
  { ...local, channel: 'maker:local-model:status', access: 'read' },
];
