// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  invoke: vi.fn(), push: vi.fn(), upsert: vi.fn(), alert: vi.fn(),
  supported: true, online: true, focused: true, generation: 1, ready: true, profileLoading: false, listSettled: 1, listError: false,
}));
vi.mock('react-native', () => ({ Alert: { alert: h.alert }, AppState: { currentState: 'active' }, StyleSheet: { create: (v: unknown) => v }, View: 'div' }));
vi.mock('expo-router', () => ({ useIsFocused: () => h.focused, useRouter: () => ({ push: h.push }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: h.generation }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: h.invoke, connectionEpoch: 1 }) }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: { upsertDeviceSession: h.upsert } }));
const queryValues = vi.hoisted(() => ({
  profiles: new Map<boolean, unknown>(),
  topics: [{ sessionId: 'topic', rootClientId: 'root', replyCount: 2, lastReplyAt: 1000 }],
  rootMessages: [] as unknown[],
  calls: [] as Array<{ device: string; channel: string; args: unknown }>,
  options: new Map<string, unknown>(),
}));
vi.mock('@/session/useRemoteCompanionQuery', () => ({ useRemoteCompanionQuery: (device: string, channel: string, args: unknown, options: unknown) => {
  queryValues.calls.push({ device, channel, args });
  queryValues.options.set(channel, options);
  if (channel === 'local-db:messages:around-client-id') return { value: queryValues.rootMessages, online: h.online };
  if (channel !== 'local-db:bots:get') return { value: queryValues.topics, online: h.online, error: h.listError, settledRevision: h.listSettled };
  if (h.profileLoading) return { value: null, online: h.online };
  if (!queryValues.profiles.has(h.supported)) queryValues.profiles.set(h.supported, { dmThreadsSupported: h.supported, canonicalSessionId: 'main' });
  return { value: queryValues.profiles.get(h.supported), online: h.online };
} }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children?: unknown }) => createElement('span', null, children as never) }));
vi.mock('@/session/BotGroupMessageText', () => ({ BotGroupMarkdownText: ({ content }: { content: string }) => createElement('span', null, content) }));
vi.mock('@/session/ChatThreadSummary', () => ({ ChatThreadSummary: () => null }));
vi.mock('@/theme', () => ({ fontWeight: {}, lineHeight: {}, spacing: {}, typeScale: {}, useThemedStyles: () => ({}) }));
import { CompanionThreadRoot, useCompanionThreads } from '@/session/CompanionThreads';
import type { NormalizedRemoteMessage } from '@/session/messageNormalize';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let result: ReturnType<typeof useCompanionThreads>;
function Probe() {
  result = useCompanionThreads({ deviceId: 'mac', deviceName: 'Mac', botId: 'bot', sessionId: 'main', enabled: true, avatar: null, controlsReady: h.ready });
  return null;
}
const message = { source: { id: 'db-root', clientId: 'root' }, body: 'Plan the launch' } as NormalizedRemoteMessage;
async function render() { await act(async () => root.render(createElement(Probe))); }
beforeEach(() => {
  vi.clearAllMocks(); h.supported = true; h.online = true; h.focused = true; h.generation = 1; h.ready = true; h.profileLoading = false; h.listSettled = 1; h.listError = false;
  queryValues.calls = []; queryValues.rootMessages = [];
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));

it('opens the ensured topic with its exact root and keeps duplicate taps to one request', async () => {
  let resolve!: (v: unknown) => void;
  h.invoke.mockImplementation((_device, channel) => channel.endsWith(':ensure') ? new Promise(r => { resolve = r; })
    : Promise.resolve({ id: 'topic', source: 'bot' }));
  await render();
  await act(async () => { result!.open(message); result!.open(message); });
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.invoke).toHaveBeenCalledWith('mac', 'local-db:bots:dm-thread:ensure', [{ botId: 'bot', rootSessionId: 'main', rootClientId: 'root', title: 'Plan the launch' }]);
  await act(async () => resolve({ ok: true, sessionId: 'topic' }));
  expect(h.upsert).toHaveBeenCalledWith('mac', 'Mac', { id: 'topic', source: 'bot' });
  expect(h.push).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({
    sessionId: 'topic', resourceId: 'bot', resourceThreadRootSessionId: 'main', resourceThreadRootClientId: 'root',
  }) }));
});

it.each(['account', 'leave-and-return'])('ignores a late open after %s changes', async change => {
  let resolve!: (v: unknown) => void;
  h.invoke.mockReturnValue(new Promise(r => { resolve = r; }));
  await render();
  await act(async () => result!.open(message));
  if (change === 'account') h.generation++;
  else h.focused = false;
  await render();
  h.focused = true;
  await render();
  await act(async () => resolve({ ok: true, sessionId: 'topic' }));
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.push).not.toHaveBeenCalled();
  expect(h.upsert).not.toHaveBeenCalled();
  expect(result!.busy).toBe(false);
});

