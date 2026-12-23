// @vitest-environment jsdom
import { act, createElement, memo, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatThreadSummary } from '@/session/ChatThreadSummary';

const native = vi.hoisted(() => ({
  appState: 'active',
  listeners: new Set<(state: string) => void>(),
}));

vi.mock('react-native', () => ({
  AppState: {
    get currentState() { return native.appState; },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      native.listeners.add(listener);
      return { remove: () => native.listeners.delete(listener) };
    },
  },
  Pressable: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
  View: 'div',
}));
vi.mock('react-i18next', () => {
  const value = { t: (key: string, options?: { count?: number }) => `${key}:${options?.count ?? ''};`, i18n: { language: 'en' } };
  return { useTranslation: () => value };
});
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children) }));
vi.mock('@/theme', () => ({
  fontWeight: {}, lineHeight: {}, radius: {}, spacing: {}, typeScale: {}, useThemedStyles: () => ({}),
}));

const repliedAt = Date.UTC(2026, 11, 22, 6, 0, 0);
const minutes = (count: number) => `groupChat.thread.lastMinutes:${count};`;
const Row = memo(function Row({ id, compact }: { id: string; compact?: boolean }) {
  return <ChatThreadSummary avatars={[]} replyCount={2} lastReplyAt={repliedAt} compact={compact} onPress={() => {}} testID={id} />;
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers({ now: repliedAt + 5_000 });
  native.appState = 'active';
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

const draw = (node: ReactNode) => act(async () => root.render(node));
const changeAppState = (state: 'active' | 'inactive' | 'background') => act(async () => {
  native.appState = state;
  for (const listener of native.listeners) listener(state);
});
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it('advances the reply time while the row stays in the foreground', async () => {
  await draw(<Row id="one" />);
  expect(container.textContent).toContain(minutes(0));

  await advance(60_000);
  expect(container.textContent).toContain(minutes(1));

  await advance(29 * 60_000);
  expect(container.textContent).toContain(minutes(30));
});

it.each(['inactive', 'background'] as const)('stops ticking while %s and catches up on resume', async state => {
  await draw(<Row id="one" />);

  await changeAppState(state);
  expect(vi.getTimerCount()).toBe(0);
  await advance(30 * 60_000);
  expect(container.textContent).toContain(minutes(0));

  await changeAppState('active');
  expect(container.textContent).toContain(minutes(30));
  expect(vi.getTimerCount()).toBe(1);
});

it('shares one timer and listener across rows and releases both with the last row', async () => {
  await draw([<Row key="one" id="one" />, <Row key="two" id="two" />]);
  expect(native.listeners.size).toBe(1);
  expect(vi.getTimerCount()).toBe(1);

  await draw([<Row key="two" id="two" />]);
  expect(native.listeners.size).toBe(1);
  expect(vi.getTimerCount()).toBe(1);

  await draw(null);
  expect(native.listeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('does not watch time for compact entries that show a fixed timestamp', async () => {
  await draw(<Row id="one" compact />);
  expect(native.listeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
