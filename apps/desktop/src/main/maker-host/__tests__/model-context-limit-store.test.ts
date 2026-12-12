import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG } from '@cindy/model-providers';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-model-context-limit-'));
let ownerId = 'test-owner';

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => tempRoot) },
}));

vi.mock('../subscription-account-auth.js', () => ({ subscriptionAccountKind: () => null }));

vi.mock('../logger-adapter.js', () => ({
  desktopMakerLogger: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
  },
}));

vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: ownerId, generation: 1 }),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(tempRoot, ownerId, ...parts),
}));

import {
  __testing,
  isModelContextLimitCustomized,
  modelContextLimitKey,
  readModelContextLimit,
  readModelContextLimits,
  resetModelContextLimits,
  writeModelContextLimit,
  writeModelContextLimits,
  writeModelContextLimitsWithRefresh,
  readModelCompactionPct,
  stageProviderModelCompactionClear,
  resolveModelCompactionPct,
  writeModelCompactionWithRefresh,
  readGlobalModelCompactionPct,
  writeGlobalModelCompactionWithRefresh,
} from '../model-context-limit-store';

import { clearSessionProvider } from '../session-provider-store.js';

const PREFS = path.join(tempRoot, 'test-owner', 'model-context-limit-prefs.json');

function writeRawPrefs(value: unknown): void {
  fs.writeFileSync(PREFS, JSON.stringify(value), 'utf-8');
  __testing.invalidate();
}

