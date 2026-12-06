/**
 * Owner-scoped local persistence for subscription capacity estimation.
 *
 * Mirrors `menubar/creditSamples.ts`: stores only non-PII, non-secret numeric aggregates
 * (`accountScopeKey`, `poolKey`, Δp/ΔV/Δtokens samples) in the signed-in Cindy owner's own
 * data directory, written atomically via temp file + rename. Switching owners automatically
 * isolates and reloads state without leaking samples across accounts.
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  capacityRecordStorageKey,
  computeCapacityEstimate,
  observeCapacityQuota,
  parseSubscriptionCapacityFile,
  recordCapacityTurn,
  type ObserveCapacityQuotaInput,
  type RecordCapacityTurnInput,
  type SubscriptionCapacityEstimate,
  type SubscriptionCapacityFile,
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

  /** Attributes a local subscription turn to an already-bracketed quota pool. */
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

  /** Observes a live quota snapshot for one `(accountScopeKey, poolKey)` pool. */
  observeQuota(input: ObserveCapacityQuotaInput): { sampleEmitted: boolean } {
    const target = this.filePath();
    const file = this.load(target);
    const key = capacityRecordStorageKey(input.accountScopeKey, input.poolKey);
    const existing = file.pools[key];
    const { record, sampleEmitted } = observeCapacityQuota(existing, input);
    const changed = !existing || sampleEmitted || didRecordChange(existing, record);
    file.pools[key] = record;
    if (changed) {
      this.scheduleSave(target);
      // Dropped samples move the estimate as much as a new one does.
      if (sampleEmitted || (existing && existing.samples.length !== record.samples.length)) this.notify();
    }
    return { sampleEmitted };
  }

  /** Reads all persisted pool records for one local account scope key. */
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

  /** Reads a single pool's computed estimate (or null if never observed). */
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

  /** Removes all stored records for an account (e.g. after explicit sign-out or account removal). */
  clearAccount(accountScopeKey: string): boolean {
    const target = this.filePath();
    const file = this.load(target);
    const prefix = `${accountScopeKey}|`;
    let removed = false;
    for (const key of Object.keys(file.pools)) {
      if (key.startsWith(prefix) || file.pools[key]?.accountScopeKey === accountScopeKey) {
        delete file.pools[key];
        removed = true;
      }
    }
    if (removed) {
      this.scheduleSave(target);
      this.notify();
    }
    return removed;
  }

  /** Immediately flushes any pending write to disk. */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.dirty || !this.cache || !this.cachePath) return;
    this.dirty = false;
    this.saveSync(this.cachePath, this.cache);
  }

  /** Resets in-memory cache (for tests or owner-session teardown). */
  resetMemoryCache(): void {
    this.flush();
    this.cache = null;
    this.cachePath = null;
  }

  private load(target: string): SubscriptionCapacityFile {
    const normalizedTarget = typeof target === 'string' ? target : '';
    if (this.cache && this.cachePath === normalizedTarget) return this.cache;
    // Flush previous owner's pending write before switching files.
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
        // Nothing else to clean up.
      }
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Listener errors must never break recording.
      }
    }
  }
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
    prev.active.baselineUsedPercent !== next.active.baselineUsedPercent ||
    prev.active.lastUsedPercent !== next.active.lastUsedPercent ||
    prev.active.resetsAtMs !== next.active.resetsAtMs ||
    prev.active.segmentTurns !== next.active.segmentTurns
  );
}
