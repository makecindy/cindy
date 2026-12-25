// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotGroupLiveTaskItem } from '@cindy/maker-shared/botGroupChat';
import { forwardNavigationLock } from '@/utils/navigationLock';

const h = vi.hoisted(() => ({
  push: vi.fn(),
  focused: true,
  transitionEnd: null as null | (() => void),
  refocus: null as null | (() => void),
  linked: { title: null as string | null, status: null as string | null },
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: h.push }),
  useNavigation: () => ({ isFocused: () => h.focused, addListener: (type: string, callback: () => void) => {
    if (type === 'transitionEnd') h.transitionEnd = callback;
    return () => undefined;
  } }),
  useFocusEffect: (effect: () => void) => { h.refocus = effect; return effect(); },
}));
vi.mock('react-native', async () => {
  const React = await import('react');
  const view = ({ children, testID, accessibilityLabel }: any) =>
    React.createElement('div', { 'data-testid': testID, 'aria-label': accessibilityLabel }, children);
  const pressable = ({ children, onPress, disabled, testID, accessibilityLabel, accessibilityRole }: any) =>
    React.createElement('button', { 'data-testid': testID, 'aria-label': accessibilityLabel, role: accessibilityRole,
      disabled, onClick: onPress }, typeof children === 'function' ? children({ pressed: false }) : children);
  return { View: view, Pressable: pressable, StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Linking: { openURL: vi.fn(async () => {}) } };
});
vi.mock('lucide-react-native', () => ({ ArrowUpRight: () => null, ChevronRight: () => null, CornerDownRight: () => null, ListTodo: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }), useThemedStyles: (makeStyles: any) => makeStyles(tokens.lightColors) };
});
vi.mock('@/components/AppText', () => ({ Text: ({ children }: any) => createElement('span', null, children) }));
vi.mock('@/session/CompanionMessageCard', () => ({ CompanionTaskCard: () => null }));
vi.mock('@/session/remoteSessionStore', () => ({ useLinkedSession: () => h.linked }));
import { BotGroupLiveTaskCard, BotGroupMessageTasks } from '@/session/BotGroupTaskCard';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; host?.remove(); host = undefined; });
beforeEach(() => {
  forwardNavigationLock.reset();
  h.push.mockClear();
  h.focused = true;
  h.transitionEnd = null;
  h.refocus = null;
});

const liveTask: BotGroupLiveTaskItem = { taskId: 'task-1', deviceId: null, title: 'T', state: 'running',
  requesterName: 'Ann', botName: 'Bot', openable: true, summary: '' };
const liveHref = { pathname: '/sessions/[sessionId]', params: { sessionId: 'task-1', deviceId: 'host' } };
const secondHref = { pathname: '/sessions/[sessionId]', params: { sessionId: 'task-3', deviceId: 'host' } };
const privateTasks = { process: { groupId: 'g1', executionId: 'e-1', sessionId: 's-1', clientId: 'c-1', deviceId: 'host',
  startedTasks: [{ taskId: 'task-2' }] }, groupId: 'g1', hostDeviceId: 'host' };
const privateHref = { pathname: '/sessions/[sessionId]', params: { sessionId: 'task-2', deviceId: 'host' } };

async function mount(node: ReactNode) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(node));
  return host;
}
async function press(testID: string, index = 0) {
  const target = host!.querySelectorAll(`[data-testid="${testID}"]`)[index]!;
  const button = target.tagName === 'BUTTON' ? target as HTMLButtonElement : target.querySelector<HTMLButtonElement>('button');
  expect(button).not.toBeNull();
  await act(async () => { button!.click(); });
}

describe('group task cards push through the navigation lock', () => {
  it('pushes the live task once when the card is tapped twice', async () => {
    await mount(createElement(BotGroupLiveTaskCard, { task: liveTask, hostDeviceId: 'host' }));
    await press('botGroup.liveTask');
    await press('botGroup.liveTask');
    expect(h.push).toHaveBeenCalledOnce();
    expect(h.push).toHaveBeenLastCalledWith(liveHref);
  });

  it('pushes the same live task again once the transition has ended', async () => {
    await mount(createElement(BotGroupLiveTaskCard, { task: liveTask, hostDeviceId: 'host' }));
    await press('botGroup.liveTask');
    await press('botGroup.liveTask');
    expect(h.push).toHaveBeenCalledOnce();
    expect(h.transitionEnd).toBeTypeOf('function');
    act(() => h.transitionEnd!());
    await press('botGroup.liveTask');
    expect(h.push).toHaveBeenCalledTimes(2);
    expect(h.push).toHaveBeenLastCalledWith(liveHref);
  });

  it('pushes the same live task again once the chat refocuses', async () => {
    await mount(createElement(BotGroupLiveTaskCard, { task: liveTask, hostDeviceId: 'host' }));
    await press('botGroup.liveTask');
    await press('botGroup.liveTask');
    expect(h.push).toHaveBeenCalledOnce();
    expect(h.refocus).toBeTypeOf('function');
    act(() => h.refocus!());
    await press('botGroup.liveTask');
    expect(h.push).toHaveBeenCalledTimes(2);
    expect(h.push).toHaveBeenLastCalledWith(liveHref);
  });

  it('lets a second task open once the first transition has ended', async () => {
    await mount(createElement(BotGroupMessageTasks, { liveTasks: [liveTask, { ...liveTask, taskId: 'task-3', title: 'Second' }], hostDeviceId: 'host' }));
    await press('botGroup.liveTask');
    await press('botGroup.liveTask', 1);
    expect(h.push).toHaveBeenCalledOnce();
    expect(h.push).toHaveBeenLastCalledWith(liveHref);
    act(() => h.transitionEnd!());
    await press('botGroup.liveTask', 1);
    expect(h.push).toHaveBeenCalledTimes(2);
    expect(h.push).toHaveBeenLastCalledWith(secondHref);
  });

  it('pushes the private task once when its entry is tapped twice', async () => {
    await mount(createElement(BotGroupMessageTasks, privateTasks));
    expect(host!.querySelector('[data-testid="botGroup.liveTask"]')).toBeNull();
    await press('botGroup.privateTask');
    await press('botGroup.privateTask');
    expect(h.push).toHaveBeenCalledOnce();
    expect(h.push).toHaveBeenLastCalledWith(privateHref);
    forwardNavigationLock.reset();
    await press('botGroup.privateTask');
    expect(h.push).toHaveBeenCalledTimes(2);
    expect(h.push).toHaveBeenLastCalledWith(privateHref);
  });

  it('drops a tap while the chat is not focused instead of pushing from a covered screen', async () => {
    h.focused = false;
    await mount(createElement(BotGroupLiveTaskCard, { task: liveTask, hostDeviceId: 'host' }));
    await press('botGroup.liveTask');
    expect(h.push).not.toHaveBeenCalled();
  });

  it.each([
    ['closed to opening', { ...liveTask, openable: false }, 'host'],
    ['without a computer to open it on', liveTask, undefined],
  ])('never pushes a live task that is %s', async (_case, task, hostDeviceId) => {
    await mount(createElement(BotGroupLiveTaskCard, { task, hostDeviceId }));
    expect(host!.querySelector('button')).toBeNull();
    expect(h.push).not.toHaveBeenCalled();
  });
});
