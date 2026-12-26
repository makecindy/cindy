// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { RemoteSession } from '@/session/types';
import { CompanionThreadIndex } from '@/session/CompanionThreadIndex';

const h = vi.hoisted(() => ({
  settle: null as ((id: string, session: RemoteSession) => void) | null,
  fail: null as ((id: string) => void) | null,
  reset: null as (() => void) | null,
  close: vi.fn(),
  push: vi.fn(),
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  Pressable: ({ children, onPress, disabled }: any) => createElement('button', { onClick: onPress, disabled }, children),
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({ children }: any) => createElement('div', null, children),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('expo-router', () => ({ useIsFocused: () => true, useRouter: () => ({ push: h.push }) }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key, language: 'en', changeLanguage: async () => undefined } }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: any) => createElement('span', null, children) }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useThemedStyles: (make: any) => make(tokens.lightColors) };
});
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: ({ children, visible }: any) => visible ? children : null }));
vi.mock('@/session/useRemoteCompanionQuery', async () => {
  const { useSyncExternalStore } = await import('react');
  let reads = new Map<string, RemoteSession>();
  const failed = new Set<string>();
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  const notify = () => { for (const listener of listeners) listener(); };
  h.settle = (id, session) => { reads.set(id, session); notify(); };
  h.fail = (id) => { failed.add(id); notify(); };
  h.reset = () => { reads = new Map(); failed.clear(); };
  return { useRemoteCompanionQuery: (_deviceId: string, _channel: string, args: unknown[]) => ({
    value: useSyncExternalStore<RemoteSession | null>(subscribe, () => reads.get(String(args[0])) ?? null),
    online: true, error: useSyncExternalStore(subscribe, () => failed.has(String(args[0]))),
  }) };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const task: RemoteSession = {
  id: 't1', userId: 'u1', title: 'Fix login', workingDir: null, workspaceKind: 'dialogue', model: 'm',
  effort: 'medium', permissionMode: 'default', fastMode: false, status: 'active', agentKind: 'cc', source: 'bot',
  userSendAt: null, createdAt: '2026-12-20T09:00:00.000Z', updatedAt: '2026-12-20T09:30:00.000Z',
};
const thread = { id: 't1', role: 'thread', status: 'active', threadRoot: { rootSessionId: 's1', rootClientId: 'c1' } };
let root: Root; let host: HTMLDivElement;
const row = () => host.querySelector<HTMLButtonElement>('button')!;
const renderIndex = async () => act(async () => root.render(createElement(CompanionThreadIndex, {
  deviceId: 'home', deviceName: 'Home', botId: 'bot', sessions: [thread], online: true, visible: true, onClose: h.close,
})));
beforeEach(() => {
  vi.clearAllMocks();
  h.reset!();
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  remoteSessionStore.clear();
});

it('shows the title already in memory while the row read is pending, without enabling the row', async () => {
  remoteSessionStore.upsertDeviceSession('home', 'Home', task);
  await renderIndex();
  expect(host.textContent).toContain('Fix login');
  expect(host.textContent).not.toContain('groupChat.thread.title');
  expect(row().disabled).toBe(true);
  await act(async () => row().click());
  expect(h.close).not.toHaveBeenCalled();
});

it('shows the generic title when nothing is in memory and the row read is still pending', async () => {
  await renderIndex();
  expect(host.textContent).toContain('groupChat.thread.title');
  expect(row().disabled).toBe(true);
});

it('replaces the cached title with the title read from the host and opens the row once the read settles', async () => {
  remoteSessionStore.upsertDeviceSession('home', 'Home', task);
  await renderIndex();
  await act(async () => h.settle!('t1', { ...task, title: 'Rename the setup wizard' }));
  expect(host.textContent).toContain('Rename the setup wizard');
  expect(host.textContent).not.toContain('Fix login');
  expect(host.textContent).not.toContain('groupChat.thread.title');
  expect(row().disabled).toBe(false);
  await act(async () => row().click());
  expect(h.close).toHaveBeenCalledTimes(1);
});

it('keeps a row disabled when the host reports its session archived, even though memory still says active', async () => {
  remoteSessionStore.upsertDeviceSession('home', 'Home', task);
  await renderIndex();
  await act(async () => h.settle!('t1', { ...task, status: 'archived', title: 'Archived on the host' }));
  expect(host.textContent).toContain('Archived on the host');
  expect(host.textContent).not.toContain('Fix login');
  expect(row().disabled).toBe(true);
  await act(async () => row().click());
  expect(h.close).not.toHaveBeenCalled();
  expect(h.push).not.toHaveBeenCalled();
});

it('takes the cached title from the selected device, not from another device holding the same session id', async () => {
  remoteSessionStore.upsertDeviceSession('home', 'Home', { ...task, title: 'Planned at home' });
  remoteSessionStore.upsertDeviceSession('other', 'Other',
    { ...task, title: 'Renamed on the other computer', updatedAt: '2026-12-20T10:30:00.000Z' });
  await renderIndex();
  expect(host.textContent).toContain('Planned at home');
  expect(host.textContent).not.toContain('Renamed on the other computer');
  expect(host.textContent).not.toContain('groupChat.thread.title');
  expect(row().disabled).toBe(true);
  await act(async () => h.fail!('t1'));
  expect(host.textContent).toContain('Planned at home');
  expect(host.textContent).not.toContain('Renamed on the other computer');
  expect(row().disabled).toBe(true);
  await act(async () => row().click());
  expect(h.close).not.toHaveBeenCalled();
});

it('follows only the selected device session list while the row read is pending', async () => {
  remoteSessionStore.upsertDeviceSession('home', 'Home', task);
  await renderIndex();
  await act(async () => remoteSessionStore.setDeviceSessions('other', 'Other',
    [{ ...task, title: 'Renamed on the other computer', updatedAt: '2026-12-20T10:30:00.000Z' }]));
  expect(host.textContent).toContain('Fix login');
  expect(host.textContent).not.toContain('Renamed on the other computer');
  await act(async () => remoteSessionStore.setDeviceSessions('home', 'Home', [{ ...task, title: 'Renamed at home' }]));
  expect(host.textContent).toContain('Renamed at home');
  expect(host.textContent).not.toContain('Fix login');
  expect(host.textContent).not.toContain('Renamed on the other computer');
  expect(row().disabled).toBe(true);
  await act(async () => remoteSessionStore.clear());
  expect(host.textContent).toContain('groupChat.thread.title');
  expect(host.textContent).not.toContain('Renamed at home');
});
