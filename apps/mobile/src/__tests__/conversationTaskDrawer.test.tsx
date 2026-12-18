const haptic = vi.hoisted(() => vi.fn());
vi.mock('@/platform/haptics', () => ({ playHaptic: haptic }));
vi.mock('@/session/TaskDrawerPresentation', () => ({ useTaskDrawerPresentation: () => null, TaskDrawerPresentation: () => null }));
// @vitest-environment jsdom
import { act, useState } from 'react';
import { BotGroupPaneLayout } from '@/session/BotGroupPaneLayout';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setMobileDebugSink, type MobileDebugLevel, type MobileDebugScope } from '@/debug/mobileDebugLog';
import {
  NATIVE_SHEET_DISMISS_FALLBACK_MS,
  hasActiveNativeModal,
  useNativeSheetPresentation,
  type NativeSheetPresentationHandle,
} from '@/session/nativeModalPresentation';
import { buildWideSessionNavLayout } from '@/session/wideSessionNav';
import { sessionPaneLayout } from '@/session/sessionPaneLayout';
import { useSessionSendNavigation } from '@/session/useSessionSendNavigation';
import { useConversationTaskDrawer } from '@/session/useConversationTaskDrawer';
const state = vi.hoisted(() => ({ os: 'ios', focused: true, gesture: null as any, pane: null as any, persistent: false, instances: 0 }));
vi.mock('react-native', () => ({ View: ({ children }: any) => <div>{children}</div>, StyleSheet: { create: (s: any) => s }, Platform: { get OS() { return state.os; } },
  Dimensions: { get: () => ({ width: 900, height: 1200 }) }, TextInput: { State: { currentlyFocusedInput: () => null } },
  BackHandler: { addEventListener: () => ({ remove() {} }) } }));
vi.mock('@/session/SessionListDrawer', () => ({ SessionListDrawer: (props: any) => { useState(() => ++state.instances); state.pane = props; return null; }, useSessionListDrawerMotion: () => ({}),
  useSessionListDrawerOpenGesture: (props: any) => { state.gesture = props; return props; } }));
