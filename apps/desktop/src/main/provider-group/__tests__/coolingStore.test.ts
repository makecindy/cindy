import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderView } from '@cindy/model-providers';

import { PROVIDER_GROUP_STORAGE_MEMBER_CAP, type ProviderGroupConfig, type ProviderGroupMember } from '../../../shared/providerGroup.js';
import { PROVIDER_GROUP_COOLING_SCOPE_CAP } from '../cooling.js';
import { createProviderGroupRouter } from '../router.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-group-cooling-store-test-'));
let caseDir = tmpDir;

vi.mock('electron', () => ({ app: { getPath: () => caseDir } }));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) },
}));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (name: string) => path.join(caseDir, name),
  activeOwnerScopeKey: () => caseDir,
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

const RECOVERY_MODEL = 'claude-opus-5-5';
const recoveryMembers: ProviderGroupMember[] = ['a', 'b'].map(id => ({
  key: `device:${id}:anthropic`, kind: 'device', agentDeviceId: id, providerId: 'anthropic', limit: 4, weight: 1, paused: false,
}));
const recoveryView = {
  id: 'anthropic', name: 'anthropic', agents: ['claude-code'], connected: true,
  models: { 'claude-code': [{ id: RECOVERY_MODEL, name: RECOVERY_MODEL, efforts: [], defaultEffort: null }] },
  routing: { 'claude-code': {} },
} as unknown as ProviderView;

function diskRouter(store: typeof coolingStore, available: (member: ProviderGroupMember) => boolean | Promise<boolean>) {
  const config: ProviderGroupConfig = { strategy: 'order', autoSwitch: true, members: recoveryMembers };
  let pending: Promise<void> = Promise.resolve();
  const router = createProviderGroupRouter({
    directory: {
      resolveMembers: async () => recoveryMembers.map(member => ({ member, label: member.key, state: 'ok' as const, view: recoveryView })),
      listCandidates: async () => [],
      readDeviceCatalog: async () => [],
      probe: async () => 'ok' as const,
      memberLabel: member => member.key,
      invalidate: () => undefined,
    },
    readGroup: () => config,
    listBindings: () => ({}),
    isTurnRunning: () => false,
    readPoolModelAvailability: async member => available(member),
    coolingStore: {
      read: () => store.readProviderGroupCooling(),
      write: (value, recovered) => { pending = store.writeProviderGroupCooling(value, undefined, recovered); },
    },
    now: () => Date.now(),
  });
  return { router, settled: () => pending };
}

