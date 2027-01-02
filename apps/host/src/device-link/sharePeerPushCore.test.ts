import assert from 'node:assert/strict';
import test from 'node:test';
import { providerShareGuestPeer, providerShareHostPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';
import {
  createSharePeerPushRouter,
  SHARE_PEER_PUSH_DELIVERY_ID_MAX,
  sharePeerPushDeliveryId,
  type SharePeerPushSource,
} from './sharePeerPushCore.ts';

const SELF = 'guest-device';
const HOST = providerShareHostPeer('share-1', 'owner-pc');
const GUEST = providerShareGuestPeer('share-1', 'member-1', SELF);

function fixture(options: { source?: SharePeerPushSource | null; answer?: boolean } = {}) {
  const state = { current: true, self: SELF as string | null };
  const calls: Array<{ src: string; channel: string; deliveryId?: string; args: number }> = [];
  const created: Array<() => boolean> = [];
  const source: SharePeerPushSource = {
    createInboundPeerPushHandler(current) {
      created.push(current);
      return (...args: [string, string, string?]) => {
        calls.push({ src: args[0], channel: args[1], ...(args.length > 2 ? { deliveryId: args[2] } : {}), args: args.length });
        return options.answer ?? true;
      };
    },
  };
  let active: SharePeerPushSource | null = options.source === undefined ? source : options.source;
  const router = createSharePeerPushRouter({
    source: () => active,
    current: () => state.current,
    selfDeviceId: () => state.self,
  });
  return { state, calls, created, router, source, swap(next: SharePeerPushSource | null) { active = next; } };
}

test('a same-region share host push reaches the handler once with the raw frame id as deliveryId', () => {
  const f = fixture();
  assert.equal(f.router.route({ src: HOST, dst: GUEST, id: 'frame-1', channel: MAKER_PUSH.PROVIDER_CHANGED }), true);
  assert.equal(f.router.route({ src: HOST, id: 'frame-1', channel: MAKER_PUSH.PROVIDER_CHANGED }), true);
  assert.deepEqual(f.calls, [
    { src: HOST, channel: MAKER_PUSH.PROVIDER_CHANGED, deliveryId: 'frame-1', args: 3 },
    { src: HOST, channel: MAKER_PUSH.PROVIDER_CHANGED, deliveryId: 'frame-1', args: 3 },
  ]);
  assert.equal(f.created.length, 1, 'the handler is created once per source');
  f.state.current = false;
  assert.equal(f.created[0](), false, 'the handler sees the link current check');
});

test('a missing or malformed frame id still delivers, without a deliveryId', () => {
  const f = fixture();
  for (const id of [undefined, '', 7, null, 'x'.repeat(SHARE_PEER_PUSH_DELIVERY_ID_MAX + 1), 'bad\nid', 'bad\u007fid']) {
    assert.equal(f.router.route({ src: HOST, id, channel: MAKER_PUSH.PROVIDER_CHANGED }), true);
  }
  assert.equal(f.calls.length, 7);
  assert.ok(f.calls.every(call => call.args === 2 && call.deliveryId === undefined));
  assert.equal(sharePeerPushDeliveryId('x'.repeat(SHARE_PEER_PUSH_DELIVERY_ID_MAX)), 'x'.repeat(SHARE_PEER_PUSH_DELIVERY_ID_MAX));
});

test('wrong role, wrong channel, ordinary devices, other scoped peers and a mismatched destination never reach the handler', () => {
  const f = fixture();
  const refused = [
    { src: providerShareGuestPeer('share-1', 'member-2', 'other-pc'), channel: MAKER_PUSH.PROVIDER_CHANGED },
    { src: HOST, channel: 'sessions:changed' },
    { src: HOST, channel: undefined },
    { src: 'owner-pc', channel: MAKER_PUSH.PROVIDER_CHANGED },
    { src: sharedTaskHostPeer('task-1', 'owner-pc'), channel: MAKER_PUSH.PROVIDER_CHANGED },
    { src: HOST, dst: providerShareGuestPeer('share-2', 'member-1', SELF), channel: MAKER_PUSH.PROVIDER_CHANGED },
    { src: HOST, dst: providerShareGuestPeer('share-1', 'member-1', 'someone-else'), channel: MAKER_PUSH.PROVIDER_CHANGED },
    { src: HOST, dst: providerShareHostPeer('share-1', SELF), channel: MAKER_PUSH.PROVIDER_CHANGED },
    { src: HOST, dst: SELF, channel: MAKER_PUSH.PROVIDER_CHANGED },
  ];
  for (const frame of refused) assert.equal(f.router.route({ ...frame, id: 'frame-x' }), false);
  f.state.self = null;
  assert.equal(f.router.route({ src: HOST, dst: GUEST, id: 'frame-x', channel: MAKER_PUSH.PROVIDER_CHANGED }), false);
  assert.deepEqual(f.calls, []);
  assert.equal(f.created.length, 0);
});

test('a link that is no longer current, a missing source or a throwing handler refuses quietly', () => {
  const f = fixture();
  f.state.current = false;
  assert.equal(f.router.route({ src: HOST, id: 'a', channel: MAKER_PUSH.PROVIDER_CHANGED }), false);
  f.state.current = true;
  f.swap(null);
  assert.equal(f.router.route({ src: HOST, id: 'b', channel: MAKER_PUSH.PROVIDER_CHANGED }), false);
  f.swap({ createInboundPeerPushHandler: () => () => { throw new Error('boom'); } });
  assert.equal(f.router.route({ src: HOST, id: 'c', channel: MAKER_PUSH.PROVIDER_CHANGED }), false);
  f.swap({ createInboundPeerPushHandler: () => { throw new Error('boom'); } });
  assert.equal(f.router.route({ src: HOST, id: 'd', channel: MAKER_PUSH.PROVIDER_CHANGED }), false);
  assert.deepEqual(f.calls, []);
  const refusing = fixture({ answer: false });
  assert.equal(refusing.router.route({ src: HOST, id: 'e', channel: MAKER_PUSH.PROVIDER_CHANGED }), false);
});

test('a replaced source gets its own handler and the old one is no longer called', () => {
  const f = fixture();
  assert.equal(f.router.route({ src: HOST, id: 'one', channel: MAKER_PUSH.PROVIDER_CHANGED }), true);
  const next: string[] = [];
  f.swap({ createInboundPeerPushHandler: () => (src, _channel, id) => { next.push(`${src === HOST}:${id}`); return true; } });
  assert.equal(f.router.route({ src: HOST, id: 'two', channel: MAKER_PUSH.PROVIDER_CHANGED }), true);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(next, ['true:two']);
});
