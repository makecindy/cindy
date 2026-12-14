import { ORCA_WORKER_ROLES_APPLY, ORCA_WORKER_ROLES_GET } from '@cindy/device-link';
import { workerRolesCommands, type WorkerRolesIdentity } from '../../../desktop/src/main/maker-ipc/workerRolesCore.js';
import type { HostOrca } from '../agent/orca.js';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';

type Ports<T> = Parameters<typeof workerRolesCommands<T>>[0];

export function createWorkerRolesStage5<T>(ports: Pick<Ports<T>, 'owner' | 'boundaryPending' | 'held' | 'holdGeneration' | 'mirror'> & {
  profileDir: string;
  originalCaller(source: T): WorkerRolesIdentity | null;
  captureLease(): DomainAdmissionLease | null;
  getOrca(): Pick<HostOrca, 'workerRoles' | 'workerRolesOwnerId'> | null;
}) {
  const commands = workerRolesCommands({
    ...ports,
    captureCaller: (source: T) => ports.originalCaller(source),
    captureWrite: () => captureDomainAdmission(ports.profileDir, ports.captureLease()),
    storage: () => {
      const orca = ports.getOrca();
      if (!orca || orca.workerRolesOwnerId !== ports.owner().dataOwnerId) throw new Error('[PRECONDITION_FAILED] Worker roles unavailable');
      return orca.workerRoles;
    },
  });
  return { [ORCA_WORKER_ROLES_GET]: commands.get, [ORCA_WORKER_ROLES_APPLY]: commands.apply };
}
