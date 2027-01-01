// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { browserWebviewPool } from '../../lib/browserWebviewPool';
import { useBrowserWebviewSlotSync } from '../useBrowserWebviewSlotSync';

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

function SlotHarness({
  tabId,
  wrapper,
  visible,
  panePosition,
  clipParentStyle,
  slotRect,
  clipParentRect,
}: {
  tabId: string;
  wrapper: HTMLDivElement | null;
  visible: boolean;
  panePosition?: 'top' | 'bottom';
  clipParentStyle?: React.CSSProperties;
  slotRect: DOMRect;
  clipParentRect?: DOMRect;
}) {
  const slotRef = useRef<HTMLDivElement>(null);
  useBrowserWebviewSlotSync(tabId, wrapper, slotRef, visible, panePosition);
  return (
    <div
      data-testid="clip-parent"
      style={clipParentStyle}
      ref={(node) => {
        if (node && clipParentRect) {
          vi.spyOn(node, 'getBoundingClientRect').mockReturnValue(clipParentRect);
        }
      }}
    >
      <div
        data-testid="slot"
        ref={(node) => {
          slotRef.current = node;
          if (node) {
            vi.spyOn(node, 'getBoundingClientRect').mockReturnValue(slotRect);
          }
        }}
      />
    </div>
  );
}

