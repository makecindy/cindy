import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedSharePayload } from 'expo-sharing';
import { getMobileAuthOwner, invalidateMobileAuthOwnerForSwitch, isMobileAuthOwnerCurrent, setMobileAuthOwner, __testing as authOwnerTesting } from '@/auth/authOwnerGeneration';

import {
  __resetIncomingShareForTest,
  abandonIncomingShareBatch,
  consumeIncomingShareBatch,
  currentIncomingShareBatch,
  discardIncomingShareBatch,
  hydrateIncomingShareLedger,
  incomingShareGroupDestination,
  leaveIncomingShareChooser,
  incomingShareBatchId,
  prepareIncomingShareBatch,
  removeIncomingSharePayload,
  selectIncomingShareDestination,
  selectIncomingShareUploadCandidates,
  stageIncomingShareBatch,
  receiveIncomingShare,
  watchIncomingShareAccount,
} from '@/session/incomingShare';

const asyncStorageStore = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => asyncStorageStore.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { asyncStorageStore.set(key, value); }),
  },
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
  });

  it('leaves after native cancellation fails, durably suppressing the cancelled share and cleaning owned copies', async () => {
    asyncStorageStore.clear();
    const acknowledge = vi.fn().mockImplementationOnce(() => { throw new Error('storage unavailable'); });
    const batch = stageIncomingShareBatch([payload({})], acknowledge, 'share-cancel-fail', { hasNativeId: true })!;
    const leave = vi.fn();
    leaveIncomingShareChooser(batch.id, leave);
    expect(leave).toHaveBeenCalledOnce();
    expect(currentIncomingShareBatch()).toBeNull();
    expect(consumeIncomingShareBatch(batch.id)).toBe(false);
    expect(acknowledge).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(deleteAsync).toHaveBeenCalledOnce());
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

  // 入口/结果：watchIncomingShareAccount + receiveIncomingShare；
  // 依据：#15369 旧原生包账号切换/退出或覆盖清槽后，不复用旧快照的 legacyFirstSeenAt；
  // 缺口：原测试未覆盖跨账号清槽、失败重试清槽或被新分享覆盖后 31 分钟再次分享同文本；
  // 最小反例：account-a 接收旧快照后切到 account-b，31 分钟后再分享同文本被误判过期；tier: unit。
  it.each(['switch', 'logout and retry', 'replaced after failed clear'] as const)(
    'accepts identical legacy text after %s and old expiry',
    (transition) => {
      const share = { shareType: 'text' as const, value: 'legacy share across accounts' };
      const other = { shareType: 'text' as const, value: 'replacement share' };
      let raw = [share];
      let failClear = transition !== 'switch';
      const native = {
        getSharedPayloads: () => raw.map(item => ({ ...item })),
        clearSharedPayloads: vi.fn(() => {
          if (failClear) throw new Error('App Group unavailable');
          raw = [];
        }),
      };
      const stop = watchIncomingShareAccount(native);
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        receiveIncomingShare(native);
        expect(currentIncomingShareBatch()?.owner.accountId).toBe('account-a');

        if (transition === 'logout and retry') setMobileAuthOwner(null);
        setMobileAuthOwner('account-b');
        expect(currentIncomingShareBatch()).toBeNull();
        if (transition === 'logout and retry') {
          receiveIncomingShare(native);
          expect(currentIncomingShareBatch()).toBeNull();
          expect(raw).toEqual([share]);
          failClear = false;
          receiveIncomingShare(native);
          expect(currentIncomingShareBatch()).toBeNull();
          expect(raw).toEqual([]);
        } else if (transition === 'replaced after failed clear') {
          failClear = false;
          raw = [other];
          receiveIncomingShare(native);
          expect(currentIncomingShareBatch()?.payloads[0]?.value).toBe(other.value);
          expect(discardIncomingShareBatch(currentIncomingShareBatch()!.id)).toBe(true);
        } else {
          expect(raw).toEqual([]);
        }

        clock.mockReturnValue(now + 31 * 60 * 1000);
        raw = [share];
        receiveIncomingShare(native);
        expect(currentIncomingShareBatch()?.owner.accountId).toBe('account-b');
        expect(currentIncomingShareBatch()?.payloads[0]?.value).toBe(share.value);
      } finally {
        clock.mockRestore();
        stop();
      }
    },
  );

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

  // Also verify failed native cancellation on an earlier unassigned batch still removes it cleanly and never blocks a later share.
  const failedCancel = stageIncomingShareBatch([payload({ value: 'file:///shared/fail.pdf', contentUri: 'file:///shared/fail.pdf' })], stuckAck, 'fail-3')!;
  expect(discardIncomingShareBatch(failedCancel.id)).toBe(true);
  expect(consumeIncomingShareBatch(failedCancel.id)).toBe(false);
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

