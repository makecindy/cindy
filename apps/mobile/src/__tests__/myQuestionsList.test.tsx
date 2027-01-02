// @vitest-environment jsdom
import { act, createElement, forwardRef, memo, startTransition, Suspense, useEffect, useImperativeHandle, useMemo, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';
import { darkColors, lightColors, type ThemeColors } from '@/theme/tokens';
import { MyQuestionsList, type MyQuestionsMenu } from '@/session/MyQuestionsList';
import { i18n } from '@/i18n';

const native = vi.hoisted(() => ({
  announce: vi.fn(),
  os: 'ios',
  themeColors: null as ThemeColors | null,
  bubble: undefined as { background: string; border: string } | undefined,
  extraData: undefined as unknown,
  renderItemCount: 0,
  scrollCalls: [] as Array<{ index: number; viewPosition?: number; animated?: boolean }>,
}));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const flatten = (style: unknown): Record<string, unknown> => {
    if (!style) return {};
    if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
    return typeof style === 'object' ? (style as Record<string, unknown>) : {};
  };
  const view = ({
    children,
    onPress,
    disabled,
    testID,
    style,
    accessibilityRole,
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    testID?: string;
    style?: unknown;
    accessibilityRole?: string;
    accessibilityState?: { disabled?: boolean; busy?: boolean; selected?: boolean };
  }) => {
    const resolved = typeof style === 'function' ? style({ pressed: false }) : style;
    const flat = flatten(resolved);
    return createElement('div', {
      onClick: disabled ? undefined : onPress,
      'data-testid': testID,
      'data-bg': typeof flat.backgroundColor === 'string' ? flat.backgroundColor : undefined,
      'data-border': typeof flat.borderColor === 'string' ? flat.borderColor : undefined,
      'data-color': typeof flat.color === 'string' ? flat.color : undefined,
      role: accessibilityRole,
      'aria-disabled': disabled ?? accessibilityState?.disabled,
      'aria-busy': accessibilityState?.busy,
      'aria-selected': accessibilityState?.selected,
    }, children);
  };
  return {
    Platform: { get OS() { return native.os; } },
    View: view,
    Pressable: view,
    Text: view,
    TextInput: view,
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
    AccessibilityInfo: { announceForAccessibilityWithOptions: native.announce },
    useWindowDimensions: () => ({ height: 800, width: 400 }),
  };
});

vi.mock('@legendapp/list/react-native', () => {
  const MemoizedCell = memo(function MemoizedCell({
    itemKey,
    data,
    extraData,
    renderItem,
    index,
    item,
  }: {
    itemKey: string;
    data: readonly unknown[];
    extraData: unknown;
    renderItem: (info: { item: unknown; index: number }) => ReactNode;
    index: number;
    item: unknown;
  }) {
    const rendered = useMemo(() => {
      native.renderItemCount += 1;
      return renderItem({ item, index });
    }, [itemKey, data, extraData]);
    return createElement('div', { 'data-item-key': itemKey }, rendered);
  });

  return {
    LegendList: forwardRef(
      (
        props: {
          data: readonly unknown[];
          extraData?: unknown;
          keyExtractor?: (item: unknown, index: number) => string;
          onLayout?: (event: { nativeEvent: { layout: { height: number } } }) => void;
          renderItem: (info: { item: unknown; index: number }) => ReactNode;
        },
        ref,
      ) => {
        native.extraData = props.extraData;
        useImperativeHandle(ref, () => ({
          scrollToIndex: (options: { index: number; viewPosition?: number; animated?: boolean }) => {
            native.scrollCalls.push(options);
          },
        }));
        useEffect(() => {
          props.onLayout?.({ nativeEvent: { layout: { height: 500 } } });
        }, []);
        return createElement(
          'div',
          null,
          props.data.map((item, index) => {
            const itemKey = props.keyExtractor ? props.keyExtractor(item, index) : String(index);
            return createElement(MemoizedCell, {
              key: itemKey,
              itemKey,
              data: props.data,
              extraData: props.extraData,
              renderItem: props.renderItem,
              index,
              item,
            });
          }),
        );
      },
    ),
  };
});

