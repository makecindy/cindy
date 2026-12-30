import type { Address } from '@cindy/agent-net-core/node';
import {
  UDP_RELAY_DOWN, UDP_RELAY_PROBE_ACK, UDP_RELAY_REGISTER_ACK, encodeUdpProbe, encodeUdpRegister, encodeUdpUp, isUdpRelayPacket,
  udpRelayPeerHash, verifyUdpDown, verifyUdpProbeAck, verifyUdpRegisterAck, type UdpRelayCredentials,
} from '@cindy/agent-net-relay/client';
import { selectRelayServerAddress } from './doh.js';
import { resolveUdpHosts, splitHostPort } from './stun.js';
export { selectRelayServerAddress } from './doh.js';

const REGISTER_RETRY_MS = 1_000;
const REGISTER_SLOW_RETRY_MS = 5_000;
const SLOW_RETRY_AFTER_MS = 10_000;
const KEEPALIVE_MS = 15_000;
const ACTIVE_REFRESH_MS = 2_000;
const ACTIVE_WINDOW_MS = 5_000;
const UNACKED_DOWN_MS = 4_000;
const UNACKED_DOWN_MAX_MS = 8_000;
const ACK_FRESH_MS = 40_000;
const RESOLVE_REFRESH_MS = 5 * 60_000;
const RESOLVE_RETRY_FIRST_MS = 2_000;
const RESOLVE_RETRY_MAX_MS = 60_000;
const RESOLVE_WHEN_DOWN_MS = 30_000;
const MAX_PENDING_REGISTRATIONS = 16;
const PROBE_RETRY_MS = 1_000;
const PROBE_RETRY_MAX_MS = 2_500;
const PROBE_TIMEOUT_MS = 2_500;
const PROBE_TIMEOUT_MAX_MS = 6_000;
const PROBE_FRESH_MS = 3_000;
const DATA_SILENCE_MS = 4_000;
const DATA_SILENCE_MIN_RESENDS = 3;
const DATA_SILENCE_MIN_SPAN_MS = 1_000;
const STALL_WINDOW_MS = 60_000;
const STALL_COUNT = 2;
const RETRANSMIT_WINDOW_MS = 5_000;
const RETRANSMIT_MIN_SEGMENTS = 6;
const RETRANSMIT_MIN_SHARE = 0.25;
const HEALTHY_PEER_MIN_ACK_BYTES = 1_200;
const HIGH_RTT_MS = 500;
const MIN_HEALTHY_PROGRESS_WINDOWS = 3;
const UNACKED_FLAP_WINDOW_MS = 120_000;
const UNACKED_FLAP_THRESHOLD = 3;
export const RELAY_UDP_DATA_COOLDOWNS_MS = [30_000, 5 * 60_000, 30 * 60_000] as const;
export const RELAY_UDP_PROBE_COOLDOWNS_MS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;

export interface SendCounters {
  retransmitted: number;
  sent: number;
  acknowledgedBytes: number;
  peers?: ReadonlyMap<number, { retransmitted: number; sent: number; acknowledgedBytes: number }>;
}

type RelayRttSample = { ms: number; ackedAt: number };
type RelayRttMeasurement = { at: number; sampleAtSend: RelayRttSample | null };

export interface RelayUdpOptions {
  sendUdp(to: Address, datagram: Uint8Array): void;
  server: string;
  credentials(): UdpRelayCredentials | null;
  peers(): readonly string[];
  deliver(relayId: string, datagram: Uint8Array): void;
  resolveHost?(host: string): Promise<string>;
  resolveHosts?(host: string): Promise<readonly string[]>;
  relayedSendCounters?(): SendCounters;
}

export class RelaySendCounters {
  private readonly last = new WeakMap<object, { id: number; relay: boolean; retransmitted: number; sent: number; acknowledgedBytes: number;
    relayRetransmitted: number; relaySent: number; relayAcknowledgedBytes: number }>();
  private nextId = 1;
  private retransmitted = 0;
  private sent = 0;
  private acknowledgedBytes = 0;

