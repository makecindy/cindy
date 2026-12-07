import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';

import {
  GET_WINDOW_MAXIMIZED_STATE_CHANNEL,
  registerWindowMaximizedStateIpc,
  WINDOW_MAXIMIZED_CHANGE_CHANNEL,
  type MaximizedStateWindow,
} from '../windowMaximizedStateIpc';

/**
 * 测试价值
 * - 生产入口与可观察结果：调用 `registerWindowMaximizedStateIpc`，验证窗口最大化/还原、
 *   重载补发基线、未信任/已销毁窗口隔离，以及 `get-window-maximized-state` 按 sender
 *   返回对应窗口状态。
 * - Bug／规则依据：Windows 右上角最大化按钮最大化后图标不切换；Electron IPC 来源与出站
 *   授权边界（docs/dev-rules/electron-security-and-process-boundaries.md）。
 * - 现有覆盖缺口：此前 main 侧没有窗口最大化状态的查询与推送通道，无对应单测。
 * - 最小失败输入：窗口进入 maximize 后 renderer 侧未收到 `window-maximized-change(true)`，
 *   或未信任窗口收到状态推送 / 查询绕过授权校验。
 * - tier：unit（纯内存 fake window 与依赖注入，无真实 Electron / I/O）。
 */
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
    existing.emit('resized'); // same state, must deduplicate
    expect(existing.send).toHaveBeenCalledTimes(1);
    expect(existing.send).toHaveBeenLastCalledWith(WINDOW_MAXIMIZED_CHANGE_CHANNEL, true);

    existing.setMaximized(false);
    existing.emit('unmaximize');
    expect(existing.send).toHaveBeenCalledTimes(2);
    expect(existing.send).toHaveBeenLastCalledWith(WINDOW_MAXIMIZED_CHANGE_CHANNEL, false);

    // Window already maximized before its page finishes loading gets baseline on did-finish-load.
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

    // Once the window finishes loading its trusted renderer URL, did-finish-load emits.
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
