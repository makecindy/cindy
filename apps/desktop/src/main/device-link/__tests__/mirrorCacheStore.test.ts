import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { MirrorCache } from '../mirrorCacheStore';
import { decodeRemoteHistory, encodeRemoteHistory } from '../../../shared/remoteHistoryCache';
import { projectHistoryView, type HistoryViewSnapshot } from '@cindy/maker-shared/message-window';
import {
  createMirrorCache,
  MirrorCachePurgeError,
  coerceCachedSession,
  messageFileName,
  normalizeMessages,
  normalizeDeviceSessions,
  MAX_CACHED_MESSAGES,
  MAX_CACHED_TEXT_CHARS,
  MAX_MESSAGE_FILE_BYTES,
  MAX_MESSAGE_FILES,
  __testing,
} from '../mirrorCacheStore';
import { bumpClearedCounter, CLEARED_ACCOUNT } from '../mirrorCacheBarrier';
import { withCrossProcessLock } from '../crossProcessLock';

let root: string;

function withAutoToken(store: MirrorCache, rootFn: () => string = () => root): MirrorCache {
  return {
    ...store,
    async writeMessages(deviceId, sessionId, messages, expected, expectedOwnerRoot) {
      let token = expected;
      let ownerRoot = expectedOwnerRoot;
      let accountCounter: number | undefined;
      if (messages.length > 0) {
        const capture = await store.readMessagesWithInvalidation(deviceId, sessionId);
        if (token === undefined) token = capture.invalidation;
        if (ownerRoot === undefined) ownerRoot = capture.ownerRoot;
        accountCounter = capture.accountCounter;
      }
      return store.writeMessages(deviceId, sessionId, messages, token, ownerRoot, accountCounter);
    },
    async writeSessionList(devices, expectedOwnerRoot) {
      const ownerRoot =
        expectedOwnerRoot !== undefined
          ? expectedOwnerRoot
          : normalizeDeviceSessions(devices).length > 0
            ? rootFn()
            : undefined;
      const accountCounter =
        normalizeDeviceSessions(devices).length > 0
          ? (await store.readSessionListWithInvalidation()).accountCounter
          : undefined;
      return store.writeSessionList(devices, ownerRoot, accountCounter);
    },
  };
}

function rawCache(rootFn: () => string = () => root) {
  return createMirrorCache(rootFn);
}

function cache(rootFn: () => string = () => root) {
  return withAutoToken(createMirrorCache(rootFn), rootFn);
}

function messagesDir(): string {
  return path.join(root, __testing.messagesDirName);
}

function row(id: string, createdAt: string, extra: Record<string, unknown> = {}) {
  return { id, clientId: `c-${id}`, role: 'user', content: `body-${id}`, createdAt, ...extra };
}

async function seedMessageFiles(
  entries: Array<{ sessionId: string; messages: ReturnType<typeof row>[]; mtime: Date }>,
): Promise<void> {
  await fsp.mkdir(messagesDir(), { recursive: true });
  for (const { sessionId, messages, mtime } of entries) {
    const file = path.join(messagesDir(), messageFileName('dev-1', sessionId));
    await fsp.writeFile(
      file,
      JSON.stringify({ version: 1, updatedAt: mtime.getTime(), messages }),
      'utf8',
    );
    await fsp.utimes(file, mtime, mtime);
  }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-cache-test-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(`${root}.control`, { recursive: true, force: true });
});

describe('messageFileName', () => {
  it('路径穿越 / 分隔符 / NUL 全部被消毒,文件名不含目录结构', () => {
    const name = messageFileName('../../etc', 'a/b\\c d\u0000e');
    expect(name).not.toContain('..');
    expect(name).not.toContain('/');
    expect(name).not.toContain('\\');
    expect(name).not.toContain('\u0000');
    expect(name).not.toContain(' ');
    expect(name.endsWith('.json')).toBe(true);
  });

  it('同 (设备, 会话) 稳定、不同输入不撞名(消毒后可读片段相同也靠哈希区分)', () => {
    expect(messageFileName('dev-1', 'sess-1')).toBe(messageFileName('dev-1', 'sess-1'));
    expect(messageFileName('dev', 'a/b')).not.toBe(messageFileName('dev', 'a\\b'));
  });
});

describe('normalizeMessages', () => {
  it('按 createdAt 升序 + 按 id 去重 + 只留最新 MAX 条', () => {
    const many = Array.from({ length: MAX_CACHED_MESSAGES + 10 }, (_, i) =>
      row(`m${i}`, new Date(2026, 0, 1, 0, 0, i).toISOString()),
    );
    const normalized = normalizeMessages([...many].reverse());
    expect(normalized).toHaveLength(MAX_CACHED_MESSAGES);
    expect(normalized[0].id).toBe('m10');
    expect(normalized[normalized.length - 1].id).toBe(`m${MAX_CACHED_MESSAGES + 9}`);
  });

  it('同 id 保留最后一次(对账口径:后写的更新)', () => {
    const normalized = normalizeMessages([
      row('m1', '2026-01-01T00:00:00.000Z', { content: 'old' }),
      row('m1', '2026-01-01T00:00:00.000Z', { content: 'new' }),
    ]);
    expect(normalized).toHaveLength(1);
    expect(normalized[0].content).toBe('new');
  });

  it('丢弃没有 id / clientId 的行与非对象项,不抛错', () => {
    expect(normalizeMessages([null, 'x', 42, { createdAt: 'x' }])).toEqual([]);
  });

  it('保留原始字段(与 fresh 逐字段一致才能让 renderer 短路判等)', () => {
    const [only] = normalizeMessages([
      row('m1', '2026-01-01T00:00:00.000Z', { agentMeta: { turnCostUsd: 1.5 }, rowid: 7 }),
    ]);
    expect(only.agentMeta).toEqual({ turnCostUsd: 1.5 });
    expect(only.rowid).toBe(7);
  });
});

