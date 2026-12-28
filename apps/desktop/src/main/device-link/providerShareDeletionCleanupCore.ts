import type { ProviderShareListing, ProviderShareOwned } from '@cindy/device-link';

const MAX_PASSES = 3;

export interface ProviderShareDeletionCleanupPorts {
  captureCurrent(): () => void;
  afterPolicyChanges<T>(work: () => Promise<T>): Promise<T>;
  pending(): string[];
  deviceId(): string | null | undefined;
  listOwned(): Promise<ProviderShareListing<ProviderShareOwned>>;
  revokeLink(linkId: string, assertCurrent: () => void): Promise<unknown>;
  rejectRequest(requestId: string, assertCurrent: () => void): Promise<unknown>;
  removeMember(memberId: string, assertCurrent: () => void): Promise<unknown>;
  finish(providerId: string): Promise<void>;
  warn(message: string, details: Record<string, unknown>): void;
}

function isOpen(share: ProviderShareOwned): boolean {
  return share.members.length > 0 || share.requests.length > 0 || (share.links?.length ?? 0) > 0;
}

function isCompleteListing(shares: ProviderShareListing<ProviderShareOwned>): boolean {
  return !shares.authorityIncomplete && !shares.unavailableShareIds?.length && !shares.retainedShareIds?.length;
}

export function createProviderShareDeletionCleanup(ports: ProviderShareDeletionCleanupPorts) {
  let work: Promise<void> | null = null;
  let again = false;
  let reported = false;

  async function revokeShare(share: ProviderShareOwned, assertCurrent: () => void): Promise<number> {
    let failures = 0;
    const steps = [
      ...(share.links ?? []).map(link => () => ports.revokeLink(link.linkId, assertCurrent)),
      ...share.requests.map(request => () => ports.rejectRequest(request.requestId, assertCurrent)),
      ...share.members.map(member => () => ports.removeMember(member.memberId, assertCurrent)),
    ];
    for (const step of steps) {
      assertCurrent();
      try { await step(); } catch { failures += 1; }
      assertCurrent();
    }
    return failures;
  }

  async function clean(): Promise<boolean> {
    const assertCurrent = ports.captureCurrent();
    const pending = new Set(await ports.afterPolicyChanges(async () => ports.pending()));
    assertCurrent();
    for (let pass = 0; pending.size > 0 && pass < MAX_PASSES; pass += 1) {
      const self = ports.deviceId();
      if (!self) return false;
      const shares = await ports.listOwned();
      assertCurrent();
      const open = shares.filter(share => share.hostDeviceId === self && pending.has(share.providerId) && isOpen(share));
      const complete = isCompleteListing(shares);
      if (complete) {
        const unfinished = new Set(open.map(share => share.providerId));
        for (const providerId of [...pending]) {
          if (unfinished.has(providerId)) continue;
          await ports.finish(providerId);
          assertCurrent();
          pending.delete(providerId);
        }
      }
      let failures = 0;
      for (const share of open) failures += await revokeShare(share, assertCurrent);
      if (!complete || failures > 0) return false;
    }
    return pending.size === 0;
  }

  async function runOnce(): Promise<void> {
    let reason = 'incomplete';
    try {
      if (await clean()) {
        reported = false;
        return;
      }
    } catch (error) {
      reason = error instanceof Error ? error.name : 'unknown';
    }
    if (reported) return;
    reported = true;
    ports.warn('sharing of deleted connections is not fully withdrawn yet', { reason });
  }

  return {
    run(): Promise<void> {
      if (work) {
        again = true;
        return work;
      }
      work = (async () => {
        do {
          again = false;
          await runOnce();
        } while (again);
      })().finally(() => { work = null; });
      return work;
    },
  };
}
