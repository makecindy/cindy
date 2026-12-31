import { PROTOCOL_VERSION, RoutedDeviceLinkClient, type DeviceLinkClientOptions, type Envelope, type WsLike } from '@cindy/device-link';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentNetSessionLinks, agentNetSessionLane, type AgentNetSessionLinksOptions } from '../session/sessionLinks.js';
import { SessionPeer } from '../session/peer.js';
import type { SessionLane } from '../session/lanes.js';
import { routeSessionPeers, type RouteSessionPeersOptions } from '../session/sessionRouting.js';

const PEER = 'known-peer';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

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
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function setup(extra: Partial<AgentNetSessionLinksOptions> = {}, routeOptions?: RouteSessionPeersOptions) {
  const sockets: FakeWs[] = [];
  const options = (url: string): DeviceLinkClientOptions => ({
    getWsUrl: () => url, getToken: async () => 'unit-test-token', logger: quiet,
    getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
    createWebSocket: address => { const socket = new FakeWs(address); sockets.push(socket); return socket; },
  });
  const routed = new RoutedDeviceLinkClient(options('ws://main'), undefined, {
    active: () => true, useForPeer: () => false, probeForPeer: () => true,
    primaryCapability: 'agent-net-node-v2', options: options('ws://compatibility'),
  });
  let session: SessionPeer | null = null;
  const links = new AgentNetSessionLinks({
    session: () => session, connectionEpoch: () => 1, selfDeviceId: () => 'dev-self', log: quiet,
    transferCodec: {} as AgentNetSessionLinksOptions['transferCodec'],
    ...extra,
  });
  links.onFrame(() => {});
  const router = routeSessionPeers(routed, links, undefined, routeOptions);
  const tick = () => vi.advanceTimersByTimeAsync(1);
  router.start();
  await tick();
  for (const socket of sockets) {
    socket.emit('open');
    socket.push({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'dev-self', userId: 'u1', capabilities: [] } });
  }
  await tick();
  const closed = vi.fn();
  const connectSession = (farHandlers?: ReturnType<AgentNetSessionLinks['handlers']>) => {
    const receivers: Partial<Record<'near' | 'far', (lane: SessionLane, data: Uint8Array) => void>> = {};
    const wire = (from: 'near' | 'far', to: 'near' | 'far') => ({
      write: (lane: SessionLane, data: Uint8Array) => { const copy = data.slice(); queueMicrotask(() => receivers[to]?.(lane, copy)); },
      get bufferedAmount() { return 0; },
      onData: (receive: (lane: SessionLane, data: Uint8Array) => void) => { receivers[from] = receive; },
    });
    const far: SessionPeer = new SessionPeer({ wire: wire('far', 'near'), laneFor: agentNetSessionLane,
      ...(farHandlers ?? { onOpen: id => { far.accept(id, { appVersion: '1', allowlistHash: 'session' }); }, onClose: closed }) });
    const near = session = new SessionPeer({ wire: wire('near', 'far'), laneFor: agentNetSessionLane, ...links.handlers(PEER) });
    return Object.assign(() => { near.dispose('DEVICE_OFFLINE'); far.dispose('DEVICE_OFFLINE'); session = null; }, { far });
  };
  const compatibility = sockets.find(socket => socket.url === 'ws://compatibility')!;
  const kinds = () => compatibility.sent.filter(frame => frame.dst === PEER).map(frame => frame.kind);
  const open = async () => {
    const settled = vi.fn();
    void router.openLink(PEER, {}).then(() => settled('opened'), error => settled(error.code));
    await tick();
    return settled;
  };
  const acceptLate = async () => {
    compatibility.push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: compatibility.sent.find(frame => frame.kind === 'link-open')!.id, src: PEER,
      payload: { appVersion: '1', allowlistHash: 'unit', capabilities: [] } });
    await tick();
  };
  return { router, links, closed, connectSession, kinds, open, acceptLate, tick };
}

it('closes a compatibility handshake that replaced a lost session', async () => {
  const h = await setup();
  const loseSession = h.connectSession();
  expect((await h.open()).mock.calls).toEqual([['opened']]);
  expect(h.links.ownsOutbound(PEER)).toBe(true);
  loseSession();
  await h.tick();
  expect(h.links.needsLinkRecovery(PEER)).toBe(true);
  const opening = await h.open();
  expect(h.kinds()).toEqual(['link-open']);
  h.router.closeLink(PEER, 'user');
  await h.tick();
  expect(opening.mock.calls).toEqual([['LINK_NOT_OPEN']]);
  expect(h.kinds()).toEqual(['link-open', 'link-close']);
  await h.acceptLate();
  expect(h.router.hasActiveOutboundLink!(PEER)).toBe(false);
  h.router.stop();
});

it('closes a compatibility handshake still pending after another caller opened a session', async () => {
  const h = await setup();
  const probing = await h.open();
  h.connectSession();
  expect((await h.open()).mock.calls).toEqual([['opened']]);
  expect(probing).not.toHaveBeenCalled();
  h.router.closeLink(PEER, 'user');
  await h.tick();
  expect(probing.mock.calls).toEqual([['LINK_NOT_OPEN']]);
  expect(h.kinds()).toEqual(['link-open', 'link-close']);
  await h.acceptLate();
  expect(h.router.hasActiveOutboundLink!(PEER)).toBe(false);
  h.router.stop();
});

