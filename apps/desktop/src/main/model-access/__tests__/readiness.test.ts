import { describe, expect, it, vi } from 'vitest';

vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: () => ({ canUseCindyGateway: false }),
}));
vi.mock('../../secrets/providerSecretStore.js', () => ({
  getProviderSecretStore: () => ({ get: () => undefined }),
}));

import { isModelAccessTransientlyUnavailable, noteModelAccessSyncState } from '../readiness.js';

describe('model-access readiness: 凭证暂时不可用', () => {
  it.each([
    ['syncing', true],
    ['failed', true],
    ['ok', false],
    ['idle', false],
    ['disabled', false],
    ['unsupported', false],
  ] as const)('同步状态 %s → 暂时不可用=%s', (state, transient) => {
    noteModelAccessSyncState(state);
    expect(isModelAccessTransientlyUnavailable()).toBe(transient);
  });
});
