// @vitest-environment jsdom
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ registrations: 0, dark: false, language: 'en', barEdge: 'right',
  nativePresses: new Map<string, () => void>(),
}));
type Options = { left?: ReactNode; right?: ReactNode; headerTitle?: (() => ReactNode) | string; headerTintColor?: string };
const Registry = createContext<(key: symbol, value?: Options) => void>(() => {});
function useOptions(options: Options) {
  const key = useRef(Symbol()).current;
  const update = useContext(Registry);
  useLayoutEffect(() => { update(key, options); return () => update(key); }, [key, options, update]);
}
function Toolbar({ children, placement }: { children?: ReactNode; placement: string }) {
  useOptions(useMemo(() => ({ [placement]: children }), [children, placement]));
  return null;
}
function Button({ accessibilityLabel, onPress, disabled, icon }: any) {
  h.nativePresses.set(accessibilityLabel, onPress);
  return <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress} data-icon={typeof icon === 'string' ? icon : undefined} data-native-item={icon != null || undefined} />;
}
function Box({ children, testID, style }: any) { return <div data-testid={testID} style={style}>{children}</div>; }
vi.mock('expo-router', () => ({ Stack: {
  Screen: ({ options }: { options: Options }) => { useOptions(options); return null; },
  Toolbar: Object.assign(Toolbar, { Button, View: Box }),
} }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' }, View: Box, StyleSheet: { create: (value: unknown) => value },
  Pressable: ({ children, onPress, disabled, testID }: any) => <div data-testid={testID} onClick={disabled ? undefined : onPress}>{children}</div>,
}));
vi.mock('lucide-react-native', () => ({ Menu: () => null, Folder: () => null, Monitor: () => null,
  Smartphone: () => null, Gamepad2: () => null, Timer: () => <span data-testid="timer" />,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => `${h.language}:${key}` }) }));
vi.mock('@/theme', async () => ({ ...await import('@/theme/tokens'),
  useTheme: () => ({ mode: h.dark ? 'dark' : 'light', colors: { textPrimary: h.dark ? 'white' : 'black' } }),
}));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => ({ barEdge: h.barEdge }) }));
vi.mock('@/session/HomeHeaderGlassButton', () => ({ HomeHeaderGlassButton: Button }));
vi.mock('@/session/SessionHeaderNativeControls', () => import('@/session/SessionHeaderNativeControls.ios'));
vi.mock('@/components/AppText', () => ({ Text: ({ children, testID }: any) => <span data-testid={testID}>{children}</span> }));
vi.mock('@/components/QuietSyncIndicator', () => ({ QuietSyncIndicator: ({ active }: any) => active ? <span data-testid="syncing" /> : null }));
vi.mock('@/session/TaskTags', () => ({ TaskTagDots: ({ tags, onPress }: any) =>
  <button aria-label="tags" onClick={onPress}>{tags?.map((tag: any) => tag.name).join(',')}</button> }));
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: () => null, FLOATING_CHROME_BLUR_INTENSITY: 0 }));
vi.mock('@/platform/chrome/nativeGlassButtonStyle.ios', () => ({ useNativeGlassGroupStyle: () => [] }));
vi.mock('@/platform/chrome/NativeChromeBackButton.ios', () => ({ NativeChromeBackButton: ({ label, onPress }: any) =>
  <Button accessibilityLabel={label} onPress={onPress} /> }));
