import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { Duplex, PassThrough } from 'node:stream';
import net from 'node:net';

import { RemoteHost, DEFAULT_REMOTE_FORWARD_PORT_BASE } from '../RemoteHost.js';
import type { HostConfig } from '../types.js';

const HOST_CONFIG: HostConfig = {
  id: 'test-host',
  hostname: '10.0.0.1',
  port: 22,
  user: 'deploy',
  authMethod: 'agent',
  source: 'manual',
  managedByCindy: false,
};

const noopLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

interface ForwardInCall { addr: string; port: number }

type ForwardInCallback = (err: Error | undefined, port: number) => void;

class FakeClient extends EventEmitter {
  forwardInCalls: ForwardInCall[] = [];
  unforwardInCalls: ForwardInCall[] = [];
  constructor(private readonly allowPort: (port: number) => boolean = () => true) {
    super();
  }
  forwardIn(addr: string, port: number, cb: ForwardInCallback): void {
    this.forwardInCalls.push({ addr, port });
    queueMicrotask(() => {
      if (this.allowPort(port)) cb(undefined, port);
      else cb(new Error('Unable to bind'), 0);
    });
  }
  unforwardIn(addr: string, port: number, cb: () => void): void {
    this.unforwardInCalls.push({ addr, port });
    queueMicrotask(() => cb());
  }
}

class ManualForwardClient extends EventEmitter {
  pending = new Map<number, ForwardInCallback>();
  unforwardInCalls: ForwardInCall[] = [];
  forwardIn(_addr: string, port: number, cb: ForwardInCallback): void {
    this.pending.set(port, cb);
  }
  unforwardIn(addr: string, port: number, cb: () => void): void {
    this.unforwardInCalls.push({ addr, port });
    queueMicrotask(() => cb());
  }
  succeed(port: number): void {
    const cb = this.pending.get(port);
    this.pending.delete(port);
    cb?.(undefined, port);
  }
}

interface FakeChannelBundle {
  channel: Duplex & { close: () => void };
  fromRemote: PassThrough;
  toRemote: PassThrough;
  closed: () => boolean;
}

function makeFakeChannel(): FakeChannelBundle {
  const fromRemote = new PassThrough();
  const toRemote = new PassThrough();
  let closed = false;
  const channel = new Duplex({
    read() {},
    write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void) {
      if (toRemote.write(chunk)) cb();
      else toRemote.once('drain', () => cb());
    },
  }) as Duplex & { close: () => void };
  fromRemote.on('data', (chunk: Buffer) => channel.push(chunk));
  fromRemote.on('end', () => channel.push(null));
  channel.close = () => {
    if (closed) return;
    closed = true;
    channel.destroy();
  };
  return { channel, fromRemote, toRemote, closed: () => closed };
}

interface FakeSshClient extends EventEmitter {
  forwardIn(addr: string, port: number, cb: ForwardInCallback): void;
  unforwardIn(addr: string, port: number, cb: () => void): void;
}

function makeReadyHost(client: FakeSshClient): RemoteHost {
  const host = new RemoteHost(HOST_CONFIG, { logger: noopLogger });
  (host as unknown as { status: string }).status = 'ready';
  (host as unknown as { client: unknown }).client = client;
  return host;
}

async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 10));
}

async function startEchoServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = net.createServer((sock) => sock.pipe(sock));
  const sockets = new Set<net.Socket>();
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    close: () => new Promise<void>((resolve) => {
      for (const sock of sockets) sock.destroy();
      server.close(() => resolve());
    }),
  };
}

