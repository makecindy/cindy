import { describe, it, expect, vi, beforeEach } from 'vitest';
import { sharedTaskGuestPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { DEVICE_LINK_RECONCILIATION_PROBE_MARKER } from '@cindy/maker-shared/device-link-contract';

vi.mock('electron', () => ({
  app: {
    getAppPath: () => '/tmp/cindy-mirror-cache-test/app',
    getPath: () => '/tmp/cindy-mirror-cache-test',
    getVersion: () => '0.0.0-test',
  },
  ipcMain: { handle: vi.fn() },
  powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
}));
const loggerWarn = vi.hoisted(() => vi.fn());
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: loggerWarn, error: vi.fn() }),
}));

vi.mock('../mirrorCachePurgeQueue', () => ({
  enqueuePurge: vi.fn(async () => undefined),
  hasPendingPurgeRecords: async (): Promise<boolean> => {
    purgeChecks += 1;
    onPurgeCheck?.(purgeChecks);
    return pendingPurges > 0;
  },
}));
vi.mock('../../appSessionState', () => ({
  getDataOwnerLifetime: () => 0,
  getActiveAppSession: () => ({ dataOwnerId: ownerKey, generation: ownerGeneration }),
  onAppSessionInvalidated: () => () => {},
  activeOwnerScopeKey: (): string => `cloud:${ownerKey}:${ownerGeneration}`,
  isAppSessionBoundaryPending: (): boolean => false,
  ownerScopedUserDataPath: (...parts: string[]): string =>
    ['/data/owners', ownerKey, ...parts].join('/'),
}));

import {
  handleInvoke,
  handleMirrorCacheClear,
  handleMirrorCacheGetMessages,
  handleMirrorCacheGetSessionList,
  handleMirrorCachePutMessages,
  handleMirrorCachePutSessionList,
  type DeviceLinkIpcDeps,
} from '../ipc';
import { MirrorCachePurgeError, type MirrorCache } from '../mirrorCacheStore';

function fakeCache() {
  return {
    readMessages: vi.fn(async () => [{ id: 'm1' }]),
    readMessagesWithInvalidation: vi.fn(async () => ({
      messages: [{ id: 'm1' }],
      invalidation: 3,
      ownerRoot: '/data/owners/owner-a/device-link-mirror-cache',
      accountCounter: 0,
    })),
    writeMessages: vi.fn(async () => ({ invalidation: 3 })),
    readSessionList: vi.fn(async () => [{ deviceId: 'dev-1', deviceName: 'Mac', sessions: [] }]),
    readSessionListWithInvalidation: vi.fn(async () => ({
      devices: [{ deviceId: 'dev-1', deviceName: 'Mac', sessions: [] }],
      ownerRoot: '/data/owners/owner-a/device-link-mirror-cache',
      accountCounter: 0,
    })),
    writeSessionList: vi.fn(async () => undefined),
    readRemoteSessionSwitchIndex: vi.fn(async () => []),
    captureRemoteSessionSwitchWriteContext: vi.fn(async () => ({
      ownerRoot: '/data/owners/owner-a/device-link-mirror-cache',
      accountCounter: 0,
      deviceCounter: 0,
      purgeAllEpoch: 0,
      deviceGeneration: 0,
      requestSeq: 1,
      focusAt: 1000,
    })),
    upsertRemoteSessionSwitchEntries: vi.fn(
      async (_deviceId: string, sessions: readonly { id?: string }[]) => {
        const ids = sessions
          .map((item) => item?.id)
          .filter((value): value is string => typeof value === 'string' && value.length > 0);
        return { written: true, persistedIds: ids, changedIds: ids };
      },
    ),
    hydrateRemoteWorkerLeadSessionId: vi.fn(async () => true),
    removeRemoteSessionSwitchEntries: vi.fn(
      async (_deviceId: string, sessionIds: readonly string[]) => ({
        written: true,
        removedIds: [...sessionIds],
      }),
    ),
    clearDevice: vi.fn(async () => undefined),
    clearAll: vi.fn(async () => undefined),
  } satisfies Record<keyof MirrorCache, unknown> as unknown as MirrorCache & {
    readMessages: ReturnType<typeof vi.fn>;
    readMessagesWithInvalidation: ReturnType<typeof vi.fn>;
    writeMessages: ReturnType<typeof vi.fn>;
    readSessionList: ReturnType<typeof vi.fn>;
    readSessionListWithInvalidation: ReturnType<typeof vi.fn>;
    writeSessionList: ReturnType<typeof vi.fn>;
    readRemoteSessionSwitchIndex: ReturnType<typeof vi.fn>;
    captureRemoteSessionSwitchWriteContext: ReturnType<typeof vi.fn>;
    upsertRemoteSessionSwitchEntries: ReturnType<typeof vi.fn>;
    hydrateRemoteWorkerLeadSessionId: ReturnType<typeof vi.fn>;
    removeRemoteSessionSwitchEntries: ReturnType<typeof vi.fn>;
    clearDevice: ReturnType<typeof vi.fn>;
    clearAll: ReturnType<typeof vi.fn>;
  };
}

let cache: ReturnType<typeof fakeCache>;
let pendingPurges = 0;
let purgeChecks = 0;
let onPurgeCheck: ((call: number) => void) | null = null;
let ownerKey = 'owner-a';
let ownerGeneration = 1;

beforeEach(() => {
  cache = fakeCache();
  loggerWarn.mockClear();
  pendingPurges = 0;
  purgeChecks = 0;
  onPurgeCheck = null;
  ownerKey = 'owner-a';
  ownerGeneration = 1;
});

