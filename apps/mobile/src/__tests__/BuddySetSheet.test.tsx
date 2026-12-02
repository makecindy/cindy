// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果:BuddySetSheet 经 FormSheet 的 trailingAction 提交,断言同一次打开
 *   在关闭动画期间重复激活 Save 时只提交一次,最终只生成一个伙伴集。
 * - Bug／规则依据:DESIGN.md §4「同步 duplicate-submit guard」;PR #11701 的 P2
 *   「Fence mobile Save against repeated activation during dismissal」。
 * - 现有覆盖缺口:HomeTeammatesSection.test.tsx 把 BuddySetSheet mock 掉,未经过生产表单。
 * - 最小失败输入:visible=true 表单调用 trailingAction.onPress 后父级把 visible 置 false,
 *   再对仍挂载的 trailingAction 调用一次 onPress。
 * - tier:unit(jsdom,React 组件 + FormSheet 替身),纯同步、无真实等待。
 * - 实测耗时:0.8s(单独运行该文件,含 vitest 启动;用例本身 <20ms)。
 */
import { act, createElement as el, useState, type FunctionComponent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { emptyBuddySets, type BuddySetsState } from '@cindy/maker-shared/buddy-sets';

const h = vi.hoisted(() => ({
  form: null as any,
  input: null as any,
  changes: [] as Array<BuddySetsState | ((current: BuddySetsState) => BuddySetsState)>,
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native', () => ({
  Pressable: ({ children, testID, accessibilityLabel, accessibilityState, onPress }: any) => el('div', {
    'data-testid': testID,
    'aria-label': accessibilityLabel,
    'aria-checked': accessibilityState?.checked,
    onClick: onPress,
  }, children),
  ScrollView: ({ children }: any) => el('div', null, children),
  View: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children),
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('lucide-react-native', () => ({ Check: () => null, Trash2: () => null }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: any) => el('span', { 'data-testid': testID }, children),
  TextInput: (props: any) => {
    h.input = props;
    return el('input', {
      'data-testid': props.testID,
      value: props.value,
      onChange: (event: { target: { value: string } }) => props.onChangeText(event.target.value),
    });
  },
}));
vi.mock('@/session/FormSheet', () => ({
  FormSheet: (props: any) => {
    h.form = props;
    return props.visible ? el('div', null, props.children) : null;
  },
}));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: { textSecondary: '#000', textTertiary: '#000', textPrimary: '#000', surface: '#fff', border: '#000', borderStrong: '#000', cta: '#000', ctaText: '#fff', destructive: '#000', textPlaceholder: '#000' } }),
  useThemedStyles: (factory: (colors: unknown) => unknown) => factory({}),
}));
vi.mock('@/theme/tokens', () => ({
  fontWeight: { regular: '400', medium: '500' },
  iconSize: { xs: 12, sm: 14 },
  iconStroke: { bold: 2, regular: 1 },
  lineHeight: { body: 20, bodySmall: 18, caption: 16 },
  radius: { container: 8, pill: 999 },
  spacing: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 },
  typeScale: { body: 14, bodySmall: 12, caption: 11 },
}));
vi.mock('@/components/mobileInteractionStyles', () => ({ mobileInteractionStyles: { pressed: {} } }));

import { BuddySetSheet } from '../session/BuddySetSheet';

let root: Root | undefined; let node: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  h.form = null; h.input = null; h.changes = [];
  node = document.createElement('div');
  root = createRoot(node);
});
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; });

const Harness: FunctionComponent<{ candidates?: any[] }> = ({ candidates = [] }) => {
  const [visible, setVisible] = useState(true);
  const [state, setState] = useState<BuddySetsState>(emptyBuddySets());
  return el(BuddySetSheet, {
    visible,
    buddySetId: null,
    buddySets: state,
    candidates,
    onChange: (change: BuddySetsState | ((current: BuddySetsState) => BuddySetsState)) => {
      h.changes.push(change);
      setState((current) => typeof change === 'function' ? change(current) : change);
    },
    onClose: () => setVisible(false),
  });
};

it('fences Save against a second activation while the sheet is closing', async () => {
  await act(async () => root!.render(el(Harness)));
  await act(async () => h.input.onChangeText('Writers'));
  expect(h.form.visible).toBe(true);
  expect(h.form.trailingAction.disabled).toBe(false);

  await act(async () => h.form.trailingAction.onPress());
  expect(h.form.visible).toBe(false);
  expect(h.form.trailingAction.disabled).toBe(true);
  await act(async () => h.form.trailingAction.onPress());

  expect(h.changes).toHaveLength(1);
  const change = h.changes[0]!;
  const persisted = typeof change === 'function' ? change(emptyBuddySets()) : change;
  expect(persisted.sets).toHaveLength(1);
  expect(persisted.sets[0]?.name).toBe('Writers');
});

/**
 * 测试价值
 * - 生产入口与可观察结果:BuddySetSheet 渲染两位同名候选时,每条选中行同时以姓名、电脑名
 *   作为可见文字和无障碍名称;不同名候选不增加来源副行。
 * - Bug／规则依据:PR #11701 的 P2 review thread r4764251966;手机设计指南 §4「同名伙伴加 · 电脑名」。
 * - 现有覆盖缺口:既有提交防重用例传空候选列表,未覆盖同名成员选择的身份消歧。
 * - 最小失败输入:两个同名 Mimi 候选分别带 Mac / Studio 来源,另加一个不同名 Nori。
 * - tier:unit(jsdom,真实表单 + 原生替身),纯同步、无真实等待。
 * - 实测耗时:沿用本文件既有定向单测,不另开文件。
 */
it('keeps same-name buddy candidates distinguishable by device in visible and accessible labels', async () => {
  await act(async () => root!.render(el(Harness, { candidates: [
    { id: 'bot:mac', name: 'Mimi', device: 'Mac' },
    { id: 'bot:studio', name: 'Mimi', device: 'Studio' },
    { id: 'bot:nori', name: 'Nori' },
  ] as any })));

  const first = node.querySelector<HTMLElement>('[data-testid="buddySet.member.bot:mac"]');
  const second = node.querySelector<HTMLElement>('[data-testid="buddySet.member.bot:studio"]');
  const unique = node.querySelector<HTMLElement>('[data-testid="buddySet.member.bot:nori"]');
  expect(first?.getAttribute('aria-label')).toBe('Mimi · Mac');
  expect(second?.getAttribute('aria-label')).toBe('Mimi · Studio');
  expect(node.querySelector('[data-testid="buddySet.memberDevice.bot:mac"]')?.textContent).toBe('Mac');
  expect(node.querySelector('[data-testid="buddySet.memberDevice.bot:studio"]')?.textContent).toBe('Studio');
  expect(unique?.getAttribute('aria-label')).toBe('Nori');
  expect(node.querySelector('[data-testid="buddySet.memberDevice.bot:nori"]')).toBeNull();
});
