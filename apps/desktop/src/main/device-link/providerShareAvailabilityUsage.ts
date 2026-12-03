import { shareAvailabilityRequest } from './providerShareAvailabilityTransport.js';
import {
  classifyStandbySyncFailure,
  expectedErrorsForStandbyProbe,
  isStandbyDisabledConverged,
  isStandbyUsageAbsentConverged,
  markStandbyUsageAbsentConverged,
  standbyUsageImportBackoff,
  standbyUsageReportBackoff,
} from './providerShareAvailabilityBackoff.js';
import fs from 'node:fs';
import { ProviderShareScopeChangedError } from '@cindy/device-link';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { captureProviderManagementScope } from '../provider-group/managementScope.js';
import { createLogger } from '../logger.js';
import type { GuestUsageSample } from '../remote-agent/host/guestUsage.js';
import { isAgentNetProviderShare, isLegacyProviderShareAvailabilityAllowed, providerShareOwnerKey } from './providerShareApi.js';
import { getProviderShareUsageStore, providerUsageLocalDay } from './providerShareUsageStore.js';

const COUNTERS = ['turns', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens', 'sdkCostUsd'] as const;
export interface StandbyUsageTotal {
  id: string; memberId: string; guestDeviceId: string; sessionId: string; generation: string;
  executorDeviceId: string; providerId: string; memberKey?: string; kind: string; day: string; model: string; sequence: number;
  totals: Record<(typeof COUNTERS)[number], number>;
}
type Pending = StandbyUsageTotal & { shareId: string; sent?: number };
const log = createLogger('provider-share-standby-usage');
const filePath = () => ownerScopedUserDataPath('provider-share-standby-usage.json');
const outbox = createOverrideSettingsFile<{ entries: Record<string, Pending> | null }>({
  filePath, scopeKey: activeOwnerScopeKey,
  defaults: () => {
    try { fs.statSync(filePath()); return { entries: null }; }
    catch (error) { return { entries: (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null }; }
  },
  normalize(raw) {
    const entries = (raw as { entries?: Record<string, Pending> })?.entries;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)
      || Object.values(entries).some(row => !row || !Number.isSafeInteger(row.sequence)
        || !row.totals || COUNTERS.some(key => !Number.isFinite(row.totals[key]) || row.totals[key] < 0))) return { entries: null };
    return { entries };
  },
  log, label: 'provider-share-standby-usage', maxBytes: 32 * 1024 * 1024, preserveUnreadableFile: true, logLoadedValue: false,
});
/** Local cumulative totals survive an unavailable owner/server and ambiguous acknowledgements. */
export async function recordStandbyUsage(identity: Pick<Pending, 'shareId' | 'memberId' | 'guestDeviceId' | 'sessionId' | 'generation'>,
  samples: readonly GuestUsageSample[]): Promise<void> {
  const assertCurrent = captureProviderManagementScope();
  const day = providerUsageLocalDay(Date.now());
  await outbox.updateAtomic(({ value }) => {
    assertCurrent();
    if (!value.entries) throw new Error('Standby usage history is unavailable');
    const entries = { ...value.entries };
    const cutoff = providerUsageLocalDay(Date.now() - 400 * 86400_000);
    for (const [key, row] of Object.entries(entries)) if (row.day < cutoff) delete entries[key];
    for (const sample of samples) {
      const key = JSON.stringify([identity.shareId, identity.generation, day, sample.model]);
      const old = entries[key];
      if (!old && Object.keys(entries).length >= 20_000) throw new Error('Standby usage history is full');
      const totals = Object.fromEntries(COUNTERS.map(counter => [counter, (old?.totals[counter] ?? 0) + sample[counter]])) as Pending['totals'];
      entries[key] = { ...identity, day, model: sample.model, totals, sequence: (old?.sequence ?? 0) + 1,
        id: '', kind: '', providerId: '', executorDeviceId: '', sent: old?.sent };
    }
    return { entries };
  });
}
function usageScopePrefix(): string {
  return JSON.stringify([activeOwnerScopeKey(), providerShareOwnerKey(), getClientEndpoint('deviceLinkApiBaseUrl')]);
}
function usageImportKey(shareId: string): string {
  return JSON.stringify([activeOwnerScopeKey(), providerShareOwnerKey(), getClientEndpoint('deviceLinkApiBaseUrl'), shareId]);
}
function usageReportKey(shareId: string, entryKey: string): string {
  return JSON.stringify([activeOwnerScopeKey(), providerShareOwnerKey(), getClientEndpoint('deviceLinkApiBaseUrl'), shareId, entryKey]);
}
/** Rotate past the last scanned key and interleave by shareId so a failing backlog never starves healthy shares. */
const flushCursors = new Map<string, string>();
function selectFlushBatch(entries: Record<string, Pending>, scopePrefix: string, limit: number): Array<[string, Pending]> {
  const all = Object.entries(entries);
  const lastKey = flushCursors.get(scopePrefix);
  let ordered = all;
  if (lastKey) {
    const idx = all.findIndex(([key]) => key === lastKey);
    if (idx >= 0 && idx + 1 < all.length) ordered = [...all.slice(idx + 1), ...all.slice(0, idx + 1)];
  }
  const ready = ordered.filter(
    ([key, row]) => row.sent !== row.sequence
      && !isAgentNetProviderShare(row.shareId)
      && standbyUsageReportBackoff.remaining(usageReportKey(row.shareId, key)) === 0,
  );
  if (ready.length <= 1) return ready.slice(0, limit);
  const byShare = new Map<string, Array<[string, Pending]>>();
  for (const item of ready) {
    const bucket = byShare.get(item[1].shareId) ?? [];
    bucket.push(item);
    byShare.set(item[1].shareId, bucket);
  }
  const batch: Array<[string, Pending]> = [];
  const queues = [...byShare.values()];
  for (let offset = 0; batch.length < limit; offset++) {
    let added = false;
    for (const queue of queues) {
      if (offset < queue.length) {
        batch.push(queue[offset]);
        added = true;
        if (batch.length >= limit) break;
      }
    }
    if (!added) break;
  }
  return batch;
}
let flushing: Promise<void> | undefined;
export function flushStandbyUsage(): Promise<void> {
  if (flushing) return flushing;
  const assertCurrent = captureProviderManagementScope();
  const work = (async () => {
    assertCurrent();
    if (!isLegacyProviderShareAvailabilityAllowed()) return;
    outbox.invalidateIfChanged();
    const entries = outbox.read().entries;
    if (!entries) throw new Error('Standby usage history is unavailable');
    const scopePrefix = usageScopePrefix();
    // Bound one background pass. Cooled-down entries do not starve healthy shares.
    const pending = selectFlushBatch(entries, scopePrefix, 100);
    for (const [key, row] of pending) {
      assertCurrent();
      flushCursors.set(scopePrefix, key);
      if (flushCursors.size > 64) flushCursors.delete(flushCursors.keys().next().value!);
      const backoffKey = usageReportKey(row.shareId, key);
      const priorKind = standbyUsageReportBackoff.kind(backoffKey);
      const probeOptions = priorKind ? { expectedErrors: expectedErrorsForStandbyProbe(priorKind) } : undefined;
      try {
        await shareAvailabilityRequest(row.shareId, 'usage-report', { usage: row }, undefined, probeOptions);
      } catch (error) {
        assertCurrent();
        if (usageReportKey(row.shareId, key) !== backoffKey) throw new ProviderShareScopeChangedError();
        const kind = classifyStandbySyncFailure(error);
        if (!kind) throw error;
        const state = standbyUsageReportBackoff.fail(backoffKey, kind);
        const details = { action: 'usage-report', kind: state.kind, failures: state.failures, backoffMs: state.delayMs, error: String(error) };
        if (state.firstFailure) log.warn('shared standby usage sync unavailable', details);
        else log.debug('shared standby usage sync still unavailable', details);
        continue;
      }
      assertCurrent();
      await outbox.updateAtomic(({ value }) => {
        assertCurrent();
        if (!value.entries) throw new Error('Standby usage history is unavailable');
        const current = value.entries[key];
        return { entries: { ...value.entries, ...(current ? { [key]: { ...current, sent: row.sequence } } : {}) } };
      });
      standbyUsageReportBackoff.success(backoffKey);
    }
  })();
  flushing = work;
  return work.finally(() => { if (flushing === work) flushing = undefined; });
}
export async function importStandbyUsage(shareId: string): Promise<void> {
  const assertCurrent = captureProviderManagementScope();
  if (!isLegacyProviderShareAvailabilityAllowed() || isAgentNetProviderShare(shareId)) return;
  const usage = getProviderShareUsageStore();
  if (!usage) return;
  const key = usageImportKey(shareId);
  if (isStandbyUsageAbsentConverged(key)) return;
  if (standbyUsageImportBackoff.remaining(key) > 0) return;
  const priorKind = standbyUsageImportBackoff.kind(key);
  const probeOptions = priorKind ? { expectedErrors: expectedErrorsForStandbyProbe(priorKind) } : undefined;
  let cursor = '';
  // Pages are bounded server-side. Re-reading is idempotent, including after restart.
  for (;;) {
    let rows: StandbyUsageTotal[];
    try {
      rows = await shareAvailabilityRequest<StandbyUsageTotal[]>(shareId, 'usage-read', { cursor }, undefined, probeOptions);
    } catch (error) {
      assertCurrent();
      if (usageImportKey(shareId) !== key) throw new ProviderShareScopeChangedError();
      const kind = classifyStandbySyncFailure(error);
      if (!kind) throw error;
      if (kind === 'not_found' && cursor === '' && isStandbyDisabledConverged(key)) {
        markStandbyUsageAbsentConverged(key);
        standbyUsageImportBackoff.success(key);
        log.debug('shared standby usage absent while locally disabled', { action: 'usage-read', kind });
        return;
      }
      const state = standbyUsageImportBackoff.fail(key, kind);
      const details = { action: 'usage-read', kind: state.kind, failures: state.failures, backoffMs: state.delayMs, error: String(error) };
      if (state.firstFailure) log.warn('shared standby usage sync unavailable', details);
      else log.debug('shared standby usage sync still unavailable', details);
      return;
    }
    assertCurrent();
    for (const row of rows) await usage.importStandbyTotal(shareId, row);
    assertCurrent();
    if (rows.length < 100) {
      // 仅在全部页面拉取并导入完成后清除退避，避免首页成功重置后续页失败的指数退避。
      standbyUsageImportBackoff.success(key);
      return;
    }
    const next = rows.at(-1)!.id;
    if (next <= cursor) throw new Error('Invalid standby usage cursor');
    cursor = next;
  }
}
