import { type DeviceLinkClient } from '@cindy/device-link';
import { expect, it, vi } from 'vitest';
import type { AgentNetSessionLinks } from '../session/sessionLinks.js';
import { routeSessionPeers } from '../session/sessionRouting.js';

const peer = 'device-one';

function setup() {
  const routed = { hasOfflineDirectPath: vi.fn(() => true) };
  const target = {
    onPresenceChanged: vi.fn(),
    isLinkReady: vi.fn(() => false),
    needsLinkRecovery: vi.fn(() => false),
    hasPendingRequestsTo: vi.fn(() => false),
    getReliableSendQueueDepth: vi.fn(() => 0),
    getPeerLinkGeneration: vi.fn(() => 1),
    isOutboundExplicitlyClosed: vi.fn(() => false),
    hasOfflineDirectPath: vi.fn(() => false),
    connectionFor: vi.fn(() => routed),
    onFrame: vi.fn(() => () => {}),
  };
  const links = {
    ownsOutbound: vi.fn(() => false),
    ownsInbound: vi.fn(() => false),
    ownsLinkOpen: vi.fn(() => false),
    knows: vi.fn(() => false),
    ownsGeneration: vi.fn(() => false),
    isLinkReady: vi.fn(() => false),
    available: vi.fn(() => false),
    involves: vi.fn(() => false),
    sessionStreamId: vi.fn(() => undefined),
    notePresence: vi.fn(),
    noteDeviceLinkLink: vi.fn(),
    onFrame: vi.fn(() => () => {}),
    onPeerRouteStateChanged: vi.fn(() => () => {}),
    onPeerSendProgress: vi.fn(() => () => {}),
    onPeerStreamAccepted: vi.fn(() => () => {}),
    onInboundPeerReleased: vi.fn(() => () => {}),
    getPeerLinkSnapshots: vi.fn(() => []),
    getPeerLinkGeneration: vi.fn(() => 0),
    getInboundSessionToken: vi.fn(() => undefined),
    hasInboundReplaceGrace: vi.fn(() => false),
    hasDetachedInboundSession: vi.fn(() => false),
    hasBackgroundTransferPressure: vi.fn(() => false),
    hasPendingRequestsTo: vi.fn(() => false),
    hasPendingInvokeResult: vi.fn(() => false),
    hasPeerViewPackageSupport: vi.fn(() => false),
    hasReliableSendProgress: vi.fn(() => false),
    getReliableSendQueueDepth: vi.fn(() => 0),
    canSendPush: vi.fn(() => false),
    ownsRequest: vi.fn(() => false),
    sendLinkAccept: vi.fn(() => false),
    sendInvokeResult: vi.fn(),
    sendPush: vi.fn(),
    openLink: vi.fn(),
    invoke: vi.fn(),
    closeLink: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
  };
  const router = routeSessionPeers(
    target as unknown as DeviceLinkClient,
    links as unknown as AgentNetSessionLinks,
  );
  return { router, target, routed };
}

it('forwards offline direct path checks to the connection that carries the peer', () => {
  const { router, target, routed } = setup();

  expect(router.hasOfflineDirectPath(peer)).toBe(true);
  expect(target.connectionFor).toHaveBeenCalledWith(peer);
  expect(routed.hasOfflineDirectPath).toHaveBeenCalledWith(peer);
});

it('keeps reporting false when the peer connection has no retained direct path', () => {
  const { router, routed } = setup();
  routed.hasOfflineDirectPath.mockReturnValue(false);

  expect(router.hasOfflineDirectPath(peer)).toBe(false);
});
