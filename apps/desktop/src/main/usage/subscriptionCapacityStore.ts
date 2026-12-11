import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  capacityRecordStorageKey,
  computeCapacityEstimate,
  observeCapacityQuota,
  parseSubscriptionCapacityFile,
  recordCapacityTurn,
  type GoogleCapacityPlan,
  type ObserveCapacityQuotaInput,
  type RecordCapacityTurnInput,
  type SubscriptionCapacityEstimate,
  type SubscriptionCapacityFile,
  type SubscriptionCapacityPendingCut,
  type SubscriptionCapacityPoolRecord,
} from '@cindy/maker-shared/subscription-capacity';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';

const log = createLogger('usage:subscription-capacity');

const SAVE_DEBOUNCE_MS = 500;

export class SubscriptionCapacityStore {
  private cache: SubscriptionCapacityFile | null = null;
  private cachePath: string | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private listeners = new Set<() => void>();

  constructor(
    private readonly filePath: () => string = () =>
      ownerScopedUserDataPath('subscription-capacity-samples.json'),
    private readonly debounceMs: number = SAVE_DEBOUNCE_MS,
  ) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  recordTurn(input: RecordCapacityTurnInput): boolean {
    const target = this.filePath();
    const file = this.load(target);
    const key = capacityRecordStorageKey(input.accountScopeKey, input.poolKey);
    const existing = file.pools[key];
    const next = recordCapacityTurn(existing, input);
    if (!next || next === existing) return false;
    file.pools[key] = next;
    this.scheduleSave(target);
    return true;
  }

  observeQuota(input: ObserveCapacityQuotaInput): { sampleEmitted: boolean } {
    const target = this.filePath();
    const file = this.load(target);
    const key = capacityRecordStorageKey(input.accountScopeKey, input.poolKey);
    const existing = file.pools[key];
    const { record, sampleEmitted, discardedSegment } = observeCapacityQuota(existing, input);
    if (discardedSegment) {
      log.info('subscription capacity segment restarted', {
        family: input.accountScopeKey.split(':')[0],
        poolKey: input.poolKey,
        ...discardedSegment,
        usd: Number(discardedSegment.usd.toFixed(2)),
      });
    }
    const changed = !existing || sampleEmitted || didRecordChange(existing, record);
    file.pools[key] = record;
    if (changed) {
      this.scheduleSave(target);
      if (sampleEmitted || (existing && existing.samples.length !== record.samples.length)) this.notify();
    }
    return { sampleEmitted };
  }

  readPoolRecords(accountScopeKey: string): SubscriptionCapacityPoolRecord[] {
    const target = this.filePath();
    const file = this.load(target);
    const prefix = `${accountScopeKey}|`;
    const out: SubscriptionCapacityPoolRecord[] = [];
    for (const [key, record] of Object.entries(file.pools)) {
      if (key.startsWith(prefix) || record.accountScopeKey === accountScopeKey) {
        out.push(record);
      }
    }
    return out;
  }

  readEstimate(
    accountScopeKey: string,
    poolKey: string,
    options?: { remainingPercent?: number | null; nowMs?: number },
  ): SubscriptionCapacityEstimate | null {
    const target = this.filePath();
    const file = this.load(target);
    const record = file.pools[capacityRecordStorageKey(accountScopeKey, poolKey)];
    if (!record) return null;
    return computeCapacityEstimate(record, options);
  }

  reconcileCodexAccount(accountScopeKey: string, accountId: string | null, cachedAccountId: string | null): boolean {
    const target = this.filePath();
    const file = this.load(target);
    const previous = file.codexAccountFingerprints?.[accountScopeKey];
    if (!accountId) {
      if (previous) this.clearAccount(accountScopeKey, 'codex-account-changed');
      return false;
    }
    const fingerprint = createHash('sha256').update(accountId).digest('hex');
    if (previous === fingerprint && (!cachedAccountId || cachedAccountId === accountId)) return true;
    if (previous || accountId !== cachedAccountId) this.clearAccount(accountScopeKey, 'codex-account-changed');
    (file.codexAccountFingerprints ??= {})[accountScopeKey] = fingerprint;
    this.scheduleSave(target);
    return true;
  }

  googlePlan(accountScopeKey: string): GoogleCapacityPlan | undefined {
    return this.load(this.filePath()).googlePlans?.[accountScopeKey];
  }

  reconcileGooglePlan(accountScopeKey: string, email: string, tier: string, atMs: number): GoogleCapacityPlan {
    const target = this.filePath();
    const file = this.load(target);
    const fingerprint = createHash('sha256').update(JSON.stringify([email.trim().toLowerCase(), tier])).digest('hex');
    const previous = file.googlePlans?.[accountScopeKey];
    if (previous?.fingerprint === fingerprint) return previous;
    const plan = { fingerprint, changedAtMs: previous ? atMs : 0 };
    (file.googlePlans ??= {})[accountScopeKey] = plan;
    const removed = previous && removePools(file, accountScopeKey);
    this.scheduleSave(target);
    if (removed) this.notify();
    return plan;
  }

