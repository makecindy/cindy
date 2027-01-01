import { verify } from 'node:crypto';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { isDeviceLinkInvoke } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { CROSS_PROCESS_CLOCK_SKEW_MS } from '../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { requireSignedNativeWindow } from '../../ipc/document-lifetime.js';
import type { HostAssemblyCore } from '../../assembly/context.js';
import { captureHostTaskWriteAdmission } from '../provisional-session-commit.js';

type Command = { request: string; step: string; expires: number; proof: string };
type Attempt = {
  request: string;
  channel: string;
  signal: AbortSignal;
  current(): void;
  close(): void;
};

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Native authorization is no longer current');
}

export function createNativeOAuthGrants(ports: Pick<HostAssemblyCore, 'localDbAdmission' | 'admission' | 'onNativeOAuthCommitted'>) {
  const pending = new Map<string, Attempt>();
  const replay = new WeakMap<AbortSignal, Map<string, number>>();

  return (channel: string, caller: HostIpcHandlerContext, command: Command) => {
    if (caller.caller !== 'local' || !caller.callerDocument || !caller.assertCallerAuthorized ||
        !caller.registerReplyCheck || !caller.owner.dataOwnerId || isDeviceLinkInvoke()) deny();
    const { signal, ticket, key } = requireSignedNativeWindow(caller);
    const { request, step, expires, proof } = command;
    const now = Date.now();
    const parts = /^maker:(claude|xai)-oauth:(login|logout|cancel)$/.exec(channel) ?? deny();
    if (!/^[0-9a-f-]{36}$/.test(request) || !Number.isSafeInteger(expires) || expires <= now
        || expires > now + 30_000 + CROSS_PROCESS_CLOCK_SKEW_MS || !/^[A-Za-z0-9_-]{86}$/.test(proof)) deny();
    const effectiveExpires = Math.min(expires, now + 30_000);
    const payload = JSON.stringify(['cindy-native-oauth', 1, ticket, channel, request, step, expires]);
    const signature = Buffer.from(proof, 'base64url');
    if (signature.toString('base64url') !== proof || !verify(null, Buffer.from(payload), key, signature)) deny();
    const db = getCurrentDbClientSnapshot() ?? deny();
    const lease = ports.admission;
    const check = captureHostTaskWriteAdmission(ports.localDbAdmission, { signal, owner: caller.owner });
    const current = () => {
      check();
      if (ports.admission !== lease || getCurrentDbClientSnapshot() !== db || db.userId !== caller.owner.dataOwnerId) deny();
    };
    caller.signal.throwIfAborted();
    caller.assertCallerAuthorized();
    current();
    const family = parts[1];
    const cancel = parts[2] === 'cancel';
    const active = pending.get(family);
    const register = () => {
      const used = replay.get(signal) ?? new Map<string, number>();
      for (const [id, until] of used) if (until <= now) used.delete(id);
      if (used.size >= 1024 || used.has(request)) deny();
      used.set(request, expires);
      replay.set(signal, used);
    };
    if (cancel && step === 'idle') {
      register();
    } else if (!cancel && step === 'start') {
      register();
      if (active) {
        let valid = true;
        try { active.current(); } catch { valid = false; }
        if (valid) throwIpcError('PRECONDITION_FAILED', 'Authorization in progress');
        active.close();
      }
      const close = () => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', close);
        if (pending.get(family) === attempt) pending.delete(family);
      };
      const timeout = setTimeout(close, 15 * 60_000);
      timeout.unref();
      const attempt = { request, channel, signal, current, close };
      pending.set(family, attempt);
      signal.addEventListener('abort', close, { once: true });
    } else {
      if (!active || active.signal !== signal || active.request !== request ||
          (cancel ? step !== 'cancel' || !active.channel.endsWith(':login')
            : channel !== active.channel || (step !== 'commit' && step !== 'release'))) deny();
      active.current();
      active.close();
      if (!cancel && step === 'commit') ports.onNativeOAuthCommitted?.(channel);
    }
    caller.registerReplyCheck(() => {
      current();
      if (step === 'start' && pending.get(family)?.request !== request) return false;
      return Date.now() < effectiveExpires;
    });
    return { request, accepted: true };
  };
}
