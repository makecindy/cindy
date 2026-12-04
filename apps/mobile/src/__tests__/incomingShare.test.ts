import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedSharePayload } from 'expo-sharing';
import { getMobileAuthOwner, invalidateMobileAuthOwnerForSwitch, isMobileAuthOwnerCurrent, setMobileAuthOwner, __testing as authOwnerTesting } from '@/auth/authOwnerGeneration';

import {
  __resetIncomingShareForTest,
  consumeIncomingShareBatch,
  currentIncomingShareBatch,
  discardIncomingShareBatch,
  expireStaleIncomingShare,
  incomingShareGroupDestination,

  leaveIncomingShareChooser,
  incomingShareBatchId,
  removeIncomingSharePayload,
  selectIncomingShareDestination,
  selectIncomingShareUploadCandidates,
  stageIncomingShareBatch,
  receiveIncomingShare,
  watchIncomingShareAccount,
} from '@/session/incomingShare';
import { forgetIncomingSharePresented, isIncomingShareExpired, markIncomingSharePresented } from '@/session/incomingSharePresented';

const storage = vi.hoisted(() => {
  const values = new Map<string, string>();
  return {
    values,
    getCalls: 0,
    blockGetAfter: 0,
    getGate: null as Promise<void> | null,
    blocked: false,
    setGate: null as Promise<void> | null,
    getItem: async (key: string) => {
      storage.getCalls += 1;
      if (storage.blockGetAfter && storage.getCalls > storage.blockGetAfter && storage.getGate) {
        storage.blocked = true;
        await storage.getGate;
      }
      return storage.values.get(key) ?? null;
    },
    setItem: async (key: string, value: string) => {
      const gate = storage.setGate;
      storage.setGate = null;
      if (gate) await gate;
      storage.values.set(key, value);
    },
  };
});
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: storage.getItem, setItem: storage.setItem },
}));

const convertToJpeg = vi.fn(async (uri: string) => `${uri}.jpg`);
const deleteAsync = vi.hoisted(() => vi.fn(async (_uri: string, _options: { idempotent: boolean }) => undefined));
vi.mock('expo-file-system/legacy', () => ({ deleteAsync }));

vi.mock('@/session/pastedImageAttachment', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/session/pastedImageAttachment')>();
  return {
    ...original,
    resolvePastedImageAsset: async (uri: string, index: number) => {
      const classified = original.classifyPastedImageUri(uri);
      if (classified.needsJpegConversion) {
        return {
          uri: await convertToJpeg(uri),
          fileName: `pasted-image-${index + 1}.jpg`,
          mimeType: 'image/jpeg',
        };
      }
      return original.resolvePastedImageAsset(uri, index);
    },
  };
});

function payload(
  patch: Partial<ResolvedSharePayload>,
): ResolvedSharePayload {
  return {
    value: 'file:///shared/report.pdf',
    shareType: 'file',
    mimeType: 'application/pdf',
    contentUri: 'file:///shared/report.pdf',
    contentType: 'file',
    contentMimeType: 'application/pdf',
    originalName: 'report.pdf',
    contentSize: 1024,
    ...patch,
  } as ResolvedSharePayload;
}

