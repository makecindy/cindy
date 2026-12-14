import { beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({ getItem: vi.fn() }));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: storage,
}));

describe('readPrivacyConsentPermission', () => {
  beforeEach(() => {
    storage.getItem.mockReset();
  });

  it.each([
    ['{}', 'unknown'],
    ['{"consent":null}', 'unknown'],
    ['{"consent":"true"}', 'unknown'],
    ['{"enabled":false}', 'unknown'],
    ['{"consent":true}', 'allowed'],
    ['{"consent":false}', 'denied'],
  ] as const)('maps %s to %s without treating malformed values as denial', async (raw, expected) => {
    storage.getItem.mockResolvedValue(raw);
    const { readPrivacyConsentPermission } = await import('./analyticsConsentStore');
    await expect(readPrivacyConsentPermission()).resolves.toBe(expected);
  });
});
