/**
 * secondaryWindowRightSidebarHandoff.test.ts
 * ---------------------------------------------------------------------------
 * 测试价值:
 * - 生产入口与可观察结果: SecondaryWindowRightSidebarCoordinator（onSecondaryWindowOpened、
 *   receiveHandoffFromWindow、claimForSecondaryWindow）及 IPC 运行时入参校验
 *   （parseClaimRightSidebarSessionId、parseRightSidebarHandoffPayload）。
 * - Bug／规则依据: 任务在新窗口中打开时，原窗口/独立侧栏若正展示该任务右侧栏应立即关闭并把
 *   展开状态与非持久化 tab 快照移交给新窗口；仅对首次落地生效一次（one-shot），且遵循
 *   docs/dev-rules/engineering-conventions.md §2 与 electron-security-and-process-boundaries.md §5
 *   的运行期边界校验。
 * - 现有覆盖缺口: 此前无副窗右侧栏归属协调器与入参校验逻辑。
 * - 最小失败输入: 纯依赖注入的 BrowserWindow 桩对象与非法 IPC 入参。
 * - tier: unit。
 */

import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

import {
  SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL,
  SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL,
} from '../../shared/secondaryWindow.js';
import {
  parseClaimRightSidebarSessionId,
  parseRightSidebarHandoffPayload,
  SecondaryWindowRightSidebarCoordinator,
} from '../secondaryWindowRightSidebarHandoff.js';

interface FakeWindow {
  win: BrowserWindow;
  emitClosed: () => void;
}

function fakeWindow(id: number): FakeWindow {
  let destroyed = false;
  const closedListeners: Array<() => void> = [];
  const win = {
    id,
    isDestroyed: () => destroyed,
    once: (event: string, listener: () => void) => {
      if (event === 'closed') closedListeners.push(listener);
    },
  } as unknown as BrowserWindow;
  return {
    win,
    emitClosed: () => {
      destroyed = true;
      for (const listener of [...closedListeners]) listener();
    },
  };
}

