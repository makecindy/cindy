// @vitest-environment jsdom
import { act, useImperativeHandle, useRef, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TaskTagsPanel } from '@/session/TaskTags';
import { resetTaskTagCatalogCache } from '@/session/taskTagCatalogCache';
import type { RemoteSession } from '@/session/types';

const native = vi.hoisted(() => ({
  dimensions: { width: 1_120, height: 800 },
  list: null as null | {
    onScroll(event: { nativeEvent: { contentOffset: { y: number } } }): void;
    onLayout(event: { nativeEvent: { layout: { height: number } } }): void;
    onContentSizeChange(width: number, height: number): void;
    style: { maxHeight: number };
  },
  thumb: null as null | (() => { height: number; y: number }),
  handleRenders: 0,
  scrollTo: vi.fn(),
  invoke: vi.fn(),
  dragAdjustments: new Map<string, (event: { nativeEvent: { actionName: string } }) => void>(),
  name: (key: string, options?: { name?: string }) => options?.name ? key + ':' + options.name : key,
}));
vi.mock('react-native', () => {
  const View = ({ children, style, accessibilityRole, accessibilityLabel, onAccessibilityAction }: any) => {
    if (accessibilityRole === 'adjustable') {
      native.handleRenders++;
      native.dragAdjustments.set(accessibilityLabel, onAccessibilityAction);
    }
    const layers = Array.isArray(style) ? style : [style];
    const base = layers.find(layer => layer?.width === 4 && typeof layer?.height === 'number');
    if (base) native.thumb = () => {
      const motion = layers.find(layer => layer?.sample)?.sample() ?? base;
      return { height: base.height, y: motion.transform[0].translateY };
    };
    return <div data-thumb={base ? 'true' : undefined}>{children}</div>;
  };
  const ScrollView = ({ children, ref, onScroll, onLayout, onContentSizeChange, style }: any) => {
    useImperativeHandle(ref, () => ({ scrollTo: native.scrollTo }), []);
    if (onScroll) native.list = { onScroll, onLayout, onContentSizeChange, style };
    return <div>{children}</div>;
  };
  const Pressable = ({ children, disabled, onPress, accessibilityLabel, accessibilityState }: any) => (
    <button disabled={disabled} onClick={onPress} aria-label={accessibilityLabel}
      aria-pressed={accessibilityState?.selected}>{children}</button>
  );
  return { Platform: { OS: 'android' }, View, Pressable, ScrollView,
    useWindowDimensions: () => native.dimensions };
});
vi.mock('react-native-reanimated', async () => {
  const { View } = await import('react-native');
  return {
    default: { View },
    useSharedValue: (value: unknown) => useRef({ value }).current,
    // Observe the worklet math, not native timing or animation.
    useAnimatedStyle: (sample: () => unknown) => ({ sample }),
    runOnJS: (fn: unknown) => fn, withTiming: (value: unknown) => value,
    Easing: { bezier: () => null }, cancelAnimation: vi.fn(), ReduceMotion: { System: 'system' },
  };
});
vi.mock('@/platform/gestureHandler', () => {
  const pan: any = new Proxy({}, { get: () => () => pan });
  return { Gesture: { Pan: () => pan }, GestureDetector: ({ children }: { children: ReactNode }) => children };
});
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'fixture-user' } }) }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: { textSecondary: 'gray' } }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: native.name }) }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span>, TextInput: () => null }));
vi.mock('@/components/MobilePrimitives', () => ({ ScreenBackButton: () => null }));
vi.mock('@/components/mobileInteractionStyles', () => ({ mobileInteractionStyles: { pressed: { opacity: 0.72 } } }));
vi.mock('lucide-react-native', () => ({ GripVertical: () => null, Pencil: () => null, MoreHorizontal: () => null }));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ status: 'online', connectionEpoch: 1, recoveringDeviceIds: new Set(),
    getPresenceAvailability: () => true, invoke: native.invoke }),
  subscribeRemoteTaskTagsChanged: () => () => {},
}));
vi.mock('@/session/remoteSessionStore', () => ({
  remoteSessionStore: { getSessions: () => [], subscribe: () => () => {} },
  useRemoteSessions: () => [],
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  resetTaskTagCatalogCache();
  native.dimensions = { width: 1_120, height: 800 };
  native.list = null;
  native.thumb = null;
  native.handleRenders = 0;
  native.invoke.mockReset();
  native.scrollTo.mockClear();
  native.dragAdjustments.clear();
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));

it.each([3, 200])('moves the thumb without rendering %s Android tag rows on each scroll', async count => {
  const tags = Array.from({ length: count }, (_, i) => ({
    id: 'tag-' + i, name: 'Custom ' + i, nameCustomized: true,
    color: 'red' as const, revision: 1, favoriteOrder: null,
  }));
  const session = { id: 'fixture-task', canonicalDeviceId: 'fixture-host', tags: [tags[0]] } as RemoteSession;
  native.invoke.mockResolvedValue({ tags, sessions: [] });
  const onExpandedChange = vi.fn();
  const render = (expanded = true) => act(async () => root.render(
    <TaskTagsPanel expanded={expanded} onExpandedChange={onExpandedChange} session={session} />,
  ));
  await render();
  const snapshot = () => [...container.querySelectorAll('button[aria-pressed]')].map(button =>
    [button.getAttribute('aria-label'), button.getAttribute('aria-pressed'), button.textContent]);
  const first = snapshot();
  expect(first).toHaveLength(count);
  expect(first[0]).toEqual(['Custom 0', 'true', '✓']);
  expect(native.list?.style.maxHeight).toBe(528);
  const contentHeight = 44 * count;
  const layout = (height: number) => act(() => {
    native.list!.onLayout({ nativeEvent: { layout: { height } } });
    native.list!.onContentSizeChange(native.dimensions.width, contentHeight);
  });
  const sequence = (viewport: number) => {
    const range = contentHeight - viewport;
    const height = Math.max(24, viewport ** 2 / contentHeight);
    for (const factor of [-0.25, 0, 0.05, 0.15, 0.28, 0.40, 0.54, 0.63, 0.75, 0.86, 1, 1.3]) {
      act(() => native.list!.onScroll({ nativeEvent: { contentOffset: { y: range * factor } } }));
      expect(container.querySelector('[data-thumb]')).not.toBeNull();
      expect(native.thumb!().height).toBe(height);
      expect(native.thumb!().y).toBeCloseTo(Math.max(0, Math.min(1, factor)) * (viewport - height), 9);
      expect(snapshot()).toEqual(first);
    }
  };
  layout(count === 3 ? 100 : 440);
  native.handleRenders = 0;
  sequence(count === 3 ? 100 : 440);
  const wide = native.handleRenders;
  native.dimensions = { width: 420, height: 500 };
  await render();
  expect(native.list?.style.maxHeight).toBe(260);
  layout(count === 3 ? 80 : 248);
  native.handleRenders = 0;
  sequence(count === 3 ? 80 : 248);
  const narrow = native.handleRenders;
  layout(contentHeight);
  expect(container.querySelector('[data-thumb]')).toBeNull();

  // Attaching and reordering remain actual task-tag actions after scrolling.
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Custom 1"]')!.click());
  expect(native.invoke.mock.calls.at(-1)?.[2][0]).toMatchObject({ action: 'attach', tagIds: ['tag-1'] });
  await act(async () => native.dragAdjustments.get('taskTags.reorderLabel:Custom 0')!({ nativeEvent: { actionName: 'increment' } }));
  expect(native.invoke.mock.calls.at(-1)?.[2][0]).toMatchObject({
    action: 'reorder', expectedOrder: tags.map(tag => tag.id),
    tagIds: [tags[1].id, tags[0].id, ...tags.slice(2).map(tag => tag.id)],
  });
  await render(false);
  await render(true);
  layout(count === 3 ? 80 : 248);
  expect(native.scrollTo).toHaveBeenLastCalledWith({ y: 0, animated: false });
  expect(native.thumb!().y).toBe(0);
  expect(native.invoke).toHaveBeenCalledTimes(3);
  expect({ wide, narrow }).toEqual({ wide: 0, narrow: 0 });
});
