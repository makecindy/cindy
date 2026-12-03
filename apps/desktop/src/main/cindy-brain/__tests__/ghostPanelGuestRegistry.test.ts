// 测试价值
// - 生产入口与可观察结果:GhostPanelGuestRegistry.acquire / release / releaseOwner / dispose 与
//   registerGhostPanelGuestRegistryIpc 注册的 ghosts:acquire-panel-slot / ghosts:release-panel-slot
//   IPC handler;可观察的是同一插件实例键的许可严格串行发放、释放后放行、3s 超时强制回收并记 warn
//   (不含用户内容)、等待期间取消/宿主销毁不泄漏许可、非法入参被拒(INVALID_PARAMS)及跨 sender 隔离。
// - Bug / 规则依据:makecindy/cindy#14942(同一插件实例同一时刻只活一个 <webview>)、
//   electron-security-and-process-boundaries.md §5(IPC sender 与参数校验)。
// - 现有覆盖缺口:新建模块,此前无单活页面许可注册表。
// - 最小失败输入:同一 instanceKey 连续两次 acquire;持有者不释放推进 3000ms;等待期按 requestId /
//   AbortSignal 取消;非法 instanceKey 与跨窗口 release。
// - tier:unit(纯内存状态机 + fake timers,无 electron 运行时依赖)。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent, WebContents } from 'electron';

