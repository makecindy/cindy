import { createHash, createHmac, createSecretKey, timingSafeEqual, type KeyObject } from 'node:crypto';

export const UDP_RELAY_HEADER = 'x-agent-net-udp';
export const UDP_RELAY_VERSION = '2';
export const UDP_RELAY_FEATURE = 'udp-relay-v2';
export const UDP_RELAY_PROBE_FEATURE = 'udp-relay-probe-v1';
export const UDP_RELAY_REGISTER = 0xe1;
export const UDP_RELAY_REGISTER_ACK = 0xe2;
export const UDP_RELAY_UP = 0xe3;
export const UDP_RELAY_DOWN = 0xe4;
export const UDP_RELAY_PROBE = 0xe5;
export const UDP_RELAY_PROBE_ACK = 0xe6;
export const UDP_RELAY_SESSION_BYTES = 8;
export const UDP_RELAY_KEY_BYTES = 32;
export const UDP_RELAY_COOKIE_BYTES = 16;
const HASH_BYTES = 8;
const MAC_BYTES = 16;
const COUNTER_BYTES = 8;
export const UDP_RELAY_PROBE_BYTES = 1350;
export const UDP_RELAY_PROBE_MIN_BYTES = 1 + UDP_RELAY_SESSION_BYTES + COUNTER_BYTES + MAC_BYTES;
export const UDP_RELAY_PROBE_MAX_BYTES = 1350;
export const UDP_RELAY_UP_OVERHEAD = 1 + UDP_RELAY_SESSION_BYTES + COUNTER_BYTES + HASH_BYTES + MAC_BYTES;
export const UDP_RELAY_DOWN_OVERHEAD = 1 + HASH_BYTES + MAC_BYTES;
export const UDP_RELAY_MAX_FORWARD_BYTES = 1350 - UDP_RELAY_DOWN_OVERHEAD;
export const UDP_RELAY_MIN_FORWARD_BYTES = 24;
const MAX_DATAGRAM_BYTES = 65_000;
export const UDP_RELAY_REPLAY_WINDOW = 1024;

export interface UdpRelayCredentials { session: Uint8Array; key: Uint8Array; probe?: boolean }

export function udpRelayPeerHash(deviceId: string): Buffer {
  return createHash('sha256').update('cindy-agent-net/udp-relay/1\0' + deviceId).digest().subarray(0, HASH_BYTES);
}

export function isUdpRelayPacket(packet: Uint8Array): boolean {
  return packet.length > 0 && packet[0] >= UDP_RELAY_REGISTER && packet[0] <= UDP_RELAY_PROBE_ACK;
}

const macKeys = new WeakMap<Uint8Array, KeyObject>();
function macKey(key: Uint8Array): KeyObject {
  let cached = macKeys.get(key);
  if (!cached) { cached = createSecretKey(key); macKeys.set(key, cached); }
  return cached;
}

function mac(key: Uint8Array, ...parts: Uint8Array[]): Buffer {
  const hmac = createHmac('sha256', macKey(key));
  for (const part of parts) hmac.update(part);
  return hmac.digest().subarray(0, MAC_BYTES);
}

function sameMac(expected: Buffer, actual: Uint8Array): boolean {
  return actual.length === MAC_BYTES && timingSafeEqual(expected, actual);
}

function counterBytes(counter: bigint): Buffer {
  const bytes = Buffer.alloc(COUNTER_BYTES);
  bytes.writeBigUInt64BE(counter);
  return bytes;
}

function readCounter(packet: Uint8Array, at: number): bigint {
  return Buffer.from(packet.buffer, packet.byteOffset + at, COUNTER_BYTES).readBigUInt64BE();
}

const NO_COOKIE = Buffer.alloc(UDP_RELAY_COOKIE_BYTES);

export function encodeUdpRegister(credentials: UdpRelayCredentials, counter: bigint, receiving: boolean, cookie: Uint8Array | null = null): Buffer {
  const header = Buffer.concat([Buffer.of(UDP_RELAY_REGISTER), credentials.session, counterBytes(counter), Buffer.of(receiving ? 1 : 0),
    cookie && cookie.length === UDP_RELAY_COOKIE_BYTES ? cookie : NO_COOKIE]);
  return Buffer.concat([header, mac(credentials.key, header)]);
}

export function encodeUdpUp(credentials: UdpRelayCredentials, counter: bigint, dstHash: Uint8Array, datagram: Uint8Array): Buffer {
  const header = Buffer.concat([Buffer.of(UDP_RELAY_UP), credentials.session, counterBytes(counter), dstHash]);
  return Buffer.concat([header, mac(credentials.key, header, datagram), datagram]);
}

