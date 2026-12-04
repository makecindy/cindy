import { beforeEach, expect, it, vi } from 'vitest';
// Static imports keep the sink attached to the module instance the subject imported
// before an earlier test's vi.resetModules().
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { serializeMobileDebugRecord } from '@/debug/mobileDebugRecord';

const native = vi.hoisted(() => ({
  readSnapshot: vi.fn(),
  readSnapshotAsync: vi.fn(),
  clearSnapshot: vi.fn(),
  discardSnapshot: vi.fn(),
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
  getShareContainerUri,
  getSharedPayloads,
  getSharedPayloadsAsync,
  getSharedPayloadId,
  clearSharedPayloads,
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

it('never acknowledges captured-but-unknown bytes as cleared', () => {
  native.readSnapshot.mockReturnValue(null);
  clearSharedPayloads(getSharedPayloads());
  expect(native.clearSnapshot).not.toHaveBeenCalled();
  // A non-empty array that never came from a native read cannot be proven gone.
  const unknown = [{ shareType: 'url' as const, value: 'https://example.invalid/share' }];
  expect(() => clearSharedPayloads(unknown)).toThrow('INCOMING_SHARE_ACK_FAILED');
  expect(() => discardSharedPayloads(unknown)).toThrow('INCOMING_SHARE_ACK_FAILED');
  expect(native.clearSnapshot).not.toHaveBeenCalled();
  expect(native.discardSnapshot).not.toHaveBeenCalled();
});

// 测试价值：真实 clearSharedPayloads / discardSharedPayloads；可观察结果是未捕获字节报 ACK_FAILED，
// 墓碑写入失败但槽位本身可证明清空时按已释放处理。
// Bug／规则依据：快照不在 WeakMap 时静默 return，consume 却当成功，邮箱与原生槽分叉；
// 且墓碑过滤后的读取会把本进程隐藏快照误当成持久释放，漏掉墓碑写入失败。
// 缺口：既有用例只验证空槽不清理；最小失败输入：从未读取过的非空 payload 数组。tier：unit。
// The rejection is written before the slot is cleared, so a failed clear must not
// read as a failure once the slot itself is proven cleared.
it('treats a snapshot as released when only the tombstone flush fails but the slot clear succeeds', () => {
  const bytes = '[{"type":"text","value":"cancelled"}]';
  native.readSnapshot.mockReturnValueOnce(bytes).mockReturnValue(null);
  const raw = getSharedPayloads();
  native.discardSnapshot.mockImplementation(() => { throw new Error('App Group locked'); });
  expect(() => discardSharedPayloads(raw)).not.toThrow();
  expect(native.discardSnapshot).toHaveBeenCalledExactlyOnceWith(bytes);
  // The tombstone-filtered read hid the bytes, so release is proven by the clear.
  expect(native.clearSnapshot).toHaveBeenCalledExactlyOnceWith(bytes);
});

// 测试价值：真实 discardSharedPayloads 回退路径；可观察结果是槽位不再返回同一批字节时取消
// 视为完成，不会把已清空的槽位当成永久失败。
// Bug／规则依据：取消遇锁失败后原生槽可能已被清空或已被墓碑隐藏，继续报错会让仅留在 JS 邮箱
// 里的分享再也无法领取。缺口：既有用例只覆盖 clear 返回 true 的成功路径。
// 最小失败输入：墓碑写入抛错、clearSnapshot 返回 false 且回读为空。tier：unit。
it('releases a cancel once the slot no longer returns the same bytes', () => {
  const bytes = '[{"type":"text","value":"cancelled"}]';
  native.readSnapshot.mockReturnValueOnce(bytes).mockReturnValue(null);
  const raw = getSharedPayloads();
  native.discardSnapshot.mockImplementation(() => { throw new Error('App Group locked'); });
  native.clearSnapshot.mockReturnValue(false);
  expect(() => discardSharedPayloads(raw)).not.toThrow();
  expect(native.clearSnapshot).toHaveBeenCalledExactlyOnceWith(bytes);
});

it('treats a false clear as released only when a newer share replaced the bytes', () => {
  const bytes = '[{"type":"text","value":"cancelled"}]';
  const newer = '[{"type":"text","value":"next"}]';
  native.readSnapshot.mockReturnValueOnce(bytes).mockReturnValue(newer);
  const raw = getSharedPayloads();
  native.discardSnapshot.mockImplementation(() => { throw new Error('App Group locked'); });
  native.clearSnapshot.mockReturnValue(false);
  expect(() => discardSharedPayloads(raw)).not.toThrow();
  expect(native.clearSnapshot).toHaveBeenCalledExactlyOnceWith(bytes);
});

// 测试价值：真实 getSharedPayloads／clearSharedPayloads；可观察结果是较旧批次在较新分享被
// 领取、槽位清空后仍能完成确认。依据：单槽被较新分享覆盖并领取后，旧批次确认时 clear 返回
// false、回读为空，若继续当成 ACK_FAILED，旧分享在本次运行中再也无法领取。
// 缺口：既有用例只覆盖「较新快照仍可回读」的替换路径。最小失败输入：A 捕获 → B 覆盖并清空 → 确认 A。tier：unit。
it('releases an earlier capture once a newer share was cleared', () => {
  const first = '[{"type":"url","value":"https://example.invalid/a"}]';
  const second = '[{"type":"url","value":"https://example.invalid/b"}]';
  let slot: string | null = first;
  native.readSnapshot.mockImplementation(() => slot);
  native.clearSnapshot.mockImplementation((expected: string) => {
    if (slot !== expected) return false;
    slot = null;
    return true;
  });
  const older = getSharedPayloads();
  slot = second;
  const newer = getSharedPayloads();
  clearSharedPayloads(newer);
  expect(slot).toBeNull();
  native.clearSnapshot.mockClear();
  expect(() => clearSharedPayloads(older)).not.toThrow();
  // The slot is already empty; a read that no longer returns these bytes proves it.
  expect(native.clearSnapshot).toHaveBeenCalledExactlyOnceWith(first);
});

// 槽位仍原样返回同一批字节时，不能把较旧批次当成已释放：内容还在，领取后会在冷启动重现。
it('keeps an earlier capture unacknowledged while the slot still returns it', () => {
  const first = '[{"type":"url","value":"https://example.invalid/read-a"}]';
  const second = '[{"type":"url","value":"https://example.invalid/read-b"}]';
  let slot: string | null = first;
  native.readSnapshot.mockImplementation(() => slot);
  const older = getSharedPayloads();
  slot = second;
  getSharedPayloads();
  slot = first;
  native.clearSnapshot.mockReturnValue(false);
  expect(() => clearSharedPayloads(older)).toThrow('INCOMING_SHARE_ACK_FAILED');
});

// A failed tombstone flush keeps in-process rejection state, so a filtered read
// returning null proves nothing; the failure must survive an unprovable clear.
it('keeps the failure when neither the tombstone nor the slot clear succeeds', () => {
  const bytes = '[{"type":"text","value":"cancelled"}]';
  native.readSnapshot.mockReturnValue(bytes);
  const raw = getSharedPayloads();
  native.discardSnapshot.mockImplementation(() => { throw new Error('App Group locked'); });
  native.clearSnapshot.mockImplementation(() => { throw new Error('App Group locked'); });
  expect(() => discardSharedPayloads(raw)).toThrow('App Group locked');
  expect(native.clearSnapshot).toHaveBeenCalledExactlyOnceWith(bytes);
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

// Bug／规则依据：iOS 的 clear 在 removeObject 后同步失败时，下一次读取已不再返回原字节；若仍
// 要求一次可证明的 clear，单批次会永久 ACK_FAILED。单槽原生 API 无法再区分 Android 失败提交的
// 内存缺键，这里选择“槽位不再返回这些字节即已释放”，避免把已展示的分享锁死在邮箱里。
// 最小失败输入：clearSnapshot 返回 false、回读为 null。tier：unit。
it('acknowledges once the slot no longer returns the bytes even if the clear reported failure', () => {
  const bytes = '[{"type":"text","value":"A passage"}]';
  native.readSnapshot.mockReturnValueOnce(bytes).mockReturnValue(null);
  const payloads = getSharedPayloads();
  native.clearSnapshot.mockReturnValue(false);
  expect(() => clearSharedPayloads(payloads)).not.toThrow();
  expect(native.clearSnapshot).toHaveBeenCalledExactlyOnceWith(bytes);
});

it('treats a false clear as released only when a newer share replaced the bytes', () => {
  const bytes = '[{"type":"text","value":"A passage"}]';
  const newer = '[{"type":"text","value":"next"}]';
  native.readSnapshot.mockReturnValueOnce(bytes).mockReturnValue(newer);
  const payloads = getSharedPayloads();
  native.clearSnapshot.mockReturnValue(false);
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
  native.clearSnapshot.mockImplementation(() => { throw new Error('App Group locked'); });
  expect(() => discardSharedPayloads(raw)).toThrow('App Group locked');
  expect(native.discardSnapshot).toHaveBeenCalledExactlyOnceWith(snapshot);
  // The clear is only a last attempt to prove the bytes gone; it is not a
  // fallback acknowledgement channel when it fails too.
  expect(native.clearSnapshot).toHaveBeenCalledExactlyOnceWith(snapshot);
});

it('fences old text before filtering files that account cleanup deleted', () => {
  fs.listings.set(root, [directory]);
  fs.listings.set(directory.uri, [{ uri, name: 'report.pdf' }]);
  const mixed = JSON.stringify([{ type: 'file', value: uri }, { type: 'text', value: 'private A text' }]);
  native.readSnapshot.mockReturnValue(mixed);
  const raw = getSharedPayloads();
  native.discardSnapshot.mockImplementation(() => { throw new Error('storage unavailable'); });
  native.clearSnapshot.mockImplementation(() => { throw new Error('storage unavailable'); });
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

// 测试价值：真实 discardSharedPayloads → getSharedPayloads → clearSharedPayloads；可观察结果是
// 槽位仍返回同一批字节时取消报错并保持围栏，槽位不再返回后才允许领取。
// Bug／规则依据：取消遇锁失败后不能把邮箱里的批次永久锁死，也不能在槽位仍持有原字节时当作已取消。
// 缺口：既有用例只覆盖一次性成功；最小失败输入：discard 抛错 → 读取仍返回原字节 → 之后的读取为空。tier：unit。
const cancelled = '[{"type":"text","value":"cancelled"}]';
it('keeps an interrupted cancel retryable until the slot stops returning the bytes', () => {
  native.readSnapshot.mockReturnValueOnce(cancelled).mockReturnValue(cancelled);
  const raw = getSharedPayloads();
  native.discardSnapshot.mockImplementation(() => { throw new Error('App Group locked'); });
  native.clearSnapshot.mockImplementation(() => { throw new Error('App Group locked'); });
  expect(() => discardSharedPayloads(raw)).toThrow('App Group locked');
  // The fenced bytes are still in the slot, so the cancel has not taken effect.
  expect(getSharedPayloads()).toEqual([]);
  expect(() => clearSharedPayloads(raw)).toThrow('INCOMING_SHARE_ACK_FAILED');
  // Once the slot no longer returns them, the retained batch becomes claimable.
  native.readSnapshot.mockReturnValue(null);
  native.clearSnapshot.mockReturnValue(false);
  expect(() => clearSharedPayloads(raw)).not.toThrow();
});

// Bug／规则依据：旧原生包没有 discardSnapshot，取消时 clearSnapshot 因锁竞争失败；之后的读取
// 仍返回同一批字节，成功清空时必须把释放事实关联到原 capture，否则选择目的地永远 ACK_FAILED。
// 最小失败输入：无 discardSnapshot、首次 clear 抛错、之后 clear 成功。tier：unit。
it('releases an old-binary cancel once a later clear removes the exact bytes', () => {
  native.readSnapshot.mockReturnValue(cancelled);
  const raw = getSharedPayloads();
  const discardSnapshot = native.discardSnapshot;
  // Simulate an installed binary that predates the tombstone API.
  (native as { discardSnapshot?: unknown }).discardSnapshot = undefined;
  try {
    native.clearSnapshot.mockImplementationOnce(() => { throw new Error('App Group locked'); });
    native.clearSnapshot.mockReturnValue(true);
    expect(() => discardSharedPayloads(raw)).toThrow();
    expect(getSharedPayloads()).toEqual([]);
    expect(() => clearSharedPayloads(raw)).not.toThrow();
  } finally {
    native.discardSnapshot = discardSnapshot;
  }
});

// 同一失败输入下，若墓碑并未持久化、下一次读取仍返回原字节，取消必须保持可重试，
// 不能因为一次读取就被当成已释放。
it('keeps the interrupted cancel retryable when the fenced bytes reappear', () => {
  const bytes = cancelled;
  native.readSnapshot.mockReturnValueOnce(bytes).mockReturnValue(bytes);
  const raw = getSharedPayloads();
  native.discardSnapshot.mockImplementation(() => { throw new Error('App Group locked'); });
  native.clearSnapshot.mockImplementation(() => { throw new Error('App Group locked'); });
  expect(() => discardSharedPayloads(raw)).toThrow('App Group locked');
  native.clearSnapshot.mockReturnValue(false);
  expect(getSharedPayloads()).toEqual([]);
  expect(() => clearSharedPayloads(raw)).toThrow('INCOMING_SHARE_ACK_FAILED');
});
it('rejects acknowledgement or discard of a non-empty array with no captured native snapshot', () => {
  const uncaptured = [{ shareType: 'text' as const, value: 'not read from native' }];
  expect(() => clearSharedPayloads(uncaptured)).toThrow('INCOMING_SHARE_ACK_FAILED');
  expect(() => discardSharedPayloads(uncaptured)).toThrow('INCOMING_SHARE_ACK_FAILED');
  expect(native.clearSnapshot).not.toHaveBeenCalled();
  expect(native.discardSnapshot).not.toHaveBeenCalled();
});

// 测试价值：真实 clearSharedPayloads 的失败诊断；可观察结果是确认失败时诊断仍带原生异常类型与
// 错误码，但不含原生 message 里的路径或内容。依据：确认失败持续发生时，移动端调试日志需要保留
// 故障分类依据（mobile-development.md「iOS 入站分享的消费与取消」）。
// 缺口：既有用例只断言抛错，未覆盖诊断内容。最小失败输入：clear 与回读都抛带 name／code 的错。tier：unit。
it('keeps the sanitized native error kind and code in the acknowledgement failure diagnostic', () => {
  const records: string[] = [];
  setMobileDebugSink((level, scope, args) => { records.push(serializeMobileDebugRecord(level, scope, args)); });
  try {
    const bytes = '[{"type":"text","value":"lost"}]';
    native.readSnapshot.mockReturnValue(bytes);
    const raw = getSharedPayloads();
    native.clearSnapshot.mockImplementation(() => {
      throw Object.assign(new Error('App Group locked for /var/mobile/secret.txt'), { name: 'IncomingShareSlotError', code: 'EAGROUPBUSY' });
    });
    native.readSnapshot.mockImplementation(() => {
      throw Object.assign(new Error('read failed for file:///var/mobile/secret.txt'), { name: 'IncomingShareSlotReadError', code: 'EREADLOCKED' });
    });
    expect(() => clearSharedPayloads(raw)).toThrow('INCOMING_SHARE_ACK_FAILED');
    const log = records.join('');
    expect(log).toContain('IncomingShareSlotError');
    expect(log).toContain('EAGROUPBUSY');
    expect(log).toContain('IncomingShareSlotReadError');
    expect(log).toContain('EREADLOCKED');
    expect(log).not.toContain('secret.txt');
  } finally {
    setMobileDebugSink(undefined);
  }
});
