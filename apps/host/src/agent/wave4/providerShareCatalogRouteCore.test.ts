import assert from 'node:assert/strict';
import test from 'node:test';
import { providerShareHostPeer, type InvokeResultPayload, type ProviderShareReceived } from '@cindy/device-link';
import type { GuardedDeviceRead } from '../../device-link/guarded-read.js';
import { createShareCatalogRead, type ShareCatalogRoutePorts } from './providerShareCatalogRouteCore.js';

const row = (shareId: string, region: 'cn' | 'global') => ({ shareId, hostDeviceId: `host-${shareId}`, status: 'active', owner: { region } }) as unknown as ProviderShareReceived;
const reply = (from: string): InvokeResultPayload => ({ ok: true, result: { from } });

function setup() {
  const sent: string[] = [];
  const state = { rows: [row('near', 'global'), row('far', 'cn')], allowed: true };
  type Cross = NonNullable<ReturnType<ShareCatalogRoutePorts['crossRegion']>>;
  const calls: Array<{ options: Parameters<Cross['crossRegionInvoke']>[4]; answer(value: InvokeResultPayload): void }> = [];
  const instance: Cross = {
    crossRegionInvoke(_peer, channel, _args, _timeout, options) {
      options?.preSend?.();
      sent.push(`cross ${channel}`);
      const pending = Promise.withResolvers<InvokeResultPayload>();
      calls.push({ options, answer: pending.resolve });
      return pending.promise;
    },
  };
  const cross = { current: instance as Cross | null };
  const read = createShareCatalogRead({
    realm: 'global', received: () => state.rows, crossRegion: () => cross.current,
    async sameRegion(request) { sent.push(`same ${request.channel}`); return reply('same'); },
  });
  const abort = new AbortController();
  const ask = (shareId: string) => read({
    peer: providerShareHostPeer(shareId, `host-${shareId}`), channel: 'maker:provider:list', args: [{ capabilities: [] }],
    flightKey: shareId, revocationStamp: 'stamp', signal: abort.signal,
    assertCurrent() { assert.ok(state.allowed, 'access revoked'); },
  } satisfies GuardedDeviceRead);
  return { state, sent, calls, cross, instance, abort, ask };
}

test('a share of this region is read over the device link and a share of the other region over the share session', async () => {
  const f = setup();
  assert.deepEqual(await f.ask('near'), reply('same'));
  const far = f.ask('far');
  assert.deepEqual(f.sent, ['same maker:provider:list', 'cross maker:provider:list']);
  const { options, answer } = f.calls[0]!;
  assert.deepEqual([options?.expectedHostDeviceId, options?.requireCredential, options?.liveProviderMetadata], ['host-far', true, true]);
  answer(reply('cross'));
  assert.deepEqual(await far, reply('cross'));
});

test('a share that is unknown, listed twice, or in a region without a session is refused without sending anything', async () => {
  const f = setup();
  await assert.rejects(f.ask('missing'), { code: 'NOT_CONNECTED' });
  f.state.rows.push(row('near', 'cn'));
  await assert.rejects(f.ask('near'), { code: 'NOT_CONNECTED' });
  f.cross.current = null;
  await assert.rejects(f.ask('far'), { code: 'NOT_CONNECTED' });
  assert.deepEqual(f.sent, []);
});

test('a read of the other region stops with its access, its session or its caller', async () => {
  const revoked = setup();
  revoked.state.allowed = false;
  await assert.rejects(revoked.ask('far'), /access revoked/);
  assert.deepEqual(revoked.sent, []);

  const late = setup();
  const reading = late.ask('far');
  late.state.allowed = false;
  assert.throws(() => late.calls[0]!.options?.preSend?.(), /access revoked/);
  late.calls[0]!.answer(reply('cross'));
  await assert.rejects(reading, /access revoked/);

  const replaced = setup();
  const waiting = replaced.ask('far');
  replaced.cross.current = { ...replaced.instance };
  replaced.calls[0]!.answer(reply('cross'));
  await assert.rejects(waiting, { code: 'NOT_CONNECTED' });

  const cancelled = setup();
  const stopped = cancelled.ask('far');
  cancelled.abort.abort(new Error('caller left'));
  await assert.rejects(stopped, /caller left/);
});
