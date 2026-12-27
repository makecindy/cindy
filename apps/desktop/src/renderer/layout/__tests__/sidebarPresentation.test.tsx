// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  isTaskSessionHandoffRoute,
  isTaskSessionRoute,
  isTasklessPageRoute,
  keepsRevealMarkerOnEmptySession,
  navigatesToBackgroundSession,
  passiveRevealOnBackgroundOpen,
  rewritesRevealSource,
  useSidebarPresentation,
} from '../sidebarPresentation';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('uses the content width on each open without waiting for the window to resize', () => {
  const measure = vi.fn(() => ({ width: 800 }));
  const root = { current: { getBoundingClientRect: measure } } as never;
  const frame = vi.spyOn(window, 'requestAnimationFrame');
  const { result, rerender } = renderHook(
    (collapsed) => useSidebarPresentation(root, collapsed, true),
    { initialProps: true },
  );
  rerender(false);
  expect(result.current).toEqual({ collapsed: false, instant: false, expandedWidth: 800 });
  measure.mockReturnValue({ width: 650 });
  rerender(false);
  expect(result.current.expandedWidth).toBe(800);
  rerender(true);
  expect(result.current).toEqual({ collapsed: true, instant: false });
  rerender(false);
  expect(result.current).toEqual({ collapsed: false, instant: false, expandedWidth: 650 });
  expect(measure).toHaveBeenCalledTimes(2);
  expect(frame).not.toHaveBeenCalled();
});

it('releases the width when leaving the route and measures again when it becomes ready', () => {
  const measure = vi.fn(() => ({ width: 980 }));
  const root = { current: { getBoundingClientRect: measure } } as never;
  const { result, rerender } = renderHook(
    (ready) => useSidebarPresentation(root, false, ready),
    { initialProps: true },
  );
  expect(result.current.expandedWidth).toBe(980);
  rerender(false);
  expect(result.current).toEqual({ collapsed: false, instant: true });
  measure.mockReturnValue({ width: 0 });
  rerender(true);
  expect(result.current).toEqual({ collapsed: false, instant: true });
  rerender(false);
  measure.mockReturnValue({ width: 480 });
  rerender(true);
  expect(result.current).toEqual({ collapsed: false, instant: false, expandedWidth: 480 });
});

it('reads the startup route from the URL, not from the sidebar declaration', () => {
  expect(isTaskSessionRoute('/cc-agent/session-a')).toBe(true);
  expect(isTaskSessionRoute('/cc-agent/7f6d1a2b-3c4d')).toBe(true);
  for (const pathname of ['/cc-agent', '/cc-agent/new', '/cc-agent/scheduled', '/cc-agent/files/session-a',
    '/cc-agent/orca/session-a', '/settings', '/bots/roster']) {
    expect(isTaskSessionRoute(pathname)).toBe(false);
  }
  expect(isTaskSessionRoute('/bots/bot-a/session/session-a')).toBe(true);
  expect(isTaskSessionRoute('/bots/remote/dev-a/bot-a/session/session-a')).toBe(true);
  expect(isTaskSessionRoute('/bots/remote/dev-a/bot-a')).toBe(true);
  expect(isTasklessPageRoute('/bots/remote/dev-a/bot-a')).toBe(false);
  expect(isTasklessPageRoute('/bots/bot-a/session/session-a')).toBe(false);
  expect(isTasklessPageRoute('/bots/remote/dev-a/bot-a/session/session-a')).toBe(false);
  expect(isTaskSessionRoute('/bots/groups/group-a')).toBe(true);
  expect(isTaskSessionRoute('/bots/groups/group-a', '?conversationKind=direct')).toBe(false);
  expect(isTasklessPageRoute('/bots/groups/group-a', '?conversationKind=direct')).toBe(true);
  expect(isTasklessPageRoute('/bots/groups/group-a')).toBe(false);
  expect(isTaskSessionRoute('/bots/groups')).toBe(false);
  expect(isTaskSessionRoute('/bots')).toBe(false);
  expect(isTaskSessionRoute('/bots/bot-a')).toBe(false);
  expect(isTaskSessionRoute('/bots/bot-a/history/session-a')).toBe(false);
  expect(isTasklessPageRoute('/')).toBe(false);
  expect(isTasklessPageRoute('/cc-agent')).toBe(false);
  expect(isTasklessPageRoute('/cc-agent/boot')).toBe(false);
  expect(isTasklessPageRoute('/cc-agent/orca/session-a')).toBe(false);
  expect(isTasklessPageRoute('/bots/bot-a/history/session-a')).toBe(false);
  expect(isTasklessPageRoute('/bots/remote/dev-a/bot-a/history/session-a')).toBe(false);
  expect(isTasklessPageRoute('/cc-agent/session-a')).toBe(false);
  expect(isTasklessPageRoute('/bots')).toBe(false);
  for (const pathname of ['/settings', '/bots/roster', '/plugins', '/cc-agent/new']) {
    expect(isTasklessPageRoute(pathname)).toBe(true);
  }
});