describe('incoming Share Extension payloads', () => {
  beforeEach(() => {
    __resetIncomingShareForTest();
    authOwnerTesting.reset();
    setMobileAuthOwner('account-a');
    deleteAsync.mockClear();
    convertToJpeg.mockClear();
    storage.values.clear();
    storage.getCalls = 0;
    storage.blockGetAfter = 0;
    storage.getGate = null;
    storage.blocked = false;
    storage.setGate = null;
  });

  it('leaves after native cancellation fails without losing files or the retryable batch', () => {
    const acknowledge = vi.fn().mockImplementationOnce(() => { throw new Error('storage unavailable'); });
    const batch = stageIncomingShareBatch([payload({})], acknowledge)!;
    const leave = vi.fn();
    leaveIncomingShareChooser(batch.id, leave);
    expect(leave).toHaveBeenCalledOnce();
    expect(deleteAsync).not.toHaveBeenCalled();
    expect(stageIncomingShareBatch([payload({})], vi.fn())).toBe(batch);
    expect(consumeIncomingShareBatch(batch.id)).toBe(true);
    expect(acknowledge).toHaveBeenCalledTimes(2);
  });

  // 测试价值：真实 mailbox 入口 receiveIncomingShare / expireStaleIncomingShare；
  // 可观察结果是原生 discard 调用、邮箱清空、过期只作用于已展示未领取的快照。
  // Bug／规则依据：展示过但未领取的文本/URL 快照会永久复活选择页。
  // 缺口：既有用例只覆盖取消；不覆盖展示记录。最小失败输入：展示记录超过 7 天。tier：unit。
  it('expires a share the user saw and never claimed after seven days', async () => {
    const week = 7 * 24 * 60 * 60 * 1000;
    const raw = [{ shareType: 'url' as const, value: 'https://share.example/chat-invite/stale' }];
    const native = { getSharedPayloads: () => raw, getSharedPayloadId: () => 'stale-share',
      clearSharedPayloads: vi.fn(), discardSharedPayloads: vi.fn() };
    receiveIncomingShare(native);
    await markIncomingSharePresented('stale-share', 1_000);
    await expireStaleIncomingShare(native, 1_000 + week);
    expect(native.discardSharedPayloads).toHaveBeenCalledExactlyOnceWith(raw);
    expect(currentIncomingShareBatch()).toBeNull();
  });

  it('keeps a presented share until the retention window ends', async () => {
    const week = 7 * 24 * 60 * 60 * 1000;
    const raw = [{ shareType: 'text' as const, value: 'pending note' }];
    const native = { getSharedPayloads: () => raw, getSharedPayloadId: () => 'fresh-share',
      clearSharedPayloads: vi.fn(), discardSharedPayloads: vi.fn() };
    receiveIncomingShare(native);
    await markIncomingSharePresented('fresh-share', 1_000);
    await expireStaleIncomingShare(native, 1_000 + week - 1);
    expect(native.discardSharedPayloads).not.toHaveBeenCalled();
    expect(currentIncomingShareBatch()?.id).toBe('fresh-share');
  });

  // A share arriving during sign-in has never been shown, so it must survive.
  it('never expires a snapshot that has not been presented yet', async () => {
    const week = 7 * 24 * 60 * 60 * 1000;
    const read = vi.fn(() => [{ shareType: 'text' as const, value: 'login pending' }]);
    const native = { getSharedPayloads: read, getSharedPayloadId: () => 'never-shown',
      clearSharedPayloads: vi.fn(), discardSharedPayloads: vi.fn() };
    await expireStaleIncomingShare(native, 10 * week);
    expect(read).not.toHaveBeenCalled();
    expect(native.discardSharedPayloads).not.toHaveBeenCalled();
  });

  it('does not expire a share a composer already claimed', async () => {
    const week = 7 * 24 * 60 * 60 * 1000;
    const raw = [{ shareType: 'text' as const, value: 'claimed note' }];
    const native = { getSharedPayloads: () => raw, getSharedPayloadId: () => 'claimed-share',
      clearSharedPayloads: vi.fn(), discardSharedPayloads: vi.fn() };
    receiveIncomingShare(native);
    selectIncomingShareDestination('claimed-share', 'task-a');
    await markIncomingSharePresented('claimed-share', 1_000);
    await expireStaleIncomingShare(native, 1_000 + week);
    expect(native.discardSharedPayloads).not.toHaveBeenCalled();
    expect(currentIncomingShareBatch()?.id).toBe('claimed-share');
  });

  // A legacy array has no native invocation ID: its batch ID is content-derived,
  // so a later share with the same URL would collide with the old presentation.
  it('never destructively expires a legacy snapshot without a native ID', async () => {
    const week = 7 * 24 * 60 * 60 * 1000;
    const raw = [{ shareType: 'url' as const, value: 'https://share.example/chat-invite/legacy' }];
    const native = { getSharedPayloads: () => raw, clearSharedPayloads: vi.fn(), discardSharedPayloads: vi.fn() };
    receiveIncomingShare(native);
    await markIncomingSharePresented(incomingShareBatchId(currentIncomingShareBatch()!.payloads), 1_000);
    await expireStaleIncomingShare(native, 1_000 + week);
    expect(native.discardSharedPayloads).not.toHaveBeenCalled();
    expect(currentIncomingShareBatch()).not.toBeNull();
  });

  // The presentation record read is asynchronous; a destination chosen during
  // that read must keep the share the user just chose.
  it('rechecks the chosen destination after the asynchronous expiry read', async () => {
    const week = 7 * 24 * 60 * 60 * 1000;
    const raw = [{ shareType: 'text' as const, value: 'stale but chosen' }];
    const native = { getSharedPayloads: () => raw, getSharedPayloadId: () => 'chosen-during-read',
      clearSharedPayloads: vi.fn(), discardSharedPayloads: vi.fn() };
    receiveIncomingShare(native);
    await markIncomingSharePresented('chosen-during-read', 1_000);
    let releaseRead!: () => void;
    storage.getCalls = 0;
    storage.blockGetAfter = 1;
    storage.getGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const expiring = expireStaleIncomingShare(native, 1_000 + week);
    for (let tick = 0; tick < 50 && !storage.blocked; tick += 1) await Promise.resolve();
    expect(storage.blocked).toBe(true);
    selectIncomingShareDestination('chosen-during-read', 'task-a');
    releaseRead();
    await expiring;
    expect(native.discardSharedPayloads).not.toHaveBeenCalled();
    expect(currentIncomingShareBatch()?.id).toBe('chosen-during-read');
  });

  // Concurrent marks/forgets used to overwrite each other's record with a stale
  // read, resurrecting an unclaimed share after a restart.
  it('serializes concurrent presentation-record updates', async () => {
    const week = 7 * 24 * 60 * 60 * 1000;
    await markIncomingSharePresented('forgotten', 1_000);
    let releaseWrite!: () => void;
    storage.setGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const forgetting = forgetIncomingSharePresented('forgotten');
    const marking = markIncomingSharePresented('kept', 2_000);
    await Promise.resolve();
    releaseWrite();
    await Promise.all([forgetting, marking]);
    expect(await isIncomingShareExpired('kept', 2_000 + week)).toBe(true);
    expect(await isIncomingShareExpired('forgotten', 2_000 + week)).toBe(false);
  });

  it('never interprets file-URL text as an upload or cleanup capability', async () => {
    const text = payload({ shareType: 'text', value: 'file:///private/document.txt', contentUri: 'file:///private/document.txt', contentType: 'text' });
    expect(selectIncomingShareUploadCandidates([text]).candidates).toEqual([]);
    const batch = stageIncomingShareBatch([text], vi.fn())!;
    expect(discardIncomingShareBatch(batch.id)).toBe(true);
    const clearSharedPayloads = vi.fn();
    const stop = watchIncomingShareAccount({ getSharedPayloads: () => [text], clearSharedPayloads });
    stageIncomingShareBatch([text], vi.fn());
    setMobileAuthOwner('account-b');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(deleteAsync).not.toHaveBeenCalled();
    stop();
  });

  it('converts non-sendable iOS image formats before entering the attachment uploader', async () => {
    const result = selectIncomingShareUploadCandidates([
      payload({
        value: 'file:///shared/IMG_0001.HEIC',
        shareType: 'image',
        mimeType: 'image/heic',
        contentUri: 'file:///shared/IMG_0001.HEIC',
        contentType: 'image',
        contentMimeType: 'image/heic',
        originalName: 'IMG_0001.HEIC',
      }),
    ]);

    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({
      kind: 'image',
      name: 'IMG_0001.HEIC',
      mimeType: 'image/heic',
    });
    await expect(result.candidates[0]!.resolve!()).resolves.toEqual({
      uri: 'file:///shared/IMG_0001.HEIC.jpg',
      name: 'IMG_0001.jpg',
      mimeType: 'image/jpeg',
      size: 0,
      skipPreprocess: true,
    });
    expect(convertToJpeg).toHaveBeenCalledWith('file:///shared/IMG_0001.HEIC');
  });

  it.each(['svg', 'psd', 'dng'])('preserves %s image exports as files instead of forcing a JPEG decoder', (extension) => {
    const input = payload({ shareType: 'image', contentType: 'image', originalName: `drawing.${extension}` });
    const result = selectIncomingShareUploadCandidates([input]);
    expect(result.candidates).toEqual([expect.objectContaining({ kind: 'file', name: `drawing.${extension}` })]);
    expect(result.candidates[0]!.resolve).toBeUndefined();
    expect(convertToJpeg).not.toHaveBeenCalled();
  });

  it('converts supported files and images into the existing attachment upload candidates', () => {
    const result = selectIncomingShareUploadCandidates([
      payload({}),
      payload({
        value: 'file:///shared/screenshot.png',
        shareType: 'image',
        mimeType: 'image/png',
        contentUri: 'file:///shared/screenshot.png',
        contentType: 'image',
        contentMimeType: 'image/png',
        originalName: 'screenshot.png',
        contentSize: 2048,
      }),
    ]);

    expect(result).toEqual({
      candidates: [
        {
          kind: 'file',
          uri: 'file:///shared/report.pdf',
          name: 'report.pdf',
          size: 1024,
          mimeType: 'application/pdf',
        },
        {
          kind: 'image',
          uri: 'file:///shared/screenshot.png',
          name: 'screenshot.png',
          size: 2048,
          mimeType: 'image/png',
        },
      ],
      rejectedUris: [],
    });
  });

  it('falls back to a decoded URI basename and accepts any attachment type', () => {
    const result = selectIncomingShareUploadCandidates([
      payload({
        contentUri: 'file:///shared/My%20Notes.md',
        originalName: null,
        contentSize: null,
        contentMimeType: null,
        mimeType: 'text/markdown',
      }),
      payload({
        value: 'file:///shared/archive.zip',
        contentUri: 'file:///shared/archive.zip',
        originalName: 'archive.zip',
      }),
    ]);

    expect(result.candidates).toEqual([{
      kind: 'file',
      uri: 'file:///shared/My%20Notes.md',
      name: 'My Notes.md',
      size: 0,
      mimeType: 'text/markdown',
    }, expect.objectContaining({
      kind: 'file',
      uri: 'file:///shared/archive.zip',
      name: 'archive.zip',
    })]);
    expect(result.rejectedUris).toEqual([]);
  });

  it('keeps a batch until the matching consumer acknowledges it exactly once', () => {
    const acknowledge = vi.fn();
    const shared = [payload({})];
    const first = stageIncomingShareBatch(shared, acknowledge);
    const duplicate = stageIncomingShareBatch(shared, vi.fn());

    expect(first?.id).toBe(incomingShareBatchId(shared));
    expect(duplicate).toBe(first);
    expect(consumeIncomingShareBatch('wrong-id')).toBe(false);
    expect(acknowledge).not.toHaveBeenCalled();
    expect(consumeIncomingShareBatch(first!.id)).toBe(true);
    expect(acknowledge).toHaveBeenCalledTimes(1);
    expect(consumeIncomingShareBatch(first!.id)).toBe(false);
  });

  // #7538: native can release its read lock before JS receives the result,
  // allowing the focused composer (or chooser cancellation) to finish first.
  it.each(['consume', 'cancel'] as const)('does not requeue a late native result after %s', async (action) => {
    const raw = [{ shareType: 'text' as const, value: 'shared content' }];
    let nativeId = action === 'consume' ? 'share-one' : undefined;
    const native = { getSharedPayloads: () => raw, getSharedPayloadId: () => nativeId, clearSharedPayloads: vi.fn() };
    const firstId = nativeId ?? incomingShareBatchId([payload({ ...raw[0]!, mimeType: undefined,
      contentUri: null, contentType: 'text', contentMimeType: null,
      originalName: raw[0]!.value, contentSize: null })]);
    receiveIncomingShare(native);
    let release!: (value: typeof raw) => void;
    const reading = receiveIncomingShare({ ...native,
      getSharedPayloadsAsync: () => new Promise<typeof raw>(resolve => { release = resolve; }),
    });
    if (action === 'consume') expect(selectIncomingShareDestination(firstId, 'task-a')).toBe(true);
    expect(action === 'consume' ? consumeIncomingShareBatch(firstId) : discardIncomingShareBatch(firstId)).toBe(true);
    const next = stageIncomingShareBatch([payload({ value: 'next share' })], vi.fn())!;
    release(raw); await reading;
    expect(consumeIncomingShareBatch(next.id)).toBe(true);
    expect(selectIncomingShareDestination(firstId, 'stale-target')).toBe(false);
    expect(native.clearSharedPayloads).toHaveBeenCalledTimes(1);
    // New invocations (including legacy content-derived IDs) remain eligible.
    nativeId = nativeId ? 'share-two' : undefined;
    receiveIncomingShare(native);
    expect(consumeIncomingShareBatch(nativeId ?? firstId)).toBe(true);
  });

  it('retains successive shares during login and does not clear the newer native slot', () => {
    setMobileAuthOwner(null);
    let raw = [{ value: 'file:///group/cindy-share-a/report.pdf', shareType: 'file' as const }];
    const native = { getSharedPayloads: () => raw, clearSharedPayloads: vi.fn((expected) => {
      if (expected === raw) raw = [];
    }) };
    receiveIncomingShare(native);
    const first = stageIncomingShareBatch([payload({
      value: raw[0]!.value, contentUri: raw[0]!.value, mimeType: undefined,
      contentMimeType: null, contentSize: null,
    })], vi.fn())!;
    raw = [{ value: 'file:///group/cindy-share-b/report.pdf', shareType: 'file' }];
    receiveIncomingShare(native);
    receiveIncomingShare(native);
    expect(consumeIncomingShareBatch(first.id)).toBe(false);
    setMobileAuthOwner('account-a');
    expect(consumeIncomingShareBatch(first.id)).toBe(true);
    expect(native.clearSharedPayloads).toHaveBeenCalledTimes(1);
    expect(consumeIncomingShareBatch(first.id)).toBe(false);
    const secondId = incomingShareBatchId([payload({
      value: raw[0]!.value, contentUri: raw[0]!.value, mimeType: undefined,
      contentMimeType: null, contentSize: null,
    })]);
    expect(consumeIncomingShareBatch(secondId)).toBe(true);
    expect(native.clearSharedPayloads).toHaveBeenCalledTimes(2);
  });

  it('retains the mailbox until durable acknowledgement succeeds', () => {
    const acknowledge = vi.fn().mockImplementationOnce(() => { throw new Error('storage unavailable'); });
    const batch = stageIncomingShareBatch([payload({})], acknowledge)!;
    expect(() => consumeIncomingShareBatch(batch.id)).toThrow('storage unavailable');
    expect(stageIncomingShareBatch([payload({})], vi.fn())).toBe(batch);
    expect(consumeIncomingShareBatch(batch.id)).toBe(true);
    expect(consumeIncomingShareBatch(batch.id)).toBe(false);
    expect(acknowledge).toHaveBeenCalledTimes(2);
  });

  it('never treats remote URLs as local upload/cleanup targets', () => {
    expect(selectIncomingShareUploadCandidates([payload({ contentUri: 'https://example.com/report.pdf' })]))
      .toEqual({ candidates: [], rejectedUris: [] });
  });

  it.each(['switch', 'logout', 'same-account-relogin', 'realm-switch'])('discards received shares on %s', async (transition) => {
    const acknowledge = vi.fn();
    const batch = stageIncomingShareBatch([payload({})], acknowledge)!;
    if (transition === 'switch') setMobileAuthOwner('account-b');
    else if (transition === 'realm-switch') setMobileAuthOwner('account-a', 'cn');
    else {
      setMobileAuthOwner(null);
      if (transition === 'same-account-relogin') setMobileAuthOwner('account-a');
    }
    expect(consumeIncomingShareBatch(batch.id)).toBe(false);
    expect(acknowledge).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(deleteAsync).toHaveBeenCalledWith('file:///shared/report.pdf', { idempotent: true }));
  });

  it('keeps shares across a same-account refresh, but not first-login then switch', () => {
    const batch = stageIncomingShareBatch([payload({})], vi.fn())!;
    setMobileAuthOwner('account-a');
    expect(consumeIncomingShareBatch(batch.id)).toBe(true);
    setMobileAuthOwner(null);
    const loggedOutBatch = stageIncomingShareBatch([payload({})], vi.fn())!;
    setMobileAuthOwner('account-a');
    setMobileAuthOwner('account-b');
    expect(consumeIncomingShareBatch(loggedOutBatch.id)).toBe(false);
  });

  it.each(['text', 'url'] as const)('fences uncleared %s from the next account until retry succeeds', (shareType) => {
    let raw = [{ value: shareType === 'text' ? 'account A private text' : 'https://private.example/a', shareType }];
    const native = {
      getSharedPayloads: () => raw.map(item => ({ ...item })),
      clearSharedPayloads: vi.fn((): void => { throw new Error('App Group unavailable'); }),
    };
    const stop = watchIncomingShareAccount(native);
    setMobileAuthOwner('account-b');
    // Foreground refresh must not relabel the surviving native snapshot as B.
    receiveIncomingShare(native);
    const next = stageIncomingShareBatch([payload({ value: 'file:///new.pdf', contentUri: 'file:///new.pdf' })], vi.fn())!;
    expect(consumeIncomingShareBatch(next.id)).toBe(true);
    native.clearSharedPayloads.mockImplementation(() => { raw = []; });
    receiveIncomingShare(native);
    // Once clearing has succeeded, a deliberate identical share belongs to B.
    raw = [{ value: shareType === 'text' ? 'account A private text' : 'https://private.example/a', shareType }];
    receiveIncomingShare(native);
    const id = incomingShareBatchId([payload({
      ...(shareType === 'text'
        ? { value: raw[0]!.value, shareType, contentUri: null, contentType: 'text', originalName: raw[0]!.value }
        : { value: raw[0]!.value, shareType, contentUri: raw[0]!.value, contentType: 'website', originalName: 'a' }),
      contentSize: null, contentMimeType: null, mimeType: undefined,
    })]);
    expect(consumeIncomingShareBatch(id)).toBe(true);
    stop();
  });

  it('persists an unknown-slot fence when the account transition cannot read native storage', () => {
    const native = {
      getSharedPayloads: vi.fn(() => { throw new Error('App Group unavailable'); }),
      clearSharedPayloads: vi.fn(),
      rejectUnreadableSharedPayloads: vi.fn(),
    };
    const stop = watchIncomingShareAccount(native);
    setMobileAuthOwner('account-b');
    expect(native.rejectUnreadableSharedPayloads).toHaveBeenCalledOnce();
    expect(native.clearSharedPayloads).not.toHaveBeenCalled();
    stop();
  });

  it('clears an unobserved native slot on switch and allows new shares for the new account', () => {
    let raw = [{ value: 'file:///shared/report.pdf', shareType: 'file' as const }];
    const native = { getSharedPayloads: () => raw, clearSharedPayloads: vi.fn(() => { raw = []; }) };
    const stop = watchIncomingShareAccount(native);
    setMobileAuthOwner('account-b');
    expect(raw).toEqual([]);
    raw = [{ value: 'file:///shared/new.pdf', shareType: 'file' }];
    receiveIncomingShare(native);
    const batch = stageIncomingShareBatch([payload({
      value: raw[0]!.value, contentUri: raw[0]!.value, originalName: 'new.pdf',
      contentSize: null, contentMimeType: null, mimeType: undefined,
    })], vi.fn())!;
    expect(batch.owner.accountId).toBe('account-b');
    expect(consumeIncomingShareBatch(batch.id)).toBe(true);
    expect(raw).toEqual([]);
    stop();
  });

  it('does not reassign native files when login and switch happen during module loading', () => {
    setMobileAuthOwner(null);
    const initialOwner = getMobileAuthOwner();
    setMobileAuthOwner('account-a');
    setMobileAuthOwner('account-b');
    const native = { getSharedPayloads: () => [], clearSharedPayloads: vi.fn() };
    const stop = watchIncomingShareAccount(native, initialOwner);
    expect(native.clearSharedPayloads).toHaveBeenCalledOnce();
    stop();
  });

  it.each(['rollback', 'commit', 'realm', 'logout', 'logout-relogin'])(
    'settles unclaimed JS and native shares after switch %s without weakening cancellation',
    async (outcome) => {
      const before = getMobileAuthOwner();
      let raw = [{ value: 'file:///shared/report.pdf', shareType: 'file' as const }];
      const native = { getSharedPayloads: () => raw, clearSharedPayloads: vi.fn(() => { raw = []; }) };
      const stop = watchIncomingShareAccount(native);
      const acknowledge = vi.fn();
      const batch = stageIncomingShareBatch([payload({})], acknowledge)!;
      invalidateMobileAuthOwnerForSwitch();
      expect(getMobileAuthOwner()).toMatchObject({ accountId: '', accountKey: '', switching: true });
      expect(isMobileAuthOwnerCurrent(before)).toBe(false);
      expect(consumeIncomingShareBatch(batch.id)).toBe(false);
      expect(acknowledge).not.toHaveBeenCalled();
      expect(native.clearSharedPayloads).not.toHaveBeenCalled();
      await Promise.resolve();
      expect(deleteAsync).not.toHaveBeenCalled();

      if (outcome === 'rollback') setMobileAuthOwner('account-a');
      else if (outcome === 'commit') setMobileAuthOwner('account-b');
      else if (outcome === 'realm') setMobileAuthOwner('account-a', 'cn');
      else {
        setMobileAuthOwner(null);
        if (outcome === 'logout-relogin') setMobileAuthOwner('account-a');
      }
      expect(getMobileAuthOwner().switching).toBeUndefined();
      // Restoring a share must not revalidate any old auth-scoped operation.
      expect(isMobileAuthOwnerCurrent(before)).toBe(false);
      if (outcome === 'rollback') {
        expect(native.clearSharedPayloads).not.toHaveBeenCalled();
        expect(acknowledge).not.toHaveBeenCalled();
        expect(consumeIncomingShareBatch(batch.id)).toBe(true);
        expect(consumeIncomingShareBatch(batch.id)).toBe(false);
        expect(acknowledge).toHaveBeenCalledOnce();
        expect(deleteAsync).not.toHaveBeenCalled();
      } else {
        expect(raw).toEqual([]);
        expect(consumeIncomingShareBatch(batch.id)).toBe(false);
        expect(acknowledge).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(deleteAsync).toHaveBeenCalled());
      }
      stop();
    },
  );

  it.each(['rollback', 'commit'])('leaves shares arriving during a switch in native storage until %s', (outcome) => {
    let raw = [{ value: 'file:///shared/report.pdf', shareType: 'file' as const }];
    const native = { getSharedPayloads: () => raw, clearSharedPayloads: vi.fn(() => { raw = []; }) };
    const stop = watchIncomingShareAccount(native);
    invalidateMobileAuthOwnerForSwitch();
    expect(stageIncomingShareBatch([payload({})], vi.fn())).toBeNull();
    receiveIncomingShare(native);
    expect(native.clearSharedPayloads).not.toHaveBeenCalled();
    setMobileAuthOwner(outcome === 'rollback' ? 'account-a' : 'account-b');
    if (outcome === 'rollback') {
      receiveIncomingShare(native);
      const batch = stageIncomingShareBatch([payload({})], vi.fn())!;
      expect(batch.owner.accountId).toBe('account-a');
      // receive uses raw metadata, so consume that batch first.
      const rawId = incomingShareBatchId([payload({ mimeType: undefined, contentMimeType: null, contentSize: null })]);
      expect(consumeIncomingShareBatch(rawId)).toBe(true);
    }
    expect(raw).toEqual([]);
    stop();
  });

  it.each(['account-a', 'account-b'])('fails closed when the native watcher first mounts mid-switch, settling to %s', (account) => {
    invalidateMobileAuthOwnerForSwitch();
    const initial = getMobileAuthOwner();
    const native = { getSharedPayloads: () => [], clearSharedPayloads: vi.fn() };
    const stop = watchIncomingShareAccount(native, initial);
    expect(native.clearSharedPayloads).not.toHaveBeenCalled();
    setMobileAuthOwner(account);
    expect(native.clearSharedPayloads).toHaveBeenCalledOnce();
    stop();
  });
});

