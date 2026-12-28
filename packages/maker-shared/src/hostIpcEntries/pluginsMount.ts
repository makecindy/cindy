import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const integer = { type: 'number', integer: true } as const;
const name = { ...text, nonBlank: true } as const;
const choice = (...values: string[]) => ({ type: 'string', enum: values }) as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const ok = object({ ok: { ...flag, literal: true } });
const confirmation = object({
  physicalId: name, version: name, approval: name, fingerprint: { ...text, optional: true, maxLength: 64 },
  owner: object({ dataOwnerId: { ...text, nullable: true }, ownerGeneration: integer }),
});
const recovery = object({
  state: choice('none', 'deferred', 'partial', 'claimed-by-other-owner'), legacyPluginCount: integer,
  canRetry: flag, deferredReason: { ...choice('legacy-discovery-incomplete'), optional: true },
});
const addSource = object({
  source: { ...name, maxLength: 512 }, ref: { ...name, optional: true, nullable: true, maxLength: 128 },
  sparsePaths: { type: 'array', maxItems: 32, items: { ...name, maxLength: 256 }, optional: true, nullable: true },
});
const pickedSource = object({ path: { ...name, maxLength: 4096 }, dev: { ...name, maxLength: 40 }, ino: { ...name, maxLength: 40 } });
const summary = object({
  name: text, addedAt: text, lastSyncedAt: { ...text, nullable: true }, lastRevision: { ...text, nullable: true },
  source: { type: 'oneOf', variants: [
    object({ type: choice('git'), url: text, ref: { ...text, optional: true }, sparsePaths: { type: 'array', items: text } }),
    object({ type: choice('local'), path: text }),
  ] },
  pluginCount: integer, skippedCount: integer, unreadableCount: integer, status: choice('ok', 'error'),
  errorCode: { ...text, nullable: true },
});

const local = { contractVersion: 1, audience: ['local'], nativeOnly: true, sender: 'trusted-app-renderer' } as const;
const write = { ...local, access: 'write', awaitsAcceptedWork: true } as const;

export const PLUGINS_MOUNT_IPC: readonly HostIpcEntry[] = [
  { ...local, access: 'read', channel: 'ghosts:legacy-recovery-status', params: [], result: recovery },
  { ...write, channel: 'ghosts:restore-builtin', params: [name], result: ok },
  { ...write, channel: 'ghosts:retry-legacy-recovery', params: [], result: recovery },
  { ...write, channel: 'ghosts:uninstall', params: [name, confirmation], result: ok },
  { ...write, channel: 'plugin-market:add-source', params: [addSource], result: summary },
  { ...write, channel: 'plugin-market:pick-local-source', params: [pickedSource], result: summary },
  { ...write, channel: 'plugin-market:refresh-source', params: [name], result: summary },
  { ...write, channel: 'plugin-market:remove-source', params: [name], result: ok },
  { ...write, channel: 'plugin-market:uninstall', params: [name, confirmation], result: ok },
];
