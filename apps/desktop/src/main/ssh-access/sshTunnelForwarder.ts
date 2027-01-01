import { randomBytes } from 'node:crypto';
import net from 'node:net';
import {
  SSH_TUNNEL_MAX_CHUNK_BYTES,
  SSH_TUNNEL_MAX_PER_CONTROLLER,
  parseSshTunnelOpenReply,
  parseSshTunnelReadReply,
  parseSshTunnelWriteReply,
  type SshTunnelRequest,
} from '@cindy/device-link';
import { SSH_DEVICE_TUNNEL_HOSTNAME } from './sshDeviceAccessRecord.js';

export const SSH_TUNNEL_UPSTREAM_PAUSE_BYTES = 256 * 1024;
const PORT_PROBE_TIMEOUT_MS = 1_000;

type InvokeResult = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

export interface SshTunnelForwarderPorts {
  invoke(deviceId: string, request: SshTunnelRequest): Promise<InvokeResult>;
  onLinkClosed?(deviceId: string, listener: () => void): () => void;
  log: { info(message: string): void; warn(message: string): void };
}

export interface SshTunnelForwarders {
  ensure(deviceId: string, preferredPort: number | null): Promise<number>;
  port(deviceId: string): number | null;
  retain(keep: (deviceId: string, port: number) => boolean): void;
}

interface Forwarder {
  deviceId: string;
  server: net.Server;
  port: number;
  connections: Set<() => void>;
  closed: boolean;
}

