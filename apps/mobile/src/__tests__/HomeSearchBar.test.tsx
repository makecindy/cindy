// @vitest-environment jsdom
import { act, createElement as el } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const motion = vi.hoisted(() => ({ reduced: false as boolean | null }));
const dismissKeyboard = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => motion.reduced }));
vi.mock('react-native', () => ({
  Keyboard: { dismiss: dismissKeyboard },
  StyleSheet: { create: (value: unknown) => value },
  Pressable: ({ children, accessibilityLabel, onPress, testID }: any) => el('button', { 'aria-label': accessibilityLabel, onClick: onPress, 'data-testid': testID }, typeof children === 'function' ? children({ pressed: false }) : children),
  View: ({ children, testID, accessibilityRole, accessibilityLabel, accessibilityState }: any) => el('div', {
    'data-testid': testID, role: accessibilityRole, 'aria-label': accessibilityLabel, 'aria-busy': accessibilityState?.busy,
  }, children),
  ActivityIndicator: () => el('i', { 'data-testid': 'animated-progress' }),
}));
vi.mock('lucide-react-native', () => ({ Search: () => null, SlidersHorizontal: () => null, X: () => null,
  LoaderCircle: () => el('i', { 'data-testid': 'static-progress' }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/AppText', () => ({ TextInput: () => null, Text: ({ children }: any) => el('span', {}, children) }));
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
  dismissKeyboard.mockClear();
});

// Unit: partial search results still need an accessible loading signal until all
// computers settle. Existing filter-only coverage misses that state. A pending
// search followed by completion verifies removal; reduced/unknown motion must
// not animate (DESIGN.md §14.4). No native timers or device setup required.
// Single-file validation: 0.61s (Vitest), 0.94s including pnpm startup.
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
afterEach(async () => { await act(async () => root.unmount()); });

// Unit: explicit search dismissal must also release the keyboard; clearing text
// must keep search and active filters available. Existing rendering tests never
// press the clear/close button. Minimal regression: clear one keyword, then close
// the empty field through the production HomeSearchBar (mobile continuity UX).
// Single-file validation: 3.26s Vitest, 87ms tests; no native timers or I/O.
it('clears the query before closing search and dismissing the keyboard', async () => {
  const props = {
    autoFocus: false, filterActive: true, onChangeQuery: vi.fn(),
    onDismiss: vi.fn(), onOpenFilter: vi.fn(), query: 'needle',
  };
  await act(async () => root.render(el(HomeSearchBar, props)));
  const clearButton = node.querySelector<HTMLButtonElement>('[data-testid="home.searchClearButton"]')!;
  expect(clearButton.getAttribute('aria-label')).toBe('devices.detail.search.clearA11y');
  await act(async () => clearButton.click());
  expect(props.onChangeQuery).toHaveBeenCalledExactlyOnceWith('');
  expect(props.onDismiss).not.toHaveBeenCalled();
  expect(dismissKeyboard).not.toHaveBeenCalled();

  await act(async () => root.render(el(HomeSearchBar, { ...props, query: '' })));
  expect(node.querySelector('[data-testid="filter-dot"]')).not.toBeNull();
  const closeButton = node.querySelector<HTMLButtonElement>('[data-testid="home.searchClearButton"]')!;
  expect(closeButton.getAttribute('aria-label')).toBe('devices.detail.search.closeInputA11y');
  await act(async () => closeButton.click());
  expect(props.onDismiss).toHaveBeenCalledOnce();
  expect(dismissKeyboard).toHaveBeenCalledOnce();
  expect(props.onChangeQuery).toHaveBeenCalledTimes(1);
  expect(props.onOpenFilter).not.toHaveBeenCalled();
});

// Unit: a bounded/legacy response must not look complete after loading ends.
it('discloses incomplete results after the search settles', async () => {
  const props = { autoFocus: false, filterActive: false, onChangeQuery: vi.fn(), onOpenFilter: vi.fn(), query: '+ alpha beta', poolCapped: true };
  await act(async () => root.render(el(HomeSearchBar, { ...props, searching: true })));
  expect(node.textContent).not.toContain('devices.list.search.partial');
  await act(async () => root.render(el(HomeSearchBar, { ...props, searching: false })));
  expect(node.textContent).toContain('devices.list.search.partial');
});

// 搜索栏筛选钮的提醒点已改用共用的 FilterReminderDot(与首页「⋯」的归档提醒共用):
// 只有筛选条件生效时才出现在筛选钮内,没有筛选时不出现。
it.each([[true, 1], [false, 0]])('filterActive=%s shows %s reminder dot(s) on the filter button', async (filterActive, count) => {
  await act(async () => root.render(el(HomeSearchBar, {
    autoFocus: false, filterActive, onChangeQuery: vi.fn(), onOpenFilter: vi.fn(), query: '',
  })));
  const filterButton = node.querySelector('[data-testid="home.searchFilterButton"]')!;
  expect(filterButton.querySelectorAll('[data-testid="filter-dot"]')).toHaveLength(count);
});
