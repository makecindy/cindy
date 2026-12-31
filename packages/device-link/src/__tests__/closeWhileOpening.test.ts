import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeviceLinkClient, DeviceLinkError, PROTOCOL_VERSION, RoutedDeviceLinkClient,
  type DeviceLinkClientOptions, type Envelope, type WsLike,
} from '../index.js';

const RELAY = 'wss://relay.example/ws';
const OFFICIAL = 'wss://official.example/ws';

class FakeWs implements WsLike {
  sent: Envelope[] = [];
  bufferedAmount = 0;
  private handlers: Array<[string, (...args: never[]) => void]> = [];
  constructor(readonly url: string) {}
  send(data: string): void { this.sent.push(JSON.parse(data) as Envelope); }
  close(): void {}
  terminate(): void {}
  on(event: string, cb: (...args: never[]) => void): void { this.handlers.push([event, cb]); }
  emit(event: string, ...args: unknown[]): void {
    for (const [name, cb] of this.handlers) if (name === event) cb(...args as never[]);
  }
  push(env: Envelope): void { this.emit('message', { toString: () => JSON.stringify(env) }); }
  ack(): void {
    this.emit('open');
    this.push({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
      serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'dev-self', userId: 'u1', capabilities: [] } });
  }
}

describe('closing a link that is still opening', () => {
  const PEER = 'known-peer';
  const V2 = 'agent-net-node-v2';
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function setup(legacy: Partial<ConstructorParameters<typeof RoutedDeviceLinkClient>[2]> = {}, frameAuth?: DeviceLinkClientOptions['frameAuth']) {
    const sockets: FakeWs[] = [];
    const options = (url: string): DeviceLinkClientOptions => ({
      getWsUrl: () => url, getToken: async () => 'unit-test-token',
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: address => { const socket = new FakeWs(address); sockets.push(socket); return socket; },
      ...(url === OFFICIAL && frameAuth ? { frameAuth } : {}),
    });
    const client = new RoutedDeviceLinkClient(options(RELAY), undefined, {
      active: () => true, useForPeer: () => false, probeForPeer: () => true,
      primaryCapability: V2, options: options(OFFICIAL), ...legacy,
    });
    const tick = () => vi.advanceTimersByTimeAsync(1);
    client.start();
    await tick();
    for (const socket of sockets) socket.ack();
    await tick();
    const kinds = (socket: FakeWs, peer = PEER) => socket.sent.filter(frame => frame.dst === peer).map(frame => frame.kind);
    const open = async (peer = PEER) => {
      const settled = vi.fn();
      void client.openLink(peer, {}).then(value => settled('opened', value), error => settled('failed', error.code));
      await tick();
      return settled;
    };
    const accept = async (socket: FakeWs, capabilities: string[] = [], index = -1, peer = PEER) => {
      const request = socket.sent.filter(frame => frame.kind === 'link-open' && frame.dst === peer).at(index)!;
      socket.push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: request.id, src: peer,
        payload: { appVersion: '1', allowlistHash: 'unit', capabilities } });
      await tick();
    };
    return { client, tick, kinds, open, accept, sockets,
      primary: sockets.find(socket => socket.url === RELAY)!, legacy: sockets.find(socket => socket.url === OFFICIAL)! };
  }

  it.each([['an older', []], ['a newer', [V2]]] as const)('cancels the probe and tells %s peer, whose late accept opens nothing', async (_age, capabilities) => {
    const h = await setup();
    const opening = await h.open();
    h.client.closeLink(PEER, 'user');
    await h.tick();
    expect(opening.mock.calls).toEqual([['failed', 'LINK_NOT_OPEN']]);
    expect(h.kinds(h.legacy)).toEqual(['link-open', 'link-close']);
    await h.accept(h.legacy, [...capabilities]);
    expect(h.kinds(h.legacy)).toEqual(['link-open', 'link-close']);
    expect(h.kinds(h.primary)).not.toContain('link-open');
    expect(h.client.hasActiveOutboundLink(PEER)).toBe(false);
    h.client.stop();
  });

  it('does not continue on the main connection when closed between the probe and the handoff', async () => {
    let release = () => {};
    const handoff = new Promise<void>(resolve => { release = resolve; });
    const h = await setup({ openOnPrimary: async (_peer, _payload, _timeout, primary) => { await handoff; return primary(); } });
    const opening = await h.open();
    await h.accept(h.legacy, [V2]);
    h.client.closeLink(PEER, 'user');
    release();
    await h.tick();
    expect(opening.mock.calls).toEqual([['failed', 'LINK_NOT_OPEN']]);
    expect(h.kinds(h.primary)).not.toContain('link-open');
    h.client.stop();
  });

  it('passes the cancellation to a handoff that opens its own session', async () => {
    let release = () => {};
    const handoff = new Promise<void>(resolve => { release = resolve; });
    const openedSession = vi.fn();
    const h = await setup({ openOnPrimary: async (_peer, _payload, _timeout, _primary, options) => {
      await handoff;
      options?.preSend?.();
      openedSession();
      return { appVersion: '1', allowlistHash: 'session' };
    } });
    const opening = await h.open();
    await h.accept(h.legacy, [V2]);
    h.client.closeLink(PEER, 'user');
    release();
    await h.tick();
    expect(openedSession).not.toHaveBeenCalled();
    expect(opening.mock.calls).toEqual([['failed', 'LINK_NOT_OPEN']]);
    h.client.stop();
  });

  it('cancels a main connection handshake after the peer turns out to use the compatibility connection', async () => {
    const h = await setup({ probeForPeer: () => false });
    h.client.onFrame(() => {});
    const opening = await h.open();
    expect(h.kinds(h.primary)).toEqual(['link-open']);
    h.legacy.push({ v: PROTOCOL_VERSION, kind: 'link-open', id: 'incoming', src: PEER,
      payload: { controllerName: 'peer', protocolVersion: PROTOCOL_VERSION, appVersion: '1' } });
    expect(h.client.connectionFor(PEER)).toBe(h.client.legacyConnection());
    h.client.closeLink(PEER, 'user');
    await h.tick();
    expect(opening.mock.calls).toEqual([['failed', 'LINK_NOT_OPEN']]);
    await h.accept(h.primary);
    expect(h.client.hasActiveOutboundLink(PEER)).toBe(false);
    h.client.stop();
  });

  it('lets a reopen succeed and ignores the accept of the closed attempt', async () => {
    const h = await setup();
    const closed = await h.open();
    h.client.closeLink(PEER, 'user');
    const reopened = await h.open();
    await h.accept(h.legacy, [], 0);
    expect(closed.mock.calls).toEqual([['failed', 'LINK_NOT_OPEN']]);
    expect(reopened).not.toHaveBeenCalled();
    await h.accept(h.legacy);
    expect(reopened.mock.calls).toEqual([['opened', expect.objectContaining({ allowlistHash: 'unit' })]]);
    expect(h.client.hasActiveOutboundLink(PEER)).toBe(true);
    h.client.closeLink(PEER, 'user');
    expect(h.kinds(h.legacy)).toEqual(['link-open', 'link-close', 'link-open', 'link-close']);
    h.client.stop();
  });

  it('leaves other peers and the control session the peer holds on the same connection alone', async () => {
    const h = await setup({ useForPeer: () => true });
    h.client.onFrame(frame => {
      if (frame.kind === 'link-open') h.client.sendLinkAccept(frame.src!, frame.id!, { appVersion: '1', allowlistHash: 'unit' });
    });
    h.legacy.push({ v: PROTOCOL_VERSION, kind: 'link-open', id: 'incoming', src: PEER,
      payload: { controllerName: 'peer', protocolVersion: PROTOCOL_VERSION, appVersion: '1', capabilities: [V2] } });
    const inbound = h.client.legacyConnection()!.getInboundSessionToken(PEER);
    expect(inbound).toBeDefined();
    const other = await h.open('other-peer');
    const opening = await h.open();
    h.client.closeLink(PEER, 'user');
    await h.tick();
    expect(opening.mock.calls).toEqual([['failed', 'LINK_NOT_OPEN']]);
    expect(h.client.legacyConnection()!.getInboundSessionToken(PEER)).toBe(inbound);
    expect(h.kinds(h.legacy)).not.toContain('link-close');
    await h.accept(h.legacy, [], -1, 'other-peer');
    expect(other.mock.calls).toEqual([['opened', expect.anything()]]);
    expect(h.client.hasActiveOutboundLink('other-peer')).toBe(true);
    h.client.stop();
  });

  it.each(['primary', 'legacy'] as const)('keeps only the connection carrying the inbound control session open (%s)', async (carrier) => {
    const h = await setup({ probeForPeer: () => false });
    const inbound = (socket: FakeWs, id: string) => socket.push({ v: PROTOCOL_VERSION, kind: 'link-open', id, src: PEER,
      payload: { controllerName: 'peer', protocolVersion: PROTOCOL_VERSION, appVersion: '1' } });
    h.client.onFrame(frame => {
      if (frame.kind === 'link-open' && frame.id === 'accepted') h.client.sendLinkAccept(PEER, 'accepted', { appVersion: '1', allowlistHash: 'unit' });
    });
    if (carrier === 'primary') inbound(h.primary, 'accepted');
    const inboundToken = () => carrier === 'primary'
      ? DeviceLinkClient.prototype.getInboundSessionToken.call(h.client, PEER)
      : h.client.legacyConnection()!.getInboundSessionToken(PEER);
    const opening = await h.open();
    inbound(h.legacy, carrier === 'legacy' ? 'accepted' : 'unanswered');
    expect(h.kinds(h.primary)).toContain('link-open');
    expect(h.client.connectionFor(PEER)).toBe(h.client.legacyConnection());
    const token = inboundToken();
    expect(token).toBeDefined();
    h.client.closeLink(PEER, 'user', 'outbound');
    await h.tick();
    expect(opening.mock.calls).toEqual([['failed', 'LINK_NOT_OPEN']]);
    expect(inboundToken()).toBe(token);
    expect(h.kinds(h.primary).includes('link-close')).toBe(carrier === 'legacy');
    expect(h.kinds(h.legacy).includes('link-close')).toBe(carrier === 'primary');
    h.client.stop();
  });

  it.each(['probe', 'main connection', 'handoff'] as const)('writes nothing when closed during an asynchronous send check (%s)', async (stage) => {
    const h = await setup({ probeForPeer: () => stage !== 'main connection' });
    const checks: Array<() => void> = [];
    const settled = vi.fn();
    const options = { preSend: () => {}, preSendAsync: () => new Promise<void>(resolve => { checks.push(resolve); }) };
    void h.client.openLink(PEER, {}, undefined, options).then(() => settled('opened'), error => settled(error.code));
    await h.tick();
    const approve = async () => { for (const check of checks.splice(0)) check(); await h.tick(); };
    if (stage === 'handoff') {
      for (let i = 0; i < 5 && !h.kinds(h.legacy).includes('link-open'); i++) await approve();
      await h.accept(h.legacy, [V2]);
    }
    expect(checks).toHaveLength(1);
    const opens = () => [...h.kinds(h.primary), ...h.kinds(h.legacy)].filter(kind => kind === 'link-open').length;
    const before = opens();
    h.client.closeLink(PEER, 'user');
    for (let i = 0; i < 5; i++) await approve();
    expect(settled.mock.calls).toEqual([['LINK_NOT_OPEN']]);
    expect(opens()).toBe(before);
    expect(h.client.hasActiveOutboundLink(PEER)).toBe(false);
    h.client.stop();
  });

  it('keeps a newer main connection link in place when a closed probe is accepted late', async () => {
    let probing = true;
    const h = await setup({ probeForPeer: () => probing });
    h.client.onFrame(() => {});
    await h.open();
    h.client.closeLink(PEER, 'user');
    probing = false;
    const reopened = await h.open();
    await h.accept(h.primary, [V2]);
    expect(reopened.mock.calls[0]?.[0]).toBe('opened');
    expect(h.client.connectionFor(PEER)).toBe(h.client);
    await h.accept(h.legacy, []);
    expect.soft(h.client.connectionFor(PEER)).toBe(h.client);
    h.client.closeLink(PEER, 'user');
    await h.tick();
    expect.soft(h.kinds(h.primary)).toContain('link-close');
    expect.soft(h.client.hasActiveOutboundLink(PEER)).toBe(false);
    h.client.stop();
  });

  it('keeps the inbound control session when the outbound direction is closed during an asynchronous send check', async () => {
    const h = await setup({ probeForPeer: () => false });
    h.client.onFrame(frame => { if (frame.kind === 'link-open') h.client.sendLinkAccept(PEER, frame.id!, { appVersion: '1', allowlistHash: 'unit' }); });
    h.primary.push({ v: PROTOCOL_VERSION, kind: 'link-open', id: 'inbound', src: PEER,
      payload: { controllerName: 'peer', protocolVersion: PROTOCOL_VERSION, appVersion: '1' } });
    await h.tick();
    const token = h.client.getInboundSessionToken(PEER);
    expect(token).toBeDefined();
    void h.client.openLink(PEER, {}, undefined, { preSend: () => {}, preSendAsync: () => new Promise<void>(() => {}) }).catch(() => {});
    await h.tick();
    h.client.closeLink(PEER, 'user', 'outbound');
    await h.tick();
    expect.soft(h.client.getInboundSessionToken(PEER)).toBe(token);
    expect.soft(h.kinds(h.primary)).not.toContain('link-close');
    h.client.stop();
  });

  it('keeps the attempt when only the inbound direction is closed', async () => {
    const h = await setup();
    const opening = await h.open();
    h.client.closeLink(PEER, 'user', 'inbound');
    await h.accept(h.legacy);
    expect(opening.mock.calls).toEqual([['opened', expect.anything()]]);
    h.client.stop();
  });

  it('keeps the route when a probe that timed out is accepted late', async () => {
    let probing = true;
    const h = await setup({ probeForPeer: () => probing });
    h.client.onFrame(() => {});
    const timedOut = vi.fn();
    void h.client.openLink(PEER, {}, 50).catch(error => timedOut(error.code));
    await vi.advanceTimersByTimeAsync(60);
    expect(timedOut.mock.calls).toEqual([['INVOKE_TIMEOUT']]);
    probing = false;
    const reopened = await h.open();
    await h.accept(h.primary, [V2]);
    expect(reopened.mock.calls[0]?.[0]).toBe('opened');
    await h.accept(h.legacy, [], 0);
    expect(h.client.connectionFor(PEER)).toBe(h.client);
    h.client.stop();
  });

  it.each(['unanswered', 'accepted'] as const)('closes an established compatibility link after the peer moved with its %s request', async (inbound) => {
    const h = await setup();
    h.client.onFrame(frame => {
      if (frame.kind === 'link-open' && inbound === 'accepted') h.client.sendLinkAccept(PEER, frame.id!, { appVersion: '1', allowlistHash: 'unit' });
    });
    const opened = await h.open();
    await h.accept(h.legacy);
    expect(opened.mock.calls[0]?.[0]).toBe('opened');
    h.primary.push({ v: PROTOCOL_VERSION, kind: 'link-open', id: 'inbound', src: PEER, payload: {
      controllerName: 'peer', protocolVersion: PROTOCOL_VERSION, appVersion: '2', capabilities: [V2] } });
    await h.tick();
    expect(h.client.connectionFor(PEER)).toBe(h.client);
    const token = h.client.getInboundSessionToken(PEER);
    h.client.closeLink(PEER, 'user', 'outbound');
    await h.tick();
    expect(h.kinds(h.legacy)).toEqual(['link-open', 'link-close']);
    expect(h.kinds(h.primary)).toEqual([inbound === 'accepted' ? 'link-accept' : 'link-close']);
    expect(h.client.hasActiveOutboundLink(PEER)).toBe(false);
    expect(h.client.getInboundSessionToken(PEER)).toBe(token);
    h.client.stop();
  });

  it.each(['an unsent attempt', 'a timeout cleanup'] as const)('leaves the other connection alone for %s', async (cause) => {
    const h = await setup({ probeForPeer: () => false });
    h.client.onFrame(() => {});
    if (cause === 'an unsent attempt') void h.client.openLink(PEER, {}, undefined, { preSendAsync: () => new Promise<void>(() => {}) }).catch(() => {});
    else await h.open();
    await h.tick();
    h.legacy.push({ v: PROTOCOL_VERSION, kind: 'link-open', id: 'incoming', src: PEER,
      payload: { controllerName: 'peer', protocolVersion: PROTOCOL_VERSION, appVersion: '1' } });
    expect(h.client.connectionFor(PEER)).toBe(h.client.legacyConnection());
    h.client.closeLink(PEER, cause === 'an unsent attempt' ? 'user' : 'transport-timeout', 'outbound');
    await h.tick();
    expect(h.kinds(h.primary)).not.toContain('link-close');
    h.client.stop();
  });

  it('fails a concurrent attempt still waiting for its accept when another attempt moves to the main connection', async () => {
    const h = await setup();
    const first = await h.open();
    const second = await h.open();
    await h.accept(h.legacy, [V2], 0);
    expect(second.mock.calls).toEqual([['failed', 'LINK_NOT_OPEN']]);
    await h.accept(h.primary, [V2]);
    expect(first.mock.calls).toEqual([['opened', expect.anything()]]);
    expect(h.kinds(h.primary).filter(kind => kind === 'link-open')).toHaveLength(1);
    h.client.stop();
  });

  it('settles a concurrent attempt within its own time limit when the move comes late', async () => {
    const h = await setup();
    await h.open();
    const startedAt = Date.now();
    const settled = vi.fn();
    void h.client.openLink(PEER, {}, 1_000).catch(error => settled(error.code, Date.now() - startedAt));
    await vi.advanceTimersByTimeAsync(990);
    await h.accept(h.legacy, [V2], 0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(settled.mock.calls[0]![0]).toBe('LINK_NOT_OPEN');
    expect(settled.mock.calls[0]![1]).toBeLessThanOrEqual(1_000);
    expect(new Set(h.primary.sent.filter(frame => frame.kind === 'link-open').map(frame => frame.id)).size).toBe(1);
    h.client.stop();
  });

  it('lets a concurrent attempt still in its send check continue and moves it on its own accept', async () => {
    const h = await setup();
    let approve = () => {};
    const first = await h.open();
    const second = vi.fn();
    void h.client.openLink(PEER, {}, undefined, { preSendAsync: () => new Promise<void>(resolve => { approve = resolve; }) })
      .then(() => second('opened'), error => second(error.code));
    await h.tick();
    await h.accept(h.legacy, [V2], 0);
    await h.accept(h.primary, [V2]);
    expect(first.mock.calls).toEqual([['opened', expect.anything()]]);
    expect(second).not.toHaveBeenCalled();
    approve();
    await h.tick();
    expect(h.kinds(h.legacy).filter(kind => kind === 'link-open')).toHaveLength(2);
    await h.accept(h.legacy, [V2]);
    for (let i = 0; i < 3; i++) { approve(); await h.tick(); }
    await h.accept(h.primary, [V2]);
    expect(second.mock.calls).toEqual([['opened']]);
    h.client.stop();
  });

  it.each(['main', 'compatibility'] as const)('keeps an attempt still in its send check on the %s connection when a program cleanup asks for it', async (route) => {
    const h = await setup(route === 'main' ? { probeForPeer: () => false } : { useForPeer: () => true });
    let approve = () => {};
    const settled = vi.fn();
    void h.client.openLink(PEER, {}, undefined, { preSendAsync: () => new Promise<void>(resolve => { approve = resolve; }) })
      .then(() => settled('opened'), error => settled(error.code));
    await h.tick();
    h.client.closeLink(PEER, 'user', 'outbound', undefined, { keepUnsentOpenings: true });
    approve();
    await h.tick();
    await h.accept(route === 'main' ? h.primary : h.legacy);
    expect(settled.mock.calls).toEqual([['opened']]);
    h.client.stop();
  });

  it.each(['during the move', 'after the move'] as const)('cancels a concurrent attempt still in its send check when the user closes %s', async (moment) => {
    let onMove = () => {};
    const h = await setup({ openOnPrimary: async (_peer, _payload, _timeout, primary) => { onMove(); return primary(); } });
    if (moment === 'during the move') onMove = () => h.client.closeLink(PEER, 'user');
    let approve = () => {};
    const first = await h.open();
    const second = vi.fn();
    void h.client.openLink(PEER, {}, undefined, { preSendAsync: () => new Promise<void>(resolve => { approve = resolve; }) })
      .then(() => second('opened'), error => second(error.code));
    await h.tick();
    await h.accept(h.legacy, [V2], 0);
    if (moment === 'after the move') h.client.closeLink(PEER, 'user');
    for (let i = 0; i < 5; i++) { approve(); await h.tick(); }
    expect(first.mock.calls).toEqual([['failed', 'LINK_NOT_OPEN']]);
    expect(second.mock.calls).toEqual([['LINK_NOT_OPEN']]);
    expect(h.kinds(h.legacy).filter(kind => kind === 'link-open')).toHaveLength(1);
    expect(h.client.hasActiveOutboundLink(PEER)).toBe(false);
    h.client.stop();
  });

  it('opens the main connection only once when a timeout cleanup crosses the move', async () => {
    const primaryOpens: number[] = [];
    for (let microtasks = 0; microtasks < 12; microtasks++) {
      const h = await setup();
      await h.open();
      const second = await h.open();
      const request = h.legacy.sent.find(frame => frame.kind === 'link-open')!;
      h.legacy.push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: request.id, src: PEER,
        payload: { appVersion: '1', allowlistHash: 'unit', capabilities: [V2] } });
      for (let i = 0; i < microtasks; i++) await Promise.resolve();
      h.client.legacyConnection()!.closeLink(PEER, 'transport-timeout', 'outbound');
      await h.tick();
      expect(second.mock.calls).toEqual([['failed', 'LINK_NOT_OPEN']]);
      primaryOpens.push(h.kinds(h.primary).filter(kind => kind === 'link-open').length);
      h.client.stop();
    }
    expect(primaryOpens).toEqual(Array.from({ length: 12 }, () => 1));
  });

  it.each([
    ['timed out', 'INVOKE_TIMEOUT'], ['was refused', 'ACCESS_REVOKED'], ['found remote control off', 'REMOTE_DISABLED'], ['was closed by the peer', 'LINK_NOT_OPEN'],
  ] as const)('fails a concurrent attempt that %s just before the move without trying the main connection', async (cause, code) => {
    let beforeMove = 0;
    for (let microtasks = 0; microtasks < 12; microtasks++) {
      let handoffs = 0;
      const h = await setup({ openOnPrimary: async () => { handoffs++; return { appVersion: '1', allowlistHash: 'main' }; } });
      await h.open();
      const second = vi.fn();
      void h.client.openLink(PEER, {}, 50).then(() => second('opened'), error => second('failed', error.code));
      await vi.advanceTimersByTimeAsync(49);
      const request = h.legacy.sent.find(frame => frame.kind === 'link-open')!;
      h.legacy.push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: request.id, src: PEER,
        payload: { appVersion: '1', allowlistHash: 'unit', capabilities: [V2] } });
      for (let i = 0; i < microtasks; i++) await Promise.resolve();
      const moved = h.kinds(h.legacy).includes('link-close');
      if (cause === 'timed out') vi.advanceTimersByTime(1);
      else h.legacy.push({ v: PROTOCOL_VERSION, kind: 'link-close', src: PEER, payload: {
        reason: cause === 'was refused' ? 'revoked' : cause === 'found remote control off' ? 'toggle-off' : 'user' } });
      await h.tick();
      if (!moved) {
        beforeMove++;
        expect(second.mock.calls).toEqual([['failed', code]]);
        expect(handoffs).toBe(1);
      }
      h.client.stop();
    }
    expect(beforeMove).toBeGreaterThan(1);
  });

  it.each(['LINK_NOT_OPEN', 'REMOTE_DISABLED'] as const)('passes on the %s error of a send check that fails after the move', async (code) => {
    let handoffs = 0;
    const h = await setup({ openOnPrimary: async () => { handoffs++; return { appVersion: '1', allowlistHash: 'main' }; } });
    let refuse = (_error: Error) => {};
    const checks = vi.fn(() => new Promise<void>((_resolve, reject) => { refuse = reject; }));
    await h.open();
    const failure = vi.fn();
    void h.client.openLink(PEER, {}, undefined, { preSendAsync: checks }).catch(failure);
    await h.tick();
    await h.accept(h.legacy, [V2], 0);
    const error = new DeviceLinkError(code, 'send check refused');
    refuse(error);
    await h.tick();
    expect(failure.mock.calls).toEqual([[error]]);
    expect(checks).toHaveBeenCalledTimes(1);
    expect(handoffs).toBe(1);
    h.client.stop();
  });

  it('fails a concurrent attempt still queued for the relay challenge when another attempt moves', async () => {
    let challenge: 'ready' | 'needed' = 'ready';
    const session = {};
    const h = await setup({}, () => ({ sign: () => ({ signature: 'unit' }), verify: () => true, peerChallenge: { session, state: () => challenge } }) as never);
    const first = await h.open();
    challenge = 'needed';
    const second = await h.open();
    expect(h.kinds(h.legacy).filter(kind => kind === 'link-open')).toHaveLength(1);
    await h.accept(h.legacy, [V2], 0);
    expect(second.mock.calls).toEqual([['failed', 'LINK_NOT_OPEN']]);
    await h.accept(h.primary, [V2]);
    expect(first.mock.calls).toEqual([['opened', expect.anything()]]);
    h.client.stop();
  });

  it('passes on the error of a send check whose own link to another peer was closed after the move', async () => {
    let handoffs = 0;
    const h = await setup({ openOnPrimary: async () => { handoffs++; return { appVersion: '1', allowlistHash: 'main' }; } });
    await h.open();
    const settled = vi.fn();
    const check = vi.fn(async () => { await h.client.openLink('other-peer', {}); });
    void h.client.openLink(PEER, {}, undefined, { preSendAsync: check }).then(() => settled('opened'), error => settled(error.code));
    await h.tick();
    await h.accept(h.legacy, [V2], 0);
    h.client.closeLink('other-peer', 'user');
    await h.tick();
    expect(settled.mock.calls).toEqual([['LINK_NOT_OPEN']]);
    expect(check).toHaveBeenCalledTimes(1);
    expect(handoffs).toBe(1);
    h.client.stop();
  });

  it('routes a kept attempt afresh when the client restarted before its send check finished', async () => {
    const h = await setup({ useForPeer: () => true });
    let approve = () => {};
    await h.open();
    const settled = vi.fn();
    void h.client.openLink(PEER, {}, undefined, { preSendAsync: () => new Promise<void>(resolve => { approve = resolve; }) })
      .then(() => settled('opened'), error => settled(error.code));
    await h.tick();
    await h.accept(h.legacy, [V2], 0);
    h.client.stop();
    const restarted = h.sockets.length;
    h.client.start();
    await h.tick();
    for (const socket of h.sockets.slice(restarted)) socket.ack();
    await h.tick();
    for (let i = 0; i < 5; i++) { approve(); await h.tick(); }
    const legacy = h.sockets.slice(restarted).find(socket => socket.url === OFFICIAL)!;
    const primary = h.sockets.slice(restarted).find(socket => socket.url === RELAY)!;
    expect(h.kinds(primary)).not.toContain('link-open');
    await h.accept(legacy);
    expect(settled.mock.calls).toEqual([['opened']]);
    expect(h.client.connectionFor(PEER)).toBe(h.client.legacyConnection());
    h.client.stop();
  });

  it('still cancels both attempts when the user closes the link during the move', async () => {
    const h = await setup();
    const first = await h.open();
    const second = await h.open();
    await h.accept(h.legacy, [V2], 0);
    h.client.closeLink(PEER, 'user');
    await h.tick();
    expect(first.mock.calls).toEqual([['failed', 'LINK_NOT_OPEN']]);
    expect(second.mock.calls).toEqual([['failed', 'LINK_NOT_OPEN']]);
    expect(h.client.hasActiveOutboundLink(PEER)).toBe(false);
    h.client.stop();
  });

  it('does not cancel another accepted attempt while cleaning up the compatibility connection', async () => {
    const h = await setup();
    const first = await h.open();
    const second = await h.open();
    const requests = h.legacy.sent.filter(frame => frame.kind === 'link-open');
    expect(requests).toHaveLength(2);
    for (const request of requests) h.legacy.push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: request.id, src: PEER,
      payload: { appVersion: '1', allowlistHash: 'unit', capabilities: [V2] } });
    await h.tick();
    for (const request of h.primary.sent.filter(frame => frame.kind === 'link-open')) h.primary.push({
      v: PROTOCOL_VERSION, kind: 'link-accept', id: request.id, src: PEER, payload: { appVersion: '1', allowlistHash: 'main', capabilities: [V2] } });
    await h.tick();
    expect(first.mock.calls).toEqual([['opened', expect.objectContaining({ allowlistHash: 'main' })]]);
    expect(second.mock.calls).toEqual([['opened', expect.objectContaining({ allowlistHash: 'main' })]]);
    h.client.stop();
  });
});