describe('writeProviderGroupCooling (real file)', () => {
  beforeEach(() => { caseDir = fs.mkdtempSync(path.join(tmpDir, 'case-')); });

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

  it('探测恢复后从磁盘清除对应冷却，重启不复燃，并保留其他范围、成员和并发写入', async () => {
    const [a, b] = recoveryMembers;
    const until = Date.now() + 3_600_000;
    const seeded = diskRouter(coolingStore, () => false);
    seeded.router.markCooling('anthropic', a.key, until, RECOVERY_MODEL);
    seeded.router.markCooling('anthropic', a.key, until, 'claude-sonnet-5');
    seeded.router.markCooling('anthropic', b.key, until, RECOVERY_MODEL);
    await seeded.settled();
    const file = path.join(caseDir, 'provider-group-cooling.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).cooling.anthropic[a.key]).toEqual({ 'claude:opus': until, 'claude:sonnet': until });

    const recovering = diskRouter(coolingStore, member => member.key === a.key);
    await coolingStore.writeProviderGroupCooling({ openai: { local: { 'model:gpt-6': until } } });
    expect(await recovering.router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: RECOVERY_MODEL }))
      .toMatchObject({ kind: 'member', member: { key: a.key } });
    expect(recovering.router.coolingUntil('anthropic', a.key, RECOVERY_MODEL)).toBeNull();
    await recovering.settled();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).cooling).toEqual({
      anthropic: { [a.key]: { 'claude:sonnet': until }, [b.key]: { 'claude:opus': until } },
      openai: { local: { 'model:gpt-6': until } },
    });

    // reset-modules: verify a recovered cooldown stays cleared in a fresh store instance.
    vi.resetModules();
    const { router } = diskRouter(await import('../coolingStore.js'), () => false);
    expect(router.coolingUntil('anthropic', a.key, RECOVERY_MODEL)).toBeNull();
    expect(router.coolingUntil('anthropic', a.key, 'claude-sonnet-5')).toBe(until);
    expect(router.coolingUntil('anthropic', b.key, RECOVERY_MODEL)).toBe(until);
    expect(router.coolingUntil('openai', 'local', 'gpt-6')).toBe(until);
  });

  it('清除排在未完成的旧快照之后，且只删除与恢复记录到期值完全相同的冷却', async () => {
    const until = Date.now() + 3_600_000;
    const recovered = { providerId: 'anthropic', memberKey: 'local', scope: 'claude:opus', until };
    await Promise.all([
      coolingStore.writeProviderGroupCooling({ anthropic: { local: { 'claude:opus': until } } }),
      coolingStore.writeProviderGroupCooling({}, undefined, recovered),
    ]);
    expect(coolingStore.readProviderGroupCooling()).toEqual({});
    for (const delta of [-60_000, 60_000]) {
      const next = { anthropic: { local: { 'claude:opus': until + delta } } };
      await coolingStore.writeProviderGroupCooling(next);
      await coolingStore.writeProviderGroupCooling({}, undefined, recovered);
      expect(coolingStore.readProviderGroupCooling()).toEqual(next);
    }
  });

  it.each([-60_000, 60_000])('独立路由的旧探测晚到时保留到期时间偏移 %i ms 的新冷却', async delta => {
    const [a] = recoveryMembers;
    const until = Date.now() + 3_600_000;
    const pickArgs = { providerId: 'anthropic', agentKind: 'claude-code' as const, model: RECOVERY_MODEL };
    const read = () => {
      const cooling = coolingStore.readProviderGroupCooling().anthropic?.[a.key];
      return typeof cooling === 'object' ? cooling['claude:opus'] ?? null : null;
    };
    const first = diskRouter(coolingStore, () => true);
    first.router.markCooling('anthropic', a.key, until, RECOVERY_MODEL);
    await first.settled();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<boolean>();
    const delayed = diskRouter(coolingStore, () => {
      started.resolve();
      return gate.promise;
    });
    const pending = delayed.router.pick(pickArgs);
    await started.promise;
    expect(await first.router.pick(pickArgs)).toMatchObject({ kind: 'member', member: { key: a.key } });
    await first.settled();
    const next = until + delta;
    first.router.markCooling('anthropic', a.key, next, RECOVERY_MODEL);
    await first.settled();
    expect(read()).toBe(next);
    gate.resolve(true);
    await pending;
    await delayed.settled();
    expect(read()).toBe(next);
  });

  it('同一路由内旧探测晚到时保留该路由新写入的冷却', async () => {
    const [a] = recoveryMembers;
    const until = Date.now() + 3_600_000;
    const pickArgs = { providerId: 'anthropic', agentKind: 'claude-code' as const, model: RECOVERY_MODEL };
    const read = () => {
      const cooling = coolingStore.readProviderGroupCooling().anthropic?.[a.key];
      return typeof cooling === 'object' ? cooling['claude:opus'] ?? null : null;
    };
    const first = diskRouter(coolingStore, () => true);
    first.router.markCooling('anthropic', a.key, until, RECOVERY_MODEL);
    await first.settled();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<boolean>();
    const delayed = diskRouter(coolingStore, () => {
      started.resolve();
      return gate.promise;
    });
    const pending = delayed.router.pick(pickArgs);
    await started.promise;
    const next = until + 60_000;
    delayed.router.markCooling('anthropic', a.key, next, RECOVERY_MODEL);
    await delayed.settled();
    expect(read()).toBe(next);
    gate.resolve(true);
    await pending;
    await delayed.settled();
    expect(read()).toBe(next);
  });

  it('旧数字格式与分范围格式在恢复清理时保持兼容', async () => {
    const [a] = recoveryMembers;
    const until = Date.now() + 60_000;
    const file = path.join(caseDir, 'provider-group-cooling.json');
    fs.writeFileSync(file, JSON.stringify({ cooling: { anthropic: { legacy: until } } }));
    const recovered = { providerId: 'anthropic', memberKey: a.key, scope: 'claude:opus', until };
    await coolingStore.writeProviderGroupCooling({ anthropic: { [a.key]: { 'claude:opus': until, 'claude:sonnet': until } } });
    await coolingStore.writeProviderGroupCooling({}, undefined, recovered);
    expect(coolingStore.readProviderGroupCooling()).toEqual({
      anthropic: {
        legacy: { '': until },
        [a.key]: { 'claude:sonnet': until },
      },
    });
  });
});
