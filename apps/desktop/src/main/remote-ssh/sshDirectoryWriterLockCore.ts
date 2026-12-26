import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const LOCK_WAIT_MS = 12_000;

export function sshDirectoryWriterLockPath(homedir = os.userInfo().homedir): string | null {
  if (!path.isAbsolute(homedir) || (process.platform === 'win32' && path.parse(homedir).root.length === 1)) return null;
  return path.join(homedir, '.cindy', '.locks', 'ssh-directory-writer.lock');
}

export async function withSshDirectoryWriterLock<T>(
  work: () => Promise<T>,
  options: { lockPath?: string | null; waitMs?: number } = {},
): Promise<T> {
  let lockPath: string | null;
  try {
    lockPath = options.lockPath === undefined ? sshDirectoryWriterLockPath() : options.lockPath;
  } catch {
    lockPath = null;
  }
  if (!lockPath) throwIpcError('SSH_CONFIG_IO_FAILED', 'The SSH directory lock is unavailable');
  await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 })
    .catch(() => throwIpcError('SSH_CONFIG_IO_FAILED', 'The SSH directory lock is unavailable'));
  return withSecurityBoundaryLock(lockPath, { label: 'ssh-directory-writer', waitMs: options.waitMs ?? LOCK_WAIT_MS },
    async status => {
      if (!status.held && status.reason === 'busy') {
        throwIpcError('SSH_CONFIG_CONCURRENT_MODIFICATION', 'Another Cindy process is writing the SSH directory');
      }
      if (!status.held) throwIpcError('SSH_CONFIG_IO_FAILED', 'The SSH directory lock is unavailable');
      return work();
    });
}
