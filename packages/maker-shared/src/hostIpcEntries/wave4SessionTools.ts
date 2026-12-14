import type { HostIpcEntry } from '../hostIpcRegistry.js';

const native = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection' } as const;
const text = { type: 'string' } as const;
const integer = { type: 'number', integer: true } as const;
const feedback = { question: text, answer: text, title: text, body: text, locale: text };
export const WAVE4_SESSION_TOOLS_IPC: readonly HostIpcEntry[] = [
  { ...native, channel: 'maker:help:feedback:create', access: 'write', awaitsAcceptedWork: true,
    params: [{ type: 'object', properties: feedback }], result: { type: 'object', properties: { ...feedback, id: text, createdAt: text } } },
  { ...native, channel: 'maker:maker-memory:reset', access: 'write', awaitsAcceptedWork: true, params: [],
    result: { type: 'object', properties: { removedCount: integer } } },
];
