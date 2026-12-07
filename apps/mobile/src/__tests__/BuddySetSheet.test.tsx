// @vitest-environment jsdom
import { act, createElement as el, useRef, useState, type FunctionComponent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BUDDY_SET_LIMIT, createBuddySet, emptyBuddySets, type BuddySetsState } from '@cindy/maker-shared/buddy-sets';

const h = vi.hoisted(() => ({
  form: null as any,
  input: null as any,
  changes: [] as Array<BuddySetsState | ((current: BuddySetsState) => BuddySetsState)>,
  setLiveState: (_state: BuddySetsState) => {},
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
      'aria-label': props.accessibilityLabel,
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
  const live = useRef(state);
  h.setLiveState = (next) => { live.current = next; };
  return el(BuddySetSheet, {
    visible,
    buddySetId: null,
    buddySets: state,
    candidates,
    onChange: (change: BuddySetsState | ((current: BuddySetsState) => BuddySetsState)) => {
      h.changes.push(change);
      const next = typeof change === 'function' ? change(live.current) : change;
      live.current = next;
      setState(next);
      return next;
    },
    onClose: () => setVisible(false),
  });
};

it.each([
  { action: 'creating', existingName: '' },
  { action: 'renaming', existingName: 'Writers' },
])('labels the name input when $action a set', async ({ existingName }) => {
  const buddySetId = existingName ? 'existing-set' : null;
  const empty = emptyBuddySets();
  await act(async () => root!.render(el(BuddySetSheet, {
    visible: true,
    buddySetId,
    buddySets: buddySetId ? createBuddySet(empty, buddySetId, existingName) : empty,
    candidates: [],
    onChange: vi.fn(),
    onClose: vi.fn(),
  })));

  const input = node.querySelector<HTMLInputElement>('[data-testid="buddySet.name"]');
  expect(input?.value).toBe(existingName);
  expect(input?.getAttribute('aria-label')).toBe('devices.companions.buddySets.nameLabel');
});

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

it('keeps the draft when the live session reaches the cap before the sheet updates', async () => {
  await act(async () => root!.render(el(Harness)));
  await act(async () => h.input.onChangeText('Writers'));
  expect(h.form.trailingAction.disabled).toBe(false);
  h.setLiveState({ version: 1, sets: Array.from({ length: BUDDY_SET_LIMIT }, (_, index) => ({
    buddySetId: `existing-${index}`, name: `Existing ${index}`, buddyIds: [],
  })) });

  await act(async () => h.form.trailingAction.onPress());
  expect(h.form.visible).toBe(true);
  expect(h.input.value).toBe('Writers');
  expect(h.form.trailingAction.disabled).toBe(true);
  expect(node.textContent).toContain('devices.companions.buddySets.limitReached');
});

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
