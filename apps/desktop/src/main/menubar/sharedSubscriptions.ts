import type { ProviderShareReceived } from '@cindy/device-link';
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import { parsePluginQuotaWindowLabel } from '@cindy/maker-shared/plugin-engine-quota';
import { parseProviderShareInsights } from '../../shared/providerShareInsights.js';
import { providerLogo } from './logos.js';
import type { MenubarSubscriptionInput } from './snapshot.js';

/** Shares have no disclosed account identity: never deduplicate them by similar percentages. */
export function sharedSubscription(share: ProviderShareReceived, raw: unknown, nowMs: number): MenubarSubscriptionInput | null {
  const view = parseProviderShareInsights(raw);
  if (!view?.capabilities.quota || view.status.quota !== 'ready' || !view.quota) return null;
  const isAntigravity = isAntigravityProviderId(share.providerId, share.providerLabel);
  // Pick one whole readable account, rather than adding percentages or mixing windows.
  const candidates = view.quota.accounts.flatMap(account => {
    if (account.state !== 'ready' || account.balance) return [];
    const liveWeeks = account.windows.filter(
      window => window.kind === 'week' && (window.resetsAt === null || window.resetsAt > nowMs),
    );
    const geminiWeek = isAntigravity
      ? liveWeeks.find(window =>
          /\bgemini\b/i.test(parsePluginQuotaWindowLabel(window.label ?? '').groupName ?? '')
          || Boolean(window.models?.some((id) => /\bgemini\b/i.test(id))),
        )
      : undefined;
    const week = geminiWeek ?? liveWeeks[0];
    if (!week) return [];
    return [{ account, remaining: week.remainingPercent, hasGemini: Boolean(geminiWeek) }];
  });
  const geminiCandidates = isAntigravity ? candidates.filter(candidate => candidate.hasGemini) : [];
  const pool = geminiCandidates.length > 0 ? geminiCandidates : candidates;
  const best = pool.reduce<(typeof candidates)[number] | null>((best, candidate) =>
    !best || candidate.remaining > best.remaining ? candidate : best, null);
  if (!best) return null;
  const { account } = best;
  return {
    kind: 'subscription', id: `share:${share.shareId}`, providerId: share.providerId,
    family: 'shared', brand: share.providerLabel, logoSvg: providerLogo(share.providerId, share.providerLabel),
    account: null, plan: null, credits: null, creditsUnlimited: false, prepaidUsd: null,
    windows: account.windows.filter(window => window.resetsAt === null || window.resetsAt > nowMs).map(window => ({
      kind: window.kind, label: window.label,
      ...(isAntigravity && window.label ? { displayLabel: window.label } : {}),
      ...(window.models !== undefined ? { models: window.models } : {}),
      usedPercent: 100 - window.remainingPercent,
      resetsAtMs: window.resetsAt, windowMinutes: window.windowMinutes && window.windowMinutes > 0
        ? window.windowMinutes : window.kind === 'session' ? 300 : 10_080,
    })),
    updatedAtMs: account.updatedAt,
    shared: { label: share.owner?.displayName?.trim() || share.providerLabel, note: '',
      ownerName: share.owner?.displayName?.trim() || undefined,
      highestWeekly: view.quota.group || view.quota.partial || view.quota.accounts.length > 1 },
  };
}

export interface SharedQuotaDeps {
  scope(): string | null;
  shares(): readonly ProviderShareReceived[];
  accessEpoch(shareId: string): number;
  read(shareId: string): Promise<unknown>;
  subscribe(changed: () => void): () => void;
  publish(sources: MenubarSubscriptionInput[]): void;
  /** Delay before the next read; the quota overview reads more often while a panel is on screen. */
  pollMs(): number;
}

interface SharedQuotaReading {
  share: ProviderShareReceived;
  accessEpoch: number;
  raw: unknown;
}

/**
 * Authorized reads of received shares' quotas, held by the quota overview while it collects.
 * Closing, revocation or an owner change clears immediately and rejects every late response.
 */
export class SharedQuotaReader {
  private revision = 0;
  private open = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dispose: (() => void) | null = null;
  private identity: string | null = null;
  private directoryIdentity: string | null = null;
  private inFlightRevision: number | null = null;
  private pending: Promise<void> | null = null;
  private readings: SharedQuotaReading[] = [];
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private lastReadAtMs: number | null = null;
  constructor(private readonly deps: SharedQuotaDeps) {}

  private currentIdentity(): string {
    return JSON.stringify([this.deps.scope(), this.deps.shares().map(share =>
      [share, this.deps.accessEpoch(share.shareId)])]);
  }

  private currentDirectoryIdentity(): string {
    return JSON.stringify([this.deps.scope(), this.deps.shares()]);
  }

  private isCurrentReading(reading: Pick<SharedQuotaReading, 'share' | 'accessEpoch'>): boolean {
    const latest = this.deps.shares().find(share => share.shareId === reading.share.shareId);
    return this.deps.accessEpoch(reading.share.shareId) === reading.accessEpoch
      && latest !== undefined && JSON.stringify(latest) === JSON.stringify(reading.share);
  }