describe('model context limit store', () => {
  it('shares one supplier/model policy across harnesses and resets to 90 without reviving old globals', async () => {
    const targets = [{ providerId: 'openai', modelId: 'gpt' }];
    const routes = [
      ['codex', 'gpt'], ['pi', 'gpt'], ['claude-code', 'chatgpt/gpt'],
    ] as const;
    fs.writeFileSync(path.join(path.dirname(PREFS), 'compaction-settings.json'), JSON.stringify({ claudeCodeAutoCompactPct: 75 }));
    fs.writeFileSync(path.join(path.dirname(PREFS), 'pi-compaction-settings.json'), JSON.stringify({ piAutoCompactPct: 85 }));
    writeRawPrefs({ limits: { 'codex:openai:gpt': 272_000 } });
    for (const [agent, model] of routes)
      expect(resolveModelCompactionPct(BUNDLED_CATALOG, agent, 'openai', model)).toBe(90);
    expect(readModelCompactionPct('openai', 'gpt')).toBeNull();
    await writeModelCompactionWithRefresh(targets, 80, async () => {}, async () => {});
    __testing.invalidate();
    for (const [agent, model] of routes)
      expect(resolveModelCompactionPct(BUNDLED_CATALOG, agent, 'openai', model)).toBe(80);
    expect(JSON.parse(fs.readFileSync(PREFS, 'utf8')).compactionPcts).toEqual({ '["openai","gpt"]': 80 });
    expect(readModelCompactionPct('xd', 'gpt')).toBeNull();
    expect(readModelCompactionPct('openai', 'other')).toBeNull();
    await expect(writeModelCompactionWithRefresh(targets, 60, async () => { throw new Error('refresh failed'); }, async () => {})).rejects.toThrow('refresh failed');
    expect(readModelCompactionPct('openai', 'gpt')).toBe(80);
    await writeModelCompactionWithRefresh(targets, null, async () => {}, async () => {});
    for (const [agent, model] of routes)
      expect(resolveModelCompactionPct(BUNDLED_CATALOG, agent, 'openai', model)).toBe(90);
    expect(readModelCompactionPct('openai', 'gpt')).toBeNull();
    expect(readModelContextLimit('codex', 'openai', 'gpt')).toBe(272_000);
  });
  it('accepts the full 50–95 ratio range and drops out-of-range stored values', async () => {
    const targets = [{ providerId: 'openai', modelId: 'gpt' }];
    await writeModelCompactionWithRefresh(targets, 95, async () => {}, async () => {});
    expect(readModelCompactionPct('openai', 'gpt')).toBe(95);
    for (const invalid of [49, 96, 80.5]) {
      await expect(
        writeModelCompactionWithRefresh(targets, invalid, async () => {}, async () => {}),
      ).rejects.toThrow('invalid compaction percentage');
    }
    writeRawPrefs({ limits: {}, compactionPcts: { '["openai","gpt"]': 96, '["openai","other"]': 73 } });
    expect(readModelCompactionPct('openai', 'gpt')).toBeNull();
    expect(readModelCompactionPct('openai', 'other')).toBe(73);
  });

  it('resolves model, global and default policies across harnesses', async () => {
    const targets = [{ providerId: 'openai', modelId: 'gpt' }];
    const routes = [['codex', 'gpt'], ['pi', 'gpt'], ['claude-code', 'chatgpt/gpt']] as const;
    const values = () => routes.map(([agent, model]) => resolveModelCompactionPct(BUNDLED_CATALOG, agent, 'openai', model));
    const refresh = async () => {};
    expect(values()).toEqual([90, 90, 90]);
    await writeGlobalModelCompactionWithRefresh(60, refresh, refresh);
    expect(readGlobalModelCompactionPct()).toBe(60);
    expect(values()).toEqual([60, 60, 60]);
    await writeModelCompactionWithRefresh(targets, 90, refresh, refresh);
    expect(values()).toEqual([90, 90, 90]);
    await writeModelCompactionWithRefresh(targets, null, refresh, refresh);
    expect(values()).toEqual([60, 60, 60]);
    await writeGlobalModelCompactionWithRefresh(null, refresh, refresh);
    expect(values()).toEqual([90, 90, 90]);
  });

  it('distinguishes legacy model 90 from newly selected model 90', async () => {
    const key = JSON.stringify(['openai', 'gpt']);
    const target = [{ providerId: 'openai', modelId: 'gpt' }];
    const refresh = async () => {};
    writeRawPrefs({
      limits: {},
      globalCompactionPct: 60,
      compactionPcts: { [key]: 90, '["openai","other"]': 90 },
    });
    expect(readModelCompactionPct('openai', 'gpt')).toBeNull();
    expect(resolveModelCompactionPct(BUNDLED_CATALOG, 'codex', 'openai', 'gpt')).toBe(60);
    await expect(writeModelCompactionWithRefresh(target, 90, async () => {
      throw new Error('refresh failed');
    }, refresh)).rejects.toThrow('refresh failed');
    expect(readModelCompactionPct('openai', 'gpt')).toBeNull();
    await writeModelCompactionWithRefresh(target, 90, refresh, refresh);
    __testing.invalidate();
    expect(readModelCompactionPct('openai', 'gpt')).toBe(90);
    expect(readModelCompactionPct('openai', 'other')).toBeNull();
    expect(resolveModelCompactionPct(BUNDLED_CATALOG, 'codex', 'openai', 'gpt')).toBe(90);
    await writeGlobalModelCompactionWithRefresh(65, refresh, refresh);
    __testing.invalidate();
    expect(readModelCompactionPct('openai', 'gpt')).toBe(90);
    await writeModelCompactionWithRefresh(target, null, refresh, refresh);
    __testing.invalidate();
    expect(readModelCompactionPct('openai', 'gpt')).toBeNull();
    expect(resolveModelCompactionPct(BUNDLED_CATALOG, 'codex', 'openai', 'gpt')).toBe(65);
  });

  it('validates global values and rolls back a failed refresh', async () => {
    const refresh = async () => {};
    for (const pct of [49, 91, 70.5])
      await expect(writeGlobalModelCompactionWithRefresh(pct, refresh, refresh)).rejects.toThrow();
    await writeGlobalModelCompactionWithRefresh(70, refresh, refresh);
    await expect(writeGlobalModelCompactionWithRefresh(60, async () => { throw new Error('refresh failed'); }, refresh)).rejects.toThrow('refresh failed');
    expect(readGlobalModelCompactionPct()).toBe(70);
    await writeGlobalModelCompactionWithRefresh(90, refresh, refresh);
    expect(readGlobalModelCompactionPct()).toBeNull();
    writeRawPrefs({ limits: {}, globalCompactionPct: 95 });
    expect(readGlobalModelCompactionPct()).toBeNull();
  });

  it('preserves newer global edits and pins rollback to the original owner', async () => {
    const refresh = async () => {};
    await writeGlobalModelCompactionWithRefresh(70, refresh, refresh);
    await expect(writeGlobalModelCompactionWithRefresh(60, async () => {
      writeRawPrefs({ limits: {}, globalCompactionPct: 75 });
      throw new Error('refresh failed');
    }, refresh)).rejects.toThrow('refresh failed');
    expect(readGlobalModelCompactionPct()).toBe(75);
    await expect(writeGlobalModelCompactionWithRefresh(60, async () => {
      ownerId = 'another-owner';
      throw new Error('refresh failed');
    }, refresh)).rejects.toThrow('refresh failed');
    expect(readGlobalModelCompactionPct()).toBeNull();
    ownerId = 'test-owner';
    __testing.invalidate();
    expect(readGlobalModelCompactionPct()).toBe(75);
  });

  beforeEach(() => {
    ownerId = 'test-owner';
    fs.mkdirSync(path.dirname(PREFS), { recursive: true });
    if (fs.existsSync(PREFS)) fs.unlinkSync(PREFS);
    __testing.invalidate();
  });

  it('clears only the exact provider compaction policies and restores after deletion failure', async () => {
    const rename = fs.renameSync;
    const timestamp = new Date('2026-01-01T00:00:00Z');
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      rename(source, target);
      if (target === PREFS) fs.utimesSync(target, timestamp, timestamp);
    });
    const providerId = 'custom:quote"connection';
    const target = { providerId, modelId: 'gpt' };
    const retired = { providerId, modelId: 'retired' };
    const other = { providerId: `${providerId}:other`, modelId: 'gpt' };
    const save = (targets: typeof target[], pct: number) =>
      writeModelCompactionWithRefresh(targets, pct, async () => {}, async () => {});
    await save([target, retired], 65);
    await save([other], 80);
    writeModelContextLimit('codex', providerId, 'gpt', 272_000);
    const restore = stageProviderModelCompactionClear(providerId);
    expect(readModelCompactionPct(providerId, 'gpt')).toBeNull();
    expect(readModelCompactionPct(providerId, 'retired')).toBeNull();
    expect(readModelCompactionPct(other.providerId, 'gpt')).toBe(80);
    expect(readModelContextLimit('codex', providerId, 'gpt')).toBe(272_000);
    expect(stageProviderModelCompactionClear(providerId)()).toBe(true);
    await save([other], 70);
    expect(readModelCompactionPct(other.providerId, 'gpt')).toBe(70);
    expect(readModelCompactionPct(providerId, 'gpt')).toBeNull();
    expect(restore()).toBe(true);
    expect(readModelCompactionPct(providerId, 'gpt')).toBe(65);
    expect(readModelCompactionPct(providerId, 'retired')).toBe(65);
    expect(readModelCompactionPct(other.providerId, 'gpt')).toBe(70);
  });

  it('pins deletion rollback to the original owner and preserves newer compaction edits', async () => {
    const targets = ['gpt', 'retired'].map(modelId => ({ providerId: 'custom:p', modelId }));
    const save = (pct: number) => writeModelCompactionWithRefresh(targets, pct, async () => {}, async () => {});
    await save(65);
    const restore = stageProviderModelCompactionClear('custom:p');
    await writeModelCompactionWithRefresh([targets[0]!], 80, async () => {}, async () => {});
    ownerId = 'deletion-other-owner';
    await save(70);
    expect(restore()).toBe(true);
    expect(readModelCompactionPct('custom:p', 'retired')).toBe(70);
    ownerId = 'test-owner';
    expect(readModelCompactionPct('custom:p', 'gpt')).toBe(80);
    expect(readModelCompactionPct('custom:p', 'retired')).toBe(65);
  });

  it('preserves explicit 90 through provider deletion and owner-pinned rollback', async () => {
    const first = { providerId: 'custom:p', modelId: 'first' };
    const second = { providerId: 'custom:p', modelId: 'second' };
    const refresh = async () => {};
    await writeModelCompactionWithRefresh([first, second], 90, refresh, refresh);
    const restore = stageProviderModelCompactionClear('custom:p');
    expect(readModelCompactionPct('custom:p', 'first')).toBeNull();
    await writeModelCompactionWithRefresh([first], 80, refresh, refresh);
    ownerId = 'deletion-other-owner';
    await writeModelCompactionWithRefresh([second], 70, refresh, refresh);
    expect(restore()).toBe(true);
    expect(readModelCompactionPct('custom:p', 'second')).toBe(70);
    ownerId = 'test-owner';
    __testing.invalidate();
    expect(readModelCompactionPct('custom:p', 'first')).toBe(80);
    expect(readModelCompactionPct('custom:p', 'second')).toBe(90);
    await expect(writeModelCompactionWithRefresh([second], 65, async () => {
      ownerId = 'deletion-other-owner';
      throw new Error('refresh failed');
    }, refresh)).rejects.toThrow('refresh failed');
    expect(readModelCompactionPct('custom:p', 'second')).toBe(70);
    ownerId = 'test-owner';
    __testing.invalidate();
    expect(readModelCompactionPct('custom:p', 'second')).toBe(90);
  });

  it.each([1_000_000, null])('rolls back failed refresh for limit %s, including mixed/absent aliases', async (limit) => {
    const targets = [
      { agent: 'codex' as const, providerId: 'xd', modelId: 'gpt' },
      { agent: 'pi' as const, providerId: 'xd', modelId: 'gpt' },
      { agent: 'claude-code' as const, providerId: 'xd', modelId: 'gpt' },
    ];
    writeModelContextLimit('codex', 'xd', 'gpt', 272_000);
    writeModelContextLimit('pi', 'xd', 'gpt', 500_000);
    await expect(writeModelContextLimitsWithRefresh(targets, limit, async () => {
      expect(readModelContextLimit('codex', 'xd', 'gpt')).toBe(limit);
      writeModelContextLimit('codex', 'xd', 'unrelated', 128_000);
      throw new Error('runtime close failed');
    })).rejects.toThrow('runtime close failed');
    expect(readModelContextLimit('codex', 'xd', 'gpt')).toBe(272_000);
    expect(readModelContextLimit('pi', 'xd', 'gpt')).toBe(500_000);
    expect(readModelContextLimit('claude-code', 'xd', 'gpt')).toBeNull();
    expect(readModelContextLimit('codex', 'xd', 'unrelated')).toBe(128_000);
  });

  it('reconciles a task resumed with a rejected budget after another task fails to close', async () => {
    const { refreshActiveModelContextSettings } = await import('../../maker-ipc/runtimeSetModel.js');
    const target = { agent: 'codex' as const, providerId: 'xd', modelId: 'gpt' };
    writeModelContextLimit('codex', 'xd', 'gpt', 272_000);
    const budget = () => readModelContextLimit('codex', 'xd', 'gpt')!;
    const windows = new Map([['rollback-first', 272_000], ['rollback-second', 272_000]]);
    const sessions = [...windows.keys()].map(id => ({ id, agentKind: 'codex' as const, remoteHostId: 'ssh',
      model: 'gpt', setModel: vi.fn(), requiresModelSwitchRebuild: () => windows.get(id) !== budget() }));
    let fail = true;
    const observed: number[] = [];
    const refresh = (explicit: boolean) => refreshActiveModelContextSettings({
      ...(explicit ? { targets: [target] } : {}),
      runtime: { maker: { listActiveSessions: () => sessions, getSession: id => sessions.find(s => s.id === id),
        closeSession: async id => { if (id === 'rollback-second' && fail) { fail = false; throw new Error('close failed'); } } },
        wakeSessionInputQueue: id => { windows.set(id, budget()); observed.push(budget()); } },
      inferProviderId: () => 'xd', hasPendingSelection: () => false, assertCurrent: () => {},
      withSessionLock: async (_id, run) => run(),
    });
    try {
      await expect(writeModelContextLimitsWithRefresh([target], 100_000,
        () => refresh(true), () => refresh(false))).rejects.toThrow('close failed');
      expect(observed).toEqual([100_000, 272_000]);
      expect([...windows.values()]).toEqual([272_000, 272_000]);
      expect(budget()).toBe(272_000);
    } finally { for (const session of sessions) clearSessionProvider(session.id); }
  });

  it('rolls back the original owner after an account switch without changing the new owner', async () => {
    const target = { agent: 'codex' as const, providerId: 'xd', modelId: 'gpt' };
    writeModelContextLimit('codex', 'xd', 'gpt', 272_000);
    const refreshAfterRollback = vi.fn(async () => {});
    await expect(writeModelContextLimitsWithRefresh([target], 1_000_000, async () => {
      ownerId = 'other-owner';
      writeModelContextLimit('codex', 'xd', 'gpt', 500_000);
      throw new Error('account changed');
    }, refreshAfterRollback)).rejects.toThrow('account changed');
    expect(refreshAfterRollback).not.toHaveBeenCalled();
    expect(readModelContextLimit('codex', 'xd', 'gpt')).toBe(500_000);
    ownerId = 'test-owner';
    expect(readModelContextLimit('codex', 'xd', 'gpt')).toBe(272_000);
  });

  it('keeps successful changes and never overwrites a newer external edit on rollback', async () => {
    const target = { agent: 'codex' as const, providerId: 'xd', modelId: 'gpt' };
    await writeModelContextLimitsWithRefresh([target], 1_000_000, async () => {});
    expect(readModelContextLimit('codex', 'xd', 'gpt')).toBe(1_000_000);
    await expect(writeModelContextLimitsWithRefresh([target], 272_000, async () => {
      writeModelContextLimit('codex', 'xd', 'gpt', 500_000);
      throw new Error('refresh failed');
    })).rejects.toThrow('refresh failed');
    expect(readModelContextLimit('codex', 'xd', 'gpt')).toBe(500_000);
  });

  it('未设置时不落盘、不视为自定义', () => {
    expect(readModelContextLimit('claude-code', 'anthropic', 'claude-opus-5')).toBeNull();
    expect(isModelContextLimitCustomized('claude-code', 'anthropic', 'claude-opus-5')).toBe(false);
    expect(fs.existsSync(PREFS)).toBe(false);
  });

  it('写入后只存 override 条目，不快照默认值', () => {
    writeModelContextLimit('claude-code', 'anthropic', 'claude-opus-5', 500_000);
    expect(readModelContextLimit('claude-code', 'anthropic', 'claude-opus-5')).toBe(500_000);
    expect(isModelContextLimitCustomized('claude-code', 'anthropic', 'claude-opus-5')).toBe(true);
    const raw: unknown = JSON.parse(fs.readFileSync(PREFS, 'utf-8'));
    expect(raw).toEqual({
      limits: { [modelContextLimitKey('claude-code', 'anthropic', 'claude-opus-5')]: 500_000 },
    });
  });

  it('键含 agent：同一模型在不同引擎下互不影响', () => {
    writeModelContextLimit('claude-code', 'xd', 'gpt-5.6-sol', 500_000);
    expect(readModelContextLimit('codex', 'xd', 'gpt-5.6-sol')).toBeNull();
    writeModelContextLimit('codex', 'xd', 'gpt-5.6-sol', 272_000);
    expect(readModelContextLimit('claude-code', 'xd', 'gpt-5.6-sol')).toBe(500_000);
    expect(readModelContextLimit('codex', 'xd', 'gpt-5.6-sol')).toBe(272_000);
  });

  it('写 null = 恢复默认：删条目而不是写一个默认值快照', () => {
    writeModelContextLimit('codex', 'xd', 'gpt-5.6-sol', 272_000);
    expect(writeModelContextLimit('codex', 'xd', 'gpt-5.6-sol', null)).toBeNull();
    expect(isModelContextLimitCustomized('codex', 'xd', 'gpt-5.6-sol')).toBe(false);
    expect(fs.existsSync(PREFS)).toBe(false);
  });

  it('删掉一个条目不影响其它条目', () => {
    writeModelContextLimit('codex', 'xd', 'a', 100_000);
    writeModelContextLimit('codex', 'xd', 'b', 200_000);
    writeModelContextLimit('codex', 'xd', 'a', null);
    expect(readModelContextLimit('codex', 'xd', 'a')).toBeNull();
    expect(readModelContextLimit('codex', 'xd', 'b')).toBe(200_000);
  });

  it('低于下限的值不落盘（会让压缩在第一条消息就触发）', () => {
    expect(() => writeModelContextLimit('codex', 'xd', 'gpt-5.6-sol', 10)).toThrow(
      'invalid context limit',
    );
    expect(readModelContextLimit('codex', 'xd', 'gpt-5.6-sol')).toBeNull();
    expect(fs.existsSync(PREFS)).toBe(false);
  });

  it('小数取整、荒谬量级收敛到上限', () => {
    writeModelContextLimit('codex', 'xd', 'gpt-5.6-sol', 272_000.6);
    expect(readModelContextLimit('codex', 'xd', 'gpt-5.6-sol')).toBe(272_001);
    writeModelContextLimit('codex', 'xd', 'gpt-5.6-sol', 1e12);
    expect(readModelContextLimit('codex', 'xd', 'gpt-5.6-sol')).toBe(__testing.MAX_LIMIT_TOKENS);
  });

  it('不 clamp 到模型窗口：路由配错时用户能强行往上填', () => {
    writeModelContextLimit('codex', 'xd', 'gpt-5.6-sol', 1_024_000);
    expect(readModelContextLimit('codex', 'xd', 'gpt-5.6-sol')).toBe(1_024_000);
  });

  it('手改文件后下一次读取生效（隐藏配置也是正式契约）', () => {
    writeRawPrefs({ limits: { [modelContextLimitKey('codex', 'xd', 'm')]: 300_000 } });
    expect(readModelContextLimit('codex', 'xd', 'm')).toBe(300_000);
  });

  it('文件里的坏条目被丢弃 = 跟随默认，不污染同文件其它条目', () => {
    writeRawPrefs({
      limits: {
        [modelContextLimitKey('codex', 'xd', 'ok')]: 300_000,
        [modelContextLimitKey('codex', 'xd', 'nan')]: 'not-a-number',
        [modelContextLimitKey('codex', 'xd', 'zero')]: 0,
        [modelContextLimitKey('codex', 'xd', 'negative')]: -5,
        '': 400_000,
      },
    });
    expect(readModelContextLimit('codex', 'xd', 'ok')).toBe(300_000);
    expect(readModelContextLimit('codex', 'xd', 'nan')).toBeNull();
    expect(readModelContextLimit('codex', 'xd', 'zero')).toBeNull();
    expect(readModelContextLimit('codex', 'xd', 'negative')).toBeNull();
    expect(Object.keys(readModelContextLimits())).toHaveLength(1);
  });

  it('keeps accounts isolated when the active owner changes', () => {
    writeModelContextLimit('codex', 'openai', 'm', 500_000);
    ownerId = 'other-owner';
    expect(readModelContextLimit('codex', 'openai', 'm')).toBeNull();
    writeModelContextLimit('codex', 'openai', 'm', 272_000);
    ownerId = 'test-owner';
    expect(readModelContextLimit('codex', 'openai', 'm')).toBe(500_000);
  });

  it('preserves an unreadable preferences file instead of overwriting it', () => {
    fs.writeFileSync(PREFS, '{broken');
    expect(readModelContextLimit('codex', 'openai', 'm')).toBeNull();
    expect(() => writeModelContextLimit('codex', 'openai', 'm', 272_000)).toThrow();
    expect(fs.readFileSync(PREFS, 'utf8')).toBe('{broken');
  });

  it('整体 reset 清空全部 override', () => {
    writeModelContextLimit('codex', 'xd', 'a', 100_000);
    writeModelContextLimit('claude-code', 'anthropic', 'b', 200_000);
    resetModelContextLimits();
    expect(readModelContextLimits()).toEqual({});
    expect(fs.existsSync(PREFS)).toBe(false);
  });
});

