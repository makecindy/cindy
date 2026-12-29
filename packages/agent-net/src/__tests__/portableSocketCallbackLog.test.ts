import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { createPrivateNetwork, generateIdentity, issueCertificate, verifyCertificate } from '@cindy/agent-net-relay';
import type { Delegation, DeviceView } from '@cindy/agent-net-protocol';
import { AgentNetSocket } from '../portableSocket.js';
import { ChannelEvents, type PeerChannel } from '../types.js';

async function fixture(peerCount: number, onLog?: (level: 'info' | 'warn', message: string) => void, omitOnBroken?: (index: number) => boolean) {
  const local = generateIdentity('callback-log-local');
  const peers = Array.from({ length: peerCount }, (_, index) => generateIdentity(`callback-log-peer-${index}`));
  const { root, bootstrap } = createPrivateNetwork('Callback failure logging', local);
  const memberView = (identity: typeof peers[number]): DeviceView => ({
    certificate: issueCertificate(root, {
      networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity, role: 'member',
    }),
    name: identity.deviceId, online: false, remoteControlEnabled: true, capabilities: [],
  });
  const makeChannel = (identity: typeof peers[number]) => {
    const events = new ChannelEvents();
    const close = vi.fn();
    const channel: PeerChannel = {
      remoteId: Buffer.from(identity.transportKey, 'base64url').toString('hex'),
      send() {}, onData(handler) { events.onData(handler); }, onClose(handler) { events.onClose(handler); },
      close, path: () => 'relay', declareSessions() {}, onSessionCapable(handler) { handler(); },
      sessionFeatures: () => ['presence-v1'], sessionWire: () => ({ bufferedAmount: 0, write() {}, onData() {} }),
    };
    return { channel, close };
  };
  const channels = peers.map(makeChannel);
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const, devices: peers.map(memberView), delegations: [] as Delegation[],
    send() {}, presence() {}, onDatagram() {}, close() {},
  });
  let onIncoming!: (ch: PeerChannel) => void;
  const socket = await AgentNetSocket.openWithBindings({
    client: {
      base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey,
      certificate: bootstrap.ownerCertificate, identity: local, connect: async () => uplink,
    },
    userId: bootstrap.ownerCertificate.subject,
    ...(onLog ? { onLog } : {}),
    bindings: {
      verifyCertificate,
      createTransport: async (opts) => {
        onIncoming = opts.onIncoming;
        return { id: 'local', dial: {}, connect: async () => { throw new Error('unused'); }, close: async () => undefined };
      },
    },
  });
  const broken: Array<[string, string]> = [];
  let handler = (_key: string, _code: string): void => {};
  socket.useSessions({
    laneFor: () => 'normal',
    handlers: (key) => {
      const index = peers.findIndex(peer => peer.deviceId === key);
      if (omitOnBroken?.(index)) return {};
      return {
        onBroken: (code) => {
          broken.push([key, code]);
          handler(key, code);
        },
      };
    },
  });
  try {
    for (const entry of channels) onIncoming(entry.channel);
    const sessions = peers.map(peer => socket.session(peer.deviceId)!);
    const requests = sessions.map((session, index) => session.request(`test:${index}`, [], { timeoutMs: 60_000 }));
    const settle = async (expectedBroken = peers.map(peer => [peer.deviceId, 'UNAUTHORIZED'] as [string, string])) => {
      uplink.devices = [];
      uplink.emit('directory');
      for (const session of sessions) expect(session.closedReason).toBe('UNAUTHORIZED');
      for (const request of requests) await expect(request).resolves.toMatchObject({ ok: false, error: { code: 'DEVICE_OFFLINE' } });
      for (const entry of channels) expect(entry.close).toHaveBeenCalledTimes(1);
      for (const entry of channels) expect(entry.close).toHaveBeenCalledWith({ drain: false });
      expect(broken).toEqual(expectedBroken);
    };
    return { socket, peers, channels, broken, settle, setHandler: (next: typeof handler) => { handler = next; } };
  } catch (error) {
    socket.close();
    throw error;
  }
}

