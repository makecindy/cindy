import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SHARED_TASK_ACCOUNT_CHANNEL, SHARED_TASK_HOST_CHANNEL } from '@cindy/device-link';
import { bindSharedTaskCommands, registerSharedTaskIpc } from '../sharedTaskIpc.js';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, raw: unknown) => Promise<unknown>>(),
  context: null as null | { sharedTask?: object },
  trusted: vi.fn(),
  list: vi.fn(),
  close: vi.fn(),
  forget: vi.fn(),
  host: { activeSharedTaskIds: vi.fn(() => []), readState: vi.fn(), open: vi.fn(), close: vi.fn() },
  settings: {} as { sharedTaskGuestDelegation?: boolean },
  inspect: vi.fn(),
  writeSetting: vi.fn(),
  waitForRelay: vi.fn(async () => undefined),
}));
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, handler: (event: unknown, raw: unknown) => Promise<unknown>) => h.handlers.set(channel, handler) } }));
vi.mock('../../authManager.js', () => ({ getCurrentUserId: () => 'owner', getDeviceId: () => 'device-a' }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: h.trusted }));
vi.mock('../invoke-context.js', () => ({ getDeviceLinkInvokeContext: () => h.context }));
vi.mock('../sharedTaskRuntime.js', () => ({ requireSharedTaskHost: () => h.host }));
vi.mock('../sharedTaskApi.js', () => ({ sharedTaskApi: { list: h.list, close: h.close }, forgetSharedTaskList: h.forget }));
vi.mock('../settings-store.desktop.js', () => ({
  inspectDeviceLinkSettings: h.inspect,
  readDeviceLinkSettings: () => h.settings,
  writeDeviceLinkSetting: (key: 'sharedTaskGuestDelegation', value: boolean) => { h.writeSetting(key, value); h.settings = { ...h.settings, [key]: value }; },
}));

const invoke = (channel: string, command: unknown) => h.handlers.get(channel)!({}, command);
const commands = [
  [SHARED_TASK_HOST_CHANNEL, { action: 'state', sessionId: 'task' }],
  [SHARED_TASK_HOST_CHANNEL, { action: 'open', sessionId: 'task' }],
  [SHARED_TASK_ACCOUNT_CHANNEL, { action: 'owned' }],
  [SHARED_TASK_ACCOUNT_CHANNEL, { action: 'close', sharedTaskId: 'share' }],
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  bindSharedTaskCommands(work => work(), () => false);
  h.handlers.clear(); h.context = null; h.settings = {};
  h.list.mockResolvedValue([]);
});