  sample(connections: Iterable<{ key: object; relay: boolean; retransmitted: number; sent: number; acknowledgedBytes: number }>): {
    retransmitted: number; sent: number; acknowledgedBytes: number;
  } {
    const { retransmitted, sent, acknowledgedBytes } = this.sampleDetailed(connections);
    return { retransmitted, sent, acknowledgedBytes };
  }

  sampleDetailed(connections: Iterable<{ key: object; relay: boolean; retransmitted: number; sent: number; acknowledgedBytes: number }>): SendCounters {
    const peers = new Map<number, { retransmitted: number; sent: number; acknowledgedBytes: number }>();
    for (const { key, relay, retransmitted, sent, acknowledgedBytes } of connections) {
      const before = this.last.get(key);
      const id = before?.id ?? this.nextId++;
      let relayRetransmitted = before?.relayRetransmitted ?? 0;
      let relaySent = before?.relaySent ?? 0;
      let relayAcknowledgedBytes = before?.relayAcknowledgedBytes ?? 0;
      if (before?.relay && relay) {
        const dRetrans = Math.max(0, retransmitted - before.retransmitted);
        const dSent = Math.max(0, sent - before.sent);
        const dAck = Math.max(0, acknowledgedBytes - before.acknowledgedBytes);
        this.retransmitted += dRetrans;
        this.sent += dSent;
        this.acknowledgedBytes += dAck;
        relayRetransmitted += dRetrans;
        relaySent += dSent;
        relayAcknowledgedBytes += dAck;
      }
      this.last.set(key, { id, relay, retransmitted, sent, acknowledgedBytes, relayRetransmitted, relaySent, relayAcknowledgedBytes });
      if (relay) peers.set(id, { retransmitted: relayRetransmitted, sent: relaySent, acknowledgedBytes: relayAcknowledgedBytes });
    }
    return { retransmitted: this.retransmitted, sent: this.sent, acknowledgedBytes: this.acknowledgedBytes, peers };
  }
}

export interface RelayUdpSuspension { reason: 'data-silence' | 'request-timeouts' | 'unacked-sends' | 'probe-failed'; cooldownMs: number }

export class RelayUdpPath {
  private server: Address | null = null;
  private preferAlternateServer = false;
  private credentials: UdpRelayCredentials | null = null;
  private counter = 0n;
  private upCounter = 0n;
  private probeCounter = 0n;
  private cookie: Uint8Array | null = null;
  private readonly pending = new Map<bigint, RelayRttMeasurement & { cookie: Uint8Array | null }>();
  private readonly pendingProbes = new Map<bigint, RelayRttMeasurement>();
  private ackedAt = Number.NEGATIVE_INFINITY;
  private lastVerifiedAt = Number.NEGATIVE_INFINITY;
  private provenAddress = false;
  private probeVerified = false;
  private probeAckedAt = Number.NEGATIVE_INFINITY;
  private probeTiming: { startedAt: number; retryMs: number; timeoutMs: number } | null = null;
  private probeLastSentAt = Number.NEGATIVE_INFINITY;
  private rttSample: RelayRttSample | null = null;
  private unackedSince: number | null = null;
  private registeredAt = Number.NEGATIVE_INFINITY;
  private sentAt = Number.NEGATIVE_INFINITY;
  private readonly hashes = new Map<string, Buffer>();
  private bySource = new Map<string, string>();
  private readonly timer: ReturnType<typeof setInterval>;
  private closed = false;
  private resolving = false;
  private resolvedAt = Number.NEGATIVE_INFINITY;
  private nextResolveAt = Number.NEGATIVE_INFINITY;
  private resolveRetryMs = RESOLVE_RETRY_FIRST_MS;
  private silentSince: number | null = null;
  private silentResends = 0;
  private silentLastSend = Number.NEGATIVE_INFINITY;
  private suspendedUntil = Number.NEGATIVE_INFINITY;
  private suspendedFor = 0;
  private suspensionReason: RelayUdpSuspension['reason'] = 'data-silence';
  private suspensions = 0;
  private stalls: number[] = [];
  private readonly stalledPeers = new Map<string, number>();
  private receivedUdpDatagrams = 0;
  private healthySince: number | null = null;
  private lastHealthyProgressAt = Number.NEGATIVE_INFINITY;
  private healthyProgressWindows = 0;
  private lastHealthyPeerAt = Number.NEGATIVE_INFINITY;
  private unackedStreakAt = Number.NEGATIVE_INFINITY;
  private lastTickUp = false;
  private unackedFlaps: number[] = [];
  private readonly sendSamples: (SendCounters & { at: number; received: number })[] = [];

