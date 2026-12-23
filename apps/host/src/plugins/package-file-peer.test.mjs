import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createHostPackageFilePeer } from './package-file-peer.ts';

test('a stopped transfer cannot launch a browser after Playwright loads', async t => {
  const launch = t.mock.method(chromium, 'launch', async () => { throw new Error('late launch'); });
  const peer = createHostPackageFilePeer({
    capture: () => () => true, captureReceipt: () => () => true,
    captureOwner: () => assert.fail('no attachment expected'), iceServers: async () => [],
  });
  const offer = peer.request('sender', { action: 'offer', purpose: 'plugin-package', sdp: 'v=0' });
  peer.stop();
  await assert.rejects(offer, /FILE_PEER_DENIED/);
  await peer.drain();
  assert.equal(launch.mock.callCount(), 0);
  assert.equal(peer.activeCount(), 0);
});
