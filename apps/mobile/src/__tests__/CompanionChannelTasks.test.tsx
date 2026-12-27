// @vitest-environment jsdom
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { createInstance } from 'i18next';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import devices from '@/i18n/locales/en/devices.json';
import { CompanionChannelTasks } from '@/session/CompanionChannelTasks';
const h = vi.hoisted(() => ({
  requests: [] as any[],
  supported: true,
  fail: false,
  rejectCaps: null as unknown,
  connections: [
    { id: 'connection', botId: 'bot', channel: 'telegram' },
    { id: 'other', botId: 'other-bot', channel: 'discord' },
  ] as any[],
  lanes: [{ sessionId: 'original-lane', name: 'Release group', chatId: 'group', kind: 'group' }] as any[],
  lanesByConnection: null as Record<string, { lanes: any[]; archivedSessionIds?: string[] }> | null,
  homeSessions: [] as any[],
}));
const invoke = vi.fn(async (device: string, channel: string, args: any[]) => {
  const request = args[0];
  h.requests.push({ device, channel, request });
  const op = request.input.op;
  if (op === 'caps' && h.rejectCaps) throw h.rejectCaps;
  const connId = request.input.args?.id as string | undefined;
  const laneResult = connId && h.lanesByConnection?.[connId]
    ? { connectionId: connId, ...h.lanesByConnection[connId] }
    : { ...(connId ? { connectionId: connId } : {}), lanes: h.lanes };
  const value = op === 'caps' ? { ops: h.supported ? ['channels.im.list', 'channels.im.listLanes'] : [] }
    : op === 'channels.im.list' ? { connections: h.connections }
      : laneResult;
  return { result: { ok: !h.fail, value } };
});
const link = { invoke, status: 'online', connectionEpoch: 1, getPresenceAvailability: () => true };
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => link, subscribeRemoteBotChanges: () => () => {} }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('@/session/remoteSessionStore', () => ({ useRemoteHomeSessions: () => h.homeSessions }));
vi.mock('expo-router', () => ({ useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]) }));
vi.mock('react-native', () => ({ View: ({ children }: any) => createElement('div', {}, children), StyleSheet: { create: (s: unknown) => s },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock('@/components/AppText', () => ({ Text: 'span' }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: ({ action }: any) => createElement('button', { disabled: action.disabled, onClick: action.onPress }, action.label) }));
const i18n = createInstance();
beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { translation: { devices } } }, interpolation: { escapeValue: false } });
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: i18n.t }) }));
vi.mock('@/theme', async () => { const tokens = await import('@/theme/tokens'); return { ...tokens, useThemedStyles: (make: any) => make(tokens.lightColors) }; });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const host = document.createElement('div');
let root = createRoot(host);
const open = vi.fn();
const deviceName = 'Design & QA';
const upgradeHint = devices.companionProfile.hostUpgrade.replace('{{deviceName}}', deviceName);
const render = (online = true) => act(async () => root.render(<CompanionChannelTasks deviceId="studio" deviceName={deviceName} botId="bot" online={online} onOpenTask={open} />));
afterEach(() => {
  act(() => root.unmount());
  root = createRoot(host);
  h.requests = [];
  h.supported = true;
  h.fail = false;
  h.rejectCaps = null;
  h.connections = [
    { id: 'connection', botId: 'bot', channel: 'telegram' },
    { id: 'other', botId: 'other-bot', channel: 'discord' },
  ];
  h.lanes = [{ sessionId: 'original-lane', name: 'Release group', chatId: 'group', kind: 'group' }];
  h.lanesByConnection = null;
  h.homeSessions = [];
  vi.clearAllMocks();
});
it('opens the exact channel task and only reads the selected connection on its computer', async () => {
  await render();
  expect(host.querySelectorAll('button')).toHaveLength(1);
  expect(h.requests.some(row => row.request.input.op === 'channels.im.listLanes')).toBe(false);
  await act(async () => host.querySelector('button')!.click());
  expect(h.requests.at(-1)).toMatchObject({ device: 'studio', channel: 'maker:remote-resources:invoke', request: {
    resourceRef: { id: 'bot' }, input: { v: 1, op: 'channels.im.listLanes', args: { id: 'connection' } },
  } });
  await act(async () => host.querySelectorAll('button')[1]!.click());
  expect(open).toHaveBeenCalledWith('original-lane');
  expect(h.requests.every(row => ['caps', 'channels.im.list', 'channels.im.listLanes'].includes(row.request.input.op))).toBe(true);
});
it('explains offline, unsupported hosts and logical failures instead of an empty picker', async () => {
  await render(false); expect(host.textContent).toContain(devices.resources.hostOffline);
  expect(h.requests).toHaveLength(0);
  h.supported = false; await render(); expect(host.textContent).toContain(upgradeHint);
  h.fail = true; await act(async () => root.unmount()); root = createRoot(host); await render(); expect(host.textContent).toContain(devices.companionProfile.readFailed);
  const attempts = h.requests.length;
  await act(async () => host.querySelector('button')!.click()); expect(h.requests.length).toBeGreaterThan(attempts);
});

