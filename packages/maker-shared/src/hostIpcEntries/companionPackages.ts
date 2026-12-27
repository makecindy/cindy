import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const local = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer' } as const;
const text = { type: 'string', nonBlank: true } as const;
const words = { type: 'string' } as const;
const count = { type: 'number', integer: true } as const;
const list = (items: HostIpcSchema) => ({ type: 'array', items } as const);
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const result = object({
  requestId: text, botId: text, canonicalSessionId: { ...text, optional: true },
  status: { ...text, enum: ['running', 'complete', 'needs-attention'] },
  checks: list(object({
    entryId: text, status: { ...text, enum: ['copied', 'verified', 'needs-attention', 'taken-over', 'paused'] },
    message: { ...words, optional: true }, progress: { ...object({ saved: count, total: count }), optional: true },
  })),
  saved: { type: 'boolean', optional: true }, savedEntryIds: { ...list(text), optional: true },
});
const copy = {
  name: words, description: words, welcome: words, bubble: words,
  capabilities: list(object({ icon: words, label: words })), skills: list(object({ name: words, description: words })),
  knowledge: list(object({ title: words, summary: words })), remembers: list(words),
  routines: list(object({ name: words, summary: words, cron: { ...words, optional: true } })),
  tools: list(object({ id: words, purpose: words })), itemNames: { type: 'record', values: words },
} as const;
const entry = object({
  packageId: text, packageVersion: text, packageHash: text, ...copy, avatar: words, requiredInputs: list(words),
  locales: { type: 'record', values: object(copy) }, installation: { ...result, optional: true },
});

export const COMPANION_PACKAGES_IPC: readonly HostIpcEntry[] = [
  { ...local, channel: 'companion-packages:invite', access: 'write', params: [{ type: 'object', properties: {
    packageId: { ...text, maxLength: 128 }, packageVersion: { ...text, maxLength: 64 }, packageHash: { ...text, maxLength: 64 },
    locale: { ...text, maxLength: 64, optional: true },
  } }], result },
  { ...local, channel: 'companion-packages:list', access: 'read', params: [], result: list(entry) },
  { ...local, channel: 'companion-packages:status', access: 'read', params: [{ ...text, maxLength: 100 }],
    result: { ...result, nullable: true } },
];