export function createSshTunnelForwarders(ports: SshTunnelForwarderPorts): SshTunnelForwarders {
  const forwarders = new Map<string, Forwarder>();
  const starting = new Map<string, Promise<number>>();
  const short = (deviceId: string) => deviceId.slice(0, 8);

  async function call(deviceId: string, request: SshTunnelRequest): Promise<unknown> {
    const reply = await ports.invoke(deviceId, request);
    if (!reply.ok) throw new Error(reply.error.message);
    return reply.result;
  }

  function pipe(deviceId: string, socket: net.Socket): { stop(): void; done: Promise<void> } {
    const tunnelId = randomBytes(18).toString('base64url');
    const upstream: Buffer[] = [];
    let upstreamBytes = 0;
    let upstreamPaused = false;
    let localEnded = false;
    let writing = false;
    let opened = false;
    let closed = false;
    let linkClosed = false;
    let offLinkClosed: (() => void) | undefined;
    let seq = 0;
    let offset = 0;
    let settle!: () => void;
    const done = new Promise<void>((resolve) => { settle = resolve; });

    const finish = () => {
      if (closed) return;
      closed = true;
      offLinkClosed?.();
      offLinkClosed = undefined;
      socket.destroy();
      if (opened && !linkClosed) void ports.invoke(deviceId, { action: 'close', tunnelId }).catch(() => undefined);
      settle();
    };

    const take = (limit: number): Buffer => {
      const parts: Buffer[] = [];
      let size = 0;
      while (upstream.length && size < limit) {
        const head = upstream[0]!;
        const part = head.subarray(0, limit - size);
        if (part.length === head.length) upstream.shift();
        else upstream[0] = head.subarray(part.length);
        parts.push(part);
        size += part.length;
      }
      upstreamBytes -= size;
      return Buffer.concat(parts);
    };

    const drained = () => new Promise<void>((resolve) => {
      const go = () => {
        socket.off('drain', go);
        socket.off('close', go);
        resolve();
      };
      socket.once('drain', go);
      socket.once('close', go);
    });

    async function pump(): Promise<void> {
      if (writing || closed || !opened) return;
      writing = true;
      try {
        while (!closed && upstreamBytes > 0) {
          const chunk = take(SSH_TUNNEL_MAX_CHUNK_BYTES);
          const reply = await call(deviceId, { action: 'write', tunnelId, seq, data: chunk.toString('base64') });
          if (!parseSshTunnelWriteReply(reply, seq)) throw new Error('unexpected write reply');
          seq += 1;
          if (upstreamPaused && upstreamBytes < SSH_TUNNEL_UPSTREAM_PAUSE_BYTES / 2) {
            upstreamPaused = false;
            socket.resume();
          }
        }
        if (localEnded) finish();
      } catch {
        finish();
      } finally {
        writing = false;
      }
    }

    async function readLoop(): Promise<void> {
      try {
        while (!closed) {
          const reply = parseSshTunnelReadReply(await call(deviceId, { action: 'read', tunnelId, offset }), offset);
          if (!reply) throw new Error('unexpected read reply');
          if (closed) return;
          const bytes = Buffer.from(reply.data, 'base64');
          offset += bytes.length;
          if (bytes.length && !socket.write(bytes)) await drained();
          if (reply.eof) {
            socket.end();
            return;
          }
        }
      } catch {
        finish();
      }
    }

    socket.setNoDelay(true);
    socket.on('data', (chunk: Buffer) => {
      upstream.push(chunk);
      upstreamBytes += chunk.length;
      if (!upstreamPaused && upstreamBytes >= SSH_TUNNEL_UPSTREAM_PAUSE_BYTES) {
        upstreamPaused = true;
        socket.pause();
      }
      void pump();
    });
    socket.on('end', () => {
      localEnded = true;
      void pump();
    });
    socket.on('error', finish);
    socket.on('close', finish);
    const unsubscribeLinkClosed = ports.onLinkClosed?.(deviceId, () => {
      linkClosed = true;
      finish();
    });
    if (closed) unsubscribeLinkClosed?.();
    else offLinkClosed = unsubscribeLinkClosed;

    void (async () => {
      if (closed) return;
      try {
        if (!parseSshTunnelOpenReply(await call(deviceId, { action: 'open', tunnelId }), tunnelId)) throw new Error('unexpected open reply');
      } catch (error) {
        if (!closed) ports.log.warn(`ssh-tunnel to ${short(deviceId)} could not open: ${error instanceof Error ? error.message : String(error)}`);
        finish();
        return;
      }
      opened = true;
      if (closed) {
        if (!linkClosed) void ports.invoke(deviceId, { action: 'close', tunnelId }).catch(() => undefined);
        return;
      }
      socket.resume();
      void readLoop();
      void pump();
    })();

    return { stop: finish, done };
  }

  function bind(deviceId: string, port: number): Promise<Forwarder> {
    return new Promise((resolve, reject) => {
      const forwarder: Forwarder = { deviceId, server: net.createServer({ pauseOnConnect: true, allowHalfOpen: true }), port: 0, connections: new Set(), closed: false };
      const { server } = forwarder;
      server.on('connection', (socket: net.Socket) => {
        if (forwarder.closed || forwarder.connections.size >= SSH_TUNNEL_MAX_PER_CONTROLLER) {
          socket.destroy();
          return;
        }
        const connection = pipe(deviceId, socket);
        forwarder.connections.add(connection.stop);
        void connection.done.then(() => forwarder.connections.delete(connection.stop));
      });
      server.once('error', reject);
      server.listen({ host: SSH_DEVICE_TUNNEL_HOSTNAME, port, exclusive: true }, () => {
        server.off('error', reject);
        server.on('error', (error) => ports.log.warn(`ssh-tunnel forwarder for ${short(deviceId)} failed: ${error.message}`));
        forwarder.port = (server.address() as net.AddressInfo).port;
        resolve(forwarder);
      });
    });
  }

  function loopbackPortAnswers(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = net.connect({ host: SSH_DEVICE_TUNNEL_HOSTNAME, port });
      const done = (answered: boolean) => {
        clearTimeout(timer);
        socket.destroy();
        resolve(answered);
      };
      const timer = setTimeout(() => done(true), PORT_PROBE_TIMEOUT_MS);
      timer.unref?.();
      socket.once('connect', () => done(true));
      socket.once('error', (error: NodeJS.ErrnoException) => done(error.code !== 'ECONNREFUSED'));
    });
  }

  async function start(deviceId: string, preferredPort: number | null): Promise<number> {
    const port = preferredPort !== null && !(await loopbackPortAnswers(preferredPort)) ? preferredPort : 0;
    let forwarder: Forwarder;
    try {
      forwarder = await bind(deviceId, port);
    } catch (error) {
      if (port === 0) throw error;
      forwarder = await bind(deviceId, 0);
    }
    forwarders.set(deviceId, forwarder);
    ports.log.info(`ssh-tunnel forwarder for ${short(deviceId)} listens on ${SSH_DEVICE_TUNNEL_HOSTNAME}:${forwarder.port}`);
    return forwarder.port;
  }

  function stop(forwarder: Forwarder): void {
    if (forwarder.closed) return;
    forwarder.closed = true;
    if (forwarders.get(forwarder.deviceId) === forwarder) forwarders.delete(forwarder.deviceId);
    forwarder.server.close();
    for (const end of [...forwarder.connections]) end();
    ports.log.info(`ssh-tunnel forwarder for ${short(forwarder.deviceId)} stopped`);
  }

  return {
    ensure(deviceId: string, preferredPort: number | null): Promise<number> {
      const existing = forwarders.get(deviceId);
      if (existing) return Promise.resolve(existing.port);
      const pending = starting.get(deviceId);
      if (pending) return pending;
      const run = start(deviceId, preferredPort).finally(() => starting.delete(deviceId));
      starting.set(deviceId, run);
      return run;
    },
    port(deviceId: string): number | null {
      return forwarders.get(deviceId)?.port ?? null;
    },
    retain(keep: (deviceId: string, port: number) => boolean): void {
      for (const forwarder of [...forwarders.values()]) if (!keep(forwarder.deviceId, forwarder.port)) stop(forwarder);
    },
  };
}
