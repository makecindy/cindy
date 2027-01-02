import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PROVIDER_GROUP_STORAGE_MEMBER_CAP } from '../../../shared/providerGroup.js';
import { PROVIDER_GROUP_COOLING_SCOPE_CAP } from '../cooling.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-group-cooling-store-test-'));
let caseDir = tmpDir;

vi.mock('electron', () => ({ app: { getPath: () => caseDir } }));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) },
}));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (name: string) => path.join(caseDir, name),
  activeOwnerScopeKey: () => caseDir,
  isAppSessionBoundaryPending: () => false,
}));

const coolingStore = await import('../coolingStore.js');
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

describe('冷却记录的成员边界', () => {
  it('保留配置允许的全部成员，仍拒绝超出存储边界的条目', () => {
    const members = Object.fromEntries(Array.from({ length: PROVIDER_GROUP_STORAGE_MEMBER_CAP + 1 }, (_, i) => [`device:d${i}:anthropic`, 5000]));
    const result = coolingStore.__testing.normalize({ cooling: { anthropic: members } }).cooling.anthropic!;
    expect(Object.keys(result)).toHaveLength(PROVIDER_GROUP_STORAGE_MEMBER_CAP);
    expect(result[`device:d${PROVIDER_GROUP_STORAGE_MEMBER_CAP - 1}:anthropic`]).toBe(5000);
    expect(result).not.toHaveProperty(`device:d${PROVIDER_GROUP_STORAGE_MEMBER_CAP}:anthropic`);
  });
});

describe('mergeCooling', () => {
  const { mergeCooling } = coolingStore.__testing;

  it('merges independent model limits without widening them, and bounds legacy records during migration', () => {
    expect(mergeCooling(
      { anthropic: { local: { 'claude:fable': 500_000, 'claude:opus': 500 } } },
      { anthropic: { local: { 'claude:sonnet': 400_000, 'claude:fable': 300_000 } } },
      1_000,
    )).toEqual({ anthropic: { local: { 'claude:fable': 500_000, 'claude:sonnet': 400_000 } } });
    expect(mergeCooling({ anthropic: { local: 86_400_000 } }, {}, 1_000))
      .toEqual({ anthropic: { local: { '': 121_000 } } });
    const legacy = { anthropic: { local: 86_400_000 } };
    const migrated = { anthropic: { local: { '': 121_000 } } };
    expect(mergeCooling(legacy, migrated, 60_000)).toEqual(migrated);
    expect(mergeCooling(legacy, migrated, 180_000)).toEqual({});
  });

  it('keeps both members when they are in different snapshots', () => {
    expect(mergeCooling(
      { anthropic: { 'device:mini:a': { '': 1_000 } } },
      { anthropic: { 'device:studio:a': { '': 2_000 } } },
      0,
    )).toEqual({
      anthropic: { 'device:mini:a': { '': 1_000 }, 'device:studio:a': { '': 2_000 } },
    });
  });

  it('keeps the later end time for the same member instead of blindly overwriting', () => {
    expect(mergeCooling(
      { anthropic: { 'device:mini:a': { '': 5_000 } } },
      { anthropic: { 'device:mini:a': { '': 3_000 } } },
      0,
    )).toEqual({
      anthropic: { 'device:mini:a': { '': 5_000 } },
    });
    expect(mergeCooling(
      { anthropic: { 'device:mini:a': { '': 3_000 } } },
      { anthropic: { 'device:mini:a': { '': 5_000 } } },
      0,
    )).toEqual({
      anthropic: { 'device:mini:a': { '': 5_000 } },
    });
  });

  it('merges across providers too', () => {
    expect(mergeCooling(
      { anthropic: { a: { '': 1 } } },
      { openai: { b: { '': 2 } } },
      0,
    )).toEqual({ anthropic: { a: { '': 1 } }, openai: { b: { '': 2 } } });
  });

  it('到期条目从两份快照移除，未到期的并发冷却保留较晚结束时间', () => {
    expect(mergeCooling(
      { anthropic: { old: 99, boundary: 100, active: { '': 200 } }, openai: { old: 1 } },
      { anthropic: { stale: 50, active: 150, fresh: { '': 300 } } },
      100,
    )).toEqual({ anthropic: { active: { '': 200 }, fresh: { '': 300 } } });
  });
});

