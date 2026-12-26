import { wireSshDeviceHosts } from '../ssh-device-hosts.js';
import { bindSshProjectDirectory } from '../ssh-project-directory.js';
import { createSshKeyActionGrantCore } from '../../agent/wave4/sshKeyActionGrantCore.js';
import { createSshReadCore } from '../../agent/wave4/sshReadCore.js';
import type { SharedWiringServices } from './services.js';

export type Wave4SshServices = Pick<SharedWiringServices,
  'ownerBoundary' | 'sessionControlAdmission' | 'captureSshController' | 'targetedConfirmations' | 'eventHub' | 'hostLog' | 'captureWave4' | 'profileDir' | 'admission' | 'taskWriteAdmission' | 'hostSsh'>;

export function wireWave4Ssh(ports: Wave4SshServices) {
  let read: ReturnType<typeof createSshReadCore> | undefined;
  let keyActions: ReturnType<typeof createSshKeyActionGrantCore> | undefined;
  return {
    wave4SshDeviceHosts: wireSshDeviceHosts(ports),
    wave4SshDirectories: bindSshProjectDirectory(ports),
    wave4SshOwner: (request: Parameters<Wave4SshServices['captureWave4']>[0]) => ports.captureWave4(request),
    wave4SshRead(...args: Parameters<ReturnType<typeof createSshReadCore>>) {
      read ??= createSshReadCore({
        profileDir: ports.profileDir,
        admission: () => ports.admission,
        holdGeneration: () => ports.taskWriteAdmission.profileHoldGeneration(),
        pool: () => ports.hostSsh?.pool ?? null,
        restart: () => ports.hostSsh?.management?.restartCodex ?? null,
      });
      return read(...args);
    },
    wave4SshKeyActions(...args: Parameters<ReturnType<typeof createSshKeyActionGrantCore>>) {
      keyActions ??= createSshKeyActionGrantCore({
        admission: () => ports.admission,
        holdGeneration: () => ports.taskWriteAdmission.profileHoldGeneration(),
      });
      return keyActions(...args);
    },
  };
}
