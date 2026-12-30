// @vitest-environment jsdom
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { createRef, type ReactElement, useRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { readSavedRatio, useSidebarSectionSize, useSidebarSpace } from '../PluginUiSidebarSectionSize';

afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const pointer = (clientY: number) => ({
  button: 0, pointerId: 1, clientY,
  currentTarget: { setPointerCapture: vi.fn() },
}) as unknown as React.PointerEvent<HTMLDivElement>;
type HandleProps = {
  onPointerDown(event: React.PointerEvent<HTMLDivElement>): void;
  onPointerMove(event: React.PointerEvent<HTMLDivElement>): void;
  onPointerUp(event: React.PointerEvent<HTMLDivElement>): void;
  onDoubleClick(): void;
  onKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void;
  'aria-valuenow': number;
};
const controls = (node: boolean | ReactElement) => (node as ReactElement<HandleProps>).props;
const key = (value: string) => ({
  key: value, preventDefault: vi.fn(), stopPropagation: vi.fn(),
}) as unknown as React.KeyboardEvent<HTMLDivElement>;

it('commits a dragged height ratio on release, scales with the window, and clamps it', () => {
  localStorage.setItem('height.panel', '0.4');
  const { result, rerender } = renderHook(
    ({ available, limit, active }) => useSidebarSectionSize('height.panel', available, limit, active, 'Panel'),
    { initialProps: { available: 500, limit: 400, active: true } },
  );
  expect(result.current.handle).toBe(false);
  act(() => result.current.viewRef(document.createElement('div')));
  expect(result.current.height).toBe(200);
  act(() => controls(result.current.handle).onPointerDown(pointer(300)));
  act(() => controls(result.current.handle).onPointerMove(pointer(220)));
  expect(result.current.height).toBe(280);
  expect(localStorage.getItem('height.panel')).toBe('0.4');
  act(() => controls(result.current.handle).onPointerUp(pointer(220)));
  expect(result.current.height).toBe(280);
  expect(localStorage.getItem('height.panel')).toBe('0.56');

  rerender({ available: 1000, limit: 600, active: true });
  expect(result.current.height).toBe(548);
  rerender({ available: 400, limit: 250, active: true });
  expect(result.current.height).toBe(198);
  expect(localStorage.getItem('height.panel')).toBe('0.56');
  act(() => controls(result.current.handle).onDoubleClick());
  expect(localStorage.getItem('height.panel')).toBeNull();
  expect(result.current.height).toBeUndefined();
});

it('supports keyboard sizing, cancels a pointer drag on Escape and hides the handle when inactive', () => {
  const { result, rerender } = renderHook(
    ({ active }) => useSidebarSectionSize('height.keyboard', 500, 400, active, 'Panel'),
    { initialProps: { active: true } },
  );
  act(() => result.current.viewRef(document.createElement('div')));
  const current = () => controls(result.current.handle)['aria-valuenow'];
  expect(current()).toBe(16);
  act(() => controls(result.current.handle).onKeyDown(key('ArrowUp')));
  expect(result.current.height).toBe(88);
  expect(localStorage.getItem('height.keyboard')).toBe(String(88 / 500));
  act(() => controls(result.current.handle).onKeyDown(key('ArrowDown')));
  expect(result.current.height).toBe(80);
  act(() => controls(result.current.handle).onKeyDown(key('End')));
  expect(result.current.height).toBe(348);
  act(() => controls(result.current.handle).onKeyDown(key('Home')));
  expect(result.current.height).toBe(80);
  act(() => controls(result.current.handle).onKeyDown(key('Enter')));
  expect(result.current.height).toBeUndefined();
  expect(localStorage.getItem('height.keyboard')).toBeNull();

  act(() => controls(result.current.handle).onPointerDown(pointer(300)));
  act(() => controls(result.current.handle).onPointerMove(pointer(200)));
  expect(result.current.height).toBe(180);
  act(() => controls(result.current.handle).onKeyDown(key('Escape')));
  expect(result.current.height).toBeUndefined();
  act(() => controls(result.current.handle).onPointerUp(pointer(200)));
  expect(localStorage.getItem('height.keyboard')).toBeNull();
  rerender({ active: false });
  expect(result.current.handle).toBe(false);
});

it.each(['hidden section', 'detached viewport'])('discards an unfinished drag on %s and accepts a new drag on return', (scenario) => {
  localStorage.setItem('height.panel', '0.4');
  const { result, rerender } = renderHook(
    (active) => useSidebarSectionSize('height.panel', 500, 400, active, 'Panel'),
    { initialProps: true },
  );
  const viewport = document.createElement('div');
  act(() => result.current.viewRef(viewport));
  act(() => controls(result.current.handle).onPointerDown(pointer(300)));
  act(() => controls(result.current.handle).onPointerMove(pointer(220)));
  expect(result.current.height).toBe(280);

  if (scenario === 'hidden section') rerender(false);
  else act(() => result.current.viewRef(null));
  expect(result.current.handle).toBe(false);
  expect(result.current.height).toBe(200);
  expect(localStorage.getItem('height.panel')).toBe('0.4');

  if (scenario === 'hidden section') rerender(true);
  else act(() => result.current.viewRef(viewport));
  act(() => controls(result.current.handle).onPointerMove(pointer(250)));
  expect(result.current.height).toBe(200);
  act(() => controls(result.current.handle).onPointerDown(pointer(250)));
  act(() => controls(result.current.handle).onPointerUp(pointer(220)));
  expect(result.current.height).toBe(230);
  expect(localStorage.getItem('height.panel')).toBe('0.46');
});

it('ignores malformed saved ratios and restores each plugin section key independently', () => {
  expect(readSavedRatio(localStorage, 'height.a')).toBeUndefined();
  localStorage.setItem('height.a', '1.5');
  expect(readSavedRatio(localStorage, 'height.a')).toBeUndefined();
  localStorage.setItem('height.a', '0.3');
  localStorage.setItem('height.b', '0.5');
  expect(readSavedRatio(localStorage, 'height.a')).toBe(0.3);
  expect(readSavedRatio(localStorage, 'height.b')).toBe(0.5);
  const { result, rerender } = renderHook(
    ({ name }) => useSidebarSectionSize('height.' + name, 600, 500, true, 'Panel'),
    { initialProps: { name: 'a' } },
  );
  expect(result.current.height).toBe(180);
  rerender({ name: 'b' });
  expect(result.current.height).toBe(300);
});

it('keeps the in-memory height on storage failure and throttles sanitized logs', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const failure = Object.assign(new Error('quota secret detail'), { name: 'QuotaExceededError', code: 22 });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw failure; });
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw failure; });
  const { result } = renderHook(() => useSidebarSectionSize('height.storage', 500, 400, true, 'Panel'));
  act(() => result.current.viewRef(document.createElement('div')));
  act(() => controls(result.current.handle).onKeyDown(key('ArrowUp')));
  expect(result.current.height).toBe(88);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining('[PluginUiSidebarSectionSize]'),
    'sidebar plugin height storage failed',
    { operation: 'write', failure: { name: 'QuotaExceededError', code: 22 } },
  );
  act(() => controls(result.current.handle).onKeyDown(key('ArrowUp')));
  expect(result.current.height).toBe(96);
  expect(warn).toHaveBeenCalledTimes(1);
  act(() => controls(result.current.handle).onKeyDown(key('Enter')));
  expect(result.current.height).toBeUndefined();
  expect(warn).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenLastCalledWith(
    expect.stringContaining('[PluginUiSidebarSectionSize]'),
    'sidebar plugin height storage failed',
    { operation: 'clear', failure: { name: 'QuotaExceededError', code: 22 } },
  );
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw failure; });
  expect(readSavedRatio(localStorage, 'height.read')).toBeUndefined();
  expect(readSavedRatio(localStorage, 'height.read')).toBeUndefined();
  expect(warn).toHaveBeenCalledTimes(3);
  expect(warn).toHaveBeenLastCalledWith(
    expect.stringContaining('[PluginUiSidebarSectionSize]'),
    'sidebar plugin height storage failed',
    { operation: 'read', failure: { name: 'QuotaExceededError', code: 22 } },
  );
});