describe('SecondaryWindowRightSidebarCoordinator', () => {
  it('keeps the detached host open until it returns its snapshot, then buffers it until claim', () => {
    const mainWin = fakeWindow(1);
    const detached = fakeWindow(4);
    const otherSecondary = fakeWindow(2);
    const targetWin = fakeWindow(3);
    const sends: Array<{ win: BrowserWindow; channel: string; payload: unknown }> = [];
    const closeDetachedSidebarForSession = vi.fn(() => true);
    const getDetachedSidebarForSession = vi.fn((sid: string) => sid === 'session-a' ? detached.win : null);

    const coordinator = new SecondaryWindowRightSidebarCoordinator({
      getLiveAppContentWindows: () => [mainWin.win, otherSecondary.win, targetWin.win],
      sendToWindow: (win, channel, payload) => sends.push({ win, channel, payload }),
      getDetachedSidebarForSession,
      closeDetachedSidebarForSession,
    });

    coordinator.onSecondaryWindowOpened(targetWin.win, 'session-a');

    expect(closeDetachedSidebarForSession).not.toHaveBeenCalled();
    expect(sends).toEqual([
      {
        win: detached.win,
        channel: SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL,
        payload: { sessionId: 'session-a', targetWindowId: 3 },
      },
      {
        win: mainWin.win,
        channel: SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL,
        payload: { sessionId: 'session-a', targetWindowId: 3 },
      },
      {
        win: otherSecondary.win,
        channel: SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL,
        payload: { sessionId: 'session-a', targetWindowId: 3 },
      },
    ]);

    const snapshot = {
      sessionId: 'session-a',
      tabs: [{ id: 'tab-1', kind: 'web-browser', state: { url: 'https://example.com' } }],
      activeTabId: 'tab-1',
      persistable: false as const,
    };
    const handoff = { targetWindowId: 3, sessionId: 'session-a', reveal: true, snapshot };
    expect(coordinator.receiveHandoffFromWindow(mainWin.win, handoff)).toBe(false);
    expect(coordinator.receiveHandoffFromWindow(detached.win, handoff)).toBe(true);
    expect(closeDetachedSidebarForSession).toHaveBeenCalledExactlyOnceWith('session-a');
    expect(coordinator.receiveHandoffFromWindow(detached.win, handoff)).toBe(false);

    // 首次认领拿回 reveal + snapshot，且不重复广播 yield
    expect(coordinator.claimForSecondaryWindow(targetWin.win, 'session-a')).toEqual({
      reveal: true,
      snapshot,
    });
    expect(sends).toHaveLength(3);

    // one-shot 保证：后续在副窗内切换到其它任务不会再认领或误关老窗口侧栏
    expect(coordinator.claimForSecondaryWindow(targetWin.win, 'session-b')).toEqual({
      reveal: false,
      snapshot: null,
    });
    expect(sends).toHaveLength(3);
  });

  it('yields on canonical sessionId for indirect routes (Worker -> Lead / /bots/:id) and relays late handoffs', () => {
    const mainWin = fakeWindow(10);
    const detached = fakeWindow(30);
    const targetWin = fakeWindow(20);
    const sends: Array<{ win: BrowserWindow; channel: string; payload: unknown }> = [];
    const closeDetachedSidebarForSession = vi.fn(() => true);

    const coordinator = new SecondaryWindowRightSidebarCoordinator({
      getLiveAppContentWindows: () => [mainWin.win, targetWin.win],
      sendToWindow: (win, channel, payload) => sends.push({ win, channel, payload }),
      getDetachedSidebarForSession: (sid) => sid === 'bot-session-1' ? detached.win : null,
      closeDetachedSidebarForSession,
    });

    // /bots/mate 路径型入口在开窗瞬间不知道 canonical sessionId，不发 yield
    coordinator.onSecondaryWindowOpened(targetWin.win, '/bots/mate');
    expect(sends).toHaveLength(0);

    // 副窗解析出 canonical sessionId 并认领时补发 yield
    expect(coordinator.claimForSecondaryWindow(targetWin.win, 'bot-session-1')).toEqual({
      reveal: false,
      snapshot: null,
    });
    expect(closeDetachedSidebarForSession).not.toHaveBeenCalled();
    expect(sends).toEqual([
      {
        win: detached.win,
        channel: SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL,
        payload: { sessionId: 'bot-session-1', targetWindowId: 20 },
      },
      {
        win: mainWin.win,
        channel: SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL,
        payload: { sessionId: 'bot-session-1', targetWindowId: 20 },
      },
    ]);

    // 老窗口稍后回传 handoff 时实时推送到已认领同任务的新窗口
    const lateSnapshot = {
      sessionId: 'bot-session-1',
      tabs: [{ id: 'tab-2', kind: 'terminal', state: {} }],
      activeTabId: 'tab-2',
      persistable: false as const,
    };
    expect(
      coordinator.receiveHandoffFromWindow(detached.win, {
        targetWindowId: 20,
        sessionId: 'bot-session-1',
        reveal: true,
        snapshot: lateSnapshot,
      }),
    ).toBe(true);
    expect(closeDetachedSidebarForSession).toHaveBeenCalledExactlyOnceWith('bot-session-1');
    expect(sends.at(-1)).toEqual({
      win: targetWin.win,
      channel: SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL,
      payload: {
        targetWindowId: 20,
        sessionId: 'bot-session-1',
        reveal: true,
        snapshot: lateSnapshot,
      },
    });

    // 其它 session 的 handoff 或自发自收一律忽略
    expect(
      coordinator.receiveHandoffFromWindow(mainWin.win, {
        targetWindowId: 20,
        sessionId: 'unrelated-session',
        reveal: true,
        snapshot: null,
      }),
    ).toBe(false);
    expect(
      coordinator.receiveHandoffFromWindow(targetWin.win, {
        targetWindowId: 20,
        sessionId: 'bot-session-1',
        reveal: true,
        snapshot: null,
      }),
    ).toBe(false);
  });

  it('does not arm or yield for blank /cc-agent/new targets', () => {
    const mainWin = fakeWindow(1);
    const targetWin = fakeWindow(2);
    const sends: unknown[] = [];

    const coordinator = new SecondaryWindowRightSidebarCoordinator({
      getLiveAppContentWindows: () => [mainWin.win, targetWin.win],
      sendToWindow: (_win, channel, payload) => sends.push({ channel, payload }),
    });

    coordinator.onSecondaryWindowOpened(targetWin.win, '/cc-agent/new?workingDir=%2Ftmp');
    expect(sends).toHaveLength(0);
    expect(coordinator.claimForSecondaryWindow(targetWin.win, 'new-session-1')).toEqual({
      reveal: false,
      snapshot: null,
    });
    expect(sends).toHaveLength(0);
  });

  it.each([
    { persistable: true, claimed: false },
    { persistable: true, claimed: true },
    { persistable: false, claimed: false },
    { persistable: false, claimed: true },
  ])('hands off a terminal draft (persistable=$persistable, already claimed=$claimed)', ({ persistable, claimed }) => {
    const source = fakeWindow(1).win;
    const target = fakeWindow(2).win;
    const sendToWindow = vi.fn();
    const coordinator = new SecondaryWindowRightSidebarCoordinator({
      getLiveAppContentWindows: () => [source, target],
      sendToWindow,
    });
    coordinator.onSecondaryWindowOpened(target, 'session-a');
    if (claimed) coordinator.claimForSecondaryWindow(target, 'session-a');

    const draft = { contextKey: 'task-and-device', submitted: false, connection: { host: 'edited-alias' } };
    const tab = { id: 'terminal-1', kind: 'terminal', state: persistable ? null : { created: false }, terminalDraft: draft };
    const snapshot = { sessionId: 'session-a', tabs: [tab], activeTabId: persistable ? null : tab.id, persistable };
    const payload = { targetWindowId: target.id, sessionId: snapshot.sessionId, reveal: true, snapshot };
    const parsed = parseRightSidebarHandoffPayload({
      ...payload,
      snapshot: { ...snapshot, tabs: [{
        ...tab,
        terminalDraft: { ...draft, ticket: 'launch-ticket', connection: { ...draft.connection, identityFile: '/private/key' } },
      }] },
    });
    expect(coordinator.receiveHandoffFromWindow(source, parsed)).toBe(true);

    if (claimed) {
      expect(sendToWindow).toHaveBeenLastCalledWith(target, SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL, payload);
    } else {
      expect(coordinator.claimForSecondaryWindow(target, snapshot.sessionId)).toEqual({ reveal: true, snapshot });
    }
  });
});

