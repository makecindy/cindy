import { imText } from '../im/shared/imText.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Schedule } from '@cindy/maker-scheduler';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { createLogger } from '../logger.js';
import type { CardRoute } from '../im/feishu/taskCards.js';

const deliveryReasons = [
  'CONFIRM', 'UNSUPPORTED', 'CARD_SCHEDULE_UNSUPPORTED', 'INVALID_ARGS', 'BINDING_MISMATCH', 'BOUND_SCOPE_UNAVAILABLE',
  'NOT_CHAT_MEMBER', 'RATE_LIMITED', 'IDEMPOTENCY_CONFLICT', 'CARD_UNAVAILABLE', 'CARD_PERMISSION_MISSING_STORE_APP',
  'CARD_PERMISSION_MISSING_ORG_APP', 'CARD_PERMISSION_MISSING_PERSONAL_APP', 'UNKNOWN', 'FAILED', 'CONNECTION',
] as const;
const knownReasons = new Set<string>(deliveryReasons);
export type DeliveryReason = typeof deliveryReasons[number] | `FEISHU_${number}`;
function isReason(value: unknown): value is DeliveryReason {
  return typeof value === 'string' && (knownReasons.has(value) || /^FEISHU_\d{1,12}$/.test(value));
}
function reasonText(reason: DeliveryReason) {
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
  if (err instanceof Error && err.name === 'FeishuApiError') {
    const apiCode = (err as Error & { code?: number }).code;
    return typeof apiCode === 'number' && Number.isSafeInteger(apiCode) ? `FEISHU_${apiCode}` : 'UNKNOWN';
  }
  if (err instanceof TypeError || (err instanceof Error && ['AbortError', 'TimeoutError'].includes(err.name))) return 'UNKNOWN';
  if (!/^[A-Z_]+$/.test(code)) return 'UNKNOWN';
  if (['CARD_SEND_UNKNOWN', 'OUTCOME_UNKNOWN', 'CARD_DELIVERY_UNKNOWN'].includes(code)) return 'UNKNOWN';
  if (['CARD_CONNECTION_UNAVAILABLE', 'CARD_UNSUPPORTED'].includes(code)) return 'CONNECTION';
  if (['CARD_ROUTE_CHANGED', 'CARD_ACCOUNT_CHANGED', 'CARD_SCHEDULE_NEEDS_CONFIRMATION'].includes(code)) return 'CONFIRM';
  return 'FAILED';
}
export function deliverySummary(result: RunDelivery) {
  return (['text', 'card'] as const).flatMap(kind => {
    const outcome = result[kind];
    if (!outcome) return [];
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
export function deliveryFingerprint(schedule: Schedule, route: CardRoute, bindingGeneration?: number) {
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
      const entries = (raw as { entries?: Entry<T>[] }).entries;
      if (!Array.isArray(entries) || entries.length > cap || entries.some(e => !e || !/^[a-f0-9]{64}$/.test(e.key) || !valid(e.value)))
        throw new Error('Invalid delivery ledger');
      return { entries };
    },
  });
}
type Grant = { fingerprint: string; generation: string };
const grants = ledger<Grant>('grants', 1024, value => {
  const g = value as Grant | null;
  return !!g && /^[0-9a-f]{64}$/.test(g.fingerprint) && /^[0-9a-f-]{36}$/.test(g.generation);
});
const runs = ledger<RunDelivery>('runs', 1024, value => !!value && typeof value === 'object' &&
  Object.entries(value).every(([key, v]) => {
    if (key === 'pending') return v && /^[a-f0-9]{64}$/.test(v.operationId) &&
      typeof v.requestId === 'string' && v.requestId.length <= 256;
    return (key === 'text' || key === 'card') && (v === 'sent' || isReason(v));
  }));
export function readScheduleGrant(id: string) {
  const snapshot = grants.inspect();
  return snapshot.status === 'ready' ? snapshot.value.entries.find(e => e.key === digest(id))?.value : undefined;
}
export async function writeScheduleGrant(id: string, fingerprint: string | null, check: () => void) {
  const key = digest(id);
  await grants.commitAtomic(({ value }) => {
    const entries = value.entries.filter(e => e.key !== key);
    if (fingerprint) entries.push({ key, value: { fingerprint, generation: randomUUID() } });
    return { set: { entries } };
  }, { assertCurrent: check });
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
