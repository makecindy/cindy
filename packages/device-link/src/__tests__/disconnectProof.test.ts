import { once } from 'node:events';
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkClient, type DeviceLinkClientOptions } from '../client.js';
import { RoutedDeviceLinkClient } from '../routedClient.js';
import { createDirectRuntimeBridge, createDirectRuntimeHost, type DirectRuntimeCommand } from '../directRuntimeBridge.js';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function loopback() {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const sockets = new Set<WebSocket>();
  cleanups.push(async () => {
    for (const socket of [...sockets, ...server.clients]) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port;
  function endpoint(opts: { bare?: boolean; waitFactory?: Promise<void>; receipt?: Promise<void> } = {}) {
    const created = gate(), opened = gate(), closed = gate(), closing = gate();
    const resumeClose = gate();
    cleanups.push(resumeClose.resolve);
    const options: DeviceLinkClientOptions = {
      getToken: async () => 'fixture', getWsUrl: () => url,
      getHello: () => ({ deviceName: 'fixture', platform: 'darwin', appVersion: 'test', busy: false, remoteControlEnabled: false }),
      createWebSocket: async () => {
        const socket = new WebSocket(url);
        sockets.add(socket);
        socket.once('open', opened.resolve);
        socket.on('error', () => {});
        socket.once('close', () => { sockets.delete(socket); closed.resolve(); });
        const close = socket.close.bind(socket);
        socket.close = (code, reason) => {
          closing.resolve();
          void resumeClose.promise.then(() => close(code, reason));
        };
        created.resolve();
        if (opts.waitFactory) await opts.waitFactory;
        return opts.bare ? socket : Object.assign(socket, { executorClosed: opts.receipt ?? closed.promise });
      },
    };
    return { options, created, opened, closed, closing, resumeClose };
  }
  return endpoint;
}

function managed<T extends DeviceLinkClient>(client: T): T {
  cleanups.push(() => client.stop());
  client.start();
  return client;
}

async function pending(result: Promise<unknown>) {
  const tag = await Promise.race([result.then(() => 'confirmed', () => 'rejected'), turn('waiting')]);
  expect(tag).toBe('waiting');
}

describe('strict Device Link disconnect confirmation', () => {
  it('waits for the original socket close even when the independent executor already settled', async () => {
    const endpoint = await loopback();
    const a = endpoint({ receipt: Promise.resolve() });
    const client = managed(new DeviceLinkClient(a.options));
    await a.opened.promise;
    const proof = client.stopAndConfirmDisconnected();
    await a.closing.promise;
    await pending(proof);
    const ms = Number(process.env.CINDY_TEST_DISCONNECT_DELAY_MS ?? 0);
    if (ms > 0) {
      const begin = performance.now();
      await delay(ms);
      const elapsed = performance.now() - begin;
      expect(elapsed).toBeGreaterThan(0);
      process.stdout.write('disconnect delay sample ms=' + elapsed.toFixed(3) + '\n');
      await pending(proof);
    }
    a.resumeClose.resolve();
    await proof;
    await a.closed.promise;
  });

  it('rejects a deadline without acknowledging a still-running executor and permits a later confirmation', async () => {
    const endpoint = await loopback();
    const receipt = gate();
    const a = endpoint({ receipt: receipt.promise });
    const client = managed(new DeviceLinkClient(a.options));
    await a.opened.promise;
    a.resumeClose.resolve();
    const proof = expect(client.stopAndConfirmDisconnected(50)).rejects.toThrow('DISCONNECT_TIMEOUT');
    await a.closed.promise;
    await proof;
    receipt.resolve();
    await client.stopAndConfirmDisconnected();
  });

  it('holds the original factory open through stop and closes a late socket before confirmation', async () => {
    const endpoint = await loopback();
    const factory = gate();
    const a = endpoint({ waitFactory: factory.promise });
    const client = managed(new DeviceLinkClient(a.options));
    await a.opened.promise;
    const proof = client.stopAndConfirmDisconnected();
    await pending(proof);
    factory.resolve();
    await a.closing.promise;
    await pending(proof);
    a.resumeClose.resolve();
    await proof;
  });

  it('refuses a late factory rejection with unknown transport ownership', async () => {
    const a = (await loopback())();
    const factory = gate();
    const client = managed(new DeviceLinkClient({ ...a.options, createWebSocket: async (...args) => {
      await a.options.createWebSocket(...args);
      await factory.promise;
      throw new Error('setup interrupted');
    } }));
    await a.opened.promise;
    const proof = expect(client.stopAndConfirmDisconnected()).rejects.toThrow('DISCONNECT_UNVERIFIED');
    factory.resolve();
    await proof;
  });

  it('waits for a pending token lookup without launching a late factory', async () => {
    const token = gate(), lookup = gate();
    const a = (await loopback())();
    const create = vi.fn(a.options.createWebSocket);
    const client = managed(new DeviceLinkClient({ ...a.options, createWebSocket: create,
      getToken: async () => { lookup.resolve(); await token.promise; return 'fixture'; } }));
    await lookup.promise;
    const proof = client.stopAndConfirmDisconnected();
    await pending(proof);
    token.resolve();
    await proof;
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects the old confirmation after a new stream starts and stops', async () => {
    const endpoint = await loopback();
    const first = endpoint(), second = endpoint();
    const factories = [first, second];
    const client = managed(new DeviceLinkClient({ ...first.options, createWebSocket: (...args) =>
      factories.shift()!.options.createWebSocket(...args) }));
    await first.opened.promise;
    const old = expect(client.stopAndConfirmDisconnected()).rejects.toThrow('DISCONNECT_CHANGED');
    client.start();
    await second.opened.promise;
    const next = client.stopAndConfirmDisconnected();
    first.resumeClose.resolve();
    await first.closed.promise;
    await pending(next);
    second.resumeClose.resolve();
    await Promise.all([next, old]);
  });

  it('leaves ordinary stop synchronous and refuses to certify an unmarked WebSocket', async () => {
    const a = (await loopback())({ bare: true });
    const client = managed(new DeviceLinkClient(a.options));
    await a.opened.promise;
    expect(client.stop()).toBeUndefined();
    expect(client.getStatus()).toBe('stopped');
    await a.closing.promise;
    a.resumeClose.resolve();
    await a.closed.promise;
    await expect(client.stopAndConfirmDisconnected()).rejects.toThrow('DISCONNECT_UNVERIFIED');
  });

  it('confirms a later verified stream after a transient factory rejection', async () => {
    const endpoint = await loopback();
    const second = endpoint();
    const failed = gate();
    const factories: DeviceLinkClientOptions['createWebSocket'][] = [
      async () => { failed.resolve(); throw new Error('transient'); },
      second.options.createWebSocket,
    ];
    const client = managed(new DeviceLinkClient({ ...second.options, createWebSocket: (...args) => factories.shift()!(...args) }));
    await failed.promise;
    await turn();
    await expect(client.stopAndConfirmDisconnected()).rejects.toThrow('DISCONNECT_UNVERIFIED');
    client.start();
    await second.opened.promise;
    second.resumeClose.resolve();
    await client.stopAndConfirmDisconnected();
  });

  it('keeps a superseded factory rejection away from the newer stream', async () => {
    const endpoint = await loopback();
    const second = endpoint();
    const started = gate(), factory = gate();
    const factories: DeviceLinkClientOptions['createWebSocket'][] = [
      async () => { started.resolve(); await factory.promise; throw new Error('superseded'); },
      second.options.createWebSocket,
    ];
    const client = managed(new DeviceLinkClient({ ...second.options, createWebSocket: (...args) => factories.shift()!(...args) }));
    await started.promise;
    client.stop();
    client.start();
    await second.opened.promise;
    factory.resolve();
    await turn();
    second.resumeClose.resolve();
    await client.stopAndConfirmDisconnected();
  });

  it('rejects a confirmation interrupted by a restart after factory recovery', async () => {
    const endpoint = await loopback();
    const second = endpoint(), third = endpoint();
    const failed = gate();
    const factories: DeviceLinkClientOptions['createWebSocket'][] = [
      async () => { failed.resolve(); throw new Error('transient'); },
      second.options.createWebSocket,
      third.options.createWebSocket,
    ];
    const client = managed(new DeviceLinkClient({ ...second.options, createWebSocket: (...args) => factories.shift()!(...args) }));
    await failed.promise;
    client.stop();
    client.start();
    await second.opened.promise;
    const old = expect(client.stopAndConfirmDisconnected()).rejects.toThrow('DISCONNECT_CHANGED');
    client.start();
    await third.opened.promise;
    const next = client.stopAndConfirmDisconnected();
    second.resumeClose.resolve();
    await second.closed.promise;
    await pending(next);
    third.resumeClose.resolve();
    await Promise.all([next, old]);
  });

  it('keeps refusing after an unmarked socket even when a later stream is verified', async () => {
    const endpoint = await loopback();
    const first = endpoint({ bare: true }), second = endpoint();
    const factories = [first, second];
    const client = managed(new DeviceLinkClient({ ...second.options, createWebSocket: (...args) =>
      factories.shift()!.options.createWebSocket(...args) }));
    await first.opened.promise;
    client.stop();
    first.resumeClose.resolve();
    await first.closed.promise;
    client.start();
    await second.opened.promise;
    second.resumeClose.resolve();
    await expect(client.stopAndConfirmDisconnected()).rejects.toThrow('DISCONNECT_UNVERIFIED');
    await second.closed.promise;
  });

  it.each(['legacy', 'cross-account', 'scoped', 'removed'] as const)('waits for the %s carrier', async kind => {
    const endpoint = await loopback(), primary = endpoint(), secondary = endpoint();
    const client = new RoutedDeviceLinkClient(primary.options,
      kind === 'cross-account' ? { active: () => true, options: secondary.options } : undefined,
      kind === 'legacy' ? { active: () => true, useForPeer: () => true, options: secondary.options } : undefined);
    const scope = { kind: 'shared-task', resourceId: 'original' } as const;
    if (kind === 'scoped' || kind === 'removed') client.registerScopedConnection(scope, secondary.options);
    managed(client);
    await Promise.all([primary.opened.promise, secondary.opened.promise]);
    if (kind === 'removed') client.releaseScopedConnectionPin(scope);
    const proof = client.stopAndConfirmDisconnected();
    primary.resumeClose.resolve();
    await Promise.all([primary.closed.promise, secondary.closing.promise]);
    await pending(proof);
    secondary.resumeClose.resolve();
    await proof;
  });

  it('refuses local RTC closure while the executing host still has the session', async () => {
    const bridge = createDirectRuntimeBridge();
    const localClosed = vi.fn(), close = vi.fn();
    let queued!: DirectRuntimeCommand;
    const host = createDirectRuntimeHost({ create: () => ({
      offer: async () => 'offer', accept: async () => 'answer', answer: async () => {},
      send() {}, bufferedAmount: 0, close,
    }) }, event => bridge.receive(event));
    bridge.attach(command => {
      if (command.action === 'close') queued = command;
      else void host.command(command);
    });
    const session = bridge.runtime.create('original', { open() {}, message() {}, drained() {}, closed: localClosed });
    await session.offer();
    session.close();
    expect(localClosed).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    const a = (await loopback())();
    const client = managed(new DeviceLinkClient({ ...a.options, directRuntime: bridge.runtime }));
    await a.opened.promise;
    a.resumeClose.resolve();
    await expect(client.stopAndConfirmDisconnected()).rejects.toThrow('DISCONNECT_UNVERIFIED');
    await host.command(queued);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('waits for a direct runtime with an explicit executor receipt', async () => {
    const a = (await loopback())();
    const receipt = gate(), requested = gate();
    const client = managed(new DeviceLinkClient({ ...a.options, directRuntime: {
      ...createDirectRuntimeBridge().runtime,
      confirmExecutorStopped() { requested.resolve(); return receipt.promise; },
    } }));
    await a.opened.promise;
    a.resumeClose.resolve();
    const proof = client.stopAndConfirmDisconnected();
    await requested.promise;
    await pending(proof);
    receipt.resolve();
    await proof;
  });
});
