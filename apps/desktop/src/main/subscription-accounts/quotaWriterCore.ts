import { assertDesktopProviderOpen, holdDesktopProviderWork, runDesktopProviderWork } from '../provider-group/writeBarrierCore.js';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createIpcError } from '../../shared/ipc-errors.js';
import { dirname } from 'node:path';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';

type Side = 'desktop' | 'host';
type Writer = {
  side: Side;
  epoch: string;
  ready: Promise<void>;
  finished: Promise<void>;
  stop(): void;
  check(): void;
  count: number;
};

const writers = new Map<string, Writer>();
const hostScope = new AsyncLocalStorage<() => void>();

export function runInHostSubscriptionWriter<T>(assertCurrent: () => void, work: () => Promise<T>): Promise<T> {
  return hostScope.run(assertCurrent, work);
}

function unavailable(): never {
  throw createIpcError('PRECONDITION_FAILED', 'Subscription writer unavailable');
}

function pin(file: string, directory: boolean) {
  const original = lstatSync(file, { bigint: true });
  if (!original.ino || !(directory ? original.isDirectory() : original.isFile())) unavailable();
  const physical = realpathSync.native(file);
  return () => {
    const now = lstatSync(file, { bigint: true });
    if (now.dev !== original.dev || now.ino !== original.ino || realpathSync.native(file) !== physical) unavailable();
  };
}

function open(file: string, side: Side, epoch: string, current: () => void): Writer {
  const ready = Promise.withResolvers<void>();
  const closing = Promise.withResolvers<void>();
  mkdirSync(dirname(file), { recursive: true });
  const parent = pin(dirname(file), true);
  const finish = side === 'desktop' ? holdDesktopProviderWork() : undefined;
  let checkFile: () => void = unavailable;
  const writer: Writer = {
    side, epoch, count: 0, ready: ready.promise,
    check() { parent(); checkFile(); },
    stop() { closing.resolve(); },
    finished: withSecurityBoundaryLock(file, {
      label: 'subscription-writer', waitMs: 0,
      beforeAttempt() { current(); parent(); },
      reclaimFreshDeadOwner: true,
    }, async status => {
      if (!status.held) unavailable();
      current();
      parent();
      checkFile = pin(file, false);
      ready.resolve();
      await closing.promise;
    }).catch(error => {
      ready.reject(error);
      throw error;
    }).finally(() => {
      if (writers.get(file) === writer) writers.delete(file);
      finish?.();
    }),
  };
  void writer.finished.catch(() => {});
  writers.set(file, writer);
  return writer;
}

export async function acquireSubscriptionWriter(side: Side, check: () => void) {
  const epoch = activeOwnerScopeKey();
  const file = ownerScopedUserDataPath('subscription-dispatch.lock');
  function current() {
    check();
    if (!getActiveAppSession().dataOwnerId || isAppSessionBoundaryPending()
      || activeOwnerScopeKey() !== epoch || ownerScopedUserDataPath('subscription-dispatch.lock') !== file) unavailable();
  }
  current();
  const prior = writers.get(file);
  if (prior?.count === 0) {
    await prior.finished;
    current();
  }
  if (side === 'desktop') assertDesktopProviderOpen();
  const writer = writers.get(file) ?? open(file, side, epoch, current);
  if (writer.epoch !== epoch || writer.side !== side || (side === 'host' && writer.count)) unavailable();
  writer.count++;
  let closed = false;
  function assertCurrent() {
    current();
    if (closed || writers.get(file) !== writer) unavailable();
    writer.check();
  }
  function release() {
    if (closed) return;
    closed = true;
    if (--writer.count === 0) writer.stop();
  }
  try {
    await writer.ready;
    assertCurrent();
    async function releaseAndDrain() {
      release();
      if (!writer.count) await writer.finished;
    }
    return { assertCurrent, release, drained: writer.finished, releaseAndDrain };
  } catch (error) {
    release();
    throw error;
  }
}

async function runDesktopMutation<T>(work: () => Promise<T>, verifyDelivery: boolean): Promise<T> {
  const host = hostScope.getStore();
  if (host) {
    host();
    const result = await work();
    host();
    return result;
  }
  if (!getActiveAppSession().dataOwnerId) return work();
  const epoch = activeOwnerScopeKey();
  const writer = await acquireSubscriptionWriter('desktop', () => {
    if (epoch !== activeOwnerScopeKey()) unavailable();
  });
  try {
    writer.assertCurrent();
    const result = await work();
    if (verifyDelivery) writer.assertCurrent();
    return result;
  } finally {
    await writer.releaseAndDrain();
  }
}

export function withDesktopSubscriptionWriter<T>(work: () => Promise<T>): Promise<T> {
  return runDesktopProviderWork(() => runDesktopMutation(work, true));
}

export function desktopSubscriptionMutation<A extends unknown[], R>(write: (...args: A) => Promise<R>) {
  return (...args: A) => runDesktopProviderWork(() => runDesktopMutation(() => write(...args), false));
}
