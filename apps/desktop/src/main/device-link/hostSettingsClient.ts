import type { DeviceLinkDeviceView, DeviceLinkState } from '../../shared/deviceLinkIpc.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import type { HostClient, HostDelegationConfig } from '../host-delegation.js';
import type { HostIpcOwnerView } from '../host-ipc-proxy.js';

/** Local native settings only. The Host retains the relay credentials and writes. */
export function createHostDeviceLinkSettingsClient(
  config: Pick<HostDelegationConfig, 'instanceId'>,
  client: HostClient,
  readOwner: () => HostIpcOwnerView,
) {
  async function request<T>(action: string, fields: Record<string, unknown> = {}): Promise<T> {
    const owner = readOwner();
    if (!owner.canEnterApp || !owner.dataOwnerId) {
      throw createIpcError('PRECONDITION_FAILED', 'The Host account is not ready.');
    }
    if (!config.instanceId) {
      throw createIpcError('PRECONDITION_FAILED', 'Device Link settings require a pinned Host instance.');
    }
    const result = await client.request('/control/remote', {
      action, instanceId: config.instanceId,
      owner: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration },
      ...fields,
    }, AbortSignal.timeout(15_000));
    const current = readOwner();
    if (!current.canEnterApp || owner.dataOwnerId !== current.dataOwnerId || owner.ownerGeneration !== current.ownerGeneration) {
      throw createIpcError('PRECONDITION_FAILED', 'The Host account changed.');
    }
    return result as T;
  }
  let directoryFlight: { owner: HostIpcOwnerView; result: Promise<{ devices: DeviceLinkDeviceView[] }> } | undefined;
  return {
    async state(keepAwake: boolean): Promise<DeviceLinkState> {
      const state = await request<Omit<DeviceLinkState, 'keepAwake'>>('desktop-get-state');
      return { ...state, keepAwake };
    },
    listDevices() {
      const owner = readOwner();
      if (owner.canEnterApp && directoryFlight?.owner.dataOwnerId === owner.dataOwnerId
        && directoryFlight.owner.ownerGeneration === owner.ownerGeneration) return directoryFlight.result;
      const result = request<{ devices: DeviceLinkDeviceView[] }>('desktop-list-devices').finally(() => {
        if (directoryFlight?.result === result) directoryFlight = undefined;
      });
      directoryFlight = { owner, result };
      return result;
    },
    setEnabled(enabled: unknown) {
      if (typeof enabled !== 'boolean') throw createIpcError('INVALID_PARAMS', 'enabled must be a boolean');
      return request<{ remoteControlEnabled: boolean }>('desktop-set-enabled', { enabled });
    },
  };
}

export type HostDeviceLinkSettingsClient = ReturnType<typeof createHostDeviceLinkSettingsClient>;
