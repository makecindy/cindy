import { randomUUID } from 'node:crypto';
import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { RELAY_CONFIG_DIR } from '../../../desktop/src/main/device-link/selfHostedRelayConfigCore.js';
import {
  readRelayHandover,
  RELAY_HANDOVER_FILE,
  RelayHandoverError,
  writeRelayHandover,
  type RelayHandoverPhase,
  type RelayHandoverProof,
} from '../../../desktop/src/main/device-link/selfHostedRelayHandoverCore.js';
import {
  createRelayHostRunner,
  RELAY_HOST_LOCK_FILE,
  type RelayHostLock,
  type RelayHostServer,
  type RelayHostStartResult,
} from '../../../desktop/src/main/device-link/selfHostedRelayHostRunnerCore.js';
import type { DocumentRegistration, RequestDocumentScope } from '../assembly/request-document.js';

export const RELAY_HOST_DATA_DIR = 'host';

export function relayHostDataDir(profileDir: string, owner: string) {
  return ownerScopedPath(profileDir, owner, RELAY_CONFIG_DIR, RELAY_HOST_DATA_DIR);
}

export function relayHostLockFile(profileDir: string, owner: string) {
  return ownerScopedPath(profileDir, owner, RELAY_CONFIG_DIR, RELAY_HOST_LOCK_FILE);
}

export function relayHandoverFile(profileDir: string, owner: string) {
  return ownerScopedPath(profileDir, owner, RELAY_CONFIG_DIR, RELAY_HANDOVER_FILE);
}

export interface HostRelayHostAdmission {
  readOwnerStamp(): HostIpcOwnerStamp | null;
  isOwnerBoundaryPending(): boolean;
  profileHoldGeneration(): unknown;
  isHeldForDesktop(): boolean;
  captureDocument(ctx: HostIpcHandlerContext): RequestDocumentScope | null;
}

export interface HostRelayHostPorts<T extends RelayHostServer> {
  profileDir: string;
  owner: string;
  lock(file: string): RelayHostLock;
  isInitialized(dataDir: string): boolean;
  startServer(options: { dataDir: string; host: '127.0.0.1'; port: number }): Promise<T>;
  admission?: HostRelayHostAdmission;
  instance?: string;
  now?(): number;
  onCloseFailed?(error: unknown): void;
  onRetired?(event: { handoverId: string; reason: string; returned: HostRelayHandBackResult }): void;
}

export class RelayHostNotInitialized extends Error {
  readonly code = 'RELAY_HOST_NOT_INITIALIZED';
  constructor() {
    super('The local relay has not been set up on this computer');
  }
}

export type HostRelayHandBackResult =
  | { status: 'returned'; handoverId: string }
  | { status: 'unconfirmed' }
  | { status: 'busy' }
  | { status: 'not-found' };

export type HostRelayTakeOverResult<T extends RelayHostServer> =
  | { status: 'running'; server: T; lease: { handoverId: string; generation: number; signal: AbortSignal } }
  | { status: 'not-released' }
  | { status: 'window-retired'; returned?: HostRelayHandBackResult }
  | { status: 'busy' }
  | { status: 'held' }
  | { status: 'stop-unconfirmed' }
  | { status: 'failed'; error: unknown; returned: HostRelayHandBackResult };

export type HostRelayHandoverStatus =
  | { status: 'none' }
  | { status: 'unreadable' }
  | { status: 'record'; handoverId: string; phase: RelayHandoverPhase; live: boolean };

interface Origin {
  readonly handoverId: string;
  readonly registration: DocumentRegistration;
}

interface Lease extends Origin {
  readonly generation: number;
  readonly controller: AbortController;
  readonly current: () => boolean;
}

function sameStamp(left: HostIpcOwnerStamp | null, right: HostIpcOwnerStamp | null) {
  return !!left && !!right && !!left.dataOwnerId && left.dataOwnerId === right.dataOwnerId &&
    left.ownerGeneration === right.ownerGeneration;
}

function sameWindow(left: DocumentRegistration, right: DocumentRegistration) {
  return left.connection === right.connection && left.document === right.document;
}

function errorCode(error: unknown) {
  return (error as { code?: unknown } | null)?.code;
}