afterEach(() => vi.restoreAllMocks());

afterAll(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

describe('atomic context edits', () => {
  it('writes all harness aliases together and reset deletes only those overrides', () => {
    resetModelContextLimits();
    const targets = [
      { agent: 'codex' as const, providerId: 'openai', modelId: 'gpt-6' },
      { agent: 'claude-code' as const, providerId: 'openai', modelId: 'chatgpt/gpt-6' },
    ];
    writeModelContextLimit('pi', 'other', 'gpt-6', 200_000);
    writeModelContextLimits(targets, 500_000);
    for (const target of targets)
      expect(readModelContextLimit(target.agent, target.providerId, target.modelId)).toBe(500_000);
    expect(() =>
      writeModelContextLimits([...targets, { ...targets[0], modelId: '' }], 300_000),
    ).toThrow();
    expect(readModelContextLimit('codex', 'openai', 'gpt-6')).toBe(500_000);
    writeModelContextLimits(targets, null);
    expect(Object.keys(readModelContextLimits())).toHaveLength(1);
    expect(readModelContextLimit('pi', 'other', 'gpt-6')).toBe(200_000);
  });
});

vi.mock('../../ownerContext.js', () => ({
  activeDataOwnerId: () => ownerId,
  ownerGeneration: () => 1,
  isOwnerBoundaryPending: () => false,
  hasCommittedOwner: () => Boolean(ownerId),
  ownerScopedPath: (...parts: string[]) => path.join(tempRoot, ownerId, ...parts),
}));
