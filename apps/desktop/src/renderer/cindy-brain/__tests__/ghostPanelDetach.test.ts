/**
 * @vitest-environment jsdom
 *
 * 测试价值（SC1）
 * - 生产入口与可观察结果：prepareGhostPanelsForDetach 与 GhostWebviewBody 挂载登记；
 *   验证声明 detachHandshake:true 的插件收到含正确 phase/reason/deadlineMs/requestId 的 will-detach，
 *   未声明插件零消息零等待，超时（1500ms 上限）自动放行且不计为 acked，多页并行、异常/崩溃/卸载不卡死、
 *   以及同一次 merge-back 进入 teardown 时不再等第二轮。
 * - Bug / 规则依据：makecindy/cindy#14945（SC1 单测要求 + 不变量：阻塞上限 1500ms、未声明行为不变）。
 * - 现有覆盖缺口：新模块 ghostPanelDetach.ts 与 GhostWebviewBody 注册路径。
 * - 最小失败输入：已声明与未声明的两个插件面板，分别模拟正常回执、迟回/错 requestId、超时、send 抛错/reject 与崩溃。
 * - tier：unit（jsdom + vi.useFakeTimers()，零真实等待）。
 */

import { cleanup, render } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GHOST_PANEL_DETACH_DEADLINE_MS,
  GHOST_PANEL_DETACH_READY_CHANNEL,
  GHOST_PANEL_DETACH_REASONS,
  GHOST_PANEL_LIFECYCLE_CHANNEL,
  type GhostPanelLifecycleMessage,
} from '@cindy/plugin-protocol';

vi.mock('../ghostPanelTheme', () => ({
  createGhostThemeInjector: () => ({
    inject: vi.fn(),
    onDomReady: vi.fn(),
    dispose: vi.fn(),
  }),
  observeHostTheme: () => vi.fn(),
}));

import { GhostWebviewBody } from '../ghostPanelBody';
import {
  __resetGhostPanelDetachRegistryForTest,
  clearGhostPanelDetachPrepared,
  hasGhostPanelsForDetach,
  prepareGhostPanelsForDetach,
  registerGhostPanelForDetach,
  type GhostPanelWebviewHandle,
} from '../ghostPanelDetach';
import type { GhostManifest } from '../../../shared/ghost';

function createMockWebview(sendImpl?: (channel: string, ...args: unknown[]) => unknown) {
  const target = new EventTarget();
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const send = vi.fn((channel: string, ...args: unknown[]) => {
    sent.push({ channel, payload: args[0] });
    return sendImpl?.(channel, ...args);
  });
  const webview: GhostPanelWebviewHandle = {
    isConnected: true,
    send,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
  };
  const emitIpc = (channel: string, payload: unknown) => {
    const event = Object.assign(new Event('ipc-message'), { channel, args: [payload] });
    target.dispatchEvent(event);
  };
  const emitGone = () => {
    target.dispatchEvent(new Event('render-process-gone'));
  };
  return { webview, send, sent, emitIpc, emitGone };
}

beforeEach(() => {
  vi.useFakeTimers();
  __resetGhostPanelDetachRegistryForTest();
});

afterEach(() => {
  cleanup();
  __resetGhostPanelDetachRegistryForTest();
  vi.useRealTimers();
});

