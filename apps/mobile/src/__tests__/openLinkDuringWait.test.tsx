// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, RELAY_AUTH_CHANNEL, DL_UNSUBSCRIBE_CHANNEL, REMOTE_DESKTOP_CHANNEL, SHARED_TASK_RELAY_CAPABILITY, sharedTaskHostPeer, type DeviceLinkFrameAuth, type Envelope, type LinkAcceptPayload } from '@cindy/device-link';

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
    sockets: [] as Array<{ via: string; closed: boolean; push(env: object): void; drop(): void }>,
    sent: [] as WireFrame[],
    serverCapabilities: [] as string[],
    answer: (_env: WireFrame): object | null => null,
    answerInvoke: (_env: WireFrame): object | null => null,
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
            ? { v: 1, kind: 'hello-ack', payload: { serverProtocolVersion: 1, deviceId: 'mobile', userId: 'u1', capabilities: state.serverCapabilities } }
            : env.kind === 'link-open' ? state.answer(env) : env.kind === 'invoke' ? state.answerInvoke(env) : null;
          if (reply) queueMicrotask(() => socket.push(reply));
        },
        drop: () => { socket.closed = true; emit('close', 1006, ''); },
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

import AsyncStorage from '@react-native-async-storage/async-storage';
import { getItemAsync } from 'expo-secure-store';
import { getMobileAuthOwner, invalidateMobileAuthOwnerForSwitch, isMobileAuthOwnerCurrent, setMobileAuthOwner } from '../auth/authOwnerGeneration';
import * as responsiveness from '../device-link/unresponsiveDevicesStore';
import { appNotRunningDevicesStore } from '../device-link/appNotRunningDevicesStore';
import { installPeerInvoke } from '../device-link/peerFileRegistry';
import { setMobileAgentNetPreferences, waitForMobileAgentNetPreferences } from '../device-link/agentNetPreferences';
import { MobileAgentNetEngine } from '../device-link/agentNetNative';
import { DeviceLinkProvider, useDeviceLink, type DeviceLinkContextValue } from '../device-link/DeviceLinkContext';
import { markDeviceAccessRevoked } from '../device-link/accessRevoked';
import { isSharedTaskHostSessionLost, onSharedTaskHostSessionReady } from '../device-link/sharedTaskHostSession';
import { withTransientRemoteRetry } from '../device-link/remoteRetry';
import { onSessionsSubscriptionOutcome } from '../device-link/sessionsSubscriptionOutcome';
import { revokedDevicesStore } from '../device-link/revokedDevicesStore';
import { getActiveSelfHostedRelay, setActiveSelfHostedRelay } from '../device-link/selfHostedRelayRouting';
import { presignMobileAttachmentUpload } from '../session/mobileAttachmentUpload';
import { acquireDeviceSendSlot, expediteDeviceResponsivenessProbe, resetDeviceResponsivenessTracking, settleDeviceSend, unresponsiveDevicesStore } from '../device-link/unresponsiveDevicesStore';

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
  wire.serverCapabilities = [SHARED_TASK_RELAY_CAPABILITY];
  wire.sockets.length = 0; wire.sent.length = 0; wire.answer = env => acceptFor(env); wire.answerInvoke = () => null;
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

