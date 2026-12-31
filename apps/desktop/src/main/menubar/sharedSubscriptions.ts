import type { ProviderShareReceived } from '@cindy/device-link';
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import { parsePluginQuotaWindowLabel } from '@cindy/maker-shared/plugin-engine-quota';
import { hasResolvedPluginWindowModels, labelHasModelScope } from '@cindy/maker-shared/mixed-balance';
import { isClaudeQuotaShare, isOpenAiQuotaShare, parseProviderShareInsights, type ProviderShareInsights, type ProviderShareQuotaAccount } from '../../shared/providerShareInsights.js';
import { providerLogo } from './logos.js';
import type { MenubarSubscriptionInput, MenubarWindowInput, QuotaRoutingPoolSummary } from './snapshot.js';

function sharedAccountWindows(account: ProviderShareQuotaAccount, nowMs: number, isAntigravity: boolean): MenubarWindowInput[] {
  const hasResolvedModelScopes = hasResolvedPluginWindowModels(account.windows);
  return account.windows.filter(window => (!hasResolvedModelScopes || window.models?.length !== 0)
    && (window.resetsAt === null || window.resetsAt > nowMs)).map(window => ({
    kind: window.kind, label: window.label,
    ...(isAntigravity && window.label ? { displayLabel: window.label } : {}),
    ...(window.models !== undefined ? { models: window.models } : {}),
    usedPercent: 100 - window.remainingPercent,
    resetsAtMs: window.resetsAt, windowMinutes: window.windowMinutes && window.windowMinutes > 0
      ? window.windowMinutes : window.kind === 'session' ? 300 : 10_080,
  }));
}