export function readUdpRelaySession(packet: Uint8Array): Buffer | null {
  if ((packet[0] !== UDP_RELAY_REGISTER && packet[0] !== UDP_RELAY_UP && packet[0] !== UDP_RELAY_PROBE)
    || packet.length < 1 + UDP_RELAY_SESSION_BYTES + MAC_BYTES) return null;
  return Buffer.from(packet.subarray(1, 1 + UDP_RELAY_SESSION_BYTES));
}

export function verifyUdpRegister(packet: Uint8Array, key: Uint8Array): { counter: bigint; receiving: boolean; cookie: Buffer } | null {
  const counterEnd = 1 + UDP_RELAY_SESSION_BYTES + COUNTER_BYTES, cookieStart = counterEnd + 1, end = cookieStart + UDP_RELAY_COOKIE_BYTES;
  if (packet[0] !== UDP_RELAY_REGISTER || packet.length !== end + MAC_BYTES) return null;
  if (!sameMac(mac(key, packet.subarray(0, end)), packet.subarray(end))) return null;
  return { counter: readCounter(packet, 1 + UDP_RELAY_SESSION_BYTES), receiving: packet[counterEnd] === 1,
    cookie: Buffer.from(packet.subarray(cookieStart, end)) };
}

export function verifyUdpUp(packet: Uint8Array, key: Uint8Array): { counter: bigint; dstHash: Buffer; datagram: Buffer } | null {
  const counterAt = 1 + UDP_RELAY_SESSION_BYTES, headerEnd = counterAt + COUNTER_BYTES + HASH_BYTES, macEnd = headerEnd + MAC_BYTES;
  if (packet[0] !== UDP_RELAY_UP || packet.length <= macEnd || packet.length - macEnd > MAX_DATAGRAM_BYTES) return null;
  const datagram = packet.subarray(macEnd);
  if (!sameMac(mac(key, packet.subarray(0, headerEnd), datagram), packet.subarray(headerEnd, macEnd))) return null;
  return { counter: readCounter(packet, counterAt), dstHash: Buffer.from(packet.subarray(counterAt + COUNTER_BYTES, headerEnd)),
    datagram: Buffer.from(datagram) };
}

export function encodeUdpRegisterAck(credentials: UdpRelayCredentials, counter: bigint, proven: boolean, cookie: Uint8Array): Buffer {
  const header = Buffer.concat([Buffer.of(UDP_RELAY_REGISTER_ACK), counterBytes(counter), Buffer.of(proven ? 1 : 0), cookie]);
  return Buffer.concat([header, mac(credentials.key, header, credentials.session)]);
}

export function encodeUdpDown(key: Uint8Array, srcHash: Uint8Array, datagram: Uint8Array): Buffer {
  const header = Buffer.concat([Buffer.of(UDP_RELAY_DOWN), srcHash]);
  return Buffer.concat([header, mac(key, header, datagram), datagram]);
}

export function verifyUdpRegisterAck(packet: Uint8Array, credentials: UdpRelayCredentials): { counter: bigint; proven: boolean; cookie: Buffer } | null {
  const counterEnd = 1 + COUNTER_BYTES, end = counterEnd + 1 + UDP_RELAY_COOKIE_BYTES;
  if (packet[0] !== UDP_RELAY_REGISTER_ACK || packet.length !== end + MAC_BYTES) return null;
  if (!sameMac(mac(credentials.key, packet.subarray(0, end), credentials.session), packet.subarray(end))) return null;
  return { counter: readCounter(packet, 1), proven: packet[counterEnd] === 1, cookie: Buffer.from(packet.subarray(counterEnd + 1, end)) };
}

export function verifyUdpDown(packet: Uint8Array, key: Uint8Array): { srcHash: Buffer; datagram: Buffer } | null {
  const headerEnd = 1 + HASH_BYTES, macEnd = headerEnd + MAC_BYTES;
  if (packet[0] !== UDP_RELAY_DOWN || packet.length <= macEnd || packet.length - macEnd > MAX_DATAGRAM_BYTES) return null;
  const datagram = packet.subarray(macEnd);
  if (!sameMac(mac(key, packet.subarray(0, headerEnd), datagram), packet.subarray(headerEnd, macEnd))) return null;
  return { srcHash: Buffer.from(packet.subarray(1, headerEnd)), datagram: Buffer.from(datagram) };
}

