/**
 * secondaryWindowRightSidebarHandoff.test.ts
 * ---------------------------------------------------------------------------
 * 测试价值:
 * - 生产入口与可观察结果: yieldRightSidebarToSecondaryWindow / applySecondaryWindowRightSidebarHandoff；
 *   验证老窗口正开着目标任务右侧栏时会保留展开偏好（不覆写 collapsed=true）、释放该任务的
 *   browser webview 与 terminal PTY、退出最大化、关闭老窗口右侧栏并回传非持久化快照；新窗口
 *   收到交接后按当前是否已落地该 session 立即展开或登记待展开，并导入快照。
 * - Bug／规则依据: 任务在新窗口中打开时右侧栏无缝迁移到新窗口且老窗口同步关闭，避免双窗口争夺
 *   webview/PTY 或因老窗口关闭把任务偏好误写回折叠。
 * - 现有覆盖缺口: 新增 renderer 侧右侧栏移交辅助逻辑，此前无测试覆盖。
 * - 最小失败输入: 纯依赖注入调用。
 * - tier: unit。
 */

import { describe, expect, it, vi } from 'vitest';

import {
  applySecondaryWindowRightSidebarHandoff,
  yieldRightSidebarToSecondaryWindow,
  type YieldRightSidebarDeps,
} from '../secondaryWindowRightSidebarHandoff';

function makeYieldDeps(overrides?: Partial<YieldRightSidebarDeps>) {
  const deps: YieldRightSidebarDeps = {
    currentSessionId: 'session-1',
    isCollapsed: false,
    isDetached: false,
    getTabSnapshot: vi.fn(() => null),
    getSessionTabs: vi.fn(() => [
      { id: 'browser-1', kind: 'web-browser' },
      { id: 'term-1', kind: 'terminal' },
      { id: 'files-1', kind: 'file-browser' },
    ]),
    releaseBrowserWebview: vi.fn(),
    markTerminalPtyDetached: vi.fn(),
    ensurePersistedExpanded: vi.fn(),
    exitMaximize: vi.fn(),
    collapseSidebarVisually: vi.fn(),
    sendHandoff: vi.fn(),
    ...overrides,
  };
  return deps;
}

describe('yieldRightSidebarToSecondaryWindow', () => {
  it('closes matching open sidebar without overwriting collapsed preference, releases resources, and sends handoff', () => {
    const snapshot = {
      sessionId: 'session-1',
      tabs: [{ id: 'browser-1', kind: 'web-browser', state: { url: 'https://example.com' } }],
      activeTabId: 'browser-1',
      persistable: false as const,
    };
    const deps = makeYieldDeps({
      getTabSnapshot: vi.fn(() => snapshot),
    });

    const yielded = yieldRightSidebarToSecondaryWindow(
      { sessionId: 'session-1', targetWindowId: 42 },
      deps,
    );

    expect(yielded).toBe(true);
    expect(deps.ensurePersistedExpanded).toHaveBeenCalledExactlyOnceWith('session-1');
    expect(deps.releaseBrowserWebview).toHaveBeenCalledWith('browser-1');
    expect(deps.releaseBrowserWebview).toHaveBeenCalledWith('term-1');
    expect(deps.releaseBrowserWebview).toHaveBeenCalledWith('files-1');
    expect(deps.markTerminalPtyDetached).toHaveBeenCalledExactlyOnceWith('term-1');
    expect(deps.exitMaximize).toHaveBeenCalledOnce();
    expect(deps.collapseSidebarVisually).toHaveBeenCalledOnce();
    expect(deps.sendHandoff).toHaveBeenCalledExactlyOnceWith({
      targetWindowId: 42,
      sessionId: 'session-1',
      reveal: true,
      snapshot,
    });
  });

  it('ignores yield when collapsed, detached, or viewing another session', () => {
    for (const overrides of [
      { isCollapsed: true },
      { isDetached: true },
      { currentSessionId: 'session-other' },
      { currentSessionId: null },
    ] satisfies Array<Partial<YieldRightSidebarDeps>>) {
      const deps = makeYieldDeps(overrides);
      expect(
        yieldRightSidebarToSecondaryWindow({ sessionId: 'session-1', targetWindowId: 9 }, deps),
      ).toBe(false);
      expect(deps.collapseSidebarVisually).not.toHaveBeenCalled();
      expect(deps.sendHandoff).not.toHaveBeenCalled();
    }
  });
});

describe('applySecondaryWindowRightSidebarHandoff', () => {
  it('imports snapshot and reveals immediately when already on the target session', () => {
    const snapshot = {
      sessionId: 'session-1',
      tabs: [{ id: 't1', kind: 'web-browser', state: {} }],
      activeTabId: 't1',
      persistable: false as const,
    };
    const importTabSnapshot = vi.fn();
    const revealCurrentSessionSidebar = vi.fn();
    const rememberPendingReveal = vi.fn();

    applySecondaryWindowRightSidebarHandoff(
      'session-1',
      { reveal: true, snapshot },
      {
        currentSessionId: 'session-1',
        importTabSnapshot,
        revealCurrentSessionSidebar,
        rememberPendingReveal,
      },
    );

    expect(importTabSnapshot).toHaveBeenCalledExactlyOnceWith(snapshot);
    expect(revealCurrentSessionSidebar).toHaveBeenCalledExactlyOnceWith('session-1');
    expect(rememberPendingReveal).not.toHaveBeenCalled();
  });

  it('queues pending reveal when handoff arrives before the target session is declared', () => {
    const importTabSnapshot = vi.fn();
    const revealCurrentSessionSidebar = vi.fn();
    const rememberPendingReveal = vi.fn();

    applySecondaryWindowRightSidebarHandoff(
      'session-1',
      { reveal: true, snapshot: null },
      {
        currentSessionId: null,
        importTabSnapshot,
        revealCurrentSessionSidebar,
        rememberPendingReveal,
      },
    );

    expect(importTabSnapshot).not.toHaveBeenCalled();
    expect(revealCurrentSessionSidebar).not.toHaveBeenCalled();
    expect(rememberPendingReveal).toHaveBeenCalledExactlyOnceWith('session-1');
  });
});
