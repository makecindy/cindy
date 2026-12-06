import {
  __resetIncomingShareForTest, consumeIncomingShareBatch, currentIncomingShareBatch,
  discardIncomingShareBatch, hydrateIncomingShareLedger, receiveIncomingShare,
  selectIncomingShareDestination, watchIncomingShareAccount,
} from '@/session/incomingShare';
import { setMobileAuthOwner, __testing as authOwnerTesting } from '@/auth/authOwnerGeneration';
import { beforeEach, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  readSnapshot: vi.fn(),
  readSnapshotAsync: vi.fn(),
  clearSnapshot: vi.fn(),
  clearSnapshotAsync: vi.fn(),
  discardSnapshot: vi.fn(),
  completeDiscardSnapshotAsync: vi.fn(),
  rejectUnreadableSnapshot: vi.fn(),
  getShareContainerUri: vi.fn(),
}));
const storage = vi.hoisted(() => new Map<string, string>());
const deletedUris = vi.hoisted(() => [] as string[]);
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => storage.get(key) ?? null,
    setItem: async (key: string, value: string) => { storage.set(key, value); },
  },
}));
vi.mock('expo-file-system/legacy', () => ({
  deleteAsync: async (uri: string) => { deletedUris.push(uri); },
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
  getShareContainerUri,
  getSharedPayloads,
  getSharedPayloadsAsync,
  getSharedPayloadCreatedAt,
  getSharedPayloadId,
  clearSharedPayloads,
  clearSharedPayloadsAsync,
  discardSharedPayloads,
  rejectUnreadableSharedPayloads,
} from '@/session/incomingShareNative';

beforeEach(() => {
  vi.resetAllMocks();
  deletedUris.length = 0;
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

// 入口/结果：clearSharedPayloads；依据：清理抛错可能发生在槽位已被清空或被下一批分享替换之后，
// 只看异常会把已释放的批次误报为收件失败。缺口：既有抛错用例在清理抛错时槽位仍保留同一批字节。
// 最小反例：clearSnapshot 抛错，但再次读取已不再返回捕获的字节。tier：unit。
it('treats a thrown acknowledgement as released once the slot no longer returns the captured bytes', () => {
  const bytes = '[{"type":"text","value":"already cleared"}]';
  native.readSnapshot.mockReturnValueOnce(bytes).mockReturnValueOnce(null);
  const payloads = getSharedPayloads();
  native.clearSnapshot.mockImplementation(() => { throw new Error('native storage failed'); });
  expect(() => clearSharedPayloads(payloads)).not.toThrow();
  expect(native.clearSnapshot).toHaveBeenCalledExactlyOnceWith(bytes);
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

it('rejects acknowledgement or discard of a non-empty array with no captured native snapshot', () => {
  const uncaptured = [{ shareType: 'text' as const, value: 'not read from native' }];
  expect(() => clearSharedPayloads(uncaptured)).toThrow('INCOMING_SHARE_ACK_FAILED');
  expect(() => discardSharedPayloads(uncaptured)).toThrow('INCOMING_SHARE_ACK_FAILED');
  expect(native.clearSnapshot).not.toHaveBeenCalled();
  expect(native.discardSnapshot).not.toHaveBeenCalled();
});

// 入口/结果：getSharedPayloads / getSharedPayloadCreatedAt / clearSharedPayloadsAsync / discardSharedPayloads；
// 依据：#15369 损坏快照曾永久抛错阻断恢复、锁竞争超过 150ms 无异步等待退路；
// 缺口：原测试未覆盖损坏 JSON/schema 自愈、createdAt 解析与异步清槽/丢弃回退；
// 最小反例：非法 JSON/schema 被丢弃返回 []，同步 discard 失败后自动触发 discardSnapshotAsync；tier: unit。
it('self-heals corrupt snapshots, reads createdAt, and supports async lock-waiting clear/discard', async () => {
  native.readSnapshot.mockReturnValueOnce('{broken-json');
  expect(getSharedPayloads()).toEqual([]);
  expect(native.clearSnapshot).toHaveBeenCalledExactlyOnceWith('{broken-json');
  expect(native.discardSnapshot).not.toHaveBeenCalled();

  const badSchema = JSON.stringify({ version: 2, payloads: [] });
  native.readSnapshot.mockReturnValueOnce(badSchema);
  expect(getSharedPayloads()).toEqual([]);
  expect(native.clearSnapshot).toHaveBeenCalledWith(badSchema);

  const createdAt = 1_796_000_000_000;
  const snapshot = JSON.stringify({
    version: 1,
    id: 'share-async',
    createdAt,
    payloads: [{ type: 'text', value: 'hello' }, { bad: true }],
  });
  native.readSnapshot.mockReturnValueOnce(snapshot);
  const payloads = getSharedPayloads();
  expect(payloads).toEqual([{ shareType: 'text', value: 'hello', mimeType: undefined }]);
  expect(getSharedPayloadCreatedAt(payloads)).toBe(createdAt);

  native.clearSnapshotAsync.mockResolvedValueOnce(true);
  await clearSharedPayloadsAsync(payloads);
  expect(native.clearSnapshotAsync).toHaveBeenCalledExactlyOnceWith(snapshot);

  native.discardSnapshot.mockImplementationOnce(() => { throw new Error('EWOULDBLOCK'); });
  native.completeDiscardSnapshotAsync.mockResolvedValueOnce(true);
  expect(() => discardSharedPayloads(payloads)).toThrow('EWOULDBLOCK');
  expect(native.completeDiscardSnapshotAsync).toHaveBeenCalledExactlyOnceWith(snapshot);
});

// 生产入口：原生适配器 + 取消/前台读取/冷启动收件箱；依据 #15369。
// 缺口：此前分别测屏蔽空读和冷启账本，未串联；最小反例：旧数组清除失败，
// 前台返回被屏蔽的空读后重启仍不得弹出。混合附件删除后也不能改变取消身份。tier: unit。
it.each([false, true])('does not replay a cancelled legacy share after a suppressed empty read (file: %s)', async (withFile) => {
  const adapter = await import('@/session/incomingShareNative');
  const value = 'https://example.invalid/cancelled';
  const raw = JSON.stringify([{ type: 'url', value }, ...(withFile ? [{ type: 'file', value: uri }] : [])]);
  let slot: string | null = raw;
  native.readSnapshot.mockImplementation(() => slot);
  native.readSnapshotAsync.mockImplementation(async () => slot);
  const busy = () => { throw new Error('EWOULDBLOCK'); };
  native.clearSnapshot.mockImplementation(busy);
  native.discardSnapshot.mockImplementation(busy);
  native.completeDiscardSnapshotAsync.mockRejectedValue(new Error('EWOULDBLOCK'));
  storage.clear();
  authOwnerTesting.reset();
  setMobileAuthOwner('account-a');
  __resetIncomingShareForTest();
  try {
    await receiveIncomingShare(adapter);
    expect(discardIncomingShareBatch(currentIncomingShareBatch()!.id)).toBe(true);
    await vi.waitFor(() => expect(JSON.parse([...storage.values()][0] ?? '{}').dismissedLegacy).toHaveLength(1));
    await receiveIncomingShare(adapter);
    expect(currentIncomingShareBatch()).toBeNull();

    if (withFile) fs.listings.set(root, []);
    // reset-modules: simulate cold restart losing adapter's in-process rejectedSnapshot.
    vi.resetModules();
    const restarted = await import('@/session/incomingShareNative');
    __resetIncomingShareForTest();
    await hydrateIncomingShareLedger();
    await receiveIncomingShare(restarted);
    expect(currentIncomingShareBatch()).toBeNull();

    native.discardSnapshot.mockImplementation(() => { slot = null; return true; });
    native.clearSnapshot.mockImplementation(() => { slot = null; return true; });
    await receiveIncomingShare(restarted);
    await receiveIncomingShare(restarted);
    expect(slot).toBeNull();
    slot = raw;
    await receiveIncomingShare(restarted);
    expect(currentIncomingShareBatch()?.payloads[0]?.value).toBe(value);
  } finally {
    __resetIncomingShareForTest();
    authOwnerTesting.reset();
  }
});

// 入口/结果：discardSharedPayloads + watchIncomingShareAccount + 原生完整交接状态机；
// 依据：#15369 取消 A 后的异步清理若重跑 discard 会覆写并删掉切号写入的 unknown-slot 围栏；
// 缺口：原测试未覆盖取消 A 等锁期间槽位替换为 B 且切号读失败后重启的交错；
// 最小反例：A 同步 discard 遇锁失败后排队 completeDiscardSnapshotAsync，期间 B 写入并切号持久化 "" 围栏，
// 异步清理不触碰该围栏，重启后新账号仍拦截 B。tier: unit。
it('preserves a newer unknown-slot account fence while a delayed discard for an older share runs', async () => {
  const adapter = await import('@/session/incomingShareNative');
  const shareA = JSON.stringify({
    version: 1,
    id: 'share-a',
    createdAt: Date.now(),
    payloads: [{ type: 'text', value: 'account A draft' }],
  });
  const shareB = JSON.stringify({
    version: 1,
    id: 'share-b',
    createdAt: Date.now() + 1,
    payloads: [{ type: 'text', value: 'account A second draft' }],
  });
  let slot: string | null = shareA;
  let tombstone: string | null = null;
  let readThrows = false;
  let resolveAsyncDiscard!: () => void;
  const asyncDiscardGate = new Promise<void>((resolve) => { resolveAsyncDiscard = resolve; });

  const nativeRead = () => {
    if (readThrows) throw new Error('EWOULDBLOCK');
    if (tombstone !== null) {
      if (tombstone === '' && slot !== null) tombstone = slot;
      if (slot !== null && slot === tombstone) slot = null;
      const matched = slot === tombstone;
      tombstone = null;
      return matched ? null : slot;
    }
    return slot;
  };
  native.readSnapshot.mockImplementation(nativeRead);
  native.readSnapshotAsync.mockImplementation(async () => nativeRead());
  native.discardSnapshot.mockImplementation((expected: string) => {
    tombstone = expected;
    throw new Error('EWOULDBLOCK');
  });
  native.completeDiscardSnapshotAsync.mockImplementation(async (expected: string) => {
    await asyncDiscardGate;
    if (tombstone !== expected) return false;
    const cleared = slot === expected;
    if (cleared) slot = null;
    if (tombstone === expected) tombstone = null;
    return cleared;
  });
  native.rejectUnreadableSnapshot.mockImplementation(() => { tombstone = ''; });

  storage.clear();
  authOwnerTesting.reset();
  setMobileAuthOwner('account-a');
  __resetIncomingShareForTest();
  const stopWatching = watchIncomingShareAccount(adapter);
  try {
    await receiveIncomingShare(adapter);
    expect(currentIncomingShareBatch()?.id).toBe('share-a');
    expect(discardIncomingShareBatch('share-a')).toBe(true);
    expect(tombstone).toBe(shareA);
    expect(native.completeDiscardSnapshotAsync).toHaveBeenCalledExactlyOnceWith(shareA);

    // Another share B replaces the native slot, then account switch hits an unreadable App Group.
    slot = shareB;
    readThrows = true;
    setMobileAuthOwner('account-b');
    expect(tombstone).toBe('');

    // Now the queued async cleanup for A executes: it must keep the unknown-slot fence intact.
    resolveAsyncDiscard();
    await Promise.resolve();
    await Promise.resolve();
    expect(tombstone).toBe('');
    expect(slot).toBe(shareB);

    // Simulate process restart before JS re-checks: account B must never receive share B.
    readThrows = false;
    // reset-modules: simulate process restart losing adapter's in-process rejectedSnapshot.
    vi.resetModules();
    const restarted = await import('@/session/incomingShareNative');
    __resetIncomingShareForTest();
    await hydrateIncomingShareLedger();
    await receiveIncomingShare(restarted);
    expect(currentIncomingShareBatch()).toBeNull();
    expect(slot).toBeNull();
    expect(tombstone).toBeNull();
  } finally {
    stopWatching();
    __resetIncomingShareForTest();
    authOwnerTesting.reset();
  }
});

// #15369，unit：真实适配器、切号观察者及收件箱。旧异步读捕获坏快照后切号读失败，
// 旧解析不能重写新账号围栏；下一次读取必须拦截旧账号尚未入队的分享。
it('does not let a stale corrupt read replace a newer account fence', async () => {
  const adapter = await import('@/session/incomingShareNative');
  const corrupt = '{broken-json';
  const oldShare = JSON.stringify({ version: 1, id: 'old-account', createdAt: Date.now(),
    payloads: [{ type: 'text', value: 'old account share' }] });
  let slot: string | null = oldShare;
  let fenced = false;
  let finishRead!: (value: string) => void;
  native.readSnapshotAsync.mockImplementationOnce(() => new Promise<string>((resolve) => { finishRead = resolve; }));
  native.readSnapshot.mockImplementation(() => { throw new Error('EWOULDBLOCK'); });
  native.rejectUnreadableSnapshot.mockImplementation(() => { fenced = true; });
  native.discardSnapshot.mockImplementation((expected: string) => {
    fenced = false;
    if (slot !== expected) return false;
    slot = null;
    return true;
  });

  authOwnerTesting.reset();
  setMobileAuthOwner('account-a');
  __resetIncomingShareForTest();
  const stop = watchIncomingShareAccount(adapter);
  try {
    const staleRead = receiveIncomingShare(adapter);
    setMobileAuthOwner('account-b');
    expect(fenced).toBe(true);
    finishRead(corrupt);
    await staleRead;

    expect(fenced).toBe(true);
    native.readSnapshotAsync.mockImplementation(async () => {
      if (fenced) { slot = null; fenced = false; }
      return slot;
    });
    await receiveIncomingShare(adapter);
    expect(currentIncomingShareBatch()).toBeNull();
    expect(slot).toBeNull();
  } finally {
    stop();
    __resetIncomingShareForTest();
    authOwnerTesting.reset();
  }
});

// 入口/结果：receiveIncomingShare / consumeIncomingShareBatch + 原生适配器取消标记；
// 依据：#15369 扩展在主 App 已读入 pendingBatches 后取消，直接删文件会导致选择页/编辑器上传缺源文件；
// 缺口：原测试未覆盖扩展标记 cancelled:true 后主 App 刷新作废与领取前拦截两条路径；
// 最小反例：主 App 已入队 share-cancel 后扩展把槽位改标 cancelled:true，无论先触发刷新还是先触发领取，
// 批次都必须作废、不得进入上传且由主 App 回收副本目录。tier: unit。
// 迟到路径：读取捕获 A 的取消标记后，B 先替换槽位，A 先交给编辑器；此后不得删 A 的附件。
it.each(['refresh', 'consume', 'late-after-handoff'] as const)(
  'reclaims a cancelled copy only while it is still owned by intake (%s path)',
  async (path) => {
    const adapter = await import('@/session/incomingShareNative');
    const dir = new fs.Directory(`${root}/cindy-share-abcdef01-2345-6789-abcd-ef0123456789`);
    const fileUri = `${dir.uri}/photo.jpg`;
    fs.listings.set(root, [dir]);
    fs.listings.set(dir.uri, [{ uri: fileUri, name: 'photo.jpg' }]);
    const original = JSON.stringify({
      version: 1,
      id: 'share-cancel',
      createdAt: Date.now(),
      payloads: [{ type: 'image', value: fileUri, mimeType: 'image/jpeg' }],
    });
    const cancelled = JSON.stringify({
      version: 1,
      id: 'share-cancel',
      createdAt: Date.now(),
      cancelled: true,
      payloads: [{ type: 'image', value: fileUri, mimeType: 'image/jpeg' }],
    });
    let slot: string | null = original;
    native.readSnapshot.mockImplementation(() => slot);
    native.readSnapshotAsync.mockImplementation(async () => slot);
    native.clearSnapshot.mockImplementation((expected: string) => {
      if (slot !== expected) return false;
      slot = null;
      return true;
    });
    native.discardSnapshot.mockImplementation((expected: string) => {
      if (slot !== expected) return false;
      slot = null;
      return true;
    });

    storage.clear();
    authOwnerTesting.reset();
    setMobileAuthOwner('account-a');
    __resetIncomingShareForTest();
    try {
      await receiveIncomingShare(adapter);
      expect(currentIncomingShareBatch()?.id).toBe('share-cancel');
      expect(deletedUris).toEqual([]);

      // Share extension cancels without deleting the file; it marks the slot cancelled instead.
      slot = cancelled;

      if (path === 'late-after-handoff') {
        let deliver!: (snapshot: string) => void;
        native.readSnapshotAsync.mockImplementationOnce(() => new Promise<string>((resolve) => { deliver = resolve; }));
        const delayedRead = receiveIncomingShare(adapter);
        const nextShare = JSON.stringify({ version: 1, id: 'share-next', createdAt: Date.now(),
          payloads: [{ type: 'text', value: 'next share' }] });
        slot = nextShare;
        expect(selectIncomingShareDestination('share-cancel', 'task-a')).toBe(true);
        expect(consumeIncomingShareBatch('share-cancel')).toBe(true);

        deliver(cancelled);
        await delayedRead;
        await import('expo-file-system/legacy');
        expect(deletedUris).toEqual([]);
        expect(slot).toBe(nextShare);
        await receiveIncomingShare(adapter);
        expect(currentIncomingShareBatch()?.id).toBe('share-next');
        return;
      }
      if (path === 'refresh') {
        await receiveIncomingShare(adapter);
        expect(currentIncomingShareBatch()).toBeNull();
      } else {
        expect(selectIncomingShareDestination('share-cancel', '["dev-1","sess-1"]')).toBe(true);
        expect(consumeIncomingShareBatch('share-cancel')).toBe(false);
        expect(currentIncomingShareBatch()).toBeNull();
      }
      expect(slot).toBeNull();
      await vi.waitFor(() => expect(deletedUris).toContain(dir.uri));
    } finally {
      __resetIncomingShareForTest();
      authOwnerTesting.reset();
    }
  },
);

// 入口/结果：consumeIncomingShareBatch + 原生适配器取消标记；依据：#14988 第 13 轮评审 P1：
// 扩展把已入队分享标成同一 ID 的 cancelled:true，clearSnapshot 因锁竞争抛错，
// 异常回读拿到取消标记时，旧实现会把它当作「已释放」直接放行，用户已取消的内容仍进入上传。
// 缺口：原有取消用例只覆盖清槽返回 false 的正常回读，未覆盖「清槽抛错 + 回读为取消标记」。
// 最小反例：清槽抛 EWOULDBLOCK、回读为同一 id 的 cancelled:true → 必须按取消作废、不得领取。tier: unit。
it('treats a cancelled readback after a failed clear as cancellation, not release', async () => {
  const adapter = await import('@/session/incomingShareNative');
  const dir = new fs.Directory(`${root}/cindy-share-abcdef01-2345-6789-abcd-ef0123456789`);
  const fileUri = `${dir.uri}/photo.jpg`;
  fs.listings.set(root, [dir]);
  fs.listings.set(dir.uri, [{ uri: fileUri, name: 'photo.jpg' }]);
  const original = JSON.stringify({
    version: 1,
    id: 'share-cancel',
    createdAt: Date.now(),
    payloads: [{ type: 'image', value: fileUri, mimeType: 'image/jpeg' }],
  });
  const cancelled = JSON.stringify({
    version: 1,
    id: 'share-cancel',
    createdAt: Date.now(),
    cancelled: true,
    payloads: [{ type: 'image', value: fileUri, mimeType: 'image/jpeg' }],
  });
  let slot: string | null = original;
  native.readSnapshot.mockImplementation(() => slot);
  native.readSnapshotAsync.mockImplementation(async () => slot);
  native.clearSnapshot.mockImplementation((expected: string) => {
    // Lock contention while the extension holds the App Group.
    if (expected === original) throw Object.assign(new Error('locked'), { code: 'EWOULDBLOCK' });
    if (slot !== expected) return false;
    slot = null;
    return true;
  });

  storage.clear();
  authOwnerTesting.reset();
  setMobileAuthOwner('account-a');
  __resetIncomingShareForTest();
  try {
    await receiveIncomingShare(adapter);
    expect(currentIncomingShareBatch()?.id).toBe('share-cancel');

    // The extension cancelled the queued share; the slot now carries the marker.
    slot = cancelled;

    expect(selectIncomingShareDestination('share-cancel', 'task-a')).toBe(true);
    expect(consumeIncomingShareBatch('share-cancel')).toBe(false);
    expect(currentIncomingShareBatch()).toBeNull();
    expect(slot).toBeNull();
    await vi.waitFor(() => expect(deletedUris).toContain(dir.uri));
  } finally {
    __resetIncomingShareForTest();
    authOwnerTesting.reset();
  }
});
