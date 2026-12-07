// @vitest-environment jsdom
/**
 * MarkdownOutline.test.tsx
 *
 * 测试价值
 * - 生产入口与可观察结果：`FileBodyView` + `MarkdownOutlinePanel` 真实组件挂载；
 *   验证宽栏自动停靠大纲、窄栏浮层切换、点击标题调用 `scrollToLine`、滚动同步高亮、
 *   编辑防抖更新与非 Markdown 文件不误显。
 * - Bug／规则依据：DESIGN.md §5/§6（宽栏 1px 分隔、窄栏不挤占正文宽度）、
 *   `FileBodyView` 跨右侧栏与文档模式共用入口。
 * - 现有覆盖缺口：此前 `FileBodyView` 仅有电子表格与预览测试，无 Markdown 大纲集成验证。
 * - 最小失败输入：宽容器 3 标题文档未自动展开、点击大纲项未触发 `scrollToLine` 或窄栏未收起浮层。
 * - tier：unit（jsdom + 注入轻量 `PlaintextEditor` stub 与可控 `ResizeObserver`）。
 */

import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { useRightSidebarMaximizeEscape } from '@/components/layout/useRightSidebarMaximizeEscape';
import { FileBodyView } from '../FileBodyView';

const scrollToLineSpy = vi.fn();
let capturedOnScroll: ((top: number, line: number | null, offset: number | null) => void) | undefined;
let capturedOnChange: ((value: string) => void) | undefined;

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => {
        const labels: Record<string, string> = {
          'ccAgent.workdirBrowse.fileBody.outline.title': '大纲',
          'ccAgent.workdirBrowse.fileBody.outline.ariaLabel': '文档大纲',
          'ccAgent.workdirBrowse.fileBody.outline.toggleAria': '切换文档大纲',
          'ccAgent.workdirBrowse.fileBody.outline.showTooltip': '显示大纲',
          'ccAgent.workdirBrowse.fileBody.outline.hideTooltip': '收起大纲',
        };
        return labels[key] ?? key;
      },
    }),
  };
});

vi.mock('@/components/markdown/PlaintextEditor', async () => {
  const React = await import('react');
  return {
    PlaintextEditor: React.forwardRef(function MockPlaintextEditor(
      props: {
        initialValue: string;
        onScroll?: (top: number, line: number | null, offset: number | null) => void;
        onChange?: (value: string) => void;
      },
      ref: React.ForwardedRef<unknown>,
    ) {
      capturedOnScroll = props.onScroll;
      capturedOnChange = props.onChange;
      React.useImperativeHandle(ref, () => ({
        getValue: () => props.initialValue,
        setValue: () => undefined,
        scrollToLine: scrollToLineSpy,
        getViewportTopLine: () => 1,
        getSelectionText: () => null,
        getSelectionLineRange: () => null,
        insertMarkdownTableAt: () => undefined,
        search: {
          findAll: () => 0,
          setActive: () => undefined,
          clear: () => undefined,
          indexOfLine: () => 0,
        },
      }));
      return <textarea data-testid="mock-plaintext-editor" defaultValue={props.initialValue} />;
    }),
  };
});

let mockClientWidth = 900;
const resizeCallbacks = new Set<() => void>();

class MockResizeObserver {
  private readonly cb: () => void;
  constructor(cb: () => void) {
    this.cb = cb;
  }
  observe() {
    resizeCallbacks.add(this.cb);
  }
  disconnect() {
    resizeCallbacks.delete(this.cb);
  }
}

const THREE_HEADINGS_MD = [
  '# Overview',
  'Intro paragraph.',
  '## Architecture',
  'Details here.',
  '### Sync Flow',
  'More details.',
].join('\n');

