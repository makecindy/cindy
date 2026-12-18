import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { RELAY_CONFIG_DIR } from '../../../desktop/src/main/device-link/selfHostedRelayConfigCore.js';
import {
  createRelayHostRunner,
  RELAY_HOST_LOCK_FILE,
  type RelayHostLock,
  type RelayHostServer,
  type RelayHostStartResult,
} from '../../../desktop/src/main/device-link/selfHostedRelayHostRunnerCore.js';

export const RELAY_HOST_DATA_DIR = 'host';

export function relayHostDataDir(profileDir: string, owner: string) {
  return ownerScopedPath(profileDir, owner, RELAY_CONFIG_DIR, RELAY_HOST_DATA_DIR);
}

export function relayHostLockFile(profileDir: string, owner: string) {
  return ownerScopedPath(profileDir, owner, RELAY_CONFIG_DIR, RELAY_HOST_LOCK_FILE);
}

export interface HostRelayHostPorts<T extends RelayHostServer> {
  profileDir: string;
  owner: string;
  lock(file: string): RelayHostLock;
  isInitialized(dataDir: string): boolean;
  startServer(options: { dataDir: string; host: '127.0.0.1'; port: number }): Promise<T>;
  onCloseFailed?(error: unknown): void;
}

export class RelayHostNotInitialized extends Error {
  readonly code = 'RELAY_HOST_NOT_INITIALIZED';
  constructor() {
    super('The local relay has not been set up on this computer');
  }
}

export function createHostRelayHost<T extends RelayHostServer>(ports: HostRelayHostPorts<T>) {
  if (!ports.owner) throw new Error('A relay owner is required');
  const dataDir = relayHostDataDir(ports.profileDir, ports.owner);
  const lockFile = relayHostLockFile(ports.profileDir, ports.owner);
  const runner = createRelayHostRunner<T>({
    lock: () => ports.lock(lockFile),
    onCloseFailed: ports.onCloseFailed,
  });

  function start(options: { port: number }): Promise<RelayHostStartResult<T>> {
    return runner.start(`loopback:${options.port}`, async (check) => {
      if (!ports.isInitialized(dataDir)) throw new RelayHostNotInitialized();
      check();
      const server = await ports.startServer({ dataDir, host: '127.0.0.1', port: options.port });
      try {
        check();
      } catch (error) {
        await server.close({ retire: false });
        throw error;
      }
      return server;
    });
  }

  return {
    owner: ports.owner,
    dataDir,
    lockFile,
    start,
    stop: runner.stop,
    state: runner.state,
    drained: runner.drained,
    server: runner.server,
    holdsLock: runner.holdsLock,
  };
}

export type HostRelayHost<T extends RelayHostServer> = ReturnType<typeof createHostRelayHost<T>>;