let root: ReturnType<typeof createRoot>, node: HTMLDivElement, drawer: ReturnType<typeof useConversationTaskDrawer>;
function Probe({ persistent = false, enabled = true, onSwipeBack }: { persistent?: boolean; enabled?: boolean; onSwipeBack?: () => void }) {
  drawer = useConversationTaskDrawer({ enabled, persistent, width: 400, onSwipeBack }); return null;
}
beforeEach(() => { state.os = 'ios'; state.focused = true; haptic.mockClear(); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; node = document.createElement('div'); root = createRoot(node); });
afterEach(() => act(() => root.unmount()));
it('returns from linked tasks by swipe but still opens the list by button', () => {
  act(() => root.render(<Probe onSwipeBack={vi.fn()} />));
  expect(drawer.stackGestureEnabled).toBe(true);
  expect(state.gesture.enabled).toBe(false);
  act(() => drawer.openSessionListDrawer());
  expect(drawer.sessionListDrawerOpen).toBe(true);
  expect(drawer.stackGestureEnabled).toBe(false);
  act(() => drawer.closeSessionListDrawer());
  expect(drawer.stackGestureEnabled).toBe(false);
  act(() => drawer.handleSessionListDrawerClosed());
  expect(drawer.stackGestureEnabled).toBe(true);
  act(() => root.render(<Probe />));
  expect(drawer.stackGestureEnabled).toBe(false);
  expect(state.gesture.enabled).toBe(true);
});
it('defers the first destination until the drawer is gone, rejecting subsequent taps', () => {
  act(() => root.render(<Probe />)); act(() => drawer.openSessionListDrawer());
  const first = vi.fn(), second = vi.fn();
  act(() => { drawer.queueDrawerNavigation(first); drawer.queueDrawerNavigation(second); });
  expect(first).not.toHaveBeenCalled(); expect(drawer.sessionListDrawerOverlayMounted).toBe(true);
  expect(drawer.sessionListDrawerOpen).toBe(false);
  act(() => drawer.handleSessionListDrawerClosed());
  expect(first).toHaveBeenCalledTimes(1); expect(second).not.toHaveBeenCalled();
  expect(drawer.sessionListDrawerOverlayMounted).toBe(false);
});
it('releases the message and back controls on returning to a covered task', () => {
  act(() => root.render(<Probe />));
  act(() => drawer.openSessionListDrawer());
  const superseded = vi.fn();
  act(() => drawer.queueDrawerNavigation(superseded));
  state.focused = false;
  act(() => root.render(<Probe />));
  state.focused = true;
  act(() => root.render(<Probe />));

  expect(drawer.sessionListDrawerOverlayMounted).toBe(false);
  act(() => drawer.handleSessionListDrawerClosed());
  expect(superseded).not.toHaveBeenCalled();
  act(() => drawer.openSessionListDrawer());
  expect(drawer.sessionListDrawerOpen).toBe(true);
});
it('cancels a pull before its opening render without leaving an input blocker', () => {
  act(() => root.render(<Probe />));
  act(() => { state.gesture.onOpen(); state.gesture.onCancel(); state.gesture.onSettle(); });
  expect(drawer.sessionListDrawerOpen).toBe(false); expect(drawer.sessionListDrawerOverlayMounted).toBe(false);
  act(() => drawer.openSessionListDrawer()); expect(drawer.sessionListDrawerOpen).toBe(true);
});
it('commits pull-open synchronously in layout phase so a post-commit cancel runs normal close settlement', () => {
  const logs: Array<{ level: MobileDebugLevel; scope: MobileDebugScope; args: unknown[] }> = [];
  setMobileDebugSink((level, scope, args) => { logs.push({ level, scope, args }); });
  try {
    act(() => root.render(<Probe />));
    act(() => { state.gesture.onOpen(); });
    expect(drawer.sessionListDrawerOpen).toBe(true);
    expect(drawer.sessionListDrawerOverlayMounted).toBe(true);
    act(() => { state.gesture.onCancel(); state.gesture.onSettle(false); });
    expect(drawer.sessionListDrawerOpen).toBe(false);
    expect(drawer.sessionListDrawerOverlayMounted).toBe(true);
    expect(logs.some(entry => entry.args[0] === 'task drawer state' && (entry.args[1] as { phase?: string })?.phase === 'pull-cancel')).toBe(true);
    expect(logs.some(entry => entry.args[0] === 'task drawer state' && (entry.args[1] as { phase?: string })?.phase === 'pull-cancel-early')).toBe(false);
    act(() => drawer.handleSessionListDrawerClosed());
    expect(drawer.sessionListDrawerOverlayMounted).toBe(false);
  } finally {
    setMobileDebugSink(undefined);
  }
});
it('rejects navigation during a close-only exit and accepts it after reopening', () => {
  act(() => root.render(<Probe />)); act(() => drawer.openSessionListDrawer());
  const next = vi.fn();
  act(() => { drawer.closeSessionListDrawer(); drawer.queueDrawerNavigation(next); });
  expect(drawer.sessionListDrawerOpen).toBe(false);
  expect(drawer.sessionListDrawerOverlayMounted).toBe(true);
  act(() => drawer.handleSessionListDrawerClosed()); expect(next).not.toHaveBeenCalled();
  act(() => drawer.openSessionListDrawer());
  act(() => drawer.queueDrawerNavigation(next));
  act(() => drawer.handleSessionListDrawerClosed()); expect(next).toHaveBeenCalledOnce();
});
it('reopens immediately during a close-only exit but stays blocked during a navigation exit', () => {
  act(() => root.render(<Probe />));
  act(() => drawer.openSessionListDrawer());
  act(() => drawer.closeSessionListDrawer());
  expect(drawer.sessionListDrawerOpen).toBe(false);
  expect(drawer.sessionListDrawerOverlayMounted).toBe(true);
  expect(state.gesture.enabled).toBe(true);
  act(() => drawer.openSessionListDrawer());
  expect(drawer.sessionListDrawerOpen).toBe(true);
  expect(drawer.sessionListDrawerOverlayMounted).toBe(true);
  act(() => drawer.handleSessionListDrawerClosed());
  expect(drawer.sessionListDrawerOpen).toBe(true);
  expect(drawer.sessionListDrawerOverlayMounted).toBe(true);
  const next = vi.fn();
  act(() => drawer.queueDrawerNavigation(next));
  expect(drawer.sessionListDrawerOpen).toBe(false);
  expect(state.gesture.enabled).toBe(false);
  act(() => drawer.openSessionListDrawer());
  expect(drawer.sessionListDrawerOpen).toBe(false);
  act(() => drawer.handleSessionListDrawerClosed());
  expect(next).toHaveBeenCalledOnce();
});
it('finishes pending navigation after docking, then restores the portrait gesture', () => {
  act(() => root.render(<Probe />)); act(() => drawer.openSessionListDrawer());
  const next = vi.fn(); act(() => drawer.queueDrawerNavigation(next));
  act(() => root.render(<Probe persistent />)); expect(state.gesture.enabled).toBe(false);
  act(() => drawer.handleSessionListDrawerClosed()); expect(next).toHaveBeenCalledTimes(1);
  act(() => root.render(<Probe />)); expect(state.gesture.enabled).toBe(true);
});
let sendNavigation: ReturnType<typeof useSessionSendNavigation>;
function SendingTask({ width = 669, scope = 'task' }: { width?: number; scope?: string }) {
  sendNavigation = useSessionSendNavigation(scope);
  const layout = buildWideSessionNavLayout({ windowWidth: width });
  const pane = sessionPaneLayout({ width, height: 900, regularWidth: width >= 600, regularHeight: true,
    barEdge: 'none', insets: { top: 0, bottom: 0, left: 0, right: 0 }, regions: [], reservedRegionsSupported: false });
  return <Probe enabled={layout.enabled} persistent={pane.persistent} />;
}

