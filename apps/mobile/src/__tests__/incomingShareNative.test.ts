import { beforeEach, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  readSnapshot: vi.fn(),
  readSnapshotAsync: vi.fn(),
  clearSnapshot: vi.fn(),
  clearSnapshotAsync: vi.fn(),
  discardSnapshot: vi.fn(),
  discardSnapshotAsync: vi.fn(),
  rejectUnreadableSnapshot: vi.fn(),
  getShareContainerUri: vi.fn(),
}));
const fs = vi.hoisted(() => {
  const listings = new Map<string, Array<{ uri: string; name: string }> | Error>();
  class Directory {
    uri: string;
    constructor(parent: string | Directory, name?: string) {
      this.uri = `${typeof parent === 'string' ? parent : parent.uri}${name ? `/${name}` : ''}`;
    }
    get name() { return this.uri.split('/').at(-1)!; }
    list(): Array<{ uri: string; name: string }> {
      const value = listings.get(this.uri);
      if (!value || value instanceof Error) throw value ?? new Error('unavailable');
      return value;
    }

  }
  return { Directory, listings };
});
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => native }));
vi.mock('expo-file-system', () => ({ Directory: fs.Directory }));
import {
  INCOMING_SHARE_SNAPSHOT_TTL_MS,
  getShareContainerUri,
  getSharedPayloads,
  getSharedPayloadsAsync,
  getSharedPayloadId,
  getSharedPayloadCreatedAt,
  clearSharedPayloads,
  clearSharedPayloadsAsync,
  discardSharedPayloads,
  rejectUnreadableSharedPayloads,
} from '@/session/incomingShareNative';

beforeEach(() => {
  vi.resetAllMocks();
  native.readSnapshot.mockReturnValue(null);
  getSharedPayloads();
  native.readSnapshot.mockReset();
  fs.listings.clear();
  native.clearSnapshot.mockReturnValue(true);
});

it('acknowledges the exact captured bytes, not a subsequent read or re-encoded payload', () => {
  const first = '[ { "type":"file", "value":"file:///a/report.pdf", "mimeType":"application/pdf" } ]';
  native.readSnapshot.mockReturnValueOnce(first).mockReturnValueOnce('[]');
  const payloads = getSharedPayloads();
  expect(payloads).toEqual([{ shareType: 'file', value: 'file:///a/report.pdf', mimeType: 'application/pdf' }]);
  getSharedPayloads();
  clearSharedPayloads(payloads);
  expect(native.clearSnapshot).toHaveBeenCalledWith(first);
  expect(native.readSnapshot).toHaveBeenCalledTimes(2);
});

it('never clears a slot for an unknown array or missing native snapshot', () => {
  native.readSnapshot.mockReturnValue(null);
  clearSharedPayloads(getSharedPayloads());
  clearSharedPayloads([]);
  expect(native.clearSnapshot).not.toHaveBeenCalled();
});

const root = 'file:///group';
const directory = new fs.Directory(`${root}/cindy-share-12345678-1234-1234-1234-123456789abc`);
const uri = `${directory.uri}/report.pdf`;
const snapshot = JSON.stringify([{ type: 'file', value: uri }]);

it.each(['directory', 'file'])('does not replay a share whose %s was deleted before restart', (missing) => {
  fs.listings.set(root, missing === 'directory' ? [] : [directory]);
  fs.listings.set(directory.uri, []);
  native.readSnapshot.mockReturnValue(snapshot);
  expect(getSharedPayloads()).toEqual([]);
  expect(native.clearSnapshot).toHaveBeenCalledExactlyOnceWith(snapshot);
  // There is no in-memory consumed flag: a fresh read must also reject the orphan.
  expect(getSharedPayloads()).toEqual([]);
});

it('does not navigate to an orphan even if native clearing fails', () => {
  fs.listings.set(root, []);
  native.readSnapshot.mockReturnValue(snapshot);
  native.clearSnapshot.mockImplementation(() => { throw new Error('native write failed'); });
  expect(getSharedPayloads()).toEqual([]);
  expect(getSharedPayloads()).toEqual([]);
});

it.each(['root', 'directory'])('preserves shares when the %s cannot be read', (inaccessible) => {
  fs.listings.set(root, inaccessible === 'root' ? new Error('protected') : [directory]);
  fs.listings.set(directory.uri, new Error('protected'));
  native.readSnapshot.mockReturnValue(snapshot);
  expect(getSharedPayloads()).toEqual([{ shareType: 'file', value: uri, mimeType: undefined }]);
  expect(native.clearSnapshot).not.toHaveBeenCalled();
});