describe('messages get / put', () => {
  it('读:只向 renderer 返回 opaque owner token,不暴露 store 绝对路径', async () => {
    const result = await handleMirrorCacheGetMessages(cache, 'dev-1', 'sess-1');
    expect(result).toEqual({
      messages: [{ id: 'm1' }],
      invalidation: 3,
      ownerToken: expect.any(String),
      accountCounter: 0,
    });
    expect(result.ownerToken).not.toContain('/');
    expect(result.ownerToken).not.toBe('/data/owners/owner-a/device-link-mirror-cache');
    expect(cache.readMessagesWithInvalidation).toHaveBeenCalledWith('dev-1', 'sess-1');
  });

  it('缺 deviceId / sessionId → INVALID_PARAMS,不碰 store', async () => {
    await expect(handleMirrorCacheGetMessages(cache, '', 'sess-1')).rejects.toThrow(
      /INVALID_PARAMS/,
    );
    await expect(handleMirrorCachePutMessages(cache, 'dev-1', undefined, [])).rejects.toThrow(
      /INVALID_PARAMS/,
    );
    expect(cache.readMessagesWithInvalidation).not.toHaveBeenCalled();
    expect(cache.writeMessages).not.toHaveBeenCalled();
  });

  it('messages 非数组 → INVALID_PARAMS', async () => {
    await expect(
      handleMirrorCachePutMessages(cache, 'dev-1', 'sess-1', { nope: true }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    expect(cache.writeMessages).not.toHaveBeenCalled();
  });

  it('超量数组在 main 侧截断到上限,且保留最新的那批(页是 newest-first → 取前 N)', async () => {
    const rows = Array.from({ length: 900 }, (_, i) => ({ id: `m${i}` }));
    await handleMirrorCachePutMessages(cache, 'dev-1', 'sess-1', rows);
    const passed = cache.writeMessages.mock.calls[0]?.[2] as Array<{ id: string }>;
    expect(passed.length).toBe(500);
    expect(passed[0]?.id).toBe('m0');
    expect(passed.at(-1)?.id).toBe('m499');
  });

  it('空数组照常透传(空 = 清掉该条缓存,是有意义的写)', async () => {
    await handleMirrorCachePutMessages(cache, 'dev-1', 'sess-1', []);
    expect(cache.writeMessages).toHaveBeenCalledWith(
      'dev-1',
      'sess-1',
      [],
      undefined,
      undefined,
      undefined,
    );
  });

  it('作废计数 / 账号代际只接受非负整数,opaque token 验证后才还原内部 root', async () => {
    const { ownerToken } = await handleMirrorCacheGetMessages(cache, 'dev-1', 'sess-1');
    const owner = '/data/owners/owner-a/device-link-mirror-cache';
    for (const [invalidation, account] of [
      [-1, -1],
      [1.5, 2.5],
      [Number.NaN, Number.POSITIVE_INFINITY],
    ]) {
      cache.writeMessages.mockClear();
      await handleMirrorCachePutMessages(
        cache,
        'dev-1',
        'sess-1',
        [{ id: 'm1' }],
        undefined,
        invalidation,
        ownerToken,
        account,
      );
      expect(cache.writeMessages).toHaveBeenCalledWith(
        'dev-1',
        'sess-1',
        [{ id: 'm1' }],
        undefined,
        owner,
        undefined,
      );
    }

    cache.writeMessages.mockClear();
    await handleMirrorCachePutMessages(
      cache,
      'dev-1',
      'sess-1',
      [{ id: 'm1' }],
      undefined,
      7,
      ownerToken,
      3,
    );
    expect(cache.writeMessages).toHaveBeenCalledWith(
      'dev-1',
      'sess-1',
      [{ id: 'm1' }],
      7,
      owner,
      3,
    );

    cache.writeMessages.mockClear();
    await handleMirrorCachePutMessages(
      cache,
      'dev-1',
      'sess-1',
      [{ id: 'm1' }],
      undefined,
      7,
      owner,
      3,
    );
    expect(cache.writeMessages.mock.calls[0]?.[4]).toBeUndefined();
  });
});

describe('payload 有界校验', () => {
  it('单条超字节上限 → 丢弃那一条,其余照常写入', async () => {
    const fat = { id: 'fat', clientId: 'c-fat', content: 'x'.repeat(600 * 1024) };
    const slim = { id: 'slim', clientId: 'c-slim', content: 'ok' };
    await handleMirrorCachePutMessages(cache, 'dev-1', 'sess-1', [fat, slim]);
    const passed = cache.writeMessages.mock.calls[0]?.[2] as Array<{ id: string }>;
    expect(passed.map((m) => m.id)).toEqual(['slim']);
  });

  it('整批超总字节预算 → 到顶即停,不继续吃后面的条目', async () => {
    const items = Array.from({ length: 40 }, (_, i) => ({
      id: `m${i}`,
      clientId: `c-${i}`,
      content: 'y'.repeat(400 * 1024),
    }));
    await handleMirrorCachePutMessages(cache, 'dev-1', 'sess-1', items);
    const passed = cache.writeMessages.mock.calls[0]?.[2] as unknown[];
    expect(passed.length).toBeGreaterThan(0);
    expect(passed.length).toBeLessThan(items.length);
  });

  it('病态深嵌套 → 在序列化之前就被丢掉', async () => {
    let deep: Record<string, unknown> = { id: 'deep', clientId: 'c-deep' };
    for (let i = 0; i < 200; i += 1) deep = { id: 'deep', clientId: 'c-deep', nested: deep };
    const slim = { id: 'slim', clientId: 'c-slim', content: 'ok' };
    await handleMirrorCachePutMessages(cache, 'dev-1', 'sess-1', [deep, slim]);
    const passed = cache.writeMessages.mock.calls[0]?.[2] as Array<{ id: string }>;
    expect(passed.map((m) => m.id)).toEqual(['slim']);
  });

  it('超宽对象(节点数爆炸)同样被丢掉', async () => {
    const wide: Record<string, unknown> = { id: 'wide', clientId: 'c-wide' };
    for (let i = 0; i < 30_000; i += 1) wide[`k${i}`] = i;
    await handleMirrorCachePutMessages(cache, 'dev-1', 'sess-1', [wide]);
    expect(cache.writeMessages.mock.calls[0]?.[2]).toEqual([]);
  });

  it('循环引用不会让 handler 抛错(丢弃那条即可)', async () => {
    const cyclic: Record<string, unknown> = { id: 'cyc', clientId: 'c-cyc' };
    cyclic.self = cyclic;
    await expect(handleMirrorCachePutMessages(cache, 'dev-1', 'sess-1', [cyclic])).resolves.toEqual(
      { ok: true, invalidation: 3 },
    );
    expect(cache.writeMessages.mock.calls[0]?.[2]).toEqual([]);
  });

  it('外层设备数组先截断再 map:上限之外的元素完全不被触碰', async () => {
    const devices: unknown[] = Array.from({ length: 64 }, (_, i) => ({
      deviceId: `dev-${i}`,
      deviceName: `d${i}`,
      sessions: [],
    }));
    for (let i = 0; i < 500; i += 1) {
      devices.push({
        deviceId: `overflow-${i}`,
        get sessions(): unknown[] {
          throw new Error('must not touch devices beyond the cap');
        },
      });
    }
    await expect(handleMirrorCachePutSessionList(cache, devices)).resolves.toEqual({ ok: true });
    expect((cache.writeSessionList.mock.calls[0]?.[0] as unknown[]).length).toBe(64);
  });

  it('每台设备的 sessions 数组先按入站扫描上限截断再收敛到落盘上限(上限之外的元素完全不被触碰)', async () => {
    const sessions: unknown[] = Array.from({ length: 500 }, (_, i) => ({
      id: `s${i}`,
      status: 'active',
    }));
    for (let i = 0; i < 4_500; i += 1) {
      sessions.push({
        get id(): string {
          throw new Error('must not touch sessions beyond the inbound scan cap');
        },
        status: 'active',
      });
    }
    const devices = [{ deviceId: 'dev-1', deviceName: 'Mac', sessions }];
    await expect(handleMirrorCachePutSessionList(cache, devices)).resolves.toEqual({ ok: true });
    const passed = cache.writeSessionList.mock.calls[0]?.[0] as Array<{ sessions: unknown[] }>;
    expect(passed[0].sessions.length).toBe(100);
  });
});

describe('待清未清时读路径不命中', () => {
  it('purge 队列仍有待清条目 → 读消息 / 读列表都返回空,不碰 store', async () => {
    pendingPurges = 1;
    await expect(handleMirrorCacheGetMessages(cache, 'dev-1', 'sess-1')).resolves.toEqual({
      messages: [],
    });
    await expect(handleMirrorCacheGetSessionList(cache)).resolves.toEqual({ devices: [] });
    expect(cache.readMessagesWithInvalidation).not.toHaveBeenCalled();
    expect(cache.readSessionList).not.toHaveBeenCalled();
  });

  it('队列干净 → 照常命中', async () => {
    pendingPurges = 0;
    await expect(handleMirrorCacheGetMessages(cache, 'dev-1', 'sess-1')).resolves.toEqual({
      messages: [{ id: 'm1' }],
      invalidation: 3,
      ownerToken: expect.any(String),
      accountCounter: 0,
    });
  });
});

describe('标量体积在序列化之前就被卡住', () => {
  it('单条里的超大字符串被丢弃(不进序列化)', async () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const fat = { id: 'fat', clientId: 'c-fat', content: 'x'.repeat(2 * 1024 * 1024) };
      const slim = { id: 'slim', clientId: 'c-slim', content: 'ok' };
      await handleMirrorCachePutMessages(cache, 'dev-1', 'sess-1', [fat, slim]);
      const passed = cache.writeMessages.mock.calls[0]?.[2] as Array<{ id: string }>;
      expect(passed.map((m) => m.id)).toEqual(['slim']);
      const stringified = stringifySpy.mock.calls.map(([arg]) => arg);
      expect(stringified).not.toContain(fat);
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it('超长键名同样计入预算,且同样不进序列化', async () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const wideKey: Record<string, unknown> = { id: 'k', clientId: 'c-k' };
      wideKey['k'.repeat(2 * 1024 * 1024)] = 1;
      await handleMirrorCachePutMessages(cache, 'dev-1', 'sess-1', [wideKey]);
      expect(cache.writeMessages.mock.calls[0]?.[2]).toEqual([]);
      expect(stringifySpy.mock.calls.map(([arg]) => arg)).not.toContain(wideKey);
    } finally {
      stringifySpy.mockRestore();
    }
  });
});

describe('读完成之后又有待清记录', () => {
  it('读期间被登记待清 → 丢弃结果', async () => {
    cache.readMessagesWithInvalidation.mockImplementationOnce(async () => {
      pendingPurges = 1;
      return { messages: [{ id: 'm1' }], invalidation: 3 };
    });
    await expect(handleMirrorCacheGetMessages(cache, 'dev-1', 'sess-1')).resolves.toEqual({
      messages: [],
    });
  });

  it('读列表期间被登记待清 → 丢弃结果', async () => {
    cache.readSessionListWithInvalidation.mockImplementationOnce(async () => {
      pendingPurges = 1;
      return {
        devices: [{ deviceId: 'dev-1', deviceName: 'Mac', sessions: [] }],
        ownerRoot: '/data/owners/owner-a/device-link-mirror-cache',
        accountCounter: 0,
      };
    });
    await expect(handleMirrorCacheGetSessionList(cache)).resolves.toEqual({ devices: [] });
  });
});

describe('读期间账号边界推进', () => {
  it('读消息期间 owner 变了 → 丢弃结果,返回空', async () => {
    cache.readMessagesWithInvalidation.mockImplementationOnce(async () => {
      ownerKey = 'owner-b';
      return { messages: [{ id: 'm1' }], invalidation: 3 };
    });
    await expect(handleMirrorCacheGetMessages(cache, 'dev-1', 'sess-1')).resolves.toEqual({
      messages: [],
    });
  });

  it('读列表期间 owner 变了 → 丢弃结果,返回空', async () => {
    cache.readSessionListWithInvalidation.mockImplementationOnce(async () => {
      ownerKey = 'owner-b';
      return {
        devices: [{ deviceId: 'dev-1', deviceName: 'Mac', sessions: [] }],
        ownerRoot: '/data/owners/owner-b/device-link-mirror-cache',
        accountCounter: 0,
      };
    });
    await expect(handleMirrorCacheGetSessionList(cache)).resolves.toEqual({ devices: [] });
  });

  it('最终 purge 检查的 await 期间 A→B → 返回前最后安全门丢弃消息与列表', async () => {
    onPurgeCheck = (call) => {
      if (call === 2) {
        ownerKey = 'owner-b';
        ownerGeneration = 2;
      }
    };
    await expect(handleMirrorCacheGetMessages(cache, 'dev-1', 'sess-1')).resolves.toEqual({
      messages: [],
    });

    ownerKey = 'owner-a';
    ownerGeneration = 1;
    purgeChecks = 0;
    onPurgeCheck = (call) => {
      if (call === 2) {
        ownerKey = 'owner-b';
        ownerGeneration = 2;
      }
    };
    await expect(handleMirrorCacheGetSessionList(cache)).resolves.toEqual({ devices: [] });
  });

  it('最终 purge 检查期间 A→B→A:root 相同但 generation 已变 → 仍丢弃', async () => {
    onPurgeCheck = (call) => {
      if (call === 2) {
        ownerKey = 'owner-b';
        ownerGeneration = 2;
        ownerKey = 'owner-a';
        ownerGeneration = 3;
      }
    };
    await expect(handleMirrorCacheGetMessages(cache, 'dev-1', 'sess-1')).resolves.toEqual({
      messages: [],
    });
  });

  it('A→B→A ABA:首尾 root 相同但 store 读自 B root → 消息与列表都丢弃', async () => {
    cache.readMessagesWithInvalidation.mockImplementationOnce(async () => {
      ownerKey = 'owner-b';
      const result = {
        messages: [{ id: 'secret-b' }],
        invalidation: 3,
        ownerRoot: '/data/owners/owner-b/device-link-mirror-cache',
        accountCounter: 0,
      };
      ownerKey = 'owner-a';
      return result;
    });
    await expect(handleMirrorCacheGetMessages(cache, 'dev-1', 'sess-1')).resolves.toEqual({
      messages: [],
    });

    cache.readSessionListWithInvalidation.mockImplementationOnce(async () => {
      ownerKey = 'owner-b';
      const result = {
        devices: [{ deviceId: 'dev-b', deviceName: 'Bob Mac', sessions: [] }],
        ownerRoot: '/data/owners/owner-b/device-link-mirror-cache',
        accountCounter: 0,
      };
      ownerKey = 'owner-a';
      return result;
    });
    await expect(handleMirrorCacheGetSessionList(cache)).resolves.toEqual({ devices: [] });
  });

  it('owner 没变 → 照常返回(并带回 opaque token / 账号代际供回写比对)', async () => {
    await expect(handleMirrorCacheGetSessionList(cache)).resolves.toEqual({
      devices: [{ deviceId: 'dev-1', deviceName: 'Mac', sessions: [] }],
      ownerToken: expect.any(String),
      accountCounter: 0,
    });
  });

  it('switch-index 含同账号 worker 时随 getSessionList 带回 switchIndexWorkerLeads 并排除跨账号 peer', async () => {
    cache.readRemoteSessionSwitchIndex.mockResolvedValueOnce([
      {
        deviceId: 'dev-1',
        entries: [
          {
            id: 'worker-1',
            source: 'desktop',
            orcaRole: 'worker',
            orcaLeadSessionId: 'lead-1',
            activityAt: 100,
          },
          {
            id: 'plain-1',
            source: 'desktop',
            orcaRole: null,
            orcaLeadSessionId: null,
            activityAt: 100,
          },
        ],
      },
      {
        deviceId: sharedTaskHostPeer('task-1', 'peer-1'),
        entries: [
          {
            id: 'scoped-worker',
            source: 'desktop',
            orcaRole: 'worker',
            orcaLeadSessionId: 'lead-scoped',
            activityAt: 100,
          },
        ],
      },
    ]);
    await expect(handleMirrorCacheGetSessionList(cache)).resolves.toEqual({
      devices: [{ deviceId: 'dev-1', deviceName: 'Mac', sessions: [] }],
      ownerToken: expect.any(String),
      accountCounter: 0,
      switchIndexWorkerLeads: {
        'dev-1': { 'worker-1': 'lead-1' },
      },
    });
  });
});

describe('标量 id 长度上界', () => {
  const longPeers = [
    sharedTaskHostPeer('task-1', '\\'.repeat(128)),
    sharedTaskGuestPeer('task-1', 'member-1', '\u0000'.repeat(128)),
  ];

  it.each(longPeers)('long scoped device key %# supports message read/write and device cleanup', async (deviceId) => {
    expect(deviceId.length).toBeGreaterThan(256);
    const messages = [{ id: 'm1', clientId: 'c1', content: 'cached' }];
    await expect(handleMirrorCacheGetMessages(cache, deviceId, 'sess-1')).resolves.toMatchObject({
      messages: [{ id: 'm1' }],
    });
    expect(cache.readMessagesWithInvalidation).toHaveBeenCalledWith(deviceId, 'sess-1');
    await expect(handleMirrorCachePutMessages(cache, deviceId, 'sess-1', messages)).resolves.toMatchObject({ ok: true });
    expect(cache.writeMessages).toHaveBeenCalledWith(
      deviceId, 'sess-1', messages, undefined, undefined, undefined,
    );
    await expect(handleMirrorCacheClear(cache, deviceId)).resolves.toEqual({ ok: true });
    expect(cache.clearDevice).toHaveBeenCalledWith(deviceId);
    expect(cache.clearAll).not.toHaveBeenCalled();
  });

  it.each(longPeers)('long scoped device key %# is preserved in session list persistence', async (deviceId) => {
    const devices = [{ deviceId, deviceName: 'Shared host', sessions: [{ id: 's1', status: 'active' }] }];
    await handleMirrorCachePutSessionList(cache, devices);
    expect(cache.writeSessionList).toHaveBeenCalledWith(devices, undefined, undefined);
  });

  it.each(longPeers)('long scoped key %# does not bypass the session ID limit', async (sessionId) => {
    await expect(handleMirrorCacheGetMessages(cache, 'dev-1', sessionId)).rejects.toThrow(/INVALID_PARAMS/);
    await expect(handleMirrorCachePutMessages(cache, 'dev-1', sessionId, [])).rejects.toThrow(/INVALID_PARAMS/);
    expect(cache.readMessagesWithInvalidation).not.toHaveBeenCalled();
    expect(cache.writeMessages).not.toHaveBeenCalled();
  });

  it.each([
    'x'.repeat(300),
    longPeers[0] + '~',
    longPeers[0].padEnd(2049, '~'),
  ])('invalid or oversized device key %# stays rejected by every cache entry point', async (deviceId) => {
    await expect(handleMirrorCacheGetMessages(cache, deviceId, 'sess-1')).rejects.toThrow(/INVALID_PARAMS/);
    await expect(handleMirrorCachePutMessages(cache, deviceId, 'sess-1', [])).rejects.toThrow(/INVALID_PARAMS/);
    await expect(handleMirrorCacheClear(cache, deviceId)).rejects.toThrow(/INVALID_PARAMS/);
    expect(cache.readMessagesWithInvalidation).not.toHaveBeenCalled();
    expect(cache.writeMessages).not.toHaveBeenCalled();
    expect(cache.clearDevice).not.toHaveBeenCalled();
    await handleMirrorCachePutSessionList(cache, [{ deviceId, deviceName: 'Invalid', sessions: [] }]);
    expect(cache.writeSessionList).toHaveBeenCalledWith(
      [{ deviceName: 'Invalid', sessions: [] }], undefined, undefined,
    );
  });

  it('超长 deviceId / sessionId → INVALID_PARAMS,不碰 store', async () => {
    const long = 'x'.repeat(300);
    await expect(handleMirrorCacheGetMessages(cache, long, 'sess-1')).rejects.toThrow(
      /INVALID_PARAMS/,
    );
    await expect(handleMirrorCachePutMessages(cache, 'dev-1', long, [])).rejects.toThrow(
      /INVALID_PARAMS/,
    );
    await expect(handleMirrorCacheClear(cache, long)).rejects.toThrow(/INVALID_PARAMS/);
    expect(cache.readMessagesWithInvalidation).not.toHaveBeenCalled();
    expect(cache.writeMessages).not.toHaveBeenCalled();
    expect(cache.clearDevice).not.toHaveBeenCalled();
  });

  it('正常长度的 id 照常放行', async () => {
    await expect(handleMirrorCacheGetMessages(cache, 'dev-1', 'sess-1')).resolves.toBeTruthy();
  });
});

describe('清理失败登记重试', () => {
  it('空写删除失败 → 登记进 purge 队列,IPC 仍返回 ok', async () => {
    const stuck = ['/data/owners/x/device-link-mirror-cache/messages/a.json'];
    cache.writeMessages.mockRejectedValueOnce(
      new MirrorCachePurgeError('/data/owners/x/device-link-mirror-cache', stuck, null),
    );
    const enqueue = vi.fn(async () => undefined);

    await expect(
      handleMirrorCachePutMessages(cache, 'dev-1', 'sess-1', [], enqueue),
    ).resolves.toEqual({ ok: true });

    expect(enqueue).toHaveBeenCalledWith('/data/owners/x/device-link-mirror-cache', stuck, [], []);
  });

  it('列表快照的删除类失败 → 登记进 purge 队列,IPC 仍返回 ok', async () => {
    const stuck = ['/data/owners/x/device-link-mirror-cache/session-list.json'];
    cache.writeSessionList.mockRejectedValueOnce(
      new MirrorCachePurgeError('/data/owners/x/device-link-mirror-cache', stuck, null),
    );
    const enqueue = vi.fn(async () => undefined);

    await expect(handleMirrorCachePutSessionList(cache, [], enqueue)).resolves.toEqual({
      ok: true,
    });

    expect(enqueue).toHaveBeenCalledWith('/data/owners/x/device-link-mirror-cache', stuck, [], []);
  });

  it('写入的非 purge 类错误照常抛出', async () => {
    cache.writeMessages.mockRejectedValueOnce(new Error('disk on fire'));
    await expect(
      handleMirrorCachePutMessages(cache, 'dev-1', 'sess-1', [], async () => undefined),
    ).rejects.toThrow(/disk on fire/);
  });
});

describe('session list get / put', () => {
  it('读:包成 { devices } 并只带 opaque owner token / 账号代际', async () => {
    const result = await handleMirrorCacheGetSessionList(cache);
    expect(result).toEqual({
      devices: [{ deviceId: 'dev-1', deviceName: 'Mac', sessions: [] }],
      ownerToken: expect.any(String),
      accountCounter: 0,
    });
    expect(result.ownerToken).not.toContain('/');
  });

  it('devices 非数组 → INVALID_PARAMS', async () => {
    await expect(handleMirrorCachePutSessionList(cache, 'nope')).rejects.toThrow(/INVALID_PARAMS/);
    expect(cache.writeSessionList).not.toHaveBeenCalled();
  });

  it('超量设备数组截断到上限', async () => {
    const devices = Array.from({ length: 100 }, (_, i) => ({
      deviceId: `dev-${i}`,
      deviceName: `d${i}`,
      sessions: [],
    }));
    await handleMirrorCachePutSessionList(cache, devices);
    expect((cache.writeSessionList.mock.calls[0]?.[0] as unknown[]).length).toBe(64);
  });

  it('先投影会话字段再做预算,未缓存的大字段不会阻塞有效会话', async () => {
    await handleMirrorCachePutSessionList(cache, [
      {
        deviceId: 'dev-1',
        deviceName: 'Mac',
        projectAliases: { platform: 'darwin', aliases: [{ projectKey: 'local:/repo', alias: 'Team' }], settingsSupported: true },
        sessions: [{
          id: 's1',
          status: 'active',
          title: 'Keep me',
          summary: 'x'.repeat(600 * 1024),
          extraRuntimeState: { nested: 'also ignored' },
        }],
      },
    ]);

    expect(cache.writeSessionList).toHaveBeenCalledWith(
      [{
        deviceId: 'dev-1',
        deviceName: 'Mac',
        projectAliases: { platform: 'darwin', aliases: [{ projectKey: 'local:/repo', alias: 'Team' }] },
        sessions: [{ id: 's1', status: 'active', title: 'Keep me' }],
      }],
      undefined,
      undefined,
    );
  });

  it('冷启动快照保留合法 projectAliases.icons 与 settingsVersion，并剥离非法图标与编辑能力字段', async () => {
    const validBlob = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    await handleMirrorCachePutSessionList(cache, [
      {
        deviceId: 'dev-1',
        deviceName: 'Mac',
        projectAliases: {
          platform: 'darwin',
          aliases: [{ projectKey: 'local:/repo', alias: 'Team' }],
          icons: {
            'local:/repo': validBlob,
            'local:/emoji': '🚀',
            'local:/invalid-data': 'data:image/png;base64,AAAA',
            'local:/invalid-hash': 'cindy-media://blobs/not-a-hash.png',
            'local:/non-string': 123,
          },
          settingsVersion: 2,
          settingsSupported: true,
          ownerStamp: 'owner-secret',
        },
        sessions: [{ id: 's1', status: 'active', title: 'Keep me' }],
      },
      {
        deviceId: 'dev-2',
        deviceName: 'Linux',
        projectAliases: {
          platform: 'linux',
          aliases: [],
          settingsVersion: 0,
        },
        sessions: [{ id: 's2', status: 'active', title: 'No version' }],
      },
    ]);

    expect(cache.writeSessionList).toHaveBeenCalledWith(
      [
        {
          deviceId: 'dev-1',
          deviceName: 'Mac',
          projectAliases: {
            platform: 'darwin',
            aliases: [{ projectKey: 'local:/repo', alias: 'Team' }],
            icons: {
              'local:/repo': validBlob,
              'local:/emoji': '🚀',
            },
            settingsVersion: 2,
          },
          sessions: [{ id: 's1', status: 'active', title: 'Keep me' }],
        },
        {
          deviceId: 'dev-2',
          deviceName: 'Linux',
          sessions: [{ id: 's2', status: 'active', title: 'No version' }],
        },
      ],
      undefined,
      undefined,
    );
  });

  it('列表账号代际只接受非负整数,opaque token 验证后才还原内部 root', async () => {
    const devices = [{ deviceId: 'dev-1', deviceName: 'Mac', sessions: [] }];
    const { ownerToken } = await handleMirrorCacheGetSessionList(cache);
    const owner = '/data/owners/owner-a/device-link-mirror-cache';
    for (const account of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      cache.writeSessionList.mockClear();
      await handleMirrorCachePutSessionList(cache, devices, undefined, ownerToken, account);
      expect(cache.writeSessionList).toHaveBeenCalledWith(devices, owner, undefined);
    }

    cache.writeSessionList.mockClear();
    await handleMirrorCachePutSessionList(cache, devices, undefined, ownerToken, 3);
    expect(cache.writeSessionList).toHaveBeenCalledWith(devices, owner, 3);
  });

  it('500 条真实体量乱序会话总计超 512KB 时不整台丢弃，按活跃度收敛保留最新 100 条且不触发告警', async () => {
    const archived = Array.from({ length: 400 }, (_, i) => ({
      id: `archived-${i}`,
      userId: 'user-owner-1234567890',
      status: 'archived',
      title: `历史归档任务 ${i} ${'标题内容'.repeat(20)}`,
      preview: `历史预览摘要 ${i} ${'正文片段'.repeat(25)}`,
      workingDir: `/Users/dev/workspace/project-${i % 10}/subpath/very-long-directory-name`,
      projectDir: `/Users/dev/workspace/project-${i % 10}`,
      worktreePath: `/Users/dev/workspace/project-${i % 10}/.cindy-worktrees/wt-${i}`,
      workspaceKind: 'project',
      model: 'claude-sonnet-5-5',
      effort: 'high',
      permissionMode: 'default',
      agentKind: 'cc',
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      lastActivityAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    }));
    const active = Array.from({ length: 100 }, (_, i) => ({
      id: `active-${i}`,
      userId: 'user-owner-1234567890',
      status: 'active',
      title: `活跃主力任务 ${i} ${'标题内容'.repeat(20)}`,
      preview: `最新进展预览 ${i} ${'正文片段'.repeat(25)}`,
      workingDir: `/Users/dev/workspace/active-${i % 5}/subpath/very-long-directory-name`,
      projectDir: `/Users/dev/workspace/active-${i % 5}`,
      worktreePath: `/Users/dev/workspace/active-${i % 5}/.cindy-worktrees/wt-${i}`,
      workspaceKind: 'project',
      model: 'claude-opus-5-5',
      effort: 'high',
      permissionMode: 'default',
      agentKind: 'acp',
      providerId: 'acp-plugin:example:agent',
      agentDeviceId: 'dev-1',
      createdAt: new Date(Date.UTC(2026, 5, 1, 0, 0, i)).toISOString(),
      updatedAt: new Date(Date.UTC(2026, 5, 1, 0, 0, i)).toISOString(),
      lastActivityAt: new Date(Date.UTC(2026, 5, 1, 0, 0, i)).toISOString(),
    }));
    const rawSessions = [...archived, ...active];
    expect(Buffer.byteLength(JSON.stringify(rawSessions), 'utf8')).toBeGreaterThan(512 * 1024);

    await handleMirrorCachePutSessionList(cache, [
      { deviceId: 'dev-heavy', deviceName: 'MacBook Pro', sessions: rawSessions },
    ]);

    const passed = cache.writeSessionList.mock.calls[0]?.[0] as Array<{
      deviceId: string;
      sessions: Array<{ id: string; status: string; providerId?: string }>;
    }>;
    expect(passed).toHaveLength(1);
    expect(passed[0].deviceId).toBe('dev-heavy');
    expect(passed[0].sessions).toHaveLength(100);
    expect(passed[0].sessions[0].id).toBe('active-99');
    expect(passed[0].sessions[99].id).toBe('active-0');
    expect(passed[0].sessions[0].providerId).toBe('acp-plugin:example:agent');
    expect(Buffer.byteLength(JSON.stringify(passed[0]), 'utf8')).toBeLessThanOrEqual(512 * 1024);
    expect(loggerWarn).not.toHaveBeenCalled();
  });

  it('100 条高体量合法会话合计仍超 512KB 时按单设备字节预算收敛，不整台丢弃', async () => {
    const bulkySessions = Array.from({ length: 100 }, (_, i) => ({
      id: `bulky-${i}`,
      status: 'active',
      title: '中'.repeat(240),
      preview: '文'.repeat(240),
      workingDir: `/Users/dev/${'目录'.repeat(120)}`,
      projectDir: `/Users/dev/${'项目路径'.repeat(400)}`,
      worktreePath: `/Users/dev/${'工作树'.repeat(100)}`,
      model: 'm'.repeat(240),
      updatedAt: new Date(Date.UTC(2026, 5, 1, 0, 0, i)).toISOString(),
    }));
    expect(Buffer.byteLength(JSON.stringify(bulkySessions), 'utf8')).toBeGreaterThan(512 * 1024);

    await handleMirrorCachePutSessionList(cache, [
      { deviceId: 'dev-bulky', deviceName: 'Mac Mini', sessions: bulkySessions },
    ]);

    const passed = cache.writeSessionList.mock.calls[0]?.[0] as Array<{
      deviceId: string;
      sessions: Array<{ id: string }>;
    }>;
    expect(passed).toHaveLength(1);
    expect(passed[0].deviceId).toBe('dev-bulky');
    expect(passed[0].sessions.length).toBeGreaterThan(0);
    expect(passed[0].sessions.length).toBeLessThan(100);
    expect(passed[0].sessions[0].id).toBe('bulky-99');
    expect(Buffer.byteLength(JSON.stringify(passed[0]), 'utf8')).toBeLessThanOrEqual(512 * 1024);
    expect(loggerWarn).not.toHaveBeenCalled();
  });

  it('单条恶意/超大 session 仅丢该条（不进序列化），不连坐整台设备', async () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const parseSpy = vi.spyOn(JSON, 'parse');
    const arrayFromSpy = vi.spyOn(Array, 'from');
    try {
      const hugeFieldSession = {
        id: 'poison-huge',
        status: 'active',
        userId: 'x'.repeat(2 * 1024 * 1024),
        updatedAt: '2026-06-02T00:00:00.000Z',
      };
      let deep: Record<string, unknown> = { leaf: 1 };
      for (let i = 0; i < 40; i += 1) deep = { nested: deep };
      const deepSession = {
        id: 'poison-deep',
        status: 'active',
        source: deep,
        updatedAt: '2026-06-02T00:00:00.000Z',
      };
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      const cyclicSession = {
        id: 'poison-cyclic',
        status: 'active',
        source: cyclic,
        updatedAt: '2026-06-02T00:00:00.000Z',
      };
      const hugeJsonLead = `{${' '.repeat(100_000)}}`;
      const hugeJsonLeadSession = {
        id: 'valid-with-huge-lead',
        status: 'active',
        orcaRemoteLead: hugeJsonLead,
        updatedAt: '2026-06-01T00:00:01.000Z',
      };
      const hugeCreatedByTitle = 'a'.repeat(200_000);
      const hugeObjectCreatedBySession = {
        id: 'valid-with-huge-created-by',
        status: 'active',
        createdBySession: {
          kind: 'session',
          sessionId: 'parent-1',
          title: hugeCreatedByTitle,
          deviceId: 'dev-parent',
          deviceName: hugeCreatedByTitle,
        },
        updatedAt: '2026-06-01T00:00:00.000Z',
      };
      const validSession = {
        id: 'valid-1',
        status: 'active',
        title: 'Still cached',
        updatedAt: '2026-06-01T00:00:02.000Z',
      };

      await handleMirrorCachePutSessionList(cache, [
        {
          deviceId: 'dev-mixed',
          deviceName: 'Mac',
          sessions: [
            hugeFieldSession,
            deepSession,
            cyclicSession,
            hugeJsonLeadSession,
            hugeObjectCreatedBySession,
            validSession,
          ],
        },
      ]);

      const passed = cache.writeSessionList.mock.calls[0]?.[0] as Array<{
        deviceId: string;
        sessions: Array<{ id: string; orcaRemoteLead?: unknown; createdBySession?: unknown }>;
      }>;
      expect(passed).toHaveLength(1);
      expect(passed[0].sessions.map((s) => s.id)).toEqual([
        'valid-1',
        'valid-with-huge-lead',
        'valid-with-huge-created-by',
      ]);
      expect(passed[0].sessions[1]).not.toHaveProperty('orcaRemoteLead');
      expect(passed[0].sessions[2]).not.toHaveProperty('createdBySession');
      expect(stringifySpy.mock.calls.some(([arg]) =>
        typeof arg === 'object' && arg !== null && (arg as { id?: unknown }).id === 'poison-huge',
      )).toBe(false);
      expect(parseSpy.mock.calls.some(([arg]) => arg === hugeJsonLead)).toBe(false);
      expect(arrayFromSpy.mock.calls.some(([arg]) => arg === hugeCreatedByTitle)).toBe(false);
    } finally {
      stringifySpy.mockRestore();
      parseSpy.mockRestore();
      arrayFromSpy.mockRestore();
    }
  });

  it('64×500 共享大字段与转义膨胀载荷受全局扫描预算与聚合告警约束（防 DoS 与日志风暴）', async () => {
    const sharedEscaped = '\u0000'.repeat(32_000);
    const escapedSessions = Array.from({ length: 500 }, (_, i) => ({
      id: `esc-${i}`,
      status: 'active',
      projectDir: sharedEscaped,
    }));
    const escapedDevices = Array.from({ length: 64 }, (_, i) => ({
      deviceId: `dev-esc-${i}`,
      deviceName: `Esc ${i}`,
      sessions: escapedSessions,
    }));

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      await handleMirrorCachePutSessionList(cache, escapedDevices);
      expect(stringifySpy.mock.calls.length).toBeLessThan(120);
      expect(loggerWarn.mock.calls.length).toBeGreaterThan(0);
      expect(loggerWarn.mock.calls.length).toBeLessThanOrEqual(4);

      stringifySpy.mockClear();
      loggerWarn.mockClear();
      cache.writeSessionList.mockClear();

      const sharedAscii = 'a'.repeat(32_000);
      const asciiSessions = Array.from({ length: 500 }, (_, i) => ({
        id: `asc-${i}`,
        status: 'active',
        projectDir: sharedAscii,
      }));
      const asciiDevices = Array.from({ length: 64 }, (_, i) => ({
        deviceId: `dev-asc-${i}`,
        deviceName: `Asc ${i}`,
        sessions: asciiSessions,
      }));

      await handleMirrorCachePutSessionList(cache, asciiDevices);
      expect(stringifySpy.mock.calls.length).toBeLessThan(350);
      expect(loggerWarn.mock.calls.length).toBeLessThanOrEqual(4);
      const passed = cache.writeSessionList.mock.calls[0]?.[0] as unknown[];
      expect(Buffer.byteLength(JSON.stringify(passed), 'utf8')).toBeLessThanOrEqual(4 * 1024 * 1024);

      stringifySpy.mockClear();
      loggerWarn.mockClear();
      cache.writeSessionList.mockClear();

      const sharedOversized = 'x'.repeat(40_000);
      const oversizedSessions = Array.from({ length: 500 }, (_, i) => ({
        id: `ov-${i}`,
        status: 'active',
        userId: sharedOversized,
      }));
      const oversizedDevices = Array.from({ length: 64 }, (_, i) => ({
        deviceId: `dev-ov-${i}`,
        deviceName: `Ov ${i}`,
        sessions: oversizedSessions,
      }));

      await handleMirrorCachePutSessionList(cache, oversizedDevices);
      expect(stringifySpy.mock.calls.length).toBeLessThanOrEqual(4);
      expect(loggerWarn.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(loggerWarn.mock.calls.length).toBeLessThanOrEqual(4);
      expect(
        loggerWarn.mock.calls.some(([msg]) => String(msg).includes('scan budget reached')),
      ).toBe(true);
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it('64×500 共享 createdBySession 清洗与 JSON 解析在解析前计入总预算（含结构拒绝分支，防 CPU 放大）', async () => {
    const maxName = 'a'.repeat(8 * 1024);
    const sharedCreatedBy = {
      kind: 'session',
      sessionId: 'parent-1',
      title: maxName,
      deviceId: 'dev-parent',
      deviceName: maxName,
      botId: 'bot-1',
      botName: maxName,
    };
    const sharedOversizedUserId = 'x'.repeat(40_000);
    const rejectedComboSessions = Array.from({ length: 500 }, (_, i) => ({
      id: `combo-rej-${i}`,
      status: 'active',
      userId: sharedOversizedUserId,
      createdBySession: sharedCreatedBy,
    }));
    const rejectedComboDevices = Array.from({ length: 64 }, (_, i) => ({
      deviceId: `dev-combo-rej-${i}`,
      deviceName: `ComboRej ${i}`,
      sessions: rejectedComboSessions,
    }));

    const validComboSessions = Array.from({ length: 500 }, (_, i) => ({
      id: `combo-ok-${i}`,
      status: 'active',
      createdBySession: sharedCreatedBy,
    }));
    const validComboDevices = Array.from({ length: 64 }, (_, i) => ({
      deviceId: `dev-combo-ok-${i}`,
      deviceName: `ComboOk ${i}`,
      sessions: validComboSessions,
    }));

    const paddedCreatedByJson = JSON.stringify({
      kind: 'session',
      sessionId: 'parent-1',
      title: 't'.repeat(7_800),
    });
    const paddedLeadJson = JSON.stringify({
      leadDeviceId: 'lead-dev',
      leadSessionId: 'lead-sess',
      workerLabel: 'w1',
      leadTitle: 'l'.repeat(7_800),
    });
    const jsonStringSessions = Array.from({ length: 500 }, (_, i) => ({
      id: `json-str-${i}`,
      status: 'active',
      userId: sharedOversizedUserId,
      orcaRemoteLead: paddedLeadJson,
      createdBySession: paddedCreatedByJson,
    }));
    const jsonStringDevices = Array.from({ length: 64 }, (_, i) => ({
      deviceId: `dev-json-str-${i}`,
      deviceName: `JsonStr ${i}`,
      sessions: jsonStringSessions,
    }));

    const arrayFromSpy = vi.spyOn(Array, 'from');
    const parseSpy = vi.spyOn(JSON, 'parse');
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      await handleMirrorCachePutSessionList(cache, rejectedComboDevices);
      const rejectedSanitizeCalls = arrayFromSpy.mock.calls.filter(
        ([arg]) => typeof arg === 'string' && arg.length === 8 * 1024,
      );
      expect(rejectedSanitizeCalls.length).toBeLessThan(400);
      expect(stringifySpy.mock.calls.length).toBeLessThanOrEqual(4);
      expect(loggerWarn.mock.calls.length).toBeLessThanOrEqual(4);
      expect(
        loggerWarn.mock.calls.some(([msg]) => String(msg).includes('scan budget reached')),
      ).toBe(true);

      arrayFromSpy.mockClear();
      parseSpy.mockClear();
      stringifySpy.mockClear();
      loggerWarn.mockClear();
      cache.writeSessionList.mockClear();

      await handleMirrorCachePutSessionList(cache, validComboDevices);
      const validSanitizeCalls = arrayFromSpy.mock.calls.filter(
        ([arg]) => typeof arg === 'string' && arg.length === 8 * 1024,
      );
      expect(validSanitizeCalls.length).toBeLessThan(400);
      expect(loggerWarn.mock.calls.length).toBeLessThanOrEqual(4);
      expect(
        loggerWarn.mock.calls.some(([msg]) => String(msg).includes('scan budget reached')),
      ).toBe(true);

      arrayFromSpy.mockClear();
      parseSpy.mockClear();
      stringifySpy.mockClear();
      loggerWarn.mockClear();
      cache.writeSessionList.mockClear();

      await handleMirrorCachePutSessionList(cache, jsonStringDevices);
      expect(parseSpy.mock.calls.length).toBeLessThan(800);
      expect(stringifySpy.mock.calls.length).toBeLessThanOrEqual(4);
      expect(
        loggerWarn.mock.calls.some(([msg]) => String(msg).includes('scan budget reached')),
      ).toBe(true);

      loggerWarn.mockClear();
      cache.writeSessionList.mockClear();

      await handleMirrorCachePutSessionList(cache, [
        {
          deviceId: 'dev-isolated',
          deviceName: 'Mac',
          sessions: [
            rejectedComboSessions[0],
            { id: 'sibling-ok', status: 'active', title: 'Keep sibling' },
          ],
        },
      ]);
      const passed = cache.writeSessionList.mock.calls[0]?.[0] as Array<{
        sessions: Array<{ id: string }>;
      }>;
      expect(passed).toHaveLength(1);
      expect(passed[0].sessions.map((s) => s.id)).toEqual(['sibling-ok']);

      stringifySpy.mockClear();
      loggerWarn.mockClear();
      cache.writeSessionList.mockClear();

      const hollowLongKeys: Record<string, unknown> = {};
      const hollowShortKeys: Record<string, unknown> = {};
      for (let i = 0; i < 120; i += 1) {
        hollowLongKeys[`k${i}_${'x'.repeat(250)}`] = undefined;
        hollowShortKeys[`k${i}`] = undefined;
      }
      const hollowLongDevices = Array.from({ length: 64 }, (_, d) => ({
        deviceId: `dev-hollow-long-${d}`,
        deviceName: `HollowLong ${d}`,
        sessions: Array.from({ length: 500 }, (_, i) => ({
          id: `hl-${i}`,
          status: 'active',
          source: hollowLongKeys,
        })),
      }));
      await handleMirrorCachePutSessionList(cache, hollowLongDevices);
      expect(stringifySpy.mock.calls.length).toBeLessThan(400);
      expect(
        loggerWarn.mock.calls.some(([msg]) => String(msg).includes('scan budget reached')),
      ).toBe(true);

      stringifySpy.mockClear();
      loggerWarn.mockClear();
      cache.writeSessionList.mockClear();

      const hollowShortDevices = Array.from({ length: 64 }, (_, d) => ({
        deviceId: `dev-hollow-short-${d}`,
        deviceName: `HollowShort ${d}`,
        sessions: Array.from({ length: 500 }, (_, i) => ({
          id: `hs-${i}`,
          status: 'active',
          source: hollowShortKeys,
        })),
      }));
      await handleMirrorCachePutSessionList(cache, hollowShortDevices);
      expect(stringifySpy.mock.calls.length).toBeLessThan(1_500);
      expect(
        loggerWarn.mock.calls.some(([msg]) => String(msg).includes('scan budget reached')),
      ).toBe(true);

      stringifySpy.mockClear();
      loggerWarn.mockClear();
      cache.writeSessionList.mockClear();

      const realisticDevices = Array.from({ length: 8 }, (_, d) => ({
        deviceId: `dev-real-${d}`,
        deviceName: `MacBook ${d}`,
        sessions: Array.from({ length: 500 }, (_, i) => ({
          id: `real-${d}-${i}`,
          userId: 'user-owner-1234567890',
          status: i < 400 ? 'archived' : 'active',
          title: `真实会话标题 ${i} ${'内容'.repeat(20)}`,
          preview: `真实会话预览 ${i} ${'正文'.repeat(25)}`,
          workingDir: `/Users/dev/workspace/project-${i % 10}/subpath/repo`,
          projectDir: `/Users/dev/workspace/project-${i % 10}`,
          worktreePath: `/Users/dev/workspace/project-${i % 10}/.cindy-worktrees/wt-${i}`,
          workspaceKind: 'project',
          model: 'claude-sonnet-5-5',
          effort: 'high',
          permissionMode: 'default',
          agentKind: 'cc',
          createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
          updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
          lastActivityAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
        })),
      }));
      await handleMirrorCachePutSessionList(cache, realisticDevices);
      const realisticPassed = cache.writeSessionList.mock.calls[0]?.[0] as Array<{
        deviceId: string;
        sessions: Array<{ id: string }>;
      }>;
      expect(realisticPassed).toHaveLength(8);
      for (let d = 0; d < 8; d += 1) {
        expect(realisticPassed[d].sessions).toHaveLength(100);
        expect(realisticPassed[d].sessions[0].id).toBe(`real-${d}-499`);
      }
      expect(loggerWarn).not.toHaveBeenCalled();
    } finally {
      arrayFromSpy.mockRestore();
      parseSpy.mockRestore();
      stringifySpy.mockRestore();
    }
  });

  it('单台设备的超大 projectAliases 仅丢别名，不连坐该设备会话', async () => {
    const oversizedAliases = {
      platform: 'darwin',
      aliases: Array.from({ length: 1_500 }, (_, i) => ({
        projectKey: `local:/Users/dev/projects/very-long-repo-name-${i}`,
        alias: `别名-${i}-${'名'.repeat(20)}`,
      })),
    };
    await handleMirrorCachePutSessionList(cache, [
      {
        deviceId: 'dev-aliases',
        deviceName: 'Mac',
        projectAliases: oversizedAliases,
        sessions: [{ id: 's1', status: 'active', title: 'Keep me' }],
      },
    ]);

    const passed = cache.writeSessionList.mock.calls[0]?.[0] as Array<{
      deviceId: string;
      projectAliases?: unknown;
      sessions: Array<{ id: string }>;
    }>;
    expect(passed).toHaveLength(1);
    expect(passed[0].projectAliases).toBeUndefined();
    expect(passed[0].sessions.map((s) => s.id)).toEqual(['s1']);
  });
});

describe('clear', () => {
  it('带 deviceId → 只清那台设备', async () => {
    await handleMirrorCacheClear(cache, 'dev-1');
    expect(cache.clearDevice).toHaveBeenCalledWith('dev-1');
    expect(cache.clearAll).not.toHaveBeenCalled();
  });

  it('缺 deviceId / 空白 / 非字符串 → INVALID_PARAMS,且绝不触发整体清', async () => {
    for (const bad of [undefined, null, '', '   ', 42, {}]) {
      await expect(handleMirrorCacheClear(cache, bad)).rejects.toThrow(/INVALID_PARAMS/);
    }
    expect(cache.clearAll).not.toHaveBeenCalled();
    expect(cache.clearDevice).not.toHaveBeenCalled();
  });

  it('文件删不掉时把失败路径登记进重试队列,并照常返回 ok', async () => {
    const stuck = ['/data/owners/x/device-link-mirror-cache/messages/a.json'];
    cache.clearDevice.mockRejectedValueOnce(
      new MirrorCachePurgeError('/data/owners/x/device-link-mirror-cache', stuck, null),
    );
    const enqueue = vi.fn(async () => undefined);

    await expect(handleMirrorCacheClear(cache, 'dev-1', enqueue)).resolves.toEqual({ ok: true });

    expect(enqueue).toHaveBeenCalledWith('/data/owners/x/device-link-mirror-cache', stuck, [], []);
  });

  it('登记重试本身失败也不让 IPC 失败(已记 error,清理是 best-effort)', async () => {
    cache.clearDevice.mockRejectedValueOnce(
      new MirrorCachePurgeError('/data/owners/x', ['/a'], null),
    );
    const enqueue = vi.fn(async () => {
      throw new Error('userData read-only');
    });
    await expect(handleMirrorCacheClear(cache, 'dev-1', enqueue)).resolves.toEqual({ ok: true });
  });

  it('非 purge 类错误照常抛出(不被误当成"已登记重试")', async () => {
    cache.clearDevice.mockRejectedValueOnce(new Error('boom'));
    await expect(handleMirrorCacheClear(cache, 'dev-1', async () => undefined)).rejects.toThrow(
      /boom/,
    );
  });
});

describe('putSessionList 落盘回执与 handleInvoke 同账号核验索引写入', () => {
  it('putSessionList 透传实际落盘状态与持久化会话 ID', async () => {
    cache.writeSessionList.mockResolvedValueOnce({
      status: 'written',
      persistedSessionIdsByDevice: { 'dev-1': ['s1', 's2'] },
    });
    await expect(
      handleMirrorCachePutSessionList(cache, [
        { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
      ]),
    ).resolves.toEqual({
      ok: true,
      written: true,
      persistedSessionIdsByDevice: { 'dev-1': ['s1', 's2'] },
    });

    cache.writeSessionList.mockResolvedValueOnce({ status: 'skipped' });
    await expect(
      handleMirrorCachePutSessionList(cache, [
        { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's3', status: 'active' }] },
      ]),
    ).resolves.toEqual({
      ok: true,
      written: false,
    });

    cache.writeSessionList.mockResolvedValueOnce({
      status: 'cleared',
      persistedSessionIdsByDevice: {},
    });
    await expect(handleMirrorCachePutSessionList(cache, [])).resolves.toEqual({
      ok: true,
      written: true,
      persistedSessionIdsByDevice: {},
    });
  });

  it('handleInvoke 为同账号 sessions:get / get-many / list 写入核验索引并忽略跨账号或账号切换中响应', async () => {
    const invoke = vi.fn();
    const broadcast = vi.fn();
    const deps = {
      invoke,
      broadcast,
      getState: () => ({ disabledControlDeviceIds: [] }),
      getMirrorCache: () => cache,
    } as unknown as DeviceLinkIpcDeps;

    const getRow = { id: 'old-150', status: 'archived', source: 'desktop', agentKind: 'cc' };
    invoke.mockResolvedValueOnce({ ok: true, result: getRow });
    await expect(handleInvoke(deps, 'dev-1', 'local-db:sessions:get', ['old-150'])).resolves.toEqual(getRow);
    expect(cache.upsertRemoteSessionSwitchEntries).toHaveBeenCalledWith(
      'dev-1',
      [getRow],
      expect.objectContaining({ ownerRoot: '/data/owners/owner-a/device-link-mirror-cache' }),
      'focus',
    );
    expect(broadcast).toHaveBeenCalledWith('device-link:mirror-cache:switch-index-changed', {
      deviceId: 'dev-1',
      upsertedIds: ['old-150'],
      changedIds: ['old-150'],
    });

    broadcast.mockClear();
    cache.upsertRemoteSessionSwitchEntries.mockResolvedValueOnce({
      written: false,
      persistedIds: [],
      changedIds: [],
    });
    invoke.mockResolvedValueOnce({ ok: true, result: getRow });
    await expect(handleInvoke(deps, 'dev-1', 'local-db:sessions:get', ['old-150'])).resolves.toEqual(getRow);
    expect(broadcast).not.toHaveBeenCalled();

    broadcast.mockClear();
    cache.upsertRemoteSessionSwitchEntries.mockClear();
    invoke.mockResolvedValueOnce({ ok: false, error: { code: 'NOT_FOUND', message: 'missing' } });
    await expect(handleInvoke(deps, 'dev-1', 'local-db:sessions:get', ['gone-1'])).rejects.toThrow();
    expect(cache.removeRemoteSessionSwitchEntries).toHaveBeenCalledWith(
      'dev-1',
      ['gone-1'],
      expect.any(Object),
    );
    expect(broadcast).toHaveBeenCalledWith('device-link:mirror-cache:switch-index-changed', {
      deviceId: 'dev-1',
      removedIds: ['gone-1'],
    });

    cache.upsertRemoteSessionSwitchEntries.mockClear();
    cache.removeRemoteSessionSwitchEntries.mockClear();
    invoke.mockResolvedValueOnce({
      ok: true,
      result: {
        sessions: [
          { id: 'batch-1', status: 'active', source: 'desktop' },
          { id: 'batch-del', status: 'deleted', source: 'desktop' },
        ],
      },
    });
    await handleInvoke(deps, 'dev-1', 'local-db:sessions:get-many', [['batch-1', 'batch-del']]);
    expect(cache.upsertRemoteSessionSwitchEntries).toHaveBeenCalledWith(
      'dev-1',
      [{ id: 'batch-1', status: 'active', source: 'desktop' }],
      expect.any(Object),
      'detail',
    );
    expect(cache.removeRemoteSessionSwitchEntries).toHaveBeenCalledWith(
      'dev-1',
      ['batch-del'],
      expect.any(Object),
    );

    cache.upsertRemoteSessionSwitchEntries.mockClear();
    invoke.mockResolvedValueOnce({ ok: true, result: getRow });
    await handleInvoke(deps, 'dev-1', 'local-db:sessions:get', ['old-150', DEVICE_LINK_RECONCILIATION_PROBE_MARKER]);
    expect(cache.upsertRemoteSessionSwitchEntries).toHaveBeenCalledWith(
      'dev-1',
      [getRow],
      expect.any(Object),
      'detail',
    );

    cache.hydrateRemoteWorkerLeadSessionId.mockClear();
    broadcast.mockClear();
    invoke.mockResolvedValueOnce({ ok: true, result: { leadSessionId: 'lead-1', status: 'active' } });
    await handleInvoke(deps, 'dev-1', 'local-db:orca-workflows:get-by-worker-session', ['worker-1']);
    expect(cache.hydrateRemoteWorkerLeadSessionId).toHaveBeenCalledWith(
      'dev-1',
      'worker-1',
      'lead-1',
      expect.any(Object),
    );
    expect(broadcast).toHaveBeenCalledWith('device-link:mirror-cache:switch-index-changed', {
      deviceId: 'dev-1',
      upsertedIds: ['worker-1'],
      changedIds: ['worker-1'],
      workerLeads: { 'worker-1': 'lead-1' },
    });

    broadcast.mockClear();
    cache.upsertRemoteSessionSwitchEntries.mockResolvedValueOnce({
      written: true,
      persistedIds: ['worker-2'],
      changedIds: ['worker-2'],
      workerLeads: { 'worker-2': 'lead-2' },
    });
    invoke.mockResolvedValueOnce({
      ok: true,
      result: { id: 'worker-2', status: 'archived', source: 'desktop', orcaRole: 'worker', orcaLeadSessionId: 'lead-2' },
    });
    await handleInvoke(deps, 'dev-1', 'local-db:sessions:get', ['worker-2']);
    expect(broadcast).toHaveBeenCalledWith('device-link:mirror-cache:switch-index-changed', {
      deviceId: 'dev-1',
      upsertedIds: ['worker-2'],
      changedIds: ['worker-2'],
      workerLeads: { 'worker-2': 'lead-2' },
    });

    cache.hydrateRemoteWorkerLeadSessionId.mockClear();
    invoke.mockResolvedValueOnce({ ok: true, result: { leadSessionId: 'lead-ended', status: 'ended' } });
    await handleInvoke(deps, 'dev-1', 'local-db:orca-workflows:get-by-worker-session', ['worker-ended']);
    expect(cache.hydrateRemoteWorkerLeadSessionId).not.toHaveBeenCalled();

    cache.upsertRemoteSessionSwitchEntries.mockClear();
    invoke.mockResolvedValueOnce({
      ok: true,
      result: [{ id: 'list-120', status: 'archived', source: 'desktop' }],
    });
    await handleInvoke(deps, 'dev-1', 'local-db:sessions:list', [1000, 'archived']);
    expect(cache.upsertRemoteSessionSwitchEntries).toHaveBeenCalledWith(
      'dev-1',
      [{ id: 'list-120', status: 'archived', source: 'desktop' }],
      expect.any(Object),
      'list',
    );

    cache.upsertRemoteSessionSwitchEntries.mockClear();
    cache.captureRemoteSessionSwitchWriteContext.mockClear();
    const scopedPeer = sharedTaskHostPeer('task-1', 'peer-1');
    invoke.mockResolvedValueOnce({ ok: true, result: getRow });
    await handleInvoke(deps, scopedPeer, 'local-db:sessions:get', ['old-150']);
    expect(cache.captureRemoteSessionSwitchWriteContext).not.toHaveBeenCalled();
    expect(cache.upsertRemoteSessionSwitchEntries).not.toHaveBeenCalled();

    cache.upsertRemoteSessionSwitchEntries.mockClear();
    invoke.mockImplementationOnce(async () => {
      ownerKey = 'owner-b';
      ownerGeneration = 2;
      return { ok: true, result: getRow };
    });
    await handleInvoke(deps, 'dev-1', 'local-db:sessions:get', ['old-150']);
    expect(cache.upsertRemoteSessionSwitchEntries).not.toHaveBeenCalled();

    ownerKey = 'owner-a';
    ownerGeneration = 1;
    pendingPurges = 1;
    invoke.mockResolvedValueOnce({ ok: true, result: getRow });
    await handleInvoke(deps, 'dev-1', 'local-db:sessions:get', ['old-150']);
    expect(cache.upsertRemoteSessionSwitchEntries).not.toHaveBeenCalled();
  });
});
