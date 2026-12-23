import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import { performance } from 'node:perf_hooks';

export interface LinkProfile {
  name: string;
  rateBytesPerSec: number;
  oneWayDelayMs: number;
  queueLimitBytes: number;
  jitterMs?: number;
}

const TIMER_GRANULARITY_MS = process.platform === 'win32' ? 16 : 1;

export class LinkDirection {
  bytes = 0;
  private nextFree = 0;
  private queued = 0;
  private readonly paused = new Set<net.Socket>();
  private readonly due: Array<{ at: number; chunk: Buffer; deliver: () => void }> = [];
  private wake: NodeJS.Timeout | NodeJS.Immediate | null = null;
  constructor(private readonly profile: LinkProfile) {}

  pipe(source: net.Socket, target: net.Socket): void {
    source.on('data', (chunk: Buffer) => {
      this.enqueue(chunk, () => { if (!target.destroyed) target.write(chunk); });
      if (this.queued > this.profile.queueLimitBytes) { source.pause(); this.paused.add(source); }
    });
  }

  datagram(packet: Buffer, deliver: () => void): void {
    this.udpBytes += packet.length;
    if (this.queued + packet.length > this.profile.queueLimitBytes) { this.bytes += packet.length; this.dropped++; return; }
    this.enqueue(packet, deliver);
  }

  udpBytes = 0;
  dropped = 0;

  private enqueue(chunk: Buffer, deliver: () => void): void {
    this.bytes += chunk.length;
    const now = performance.now();
    const start = Math.max(now, this.nextFree);
    this.nextFree = start + (chunk.length / this.profile.rateBytesPerSec) * 1000;
    this.queued += chunk.length;
    const jitter = this.profile.jitterMs ? Math.random() * this.profile.jitterMs : 0;
    const last = this.due[this.due.length - 1]?.at ?? 0;
    this.due.push({ at: Math.max(last, this.nextFree + this.profile.oneWayDelayMs + jitter), chunk, deliver });
    if (!this.wake) this.schedule();
  }

  private schedule(): void {
    const head = this.due[0];
    if (!head) { this.wake = null; return; }
    const wait = head.at - performance.now();
    this.wake = wait > TIMER_GRANULARITY_MS
      ? setTimeout(() => this.pump(), wait - TIMER_GRANULARITY_MS)
      : setImmediate(() => this.pump());
  }

  private pump(): void {
    const now = performance.now();
    while (this.due.length && this.due[0].at <= now) {
      const { chunk, deliver } = this.due.shift()!;
      this.queued -= chunk.length;
      deliver();
    }
    if (this.queued <= this.profile.queueLimitBytes / 2) {
      for (const socket of this.paused) if (!socket.destroyed) socket.resume();
      this.paused.clear();
    }
    this.schedule();
  }
}

export async function startShapedProxy(targetPort: number, up: LinkDirection, down: LinkDirection, listenHost = '127.0.0.1',
  secure?: { cert: string; key: string }) {
  const sockets = new Set<net.Socket>();
  const accept = (device: net.Socket) => {
    const relay = net.connect(targetPort, '127.0.0.1');
    for (const socket of [device, relay]) {
      sockets.add(socket);
      socket.setNoDelay(true);
      socket.on('error', () => undefined);
      socket.on('close', () => { sockets.delete(socket); device.destroy(); relay.destroy(); });
    }
    up.pipe(device, relay);
    down.pipe(relay, device);
  };
  const server = secure ? tls.createServer({ cert: secure.cert, key: secure.key }, accept) : net.createServer(accept);
  await new Promise<void>((resolve) => server.listen(0, listenHost, resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
}

export async function startUdpProxy(relayUdpPort: number, up: LinkDirection, down: LinkDirection, listenHost = '127.0.0.1') {
  const front = dgram.createSocket('udp4'), back = dgram.createSocket('udp4');
  let device: { address: string; port: number } | null = null;
  let closed = false;
  front.on('message', (packet, from) => {
    device = { address: from.address, port: from.port };
    up.datagram(packet, () => { if (!closed) back.send(packet, relayUdpPort, '127.0.0.1'); });
  });
  back.on('message', (packet) => {
    const target = device;
    if (target) down.datagram(packet, () => { if (!closed) front.send(packet, target.port, target.address); });
  });
  for (const socket of [front, back]) socket.on('error', () => undefined);
  await Promise.all([new Promise<void>((resolve) => front.bind(0, listenHost, resolve)), new Promise<void>((resolve) => back.bind(0, '127.0.0.1', resolve))]);
  return {
    port: front.address().port,
    close: () => { closed = true; return Promise.all([front, back].map((socket) => new Promise<void>((resolve) => socket.close(() => resolve())))); },
  };
}
