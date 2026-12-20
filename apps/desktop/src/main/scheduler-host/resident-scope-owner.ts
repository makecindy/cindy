import { fork, type ChildProcess } from 'node:child_process';
import type { ResidentLease, ResidentLeaseReservation, ResidentLeaseStore } from './resident-lease-store.js';

export interface ResidentScopeIdentity extends ResidentLeaseReservation {
  scheduleId: string;
}

export interface ResidentScopeOwner {
  child: ChildProcess;
  commit(): Promise<void>;
  release(): Promise<void>;
}

interface ResidentScopeOwnerInput {
  identity: ResidentScopeIdentity;
  workerPath: string;
  addonPath: string;
  execPath?: string;
  receiptPath?: string;
  timeoutMs?: number;
}

export async function reserveResidentScope(input: ResidentScopeOwnerInput & {
  leaseStore: ResidentLeaseStore;
  now: number;
}): Promise<{ owner: ResidentScopeOwner; lease: ResidentLease } | null> {
  const owner = await prepareResidentScopeOwner(input);
  let lease: ResidentLease | null;
  try {
    lease = await input.leaseStore.takeover(input.identity.scheduleId, input.now, input.identity);
  } catch (error) {
    await owner.release();
    throw error;
  }
  if (!lease) {
    await owner.release();
    return null;
  }
  if (lease.scheduleId !== input.identity.scheduleId || lease.generation !== input.identity.generation ||
      lease.bootIdentity !== input.identity.bootIdentity || lease.scopeNonce !== input.identity.scopeNonce) {
    await owner.release();
    throw new Error('Reserved resident scope identity mismatch');
  }
  try {
    await owner.commit();
  } catch (error) {
    await owner.release();
    throw error;
  }
  return { owner, lease };
}

export async function prepareResidentScopeOwner(input: ResidentScopeOwnerInput): Promise<ResidentScopeOwner> {
  if (process.platform !== 'win32') throw new Error('Resident scope owner requires Windows');
  if (process.versions.electron && !input.execPath) throw new Error('Resident scope owner requires an independent Node runtime');
  const child = fork(input.workerPath, [], {
    detached: true,
    execArgv: [],
    execPath: input.execPath,
    stdio: ['pipe', 'ignore', 'ignore', 'ipc'],
  });
  child.on('error', () => {});
  child.stdin?.on('error', () => {});
  const timeoutMs = input.timeoutMs ?? 10_000;
  const waitFor = (type: 'ready' | 'committed' | 'released') => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`Resident scope owner ${type} timed out`)), timeoutMs);
    const finish = (error?: Error) => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.off('error', onError);
      if (error) reject(error);
      else resolve();
    };
    const onMessage = (message: unknown) => {
      if (!message || typeof message !== 'object') return;
      const value = message as { type?: string; identity?: ResidentScopeIdentity };
      if (value.type !== type) return;
      const identity = value.identity;
      if (!identity || identity.scheduleId !== input.identity.scheduleId ||
          identity.generation !== input.identity.generation || identity.bootIdentity !== input.identity.bootIdentity ||
          identity.scopeNonce !== input.identity.scopeNonce) return finish(new Error('Resident scope identity mismatch'));
      finish();
    };
    const onExit = () => finish(new Error('Resident scope owner exited'));
    const onError = (error: Error) => finish(error);
    child.on('message', onMessage);
    child.once('exit', onExit);
    child.once('error', onError);
  });
  try {
    const ready = waitFor('ready');
    child.send({ type: 'prepare', identity: input.identity, addon: input.addonPath, receiptPath: input.receiptPath });
    await ready;
    return {
      child,
      async commit() {
        const committed = waitFor('committed');
        child.send({ type: 'commit' });
        await committed;
      },
      async release() {
        const released = waitFor('released');
        try {
          child.send({ type: 'release' });
          await released;
        } catch (error) {
          child.kill();
          throw error;
        }
      },
    };
  } catch (error) {
    child.kill();
    throw error;
  }
}
