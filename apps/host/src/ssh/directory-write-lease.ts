import fs from 'node:fs';
import path from 'node:path';
import { defaultManagedSshConfigPath, defaultSshConfigPath } from '@cindy/maker-remote-ssh';
import { withSecurityBoundaryLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import {
  commitSshHostPrefs, sshHostPrefsPath,
} from '../../../desktop/src/main/remote-ssh/sshHostPrefsCore.js';
import { cindyKnownHostsPath } from '../../../desktop/src/main/ssh-access/knownHostsFile.js';
import { createDesktopScanner, nodeProfileScanPorts } from '../agent/profile-coexistence.js';

export function sshDirectoryPaths(profileDir: string, homeDir: string) {
  return {
    userConfig: defaultSshConfigPath(homeDir),
    managedConfig: defaultManagedSshConfigPath(homeDir),
    terminalKnownHosts: cindyKnownHostsPath(homeDir),
    preferences: sshHostPrefsPath(profileDir),
  };
}

interface LaunchFence {
  stateDir: string;
  profileDirs: readonly string[];
  assertCurrent(): void;
}

interface TakeoverOptions {
  homeDir: string;
  profileDir: string;
  captureWriteAdmission(): () => void;
  captureLaunchFence?: (sshDir: string) => LaunchFence | null;
}

export class SshDirectoryWriteUnavailableError extends Error {
  constructor(readonly reason: 'disabled' | 'busy' | 'unavailable' | 'legacy-writer' | 'expired') {
    super(`SSH directory write takeover unavailable: ${reason}`);
    this.name = 'SshDirectoryWriteUnavailableError';
  }
}

interface DirectoryWriteLease {
  assertCurrent(): void;
  commitPreferences(
    change: Parameters<typeof commitSshHostPrefs>[1],
    log: Parameters<typeof commitSshHostPrefs>[2],
    expectedRevision?: string | null,
  ): ReturnType<typeof commitSshHostPrefs>;
}

const readOnlyScanPorts = { ...nodeProfileScanPorts, async unlink() {} };

async function refuseLegacyWriters(profileDirs: readonly string[]): Promise<void> {
  for (const profile of profileDirs) {
    const scan = createDesktopScanner(profile, readOnlyScanPorts, undefined, { includeClients: true });
    if ((await scan()).length > 0) throw new SshDirectoryWriteUnavailableError('legacy-writer');
  }
}

export async function withSshDirectoryWriteLease<T>(
  options: TakeoverOptions,
  run: (lease: DirectoryWriteLease) => Promise<T>,
): Promise<T> {
  if (!options.captureLaunchFence) throw new SshDirectoryWriteUnavailableError('disabled');
  const { homeDir, profileDir } = options;
  const assertWritable = options.captureWriteAdmission();
  assertWritable();
  const sshPath = path.dirname(defaultSshConfigPath(homeDir));
  const sshDir = fs.realpathSync(sshPath);
  const root = fs.statSync(sshDir, { bigint: true });
  if (!root.isDirectory() || root.ino === 0n) throw new SshDirectoryWriteUnavailableError('unavailable');
  const fence = options.captureLaunchFence(sshDir);
  if (!fence) throw new SshDirectoryWriteUnavailableError('disabled');
  const stateDir = fs.realpathSync(fence.stateDir);
  const insideSshDirectory = (directory: string) => {
    const relative = path.relative(sshDir, directory);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  };
  if (insideSshDirectory(stateDir) || insideSshDirectory(fs.realpathSync(profileDir))) {
    throw new SshDirectoryWriteUnavailableError('unavailable');
  }
  const state = fs.statSync(stateDir, { bigint: true });
  if (!state.isDirectory() || state.ino === 0n) throw new SshDirectoryWriteUnavailableError('unavailable');
  const profiles = [...new Set([profileDir, ...fence.profileDirs])];
  const lock = path.join(stateDir, `ssh-directory-writer-${root.dev}-${root.ino}.lock`);
  const assertFence = () => {
    assertWritable();
    fence.assertCurrent();
    const current = fs.statSync(sshPath, { bigint: true });
    const currentState = fs.statSync(fence.stateDir, { bigint: true });
    if (current.dev !== root.dev || current.ino !== root.ino
        || currentState.dev !== state.dev || currentState.ino !== state.ino) {
      throw new SshDirectoryWriteUnavailableError('expired');
    }
  };

  return withSecurityBoundaryLock(lock, {
    label: 'ssh-directory-writer',
    waitMs: 0,
    beforeAttempt: assertFence,
  }, async status => {
    if (!status.held) throw new SshDirectoryWriteUnavailableError(status.reason);
    await refuseLegacyWriters(profiles);
    assertFence();
    let active = true;
    const assertCurrent = () => {
      if (!active) throw new SshDirectoryWriteUnavailableError('expired');
      assertFence();
    };
    try {
      return await run({
        assertCurrent,
        commitPreferences(change, log, expectedRevision) {
          return commitSshHostPrefs(profileDir, change, log, {
            assertWritable: assertCurrent, expectedRevision,
          });
        },
      });
    } finally {
      active = false;
    }
  });
}
