// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useTaskListBack, useTaskListNativeBackMatchesHome } from '@/utils/useTaskListBack';
import { TaskListTransitionContext, useTaskListTransition } from '@/session/SessionDrawerNavigationContext';
import { taskListScreenAnimation } from '@/session/taskListNavigationPolicy';

const h = vi.hoisted(() => ({ dismiss: vi.fn(), dismissTo: vi.fn(), reset: vi.fn(),
  back: vi.fn(), replace: vi.fn(), canGoBack: true,
  focused: true, routes: [] as { name: string; key?: string; params?: object }[],
  stateListeners: new Set<() => void>() }));
vi.mock('react-native', () => ({ Keyboard: { dismiss: vi.fn() }, Platform: { OS: 'ios' } }));
vi.mock('expo-router', () => ({ usePathname: () => '/sessions/s1',
  useRouter: () => ({ dismiss: h.dismiss, dismissTo: h.dismissTo, back: h.back, replace: h.replace, canGoBack: () => h.canGoBack }),
  useNavigation: () => ({
    isFocused: () => h.focused,
    getState: () => ({ routes: h.routes, index: h.routes.length - 1 }),
    reset: h.reset,
    addListener: (_event: string, listener: () => void) => {
      h.stateListeners.add(listener);
      return () => { h.stateListeners.delete(listener); };
    },
  }) }));
let root: ReturnType<typeof createRoot>, host: HTMLDivElement;
let transition: ReturnType<typeof useTaskListTransition>;
function BackButton({ singleLevelHomeBack }: { singleLevelHomeBack?: () => void }) {
  return createElement('button', { onClick: useTaskListBack(singleLevelHomeBack ? { singleLevelHomeBack } : undefined) }, 'back');
}
function StackProbe({ singleLevelHomeBack }: { singleLevelHomeBack?: () => void }) {
  transition = useTaskListTransition();
  return createElement(TaskListTransitionContext.Provider, { value: transition.run },
    createElement(BackButton, { singleLevelHomeBack }));
}
function GestureProbe({ enabled = true }: { enabled?: boolean }) {
  return createElement('span', { 'data-matches': String(useTaskListNativeBackMatchesHome(enabled)) });
}
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); vi.clearAllMocks(); h.focused = true; h.canGoBack = true; h.stateListeners.clear();
  host = document.createElement('div'); root = createRoot(host); });
