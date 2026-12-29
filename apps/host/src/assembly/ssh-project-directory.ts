import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createSshDirectoryProjectCore } from '../agent/wave4/sshDirectoryProjectCore.js';
import { SSH_DIRECTORY_LEASE_CHANNELS, type SshDirectoryLeaseChannel } from '../agent/wave4/sshDirectoryLeaseCore.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { Wave4SshServices } from './wiring/wave4-ssh.js';

export function bindSshProjectDirectory(ports: Wave4SshServices) {
  const run = createSshDirectoryProjectCore({
    admission: () => ports.admission,
    holdGeneration: () => ports.taskWriteAdmission.profileHoldGeneration(),
    pool: () => ports.hostSsh?.pool ?? null,
  });
  const bind = (channel: SshDirectoryLeaseChannel): HostIpcBinding => async ([input, proof], request) => {
    const owner = ports.captureWave4(request);
    if (!owner) throwIpcError('PRECONDITION_FAILED', 'Original SSH window unavailable');
    return run(channel, request, owner.scope, input, proof);
  };
  const [stat, list, create] = SSH_DIRECTORY_LEASE_CHANNELS;
  return { [stat]: bind(stat), [list]: bind(list), [create]: bind(create) };
}
