import { PROVIDER_SHARE_AUTHORITY_GRACE_MS, type ProviderShareListing, type ProviderShareOwned, type ProviderShareReceived } from '@cindy/device-link';
import { createLogger } from '../logger.js';
import { providerListElapsed, providerListTime, remainingAuthorityGraceMs, type ProviderListTime } from './providerShareListAuthority.js';

type ConfirmedAt = ProviderListTime;
interface AuthorityObservation {
  received: boolean;
  incomplete: boolean;
  unavailableAll?: true;
  retainedShareIds?: ReadonlySet<string>;
  receivedList?: { sourceKey: string; previousShareIds: ReadonlySet<string>; shares: readonly ProviderShareReceived[];
    confirmedAt?: ConfirmedAt; previousConfirmation?: ConfirmedAt; previouslyListedShareIds?: ReadonlySet<string> };
  shareIds: ReadonlySet<string>;
  unreachableShareIds?: ReadonlySet<string>;
  unavailableSources?: ReadonlySet<string>;
  isCurrent(): boolean;
  owned?: { sourceKey: string; previousShareIds: ReadonlySet<string>; shares: readonly ProviderShareOwned[]; confirmedAt?: ConfirmedAt };
}
const authorityListeners = new Set<(event: AuthorityObservation) => void>();
const log = createLogger('provider-share:authority');

export function publishProviderShareAuthorityObservation(event: AuthorityObservation): void {
  if ((!event.shareIds.size && !event.unavailableSources?.size && !event.incomplete && !event.owned && !event.receivedList) || !event.isCurrent()) return;
  for (const listener of authorityListeners) {
    try { listener(event); } catch { log.warn('provider share authority listener failed'); }
  }
}

export function onProviderShareAuthorityObservation(listener: (event: AuthorityObservation) => void): () => void {
  authorityListeners.add(listener);
  return () => { authorityListeners.delete(listener); };
}

export class ProviderShareListUnavailableError extends Error {
  constructor(readonly unavailableShareIds: readonly string[], readonly authorityCurrent?: () => boolean,
    message = 'Provider share authority response could not be validated') {
    super(message);
  }
}

export class ProviderShareListContinuity {
  private budgets = new Map<string, number>();
  private budgetStart?: ProviderListTime;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly expired: () => void, private readonly now = providerListTime) {}

  update(list: ProviderShareListing<unknown>, wall: number, mono: number, suspendedMs?: number): void {
    const previousElapsed = this.latchExpired(), now = this.now();
    const requestElapsed = providerListElapsed({ wall, mono, suspendedMs }, now);
    const retained = new Set(list.retainedShareIds);
    const next = new Map<string, number>();
    for (const item of list.shareBudgets ?? []) {
      const incoming = Math.max(0, Math.min(PROVIDER_SHARE_AUTHORITY_GRACE_MS, item.remainingMs) - requestElapsed);
      const previous = this.budgets.get(item.shareId);
      const bounded = retained.has(item.shareId) && previous !== undefined
        ? Math.min(Math.max(0, previous - previousElapsed), incoming)
        : incoming;
      next.set(item.shareId, bounded);
    }
    for (const id of retained) {
      if (this.budgets.get(id) === 0 && !next.has(id)) next.set(id, 0);
    }
    this.budgets = next;
    this.budgetStart = now;
    this.latchExpired();
    this.schedule();
  }

  confirm(shareIds: readonly string[], confirmedAt: ConfirmedAt): void {
    if (!shareIds.length) return;
    const elapsed = this.latchExpired(), now = this.now();
    this.budgets = new Map([...this.budgets].map(([id, budget]) => [id, Math.max(0, budget - elapsed)]));
    this.budgetStart = now;
    const remaining = remainingAuthorityGraceMs({ ...confirmedAt }, now);
    for (const id of shareIds) this.budgets.set(id, remaining);
    this.schedule();
    if (this.unavailable().size) this.expired();
  }

  private schedule(): void {
    this.stop();
    const nextExpiry = this.nextExpiryMs();
    if (nextExpiry !== undefined) {
      let withdrawn = this.unavailable();
      const expire = () => {
        this.timer = undefined;
        const unavailable = this.unavailable();
        if ([...unavailable].some(id => !withdrawn.has(id))) {
          withdrawn = unavailable;
          this.expired();
        }
        const remaining = this.nextExpiryMs();
        if (remaining !== undefined) this.timer = setTimeout(expire, Math.min(1_000, Math.max(1, Math.ceil(remaining))));
        this.timer?.unref?.();
      };
      this.timer = setTimeout(expire, Math.min(1_000, Math.max(1, Math.ceil(nextExpiry))));
      this.timer.unref?.();
    }
  }

  private elapsed(): number {
    return this.budgetStart ? providerListElapsed(this.budgetStart, this.now()) : 0;
  }

  private latchExpired(): number {
    const elapsed = this.elapsed();
    for (const [id, budget] of this.budgets) {
      if (budget > 0 && budget <= elapsed) this.budgets.set(id, 0);
    }
    return elapsed;
  }

  nextExpiryMs(exclude?: ReadonlySet<string>): number | undefined {
    const elapsed = this.latchExpired();
    let min: number | undefined;
    for (const [id, budget] of this.budgets) {
      if (exclude?.has(id)) continue;
      const remaining = budget - elapsed;
      if (remaining > 0 && (min === undefined || remaining < min)) {
        min = remaining;
      }
    }
    return min;
  }

  unavailable(): ReadonlySet<string> {
    const elapsed = this.latchExpired();
    return new Set([...this.budgets].filter(([, budget]) => budget <= elapsed).map(([id]) => id));
  }

  isUnavailable(shareId: string): boolean {
    const elapsed = this.latchExpired();
    const budget = this.budgets.get(shareId);
    return budget !== undefined && budget <= elapsed;
  }

  stop(): void { if (this.timer) clearTimeout(this.timer); this.timer = undefined; }
}
