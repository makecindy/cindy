// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';
import { MyQuestionsList, type MyQuestionsMenu } from '@/session/MyQuestionsList';
import { i18n } from '@/i18n';

const native = vi.hoisted(() => ({ announce: vi.fn(), os: 'ios' }));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const view = ({
    children,
    onPress,
    testID,
    accessibilityRole,
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    testID?: string;
    accessibilityRole?: string;
    accessibilityState?: { disabled?: boolean; busy?: boolean };
  }) => createElement('div', {
    onClick: onPress,
    'data-testid': testID,
    role: accessibilityRole,
    'aria-disabled': accessibilityState?.disabled,
    'aria-busy': accessibilityState?.busy,
  }, children);
  return {
    Platform: { get OS() { return native.os; } },
    View: view,
    Pressable: view,
    Text: view,
    TextInput: view,
    FlatList: ({ data, renderItem }: any) => createElement('div', null,
      data.map((item: any, index: number) => createElement('div', { key: index }, renderItem({ item, index })))),
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
    AccessibilityInfo: { announceForAccessibilityWithOptions: native.announce },
    useWindowDimensions: () => ({ height: 800, width: 400 }),
  };
});
vi.mock('@legendapp/list/react-native', async () => ({ LegendList: (await import('react-native')).FlatList }));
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
    useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors),
  };
});
vi.mock('@/theme/userBubblePreference', () => ({ useUserBubbleAppearance: () => ({ colors: undefined }) }));

const NOTICE = 'session.myQuestions.loadError';
const base = {
  questions: [{ clientId: 'q1', rowKey: 'message-q1', preview: 'q1 question', isOwn: true }],
  current: () => 'q1',
  hasOlder: true,
  loadingEarlier: false,
  onLoadEarlier: vi.fn(),
  onJump: vi.fn(),
};

async function renderList(patch: Pick<MyQuestionsMenu, 'loadError'>) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage('zh-CN');
  const host = document.createElement('div');
  const root = createRoot(host);
  const list = (next: Pick<MyQuestionsMenu, 'loadError'>) => createElement(MyQuestionsList,
    { model: { ...base, ...next }, currentId: 'q1', scrollProps: {} });
  await act(async () => root.render(list(patch)));
  const show = (next: Pick<MyQuestionsMenu, 'loadError'>) => act(async () => root.render(list(next)));
  const node = () => host.querySelector(`[data-testid="${NOTICE}"]`);
  const earlier = () => host.querySelector('[data-testid="session.myQuestions.loadEarlier"]');
  return { host, root, show, node, earlier, unmount: () => act(async () => root.unmount()) };
}

beforeEach(() => { native.announce.mockClear(); native.os = 'ios'; });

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
    expect(list.host.querySelector('[data-testid="session.myQuestions.row.q1"]')).not.toBeNull();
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
    await list.show({ loadError: null });
    expect(list.node()).toBeNull();
    expect(list.earlier()).not.toBeNull();
    await list.show({ loadError: 'retry' });
    expect(list.node()).not.toBeNull();
    expect(native.announce).toHaveBeenCalledTimes(2);
  } finally { await list.unmount(); }
});
