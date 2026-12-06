// @vitest-environment jsdom
import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dark: false }));
vi.mock('react-native', () => ({
  View: ({ children, testID }: any) => createElement('div', { 'data-testid': testID }, children),
  Pressable: ({ children, onPress, accessibilityState }: any) =>
    createElement(
      'button',
      { onClick: onPress, 'aria-expanded': accessibilityState?.expanded },
      children,
    ),
  StyleSheet: { create: (value: unknown) => value },
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, style }: any) => createElement('span', { style }, children),
}));
vi.mock('lucide-react-native', () => ({
  Brain: () => null,
  ChevronDown: () => null,
  ChevronRight: () => null,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: { count?: number }) =>
      args?.count !== undefined ? `${key}:${args.count}` : key,
  }),
}));
vi.mock('@/theme', async () => {
  const tokens = await vi.importActual<any>('@/theme/tokens');
  const colors = () => (state.dark ? tokens.darkColors : tokens.lightColors);
  return {
    ...tokens,
    useTheme: () => ({ colors: colors() }),
    useThemedStyles: (make: any) => make(colors()),
  };
});

import { MemoryReadsFooter } from '@/session/MemoryReadsFooter';

it.each([false, true])(
  'starts collapsed in dark=%s and toggles plain-text read titles without opening navigation',
  async (dark) => {
    state.dark = dark;
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div');
    const root = createRoot(host);
    const reads = [
      { key: 'user_pref.md', title: 'Global Pref', scope: 'user' },
      { key: 'project_rule.md', title: 'Repo Rule', scope: 'project' },
    ];
    await act(async () => root.render(<MemoryReadsFooter reads={reads} />));

    const buttons = host.querySelectorAll('button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent).toBe('message.learning.memoryReads:2');
    expect(host.querySelector('[data-testid="message.memoryReadsList"]')).toBeNull();

    await act(async () => buttons[0].click());
    const list = host.querySelector('[data-testid="message.memoryReadsList"]')!;
    expect(list.textContent).toContain('Global Pref');
    expect(list.textContent).toContain('message.learning.memoryScopeUser');
    expect(list.textContent).toContain('Repo Rule');
    expect(list.textContent).toContain('message.learning.memoryScopeProject');
    // Only the toggle button exists; expanded items are non-navigable plain text on mobile.
    expect(host.querySelectorAll('button')).toHaveLength(1);

    await act(async () => root.render(<MemoryReadsFooter reads={undefined} />));
    expect(host.querySelector('[data-testid="message.memoryReadsFooter"]')).toBeNull();
    await act(async () => root.unmount());
  },
);
