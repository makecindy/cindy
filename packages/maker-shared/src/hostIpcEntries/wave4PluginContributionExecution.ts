import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';
import { CONTRIBUTION_PREPARED_RESULT, CONTRIBUTION_TRANSFER_RESULT } from './pluginAuthor.js';

const id: HostIpcSchema = { type: 'string', nonBlank: true, maxLength: 256 };
const write = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', nativeOnly: true,
  documentScope: 'connection', access: 'write', awaitsAcceptedWork: true } as const;
const packing = { ...write, timeoutMs: 120_000 } as const;

export const WAVE4_PLUGIN_CONTRIBUTION_EXECUTION_IPC = [
  { ...write, channel: 'plugin-contributions:discard', params: [id], result: { type: 'void' } },
  { ...packing, channel: 'plugin-contributions:prepare',
    params: [{ type: 'object', properties: {
      instanceId: id,
      expected: { type: 'object', optional: true, properties: {
        directory: { type: 'string', nonBlank: true, maxLength: 4096 }, approvalToken: id,
      } },
    } }],
    result: CONTRIBUTION_PREPARED_RESULT },
  { ...packing, channel: 'plugin-contributions:submit', params: [id], result: CONTRIBUTION_TRANSFER_RESULT },
] satisfies readonly HostIpcEntry[];