vi.mock('@expo/ui', () => ({ Host: Box }));
vi.mock('@expo/ui/swift-ui', () => ({
  HStack: Box, VStack: ({ modifiers, children, testID }: any) => {
    if (!modifiers?.some((m: any) => m.accessibilityAddTraits)) return <div>{children}</div>;
    const read = (name: string) => modifiers.find((m: any) => m[name])?.[name];
    h.nativePresses.set(read('accessibilityLabel'), read('onTapGesture'));
    return <button data-testid={testID} aria-label={read('accessibilityLabel')} disabled={read('disabled')}
      onClick={read('onTapGesture')} onContextMenu={read('onLongPressGesture')}>{children}</button>;
  }, RNHostView: Box, Mask: Object.assign(Box, { Content: Box }), Rectangle: () => null,
  Button: ({ onPress, modifiers, label, children }: any) => <button onClick={onPress}
    aria-label={modifiers.find((m: any) => m.accessibilityLabel)?.accessibilityLabel ?? label}
    title={modifiers.find((m: any) => m.accessibilityHint)?.accessibilityHint}
    disabled={modifiers.some((m: any) => m.disabled)}>{children}</button>,
}));
vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  ...Object.fromEntries(['accessibilityAddTraits', 'onTapGesture', 'onLongPressGesture', 'accessibilityHint', 'accessibilityElement', 'accessibilityLabel', 'background',
    'buttonStyle', 'contentShape', 'disabled', 'frame', 'foregroundStyle', 'labelStyle'].map(name => [name, (value: unknown) => ({ [name]: value })])),
  shapes: { rectangle: () => ({}) },
}));

import { SessionStackActions, SessionStackHeader } from '@/session/SessionStackHeader';
import { SystemNavigationBack } from '@/platform/chrome/SystemNavigationBack';

function Navigator({ page }: { page: () => ReactNode }) {
  const [entries, setEntries] = useState(new Map<symbol, Options>());
  const update = useMemo(() => (key: symbol, options?: Options) => {
    if (options) h.registrations++;
    setEntries(previous => {
      const next = new Map(previous);
      if (options) next.set(key, options); else next.delete(key);
      return next;
    });
  }, []);
  return <Registry.Provider value={update}>{page()}
    <nav>{[...entries.values()].map((options, index) => <div key={index} data-tint={options.headerTintColor}>
      {typeof options.headerTitle === 'function' ? options.headerTitle() : null}{options.left}{options.right}
    </div>)}</nav>
  </Registry.Provider>;
}
beforeEach(() => { h.registrations = 0; h.dark = false; h.language = 'en'; h.barEdge = 'right'; h.nativePresses.clear(); });
afterEach(cleanup);
const names = {
  desktop: 'en:remoteDesktop.title', files: 'en:session.presentation.overview.actions.files.a11y',
  details: 'en:session.menu.details', back: 'en:shared.back', list: 'en:home.drawer.openA11y',
};
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
function setup(horizontal: boolean) {
  h.barEdge = horizontal ? 'none' : 'right';
  let task = 'A', plugin = false;
  let available = true, detailsOnly = false, filesDisabled = false, live = false, list = true, portrait = false;
  let title = 'Task', notice: string | null = null, tag = 'Tag', automation = false, syncing = false, rename = true;
  const actions: string[] = [];
  const page = () => {
    const current = task;
    const action = (name: string) => () => { actions.push(`${current}:${name}`); };
    const props = { available, detailsOnly, onDetails: action('details'), shortcuts: [
      plugin ? { id: 'play', label: 'Play', icon: 'gamepad' as const, onPress: action('play') }
        : { id: 'desktop', label: h.language + ':remoteDesktop.title', icon: 'desktop' as const, onPress: action('desktop') },
      live ? { id: 'live', label: 'Live screen', icon: 'screen' as const, onPress: action('live') }
        : { id: 'files', label: h.language + ':session.presentation.overview.actions.files.a11y',
          icon: 'files' as const, disabled: filesDisabled, onPress: action('files') },
    ] };
    return horizontal ? <SessionStackHeader listOnly={portrait && list} {...props} titleMaxWidth={240} title={title}
      tags={[{ id: 'tag', name: tag, color: 'red', favoriteOrder: null, revision: 1 }]}
      automation={automation ? { label: 'Automations', onPress: action('automation') } : undefined}
      notice={notice} syncing={syncing} syncingImmediately={false}
      onTagsPress={action('tags')} onTitleDoubleTap={rename ? action('rename') : undefined}
      onBack={action('back')} onOpenSessionList={list ? action('list') : undefined} />
      : <SessionStackActions {...props} />;
  };
  const view = render(<Navigator page={page} />);
  return { actions, view, refresh() { view.rerender(<Navigator page={page} />); },
    change(next: Partial<{ plugin: boolean; task: string; available: boolean; detailsOnly: boolean; filesDisabled: boolean; live: boolean; list: boolean; portrait: boolean;
      title: string; notice: string | null; tag: string; automation: boolean; syncing: boolean; rename: boolean }>) {
      plugin = next.plugin ?? plugin; task = next.task ?? task; available = next.available ?? available; detailsOnly = next.detailsOnly ?? detailsOnly;
      filesDisabled = next.filesDisabled ?? filesDisabled; live = next.live ?? live; list = next.list ?? list; portrait = next.portrait ?? portrait;
      title = next.title ?? title; notice = next.notice === undefined ? notice : next.notice;
      tag = next.tag ?? tag; automation = next.automation ?? automation; syncing = next.syncing ?? syncing; rename = next.rename ?? rename;
      this.refresh();
    } };
}