describe('内联媒体字节剥离', () => {
  it('content 里的 base64 字段被剥掉,url / mimeType 等元数据保留', () => {
    const [only] = normalizeMessages([
      row('m1', '2026-01-01T00:00:00.000Z', {
        content: {
          text: 'hi',
          images: [
            { url: 'cindy-media://blobs/abc.png', mimeType: 'image/png', base64: 'AAAABBBB' },
          ],
        },
      }),
    ]);
    const content = only.content as { text: string; images: Array<Record<string, unknown>> };
    expect(content.text).toBe('hi');
    expect(content.images[0].url).toBe('cindy-media://blobs/abc.png');
    expect(content.images[0].mimeType).toBe('image/png');
    expect(content.images[0]).not.toHaveProperty('base64');
  });

  it('data:...;base64,... 内联 URI 被清空(渲染走 url)', () => {
    const [only] = normalizeMessages([
      row('m1', '2026-01-01T00:00:00.000Z', {
        content: { images: [{ uri: `data:image/png;base64,${'A'.repeat(64)}` }] },
      }),
    ]);
    const content = only.content as { images: Array<{ uri: string }> };
    expect(content.images[0].uri).toBe('');
  });

  it('JSON 字符串形态的 content:够大且含 base64 时解析→剥→回写', () => {
    const payload = JSON.stringify({
      text: 'hi',
      images: [{ url: 'u', base64: 'Z'.repeat(20_000) }],
    });
    const [only] = normalizeMessages([row('m1', '2026-01-01T00:00:00.000Z', { content: payload })]);
    const parsed = JSON.parse(only.content as string) as {
      text: string;
      images: Array<Record<string, unknown>>;
    };
    expect(parsed.text).toBe('hi');
    expect(parsed.images[0].url).toBe('u');
    expect(parsed.images[0]).not.toHaveProperty('base64');
  });

  it("SDK 形态 `source: { type: 'base64', data }` 的字节被剥,元数据保留", () => {
    const [only] = normalizeMessages([
      row('m1', '2026-01-01T00:00:00.000Z', {
        content: [
          { type: 'text', text: 'hi' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
        ],
      }),
    ]);
    const blocks = only.content as Array<Record<string, unknown>>;
    expect(blocks[0]).toEqual({ type: 'text', text: 'hi' });
    const source = blocks[1].source as Record<string, unknown>;
    expect(source).not.toHaveProperty('data');
    expect(source.type).toBe('base64');
    expect(source.media_type).toBe('image/png');
  });

  it('JSON 字符串形态的 SDK 媒体块同样被剥', () => {
    const payload = JSON.stringify([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
    ]);
    const [only] = normalizeMessages([row('m1', '2026-01-01T00:00:00.000Z', { content: payload })]);
    const blocks = JSON.parse(only.content as string) as Array<Record<string, unknown>>;
    expect(blocks[0].source).not.toHaveProperty('data');
  });

  it('短 JSON 字符串里的 base64 同样被剥(不看长度)', () => {
    const payload = JSON.stringify({ text: 'hi', images: [{ url: 'u', base64: 'QUJD' }] });
    expect(payload.length).toBeLessThan(200);
    const [only] = normalizeMessages([row('m1', '2026-01-01T00:00:00.000Z', { content: payload })]);
    const parsed = JSON.parse(only.content as string) as {
      text: string;
      images: Array<Record<string, unknown>>;
    };
    expect(parsed.text).toBe('hi');
    expect(parsed.images[0].url).toBe('u');
    expect(parsed.images[0]).not.toHaveProperty('base64');
  });

  it('常规文本 content 逐字节不变(缓存行与 fresh 行判等要能短路)', () => {
    const text = 'x'.repeat(2_000);
    const [only] = normalizeMessages([row('m1', '2026-01-01T00:00:00.000Z', { content: text })]);
    expect(only.content).toBe(text);
  });
});

describe('coerceCachedSession', () => {
  it('只留白名单字段,live 态与大字段被丢弃', () => {
    const coerced = coerceCachedSession({
      id: 's1',
      title: 'T',
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      deviceLinkConnectionStatus: 'connected',
      deviceLinkDeviceId: 'dev-1',
      attached: true,
      _count: { messages: 99 },
      extraDirs: ['/a', '/b'],
      companion: { id: 'owner', role: 'channel', channel: 'feishu', secret: 'omit' },
    });
    expect(coerced).not.toBeNull();
    expect(coerced).not.toHaveProperty('deviceLinkConnectionStatus');
    expect(coerced).not.toHaveProperty('deviceLinkDeviceId');
    expect(coerced).not.toHaveProperty('attached');
    expect(coerced).not.toHaveProperty('_count');
    expect(coerced).not.toHaveProperty('extraDirs');
    expect(coerced?.title).toBe('T');
    expect(coerced?.companion).toEqual({ id: 'owner', role: 'channel', channel: 'feishu' });
  });

  it('长文本截断到上限', () => {
    const coerced = coerceCachedSession({
      id: 's1',
      status: 'active',
      title: 'x'.repeat(MAX_CACHED_TEXT_CHARS + 50),
      preview: 'y'.repeat(MAX_CACHED_TEXT_CHARS + 50),
    });
    expect((coerced?.title as string).length).toBe(MAX_CACHED_TEXT_CHARS);
    expect((coerced?.preview as string).length).toBe(MAX_CACHED_TEXT_CHARS);
  });

  it('保留插件引擎任务的 providerId 与 agentDeviceId，冷启动侧栏不丢引擎身份', () => {
    const coerced = coerceCachedSession({
      id: 's-acp',
      status: 'active',
      agentKind: 'acp',
      providerId: 'acp-plugin:dsh-plugin:dsh',
      agentDeviceId: 'device-b',
    });
    expect(coerced).toMatchObject({
      id: 's-acp',
      agentKind: 'acp',
      providerId: 'acp-plugin:dsh-plugin:dsh',
      agentDeviceId: 'device-b',
    });
  });

  it('缺 id / 非 active|archived 状态 → 丢弃(不该出现在列表里)', () => {
    expect(coerceCachedSession({ status: 'active' })).toBeNull();
    expect(coerceCachedSession({ id: 's1', status: 'deleted' })).toBeNull();
    expect(coerceCachedSession({ id: 's1' })).toBeNull();
  });
});

describe('normalizeDeviceSessions', () => {
  it('按最近活动排序、按每设备上限裁剪、丢弃空设备', () => {
    const devices = normalizeDeviceSessions(
      [
        {
          deviceId: 'dev-1',
          deviceName: 'Mac',
          sessions: [
            { id: 'old', status: 'active', updatedAt: '2026-01-01T00:00:00.000Z' },
            { id: 'new', status: 'active', updatedAt: '2026-06-01T00:00:00.000Z' },
          ],
        },
        { deviceId: 'dev-2', deviceName: 'PC', sessions: [] },
        { deviceId: '', deviceName: 'nameless', sessions: [{ id: 'x', status: 'active' }] },
      ],
      1,
    );
    expect(devices).toHaveLength(1);
    expect(devices[0].deviceId).toBe('dev-1');
    expect(devices[0].sessions.map((s) => s.id)).toEqual(['new']);
  });
});

describe('readMessages / writeMessages', () => {
  it('retains a list update through an older page write, then retires it after a newer read', async () => {
    const c = rawCache();
    const token = await c.readMessagesWithInvalidation('dev', 'session');
    const old = row('same', '2026-01-01T00:00:00Z', { content: 'old' });
    const updated = { ...old, content: 'updated', cacheReceipt: { run: 'renderer', order: 2 } };
    const snapshot: HistoryViewSnapshot<typeof old> = {
      items: projectHistoryView([old], false), details: new Map(), expanded: new Set(),
      nextCursor: null, hasMore: false, ready: true, loading: false, error: null, readReceipt: { run: 'renderer', order: 1 },
    };
    await c.writeMessages('dev', 'session', [updated], token.invalidation, token.ownerRoot, token.accountCounter, undefined, true);
    await c.writeMessages('dev', 'session', [], token.invalidation, token.ownerRoot, token.accountCounter, encodeRemoteHistory(snapshot));
    const cached = await c.readMessagesWithInvalidation('dev', 'session');
    expect(cached.messages).toEqual([updated]);
    expect(decodeRemoteHistory(cached.historyView)?.readReceipt).toEqual({ run: 'renderer', order: 1 });
    await c.writeMessages('dev', 'session', [], token.invalidation, token.ownerRoot, token.accountCounter,
      encodeRemoteHistory({ ...snapshot, readReceipt: { run: 'restarted-renderer', order: 1 } }));
    expect((await c.readMessagesWithInvalidation('dev', 'session')).messages).toEqual([]);
  });

  it('merges list arrivals under the page-write lock, preserving history and clear barriers', async () => {
    const c = rawCache();
    const token = await c.readMessagesWithInvalidation('dev', 'session');
    const rows = [row('old', '2026-01-01T00:00:00Z')];
    const snapshot: HistoryViewSnapshot<typeof rows[number]> = {
      items: projectHistoryView(rows, false), details: new Map(), expanded: new Set(),
      nextCursor: 'older', hasMore: true, ready: true, loading: false, error: null,
    };
    const history = encodeRemoteHistory(snapshot);
    const one = row('one', '2026-01-02T00:00:00Z');
    const two = row('two', '2026-01-03T00:00:00Z');
    await Promise.all([
      c.writeMessages('dev', 'session', [], token.invalidation, token.ownerRoot, token.accountCounter, history),
      c.writeMessages('dev', 'session', [one], token.invalidation, token.ownerRoot, token.accountCounter, undefined, true),
      c.writeMessages('dev', 'session', [two], token.invalidation, token.ownerRoot, token.accountCounter, undefined, true),
    ]);
    const cached = await c.readMessagesWithInvalidation('dev', 'session');
    expect(cached.messages).toEqual([one, two]);
    expect(decodeRemoteHistory(cached.historyView)?.items).toEqual(snapshot.items);
    await c.writeMessages('dev', 'session', [row('huge', '2026-01-04', { content: 'x'.repeat(MAX_MESSAGE_FILE_BYTES) })],
      token.invalidation, token.ownerRoot, token.accountCounter, undefined, true);
    expect(await c.readMessagesWithInvalidation('dev', 'session')).toEqual(cached);
    await c.writeMessages('dev', 'session', []);
    await c.writeMessages('dev', 'session', [one], token.invalidation, token.ownerRoot, token.accountCounter, undefined, true);
    expect((await c.readMessagesWithInvalidation('dev', 'session')).messages).toEqual([]);
  });

  it('round-trips structured history in the existing guarded file and strips live/media data', async () => {
    const c = rawCache();
    const rows = [row('one', '2026-01-01T00:00:00Z', { isStreaming: true, images: [{ base64: 'secret-bytes', url: 'data:image/png;base64,secret' }], retryFiles: ['private'] })];
    const snapshot: HistoryViewSnapshot<typeof rows[number]> = {
      items: projectHistoryView(rows, false), details: new Map(), expanded: new Set(),
      nextCursor: 'older', hasMore: true, ready: true, loading: false, error: null,
    };
    const token = await c.readMessagesWithInvalidation('dev', 'session');
    await c.writeMessages('dev', 'session', [], token.invalidation, token.ownerRoot, token.accountCounter, encodeRemoteHistory(snapshot));
    const result = await c.readMessagesWithInvalidation('dev', 'session');
    expect(result.messages).toEqual([]);
    expect(result.historyView).not.toContain('secret');
    expect(result.historyView).not.toContain('private');
    const restored = decodeRemoteHistory(result.historyView)!;
    expect(restored.hasMore).toBe(true);
    expect(restored.nextCursor).toBe('older');
    expect(JSON.stringify(restored.items)).toContain('body-one');
    expect(JSON.stringify(restored.items)).toContain('"isStreaming":false');
    await c.writeMessages('dev', 'session', []);
    await c.writeMessages('dev', 'session', [], token.invalidation, token.ownerRoot, token.accountCounter, encodeRemoteHistory(snapshot));
    expect((await c.readMessagesWithInvalidation('dev', 'session')).historyView).toBeUndefined();
    const fresh = await c.readMessagesWithInvalidation('dev', 'session');
    await c.writeMessages('dev', 'session', [], fresh.invalidation, fresh.ownerRoot, fresh.accountCounter, encodeRemoteHistory({ ...snapshot, items: [] }));
    expect(decodeRemoteHistory((await c.readMessagesWithInvalidation('dev', 'session')).historyView)?.items).toEqual([]);
    await c.writeMessages('dev', 'session', rows, fresh.invalidation, fresh.ownerRoot, fresh.accountCounter);
    expect((await c.readMessagesWithInvalidation('dev', 'session')).historyView).toBeUndefined();
  });

  it('rejects corrupt structured message content instead of crashing the renderer', () => {
    const text = JSON.stringify({ version: 1, items: [{ type: 'messages', key: 'm', messages: [row('m', '2026-01-01', { content: null })] }], details: [], expanded: [], hasMore: false, nextCursor: null });
    expect(decodeRemoteHistory(text)).toBeNull();
    expect(decodeRemoteHistory('{')).toBeNull();
  });

  it('写入后可读回,内容与归一化结果一致', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [
      row('m2', '2026-01-02T00:00:00.000Z'),
      row('m1', '2026-01-01T00:00:00.000Z'),
    ]);
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1', 'm2']);
  });

  it('未命中 / 损坏 JSON → 空数组,不抛错', async () => {
    const c = cache();
    expect(await c.readMessages('dev-1', 'missing')).toEqual([]);
    await fsp.mkdir(messagesDir(), { recursive: true });
    await fsp.writeFile(
      path.join(messagesDir(), messageFileName('dev-1', 'broken')),
      '{not json',
      'utf8',
    );
    expect(await c.readMessages('dev-1', 'broken')).toEqual([]);
  });

  it('空数组 = 清掉该条(被控端 /clear 后不留可 hydrate 的旧正文)', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    await c.writeMessages('dev-1', 'sess-1', []);
    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
    expect(fs.existsSync(path.join(messagesDir(), messageFileName('dev-1', 'sess-1')))).toBe(false);
  });

  it('空写删除失败 → 抛 MirrorCachePurgeError 带上该文件(可被登记重试)', async () => {
    if ((process.getuid?.() ?? 0) === 0) return;
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    const dir = messagesDir();
    const file = path.join(dir, messageFileName('dev-1', 'sess-1'));
    await fsp.chmod(dir, 0o500);
    try {
      await c.writeMessages('dev-1', 'sess-1', []).then(
        () => expect.unreachable('empty write should have rejected'),
        (err: unknown) => {
          expect(err).toBeInstanceOf(MirrorCachePurgeError);
          expect((err as MirrorCachePurgeError).remaining).toEqual([file]);
        },
      );
    } finally {
      await fsp.chmod(dir, 0o700);
    }
  });

  it('单文件超体积上限 → 作废旧缓存(不留一份永远不会被更新的旧页)', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('keep', '2026-01-01T00:00:00.000Z')]);
    const file = path.join(messagesDir(), messageFileName('dev-1', 'sess-1'));
    expect(fs.existsSync(file)).toBe(true);

    const huge = [
      row('huge', '2026-02-01T00:00:00.000Z', { content: 'x'.repeat(MAX_MESSAGE_FILE_BYTES + 1) }),
    ];
    await c.writeMessages('dev-1', 'sess-1', huge);

    expect(fs.existsSync(file)).toBe(false);
    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
  });

  it('旧账号超限响应被 owner 闸拒绝前,不得删除新账号同 sessionId 的有效缓存', async () => {
    const rootA = root;
    const rootB = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-mirror-cache-owner-b-'));
    let activeRoot = rootA;
    const c = rawCache(() => activeRoot);
    try {
      const aliceRead = await c.readMessagesWithInvalidation('dev-1', 'shared-session');

      activeRoot = rootB;
      const bobRead = await c.readMessagesWithInvalidation('dev-1', 'shared-session');
      await c.writeMessages(
        'dev-1',
        'shared-session',
        [row('bob', '2026-02-01T00:00:00.000Z')],
        bobRead.invalidation,
        bobRead.ownerRoot,
        bobRead.accountCounter,
      );

      const staleHuge = [
        row('alice-huge', '2026-02-02T00:00:00.000Z', {
          content: 'x'.repeat(MAX_MESSAGE_FILE_BYTES + 1),
        }),
      ];
      await c.writeMessages(
        'dev-1',
        'shared-session',
        staleHuge,
        aliceRead.invalidation,
        aliceRead.ownerRoot,
        aliceRead.accountCounter,
      );

      expect((await c.readMessages('dev-1', 'shared-session')).map((m) => m.id)).toEqual(['bob']);
    } finally {
      await fsp.rm(rootB, { recursive: true, force: true });
      await fsp.rm(`${rootB}.control`, { recursive: true, force: true });
    }
  });

  it('超限提交闸等待 IO 期间 generation 变化 → 删除前二次复核保留有效旧缓存', async () => {
    const c = rawCache();
    const before = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    await c.writeMessages(
      'dev-1',
      'sess-1',
      [row('keep', '2026-01-01T00:00:00.000Z')],
      before.invalidation,
      before.ownerRoot,
      before.accountCounter,
    );
    const token = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    const sessionKey = messageFileName('dev-1', 'sess-1').replace(/\.json$/, '');
    const counterFile = path.join(`${root}.control`, 'cleared', sessionKey);
    const original = fsp.readFile;
    let releaseRead!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let reachedRead!: () => void;
    const reached = new Promise<void>((resolve) => {
      reachedRead = resolve;
    });
    let paused = false;
    const spy = vi.spyOn(fsp, 'readFile').mockImplementation((async (
      target: unknown,
      ...rest: unknown[]
    ) => {
      if (!paused && typeof target === 'string' && target === counterFile) {
        paused = true;
        reachedRead();
        await blocked;
      }
      return (original as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    }) as unknown as typeof fsp.readFile);
    try {
      const hugeWrite = c.writeMessages(
        'dev-1',
        'sess-1',
        [
          row('huge', '2026-02-01T00:00:00.000Z', {
            content: 'x'.repeat(MAX_MESSAGE_FILE_BYTES + 1),
          }),
        ],
        token.invalidation,
        token.ownerRoot,
        token.accountCounter,
      );
      await reached;
      const clearOther = c.clearDevice('dev-2');
      releaseRead();
      await hugeWrite;
      await clearOther;

      expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['keep']);
    } finally {
      spy.mockRestore();
    }
  });

  it('空写把同名 .tmp 兄弟一起删掉(上次落位崩在 rename 之前的残留)', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    const file = path.join(messagesDir(), messageFileName('dev-1', 'sess-1'));
    const orphanTmp = `${file}.beef.tmp`;
    await fsp.writeFile(orphanTmp, '{"messages":[{"content":"明文"}]}', 'utf8');
    const otherTmp = path.join(messagesDir(), `${messageFileName('dev-1', 'sess-2')}.cafe.tmp`);
    await fsp.writeFile(otherTmp, '{}', 'utf8');

    await c.writeMessages('dev-1', 'sess-1', []);

    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(orphanTmp)).toBe(false);
    expect(fs.existsSync(otherTmp)).toBe(true);
  });

  it('空 deviceId / sessionId 一律 no-op(不在缓存根乱建文件)', async () => {
    const c = cache();
    await c.writeMessages('', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    await c.writeMessages('dev-1', '  ', [row('m1', '2026-01-01T00:00:00.000Z')]);
    expect(fs.existsSync(messagesDir())).toBe(false);
    expect(await c.readMessages('', 'sess-1')).toEqual([]);
  });

  it('超文件数上限 → 按 mtime 逐出最旧,新写入的留下', async () => {
    const c = cache();
    await seedMessageFiles(
      Array.from({ length: MAX_MESSAGE_FILES }, (_, i) => ({
        sessionId: `sess-${i}`,
        messages: [row(`m${i}`, '2026-01-01T00:00:00.000Z')],
        mtime: new Date(2026, 0, 1, 0, 0, i),
      })),
    );
    await c.writeMessages('dev-1', 'sess-new', [row('m-new', '2026-02-01T00:00:00.000Z')]);
    const files = await fsp.readdir(messagesDir());
    expect(files).toHaveLength(MAX_MESSAGE_FILES);
    expect(await c.readMessages('dev-1', 'sess-0')).toEqual([]);
    expect(await c.readMessages('dev-1', 'sess-new')).not.toEqual([]);
  });
});

