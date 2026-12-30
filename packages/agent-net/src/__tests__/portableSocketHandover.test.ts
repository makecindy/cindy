import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPrivateNetwork, generateIdentity, verifyCertificate } from '@cindy/agent-net-relay';
import { AgentNetSocket } from '../portableSocket.js';
import type { TransportOptions } from '../types.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function makeUplink(extra: { reconnectRequested?: boolean } = {}) {
  let receive: (id: string, data: Uint8Array) => void = () => undefined;
  return Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const, devices: [], delegations: [], send: vi.fn(), presence: vi.fn(), close: vi.fn(),
    onDatagram(receiver: typeof receive) { receive = receiver; },
    deliver(text: string) { receive('peer', Buffer.from(text)); },
    ...extra,
  });
}
type Uplink = ReturnType<typeof makeUplink>;

async function openSocket(first: Uplink) {
  const local = generateIdentity('local');
  const { bootstrap } = createPrivateNetwork('Relay handover', local);
  const attempts: Array<{ resolve(uplink: Uplink): void; reject(error: Error): void }> = [];
  const connect = vi.fn((_options?: { instance?: string }) =>
    new Promise<Uplink>((resolve, reject) => { attempts.push({ resolve, reject }); }));
  const callbacks = { onRelayConnected: vi.fn(), onRelayClosed: vi.fn(), onRelayReplaced: vi.fn() };
  const received: string[] = [], networkChanged = vi.fn(), closed = vi.fn();
  const opening = AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local, connect },
    userId: bootstrap.ownerCertificate.subject, ...callbacks,
    bindings: { verifyCertificate, createTransport: async (options: TransportOptions) => {
      options.relay!.uplink.onDatagram((_id, data) => { received.push(Buffer.from(data).toString()); });
      return { id: 'local', dial: {}, networkChanged, close: async () => undefined,
        connect: async () => { throw new Error('No peer dial needed'); } };
    } },
  });
  await vi.waitFor(() => expect(attempts).toHaveLength(1));
  attempts[0]!.resolve(first);
  const socket = await opening;
  socket.on('close', closed);
  socket.send(JSON.stringify({ v: 1, kind: 'hello', payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false } }));
  return { socket, connect, attempts, received, networkChanged, closed, ...callbacks };
}

it('opens the next relay connection before it retires the announced one', async () => {
  const first = makeUplink(), second = makeUplink();
  const { socket, connect, attempts, received, networkChanged, closed, onRelayConnected, onRelayClosed, onRelayReplaced } = await openSocket(first);
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    first.emit('reconnect');
    first.emit('reconnect');
    await vi.advanceTimersByTimeAsync(0);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(connect.mock.calls[0]![0]!.instance).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(connect.mock.calls[1]).toEqual(connect.mock.calls[0]);
    first.deliver('while connecting');
    expect(socket.relayConnected()).toBe(true);
    expect(first.close).not.toHaveBeenCalled();

    attempts[1]!.resolve(second);
    await vi.advanceTimersByTimeAsync(0);
    expect(second.presence).toHaveBeenCalledOnce();
    first.deliver('under way'); second.deliver('next');
    await vi.advanceTimersByTimeAsync(999);
    expect(first.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(first.close).toHaveBeenCalledOnce();
    first.emit('close', 4409);
    await vi.advanceTimersByTimeAsync(20_000);

    expect(received).toEqual(['while connecting', 'under way', 'next']);
    expect(socket.relayConnected()).toBe(true);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(second.close).not.toHaveBeenCalled();
    expect(onRelayConnected).toHaveBeenCalledOnce();
    for (const callback of [onRelayClosed, onRelayReplaced, networkChanged, closed]) expect(callback).not.toHaveBeenCalled();
  } finally { socket.close(); }
});

