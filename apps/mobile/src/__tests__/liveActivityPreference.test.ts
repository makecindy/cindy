import { beforeEach, expect, it, vi } from 'vitest';
import {
  getLiveActivityPreference,
  loadLiveActivityPreference,
  resetLiveActivityPreferenceForTests,
  saveLiveActivityPreference,
} from '@/widgets/liveActivityPreference';

const storage = vi.hoisted(() => ({ map: new Map<string, string>(), failRead: false, failWrite: false }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => {
      if (storage.failRead) throw new Error('read failed');
      return storage.map.get(key) ?? null;
    }),
    setItem: vi.fn(async (key: string, value: string) => {
      if (storage.failWrite) throw new Error('write failed');
      storage.map.set(key, value);
    }),
  },
}));

const KEY = 'cindy.mobile.live-activity.v1';

beforeEach(() => {
  storage.map.clear();
  storage.failRead = false;
  storage.failWrite = false;
  resetLiveActivityPreferenceForTests();
});

it('stays on for existing installs that never chose', async () => {
  expect(getLiveActivityPreference()).toEqual({ ready: false, enabled: true });
  await loadLiveActivityPreference();
  expect(getLiveActivityPreference()).toEqual({ ready: true, enabled: true });
});

it('restores a saved opt-out', async () => {
  storage.map.set(KEY, '0');
  await loadLiveActivityPreference();
  expect(getLiveActivityPreference()).toEqual({ ready: true, enabled: false });
});

it('stays unready after a failed read and retries on the next load', async () => {
  storage.map.set(KEY, '0');
  storage.failRead = true;
  await loadLiveActivityPreference();
  expect(getLiveActivityPreference().ready).toBe(false);
  storage.failRead = false;
  await loadLiveActivityPreference();
  expect(getLiveActivityPreference()).toEqual({ ready: true, enabled: false });
});

it('applies a change at once, persists it, and is not overwritten by an older read', async () => {
  storage.map.set(KEY, '1');
  const read = loadLiveActivityPreference();
  const write = saveLiveActivityPreference(false);
  expect(getLiveActivityPreference()).toEqual({ ready: true, enabled: false });
  await Promise.all([read, write]);
  expect(getLiveActivityPreference()).toEqual({ ready: true, enabled: false });
  expect(storage.map.get(KEY)).toBe('0');
});

it('keeps the choice for this run when it cannot be saved', async () => {
  storage.failWrite = true;
  await expect(saveLiveActivityPreference(false)).rejects.toThrow('write failed');
  expect(getLiveActivityPreference()).toEqual({ ready: true, enabled: false });
});
