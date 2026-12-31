// @vitest-environment jsdom

import type { TFunction } from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { runAccountLeave } from '../accountLeaveNotice';

const local = vi.hoisted(() => ({ running: false, schedules: 0 }));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { getRunningSnapshot: () => new Map([['task', { isRunning: local.running }]]) },
}));
vi.mock('@/features/scheduler/lib/schedulerTransport', () => ({
  listSchedulesOnDevice: async () => Array.from({ length: local.schedules }, () => ({ status: 'active' })),
}));

const t = ((key: string) => key) as TFunction;
const action = { leaveAction: 'switch', accountKey: 'B' } as const;
const busy = new Error('[RUNNING_TURNS_CONFIRMATION_REQUIRED] busy');
const shared = { hasSharedExecution: true, sharedExecutionReceipt: 'one' };
const proof = { sharedExecutionConfirmed: true, sharedExecutionReceipt: 'one' };
const preview = vi.fn();
const confirm = vi.fn();
const commit = vi.fn();
const run = () => runAccountLeave({ action, t, confirm, commit });

beforeEach(() => {
  vi.stubGlobal('electronAPI', { authListAccounts: preview });
  setDataOwnerGeneration('D', 1);
  local.running = false;
  local.schedules = 0;
  preview.mockReset().mockResolvedValue(shared);
  confirm.mockReset().mockResolvedValue(true);
  commit.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { vi.unstubAllGlobals(); setDataOwnerGeneration(null, 0); });

describe('account leave warnings', () => {
  it('prompts for only real shared work and sends no local acknowledgement', async () => {
    expect(await run()).toBe(true);
    expect(preview).toHaveBeenCalledWith(action);
    expect(confirm.mock.calls[0]![0].description).toBe('sidebar.accountSwitcher.sharedExecution');
    expect(commit).toHaveBeenCalledWith(proof);
  });
  it('folds local, scheduled and shared impact into a single decision', async () => {
    local.running = true;
    local.schedules = 2;
    await run();
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0]![0].description).toContain('runningTaskWithSchedulesDescription');
    expect(confirm.mock.calls[0]![0].description).toContain('sharedExecution');
    expect(commit).toHaveBeenCalledWith({ ...proof, interruptConfirmed: true });
  });
  it('asks for late shared work after a local confirmation without authorizing it automatically', async () => {
    local.running = true;
    preview.mockResolvedValueOnce({});
    commit.mockRejectedValueOnce(busy);
    confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await run()).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(commit).toHaveBeenCalledExactlyOnceWith();
  });
  it('requires a new click on the replacement receipt when local work arrives late', async () => {
    preview.mockResolvedValueOnce(shared).mockResolvedValueOnce({ ...shared, sharedExecutionReceipt: 'two' });
    commit.mockRejectedValueOnce(busy);
    await run();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(commit).toHaveBeenNthCalledWith(1, proof);
    expect(commit).toHaveBeenNthCalledWith(2, { ...proof, sharedExecutionReceipt: 'two', interruptConfirmed: true });
  });
  it('leaves older replies and failed previews unconfirmed, and never retries indefinitely', async () => {
    preview.mockResolvedValueOnce({ accounts: [] }).mockRejectedValueOnce(new Error('offline')).mockResolvedValue({});
    commit.mockRejectedValue(busy);
    await expect(run()).rejects.toThrow(/RUNNING_TURNS/);
    expect(commit.mock.calls.length).toBeLessThanOrEqual(3);
    expect(confirm).toHaveBeenCalledOnce();
    expect(commit.mock.calls.every(([options]) => !options?.sharedExecutionConfirmed)).toBe(true);
  });
  it('does not send a late decision after switching away and back', async () => {
    confirm.mockImplementationOnce(async () => {
      setDataOwnerGeneration('B', 2);
      setDataOwnerGeneration('D', 3);
      return true;
    });
    expect(await run()).toBe(false);
    expect(commit).not.toHaveBeenCalled();
  });
  it('protects both fatal-screen logout and adding an account on cancellation', async () => {
    confirm.mockResolvedValue(false);
    for (const leaveAction of ['logout', 'add-account'] as const) {
      expect(await runAccountLeave({ action: { leaveAction }, confirm, t, commit, onlyIfShared: true })).toBe(false);
    }
    expect(commit).not.toHaveBeenCalled();
  });
  it.each([true, false])('warns about all three logout effects and leaves the account intact on cancel, fatal=%s', async onlyIfShared => {
    local.running = true;
    local.schedules = 2;
    confirm.mockResolvedValueOnce(false);
    await runAccountLeave({ action: { leaveAction: 'logout' }, t, confirm, commit, onlyIfShared });
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0]![0].description).toContain('logoutScheduleDescription');
    expect(confirm.mock.calls[0]![0].description).toContain('logoutLocalInterruption');
    expect(confirm.mock.calls[0]![0].description).toContain('sharedExecution');
    expect(commit).not.toHaveBeenCalled();
  });

  it.each([0, 2])('uses logout copy for local-only fallback with %i scheduled tasks', async schedules => {
    preview.mockResolvedValueOnce({});
    local.running = true;
    local.schedules = schedules;
    confirm.mockResolvedValueOnce(false);
    await runAccountLeave({ action: { leaveAction: 'logout' }, t, confirm, commit, onlyIfShared: true });
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: 'logic.confirm.logoutTitle',
      confirmText: 'logic.confirm.logoutConfirm',
      description: expect.stringContaining('logic.confirm.logoutLocalInterruption'),
    }));
    expect(commit).not.toHaveBeenCalled();
  });

  it('asks once more only for a new shared logout impact and never replays on cancellation', async () => {
    preview.mockResolvedValueOnce({});
    commit.mockRejectedValueOnce(busy);
    local.schedules = 1;
    await runAccountLeave({ action: { leaveAction: 'logout' }, t, confirm, commit });
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirm.mock.calls[1]![0].description).toContain('logoutScheduleDescription');
    expect(confirm.mock.calls[1]![0].description).toContain('sharedExecution');
    expect(commit).toHaveBeenLastCalledWith(proof);
  });
});
