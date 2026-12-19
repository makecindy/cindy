import { createHash, type KeyObject } from 'node:crypto';
import { Endpoint, type Connection, type Link } from '@cindy/agent-net-core/node';
import { ID_PATTERN, type DeviceCertificate } from '@cindy/agent-net-protocol';
import { PROTOCOL_VERSION } from '@cindy/device-link-protocol';
import type { PeerChannel } from './types.js';
import { CONTROL_BYTES, ControlExchange, ControlSelection, type ControlStatus } from './singleHopProbe.js';

export interface SingleHopGrant {
  id: string;
  source: string;
  via: string;
  target: string;
  expiresAt: number;
  signal: AbortSignal;
}

export interface ControlMember {
  certificate: DeviceCertificate;
  channel?: PeerChannel;
  automatic: boolean;
}

export type ControlPorts = {
  local: string;
  member(id: string): ControlMember | undefined;
  targetStatus(): boolean | null;
};
export interface ControlFrame {
  v: number;
  kind: 'single-hop-control-v1';
  dst: string;
  tag: string;
  leg: 'original' | 'upload' | 'delivery';
  packet: string;
}
const MAX_LIFETIME_MS = 120_000;
const MAX_BUFFERED = 16 * 1024;
const MAX_DATAGRAM = 1400;
const MAX_ENCODED = Math.ceil(MAX_DATAGRAM * 4 / 3);
const MEASURE_INTERVAL_MS = 2_500;

function tagOf(grant: SingleHopGrant, ports: ControlPorts): string | undefined {
  const ids = [grant.source, grant.via, grant.target];
  if (new Set(ids).size !== 3 || !ids.includes(ports.local) || !ids.every(id => typeof id === 'string' && ID_PATTERN.test(id))) return;
  const certs = ids.map(id => ports.member(id)?.certificate);
  if (certs.some((cert, i) => !cert || cert.deviceId !== ids[i] || cert.networkId !== certs[0]?.networkId ||
      cert.subject !== certs[0]?.subject) || new Set(certs.map(c => c?.transportKey)).size !== 3 ||
      new Set(certs.map(c => c?.signingKey)).size !== 3) return;
  const digest = createHash('sha256').update(JSON.stringify(['single-hop-control-v1', grant.id, grant.expiresAt,
    certs.map(c => c?.signature)])).digest('base64url');
  return 'hop-status-v1-' + digest;
}

export class SingleHopControl {
  private readonly selection = new ControlSelection();
  private readonly pinned = new Map<string, PeerChannel>();
  private readonly original: ControlExchange;
  private readonly candidate: ControlExchange;
  private endpoint?: Endpoint;
  private link?: Link;
  private connection?: Connection;
  private stopped = false;
  private reading = false;
  private measuring = false;
  private nextMeasure = 0;
  private nextRead = 0;
  private window = -Infinity;
  private readonly received = new Map<string, number>();
  private generation = 0;
  private expiry?: ReturnType<typeof setTimeout>;

  private constructor(private readonly grant: SingleHopGrant, private readonly ports: ControlPorts, private readonly tag: string) {
    const source = ports.local === grant.source;
    this.original = new ControlExchange(source, bytes => this.write(this.other, 'original', bytes), ports.targetStatus);
    this.candidate = new ControlExchange(source, bytes => {
      if (!this.eligible() || !this.connection || this.connection.closed) return false;
      try {
        const queued = this.connection.sendProgress()?.queued;
        if (queued?.some(bytes => bytes > MAX_BUFFERED)) return false;
        this.connection.write(bytes);
        return true;
      } catch { return false; }
    }, ports.targetStatus);
  }

  static async create(grant: SingleHopGrant, ports: ControlPorts, identity: KeyObject, module?: WebAssembly.Module) {
    const remaining = grant.expiresAt - Date.now();
    if (!Number.isSafeInteger(grant.expiresAt) || remaining <= 0 || remaining > MAX_LIFETIME_MS ||
        typeof grant.id !== 'string' || !/^[a-f0-9]{32}$/.test(grant.id) || grant.signal?.aborted !== false ||
        typeof grant.signal.addEventListener !== 'function' || typeof grant.signal.removeEventListener !== 'function') return;
    const tag = tagOf(grant, ports);
    if (!tag) return;
    const control = new SingleHopControl({ ...grant }, ports, tag);
    try {
      if (ports.local !== grant.via) await control.initialize(identity, module);
      if (!control.activeGrant()) { control.close(); return; }
      grant.signal.addEventListener('abort', control.close, { once: true });
      control.expiry = setTimeout(control.close, grant.expiresAt - Date.now());
      control.expiry.unref?.();
      return control;
    } catch {
      control.close();
      return;
    }
  }