function sharedQuotaProjection(share: ProviderShareReceived, view: ProviderShareInsights, nowMs: number): {
  source: MenubarSubscriptionInput;
  routingPool?: QuotaRoutingPoolSummary;
} | null {
  if (!view.capabilities.quota || view.status.quota !== 'ready' || !view.quota) return null;
  const isAntigravity = isAntigravityProviderId(share.providerId, share.providerLabel);
  const candidates = view.quota.accounts.flatMap(account => {
    if (account.state !== 'ready' || account.balance) return [];
    const hasResolvedModelScopes = hasResolvedPluginWindowModels(account.windows);
    const liveWeeks = account.windows.filter(
      window => (!hasResolvedModelScopes || window.models?.length !== 0)
        && window.kind === 'week' && (window.resetsAt === null || window.resetsAt > nowMs),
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
  const nativePool = candidates.length > 1 && (isOpenAiQuotaShare(share.providerId) || isClaudeQuotaShare(share.providerId));
  const nativeAccounts = nativePool ? candidates.map(({ account: entry }, index) => ({
    id: `shared-${index}`, paused: false, status: 'ready' as const,
    windows: sharedAccountWindows(entry, nowMs, false),
    updatedAtMs: entry.updatedAt,
    ...(entry.routing ? { coolingScopes: Object.fromEntries(Object.entries(entry.routing.coolingScopes).filter(([, until]) => until > nowMs)) } : {}),
  })) : undefined;
  const source: MenubarSubscriptionInput = {
    kind: 'subscription', id: `share:${share.shareId}`, providerId: share.providerId,
    family: 'shared', brand: share.providerLabel, logoSvg: providerLogo(share.providerId, share.providerLabel),
    account: null, plan: null, credits: null, creditsUnlimited: false, prepaidUsd: null,
    ...(account.capacityTier ? { capacityPlan: account.capacityTier } : {}),
    windows: sharedAccountWindows(account, nowMs, isAntigravity),
    updatedAtMs: account.updatedAt,
    ...(nativeAccounts ? {
      sharedAccounts: nativeAccounts.map(({ windows }, index) => {
        const { capacityTier } = candidates[index]!.account;
        return { windows, ...(capacityTier ? { capacityPlan: capacityTier } : {}) };
      }),
    } : {}),
    shared: { label: share.owner?.displayName?.trim() || share.providerLabel, note: '',
      ownerName: share.owner?.displayName?.trim() || undefined,
      highestWeekly: view.quota.group || view.quota.partial || view.quota.accounts.length > 1 },
  };
  if (nativeAccounts) return {
    source,
    routingPool: { deviceId: source.id, providerId: share.providerId, accounts: nativeAccounts },
  };
  if (!isAntigravity || view.quota.accounts.length < 2) return { source };
  const readyAccounts = view.quota.accounts.filter(entry => entry.state === 'ready' && !entry.balance);
  if (readyAccounts.some(entry => {
    const hasResolvedModelScopes = hasResolvedPluginWindowModels(entry.windows);
    return !entry.routing || entry.windows.some(window =>
      (window.resetsAt === null || window.resetsAt > nowMs)
      && (window.models === undefined || (!hasResolvedModelScopes && Array.isArray(window.models) && window.models.length === 0))
      && labelHasModelScope(window.label));
  })) return { source };
  const routingAccounts = view.quota.accounts.flatMap((entry, index) => {
    if (entry.state !== 'ready' || entry.balance || !entry.routing) return [];
    const windows = sharedAccountWindows(entry, nowMs, isAntigravity);
    return windows.length > 0 ? [{
      id: `shared-${index}`, paused: false, status: 'ready' as const, windows,
      routingModelIds: entry.routing.models,
      coolingScopes: Object.fromEntries(Object.entries(entry.routing.coolingScopes).filter(([, until]) => until > nowMs)),
    }] : [];
  });
  return routingAccounts.length > 1 ? {
    source,
    routingPool: { deviceId: source.id, providerId: share.providerId, accounts: routingAccounts },
  } : { source };
}

export function sharedSubscription(share: ProviderShareReceived, raw: unknown, nowMs: number): MenubarSubscriptionInput | null {
  const insights = parseProviderShareInsights(raw);
  return insights ? sharedQuotaProjection(share, insights, nowMs)?.source ?? null : null;
}

export interface SharedQuotaDeps {
  scope(): string | null;
  shares(): readonly ProviderShareReceived[];
  accessEpoch(shareId: string): number;
  read(shareId: string): Promise<unknown>;
  subscribe(changed: () => void): () => void;
  publish(sources: MenubarSubscriptionInput[], routingPools: QuotaRoutingPoolSummary[]): void;
  pollMs(): number;
}

interface SharedQuotaReading {
  share: ProviderShareReceived;
  accessEpoch: number;
  scope: string;
  insights: ProviderShareInsights;
}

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

  private isCurrentReading(reading: Pick<SharedQuotaReading, 'share' | 'accessEpoch' | 'scope'>): boolean {
    const latest = this.deps.shares().find(share => share.shareId === reading.share.shareId);
    return this.deps.scope() === reading.scope && this.deps.accessEpoch(reading.share.shareId) === reading.accessEpoch
      && latest !== undefined && JSON.stringify(latest) === JSON.stringify(reading.share);
  }

  cachedQuota(shareId: string) {
    const reading = this.readings.find(item => item.share.shareId === shareId);
    return reading && this.isCurrentReading(reading) ? reading.insights : null;
  }

  private handleChange(): void {
    const next = this.currentIdentity();
    if (next === this.identity) return;
    if (this.currentDirectoryIdentity() !== this.directoryIdentity) { this.refresh(); return; }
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
    this.deps.publish([], []);
  }

  refresh(): void {
    if (!this.open) {
      this.clear();
      return;
    }
    const identity = this.currentIdentity();
    if (identity === this.identity && this.inFlightRevision === this.revision) return;
    this.invalidateRead();
    if (identity !== this.identity) this.clearReadings();
    this.identity = identity;
    this.directoryIdentity = this.currentDirectoryIdentity();
    this.startRead(this.revision);
  }

  repace(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    const revision = this.revision;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.startRead(revision);
    }, this.deps.pollMs());
  }

  isStale(maxAgeMs: number): boolean {
    if (!this.open || maxAgeMs <= 0) return false;
    const hasTargets = this.deps.shares().some((share) => share.status === 'active' && share.hostOnline && share.hostCapable);
    if (!hasTargets) return false;
    return this.lastReadAtMs === null || Date.now() - this.lastReadAtMs >= maxAgeMs;
  }

  settled(): Promise<void> {
    return this.pending ?? Promise.resolve();
  }

  private startRead(revision: number): void {
    this.inFlightRevision = revision;
    const run: Promise<void> = this.read(revision).catch(() => {}).finally(() => {
      if (this.inFlightRevision === revision) this.inFlightRevision = null;
      if (this.pending === run) this.pending = null;
    });
    this.pending = run;
  }

  private async read(revision: number): Promise<void> {
    const scope = this.deps.scope();
    const current = () => this.open && this.revision === revision && scope !== null && this.deps.scope() === scope;
    if (scope === null || !current()) return;
    const targets = this.deps.shares().filter(share => share.status === 'active' && share.hostOnline && share.hostCapable);
    const results: SharedQuotaReading[] = [];
    for (let offset = 0; offset < targets.length && current(); offset += 3) {
      await Promise.all(targets.slice(offset, offset + 3).map(async share => {
        const target = { share, scope, accessEpoch: this.deps.accessEpoch(share.shareId) };
        try {
          const result = await this.deps.read(share.shareId);
          if (!current()) return;
          if (!this.isCurrentReading(target)) return;
          const insights = parseProviderShareInsights(result);
          if (!insights || !sharedQuotaProjection(share, insights, Date.now())) this.removeReading(share.shareId);
          if (insights) results.push({ ...target, insights });
        } catch {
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
    if (this.currentIdentity() !== this.identity) { this.handleChange(); return; }
    const now = Date.now();
    const projections = this.readings.flatMap(reading => {
      if (!this.isCurrentReading(reading)) return [];
      const projection = sharedQuotaProjection(reading.share, reading.insights, now);
      return projection ? [projection] : [];
    });
    const sources = projections.map(projection => projection.source).sort((a, b) => a.id.localeCompare(b.id));
    const routingPools = projections.flatMap(projection => projection.routingPool ? [projection.routingPool] : []);
    this.deps.publish(sources, routingPools);
    const windows = [
      ...sources.flatMap(source => source.sharedAccounts?.flatMap(account => account.windows) ?? source.windows),
      ...routingPools.flatMap(pool => pool.accounts.flatMap(account => account.windows)),
    ];
    const resets = [
      ...windows.flatMap(window => window.resetsAtMs !== null ? [window.resetsAtMs] : []),
      ...routingPools.flatMap(pool => pool.accounts.flatMap(account => Object.values(account.coolingScopes ?? {}))),
    ];
    if (resets.length) this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      this.publishReadings();
    }, Math.min(Math.min(...resets) - now, 2_147_483_647));
  }
}
