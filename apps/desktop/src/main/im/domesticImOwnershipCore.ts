export type DomesticPlatform = 'wechat' | 'wecom' | 'dingtalk';
export type DomesticProcess = 'desktop' | 'host';

export interface DomesticInstance {
  readonly owner: string;
  readonly platform: DomesticPlatform;
  readonly bot: string;
}

export interface DomesticRuntimeLease extends DomesticInstance {
  readonly holder: DomesticProcess;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  assertDelivery?(): void;
}

export interface DomesticImAuthority {
  owner(): string | null;
  profileHoldGeneration(): number;
  captureLease(instance: DomesticInstance, holder: DomesticProcess): DomesticRuntimeLease | null;
}

export interface DomesticImScope extends DomesticInstance {
  forBot(bot: string): DomesticImScope;
  readonly profileHoldGeneration: number;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  assertDelivery?(): void;
}

export function captureDomesticImOwnership(
  authority: DomesticImAuthority, holder: DomesticProcess, platform: DomesticPlatform, bot: string,
): DomesticImScope {
  const owner = authority.owner();
  const generation = authority.profileHoldGeneration();
  if (!owner || !bot || !Number.isSafeInteger(generation) || generation < 0)
    throw new Error('[PRECONDITION_FAILED] Domestic IM identity unavailable');
  const instance = { owner, platform, bot };
  const lease = authority.captureLease(instance, holder);
  if (!lease || lease.owner !== owner || lease.platform !== platform || lease.bot !== bot || lease.holder !== holder)
    throw new Error('[UNSUPPORTED_CAPABILITY] Domestic IM runtime has not been handed to this process');
  const signal = lease.signal;
  const assertCurrent = () => {
    if (signal.aborted || authority.owner() !== owner || authority.profileHoldGeneration() !== generation)
      throw new Error('[PRECONDITION_FAILED] Domestic IM ownership changed');
    lease.assertCurrent();
  };
  const assertDelivery = () => {
    if (!lease.assertDelivery) return assertCurrent();
    if (signal.aborted || authority.owner() !== owner)
      throw new Error('[PRECONDITION_FAILED] Domestic IM ownership changed');
    lease.assertDelivery();
  };
  assertCurrent();
  const scope: DomesticImScope = {
    ...instance, profileHoldGeneration: generation, signal, assertCurrent, assertDelivery,
    forBot(target) {
      assertCurrent();
      if (!target || target === bot) return scope;
      const child = captureDomesticImOwnership(authority, holder, platform, target);
      assertCurrent();
      return {
        ...child,
        forBot: targetBot => { child.assertCurrent(); return scope.forBot(targetBot); },
        signal: AbortSignal.any([signal, child.signal]),
        assertCurrent() { assertCurrent(); child.assertCurrent(); },
        assertDelivery() { assertDelivery(); (child.assertDelivery ?? child.assertCurrent)(); },
      };
    },
  };
  return scope;
}
