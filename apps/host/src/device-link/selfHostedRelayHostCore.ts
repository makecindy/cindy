import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { RELAY_CONFIG_DIR } from '../../../desktop/src/main/device-link/selfHostedRelayConfigCore.js';
import {
  createRelayHostRunner,
  RELAY_HOST_LOCK_FILE,
  type RelayHostDrainResult,
  type RelayHostHandOverProof,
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
    return runner.start(`loopback:${options.port}`, async (check, _signal, adopt) => {
      if (!ports.isInitialized(dataDir)) throw new RelayHostNotInitialized();
      check();
      const server = adopt(await ports.startServer({ dataDir, host: '127.0.0.1', port: options.port }));
      check();
      return server;
    });
  }

  let lease: { generation: number; controller: AbortController } | null = null;

  function retireLease() {
    lease?.controller.abort();
    lease = null;
  }

  async function takeOver(proof: RelayHostHandOverProof | null | undefined, options: { port: number }): Promise<
    | { status: 'running'; server: T; lease: { generation: number; signal: AbortSignal } }
    | { status: 'not-released' }
    | Exclude<RelayHostStartResult<T>, { status: 'running' }>
  > {
    if (proof?.status !== 'released' || proof.lockFile !== lockFile) return { status: 'not-released' };
    runner.resume();
    const result = await start(options);
    if (result.status !== 'running') return result;
    const current = runner.state();
    if (current.status !== 'running' || current.generation !== result.generation || runner.server() !== result.server ||
        !runner.holdsLock()) {
      return { status: 'superseded' };
    }
    if (lease?.generation !== result.generation) {
      retireLease();
      lease = { generation: result.generation, controller: new AbortController() };
    }
    return { status: 'running', server: result.server, lease: { generation: lease.generation, signal: lease.controller.signal } };
  }

  async function handBack(): Promise<RelayHostHandOverProof> {
    retireLease();
    const result: RelayHostDrainResult = await runner.handOver();
    return result === 'released' ? { status: 'released', lockFile, releasedAt: Date.now() } : { status: 'unconfirmed' };
  }

  return {
    owner: ports.owner,
    dataDir,
    lockFile,
    start,
    takeOver,
    handBack,
    stop(options?: { retire?: boolean }) {
      retireLease();
      return runner.stop(options);
    },
    state: runner.state,
    drained: runner.drained,
    server: runner.server,
    holdsLock: runner.holdsLock,
  };
}

export type HostRelayHost<T extends RelayHostServer> = ReturnType<typeof createHostRelayHost<T>>;
