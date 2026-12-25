import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const DEVICE_LINK_LIST_DEVICES_CHANNEL = 'device-link:list-devices';
export const DEVICE_LINK_GET_STATE_CHANNEL = 'device-link:get-state';
export const DEVICE_LINK_STATUS_CHANGED_CHANNEL = 'device-link:status-changed';
export const DEVICE_LINK_CONNECTION_ISSUE_CHANNEL = 'device-link:connection-issue';

const flag = { type: 'boolean' } as const;
const text = { type: 'string', nullable: true } as const;
const ids = { type: 'array', items: { type: 'string' } } as const;

const deviceInfo = {
  type: 'object', properties: {
    cpuLabel: { type: 'string', optional: true },
    memoryGb: { type: 'number', optional: true },
    osVersion: { type: 'string', optional: true },
    modelLabel: { type: 'string', optional: true },
  },
} as const;

const deviceView = {
  type: 'object', properties: {
    deviceId: { type: 'string', nonBlank: true },
    name: { type: 'string' },
    selfName: { ...text, optional: true },
    deviceInfo: { ...deviceInfo, nullable: true, optional: true },
    platform: text,
    app: { type: 'string', optional: true },
    appVersion: text,
    lastSeenAt: text,
    online: flag,
    busy: flag,
    remoteControlEnabled: flag,
    remoteDesktopEnabled: { ...flag, optional: true },
    controlEnabled: flag,
    isSelf: flag,
  },
} as const;

const connectionIssue = {
  type: 'object', nullable: true, properties: {
    kind: {
      type: 'string',
      enum: ['auth-failed', 'device-removed', 'replaced', 'too-many-connections', 'version-mismatch', 'unstable', 'agent-net-relay-down'],
    },
    closeCode: { type: 'number', integer: true, optional: true },
    detail: { type: 'string', optional: true },
    at: { type: 'number' },
  },
} as const;

const local = { contractVersion: 1, nativeOnly: true, audience: ['local'], sender: 'trusted-app-renderer' } as const;

export const DEVICE_LINK_READS_IPC = [
  {
    ...local, channel: DEVICE_LINK_GET_STATE_CHANNEL, access: 'read', params: [],
    result: {
      type: 'object', properties: {
        remoteControlEnabled: flag,
        remoteTerminalEnabled: { ...flag, optional: true },
        keepAwake: flag,
        remotePowerControlEnabled: { ...flag, optional: true },
        linkStatus: { type: 'string', enum: ['stopped', 'connecting', 'online'] },
        directDataDeviceIds: { ...ids, optional: true },
        connectionIssue,
        standby: flag,
        controlledBy: {
          type: 'array', items: {
            type: 'object', properties: {
              deviceId: { type: 'string', nonBlank: true },
              name: { type: 'string' },
              activity: { type: 'string', enum: ['viewing', 'executing'], optional: true },
            },
          },
        },
        revokedControllers: ids,
        disabledControlDeviceIds: ids,
        unresponsiveDeviceIds: ids,
      },
    },
  },
  {
    ...local, channel: DEVICE_LINK_LIST_DEVICES_CHANNEL, access: 'read', params: [],
    result: {
      type: 'object', properties: {
        devices: { type: 'array', items: deviceView },
        accountDirectory: { ...flag, literal: true, optional: true },
      },
    },
  },
] as const satisfies readonly HostIpcEntry[];
