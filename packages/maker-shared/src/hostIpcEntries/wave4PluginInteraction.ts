import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const bytes = { type: 'number' } as const;
const flag = { type: 'boolean' } as const;
const optionalFlag = { type: 'boolean', optional: true } as const;
const text = { type: 'string' } as const;
const optionalText = { type: 'string', optional: true } as const;
const nullableString = { type: 'string', nullable: true } as const;
const ghostId = { type: 'string', nonBlank: true, maxLength: 256 } as const;
const candidatePath = { type: 'string', nonBlank: true, maxLength: 4096 } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const base = {
  audience: ['local'], sender: 'trusted-app-renderer', nativeOnly: true,
  documentScope: 'connection', contractVersion: 1,
} as const;
const write = { ...base, access: 'write' } as const;
const mutateOutcome = object({ ok: flag, message: optionalText });
const confirmOutcome = object({ ok: flag, cancelled: optionalFlag, message: optionalText });
const pickOutcome = object({
  ok: flag, cancelled: optionalFlag, candidate: optionalText,
  warnings: { type: 'array', items: text, optional: true }, message: optionalText,
});

export const WAVE4_PLUGIN_INTERACTION_IPC = [{
  ...write, channel: 'ghosts:library-delete', awaitsAcceptedWork: true, timeoutMs: 120_000,
  params: [ghostId], result: confirmOutcome,
}, {
  ...base, channel: 'ghosts:library-overview', access: 'read',
  params: [ghostId],
  result: { type: 'object', properties: {
    supported: flag, state: { type: 'string', enum: ['ready', 'readonly', 'unavailable'] },
    reason: nullableString, location: { type: 'string', enum: ['default', 'custom'] }, customCandidate: nullableString,
    usedBytes: bytes, fileCount: { type: 'number' }, diskFreeBytes: { ...bytes, nullable: true },
    softLimitBytes: bytes, softLimitExceeded: flag, orphaned: flag, legacyLibraryInUse: flag,
    legacyLibrary: { type: 'object', nullable: true, properties: {
      usedBytes: bytes, fileCount: { type: 'number' }, provenance: { type: 'string', enum: ['uninstalled', 'unknown'] },
    } },
  } },
}, {
  ...write, channel: 'ghosts:library-pick-location', timeoutMs: 180_000,
  params: [ghostId, object({ ticket: { type: 'string', nonBlank: true, maxLength: 36 } })], result: pickOutcome,
}, {
  ...write, channel: 'ghosts:library-reattach-legacy', awaitsAcceptedWork: true, timeoutMs: 180_000,
  params: [ghostId], result: confirmOutcome,
}, {
  ...write, channel: 'ghosts:library-relocate', awaitsAcceptedWork: true, timeoutMs: 300_000,
  params: [ghostId, candidatePath], result: mutateOutcome,
}, {
  ...write, channel: 'ghosts:library-revert-default', awaitsAcceptedWork: true, timeoutMs: 300_000,
  params: [ghostId], result: mutateOutcome,
}, {
  ...write, channel: 'ghosts:library-unbind', awaitsAcceptedWork: true, timeoutMs: 60_000,
  params: [ghostId], result: mutateOutcome,
}] as const satisfies readonly HostIpcEntry[];