it('syncs the final height when resetting a manual section through a height transition', () => {
  vi.useFakeTimers();
  const resizeCallbacks: ResizeObserverCallback[] = [];
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) { resizeCallbacks.push(callback); }
    observe() {}
    disconnect() {}
  });
  localStorage.setItem('height.reset', '0.25');
  const syncManual = vi.fn();
  const space = {
    setManual: vi.fn(), stageBaseline: vi.fn(), commitBaseline: vi.fn(), syncManual,
    cancelBaseline: vi.fn(), resetBaseline: vi.fn(), refresh: vi.fn(),
  };
  let renderedHeight = 200;
  const viewport = document.createElement('div');
  viewport.style.transitionDuration = '0.2s';
  vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(() => ({ height: renderedHeight }) as DOMRect);
  const { result } = renderHook(() => useSidebarSectionSize('height.reset', 800, 640, true, 'Panel', undefined, space));
  act(() => result.current.viewRef(viewport));
  expect(result.current.height).toBe(200);
  act(() => controls(result.current.handle).onKeyDown(key('Enter')));
  expect(result.current.height).toBeUndefined();
  expect(syncManual).not.toHaveBeenCalled();
  renderedHeight = 180;
  act(() => resizeCallbacks.at(-1)!([], {} as ResizeObserver));
  expect(syncManual).toHaveBeenLastCalledWith(-20);
  renderedHeight = 132;
  act(() => resizeCallbacks.at(-1)!([], {} as ResizeObserver));
  expect(syncManual).toHaveBeenLastCalledWith(-48);
  expect(syncManual).toHaveBeenCalledTimes(2);
  act(() => { viewport.dispatchEvent(new Event('transitionend')); });
  renderedHeight = 150;
  act(() => resizeCallbacks.at(-1)!([], {} as ResizeObserver));
  expect(syncManual).toHaveBeenCalledTimes(2);
  vi.useRealTimers();
});

