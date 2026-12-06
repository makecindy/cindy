import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import type { Schedule, ScheduleGroupDelivery } from '@cindy/maker-scheduler';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { imText } from '../im/shared/imText.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { schedules } from '../localDb/schema.js';
import { createLogger } from '../logger.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { ChatResponseError } from '../maker-ipc/chatServerErrors.js';

const groupDeliveryReasons = [
  'SILENT',
  'CONFIRM',
  'CONNECTION',
  'GROUP_UNAVAILABLE',
  'NOT_GROUP_MEMBER',
  'ASSISTANT_DISABLED',
  'BOT_UNAVAILABLE',
  'RATE_LIMITED',
  'UNKNOWN',
  'FAILED',
] as const;
const knownGroupReasons = new Set<string>(groupDeliveryReasons);
export type GroupDeliveryReason = (typeof groupDeliveryReasons)[number];

function isGroupReason(value: unknown): value is GroupDeliveryReason {
  return typeof value === 'string' && knownGroupReasons.has(value);
}

function groupReasonText(reason: string): string {
  if (!isGroupReason(reason)) return imText('scheduler.groupDelivery.FAILED');
  return imText('scheduler.groupDelivery.' + reason);
}

export interface GroupRunDelivery {
  text?: 'sent' | GroupDeliveryReason;
}

export interface CanonicalGroupDeliveryRoute {
  groupId: string;
  threadRootId: string | null;
  sender: 'assistant' | 'bot';
  botId: string | null;
}

export function groupDeliveryReasonOf(err: unknown): GroupDeliveryReason {
  const code = err instanceof Error ? err.message : '';
  if (isGroupReason(code)) return code;
  if (err instanceof ChatResponseError) {
    if (err.status === 429) return 'RATE_LIMITED';
    if (err.status === 403 || err.status === 404) return 'GROUP_UNAVAILABLE';
    if (err.status >= 500 || err.status === 408) return 'UNKNOWN';
    return 'FAILED';
  }
  if (err instanceof TypeError || (err instanceof Error && ['AbortError', 'TimeoutError'].includes(err.name))) {
    return 'UNKNOWN';
  }
  if (['GROUP_ACCOUNT_CHANGED', 'GROUP_ROUTE_CHANGED', 'GROUP_SCHEDULE_NEEDS_CONFIRMATION'].includes(code)) {
    return 'CONFIRM';
  }
  if (['CHAT_UNAVAILABLE', 'OWNER_CHANGED'].includes(code)) return 'CONNECTION';
  if (!/^[A-Z_]+$/.test(code)) return 'UNKNOWN';
  return 'FAILED';
}

export function groupDeliverySummary(result: GroupRunDelivery): string {
  const outcome = result.text;
  if (!outcome) return '';
  if (outcome === 'SILENT') return groupReasonText(outcome);
  if (outcome === 'sent' || outcome === 'UNKNOWN') {
    return imText('scheduler.groupDelivery.' + (outcome === 'sent' ? 'sent' : 'unknown'));
  }
  return imText('scheduler.groupDelivery.failed', { reason: groupReasonText(outcome) });
}

const digest = (input: string) => createHash('sha256').update(input).digest('hex');

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  return value && typeof value === 'object'
    ? Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => [k, canonical(v)]),
      )
    : value;
}

function stripDisplayOnlyGroupFields(gd: ScheduleGroupDelivery | undefined): Omit<ScheduleGroupDelivery, 'groupName'> | undefined {
  if (!gd) return undefined;
  const { groupName: _ignored, ...rest } = gd;
  return rest;
}

/** Same delivery target, ignoring display-only fields such as the group name. */
export function sameGroupDelivery(a: ScheduleGroupDelivery | undefined, b: ScheduleGroupDelivery | undefined): boolean {
  return JSON.stringify(canonical(stripDisplayOnlyGroupFields(a) ?? null))
    === JSON.stringify(canonical(stripDisplayOnlyGroupFields(b) ?? null));
}

