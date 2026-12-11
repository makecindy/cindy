import type { HostIpcEntry } from '../hostIpcRegistry.js';

const KIND = { type: 'string', enum: ['claude-code', 'codex', 'pi'] } as const;

export const MAKER_BINARY_VERSION_IPC: readonly HostIpcEntry[] = [{
  channel: 'maker:agent:binary-version',
  contractVersion: 1,
  audience: ['local'],
  access: 'read',
  sender: 'trusted-app-renderer',
  params: [KIND, {
    type: 'object',
    optional: true,
    properties: { checkLatest: { type: 'boolean', optional: true } },
  }],
  result: {
    type: 'object',
    properties: {
      kind: KIND,
      binaryPath: { type: 'string', nullable: true },
      version: { type: 'string', nullable: true },
      latestVersion: { type: 'string', nullable: true },
      updateAvailable: { type: 'boolean' },
      latestCheckFailed: { type: 'boolean' },
      error: { type: 'string', optional: true },
    },
  },
}];