vi.mock('@/components/AppText', async () => {
  const rn = await import('react-native');
  return { Text: rn.Text, TextInput: rn.TextInput };
});
vi.mock('lucide-react-native', () => Object.fromEntries(
  ['Bot', 'Crown', 'File', 'FileImage', 'Forward', 'Ghost', 'MessageSquare', 'Send'].map(name => [name, () => null])));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({ FileBrowserSegmentedControl: () => null }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ colors: native.themeColors ?? tokens.lightColors }),
    useThemedStyles: (make: (colors: ThemeColors) => unknown) => make(native.themeColors ?? tokens.lightColors),
  };
});
vi.mock('@/theme/userBubblePreference', () => ({
  useUserBubbleAppearance: () => ({
    colors: native.bubble ? { ...native.bubble } : undefined,
  }),
}));

const NOTICE = 'session.myQuestions.loadError';
const QUESTIONS = [
  { clientId: 'q1', rowKey: 'message-q1', preview: 'q1 question', isOwn: true },
  { clientId: 'q2', rowKey: 'message-q2', preview: 'q2 question', isOwn: true },
] as const;

const base: MyQuestionsMenu = {
  questions: QUESTIONS,
  current: () => 'q1',
  hasOlder: true,
  loadingEarlier: false,
  onLoadEarlier: vi.fn(),
  onJump: vi.fn(),
};

async function renderList(
  patch: Partial<MyQuestionsMenu>,
  initialCurrentId = 'q1',
) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage('zh-CN');
  const host = document.createElement('div');
  const root = createRoot(host);
  let activeCurrentId = initialCurrentId;
  const list = (next: Partial<MyQuestionsMenu>, nextCurrentId = activeCurrentId) => {
    activeCurrentId = nextCurrentId;
    return createElement(MyQuestionsList, {
      model: { ...base, ...next },
      currentId: nextCurrentId,
      scrollProps: {},
    });
  };
  await act(async () => root.render(list(patch, initialCurrentId)));
  const show = (next: Partial<MyQuestionsMenu>, nextCurrentId?: string) =>
    act(async () => root.render(list(next, nextCurrentId ?? activeCurrentId)));
  const node = () => host.querySelector(`[data-testid="${NOTICE}"]`);
  const earlier = () => host.querySelector<HTMLDivElement>('[data-testid="session.myQuestions.loadEarlier"]');
  const row = (id: string) => host.querySelector<HTMLDivElement>(`[data-testid="session.myQuestions.row.${id}"]`);
  return { host, root, show, node, earlier, row, unmount: () => act(async () => root.unmount()) };
}

beforeEach(() => {
  native.announce.mockClear();
  native.os = 'ios';
  native.themeColors = lightColors;
  native.bubble = undefined;
  native.extraData = undefined;
  native.renderItemCount = 0;
  native.scrollCalls = [];
});