describe('prepareGhostPanelsForDetach (SC1)', () => {
  it.each(GHOST_PANEL_DETACH_REASONS)(
    'sends will-detach with exact reason=%s and deadlineMs=1500 only to opt-in panels and resolves on matching detach-ready',
    async (reason) => {
      const optIn = createMockWebview();
      const legacy = createMockWebview();
      registerGhostPanelForDetach({
        webview: optIn.webview,
        instanceId: 'mivo',
        tabId: 'tab-opt-in',
        supportsDetachHandshake: true,
      });
      registerGhostPanelForDetach({
        webview: legacy.webview,
        instanceId: 'legacy-plugin',
        tabId: 'tab-legacy',
        supportsDetachHandshake: false,
      });

      expect(hasGhostPanelsForDetach(['tab-legacy'], { reason })).toBe(false);
      expect(hasGhostPanelsForDetach(['tab-opt-in'], { reason })).toBe(true);

      let settled = false;
      const promise = prepareGhostPanelsForDetach(['tab-opt-in', 'tab-legacy'], { reason }).then(
        (res) => {
          settled = true;
          return res;
        },
      );

      // 未声明支持的插件不收消息。
      expect(legacy.send).not.toHaveBeenCalled();
      expect(optIn.sent).toHaveLength(1);
      expect(optIn.sent[0].channel).toBe(GHOST_PANEL_LIFECYCLE_CHANNEL);
      const msg = optIn.sent[0].payload as GhostPanelLifecycleMessage;
      expect(msg).toMatchObject({
        type: GHOST_PANEL_LIFECYCLE_CHANNEL,
        phase: 'will-detach',
        reason,
        deadlineMs: GHOST_PANEL_DETACH_DEADLINE_MS,
      });
      expect(typeof msg.requestId).toBe('string');
      expect(msg.requestId.length).toBeGreaterThan(0);

      // 错 requestId 的回执不能提前放行。
      optIn.emitIpc(GHOST_PANEL_DETACH_READY_CHANNEL, {
        type: GHOST_PANEL_DETACH_READY_CHANNEL,
        requestId: 'stale-request-id',
      });
      await Promise.resolve();
      expect(settled).toBe(false);

      // 匹配当次 requestId 的回执立即放行。
      optIn.emitIpc(GHOST_PANEL_DETACH_READY_CHANNEL, {
        type: GHOST_PANEL_DETACH_READY_CHANNEL,
        requestId: msg.requestId,
      });
      const result = await promise;
      expect(result).toEqual({
        waitedCount: 1,
        ackedCount: 1,
        timedOutCount: 0,
        outcomes: [{ tabId: 'tab-opt-in', instanceId: 'mivo', status: 'acked' }],
      });
    },
  );

  it('unblocks automatically at 1500ms deadline without hanging, clamps larger deadlines, and never counts timeout as acked', async () => {
    const slow = createMockWebview();
    registerGhostPanelForDetach({
      webview: slow.webview,
      instanceId: 'slow-plugin',
      tabId: 'tab-slow',
      supportsDetachHandshake: true,
    });

    let done = false;
    const promise = prepareGhostPanelsForDetach(['tab-slow'], {
      reason: 'move',
      deadlineMs: 5_000,
    }).then((res) => {
      done = true;
      return res;
    });

    expect((slow.sent[0].payload as GhostPanelLifecycleMessage).deadlineMs).toBe(
      GHOST_PANEL_DETACH_DEADLINE_MS,
    );

    await vi.advanceTimersByTimeAsync(GHOST_PANEL_DETACH_DEADLINE_MS - 1);
    expect(done).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const result = await promise;
    expect(done).toBe(true);
    expect(result).toEqual({
      waitedCount: 1,
      ackedCount: 0,
      timedOutCount: 1,
      outcomes: [{ tabId: 'tab-slow', instanceId: 'slow-plugin', status: 'timeout' }],
    });
  });

  it('notifies multiple opt-in panels in parallel under one shared 1500ms budget', async () => {
    const fast = createMockWebview();
    const silent = createMockWebview();
    registerGhostPanelForDetach({
      webview: fast.webview,
      instanceId: 'plugin-a',
      tabId: 'tab-a',
      supportsDetachHandshake: true,
    });
    registerGhostPanelForDetach({
      webview: silent.webview,
      instanceId: 'plugin-b',
      tabId: 'tab-b',
      supportsDetachHandshake: true,
    });

    const promise = prepareGhostPanelsForDetach(['tab-a', 'tab-b'], { reason: 'teardown' });

    // 两页在同一轮立刻并行收到 will-detach。
    expect(fast.sent).toHaveLength(1);
    expect(silent.sent).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(200);
    const fastReqId = (fast.sent[0].payload as GhostPanelLifecycleMessage).requestId;
    fast.emitIpc(GHOST_PANEL_DETACH_READY_CHANNEL, {
      type: GHOST_PANEL_DETACH_READY_CHANNEL,
      requestId: fastReqId,
    });

    // 再推进 1300ms（累计 1500ms，而非 3000ms）即全部放行。
    await vi.advanceTimersByTimeAsync(1_300);
    const result = await promise;
    expect(result.waitedCount).toBe(2);
    expect(result.ackedCount).toBe(1);
    expect(result.timedOutCount).toBe(1);
  });

  it('settles immediately on send throw, async rejection, guest crash, or panel unmount without failing caller', async () => {
    const throwing = createMockWebview(() => {
      throw new Error('guest not attached');
    });
    const rejecting = createMockWebview(() => Promise.reject(new Error('ipc closed')));
    const crashing = createMockWebview();
    const unmounting = createMockWebview();

    registerGhostPanelForDetach({
      webview: throwing.webview,
      instanceId: 'p-throw',
      tabId: 'tab-throw',
      supportsDetachHandshake: true,
    });
    registerGhostPanelForDetach({
      webview: rejecting.webview,
      instanceId: 'p-reject',
      tabId: 'tab-reject',
      supportsDetachHandshake: true,
    });
    registerGhostPanelForDetach({
      webview: crashing.webview,
      instanceId: 'p-crash',
      tabId: 'tab-crash',
      supportsDetachHandshake: true,
    });
    const unregister = registerGhostPanelForDetach({
      webview: unmounting.webview,
      instanceId: 'p-unmount',
      tabId: 'tab-unmount',
      supportsDetachHandshake: true,
    });

    const promise = prepareGhostPanelsForDetach(
      ['tab-throw', 'tab-reject', 'tab-crash', 'tab-unmount', 'tab-missing'],
      { reason: 'popout' },
    );

    crashing.emitGone();
    unregister();

    const result = await promise;
    expect(result.ackedCount).toBe(0);
    expect(result.timedOutCount).toBe(0);
    expect(result.outcomes).toEqual([
      { tabId: 'tab-throw', instanceId: 'p-throw', status: 'error' },
      { tabId: 'tab-reject', instanceId: 'p-reject', status: 'error' },
      { tabId: 'tab-crash', instanceId: 'p-crash', status: 'unmounted' },
      { tabId: 'tab-unmount', instanceId: 'p-unmount', status: 'unmounted' },
    ]);
  });

  it('deduplicates follow-up teardown after merge-back and coalesces concurrent in-flight handshakes', async () => {
    const panel = createMockWebview();
    registerGhostPanelForDetach({
      webview: panel.webview,
      instanceId: 'mivo',
      tabId: 'tab-mivo',
      supportsDetachHandshake: true,
    });

    // 并发调用只发一次 will-detach、共享同一次等待。
    const first = prepareGhostPanelsForDetach(['tab-mivo'], { reason: 'merge-back' });
    const concurrent = prepareGhostPanelsForDetach(['tab-mivo'], { reason: 'teardown' });
    expect(panel.sent).toHaveLength(1);

    const reqId = (panel.sent[0].payload as GhostPanelLifecycleMessage).requestId;
    panel.emitIpc(GHOST_PANEL_DETACH_READY_CHANNEL, {
      type: GHOST_PANEL_DETACH_READY_CHANNEL,
      requestId: reqId,
    });
    const [r1, r2] = await Promise.all([first, concurrent]);
    expect(r1.ackedCount).toBe(1);
    expect(r2.ackedCount).toBe(1);

    // merge-back 完成后立刻进入 teardown：跳过第二轮，不再发送 will-detach。
    expect(hasGhostPanelsForDetach(['tab-mivo'], { reason: 'teardown' })).toBe(false);
    const followUp = await prepareGhostPanelsForDetach(['tab-mivo'], { reason: 'teardown' });
    expect(panel.sent).toHaveLength(1);
    expect(followUp).toEqual({
      waitedCount: 0,
      ackedCount: 0,
      timedOutCount: 0,
      outcomes: [{ tabId: 'tab-mivo', instanceId: 'mivo', status: 'already-prepared' }],
    });

    // 若 merge IPC 失败清除了标记，后续 teardown 仍会正常握手。
    clearGhostPanelDetachPrepared(['tab-mivo']);
    expect(hasGhostPanelsForDetach(['tab-mivo'], { reason: 'teardown' })).toBe(true);

    // merge-back 去重标记带有 5s 窗口：窗口内跳过重复 merge-back/teardown，过期后恢复正常握手。
    const secondMerge = prepareGhostPanelsForDetach(['tab-mivo'], { reason: 'merge-back' });
    const req2 = (panel.sent[1].payload as GhostPanelLifecycleMessage).requestId;
    panel.emitIpc(GHOST_PANEL_DETACH_READY_CHANNEL, {
      type: GHOST_PANEL_DETACH_READY_CHANNEL,
      requestId: req2,
    });
    await secondMerge;
    expect(hasGhostPanelsForDetach(['tab-mivo'], { reason: 'merge-back' })).toBe(false);
    expect(hasGhostPanelsForDetach(['tab-mivo'], { reason: 'teardown' })).toBe(false);

    vi.advanceTimersByTime(5_001);
    expect(hasGhostPanelsForDetach(['tab-mivo'], { reason: 'teardown' })).toBe(true);
    expect(hasGhostPanelsForDetach(['tab-mivo'], { reason: 'merge-back' })).toBe(true);
  });

  it('enforces each caller deadline when coalescing onto an already in-flight handshake', async () => {
    const panelB = createMockWebview();
    registerGhostPanelForDetach({
      webview: panelB.webview,
      instanceId: 'mivo',
      tabId: 'tab-b',
      supportsDetachHandshake: true,
    });

    // t=0: move 启动 1500ms 在途握手；t=100: merge-back 仅剩 500ms 预算并复用该在途握手。
    let moveSettled = false;
    const movePromise = prepareGhostPanelsForDetach(['tab-b'], { reason: 'move' }).then((res) => {
      moveSettled = true;
      return res;
    });
    await vi.advanceTimersByTimeAsync(100);

    let mergeSettled = false;
    const mergePromise = prepareGhostPanelsForDetach(['tab-b'], {
      reason: 'merge-back',
      deadlineMs: 500,
    }).then((res) => {
      mergeSettled = true;
      return res;
    });

    // 共用底层握手，不得重复发送 will-detach。
    expect(panelB.sent).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(499);
    expect(mergeSettled).toBe(false);
    expect(moveSettled).toBe(false);

    // 到达本次调用的 500ms 截止时间（t=600ms）立刻按超时放行，且不干扰原 move 调用继续等待。
    await vi.advanceTimersByTimeAsync(1);
    expect(mergeSettled).toBe(true);
    expect(moveSettled).toBe(false);
    const mergeRes = await mergePromise;
    expect(mergeRes).toEqual({
      waitedCount: 1,
      ackedCount: 0,
      timedOutCount: 1,
      outcomes: [{ tabId: 'tab-b', instanceId: 'mivo', status: 'timeout' }],
    });

    // 原 move 在 t=1400ms 收到回执后仍正常按 acked 结束。
    await vi.advanceTimersByTimeAsync(800);
    const reqB = (panelB.sent[0].payload as GhostPanelLifecycleMessage).requestId;
    panelB.emitIpc(GHOST_PANEL_DETACH_READY_CHANNEL, {
      type: GHOST_PANEL_DETACH_READY_CHANNEL,
      requestId: reqB,
    });
    const moveRes = await movePromise;
    expect(moveRes.ackedCount).toBe(1);
    expect(moveRes.timedOutCount).toBe(0);

    // 若在较短预算内提前回执，双方均立刻按 acked 放行，且记录 merge-back 去重标记。
    const panelC = createMockWebview();
    registerGhostPanelForDetach({
      webview: panelC.webview,
      instanceId: 'mivo',
      tabId: 'tab-c',
      supportsDetachHandshake: true,
    });
    const moveC = prepareGhostPanelsForDetach(['tab-c'], { reason: 'move' });
    await vi.advanceTimersByTimeAsync(100);
    const mergeC = prepareGhostPanelsForDetach(['tab-c'], {
      reason: 'merge-back',
      deadlineMs: 500,
    });
    expect(panelC.sent).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(200);
    const reqC = (panelC.sent[0].payload as GhostPanelLifecycleMessage).requestId;
    panelC.emitIpc(GHOST_PANEL_DETACH_READY_CHANNEL, {
      type: GHOST_PANEL_DETACH_READY_CHANNEL,
      requestId: reqC,
    });
    const [moveCRes, mergeCRes] = await Promise.all([moveC, mergeC]);
    expect(moveCRes.ackedCount).toBe(1);
    expect(mergeCRes.ackedCount).toBe(1);
    expect(mergeCRes.timedOutCount).toBe(0);
    expect(hasGhostPanelsForDetach(['tab-c'], { reason: 'teardown' })).toBe(false);
  });

  it('matches full-page GhostMainViewHost via mainViewInstanceIds without touching tabbed or non-mainView panels of the same plugin', async () => {
    const mainView = createMockWebview();
    const taskTab = createMockWebview();
    const legacyPagePanel = createMockWebview();
    registerGhostPanelForDetach({
      webview: mainView.webview,
      instanceId: 'mivo',
      isMainView: true,
      supportsDetachHandshake: true,
    });
    registerGhostPanelForDetach({
      webview: taskTab.webview,
      instanceId: 'mivo',
      tabId: 'task-tab-1',
      supportsDetachHandshake: true,
    });
    registerGhostPanelForDetach({
      webview: legacyPagePanel.webview,
      instanceId: 'mivo',
      isMainView: false,
      supportsDetachHandshake: true,
    });

    expect(hasGhostPanelsForDetach([], { reason: 'popout', mainViewInstanceIds: ['mivo'] })).toBe(
      true,
    );
    const promise = prepareGhostPanelsForDetach([], {
      reason: 'popout',
      mainViewInstanceIds: ['mivo'],
    });
    expect(mainView.sent).toHaveLength(1);
    expect(taskTab.sent).toHaveLength(0);
    expect(legacyPagePanel.sent).toHaveLength(0);

    const reqId = (mainView.sent[0].payload as GhostPanelLifecycleMessage).requestId;
    mainView.emitIpc(GHOST_PANEL_DETACH_READY_CHANNEL, {
      type: GHOST_PANEL_DETACH_READY_CHANNEL,
      requestId: reqId,
    });
    const result = await promise;
    expect(result.ackedCount).toBe(1);
  });

  it('wires real GhostWebviewBody mount/unmount into the detach registry based on supportsDetachHandshake', async () => {
    const baseManifest: GhostManifest = {
      schemaVersion: 3,
      id: 'mivo',
      name: 'Mivo',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      minCindyVersion: '1.2.3',
      mainView: { html: 'main-view.html', detachHandshake: true },
    };

    const optInRender = render(
      createElement(GhostWebviewBody, {
        ghost: { manifest: baseManifest, dir: '/plugins/mivo' },
        html: 'main-view.html',
        tabId: 'g_mivo',
        supportsDetachHandshake: true,
      }),
    );
    const legacyRender = render(
      createElement(GhostWebviewBody, {
        ghost: {
          manifest: { ...baseManifest, id: 'plain', mainView: { html: 'main-view.html' } },
          dir: '/plugins/plain',
        },
        html: 'main-view.html',
        tabId: 'g_plain',
        supportsDetachHandshake: false,
      }),
    );

    const optInWebview = optInRender.container.querySelector('webview') as HTMLElement & {
      send?: ReturnType<typeof vi.fn>;
    };
    const legacyWebview = legacyRender.container.querySelector('webview') as HTMLElement & {
      send?: ReturnType<typeof vi.fn>;
    };
    optInWebview.send = vi.fn();
    legacyWebview.send = vi.fn();

    const promise = prepareGhostPanelsForDetach(['g_mivo', 'g_plain'], { reason: 'popout' });
    expect(legacyWebview.send).not.toHaveBeenCalled();
    expect(optInWebview.send).toHaveBeenCalledTimes(1);
    const sentMsg = optInWebview.send.mock.calls[0][1] as GhostPanelLifecycleMessage;
    expect(sentMsg.reason).toBe('popout');
    expect(sentMsg.deadlineMs).toBe(1500);

    optInWebview.dispatchEvent(
      Object.assign(new Event('ipc-message'), {
        channel: GHOST_PANEL_DETACH_READY_CHANNEL,
        args: [{ type: GHOST_PANEL_DETACH_READY_CHANNEL, requestId: sentMsg.requestId }],
      }),
    );
    const res = await promise;
    expect(res.ackedCount).toBe(1);

    // 卸载后不再参与后续握手。
    optInRender.unmount();
    expect(hasGhostPanelsForDetach(['g_mivo'], { reason: 'move' })).toBe(false);
    legacyRender.unmount();
  });

  it('suppresses late merge-back prepared marking when clearGhostPanelDetachPrepared is called while handshake is in flight', async () => {
    const panel = createMockWebview();
    registerGhostPanelForDetach({
      webview: panel.webview,
      instanceId: 'mivo',
      tabId: 'tab-mivo',
      supportsDetachHandshake: true,
    });

    const inFlightMerge = prepareGhostPanelsForDetach(['tab-mivo'], { reason: 'merge-back' });
    expect(panel.sent).toHaveLength(1);

    // 握手回执前取消/撤销本次合回，随后到达的旧回执不得再写入 5s 去重标记。
    clearGhostPanelDetachPrepared(['tab-mivo']);
    const req1 = (panel.sent[0].payload as GhostPanelLifecycleMessage).requestId;
    panel.emitIpc(GHOST_PANEL_DETACH_READY_CHANNEL, {
      type: GHOST_PANEL_DETACH_READY_CHANNEL,
      requestId: req1,
    });
    await inFlightMerge;

    expect(hasGhostPanelsForDetach(['tab-mivo'], { reason: 'merge-back' })).toBe(true);
    expect(hasGhostPanelsForDetach(['tab-mivo'], { reason: 'teardown' })).toBe(true);

    // 取消之后新发起的并发搭车 merge-back 仍能正常写入去重标记，不受更早的清除影响。
    const inFlight2 = prepareGhostPanelsForDetach(['tab-mivo'], { reason: 'merge-back' });
    clearGhostPanelDetachPrepared(['tab-mivo']);
    const coalescedAfterClear = prepareGhostPanelsForDetach(['tab-mivo'], {
      reason: 'merge-back',
    });
    expect(panel.sent).toHaveLength(2);
    const req2 = (panel.sent[1].payload as GhostPanelLifecycleMessage).requestId;
    panel.emitIpc(GHOST_PANEL_DETACH_READY_CHANNEL, {
      type: GHOST_PANEL_DETACH_READY_CHANNEL,
      requestId: req2,
    });
    await Promise.all([inFlight2, coalescedAfterClear]);
    expect(hasGhostPanelsForDetach(['tab-mivo'], { reason: 'merge-back' })).toBe(false);
  });
});