it('preserves a real file with Unicode, spaces and literal percent escapes in its name', () => {
  const encodedUri = `${directory.uri}/${encodeURIComponent('讨论稿 100% %20.pdf')}`;
  fs.listings.set(root, [directory]);
  fs.listings.set(directory.uri, [{ uri: encodedUri, name: encodedUri.split('/').at(-1)! }]);
  native.readSnapshot.mockReturnValue(JSON.stringify([{ type: 'file', value: encodedUri }]));
  expect(getSharedPayloads()).toHaveLength(1);
  expect(native.clearSnapshot).not.toHaveBeenCalled();
});

it('keeps valid files in a mixed batch and acknowledges the original bytes only after consumption', () => {
  const live = `${directory.uri}/live.pdf`;
  const mixed = JSON.stringify([{ type: 'file', value: uri }, { type: 'file', value: live }]);
  fs.listings.set(root, [directory]);
  fs.listings.set(directory.uri, [{ uri: live, name: 'live.pdf' }]);
  native.readSnapshot.mockReturnValue(mixed);
  const payloads = getSharedPayloads();
  expect(payloads).toEqual([{ shareType: 'file', value: live, mimeType: undefined }]);
  expect(native.clearSnapshot).not.toHaveBeenCalled();
  clearSharedPayloads(payloads);
  expect(native.clearSnapshot).toHaveBeenCalledExactlyOnceWith(mixed);
});

it('never clears a newer share that arrives during stale-file inspection', () => {
  let slot = snapshot;
  native.readSnapshot.mockImplementation(() => slot);
  native.clearSnapshot.mockImplementation((expected) => {
    if (slot === expected) slot = '';
    return slot === '';
  });
  const next = '[{"type":"file","value":"file:///new/report.pdf"}]';
  fs.listings.set(root, []);
  const list = vi.spyOn(fs.Directory.prototype, 'list').mockImplementationOnce(() => {
    slot = next;
    return [];
  });
  expect(getSharedPayloads()).toEqual([]);
  expect(slot).toBe(next);
  expect(getSharedPayloads()).toHaveLength(1);
  list.mockRestore();
});

it('leaves unmanaged paths and remote URLs to the existing share handling', () => {
  native.readSnapshot.mockReturnValue(JSON.stringify([
    { type: 'file', value: 'file:///original.pdf' },
    { type: 'url', value: 'https://example.com/report.pdf' },
  ]));
  expect(getSharedPayloads()).toHaveLength(2);
  expect(native.clearSnapshot).not.toHaveBeenCalled();
});

it.each(['throw', 'false'])('preserves all mixed payloads after acknowledgement returns %s', async (failure) => {
  fs.listings.set(root, [directory]);
  const entries = [{ uri, name: 'report.pdf' }, { uri: `${directory.uri}/second.pdf`, name: 'second.pdf' }];
  fs.listings.set(directory.uri, entries);
  let slot: string | null = JSON.stringify([
    ...entries.map((entry) => ({ type: 'file', value: entry.uri })),
    { type: 'url', value: 'https://example.com' },
    { type: 'file', value: 'file:///unmanaged/report.pdf' },
  ]);
  native.readSnapshot.mockImplementation(() => slot);
  native.clearSnapshot.mockImplementation(() => {
    if (failure === 'throw') throw new Error('native storage failed');
    return false;
  });
  const payloads = getSharedPayloads();
  expect(() => clearSharedPayloads(payloads)).toThrow('INCOMING_SHARE_ACK_FAILED');
  expect(directory.list()).toEqual(entries);
  vi.resetModules();
  const restarted = await import('@/session/incomingShareNative');
  expect(restarted.getSharedPayloads()).toEqual(payloads);
  native.clearSnapshot.mockImplementation(() => { slot = null; return true; });
  restarted.clearSharedPayloads(restarted.getSharedPayloads());
  expect(restarted.getSharedPayloads()).toEqual([]);
  // File cleanup may fail, but acknowledged files cannot replay from the slot.
  expect(directory.list()).toEqual(entries);
  // A new explicit share of the same file remains receivable.
  slot = snapshot;
  expect(restarted.getSharedPayloads()).toHaveLength(1);
});

