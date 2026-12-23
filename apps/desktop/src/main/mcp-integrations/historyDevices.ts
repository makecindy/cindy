import {
  DL_HISTORY_QUERY_CHANNEL,
  DeviceLinkError,
  type InvokeResultPayload,
} from '@cindy/device-link';
import { isCindyApp, isMobilePlatform } from '@cindy/maker-shared/device-list';
import type { HistoryRemoteDeps, HostDeviceEntry, HostDevicesResult } from '@cindy/mcps';
import type { DeviceLinkDeviceView } from '../../shared/deviceLinkIpc.js';
import { classifyRemoteHistoryError } from './remoteChatHistory.js';

export function projectHostDevices(devices: readonly DeviceLinkDeviceView[]): HostDeviceEntry[] {
  const result: HostDeviceEntry[] = devices
    .filter((d) => d.isSelf || (isCindyApp(d.app) && !isMobilePlatform(d.platform)))
    .map((d) => ({
      deviceId: d.isSelf ? 'local' : d.deviceId,
      deviceName: d.name,
      local: d.isSelf,
      online: d.isSelf ? true : d.online,
      available: d.isSelf || (d.online && d.controlEnabled && d.remoteControlEnabled),
      ...(!d.isSelf && (!d.online || !d.controlEnabled || !d.remoteControlEnabled)
        ? { unavailableReason: !d.online ? ('REMOTE_DEVICE_OFFLINE' as const) : ('REMOTE_DISABLED' as const) }
        : {}),
    }));
  if (!result.some((d) => d.local)) {
    result.unshift({ deviceId: 'local', deviceName: 'Local', local: true, online: true, available: true });
  }
  return result;
}

export function isHostDevicesSessionBlocked(input: {
  sharedTaskActive: boolean;
  sharedGuestTurnActive: boolean;
  accountScopedInput: boolean;
  channelRequesterIsOwner?: boolean;
}): boolean {
  if (input.sharedTaskActive || input.sharedGuestTurnActive) return true;
  if (input.channelRequesterIsOwner === false) return true;
  return !input.accountScopedInput;
}

export interface HostDeviceDirectorySnapshot {
  devices: readonly DeviceLinkDeviceView[];
  stale?: boolean;
  partial?: boolean;
}

export interface DesktopHostDevicesReaderPorts {
  withAccountDataAccess<T>(
    sessionId: string | undefined,
    operation: (assertCurrent: () => Promise<void>) => Promise<T>,
  ): Promise<T>;
  isSharedSessionBlocked(sessionId: string): boolean;
  canUseDeviceLink(): boolean;
  isBoundaryPending(): boolean;
  listDeviceDirectory?: () => Promise<HostDeviceDirectorySnapshot>;
  listDevices?: () => Promise<readonly DeviceLinkDeviceView[]>;
  captureRemoteAccess?: () => () => void;
}

export function createDesktopHostDevicesReader(
  ports: DesktopHostDevicesReaderPorts,
): (context: { sessionId?: string }) => Promise<HostDevicesResult> {
  const assertNotSharedSession = (sessionId: string | undefined): void => {
    if (sessionId && ports.isSharedSessionBlocked(sessionId)) {
      throw new Error('PERMISSION_DENIED');
    }
  };
  return async (context) => {
    let assertRemote: (() => void) | undefined;
    try {
      return await ports.withAccountDataAccess(context.sessionId, async (assertCurrent) => {
        await assertCurrent();
        assertNotSharedSession(context.sessionId);
        const readDirectory: (() => Promise<HostDeviceDirectorySnapshot>) | undefined = ports.listDeviceDirectory
          ?? (ports.listDevices ? async () => ({ devices: await ports.listDevices!() }) : undefined);
        if (!ports.canUseDeviceLink() || !readDirectory) {
          await assertCurrent();
          assertNotSharedSession(context.sessionId);
          return {
            devices: [{ deviceId: 'local', deviceName: 'Local', local: true, online: true, available: true }],
            crossDeviceAvailable: false,
          };
        }
        assertRemote = ports.captureRemoteAccess?.();
        const directory = await readDirectory();
        await assertCurrent();
        assertNotSharedSession(context.sessionId);
        assertRemote?.();
        return {
          devices: projectHostDevices(directory.devices),
          crossDeviceAvailable: true,
          ...(directory.stale === true ? { stale: true } : {}),
          ...(directory.partial === true ? { partial: true } : {}),
        };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      let remoteInvalidated = false;
      if (assertRemote) {
        try {
          assertRemote();
        } catch {
          remoteInvalidated = true;
        }
      }
      if (
        remoteInvalidated
        || ports.isBoundaryPending()
        || message === 'PERMISSION_DENIED'
        || message === 'OWNER_SCOPE_CHANGED'
        || message === 'History owner changed'
        || message === 'Account data is unavailable for this task'
        || message === 'Account changed'
        || message === 'Account data caller unavailable'
      ) {
        throw new Error('PERMISSION_DENIED');
      }
      throw error;
    }
  };
}

export function createHistoryRemoteDeps(deps: {
  listDevices(): Promise<{ devices: DeviceLinkDeviceView[] }>;
  getLocalDeviceId?(): string | null;
  captureAccess(): () => void;
  invoke(
    deviceId: string,
    channel: string,
    args: unknown[],
    options?: { preSend?: () => void },
  ): Promise<InvokeResultPayload>;
}): HistoryRemoteDeps {
  return {
    captureAccess: deps.captureAccess,
    getLocalDeviceId: deps.getLocalDeviceId,
    async listDevices() {
      const assertCurrent = deps.captureAccess();
      const { devices } = await deps.listDevices();
      assertCurrent();
      return projectHostDevices(devices).map(({ online: _online, ...device }) => device);
    },
    async query(deviceId, tool, args) {
      const assertCurrent = deps.captureAccess();
      try {
        const response = await deps.invoke(deviceId, DL_HISTORY_QUERY_CHANNEL, [{ tool, args }], {
          preSend: assertCurrent,
        });
        assertCurrent();
        if (!response.ok)
          return {
            ok: false,
            ...classifyRemoteHistoryError(response.error.code, response.error.message),
          };
        if (
          !response.result ||
          typeof response.result !== 'object' ||
          Array.isArray(response.result) ||
          typeof (response.result as Record<string, unknown>).ok !== 'boolean'
        ) {
          return { ok: false, errorCode: 'REMOTE_INVALID_RESPONSE' };
        }
        return response.result as Record<string, unknown>;
      } catch (error) {
        assertCurrent();
        return {
          ok: false,
          ...(error instanceof DeviceLinkError
            ? classifyRemoteHistoryError(error.code, error.message)
            : { errorCode: 'REMOTE_UNAVAILABLE' }),
        };
      }
    },
  };
}
