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

function readDirectoryIdentity(directory: string) {
  const stat = fs.statSync(directory, { bigint: true });
  if (!stat.isDirectory() || stat.ino === 0n) throw new SshDirectoryWriteUnavailableError('unavailable');
  return stat;
}

type DirectoryIdentity = Pick<ReturnType<typeof readDirectoryIdentity>, 'dev' | 'ino'>;

function sameDirectory(left: DirectoryIdentity, right: DirectoryIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function insidePhysicalDirectory(directory: string, ancestor: DirectoryIdentity): boolean {
  for (let current = directory; ; current = path.dirname(current)) {
    if (sameDirectory(readDirectoryIdentity(current), ancestor)) return true;
    if (path.dirname(current) === current) return false;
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
  const root = readDirectoryIdentity(sshDir);
  const fence = options.captureLaunchFence(sshDir);
  if (!fence) throw new SshDirectoryWriteUnavailableError('disabled');
  const stateDir = fs.realpathSync(fence.stateDir);
  const profilePath = fs.realpathSync(profileDir);
  if (insidePhysicalDirectory(stateDir, root) || insidePhysicalDirectory(profilePath, root)) {
    throw new SshDirectoryWriteUnavailableError('unavailable');
  }
  const state = readDirectoryIdentity(stateDir);
  const profile = readDirectoryIdentity(profilePath);
  const profiles = [...new Set([profileDir, ...fence.profileDirs])];
  const lock = path.join(stateDir, `ssh-directory-writer-${root.dev}-${root.ino}.lock`);
  const assertFence = () => {
    assertWritable();
    fence.assertCurrent();
    const currentState = fs.realpathSync(fence.stateDir);
    const currentProfile = fs.realpathSync(profileDir);
    if (!sameDirectory(readDirectoryIdentity(sshPath), root)
        || !sameDirectory(readDirectoryIdentity(currentState), state)
        || !sameDirectory(readDirectoryIdentity(currentProfile), profile)
        || insidePhysicalDirectory(currentState, root) || insidePhysicalDirectory(currentProfile, root)) {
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
