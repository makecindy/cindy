/**
 * 测试价值
 * - 生产入口与可观察结果：ghostPageLifecycleBridge 的 createPluginPageLifecycleApi；
 *   可观察的是插件页面经 window.cindyUI.onPanelLifecycle 订阅 will-detach，并经 ack()/notifyDetachReady
 *   向宿主发回绑定当次 requestId 的 detach-ready，畸形消息与监听抛错不破坏协议与兄弟监听。
 * - Bug / 规则依据：makecindy/cindy#14945（页面侧需真实可用订阅与单次通知回执接口）。
 * - 现有覆盖缺口：新增插件页面 preload 生命周期桥，此前 ghostPagePreload 仅暴露选模桥。
 * - 最小失败输入：向 ipc 注入有效/畸形 panel-lifecycle 事件，及重复调用 ack() / 抛错监听。
 * - tier：unit（纯 node，mock ipcRenderer）。
 */

import { describe, expect, it, vi } from 'vitest';
import {
  GHOST_PANEL_DETACH_DEADLINE_MS,
  GHOST_PANEL_DETACH_READY_CHANNEL,
  GHOST_PANEL_LIFECYCLE_CHANNEL,
} from '@cindy/plugin-protocol';

import {
  createPluginPageLifecycleApi,
  type GhostPageLifecycleIpc,
} from '../ghostPageLifecycleBridge';
import { exposeGhostPageUi } from '../ghostPagePreload';

function makeMockIpc() {
  const handlers = new Map<string, Array<(_event: unknown, ...args: unknown[]) => void>>();
  const sendToHost = vi.fn();
  const on = vi.fn((channel: string, listener: (_event: unknown, ...args: unknown[]) => void) => {
    const list = handlers.get(channel) ?? [];
    list.push(listener);
    handlers.set(channel, list);
  });
  const ipc: GhostPageLifecycleIpc = { on, sendToHost };
  const emit = (channel: string, ...args: unknown[]) => {
    for (const listener of handlers.get(channel) ?? []) {
      listener({}, ...args);
    }
  };
  return { ipc, on, sendToHost, emit };
}

describe('createPluginPageLifecycleApi', () => {
  it('subscribes lazily, delivers valid will-detach, and sends idempotent detach-ready via ack()', () => {
    const { ipc, on, sendToHost, emit } = makeMockIpc();
    const api = createPluginPageLifecycleApi(ipc);

    // 未订阅前不注册 ipc 监听，旧插件页面零开销。
    expect(on).not.toHaveBeenCalled();

    const received: unknown[] = [];
    const unsubscribe = api.onPanelLifecycle((message, ack) => {
      received.push(message);
      ack();
      ack();
    });

    expect(on).toHaveBeenCalledTimes(1);
    expect(on).toHaveBeenCalledWith(GHOST_PANEL_LIFECYCLE_CHANNEL, expect.any(Function));

    const payload = {
      type: GHOST_PANEL_LIFECYCLE_CHANNEL,
      phase: 'will-detach',
      reason: 'move',
      deadlineMs: GHOST_PANEL_DETACH_DEADLINE_MS,
      requestId: 'panel-detach-1',
    };
    emit(GHOST_PANEL_LIFECYCLE_CHANNEL, payload);

    expect(received).toEqual([payload]);
    expect(sendToHost).toHaveBeenCalledExactlyOnceWith(GHOST_PANEL_DETACH_READY_CHANNEL, {
      type: GHOST_PANEL_DETACH_READY_CHANNEL,
      requestId: 'panel-detach-1',
    });

    unsubscribe();
    emit(GHOST_PANEL_LIFECYCLE_CHANNEL, { ...payload, requestId: 'panel-detach-2' });
    expect(received).toHaveLength(1);
    expect(sendToHost).toHaveBeenCalledTimes(1);
  });

  it('ignores malformed lifecycle messages and isolates sync throws and async rejections', async () => {
    const { ipc, sendToHost, emit } = makeMockIpc();
    const api = createPluginPageLifecycleApi(ipc);
    const second = vi.fn((_msg, ack: () => void) => ack());
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      api.onPanelLifecycle(() => {
        throw new Error('listener boom');
      });
      api.onPanelLifecycle(async () => {
        throw new Error('async flush boom');
      });
      api.onPanelLifecycle(second);

      emit(GHOST_PANEL_LIFECYCLE_CHANNEL, { type: 'panel-lifecycle', phase: 'invalid' });
      expect(second).not.toHaveBeenCalled();
      expect(sendToHost).not.toHaveBeenCalled();

      emit(GHOST_PANEL_LIFECYCLE_CHANNEL, {
        type: GHOST_PANEL_LIFECYCLE_CHANNEL,
        phase: 'will-detach',
        reason: 'merge-back',
        deadlineMs: 1500,
        requestId: 'panel-detach-7',
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(second).toHaveBeenCalledTimes(1);
      expect(sendToHost).toHaveBeenCalledExactlyOnceWith(GHOST_PANEL_DETACH_READY_CHANNEL, {
        type: GHOST_PANEL_DETACH_READY_CHANNEL,
        requestId: 'panel-detach-7',
      });
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('validates requestId in notifyDetachReady', () => {
    const { ipc, sendToHost } = makeMockIpc();
    const api = createPluginPageLifecycleApi(ipc);

    api.notifyDetachReady('');
    api.notifyDetachReady('   ');
    api.notifyDetachReady('x'.repeat(129));
    expect(sendToHost).not.toHaveBeenCalled();

    api.notifyDetachReady('panel-detach-42');
    expect(sendToHost).toHaveBeenCalledExactlyOnceWith(GHOST_PANEL_DETACH_READY_CHANNEL, {
      type: GHOST_PANEL_DETACH_READY_CHANNEL,
      requestId: 'panel-detach-42',
    });
  });

  it('exposes cindyUI only on main frames and refuses sub-frames', () => {
    const exposeInMainWorld = vi.fn();
    const { ipc } = makeMockIpc();

    expect(exposeGhostPageUi({ isMainFrame: false, exposeInMainWorld, ipc })).toBe(false);
    expect(exposeInMainWorld).not.toHaveBeenCalled();

    expect(exposeGhostPageUi({ isMainFrame: true, exposeInMainWorld, ipc })).toBe(true);
    expect(exposeInMainWorld).toHaveBeenCalledTimes(1);
    const [apiKey, exposed] = exposeInMainWorld.mock.calls[0];
    expect(apiKey).toBe('cindyUI');
    expect(typeof (exposed as Record<string, unknown>).pickModel).toBe('function');
    expect(typeof (exposed as Record<string, unknown>).onPanelLifecycle).toBe('function');
    expect(typeof (exposed as Record<string, unknown>).notifyDetachReady).toBe('function');
  });
});
