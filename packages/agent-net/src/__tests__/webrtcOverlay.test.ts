import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Endpoint, generateIdentity, type Link } from '@cindy/agent-net-core/node';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  AGENT_NET_WEBRTC_CAPABILITY,
  AGENT_NET_WEBRTC_RESPONDER_CAPABILITY,
  AgentNetWebRtcOverlay,
  DEFAULT_CLOUDFLARE_STUN_SERVERS,
  parseAgentNetRtcSignal,
  selectRelayTlsIceServers,
  stripTcpHostCandidatesFromSdp,
  validateAgentNetIceServers,
  type AgentNetIceServer,
  type AgentNetRtcOfferOptions,
  type AgentNetRtcPeerPort,
  type AgentNetRtcRetryMemory,
  type AgentNetRtcRoute,
  type AgentNetRtcRuntime,
  type AgentNetRtcSession,
  type AgentNetRtcSessionEvents,
} from '../webrtcOverlay.js';
import {
  createAgentNetRtcBridge,
  createAgentNetRtcHost,
} from '../webrtcBridge.js';
import { CoreChannel } from '../transport.js';
import { createDomAgentNetRtcRuntime } from '../webrtcDomRuntime.js';

function createLinkedRtcRuntimes(options: { oneWayDelayMs?: number; loadIceServers?: () => Promise<readonly AgentNetIceServer[]> } = {}) {
  const delayMs = options.oneWayDelayMs ?? 0;
  let offeredIce: readonly AgentNetIceServer[] = [];
  let acceptedIce: readonly AgentNetIceServer[] = [];
  let initiatorEvents: AgentNetRtcSessionEvents | null = null;
  let responderEvents: AgentNetRtcSessionEvents | null = null;
  let initiatorOpen = false;
  let responderOpen = false;
  let closed = false;
  let closeCount = 0;
  let blackholed = false;

  const deliver = (target: () => AgentNetRtcSessionEvents | null, isOpen: () => boolean, frame: Uint8Array) => {
    const copy = frame.slice();
    const run = () => {
      if (closed || blackholed || !isOpen()) return;
      target()?.datagram(copy);
    };
    if (delayMs > 0) setTimeout(run, delayMs);
    else queueMicrotask(run);
  };

  const closeBoth = (reason = 'channel-closed') => {
    if (closed) return;
    closed = true;
    closeCount += 1;
    initiatorOpen = false;
    responderOpen = false;
    initiatorEvents?.closed(reason);
    responderEvents?.closed(reason);
  };

  const initiatorRuntime: AgentNetRtcRuntime = {
    ...(options.loadIceServers ? { loadIceServers: options.loadIceServers } : {}),
    create(_id, events): AgentNetRtcSession {
      closed = false;
      initiatorEvents = events;
      return {
        async offer(iceServers) {
          offeredIce = iceServers;
          return 'v=0\r\ns=offer\r\n';
        },
        async accept() {
          throw new Error('initiator does not accept');
        },
        async answer(sdp) {
          if (!sdp.includes('answer')) throw new Error('invalid answer');
          queueMicrotask(() => {
            if (closed) return;
            initiatorOpen = true;
            responderOpen = true;
            initiatorEvents?.open();
            responderEvents?.open();
          });
        },
        send(frame) {
          if (closed || !initiatorOpen) return false;
          deliver(() => responderEvents, () => responderOpen, frame);
          return true;
        },
        close: () => closeBoth('initiator-closed'),
      };
    },
  };

  const responderRuntime: AgentNetRtcRuntime = {
    create(_id, events): AgentNetRtcSession {
      responderEvents = events;
      return {
        async offer() {
          throw new Error('responder does not offer');
        },
        async accept(sdp, iceServers) {
          if (!sdp.includes('offer')) throw new Error('invalid offer');
          acceptedIce = iceServers;
          return 'v=0\r\ns=answer\r\n';
        },
        async answer() {
          throw new Error('responder does not answer');
        },
        send(frame) {
          if (closed || !responderOpen) return false;
          deliver(() => initiatorEvents, () => initiatorOpen, frame);
          return true;
        },
        close: () => closeBoth('responder-closed'),
      };
    },
  };

  return {
    initiatorRuntime,
    responderRuntime,
    getOfferedIce: () => offeredIce,
    getAcceptedIce: () => acceptedIce,
    getCloseCount: () => closeCount,
    blackhole: (enabled = true) => { blackholed = enabled; },
    dropLink: () => closeBoth('network-failed'),
  };
}

function createRejectedOfferFixture(beforeCreate?: (events: AgentNetRtcSessionEvents) => void) {
  const overlay = new AgentNetWebRtcOverlay({
    role: 'initiator',
    now: () => Date.now(),
    runtime: {
      create(_id, events) {
        beforeCreate?.(events);
        return {
          async offer() { return 'v=0'; },
          async accept() { throw new Error('unexpected answer'); },
          async answer() { throw new Error('unexpected answer'); },
          send: () => false,
          close() {},
        };
      },
    },
  });
  const attempts = new Map<string, number[]>();
  const attach = (deviceId: string, reason?: 'capacity' | 'pending') => {
    const port: AgentNetRtcPeerPort = {
      sendControl(message) {
        const signal = parseAgentNetRtcSignal(message.rtcSignal);
        if (signal?.action !== 'offer') return;
        const times = attempts.get(deviceId) ?? [];
        times.push(Date.now());
        attempts.set(deviceId, times);
        if (reason === 'pending') return;
        queueMicrotask(() => overlay.onControl(deviceId, {
          rtcSignal: { v: 1, id: signal.id, action: 'close', reason },
        }, port));
      },
      deliverDatagram() {},
      relayRttMs: () => 50,
    };
    overlay.attachPeer(deviceId, port);
    overlay.onControl(deviceId, {
      rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY],
    }, port);
    return port;
  };
  return { overlay, attach, offers: (deviceId: string) => attempts.get(deviceId) ?? [] };
}

it('spaces sustained WebRTC failures out while keeping the first retry short', async () => {
  vi.useFakeTimers();
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const { overlay, attach, offers } = createRejectedOfferFixture();
  try {
    const start = Date.now();
    attach('phone');
    await vi.advanceTimersByTimeAsync(45_000);
    expect(offers('phone').map(at => at - start)).toEqual([0, 5_000, 45_000]);
    for (const ceiling of [80_000, 160_000, 320_000, 640_000, 900_000, 900_000]) {
      const previous = offers('phone').at(-1)!;
      const count = offers('phone').length;
      const earliest = ceiling * 0.9;
      await vi.advanceTimersByTimeAsync(previous + earliest - 1 - Date.now());
      expect(offers('phone')).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(ceiling - earliest + 1);
      expect(offers('phone')).toHaveLength(count + 1);
      expect(offers('phone').at(-1)! - previous).toBeLessThan(ceiling);
    }
    expect(overlay.send('phone', Uint8Array.of(1))).toBe(false);
  } finally {
    overlay.close();
    random.mockRestore();
    vi.useRealTimers();
  }
});