it.each([
  Object.assign(new Error("Unknown buddy action"), { code: 'UNSUPPORTED_CAPABILITY' }),
  new Error('[UNSUPPORTED_CAPABILITY] Unknown teammate action'),
  Object.assign(new Error('Channel unavailable'), { code: 'CHANNEL_NOT_ALLOWED' }),
])('shows the upgrade hint when the host rejects the settings capability (%s)', async error => {
  h.rejectCaps = error;
  await render();
  expect(host.textContent).toContain(upgradeHint);
  expect(host.textContent).toContain(deviceName);
  expect(host.textContent).not.toContain(devices.companionProfile.readFailed);
  expect(host.querySelector('button')).toBeNull();
  expect(h.requests.map(row => row.request.input.op)).toEqual(['caps']);
});
it('keeps a transient rejected read retryable and recovers after retry', async () => {
  h.rejectCaps = Object.assign(new Error('Host timeout'), { code: 'INVOKE_TIMEOUT' });
  await render();
  expect(host.textContent).toContain(devices.companionProfile.readFailed);
  expect(host.textContent).not.toContain(upgradeHint);
  h.rejectCaps = null;
  await act(async () => host.querySelector('button')!.click());
  expect(host.textContent).not.toContain(devices.companionProfile.readFailed);
  expect(host.querySelectorAll('button')).toHaveLength(1);
});

it('shows official Feishu channel sessions when no self-hosted connection exists and opens on tap', async () => {
  h.connections = [];
  h.homeSessions = [
    {
      id: 'official-feishu-1',
      title: 'Feishu · Enterprise QA Group',
      status: 'active',
      source: 'bot',
      deviceLinkDeviceId: 'studio',
      updatedAt: '2026-12-27T08:00:00Z',
      companion: { id: 'bot', role: 'channel', channel: 'feishu' },
    },
  ];
  await render();
  expect(host.textContent).not.toContain(devices.companionProfile.channelsEmpty);
  expect(host.querySelectorAll('button')).toHaveLength(1);
  expect(host.querySelector('button')!.textContent).toBe('Feishu');
  await act(async () => host.querySelector('button')!.click());
  expect(host.querySelectorAll('button')).toHaveLength(2);
  await act(async () => host.querySelectorAll('button')[1]!.click());
  expect(open).toHaveBeenCalledWith('official-feishu-1');
});

