// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, RELAY_AUTH_CHANNEL, type DeviceLinkFrameAuth, type Envelope, type LinkAcceptPayload } from '@cindy/device-link';

const net = vi.hoisted(() => ({
  dials: [] as Array<(connected: boolean) => void>,
  session: null as null | { closedReason: null; open: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> },
  handlers: null as null | ((peer: string) => unknown),
  ownerCurrent: (): boolean => true,
  encryptedPrimary: false,
}));
vi.mock('../device-link/agentNetRuntime', async original => {
  const actual = await original<typeof import('../device-link/agentNetRuntime')>();
  return {
    ...actual,
    useMobileAgentNetSessions: (config: { handlers(peer: string): unknown } | null) => { net.handlers = config ? peer => config.handlers(peer) : null; },
    mobileAgentNetPeerState: () => 'online',
    mobileAgentNetSession: () => net.ownerCurrent() ? net.session : null,
    isMobileAgentNetActive: () => net.encryptedPrimary,
    openMobileAgentNetSocket: async () => wire.open('encrypted'),
    mobileAgentNetShouldProbeLegacyPeer: () => net.encryptedPrimary,
    connectMobileAgentNetSessionPeer: () => new Promise<boolean>(resolve => { net.dials.push(resolve); }),
  };
});
const selfHosted = vi.hoisted(() => ({ auth: null as DeviceLinkFrameAuth | null }));
vi.mock('../device-link/selfHostedRelayFrameAuth', () => ({ currentSelfHostedRelayFrameAuth: () => selfHosted.auth }));
vi.mock('../device-link/unresponsiveDevicesStore', async original => {
  const actual = await original<typeof import('../device-link/unresponsiveDevicesStore')>();
  return { ...actual, settleDeviceSend: vi.fn(actual.settleDeviceSend) };
});
vi.mock('../../modules/cindy-agent-net/src', () => ({ agentNetNative: null }));
vi.mock('../device-link/DirectLinkTransport', () => ({ DirectLinkTransport: () => null }));
vi.mock('../device-link/agentNetDefaultJoin', () => ({ joinMobileAgentNetByDefault: vi.fn(async () => undefined) }));
vi.mock('@/notifications/nativeNotifications', () => ({ default: {} }));
vi.mock('@/notifications/nativePushEnvironment', () => ({ readIosPushEnvironment: async () => undefined }));
vi.mock('@/notifications/backgroundWork', () => ({
  beginExpiringBackgroundWork: async () => ({ granted: false, budgetMs: 0, end: () => {} }),
  supportsExpiringBackgroundWork: () => false,
}));
const auth = vi.hoisted(() => ({
  isAuthenticated: true, deviceId: undefined as string | undefined, accountGeneration: 1, user: { id: 'test-account' },
  getAccessToken: vi.fn(async () => 'test-token'), apiFetch: vi.fn(async () => ({ devices: [] })),
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('react-i18next', async original => ({
  ...await original<typeof import('react-i18next')>(), useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
const app = vi.hoisted(() => ({ state: 'active', change: (_next: string) => {} }));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: {
    get currentState() { return app.state; },
    addEventListener: (_event: string, listener: typeof app.change) => { app.change = listener; return { remove() {} }; },
  },
}));
vi.mock('expo-network', () => ({
  getNetworkStateAsync: async () => { throw new Error('native lookup unavailable'); }, addNetworkStateListener: () => ({ remove() {} }),
}));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => null), setItemAsync: vi.fn(async () => {}), deleteItemAsync: vi.fn(async () => {}),
}));
vi.mock('expo-updates', () => ({ updateId: null, runtimeVersion: null, isEmbeddedLaunch: true }));
vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(size) }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}), removeItem: vi.fn(async () => {}),
  getAllKeys: vi.fn(async () => []), multiRemove: vi.fn(async () => {}),
} }));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: vi.fn() }));
vi.mock('@/debug/visualMock', () => ({ prepareVisualMockDeviceLinkContext: vi.fn() }));
type WireFrame = Envelope & { via: string };
const wire = vi.hoisted(() => {
  const state = {
    sockets: [] as Array<{ via: string; closed: boolean; push(env: object): void }>,
    sent: [] as WireFrame[],
    answer: (_env: WireFrame): object | null => null,
    open(via: string) {
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
      const emit = (event: string, ...args: unknown[]) => { for (const listener of listeners.get(event) ?? []) listener(...args); };
      const socket = {
        via, closed: false,
        push: (env: object) => emit('message', { toString: () => JSON.stringify(env) }),
        on: (event: string, listener: (...args: unknown[]) => void) => { listeners.set(event, [...listeners.get(event) ?? [], listener]); },
        send: (raw: string) => {
          const env = { ...JSON.parse(raw) as Envelope, via };
          state.sent.push(env);
          const reply = env.kind === 'hello'
            ? { v: 1, kind: 'hello-ack', payload: { serverProtocolVersion: 1, deviceId: 'mobile', userId: 'u1' } }
            : env.kind === 'link-open' ? state.answer(env) : null;
          if (reply) queueMicrotask(() => socket.push(reply));
        },
        close: () => { socket.closed = true; },
        terminate: () => { socket.closed = true; },
      };
      state.sockets.push(socket);
      setTimeout(() => emit('open'), 0);
      return socket;
    },
  };
  return state;
});
vi.mock('@/device-link/rnWebSocket', () => ({ createRnWebSocket: () => wire.open('relay') }));

