import { createSocket, type Socket } from 'node:dgram';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import { signature, verifySignature, type Identity } from '@cindy/agent-net-relay';
import type { DiscoveryOptions } from './socketPorts.js';
import { DiscoverySchedule } from './discovery.js';
import { BonjourDiscovery } from './bonjour.js';

const GROUP = '239.255.97.2', PORT = 45479;
const PREFIX = 'cindy-agent-net-lan/2';
interface Beacon { v: 2; network: string; device: string; key: string; port: number; at: number; nonce: string; signature: string }
const payload = (b: Omit<Beacon, 'signature'>) => JSON.stringify([PREFIX, b.network, b.device, b.key, b.port, b.at, b.nonce]);
export class LanDiscovery {
  private socket: Socket | null = null;
  private readonly schedule: DiscoverySchedule;
  private bonjour?: BonjourDiscovery;
  private bound = false;
  private readonly seen = new Map<string, number>();
  private started = false;
  private closed = false;
  private readonly interfaces: string[] = [];
  private port: number;
  constructor(private readonly options: DiscoveryOptions & {
    identity: Identity;
    bonjour?: boolean;
    interfaceAddress?: string;
  }) {
    this.port = options.port;
    this.schedule = new DiscoverySchedule(options.peers, () => {
      if (options.bonjour) this.bonjour ??= new BonjourDiscovery(this);
      this.bonjour?.publish(this.port);
      if (!this.socket) this.listen();
      else if (this.bound) return this.announce();
    }, () => this.bonjour?.withdraw(), () => {
      this.bonjour?.close();
      this.bonjour = undefined;
      this.stopSocket();
    });
  }
  updatePort(port: number): void {
    if (this.closed || !Number.isInteger(port) || port < 1 || port > 65535) return;
    if (this.port === port && !this.schedule.waitingForPort) return;
    this.port = port;
    if (this.started) this.schedule.sync(true);
  }
  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.syncPeers();
  }
  syncPeers(): void {
    if (this.started && !this.closed) this.schedule.sync();
  }
  networkChanged(): void {
    if (!this.started || this.closed) return;
    this.stopSocket();
    this.schedule.networkChanged();
  }
  private listen(): void {
    const socket = this.socket = createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('error', () => { if (socket === this.socket) this.stopSocket(); });
    socket.on('message', (bytes, source) => { if (socket === this.socket) this.receive(bytes, source.address); });
    socket.bind(PORT, '0.0.0.0', () => {
      if (socket !== this.socket) return;
      socket.setMulticastTTL(1); socket.setMulticastLoopback(true);
      let joined = false;
      const addresses = this.options.interfaceAddress && this.options.interfaceAddress !== '0.0.0.0'
        ? [this.options.interfaceAddress]
        : Object.values(os.networkInterfaces()).flatMap(entries => (entries ?? [])
          .filter(entry => entry.family === 'IPv4' && !entry.internal).map(entry => entry.address));
      for (const address of new Set(addresses)) {
        try { socket.addMembership(GROUP, address); this.interfaces.push(address); joined = true; } catch { }
      }
      if (!joined) { try { socket.addMembership(GROUP); } catch { this.stopSocket(); return; } }
      this.bound = true;
      if (this.schedule.advertising) this.announce();
    });
    socket.unref();
  }
  beacon(): string {
    const { identity, networkId } = this.options;
    const body = { v: 2 as const, network: networkId, device: identity.deviceId, key: identity.transportKey, port: this.port, at: Date.now(), nonce: randomBytes(12).toString('base64url') };
    return JSON.stringify({ ...body, signature: signature(identity.signingPrivateKey, payload(body)) });
  }
  private announce(): boolean {
    if (this.closed || !this.socket || !this.bound) return false;
    const bytes = Buffer.from(this.beacon());
    if (!this.interfaces.length) { this.socket.send(bytes, PORT, GROUP, () => undefined); return true; }
    let sent = false;
    for (const address of this.interfaces) {
      try {
        this.socket.setMulticastInterface(address);
        this.socket.send(bytes, PORT, GROUP, () => undefined);
        sent = true;
      } catch { }
    }
    return sent;
  }
  receive(bytes: Uint8Array, source: string): void {
    if (this.closed || bytes.length > 1024 || !/^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(source)) return;
    try {
      const b = JSON.parse(Buffer.from(bytes).toString('utf8')) as Beacon;
      if (Object.keys(b).length !== 8 || b.v !== 2 || b.network !== this.options.networkId || b.device === this.options.identity.deviceId
        || typeof b.device !== 'string' || typeof b.key !== 'string' || typeof b.signature !== 'string'
        || typeof b.nonce !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(b.nonce)
        || !Number.isSafeInteger(b.at) || Math.abs(Date.now() - b.at) > 15_000
        || !Number.isInteger(b.port) || b.port < 1 || b.port > 65535) return;
      const certificate = this.options.certificateFor(b.device);
      const seenKey = b.device + ':' + b.nonce;
      if (this.seen.has(seenKey)) return;
      if (!certificate || certificate.transportKey !== b.key || certificate.networkId !== b.network
        || !verifySignature(certificate.signingKey, payload(b), b.signature)) return;
      for (const [key, at] of this.seen) if (Date.now() - at > 15_000) this.seen.delete(key);
      if (this.seen.size >= 512) return;
      this.seen.set(seenKey, Date.now());
      this.options.onCandidate(b.device, { address: source, port: b.port });
      if (!this.closed) this.schedule.answer(b.device, () => this.announce());
    } catch { }
  }
  private stopSocket(): void {
    try { this.socket?.close(); } catch { }
    this.socket = null;
    this.bound = false;
    this.interfaces.length = 0;
  }
  close(): void {
    if (this.closed) return; this.closed = true;
    this.schedule.pause();
    this.seen.clear();
  }
}