  constructor(private readonly options: RelayUdpOptions) {
    void this.resolve();
    this.timer = setInterval(() => this.tick(), REGISTER_RETRY_MS);
    this.timer.unref?.();
  }

  private get probeSupported(): boolean {
    return this.credentials?.probe === true;
  }

  private unackedDownMs(): number {
    const rtt = this.recentRttMs;
    if (rtt === null) return UNACKED_DOWN_MS;
    return Math.min(UNACKED_DOWN_MAX_MS, Math.max(UNACKED_DOWN_MS, Math.round(rtt * 8)));
  }

  get up(): boolean {
    const now = performance.now();
    return this.server !== null && this.credentials !== null && this.credentials === this.options.credentials()
      && now - this.ackedAt < ACK_FRESH_MS && (this.unackedSince === null || now - this.unackedSince < this.unackedDownMs())
      && now >= this.suspendedUntil
      && (!this.probeSupported || this.probeVerified);
  }

  get suspension(): RelayUdpSuspension | null {
    return performance.now() < this.suspendedUntil ? { reason: this.suspensionReason, cooldownMs: this.suspendedFor } : null;
  }

  get verifiedAt(): number { return this.lastVerifiedAt; }

  unackedDurationMs(now = performance.now()): number {
    if (this.closed || !this.server || !this.credentials || this.credentials !== this.options.credentials()) return 0;
    return this.unackedSince === null ? 0 : Math.max(0, now - this.unackedSince);
  }

  probeRegistrationNow(): void {
    if (this.closed || !this.server || !this.credentials || this.credentials !== this.options.credentials()) return;
    const now = performance.now();
    if (now - this.registeredAt < REGISTER_RETRY_MS) return;
    this.register();
  }

  networkChanged(): void {
    if (this.closed) return;
    const now = performance.now();
    this.suspendedUntil = Number.NEGATIVE_INFINITY;
    this.suspensions = 0;
    this.lastTickUp = false;
    this.unackedFlaps = [];
    this.preferAlternateServer = false;
    this.stalls = [];
    this.stalledPeers.clear();
    this.silentSince = null;
    this.silentResends = 0;
    this.provenAddress = false;
    this.probeVerified = false;
    this.probeAckedAt = Number.NEGATIVE_INFINITY;
    this.probeTiming = null;
    this.pendingProbes.clear();
    this.pending.clear();
    this.ackedAt = Number.NEGATIVE_INFINITY;
    this.rttSample = null;
    this.unackedSince = null;
    this.registeredAt = Number.NEGATIVE_INFINITY;
    this.cookie = null;
    this.resolveRetryMs = RESOLVE_RETRY_FIRST_MS;
    this.resetSendWindow();
    this.nextResolveAt = now;
    void this.resolve();
    if (this.server && this.credentials) this.register();
  }

  noteStall(peerId?: string): void {
    if (!this.up) return;
    const now = performance.now();
    this.clearHealthyProgress();
    this.stalls = this.stalls.filter((at) => now - at < STALL_WINDOW_MS);
    for (const [id, at] of this.stalledPeers) {
      if (now - at >= STALL_WINDOW_MS) this.stalledPeers.delete(id);
    }
    this.stalls.push(now);
    if (peerId) this.stalledPeers.set(peerId, now);
    const multiPeer = this.stalledPeers.size >= 2;
    if (this.stalls.length >= STALL_COUNT || multiPeer) {
      this.stalls = [];
      this.reportAnomaly('request-timeouts', now, multiPeer);
    }
  }

