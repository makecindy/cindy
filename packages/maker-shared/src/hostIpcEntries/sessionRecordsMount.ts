import type { HostIpcEntry } from '../hostIpcRegistry.js';

const native = { audience: ['local'], sender: 'trusted-app-renderer', nativeOnly: true, contractVersion: 1 } as const;
const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const optionalText = { ...text, nullable: true };

export const SESSION_RECORDS_MOUNT_IPC = [
  { ...native, channel: 'maker:input:session-reference-capability', access: 'read', params: [],
    result: { type: 'object', properties: { supported: { type: 'boolean', literal: true }, version: number } } },
  { ...native, channel: 'maker:input:set-expanded', access: 'write', awaitsAcceptedWork: 'write',
    params: [{ ...text, nonBlank: true, maxLength: 256 }, { type: 'boolean' }, { type: 'object', optional: true,
      properties: { expectedClearBoundaryMs: { ...number, optional: true, nullable: true } } }], result: { type: 'json' } },
  { ...native, channel: 'maker:issues:snapshot-mine', access: 'read', params: [],
    result: { type: 'object', nullable: true, properties: { cachedAt: text,
      githubEnhancement: { type: 'object', nullable: true, properties: { login: text, source: text } },
      items: { type: 'array', maxItems: 200, items: { type: 'object', properties: { number, url: text, title: text,
        type: optionalText, state: text, createdAt: text, updatedAt: optionalText, commentCount: { ...number, nullable: true },
        sources: { type: 'array', items: text } } } } } } },
] as const satisfies readonly HostIpcEntry[];