// An async native result cannot cross an account boundary while its lock waits.
it('drops a late native result after the receiving account changes', async () => {
  authOwnerTesting.reset(); setMobileAuthOwner('account-a'); __resetIncomingShareForTest();
  let release!: (raw: Array<{ shareType: 'text'; value: string }>) => void;
  const raw = [{ shareType: 'text' as const, value: 'private account A content' }];
  const native = {
    getSharedPayloads: vi.fn(() => raw),
    getSharedPayloadsAsync: () => new Promise<typeof raw>(resolve => { release = resolve; }),
    clearSharedPayloads: vi.fn(),
  };
  const receiving = receiveIncomingShare(native);
  setMobileAuthOwner('account-b');
  release(raw); await receiving;
  const lateId = incomingShareBatchId([{ ...raw[0]!, contentUri: null, contentType: 'text',
    contentMimeType: null, originalName: raw[0]!.value, contentSize: null }]);
  expect(consumeIncomingShareBatch(lateId)).toBe(false);
  expect(native.getSharedPayloads).not.toHaveBeenCalled();
  expect(native.clearSharedPayloads).not.toHaveBeenCalled();
  __resetIncomingShareForTest();
});

it('keeps identical text from separate system shares separate from an already chosen target', () => {
  authOwnerTesting.reset(); setMobileAuthOwner('account-a'); __resetIncomingShareForTest();
  let id = 'share-one';
  const raw = [{ shareType: 'text' as const, value: 'same text' }];
  const native = { getSharedPayloads: () => raw, getSharedPayloadId: () => id, clearSharedPayloads: vi.fn() };
  receiveIncomingShare(native);
  expect(selectIncomingShareDestination('share-one', 'companion-a')).toBe(true);
  id = 'share-two'; receiveIncomingShare(native); receiveIncomingShare(native);
  expect(consumeIncomingShareBatch('share-one')).toBe(true);
  expect(selectIncomingShareDestination('share-two', 'task-b')).toBe(true);
  expect(consumeIncomingShareBatch('share-two')).toBe(true);
  expect(native.clearSharedPayloads).toHaveBeenCalledTimes(2);
  expect(consumeIncomingShareBatch('share-two')).toBe(false);
  __resetIncomingShareForTest();
});

