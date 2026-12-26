// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INBOX_CLEARED_MOODS, TaskInboxClearedState, randomClearedMood } from '@/session/TaskInboxClearedState';

const mocks = vi.hoisted(() => ({
  themeMode: 'light' as 'light' | 'dark',
}));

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
    useTheme: () => ({ colors: tokens.lightColors, mode: mocks.themeMode }),
    useThemedStyles: <T,>(factory: (c: typeof tokens.lightColors) => T) => factory(tokens.lightColors),
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => false }));

vi.mock('react-native-reanimated', () => ({
  default: {
    View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  },
  FadeInDown: { duration: () => ({ delay: () => ({ withInitialValues: () => ({}) }) }) },
}));

vi.mock('expo-image', () => ({
  Image: ({ source, onDisplay, onError }: { source: number; onDisplay?: () => void; onError?: () => void }) =>
    createElement('img', { 'data-inbox-art': source, onLoad: onDisplay, onError }),
}));

vi.mock('@/session/inboxArt', () => ({
  inboxArt: Object.fromEntries(['coffee', 'sun', 'moon', 'sprout', 'armchair', 'music'].map(id => [
    id, { light: { entry: 1, still: 2 }, dark: { entry: 3, still: 4 } },
  ])),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('TaskInboxClearedState', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.themeMode = 'light';
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it('keeps the still artwork visible after the entry animation finishes without a theme change', () => {
    vi.useFakeTimers();
    act(() => root.render(createElement(TaskInboxClearedState, { moodId: 'coffee' })));
    const art = () => host.querySelector('[data-inbox-art]');
    act(() => { art()?.dispatchEvent(new Event('load')); });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(art()?.getAttribute('data-inbox-art')).toBe('1');
    act(() => { vi.advanceTimersByTime(3000); });
    expect(art()?.getAttribute('data-inbox-art')).toBe('2');
    act(() => { vi.advanceTimersByTime(60000); });
    expect(art()?.getAttribute('data-inbox-art')).toBe('2');
  });

  it('falls back to the matching dark still if the animation fails to load', () => {
    mocks.themeMode = 'dark';
    act(() => root.render(createElement(TaskInboxClearedState, { moodId: 'moon' })));
    act(() => { host.querySelector('[data-inbox-art]')?.dispatchEvent(new Event('error')); });
    expect(host.querySelector('[data-inbox-art]')?.getAttribute('data-inbox-art')).toBe('4');
  });

  it('keeps the played inbox artwork still when switching themes and reopening', () => {
    const entryPlayed = { current: false };
    const renderCleared = () => {
      act(() => root.render(createElement(TaskInboxClearedState, { moodId: 'coffee', entryPlayed })));
      return host.querySelector('[data-inbox-art]')?.getAttribute('data-inbox-art');
    };
    expect(renderCleared()).toBe('1');
    mocks.themeMode = 'dark';
    expect(renderCleared()).toBe('4');
    mocks.themeMode = 'light';
    expect(renderCleared()).toBe('2');
    act(() => root.render(null));
    expect(renderCleared()).toBe('2');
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
