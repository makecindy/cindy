// @vitest-environment jsdom
import { act, createElement as el, useRef, useState, type FunctionComponent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BUDDY_SET_LIMIT, BUDDY_SET_MEMBER_LIMIT, createBuddySet, emptyBuddySets, type BuddySetsState } from '@cindy/maker-shared/buddy-sets';
import type { BuddySetCandidate } from '@/session/buddySetCopy';

const h = vi.hoisted(() => ({
  form: null as any,
  input: null as any,
  changes: [] as Array<BuddySetsState | ((current: BuddySetsState) => BuddySetsState)>,
  setLiveState: (_state: BuddySetsState, _publish?: boolean) => {},
  readLiveState: () => ({} as BuddySetsState),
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
  Text: ({ children, testID, accessibilityRole }: any) => el('span', { 'data-testid': testID, role: accessibilityRole }, children),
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

const Harness: FunctionComponent<{
  candidates?: readonly BuddySetCandidate[];
  buddySetId?: string | null;
  initialState?: BuddySetsState;
}> = ({ candidates = [], buddySetId = null, initialState }) => {
  const [visible, setVisible] = useState(true);
  const [state, setState] = useState(initialState ?? emptyBuddySets);
  const live = useRef(state);
  h.setLiveState = (next, publish) => {
    live.current = next;
    if (publish) setState(next);
  };
  h.readLiveState = () => live.current;
  return el(BuddySetSheet, {
    visible,
    buddySetId,
    buddySets: state,
    getCandidates: () => candidates,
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

it('derives member labels only while the sheet content is mounted and picks up roster changes', async () => {
  const initial = vi.fn(() => [{ id: 'buddy', name: 'Mimi' }]);
  const renamed = vi.fn(() => [{ id: 'buddy', name: 'Nori' }]);
  const renderPicker = (visible: boolean, getCandidates: typeof initial) =>
    act(async () => root!.render(el(BuddySetSheet, {
      visible, buddySetId: null, buddySets: emptyBuddySets(), getCandidates,
      onChange: vi.fn(), onClose: vi.fn(),
    })));
  const member = () => node.querySelector('[data-testid="buddySet.member.buddy"]');

  await renderPicker(false, initial);
  expect(initial).not.toHaveBeenCalled();
  await renderPicker(true, initial);
  expect(member()?.getAttribute('aria-label')).toBe('Mimi');

  await renderPicker(true, renamed);
  expect(member()?.getAttribute('aria-label')).toBe('Nori');
  renamed.mockClear();
  await renderPicker(false, renamed);
  expect(renamed).not.toHaveBeenCalled();
});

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
    getCandidates: () => [],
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

it.each(['published state', 'save'] as const)('dismisses a deleted edit target on %s without touching other sets', async (delivery) => {
  const target = { buddySetId: 'target', name: 'Writers', buddyIds: ['buddy'] };
  const other = { buddySetId: 'other', name: 'Other set', buddyIds: [] };
  const initialState: BuddySetsState = { version: 1, sets: [target, other] };
  const deleted: BuddySetsState = { version: 1, sets: [{ ...other, buddyIds: ['buddy'] }] };
  await act(async () => root!.render(el(Harness, { buddySetId: 'target', initialState })));
  await act(async () => h.input.onChangeText('Draft name'));
  expect(h.form.trailingAction.disabled).toBe(false);

  await act(async () => h.setLiveState(deleted, delivery === 'published state'));
  if (delivery === 'save') await act(async () => h.form.trailingAction.onPress());

  expect(h.form.visible).toBe(false);
  expect(h.form.trailingAction.disabled).toBe(true);
  expect(h.changes).toHaveLength(delivery === 'save' ? 1 : 0);
  expect(h.readLiveState()).toBe(deleted);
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

it('keeps every selection and creates nothing when a new set is over the member limit', async () => {
  const candidates = Array.from({ length: BUDDY_SET_MEMBER_LIMIT + 1 }, (_, index) => ({
    id: `buddy-${index}`, name: `Buddy ${index}`,
  }));
  const initialState = emptyBuddySets();
  await act(async () => root!.render(el(Harness, { candidates, initialState })));
  await act(async () => {
    h.input.onChangeText('Writers');
    for (const member of node.querySelectorAll<HTMLElement>('[aria-checked]')) member.click();
  });

  await act(async () => h.form.trailingAction.onPress());

  expect(h.readLiveState()).toBe(initialState);
  expect(h.form.visible).toBe(true);
  expect(h.input.value).toBe('Writers');
  expect(node.querySelectorAll('[aria-checked="true"]')).toHaveLength(BUDDY_SET_MEMBER_LIMIT + 1);
  expect(node.querySelector('[role="alert"]')?.textContent).toBe('devices.companions.buddySets.memberLimitReached');
});

it.each(['visible', 'unavailable'] as const)('checks live capacity when the replaced member is %s', async (availability) => {
  const offline = Array.from({ length: BUDDY_SET_MEMBER_LIMIT - 1 }, (_, index) => `offline-${index}`);
  const source = { buddySetId: 'source', name: 'Source', buddyIds: ['incoming', 'staying'] };
  const initialTarget = { buddySetId: 'target', name: 'Writers', buddyIds: [...offline.slice(1), 'outgoing'] };
  const initialState: BuddySetsState = { version: 1, sets: [source, initialTarget] };
  const liveTarget = { ...initialTarget, name: 'Renamed elsewhere', buddyIds: [...offline, 'outgoing'] };
  const liveState: BuddySetsState = { version: 1, sets: [source, liveTarget] };
  await act(async () => root!.render(el(Harness, {
    buddySetId: 'target',
    initialState,
    candidates: availability === 'visible'
      ? [{ id: 'outgoing', name: 'Outgoing' }, { id: 'incoming', name: 'Incoming' }]
      : [{ id: 'incoming', name: 'Incoming' }],
  })));
  await act(async () => {
    h.input.onChangeText('Draft name');
    node.querySelector<HTMLElement>('[data-testid="buddySet.member.incoming"]')!.click();
  });
  h.setLiveState(liveState);

  await act(async () => h.form.trailingAction.onPress());

  expect(h.readLiveState()).toBe(liveState);
  expect(h.form.visible).toBe(true);
  expect(h.input.value).toBe('Draft name');
  expect(node.querySelector('[data-testid="buddySet.member.incoming"]')?.getAttribute('aria-checked')).toBe('true');
  expect(node.querySelector('[role="alert"]')?.textContent).toBe('devices.companions.buddySets.memberLimitReached');

  const outgoing = node.querySelector<HTMLElement>('[data-testid="buddySet.member.outgoing"]');
  expect(outgoing?.getAttribute('aria-checked')).toBe('true');
  await act(async () => outgoing!.click());
  await act(async () => h.form.trailingAction.onPress());

  expect(h.form.visible).toBe(false);
  expect(h.readLiveState().sets).toEqual([
    { ...source, buddyIds: ['staying'] },
    { ...liveTarget, name: 'Draft name', buddyIds: [...offline, 'incoming'] },
  ]);
});

it('does not detach an unavailable member that moved to another set before save', async () => {
  const target = { buddySetId: 'target', name: 'Writers', buddyIds: ['moving', 'remaining'] };
  const other = { buddySetId: 'other', name: 'Other set', buddyIds: [] };
  await act(async () => root!.render(el(Harness, {
    buddySetId: target.buddySetId,
    initialState: { version: 1, sets: [target, other] },
  })));
  await act(async () => node.querySelector<HTMLElement>('[data-testid="buddySet.member.moving"]')!.click());
  const latest: BuddySetsState = {
    version: 1,
    sets: [{ ...target, buddyIds: ['remaining', 'newcomer'] }, { ...other, buddyIds: ['moving'] }],
  };
  h.setLiveState(latest);
  await act(async () => h.form.trailingAction.onPress());
  expect(h.form.visible).toBe(false);
  expect(h.readLiveState()).toEqual(latest);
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
