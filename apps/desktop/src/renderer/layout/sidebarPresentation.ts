import { createContext, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { RightTabsWidthScope } from './rightTabsWidthPrefs';

export interface SidebarPresentation {
  collapsed: boolean;
  instant: boolean;
  frozenWidth?: number;
  expandedWidth?: number;
}
export const SidebarPresentationContext = createContext<SidebarPresentation | null>(null);

export function useSidebarPresentation(
  root: RefObject<HTMLDivElement | null>,
  collapsed: boolean,
  ready: boolean,
  expansionWidth: () => number,
  skipNextNativeCollapseRef?: { current: boolean },
  expansionScope: RightTabsWidthScope = 'default',
): SidebarPresentation {
  const [presentation, setPresentation] = useState<SidebarPresentation>({ collapsed, instant: false });
  const expansion = useRef(expansionWidth);
  expansion.current = expansionWidth;
  const scopeRef = useRef(expansionScope);
  scopeRef.current = expansionScope;
  const lastSyncedScope = useRef(expansionScope);
  const previous = useRef<boolean | null>(null);
  const latest = useRef(presentation);
  latest.current = presentation;
  const preExpandViewport = useRef<number | null>(null);

  useLayoutEffect(() => {
    const wasCollapsed = previous.current;
    previous.current = ready ? collapsed : null;
    if (ready && wasCollapsed === collapsed) return;
    lastSyncedScope.current = scopeRef.current;
    const resize = window.electronAPI.windowSidebarExpansion;
    const width = root.current?.getBoundingClientRect().width ?? 0;
    if (collapsed && skipNextNativeCollapseRef?.current) {
      skipNextNativeCollapseRef.current = false;
      preExpandViewport.current = null;
      setPresentation({ collapsed: true, instant: false });
      return;
    }
    const callResize = (fn: NonNullable<typeof resize>, value: number) =>
      scopeRef.current !== 'default'
        ? fn(value, undefined, undefined, scopeRef.current)
        : fn(value);
    const openingFromMount = ready && wasCollapsed === null && !collapsed;
    if (!ready || (wasCollapsed === null && collapsed) || !resize || width <= 0) {
      if (!ready && wasCollapsed === false && resize) {
        preExpandViewport.current = null;
        void callResize(resize, 0).catch(() => undefined);
      }
      setPresentation({ collapsed, instant: true,
        ...(ready && !collapsed && width > 0 ? { expandedWidth: width } : {}),
      });
      return;
    }
    setPresentation({ ...latest.current, ...(openingFromMount ? { collapsed: true } : {}), frozenWidth: width });
    const viewport = window.innerWidth;
    const requested = collapsed ? 0 : expansion.current();
    const expectedCollapseViewport = collapsed ? preExpandViewport.current : null;
    if (collapsed) preExpandViewport.current = null;
    else preExpandViewport.current = viewport;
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
      setPresentation({ collapsed, instant: observed !== 0,
        ...(!collapsed ? { expandedWidth: width + observed } : {}),
      });
    };
    const atViewport = (candidate: number): boolean => Math.abs(window.innerWidth - candidate) <= 1;
    const tryViewport = (): void => {
      if (!active) return;
      const observed = window.innerWidth - viewport;
      if (observed === 0) return;
      if (growth !== null) {
        if (!atViewport(viewport + growth)) return;
        settle(growth);
        return;
      }
      const expected = collapsed ? expectedCollapseViewport : viewport + requested;
      if (expected === null || (!collapsed && observed < 0) || !atViewport(expected)) return;
      settle(observed);
    };
    const poll = (): void => {
      if (!active) return;
      tryViewport();
      if (!active) return;
      if (replyAt !== null && performance.now() - replyAt >= 1000) { settle(growth ?? 0); return; }
      frame = requestAnimationFrame(poll);
    };
    window.addEventListener('resize', tryViewport, { signal: listener.signal });
    frame = requestAnimationFrame(poll);
    void callResize(resize, requested).then((delta) => {
      if (!active) return;
      replyAt = performance.now();
      growth = typeof delta === 'number' ? delta : 0;
      if (growth === 0) { settle(0); return; }
      tryViewport();
    }).catch(() => {
      if (!active) return;
      stopWaiting();
      setPresentation({ collapsed, instant: false });
    });
    return stopWaiting;
  }, [collapsed, ready, root]);

  useLayoutEffect(() => {
    if (!ready || collapsed) {
      lastSyncedScope.current = expansionScope;
      return;
    }
    if (lastSyncedScope.current === expansionScope) return;
    lastSyncedScope.current = expansionScope;
    const resize = window.electronAPI.windowSidebarExpansion;
    if (!resize) return;
    void Promise.resolve(resize(0, undefined, undefined, expansionScope, true)).catch(() => undefined);
  }, [collapsed, expansionScope, ready]);

  useLayoutEffect(() => () => {
    previous.current = null;
  }, []);
  return presentation;
}
