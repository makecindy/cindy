import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { createPrivateNetwork, generateIdentity, issueCertificate, verifyCertificate } from '@cindy/agent-net-relay';
import type { DeviceView } from '@cindy/agent-net-protocol';
import { PROTOCOL_VERSION } from '@cindy/device-link-protocol';
import { AgentNetSocket } from '../portableSocket.js';
import type { ControllerProbe } from '../socketPorts.js';
import type { PeerChannel, PeerChannelResetItem } from '../types.js';

it.each([
  'dial-timeout', 'dial-opens', 'dial-invoke', 'dial-blur', 'dial-other', 'dial-offline', 'dial-replaced', 'dial-background', 'dial-error',
  'open-joined', 'open-joined-after-data', 'open-shared', 'open-pong', 'open-traffic', 'open-blocked', 'open-udp', 'open-silent', 'open-reply', 'open-left', 'open-rtt', 'open-direct', 'open-replaced', 'open-write',
  'redial-confirmed', 'redial-repeated', 'redial-protected', 'redial-repeated-busy', 'redial-too-soon', 'redial-busy', 'redial-background', 'redial-direct', 'redial-crossed', 'redial-disabled', 'redial-lost-focus',
  'redial-answered', 'redial-answered-crossed', 'redial-other-id', 'redial-stale-answer', 'redial-revoked', 'redial-established', 'redial-pending',
  'redial-answered-quiet', 'redial-answered-active', 'redial-answered-slow', 'redial-answered-rtt-unknown',
  'waiting-open', 'waiting-open-receiving', 'waiting-open-background', 'waiting-open-slow', 'waiting-open-disabled',
  'waiting-open-elsewhere', 'waiting-open-elsewhere-receiving', 'waiting-open-elsewhere-background', 'waiting-open-refused',
  'serving-phone', 'serving-phone-receiving', 'serving-phone-direct', 'serving-phone-slow', 'serving-phone-early',
  'session-disconnected', 'session-udp', 'session-direct', 'session-independent',
  'relay-reconnect-resets-deadline',
  'delayed-peer-loss',
  'stream-reset-peer-loss',
  'offline-then-online-resets-deadline',
] as const)('tracks recovery check deadline across lifecycle transitions: %s', async mode => {
  const localId = ['redial-established', 'redial-pending', 'redial-answered', 'redial-other-id', 'redial-stale-answer', 'redial-revoked']
    .includes(mode) ? 'd-local' : 'a-local';
  const local = generateIdentity(localId), remote = generateIdentity('b-remote');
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
  const other = generateIdentity('c-other');
  const devices = [device];
  if (mode === 'open-shared' || mode === 'dial-other') devices.push({ ...device, name: 'Other', certificate: issueCertificate(root, {
    networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: other, role: 'member',
  }) });
  const makeUplink = () => Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices,
    delegations: [],
    probeRelay: vi.fn((controller?: ControllerProbe) => controller?.onResult('started')),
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
  let focused = true;
  let incoming!: (channel: PeerChannel) => void;
  let receive!: (bytes: Uint8Array) => void;
  const originalClose = vi.fn();
  const otherKey = Buffer.from(other.transportKey, 'base64url').toString('hex');
  const otherSend = vi.fn(), otherClose = vi.fn();
  let otherReceive!: (bytes: Uint8Array) => void;
  const connect = vi.fn(async ({ id }: { id: string }): Promise<PeerChannel> => id === otherKey ? {
    remoteId: otherKey, send: otherSend, onData(handler) { otherReceive = handler; }, onClose() {},
    close: otherClose, path: () => 'relay',
  } : ({
    remoteId,
    send() {},
    onData(handler) { receive = handler; },
    onClose(callback) { drops.push(callback); },
    onStreamReset(callback) { resets.push(callback); },
    close: originalClose,
    path: () => mode === 'open-direct' || mode === 'redial-direct' || mode === 'serving-phone-direct' || mode === 'session-direct' ? 'direct' : 'relay',
    usesSharedRelay: () => mode !== 'session-independent',
    onSessionCapable(handler) { handler(); },
    sessionWire: () => ({ bufferedAmount: 0, write() {}, onData() {} }),
    stats: () => mode === 'redial-answered-rtt-unknown' ? null
      : { srttUs: mode === 'open-rtt' || mode.endsWith('-slow') ? 2500000 : 100000 },
  }));
  if (mode.startsWith('dial-')) {
    if (mode === 'dial-background') focused = false;
    connect.mockRejectedValueOnce(new Error(mode === 'dial-error' ? 'CONNECTION_CLOSED' : 'NATIVE_CONNECT_TIMEOUT'));
  }
  const stalled = vi.fn();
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
    shouldProbeControllerOpen: deviceId => focused && deviceId === 'b-remote',
    bindings: {
      verifyCertificate,
      createTransport: async options => {
        incoming = options.onIncoming;
        return { id: 'local', dial: {}, connect, close: async () => undefined,
          relayStalled: stalled, relayRoute: () => mode === 'open-udp' || mode === 'session-udp' ? { via: 'udp' as const, rttMs: 100 } : null };
      },
    },
  });
  socket.on('close', close);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    socket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'hello',
      payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false },
    }));
    await vi.advanceTimersByTimeAsync(0);
    if (mode.startsWith('dial-')) {
      const probe = uplinks[0]!.probeRelay;
      expect(probe).toHaveBeenCalledOnce();
      const controller = probe.mock.calls[0]?.[0];
      if (mode === 'dial-background' || mode === 'dial-error' || mode === 'dial-other') {
        expect(controller?.allowRecovery() ?? false).toBe(false);
        return;
      }
      expect(controller?.allowRecovery()).toBe(true);
      if (mode === 'dial-opens' || mode === 'dial-invoke') {
        connect.mockImplementationOnce(() => new Promise<PeerChannel>(() => {}));
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION, kind: mode === 'dial-opens' ? 'link-open' : 'invoke',
          id: 'waiting', dst: 'b-remote', payload: {},
        }));
        expect(socket.bufferedAmount).toBeGreaterThan(0);
        expect(controller?.allowRecovery()).toBe(mode === 'dial-opens');
        return;
      }
      if (mode === 'dial-blur') focused = false;
      if (mode === 'dial-offline') {
        device.online = false;
        uplinks[0]!.emit('directory');
      }
      if (mode === 'dial-replaced') uplinks[0]!.emit('close', 1006);
      expect(controller?.allowRecovery()).toBe(mode === 'dial-timeout');
      return;
    }
    if (mode.startsWith('session-')) {
      socket.useSessions({ laneFor: () => 'control', handlers: () => ({}) });
      const session = socket.session('b-remote')!;
      expect(session.canStartRequest?.()).toBe(true);
      uplinks[0]!.emit('close', 1006);
      expect(session.canStartRequest?.()).toBe(mode !== 'session-disconnected');
      await vi.advanceTimersByTimeAsync(510);
      expect(session.canStartRequest?.()).toBe(true);
      return;
    }
    if (mode.startsWith('waiting-open') || mode.startsWith('serving-phone')) {
      const offer = (reply?: 'link-accept' | 'relay-error') => {
        const decline = vi.fn();
        incoming({ remoteId, send() {}, onData(handler) {
          if (!reply) return;
          const body = Buffer.from(JSON.stringify({ v: PROTOCOL_VERSION, kind: reply, dst: localId, id: 'pending',
            payload: reply === 'link-accept' ? { appVersion: '1', allowlistHash: 'hash' } : { code: 'REMOTE_DISABLED' } }));
          const prefix = Buffer.alloc(4);
          prefix.writeUInt32BE(body.length);
          handler(Buffer.concat([prefix, body]));
        }, onClose() {}, close: decline, path: () => 'relay' });
        return decline;
      };
      const lost = vi.fn();
      socket.on('message', raw => {
        const frame = JSON.parse(raw.toString());
        if (frame.kind === 'relay-error') lost(frame.id);
      });
      if (mode.startsWith('waiting-open')) {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'link-open', id: 'pending', dst: 'b-remote', payload: {} }));
      } else {
        const body = Buffer.from(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { remoteControlEnabled: false } }));
        const prefix = Buffer.alloc(4);
        prefix.writeUInt32BE(body.length);
        receive(Buffer.concat([prefix, body]));
      }
      const elsewhere = mode.startsWith('waiting-open-elsewhere');
      expect(offer(elsewhere ? 'link-accept' : mode === 'waiting-open-refused' ? 'relay-error' : undefined)).toHaveBeenCalledOnce();
      expect(originalClose).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(mode === 'serving-phone-early' ? 300 : 1200);
      if (mode.endsWith('-receiving')) receive(Uint8Array.of(0, 0));
      if (mode.endsWith('-background')) focused = false;
      if (mode === 'waiting-open-disabled') {
        devices[0] = { ...device, remoteControlEnabled: false };
        uplinks[0]!.emit('directory');
      }
      const declined = offer();
      const replaced = mode === 'waiting-open' || mode === 'waiting-open-elsewhere' || mode === 'serving-phone';
      expect(originalClose).toHaveBeenCalledTimes(replaced ? 1 : 0);
      expect(declined).toHaveBeenCalledTimes(replaced ? 0 : 1);
      expect(lost.mock.calls).toEqual(mode === 'waiting-open' || mode === 'waiting-open-refused' ? [['pending']] : []);
      if (mode === 'waiting-open-elsewhere-receiving') {
        await vi.advanceTimersByTimeAsync(1200);
        expect(offer()).toHaveBeenCalledOnce();
        expect(originalClose).not.toHaveBeenCalled();
      }
      expect(close).not.toHaveBeenCalled();
      expect(connect).toHaveBeenCalledOnce();
      return;
    }
    if (mode.startsWith('redial-')) {
      const recover = vi.fn();
      socket.setControllerRedialHandler(deviceId => mode === 'redial-protected' ? undefined : () => recover(deviceId));
      const offer = () => incoming({ remoteId, send() {}, onData() {}, onClose() {}, close() {}, path: () => 'relay' });
      if (mode === 'redial-background') focused = false;
      if (mode.startsWith('redial-answered') || mode === 'redial-other-id' || mode === 'redial-stale-answer' || mode === 'redial-revoked') {
        const open = (id: string) => socket.send(JSON.stringify({
          v: PROTOCOL_VERSION, kind: 'link-open', id, dst: 'b-remote', payload: {},
        }));
        open('original');
        if (mode === 'redial-stale-answer') open('replacement');
        const body = Buffer.from(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'link-accept', dst: localId,
          id: mode === 'redial-other-id' ? 'wrong' : 'original', payload: { appVersion: '1', allowlistHash: 'hash' } }));
        const prefix = Buffer.alloc(4);
        prefix.writeUInt32BE(body.length);
        receive(Buffer.concat([prefix, body]));
        focused = false;
        await vi.advanceTimersByTimeAsync(250);
        if (mode.startsWith('redial-answered-') && mode !== 'redial-answered-crossed') {
          await vi.advanceTimersByTimeAsync(850);
          if (mode === 'redial-answered-active') receive(Uint8Array.of(0, 0));
        }
      } else if (mode === 'redial-established' || mode === 'redial-pending') {
        focused = false;
        await vi.advanceTimersByTimeAsync(mode === 'redial-established' ? 2001 : 1999);
      } else if (mode.startsWith('redial-repeated') || mode === 'redial-too-soon') {
        offer();
        expect(originalClose).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(mode === 'redial-too-soon' ? 1999 : 2001);
        if (mode === 'redial-repeated-busy') receive(Uint8Array.of(0, 0));
      } else if (mode !== 'redial-crossed') {
        devices[0] = { ...device, online: false };
        uplinks[0]!.emit('directory');
        if (mode === 'redial-busy') receive(Uint8Array.of(0, 0));
        devices[0] = { ...device, remoteControlEnabled: mode !== 'redial-disabled' };
        uplinks[0]!.emit('directory');
      }
      expect(recover).not.toHaveBeenCalled();
      expect(originalClose).not.toHaveBeenCalled();
      offer();
      if (mode === 'redial-lost-focus') focused = false;
      if (mode === 'redial-revoked') {
        devices[0] = { ...device, remoteControlEnabled: false };
        uplinks[0]!.emit('directory');
      }
      await vi.advanceTimersByTimeAsync(1);
      const expected = mode === 'redial-confirmed' || mode === 'redial-repeated'
        || mode === 'redial-answered' || mode === 'redial-established' || mode === 'redial-answered-quiet';
      expect(recover).toHaveBeenCalledTimes(expected ? 1 : 0);
      if (expected) expect(recover).toHaveBeenCalledWith('b-remote');
      expect(originalClose).toHaveBeenCalledTimes(expected || mode === 'redial-lost-focus' || localId === 'd-local' ? 1 : 0);
      expect(close).not.toHaveBeenCalled();
      expect(connect).toHaveBeenCalledOnce();
      return;
    }
    if (mode.startsWith('open-')) {
      const open = (id: string) => socket.send(JSON.stringify({
        v: PROTOCOL_VERSION, kind: 'link-open', id, dst: 'b-remote', payload: {},
      }));
      const probe = uplinks[0]!.probeRelay;
      if (mode === 'open-joined' || mode === 'open-joined-after-data') {
        focused = false;
        open('in-progress');
        await vi.advanceTimersByTimeAsync(5000);
        expect(probe).not.toHaveBeenCalled();
        if (mode === 'open-joined-after-data') receive(Uint8Array.of(0, 0));
        focused = true;
        socket.checkControllerOpen('b-remote');
        await vi.advanceTimersByTimeAsync(0);
        expect(probe).toHaveBeenCalledTimes(mode === 'open-joined' ? 1 : 0);
        return;
      }
      if (mode === 'open-shared') {
        expect(socket.pathTo('c-other')).toBe('relay');
        const replies: string[] = [];
        socket.on('message', bytes => {
          const frame = JSON.parse(bytes.toString());
          if (frame.kind === 'invoke-result') replies.push(frame.id);
        });
        otherSend.mockClear();
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'invoke', dst: 'c-other', id: 'one-write',
          payload: { channel: 'maker:send', args: [] } }));
        open('first');
        await vi.advanceTimersByTimeAsync(4000);
        expect(probe).toHaveBeenCalledOnce();
        expect(probe.mock.calls[0]![0]!.allowRecovery()).toBe(false);
        const response = Buffer.from(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'invoke-result', id: 'one-write',
          dst: 'a-local', payload: { ok: true, result: true } }));
        const size = Buffer.alloc(4);
        size.writeUInt32BE(response.length);
        otherReceive(Buffer.concat([size, response]));
        expect(replies).toEqual(['one-write']);
        expect(probe.mock.calls[0]![0]!.allowRecovery()).toBe(false);
        expect(otherSend).toHaveBeenCalledOnce();
        expect(otherClose).not.toHaveBeenCalled();
        return;
      }
      if (mode === 'open-udp' || mode === 'open-blocked') {
        probe.mockImplementationOnce(() => {});
        open('one');
        await vi.advanceTimersByTimeAsync(4000);
        open('two');
        await vi.advanceTimersByTimeAsync(4000);
        expect(probe).toHaveBeenCalledTimes(mode === 'open-udp' ? 0 : 2);
        expect(stalled).not.toHaveBeenCalled();
        return;
      }
      if (mode === 'open-pong' || mode === 'open-traffic') {
        await vi.advanceTimersByTimeAsync(10_000);
        const responses: Array<{ kind: string; id?: string }> = [];
        socket.on('message', bytes => responses.push(JSON.parse(bytes.toString())));
        open('first');
        await vi.advanceTimersByTimeAsync(4000);
        probe.mock.calls[0]![0]!.onResult('answered');
        if (mode === 'open-traffic') receive(Uint8Array.of(0, 0));
        await vi.advanceTimersByTimeAsync(2000);
        expect(connect).toHaveBeenCalledOnce();
        expect(originalClose).not.toHaveBeenCalled();
        expect(responses.filter(frame => frame.kind === 'relay-error' && frame.id === 'first')).toHaveLength(0);
        expect(close).not.toHaveBeenCalled();
        return;
      }
      open('first');
      await vi.advanceTimersByTimeAsync(3000);
      if (mode === 'open-reply') {
        const body = Buffer.from(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'link-accept', id: 'first', dst: 'a-local', payload: {} }));
        const prefix = Buffer.alloc(4);
        prefix.writeUInt32BE(body.length);
        receive(Buffer.concat([prefix, body]));
      } else if (mode === 'open-left') focused = false;
      else if (mode === 'open-replaced') open('replacement');
      else open('first');
      if (mode === 'open-write') socket.send(JSON.stringify({
        v: PROTOCOL_VERSION, kind: 'invoke', id: 'write', dst: 'b-remote', payload: { channel: 'maker:send', args: [] },
      }));
      await vi.advanceTimersByTimeAsync(999);
      expect(probe).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      if (mode === 'open-rtt' || mode === 'open-replaced') {
        expect(probe).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(mode === 'open-rtt' ? 6000 : 3000);
      }
      if (mode === 'open-silent' || mode === 'open-rtt' || mode === 'open-replaced' || mode === 'open-write') {
        expect(probe).toHaveBeenCalledOnce();
        expect(probe.mock.calls[0]![0]!.allowRecovery()).toBe(mode !== 'open-write' && mode !== 'open-replaced');
        open('next');
        await vi.advanceTimersByTimeAsync(11_000);
        expect(probe).toHaveBeenCalledOnce();
      } else expect(probe).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
      expect(connect).toHaveBeenCalledOnce();
      return;
    }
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
    expect(close).toHaveBeenCalledWith(1006, '');
  } finally {
    vi.useRealTimers();
    socket.close();
  }
});