  noteInbound(viaUdp: boolean): void {
    this.silentSince = null;
    this.silentResends = 0;
    if (viaUdp) this.receivedUdpDatagrams++;
  }

  get rttMs(): number | null { return this.up ? this.recentRttMs : null; }

  get recentRttMs(): number | null {
    const sample = this.rttSample;
    return sample && this.credentials === this.options.credentials() && performance.now() - sample.ackedAt < ACK_FRESH_MS ? sample.ms : null;
  }

  private recordRtt(sent: RelayRttMeasurement, now: number): void {
    const ms = Math.round(now - sent.at);
    if (this.rttSample && sent.sampleAtSend !== this.rttSample && ms > this.rttSample.ms) return;
    this.rttSample = { ms, ackedAt: now };
  }

  send(relayId: string, datagram: Uint8Array): boolean {
    if (!this.up) return false;
    const now = performance.now();
    this.sentAt = now;
    if (this.silentSince === null) { this.silentSince = now; this.silentResends = 0; } else this.silentResends += 1;
    this.silentLastSend = now;
    this.upCounter += 1n;
    this.options.sendUdp(this.server!, encodeUdpUp(this.credentials!, this.upCounter, this.hash(relayId), datagram));
    return true;
  }

  intercept(datagram: Uint8Array): boolean {
    if (!isUdpRelayPacket(datagram)) return false;
    const credentials = this.credentials;
    if (!credentials || credentials !== this.options.credentials()) return true;
    if (datagram[0] === UDP_RELAY_REGISTER_ACK) {
      const ack = verifyUdpRegisterAck(datagram, credentials);
      if (!ack) return true;
      this.acknowledge(ack.counter, ack.proven, ack.cookie);
      return true;
    }
    if (datagram[0] === UDP_RELAY_PROBE_ACK) {
      const ack = verifyUdpProbeAck(datagram, credentials);
      if (!ack) return true;
      this.acknowledgeProbe(ack.counter);
      return true;
    }
    if (datagram[0] === UDP_RELAY_DOWN) {
      const down = verifyUdpDown(datagram, credentials.key);
      if (!down) return true;
      this.lastVerifiedAt = performance.now();
      const source = this.peerFor(down.srcHash.toString('hex'));
      if (source) { this.noteInbound(true); this.options.deliver(source, down.datagram); }
    }
    return true;
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
  }

  private acknowledge(counter: bigint, proven: boolean, cookie: Buffer): void {
    const now = performance.now();
    const sent = this.pending.get(counter);
    if (!sent || now - sent.at >= this.unackedDownMs()) return;
    const wasUp = this.up;
    let oldest: number | null = null;
    for (const [pendingCounter, registration] of this.pending) {
      if (pendingCounter <= counter) this.pending.delete(pendingCounter);
      else if (oldest === null || registration.at < oldest) oldest = registration.at;
    }
    this.ackedAt = now;
    this.lastVerifiedAt = now;
    this.recordRtt(sent, now);
    this.unackedSince = oldest;
    this.cookie = cookie;
    this.provenAddress = proven;
    if (!wasUp && this.up) this.resetSendWindow();
    const sameCookie = !!sent.cookie && Buffer.from(sent.cookie).equals(cookie);
    if (this.probeSupported && proven && !this.probeVerified && now >= this.suspendedUntil && this.probeTiming === null) {
      this.startProbe(now);
      return;
    }
    if (!proven && !sameCookie) this.register();
    else if (now >= this.suspendedUntil && !wasUp && this.up) this.register();
  }

