import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import net, { type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SSH_TUNNEL_MAX_CHUNK_BYTES, SSH_TUNNEL_MAX_PER_CONTROLLER, type SshTunnelRequest } from '@cindy/device-link';
import { createSshTunnelForwarders, type SshTunnelForwarders } from '../sshTunnelForwarder.js';
import { connectSshTunnelLoopback } from '../sshTunnelLoopback.js';
import { createSshTunnelTarget, type SshTunnelTarget } from '../sshTunnelTarget.js';

const DEVICE = 'cloud-host-0123456789abcdef';
const OTHER = 'studio-0011223344556677';
const CONTROLLER = 'laptop-fedcba9876543210';
const log = { info() {}, warn() {} };

interface Deferred { promise: Promise<void>; resolve(): void }
const deferred = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};

let servers: net.Server[];
let sockets: Set<net.Socket>;
let sshdPort: number | null;
let target: SshTunnelTarget;
let forwarders: SshTunnelForwarders;
let requests: SshTunnelRequest[];
let closed: Deferred;
let holdOpens: Deferred | null;
let holdOpenReply: { ready: Deferred; release: Deferred } | null;
let opensSeen: { count: number; target: number; reached: Deferred } | null;
let linkClosedListeners: Map<string, Set<() => void>>;
let emitLinkClosed: (deviceId: string) => void;

