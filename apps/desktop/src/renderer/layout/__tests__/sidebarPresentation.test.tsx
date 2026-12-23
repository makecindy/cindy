// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  isTaskSessionHandoffRoute,
  isTaskSessionRoute,
  isTasklessPageRoute,
  keepsRevealMarkerOnEmptySession,
  passiveRevealOnBackgroundOpen,
  rewritesRevealSource,
  useSidebarPresentation,
} from '../sidebarPresentation';

const root = { current: { getBoundingClientRect: () => ({ width: 800 }) } } as never;
const width = () => 800;
let frames: FrameRequestCallback[];
beforeEach(() => {
  frames = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((fn) => { frames.push(fn); return frames.length; });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
  Object.defineProperty(window, 'innerWidth', { value: 1000, writable: true, configurable: true });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
function frame() { act(() => { const pending = frames.splice(0); pending.forEach((fn) => fn(0)); }); }

it('holds the old chat layout until both the IPC reply and renderer resize arrive', async () => {
  let resolve!: (delta: number) => void;
  window.electronAPI = { windowSidebarExpansion: vi.fn(() => new Promise<number>((done) => { resolve = done; })) } as never;
  const { result, rerender } = renderHook(({ collapsed }) => useSidebarPresentation(root, collapsed, true, width),
    { initialProps: { collapsed: true } });
  rerender({ collapsed: false });
  expect(result.current).toEqual({ collapsed: true, instant: true, frozenWidth: 800 });
  await act(async () => { resolve(800); });
  act(() => { window.dispatchEvent(new Event('resize')); });
  expect(result.current.collapsed).toBe(true);
  expect(result.current.frozenWidth).toBe(800);
  window.innerWidth = 1800;
  act(() => { window.dispatchEvent(new Event('resize')); });
  expect(result.current).toEqual({ collapsed: false, instant: true, expandedWidth: 1600 });
});

it('applies both open and close replies immediately at the target viewport', async () => {
  let reply!: (delta: number) => void;
  window.electronAPI = { windowSidebarExpansion: () => new Promise<number>((done) => { reply = done; }) } as never;
  const { result, rerender } = renderHook(({ collapsed }) => useSidebarPresentation(root, collapsed, true, width),
    { initialProps: { collapsed: true } });
  rerender({ collapsed: false });
  window.innerWidth = 1800;
  await act(async () => { reply(800); });
  expect(result.current).toEqual({ collapsed: false, instant: true, expandedWidth: 1600 });
  rerender({ collapsed: true });
  window.innerWidth = 1000;
  await act(async () => { reply(-800); });
  expect(result.current).toEqual({ collapsed: true, instant: true });
});

it('keeps the ordinary animation when native expansion has no room', async () => {
  window.electronAPI = { windowSidebarExpansion: vi.fn(async () => 0) } as never;
  const { result, rerender } = renderHook(({ collapsed }) => useSidebarPresentation(root, collapsed, true, width),
    { initialProps: { collapsed: true } });
  await act(async () => { rerender({ collapsed: false }); });
  expect(result.current).toEqual({ collapsed: false, instant: false, expandedWidth: 800 });
});

it('ignores a late open reply after the user has already closed', async () => {
  const replies: ((delta: number) => void)[] = [];
  window.electronAPI = { windowSidebarExpansion: vi.fn(() => new Promise<number>((done) => { replies.push(done); })) } as never;
  const { result, rerender } = renderHook(({ collapsed }) => useSidebarPresentation(root, collapsed, true, width),
    { initialProps: { collapsed: true } });
  rerender({ collapsed: false });
  rerender({ collapsed: true });
  await act(async () => { replies[1](0); replies[0](800); });
  frame();
  expect(result.current).toEqual({ collapsed: true, instant: false });
});

it('does not reopen when a superseded open reply lands at the old target', async () => {
  const replies: ((delta: number) => void)[] = [];
  window.electronAPI = { windowSidebarExpansion: vi.fn(() => new Promise<number>((done) => { replies.push(done); })) } as never;
  const { result, rerender } = renderHook(({ collapsed }) => useSidebarPresentation(root, collapsed, true, width),
    { initialProps: { collapsed: true } });
  rerender({ collapsed: false });
  rerender({ collapsed: true });
  await act(async () => { replies[1](0); replies[0](0); });
  frame();
  expect(result.current).toEqual({ collapsed: true, instant: false });
});


it('releases the frozen layout if the native request fails', async () => {
  window.electronAPI = { windowSidebarExpansion: vi.fn(async () => { throw new Error('unavailable'); }) } as never;
  const { result, rerender } = renderHook(({ collapsed }) => useSidebarPresentation(root, collapsed, true, width),
    { initialProps: { collapsed: true } });
  await act(async () => { rerender({ collapsed: false }); });
  expect(result.current).toEqual({ collapsed: false, instant: false });
  act(() => { window.innerWidth = 1800; window.dispatchEvent(new Event('resize')); });
  expect(result.current).toEqual({ collapsed: false, instant: false });
});

it('accepts an authoritative negative growth when opening', async () => {
  let reply!: (delta: number) => void;
  window.electronAPI = { windowSidebarExpansion: () => new Promise<number>((done) => { reply = done; }) } as never;
  const { result, rerender } = renderHook(({ collapsed }) => useSidebarPresentation(root, collapsed, true, width),
    { initialProps: { collapsed: true } });
  rerender({ collapsed: false });
  await act(async () => { reply(-200); });
  act(() => { window.innerWidth = 800; window.dispatchEvent(new Event('resize')); });
  expect(result.current).toEqual({ collapsed: false, instant: true, expandedWidth: 600 });
});

it('waits for a delayed reply before starting the resize timeout', async () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(0);
  let reply!: (delta: number) => void;
  window.electronAPI = { windowSidebarExpansion: () => new Promise<number>((done) => { reply = done; }) } as never;
  const { result, rerender } = renderHook(({ collapsed }) => useSidebarPresentation(root, collapsed, true, width),
    { initialProps: { collapsed: true } });
  rerender({ collapsed: false });
  now.mockReturnValue(1500);
  frame();
  expect(result.current.frozenWidth).toBe(800);
  await act(async () => { reply(400); });
  act(() => { window.innerWidth = 1400; window.dispatchEvent(new Event('resize')); });
  expect(result.current).toEqual({ collapsed: false, instant: true, expandedWidth: 1200 });
});

it('expands a restored-open sidebar and closes without a renderer-derived shrink', async () => {
  const resize = vi.fn(async (requested: number) => requested > 0 ? 301 : -301);
  window.electronAPI = { windowSidebarExpansion: resize } as never;
  const { result, rerender } = renderHook(({ collapsed }) => useSidebarPresentation(root, collapsed, true, () => 301),
    { initialProps: { collapsed: false } });
  await act(async () => undefined);
  expect(resize).toHaveBeenCalledExactlyOnceWith(301);
  expect(result.current.collapsed).toBe(true);
  window.innerWidth = 1301;
  frame();
  expect(result.current.collapsed).toBe(false);
  await act(async () => { rerender({ collapsed: true }); });
  expect(resize).toHaveBeenLastCalledWith(0);
  window.innerWidth = 1000;
  frame();
  expect(result.current.collapsed).toBe(true);
});

it('keeps the window width when a session switch restores the sidebar state', async () => {
  const resize = vi.fn(async (requested: number) => (requested > 0 ? 401 : -401));
  const settle = vi.fn(async () => undefined);
  window.electronAPI = { windowSidebarExpansion: resize, windowSidebarSettle: settle } as never;
  const { result, rerender } = renderHook(
    ({ collapsed, userToggle }) => useSidebarPresentation(root, collapsed, true, () => 400, userToggle),
    { initialProps: { collapsed: true, userToggle: true } },
  );
  await act(async () => { rerender({ collapsed: false, userToggle: true }); });
  window.innerWidth = 1401;
  frame();
  expect(resize).toHaveBeenCalledExactlyOnceWith(400);
  expect(settle).not.toHaveBeenCalled();
  resize.mockClear();
  await act(async () => { rerender({ collapsed: true, userToggle: false }); });
  expect(resize).not.toHaveBeenCalled();
  expect(settle).toHaveBeenCalledOnce();
  expect(result.current).toEqual({ collapsed: true, instant: true });
  await act(async () => { rerender({ collapsed: false, userToggle: false }); });
  expect(resize).not.toHaveBeenCalled();
  expect(settle).toHaveBeenCalledOnce();
  expect(result.current).toEqual({ collapsed: false, instant: true, expandedWidth: 800 });
});

it('unfreezes on the viewport resize that lands before the open reply', async () => {
  const resolvers: ((delta: number) => void)[] = [];
  window.electronAPI = { windowSidebarExpansion: vi.fn(
    () => new Promise<number>((done) => { resolvers.push(done); }),
  ) } as never;
  const { result, rerender } = renderHook(({ collapsed }) => useSidebarPresentation(root, collapsed, true, width),
    { initialProps: { collapsed: true } });
  rerender({ collapsed: false });
  expect(result.current.frozenWidth).toBe(800);
  window.innerWidth = 1800;
  act(() => { window.dispatchEvent(new Event('resize')); });
  expect(result.current).toEqual({ collapsed: false, instant: true, expandedWidth: 1600 });
  await act(async () => { resolvers[0](800); });
  expect(result.current.collapsed).toBe(false);
});

it('a late rejection from a superseded request leaves the active listener armed', async () => {
  const resolvers: ((delta: number) => void)[] = [];
  const rejectors: ((err: Error) => void)[] = [];
  window.electronAPI = { windowSidebarExpansion: vi.fn(
    () => new Promise<number>((done, reject) => { resolvers.push(done); rejectors.push(reject); }),
  ) } as never;
  const { result, rerender } = renderHook(({ collapsed }) => useSidebarPresentation(root, collapsed, true, width),
    { initialProps: { collapsed: true } });
  rerender({ collapsed: false });
  rerender({ collapsed: true });
  await act(async () => { resolvers[1](-400); });
  expect(result.current.frozenWidth).toBe(800);
  await act(async () => { rejectors[0](new Error('superseded')); });
  act(() => {
    window.innerWidth = 600;
    window.dispatchEvent(new Event('resize'));
  });
  expect(result.current).toEqual({ collapsed: true, instant: true });
});

it('unfreezes on an early close viewport restoring standalone width after open-state resizes', async () => {
  const resolvers: ((delta: number) => void)[] = [];
  window.electronAPI = { windowSidebarExpansion: vi.fn(
    () => new Promise<number>((done) => { resolvers.push(done); }),
  ) } as never;
  const { result, rerender } = renderHook(({ collapsed }) => useSidebarPresentation(root, collapsed, true, width),
    { initialProps: { collapsed: true } });
  rerender({ collapsed: false });
  window.innerWidth = 1800;
  await act(async () => { resolvers[0](800); });
  expect(result.current.collapsed).toBe(false);
  window.innerWidth = 2000;
  rerender({ collapsed: true });
  expect(result.current.frozenWidth).toBe(800);
  window.innerWidth = 1000;
  act(() => { window.dispatchEvent(new Event('resize')); });
  expect(result.current).toEqual({ collapsed: true, instant: true });
  await act(async () => { resolvers[1](-1000); });
  expect(result.current.collapsed).toBe(true);
  rerender({ collapsed: false });
  window.innerWidth = 1800;
  await act(async () => { resolvers[2](800); });
  expect(result.current.collapsed).toBe(false);
  window.innerWidth = 800;
  rerender({ collapsed: true });
  expect(result.current.frozenWidth).toBe(800);
  window.innerWidth = 1000;
  act(() => { window.dispatchEvent(new Event('resize')); });
  expect(result.current).toEqual({ collapsed: true, instant: true });
  await act(async () => { resolvers[3](200); });
  expect(result.current.collapsed).toBe(true);
});

it('treats an open on a pane that is not shown as a source rewrite', () => {
  expect(rewritesRevealSource({ visibility: 'open', userInitiated: false, collapsed: false })).toBe(false);
  expect(rewritesRevealSource({ visibility: 'open', userInitiated: false, collapsed: true })).toBe(true);
});

it('re-expands when returning to a sidebar route after it was retracted', async () => {
  const resize = vi.fn(async (requested: number, _shrink?: number, adopt?: boolean) => (requested > 0 || adopt ? 401 : 0));
  window.electronAPI = { windowSidebarExpansion: resize } as never;
  const { rerender } = renderHook(({ ready }) => useSidebarPresentation(root, false, ready, () => 400),
    { initialProps: { ready: true } });
  await act(async () => undefined);
  resize.mockClear();
  await act(async () => { rerender({ ready: false }); });
  expect(resize).toHaveBeenLastCalledWith(0);
  await act(async () => { rerender({ ready: true }); });
  expect(resize).toHaveBeenLastCalledWith(400);
  expect(resize.mock.calls.some((call) => call[2] === true)).toBe(false);
});

it('keeps a programmatic reveal unexpanded across a route gap', async () => {
  const resize = vi.fn(async (requested: number) => (requested > 0 ? 401 : 0));
  window.electronAPI = { windowSidebarExpansion: resize } as never;
  const { result, rerender } = renderHook(
    ({ ready, collapsed }) => useSidebarPresentation(root, collapsed, ready, () => 400, false),
    { initialProps: { ready: true, collapsed: true } },
  );
  await act(async () => { rerender({ ready: true, collapsed: false }); });
  expect(resize).not.toHaveBeenCalled();
  expect(result.current).toEqual({ collapsed: false, instant: true, expandedWidth: 800 });
  await act(async () => { rerender({ ready: false, collapsed: false }); });
  expect(resize).toHaveBeenLastCalledWith(0);
  resize.mockClear();
  await act(async () => { rerender({ ready: true, collapsed: false }); });
  expect(resize).not.toHaveBeenCalled();
  expect(result.current).toEqual({ collapsed: false, instant: true, expandedWidth: 800 });
});

it('keeps a settling request when only the session key changes', async () => {
  let reply!: (delta: number) => void;
  window.electronAPI = { windowSidebarExpansion: vi.fn(() => new Promise<number>((done) => { reply = done; })) } as never;
  const { result, rerender } = renderHook(
    ({ sessionKey }) => useSidebarPresentation(root, false, true, width, true, sessionKey),
    { initialProps: { sessionKey: 'task-a' } },
  );
  expect(result.current.frozenWidth).toBe(800);
  act(() => { rerender({ sessionKey: 'task-b' }); });
  expect(result.current.collapsed).toBe(true);
  expect(result.current.frozenWidth).toBe(800);
  window.innerWidth = 1800;
  await act(async () => { reply(800); });
  expect(result.current).toEqual({ collapsed: false, instant: true, expandedWidth: 1600 });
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

it('does not expand on the first task landing after a taskless start', async () => {
  const resize = vi.fn(async () => 800);
  window.electronAPI = { windowSidebarExpansion: resize } as never;
  const { rerender } = renderHook(
    ({ ready, sessionKey, tasklessRoute }) =>
      useSidebarPresentation(root, false, ready, width, false, sessionKey, false, true, tasklessRoute),
    { initialProps: { ready: false, sessionKey: '', tasklessRoute: true } },
  );
  await act(async () => { rerender({ ready: true, sessionKey: 'task-a', tasklessRoute: false }); });
  expect(resize).not.toHaveBeenCalled();
});

it('expands a task restored during startup even before the session key arrives', async () => {
  const resize = vi.fn(async () => 800);
  window.electronAPI = { windowSidebarExpansion: resize } as never;
  const { rerender } = renderHook(
    ({ ready, sessionKey }) =>
      useSidebarPresentation(root, false, ready, width, false, sessionKey, false, true, false),
    { initialProps: { ready: false, sessionKey: '' } },
  );
  await act(async () => { rerender({ ready: true, sessionKey: 'task-a' }); });
  expect(resize).toHaveBeenCalledOnce();
});

it('releases a superseded resize wait instead of leaving its listener behind', async () => {
  let reply!: (delta: number) => void;
  window.electronAPI = { windowSidebarExpansion: vi.fn(() => new Promise<number>((done) => { reply = done; })) } as never;
  const abort = vi.spyOn(AbortController.prototype, 'abort');
  const { rerender } = renderHook(({ collapsed }) => useSidebarPresentation(root, collapsed, true, width),
    { initialProps: { collapsed: true } });
  await act(async () => { rerender({ collapsed: false }); });
  await act(async () => { reply(800); });
  expect(frames.length).toBeGreaterThan(0);
  await act(async () => { rerender({ collapsed: true }); });
  abort.mockClear();
  frame();
  expect(abort).toHaveBeenCalled();
});

it('does not expand again when a crashed global tab brings the view back', async () => {
  const resize = vi.fn(async (requested: number) => (requested > 0 ? 400 : 0));
  const settle = vi.fn(async () => undefined);
  window.electronAPI = { windowSidebarExpansion: resize, windowSidebarSettle: settle } as never;
  const hook = (props: { ready: boolean; collapsed: boolean; userToggle: boolean; retract: boolean }) =>
    useSidebarPresentation(root, props.collapsed, props.ready, width, props.userToggle, '',
      false, props.retract, true);
  const { rerender } = renderHook(hook, {
    initialProps: { ready: true, collapsed: true, userToggle: false, retract: true },
  });
  await act(async () => { rerender({ ready: true, collapsed: false, userToggle: true, retract: true }); });
  expect(resize).toHaveBeenCalledWith(800);
  window.innerWidth = 1800;
  frame();
  await act(async () => undefined);
  resize.mockClear();
  await act(async () => { rerender({ ready: false, collapsed: false, userToggle: false, retract: false }); });
  expect(settle).toHaveBeenCalled();
  await act(async () => { rerender({ ready: true, collapsed: false, userToggle: false, retract: false }); });
  expect(resize).not.toHaveBeenCalled();
});

it('syncs the native scope when passively restoring an open pane after a partner pane collapsed', async () => {
  const resize = vi.fn(async (requested: number) => (requested > 0 ? 400 : 0));
  const settle = vi.fn(async () => undefined);
  window.electronAPI = { windowSidebarExpansion: resize, windowSidebarSettle: settle } as never;
  type Props = { collapsed: boolean; userToggle: boolean; session: string; scope: 'default' | 'partner' };
  const hook = (props: Props) =>
    useSidebarPresentation(root, props.collapsed, true, () => 400, props.userToggle, props.session,
      false, true, false, undefined, props.scope);
  const initialProps: Props = { collapsed: true, userToggle: true, session: 'bot', scope: 'partner' };
  const { rerender } = renderHook(hook, { initialProps });
  await act(async () => { rerender({ collapsed: false, userToggle: true, session: 'bot', scope: 'partner' }); });
  await act(async () => undefined);
  resize.mockClear();
  await act(async () => { rerender({ collapsed: true, userToggle: false, session: 'bot', scope: 'partner' }); });
  await act(async () => { rerender({ collapsed: false, userToggle: false, session: 'task', scope: 'default' }); });
  expect(resize).toHaveBeenCalledWith(0, undefined, undefined, 'default', true);
});

it('preserves native ownership on a passive restored open before revisiting the same task', async () => {
  const resize = vi.fn(async (requested: number) => (requested > 0 ? 400 : 0));
  window.electronAPI = { windowSidebarExpansion: resize } as never;
  const skip = { current: false };
  const hook = (props: { collapsed: boolean; ready?: boolean; userToggle: boolean; session: string }) =>
    useSidebarPresentation(root, props.collapsed, props.ready ?? true, () => 400, props.userToggle, props.session,
      false, true, false, skip);
  const { rerender } = renderHook(hook, {
    initialProps: { collapsed: false, ready: true, userToggle: true, session: 'partner-task' },
  });
  await act(async () => undefined);
  resize.mockClear();
  skip.current = true;
  await act(async () => { rerender({ collapsed: true, ready: true, userToggle: false, session: 'partner-task' }); });
  expect(resize).not.toHaveBeenCalled();
  await act(async () => { rerender({ collapsed: false, ready: true, userToggle: false, session: 'task-b' }); });
  await act(async () => { rerender({ collapsed: false, ready: false, userToggle: false, session: 'task-b' }); });
  expect(resize).toHaveBeenLastCalledWith(0);
  resize.mockClear();
  await act(async () => { rerender({ collapsed: false, ready: true, userToggle: false, session: 'task-b' }); });
  expect(resize).toHaveBeenCalledWith(400);
});

it('synchronizes a scope change through an intervening saved-closed task before a passive reopen', async () => {
  const resize = vi.fn(async (requested: number) => (requested > 0 ? 400 : 0));
  window.electronAPI = { windowSidebarExpansion: resize } as never;
  const skip = { current: false };
  type Props = { collapsed: boolean; userToggle: boolean; session: string; scope: 'default' | 'partner' };
  const hook = (props: Props) =>
    useSidebarPresentation(root, props.collapsed, true, () => 400, props.userToggle, props.session,
      false, true, false, skip, props.scope);
  const { rerender } = renderHook(hook, {
    initialProps: { collapsed: false, userToggle: true, session: 'partner-task', scope: 'partner' },
  });
  await act(async () => undefined);
  resize.mockClear();
  skip.current = true;
  await act(async () => { rerender({ collapsed: true, userToggle: false, session: 'partner-task', scope: 'partner' }); });
  expect(resize).not.toHaveBeenCalled();
  await act(async () => { rerender({ collapsed: true, userToggle: false, session: 'closed-task', scope: 'default' }); });
  expect(resize).not.toHaveBeenCalled();
  await act(async () => { rerender({ collapsed: false, userToggle: false, session: 'open-task', scope: 'default' }); });
  expect(resize).toHaveBeenCalledWith(0, undefined, undefined, 'default', true);
});

it('settles native ownership when an auto-collapsed pane loses readiness before another task opens', async () => {
  let windowWidth = 1000;
  let owned = false;
  const resize = vi.fn(async (requested: number) => {
    if (requested > 0) { windowWidth += 400; owned = true; return 400; }
    if (!owned) return 0;
    windowWidth -= 400;
    owned = false;
    return -400;
  });
  const settle = vi.fn(async () => { owned = false; });
  window.electronAPI = { windowSidebarExpansion: resize, windowSidebarSettle: settle } as never;
  const skip = { current: false };
  const hook = (props: { collapsed: boolean; ready: boolean; userToggle: boolean; session: string }) =>
    useSidebarPresentation(root, props.collapsed, props.ready, () => 400, props.userToggle, props.session,
      false, true, false, skip);
  const { rerender } = renderHook(hook, {
    initialProps: { collapsed: false, ready: true, userToggle: true, session: 'task-a' },
  });
  await act(async () => undefined);
  expect(resize).toHaveBeenCalledExactlyOnceWith(400);
  skip.current = true;
  await act(async () => { rerender({ collapsed: true, ready: true, userToggle: false, session: 'task-a' }); });
  await act(async () => { rerender({ collapsed: true, ready: false, userToggle: false, session: 'task-a' }); });
  expect(settle).toHaveBeenCalledOnce();
  resize.mockClear();
  await act(async () => { rerender({ collapsed: false, ready: true, userToggle: false, session: 'task-a' }); });
  expect(resize).not.toHaveBeenCalled();
  await act(async () => { rerender({ collapsed: false, ready: true, userToggle: false, session: 'task-b' }); });
  await act(async () => { rerender({ collapsed: true, ready: false, userToggle: false, session: 'task-b' }); });
  await act(async () => { rerender({ collapsed: false, ready: true, userToggle: false, session: 'task-b' }); });
  expect(windowWidth).toBe(1400);
});

it('keeps the standalone width when a readiness gap lands on another task passively', async () => {
  const resize = vi.fn(async (requested: number) => (requested > 0 ? 401 : 0));
  window.electronAPI = { windowSidebarExpansion: resize } as never;
  const { result, rerender } = renderHook(
    ({ ready, session, userToggle }) => useSidebarPresentation(root, false, ready, () => 400, userToggle, session),
    { initialProps: { ready: true, session: 'task-a', userToggle: true } },
  );
  await act(async () => undefined);
  expect(resize).toHaveBeenCalledExactlyOnceWith(400);
  await act(async () => { rerender({ ready: false, session: '', userToggle: true }); });
  expect(resize).toHaveBeenLastCalledWith(0);
  resize.mockClear();
  await act(async () => { rerender({ ready: true, session: 'task-b', userToggle: false }); });
  expect(resize).not.toHaveBeenCalled();
  expect(result.current).toEqual({ collapsed: false, instant: true, expandedWidth: 800 });
});

it('keeps the pre-gap task when the readiness gap clears the session key', async () => {
  const resize = vi.fn(async (requested: number) => (requested > 0 ? 401 : 0));
  window.electronAPI = { windowSidebarExpansion: resize } as never;
  const { rerender } = renderHook(
    ({ ready, session }) => useSidebarPresentation(root, false, ready, () => 400, false, session),
    { initialProps: { ready: true, session: 'task-a' } },
  );
  await act(async () => undefined);
  expect(resize).toHaveBeenCalledExactlyOnceWith(400);
  await act(async () => { rerender({ ready: false, session: '' }); });
  expect(resize).toHaveBeenLastCalledWith(0);
  resize.mockClear();
  await act(async () => { rerender({ ready: true, session: 'task-a' }); });
  expect(resize).toHaveBeenLastCalledWith(400);
});

it('expands when a readiness gap ends in a direct reveal', async () => {
  const resize = vi.fn(async (requested: number) => (requested > 0 ? 401 : 0));
  window.electronAPI = { windowSidebarExpansion: resize } as never;
  const { rerender } = renderHook(
    ({ ready, session, userToggle }) => useSidebarPresentation(root, false, ready, () => 400, userToggle, session),
    { initialProps: { ready: true, session: 'task-a', userToggle: true } },
  );
  await act(async () => undefined);
  await act(async () => { rerender({ ready: false, session: '', userToggle: true }); });
  resize.mockClear();
  await act(async () => { rerender({ ready: true, session: 'task-b', userToggle: true }); });
  expect(resize).toHaveBeenLastCalledWith(400);
});

it('keeps the window width when the first frame reveal is forced by the view', async () => {
  const resize = vi.fn(async (requested: number) => (requested > 0 ? 401 : 0));
  window.electronAPI = { windowSidebarExpansion: resize } as never;
  const { result } = renderHook(() =>
    useSidebarPresentation(root, false, true, () => 400, false, 'task-a', true));
  await act(async () => undefined);
  expect(resize).not.toHaveBeenCalled();
  expect(result.current).toEqual({ collapsed: false, instant: true, expandedWidth: 800 });
});

it('expands when a detached sidebar merges back as a user action', async () => {
  const resize = vi.fn(async (requested: number) => (requested > 0 ? 401 : 0));
  window.electronAPI = { windowSidebarExpansion: resize } as never;
  const { rerender } = renderHook(
    ({ ready, collapsed, userToggle }) =>
      useSidebarPresentation(root, collapsed, ready, () => 400, userToggle, 'task-a', true),
    { initialProps: { ready: true, collapsed: false, userToggle: false } },
  );
  await act(async () => undefined);
  expect(resize).not.toHaveBeenCalled();
  await act(async () => { rerender({ ready: false, collapsed: false, userToggle: false }); });
  expect(resize).toHaveBeenLastCalledWith(0);
  resize.mockClear();
  await act(async () => { rerender({ ready: true, collapsed: false, userToggle: false }); });
  expect(resize).not.toHaveBeenCalled();
  await act(async () => { rerender({ ready: true, collapsed: false, userToggle: true }); });
  expect(resize).toHaveBeenCalledExactlyOnceWith(400);
});

it('settles without shrinking when the pane is collapsed as readiness disappears', async () => {
  const resize = vi.fn(async (requested: number) => (requested > 0 ? 401 : 0));
  const settle = vi.fn(async () => undefined);
  window.electronAPI = { windowSidebarExpansion: resize, windowSidebarSettle: settle } as never;
  const { rerender } = renderHook(
    ({ ready, collapsed }) =>
      useSidebarPresentation(root, collapsed, ready, () => 400, true, '', false, false),
    { initialProps: { ready: true, collapsed: true } },
  );
  await act(async () => { rerender({ ready: true, collapsed: false }); });
  expect(resize).toHaveBeenCalledExactlyOnceWith(400);
  resize.mockClear();
  await act(async () => { rerender({ ready: false, collapsed: true }); });
  expect(resize).not.toHaveBeenCalled();
  expect(settle).toHaveBeenCalledOnce();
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

it('aborts the active resize waiter when the layout unmounts', async () => {
  window.electronAPI = { windowSidebarExpansion: vi.fn(() => new Promise<number>(() => {})) } as never;
  const addSpy = vi.spyOn(window, 'addEventListener');
  const { rerender, unmount } = renderHook(
    ({ collapsed }) => useSidebarPresentation(root, collapsed, true, width),
    { initialProps: { collapsed: true } },
  );
  rerender({ collapsed: false });
  const call = (addSpy.mock.calls as unknown as Array<[string, EventListener, { signal?: AbortSignal }?]>)
    .find(([type]) => type === 'resize');
  expect(call?.[2]?.signal?.aborted).toBe(false);
  vi.mocked(window.cancelAnimationFrame).mockClear();
  unmount();
  expect(call?.[2]?.signal?.aborted).toBe(true);
  expect(window.cancelAnimationFrame).toHaveBeenCalled();
});