describe('closing a single connection that is still opening', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([undefined, 'outbound'] as const)('tells the controlled peer once and ends its unanswered request (direction %s)', async (direction) => {
    const sockets: Record<string, FakeWs> = {};
    const tick = () => vi.advanceTimersByTimeAsync(1);
    const connect = async (self: string, other: string) => {
      const socket = sockets[self] = new FakeWs(RELAY);
      const write = socket.send.bind(socket);
      socket.send = data => {
        write(data);
        const frame = JSON.parse(data) as Envelope;
        if (frame.dst === other) queueMicrotask(() => sockets[other]?.push({ ...frame, src: self }));
      };
      const client = new DeviceLinkClient({
        getWsUrl: () => RELAY, getToken: async () => 'unit-test-token', createWebSocket: () => socket,
        getHello: () => ({ deviceName: self, platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      });
      client.start();
      await tick();
      socket.emit('open');
      socket.push({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: self, userId: 'u1', capabilities: [] } });
      await tick();
      return client;
    };
    const offer = { controllerName: 'peer', protocolVersion: PROTOCOL_VERSION, appVersion: '1' };
    const near = await connect('near', 'far');
    const far = await connect('far', 'near');
    near.onFrame(() => {});
    const closed = vi.fn();
    far.onFrame(frame => {
      if (frame.kind === 'link-open') far.sendLinkAccept('near', frame.id!, { appVersion: '1', allowlistHash: 'unit' });
      if (frame.kind === 'link-close') closed((frame.payload as { reason?: string }).reason);
    });
    const controlled = vi.fn();
    void near.openLink('far', offer).then(() => controlled('opened'), error => controlled(error.code));
    await tick();
    expect(controlled.mock.calls).toEqual([['opened']]);
    expect(far.getInboundSessionToken('near')).toBeDefined();
    const reverse = vi.fn();
    void far.openLink('near', offer).then(() => reverse('opened'), error => reverse(error.code));
    await tick();
    expect(reverse).not.toHaveBeenCalled();
    near.closeLink('far', 'user', direction);
    await tick();
    expect(sockets.near!.sent.filter(frame => frame.kind === 'link-close')).toHaveLength(1);
    expect(closed.mock.calls).toEqual([['user']]);
    expect(far.getInboundSessionToken('near')).toBeUndefined();
    expect(reverse.mock.calls).toEqual([['LINK_NOT_OPEN']]);
    near.stop();
    far.stop();
  });

  it.each([undefined, 'outbound'] as const)('lets an attempt still in its send check continue after a timeout cleanup (direction %s)', async (direction) => {
    const socket = new FakeWs(RELAY);
    const client = new DeviceLinkClient({
      getWsUrl: () => RELAY, getToken: async () => 'unit-test-token', createWebSocket: () => socket,
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
    });
    const tick = () => vi.advanceTimersByTimeAsync(1);
    client.start();
    await tick();
    socket.ack();
    await tick();
    let approve = () => {};
    const settled = vi.fn();
    void client.openLink('peer', {}, undefined, { preSendAsync: () => new Promise<void>(resolve => { approve = resolve; }) })
      .then(() => settled('opened'), error => settled(error.code));
    await tick();
    client.closeLink('peer', 'transport-timeout', direction);
    for (let i = 0; i < 3; i++) { approve(); await tick(); }
    const request = socket.sent.find(frame => frame.kind === 'link-open');
    expect(request).toBeDefined();
    socket.push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: request!.id, src: 'peer', payload: { appVersion: '1', allowlistHash: 'unit' } });
    await tick();
    expect(settled.mock.calls).toEqual([['opened']]);
    client.stop();
  });

  it.each([['an ordinary open', false], ['coalesced opens', true]] as const)('fails %s when the user closes after the accept arrived but before the caller resumes', async (_kind, coalesceControllerOpens) => {
    const socket = new FakeWs(RELAY);
    const client = new DeviceLinkClient({
      getWsUrl: () => RELAY, getToken: async () => 'unit-test-token', createWebSocket: () => socket, coalesceControllerOpens,
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
    });
    const tick = () => vi.advanceTimersByTimeAsync(1);
    client.start();
    await tick();
    socket.ack();
    await tick();
    const settled = vi.fn();
    const attempts = coalesceControllerOpens ? 2 : 1;
    for (let i = 0; i < attempts; i++) {
      void client.openLink('peer', { controllerName: 'unit' }).then(() => settled('opened'), error => settled(error.code));
    }
    await tick();
    const opens = socket.sent.filter(frame => frame.kind === 'link-open');
    expect(opens).toHaveLength(1);
    socket.push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: opens[0]!.id, src: 'peer', payload: { appVersion: '1', allowlistHash: 'unit' } });
    expect(client.hasActiveOutboundLink('peer')).toBe(true);
    expect(settled).not.toHaveBeenCalled();
    client.closeLink('peer', 'user');
    await tick();
    expect(settled.mock.calls).toEqual(Array.from({ length: attempts }, () => ['LINK_NOT_OPEN']));
    expect(client.hasActiveOutboundLink('peer')).toBe(false);
    expect(socket.sent.filter(frame => frame.kind === 'link-close')).toHaveLength(1);
    client.stop();
  });

  it('writes nothing after an asynchronous send check was closed, and lets a reopen through', async () => {
    const socket = new FakeWs(RELAY);
    const client = new DeviceLinkClient({
      getWsUrl: () => RELAY, getToken: async () => 'unit-test-token', createWebSocket: () => socket,
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
    });
    const tick = () => vi.advanceTimersByTimeAsync(1);
    client.start();
    await tick();
    socket.ack();
    await tick();
    let approve = () => {};
    const settled = vi.fn();
    void client.openLink('peer', {}, undefined, { preSendAsync: () => new Promise<void>(resolve => { approve = resolve; }) })
      .then(() => settled('opened'), error => settled(error.code));
    client.closeLink('peer', 'user', 'outbound');
    const reopened = client.openLink('peer', { controllerName: 'again' });
    approve();
    await tick();
    expect(settled.mock.calls).toEqual([['LINK_NOT_OPEN']]);
    const opens = socket.sent.filter(frame => frame.kind === 'link-open');
    expect(opens.map(frame => (frame.payload as { controllerName?: string }).controllerName)).toEqual(['again']);
    socket.push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: opens[0]!.id, src: 'peer', payload: { appVersion: '1', allowlistHash: 'unit' } });
    await expect(reopened).resolves.toMatchObject({ allowlistHash: 'unit' });
    expect(client.hasOutboundControl('peer')).toBe(true);
    client.stop();
  });
});
