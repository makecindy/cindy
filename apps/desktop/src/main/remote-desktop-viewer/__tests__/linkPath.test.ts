import { expect, it } from 'vitest';
import { peerLinkIsDirect } from '../linkPath';

const link = (deviceId: string, path: 'direct' | 'relay', open = true) => ({
  deviceId,
  path,
  open,
  rttMs: null,
  sentAgoMs: null,
  receivedAgoMs: null,
});

it('reads the open device link first, then the Agent-Net route', () => {
  expect(peerLinkIsDirect({ links: [link('pc', 'direct')] }, 'pc')).toBe(true);
  expect(peerLinkIsDirect({ links: [link('pc', 'relay')], agentNetRoutes: [{ deviceId: 'pc', path: 'direct', rttMs: 6 }] }, 'pc')).toBe(false);
  expect(peerLinkIsDirect({ links: [link('pc', 'direct', false)], agentNetRoutes: [{ deviceId: 'pc', path: 'direct', rttMs: 6 }] }, 'pc')).toBe(true);
  expect(peerLinkIsDirect({ links: [], agentNetRoutes: [{ deviceId: 'pc', path: 'relay', rttMs: 480 }] }, 'pc')).toBe(false);
  expect(peerLinkIsDirect({ links: [], agentNetRoutes: [{ deviceId: 'pc', path: 'connecting', rttMs: null }] }, 'pc')).toBe(false);
  expect(peerLinkIsDirect({ links: [link('other', 'direct')] }, 'pc')).toBe(false);
});