it.each([false, true])('settles the %s horizontal header and keeps every button on the latest task', horizontal => {
  const page = setup(horizontal);
  const settled = h.registrations;
  page.refresh();
  page.change({ task: 'B' });
  expect(h.registrations).toBe(settled);
  press(names.desktop); press(names.files); press(names.details);
  if (horizontal) { press(names.back); press(names.list); press('tags');
    fireEvent.click(screen.getByTestId('session.titleArea')); fireEvent.click(screen.getByTestId('session.titleArea')); }
  expect(page.actions).toEqual(horizontal
    ? ['B:desktop', 'B:files', 'B:details', 'B:back', 'B:list', 'B:tags', 'B:rename']
    : ['B:desktop', 'B:files', 'B:details']);
  page.view.unmount();
  const reopened = setup(horizontal); press(names.files);
  expect(reopened.actions).toEqual(['A:files']);
});

it.each([false, true])('updates disabled, live-screen and worker actions in the %s horizontal header', horizontal => {
  const page = setup(horizontal);
  page.change({ available: false });
  press(names.desktop); press(names.files); press(names.details);
  expect(page.actions).toEqual([]);
  page.change({ available: true, filesDisabled: true });
  press(names.files); press(names.details);
  expect(page.actions).toEqual(['A:details']);
  page.change({ live: true, task: 'B' });
  expect(screen.queryByRole('button', { name: names.files })).toBeNull();
  press('Live screen');
  page.change({ task: 'C' }); press('Live screen');
  page.change({ detailsOnly: true });
  expect(screen.queryByRole('button', { name: names.desktop })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Live screen' })).toBeNull();
  press(names.details);
  page.change({ detailsOnly: false, live: false, filesDisabled: false }); press(names.files);
  expect(page.actions).toEqual(['A:details', 'B:live', 'C:live', 'C:details', 'C:files']);
});

it('shows only the sidebar button in drawer portrait and restores Back when resized', () => {
  const page = setup(true);
  page.change({ portrait: true, task: 'B' });
  expect(screen.queryByRole('button', { name: names.back })).toBeNull();
  expect(screen.getByRole('button', { name: names.list }).getAttribute('data-icon')).toBe('sidebar.left');
  press(names.list);
  page.change({ list: false });
  expect(screen.queryByRole('button', { name: names.list })).toBeNull();
  press(names.back);
  expect(page.actions).toEqual(['B:list', 'B:back']);
});

it('refreshes title, tags, status, theme and language while removing optional actions', () => {
  const page = setup(true);
  h.dark = true; h.language = 'zh';
  page.change({ title: 'Changed', tag: 'Changed tag', notice: 'Offline', automation: true, syncing: true, list: false, rename: false });
  expect(screen.getByTestId('session.title').textContent).toBe('Changed');
  expect(screen.getByTestId('session.headerAutomation')).toBeTruthy();
  expect(screen.getByTestId('timer')).toBeTruthy();
  expect(screen.getByTestId('syncing')).toBeTruthy();
  expect(screen.getByText('Offline')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'tags' }).textContent).toBe('Changed tag');
  expect(page.view.container.querySelector('[data-tint="white"]')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /home.drawer/ })).toBeNull();
  fireEvent.click(screen.getByTestId('session.headerAutomation'));
  press('zh:session.menu.details');
  fireEvent.click(screen.getByTestId('session.titleArea')); fireEvent.click(screen.getByTestId('session.titleArea'));
  expect(page.actions).toEqual(['A:automation', 'A:details']);
});

