import {
  SSH_TUNNEL_MAX_CHUNK_BYTES,
  SSH_TUNNEL_MAX_PER_CONTROLLER,
  SSH_TUNNEL_READ_WAIT_MS,
  parseSshTunnelRequest,
  type SshTunnelCloseReply,
  type SshTunnelErrorCode,
  type SshTunnelOpenReply,
  type SshTunnelReadReply,
  type SshTunnelWriteReply,
} from '@cindy/device-link';

export const SSH_TUNNEL_MAX_TOTAL = 16;
export const SSH_TUNNEL_BUFFER_BYTES = 1024 * 1024;
export const SSH_TUNNEL_IDLE_MS = 2 * 60_000;
const SWEEP_MS = 30_000;

export interface SshTunnelConnection {
  write(data: Uint8Array): Promise<void>;
  pause(): void;
  resume(): void;
  destroy(): void;
}

export interface SshTunnelConnectionEvents {
  data(chunk: Uint8Array): void;
  end(): void;
}

export type SshTunnelConnect = (port: number, events: SshTunnelConnectionEvents) => Promise<SshTunnelConnection>;

export interface SshTunnelAccess {
  tunnelPort(controller: string): Promise<number | null>;
  tunnelAllowed(controller: string): boolean;
  subscribe(listener: () => void): () => void;
}

export interface SshTunnelTargetPorts {
  access: SshTunnelAccess;
  connect: SshTunnelConnect;
  now?(): number;
  log: { info(message: string): void; warn(message: string): void };
}

export class SshTunnelError extends Error {
  constructor(readonly code: SshTunnelErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'SshTunnelError';
  }
}

