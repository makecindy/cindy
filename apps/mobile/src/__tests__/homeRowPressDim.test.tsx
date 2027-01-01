// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement as el, useLayoutEffect, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ buttons: new Map<string, any>() }));
const flat = (style: unknown) => Object.assign({}, ...[style].flat(Infinity).filter(Boolean)) as Record<string, unknown>;

vi.mock('react-native', () => ({
  View: ({ children, testID, style }: any) => el('div', { 'data-testid': testID, 'data-opacity': flat(style).opacity }, children),
  Pressable: ({ children, ...props }: any) => {
    const latest = useRef(props);
    latest.current = props;
    useLayoutEffect(() => { h.buttons.set(props.testID, latest); }, [props.testID]);
    return el('button', { 'data-testid': props.testID, 'data-opacity': flat(props.style).opacity, 'aria-selected': props.accessibilityState?.selected }, children);
  },
  StyleSheet: { absoluteFill: {}, create: <T,>(styles: T) => styles, hairlineWidth: 1 },
}));
vi.mock('react-native-reanimated', async () => (await import('./homeRowFixture')).rowReanimatedModule(
  ({ testID, style }: any) => el('i', { 'data-testid': testID, 'data-opacity': flat(style).opacity })));
vi.mock('@/platform/gestureHandler', async () => (await import('./homeRowFixture')).rowGestureModule);
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'zh-CN' } }) }));
vi.mock('lucide-react-native', () => ({ Pin: () => null }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: any) => el('span', null, children) }));
vi.mock('@/components/MobilePrimitives', () => ({ StatusDot: () => null }));
vi.mock('@/hooks/useReduceMotion', async () => { const { rowMotion } = await import('./homeRowFixture'); return { useReduceMotionEnabled: () => rowMotion.reduced }; });
vi.mock('@/theme', async () => {
  const tokens = await import('../theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors, mode: 'light' }), useThemedStyles: (make: any) => make(tokens.lightColors) };
});
vi.mock('@/theme/wallpaper', () => ({ useWallpaper: () => undefined, isWallpaperActive: () => false, wallpaperRaisedFill: () => '' }));
vi.mock('@/theme/useWallpaperReadingSurface', () => ({ useWallpaperReadingSurface: () => undefined }));
vi.mock('@/utils/useMinuteNow', () => ({ useMinuteNow: () => 0 }));
vi.mock('../session/sessionList', () => ({ formatRemoteSessionSidebarTime: () => '' }));
vi.mock('../session/SessionRightSpinner', () => ({ SessionRightSpinner: () => null }));
vi.mock('@/i18n/presentationLocalizer', () => ({ mobilePresentationLocalizer: undefined }));

import { CompanionListRow } from '@/session/CompanionListRow';
import { toSearchListItem } from '@/session/conversationSearch';
import { DimmingReadingRow } from '@/session/HomeReadingRow';
import { beginPendingOpen, PENDING_OPEN_FALLBACK_MS, type RowOpen } from '@/session/pendingOpen';
import { rowMotion, touchRow } from './homeRowFixture';

const opens = { kind: 'companion', id: 'bot', deviceId: 'mac' } as const;
const PRESSED = '0.72';
let root: Root, host: HTMLDivElement, opened: RowOpen | null;
const longPress = vi.fn();
const node = (testID: string) => host.querySelector(`[data-testid="${testID}"]`);
const opacity = (testID = 'row') => node(testID)!.getAttribute('data-opacity');
const js = (name: string, testID = 'row') => act(() => { h.buttons.get(testID).current[name]({}); });
const touch = (run: () => void) => act(run);
const companion = (props: object = {}) => act(() => root.render(<CompanionListRow testID="row" opens={opens} avatar={null} title="Cindy"
  trailing={{ kind: 'time' }} preview="hi" accessibilityLabel="Cindy" selected={false}
  onPress={() => { opened = beginPendingOpen(opens); }} onLongPress={longPress} {...props} />));
const task = (props: object = {}) => act(() => root.render(<DimmingReadingRow testID="row" rowStyle={null} {...props} />));

function homeSessionRow(overrides: Record<string, unknown> = {}) {
  const source = readFileSync(resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('function HomeSessionRowInner(');
  const compiled = ts.transpileModule(source.slice(start, source.indexOf('\n}\n', start) + 2), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText;
  const known: Record<string, unknown> = {
    React: { createElement: el }, DimmingReadingRow,
    HomeSessionRowShell: ({ children }: any) => children,
    useHomeStyles: () => ({}), useTheme: () => ({ colors: {} }), useWallpaper: () => ({}),
    useTranslation: () => ({ t: (key: string) => key, i18n: {} }), latestMobileSessionRow: (item: unknown) => item,
    useTaskFollowers: () => [], useRunningSideChatIds: () => [], useHomeRowDisplay: () => ({}), resolveMobileRowIdentity: () => ({}), useContext: () => new Set(),
    resolveMobileSessionRowStatus: (item: unknown) => ({ status: 'time', target: item }), resolveMobileSessionRowRightSlots: () => ({}),
    ...overrides,
  };
  const scope = new Proxy(known, { has: (_target, name) => !(name in globalThis), get: (target, name: string) => name in target ? target[name] : () => null });
  return new Function('scope', `with (scope) { ${compiled}; return HomeSessionRowInner; }`)(scope);
}

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  root = createRoot(host);
  opened = null;
});
afterEach(() => {
  act(() => { opened?.cancel(); root.unmount(); });
  rowMotion.reduced = false;
  longPress.mockClear();
  vi.useRealTimers();
});

describe.each([['plain', undefined], ['with a trailing button', <b key="toggle" />]])('companion row %s', (_name, trailingAction) => {
  beforeEach(() => companion({ trailingAction }));

  it('dims from the touch alone, on the UI thread', () => {
    const finger = touchRow('row');
    expect(opacity()).toBe('1');
    touch(() => finger.down());
    expect(opacity()).toBe(PRESSED);
    for (const name of ['onTouchesDown', 'onTouchesUp', 'onTouchesCancelled', 'onFinalize'] as const) expect(String(finger.gesture[name])).toMatch(/["']worklet["']/);
    expect(node('row')!.getAttribute('aria-selected')).toBe('false');
  });

  it.each(['cancelled', 'finalized', 'leave'] as const)('stops dimming as soon as the finger is %s, even before the app catches up', end => {
    const finger = touchRow('row');
    touch(() => finger.down());
    touch(() => finger[end]());
    expect(opacity()).toBe('1');
    js('onPressIn');
    expect(opacity()).toBe('1');
  });

  it('stays dim under a long press until the finger lifts', () => {
    const finger = touchRow('row');
    touch(() => finger.down());
    js('onPressIn');
    act(() => vi.advanceTimersByTime(PENDING_OPEN_FALLBACK_MS * 2));
    js('onLongPress');
    expect(longPress).toHaveBeenCalledOnce();
    expect(opacity()).toBe(PRESSED);
    touch(() => finger.up());
    js('onPressOut');
    expect(opacity()).toBe('1');
  });

  it.each([false, true])('stays dim until the opening highlight is lit when reduce motion is %s', reduced => {
    rowMotion.reduced = reduced;
    const finger = touchRow('row');
    touch(() => finger.down());
    touch(() => finger.up());
    act(() => vi.advanceTimersByTime(PENDING_OPEN_FALLBACK_MS - 1));
    expect(opacity()).toBe(PRESSED);
    js('onPressIn');
    js('onPress');
    expect(opacity()).toBe(PRESSED);
    expect(opacity('home.pendingOpen')).toBe('1');
    js('onPressOut');
    expect(opacity()).toBe('1');
    expect(opacity('home.pendingOpen')).toBe('1');
  });

  it('lights the opening highlight even when the app reports the release before the tap', () => {
    const finger = touchRow('row');
    touch(() => finger.down());
    touch(() => finger.up());
    js('onPressIn');
    js('onPressOut');
    js('onPress');
    expect(opacity()).toBe('1');
    expect(opacity('home.pendingOpen')).toBe('1');
  });

  it('keeps the second press dim when the first release reaches the app late', () => {
    const finger = touchRow('row');
    touch(() => finger.down());
    touch(() => finger.up());
    touch(() => finger.down());
    js('onPressIn');
    js('onPressOut');
    expect(opacity()).toBe(PRESSED);
    touch(() => finger.up());
    expect(opacity()).toBe(PRESSED);
    js('onPressOut');
    expect(opacity()).toBe('1');
  });

  it('recovers when the app never answers the tap', () => {
    const finger = touchRow('row');
    touch(() => finger.down());
    touch(() => finger.up());
    act(() => vi.advanceTimersByTime(PENDING_OPEN_FALLBACK_MS));
    expect(opacity()).toBe('1');
  });

  it('ignores a second finger and a disabled row', () => {
    const finger = touchRow('row');
    touch(() => finger.down());
    touch(() => finger.down(2));
    expect(opacity()).toBe('1');
    touch(() => finger.up());
    expect(opacity()).toBe('1');
    companion({ trailingAction, disabled: true });
    touch(() => touchRow('row').down());
    expect(opacity()).toBe('1');
  });
});

describe('task row', () => {
  it('leaves the row alone when the touch may belong to the button inside it', () => {
    task({ hasInnerButton: true });
    touch(() => touchRow('row').down());
    expect(opacity()).toBe('1');
    js('onPressIn');
    expect(opacity()).toBe(PRESSED);
    js('onPressOut');
    expect(opacity()).toBe('1');
  });

  it.each(['held', 'released'] as const)('does not hand a %s press to the task that takes over the slot', stage => {
    task({ rowKey: 'mac:first' });
    const slot = node('row');
    const finger = touchRow('row');
    touch(() => finger.down());
    if (stage === 'released') touch(() => finger.up());
    task({ rowKey: 'mac:first' });
    expect(opacity()).toBe(PRESSED);
    task({ rowKey: 'mac:second' });
    expect(node('row')).toBe(slot);
    expect(opacity()).toBe('1');
    if (stage === 'held') touch(() => finger.up());
    expect(opacity()).toBe('1');
  });

  it.each([
    ['another task', { session: { id: 'second', deviceLinkDeviceId: 'mac' } }, '1'],
    ['the same task on another computer', { session: { id: 'first', deviceLinkDeviceId: 'air' } }, '1'],
    ['a newer copy of the same task', { session: { id: 'first', deviceLinkDeviceId: 'mac', title: 'New' } }, PRESSED],
    ['an automation group', { session: { id: 'first', deviceLinkDeviceId: 'mac' }, automationGroup: { key: 'group', sessionIds: [] } }, '1'],
  ])('tells the row apart when the home list slot turns into %s', (_name, next, expected) => {
    const Row = homeSessionRow();
    const show = (item: object) => act(() => root.render(el(Row, {
      testID: 'row', groupRowTestID: 'row', onOpenSession() {}, onToggleAutomationGroup() {}, selectionMode: true, item: { pendingInteractionCount: 0, ...item } })));
    show({ session: { id: 'first', deviceLinkDeviceId: 'mac' } });
    const slot = node('row');
    touch(() => touchRow('row').down());
    expect(opacity()).toBe(PRESSED);
    show(next);
    expect(node('row')).toBe(slot);
    expect(opacity()).toBe(expected);
  });

  it.each([
    ['a search result with a matched message', { messageClientId: 'message', preview: 'matched' }, 'matched'],
    ['a search result matched by title only', null, 'latest'],
    ['an ordinary list row', undefined, 'latest'],
  ])('previews the right message on %s', (_name, contentHit, expected) => {
    const session = { id: 'first', title: 'Task', preview: 'older', deviceLinkDeviceId: 'mac' } as any;
    const item = contentHit === undefined ? { session, messagePreview: 'older', pendingInteractionCount: 0 }
      : toSearchListItem({ session, contentHit } as any, 0, undefined, session);
    const preview = vi.fn((_item: { messagePreview: string | null }) => null);
    const Row = homeSessionRow({ useRemoteSessionMessagePreview: () => 'latest', buildRemoteSessionCardPreview: preview });
    act(() => root.render(el(Row, { testID: 'row', onOpenSession() {}, item })));
    expect(preview.mock.lastCall?.[0].messagePreview).toBe(expected);
  });

  it.each([false, true])('stops dimming once the row is disabled when it has an inner button: %s', hasInnerButton => {
    task({ hasInnerButton });
    if (hasInnerButton) js('onPressIn');
    else touch(() => touchRow('row').down());
    expect(opacity()).toBe(PRESSED);
    task({ hasInnerButton, disabled: true });
    expect(opacity()).toBe('1');
  });

  it('falls back to the dragging look once reordering takes the touch', () => {
    task();
    const finger = touchRow('row');
    touch(() => finger.down());
    task({ restOpacity: 0.28 });
    touch(() => finger.finalized());
    expect(opacity()).toBe('0.28');
  });
});
