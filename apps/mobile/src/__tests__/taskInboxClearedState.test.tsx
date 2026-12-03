// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INBOX_CLEARED_MOODS, TaskInboxClearedState, randomClearedMood } from '@/session/TaskInboxClearedState';

vi.mock('react-native', () => ({
  StyleSheet: {
    create: <T,>(styles: T): T => styles,
  },
  View: ({ children, testID }: { children?: ReactNode; testID?: string; [key: string]: unknown }) =>
    createElement('div', testID ? { 'data-testid': testID } : undefined, children),
}));

vi.mock('@/components/AppText', () => ({
  Text: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) =>
    createElement('span', props, children),
}));

vi.mock('@/theme', async () => {
  const tokens = await vi.importActual<typeof import('@/theme/tokens')>('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.lightColors, mode: 'light' }),
    useThemedStyles: <T,>(factory: (c: typeof tokens.lightColors) => T) => factory(tokens.lightColors),
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('lucide-react-native', () => {
  const icon = (name: string) => (props: Record<string, unknown>) =>
    createElement('span', { 'data-icon': name, ...props });
  return {
    Armchair: icon('Armchair'),
    Coffee: icon('Coffee'),
    Headphones: icon('Headphones'),
    MoonStar: icon('MoonStar'),
    Sprout: icon('Sprout'),
    Sun: icon('Sun'),
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('TaskInboxClearedState', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('renders all six cleared encouragement moods with localized copy', () => {
    expect(INBOX_CLEARED_MOODS).toHaveLength(6);
    expect(INBOX_CLEARED_MOODS.map((m) => m.id)).toContain(randomClearedMood(() => 0.42));
    for (const mood of INBOX_CLEARED_MOODS) {
      expect(randomClearedMood(() => 0, mood.id)).not.toBe(mood.id);
      act(() => {
        root.render(createElement(TaskInboxClearedState, { moodId: mood.id }));
      });
      expect(host.textContent).toContain(`devices.list.menu.inbox.cleared.${mood.id}.title`);
      expect(host.textContent).toContain(`devices.list.menu.inbox.cleared.${mood.id}.body`);
    }
  });
});
