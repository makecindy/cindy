import { connectionIdentity, type RemoteHost } from '@cindy/maker-remote-ssh';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { createHostSshPool } from './pool.js';

export interface SharedAction<T> {
  abort: AbortController;
  promise: Promise<T>;
  waiters: number;
}

export async function waitForAction<T>(
  pending: Map<string, SharedAction<T>>,
  key: string,
  signal: AbortSignal | undefined,
  start: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  let action = pending.get(key);
  if (!action) {
    const abort = new AbortController();
    const promise = start(abort.signal);
    const created = { abort, promise, waiters: 0 };
    action = created;
    pending.set(key, created);
    const forget = () => { if (pending.get(key) === created) pending.delete(key); };
    void promise.then(forget, forget);
  }
  action.waiters++;
  const cancelled = Promise.withResolvers<never>();
  const onAbort = () => cancelled.reject(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal?.aborted) onAbort();
    return await Promise.race([action.promise, cancelled.promise]);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (--action.waiters === 0 && pending.get(key) === action) {
      pending.delete(key);
      action.abort.abort();
    }
  }
}

/** Snapshot the verified connection and the config graph used to select it. */
export async function captureSshActionTarget(pool: ReturnType<typeof createHostSshPool>, host: RemoteHost) {
  const config = host.config;
  const assertConfigured = await pool.captureActionTarget(config);
  const key = await host.captureReadyHostKey().catch(error => {
    if ((error as { code?: string })?.code === 'SSH_HOST_UNVERIFIED') {
      throw createIpcError('SSH_HOST_UNVERIFIED', 'SSH host key was not confirmed');
    }
    throw error;
  });
  const assertTarget = () => {
    if (pool.get(host.id) !== host) throw createIpcError('SSH_NOT_CONNECTED', 'The SSH connection changed');
    key.assertCurrent();
    assertConfigured();
  };
  return { identity: JSON.stringify([connectionIdentity(config), key.fingerprint]), assertTarget };
}