function deferTaskSwitch() {
  state.os = 'android';
  act(() => root.render(<SendingTask />));
  let finish!: ReturnType<typeof sendNavigation.beginSendHandoff>;
  act(() => { finish = sendNavigation.beginSendHandoff(); });
  act(() => drawer.openSessionListDrawer());
  const { queueDrawerNavigation } = drawer;
  const select = vi.fn(), duplicate = vi.fn();
  expect(sendNavigation.deferSendNavigation(() => queueDrawerNavigation(select))).toBe(true);
  expect(sendNavigation.deferSendNavigation(() => queueDrawerNavigation(duplicate))).toBe(true);
  return { finish, select, duplicate };
}

it.each([390, 900])('finishes the first send-deferred switch after resize to %i has closed the Android drawer', width => {
  const { finish, select, duplicate } = deferTaskSwitch();
  act(() => root.render(<SendingTask width={width} />));
  act(() => drawer.handleSessionListDrawerClosed());
  expect(select).not.toHaveBeenCalled();
  act(() => { finish(); finish(); });
  expect(select).toHaveBeenCalledOnce();
  expect(duplicate).not.toHaveBeenCalled();
  act(() => root.render(<SendingTask />));
  act(() => drawer.openSessionListDrawer());
  expect(drawer.sessionListDrawerOpen).toBe(true);
});

it.each([390, 900])('waits for the Android drawer to finish closing if the handoff settles during resize to %i', width => {
  const { finish, select } = deferTaskSwitch();
  act(() => root.render(<SendingTask width={width} />));
  act(() => { finish(); });
  expect(select).not.toHaveBeenCalled();
  act(() => { drawer.handleSessionListDrawerClosed(); drawer.handleSessionListDrawerClosed(); });
  expect(select).toHaveBeenCalledOnce();
});

