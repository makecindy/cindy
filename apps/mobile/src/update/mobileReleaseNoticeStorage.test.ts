import { beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({
  map: new Map<string, string>(),
  getItem: vi.fn(async (key: string) => storage.map.get(key) ?? null),
  setItem: vi.fn(async (key: string, value: string) => {
    storage.map.set(key, value);
  }),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: storage.getItem,
    setItem: storage.setItem,
  },
}));

import {
  LAST_SEEN_MOBILE_NOTICE_KEY,
  PREVIEWED_MOBILE_NOTICE_KEY,
  readLastSeenNoticeVersion,
  readPreviewedNoticeVersion,
  resolveEffectiveSeenNoticeVersion,
  writeLastSeenNoticeVersion,
  writePreviewedNoticeVersion,
} from './mobileReleaseNoticeStorage';

beforeEach(() => {
  storage.map.clear();
  vi.clearAllMocks();
});

describe('mobileReleaseNoticeStorage', () => {
  it('reads and writes lastSeenNoticeVersion and rejects malformed versions', async () => {
    await expect(readLastSeenNoticeVersion()).resolves.toEqual({ ok: true, version: null });
    await expect(writeLastSeenNoticeVersion('not-a-ver')).resolves.toBe(false);
    await expect(writeLastSeenNoticeVersion('0.1.159')).resolves.toBe(true);
    expect(storage.map.get(LAST_SEEN_MOBILE_NOTICE_KEY)).toBe('0.1.159');
    await expect(readLastSeenNoticeVersion()).resolves.toEqual({ ok: true, version: '0.1.159' });
  });

  it('writes previewedNoticeVersion monotonically without regressing newer values', async () => {
    await expect(writePreviewedNoticeVersion('0.1.160')).resolves.toBe(true);
    expect(storage.map.get(PREVIEWED_MOBILE_NOTICE_KEY)).toBe('0.1.160');

    // Older or equal version must not overwrite a newer previewed version
    storage.setItem.mockClear();
    await expect(writePreviewedNoticeVersion('0.1.159')).resolves.toBe(true);
    await expect(writePreviewedNoticeVersion('0.1.160')).resolves.toBe(true);
    expect(storage.setItem).not.toHaveBeenCalled();
    await expect(readPreviewedNoticeVersion()).resolves.toEqual({ ok: true, version: '0.1.160' });

    // Newer version advances cleanly
    await expect(writePreviewedNoticeVersion('0.1.161')).resolves.toBe(true);
    expect(storage.map.get(PREVIEWED_MOBILE_NOTICE_KEY)).toBe('0.1.161');
  });

  it('serializes concurrent preview writes so an older call cannot regress a newer version', async () => {
    let releaseFirstRead!: () => void;
    const firstReadGate = new Promise<void>((resolve) => {
      releaseFirstRead = resolve;
    });
    storage.getItem.mockImplementationOnce(async (key: string) => {
      await firstReadGate;
      return storage.map.get(key) ?? null;
    });

    // Launch newer (0.1.161) and older (0.1.160) concurrently
    const pNewer = writePreviewedNoticeVersion('0.1.161');
    const pOlder = writePreviewedNoticeVersion('0.1.160');

    try {
      // Wait for first write to start reading; second write must remain queued behind it
      await vi.waitFor(() => expect(storage.getItem).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      expect(storage.getItem).toHaveBeenCalledTimes(1);
    } finally {
      releaseFirstRead();
    }

    await expect(Promise.all([pNewer, pOlder])).resolves.toEqual([true, true]);
    expect(storage.map.get(PREVIEWED_MOBILE_NOTICE_KEY)).toBe('0.1.161');
    expect(storage.setItem).toHaveBeenCalledTimes(1);
  });

  it('surfaces storage read errors distinctly instead of returning null', async () => {
    storage.getItem.mockRejectedValueOnce(new Error('disk error'));
    await expect(readPreviewedNoticeVersion()).resolves.toEqual({ ok: false });

    storage.getItem.mockRejectedValueOnce(new Error('disk error'));
    await expect(writePreviewedNoticeVersion('0.1.162')).resolves.toBe(false);
  });

  it('computes effective seen version as max(lastSeen, previewed)', () => {
    expect(resolveEffectiveSeenNoticeVersion('0.1.159', null)).toBe('0.1.159');
    expect(resolveEffectiveSeenNoticeVersion('0.1.159', '0.1.158')).toBe('0.1.159');
    expect(resolveEffectiveSeenNoticeVersion('0.1.159', '0.1.160')).toBe('0.1.160');
    expect(resolveEffectiveSeenNoticeVersion('0.1.159', 'invalid')).toBe('0.1.159');
  });
});
