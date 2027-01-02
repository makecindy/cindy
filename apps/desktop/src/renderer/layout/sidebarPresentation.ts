import { createContext, useLayoutEffect, useState, type RefObject } from 'react';

export interface SidebarPresentation {
  collapsed: boolean;
  instant: boolean;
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

export function navigatesToBackgroundSession(opts: {
  visibility: 'open' | 'close';
  userInitiated: boolean;
  navigate?: boolean;
}): boolean {
  return opts.visibility === 'open' && (opts.userInitiated || opts.navigate === true);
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
  /^\/bots$/,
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
): SidebarPresentation {
  const [presentation, setPresentation] = useState<SidebarPresentation>({ collapsed, instant: true });

  useLayoutEffect(() => {
    const width = ready && !collapsed ? root.current?.getBoundingClientRect().width ?? 0 : 0;
    setPresentation({
      collapsed,
      instant: !ready || (!collapsed && width <= 0),
      ...(width > 0 ? { expandedWidth: width } : {}),
    });
  }, [collapsed, ready, root]);

  return presentation;
}