  private acknowledgeProbe(counter: bigint): void {
    const now = performance.now();
    const timing = this.probeTiming;
    const sent = this.pendingProbes.get(counter);
    if (!timing || !sent || now - timing.startedAt >= timing.timeoutMs) return;
    const wasUp = this.up;
    this.pendingProbes.clear();
    this.probeTiming = null;
    this.probeAckedAt = now;
    this.lastVerifiedAt = now;
    this.recordRtt(sent, now);
    this.probeVerified = true;
    this.suspendedUntil = Number.NEGATIVE_INFINITY;
    this.silentSince = null;
    this.silentResends = 0;
    this.stalls = [];
    this.stalledPeers.clear();
    this.unackedStreakAt = Number.NEGATIVE_INFINITY;
    this.resetSendWindow();
    if (!wasUp && this.up) this.register();
  }

  private startProbe(now: number): void {
    if (!this.server || !this.credentials || !this.probeSupported) return;
    const rtt = this.recentRttMs ?? 0;
    const retryMs = Math.min(PROBE_RETRY_MAX_MS, Math.max(PROBE_RETRY_MS, Math.round(rtt * 1.5)));
    const timeoutMs = Math.min(PROBE_TIMEOUT_MAX_MS, Math.max(PROBE_TIMEOUT_MS, rtt * 3 + retryMs));
    this.probeTiming = { startedAt: now, retryMs, timeoutMs };
    this.sendProbe(now);
  }

  private sendProbe(now: number): void {
    if (!this.server || !this.credentials) return;
    this.probeLastSentAt = now;
    this.probeCounter += 1n;
    this.pendingProbes.set(this.probeCounter, { at: now, sampleAtSend: this.rttSample });
    if (this.pendingProbes.size > MAX_PENDING_REGISTRATIONS) this.pendingProbes.delete(this.pendingProbes.keys().next().value!);
    this.options.sendUdp(this.server, encodeUdpProbe(this.credentials, this.probeCounter));
  }

  private reportAnomaly(reason: Exclude<RelayUdpSuspension['reason'], 'probe-failed'>, now: number, multiPeer = false): void {
    if (!this.probeSupported) {
      if (reason === 'request-timeouts' && !multiPeer && now - this.lastHealthyPeerAt <= RETRANSMIT_WINDOW_MS) {
        this.stalls = [];
        return;
      }
      this.suspend(reason, now);
      return;
    }
    this.silentSince = null;
    this.silentResends = 0;
    this.stalls = [];
    this.stalledPeers.clear();
    this.unackedStreakAt = Number.NEGATIVE_INFINITY;
    if (now - this.probeAckedAt < PROBE_FRESH_MS) {
      this.resetSendWindow();
      return;
    }
    this.clearHealthyProgress();
    if (this.probeTiming === null) this.startProbe(now);
  }

