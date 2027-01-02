import { describe, expect, it, vi } from 'vitest';
import type { SharedTaskApi, SharedTaskListItem } from '@cindy/device-link';
import { dispatchSharedTaskAccountCommand, executeSharedTaskAccountCommand, executeSharedTaskSettingsCommand, isSharedTaskSettingsCommand } from '../sharedTaskCommands.js';

function listItem(sharedTaskId: string, overrides: Partial<SharedTaskListItem> = {}): SharedTaskListItem {
  return {
    sharedTaskId, sessionId: 'session-' + sharedTaskId, ownerAccountId: 'owner',
    hostDeviceId: 'device-a', title: 'task ' + sharedTaskId, revision: 1, ...overrides,
  };
}

function api(items: SharedTaskListItem[], failing = new Set<string>()): SharedTaskApi {
  return {
    list: vi.fn(async () => items),
    close: vi.fn(async (sharedTaskId: string) => {
      if (failing.has(sharedTaskId)) throw new Error('server busy');
      return { sharedTaskId, status: 'closed' as const };
    }),
  } as unknown as SharedTaskApi;
}

describe('sharedTask account commands', () => {
  it('lists owned shares for the caller account and flags locally hosted ones', async () => {
    const list = [listItem('a'), listItem('b', { ownerAccountId: 'someone-else' }), listItem('c', { hostDeviceId: 'device-b' })];
    const result = await executeSharedTaskAccountCommand({ action: 'owned' }, api(list), 'owner', { hostedIds: () => ['a'] });
    expect(result).toEqual([
      { ...listItem('a'), local: true },
      { ...listItem('c', { hostDeviceId: 'device-b' }), local: false },
    ]);
  });

  it('returns no owned shares without an account', async () => {
    const listSpy = api([listItem('a')]);
    expect(await executeSharedTaskAccountCommand({ action: 'owned' }, listSpy, undefined)).toEqual([]);
    expect(listSpy.list).not.toHaveBeenCalled();
  });

  it('closes a locally hosted task through the host journal, not the raw api', async () => {
    const closeHosted = vi.fn(async () => undefined);
    const listSpy = api([listItem('a')]);
    const result = await executeSharedTaskAccountCommand({ action: 'close', sharedTaskId: 'a' }, listSpy, 'owner',
      { hostedIds: () => ['a'], closeHosted });
    expect(closeHosted).toHaveBeenCalledWith('a');
    expect(listSpy.close).not.toHaveBeenCalled();
    expect(result).toEqual({ closed: ['a'], failed: [] });
  });

  it('closes remote-hosted tasks directly and keeps failed items for retry', async () => {
    const closeHosted = vi.fn(async () => undefined);
    const listSpy = api([listItem('a'), listItem('b', { hostDeviceId: 'device-b' }), listItem('c', { hostDeviceId: 'device-b' })], new Set(['c']));
    const result = await executeSharedTaskAccountCommand({ action: 'close', all: true }, listSpy, 'owner',
      { hostedIds: () => ['a'], closeHosted });
    expect(closeHosted).toHaveBeenCalledTimes(1);
    expect(listSpy.close).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ closed: ['a', 'b'], failed: [{ sharedTaskId: 'c' }] });
  });

  it('marks unaccepted shares owned by the current device as local and routes their closure through closeHosted', async () => {
    const closeHosted = vi.fn(async () => undefined);
    const list = [
      listItem('unaccepted-local', { hostDeviceId: 'device-a' }),
      listItem('remote-share', { hostDeviceId: 'device-b' }),
    ];
    const listSpy = api(list);
    const owned = await executeSharedTaskAccountCommand({ action: 'owned' }, listSpy, 'owner', {
      hostedIds: () => [],
      currentDeviceId: () => 'device-a',
    });
    expect(owned).toEqual([
      { ...list[0], local: true },
      { ...list[1], local: false },
    ]);
    const singleClose = await executeSharedTaskAccountCommand(
      { action: 'close', sharedTaskId: 'unaccepted-local' },
      listSpy,
      'owner',
      { hostedIds: () => [], currentDeviceId: () => 'device-a', closeHosted },
    );
    expect(singleClose).toEqual({ closed: ['unaccepted-local'], failed: [] });
    expect(closeHosted).toHaveBeenCalledExactlyOnceWith('unaccepted-local');
    expect(listSpy.close).not.toHaveBeenCalled();
    closeHosted.mockClear();
    const allClose = await executeSharedTaskAccountCommand(
      { action: 'close', all: true },
      listSpy,
      'owner',
      { hostedIds: () => [], currentDeviceId: () => 'device-a', closeHosted },
    );
    expect(allClose).toEqual({ closed: ['unaccepted-local', 'remote-share'], failed: [] });
    expect(closeHosted).toHaveBeenCalledExactlyOnceWith('unaccepted-local');
    expect(listSpy.close).toHaveBeenCalledExactlyOnceWith('remote-share');
  });

  it('still rejects unknown account commands', async () => {
    await expect(executeSharedTaskAccountCommand({ action: 'nope' }, api([]), 'owner'))
      .rejects.toThrow('INVALID_PARAMS');
  });
});

