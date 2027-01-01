import { describe, expect, it, vi } from 'vitest';
import {
  aggregate,
  parseRows,
  synchronize,
  type Reader,
  type Snapshot,
} from '../recap/history';
import { recapSeason } from '@cindy/maker-shared/recap-invitation';
import { readRecapConnections, type RecapSource } from '@cindy/maker-shared/recap-connections';
import { recapDocument } from '../recap/document';
import { gzipSync } from 'node:zlib';
import { decodeGzipBase64TextBounded } from '../utils/gzipBase64';

const computer = (deviceId: string) => ({
  deviceId,
  online: true,
  platform: 'darwin',
  remoteControlEnabled: true,
  isSelf: false,
});
const day = '2026-02-04';
const row = {
  day,
  model: 'gpt-5.4',
  agentKind: 'codex',
  inputTokens: 100,
  outputTokens: 4,
  cacheReadTokens: 50,
  cacheCreateTokens: 6,
};
const packet = (modelRows: unknown[]) => ({
  format: 'usage-device-rows-v1',
  sinceDay: null,
  rowsGz: gzipSync(JSON.stringify({ modelRows, tasks: [{ name: 'PRIVATE TASK' }] })).toString('base64'),
});
const saved: Snapshot = { id: 'self', synced: 1, rows: parseRows(JSON.stringify({ modelRows: [row] })) };
function reader(overrides: Partial<Reader> = {}): Reader {
  return {
    identity: (id) => id,
    request: async () => packet([row]),
    current: () => true,
    list: async () => ({ devices: [computer('self')] }),
    inflate: async (text, max) => decodeGzipBase64TextBounded(text, max),
    ...overrides,
  };
}

