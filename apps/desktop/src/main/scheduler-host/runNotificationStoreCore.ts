import { createHash } from 'node:crypto';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { imText } from '../im/shared/imText.js';
import { createLogger } from '../logger.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

export const RUN_NOTIFICATION_NOTES = [
  'A run is claimed as "sending" before its message leaves, so a restart in between never sends it twice.',
  'A claim that never settled is shown as unconfirmed; only the user can tell whether it arrived.',
] as const;

export type RunNotificationChannel = 'feishu' | 'wecom';
const outcomes = ['sending', 'sent', 'NO_OWNER', 'CONNECTION', 'OFF', 'UNKNOWN', 'FAILED'] as const;
export type RunNotificationOutcome = typeof outcomes[number] | `CODE_${number}`;
type RunNotification = Partial<Record<RunNotificationChannel, RunNotificationOutcome>>;
interface Entry { key: string; value: RunNotification }

const maxEntries = 1024;
const channels: readonly RunNotificationChannel[] = ['feishu', 'wecom'];
const isOutcome = (value: unknown): value is RunNotificationOutcome =>
  typeof value === 'string' && ((outcomes as readonly string[]).includes(value) || /^CODE_-?\d{1,12}$/.test(value));
const digest = (id: string) => createHash('sha256').update(id).digest('hex');

const store = createOverrideSettingsFile<{ entries: Entry[] }>({
  filePath: () => ownerScopedUserDataPath('scheduled-run-notifications.json'),
  scopeKey: activeOwnerScopeKey, label: 'scheduled-run-notifications', defaults: { entries: [] },
  maxBytes: 512 * 1024, preserveUnreadableFile: true, logLoadedValue: false, logReadErrorDetails: false,
  log: createLogger('scheduled-run-notifications'),
  normalize(raw) {
    const entries = (raw as { entries?: Entry[] }).entries;
    if (!Array.isArray(entries) || entries.some(entry => !entry || !/^[a-f0-9]{64}$/.test(entry.key)
      || !entry.value || Object.entries(entry.value).some(([channel, outcome]) =>
        !(channels as readonly string[]).includes(channel) || !isOutcome(outcome)))) {
      throw new Error('Invalid run notification ledger');
    }
    return { entries: entries.slice(-maxEntries) };
  },
});

async function write(
  runId: string, channel: RunNotificationChannel, outcome: RunNotificationOutcome, check: () => void, claim: boolean,
): Promise<boolean> {
  const key = digest(runId);
  let written = true;
  await store.commitAtomic(({ value }) => {
    const previous = value.entries.find(entry => entry.key === key)?.value;
    written = !claim || !previous?.[channel];
    if (!written) return { set: {} };
    return { set: { entries: [
      ...value.entries.filter(entry => entry.key !== key).slice(1 - maxEntries),
      { key, value: { ...previous, [channel]: outcome } },
    ] } };
  }, { assertCurrent: check, assertWritable: check });
  return written;
}

export const claimRunNotification = (runId: string, channel: RunNotificationChannel, check: () => void) =>
  write(runId, channel, 'sending', check, true);

export const settleRunNotification = (
  runId: string, channel: RunNotificationChannel, outcome: RunNotificationOutcome, check: () => void,
) => write(runId, channel, outcome, check, false);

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