it.each(['manual', 'blur', 'new drawer', 'scope', 'cancel'])('does not replay a superseded Android drawer switch after %s', reason => {
  const { finish, select } = deferTaskSwitch();
  if (reason === 'manual') act(() => drawer.closeSessionListDrawer());
  else act(() => root.render(<SendingTask width={900} />));
  act(() => drawer.handleSessionListDrawerClosed());
  if (reason === 'blur') {
    state.focused = false;
    act(() => root.render(<SendingTask />));
    state.focused = true;
  }
  act(() => root.render(<SendingTask scope={reason === 'scope' ? 'next' : 'task'} />));
  if (reason === 'new drawer') act(() => drawer.openSessionListDrawer());
  act(() => { finish(reason !== 'cancel'); });
  if (reason !== 'new drawer') act(() => drawer.openSessionListDrawer());
  expect(drawer.sessionListDrawerOpen).toBe(true);
  expect(select).not.toHaveBeenCalled();
});


it('does not intercept narrow phones and navigates directly from a docked sidebar', () => {
  act(() => root.render(<Probe enabled={false} />)); act(() => drawer.openSessionListDrawer());
  expect(state.gesture.enabled).toBe(false); expect(drawer.sessionListDrawerOpen).toBe(false);
  act(() => root.render(<Probe persistent />)); const next = vi.fn();
  act(() => drawer.queueDrawerNavigation(next)); expect(next).toHaveBeenCalledTimes(1);
});

vi.mock('expo-router', () => ({ Stack: { Screen: () => null }, useLocalSearchParams: () => ({}) }));
vi.mock('expo-router/react-navigation', () => ({ useIsFocused: () => state.focused, usePreventRemove: vi.fn() }));
vi.mock('@/platform/gestureHandler', () => ({ GestureDetector: ({ children }: any) => children }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ PaneViewportProvider: ({ children }: any) => children,
  useAdaptiveWindow: () => ({ width: 669, height: 951, insets: { top: 88, bottom: 34, left: 0, right: 0 },
    regularWidth: true, reservedRegionsSupported: true, regions: [], barEdge: 'none' }) }));
vi.mock('@/session/RecentMessageHistories', () => ({ MessageHistoryOverlay: ({ children }: any) => children }));
vi.mock('@/session/SessionPaneDivider', () => ({ useSessionPaneDivider: () => ({ gesture: {}, edge: null, rowInset: 0 }),
  PaneEdgeInsetProvider: ({ children }: any) => children, usePaneEdgeInset: () => 0 }));
vi.mock('@/session/useSessionHeaderHeight', () => ({ useSessionHeaderHeight: () => 88 }));
vi.mock('@/session/ResidentHomeList', () => ({ useSessionSidebarWidthPreference: () => ({ width: 386, setWidth() {} }),
  useSessionPaneLayout: () => ({ persistent: state.persistent, sidebarWidth: 386, detail: { x: 0, y: 0, width: 669 }, resizeBounds: null }) }));
it('the group route wires the shared gesture and keeps one drawer while docking', () => {
  state.persistent = false; state.instances = 0;
  act(() => root.render(<BotGroupPaneLayout>{covered => <span>{covered ? 'covered' : 'visible'}</span>}</BotGroupPaneLayout>));
  expect(state.gesture.enabled).toBe(true); expect(state.pane.open).toBe(false);
  expect(node.textContent).toBe('visible');
  act(() => state.gesture.onOpen()); expect(state.pane.open).toBe(true);
  expect(node.textContent).toBe('covered');
  expect(state.pane.width).toBe(386); expect(state.pane.aboveSystemBar).toBe(true);
  state.persistent = true;
  act(() => root.render(<BotGroupPaneLayout>{covered => <span>{covered ? 'covered' : 'visible'}</span>}</BotGroupPaneLayout>));
  expect(state.pane.persistent).toBe(true); expect(state.pane.width).toBe(386);
  expect(state.gesture.enabled).toBe(false); expect(state.instances).toBe(1);
  act(() => state.pane.onColumnReady());
  state.persistent = false;
  act(() => root.render(<BotGroupPaneLayout>{covered => <span>{covered ? 'covered' : 'visible'}</span>}</BotGroupPaneLayout>));
  expect(state.gesture.enabled).toBe(true); expect(state.pane.open).toBe(false);
  expect(node.textContent).toBe('visible');
});

