import { describe, it, expect, vi } from 'vitest';
import { createSharedTaskApi, sharedTaskHostPeer } from '@cindy/device-link';
import { executeSharedTaskAccountCommand, executeSharedTaskSettingsCommand } from '../sharedTaskAccountCore.js';
import { captureSharedTaskAgentCommand, executeSharedTaskHostCommand } from '../sharedTaskCommandsCore.js';

describe('shared task commands without a window', () => {
  const base = { sessionId: 'session', title: 'Test', hostDeviceId: 'desktop', revision: 1 };
  it('separates joined, owned and locally hosted shares before closing', async () => {
    const request = vi.fn(async () => ({ sharedTasks: [
      { ...base, sharedTaskId: 'mine', ownerAccountId: 'A' }, { ...base, sharedTaskId: 'theirs', ownerAccountId: 'B' },
    ] }));
    const api = createSharedTaskApi({ request, captureScope: () => ({ isCurrent: () => true }) });
    const deps = { hostedIds: () => ['mine'], closeHosted: vi.fn(async () => {}) };
    const run = (action: string) => executeSharedTaskAccountCommand({ action, all: true }, api, 'A', deps);
    expect(await run('list')).toEqual([{ ...base, sharedTaskId: 'theirs', ownerAccountId: 'B' }]);
    expect(await run('owned')).toEqual([{ ...base, sharedTaskId: 'mine', ownerAccountId: 'A', local: true }]);
    expect(await run('close')).toEqual({ closed: ['mine'], failed: [] });
    expect(deps.closeHosted.mock.calls).toEqual([['mine']]);
  });
  it('sends pending guest peers as ordinary fields only to the joined task poller', async () => {
    const peer = sharedTaskHostPeer('joined', 'remote');
    const theirs = { ...base, sharedTaskId: 'theirs', ownerAccountId: 'B' };
    const page = { sharedTasks: [{ ...base, sharedTaskId: 'mine', ownerAccountId: 'A' }, theirs],
      authorityIncomplete: true, unavailableSharedTaskIds: ['joined', 'unrelated'] };
    const request = vi.fn(async (): Promise<unknown> => ({ ...page, pendingGuestPeers: new Set([peer]) }));
    const api = createSharedTaskApi({ request, captureScope: () => ({ isCurrent: () => true }) });
    const poll = async () => JSON.parse(JSON.stringify(await executeSharedTaskAccountCommand(
      { action: 'list', includePendingGuests: true }, api, 'A')));
    await expect(poll()).resolves.toEqual({ sharedTasks: [theirs], pendingGuestPeers: [peer] });
    await expect(executeSharedTaskAccountCommand({ action: 'list' }, api, 'A')).resolves.toEqual([theirs]);
    request.mockResolvedValueOnce({ ...page, pendingGuestPeers: [peer] });
    await expect(poll()).resolves.toEqual({ sharedTasks: [theirs], pendingGuestPeers: [] });
    request.mockResolvedValueOnce({ ...page, authorityIncomplete: false, pendingGuestPeers: new Set([peer]) });
    await expect(poll()).resolves.toEqual({ sharedTasks: [theirs], pendingGuestPeers: [] });
  });
  it('validates settings and state inputs before calling their writers', async () => {
    const store = { readGuestDelegation: () => false, writeGuestDelegation: vi.fn() };
    await expect(executeSharedTaskSettingsCommand({ action: 'settings', guestDelegation: 'false' }, store)).rejects.toThrow();
    expect(store.writeGuestDelegation).not.toHaveBeenCalled();
    const ports = { available: () => false, host: () => { throw Error('offline'); } };
    expect(await executeSharedTaskHostCommand({ action: 'state', sessionId: 's' }, ports)).toEqual({ available: false, detail: null });
    await expect(executeSharedTaskHostCommand({ action: 'state', sessionId: '../s' }, ports)).rejects.toThrow();
  });
  it('rechecks the original caller after readiness', async () => {
    let current = true;
    const runScoped = vi.fn();
    const run = captureSharedTaskAgentCommand('s', () => { if (!current) throw Error('expired'); }, {
      ready: async () => { current = false; }, available: () => false, host: () => null, online: () => true, runScoped,
    });
    await expect(run({ action: 'state', sessionId: 's' })).rejects.toThrow('expired');
    expect(runScoped).not.toHaveBeenCalled();
  });
});
