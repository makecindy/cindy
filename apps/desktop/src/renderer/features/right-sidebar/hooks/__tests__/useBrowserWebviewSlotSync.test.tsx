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
  clipParentStyle,
  slotRect,
  clipParentRect,
}: {
  tabId: string;
  wrapper: HTMLDivElement | null;
  visible: boolean;
  clipParentStyle?: React.CSSProperties;
  slotRect: DOMRect;
  clipParentRect?: DOMRect;
}) {
  const slotRef = useRef<HTMLDivElement>(null);
  useBrowserWebviewSlotSync(tabId, wrapper, slotRef, visible);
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
});
