import type { RemoteCredentialHost } from './credentialHost';

export const REMOTE_UNLOCK_NOTES = Object.freeze([
  'The signed unlock helper only answers the Cindy app, so after the switch Host passes each unlock message to the attached window. The password stays encrypted between the viewer and the helper; Host and the window only carry it.',
  'Host decides which devices may ask. The window only answers for the account it is signed in to, and ends the unlocks of a device that Host withdraws, or every unlock when the connection closes.',
  'Ending one device cancels only what that device still has waiting. Devices share the start of the helper and its session checks, so a check that began before a device ended no longer counts for that device, but still counts for the others.',
]);

export const REMOTE_UNLOCK_METHOD = 'remoteDesktop.unlock';

type UnlockHelper = Pick<RemoteCredentialHost,
  'currentIdentity' | 'configure' | 'request' | 'close' | 'closeAll' | 'dispose'>;

export async function answerCredentialRequest(
  helper: UnlockHelper,
  readLockState: () => Promise<string>,
  peer: string,
  value: unknown,
  execute: (body: unknown) => Promise<unknown>,
): Promise<unknown> {
  const { version, kind } = value as { version?: unknown; kind?: unknown };
  if (version === 1 && kind === 'status') return { version: 1, state: await readLockState() };
  if (version === 1 && kind === 'prepare') {
    const identity = helper.currentIdentity?.();
    if (!identity) throw new Error('CREDENTIAL_INVALID_IDENTITY');
    const descriptor = await helper.configure(identity.realm, identity.membership, identity.authDevice, '', peer);
    return { version: 1, ready: true, descriptor };
  }
  return helper.request(peer, value, execute);
}

export function createRemoteUnlockWindow(helper: UnlockHelper, readLockState: () => Promise<string>) {
  let closing: Promise<void> = Promise.resolve();
  const end = (close: () => Promise<void>) => closing = closing.then(close).catch(() => helper.dispose());

  function sameAccount(asked: unknown): boolean {
    const mine = helper.currentIdentity?.();
    const { realm, membership, authDevice } = (asked ?? {}) as Record<string, unknown>;
    return !!mine && mine.realm === realm && mine.membership === membership && mine.authDevice === authDevice;
  }

  return {
    async answer(operation: unknown, signal: AbortSignal): Promise<unknown> {
      const { action, peer, identity, message } = operation as Record<string, unknown>;
      if (action === 'close') {
        await end(() => typeof peer === 'string' ? helper.close(peer) : helper.closeAll());
        return true;
      }
      if (action !== 'request' || typeof peer !== 'string' || !peer || !message || typeof message !== 'object')
        throw new Error('PLATFORM_OPERATION_INVALID');
      const cancel = () => { void end(() => helper.close(peer)); };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        await closing;
        if (signal.aborted) throw new Error('CREDENTIAL_CANCELLED');
        if (!sameAccount(identity)) throw new Error('CREDENTIAL_INVALID_IDENTITY');
        return await answerCredentialRequest(helper, readLockState, peer, message, async () => {
          throw new Error('DESKTOP_UNAVAILABLE');
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : '';
        const code = /^CREDENTIAL_[A-Z_]{1,60}$/.test(reason) ? reason : 'CREDENTIAL_UNAVAILABLE';
        throw Object.assign(new Error(code), { code });
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    },
    disconnected(): void {
      void end(() => helper.closeAll());
    },
  };
}
