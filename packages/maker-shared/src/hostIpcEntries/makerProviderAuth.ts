import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const local = {
  contractVersion: 1, audience: ['local'], access: 'write', nativeOnly: true, documentScope: 'connection',
  sender: 'trusted-app-renderer',
} as const;
const text = { type: 'string', nonBlank: true, maxLength: 512 } as const;
const yes = { type: 'boolean', literal: true } as const;
const choose = (...values: string[]) => ({ type: 'string', enum: values } as const);
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const either = (...variants: HostIpcSchema[]) => ({ type: 'oneOf', variants } as const);
const ticket = object({ ticket: text });

const ok = object({ ok: yes });
const address = { ...text, maxLength: 12288 };
const oauth = { ...local, timeoutMs: 610_000 };
const id = { ...text, maxLength: 100 };

export const MAKER_PROVIDER_AUTH_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:claude-oauth:status',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: { type: 'object', properties: { authorized: { type: 'boolean' } } },
  },
  {
    ...local, channel: 'maker:provider:import:confirm',
    params: [either(ticket, object({ id: text, target: { ...text, optional: true }, interrupt: { ...yes, optional: true } }))],
    result: either(
      object({ ticket: text, providerId: text, action: choose('create', 'update', 'replace-key'),
        destination: { ...text, optional: true, maxLength: 8192 } }),
      object({ ok: yes, providerId: text, authMethod: choose('apiKey', 'oauth', 'none'), modelsPending: { ...yes, optional: true } }),
      object({ ok: { type: 'boolean', literal: false }, confirmationRequired: choose('codex-image-generation-reload'),
        busyCount: { type: 'number', integer: true } }),
    ),
  },
  {
    ...local, channel: 'maker:provider:import:file',
    params: [either(object({ start: yes }), object({ ticket: text, selected: object({
      file: { ...text, maxLength: 32768 }, document: text, dev: text, ino: text, size: text, ctime: text,
    }) }))],
    result: either(ticket, object({ ids: { type: 'array', items: text, maxItems: 50 } })),
  },
  { ...local, channel: 'maker:provider:oauth:cancel', params: [ticket], result: ok },
  {
    ...oauth, channel: 'maker:provider:oauth:login',
    params: [either(object({ id, ownerId: { ...text, optional: true }, method: { ...choose('browser', 'device', 'local'), optional: true } }),
      object({ ticket: text, step: choose('run', 'observe', 'ack', 'commit') }))],
    result: either(ticket, object({ ok: { type: 'boolean' }, reason: { ...text, optional: true } }),
      object({ phase: choose('device-code'), userCode: text, verificationUrl: address, expiresAt: { type: 'number' } }),
      object({ phase: choose('browser-url'), url: address }), object({ ended: yes }), object({ accepted: yes }), object({ ready: yes })),
  },
  {
    ...local, channel: 'maker:provider:oauth:logout',
    params: [object({ id, owner: { ...object({ dataOwnerId: text, ownerGeneration: { type: 'number', integer: true } }),
      optional: true }, interrupt: { ...yes, optional: true } })],
    result: either(ok, object({ ok: { type: 'boolean', literal: false }, confirmationRequired: choose('codex-image-generation-reload'),
      busyCount: { type: 'number', integer: true } })),
  },
];
