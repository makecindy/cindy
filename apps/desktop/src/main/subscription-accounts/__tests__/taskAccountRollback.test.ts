import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  replaceTask: vi.fn(),
  clearLegacy: vi.fn(),
}));

vi.mock('../store.js', () => ({
  deleteAccountBindings: vi.fn(),
  readAccountBinding: vi.fn(),
  readPool: vi.fn(),
  replaceTaskAccountBinding: h.replaceTask,
  writeAccountBindings: vi.fn(),
}));
vi.mock('../apiKeyMembers.js', () => ({
  apiKeyPoolMembers: vi.fn(() => []),
  clearLegacyApiKeyPoolBinding: h.clearLegacy,
  legacyApiKeyPoolBinding: vi.fn(),
}));
vi.mock('../placement.js', () => ({
  accountProviderId: vi.fn(),
  pinnedOwnAccount: vi.fn(),
  providerAccounts: vi.fn(() => []),
  resolveSubscriptionPoolProvider: vi.fn(),
}));

import { resetTaskSubscriptionBinding } from '../taskAccount.js';

describe('resetTaskSubscriptionBinding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports the rollback failure after legacy cleanup fails', async () => {
    const rollbackError = Object.assign(new Error('EACCES'), { code: 'EACCES' });
    h.replaceTask.mockResolvedValueOnce(async () => { throw rollbackError; });
    h.clearLegacy.mockRejectedValueOnce(new Error('cleanup failed'));
    const onRollbackError = vi.fn();
    await expect(resetTaskSubscriptionBinding(
      'session',
      { providerId: 'openai', accountId: 'default' },
      vi.fn(),
      onRollbackError,
    )).rejects.toThrow('cleanup failed');
    expect(onRollbackError).toHaveBeenCalledWith(rollbackError);
  });
});