afterEach(() => act(() => root.unmount()));
it.each(['sessions/[sessionId]', 'companions/groups/[groupId]', 'companions/cloud/[actorId]'])('returns from %s straight to the existing task list', name => {
  h.routes = [{ name: 'index', key: 'original-home', params: { search: 'kept' } },
    { name: 'sessions/[sessionId]' }, { name: 'companions/groups/[groupId]' }, { name }];
  act(() => root.render(createElement(BackButton)));
  act(() => host.querySelector('button')!.click());
  expect(h.dismiss).toHaveBeenCalledExactlyOnceWith(3);
  expect(h.dismissTo).not.toHaveBeenCalled();
  expect(h.reset).not.toHaveBeenCalled();
});
it('returns a cold deep link to the task list without backing into another conversation', () => {
  h.routes = [{ name: 'companions/groups/[groupId]' }];
  act(() => root.render(createElement(BackButton)));
  act(() => host.querySelector('button')!.click());
  expect(h.dismissTo).toHaveBeenCalledExactlyOnceWith('/devices');
});
it('ignores a delayed return from a conversation that is no longer focused', () => {
  h.routes = [{ name: 'index' }, { name: 'sessions/[sessionId]' }]; h.focused = false;
  act(() => root.render(createElement(BackButton)));
  act(() => host.querySelector('button')!.click());
  expect(h.dismiss).not.toHaveBeenCalled();
  expect(h.dismissTo).not.toHaveBeenCalled();
});
it('falls back synchronously when TaskListTransitionContext is busy instead of dropping back navigation', () => {
  h.routes = [{ name: 'index' }, { name: 'companions/groups/[groupId]' }, { name: 'sessions/[sessionId]' }];
  const busyTransition = vi.fn(() => false);
  act(() => root.render(createElement(TaskListTransitionContext.Provider, { value: busyTransition }, createElement(BackButton))));
  act(() => host.querySelector('button')!.click());
  expect(busyTransition).toHaveBeenCalledOnce();
  expect(h.dismiss).toHaveBeenCalledExactlyOnceWith(2);
});
it('tracks whether a single native pop returns directly to Home across stack updates', () => {
  h.routes = [{ name: 'index' }, { name: 'companions/groups/[groupId]' }];
  act(() => root.render(createElement(GestureProbe)));
  expect(host.querySelector('span')!.getAttribute('data-matches')).toBe('true');
  h.routes = [{ name: 'index' }, { name: 'companions/groups/[groupId]' }, { name: 'sessions/[sessionId]' }];
  act(() => { h.stateListeners.forEach(listener => listener()); });
  expect(host.querySelector('span')!.getAttribute('data-matches')).toBe('false');
});
it('returns a companion main conversation from Home with one guarded pop and no instant transition', () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  try {
    h.routes = [{ name: 'index' }, { name: 'sessions/[sessionId]', params: { sessionId: 's1', deviceId: 'mac' } }];
    act(() => root.render(createElement(StackProbe, { singleLevelHomeBack: h.back })));
    act(() => host.querySelector('button')!.click());
    expect(h.back).toHaveBeenCalledOnce();
    expect(h.dismiss).not.toHaveBeenCalled();
    expect(frames).toHaveLength(0);
    expect(transition.instant).toBe(false);
    expect(taskListScreenAnimation(h.routes[1].params, transition.instant)).toBe('default');
  } finally { vi.unstubAllGlobals(); }
});
it('keeps focus protection for the single-level companion return', () => {
  h.routes = [{ name: 'index' }, { name: 'sessions/[sessionId]', params: { sessionId: 's1', deviceId: 'mac' } }];
  h.focused = false;
  act(() => root.render(createElement(StackProbe, { singleLevelHomeBack: h.back })));
  act(() => host.querySelector('button')!.click());
  expect(h.back).not.toHaveBeenCalled();
  expect(h.dismiss).not.toHaveBeenCalled();
  expect(transition.instant).toBe(false);
});
it('keeps the instant task-list return for a sidebar-entered conversation', () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  try {
    h.routes = [{ name: 'index' }, { name: 'sessions/[sessionId]', params: { sessionId: 's1', deviceId: 'mac', taskListEntry: 'sidebar' } }];
    act(() => root.render(createElement(StackProbe, { singleLevelHomeBack: h.back })));
    act(() => host.querySelector('button')!.click());
    expect(transition.instant).toBe(true);
    expect(h.back).not.toHaveBeenCalled();
    expect(frames).toHaveLength(1);
    act(() => frames.shift()!(0));
    expect(h.dismiss).toHaveBeenCalledExactlyOnceWith(1);
  } finally { vi.unstubAllGlobals(); }
});
it('keeps the instant multi-level return to Home', () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  try {
    h.routes = [
      { name: 'index' },
      { name: 'sessions/[sessionId]', params: { sessionId: 's1', deviceId: 'mac' } },
      { name: 'sessions/[sessionId]', params: { sessionId: 's2', deviceId: 'mac' } },
    ];
    act(() => root.render(createElement(StackProbe, { singleLevelHomeBack: h.back })));
    act(() => host.querySelector('button')!.click());
    expect(transition.instant).toBe(true);
    expect(h.back).not.toHaveBeenCalled();
    expect(frames).toHaveLength(1);
    act(() => frames.shift()!(0));
    expect(h.dismiss).toHaveBeenCalledExactlyOnceWith(2);
  } finally { vi.unstubAllGlobals(); }
});
it.each(['companions/groups/[groupId]', 'companions/cloud/[actorId]'])(
  'returns a single-level %s conversation from Home with a native pop instead of an instant dismiss', name => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    try {
      h.routes = [{ name: 'index' }, { name, params: { deviceId: 'mac' } }];
      act(() => root.render(createElement(StackProbe)));
      act(() => host.querySelector('button')!.click());
      expect(h.back).toHaveBeenCalledOnce();
      expect(h.dismiss).not.toHaveBeenCalled();
      expect(frames).toHaveLength(0);
      expect(transition.instant).toBe(false);
      expect(taskListScreenAnimation(h.routes[1].params, transition.instant)).toBe('default');
    } finally { vi.unstubAllGlobals(); }
  });