describe('RemoteHost remote forwarding', () => {
  it('arms forwardIn on the preferred port and lists it as armed', async () => {
    const client = new FakeClient();
    const host = makeReadyHost(client);
    const fwd = await host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 });

    expect(fwd.remotePort).toBe(DEFAULT_REMOTE_FORWARD_PORT_BASE);
    expect(client.forwardInCalls).toEqual([
      { addr: '127.0.0.1', port: DEFAULT_REMOTE_FORWARD_PORT_BASE },
    ]);
    expect(host.listRemoteForwards()).toEqual([
      {
        localHost: '127.0.0.1',
        localPort: 7890,
        remotePort: DEFAULT_REMOTE_FORWARD_PORT_BASE,
        armed: true,
      },
    ]);
  });

  it('falls back to the next candidate port when the preferred one is taken', async () => {
    const client = new FakeClient((port) => port !== DEFAULT_REMOTE_FORWARD_PORT_BASE);
    const host = makeReadyHost(client);
    const fwd = await host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 });

    expect(fwd.remotePort).toBe(DEFAULT_REMOTE_FORWARD_PORT_BASE + 1);
    expect(client.forwardInCalls.map((c) => c.port)).toEqual([
      DEFAULT_REMOTE_FORWARD_PORT_BASE,
      DEFAULT_REMOTE_FORWARD_PORT_BASE + 1,
    ]);
  });

  it('throws an actionable error when every candidate port fails', async () => {
    const client = new FakeClient(() => false);
    const host = makeReadyHost(client);
    await expect(
      host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 }),
    ).rejects.toThrow(/AllowTcpForwarding/);
  });

  it('rejects invalid local targets before touching ssh', async () => {
    const host = makeReadyHost(new FakeClient());
    await expect(
      host.ensureRemoteForward({ localHost: 'bad host', localPort: 7890 }),
    ).rejects.toThrow(/localHost/);
    await expect(
      host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 0 }),
    ).rejects.toThrow(/localPort/);
    await expect(
      host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890, preferredRemotePort: 0 }),
    ).rejects.toThrow(/preferredRemotePort/);
    await expect(
      host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890, preferredRemotePort: 70000 }),
    ).rejects.toThrow(/preferredRemotePort/);
    await expect(
      host.ensureRemoteForward({ localHost: `12'7.0.0.1`, localPort: 7890 }),
    ).rejects.toThrow(/localHost/);
    await expect(
      host.ensureRemoteForward({ localHost: '12"7.0.0.1', localPort: 7890 }),
    ).rejects.toThrow(/localHost/);
  });

  it('is idempotent for the same local target (no duplicate forwardIn)', async () => {
    const client = new FakeClient();
    const host = makeReadyHost(client);
    const a = await host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 });
    const b = await host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 });
    expect(a.remotePort).toBe(b.remotePort);
    expect(client.forwardInCalls).toHaveLength(1);
  });

  it('pipes a forwarded connection to the local target and back', async () => {
    const echo = await startEchoServer();
    try {
      const client = new FakeClient();
      const host = makeReadyHost(client);
      const fwd = await host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: echo.port });

      const fake = makeFakeChannel();
      client.emit(
        'tcp connection',
        { srcIP: '127.0.0.1', srcPort: 55000, destIP: '127.0.0.1', destPort: fwd.remotePort },
        () => fake.channel,
        () => { throw new Error('unexpected reject'); },
      );
      fake.fromRemote.write('ping-through-tunnel');

      let echoed = '';
      await vi.waitFor(() => {
        const chunk = fake.toRemote.read();
        if (chunk) echoed += chunk.toString();
        expect(echoed).toBe('ping-through-tunnel');
      });
      fake.channel.close();
    } finally {
      await echo.close();
    }
  });

  it('closes the channel (no crash) when the local target is unreachable', async () => {
    const probe = await startEchoServer();
    const deadPort = probe.port;
    await probe.close();

    const client = new FakeClient();
    const host = makeReadyHost(client);
    const fwd = await host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: deadPort });

    const fake = makeFakeChannel();
    client.emit(
      'tcp connection',
      { srcIP: '127.0.0.1', srcPort: 55001, destIP: '127.0.0.1', destPort: fwd.remotePort },
      () => fake.channel,
      () => { throw new Error('unexpected reject'); },
    );
    await flush();
    expect(fake.closed()).toBe(true);
  });

  it('rejects connections to unknown destPorts', async () => {
    const client = new FakeClient();
    const host = makeReadyHost(client);
    await host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 });

    let rejected = false;
    client.emit(
      'tcp connection',
      { srcIP: '127.0.0.1', srcPort: 55002, destIP: '127.0.0.1', destPort: 1 },
      () => { throw new Error('unexpected accept'); },
      () => { rejected = true; },
    );
    expect(rejected).toBe(true);
  });

  it('rejects forwarded connections from non-loopback sources (fail-closed, PR #715 copilot)', async () => {
    const client = new FakeClient();
    const host = makeReadyHost(client);
    const fwd = await host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 });

    let rejected = false;
    client.emit(
      'tcp connection',
      { srcIP: '192.168.1.50', srcPort: 55003, destIP: '192.168.1.10', destPort: fwd.remotePort },
      () => { throw new Error('unexpected accept'); },
      () => { rejected = true; },
    );
    expect(rejected).toBe(true);
  });

  it('close() unforwards on the live client and drops the record', async () => {
    const client = new FakeClient();
    const host = makeReadyHost(client);
    const fwd = await host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 });
    await fwd.close();

    expect(client.unforwardInCalls).toEqual([
      { addr: '127.0.0.1', port: DEFAULT_REMOTE_FORWARD_PORT_BASE },
    ]);
    expect(host.listRemoteForwards()).toEqual([]);
  });

  it('keeps a shared forward alive until the last handle closes (refcount)', async () => {
    const client = new FakeClient();
    const host = makeReadyHost(client);
    const a = await host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 });
    const b = await host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 });

    await a.close();
    expect(client.unforwardInCalls).toEqual([]);
    expect(host.listRemoteForwards()).toHaveLength(1);

    await b.close();
    expect(client.unforwardInCalls).toEqual([
      { addr: '127.0.0.1', port: DEFAULT_REMOTE_FORWARD_PORT_BASE },
    ]);
    expect(host.listRemoteForwards()).toEqual([]);

    await b.close();
    expect(client.unforwardInCalls).toHaveLength(1);
  });

  it('a stale handle closing after a forced close leaves the re-registered forward alone', async () => {
    const client = new FakeClient();
    const host = makeReadyHost(client);
    const stale = await host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 });
    await host.closeRemoteForward('127.0.0.1', 7890);
    expect(client.unforwardInCalls).toEqual([
      { addr: '127.0.0.1', port: DEFAULT_REMOTE_FORWARD_PORT_BASE },
    ]);
    expect(host.listRemoteForwards()).toEqual([]);

    const fresh = await host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 });
    expect(host.listRemoteForwards()).toEqual([
      { localHost: '127.0.0.1', localPort: 7890, remotePort: DEFAULT_REMOTE_FORWARD_PORT_BASE, armed: true },
    ]);

    await stale.close();
    expect(host.listRemoteForwards()).toEqual([
      { localHost: '127.0.0.1', localPort: 7890, remotePort: DEFAULT_REMOTE_FORWARD_PORT_BASE, armed: true },
    ]);
    expect(client.unforwardInCalls).toHaveLength(1);

    await fresh.close();
    expect(client.unforwardInCalls).toHaveLength(2);
    expect(host.listRemoteForwards()).toEqual([]);
  });

  it('re-arms on reconnect and reports a changed port via onRearmed', async () => {
    const client1 = new FakeClient();
    const host = makeReadyHost(client1);
    let rearmed: number | null = null;
    const fwd = await host.ensureRemoteForward({
      localHost: '127.0.0.1',
      localPort: 7890,
      onRearmed: (port) => { rearmed = port; },
    });
    expect(fwd.remotePort).toBe(DEFAULT_REMOTE_FORWARD_PORT_BASE);

    (host as unknown as { markForwardsDisarmed(): void }).markForwardsDisarmed();
    const client2 = new FakeClient((port) => port !== DEFAULT_REMOTE_FORWARD_PORT_BASE);
    (host as unknown as { client: unknown }).client = client2;
    await (host as unknown as { rearmForwards(): Promise<void> }).rearmForwards();

    expect(fwd.remotePort).toBe(DEFAULT_REMOTE_FORWARD_PORT_BASE + 1);
    expect(rearmed).toBe(DEFAULT_REMOTE_FORWARD_PORT_BASE + 1);
    expect(host.listRemoteForwards()[0]?.armed).toBe(true);
  });

  it('re-arm prefers the last bound port (no churn / no onRearmed when it is still free)', async () => {
    const client1 = new FakeClient((port) => port !== DEFAULT_REMOTE_FORWARD_PORT_BASE);
    const host = makeReadyHost(client1);
    let rearmed: number | null = null;
    const fwd = await host.ensureRemoteForward({
      localHost: '127.0.0.1',
      localPort: 7890,
      onRearmed: (port) => { rearmed = port; },
    });
    expect(fwd.remotePort).toBe(DEFAULT_REMOTE_FORWARD_PORT_BASE + 1);

    (host as unknown as { markForwardsDisarmed(): void }).markForwardsDisarmed();
    const client2 = new FakeClient(() => true);
    (host as unknown as { client: unknown }).client = client2;
    await (host as unknown as { rearmForwards(): Promise<void> }).rearmForwards();

    expect(fwd.remotePort).toBe(DEFAULT_REMOTE_FORWARD_PORT_BASE + 1);
    expect(rearmed).toBeNull();
    expect(client2.forwardInCalls.map((c) => c.port)).toEqual([DEFAULT_REMOTE_FORWARD_PORT_BASE + 1]);
  });

  it('unbinds a late forwardIn success that races the 10s watchdog', async () => {
    vi.useFakeTimers();
    try {
      const client = new ManualForwardClient();
      const host = makeReadyHost(client);
      const pending = host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 });
      await vi.advanceTimersByTimeAsync(10_100);
      expect(client.pending.has(DEFAULT_REMOTE_FORWARD_PORT_BASE + 1)).toBe(true);
      client.succeed(DEFAULT_REMOTE_FORWARD_PORT_BASE);
      expect(client.unforwardInCalls).toContainEqual({
        addr: '127.0.0.1',
        port: DEFAULT_REMOTE_FORWARD_PORT_BASE,
      });
      client.succeed(DEFAULT_REMOTE_FORWARD_PORT_BASE + 1);
      const fwd = await pending;
      expect(fwd.remotePort).toBe(DEFAULT_REMOTE_FORWARD_PORT_BASE + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('unbinds the just-bound port when close() races an in-flight arm', async () => {
    const client = new ManualForwardClient();
    const host = makeReadyHost(client);
    const pending = host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 });
    pending.catch(() => { });
    await host.closeAllRemoteForwards();
    expect(host.listRemoteForwards()).toEqual([]);
    client.succeed(DEFAULT_REMOTE_FORWARD_PORT_BASE);
    await expect(pending).rejects.toThrow(/closed while arming/);
    await flush();
    expect(client.unforwardInCalls).toContainEqual({
      addr: '127.0.0.1',
      port: DEFAULT_REMOTE_FORWARD_PORT_BASE,
    });
  });

  it('re-arms on the current connection when forwardIn resolves on a stale one (review P1)', async () => {
    const client1 = new ManualForwardClient();
    const client2 = new ManualForwardClient();
    const host = makeReadyHost(client1);
    const pending = host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 });
    (host as unknown as { markForwardsDisarmed(): void }).markForwardsDisarmed();
    (host as unknown as { client: unknown }).client = client2;
    client1.succeed(DEFAULT_REMOTE_FORWARD_PORT_BASE);
    await flush();
    expect(client1.unforwardInCalls).toContainEqual({
      addr: '127.0.0.1',
      port: DEFAULT_REMOTE_FORWARD_PORT_BASE,
    });
    expect(client2.pending.has(DEFAULT_REMOTE_FORWARD_PORT_BASE)).toBe(true);
    client2.succeed(DEFAULT_REMOTE_FORWARD_PORT_BASE);
    const fwd = await pending;
    expect(fwd.remotePort).toBe(DEFAULT_REMOTE_FORWARD_PORT_BASE);
    expect(host.listRemoteForwards()[0]?.armed).toBe(true);
  });

  it('clears the forward listener client on disconnect; a new client re-attaches (review R3)', async () => {
    const client1 = new FakeClient();
    const host = makeReadyHost(client1);
    await host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 });
    expect(client1.listenerCount('tcp connection')).toBe(1);

    (host as unknown as { markForwardsDisarmed(): void }).markForwardsDisarmed();
    expect((host as unknown as { forwardListenerClient: unknown }).forwardListenerClient).toBeNull();

    const client2 = new FakeClient();
    (host as unknown as { client: unknown }).client = client2;
    await (host as unknown as { rearmForwards(): Promise<void> }).rearmForwards();
    expect(client2.listenerCount('tcp connection')).toBe(1);
    expect((host as unknown as { forwardListenerClient: unknown }).forwardListenerClient).toBe(client2);
  });

  it('keeps the wish when re-arm fails, without throwing (logged only)', async () => {
    const client1 = new FakeClient();
    const host = makeReadyHost(client1);
    await host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 });

    (host as unknown as { markForwardsDisarmed(): void }).markForwardsDisarmed();
    const client2 = new FakeClient(() => false);
    (host as unknown as { client: unknown }).client = client2;
    await (host as unknown as { rearmForwards(): Promise<void> }).rearmForwards();

    const listed = host.listRemoteForwards();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.armed).toBe(false);
  });

  it('defers arming until connect when the host is not ready', async () => {
    const client = new FakeClient();
    const host = new RemoteHost(HOST_CONFIG, { logger: noopLogger });
    const fwdPromise = host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890 });
    await expect(fwdPromise).resolves.toBeDefined();
    expect(client.forwardInCalls).toHaveLength(0);

    (host as unknown as { status: string }).status = 'ready';
    (host as unknown as { client: unknown }).client = client;
    await (host as unknown as { rearmForwards(): Promise<void> }).rearmForwards();
    expect(client.forwardInCalls).toHaveLength(1);
  });
});

