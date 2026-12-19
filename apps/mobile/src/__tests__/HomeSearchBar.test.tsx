// @vitest-environment jsdom
import { act, createElement as el, type ChangeEvent, type Ref } from 'react';
import { fireEvent } from '@testing-library/react';
import { HomeViewSession, useRetainedHomeState } from '@/session/homeViewSession';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const device = vi.hoisted(() => ({ os: 'android', screen: { width: 1024, height: 800 } }));
const motion = vi.hoisted(() => ({ reduced: false as boolean | null }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => motion.reduced }));
vi.mock('react-native', () => ({
  Platform: { get OS() { return device.os; } },
  Dimensions: { get: (kind: string) => kind === 'screen' ? device.screen : { width: 390, height: 600 } },
  Text: ({ children }: { children: string }) => el('span', {}, children),
  TextInput: ({ autoFocus, ref, value, onChangeText }: {
    autoFocus: boolean; ref: Ref<HTMLInputElement>; value: string; onChangeText(text: string): void;
  }) => el('input', { autoFocus, ref, value, onChange: (event: ChangeEvent<HTMLInputElement>) => onChangeText(event.target.value) }),
  StyleSheet: { create: (value: unknown) => value },
  Pressable: ({ children, accessibilityLabel, onPress, testID }: any) => el('button', { onClick: onPress, 'aria-label': accessibilityLabel, 'data-testid': testID }, typeof children === 'function' ? children({ pressed: false }) : children),
  View: ({ children, testID, accessibilityRole, accessibilityLabel, accessibilityState }: any) => el('div', {
    'data-testid': testID, role: accessibilityRole, 'aria-label': accessibilityLabel, 'aria-busy': accessibilityState?.busy,
  }, children),
  ActivityIndicator: () => el('i', { 'data-testid': 'animated-progress' }),
}));
vi.mock('lucide-react-native', () => ({ Search: () => null, SlidersHorizontal: () => null, X: () => null,
  LoaderCircle: () => el('i', { 'data-testid': 'static-progress' }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme/ThemeProvider', () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock('@/components/mobileInteractionStyles', () => ({ mobileInteractionStyles: {} }));
vi.mock('@/components/FilterReminderDot', () => ({ FilterReminderDot: () => el('i', { 'data-testid': 'filter-dot' }) }));
vi.mock('@/platform/chrome', () => ({ NativePullDownMenu: ({ children }: any) => children }));
vi.mock('@/theme', async () => {
  const { lightColors } = await import('@/theme/tokens');
  return { useTheme: () => ({ colors: lightColors }), useThemedStyles: (make: (colors: unknown) => unknown) => make(lightColors) };
});
import { HomeSearchBar } from '@/session/HomeSearchBar';

let root: Root;
let node: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  node = document.createElement('div');
  root = createRoot(node);
  motion.reduced = false;
});

it.each([false, true, null])('keeps search progress visible with reduced motion=%s until completion', async (reduced) => {
  motion.reduced = reduced;
  const props = { autoFocus: false, filterActive: false, onChangeQuery: vi.fn(), onOpenFilter: vi.fn(), query: 'needle' };
  await act(async () => root.render(el(HomeSearchBar, { ...props, searching: true })));
  expect(node.querySelector('[role="progressbar"]')?.getAttribute('aria-busy')).toBe('true');
  expect(node.querySelector('[role="progressbar"]')?.getAttribute('aria-label')).toBe('devices.resources.loading');
  expect(node.querySelector('[data-testid="animated-progress"]') !== null).toBe(reduced === false);
  expect(node.querySelector('[data-testid="static-progress"]') !== null).toBe(reduced !== false);
  await act(async () => root.render(el(HomeSearchBar, { ...props, searching: false })));
  expect(node.querySelector('[role="progressbar"]')).toBeNull();
});
afterEach(async () => { await act(async () => root.unmount()); node.remove(); });

it('discloses incomplete results after the search settles', async () => {
  const props = { autoFocus: false, filterActive: false, onChangeQuery: vi.fn(), onOpenFilter: vi.fn(), query: '+ alpha beta', poolCapped: true };
  await act(async () => root.render(el(HomeSearchBar, { ...props, searching: true })));
  expect(node.textContent).not.toContain('devices.list.search.partial');
  await act(async () => root.render(el(HomeSearchBar, { ...props, searching: false })));
  expect(node.textContent).toContain('devices.list.search.partial');
});

it.each([[true, 1], [false, 0]])('filterActive=%s shows %s reminder dot(s) on the filter button', async (filterActive, count) => {
  await act(async () => root.render(el(HomeSearchBar, {
    autoFocus: false, filterActive, onChangeQuery: vi.fn(), onOpenFilter: vi.fn(), query: '',
  })));
  const filterButton = node.querySelector('[data-testid="home.searchFilterButton"]')!;
  expect(filterButton.querySelectorAll('[data-testid="filter-dot"]')).toHaveLength(count);
});

function SearchHeader({ session, dismissible }: { session: HomeViewSession; dismissible: boolean }) {
  const [query, setQuery] = useRetainedHomeState(session, 'search.query', '');
  const [open, setOpen] = useRetainedHomeState(session, 'searchOpen', true);
  return open || query.trim() ? <HomeSearchBar autoFocus={open && !query} query={query} onChangeQuery={setQuery}
    filterActive={false} onOpenFilter={() => {}} onDismiss={dismissible ? () => setOpen(false) : undefined} /> : null;
}

function blurredSearch(os: string, width: number, height: number, { open = true, dismissible = false } = {}) {
  Object.assign(device, { os, screen: { width, height } });
  const session = new HomeViewSession();
  session.write('search.query', 'needle');
  session.write('searchOpen', open);
  document.body.append(node);
  act(() => root.render(<SearchHeader session={session} dismissible={dismissible} />));
  const field = node.querySelector('input')!;
  field.focus();
  field.blur();
  const clear = node.querySelector<HTMLButtonElement>('[data-testid="home.searchClearButton"]')!;
  return { session, field, clear };
}

it.each([
  ['android', 1024, 800, true],
  ['android', 600, 900, true],
  ['android', 844, 390, false],
  ['ios', 1024, 800, false],
] as const)('clears a blurred Home query on %s %i×%i in a 390 dp window', (os, width, height, refocus) => {
  const { session, field, clear } = blurredSearch(os, width, height);
  fireEvent.click(clear);
  expect(field.value).toBe('');
  expect(document.activeElement === field).toBe(refocus);
  if (refocus) {
    fireEvent.change(field, { target: { value: 'second' } });
    expect(session.read('search.query', '')).toBe('second');
    field.blur();
    act(() => session.write('search.query', ''));
    expect(document.activeElement).not.toBe(field);
  }
});

it('does not claim focus when retained state clears without a press', () => {
  const { session, field } = blurredSearch('android', 1024, 800);
  const filter = node.querySelector<HTMLButtonElement>('[data-testid="home.searchFilterButton"]')!;
  filter.focus();
  act(() => session.write('search.query', ''));
  expect(field.value).toBe('');
  expect(document.activeElement).toBe(filter);
});

it('does not focus a restored query that closes when cleared', () => {
  const { field, clear } = blurredSearch('android', 1024, 800, { open: false });
  const focus = vi.spyOn(field, 'focus');
  fireEvent.click(clear);
  expect(node.querySelector('input')).toBeNull();
  expect(focus).not.toHaveBeenCalled();
});

it('returns focus on clear but not on a second press to dismiss device task search', () => {
  const { session, field, clear } = blurredSearch('android', 1024, 800, { dismissible: true });
  fireEvent.click(clear);
  expect(document.activeElement).toBe(field);
  expect(clear.getAttribute('aria-label')).toBe('devices.detail.search.closeInputA11y');
  field.blur();
  const focus = vi.spyOn(field, 'focus');
  fireEvent.click(clear);
  expect(session.read('searchOpen', true)).toBe(false);
  expect(node.querySelector('input')).toBeNull();
  expect(focus).not.toHaveBeenCalled();
});
