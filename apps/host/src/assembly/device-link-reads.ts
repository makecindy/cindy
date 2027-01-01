import {
  DEVICE_LINK_CONNECTION_ISSUE_CHANNEL, DEVICE_LINK_GET_STATE_CHANNEL, DEVICE_LINK_LIST_DEVICES_CHANNEL,
  DEVICE_LINK_STATUS_CHANGED_CHANNEL, REMOTE_DESKTOP_SERVICE_CHANGED_CHANNEL, REMOTE_DESKTOP_SERVICE_IPC,
} from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostDeviceLink } from '../device-link.js';
import type { HostRemoteDesktop } from '../device-link/remoteDesktopCore.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';

type HostDeviceLink = ReturnType<typeof createHostDeviceLink>;
type Request = Parameters<HostIpcBinding>[1];

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly deviceLinkReads?: () => HostDeviceLink | null;
    readonly remoteDesktopService?: Pick<HostRemoteDesktop, 'readPermissions' | 'stopByUser'>;
  }
}

function stoppedState() {
  return {
    remoteControlEnabled: false,
    remoteTerminalEnabled: false,
    keepAwake: false,
    linkStatus: 'stopped' as const,
    connectionIssue: null,
    standby: false,
    controlledBy: [],
    revokedControllers: [] as string[],
    disabledControlDeviceIds: [] as string[],
    unresponsiveDeviceIds: [] as string[],
  };
}

function deviceView(device: Record<string, unknown>) {
  const info = device.deviceInfo && typeof device.deviceInfo === 'object' && !Array.isArray(device.deviceInfo)
    ? device.deviceInfo as Record<string, unknown>
    : null;
  return {
    deviceId: device.deviceId,
    name: device.name,
    ...(device.selfName !== undefined ? { selfName: device.selfName } : {}),
    ...(info === null && device.deviceInfo !== undefined ? { deviceInfo: null } : {}),
    ...(info ? {
      deviceInfo: {
        ...(typeof info.cpuLabel === 'string' ? { cpuLabel: info.cpuLabel } : {}),
        ...(typeof info.memoryGb === 'number' ? { memoryGb: info.memoryGb } : {}),
        ...(typeof info.osVersion === 'string' ? { osVersion: info.osVersion } : {}),
        ...(typeof info.modelLabel === 'string' ? { modelLabel: info.modelLabel } : {}),
      },
    } : {}),
    platform: typeof device.platform === 'string' ? device.platform : null,
    ...(typeof device.app === 'string' ? { app: device.app } : {}),
    appVersion: typeof device.appVersion === 'string' ? device.appVersion : null,
    lastSeenAt: typeof device.lastSeenAt === 'string' ? device.lastSeenAt : null,
    online: device.online === true,
    busy: device.busy === true,
    remoteControlEnabled: device.remoteControlEnabled === true,
    ...(typeof device.remoteDesktopEnabled === 'boolean' ? { remoteDesktopEnabled: device.remoteDesktopEnabled } : {}),
    controlEnabled: device.controlEnabled === true,
    isSelf: device.isSelf === true,
  };
}

export const deviceLinkReadsFamily = {
  family: 'device-link-reads',
  ports: { deviceLinkReads: 'lazy', remoteDesktopService: 'eager' },
  resultFields: {
    [DEVICE_LINK_GET_STATE_CHANNEL]: {
      result: {
        remoteControlEnabled: 'required', remoteTerminalEnabled: 'optional', keepAwake: 'required',
        remotePowerControlEnabled: 'optional', linkStatus: 'required', directDataDeviceIds: 'optional',
        connectionIssue: 'required', standby: 'required', controlledBy: 'required',
        revokedControllers: 'required', disabledControlDeviceIds: 'required', unresponsiveDeviceIds: 'required',
      },
      'result.connectionIssue': { kind: 'required', closeCode: 'optional', detail: 'optional', at: 'required' },
      'result.controlledBy[]': { deviceId: 'required', name: 'required', activity: 'optional' },
    },
    [DEVICE_LINK_LIST_DEVICES_CHANNEL]: {
      result: { devices: 'required', accountDirectory: 'optional' },
      'result.devices[]': {
        deviceId: 'required', name: 'required', selfName: 'optional', deviceInfo: 'optional',
        platform: 'required', app: 'optional', appVersion: 'required', lastSeenAt: 'required',
        online: 'required', busy: 'required', remoteControlEnabled: 'required',
        remoteDesktopEnabled: 'optional', controlEnabled: 'required', isSelf: 'required',
      },
      'result.devices[].deviceInfo': {
        cpuLabel: 'optional', memoryGb: 'optional', osVersion: 'optional', modelLabel: 'optional',
      },
    },
  },
  nativeOwnerPushChannels: [
    { channel: DEVICE_LINK_STATUS_CHANGED_CHANNEL, stampedOnly: true },
    { channel: DEVICE_LINK_CONNECTION_ISSUE_CHANNEL, stampedOnly: true },
    { channel: REMOTE_DESKTOP_SERVICE_CHANGED_CHANNEL, stampedOnly: true },
  ],
  nativeInternal: ctx => ({
    [REMOTE_DESKTOP_SERVICE_IPC.channel]: async ([action]) => {
      const service = ctx.remoteDesktopService;
      if (!service) throwIpcError('PRECONDITION_FAILED', 'Remote desktop service unavailable');
      if (action === 'permissions') return service.readPermissions();
      await service.stopByUser();
      return null;
    },
  }),
  bind: (ctx: HostAssemblyContext) => {
    const current = (request: Request) => {
      request.assertCallerAuthorized?.();
      const stamp = ctx.localDbAdmission.readOwnerStamp();
      if (!stamp.dataOwnerId || stamp.dataOwnerId !== request.owner.dataOwnerId
        || stamp.ownerGeneration !== request.owner.ownerGeneration
        || ctx.localDbAdmission.isOwnerBoundaryPending() || request.signal.aborted) {
        throwIpcError('OWNER_CHANGED', 'Device Link account changed');
      }
    };
    const stillCurrent = (request: Request) => () => {
      try { current(request); return true; } catch { return false; }
    };
    return {
      [DEVICE_LINK_LIST_DEVICES_CHANNEL]: async (_args: readonly unknown[], request: Request) => {
        current(request);
        const link = ctx.deviceLinkReads?.();
        if (!link) throwIpcError('PERMISSION_DENIED', 'Device Link requires a Cindy account.');
        const result = await link.listAccountDevices();
        current(request);
        request.registerReplyCheck?.(stillCurrent(request));
        return {
          devices: result.devices.map(device => deviceView(device as unknown as Record<string, unknown>)),
          ...(result.accountDirectory === true ? { accountDirectory: true as const } : {}),
        };
      },
      [DEVICE_LINK_GET_STATE_CHANNEL]: (_args: readonly unknown[], request: Request) => {
        current(request);
        const link = ctx.deviceLinkReads?.();
        if (!link) return stoppedState();
        const state = link.desktopState();
        current(request);
        request.registerReplyCheck?.(stillCurrent(request));
        return state;
      },
    };
  },
} satisfies HostFamilyAssembly;