it('keeps the announced connection while the next one cannot be opened', async () => {
  const first = makeUplink(), second = makeUplink();
  const { socket, connect, attempts, onRelayClosed } = await openSocket(first);
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    first.emit('reconnect');
    await vi.advanceTimersByTimeAsync(0);
    attempts[1]!.reject(new Error('AGENT_NET_UPGRADE_503'));
    await vi.advanceTimersByTimeAsync(999);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(socket.relayConnected()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(3);
    attempts[2]!.resolve(second);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(first.close).toHaveBeenCalledOnce();
    expect(onRelayClosed).not.toHaveBeenCalled();
  } finally { socket.close(); }
});

it.each([4409, 1012, 1006])('finishes the switch as a reconnect when the announced connection ends first with %i', async code => {
  const first = makeUplink(), second = makeUplink();
  const { socket, connect, attempts, networkChanged, onRelayConnected, onRelayClosed, onRelayReplaced } = await openSocket(first);
  try {
    socket.setDuplicateIdentityCooldown(true);
    await vi.advanceTimersByTimeAsync(5_000);
    first.emit('reconnect');
    await vi.advanceTimersByTimeAsync(0);
    first.emit('close', code);
    expect(socket.relayConnected()).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(connect).toHaveBeenCalledTimes(2);
    attempts[1]!.resolve(second);
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.relayConnected()).toBe(true);
    expect(onRelayClosed).toHaveBeenCalledOnce();
    expect(onRelayConnected).toHaveBeenCalledTimes(2);
    expect(onRelayReplaced).not.toHaveBeenCalled();
    expect(networkChanged).toHaveBeenCalledTimes(code === 1006 ? 1 : 0);
    second.emit('close', 4409);
    expect(onRelayReplaced).toHaveBeenCalledOnce();
  } finally { socket.close(); }
});

it('falls back to the ordinary reconnect when both the announced connection and the switch fail', async () => {
  const { socket, connect, attempts } = await openSocket(makeUplink());
  try {
    const current = makeUplink();
    socket.restartRelay();
    await vi.advanceTimersByTimeAsync(500);
    attempts[1]!.resolve(current);
    await vi.advanceTimersByTimeAsync(5_000);
    current.emit('reconnect');
    await vi.advanceTimersByTimeAsync(0);
    current.emit('close', 1012);
    attempts[2]!.reject(new Error('AGENT_NET_SOCKET_ERROR'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connect).toHaveBeenCalledTimes(4);
    attempts[3]!.resolve(makeUplink());
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.relayConnected()).toBe(true);
  } finally { socket.close(); }
});

it('discards the next connection once the socket was revoked, restarted or closed', async () => {
  for (const end of ['revoked', 'restarted', 'closed'] as const) {
    const first = makeUplink(), late = makeUplink();
    const { socket, attempts, closed } = await openSocket(first);
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      first.emit('reconnect');
      await vi.advanceTimersByTimeAsync(0);
      if (end === 'revoked') first.emit('close', 4410);
      else if (end === 'restarted') socket.restartRelay();
      else socket.close();
      attempts[1]!.resolve(late);
      await vi.advanceTimersByTimeAsync(0);
      expect(late.close).toHaveBeenCalledOnce();
      expect(late.presence).not.toHaveBeenCalled();
      expect(closed).toHaveBeenCalledTimes(end === 'restarted' ? 0 : 1);
    } finally { socket.close(); }
  }
});

it('spaces switches, follows a notice that arrived with the hello and closes every connection with the socket', async () => {
  const first = makeUplink({ reconnectRequested: true }), second = makeUplink({ reconnectRequested: true }), third = makeUplink();
  const { socket, connect, attempts } = await openSocket(first);
  await vi.advanceTimersByTimeAsync(990);
  expect(connect).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10);
  expect(connect).toHaveBeenCalledTimes(2);
  attempts[1]!.resolve(second);
  await vi.advanceTimersByTimeAsync(999);
  second.emit('reconnect');
  expect(connect).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(first.close).toHaveBeenCalledOnce();
  expect(connect).toHaveBeenCalledTimes(3);
  attempts[2]!.resolve(third);
  await vi.advanceTimersByTimeAsync(0);
  socket.close();
  expect(second.close).toHaveBeenCalledOnce();
  expect(third.close).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(connect).toHaveBeenCalledTimes(3);
});
