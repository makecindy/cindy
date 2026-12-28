import { AsyncLocalStorage } from 'node:async_hooks';
import type { ManagedChromeListener } from './chrome-startup.js';

type HandoffRevocationListener = (error?: ManagedChromeOwnershipError) => void;
const handoffVerificationContext = new AsyncLocalStorage<boolean>();

export function isInsideWindowsChromeHandoffVerification(): boolean {
  return handoffVerificationContext.getStore() === true;
}

export interface WindowsChromeHandoff {
  listener: ManagedChromeListener;
  verify(): Promise<boolean>;
  verificationInFlight?: Promise<boolean>;
  close(): Promise<boolean>;
  revoked?: boolean;
  revocationError?: ManagedChromeOwnershipError;
  revocationListeners?: Set<HandoffRevocationListener>;
}

export interface WindowsChromeOwnershipGuard {
  assertOwnership(): Promise<void>;
  onRevoked?(listener: HandoffRevocationListener): () => void;
}

export interface WindowsChromeProxyGuard extends WindowsChromeOwnershipGuard {
  isRevoked(): boolean;
  close(): Promise<boolean>;
}

export class ManagedChromeOwnershipError extends Error {
  constructor(readonly profile: string) {
    super('Chrome CDP listener ownership could not be verified for profile "' + profile + '".');
    this.name = 'ManagedChromeOwnershipError';
  }
}

export class ManagedChromeVerificationError extends Error {
  constructor(readonly profile: string, readonly reason = 'timeout') {
    super(
      'Chrome CDP listener ownership verification did not complete in time for profile "'
        + profile
        + '".',
    );
    this.name = 'ManagedChromeVerificationError';
  }
}

export function onWindowsChromeHandoffRevoked(
  handoff: WindowsChromeHandoff,
  listener: HandoffRevocationListener,
): () => void {
  if (handoff.revoked) {
    listener(handoff.revocationError);
    return () => {};
  }
  const listeners = (handoff.revocationListeners ??= new Set());
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function revokeWindowsChromeHandoff(
  handoff: WindowsChromeHandoff,
  error?: ManagedChromeOwnershipError,
): void {
  if (handoff.revoked) return;
  handoff.revoked = true;
  handoff.revocationError = error;
  const listeners = handoff.revocationListeners;
  handoff.revocationListeners = undefined;
  for (const listener of listeners ?? []) {
    try { listener(error); } catch {}
  }
}

export async function assertWindowsChromeHandoff(
  handoff: WindowsChromeHandoff | undefined,
  profile: string,
  isCurrent: () => boolean,
): Promise<void> {
  if (!handoff) return;
  if (!handoff.revoked && isCurrent()) {
    try {
      handoff.verificationInFlight ??= handoffVerificationContext
        .run(true, () => handoff.verify())
        .finally(() => {
          handoff.verificationInFlight = undefined;
        });
      if (await handoff.verificationInFlight && !handoff.revoked && isCurrent()) return;
    } catch (error) {
      if (error instanceof ManagedChromeVerificationError && !handoff.revoked && isCurrent()) {
        throw error.profile === profile
          ? error
          : new ManagedChromeVerificationError(profile, error.reason);
      }
    }
  }
  const error = handoff.revocationError ?? new ManagedChromeOwnershipError(profile);
  revokeWindowsChromeHandoff(handoff, error);
  throw error;
}
