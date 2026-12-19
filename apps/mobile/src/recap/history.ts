import type { DeviceView } from '@cindy/device-link';

export type UsageDay = {
  day: string;
  model: string;
  agentKind: string;
  tokens: number;
  cacheReadTokens: number;
};
type Computer = Pick<DeviceView, 'deviceId' | 'isSelf' | 'platform' | 'remoteControlEnabled' | 'online'>;
export type Snapshot = { id: string; rows: UsageDay[]; synced: number };
export type Library = { snapshots: Snapshot[]; partial: boolean };
export type Reader = {
  list(): Promise<{ devices: Computer[]; stale?: boolean; partial?: boolean }>;
  request(id: string, args: unknown[]): Promise<unknown>;
  inflate(text: string, max: number): Promise<string>;
  current(): boolean;
  identity(id: string): string;
};

const dayPattern = /^\d{4}-\d\d-\d\d$/;
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const isDay = (s: string) =>
  dayPattern.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;

export function parseRows(raw: string): UsageDay[] {
  const input = JSON.parse(raw)?.modelRows;
  if (!Array.isArray(input)) throw new Error('Missing model history');
  const groups = new Map<string, UsageDay>();
  for (const row of input) {
    const { day, model, agentKind, inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens } = row;
    if (
      !isDay(day) ||
      typeof model !== 'string' ||
      !model ||
      model.length > 2048 ||
      typeof agentKind !== 'string' ||
      ![inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens].every(count)
    )
      throw new Error('Invalid model history');
    const tokens = inputTokens + outputTokens + cacheReadTokens + cacheCreateTokens;
    if (!tokens) continue;
    const key = JSON.stringify([day, model, agentKind]);
    const entry = groups.get(key) ?? { day, model, agentKind, tokens: 0, cacheReadTokens: 0 };
    entry.tokens += tokens;
    entry.cacheReadTokens += cacheReadTokens;
    if (!count(entry.tokens)) throw new Error('Invalid total');
    groups.set(key, entry);
  }
  return [...groups.values()];
}

export function aggregate(snapshots: Snapshot[], todayKey: string) {
  const days = new Map<string, number>();
  const activeComputersByYear: Record<string, number> = {};
  const modelDaily: UsageDay[] = [];
  for (const { rows } of snapshots) {
    const years = new Set<string>();
    for (const row of rows) {
      if (row.day > todayKey || !row.tokens) continue;
      years.add(row.day.slice(0, 4));
      days.set(row.day, (days.get(row.day) ?? 0) + row.tokens);
      modelDaily.push(row);
    }
    for (const year of years) activeComputersByYear[year] = (activeComputersByYear[year] ?? 0) + 1;
  }
  return {
    todayKey,
    days: Array.from(days, ([day, tokens]) => ({ day, tokens })),
    activeComputersByYear,
    modelDaily,
  };
}

export async function synchronize(reader: Reader, saved: Snapshot[]): Promise<Library> {
  const previous = new Map(saved.map((s) => [s.id, s]));
  const roster = await reader.list();
  const devices = new Map(roster.devices.map((d) => [d.deviceId, d]));
  let partial = !!(roster.partial || roster.stale);
  const next = new Map(partial ? previous : []);
  for (const device of devices.values()) {
    if (
      device.isSelf ||
      ['ios', 'android', 'web'].includes(device.platform ?? '') ||
      (device.online && !device.remoteControlEnabled)
    ) {
      devices.delete(device.deviceId);
      next.delete(reader.identity(device.deviceId));
    }
  }
  const queued = [...devices.values()];
  async function worker() {
    while (reader.current()) {
      const device = queued.shift();
      if (!device) return;
      const id = reader.identity(device.deviceId);
      const last = previous.get(id);
      if (last) next.set(id, last);
      if (!device.online) {
        partial = true;
        continue;
      }
      try {
        const reply = (await reader.request(device.deviceId, [{ modelsOnly: true }])) as {
          format?: string;
          rowsGz?: string;
          sinceDay?: string | null;
        };
        if (!reader.current()) return;
        if (
          reply?.format !== 'usage-device-rows-v1' ||
          reply.sinceDay != null ||
          typeof reply.rowsGz !== 'string' ||
          reply.rowsGz.length > 1_500_000
        )
          throw new Error('Invalid reply');
        const rows = parseRows(await reader.inflate(reply.rowsGz, 32 * 1024 * 1024));
        next.set(id, { id, rows, synced: Date.now() });
      } catch {
        partial = true;
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  if (!reader.current()) throw new Error('Stale account');
  return { snapshots: [...next.values()], partial };
}

export function festiveYear(date: Date) {
  if (date.getMonth() === 11 && date.getDate() >= 15) return date.getFullYear();
  if (date.getMonth() === 0 && date.getDate() <= 7) return date.getFullYear() - 1;
  return null;
}

export type ConnectionCounts = { providers: number; accounts: number };
type Catalog = {
  byokReadUnavailable?: boolean;
  deferredProviderIds?: string[];
  providers: {
    id: string;
    connected?: boolean;
    removed?: boolean;
    suspended?: boolean;
    subscriptionPoolAlias?: unknown;
    subscriptionReadUnavailable?: boolean;
    subscriptionReadUnreachable?: boolean;
    subscriptionAccountKeys?: readonly string[];
  }[];
};

export function countConnections(catalogs: Catalog[]): ConnectionCounts | undefined {
  if (!catalogs.length) return;
  const providers = new Set<string>(),
    accounts = new Set<string>();
  for (const catalog of catalogs) {
    if (catalog.byokReadUnavailable || catalog.deferredProviderIds?.length) return;
    for (const p of catalog.providers) {
      if (!p.connected || p.removed || p.suspended || p.subscriptionPoolAlias) continue;
      if (p.subscriptionReadUnavailable || p.subscriptionReadUnreachable) return;
      providers.add(p.id);
      for (const key of p.subscriptionAccountKeys ?? []) if (key) accounts.add(key);
    }
  }
  return { providers: providers.size, accounts: accounts.size };
}