describe('useBrowserWebviewSlotSync', () => {
  afterEach(() => {
    cleanup();
    browserWebviewPool.releaseAll();
    document.getElementById('browser-webview-pool')?.remove();
    vi.restoreAllMocks();
  });

  it.each(['hidden', 'unmounted'])('ignores pane reordering after the slot is %s', async (state) => {
    const entry = browserWebviewPool.acquire('inactive');
    const root = document.createElement('div');
    root.dataset.layoutRoot = '';
    document.body.appendChild(root);
    const props = { tabId: 'inactive', wrapper: entry.wrapper, slotRect: makeRect(10, 20, 400, 500) };
    const view = render(<SlotHarness {...props} visible />, { container: root });
    const measure = vi.mocked(view.getByTestId('slot').getBoundingClientRect);
    expect(entry.wrapper.dataset.poolPresentation).toBe('visible');
    if (state === 'hidden') view.rerender(<SlotHarness {...props} visible={false} />);
    else view.unmount();
    measure.mockClear();
    root.prepend(document.createElement('div'));
    await Promise.resolve();
    expect(measure).not.toHaveBeenCalled();
    expect(entry.wrapper.dataset.poolPresentation).toBe('parked');
  });

  it('moves the existing webview when equal-height panes swap without a resize', () => {
    const entry = browserWebviewPool.acquire('swap');
    const props = { tabId: 'swap', wrapper: entry.wrapper, visible: true };
    const view = render(
      <SlotHarness {...props} panePosition="top" slotRect={makeRect(400, 80, 500, 300)} />,
    );
    expect(entry.wrapper.style.top).toBe('80px');
    view.rerender(
      <SlotHarness {...props} panePosition="bottom" slotRect={makeRect(400, 460, 500, 300)} />,
    );
    expect(entry.wrapper.style.top).toBe('460px');
    expect(browserWebviewPool.peek('swap')?.wrapper).toBe(entry.wrapper);
  });

  it('projects to slot bounds when visible and parks at last visible size when hidden or zero-sized', () => {
    const entry = browserWebviewPool.acquire('tab-sync');
    const pool = entry.wrapper.parentElement!;

    const view = render(
      <SlotHarness
        tabId="tab-sync"
        wrapper={entry.wrapper}
        visible
        slotRect={makeRect(420, 90, 560, 620)}
      />,
    );

    expect(entry.wrapper.parentElement).toBe(pool);
    expect(entry.wrapper.dataset.poolPresentation).toBe('visible');
    expect(entry.wrapper.style.left).toBe('420px');
    expect(entry.wrapper.style.top).toBe('90px');
    expect(entry.wrapper.style.width).toBe('560px');
    expect(entry.wrapper.style.height).toBe('620px');

    view.rerender(
      <SlotHarness
        tabId="tab-sync"
        wrapper={entry.wrapper}
        visible={false}
        slotRect={makeRect(420, 90, 560, 620)}
      />,
    );

    expect(entry.wrapper.parentElement).toBe(pool);
    expect(entry.wrapper.dataset.poolPresentation).toBe('parked');
    expect(entry.wrapper.style.width).toBe('560px');
    expect(entry.wrapper.style.height).toBe('620px');
    expect(entry.wrapper.style.zIndex).toBe('-1');

    view.rerender(
      <SlotHarness
        tabId="tab-sync"
        wrapper={entry.wrapper}
        visible
        slotRect={makeRect(420, 90, 0, 620)}
      />,
    );

    expect(entry.wrapper.dataset.poolPresentation).toBe('parked');
    expect(entry.wrapper.style.width).toBe('560px');
    expect(entry.wrapper.style.height).toBe('620px');
  });

  it('applies ancestor overflow clipping and parks when an ancestor is display:none', () => {
    const entry = browserWebviewPool.acquire('tab-clip');
    const resizeCallbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private cb: ResizeObserverCallback;
        constructor(cb: ResizeObserverCallback) {
          this.cb = cb;
          resizeCallbacks.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    const view = render(
      <SlotHarness
        tabId="tab-clip"
        wrapper={entry.wrapper}
        visible
        clipParentStyle={{ overflow: 'hidden' }}
        clipParentRect={makeRect(500, 90, 300, 600)}
        slotRect={makeRect(500, 90, 520, 600)}
      />,
    );

    expect(entry.wrapper.dataset.poolPresentation).toBe('visible');
    expect(entry.wrapper.style.width).toBe('520px');
    expect(entry.wrapper.style.clipPath).toBe('inset(0px 220px 0px 0px)');

    view.rerender(
      <SlotHarness
        tabId="tab-clip"
        wrapper={entry.wrapper}
        visible
        clipParentStyle={{ display: 'none' }}
        clipParentRect={makeRect(0, 0, 0, 0)}
        slotRect={makeRect(500, 90, 520, 600)}
      />,
    );
    for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);

    expect(entry.wrapper.dataset.poolPresentation).toBe('parked');
    expect(entry.wrapper.style.width).toBe('520px');
    expect(entry.wrapper.style.height).toBe('600px');
    vi.unstubAllGlobals();
  });

  it('keeps tracking a sidebar layout transition when an unrelated transition ends', () => {
    const entry = browserWebviewPool.acquire('tab-transition');
    const queuedFrames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      queuedFrames.push(cb);
      return queuedFrames.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    let currentLeft = 500;
    const view = render(
      <SlotHarness
        tabId="tab-transition"
        wrapper={entry.wrapper}
        visible
        slotRect={makeRect(currentLeft, 90, 500, 600)}
      />,
    );
    const slot = view.getByTestId('slot');
    vi.spyOn(slot, 'getBoundingClientRect').mockImplementation(() =>
      makeRect(currentLeft, 90, 500, 600),
    );

    const sidebar = document.createElement('aside');
    const unrelatedButton = document.createElement('button');
    document.body.append(sidebar, unrelatedButton);
    try {
      const startWidth = Object.assign(new Event('transitionrun', { bubbles: true }), {
        propertyName: 'width',
      });
      const endUnrelated = Object.assign(new Event('transitionend', { bubbles: true }), {
        propertyName: 'width',
      });
      const endSidebar = Object.assign(new Event('transitionend', { bubbles: true }), {
        propertyName: 'width',
      });

      sidebar.dispatchEvent(startWidth);
      expect(queuedFrames.length).toBe(1);

      unrelatedButton.dispatchEvent(endUnrelated);
      currentLeft = 420;
      queuedFrames.shift()!(16);
      expect(entry.wrapper.style.left).toBe('420px');
      expect(queuedFrames.length).toBe(1);

      currentLeft = 360;
      queuedFrames.shift()!(32);
      expect(entry.wrapper.style.left).toBe('360px');

      sidebar.dispatchEvent(endSidebar);
      queuedFrames.shift()!(48);
      expect(queuedFrames.length).toBe(0);

      currentLeft = 300;
      sidebar.dispatchEvent(
        Object.assign(new Event('transitionend', { bubbles: true }), { propertyName: 'width' }),
      );
      expect(entry.wrapper.style.left).toBe('300px');
    } finally {
      sidebar.remove();
      unrelatedButton.remove();
      vi.unstubAllGlobals();
    }
  });

  it('skips slot geometry measurement on sibling scrolls while still syncing ancestor and document scrolls', () => {
    const entry = browserWebviewPool.acquire('tab-scroll-filter');
    let currentTop = 90;
    let rectCalls = 0;

    const view = render(
      <SlotHarness
        tabId="tab-scroll-filter"
        wrapper={entry.wrapper}
        visible
        slotRect={makeRect(420, currentTop, 560, 620)}
      />,
    );
    const slot = view.getByTestId('slot');
    const clipParent = view.getByTestId('clip-parent');
    vi.spyOn(slot, 'getBoundingClientRect').mockImplementation(() => {
      rectCalls += 1;
      return makeRect(420, currentTop, 560, 620);
    });

    const siblingScrollContainer = document.createElement('div');
    document.body.appendChild(siblingScrollContainer);
    try {
      rectCalls = 0;
      for (let i = 0; i < 50; i += 1) {
        siblingScrollContainer.dispatchEvent(new Event('scroll', { bubbles: false }));
      }
      expect(rectCalls).toBe(0);

      currentTop = 140;
      clipParent.dispatchEvent(new Event('scroll', { bubbles: false }));
      expect(rectCalls).toBe(1);
      expect(entry.wrapper.style.top).toBe('140px');

      currentTop = 180;
      document.dispatchEvent(new Event('scroll', { bubbles: false }));
      expect(rectCalls).toBe(2);
      expect(entry.wrapper.style.top).toBe('180px');
    } finally {
      siblingScrollContainer.remove();
    }
  });
});
