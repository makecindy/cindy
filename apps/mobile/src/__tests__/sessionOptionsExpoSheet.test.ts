vi.mock('@/session/SessionProjectMoveSheet', () => ({
  sessionAllowsProjectMove: () => false,
  useSessionProjectMoveSheet: () => ({ open: vi.fn(), parentClosed: vi.fn(), sheet: null }),
}));
vi.mock('@/session/SessionContextHeader', () => ({
  SessionContextHeader: () => null,
}));
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
vi.mock('@/session/TaskTags', () => ({ TaskMenuHeading: () => null, TaskTagsPanel: () => null }));
vi.mock('@/session/ComposerSheet', () => import('@/session/ComposerSheet.ios'));
vi.mock('@/session/ComposerNativeRow', () => import('@/session/ComposerNativeRow.ios'));
vi.mock('@/session/ComposerNativeSection', () => import('@/session/ComposerNativeSection.ios'));
import { beforeEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ os: 'ios' }));
const clipboard = vi.hoisted(() => ({ setStringAsync: vi.fn(async () => true) }));

vi.mock('expo-clipboard', () => clipboard);
vi.mock('react-native', () => ({
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  View: 'View',
  Pressable: 'Pressable',
  StyleSheet: { create: (styles: unknown) => styles },
  ScrollView: 'ScrollView',
  Platform: {
    get OS() {
      return platform.os;
    },
  },
}));
vi.mock('@expo/ui', () => ({
  BottomSheet: 'UniversalBottomSheet',
  Column: 'Column',
  Host: 'Host',
  List: 'List',
  ListItem: 'ListItem',
  Text: 'Text',
}));
vi.mock('@expo/ui/swift-ui', () => ({
  BottomSheet: 'SwiftUIBottomSheet',
  Group: 'Group',
  RNHostView: 'RNHostView',
  Form: 'Form',
  Button: 'Button',
  HStack: 'HStack',
  Image: 'Image',
  Spacer: 'Spacer',
  Text: 'Text',
  VStack: 'VStack',
  Section: 'Section',
  Rectangle: 'Rectangle',
  ZStack: 'ZStack',
}));
vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  ...Object.fromEntries(
    [
      'accessibilityAddTraits',
      'accessibilityLabel',
      'contentShape',
      'containerRelativeFrame',
      'buttonStyle',
      'disabled',
      'environment',
      'font',
      'foregroundStyle',
      'onGeometryChange',
      'listRowInsets',
      'listRowBackground',
      'presentationDetents',
      'interactiveDismissDisabled',
      'scrollContentBackground',
      'scrollDismissesKeyboard',
    ].map((name) => [name, (params: unknown) => ({ modifier: name, params })]),
  ),
  shapes: { rectangle: () => ({ shape: 'rectangle' }) },
  frame: (params: unknown) => ({ modifier: 'frame', params }),
  padding: (params: unknown) => ({ modifier: 'padding', params }),
  presentationDragIndicator: (visibility: unknown) => ({
    modifier: 'presentationDragIndicator',
    visibility,
  }),
}));
vi.mock('@/session/SessionActionSheetFrame', () => ({ SessionActionSheetFrame: 'SessionActionSheetFrame' }));
vi.mock('@/components/AppText', () => ({ Text: 'Text' }));
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: 'BlurBackdrop' }));
vi.mock('lucide-react-native', () => Object.fromEntries(
  ['Archive', 'ArchiveRestore', 'Clock', 'Folder', 'GitFork', 'Link2', 'Pencil', 'Pin', 'PinOff', 'Sparkles', 'Trash2']
    .map(name => [name, name]),
));
vi.mock('@/theme', () => ({
  iconSize: { lg: 24 },
  iconStroke: { regular: 2 },
  useThemedStyles: () => ({}),
  useTheme: () => ({ colors: { destructive: '#ff0000' } }),
}));

import { SessionOptionsPresenter } from '@/session/SessionOptionsExpoSheet';
import type { SessionSwipeAction } from '@/session/swipeRowRegistry';

interface Element {
  type: unknown;
  props: Record<string, unknown> & { children?: unknown };
}

function renderTree(element: unknown): unknown {
  let current = element;
  while (isElement(current) && typeof current.type === 'function') {
    const element = current;
    renderToStaticMarkup(
      createElement(function Capture() {
        current = (element.type as (p: unknown) => unknown)(element.props);
        return null;
      }),
    );
  }
  return current;
}

function isElement(value: unknown): value is Element {
  return typeof value === 'object' && value !== null && 'type' in value && 'props' in value;
}

function findByType(node: unknown, type: string): Element | null {
  const expanded = renderTree(node);
  if (Array.isArray(expanded)) {
    for (const child of expanded) {
      const hit = findByType(child, type);
      if (hit) return hit;
    }
    return null;
  }
  if (!isElement(expanded)) return null;
  if (expanded.type === type) return expanded;
  return findByType(expanded.props.children, type);
}

function collectByType(node: unknown, type: string, out: Element[] = []): Element[] {
  const expanded = renderTree(node);
  if (Array.isArray(expanded)) {
    for (const child of expanded) collectByType(child, type, out);
    return out;
  }
  if (!isElement(expanded)) return out;
  if (expanded.type === type) out.push(expanded);
  collectByType(expanded.props.children, type, out);
  return out;
}

function makeProps(overrides: Record<string, unknown> = {}) {
  return {
    onAction: vi.fn(),
    onClose: vi.fn(),
    onClosed: vi.fn(),
    pinnedAt: null,
    status: 'active',
    visible: true,
    ...overrides,
  };
}

function renderSheet(overrides: Record<string, unknown> = {}) {
  const props = makeProps(overrides);
  const tree = createElement(SessionOptionsPresenter, props);
  return { props, tree };
}