import { getMobileAuthOwner, isMobileAuthOwnerCurrent, setMobileAuthOwner } from '../auth/authOwnerGeneration';
import { setMobileAgentNetPreferences, waitForMobileAgentNetPreferences } from '../device-link/agentNetPreferences';
import { DeviceLinkProvider, useDeviceLink, type DeviceLinkContextValue } from '../device-link/DeviceLinkContext';
import { revokedDevicesStore } from '../device-link/revokedDevicesStore';
import { resetDeviceResponsivenessTracking, settleDeviceSend } from '../device-link/unresponsiveDevicesStore';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const accept: LinkAcceptPayload = { appVersion: 'test', allowlistHash: 'test' };
function acceptFor(env: Envelope, extra: object = {}) {
  return { v: 1, kind: 'link-accept', id: env.id, src: env.dst, dst: 'mobile',
    payload: { ...accept, capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT], transportStreamId: 'host-stream', transportBaseSeq: 1, ...extra } };
}
let root: Root;
let context: DeviceLinkContextValue;
function Probe() { context = useDeviceLink(); return null; }
const render = () => root.render(createElement(DeviceLinkProvider, null, createElement(Probe)));
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const opens = (peer = 'host') => new Set(wire.sent.filter(env => env.kind === 'link-open' && env.dst === peer).map(env => env.id)).size;
const sessionOpens = () => net.session?.open.mock.calls.length ?? 0;
const relay = () => wire.sockets.filter(socket => socket.via === 'relay').at(-1)!;
const presence = (online: boolean, remoteControlEnabled = true) => relay().push({ v: 1, kind: 'presence-changed', payload: {
  deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test', online, remoteControlEnabled, busy: false, lastSeenAt: 1 } });
const background = () => { app.state = 'background'; app.change('background'); };
const foreground = () => { app.state = 'active'; app.change('active'); };
async function start(request: () => Promise<unknown> = () => context.openLink('host')) {
  let settled: { value?: unknown; error?: { code?: string } } | undefined;
  await act(async () => { void request().then(value => { settled = { value }; }, error => { settled = { error }; }); });
  await settle();
  return { result: () => settled };
}
async function openWhileDialing(request?: () => Promise<unknown>) {
  const open = await start(request);
  expect(net.dials.length).toBeGreaterThan(0);
  return open;
}
async function finishDial(route: 'relay' | 'session') {
  await act(async () => {
    if (route === 'session') {
      net.session = { closedReason: null, open: vi.fn(async () => accept), request: vi.fn(async () => ({ ok: true, result: { ok: true, result: null } })), close: vi.fn() };
      net.handlers?.('host');
    }
    for (const resolve of net.dials.splice(0)) resolve(route === 'session');
    await vi.advanceTimersByTimeAsync(10);
  });
}

async function mount() {
  root = createRoot(document.createElement('div'));
  await act(async () => render());
  for (let i = 0; i < 20 && context.status !== 'online'; i++) await act(async () => { await vi.advanceTimersByTimeAsync(5); });
  expect(context.status).toBe('online');
}
const revoke = () => relay().push({ v: 1, kind: 'link-close', src: 'host', dst: 'mobile', payload: { reason: 'revoked' } });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  await waitForMobileAgentNetPreferences();
  await setMobileAgentNetPreferences({ enabled: true });
  setMobileAuthOwner('owner-a');
  const owner = getMobileAuthOwner();
  net.ownerCurrent = () => isMobileAuthOwnerCurrent(owner);
  auth.accountGeneration = 1;
  auth.deviceId = undefined;
  app.state = 'active';
  wire.sockets.length = 0; wire.sent.length = 0; wire.answer = env => acceptFor(env);
  net.dials.length = 0; net.session = null; net.encryptedPrimary = false;
  selfHosted.auth = null;
});
afterEach(async () => {
  await act(async () => root.unmount());
  revokedDevicesStore.clearAll();
  resetDeviceResponsivenessTracking();
  await setMobileAgentNetPreferences({ enabled: false });
  vi.useRealTimers();
});

describe('opening a control link while the computer is still being dialed', () => {
  beforeEach(mount);

  it.each(['relay', 'session'] as const)('opens once over the %s when nothing changed', async route => {
    const open = await openWhileDialing();
    expect(opens()).toBe(0);
    await finishDial(route);
    expect(open.result()).toMatchObject({ value: { appVersion: 'test' } });
    expect([opens(), sessionOpens()]).toEqual(route === 'relay' ? [1, 0] : [0, 1]);
  });

  describe.each(['relay', 'session'] as const)('over the %s', route => {
    it.each([
      ['the user closes the link', () => { context.closeLink('host'); }],
      ['the computer revokes access', revoke],
      ['the app moves to the background', background],
      ['the account changes', () => { setMobileAuthOwner('owner-b'); }],
      ['the account changes and the client is replaced', () => {
        setMobileAuthOwner('owner-b'); auth.accountGeneration += 1; render();
      }],
    ] as const)('does not open after %s', async (_name, change) => {
      const open = await openWhileDialing();
      await act(async () => { change(); await vi.advanceTimersByTimeAsync(0); });
      await finishDial(route);
      expect([opens(), sessionOpens()]).toEqual([0, 0]);
      expect(open.result()?.error).toBeDefined();
    });
  });

  it('keeps the shared connection and other computers working after one request is refused', async () => {
    const open = await openWhileDialing();
    const other = await openWhileDialing(() => context.openLink('other'));
    await act(async () => { context.closeLink('host'); });
    await finishDial('relay');
    expect(open.result()).toMatchObject({ error: { code: 'LINK_NOT_OPEN' } });
    expect(other.result()).toMatchObject({ value: { appVersion: 'test' } });
    expect([opens('host'), opens('other')]).toEqual([0, 1]);
    expect(wire.sockets).toHaveLength(1);
    expect(relay().closed).toBe(false);
    const again = await openWhileDialing();
    await finishDial('relay');
    expect(again.result()).toMatchObject({ value: { appVersion: 'test' } });
    expect(opens('host')).toBe(1);
  });

  it('opens when the app is back in the foreground before the wait ends', async () => {
    const open = await openWhileDialing();
    await act(async () => { background(); await vi.advanceTimersByTimeAsync(100); foreground(); await vi.advanceTimersByTimeAsync(0); });
    await finishDial('relay');
    expect(open.result()).toMatchObject({ value: { appVersion: 'test' } });
    expect(opens()).toBe(1);
  });

  it('opens in the background while the caller holds the connection', async () => {
    const release = context.holdBackgroundConnection!();
    try {
      const open = await openWhileDialing();
      await act(async () => { background(); await vi.advanceTimersByTimeAsync(0); });
      await finishDial('relay');
      expect(open.result()).toMatchObject({ value: { appVersion: 'test' } });
    } finally { release(); }
  });

  it('opens for a request made in the background even when it joins one made in the foreground', async () => {
    const first = await openWhileDialing();
    await act(async () => { background(); await vi.advanceTimersByTimeAsync(0); });
    const second = await openWhileDialing();
    await finishDial('relay');
    expect(first.result()).toMatchObject({ value: { appVersion: 'test' } });
    expect(second.result()).toMatchObject({ value: { appVersion: 'test' } });
    expect(opens()).toBe(1);
  });

  it('reopens the link in the background for a message that still waits for it', async () => {
    const open = await openWhileDialing();
    await finishDial('relay');
    expect(open.result()).toMatchObject({ value: { appVersion: 'test' } });
    await act(async () => { relay().push({ v: 1, kind: 'link-close', src: 'host', dst: 'mobile', payload: { reason: 'transport-timeout' } }); });
    await openWhileDialing(() => context.invoke('host', 'maker:send', ['session', 'message']));
    expect(opens()).toBe(1);
    await act(async () => { background(); await vi.advanceTimersByTimeAsync(0); });
    await finishDial('relay');
    expect(opens()).toBe(2);
  });

  it('lets the user ask again for a computer that had revoked access', async () => {
    await act(async () => { revoke(); });
    expect(revokedDevicesStore.has('host')).toBe(true);
    const open = await openWhileDialing();
    await finishDial('relay');
    expect(open.result()).toMatchObject({ value: { appVersion: 'test' } });
    expect(revokedDevicesStore.has('host')).toBe(false);
  });

  it('keeps a sent handshake alive while the computer drops and comes back', async () => {
    wire.answer = () => null;
    const open = await openWhileDialing();
    await finishDial('relay');
    expect(opens()).toBe(1);
    await act(async () => { presence(true); presence(false); await vi.advanceTimersByTimeAsync(500); });
    wire.answer = env => acceptFor(env);
    await act(async () => { presence(true); await vi.advanceTimersByTimeAsync(10); });
    expect(open.result()).toMatchObject({ value: { appVersion: 'test' } });
    expect(opens()).toBe(1);
  });

  it('accepts the answer to a handshake that was sent before the app moved to the background', async () => {
    wire.answer = () => null;
    const open = await openWhileDialing();
    await finishDial('relay');
    await act(async () => {
      background();
      relay().push(acceptFor(wire.sent.find(env => env.kind === 'link-open')!));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(open.result()).toMatchObject({ value: { appVersion: 'test' } });
  });

  it('still shares one handshake when the in-flight request is replaced', async () => {
    wire.answer = () => null;
    const first = await openWhileDialing();
    await finishDial('relay');
    await act(async () => { presence(true); presence(false); presence(true); await vi.advanceTimersByTimeAsync(0); });
    const second = await start();
    await finishDial('relay');
    expect(opens()).toBe(1);
    await act(async () => {
      relay().push(acceptFor(wire.sent.find(env => env.kind === 'link-open')!));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(first.result()).toMatchObject({ value: { appVersion: 'test' } });
    expect(second.result()).toMatchObject({ value: { appVersion: 'test' } });
  });

  it.each([
    ['openLink', () => context.openLink('host')],
    ['reopenLink', () => context.reopenLink('host')],
    ['a history read', () => context.invoke('host', 'local-db:messages:view')],
  ] as const)('does not let %s outlive a revocation that ends the wait for a returning computer', async (_name, request) => {
    await act(async () => { presence(true); presence(false); await vi.advanceTimersByTimeAsync(0); });
    const open = await start(request);
    expect(open.result()).toBeUndefined();
    await act(async () => { revoke(); presence(true); await vi.advanceTimersByTimeAsync(0); });
    await finishDial('relay');
    expect(open.result()?.error).toBeDefined();
    expect(opens()).toBe(0);
  });

  it('does not count a handshake refused on the phone as an answer from the computer', async () => {
    const open = await openWhileDialing();
    await act(async () => { presence(true, false); await vi.advanceTimersByTimeAsync(0); });
    vi.mocked(settleDeviceSend).mockClear();
    await finishDial('relay');
    expect(open.result()).toMatchObject({ error: { code: 'REMOTE_DISABLED' } });
    expect(opens()).toBe(0);
    expect(vi.mocked(settleDeviceSend).mock.calls.map(([device, , outcome]) => [device, outcome])).toEqual([['host', 'inconclusive']]);
  });
});

describe('opening a control link while a self-hosted relay still checks the computer', () => {
  let proof: 'ready' | 'needed';
  beforeEach(async () => {
    proof = 'needed';
    const session = {};
    selfHosted.auth = { sign: () => ({ signature: 'unit' }), verify: () => true, peerChallenge: { session, state: () => proof } };
    await mount();
  });
  const prove = () => act(async () => {
    proof = 'ready';
    relay().push({ v: 1, kind: 'push', id: 'proof', src: 'host', dst: 'mobile', payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } } });
    await vi.advanceTimersByTimeAsync(10);
  });
  async function openWhileUnproven() {
    const open = await openWhileDialing();
    await finishDial('relay');
    expect(wire.sent.some(env => (env.payload as { channel?: string }).channel === RELAY_AUTH_CHANNEL)).toBe(true);
    expect([opens(), open.result()]).toEqual([0, undefined]);
    vi.mocked(settleDeviceSend).mockClear();
    return open;
  }

  it.each([
    ['nothing changed', () => {}, true],
    ['the app moved to the background', background, false],
    ['the app moved to the background and came back', async () => {
      background(); await vi.advanceTimersByTimeAsync(1_000); foreground();
    }, true],
  ] as const)('decides when the check ends after %s', async (_name, change, sends) => {
    const open = await openWhileUnproven();
    await act(async () => { await change(); await vi.advanceTimersByTimeAsync(0); });
    await prove();
    expect(opens()).toBe(sends ? 1 : 0);
    expect(open.result()).toMatchObject(sends ? { value: { appVersion: 'test' } } : { error: { code: 'NOT_CONNECTED' } });
    expect(vi.mocked(settleDeviceSend).mock.calls.map(([device, , outcome]) => [device, outcome])).toEqual([['host', 'inconclusive']]);
  });

  it('does not write after the account changes', async () => {
    const open = await openWhileUnproven();
    await act(async () => { setMobileAuthOwner('owner-b'); });
    await prove();
    await act(async () => { auth.accountGeneration += 1; render(); await vi.advanceTimersByTimeAsync(10); });
    expect(opens()).toBe(0);
    expect(open.result()?.error).toBeDefined();
  });

  it('keeps resending and accepts the answer when the app moves to the background after the first write', async () => {
    wire.answer = () => null;
    const open = await openWhileUnproven();
    await prove();
    const writes = () => wire.sent.filter(env => env.kind === 'link-open');
    expect(writes()).toHaveLength(1);
    await act(async () => { background(); presence(true); presence(false); await vi.advanceTimersByTimeAsync(500); });
    await act(async () => { presence(true); await vi.advanceTimersByTimeAsync(10); });
    expect(writes().length).toBeGreaterThan(1);
    expect(opens()).toBe(1);
    await act(async () => { relay().push(acceptFor(writes()[0]!)); await vi.advanceTimersByTimeAsync(0); });
    expect(open.result()).toMatchObject({ value: { appVersion: 'test' } });
  });
});

it.each([false, true])('checks again before moving a compatible link to the encrypted connection (closed=%s)', async closed => {
  net.encryptedPrimary = true;
  auth.deviceId = 'mobile';
  await mount();
  for (let i = 0; i < 20 && wire.sent.filter(env => env.kind === 'hello').length < 2; i++) await act(async () => { await vi.advanceTimersByTimeAsync(5); });
  wire.answer = env => acceptFor(env, env.via === 'relay' ? { transportAttestation: { enabled: true } } : {});
  const open = await openWhileDialing();
  await finishDial('relay');
  const via = () => wire.sent.filter(env => env.kind === 'link-open').map(env => env.via);
  expect(via()).toEqual(['relay']);
  if (closed) await act(async () => { context.closeLink('host'); });
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(via()).toEqual(closed ? ['relay'] : ['relay', 'encrypted']);
  expect(open.result()).toMatchObject(closed ? { error: { code: 'LINK_NOT_OPEN' } } : { value: { appVersion: 'test' } });
});

it.each([false, true])('checks again when the encrypted session becomes ready during that move (closed=%s)', async closed => {
  net.encryptedPrimary = true;
  auth.deviceId = 'mobile';
  await mount();
  for (let i = 0; i < 20 && wire.sent.filter(env => env.kind === 'hello').length < 2; i++) await act(async () => { await vi.advanceTimersByTimeAsync(5); });
  wire.answer = env => acceptFor(env, env.via === 'relay' ? { transportAttestation: { enabled: true } } : {});
  const open = await openWhileDialing();
  await finishDial('relay');
  expect([opens(), sessionOpens(), open.result()]).toEqual([1, 0, undefined]);
  if (closed) await act(async () => { context.closeLink('host'); });
  await finishDial('session');
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect([opens(), sessionOpens()]).toEqual(closed ? [1, 0] : [1, 1]);
  expect(open.result()).toMatchObject(closed ? { error: { code: 'LINK_NOT_OPEN' } } : { value: { appVersion: 'test' } });
});
