import { beforeEach, describe, expect, it, vi } from 'vitest';

const storage = new Map<string, string>();
let deferredGet: { resolve: (value: string | null) => void } | null = null;

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn((key: string) => {
      if (deferredGet) {
        return new Promise<string | null>((resolve) => {
          deferredGet = { resolve };
        });
      }
      return Promise.resolve(storage.get(key) ?? null);
    }),
    setItem: vi.fn((key: string, value: string) => {
      storage.set(key, value);
      return Promise.resolve();
    }),
  },
}));

import {
  acknowledgeMobilePartnerTaskDone,
  getMobilePartnerTaskDoneAckMap,
  resetMobilePartnerTaskDoneAckForTests,
} from '../session/partnerTaskDoneAckStore';

describe('mobile partnerTaskDoneAckStore', () => {
  beforeEach(() => {
    storage.clear();
    deferredGet = null;
    resetMobilePartnerTaskDoneAckForTests();
    vi.clearAllMocks();
  });

  it('tracks monotonic task-domain watermarks and merges pre-hydration writes without clobbering persisted entries', async () => {
    const storageKey = 'cindy.partnerTaskDoneAck.v1.user-1';
    const existingKey = JSON.stringify(['dev-a', 'bot-old']);
    const newKey = JSON.stringify(['teammate', 'cindy']);
    storage.set(storageKey, JSON.stringify({ [existingKey]: 4_000 }));

    deferredGet = { resolve: () => undefined };
    expect(acknowledgeMobilePartnerTaskDone('user-1', newKey, 7_500)).toBe(true);
    expect(getMobilePartnerTaskDoneAckMap('user-1')[newKey]).toBe(7_500);
    expect(JSON.parse(storage.get(storageKey)!)).toEqual({ [existingKey]: 4_000 });

    deferredGet.resolve(storage.get(storageKey) ?? null);
    await vi.waitFor(() => {
      expect(getMobilePartnerTaskDoneAckMap('user-1')[existingKey]).toBe(4_000);
      expect(getMobilePartnerTaskDoneAckMap('user-1')[newKey]).toBe(7_500);
    });
    expect(JSON.parse(storage.get(storageKey)!)).toEqual({
      [existingKey]: 4_000,
      [newKey]: 7_500,
    });
  });

  it('isolates users and preserves remote clock-behind timestamps without clamping to Date.now()', () => {
    const key = JSON.stringify(['dev-1', 'bot-1']);
    expect(acknowledgeMobilePartnerTaskDone('user-a', key, 3_000)).toBe(true);
    expect(acknowledgeMobilePartnerTaskDone('user-a', key, 2_900)).toBe(false);
    expect(getMobilePartnerTaskDoneAckMap('user-a')[key]).toBe(3_000);
    expect(acknowledgeMobilePartnerTaskDone('user-a', key, 3_500)).toBe(true);
    expect(getMobilePartnerTaskDoneAckMap('user-a')[key]).toBe(3_500);
    expect(getMobilePartnerTaskDoneAckMap('user-b')[key]).toBeUndefined();
  });
});