it('does not track a reset transition when a preview is cancelled', () => {
  vi.useFakeTimers();
  const resizeCallbacks: ResizeObserverCallback[] = [];
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) { resizeCallbacks.push(callback); }
    observe() {}
    disconnect() {}
  });
  const syncManual = vi.fn();
  const space = {
    setManual: vi.fn(), stageBaseline: vi.fn(), commitBaseline: vi.fn(), syncManual,
    cancelBaseline: vi.fn(), resetBaseline: vi.fn(), refresh: vi.fn(),
  };
  let renderedHeight = 132;
  const viewport = document.createElement('div');
  viewport.style.transitionDuration = '0.2s';
  Object.defineProperty(viewport, 'clientHeight', { get: () => renderedHeight, configurable: true });
  vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(() => ({ height: renderedHeight }) as DOMRect);
  const { result } = renderHook(() => useSidebarSectionSize('height.cancel', 800, 640, true, 'Panel', undefined, space));
  act(() => result.current.viewRef(viewport));
  act(() => controls(result.current.handle).onPointerDown(pointer(300)));
  renderedHeight = 212;
  act(() => controls(result.current.handle).onPointerMove(pointer(220)));
  expect(syncManual).toHaveBeenCalledWith(80);
  const callsBeforeCancel = syncManual.mock.calls.length;
  renderedHeight = 132;
  act(() => controls(result.current.handle).onKeyDown(key('Escape')));
  const callback = resizeCallbacks.at(-1)!;
  renderedHeight = 120;
  act(() => callback([], {} as ResizeObserver));
  expect(syncManual).toHaveBeenCalledTimes(callsBeforeCancel);
  vi.useRealTimers();
});

function SpaceHarness({ upperRef }: { upperRef?: React.RefObject<HTMLDivElement | null> }) {
  const fallback = useRef<HTMLDivElement>(null);
  const { list, available, limit } = useSidebarSpace(upperRef ?? fallback, 'owner');
  return <div><div data-upper ref={upperRef ?? fallback} /><div data-list ref={list}>{available}:{limit}</div></div>;
}

it('measures the space above and below the sidebar sections and updates on resize', () => {
  const callbacks: ResizeObserverCallback[] = [];
  let upperHeight = 300, sectionHeight = 160;
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) { callbacks.push(callback); }
    observe() {}
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return { height: this.hasAttribute('data-upper') ? upperHeight : sectionHeight } as DOMRect;
  });
  const screen = render(<SpaceHarness />);
  expect(screen.container.textContent).toBe('460:368');
  upperHeight = 220;
  act(() => callbacks.at(-1)!([], {} as ResizeObserver));
  expect(screen.container.textContent).toBe('380:304');
  const withoutOwner = renderHook(() => useSidebarSpace(createRef<HTMLDivElement>(), null));
  expect(withoutOwner.result.current.available).toBe(0);
});