// 入口/结果：真实 mailbox (stage/select/consume/discard)；依据：头条目卡在未消费目标或取消写回失败时曾永久锁死后续分享；
// 缺口：既有测试均顺序消费 pendingBatches[0]；最小反例：batch-1 选定未消费目标后，batch-2 仍须独立选目标并完成消费。
it('never deadlocks a newer share when an earlier batch stays unconsumed or fails cancellation', () => {
  authOwnerTesting.reset(); setMobileAuthOwner('account-a'); __resetIncomingShareForTest();
  const stuckAck = vi.fn().mockImplementationOnce(() => { throw new Error('storage busy'); });
  const freshAck = vi.fn();
  const stuck = stageIncomingShareBatch([payload({ value: 'file:///shared/old.pdf', contentUri: 'file:///shared/old.pdf' })], stuckAck, 'stuck-1')!;
  expect(selectIncomingShareDestination(stuck.id, 'full-task')).toBe(true);
  const fresh = stageIncomingShareBatch([payload({ value: 'file:///shared/new.pdf', contentUri: 'file:///shared/new.pdf' })], freshAck, 'fresh-2')!;
  expect(selectIncomingShareDestination(fresh.id, 'new')).toBe(true);
  expect(consumeIncomingShareBatch(fresh.id)).toBe(true);
  expect(freshAck).toHaveBeenCalledOnce();
  expect(stuckAck).not.toHaveBeenCalled();

  // Also verify failed cancellation on an earlier unassigned batch does not block a later share.
  const failedCancel = stageIncomingShareBatch([payload({ value: 'file:///shared/fail.pdf', contentUri: 'file:///shared/fail.pdf' })], stuckAck, 'fail-3')!;
  expect(() => discardIncomingShareBatch(failedCancel.id)).toThrow('storage busy');
  const thirdAck = vi.fn();
  const third = stageIncomingShareBatch([payload({ value: 'file:///shared/third.pdf', contentUri: 'file:///shared/third.pdf' })], thirdAck, 'third-4')!;
  expect(selectIncomingShareDestination(third.id, 'task-ok')).toBe(true);
  expect(consumeIncomingShareBatch(third.id)).toBe(true);
  expect(thirdAck).toHaveBeenCalledOnce();
  __resetIncomingShareForTest();
});

