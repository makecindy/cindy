import type { ManagedChromeListener } from './chrome-startup.js';

export interface WindowsChromeHandoff {
  listener: ManagedChromeListener;
  verify(): Promise<boolean>;
  close(): Promise<boolean>;
  revoked?: boolean;
}

export interface WindowsChromeProxyGuard {
  assertOwnership(): Promise<void>;
  isRevoked(): boolean;
  close(): Promise<boolean>;
}

export class ManagedChromeOwnershipError extends Error {
  constructor(readonly profile: string) {
    super('Chrome CDP listener ownership could not be verified for profile "' + profile + '".');
    this.name = 'ManagedChromeOwnershipError';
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
      if (await handoff.verify() && !handoff.revoked && isCurrent()) return;
    } catch {}
  }
  handoff.revoked = true;
  throw new ManagedChromeOwnershipError(profile);
}
