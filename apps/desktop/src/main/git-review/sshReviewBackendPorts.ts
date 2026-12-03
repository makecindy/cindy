/**
 * Platform ports for the SSH workspace review backend.
 *
 * Desktop binds the Electron SSH pool and remote file browser in
 * `sshReviewBackendPorts.desktop.ts`. The Node Host leaves these ports unbound,
 * so local Git review runs natively while SSH sessions report unavailability.
 */

import type { ExecOpts, ExecResult } from '@cindy/maker-remote-ssh';

export interface SshReviewHost {
  exec(command: string, options?: ExecOpts): Promise<ExecResult>;
}

export interface RemoteFileBrowser {
  request(
    hostId: string,
    method: 'stat' | 'readFileChunk',
    params: Record<string, unknown>,
  ): Promise<unknown>;
}

export interface SshReviewPlatformPorts {
  ensureHostReady(hostId: string): Promise<void>;
  getHost(hostId: string): SshReviewHost;
  getFileBrowser(): RemoteFileBrowser;
}

const defaultUnboundPorts: SshReviewPlatformPorts = {
  ensureHostReady: async () => {
    throw new Error('[SSH_UNAVAILABLE] SSH workspace review is unavailable on this host');
  },
  getHost: () => {
    throw new Error('[SSH_UNAVAILABLE] SSH review host is not available');
  },
  getFileBrowser: () => {
    throw new Error('[SSH_UNAVAILABLE] SSH review file browser is not available');
  },
};

let configuredPorts: SshReviewPlatformPorts | null = null;

/** Called by the Desktop composition root to wire Electron SSH review ports. */
export function configureSshReviewPlatformPorts(ports: SshReviewPlatformPorts): void {
  configuredPorts = ports;
}

export function getSshReviewPlatformPorts(): SshReviewPlatformPorts {
  return configuredPorts ?? defaultUnboundPorts;
}
