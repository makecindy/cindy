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

type PendingCapacityMutation =
  | { kind: 'recordTurn'; input: RecordCapacityTurnInput }
  | { kind: 'observeQuota'; input: ObserveCapacityQuotaInput; canWrite?: () => boolean }
  | { kind: 'reconcileGooglePlan'; accountScopeKey: string; fingerprint: string; atMs: number; canWrite?: () => boolean }
  | { kind: 'codexFingerprint'; accountScopeKey: string; fingerprint: string }
  | { kind: 'clearAccount'; accountScopeKey: string };

export class SubscriptionCapacityStore {
  private cache: SubscriptionCapacityFile | null = null;
  private cachePath: string | null = null;
  private committed: SubscriptionCapacityFile | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private pendingOps: PendingCapacityMutation[] = [];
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
    this.snapshotCommitted(target, file);
    file.pools[key] = next;
    this.scheduleSave(target, { kind: 'recordTurn', input });
    return true;
  }

  observeQuota(input: ObserveCapacityQuotaInput, canWrite?: () => boolean): { sampleEmitted: boolean } {
    if (canWrite && !canWrite()) return { sampleEmitted: false };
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
    if (changed) this.snapshotCommitted(target, file);
    file.pools[key] = record;
    if (changed) {
      this.scheduleSave(target, { kind: 'observeQuota', input, canWrite });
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
    this.snapshotCommitted(target, file);
    (file.codexAccountFingerprints ??= {})[accountScopeKey] = fingerprint;
    this.scheduleSave(target, { kind: 'codexFingerprint', accountScopeKey, fingerprint });
    return true;
  }

  googlePlan(accountScopeKey: string): GoogleCapacityPlan | undefined {
    return this.load(this.filePath()).googlePlans?.[accountScopeKey];
  }

  reconcileGooglePlan(
    accountScopeKey: string,
    email: string,
    tier: string,
    atMs: number,
    canWrite?: () => boolean,
  ): GoogleCapacityPlan {
    const target = this.filePath();
    const file = this.load(target);
    const fingerprint = createHash('sha256').update(JSON.stringify([email.trim().toLowerCase(), tier])).digest('hex');
    const previous = file.googlePlans?.[accountScopeKey];
    if (previous?.fingerprint === fingerprint) return previous;
    if (canWrite && !canWrite()) return previous ?? { fingerprint, changedAtMs: 0 };
    this.snapshotCommitted(target, file);
    const plan = { fingerprint, changedAtMs: previous ? atMs : 0 };
    (file.googlePlans ??= {})[accountScopeKey] = plan;
    const removed = previous && removePools(file, accountScopeKey);
    this.scheduleSave(target, { kind: 'reconcileGooglePlan', accountScopeKey, fingerprint, atMs, canWrite });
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
    if (bound || cleared.length > 0) this.snapshotCommitted(target, file);
    delete file.codexAccountFingerprints?.[accountScopeKey];
    delete file.googlePlans?.[accountScopeKey];
    const removed = removePools(file, accountScopeKey) || bound;
    if (removed) {
      this.scheduleSave(target, { kind: 'clearAccount', accountScopeKey });
      this.notify();
    } else if (!this.dirty) {
      this.committed = null;
    }
    return removed;
  }

  private snapshotCommitted(target: string, file: SubscriptionCapacityFile): void {
    const normalizedTarget = typeof target === 'string' ? target : '';
    if (!this.dirty && normalizedTarget && path.isAbsolute(normalizedTarget)) {
      this.committed = structuredClone(file);
    }
  }

  private applyMutation(file: SubscriptionCapacityFile, op: PendingCapacityMutation): void {
    if (op.kind === 'recordTurn') {
      const key = capacityRecordStorageKey(op.input.accountScopeKey, op.input.poolKey);
      const next = recordCapacityTurn(file.pools[key], op.input);
      if (next) file.pools[key] = next;
      return;
    }
    if (op.kind === 'observeQuota') {
      const key = capacityRecordStorageKey(op.input.accountScopeKey, op.input.poolKey);
      file.pools[key] = observeCapacityQuota(file.pools[key], op.input).record;
      return;
    }
    if (op.kind === 'reconcileGooglePlan') {
      const previous = file.googlePlans?.[op.accountScopeKey];
      if (previous?.fingerprint !== op.fingerprint) {
        (file.googlePlans ??= {})[op.accountScopeKey] = { fingerprint: op.fingerprint, changedAtMs: previous ? op.atMs : 0 };
        if (previous) removePools(file, op.accountScopeKey);
      }
      return;
    }
    if (op.kind === 'codexFingerprint') {
      (file.codexAccountFingerprints ??= {})[op.accountScopeKey] = op.fingerprint;
      return;
    }
    delete file.codexAccountFingerprints?.[op.accountScopeKey];
    delete file.googlePlans?.[op.accountScopeKey];
    removePools(file, op.accountScopeKey);
  }

  private pruneInvalidPending(): void {
    if (!this.pendingOps.some((op) => 'canWrite' in op && op.canWrite && !op.canWrite())) return;
    const valid = this.pendingOps.filter((op) => !('canWrite' in op && op.canWrite) || op.canWrite());
    if (valid.length === 0) {
      this.discardDirty();
      return;
    }
    const rebuilt: SubscriptionCapacityFile = this.committed ? structuredClone(this.committed) : { version: 1, pools: {} };
    for (const op of valid) this.applyMutation(rebuilt, op);
    this.cache = rebuilt;
    this.pendingOps = valid;
    this.dirty = true;
  }

  private discardDirty(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.dirty = false;
    this.pendingOps = [];
    this.committed = null;
    this.cache = null;
    this.cachePath = null;
  }

  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.dirty || !this.cache || !this.cachePath) {
      this.pendingOps = [];
      this.committed = null;
      return;
    }
    this.pruneInvalidPending();
    if (!this.dirty || !this.cache || !this.cachePath) return;
    this.dirty = false;
    this.pendingOps = [];
    this.committed = null;
    this.saveSync(this.cachePath, this.cache);
  }

  resetMemoryCache(): void {
    this.flush();
    this.cache = null;
    this.cachePath = null;
    this.committed = null;
    this.pendingOps = [];
  }

  private load(target: string): SubscriptionCapacityFile {
    const normalizedTarget = typeof target === 'string' ? target : '';
    if (this.dirty) this.pruneInvalidPending();
    if (this.cache && this.cachePath === normalizedTarget) return this.cache;
    if (this.dirty && this.cache && this.cachePath && this.cachePath !== normalizedTarget) {
      this.flush();
    }
    this.cachePath = normalizedTarget;
    this.committed = null;
    this.pendingOps = [];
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

  private scheduleSave(target: string, op: PendingCapacityMutation): void {
    const normalizedTarget = typeof target === 'string' ? target : '';
    if (!normalizedTarget || !path.isAbsolute(normalizedTarget)) {
      if (!this.dirty) this.committed = null;
      return;
    }
    if ('canWrite' in op && op.canWrite && !op.canWrite()) {
      if (this.dirty) this.pruneInvalidPending();
      else this.discardDirty();
      return;
    }
    this.pendingOps.push(op);
    this.dirty = true;
    if (this.debounceMs <= 0) {
      this.flush();
      return;
    }
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (!this.dirty || !this.cache || this.cachePath !== normalizedTarget) return;
      this.flush();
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