it('treats a redirect-to-task gateway as a task frame for retraction', () => {
  for (const pathname of ['/cc-agent/orca/session-a', '/bots/bot-a/history/session-a',
    '/bots/remote/dev-a/bot-a/history/session-a']) {
    expect(isTaskSessionHandoffRoute(pathname)).toBe(true);
  }
  for (const pathname of ['/cc-agent/orca', '/bots/bot-a/history', '/settings', '/cc-agent/session-a']) {
    expect(isTaskSessionHandoffRoute(pathname)).toBe(false);
  }
});

it('treats the bot home as a handoff gateway unless it stays on the page', () => {
  expect(isTaskSessionHandoffRoute('/bots/bot-a')).toBe(true);
  expect(isTaskSessionHandoffRoute('/bots/bot-a/')).toBe(true);
  expect(isTaskSessionHandoffRoute('/bots/bot-a', '?settings=1')).toBe(false);
  expect(isTaskSessionHandoffRoute('/bots/bot-a', '?add=1')).toBe(false);
  expect(isTaskSessionHandoffRoute('/bots')).toBe(true);
  expect(isTaskSessionHandoffRoute('/bots/')).toBe(true);
  for (const pathname of ['/bots/list', '/bots/roster', '/bots/market',
    '/bots/groups', '/bots/remote', '/bots/groups/group-a', '/bots/remote/dev-a/bot-a']) {
    expect(isTaskSessionHandoffRoute(pathname)).toBe(false);
  }
  expect(isTasklessPageRoute('/bots/bot-a')).toBe(false);
  expect(isTasklessPageRoute('/bots/bot-a', '?settings=1')).toBe(true);
  expect(isTasklessPageRoute('/bots/bot-a', '?add=1')).toBe(true);
});

it('normalizes a trailing slash before classifying the route', () => {
  expect(isTaskSessionRoute('/cc-agent/session-a/')).toBe(true);
  expect(isTasklessPageRoute('/cc-agent/session-a/')).toBe(false);
  expect(isTaskSessionRoute('/bots/bot-a/session/session-a/')).toBe(true);
  expect(isTasklessPageRoute('/')).toBe(false);
});

it('keeps the reveal marker while a task route is still loading', () => {
  for (const pathname of ['/cc-agent/session-b', '/bots/bot-a/session/session-b',
    '/bots/remote/dev-a/bot-a', '/bots/remote/dev-a/bot-a/session/session-b']) {
    expect(keepsRevealMarkerOnEmptySession(pathname)).toBe(true);
  }
  for (const pathname of ['/settings', '/plugins', '/bots/roster', '/cc-agent/new']) {
    expect(keepsRevealMarkerOnEmptySession(pathname)).toBe(false);
  }
  expect(keepsRevealMarkerOnEmptySession('/bots/groups/g1', '?conversationKind=direct')).toBe(false);
  expect(keepsRevealMarkerOnEmptySession('/bots/groups/g1')).toBe(true);
});

it('rewrites the reveal source only when the request really changes the pane', () => {
  const passiveOpen = { visibility: 'open' as const, userInitiated: false };
  expect(rewritesRevealSource({ ...passiveOpen, collapsed: true })).toBe(true);
  expect(rewritesRevealSource({ ...passiveOpen, collapsed: false })).toBe(false);
  const passiveClose = { visibility: 'close' as const, userInitiated: false };
  expect(rewritesRevealSource({ ...passiveClose, collapsed: false })).toBe(true);
  expect(rewritesRevealSource({ ...passiveClose, collapsed: true })).toBe(false);
  expect(rewritesRevealSource({ visibility: 'open', userInitiated: true, collapsed: false })).toBe(true);
});

it('marks a background program open passive only when the pane was really closed', () => {
  const open = { visibility: 'open' as const, userInitiated: false };
  expect(passiveRevealOnBackgroundOpen({ ...open, wasCollapsed: true })).toBe(true);
  expect(passiveRevealOnBackgroundOpen({ ...open, wasCollapsed: false })).toBe(false);
  expect(passiveRevealOnBackgroundOpen({ ...open, userInitiated: true, wasCollapsed: true })).toBe(false);
  expect(passiveRevealOnBackgroundOpen({ visibility: 'close', userInitiated: false, wasCollapsed: false })).toBe(false);
});

it('navigates a background session for explicit plugin opens without making them user toggles', () => {
  expect(navigatesToBackgroundSession({ visibility: 'open', userInitiated: true })).toBe(true);
  expect(navigatesToBackgroundSession({ visibility: 'open', userInitiated: false, navigate: true })).toBe(true);
  expect(navigatesToBackgroundSession({ visibility: 'open', userInitiated: false })).toBe(false);
  expect(navigatesToBackgroundSession({ visibility: 'close', userInitiated: false, navigate: true })).toBe(false);
});
