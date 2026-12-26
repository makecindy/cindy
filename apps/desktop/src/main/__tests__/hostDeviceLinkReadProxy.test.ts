import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import type { IpcMainInvokeEvent } from 'electron';
import { claimProxiedChannels } from '../host-delegation';
import { registerHostIpcProxies, type HostIpcProxy } from '../host-ipc-proxy';
import { findHostIpcEntry, HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';

const LIST_CHANNEL = 'device-link:list-devices';
const GET_STATE_CHANNEL = 'device-link:get-state';

describe('device-link read channels in host client mode', () => {
  it('routes list-devices and get-state to the Host proxy instead of a local handler', async () => {
    const entries = HOST_IPC_FAMILIES['device-link-reads'] ?? [];
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const ipcMain = {
      removeHandler(channel: string) { handlers.delete(channel); },
      removeAllListeners() {},
      handle(channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) { handlers.set(channel, fn); },
      on() {},
    };
    const listResult = { devices: [], accountDirectory: true };
    const stateResult = { linkStatus: 'online', remoteControlEnabled: true };
    const proxy = {
      invoke: vi.fn(async (entry: { channel: string }) =>
        entry.channel === LIST_CHANNEL ? listResult : stateResult),
      captureEvent: () => async () => undefined,
      invalidate: vi.fn(),
      retireDocument: vi.fn(),
      captureWindow: vi.fn(),
      captureShareGrantScope: () => undefined,
    } as unknown as HostIpcProxy;
    const admit = () => {};
    const routed = registerHostIpcProxies({
      entries, ipcMain, proxy, admit: {
        'trusted-app-renderer': admit,
        'trusted-main-shell-renderer': admit,
        'trusted-main-window-main-frame': admit,
      },
    });
    expect(routed).toEqual(expect.arrayContaining([LIST_CHANNEL, GET_STATE_CHANNEL]));

    claimProxiedChannels(ipcMain, () => {}, routed);
    const local = vi.fn();
    ipcMain.handle(LIST_CHANNEL, local);
    ipcMain.handle(GET_STATE_CHANNEL, local);

    const event = { sender: new EventEmitter() } as unknown as IpcMainInvokeEvent;
    await expect(handlers.get(LIST_CHANNEL)!(event)).resolves.toEqual(listResult);
    await expect(handlers.get(GET_STATE_CHANNEL)!(event)).resolves.toEqual(stateResult);
    expect(local).not.toHaveBeenCalled();
    expect(proxy.invoke).toHaveBeenCalledTimes(2);
    expect(vi.mocked(proxy.invoke).mock.calls[0]?.[0]).toBe(findHostIpcEntry(LIST_CHANNEL));
    expect(vi.mocked(proxy.invoke).mock.calls[1]?.[0]).toBe(findHostIpcEntry(GET_STATE_CHANNEL));
  });
});