it('gives one haptic for a button opening, not duplicate taps or closing', () => {
  act(() => root.render(<Probe />));
  act(() => { drawer.openSessionListDrawer(); drawer.openSessionListDrawer(); });
  expect(haptic.mock.calls).toEqual([['commit']]);
  act(() => drawer.closeSessionListDrawer());
  act(() => drawer.handleSessionListDrawerClosed());
  expect(haptic).toHaveBeenCalledTimes(1);
  act(() => drawer.openSessionListDrawer());
  expect(haptic).toHaveBeenCalledTimes(2);
});
it('only gives pull feedback after the gesture commits an opening', () => {
  act(() => root.render(<Probe />));
  act(() => state.gesture.onOpen());
  expect(haptic).not.toHaveBeenCalled();
  act(() => { state.gesture.onCancel(); state.gesture.onSettle(false); });
  act(() => drawer.handleSessionListDrawerClosed());
  expect(haptic).not.toHaveBeenCalled();
  act(() => state.gesture.onOpen());
  act(() => state.gesture.onSettle(true));
  expect(haptic.mock.calls).toEqual([['commit']]);
});
it('keeps disabled and persistent layouts silent', () => {
  act(() => root.render(<Probe enabled={false} />));
  act(() => drawer.openSessionListDrawer());
  act(() => root.render(<Probe persistent />));
  act(() => drawer.openSessionListDrawer());
  expect(haptic).not.toHaveBeenCalled();
});

it('blocks floating drawer open and pull while a native sheet is active or dismissing, then resumes on dismiss', () => {
  const logs: Array<{ level: MobileDebugLevel; scope: MobileDebugScope; args: unknown[] }> = [];
  setMobileDebugSink((level, scope, args) => { logs.push({ level, scope, args }); });
  let sheetHandle!: NativeSheetPresentationHandle;
  function Scene({ sheetVisible, sheetName = 'session.modelSheet' }: { sheetVisible: boolean; sheetName?: string }) {
    sheetHandle = useNativeSheetPresentation({
      kind: 'composer-sheet',
      name: sheetName,
      visible: sheetVisible,
      awaitDismiss: true,
    });
    return <Probe />;
  }
  try {
    act(() => root.render(<Scene sheetVisible={false} />));
    expect(hasActiveNativeModal()).toBe(false);
    expect(state.gesture.enabled).toBe(true);

    act(() => root.render(<Scene sheetVisible />));
    expect(hasActiveNativeModal()).toBe(true);
    expect(state.gesture.enabled).toBe(false);
    act(() => {
      drawer.openSessionListDrawer();
      state.gesture.onOpen();
    });
    expect(drawer.sessionListDrawerOpen).toBe(false);
    expect(drawer.sessionListDrawerOverlayMounted).toBe(false);
    expect(haptic).not.toHaveBeenCalled();

    act(() => sheetHandle.markCloseRequested());
    act(() => root.render(<Scene sheetVisible={false} />));
    expect(hasActiveNativeModal()).toBe(true);
    expect(state.gesture.enabled).toBe(false);
    act(() => drawer.openSessionListDrawer());
    expect(drawer.sessionListDrawerOverlayMounted).toBe(false);

    act(() => sheetHandle.markDismissed());
    expect(hasActiveNativeModal()).toBe(false);
    expect(state.gesture.enabled).toBe(true);
    act(() => drawer.openSessionListDrawer());
    expect(drawer.sessionListDrawerOpen).toBe(true);
    expect(drawer.sessionListDrawerOverlayMounted).toBe(true);
    expect(haptic).toHaveBeenCalledTimes(1);

    act(() => root.render(<Scene sheetVisible sheetName="home.sessionOptions" />));
    expect(drawer.sessionListDrawerOpen).toBe(true);
    expect(drawer.sessionListDrawerOverlayMounted).toBe(true);

    expect(logs.some(entry => entry.scope === 'lifecycle' && entry.args[0] === 'task drawer open blocked')).toBe(true);
    expect(logs.some(entry =>
      entry.scope === 'lifecycle'
      && entry.args[0] === 'native sheet presentation'
      && (entry.args[1] as { phase?: string; name?: string })?.phase === 'dismissed'
      && (entry.args[1] as { name?: string })?.name === 'session.modelSheet',
    )).toBe(true);
  } finally {
    setMobileDebugSink(undefined);
  }
});

