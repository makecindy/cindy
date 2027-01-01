import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  AgentNetWebRtcOverlay, AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY,
  DEFAULT_CLOUDFLARE_STUN_SERVERS,
} from '@cindy/agent-net/portable';
import { readNativeThermalState, type NativeRtcEvent } from '../../modules/cindy-remote-presentation/src';
import { createMobileAgentNetWebRtc } from '@/device-link/agentNetWebRtc';
import { holdGrantedRtcUploads, holdRtcUpload } from '@/device-link/rtcUploadHold';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';

const fake = vi.hoisted(() => ({
  module: {} as Record<string, unknown>, relay: false, request: vi.fn(),
  listeners: new Set<(event: NativeRtcEvent) => void>(),
  relayListeners: new Set<() => void>(),
  state: { currentState: 'active', listeners: new Set<(state: string) => void>() },
}));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => fake.module }));
vi.mock('react-native', () => ({ AppState: {
  get currentState() { return fake.state.currentState; },
  addEventListener: (_type: string, listener: (state: string) => void) => {
    fake.state.listeners.add(listener); return { remove: () => fake.state.listeners.delete(listener) };
  },
} }));
vi.mock('@/api/client', () => ({ apiFetchRaw: fake.request }));
vi.mock('@/config/env', () => ({ getOfficialDeviceLinkApiBaseUrl: () => 'https://official.example.test' }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({
  getActiveSelfHostedRelay: () => fake.relay ? {} : null,
  subscribeSelfHostedRelayRoute: (listener: () => void) => {
    fake.relayListeners.add(listener);
    return () => { fake.relayListeners.delete(listener); };
  },
}));

const native = {
  rtcOffer: vi.fn(async (_id: string, _servers: unknown) => 'unit-offer'),
  rtcAnswer: vi.fn(async () => {}), rtcSend: vi.fn(() => true), rtcClose: vi.fn(), rtcSuspend: vi.fn(),
  addListener: (_name: string, listener: (event: NativeRtcEvent) => void) => {
    fake.listeners.add(listener); return { remove: () => fake.listeners.delete(listener) };
  },
};
const getAccessToken = vi.fn(async () => 'unit-only');
const credentials = (label: string, urls = ['turns:turn.cloudflare.com:443?transport=tcp']) =>
  ({ urls, username: label, credential: 'unit-only' });
const config = (label: string, urls?: string[]) =>
  ({ iceServers: [credentials(label, urls)], expiresAt: new Date(Date.now() + 180_000).toISOString() });
const runtime = (getToken: () => Promise<string | null> = getAccessToken, guard = () => {}) =>
  createMobileAgentNetWebRtc(getToken, guard, async () => true)!;
const events = () => ({ open: vi.fn(), routeChanged: vi.fn(), writable: vi.fn(), datagram: vi.fn(), closed: vi.fn() });
const emit = (event: NativeRtcEvent) => { for (const listener of fake.listeners) listener(event); };
const setState = (state: string) => {
  fake.state.currentState = state;
  for (const listener of fake.state.listeners) listener(state);
};

beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks();
  fake.request.mockReset(); fake.relay = false; fake.state.currentState = 'active';
  Object.assign(fake.module, native);
});
afterEach(() => {
  delete fake.module.rtcSetUploadState;
  fake.state.listeners.clear(); fake.listeners.clear(); fake.relayListeners.clear(); vi.useRealTimers();
});

