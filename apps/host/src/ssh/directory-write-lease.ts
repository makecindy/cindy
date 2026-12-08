import fs from 'node:fs';
import path from 'node:path';
import { defaultManagedSshConfigPath, defaultSshConfigPath } from '@cindy/maker-remote-ssh';
import { withSecurityBoundaryLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import {
  commitSshHostPrefs, sshHostPrefsPath,
} from '../../../desktop/src/main/remote-ssh/sshHostPrefsCore.js';
import { cindyKnownHostsPath } from '../../../desktop/src/main/ssh-access/knownHostsFile.js';
import { createDesktopScanner, nodeProfileScanPorts } from '../agent/profile-coexistence.js';
import { directoryChainsAreLocal, type LocalDirectoryIdentity } from './directory-local-filesystem.js';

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

function readPhysicalDirectoryChain(directory: string): [LocalDirectoryIdentity, ...LocalDirectoryIdentity[]] {
  const readDirectory = (name: string): LocalDirectoryIdentity => {
    const stat = fs.statSync(name, { bigint: true });
    if (!stat.isDirectory() || stat.ino === 0n) throw new SshDirectoryWriteUnavailableError('unavailable');
    return { path: name, dev: stat.dev, ino: stat.ino };
  };
  const physical = fs.realpathSync(directory);
  const chain: [LocalDirectoryIdentity, ...LocalDirectoryIdentity[]] = [readDirectory(physical)];
  for (let current = physical; path.dirname(current) !== current;) {
    current = path.dirname(current);
    chain.push(readDirectory(current));
  }
  return chain;
}

function sameDirectory(left: LocalDirectoryIdentity, right: LocalDirectoryIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function inspectLocation(sshPath: string, profileDir: string, stateDir: string) {
  try {
    const ssh = readPhysicalDirectoryChain(sshPath);
    const profile = readPhysicalDirectoryChain(profileDir);
    const state = readPhysicalDirectoryChain(stateDir);
    if (!directoryChainsAreLocal([ssh, profile, state])
        || state[0].dev !== profile[0].dev
        || state.some(directory => sameDirectory(directory, ssh[0]))
        || profile.some(directory => sameDirectory(directory, ssh[0]))) {
      throw new SshDirectoryWriteUnavailableError('unavailable');
    }
    return { ssh: ssh[0], profile: profile[0], state: state[0] };
  } catch {
    throw new SshDirectoryWriteUnavailableError('unavailable');
  }
}

export function checkSshDirectoryLocation(
  { homeDir, profileDir, captureLaunchFence }: Pick<TakeoverOptions, 'homeDir' | 'profileDir' | 'captureLaunchFence'>,
) {
  const sshPath = path.dirname(defaultSshConfigPath(homeDir));
  let sshDir: string;
  try {
    sshDir = fs.realpathSync(sshPath);
  } catch {
    throw new SshDirectoryWriteUnavailableError('unavailable');
  }
  const fence = captureLaunchFence?.(sshDir);
  if (!fence) throw new SshDirectoryWriteUnavailableError('disabled');
  const expected = inspectLocation(sshPath, profileDir, fence.stateDir);
  return { fence, expected, assertCurrent() {
    const current = inspectLocation(sshPath, profileDir, fence.stateDir);
    if (!sameDirectory(current.ssh, expected.ssh)
        || !sameDirectory(current.state, expected.state) || current.state.path !== expected.state.path
        || !sameDirectory(current.profile, expected.profile)) {
      throw new SshDirectoryWriteUnavailableError('expired');
    }
  } };
}

export async function withSshDirectoryWriteLease<T>(
  options: TakeoverOptions,
  run: (lease: DirectoryWriteLease) => Promise<T>,
): Promise<T> {
  if (!options.captureLaunchFence) throw new SshDirectoryWriteUnavailableError('disabled');
  const { profileDir } = options;
  const assertWritable = options.captureWriteAdmission();
  assertWritable();
  const { fence, expected, assertCurrent } = checkSshDirectoryLocation(options);
  const profiles = [...new Set([profileDir, ...fence.profileDirs])];
  const lock = path.join(expected.state.path, `ssh-directory-writer-${expected.ssh.dev}-${expected.ssh.ino}.lock`);
  const assertFence = () => {
    assertWritable();
    fence.assertCurrent();
    assertCurrent();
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
