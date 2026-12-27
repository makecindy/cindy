import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

export const SETUP_HOST_EXECUTION_CHANNEL = 'setup-migration:host-execute';

const text = { type: 'string' } as const;
const optional = { ...text, optional: true } as const;
const flag = { type: 'boolean', optional: true } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const array = (items: HostIpcSchema) => ({ type: 'array', items } as const);
const ticket = { ...text, maxLength: 64 } as const;

export const SETUP_HOST_EXECUTION_IPC = {
  contractVersion: 1, audience: ['local'], nativeOnly: true, sender: 'trusted-app-renderer',
  documentScope: 'connection', access: 'write', channel: SETUP_HOST_EXECUTION_CHANNEL, timeoutMs: 600_000,
  params: [object({ ticket, planId: ticket, deviceId: { ...text, maxLength: 200 } })],
  result: object({
    results: array(object({ key: text, outcome: { ...text, enum: ['done', 'skipped', 'failed'] }, code: optional })),
    checklist: array(object({
      id: text, kind: text, label: text, ref: optional, details: { ...array(text), optional: true },
      done: flag, mcpCredentialsCopied: flag, providerConnectionCopied: flag, sshAddedUnverified: flag,
    })),
    handledKeys: array(text),
  }),
} as const satisfies HostIpcEntry;