describe('secondary window right-sidebar IPC payload validation', () => {
  it('validates sessionId and rejects malformed or mismatched handoff payloads with INVALID_PARAMS', () => {
    expect(parseClaimRightSidebarSessionId('  session-1  ')).toBe('session-1');
    expect(() => parseClaimRightSidebarSessionId('')).toThrow(/INVALID_PARAMS/);
    expect(() => parseClaimRightSidebarSessionId('a'.repeat(129))).toThrow(/INVALID_PARAMS/);

    expect(
      parseRightSidebarHandoffPayload({
        targetWindowId: 5,
        sessionId: 's1',
        reveal: true,
        snapshot: {
          sessionId: 's1',
          tabs: [{ id: 't1', kind: 'file-browser', state: { path: '/a' } }],
          activeTabId: 't1',
          persistable: false,
        },
      }),
    ).toMatchObject({
      targetWindowId: 5,
      sessionId: 's1',
      reveal: true,
      snapshot: { sessionId: 's1', activeTabId: 't1', persistable: false },
    });

    // 非法 targetWindowId / 跨 session snapshot / 空的持久化快照均拒绝
    expect(() =>
      parseRightSidebarHandoffPayload({ targetWindowId: 0, sessionId: 's1', reveal: true }),
    ).toThrow(/INVALID_PARAMS/);
    expect(() =>
      parseRightSidebarHandoffPayload({
        targetWindowId: 5,
        sessionId: 's1',
        reveal: true,
        snapshot: { sessionId: 's2', tabs: [], activeTabId: null, persistable: false },
      }),
    ).toThrow(/INVALID_PARAMS/);
    expect(() =>
      parseRightSidebarHandoffPayload({
        targetWindowId: 5,
        sessionId: 's1',
        reveal: true,
        snapshot: { sessionId: 's1', tabs: [], activeTabId: null, persistable: true },
      }),
    ).toThrow(/INVALID_PARAMS/);
  });
});