export function groupDeliveryFingerprint(schedule: Schedule, route: CanonicalGroupDeliveryRoute): string {
  const { lastFiredAt, lastFinishedAt, nextFireAt, updatedAt, scheduleRevision, status, groupDelivery, ...definition } =
    schedule;
  return digest(
    JSON.stringify(
      canonical([
        { ...definition, ...(groupDelivery ? { groupDelivery: stripDisplayOnlyGroupFields(groupDelivery) } : {}) },
        route,
      ]),
    ),
  );
}

interface Entry<T> {
  key: string;
  value: T;
}

function ledger<T>(name: string, cap: number, valid: (value: unknown) => boolean) {
  return createOverrideSettingsFile<{ entries: Entry<T>[] }>({
    filePath: () => ownerScopedUserDataPath('scheduled-cindy-group-' + name + '.json'),
    scopeKey: activeOwnerScopeKey,
    label: 'scheduled-cindy-group-' + name,
    defaults: { entries: [] },
    maxBytes: 512 * 1024,
    preserveUnreadableFile: true,
    logLoadedValue: false,
    logReadErrorDetails: false,
    log: createLogger('scheduled-cindy-group-delivery'),
    normalize(raw) {
      const stored = (raw as { entries?: Entry<T>[] }).entries;
      const entries =
        name === 'runs' && Array.isArray(stored) && stored.length > cap ? stored.slice(-cap) : stored;
      if (
        !Array.isArray(entries) ||
        entries.length > cap ||
        entries.some(e => !e || !/^[a-f0-9]{64}$/.test(e.key) || !valid(e.value))
      ) {
        throw new Error('Invalid delivery ledger');
      }
      return { entries };
    },
  });
}

export interface GroupScheduleGrant {
  fingerprint: string;
  generation: string;
  routeKey?: string;
}

const grants = ledger<GroupScheduleGrant>(
  'grants',
  1024,
  v =>
    !!v &&
    typeof v === 'object' &&
    typeof (v as GroupScheduleGrant).fingerprint === 'string' &&
    typeof (v as GroupScheduleGrant).generation === 'string' &&
    ((v as GroupScheduleGrant).routeKey === undefined || typeof (v as GroupScheduleGrant).routeKey === 'string'),
);

const runs = ledger<GroupRunDelivery>('runs', 1024, v => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as GroupRunDelivery;
  return r.text === undefined || r.text === 'sent' || isGroupReason(r.text);
});

let cachedGrants: { identity: string; entries: Map<string, GroupScheduleGrant> } | null = null;

export function inspectGroupScheduleGrant(id: string): { readable: boolean; grant?: GroupScheduleGrant } {
  try {
    const filePath = ownerScopedUserDataPath('scheduled-cindy-group-grants.json');
    let stat;
    try {
      stat = lstatSync(filePath, { bigint: true });
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? { readable: true } : { readable: false };
    }
    if (!stat.isFile()) return { readable: true };
    const identity = JSON.stringify([
      filePath,
      activeOwnerScopeKey(),
      String(stat.ino),
      String(stat.ctimeNs),
      String(stat.mtimeNs),
      String(stat.size),
    ]);
    if (cachedGrants?.identity !== identity) {
      const snapshot = grants.inspect();
      if (snapshot.status !== 'ready') return { readable: false };
      cachedGrants = {
        identity,
        entries: new Map(snapshot.value.entries.map(entry => [entry.key, entry.value])),
      };
    }
    return { readable: true, grant: cachedGrants.entries.get(digest(id)) };
  } catch {
    return { readable: false };
  }
}

export function readGroupScheduleGrant(id: string): GroupScheduleGrant | undefined {
  const lookup = inspectGroupScheduleGrant(id);
  return lookup.readable ? lookup.grant : undefined;
}

export function groupGrantRouteDigest(route: CanonicalGroupDeliveryRoute): string {
  return digest(JSON.stringify(canonical(route)));
}

export function groupGrantForSchedule(schedule: Schedule, route?: CanonicalGroupDeliveryRoute): GroupScheduleGrant | undefined {
  const grant = readGroupScheduleGrant(schedule.id);
  if (!grant) return undefined;
  if (grant.routeKey && route && grant.routeKey !== groupGrantRouteDigest(route)) return undefined;
  return grant;
}

