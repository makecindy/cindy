import { SCHEDULE } from './makerSchedule.js';
import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const boolean = { type: 'boolean' } as const;
const none = { type: 'void' } as const;
const bounded = (maxLength: number) => ({ type: 'string', maxLength, nonBlank: true }) as const;
const choice = (...values: string[]) => ({ type: 'string', enum: values }) as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const array = (items: HostIpcSchema) => ({ type: 'array', items }) as const;
const optional = <T extends HostIpcSchema>(schema: T) => ({ ...schema, optional: true }) as const;
const nullable = <T extends HostIpcSchema>(schema: T) => ({ ...schema, nullable: true }) as const;

const id = bounded(512);
const receiver = choice('cloud', 'local', 'signed-out', 'unavailable');
const webhookStatus = object({
  receiver,
  url: optional(text),
  hasSecret: boolean,
  lastReceivedAt: optional(number),
  received: number,
  ignored: number,
  dispatched: optional(number),
  maxRuns: optional(number),
  limitReachedAt: optional(number),
  connected: optional(boolean),
  problem: optional(choice('limit', 'failed', 'unsupported', 'suspended', 'quota', 'released')),
  quotaLimit: optional(number),
  quotaResetAt: optional(number),
  plugins: optional(array(object({
    plugin: text,
    state: choice('listening', 'disconnected', 'error', 'stopped', 'unknown'),
    reportedAt: optional(number),
    lastEventAt: optional(number),
  }))),
});
const accountOverview = object({
  used: number,
  limit: number,
  endpoints: array(object({
    id: text,
    url: text,
    scheduleId: text,
    scheduleName: nullable(text),
    deviceId: text,
    deviceName: nullable(text),
    currentDevice: boolean,
    status: choice('active', 'suspended'),
    lastReceivedAt: nullable(text),
  })),
});
const provisioningSnapshot = object({
  sessionId: text,
  status: choice('provisioning', 'failed'),
  stage: optional(choice('queued', 'creating')),
  name: optional(text),
  startedAt: number,
  progress: optional(object({
    phase: choice('cloning', 'checkout', 'refreshing'),
    percent: optional(number),
    filesDone: optional(number),
    filesTotal: optional(number),
    bytesText: optional(text),
  })),
  error: optional(text),
  interruptedOnRestart: optional(boolean),
});
const provisioningResult = object({
  ok: boolean,
  snapshot: optional(provisioningSnapshot),
  errorCode: optional(choice('NOT_FOUND', 'PRECONDITION_FAILED', 'INTERNAL')),
  message: optional(text),
});
const local = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', nativeOnly: true } as const;
const read = { ...local, access: 'read' } as const;
const write = { ...local, access: 'write', timeoutMs: 60_000, awaitsAcceptedWork: true } as const;

export const MAINTENANCE_SCHEDULE_MOUNT_IPC: readonly HostIpcEntry[] = [
  {
    ...write, channel: 'maker:memory:reset',
    params: [choice('claude-code', 'codex')],
    result: object({ removedEntries: optional(number), removedBytes: optional(number) }),
  },
  {
    ...write, channel: 'maker:schedule:create-from-template', documentScope: 'connection',
    params: [object({ templateId: bounded(1024), paramValues: optional({ type: 'json' }), overrides: optional({ type: 'json' }) })],
    result: SCHEDULE,
  },
  { ...read, channel: 'maker:schedule:webhook-account', params: [], result: accountOverview },
  { ...read, channel: 'maker:schedule:webhook-receiver', params: [], result: receiver },
  { ...write, channel: 'maker:schedule:webhook-release', params: [id], result: none },
  { ...write, channel: 'maker:schedule:webhook-restore', params: [id], result: none },
  { ...write, channel: 'maker:schedule:webhook-rotate-url', params: [id], result: object({ url: text }) },
  { ...write, channel: 'maker:schedule:webhook-set-secret', params: [id, optional(text)], result: object({ secret: optional(text) }) },
  { ...read, channel: 'maker:schedule:webhook-status', params: [id], result: nullable(webhookStatus) },
  { ...write, channel: 'worktree:provisioning:dismiss', params: [id], result: provisioningResult },
  {
    ...write, channel: 'worktree:provisioning:record-failure',
    params: [object({
      sessionId: id, baseRepo: bounded(32768), sourceBranch: bounded(1024), name: optional(text),
      onDemand: optional(boolean), agentKind: optional(text), sparseProfile: optional(text), error: text,
    })],
    result: provisioningResult,
  },
  {
    ...write, channel: 'worktree:provisioning:retry', timeoutMs: 300_000,
    params: [id],
    result: provisioningResult,
  },
];
