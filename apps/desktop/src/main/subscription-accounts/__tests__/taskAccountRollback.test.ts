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

import { hasConflictingSessionSubscriptionAccounts, resetTaskSubscriptionBinding } from '../taskAccount.js';
import { readAccountBinding } from '../store.js';
import { resolveSubscriptionPoolProvider } from '../placement.js';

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


describe('hasConflictingSessionSubscriptionAccounts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports task and native session pins that disagree after a restarted account switch', () => {
    vi.mocked(resolveSubscriptionPoolProvider).mockReturnValue({
      kind: 'openai', providerId: 'openai', apiKey: false, created: false, ownAccount: undefined,
    } as never);
    vi.mocked(readAccountBinding).mockImplementation((key: string) => {
      if (key === 'task:session') return { accountId: 'acct-b', providerId: 'openai' } as never;
      if (key === 'native:sdk-a') return { accountId: 'acct-a', providerId: 'openai' } as never;
      return undefined;
    });
    expect(hasConflictingSessionSubscriptionAccounts('session', 'openai', 'sdk-a')).toBe(true);
    expect(hasConflictingSessionSubscriptionAccounts('session', 'openai', null)).toBe(false);
  });

  it('accepts aligned task and native session pins', () => {
    vi.mocked(resolveSubscriptionPoolProvider).mockReturnValue({
      kind: 'openai', providerId: 'openai', apiKey: false, created: false, ownAccount: undefined,
    } as never);
    vi.mocked(readAccountBinding).mockReturnValue({ accountId: 'acct-a', providerId: 'openai' } as never);
    expect(hasConflictingSessionSubscriptionAccounts('session', 'openai', 'sdk-a')).toBe(false);
  });
});
