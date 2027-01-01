import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { providerYears } from './recapProviderYears.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { providerShareUsageRangeStart, providerShareUsageWindowStart, providerUsageLocalDay as localDay } from './providerUsageDates.js';
import { writeAtomicJsonFile } from '../remote-agent/host/atomicJsonFile.js';
import { renameSyncWithRetry } from '../utils/atomicWriteFile.js';
import type { GuestUsageSample } from '../remote-agent/host/guestUsage.js';
import type { ProviderShareUsageRange } from '../../shared/providerShare.js';

const FILE_NAME = 'provider-usage-by-party.json';
const FILE_VERSION = 1;
const RETAIN_DAYS = 400;
const MAX_ROWS = 20_000;
const FLUSH_DELAY_MS = 1_000;
const REPORT_DAY_CUSHION = 2;
const REPORT_SOURCE_DAY_CUSHION = REPORT_DAY_CUSHION + 2;

export type ProviderUsageParty =
  | { kind: 'local' }
  | { kind: 'device'; deviceId: string }
  | { kind: 'relay'; deviceId: string }
  | { kind: 'group'; deviceId: string };

type PartyKind = ProviderUsageParty['kind'] | 'reported';

const PARTY_KINDS: readonly PartyKind[] = ['local', 'device', 'relay', 'group', 'reported'];

export interface ProviderGroupUsageReportRow {
  day: string;
  providerId: string;
  memberKey: string;
  kind: string;
  model: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  sdkCostUsd: number;
  lastAt: number;
}

interface PartyUsageRow {
  day: string;
  providerId: string;
  party: PartyKind;
  deviceId: string | null;
  memberKey: string | null;
  kind: string;
  model: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  sdkCostUsd: number;
  lastAt: number;
}

export interface ProviderPartyUsage {
  deviceId: string | null;
  lastUsedAt: number;
  models: Array<Omit<PartyUsageRow, 'day' | 'providerId' | 'party' | 'deviceId' | 'lastAt'>>;
}

export interface ProviderPartyUsageQuery {
  local: ProviderPartyUsage | null;
  devices: ProviderPartyUsage[];
  relays: ProviderPartyUsage[];
}

export interface ProviderPartyDailyUsage {
  lastUsedAt: number | null;
  days: Array<ProviderPartyUsage['models'][number] & { day: string }>;
}

export interface ProviderPartyUsageHistory {
  self: ProviderPartyDailyUsage;
  relays: Array<ProviderPartyDailyUsage & { deviceId: string }>;
}

function shiftDay(day: string, delta: number): string {
  return localDay(new Date(`${day}T12:00:00`).getTime() + delta * 86_400_000);
}

function parseRow(value: unknown): PartyUsageRow | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const numbers = ['turns', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens', 'sdkCostUsd', 'lastAt'];
  const valid = typeof row.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.day)
    && typeof row.providerId === 'string' && row.providerId.length > 0
    && (row.deviceId === null || (typeof row.deviceId === 'string' && row.deviceId.length > 0))
    && (row.memberKey === undefined || row.memberKey === null || (typeof row.memberKey === 'string' && row.memberKey.length > 0))
    && typeof row.kind === 'string' && typeof row.model === 'string'
    && numbers.every((key) => typeof row[key] === 'number' && Number.isFinite(row[key] as number) && (row[key] as number) >= 0);
  if (!valid) return null;
  const party = row.party === undefined ? (row.deviceId === null ? 'local' : 'device') : row.party;
  if (!PARTY_KINDS.includes(party as PartyKind) || (party === 'local') !== (row.deviceId === null)) return null;
  return {
    ...(row as unknown as PartyUsageRow),
    party: party as PartyKind,
    memberKey: (row.memberKey as string | null | undefined) ?? null,
  };
}

const partyUsageRecordedListeners = new Set<(providerId: string) => void>();

export function onProviderPartyUsageRecorded(listener: (providerId: string) => void): () => void {
  partyUsageRecordedListeners.add(listener);
  return () => { partyUsageRecordedListeners.delete(listener); };
}

export interface ProviderPartyUsageStoreOptions {
  now?: () => number;
  transactionCheck?: () => void;
}