// A shared string that looks like a managed path is still content, not a file capability.
it('preserves literal file-URL text without consulting or deleting the filesystem', () => {
  fs.listings.set(root, []);
  native.readSnapshot.mockReturnValue(JSON.stringify([{ type: 'text', value: uri }]));
  expect(getSharedPayloads()).toEqual([{ shareType: 'text', value: uri, mimeType: undefined }]);
  expect(native.clearSnapshot).not.toHaveBeenCalled();
});

// Only account-boundary discards tombstone; normal failed consumption stays retryable.
it('discards the exact captured snapshot through the durable rejection API', () => {
  const snapshot = '[ { "type":"text", "value":"account A private text" } ]';
  native.readSnapshot.mockReturnValue(snapshot);
  const raw = getSharedPayloads();
  native.discardSnapshot.mockImplementation(() => { throw new Error('App Group locked'); });
  expect(() => discardSharedPayloads(raw)).toThrow('App Group locked');
  expect(native.discardSnapshot).toHaveBeenCalledExactlyOnceWith(snapshot);
  expect(native.clearSnapshot).not.toHaveBeenCalled();
});

it('fences old text before filtering files that account cleanup deleted', () => {
  fs.listings.set(root, [directory]);
  fs.listings.set(directory.uri, [{ uri, name: 'report.pdf' }]);
  const mixed = JSON.stringify([{ type: 'file', value: uri }, { type: 'text', value: 'private A text' }]);
  native.readSnapshot.mockReturnValue(mixed);
  const raw = getSharedPayloads();
  native.discardSnapshot.mockImplementation(() => { throw new Error('storage unavailable'); });
  expect(() => discardSharedPayloads(raw)).toThrow();
  fs.listings.set(root, []);
  native.clearSnapshot.mockReturnValue(false);
  expect(getSharedPayloads()).toEqual([]);
  expect(getSharedPayloads()).toEqual([]);
  native.clearSnapshot.mockReturnValue(true);
  expect(getSharedPayloads()).toEqual([]);
  native.readSnapshot.mockReturnValue(null);
  expect(getSharedPayloads()).toEqual([]);
  native.readSnapshot.mockReturnValue('[{"type":"text","value":"private A text"}]');
  expect(getSharedPayloads()).toEqual([{ shareType: 'text', value: 'private A text', mimeType: undefined }]);
});

// The boundary must be persisted without a second read of the unavailable slot.
it('persists unknown snapshot rejection without App Group reads', () => {
  native.readSnapshot.mockImplementation(() => { throw new Error('App Group I/O'); });
  rejectUnreadableSharedPayloads();
  expect(native.rejectUnreadableSnapshot).toHaveBeenCalledOnce();
  expect(native.readSnapshot).not.toHaveBeenCalled();
  native.rejectUnreadableSnapshot.mockImplementation(() => { throw new Error('rejection flush failed'); });
  expect(() => rejectUnreadableSharedPayloads()).toThrow('rejection flush failed');
});

// Foreground receipt must not use the synchronous native lock path.
it('reads asynchronously but still acknowledges the exact snapshot', async () => {
  const snapshot = '[{"type":"text","value":"Shared asynchronously"}]';
  native.readSnapshotAsync.mockResolvedValue(snapshot);
  const raw = await getSharedPayloadsAsync();
  expect(raw).toEqual([{ shareType: 'text', value: 'Shared asynchronously', mimeType: undefined }]);
  expect(native.readSnapshot).not.toHaveBeenCalled();
  clearSharedPayloads(raw);
  expect(native.clearSnapshot).toHaveBeenCalledExactlyOnceWith(snapshot);
});

it('preserves per-share identity while accepting legacy arrays after upgrading', () => {
  const payloads = [{ type: 'url', value: 'https://example.com' }];
  const first = JSON.stringify({ version: 1, id: 'first-share', payloads });
  const second = JSON.stringify({ version: 1, id: 'second-share', payloads });
  native.readSnapshot.mockReturnValueOnce(first).mockReturnValueOnce(second).mockReturnValueOnce(JSON.stringify(payloads));
  const a = getSharedPayloads(), b = getSharedPayloads(), legacy = getSharedPayloads();
  expect(a).toEqual(b); expect(b).toEqual(legacy);
  expect(getSharedPayloadId(a)).toBe('first-share');
  expect(getSharedPayloadId(b)).toBe('second-share');
  expect(getSharedPayloadId(legacy)).toBeUndefined();
  clearSharedPayloads(a);
  expect(native.clearSnapshot).toHaveBeenCalledExactlyOnceWith(first);
});

