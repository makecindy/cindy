/**
 * Regression coverage for the Plugin detail sticky top bar.
 *
 * 这条顶栏是 mac 上插件详情页的窗口拖拽区(通用 ContentHeader 在「侧栏展开 +
 * 无注入内容 + 无右栏」时整条隐藏);Windows / Linux 的通用 header 常驻,拖拽
 * 区归它。本文件锁住这个平台分流与顶栏的吸顶几何。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 * @vitest-environment jsdom
 */

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PluginDetailTopBar, usePluginDetailScrolled } from '../PluginDetailTopBar';

function appRegionOf(element: HTMLElement): string {
  return (
    (element.style as CSSStyleDeclaration & { WebkitAppRegion?: string }).WebkitAppRegion ?? ''
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, 'electronAPI');
});

function stubPlatform(platform: 'darwin' | 'win32' | 'linux') {
  vi.stubGlobal('electronAPI', {
    platform,
    getFullscreenState: () => Promise.resolve(false),
    onFullscreenChange: () => () => {},
  });
}

function Harness({ onBack = () => {} }: { onBack?: () => void }) {
  const { scrolled, onScroll } = usePluginDetailScrolled();
  return (
    <main data-testid="scroll-frame" onScroll={onScroll}>
      <PluginDetailTopBar label="Back" onBack={onBack} scrolled={scrolled} />
    </main>
  );
}

describe('PluginDetailTopBar', () => {
  it('returns to the owning list when Escape is pressed', () => {
    stubPlatform('darwin');
    const onBack = vi.fn();

    render(<Harness onBack={onBack} />);

    const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    document.dispatchEvent(event);

    expect(onBack).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('leaves Escape to editable controls, modifiers, and consumed events', () => {
    stubPlatform('darwin');
    const onBack = vi.fn();
    render(<Harness onBack={onBack} />);

    fireEvent.keyDown(document, { key: 'Escape', metaKey: true });

    const input = document.createElement('input');
    document.body.appendChild(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    input.remove();

    const consumed = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    consumed.preventDefault();
    document.dispatchEvent(consumed);

    expect(onBack).not.toHaveBeenCalled();
  });

  it.each(['altKey', 'ctrlKey', 'metaKey', 'shiftKey', 'isComposing', 'repeat'])(
    'does not navigate back when Escape carries %s',
    (flag) => {
      const onBack = vi.fn();
      render(<Harness onBack={onBack} />);

      fireEvent.keyDown(document, { key: 'Escape', [flag]: true });

      expect(onBack).not.toHaveBeenCalled();
    },
  );

  it('lets a nested surface stop Escape before it reaches the detail listener', () => {
    const onBack = vi.fn();
    render(
      <div onKeyDown={(event) => event.stopPropagation()}>
        <Harness onBack={onBack} />
        <button>Nested surface</button>
      </div>,
    );

    fireEvent.keyDown(screen.getByRole('button', { name: 'Nested surface' }), { key: 'Escape' });

    expect(onBack).not.toHaveBeenCalled();
  });

  it('carries the window drag region on macOS and keeps the back button clickable', () => {
    stubPlatform('darwin');
    const onBack = vi.fn();

    render(<Harness onBack={onBack} />);

    const bar = screen.getByTestId('plugin-detail-top-bar');
    expect(appRegionOf(bar)).toBe('drag');

    const back = screen.getByRole('button', { name: 'Back' });
    expect(bar.contains(back)).toBe(true);
    expect(appRegionOf(back)).toBe('no-drag');

    fireEvent.click(back);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it.each(['win32', 'linux'] as const)(
    'leaves the drag region to the shared ContentHeader on %s',
    (platform) => {
      stubPlatform(platform);

      render(<Harness />);

      const bar = screen.getByTestId('plugin-detail-top-bar');
      expect(appRegionOf(bar)).toBe('');
    },
  );

  it.each(['win32', 'linux'] as const)(
    'leaves the top separator to the shared ContentHeader on %s',
    (platform) => {
      stubPlatform(platform);

      render(<Harness />);

      const bar = screen.getByTestId('plugin-detail-top-bar');
      expect(bar.className).not.toContain('after:');

      const frame = screen.getByTestId('scroll-frame');
      Object.defineProperty(frame, 'scrollTop', { value: 24, configurable: true });
      fireEvent.scroll(frame);
      expect(bar.className).toContain('bg-[var(--surface)]');
      expect(bar.className).not.toContain('after:');
    },
  );

  it.each(['darwin', 'win32', 'linux'] as const)('sticks to the top on %s', (platform) => {
    stubPlatform(platform);

    render(<Harness />);

    const bar = screen.getByTestId('plugin-detail-top-bar');
    expect(bar.className).toContain('sticky');

    const frame = screen.getByTestId('scroll-frame');
    Object.defineProperty(frame, 'scrollTop', { value: 24, configurable: true });
    fireEvent.scroll(frame);
    expect(bar.className).toContain('bg-[var(--surface)]');
  });

  it('matches the catalog header height at regular pane widths', () => {
    stubPlatform('darwin');

    render(<Harness />);

    const frame = screen.getByTestId('plugin-detail-top-bar').firstElementChild;
    expect(frame?.className).toContain('h-[calc(var(--space-16)+var(--space-1))]');
    expect(frame?.className).toContain('items-center');
  });

  it('turns opaque only after the frame leaves the top', () => {
    stubPlatform('darwin');

    render(<Harness />);

    const bar = screen.getByTestId('plugin-detail-top-bar');
    expect(bar.className).toContain('bg-transparent');
    expect(bar.className).toContain('after:opacity-0');

    const frame = screen.getByTestId('scroll-frame');
    Object.defineProperty(frame, 'scrollTop', { value: 24, configurable: true });
    fireEvent.scroll(frame);

    expect(bar.className).toContain('bg-[var(--surface)]');
    expect(bar.className).toContain('after:opacity-100');

    Object.defineProperty(frame, 'scrollTop', { value: 0, configurable: true });
    fireEvent.scroll(frame);
    expect(bar.className).toContain('bg-transparent');
  });
});
