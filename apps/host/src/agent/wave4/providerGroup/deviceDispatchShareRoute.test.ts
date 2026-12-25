import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL, MINI } from '../../../test-support/provider-group-fixture.js';
import { createProviderGroupDeviceDispatch, type GroupRouteRow } from './deviceDispatchCore.js';
import type { ExecutionTurn } from './executionCore.js';

const NOTES = {
  basis: '共享成员的路由预约：只在接线方提供 shareAccess（真实分享授权的复核函数）时放行，没有端口或取不到授权返回 null，由执行层按拒绝处理；成员必须是分组里同一个 share 成员，设备成员与共享成员不能互换。',
  tier: 'unit：纯端口夹具，无库、无窗口、无网络。',
} as const;

const SHARE = { ...LOCAL, key: 'share:a:anthropic', kind: 'share', agentDeviceId: 'share:a', providerId: 'anthropic' } as const;
const TURN = { sessionId: 's1', signal: new AbortController().signal, row: {} } as unknown as ExecutionTurn;
const route = (extra: object = {}) => Object.freeze({ providerId: 'anthropic', agentDeviceId: 'share:a', memberKey: SHARE.key, ...extra }) as never;

function setup(options: { access?: boolean; members?: readonly object[] } = {}) {
  const state = { revoked: false, held: false, writes: [] as GroupRouteRow[], captured: [] as string[] };
  const dispatch = createProviderGroupDeviceDispatch({
    owner: () => 'owner', held: () => state.held, holdGeneration: () => 0, link: () => null,
    ...options.access === false ? {} : {
      shareAccess: shareId => {
        state.captured.push(shareId);
        return () => { if (state.revoked) throw new Error('[ACCESS_REVOKED] share revoked'); };
      },
    },
    readGroup: () => ({ members: (options.members ?? [LOCAL, SHARE, MINI]) as never }),
    readBinding: () => ({ providerId: 'anthropic' }),
    async writeRoute(_id, next) { state.writes.push(next); return true; },
  });
  return { state, dispatch };
}

test('a shared member route is reserved only with a share authorization and only for the same member, then persisted, admitted once and revoked with the share', async () => {
  assert.ok(NOTES.basis && NOTES.tier);
  const confirmed = { providerId: 'anthropic', agentDeviceId: null };
  const { state, dispatch } = setup();
  const target = await dispatch.reserveTarget(TURN, route(), () => {}, confirmed);
  assert.ok(target);
  assert.deepEqual(state.captured, ['a']);
  assert.equal(await dispatch.reserveTarget(TURN, route(), () => {}, confirmed), null);
  assert.equal(dispatch.admitsDevice('s1', 'share:a'), false);
  await target.persistRoute(() => {});
  assert.deepEqual(state.writes, [{ providerId: 'anthropic', agentDeviceId: 'share:a' }]);
  assert.equal(dispatch.runReserved('s1', () => dispatch.admitsDevice('s1', 'share:a')), true);
  assert.equal(dispatch.runReserved('s1', () => dispatch.admitsDevice('s1', 'share:b')), false);
  state.revoked = true;
  assert.throws(() => target.assertCurrent(), /ACCESS_REVOKED/);
  assert.throws(() => dispatch.runReserved('s1', () => {}), /ACCESS_REVOKED/);
  target.release();
  assert.equal(dispatch.reserved('s1'), null);
});

test('without a share authorization port, with a held profile, or for a member that is not the same share the reservation is null or refused', async () => {
  const confirmed = { providerId: 'anthropic', agentDeviceId: null };
  const bare = setup({ access: false });
  assert.equal(await bare.dispatch.reserveTarget(TURN, route(), () => {}, confirmed), null);
  const held = setup();
  held.state.held = true;
  assert.equal(await held.dispatch.reserveTarget(TURN, route(), () => {}, confirmed), null);
  const open = setup();
  for (const wrong of [{ agentDeviceId: 'share:b' }, { providerId: 'other' }, { memberKey: MINI.key }, { memberKey: 'share:zzz' }]) {
    await assert.rejects(open.dispatch.reserveTarget(TURN, route(wrong), () => {}, confirmed), /outside the group|lost the selected|no group/, JSON.stringify(wrong));
  }
  const device = setup({ members: [LOCAL, { ...MINI, agentDeviceId: 'share:a', providerId: 'anthropic', key: SHARE.key }] });
  assert.equal(await device.dispatch.reserveTarget(TURN, route(), () => {}, confirmed), null);
  assert.deepEqual(open.state.captured, []);
});
