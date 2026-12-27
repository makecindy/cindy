export interface TunnelConnection {
  write(data: Uint8Array): Promise<void>;
  pause(): void;
  resume(): void;
  destroy(): void;
}

export interface TunnelConnectionEvents {
  data(chunk: Uint8Array): void;
  end(): void;
}

export type TunnelFailure = 'UNAVAILABLE' | 'INVALID' | 'LIMIT' | 'CLOSED';

export interface TunnelStreamPorts {
  label: string;
  maxPerController: number;
  maxTotal: number;
  maxChunkBytes: number;
  bufferBytes: number;
  readWaitMs: number;
  idleMs: number;
  allowed(controller: string, id: string): boolean;
  error(kind: TunnelFailure, message: string): Error;
  pace?(controller: string, bytes: number): Promise<void>;
  onClosed?(controller: string, id: string): void;
  now(): number;
  log: { info(message: string): void };
}

export type TunnelConnect = (events: TunnelConnectionEvents) => Promise<TunnelConnection>;

export interface TunnelReadReply { offset: number; data: string; eof: boolean }

const SWEEP_MS = 30_000;

interface Tunnel {
  key: string;
  controller: string;
  id: string;
  connection: TunnelConnection | null;
  ready: Promise<void>;
  chunks: Buffer[];
  buffered: number;
  base: number;
  eof: boolean;
  nextSeq: number;
  writes: Promise<void>;
  paused: boolean;
  lastUsed: number;
  wake: (() => void) | null;
  closed: boolean;
}

export type TunnelStreams = ReturnType<typeof createTunnelStreams>;