it('settles shared back/new-task buttons, refreshes callbacks and unregisters on exit', () => {
  let task = 'A', disabled = false, close = false, newTask = true, available = true;
  const actions: string[] = [];
  const page = () => { const current = task; return <SystemNavigationBack label="Back" disabled={disabled} close={close} available={available}
    onPress={() => actions.push(`${current}:back`)} newTask={newTask ? { label: 'New', onPress: () => actions.push(`${current}:new`) } : undefined} />; };
  const view = render(<Navigator page={page} />);
  const refresh = () => view.rerender(<Navigator page={page} />);
  const settled = h.registrations;
  task = 'B'; refresh(); expect(h.registrations).toBe(settled);
  press('Back'); press('New'); expect(actions).toEqual(['B:back', 'B:new']);
  const lateNewTask = h.nativePresses.get('New')!;
  const lateBack = h.nativePresses.get('Back')!;
  disabled = true; close = true; refresh(); press('Back');
  expect(screen.getByRole('button', { name: 'Back' }).dataset.icon).toBe('xmark');
  expect(actions).toHaveLength(2);
  newTask = false; refresh(); expect(screen.queryByRole('button', { name: 'New' })).toBeNull();
  lateNewTask(); expect(actions).toHaveLength(2);
  available = false; refresh(); expect(screen.queryAllByRole('button')).toHaveLength(0);
  available = true; disabled = false; refresh(); press('Back');
  view.unmount();
  lateBack();
  expect(actions).toEqual(['B:back', 'B:new', 'B:back']);
  render(<Navigator page={page} />); press('Back'); expect(actions.at(-1)).toBe('B:back');
});

it.each([false, true])('opens a plugin alongside a live screen on both iOS toolbars (%s)', horizontal => {
  const page = setup(horizontal);
  page.change({ plugin: true, live: true });
  press('Play'); press('Live screen');
  const latePlay = h.nativePresses.get('Play')!;
  if (horizontal) fireEvent.contextMenu(screen.getByRole('button', { name: 'Play' }));
  else press(names.details);
  page.change({ task: 'B' }); press('Play');
  page.change({ plugin: false });
  expect(screen.queryByRole('button', { name: 'Play' })).toBeNull();
  press(names.desktop);
  latePlay();
  expect(page.actions).toEqual(['A:play', 'A:live', 'A:details', 'B:play', 'B:desktop']);
});

it('hands Duo individual right toolbar items and restores the horizontal group on unfolding', () => {
  const page = setup(false);
  const nativeItems = () => Array.from(page.view.container.querySelectorAll('nav [data-native-item]'),
    item => item.getAttribute('aria-label'));
  expect(nativeItems()).toEqual([names.desktop, names.files, names.details]);
  page.change({ plugin: true, live: true });
  expect(nativeItems()).toEqual(['Play', 'Live screen', names.details]);
  page.change({ detailsOnly: true });
  expect(nativeItems()).toEqual([names.details]);
  h.barEdge = 'none';
  page.change({ detailsOnly: false });
  expect(nativeItems()).toEqual([]);
  fireEvent.contextMenu(screen.getByRole('button', { name: 'Play' }));
  h.barEdge = 'right';
  page.change({ task: 'B' });
  expect(nativeItems()).toEqual(['Play', 'Live screen', names.details]);
  press('Play');
  expect(page.actions).toEqual(['A:details', 'B:play']);
});