it('preserves ordinary chat on old hosts and does not create topics while offline', async () => {
  h.supported = false;
  await render(); expect(result).toBeUndefined();
  h.supported = true; h.online = false;
  await render();
  await act(async () => result!.open(message));
  expect(h.invoke).not.toHaveBeenCalled();
});

it('lists the topics it already knows while the companion profile loads, without fetching or opening anything', async () => {
  h.profileLoading = true;
  await render();
  expect([...result!.threads.keys()]).toEqual(['root']);
  expect(result!.busy).toBe(true);
  expect(queryValues.options.get('local-db:bots:dm-thread:list'))
    .toMatchObject({ enabled: true, active: false, persist: { key: 'dm-topics:main:bot' } });
  await act(async () => result!.open(message));
  expect(h.invoke).not.toHaveBeenCalled();
  h.profileLoading = false; h.supported = false;
  await render();
  expect(result).toBeUndefined();
});

it('waits for this connection to confirm a remembered topic before opening it, and still starts new topics', async () => {
  h.listSettled = 0;
  h.invoke.mockResolvedValue({ ok: false });
  await render();
  await act(async () => result!.open(message));
  h.listSettled = 1; h.listError = true;
  await render();
  await act(async () => result!.open(message));
  expect(h.invoke).not.toHaveBeenCalled();
  await act(async () => result!.open({ ...message, source: { ...message.source, clientId: 'other' } }));
  expect(h.invoke).toHaveBeenCalledTimes(1);
  h.listSettled = 2; h.listError = false;
  await render();
  await act(async () => result!.open(message));
  expect(h.invoke).toHaveBeenCalledTimes(2);
});

it('shows a retryable error without navigating when the host rejects the root', async () => {
  h.invoke.mockResolvedValue({ ok: false, errorCode: 'ROOT_UNAVAILABLE' });
  await render();
  await act(async () => result!.open(message));
  expect(h.alert).toHaveBeenCalledWith('groupChat.thread.title', 'groupChat.thread.openFailed');
  expect(h.push).not.toHaveBeenCalled();
  expect(result!.busy).toBe(false);
});

it('keeps its identity through short readiness blips and still refuses to open while unready', async () => {
  vi.useFakeTimers();
  try {
    await render();
    const before = result;
    h.ready = false;
    await render();
    expect(result).toBe(before);
    await act(async () => result!.open(message));
    expect(h.invoke).not.toHaveBeenCalled();
    h.ready = true;
    await render();
    await act(async () => { vi.advanceTimersByTime(2_000); });
    expect(result).toBe(before);
    h.ready = false;
    await render();
    await act(async () => { vi.advanceTimersByTime(1_500); });
    expect(result!.busy).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('loads the root message of an old thread from its creating computer', async () => {
  const container = document.createElement('div');
  act(() => root.unmount());
  root = createRoot(container);
  queryValues.rootMessages = [{
    id: 'msg-1',
    clientId: 'root-1',
    role: 'assistant',
    content: 'Original root answer',
    createdAt: 1_000,
  }];
  await act(async () => root.render(createElement(CompanionThreadRoot, {
    deviceId: 'old-mac',
    rootSessionId: 'old-main',
    rootClientId: 'root-1',
    companionName: 'Design Bot',
    enabled: true,
  })));
  expect(queryValues.calls).toContainEqual({
    device: 'old-mac',
    channel: 'local-db:messages:around-client-id',
    args: ['old-main', 'root-1', { radius: 0 }],
  });
  expect(container.textContent).toContain('Design Bot');
  expect(container.textContent).toContain('Original root answer');
});

it('clears busy when an ensure call settles while AppState is inactive', async () => {
  const { AppState } = await import('react-native');
  let resolveEnsure!: (value: { ok: boolean; sessionId: string }) => void;
  h.invoke.mockImplementationOnce(
    () => new Promise<{ ok: boolean; sessionId: string }>((resolve) => {
      resolveEnsure = resolve;
    }),
  );
  await render();
  await act(async () => {
    result!.open(message);
  });
  expect(result!.busy).toBe(true);

  const previousState = AppState.currentState;
  Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'inactive' });
  try {
    await act(async () => {
      resolveEnsure({ ok: true, sessionId: 'thread-inactive' });
      await Promise.resolve();
    });
    expect(result!.busy).toBe(false);
    expect(h.push).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(AppState, 'currentState', { configurable: true, value: previousState });
  }
});