it('shows a retry notice under the earlier row and keeps the row and the questions', async () => {
  const list = await renderList({ loadError: 'retry' });
  try {
    const notice = list.node();
    expect(notice, 'the load-error notice under the earlier row').not.toBeNull();
    expect(notice?.textContent).toBe(i18n.t('session.questions.loadFailed'));
    expect(notice?.getAttribute('role')).toBe('alert');
    const row = list.earlier();
    expect(row, 'the earlier row stays').not.toBeNull();
    expect(row!.compareDocumentPosition(notice!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row!.getAttribute('aria-disabled')).toBe('false');
    expect(list.row('q1')).not.toBeNull();
  } finally { await list.unmount(); }
});

it('shows the unavailable notice and still keeps the earlier row', async () => {
  const list = await renderList({ loadError: 'unavailable' });
  try {
    const notice = list.node();
    expect(notice, 'the index-unavailable notice').not.toBeNull();
    expect(notice?.textContent).toBe(i18n.t('session.questions.indexUnavailable'));
    expect(notice?.getAttribute('role')).toBe('alert');
    expect(list.earlier()).not.toBeNull();
  } finally { await list.unmount(); }
});

it('announces each notice once on iOS', async () => {
  const retry = await renderList({ loadError: 'retry' });
  try {
    expect(native.announce).toHaveBeenCalledExactlyOnceWith(i18n.t('session.questions.loadFailed'), { queue: true });
  } finally { await retry.unmount(); }
  const unavailable = await renderList({ loadError: 'unavailable' });
  try {
    expect(native.announce).toHaveBeenCalledTimes(2);
    expect(native.announce).toHaveBeenLastCalledWith(i18n.t('session.questions.indexUnavailable'), { queue: true });
  } finally { await unavailable.unmount(); }
});

it('renders no notice and announces nothing without a load error', async () => {
  const list = await renderList({});
  try {
    expect(list.node()).toBeNull();
    expect(list.earlier()).not.toBeNull();
    expect(native.announce).not.toHaveBeenCalled();
  } finally { await list.unmount(); }
});

it('leaves the announcement to the alert role on Android', async () => {
  native.os = 'android';
  const list = await renderList({ loadError: 'retry' });
  try {
    expect(list.node()?.getAttribute('role')).toBe('alert');
    expect(native.announce).not.toHaveBeenCalled();
  } finally { await list.unmount(); }
});

it('drops the notice while a retry is in flight and announces it again when it returns', async () => {
  const list = await renderList({ loadError: 'retry' });
  try {
    expect(native.announce).toHaveBeenCalledTimes(1);
    await list.show({ loadError: null, loadingEarlier: true });
    expect(list.node()).toBeNull();
    expect(list.earlier()?.textContent).toBe(i18n.t('session.questions.loading'));
    expect(list.earlier()?.getAttribute('aria-disabled')).toBe('true');
    expect(list.earlier()?.getAttribute('aria-busy')).toBe('true');
    await list.show({ loadError: 'retry', loadingEarlier: false });
    expect(list.node()?.textContent).toBe(i18n.t('session.questions.loadFailed'));
    expect(list.earlier()?.textContent).toBe(i18n.t('session.questions.loadEarlier'));
    expect(list.earlier()?.getAttribute('aria-disabled')).toBe('false');
    expect(native.announce).toHaveBeenCalledTimes(2);
  } finally { await list.unmount(); }
});

it('refreshes loading, retry and unavailable errors, currentId, theme, and bubble appearance with cached cells without re-scrolling', async () => {
  const list = await renderList({ loadError: null, loadingEarlier: false }, 'q1');
  try {
    expect(native.scrollCalls).toHaveLength(1);
    native.scrollCalls = [];
    expect(list.earlier()?.textContent).toBe(i18n.t('session.questions.loadEarlier'));
    expect(list.earlier()?.getAttribute('aria-disabled')).toBe('false');
    expect(list.node()).toBeNull();
    expect(list.row('q1')?.getAttribute('aria-selected')).toBe('true');
    expect(list.row('q1')?.textContent).toContain(i18n.t('session.questions.current'));
    expect(list.row('q2')?.getAttribute('aria-selected')).toBe('false');

    await list.show({ loadingEarlier: true, loadError: null });
    expect(list.earlier()?.textContent).toBe(i18n.t('session.questions.loading'));
    expect(list.earlier()?.getAttribute('aria-disabled')).toBe('true');
    expect(native.scrollCalls).toEqual([]);

    await list.show({ loadingEarlier: false, loadError: 'retry' });
    expect(list.node()?.textContent).toBe(i18n.t('session.questions.loadFailed'));
    expect(list.earlier()?.getAttribute('aria-disabled')).toBe('false');

    await list.show({ loadingEarlier: false, loadError: 'unavailable' });
    expect(list.node()?.textContent).toBe(i18n.t('session.questions.indexUnavailable'));

    await list.show({ loadingEarlier: false, loadError: null }, 'q2');
    expect(list.node()).toBeNull();
    expect(list.row('q1')?.getAttribute('aria-selected')).toBe('false');
    expect(list.row('q1')?.textContent).not.toContain(i18n.t('session.questions.current'));
    expect(list.row('q2')?.getAttribute('aria-selected')).toBe('true');
    expect(list.row('q2')?.textContent).toContain(i18n.t('session.questions.current'));
    expect(native.scrollCalls).toEqual([]);

    const ownBubbleBg = () => list.row('q1')?.querySelector('[data-testid="session.questions.ownBubble"]')?.getAttribute('data-bg');
    const ownBubbleBorder = () => list.row('q1')?.querySelector('[data-testid="session.questions.ownBubble"]')?.getAttribute('data-border');
    const lightBg = ownBubbleBg();

    native.themeColors = darkColors;
    await list.show({ loadingEarlier: false, loadError: null }, 'q2');
    expect(ownBubbleBg()).not.toBe(lightBg);

    native.bubble = { background: '#123456', border: '#654321' };
    await list.show({ loadingEarlier: false, loadError: null }, 'q2');
    expect(ownBubbleBg()).toBe('#123456');
    expect(ownBubbleBorder()).toBe('#654321');
    expect(native.scrollCalls).toEqual([]);
  } finally { await list.unmount(); }
});

it('keeps extraData stable without redrawing rows on unrelated rerenders and still calls latest handlers', async () => {
  const firstLoadEarlier = vi.fn();
  const secondLoadEarlier = vi.fn();
  const firstJump = vi.fn();
  const secondJump = vi.fn();
  native.bubble = { background: '#112233', border: '#332211' };
  const list = await renderList({
    loadingEarlier: false,
    loadError: null,
    onLoadEarlier: firstLoadEarlier,
    onJump: firstJump,
  }, 'q1');
  try {
    const stableExtraData = native.extraData;
    native.renderItemCount = 0;

    await list.show({
      loadingEarlier: false,
      loadError: null,
      onLoadEarlier: secondLoadEarlier,
      onJump: secondJump,
    }, 'q1');

    expect(native.extraData).toBe(stableExtraData);
    expect(native.renderItemCount).toBe(0);

    await act(async () => {
      list.earlier()!.click();
      list.row('q2')!.click();
    });
    expect(firstLoadEarlier).not.toHaveBeenCalled();
    expect(secondLoadEarlier).toHaveBeenCalledTimes(1);
    expect(firstJump).not.toHaveBeenCalled();
    expect(secondJump).toHaveBeenCalledWith('q2');
  } finally { await list.unmount(); }
});

it('keeps committed handlers active while a concurrent transition suspends and switches only after commit', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage('zh-CN');
  const firstLoadEarlier = vi.fn();
  const secondLoadEarlier = vi.fn();
  const firstJump = vi.fn();
  const secondJump = vi.fn();
  let pendingPromise: Promise<void> | null = null;
  let releaseSuspension: (() => void) | null = null;
  let triggerSwitch: (() => void) | null = null;

  function SuspendingSibling({ version }: { version: 'A' | 'B' }) {
    if (version === 'B' && pendingPromise) throw pendingPromise;
    return createElement('span', { 'data-testid': 'sibling.version' }, version);
  }

  function Harness() {
    const [version, setVersion] = useState<'A' | 'B'>('A');
    triggerSwitch = () => {
      startTransition(() => {
        setVersion('B');
      });
    };
    const model = useMemo<MyQuestionsMenu>(() => ({
      questions: QUESTIONS,
      current: () => 'q1',
      hasOlder: true,
      loadingEarlier: false,
      loadError: null,
      onLoadEarlier: version === 'A' ? firstLoadEarlier : secondLoadEarlier,
      onJump: version === 'A' ? firstJump : secondJump,
    }), [version]);
    return createElement(
      Suspense,
      { fallback: createElement('span', { 'data-testid': 'fallback' }, 'loading') },
      createElement(MyQuestionsList, { model, currentId: 'q1', scrollProps: { testID: 'session.myQuestions.list' } }),
      createElement(SuspendingSibling, { version }),
    );
  }

  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => { root.render(createElement(Harness)); });
    expect(host.querySelector('[data-testid="sibling.version"]')?.textContent).toBe('A');
    const stableExtraData = native.extraData;
    native.renderItemCount = 0;

    pendingPromise = new Promise<void>(resolve => {
      releaseSuspension = () => {
        pendingPromise = null;
        resolve();
      };
    });

    await act(async () => {
      triggerSwitch?.();
    });

    expect(host.querySelector('[data-testid="sibling.version"]')?.textContent).toBe('A');
    expect(native.renderItemCount).toBe(0);

    await act(async () => {
      (host.querySelector('[data-testid="session.myQuestions.row.q1"]') as HTMLElement).click();
      (host.querySelector('[data-testid="session.myQuestions.loadEarlier"]') as HTMLElement).click();
    });
    expect(firstJump).toHaveBeenCalledExactlyOnceWith('q1');
    expect(firstLoadEarlier).toHaveBeenCalledTimes(1);
    expect(secondJump).not.toHaveBeenCalled();
    expect(secondLoadEarlier).not.toHaveBeenCalled();

    await act(async () => {
      releaseSuspension?.();
      await Promise.resolve();
    });

    expect(host.querySelector('[data-testid="sibling.version"]')?.textContent).toBe('B');
    expect(native.extraData).toBe(stableExtraData);
    expect(native.renderItemCount).toBe(0);

    await act(async () => {
      (host.querySelector('[data-testid="session.myQuestions.row.q1"]') as HTMLElement).click();
      (host.querySelector('[data-testid="session.myQuestions.loadEarlier"]') as HTMLElement).click();
    });
    expect(firstJump).toHaveBeenCalledTimes(1);
    expect(firstLoadEarlier).toHaveBeenCalledTimes(1);
    expect(secondJump).toHaveBeenCalledExactlyOnceWith('q1');
    expect(secondLoadEarlier).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => { root.unmount(); });
  }
});
