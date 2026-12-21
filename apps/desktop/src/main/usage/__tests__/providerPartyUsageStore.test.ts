import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const owner = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(owner.dir, ...parts),
}));

import {
  createProviderPartyUsageStore,
  currentProviderPartyUsageStore,
  flushProviderPartyUsage,
} from '../providerPartyUsageStore';

const sample = (model: string, input: number, output: number, turns = 1) => ({
  model, turns, inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0,
});

const reportRow = (day: string, memberKey: string, input: number) => ({
  day, providerId: 'anthropic', memberKey, kind: 'claude-code', model: 'opus',
  turns: 1, inputTokens: input, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0,
  lastAt: new Date(`${day}T12:00:00`).getTime(),
});

describe('provider party usage store', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-party-usage-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('splits one provider into this computer and each other computer, by range and by computer in the group', async () => {
    let now = new Date(2026, 9, 7, 12).getTime();
    const file = path.join(dir, 'usage.json');
    const store = createProviderPartyUsageStore(file, { now: () => now });
    expect(store.record({ kind: 'local' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [sample('opus', 10, 5)] }))
      .toBe('2026-10-07');
    store.record({ kind: 'local' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'device:studio:anthropic-2', samples: [sample('opus', 3, 1)] });
    store.record({ kind: 'device', deviceId: 'studio' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [sample('opus', 7, 3)] });
    store.record({ kind: 'relay', deviceId: 'mini' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [sample('opus', 2, 2)] });
    store.record({ kind: 'local' }, { kind: 'codex', providerId: 'openai', memberKey: 'local', samples: [sample('gpt', 1, 1)] });
    now = new Date(2026, 8, 20, 12).getTime();
    store.record({ kind: 'local' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [sample('opus', 100, 50)] });
    now = new Date(2026, 9, 7, 13).getTime();

    const month = store.query('anthropic', 'month');
    expect(month.local).toMatchObject({ deviceId: null, lastUsedAt: new Date(2026, 9, 7, 12).getTime() });
    expect(month.local?.models).toEqual([
      { kind: 'claude-code', model: 'opus', memberKey: 'local', turns: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 },
      { kind: 'claude-code', model: 'opus', memberKey: 'device:studio:anthropic-2', turns: 1, inputTokens: 3, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 },
    ]);
    expect(month.devices).toHaveLength(1);
    expect(month.devices[0]).toMatchObject({ deviceId: 'studio' });
    expect(month.relays).toEqual([expect.objectContaining({ deviceId: 'mini' })]);
    expect(store.query('anthropic', 'all').local?.models[0]).toMatchObject({ memberKey: 'local', turns: 2, inputTokens: 110, outputTokens: 55 });
    expect(store.query('xai', 'all')).toEqual({ local: null, devices: [], relays: [] });

    await store.flush();
    const reloaded = createProviderPartyUsageStore(file, { now: () => now });
    expect(reloaded.query('anthropic', 'all').devices[0]?.models[0]).toMatchObject({ inputTokens: 7 });
    expect(reloaded.query('openai', 'all').local?.models[0]).toMatchObject({ model: 'gpt' });
  });

  it('counts only positive own usage, collapses login clones and never exposes provider or member names', async () => {
    let now = new Date(2025, 11, 31, 12).getTime();
    const file = path.join(dir, 'summary.json');
    const store = createProviderPartyUsageStore(file, { now: () => now });
    const usage = (providerId: string, input = 1) => ({
      providerId, kind: 'pi', memberKey: 'secret', samples: [sample('model', input, 0)],
    });
    store.record({ kind: 'local' }, usage('xai'));
    now = new Date(2026, 0, 1, 12).getTime();
    store.record({ kind: 'local' }, usage('xai-01234567'));
    store.record({ kind: 'device', deviceId: 'other' }, usage('xai-89abcdef'));
    store.record({ kind: 'relay', deviceId: 'someone' }, usage('other-provider'));
    store.record({ kind: 'group', deviceId: 'group' }, usage('external'));
    store.record({ kind: 'local' }, usage('empty', 0));
    expect(store.providerYears()[2026]).toHaveLength(1);
    expect(store.providerYears()[2026]).not.toEqual(store.providerYears()[2025]);
    store.record({ kind: 'local' }, usage('acp-plugin:cindy-antigravity-acp:agy'));
    expect(store.providerYears()[2026]).toHaveLength(2);
    expect(JSON.stringify(store.providerYears())).not.toMatch(/xai|acp|secret/);
    await store.flush();
    expect(createProviderPartyUsageStore(file, { now: () => now }).providerYears()).toEqual(store.providerYears());
  });

  it('reads rows written before parties and group computers were recorded', () => {
    const file = path.join(dir, 'usage.json');
    const old = (deviceId: string | null) => ({
      day: '2026-10-11', providerId: 'p', deviceId, kind: 'pi', model: 'x', turns: 1,
      inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0, lastAt: 1,
    });
    fs.writeFileSync(file, JSON.stringify({ version: 1, rows: [old(null), old('studio')] }));
    const result = createProviderPartyUsageStore(file).query('p', 'all');
    expect(result.local?.models[0]).toMatchObject({ memberKey: null, turns: 1 });
    expect(result.devices[0]).toMatchObject({ deviceId: 'studio' });
  });

  it('ignores rounds without a provider and malformed rows', () => {
    const file = path.join(dir, 'usage.json');
    const store = createProviderPartyUsageStore(file);
    expect(store.record({ kind: 'local' }, { kind: 'pi', providerId: '', memberKey: 'local', samples: [sample('x', 1, 1)] })).toBeNull();
    expect(store.query('', 'all')).toEqual({ local: null, devices: [], relays: [] });
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      rows: [
        { day: '2026-10-01', providerId: 'p', deviceId: '', kind: 'pi', model: 'x', turns: 1 },
        { day: '2026-10-01', providerId: 'p', party: 'local', deviceId: 'x', memberKey: 'local', kind: 'pi', model: 'x', turns: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0, lastAt: 1 },
        { day: '2026-10-01', providerId: 'p', party: 'nobody', deviceId: 'x', memberKey: 'local', kind: 'pi', model: 'x', turns: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0, lastAt: 1 },
      ],
    }));
    expect(createProviderPartyUsageStore(file).query('p', 'all')).toEqual({ local: null, devices: [], relays: [] });
  });

  it('keeps usage to report to another group separately and shows reported usage under that computer', () => {
    const file = path.join(dir, 'usage.json');
    const now = new Date(2026, 9, 11, 9).getTime();
    const store = createProviderPartyUsageStore(file, { now: () => now });
    store.record({ kind: 'group', deviceId: 'mini' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'device:studio:a2', samples: [sample('opus', 40, 2)] });
    expect(store.query('anthropic', 'all')).toEqual({ local: null, devices: [], relays: [] });
    expect(store.groupOwners()).toEqual(['mini']);
    expect(store.groupReport('mini', null)).toEqual([
      expect.objectContaining({ day: '2026-10-11', providerId: 'anthropic', memberKey: 'device:studio:a2', inputTokens: 40 }),
    ]);
    expect(store.groupReport('mini', '2026-10-12')).toHaveLength(1);
    expect(store.groupReport('mini', '2026-10-14')).toEqual([]);
    expect(store.groupReport('other', null)).toEqual([]);

    store.record({ kind: 'device', deviceId: 'laptop' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [sample('opus', 1, 1)] });
    store.replaceReported('laptop', null, [reportRow('2026-10-09', 'device:studio:a2', 5), reportRow('2026-10-10', 'device:studio:a2', 6)]);
    store.replaceReported('laptop', '2026-10-10', [reportRow('2026-10-10', 'device:studio:a2', 8)]);
    const laptop = store.query('anthropic', 'all').devices;
    expect(laptop).toHaveLength(1);
    expect(laptop[0]?.models).toEqual(expect.arrayContaining([
      expect.objectContaining({ memberKey: 'local', inputTokens: 1 }),
      expect.objectContaining({ memberKey: 'device:studio:a2', inputTokens: 8 }),
    ]));
    store.replaceReported('laptop', '2026-10-10', [reportRow('2026-10-10', 'device:studio:a2', 8)]);
    expect(store.query('anthropic', 'all').devices[0]?.models.find((model) => model.memberKey !== 'local')).toMatchObject({ inputTokens: 8 });
  });

  it('lists daily usage for one provider with you combined across your computers and relays kept apart', () => {
    const file = path.join(dir, 'usage.json');
    let now = new Date(2026, 9, 10, 9).getTime();
    const store = createProviderPartyUsageStore(file, { now: () => now });
    store.record({ kind: 'local' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [sample('opus', 10, 1)] });
    now = new Date(2026, 9, 11, 9).getTime();
    store.record({ kind: 'local' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [sample('opus', 20, 2)] });
    store.record({ kind: 'device', deviceId: 'studio' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [sample('opus', 5, 5)] });
    store.record({ kind: 'relay', deviceId: 'mini' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [sample('opus', 2, 2)] });
    store.record({ kind: 'group', deviceId: 'mini' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'device:studio:a2', samples: [sample('opus', 40, 2)] });
    store.record({ kind: 'local' }, { kind: 'codex', providerId: 'openai', memberKey: 'local', samples: [sample('gpt', 1, 1)] });
    store.replaceReported('laptop', null, [reportRow('2026-10-11', 'device:studio:a2', 6)]);

    const history = store.history('anthropic');
    expect(history.self.days.map((row) => [row.day, row.memberKey, row.turns, row.inputTokens])).toEqual([
      ['2026-10-11', 'local', 2, 25],
      ['2026-10-11', 'device:studio:a2', 1, 6],
      ['2026-10-10', 'local', 1, 10],
    ]);
    expect(history.self.lastUsedAt).toBe(new Date(2026, 9, 11, 12).getTime());
    expect(history.relays).toEqual([
      expect.objectContaining({ deviceId: 'mini', days: [expect.objectContaining({ day: '2026-10-11', inputTokens: 2 })] }),
    ]);
    expect(store.history('xai')).toEqual({ self: { lastUsedAt: null, days: [] }, relays: [] });
  });

  it('normalizes reported history to the receiving computer local day', () => {
    const store = createProviderPartyUsageStore(path.join(dir, 'timezone.json'));
    const row = reportRow('2026-10-10', 'device:studio:a2', 6);
    row.lastAt = new Date(2026, 9, 11, 0, 30).getTime();
    store.replaceReported('laptop', null, [row]);
    expect(store.history('anthropic').self.days[0]?.day).toBe('2026-10-11');
  });

  it('keeps one ledger per account', async () => {
    owner.dir = path.join(dir, 'owner-a');
    currentProviderPartyUsageStore().record({ kind: 'local' }, { kind: 'pi', providerId: 'anthropic', memberKey: 'local', samples: [sample('m', 1, 1)] });
    owner.dir = path.join(dir, 'owner-b');
    expect(currentProviderPartyUsageStore().query('anthropic', 'all').local).toBeNull();
    await flushProviderPartyUsage();
    expect(fs.existsSync(path.join(dir, 'owner-a', 'provider-usage-by-party.json'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'owner-b', 'provider-usage-by-party.json'))).toBe(false);
  });

  it('counts only input and output tokens over the exact rolling calendar day window in tokenSnapshot', () => {
    let now = new Date(2026, 9, 28, 12).getTime();
    const file = path.join(dir, 'token-snapshot.json');
    const store = createProviderPartyUsageStore(file, { now: () => now });
    const withCache = (model: string, input: number, output: number, cacheRead: number, cacheCreate: number) => ({
      model, turns: 1, inputTokens: input, outputTokens: output,
      cacheReadTokens: cacheRead, cacheCreateTokens: cacheCreate, sdkCostUsd: 0,
    });

    now = new Date(2026, 8, 28, 12).getTime();
    store.record({ kind: 'local' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [withCache('opus', 500, 500, 1000, 1000)] });
    now = new Date(2026, 8, 29, 12).getTime();
    store.record({ kind: 'local' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [withCache('opus', 100, 40, 9000, 3000)] });
    now = new Date(2026, 9, 28, 12).getTime();
    store.record({ kind: 'device', deviceId: 'studio' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [withCache('opus', 20, 10, 5000, 2000)] });
    store.record({ kind: 'relay', deviceId: 'mini' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [withCache('opus', 800, 800, 0, 0)] });
    store.record({ kind: 'group', deviceId: 'mini' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [withCache('opus', 700, 700, 0, 0)] });
    store.record({ kind: 'local' }, { kind: 'codex', providerId: 'openai', memberKey: 'local', samples: [withCache('gpt', 600, 600, 0, 0)] });
    now = new Date(2026, 9, 29, 12).getTime();
    store.record({ kind: 'local' }, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [withCache('opus', 999, 999, 0, 0)] });

    now = new Date(2026, 9, 28, 12).getTime();
    const snapshot = store.tokenSnapshot('anthropic', 30);
    expect(snapshot).toEqual({
      available: true,
      windowStart: '2026-09-29',
      windowEnd: '2026-10-28',
      nextWindowAt: new Date(2026, 9, 29, 0, 0, 0, 0).getTime(),
      models: [{ model: 'opus', tokens: 170 }],
    });
  });
});
