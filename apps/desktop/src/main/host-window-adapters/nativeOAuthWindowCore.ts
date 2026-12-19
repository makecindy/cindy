import { randomUUID } from 'node:crypto';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { isDataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import type { HostIpcProxy } from '../host-ipc-proxy.js';
import type { CredentialLease, NativeProvider, createNativeOAuthCommands } from '../stage5CredentialsCore.js';

type Document = { id: string; signal: AbortSignal };
type Commands = ReturnType<typeof createNativeOAuthCommands>;
type Window = Awaited<ReturnType<NonNullable<HostIpcProxy['nativeAuthorization']>>>;
type Job = {
  request: string;
  login: boolean;
  key?: string;
  document: object;
  started: Promise<Window>;
  abort: AbortController;
  phase: 'running' | 'cancelling' | 'publishing' | 'finished';
};

const action = /^maker:(claude|xai)-oauth:(login|logout|cancel)$/;
export function isNativeOAuthAction(channel: string) {
  return action.test(channel);
}

function invalid(): never {
  throw createIpcError('INVALID_PARAMS', 'Invalid native login operation');
}

function denied(): never {
  throw createIpcError('PERMISSION_DENIED', 'Original login window required');
}

export function createNativeOAuthWindow(commands: Commands) {
  const active = new Map<NativeProvider, Job>();
  return async (proxy: HostIpcProxy, document: Document, lease: CredentialLease & { id?: string },
    channel: string, args: readonly unknown[]) => {
    const match = action.exec(channel) ?? invalid();
    const provider = match[1] === 'claude' ? 'claude' : 'xai';
    const login = match[2] === 'login';
    const cancel = match[2] === 'cancel';
    const value = args[0];
    if (args.length > 1 || (provider === 'xai' && cancel && args.length)) invalid();
    const key = provider === 'claude' && (login || cancel) ? value : undefined;
    const method = provider === 'xai' && login ? value : undefined;
    if (key !== undefined && (typeof key !== 'string' || !key || key.length > 256)) invalid();
    if (method !== undefined && method !== 'browser' && method !== 'device') invalid();
    if (lease.id !== document.id || lease.caller !== 'window' || !lease.ownerScope?.dataOwnerId) denied();
    if (!login && !cancel && value != null && (!isDataOwnerPushStamp(value) || !matchesHostIpcOwnerStamp(value, lease.ownerScope))) invalid();
    if (!proxy.nativeAuthorization) denied();
    lease.assertCurrent();
    const previous = active.get(provider);
    if (cancel) {
      const stop = commands.captureCancel(provider, lease, key);
      if (!previous || !previous.login || previous.document !== lease.document ||
          (key !== undefined && key !== previous.key) || previous.phase !== 'running') {
        const origin = await proxy.nativeAuthorization(document);
        lease.assertCurrent();
        await origin.approve(channel, randomUUID(), 'idle');
        lease.assertCurrent();
        return commands.status(provider, lease);
      }
      previous.phase = 'cancelling';
      try {
        const origin = await previous.started;
        lease.assertCurrent();
        await origin.approve(channel, previous.request, 'cancel');
        lease.assertCurrent();
        return stop();
      } finally {
        previous.abort.abort();
      }
    }
    if (previous) throw createIpcError('PRECONDITION_FAILED', 'Native authorization in progress');
    const request = randomUUID();
    let window: Window | undefined;
    const started = proxy.nativeAuthorization(document).then(async origin => {
      lease.assertCurrent();
      window = origin;
      await origin.approve(channel, request, 'start');
      return origin;
    });
    const job: Job = {
      request, login, key, document: lease.document, started, phase: 'running', abort: new AbortController(),
    };
    active.set(provider, job);
    let committed = false;
    const cancelled = { ok: false, reason: 'login_cancelled', authorized: false };
    try {
      const origin = await started;
      const signal = AbortSignal.any([lease.signal, origin.signal, job.abort.signal]);
      const check = () => {
        signal.throwIfAborted();
        origin.check();
        lease.assertCurrent();
        if (active.get(provider) !== job || job.phase === 'cancelling') denied();
      };
      check();
      const guarded = {
        ...lease, signal, assertCurrent: check, assertDelivery: check,
        async beforeCommit() {
          check();
          if (job.phase !== 'running') denied();
          job.phase = 'publishing';
          await origin.approve(channel, request, 'commit');
          check();
          committed = true;
        },
      };
      const result = login ? await commands.login(provider, guarded, key, method) : await commands.logout(provider, guarded);
      check();
      if ('ok' in result && result.ok === false) {
        const known = ['not_a_subscription', 'account_mismatch', 'login_cancelled', 'timeout', 'local_unavailable'];
        return { ...result, reason: known.includes(result.reason ?? '') ? result.reason : 'login_failed' };
      }
      if (!committed) denied();
      return result;
    } catch (error) {
      if (login && !committed && (job.phase === 'cancelling' || lease.signal.aborted || window?.signal.aborted)) return cancelled;
      throw error;
    } finally {
      const release = !committed && job.phase !== 'cancelling';
      job.phase = 'finished';
      job.abort.abort();
      if (window && release) await window.approve(channel, request, 'release').catch(() => undefined);
      if (active.get(provider) === job) active.delete(provider);
    }
  };
}