  private handleChange(): void {
    const next = this.currentIdentity();
    if (next === this.identity) return;
    if (this.currentDirectoryIdentity() !== this.directoryIdentity) { this.refresh(); return; }
    // An access refusal can be emitted synchronously by read(). Remove only invalidated
    // shares; keep sibling reads and the bounded poll schedule rather than recursively read.
    this.identity = next;
    this.readings = this.readings.filter(reading => this.isCurrentReading(reading));
    this.publishReadings();
  }

  private removeReading(shareId: string): void {
    const remaining = this.readings.filter(reading => reading.share.shareId !== shareId);
    if (remaining.length === this.readings.length) return;
    this.readings = remaining;
    this.publishReadings();
  }

  setOpen(open: boolean): void {
    if (this.open === open) return;
    this.open = open;
    if (open) {
      this.dispose = this.deps.subscribe(() => this.handleChange());
      this.refresh();
    } else {
      this.dispose?.();
      this.dispose = null;
      this.clear();
      this.identity = null;
      this.directoryIdentity = null;
    }
  }

  private invalidateRead(): void {
    this.revision++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private clear(): void {
    this.invalidateRead();
    this.lastReadAtMs = null;
    this.clearReadings();
  }

  private clearReadings(): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    this.readings = [];
    this.deps.publish([]);
  }

  refresh(): void {
    if (!this.open) {
      this.clear();
      return;
    }
    const identity = this.currentIdentity();
    // A refresh reuses the current authorized batch rather than stacking uncancellable RPCs.
    if (identity === this.identity && this.inFlightRevision === this.revision) return;
    this.invalidateRead();
    // Keep the detail source mounted during a same-identity manual refresh. A scope or
    // relationship change must still remove the old reading before its replacement arrives.
    if (identity !== this.identity) this.clearReadings();
    this.identity = identity;
    this.directoryIdentity = this.currentDirectoryIdentity();
    this.startRead(this.revision);
  }

  /** A panel opened or closed: the poll already waiting follows the new cadence from now. */
  repace(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    const revision = this.revision;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.startRead(revision);
    }, this.deps.pollMs());
  }

  /** True when active online received shares have not been read within `maxAgeMs`. */
  isStale(maxAgeMs: number): boolean {
    if (!this.open || maxAgeMs <= 0) return false;
    const hasTargets = this.deps.shares().some((share) => share.status === 'active' && share.hostOnline && share.hostCapable);
    if (!hasTargets) return false;
    return this.lastReadAtMs === null || Date.now() - this.lastReadAtMs >= maxAgeMs;
  }

  /** Resolves when the batch now being read has been published; at once when none is. */
  settled(): Promise<void> {
    return this.pending ?? Promise.resolve();
  }

  private startRead(revision: number): void {
    this.inFlightRevision = revision;
    const run: Promise<void> = this.read(revision).catch(() => {}).finally(() => {
      // A late previous lease must not release a newer lease's single flight.
      if (this.inFlightRevision === revision) this.inFlightRevision = null;
      if (this.pending === run) this.pending = null;
    });
    this.pending = run;
  }

  private async read(revision: number): Promise<void> {
    const scope = this.deps.scope();
    const current = () => this.open && this.revision === revision && scope !== null && this.deps.scope() === scope;
    if (!current()) return;
    const targets = this.deps.shares().filter(share => share.status === 'active' && share.hostOnline && share.hostCapable);
    const results: SharedQuotaReading[] = [];
    // Bound network fanout; one failed share does not hide other suppliers.
    for (let offset = 0; offset < targets.length && current(); offset += 3) {
      await Promise.all(targets.slice(offset, offset + 3).map(async share => {
        const target = { share, accessEpoch: this.deps.accessEpoch(share.shareId) };
        try {
          const result = await this.deps.read(share.shareId);
          if (!current()) return;
          const reading = { ...target, raw: result };
          if (!this.isCurrentReading(reading)) return;
          if (!sharedSubscription(share, result, Date.now())) {
            this.removeReading(share.shareId);
            return;
          }
          results.push(reading);
        } catch {
          // A confirmed negative result removes this share now, without waiting for siblings.
          if (current() && this.isCurrentReading(target)) this.removeReading(share.shareId);
        }
      }));
    }
    if (!current()) return;
    this.lastReadAtMs = Date.now();
    this.readings = results.filter(reading => this.isCurrentReading(reading));
    this.publishReadings();
    if (!current()) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.startRead(revision);
    }, this.deps.pollMs());
  }

  private publishReadings(): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    if (!this.open) return;
    // Refusals can change the access epoch before the received DTO changes. Recheck at
    // publication too, including a fast result held while a sibling request was pending.
    if (this.currentIdentity() !== this.identity) { this.handleChange(); return; }
    const now = Date.now();
    const sources = this.readings.flatMap(reading => {
      if (!this.isCurrentReading(reading)) return [];
      const source = sharedSubscription(reading.share, reading.raw, now);
      return source ? [source] : [];
    });
    this.deps.publish(sources.sort((a, b) => a.id.localeCompare(b.id)));
    // This timer is independent of network polling/manual refresh, so a slow replacement
    // cannot keep an expired value visible. Reprojection can select a live group fallback.
    const resets = sources.flatMap(source => source.windows.flatMap(window =>
      window.resetsAtMs !== null ? [window.resetsAtMs] : []));
    if (resets.length) this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      this.publishReadings();
    }, Math.min(Math.min(...resets) - now, 2_147_483_647));
  }
}