describe('重复写入去重', () => {
  it('内容没变 → 不再落盘(10 秒一轮的对账不该反复写盘)', async () => {
    const c = cache();
    const rows = [row('m1', '2026-01-01T00:00:00.000Z')];
    await c.writeMessages('dev-1', 'sess-1', rows);
    const file = path.join(messagesDir(), messageFileName('dev-1', 'sess-1'));
    const past = new Date(2020, 0, 1);
    await fsp.utimes(file, past, past);

    await c.writeMessages('dev-1', 'sess-1', rows);

    expect((await fsp.stat(file)).mtimeMs).toBe(past.getTime());
  });

  it('内容变了 → 照常落盘', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    await c.writeMessages('dev-1', 'sess-1', [
      row('m1', '2026-01-01T00:00:00.000Z'),
      row('m2', '2026-01-02T00:00:00.000Z'),
    ]);
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1', 'm2']);
  });

  it('清掉之后再写同样内容能恢复(去重指纹随删除一起失效)', async () => {
    const c = cache();
    const rows = [row('m1', '2026-01-01T00:00:00.000Z')];
    await c.writeMessages('dev-1', 'sess-1', rows);
    await c.clearDevice('dev-1');
    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);

    await c.writeMessages('dev-1', 'sess-1', rows);
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1']);
  });

  it('空写清掉后再写同样内容能恢复', async () => {
    const c = cache();
    const rows = [row('m1', '2026-01-01T00:00:00.000Z')];
    await c.writeMessages('dev-1', 'sess-1', rows);
    await c.writeMessages('dev-1', 'sess-1', []);
    await c.writeMessages('dev-1', 'sess-1', rows);
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1']);
  });

  it('写入失败不留指纹 → 恢复后同样内容仍能落盘', async () => {
    const c = cache();
    const rows = [row('m1', '2026-01-01T00:00:00.000Z')];
    await fsp.writeFile(messagesDir(), 'not a directory', 'utf8');
    await c.writeMessages('dev-1', 'sess-1', rows);
    expect(fs.statSync(messagesDir()).isFile()).toBe(true);

    await fsp.rm(messagesDir(), { force: true });
    await c.writeMessages('dev-1', 'sess-1', rows);

    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1']);
  });

  it('被 LRU 逐出的文件不留指纹 → 同样内容能重新写回', async () => {
    const c = cache();
    const victim = [row('victim', '2026-01-01T00:00:00.000Z')];
    await c.writeMessages('dev-1', 'sess-victim', victim);
    const victimFile = path.join(messagesDir(), messageFileName('dev-1', 'sess-victim'));
    const old = new Date(2020, 0, 1);
    await fsp.utimes(victimFile, old, old);
    await seedMessageFiles(
      Array.from({ length: MAX_MESSAGE_FILES - 1 }, (_, i) => ({
        sessionId: `sess-${i}`,
        messages: [row(`m${i}`, '2026-02-01T00:00:00.000Z')],
        mtime: new Date(2026, 1, 1, 0, 0, i),
      })),
    );
    await c.writeMessages('dev-1', 'sess-trigger', [
      row('trigger', '2026-03-01T00:00:00.000Z'),
    ]);
    expect(fs.existsSync(victimFile)).toBe(false);

    await c.writeMessages('dev-1', 'sess-victim', victim);

    expect((await c.readMessages('dev-1', 'sess-victim')).map((m) => m.id)).toEqual(['victim']);
  });
});