it('uses native tombstone discard when cancelling a received share, while normal consumption still clears directly', () => {
  authOwnerTesting.reset(); setMobileAuthOwner('account-a'); __resetIncomingShareForTest();
  let id = 'cancel-me';
  const raw = [{ shareType: 'url' as const, value: 'https://example.invalid/invite' }];
  const clearSharedPayloads = vi.fn();
  const discardSharedPayloads = vi.fn();
  const native = {
    getSharedPayloads: () => raw,
    getSharedPayloadId: () => id,
    clearSharedPayloads,
    discardSharedPayloads,
  };
  receiveIncomingShare(native);
  expect(discardIncomingShareBatch('cancel-me')).toBe(true);
  expect(discardSharedPayloads).toHaveBeenCalledExactlyOnceWith(raw);
  expect(clearSharedPayloads).not.toHaveBeenCalled();

  id = 'consume-me';
  receiveIncomingShare(native);
  expect(selectIncomingShareDestination('consume-me', 'new')).toBe(true);
  expect(selectIncomingShareDestination('consume-me', 'other')).toBe(false);
  expect(discardIncomingShareBatch('consume-me')).toBe(false);
  expect(discardSharedPayloads).toHaveBeenCalledTimes(1);
  expect(consumeIncomingShareBatch('consume-me')).toBe(true);
  expect(clearSharedPayloads).toHaveBeenCalledExactlyOnceWith(raw);
  expect(discardSharedPayloads).toHaveBeenCalledTimes(1);
  __resetIncomingShareForTest();
});

