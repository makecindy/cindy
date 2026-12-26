import type { HostIpcEntry } from '../hostIpcRegistry.js';

const native = {
  contractVersion: 1, audience: ['local'], nativeOnly: true, documentScope: 'connection',
  sender: 'trusted-app-renderer',
} as const;
const text = { type: 'string', nonBlank: true, maxLength: 128 } as const;
const copy = { type: 'string', maxLength: 4096 } as const;
const flag = { type: 'boolean' } as const;

export const LOCAL_AGENT_IPC = [
  {
    ...native, channel: 'local-agent:confirmation:answer', access: 'write', timeoutMs: 30_000,
    params: [{ type: 'oneOf', variants: [
      { type: 'object', properties: { wait: { type: 'boolean', literal: true } } },
      { type: 'object', properties: { ticket: text, accepted: flag } },
    ] }],
    result: { type: 'oneOf', variants: [
      flag, { type: 'object', properties: {
        ticket: text, title: copy, message: copy, detail: copy, confirmText: copy, cancelText: copy,
      } },
    ] },
  },
  {
    ...native, channel: 'local-agent:confirmation:answer:v2', access: 'write', timeoutMs: 30_000,
    params: [{ type: 'oneOf', variants: [
      { type: 'object', properties: { wait: { type: 'boolean', literal: true } } },
      { type: 'object', properties: { ticket: text, accepted: flag } },
      { type: 'object', properties: { ticket: text, decision: { type: 'string', enum: ['deny', 'once', 'always'] } } },
    ] }],
    result: { type: 'oneOf', variants: [
      flag, { type: 'object', properties: {
        ticket: text, title: copy, message: copy, detail: copy, confirmText: copy, cancelText: copy,
        tertiaryText: { ...copy, optional: true },
      } },
    ] },
  },
  {
    ...native, channel: 'local-agent:connections', access: 'read', params: [],
    result: { type: 'array', maxItems: 32, items: { type: 'object', properties: {
      id: text, name: text, clientId: { ...text, optional: true }, createVisibleSessions: { ...flag, optional: true },
    } } },
  },
  {
    ...native, channel: 'local-agent:developer-connection', access: 'read', params: [],
    result: { type: 'object', nullable: true, properties: {
      state: { type: 'string', enum: ['ready'] }, code: text,
    } },
  },
  {
    ...native, channel: 'local-agent:revoke', access: 'write', params: [{ ...text, optional: true }],
    timeoutMs: 130_000, result: flag,
  },
  {
    ...native, channel: 'local-agent:set-create-visible-sessions', access: 'write', params: [text, flag], result: flag,
  },
] as const satisfies readonly HostIpcEntry[];