describe('shared-task IPC availability', () => {
  it.each(commands)('returns a retryable disconnect for %s %j without side effects', async (channel, command) => {
    registerSharedTaskIpc(() => false, () => false, async () => undefined);
    await expect(invoke(channel, command)).rejects.toMatchObject({ code: 'DEVICE_LINK_NOT_CONNECTED' });
    expect(h.host.open).not.toHaveBeenCalled();
    expect(h.host.activeSharedTaskIds).not.toHaveBeenCalled();
    expect(h.list).not.toHaveBeenCalled();
    expect(h.close).not.toHaveBeenCalled();
  });

  it('keeps unsupported capability distinct when the relay is online', async () => {
    registerSharedTaskIpc(() => false, () => true, async () => undefined);
    await expect(invoke(SHARED_TASK_HOST_CHANNEL, { action: 'state', sessionId: 'task' }))
      .resolves.toEqual({ available: false, detail: null });
    for (const [channel, command] of commands.slice(1)) {
      await expect(invoke(channel, command)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    }
    expect(h.list).not.toHaveBeenCalled();
  });

  it('recovers after reconnection without re-registering handlers', async () => {
    let online = true;
    registerSharedTaskIpc(() => online, () => online, async () => undefined);
    const state = () => invoke(SHARED_TASK_HOST_CHANNEL, { action: 'state', sessionId: 'task' });
    await expect(state()).resolves.toEqual({ available: true, detail: null });
    online = false;
    await expect(state()).rejects.toMatchObject({ code: 'DEVICE_LINK_NOT_CONNECTED' });
    online = true;
    await expect(state()).resolves.toEqual({ available: true, detail: null });
    await expect(invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'owned' })).resolves.toEqual([]);
    expect(h.list).toHaveBeenCalledTimes(1);
  });

  it('drops the cached directory only for an event-driven fresh read', async () => {
    registerSharedTaskIpc(() => true, () => true, async () => undefined);
    await invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'list' });
    expect(h.forget).not.toHaveBeenCalled();
    await invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'list', fresh: true });
    expect(h.forget).toHaveBeenCalledOnce();
    expect(h.forget).toHaveBeenCalledWith('refresh');
    expect(h.list).toHaveBeenCalledTimes(2);
    expect(h.list).toHaveBeenNthCalledWith(1);
    expect(h.list).toHaveBeenNthCalledWith(2, 'list');
    await invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'owned', fresh: true });
    expect(h.list).toHaveBeenLastCalledWith('owned');
  });

  it('recognizes unaccepted current-device shares as local and closes them via host', async () => {
    registerSharedTaskIpc(() => true, () => true, async () => undefined);
    h.list.mockResolvedValue([
      { sharedTaskId: 'stuck-local', sessionId: 'sess-1', ownerAccountId: 'owner', hostDeviceId: 'device-a', title: 'Stuck', revision: 3 },
      { sharedTaskId: 'remote-other', sessionId: 'sess-2', ownerAccountId: 'owner', hostDeviceId: 'device-b', title: 'Other', revision: 1 },
    ]);
    await expect(invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'owned' })).resolves.toEqual([
      expect.objectContaining({ sharedTaskId: 'stuck-local', local: true }),
      expect.objectContaining({ sharedTaskId: 'remote-other', local: false }),
    ]);
    await expect(invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'close', sharedTaskId: 'stuck-local' }))
      .resolves.toEqual({ closed: ['stuck-local'], failed: [] });
    expect(h.host.close).toHaveBeenCalledExactlyOnceWith('stuck-local');
    expect(h.close).not.toHaveBeenCalled();
  });

  it('retains the guest and tunneled-account permission guards before availability', async () => {
    registerSharedTaskIpc(() => false, () => false, async () => undefined);
    h.context = { sharedTask: {} };
    for (const [channel, command] of commands) {
      await expect(invoke(channel, command)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    }
    h.context = {};
    await expect(invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'owned' }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
});

describe('shared-task guest delegation setting IPC', () => {
  it('reports the same standby code on the host channel as on the account channel', async () => {
    const run = vi.fn();
    bindSharedTaskCommands(async () => {
      run();
      throw Object.assign(new Error('SharedTask writer unavailable'), { code: 'PRECONDITION_FAILED' });
    }, () => true);
    registerSharedTaskIpc(() => true, () => true, h.waitForRelay);
    await expect(invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'owned' }))
      .rejects.toMatchObject({ code: 'DEVICE_LINK_STANDBY' });
    await expect(invoke(SHARED_TASK_HOST_CHANNEL, { action: 'state', sessionId: 'task' }))
      .rejects.toMatchObject({ code: 'DEVICE_LINK_STANDBY' });
    expect(run).not.toHaveBeenCalled();
    expect(h.waitForRelay).not.toHaveBeenCalled();
    expect(h.host.open).not.toHaveBeenCalled();
    expect(h.list).not.toHaveBeenCalled();
  });

  it('limits standby to inspecting the local saved setting without starting a writer or refreshing tasks', async () => {
    let standby = true;
    const run = vi.fn();
    bindSharedTaskCommands(async work => {
      run();
      if (standby) throw new Error('SharedTask writer unavailable');
      return work();
    }, () => standby);
    registerSharedTaskIpc(() => true, () => true, h.waitForRelay);
    h.inspect.mockReturnValueOnce({ status: 'ready', value: { sharedTaskGuestDelegation: true } })
      .mockReturnValueOnce({ status: 'ready', value: {} })
      .mockReturnValueOnce({ status: 'unreadable' });
    const read = () => invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'settings' });
    await expect(read()).resolves.toEqual({ guestDelegation: true });
    await expect(read()).resolves.toEqual({ guestDelegation: false });
    await expect(read()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    for (const command of [{ action: 'settings', guestDelegation: false }, { action: 'list', fresh: true }, { action: 'owned' }]) {
      await expect(invoke(SHARED_TASK_ACCOUNT_CHANNEL, command)).rejects.toMatchObject({ code: 'DEVICE_LINK_STANDBY' });
    }
    h.context = {};
    await expect(read()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    h.context = null;
    h.trusted.mockImplementationOnce(() => { throw new Error('not trusted'); });
    await expect(read()).rejects.toThrow('not trusted');
    expect(h.inspect).toHaveBeenCalledTimes(3);
    expect(run).not.toHaveBeenCalled();
    expect(h.waitForRelay).not.toHaveBeenCalled();
    expect(h.list).not.toHaveBeenCalled();
    expect(h.forget).not.toHaveBeenCalled();
    expect(h.writeSetting).not.toHaveBeenCalled();
    standby = false;
    await expect(invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'settings', guestDelegation: true })).resolves.toEqual({ guestDelegation: true });
    expect(run).toHaveBeenCalledTimes(1);
    expect(h.writeSetting).toHaveBeenCalledExactlyOnceWith('sharedTaskGuestDelegation', true);
  });

  it('reads and saves the owner setting on this computer even while the relay is offline', async () => {
    registerSharedTaskIpc(() => false, () => false, h.waitForRelay);
    await expect(invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'settings' })).resolves.toEqual({ guestDelegation: false });
    await expect(invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'settings', guestDelegation: true })).resolves.toEqual({ guestDelegation: true });
    await expect(invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'settings' })).resolves.toEqual({ guestDelegation: true });
    expect(h.writeSetting).toHaveBeenCalledExactlyOnceWith('sharedTaskGuestDelegation', true);
    expect(h.waitForRelay).not.toHaveBeenCalled();
    expect(h.trusted).toHaveBeenCalledTimes(3);
  });

  it('refuses guests and other devices of the account before reading or writing', async () => {
    registerSharedTaskIpc(() => true, () => true, h.waitForRelay);
    for (const context of [{ sharedTask: {} }, {}]) {
      h.context = context;
      await expect(invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'settings', guestDelegation: true })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      await expect(invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'settings' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    }
    expect(h.writeSetting).not.toHaveBeenCalled();
    expect(h.settings).toEqual({});
  });

  it('rejects a non-boolean value without saving', async () => {
    registerSharedTaskIpc(() => true, () => true, h.waitForRelay);
    await expect(invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'settings', guestDelegation: 'yes' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(h.writeSetting).not.toHaveBeenCalled();
  });
});