it.each(['reopened', 'dismissing again'] as const)('ignores stale sheet dismissals while %s and falls back safely', (phase) => {
  vi.useFakeTimers();
  let sheetHandle!: NativeSheetPresentationHandle;
  const logs: Array<{ level: MobileDebugLevel; scope: MobileDebugScope; args: unknown[] }> = [];
  setMobileDebugSink((level, scope, args) => { logs.push({ level, scope, args }); });
  function Scene({ sheetVisible, mounted = true }: { sheetVisible: boolean; mounted?: boolean }) {
    return <>
      {mounted ? <SheetProbe visible={sheetVisible} /> : null}
      <Probe />
    </>;
  }
  function SheetProbe({ visible }: { visible: boolean }) {
    sheetHandle = useNativeSheetPresentation({
      kind: 'composer-sheet',
      name: 'secret title https://example.com/private',
      visible,
      awaitDismiss: true,
    });
    return null;
  }
  try {
    act(() => root.render(<Scene sheetVisible />));
    expect(state.gesture.enabled).toBe(false);
    const presentLog = logs.find(entry =>
      entry.args[0] === 'native sheet presentation' && (entry.args[1] as { phase?: string })?.phase === 'present',
    );
    expect((presentLog?.args[1] as { name?: string })?.name).toBe('composer-sheet');

    act(() => root.render(<Scene sheetVisible={false} />));
    act(() => vi.advanceTimersByTime(NATIVE_SHEET_DISMISS_FALLBACK_MS - 100));
    expect(hasActiveNativeModal()).toBe(true);
    act(() => root.render(<Scene sheetVisible />));
    if (phase === 'reopened') {
      act(() => sheetHandle.markDismissed());
      expect(state.gesture.enabled).toBe(false);
      act(() => {
        drawer.openSessionListDrawer();
        state.gesture.onOpen();
      });
      expect(drawer.sessionListDrawerOverlayMounted).toBe(false);
      act(() => vi.advanceTimersByTime(NATIVE_SHEET_DISMISS_FALLBACK_MS));
      expect(hasActiveNativeModal()).toBe(true);
    }

    act(() => root.render(<Scene sheetVisible={false} />));
    if (phase === 'dismissing again') act(() => sheetHandle.markDismissed());
    act(() => vi.advanceTimersByTime(NATIVE_SHEET_DISMISS_FALLBACK_MS - 1));
    expect(hasActiveNativeModal()).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(hasActiveNativeModal()).toBe(false);
    expect(state.gesture.enabled).toBe(true);
    expect(logs.some(entry =>
      entry.level === 'warn'
      && entry.args[0] === 'native sheet presentation'
      && (entry.args[1] as { phase?: string })?.phase === 'dismiss-timeout',
    )).toBe(true);

    act(() => root.render(<Scene sheetVisible />));
    expect(hasActiveNativeModal()).toBe(true);
    act(() => root.render(<Scene sheetVisible mounted={false} />));
    expect(hasActiveNativeModal()).toBe(false);
    expect(state.gesture.enabled).toBe(true);
  } finally {
    setMobileDebugSink(undefined);
    vi.useRealTimers();
  }
});
