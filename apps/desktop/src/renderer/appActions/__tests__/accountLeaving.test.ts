// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAccountActions } from '@/contexts/accountActions';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { runAppAction } from '..';

const logout = vi.fn(async () => undefined);
const switchAccount = vi.fn(async () => undefined);
const authListAccounts = vi.fn();
const run = (id: string, args: unknown) => runAppAction({ id, args });
const accounts = [{ accountKey: 'a', displayName: 'A', email: 'a@x', kind: 'personal', orgName: null, isCurrent: true },
  { accountKey: 'b', displayName: 'B', email: 'b@x', kind: 'personal', orgName: null, isCurrent: false }];

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  setDataOwnerGeneration('account-a', 1);
  registerAccountActions({ mode: 'cloud', user: null, logout, switchAccount, listAccounts: async () => ({ accounts, mutationAllowed: true }) } as never);
  Object.assign(window, { electronAPI: { authListAccounts } });
  authListAccounts.mockResolvedValue({ hasSharedExecution: false });
});
afterEach(() => { vi.useRealTimers(); });

describe('leaving an account by request', () => {
  it('signs out the account it was asked about once the short delay has passed', async () => {
    await expect(run('account.sign-out', {})).resolves.toMatchObject({ ok: true, result: { status: 'starting' } });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(logout).toHaveBeenCalledOnce();
  });

  it('never signs out another account when the account changed while the shared use was being checked', async () => {
    authListAccounts.mockImplementation(async () => { setDataOwnerGeneration('account-b', 2); return { hasSharedExecution: false }; });
    await expect(run('account.sign-out', {})).resolves.toMatchObject({ ok: false, code: 'OWNER_CHANGED' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(logout).not.toHaveBeenCalled();
  });

  it('never switches again when the account changed while the list was loading', async () => {
    registerAccountActions({ mode: 'cloud', user: null, logout, switchAccount, listAccounts: async () => {
      setDataOwnerGeneration('account-b', 2); return { accounts, mutationAllowed: true };
    } } as never);
    await expect(run('account.switch', { accountKey: 'b' })).resolves.toMatchObject({ ok: false, code: 'OWNER_CHANGED' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(switchAccount).not.toHaveBeenCalled();
  });
});