  clearAccount(accountScopeKey: string, reason = 'unspecified'): boolean {
    const target = this.filePath();
    const file = this.load(target);
    const cleared = this.readPoolRecords(accountScopeKey);
    const turns = cleared.reduce(
      (sum, record) => sum + (record.active?.segmentTurns ?? 0) + (record.active?.pendingCut?.segmentTurns ?? 0),
      0,
    );
    const samples = cleared.reduce((sum, record) => sum + record.samples.length, 0);
    if (turns > 0 || samples > 0) {
      log.info('subscription capacity account cleared', {
        family: accountScopeKey.split(':')[0],
        reason,
        pools: cleared.length,
        turns,
        samples,
      });
    }
    const bound = Boolean(file.codexAccountFingerprints?.[accountScopeKey] || file.googlePlans?.[accountScopeKey]);
    delete file.codexAccountFingerprints?.[accountScopeKey];
    delete file.googlePlans?.[accountScopeKey];
    const removed = removePools(file, accountScopeKey) || bound;
    if (removed) {
      this.scheduleSave(target);
      this.notify();
    }
    return removed;
  }

  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.dirty || !this.cache || !this.cachePath) return;
    this.dirty = false;
    this.saveSync(this.cachePath, this.cache);
  }

  resetMemoryCache(): void {
    this.flush();
    this.cache = null;
    this.cachePath = null;
  }

  private load(target: string): SubscriptionCapacityFile {
    const normalizedTarget = typeof target === 'string' ? target : '';
    if (this.cache && this.cachePath === normalizedTarget) return this.cache;
    if (this.dirty && this.cache && this.cachePath && this.cachePath !== normalizedTarget) {
      this.flush();
    }
    this.cachePath = normalizedTarget;
    if (!normalizedTarget || !path.isAbsolute(normalizedTarget)) {
      this.cache = { version: 1, pools: {} };
      return this.cache;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(normalizedTarget, 'utf8')) as unknown;
      this.cache = parseSubscriptionCapacityFile(raw);
    } catch {
      this.cache = { version: 1, pools: {} };
    }
    return this.cache;
  }

  private scheduleSave(target: string): void {
    const normalizedTarget = typeof target === 'string' ? target : '';
    if (!normalizedTarget || !path.isAbsolute(normalizedTarget)) return;
    this.dirty = true;
    if (this.debounceMs <= 0) {
      this.flush();
      return;
    }
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (!this.dirty || !this.cache || this.cachePath !== normalizedTarget) return;
      this.dirty = false;
      this.saveSync(normalizedTarget, this.cache);
    }, this.debounceMs);
    this.saveTimer.unref?.();
  }

  private saveSync(target: string, file: SubscriptionCapacityFile): void {
    if (!target || !path.isAbsolute(target)) return;
    const temp = `${target}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(temp, JSON.stringify(file), 'utf8');
      fs.renameSync(temp, target);
    } catch (error) {
      log.warn('could not save subscription capacity samples', {
        error: error instanceof Error ? error.message : String(error),
      });
      try {
        fs.rmSync(temp, { force: true });
      } catch {
      }
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
      }
    }
  }
}

function removePools(file: SubscriptionCapacityFile, accountScopeKey: string): boolean {
  const prefix = `${accountScopeKey}|`;
  let removed = false;
  for (const [key, record] of Object.entries(file.pools)) {
    if (key.startsWith(prefix) || record.accountScopeKey === accountScopeKey) {
      delete file.pools[key];
      removed = true;
    }
  }
  return removed;
}

function didRecordChange(
  prev: SubscriptionCapacityPoolRecord,
  next: SubscriptionCapacityPoolRecord,
): boolean {
  if (prev.samples.length !== next.samples.length) return true;
  if (prev.poolLabel !== next.poolLabel) return true;
  if (prev.percentPrecision !== next.percentPrecision) return true;
  if (!prev.active !== !next.active) return true;
  if (!prev.active || !next.active) return false;
  return (
    prev.active.quotaSource !== next.active.quotaSource ||
    prev.active.baselineUsedPercent !== next.active.baselineUsedPercent ||
    prev.active.lastUsedPercent !== next.active.lastUsedPercent ||
    prev.active.resetsAtMs !== next.active.resetsAtMs ||
    prev.active.segmentTurns !== next.active.segmentTurns ||
    pendingCutIdentity(prev.active.pendingCut) !== pendingCutIdentity(next.active.pendingCut)
  );
}

function pendingCutIdentity(cut: SubscriptionCapacityPendingCut | undefined): string {
  if (!cut) return '';
  return [cut.atMs, cut.usedPercent, cut.turnTrackerId ?? '', cut.discard ? 'discard' : 'sample', cut.segmentTurns].join('|');
}