  private async resolve(): Promise<void> {
    if (this.closed || this.resolving) return;
    const [host, port] = splitHostPort(this.options.server);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) { this.nextResolveAt = Number.POSITIVE_INFINITY; return; }
    this.resolving = true;
    try {
      const candidates = this.options.resolveHosts
        ? await this.options.resolveHosts(host)
        : this.options.resolveHost
          ? [await this.options.resolveHost(host)]
          : await resolveUdpHosts(host);
      if (this.closed) return;
      const now = performance.now();
      const unackedDown = this.unackedSince !== null && now - this.unackedSince >= this.unackedDownMs();
      const preferAlt = this.preferAlternateServer || unackedDown;
      const address = selectRelayServerAddress(this.server?.port === port ? this.server.address : null, candidates, preferAlt);
      if (!address) throw new Error(`NO_UDP_HOST_ADDRESS: ${host}`);
      this.resolvedAt = now;
      this.nextResolveAt = now + RESOLVE_REFRESH_MS;
      this.resolveRetryMs = RESOLVE_RETRY_FIRST_MS;
      if (this.server?.address === address && this.server.port === port) {
        if (preferAlt && candidates.length <= 1) this.preferAlternateServer = false;
        return;
      }
      this.server = { address, port };
      this.preferAlternateServer = false;
      this.resetRegistration();
      this.tick();
    } catch {
      this.nextResolveAt = performance.now() + this.resolveRetryMs;
      this.resolveRetryMs = Math.min(RESOLVE_RETRY_MAX_MS, this.resolveRetryMs * 2);
    } finally { this.resolving = false; }
  }

  private resetRegistration(): void {
    this.resetSendWindow();
    this.silentSince = null;
    this.silentResends = 0;
    this.stalls = [];
    this.stalledPeers.clear();
    this.cookie = null;
    this.provenAddress = false;
    this.probeVerified = false;
    this.probeAckedAt = Number.NEGATIVE_INFINITY;
    this.probeTiming = null;
    this.pendingProbes.clear();
    this.pending.clear();
    this.ackedAt = Number.NEGATIVE_INFINITY;
    this.rttSample = null;
    this.unackedSince = null;
    this.registeredAt = Number.NEGATIVE_INFINITY;
  }

  private tick(): void {
    if (this.closed) return;
    const now = performance.now();
    const downTooLong = this.server !== null && this.credentials !== null && !this.up && now >= this.suspendedUntil
      && now - this.resolvedAt >= RESOLVE_WHEN_DOWN_MS
      && (this.unackedSince === null || now - this.unackedSince >= RESOLVE_WHEN_DOWN_MS);
    const canRefreshEarly = downTooLong && this.resolveRetryMs === RESOLVE_RETRY_FIRST_MS;
    if (!this.resolving && (now >= this.nextResolveAt || canRefreshEarly)) void this.resolve();
    if (!this.server) return;
    const current = this.options.credentials();
    if (current !== this.credentials) {
      this.credentials = current;
      this.counter = 0n;
      this.upCounter = 0n;
      this.probeCounter = 0n;
      this.resetRegistration();
    }
    if (!current) return;
    const isUpNow = this.up;
    if (this.lastTickUp && !isUpNow && now >= this.suspendedUntil) {
      this.unackedFlaps = this.unackedFlaps.filter((at) => now - at < UNACKED_FLAP_WINDOW_MS);
      this.unackedFlaps.push(now);
      if (this.unackedFlaps.length >= UNACKED_FLAP_THRESHOLD) {
        this.unackedFlaps = [];
        this.lastTickUp = false;
        this.suspend('unacked-sends', now);
        return;
      }
    }
    this.lastTickUp = isUpNow;
    const probe = this.probeTiming;
    if (probe) {
      if (now - probe.startedAt >= probe.timeoutMs) {
        this.suspend('probe-failed', now);
        return;
      }
      if (now - this.probeLastSentAt >= probe.retryMs) this.sendProbe(now);
    }
    if (this.silentSince !== null && this.up && now - this.silentSince >= DATA_SILENCE_MS
      && this.silentResends >= DATA_SILENCE_MIN_RESENDS && this.silentLastSend - this.silentSince >= DATA_SILENCE_MIN_SPAN_MS) {
      this.reportAnomaly('data-silence', now);
      if (!this.up) return;
    }
    if (this.up) this.observeSendWindow(now);
    if (now < this.suspendedUntil) {
      if (now - this.registeredAt >= KEEPALIVE_MS) this.register();
      return;
    }
    if (this.suspendedUntil > Number.NEGATIVE_INFINITY) {
      const expiredAt = this.suspendedUntil;
      this.suspendedUntil = Number.NEGATIVE_INFINITY;
      if (this.preferAlternateServer && !this.resolving) this.nextResolveAt = now;
      if (!this.probeSupported && this.registeredAt < expiredAt) {
        this.register();
        return;
      }
    }
    if (this.probeSupported && !this.probeVerified) {
      const regInterval = this.unackedSince !== null || !this.provenAddress
        ? (this.unackedSince !== null && now - this.unackedSince >= SLOW_RETRY_AFTER_MS ? REGISTER_SLOW_RETRY_MS : REGISTER_RETRY_MS)
        : KEEPALIVE_MS;
      if (now - this.registeredAt >= regInterval) this.register();
      if (this.provenAddress && now - this.ackedAt < ACK_FRESH_MS && this.probeTiming === null) this.startProbe(now);
      return;
    }
    const interval = this.unackedSince !== null || !this.up
      ? (this.unackedSince !== null && now - this.unackedSince >= SLOW_RETRY_AFTER_MS ? REGISTER_SLOW_RETRY_MS : REGISTER_RETRY_MS)
      : now - this.sentAt < ACTIVE_WINDOW_MS ? ACTIVE_REFRESH_MS : KEEPALIVE_MS;
    if (now - this.registeredAt >= interval) this.register();
  }

  private observeSendWindow(now: number): void {
    const counters = this.options.relayedSendCounters?.();
    if (!counters) return;
    const last = this.sendSamples.at(-1);
    if (last && (now - last.at >= RETRANSMIT_WINDOW_MS || counters.retransmitted < last.retransmitted
      || counters.sent < last.sent || counters.acknowledgedBytes < last.acknowledgedBytes)) {
      this.sendSamples.length = 0;
      this.unackedStreakAt = Number.NEGATIVE_INFINITY;
    }
    this.sendSamples.push({ at: now, received: this.receivedUdpDatagrams, ...counters });
    while (this.sendSamples.length > 1 && now - this.sendSamples[1].at >= RETRANSMIT_WINDOW_MS) this.sendSamples.shift();
    const first = this.sendSamples[0];
    if (now - first.at < RETRANSMIT_WINDOW_MS) return;
    const retransmitted = counters.retransmitted - first.retransmitted;
    const sent = counters.sent - first.sent;
    const acked = counters.acknowledgedBytes - first.acknowledgedBytes;
    const { healthyPeers, degradedPeers } = this.classifyRelayedPeers(first.peers, counters.peers);
    const anotherPeerHealthy = (counters.peers?.size ?? 0) >= 2 && healthyPeers > 0 && degradedPeers <= 1;
    if (anotherPeerHealthy) this.lastHealthyPeerAt = now;
    else if (degradedPeers >= 2) this.lastHealthyPeerAt = Number.NEGATIVE_INFINITY;
    const highRetransmit = retransmitted >= RETRANSMIT_MIN_SEGMENTS && retransmitted >= RETRANSMIT_MIN_SHARE * Math.max(sent, 1);
    if (highRetransmit && !anotherPeerHealthy) {
      this.clearHealthyProgress();
      const highRtt = (this.recentRttMs ?? 0) >= HIGH_RTT_MS;
      if (acked === 0 && !highRtt) {
        this.reportAnomaly('unacked-sends', now, degradedPeers >= 2);
        return;
      }
      if (this.unackedStreakAt === Number.NEGATIVE_INFINITY) {
        this.unackedStreakAt = now;
      } else if (now - this.unackedStreakAt >= RETRANSMIT_WINDOW_MS) {
        this.unackedStreakAt = Number.NEGATIVE_INFINITY;
        this.reportAnomaly('unacked-sends', now, degradedPeers >= 2);
      }
      return;
    }
    this.unackedStreakAt = Number.NEGATIVE_INFINITY;
    if (this.suspensions === 0) return;
    if (sent > 0 && acked === 0) {
      this.clearHealthyProgress();
      return;
    }
    const bidirectionalProgress = this.sentAt > first.at && this.receivedUdpDatagrams > first.received && acked > 0;
    if (!bidirectionalProgress) return;
    if (this.lastHealthyProgressAt !== Number.NEGATIVE_INFINITY
      && (now - this.lastHealthyProgressAt < RETRANSMIT_WINDOW_MS || this.sentAt < this.lastHealthyProgressAt + RETRANSMIT_WINDOW_MS)) {
      return;
    }
    this.healthySince ??= now;
    this.lastHealthyProgressAt = now;
    this.healthyProgressWindows += 1;
    if (this.healthyProgressWindows >= MIN_HEALTHY_PROGRESS_WINDOWS && this.lastHealthyProgressAt - this.healthySince >= STALL_WINDOW_MS) {
      this.suspensions = 0;
      this.unackedFlaps = [];
      this.preferAlternateServer = false;
      this.clearHealthyProgress();
    }
  }

  private classifyRelayedPeers(
    first: SendCounters['peers'],
    current: SendCounters['peers'],
  ): { healthyPeers: number; degradedPeers: number } {
    if (!first || !current || current.size === 0) return { healthyPeers: 0, degradedPeers: 0 };
    let healthyPeers = 0;
    let degradedPeers = 0;
    for (const [id, nowPeer] of current) {
      const prevPeer = first.get(id);
      if (!prevPeer) continue;
      const dAck = nowPeer.acknowledgedBytes - prevPeer.acknowledgedBytes;
      const dRetrans = nowPeer.retransmitted - prevPeer.retransmitted;
      const dSent = nowPeer.sent - prevPeer.sent;
      const peerDegraded = (dRetrans >= RETRANSMIT_MIN_SEGMENTS && dRetrans >= RETRANSMIT_MIN_SHARE * Math.max(dSent, 1))
        || (dSent >= RETRANSMIT_MIN_SEGMENTS && dAck <= 0);
      if (peerDegraded) degradedPeers += 1;
      else if (dAck >= HEALTHY_PEER_MIN_ACK_BYTES) healthyPeers += 1;
    }
    return { healthyPeers, degradedPeers };
  }

  private clearHealthyProgress(): void {
    this.healthySince = null;
    this.lastHealthyProgressAt = Number.NEGATIVE_INFINITY;
    this.healthyProgressWindows = 0;
  }

  private resetSendWindow(): void {
    this.sendSamples.length = 0;
    this.lastHealthyPeerAt = Number.NEGATIVE_INFINITY;
    this.unackedStreakAt = Number.NEGATIVE_INFINITY;
    this.clearHealthyProgress();
  }

  private suspend(reason: RelayUdpSuspension['reason'], now: number): void {
    const cooldowns = this.probeSupported ? RELAY_UDP_PROBE_COOLDOWNS_MS : RELAY_UDP_DATA_COOLDOWNS_MS;
    this.suspendedFor = cooldowns[Math.min(this.suspensions, cooldowns.length - 1)];
    this.suspensionReason = reason;
    this.suspensions += 1;
    this.suspendedUntil = now + this.suspendedFor;
    this.preferAlternateServer = true;
    this.probeVerified = false;
    this.probeTiming = null;
    this.pendingProbes.clear();
    this.silentSince = null;
    this.silentResends = 0;
    this.stalls = [];
    this.stalledPeers.clear();
    this.resetSendWindow();
    this.register();
  }

  private register(): void {
    if (!this.server || !this.credentials) return;
    const now = performance.now();
    const receiving = this.up;
    this.registeredAt = now;
    this.unackedSince ??= now;
    this.counter += 1n;
    this.pending.set(this.counter, { at: now, cookie: this.cookie, sampleAtSend: this.rttSample });
    if (this.pending.size > MAX_PENDING_REGISTRATIONS) this.pending.delete(this.pending.keys().next().value!);
    this.options.sendUdp(this.server, encodeUdpRegister(this.credentials, this.counter, receiving, this.cookie));
  }

  private hash(relayId: string): Buffer {
    let hash = this.hashes.get(relayId);
    if (!hash) { hash = udpRelayPeerHash(relayId); this.hashes.set(relayId, hash); }
    return hash;
  }

  private peerFor(sourceHex: string): string | undefined {
    const known = this.bySource.get(sourceHex);
    if (known !== undefined) return known;
    const next = new Map<string, string>();
    for (const id of this.options.peers()) next.set(this.hash(id).toString('hex'), id);
    this.bySource = next;
    return next.get(sourceHex);
  }
}
