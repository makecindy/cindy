// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  invoke: vi.fn(), push: vi.fn(), upsert: vi.fn(), alert: vi.fn(),
  supported: true, online: true, focused: true, generation: 1, ready: true,
}));
vi.mock('react-native', () => ({ Alert: { alert: h.alert }, AppState: { currentState: 'active' }, StyleSheet: { create: (v: unknown) => v }, View: 'div' }));
vi.mock('expo-router', () => ({ useIsFocused: () => h.focused, useRouter: () => ({ push: h.push }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: h.generation }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: h.invoke, connectionEpoch: 1 }) }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: { upsertDeviceSession: h.upsert } }));
// Like production (reuseJsonSnapshot), an unchanged read keeps its value identity.
const queryValues = vi.hoisted(() => ({
  profiles: new Map<boolean, unknown>(),
  topics: [{ sessionId: 'topic', rootClientId: 'root', replyCount: 2, lastReplyAt: 1000 }],
}));
vi.mock('@/session/useRemoteCompanionQuery', () => ({ useRemoteCompanionQuery: (_device: string, channel: string) => {
  if (channel !== 'local-db:bots:get') return { value: queryValues.topics, online: h.online };
  if (!queryValues.profiles.has(h.supported)) queryValues.profiles.set(h.supported, { dmThreadsSupported: h.supported, canonicalSessionId: 'main' });
  return { value: queryValues.profiles.get(h.supported), online: h.online };
} }));
vi.mock('@/components/AppText', () => ({ Text: 'span' }));
vi.mock('@/session/BotGroupMessageText', () => ({ BotGroupMarkdownText: () => null }));
vi.mock('@/session/ChatThreadSummary', () => ({ ChatThreadSummary: () => null }));
vi.mock('@/theme', () => ({ fontWeight: {}, lineHeight: {}, spacing: {}, typeScale: {}, useThemedStyles: () => ({}) }));
import { useCompanionThreads } from '@/session/CompanionThreads';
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
  vi.clearAllMocks(); h.supported = true; h.online = true; h.focused = true; h.generation = 1; h.ready = true;
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));

// New mobile topic flow (unit): existing quotation tests did not verify hidden
// Session routing, duplicate opens or stale device/account results.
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

it('shows a retryable error without navigating when the host rejects the root', async () => {
  h.invoke.mockResolvedValue({ ok: false, errorCode: 'ROOT_UNAVAILABLE' });
  await render();
  await act(async () => result!.open(message));
  expect(h.alert).toHaveBeenCalledWith('groupChat.thread.title', 'groupChat.thread.openFailed');
  expect(h.push).not.toHaveBeenCalled();
  expect(result!.busy).toBe(false);
});

// Android row-storm regression (2026-12 emulator: the task page's background syncs flipped
// controlsReady ~15x per teammate turn; each new object re-rendered every visible message row
// through LegendList extraData). A short blip keeps the object while open() still refuses;
// a sustained one shows the action as unavailable. Tier: unit/jsdom, fake timers.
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
