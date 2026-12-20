// @vitest-environment jsdom
vi.mock('@/session/SessionProjectMoveSheet', () => ({
  sessionAllowsProjectMove: () => false,
  useSessionProjectMoveSheet: () => ({ open: vi.fn(), parentClosed: vi.fn(), sheet: null }),
}));
vi.mock('@/session/SessionContextHeader', () => ({
  SessionContextHeader: () => null,
}));
import { createElement, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
vi.mock('@/session/TaskTags', () => ({ TaskMenuHeading: () => null, TaskTagsPanel: () => null }));
vi.mock('@/session/ComposerSheet', () => import('@/session/ComposerSheet.ios'));
vi.mock('@/session/ComposerNativeRow', () => import('@/session/ComposerNativeRow.ios'));
vi.mock('@/session/ComposerNativeSection', () => import('@/session/ComposerNativeSection.ios'));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ os: 'ios' }));
const clipboard = vi.hoisted(() => ({ setStringAsync: vi.fn(async () => true) }));

vi.mock('expo-clipboard', () => clipboard);
vi.mock('react-native', () => ({
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  View: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  Pressable: ({ children, accessibilityLabel, onPress, testID }: {
    children: ReactNode;
    accessibilityLabel?: string;
    onPress(): void;
    testID: string;
  }) => createElement('button', {
    'aria-label': accessibilityLabel,
    'data-testid': testID,
    onClick: onPress,
  }, children),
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
vi.mock('@/session/SessionActionSheetFrame', () => ({
  SessionActionSheetFrame: ({ children }: { children: ReactNode }) => createElement('session-action-sheet-frame', null, children),
}));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => createElement('span', null, children) }));
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: () => null }));
vi.mock('lucide-react-native', () => Object.fromEntries(
  ['Archive', 'ArchiveRestore', 'Clock', 'Folder', 'GitFork', 'Link2', 'Mail', 'MailOpen', 'Pencil', 'Pin', 'PinOff', 'Sparkles', 'Trash2']
    .map(name => [name, () => null]),
));
vi.mock('@/theme', () => ({
  iconSize: { lg: 24 },
  iconStroke: { regular: 2 },
  useThemedStyles: () => ({}),
  useTheme: () => ({ colors: { destructive: '#ff0000' } }),
}));

import { i18n } from '@/i18n';
import type { RemoteSession } from '@/session/types';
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

function menuRowId(row: Element) {
  return row.props.testID ?? row.props['data-testid'];
}

function menuRowPress(row: Element) {
  return (row.props.onPress ?? row.props.onClick) as () => void;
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
    { os: 'android', type: 'button', pinnedAt: null, pinAction: 'pin' },
    { os: 'android', type: 'button', pinnedAt: '2026-12-14T00:00:00Z', pinAction: 'unpin' },
  ])('$os copies the selected task link from the row before $pinAction', async ({ os, type, pinnedAt, pinAction }) => {
    platform.os = os;
    const { props, tree } = renderSheet({
      pinnedAt,
      session: { id: 'task-1', canonicalDeviceId: 'task-computer', deviceLinkDeviceId: 'current-route' },
    });
    const rows = collectByType(tree, type);
    const actionRows = rows.filter((row) => String(menuRowId(row)).startsWith('home.sessionActions.'));
    expect(actionRows.slice(0, 3).map(menuRowId)).toEqual([
      'home.sessionActions.rename',
      'home.sessionActions.copyLink',
      `home.sessionActions.${pinAction}`,
    ]);
    const copyLink = actionRows[1];

    await (menuRowPress(copyLink) as () => Promise<void>)();

    expect(clipboard.setStringAsync).toHaveBeenCalledExactlyOnceWith('cindy://session/task-1?device=task-computer');
    expect(props.onAction).not.toHaveBeenCalled();
  });

  it.each([['ios', 'Button'], ['android', 'button']])('%s renders and dispatches the fork row only when available', (os, type) => {
    platform.os = os;
    const button = (tree: unknown) => collectByType(tree, type!).find(row => menuRowId(row) === 'home.sessionActions.fork');
    const enabled = renderSheet({ allowFork: true });
    const fork = button(enabled.tree);
    expect(fork).toBeDefined();
    menuRowPress(fork!)();
    expect(enabled.props.onAction).toHaveBeenCalledExactlyOnceWith('fork');
    expect(button(renderSheet({ allowFork: false }).tree)).toBeUndefined();
    expect(button(renderSheet({ allowFork: true, sharingOnly: true }).tree)).toBeUndefined();
  });
  it.each([['ios', 'Button'], ['android', 'button']])('%s renders the mark-as-read row with its translated label only when the task is unread', (os, type) => {
    platform.os = os;
    const row = (tree: unknown) => collectByType(tree, type!).find(item => menuRowId(item) === 'home.sessionActions.markRead');
    const labelOf = (item: Element) => type === 'button'
      ? item.props['aria-label']
      : collectByType(item.props.children, 'Text')[0]?.props.children;
    const offered = renderSheet({ allowMarkRead: true });
    const markRead = row(offered.tree);
    expect(markRead).toBeDefined();
    expect(labelOf(markRead!)).toBe(i18n.t('session.row.markRead'));
    menuRowPress(markRead!)();
    expect(offered.props.onAction).toHaveBeenCalledExactlyOnceWith('markRead');
    expect(row(renderSheet({ allowMarkRead: false }).tree)).toBeUndefined();
    expect(row(renderSheet({ allowMarkRead: true, sharingOnly: true }).tree)).toBeUndefined();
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

describe('SessionOptionsPresenter copy feedback', () => {
  beforeEach(() => {
    platform.os = 'android';
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  const copyLabel = () => i18n.t('session.menu.copyLinkAction');
  const renderCopyMenu = () => {
    const session = { id: 'task-1', deviceLinkDeviceId: 'task-computer' } as RemoteSession;
    const props = { ...makeProps(), session };
    const view = render(createElement(SessionOptionsPresenter, props));
    return {
      setVisible: (visible: boolean) => view.rerender(createElement(SessionOptionsPresenter, { ...props, visible })),
    };
  };

  it('shows success until the feedback timer expires', async () => {
    renderCopyMenu();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: copyLabel() })); });

    act(() => { vi.advanceTimersByTime(1499); });
    expect(screen.getByRole('button', { name: i18n.t('session.menu.linkCopied') })).toBeDefined();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByRole('button', { name: copyLabel() })).toBeDefined();
  });

  it('shows clipboard failure and resets the label when reopened', async () => {
    clipboard.setStringAsync.mockRejectedValueOnce(new Error('clipboard unavailable'));
    const { setVisible } = renderCopyMenu();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: copyLabel() })); });

    expect(screen.getByRole('button', { name: i18n.t('session.menu.copyFailed') })).toBeDefined();
    setVisible(false);
    setVisible(true);
    expect(screen.getByRole('button', { name: copyLabel() })).toBeDefined();
  });
});

describe('SessionOptionsPresenter 平台分流', () => {
  it('非 iOS 走 Android 自绘 SessionActionSheet', () => {
    platform.os = 'android';
    const { tree } = renderSheet();
    expect(findByType(tree, 'session-action-sheet-frame')).not.toBeNull();
    expect(findByType(tree, 'SwiftUIBottomSheet')).toBeNull();
  });
});