it('validates local callers before standby and leaves tunneled host requests with the writer', async () => {
  const writer = vi.fn();
  bindSharedTaskCommands(async work => { writer(); return work(); }, () => true);
  registerSharedTaskIpc(() => true, () => true, h.waitForRelay);
  const read = () => invoke(SHARED_TASK_HOST_CHANNEL, { action: 'state', sessionId: 'task' });
  h.trusted.mockImplementationOnce(() => { throw new Error('untrusted renderer'); });
  await expect(read()).rejects.toThrow('untrusted renderer');
  h.context = { sharedTask: {} };
  await expect(read()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(writer).not.toHaveBeenCalled();
  expect(h.waitForRelay).not.toHaveBeenCalled();
  h.context = {};
  await expect(read()).resolves.toEqual({ available: true, detail: null });
  expect(writer).toHaveBeenCalledTimes(1);
  expect(h.waitForRelay).toHaveBeenCalledTimes(1);
});

it.each(commands)('blocks a local %s %j that enters standby before the relay is ready', async (channel, command) => {
  let standby = false;
  bindSharedTaskCommands(work => work(), () => standby);
  registerSharedTaskIpc(() => true, () => true, async () => { standby = true; });
  await expect(invoke(channel, command)).rejects.toMatchObject({ code: 'DEVICE_LINK_STANDBY' });
  expect(h.host.open).not.toHaveBeenCalled();
  expect(h.host.readState).not.toHaveBeenCalled();
  expect(h.list).not.toHaveBeenCalled();
  expect(h.close).not.toHaveBeenCalled();
  expect(h.writeSetting).not.toHaveBeenCalled();
});

it('keeps a relay rejection when the local writer also goes into standby', async () => {
  let standby = false;
  const denied = Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' });
  bindSharedTaskCommands(work => work(), () => standby);
  registerSharedTaskIpc(() => true, () => true, async () => { standby = true; throw denied; });
  await expect(invoke(SHARED_TASK_HOST_CHANNEL, { action: 'state', sessionId: 'task' })).rejects.toBe(denied);
});

it('reads the saved guest delegation setting without calling the writer when neither owner nor standby', async () => {
  const run = vi.fn(async () => {
    throw Object.assign(new Error('SharedTask writer unavailable'), { code: 'PRECONDITION_FAILED' });
  });
  bindSharedTaskCommands(run, () => false, () => false);
  registerSharedTaskIpc(() => true, () => true, h.waitForRelay);
  h.inspect
    .mockReturnValueOnce({ status: 'ready', value: { sharedTaskGuestDelegation: true } })
    .mockReturnValueOnce({ status: 'ready', value: {} })
    .mockReturnValueOnce({ status: 'unreadable' });
  const read = () => invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'settings' });
  await expect(read()).resolves.toEqual({ guestDelegation: true });
  await expect(read()).resolves.toEqual({ guestDelegation: false });
  await expect(read()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(run).not.toHaveBeenCalled();
  await expect(invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'settings', guestDelegation: true }))
    .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await expect(invoke(SHARED_TASK_ACCOUNT_CHANNEL, { action: 'owned' }))
    .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(run).toHaveBeenCalledTimes(2);
  expect(h.writeSetting).not.toHaveBeenCalled();
});
