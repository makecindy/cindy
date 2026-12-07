// @vitest-environment jsdom
// #8998: exercise the real preview + production sidebar listener; existing gesture
// tests do not cover document -> window propagation. Fake time covers preview exit.
import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  __resetGlobalTabsForTest,
  addGlobalPluginTab,
  isPluginMaximizedPlacement,
  rememberPluginMaximized,
} from '@/features/right-sidebar/globalTabs';
import { _resetStore, getBucket, importTabSnapshot, subscribe as subscribeTabStore } from '@/features/right-sidebar/store';
import { MermaidLightbox } from '../../chat/MermaidLightbox';
import { TodoListCard } from '../../chat/TodoListCard';
import { useRememberedPluginMaximize } from '../useRememberedPluginMaximize';
import { useRightSidebarMaximizeEscape } from '../useRightSidebarMaximizeEscape';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>Public diagram</text></svg>';
function Layers() {
  const [maximized, setMaximized] = useState(true);
  const [preview, setPreview] = useState(true);
  useRightSidebarMaximizeEscape(maximized, () => setMaximized(false));
  return <>
    <output data-testid="maximized">{String(maximized)}</output>
    {preview && <MermaidLightbox svg={svg} onClose={() => setPreview(false)} />}
  </>;
}
function escape(target: EventTarget = document.body, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
}

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('right sidebar Escape ownership', () => {
  it('closes only Mermaid, retains maximize during exit, then exits on the next press', () => {
    vi.useFakeTimers();
    render(<Layers />);
    const overlay = document.querySelector('[data-mermaid-lightbox-overlay]')!;
    expect(escape(overlay).defaultPrevented).toBe(true);
    expect(screen.getByTestId('maximized').textContent).toBe('true');
    act(() => { vi.advanceTimersByTime(199); });
    escape(overlay);
    expect(screen.getByTestId('maximized').textContent).toBe('true');
    act(() => { vi.advanceTimersByTime(1); });
    expect(document.querySelector('[data-mermaid-lightbox-overlay]')).toBeNull();
    expect(escape().defaultPrevented).toBe(true);
    expect(screen.getByTestId('maximized').textContent).toBe('false');
  });

  // #12437: the production sidebar listener must receive Escape while CSS hides
  // the still-mounted plan. jsdom needs a fixture for native CSS visibility.
  it('exits sidebar maximize before closing the display-hidden pinned plan', () => {
    function Layout() {
      const [maximized, setMaximized] = useState(false);
      useRightSidebarMaximizeEscape(maximized, () => setMaximized(false));
      return (
        <>
          <main style={{ display: maximized ? 'none' : undefined }}>
            <TodoListCard todos={[{ content: 'Check sidebar', status: 'in_progress' }]} />
          </main>
          <button onClick={() => setMaximized(true)}>Maximize sidebar</button>
        </>
      );
    }
    const { container } = render(<Layout />);
    const main = container.querySelector('main')!;
    const plan = main.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    const card = plan.closest('[data-plan-pill-anchor]')!.parentElement!;
    Object.defineProperty(card, 'checkVisibility', {
      value: () => getComputedStyle(main).display !== 'none',
    });
    fireEvent.click(plan);
    fireEvent.click(screen.getByRole('button', { name: 'Maximize sidebar' }), { detail: 0 });
    expect(main.style.display).toBe('none');

    escape();
    expect(main.style.display).toBe('');
    expect(plan.getAttribute('aria-expanded')).toBe('true');

    escape();
    expect(plan.getAttribute('aria-expanded')).toBe('false');
  });

  it('consumes standalone maximize Escape and removes its listener on disable/unmount', () => {
    const onExit = vi.fn();
    const hook = renderHook(({ enabled }) => useRightSidebarMaximizeEscape(enabled, onExit), { initialProps: { enabled: true } });
    expect(escape().defaultPrevented).toBe(true);
    expect(onExit).toHaveBeenCalledTimes(1);
    hook.rerender({ enabled: false });
    expect(escape().defaultPrevented).toBe(false);
    hook.unmount();
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('does not take an already-consumed Escape or cancel editing', () => {
    const onExit = vi.fn();
    renderHook(() => useRightSidebarMaximizeEscape(true, onExit));
    const claimed = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    claimed.preventDefault();
    act(() => { document.body.dispatchEvent(claimed); });
    const input = document.createElement('input');
    document.body.append(input);
    escape(input);
    input.remove();
    expect(onExit).not.toHaveBeenCalled();
  });

  it.each(['data-lightbox-layer', 'data-morph-side', 'modal-dialog'])('yields to a mounted foreground %s even before it consumes the key', (attribute) => {
    const onExit = vi.fn();
    renderHook(() => useRightSidebarMaximizeEscape(true, onExit));
    const foreground = document.createElement('div');
    if (attribute === 'modal-dialog') {
      foreground.setAttribute('role', 'dialog');
      foreground.setAttribute('aria-modal', 'true');
    } else foreground.setAttribute(attribute, '');
    document.body.append(foreground);
    try {
      escape();
      expect(onExit).not.toHaveBeenCalled();
    } finally { foreground.remove(); }
  });

  it('does not treat a persistent non-modal dialog as a blocking layer', () => {
    const onExit = vi.fn();
    renderHook(() => useRightSidebarMaximizeEscape(true, onExit));
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.append(dialog);
    try {
      escape();
      expect(onExit).toHaveBeenCalledTimes(1);
    } finally { dialog.remove(); }
  });

  it.each([{ repeat: true }, { isComposing: true }, { ctrlKey: true }])('ignores held, composing or modified Escape %j', (init) => {
    const onExit = vi.fn();
    renderHook(() => useRightSidebarMaximizeEscape(true, onExit));
    escape(document.body, init);
    expect(onExit).not.toHaveBeenCalled();
  });

  it('leaves Mermaid open for a consumed key or a newer lightbox', () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    render(<MermaidLightbox svg={svg} onClose={onClose} />);
    const claimed = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    claimed.preventDefault();
    act(() => { document.body.dispatchEvent(claimed); });
    const foreground = document.createElement('div');
    foreground.setAttribute('data-lightbox-layer', '');
    document.body.append(foreground);
    try {
      escape(foreground);
      act(() => { vi.advanceTimersByTime(200); });
      expect(onClose).not.toHaveBeenCalled();
    } finally { foreground.remove(); }
  });
});

// 测试价值
// - 生产入口与可观察结果:useRememberedPluginMaximize + useRightSidebarMaximizeEscape(MainLayout
//   同款组合)与真实 globalTabs localStorage;可观察的是插件页签被用户最大化后,换任务 / 重启再成为
//   当前页签时自动最大化,侧栏收起期间不抢,用户按 Esc 还原后不再自动最大化。
// - Bug / 规则依据:用户反馈插件右侧页签每次换任务都要重新点全屏(2026-11-30)。
// - 现有覆盖缺口:原最大化态只在内存,上方用例只覆盖 Esc 归属,不覆盖跨任务记忆。
// - 最小失败输入:插件全局页签 g_castle,点最大化 → 卸载重挂(读回存档)→ 再选中该页签。
// - tier:unit(jsdom localStorage)。
describe('plugin tab maximize memory', () => {
  // 与 RightSidebarShell 相同的上报时序:当前页签在子组件 effect 里上报(早于父级 effect);
  // 任务页签未加载完时先落在全局页签上,加载完换成任务自己的激活页签。
  function ActiveTabReporter({ sessionId, tabId, onChange }: {
    sessionId: string | null;
    tabId: string | null;
    onChange: (tabId: string | null) => void;
  }) {
    const bucket = useSyncExternalStore(subscribeTabStore, () => getBucket(sessionId));
    const active = bucket.hydrated && bucket.activeTabId ? bucket.activeTabId : tabId;
    useEffect(() => { onChange(active); }, [active, onChange]);
    return null;
  }
  function Harness({ tabId, canMaximize, sessionId = null }: {
    tabId: string | null;
    canMaximize: boolean;
    sessionId?: string | null;
  }) {
    const [maximized, setMaximized] = useState(false);
    const memory = useRememberedPluginMaximize({ sessionId, maximized, setMaximized,
      sidebarPresent: true, collapsed: !canMaximize,
    });
    useRightSidebarMaximizeEscape(maximized, memory.exitMaximize);
    return <>
      <ActiveTabReporter sessionId={sessionId} tabId={tabId} onChange={memory.onActiveTabChange} />
      <output data-testid="plugin-maximized">{String(maximized)}</output>
      <button type="button" onClick={memory.toggleMaximize}>toggle</button>
    </>;
  }
  const shown = () => screen.getByTestId('plugin-maximized').textContent;

  // PR #14107 review:任务页签加载期间 Shell 暂把全局插件页当当前页签,不能据此最大化,
  // 否则加载出的内置页签被留在最大化里。最小输入:有记忆的全局页 + 未加载的任务桶。
  it('waits for the task tabs to load before restoring a remembered maximize', () => {
    window.localStorage.clear();
    __resetGlobalTabsForTest();
    _resetStore();
    setDataOwnerGeneration('owner-a', 1);
    const tabId = addGlobalPluginTab('castle')!.id;
    rememberPluginMaximized('castle', true);

    const view = render(<Harness tabId={tabId} sessionId="s1" canMaximize />);
    expect(shown()).toBe('false');
    act(() => {
      importTabSnapshot({
        sessionId: 's1',
        tabs: [{ id: 'files-1', kind: 'file-browser', state: {} }],
        activeTabId: 'files-1',
        persistable: false,
      });
    });
    expect(shown()).toBe('false');
    view.unmount();

    // 任务没有自己的页签时全局插件页仍是当前页签:加载完成后照常恢复。
    render(<Harness tabId={tabId} sessionId="s2" canMaximize />);
    expect(shown()).toBe('false');
    act(() => {
      importTabSnapshot({ sessionId: 's2', tabs: [], activeTabId: null, persistable: false });
    });
    expect(shown()).toBe('true');
    _resetStore();
    __resetGlobalTabsForTest();
    window.localStorage.clear();
  });

  it('restores a user-maximized plugin tab after remount and forgets it on Escape', () => {
    window.localStorage.clear();
    __resetGlobalTabsForTest();
    setDataOwnerGeneration('owner-a', 1);
    const tabId = addGlobalPluginTab('castle')!.id;

    const first = render(<Harness tabId={tabId} canMaximize />);
    expect(shown()).toBe('false');
    fireEvent.click(screen.getByText('toggle'));
    expect(shown()).toBe('true');
    first.unmount();

    // 换任务 / 重启:内存态丢失,只剩存档;侧栏收起时不自动最大化,展开后恢复。
    __resetGlobalTabsForTest();
    const second = render(<Harness tabId={tabId} canMaximize={false} />);
    expect(shown()).toBe('false');
    second.rerender(<Harness tabId={tabId} canMaximize />);
    expect(shown()).toBe('true');

    // 用户亲手还原(Esc)= 忘掉;切走再切回不再自动最大化。
    escape();
    expect(shown()).toBe('false');
    expect(isPluginMaximizedPlacement('castle')).toBe(false);
    second.rerender(<Harness tabId={null} canMaximize />);
    second.rerender(<Harness tabId={tabId} canMaximize />);
    expect(shown()).toBe('false');

    // 非插件页签上点最大化不写任何插件记忆。
    second.rerender(<Harness tabId="file-browser-1" canMaximize />);
    fireEvent.click(screen.getByText('toggle'));
    expect(shown()).toBe('true');
    expect(isPluginMaximizedPlacement('castle')).toBe(false);
    __resetGlobalTabsForTest();
    window.localStorage.clear();
  });
});