it('removes individual payloads from a multi-item batch and tombstones when the final item is removed', async () => {
  authOwnerTesting.reset(); setMobileAuthOwner('account-a'); __resetIncomingShareForTest();
  deleteAsync.mockClear();
  const acknowledge = vi.fn();
  const discard = vi.fn();
  const first = payload({ value: 'file:///shared/cindy-share-11111111-1111-1111-1111-111111111111/a.png', contentUri: 'file:///shared/cindy-share-11111111-1111-1111-1111-111111111111/a.png', shareType: 'image', contentType: 'image', originalName: 'a.png' });
  const second = payload({ value: 'file:///shared/cindy-share-22222222-2222-2222-2222-222222222222/b.png', contentUri: 'file:///shared/cindy-share-22222222-2222-2222-2222-222222222222/b.png', shareType: 'image', contentType: 'image', originalName: 'b.png' });
  stageIncomingShareBatch([first, second], acknowledge, 'multi-1', discard);

  expect(removeIncomingSharePayload('multi-1', 0)).toBe(true);
  expect(discard).not.toHaveBeenCalled();
  expect(acknowledge).not.toHaveBeenCalled();
  expect(currentIncomingShareBatch()?.payloads).toEqual([second]);
  await vi.waitFor(() => expect(deleteAsync).toHaveBeenCalledWith(
    'file:///shared/cindy-share-11111111-1111-1111-1111-111111111111',
    { idempotent: true },
  ));

  expect(removeIncomingSharePayload('multi-1', 0)).toBe(true);
  expect(discard).toHaveBeenCalledOnce();
  expect(currentIncomingShareBatch()).toBeNull();
  expect(incomingShareGroupDestination('mac-1', 'grp-9')).toBe(JSON.stringify(['mac-1', 'bot-group', 'grp-9']));
  __resetIncomingShareForTest();
});
