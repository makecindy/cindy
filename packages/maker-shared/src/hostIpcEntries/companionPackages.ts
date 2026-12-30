import { companionImportCategories } from '../companionImport.js';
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

const flag = { type: 'boolean' } as const;
const optional = <T extends HostIpcSchema>(schema: T) => ({ ...schema, optional: true } as const);
const requestId = { ...text, maxLength: 100 } as const;
const source = object({ id: text, kind: { ...text, enum: ['hermes', 'openclaw', 'grok-bot'] }, name: words });
const preview = object({
  id: text, source, name: words, avatarImageBase64: optional(words),
  entries: list(object({
    id: text, category: { ...text, enum: companionImportCategories }, name: words, description: optional(words), selected: flag,
    enabled: optional(flag), dependsOn: optional(list(text)), exclusiveWith: optional(list(text)), issues: optional(list(text)),
    platform: optional({ ...text, enum: ['telegram', 'discord', 'feishu', 'wecom', 'dingtalk'] }), owner: optional(words),
  })),
  selectionRanges: optional(flag), selectionChunks: optional(flag),
});
const selection = object({
  previewId: { ...text, maxLength: 128 }, requestId, name: words, avatarImageBase64: optional(words), entryIds: list(text),
  entryRanges: optional(list(list(count))), takeover: flag, deferSetup: optional(flag),
});
const importing = { ...local, access: 'read', timeoutMs: 300_000 } as const;

export const COMPANION_PACKAGES_IPC: readonly HostIpcEntry[] = [
  { ...importing, channel: 'companion-import:grok-bot-guide', params: [], result: object({ installed: flag, canOpenApp: flag, prompt: words }) },
  { ...importing, channel: 'companion-import:import-grok-bot-text', params: [words], result: list(source) },
  { ...importing, channel: 'companion-import:pick-grok-bot-file', nativeOnly: true,
    params: [object({ filePath: { ...text, maxLength: 32_768 } })], result: list(source) },
  { ...importing, channel: 'companion-import:preview', params: [{ ...text, maxLength: 128 }], result: preview },
  { ...importing, channel: 'companion-import:sources', params: [], result: list(source) },
  { ...importing, channel: 'companion-import:start', access: 'write', params: [selection], result },
  { ...local, channel: 'companion-import:status', access: 'read', params: [requestId], result: { ...result, nullable: true } },
  { ...local, channel: 'companion-packages:invite', access: 'write', params: [{ type: 'object', properties: {
    packageId: { ...text, maxLength: 128 }, packageVersion: { ...text, maxLength: 64 }, packageHash: { ...text, maxLength: 64 },
    locale: { ...text, maxLength: 64, optional: true },
  } }], result },
  { ...local, channel: 'companion-packages:list', access: 'read', params: [], result: list(entry) },
  { ...local, channel: 'companion-packages:status', access: 'read', params: [requestId],
    result: { ...result, nullable: true } },
];