describe('writeProviderGroupCooling (real file)', () => {
  beforeEach(() => { caseDir = fs.mkdtempSync(path.join(tmpDir, 'case-')); });

  it('removes only the recovered share deadline and preserves a newer cooldown on disk', async () => {
    const memberKey = 'share:s1:anthropic';
    const until = Date.now() + 1_800_000;
    const recovered = { providerId: 'anthropic', memberKey, scope: 'claude:opus', until };
    const record = (deadline: number) => ({ anthropic: {
      [memberKey]: { 'claude:opus': deadline, 'claude:sonnet': until }, local: { 'claude:opus': until },
    } });
    await coolingStore.writeProviderGroupCooling(record(until));
    await coolingStore.writeProviderGroupCooling({}, undefined, recovered);
    const read = () => JSON.parse(fs.readFileSync(path.join(caseDir, 'provider-group-cooling.json'), 'utf8')).cooling;
    expect(read()).toEqual({ anthropic: {
      [memberKey]: { 'claude:sonnet': until }, local: { 'claude:opus': until },
    } });
    await coolingStore.writeProviderGroupCooling(record(until + 1000));
    await coolingStore.writeProviderGroupCooling({}, undefined, recovered);
    expect(read()).toEqual(record(until + 1000));
  });

  it('persists plugin-group device keys without widening ordinary or remote group validation', async () => {
    const providerId = 'acp-plugin:_ns__org__example:engine';
    const member = 'device:' + 'd'.repeat(128) + ':' + providerId;
    const until = Date.now() + 60_000;
    const expected = { [providerId]: { [member]: { 'model:example-model': until } } };
    await coolingStore.writeProviderGroupCooling({
      [providerId]: { ...expected[providerId], ['share:peer:' + providerId]: { '': until },
        ['device:peer:acp-plugin:example:engine']: { '': until } },
    });
    expect(coolingStore.readProviderGroupCooling()).toEqual(expected);
    expect(JSON.parse(fs.readFileSync(path.join(caseDir, 'provider-group-cooling.json'), 'utf8')).cooling).toEqual(expected);
  });

  it('clears an account after pending writes without reviving its cooldown on restart', async () => {
    const until = Date.now() + 3_600_000;
    const oldWrite = coolingStore.writeSubscriptionAccountCooling({ anthropic: {
      default: { 'claude:sonnet': until }, second: { '': until },
    }, openai: { default: { 'model:gpt-6': until } } });
    const clear = coolingStore.clearSubscriptionAccountCooling('anthropic', 'default');
    await Promise.all([oldWrite, clear]);
    const expected = { anthropic: { second: { '': until } }, openai: { default: { 'model:gpt-6': until } } };
    expect(JSON.parse(fs.readFileSync(path.join(caseDir, 'subscription-account-cooling.json'), 'utf8')).cooling).toEqual(expected);
    // reset-modules: validate cleared account cooldowns in a fresh store instance.
    vi.resetModules();
    const restarted = await import('../coolingStore.js');
    expect(restarted.readSubscriptionAccountCooling()).toEqual(expected);
  });

  it('512 个成员各有 64 个模型范围时全部写入并在重启读取后保留', async () => {
    const providerId = 'p'.repeat(128);
    const scopes = Object.fromEntries(Array.from({ length: PROVIDER_GROUP_COOLING_SCOPE_CAP }, (_, i) => [
      `model:${String(i).padStart(40, 'm')}`, Number.MAX_VALUE,
    ]));
    const members = Object.fromEntries(Array.from({ length: PROVIDER_GROUP_STORAGE_MEMBER_CAP }, (_, i) => [
      `device:${String(i).padStart(164, 'd')}:${providerId}`, scopes,
    ]));
    await coolingStore.writeProviderGroupCooling({ [providerId]: members });
    const file = path.join(caseDir, 'provider-group-cooling.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).cooling[providerId]).toEqual(members);
    expect(fs.statSync(file).size).toBeGreaterThan(1024 * 1024);
    // reset-modules: verify persisted cooldowns survive a fresh store instance.
    vi.resetModules();
    const restarted = await import('../coolingStore.js');
    expect(restarted.readProviderGroupCooling()[providerId]).toEqual(members);
  });

  it('keeps an earlier cooldown instead of discarding it on the next write (greptile-apps P1)', async () => {
    const now = Date.now();
    const studioUntil = now + 120_000;
    const miniUntil = now + 60_000;
    let release!: () => void;
    let blocked!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const waiting = new Promise<void>(resolve => { blocked = resolve; });
    const open = fsp.open.bind(fsp);
    let attempts = 0;
    const spy = vi.spyOn(fsp, 'open').mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
      if (String(args[0]).endsWith('provider-group-cooling.json.lock') && ++attempts === 2) {
        blocked(); await held;
      }
      return open(...args);
    });
    let finished = false;
    const writes = Promise.all([
      coolingStore.writeProviderGroupCooling({ anthropic: { 'device:studio:a': { '': studioUntil } } }),
      coolingStore.writeProviderGroupCooling({ anthropic: { 'device:mini:a': { '': miniUntil } } }),
    ]).then(() => { finished = true; });
    try {
      await waiting;
      expect(finished).toBe(false);
      release(); await writes;
      expect(coolingStore.readProviderGroupCooling().anthropic).toEqual({ 'device:studio:a': { '': studioUntil }, 'device:mini:a': { '': miniUntil } });
    } finally {
      try {
        release();
        await writes;
        await vi.waitFor(() => expect(coolingStore.readProviderGroupCooling().anthropic).toEqual({ 'device:studio:a': { '': studioUntil }, 'device:mini:a': { '': miniUntil } }));
      } finally {
        spy.mockRestore();
      }
    }
  });

  it('旧文件的 512 个已过期成员释放容量，新成员冷却写盘并在重启后保留', async () => {
    const now = Date.now();
    const expired = Object.fromEntries(Array.from({ length: PROVIDER_GROUP_STORAGE_MEMBER_CAP }, (_, i) => [`device:old${i}:openai`, now - 1000]));
    const file = path.join(caseDir, 'provider-group-cooling.json');
    const current = { anthropic: { 'device:studio:a': { '': now + 120_000 } } };
    fs.writeFileSync(file, JSON.stringify({ cooling: { ...current, openai: expired } }));
    const next = { 'device:new:openai': { '': now + 60_000 } };
    await coolingStore.writeProviderGroupCooling({ openai: next });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).cooling.openai).toEqual(next);
    // reset-modules: verify persisted cooldowns survive a fresh store instance.
    vi.resetModules();
    const restarted = await import('../coolingStore.js');
    expect(restarted.readProviderGroupCooling().openai).toEqual(next);
    expect(restarted.readProviderGroupCooling().anthropic).toEqual(current.anthropic);
  });

  it('clears specific subscription account cooling scopes on disk without dropping sibling scopes or accounts', async () => {
    const until = Date.now() + 3_600_000;
    const write = coolingStore.writeSubscriptionAccountCooling({
      anthropic: {
        default: { 'claude:fable': until, 'claude:opus': until, '': until },
        second: { 'claude:fable': until },
      },
      openai: { default: { 'model:gpt-6-astra': until } },
    });
    const clearSome = coolingStore.clearSubscriptionAccountCooling('anthropic', 'default', ['claude:fable', 'claude:opus']);
    await Promise.all([write, clearSome]);
    const expected = {
      anthropic: {
        default: { '': until },
        second: { 'claude:fable': until },
      },
      openai: { default: { 'model:gpt-6-astra': until } },
    };
    expect(JSON.parse(fs.readFileSync(path.join(caseDir, 'subscription-account-cooling.json'), 'utf8')).cooling).toEqual(expected);
    await coolingStore.clearSubscriptionAccountCooling('anthropic', 'default', ['']);
    // reset-modules: verify partial subscription cooling deletion survives a fresh store instance.
    vi.resetModules();
    const restarted = await import('../coolingStore.js');
    expect(restarted.readSubscriptionAccountCooling()).toEqual({
      anthropic: { second: { 'claude:fable': until } },
      openai: { default: { 'model:gpt-6-astra': until } },
    });
  });

  it('clears specific plugin engine cooling scopes on disk without dropping sibling scopes or accounts', async () => {
    const until = Date.now() + 3_600_000;
    const engine = '_root__cindy-antigravity-acp:agy';
    const write = coolingStore.writePluginEngineAccountCooling({
      [engine]: {
        accA: { 'model:gemini-4-neon': until, 'claude:opus': until },
        accB: { 'model:gemini-4-neon': until },
      },
    });
    const clearOne = coolingStore.clearPluginEngineAccountCooling(engine, 'accA', ['model:gemini-4-neon']);
    await Promise.all([write, clearOne]);
    const expected = {
      [engine]: {
        accA: { 'claude:opus': until },
        accB: { 'model:gemini-4-neon': until },
      },
    };
    expect(JSON.parse(fs.readFileSync(path.join(caseDir, 'plugin-engine-account-cooling.json'), 'utf8')).cooling).toEqual(expected);
    await coolingStore.clearPluginEngineAccountCooling(engine, 'accA', ['claude:opus']);
    // reset-modules: verify partial scope deletion survives a fresh store instance.
    vi.resetModules();
    const restarted = await import('../coolingStore.js');
    expect(restarted.readPluginEngineAccountCooling()).toEqual({ [engine]: { accB: { 'model:gemini-4-neon': until } } });
  });

  it('keeps plugin engine cooling on disk when canWrite flips false while waiting for the write lock', async () => {
    const until = Date.now() + 3_600_000;
    const engine = '_root__cindy-antigravity-acp:agy';
    const file = path.join(caseDir, 'plugin-engine-account-cooling.json');
    await coolingStore.writePluginEngineAccountCooling({ [engine]: { accA: { 'model:demo': until } } });
    const { withCrossProcessLock } = await import('../../device-link/crossProcessLock.js');
    let writable = true;
    let checks = 0;
    let queuedClear!: Promise<void>;
    await withCrossProcessLock(`${file}.lock`, { label: 'test-hold', waitMs: 5_000 }, async () => {
      queuedClear = coolingStore.clearPluginEngineAccountCooling(engine, 'accA', ['model:demo'], () => {
        checks += 1;
        return writable;
      });
      await vi.waitFor(() => expect(checks).toBeGreaterThanOrEqual(2));
      writable = false;
    });
    await queuedClear;
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).cooling).toEqual({ [engine]: { accA: { 'model:demo': until } } });

    await coolingStore.clearPluginEngineAccountCooling(engine, 'accA', ['model:demo'], () => true);
    expect(fs.existsSync(file)).toBe(false);
    expect(coolingStore.readPluginEngineAccountCooling()).toEqual({});
  });
});
