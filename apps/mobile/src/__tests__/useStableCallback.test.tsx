// @vitest-environment jsdom
import { act, useCallback, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStableCallback, useStableReturningCallback } from '@/hooks/useStableCallback';
import { collectGarbage, treesThatReplaceAClosedPage } from './fixtures/collectGarbage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
beforeEach(() => { root = createRoot(document.createElement('div')); });
afterEach(() => act(() => root.unmount()));

describe('useStableCallback', () => {
  it('keeps one function that runs the latest callback until unmount', () => {
    const functions = new Set<(value: number) => void>();
    const calls = vi.fn();
    function Probe({ name }: { name: string }) {
      functions.add(useStableCallback((value: number) => calls(name, value)));
      return null;
    }
    act(() => root.render(<Probe name="first" />));
    act(() => root.render(<Probe name="second" />));
    expect(functions.size).toBe(1);
    const [stable] = functions;
    stable!(1);
    expect(calls.mock.calls).toEqual([['second', 1]]);
    act(() => root.render(null));
    stable!(2);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it('already works when a child reports from its first layout effect', () => {
    const reported = vi.fn();
    function Child({ onReady }: { onReady: () => void }) {
      useLayoutEffect(() => { onReady(); }, [onReady]);
      return null;
    }
    function Parent() { return <Child onReady={useStableCallback(() => reported())} />; }
    act(() => root.render(<Parent />));
    expect(reported).toHaveBeenCalledOnce();
  });

  it.each([
    { hook: 'useStableCallback', use: useStableCallback, released: true },
    { hook: 'useCallback', use: (callback: () => void) => useCallback(callback, []), released: false },
  ])('$hook, held after unmount, releases the page: $released', async ({ use, released }) => {
    const heldByNative: (() => void)[] = [];
    function openAndClosePage() {
      const page = { messages: new Array(1_000).fill('message') };
      function Page() {
        heldByNative.push(use(() => { page.messages.push('sent'); }));
        return null;
      }
      act(() => root.render(<Page />));
      return new WeakRef(page);
    }
    const page = openAndClosePage();
    for (const tree of treesThatReplaceAClosedPage) act(() => root.render(tree));
    await collectGarbage();
    expect(heldByNative).toHaveLength(1);
    expect(page.deref() === undefined).toBe(released);
  });
});

describe('useStableReturningCallback', () => {
  const returnFallback = () => 'fallback';

  it('keeps one function that returns the latest result until unmount and falls back after unmount', () => {
    const functions = new Set<(value: number) => string>();
    function Probe({ prefix }: { prefix: string }) {
      functions.add(useStableReturningCallback((value: number) => `${prefix}:${value}`, returnFallback));
      return null;
    }
    act(() => root.render(<Probe prefix="first" />));
    act(() => root.render(<Probe prefix="second" />));
    expect(functions.size).toBe(1);
    const [stable] = functions;
    expect(stable!(7)).toBe('second:7');
    act(() => root.render(null));
    expect(stable!(8)).toBe('fallback');
  });

  it('releases the closed page when held after unmount', async () => {
    const heldByNative: (() => string)[] = [];
    function openAndClosePage() {
      const page = { messages: new Array(1_000).fill('message') };
      function Page() {
        heldByNative.push(useStableReturningCallback(() => `${page.messages.length}`, returnFallback));
        return null;
      }
      act(() => root.render(<Page />));
      return new WeakRef(page);
    }
    const page = openAndClosePage();
    for (const tree of treesThatReplaceAClosedPage) act(() => root.render(tree));
    await collectGarbage();
    expect(heldByNative).toHaveLength(1);
    expect(heldByNative[0]!()).toBe('fallback');
    expect(page.deref()).toBeUndefined();
  });
});