it.each(['absent', 'throwing', 'capturing'] as const)(
  'keeps both sessions settled and reports one fixed diagnostic when the first onBroken throws with a %s log sink',
  async (mode) => {
    const logs: string[] = [];
    let logAttempts = 0;
    const onLog = mode === 'absent' ? undefined : (level: 'info' | 'warn', message: string) => {
      logAttempts += 1;
      logs.push(`${level}:${message}`);
      if (mode === 'throwing') throw new Error('log sink failed');
    };
    const f = await fixture(2, onLog);
    const secret = '/home/account-42/private';
    f.setHandler((key) => {
      if (key === f.peers[0]!.deviceId) {
        throw Object.assign(new Error(`callback failed at ${secret}`), {
          code: 'EACCES', path: secret, account: 'account-42',
        });
      }
    });
    try {
      await f.settle();
      if (mode === 'capturing') {
        expect(logs).toEqual(['warn:agent-net session callback failed op=session.onBroken stage=callback code=EACCES']);
        expect(logs[0]!.includes(secret)).toBe(false);
        expect(logs[0]!.includes('account-42')).toBe(false);
        expect(logs[0]!.includes('private')).toBe(false);
      } else if (mode === 'throwing') {
        expect(logAttempts).toBe(1);
      } else {
        expect(logs).toEqual([]);
      }
    } finally {
      f.socket.close();
    }
  },
);

it('keeps the callback failure throttle when sessions have no onBroken handler', async () => {
  const logs: string[] = [];
  const f = await fixture(5, (level, message) => { logs.push(`${level}:${message}`); }, index => index % 2 === 1);
  f.setHandler((key) => {
    const index = f.peers.findIndex(peer => peer.deviceId === key);
    if (index % 2 === 0) throw Object.assign(new Error('failed at /home/account-88/private'), { code: 'EIO' });
  });
  try {
    await f.settle(f.peers.filter((_, index) => index % 2 === 0)
      .map(peer => [peer.deviceId, 'UNAUTHORIZED'] as [string, string]));
    expect(logs).toEqual(['warn:agent-net session callback failed op=session.onBroken stage=callback code=EIO']);
  } finally {
    f.socket.close();
  }
});

it('maps non-whitelisted codes to UNKNOWN and logs again after a successful callback', async () => {
  const logs: string[] = [];
  const f = await fixture(3, (level, message) => { logs.push(`${level}:${message}`); });
  f.setHandler((key) => {
    const index = f.peers.findIndex(peer => peer.deviceId === key);
    if (index === 0) throw Object.assign(new Error('failed'), { code: 'ACCOUNT_12345' });
    if (index === 1) return;
    throw Object.assign(new Error('failed'), { code: 'EMFILE' });
  });
  try {
    await f.settle();
    expect(logs).toEqual([
      'warn:agent-net session callback failed op=session.onBroken stage=callback code=UNKNOWN',
      'warn:agent-net session callback failed op=session.onBroken stage=callback code=EMFILE',
    ]);
    expect(logs.every(line => !line.includes('ACCOUNT_12345'))).toBe(true);
  } finally {
    f.socket.close();
  }
});

it('throttles alternating callback errors per operation and stage until a callback succeeds, then maps a throwing code getter to UNKNOWN', async () => {
  const logs: string[] = [];
  const f = await fixture(4, (level, message) => { logs.push(`${level}:${message}`); });
  const secret = '/home/account-77/private';
  f.setHandler((key) => {
    const index = f.peers.findIndex(peer => peer.deviceId === key);
    if (index === 0) throw Object.assign(new Error(`failed at ${secret}`), { code: 'EIO' });
    if (index === 1) throw Object.assign(new Error(`failed at ${secret}`), { code: 'EPERM' });
    if (index === 2) return;
    const error = new Error(`failed at ${secret}`);
    Object.defineProperty(error, 'code', { get() { throw new Error('code getter failed'); } });
    throw error;
  });
  try {
    await f.settle();
    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatch(/^warn:agent-net session callback failed op=session\.onBroken stage=callback code=(?:EIO|EPERM)$/);
    expect(logs[1]).toBe('warn:agent-net session callback failed op=session.onBroken stage=callback code=UNKNOWN');
    expect(logs.every(line => !line.includes(secret) && !line.includes('account-77'))).toBe(true);
  } finally {
    f.socket.close();
  }
});
