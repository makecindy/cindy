import { homedir } from 'node:os';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import type { SetupSshHostPorts } from '../agent/wave4/setupSshHostsCore.js';
import { hostSetupSshPorts } from '../agent/wave4/setupTransferSshCore.js';
import { assembleSshDirectoryOperations } from './ssh-directory-operations-stage5.js';
import { assertNoSshSessionReferences, releasedSshLaunchFence } from './ssh-local-references.js';
import type { SharedWiringServices } from './wiring/services.js';

export type SetupTransferSshServices = Partial<Pick<SharedWiringServices,
  'hostSsh' | 'profileDir' | 'admission' | 'taskWriteAdmission'>>;

export function hostSetupTransferSsh(services: SetupTransferSshServices, assertCurrent: () => void,
  homeDir = homedir()): SetupSshHostPorts | null {
  const { hostSsh: runtime, profileDir, admission, taskWriteAdmission } = services;
  const management = runtime?.management;
  const database = getCurrentDbClientSnapshot();
  if (!runtime || !management || !profileDir || !admission || !taskWriteAdmission || !database?.client.withMemberDatabase) return null;
  const owned = () => {
    assertCurrent();
    if (services.hostSsh !== runtime || runtime.management !== management || services.admission !== admission)
      throwIpcError('OWNER_CHANGED', 'SSH runtime changed');
  };
  return hostSetupSshPorts({
    pool: runtime.pool, management, lease: admission, operations: assembleSshDirectoryOperations,
    directory: {
      profileDir, homeDir, captureLaunchFence: releasedSshLaunchFence,
      captureWriteAdmission: () => captureHostTaskWriteAdmission(taskWriteAdmission,
        { owner: taskWriteAdmission.readOwnerStamp() }),
    },
    noSessionReferences: id => assertNoSshSessionReferences(database, id,
      () => throwIpcError('OWNER_CHANGED', 'The local database changed')),
  }, owned);
}
