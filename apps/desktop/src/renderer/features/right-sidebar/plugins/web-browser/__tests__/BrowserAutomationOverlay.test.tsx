// @vitest-environment jsdom

import { act, cleanup, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  applyBrowserAutomationFeedback,
  BROWSER_AUTOMATION_CURSOR_IDLE_MS,
  clearBrowserAutomationFeedback,
  getBrowserTabAutomationFeedback,
  resetBrowserAutomationFeedback,
  syncControlledBrowserTabs,
} from '../../../lib/browserAutomationFeedback';
import { BrowserAutomationOverlay } from '../BrowserAutomationOverlay';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

beforeEach(() => {
  resetBrowserAutomationFeedback();
});

afterEach(() => {
  cleanup();
  resetBrowserAutomationFeedback();
  vi.useRealTimers();
});

describe('BrowserAutomationOverlay', () => {
  it('renders nothing when tab is not controlled or overlay is hidden', () => {
    const { rerender, container } = render(
      <BrowserAutomationOverlay visible={true} controlled={false} cursor={null} />,
    );
    expect(container.firstChild).toBeNull();

    rerender(
      <BrowserAutomationOverlay
        visible={false}
        controlled={true}
        cursor={{ x: 120, y: 80, action: 'click', pressed: true, seq: 1 }}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders pointer-transparent inner glow and polite status when controlled', () => {
    render(<BrowserAutomationOverlay visible={true} controlled={true} cursor={null} />);

    const glow = screen.getByTestId('browser-agent-control-glow');
    expect(glow.getAttribute('aria-hidden')).toBe('true');
    expect(glow.getAttribute('data-agent-controlling')).toBe('true');
    expect(glow.className).toContain('pointer-events-none');
    expect(glow.className).toContain('rsb-browser-control-glow');
    expect(glow.className).toContain('z-raised');

    const status = screen.getByRole('status');
    expect(status.textContent).toBe('rightSidebar.browser.agentControlling');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(screen.queryByTestId('browser-agent-cursor')).toBeNull();
  });

  it('renders enlarged pointer-transparent cursor with clamped viewport coordinates and click ring', () => {
    const slot = document.createElement('div');
    Object.defineProperty(slot, 'clientWidth', { value: 400, configurable: true });
    Object.defineProperty(slot, 'clientHeight', { value: 300, configurable: true });
    const slotRef = createRef<HTMLDivElement>();
    (slotRef as { current: HTMLDivElement | null }).current = slot;

    const { rerender } = render(
      <BrowserAutomationOverlay
        visible={true}
        controlled={true}
        cursor={{ x: 520, y: 140, action: 'click', pressed: true, seq: 3 }}
        slotRef={slotRef}
      />,
    );

    const layer = screen.getByTestId('browser-agent-cursor-layer');
    expect(layer.className).toContain('pointer-events-none');
    expect(layer.getAttribute('aria-hidden')).toBe('true');

    const cursor = screen.getByTestId('browser-agent-cursor');
    expect(cursor.className).toContain('pointer-events-none');
    expect(cursor.className).toContain('rsb-browser-agent-cursor--pressed');
    expect(cursor.getAttribute('data-cursor-action')).toBe('click');
    expect(cursor.getAttribute('data-cursor-pressed')).toBe('true');
    expect(cursor.getAttribute('data-cursor-x')).toBe('400');
    expect(cursor.getAttribute('data-cursor-y')).toBe('140');
    expect(cursor.style.transform).toBe('translate3d(400.0px, 140.0px, 0)');

    const ring = screen.getByTestId('browser-agent-cursor-ring');
    expect(ring.className).toContain('pointer-events-none');
    const svg = cursor.querySelector('svg');
    expect(svg?.getAttribute('width')).toBe('32');
    expect(svg?.getAttribute('height')).toBe('32');
    expect(svg?.getAttribute('class')).toContain('pointer-events-none');
    expect(svg?.querySelector('.rsb-browser-agent-cursor-outline')).not.toBeNull();
    expect(svg?.querySelector('.rsb-browser-agent-cursor-shape')).not.toBeNull();

    rerender(
      <BrowserAutomationOverlay
        visible={true}
        controlled={true}
        cursor={{ x: 96, y: 48, action: 'hover', pressed: false, seq: 4 }}
        slotRef={slotRef}
      />,
    );
    expect(screen.queryByTestId('browser-agent-cursor-ring')).toBeNull();
    const movedCursor = screen.getByTestId('browser-agent-cursor');
    expect(movedCursor.getAttribute('data-cursor-action')).toBe('hover');
    expect(movedCursor.getAttribute('data-cursor-pressed')).toBe('false');
    expect(movedCursor.style.transform).toBe('translate3d(96.0px, 48.0px, 0)');
  });

  it('keeps screen-reader status in host DOM when visual feedback is rendered on a native popup surface', () => {
    render(
      <BrowserAutomationOverlay
        visible={true}
        controlled={true}
        cursor={{ x: 120, y: 80, action: 'click', pressed: true, seq: 1 }}
        nativeSurface={true}
      />,
    );

    expect(screen.getByRole('status').textContent).toBe('rightSidebar.browser.agentControlling');
    expect(screen.queryByTestId('browser-agent-control-glow')).toBeNull();
    expect(screen.queryByTestId('browser-agent-cursor')).toBeNull();
  });
});

describe('browserAutomationFeedback store', () => {
  it('ignores cursor events while tab is idle, drops out-of-order seq, and clears cleanly', () => {
    applyBrowserAutomationFeedback({
      kind: 'cursor',
      tabId: 'tab-1',
      cursor: { x: 40, y: 50, action: 'click', pressed: true, seq: 1 },
    });
    expect(getBrowserTabAutomationFeedback('tab-1')).toEqual({
      controlled: false,
      cursor: null,
    });

    applyBrowserAutomationFeedback({ kind: 'control-state', tabId: 'tab-1', active: true });
    applyBrowserAutomationFeedback({
      kind: 'cursor',
      tabId: 'tab-1',
      cursor: { x: 110, y: 210, action: 'click', pressed: false, seq: 5 },
    });
    applyBrowserAutomationFeedback({
      kind: 'cursor',
      tabId: 'tab-1',
      cursor: { x: 10, y: 20, action: 'hover', pressed: false, seq: 4 },
    });
    expect(getBrowserTabAutomationFeedback('tab-1')).toEqual({
      controlled: true,
      cursor: { x: 110, y: 210, action: 'click', pressed: false, seq: 5 },
    });

    applyBrowserAutomationFeedback({ kind: 'cursor-clear', tabId: 'tab-1' });
    expect(getBrowserTabAutomationFeedback('tab-1')).toEqual({
      controlled: true,
      cursor: null,
    });

    applyBrowserAutomationFeedback({ kind: 'control-state', tabId: 'tab-1', active: false });
    expect(getBrowserTabAutomationFeedback('tab-1')).toEqual({
      controlled: false,
      cursor: null,
    });
  });

  it('auto-hides idle non-pressed cursor while keeping control glow active', () => {
    vi.useFakeTimers();
    applyBrowserAutomationFeedback({ kind: 'control-state', tabId: 'tab-1', active: true });
    applyBrowserAutomationFeedback({
      kind: 'cursor',
      tabId: 'tab-1',
      cursor: { x: 80, y: 90, action: 'click', pressed: true, seq: 1 },
    });

    vi.advanceTimersByTime(BROWSER_AUTOMATION_CURSOR_IDLE_MS + 500);
    expect(getBrowserTabAutomationFeedback('tab-1').cursor).not.toBeNull();

    applyBrowserAutomationFeedback({
      kind: 'cursor',
      tabId: 'tab-1',
      cursor: { x: 80, y: 90, action: 'click', pressed: false, seq: 2 },
    });
    vi.advanceTimersByTime(BROWSER_AUTOMATION_CURSOR_IDLE_MS);
    expect(getBrowserTabAutomationFeedback('tab-1')).toEqual({
      controlled: true,
      cursor: null,
    });
  });

  it('synchronizes controlled tab set and clears individual tabs without residue', () => {
    syncControlledBrowserTabs(['tab-a', 'tab-b']);
    expect(getBrowserTabAutomationFeedback('tab-a').controlled).toBe(true);
    expect(getBrowserTabAutomationFeedback('tab-b').controlled).toBe(true);

    syncControlledBrowserTabs(['tab-b']);
    expect(getBrowserTabAutomationFeedback('tab-a').controlled).toBe(false);
    expect(getBrowserTabAutomationFeedback('tab-b').controlled).toBe(true);

    clearBrowserAutomationFeedback('tab-b');
    expect(getBrowserTabAutomationFeedback('tab-b').controlled).toBe(false);
  });
});

describe('BrowserAutomationOverlay reactive updates', () => {
  it('updates live DOM cleanly when control state toggles via store', () => {
    function Harness({ tabId }: { tabId: string }) {
      const state = getBrowserTabAutomationFeedback(tabId);
      return (
        <BrowserAutomationOverlay
          visible={true}
          controlled={state.controlled}
          cursor={state.cursor}
        />
      );
    }

    const { rerender } = render(<Harness tabId="tab-live" />);
    expect(screen.queryByTestId('browser-agent-control-glow')).toBeNull();

    act(() => {
      applyBrowserAutomationFeedback({ kind: 'control-state', tabId: 'tab-live', active: true });
      applyBrowserAutomationFeedback({
        kind: 'cursor',
        tabId: 'tab-live',
        cursor: { x: 180, y: 120, action: 'type', pressed: false, seq: 1 },
      });
    });
    rerender(<Harness tabId="tab-live" />);
    expect(screen.getByTestId('browser-agent-control-glow')).toBeTruthy();
    expect(screen.getByTestId('browser-agent-cursor').getAttribute('data-cursor-action')).toBe(
      'type',
    );
  });
});