  private get other() { return this.ports.local === this.grant.source ? this.grant.target : this.grant.source; }

  private async initialize(identity: KeyObject, module?: WebAssembly.Module) {
    const key = Buffer.from(this.ports.member(this.other)!.certificate.transportKey, 'base64url');
    this.endpoint = await Endpoint.create({
      identity, module, udp: false, prologue: this.tag,
      accept: this.ports.local === this.grant.target ? {
        admit: peer => !this.connection && !peer.payload.length && 'link' in peer.from && peer.from.link === this.link?.id &&
          key.equals(peer.publicKey) && this.eligible(),
      } : undefined,
    });
    this.endpoint.on('error', this.close);
    this.link = this.endpoint.createLink(bytes => this.write(this.grant.via, 'upload', bytes));
    this.endpoint.on('connection', (incoming: Connection) => {
      if (this.connection || !key.equals(incoming.remotePublicKey) || !this.eligible()) incoming.close();
      else this.attach(incoming);
    });
  }

  private attach(connection: Connection): void {
    this.connection = connection;
    connection.on('data', (data: Uint8Array) => {
      if (this.connection === connection) this.candidate.receive(data, this.eligible());
    });
    connection.on('close', () => {
      if (this.connection !== connection) return;
      this.connection = undefined;
      this.generation++;
      this.candidate.clear();
      this.selection.reset();
    });
  }

  private activeGrant(): boolean {
    return !this.stopped && !this.grant.signal.aborted && Date.now() < this.grant.expiresAt &&
      tagOf(this.grant, this.ports) === this.tag;
  }

  private current(): boolean {
    return this.activeGrant() && (this.ports.local !== this.grant.target || this.ports.targetStatus() !== null);
  }

  revalidate(): void {
    if (!this.current()) this.close();
  }

  featuresFor(id: string): string[] {
    return [this.grant.source, this.grant.target, this.grant.via].includes(id) && this.activeGrant() ? [this.tag] : [];
  }

  private channel(id: string, leg: boolean): PeerChannel | undefined {
    const member = this.ports.member(id), channel = member?.channel;
    if (!channel || !channel.sessionFeatures?.().includes(this.tag)) return;
    if (leg && (!member.automatic || channel.path?.() !== 'direct' || channel.usesSharedRelay?.())) return;
    const pinned = this.pinned.get(id);
    if (pinned && pinned !== channel) return;
    if (!pinned) this.pinned.set(id, channel);
    return channel;
  }

  disconnected(channel: PeerChannel): void {
    if (this.pinned.get(this.grant.via) === channel) {
      this.invalidatePath();
      this.link?.close();
    } else if ([...this.pinned.values()].includes(channel)) this.close();
  }

  invalidatePath(id?: string): void {
    if (id && !this.pinned.has(id)) return;
    this.generation++;
    this.selection.reset();
    this.candidate.cancelPending();
  }

  private eligible(): boolean {
    if (!this.current()) return false;
    const { source, via, target } = this.grant;
    if (this.ports.local === via) return !!this.channel(source, true) && !!this.channel(target, true);
    return !!this.link && !this.link.closed && !!this.ports.member(this.other)?.automatic &&
      !!this.channel(this.other, false) && !!this.channel(via, true);
  }