describe('RemoteHost remote forwarding — exactRemotePort (固定端口)', () => {
  it('binds only the fixed port and succeeds when it is free', async () => {
    const client = new FakeClient();
    const host = makeReadyHost(client);
    const fwd = await host.ensureRemoteForward({
      localHost: '127.0.0.1',
      localPort: 7890,
      preferredRemotePort: 45000,
      exactRemotePort: true,
    });
    expect(fwd.remotePort).toBe(45000);
    expect(client.forwardInCalls).toEqual([{ addr: '127.0.0.1', port: 45000 }]);
  });

  it('fails without falling back to other candidates when the fixed port is busy', async () => {
    const client = new FakeClient((port) => port !== 45000);
    const host = makeReadyHost(client);
    await expect(
      host.ensureRemoteForward({
        localHost: '127.0.0.1',
        localPort: 7890,
        preferredRemotePort: 45000,
        exactRemotePort: true,
      }),
    ).rejects.toThrow(/remote port forwarding failed/);
    expect(client.forwardInCalls).toEqual([{ addr: '127.0.0.1', port: 45000 }]);
  });

  it('rejects exactRemotePort without preferredRemotePort at the entrance', async () => {
    const client = new FakeClient();
    const host = makeReadyHost(client);
    await expect(
      host.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7890, exactRemotePort: true }),
    ).rejects.toThrow(/exactRemotePort requires preferredRemotePort/);
    expect(client.forwardInCalls).toHaveLength(0);
  });

  it('exact mode seeds the fixed port even when the record previously drifted (PR #992 copilot)', async () => {
    const client = new FakeClient((port) => port !== 45000 && port !== 45001);
    const host = makeReadyHost(client);
    const fwd = await host.ensureRemoteForward({
      localHost: '127.0.0.1',
      localPort: 7890,
      preferredRemotePort: 45000,
    });
    expect(fwd.remotePort).toBe(45002);
    expect(client.forwardInCalls).toEqual([
      { addr: '127.0.0.1', port: 45000 },
      { addr: '127.0.0.1', port: 45001 },
      { addr: '127.0.0.1', port: 45002 },
    ]);
    await host.closeRemoteForward('127.0.0.1', 7890);
    const client2 = new FakeClient((port) => port === 45000);
    (host as unknown as { client: unknown }).client = client2;
    const exact = await host.ensureRemoteForward({
      localHost: '127.0.0.1',
      localPort: 7890,
      preferredRemotePort: 45000,
      exactRemotePort: true,
    });
    expect(exact.remotePort).toBe(45000);
    expect(client2.forwardInCalls).toEqual([{ addr: '127.0.0.1', port: 45000 }]);
  });
});