// 入口/结果：真实 getShareContainerUri 校验原生返回的共享目录 URI；依据：双端过期清理依赖此入口，非法/非 file:// 路径不得进入清理；
// 缺口：原测试未覆盖容器 URI 入口；最小反例：合法 file:// 返回原值，https:// 或异常返回 null。
it('returns only valid file:// share container URIs from the native module', () => {
  native.getShareContainerUri.mockReturnValueOnce('file:///data/user/0/com.xd.cindy/files/cindy-incoming-share');
  expect(getShareContainerUri()).toBe('file:///data/user/0/com.xd.cindy/files/cindy-incoming-share');
  native.getShareContainerUri.mockReturnValueOnce('https://example.invalid/not-local');
  expect(getShareContainerUri()).toBeNull();
  native.getShareContainerUri.mockImplementationOnce(() => { throw new Error('unavailable'); });
  expect(getShareContainerUri()).toBeNull();
});

// 入口/结果：真实 getSharedPayloads 自愈损坏 JSON / 非法 schema 快照；依据：坏快照抛错会导致每次打开 Cindy 反复失败且卡死冷启动恢复；
// 缺口：原测试未覆盖坏快照输入；最小反例：非法 JSON 或缺 payloads 字段时须丢弃并返回空数组。
it.each(['{broken json', JSON.stringify({ version: 2, id: 'bad' })])('self-heals corrupt snapshot %s instead of looping forever', (corrupt) => {
  native.readSnapshot.mockReturnValueOnce(corrupt);
  expect(getSharedPayloads()).toEqual([]);
  expect(native.discardSnapshot).toHaveBeenCalledExactlyOnceWith(corrupt);
});

// 入口/结果：真实 getSharedPayloads 按 createdAt 丢弃超期快照；依据：分享失败后残留在原生槽位的内容不得跨小时反复弹出；
// 缺口：原测试无 createdAt 过期用例；最小反例：createdAt 早于 30 分钟的快照须丢弃返回空，未超期快照正常返回。
it('discards snapshots older than INCOMING_SHARE_SNAPSHOT_TTL_MS and keeps fresh ones', () => {
  const freshCreatedAt = Date.now() - 1000;
  const fresh = JSON.stringify({ version: 1, id: 'fresh-1', createdAt: freshCreatedAt, payloads: [{ type: 'text', value: 'fresh' }] });
  native.readSnapshot.mockReturnValueOnce(fresh);
  const freshPayloads = getSharedPayloads();
  expect(freshPayloads).toHaveLength(1);
  expect(getSharedPayloadCreatedAt(freshPayloads)).toBe(freshCreatedAt);

  const expired = JSON.stringify({
    version: 1,
    id: 'expired-1',
    createdAt: Date.now() - INCOMING_SHARE_SNAPSHOT_TTL_MS - 1000,
    payloads: [{ type: 'text', value: 'stale' }],
  });
  native.readSnapshot.mockReturnValueOnce(expired);
  expect(getSharedPayloads()).toEqual([]);
  expect(native.discardSnapshot).toHaveBeenCalledWith(expired);
});

// 入口/结果：真实 clearSharedPayloadsAsync 走原生等待锁清理；依据：同步非阻塞清槽在锁竞争时误报接收失败；
// 缺口：原测试仅覆盖同步 clearSharedPayloads；最小反例：clearSnapshotAsync 返回 true 时不触发同步 clearSnapshot。
it('acknowledges via clearSnapshotAsync when supported by the native module', async () => {
  const rawSnapshot = JSON.stringify({ version: 1, id: 'async-1', payloads: [{ type: 'text', value: 'hi' }] });
  native.readSnapshot.mockReturnValueOnce(rawSnapshot);
  native.clearSnapshotAsync.mockResolvedValueOnce(true);
  const payloads = getSharedPayloads();
  await clearSharedPayloadsAsync(payloads);
  expect(native.clearSnapshotAsync).toHaveBeenCalledExactlyOnceWith(rawSnapshot);
  expect(native.clearSnapshot).not.toHaveBeenCalled();
});