interface Tunnel {
  key: string;
  controller: string;
  id: string;
  connection: SshTunnelConnection | null;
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

export type SshTunnelReply = SshTunnelOpenReply | SshTunnelWriteReply | SshTunnelReadReply | SshTunnelCloseReply;
export type SshTunnelTarget = ReturnType<typeof createSshTunnelTarget>;

export function createSshTunnelTarget(ports: SshTunnelTargetPorts) {
  const now = () => ports.now?.() ?? Date.now();
  const tunnels = new Map<string, Tunnel>();
  let sweepTimer: ReturnType<typeof setInterval> | null = null;

  const fail = (code: SshTunnelErrorCode, message: string): never => { throw new SshTunnelError(code, message); };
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
    ports.log.info(`ssh-tunnel closed for ${short(tunnel.controller)} (${reason}); ${tunnels.size} open`);
    if (!tunnels.size && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }

  function sweep(): void {
    const at = now();
    for (const tunnel of [...tunnels.values()]) {
      if (!ports.access.tunnelAllowed(tunnel.controller)) closeTunnel(tunnel, 'access-ended');
      else if (at - tunnel.lastUsed > SSH_TUNNEL_IDLE_MS) closeTunnel(tunnel, 'idle');
    }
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
    if (!tunnel.paused && tunnel.buffered >= SSH_TUNNEL_BUFFER_BYTES) {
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
    if (!tunnel || tunnel.closed) return fail('SSH_TUNNEL_CLOSED', 'no such tunnel');
    if (!ports.access.tunnelAllowed(controller)) {
      closeTunnel(tunnel, 'access-ended');
      return fail('SSH_TUNNEL_UNAVAILABLE', 'SSH access is no longer available to this device');
    }
    return tunnel;
  }

  async function settled(tunnel: Tunnel): Promise<Tunnel> {
    await tunnel.ready;
    if (tunnel.closed) fail('SSH_TUNNEL_CLOSED', 'the tunnel closed');
    tunnel.lastUsed = now();
    return tunnel;
  }

  async function open(controller: string, id: string): Promise<SshTunnelOpenReply> {
    if (tunnels.has(keyOf(controller, id))) {
      await settled(live(controller, id));
      return { tunnelId: id };
    }
    if (countFor(controller) >= SSH_TUNNEL_MAX_PER_CONTROLLER) fail('SSH_TUNNEL_LIMIT', `at most ${SSH_TUNNEL_MAX_PER_CONTROLLER} tunnels per device`);
    if (tunnels.size >= SSH_TUNNEL_MAX_TOTAL) fail('SSH_TUNNEL_LIMIT', `at most ${SSH_TUNNEL_MAX_TOTAL} tunnels on this computer`);
    const tunnel: Tunnel = {
      key: keyOf(controller, id), controller, id, connection: null, ready: Promise.resolve(), chunks: [], buffered: 0, base: 0,
      eof: false, nextSeq: 0, writes: Promise.resolve(), paused: false, lastUsed: now(), wake: null, closed: false,
    };
    tunnels.set(tunnel.key, tunnel);
    ensureSweep();
    tunnel.ready = (async () => {
      const port = await ports.access.tunnelPort(controller).catch(() => null);
      if (port === null) fail('SSH_TUNNEL_UNAVAILABLE', 'SSH access is not available to this device');
      if (tunnel.closed) fail('SSH_TUNNEL_CLOSED', 'the tunnel closed');
      let connection: SshTunnelConnection;
      try {
        connection = await ports.connect(port!, { data: (chunk) => onData(tunnel, chunk), end: () => onEnd(tunnel) });
      } catch {
        return fail('SSH_TUNNEL_UNAVAILABLE', 'the SSH server on this computer did not accept the connection');
      }
      if (tunnel.closed) {
        connection.destroy();
        fail('SSH_TUNNEL_CLOSED', 'the tunnel closed');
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
    ports.log.info(`ssh-tunnel opened for ${short(controller)}; ${tunnels.size} open`);
    return { tunnelId: id };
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
    if (tunnel.paused && tunnel.buffered <= SSH_TUNNEL_BUFFER_BYTES / 2) {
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
      const timer = setTimeout(done, SSH_TUNNEL_READ_WAIT_MS);
      (timer as { unref?: () => void }).unref?.();
      tunnel.wake = done;
    });
  }

  function slice(tunnel: Tunnel, offset: number): SshTunnelReadReply {
    let skip = offset - tunnel.base;
    const parts: Buffer[] = [];
    let taken = 0;
    for (const chunk of tunnel.chunks) {
      if (taken >= SSH_TUNNEL_MAX_CHUNK_BYTES) break;
      if (skip >= chunk.length) {
        skip -= chunk.length;
        continue;
      }
      const part = chunk.subarray(skip, skip + SSH_TUNNEL_MAX_CHUNK_BYTES - taken);
      skip = 0;
      parts.push(part);
      taken += part.length;
    }
    const drained = offset - tunnel.base + taken === tunnel.buffered;
    return { offset, data: Buffer.concat(parts).toString('base64'), eof: tunnel.eof && drained };
  }

  async function read(controller: string, id: string, offset: number): Promise<SshTunnelReadReply> {
    const tunnel = await settled(live(controller, id));
    if (offset < tunnel.base || offset > tunnel.base + tunnel.buffered) {
      closeTunnel(tunnel, 'bad-offset');
      return fail('SSH_TUNNEL_INVALID', 'read offset out of range');
    }
    acknowledge(tunnel, offset);
    if (!tunnel.buffered && !tunnel.eof) await waitForData(tunnel);
    if (tunnel.closed) return fail('SSH_TUNNEL_CLOSED', 'the tunnel closed');
    if (offset < tunnel.base) return { offset, data: '', eof: false };
    return slice(tunnel, offset);
  }

  async function write(controller: string, id: string, seq: number, data: string): Promise<SshTunnelWriteReply> {
    const tunnel = await settled(live(controller, id));
    if (seq < tunnel.nextSeq) return { seq };
    if (seq > tunnel.nextSeq) {
      closeTunnel(tunnel, 'bad-sequence');
      return fail('SSH_TUNNEL_INVALID', 'writes arrived out of order');
    }
    tunnel.nextSeq += 1;
    const bytes = Buffer.from(data, 'base64');
    const run = tunnel.writes.then(() => {
      if (tunnel.closed || !tunnel.connection) throw new Error('closed');
      return tunnel.connection.write(bytes);
    });
    tunnel.writes = run.catch(() => undefined);
    try {
      await run;
    } catch {
      closeTunnel(tunnel, 'write-failed');
      return fail('SSH_TUNNEL_CLOSED', 'the SSH connection closed');
    }
    return { seq };
  }

  function revalidate(): void {
    for (const tunnel of [...tunnels.values()]) {
      if (!ports.access.tunnelAllowed(tunnel.controller)) closeTunnel(tunnel, 'access-ended');
    }
  }

  const unsubscribe = ports.access.subscribe(revalidate);

  return {
    async handle(controller: string, raw: unknown): Promise<SshTunnelReply> {
      const request = parseSshTunnelRequest(raw) ?? fail('SSH_TUNNEL_INVALID', 'invalid request');
      switch (request.action) {
        case 'open': return open(controller, request.tunnelId);
        case 'read': return read(controller, request.tunnelId, request.offset);
        case 'write': return write(controller, request.tunnelId, request.seq, request.data);
        case 'close': {
          const tunnel = tunnels.get(keyOf(controller, request.tunnelId));
          if (tunnel) closeTunnel(tunnel, 'closed-by-controller');
          return { closed: true };
        }
      }
    },
    revalidate,
    controllerGone(controller: string): void {
      for (const tunnel of [...tunnels.values()]) if (tunnel.controller === controller) closeTunnel(tunnel, 'controller-gone');
    },
    closeAll(): void {
      for (const tunnel of [...tunnels.values()]) closeTunnel(tunnel, 'stopped');
    },
    openCount(controller?: string): number {
      return controller === undefined ? tunnels.size : countFor(controller);
    },
    dispose(): void {
      unsubscribe();
      for (const tunnel of [...tunnels.values()]) closeTunnel(tunnel, 'stopped');
    },
  };
}
