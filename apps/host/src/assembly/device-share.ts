import { createHostSharedTaskNetworkPorts, type SharedTaskSelectionTransport } from '../agent/wave4/sharedTaskSelectionCore.js';
import type { DeviceShareRecovery } from '../agent/wave4/deviceShareOwnerCore.js';
import type { SharedWiringServices } from './wiring/services.js';

export type DeviceShareServices = Pick<SharedWiringServices,
  'account' | 'accountUser' | 'runtime' | 'profileDir' | 'serverApi' | 'captureOwnerCredentials' | 'admission' |
  'taskWriteAdmission' | 'hostWriteRefusal'
> & { readonly currentDeviceId: string | null };

export function captureDeviceShareRecovery(
  s: DeviceShareServices,
  transport: () => SharedTaskSelectionTransport | null,
  endpointDir: string,
): DeviceShareRecovery | null {
  const { dataOwnerId: owner, ownerGeneration } = s.taskWriteAdmission.readOwnerStamp();
  const lease = s.admission;
  const device = s.currentDeviceId;
  const hold = s.taskWriteAdmission.profileHoldGeneration();
  if (!owner || !lease || !device) return null;
  const current = () => {
    const stamp = s.taskWriteAdmission.readOwnerStamp();
    return s.admission === lease && !s.taskWriteAdmission.isOwnerBoundaryPending()
      && stamp.dataOwnerId === owner && stamp.ownerGeneration === ownerGeneration
      && s.account.authenticated && s.accountUser?.id === owner && s.runtime.owner === owner
      && !s.hostWriteRefusal() && s.taskWriteAdmission.profileHoldGeneration() === hold && s.currentDeviceId === device;
  };
  const assertOwner = () => {
    if (!current()) throw new Error('DEVICE_SHARE_OWNER_CHANGED');
    lease.assertCurrent();
  };
  assertOwner();
  const credentials = (check: () => void) => s.captureOwnerCredentials('codec', check);
  const deviceId = () => current() ? device : null;
  const network = createHostSharedTaskNetworkPorts({
    profileDir: s.profileDir, current, account: () => s.account, accountUser: () => s.accountUser,
    runtimeOwner: () => s.runtime.owner, deviceId, hasExplicitDeviceId: () => true,
    endpointDir: () => endpointDir, transport, credentials, serverApi: s.serverApi,
  });
  return { owner, direct: { credentials, deviceId, network }, assertOwner };
}
