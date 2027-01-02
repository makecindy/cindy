import { createHash } from 'node:crypto';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { imText } from '../im/shared/imText.js';
import { createLogger } from '../logger.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

export const RUN_NOTIFICATION_NOTES = [
  'A run notification is queued as pending before dispatch, then atomically moved to "sending" right before it leaves so holds or restarts before dispatch redeliver once while uncertain sends never resend.',
  'A claim that never settled is shown as unconfirmed; only the user can tell whether it arrived.',
] as const;

export type RunNotificationChannel = 'feishu' | 'wecom';
const outcomes = ['sending', 'sent', 'NO_OWNER', 'CONNECTION', 'OFF', 'UNKNOWN', 'FAILED'] as const;
export type RunNotificationOutcome = typeof outcomes[number] | `CODE_${number}`;
type RunNotification = Partial<Record<RunNotificationChannel, RunNotificationOutcome>>;
interface Entry { key: string; value: RunNotification }
export interface PendingRunNotification { key: string; channel: RunNotificationChannel; markdown: string; sessionId?: string }

const maxEntries = 1024, maxPending = 24, maxPendingBytes = 192 * 1024, maxMarkdownChars = 16_384;
const channels: readonly RunNotificationChannel[] = ['feishu', 'wecom'];
const isOutcome = (value: unknown): value is RunNotificationOutcome =>
  typeof value === 'string' && ((outcomes as readonly string[]).includes(value) || /^CODE_-?\d{1,12}$/.test(value));
const isKey = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isChannel = (value: unknown): value is RunNotificationChannel =>
  typeof value === 'string' && (channels as readonly string[]).includes(value);
const isPending = (v: unknown): v is PendingRunNotification => !!v && typeof v === 'object'
  && isKey((v as PendingRunNotification).key) && isChannel((v as PendingRunNotification).channel)
  && typeof (v as PendingRunNotification).markdown === 'string' && (v as PendingRunNotification).markdown.length <= maxMarkdownChars
  && ((v as PendingRunNotification).sessionId === undefined
    || (typeof (v as PendingRunNotification).sessionId === 'string' && (v as PendingRunNotification).sessionId!.length > 0 && (v as PendingRunNotification).sessionId!.length <= 256));
const digest = (id: string) => createHash('sha256').update(id).digest('hex');

function trimPending(list: readonly PendingRunNotification[]): PendingRunNotification[] {
  const kept: PendingRunNotification[] = [], seen = new Set<string>();
  for (let i = list.length - 1, bytes = 0; i >= 0 && kept.length < maxPending; i--) {
    const { key, channel, markdown, sessionId } = list[i]!;
    const id = `${channel}:${key}`;
    const entry = sessionId ? { key, channel, markdown, sessionId } : { key, channel, markdown };
    const size = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 32;
    if (seen.has(id) || (kept.length > 0 && bytes + size > maxPendingBytes)) continue;
    seen.add(id); bytes += size;
    kept.push(entry);
  }
  return kept.reverse();
}

const store = createOverrideSettingsFile<{ entries: Entry[]; pending?: PendingRunNotification[] }>({
  filePath: () => ownerScopedUserDataPath('scheduled-run-notifications.json'),
  scopeKey: activeOwnerScopeKey, label: 'scheduled-run-notifications', defaults: { entries: [] },
  maxBytes: 512 * 1024, preserveUnreadableFile: true, logLoadedValue: false, logReadErrorDetails: false,
  log: createLogger('scheduled-run-notifications'),
  normalize(raw) {
    const { entries, pending: rawPending } = raw as { entries?: Entry[]; pending?: unknown };
    if (!Array.isArray(entries) || entries.some(entry => !entry || !isKey(entry.key)
      || !entry.value || Object.entries(entry.value).some(([channel, outcome]) => !isChannel(channel) || !isOutcome(outcome)))
      || (rawPending !== undefined && (!Array.isArray(rawPending) || rawPending.some(item => !isPending(item))))) {
      throw new Error('Invalid run notification ledger');
    }
    const pending = rawPending ? trimPending(rawPending as PendingRunNotification[]) : [];
    return pending.length ? { entries: entries.slice(-maxEntries), pending } : { entries: entries.slice(-maxEntries) };
  },
});