  private write(dst: string, leg: ControlFrame['leg'], bytes: Uint8Array): boolean {
    if (!(leg === 'original' ? this.current() : this.eligible())) return false;
    const channel = this.channel(dst, leg !== 'original');
    if (!channel || bytes.length > MAX_DATAGRAM) return false;
    const generation = this.generation;
    const valid = () => (leg === 'original' || this.generation === generation) && this.current() &&
      this.ports.member(dst)?.channel === channel;
    const frame: ControlFrame = { v: PROTOCOL_VERSION, kind: 'single-hop-control-v1', dst, tag: this.tag, leg,
      packet: Buffer.from(bytes).toString('base64url') };
    const body = Buffer.from(JSON.stringify(frame));
    if ((channel.bufferedAmount ?? 0) + body.length + 4 > MAX_BUFFERED) return false;
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(body.length);
    try { channel.send(Buffer.concat([prefix, body]), { isAuthorized: valid, replacement: null }); return true; }
    catch { return false; }
  }

  receive(from: string, channel: PeerChannel, frame: ControlFrame): void {
    const { source, via, target } = this.grant;
    if (frame.dst !== this.ports.local || ![source, via, target].includes(from) || frame.tag !== this.tag ||
        Object.keys(frame).length !== 6 || typeof frame.packet !== 'string' || frame.packet.length > MAX_ENCODED ||
        !/^[A-Za-z0-9_-]+$/.test(frame.packet)) return;
    const now = performance.now();
    if (now - this.window >= 1000) { this.window = now; this.received.clear(); }
    const used = this.received.get(from) ?? 0;
    if (used >= 24) return;
    this.received.set(from, used + 1);
    if (!this.current() || this.channel(from, frame.leg !== 'original') !== channel) return;
    const data = Buffer.from(frame.packet, 'base64url');
    if (data.length > MAX_DATAGRAM || data.toString('base64url') !== frame.packet) return;
    if (this.ports.local === via) {
      if (frame.leg === 'upload' && (from === source || from === target) && this.eligible()) {
        this.write(from === source ? target : source, 'delivery', data);
      }
    } else if (frame.leg === 'delivery' && from === via && this.eligible()) this.link?.deliver(data);
    else if (frame.leg === 'original' && from === this.other && data.length === CONTROL_BYTES) this.original.receive(data);
  }

  async measure() {
    if (this.ports.local !== this.grant.source || this.measuring || performance.now() < this.nextMeasure) return null;
    if (!this.eligible()) { this.selection.reset(); return null; }
    this.measuring = true;
    this.nextMeasure = performance.now() + MEASURE_INTERVAL_MS;
    try {
      if (!this.connection) {
        const key = Buffer.from(this.ports.member(this.other)!.certificate.transportKey, 'base64url');
        this.attach(this.endpoint!.connect(key, this.link!.address));
      }
      const generation = this.generation;
      const [original, candidate] = await Promise.all([this.original.request('probe'), this.candidate.request('probe')]);
      if (!original || !candidate || generation !== this.generation || !this.eligible()) {
        this.selection.reset();
        return null;
      }
      this.selection.record(original, candidate);
      return { original, candidate, preferred: this.selection.preferred };
    } catch {
      this.selection.reset();
      return null;
    } finally { this.measuring = false; }
  }

  async read(): Promise<ControlStatus | null> {
    if (this.ports.local !== this.grant.source || this.reading || !this.current() || performance.now() < this.nextRead) return null;
    this.reading = true;
    this.nextRead = performance.now() + 100;
    try {
      if (!this.eligible()) this.selection.reset();
      if (this.selection.preferred === 'single-hop') {
        const generation = this.generation;
        const busy = await this.candidate.request('status');
        if (typeof busy === 'boolean' && generation === this.generation && this.eligible()) {
          void this.measure();
          return { path: 'single-hop', busy };
        }
        this.selection.reset();
        this.nextMeasure = performance.now() + MEASURE_INTERVAL_MS;
      }
      if (!this.current()) return null;
      const busy = await this.original.request('status');
      if (busy === null || !this.current()) return null;
      void this.measure();
      return { path: 'original', busy };
    } finally { this.reading = false; }
  }

  readonly close = (): void => {
    if (this.stopped) return;
    this.stopped = true;
    this.grant.signal.removeEventListener('abort', this.close);
    clearTimeout(this.expiry);
    this.original.clear();
    this.candidate.clear();
    this.pinned.clear();
    this.link?.close();
    void this.endpoint?.close();
    this.link = undefined;
    this.connection = undefined;
    this.endpoint = undefined;
  };
}
