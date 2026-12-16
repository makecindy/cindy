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
  'starts collapsed in dark=%s and keeps titles plain text when no open handler is provided',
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
    expect(host.querySelectorAll('button')).toHaveLength(1);

    await act(async () => root.render(<MemoryReadsFooter reads={undefined} />));
    expect(host.querySelector('[data-testid="message.memoryReadsFooter"]')).toBeNull();
    await act(async () => root.unmount());
  },
);

it('opens scoped read entries when onOpenMemoryEntry is provided and keeps cross-project entries plain text', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const open = vi.fn();
  const reads = [
    { key: 'user_pref.md', title: 'Global Pref', scope: 'user' },
    { key: 'project_rule.md', title: 'Repo Rule', scope: 'project' },
    { key: 'other_rule.md', title: 'Other Project' },
  ];
  await act(async () => root.render(<MemoryReadsFooter reads={reads} onOpenMemoryEntry={open} />));

  await act(async () => (host.querySelector('button') as HTMLButtonElement).click());
  const itemButtons = host.querySelectorAll('[data-testid="message.memoryReadsList"] button');
  expect(itemButtons).toHaveLength(2);
  await act(async () => (itemButtons[0] as HTMLButtonElement).click());
  expect(open).toHaveBeenLastCalledWith({ key: 'user_pref.md', title: 'Global Pref', scope: 'user' });
  await act(async () => (itemButtons[1] as HTMLButtonElement).click());
  expect(open).toHaveBeenLastCalledWith({ key: 'project_rule.md', title: 'Repo Rule', scope: 'project' });
  expect(host.querySelector('[data-testid="message.memoryReadsList"]')!.textContent).toContain('Other Project');

  await act(async () => root.unmount());
});

it('opens companion project reads in companion memory settings and account reads in the entry sheet', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const openEntry = vi.fn();
  const openCompanion = vi.fn();
  const accountRead = { key: 'user_pref.md', title: 'Global Pref', scope: 'user' };
  const reads = [accountRead, { key: 'project_rule.md', title: 'Companion Rule', scope: 'project' }];
  await act(async () => root.render(
    <MemoryReadsFooter reads={reads} companion onOpenMemoryEntry={openEntry} onOpenCompanionMemory={openCompanion} />,
  ));
  await act(async () => host.querySelector('button')!.click());
  const buttons = host.querySelectorAll<HTMLButtonElement>('[data-testid="message.memoryReadsList"] button');
  expect(buttons).toHaveLength(2);
  await act(async () => buttons[1]!.click());
  expect(openCompanion).toHaveBeenCalledOnce();
  expect(openEntry).not.toHaveBeenCalled();
  await act(async () => buttons[0]!.click());
  expect(openEntry).toHaveBeenCalledWith(accountRead);
  await act(async () => root.unmount());
});