export function encodeUdpProbe(credentials: UdpRelayCredentials, counter: bigint, totalBytes = UDP_RELAY_PROBE_BYTES): Buffer {
  const size = Math.max(UDP_RELAY_PROBE_MIN_BYTES, Math.min(UDP_RELAY_PROBE_MAX_BYTES, Math.trunc(totalBytes)));
  const header = Buffer.concat([Buffer.of(UDP_RELAY_PROBE), credentials.session, counterBytes(counter)]);
  const padding = Buffer.alloc(size - UDP_RELAY_PROBE_MIN_BYTES);
  return Buffer.concat([header, mac(credentials.key, header, padding), padding]);
}

export function verifyUdpProbe(packet: Uint8Array, key: Uint8Array): { counter: bigint; size: number } | null {
  const headerEnd = 1 + UDP_RELAY_SESSION_BYTES + COUNTER_BYTES, macEnd = headerEnd + MAC_BYTES;
  if (packet[0] !== UDP_RELAY_PROBE || packet.length < UDP_RELAY_PROBE_MIN_BYTES || packet.length > UDP_RELAY_PROBE_MAX_BYTES) return null;
  const padding = packet.subarray(macEnd);
  if (!sameMac(mac(key, packet.subarray(0, headerEnd), padding), packet.subarray(headerEnd, macEnd))) return null;
  return { counter: readCounter(packet, 1 + UDP_RELAY_SESSION_BYTES), size: packet.length };
}

export function encodeUdpProbeAck(credentials: UdpRelayCredentials, counter: bigint, probeSize: number): Buffer {
  const header = Buffer.concat([Buffer.of(UDP_RELAY_PROBE_ACK), counterBytes(counter)]);
  const minAck = 1 + COUNTER_BYTES + MAC_BYTES;
  const clamped = Math.max(UDP_RELAY_PROBE_MIN_BYTES, Math.min(UDP_RELAY_PROBE_MAX_BYTES, Math.trunc(probeSize)));
  const ackSize = Math.max(minAck, clamped - UDP_RELAY_SESSION_BYTES);
  const padding = Buffer.alloc(ackSize - minAck);
  return Buffer.concat([header, mac(credentials.key, header, credentials.session, padding), padding]);
}

export function verifyUdpProbeAck(packet: Uint8Array, credentials: UdpRelayCredentials): { counter: bigint; size: number } | null {
  const headerEnd = 1 + COUNTER_BYTES, macEnd = headerEnd + MAC_BYTES;
  if (packet[0] !== UDP_RELAY_PROBE_ACK || packet.length < macEnd || packet.length > UDP_RELAY_PROBE_MAX_BYTES) return null;
  const padding = packet.subarray(macEnd);
  if (!sameMac(mac(credentials.key, packet.subarray(0, headerEnd), credentials.session, padding), packet.subarray(headerEnd, macEnd))) return null;
  return { counter: readCounter(packet, 1), size: packet.length };
}

export function udpRelayAddressCookie(secret: Uint8Array, session: Uint8Array, address: string, port: number, epoch: number): Buffer {
  return createHmac('sha256', secret).update('cindy-agent-net/udp-relay/cookie/2\0').update(session)
    .update(`${epoch}|${address}|${port}`).digest().subarray(0, UDP_RELAY_COOKIE_BYTES);
}

export function sameUdpRelayCookie(expected: Buffer, actual: Uint8Array): boolean {
  return actual.length === UDP_RELAY_COOKIE_BYTES && timingSafeEqual(expected, actual);
}

export class UdpReplayWindow {
  private highest = 0n;
  private readonly seen = new Uint32Array(UDP_RELAY_REPLAY_WINDOW / 32);

  accept(counter: bigint): boolean {
    const window = BigInt(UDP_RELAY_REPLAY_WINDOW);
    if (counter === 0n) return false;
    if (counter > this.highest) {
      const ahead = counter - this.highest;
      if (ahead >= window) this.seen.fill(0);
      else {
        const from = Number(this.highest % window);
        for (let step = 1; step < Number(ahead); step++) this.clear((from + step) % UDP_RELAY_REPLAY_WINDOW);
      }
      this.highest = counter;
      this.mark(Number(counter % window));
      return true;
    }
    if (this.highest - counter >= window) return false;
    const index = Number(counter % window);
    if (this.has(index)) return false;
    this.mark(index);
    return true;
  }

  private has(index: number): boolean { return (this.seen[index >>> 5] & (1 << (index & 31))) !== 0; }
  private mark(index: number): void { this.seen[index >>> 5] |= 1 << (index & 31); }
  private clear(index: number): void { this.seen[index >>> 5] &= ~(1 << (index & 31)); }
}