describe('sharedTask settings command', () => {
  it('keeps the standby account path read-only without a window or an active writer', async () => {
    const inspect = vi.fn()
      .mockReturnValueOnce({ status: 'ready', value: { sharedTaskGuestDelegation: true } })
      .mockReturnValueOnce({ status: 'ready', value: {} })
      .mockReturnValueOnce({ status: 'unreadable' });
    const ports = {
      isStandby: () => true, inspect, run: vi.fn(),
      settings: { readGuestDelegation: vi.fn(), writeGuestDelegation: vi.fn() },
      waitForRelay: vi.fn(), available: vi.fn(), forgetList: vi.fn(), execute: vi.fn(),
    };
    const invoke = (raw: unknown) => dispatchSharedTaskAccountCommand(raw, ports);
    for (const command of [
      { action: 'settings', guestDelegation: false }, { action: 'settings', guestDelegation: null },
      { action: 'list', fresh: true }, { action: 'owned' }, { action: 'join' }, { action: 'retry' }, null,
    ]) {
      await expect(invoke(command)).rejects.toMatchObject({ code: 'DEVICE_LINK_STANDBY' });
    }
    expect(inspect).not.toHaveBeenCalled();
    const read = () => invoke({ action: 'settings' });
    await expect(read()).resolves.toEqual({ guestDelegation: true });
    await expect(read()).resolves.toEqual({ guestDelegation: false });
    await expect(read()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(inspect).toHaveBeenCalledTimes(3);
    expect(ports.run).not.toHaveBeenCalled();
    expect(ports.settings.readGuestDelegation).not.toHaveBeenCalled();
    expect(ports.settings.writeGuestDelegation).not.toHaveBeenCalled();
    expect(ports.waitForRelay).not.toHaveBeenCalled();
    expect(ports.forgetList).not.toHaveBeenCalled();
    expect(ports.execute).not.toHaveBeenCalled();
  });

  function store(initial = false) {
    let value = initial;
    return {
      readGuestDelegation: () => value,
      writeGuestDelegation: vi.fn(async (enabled: boolean) => { value = enabled; }),
    };
  }

  it('passes an early retry to the guest transport and reports none where it is not provided', async () => {
    const retryGuest = vi.fn(async () => true);
    const run = (raw: unknown, deps?: { retryGuest: typeof retryGuest }) =>
      executeSharedTaskAccountCommand(raw, {} as Parameters<typeof executeSharedTaskAccountCommand>[1], 'account', deps);
    await expect(run({ action: 'retry', sharedTaskId: 'share' }, { retryGuest })).resolves.toEqual({ retried: true });
    await expect(run({ action: 'retry' }, { retryGuest })).resolves.toEqual({ retried: true });
    expect(retryGuest.mock.calls).toEqual([['share'], [undefined]]);
    await expect(run({ action: 'retry', sharedTaskId: 7 }, { retryGuest })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(retryGuest).toHaveBeenCalledTimes(2);
    await expect(run({ action: 'retry' })).resolves.toEqual({ retried: false });
  });

  it('recognizes only the settings action', () => {
    expect(isSharedTaskSettingsCommand({ action: 'settings' })).toBe(true);
    expect(isSharedTaskSettingsCommand({ action: 'owned' })).toBe(false);
    expect(isSharedTaskSettingsCommand(null)).toBe(false);
  });

  it('keeps guest dispatch off by default and reads without writing', async () => {
    const settings = store();
    await expect(executeSharedTaskSettingsCommand({ action: 'settings' }, settings)).resolves.toEqual({ guestDelegation: false });
    expect(settings.writeGuestDelegation).not.toHaveBeenCalled();
  });

  it('turns guest dispatch on and off and returns the stored value', async () => {
    const settings = store();
    await expect(executeSharedTaskSettingsCommand({ action: 'settings', guestDelegation: true }, settings))
      .resolves.toEqual({ guestDelegation: true });
    await expect(executeSharedTaskSettingsCommand({ action: 'settings', guestDelegation: false }, settings))
      .resolves.toEqual({ guestDelegation: false });
    expect(settings.writeGuestDelegation.mock.calls).toEqual([[true], [false]]);
  });

  it('rejects a non-boolean value without writing', async () => {
    const settings = store();
    await expect(executeSharedTaskSettingsCommand({ action: 'settings', guestDelegation: 'yes' }, settings))
      .rejects.toThrow('INVALID_PARAMS');
    expect(settings.writeGuestDelegation).not.toHaveBeenCalled();
  });
});
