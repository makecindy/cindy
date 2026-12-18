import { lstatSync } from 'node:fs';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { schedules } from '../localDb/schema.js';
import { imText } from '../im/shared/imText.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Schedule } from '@cindy/maker-scheduler';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { createLogger } from '../logger.js';
import type { CardRoute } from '../im/feishu/taskCards.js';

const deliveryReasons = [
  'SILENT', 'CONFIRM', 'UNSUPPORTED', 'CARD_SCHEDULE_UNSUPPORTED', 'INVALID_ARGS', 'BINDING_MISMATCH', 'BOUND_SCOPE_UNAVAILABLE',
  'NOT_CHAT_MEMBER', 'RATE_LIMITED', 'IDEMPOTENCY_CONFLICT', 'CARD_UNAVAILABLE', 'CARD_PERMISSION_MISSING_STORE_APP',
  'CARD_PERMISSION_MISSING_ORG_APP', 'CARD_PERMISSION_MISSING_PERSONAL_APP',
  'CARD_GROUP_PERMISSION_MISSING_ORG_APP', 'CARD_GROUP_PERMISSION_MISSING_STORE_APP', 'UNKNOWN', 'FAILED', 'CONNECTION',
] as const;
const knownReasons = new Set<string>(deliveryReasons);
export type DeliveryReason = typeof deliveryReasons[number] | `FEISHU_${number}`;
function isReason(value: unknown): value is DeliveryReason {
  return typeof value === 'string' && (knownReasons.has(value) || /^FEISHU_\d{1,12}$/.test(value));
}
function reasonText(reason: string) {
  if (!isReason(reason)) return imText('scheduler.feishuDelivery.FAILED');
  if (reason === 'CARD_GROUP_PERMISSION_MISSING_ORG_APP' || reason === 'CARD_GROUP_PERMISSION_MISSING_STORE_APP') {
    return imText('scheduler.feishuDelivery.api', { code: '99991672' });
  }
  if (reason.startsWith('FEISHU_')) return imText('scheduler.feishuDelivery.api', { code: reason.slice(7) });
  return imText('scheduler.feishuDelivery.' + (reason === 'CARD_SCHEDULE_UNSUPPORTED' ? 'UNSUPPORTED' : reason));
}
export interface RunDelivery {
  text?: 'sent' | DeliveryReason;
  card?: 'sent' | DeliveryReason;
  pending?: { operationId: string; requestId: string };
}
export function reasonOf(err: unknown): DeliveryReason {
  const code = err instanceof Error ? err.message : '';
  if (isReason(code)) return code;
  if (code === 'CARD_SCHEDULE_TOPIC_UNAVAILABLE') return 'BOUND_SCOPE_UNAVAILABLE';
  if (err instanceof Error && err.name === 'FeishuApiError') {
    const apiCode = (err as Error & { code?: number }).code;
    return typeof apiCode === 'number' && Number.isSafeInteger(apiCode) ? `FEISHU_${apiCode}` : 'UNKNOWN';
  }
  if (err instanceof TypeError || (err instanceof Error && ['AbortError', 'TimeoutError'].includes(err.name))) return 'UNKNOWN';
  if (!/^[A-Z_]+$/.test(code)) return 'UNKNOWN';
  if (['CARD_SEND_UNKNOWN', 'OUTCOME_UNKNOWN', 'CARD_DELIVERY_UNKNOWN', 'DELIVERY_UNKNOWN', 'PARTIAL_DELIVERY'].includes(code)) return 'UNKNOWN';
  if (['CARD_CONNECTION_UNAVAILABLE', 'CARD_UNSUPPORTED', 'BOT_NOT_CONNECTED', 'HOOK_NOT_CONNECTED'].includes(code)) return 'CONNECTION';
  if (['CARD_ROUTE_CHANGED', 'CARD_ACCOUNT_CHANGED', 'CARD_SCHEDULE_NEEDS_CONFIRMATION'].includes(code)) return 'CONFIRM';
  return 'FAILED';
}
export function deliverySummary(result: RunDelivery) {
  return (['text', 'card'] as const).flatMap(kind => {
    const outcome = result[kind];
    if (!outcome) return [];
    if (outcome === 'SILENT') return [reasonText(outcome)];
    const label = imText('scheduler.feishuDelivery.' + kind);
    if (outcome === 'sent' || outcome === 'UNKNOWN')
      return [imText('scheduler.feishuDelivery.' + (outcome === 'sent' ? 'sent' : 'unknown'), { kind: label })];
    return [imText('scheduler.feishuDelivery.failed', { kind: label, reason: reasonText(outcome) })];
  }).join('\n');
}
const digest = (input: string) => createHash('sha256').update(input).digest('hex');
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  return value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => [k, canonical(v)]))
    : value;
}
export function deliveryFingerprint(schedule: Schedule, route: CardRoute | string, bindingGeneration?: number) {
  const { lastFiredAt, lastFinishedAt, nextFireAt, updatedAt, scheduleRevision, status, ...definition } = schedule;
  return digest(JSON.stringify(canonical([definition, route, bindingGeneration])));
}
interface Entry<T> { key: string; value: T }
function ledger<T>(name: string, cap: number, valid: (value: unknown) => boolean) {
  return createOverrideSettingsFile<{ entries: Entry<T>[] }>({
    filePath: () => ownerScopedUserDataPath('scheduled-feishu-' + name + '.json'),
    scopeKey: activeOwnerScopeKey, label: 'scheduled-feishu-' + name, defaults: { entries: [] },
    maxBytes: 512 * 1024, preserveUnreadableFile: true, logLoadedValue: false, logReadErrorDetails: false,
    log: createLogger('scheduled-feishu-delivery'),
    normalize(raw) {
      const stored = (raw as { entries?: Entry<T>[] }).entries;
      const entries = name === 'runs' && Array.isArray(stored) && stored.length > cap ? stored.slice(-cap) : stored;
      if (!Array.isArray(entries) || entries.length > cap || entries.some(e => !e || !/^[a-f0-9]{64}$/.test(e.key) || !valid(e.value)))
        throw new Error('Invalid delivery ledger');
      return { entries };
    },
  });
}
type Grant = { fingerprint: string; generation: string; target?: string; groupTarget?: string; groupName?: string };
const grants = ledger<Grant>('grants', 1024, value => {
  const g = value as Grant | null;
  return !!g && (g.target === undefined || /^[0-9a-f]{64}$/.test(g.target)) && /^[0-9a-f]{64}$/.test(g.fingerprint)
    && (g.groupTarget === undefined || typeof g.groupTarget === 'string' && g.groupTarget.length <= 512)
    && (g.groupName === undefined || typeof g.groupName === 'string' && g.groupName.length <= 256) && /^[0-9a-f-]{36}$/.test(g.generation);
});
const runs = ledger<RunDelivery>('runs', 1024, value => !!value && typeof value === 'object' &&
  Object.entries(value).every(([key, v]) => {
    if (key === 'pending') return v && /^[a-f0-9]{64}$/.test(v.operationId) &&
      typeof v.requestId === 'string' && v.requestId.length <= 256;
    return (key === 'text' || key === 'card') && (v === 'sent' || typeof v === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(v));
  }));