import {
  DEFAULT_GHOST_PANEL_SLOT_WAIT_TIMEOUT_MS,
  GHOST_PANEL_SLOT_ACQUIRE_CHANNEL,
  GHOST_PANEL_SLOT_RELEASE_CHANNEL,
  GhostPanelGuestRegistry,
  registerGhostPanelGuestRegistryIpc,
  type GhostPanelSlotAcquireResult,
} from '../ghostPanelGuestRegistry.js';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-01T00:00:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GhostPanelGuestRegistry', () => {
  it('serializes acquires per plugin instance key and lets independent instances proceed in parallel', async () => {
    const registry = new GhostPanelGuestRegistry();

    const first = await registry.acquire('mivo-canvas');
    expect(first.acquired).toBe(true);
    expect(first.token).toBeTruthy();

    // 不同插件实例互不阻塞。
    const other = await registry.acquire('_ns__acme__helper');
    expect(other.acquired).toBe(true);
    expect(other.token).toBeTruthy();

    // 同一实例的第二次申请在第一次释放前保持挂起。
    let secondResolved: GhostPanelSlotAcquireResult | null = null;
    const secondPromise = registry.acquire('mivo-canvas').then((res) => {
      secondResolved = res;
      return res;
    });
    await Promise.resolve();
    expect(secondResolved).toBeNull();
    expect(registry.waiterCount('mivo-canvas')).toBe(1);

    // 伪造旧 token 不能释放当前持有者。
    expect(registry.release('mivo-canvas', 'wrong-token')).toBe(false);
    await Promise.resolve();
    expect(secondResolved).toBeNull();

    // 释放第一次许可后,第二次立即获批并拿到新 token。
    expect(registry.release('mivo-canvas', first.token!)).toBe(true);
    const second = await secondPromise;
    expect(second.acquired).toBe(true);
    expect(second.token).toBeTruthy();
    expect(second.token).not.toBe(first.token);
    expect(registry.activeToken('mivo-canvas')).toBe(second.token);

    // 迟到的旧 token 释放不能误伤新持有者。
    expect(registry.release('mivo-canvas', first.token!)).toBe(false);
    expect(registry.activeToken('mivo-canvas')).toBe(second.token);

    registry.dispose();
  });

  it('forcibly reclaims the previous permit after 3s timeout and logs a sanitized warning', async () => {
    const warn = vi.fn();
    const registry = new GhostPanelGuestRegistry({ log: { warn } });

    const first = await registry.acquire('mivo-canvas');
    let secondResult: GhostPanelSlotAcquireResult | null = null;
    const secondPromise = registry.acquire('mivo-canvas').then((res) => {
      secondResult = res;
      return res;
    });

    vi.advanceTimersByTime(DEFAULT_GHOST_PANEL_SLOT_WAIT_TIMEOUT_MS - 1);
    await Promise.resolve();
    expect(secondResult).toBeNull();
    expect(warn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    const second = await secondPromise;
    expect(second.acquired).toBe(true);
    expect(second.token).toBeTruthy();
    expect(second.token).not.toBe(first.token);
    expect(registry.activeToken('mivo-canvas')).toBe(second.token);

    expect(warn).toHaveBeenCalledOnce();
    const [, meta] = warn.mock.calls[0] as [string, Record<string, unknown>];
    expect(meta).toMatchObject({
      instanceKey: 'mivo-canvas',
      reason: 'acquire-timeout',
      timeoutMs: DEFAULT_GHOST_PANEL_SLOT_WAIT_TIMEOUT_MS,
    });
    expect(Object.keys(meta).sort()).toEqual(['instanceKey', 'reason', 'timeoutMs', 'waitedMs']);

    // 被强制回收的旧持有者事后调用 release 不得释放新持有者。
    expect(registry.release('mivo-canvas', first.token!)).toBe(false);
    expect(registry.activeToken('mivo-canvas')).toBe(second.token);

    registry.dispose();
  });

  it('cancels queued waiters without leaking permits or evicting the active holder', async () => {
    const warn = vi.fn();
    const registry = new GhostPanelGuestRegistry({ log: { warn } });

    const first = await registry.acquire('mivo-canvas', { requestId: 'req-1', ownerId: 10 });
    const abortController = new AbortController();

    const cancelledByRequestId = registry.acquire('mivo-canvas', {
      requestId: 'req-2',
      ownerId: 20,
    });
    const cancelledBySignal = registry.acquire('mivo-canvas', {
      requestId: 'req-3',
      ownerId: 30,
      signal: abortController.signal,
    });
    expect(registry.waiterCount('mivo-canvas')).toBe(2);

    // 等待期通过 requestId 与 AbortSignal 分别取消。
    expect(registry.release('mivo-canvas', 'req-2', 20)).toBe(true);
    abortController.abort();

    await expect(cancelledByRequestId).resolves.toEqual({ acquired: false, token: null });
    await expect(cancelledBySignal).resolves.toEqual({ acquired: false, token: null });
    expect(registry.waiterCount('mivo-canvas')).toBe(0);

    // 所有等待者均已取消:超过 3s 也不会强回收仍在活的持有者。
    vi.advanceTimersByTime(DEFAULT_GHOST_PANEL_SLOT_WAIT_TIMEOUT_MS * 2);
    expect(warn).not.toHaveBeenCalled();
    expect(registry.activeToken('mivo-canvas')).toBe(first.token);

    // 持有者正常释放后,下一个请求无需等待直接获批。
    expect(registry.release('mivo-canvas', first.token!, 10)).toBe(true);
    const next = await registry.acquire('mivo-canvas', { requestId: 'req-4', ownerId: 40 });
    expect(next.acquired).toBe(true);
    expect(next.token).toBeTruthy();

    // 竞态兜底:即使调用方只拿到 requestId(晋升与卸载同时发生),也能释放刚晋升的许可。
    expect(registry.release('mivo-canvas', 'req-4', 40)).toBe(true);
    expect(registry.activeToken('mivo-canvas')).toBeNull();

    registry.dispose();
  });

  it('releases active and queued slots when an owning window dies or reloads', async () => {
    const registry = new GhostPanelGuestRegistry();
    const handlers = new Map<string, (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const assertTrustedSender = vi.fn();

    registerGhostPanelGuestRegistryIpc({
      ipcMain: {
        handle: (channel, listener) => {
          handlers.set(channel, listener as (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown);
        },
      },
      assertTrustedSender,
      registry,
    });

    const acquireHandler = handlers.get(GHOST_PANEL_SLOT_ACQUIRE_CHANNEL)!;
    const releaseHandler = handlers.get(GHOST_PANEL_SLOT_RELEASE_CHANNEL)!;

    const makeSender = (id: number) => {
      const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
      let destroyed = false;
      const sender = {
        id,
        isDestroyed: () => destroyed,
        on: (event: string, fn: (...args: unknown[]) => void) => {
          let set = listeners.get(event);
          if (!set) {
            set = new Set();
            listeners.set(event, set);
          }
          set.add(fn);
        },
        once: (event: string, fn: (...args: unknown[]) => void) => {
          const wrapper = (...args: unknown[]) => {
            listeners.get(event)?.delete(wrapper);
            fn(...args);
          };
          sender.on(event, wrapper);
        },
        removeListener: (event: string, fn: (...args: unknown[]) => void) => {
          listeners.get(event)?.delete(fn);
        },
        emit: (event: string, ...args: unknown[]) => {
          if (event === 'destroyed') destroyed = true;
          for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
        },
      };
      return sender;
    };

    const win1 = makeSender(101);
    const win2 = makeSender(202);
    const evt = (sender: ReturnType<typeof makeSender>) =>
      ({ sender: sender as unknown as WebContents }) as IpcMainInvokeEvent;

    // 参数校验与 trusted sender 检查。
    expect(() => acquireHandler(evt(win1), '../bad-key')).toThrow(/INVALID_PARAMS/);
    expect(() => acquireHandler(evt(win1), 'mivo-canvas', '')).toThrow(/INVALID_PARAMS/);
    expect(() => releaseHandler(evt(win1), 'mivo-canvas', '')).toThrow(/INVALID_PARAMS/);
    expect(assertTrustedSender).toHaveBeenCalledTimes(3);

    const lease1 = (await acquireHandler(
      evt(win1),
      'mivo-canvas',
      'req-a',
    )) as GhostPanelSlotAcquireResult;
    expect(lease1.acquired).toBe(true);

    // 另一窗口不能借相同 requestId 或 token 抢释别人持有的许可。
    expect(releaseHandler(evt(win2), 'mivo-canvas', 'req-a')).toEqual({ released: false });
    expect(releaseHandler(evt(win2), 'mivo-canvas', lease1.token!)).toEqual({ released: false });
    expect(registry.activeToken('mivo-canvas')).toBe(lease1.token);

    // 同页内锚点导航(isInPlace=true)不会误释许可;真正销毁后立即把许可交接给等待窗口。
    const lease2Promise = acquireHandler(
      evt(win2),
      'mivo-canvas',
      'req-b',
    ) as Promise<GhostPanelSlotAcquireResult>;
    win1.emit('did-start-navigation', {}, 'file:///app#hash', true, true);
    expect(registry.activeToken('mivo-canvas')).toBe(lease1.token);

    win1.emit('destroyed');
    const lease2 = await lease2Promise;
    expect(lease2.acquired).toBe(true);
    expect(lease2.token).toBeTruthy();

    // 整页重载(Electron 41 event object isMainFrame && !isSameDocument)同样自动释放。
    win2.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(registry.activeToken('mivo-canvas')).toBeNull();

    // render-process-gone 同样自动释放。
    const lease3 = (await acquireHandler(
      evt(win2),
      'mivo-canvas',
      'req-c',
    )) as GhostPanelSlotAcquireResult;
    expect(lease3.acquired).toBe(true);
    win2.emit('render-process-gone');
    expect(registry.activeToken('mivo-canvas')).toBeNull();

    registry.dispose();
  });

  it('defers promotion until an attached Electron guest WebContents emits destroyed, with 3s fallback', async () => {
    const warn = vi.fn();
    const registry = new GhostPanelGuestRegistry({ log: { warn } });

    const makeGuest = (id: number) => {
      const listeners = new Set<() => void>();
      let destroyed = false;
      return {
        id,
        isDestroyed: () => destroyed,
        once: (_event: 'destroyed', fn: () => void) => {
          listeners.add(fn);
        },
        removeListener: (_event: 'destroyed', fn: () => void) => {
          listeners.delete(fn);
        },
        destroy: () => {
          destroyed = true;
          for (const fn of [...listeners]) {
            listeners.delete(fn);
            fn();
          }
        },
      };
    };

    const lease1 = await registry.acquire('mivo-canvas', { ownerId: 10, scope: 'view:panel.html' });
    const guest1 = makeGuest(901);
    expect(
      registry.attachGuest('mivo-canvas', 10, guest1, {
        token: lease1.token!,
        scope: 'view:panel.html',
      }),
    ).toBe(true);

    let second: GhostPanelSlotAcquireResult | null = null;
    const secondPromise = registry
      .acquire('mivo-canvas', { ownerId: 20, scope: 'view:panel.html' })
      .then((res) => {
        second = res;
        return res;
      });

    // renderer 已 remove webview 并调用 release(),但 guest 仍在异步执行 pagehide:
    // 在 guest 真正 destroyed 前不得提前放行第二位。
    expect(registry.release('mivo-canvas', lease1.token!, 10, 'view:panel.html')).toBe(true);
    await Promise.resolve();
    expect(second).toBeNull();

    // guest 完成卸载触发 destroyed 后立即放行第二位。
    guest1.destroy();
    const promoted = await secondPromise;
    expect(promoted.acquired).toBe(true);
    expect(promoted.token).not.toBe(lease1.token);

    // 若 guest 卡死永不 destroyed,3s 后仍强回收并记脱敏 warn(不含 scope)。
    const guest2 = makeGuest(902);
    expect(
      registry.attachGuest('mivo-canvas', 20, guest2, {
        token: promoted.token!,
        scope: 'view:panel.html',
      }),
    ).toBe(true);
    const thirdPromise = registry.acquire('mivo-canvas', { ownerId: 30, scope: 'view:panel.html' });
    expect(registry.release('mivo-canvas', promoted.token!, 20, 'view:panel.html')).toBe(true);
    vi.advanceTimersByTime(DEFAULT_GHOST_PANEL_SLOT_WAIT_TIMEOUT_MS);
    const third = await thirdPromise;
    expect(third.acquired).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('timed out'),
      expect.objectContaining({ instanceKey: 'mivo-canvas', reason: 'guest-destroy-timeout' }),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('panel.html');

    // 无等待者时若 guest 同样卡死不销毁,3s 后自动清理避免下次打开白等 3s。
    const guest3 = makeGuest(903);
    expect(
      registry.attachGuest('mivo-canvas', 30, guest3, {
        token: third.token!,
        scope: 'view:panel.html',
      }),
    ).toBe(true);
    expect(registry.release('mivo-canvas', third.token!, 30, 'view:panel.html')).toBe(true);
    expect(registry.activeToken('mivo-canvas', 'view:panel.html')).toBe(third.token);
    vi.advanceTimersByTime(DEFAULT_GHOST_PANEL_SLOT_WAIT_TIMEOUT_MS);
    expect(registry.activeToken('mivo-canvas', 'view:panel.html')).toBeNull();

    registry.dispose();
  });

  it('waits for bound guests to be destroyed when their host starts navigating while cancelling queued waiters', async () => {
    const warn = vi.fn();
    const registry = new GhostPanelGuestRegistry({ log: { warn } });
    const handlers = new Map<string, (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();

    registerGhostPanelGuestRegistryIpc({
      ipcMain: {
        handle: (channel, listener) => {
          handlers.set(channel, listener as (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown);
        },
      },
      assertTrustedSender: vi.fn(),
      registry,
    });

    const acquireHandler = handlers.get(GHOST_PANEL_SLOT_ACQUIRE_CHANNEL)!;

    const makeSender = (id: number) => {
      const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
      const sender = {
        id,
        isDestroyed: () => false,
        on: (event: string, fn: (...args: unknown[]) => void) => {
          let set = listeners.get(event);
          if (!set) {
            set = new Set();
            listeners.set(event, set);
          }
          set.add(fn);
        },
        once: (event: string, fn: (...args: unknown[]) => void) => {
          const wrapper = (...args: unknown[]) => {
            listeners.get(event)?.delete(wrapper);
            fn(...args);
          };
          sender.on(event, wrapper);
        },
        removeListener: (event: string, fn: (...args: unknown[]) => void) => {
          listeners.get(event)?.delete(fn);
        },
        emit: (event: string, ...args: unknown[]) => {
          for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
        },
      };
      return sender;
    };

    const makeGuest = (id: number) => {
      const listeners = new Set<() => void>();
      let destroyed = false;
      return {
        id,
        isDestroyed: () => destroyed,
        once: (_event: 'destroyed', fn: () => void) => {
          listeners.add(fn);
        },
        removeListener: (_event: 'destroyed', fn: () => void) => {
          listeners.delete(fn);
        },
        destroy: () => {
          destroyed = true;
          for (const fn of [...listeners]) {
            listeners.delete(fn);
            fn();
          }
        },
      };
    };

    const win1 = makeSender(101);
    const win2 = makeSender(202);
    const evt = (sender: ReturnType<typeof makeSender>) =>
      ({ sender: sender as unknown as WebContents }) as IpcMainInvokeEvent;

    // win1 持有 mivo-canvas 并已绑定存活 guest1;win2 排队等待接管。
    const lease1 = (await acquireHandler(
      evt(win1),
      'mivo-canvas',
      'req-1',
      'view:panel.html',
    )) as GhostPanelSlotAcquireResult;
    const guest1 = makeGuest(701);
    expect(
      registry.attachGuest('mivo-canvas', 101, guest1, {
        token: lease1.token!,
        scope: 'view:panel.html',
      }),
    ).toBe(true);

    let win2Promoted: GhostPanelSlotAcquireResult | null = null;
    const win2WaitPromise = (
      acquireHandler(
        evt(win2),
        'mivo-canvas',
        'req-2',
        'view:panel.html',
      ) as Promise<GhostPanelSlotAcquireResult>
    ).then((res) => {
      win2Promoted = res;
      return res;
    });

    // 同时 win1 在另一插件槽位上有排队请求(由 win2 持有),导航开始时排队请求必须立刻取消。
    const otherLease = (await acquireHandler(
      evt(win2),
      'other-plugin',
      'req-other-1',
      'view:panel.html',
    )) as GhostPanelSlotAcquireResult;
    expect(otherLease.acquired).toBe(true);
    const win1QueuedPromise = acquireHandler(
      evt(win1),
      'other-plugin',
      'req-other-2',
      'view:panel.html',
    ) as Promise<GhostPanelSlotAcquireResult>;

    // 宿主开始整页重载(Electron 41 object-form did-start-navigation),此时 guest1 仍在卸载:
    win1.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });

    // 1) win1 的排队请求立即取消;
    await expect(win1QueuedPromise).resolves.toEqual({ acquired: false, token: null });
    // 2) guest1 尚未 destroyed 前绝不能提前放行 win2;
    await Promise.resolve();
    expect(win2Promoted).toBeNull();
    vi.advanceTimersByTime(DEFAULT_GHOST_PANEL_SLOT_WAIT_TIMEOUT_MS - 1);
    await Promise.resolve();
    expect(win2Promoted).toBeNull();
    // 3) guest1 完成销毁后立即放行 win2,无需等到 3s 超时。
    guest1.destroy();
    const promoted = await win2WaitPromise;
    expect(promoted.acquired).toBe(true);
    expect(promoted.token).not.toBe(lease1.token);
    expect(warn).not.toHaveBeenCalled();

    // 若宿主重载时绑定的 guest 卡死不销毁,3s guest-destroy-timeout 兜底强回收并放行下一位。
    const guest2 = makeGuest(702);
    expect(
      registry.attachGuest('mivo-canvas', 202, guest2, {
        token: promoted.token!,
        scope: 'view:panel.html',
      }),
    ).toBe(true);
    let win1Reacquired: GhostPanelSlotAcquireResult | null = null;
    const win1ReacquirePromise = (
      acquireHandler(
        evt(win1),
        'mivo-canvas',
        'req-3',
        'view:panel.html',
      ) as Promise<GhostPanelSlotAcquireResult>
    ).then((res) => {
      win1Reacquired = res;
      return res;
    });

    win2.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    await Promise.resolve();
    expect(win1Reacquired).toBeNull();
    vi.advanceTimersByTime(DEFAULT_GHOST_PANEL_SLOT_WAIT_TIMEOUT_MS);
    const reacquired = await win1ReacquirePromise;
    expect(reacquired.acquired).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('timed out'),
      expect.objectContaining({ instanceKey: 'mivo-canvas', reason: 'guest-destroy-timeout' }),
    );

    registry.dispose();
  });

  it('correlates attached guests with their lease token so exempt or stale guests cannot hijack a panel slot', async () => {
    const warn = vi.fn();
    const registry = new GhostPanelGuestRegistry({ log: { warn } });

    const makeGuest = (id: number) => {
      const listeners = new Set<() => void>();
      let destroyed = false;
      return {
        id,
        isDestroyed: () => destroyed,
        once: (_event: 'destroyed', fn: () => void) => {
          listeners.add(fn);
        },
        removeListener: (_event: 'destroyed', fn: () => void) => {
          listeners.delete(fn);
        },
        destroy: () => {
          destroyed = true;
          for (const fn of [...listeners]) {
            listeners.delete(fn);
            fn();
          }
        },
      };
    };

    // 面板与 mainView.multiple=true 共用同一 panel.html:
    // 面板先拿到 lease1,同 renderer 内豁免的 mainView 先 attach(无 token),随后真面板才 attach。
    const lease1 = await registry.acquire('mivo-canvas', { ownerId: 10, scope: 'view:panel.html' });
    const exemptMainViewGuest = makeGuest(801);
    const staleGuest = makeGuest(802);
    const realPanelGuest = makeGuest(803);

    expect(
      registry.attachGuest('mivo-canvas', 10, exemptMainViewGuest, {
        token: undefined,
        scope: 'view:panel.html',
      }),
    ).toBe(false);
    expect(
      registry.attachGuest('mivo-canvas', 10, staleGuest, {
        token: 'gp-stale',
        scope: 'view:panel.html',
      }),
    ).toBe(false);
    expect(
      registry.attachGuest('mivo-canvas', 10, realPanelGuest, {
        token: lease1.token!,
        scope: 'view:panel.html',
      }),
    ).toBe(true);

    // 面板拆窗/搬窗时只需等待真面板 guest 销毁,不得被仍在活的 mainView 拖满 3s 兜底。
    let movedResult: GhostPanelSlotAcquireResult | null = null;
    const movedPromise = registry
      .acquire('mivo-canvas', { ownerId: 20, scope: 'view:panel.html' })
      .then((res) => {
        movedResult = res;
        return res;
      });

    expect(registry.release('mivo-canvas', lease1.token!, 10, 'view:panel.html')).toBe(true);
    await Promise.resolve();
    expect(movedResult).toBeNull();

    // 销毁真面板 guest 后立即放行(无需推进计时器),即使 exemptMainViewGuest 仍保持打开。
    realPanelGuest.destroy();
    const moved = await movedPromise;
    expect(moved.acquired).toBe(true);
    expect(moved.token).not.toBe(lease1.token);
    expect(exemptMainViewGuest.isDestroyed()).toBe(false);
    expect(warn).not.toHaveBeenCalled();

    registry.dispose();
  });

  it('isolates distinct scopes under the same instanceKey while serializing matching scopes', async () => {
    const registry = new GhostPanelGuestRegistry();

    const panel = await registry.acquire('mivo-canvas', { ownerId: 1, scope: 'view:panel.html' });
    const mainView = await registry.acquire('mivo-canvas', {
      ownerId: 1,
      scope: 'view:main-view.html',
    });
    const taskA = await registry.acquire('mivo-canvas', { ownerId: 1, scope: 'task:session-a' });
    const taskB = await registry.acquire('mivo-canvas', { ownerId: 2, scope: 'task:session-b' });
    expect([panel.acquired, mainView.acquired, taskA.acquired, taskB.acquired]).toEqual([
      true,
      true,
      true,
      true,
    ]);

    // 同一作用域(task:session-a)必须严格串行。
    let taskACompeting: GhostPanelSlotAcquireResult | null = null;
    const competingPromise = registry
      .acquire('mivo-canvas', { ownerId: 2, scope: 'task:session-a' })
      .then((res) => {
        taskACompeting = res;
        return res;
      });
    await Promise.resolve();
    expect(taskACompeting).toBeNull();

    expect(registry.release('mivo-canvas', taskA.token!, 1, 'task:session-a')).toBe(true);
    await expect(competingPromise).resolves.toMatchObject({ acquired: true });

    registry.dispose();
  });
});
