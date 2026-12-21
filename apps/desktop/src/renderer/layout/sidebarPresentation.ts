import { createContext, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { RightTabsWidthScope } from './rightTabsWidthPrefs';

export interface SidebarPresentation {
  collapsed: boolean;
  instant: boolean;
  frozenWidth?: number;
  expandedWidth?: number;
}
export const SidebarPresentationContext = createContext<SidebarPresentation | null>(null);

export function rewritesRevealSource(opts: {
  visibility: 'open' | 'close';
  userInitiated: boolean;
  collapsed: boolean;
}): boolean {
  return opts.userInitiated || opts.collapsed !== (opts.visibility === 'close');
}

export function passiveRevealOnBackgroundOpen(opts: {
  visibility: 'open' | 'close';
  userInitiated: boolean;
  wasCollapsed: boolean;
}): boolean {
  return opts.visibility === 'open' && !opts.userInitiated && opts.wasCollapsed;
}

const NON_SESSION_SEGMENTS = new Set(['new', 'new-dialogue', 'scheduled', 'files', 'orca', 'boot']);
export function isTaskSessionRoute(pathname: string, search = ''): boolean {
  pathname = normalizePathname(pathname);
  if (BOT_SESSION_ROUTE.test(pathname)) return true;
  if (BOT_GROUP_CHAT_ROUTE.test(pathname) && !isDirectConversationSearch(search)) return true;
  if (REMOTE_BOT_HOME_ROUTE.test(pathname)) return true;
  const [, root, segment, nested] = pathname.split('/');
  if (root !== 'cc-agent' || !segment || nested !== undefined) return false;
  return !NON_SESSION_SEGMENTS.has(segment);
}

export function keepsRevealMarkerOnEmptySession(pathname: string, search = ''): boolean {
  return !isTasklessPageRoute(pathname, search);
}

const BOT_SESSION_ROUTE = /^\/bots\/(?:[^/]+\/session\/[^/]+|remote\/[^/]+\/[^/]+\/session\/[^/]+)$/;

const REMOTE_BOT_HOME_ROUTE = /^\/bots\/remote\/[^/]+\/[^/]+$/;

const BOT_GROUP_CHAT_ROUTE = /^\/bots\/groups\/[^/]+$/;

const BOT_SINGLE_SEGMENT_ROUTE = /^\/bots\/([^/]+)$/;

const BOT_STATIC_SEGMENTS = new Set(['list', 'roster', 'market', 'groups', 'remote']);

function normalizePathname(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

function isDirectConversationSearch(search: string): boolean {
  return new URLSearchParams(search).get('conversationKind') === 'direct';
}

const TRANSIENT_STARTUP_PATHS = new Set(['/', '/cc-agent', '/cc-agent/boot']);

const TRANSIENT_STARTUP_PATTERNS = [
  /^\/cc-agent\/orca\/[^/]+$/,
  /^\/bots\/(?:[^/]+|remote\/[^/]+\/[^/]+)\/history\/[^/]+$/,
];

export function isTaskSessionHandoffRoute(pathname: string, search = ''): boolean {
  pathname = normalizePathname(pathname);
  if (TRANSIENT_STARTUP_PATTERNS.some((pattern) => pattern.test(pathname))) return true;
  const single = BOT_SINGLE_SEGMENT_ROUTE.exec(pathname);
  if (!single || BOT_STATIC_SEGMENTS.has(single[1])) return false;
  const params = new URLSearchParams(search);
  return params.get('settings') !== '1' && params.get('add') !== '1';
}

export function isTasklessPageRoute(pathname: string, search = ''): boolean {
  const normalized = normalizePathname(pathname);
  if (!normalized || TRANSIENT_STARTUP_PATHS.has(normalized)) return false;
  if (isTaskSessionHandoffRoute(normalized, search)) return false;
  return !isTaskSessionRoute(normalized, search);
}

export function useSidebarPresentation(
  root: RefObject<HTMLDivElement | null>,
  collapsed: boolean,
  ready: boolean,
  expansionWidth: () => number,
  userToggle = true,
  sessionKey = '',
  passiveReveal = false,
  retractOnUnready = true,
  tasklessRoute = false,
  skipNextNativeCollapseRef?: { current: boolean },
  expansionScope: RightTabsWidthScope = 'default',
): SidebarPresentation {
  const [presentation, setPresentation] = useState<SidebarPresentation>({ collapsed, instant: false });
  const expansion = useRef(expansionWidth);
  expansion.current = expansionWidth;
  const userResize = useRef(userToggle);
  userResize.current = userToggle;
  const passive = useRef(passiveReveal);
  passive.current = passiveReveal;
  const scopeRef = useRef(expansionScope);
  scopeRef.current = expansionScope;
  const lastSyncedScope = useRef(expansionScope);
  const previous = useRef<boolean | null>(null);
  const previousUserToggle = useRef(userToggle);
  const everReady = useRef(false);
  const sawTasklessRender = useRef(false);
  const ownsWidth = useRef(false);
  const lastReadySession = useRef(sessionKey);
  const beforeGap = useRef<{ ownsWidth: boolean; sessionKey: string } | null>(null);
  const generation = useRef(0);
  const stopActiveWait = useRef<(() => void) | null>(null);
  const frame = useRef<number | null>(null);
  const latest = useRef(presentation);
  latest.current = presentation;
  const preExpandViewport = useRef<number | null>(null);

  useLayoutEffect(() => {
    const wasCollapsed = previous.current;
    const turnedUser = userToggle && !previousUserToggle.current;
    if (!everReady.current && tasklessRoute) sawTasklessRender.current = true;
    previousUserToggle.current = userToggle;
    previous.current = ready ? collapsed : null;
    if (ready) {
      everReady.current = true;
      lastReadySession.current = sessionKey;
    } else if (everReady.current && beforeGap.current === null) {
      beforeGap.current = { ownsWidth: ownsWidth.current, sessionKey: lastReadySession.current };
    }
    const userReopened = ready && !collapsed && turnedUser && !ownsWidth.current;
    if (ready && wasCollapsed === collapsed && !userReopened) return;
    const id = ++generation.current;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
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
    const gap = beforeGap.current;
    const relanded = openingFromMount && !userResize.current
      && (gap !== null ? gap.ownsWidth === false || gap.sessionKey !== sessionKey
        : sawTasklessRender.current);
    const forcedReveal = openingFromMount && !userResize.current && passive.current;
    if (ready && wasCollapsed === null) beforeGap.current = null;
    const restored = !userResize.current && ready && wasCollapsed !== null;
    if (!ready || (wasCollapsed === null && collapsed) || !resize || width <= 0 || restored || relanded
      || forcedReveal) {
      ownsWidth.current = false;
      const autoSettled = !ready && wasCollapsed === false && !retractOnUnready;
      if (!ready && wasCollapsed === false && resize && retractOnUnready) {
        preExpandViewport.current = null;
        lastSyncedScope.current = scopeRef.current;
        void callResize(resize, 0).catch(() => undefined);
      } else if (autoSettled) {
        preExpandViewport.current = null;
      }
      if (autoSettled || (restored && collapsed)) {
        void window.electronAPI.windowSidebarSettle?.().catch(() => undefined);
      }
      if (autoSettled) {
        const snapshot = beforeGap.current;
        if (snapshot) beforeGap.current = { ...snapshot, ownsWidth: false };
      }
      setPresentation({ collapsed, instant: true,
        ...(ready && !collapsed && width > 0 ? { expandedWidth: width } : {}),
      });
      return;
    }
    setPresentation({ ...latest.current, ...(openingFromMount ? { collapsed: true } : {}), frozenWidth: width });
    ownsWidth.current = !collapsed;
    const viewport = window.innerWidth;
    const requested = collapsed ? 0 : expansion.current();
    const expectedCollapseViewport = collapsed ? preExpandViewport.current : null;
    if (collapsed) preExpandViewport.current = null;
    else preExpandViewport.current = viewport;
    let active = true;
    let pollFrame: number | null = null;
    let growth: number | null = null;
    let replyAt: number | null = null;
    const listener = new AbortController();
    const stopWaiting = () => {
      active = false;
      listener.abort();
      if (pollFrame !== null) cancelAnimationFrame(pollFrame);
      if (stopActiveWait.current === stopWaiting) stopActiveWait.current = null;
    };
    stopActiveWait.current = stopWaiting;
    const settle = (observed: number) => {
      if (!active) return;
      if (id !== generation.current) {
        stopWaiting();
        return;
      }
      stopWaiting();
      setPresentation({ collapsed, instant: observed !== 0,
        ...(!collapsed ? { expandedWidth: width + observed } : {}),
      });
    };
    const atViewport = (candidate: number): boolean => Math.abs(window.innerWidth - candidate) <= 1;
    const tryViewport = (): void => {
      if (!active) return;
      if (id !== generation.current) {
        stopWaiting();
        return;
      }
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
      pollFrame = requestAnimationFrame(poll);
    };
    window.addEventListener('resize', tryViewport, { signal: listener.signal });
    pollFrame = requestAnimationFrame(poll);
    lastSyncedScope.current = scopeRef.current;
    void callResize(resize, requested).then((delta) => {
      if (!active) return;
      if (id !== generation.current) {
        stopWaiting();
        return;
      }
      replyAt = performance.now();
      growth = typeof delta === 'number' ? delta : 0;
      if (growth === 0) { settle(0); return; }
      tryViewport();
    }).catch(() => {
      if (!active || id !== generation.current) {
        stopWaiting();
        return;
      }
      ownsWidth.current = false;
      stopWaiting();
      setPresentation({ collapsed, instant: false });
    });
  }, [collapsed, ready, root, sessionKey, userToggle, retractOnUnready, tasklessRoute]);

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
    generation.current += 1;
    stopActiveWait.current?.();
    stopActiveWait.current = null;
    previous.current = null;
    previousUserToggle.current = userToggle;
    everReady.current = false;
    beforeGap.current = null;
    lastReadySession.current = sessionKey;
    ownsWidth.current = false;
  }, []);
  return presentation;
}