it('keeps multi-connection lanes scoped per connection, preserves archived lanes, and renders official sessions once', async () => {
  h.connections = [
    { id: 'conn-a', botId: 'bot', channel: 'feishu', identity: { username: 'bot_a' } },
    { id: 'conn-b', botId: 'bot', channel: 'feishu', identity: { username: 'bot_b' } },
  ];
  h.lanesByConnection = {
    'conn-a': {
      lanes: [{ sessionId: 'lane-a', name: 'Group A', chatId: 'oc_a', kind: 'group' }],
      archivedSessionIds: ['archived-a'],
    },
    'conn-b': {
      lanes: [{ sessionId: 'lane-b', name: 'Group B', chatId: 'oc_b', kind: 'group' }],
    },
  };
  h.homeSessions = [
    {
      id: 'lane-a',
      title: 'Group A',
      status: 'active',
      source: 'bot',
      deviceLinkDeviceId: 'studio',
      updatedAt: '2026-12-27T06:00:00Z',
      companion: { id: 'bot', role: 'channel', channel: 'feishu' },
    },
    {
      id: 'archived-a',
      title: 'Archived Group A',
      status: 'active',
      source: 'bot',
      deviceLinkDeviceId: 'studio',
      updatedAt: '2026-12-27T06:30:00Z',
      companion: { id: 'bot', role: 'channel', channel: 'feishu' },
    },
    {
      id: 'lane-b',
      title: 'Group B',
      status: 'active',
      source: 'bot',
      deviceLinkDeviceId: 'studio',
      updatedAt: '2026-12-27T07:00:00Z',
      companion: { id: 'bot', role: 'channel', channel: 'feishu' },
    },
    {
      id: 'official-lane',
      title: 'Official QA Group',
      status: 'active',
      source: 'bot',
      deviceLinkDeviceId: 'studio',
      updatedAt: '2026-12-27T08:00:00Z',
      companion: { id: 'bot', role: 'channel', channel: 'feishu' },
    },
  ];
  await render();
  expect([...host.querySelectorAll('button')].map(button => button.textContent)).toEqual([
    'Feishu · bot_a',
    'Feishu · bot_b',
  ]);
  await act(async () => host.querySelectorAll('button')[0]!.click());
  expect([...host.querySelectorAll('button')].map(button => button.textContent)).toEqual([
    'Feishu · bot_a',
    'Group A',
    'Feishu · bot_b',
  ]);
  await act(async () => host.querySelectorAll('button')[2]!.click());
  expect([...host.querySelectorAll('button')].map(button => button.textContent)).toEqual([
    'Feishu · bot_a',
    'Feishu · bot_b',
    'Group B',
    'Feishu',
  ]);
  await act(async () => host.querySelectorAll('button')[3]!.click());
  expect([...host.querySelectorAll('button')].map(button => button.textContent)).toEqual([
    'Feishu · bot_a',
    'Feishu · bot_b',
    'Feishu',
    'Official QA Group',
  ]);
  await act(async () => host.querySelectorAll('button')[3]!.click());
  expect(open).toHaveBeenCalledWith('official-lane');
});

it('settles an initial failed lane read so independent official sessions still appear', async () => {
  h.connections = [{ id: 'conn-fail', botId: 'bot', channel: 'feishu', identity: { username: 'bot_fail' } }];
  h.homeSessions = [
    {
      id: 'official-lane',
      title: 'Official QA Group',
      status: 'active',
      source: 'bot',
      deviceLinkDeviceId: 'studio',
      updatedAt: '2026-12-27T08:00:00Z',
      companion: { id: 'bot', role: 'channel', channel: 'feishu' },
    },
  ];
  invoke.mockImplementationOnce(async () => ({ result: { ok: true, value: { ops: ['channels.im.list', 'channels.im.listLanes'] } } }));
  invoke.mockImplementationOnce(async () => ({ result: { ok: true, value: { connections: h.connections } } }));
  invoke.mockImplementationOnce(async () => ({ result: { ok: false, value: { lanes: [] } } }));
  await render();
  expect([...host.querySelectorAll('button')].map(button => button.textContent)).toEqual(['Feishu · bot_fail']);
  await act(async () => host.querySelectorAll('button')[0]!.click());
  expect(host.textContent).toContain(devices.companionProfile.readFailed);
  expect([...host.querySelectorAll('button')].map(button => button.textContent)).toEqual([
    'Feishu · bot_fail',
    devices.resources.retry,
    'Feishu',
  ]);
  await act(async () => host.querySelectorAll('button')[2]!.click());
  expect([...host.querySelectorAll('button')].map(button => button.textContent)).toEqual([
    'Feishu · bot_fail',
    'Feishu',
    'Official QA Group',
  ]);
});
