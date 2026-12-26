import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const native = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'write',
  nativeOnly: true, documentScope: 'connection' } as const;
const text = { type: 'string', nonBlank: true, maxLength: 512 } as const;
const draftId = { ...text, maxLength: 64 } as const;
const digits = { ...text, maxLength: 40 } as const;
const location = { ...text, maxLength: 32768 } as const;
const yes = { type: 'boolean', literal: true } as const;
const flag = { type: 'boolean', optional: true } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const either = (...variants: HostIpcSchema[]) => ({ type: 'oneOf', variants } as const);
const selected = object({ document: text, file: location, dev: digits, ino: digits, size: digits, ctime: digits });
const directory = { ...object({
  document: text, path: location, dev: digits, ino: digits, canonical: location,
  ancestors: { type: 'array', items: { ...text, maxLength: 96 }, maxItems: 256 },
}), optional: true } as const;

export const SESSION_SHARE_IMPORT_IPC = [
  {
    ...native,
    channel: 'local-db:session-share:cancel',
    params: [object({ draftId })],
    result: object({ ok: { type: 'boolean' } }),
  },
  {
    ...native,
    channel: 'local-db:session-share:commit',
    awaitsAcceptedWork: 'write',
    params: [object({
      draftId, workingDir: { ...location, optional: true, nullable: true },
      draftPrefs: { type: 'json', optional: true, nullable: true }, overwrite: flag, useWorktree: flag, directory,
    })],
    result: object({
      sessionId: text, fidelity: text, notes: { type: 'array', items: text, maxItems: 64 },
      orcaWorkers: { type: 'number', integer: true },
    }),
  },
  {
    ...native,
    channel: 'local-db:session-share:export',
    awaitsAcceptedWork: 'write',
    timeoutMs: 270_000,
    params: [either(object({ start: yes, sessionId: text }), object({
      ticket: text, target: object({ document: text, file: location, dev: digits, ino: digits }),
      password: { type: 'string', optional: true, maxLength: 4096 }, excludeMedia: flag,
    }))],
    result: either(object({ ticket: text, fileName: text }), { type: 'json' }),
  },
  {
    ...native,
    channel: 'local-db:session-share:inspect',
    params: [either(object({ start: yes }), object({ ticket: text, selected }))],
    result: either(object({ ticket: text }),
      object({ draftId, encrypted: { type: 'boolean' }, preview: { type: 'json', optional: true } })),
  },
  {
    ...native,
    channel: 'local-db:session-share:unlock',
    params: [object({ draftId, password: { type: 'string', nonBlank: true, maxLength: 4096 } })],
    result: { type: 'json' },
  },
] as const satisfies readonly HostIpcEntry[];