let cachedGrants: { identity: string; entries: Map<string, Grant> } | undefined;
export type ScheduleGrantLookup = { readable: true; grant?: Grant } | { readable: false };

export function inspectScheduleGrant(id: string): ScheduleGrantLookup {
  try {
    const path = ownerScopedUserDataPath('scheduled-feishu-grants.json');
    let stat;
    try {
      stat = lstatSync(path, { bigint: true });
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? { readable: true } : { readable: false };
    }
    if (!stat.isFile()) return { readable: true };
    const identity = JSON.stringify([path, activeOwnerScopeKey(), String(stat.ino), String(stat.ctimeNs), String(stat.mtimeNs), String(stat.size)]);
    if (cachedGrants?.identity !== identity) {
      const snapshot = grants.inspect();
      if (snapshot.status !== 'ready') return { readable: false };
      cachedGrants = { identity, entries: new Map(snapshot.value.entries.map(entry => [entry.key, entry.value])) };
    }
    return { readable: true, grant: cachedGrants.entries.get(digest(id)) };
  } catch {
    return { readable: false };
  }
}

export function readScheduleGrant(id: string) {
  const lookup = inspectScheduleGrant(id);
  return lookup.readable ? lookup.grant : undefined;
}
export function grantForTarget(schedule: Schedule) {
  const grant = readScheduleGrant(schedule.id);
  return grant && !grant.groupTarget && (!grant.target || schedule.targetSessionId && grant.target === digest(schedule.targetSessionId)) ? grant : undefined;
}
export async function advanceFeishuGroupGrantFingerprint(
  id: string,
  expected: Pick<Grant, 'generation' | 'fingerprint'>,
  fingerprint: string,
  check: () => void,
): Promise<boolean> {
  const key = digest(id);
  let applied = false;
  await grants.commitAtomic(({ value }) => {
    const current = value.entries.find(entry => entry.key === key)?.value;
    applied = Boolean(current?.groupTarget && current.generation === expected.generation && current.fingerprint === expected.fingerprint);
    if (!applied) return {};
    return { set: { entries: value.entries.map(entry => entry.key === key
      ? { ...entry, value: { ...entry.value, fingerprint } } : entry) } };
  }, { assertCurrent: check, assertWritable: check });
  cachedGrants = undefined;
  return applied;
}