export function createTunnelStreams(ports: TunnelStreamPorts) {
  const tunnels = new Map<string, Tunnel>();
  let sweepTimer: ReturnType<typeof setInterval> | null = null;

  const fail = (kind: TunnelFailure, message: string): never => { throw ports.error(kind, message); };
  const keyOf = (controller: string, id: string) => `${controller}\u0000${id}`;
  const short = (controller: string) => controller.slice(0, 8);
  const countFor = (controller: string) => [...tunnels.values()].filter((tunnel) => tunnel.controller === controller).length;

  function closeTunnel(tunnel: Tunnel, reason: string): void {
    if (tunnel.closed) return;
    tunnel.closed = true;
    if (tunnels.get(tunnel.key) === tunnel) tunnels.delete(tunnel.key);
    tunnel.connection?.destroy();
    tunnel.chunks = [];
    tunnel.buffered = 0;
    tunnel.wake?.();
    ports.onClosed?.(tunnel.controller, tunnel.id);
    ports.log.info(`${ports.label} closed for ${short(tunnel.controller)} (${reason}); ${tunnels.size} open`);
    if (!tunnels.size && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }

  function closeWhere(matches: (controller: string, id: string) => boolean, reason: string): void {
    for (const tunnel of [...tunnels.values()]) if (matches(tunnel.controller, tunnel.id)) closeTunnel(tunnel, reason);
  }

  function revalidate(): void {
    closeWhere((controller, id) => !ports.allowed(controller, id), 'access-ended');
  }

  function sweep(): void {
    revalidate();
    const at = ports.now();
    for (const tunnel of [...tunnels.values()]) if (at - tunnel.lastUsed > ports.idleMs) closeTunnel(tunnel, 'idle');
  }

  function ensureSweep(): void {
    if (sweepTimer) return;
    sweepTimer = setInterval(sweep, SWEEP_MS);
    (sweepTimer as { unref?: () => void }).unref?.();
  }

  function onData(tunnel: Tunnel, chunk: Uint8Array): void {
    if (tunnel.closed || !chunk.length) return;
    tunnel.chunks.push(Buffer.from(chunk));
    tunnel.buffered += chunk.length;
    if (!tunnel.paused && tunnel.buffered >= ports.bufferBytes) {
      tunnel.paused = true;
      tunnel.connection?.pause();
    }
    tunnel.wake?.();
  }

  function onEnd(tunnel: Tunnel): void {
    if (tunnel.closed) return;
    tunnel.eof = true;
    tunnel.wake?.();
  }

  function live(controller: string, id: string): Tunnel {
    const tunnel = tunnels.get(keyOf(controller, id));
    if (!tunnel || tunnel.closed) return fail('CLOSED', 'no such tunnel');
    if (!ports.allowed(controller, id)) {
      closeTunnel(tunnel, 'access-ended');
      return fail('UNAVAILABLE', 'access is no longer available to this device');
    }
    return tunnel;
  }

  async function settled(tunnel: Tunnel): Promise<Tunnel> {
    await tunnel.ready;
    if (tunnel.closed) fail('CLOSED', 'the tunnel closed');
    tunnel.lastUsed = ports.now();
    return tunnel;
  }

  async function open(controller: string, id: string, connect: TunnelConnect): Promise<void> {
    if (tunnels.has(keyOf(controller, id))) {
      await settled(live(controller, id));
      return;
    }
    if (countFor(controller) >= ports.maxPerController) fail('LIMIT', `at most ${ports.maxPerController} tunnels per device`);
    if (tunnels.size >= ports.maxTotal) fail('LIMIT', `at most ${ports.maxTotal} tunnels on this computer`);
    const tunnel: Tunnel = {
      key: keyOf(controller, id), controller, id, connection: null, ready: Promise.resolve(), chunks: [], buffered: 0, base: 0,
      eof: false, nextSeq: 0, writes: Promise.resolve(), paused: false, lastUsed: ports.now(), wake: null, closed: false,
    };
    tunnels.set(tunnel.key, tunnel);
    ensureSweep();
    tunnel.ready = (async () => {
      const connection = await connect({ data: (chunk) => onData(tunnel, chunk), end: () => onEnd(tunnel) });
      if (tunnel.closed) {
        connection.destroy();
        fail('CLOSED', 'the tunnel closed');
      }
      tunnel.connection = connection;
      if (tunnel.paused) connection.pause();
    })();
    try {
      await tunnel.ready;
    } catch (error) {
      closeTunnel(tunnel, 'open-failed');
      throw error;
    }
    ports.log.info(`${ports.label} opened for ${short(controller)}; ${tunnels.size} open`);
  }

  function acknowledge(tunnel: Tunnel, offset: number): void {
    let drop = offset - tunnel.base;
    while (drop > 0 && tunnel.chunks.length) {
      const head = tunnel.chunks[0]!;
      if (head.length <= drop) {
        tunnel.chunks.shift();
        drop -= head.length;
        tunnel.buffered -= head.length;
        tunnel.base += head.length;
      } else {
        tunnel.chunks[0] = head.subarray(drop);
        tunnel.buffered -= drop;
        tunnel.base += drop;
        drop = 0;
      }
    }
    if (tunnel.paused && tunnel.buffered <= ports.bufferBytes / 2) {
      tunnel.paused = false;
      tunnel.connection?.resume();
    }
  }

  function waitForData(tunnel: Tunnel): Promise<void> {
    tunnel.wake?.();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (tunnel.wake === done) tunnel.wake = null;
        resolve();
      };
      const timer = setTimeout(done, ports.readWaitMs);
      (timer as { unref?: () => void }).unref?.();
      tunnel.wake = done;
    });
  }

  function slice(tunnel: Tunnel, offset: number): { bytes: Buffer; eof: boolean } {
    let skip = offset - tunnel.base;
    const parts: Buffer[] = [];
    let taken = 0;
    for (const chunk of tunnel.chunks) {
      if (taken >= ports.maxChunkBytes) break;
      if (skip >= chunk.length) {
        skip -= chunk.length;
        continue;
      }
      const part = chunk.subarray(skip, skip + ports.maxChunkBytes - taken);
      skip = 0;
      parts.push(part);
      taken += part.length;
    }
    const drained = offset - tunnel.base + taken === tunnel.buffered;
    return { bytes: Buffer.concat(parts), eof: tunnel.eof && drained };
  }

  async function read(controller: string, id: string, offset: number): Promise<TunnelReadReply> {
    const tunnel = await settled(live(controller, id));
    if (offset < tunnel.base || offset > tunnel.base + tunnel.buffered) {
      closeTunnel(tunnel, 'bad-offset');
      return fail('INVALID', 'read offset out of range');
    }
    acknowledge(tunnel, offset);
    if (!tunnel.buffered && !tunnel.eof) await waitForData(tunnel);
    if (tunnel.closed) return fail('CLOSED', 'the tunnel closed');
    if (offset < tunnel.base) return { offset, data: '', eof: false };
    const { bytes, eof } = slice(tunnel, offset);
    if (ports.pace && bytes.length) {
      await ports.pace(controller, bytes.length);
      if (tunnel.closed) return fail('CLOSED', 'the tunnel closed');
    }
    return { offset, data: bytes.toString('base64'), eof };
  }

  async function write(controller: string, id: string, seq: number, data: string): Promise<{ seq: number }> {
    const tunnel = await settled(live(controller, id));
    if (seq < tunnel.nextSeq) return { seq };
    if (seq > tunnel.nextSeq) {
      closeTunnel(tunnel, 'bad-sequence');
      return fail('INVALID', 'writes arrived out of order');
    }
    tunnel.nextSeq += 1;
    const bytes = Buffer.from(data, 'base64');
    const run = tunnel.writes.then(async () => {
      if (ports.pace) await ports.pace(controller, bytes.length);
      if (tunnel.closed || !tunnel.connection) throw new Error('closed');
      return tunnel.connection.write(bytes);
    });
    tunnel.writes = run.catch(() => undefined);
    try {
      await run;
    } catch {
      closeTunnel(tunnel, 'write-failed');
      return fail('CLOSED', 'the connection closed');
    }
    return { seq };
  }

  return {
    open,
    read,
    write,
    close(controller: string, id: string): void {
      const tunnel = tunnels.get(keyOf(controller, id));
      if (tunnel) closeTunnel(tunnel, 'closed-by-controller');
    },
    closeWhere,
    revalidate,
    openCount(controller?: string): number {
      return controller === undefined ? tunnels.size : countFor(controller);
    },
  };
}