export function createProviderPartyUsageStore(filePath: string, options: ProviderPartyUsageStoreOptions = {}) {
  const now = options.now ?? Date.now;
  let rows: Map<string, PartyUsageRow> | null = null;
  let recap: { day: string; years: ReturnType<typeof providerYears> } | undefined;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let writing: Promise<void> = Promise.resolve();
  let dirty = false;
  let damaged = false;

  const keyOf = (row: Pick<PartyUsageRow, 'day' | 'providerId' | 'party' | 'deviceId' | 'memberKey' | 'kind' | 'model'>) =>
    JSON.stringify([row.day, row.providerId, row.party, row.deviceId, row.memberKey, row.kind, row.model]);

  function load(): Map<string, PartyUsageRow> {
    if (rows) return rows;
    rows = new Map();
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { version?: unknown; rows?: unknown };
      if (parsed.version === FILE_VERSION && Array.isArray(parsed.rows)) {
        for (const raw of parsed.rows) {
          const row = parseRow(raw);
          if (row) rows.set(keyOf(row), row);
        }
      } else damaged = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      damaged = !code;
      if (options.transactionCheck && code && code !== 'ENOENT') {
        rows = null;
        throw error;
      }
    }
    return rows;
  }

  function prune(map: Map<string, PartyUsageRow>): void {
    recap = undefined;
    const cutoff = localDay(now() - RETAIN_DAYS * 86_400_000);
    for (const [key, row] of map) if (row.day < cutoff) map.delete(key);
    if (map.size <= MAX_ROWS) return;
    const oldest = [...map.entries()].sort((a, b) => a[1].lastAt - b[1].lastAt);
    for (const [key] of oldest.slice(0, map.size - MAX_ROWS)) map.delete(key);
  }

  async function writeNow(): Promise<void> {
    const map = load();
    prune(map);
    const body = JSON.stringify({ version: FILE_VERSION, rows: [...map.values()] });
    if (options.transactionCheck) {
      if (damaged && fs.existsSync(filePath)) {
        renameSyncWithRetry(filePath, `${filePath}.damaged`, true, options.transactionCheck);
        createLogger('provider-party-usage').warn('the provider usage file was damaged; it was set aside and counting starts over');
      }
      damaged = false;
      await writeAtomicJsonFile(filePath, body, { mode: 0o600, assertWritable: options.transactionCheck });
      return;
    }
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    try {
      await fsp.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
      await fsp.rename(tmp, filePath);
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  function scheduleFlush(): void {
    recap = undefined;
    if (options.transactionCheck) {
      dirty = true;
      return;
    }
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      writing = writing.then(writeNow).catch(() => undefined);
    }, FLUSH_DELAY_MS);
    (timer as { unref?: () => void }).unref?.();
  }

  return {
    record(
      party: ProviderUsageParty,
      usage: { kind: string; providerId: string; memberKey: string; samples: readonly GuestUsageSample[] },
    ): string | null {
      if (!usage.providerId || !usage.memberKey || usage.samples.length === 0) return null;
      const deviceId = party.kind === 'local' ? null : party.deviceId;
      if (deviceId === '') return null;
      const map = load();
      const at = now();
      const day = localDay(at);
      for (const sample of usage.samples) {
        const identity = {
          day,
          providerId: usage.providerId,
          party: party.kind,
          deviceId,
          memberKey: usage.memberKey,
          kind: usage.kind,
          model: sample.model,
        };
        const key = keyOf(identity);
        const row = map.get(key) ?? {
          ...identity, turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0, lastAt: at,
        };
        row.turns += sample.turns;
        row.inputTokens += sample.inputTokens;
        row.outputTokens += sample.outputTokens;
        row.cacheReadTokens += sample.cacheReadTokens;
        row.cacheCreateTokens += sample.cacheCreateTokens;
        row.sdkCostUsd += sample.sdkCostUsd;
        row.lastAt = at;
        map.set(key, row);
      }
      scheduleFlush();
      for (const listener of partyUsageRecordedListeners) {
        try { listener(usage.providerId); } catch { }
      }
      return day;
    },

    providerYears() {
      const day = localDay(now());
      if (recap?.day !== day) recap = { day, years: providerYears(load().values(), day) };
      return recap.years;
    },

    groupOwners(): string[] {
      const owners = new Set<string>();
      for (const row of load().values()) if (row.party === 'group' && row.deviceId) owners.add(row.deviceId);
      return [...owners];
    },

    groupReport(ownerDeviceId: string, sinceDay: string | null): ProviderGroupUsageReportRow[] {
      const out: ProviderGroupUsageReportRow[] = [];
      const reportSinceDay = sinceDay ? shiftDay(sinceDay, -REPORT_SOURCE_DAY_CUSHION) : null;
      for (const row of load().values()) {
        if (row.party !== 'group' || row.deviceId !== ownerDeviceId || !row.memberKey) continue;
        if (reportSinceDay && row.day < reportSinceDay) continue;
        const { party, deviceId, memberKey, ...rest } = row;
        void party;
        void deviceId;
        out.push({ ...rest, memberKey });
      }
      return out.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
    },

    replaceReported(deviceId: string, sinceDay: string | null, incoming: readonly ProviderGroupUsageReportRow[]): void {
      if (!deviceId) return;
      const map = load();
      const replaceSinceDay = sinceDay ? shiftDay(sinceDay, -REPORT_DAY_CUSHION) : null;
      for (const [key, row] of map) {
        if (row.party === 'reported' && row.deviceId === deviceId && (!replaceSinceDay || row.day >= replaceSinceDay)) map.delete(key);
      }
      for (const item of incoming) {
        const day = item.lastAt > 0 ? localDay(item.lastAt) : item.day;
        if (replaceSinceDay && day < replaceSinceDay) continue;
        const row: PartyUsageRow = { ...item, day, party: 'reported', deviceId };
        const key = keyOf(row);
        const existing = map.get(key);
        if (existing) {
          existing.turns += row.turns;
          existing.inputTokens += row.inputTokens;
          existing.outputTokens += row.outputTokens;
          existing.cacheReadTokens += row.cacheReadTokens;
          existing.cacheCreateTokens += row.cacheCreateTokens;
          existing.sdkCostUsd += row.sdkCostUsd;
          existing.lastAt = Math.max(existing.lastAt, row.lastAt);
        } else {
          map.set(key, row);
        }
      }
      scheduleFlush();
    },

    query(providerId: string, range: ProviderShareUsageRange): ProviderPartyUsageQuery {
      const start = providerShareUsageRangeStart(range, now());
      const parties = new Map<string, ProviderPartyUsage & { party: PartyKind }>();
      for (const row of load().values()) {
        if (row.providerId !== providerId || row.party === 'group') continue;
        const bucket: PartyKind = row.party === 'reported' ? 'device' : row.party;
        const partyKey = JSON.stringify([bucket, row.deviceId]);
        const party = parties.get(partyKey) ?? { party: bucket, deviceId: row.deviceId, lastUsedAt: 0, models: [] };
        parties.set(partyKey, party);
        party.lastUsedAt = Math.max(party.lastUsedAt, row.lastAt);
        if (start && row.day < start) continue;
        const model = party.models.find(
          (item) => item.model === row.model && item.kind === row.kind && item.memberKey === row.memberKey,
        );
        if (model) {
          model.turns += row.turns;
          model.inputTokens += row.inputTokens;
          model.outputTokens += row.outputTokens;
          model.cacheReadTokens += row.cacheReadTokens;
          model.cacheCreateTokens += row.cacheCreateTokens;
          model.sdkCostUsd += row.sdkCostUsd;
        } else {
          party.models.push({
            kind: row.kind,
            model: row.model,
            memberKey: row.memberKey,
            turns: row.turns,
            inputTokens: row.inputTokens,
            outputTokens: row.outputTokens,
            cacheReadTokens: row.cacheReadTokens,
            cacheCreateTokens: row.cacheCreateTokens,
            sdkCostUsd: row.sdkCostUsd,
          });
        }
      }
      const local: ProviderPartyUsage[] = [];
      const devices: ProviderPartyUsage[] = [];
      const relays: ProviderPartyUsage[] = [];
      for (const { party, ...usage } of parties.values()) {
        usage.models.sort((a, b) => b.turns - a.turns || a.model.localeCompare(b.model));
        (party === 'local' ? local : party === 'device' ? devices : relays).push(usage);
      }
      const recent = (a: ProviderPartyUsage, b: ProviderPartyUsage) => b.lastUsedAt - a.lastUsedAt;
      return { local: local[0] ?? null, devices: devices.sort(recent), relays: relays.sort(recent) };
    },

    tokenSnapshot(providerId: string, days: number, at = now()): {
      available: boolean; windowStart: string; windowEnd: string; nextWindowAt: number;
      models: Array<{ model: string; tokens: number }>;
    } {
      const start = providerShareUsageWindowStart(days, at);
      const end = localDay(at);
      const date = new Date(at);
      const models = new Map<string, number>();
      for (const row of load().values()) {
        if (row.providerId !== providerId || (row.party !== 'local' && row.party !== 'device') || row.day < start || row.day > end) continue;
        const tokens = row.inputTokens + row.outputTokens;
        models.set(row.model, (models.get(row.model) ?? 0) + tokens);
      }
      return {
        available: true,
        windowStart: start,
        windowEnd: end,
        nextWindowAt: new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime(),
        models: [...models].map(([model, tokens]) => ({ model, tokens })),
      };
    },

    history(providerId: string): ProviderPartyUsageHistory {
      const self: ProviderPartyDailyUsage = { lastUsedAt: null, days: [] };
      const relays = new Map<string, ProviderPartyDailyUsage & { deviceId: string }>();
      const selfDays = new Map<string, ProviderPartyDailyUsage['days'][number]>();
      for (const row of load().values()) {
        if (row.providerId !== providerId || row.party === 'group') continue;
        const day = {
          day: row.day,
          kind: row.kind,
          model: row.model,
          memberKey: row.memberKey,
          turns: row.turns,
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          cacheReadTokens: row.cacheReadTokens,
          cacheCreateTokens: row.cacheCreateTokens,
          sdkCostUsd: row.sdkCostUsd,
        };
        if (row.party === 'relay' && row.deviceId) {
          const relay = relays.get(row.deviceId) ?? { deviceId: row.deviceId, lastUsedAt: null, days: [] };
          relays.set(row.deviceId, relay);
          relay.lastUsedAt = Math.max(relay.lastUsedAt ?? 0, row.lastAt);
          relay.days.push(day);
          continue;
        }
        self.lastUsedAt = Math.max(self.lastUsedAt ?? 0, row.lastAt);
        const key = JSON.stringify([row.day, row.kind, row.model, row.memberKey]);
        const existing = selfDays.get(key);
        if (!existing) {
          selfDays.set(key, day);
          continue;
        }
        existing.turns += day.turns;
        existing.inputTokens += day.inputTokens;
        existing.outputTokens += day.outputTokens;
        existing.cacheReadTokens += day.cacheReadTokens;
        existing.cacheCreateTokens += day.cacheCreateTokens;
        existing.sdkCostUsd += day.sdkCostUsd;
      }
      const newestFirst = (a: { day: string; turns: number }, b: { day: string; turns: number }) =>
        a.day < b.day ? 1 : a.day > b.day ? -1 : b.turns - a.turns;
      self.days = [...selfDays.values()].sort(newestFirst);
      for (const relay of relays.values()) relay.days.sort(newestFirst);
      return {
        self,
        relays: [...relays.values()].sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0)),
      };
    },

    async flush(): Promise<void> {
      if (options.transactionCheck) {
        if (!dirty) return;
        dirty = false;
        const run = writing.then(writeNow);
        writing = run.catch(() => undefined);
        try {
          await run;
        } catch (error) {
          dirty = true;
          throw error;
        }
        return;
      }
      if (timer) {
        clearTimeout(timer);
        timer = null;
        writing = writing.then(writeNow).catch(() => undefined);
      }
      await writing;
    },
  };
}

export type ProviderPartyUsageStore = ReturnType<typeof createProviderPartyUsageStore>;

const stores = new Map<string, ProviderPartyUsageStore>();

export function currentProviderPartyUsageStore(): ProviderPartyUsageStore {
  const filePath = ownerScopedUserDataPath(FILE_NAME);
  let store = stores.get(filePath);
  if (!store) {
    store = createProviderPartyUsageStore(filePath);
    stores.set(filePath, store);
  }
  return store;
}

export function currentProviderYears() {
  try {
    return currentProviderPartyUsageStore().providerYears();
  } catch {
    return undefined;
  }
}

export async function flushProviderPartyUsage(): Promise<void> {
  await Promise.all([...stores.values()].map((store) => store.flush()));
}
