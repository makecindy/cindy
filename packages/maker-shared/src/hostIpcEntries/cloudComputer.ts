import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const optionalText = { ...text, optional: true } as const;
const nullableText = { ...text, nullable: true } as const;
const boolean = { type: 'boolean' } as const;
const number = { type: 'number' } as const;
const optionalNumber = { ...number, optional: true } as const;

const machine: HostIpcSchema = {
  type: 'object',
  properties: {
    id: text, computerId: optionalText, deviceId: optionalText, name: optionalText,
    runtime: { ...text, enum: ['desktop', 'host'] }, region: text,
    location: {
      type: 'object', optional: true, properties: {
        id: text, name: optionalText, nameZh: optionalText, country: optionalText, area: optionalText,
        timeZone: optionalText,
      },
    },
    timeZone: optionalText,
    specs: {
      type: 'object', optional: true, properties: {
        cpu: number, ramGb: number, diskGb: number, transferGb: number, publicIpv4: boolean,
        publicIpv6: { ...boolean, optional: true }, bandwidthMbps: optionalNumber,
        billingPolicy: { ...optionalText, enum: ['hourly-monthly-cap', 'runtime-and-storage', 'monthly-prepaid'] },
        runningHourlyUsd: optionalNumber, stoppedHourlyUsd: optionalNumber,
      },
    },
    monthlyPrice: number, priceCurrency: { ...text, enum: ['USD', 'CNY'] },
    provisionalPrice: { ...boolean, optional: true }, createdAt: optionalText, status: text,
    power: {
      type: 'object', optional: true, properties: {
        state: text, revision: { ...number, integer: true }, failed: boolean, companyFunded: boolean,
      },
    },
    billing: {
      type: 'object', optional: true, properties: {
        autoRenew: boolean, ceiling: number, revision: number, termEnd: nullableText,
        renewalPrice: { ...number, nullable: true }, lastStatus: nullableText, lastCompanyPaid: boolean,
      },
    },
    reinstallActions: { type: 'array', items: text, optional: true },
    reconnect: { type: 'object', optional: true, properties: { expiresAt: nullableText } },
  },
};

const localRenderer = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer' } as const;

const hostUpdateStatus = {
  type: 'string',
  enum: ['queued', 'running', 'updated', 'already_current', 'busy', 'not_changed', 'rolled_back', 'failed', 'unreachable'],
} as const;

export const CLOUD_COMPUTER_IPC: readonly HostIpcEntry[] = [
  {
    ...localRenderer, channel: 'device-link:cloud-computer-entry', access: 'read', params: [],
    result: {
      type: 'object',
      properties: {
        enabled: boolean, membershipId: optionalText, organizationId: optionalText, url: optionalText,
        canAdd: { ...boolean, optional: true },
        computer: { type: 'object', optional: true, nullable: true, properties: { status: text } },
      },
    },
  },
  {
    ...localRenderer, channel: 'device-link:cloud-computer-host-update', access: 'write', awaitsAcceptedWork: true,
    params: [{ type: 'object', properties: { computerId: text, operationId: text, force: boolean } }],
    result: { type: 'object', properties: { id: text, status: hostUpdateStatus } },
  },
  {
    ...localRenderer, channel: 'device-link:cloud-computer-host-update-status', access: 'read',
    params: [{ type: 'object', properties: { computerId: text } }],
    result: {
      type: 'object',
      properties: {
        supported: boolean, available: boolean,
        reason: {
          ...nullableText,
          enum: ['disabled', 'not_host', 'not_running', 'unsupported_provider', 'release_unavailable', 'not_delivered', 'expired'],
        },
        latest: { type: 'object', nullable: true, properties: { version: text } },
        operation: {
          type: 'object', nullable: true, properties: {
            id: text, status: hostUpdateStatus, fromVersion: nullableText, toVersion: nullableText,
            message: nullableText, requestedAt: nullableText, finishedAt: nullableText,
          },
        },
      },
    },
  },
  {
    ...localRenderer, channel: 'device-link:cloud-computer-list', access: 'read', params: [],
    result: {
      type: 'object',
      properties: {
        supported: boolean, machines: { type: 'array', items: machine }, maxComputers: number,
        deliveryMode: optionalText,
      },
    },
  },
  {
    ...localRenderer, channel: 'device-link:cloud-computer-power', access: 'write', awaitsAcceptedWork: true,
    params: [{
      type: 'object', properties: {
        computerId: text, action: { ...text, enum: ['start', 'stop', 'reboot'] },
        operationId: text, revision: { ...number, integer: true },
      },
    }],
    result: { type: 'object', properties: { id: text, status: text } },
  },
  {
    ...localRenderer, channel: 'device-link:cloud-computer-reconnect', access: 'write', awaitsAcceptedWork: true,
    params: [{ type: 'object', properties: { computerId: text } }],
    result: { type: 'object', properties: { expiresAt: text } },
  },
  {
    ...localRenderer, channel: 'device-link:cloud-computer-restored-model', access: 'read', params: [text],
    result: { type: 'object', properties: { deviceId: nullableText } },
  },
];