it.each(['arrives', 'times out'] as const)('opens nothing when closed while waiting for a session that %s', async (outcome) => {
  const h = await setup({ connectedAt: () => performance.now() - 1, rttMs: () => 10 });
  const opening = await h.open();
  expect(h.kinds()).toEqual([]);
  expect(opening).not.toHaveBeenCalled();
  h.router.closeLink(PEER, 'user');
  if (outcome === 'arrives') h.connectSession();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(opening.mock.calls).toEqual([['LINK_NOT_OPEN']]);
  expect(h.kinds()).not.toContain('link-open');
  expect(h.links.ownsOutbound(PEER)).toBe(false);
  h.router.stop();
});

it('does not finish a session handoff for an attempt closed right after its accept', async () => {
  const onSessionHandoff = vi.fn();
  const h = await setup({}, { onSessionHandoff });
  await h.open();
  await h.acceptLate();
  h.connectSession();
  const openLink = h.links.openLink.bind(h.links);
  let reopened: Promise<unknown> | undefined;
  vi.spyOn(h.links, 'openLink').mockImplementationOnce(async (...args) => {
    const accepted = await openLink(...args);
    h.router.closeLink(PEER, 'user');
    reopened = h.router.openLink(PEER, {}).catch(error => error);
    return accepted;
  });
  const closed = await h.open();
  await reopened;
  expect(closed.mock.calls).toEqual([['LINK_NOT_OPEN']]);
  expect(h.links.ownsOutbound(PEER)).toBe(true);
  expect(onSessionHandoff).not.toHaveBeenCalled();
  h.router.stop();
});

it.each([true, false])('keeps an attempt still waiting for a session only when the closing program asks for it (%s)', async (keepUnsentOpenings) => {
  const h = await setup({ connectedAt: () => performance.now() - 1, rttMs: () => 10 });
  const opening = await h.open();
  expect(h.kinds()).toEqual([]);
  h.router.closeLink(PEER, 'user', 'outbound', undefined, { keepUnsentOpenings });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.kinds().includes('link-open')).toBe(keepUnsentOpenings);
  if (keepUnsentOpenings) await h.acceptLate();
  expect(opening.mock.calls).toEqual([[keepUnsentOpenings ? 'opened' : 'LINK_NOT_OPEN']]);
  h.router.stop();
});

it.each([true, false])('keeps an attempt still in its send check only when the closing program asks for it (%s)', async (keepUnsentOpenings) => {
  const h = await setup();
  let approve = () => {};
  const settled = vi.fn();
  void h.router.openLink(PEER, {}, undefined, { preSendAsync: () => new Promise<void>(resolve => { approve = resolve; }) })
    .then(() => settled('opened'), error => settled(error.code));
  await h.tick();
  h.router.closeLink(PEER, 'user', 'outbound', undefined, { keepUnsentOpenings });
  approve();
  await h.tick();
  expect(h.kinds().includes('link-open')).toBe(keepUnsentOpenings);
  if (keepUnsentOpenings) await h.acceptLate();
  expect(settled.mock.calls).toEqual([[keepUnsentOpenings ? 'opened' : 'LINK_NOT_OPEN']]);
  h.router.stop();
});

it('tells the controlled peer once and ends its unanswered request on a session', async () => {
  const h = await setup();
  let far: SessionPeer | null = null;
  const farLinks = new AgentNetSessionLinks({
    session: () => far, connectionEpoch: () => 1, selfDeviceId: () => PEER, log: quiet,
    transferCodec: {} as AgentNetSessionLinksOptions['transferCodec'],
  });
  const closed = vi.fn();
  farLinks.onFrame(frame => {
    if (frame.kind === 'link-open') farLinks.sendLinkAccept('dev-self', frame.id!, { appVersion: '1', allowlistHash: 'unit' });
    if (frame.kind === 'link-close') closed((frame.payload as { reason?: string }).reason);
  });
  far = h.connectSession(farLinks.handlers('dev-self')).far;
  expect((await h.open()).mock.calls).toEqual([['opened']]);
  expect(farLinks.ownsInbound('dev-self')).toBe(true);
  const reverse = vi.fn();
  void farLinks.openLink('dev-self', {}).then(() => reverse('opened'), error => reverse(error.code));
  await h.tick();
  expect(reverse).not.toHaveBeenCalled();
  expect(h.links.ownsInbound(PEER)).toBe(true);
  h.router.closeLink(PEER, 'user');
  await h.tick();
  expect(closed.mock.calls).toEqual([['user']]);
  expect(farLinks.ownsInbound('dev-self')).toBe(false);
  expect(reverse.mock.calls).toEqual([['LINK_NOT_OPEN']]);
  expect(h.links.ownsOutbound(PEER)).toBe(false);
  h.router.stop();
});
