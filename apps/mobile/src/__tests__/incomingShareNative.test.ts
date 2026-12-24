import { createHash } from 'node:crypto';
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
  addListener: vi.fn(),
}));
const storage = vi.hoisted(() => new Map<string, string>());
const onStorageWrite = vi.hoisted(() => vi.fn<(value: string) => void>());
const deletedUris = vi.hoisted(() => [] as string[]);
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => storage.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      storage.set(key, value);
      onStorageWrite(value);
    },
  },
}));
vi.mock('expo-file-system/legacy', () => ({
  deleteAsync: async (uri: string) => { deletedUris.push(uri); },
}));
const fs = vi.hoisted(() => {
  const listings = new Map<string, Array<{ uri: string; name: string }> | Error>();
  const ages = new Map<string, number | Error | undefined>();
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
    info() {
      const age = ages.get(this.uri);
      if (age instanceof Error) throw age;
      return { creationTime: age, modificationTime: age };
    }

  }
  return { Directory, listings, ages };
});
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => native }));
vi.mock('expo-file-system', () => ({ Directory: fs.Directory }));
import {
  getShareContainerUri,
  subscribeIncomingShareUpdates,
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
  fs.ages.clear();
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

const week = 7 * 24 * 60 * 60 * 1000;
const present = [{ shareType: 'file', value: uri, mimeType: undefined }];
const otherDirectory = new fs.Directory(`${root}/cindy-share-abcdefab-1234-1234-1234-123456789abc`);
const otherUri = `${otherDirectory.uri}/report.pdf`;
function shareCopies(...copies: Array<{ age?: number | Error; directory: { uri: string; name: string } }>) {
  fs.listings.set(root, copies.map((copy) => copy.directory));
  for (const copy of copies) {
    fs.listings.set(copy.directory.uri, [{ uri: `${copy.directory.uri}/report.pdf`, name: 'report.pdf' }]);
    fs.ages.set(copy.directory.uri, copy.age);
  }
}
function readSlot(slot: string) {
  native.readSnapshot.mockReturnValue(slot);
  return getSharedPayloads();
}
function fixedClock<T>(run: () => T): T {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(10 * week);
  try { return run(); } finally { clock.mockRestore(); }
}

it('drops a timestamp-less copy at the same seven-day boundary as the expiry sweep and clears the slot', () => {
  fixedClock(() => {
    shareCopies({ age: 9 * week, directory });
    expect(readSlot(snapshot)).toEqual([]);
    expect(native.clearSnapshot).toHaveBeenCalledExactlyOnceWith(snapshot);
    shareCopies({ age: 9 * week + 1, directory });
    expect(readSlot(snapshot)).toEqual(present);
    expect(native.clearSnapshot).toHaveBeenCalledOnce();
  });
});

it('stages nothing for a timestamp-less copy the expiry sweep would reclaim', async () => {
  shareCopies({ age: Date.now() - 8 * week, directory });
  native.readSnapshotAsync.mockImplementation(async () => snapshot);
  setMobileAuthOwner('account-a');
  __resetIncomingShareForTest();
  await receiveIncomingShare(await import('@/session/incomingShareNative'));
  expect(currentIncomingShareBatch()).toBeNull();
  expect(native.clearSnapshot).toHaveBeenCalledExactlyOnceWith(snapshot);
  __resetIncomingShareForTest();
});

it('keeps a timestamp-less copy whose share directory age is unknown or unreadable', () => {
  fixedClock(() => {
    for (const age of [undefined, 0, NaN, Infinity, new Error('protected')]) {
      shareCopies({ age, directory });
      expect(readSlot(snapshot)).toEqual(present);
    }
    expect(native.clearSnapshot).not.toHaveBeenCalled();
  });
});

it('does not consult the share directory age for a snapshot that carries its own timestamp', () => {
  const slot = JSON.stringify({
    version: 1, id: 'timed-share', createdAt: 10 * week, payloads: [{ type: 'file', value: uri }],
  });
  fixedClock(() => {
    shareCopies({ age: 1, directory });
    expect(readSlot(slot)).toEqual(present);
    expect(native.clearSnapshot).not.toHaveBeenCalled();
  });
});

it('keeps the fresh file of a timestamp-less batch when another copy has expired', () => {
  const mixed = JSON.stringify([{ type: 'file', value: uri }, { type: 'file', value: otherUri }]);
  fixedClock(() => {
    shareCopies({ age: 9 * week, directory }, { age: 10 * week, directory: otherDirectory });
    expect(readSlot(mixed)).toEqual([{ shareType: 'file', value: otherUri, mimeType: undefined }]);
  });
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
  expect(directory.list()).toEqual(entries);
  slot = snapshot;
  expect(restarted.getSharedPayloads()).toHaveLength(1);
});

it('preserves literal file-URL text without consulting or deleting the filesystem', () => {
  fs.listings.set(root, []);
  native.readSnapshot.mockReturnValue(JSON.stringify([{ type: 'text', value: uri }]));
  expect(getSharedPayloads()).toEqual([{ shareType: 'text', value: uri, mimeType: undefined }]);
  expect(native.clearSnapshot).not.toHaveBeenCalled();
});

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

it('persists unknown snapshot rejection without App Group reads', () => {
  native.readSnapshot.mockImplementation(() => { throw new Error('App Group I/O'); });
  rejectUnreadableSharedPayloads();
  expect(native.rejectUnreadableSnapshot).toHaveBeenCalledOnce();
  expect(native.readSnapshot).not.toHaveBeenCalled();
  native.rejectUnreadableSnapshot.mockImplementation(() => { throw new Error('rejection flush failed'); });
  expect(() => rejectUnreadableSharedPayloads()).toThrow('rejection flush failed');
});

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

it('returns only valid file:// share container URIs from the native module', () => {
  native.getShareContainerUri.mockReturnValueOnce('file:///data/user/0/com.xd.cindy/files/cindy-incoming-share');
  expect(getShareContainerUri()).toBe('file:///data/user/0/com.xd.cindy/files/cindy-incoming-share');
  native.getShareContainerUri.mockReturnValueOnce('https://example.invalid/not-local');
  expect(getShareContainerUri()).toBeNull();
  native.getShareContainerUri.mockImplementationOnce(() => { throw new Error('unavailable'); });
  expect(getShareContainerUri()).toBeNull();
});

it('subscribes to native incoming share update events and degrades cleanly when unsupported', () => {
  const remove = vi.fn();
  let captured: (() => void) | undefined;
  native.addListener.mockImplementationOnce((_name: string, listener: () => void) => {
    captured = listener;
    return { remove };
  });
  const onUpdate = vi.fn();
  const unsubscribe = subscribeIncomingShareUpdates(onUpdate);
  expect(native.addListener).toHaveBeenCalledWith('onIncomingShareUpdated', onUpdate);
  captured?.();
  expect(onUpdate).toHaveBeenCalledOnce();
  unsubscribe();
  expect(remove).toHaveBeenCalledOnce();

  native.addListener.mockImplementationOnce(() => { throw new Error('unsupported'); });
  expect(() => subscribeIncomingShareUpdates(onUpdate)()).not.toThrow();
});

it('rejects acknowledgement or discard of a non-empty array with no captured native snapshot', () => {
  const uncaptured = [{ shareType: 'text' as const, value: 'not read from native' }];
  expect(() => clearSharedPayloads(uncaptured)).toThrow('INCOMING_SHARE_ACK_FAILED');
  expect(() => discardSharedPayloads(uncaptured)).toThrow('INCOMING_SHARE_ACK_FAILED');
  expect(native.clearSnapshot).not.toHaveBeenCalled();
  expect(native.discardSnapshot).not.toHaveBeenCalled();
});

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

let cancellationAttempt = 0;
it.each([false, true])('does not replay a cancelled legacy share after a suppressed empty read (file: %s)', async (withFile) => {
  const adapter = await import('@/session/incomingShareNative');
  const value = `https://example.invalid/cancelled/${++cancellationAttempt}`;
  const raw = JSON.stringify([{ type: 'url', value }, ...(withFile ? [{ type: 'file', value: uri }] : [])]);
  native.readSnapshot.mockReturnValue(null);
  adapter.getSharedPayloads();
  if (withFile) {
    fs.listings.set(root, [directory]);
    fs.listings.set(directory.uri, [{ uri, name: 'report.pdf' }]);
  }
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
    const batch = currentIncomingShareBatch();
    expect(batch?.payloads.map((payload) => payload.value)).toEqual(withFile ? [value, uri] : [value]);
    const id = batch!.id;
    const ledgerKey = createHash('sha256').update(id).digest('hex');
    const cancellationPersisted = Promise.withResolvers<Array<[string, number]>>();
    onStorageWrite.mockImplementation((serialized) => {
      const { dismissedLegacy } = JSON.parse(serialized) as { dismissedLegacy: Array<[string, number]> };
      if (dismissedLegacy.some(([key]) => key === ledgerKey)) cancellationPersisted.resolve(dismissedLegacy);
    });
    expect(discardIncomingShareBatch(id)).toBe(true);
    expect(await cancellationPersisted.promise).toHaveLength(1);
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
    onStorageWrite.mockReset();
    __resetIncomingShareForTest();
    authOwnerTesting.reset();
  }
});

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

    slot = shareB;
    readThrows = true;
    setMobileAuthOwner('account-b');
    expect(tombstone).toBe('');

    resolveAsyncDiscard();
    await Promise.resolve();
    await Promise.resolve();
    expect(tombstone).toBe('');
    expect(slot).toBe(shareB);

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