describe('FileBodyView Markdown outline', () => {
  const origResizeObserver = globalThis.ResizeObserver;
  const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');

  beforeEach(() => {
    scrollToLineSpy.mockClear();
    capturedOnScroll = undefined;
    capturedOnChange = undefined;
    mockClientWidth = 900;
    resizeCallbacks.clear();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => mockClientWidth,
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    globalThis.ResizeObserver = origResizeObserver;
    if (origClientWidth) {
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth);
    }
  });

  it('auto-docks rail on wide pane (>=3 headings), jumps on click, tracks scroll, and toggles collapse', () => {
    render(
      <FileBodyView
        workdir="/repo"
        relPath="docs/guide.md"
        content={{ kind: 'text', relPath: 'docs/guide.md', content: THREE_HEADINGS_MD, size: 120, mtimeMs: 1, truncated: false }}
      />,
    );

    const panel = screen.getByTestId('markdown-outline-panel');
    expect(panel.getAttribute('data-variant')).toBe('rail');
    expect(screen.queryByTestId('markdown-outline-toggle')).toBeNull();
    expect(panel.parentElement?.getAttribute('data-outline-toggle')).toBeNull();

    const overviewBtn = screen.getByRole('button', { name: 'Overview' });
    const syncFlowBtn = screen.getByRole('button', { name: 'Sync Flow' });
    expect(overviewBtn.getAttribute('aria-current')).toBe('location');

    fireEvent.click(syncFlowBtn);
    expect(scrollToLineSpy).toHaveBeenCalledWith(5);
    expect(syncFlowBtn.getAttribute('aria-current')).toBe('location');

    act(() => {
      capturedOnScroll?.(120, 3, 0);
    });
    expect(screen.getByRole('button', { name: 'Architecture' }).getAttribute('aria-current')).toBe('location');

    fireEvent.click(screen.getByRole('button', { name: '收起大纲' }));
    expect(screen.queryByTestId('markdown-outline-panel')).toBeNull();

    const toggleBtn = screen.getByTestId('markdown-outline-toggle');
    fireEvent.click(toggleBtn);
    expect(screen.getByTestId('markdown-outline-panel').getAttribute('data-variant')).toBe('rail');
  });

  it('uses popover mode on narrow pane and closes on heading click or Escape', async () => {
    mockClientWidth = 480;
    render(
      <FileBodyView
        workdir="/repo"
        relPath="docs/guide.md"
        content={{ kind: 'text', relPath: 'docs/guide.md', content: THREE_HEADINGS_MD, size: 120, mtimeMs: 1, truncated: false }}
      />,
    );

    expect(screen.queryByTestId('markdown-outline-panel')).toBeNull();
    const toggleBtn = screen.getByTestId('markdown-outline-toggle');
    expect(toggleBtn.closest('[data-outline-toggle="true"]')).toBeTruthy();

    fireEvent.click(toggleBtn);
    const popover = screen.getByTestId('markdown-outline-panel');
    expect(popover.getAttribute('data-variant')).toBe('popover');

    fireEvent.click(screen.getByRole('button', { name: 'Architecture' }));
    expect(scrollToLineSpy).toHaveBeenCalledWith(3);
    expect(screen.queryByTestId('markdown-outline-panel')).toBeNull();

    act(() => {
      toggleBtn.focus();
    });
    fireEvent.click(toggleBtn);
    const reopened = screen.getByTestId('markdown-outline-panel');
    expect(reopened).toBeTruthy();
    // 打开浮层后焦点自动移入大纲按钮（避免 Tab 落入 CodeMirror 触发 indentWithTab）。
    expect(reopened.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(document.activeElement ?? document, { key: 'Escape' });
    expect(screen.queryByTestId('markdown-outline-panel')).toBeNull();
    // 关闭浮层后焦点回到触发按钮（Radix FocusScope 在卸载后下一 tick 恢复焦点）。
    await waitFor(() => {
      expect(document.activeElement).toBe(toggleBtn);
    });
  });

  it('closes popover and releases Escape capture when hidden via keyboard tab switch', () => {
    mockClientWidth = 480;
    const content = {
      kind: 'text' as const,
      relPath: 'docs/guide.md',
      content: THREE_HEADINGS_MD,
      size: 120,
      mtimeMs: 1,
      truncated: false,
    };

    let setHostVisible: ((next: boolean) => void) | undefined;
    function TabSwitchHost() {
      const [tabVisible, setTabVisible] = useState(true);
      setHostVisible = setTabVisible;
      useEffect(() => {
        const onTabNext = (event: KeyboardEvent) => {
          if (event.key === ']' && event.metaKey && event.shiftKey) {
            setTabVisible(false);
          }
        };
        window.addEventListener('keydown', onTabNext);
        return () => window.removeEventListener('keydown', onTabNext);
      }, []);
      return (
        <FileBodyView
          workdir="/repo"
          relPath="docs/guide.md"
          content={content}
          visible={tabVisible}
        />
      );
    }

    render(<TabSwitchHost />);

    // 窄栏展开大纲浮层后，经键盘切换标签使当前 FileBodyView 保留挂载但变为不可见。
    fireEvent.click(screen.getByTestId('markdown-outline-toggle'));
    expect(screen.getByTestId('markdown-outline-panel').getAttribute('data-variant')).toBe('popover');

    fireEvent.keyDown(window, { key: ']', metaKey: true, shiftKey: true });
    expect(screen.queryByTestId('markdown-outline-panel')).toBeNull();

    // 隐藏态不得继续捕获或阻止 Escape，前景监听应原样收到按键。
    const foregroundEscapeSpy = vi.fn();
    window.addEventListener('keydown', foregroundEscapeSpy);
    try {
      const escapeEvent = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(escapeEvent);
      expect(escapeEvent.defaultPrevented).toBe(false);
      expect(foregroundEscapeSpy).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', foregroundEscapeSpy);
    }

    // 切回原标签时，已关闭的临时浮层不自动重开。
    act(() => {
      setHostVisible?.(true);
    });
    expect(screen.queryByTestId('markdown-outline-panel')).toBeNull();
  });

  it('yields Escape to foreground modal dialogs and menus while remaining dismissible over nonmodal find bar', () => {
    mockClientWidth = 480;
    render(
      <FileBodyView
        workdir="/repo"
        relPath="docs/guide.md"
        content={{ kind: 'text', relPath: 'docs/guide.md', content: THREE_HEADINGS_MD, size: 120, mtimeMs: 1, truncated: false }}
      />,
    );

    fireEvent.click(screen.getByTestId('markdown-outline-toggle'));
    expect(screen.getByTestId('markdown-outline-panel')).toBeTruthy();

    // 1. 前景模态弹窗（如 Cmd/Ctrl+K 命令面板）打开时，Escape 交由前景处理且不关闭底层大纲。
    const foregroundDialog = document.createElement('div');
    foregroundDialog.setAttribute('role', 'dialog');
    foregroundDialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(foregroundDialog);

    const dialogEscapeSpy = vi.fn();
    document.addEventListener('keydown', dialogEscapeSpy);
    try {
      fireEvent.keyDown(foregroundDialog, { key: 'Escape' });
      expect(dialogEscapeSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('markdown-outline-panel')).toBeTruthy();
    } finally {
      document.removeEventListener('keydown', dialogEscapeSpy);
      foregroundDialog.remove();
    }

    // 2. Shift+F10 键盘打开的前景菜单（role="menu"）打开时，同样不关闭底层大纲。
    const foregroundMenu = document.createElement('div');
    foregroundMenu.setAttribute('role', 'menu');
    const menuItem = document.createElement('div');
    menuItem.setAttribute('role', 'menuitem');
    foregroundMenu.appendChild(menuItem);
    document.body.appendChild(foregroundMenu);

    const menuEscapeSpy = vi.fn();
    document.addEventListener('keydown', menuEscapeSpy);
    try {
      fireEvent.keyDown(menuItem, { key: 'Escape' });
      expect(menuEscapeSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('markdown-outline-panel')).toBeTruthy();
    } finally {
      document.removeEventListener('keydown', menuEscapeSpy);
      foregroundMenu.remove();
    }

    // 3. 非模态 FindInPageBar（role="dialog" 且无 aria-modal="true"）存在时，Escape 仍能关闭大纲浮层。
    const nonModalFindBar = document.createElement('div');
    nonModalFindBar.setAttribute('role', 'dialog');
    document.body.appendChild(nonModalFindBar);
    try {
      fireEvent.keyDown(document.activeElement ?? document, { key: 'Escape' });
      expect(screen.queryByTestId('markdown-outline-panel')).toBeNull();
    } finally {
      nonModalFindBar.remove();
    }
  });

  it('dismisses outline popover on Escape before restoring a maximized right sidebar', () => {
    mockClientWidth = 480;
    const exitMaximizeSpy = vi.fn();

    function MaximizedSidebarHost() {
      useRightSidebarMaximizeEscape(true, exitMaximizeSpy);
      return (
        <FileBodyView
          workdir="/repo"
          relPath="docs/guide.md"
          content={{ kind: 'text', relPath: 'docs/guide.md', content: THREE_HEADINGS_MD, size: 120, mtimeMs: 1, truncated: false }}
        />
      );
    }

    render(<MaximizedSidebarHost />);

    fireEvent.click(screen.getByTestId('markdown-outline-toggle'));
    const panel = screen.getByTestId('markdown-outline-panel');
    expect(panel.closest('[data-radix-popper-content-wrapper]')).toBeTruthy();

    fireEvent.keyDown(document.activeElement ?? panel, { key: 'Escape' });
    expect(screen.queryByTestId('markdown-outline-panel')).toBeNull();
    expect(exitMaximizeSpy).not.toHaveBeenCalled();
  });

  it('gates auto-dock on heading count, updates live on debounced edits, and hides for non-markdown', () => {
    vi.useFakeTimers();
    const twoHeadings = '# Alpha\ntext\n## Beta\n';
    const { rerender } = render(
      <FileBodyView
        workdir="/repo"
        relPath="README.md"
        content={{ kind: 'text', relPath: 'README.md', content: twoHeadings, size: 40, mtimeMs: 1, truncated: false }}
      />,
    );

    // 2 个标题不自动停靠，但提供切换按钮；编辑新增第 3 个标题后经防抖自动展开。
    expect(screen.queryByTestId('markdown-outline-panel')).toBeNull();
    expect(screen.getByTestId('markdown-outline-toggle')).toBeTruthy();

    act(() => {
      capturedOnChange?.(`${twoHeadings}\n### Gamma\n`);
      vi.advanceTimersByTime(160);
    });
    expect(screen.getByTestId('markdown-outline-panel')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Gamma' })).toBeTruthy();

    // 切到代码文件后不再显示大纲或按钮。
    rerender(
      <FileBodyView
        workdir="/repo"
        relPath="src/index.ts"
        content={{ kind: 'text', relPath: 'src/index.ts', content: '# not markdown\n## still not\n### nope', size: 40, mtimeMs: 1, truncated: false }}
      />,
    );
    expect(screen.queryByTestId('markdown-outline-panel')).toBeNull();
    expect(screen.queryByTestId('markdown-outline-toggle')).toBeNull();
  });
});