it('keeps the first negotiation retry short after the runtime was unavailable', async () => {
  vi.useFakeTimers();
  let runtimeAvailable = true;
  let firstAttempt = true;
  const { overlay, attach, offers } = createRejectedOfferFixture(events => {
    if (!runtimeAvailable) throw new Error('RTC_UNAVAILABLE');
    if (firstAttempt) {
      firstAttempt = false;
      queueMicrotask(() => {
        runtimeAvailable = false;
        events.closed('suspended');
      });
    }
  });
  try {
    attach('phone');
    await vi.advanceTimersByTimeAsync(135_000);
    expect(offers('phone')).toHaveLength(0);

    overlay.networkChanged({ resetBackoff: false });
    expect(offers('phone')).toHaveLength(0);

    runtimeAvailable = true;
    overlay.networkChanged({ resetBackoff: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(offers('phone')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(offers('phone')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(offers('phone')).toHaveLength(2);
  } finally {
    overlay.close();
    vi.useRealTimers();
  }
});

it('keeps the capacity deadline on control replay but allows explicit runtime recovery', async () => {
  vi.useFakeTimers();
  const { overlay, attach, offers } = createRejectedOfferFixture();
  try {
    const port = attach('phone', 'capacity');
    await vi.advanceTimersByTimeAsync(1_000);
    overlay.detachPeer('phone', port);
    attach('phone', 'capacity');
    await vi.advanceTimersByTimeAsync(3_999);
    expect(offers('phone')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(offers('phone')).toHaveLength(2);

    attach('phone', 'capacity');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(offers('phone')).toHaveLength(2);
    overlay.networkChanged({ resetBackoff: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(offers('phone')).toHaveLength(3);
  } finally {
    overlay.close();
    vi.useRealTimers();
  }
});

it('keeps a device cooldown through control replacement and wakes on real changes', async () => {
  vi.useFakeTimers();
  const { overlay, attach, offers } = createRejectedOfferFixture();
  try {
    const oldPort = attach('first');
    await vi.advanceTimersByTimeAsync(1_000);
    overlay.detachPeer('first', oldPort);
    attach('first');
    const currentPort = attach('first');
    attach('second');
    await vi.advanceTimersByTimeAsync(0);
    expect(offers('first')).toHaveLength(1);
    expect(offers('second')).toHaveLength(1);

    overlay.setRelayPreferred('first', true, currentPort);
    overlay.setRelayPreferred('first', false, currentPort);
    await vi.advanceTimersByTimeAsync(0);
    expect(offers('first')).toHaveLength(1);

    overlay.setDirectPreferred('first', true, currentPort);
    await vi.advanceTimersByTimeAsync(0);
    expect(offers('first')).toHaveLength(2);
    overlay.setDirectPreferred('first', true, currentPort);
    await vi.advanceTimersByTimeAsync(0);
    expect(offers('first')).toHaveLength(2);
    expect(offers('second')).toHaveLength(1);

    overlay.networkChanged();
    await vi.advanceTimersByTimeAsync(250);
    expect(offers('first')).toHaveLength(3);
    expect(offers('second')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(offers('first')).toHaveLength(4);
    expect(offers('second')).toHaveLength(3);
  } finally {
    overlay.close();
    vi.useRealTimers();
  }
});

function createSlowerThanRelayFixture() {
  const pair = createLinkedRtcRuntimes({ oneWayDelayMs: 100 });
  const initiator = new AgentNetWebRtcOverlay({
    runtime: pair.initiatorRuntime,
    role: 'initiator',
    rttHysteresisMs: 15,
    slowerRetryMs: 60_000,
    now: () => Date.now(),
  });
  const responder = new AgentNetWebRtcOverlay({
    runtime: pair.responderRuntime,
    role: 'responder',
    now: () => Date.now(),
  });
  const offerTimes: number[] = [];
  const attachBoth = () => {
    const initPort: AgentNetRtcPeerPort = {
      sendControl(msg) {
        const sig = parseAgentNetRtcSignal(msg.rtcSignal);
        if (sig?.action === 'offer') offerTimes.push(Date.now());
        responder.onControl('slower-peer', msg);
      },
      deliverDatagram() {},
      relayRttMs: () => 30,
    };
    const respPort: AgentNetRtcPeerPort = {
      sendControl: (msg) => initiator.onControl('slower-peer', msg, initPort),
      deliverDatagram() {},
      relayRttMs: () => 30,
    };
    initiator.attachPeer('slower-peer', initPort);
    responder.attachPeer('slower-peer', respPort);
  };
  return { initiator, responder, attachBoth, offerTimes };
}

it('backs off repeated slower-than-relay rejections and keeps cooldown across control replacement', async () => {
  vi.useFakeTimers();
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const { initiator, responder, attachBoth, offerTimes } = createSlowerThanRelayFixture();
  try {
    attachBoth();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(offerTimes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(58_999);
    expect(offerTimes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(offerTimes).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(1_000);
    attachBoth();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(offerTimes).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(offerTimes).toHaveLength(3);

    for (const ceiling of [240_000, 480_000, 900_000]) {
      const prevCount = offerTimes.length;
      const prevAt = offerTimes.at(-1)!;
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(prevAt + ceiling * 0.9 - 1 - Date.now());
      expect(offerTimes).toHaveLength(prevCount);
      await vi.advanceTimersByTimeAsync(ceiling * 0.1 + 1_000);
      expect(offerTimes).toHaveLength(prevCount + 1);
    }

    await vi.advanceTimersByTimeAsync(1_000);
    const beforeWake = offerTimes.length;
    initiator.networkChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(offerTimes).toHaveLength(beforeWake + 1);
  } finally {
    initiator.close();
    responder.close();
    random.mockRestore();
    vi.useRealTimers();
  }
});

it('keeps the slow-path deadline when replacing control during an in-flight retry', async () => {
  vi.useFakeTimers();
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const { initiator, responder, attachBoth, offerTimes } = createSlowerThanRelayFixture();
  try {
    attachBoth();
    await vi.advanceTimersByTimeAsync(0);
    for (let attempt = 1; attempt <= 6; attempt++) {
      expect(offerTimes).toHaveLength(attempt);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersToNextTimerAsync();
    }
    expect(offerTimes).toHaveLength(7);
    attachBoth();
    await vi.advanceTimersByTimeAsync(899_999);
    expect(offerTimes).toHaveLength(7);
    await vi.advanceTimersByTimeAsync(1);
    expect(offerTimes).toHaveLength(8);
    await vi.advanceTimersByTimeAsync(810_000);
    expect(offerTimes).toHaveLength(8);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(offerTimes).toHaveLength(9);
  } finally {
    initiator.close();
    responder.close();
    random.mockRestore();
    vi.useRealTimers();
  }
});

it.each([false, true])('keeps the capacity deadline during an in-flight retry (prior negotiation failure: %s)', async priorFailure => {
  vi.useFakeTimers();
  const { overlay, attach, offers } = createRejectedOfferFixture();
  try {
    if (priorFailure) {
      attach('phone');
      await vi.advanceTimersByTimeAsync(0);
    }
    attach('phone', 'capacity');
    if (priorFailure) await vi.advanceTimersByTimeAsync(5_000);
    for (const delay of [5_000, 10_000, 20_000, 40_000]) {
      await vi.advanceTimersByTimeAsync(delay);
    }
    const rejections = priorFailure ? 6 : 5;
    expect(offers('phone')).toHaveLength(rejections);
    attach('phone', 'pending');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(offers('phone')).toHaveLength(rejections + 1);

    attach('phone', 'capacity');
    for (const count of [rejections + 1, rejections + 2]) {
      await vi.advanceTimersByTimeAsync(59_999);
      expect(offers('phone')).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(1);
      expect(offers('phone')).toHaveLength(count + 1);
    }
  } finally {
    overlay.close();
    vi.useRealTimers();
  }
});

it('treats async RTC_UNAVAILABLE offer failures as runtime backoff rather than negotiation failures', async () => {
  vi.useFakeTimers();
  let backgrounded = true;
  const offerCalls: number[] = [];
  const overlay = new AgentNetWebRtcOverlay({
    role: 'initiator',
    now: () => Date.now(),
    runtime: {
      create() {
        return {
          async offer() {
            if (backgrounded) throw new Error('RTC_UNAVAILABLE');
            return 'v=0';
          },
          async accept() { throw new Error('unexpected'); },
          async answer() { throw new Error('unexpected'); },
          send: () => false,
          close() {},
        };
      },
    },
  });
  const port: AgentNetRtcPeerPort = {
    sendControl(message) {
      const signal = parseAgentNetRtcSignal(message.rtcSignal);
      if (signal?.action !== 'offer') return;
      offerCalls.push(Date.now());
      queueMicrotask(() => overlay.onControl('phone', {
        rtcSignal: { v: 1, id: signal.id, action: 'close' },
      }, port));
    },
    deliverDatagram() {},
    relayRttMs: () => 50,
  };
  try {
    overlay.attachPeer('phone', port);
    overlay.onControl('phone', {
      rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY],
    }, port);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(offerCalls).toHaveLength(0);

    overlay.networkChanged({ resetBackoff: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(offerCalls).toHaveLength(0);

    backgrounded = false;
    overlay.networkChanged({ resetBackoff: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(offerCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(offerCalls).toHaveLength(1);
    overlay.networkChanged({ resetBackoff: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(offerCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(offerCalls).toHaveLength(2);
  } finally {
    overlay.close();
    vi.useRealTimers();
  }
});

describe('validateAgentNetIceServers', () => {
  it('accepts Cloudflare STUN/TURN (UDP/TCP/TLS 443) and Cindy official hosts', () => {
    const valid = validateAgentNetIceServers([
      { urls: ['stun:stun.cloudflare.com:3478'] },
      {
        urls: [
          'turn:turn.cloudflare.com:3478?transport=udp',
          'turn:turn.cloudflare.com:443?transport=udp',
          'turn:turn.cloudflare.com:3478?transport=tcp',
          'turn:turn.cloudflare.com:80?transport=tcp',
          'turns:turn.cloudflare.com:5349?transport=tcp',
          'turns:turn.cloudflare.com:443?transport=tcp',
        ],
        username: 'u-123',
        credential: 'c-456',
      },
      { urls: ['stun:agent-net-stun.cindy.app:3479'] },
    ]);
    expect(valid).toHaveLength(3);
    expect(valid[1]!.urls).toHaveLength(6);
  });

  it('rejects arbitrary domains, raw IP literals, missing TURN credentials, and invalid STUN query params', () => {
    expect(validateAgentNetIceServers([{ urls: ['stun:evil.example.com:3478'] }])).toEqual([]);
    expect(validateAgentNetIceServers([{ urls: ['stun:192.168.1.1:3478'] }])).toEqual([]);
    expect(validateAgentNetIceServers([{ urls: ['stun:stun.cloudflare.com:3478?transport=udp'] }])).toEqual([]);
    expect(validateAgentNetIceServers([{ urls: ['turn:turn.cloudflare.com:3478?transport=udp'] }])).toEqual([]);
    expect(validateAgentNetIceServers([{ urls: ['turns:turn.cloudflare.com:443?transport=udp'], username: 'u', credential: 'c' }])).toEqual([]);
    expect(validateAgentNetIceServers([{ urls: ['http://turn.cloudflare.com:443'] }])).toEqual([]);
  });

  it('sanitizes invalid peer iceServers inside offer signals while preserving valid SDP', () => {
    const parsed = parseAgentNetRtcSignal({
      v: 1,
      id: 'rtc-1',
      action: 'offer',
      sdp: 'v=0\r\n',
      iceServers: [{ urls: ['stun:10.0.0.1:3478'] }],
    });
    expect(parsed).toEqual({ v: 1, id: 'rtc-1', action: 'offer', sdp: 'v=0\r\n' });
  });

  it('keeps legacy and unknown refusal reasons as plain RTC closes', () => {
    const close = { v: 1, id: 'rtc-1', action: 'close' };
    expect(parseAgentNetRtcSignal(close)).toEqual(close);
    expect(parseAgentNetRtcSignal({ ...close, reason: 'unknown' })).toEqual(close);
    const capacityDecline = { ...close, reason: 'capacity' };
    expect(parseAgentNetRtcSignal(capacityDecline)).toEqual(capacityDecline);
  });
});

describe('CoreChannel direct stall hold', () => {
  function setup(retryDelay?: number) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] });
    const { initiatorRuntime } = createLinkedRtcRuntimes();
    const overlay = new AgentNetWebRtcOverlay({
      runtime: initiatorRuntime,
      role: 'initiator',
      retryMemory: retryDelay ? new Map([['peer', { failures: 1, negotiationFailures: 1, retryAt: performance.now() + retryDelay }]]) : undefined,
    });
    const relay = { link: 1 };
    const offers: string[] = [];
    let direct = true;
    const connection = Object.assign(new EventEmitter(), {
      closed: false,
      remotePublicKey: Buffer.alloc(32, 1),
      openStream: () => ({
        onPartialRevoke() {},
        write(bytes: Uint8Array) {
          const line = Buffer.from(bytes).toString();
          if (line.startsWith('{') && JSON.parse(line).rtcSignal?.action === 'offer') offers.push(line);
        },
      }),
      peerAddress: () => direct ? { address: '198.51.100.1', port: 41000 } : relay,
      stats: () => null,
      probe() {},
      measure() {},
      setPreferRelay: vi.fn(),
    });
    const channel = new CoreChannel(
      connection as unknown as ConstructorParameters<typeof CoreChannel>[0],
      [], 10_000, () => true, false, () => relay, () => 'udp', overlay, 'peer', () => {},
    );
    const close = () => {
      if (connection.closed) return;
      connection.closed = true;
      connection.emit('close');
    };
    onTestFinished(() => {
      close();
      overlay.close();
      vi.useRealTimers();
    });
    const setDirect = (value: boolean) => {
      direct = value;
      channel.syncUnderlyingDirectUdp(channel.underlyingPath());
    };
    channel.onAdopted();
    setDirect(true);
    const stream = Object.assign(new EventEmitter(), { id: 80 });
    connection.emit('stream', stream);
    const rtc = [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY];
    stream.emit('data', Buffer.from('C' + JSON.stringify({ rtc }) + '\n'));
    const peerPreference = (pathPreference: string) => stream.emit('data', Buffer.from(JSON.stringify({ pathPreference }) + '\n'));
    const stall = () => {
      channel.directStalled();
      expect(connection.setPreferRelay).toHaveBeenLastCalledWith(true);
      setDirect(false);
    };
    return { channel, connection, overlay, offers, peerPreference, rtc, stall, setDirect, close };
  }

  it('waits for the 2.5s direct UDP fallback grace before offering on ordinary fallback', async () => {
    const { setDirect, offers } = setup();
    setDirect(false);
    await vi.advanceTimersByTimeAsync(2_499);
    expect(offers).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(offers).toHaveLength(1);
  });

  it.each(['quiet', 'control during hold'])('offers once on release with %s', async scenario => {
    const { channel, connection, overlay, offers, peerPreference, stall } = setup();
    stall();
    if (scenario !== 'quiet') peerPreference('auto');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(offers).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2);
    expect(connection.setPreferRelay).toHaveBeenLastCalledWith(false);
    expect(offers).toHaveLength(1);
    channel.onLocalNetworkChanged();
    overlay.networkChanged();
    peerPreference('auto');
    await vi.advanceTimersByTimeAsync(500);
    expect(offers).toHaveLength(1);
  });

  it('keeps the remaining retry delay and starts only one attempt', async () => {
    const { stall, offers, overlay } = setup(40_000);
    stall();
    await vi.advanceTimersByTimeAsync(30_001);
    overlay.networkChanged({ resetBackoff: false });
    await vi.advanceTimersByTimeAsync(9_998);
    expect(offers).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(501);
    expect(offers).toHaveLength(1);
  });

  it.each(['local relay', 'peer relay', 'direct restored', 'closed'])('does not offer after %s', async scenario => {
    const { stall, channel, offers, peerPreference, setDirect, close } = setup();
    stall();
    if (scenario === 'local relay') channel.setPathPreference('relay');
    if (scenario === 'peer relay') peerPreference('relay');
    if (scenario === 'direct restored') setDirect(true);
    if (scenario === 'closed') close();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(offers).toHaveLength(0);
  });

  it('cannot release the replacement port from the old channel', async () => {
    const { stall, overlay, rtc } = setup();
    stall();
    const port = { sendControl: vi.fn(), deliverDatagram() {}, relayRttMs: () => null };
    overlay.attachPeer('peer', port);
    overlay.setRelayPreferred('peer', true, port);
    overlay.onControl('peer', { rtc }, port);
    port.sendControl.mockClear();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(port.sendControl).not.toHaveBeenCalled();
    overlay.setRelayPreferred('peer', false, port);
    await vi.advanceTimersByTimeAsync(1);
    expect(port.sendControl).toHaveBeenCalledTimes(1);
  });
});

describe('AgentNetWebRtcOverlay', () => {
  it('never sends rtcSignal offers to legacy peers that do not advertise webrtc-datagram-v1', async () => {
    const pair = createLinkedRtcRuntimes();
    const browserOverlay = new AgentNetWebRtcOverlay({ runtime: pair.initiatorRuntime, role: 'initiator' });
    const sentControls: Record<string, unknown>[] = [];

    browserOverlay.attachPeer('legacy-desktop', {
      sendControl: (m) => sentControls.push(m),
      deliverDatagram: () => {},
      relayRttMs: () => 500,
    });

    browserOverlay.onControl('legacy-desktop', { candidates: [], session: ['agent-net-session-v1'] });
    await Promise.resolve();

    expect(sentControls).toEqual([{ rtc: [AGENT_NET_WEBRTC_CAPABILITY] }]);
    expect(browserOverlay.isActive('legacy-desktop')).toBe(false);
    expect(browserOverlay.send('legacy-desktop', Uint8Array.of(1, 2, 3))).toBe(false);
    browserOverlay.close();
  });

  it('negotiates E2EE WebRTC DataChannel, verifies RTT faster than Relay, routes datagrams both ways, and fails over cleanly', async () => {
    let clock = 1_000;
    const turnConfig: AgentNetIceServer[] = [
      { urls: ['stun:stun.cloudflare.com:3478'] },
      { urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'u1', credential: 'p1' },
    ];
    const pair = createLinkedRtcRuntimes({
      oneWayDelayMs: 5,
      loadIceServers: async () => turnConfig,
    });
    const browserOverlay = new AgentNetWebRtcOverlay({
      runtime: pair.initiatorRuntime,
      role: 'initiator',
      now: () => {
        clock += 5;
        return clock;
      },
    });
    const desktopOverlay = new AgentNetWebRtcOverlay({
      runtime: pair.responderRuntime,
      role: 'responder',
    });

    const browserReceived: Uint8Array[] = [];
    const desktopReceived: Uint8Array[] = [];
    const desktopActiveEvents: boolean[] = [];

    browserOverlay.attachPeer('siena', {
      sendControl: (msg) => desktopOverlay.onControl('browser-1', msg),
      deliverDatagram: (d) => browserReceived.push(d),
      relayRttMs: () => 520,
    });
    desktopOverlay.attachPeer('browser-1', {
      sendControl: (msg) => browserOverlay.onControl('siena', msg),
      deliverDatagram: (d) => desktopReceived.push(d),
      relayRttMs: () => 520,
      onActiveChanged: (active) => desktopActiveEvents.push(active),
    });

    await vi.waitFor(() => {
      expect(browserOverlay.isActive('siena')).toBe(true);
      expect(desktopOverlay.isActive('browser-1')).toBe(true);
    });

    expect(pair.getOfferedIce()).toEqual(turnConfig);
    expect(pair.getAcceptedIce()).toEqual(turnConfig);
    expect(browserOverlay.rttMs('siena')).not.toBeNull();
    expect(desktopActiveEvents).toContain(true);

    expect(browserOverlay.send('siena', Uint8Array.of(9, 8, 7))).toBe(true);
    expect(desktopOverlay.send('browser-1', Uint8Array.of(4, 5, 6))).toBe(true);
    await vi.waitFor(() => {
      expect(desktopReceived).toEqual([Uint8Array.of(9, 8, 7)]);
      expect(browserReceived).toEqual([Uint8Array.of(4, 5, 6)]);
    });

    pair.dropLink();
    expect(browserOverlay.isActive('siena')).toBe(false);
    expect(desktopOverlay.isActive('browser-1')).toBe(false);
    expect(browserOverlay.send('siena', Uint8Array.of(1))).toBe(false);
    expect(desktopOverlay.send('browser-1', Uint8Array.of(2))).toBe(false);
    expect(desktopActiveEvents[desktopActiveEvents.length - 1]).toBe(false);

    browserOverlay.close();
    desktopOverlay.close();
  });

  it('establishes a fresh Noise connection over relay while the old RTC path silently drops packets', async () => {
    const corePath = createRequire(import.meta.url).resolve('@cindy/agent-net-core/prebuilt/core.wasm');
    const module = await WebAssembly.compile(readFileSync(corePath));
    vi.useFakeTimers();
    const pair = createLinkedRtcRuntimes({ oneWayDelayMs: 1 });
    const initiator = new AgentNetWebRtcOverlay({ runtime: pair.initiatorRuntime, role: 'initiator' });
    const responder = new AgentNetWebRtcOverlay({ runtime: pair.responderRuntime, role: 'responder' });
    const options = { udp: false, prologue: 'rtc-reconnect', module };
    const phone = await Endpoint.create({ ...options, identity: generateIdentity() });
    const host = await Endpoint.create({ ...options, identity: generateIdentity(), accept: { admit: () => true } });
    try {
      let hostLink: Link;
      const phoneLink = phone.createLink(packet => {
        if (!initiator.send('host', packet)) queueMicrotask(() => hostLink.deliver(packet));
      });
      hostLink = host.createLink(packet => {
        if (!responder.send('phone', packet)) queueMicrotask(() => phoneLink.deliver(packet));
      });
      const received = vi.fn();
      initiator.attachPeer('host', { sendControl: m => responder.onControl('phone', m),
        deliverDatagram: d => phoneLink.deliver(d), relayRttMs: () => 250 });
      responder.attachPeer('phone', { sendControl: m => initiator.onControl('host', m),
        deliverDatagram: received, relayRttMs: () => 250 });
      await vi.advanceTimersByTimeAsync(100);
      expect(initiator.isActive('host')).toBe(true);
      expect(responder.isActive('phone')).toBe(true);
      const data = Uint8Array.of(0x84);
      expect(initiator.send('host', data)).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(received).toHaveBeenCalledWith(data);
      for (const type of [0x81, 0x82, 0x83]) {
        expect(initiator.send('host', Uint8Array.of(type))).toBe(false);
      }
      pair.blackhole();
      expect(responder.send('phone', Uint8Array.of(0x83))).toBe(false);
      const connection = phone.connect(host.publicKey, phoneLink.address);
      await vi.advanceTimersByTimeAsync(50);
      expect(connection.established).toBe(true);
      expect(initiator.isActive('host')).toBe(true);
      expect(responder.isActive('phone')).toBe(true);
    } finally {
      initiator.close();
      responder.close();
      await Promise.all([phone.close(), host.close()]);
      vi.useRealTimers();
    }
  });

  it('stays on Relay and closes TURN session when WebRTC RTT is materially slower than Relay (e.g. CN-CN symmetric NAT)', async () => {
    let clock = 1_000;
    const pair = createLinkedRtcRuntimes({ oneWayDelayMs: 5 });
    const browserOverlay = new AgentNetWebRtcOverlay({
      runtime: pair.initiatorRuntime,
      role: 'initiator',
      rttHysteresisMs: 15,
      now: () => clock,
    });
    const desktopOverlay = new AgentNetWebRtcOverlay({
      runtime: pair.responderRuntime,
      role: 'responder',
    });

    const origCreate = pair.initiatorRuntime.create;
    pair.initiatorRuntime.create = (id, events) => {
      const session = origCreate(id, events);
      const origSend = session.send.bind(session);
      session.send = (frame) => {
        if (frame[0] === 0x01) clock += 180;
        return origSend(frame);
      };
      return session;
    };

    browserOverlay.attachPeer('cn-desktop', {
      sendControl: (msg) => desktopOverlay.onControl('cn-browser', msg),
      deliverDatagram: () => {},
      relayRttMs: () => 35,
    });
    desktopOverlay.attachPeer('cn-browser', {
      sendControl: (msg) => browserOverlay.onControl('cn-desktop', msg),
      deliverDatagram: () => {},
      relayRttMs: () => 35,
    });

    await vi.waitFor(() => {
      expect(pair.getCloseCount()).toBeGreaterThanOrEqual(1);
    });

    expect(browserOverlay.isActive('cn-desktop')).toBe(false);
    expect(desktopOverlay.isActive('cn-browser')).toBe(false);
    expect(browserOverlay.send('cn-desktop', Uint8Array.of(1, 2))).toBe(false);

    browserOverlay.close();
    desktopOverlay.close();
  });

  it('does not send offers between two initiator browsers (requires webrtc-responder-v1)', async () => {
    const pair = createLinkedRtcRuntimes();
    const browserA = new AgentNetWebRtcOverlay({ runtime: pair.initiatorRuntime, role: 'initiator' });
    const browserB = new AgentNetWebRtcOverlay({ runtime: pair.initiatorRuntime, role: 'initiator' });
    const signalsA: Record<string, unknown>[] = [];
    const signalsB: Record<string, unknown>[] = [];

    browserA.attachPeer('b', {
      sendControl: (m) => { signalsA.push(m); browserB.onControl('a', m); },
      deliverDatagram: () => {},
      relayRttMs: () => 200,
    });
    browserB.attachPeer('a', {
      sendControl: (m) => { signalsB.push(m); browserA.onControl('b', m); },
      deliverDatagram: () => {},
      relayRttMs: () => 200,
    });
    await Promise.resolve();

    expect(signalsA).toEqual([{ rtc: [AGENT_NET_WEBRTC_CAPABILITY] }]);
    expect(signalsB).toEqual([{ rtc: [AGENT_NET_WEBRTC_CAPABILITY] }]);
    expect(browserA.isActive('b')).toBe(false);
    browserA.close();
    browserB.close();
  });

  it('declines with a plain close when the responder runtime is unavailable', () => {
    const fullRuntime: AgentNetRtcRuntime = {
      create() { throw new Error('RTC_RUNTIME_UNAVAILABLE'); },
    };
    const responder = new AgentNetWebRtcOverlay({ runtime: fullRuntime, role: 'responder' });
    const sent: Record<string, unknown>[] = [];
    responder.attachPeer('browser-1', {
      sendControl: (m) => sent.push(m),
      deliverDatagram: () => {},
      relayRttMs: () => 100,
    });

    expect(() =>
      responder.onControl('browser-1', {
        rtcSignal: { v: 1, id: 'rtc-full', action: 'offer', sdp: 'v=0\r\n' },
      }),
    ).not.toThrow();
    expect(sent).toContainEqual({ rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
    expect(sent).toContainEqual({ rtcSignal: { v: 1, id: 'rtc-full', action: 'close' } });
    responder.close();
  });

  it('honors relay path preference before and during active WebRTC and avoids path events on RTT-only updates', async () => {
    const pair = createLinkedRtcRuntimes({ oneWayDelayMs: 5 });
    let pingCount = 0;
    const origCreate = pair.initiatorRuntime.create;
    pair.initiatorRuntime.create = (id, events) => {
      const s = origCreate(id, events);
      const origSend = s.send.bind(s);
      s.send = (frame) => {
        if (frame[0] === 0x01) pingCount += 1;
        return origSend(frame);
      };
      return s;
    };
    let clock = 1_000;
    const browserOverlay = new AgentNetWebRtcOverlay({
      runtime: pair.initiatorRuntime,
      role: 'initiator',
      pingIntervalMs: 30,
      now: () => { clock += 5; return clock; },
    });
    const desktopOverlay = new AgentNetWebRtcOverlay({
      runtime: pair.responderRuntime,
      role: 'responder',
    });

    const browserActiveTransitions: Array<{ active: boolean; route: AgentNetRtcRoute | null }> = [];
    browserOverlay.attachPeer('siena', {
      sendControl: (m) => desktopOverlay.onControl('b1', m),
      deliverDatagram: () => {},
      relayRttMs: () => 400,
      onActiveChanged: (active, _rtt, route) => browserActiveTransitions.push({ active, route }),
    });
    desktopOverlay.attachPeer('b1', {
      sendControl: (m) => browserOverlay.onControl('siena', m),
      deliverDatagram: () => {},
      relayRttMs: () => 400,
    });

    await vi.waitFor(() => expect(browserOverlay.isActive('siena')).toBe(true));
    await vi.waitFor(() => expect(pingCount).toBeGreaterThanOrEqual(3));
    expect(browserActiveTransitions).toEqual([{ active: true, route: 'direct' }]);

    desktopOverlay.setRelayPreferred('b1', true);
    expect(desktopOverlay.isActive('b1')).toBe(false);
    await vi.waitFor(() => expect(browserOverlay.isActive('siena')).toBe(false));
    expect(browserActiveTransitions).toEqual([
      { active: true, route: 'direct' },
      { active: false, route: null },
    ]);

    browserOverlay.close();
    desktopOverlay.close();
  });

  it.each(['single-pong', 'healthy', 'forced-direct', 'route-change', 'single-sample', 'long-gap'] as const)(
    'requires a repeatable high-latency route before switching traffic (%s)',
    async scenario => {
      vi.useFakeTimers();
      const pair = createLinkedRtcRuntimes({ oneWayDelayMs: 125 });
      const logs: string[] = [];
      const activations: boolean[] = [];
      let changeRoute: ((route: AgentNetRtcRoute) => void) | undefined;
      const initiator = new AgentNetWebRtcOverlay({
        role: 'initiator',
        runtime: { create(id, events) {
          changeRoute = events.routeChanged;
          return pair.initiatorRuntime.create(id, events);
        } },
        verifySamples: scenario === 'single-sample' ? 1 : 3,
        onLog: (_, message) => logs.push(message),
      });
      const responder = new AgentNetWebRtcOverlay({ role: 'responder', runtime: pair.responderRuntime });
      try {
        initiator.attachPeer('host', {
          sendControl: m => responder.onControl('phone', m),
          deliverDatagram() {},
          relayRttMs: () => 390,
          isDirectPreferred: () => scenario === 'forced-direct',
          onActiveChanged: active => activations.push(active),
        });
        responder.attachPeer('phone', {
          sendControl: m => initiator.onControl('host', m),
          deliverDatagram() {},
          relayRttMs: () => 390,
        });
        await vi.advanceTimersByTimeAsync(251);
        const early = scenario === 'forced-direct' || scenario === 'single-sample';
        expect(initiator.send('host', Uint8Array.of(1, 2, 3))).toBe(early);
        if (scenario === 'single-pong' || scenario === 'single-sample') {
          pair.blackhole();
          await vi.advanceTimersByTimeAsync(8498);
          expect(initiator.isActive('host')).toBe(early);
          await vi.advanceTimersByTimeAsync(1);
          expect(initiator.isActive('host')).toBe(false);
          await vi.advanceTimersByTimeAsync(6250);
          expect(activations).toEqual(early ? [true, false] : []);
          if (!early) expect(logs).toContainEqual(expect.stringContaining('stage=verify samples=1'));
        } else {
          if (scenario === 'long-gap') {
            pair.blackhole();
            await vi.advanceTimersByTimeAsync(3500);
            pair.blackhole(false);
            await vi.advanceTimersByTimeAsync(500);
            expect(initiator.isActive('host')).toBe(false);
          }
          if (scenario === 'route-change') {
            await vi.advanceTimersByTimeAsync(350);
            changeRoute?.('turn');
            await vi.advanceTimersByTimeAsync(150);
            expect(initiator.isActive('host')).toBe(false);
          }
          await vi.advanceTimersByTimeAsync(500);
          expect(initiator.webrtcRoute('host')).toBe(scenario === 'route-change' ? 'turn' : 'direct');
          expect(initiator.rttMs('host')).toBe(250);
          expect(initiator.send('host', Uint8Array.of(1, 2, 3))).toBe(true);
          expect(activations).toEqual([true]);
        }
      } finally {
        initiator.close();
        responder.close();
        vi.useRealTimers();
      }
    },
  );

  it('falls back on keepalive pong timeout even if unrelated inbound data keeps arriving (one-way failure)', async () => {
    const pair = createLinkedRtcRuntimes({ oneWayDelayMs: 2 });
    let dropOutboundPings = false;
    let clock = 1_000;
    const origCreate = pair.initiatorRuntime.create;
    pair.initiatorRuntime.create = (id, events) => {
      const s = origCreate(id, events);
      const origSend = s.send.bind(s);
      s.send = (frame) => {
        if (dropOutboundPings && frame[0] === 0x01) return true;
        return origSend(frame);
      };
      return s;
    };

    const browserOverlay = new AgentNetWebRtcOverlay({
      runtime: pair.initiatorRuntime,
      role: 'initiator',
      pingIntervalMs: 40,
      pingTimeoutMs: 60,
      now: () => { clock += 5; return clock; },
    });
    const desktopOverlay = new AgentNetWebRtcOverlay({ runtime: pair.responderRuntime, role: 'responder' });

    browserOverlay.attachPeer('siena', {
      sendControl: (m) => desktopOverlay.onControl('b1', m),
      deliverDatagram: () => {},
      relayRttMs: () => 400,
    });
    desktopOverlay.attachPeer('b1', {
      sendControl: (m) => browserOverlay.onControl('siena', m),
      deliverDatagram: () => {},
      relayRttMs: () => 400,
    });

    await vi.waitFor(() => expect(browserOverlay.isActive('siena')).toBe(true));
    dropOutboundPings = true;
    const spam = setInterval(() => { desktopOverlay.send('b1', Uint8Array.of(1, 2, 3)); }, 15);
    try {
      await vi.waitFor(() => expect(browserOverlay.isActive('siena')).toBe(false), { timeout: 500 });
    } finally {
      clearInterval(spam);
      browserOverlay.close();
      desktopOverlay.close();
    }
  });

  it('backs off exponentially across short-lived active flaps and resets immediately on networkChanged', async () => {
    vi.useFakeTimers();
    try {
      const pair = createLinkedRtcRuntimes({ oneWayDelayMs: 5 });
      let offerCount = 0;
      const countingInitiatorRuntime: AgentNetRtcRuntime = {
        create(id, events) {
          const inner = pair.initiatorRuntime.create(id, events);
          return {
            async offer(iceServers) {
              offerCount += 1;
              return inner.offer(iceServers);
            },
            accept: (sdp, ice) => inner.accept(sdp, ice),
            answer: (sdp) => inner.answer(sdp),
            send: (frame) => inner.send(frame),
            close: () => inner.close(),
          };
        },
      };

      const initiator = new AgentNetWebRtcOverlay({
        runtime: countingInitiatorRuntime,
        role: 'initiator',
        pingIntervalMs: 5_000,
        pingTimeoutMs: 3_500,
        retryBaseMs: 5_000,
        retryMaxMs: 60_000,
        stableResetMs: 30_000,
      });
      const responder = new AgentNetWebRtcOverlay({
        runtime: pair.responderRuntime,
        role: 'responder',
        pingIntervalMs: 5_000,
        pingTimeoutMs: 3_500,
      });

      initiator.attachPeer('peer-flap', {
        sendControl: (m) => responder.onControl('peer-flap', m),
        deliverDatagram: () => {},
        relayRttMs: () => 500,
      });
      responder.attachPeer('peer-flap', {
        sendControl: (m) => initiator.onControl('peer-flap', m),
        deliverDatagram: () => {},
        relayRttMs: () => 500,
      });

      await vi.advanceTimersByTimeAsync(20);
      expect(offerCount).toBe(1);
      expect(initiator.isActive('peer-flap')).toBe(true);

      for (const [idx, expectedDelayMs] of [5_000, 10_000, 20_000, 40_000, 60_000].entries()) {
        const expectedOffersBeforeRetry = idx + 1;
        await vi.advanceTimersByTimeAsync(8_000);
        expect(initiator.isActive('peer-flap')).toBe(true);
        pair.dropLink();
        expect(initiator.isActive('peer-flap')).toBe(false);

        await vi.advanceTimersByTimeAsync(expectedDelayMs - 1);
        expect(offerCount).toBe(expectedOffersBeforeRetry);

        await vi.advanceTimersByTimeAsync(21);
        expect(offerCount).toBe(expectedOffersBeforeRetry + 1);
        expect(initiator.isActive('peer-flap')).toBe(true);
      }

      await vi.advanceTimersByTimeAsync(8_000);
      pair.dropLink();
      expect(initiator.isActive('peer-flap')).toBe(false);
      const offersBeforeNetChange = offerCount;
      initiator.networkChanged();
      await vi.advanceTimersByTimeAsync(20);
      expect(offerCount).toBe(offersBeforeNetChange + 1);
      expect(initiator.isActive('peer-flap')).toBe(true);

      await vi.advanceTimersByTimeAsync(8_000);
      pair.dropLink();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(offerCount).toBe(offersBeforeNetChange + 1);
      await vi.advanceTimersByTimeAsync(21);
      expect(offerCount).toBe(offersBeforeNetChange + 2);
      expect(initiator.isActive('peer-flap')).toBe(true);

      initiator.close();
      responder.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('resets retry backoff only after a keepalive pong confirms stableResetMs of active health', async () => {
    vi.useFakeTimers();
    try {
      const pair = createLinkedRtcRuntimes({ oneWayDelayMs: 5 });
      let offerCount = 0;
      let dropTraffic = false;
      const gatedInitiatorRuntime: AgentNetRtcRuntime = {
        create(id, events) {
          const inner = pair.initiatorRuntime.create(id, events);
          return {
            async offer(iceServers) {
              offerCount += 1;
              return inner.offer(iceServers);
            },
            accept: (sdp, ice) => inner.accept(sdp, ice),
            answer: (sdp) => inner.answer(sdp),
            send: (frame) => (dropTraffic ? true : inner.send(frame)),
            close: () => inner.close(),
          };
        },
      };

      const initiator = new AgentNetWebRtcOverlay({
        runtime: gatedInitiatorRuntime,
        role: 'initiator',
        pingIntervalMs: 5_000,
        pingTimeoutMs: 3_500,
        retryBaseMs: 5_000,
        retryMaxMs: 60_000,
        stableResetMs: 30_000,
      });
      const responder = new AgentNetWebRtcOverlay({
        runtime: pair.responderRuntime,
        role: 'responder',
        pingIntervalMs: 5_000,
        pingTimeoutMs: 3_500,
      });

      initiator.attachPeer('peer-stable', {
        sendControl: (m) => responder.onControl('peer-stable', m),
        deliverDatagram: () => {},
        relayRttMs: () => 500,
      });
      responder.attachPeer('peer-stable', {
        sendControl: (m) => initiator.onControl('peer-stable', m),
        deliverDatagram: () => {},
        relayRttMs: () => 500,
      });

      await vi.advanceTimersByTimeAsync(20);
      expect(offerCount).toBe(1);
      expect(initiator.isActive('peer-stable')).toBe(true);

      await vi.advanceTimersByTimeAsync(8_000);
      pair.dropLink();
      await vi.advanceTimersByTimeAsync(5_020);
      expect(offerCount).toBe(2);
      expect(initiator.isActive('peer-stable')).toBe(true);

      await vi.advanceTimersByTimeAsync(8_000);
      pair.dropLink();
      await vi.advanceTimersByTimeAsync(10_020);
      expect(offerCount).toBe(3);
      expect(initiator.isActive('peer-stable')).toBe(true);

      await vi.advanceTimersByTimeAsync(26_000);
      expect(initiator.isActive('peer-stable')).toBe(true);
      dropTraffic = true;
      await vi.advanceTimersByTimeAsync(7_489);
      expect(initiator.isActive('peer-stable')).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(initiator.isActive('peer-stable')).toBe(false);

      dropTraffic = false;
      await vi.advanceTimersByTimeAsync(19_999);
      expect(offerCount).toBe(3);
      await vi.advanceTimersByTimeAsync(21);
      expect(offerCount).toBe(4);
      expect(initiator.isActive('peer-stable')).toBe(true);

      await vi.advanceTimersByTimeAsync(30_050);
      expect(initiator.isActive('peer-stable')).toBe(true);
      pair.dropLink();
      expect(initiator.isActive('peer-stable')).toBe(false);

      await vi.advanceTimersByTimeAsync(4_999);
      expect(offerCount).toBe(4);
      await vi.advanceTimersByTimeAsync(21);
      expect(offerCount).toBe(5);
      expect(initiator.isActive('peer-stable')).toBe(true);

      initiator.close();
      responder.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs responder active once across 150 ms echo and early datagrams while refreshing watchdog', async () => {
    vi.useFakeTimers();
    try {
      const pair = createLinkedRtcRuntimes({ oneWayDelayMs: 5 });
      const responderLogs: Array<{ level: 'info' | 'warn'; message: string }> = [];
      const initiator = new AgentNetWebRtcOverlay({
        runtime: pair.initiatorRuntime,
        role: 'initiator',
        pingIntervalMs: 60_000,
        pingTimeoutMs: 10_000,
        retryBaseMs: 60_000,
      });
      const responder = new AgentNetWebRtcOverlay({
        runtime: pair.responderRuntime,
        role: 'responder',
        pingIntervalMs: 1_000,
        pingTimeoutMs: 1_000,
        onLog: (level, message) => responderLogs.push({ level, message }),
      });

      initiator.attachPeer('peer-echo', {
        sendControl: (m) => responder.onControl('peer-echo', m),
        deliverDatagram: () => {},
        relayRttMs: () => 200,
      });
      responder.attachPeer('peer-echo', {
        sendControl: (m) => initiator.onControl('peer-echo', m),
        deliverDatagram: () => {},
        relayRttMs: () => 200,
      });

      await vi.advanceTimersByTimeAsync(250);
      expect(responder.isActive('peer-echo')).toBe(true);
      const activeLogs = () =>
        responderLogs.filter((entry) => entry.message.includes('responder active'));
      expect(activeLogs()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(2_850);
      expect(responder.isActive('peer-echo')).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(responder.isActive('peer-echo')).toBe(false);
      expect(activeLogs()).toHaveLength(1);

      initiator.close();
      responder.close();

      let earlyEvents: AgentNetRtcSessionEvents | null = null;
      const earlyRuntime: AgentNetRtcRuntime = {
        create(_id, events): AgentNetRtcSession {
          earlyEvents = events;
          return {
            async offer() { return 'v=0\r\n'; },
            async accept() {
              queueMicrotask(() => events.open({ route: 'turn' }));
              return 'v=0\r\n';
            },
            async answer() {},
            send: () => true,
            close: () => events.closed('closed'),
          };
        },
      };
      const earlyLogs: string[] = [];
      const earlyResponder = new AgentNetWebRtcOverlay({
        runtime: earlyRuntime,
        role: 'responder',
        onLog: (_level, message) => earlyLogs.push(message),
      });
      earlyResponder.attachPeer('peer-early', {
        sendControl: () => {},
        deliverDatagram: () => {},
        relayRttMs: () => 200,
      });
      earlyResponder.onControl('peer-early', {
        rtcSignal: { v: 1, id: 'rtc-early', action: 'offer', sdp: 'v=0\r\n' },
      });
      await vi.advanceTimersByTimeAsync(10);
      earlyEvents!.datagram(Uint8Array.of(0x00, 0x84, 0x01));
      expect(earlyResponder.isActive('peer-early')).toBe(true);
      earlyEvents!.datagram(Uint8Array.of(0x03, 1));
      earlyEvents!.datagram(Uint8Array.of(0x03, 1));
      expect(earlyLogs.filter((m) => m.includes('responder active'))).toEqual([
        'agent-net webrtc(turn) responder active peer=peer-ear',
      ]);
      earlyResponder.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createAgentNetRtcBridge / createAgentNetRtcHost', () => {
  it.each(['worker bridge', 'desktop bridge', 'capture host'] as const)(
    'retries within a minute when responder capacity opens up at the %s',
    async limit => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const { initiatorRuntime } = createLinkedRtcRuntimes();
      const { responderRuntime } = createLinkedRtcRuntimes();
      const connectBridge = (runtime: AgentNetRtcRuntime, bridgeLimit: number, hostLimit: number) => {
        const bridge = createAgentNetRtcBridge({ maxPeers: bridgeLimit });
        const host = createAgentNetRtcHost(runtime, event => queueMicrotask(() => bridge.receive(event)), { maxPeers: hostLimit });
        const detach = bridge.attach(command => queueMicrotask(() => { void host.command(command); }));
        return { runtime: bridge.runtime, close() { detach(); host.dispose(); } };
      };
      const desktop = connectBridge(responderRuntime, limit === 'desktop bridge' ? 16 : 17, 16);
      const worker = connectBridge(desktop.runtime, limit === 'worker bridge' ? 16 : 17, 17);
      const retryDelays: number[] = [];
      const initiator = new AgentNetWebRtcOverlay({
        runtime: initiatorRuntime,
        role: 'initiator',
        now: () => Date.now(),
        onLog(_level, message) {
          const delay = /delayMs=(\d+)$/.exec(message);
          if (delay) retryDelays.push(Number(delay[1]));
        },
      });
      const responder = new AgentNetWebRtcOverlay({ runtime: worker.runtime, role: 'responder' });
      const offers: unknown[] = [];
      const answers: unknown[] = [];
      const initiatorPort: AgentNetRtcPeerPort = {
        sendControl(message) {
          if ((message.rtcSignal as { action?: string } | undefined)?.action === 'offer') offers.push(message.rtcSignal);
          queueMicrotask(() => responder.onControl('phone', message, responderPort));
        },
        deliverDatagram() {},
        relayRttMs: () => 100,
      };
      const responderPort: AgentNetRtcPeerPort = {
        sendControl(message) {
          if ((message.rtcSignal as { action?: string } | undefined)?.action === 'answer') answers.push(message.rtcSignal);
          queueMicrotask(() => initiator.onControl('desktop', message, initiatorPort));
        },
        deliverDatagram() {},
        relayRttMs: () => 100,
      };
      try {
        const slots = Array.from({ length: 16 }, (_, index) =>
          worker.runtime.create(`occupied-${index}`, { open() {}, datagram() {}, closed() {} }));
        await Promise.all(slots.map(slot => slot.accept('v=0\r\ns=offer\r\n', DEFAULT_CLOUDFLARE_STUN_SERVERS)));
        initiator.attachPeer('desktop', initiatorPort);
        responder.attachPeer('phone', responderPort);
        for (let attempt = 1; attempt <= 9; attempt += 1) {
          await new Promise<void>(resolve => setImmediate(resolve));
          expect(offers).toHaveLength(attempt);
          expect(retryDelays).toHaveLength(attempt);
          if (attempt < 9) await vi.advanceTimersByTimeAsync(retryDelays[attempt - 1]!);
        }
        expect(answers).toHaveLength(0);

        slots[0]!.close();
        await vi.advanceTimersByTimeAsync(60_000);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(offers).toHaveLength(10);
        expect(answers).toHaveLength(1);
      } finally {
        initiator.close();
        responder.close();
        worker.close();
        desktop.close();
        vi.useRealTimers();
      }
    },
  );

  it('propagates backpressure (writable=false) and isolates host disposal without suspending shared runtime', async () => {
    let allowSend = true;
    const suspendSpy = vi.fn();
    let capturedEvents: AgentNetRtcSessionEvents | null = null;
    const sharedRuntime: AgentNetRtcRuntime = {
      suspend: suspendSpy,
      create(_id, events): AgentNetRtcSession {
        capturedEvents = events;
        return {
          async offer() { return 'v=0\r\n'; },
          async accept() {
            queueMicrotask(() => events.open({ route: 'turn' }));
            return 'v=0\r\n';
          },
          async answer() {},
          send() { return allowSend; },
          close() { events.closed('closed'); },
        };
      },
    };

    const bridge = createAgentNetRtcBridge();
    const host = createAgentNetRtcHost(sharedRuntime, (ev) => queueMicrotask(() => bridge.receive(ev)));
    const detach = bridge.attach((cmd) => queueMicrotask(() => { void host.command(cmd); }));

    const openedRoutes: Array<AgentNetRtcRoute | undefined> = [];
    const session = bridge.runtime.create('c1', {
      open: (info) => openedRoutes.push(info?.route),
      datagram: () => {},
      closed: () => {},
    });
    await session.accept('v=0\r\n', DEFAULT_CLOUDFLARE_STUN_SERVERS);
    await vi.waitFor(() => expect(openedRoutes).toEqual(['turn']));

    allowSend = false;
    session.send(Uint8Array.of(0, 1, 2));
    await vi.waitFor(() => expect(session.send(Uint8Array.of(0, 3, 4))).toBe(false));

    allowSend = true;
    capturedEvents!.writable?.(true);
    await vi.waitFor(() => expect(session.send(Uint8Array.of(0, 5, 6))).toBe(true));

    host.dispose();
    expect(suspendSpy).not.toHaveBeenCalled();
    detach();
  });
  it('bridges offer, accept, answer, and binary datagrams across an async message channel', async () => {
    const pair = createLinkedRtcRuntimes();
    const bridge = createAgentNetRtcBridge();
    const host = createAgentNetRtcHost(pair.responderRuntime, (event) => {
      queueMicrotask(() => bridge.receive(event));
    });
    const detach = bridge.attach((cmd) => {
      queueMicrotask(() => { void host.command(cmd); });
    });

    const initiatorReceived: Uint8Array[] = [];
    const responderReceived: Uint8Array[] = [];

    const initiatorSession = pair.initiatorRuntime.create('c1', {
      open: () => {},
      datagram: (f) => initiatorReceived.push(f),
      closed: () => {},
    });
    const bridgedResponder = bridge.runtime.create('c1', {
      open: () => {},
      datagram: (f) => responderReceived.push(f),
      closed: () => {},
    });

    const offerSdp = await initiatorSession.offer(DEFAULT_CLOUDFLARE_STUN_SERVERS);
    const answerSdp = await bridgedResponder.accept(offerSdp, DEFAULT_CLOUDFLARE_STUN_SERVERS);
    await initiatorSession.answer(answerSdp);

    await vi.waitFor(() => {
      expect(bridgedResponder.send(Uint8Array.of(0, 42, 43))).toBe(true);
    });
    expect(initiatorSession.send(Uint8Array.of(0, 11, 12))).toBe(true);

    await vi.waitFor(() => {
      expect(initiatorReceived).toEqual([Uint8Array.of(0, 42, 43)]);
      expect(responderReceived).toEqual([Uint8Array.of(0, 11, 12)]);
    });

    detach();
    host.dispose();
  });

  it('rejects oversized outbound SDP signaling before writing the control stream', async () => {
    const sentControls: Record<string, unknown>[] = [];
    const hugeSdp = `v=0\r\n${'a=candidate:1 1 udp 1 1.2.3.4 5 typ host\r\n'.repeat(1000)}`;
    let offerResolved = false;
    let sessionClosed = false;
    const runtime: AgentNetRtcRuntime = {
      create(_id, events): AgentNetRtcSession {
        return {
          async offer() {
            offerResolved = true;
            return hugeSdp;
          },
          async accept() { return 'v=0\r\n'; },
          async answer() {},
          send() { return true; },
          close() {
            sessionClosed = true;
            events.closed('closed');
          },
        };
      },
    };
    const overlay = new AgentNetWebRtcOverlay({ runtime, role: 'initiator', retryBaseMs: 60_000 });
    overlay.attachPeer('peer-big-sdp', {
      sendControl: (m) => sentControls.push(m),
      deliverDatagram: () => {},
      relayRttMs: () => 200,
    });
    overlay.onControl('peer-big-sdp', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });

    await vi.waitFor(() => {
      expect(offerResolved).toBe(true);
      expect(sessionClosed).toBe(true);
    });
    expect(sentControls.some((m) => 'rtcSignal' in m)).toBe(false);
    expect(overlay.isActive('peer-big-sdp')).toBe(false);
    overlay.close();
  });

  it('expires an active RTC route when keepalive probes persistently fail under backpressure', async () => {
    vi.useFakeTimers();
    try {
      let clock = 1_000;
      const pair = createLinkedRtcRuntimes();
      let blockInitiatorSend = false;
      const gatedInitiatorRuntime: AgentNetRtcRuntime = {
        create(id, events) {
          const inner = pair.initiatorRuntime.create(id, events);
          return {
            offer: (ice) => inner.offer(ice),
            accept: (sdp, ice) => inner.accept(sdp, ice),
            answer: (sdp) => inner.answer(sdp),
            send: (frame) => (blockInitiatorSend ? false : inner.send(frame)),
            close: () => inner.close(),
          };
        },
      };

      const initiator = new AgentNetWebRtcOverlay({
        runtime: gatedInitiatorRuntime,
        role: 'initiator',
        pingIntervalMs: 1_000,
        pingTimeoutMs: 1_500,
        retryBaseMs: 60_000,
        now: () => clock,
      });
      const responder = new AgentNetWebRtcOverlay({
        runtime: pair.responderRuntime,
        role: 'responder',
        now: () => clock,
      });

      const activeStates: boolean[] = [];
      initiator.attachPeer('peer-bp', {
        sendControl: (m) => responder.onControl('peer-bp', m),
        deliverDatagram: () => {},
        relayRttMs: () => 250,
        onActiveChanged: (active) => activeStates.push(active),
      });
      responder.attachPeer('peer-bp', {
        sendControl: (m) => initiator.onControl('peer-bp', m),
        deliverDatagram: () => {},
        relayRttMs: () => 250,
      });

      await vi.advanceTimersByTimeAsync(100);
      expect(initiator.isActive('peer-bp')).toBe(true);

      blockInitiatorSend = true;
      clock += 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
      clock += 1_600;
      await vi.advanceTimersByTimeAsync(1_600);

      expect(initiator.isActive('peer-bp')).toBe(false);
      expect(activeStates).toEqual([true, false]);

      initiator.close();
      responder.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retires responder-side active RTC path when initiator goes silent without closing', async () => {
    vi.useFakeTimers();
    try {
      let clock = 1_000;
      const pair = createLinkedRtcRuntimes();
      let dropInitiatorOutbound = false;
      const gatedInitiator: AgentNetRtcRuntime = {
        create(id, events) {
          const inner = pair.initiatorRuntime.create(id, events);
          return {
            offer: (ice) => inner.offer(ice),
            accept: (sdp, ice) => inner.accept(sdp, ice),
            answer: (sdp) => inner.answer(sdp),
            send: (frame) => (dropInitiatorOutbound ? true : inner.send(frame)),
            close: () => inner.close(),
          };
        },
      };

      const initiator = new AgentNetWebRtcOverlay({
        runtime: gatedInitiator,
        role: 'initiator',
        pingIntervalMs: 1_000,
        pingTimeoutMs: 1_000,
        retryBaseMs: 60_000,
        now: () => clock,
      });
      const responder = new AgentNetWebRtcOverlay({
        runtime: pair.responderRuntime,
        role: 'responder',
        pingIntervalMs: 1_000,
        pingTimeoutMs: 1_000,
        now: () => clock,
      });

      const responderStates: boolean[] = [];
      initiator.attachPeer('peer-silent', {
        sendControl: (m) => responder.onControl('peer-silent', m),
        deliverDatagram: () => {},
        relayRttMs: () => 200,
      });
      responder.attachPeer('peer-silent', {
        sendControl: (m) => initiator.onControl('peer-silent', m),
        deliverDatagram: () => {},
        relayRttMs: () => 200,
        onActiveChanged: (active) => responderStates.push(active),
      });

      await vi.advanceTimersByTimeAsync(100);
      expect(responder.isActive('peer-silent')).toBe(true);

      dropInitiatorOutbound = true;
      clock += 3_500;
      await vi.advanceTimersByTimeAsync(3_500);
      expect(responder.isActive('peer-silent')).toBe(false);
      expect(responderStates).toEqual([true, false]);

      initiator.close();
      responder.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers writability across nested bridges after IPC queue congestion drains via ack', async () => {
    const innerBridge = createAgentNetRtcBridge();
    const outerBridge = createAgentNetRtcBridge();
    const hostEvents: Array<(ev: unknown) => void> = [];
    const innerCommands: Array<Parameters<ReturnType<typeof createAgentNetRtcHost>['command']>[0]> = [];

    const innerHost = createAgentNetRtcHost(
      {
        create(_id, events): AgentNetRtcSession {
          return {
            async offer() { return 'v=0\r\n'; },
            async accept() {
              queueMicrotask(() => events.open({ route: 'direct' }));
              return 'v=0\r\n';
            },
            async answer() {},
            send() { return true; },
            close() { events.closed('closed'); },
          };
        },
      },
      (ev) => innerBridge.receive(ev),
    );
    const outerHost = createAgentNetRtcHost(innerBridge.runtime, (ev) => outerBridge.receive(ev));
    const detachInner = innerBridge.attach((cmd) => {
      if (cmd.action === 'send') {
        innerCommands.push(cmd);
      } else {
        void innerHost.command(cmd);
      }
    });
    const detachOuter = outerBridge.attach((cmd) => { void outerHost.command(cmd); });

    let outerOpen = false;
    const session = outerBridge.runtime.create('nested1', {
      open: () => { outerOpen = true; },
      datagram: () => {},
      closed: () => {},
    });
    await session.accept('v=0\r\n', DEFAULT_CLOUDFLARE_STUN_SERVERS);
    await vi.waitFor(() => expect(outerOpen).toBe(true));

    const chunk = new Uint8Array(16_000);
    let hitBackpressure = false;
    for (let i = 0; i < 40; i++) {
      if (!session.send(chunk)) {
        hitBackpressure = true;
        break;
      }
    }
    expect(hitBackpressure).toBe(true);

    for (const cmd of innerCommands.splice(0)) {
      await innerHost.command(cmd);
    }
    expect(session.send(Uint8Array.of(0, 7, 8))).toBe(true);
    expect(hostEvents.length).toBe(0);

    detachOuter();
    detachInner();
    outerHost.dispose();
    innerHost.dispose();
  });

  it('re-evaluates RTT against relay baseline when ICE switches from direct to slower TURN', async () => {
    let clock = 1_000;
    let simulatedLatencyMs = 10;
    let initiatorEvents: AgentNetRtcSessionEvents | null = null;
    let responderEvents: AgentNetRtcSessionEvents | null = null;

    const initiatorRuntime: AgentNetRtcRuntime = {
      create(_id, events): AgentNetRtcSession {
        initiatorEvents = events;
        return {
          async offer() { return 'v=0\r\n'; },
          async accept() { return 'v=0\r\n'; },
          async answer() { queueMicrotask(() => events.open({ route: 'direct' })); },
          send(frame) {
            clock += simulatedLatencyMs;
            queueMicrotask(() => responderEvents?.datagram(frame));
            return true;
          },
          close() { events.closed('closed'); },
        };
      },
    };
    const responderRuntime: AgentNetRtcRuntime = {
      create(_id, events): AgentNetRtcSession {
        responderEvents = events;
        return {
          async offer() { return 'v=0\r\n'; },
          async accept() {
            queueMicrotask(() => events.open({ route: 'direct' }));
            return 'v=0\r\n';
          },
          async answer() {},
          send(frame) {
            queueMicrotask(() => initiatorEvents?.datagram(frame));
            return true;
          },
          close() { events.closed('closed'); },
        };
      },
    };

    const initiator = new AgentNetWebRtcOverlay({
      runtime: initiatorRuntime,
      role: 'initiator',
      rttHysteresisMs: 15,
      slowerRetryMs: 60_000,
      now: () => clock,
    });
    const responder = new AgentNetWebRtcOverlay({
      runtime: responderRuntime,
      role: 'responder',
      now: () => clock,
    });

    initiator.attachPeer('peer-switch', {
      sendControl: (m) => responder.onControl('peer-switch', m),
      deliverDatagram: () => {},
      relayRttMs: () => 50,
    });
    responder.attachPeer('peer-switch', {
      sendControl: (m) => initiator.onControl('peer-switch', m),
      deliverDatagram: () => {},
      relayRttMs: () => 50,
    });

    await vi.waitFor(() => expect(initiator.isActive('peer-switch')).toBe(true));
    expect(initiator.webrtcRoute('peer-switch')).toBe('direct');

    simulatedLatencyMs = 200;
    initiatorEvents!.routeChanged?.('turn');
    await vi.waitFor(() => expect(initiator.isActive('peer-switch')).toBe(false));

    initiator.close();
    responder.close();
  });

  it('ignores a pending TURN pong after TURN upgrades to direct', async () => {
    vi.useFakeTimers();
    try {
      let clock = 1_000;
      let initiatorEvents: AgentNetRtcSessionEvents | null = null;
      let responderEvents: AgentNetRtcSessionEvents | null = null;
      let holdNextPing = false;
      let heldPingFrame: Uint8Array | null = null;
      let pongDelayMs = 10;

      const initiatorRuntime: AgentNetRtcRuntime = {
        create(_id, events): AgentNetRtcSession {
          initiatorEvents = events;
          return {
            async offer() { return 'v=0\r\n'; },
            async accept() { return 'v=0\r\n'; },
            async answer() { queueMicrotask(() => events.open({ route: 'direct' })); },
            send(frame) {
              if (frame[0] === 0x01 && holdNextPing) {
                holdNextPing = false;
                heldPingFrame = frame.slice();
                return true;
              }
              clock += pongDelayMs;
              queueMicrotask(() => responderEvents?.datagram(frame));
              return true;
            },
            close() { events.closed('closed'); },
          };
        },
      };
      const responderRuntime: AgentNetRtcRuntime = {
        create(_id, events): AgentNetRtcSession {
          responderEvents = events;
          return {
            async offer() { return 'v=0\r\n'; },
            async accept() {
              queueMicrotask(() => events.open({ route: 'direct' }));
              return 'v=0\r\n';
            },
            async answer() {},
            send(frame) {
              queueMicrotask(() => initiatorEvents?.datagram(frame));
              return true;
            },
            close() { events.closed('closed'); },
          };
        },
      };

      const initiator = new AgentNetWebRtcOverlay({
        runtime: initiatorRuntime,
        role: 'initiator',
        pingIntervalMs: 1_000,
        rttHysteresisMs: 15,
        slowerRetryMs: 60_000,
        now: () => clock,
      });
      const responder = new AgentNetWebRtcOverlay({
        runtime: responderRuntime,
        role: 'responder',
        now: () => clock,
      });

      initiator.attachPeer('peer-stale-pong', {
        sendControl: (m) => responder.onControl('peer-stale-pong', m),
        deliverDatagram: () => {},
        relayRttMs: () => 50,
      });
      responder.attachPeer('peer-stale-pong', {
        sendControl: (m) => initiator.onControl('peer-stale-pong', m),
        deliverDatagram: () => {},
        relayRttMs: () => 50,
      });

      await vi.advanceTimersByTimeAsync(100);
      expect(initiator.isActive('peer-stale-pong')).toBe(true);

      holdNextPing = true;
      initiatorEvents!.routeChanged?.('turn');
      const staleTurnPing = heldPingFrame;
      expect(staleTurnPing).not.toBeNull();

      initiatorEvents!.routeChanged?.('direct');
      await vi.advanceTimersByTimeAsync(10);

      clock += 200;
      responderEvents!.datagram(staleTurnPing!);
      await vi.advanceTimersByTimeAsync(10);
      expect(initiator.isActive('peer-stale-pong')).toBe(true);

      pongDelayMs = 120;
      clock += 1_000;
      await vi.advanceTimersByTimeAsync(1_200);
      expect(initiator.isActive('peer-stale-pong')).toBe(true);

      clock += 1_000;
      await vi.advanceTimersByTimeAsync(1_200);
      expect(initiator.isActive('peer-stale-pong')).toBe(false);

      initiator.close();
      responder.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores delayed control and preference updates from a retired peer port after replacement adoption', async () => {
    const pair = createLinkedRtcRuntimes();
    const initiator = new AgentNetWebRtcOverlay({ runtime: pair.initiatorRuntime, role: 'initiator', retryBaseMs: 60_000 });
    const responder = new AgentNetWebRtcOverlay({ runtime: pair.responderRuntime, role: 'responder' });

    const oldResponderPort: AgentNetRtcPeerPort = {
      sendControl: () => {},
      deliverDatagram: () => {},
      relayRttMs: () => 200,
    };
    responder.attachPeer('peer-adopt', oldResponderPort);

    const newResponderPort: AgentNetRtcPeerPort = {
      sendControl: (m) => initiator.onControl('peer-adopt', m),
      deliverDatagram: () => {},
      relayRttMs: () => 200,
    };
    const initiatorPort: AgentNetRtcPeerPort = {
      sendControl: (m) => responder.onControl('peer-adopt', m, newResponderPort),
      deliverDatagram: () => {},
      relayRttMs: () => 200,
    };
    initiator.attachPeer('peer-adopt', initiatorPort);
    responder.attachPeer('peer-adopt', newResponderPort);

    await vi.waitFor(() => {
      expect(initiator.isActive('peer-adopt')).toBe(true);
      expect(responder.isActive('peer-adopt')).toBe(true);
    });

    responder.setRelayPreferred('peer-adopt', true, oldResponderPort);
    responder.onControl('peer-adopt', { rtcSignal: { v: 1, id: 'stale', action: 'offer', sdp: 'v=0\r\n' } }, oldResponderPort);
    expect(responder.isActive('peer-adopt')).toBe(true);

    initiator.close();
    responder.close();
  });

  it('absorbs DataChannel backpressure as datagram drop without spilling to Relay WebSocket while open', async () => {
    const pair = createLinkedRtcRuntimes();
    let congested = false;
    const gatedInitiator: AgentNetRtcRuntime = {
      create(id, events) {
        const inner = pair.initiatorRuntime.create(id, events);
        return {
          offer: (ice) => inner.offer(ice),
          accept: (sdp, ice) => inner.accept(sdp, ice),
          answer: (sdp) => inner.answer(sdp),
          send: (frame) => (congested ? false : inner.send(frame)),
          close: () => inner.close(),
        };
      },
    };
    const initiator = new AgentNetWebRtcOverlay({ runtime: gatedInitiator, role: 'initiator', retryBaseMs: 60_000 });
    const responder = new AgentNetWebRtcOverlay({ runtime: pair.responderRuntime, role: 'responder' });

    initiator.attachPeer('peer-drop', {
      sendControl: (m) => responder.onControl('peer-drop', m),
      deliverDatagram: () => {},
      relayRttMs: () => 200,
    });
    responder.attachPeer('peer-drop', {
      sendControl: (m) => initiator.onControl('peer-drop', m),
      deliverDatagram: () => {},
      relayRttMs: () => 200,
    });

    await vi.waitFor(() => expect(initiator.isActive('peer-drop')).toBe(true));

    congested = true;
    expect(initiator.send('peer-drop', Uint8Array.of(1, 2, 3))).toBe(true);

    initiator.setRelayPreferred('peer-drop', true);
    expect(initiator.send('peer-drop', Uint8Array.of(1, 2, 3))).toBe(false);

    initiator.close();
    responder.close();
  });

  it('falls back cleanly without throwing when session.send() synchronously closes and notifies peer', async () => {
    const sentControls: Record<string, unknown>[] = [];
    let initiatorEvents: AgentNetRtcSessionEvents | null = null;
    let responderEvents: AgentNetRtcSessionEvents | null = null;
    let triggerSyncClose = false;

    const initiatorRuntime: AgentNetRtcRuntime = {
      create(_id, events): AgentNetRtcSession {
        initiatorEvents = events;
        return {
          async offer() { return 'v=0\r\n'; },
          async accept() { return 'v=0\r\n'; },
          async answer() { queueMicrotask(() => events.open({ route: 'direct' })); },
          send(frame) {
            if (triggerSyncClose) {
              events.closed('channel-closed');
              return false;
            }
            queueMicrotask(() => responderEvents?.datagram(frame));
            return true;
          },
          close() { events.closed('closed'); },
        };
      },
    };
    const responderRuntime: AgentNetRtcRuntime = {
      create(_id, events): AgentNetRtcSession {
        responderEvents = events;
        return {
          async offer() { return 'v=0\r\n'; },
          async accept() {
            queueMicrotask(() => events.open({ route: 'direct' }));
            return 'v=0\r\n';
          },
          async answer() {},
          send(frame) {
            queueMicrotask(() => initiatorEvents?.datagram(frame));
            return true;
          },
          close() { events.closed('closed'); },
        };
      },
    };

    const initiator = new AgentNetWebRtcOverlay({ runtime: initiatorRuntime, role: 'initiator', retryBaseMs: 60_000 });
    const responder = new AgentNetWebRtcOverlay({ runtime: responderRuntime, role: 'responder' });

    initiator.attachPeer('peer-sync-close', {
      sendControl: (m) => {
        sentControls.push(m);
        responder.onControl('peer-sync-close', m);
      },
      deliverDatagram: () => {},
      relayRttMs: () => 200,
    });
    responder.attachPeer('peer-sync-close', {
      sendControl: (m) => initiator.onControl('peer-sync-close', m),
      deliverDatagram: () => {},
      relayRttMs: () => 200,
    });

    await vi.waitFor(() => {
      expect(initiator.isActive('peer-sync-close')).toBe(true);
      expect(responder.isActive('peer-sync-close')).toBe(true);
    });

    triggerSyncClose = true;
    expect(initiator.send('peer-sync-close', Uint8Array.of(9, 8, 7))).toBe(false);
    expect(initiator.isActive('peer-sync-close')).toBe(false);
    expect(responder.isActive('peer-sync-close')).toBe(false);
    expect(sentControls.some((m) => (m.rtcSignal as { action?: string } | undefined)?.action === 'close')).toBe(true);

    initiator.close();
    responder.close();
  });

  it('does not zero unacknowledged IPC inflightBytes on writable(true) and tears down overlay on notifyDirectUdp', async () => {
    const bridge = createAgentNetRtcBridge();
    const sentCmds: Array<Parameters<ReturnType<typeof createAgentNetRtcHost>['command']>[0]> = [];
    const detach = bridge.attach((cmd) => sentCmds.push(cmd));
    const session = bridge.runtime.create('c-inflight', {
      open: () => {},
      datagram: () => {},
      closed: () => {},
    });
    const offerPromise = session.offer(DEFAULT_CLOUDFLARE_STUN_SERVERS);
    const offerCmd = sentCmds.find((c) => c.action === 'offer')!;
    bridge.receive({ type: 'reply', id: offerCmd.id, ok: true, value: 'v=0\r\n' });
    await offerPromise;
    bridge.receive({ type: 'open', connection: 'c-inflight', route: 'direct' });

    const chunk = new Uint8Array(16 * 1024);
    for (let i = 0; i < 32; i++) expect(session.send(chunk)).toBe(true);
    expect(session.send(chunk)).toBe(false);

    bridge.receive({ type: 'writable', connection: 'c-inflight', ok: true });
    expect(session.send(chunk)).toBe(false);

    const writableEvents: boolean[] = [];
    const session2 = bridge.runtime.create('c-both', {
      open: () => {},
      datagram: () => {},
      writable: (ok) => writableEvents.push(ok),
      closed: () => {},
    });
    const offer2 = session2.offer(DEFAULT_CLOUDFLARE_STUN_SERVERS);
    const offer2Cmd = sentCmds.find((c) => c.connection === 'c-both' && c.action === 'offer')!;
    bridge.receive({ type: 'reply', id: offer2Cmd.id, ok: true, value: 'v=0\r\n' });
    await offer2;
    bridge.receive({ type: 'open', connection: 'c-both', route: 'direct' });
    for (let i = 0; i < 32; i++) expect(session2.send(chunk)).toBe(true);
    expect(session2.send(chunk)).toBe(false);
    bridge.receive({ type: 'writable', connection: 'c-both', ok: false });
    bridge.receive({ type: 'ack', connection: 'c-both', bytes: 512 * 1024 });
    bridge.receive({ type: 'writable', connection: 'c-both', ok: true });
    expect(writableEvents.at(-1)).toBe(true);
    expect(session2.send(chunk)).toBe(true);

    bridge.receive({ type: 'ack', connection: 'c-inflight', bytes: 256 * 1024 });
    expect(session.send(chunk)).toBe(true);
    detach();

    const pair = createLinkedRtcRuntimes();
    let directUdp = false;
    const initiator = new AgentNetWebRtcOverlay({
      runtime: pair.initiatorRuntime,
      role: 'initiator',
      retryBaseMs: 60_000,
      directUdpFallbackGraceMs: 0,
    });
    const responder = new AgentNetWebRtcOverlay({ runtime: pair.responderRuntime, role: 'responder' });
    initiator.attachPeer('peer-udp-takeover', {
      sendControl: (m) => responder.onControl('peer-udp-takeover', m),
      deliverDatagram: () => {},
      relayRttMs: () => 200,
      isDirectUdp: () => directUdp,
    });
    responder.attachPeer('peer-udp-takeover', {
      sendControl: (m) => initiator.onControl('peer-udp-takeover', m),
      deliverDatagram: () => {},
      relayRttMs: () => 200,
      isDirectUdp: () => directUdp,
    });
    await vi.waitFor(() => expect(initiator.isActive('peer-udp-takeover')).toBe(true));
    directUdp = true;
    initiator.setDirectUdp('peer-udp-takeover', true);
    expect(initiator.isActive('peer-udp-takeover')).toBe(false);
    expect(responder.isActive('peer-udp-takeover')).toBe(false);

    directUdp = false;
    initiator.setDirectUdp('peer-udp-takeover', false);
    await vi.waitFor(() => {
      expect(initiator.isActive('peer-udp-takeover')).toBe(true);
      expect(responder.isActive('peer-udp-takeover')).toBe(true);
    });
    initiator.close();
    responder.close();
  });

  it('activates direct WebRTC even when slower than Relay if user explicitly prefers direct', async () => {
    let clock = 1_000;
    let preferDirect = false;
    const pair = createLinkedRtcRuntimes();
    const slowDirectInitiator: AgentNetRtcRuntime = {
      create(id, events) {
        const inner = pair.initiatorRuntime.create(id, events);
        return {
          offer: (ice) => inner.offer(ice),
          accept: (sdp, ice) => inner.accept(sdp, ice),
          answer: (sdp) => inner.answer(sdp),
          send(frame) {
            if (frame[0] === 0x01) clock += 90;
            return inner.send(frame);
          },
          close: () => inner.close(),
        };
      },
    };

    const initiator = new AgentNetWebRtcOverlay({
      runtime: slowDirectInitiator,
      role: 'initiator',
      rttHysteresisMs: 15,
      slowerRetryMs: 60_000,
      now: () => clock,
    });
    const responder = new AgentNetWebRtcOverlay({ runtime: pair.responderRuntime, role: 'responder', now: () => clock });
    const port: AgentNetRtcPeerPort = {
      sendControl: (m) => responder.onControl('peer-direct-pref', m),
      deliverDatagram: () => {},
      relayRttMs: () => 30,
      isDirectPreferred: () => preferDirect,
    };
    initiator.attachPeer('peer-direct-pref', port);
    responder.attachPeer('peer-direct-pref', {
      sendControl: (m) => initiator.onControl('peer-direct-pref', m),
      deliverDatagram: () => {},
      relayRttMs: () => 30,
    });

    await vi.waitFor(() => expect(pair.getAcceptedIce()).toBeDefined());
    await new Promise((r) => setTimeout(r, 30));
    expect(initiator.isActive('peer-direct-pref')).toBe(false);

    preferDirect = true;
    initiator.setDirectPreferred('peer-direct-pref', true, port);
    await vi.waitFor(() => expect(initiator.isActive('peer-direct-pref')).toBe(true));

    initiator.close();
    responder.close();
  });

  it('strips ICE-TCP host candidates from offer/answer SDPs on both send and receive while preserving UDP and relay candidates', async () => {
    const sampleOfferSdp = [
      'v=0',
      'o=- 1 2 IN IP4 127.0.0.1',
      's=-',
      'm=application 9 UDP/DTLS/SCTP webrtc-datagram',
      'a=candidate:192837465 1 tcp 1518280447 172.19.0.1 51022 typ host tcptype passive generation 0',
      'a=candidate:192837466 1 TCP 1518280446 172.19.0.1 9 typ HOST tcptype active generation 0',
      'a=candidate:192837467 1 tcp 1518280445 fe80::1 51023 typ host tcptype so generation 0',
      'a=candidate:1 1 udp 2122260223 192.168.1.20 51022 typ host generation 0',
      'a=candidate:2 1 udp 1686052607 203.0.113.5 51022 typ srflx raddr 192.168.1.20 rport 51022 generation 0',
      'a=candidate:3 1 udp 16777215 162.159.1.1 54321 typ relay raddr 203.0.113.5 rport 51022 generation 0',
      'a=candidate:4 1 tcp 16777214 162.159.1.2 443 typ relay raddr 203.0.113.5 rport 51022 tcptype passive generation 0',
      'a=end-of-candidates',
      '',
    ].join('\r\n');
    const sampleAnswerSdp = [
      'v=0',
      'o=- 3 4 IN IP4 127.0.0.1',
      's=-',
      'a=candidate:292837465 1 tcp 1518280447 10.6.9.54 52001 typ host tcptype passive generation 0',
      'a=candidate:10 1 udp 2122260223 10.6.9.54 52002 typ host generation 0',
      'a=end-of-candidates',
      '',
    ].join('\r\n');

    const sentOffers: string[] = [];
    const sentAnswers: string[] = [];
    const receivedOffers: string[] = [];
    const receivedAnswers: string[] = [];

    const initiatorRuntime: AgentNetRtcRuntime = {
      create(_id, events): AgentNetRtcSession {
        return {
          async offer() { return sampleOfferSdp; },
          async accept() { throw new Error('unused'); },
          async answer(sdp) { receivedAnswers.push(sdp); },
          send: () => false,
          close: () => events.closed('closed'),
        };
      },
    };
    const responderRuntime: AgentNetRtcRuntime = {
      create(_id, events): AgentNetRtcSession {
        return {
          async offer() { throw new Error('unused'); },
          async accept(sdp) {
            receivedOffers.push(sdp);
            return sampleAnswerSdp;
          },
          async answer() { throw new Error('unused'); },
          send: () => false,
          close: () => events.closed('closed'),
        };
      },
    };

    const initiator = new AgentNetWebRtcOverlay({ runtime: initiatorRuntime, role: 'initiator', retryBaseMs: 60_000 });
    const responder = new AgentNetWebRtcOverlay({ runtime: responderRuntime, role: 'responder' });

    initiator.attachPeer('peer-tcp-filter', {
      sendControl: (m) => {
        const sig = m.rtcSignal as { action?: string; sdp?: string } | undefined;
        if (sig?.action === 'offer' && sig.sdp) sentOffers.push(sig.sdp);
        responder.onControl('peer-tcp-filter', m);
      },
      deliverDatagram: () => {},
      relayRttMs: () => 200,
    });
    responder.attachPeer('peer-tcp-filter', {
      sendControl: (m) => {
        const sig = m.rtcSignal as { action?: string; sdp?: string } | undefined;
        if (sig?.action === 'answer' && sig.sdp) sentAnswers.push(sig.sdp);
        initiator.onControl('peer-tcp-filter', m);
      },
      deliverDatagram: () => {},
      relayRttMs: () => 200,
    });

    await vi.waitFor(() => {
      expect(sentOffers).toHaveLength(1);
      expect(sentAnswers).toHaveLength(1);
      expect(receivedOffers).toHaveLength(1);
      expect(receivedAnswers).toHaveLength(1);
    });

    expect(sentOffers[0]).not.toContain('172.19.0.1');
    expect(sentOffers[0]).not.toContain('fe80::1');
    expect(sentOffers[0]).toContain('192.168.1.20 51022 typ host');
    expect(sentOffers[0]).toContain('203.0.113.5 51022 typ srflx');
    expect(sentOffers[0]).toContain('162.159.1.1 54321 typ relay');
    expect(sentOffers[0]).toContain('162.159.1.2 443 typ relay');

    expect(sentAnswers[0]).not.toContain('52001 typ host');
    expect(sentAnswers[0]).toContain('10.6.9.54 52002 typ host');

    responder.onControl('peer-tcp-filter', {
      rtcSignal: { v: 1, id: 'legacy-peer-offer', action: 'offer', sdp: sampleOfferSdp },
    });
    await vi.waitFor(() => expect(receivedOffers).toHaveLength(2));
    expect(receivedOffers[1]).not.toContain('172.19.0.1');
    expect(receivedOffers[1]).not.toContain('fe80::1');
    expect(receivedOffers[1]).toContain('192.168.1.20 51022 typ host');
    expect(receivedOffers[1]).toContain('162.159.1.2 443 typ relay');

    const lfSdp = 'v=0\na=candidate:1 1 tcp 100 172.19.0.1 51022 typ host tcptype passive\na=candidate:2 1 udp 100 192.168.1.2 51022 typ host';
    expect(stripTcpHostCandidatesFromSdp(lfSdp)).toBe('v=0\na=candidate:2 1 udp 100 192.168.1.2 51022 typ host');
    const udpOnlySdp = 'v=0\r\na=candidate:2 1 udp 100 192.168.1.2 51022 typ host\r\n';
    expect(stripTcpHostCandidatesFromSdp(udpOnlySdp)).toBe(udpOnlySdp);

    initiator.close();
    responder.close();
  });

  it('strips ICE-TCP host candidates inside createDomAgentNetRtcRuntime before setRemoteDescription and after gathering', async () => {
    const rawRemoteSdp = [
      'v=0',
      'a=candidate:1 1 tcp 1518280447 172.19.0.1 51022 typ host tcptype passive generation 0',
      'a=candidate:2 1 udp 2122260223 192.168.1.20 51022 typ host generation 0',
      '',
    ].join('\r\n');
    const rawLocalSdp = [
      'v=0',
      'a=candidate:3 1 tcp 1518280447 10.6.9.54 53000 typ host tcptype passive generation 0',
      'a=candidate:4 1 udp 2122260223 10.6.9.54 53001 typ host generation 0',
      '',
    ].join('\r\n');
    const remoteDescriptions: RTCSessionDescriptionInit[] = [];

    class FakeRTCPeerConnection {
      iceGatheringState = 'complete';
      connectionState = 'new';
      iceConnectionState = 'new';
      localDescription: RTCSessionDescriptionInit | null = null;
      ondatachannel: null | ((ev: { channel: unknown }) => void) = null;
      onconnectionstatechange: null | (() => void) = null;
      oniceconnectionstatechange: null | (() => void) = null;
      createDataChannel() {
        return { label: 'agent-net-v1', ordered: false, maxRetransmits: 0, readyState: 'connecting', bufferedAmount: 0, close() {} };
      }
      async createOffer() { return { type: 'offer' as const, sdp: rawLocalSdp }; }
      async createAnswer() { return { type: 'answer' as const, sdp: rawLocalSdp }; }
      async setLocalDescription(desc: RTCSessionDescriptionInit) { this.localDescription = desc; }
      async setRemoteDescription(desc: RTCSessionDescriptionInit) { remoteDescriptions.push(desc); }
      addEventListener() {}
      removeEventListener() {}
      close() {}
    }

    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
    try {
      const runtime = createDomAgentNetRtcRuntime();
      const responderSession = runtime.create('dom-accept', { open() {}, datagram() {}, closed() {} });
      const answerSdp = await responderSession.accept(rawRemoteSdp, DEFAULT_CLOUDFLARE_STUN_SERVERS);
      expect(remoteDescriptions[0]?.sdp).not.toContain('172.19.0.1');
      expect(remoteDescriptions[0]?.sdp).toContain('192.168.1.20 51022 typ host');
      expect(answerSdp).not.toContain('53000 typ host');
      expect(answerSdp).toContain('10.6.9.54 53001 typ host');
      responderSession.close();

      const initiatorSession = runtime.create('dom-offer', { open() {}, datagram() {}, closed() {} });
      const offerSdp = await initiatorSession.offer(DEFAULT_CLOUDFLARE_STUN_SERVERS);
      expect(offerSdp).not.toContain('53000 typ host');
      expect(offerSdp).toContain('10.6.9.54 53001 typ host');
      await initiatorSession.answer(rawRemoteSdp);
      expect(remoteDescriptions[1]?.sdp).not.toContain('172.19.0.1');
      expect(remoteDescriptions[1]?.sdp).toContain('192.168.1.20 51022 typ host');
      initiatorSession.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('logs sanitized diagnostics for pre-active negotiation failures and slow offer/answer/close calls', async () => {
    vi.useFakeTimers();
    try {
      let clock = 10_000;
      const logs: Array<{ level: 'info' | 'warn'; message: string }> = [];
      let offerBehavior: 'fail' | 'slow-ok' = 'fail';
      let closeDelayMs = 0;
      const runtime: AgentNetRtcRuntime = {
        create(_id, _events): AgentNetRtcSession {
          return {
            async offer() {
              if (offerBehavior === 'fail') {
                clock += 40;
                throw new Error('RTC_OFFER_FAILED secret-token-should-not-log');
              }
              clock += 1_800;
              return 'v=0\r\ns=offer-secret\r\n';
            },
            async accept() { throw new Error('unused'); },
            async answer() {
              clock += 1_650;
            },
            send() { return false; },
            close() {
              clock += closeDelayMs;
            },
          };
        },
      };
      const overlay = new AgentNetWebRtcOverlay({
        runtime,
        role: 'initiator',
        retryBaseMs: 1_000,
        retryMaxMs: 1_000,
        negotiationTimeoutMs: 5_000,
        now: () => clock,
        onLog: (level, message) => logs.push({ level, message }),
      });

      const sent: Record<string, unknown>[] = [];
      overlay.attachPeer('peer-abcdef123456', {
        sendControl: (msg) => sent.push(msg),
        deliverDatagram() {},
        relayRttMs: () => 50,
      });
      overlay.onControl('peer-abcdef123456', {
        rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY],
      });

      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(i === 0 ? 0 : 1_000);
      }
      const failureLogs = logs.filter(entry => entry.message.includes('agent-net webrtc negotiation failed'));
      expect(failureLogs.map(entry => entry.message)).toEqual([
        expect.stringContaining('peer=peer-abc role=initiator reason=offer-failed elapsedMs=40 failures=1'),
        expect.stringContaining('peer=peer-abc role=initiator reason=offer-failed elapsedMs=40 failures=2'),
        expect.stringContaining('peer=peer-abc role=initiator reason=offer-failed elapsedMs=40 failures=3'),
        expect.stringContaining('peer=peer-abc role=initiator reason=offer-failed elapsedMs=40 failures=5'),
      ]);
      expect(logs.some(entry => entry.message.includes('secret'))).toBe(false);

      offerBehavior = 'slow-ok';
      closeDelayMs = 350;
      await vi.advanceTimersByTimeAsync(1_000);
      const offerMsg = sent.find(msg => (msg.rtcSignal as { action?: string } | undefined)?.action === 'offer');
      const attemptId = (offerMsg?.rtcSignal as { id: string }).id;
      overlay.onControl('peer-abcdef123456', {
        rtcSignal: { v: 1, id: attemptId, action: 'answer', sdp: 'v=0\r\ns=answer\r\n' },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(logs.some(entry => entry.level === 'warn' && entry.message === 'agent-net webrtc slow offer peer=peer-abc elapsedMs=1800')).toBe(true);
      expect(logs.some(entry => entry.level === 'warn' && entry.message === 'agent-net webrtc slow answer peer=peer-abc elapsedMs=1650')).toBe(true);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(logs.some(entry => entry.level === 'warn' && entry.message === 'agent-net webrtc slow close peer=peer-abc elapsedMs=350')).toBe(true);
      overlay.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips offers without runtime-capacity warnings while runtime is unavailable and resumes once available again', async () => {
    vi.useFakeTimers();
    try {
      const pair = createLinkedRtcRuntimes();
      let available = false;
      const listeners = new Set<(next: boolean) => void>();
      const setAvailable = (next: boolean) => {
        available = next;
        for (const cb of [...listeners]) cb(next);
      };
      const createSpy = vi.fn((id: string, events: Parameters<AgentNetRtcRuntime['create']>[1]) => {
        if (!available) throw new Error('RTC_UNAVAILABLE');
        return pair.initiatorRuntime.create(id, events);
      });
      const logs: Array<{ level: 'info' | 'warn'; message: string }> = [];
      const gatedRuntime: AgentNetRtcRuntime = {
        create: createSpy,
        isAvailable: () => available,
        onAvailabilityChanged: (cb) => {
          listeners.add(cb);
          return () => { listeners.delete(cb); };
        },
      };
      const initiator = new AgentNetWebRtcOverlay({
        runtime: gatedRuntime,
        role: 'initiator',
        retryBaseMs: 1_000,
        onLog: (level, message) => logs.push({ level, message }),
      });
      const responder = new AgentNetWebRtcOverlay({ runtime: pair.responderRuntime, role: 'responder' });
      initiator.attachPeer('peer-mobile', {
        sendControl: (m) => responder.onControl('peer-mobile', m),
        deliverDatagram: () => {},
        relayRttMs: () => 200,
      });
      responder.attachPeer('peer-mobile', {
        sendControl: (m) => initiator.onControl('peer-mobile', m),
        deliverDatagram: () => {},
        relayRttMs: () => 200,
      });

      await vi.advanceTimersByTimeAsync(10_000);
      expect(createSpy).not.toHaveBeenCalled();
      expect(logs.filter((entry) => entry.level === 'warn')).toEqual([]);

      setAvailable(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(initiator.isActive('peer-mobile')).toBe(true);

      setAvailable(false);
      createSpy.mock.lastCall?.[1].closed('suspended');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(initiator.isActive('peer-mobile')).toBe(false);
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(logs.filter((entry) => entry.level === 'warn')).toEqual([]);

      setAvailable(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(createSpy).toHaveBeenCalledTimes(2);
      expect(initiator.isActive('peer-mobile')).toBe(true);

      initiator.close();
      responder.close();
      expect(listeners.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers instead of stranding on active->inactive->active offer race or runtimes without onAvailabilityChanged', async () => {
    vi.useFakeTimers();
    try {
      const pair = createLinkedRtcRuntimes();
      let available = true;
      let rejectPendingOffer!: (error: Error) => void;
      let offerCount = 0;
      const listeners = new Set<(next: boolean) => void>();
      const setAvailable = (next: boolean) => {
        available = next;
        for (const cb of [...listeners]) cb(next);
      };
      const logs: Array<{ level: 'info' | 'warn'; message: string }> = [];
      const racingRuntime: AgentNetRtcRuntime = {
        isAvailable: () => available,
        onAvailabilityChanged: (cb) => {
          listeners.add(cb);
          return () => { listeners.delete(cb); };
        },
        create(id, events) {
          const inner = pair.initiatorRuntime.create(id, events);
          offerCount += 1;
          if (offerCount === 1) {
            return {
              ...inner,
              offer: () => new Promise<string>((_resolve, reject) => { rejectPendingOffer = reject; }),
            };
          }
          return inner;
        },
      };

      const initiator = new AgentNetWebRtcOverlay({
        runtime: racingRuntime,
        role: 'initiator',
        retryBaseMs: 1_000,
        onLog: (level, message) => logs.push({ level, message }),
      });
      const responder = new AgentNetWebRtcOverlay({ runtime: pair.responderRuntime, role: 'responder' });
      initiator.attachPeer('peer-race', {
        sendControl: (m) => responder.onControl('peer-race', m),
        deliverDatagram: () => {},
        relayRttMs: () => 200,
      });
      responder.attachPeer('peer-race', {
        sendControl: (m) => initiator.onControl('peer-race', m),
        deliverDatagram: () => {},
        relayRttMs: () => 200,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(offerCount).toBe(1);

      setAvailable(false);
      setAvailable(true);
      rejectPendingOffer(new Error('RTC_UNAVAILABLE'));
      await vi.advanceTimersByTimeAsync(0);
      expect(logs.filter((entry) => entry.level === 'warn')).toEqual([]);

      await vi.advanceTimersByTimeAsync(1_100);
      expect(offerCount).toBe(2);
      expect(initiator.isActive('peer-race')).toBe(true);

      initiator.close();
      responder.close();

      let pollAvailable = false;
      let pollCreateCalls = 0;
      const pollPair = createLinkedRtcRuntimes();
      const pollLogs: Array<{ level: 'info' | 'warn'; message: string }> = [];
      const pollRuntime: AgentNetRtcRuntime = {
        isAvailable: () => pollAvailable,
        create(id, events) {
          pollCreateCalls += 1;
          return pollPair.initiatorRuntime.create(id, events);
        },
      };
      const pollInitiator = new AgentNetWebRtcOverlay({
        runtime: pollRuntime,
        role: 'initiator',
        retryBaseMs: 1_000,
        onLog: (level, message) => pollLogs.push({ level, message }),
      });
      const pollResponder = new AgentNetWebRtcOverlay({ runtime: pollPair.responderRuntime, role: 'responder' });
      pollInitiator.attachPeer('peer-poll', {
        sendControl: (m) => pollResponder.onControl('peer-poll', m),
        deliverDatagram: () => {},
        relayRttMs: () => 200,
      });
      pollResponder.attachPeer('peer-poll', {
        sendControl: (m) => pollInitiator.onControl('peer-poll', m),
        deliverDatagram: () => {},
        relayRttMs: () => 200,
      });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(pollCreateCalls).toBe(0);
      expect(pollLogs.filter((entry) => entry.level === 'warn')).toEqual([]);

      pollAvailable = true;
      await vi.advanceTimersByTimeAsync(1_100);
      expect(pollCreateCalls).toBe(1);
      expect(pollInitiator.isActive('peer-poll')).toBe(true);

      pollInitiator.close();
      pollResponder.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('survives a single slow first verification ping when a follow-up sample is fast, and falls back on noteDirectStall', async () => {
    let clock = 1_000;
    let pingIndex = 0;
    const pair = createLinkedRtcRuntimes({ oneWayDelayMs: 5 });
    const origCreate = pair.initiatorRuntime.create;
    pair.initiatorRuntime.create = (id, events) => {
      const session = origCreate(id, events);
      const origSend = session.send.bind(session);
      session.send = (frame) => {
        if (frame[0] === 0x01) {
          pingIndex += 1;
          clock += pingIndex === 1 ? 220 : 25;
        }
        return origSend(frame);
      };
      return session;
    };
    const initiator = new AgentNetWebRtcOverlay({
      runtime: pair.initiatorRuntime,
      role: 'initiator',
      rttHysteresisMs: 15,
      retryBaseMs: 60_000,
      now: () => clock,
    });
    const responder = new AgentNetWebRtcOverlay({
      runtime: pair.responderRuntime,
      role: 'responder',
      now: () => clock,
    });
    try {
      initiator.attachPeer('peer-jitter', {
        sendControl: (m) => responder.onControl('peer-jitter', m),
        deliverDatagram: () => {},
        relayRttMs: () => 50,
      });
      responder.attachPeer('peer-jitter', {
        sendControl: (m) => initiator.onControl('peer-jitter', m),
        deliverDatagram: () => {},
        relayRttMs: () => 50,
      });
      await vi.waitFor(() => {
        expect(initiator.isActive('peer-jitter')).toBe(true);
      });
      expect(pingIndex).toBe(2);
      expect(initiator.rttMs('peer-jitter')).toBe(25);
      expect(initiator.noteDirectStall('peer-jitter')).toBe(true);
      expect(initiator.isActive('peer-jitter')).toBe(false);
    } finally {
      initiator.close();
      responder.close();
    }
  });

  it('preserves failure backoff across availability flaps and non-route network probes while staggering multi-peer offers', async () => {
    vi.useFakeTimers();
    try {
      let available = true;
      const listeners = new Set<(next: boolean) => void>();
      const setAvailable = (next: boolean) => {
        available = next;
        for (const cb of [...listeners]) cb(next);
      };
      const offers: Array<{ peer: string; at: number }> = [];
      let clock = 0;
      const runtime: AgentNetRtcRuntime = {
        isAvailable: () => available,
        onAvailabilityChanged: (cb) => {
          listeners.add(cb);
          return () => { listeners.delete(cb); };
        },
        create(_id, _events) {
          return {
            async offer() {
              offers.push({ peer: _id, at: clock });
              return 'v=0\r\ns=offer\r\n';
            },
            async accept() { throw new Error('initiator only'); },
            async answer() {},
            send() { return false; },
            close() {},
          };
        },
      };
      const initiator = new AgentNetWebRtcOverlay({
        runtime,
        role: 'initiator',
        negotiationTimeoutMs: 1_000,
        retryBaseMs: 5_000,
        retryMaxMs: 300_000,
        offerStaggerMs: 250,
        natProfile: () => ({ natMapping: 'symmetric', portPreserving: false }),
        now: () => clock,
      });
      const advance = async (ms: number) => {
        clock += ms;
        await vi.advanceTimersByTimeAsync(ms);
      };
      try {
        for (const peerId of ['p1', 'p2', 'p3']) {
          initiator.attachPeer(peerId, {
            sendControl: () => {},
            deliverDatagram: () => {},
            relayRttMs: () => 200,
          });
          initiator.onControl(peerId, { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
        }
        await advance(0);
        expect(offers).toHaveLength(1);
        await advance(250);
        expect(offers).toHaveLength(2);
        await advance(250);
        expect(offers).toHaveLength(3);

        await advance(1_100);
        const afterFirstFail = offers.length;
        expect(afterFirstFail).toBe(3);

        setAvailable(false);
        initiator.detachPeer('p1');
        initiator.networkChanged({ resetBackoff: false });
        initiator.attachPeer('p1', { sendControl() {}, deliverDatagram() {}, relayRttMs: () => 200 });
        await advance(500);
        setAvailable(true);
        initiator.onControl('p1', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
        await advance(100);
        expect(offers).toHaveLength(afterFirstFail);

        initiator.networkChanged({ resetBackoff: false });
        await advance(100);
        expect(offers).toHaveLength(afterFirstFail);

        await advance(5_500);
        expect(offers.length).toBeGreaterThanOrEqual(afterFirstFail + 3);
        const afterSecondAttempt = offers.length;

        await advance(1_500);
        initiator.setRelayPreferred('p1', true);
        initiator.setDirectUdp('p2', true);
        initiator.networkChanged({ resetBackoff: false });
        initiator.setRelayPreferred('p1', false);
        initiator.setDirectUdp('p2', false);
        await advance(20_000);
        expect(offers).toHaveLength(afterSecondAttempt);

        initiator.networkChanged();
        await advance(0);
        expect(offers.length).toBe(afterSecondAttempt + 1);
      } finally {
        initiator.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the failure streak when the control channel is replaced after a paused retry deadline has expired', async () => {
    vi.useFakeTimers();
    try {
      let available = true;
      const listeners = new Set<(next: boolean) => void>();
      const setAvailable = (next: boolean) => {
        available = next;
        for (const cb of [...listeners]) cb(next);
      };
      let offers = 0;
      let clock = 0;
      const runtime: AgentNetRtcRuntime = {
        isAvailable: () => available,
        onAvailabilityChanged: (cb) => {
          listeners.add(cb);
          return () => { listeners.delete(cb); };
        },
        create() {
          return {
            async offer() {
              offers += 1;
              return 'v=0\r\ns=offer\r\n';
            },
            async accept() { throw new Error('initiator only'); },
            async answer() {},
            send() { return false; },
            close() {},
          };
        },
      };
      const initiator = new AgentNetWebRtcOverlay({
        runtime,
        role: 'initiator',
        negotiationTimeoutMs: 1_000,
        retryBaseMs: 5_000,
        retryMaxMs: 900_000,
        offerStaggerMs: 0,
        natProfile: () => ({ natMapping: 'symmetric', portPreserving: false }),
        now: () => clock,
      });
      const advance = async (ms: number) => {
        clock += ms;
        await vi.advanceTimersByTimeAsync(ms);
      };
      const attach = () => {
        initiator.attachPeer('p1', { sendControl() {}, deliverDatagram() {}, relayRttMs: () => 200 });
        initiator.onControl('p1', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
      };
      try {
        attach();
        for (let i = 0; i < 5_000 && offers < 6; i += 1) await advance(1_000);
        expect(offers).toBe(6);
        await advance(1_100);

        setAvailable(false);
        await advance(1_000_000);
        initiator.detachPeer('p1');
        initiator.attachPeer('p1', { sendControl() {}, deliverDatagram() {}, relayRttMs: () => 200 });
        setAvailable(true);
        initiator.onControl('p1', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
        await advance(0);
        expect(offers).toBe(7);

        await advance(1_100);
        await advance(30_000);
        expect(offers).toBe(7);
      } finally {
        initiator.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('buffers early bridge datagrams before open, preserves active route on repeat setDirectPreferred, and retries keepalive mid-window', async () => {
    const bridge = createAgentNetRtcBridge();
    const received: Uint8Array[] = [];
    const opened: string[] = [];
    const detach = bridge.attach(() => {});
    try {
      bridge.runtime.create('early-conn', {
        open: (info) => opened.push(info?.route ?? 'direct'),
        datagram: (frame) => received.push(frame),
        closed: () => {},
      });
      bridge.receive({ type: 'datagram', connection: 'early-conn', frame: Uint8Array.of(1, 2, 3) });
      expect(received).toHaveLength(0);
      bridge.receive({ type: 'open', connection: 'early-conn', route: 'direct' });
      expect(opened).toEqual(['direct']);
      expect(received).toEqual([Uint8Array.of(1, 2, 3)]);
    } finally {
      detach();
    }

    vi.useFakeTimers();
    try {
      let clock = 1_000;
      let droppedOneKeepalivePing = false;
      const pair = createLinkedRtcRuntimes();
      const origCreate = pair.initiatorRuntime.create;
      pair.initiatorRuntime.create = (id, events) => {
        const inner = origCreate(id, events);
        const origSend = inner.send.bind(inner);
        inner.send = (frame) => {
          if (frame[0] === 0x01 && !droppedOneKeepalivePing && clock > 2_000) {
            droppedOneKeepalivePing = true;
            return true;
          }
          return origSend(frame);
        };
        return inner;
      };
      const initiator = new AgentNetWebRtcOverlay({
        runtime: pair.initiatorRuntime,
        role: 'initiator',
        pingIntervalMs: 2_000,
        pingTimeoutMs: 2_000,
        retryBaseMs: 60_000,
        now: () => clock,
      });
      const responder = new AgentNetWebRtcOverlay({
        runtime: pair.responderRuntime,
        role: 'responder',
        now: () => clock,
      });
      try {
        initiator.attachPeer('peer-stable', {
          sendControl: (m) => responder.onControl('peer-stable', m),
          deliverDatagram: () => {},
          relayRttMs: () => 150,
        });
        responder.attachPeer('peer-stable', {
          sendControl: (m) => initiator.onControl('peer-stable', m),
          deliverDatagram: () => {},
          relayRttMs: () => 150,
        });
        await vi.advanceTimersByTimeAsync(20);
        expect(initiator.isActive('peer-stable')).toBe(true);

        initiator.setDirectPreferred('peer-stable', true);
        expect(initiator.isActive('peer-stable')).toBe(true);

        clock += 2_000;
        await vi.advanceTimersByTimeAsync(2_000);
        expect(droppedOneKeepalivePing).toBe(true);
        clock += 1_100;
        await vi.advanceTimersByTimeAsync(1_100);
        expect(initiator.isActive('peer-stable')).toBe(true);
      } finally {
        initiator.close();
        responder.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('applies responder cooldown after repeated negotiation failures', async () => {
    vi.useFakeTimers();
    try {
      let acceptCalls = 0;
      let clock = 10_000;
      const runtime: AgentNetRtcRuntime = {
        create(_id, events): AgentNetRtcSession {
          return {
            async offer() { return 'v=0\r\n'; },
            async accept() {
              acceptCalls += 1;
              throw new Error('accept-failed');
            },
            async answer() {},
            send() { return true; },
            close() { events.closed('closed'); },
          };
        },
      };
      const responder = new AgentNetWebRtcOverlay({
        runtime,
        role: 'responder',
        retryBaseMs: 5_000,
        now: () => clock,
      });
      try {
        responder.attachPeer('peer-flaky', {
          sendControl: () => {},
          deliverDatagram: () => {},
          relayRttMs: () => 100,
        });
        for (let i = 1; i <= 5; i += 1) {
          responder.onControl('peer-flaky', { rtcSignal: { v: 1, id: `offer-${i}`, action: 'offer', sdp: 'v=0\r\n' } });
          await vi.advanceTimersByTimeAsync(10);
          clock += 10;
        }
        expect(acceptCalls).toBe(5);
        responder.onControl('peer-flaky', { rtcSignal: { v: 1, id: 'offer-6', action: 'offer', sdp: 'v=0\r\n' } });
        await vi.advanceTimersByTimeAsync(10);
        expect(acceptCalls).toBe(5);
        clock += 6_000;
        responder.onControl('peer-flaky', { rtcSignal: { v: 1, id: 'offer-7', action: 'offer', sdp: 'v=0\r\n' } });
        await vi.advanceTimersByTimeAsync(10);
        expect(acceptCalls).toBe(6);
      } finally {
        responder.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['while waiting to retry', 1_000, 17_000],
    ['after the wait has run out', 60_000, 67_000],
  ])('keeps the failure count when the app reconnects %s, and forgets it on a new network', async (_when, pauseMs, thirdOfferAt) => {
    vi.useFakeTimers();
    try {
      let clock = 0;
      const offers: number[] = [];
      const retryMemory: AgentNetRtcRetryMemory = new Map();
      const connect = () => {
        const overlay = new AgentNetWebRtcOverlay({
          runtime: { create: () => ({
            async offer() { offers.push(clock); return 'v=0\r\ns=offer\r\n'; },
            async accept() { throw new Error('initiator only'); },
            async answer() {}, send: () => false, close() {},
          }) },
          role: 'initiator', negotiationTimeoutMs: 1_000, retryBaseMs: 5_000, offerStaggerMs: 0, retryMemory, now: () => clock,
        });
        overlay.attachPeer('host', { sendControl() {}, deliverDatagram() {}, relayRttMs: () => 200 });
        overlay.onControl('host', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
        return overlay;
      };
      const advance = async (ms: number) => {
        for (const end = clock + ms; clock < end;) { clock += 500; await vi.advanceTimersByTimeAsync(500); }
      };

      const first = connect();
      await advance(7_000);
      expect(offers).toEqual([0, 6_000]);
      first.close();
      expect(retryMemory.get('host')?.failures).toBe(2);

      await advance(pauseMs);
      const second = connect();
      await advance(35_000);
      expect(offers.slice(2)).toEqual([thirdOfferAt, thirdOfferAt + 21_000]);
      second.networkChanged();
      second.close();
      expect(retryMemory.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('escalates backoff on repeated peer-closed rejections and preserves cooldown when detached mid-attempt', async () => {
    vi.useFakeTimers();
    try {
      let clock = 0;
      const offers: Array<{ id: string; at: number }> = [];
      const retryMemory: AgentNetRtcRetryMemory = new Map();
      const connect = () => {
        const overlay = new AgentNetWebRtcOverlay({
          runtime: {
            create: () => ({
              async offer() { return 'v=0\r\ns=offer\r\n'; },
              async accept() { throw new Error('initiator only'); },
              async answer() {},
              send: () => false,
              close() {},
            }),
          },
          role: 'initiator',
          negotiationTimeoutMs: 12_000,
          retryBaseMs: 5_000,
          offerStaggerMs: 0,
          retryMemory,
          now: () => clock,
        });
        overlay.attachPeer('host', {
          sendControl(message) {
            const sig = message.rtcSignal as { action?: string; id?: string } | undefined;
            if (sig?.action === 'offer' && sig.id) offers.push({ id: sig.id, at: clock });
          },
          deliverDatagram() {},
          relayRttMs: () => 50,
        });
        overlay.onControl('host', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
        return overlay;
      };
      const advance = async (ms: number) => {
        for (const end = clock + ms; clock < end;) {
          const step = Math.min(500, end - clock);
          clock += step;
          await vi.advanceTimersByTimeAsync(step);
        }
      };

      const first = connect();
      await advance(500);
      expect(offers).toHaveLength(1);
      first.onControl('host', { rtcSignal: { v: 1, id: offers[0]!.id, action: 'close' } });

      await advance(5_000);
      expect(offers).toHaveLength(2);
      first.onControl('host', { rtcSignal: { v: 1, id: offers[1]!.id, action: 'close' } });

      await advance(39_500);
      expect(offers).toHaveLength(2);
      await advance(500);
      expect(offers).toHaveLength(3);

      first.close();
      expect(retryMemory.get('host')?.failures).toBe(2);
      expect(retryMemory.get('host')!.retryAt).toBeGreaterThan(clock);

      await advance(2_000);
      const second = connect();
      await advance(1_000);
      expect(offers).toHaveLength(3);
      second.close();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('selectRelayTlsIceServers', () => {
    it.each([
      {
        name: 'prefers turns:443 over other turns/turn-tcp tiers and keeps STUN for responder',
        input: [
          { urls: ['stun:stun.cloudflare.com:3478'] },
          {
            urls: [
              'turn:turn.cloudflare.com:3478?transport=udp',
              'turn:turn.cloudflare.com:3478?transport=tcp',
              'turn:turn.cloudflare.com:80?transport=tcp',
              'turns:turn.cloudflare.com:5349?transport=tcp',
              'turns:turn.cloudflare.com:443?transport=tcp',
            ],
            username: 'u',
            credential: 'p',
          },
        ] as AgentNetIceServer[],
        expectedLocalUrls: ['turns:turn.cloudflare.com:443?transport=tcp'],
        expectedRemoteFirst: ['stun:stun.cloudflare.com:3478'],
      },
      {
        name: 'falls back to non-443 turns when turns:443 is absent',
        input: [
          {
            urls: [
              'turn:turn.cloudflare.com:443?transport=tcp',
              'turns:turn.cloudflare.com:5349?transport=tcp',
            ],
            username: 'u',
            credential: 'p',
          },
        ] as AgentNetIceServer[],
        expectedLocalUrls: ['turns:turn.cloudflare.com:5349?transport=tcp'],
        expectedRemoteFirst: ['turns:turn.cloudflare.com:5349?transport=tcp'],
      },
      {
        name: 'falls back to turn:443/80?transport=tcp when no turns URL exists',
        input: [
          {
            urls: [
              'turn:turn.cloudflare.com:3478?transport=tcp',
              'turn:turn.cloudflare.com:80?transport=tcp',
            ],
            username: 'u',
            credential: 'p',
          },
        ] as AgentNetIceServer[],
        expectedLocalUrls: ['turn:turn.cloudflare.com:80?transport=tcp'],
        expectedRemoteFirst: ['turn:turn.cloudflare.com:80?transport=tcp'],
      },
      {
        name: 'falls back to generic turn?transport=tcp as tier 3',
        input: [
          {
            urls: ['turn:turn.cloudflare.com:3478?transport=tcp'],
            username: 'u',
            credential: 'p',
          },
        ] as AgentNetIceServer[],
        expectedLocalUrls: ['turn:turn.cloudflare.com:3478?transport=tcp'],
        expectedRemoteFirst: ['turn:turn.cloudflare.com:3478?transport=tcp'],
      },
    ])('$name', ({ input, expectedLocalUrls, expectedRemoteFirst }) => {
      const result = selectRelayTlsIceServers(input);
      expect(result).not.toBeNull();
      expect(result!.local[0]!.urls).toEqual(expectedLocalUrls);
      expect(result!.remote[0]!.urls).toEqual(expectedRemoteFirst);
    });

    it.each([
      {
        name: 'returns null for UDP-only TURN and STUN',
        input: [
          { urls: ['stun:stun.cloudflare.com:3478'] },
          { urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'u', credential: 'p' },
        ] as AgentNetIceServer[],
      },
      {
        name: 'returns null when credentials are missing or hostname is disallowed',
        input: [
          { urls: ['turns:turn.cloudflare.com:443?transport=tcp'] },
          { urls: ['turns:evil.example.com:443?transport=tcp'], username: 'u', credential: 'p' },
        ] as AgentNetIceServer[],
      },
    ])('$name', ({ input }) => {
      expect(selectRelayTlsIceServers(input)).toBeNull();
    });
  });

  describe('relay-tls fallback and two-phase negotiation timeout', () => {
    const MIXED_ICE: AgentNetIceServer[] = [
      { urls: ['stun:stun.cloudflare.com:3478'] },
      {
        urls: [
          'turn:turn.cloudflare.com:3478?transport=udp',
          'turns:turn.cloudflare.com:443?transport=tcp',
        ],
        username: 'u',
        credential: 'p',
      },
    ];

    it('pivots to sticky relay-tls after post-answer connect failure only when runtime supportsIceTransportPolicy, caps fast retry, and reverts after 2 relay-tls failures', async () => {
      vi.useFakeTimers();
      try {
        let clock = 1_000;
        const offers: Array<{ at: number; iceServers: readonly AgentNetIceServer[]; options?: AgentNetRtcOfferOptions }> = [];
        const sentSignals: Array<{ id: string; iceServers?: AgentNetIceServer[] }> = [];
        const sessionEvents: AgentNetRtcSessionEvents[] = [];
        const runtime: AgentNetRtcRuntime = {
          supportsIceTransportPolicy: true,
          loadIceServers: async () => MIXED_ICE,
          create(_id, events): AgentNetRtcSession {
            sessionEvents.push(events);
            return {
              async offer(iceServers, options) {
                offers.push({ at: clock, iceServers, options });
                return 'v=0\r\ns=offer\r\n';
              },
              async accept() { throw new Error('initiator only'); },
              async answer() {},
              send: () => false,
              close() {},
            };
          },
        };
        const overlay = new AgentNetWebRtcOverlay({
          runtime,
          role: 'initiator',
          negotiationTimeoutMs: 5_000,
          retryBaseMs: 5_000,
          offerStaggerMs: 0,
          now: () => clock,
        });
        const port: AgentNetRtcPeerPort = {
          sendControl(msg) {
            const sig = msg.rtcSignal as { action?: string; id?: string; iceServers?: AgentNetIceServer[] } | undefined;
            if (sig?.action === 'offer' && sig.id) {
              sentSignals.push({ id: sig.id, iceServers: sig.iceServers });
            }
          },
          deliverDatagram() {},
          relayRttMs: () => 200,
        };
        overlay.attachPeer('peer-a', port);
        overlay.onControl('peer-a', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
        await vi.advanceTimersByTimeAsync(0);
        expect(offers).toHaveLength(1);
        expect(offers[0]!.options).toBeUndefined();

        overlay.onControl('peer-a', { rtcSignal: { v: 1, id: sentSignals[0]!.id, action: 'answer', sdp: 'v=0\r\ns=ans\r\n' } });
        await vi.advanceTimersByTimeAsync(0);
        sessionEvents[0]!.closed('network-failed');

        clock += 1_000;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(offers).toHaveLength(2);
        expect(offers[1]!.options).toEqual({ iceTransportPolicy: 'relay' });
        expect(offers[1]!.iceServers).toEqual([
          { urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'p' },
        ]);
        expect(sentSignals[1]!.iceServers?.[0]?.urls).toEqual(['stun:stun.cloudflare.com:3478']);

        overlay.onControl('peer-a', { rtcSignal: { v: 1, id: sentSignals[1]!.id, action: 'answer', sdp: 'v=0\r\ns=ans\r\n' } });
        await vi.advanceTimersByTimeAsync(0);
        sessionEvents[1]!.closed('network-failed');

        clock += 5_000;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(offers).toHaveLength(3);
        expect(offers[2]!.options).toEqual({ iceTransportPolicy: 'relay' });

        overlay.onControl('peer-a', { rtcSignal: { v: 1, id: sentSignals[2]!.id, action: 'answer', sdp: 'v=0\r\ns=ans\r\n' } });
        await vi.advanceTimersByTimeAsync(0);
        sessionEvents[2]!.closed('network-failed');

        clock += 10_000;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(offers).toHaveLength(4);
        expect(offers[3]!.options).toBeUndefined();
        overlay.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it('never pivots to relay-tls when runtime does not declare supportsIceTransportPolicy', async () => {
      vi.useFakeTimers();
      try {
        let clock = 1_000;
        const offers: Array<AgentNetRtcOfferOptions | undefined> = [];
        const sentIds: string[] = [];
        const eventsList: AgentNetRtcSessionEvents[] = [];
        const overlay = new AgentNetWebRtcOverlay({
          runtime: {
            loadIceServers: async () => MIXED_ICE,
            create(_id, events): AgentNetRtcSession {
              eventsList.push(events);
              return {
                async offer(_ice, options) {
                  offers.push(options);
                  return 'v=0\r\ns=offer\r\n';
                },
                async accept() { throw new Error('initiator only'); },
                async answer() {},
                send: () => false,
                close() {},
              };
            },
          },
          role: 'initiator',
          negotiationTimeoutMs: 5_000,
          retryBaseMs: 5_000,
          offerStaggerMs: 0,
          now: () => clock,
        });
        overlay.attachPeer('peer-native', {
          sendControl(msg) {
            const sig = msg.rtcSignal as { action?: string; id?: string } | undefined;
            if (sig?.action === 'offer' && sig.id) sentIds.push(sig.id);
          },
          deliverDatagram() {},
          relayRttMs: () => 200,
        });
        overlay.onControl('peer-native', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
        await vi.advanceTimersByTimeAsync(0);
        overlay.onControl('peer-native', { rtcSignal: { v: 1, id: sentIds[0]!, action: 'answer', sdp: 'v=0\r\ns=ans\r\n' } });
        await vi.advanceTimersByTimeAsync(0);
        eventsList[0]!.closed('network-failed');

        clock += 5_000;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(offers).toEqual([undefined, undefined]);
        overlay.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it('persists sticky relay-tls across detach/attach, resets on setDirectPreferred(true), and fences stale networkEpoch failures', async () => {
      vi.useFakeTimers();
      try {
        let clock = 1_000;
        const retryMemory: AgentNetRtcRetryMemory = new Map();
        const offers: Array<AgentNetRtcOfferOptions | undefined> = [];
        const sentIds: string[] = [];
        const eventsList: AgentNetRtcSessionEvents[] = [];
        const overlay = new AgentNetWebRtcOverlay({
          runtime: {
            supportsIceTransportPolicy: true,
            loadIceServers: async () => MIXED_ICE,
            create(_id, events): AgentNetRtcSession {
              eventsList.push(events);
              return {
                async offer(_ice, options) {
                  offers.push(options);
                  return 'v=0\r\ns=offer\r\n';
                },
                async accept() { throw new Error('initiator only'); },
                async answer() {},
                send: () => false,
                close() {},
              };
            },
          },
          role: 'initiator',
          retryMemory,
          negotiationTimeoutMs: 5_000,
          retryBaseMs: 5_000,
          offerStaggerMs: 0,
          now: () => clock,
        });
        const makePort = (): AgentNetRtcPeerPort => ({
          sendControl(msg) {
            const sig = msg.rtcSignal as { action?: string; id?: string } | undefined;
            if (sig?.action === 'offer' && sig.id) sentIds.push(sig.id);
          },
          deliverDatagram() {},
          relayRttMs: () => 200,
        });
        const port1 = makePort();
        overlay.attachPeer('peer-b', port1);
        overlay.onControl('peer-b', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
        await vi.advanceTimersByTimeAsync(0);
        overlay.onControl('peer-b', { rtcSignal: { v: 1, id: sentIds[0]!, action: 'answer', sdp: 'v=0\r\ns=ans\r\n' } });
        await vi.advanceTimersByTimeAsync(0);
        eventsList[0]!.closed('network-failed');

        overlay.detachPeer('peer-b', port1);
        expect(retryMemory.get('peer-b')?.relayTlsUntil).toBeGreaterThan(clock);

        const port2 = makePort();
        overlay.attachPeer('peer-b', port2);
        overlay.onControl('peer-b', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
        await vi.advanceTimersByTimeAsync(0);
        expect(offers[1]).toEqual({ iceTransportPolicy: 'relay' });

        overlay.setDirectPreferred('peer-b', true, port2);
        await vi.advanceTimersByTimeAsync(0);
        expect(offers[2]).toBeUndefined();

        overlay.setDirectPreferred('peer-b', false, port2);
        overlay.onControl('peer-b', { rtcSignal: { v: 1, id: sentIds[2]!, action: 'answer', sdp: 'v=0\r\ns=ans\r\n' } });
        await vi.advanceTimersByTimeAsync(0);
        overlay.networkChanged({ resetBackoff: true });
        eventsList[2]!.closed('network-failed');
        await vi.advanceTimersByTimeAsync(0);
        expect(offers[3]).toBeUndefined();
        overlay.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it('re-arms negotiation timer once upon Answer and widens default post-answer budget for high relay RTT', async () => {
      vi.useFakeTimers();
      try {
        let clock = 1_000;
        const sentIds: string[] = [];
        const logs: string[] = [];
        const overlay = new AgentNetWebRtcOverlay({
          runtime: {
            supportsIceTransportPolicy: true,
            loadIceServers: async () => MIXED_ICE,
            create(): AgentNetRtcSession {
              return {
                async offer() { return 'v=0\r\ns=offer\r\n'; },
                async accept() { throw new Error('initiator only'); },
                async answer() {},
                send: () => false,
                close() {},
              };
            },
          },
          role: 'initiator',
          offerStaggerMs: 0,
          now: () => clock,
          onLog: (_level, msg) => logs.push(msg),
        });
        overlay.attachPeer('peer-high-rtt', {
          sendControl(msg) {
            const sig = msg.rtcSignal as { action?: string; id?: string } | undefined;
            if (sig?.action === 'offer' && sig.id) sentIds.push(sig.id);
          },
          deliverDatagram() {},
          relayRttMs: () => 2_000,
        });
        overlay.onControl('peer-high-rtt', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
        await vi.advanceTimersByTimeAsync(0);

        clock += 10_000;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(logs.some((m) => m.includes('negotiation-timeout'))).toBe(false);

        overlay.onControl('peer-high-rtt', { rtcSignal: { v: 1, id: sentIds[0]!, action: 'answer', sdp: 'v=0\r\ns=ans\r\n' } });
        await vi.advanceTimersByTimeAsync(0);

        clock += 20_000;
        await vi.advanceTimersByTimeAsync(20_000);
        expect(logs.some((m) => m.includes('negotiation-timeout'))).toBe(false);

        clock += 5_000;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(logs.some((m) => m.includes('negotiation-timeout') && m.includes('nextPolicy=relay-tls'))).toBe(true);
        overlay.close();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('createDomAgentNetRtcRuntime relay-only policy and early ICE settle', () => {
    it('passes iceTransportPolicy=relay, settles early after relay candidate, fails fast if relay candidate missing, and preserves forced turn route', async () => {
      vi.useFakeTimers();
      const prevRtc = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
      try {
        const constructedConfigs: Array<Record<string, unknown>> = [];
        let emitRelayCandidate = true;
        let lastPc: FakePc | null = null;

        class FakePc extends EventTarget {
          iceGatheringState = 'gathering';
          connectionState = 'new';
          iceConnectionState = 'new';
          localDescription: { type: string; sdp: string } | null = null;
          ondatachannel: ((ev: { channel: unknown }) => void) | null = null;
          onconnectionstatechange: (() => void) | null = null;
          oniceconnectionstatechange: (() => void) | null = null;
          channel: {
            label: string;
            ordered: boolean;
            maxRetransmits: number;
            binaryType: string;
            bufferedAmount: number;
            bufferedAmountLowThreshold: number;
            readyState: string;
            onopen: (() => void) | null;
            onclose: (() => void) | null;
            onerror: (() => void) | null;
            onmessage: ((ev: { data: unknown }) => void) | null;
            close: () => void;
          } | null = null;

          constructor(config: Record<string, unknown>) {
            super();
            constructedConfigs.push(config);
            lastPc = this;
          }
          createDataChannel(label: string, opts: { ordered: boolean; maxRetransmits: number }) {
            this.channel = {
              label,
              ordered: opts.ordered,
              maxRetransmits: opts.maxRetransmits,
              binaryType: 'arraybuffer',
              bufferedAmount: 0,
              bufferedAmountLowThreshold: 0,
              readyState: 'connecting',
              onopen: null,
              onclose: null,
              onerror: null,
              onmessage: null,
              close() {},
            };
            return this.channel;
          }
          async createOffer() { return { type: 'offer', sdp: 'v=0\r\ns=o\r\n' }; }
          async setLocalDescription(desc: { type: string; sdp: string }) {
            this.localDescription = { ...desc };
            setTimeout(() => {
              if (emitRelayCandidate) {
                this.localDescription = {
                  type: desc.type,
                  sdp: `${desc.sdp}a=candidate:1 1 udp 16777215 198.51.100.1 443 typ relay\r\n`,
                };
                this.dispatchEvent(Object.assign(new Event('icecandidate'), {
                  candidate: { candidate: 'candidate:1 1 udp 16777215 198.51.100.1 443 typ relay', type: 'relay', relayProtocol: 'tls' },
                  url: 'turns:turn.cloudflare.com:443?transport=tcp',
                }));
              } else {
                this.iceGatheringState = 'complete';
                this.dispatchEvent(new Event('icegatheringstatechange'));
              }
            }, 50);
          }
          async getStats() {
            return new Map([
              ['pair-1', { type: 'candidate-pair', id: 'pair-1', state: 'succeeded', selected: true, localCandidateId: 'c1', remoteCandidateId: 'c2' }],
              ['c1', { type: 'local-candidate', id: 'c1', candidateType: 'host' }],
              ['c2', { type: 'remote-candidate', id: 'c2', candidateType: 'host' }],
            ]);
          }
          close() {}
        }

        (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = FakePc;
        const runtime = createDomAgentNetRtcRuntime();
        expect(runtime.supportsIceTransportPolicy).toBe(true);

        const openInfos: Array<{ route?: AgentNetRtcRoute } | undefined> = [];
        const routeChanges: AgentNetRtcRoute[] = [];
        const session = runtime.create('s1', {
          open: (info) => openInfos.push(info),
          datagram() {},
          routeChanged: (r) => routeChanges.push(r),
          closed() {},
        });
        const offerPromise = session.offer(
          [{ urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'p' }],
          { iceTransportPolicy: 'relay' },
        );
        await vi.advanceTimersByTimeAsync(260);
        const sdp = await offerPromise;
        expect(sdp).toContain('typ relay');
        expect(constructedConfigs[0]?.iceTransportPolicy).toBe('relay');

        lastPc!.channel!.readyState = 'open';
        lastPc!.channel!.onopen?.();
        await vi.advanceTimersByTimeAsync(0);
        expect(openInfos).toEqual([{ route: 'turn' }]);
        expect(routeChanges).toEqual([]);
        session.close();

        emitRelayCandidate = false;
        const missingRelaySession = runtime.create('s2', { open() {}, datagram() {}, closed() {} });
        const rejectPromise = missingRelaySession.offer(
          [{ urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'p' }],
          { iceTransportPolicy: 'relay' },
        );
        const caught = rejectPromise.catch((err: unknown) => err);
        await vi.advanceTimersByTimeAsync(60);
        expect(await caught).toMatchObject({ message: 'RTC_RELAY_CANDIDATE_MISSING' });
        missingRelaySession.close();
      } finally {
        (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = prevRtc;
        vi.useRealTimers();
      }
    });

    it('forwards iceTransportPolicy=relay across createAgentNetRtcBridge and createAgentNetRtcHost', async () => {
      const receivedOptions: Array<AgentNetRtcOfferOptions | undefined> = [];
      const bridge = createAgentNetRtcBridge();
      const host = createAgentNetRtcHost(
        {
          supportsIceTransportPolicy: true,
          create(): AgentNetRtcSession {
            return {
              async offer(_ice, options) {
                receivedOptions.push(options);
                return 'v=0\r\ns=bridged\r\n';
              },
              async accept() { return 'v=0\r\ns=ans\r\n'; },
              async answer() {},
              send: () => true,
              close() {},
            };
          },
        },
        (event) => queueMicrotask(() => bridge.receive(event)),
      );
      const detach = bridge.attach((cmd) => queueMicrotask(() => { void host.command(cmd); }));
      expect(bridge.runtime.supportsIceTransportPolicy).toBe(true);
      const session = bridge.runtime.create('conn-1', { open() {}, datagram() {}, closed() {} });
      const sdp = await session.offer(
        [{ urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'p' }],
        { iceTransportPolicy: 'relay' },
      );
      expect(sdp).toBe('v=0\r\ns=bridged\r\n');
      expect(receivedOptions).toEqual([{ iceTransportPolicy: 'relay' }]);
      session.close();
      detach();
      host.dispose();
    });

    it('preserves full gather budget when turns is configured and UDP relay arrives before a late TLS relay', async () => {
      vi.useFakeTimers();
      const prevRtc = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
      try {
        let emitLateTls = true;

        class OrderedCandidatePc extends EventTarget {
          iceGatheringState = 'gathering';
          connectionState = 'new';
          iceConnectionState = 'new';
          localDescription: { type: string; sdp: string } | null = null;
          ondatachannel: ((ev: { channel: unknown }) => void) | null = null;
          onconnectionstatechange: (() => void) | null = null;
          oniceconnectionstatechange: (() => void) | null = null;

          async setRemoteDescription() {}
          async createAnswer() { return { type: 'answer', sdp: 'v=0\r\ns=a\r\n' }; }
          async setLocalDescription(desc: { type: string; sdp: string }) {
            this.localDescription = { ...desc };
            setTimeout(() => {
              this.localDescription = {
                type: desc.type,
                sdp: `${this.localDescription!.sdp}a=candidate:1 1 udp 16777215 198.51.100.10 3478 typ relay\r\n`,
              };
              this.dispatchEvent(Object.assign(new Event('icecandidate'), {
                candidate: {
                  candidate: 'candidate:1 1 udp 16777215 198.51.100.10 3478 typ relay',
                  type: 'relay',
                  relayProtocol: 'udp',
                },
                url: 'turn:turn.cloudflare.com:3478?transport=udp',
              }));
            }, 30);
            if (emitLateTls) {
              setTimeout(() => {
                this.localDescription = {
                  type: desc.type,
                  sdp: `${this.localDescription!.sdp}a=candidate:2 1 udp 16777214 198.51.100.20 443 typ relay\r\n`,
                };
                this.dispatchEvent(Object.assign(new Event('icecandidate'), {
                  candidate: {
                    candidate: 'candidate:2 1 udp 16777214 198.51.100.20 443 typ relay',
                    type: 'relay',
                    relayProtocol: 'tls',
                  },
                  url: 'turns:turn.cloudflare.com:443?transport=tcp',
                }));
              }, 900);
              setTimeout(() => {
                this.iceGatheringState = 'complete';
                this.dispatchEvent(new Event('icegatheringstatechange'));
              }, 950);
            }
          }
          close() {}
        }

        (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = OrderedCandidatePc;
        const runtime = createDomAgentNetRtcRuntime();
        const iceServers: AgentNetIceServer[] = [
          { urls: ['stun:stun.cloudflare.com:3478'] },
          {
            urls: [
              'turn:turn.cloudflare.com:3478?transport=udp',
              'turns:turn.cloudflare.com:443?transport=tcp',
            ],
            username: 'u',
            credential: 'p',
          },
        ];

        const first = runtime.create('s-ordered', { open() {}, datagram() {}, closed() {} });
        let firstResolved: string | null = null;
        const firstPromise = first.accept('v=0\r\ns=offer\r\n', iceServers).then((sdp) => {
          firstResolved = sdp;
          return sdp;
        });

        await vi.advanceTimersByTimeAsync(450);
        expect(firstResolved).toBeNull();

        await vi.advanceTimersByTimeAsync(500);
        const firstSdp = await firstPromise;
        expect(firstSdp).toContain('198.51.100.10 3478 typ relay');
        expect(firstSdp).toContain('198.51.100.20 443 typ relay');
        first.close();

        emitLateTls = false;
        const second = runtime.create('s-no-tls', { open() {}, datagram() {}, closed() {} });
        let secondResolved: string | null = null;
        const secondPromise = second.accept('v=0\r\ns=offer\r\n', iceServers).then((sdp) => {
          secondResolved = sdp;
          return sdp;
        });

        await vi.advanceTimersByTimeAsync(2_900);
        expect(secondResolved).toBeNull();

        await vi.advanceTimersByTimeAsync(150);
        const secondSdp = await secondPromise;
        expect(secondSdp).toContain('198.51.100.10 3478 typ relay');
        second.close();
      } finally {
        (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = prevRtc;
        vi.useRealTimers();
      }
    });
  });

  describe('direct UDP grace, keepalive RTT degradation, pairType diagnostics, and send drop telemetry', () => {
    it('extends a remembered ordinary retry when direct UDP fallback grace starts', async () => {
      vi.useFakeTimers();
      try {
        let clock = 1_000;
        let directUdp = false;
        let failOffer = true;
        const offers: string[] = [];
        const runtime: AgentNetRtcRuntime = {
          create(id) {
            return {
              offer: async () => {
                offers.push(id);
                if (failOffer) throw new Error('offer-failed');
                return 'v=0\r\n';
              },
              accept: async () => 'v=0\r\n',
              answer: async () => {},
              send: () => true,
              close: () => {},
            };
          },
        };
        const initiator = new AgentNetWebRtcOverlay({
          runtime,
          role: 'initiator',
          now: () => clock,
          directUdpFallbackGraceMs: 2_500,
          retryBaseMs: 6_000,
          offerStaggerMs: 0,
        });
        const advance = async (ms: number) => {
          clock += ms;
          await vi.advanceTimersByTimeAsync(ms);
        };
        const makePort = () => ({
          sendControl: () => {},
          deliverDatagram: () => {},
          relayRttMs: () => 5,
          isDirectUdp: () => directUdp,
        });
        try {
          initiator.attachPeer('peer-retry-grace', makePort());
          initiator.onControl('peer-retry-grace', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
          await advance(0);
          expect(offers).toHaveLength(1);

          initiator.detachPeer('peer-retry-grace');
          directUdp = true;
          initiator.attachPeer('peer-retry-grace', makePort());
          initiator.onControl('peer-retry-grace', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
          await advance(0);
          await advance(5_000);

          directUdp = false;
          initiator.setDirectUdp('peer-retry-grace', false);
          failOffer = false;
          await advance(1_000);
          expect(offers).toHaveLength(1);
          await advance(1_499);
          expect(offers).toHaveLength(1);
          await advance(1);
          expect(offers).toHaveLength(2);
        } finally {
          initiator.close();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('delays WebRTC offer for 2.5s after direct UDP drops, cancels on quick recovery, and bypasses grace on first connect or full network switch', async () => {
      vi.useFakeTimers();
      try {
        let clock = 1_000;
        const advance = async (ms: number) => {
          clock += ms;
          await vi.advanceTimersByTimeAsync(ms);
        };
        const offers: string[] = [];
        const runtime: AgentNetRtcRuntime = {
          create(id) {
            return {
              offer: async () => {
                offers.push(id);
                return 'v=0\r\n';
              },
              accept: async () => 'v=0\r\n',
              answer: async () => {},
              send: () => true,
              close: () => {},
            };
          },
        };
        const initiator = new AgentNetWebRtcOverlay({
          runtime,
          role: 'initiator',
          now: () => clock,
          offerStaggerMs: 0,
        });
        try {
          let lanDirect = true;
          initiator.attachPeer('lan-peer', {
            sendControl: () => {},
            deliverDatagram: () => {},
            relayRttMs: () => 5,
            isDirectUdp: () => lanDirect,
          });
          initiator.onControl('lan-peer', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
          await advance(0);
          expect(offers).toHaveLength(0);

          lanDirect = false;
          initiator.setDirectUdp('lan-peer', false);
          await advance(2_000);
          expect(offers).toHaveLength(0);

          initiator.networkChanged({ resetBackoff: false });
          await advance(499);
          expect(offers).toHaveLength(0);

          lanDirect = true;
          initiator.setDirectUdp('lan-peer', true);
          await advance(10_000);
          expect(offers).toHaveLength(0);

          lanDirect = false;
          initiator.setDirectUdp('lan-peer', false);
          await advance(2_499);
          expect(offers).toHaveLength(0);
          await advance(1);
          expect(offers).toHaveLength(1);

          lanDirect = true;
          initiator.setDirectUdp('lan-peer', true);
          lanDirect = false;
          initiator.setDirectUdp('lan-peer', false);
          await advance(500);
          expect(offers).toHaveLength(1);
          initiator.networkChanged({ resetBackoff: true });
          await advance(0);
          expect(offers).toHaveLength(2);

          lanDirect = true;
          initiator.setDirectUdp('lan-peer', true);
          initiator.networkChanged({ resetBackoff: true });
          await advance(0);
          lanDirect = false;
          initiator.setDirectUdp('lan-peer', false, undefined, { bypassFallbackGrace: true });
          await advance(0);
          expect(offers).toHaveLength(3);

          lanDirect = true;
          initiator.setDirectUdp('lan-peer', true);
          initiator.networkChanged({ resetBackoff: true });
          await advance(0);
          lanDirect = false;
          initiator.setDirectUdp('lan-peer', false);
          await advance(2_499);
          expect(offers).toHaveLength(3);
          await advance(1);
          expect(offers).toHaveLength(4);

          initiator.attachPeer('cell-peer', {
            sendControl: () => {},
            deliverDatagram: () => {},
            relayRttMs: () => 50,
            isDirectUdp: () => false,
          });
          initiator.onControl('cell-peer', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
          await advance(0);
          expect(offers).toHaveLength(5);
        } finally {
          initiator.close();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['in-flight retry', 'slow streak', 'soft recovery', 'retry wins', 'original wins'] as const)(
      'keeps only current keepalive samples with %s',
      async (scenario) => {
        vi.useFakeTimers();
        const pongs: Array<() => void> = [];
        const runtime: AgentNetRtcRuntime = {
          create: (_id, events) => ({
            offer: async () => 'v=0\r\n',
            accept: async () => 'v=0\r\n',
            answer: async () => events.open({ route: 'direct' }),
            send(frame) {
              if (frame[0] === 0x01) {
                const pong = Uint8Array.of(0x02, ...frame.subarray(1));
                pongs.push(() => events.datagram(pong));
              }
              return true;
            },
            close: () => {},
          }),
        };
        const overlay = new AgentNetWebRtcOverlay({ runtime, role: 'initiator', now: Date.now, offerStaggerMs: 0 });
        try {
          overlay.attachPeer('peer', {
            sendControl: (message) => {
              const signal = parseAgentNetRtcSignal(message.rtcSignal);
              if (signal?.action === 'offer') {
                overlay.onControl('peer', { rtcSignal: { v: 1, id: signal.id, action: 'answer', sdp: 'v=0\r\n' } });
              }
            },
            deliverDatagram: () => {},
            relayRttMs: () => 25,
          });
          overlay.onControl('peer', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
          await vi.advanceTimersByTimeAsync(5);
          pongs.shift()!();
          expect(overlay.isActive('peer')).toBe(true);
          if (scenario === 'retry wins' || scenario === 'original wins') {
            await vi.advanceTimersByTimeAsync(6_760);
            expect(pongs).toHaveLength(2);
            if (scenario === 'original wins') {
              pongs.shift()!();
              expect(overlay.rttMs('peer')).toBe(1_760);
            }
            pongs.pop()!();
            expect(overlay.rttMs('peer')).toBe(10);
            await vi.advanceTimersByTimeAsync(5_000);
            pongs.pop()!();
            for (const delayed of pongs) delayed();
            expect(overlay.isActive('peer')).toBe(true);
            expect(overlay.rttMs('peer')).toBe(10);
            return;
          }
          await vi.advanceTimersByTimeAsync(5_100);
          if (scenario === 'in-flight retry') {
            await vi.advanceTimersByTimeAsync(1_650);
            expect(pongs).toHaveLength(2);
          } else {
            pongs.shift()!();
            await vi.advanceTimersByTimeAsync(4_900);
          }
          overlay.networkChanged({ resetBackoff: scenario !== 'soft recovery' });
          await vi.advanceTimersByTimeAsync(105);
          pongs.shift()!();
          if (scenario === 'in-flight retry') pongs.shift()!();
          if (scenario === 'soft recovery') {
            expect(overlay.isActive('peer')).toBe(false);
            return;
          }
          expect(overlay.rttMs('peer')).toBe(scenario === 'in-flight retry' ? 5 : 100);
          pongs.shift()!();
          expect(overlay.rttMs('peer')).toBe(105);
          expect(overlay.isActive('peer')).toBe(true);
          await vi.advanceTimersByTimeAsync(5_045);
          pongs.pop()!();
          for (const late of pongs) late();
          expect(overlay.rttMs('peer')).toBe(150);
          expect(overlay.isActive('peer')).toBe(true);
        } finally {
          overlay.close();
          vi.useRealTimers();
        }
      },
    );

    it('downgrades active webrtc(direct) after repeated slow pongs but discards the relay baseline on a full network reset', async () => {
      vi.useFakeTimers();
      try {
        let clock = 1_000;
        let pingDelayMs = 5;
        let directPreferred = false;
        const logs: Array<{ level: 'info' | 'warn'; message: string }> = [];
        const responderActiveEvents: Array<boolean> = [];
        let pendingRespond: Array<() => void> = [];
        let onInitiatorFrame: ((frame: Uint8Array) => void) | null = null;
        let onResponderFrame: ((frame: Uint8Array) => void) | null = null;

        const initiatorRuntime: AgentNetRtcRuntime = {
          create(_id, events) {
            onInitiatorFrame = events.datagram;
            return {
              offer: async () => 'v=0\r\n',
              accept: async () => 'v=0\r\n',
              answer: async () => {
                events.open({ route: 'direct', pairType: 'srflx-srflx' });
              },
              send: (frame) => {
                const copy = frame.slice();
                if (copy[0] === 0x01) {
                  const delay = pingDelayMs;
                  setTimeout(() => {
                    clock += delay;
                    onResponderFrame?.(copy);
                  }, delay);
                } else {
                  pendingRespond.push(() => onResponderFrame?.(copy));
                  queueMicrotask(() => {
                    const batch = pendingRespond;
                    pendingRespond = [];
                    for (const fn of batch) fn();
                  });
                }
                return true;
              },
              close: () => {},
            };
          },
        };
        const responderRuntime: AgentNetRtcRuntime = {
          create(_id, events) {
            onResponderFrame = events.datagram;
            return {
              offer: async () => 'v=0\r\n',
              accept: async () => {
                events.open({ route: 'direct', pairType: 'srflx-srflx' });
                return 'v=0\r\n';
              },
              answer: async () => {},
              send: (frame) => {
                onInitiatorFrame?.(frame.slice());
                return true;
              },
              close: () => {},
            };
          },
        };

        const runCase = async (preferDirect: boolean, reset: 'none' | 'soft' | 'full' = 'none') => {
          logs.length = 0;
          responderActiveEvents.length = 0;
          directPreferred = preferDirect;
          const relayRttMs = vi.fn(() => 10);
          pingDelayMs = 5;
          const initiator = new AgentNetWebRtcOverlay({
            runtime: initiatorRuntime,
            role: 'initiator',
            now: () => clock,
            pingIntervalMs: 1_000,
            pingTimeoutMs: 5_000,
            slowerRetryMs: 60_000,
            offerStaggerMs: 0,
            onLog: (level, message) => logs.push({ level, message }),
          });
          const responder = new AgentNetWebRtcOverlay({
            runtime: responderRuntime,
            role: 'responder',
            now: () => clock,
            onLog: (level, message) => logs.push({ level, message }),
          });
          try {
            initiator.attachPeer('peer-degrade', {
              sendControl: (m) => responder.onControl('peer-degrade', m),
              deliverDatagram: () => {},
              relayRttMs,
              isDirectPreferred: () => directPreferred,
            });
            responder.attachPeer('peer-degrade', {
              sendControl: (m) => initiator.onControl('peer-degrade', m),
              deliverDatagram: () => {},
              relayRttMs: () => 10,
              onActiveChanged: (active) => responderActiveEvents.push(active),
            });
            await vi.advanceTimersByTimeAsync(20);
            expect(initiator.isActive('peer-degrade')).toBe(true);
            expect(logs.some((l) => l.message.includes('agent-net webrtc(direct) active') && l.message.includes('pair=srflx-srflx'))).toBe(true);
            expect(logs.some((l) => l.message.includes('agent-net webrtc(direct) responder active') && l.message.includes('pair=srflx-srflx'))).toBe(true);
            relayRttMs.mockReturnValue(5);
            relayRttMs.mockClear();
            if (reset !== 'none') {
              initiator.networkChanged({ resetBackoff: reset === 'full' });
            }

            pingDelayMs = 120;
            clock += 1_000;
            await vi.advanceTimersByTimeAsync(1_200);
            expect(initiator.isActive('peer-degrade')).toBe(true);

            pingDelayMs = 8;
            clock += 1_000;
            await vi.advanceTimersByTimeAsync(1_100);
            expect(initiator.isActive('peer-degrade')).toBe(true);

            pingDelayMs = 120;
            clock += 1_000;
            await vi.advanceTimersByTimeAsync(1_200);
            expect(initiator.isActive('peer-degrade')).toBe(true);

            pingDelayMs = 125;
            clock += 1_000;
            await vi.advanceTimersByTimeAsync(1_200);
            expect(relayRttMs).not.toHaveBeenCalled();
            if (preferDirect || reset === 'full') {
              expect(initiator.isActive('peer-degrade')).toBe(true);
            } else {
              expect(initiator.isActive('peer-degrade')).toBe(false);
              expect(logs.some((l) => l.message.includes('downgraded to relay after rtt degradation'))).toBe(true);
              expect(responderActiveEvents.at(-1)).toBe(false);
            }
          } finally {
            initiator.close();
            responder.close();
          }
        };

        await runCase(false);
        await runCase(true);
        await runCase(false, 'soft');
        await runCase(false, 'full');
      } finally {
        vi.useRealTimers();
      }
    });

    it('propagates sanitized pairType through DOM runtime, bridge, host, and overlay logs while throttling send drop warnings', async () => {
      vi.useFakeTimers();
      try {
        let clock = 10_000;
        const prevRtc = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
        let currentPair = { id: 'pair-1', localType: 'srflx', remoteType: 'srflx' };
        let includeTransportSelectedPair = true;
        let includePriorNominatedPair = false;
        let createdChannel: { onopen?: () => void; readyState: string; bufferedAmount: number; send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> } | null = null;
        let iceTarget: EventTarget | null = null;

        class StatsPc extends EventTarget {
          iceGatheringState = 'complete';
          connectionState = 'connected';
          iceConnectionState = 'connected';
          localDescription: { type: string; sdp: string } | null = null;
          sctp: { transport: { iceTransport: EventTarget } };
          constructor() {
            super();
            iceTarget = new EventTarget();
            this.sctp = { transport: { iceTransport: iceTarget } };
          }
          createDataChannel(label: string, init?: { ordered?: boolean; maxRetransmits?: number }) {
            createdChannel = {
              label,
              ordered: init?.ordered ?? true,
              maxRetransmits: init?.maxRetransmits ?? null,
              readyState: 'open',
              bufferedAmount: 0,
              send: vi.fn(),
              close: vi.fn(),
            } as unknown as typeof createdChannel;
            return createdChannel;
          }
          async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' }; }
          async setLocalDescription(desc: { type: string; sdp: string }) { this.localDescription = desc; }
          async setRemoteDescription() {}
          async getStats() {
            const reports = new Map<string, Record<string, unknown>>();
            if (includeTransportSelectedPair) {
              reports.set('transport-1', { id: 'transport-1', type: 'transport', selectedCandidatePairId: currentPair.id });
            }
            if (includePriorNominatedPair) {
              reports.set('pair-stale', { id: 'pair-stale', type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'loc-1', remoteCandidateId: 'rem-1' });
            }
            reports.set(currentPair.id, {
              id: currentPair.id,
              type: 'candidate-pair',
              state: 'succeeded',
              nominated: true,
              ...(includePriorNominatedPair ? { selected: true } : {}),
              localCandidateId: 'loc-1',
              remoteCandidateId: 'rem-1',
            });
            reports.set('loc-1', { id: 'loc-1', type: 'local-candidate', candidateType: currentPair.localType });
            reports.set('rem-1', { id: 'rem-1', type: 'remote-candidate', candidateType: currentPair.remoteType });
            return reports;
          }
          close() {}
        }

        (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = StatsPc;
        try {
          const domRuntime = createDomAgentNetRtcRuntime();
          const bridge = createAgentNetRtcBridge();
          const host = createAgentNetRtcHost(domRuntime, (event) => bridge.receive(event));
          const detach = bridge.attach((cmd) => { void host.command(cmd); });

          const opened: Array<{ route?: string; pairType?: string; pairGeneration?: number }> = [];
          const routed: Array<{ route: string; pairType?: string; pairGeneration?: number }> = [];
          const session = bridge.runtime.create('pair-1', {
            open: (info) => opened.push(info ?? { route: 'direct' }),
            routeChanged: (route, info) => routed.push({ route, ...(info?.pairType ? { pairType: info.pairType } : {}), ...(info?.pairGeneration !== undefined ? { pairGeneration: info.pairGeneration } : {}) }),
            datagram: () => {},
            closed: () => {},
          });
          await session.offer(DEFAULT_CLOUDFLARE_STUN_SERVERS);
          await session.answer('v=0\r\n');
          createdChannel!.onopen?.();
          await vi.advanceTimersByTimeAsync(0);
          expect(opened).toEqual([{ route: 'direct' }]);
          expect(routed).toEqual([{ route: 'direct', pairType: 'srflx-srflx', pairGeneration: 1 }]);

          includeTransportSelectedPair = false;
          currentPair = { id: 'pair-2', localType: 'srflx', remoteType: 'srflx' };
          iceTarget!.dispatchEvent(new Event('selectedcandidatepairchange'));
          await vi.advanceTimersByTimeAsync(0);
          expect(routed).toEqual([
            { route: 'direct', pairType: 'srflx-srflx', pairGeneration: 1 },
            { route: 'direct', pairType: 'srflx-srflx', pairGeneration: 2 },
          ]);

          includePriorNominatedPair = true;
          currentPair = { id: 'pair-3', localType: 'host', remoteType: 'host' };
          iceTarget!.dispatchEvent(new Event('selectedcandidatepairchange'));
          await vi.advanceTimersByTimeAsync(0);
          expect(routed).toEqual([
            { route: 'direct', pairType: 'srflx-srflx', pairGeneration: 1 },
            { route: 'direct', pairType: 'srflx-srflx', pairGeneration: 2 },
            { route: 'direct', pairType: 'host-host', pairGeneration: 3 },
          ]);

          currentPair = { id: 'pair-4', localType: 'host', remoteType: 'host' };
          iceTarget!.dispatchEvent(new Event('selectedcandidatepairchange'));
          await vi.advanceTimersByTimeAsync(0);
          iceTarget!.dispatchEvent(new Event('selectedcandidatepairchange'));
          await vi.advanceTimersByTimeAsync(0);
          expect(routed).toEqual([
            { route: 'direct', pairType: 'srflx-srflx', pairGeneration: 1 },
            { route: 'direct', pairType: 'srflx-srflx', pairGeneration: 2 },
            { route: 'direct', pairType: 'host-host', pairGeneration: 3 },
            { route: 'direct', pairType: 'host-host', pairGeneration: 4 },
          ]);

          session.close();
          detach();
          host.dispose();

          const logs: Array<{ level: 'info' | 'warn'; message: string }> = [];
          let dropNextSend = false;
          let initEvents!: AgentNetRtcSessionEvents;
          const stubRuntime: AgentNetRtcRuntime = {
            create(_id, events) {
              initEvents = events;
              return {
                offer: async () => 'v=0\r\n',
                accept: async () => 'v=0\r\n',
                answer: async () => {
                  events.open({ route: 'direct', pairType: '192.168.1.1-10.0.0.1' });
                  events.routeChanged?.('direct', { pairType: 'host-host' });
                },
                send: (frame) => {
                  if (frame[0] === 0x01) {
                    const reply = Uint8Array.of(0x02, ...frame.subarray(1));
                    setTimeout(() => events.datagram(reply), 2);
                    return true;
                  }
                  if (frame[0] === 0x00 && dropNextSend) return false;
                  return true;
                },
                close: () => {},
              };
            },
          };
          const overlay = new AgentNetWebRtcOverlay({
            runtime: stubRuntime,
            role: 'initiator',
            now: () => clock,
            offerStaggerMs: 0,
            onLog: (level, message) => logs.push({ level, message }),
          });
          try {
            overlay.attachPeer('peer-log', {
              sendControl: (m) => {
                const sig = parseAgentNetRtcSignal(m.rtcSignal);
                if (sig?.action === 'offer') {
                  overlay.onControl('peer-log', { rtcSignal: { v: 1, id: sig.id, action: 'answer', sdp: 'v=0\r\n' } });
                }
              },
              deliverDatagram: () => {},
              relayRttMs: () => 40,
            });
            overlay.onControl('peer-log', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
            await vi.advanceTimersByTimeAsync(10);
            expect(overlay.isActive('peer-log')).toBe(true);
            const activeLog = logs.find((l) => l.message.includes('agent-net webrtc(direct) active'))?.message ?? '';
            expect(activeLog).toContain('pair=host-host');
            expect(activeLog).not.toContain('192.168.1.1');

            dropNextSend = true;
            for (let i = 0; i < 5; i++) {
              expect(overlay.send('peer-log', Uint8Array.of(0x44, i))).toBe(true);
              clock += 200;
            }
            const dropWarns1 = logs.filter((l) => l.level === 'warn' && l.message.includes('send dropped'));
            expect(dropWarns1).toHaveLength(1);
            expect(dropWarns1[0]!.message).toContain('dropped=1');

            clock += 5_000;
            expect(overlay.send('peer-log', Uint8Array.of(0x44, 99))).toBe(true);
            const dropWarns2 = logs.filter((l) => l.level === 'warn' && l.message.includes('send dropped'));
            expect(dropWarns2).toHaveLength(2);
            expect(dropWarns2[1]!.message).toContain('dropped=6');
            void initEvents;
          } finally {
            overlay.close();
          }
        } finally {
          (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = prevRtc;
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('preserves longer failure backoff and active direct-UDP grace across availability flaps, direct UDP flaps, and control replacement', async () => {
      vi.useFakeTimers();
      try {
        let clock = 1_000;
        const advance = async (ms: number) => {
          clock += ms;
          await vi.advanceTimersByTimeAsync(ms);
        };
        let available = true;
        const availListeners = new Set<(next: boolean) => void>();
        const setAvailable = (next: boolean) => {
          available = next;
          for (const listener of availListeners) listener(next);
        };
        let failOffer = false;
        const offers: string[] = [];
        const runtime: AgentNetRtcRuntime = {
          isAvailable: () => available,
          onAvailabilityChanged: (listener) => {
            availListeners.add(listener);
            return () => availListeners.delete(listener);
          },
          create(id) {
            return {
              offer: async () => {
                offers.push(id);
                if (failOffer) throw new Error('offer-failed');
                return 'v=0\r\n';
              },
              accept: async () => 'v=0\r\n',
              answer: async () => {},
              send: () => true,
              close: () => {},
            };
          },
        };
        const initiator = new AgentNetWebRtcOverlay({
          runtime,
          role: 'initiator',
          now: () => clock,
          retryBaseMs: 10_000,
          offerStaggerMs: 0,
        });
        try {
          let directUdp = true;
          const makePort = () => ({
            sendControl: () => {},
            deliverDatagram: () => {},
            relayRttMs: () => 5,
            isDirectUdp: () => directUdp,
          });
          initiator.attachPeer('peer-grace', makePort());
          initiator.onControl('peer-grace', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
          await advance(0);
          expect(offers).toHaveLength(0);

          directUdp = false;
          initiator.setDirectUdp('peer-grace', false);
          await advance(500);
          setAvailable(false);
          await advance(300);
          setAvailable(true);
          await advance(1_699);
          expect(offers).toHaveLength(0);

          initiator.attachPeer('peer-grace', makePort());
          initiator.onControl('peer-grace', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
          await advance(0);
          expect(offers).toHaveLength(0);

          failOffer = true;
          await advance(1);
          expect(offers).toHaveLength(1);

          await advance(2_000);
          directUdp = true;
          initiator.setDirectUdp('peer-grace', true);
          directUdp = false;
          initiator.setDirectUdp('peer-grace', false);
          await advance(7_999);
          expect(offers).toHaveLength(1);

          failOffer = false;
          await advance(1);
          expect(offers).toHaveLength(2);
        } finally {
          initiator.close();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('ignores an expired direct-UDP grace when the RTC runtime recovers', async () => {
      vi.useFakeTimers();
      try {
        let clock = 0;
        let available = true;
        let directUdp = true;
        let createAttempts = 0;
        const listeners = new Set<(next: boolean) => void>();
        const setAvailable = (next: boolean) => {
          available = next;
          for (const listener of listeners) listener(next);
        };
        const runtime: AgentNetRtcRuntime = {
          isAvailable: () => available,
          onAvailabilityChanged: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          create() {
            createAttempts += 1;
            throw new Error('RTC_CAPACITY');
          },
        };
        const initiator = new AgentNetWebRtcOverlay({
          runtime,
          role: 'initiator',
          now: () => clock,
          directUdpFallbackGraceMs: 1_000,
          retryBaseMs: 5_000,
          offerStaggerMs: 0,
        });
        const advance = async (ms: number) => {
          clock += ms;
          await vi.advanceTimersByTimeAsync(ms);
        };
        try {
          initiator.attachPeer('peer-runtime-grace', {
            sendControl: () => {},
            deliverDatagram: () => {},
            relayRttMs: () => 20,
            isDirectUdp: () => directUdp,
          });
          initiator.onControl('peer-runtime-grace', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
          await advance(0);
          expect(createAttempts).toBe(0);

          directUdp = false;
          initiator.setDirectUdp('peer-runtime-grace', false);
          await advance(1_000);
          expect(createAttempts).toBe(1);

          setAvailable(false);
          await advance(500);
          setAvailable(true);
          await advance(0);
          expect(createAttempts).toBe(2);
        } finally {
          initiator.close();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('replaces a stale runtime retry deadline with the active direct-UDP grace deadline', async () => {
      vi.useFakeTimers();
      try {
        let clock = 0;
        let directUdp = false;
        let createAttempts = 0;
        const runtime: AgentNetRtcRuntime = {
          create() {
            createAttempts += 1;
            if (createAttempts === 1) throw new Error('RTC_CAPACITY');
            return {
              offer: async () => 'v=0\r\n',
              accept: async () => 'v=0\r\n',
              answer: async () => {},
              send: () => true,
              close: () => {},
            };
          },
        };
        const initiator = new AgentNetWebRtcOverlay({
          runtime,
          role: 'initiator',
          now: () => clock,
          directUdpFallbackGraceMs: 2_500,
          retryBaseMs: 5_000,
          offerStaggerMs: 0,
        });
        const advance = async (ms: number) => {
          clock += ms;
          await vi.advanceTimersByTimeAsync(ms);
        };
        try {
          initiator.attachPeer('peer-runtime-grace-retry', {
            sendControl: () => {},
            deliverDatagram: () => {},
            relayRttMs: () => 20,
            isDirectUdp: () => directUdp,
          });
          initiator.onControl('peer-runtime-grace-retry', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
          await advance(0);
          expect(createAttempts).toBe(1);

          await advance(100);
          directUdp = true;
          initiator.setDirectUdp('peer-runtime-grace-retry', true);
          await advance(100);
          directUdp = false;
          initiator.setDirectUdp('peer-runtime-grace-retry', false);
          await advance(100);
          initiator.networkChanged({ resetBackoff: false });

          await advance(2_399);
          expect(createAttempts).toBe(1);
          await advance(1);
          expect(createAttempts).toBe(2);
        } finally {
          initiator.close();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('resets consecutive slow pong counter on route change and applies slowerRetryMs backoff after RTT degradation downgrade', async () => {
      vi.useFakeTimers();
      try {
        let clock = 1_000;
        let pingDelayMs = 5;
        let relayAvailable = true;
        let initEvents!: AgentNetRtcSessionEvents;
        const offers: string[] = [];
        const logs: string[] = [];
        const runtime: AgentNetRtcRuntime = {
          create(id, events) {
            initEvents = events;
            return {
              offer: async () => {
                offers.push(id);
                return 'v=0\r\n';
              },
              accept: async () => 'v=0\r\n',
              answer: async () => {
                events.open({ route: 'direct', pairType: 'srflx-srflx' });
              },
              send: (frame) => {
                if (frame[0] === 0x01) {
                  const delay = pingDelayMs;
                  const reply = Uint8Array.of(0x02, ...frame.subarray(1));
                  setTimeout(() => {
                    clock += delay;
                    events.datagram(reply);
                  }, delay);
                }
                return true;
              },
              close: () => {},
            };
          },
        };
        const initiator = new AgentNetWebRtcOverlay({
          runtime,
          role: 'initiator',
          now: () => clock,
          pingIntervalMs: 1_000,
          pingTimeoutMs: 5_000,
          slowerRetryMs: 60_000,
          offerStaggerMs: 0,
          onLog: (_level, message) => logs.push(message),
        });
        try {
          initiator.attachPeer('peer-route-reset', {
            sendControl: (m) => {
              const sig = parseAgentNetRtcSignal(m.rtcSignal);
              if (sig?.action === 'offer') {
                initiator.onControl('peer-route-reset', { rtcSignal: { v: 1, id: sig.id, action: 'answer', sdp: 'v=0\r\n' } });
              }
            },
            deliverDatagram: () => {},
            relayRttMs: () => 10,
            isRelayAvailable: () => relayAvailable,
          });
          initiator.onControl('peer-route-reset', { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });
          await vi.advanceTimersByTimeAsync(20);
          expect(initiator.isActive('peer-route-reset')).toBe(true);
          expect(offers).toHaveLength(1);

          pingDelayMs = 120;
          clock += 1_000;
          await vi.advanceTimersByTimeAsync(1_200);
          expect(initiator.isActive('peer-route-reset')).toBe(true);

          pingDelayMs = 5;
          initEvents.routeChanged?.('turn', { pairType: 'relay-srflx' });
          await vi.advanceTimersByTimeAsync(20);
          initEvents.routeChanged?.('direct', { pairType: 'host-host' });

          await vi.advanceTimersByTimeAsync(1_200);
          expect(initiator.isActive('peer-route-reset')).toBe(true);

          pingDelayMs = 120;
          relayAvailable = false;
          clock += 1_000;
          await vi.advanceTimersByTimeAsync(1_200);
          expect(initiator.isActive('peer-route-reset')).toBe(true);
          clock += 1_000;
          await vi.advanceTimersByTimeAsync(1_200);
          expect(initiator.isActive('peer-route-reset')).toBe(true);

          relayAvailable = true;
          clock += 1_000;
          await vi.advanceTimersByTimeAsync(1_200);
          expect(initiator.isActive('peer-route-reset')).toBe(true);

          pingDelayMs = 125;
          clock += 1_000;
          await vi.advanceTimersByTimeAsync(1_200);
          expect(initiator.isActive('peer-route-reset')).toBe(false);
          expect(logs.some((m) => m.includes('downgraded to relay after rtt degradation'))).toBe(true);

          clock += 45_000;
          await vi.advanceTimersByTimeAsync(45_000);
          expect(offers).toHaveLength(1);

          clock += 30_000;
          await vi.advanceTimersByTimeAsync(30_000);
          expect(offers).toHaveLength(2);
        } finally {
          initiator.close();
        }
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
