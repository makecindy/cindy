import { PROVIDER_SHARE_AUTHORITY_GRACE_MS, type ProviderShareListing, type ProviderShareOwned, type ProviderShareReceived } from '@cindy/device-link';
import { createLogger } from '../logger.js';

interface ConfirmedAt { wall: number; mono: number; }
interface AuthorityObservation {
  received: boolean;
  incomplete: boolean;
  unavailableAll?: true;
  retainedShareIds?: ReadonlySet<string>;
  receivedList?: { sourceKey: string; previousShareIds: ReadonlySet<string>; shares: readonly ProviderShareReceived[]; confirmedAt?: ConfirmedAt };
  shareIds: ReadonlySet<string>;
  unavailableSources?: ReadonlySet<string>;
  isCurrent(): boolean;
  owned?: { sourceKey: string; previousShareIds: ReadonlySet<string>; shares: readonly ProviderShareOwned[]; confirmedAt?: ConfirmedAt };
}
const authorityListeners = new Set<(event: AuthorityObservation) => void>();
const log = createLogger('provider-share:authority');

/** Every list reader, including roster export, observes the same authority.
 * Publish revocation synchronously before returning a partial view or throwing;
 * callers may discard that view but cannot discard completed refusal evidence. */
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

/** Carries only bounded local identifiers when aggregate validation fails. */
export class ProviderShareListUnavailableError extends Error {
  constructor(readonly unavailableShareIds: readonly string[], readonly authorityCurrent?: () => boolean,
    message = 'Provider share authority response could not be validated') {
    super(message);
  }
}

/** A local, owner-runtime lease. Both clocks close it; reads and failed polls do
 * not extend it. The timer withdraws idle access even while REST is hanging. */
export class ProviderShareListContinuity {
  private budgets = new Map<string, number>();
  private wall = 0;
  private mono = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly expired: () => void) {}

  update(list: ProviderShareListing<unknown>, wall: number, mono: number): void {
    const previousElapsed = this.latchExpired();
    const retained = new Set(list.retainedShareIds);
    const next = new Map<string, number>();
    for (const item of list.shareBudgets ?? []) {
      const incoming = Math.max(0, Math.min(PROVIDER_SHARE_AUTHORITY_GRACE_MS, item.remainingMs));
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
    this.wall = wall;
    this.mono = mono;
    this.latchExpired();
    this.schedule();
  }

  /** A completed source renews only its own verified rows, before other sources
   * finish. Rebase every other budget without adding any time to it. */
  confirm(shareIds: readonly string[], confirmedAt: ConfirmedAt): void {
    if (!shareIds.length) return;
    const elapsed = this.latchExpired(), wall = Date.now(), mono = performance.now();
    this.budgets = new Map([...this.budgets].map(([id, budget]) => [id, Math.max(0, budget - elapsed)]));
    this.wall = wall;
    this.mono = mono;
    const remaining = Math.max(0, PROVIDER_SHARE_AUTHORITY_GRACE_MS
      - Math.max(0, wall - confirmedAt.wall, mono - confirmedAt.mono));
    for (const id of shareIds) this.budgets.set(id, remaining);
    this.schedule();
    // A wall-clock jump or delayed event loop may have exhausted another
    // source before its old timer ran. Replacing that timer must deliver the
    // withdrawal now, even though only positive budgets have a next deadline.
    if (this.unavailable().size) this.expired();
  }

  private schedule(): void {
    this.stop();
    const nextExpiry = this.nextExpiry();
    if (nextExpiry !== undefined) {
      let withdrawn = this.unavailable();
      const expire = () => {
        this.timer = undefined;
        const unavailable = this.unavailable();
        if ([...unavailable].some(id => !withdrawn.has(id))) {
          withdrawn = unavailable;
          this.expired();
        }
        const remaining = this.nextExpiry();
        if (remaining !== undefined) this.timer = setTimeout(expire, Math.min(1_000, Math.max(1, Math.ceil(remaining))));
        this.timer?.unref?.();
      };
      // Reuse the one local timer to notice wall/monotonic clock divergence,
      // including resume. This does not poll REST or extend either deadline.
      this.timer = setTimeout(expire, Math.min(1_000, Math.max(1, Math.ceil(nextExpiry))));
      this.timer.unref?.();
    }
  }

  private elapsed(): number {
    return Math.max(0, Date.now() - this.wall, performance.now() - this.mono);
  }

  /** Once either clock closes a budget, zero it so a later wall rollback cannot reopen it. */
  private latchExpired(): number {
    const elapsed = this.elapsed();
    for (const [id, budget] of this.budgets) {
      if (budget > 0 && budget <= elapsed) this.budgets.set(id, 0);
    }
    return elapsed;
  }

  private nextExpiry(): number | undefined {
    const elapsed = this.latchExpired();
    const remaining = [...this.budgets.values()].map(budget => budget - elapsed).filter(value => value > 0);
    return remaining.length ? Math.min(...remaining) : undefined;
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
