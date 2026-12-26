// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useComposerOverlayMetrics } from '../useComposerOverlayMetrics';

type ActGlobal = typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

let resizeCallbacks: Array<() => void> = [];
let mutationCallback: (() => void) | undefined;
let resizeObserved: Element[] = [];
let resizeUnobserved: Element[] = [];
let overlayHeight = 236;
let renders = 0;
let latest: ReturnType<typeof useComposerOverlayMetrics> | null = null;
let previousActEnvironment: boolean | undefined;

function makeOverlay(): HTMLDivElement {
  const overlay = document.createElement('div');
  Object.defineProperty(overlay, 'offsetHeight', { configurable: true, get: () => overlayHeight });
  document.body.append(overlay);
  return overlay;
}

function Probe({ overlay }: { overlay: HTMLElement }) {
  renders += 1;
  latest = useComposerOverlayMetrics(overlay);
  return null;
}

beforeEach(() => {
  resizeCallbacks = [];
  resizeObserved = [];
  resizeUnobserved = [];
  overlayHeight = 236;
  renders = 0;
  latest = null;
  vi.stubGlobal(
    'MutationObserver',
    class {
      constructor(callback: () => void) { mutationCallback = callback; }
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resizeCallbacks.push(callback);
      }
      observe(target: Element) { resizeObserved.push(target); }
      unobserve(target: Element) { resizeUnobserved.push(target); }
      disconnect() {}
    },
  );
  previousActEnvironment = (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT;
});

afterEach(() => {
  (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  cleanup();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('useComposerOverlayMetrics', () => {
  it('defers mutation measurements to the browser resize phase instead of forcing layout', () => {
    const overlay = makeOverlay();
    const height = vi.spyOn(overlay, 'offsetHeight', 'get');
    render(<Probe overlay={overlay} />);
    (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = false;
    height.mockClear();
    resizeObserved = [];
    for (let i = 0; i < 4; i++) mutationCallback!();
    expect(height).not.toHaveBeenCalled();
    expect(resizeObserved.filter(target => target === overlay)).toHaveLength(4);
    overlayHeight = 272;
    for (const callback of resizeCallbacks) callback();
    expect(height).toHaveBeenCalledTimes(1);
    expect(latest?.overlayHeight).toBe(272);
  });
  it('uses the measured overlay height on the first commit', () => {
    render(<Probe overlay={makeOverlay()} />);
    expect(latest?.overlayHeight).toBe(236);
  });

  it('keeps the message tail and indicator above a floating approval through resize and removal', () => {
    const overlay = makeOverlay();
    overlay.innerHTML = '<div data-chat-composer-stack><section data-mcp-app-permission></section></div>';
    const stack = overlay.firstElementChild as HTMLElement;
    const approval = stack.firstElementChild as HTMLElement;
    vi.spyOn(overlay, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 484, 600, 236));
    vi.spyOn(stack, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 580, 600, 140));
    const panelRect = vi.spyOn(approval, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 442, 600, 130));
    render(<Probe overlay={overlay} />);
    (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = false;
    expect(resizeObserved).toContain(approval);
    expect(latest).toEqual({ overlayHeight: 278, bottomCenterClearanceOffset: 278 });

    panelRect.mockReturnValue(new DOMRect(0, 290.5, 600, 281.5));
    for (const callback of resizeCallbacks) callback();
    expect(latest).toEqual({ overlayHeight: 430, bottomCenterClearanceOffset: 429.5 });

    panelRect.mockReturnValue(new DOMRect(0, 500, 600, 72));
    for (const callback of resizeCallbacks) callback();
    expect(latest).toEqual({ overlayHeight: 236, bottomCenterClearanceOffset: 220 });

    panelRect.mockReturnValue(new DOMRect(0, 442, 600, 130));
    for (const callback of resizeCallbacks) callback();
    expect(latest?.overlayHeight).toBe(278);
    approval.remove();
    mutationCallback!();
    expect(resizeUnobserved).toContain(approval);
    for (const callback of resizeCallbacks) callback();
    expect(latest).toEqual({ overlayHeight: 236, bottomCenterClearanceOffset: 140 });

    stack.append(approval);
    mutationCallback!();
    for (const callback of resizeCallbacks) callback();
    expect(latest).toEqual({ overlayHeight: 278, bottomCenterClearanceOffset: 278 });
  });

  it('ignores inline and hidden approvals and only moves the indicator for a plan flyout', () => {
    const overlay = makeOverlay();
    overlay.innerHTML = `
      <div data-chat-composer-stack>
        <div><section data-mcp-app-permission></section></div>
        <section data-mcp-app-permission hidden></section>
        <div data-plan-flyout-positioner="composer"></div>
      </div>`;
    const inline = overlay.querySelector<HTMLElement>('[data-mcp-app-permission]')!;
    const plan = overlay.querySelector<HTMLElement>('[data-plan-flyout-positioner]')!;
    vi.spyOn(overlay, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 484, 600, 236));
    vi.spyOn(overlay.firstElementChild!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 580, 600, 140));
    vi.spyOn(inline, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 600, 100));
    vi.spyOn(plan, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 300, 600, 272));
    render(<Probe overlay={overlay} />);
    expect(resizeObserved).not.toContain(inline);
    expect(latest).toEqual({ overlayHeight: 236, bottomCenterClearanceOffset: 420 });
  });

  it('commits a resized overlay inside the observer callback, before the next paint', () => {
    render(<Probe overlay={makeOverlay()} />);
    (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = false;
    overlayHeight = 272;
    for (const callback of resizeCallbacks) callback();
    expect(latest?.overlayHeight).toBe(272);
  });

  it('does not re-render when the observed size is unchanged', () => {
    render(<Probe overlay={makeOverlay()} />);
    (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = false;
    const before = renders;
    for (const callback of resizeCallbacks) callback();
    expect(renders).toBe(before);
  });
});
