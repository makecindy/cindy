import path from 'node:path';
import { FileHostKeyStore } from '@cindy/maker-remote-ssh/host-keys';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';

/** Both launchers use the same lock, which verifies ownership before admitting a trust write. */
export function createProfileHostKeyStore(profileDir: string, captureWriteAdmission?: () => () => void): FileHostKeyStore {
  const file = path.join(profileDir, 'remote-ssh', 'known-hosts.json');
  // Lock in the existing profile root so a refused first write leaves no trust directory.
  const lock = path.join(profileDir, 'remote-ssh-known-hosts.lock');
  return new FileHostKeyStore(file, (options, task) => withSecurityBoundaryLock(lock, options, task), captureWriteAdmission);
}
