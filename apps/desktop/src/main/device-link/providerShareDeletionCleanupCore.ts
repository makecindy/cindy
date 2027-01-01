import type { ProviderShareOwned } from '@cindy/device-link';

const MAX_PASSES = 3;
const MAX_SKIPPED_RETRIES = 29;

export interface OwnedShareSourceListing {
  shares: readonly ProviderShareOwned[];
  sourceOf(shareId: string): string;
  confirmed(source: string): boolean;
}

export interface ProviderShareDeletionCleanupPorts {
  captureCurrent(): () => void;
  afterPolicyChanges<T>(work: () => Promise<T>): Promise<T>;
  blocked(): { providerId: string; source: string }[];
  deviceId(): string | null | undefined;
  listOwned(): Promise<OwnedShareSourceListing>;
  revokeLink(linkId: string, assertCurrent: () => void): Promise<unknown>;
  rejectRequest(requestId: string, assertCurrent: () => void): Promise<unknown>;
  removeMember(memberId: string, assertCurrent: () => void): Promise<unknown>;
  confirm(providerId: string, sources: readonly string[]): Promise<void>;
  warn(message: string, details: Record<string, unknown>): void;
}

export function isOpenProviderShare(share: ProviderShareOwned): boolean {
  return share.members.length > 0 || share.requests.length > 0 || (share.links?.length ?? 0) > 0;
}

export function createProviderShareDeletionCleanup(ports: ProviderShareDeletionCleanupPorts) {
  let work: Promise<void> | null = null;
  let again = false;
  let reported = false;
  let failedRuns = 0;
  let skip = 0;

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
    let blocked = await ports.afterPolicyChanges(async () => ports.blocked());
    assertCurrent();
    for (let pass = 0; blocked.length > 0 && pass < MAX_PASSES; pass += 1) {
      const self = ports.deviceId();
      if (!self) return false;
      const listing = await ports.listOwned();
      assertCurrent();
      const openAt = (target: { providerId: string; source: string }) => listing.shares.filter(share => share.hostDeviceId === self
        && share.providerId === target.providerId && isOpenProviderShare(share) && listing.sourceOf(share.shareId) === target.source);
      const withdrawn = new Map<string, string[]>();
      for (const target of blocked) {
        if (!listing.confirmed(target.source) || openAt(target).length > 0) continue;
        withdrawn.set(target.providerId, [...withdrawn.get(target.providerId) ?? [], target.source]);
      }
      const open = blocked.flatMap(openAt);
      for (const [providerId, sources] of withdrawn) {
        await ports.confirm(providerId, sources);
        assertCurrent();
      }
      let refused = 0;
      for (const share of open) refused += await revokeShare(share, assertCurrent);
      blocked = ports.blocked();
      if (refused > 0 || open.length === 0) break;
    }
    return blocked.length === 0;
  }

  async function runOnce(): Promise<void> {
    let reason = 'incomplete';
    try {
      if (await clean()) {
        reported = false;
        failedRuns = 0;
        skip = 0;
        return;
      }
    } catch (error) {
      reason = error instanceof Error ? error.name : 'unknown';
    }
    skip = Math.min(2 ** Math.min(failedRuns, 5) - 1, MAX_SKIPPED_RETRIES);
    failedRuns += 1;
    if (reported) return;
    reported = true;
    ports.warn('sharing of deleted connections is not fully withdrawn yet', { reason });
  }

  function run(): Promise<void> {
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
  }

  return {
    run,
    retry(): Promise<void> {
      if (work) return work;
      if (skip > 0) {
        skip -= 1;
        return Promise.resolve();
      }
      return run();
    },
  };
}
