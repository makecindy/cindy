import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';

import {
  GET_WINDOW_MAXIMIZED_STATE_CHANNEL,
  registerWindowMaximizedStateIpc,
  WINDOW_MAXIMIZED_CHANGE_CHANNEL,
  type MaximizedStateWindow,
} from '../windowMaximizedStateIpc';

function createFakeWindow(initialMaximized = false) {
  let maximized = initialMaximized;
  let destroyed = false;
  let wcDestroyed = false;
  const winListeners = new Map<string, Array<() => void>>();
  const wcListeners = new Map<string, Array<() => void>>();
  const send = vi.fn();

  const win: MaximizedStateWindow = {
    isDestroyed: () => destroyed,
    isMaximized: () => maximized,
    on: (event, listener) => {
      const list = winListeners.get(event) ?? [];
      list.push(listener);
      winListeners.set(event, list);
    },
    webContents: {
      isDestroyed: () => wcDestroyed,
      on: (event, listener) => {
        const list = wcListeners.get(event) ?? [];
        list.push(listener);
        wcListeners.set(event, list);
      },
      send,
    },
  };

  return {
    win,
    send,
    setMaximized(next: boolean) {
      maximized = next;
    },
    setDestroyed(next: boolean) {
      destroyed = next;
    },
    setWebContentsDestroyed(next: boolean) {
      wcDestroyed = next;
    },
    emit(event: string) {
      for (const listener of winListeners.get(event) ?? []) listener();
    },
    emitWebContents(event: string) {
      for (const listener of wcListeners.get(event) ?? []) listener();
    },
  };
}

describe('registerWindowMaximizedStateIpc', () => {
  it('pushes deduplicated maximize/unmaximize transitions and re-emits baseline on did-finish-load', () => {
    const existing = createFakeWindow(false);
    const createdLater = createFakeWindow(true);
    let onCreated: ((win: MaximizedStateWindow) => void) | undefined;

    registerWindowMaximizedStateIpc({
      getAllWindows: () => [existing.win],
      onBrowserWindowCreated: (listener) => {
        onCreated = listener;
      },
      fromWebContents: () => null,
      handleIpc: () => {},
      assertTrustedEvent: () => {},
      isTrustedWindow: () => true,
    });

    existing.setMaximized(true);
    existing.emit('maximize');
    existing.emit('resized');
    expect(existing.send).toHaveBeenCalledTimes(1);
    expect(existing.send).toHaveBeenLastCalledWith(WINDOW_MAXIMIZED_CHANGE_CHANNEL, true);

    existing.setMaximized(false);
    existing.emit('unmaximize');
    expect(existing.send).toHaveBeenCalledTimes(2);
    expect(existing.send).toHaveBeenLastCalledWith(WINDOW_MAXIMIZED_CHANGE_CHANNEL, false);

    onCreated?.(createdLater.win);
    createdLater.emitWebContents('did-finish-load');
    expect(createdLater.send).toHaveBeenCalledTimes(1);
    expect(createdLater.send).toHaveBeenLastCalledWith(WINDOW_MAXIMIZED_CHANGE_CHANNEL, true);
  });

  it('never pushes to untrusted or destroyed windows, and re-checks trust on later events', () => {
    const target = createFakeWindow(true);
    let trusted = false;

    registerWindowMaximizedStateIpc({
      getAllWindows: () => [target.win],
      onBrowserWindowCreated: () => {},
      fromWebContents: () => null,
      handleIpc: () => {},
      assertTrustedEvent: () => {},
      isTrustedWindow: () => trusted,
    });

    target.emit('maximize');
    expect(target.send).not.toHaveBeenCalled();

    trusted = true;
    target.emitWebContents('did-finish-load');
    expect(target.send).toHaveBeenCalledExactlyOnceWith(WINDOW_MAXIMIZED_CHANGE_CHANNEL, true);

    target.setMaximized(false);
    target.setDestroyed(true);
    target.emit('unmaximize');
    expect(target.send).toHaveBeenCalledTimes(1);

    target.setDestroyed(false);
    target.setWebContentsDestroyed(true);
    target.emit('unmaximize');
    expect(target.send).toHaveBeenCalledTimes(1);
  });

  it('handles get-window-maximized-state per sender and enforces trusted renderer assertion', () => {
    const mainWin = createFakeWindow(true);
    const secondaryWin = createFakeWindow(false);
    const handlers = new Map<string, (event: IpcMainInvokeEvent) => boolean>();
    const senderMap = new Map<unknown, MaximizedStateWindow>();
    const mainSender = { id: 1 } as unknown as IpcMainInvokeEvent['sender'];
    const secondarySender = { id: 2 } as unknown as IpcMainInvokeEvent['sender'];
    const untrustedSender = { id: 3 } as unknown as IpcMainInvokeEvent['sender'];
    senderMap.set(mainSender, mainWin.win);
    senderMap.set(secondarySender, secondaryWin.win);

    registerWindowMaximizedStateIpc({
      getAllWindows: () => [],
      onBrowserWindowCreated: () => {},
      fromWebContents: (sender) => senderMap.get(sender) ?? null,
      handleIpc: (channel, handler) => {
        handlers.set(channel, handler);
      },
      assertTrustedEvent: (event) => {
        if (event.sender === untrustedSender) throw new Error('PERMISSION_DENIED');
      },
      isTrustedWindow: () => true,
    });

    const query = handlers.get(GET_WINDOW_MAXIMIZED_STATE_CHANNEL);
    expect(query).toBeTypeOf('function');
    expect(query!({ sender: mainSender } as IpcMainInvokeEvent)).toBe(true);
    expect(query!({ sender: secondarySender } as IpcMainInvokeEvent)).toBe(false);
    expect(() => query!({ sender: untrustedSender } as IpcMainInvokeEvent)).toThrow(
      'PERMISSION_DENIED',
    );

    mainWin.setDestroyed(true);
    expect(query!({ sender: mainSender } as IpcMainInvokeEvent)).toBe(false);
  });
});
