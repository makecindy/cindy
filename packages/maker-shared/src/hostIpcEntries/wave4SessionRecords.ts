import type { HostIpcEntry } from '../hostIpcRegistry.js';
import { COMPOSER_DRAFTS_IPC } from './composerDrafts.js';

const local = {
  audience: ['local'], contractVersion: 1, sender: 'trusted-app-renderer', nativeOnly: true,
  documentScope: 'connection', access: 'write',
} as const;
const text = { type: 'string' } as const;
const nullableText = { ...text, nullable: true } as const;
const id = { ...text, nonBlank: true } as const;
const number = { type: 'number' } as const;
const bool = { type: 'boolean' } as const;
const job = {
  type: 'object', properties: {
    requestId: id, status: { ...text, enum: ['running', 'done', 'cancelled'] },
    startedAt: number, finishedAt: { ...number, nullable: true },
    items: { type: 'array', items: { type: 'object', properties: {
      key: text, source: text, title: text, status: text, step: nullableText, messagesWritten: number,
      mode: nullableText, harness: nullableText, harnessLabel: { ...nullableText, optional: true },
      issue: nullableText, sessionId: nullableText,
    } } },
  },
} as const;
const scan = {
  type: 'object', properties: {
    candidates: { type: 'array', items: { type: 'object', properties: {
      key: text, source: text, id: text, title: text, cwd: nullableText, groupKey: text, groupName: text,
      groupPath: nullableText, dialogue: bool, updatedAt: number, archived: bool, sizeBytes: number,
      missingDir: { ...bool, nullable: true }, hidden: nullableText, unsupportedVersion: nullableText,
    } } },
    hiddenCounts: { type: 'object', properties: { cindy: number, temp: number, internal: number, imported: number } },
    sources: { type: 'array', items: { type: 'object', properties: { id: text, label: text, count: number } } },
    sourceErrors: { type: 'array', items: { type: 'object', properties: { id: text, message: text } } },
    scannedAt: number,
  },
} as const;

const originalFailure = { issue: nullableText, detail: nullableText } as const;

const outboxWrite = { ...local, awaitsAcceptedWork: 'write' } as const;
const outboxSession = { ...text, nonBlank: true, maxLength: 160 } as const;
const outboxRemoval = { type: 'object', properties: {
  sessionId: outboxSession, clientId: { ...text, nonBlank: true, maxLength: 128 },
  kind: { ...text, enum: ['message', 'creation'], optional: true },
} } as const;

export const WAVE4_SESSION_RECORDS_IPC = [
  { ...local, channel: 'desktop:remote-outbox:list', params: [], result: { type: 'array', items: { type: 'json' } } },
  { ...outboxWrite, channel: 'desktop:remote-outbox:remove', params: [outboxRemoval], result: bool },
  { ...outboxWrite, channel: 'desktop:remote-outbox:remove-session', params: [outboxSession], result: { ...number, integer: true } },
  { ...outboxWrite, channel: 'desktop:remote-outbox:upsert', params: [{ type: 'json' }], result: { type: 'json' } },
  { ...local, channel: 'local-db:session-import:cancel',
    params: [{ type: 'object', properties: { requestId: id } }], result: bool },
  { ...local, channel: 'local-db:session-import:list-original', timeoutMs: 150_000,
    params: [{ type: 'object', properties: { providerId: id, cwd: { ...id, optional: true } } }],
    result: { type: 'object', properties: {
      listable: bool, canContinue: bool, truncated: bool, ...originalFailure,
      sessions: { type: 'array', items: { type: 'object', properties: {
        id: text, title: nullableText, cwd: text, updatedAt: { ...number, nullable: true }, taskId: nullableText, copied: bool,
      } } },
    } } },
  { ...local, channel: 'local-db:session-import:open-original', awaitsAcceptedWork: true, timeoutMs: 240_000,
    params: [{ type: 'object', properties: { providerId: id, id } }],
    result: { type: 'object', properties: { taskId: nullableText, history: nullableText, ...originalFailure } } },
  { ...local, channel: 'local-db:session-import:relocate',
    params: [{ type: 'object', properties: { sessionId: id, workingDir: id } }],
    result: { type: 'object', properties: { ok: { ...bool, literal: true } } } },
  { ...local, channel: 'local-db:session-import:scan',
    params: [{ type: 'object', optional: true, nullable: true, properties: { force: { ...bool, optional: true } } }],
    result: scan },
  { ...local, channel: 'local-db:session-import:start',
    params: [{ type: 'object', properties: { keys: { type: 'array', items: id, maxItems: 5000 } } }], result: job },
  { ...local, channel: 'local-db:session-import:status',
    params: [{ type: 'object', optional: true, properties: { requestId: { ...id, optional: true } } }],
    result: { ...job, nullable: true } },
  ...COMPOSER_DRAFTS_IPC.map(entry => ({ ...entry, documentScope: 'connection' as const })),
] as const satisfies readonly HostIpcEntry[];
