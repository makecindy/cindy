/**
 * Verifies Agent-Net WebRTC datagram overlay (`webrtc-datagram-v1`):
 * - Coverage: ICE allowlist security, capability gating for legacy peers, offer/answer
 *   negotiation, RTT-based Relay-vs-WebRTC selection (e.g. CN-CN double symmetric NAT),
 *   keepalive failover back to Relay, and message-passing bridge binary roundtrips.
 * - Tier: unit
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Endpoint, generateIdentity, type Link } from '@cindy/agent-net-core/node';
import { describe, expect, it, vi } from 'vitest';
import {
  AGENT_NET_WEBRTC_CAPABILITY,
  AGENT_NET_WEBRTC_RESPONDER_CAPABILITY,
  AgentNetWebRtcOverlay,
  DEFAULT_CLOUDFLARE_STUN_SERVERS,
  parseAgentNetRtcSignal,
  stripTcpHostCandidatesFromSdp,
  validateAgentNetIceServers,
  type AgentNetIceServer,
  type AgentNetRtcPeerPort,
  type AgentNetRtcRoute,
  type AgentNetRtcRuntime,
  type AgentNetRtcSession,
  type AgentNetRtcSessionEvents,
} from '../webrtcOverlay.js';
import {
  createAgentNetRtcBridge,
  createAgentNetRtcHost,
} from '../webrtcBridge.js';
import { createDomAgentNetRtcRuntime } from '../webrtcDomRuntime.js';

/** Connected pair of in-memory WebRTC datagram sessions with configurable one-way latency. */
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
    blackhole: () => { blackholed = true; },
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
  const attach = (deviceId: string) => {
    const port: AgentNetRtcPeerPort = {
      sendControl(message) {
        const signal = parseAgentNetRtcSignal(message.rtcSignal);
        if (signal?.action !== 'offer') return;
        const times = attempts.get(deviceId) ?? [];
        times.push(Date.now());
        attempts.set(deviceId, times);
        queueMicrotask(() => overlay.onControl(deviceId, {
          rtcSignal: { v: 1, id: signal.id, action: 'close' },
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

/** Regression (172.19.0.1 alert): a reachable relay with repeated WebRTC rejections
 * used to send a new offer every minute. Verify real overlay signals on an in-memory
 * control stream: normal recovery first, then jittered retries capped at 15 min.
 * Minimum reproduction: six consecutive rejected offers. Tier: unit, fake timers.
 */
it('spaces sustained WebRTC failures out while keeping the initial retry delays', async () => {
  vi.useFakeTimers();
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const { overlay, attach, offers } = createRejectedOfferFixture();
  try {
    const start = Date.now();
    attach('phone');
    await vi.advanceTimersByTimeAsync(135_000);
    expect(offers('phone').map(at => at - start)).toEqual([0, 5_000, 15_000, 35_000, 75_000, 135_000]);
    for (const ceiling of [120_000, 240_000, 480_000, 900_000, 900_000]) {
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

/** Regression (PR #15732): the overlay's offer timing must reflect failed
 * negotiations. The peer-rejection test above never suspends the runtime.
 * Minimum reproduction: suspend the first attempt, let create() reject while
 * in the background, then reject the first offer sent from the foreground.
 * Tier: unit, fake timers and an injected RTC runtime.
 */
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

    // Calling resumeRuntimeRetries() while create() still throws synchronously must terminate cleanly.
    overlay.resumeRuntimeRetries();
    expect(offers('phone')).toHaveLength(0);

    runtimeAvailable = true;
    overlay.resumeRuntimeRetries();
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

/** Regression: a replaced control stream could send a new offer during its
 * device's existing cooldown. Verify on a detach/attach and a direct replacement,
 * with a second peer and explicit wake-up events. Tier: unit, fake timers.
 */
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

    // A change in automatic relay preference doesn't prove that the network changed.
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
    await vi.advanceTimersByTimeAsync(0);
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

/** Regression (PR #15732): consecutive slower-than-relay rejections (e.g. CN-CN
 * TURN slower than official Relay) used to reset failureBackoffs and retry every
 * 60 s indefinitely, and control replacement bypassed even that 60 s wait.
 * Minimum reproduction: two consecutive slower TURN offers + control replacement.
 * Tier: unit, fake timers and in-memory control stream.
 */
it('backs off repeated slower-than-relay rejections and keeps cooldown across control replacement', async () => {
  vi.useFakeTimers();
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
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
  try {
    attachBoth();
    // 1st offer -> opens + 200 ms RTT > 30 + 15 ms -> rejected -> waits 60_000 ms.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(offerTimes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(58_999);
    expect(offerTimes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(offerTimes).toHaveLength(2);

    // 2nd rejection -> backs off to 120_000 ms * [0.9, 1.0), not fixed 60_000 ms.
    await vi.advanceTimersByTimeAsync(1_000);
    // Control replacement mid-cooldown must not bypass the remaining slower backoff.
    attachBoth();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(offerTimes).toHaveLength(2);
    // Advance past 120_000 ms ceiling -> 3rd offer fires.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(offerTimes).toHaveLength(3);

    // 3rd -> 4th -> 5th -> 6th: 240s, 480s, 900s cap.
    for (const ceiling of [240_000, 480_000, 900_000]) {
      const prevCount = offerTimes.length;
      const prevAt = offerTimes.at(-1)!;
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(prevAt + ceiling * 0.9 - 1 - Date.now());
      expect(offerTimes).toHaveLength(prevCount);
      await vi.advanceTimersByTimeAsync(ceiling * 0.1 + 1_000);
      expect(offerTimes).toHaveLength(prevCount + 1);
    }

    // Real network change wakes immediately.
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

/** Regression (PR #15732): an async RTC_UNAVAILABLE rejection (e.g. mobile entering
 * background during offer()) must stay on runtime backoff instead of escalating
 * negotiationFailures into 15-minute cooldowns.
 * Minimum reproduction: 6 async RTC_UNAVAILABLE offer rejections, then 1 real rejection.
 * Tier: unit, fake timers and injected RTC runtime.
 */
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
    // 6 async RTC_UNAVAILABLE failures over ~200s must stay on short runtime backoff.
    await vi.advanceTimersByTimeAsync(200_000);
    expect(offerCalls).toHaveLength(0);

    // Calling resumeRuntimeRetries() while still unavailable must not loop or send offers.
    overlay.resumeRuntimeRetries();
    await vi.advanceTimersByTimeAsync(0);
    expect(offerCalls).toHaveLength(0);

    // Returning to foreground on the same network: resumeRuntimeRetries() wakes
    // the runtime-unavailable peer immediately (without waiting for the 60 s timer),
    // and its first real negotiation rejection must wait 5 s, not 2–15 min.
    backgrounded = false;
    overlay.resumeRuntimeRetries();
    await vi.advanceTimersByTimeAsync(0);
    expect(offerCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(offerCalls).toHaveLength(1);
    // Calling resumeRuntimeRetries() again must NOT bypass negotiation backoff.
    overlay.resumeRuntimeRetries();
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

  // PR #15732: older peers send no refusal reason. Unknown reasons must not
  // opt into shorter retries. Unit coverage at the peer signal parser.
  it('keeps legacy and unknown refusal reasons as plain RTC closes', () => {
    const close = { v: 1, id: 'rtc-1', action: 'close' };
    expect(parseAgentNetRtcSignal(close)).toEqual(close);
    expect(parseAgentNetRtcSignal({ ...close, reason: 'unknown' })).toEqual(close);
    const capacityDecline = { ...close, reason: 'capacity' };
    expect(parseAgentNetRtcSignal(capacityDecline)).toEqual(capacityDecline);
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

    // Legacy peer only sends candidates & session, never `rtc`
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

    // Ephemeral TURN config was forwarded to Desktop over E2EE control stream
    expect(pair.getOfferedIce()).toEqual(turnConfig);
    expect(pair.getAcceptedIce()).toEqual(turnConfig);
    expect(browserOverlay.rttMs('siena')).not.toBeNull();
    expect(desktopActiveEvents).toContain(true);

    // Bidirectional datagram delivery
    expect(browserOverlay.send('siena', Uint8Array.of(9, 8, 7))).toBe(true);
    expect(desktopOverlay.send('browser-1', Uint8Array.of(4, 5, 6))).toBe(true);
    await vi.waitFor(() => {
      expect(desktopReceived).toEqual([Uint8Array.of(9, 8, 7)]);
      expect(browserReceived).toEqual([Uint8Array.of(4, 5, 6)]);
    });

    // Link drop triggers immediate Relay fallback on both ends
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

    // Advance virtual clock by 180 ms as soon as ping leaves initiator so pong measures 180 ms RTT.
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
    // Wait for subsequent keepalive pongs; RTT-only updates must NOT fire additional onActiveChanged events.
    await vi.waitFor(() => expect(pingCount).toBeGreaterThanOrEqual(3));
    expect(browserActiveTransitions).toEqual([{ active: true, route: 'direct' }]);

    // User selects Relay preference: immediately deactivates WebRTC on both sides.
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

  it('falls back on keepalive pong timeout even if unrelated inbound data keeps arriving (one-way failure)', async () => {
    const pair = createLinkedRtcRuntimes({ oneWayDelayMs: 2 });
    let dropOutboundPings = false;
    let clock = 1_000;
    const origCreate = pair.initiatorRuntime.create;
    pair.initiatorRuntime.create = (id, events) => {
      const s = origCreate(id, events);
      const origSend = s.send.bind(s);
      s.send = (frame) => {
        if (dropOutboundPings && frame[0] === 0x01) return true; // silently lost one-way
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
    // Keep sending inbound data from Desktop to Browser while Browser->Desktop pings are blackholed.
    const spam = setInterval(() => { desktopOverlay.send('b1', Uint8Array.of(1, 2, 3)); }, 15);
    try {
      await vi.waitFor(() => expect(browserOverlay.isActive('siena')).toBe(false), { timeout: 500 });
    } finally {
      clearInterval(spam);
      browserOverlay.close();
      desktopOverlay.close();
    }
  });
});

describe('createAgentNetRtcBridge / createAgentNetRtcHost', () => {
  /** PR #15732: drive the real overlays over a pair of RTC bridges, as in
   * Desktop's worker and capture process. The local-runtime tests never send a
   * capacity refusal over the peer stream. Fill 16 slots, decline nine offers,
   * release one slot and check that an answer comes back within 60 seconds.
   * Tier: unit, virtual time and in-memory IPC / control streams.
   */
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
    session.send(Uint8Array.of(0, 1, 2)); // triggers host send() === false -> writable(false)
    await vi.waitFor(() => expect(session.send(Uint8Array.of(0, 3, 4))).toBe(false));

    // Host signals drained -> bridge becomes writable again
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

    // Wait until offer() has resolved AND the overlay actively rejected & closed the attempt.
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

      // Simulate persistently stalled DataChannel buffer where session.send() returns false.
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

      // Freeze browser without sending close signal; responder watchdog (2 * 1000 + 1000 = 3000 ms) must fall back.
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
        // Hold inner send commands to build IPC backlog before draining.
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

    // Fill inner bridge's 512 KiB in-flight window to trigger outer writable(false).
    const chunk = new Uint8Array(16_000);
    let hitBackpressure = false;
    for (let i = 0; i < 40; i++) {
      if (!session.send(chunk)) {
        hitBackpressure = true;
        break;
      }
    }
    expect(hitBackpressure).toBe(true);

    // Drain held commands through innerHost -> ACKs return -> inner emits writable(true) -> outer recovers!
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

    // ICE migrates to a 200 ms TURN path (much slower than 50 ms relay baseline) -> must downgrade to relay.
    simulatedLatencyMs = 200;
    initiatorEvents!.routeChanged?.('turn');
    await vi.waitFor(() => expect(initiator.isActive('peer-switch')).toBe(false));

    initiator.close();
    responder.close();
  });

  it('ignores an in-flight pre-TURN pong so a slower TURN probe still triggers relay downgrade', async () => {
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

      // Hold a direct-path keepalive ping in flight.
      holdNextPing = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(heldPingFrame).not.toBeNull();

      // Switch ICE to TURN: hold the TURN probe briefly while the stale direct pong returns first.
      let turnPingFrame: Uint8Array | null = null;
      const staleDirectPing = heldPingFrame!;
      holdNextPing = true;
      initiatorEvents!.routeChanged?.('turn');
      turnPingFrame = heldPingFrame;
      expect(turnPingFrame).not.toBeNull();

      // Stale direct pong arrives with low RTT (10 ms): must NOT satisfy the TURN recheck.
      clock += 10;
      responderEvents!.datagram(staleDirectPing);
      await vi.advanceTimersByTimeAsync(10);
      expect(initiator.isActive('peer-stale-pong')).toBe(true);

      // Now the TURN probe returns with 200 ms RTT (> 50 ms relay baseline + 15 ms hysteresis) -> downgrades.
      clock += 200;
      responderEvents!.datagram(turnPingFrame!);
      await vi.advanceTimersByTimeAsync(10);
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

    // Delayed relay preference and close/offer from the retired port must not disturb the replacement.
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

    // While open and congested, send() returns true (dropped on active WebRTC path, no Relay WS spill).
    congested = true;
    expect(initiator.send('peer-drop', Uint8Array.of(1, 2, 3))).toBe(true);

    // Once the session closes, send() returns false so callers fall back to Relay.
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

    // Synchronous close inside send() must not throw and must return false + notify peer to fall back immediately.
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

    // Fill IPC inflight budget (512 KiB) with 16 KiB datagrams without ACKs.
    const chunk = new Uint8Array(16 * 1024);
    for (let i = 0; i < 32; i++) expect(session.send(chunk)).toBe(true);
    expect(session.send(chunk)).toBe(false); // 512 KiB reached

    // A writable(true) without ACK must NOT wipe unacknowledged IPC bytes.
    bridge.receive({ type: 'writable', connection: 'c-inflight', ok: true });
    expect(session.send(chunk)).toBe(false);

    // If DataChannel becomes unwritable while IPC is congested, ACK drains IPC while still
    // unwritable, and subsequent writable(true) must wake up the session (no deadlock).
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
    expect(session2.send(chunk)).toBe(false); // ipcCongested = true
    bridge.receive({ type: 'writable', connection: 'c-both', ok: false }); // writable = false
    bridge.receive({ type: 'ack', connection: 'c-both', bytes: 512 * 1024 }); // IPC drained while writable=false
    bridge.receive({ type: 'writable', connection: 'c-both', ok: true }); // DataChannel drained -> must wake!
    expect(writableEvents.at(-1)).toBe(true);
    expect(session2.send(chunk)).toBe(true);

    // Only once ACKs arrive does inflight budget open up again.
    bridge.receive({ type: 'ack', connection: 'c-inflight', bytes: 256 * 1024 });
    expect(session.send(chunk)).toBe(true);
    detach();

    // Also verify setDirectUdp(true) tears down WebRTC and setDirectUdp(false) re-offers on relay fallback.
    const pair = createLinkedRtcRuntimes();
    let directUdp = false;
    const initiator = new AgentNetWebRtcOverlay({ runtime: pair.initiatorRuntime, role: 'initiator', retryBaseMs: 60_000 });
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

    // Native UDP drops back to relay -> initiator must re-offer WebRTC automatically.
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
            if (frame[0] === 0x01) clock += 90; // 90 ms direct WebRTC vs 30 ms relay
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

    // Under auto preference, 90 ms WebRTC vs 30 ms Relay is rejected.
    await vi.waitFor(() => expect(pair.getAcceptedIce()).toBeDefined());
    await new Promise((r) => setTimeout(r, 30));
    expect(initiator.isActive('peer-direct-pref')).toBe(false);

    // Switching explicitly to direct preference re-offers immediately and activates direct WebRTC.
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

    // Outbound offer from initiator must strip TCP host candidates while keeping UDP + relay candidates.
    expect(sentOffers[0]).not.toContain('172.19.0.1');
    expect(sentOffers[0]).not.toContain('fe80::1');
    expect(sentOffers[0]).toContain('192.168.1.20 51022 typ host');
    expect(sentOffers[0]).toContain('203.0.113.5 51022 typ srflx');
    expect(sentOffers[0]).toContain('162.159.1.1 54321 typ relay');
    expect(sentOffers[0]).toContain('162.159.1.2 443 typ relay');

    // Outbound answer from responder must strip TCP host candidates while keeping UDP host.
    expect(sentAnswers[0]).not.toContain('52001 typ host');
    expect(sentAnswers[0]).toContain('10.6.9.54 52002 typ host');

    // Inbound protection against un-updated legacy peers sending raw TCP host candidates:
    responder.onControl('peer-tcp-filter', {
      rtcSignal: { v: 1, id: 'legacy-peer-offer', action: 'offer', sdp: sampleOfferSdp },
    });
    await vi.waitFor(() => expect(receivedOffers).toHaveLength(2));
    expect(receivedOffers[1]).not.toContain('172.19.0.1');
    expect(receivedOffers[1]).not.toContain('fe80::1');
    expect(receivedOffers[1]).toContain('192.168.1.20 51022 typ host');
    expect(receivedOffers[1]).toContain('162.159.1.2 443 typ relay');

    // Line-ending preservation and no-op fast path on pure helper:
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
});
