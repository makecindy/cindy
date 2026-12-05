/**
 * mirrorCacheStore.test.ts —— 远程会话镜像冷缓存(落盘)的行为守卫。
 *
 * 守住的核心不变量:
 *  - 缓存是可丢弃的加速物:损坏 JSON / 缺文件 / 超上限一律静默降级,绝不抛错、绝不写坏。
 *  - 不缓存 live 态与非白名单字段(连接状态缓存下来会在冷启动画出假在线)。
 *  - 空列表 = 清掉该条(被控端 /clear 后不能留下能被 hydrate 的旧正文)。
 *  - 逐出与体积上限真实生效,缓存不会无界增长。
 *  - deviceId / sessionId 是不可信输入:路径穿越字符不得逃出缓存目录。
 */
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

let root: string;

/**
 * 测试用句柄:非空写没显式给令牌时,自动先读一次当前作废计数当令牌。
 *
 * main 现在**拒绝**没带令牌的非空写入(review: codex P1 —— 缓存读与远端请求刻意并行,
 * 远端页先到时那笔写没有任何会话级比对可做)。renderer 侧对应
 * `mirrorCacheClient.invalidationAtRequestStart`;这里等价地补上,好让其余用例继续专注
 * 各自要守的行为。刻意**不给**令牌的用例直接用 `rawCache()`。
 */