describe('a shared task host session becoming ready', () => {
  beforeEach(mount);
  const ready = vi.fn();
  const session = () => ({ closedReason: null, open: vi.fn(async () => accept), request: vi.fn(), close: vi.fn() });
  let off: () => void;
  beforeEach(() => {
    vi.spyOn(MobileAgentNetEngine, 'available').mockReturnValue(true);
    ready.mockClear(); off = onSharedTaskHostSessionReady(ready);
  });
  afterEach(() => { off(); vi.mocked(MobileAgentNetEngine.available).mockRestore(); });

  it('is announced only for shared task hosts, and is known to be lost once it ends', async () => {
    const peer = sharedTaskHostPeer('announced', 'host');
    expect(isSharedTaskHostSessionLost(peer)).toBe(false);
    net.session = session();
    await act(async () => { net.handlers!('host'); net.handlers!(peer); });
    expect(ready).toHaveBeenCalledExactlyOnceWith(peer);
    expect(isSharedTaskHostSessionLost(peer)).toBe(false);
    net.session = null;
    expect(isSharedTaskHostSessionLost(peer)).toBe(true);
  });

  it('is no longer remembered once encrypted connections are turned off, even after turning them on again', async () => {
    const peer = sharedTaskHostPeer('switched-off', 'host');
    net.session = session();
    await act(async () => { net.handlers!(peer); });
    net.session = null;
    expect(isSharedTaskHostSessionLost(peer)).toBe(true);
    await act(async () => { await setMobileAgentNetPreferences({ enabled: false }); });
    expect(isSharedTaskHostSessionLost(peer)).toBe(false);
    await act(async () => { await setMobileAgentNetPreferences({ enabled: true }); });
    expect(isSharedTaskHostSessionLost(peer)).toBe(false);
  });

  it.each([
    ['the session is already gone', () => { net.session = null; }],
    ['the account changed', () => { setMobileAuthOwner('owner-b'); }],
  ] as const)('is not announced when %s', async (_name, change) => {
    const peer = sharedTaskHostPeer('silent', 'host');
    net.session = session();
    await act(async () => { net.handlers!(peer); change(); });
    expect(ready).not.toHaveBeenCalled();
    expect(isSharedTaskHostSessionLost(peer)).toBe(false);
  });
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

describe('waiting for a computer that is reconnecting', () => {
  beforeEach(async () => {
    await mount();
    await act(async () => { presence(true); presence(false); await vi.advanceTimersByTimeAsync(0); });
  });
  const invokes = () => wire.sent.filter(env => env.kind === 'invoke' && env.dst === 'host').length;
  const requests = {
    'link-open': () => context.openLink('host'),
    invoke: () => context.invoke('host', 'maker:send', ['session', 'message']),
  };
  const written = (kind: keyof typeof requests) => kind === 'invoke' ? invokes() : opens();
  const computerReturns = async () => {
    await act(async () => { presence(true); await vi.advanceTimersByTimeAsync(0); });
    await finishDial('relay');
    await finishDial('relay');
  };

  it.each(['link-open', 'invoke'] as const)('sends the waiting %s in the background while the connection is held', async kind => {
    const release = context.holdBackgroundConnection!();
    const waiting = await start(requests[kind]);
    await act(async () => { background(); await vi.advanceTimersByTimeAsync(0); });
    expect(waiting.result()).toBeUndefined();
    await computerReturns();
    expect(waiting.result()?.error).toBeUndefined();
    expect(written(kind)).toBe(1);
    release();
  });

  it.each(['link-open', 'invoke'] as const)('sends the waiting %s after a quick trip to the background', async kind => {
    const waiting = await start(requests[kind]);
    await act(async () => { background(); await vi.advanceTimersByTimeAsync(100); foreground(); await vi.advanceTimersByTimeAsync(0); });
    expect(waiting.result()).toBeUndefined();
    await computerReturns();
    expect(waiting.result()?.error).toBeUndefined();
    expect(written(kind)).toBe(1);
  });

  it.each([
    ['the app stays in the background', background, 'NOT_CONNECTED', 'NOT_CONNECTED'],
    ['the user closes the link', () => context.closeLink('host'), 'LINK_NOT_OPEN', 'LINK_NOT_OPEN'],
    ['access is revoked', revoke, 'NOT_CONNECTED', 'DEVICE_OFFLINE'],
    ['the account changes', () => { setMobileAuthOwner('owner-b'); auth.accountGeneration += 1; render(); }, 'NOT_CONNECTED', 'NOT_CONNECTED'],
  ] as const)('refuses the waiting requests when %s', async (_name, change, openCode, invokeCode) => {
    const open = await start(requests['link-open']);
    const invoke = await start(requests.invoke);
    await act(async () => { change(); await vi.advanceTimersByTimeAsync(0); });
    await computerReturns();
    expect(open.result()).toMatchObject({ error: { code: openCode } });
    expect(invoke.result()).toMatchObject({ error: { code: invokeCode } });
    expect([opens(), invokes()]).toEqual([0, 0]);
  });

  it.each(['link-open', 'invoke'] as const)('refuses a waiting %s that was made in the background without a hold', async kind => {
    await act(async () => { background(); await vi.advanceTimersByTimeAsync(100); });
    await act(async () => { presence(false); await vi.advanceTimersByTimeAsync(0); });
    const waiting = await start(requests[kind]);
    expect(waiting.result()).toBeUndefined();
    await computerReturns();
    expect(waiting.result()).toMatchObject({ error: { code: 'NOT_CONNECTED' } });
    expect(written(kind)).toBe(0);
  });

  it.each([
    ['link-open', true], ['link-open', false], ['invoke', true], ['invoke', false],
  ] as const)('decides on a waiting %s made in the background by whether the connection is still held (held=%s)', async (kind, held) => {
    const release = context.holdBackgroundConnection!();
    await act(async () => { background(); await vi.advanceTimersByTimeAsync(100); });
    const waiting = await start(requests[kind]);
    expect(waiting.result()).toBeUndefined();
    if (!held) release();
    await computerReturns();
    expect(waiting.result()?.error?.code).toBe(held ? undefined : 'NOT_CONNECTED');
    expect(written(kind)).toBe(held ? 1 : 0);
    if (held) release();
  });

  it.each([
    ['openLink', 'released', () => context.openLink('host'), 0],
    ['openLink', 'kept', () => context.openLink('host'), 1],
    ['openLink', 'released after another request joined', () => context.openLink('host'), 1],
    ['reopenLink', 'released', () => context.reopenLink('host'), 0],
    ['reopenLink', 'kept', () => context.reopenLink('host'), 1],
  ] as const)('decides on %s dialed for a returned computer when the background hold is %s', async (_name, hold, request, count) => {
    const release = context.holdBackgroundConnection!();
    await act(async () => { background(); await vi.advanceTimersByTimeAsync(100); });
    const waiting = await start(request);
    await act(async () => { presence(true); await vi.advanceTimersByTimeAsync(0); });
    expect([net.dials.length > 0, waiting.result()]).toEqual([true, undefined]);
    if (hold === 'released after another request joined') await start(requests['link-open']);
    if (hold !== 'kept') release();
    await finishDial('relay');
    await finishDial('relay');
    expect(opens()).toBe(count);
    expect(waiting.result()?.error?.code).toBe(count ? undefined : 'NOT_CONNECTED');
    if (hold === 'kept') release();
  });

  it('refuses a link opened together with a history read once the background hold is released', async () => {
    const release = context.holdBackgroundConnection!();
    await act(async () => { background(); await vi.advanceTimersByTimeAsync(100); });
    const open = await start(requests['link-open']);
    const history = await start(() => context.invoke('host', 'local-db:messages:view', ['session']));
    await act(async () => { presence(true); await vi.advanceTimersByTimeAsync(0); });
    expect([net.dials.length > 0, open.result(), history.result()]).toEqual([true, undefined, undefined]);
    release();
    await finishDial('relay');
    await finishDial('relay');
    expect(opens()).toBe(0);
    expect(open.result()).toMatchObject({ error: { code: 'NOT_CONNECTED' } });
    expect(history.result()?.error).toBeDefined();
  });

  it('does not write an invoke whose app moved to the background after the computer returned', async () => {
    const invoke = await start(requests.invoke);
    await act(async () => { presence(true); await vi.advanceTimersByTimeAsync(0); });
    expect([net.dials.length > 0, invoke.result()]).toEqual([true, undefined]);
    await act(async () => { background(); await vi.advanceTimersByTimeAsync(0); });
    await finishDial('relay');
    await finishDial('relay');
    expect(invoke.result()).toMatchObject({ error: { code: 'NOT_CONNECTED' } });
    expect(invokes()).toBe(0);
  });
});

describe('retrying a request that was refused on the phone', () => {
  beforeEach(mount);
  const retried = (peer = 'host') => {
    const attempt = vi.fn(() => context.openLink(peer));
    return { attempt, run: () => withTransientRemoteRetry(attempt, { maxAttempts: 3 }) };
  };
  const passBackoff = async () => {
    for (let i = 0; i < 12; i++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      await finishDial('relay');
    }
  };
  const ends = [
    ['access is revoked', revoke],
    ['the user closes the link', () => context.closeLink('host')],
    ['the account changes', () => { setMobileAuthOwner('owner-b'); auth.accountGeneration += 1; render(); }],
    ['the account starts switching', () => { invalidateMobileAuthOwnerForSwitch(); }],
  ] as const;

  it.each(ends)('stops before the backoff when %s', async (_name, change) => {
    const { attempt, run } = retried();
    const open = await openWhileDialing(run);
    await act(async () => { change(); await vi.advanceTimersByTimeAsync(0); });
    await finishDial('relay');
    await passBackoff();
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(opens()).toBe(0);
    expect(['NOT_CONNECTED', 'LINK_NOT_OPEN']).toContain(open.result()?.error?.code);
  });

  it.each(ends)('stops during the backoff when %s', async (_name, change) => {
    await act(async () => { presence(false); await vi.advanceTimersByTimeAsync(60_000); });
    const { attempt, run } = retried();
    const open = await start(run);
    expect([attempt.mock.calls.length, open.result()]).toEqual([1, undefined]);
    await act(async () => { change(); await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { presence(true); await vi.advanceTimersByTimeAsync(0); });
    await passBackoff();
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(opens()).toBe(0);
    expect(open.result()?.error).toBeDefined();
  });

  it('keeps retrying when only another computer is closed', async () => {
    const { attempt, run } = retried();
    const open = await openWhileDialing(run);
    await act(async () => { background(); context.closeLink('other'); await vi.advanceTimersByTimeAsync(0); });
    await finishDial('relay');
    await act(async () => { foreground(); await vi.advanceTimersByTimeAsync(0); });
    await passBackoff();
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(open.result()).toMatchObject({ value: { appVersion: 'test' } });
  });

  it('does not reach the computer again once the background connection has stopped', async () => {
    const { run } = retried();
    await openWhileDialing(run);
    await act(async () => { background(); await vi.advanceTimersByTimeAsync(120_000); });
    const before = opens();
    await passBackoff();
    expect(opens()).toBe(before);
  });

  describe('for a shared task', () => {
    const shareId = '11111111-1111-4111-8111-111111111111';
    const share = sharedTaskHostPeer(shareId, 'host-1');

    const fromHost = { sharedTaskId: shareId, source: { role: 'host' }, target: { role: 'guest', memberId: 'member-1' } };
    const shareOpens = () => new Set(wire.sent.filter(env => env.kind === 'link-open' && env.sharedTask?.sharedTaskId === shareId).map(env => env.id)).size;

    it.each([false, true])('opens a refused link again only while the user is still in the share (left=%s)', async left => {
      wire.answer = env => ({ ...acceptFor(env), sharedTask: fromHost });
      const { attempt, run } = retried(share);
      const open = await openWhileDialing(run);
      await act(async () => {
        background();
        if (left) { markDeviceAccessRevoked(share); context.closeLink(share); }
        await vi.advanceTimersByTimeAsync(0);
      });
      await finishDial('relay');
      await act(async () => { foreground(); await vi.advanceTimersByTimeAsync(0); });
      await passBackoff();
      expect([attempt.mock.calls.length, shareOpens()]).toEqual(left ? [1, 0] : [2, 1]);
      if (left) expect(open.result()?.error).toBeDefined();
      else expect(open.result()).toMatchObject({ value: { appVersion: 'test' } });
    });

    it.each([
      ['the host revokes access', () => relay().push({
        v: 1, kind: 'link-close', src: 'host-1', dst: 'mobile', payload: { reason: 'revoked' },
        sharedTask: fromHost,
      }), 1],
      ['the revocation is recorded on the phone', () => markDeviceAccessRevoked(share), 1],
      ['another share is revoked', () => markDeviceAccessRevoked(sharedTaskHostPeer('22222222-2222-4222-8222-222222222222', 'host-1')), 2],
      ['only the link to an earlier host is closed', () => context.closeLink(sharedTaskHostPeer(shareId, 'old-host')), 2],
    ] as const)('decides whether to ask for an upload address again when %s', async (_name, change, attempts) => {
      const apiFetch = vi.fn(async () => { throw new Error('NETWORK_UNAVAILABLE'); });
      const upload = await start(() => presignMobileAttachmentUpload({ name: 'a.txt', size: 1, mimeType: 'text/plain' }, {
        token: 'synthetic', sharedTaskId: shareId, deps: { apiFetch: apiFetch as never },
      }));
      expect([apiFetch.mock.calls.length, upload.result()]).toEqual([1, undefined]);
      await act(async () => { change(); await vi.advanceTimersByTimeAsync(0); });
      await passBackoff();
      expect(apiFetch).toHaveBeenCalledTimes(attempts);
      expect(upload.result()?.error).toBeDefined();
    });
  });
});

describe('retrying a refused request after the self-hosted relay changes', () => {
  const home = { relayId: 'home', name: 'Home', baseUrl: 'https://home.example.test', credential: 'first', signing: null };
  const office = { ...home, relayId: 'office', name: 'Office', baseUrl: 'https://office.example.test' };
  const invoke = (peer: string) => () => context.invoke(peer, 'maker:send', ['session', 'message']);
  const invokes = () => wire.sent.filter(env => env.kind === 'invoke').length;
  const finishBackoff = async () => {
    for (let i = 0; i < 6; i++) {
      await finishDial('relay');
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    }
  };
  afterEach(() => { setActiveSelfHostedRelay(null); });

  it.each([
    ['another relay is selected', home, office, 1],
    ['the relay moves to another address', home, { ...home, baseUrl: office.baseUrl }, 1],
    ['a relay replaces the official one', null, home, 1],
    ['the official relay is restored', home, null, 1],
    ['the same relay renews its credential', home, { ...home, credential: 'second' }, 2],
  ] as const)('decides whether to write it again when %s', async (_name, before, after, attempts) => {
    setActiveSelfHostedRelay(before);
    await mount();
    const attempt = vi.fn(invoke('host'));
    await openWhileDialing(() => withTransientRemoteRetry(attempt, { maxAttempts: 2 }));
    expect(invokes()).toBe(0);
    await act(async () => { setActiveSelfHostedRelay(after); await vi.advanceTimersByTimeAsync(0); });
    await finishBackoff();
    expect([attempt.mock.calls.length, invokes()]).toEqual([attempts, attempts - 1]);
  });

  it.each([
    ['the saved relay is restored', false, 2],
    ['the user joins another relay first', true, 1],
  ] as const)('decides whether to write it again when %s at launch', async (_name, joins, attempts) => {
    const key = 'A'.repeat(43);
    let finishLoading!: (raw: string) => void;
    const saved = new Promise<string>(resolve => { finishLoading = resolve; });
    const readItem = vi.mocked(AsyncStorage.getItem);
    readItem.mockImplementation(async name => name.startsWith('cindy.mobile.self-hosted-relay.v2.') ? saved : null);
    vi.mocked(getItemAsync).mockResolvedValue(JSON.stringify({ credential: 'first', seed: key }));
    try {
      setMobileAuthOwner('launching-owner');
      root = createRoot(document.createElement('div'));
      await act(async () => render());
      expect(context.status).toBe('connecting');
      const attempt = vi.fn(invoke('host'));
      await start(() => withTransientRemoteRetry(attempt, { maxAttempts: 2 }));
      expect([attempt.mock.calls.length, invokes()]).toEqual([1, 0]);
      if (joins) await act(async () => { setActiveSelfHostedRelay(office); await vi.advanceTimersByTimeAsync(0); });
      else {
        await act(async () => {
          finishLoading(JSON.stringify({ version: 2, mode: 'self-hosted', relayId: home.relayId, name: home.name,
            baseUrl: home.baseUrl, role: 'member', deviceId: 'mobile', ownerPublicKey: key }));
          await vi.advanceTimersByTimeAsync(0);
        });
      }
      expect(getActiveSelfHostedRelay()?.relayId).toBe(joins ? 'office' : 'home');
      await finishBackoff();
      expect([attempt.mock.calls.length, invokes()]).toEqual([attempts, attempts - 1]);
    } finally {
      finishLoading('');
      readItem.mockImplementation(async () => null);
      vi.mocked(getItemAsync).mockResolvedValue(null);
    }
  });

  it('keeps asking for the upload address of a shared task, which stays on the official relay', async () => {
    await mount();
    const upload = (sharedTaskId?: string) => {
      const apiFetch = vi.fn(async () => { throw new Error('NETWORK_UNAVAILABLE'); });
      return { apiFetch, run: () => presignMobileAttachmentUpload({ name: 'a.txt', size: 1, mimeType: 'text/plain' },
        { token: 'synthetic', sharedTaskId, deps: { apiFetch: apiFetch as never } }, () => {}) };
    };
    const shared = upload('11111111-1111-4111-8111-111111111111'), own = upload();
    await start(shared.run);
    await start(own.run);
    await act(async () => { setActiveSelfHostedRelay(home); await vi.advanceTimersByTimeAsync(0); });
    await finishBackoff();
    expect([shared.apiFetch.mock.calls.length, own.apiFetch.mock.calls.length]).toEqual([2, 1]);
  });
});

describe('hearing from a silent computer again', () => {
  const shareId = '11111111-1111-4111-8111-111111111111';
  const fromHost = { sharedTaskId: shareId, source: { role: 'host' }, target: { role: 'guest', memberId: 'member-1' } };
  const share = { peer: sharedTaskHostPeer(shareId, 'host-1'), src: 'host-1', scope: { sharedTask: fromHost }, topic: 'session:task', channel: 'local-db:sessions:get' };
  const own = { peer: 'host', src: 'host', scope: {}, topic: 'sessions', channel: 'local-db:sessions:list' };
  const silent = (peer: string) => responsiveness.unresponsiveDevicesStore.has(peer);
  const read = { ok: true, result: null };
  let checks: Envelope[];

  const answerDials = async () => { for (let turn = 0; turn < 10 && net.dials.length > 0; turn += 1) await finishDial('relay'); };
  async function checkSilentComputer({ peer, src, scope, topic, channel }: typeof own | typeof share, reply: object | null) {
    checks = [];
    auth.apiFetch.mockImplementation((async (path: string) => path.includes('/shared-tasks/')
      ? { sharedTaskId: shareId, sessionId: 'task', ownerAccountId: 'owner', hostDeviceId: 'host-1', revision: 1, status: 'active', title: 'Task', guests: [] }
      : { devices: [] }) as never);
    wire.answer = env => ({ ...acceptFor(env, { capabilities: [] }), ...scope });
    wire.answerInvoke = env => {
      const check = (env.payload as { channel?: string }).channel === channel;
      if (check) checks.push(env);
      const payload = check ? reply : { ok: true, result: { ok: true, result: null } };
      return payload && { v: 1, kind: 'invoke-result', id: env.id, src, dst: 'mobile', payload, ...scope };
    };
    await mount();
    await start(() => context.openLink(peer));
    await answerDials();
    await start(() => context.subscribe('home', peer, [topic]));
    await answerDials();
    checks.length = 0;
    await act(async () => {
      for (let i = 0; i < 3; i += 1) responsiveness.settleDeviceSend(peer, responsiveness.acquireDeviceSendSlot(peer), 'timeout');
    });
    expect(silent(peer)).toBe(true);
    await act(async () => {
      background(); await vi.advanceTimersByTimeAsync(0);
      responsiveness.expediteDeviceResponsivenessProbe(peer);
      foreground(); await vi.advanceTimersByTimeAsync(0);
    });
    await answerDials();
    expect(checks).toHaveLength(1);
  }
  const answerLate = () => act(async () => {
    relay().push({ v: 1, kind: 'invoke-result', id: checks[0]!.id, src: share.src, dst: 'mobile', payload: read, ...share.scope });
    await vi.advanceTimersByTimeAsync(0);
  });

  afterEach(() => { auth.apiFetch.mockImplementation(async () => ({ devices: [] })); });

  it.each([['own computer', own], ['shared task', share]] as const)('trusts the first answered check of the %s', async (_name, target) => {
    await checkSilentComputer(target, read);
    expect(silent(target.peer)).toBe(false);
  });

  it.each([
    ['is not connected to the share', { code: 'NOT_CONNECTED', message: 'unavailable' }],
    ['denies the read', { code: 'IPC_ERROR', message: '[PERMISSION_DENIED] denied' }],
  ] as const)('keeps a shared task silent when its host %s', async (_name, error) => {
    await checkSilentComputer(share, { ok: false, error });
    expect(silent(share.peer)).toBe(true);
  });

  it.each(['toggle-off', 'shutdown', 'user'] as const)('keeps a shared task silent when the answer arrives after its host closed the link (%s)', async reason => {
    await checkSilentComputer(share, null);
    await act(async () => { relay().push({ v: 1, kind: 'link-close', src: share.src, dst: 'mobile', payload: { reason }, ...share.scope }); await vi.advanceTimersByTimeAsync(0); });
    await answerLate();
    expect(silent(share.peer)).toBe(true);
  });

  it('keeps access revoked when the answer arrives after its host revoked the share', async () => {
    await checkSilentComputer(share, null);
    await act(async () => { relay().push({ v: 1, kind: 'link-close', src: share.src, dst: 'mobile', payload: { reason: 'revoked' }, ...share.scope }); await vi.advanceTimersByTimeAsync(0); });
    await answerLate();
    expect(revokedDevicesStore.has(share.peer)).toBe(true);
  });

  it('refuses what the user sends to a silent shared task, so only a check can lift it', async () => {
    await checkSilentComputer(share, null);
    const sent = await start(() => context.invoke(share.peer, 'local-db:messages:list', ['task']));
    expect(sent.result()).toMatchObject({ error: { code: 'DEVICE_UNRESPONSIVE' } });
    expect(silent(share.peer)).toBe(true);
    await answerLate();
    expect(silent(share.peer)).toBe(false);
  });
});

describe('recovering while the reads of an earlier round are still unanswered', () => {
  const channelOf = (env: Envelope) => (env.payload as { channel?: string } | undefined)?.channel;
  const sent = (channel: string) => wire.sent.filter(env => env.kind === 'invoke' && channelOf(env) === channel).length;
  const contentChannels = ['local-db:messages:list', 'maker:get-pending-interactions', 'maker:input:get-projection'];
  const contentReads = () => contentChannels.map(sent);
  const sessionSubscribes = () => net.session?.request.mock.calls
    .filter(call => JSON.stringify(call).includes('device-link:subscribe')).length ?? 0;
  let staleRead: Envelope;
  const refuseStaleRead = () => relay().push({ v: 1, kind: 'invoke-result', id: staleRead.id, src: 'host', dst: 'mobile',
    payload: { ok: false, error: { code: 'ACCESS_REVOKED', message: 'ACCESS_REVOKED' } } });
  const answerDials = async () => { for (let turn = 0; turn < 10 && net.dials.length > 0; turn += 1) await finishDial('relay'); };
  const timeoutClose = () => relay().push({ v: 1, kind: 'link-close', src: 'host', dst: 'mobile', payload: { reason: 'transport-timeout' } });
  const returnToApp = {
    'link-open': async () => { background(); timeoutClose(); await vi.advanceTimersByTimeAsync(0); foreground(); },
    subscription: async () => { background(); await vi.advanceTimersByTimeAsync(0); foreground(); },
  };

  beforeEach(async () => {
    wire.answer = env => acceptFor(env, { capabilities: [] });
    wire.answerInvoke = env => channelOf(env)?.startsWith('device-link:')
      ? { v: 1, kind: 'invoke-result', id: env.id, src: env.dst, dst: 'mobile', payload: { ok: true, result: { ok: true, result: null } } } : null;
    await mount();
    await start();
    await answerDials();
    await start(() => context.subscribe('home', 'host', ['sessions']));
    await start(() => context.subscribe('task', 'host', ['session:task']));
    await answerDials();
    await act(async () => { await returnToApp.subscription(); await vi.advanceTimersByTimeAsync(0); });
    await answerDials();
    expect(contentReads()).toEqual([1, 1, 1]);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    staleRead = wire.sent.find(env => channelOf(env) === 'maker:input:get-projection')!;
    wire.sent.length = 0;
  });

  it.each(['link-open', 'subscription'] as const)('subscribes within one dial of returning to the app when the %s has to dial', async phase => {
    await act(async () => { await returnToApp[phase](); await vi.advanceTimersByTimeAsync(0); });
    let waited = 0;
    while (sent('device-link:subscribe') === 0 && waited < 60_000) {
      await answerDials();
      if (sent('device-link:subscribe') > 0) break;
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      waited += 100;
    }
    expect(waited).toBe(0);
    expect(opens()).toBe(phase === 'link-open' ? 1 : 0);
    expect(contentReads()).toEqual([0, 0, 0]);
  });

  describe.each(['link-open', 'subscription'] as const)('while the %s is being dialed', phase => {
    it.each(['relay', 'session'] as const)('writes both over the %s when nothing changed', async route => {
      await act(async () => { await returnToApp[phase](); await vi.advanceTimersByTimeAsync(0); });
      expect([net.dials.length > 0, opens(), sent('device-link:subscribe')]).toEqual([true, 0, 0]);
      await finishDial(route);
      await answerDials();
      expect(opens() + sessionOpens()).toBeGreaterThanOrEqual(phase === 'link-open' ? 1 : 0);
      expect(sent('device-link:subscribe') + sessionSubscribes()).toBeGreaterThanOrEqual(1);
    });

    it.each((['relay', 'session'] as const).flatMap(route => ([
      ['the user closes the link', () => { context.closeLink('host'); }],
      ['the computer revokes access', revoke],
      ['the app moves to the background', background],
    ] as const).map(([name, change]) => [route, name, change] as const)))('writes neither over the %s after %s', async (route, _name, change) => {
      await act(async () => { await returnToApp[phase](); await vi.advanceTimersByTimeAsync(0); });
      expect([net.dials.length > 0, opens(), sent('device-link:subscribe')]).toEqual([true, 0, 0]);
      await act(async () => { change(); await vi.advanceTimersByTimeAsync(0); });
      await finishDial(route);
      for (let waited = 0; waited < 60_000; waited += 5_000) {
        await answerDials();
        await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      }
      expect([opens(), sent('device-link:subscribe')]).toEqual([0, 0]);
      expect([sessionOpens(), sessionSubscribes()]).toEqual([0, 0]);
    });
  });

  describe.each([['the same topics', ['session:task', 'session:other']], ['one of its topics', ['session:task']]] as const)('while a page waits on the same subscription for %s', (_topics, topics) => {
    const join = async () => {
      await start(() => context.subscribe('other', 'host', ['session:other']));
      await answerDials();
      wire.sent.length = 0;
      await act(async () => { await returnToApp.subscription(); await vi.advanceTimersByTimeAsync(0); });
      const page = await start(() => context.subscribe('page', 'host', [...topics]));
      expect([page.result(), sent('device-link:subscribe')]).toEqual([undefined, 0]);
      return page;
    };

    it.each([
      ['the user closes the link', () => { context.closeLink('host'); }, false],
      ['the computer revokes access', revoke, true],
      ['an earlier read is refused', refuseStaleRead, true],
    ] as const)('writes nothing and fails the page after %s', async (_name, change, revoked) => {
      const page = await join();
      await act(async () => { change(); await vi.advanceTimersByTimeAsync(0); });
      await answerDials();
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      await answerDials();
      expect([opens(), sent('device-link:subscribe')]).toEqual([0, 0]);
      expect(revokedDevicesStore.has('host')).toBe(revoked);
      expect(page.result()?.error).toBeDefined();
    });

    it('confirms the page once when nothing changed', async () => {
      const page = await join();
      await answerDials();
      expect(page.result()).toEqual({ value: undefined });
      expect(sent('device-link:subscribe')).toBe(1);
    });
  });
});

describe('checking whether a silent computer answers again', () => {
  const shareId = '11111111-1111-4111-8111-111111111111';
  const fromHost = { sharedTaskId: shareId, source: { role: 'host' }, target: { role: 'guest', memberId: 'member-1' } };
  const channelOf = (env: Envelope) => (env.payload as { channel?: string } | undefined)?.channel;
  const kinds = {
    'own computer': { peer: 'host', src: 'host', scope: {}, topic: 'sessions', channel: 'local-db:sessions:list' },
    'shared task': { peer: sharedTaskHostPeer(shareId, 'host-1'), src: 'host-1', scope: { sharedTask: fromHost }, topic: 'session:task', channel: 'local-db:sessions:get' },
  };
  const answerDials = async () => { for (let turn = 0; turn < 10 && net.dials.length > 0; turn += 1) await finishDial('relay'); };

  afterEach(() => { auth.apiFetch.mockImplementation(async () => ({ devices: [] })); });

  describe.each(['own computer', 'shared task'] as const)('for the %s', kind => {
    const { peer, src, scope, topic, channel } = kinds[kind];
    const probes = () => wire.sent.filter(env => env.kind === 'invoke' && channelOf(env) === channel).length;
    const peerCloses = (reason: string) => relay().push({ v: 1, kind: 'link-close', src, dst: 'mobile', payload: { reason }, ...scope });
    let proof: 'ready' | 'needed';
    let answerEarlierRequest: () => void;

    beforeEach(async () => {
      proof = 'ready';
      const session = {};
      selfHosted.auth = { sign: () => ({ signature: 'unit' }), verify: () => true, peerChallenge: { session, state: () => proof } };
      auth.apiFetch.mockImplementation((async (path: string) => path.includes('/shared-tasks/')
        ? { sharedTaskId: shareId, sessionId: 'task', ownerAccountId: 'owner', hostDeviceId: 'host-1', revision: 1, status: 'active', title: 'Task', guests: [] }
        : { devices: [] }) as never);
      wire.answer = env => ({ ...acceptFor(env, { capabilities: [] }), ...scope });
      wire.answerInvoke = env => channelOf(env) === channel ? null
        : { v: 1, kind: 'invoke-result', id: env.id, src, dst: 'mobile', payload: { ok: true, result: { ok: true, result: null } }, ...scope };
      await mount();
      await start(() => context.openLink(peer));
      await answerDials();
      await start(() => context.subscribe('home', peer, [topic]));
      await answerDials();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      await answerDials();
      await act(async () => {
        const earlier = acquireDeviceSendSlot(peer);
        answerEarlierRequest = () => settleDeviceSend(peer, earlier, 'responded');
        for (let i = 0; i < 3; i += 1) settleDeviceSend(peer, acquireDeviceSendSlot(peer), 'timeout');
      });
      expect(unresponsiveDevicesStore.has(peer)).toBe(true);
      wire.sent.length = 0;
      await act(async () => {
        background(); await vi.advanceTimersByTimeAsync(0);
        expediteDeviceResponsivenessProbe(peer);
        foreground(); await vi.advanceTimersByTimeAsync(0);
      });
      expect([net.dials.length > 0, opens(src), probes()]).toEqual([true, 0, 0]);
    });

    it.each([
      ['nothing changed', () => {}],
      ['the transport timed out', () => peerCloses('transport-timeout')],
      ['the app came straight back from the background', async () => { background(); await vi.advanceTimersByTimeAsync(100); foreground(); }],
    ] as const)('sends one check when %s', async (_name, change) => {
      await act(async () => { await change(); await vi.advanceTimersByTimeAsync(0); });
      await answerDials();
      expect(probes()).toBe(1);
    });

    it.each([
      ['the user closed the link', () => context.closeLink(peer)],
      ['the computer closed the link', () => peerCloses('user')],
      ['the computer shut down', () => peerCloses('shutdown')],
      ['the computer turned remote control off', () => peerCloses('toggle-off')],
      ['the computer revoked access', () => peerCloses('revoked')],
      ['the app moved to the background', background],
    ] as const)('sends no check after %s', async (_name, change) => {
      await act(async () => { change(); await vi.advanceTimersByTimeAsync(0); });
      await answerDials();
      expect(probes()).toBe(0);
    });

    it('checks again once the app returns after an earlier check was dropped', async () => {
      await act(async () => { background(); await vi.advanceTimersByTimeAsync(0); });
      await answerDials();
      expect(probes()).toBe(0);
      await act(async () => { foreground(); await vi.advanceTimersByTimeAsync(0); });
      let waited = 0;
      for (; probes() === 0 && waited < 60_000; waited += 500) {
        await answerDials();
        await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      }
      expect(probes()).toBe(1);
      expect(waited).toBeLessThanOrEqual(30_000);
    });

    if (kind === 'own computer') it.each([
      ['nothing changed', () => {}, 1],
      ['the user closed the link', () => context.closeLink(peer), 0],
      ['the computer closed the link', () => peerCloses('user'), 0],
      ['the app moved to the background', background, 0],
    ] as const)('decides again when a self-hosted relay finishes checking the computer after %s', async (_name, change, count) => {
      proof = 'needed';
      await answerDials();
      expect(wire.sent.some(env => channelOf(env) === RELAY_AUTH_CHANNEL)).toBe(true);
      expect(probes()).toBe(0);
      await act(async () => { change(); await vi.advanceTimersByTimeAsync(0); });
      await act(async () => {
        proof = 'ready';
        relay().push({ v: 1, kind: 'push', id: 'proof', src, dst: 'mobile', payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } } });
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(probes()).toBe(count);
    });

    it.each([
      ['the user', () => context.closeLink(peer)],
      ['the computer', () => peerCloses('user')],
    ] as const)('does not send the old check over a link opened again after %s closed it', async (_name, close) => {
      await act(async () => { close(); answerEarlierRequest(); await vi.advanceTimersByTimeAsync(0); });
      const again = await start(() => context.openLink(peer));
      await answerDials();
      expect(again.result()).toMatchObject({ value: { appVersion: 'test' } });
      expect(opens(src)).toBe(1);
      expect(probes()).toBe(0);
    });
  });

  it('still opens a link the user asked for when the computer closes the previous one meanwhile', async () => {
    await mount();
    const open = await openWhileDialing();
    await act(async () => { relay().push({ v: 1, kind: 'link-close', src: 'host', dst: 'mobile', payload: { reason: 'user' } }); });
    await finishDial('relay');
    expect(open.result()).toMatchObject({ value: { appVersion: 'test' } });
    expect(opens()).toBe(1);
  });
});

describe('a sessions subscription on a computer whose Cindy is closed', () => {
  const outcomes = vi.fn();
  let off: () => void;
  let failure: string | null;
  let reads: string[];
  const channelOf = (env: Envelope) => (env.payload as { channel?: string } | undefined)?.channel ?? '';
  const waitUntil = async (done: () => boolean) => {
    for (let i = 0; i < 40 && !done(); i += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      await finishDial('relay');
    }
    expect(done()).toBe(true);
  };
  const subscribe = async (owner: string, topic: 'sessions' | 'session:task') => {
    const request = await start(() => context.subscribe(owner, 'host', [topic]));
    await finishDial('relay');
    return request;
  };

  beforeEach(async () => {
    outcomes.mockClear();
    off = onSessionsSubscriptionOutcome(outcomes);
    failure = null;
    reads = [];
    wire.answer = env => acceptFor(env, { capabilities: [] });
    wire.answerInvoke = env => {
      if (!channelOf(env).startsWith('device-link:')) { reads.push(channelOf(env)); return null; }
      const payload = failure
        ? { ok: false, error: { code: 'IPC_ERROR', message: failure } }
        : { ok: true, result: { ok: true, result: null } };
      return { v: 1, kind: 'invoke-result', id: env.id, src: env.dst, dst: 'mobile', payload };
    };
    await mount();
    await start();
    await finishDial('relay');
  });
  afterEach(() => off());

  it('marks the computer in device lists until its app answers, whatever its remote desktop answers', async () => {
    const marked = () => [...appNotRunningDevicesStore.getSnapshot()];
    failure = 'CINDY_UPSTREAM_DISCONNECTED';
    await subscribe('home', 'sessions');
    expect(marked()).toEqual([]);
    await waitUntil(() => marked().length > 0);
    expect(marked()).toEqual(['host']);

    const answerRead = wire.answerInvoke!;
    wire.answerInvoke = env => channelOf(env) === REMOTE_DESKTOP_CHANNEL
      ? { v: 1, kind: 'invoke-result', id: env.id, src: env.dst, dst: 'mobile', payload: { ok: true, result: { sessions: [] } } }
      : answerRead(env);
    const desktop = await start(() => context.invoke('host', REMOTE_DESKTOP_CHANNEL, [{ op: 'sessions' }]));
    await waitUntil(() => desktop.result() !== undefined);
    expect(desktop.result()).toMatchObject({ value: { sessions: [] } });
    expect(marked()).toEqual(['host']);

    failure = null;
    await waitUntil(() => outcomes.mock.lastCall?.[1] === 'acknowledged');
    expect(marked()).toEqual([]);
  });

  it.each(['a cancelled subscription', 'a file connection'])('clears the mark when %s is answered', async (kind) => {
    const marked = () => [...appNotRunningDevicesStore.getSnapshot()];
    await subscribe('task', 'session:task');
    failure = 'CINDY_UPSTREAM_DISCONNECTED';
    await subscribe('home', 'sessions');
    await waitUntil(() => marked().length > 0);
    const answerRead = wire.answerInvoke!;
    wire.answerInvoke = env => channelOf(env) === DL_UNSUBSCRIBE_CHANNEL
      ? { v: 1, kind: 'invoke-result', id: env.id, src: env.dst, dst: 'mobile', payload: { ok: true, result: null } }
      : answerRead(env);
    const uninstall = installPeerInvoke(async () => ({ ok: true, result: [] }));
    try {
      await start(() => kind === 'a file connection'
        ? context.invoke('host', 'fs:list-dir', [{}])
        : context.unsubscribe('task', 'host', ['session:task']));
      await waitUntil(() => marked().length === 0);
    } finally {
      uninstall();
    }
  });

  it('takes marks back when the relay drops without another route, even for a computer nothing is subscribed to', async () => {
    const marked = () => [...appNotRunningDevicesStore.getSnapshot()].sort();
    failure = 'CINDY_UPSTREAM_DISCONNECTED';
    await subscribe('home', 'sessions');
    appNotRunningDevicesStore.noteNotRunning('unwatched');
    await waitUntil(() => marked().length > 0);
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    appNotRunningDevicesStore.noteNotRunning('unwatched');
    expect(marked()).toEqual(['host', 'unwatched']);
    await act(async () => { wire.sockets.filter(socket => !socket.closed).forEach(socket => socket.drop()); });
    expect(context.status).not.toBe('online');
    expect(marked()).toEqual([]);
  });

  it('starts over after the background, even when leaving a task failed on the way out', async () => {
    const unsubscribes = () => wire.sent.filter(env => channelOf(env) === DL_UNSUBSCRIBE_CHANNEL).length;
    await subscribe('task', 'session:task');
    failure = 'CINDY_UPSTREAM_DISCONNECTED';
    await subscribe('home', 'sessions');
    const before = unsubscribes();
    await act(async () => { background(); await vi.advanceTimersByTimeAsync(0); });
    await finishDial('relay');
    expect(unsubscribes()).toBeGreaterThan(before);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect([...appNotRunningDevicesStore.getSnapshot()]).toEqual([]);
    await act(async () => { foreground(); });
    appNotRunningDevicesStore.noteNotRunning('host');
    expect([...appNotRunningDevicesStore.getSnapshot()]).toEqual([]);
  });

  it('reports it as running again once the computer confirms, even if the task content then times out', async () => {
    failure = 'CINDY_UPSTREAM_DISCONNECTED';
    const failed = await subscribe('home', 'sessions');
    expect(String(failed.result()?.error)).toContain('CINDY_UPSTREAM_DISCONNECTED');
    expect(outcomes.mock.calls.every(([, outcome]) => outcome === 'appNotRunning')).toBe(true);
    await subscribe('task', 'session:task');
    failure = null;
    await waitUntil(() => reads.length > 0);
    expect(outcomes).toHaveBeenLastCalledWith('host', 'acknowledged');
  });

  it.each([
    ['CINDY_UPSTREAM_DISCONNECTED', true],
    ['CINDY_APP_UPGRADING', false],
  ])('reports a computer that already synced when its next subscription answers %s: %s', async (message, reported) => {
    await subscribe('home', 'sessions');
    expect(outcomes).toHaveBeenLastCalledWith('host', 'acknowledged');
    outcomes.mockClear();
    failure = message;
    wire.sent.length = 0;
    await act(async () => { relay().push({ v: 1, kind: 'link-close', src: 'host', dst: 'mobile', payload: { reason: 'transport-timeout' } }); });
    await waitUntil(() => wire.sent.filter(env => channelOf(env).startsWith('device-link:')).length > 1);
    expect(outcomes.mock.calls).toEqual(reported ? expect.arrayContaining([['host', 'appNotRunning']]) : []);
    failure = null;
    await waitUntil(() => outcomes.mock.lastCall?.[1] === 'acknowledged');
  });
});
