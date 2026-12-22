import fs from 'node:fs';
import path from 'node:path';
import { defaultManagedSshConfigPath, defaultSshConfigPath } from '@cindy/maker-remote-ssh';
import { withSecurityBoundaryLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import {
  commitSshHostPrefs, sshHostPrefsPath,
} from '../../../desktop/src/main/remote-ssh/sshHostPrefsCore.js';
import { cindyKnownHostsPath } from '../../../desktop/src/main/ssh-access/knownHostsFile.js';
import { lockDomainKey } from '../device-link/fsDomainKey.js';
import { createDesktopScanner, nodeProfileScanPorts } from '../agent/profile-coexistence.js';
import { directoryChainsAreLocal, prepareWindowsVolumeCheck, type LocalDirectoryIdentity } from './directory-local-filesystem.js';

export function sshDirectoryPaths(profileDir: string, homeDir: string) {
  return {
    userConfig: defaultSshConfigPath(homeDir),
    managedConfig: defaultManagedSshConfigPath(homeDir),
    terminalKnownHosts: cindyKnownHostsPath(homeDir),
    preferences: sshHostPrefsPath(profileDir),
  };
}

interface LaunchFence {
  profileDirs: readonly string[];
  assertCurrent(): void;
}

interface TakeoverOptions {
  homeDir: string;
  profileDir: string;
  accountInfo?: Parameters<typeof lockDomainKey>[1];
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

const HOST_EDIT_LOCK_WAIT_MS = 2_500;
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

function locationChains(sshDir: string, profileDir: string, stateDir: string) {
  return [readPhysicalDirectoryChain(sshDir), readPhysicalDirectoryChain(profileDir), readPhysicalDirectoryChain(stateDir)] as const;
}

type LocationChains = ReturnType<typeof locationChains>;

export async function checkSshDirectoryLocation(
  { homeDir, profileDir, accountInfo, captureLaunchFence }: Pick<TakeoverOptions, 'homeDir' | 'profileDir' | 'accountInfo' | 'captureLaunchFence'>,
  platform: NodeJS.Platform = process.platform,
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
  try {
    const domain = lockDomainKey('ssh-directory-writer', accountInfo);
    if (domain.kind !== 'key') throw new SshDirectoryWriteUnavailableError('unavailable');
    const lockRoot = path.dirname(domain.lockPath);
    let stateDir = lockRoot;
    const missing: string[] = [];
    while (missing.length < 2) {
      try {
        fs.realpathSync(stateDir);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        missing.unshift(path.basename(stateDir));
        stateDir = path.dirname(stateDir);
      }
    }
    const capture = () => locationChains(sshPath, profileDir, stateDir);
    const initial = capture();
    const local = platform === 'win32' ? await prepareWindowsVolumeCheck(initial)
      : (chains: LocationChains) => directoryChainsAreLocal(chains, platform);
    const verify = (chains: LocationChains) => {
      const [ssh, profile, state] = chains;
      if (!local(chains) || [state, profile].some(chain => chain.some(dir => sameDirectory(dir, ssh[0])))) {
        throw new SshDirectoryWriteUnavailableError('unavailable');
      }
    };
    verify(initial);
    const [ssh, profile] = initial;
    let state = initial[2];
    const assertCurrent = () => {
      try {
        const current = capture();
        verify(current);
        if (sameDirectory(current[0][0], ssh[0]) && sameDirectory(current[1][0], profile[0])
            && sameDirectory(current[2][0], state[0]) && current[2][0].path === state[0].path) return;
      } catch {
        throw new SshDirectoryWriteUnavailableError('unavailable');
      }
      throw new SshDirectoryWriteUnavailableError('expired');
    };
    if (platform === 'win32') assertCurrent();
    const assertDeliveryCurrent = () => { fence.assertCurrent(); assertCurrent(); };
    return { assertCurrent, assertDeliveryCurrent, withWriteLease<T>(
      assertWritable: () => void,
      run: (lease: DirectoryWriteLease) => Promise<T>,
      mode: 'immediate' | 'user-edit' = 'immediate',
    ) {
      while (missing.length) {
        const name = missing[0]!;
        assertWritable();
        fence.assertCurrent();
        assertCurrent();
        const child = path.join(state[0].path, name);
        try {
          fs.mkdirSync(child, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        const nextDir = path.join(stateDir, name);
        const current = locationChains(sshPath, profileDir, nextDir);
        verify(current);
        const parent = current[2][1];
        if (current[2][0].path !== child || !parent || !sameDirectory(parent, state[0])) {
          throw new SshDirectoryWriteUnavailableError('unavailable');
        }
        stateDir = nextDir;
        state = current[2];
        missing.shift();
      }
      const waitMs = mode === 'user-edit' ? HOST_EDIT_LOCK_WAIT_MS : 0;
      return withVerifiedWriteLease(profileDir, fence, domain.lockPath, waitMs, assertCurrent, assertWritable, run);
    } };
  } catch {
    throw new SshDirectoryWriteUnavailableError('unavailable');
  }
}

export async function withSshDirectoryWriteLease<T>(
  options: TakeoverOptions,
  run: (lease: DirectoryWriteLease) => Promise<T>,
): Promise<T> {
  if (!options.captureLaunchFence) throw new SshDirectoryWriteUnavailableError('disabled');
  const assertWritable = options.captureWriteAdmission();
  assertWritable();
  const location = await checkSshDirectoryLocation(options);
  return location.withWriteLease(assertWritable, run);
}

async function withVerifiedWriteLease<T>(
  profileDir: string, fence: LaunchFence, lock: string, waitMs: number, assertCurrent: () => void,
  assertWritable: () => void, run: (lease: DirectoryWriteLease) => Promise<T>,
): Promise<T> {
  const profiles = [...new Set([profileDir, ...fence.profileDirs])];
  const assertFence = () => {
    assertWritable();
    fence.assertCurrent();
    assertCurrent();
  };

  return withSecurityBoundaryLock(lock, {
    label: 'ssh-directory-writer',
    waitMs,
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