async function serve(onSocket: (socket: net.Socket) => void): Promise<number> {
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    onSocket(socket);
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function connect(port: number): Promise<net.Socket> {
  const client = net.connect(port, '127.0.0.1');
  sockets.add(client);
  client.on('error', () => undefined);
  client.on('close', () => sockets.delete(client));
  await once(client, 'connect');
  return client;
}

function collect(client: net.Socket, bytes: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let total = 0;
  return new Promise((resolve) => {
    client.on('data', (chunk: Buffer) => {
      parts.push(chunk);
      total += chunk.length;
      if (total >= bytes) resolve(Buffer.concat(parts));
    });
  });
}

beforeEach(() => {
  servers = [];
  sockets = new Set();
  sshdPort = null;
  requests = [];
  closed = deferred();
  holdOpens = null;
  holdOpenReply = null;
  opensSeen = null;
  linkClosedListeners = new Map();
  emitLinkClosed = (deviceId: string) => {
    for (const listener of [...(linkClosedListeners.get(deviceId) ?? [])]) listener();
  };
  target = createSshTunnelTarget({
    access: { tunnelPort: async () => sshdPort, tunnelAllowed: () => true, subscribe: () => () => undefined },
    connect: connectSshTunnelLoopback,
    log,
  });
  forwarders = createSshTunnelForwarders({
    invoke: async (deviceId, request) => {
      requests.push(request);
      if (request.action === 'open' && opensSeen && ++opensSeen.count === opensSeen.target) opensSeen.reached.resolve();
      if (request.action === 'open' && holdOpens) await holdOpens.promise;
      try {
        if (deviceId !== DEVICE) throw new Error('[SSH_TUNNEL_UNAVAILABLE] unknown device');
        const result = JSON.parse(JSON.stringify(await target.handle(CONTROLLER, request)));
        if (request.action === 'open' && holdOpenReply) {
          holdOpenReply.ready.resolve();
          await holdOpenReply.release.promise;
        }
        return { ok: true as const, result };
      } catch (error) {
        return { ok: false as const, error: { code: 'IPC_ERROR', message: error instanceof Error ? error.message : String(error) } };
      } finally {
        if (request.action === 'close') closed.resolve();
      }
    },
    onLinkClosed: (deviceId, listener) => {
      let bucket = linkClosedListeners.get(deviceId);
      if (!bucket) {
        bucket = new Set();
        linkClosedListeners.set(deviceId, bucket);
      }
      bucket.add(listener);
      return () => {
        bucket.delete(listener);
        if (bucket.size === 0) linkClosedListeners.delete(deviceId);
      };
    },
    log,
  });
});

afterEach(async () => {
  holdOpens?.resolve();
  holdOpenReply?.release.resolve();
  forwarders.retain(() => false);
  target.dispose();
  for (const socket of sockets) socket.destroy();
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
});

describe('SSH tunnel forwarder: a local port that reaches the device\'s sshd through device-link invokes', () => {
  it('carries 200 KiB both ways in order, in 32 KiB sequenced writes, and closes the tunnel when ssh disconnects', async () => {
    sshdPort = await serve((socket) => socket.pipe(socket));
    const port = await forwarders.ensure(DEVICE, null);
    expect(forwarders.port(DEVICE)).toBe(port);
    const client = await connect(port);
    const payload = randomBytes(200 * 1024);
    const echoed = collect(client, payload.length);
    client.write(payload);
    expect((await echoed).equals(payload)).toBe(true);
    const writes = requests.filter((request): request is Extract<SshTunnelRequest, { action: 'write' }> => request.action === 'write');
    expect(writes.map((request) => request.seq)).toEqual(writes.map((_, index) => index));
    expect(Math.max(...writes.map((request) => Buffer.from(request.data, 'base64').length))).toBeLessThanOrEqual(SSH_TUNNEL_MAX_CHUNK_BYTES);
    expect(requests.filter((request) => request.action === 'open')).toHaveLength(1);
    client.end();
    await closed.promise;
    expect(target.openCount()).toBe(0);
    expect(linkClosedListeners.size).toBe(0);
  });

  it('passes the sshd greeting and its end of stream to the local ssh client', async () => {
    sshdPort = await serve((socket) => socket.end('SSH-2.0-OpenSSH_9.6\r\n'));
    const client = await connect(await forwarders.ensure(DEVICE, null));
    const greeting = collect(client, 21);
    const ended = once(client, 'end');
    expect((await greeting).toString()).toBe('SSH-2.0-OpenSSH_9.6\r\n');
    await ended;
  });

  it('drops the local connection when the device refuses the tunnel', async () => {
    const client = await connect(await forwarders.ensure(DEVICE, null));
    await once(client, 'close');
    expect(requests.map((request) => request.action)).toEqual(['open']);
    const other = await connect(await forwarders.ensure(OTHER, null));
    await once(other, 'close');
  });

  it('takes the port it had before when it is free, and a new one when another program holds it', async () => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const free = (probe.address() as AddressInfo).port;
    await new Promise((resolve) => probe.close(resolve));
    expect(await forwarders.ensure(DEVICE, free)).toBe(free);
    const moved = await forwarders.ensure(OTHER, free);
    expect(moved).not.toBe(free);
    expect(await forwarders.ensure(DEVICE, null)).toBe(free);
    forwarders.retain((deviceId) => deviceId === OTHER);
    expect(forwarders.port(DEVICE)).toBeNull();
    expect(forwarders.port(OTHER)).toBe(moved);
    const refused = net.connect(free, '127.0.0.1');
    const [error] = await once(refused, 'error') as [NodeJS.ErrnoException];
    expect(error.code).toBe('ECONNREFUSED');
  });

  it('accepts at most four connections per device and ends them all when the forwarder stops', async () => {
    sshdPort = await serve((socket) => socket.pipe(socket));
    holdOpens = deferred();
    opensSeen = { count: 0, target: SSH_TUNNEL_MAX_PER_CONTROLLER, reached: deferred() };
    const port = await forwarders.ensure(DEVICE, null);
    const held = await Promise.all(Array.from({ length: SSH_TUNNEL_MAX_PER_CONTROLLER }, () => connect(port)));
    await opensSeen.reached.promise;
    const extra = await connect(port);
    await once(extra, 'close');
    expect(requests.filter((request) => request.action === 'open')).toHaveLength(SSH_TUNNEL_MAX_PER_CONTROLLER);
    const ends = held.map((client) => once(client, 'close'));
    forwarders.retain(() => false);
    await Promise.all(ends);
    holdOpens.resolve();
  });

  it('drops active tunnels on link close without invoking close, read or write, while keeping the listener bound for later ssh sessions', async () => {
    sshdPort = await serve((socket) => socket.pipe(socket));
    const port = await forwarders.ensure(DEVICE, null);
    const client = await connect(port);
    const probe = Buffer.from('hello');
    const echoed = collect(client, probe.length);
    client.write(probe);
    expect((await echoed).equals(probe)).toBe(true);

    emitLinkClosed(OTHER);
    expect(linkClosedListeners.get(DEVICE)?.size).toBe(1);

    const beforeCloseCount = requests.length;
    const clientClosed = new Promise<void>((resolve) => client.once('close', () => resolve()));
    emitLinkClosed(DEVICE);
    target.controllerGone(CONTROLLER);
    client.write('after-close');
    await clientClosed;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(requests.slice(beforeCloseCount)).toEqual([]);
    expect(linkClosedListeners.size).toBe(0);
    expect(forwarders.port(DEVICE)).toBe(port);

    const next = await connect(port);
    const nextEcho = collect(next, probe.length);
    next.write(probe);
    expect((await nextEcho).equals(probe)).toBe(true);
    next.end();
    await closed.promise;
    expect(target.openCount()).toBe(0);
  });

  it('aborts an in-flight tunnel open on link close without issuing remote close or data invokes', async () => {
    sshdPort = await serve((socket) => socket.pipe(socket));
    holdOpenReply = { ready: deferred(), release: deferred() };
    const port = await forwarders.ensure(DEVICE, null);
    const client = await connect(port);
    await holdOpenReply.ready.promise;

    const clientClosed = once(client, 'close');
    emitLinkClosed(DEVICE);
    await clientClosed;
    holdOpenReply.release.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(requests.map((request) => request.action)).toEqual(['open']);
    expect(linkClosedListeners.size).toBe(0);
  });
});