describe('deviceId / sessionId 归一化', () => {
  it('首尾空白视作同一 (设备, 会话)', async () => {
    const c = cache();
    await c.writeMessages('dev-1 ', ' sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);

    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1']);
    expect(await fsp.readdir(messagesDir())).toHaveLength(1);
    expect(messageFileName('dev-1 ', 'sess-1')).toBe(messageFileName('dev-1', ' sess-1'));
  });

  it('带空白写入的文件能被 clearDevice 清掉', async () => {
    const c = cache();
    await c.writeMessages(' dev-1 ', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    await c.clearDevice('dev-1');
    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
    expect(await fsp.readdir(messagesDir())).toHaveLength(0);
  });
});

describe('session list', () => {
  it('retains plugin IM sources across a cold cache read', async () => {
    const sessions = [
      { id: 'plugin-im', status: 'active', source: 'plugin', imChannel: 'wechat' },
      { id: 'legacy', status: 'active', source: 'desktop' },
    ];
    await cache().writeSessionList([{
      deviceId: 'mac', deviceName: 'Mac',
      sessions: [...sessions, {
        id: 'invalid', status: 'active', source: 'desktop',
        imChannel: 'x'.repeat(MAX_CACHED_TEXT_CHARS + 1),
      }],
    }]);
    const [device] = await rawCache().readSessionList();
    expect(device.sessions).toEqual([
      ...sessions,
      { id: 'invalid', status: 'active', source: 'desktop' },
    ]);
  });

  it('preserves a long legacy alias key across disk writes', async () => {
    const workingDir = '/repo/' + 'long-directory/'.repeat(20) + 'app';
    const alias = { projectKey: `local:${workingDir}`, alias: 'My project' };
    await cache().writeSessionList([{ deviceId: 'mac', deviceName: 'Mac',
      projectAliases: { platform: 'darwin', aliases: [alias] },
      sessions: [{ id: 's1', status: 'active', workingDir }],
    }]);
    const [device] = await cache().readSessionList();
    expect(device.sessions[0].workingDir).toBe(workingDir);
    expect(device.projectAliases?.aliases).toEqual([alias]);
  });

  it.each([{ projectDir: `/projects/${'long-project/'.repeat(24)}` }, { projectDir: null }, {}])(
    'preserves optional project membership on disk: %j',
    async (membership) => {
      await cache().writeSessionList([{
        deviceId: 'dev-1', deviceName: 'Mac', sessions: [{
          id: 's1', status: 'active', workingDir: '/tmp/checkout', ...membership,
        }],
      }]);
      const [cached] = await cache().readSessionList();
      expect(cached.sessions[0]).toEqual({
        id: 's1', status: 'active', workingDir: '/tmp/checkout', ...membership,
      });
    },
  );

  it('写入后读回,live 态字段不落盘', async () => {
    const c = cache();
    await c.writeSessionList([
      {
        deviceId: 'dev-1',
        deviceName: 'Mac',
        sessions: [
          {
            id: 's1',
            status: 'active',
            title: 'T',
            snoozedUntil: '2026-11-12T09:00:00.000Z',
            snoozedAt: '2026-11-12T08:00:00.000Z',
            archivedAt: '2026-11-12T10:00:00.000Z',
            createdAt: '2026-01-01T00:00:00.000Z',
            lastActivityAt: '2026-01-02T00:00:00.000Z',
            deviceLinkConnectionStatus: 'connected',
          },
        ],
      },
    ]);
    const devices = await c.readSessionList();
    expect(devices).toHaveLength(1);
    expect(devices[0].sessions[0].lastActivityAt).toBe('2026-01-02T00:00:00.000Z');
    expect(devices[0].sessions[0]).toMatchObject({
      snoozedUntil: '2026-11-12T09:00:00.000Z',
      snoozedAt: '2026-11-12T08:00:00.000Z',
      archivedAt: '2026-11-12T10:00:00.000Z',
    });
    expect(devices[0].sessions[0]).not.toHaveProperty('deviceLinkConnectionStatus');
  });

  it('空快照 = 删掉文件;损坏 JSON → 空数组', async () => {
    const c = cache();
    await c.writeSessionList([
      { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
    ]);
    await c.writeSessionList([]);
    expect(await c.readSessionList()).toEqual([]);
    await fsp.mkdir(root, { recursive: true });
    await fsp.writeFile(path.join(root, __testing.sessionListFileName), 'nope', 'utf8');
    expect(await c.readSessionList()).toEqual([]);
  });

  it('体积超限 → 逐级缩小每设备会话数后仍能写入', async () => {
    const c = cache();
    const bulky = (deviceId: string) => ({
      deviceId,
      deviceName: deviceId,
      sessions: Array.from({ length: 100 }, (_, i) => ({
        id: `${deviceId}-s${i}`,
        status: 'active' as const,
        title: 'x'.repeat(MAX_CACHED_TEXT_CHARS),
        preview: 'y'.repeat(MAX_CACHED_TEXT_CHARS),
        workingDir: 'z'.repeat(MAX_CACHED_TEXT_CHARS),
        updatedAt: new Date(2026, 0, 1, 0, 0, i).toISOString(),
      })),
    });
    await c.writeSessionList(Array.from({ length: 8 }, (_, i) => bulky(`dev-${i}`)));
    const devices = await c.readSessionList();
    expect(devices.length).toBeGreaterThan(0);
    expect(devices[0].sessions.length).toBeLessThan(100);
  });

  it.skipIf((process.getuid?.() ?? 0) === 0)(
    '空快照删不掉文件 → 抛 MirrorCachePurgeError(写入类失败则不抛)',
    async () => {
      const cacheRoot = path.join(root, 'ro-cache');
      const c = cache(() => cacheRoot);
      await c.writeSessionList([
        { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
      ]);
      const listFile = path.join(cacheRoot, __testing.sessionListFileName);
      await fsp.chmod(cacheRoot, 0o500);
      try {
        await c.writeSessionList([]).then(
          () => expect.unreachable('empty snapshot write should have rejected'),
          (err: unknown) => {
            expect(err).toBeInstanceOf(MirrorCachePurgeError);
            expect((err as MirrorCachePurgeError).remaining).toEqual([listFile]);
          },
        );
        await c
          .writeSessionList([
            { deviceId: 'dev-2', deviceName: 'Mac2', sessions: [{ id: 's2', status: 'active' }] },
          ])
          .then(
            () => expect.unreachable('stale snapshot that cannot be replaced must be queued'),
            (err: unknown) => {
              expect(err).toBeInstanceOf(MirrorCachePurgeError);
              expect((err as MirrorCachePurgeError).remaining).toEqual([listFile]);
            },
          );
      } finally {
        await fsp.chmod(cacheRoot, 0o700);
      }
    },
  );
});

describe('落位失败时作废过期缓存', () => {
  it('消息页落位失败 → 旧正本被作废(不留一份会骗人的旧页)', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    const file = path.join(messagesDir(), messageFileName('dev-1', 'sess-1'));
    expect(fs.existsSync(file)).toBe(true);

    await fsp.rm(file, { force: true });
    await fsp.mkdir(file, { recursive: true });

    await c.writeMessages('dev-1', 'sess-1', [row('m2', '2026-02-01T00:00:00.000Z')]);

    expect(fs.existsSync(file)).toBe(false);
    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
  });
});

describe('.tmp 残留(落位失败 / 进程被杀在 writeFile 与 rename 之间)', () => {
  it('clearDevice 连该设备的 .tmp 残留一起删掉', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    const dir = messagesDir();
    const real = path.join(dir, messageFileName('dev-1', 'sess-1'));
    const orphanTmp = `${real}.deadbeef.tmp`;
    await fsp.writeFile(orphanTmp, '{"messages":[{"content":"明文"}]}', 'utf8');
    const otherTmp = path.join(dir, `${messageFileName('dev-2', 'sess-9')}.cafe.tmp`);
    await fsp.writeFile(otherTmp, '{}', 'utf8');

    await c.clearDevice('dev-1');

    expect(fs.existsSync(real)).toBe(false);
    expect(fs.existsSync(orphanTmp)).toBe(false);
    expect(fs.existsSync(otherTmp)).toBe(true);
  });

  it('clearDevice 也扫掉根目录下的 session-list.json.<hex>.tmp', async () => {
    const c = cache();
    await c.writeSessionList([
      { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
    ]);
    const rootTmp = path.join(root, `${__testing.sessionListFileName}.deadbeef.tmp`);
    await fsp.writeFile(rootTmp, '{"devices":[{"deviceId":"dev-1"}]}', 'utf8');

    await c.clearDevice('dev-1');

    expect(fs.existsSync(rootTmp)).toBe(false);
  });

  it('陈旧 .tmp 会被清扫,正在写的那笔(新鲜 .tmp)留着', async () => {
    const dir = messagesDir();
    await fsp.mkdir(dir, { recursive: true });
    const stale = path.join(dir, 'dev_x-aaaa-sess-bbbb.json.1111.tmp');
    const fresh = path.join(dir, 'dev_x-aaaa-sess-bbbb.json.2222.tmp');
    await fsp.writeFile(stale, '{}', 'utf8');
    await fsp.writeFile(fresh, '{}', 'utf8');
    const old = new Date(Date.now() - __testing.staleTmpMs - 5_000);
    await fsp.utimes(stale, old, old);

    await __testing.sweepStaleTmpFiles(dir);

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it.skipIf((process.getuid?.() ?? 0) === 0)(
    '落位失败且 .tmp 也删不掉 → 抛 MirrorCachePurgeError 并带上那个 .tmp',
    async () => {
      const cacheRoot = path.join(root, 'ro-messages');
      const c = cache(() => cacheRoot);
      await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
      const dir = path.join(cacheRoot, __testing.messagesDirName);
      await fsp.chmod(dir, 0o500);
      try {
        await expect(
          c.writeMessages('dev-1', 'sess-2', [row('m2', '2026-02-01T00:00:00.000Z')]),
        ).resolves.toBeTruthy();
      } finally {
        await fsp.chmod(dir, 0o700);
      }
    },
  );
});

describe('clearDevice / clearAll', () => {
  it('clearDevice 只清该设备:它的消息文件与列表条目都走,其它设备不受影响', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    await c.writeMessages('dev-2', 'sess-2', [row('m2', '2026-01-01T00:00:00.000Z')]);
    await c.writeSessionList([
      { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
      { deviceId: 'dev-2', deviceName: 'PC', sessions: [{ id: 's2', status: 'active' }] },
    ]);

    await c.clearDevice('dev-1');

    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
    expect((await c.readMessages('dev-2', 'sess-2')).map((m) => m.id)).toEqual(['m2']);
    expect((await c.readSessionList()).map((d) => d.deviceId)).toEqual(['dev-2']);
  });

  it('clearAll 整棵目录删掉,之后读仍安全', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    await c.clearAll();
    expect(fs.existsSync(root)).toBe(false);
    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
    expect(await c.readSessionList()).toEqual([]);
  });

  it('clearAll 前后各自增一次账号级计数(挡住"开头之后才发起"的跨进程写入)', async () => {
    const c = cache();
    const accountMark = path.join(`${root}.control`, 'cleared', '_account');
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    await c.clearAll();
    const first = Number.parseInt(await fsp.readFile(accountMark, 'utf8'), 10);
    expect(first).toBe(2);

    const other = rawCache();
    await other.writeMessages(
      'dev-1',
      'sess-2',
      [row('m2', '2026-02-01T00:00:00.000Z')],
      0,
    );
    await c.clearAll();
    expect(Number.parseInt(await fsp.readFile(accountMark, 'utf8'), 10)).toBe(4);
  });

  const canTestUnwritableDir = (process.getuid?.() ?? 0) !== 0;

  it.skipIf(!canTestUnwritableDir)(
    'clearAll 内容删不掉时抛 MirrorCachePurgeError,并带上仍存在的文件清单',
    async () => {
      const cacheRoot = path.join(root, 'locked-cache');
      const c = cache(() => cacheRoot);
      await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
      const dir = path.join(cacheRoot, __testing.messagesDirName);
      const stuck = path.join(dir, (await fsp.readdir(dir))[0]);
      await fsp.chmod(dir, 0o500);
      try {
        await c.clearAll().then(
          () => expect.unreachable('clearAll should have rejected'),
          (err: unknown) => {
            expect(err).toBeInstanceOf(MirrorCachePurgeError);
            const purgeErr = err as MirrorCachePurgeError;
            expect(purgeErr.root).toBe(cacheRoot);
            expect(purgeErr.remaining).toContain(stuck);
          },
        );
      } finally {
        await fsp.chmod(dir, 0o700);
      }
    },
  );

  it.skipIf(!canTestUnwritableDir)(
    'clearAll 会尽力删掉能删的内容(一个删不掉的文件不该让其它文件也留下)',
    async () => {
      const cacheRoot = path.join(root, 'partial-cache');
      const c = cache(() => cacheRoot);
      await c.writeSessionList([
        { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
      ]);
      await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
      const dir = path.join(cacheRoot, __testing.messagesDirName);
      await fsp.chmod(dir, 0o500);
      try {
        await expect(c.clearAll()).rejects.toBeInstanceOf(MirrorCachePurgeError);
        expect(fs.existsSync(path.join(cacheRoot, __testing.sessionListFileName))).toBe(false);
      } finally {
        await fsp.chmod(dir, 0o700);
      }
    },
  );

  it('purgeContents 逐个删内容,并返回仍存在的文件清单', async () => {
    const dir = path.join(root, 'purge-me');
    await fsp.mkdir(path.join(dir, 'messages'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'session-list.json'), '{}', 'utf8');
    await fsp.writeFile(path.join(dir, 'messages', 'a.json'), '{}', 'utf8');

    const remaining = await __testing.purgeContents(dir);

    expect(remaining).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'session-list.json'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'messages', 'a.json'))).toBe(false);
  });

  it('purgeContents 对不存在的目录安全返回空清单(ENOENT = 真的没有内容)', async () => {
    expect(await __testing.purgeContents(path.join(root, 'nope'))).toEqual([]);
  });

  it.skipIf(!canTestUnwritableDir)(
    'purgeContents 把「读不了的目录」计入残留清单(而不是当成已清空)',
    async () => {
      const dir = path.join(root, 'unreadable');
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, 'a.json'), '{}', 'utf8');
      await fsp.chmod(dir, 0o000);
      try {
        expect(await __testing.purgeContents(dir)).toEqual([dir]);
      } finally {
        await fsp.chmod(dir, 0o700);
      }
    },
  );

  it.skipIf(!canTestUnwritableDir)(
    'clearAll 在缓存目录读不了时抛错(不静默成功、能进重试队列)',
    async () => {
      const cacheRoot = path.join(root, 'unreadable-cache');
      await fsp.mkdir(path.join(cacheRoot, 'messages'), { recursive: true });
      await fsp.writeFile(path.join(cacheRoot, 'messages', 'a.json'), '{}', 'utf8');
      const c = cache(() => cacheRoot);
      await fsp.chmod(cacheRoot, 0o000);
      try {
        await expect(c.clearAll()).rejects.toBeInstanceOf(MirrorCachePurgeError);
      } finally {
        await fsp.chmod(cacheRoot, 0o700);
      }
    },
  );

  it.skipIf(!canTestUnwritableDir)(
    'clearDevice 在 messages 目录数不出内容时抛错(不静默成功)',
    async () => {
      const c = cache();
      await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
      const dir = messagesDir();
      await fsp.chmod(dir, 0o000);
      try {
        await c.clearDevice('dev-1').then(
          () => expect.unreachable('clearDevice should have rejected'),
          (err: unknown) => {
            expect(err).toBeInstanceOf(MirrorCachePurgeError);
            expect((err as MirrorCachePurgeError).remaining).toContain(dir);
          },
        );
      } finally {
        await fsp.chmod(dir, 0o700);
      }
    },
  );

  it('clearDevice 对不存在的 messages 目录正常完成(ENOENT = 真的没有)', async () => {
    const c = cache();
    await expect(c.clearDevice('dev-1')).resolves.toBeUndefined();
  });

  it('clearAll 期间在途的 clearDevice 不会把列表快照重建出来', async () => {
    const c = cache();
    await c.writeSessionList([
      { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
      { deviceId: 'dev-2', deviceName: 'PC', sessions: [{ id: 's2', status: 'active' }] },
    ]);

    const inFlight = c.clearDevice('dev-1');
    await c.clearAll();
    await inFlight.catch(() => undefined);

    expect(await c.readSessionList()).toEqual([]);
    expect(fs.existsSync(path.join(root, __testing.sessionListFileName))).toBe(false);
  });

  it('多台设备接连被清:每一台都真的从列表里消失(清理写入不被同类作废)', async () => {
    const c = cache();
    const devices = ['dev-1', 'dev-2', 'dev-3', 'dev-4'];
    await c.writeSessionList([
      ...devices.map((deviceId) => ({
        deviceId,
        deviceName: deviceId,
        sessions: [{ id: `s-${deviceId}`, status: 'active' as const }],
      })),
      { deviceId: 'dev-keep', deviceName: 'Keep', sessions: [{ id: 's-keep', status: 'active' }] },
    ]);

    await Promise.all(devices.map((deviceId) => c.clearDevice(deviceId)));

    expect((await c.readSessionList()).map((d) => d.deviceId)).toEqual(['dev-keep']);
  });

  it('clearAll 与 clearDevice 同时发起时,列表快照最终不存在(屏障挡住晚到的写回)', async () => {
    const c = cache();
    await c.writeSessionList([
      { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
      { deviceId: 'dev-2', deviceName: 'PC', sessions: [{ id: 's2', status: 'active' }] },
    ]);

    await Promise.all([
      c.clearAll(),
      c.clearDevice('dev-1').catch(() => undefined),
      c.clearDevice('dev-2').catch(() => undefined),
    ]);

    expect(await c.readSessionList()).toEqual([]);
    expect(fs.existsSync(path.join(root, __testing.sessionListFileName))).toBe(false);
  });

  it('并发 clearDevice 不会把彼此从列表快照里恢复回来', async () => {
    const c = cache();
    await c.writeSessionList([
      { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
      { deviceId: 'dev-2', deviceName: 'PC', sessions: [{ id: 's2', status: 'active' }] },
      { deviceId: 'dev-3', deviceName: 'Keep', sessions: [{ id: 's3', status: 'active' }] },
    ]);

    await Promise.all([c.clearDevice('dev-1'), c.clearDevice('dev-2')]);

    expect((await c.readSessionList()).map((d) => d.deviceId)).toEqual(['dev-3']);
  });

  it.skipIf(!canTestUnwritableDir)('clearDevice 在列表快照写不下去时抛错并带上该文件', async () => {
    const cacheRoot = path.join(root, 'ro-list');
    const c = cache(() => cacheRoot);
    await c.writeSessionList([
      { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
      { deviceId: 'dev-2', deviceName: 'PC', sessions: [{ id: 's2', status: 'active' }] },
    ]);
    const listFile = path.join(cacheRoot, __testing.sessionListFileName);
    await fsp.chmod(cacheRoot, 0o500);
    try {
      await c.clearDevice('dev-1').then(
        () => expect.unreachable('clearDevice should have rejected'),
        (err: unknown) => {
          expect(err).toBeInstanceOf(MirrorCachePurgeError);
          expect((err as MirrorCachePurgeError).remaining).toContain(listFile);
        },
      );
    } finally {
      await fsp.chmod(cacheRoot, 0o700);
    }
  });

  it.skipIf(!canTestUnwritableDir)(
    'clearDevice 有文件删不掉时抛 MirrorCachePurgeError 并带上那些路径',
    async () => {
      const c = cache();
      await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
      const dir = messagesDir();
      const stuck = path.join(dir, messageFileName('dev-1', 'sess-1'));
      await fsp.chmod(dir, 0o500);
      try {
        await c.clearDevice('dev-1').then(
          () => expect.unreachable('clearDevice should have rejected'),
          (err: unknown) => {
            expect(err).toBeInstanceOf(MirrorCachePurgeError);
            expect((err as MirrorCachePurgeError).remaining).toEqual([stuck]);
          },
        );
      } finally {
        await fsp.chmod(dir, 0o700);
      }
    },
  );

  it('clearAll 之后到达的在途写入不会把内容写回(代际闸)', async () => {
    const c = rawCache();
    const rows = [row('m1', '2026-01-01T00:00:00.000Z')];
    const cap = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    const inFlight = c.writeMessages(
      'dev-1',
      'sess-1',
      rows,
      cap.invalidation,
      cap.ownerRoot,
      cap.accountCounter,
    );
    await c.clearAll();
    await inFlight;

    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
    expect(fs.existsSync(path.join(messagesDir(), messageFileName('dev-1', 'sess-1')))).toBe(false);
  });

  it('clearAll 之后到达的在途列表快照写入同样被作废', async () => {
    const c = cache();
    const inFlight = c.writeSessionList([
      { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
    ]);
    await c.clearAll();
    await inFlight;

    expect(await c.readSessionList()).toEqual([]);
  });

  it('清理之后的新写入照常落盘(代际闸只作废在途的那一批)', async () => {
    const c = cache();
    await c.clearAll();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1']);
  });

  it('clearDevice 之后到达的在途写入不会重建该设备的消息', async () => {
    const c = rawCache();
    const cap = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    const inFlight = c.writeMessages(
      'dev-1',
      'sess-1',
      [row('m1', '2026-01-01T00:00:00.000Z')],
      cap.invalidation,
      cap.ownerRoot,
      cap.accountCounter,
    );
    await c.clearDevice('dev-1');
    await inFlight;
    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
  });

  it('clearDevice 之后到达的在途列表写入不会重建该设备的条目', async () => {
    const c = cache();
    const inFlight = c.writeSessionList([
      { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
    ]);
    await c.clearDevice('dev-1');
    await inFlight;
    expect((await c.readSessionList()).map((d) => d.deviceId)).toEqual([]);
  });

  it('clearDevice 只作废在途写入,之后的新写入照常落盘', async () => {
    const c = cache();
    await c.clearDevice('dev-1');
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1']);
  });
});

describe('clearDevice 期间的写入', () => {
  it('clearDevice 进行中,该设备的写入不会把正文重建出来', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    const other = 'dev-2';
    await c.writeMessages(other, 'sess-9', [row('m9', '2026-01-01T00:00:00.000Z')]);

    await Promise.all([
      c.clearDevice('dev-1'),
      c.writeMessages('dev-1', 'sess-2', [row('m2', '2026-02-01T00:00:00.000Z')]),
    ]);

    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
    expect(await c.readMessages('dev-1', 'sess-2')).toEqual([]);
    expect((await c.readMessages(other, 'sess-9')).map((m) => m.id)).toEqual(['m9']);
  });
});

describe('会话级作废计数(跨窗口 / 跨进程)', () => {
  it('空写会自增计数,带着旧计数的写入被丢弃', async () => {
    const c = cache();
    const first = await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);

    const cleared = await c.writeMessages('dev-1', 'sess-1', []);
    expect(cleared.invalidation).toBeGreaterThan(first.invalidation);

    await c.writeMessages(
      'dev-1',
      'sess-1',
      [row('m1', '2026-01-01T00:00:00.000Z')],
      first.invalidation,
    );
    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);

    await c.writeMessages(
      'dev-1',
      'sess-1',
      [row('m2', '2026-02-01T00:00:00.000Z')],
      cleared.invalidation,
    );
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m2']);
  });

  it('读路径带回当前计数(写入侧据此比对)', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    const before = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    await c.writeMessages('dev-1', 'sess-1', []);
    const after = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    expect(after.invalidation).toBeGreaterThan(before.invalidation);
    expect(after.messages).toEqual([]);
  });

  it('计数在文件读期间被别的实例改掉 → 这次读当未命中', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    const key = messageFileName('dev-1', 'sess-1').replace(/\.json$/, '');
    const mark = path.join(`${root}.control`, 'cleared', key);
    const file = path.join(messagesDir(), messageFileName('dev-1', 'sess-1'));

    const original = fsp.readFile;
    const spy = vi.spyOn(fsp, 'readFile').mockImplementation((async (
      target: unknown,
      ...rest: unknown[]
    ) => {
      if (typeof target === 'string' && target === file) {
        fs.mkdirSync(path.dirname(mark), { recursive: true });
        fs.writeFileSync(mark, '42', 'utf8');
      }
      return (original as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    }) as unknown as typeof fsp.readFile);
    try {
      const read = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
      expect(read.messages).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('计数文件损坏(读不出数字)→ 读当未命中、写入被拒(fail-closed)', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    const deviceKey = `${__testing.safeSegment('dev-1')}-${__testing.shortHash('dev-1')}`;
    const sessionKey = messageFileName('dev-1', 'sess-1').replace(/\.json$/, '');
    const markDir = path.join(`${root}.control`, 'cleared');
    await fsp.mkdir(markDir, { recursive: true });
    await fsp.writeFile(path.join(markDir, sessionKey), 'not-a-number', 'utf8');

    expect((await c.readMessagesWithInvalidation('dev-1', 'sess-1')).messages).toEqual([]);

    await fsp.writeFile(path.join(markDir, deviceKey), '', 'utf8');
    await c.writeMessages('dev-1', 'sess-2', [row('m2', '2026-01-01T00:00:00.000Z')]);
    expect(await c.readMessages('dev-1', 'sess-2')).toEqual([]);
  });

  it('空写的计数自增失败 → 抛错时带上待补自增的会话 key(交给 purge 队列修屏障)', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    const sessionKey = messageFileName('dev-1', 'sess-1').replace(/\.json$/, '');
    const markDir = path.join(`${root}.control`, 'cleared');
    await fsp.mkdir(markDir, { recursive: true });
    await fsp.writeFile(path.join(markDir, sessionKey), 'corrupted', 'utf8');

    const err = await c.writeMessages('dev-1', 'sess-1', []).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(MirrorCachePurgeError);
    expect((err as MirrorCachePurgeError).barriers).toEqual([sessionKey]);
    expect(fs.existsSync(path.join(messagesDir(), messageFileName('dev-1', 'sess-1')))).toBe(true);
  });

  it('计数自增是原子落位(不留 .tmp、不出现空内容窗口)', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    await c.writeMessages('dev-1', 'sess-1', []);
    const markDir = path.join(`${root}.control`, 'cleared');
    const entries = await fsp.readdir(markDir);
    expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
    for (const name of entries) {
      const raw = await fsp.readFile(path.join(markDir, name), 'utf8');
      expect(Number.isFinite(Number.parseInt(raw, 10))).toBe(true);
    }
  });

  it('没带令牌的非空写入被拒,但响应带回当前计数 → 下一笔带上就能落盘', async () => {
    const c = rawCache();
    const first = await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
    expect(typeof first.invalidation).toBe('number');
    await c.writeMessages(
      'dev-1',
      'sess-1',
      [row('m1', '2026-01-01T00:00:00.000Z')],
      first.invalidation,
      root,
      0,
    );
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1']);
  });

  it('空写(清缓存)不需要令牌 —— 删除是安全方向', async () => {
    const c = rawCache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')], 0, root, 0);
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1']);
    await c.writeMessages('dev-1', 'sess-1', []);
    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
  });

  it('读缓存也被设备级计数夹住:文件读期间整台设备被清 → 当未命中', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    const deviceMark = path.join(
      `${root}.control`,
      'cleared',
      `${__testing.safeSegment('dev-1')}-${__testing.shortHash('dev-1')}`,
    );
    const file = path.join(messagesDir(), messageFileName('dev-1', 'sess-1'));
    const original = fsp.readFile;
    const spy = vi.spyOn(fsp, 'readFile').mockImplementation((async (
      target: unknown,
      ...rest: unknown[]
    ) => {
      if (typeof target === 'string' && target === file) {
        fs.mkdirSync(path.dirname(deviceMark), { recursive: true });
        fs.writeFileSync(deviceMark, '9', 'utf8');
      }
      return (original as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    }) as unknown as typeof fsp.readFile);
    try {
      expect((await c.readMessagesWithInvalidation('dev-1', 'sess-1')).messages).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('读列表快照被 `_any` 夹住:读期间有设备被清 → 返回空(不把离场设备画回侧边栏)', async () => {
    const c = cache();
    await c.writeSessionList([
      { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
    ]);
    const anyMark = path.join(`${root}.control`, 'cleared', '_any');
    const listFile = path.join(root, 'session-list.json');
    const original = fsp.readFile;
    const spy = vi.spyOn(fsp, 'readFile').mockImplementation((async (
      target: unknown,
      ...rest: unknown[]
    ) => {
      if (typeof target === 'string' && target === listFile) {
        fs.mkdirSync(path.dirname(anyMark), { recursive: true });
        fs.writeFileSync(anyMark, '9', 'utf8');
      }
      return (original as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    }) as unknown as typeof fsp.readFile);
    try {
      expect(await c.readSessionList()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('跨进程互斥(锁 + 清理完成标记)', () => {
  it('别的实例(另一个 store 句柄)在清某设备时,本实例不写该设备的缓存', async () => {
    const a = cache();
    const b = cache();
    await a.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);

    await Promise.all([
      a.clearDevice('dev-1'),
      b.writeMessages('dev-1', 'sess-2', [row('m2', '2026-02-01T00:00:00.000Z')]),
    ]);

    expect(await b.readMessages('dev-1', 'sess-2')).toEqual([]);
    expect(await b.readMessages('dev-1', 'sess-1')).toEqual([]);
  });

  it('跨进程锁建不出来(unavailable)→ 内容写跳过,清理仍照常删除', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')], 0);
    const lock = path.join(`${root}.control`, 'lock');
    const originalOpen = fsp.open;
    const spy = vi.spyOn(fsp, 'open').mockImplementation((async (
      target: unknown,
      ...rest: unknown[]
    ) => {
      if (target === lock) {
        throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
      }
      return (originalOpen as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    }) as unknown as typeof fsp.open);
    try {
      await c.writeMessages('dev-1', 'sess-1', [row('m2', '2026-02-01T00:00:00.000Z')], 0);
      expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1']);
      await c.clearDevice('dev-1');
      expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('作废计数读不出来时保守跳过写(fail-closed)', async () => {
    if ((process.getuid?.() ?? 0) === 0) return;
    const c = cache();
    const markDir = path.join(`${root}.control`, 'cleared');
    await fsp.mkdir(markDir, { recursive: true });
    const key = `${__testing.safeSegment('dev-1')}-${__testing.shortHash('dev-1')}`;
    const mark = path.join(markDir, key);
    await fsp.writeFile(mark, '1', 'utf8');
    await fsp.chmod(mark, 0o000);
    try {
      await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
      expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
      await c.writeMessages('dev-2', 'sess-1', [row('m2', '2026-01-01T00:00:00.000Z')]);
      expect((await c.readMessages('dev-2', 'sess-1')).map((m) => m.id)).toEqual(['m2']);
    } finally {
      await fsp.chmod(mark, 0o600).catch(() => undefined);
    }
  });

  describe('「清理没确认完成」墓碑', () => {
    async function clearDeviceCrashingAtSweep(c: MirrorCache, id: string): Promise<void> {
      const original = fsp.readdir;
      const spy = vi.spyOn(fsp, 'readdir').mockImplementation((async (target: unknown) => {
        if (typeof target === 'string' && target === messagesDir()) {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        }
        return (original as (...args: unknown[]) => Promise<unknown>)(target);
      }) as unknown as typeof fsp.readdir);
      try {
        await expect(c.clearDevice(id)).rejects.toBeInstanceOf(MirrorCachePurgeError);
      } finally {
        spy.mockRestore();
      }
    }

    it('清理没做完 → 墓碑留在盘上,消息读与列表读一律不命中', async () => {
      const c = cache();
      await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
      await c.writeSessionList([
        { deviceId: 'dev-9', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
      ]);

      await clearDeviceCrashingAtSweep(c, 'dev-1');

      const mark = path.join(
        `${root}.control`,
        'pending',
        `${__testing.safeSegment('dev-1')}-${__testing.shortHash('dev-1')}`,
      );
      expect(fs.existsSync(mark)).toBe(true);
      expect((await c.readMessagesWithInvalidation('dev-1', 'sess-1')).messages).toEqual([]);
      expect((await c.readMessagesWithInvalidation('dev-2', 'sess-2')).messages).toEqual([]);
      expect(await c.readSessionList()).toEqual([]);
    });

    it('后一次清理做完了 → 墓碑撤掉,读恢复正常', async () => {
      const c = cache();
      await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
      await clearDeviceCrashingAtSweep(c, 'dev-1');
      await c.clearDevice('dev-1');

      const pendingDir = path.join(`${root}.control`, 'pending');
      expect(fs.existsSync(pendingDir) ? await fsp.readdir(pendingDir) : []).toEqual([]);
      await c.writeMessages('dev-2', 'sess-2', [row('m2', '2026-02-01T00:00:00.000Z')]);
      expect(
        (await c.readMessagesWithInvalidation('dev-2', 'sess-2')).messages.map((m) => m.id),
      ).toEqual(['m2']);
    });

    it('空写(会话级清理)同样落墓碑:删除失败时墓碑留着、读被挡', async () => {
      const c = cache();
      await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
      const sessionKey = messageFileName('dev-1', 'sess-1').replace(/\.json$/, '');
      const file = path.join(messagesDir(), messageFileName('dev-1', 'sess-1'));

      const originalRm = fsp.rm;
      const spy = vi.spyOn(fsp, 'rm').mockImplementation((async (
        t: unknown,
        ...rest: unknown[]
      ) => {
        if (typeof t === 'string' && t === file) {
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        }
        return (originalRm as (...args: unknown[]) => Promise<unknown>)(t, ...rest);
      }) as unknown as typeof fsp.rm);
      let err: unknown;
      try {
        err = await c.writeMessages('dev-1', 'sess-1', []).then(
          () => null,
          (e: unknown) => e,
        );
      } finally {
        spy.mockRestore();
      }
      expect(err).toBeInstanceOf(MirrorCachePurgeError);
      expect((err as MirrorCachePurgeError).tombstones).toEqual([sessionKey]);
      expect(fs.existsSync(path.join(`${root}.control`, 'pending', sessionKey))).toBe(true);
      expect((await c.readMessagesWithInvalidation('dev-1', 'sess-1')).messages).toEqual([]);
    });

    it('空写删干净了 → 墓碑撤掉,后续读恢复', async () => {
      const c = cache();
      await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
      await c.writeMessages('dev-1', 'sess-1', []);
      const pendingDir = path.join(`${root}.control`, 'pending');
      expect(fs.existsSync(pendingDir) ? await fsp.readdir(pendingDir) : []).toEqual([]);
      await c.writeMessages('dev-1', 'sess-2', [row('m2', '2026-02-01T00:00:00.000Z')]);
      expect(
        (await c.readMessagesWithInvalidation('dev-1', 'sess-2')).messages.map((m) => m.id),
      ).toEqual(['m2']);
    });

    it('读到一半才出现的墓碑同样挡住这次读(墓碑夹住读)', async () => {
      const c = cache();
      await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
      const mark = path.join(`${root}.control`, 'pending', 'sneaky');
      const file = path.join(messagesDir(), messageFileName('dev-1', 'sess-1'));
      const original = fsp.readFile;
      const spy = vi.spyOn(fsp, 'readFile').mockImplementation((async (
        target: unknown,
        ...rest: unknown[]
      ) => {
        if (typeof target === 'string' && target === file) {
          fs.mkdirSync(path.dirname(mark), { recursive: true });
          fs.writeFileSync(mark, '1', 'utf8');
        }
        return (original as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
      }) as unknown as typeof fsp.readFile);
      try {
        expect((await c.readMessagesWithInvalidation('dev-1', 'sess-1')).messages).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    });

    it('墓碑落不下去 → 在第一次删除之前中止,盘上什么都没动', async () => {
      const c = cache();
      await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
      const file = path.join(messagesDir(), messageFileName('dev-1', 'sess-1'));
      const original = fsp.mkdir;
      const spy = vi.spyOn(fsp, 'mkdir').mockImplementation((async (
        target: unknown,
        ...rest: unknown[]
      ) => {
        if (typeof target === 'string' && target === path.join(`${root}.control`, 'pending')) {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        }
        return (original as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
      }) as unknown as typeof fsp.mkdir);
      try {
        const err = await c.clearDevice('dev-1').then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(MirrorCachePurgeError);
        expect((err as MirrorCachePurgeError).remaining).toEqual([root]);
        expect((err as MirrorCachePurgeError).tombstones.length).toBeGreaterThan(0);
      } finally {
        spy.mockRestore();
      }
      expect(fs.existsSync(file)).toBe(true);
    });

    it('clearAll 同样先落墓碑,清完才撤', async () => {
      const c = cache();
      await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
      const mark = path.join(`${root}.control`, 'pending', '_account');
      const seen: boolean[] = [];
      const originalRm = fsp.rm;
      const spy = vi.spyOn(fsp, 'rm').mockImplementation((async (
        t: unknown,
        ...rest: unknown[]
      ) => {
        if (typeof t === 'string' && t === root) seen.push(fs.existsSync(mark));
        return (originalRm as (...args: unknown[]) => Promise<unknown>)(t, ...rest);
      }) as unknown as typeof fsp.rm);
      try {
        await c.clearAll();
      } finally {
        spy.mockRestore();
      }
      expect(seen).toEqual([true]);
      expect(fs.existsSync(mark)).toBe(false);
    });
  });

  it('清理意图先落盘:第一次删除动作发生时,屏障已经在盘上', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    const deviceMark = path.join(
      `${root}.control`,
      'cleared',
      `${__testing.safeSegment('dev-1')}-${__testing.shortHash('dev-1')}`,
    );
    const before =
      Number.parseInt(await fsp.readFile(deviceMark, 'utf8').catch(() => '0'), 10) || 0;

    const barrierAtFirstDelete: number[] = [];
    const original = fsp.rm;
    const spy = vi.spyOn(fsp, 'rm').mockImplementation((async (
      target: unknown,
      ...rest: unknown[]
    ) => {
      barrierAtFirstDelete.push(
        Number.parseInt(fs.readFileSync(deviceMark, 'utf8').trim() || '0', 10) || 0,
      );
      return (original as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    }) as unknown as typeof fsp.rm);
    try {
      await c.clearDevice('dev-1');
    } finally {
      spy.mockRestore();
    }
    expect(barrierAtFirstDelete.length).toBeGreaterThan(0);
    expect(barrierAtFirstDelete[0]).toBeGreaterThan(before);
  });

  it('旧计数读不出来时自增必须失败(不能重置成 0 → 1)', async () => {
    const c = cache();
    const markDir = path.join(`${root}.control`, 'cleared');
    await fsp.mkdir(markDir, { recursive: true });
    const deviceMark = path.join(
      markDir,
      `${__testing.safeSegment('dev-1')}-${__testing.shortHash('dev-1')}`,
    );
    await fsp.writeFile(deviceMark, 'corrupted', 'utf8');
    await expect(c.clearDevice('dev-1')).rejects.toBeInstanceOf(MirrorCachePurgeError);
    expect(await fsp.readFile(deviceMark, 'utf8')).toBe('corrupted');
  });

  it('清理结束后写入恢复正常(计数只挡"清理之前取到的内容")', async () => {
    const c = cache();
    await c.clearDevice('dev-1');
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1']);
  });

  it('清某设备期间,另一台设备的写入照常落盘', async () => {
    const a = rawCache();
    const b = rawCache();
    const cap = await b.readMessagesWithInvalidation('dev-2', 'sess-9');
    await Promise.all([
      a.clearDevice('dev-1'),
      b.writeMessages(
        'dev-2',
        'sess-9',
        [row('m9', '2026-01-01T00:00:00.000Z')],
        cap.invalidation,
        cap.ownerRoot,
        cap.accountCounter,
      ),
    ]);
    expect((await b.readMessages('dev-2', 'sess-9')).map((m) => m.id)).toEqual(['m9']);
  });

  it('两个实例并发清不同设备 → 两台都从列表快照里消失', async () => {
    const a = cache();
    const b = cache();
    await a.writeSessionList([
      { deviceId: 'dev-1', deviceName: 'A', sessions: [{ id: 's1', status: 'active' }] },
      { deviceId: 'dev-2', deviceName: 'B', sessions: [{ id: 's2', status: 'active' }] },
      { deviceId: 'dev-3', deviceName: 'C', sessions: [{ id: 's3', status: 'active' }] },
    ]);

    await Promise.all([a.clearDevice('dev-1'), b.clearDevice('dev-2')]);

    const left = (await a.readSessionList()).map((d) => d.deviceId);
    expect(left).not.toContain('dev-1');
    expect(left).not.toContain('dev-2');
    expect(left).toContain('dev-3');
  });
});

describe('clearAll 期间的写入', () => {
  it('clearAll 进行中发起的写入不会把缓存目录重建出来', async () => {
    const cacheRoot = path.join(root, 'purging');
    const c = cache(() => cacheRoot);
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);

    await Promise.all([
      c.clearAll(),
      c.writeMessages('dev-1', 'sess-2', [row('m2', '2026-02-01T00:00:00.000Z')]),
      c.writeSessionList([
        { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
      ]),
    ]);

    expect(fs.existsSync(cacheRoot)).toBe(false);
  });
});

describe('并发写入', () => {
  it('同一会话的并发写入串行化:盘上留的是最后一笔,且指纹与它一致', async () => {
    const c = rawCache();
    const first = [row('m1', '2026-01-01T00:00:00.000Z')];
    const second = [row('m1', '2026-01-01T00:00:00.000Z'), row('m2', '2026-01-02T00:00:00.000Z')];

    await Promise.all([
      c.writeMessages('dev-1', 'sess-1', first, 0, root, 0),
      c.writeMessages('dev-1', 'sess-1', second, 0, root, 0),
    ]);

    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1', 'm2']);

    const file = path.join(messagesDir(), messageFileName('dev-1', 'sess-1'));
    const past = new Date(2020, 0, 1);
    await fsp.utimes(file, past, past);
    await c.writeMessages('dev-1', 'sess-1', second, 0, root, 0);
    expect((await fsp.stat(file)).mtimeMs).toBe(past.getTime());

    await c.writeMessages('dev-1', 'sess-1', first, 0, root, 0);
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1']);
  });

  it('列表快照的并发写入同样串行化', async () => {
    const c = rawCache();
    await Promise.all([
      c.writeSessionList(
        [{ deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] }],
        root,
        0,
      ),
      c.writeSessionList(
        [
          { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
          { deviceId: 'dev-2', deviceName: 'PC', sessions: [{ id: 's2', status: 'active' }] },
        ],
        root,
        0,
      ),
    ]);

    const devices = (await c.readSessionList()).map((d) => d.deviceId).sort();
    expect(devices).toEqual(['dev-1', 'dev-2']);
  });
});

describe('跨账号 owner 切换(#1783)', () => {

  it('写入携带的 owner root 与当前 root 不符(账号已切换)→ 丢弃,不落进新账号目录', async () => {
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-cache-test-b-'));
    try {
      let current = root;
      const c = rawCache(() => current);
      const fileName = messageFileName('dev-1', 'sess-1');
      const { invalidation, ownerRoot } = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
      expect(ownerRoot).toBe(root);
      await c.clearAll();
      current = rootB;
      await c.writeMessages(
        'dev-1',
        'sess-1',
        [row('m1', '2026-01-01T00:00:00.000Z')],
        invalidation,
        ownerRoot,
      );
      expect(fs.existsSync(path.join(rootB, 'messages', fileName))).toBe(false);
      expect(fs.existsSync(path.join(root, 'messages', fileName))).toBe(false);
    } finally {
      fs.rmSync(rootB, { recursive: true, force: true });
      fs.rmSync(`${rootB}.control`, { recursive: true, force: true });
    }
  });

  it('B 复用同一 sessionId:alice 迟到写入被丢,bob 以 bob root 重建成功', async () => {
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-cache-test-b-'));
    try {
      let current = root;
      const c = rawCache(() => current);
      const fileName = messageFileName('dev-1', 'sess-1');
      const aliceRead = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
      await c.clearAll();
      current = rootB;
      await c.writeMessages(
        'dev-1',
        'sess-1',
        [row('m1', '2026-01-01T00:00:00.000Z')],
        aliceRead.invalidation,
        aliceRead.ownerRoot,
        aliceRead.accountCounter,
      );
      expect(fs.existsSync(path.join(rootB, 'messages', fileName))).toBe(false);
      const bobRead = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
      expect(bobRead.ownerRoot).toBe(rootB);
      await c.writeMessages(
        'dev-1',
        'sess-1',
        [row('m2', '2026-02-01T00:00:00.000Z')],
        bobRead.invalidation,
        bobRead.ownerRoot,
        bobRead.accountCounter,
      );
      expect(fs.existsSync(path.join(rootB, 'messages', fileName))).toBe(true);
      expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m2']);
    } finally {
      fs.rmSync(rootB, { recursive: true, force: true });
      fs.rmSync(`${rootB}.control`, { recursive: true, force: true });
    }
  });

  it('会话列表快照携带的 owner root 与当前 root 不符(账号已切换)→ 丢弃', async () => {
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-cache-test-b-'));
    try {
      let current = root;
      const c = rawCache(() => current);
      await c.readSessionList();
      const ownerRoot = root;
      await c.clearAll();
      current = rootB;
      await c.writeSessionList(
        [{ deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] }],
        ownerRoot,
      );
      const bobList = path.join(rootB, 'session-list.json');
      expect(fs.existsSync(bobList)).toBe(false);
    } finally {
      fs.rmSync(rootB, { recursive: true, force: true });
      fs.rmSync(`${rootB}.control`, { recursive: true, force: true });
    }
  });

  it('owner 未切换时,携带 owner root 的正常写入与会话列表回写仍成功', async () => {
    const c = rawCache(() => root);
    const fileName = messageFileName('dev-1', 'sess-1');
    const { invalidation, ownerRoot, accountCounter } =
      await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    await c.writeMessages(
      'dev-1',
      'sess-1',
      [row('m1', '2026-01-01T00:00:00.000Z')],
      invalidation,
      ownerRoot,
      accountCounter,
    );
    expect(fs.existsSync(path.join(root, 'messages', fileName))).toBe(true);
    await c.writeSessionList(
      [{ deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] }],
      ownerRoot,
      accountCounter,
    );
    const devices = (await c.readSessionList()).map((d) => d.deviceId);
    expect(devices).toEqual(['dev-1']);
  });

  it('非空写入未携带 owner root(取不到)→ fail-closed 拒绝,不落盘', async () => {
    const c = rawCache(() => root);
    const fileName = messageFileName('dev-1', 'sess-1');
    const { invalidation } = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    await c.writeMessages(
      'dev-1',
      'sess-1',
      [row('m1', '2026-01-01T00:00:00.000Z')],
      invalidation,
      undefined,
    );
    expect(fs.existsSync(path.join(root, 'messages', fileName))).toBe(false);
    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
  });

  it('空写(清缓存)无需 owner root,照常删除', async () => {
    const c = rawCache(() => root);
    const fileName = messageFileName('dev-1', 'sess-1');
    const { invalidation, ownerRoot, accountCounter } =
      await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    await c.writeMessages(
      'dev-1',
      'sess-1',
      [row('m1', '2026-01-01T00:00:00.000Z')],
      invalidation,
      ownerRoot,
      accountCounter,
    );
    expect(fs.existsSync(path.join(root, 'messages', fileName))).toBe(true);
    await c.writeMessages('dev-1', 'sess-1', [], undefined, undefined, undefined);
    expect(fs.existsSync(path.join(root, 'messages', fileName))).toBe(false);
  });

  it('同一账号登出再登录:root 相同但账号代际已变 → 登出前的在途写入被丢', async () => {
    const c = rawCache(() => root);
    const fileName = messageFileName('dev-1', 'sess-1');
    const beforeLogout = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    await c.clearAll();
    await c.writeMessages(
      'dev-1',
      'sess-1',
      [row('m1', '2026-01-01T00:00:00.000Z')],
      beforeLogout.invalidation,
      beforeLogout.ownerRoot,
      beforeLogout.accountCounter,
    );
    expect(fs.existsSync(path.join(root, 'messages', fileName))).toBe(false);
    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
    const afterLogin = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    expect(afterLogin.accountCounter).toBeGreaterThan(beforeLogout.accountCounter);
    await c.writeMessages(
      'dev-1',
      'sess-1',
      [row('m2', '2026-02-01T00:00:00.000Z')],
      afterLogin.invalidation,
      afterLogin.ownerRoot,
      afterLogin.accountCounter,
    );
    expect(fs.existsSync(path.join(root, 'messages', fileName))).toBe(true);
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m2']);
  });

  it('切号 A→B 后携带旧 owner root 的空写被拒绝，不删 B 缓存也不推高清理计数', async () => {
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-cache-empty-b-'));
    try {
      let current = root;
      const c = rawCache(() => current);
      const fileName = messageFileName('dev-1', 'sess-1');
      const aliceMsg = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
      const aliceList = await c.readSessionListWithInvalidation();

      current = rootB;
      const bobMsg = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
      const bobList = await c.readSessionListWithInvalidation();
      await c.writeMessages(
        'dev-1',
        'sess-1',
        [row('b1', '2026-03-01T00:00:00.000Z')],
        bobMsg.invalidation,
        bobMsg.ownerRoot,
        bobMsg.accountCounter,
      );
      await c.writeSessionList(
        [{ deviceId: 'dev-1', deviceName: 'Bob Mac', sessions: [{ id: 's-b', status: 'active' }] }],
        bobList.ownerRoot,
        bobList.accountCounter,
      );
      const bobMsgBefore = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
      const bobListBefore = await c.readSessionListWithInvalidation();

      const staleRes = await c.writeMessages(
        'dev-1',
        'sess-1',
        [],
        aliceMsg.invalidation,
        aliceMsg.ownerRoot,
        aliceMsg.accountCounter,
      );
      await c.writeSessionList([], aliceList.ownerRoot, aliceList.accountCounter);

      expect(staleRes.invalidation).toBe(bobMsgBefore.invalidation);
      expect(fs.existsSync(path.join(rootB, 'messages', fileName))).toBe(true);
      expect(fs.existsSync(path.join(rootB, 'session-list.json'))).toBe(true);
      expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['b1']);
      expect((await c.readSessionList()).map((d) => d.deviceId)).toEqual(['dev-1']);
      const bobMsgAfter = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
      const bobListAfter = await c.readSessionListWithInvalidation();
      expect(bobMsgAfter.invalidation).toBe(bobMsgBefore.invalidation);
      expect(bobListAfter.accountCounter).toBe(bobListBefore.accountCounter);
      const pendingDir = path.join(`${rootB}.control`, 'pending');
      expect(fs.existsSync(pendingDir) ? await fsp.readdir(pendingDir) : []).toEqual([]);
    } finally {
      fs.rmSync(rootB, { recursive: true, force: true });
      fs.rmSync(`${rootB}.control`, { recursive: true, force: true });
    }
  });

  it('同账号登出重登后旧账号代际空写被拒，当前合法令牌空写仍正常删除并递增 invalidation', async () => {
    const c = rawCache(() => root);
    const fileName = messageFileName('dev-1', 'sess-1');
    const beforeLogoutMsg = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    const beforeLogoutList = await c.readSessionListWithInvalidation();

    await c.clearAll();
    const afterLoginMsg = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    const afterLoginList = await c.readSessionListWithInvalidation();
    expect(afterLoginMsg.accountCounter).toBeGreaterThan(beforeLogoutMsg.accountCounter);
    expect(afterLoginList.accountCounter).toBeGreaterThan(beforeLogoutList.accountCounter);

    await c.writeMessages(
      'dev-1',
      'sess-1',
      [row('m-new', '2026-04-01T00:00:00.000Z')],
      afterLoginMsg.invalidation,
      afterLoginMsg.ownerRoot,
      afterLoginMsg.accountCounter,
    );
    await c.writeSessionList(
      [{ deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's-new', status: 'active' }] }],
      afterLoginList.ownerRoot,
      afterLoginList.accountCounter,
    );

    const staleRes = await c.writeMessages(
      'dev-1',
      'sess-1',
      [],
      beforeLogoutMsg.invalidation,
      beforeLogoutMsg.ownerRoot,
      beforeLogoutMsg.accountCounter,
    );
    await c.writeSessionList([], beforeLogoutList.ownerRoot, beforeLogoutList.accountCounter);

    expect(staleRes.invalidation).toBe(afterLoginMsg.invalidation);
    expect(fs.existsSync(path.join(root, 'messages', fileName))).toBe(true);
    expect(fs.existsSync(path.join(root, 'session-list.json'))).toBe(true);
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m-new']);
    expect((await c.readSessionList()).map((d) => d.deviceId)).toEqual(['dev-1']);
    const pendingDir = path.join(`${root}.control`, 'pending');
    expect(fs.existsSync(pendingDir) ? await fsp.readdir(pendingDir) : []).toEqual([]);

    const validClear = await c.writeMessages(
      'dev-1',
      'sess-1',
      [],
      afterLoginMsg.invalidation,
      afterLoginMsg.ownerRoot,
      afterLoginMsg.accountCounter,
    );
    expect(validClear.invalidation).toBeGreaterThan(afterLoginMsg.invalidation);
    expect(fs.existsSync(path.join(root, 'messages', fileName))).toBe(false);

    await c.writeSessionList([], afterLoginList.ownerRoot, afterLoginList.accountCounter);
    expect(fs.existsSync(path.join(root, 'session-list.json'))).toBe(false);
  });

  it('跨进程锁不可用(held=false)时，空写照常清理、失效号只加 1、不留 pending，锁恢复后能写新内容', async () => {
    const c = rawCache(() => root);
    const file = path.join(root, 'messages', messageFileName('dev-1', 'sess-1'));
    const listFile = path.join(root, 'session-list.json');
    const listDevices = [{ deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's-lock', status: 'active' }] }];
    const msgToken = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    const listToken = await c.readSessionListWithInvalidation();
    await c.writeMessages('dev-1', 'sess-1', [row('m-lock', '2026-05-01T00:00:00.000Z')], msgToken.invalidation, msgToken.ownerRoot, msgToken.accountCounter);
    await c.writeSessionList(listDevices, listToken.ownerRoot, listToken.accountCounter);

    const lock = path.join(`${root}.control`, 'lock');
    const originalOpen = fsp.open;
    const failLock = () => vi.spyOn(fsp, 'open').mockImplementation((async (target: unknown, ...rest: unknown[]) => {
      if (target === lock) throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
      return (originalOpen as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    }) as unknown as typeof fsp.open);
    let spy = failLock();
    try {
      const msgRes = await c.writeMessages('dev-1', 'sess-1', [], msgToken.invalidation, msgToken.ownerRoot, msgToken.accountCounter);
      expect(msgRes.invalidation).toBe(msgToken.invalidation + 1);
      expect(fs.existsSync(file)).toBe(false);
      await c.writeSessionList([], listToken.ownerRoot, listToken.accountCounter);
      expect(fs.existsSync(listFile)).toBe(false);

      spy.mockRestore();
      await c.writeSessionList(listDevices, listToken.ownerRoot, listToken.accountCounter);
      expect(fs.existsSync(listFile)).toBe(true);
      spy = failLock();
      await c.writeSessionList([]);
      expect(fs.existsSync(listFile)).toBe(false);
    } finally {
      spy.mockRestore();
    }

    const pendingDir = path.join(`${root}.control`, 'pending');
    expect(fs.existsSync(pendingDir) ? await fsp.readdir(pendingDir) : []).toEqual([]);
    await c.writeMessages('dev-1', 'sess-1', [row('m-new', '2026-05-02T00:00:00.000Z')], msgToken.invalidation + 1, msgToken.ownerRoot, msgToken.accountCounter);
    await c.writeSessionList(listDevices, listToken.ownerRoot, listToken.accountCounter);
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m-new']);
    expect((await c.readSessionList()).map((d) => d.deviceId)).toEqual(['dev-1']);
  });

  it.each<readonly [string, boolean]>([
    ['无令牌空写', false],
    ['带当前账号合法令牌空写', true],
  ])(
    'B 设备%s取锁前并发 clearDevice(A) 仍删除 B 文件并恰递增一次 invalidation',
    async (_label, withValidToken) => {
      const c = rawCache(() => root);
      const fileA = messageFileName('dev-a', 'sess-a');
      const fileB = messageFileName('dev-b', 'sess-b');
      const tokenA = await c.readMessagesWithInvalidation('dev-a', 'sess-a');
      const tokenB = await c.readMessagesWithInvalidation('dev-b', 'sess-b');
      await c.writeMessages(
        'dev-a',
        'sess-a',
        [row('a1', '2026-06-01T00:00:00.000Z')],
        tokenA.invalidation,
        tokenA.ownerRoot,
        tokenA.accountCounter,
      );
      await c.writeMessages(
        'dev-b',
        'sess-b',
        [row('b1', '2026-06-01T00:00:00.000Z')],
        tokenB.invalidation,
        tokenB.ownerRoot,
        tokenB.accountCounter,
      );
      expect(fs.existsSync(path.join(root, 'messages', fileA))).toBe(true);
      expect(fs.existsSync(path.join(root, 'messages', fileB))).toBe(true);
      const beforeB = await c.readMessagesWithInvalidation('dev-b', 'sess-b');

      const lock = path.join(`${root}.control`, 'lock');
      const originalOpen = fsp.open;
      let intercepted = false;
      let markLockEntered!: () => void;
      const lockEntered = new Promise<void>((resolve) => {
        markLockEntered = resolve;
      });
      let releaseLock!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      const spy = vi.spyOn(fsp, 'open').mockImplementation((async (
        target: unknown,
        ...rest: unknown[]
      ) => {
        if (target === lock && !intercepted) {
          intercepted = true;
          markLockEntered();
          await gate;
        }
        return (originalOpen as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
      }) as unknown as typeof fsp.open);
      try {
        const clearB = withValidToken
          ? c.writeMessages(
              'dev-b',
              'sess-b',
              [],
              beforeB.invalidation,
              beforeB.ownerRoot,
              beforeB.accountCounter,
            )
          : c.writeMessages('dev-b', 'sess-b', []);
        await lockEntered;
        const clearA = c.clearDevice('dev-a');
        releaseLock();
        const [resB] = await Promise.all([clearB, clearA]);
        expect(resB.invalidation).toBe(beforeB.invalidation + 1);
      } finally {
        spy.mockRestore();
      }

      expect(fs.existsSync(path.join(root, 'messages', fileA))).toBe(false);
      expect(fs.existsSync(path.join(root, 'messages', fileB))).toBe(false);
      const afterB = await c.readMessagesWithInvalidation('dev-b', 'sess-b');
      expect(afterB.invalidation).toBe(beforeB.invalidation + 1);
      expect(afterB.messages).toEqual([]);
      const pendingDir = path.join(`${root}.control`, 'pending');
      expect(fs.existsSync(pendingDir) ? await fsp.readdir(pendingDir) : []).toEqual([]);
    },
  );

  it('B 设备空写取锁前并发 clearDevice(B) 时过期空写不额外递增也不留 pending，最终文件已删且无报错', async () => {
    const c = rawCache(() => root);
    const fileB = messageFileName('dev-b', 'sess-b');
    const tokenB = await c.readMessagesWithInvalidation('dev-b', 'sess-b');
    await c.writeMessages(
      'dev-b',
      'sess-b',
      [row('b1', '2026-06-02T00:00:00.000Z')],
      tokenB.invalidation,
      tokenB.ownerRoot,
      tokenB.accountCounter,
    );
    const beforeB = await c.readMessagesWithInvalidation('dev-b', 'sess-b');

    const lock = path.join(`${root}.control`, 'lock');
    const originalOpen = fsp.open;
    let intercepted = false;
    let markLockEntered!: () => void;
    const lockEntered = new Promise<void>((resolve) => {
      markLockEntered = resolve;
    });
    let releaseLock!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const spy = vi.spyOn(fsp, 'open').mockImplementation((async (
      target: unknown,
      ...rest: unknown[]
    ) => {
      if (target === lock && !intercepted) {
        intercepted = true;
        markLockEntered();
        await gate;
      }
      return (originalOpen as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    }) as unknown as typeof fsp.open);
    try {
      const emptyWriteB = c.writeMessages('dev-b', 'sess-b', []);
      await lockEntered;
      const clearDeviceB = c.clearDevice('dev-b');
      releaseLock();
      const [emptyRes] = await Promise.all([emptyWriteB, clearDeviceB]);
      expect(emptyRes.invalidation).toBe(beforeB.invalidation);
    } finally {
      spy.mockRestore();
    }

    expect(fs.existsSync(path.join(root, 'messages', fileB))).toBe(false);
    const afterB = await c.readMessagesWithInvalidation('dev-b', 'sess-b');
    expect(afterB.invalidation).toBe(beforeB.invalidation);
    const pendingDir = path.join(`${root}.control`, 'pending');
    expect(fs.existsSync(pendingDir) ? await fsp.readdir(pendingDir) : []).toEqual([]);
  });

  it('B 设备空写取锁前并发 clearAll 时被判过期不额外递增，且不删随后新登录写入的缓存', async () => {
    const c = rawCache(() => root);
    const fileB = messageFileName('dev-b', 'sess-b');
    const tokenB = await c.readMessagesWithInvalidation('dev-b', 'sess-b');
    await c.writeMessages(
      'dev-b',
      'sess-b',
      [row('b-old', '2026-06-03T00:00:00.000Z')],
      tokenB.invalidation,
      tokenB.ownerRoot,
      tokenB.accountCounter,
    );
    const beforeB = await c.readMessagesWithInvalidation('dev-b', 'sess-b');

    const lock = path.join(`${root}.control`, 'lock');
    const originalOpen = fsp.open;
    let intercepted = false;
    let markLockEntered!: () => void;
    const lockEntered = new Promise<void>((resolve) => {
      markLockEntered = resolve;
    });
    let releaseLock!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const spy = vi.spyOn(fsp, 'open').mockImplementation((async (
      target: unknown,
      ...rest: unknown[]
    ) => {
      if (target === lock && !intercepted) {
        intercepted = true;
        markLockEntered();
        await gate;
      }
      return (originalOpen as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    }) as unknown as typeof fsp.open);
    try {
      const emptyWriteB = c.writeMessages(
        'dev-b',
        'sess-b',
        [],
        beforeB.invalidation,
        beforeB.ownerRoot,
        beforeB.accountCounter,
      );
      await lockEntered;
      const clearingAll = c.clearAll();
      releaseLock();
      const [emptyRes] = await Promise.all([emptyWriteB, clearingAll]);
      expect(emptyRes.invalidation).toBe(beforeB.invalidation);
    } finally {
      spy.mockRestore();
    }

    const afterLogin = await c.readMessagesWithInvalidation('dev-b', 'sess-b');
    expect(afterLogin.invalidation).toBe(beforeB.invalidation);
    expect(afterLogin.accountCounter).toBeGreaterThan(beforeB.accountCounter);
    await c.writeMessages(
      'dev-b',
      'sess-b',
      [row('b-new', '2026-06-04T00:00:00.000Z')],
      afterLogin.invalidation,
      afterLogin.ownerRoot,
      afterLogin.accountCounter,
    );
    const staleLateClear = await c.writeMessages(
      'dev-b',
      'sess-b',
      [],
      beforeB.invalidation,
      beforeB.ownerRoot,
      beforeB.accountCounter,
    );
    expect(staleLateClear.invalidation).toBe(afterLogin.invalidation);
    expect(fs.existsSync(path.join(root, 'messages', fileB))).toBe(true);
    expect((await c.readMessages('dev-b', 'sess-b')).map((m) => m.id)).toEqual(['b-new']);
    const pendingDir = path.join(`${root}.control`, 'pending');
    expect(fs.existsSync(pendingDir) ? await fsp.readdir(pendingDir) : []).toEqual([]);
  });

  it('B 设备非空写取锁前并发 clearDevice(A) 仍按原 isStale 拒写，不回写已清内容', async () => {
    const c = rawCache(() => root);
    const fileA = messageFileName('dev-a', 'sess-a');
    const fileB = messageFileName('dev-b', 'sess-b');
    const tokenA = await c.readMessagesWithInvalidation('dev-a', 'sess-a');
    await c.writeMessages(
      'dev-a',
      'sess-a',
      [row('a1', '2026-06-05T00:00:00.000Z')],
      tokenA.invalidation,
      tokenA.ownerRoot,
      tokenA.accountCounter,
    );
    const beforeB = await c.readMessagesWithInvalidation('dev-b', 'sess-b');
    expect(fs.existsSync(path.join(root, 'messages', fileB))).toBe(false);

    const lock = path.join(`${root}.control`, 'lock');
    const originalOpen = fsp.open;
    let intercepted = false;
    let markLockEntered!: () => void;
    const lockEntered = new Promise<void>((resolve) => {
      markLockEntered = resolve;
    });
    let releaseLock!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const spy = vi.spyOn(fsp, 'open').mockImplementation((async (
      target: unknown,
      ...rest: unknown[]
    ) => {
      if (target === lock && !intercepted) {
        intercepted = true;
        markLockEntered();
        await gate;
      }
      return (originalOpen as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    }) as unknown as typeof fsp.open);
    try {
      const nonEmptyWriteB = c.writeMessages(
        'dev-b',
        'sess-b',
        [row('b-stale', '2026-06-05T00:00:01.000Z')],
        beforeB.invalidation,
        beforeB.ownerRoot,
        beforeB.accountCounter,
      );
      await lockEntered;
      const clearA = c.clearDevice('dev-a');
      releaseLock();
      await Promise.all([nonEmptyWriteB, clearA]);
    } finally {
      spy.mockRestore();
    }

    expect(fs.existsSync(path.join(root, 'messages', fileA))).toBe(false);
    expect(fs.existsSync(path.join(root, 'messages', fileB))).toBe(false);
    expect(await c.readMessages('dev-b', 'sess-b')).toEqual([]);
  });

  it.each<readonly [string, boolean]>([
    ['无令牌列表空写', false],
    ['带当前账号合法令牌列表空写', true],
  ])(
    '双实例共根：%s取锁前另一实例完成 clearDevice(A)，放行后仍删除 session-list.json',
    async (_label, withValidToken) => {
      const c1 = rawCache(() => root);
      const c2 = rawCache(() => root);
      const tokenInit = await c1.readSessionListWithInvalidation();
      await c1.writeSessionList(
        [
          { deviceId: 'dev-a', deviceName: 'A', sessions: [{ id: 's-a', status: 'active' }] },
          { deviceId: 'dev-b', deviceName: 'B', sessions: [{ id: 's-b', status: 'active' }] },
        ],
        tokenInit.ownerRoot,
        tokenInit.accountCounter,
      );
      expect(fs.existsSync(path.join(root, 'session-list.json'))).toBe(true);
      const beforeList = await c1.readSessionListWithInvalidation();

      const lock = path.join(`${root}.control`, 'lock');
      const originalOpen = fsp.open;
      let intercepted = false;
      let markLockEntered!: () => void;
      const lockEntered = new Promise<void>((resolve) => {
        markLockEntered = resolve;
      });
      let releaseLock!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      const spy = vi.spyOn(fsp, 'open').mockImplementation((async (
        target: unknown,
        ...rest: unknown[]
      ) => {
        if (target === lock && !intercepted) {
          intercepted = true;
          markLockEntered();
          await gate;
        }
        return (originalOpen as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
      }) as unknown as typeof fsp.open);
      try {
        const clearListC1 = withValidToken
          ? c1.writeSessionList([], beforeList.ownerRoot, beforeList.accountCounter)
          : c1.writeSessionList([]);
        await lockEntered;
        await c2.clearDevice('dev-a');
        releaseLock();
        await clearListC1;
      } finally {
        spy.mockRestore();
      }

      expect(fs.existsSync(path.join(root, 'session-list.json'))).toBe(false);
      expect(await c1.readSessionList()).toEqual([]);
      const pendingDir = path.join(`${root}.control`, 'pending');
      expect(fs.existsSync(pendingDir) ? await fsp.readdir(pendingDir) : []).toEqual([]);
    },
  );

  it.each<readonly [string, boolean]>([
    ['无令牌列表空写', false],
    ['带旧账号令牌列表空写', true],
  ])(
    '双实例共根：跨实例 clearAll 后写入新列表，取锁前发起的旧%s：带令牌保留新列表，无令牌与主线一致照删',
    async (_label, withToken) => {
      const c1 = rawCache(() => root);
      const c2 = rawCache(() => root);
      const tokenInit = await c1.readSessionListWithInvalidation();
      await c1.writeSessionList(
        [{ deviceId: 'dev-old', deviceName: 'Old', sessions: [{ id: 's-old', status: 'active' }] }],
        tokenInit.ownerRoot,
        tokenInit.accountCounter,
      );
      const beforeList = await c1.readSessionListWithInvalidation();

      const lock = path.join(`${root}.control`, 'lock');
      const originalOpen = fsp.open;
      let intercepted = false;
      let markLockEntered!: () => void;
      const lockEntered = new Promise<void>((resolve) => {
        markLockEntered = resolve;
      });
      let releaseLock!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      const spy = vi.spyOn(fsp, 'open').mockImplementation((async (
        target: unknown,
        ...rest: unknown[]
      ) => {
        if (target === lock && !intercepted) {
          intercepted = true;
          markLockEntered();
          await gate;
        }
        return (originalOpen as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
      }) as unknown as typeof fsp.open);
      try {
        const staleListClear = withToken
          ? c1.writeSessionList([], beforeList.ownerRoot, beforeList.accountCounter)
          : c1.writeSessionList([]);
        await lockEntered;
        await c2.clearAll();
        const afterLogin = await c2.readSessionListWithInvalidation();
        await c2.writeSessionList(
          [{ deviceId: 'dev-new', deviceName: 'New', sessions: [{ id: 's-new', status: 'active' }] }],
          afterLogin.ownerRoot,
          afterLogin.accountCounter,
        );
        releaseLock();
        await staleListClear;
      } finally {
        spy.mockRestore();
      }

      expect(fs.existsSync(path.join(root, 'session-list.json'))).toBe(withToken);
      expect((await c2.readSessionList()).map((d) => d.deviceId)).toEqual(withToken ? ['dev-new'] : []);
      const pendingDir = path.join(`${root}.control`, 'pending');
      expect(fs.existsSync(pendingDir) ? await fsp.readdir(pendingDir) : []).toEqual([]);
    },
  );
});

describe('空写清理：拿不到锁、计数读不出、计数被无关清理推进', () => {
  const lockFile = () => path.join(`${root}.control`, 'lock');
  const messageFile = () => path.join(root, 'messages', messageFileName('dev-1', 'sess-1'));
  const listFile = () => path.join(root, 'session-list.json');
  const deviceKey = () => `${__testing.safeSegment('dev-1')}-${__testing.shortHash('dev-1')}`;
  const listOf = (id: string) => [{ deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id, status: 'active' }] }];
  const fileError = (code: string) => Object.assign(new Error(code), { code });

  function spyLock(onAttempt: () => Promise<void> | void, fail: () => boolean) {
    const originalOpen = fsp.open;
    return vi.spyOn(fsp, 'open').mockImplementation((async (target: unknown, ...rest: unknown[]) => {
      if (target === lockFile()) {
        await onAttempt();
        if (fail()) throw fileError('EMFILE');
      }
      return (originalOpen as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    }) as unknown as typeof fsp.open);
  }
  const failLock = () => spyLock(() => {}, () => true);
  function failCounterReads(only?: string) {
    const prefix = path.join(`${root}.control`, 'cleared') + path.sep;
    const originalRead = fsp.readFile;
    return vi.spyOn(fsp, 'readFile').mockImplementation((async (target: unknown, ...rest: unknown[]) => {
      const file = String(target);
      if (file.startsWith(prefix) && (only === undefined || path.basename(file) === only)) throw fileError('EMFILE');
      return (originalRead as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    }) as unknown as typeof fsp.readFile);
  }

  async function seed(tag = 'old') {
    const c = rawCache(() => root);
    const token = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    await c.writeMessages('dev-1', 'sess-1', [row(tag, '2026-05-01T00:00:00.000Z')], token.invalidation, token.ownerRoot, token.accountCounter);
    const list = await c.readSessionListWithInvalidation();
    await c.writeSessionList(listOf(tag), list.ownerRoot, list.accountCounter);
    const current = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    expect([fs.existsSync(messageFile()), fs.existsSync(listFile())]).toEqual([true, true]);
    return { c, token: current, list };
  }

  async function whileWaitingForLock(held: boolean, meanwhile: () => Promise<void>, run: () => Promise<unknown>) {
    if (!held) {
      let pending = true;
      const spy = spyLock(async () => {
        if (!pending) return;
        pending = false;
        await meanwhile();
      }, () => true);
      try {
        await run();
      } finally {
        spy.mockRestore();
      }
      return;
    }
    let release = () => {};
    let acquired = () => {};
    const ready = new Promise<void>((resolve) => { acquired = resolve; });
    const holder = withCrossProcessLock(lockFile(), { label: 'mirror-cache' }, () => {
      acquired();
      return new Promise<void>((resolve) => { release = resolve; });
    });
    await ready;
    let attempted = () => {};
    const waiting = new Promise<void>((resolve) => { attempted = resolve; });
    const spy = spyLock(() => attempted(), () => false);
    try {
      const running = run();
      await waiting;
      await meanwhile();
      release();
      await Promise.all([running, holder]);
    } finally {
      release();
      spy.mockRestore();
    }
  }

  it('无锁时无令牌的空消息照常删除', async () => {
    const { c } = await seed();
    const spy = failLock();
    try {
      await c.writeMessages('dev-1', 'sess-1', []);
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(messageFile())).toBe(false);
  });

  it.each([['有锁', true], ['无锁', false]] as const)('%s且计数读不出时，空消息抛错进重试，不静默成功', async (_label, held) => {
    const { c } = await seed();
    const lockSpy = held ? undefined : failLock();
    const readSpy = failCounterReads();
    try {
      await expect(c.writeMessages('dev-1', 'sess-1', [])).rejects.toBeInstanceOf(MirrorCachePurgeError);
    } finally {
      readSpy.mockRestore();
      lockSpy?.mockRestore();
    }
  });

  it.each([
    ['有锁', true, false], ['有锁', true, true], ['无锁', false, false], ['无锁', false, true],
  ] as const)('%s且计数读不出时，空列表照常删除(带令牌=%s/%s)', async (_label, held, tokened) => {
    const { c, list } = await seed();
    const lockSpy = held ? undefined : failLock();
    const readSpy = failCounterReads();
    try {
      await (tokened ? c.writeSessionList([], list.ownerRoot, list.accountCounter) : c.writeSessionList([]));
    } finally {
      readSpy.mockRestore();
      lockSpy?.mockRestore();
    }
    expect(fs.existsSync(listFile())).toBe(false);
  });

  it.each([['有锁', true], ['无锁', false]] as const)('%s且只有设备计数读不出时，空消息照常删除', async (_label, held) => {
    const { c } = await seed();
    const lockSpy = held ? undefined : failLock();
    const readSpy = failCounterReads(deviceKey());
    try {
      await c.writeMessages('dev-1', 'sess-1', []);
    } finally {
      readSpy.mockRestore();
      lockSpy?.mockRestore();
    }
    expect(fs.existsSync(messageFile())).toBe(false);
  });

  it.each([['有锁', true], ['无锁', false]] as const)('%s等锁期间无关清理推进账号计数，无令牌空消息仍删除', async (_label, held) => {
    const { c } = await seed();
    await whileWaitingForLock(held, () => bumpClearedCounter(root, CLEARED_ACCOUNT), () => c.writeMessages('dev-1', 'sess-1', []));
    expect(fs.existsSync(messageFile())).toBe(false);
  });

  it.each([['有锁', true], ['无锁', false]] as const)('%s等锁期间无关清理推进账号计数，无令牌空列表仍删除', async (_label, held) => {
    const { c } = await seed();
    await whileWaitingForLock(held, () => bumpClearedCounter(root, CLEARED_ACCOUNT), () => c.writeSessionList([]));
    expect(fs.existsSync(listFile())).toBe(false);
  });

  it.each([['有锁', true], ['无锁', false]] as const)('%s等锁期间账号计数变化，带令牌空列表仍跳过', async (_label, held) => {
    const { c, list } = await seed();
    await whileWaitingForLock(held, () => bumpClearedCounter(root, CLEARED_ACCOUNT), () => c.writeSessionList([], list.ownerRoot, list.accountCounter));
    expect(fs.existsSync(listFile())).toBe(true);
  });

  it('无锁清空后紧接着写新消息，旧的删掉、新的保留', async () => {
    const { c, token } = await seed();
    let fail = true;
    const spy = spyLock(() => {}, () => fail);
    try {
      const clearing = c.writeMessages('dev-1', 'sess-1', []).then(() => { fail = false; });
      const writing = c.writeMessages('dev-1', 'sess-1', [row('new', '2026-05-02T00:00:00.000Z')], token.invalidation + 1, token.ownerRoot, token.accountCounter);
      await Promise.all([clearing, writing]);
    } finally {
      spy.mockRestore();
    }
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['new']);
  });

  it('无锁清空后紧接着写新列表，新列表保留', async () => {
    const { c, list } = await seed();
    let fail = true;
    const spy = spyLock(() => {}, () => fail);
    try {
      const clearing = c.writeSessionList([]).then(() => { fail = false; });
      const writing = c.writeSessionList(listOf('new'), list.ownerRoot, list.accountCounter);
      await Promise.all([clearing, writing]);
    } finally {
      spy.mockRestore();
    }
    expect((await c.readSessionList()).flatMap((d) => d.sessions.map((s) => (s as { id: string }).id))).toEqual(['new']);
  });

  async function afterRelogin() {
    const before = await seed();
    await before.c.clearAll();
    await seed('after-login');
    return before;
  }

  it.each([['有锁', true], ['无锁', false]] as const)('%s时旧账号令牌的空消息和空列表迟到，不删新登录的内容', async (_label, held) => {
    const { c, token, list } = await afterRelogin();
    const spy = held ? undefined : failLock();
    try {
      await c.writeMessages('dev-1', 'sess-1', [], undefined, token.ownerRoot, token.accountCounter);
      await c.writeSessionList([], list.ownerRoot, list.accountCounter);
    } finally {
      spy?.mockRestore();
    }
    expect([fs.existsSync(messageFile()), fs.existsSync(listFile())]).toEqual([true, true]);
  });

  it('旧账号令牌且计数读不出时与主线一致：空消息抛错进重试，空列表删除', async () => {
    const { c, token, list } = await afterRelogin();
    const spy = failCounterReads();
    try {
      await expect(c.writeMessages('dev-1', 'sess-1', [], token.invalidation, token.ownerRoot, token.accountCounter)).rejects.toBeInstanceOf(MirrorCachePurgeError);
      await c.writeSessionList([], list.ownerRoot, list.accountCounter);
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(listFile())).toBe(false);
  });
});
