import { PROTOCOL_VERSION, type DeviceLinkClient, type Envelope, type InvokePayload } from '@cindy/device-link';
import { expect, it, vi } from 'vitest';
import type { AgentNetSessionLinks } from '../session/sessionLinks.js';
import { routeSessionPeers, type RouteSessionPeersOptions } from '../session/sessionRouting.js';

const peer = 'device-one';
const channel = 'maker:mcp-apps:v1';
const read = { channel, args: ['task', { op: 'package-read', viewId: 'view', ticket: 'ticket', offset: 0 }] };
const open = { channel, args: ['task', { op: 'open', viewPackage: 1, context: {} }] };
const localOnly = { ok: false, error: { code: 'IPC_ERROR', message: 'MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY' } };
const accept = { appVersion: 'test', allowlistHash: 'test', capabilities: ['view-package-v1', 'other'] };

function setup(ownsSession = false, routeOptions?: RouteSessionPeersOptions) {
  const target = {
    onPresenceChanged: vi.fn(), isLinkReady: vi.fn(() => true), needsLinkRecovery: vi.fn(() => false),
    getPeerLinkGeneration: vi.fn(() => 1), hasBackgroundTransferPressure: vi.fn(() => false),
    hasPendingInvokeResult: vi.fn(() => true), hasReliableSendProgress: vi.fn(() => true),
    getReliableSendQueueDepth: vi.fn(() => 0), hasPendingRequestsTo: vi.fn(() => false),
    openLink: vi.fn<DeviceLinkClient['openLink']>().mockResolvedValue(accept),
    sendLinkAccept: vi.fn(() => false), invoke: vi.fn<DeviceLinkClient['invoke']>().mockResolvedValue({ ok: true, result: 'device link' }),
    onFrame: vi.fn(() => () => {}),
  };
  const links = {
    ownsOutbound: vi.fn(() => ownsSession), ownsInbound: vi.fn(() => ownsSession), ownsLinkOpen: vi.fn(() => ownsSession),
    isLinkReady: vi.fn(() => ownsSession),
    noteDeviceLinkLink: vi.fn(),
    hasPendingRequestsTo: vi.fn(() => false), involves: vi.fn(() => ownsSession),
    openLink: vi.fn<AgentNetSessionLinks['openLink']>().mockResolvedValue(accept),
    available: vi.fn(() => ownsSession), hasReliableSendProgress: vi.fn(() => false),
    sessionStreamId: vi.fn(() => ownsSession ? 'session' : undefined),
    sendLinkAccept: vi.fn(() => false), invoke: vi.fn<AgentNetSessionLinks['invoke']>().mockResolvedValue({ ok: true, result: 'session' }),
    onFrame: vi.fn((_callback: (env: Envelope) => unknown) => () => {}),
  };
  const router = routeSessionPeers(target as unknown as DeviceLinkClient, links as unknown as AgentNetSessionLinks, undefined, routeOptions);
  return { router, target, links, moveToSession: () => { ownsSession = true; } };
}

