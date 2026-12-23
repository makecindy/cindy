import { beforeEach, expect, it, vi } from 'vitest';

const LEGACY_PREFIX = 'cindy.mobile.shared-task.clipboard-history.v1.';
const SWEPT_MARKER = 'cindy.mobile.shared-task.clipboard-history.swept.v1';

const storage = vi.hoisted(() => ({
  keys: [] as string[],
  values: new Map<string, string>(),
  getItem: vi.fn(async (key: string) => storage.values.get(key) ?? null),
  setItem: vi.fn(async (key: string, value: string) => { storage.values.set(key, value); }),
  getAllKeys: vi.fn(async () => storage.keys),
  multiRemove: vi.fn(async (_keys: string[]) => undefined),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: storage.getItem,
    setItem: storage.setItem,
    getAllKeys: storage.getAllKeys,
    multiRemove: storage.multiRemove,
  },
}));

import { removeLegacyClipboardInvitationHistory } from '@/device-link/legacyClipboardInvitationHistory';

beforeEach(() => {
  vi.clearAllMocks();
  storage.keys = [];
  storage.values.clear();
});

it('removes only the old per-account clipboard invitation digests', async () => {
  storage.keys = [
    'cindy.mobile.shared-task.clipboard-history.v1.["global","a"]',
    'cindy.mobile.shared-task.clipboard-history.v1.["cn","b"]',
    'cindy.mobile.other',
  ];
  await removeLegacyClipboardInvitationHistory();
  expect(storage.multiRemove).toHaveBeenCalledExactlyOnceWith(storage.keys.slice(0, 2));
});

it('skips removal when nothing is left and swallows storage failures', async () => {
  storage.setItem.mockRejectedValueOnce(new Error('storage unavailable'));
  await removeLegacyClipboardInvitationHistory();
  expect(storage.multiRemove).not.toHaveBeenCalled();
  storage.getAllKeys.mockRejectedValueOnce(new Error('storage unavailable'));
  await expect(removeLegacyClipboardInvitationHistory()).resolves.toBeUndefined();
});

it('scans the whole key space once per install and then only reads its marker', async () => {
  const legacy = [`${LEGACY_PREFIX}["cn","a"]`, `${LEGACY_PREFIX}["global","b"]`];
  storage.keys = [
    ...Array.from({ length: 2000 }, (_, index) => `cindy.mobile.reading-position.${index}`),
    ...legacy,
  ];
  expect(SWEPT_MARKER.startsWith(LEGACY_PREFIX)).toBe(false);
  await removeLegacyClipboardInvitationHistory();
  await removeLegacyClipboardInvitationHistory();
  expect(storage.getAllKeys).toHaveBeenCalledTimes(1);
  expect(storage.multiRemove).toHaveBeenCalledExactlyOnceWith(legacy);
  expect(storage.getItem).toHaveBeenCalledTimes(2);
  expect(storage.getItem).toHaveBeenLastCalledWith(SWEPT_MARKER);
  expect(storage.setItem).toHaveBeenCalledExactlyOnceWith(SWEPT_MARKER, '1');
});

it.each([
  ['getAllKeys', 1],
  ['multiRemove', 2],
] as const)('scans again on the next launch when %s fails', async (failed, removals) => {
  const legacy = [`${LEGACY_PREFIX}["cn","a"]`];
  storage.keys = legacy;
  storage[failed].mockRejectedValueOnce(new Error('storage unavailable'));
  await expect(removeLegacyClipboardInvitationHistory()).resolves.toBeUndefined();
  expect(storage.setItem).not.toHaveBeenCalled();
  await removeLegacyClipboardInvitationHistory();
  expect(storage.getAllKeys).toHaveBeenCalledTimes(2);
  expect(storage.multiRemove).toHaveBeenCalledTimes(removals);
  expect(storage.setItem).toHaveBeenCalledExactlyOnceWith(SWEPT_MARKER, '1');
});