it('maps the overlay device to its native handle and keeps only the uploading peer during a granted lease', async () => {
  const mark = vi.fn(() => true);
  fake.module.rtcSetUploadState = mark;
  fake.request.mockResolvedValue(config('file'));
  const rtc = runtime();
  const overlay = new AgentNetWebRtcOverlay({ role: 'initiator', runtime: rtc });
  overlay.attachPeer('desktop', { sendControl() {}, deliverDatagram() {}, relayRttMs: () => 20 });
  overlay.onControl('desktop', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
  await vi.advanceTimersByTimeAsync(0);
  const target = native.rtcOffer.mock.calls[0][0];
  const unrelated = events();
  await rtc.create('other', unrelated, 'other-device').offer(DEFAULT_CLOUDFLARE_STUN_SERVERS);
  emit({ id: native.rtcOffer.mock.calls[1][0], type: 'open', route: 'direct' });
  emit({ id: target, type: 'open', route: 'direct' });
  const finish = holdRtcUpload('desktop');
  const finishSecond = holdRtcUpload('desktop');
  expect(mark).toHaveBeenCalledExactlyOnceWith(target, 'pending');
  setState('background');
  expect(unrelated.closed).toHaveBeenCalledExactlyOnceWith('suspended');
  expect(rtc.isAvailable()).toBe(false);
  expect(() => rtc.create('new', events(), 'desktop')).toThrow('RTC_UNAVAILABLE');
  const expire = holdGrantedRtcUploads();
  expect(mark).toHaveBeenLastCalledWith(target, 'granted');
  finish();
  finish();
  expect(native.rtcClose).not.toHaveBeenCalledWith(target);
  expire();
  expect(native.rtcClose).toHaveBeenCalledWith(target);
  finishSecond();
  overlay.close();
  rtc.dispose();
});

it.each(['finished', 'revoked', 'signed-out', 'suspended', 'self-hosted'] as const)(
  'releases a granted upload channel when %s', async reason => {
    fake.module.rtcSetUploadState = () => true;
    const rtc = runtime(), peer = events();
    const session = rtc.create('local-id', peer, 'desktop');
    await session.offer(DEFAULT_CLOUDFLARE_STUN_SERVERS);
    const id = native.rtcOffer.mock.calls[0][0];
    emit({ id, type: 'open', route: 'direct' });
    const finish = holdRtcUpload('desktop');
    setState('background');
    await vi.advanceTimersByTimeAsync(2_499);
    const expire = holdGrantedRtcUploads();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(session.send(Uint8Array.of(1))).toBe(true);
    if (reason === 'finished') finish();
    if (reason === 'revoked') revokedDevicesStore.markRevoked('desktop');
    if (reason === 'signed-out') setMobileAuthOwner('other');
    if (reason === 'suspended') rtc.suspend();
    if (reason === 'self-hosted') {
      fake.relay = true;
      for (const listener of fake.relayListeners) listener();
    }
    expect(session.send(Uint8Array.of(2))).toBe(false);
    expect(peer.closed).toHaveBeenCalledExactlyOnceWith('suspended');
    revokedDevicesStore.clearRevoked('desktop');
    setMobileAuthOwner(null);
    finish();
    expire();
    rtc.dispose();
  });

it('expires pending uploads after 2.5 seconds and ignores late permission', async () => {
  const mark = vi.fn(() => true);
  fake.module.rtcSetUploadState = mark;
  const rtc = runtime(), peer = events();
  const session = rtc.create('local-id', peer, 'desktop');
  await session.offer(DEFAULT_CLOUDFLARE_STUN_SERVERS);
  const finish = holdRtcUpload('desktop');
  expect(mark).not.toHaveBeenCalled();
  emit({ id: native.rtcOffer.mock.calls[0][0], type: 'open', route: 'direct' });
  setState('background');
  await vi.advanceTimersByTimeAsync(2_499);
  expect(peer.closed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  const expire = holdGrantedRtcUploads();
  expect(mark).toHaveBeenCalledOnce();
  expect(peer.closed).toHaveBeenCalledExactlyOnceWith('suspended');
  expect(session.send(Uint8Array.of(3))).toBe(false);
  expire();
  finish();
  rtc.dispose();
});

it('does not keep uploads when native support is absent or denied', async () => {
  for (const supported of [false, true]) {
    if (supported) fake.module.rtcSetUploadState = () => false;
    const rtc = runtime(), peer = events();
    const session = rtc.create('local-id', peer, 'desktop');
    await session.offer(DEFAULT_CLOUDFLARE_STUN_SERVERS);
    emit({ id: native.rtcOffer.mock.calls.at(-1)![0], type: 'open', route: 'direct' });
    const finish = holdRtcUpload('desktop');
    setState('background');
    expect(peer.closed).toHaveBeenCalledExactlyOnceWith('suspended');
    finish();
    rtc.dispose();
    setState('active');
  }
});

it('does not transfer old grants or uploads to a replacement runtime after settings change', async () => {
  const mark = vi.fn(() => true);
  fake.module.rtcSetUploadState = mark;
  const old = runtime();
  const finishOld = holdRtcUpload('desktop');
  const expireOld = holdGrantedRtcUploads();
  old.dispose();
  const rtc = runtime(), peer = events();
  await rtc.create('new', peer, 'desktop').offer(DEFAULT_CLOUDFLARE_STUN_SERVERS);
  const id = native.rtcOffer.mock.calls[0][0];
  emit({ id, type: 'open', route: 'direct' });
  expect(mark).not.toHaveBeenCalled();
  const finish = holdRtcUpload('desktop');
  finishOld();
  expireOld();
  expect(mark).toHaveBeenCalledExactlyOnceWith(id, 'pending');
  finish();
  rtc.dispose();
});

it('drops a background grant on foregrounding without disconnecting an ongoing upload', async () => {
  const mark = vi.fn(() => true);
  fake.module.rtcSetUploadState = mark;
  const rtc = runtime(), peer = events();
  const session = rtc.create('local-id', peer, 'desktop');
  await session.offer(DEFAULT_CLOUDFLARE_STUN_SERVERS);
  const id = native.rtcOffer.mock.calls[0][0];
  emit({ id, type: 'open', route: 'direct' });
  const finish = holdRtcUpload('desktop');
  setState('background');
  const expire = holdGrantedRtcUploads();
  setState('active');
  expire();
  expect(mark).toHaveBeenLastCalledWith(id, 'pending');
  finish();
  expect(mark).toHaveBeenLastCalledWith(id, 'none');
  await vi.advanceTimersByTimeAsync(3_000);
  expect(session.send(Uint8Array.of(4))).toBe(true);
  setState('background');
  expect(peer.closed).toHaveBeenCalledOnce();
  rtc.dispose();
});

it('leaves old binaries, partial native upgrades and self-hosted routes on the original transport', () => {
  for (const method of ['rtcOffer', 'rtcSend', 'rtcSuspend']) {
    delete fake.module[method];
    expect(runtime()).toBeUndefined();
    Object.assign(fake.module, native);
  }
  fake.relay = true;
  expect(runtime()).toBeUndefined();
  expect(fake.listeners.size).toBe(0);
  expect(getAccessToken).not.toHaveBeenCalled();
  expect(fake.request).not.toHaveBeenCalled();
});

it('shares one lazy official credential request across peers and renews before expiry', async () => {
  const rtc = runtime();
  fake.request.mockResolvedValueOnce(config('first')).mockImplementation(async () => config('renewed'));
  expect(fake.request).not.toHaveBeenCalled();
  const both = await Promise.all([rtc.loadIceServers(), rtc.loadIceServers()]);
  expect(both).toEqual([[credentials('first')], [credentials('first')]]);
  expect(fake.request).toHaveBeenCalledExactlyOnceWith('/api/device-link/ice-servers', expect.objectContaining({
    baseUrl: 'https://official.example.test', token: 'unit-only', cache: 'no-store', redirect: 'error',
  }));
  await vi.advanceTimersByTimeAsync(59_999);
  expect(await rtc.loadIceServers()).toEqual(both[0]);
  await vi.advanceTimersByTimeAsync(1);
  expect(await rtc.loadIceServers()).toEqual([credentials('renewed')]);
  expect(getAccessToken).toHaveBeenCalledTimes(2);
  rtc.dispose();
});

it.each(['empty', 'expired', 'unknown-host', 'unavailable'] as const)(
  'offers only Cloudflare STUN when official TURN is %s, without a per-peer request storm', async mode => {
    const rtc = runtime();
    if (mode === 'unavailable') fake.request.mockRejectedValue(new Error('unavailable'));
    else fake.request.mockResolvedValue(mode === 'empty' ? { iceServers: [], expiresAt: null }
      : mode === 'expired' ? { ...config('old'), expiresAt: new Date(Date.now()).toISOString() }
      : config('bad', ['turns:unknown.example.test:443?transport=tcp']));
    const session = rtc.create('peer', events());
    await session.offer(await rtc.loadIceServers());
    expect(await rtc.loadIceServers()).toEqual(DEFAULT_CLOUDFLARE_STUN_SERVERS);
    expect(native.rtcOffer).toHaveBeenCalledWith(expect.any(String), DEFAULT_CLOUDFLARE_STUN_SERVERS);
    expect(fake.request).toHaveBeenCalledOnce();
    rtc.dispose();
  });

it('never allocates STUN or TURN when the official route becomes self-hosted while acquiring a token', async () => {
  let release!: (token: string) => void;
  const token = new Promise<string>(resolve => { release = resolve; });
  const requestToken = vi.fn(() => token);
  const rtc = runtime(requestToken);
  const overlay = new AgentNetWebRtcOverlay({ role: 'initiator', runtime: rtc });
  const sendControl = vi.fn();
  let directUdp = true;
  overlay.attachPeer('desktop', { sendControl, deliverDatagram() {}, relayRttMs: () => 20, isDirectUdp: () => directUdp });
  overlay.onControl('desktop', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
  await vi.advanceTimersByTimeAsync(0);
  expect(requestToken).not.toHaveBeenCalled();
  directUdp = false;
  overlay.setDirectUdp('desktop', false);
  await vi.advanceTimersByTimeAsync(2_499);
  expect(requestToken).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(requestToken).toHaveBeenCalledOnce();
  fake.relay = true;
  release('stale-token');
  await vi.advanceTimersByTimeAsync(0);
  expect(fake.request).not.toHaveBeenCalled();
  expect(native.rtcOffer).not.toHaveBeenCalled();
  expect(sendControl.mock.calls.some(([message]) => message.rtcSignal?.action === 'offer')).toBe(false);
  expect(overlay.isActive('desktop')).toBe(false);
  overlay.close(); rtc.dispose();
});

it('blocks the shared STUN fallback too when the primary endpoint identifies itself as self-hosted', async () => {
  const rtc = createMobileAgentNetWebRtc(getAccessToken, () => {}, async () => false)!;
  const session = rtc.create('desktop', events());
  await expect(rtc.loadIceServers()).rejects.toThrow('RTC_UNAVAILABLE');
  await expect(session.offer(DEFAULT_CLOUDFLARE_STUN_SERVERS)).rejects.toThrow('RTC_UNAVAILABLE');
  expect(getAccessToken).not.toHaveBeenCalled();
  expect(native.rtcOffer).not.toHaveBeenCalled();
  rtc.dispose();
});

it('discards a late ICE response without poisoning the next generation or leaking its token', async () => {
  let finish!: (value: ReturnType<typeof config>) => void;
  fake.request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const old = runtime();
  const stale = expect(old.loadIceServers()).rejects.toThrow('RTC_UNAVAILABLE');
  await vi.advanceTimersByTimeAsync(0);
  const oldSignal = fake.request.mock.calls[0][1].signal;
  old.dispose();
  expect(oldSignal.aborted).toBe(true);
  const fresh = runtime(async () => 'new-unit-token');
  fake.request.mockResolvedValue(config('new'));
  expect(await fresh.loadIceServers()).toEqual([credentials('new')]);
  finish(config('stale'));
  await stale;
  expect(await fresh.loadIceServers()).toEqual([credentials('new')]);
  expect(fake.request.mock.calls.map(([, options]) => options.token)).toEqual(['unit-only', 'new-unit-token']);
  fresh.dispose();
});

it('passes binary frames, backpressure and route changes; background release fences stale native events', async () => {
  const rtc = runtime(), peer = events();
  const session = rtc.create('desktop', peer);
  await session.offer(DEFAULT_CLOUDFLARE_STUN_SERVERS);
  const id = native.rtcOffer.mock.calls[0][0], frame = Uint8Array.of(0, 220);
  emit({ id, type: 'open', route: 'turn', pairType: 'relay-srflx' });
  emit({ id, type: 'route', route: 'direct' });
  emit({ id, type: 'route', route: 'direct', pairType: 'host-host' });
  emit({ id, type: 'writable', ok: false });
  emit({ id, type: 'datagram', frame });
  expect(peer.open).toHaveBeenCalledWith({ route: 'turn', pairType: 'relay-srflx' });
  expect(peer.routeChanged).toHaveBeenNthCalledWith(1, 'direct', {});
  expect(peer.routeChanged).toHaveBeenNthCalledWith(2, 'direct', { pairType: 'host-host' });
  expect(peer.writable).toHaveBeenCalledWith(false);
  expect(peer.datagram).toHaveBeenCalledWith(frame);
  expect(session.send(frame)).toBe(false);
  emit({ id, type: 'writable', ok: true });
  expect(session.send(new Uint8Array(16_385))).toBe(false);
  expect(session.send(frame)).toBe(true);
  expect(native.rtcSend).toHaveBeenCalledExactlyOnceWith(id, frame);
  fake.state.currentState = 'background';
  for (const listener of fake.state.listeners) listener('background');
  expect(peer.closed).toHaveBeenCalledOnce();
  expect(session.send(frame)).toBe(false);
  emit({ id, type: 'datagram', frame });
  expect(peer.datagram).toHaveBeenCalledOnce();
  expect(() => rtc.create('background', events())).toThrow('RTC_UNAVAILABLE');
  fake.state.currentState = 'active';
  const next = rtc.create('desktop', events());
  await next.offer(DEFAULT_CLOUDFLARE_STUN_SERVERS);
  expect(native.rtcOffer.mock.calls[1][0]).not.toBe(id);
  rtc.dispose();
  expect(fake.listeners.size).toBe(0);
});

it('reads native thermalState when present and falls back to null on older native binaries', () => {
  delete fake.module.thermalState;
  expect(readNativeThermalState()).toBeNull();

  fake.module.thermalState = () => 'serious';
  expect(readNativeThermalState()).toBe('serious');

  fake.module.thermalState = () => 'unexpected-value';
  expect(readNativeThermalState()).toBeNull();

  fake.module.thermalState = () => { throw new Error('native unavailable'); };
  expect(readNativeThermalState()).toBeNull();
  delete fake.module.thermalState;
});

it('silences WebRTC offers and retries in background or inactive state and resumes automatically on active', async () => {
  fake.state.currentState = 'background';
  const rtc = runtime();
  const logs: Array<{ level: 'info' | 'warn'; message: string }> = [];
  const overlay = new AgentNetWebRtcOverlay({
    role: 'initiator',
    runtime: rtc,
    retryBaseMs: 1_000,
    onLog: (level, message) => logs.push({ level, message }),
  });
  const sendControl = vi.fn();
  overlay.attachPeer('desktop', { sendControl, deliverDatagram() {}, relayRttMs: () => 20 });
  overlay.onControl('desktop', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });

  await vi.advanceTimersByTimeAsync(10_000);
  expect(native.rtcOffer).not.toHaveBeenCalled();
  expect(logs.filter((entry) => entry.level === 'warn')).toEqual([]);

  fake.state.currentState = 'inactive';
  for (const listener of fake.state.listeners) listener('inactive');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(native.rtcOffer).not.toHaveBeenCalled();
  expect(logs.filter((entry) => entry.level === 'warn')).toEqual([]);

  fake.request.mockResolvedValue(config('fg'));
  fake.state.currentState = 'active';
  for (const listener of fake.state.listeners) listener('active');
  await vi.advanceTimersByTimeAsync(0);
  expect(native.rtcOffer).toHaveBeenCalledTimes(1);

  fake.state.currentState = 'background';
  for (const listener of fake.state.listeners) listener('background');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(native.rtcOffer).toHaveBeenCalledTimes(1);
  expect(logs.filter((entry) => entry.level === 'warn')).toEqual([]);

  fake.state.currentState = 'active';
  for (const listener of fake.state.listeners) listener('active');
  await vi.advanceTimersByTimeAsync(0);
  expect(native.rtcOffer).toHaveBeenCalledTimes(2);

  fake.relay = true;
  for (const listener of fake.relayListeners) listener();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(native.rtcOffer).toHaveBeenCalledTimes(2);
  expect(logs.filter((entry) => entry.level === 'warn')).toEqual([]);

  fake.relay = false;
  for (const listener of fake.relayListeners) listener();
  await vi.advanceTimersByTimeAsync(0);
  expect(native.rtcOffer).toHaveBeenCalledTimes(3);

  overlay.close();
  rtc.dispose();
  expect(fake.relayListeners.size).toBe(0);
});

it('advertises supportsIceTransportPolicy only when native exposes rtcOfferWithPolicy and forwards relay policy and network-failed closes', async () => {
  const oldBinary = runtime();
  expect(oldBinary.supportsIceTransportPolicy).toBe(false);
  const oldSession = oldBinary.create('desktop', events());
  await expect(
    oldSession.offer(
      [credentials('tls')],
      { iceTransportPolicy: 'relay' },
    ),
  ).rejects.toThrow('RTC_ICE_TRANSPORT_POLICY_UNSUPPORTED');
  oldSession.close();
  oldBinary.dispose();

  const rtcOfferWithPolicy = vi.fn(async (_id: string, _servers: unknown, _policy: string) => 'unit-relay-offer');
  fake.module.rtcOfferWithPolicy = rtcOfferWithPolicy;
  try {
    const modern = runtime();
    expect(modern.supportsIceTransportPolicy).toBe(true);
    const peerEvents = events();
    const session = modern.create('desktop', peerEvents);
    const sdp = await session.offer([credentials('tls')], { iceTransportPolicy: 'relay' });
    expect(sdp).toBe('unit-relay-offer');
    expect(rtcOfferWithPolicy).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      [credentials('tls')],
      'relay',
    );
    expect(native.rtcOffer).not.toHaveBeenCalled();

    const handle = rtcOfferWithPolicy.mock.calls[0][0];
    emit({ id: handle, type: 'closed', reason: 'network-failed' });
    expect(peerEvents.closed).toHaveBeenCalledExactlyOnceWith('network-failed');
    modern.dispose();
  } finally {
    delete fake.module.rtcOfferWithPolicy;
  }
});