it.each([true, false])('defers Agent-Net takeover while a share switch is preparing its first write (Device Link ready: %s)', async ready => {
  let switching = true;
  const { router, target, links } = setup(false, { isHandoffBlocked: dst => switching && dst === peer });
  target.isLinkReady.mockReturnValue(ready);
  links.available.mockReturnValue(true);
  const payload = { controllerName: 'test', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' };

  expect(router.hasPendingRequestsTo(peer)).toBe(false);
  await router.openLink(peer, payload);
  expect(target.openLink).toHaveBeenCalledOnce();
  expect(links.openLink).not.toHaveBeenCalled();

  switching = false;
  await router.openLink(peer, payload);
  expect(target.openLink).toHaveBeenCalledOnce();
  expect(links.openLink).toHaveBeenCalledExactlyOnceWith(peer, payload, undefined, undefined);
  expect(router.hasPendingRequestsTo(peer)).toBe(false);
});

it('preserves ordinary Device Link capability negotiation and its real send state', async () => {
  const { router, target, links } = setup();
  router.sendLinkAccept(peer, 'link', accept);
  expect(target.sendLinkAccept).toHaveBeenCalledWith(peer, 'link', accept);
  expect(router.hasBackgroundTransferPressure?.(peer)).toBe(false);
  expect(router.hasPendingInvokeResult?.(peer, 'block')).toBe(true);
  expect(router.hasReliableSendProgress(peer)).toBe(true);
  await expect(router.invoke(peer, read)).resolves.toEqual({ ok: true, result: 'device link' });
  expect(target.invoke).toHaveBeenCalledWith(peer, read, undefined, undefined);
  expect(links.invoke).not.toHaveBeenCalled();
});

it('withdraws package negotiation on session links and never reads Device Link state for them', async () => {
  const { router, target, links } = setup(true);
  const callback = vi.fn();
  const off = router.onFrame(callback);
  try {
    router.sendLinkAccept(peer, 'link', accept);
    expect(links.sendLinkAccept).toHaveBeenCalledWith(peer, 'link', { ...accept, capabilities: ['other'] });
    expect(accept.capabilities).toEqual(['view-package-v1', 'other']);
    expect(router.hasBackgroundTransferPressure?.(peer)).toBe(true);
    expect(router.hasPendingInvokeResult?.(peer, 'block')).toBe(false);
    expect(router.hasReliableSendProgress(peer)).toBe(false);
    expect(target.hasBackgroundTransferPressure).not.toHaveBeenCalled();
    expect(target.hasPendingInvokeResult).not.toHaveBeenCalled();
    expect(target.hasReliableSendProgress).not.toHaveBeenCalled();

    await expect(router.invoke(peer, open)).resolves.toEqual({ ok: true, result: 'session' });
    const ordinaryOpen = { channel, args: ['task', { op: 'open', context: {} }] };
    expect(links.invoke).toHaveBeenCalledWith(peer, ordinaryOpen, undefined, undefined);
    const frame: Envelope = { v: PROTOCOL_VERSION, kind: 'invoke', src: peer, id: 'view', payload: open };
    links.onFrame.mock.calls[0]![0](frame);
    expect(callback).toHaveBeenCalledWith({ ...frame, payload: ordinaryOpen });
    expect(open.args[1]).toHaveProperty('viewPackage', 1);
  } finally {
    off();
  }
});

it('falls back for guarded reads and package readiness after the route changes', async () => {
  const { router, target, links, moveToSession } = setup();
  const signal = new AbortController().signal;
  target.invoke.mockImplementationOnce(async (_peer, _request, _timeout, options) => {
    moveToSession();
    options?.beforeDispatch?.();
    return { ok: true, result: 'must not be sent' };
  });
  const ready: InvokePayload = { channel, args: ['task', { op: 'package-ready', viewId: 'view', ticket: 'ticket' }] };

  expect(router.canCancelInvokeBeforeWrite?.(peer)).toBe(true);
  await expect(router.invoke(peer, read, undefined, { cancelBeforeWrite: signal }))
    .rejects.toThrow('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
  expect(router.isLinkReady(peer)).toBe(true);
  expect(router.canCancelInvokeBeforeWrite?.(peer)).toBe(false);
  await expect(router.invoke(peer, read, undefined, { cancelBeforeWrite: signal }))
    .rejects.toThrow('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
  await expect(router.invoke(peer, read)).resolves.toEqual(localOnly);
  await expect(router.invoke(peer, ready)).resolves.toEqual(localOnly);
  expect(target.invoke).toHaveBeenCalledOnce();
  expect(links.invoke).not.toHaveBeenCalled();
});

it('reads the last connection drop through the routed view of a peer', () => {
  const { router, target } = setup();
  const drop = { cause: 'peer-recovery', closeCode: 1006, onlineForMs: 60_000, encrypted: true, agoMs: 1 };
  Object.assign(target, { connectionFor: () => target, getLastDrop: () => drop });
  expect(router.connectionFor(peer).getLastDrop()).toEqual(drop);
});
