// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatLayoutPreference } from '../useChatLayoutPreference';
import { useProportionalWidth } from '../useProportionalWidth';

const BREAKPOINTS = [560, 600, 700] as const;

describe('useProportionalWidth resize hot path', () => {
  let measuredWidth = 1_000;
  let notifyResize: ResizeObserverCallback | null = null;

  beforeEach(() => {
    measuredWidth = 1_000;
    localStorage.clear();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          width: measuredWidth,
          height: 0,
          top: 0,
          right: measuredWidth,
          bottom: 0,
          left: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect,
    );
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          notifyResize = callback;
        }
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('updates inherited CSS widths continuously but rerenders only across discrete bands', () => {
    let renders = 0;
    let latestBand = -1;
    let latestCompact = false;

    function Harness() {
      const width = useProportionalWidth(914, { responsiveBreakpoints: BREAKPOINTS });
      renders += 1;
      latestBand = width.inputWidthBand;
      latestCompact = width.isCompact;
      return <div ref={width.containerRef} data-testid="container" />;
    }

    const view = render(<Harness />);
    const container = view.getByTestId('container');
    const initialRenderCount = renders;
    expect(container.style.getPropertyValue('--cindy-message-width')).toBe('900px');
    expect(container.style.getPropertyValue('--cindy-input-width')).toBe('920px');
    expect(container.style.getPropertyValue('--cindy-input-half-width')).toBe('452px');
    expect(latestBand).toBe(3);
    expect(latestCompact).toBe(false);

    for (const pane of [1200, 1400, 1600, 2400]) {
      measuredWidth = pane;
      act(() => {
        notifyResize?.(
          [{ contentRect: { width: measuredWidth } } as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
      expect(container.style.getPropertyValue('--cindy-message-width')).toBe('914px');
      expect(container.style.getPropertyValue('--cindy-input-width')).toBe('934px');
      expect(renders).toBe(initialRenderCount);
    }

    measuredWidth = 900;
    act(() => {
      notifyResize?.(
        [{ contentRect: { width: measuredWidth } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });
    expect(container.style.getPropertyValue('--cindy-message-width')).toBe('800px');
    expect(container.style.getPropertyValue('--cindy-input-width')).toBe('820px');
    expect(renders).toBe(initialRenderCount);

    measuredWidth = 650;
    act(() => {
      notifyResize?.(
        [{ contentRect: { width: measuredWidth } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });
    expect(container.style.getPropertyValue('--cindy-message-width')).toBe('610px');
    expect(container.style.getPropertyValue('--cindy-input-width')).toBe('630px');
    expect(container.style.getPropertyValue('--cindy-input-pad')).toBe('10px');
    expect(latestBand).toBe(2);
    expect(latestCompact).toBe(true);
    expect(renders).toBeGreaterThan(initialRenderCount);
    const renderCountAfterBreakpoint = renders;

    measuredWidth = 640;
    act(() => {
      notifyResize?.(
        [{ contentRect: { width: measuredWidth } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });
    expect(container.style.getPropertyValue('--cindy-input-width')).toBe('620px');
    expect(renders).toBe(renderCountAfterBreakpoint);
  });

  it('saves and resets selection menu placement independently of the layout width', () => {
    localStorage.setItem('chat.selectionMenuPlacement', 'unknown');
    localStorage.setItem('chat.layoutWidthPercent', '80');
    let controls: ReturnType<typeof useChatLayoutPreference>;
    function Harness() {
      controls = useChatLayoutPreference();
      return <span>{controls.selectionMenuPlacement}</span>;
    }
    const { container, unmount } = render(<Harness />);
    expect(container.textContent).toBe('auto');
    act(() => controls.setSelectionMenuPlacement('below'));
    expect(container.textContent).toBe('below');
    expect(localStorage.getItem('chat.selectionMenuPlacement')).toBe('below');
    unmount();
    const next = render(<Harness />);
    expect(next.container.textContent).toBe('below');
    act(() => controls.setSelectionMenuPlacement('auto'));
    expect(next.container.textContent).toBe('auto');
    expect(localStorage.getItem('chat.selectionMenuPlacement')).toBeNull();
    expect(localStorage.getItem('chat.layoutWidthPercent')).toBe('80');
  });

  it('applies the live wide preference, bounds narrow panes and falls back from invalid saved ratios', () => {
    measuredWidth = 1600;
    localStorage.setItem('chat.layoutMode', 'wide');
    localStorage.setItem('chat.layoutWidthPercent', '99.5');
    let controls: ReturnType<typeof useChatLayoutPreference>;
    function Harness() {
      controls = useChatLayoutPreference();
      const width = useProportionalWidth(914);
      return <div ref={width.containerRef} data-testid="container" />;
    }
    const container = render(<Harness />).getByTestId('container');
    const message = () => container.style.getPropertyValue('--cindy-message-width');
    expect(message()).toBe('1125px');

    act(() => controls.preview(100));
    expect(message()).toBe('1500px');
    expect(localStorage.getItem('chat.layoutWidthPercent')).toBe('99.5');
    for (const [ratio, width] of [[50, 750], [55, 825], [60, 900], [65, 975]]) {
      act(() => controls.setWidth(ratio));
      expect(message()).toBe(`${width}px`);
    }
    act(() => controls.setMode('standard'));
    expect(message()).toBe('914px');
    act(() => controls.setMode('wide'));
    expect(controls!.width).toBe(65);

    act(() => {
      localStorage.setItem('chat.layoutWidthPercent', '25');
      window.dispatchEvent(new StorageEvent('storage', { key: 'chat.layoutWidthPercent' }));
    });
    expect(controls!.width).toBe(50);
    expect(message()).toBe('750px');
    expect(localStorage.getItem('chat.layoutWidthPercent')).toBe('25');

    act(() => {
      localStorage.setItem('chat.layoutWidthPercent', '100');
      window.dispatchEvent(new StorageEvent('storage', { key: 'chat.layoutWidthPercent', newValue: '50' }));
    });
    expect(message()).toBe('1500px');
    for (const [pane, expected] of [[699, 659], [700, 660], [701, 660.5], [819, 719.5], [820, 720], [821, 721]]) {
      measuredWidth = pane;
      act(() => notifyResize?.(
        [{ contentRect: { width: pane } } as ResizeObserverEntry],
        {} as ResizeObserver,
      ));
      expect(parseFloat(message())).toBeCloseTo(expected);
    }
    measuredWidth = 280;
    act(() => controls.setWidth(50));
    act(() => notifyResize?.(
      [{ contentRect: { width: 280 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    ));
    expect(message()).toBe('240px');
    expect(container.style.getPropertyValue('--cindy-input-width')).toBe('260px');
    expect(container.style.getPropertyValue('--cindy-markdown-table-width')).toBe('100%');
  });
});