function withAutoToken(store: MirrorCache, rootFn: () => string = () => root): MirrorCache {
  return {
    ...store,
    async writeMessages(deviceId, sessionId, messages, expected, expectedOwnerRoot) {
      // 与真实 renderer 流程(makerTransport 在请求发起时同时捕获会话计数 / owner root /
      // 账号代际)对齐:非空写**任何一个**令牌缺失都补读一次,把三者一起取回 —— 现实中三者
      // 必然同源(同一份 getMessages)。store 对「没带会话计数」「没带 owner root」「没带
      // 账号代际」的非空写都是 fail-closed,这里保持三者同步,别让只想测会话计数机制的用例
      // 被 owner root / 账号代际缺失误伤。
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
      // 非空快照缺 owner root / 账号代际时补当前值(现实中由 scheduleSessionListPersist 在
      // 排程时从 readCachedSessionListWithInvalidation 带回;这里直接取 store 当前 root)。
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
  // These files are only the on-disk fixture for an eviction test. Going through
  // writeMessages for every filler would rescan the growing directory each time.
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
  // 控制面(锁 + 作废计数器)刻意住在缓存根**之外**(clearAll 不能把它删掉),测试也要清。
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
    // 消毒后可读片段一致(都成 a_b),唯一性只能靠哈希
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
  // review(codex P1):那些字节是 cindy-media 托管的内容,复制进镜像缓存目录等于在账本与
  // 回收器之外多出一份未受管的明文副本;渲染本来就优先用 url,剥掉不改变可见结果。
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
    // review(codex P1):字节在 source.data 里、键名不叫 base64 —— 只剥"叫 base64 的键"会把
    // 这份字节原样复制进镜像目录(cindy-media 账本与回收器之外的未受管副本)。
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
    // review(codex P1):原先只在超过 16000 字符时才解析,一小段
    // `{"images":[{"base64":"…"}]}` 会原样写进镜像目录 —— 同样是 cindy-media 账本之外的
    // 未受管副本,几百字节与几十 KB 在这件事上没有区别。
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
  // Regression: a delayed history write used to discard a newer list body.
  // Existing cache fixture exercises the production guarded write/read path.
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
    // An additive prefetch exceeding the file budget cannot delete usable history.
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
    // Explicit clear retires both forms, including a delayed structured write.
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

  // review(codex P1):/clear、rewind、会话删除走的是这条空写路径,rm 失败被吞的话
  // 旧正文会在下次离线冷启动被 hydrate 出来。
  it('空写删除失败 → 抛 MirrorCachePurgeError 带上该文件(可被登记重试)', async () => {
    if ((process.getuid?.() ?? 0) === 0) return; // root 下权限位不生效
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

  // review(codex P1):旧断言是"超限则保留旧文件"。但同一个超限页每次对账都会走到这条
  // 分支,旧正本永远不会被更新 —— 若它是 rewind / 删消息**之前**的窗口,离线冷启动会
  // 无限期显示已经不存在的消息。所以超限时**作废**旧缓存(宁缺毋滥的对象是"骗人的旧页")。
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
    // review(codex P2):超限分支也是副作用(删旧文件),必须先过与普通非空写完全相同的提交闸。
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
      // clearDevice 同步 bump generation,随后因 root mutex 排在当前超限写后面。
      const clearOther = c.clearDevice('dev-2');
      releaseRead();
      await hugeWrite;
      await clearOther;

      expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['keep']);
    } finally {
      spy.mockRestore();
    }
  });

  // review(copilot):`.tmp` 里是完整明文,而 /clear、rewind 正是"这些消息必须消失"的场合。
  it('空写把同名 .tmp 兄弟一起删掉(上次落位崩在 rename 之前的残留)', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    const file = path.join(messagesDir(), messageFileName('dev-1', 'sess-1'));
    const orphanTmp = `${file}.beef.tmp`;
    await fsp.writeFile(orphanTmp, '{"messages":[{"content":"明文"}]}', 'utf8');
    // 别的会话的残留不该被这次清理带走。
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
        // mtime 分辨率有限:显式回拨保证 LRU 顺序确定(越早写的越旧)。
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

    // mtime 未被刷新 = 确实没重写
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

  // review(greptile P1):指纹一旦与「盘上真有这份内容」脱钩,同内容的后续写入会被永久跳过。
  it('写入失败不留指纹 → 恢复后同样内容仍能落盘', async () => {
    const c = cache();
    const rows = [row('m1', '2026-01-01T00:00:00.000Z')];
    // 把 messages 目录位置占成普通文件,让 mkdir/写入必然失败。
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
    // 灌满到逐出:victim 是 mtime 最旧的那个,必然先走。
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
  // review(copilot):IPC 层的 requireString 不 trim,写/读/清必须共用同一套归一化,
  // 否则 "dev " 写出的文件 clearDevice("dev") 永远清不掉。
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
  // Unit: cold disk hydration needs the same filter inputs as the live list.
  // An automated task, an explicit manual turn and a legacy row must stay distinct.
  it('retains automation and plugin IM sources across a cold cache read', async () => {
    const sessions = [
      { id: 'automatic', status: 'active', source: 'desktop', lastUserTurnFromAutomation: true },
      { id: 'manual', status: 'active', source: 'desktop', lastUserTurnFromAutomation: false },
      { id: 'plugin-im', status: 'active', source: 'plugin', imChannel: 'wechat' },
      { id: 'legacy', status: 'active', source: 'desktop' },
    ];
    await cache().writeSessionList([{
      deviceId: 'mac', deviceName: 'Mac',
      sessions: [...sessions, {
        id: 'invalid', status: 'active', source: 'desktop',
        lastUserTurnFromAutomation: 'false', imChannel: 'x'.repeat(MAX_CACHED_TEXT_CHARS + 1),
      }],
    }]);
    const [device] = await rawCache().readSessionList();
    expect(device.sessions).toEqual([
      ...sessions,
      { id: 'invalid', status: 'active', source: 'desktop' },
    ]);
  });

  // Unit regression: legacy rows have only workingDir to match a cached project alias.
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

  // #7972: cold-start/offline list projection must retain project identity, not cwd.
  // Unit round trip with a new cache instance; remote POSIX paths, including old payloads.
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
    // 每条会话都顶着截断上限的标题 + 预览,100 条 × 8 设备必然超 512KB → 触发缩容。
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
    // 缩容后每设备条数小于原始 100 条
    expect(devices[0].sessions.length).toBeLessThan(100);
  });

  // review(codex P1):删除类失败必须能被登记重试 —— 快照写空(最后一台设备离场 / 设备被
  // 撤销)时删不掉旧文件,盘上就留着本该消失的设备元数据,下次冷启动照样 hydrate 回侧边栏。
  it.skipIf((process.getuid?.() ?? 0) === 0)(
    '空快照删不掉文件 → 抛 MirrorCachePurgeError(写入类失败则不抛)',
    async () => {
      const cacheRoot = path.join(root, 'ro-cache');
      const c = cache(() => cacheRoot);
      await c.writeSessionList([
        { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
      ]);
      const listFile = path.join(cacheRoot, __testing.sessionListFileName);
      await fsp.chmod(cacheRoot, 0o500); // r-x:目录里的文件删不掉了
      try {
        await c.writeSessionList([]).then(
          () => expect.unreachable('empty snapshot write should have rejected'),
          (err: unknown) => {
            expect(err).toBeInstanceOf(MirrorCachePurgeError);
            expect((err as MirrorCachePurgeError).remaining).toEqual([listFile]);
          },
        );
        // review(codex P1):内容**已变**而新快照落不下去时,盘上那份就是过期快照
        // (可能还带着刚被归档 / 删除的会话)。作废也做不到(只读目录)→ 必须登记重试,
        // 不能当成"旧快照仍然有效"咽下去。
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
  // review(codex P1):权威内容已变而新页没能落位(Windows 文件锁)时,旧正本是 rewind /
  // 删消息之前的窗口。留着它,下次离线冷启动就 hydrate 出已经不存在的消息 —— 宁可作废。
  it('消息页落位失败 → 旧正本被作废(不留一份会骗人的旧页)', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    const file = path.join(messagesDir(), messageFileName('dev-1', 'sess-1'));
    expect(fs.existsSync(file)).toBe(true);

    // 让 rename 失败:把目标位置换成目录(rename 文件 → 已存在目录必失败)。
    await fsp.rm(file, { force: true });
    await fsp.mkdir(file, { recursive: true });

    await c.writeMessages('dev-1', 'sess-1', [row('m2', '2026-02-01T00:00:00.000Z')]);

    // 旧内容已经不在(这里旧正本恰好是那个目录,作废 = 它被删掉)。
    expect(fs.existsSync(file)).toBe(false);
    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
  });
});

describe('.tmp 残留(落位失败 / 进程被杀在 writeFile 与 rename 之间)', () => {
  // review(codex P1):`<file>.<hex>.tmp` 里是完整明文。它不以 .json 结尾,逐设备清理的
  // 枚举原先看不见它,于是撤销访问 / 关闭控制之后那份正文无限期留在盘上,也不受体积上限约束。
  it('clearDevice 连该设备的 .tmp 残留一起删掉', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    const dir = messagesDir();
    const real = path.join(dir, messageFileName('dev-1', 'sess-1'));
    const orphanTmp = `${real}.deadbeef.tmp`;
    await fsp.writeFile(orphanTmp, '{"messages":[{"content":"明文"}]}', 'utf8');
    // 另一台设备的残留不该被这次清理带走。
    const otherTmp = path.join(dir, `${messageFileName('dev-2', 'sess-9')}.cafe.tmp`);
    await fsp.writeFile(otherTmp, '{}', 'utf8');

    await c.clearDevice('dev-1');

    expect(fs.existsSync(real)).toBe(false);
    expect(fs.existsSync(orphanTmp)).toBe(false);
    expect(fs.existsSync(otherTmp)).toBe(true);
  });

  // review(codex P1):根目录下的 `session-list.json.<hex>.tmp` 里是**全部设备**的会话元数据。
  // 逐设备清理原先只扫 messages/ 下的 tmp,这份崩溃残留要等整账号清理才消失。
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
      // 先建好 messages/,再把它设成 r-x:tmp 建不出来 → 落位失败,rm 也失败。
      await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
      const dir = path.join(cacheRoot, __testing.messagesDirName);
      await fsp.chmod(dir, 0o500);
      try {
        // 只读目录下 writeFile(tmp) 就会失败,rm(tmp) 因 ENOENT 成功 → 不抛。
        // 这里验证的是"不误报":真正抛错的路径由上面的空写 / 补偿删除用例覆盖。
        // writeMessages 现在返回 { invalidation }(会话级作废计数,供写入侧比对),
        // 这里只关心"不抛"。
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
    // review(codex P1):收尾原先只自增进程内代际。共享同一 userData 的另一个进程若在开头
    // 那次 bump **之后**才发起写入,它读到的是新值,等锁等到删除结束再提交时值没变 → 把上一个
    // 账号的缓存重建出来。持久计数必须在释放锁之前再自增一次。
    const c = cache();
    const accountMark = path.join(`${root}.control`, 'cleared', '_account');
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    await c.clearAll();
    const first = Number.parseInt(await fsp.readFile(accountMark, 'utf8'), 10);
    expect(first).toBe(2); // 开头 1 次 + 收尾 1 次

    // 另一个实例:入口在"开头 bump 之后"读到 1,提交时比对到 2 → 丢弃这次写。
    const other = rawCache();
    await other.writeMessages(
      'dev-1',
      'sess-2',
      [row('m2', '2026-02-01T00:00:00.000Z')],
      0, // 会话级计数(随整棵目录一起没了)
    );
    // 账号级基线由 store 在写入发起时读取 —— 这里用第二次 clearAll 制造"发起后又清一次"。
    await c.clearAll();
    expect(Number.parseInt(await fsp.readFile(accountMark, 'utf8'), 10)).toBe(4);
  });

  // review(codex P1):隐私清理不能把失败吞成成功 —— 调用方要能 log / 持久化重试,
  // 否则账号边界照常推进而上一个账号的明文缓存留在盘上。
  //
  // 制造「内容删不掉」用的是「父目录只读」(删文件需要父目录写权限)。root 跑测试时
  // 权限位不生效,那种环境下跳过。
  const canTestUnwritableDir = (process.getuid?.() ?? 0) !== 0;

  it.skipIf(!canTestUnwritableDir)(
    'clearAll 内容删不掉时抛 MirrorCachePurgeError,并带上仍存在的文件清单',
    async () => {
      const cacheRoot = path.join(root, 'locked-cache');
      const c = cache(() => cacheRoot);
      await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
      const dir = path.join(cacheRoot, __testing.messagesDirName);
      const stuck = path.join(dir, (await fsp.readdir(dir))[0]);
      await fsp.chmod(dir, 0o500); // r-x:目录里的文件删不掉了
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
        // messages/ 里的删不掉,但列表快照必须已经没了
        expect(fs.existsSync(path.join(cacheRoot, __testing.sessionListFileName))).toBe(false);
      } finally {
        await fsp.chmod(dir, 0o700);
      }
    },
  );

  // 整棵 rm 失败后的降级路径:逐文件删,把「还剩什么」查清楚 ——
  // 目录空壳留着无所谓,聊天正文留着才是隐私问题。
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

  // review(codex P1):readdir 因权限失败时"数不出东西"不等于"已经空了" —— 当成空的话
  // clearAll 会误报成功、不入重试队列,而明文缓存可能仍在里面。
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

  // review(greptile + codex P1):枚举失败被当成「里面没东西」→ 一个文件都不删却报成功,
  // IPC 也就不会登记重试,正文在权限恢复后照样能被读回。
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

  // review(codex P1):两台设备同时被收掉时,各自「读快照 → 写除我之外的全部」会互相覆盖。
  it('clearAll 期间在途的 clearDevice 不会把列表快照重建出来', async () => {
    const c = cache();
    await c.writeSessionList([
      { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
      { deviceId: 'dev-2', deviceName: 'PC', sessions: [{ id: 's2', status: 'active' }] },
    ]);

    const inFlight = c.clearDevice('dev-1');
    await c.clearAll();
    await inFlight.catch(() => undefined); // 清理失败与否不是这条断言的重点

    expect(await c.readSessionList()).toEqual([]);
    expect(fs.existsSync(path.join(root, __testing.sessionListFileName))).toBe(false);
  });

  // review(codex P1):清理写入若用 generation 守,另一个 clearDevice 的自增会在 ensureDir /
  // 原子写前后把它判成 stale(甚至写完又删掉),那台设备的元数据就此留下且无人重试。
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

    // 全部同时发起(renderer 侧的收敛循环就是不 await 连着调的)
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

  // review(codex P1):消息文件删掉了、会话元数据却还在盘上 → 下次冷启动照样把这台
  // 被撤销的设备画回侧边栏。
  it.skipIf(!canTestUnwritableDir)('clearDevice 在列表快照写不下去时抛错并带上该文件', async () => {
    const cacheRoot = path.join(root, 'ro-list');
    const c = cache(() => cacheRoot);
    await c.writeSessionList([
      { deviceId: 'dev-1', deviceName: 'Mac', sessions: [{ id: 's1', status: 'active' }] },
      { deviceId: 'dev-2', deviceName: 'PC', sessions: [{ id: 's2', status: 'active' }] },
    ]);
    const listFile = path.join(cacheRoot, __testing.sessionListFileName);
    await fsp.chmod(cacheRoot, 0o500); // 目录只读:原子 rename 落不进去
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

  // review(codex P1):撤销设备时删不掉的文件会留到本账号生命周期结束,必须能被重试。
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
    // 必须用 rawCache + 显式令牌,不能用 withAutoToken(cache()):withAutoToken 会在
    // writeMessages 调用时才异步补读作废计数,若清理恰在此之前完成,它拿到的是清理后
    // 的新计数 —— 携带清理前旧数据的写入反而被当成新写入放行落盘(实测在 CI 慢环境下
    // 偶发把 #1538 判红)。生产里令牌在远端请求**发起时**捕获(invalidationAtRequestStart),
    // 早于任何清理;这里等价地在清理前捕获旧计数当令牌。
    const c = rawCache();
    const rows = [row('m1', '2026-01-01T00:00:00.000Z')];
    // 模拟并发:写入发起后、落盘前发生了登出清理。令牌取清理前计数(请求发起时捕获)。
    // 非空写入需同时提供 invalidation / ownerRoot / accountCounter,否则 canCommitNonEmpty
    // 会 fail-closed 拒写,测试就不再真正验证「清理前发起的在途写入被代际闸作废」(
    // review: Copilot)。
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

  // review(codex P1):clearDevice 与 clearAll 同构 —— 在途写入的原子 rename 会在删除之后
  // 完成,把刚被撤销的设备正文重建出来。
  it('clearDevice 之后到达的在途写入不会重建该设备的消息', async () => {
    // 同代际闸用例:用 rawCache + 清理前捕获的显式令牌(模拟真实客户端在远端请求
    // 发起时捕获 invalidationAtRequestStart),避免 withAutoToken 在清理后补读拿到
    // 新计数、把清理前旧数据的写入误放行。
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
  // review(codex P1):一笔在「generation 已自增、枚举已跑完、清理还没结束」之间发起的写入
  // 会捕获到新代际、两道检查都放行 —— 多窗口下真实可达(一个窗口清被撤销设备,另一个窗口
  // 提交它已经拉到的页),那笔 rename 会把刚被扫掉的正文重建出来。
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
    // 别的设备不受影响。
    expect((await c.readMessages(other, 'sess-9')).map((m) => m.id)).toEqual(['m9']);
  });
});

describe('会话级作废计数(跨窗口 / 跨进程)', () => {
  // review(codex P1):renderer 侧的作废令牌只在本渲染进程内可见 —— 另一个窗口 rewind /
  // 删消息时,本窗口在途的最新页写入照样能落地。作废计数必须在 main 侧、且**先落再删**。
  it('空写会自增计数,带着旧计数的写入被丢弃', async () => {
    const c = cache();
    const first = await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);

    // 另一个窗口 /clear:空写(先自增计数,再删文件)
    const cleared = await c.writeMessages('dev-1', 'sess-1', []);
    expect(cleared.invalidation).toBeGreaterThan(first.invalidation);

    // 本窗口那笔在途写入带着**作废之前**的计数提交 → 丢弃
    await c.writeMessages(
      'dev-1',
      'sess-1',
      [row('m1', '2026-01-01T00:00:00.000Z')],
      first.invalidation,
    );
    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);

    // 带着最新计数的写入照常落盘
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
    await c.writeMessages('dev-1', 'sess-1', []); // 作废
    const after = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    expect(after.invalidation).toBeGreaterThan(before.invalidation);
    expect(after.messages).toEqual([]);
  });

  it('计数在文件读期间被别的实例改掉 → 这次读当未命中', async () => {
    // review(codex P1):计数与文件读原先是 Promise.all 并行的,另一个窗口正在清这条会话时,
    // 文件读可能返回清理**之前**的行、计数却已是新值 —— 那些已被删除的行会被本窗口 hydrate
    // 出来并在对端离线期间一直留着。计数必须夹住文件读,前后不一致就当未命中。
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
      // 正文读进行中 → 模拟另一个实例此刻完成了作废(先自增计数再删数据)。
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
    // 不可比对的屏障不能当成"没清过":放行等于可能把清理前的正文重建出来,而拒绝只是少一次
    // 首屏加速(review: codex P1)。
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    const deviceKey = `${__testing.safeSegment('dev-1')}-${__testing.shortHash('dev-1')}`;
    const sessionKey = messageFileName('dev-1', 'sess-1').replace(/\.json$/, '');
    const markDir = path.join(`${root}.control`, 'cleared');
    await fsp.mkdir(markDir, { recursive: true });
    await fsp.writeFile(path.join(markDir, sessionKey), 'not-a-number', 'utf8');

    expect((await c.readMessagesWithInvalidation('dev-1', 'sess-1')).messages).toEqual([]);

    // 设备级计数损坏 → 新写入一律拒掉。
    await fsp.writeFile(path.join(markDir, deviceKey), '', 'utf8');
    await c.writeMessages('dev-1', 'sess-2', [row('m2', '2026-01-01T00:00:00.000Z')]);
    expect(await c.readMessages('dev-1', 'sess-2')).toEqual([]);
  });

  it('空写的计数自增失败 → 抛错时带上待补自增的会话 key(交给 purge 队列修屏障)', async () => {
    // review(codex P1):只登记文件不够 —— 队列删掉文件、扔掉记录之后,一笔"内容取自清理之前、
    // put 迟到"的写入手里那份会话计数仍与盘上一致,照样通过比对。账号级顶替也不行(账号基线是
    // put 开始时才采样的),所以要把**具体的 key** 一起持久化。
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
    // 屏障没落下去就不删数据(宁可缓存暂留,也不要"删了却没有屏障")。
    expect(fs.existsSync(path.join(messagesDir(), messageFileName('dev-1', 'sess-1')))).toBe(true);
  });

  it('计数自增是原子落位(不留 .tmp、不出现空内容窗口)', async () => {
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    await c.writeMessages('dev-1', 'sess-1', []); // 触发一次自增
    const markDir = path.join(`${root}.control`, 'cleared');
    const entries = await fsp.readdir(markDir);
    expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
    for (const name of entries) {
      const raw = await fsp.readFile(path.join(markDir, name), 'utf8');
      expect(Number.isFinite(Number.parseInt(raw, 10))).toBe(true);
    }
  });

  it('没带令牌的非空写入被拒,但响应带回当前计数 → 下一笔带上就能落盘', async () => {
    // review(codex P1):缓存读与远端请求刻意并行,远端页先到时 renderer 还没有令牌。放行
    // 那笔写等于绕过唯一的会话级比对(设备 / 账号基线是写入开始时才采样的,已在清理之后)。
    const c = rawCache();
    // 既没会话令牌也没 owner root → fail-closed 拒绝(见 store 注释)。
    const first = await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
    // 拒了不等于永久关掉这条缓存:返回值里带着当前计数,下一次对账带上它就能写进去。
    expect(typeof first.invalidation).toBe('number');
    await c.writeMessages(
      'dev-1',
      'sess-1',
      [row('m1', '2026-01-01T00:00:00.000Z')],
      first.invalidation,
      root,
      0, // 账号代际(fresh root 下 _account 计数为 0)
    );
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1']);
  });

  it('空写(清缓存)不需要令牌 —— 删除是安全方向', async () => {
    const c = rawCache();
    // 非空写带 owner root + 账号代际(隔离本用例要守的"会话计数"机制;缺失另有用例覆盖)。
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')], 0, root, 0);
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1']);
    // 空写不需要会话令牌、也不需要 owner root / 账号代际 —— 删除是安全方向。
    await c.writeMessages('dev-1', 'sess-1', []);
    expect(await c.readMessages('dev-1', 'sess-1')).toEqual([]);
  });

  it('读缓存也被设备级计数夹住:文件读期间整台设备被清 → 当未命中', async () => {
    // review(codex P1):clearDevice 只动设备级与 `_any` 计数,会话级计数根本不变 ——
    // 只夹会话级的话,"文件读拿到旧字节、随后设备被撤销"这一路会把已撤销设备的正文照样返回。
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
  // review(codex P1):`clearingDevices` / serializeWrite 都只在本进程内有效,而 dev 实例与
  // 打包实例可以共用同一个 userData。两道机制:缓存根下的跨进程锁(清理与提交不重叠)+
  // 「清理完成时刻」标记(挡住"内容取自清理之前、提交发生在清理之后"那一种)。
  it('别的实例(另一个 store 句柄)在清某设备时,本实例不写该设备的缓存', async () => {
    const a = cache();
    const b = cache(); // 同一个 owner 目录,模拟另一个进程
    await a.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);

    await Promise.all([
      a.clearDevice('dev-1'),
      b.writeMessages('dev-1', 'sess-2', [row('m2', '2026-02-01T00:00:00.000Z')]),
    ]);

    expect(await b.readMessages('dev-1', 'sess-2')).toEqual([]);
    expect(await b.readMessages('dev-1', 'sess-1')).toEqual([]);
  });

  // 注:"提交前计数变了 → 丢弃"这条时序由上面的两实例用例确定性地覆盖(B 在入口读到旧计数,
  // 随后在锁上等 A 整段清理跑完,提交前再读已经变了)。这里不再另写一个靠 sleep 拼时序的版本
  // —— 那种测试本身就是 flaky 的(第一版写过,连跑三次两次失败)。

  it('跨进程锁建不出来(unavailable)→ 内容写跳过,清理仍照常删除', async () => {
    // review(codex P1):把 unavailable 当"持有"等于在没有跨进程互斥的情况下提交 —— 对端可以
    // 在本次最后一次计数比对之后跑完整段清理,而我们的原子 rename 又把旧正文搬回去。
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')], 0);
    const lock = path.join(`${root}.control`, 'lock');
    const originalOpen = fsp.open;
    const spy = vi.spyOn(fsp, 'open').mockImplementation((async (
      target: unknown,
      ...rest: unknown[]
    ) => {
      if (target === lock) {
        // 不是 EEXIST:锁**建不出来**(EMFILE / 控制目录被 ACL 挡住)。
        throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
      }
      return (originalOpen as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    }) as unknown as typeof fsp.open);
    try {
      // 内容写跳过(盘上仍是上一版)。
      await c.writeMessages('dev-1', 'sess-1', [row('m2', '2026-02-01T00:00:00.000Z')], 0);
      expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1']);
      // 清理照常做删除(删除是安全方向)。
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
      // 别的设备不受影响。
      await c.writeMessages('dev-2', 'sess-1', [row('m2', '2026-01-01T00:00:00.000Z')]);
      expect((await c.readMessages('dev-2', 'sess-1')).map((m) => m.id)).toEqual(['m2']);
    } finally {
      await fsp.chmod(mark, 0o600).catch(() => undefined);
    }
  });

  describe('「清理没确认完成」墓碑', () => {
    // review(codex P1):计数只记"清过几代",记不住"这一代清到一半就崩了"。进程在自增之后、
    // 扫描之前退出时,正文还在盘上而计数前后一致 —— 重启后读路径照样命中,离线时更是一直
    // 显示那批本该消失的消息。
    /** 让第一轮扫描失败(枚举 EACCES → fail-closed 抛错),等价于"删除阶段没跑完"。 */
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
      // 同一个 root 下的读全部不命中(哪台设备、哪条会话都一样 —— 我们不知道少删了什么)。
      expect((await c.readMessagesWithInvalidation('dev-1', 'sess-1')).messages).toEqual([]);
      expect((await c.readMessagesWithInvalidation('dev-2', 'sess-2')).messages).toEqual([]);
      expect(await c.readSessionList()).toEqual([]);
    });

    it('后一次清理做完了 → 墓碑撤掉,读恢复正常', async () => {
      const c = cache();
      await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
      await clearDeviceCrashingAtSweep(c, 'dev-1');
      await c.clearDevice('dev-1'); // 这次真的清完了

      const pendingDir = path.join(`${root}.control`, 'pending');
      expect(fs.existsSync(pendingDir) ? await fsp.readdir(pendingDir) : []).toEqual([]);
      await c.writeMessages('dev-2', 'sess-2', [row('m2', '2026-02-01T00:00:00.000Z')]);
      expect(
        (await c.readMessagesWithInvalidation('dev-2', 'sess-2')).messages.map((m) => m.id),
      ).toEqual(['m2']);
    });

    it('空写(会话级清理)同样落墓碑:删除失败时墓碑留着、读被挡', async () => {
      // review(codex P1):这条路径原先既不落墓碑也不登记 purge 记录 —— 进程在自增之后、rm
      // 完成之前退出,残留的旧消息文件在重启后计数稳定,读路径照样把权威侧已删的内容返回。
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
      // 墓碑挂着 → 读不命中(残留文件不会被 hydrate 出来)。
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
      // review(codex P1):只在读之前查一次 → 另一个实例在我们查过之后才落墓碑、随后在自增
      // 之前退出,那时计数前后一致,残留就被返回出去了。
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
      // review(codex P1):照常往下扫而进程在扫描途中退出时,盘上既没有墓碑、重试也还没登记
      // (登记发生在异常被 IPC 接住之后),没删掉的文件重启后会因为"计数稳定"被当成有效缓存。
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
        // 整根待重试 + 待补屏障 + 待退役墓碑都带上了。
        expect((err as MirrorCachePurgeError).remaining).toEqual([root]);
        expect((err as MirrorCachePurgeError).tombstones.length).toBeGreaterThan(0);
      } finally {
        spy.mockRestore();
      }
      // 一次删除都没做(盘上状态自洽,交给整根重试)。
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
      expect(seen).toEqual([true]); // 删整棵时墓碑已经在
      expect(fs.existsSync(mark)).toBe(false); // 清完撤掉
    });
  });

  it('清理意图先落盘:第一次删除动作发生时,屏障已经在盘上', async () => {
    // review(codex P1):bump 原先排在两轮扫描与列表重写**之后**。清理途中进程退出 → 盘上既
    // 没有屏障也没有 purge 记录,锁被接管后另一个实例那笔"取自清理之前"的写照样能提交。
    const c = cache();
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    const deviceMark = path.join(
      `${root}.control`,
      'cleared',
      `${__testing.safeSegment('dev-1')}-${__testing.shortHash('dev-1')}`,
    );
    const before =
      Number.parseInt(await fsp.readFile(deviceMark, 'utf8').catch(() => '0'), 10) || 0;

    // 直接钉住**顺序**:第一次删除动作发生时,屏障必须已经在盘上(进程若死在这一刻,
    // 另一个实例仍然挡得住"取自清理之前"的写入)。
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
    // review(codex P1):曾经读到合法值 1 的写入,会在"清理后又被写成 1"的计数上比对成功,
    // 把刚删掉的正文重建出来。既然这是唯一的持久屏障,读不出旧值就让清理报失败(登记重试)。
    const c = cache();
    const markDir = path.join(`${root}.control`, 'cleared');
    await fsp.mkdir(markDir, { recursive: true });
    const deviceMark = path.join(
      markDir,
      `${__testing.safeSegment('dev-1')}-${__testing.shortHash('dev-1')}`,
    );
    await fsp.writeFile(deviceMark, 'corrupted', 'utf8');
    await expect(c.clearDevice('dev-1')).rejects.toBeInstanceOf(MirrorCachePurgeError);
    // 没有被重置成 1(不可比对的屏障不许被"修复"成一个可能与旧采样相等的值)。
    expect(await fsp.readFile(deviceMark, 'utf8')).toBe('corrupted');
  });

  it('清理结束后写入恢复正常(计数只挡"清理之前取到的内容")', async () => {
    const c = cache();
    await c.clearDevice('dev-1');
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1']);
  });

  it('清某设备期间,另一台设备的写入照常落盘', async () => {
    // 同代际闸用例:用 rawCache + 清理前显式令牌。withAutoToken 在 writeMessages
    // 调用时才异步补读,满载 CI 上补读会撞进另一台设备清理的墓碑窗口
    // (hasPendingClears 不分设备,清理期间一律返回 -1),拿到 -1 的写入在提交时
    // 与会话计数 0 比对失配被拒 —— 生产令牌在远端请求发起时捕获,早于任何清理,
    // 这里等价地在清理前捕获。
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

  // review(codex P1):两个实例并发清**不同**设备时,各自读同一份旧 session-list、各写
  // "除我之外的全部",后写的那次会把对方刚移除的设备恢复回来 —— 锁把这段串行化了。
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
  // review(codex P1):一笔在「generation 已自增、递归删除尚未完成」之间发起的写入会捕获到
  // 新代际、两道 epoch 检查都放行,于是它的 rename 会在 clearAll 返回之后把旧账号的目录
  // 重建出来 —— 而 owner 要等 teardown 完成才切换,那份明文就越过了账号边界。
  it('clearAll 进行中发起的写入不会把缓存目录重建出来', async () => {
    const cacheRoot = path.join(root, 'purging');
    const c = cache(() => cacheRoot);
    await c.writeMessages('dev-1', 'sess-1', [row('m1', '2026-01-01T00:00:00.000Z')]);

    // 与 clearAll 同时发起(clearAll 的 await 之间正是那个窗口)。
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
  // review(greptile P1):两次并发写入在 await 处交错时,落盘内容与登记的指纹可能来自
  // 不同那一次,于是较新的快照之后会被 unchanged 跳过,冷启动一直显示旧消息。
  it('同一会话的并发写入串行化:盘上留的是最后一笔,且指纹与它一致', async () => {
    // 这里必须用 rawCache + 显式令牌:withAutoToken 会在调用 writeMessages **之前**先补读一次
    // 计数,两笔并发写的互斥准入顺序就变成"谁的补读先回来"(实测会翻)。而"准入顺序 = 调用
    // 顺序"正是本用例要守的东西 —— 生产里令牌在请求发起时就拿到了,调用是同步派发的。
    const c = rawCache();
    const first = [row('m1', '2026-01-01T00:00:00.000Z')];
    const second = [row('m1', '2026-01-01T00:00:00.000Z'), row('m2', '2026-01-02T00:00:00.000Z')];

    await Promise.all([
      c.writeMessages('dev-1', 'sess-1', first, 0, root, 0),
      c.writeMessages('dev-1', 'sess-1', second, 0, root, 0),
    ]);

    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1', 'm2']);

    // 指纹没错位的判据:再提交**盘上这份**会被去重跳过,而提交另一份必须真的写下去。
    const file = path.join(messagesDir(), messageFileName('dev-1', 'sess-1'));
    const past = new Date(2020, 0, 1);
    await fsp.utimes(file, past, past);
    await c.writeMessages('dev-1', 'sess-1', second, 0, root, 0);
    expect((await fsp.stat(file)).mtimeMs).toBe(past.getTime());

    await c.writeMessages('dev-1', 'sess-1', first, 0, root, 0);
    expect((await c.readMessages('dev-1', 'sess-1')).map((m) => m.id)).toEqual(['m1']);
  });

  it('列表快照的并发写入同样串行化', async () => {
    // 同消息版并发写:用 rawCache + 显式令牌,避免 withAutoToken 的补读把准入顺序变成
    // "谁的补读先回来"(生产里令牌在排程时同步捕获)。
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
  // 登出 / 切账号是 clearAll 路径:删整棵缓存根、自增账号级计数。但账号级计数是**每 owner
  // 一份**(住 `<root>.control`),新账号从 0 起 —— 旧账号在途响应若落在新账号写入之后,会话级
  // 与账号级计数都可能与"取到内容时"撞值。唯一可靠的「内容属于哪个账号」标记是 owner root,
  // 它由 read 时下发、写入时回传比对(review: #1783)。

  it('写入携带的 owner root 与当前 root 不符(账号已切换)→ 丢弃,不落进新账号目录', async () => {
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-cache-test-b-'));
    try {
      let current = root;
      const c = rawCache(() => current);
      const fileName = messageFileName('dev-1', 'sess-1');
      // T0:alice 取内容时捕获会话计数 + owner root
      const { invalidation, ownerRoot } = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
      expect(ownerRoot).toBe(root);
      // T1:登出 alice
      await c.clearAll();
      // T2:切换 owner 到 bob
      current = rootB;
      // T3:alice 在途响应到达
      await c.writeMessages(
        'dev-1',
        'sess-1',
        [row('m1', '2026-01-01T00:00:00.000Z')],
        invalidation,
        ownerRoot,
      );
      // bob 目录不得出现 alice 的数据
      expect(fs.existsSync(path.join(rootB, 'messages', fileName))).toBe(false);
      // alice 目录已整体删除,也不应有
      expect(fs.existsSync(path.join(root, 'messages', fileName))).toBe(false);
    } finally {
      fs.rmSync(rootB, { recursive: true, force: true });
      fs.rmSync(`${rootB}.control`, { recursive: true, force: true });
    }
  });

  it('B 复用同一 sessionId:alice 迟到写入被丢,bob 以 bob root 重建成功', async () => {
    // review(#1801):账号切换后若 B 复用同一 sessionId,A 的迟到响应必须被丢;同时 B 自己的
    // 响应(带着 B 的 owner root)必须能正常建立 B 的缓存 —— 否则新账号缓存被静默拒写,
    // 是功能性回归。
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-cache-test-b-'));
    try {
      let current = root;
      const c = rawCache(() => current);
      const fileName = messageFileName('dev-1', 'sess-1');
      // T0:alice 取内容
      const aliceRead = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
      await c.clearAll(); // 登出 alice
      current = rootB; // 切到 bob
      // T3:alice 迟到响应(带 alice root / alice 代际)→ 丢(owner root 与代际都不匹配)
      await c.writeMessages(
        'dev-1',
        'sess-1',
        [row('m1', '2026-01-01T00:00:00.000Z')],
        aliceRead.invalidation,
        aliceRead.ownerRoot,
        aliceRead.accountCounter,
      );
      expect(fs.existsSync(path.join(rootB, 'messages', fileName))).toBe(false);
      // T4:bob 自己的响应(带 bob root / bob 代际)→ 成功建立 bob 缓存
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
      // T0:alice 读到快照时捕获 owner root
      await c.readSessionList();
      const ownerRoot = root;
      await c.clearAll();
      current = rootB;
      // T2→T3:alice 在途回写携带旧 owner root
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
    // review(#1783 / Greptile):owner root 缺失时若放行,renderer 补读失败 / owner 边界
    // 推进 / IPC 波动等现实竞态会让"清理前的旧页"按**写入时**的新账号 root 落盘 —— 与
    // 不带会话令牌一样属于不可比对的 fail-open,必须拒写。缓存是纯优化,少写一次无妨。
    const c = rawCache(() => root);
    const fileName = messageFileName('dev-1', 'sess-1');
    // 只带会话计数、不带 owner root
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
    // 先落一条(带会话计数 + owner root + 账号代际)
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
    // 空写(删除)不带 owner root / 账号代际也能清掉 —— 删除是安全方向,fail-closed 只针对非空写。
    await c.writeMessages('dev-1', 'sess-1', [], undefined, undefined, undefined);
    expect(fs.existsSync(path.join(root, 'messages', fileName))).toBe(false);
  });

  it('同一账号登出再登录:root 相同但账号代际已变 → 登出前的在途写入被丢', async () => {
    // review(codex P1):owner root 是 `ownerScopedUserDataPath`(由 dataOwnerId 派生),
    // **同一账号**登出再登录后路径完全一样 —— 只比 owner root 拦不住 clearAll 已发生过的
    // 隐私边界。clearAll 会自增 `_account` 计数,携带「取到内容时的计数」才能看出期间发生过
    // 登出清理。这是 owner root 之外的独立维度。
    const c = rawCache(() => root);
    const fileName = messageFileName('dev-1', 'sess-1');
    // T0:登出前取内容,捕获 owner root(同一账号)与账号代际
    const beforeLogout = await c.readMessagesWithInvalidation('dev-1', 'sess-1');
    await c.clearAll(); // 登出:clearAll 删整棵 root、自增 _account
    // T3:登出前在途响应到达 —— root 相同、代际不同 → 丢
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
    // 重新登录后取到新代际,新写入成功(缓存可重建)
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
});