beforeEach(() => {
  platform.os = 'ios';
  clipboard.setStringAsync.mockClear();
});

describe('SessionOptionsExpoSheet 关闭生命周期', () => {
  it('用 swift-ui BottomSheet,而不是回调语义不同的通用 @expo/ui 封装', () => {
    const { tree } = renderSheet();
    expect(findByType(tree, 'SwiftUIBottomSheet')).not.toBeNull();
    expect(findByType(tree, 'UniversalBottomSheet')).toBeNull();
  });

  it('onDismiss(已完全消失)只触发 onClosed —— 延迟的删除确认据此才能弹出', () => {
    const { props, tree } = renderSheet();
    const sheet = findByType(tree, 'SwiftUIBottomSheet');
    expect(sheet).not.toBeNull();

    (sheet!.props.onDismiss as () => void)();

    expect(props.onClosed).toHaveBeenCalledTimes(1);
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('onIsPresentedChange(false)(用户下拉 / 点背板)只触发 onClose', () => {
    const { props, tree } = renderSheet();
    const sheet = findByType(tree, 'SwiftUIBottomSheet');

    (sheet!.props.onIsPresentedChange as (p: boolean) => void)(false);

    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(props.onClosed).not.toHaveBeenCalled();
  });

  it('onIsPresentedChange(true)(打开)不触发任何关闭回调', () => {
    const { props, tree } = renderSheet();
    const sheet = findByType(tree, 'SwiftUIBottomSheet');

    (sheet!.props.onIsPresentedChange as (p: boolean) => void)(true);

    expect(props.onClose).not.toHaveBeenCalled();
    expect(props.onClosed).not.toHaveBeenCalled();
  });

  it('程序化关闭(visible=false)后 onDismiss 仍然触发 onClosed', () => {
    const { props, tree } = renderSheet({ visible: false });
    const sheet = findByType(tree, 'SwiftUIBottomSheet');
    expect(sheet!.props.isPresented).toBe(false);

    (sheet!.props.onDismiss as () => void)();

    expect(props.onClosed).toHaveBeenCalledTimes(1);
  });

  it('visible 直接驱动 isPresented', () => {
    expect(
      findByType(renderSheet({ visible: true }).tree, 'SwiftUIBottomSheet')!.props.isPresented,
    ).toBe(true);
  });
});

describe('SessionOptionsExpoSheet 菜单接线', () => {
  it.each([
    { os: 'ios', type: 'Button', pinnedAt: null, pinAction: 'pin' },
    { os: 'ios', type: 'Button', pinnedAt: '2026-12-14T00:00:00Z', pinAction: 'unpin' },
    { os: 'android', type: 'Pressable', pinnedAt: null, pinAction: 'pin' },
    { os: 'android', type: 'Pressable', pinnedAt: '2026-12-14T00:00:00Z', pinAction: 'unpin' },
  ])('$os copies the selected task link from the row before $pinAction', async ({ os, type, pinnedAt, pinAction }) => {
    platform.os = os;
    const { props, tree } = renderSheet({
      pinnedAt,
      session: { id: 'task-1', canonicalDeviceId: 'task-computer', deviceLinkDeviceId: 'current-route' },
    });
    const rows = collectByType(tree, type);
    const actionRows = rows.filter((row) => String(row.props.testID).startsWith('home.sessionActions.'));
    expect(actionRows.slice(0, 3).map((row) => row.props.testID)).toEqual([
      'home.sessionActions.rename',
      'home.sessionActions.copyLink',
      `home.sessionActions.${pinAction}`,
    ]);
    const copyLink = actionRows[1];

    await (copyLink.props.onPress as () => Promise<void>)();

    expect(clipboard.setStringAsync).toHaveBeenCalledExactlyOnceWith('cindy://session/task-1?device=task-computer');
    expect(props.onAction).not.toHaveBeenCalled();
  });

  it.each([['ios', 'Button'], ['android', 'Pressable']])('%s renders and dispatches the fork row only when available', (os, type) => {
    platform.os = os;
    const button = (tree: unknown) => collectByType(tree, type!).find(row => row.props.testID === 'home.sessionActions.fork');
    const enabled = renderSheet({ allowFork: true });
    const fork = button(enabled.tree);
    expect(fork).toBeDefined();
    (fork!.props.onPress as () => void)();
    expect(enabled.props.onAction).toHaveBeenCalledExactlyOnceWith('fork');
    expect(button(renderSheet({ allowFork: false }).tree)).toBeUndefined();
    expect(button(renderSheet({ allowFork: true, sharingOnly: true }).tree)).toBeUndefined();
  });
  it('每个菜单项把自己的 action 透传给 onAction(含删除)', () => {
    const { props, tree } = renderSheet();
    const items = collectByType(tree, 'Button').filter((item) =>
      String(item.props.testID).startsWith('home.sessionActions.'),
    );
    const actions = items.map((item) =>
      String(item.props.testID).replace('home.sessionActions.', ''),
    );

    expect(actions).toContain('delete');
    expect(actions).toContain('rename');

    const deleteItem = items.find((item) => item.props.testID === 'home.sessionActions.delete');
    (deleteItem!.props.onPress as () => void)();
    expect(props.onAction).toHaveBeenCalledWith<[SessionSwipeAction]>('delete');
  });
});

describe('SessionOptionsPresenter 平台分流', () => {
  it('非 iOS 走 Android 自绘 SessionActionSheet', () => {
    platform.os = 'android';
    const { tree } = renderSheet();
    expect(findByType(tree, 'SessionActionSheetFrame')).not.toBeNull();
    expect(findByType(tree, 'SwiftUIBottomSheet')).toBeNull();
  });
});
