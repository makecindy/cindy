// @vitest-environment jsdom
// #8998: exercise the real preview + production sidebar listener; existing gesture
// tests do not cover document -> window propagation. Fake time covers preview exit.
import React, { useEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  __resetGlobalTabsForTest,
  addGlobalPluginTab,
  isPluginMaximizedPlacement,
} from '@/features/right-sidebar/globalTabs';
import { MermaidLightbox } from '../../chat/MermaidLightbox';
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
  function Harness({ tabId, canMaximize }: { tabId: string | null; canMaximize: boolean }) {
    const [maximized, setMaximized] = useState(false);
    const memory = useRememberedPluginMaximize({ sessionId: null, maximized, setMaximized, canMaximize });
    const { onActiveTabChange } = memory;
    useEffect(() => { onActiveTabChange(tabId); }, [onActiveTabChange, tabId]);
    useRightSidebarMaximizeEscape(maximized, memory.exitMaximize);
    return <>
      <output data-testid="plugin-maximized">{String(maximized)}</output>
      <button type="button" onClick={memory.toggleMaximize}>toggle</button>
    </>;
  }
  const shown = () => screen.getByTestId('plugin-maximized').textContent;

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
