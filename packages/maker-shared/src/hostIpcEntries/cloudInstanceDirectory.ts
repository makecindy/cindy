import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const s = { type: 'string' } as const;
const n = { type: 'number' } as const;
const b = { type: 'boolean' } as const;
const calendar = { type: 'object', properties: {
  timezone: s, windows: { type: 'array', maxItems: 7, items: { type: 'object', properties: {
    id: s, weekdays: { type: 'array', items: n, maxItems: 7 }, startLocal: s, endLocal: s,
  } } },
} } as const;
const maintenance = { type: 'object', nullable: true, properties: {
  instanceId: s, revision: s, defaultsRevision: n, autoUpdate: b,
  raw: { type: 'object', properties: {
    policyMode: s, calendar: { ...calendar, nullable: true }, scheduledTaskPolicy: s, pausedUntilMs: { ...n, nullable: true },
  } },
  effective: { type: 'object', properties: { calendar, source: s } },
  executionMode: s, nextEligibleAtMs: { ...n, nullable: true }, serverTimeMs: n,
  windows: { type: 'array', maxItems: 32, items: { type: 'object', properties: { startAtMs: n, endAtMs: n, timezone: s, skipped: b } } },
} } as const;
const view = { type: 'object', properties: {
  instanceId: s, deviceId: s, name: { ...s, nullable: true }, nameSequence: n,
  ordinal: { ...n, nullable: true }, desiredState: s, runtimeState: s, ready: b,
  loginRequired: { ...b, optional: true }, loginWakeSupported: { ...b, optional: true },
  version: { ...s, nullable: true }, imageId: { ...s, nullable: true }, updateAvailable: b,
  latestVersion: { ...s, nullable: true }, upgradeState: s, observedAtMs: { ...n, nullable: true },
  maintenance, manualUpgrade: { ...b, optional: true }, resourceChanging: { ...b, optional: true },
  upgradeOperation: { type: 'object', nullable: true, optional: true, properties: { operationId: s, phase: s, active: b, updatedAtMs: n } },
} } as const satisfies HostIpcSchema;
const read = { contractVersion: 1, audience: ['local'], access: 'read', nativeOnly: true, sender: 'trusted-main-window-main-frame' } as const;
const empty = { type: 'object', properties: {} } as const;
export const CLOUD_INSTANCE_DIRECTORY_IPC: readonly HostIpcEntry[] = [
  { ...read, channel: 'cloud-settings-client:instance-access', params: [empty], result: { type: 'object', properties: { schemaVersion: n, allowed: b } } },
  { ...read, channel: 'cloud-settings-client:instance-list', params: [empty], result: { type: 'array', maxItems: 1024, items: view } },
  { ...read, channel: 'cloud-settings-client:instance-read', params: [{ type: 'object', properties: { deviceId: { ...s, maxLength: 160 } } }], result: view },
];