export const runNotificationKey = digest;

export async function enqueuePendingRunNotifications(items: readonly PendingRunNotification[], check: () => void): Promise<PendingRunNotification[]> {
  const queued: PendingRunNotification[] = [];
  await store.commitAtomic(({ value }) => {
    const list = [...(value.pending ?? [])];
    let changed = false;
    for (const item of items) {
      if (value.entries.find(entry => entry.key === item.key)?.value[item.channel]) continue;
      queued.push(item);
      if (list.some(existing => existing.key === item.key && existing.channel === item.channel)) continue;
      list.push({ key: item.key, channel: item.channel, markdown: item.markdown.slice(0, maxMarkdownChars), ...(item.sessionId ? { sessionId: item.sessionId } : {}) });
      changed = true;
    }
    return changed ? { set: { pending: trimPending(list) } } : { set: {} };
  }, { assertCurrent: check, assertWritable: check, compactIfOversized: true });
  return queued;
}

async function writeByKey(
  key: string, channel: RunNotificationChannel, outcome: RunNotificationOutcome, check: () => void, claim: boolean,
): Promise<boolean> {
  let written = true;
  await store.commitAtomic(({ value }) => {
    const previous = value.entries.find(entry => entry.key === key)?.value;
    const pending = (value.pending ?? []).filter(item => !(item.key === key && item.channel === channel));
    written = !claim || !previous?.[channel];
    if (!written) return pending.length === (value.pending?.length ?? 0) ? { set: {} } : pending.length ? { set: { pending } } : { clear: ['pending'] };
    const entries = [...value.entries.filter(entry => entry.key !== key).slice(1 - maxEntries), { key, value: { ...previous, [channel]: outcome } }];
    return pending.length ? { set: { entries, pending } } : { set: { entries }, clear: ['pending'] };
  }, { assertCurrent: check, assertWritable: check, compactIfOversized: true });
  return written;
}

export const beginSendRunNotificationByKey = (key: string, channel: RunNotificationChannel, check: () => void) => writeByKey(key, channel, 'sending', check, true);
export const settleRunNotificationByKey = (key: string, channel: RunNotificationChannel, outcome: RunNotificationOutcome, check: () => void) => writeByKey(key, channel, outcome, check, false);
export const claimRunNotification = (runId: string, channel: RunNotificationChannel, check: () => void) => beginSendRunNotificationByKey(digest(runId), channel, check);
export const settleRunNotification = (runId: string, channel: RunNotificationChannel, outcome: RunNotificationOutcome, check: () => void) => settleRunNotificationByKey(digest(runId), channel, outcome, check);

export function listPendingRunNotifications(): PendingRunNotification[] {
  const snapshot = store.inspect();
  if (snapshot.status !== 'ready' || !snapshot.value.pending?.length) return [];
  const entries = new Map(snapshot.value.entries.map(entry => [entry.key, entry.value]));
  return snapshot.value.pending.filter(item => !entries.get(item.key)?.[item.channel]).map(item => ({ ...item }));
}

function summary(value: RunNotification): string[] {
  return channels.flatMap(channel => {
    const outcome = value[channel];
    if (!outcome || outcome === 'sent') return [];
    const label = imText('scheduler.runNotification.' + channel);
    if (outcome === 'sending' || outcome === 'UNKNOWN') return [imText('scheduler.runNotification.unknown', { channel: label })];
    const reason = outcome.startsWith('CODE_')
      ? imText('scheduler.runNotification.code', { code: outcome.slice(5) })
      : imText('scheduler.runNotification.' + outcome);
    return [imText('scheduler.runNotification.failed', { channel: label, reason })];
  });
}

export function readRunNotificationSummaries(): (runId: string) => string {
  const snapshot = store.inspect();
  const entries = new Map(snapshot.status === 'ready' ? snapshot.value.entries.map(entry => [entry.key, entry.value]) : []);
  return runId => [runId, `${runId}:auto-paused`].flatMap(id => {
    const value = entries.get(digest(id));
    return value ? summary(value) : [];
  }).join('\n');
}
