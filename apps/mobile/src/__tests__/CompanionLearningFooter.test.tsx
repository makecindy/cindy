// @vitest-environment jsdom
import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ dark: false }));
vi.mock('react-native', () => ({
  View: ({ children, testID }: any) => createElement('div', { 'data-testid': testID }, children),
  Pressable: ({ children, onPress }: any) =>
    createElement('button', { onClick: onPress }, children),
  StyleSheet: { create: (value: unknown) => value },
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, style }: any) => createElement('span', { style }, children),
}));
vi.mock('lucide-react-native', () => ({ Brain: () => null, BookOpen: () => null }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, args: any) => `${key}: ${args.title}` }),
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
import { CompanionLearningFooter } from '@/session/CompanionLearningFooter';
it.each([false, true])(
  'opens existing profile pages in dark=%s with two distinct receipt rows',
  async (dark) => {
    state.dark = dark;
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div');
    const root = createRoot(host);
    const open = vi.fn();
    const receipts = [
      { kind: 'memory', key: 'preference', title: 'Conclusion first', action: 'created' },
      { kind: 'skill', key: 'report', title: 'Weekly report', action: 'updated' },
    ];
    await act(async () =>
      root.render(<CompanionLearningFooter receipts={receipts} onOpenSettings={open} />),
    );
    const buttons = host.querySelectorAll('button');
    expect(buttons).toHaveLength(2);
    expect(buttons[0].textContent).toContain('Conclusion first');
    expect(buttons[1].textContent).toContain('Weekly report');
    await act(async () => buttons[0].click());
    expect(open).toHaveBeenLastCalledWith('memory');
    await act(async () => buttons[1].click());
    expect(open).toHaveBeenLastCalledWith('capabilities');
    await act(async () =>
      root.render(<CompanionLearningFooter receipts={undefined} onOpenSettings={open} />),
    );
    expect(host.querySelectorAll('button')).toHaveLength(0);
    await act(async () => root.unmount());
  },
);
it('shows an ordinary task receipt as plain text when no memory entry handler is provided', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const receipts = [
    { kind: 'memory', key: 'preference', title: 'Conclusion first', action: 'created' },
    { kind: 'skill', key: 'report', title: 'Weekly report', action: 'updated' },
  ];
  await act(async () => root.render(<CompanionLearningFooter receipts={receipts} />));
  expect(host.querySelectorAll('button')).toHaveLength(0);
  expect(host.textContent).toBe('message.learning.memory: Conclusion first');
  await act(async () => root.unmount());
});
it('keeps unscoped cross-project saves out of the memory entry sheet', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const openMemory = vi.fn();
  const receipts = [{ kind: 'memory', key: 'other_project.md', title: 'Other project note', action: 'created' }];
  await act(async () => root.render(<CompanionLearningFooter receipts={receipts} onOpenMemoryEntry={openMemory} />));
  expect(host.querySelectorAll('button')).toHaveLength(0);
  expect(host.textContent).toContain('Other project note');
  await act(async () => root.unmount());
});
it('opens saved memory entries via onOpenMemoryEntry for ordinary tasks and companion user-scope memories', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const openMemory = vi.fn();
  const openSettings = vi.fn();
  const receipts = [
    { kind: 'memory', key: 'user_lang.md', title: 'Chinese replies', action: 'created', scope: 'user' },
    { kind: 'memory', key: 'project_cmd.md', title: 'Use pnpm', action: 'updated', scope: 'project' },
  ];
  await act(async () =>
    root.render(<CompanionLearningFooter receipts={receipts} onOpenMemoryEntry={openMemory} />),
  );
  const taskButtons = host.querySelectorAll('button');
  expect(taskButtons).toHaveLength(2);
  await act(async () => (taskButtons[0] as HTMLButtonElement).click());
  expect(openMemory).toHaveBeenLastCalledWith({ key: 'user_lang.md', title: 'Chinese replies', scope: 'user' });
  await act(async () => (taskButtons[1] as HTMLButtonElement).click());
  expect(openMemory).toHaveBeenLastCalledWith({ key: 'project_cmd.md', title: 'Use pnpm', scope: 'project' });

  openMemory.mockReset();
  await act(async () =>
    root.render(
      <CompanionLearningFooter
        receipts={[
          { kind: 'memory', key: 'bot_pref.md', title: 'Buddy note', action: 'created', scope: 'project' },
          { kind: 'memory', key: 'user_lang.md', title: 'Chinese replies', action: 'updated', scope: 'user' },
        ]}
        onOpenSettings={openSettings}
        onOpenMemoryEntry={openMemory}
      />,
    ),
  );
  const companionButtons = host.querySelectorAll('button');
  expect(companionButtons).toHaveLength(2);
  await act(async () => (companionButtons[0] as HTMLButtonElement).click());
  expect(openSettings).toHaveBeenLastCalledWith('memory');
  await act(async () => (companionButtons[1] as HTMLButtonElement).click());
  expect(openMemory).toHaveBeenLastCalledWith({ key: 'user_lang.md', title: 'Chinese replies', scope: 'user' });
  await act(async () => root.unmount());
});
