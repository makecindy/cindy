import { createContext, useLayoutEffect, useRef, useState, type RefObject } from 'react';

export interface SidebarPresentation {
  collapsed: boolean;
  instant: boolean;
  frozenWidth?: number;
  /** Initial expanded content width; native resizing is absorbed by the right pane. */
  expandedWidth?: number;
}
export const SidebarPresentationContext = createContext<SidebarPresentation | null>(null);

/** Hold the old layout while native geometry crosses the IPC/compositor boundary. */
export function useSidebarPresentation(
  root: RefObject<HTMLDivElement | null>,
  collapsed: boolean,
  ready: boolean,
  expansionWidth: () => number,
  skipNextNativeCollapseRef?: { current: boolean },
): SidebarPresentation {
  const [presentation, setPresentation] = useState<SidebarPresentation>({ collapsed, instant: false });
  const expansion = useRef(expansionWidth);
  expansion.current = expansionWidth;
  const previous = useRef<boolean | null>(null);
  const latest = useRef(presentation);
  latest.current = presentation;
  /** Viewport width added by the last expansion — the delta a collapse retracts. */
  const lastExpansionGrowth = useRef<number | null>(null);

  useLayoutEffect(() => {
    const wasCollapsed = previous.current;
    previous.current = ready ? collapsed : null;
    if (ready && wasCollapsed === collapsed) return;
    const resize = window.electronAPI.windowSidebarExpansion;
    const width = root.current?.getBoundingClientRect().width ?? 0;
    // Narrow-window auto-collapse folds the sidebar in-place without shrinking the OS window
    // further out from under the user's cursor.
    if (collapsed && skipNextNativeCollapseRef?.current) {
      skipNextNativeCollapseRef.current = false;
      lastExpansionGrowth.current = null;
      setPresentation({ collapsed: true, instant: false });
      return;
    }
    // Saved native bounds are standalone; a restored-open sidebar expands normally.
    const openingFromMount = ready && wasCollapsed === null && !collapsed;
    if (!ready || (wasCollapsed === null && collapsed) || !resize || width <= 0) {
      if (!ready && wasCollapsed === false && resize) {
        lastExpansionGrowth.current = null;
        void resize(0).catch(() => undefined);
      }
      setPresentation({ collapsed, instant: true,
        ...(ready && !collapsed && width > 0 ? { expandedWidth: width } : {}),
      });
      return;
    }
    // The sidebar consumes this same snapshot, so it cannot begin its own animation yet.
    setPresentation({ ...latest.current, ...(openingFromMount ? { collapsed: true } : {}), frozenWidth: width });
    const viewport = window.innerWidth;
    const requested = collapsed ? 0 : expansion.current();
    const expectedCollapseViewport = collapsed && lastExpansionGrowth.current !== null
      ? viewport - lastExpansionGrowth.current
      : null;
    if (collapsed) lastExpansionGrowth.current = null;
    let active = true;
    let frame: number | null = null;
    let growth: number | null = null;
    let replyAt: number | null = null;
    const listener = new AbortController();
    const stopWaiting = () => {
      active = false;
      listener.abort();
      if (frame !== null) cancelAnimationFrame(frame);
    };
    const settle = (observed: number) => {
      if (!active) return;
      stopWaiting();
      if (!collapsed) lastExpansionGrowth.current = observed > 0 ? observed : null;
      setPresentation({ collapsed, instant: observed !== 0,
        ...(!collapsed ? { expandedWidth: width + observed } : {}),
      });
    };
    const atViewport = (candidate: number): boolean => Math.abs(window.innerWidth - candidate) <= 1;
    // On Linux/Wayland setBounds is synchronous and its reply outlives the viewport
    // landing, so a reply-gated unfreeze keeps the frozen layout up an extra frame.
    // Settle the moment the viewport reaches the expected size instead; only trust a
    // change that matches the resize we asked for, so an unrelated resize is ignored.
    const tryViewport = (): void => {
      if (!active) return;
      const observed = window.innerWidth - viewport;
      if (observed === 0) return;
      if (growth !== null) {
        if (!atViewport(viewport + growth)) return;
        settle(growth);
        return;
      }
      if (collapsed ? observed > 0 : observed < 0) return;
      const expected = collapsed ? expectedCollapseViewport : viewport + requested;
      if (expected === null || !atViewport(expected)) return;
      settle(observed);
    };
    const poll = (): void => {
      if (!active) return;
      tryViewport();
      if (!active) return;
      // Once the reply arrives, bound the wait for a missing viewport update.
      if (replyAt !== null && performance.now() - replyAt >= 1000) { settle(growth ?? 0); return; }
      frame = requestAnimationFrame(poll);
    };
    // Arm before the IPC call: the native bounds can land before the reply returns.
    window.addEventListener('resize', tryViewport, { signal: listener.signal });
    frame = requestAnimationFrame(poll);
    void resize(requested).then((delta) => {
      if (!active) return;
      replyAt = performance.now();
      growth = typeof delta === 'number' ? delta : 0;
      // No native change → nothing to wait for; run the ordinary animation now.
      if (growth === 0) { settle(0); return; }
      tryViewport();
    }).catch(() => {
      if (!active) return;
      stopWaiting();
      setPresentation({ collapsed, instant: false });
    });
    return stopWaiting;
  }, [collapsed, ready, root]);

  useLayoutEffect(() => () => {
    // StrictMode's second mount must establish a fresh baseline.
    previous.current = null;
  }, []);
  return presentation;
}
