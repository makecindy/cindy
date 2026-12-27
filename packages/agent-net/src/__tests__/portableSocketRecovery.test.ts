import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { createPrivateNetwork, generateIdentity, issueCertificate, verifyCertificate } from '@cindy/agent-net-relay';
import type { DeviceView } from '@cindy/agent-net-protocol';
import { PROTOCOL_VERSION } from '@cindy/device-link-protocol';
import { PEER_RECOVERY_CLOSE_REASON } from '@cindy/device-link';
import { AgentNetSocket } from '../portableSocket.js';
import type { PeerChannel, PeerChannelResetItem } from '../types.js';

it.each([
  'relay-reconnect-resets-deadline',
  'delayed-peer-loss',
  'stream-reset-peer-loss',
  'offline-then-online-resets-deadline',
] as const)('tracks recovery check deadline across lifecycle transitions: %s', async mode => {
  const local = generateIdentity('a-local'), remote = generateIdentity('b-remote');
  const { root, bootstrap } = createPrivateNetwork('Recovery lifecycle', local);
  const certificate = issueCertificate(root, {
    networkId: bootstrap.networkId,
    subject: bootstrap.ownerCertificate.subject,
    identity: remote,
    role: 'member',
  });
  const device: DeviceView = {
    certificate,
    name: 'Remote',
    online: true,
    remoteControlEnabled: true,
    capabilities: [],
  };
  const makeUplink = () => Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [device],
    delegations: [],
    probeRelay: vi.fn(),
    send() {},
    presence() {},
    onDatagram() {},
    close() {},
  });
  const uplinks = [makeUplink(), makeUplink()];
  let uplinkIndex = 0;
  const remoteId = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const drops: Array<() => void> = [];
  const resets: Array<(surviving: PeerChannelResetItem[]) => void> = [];
  const connect = vi.fn(async (): Promise<PeerChannel> => ({
    remoteId,
    send() {},
    onData() {},
    onClose(callback) { drops.push(callback); },
    onStreamReset(callback) { resets.push(callback); },
    close() {},
    path: () => 'relay',
  }));
  const close = vi.fn();
  const socket = await AgentNetSocket.openWithBindings({
    client: {
      base: 'https://relay.example.test',
      rootPublicKey: bootstrap.rootPublicKey,
      certificate: bootstrap.ownerCertificate,
      identity: local,
      connect: async () => uplinks[Math.min(uplinkIndex++, uplinks.length - 1)]!,
    },
    userId: bootstrap.ownerCertificate.subject,
    bindings: {
      verifyCertificate,
      createTransport: async () => ({ id: 'local', dial: {}, connect, close: async () => undefined }),
    },
  });
  socket.on('close', close);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    socket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'hello',
      payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false },
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.pathTo('b-remote')).toBe('relay');
    connect.mockImplementation(() => new Promise<PeerChannel>(() => {}));

    if (mode === 'delayed-peer-loss' || mode === 'stream-reset-peer-loss') {
      socket.networkChanged();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(close).not.toHaveBeenCalled();
      if (mode === 'delayed-peer-loss') drops[0]!();
      else resets[0]!([]);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    } else if (mode === 'relay-reconnect-resets-deadline') {
      drops[0]!();
      await vi.advanceTimersByTimeAsync(25_000);
      uplinks[0]!.emit('close', 1006);
      await vi.advanceTimersByTimeAsync(500);
      expect(uplinkIndex).toBe(2);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    } else {
      drops[0]!();
      await vi.advanceTimersByTimeAsync(25_000);
      device.online = false;
      uplinks[0]!.emit('directory');
      await vi.advanceTimersByTimeAsync(4_000);
      device.online = true;
      uplinks[0]!.emit('directory');
      await vi.advanceTimersByTimeAsync(29_999);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }

    expect(close).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledWith(1006, PEER_RECOVERY_CLOSE_REASON);
  } finally {
    vi.useRealTimers();
    socket.close();
  }
});