export function createHostRelayHost<T extends RelayHostServer>(ports: HostRelayHostPorts<T>) {
  if (!ports.owner) throw new Error('A relay owner is required');
  const dataDir = relayHostDataDir(ports.profileDir, ports.owner);
  const lockFile = relayHostLockFile(ports.profileDir, ports.owner);
  const handoverFile = relayHandoverFile(ports.profileDir, ports.owner);
  const instance = ports.instance ?? randomUUID();
  const now = ports.now ?? Date.now;
  const runner = createRelayHostRunner<T>({
    lock: () => ports.lock(lockFile),
    onCloseFailed: ports.onCloseFailed,
  });
  let lease: Lease | null = null;
  let starting: Origin | null = null;
  let leaseEpoch = 0;
  let stopEpoch = 0;

  function start(options: { port: number }): Promise<RelayHostStartResult<T>> {
    return runner.start(`loopback:${options.port}`, async (check, _signal, adopt) => {
      if (!ports.isInitialized(dataDir)) throw new RelayHostNotInitialized();
      check();
      const server = adopt(await ports.startServer({ dataDir, host: '127.0.0.1', port: options.port }));
      check();
      return server;
    });
  }

  function retireLease(handoverId?: string) {
    if (!lease || (handoverId !== undefined && lease.handoverId !== handoverId)) return;
    lease.controller.abort();
    lease = null;
  }

  function returnedAlready(handoverId: string) {
    const read = readRelayHandover(handoverFile);
    return read.status === 'record' && read.record.handoverId === handoverId && read.record.phase === 'returned';
  }

  function handBack(handoverId: string, origin?: DocumentRegistration): Promise<HostRelayHandBackResult> {
    const owned = lease ?? starting;
    if (owned && (owned.handoverId !== handoverId || (origin && !sameWindow(owned.registration, origin)))) {
      return Promise.resolve({ status: 'not-found' });
    }
    return returnHandover(handoverId);
  }

  async function returnHandover(handoverId: string): Promise<HostRelayHandBackResult> {
    leaseEpoch += 1;
    retireLease(handoverId);
    if (returnedAlready(handoverId)) return { status: 'returned', handoverId };
    const result = await runner.handOver({
      prepare() {
        const read = readRelayHandover(handoverFile);
        const record = read.status === 'record' ? read.record : null;
        if (!record || record.handoverId !== handoverId || record.owner !== ports.owner ||
            (record.phase !== 'released' && record.phase !== 'host-running')) {
          throw new RelayHandoverError('RELAY_HANDOVER_MISMATCH', 'No open relay handover matches');
        }
      },
      seal() {
        const read = readRelayHandover(handoverFile);
        if (read.status !== 'record' || read.record.handoverId !== handoverId) {
          throw new RelayHandoverError('RELAY_HANDOVER_MISMATCH', 'The relay handover changed while returning it');
        }
        writeRelayHandover(handoverFile, { ...read.record, phase: 'returned', hostInstance: instance, updatedAt: now() });
      },
    });
    if (result.status === 'released') return { status: 'returned', handoverId };
    if (result.status === 'busy') return { status: 'busy' };
    if (result.status === 'refused' && errorCode(result.error) === 'RELAY_HANDOVER_MISMATCH') {
      return returnedAlready(handoverId) ? { status: 'returned', handoverId } : { status: 'not-found' };
    }
    return { status: 'unconfirmed' };
  }

  function retire(handoverId: string, reason: string) {
    if (lease?.handoverId !== handoverId) return;
    retireLease(handoverId);
    void returnHandover(handoverId).then(returned => ports.onRetired?.({ handoverId, reason, returned }));
  }

  let takeOverTail: Promise<unknown> = Promise.resolve();

  function takeOver(ctx: HostIpcHandlerContext, proof: RelayHandoverProof | null | undefined,
    options: { port: number }): Promise<HostRelayTakeOverResult<T>> {
    const accepted = stopEpoch;
    const run = takeOverTail.then(() => takeOverOnce(ctx, proof, options, accepted));
    takeOverTail = run.catch(() => undefined);
    return run;
  }

  async function takeOverOnce(ctx: HostIpcHandlerContext, proof: RelayHandoverProof | null | undefined,
    options: { port: number }, accepted: number): Promise<HostRelayTakeOverResult<T>> {
    const notStopped = () => stopEpoch === accepted;
    if (!notStopped()) return { status: 'window-retired' };
    const admission = ports.admission;
    const document = admission?.captureDocument(ctx) ?? null;
    if (!admission || !document) return { status: 'window-retired' };
    const stamp = document.registration.owner;
    if (proof?.status !== 'released' || typeof proof.handoverId !== 'string' || proof.owner !== ports.owner ||
        stamp.dataOwnerId !== ports.owner) {
      return { status: 'not-released' };
    }
    const handoverId = proof.handoverId;
    const hold = admission.profileHoldGeneration();
    const windowLifetime = document.registration.signal;
    const admitted = () => notStopped() && !windowLifetime.aborted && sameStamp(admission.readOwnerStamp(), stamp) &&
      !admission.isOwnerBoundaryPending() && !admission.isHeldForDesktop() && admission.profileHoldGeneration() === hold;
    const authorized = () => {
      try {
        ctx.assertCallerAuthorized?.();
        return true;
      } catch {
        return false;
      }
    };
    if (!admitted()) return { status: 'window-retired' };
    if (lease || runner.server()) return { status: 'not-released' };

    let claimed = false;
    const epoch = leaseEpoch;
    const assertAdmitted = (check: () => void) => {
      check();
      let current = admitted();
      try {
        document.assertCurrent();
      } catch {
        current = false;
      }
      if (!current) throw new RelayHandoverError('RELAY_HANDOVER_MISMATCH', 'The relay handover window was retired');
    };
    const origin: Origin = { handoverId, registration: document.registration };
    starting = origin;
    const result = await runner.start(`handover:${handoverId}:${options.port}`, async (check, _signal, adopt) => {
      assertAdmitted(check);
      const server = adopt(await ports.startServer({ dataDir, host: '127.0.0.1', port: options.port }));
      assertAdmitted(check);
      return server;
    }, check => {
      assertAdmitted(check);
      const read = readRelayHandover(handoverFile);
      if (read.status !== 'record' || read.record.handoverId !== handoverId || read.record.owner !== ports.owner ||
          read.record.phase !== 'released') {
        throw new RelayHandoverError('RELAY_HANDOVER_NOT_RELEASED', 'Desktop has not released this relay handover');
      }
      if (!ports.isInitialized(dataDir)) throw new RelayHostNotInitialized();
      writeRelayHandover(handoverFile, { ...read.record, phase: 'host-running', hostInstance: instance, updatedAt: now() });
      claimed = true;
    }).finally(() => { if (starting === origin) starting = null; });

    if (result.status === 'running' && epoch !== leaseEpoch) {
      return { status: 'window-retired', returned: await returnHandover(handoverId) };
    }
    if (result.status === 'running') {
      retireLease();
      const controller = new AbortController();
      const runnerOwns = () => {
        const state = runner.state();
        return state.status === 'running' && state.generation === result.generation && runner.server() === result.server &&
          runner.holdsLock();
      };
      const current = () => lease?.controller === controller && admitted() && authorized() && runnerOwns();
      lease = { handoverId, registration: document.registration, generation: result.generation, controller, current };
      const onWindowClosed = () => retire(handoverId, 'window-closed');
      windowLifetime.addEventListener('abort', onWindowClosed, { once: true });
      controller.signal.addEventListener('abort', () => windowLifetime.removeEventListener('abort', onWindowClosed), { once: true });
      ctx.registerReplyCheck?.(current);
      ctx.onReplyFinished?.(() => {
        if (lease?.controller === controller && !current()) retire(handoverId, 'reply-withheld');
      });
      if (!current()) {
        retireLease(handoverId);
        return { status: 'window-retired', returned: await returnHandover(handoverId) };
      }
      return { status: 'running', server: result.server, lease: { handoverId, generation: result.generation, signal: controller.signal } };
    }
    if (!claimed) {
      if (result.status === 'failed') {
        const code = errorCode(result.error);
        if (code === 'RELAY_HANDOVER_NOT_RELEASED') return { status: 'not-released' };
        if (code === 'RELAY_HANDOVER_MISMATCH') return { status: 'window-retired' };
        return { status: 'failed', error: result.error, returned: { status: 'not-found' } };
      }
      return result.status === 'superseded' ? { status: 'window-retired' } : result;
    }
    if (result.status === 'stop-unconfirmed') return result;
    const returned = await returnHandover(handoverId);
    if (result.status === 'failed' && errorCode(result.error) !== 'RELAY_HANDOVER_MISMATCH') {
      return { status: 'failed', error: result.error, returned };
    }
    return { status: 'window-retired', returned };
  }

  function revalidate(): boolean {
    if (!lease) return false;
    if (lease.current()) return true;
    retire(lease.handoverId, 'admission-changed');
    return false;
  }

  function handoverStatus(): HostRelayHandoverStatus {
    const read = readRelayHandover(handoverFile);
    if (read.status !== 'record') return read;
    const { record } = read;
    const live = record.phase === 'host-running' && record.hostInstance === instance &&
      lease?.handoverId === record.handoverId && lease.current();
    return { status: 'record', handoverId: record.handoverId, phase: record.phase, live };
  }

  return {
    owner: ports.owner,
    instance,
    dataDir,
    lockFile,
    handoverFile,
    start,
    takeOver,
    handBack,
    revalidate,
    handoverStatus,
    async stop(options?: { retire?: boolean }) {
      leaseEpoch += 1;
      stopEpoch += 1;
      const active = lease;
      if (active) {
        const returned = await returnHandover(active.handoverId);
        return returned.status === 'returned' ? 'stopped' : 'unconfirmed';
      }
      return runner.stop(options);
    },
    state: runner.state,
    drained: runner.drained,
    server: runner.server,
    holdsLock: runner.holdsLock,
  };
}

export type HostRelayHost<T extends RelayHostServer> = ReturnType<typeof createHostRelayHost<T>>;
