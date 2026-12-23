import type { HostIpcEntry } from '../hostIpcRegistry.js';

const local = { contractVersion: 1, audience: ['local'], access: 'write', sender: 'trusted-app-renderer', nativeOnly: true } as const;
const text = { type: 'string' } as const;
const id = { ...text, nonBlank: true, maxLength: 128 } as const;
const kind = { ...text, enum: ['acp', 'claude-code', 'codex', 'pi'] } as const;
const optionalBool = { type: 'boolean', optional: true } as const;
const revision = { type: 'number', integer: true } as const;
const nullable = { ...text, nullable: true } as const;
const title = { type: 'object', properties: { title: nullable } } as const;

export const MAKER_TITLE_PROMPT_IPC: readonly HostIpcEntry[] = [
  { ...local, channel: 'maker:generate-title', params: [{ type: 'object', properties: {
    message: text, agentKind: kind, sessionId: { ...id, optional: true },
  } }], result: title },
  { ...local, channel: 'maker:predict-prompt', params: [{ type: 'oneOf', variants: [
    { type: 'object', properties: {
      groupContext: { type: 'array', maxItems: 6, items: { type: 'object', properties: {
        role: { ...text, enum: ['user', 'assistant'] }, content: { ...text, maxLength: 600 },
      } } },
      completedTask: { type: 'object', optional: true, properties: { id, revision } },
    } },
    { type: 'object', properties: { sessionId: id, completionRevision: revision, cancel: { type: 'boolean', literal: true } } },
    { type: 'object', properties: { sessionId: id, agentKind: kind, turnGen: { type: 'number' }, completionRevision: revision,
      cacheOnly: optionalBool, cancel: { ...optionalBool, literal: false } } },
  ] }], result: { type: 'object', properties: { prompt: nullable, retryable: optionalBool } } },
  { ...local, channel: 'maker:regenerate-title', params: [{ type: 'object', properties: { sessionId: id } }], result: title },
  { ...local, channel: 'maker:working-status', params: [{ type: 'object', properties: {
    sessionId: { ...id, maxLength: 200 }, phase: text, locale: text,
  } }], result: { type: 'object', properties: { text: nullable } } },
];