export async function writeGroupScheduleGrant(
  id: string,
  fingerprint: string | null,
  check: () => void,
  route?: CanonicalGroupDeliveryRoute,
  options?: { assertWritable?: () => void },
): Promise<void> {
  const key = digest(id);
  let obsolete: Set<string> | undefined;
  const before = grants.inspect();
  if (fingerprint && before.status === 'ready' && before.value.entries.length > 0) {
    const db = getCurrentDbClientSnapshot()?.client.drizzle;
    if (!db) throw new Error('GROUP_ACCOUNT_CHANGED');
    const live = new Set((await db.select({ id: schedules.id }).from(schedules)).map(row => digest(row.id)));
    obsolete = new Set(before.value.entries.filter(e => !live.has(e.key)).map(e => e.value.generation));
    check();
  }
  await grants.commitAtomic(
    ({ value }) => {
      const entries = value.entries
        .filter(e => e.key !== key && !obsolete?.has(e.value.generation))
        .slice(fingerprint ? -1023 : -1024);
      if (fingerprint) {
        entries.push({
          key,
          value: {
            fingerprint,
            generation: randomUUID(),
            ...(route ? { routeKey: groupGrantRouteDigest(route) } : {}),
          },
        });
      }
      return { set: { entries } };
    },
    { assertCurrent: check, assertWritable: options?.assertWritable },
  );
  cachedGrants = null;
}

/** Transfer the same grant only if it has not been changed or revoked. */
export async function advanceGroupGrantFingerprint(
  id: string,
  expected: GroupScheduleGrant,
  fingerprint: string,
  check: () => void,
): Promise<boolean> {
  const key = digest(id);
  let applied = false;
  await grants.commitAtomic(({ value }) => {
    const current = value.entries.find(entry => entry.key === key)?.value;
    applied = current?.generation === expected.generation && current.fingerprint === expected.fingerprint;
    return applied
      ? { set: { entries: value.entries.map(entry => entry.key === key
        ? { ...entry, value: { ...entry.value, fingerprint } } : entry) } }
      : {};
  }, { assertCurrent: check, assertWritable: check });
  cachedGrants = null;
  return applied;
}

export interface OrphanGroupGrantSweep {
  pruned: number;
  settled: boolean;
}

export async function pruneOrphanGroupScheduleGrants(check: () => void, limit = 16): Promise<OrphanGroupGrantSweep> {
  const before = grants.inspect();
  if (before.status !== 'ready') return { pruned: 0, settled: false };
  if (before.value.entries.length === 0) return { pruned: 0, settled: true };
  check();
  const owner = getCurrentDbClientSnapshot();
  const db = owner?.client.drizzle;
  if (!db) return { pruned: 0, settled: false };
  const live = new Set((await db.select({ id: schedules.id }).from(schedules)).map(row => digest(row.id)));
  if (owner !== getCurrentDbClientSnapshot()) throw new Error('GROUP_ACCOUNT_CHANGED');
  const stale = new Set(
    before.value.entries
      .filter(entry => !live.has(entry.key))
      .slice(0, limit)
      .map(entry => entry.value.generation),
  );
  if (stale.size === 0) return { pruned: 0, settled: true };
  check();
  await grants.commitAtomic(
    ({ value }) => ({
      set: { entries: value.entries.filter(entry => !stale.has(entry.value.generation)) },
    }),
    { assertCurrent: check, assertWritable: check },
  );
  cachedGrants = null;
  return { pruned: stale.size, settled: stale.size < limit };
}

export async function saveGroupRunDelivery(id: string, result: GroupRunDelivery, check: () => void): Promise<void> {
  const key = digest(id);
  await runs.commitAtomic(
    ({ value }) => ({
      set: {
        entries: [...value.entries.filter(e => e.key !== key).slice(-1023), { key, value: result }],
      },
    }),
    { assertCurrent: check },
  );
}

export function readGroupRunDeliveries(): (id: string) => GroupRunDelivery | undefined {
  const snapshot = runs.inspect();
  const entries = new Map(snapshot.status === 'ready' ? snapshot.value.entries.map(e => [e.key, e.value]) : []);
  return (id: string) => entries.get(digest(id));
}