export async function writeScheduleGrant(
  id: string,
  fingerprint: string | null,
  check: () => void,
  targetSessionId?: string,
  options?: { assertWritable?: () => void; group?: { target: string; name: string } },
) {
  const key = digest(id);
  let obsolete: Set<string> | undefined;
  const before = grants.inspect();
  if (fingerprint && before.status === 'ready' && before.value.entries.length > 0) {
    const db = getCurrentDbClientSnapshot()?.client.drizzle;
    if (!db) throw new Error('CARD_ACCOUNT_CHANGED');
    const live = new Set((await db.select({ id: schedules.id }).from(schedules)).map(row => digest(row.id)));
    obsolete = new Set(before.value.entries.filter(e => !live.has(e.key)).map(e => e.value.generation));
    check();
  }
  await grants.commitAtomic(({ value }) => {
    const entries = value.entries.filter(e => e.key !== key && !obsolete?.has(e.value.generation)).slice(fingerprint ? -1023 : -1024);
    if (fingerprint) entries.push({ key, value: { fingerprint, generation: randomUUID(), ...(targetSessionId && { target: digest(targetSessionId) }),
      ...(options?.group && { groupTarget: options.group.target, groupName: options.group.name }) } });
    return { set: { entries } };
  }, { assertCurrent: check, assertWritable: options?.assertWritable });
}

export async function retargetScheduleGrants(
  previousSessionId: string,
  nextSessionId: string,
  scheduleIds: readonly string[],
  options?: { assertCurrent?: () => void; assertWritable?: () => void },
): Promise<number> {
  if (!previousSessionId || !nextSessionId || previousSessionId === nextSessionId || scheduleIds.length === 0) return 0;
  const targetKeys = new Set(scheduleIds.map(id => digest(id)));
  const previousDigest = digest(previousSessionId);
  const nextDigest = digest(nextSessionId);
  const before = grants.inspect();
  if (before.status !== 'ready' || !before.value.entries.some(e => targetKeys.has(e.key) && e.value.target === previousDigest)) {
    return 0;
  }
  let updated = 0;
  await grants.commitAtomic(({ value }) => {
    updated = 0;
    const entries = value.entries.map(entry => {
      if (!targetKeys.has(entry.key) || entry.value.target !== previousDigest) return entry;
      updated += 1;
      return { key: entry.key, value: { ...entry.value, target: nextDigest } };
    });
    return updated > 0 ? { set: { entries } } : {};
  }, { assertCurrent: options?.assertCurrent, assertWritable: options?.assertWritable });
  return updated;
}

export interface OrphanGrantSweep {
  pruned: number;
  settled: boolean;
}

export async function pruneOrphanScheduleGrants(check: () => void, limit = 16): Promise<OrphanGrantSweep> {
  const before = grants.inspect();
  if (before.status !== 'ready') return { pruned: 0, settled: false };
  if (before.value.entries.length === 0) return { pruned: 0, settled: true };
  check();
  const owner = getCurrentDbClientSnapshot();
  const db = owner?.client.drizzle;
  if (!db) return { pruned: 0, settled: false };
  const live = new Set((await db.select({ id: schedules.id }).from(schedules)).map(row => digest(row.id)));
  if (owner !== getCurrentDbClientSnapshot()) throw new Error('CARD_ACCOUNT_CHANGED');
  const stale = new Set(before.value.entries
    .filter(entry => !live.has(entry.key))
    .slice(0, limit)
    .map(entry => entry.value.generation));
  if (stale.size === 0) return { pruned: 0, settled: true };
  check();
  await grants.commitAtomic(({ value }) => ({
    set: { entries: value.entries.filter(entry => !stale.has(entry.value.generation)) },
  }), { assertCurrent: check, assertWritable: check });
  return { pruned: stale.size, settled: stale.size < limit };
}
export async function saveRunDelivery(id: string, result: RunDelivery, check: () => void) {
  const key = digest(id);
  await runs.commitAtomic(({ value }) => ({ set: { entries: [
    ...value.entries.filter(e => e.key !== key).slice(-1023), { key, value: result },
  ] } }), { assertCurrent: check });
}
export function readRunDeliveries() {
  const snapshot = runs.inspect();
  const entries = new Map(snapshot.status === 'ready' ? snapshot.value.entries.map(e => [e.key, e.value]) : []);
  return (id: string) => entries.get(digest(id));
}