// 入口/结果：hydrateIncomingShareLedger / receiveIncomingShare / discardIncomingShareBatch / abandonIncomingShareBatch / prepareIncomingShareBatch；
// 依据：#15369 取消失败冷启反复弹窗、超 30 分钟过期未同步清除内存批次导致悬空文件、以及旧原生包内容 ID 隐私与复用；
// 缺口：原测试未覆盖跨冷启 JS 账本抑制、30 分钟过期同步清理内存批次、以及 composer 放弃与异步预清槽；
// 最小反例：native discard 抛错后重启 hydrate，同一 share 不再入队；滞留超过 30 分钟后内存批次同步移除；tier: unit。
it('persists durable dismissal ledger (hashed for legacy shares), expires stale in-memory batches, and separates abandon from chooser cancel', async () => {
  authOwnerTesting.reset(); setMobileAuthOwner('account-a'); __resetIncomingShareForTest();
  asyncStorageStore.clear(); deleteAsync.mockClear();

  // 1. Legacy binary: failed native clear records SHA-256 digest (never plaintext) and suppresses across restart until cleared.
  const secretText = 'private-legacy-share-secret';
  const rawLegacy = [{ shareType: 'text' as const, value: secretText }];
  let failClear = true;
  const legacyNative = {
    getSharedPayloads: () => rawLegacy,
    clearSharedPayloads: vi.fn(() => { if (failClear) throw new Error('EWOULDBLOCK'); }),
  };
  receiveIncomingShare(legacyNative);
  const legacyBatch = currentIncomingShareBatch()!;
  expect(discardIncomingShareBatch(legacyBatch.id)).toBe(true);
  await vi.waitFor(() => {
    const raw = [...asyncStorageStore.values()][0];
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!) as { dismissedLegacy: unknown[] };
    expect(parsed.dismissedLegacy).toHaveLength(1);
    expect(raw).not.toContain(secretText);
  });

  // Cold restart: re-hydrate ledger and verify same stuck legacy snapshot is suppressed; once clear succeeds, identical re-share works again.
  __resetIncomingShareForTest();
  await hydrateIncomingShareLedger();
  receiveIncomingShare(legacyNative);
  expect(currentIncomingShareBatch()).toBeNull();

  failClear = false;
  receiveIncomingShare(legacyNative);
  expect(currentIncomingShareBatch()).toBeNull();
  receiveIncomingShare(legacyNative);
  expect(currentIncomingShareBatch()?.payloads[0]?.value).toBe(secretText);
  __resetIncomingShareForTest();
  asyncStorageStore.clear();

  // 2. Native-ID snapshot expires after 30 minutes even when already staged in memory, removing the batch and files together.
  let snapshotCreatedAt = Date.now() - 29 * 60 * 1000;
  const discardFn = vi.fn();
  const rawFile = [{ shareType: 'file' as const, value: 'file:///shared/cindy-share-33333333-3333-3333-3333-333333333333/doc.pdf' }];
  const timedNative = {
    getSharedPayloads: () => rawFile,
    getSharedPayloadId: () => 'timed-share-1',
    getSharedPayloadCreatedAt: () => snapshotCreatedAt,
    clearSharedPayloads: vi.fn(),
    discardSharedPayloads: discardFn,
  };
  receiveIncomingShare(timedNative);
  expect(currentIncomingShareBatch()?.id).toBe('timed-share-1');
  snapshotCreatedAt = Date.now() - 31 * 60 * 1000;
  receiveIncomingShare(timedNative);
  expect(currentIncomingShareBatch()).toBeNull();
  expect(discardFn).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(deleteAsync).toHaveBeenCalledWith(
    'file:///shared/cindy-share-33333333-3333-3333-3333-333333333333',
    { idempotent: true },
  ));

  // 3. abandonIncomingShareBatch only discards assigned batches (never unassigned), and prepareIncomingShareBatch clears async off-thread.
  const ackSync = vi.fn(() => { throw new Error('EWOULDBLOCK'); });
  const ackAsync = vi.fn(async () => undefined);
  const discardAssigned = vi.fn();
  const b1 = stageIncomingShareBatch([payload({ value: 'https://example.invalid/a', shareType: 'url' })], ackSync, 'prep-1', {
    acknowledgeAsync: ackAsync,
    discard: discardAssigned,
    hasNativeId: true,
  })!;
  expect(abandonIncomingShareBatch(b1.id, b1.payloads)).toBe(false);
  expect(selectIncomingShareDestination(b1.id, 'task-1')).toBe(true);
  expect(discardIncomingShareBatch(b1.id)).toBe(false);
  await prepareIncomingShareBatch(currentIncomingShareBatch()!);
  expect(ackAsync).toHaveBeenCalledOnce();
  expect(consumeIncomingShareBatch(b1.id)).toBe(true);

  const b2 = stageIncomingShareBatch([payload({ value: 'https://example.invalid/b', shareType: 'url' })], vi.fn(), 'abandon-1', {
    discard: discardAssigned,
    hasNativeId: true,
  })!;
  expect(selectIncomingShareDestination(b2.id, 'task-2')).toBe(true);
  expect(abandonIncomingShareBatch(b2.id, b2.payloads)).toBe(true);
  expect(discardAssigned).toHaveBeenCalledOnce();
  expect(currentIncomingShareBatch()).toBeNull();
  __resetIncomingShareForTest();
});