describe('mobile recap usage', () => {
  it('keeps all months, counts distinct computers, combines token categories and never doubles repeated syncs', async () => {
    const request = vi.fn(async () =>
      packet([row, { ...row, day: '2025-01-01' }, { ...row, day: '2027-01-01' }]),
    );
    const r = reader({
      request,
      list: async () => ({ devices: [computer('self'), computer('self'), computer('other')] }),
    });
    const first = await synchronize(r, [saved]);
    const second = await synchronize(r, first.snapshots);
    expect(request).toHaveBeenCalledTimes(4);
    expect(request).toHaveBeenCalledWith('self', [{ modelsOnly: true }]);
    const result = aggregate(second.snapshots, '2026-12-19');
    expect(result.days).toEqual([
      { day, tokens: 320 },
      { day: '2025-01-01', tokens: 320 },
    ]);
    expect(result.activeComputersByYear).toEqual({ 2025: 2, 2026: 2 });
    expect(result.modelDaily).toHaveLength(4);
  });
  it('combines anonymous provider sets by year, tolerates old or malformed peers and exports only totals', async () => {
    const key = 'a'.repeat(24);
    const providerYears = { 2026: [key], 2025: ['b'.repeat(24)] };
    const packetWith = (years: unknown) => ({
      ...packet([]),
      rowsGz: gzipSync(JSON.stringify({ modelRows: [row], providerYears: years })).toString(
        'base64',
      ),
    });
    const result = await synchronize(
      reader({
        list: async () => ({ devices: ['one', 'two', 'legacy'].map(computer) }),
        request: async (id) =>
          packetWith(
            id === 'one'
              ? providerYears
              : id === 'two'
                ? { 2026: [key, 'c'.repeat(24)] }
                : { 2026: ['PRIVATE'] },
          ),
      }),
      [],
    );
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    const history = aggregate(result.snapshots, '2026-12-19');
    expect(history.providersByYear).toEqual({ 2026: { count: 2, partial: true } });
    expect(JSON.stringify(history)).not.toContain(key);
    expect(
      aggregate(
        result.snapshots.filter((s) => s.id === 'one'),
        '2026-12-19',
      ).providersByYear,
    ).toEqual({ 2026: { count: 1, partial: false } });
  });
  it('does not retain task, provider, account or engine display names from legacy responses', async () => {
    const result = await synchronize(
      reader({
        request: async () =>
          packet([{ ...row, providerId: 'PRIVATE ACCOUNT', engineName: 'PRIVATE ENGINE' }, row]),
      }),
      [],
    );
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(result.snapshots[0].rows).toEqual([
      { day, agentKind: 'codex', model: 'gpt-5.4', tokens: 320, cacheReadTokens: 100 },
    ]);
  });
  it('isolates failures, skips mobile devices and removes disconnected computers from a complete roster', async () => {
    const request = vi.fn(async (id: string) =>
      id === 'lost' ? { oversize: true } : packet([row]),
    );
    const result = await synchronize(
      reader({
        request,
        list: async () => ({
          devices: [
            { ...computer('self'), online: false },
            computer('new'),
            computer('lost'),
            { ...computer('ios'), platform: 'ios' },
            { ...computer('harmony-phone'), platform: 'harmonyos' },
            { ...computer('revoked'), remoteControlEnabled: false },
          ],
        }),
      }),
      [saved, { ...saved, id: 'removed' }, { ...saved, id: 'revoked' }],
    );
    expect(result.partial).toBe(true);
    expect(result.snapshots.map((s) => s.id).sort()).toEqual(['new', 'self']);
    expect(request).toHaveBeenCalledTimes(2);
  });
  it('keeps cached rows for offline computers whose directory view disables remote control', async () => {
    const request = vi.fn(async () => packet([]));
    const offline = { ...computer('offline'), online: false, remoteControlEnabled: false };
    const offlineSaved = { ...saved, id: 'offline' };
    const result = await synchronize(
      reader({
        request,
        list: async () => ({ devices: [offline] }),
      }),
      [offlineSaved],
    );
    expect(result).toEqual({ partial: true, snapshots: [offlineSaved] });
    expect(request).not.toHaveBeenCalled();
  });
  it('keeps the last complete rows after invalid or truncated replies', async () => {
    for (const reply of [
      packet([{ ...row, inputTokens: -1 }]),
      packet([{ ...row, day: '2026-02-30' }]),
      { ...packet([]), sinceDay: day },
      { ...packet([]), rowsGz: 'bad' },
    ]) {
      const result = await synchronize(reader({ request: async () => reply }), [saved]);
      expect(result).toEqual({ partial: true, snapshots: [saved] });
    }
  });
  it('preserves offline rows on partial rosters and clears replaced records on an empty success', async () => {
    expect(
      await synchronize(reader({ list: async () => ({ devices: [], partial: true }) }), [saved]),
    ).toEqual({ partial: true, snapshots: [saved] });
    expect(
      (await synchronize(reader({ request: async () => packet([]) }), [saved])).snapshots[0].rows,
    ).toEqual([]);
  });
  it('discards in-flight results when the signed-in account or relay changes', async () => {
    let current = true;
    await expect(
      synchronize(
        reader({
          current: () => current,
          request: async () => {
            current = false;
            return packet([row]);
          },
        }),
        [],
      ),
    ).rejects.toThrow('Stale account');
  });
  it('offers the previous year through January 7', () => {
    expect(recapSeason(new Date(2026, 11, 14))).toBeNull();
    expect(recapSeason(new Date(2026, 11, 15))).toBe(2026);
    expect(recapSeason(new Date(2027, 0, 7))).toBe(2026);
    expect(recapSeason(new Date(2027, 0, 8))).toBeNull();
  });
  it('keeps model names outside HTML and disallows network calls', () => {
    const html = recapDocument('window.loadRecap=()=>{}', { model: '</script><script>bad()' }, {} as never);
    expect(html).not.toContain('<script>bad()');
    expect(html).toContain("default-src 'none'");
  });
});

describe('recap connection counts', () => {
  async function countConnections(catalogs: Awaited<ReturnType<RecapSource['catalog']>>[]) {
    const sources = catalogs.map((catalog) => ({
      catalog: async () => catalog,
      engines: async () => [],
      accounts: async (providerId: string) => ({ providerId, accounts: [] }),
    }));
    return (await readRecapConnections(sources, () => true)).counts;
  }
  it('counts providers and accounts once across computers and never exports their identities', async () => {
    const p = {
      id: 'private-account',
      connected: true,
      subscriptionAccountKeys: ['one', 'two', ''],
    };
    const second = { ...p, id: 'private-b', subscriptionAccountKeys: ['two', 'three'] };
    expect(
      await countConnections([
        { providers: [p] },
        {
          providers: [
            p,
            second,
            { ...p, id: 'pool', subscriptionPoolAlias: true },
            { ...p, id: 'gone', removed: true },
            { ...p, id: 'paused', suspended: true },
          ],
        },
      ]),
    ).toEqual({ providers: 2, accounts: 3 });
  });
  it('omits uncertain counts rather than treating missing records as zero', async () => {
    expect(await countConnections([])).toBeUndefined();
    expect(await countConnections([{ providers: [], deferredProviderIds: ['a'] }])).toBeUndefined();
    expect(
      await countConnections([
        { providers: [{ id: 'a', connected: true, subscriptionReadUnavailable: true }] },
      ]),
    ).toBeUndefined();
  });
});
