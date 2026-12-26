import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const read = {
  contractVersion: 1, audience: ['local'], nativeOnly: true, sender: 'trusted-app-renderer',
  documentScope: 'connection', access: 'read',
} as const;
const write = { ...read, access: 'write' } as const;
const text = { type: 'string' } as const;
const nullable = { ...text, nullable: true } as const;
const optional = { ...text, optional: true } as const;
const bool = { type: 'boolean' } as const;
const flag = { ...bool, optional: true } as const;
const integer = { type: 'number', integer: true } as const;
const number = { type: 'number' } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const array = (items: HostIpcSchema) => ({ type: 'array', items } as const);
const choice = (...values: string[]) => ({ ...text, enum: values } as const);
const archiveOwner = object({ ownerId: { ...text, nonBlank: true, maxLength: 512 }, ownerGeneration: integer });
const archiveRequest = {
  type: 'oneOf',
  variants: [
    object({ operation: choice('read') }),
    object({ operation: choice('reset'), owner: archiveOwner }),
    object({ operation: choice('preview'), days: { ...integer, optional: true } }),
    object({
      operation: choice('update'),
      owner: archiveOwner,
      patch: object({ enabled: flag, days: { ...integer, optional: true } }),
    }),
    object({ operation: choice('undo'), owner: archiveOwner, batchId: { ...text, nonBlank: true, maxLength: 128 } }),
    object({
      operation: choice('protect'),
      value: object({
        ownerId: { ...text, nonBlank: true, maxLength: 512 },
        ownerGeneration: integer,
        viewed: array({ ...text, nonBlank: true, maxLength: 512 }),
        drafts: array({ ...text, nonBlank: true, maxLength: 512 }),
      }),
    }),
  ],
} as const;
const archiveResult = {
  type: 'oneOf',
  variants: [
    object({ enabled: bool, days: integer }),
    object({ candidateCount: integer, keptCount: integer, lastCheckAt: { ...number, nullable: true } }),
    object({ restored: integer }),
    { type: 'void' },
  ],
} as const;
const android = object({ defaultDeviceSerial: nullable, adbPathOverride: nullable });
const settings = object({ value: android, defaults: android, isCustomized: bool, customizedKeys: array(text) });
const preparation = object({ supported: bool, ready: bool, platform: text, path: nullable, source: nullable, error: optional });
const status = object({
  adb_available: bool, adb_path: nullable, adb_path_source: { ...nullable, optional: true },
  adb_preparation: { ...preparation, optional: true }, version: nullable,
  devices: array(object({
    device_serial: text, state: text, product: optional, model: optional, device: optional, transport_id: optional, usb: optional,
  })),
  default_device_serial: { ...nullable, optional: true }, configured_default_device_serial: { ...nullable, optional: true },
  issue: { ...nullable, optional: true }, error: optional,
});
const dismiss = {
  type: 'oneOf', variants: [
    object({ kind: { ...text, enum: ['checklist-item'] }, id: { ...text, maxLength: 600 } }),
    object({ kind: { ...text, enum: ['checklist', 'pending-offer'] } }),
  ],
} as const;
const checklist = array(object({
  id: text, kind: text, label: text, ref: optional, details: { ...array(text), optional: true },
  done: flag, mcpCredentialsCopied: flag, providerConnectionCopied: flag, sshAddedUnverified: flag,
}));
const migration = object({
  lastRun: { ...object({ sourceName: text, finishedAt: { type: 'number' }, checklist }), nullable: true },
  pendingMigrationOffer: flag,
});

const source = object({
  deviceId: text, name: text, platform: text, online: bool, lastSeenAt: nullable, unavailable: optional,
});
const count = { type: 'number' } as const;
const guide = object({
  show: bool, migration: bool, legacyMigrated: bool, hasOtherDesktops: flag,
  otherDesktops: { ...array(source), optional: true },
  recommendedSource: { ...object({
    deviceId: text, name: text, platform: text, plugins: count, skills: count, providers: count,
    mcpServers: count, sshHosts: count, settings: count,
  }), nullable: true, optional: true },
});
const ticket = { ...text, maxLength: 64 };
const deviceId = { ...text, maxLength: 200 };
const preview = { type: 'oneOf', variants: [object({ ticket, deviceId }), object({ consume: ticket, deviceId })] } as const;

export const WAVE4_DEVICE_OPS_IPC = [
  { ...write, channel: 'cindy-files:open', timeoutMs: 120_000, params: [object({ ticket: { ...text, maxLength: 36 } })],
    result: { type: 'oneOf', variants: [
      object({ type: { ...text, enum: ['plugin'] }, packageSha256: { ...text, maxLength: 64 } }),
      object({ type: { ...text, enum: ['theme'] }, names: array(text) }),
      object({ type: { ...text, enum: ['unsupported', 'invalid', 'failed', 'cancelled'] } }),
    ] } },
  { ...write, channel: 'maker:android:prepare-adb', params: [], result: preparation },
  { ...write, channel: 'maker:android:set-adb-path', params: [object({ adbPathOverride: nullable })], result: settings },
  { ...write, channel: 'maker:android:set-default-device', params: [object({ defaultDeviceSerial: nullable })], result: settings },
  { ...read, channel: 'maker:android:status', params: [], result: status },
  { ...write, channel: 'setup-migration:dismiss', params: [dismiss], result: migration },
  { ...write, channel: 'setup-migration:first-run-guide', timeoutMs: 420_000, params: [object({ ticket, recheck: flag, pendingOnly: flag })], result: guide },
  { ...write, channel: 'setup-migration:preview', timeoutMs: 180_000, params: [preview], result: object({ planId: ticket }) },
  { ...read, channel: 'setup-migration:sources', params: [], result: array(source) },
  { ...write, awaitsAcceptedWork: true, channel: 'task-copy:request', timeoutMs: 3_600_000,
    params: [{ ...deviceId, nullable: true }, { type: 'json' }], result: { type: 'json' } },
  { ...write, channel: 'task-export-directory:reset', params: [], result: object({ path: nullable, exists: bool, unreadable: bool }) },
  { ...write, awaitsAcceptedWork: true, channel: 'task-management:request', params: [archiveRequest], result: archiveResult },
] as const satisfies readonly HostIpcEntry[];
