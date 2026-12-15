import type { HostIpcEntry } from '../hostIpcRegistry.js';

const bytes = { type: 'number' } as const;
const flag = { type: 'boolean' } as const;
const nullableString = { type: 'string', nullable: true } as const;

export const WAVE4_PLUGIN_INTERACTION_IPC = [{
  channel: 'ghosts:library-overview', access: 'read', audience: ['local'], sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection', contractVersion: 1,
  params: [{ type: 'string', nonBlank: true, maxLength: 256 }],
  result: { type: 'object', properties: {
    supported: flag, state: { type: 'string', enum: ['ready', 'readonly', 'unavailable'] },
    reason: nullableString, location: { type: 'string', enum: ['default', 'custom'] }, customCandidate: nullableString,
    usedBytes: bytes, fileCount: { type: 'number' }, diskFreeBytes: { ...bytes, nullable: true },
    softLimitBytes: bytes, softLimitExceeded: flag, orphaned: flag, legacyLibraryInUse: flag,
    legacyLibrary: { type: 'object', nullable: true, properties: {
      usedBytes: bytes, fileCount: { type: 'number' }, provenance: { type: 'string', enum: ['uninstalled', 'unknown'] },
    } },
  } },
}] as const satisfies readonly HostIpcEntry[];
