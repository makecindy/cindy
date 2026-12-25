import { beforeEach, describe, expect, it, vi } from 'vitest';
import { partnerTaskDoneAckKey } from '@cindy/maker-shared/teammate-status';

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

  it('merges pre-hydration completion acknowledgements without clobbering persisted entries', async () => {
    const storageKey = 'cindy.partnerTaskDoneAck.v2.user-1';
    const existingKey = JSON.stringify(['dev-a', 'bot-old']);
    const partner = JSON.stringify(['teammate', 'cindy']);
    const newKey = partnerTaskDoneAckKey(partner, 'slow:7500');
    vi.spyOn(Date, 'now').mockReturnValue(7_500);
    storage.set(storageKey, JSON.stringify({ [existingKey]: 4_000 }));

    deferredGet = { resolve: () => undefined };
    expect(acknowledgeMobilePartnerTaskDone('user-1', partner, ['slow:7500'])).toBe(true);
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
    vi.restoreAllMocks();
  });

  it('isolates users and acknowledges distinct completions regardless of producer timestamps', () => {
    const partner = JSON.stringify(['dev-1', 'bot-1']);
    expect(acknowledgeMobilePartnerTaskDone('user-a', partner, ['fast:3000'])).toBe(true);
    expect(acknowledgeMobilePartnerTaskDone('user-a', partner, ['fast:3000'])).toBe(false);
    expect(acknowledgeMobilePartnerTaskDone('user-a', partner, ['slow:500'])).toBe(true);
    expect(Object.keys(getMobilePartnerTaskDoneAckMap('user-a'))).toHaveLength(2);
    expect(getMobilePartnerTaskDoneAckMap('user-b')).toEqual({});
  });

  it('drops legacy conversation-seen timestamps during hydration while keeping acknowledged completions', async () => {
    const storageKey = 'cindy.partnerTaskDoneAck.v2.user-1';
    const partner = JSON.stringify(['mac', 'helper']);
    const doneKey = partnerTaskDoneAckKey(partner, JSON.stringify(['mac', 'old-task', 1_000]));
    const legacySeenKey = JSON.stringify(['conversation-seen', 'mac', 'helper']);
    storage.set(storageKey, JSON.stringify({
      [doneKey]: 4_000,
      [legacySeenKey]: 999_999,
    }));

    expect(acknowledgeMobilePartnerTaskDone('user-1', partner, [JSON.stringify(['mac', 'next-task', 2_000])])).toBe(true);
    await vi.waitFor(() => {
      expect(getMobilePartnerTaskDoneAckMap('user-1')[doneKey]).toBe(4_000);
    });
    expect(getMobilePartnerTaskDoneAckMap('user-1')[legacySeenKey]).toBeUndefined();
    const persisted = JSON.parse(storage.get(storageKey)!);
    expect(persisted[doneKey]).toBe(4_000);
    expect(persisted[legacySeenKey]).toBeUndefined();
  });
});
