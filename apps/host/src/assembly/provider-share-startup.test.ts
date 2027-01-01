import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { PROVIDER_SHARE_HOST_COMMAND as COMMAND } from '@cindy/maker-shared/provider-share-host-contract';
import { beginAppSessionBoundary, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { PROVIDER_SHARE_IPC as PUSH } from '../../../desktop/src/shared/providerShare.ts';
import { BEFORE_SWITCH, shareActivationFixture } from '../test-support/provider-share-activation-fixture.ts';
import { until } from '../test-support/provider-share-relay.ts';
import type { ShareWindow } from '../test-support/provider-share-window.ts';
import { DEVICE, SAMPLE } from '../test-support/provider-share-world.ts';
import type { HostShareService } from './provider-share-activation.ts';
import { createHostProviderShareStartup } from './provider-share-startup.ts';

const NOT_READY = 'Provider sharing is not ready on this computer';
const run = (window: ShareWindow, action: string) => window.send(COMMAND, [{ action, ...SAMPLE[action] }]);
async function turn() { for (let round = 0; round < 32; round++) await new Promise<void>(resolve => { setImmediate(resolve); }); }

async function startupFixture(t: TestContext, options: Parameters<typeof shareActivationFixture>[1] = {}) {
  const f = await shareActivationFixture(t, options);
  const writable = new Set<() => void>();
  const links: Array<{ shared: boolean; owner: string; stops: number }> = [];
  const hooks = { built(_shared: boolean) {} };
  const wired: { service?: HostShareService } = {};
  const startup = createHostProviderShareStartup({
    activation: f.activation,
    owner() { const { stopLink, ...owner } = f.ownerSources(); assert.ok(stopLink); return { ...owner, compose: wire => wired.service = wire() }; },
    realm: () => f.state.realm, device: () => DEVICE,
    build(directory) {
      assert.equal(f.link.current, null, 'two device links at once');
      const online = f.connect(directory ?? { services: f.sources.directory.services, link: () => f.link.current, realm: f.state.realm });
      const link = f.link.current!, row = { shared: directory !== null, owner: f.state.owner, stops: 0 };
      online.catch(() => undefined);
      links.push(row);
      hooks.built(row.shared);
      return {
        async stop() {
          row.stops++;
          if (f.link.current === link) f.link.current = null;
          await link.stop();
        },
      };
    },
    onWritable(listener) { writable.add(listener); return () => { writable.delete(listener); }; },
  });
  t.after(() => startup.close());
  return {
    ...f, startup, links, hooks, writable, service: () => wired.service?.current(),
    lift() { f.release(); for (const listener of [...writable]) listener(); },
    online: () => until(() => f.link.current?.relay.online() === true, 'the rebuilt device link is online'),
  };
}

for (const attached of [false, true]) test(`a first start refused by a hold keeps remote control up, and repeated releases bring sharing up once on one rebuilt link (${attached ? 'attached' : 'exclusive'} lease)`, async t => {
  const f = await startupFixture(t, { attached });
  const window = await f.openWindow(), told: unknown[] = [];
  f.hub.subscribe((event: { channel?: string; ownerStamp?: unknown }) => { if (event.channel === PUSH.REQUESTED) told.push(event.ownerStamp); });
  f.hold();
  const files = f.files([f.profile]), { reads } = f.seen;
  await f.startup.begin();
  await f.online();
  assert.deepEqual([f.links, f.activation.entry(), f.seen.reads - reads, f.files([f.profile])], [[{ shared: false, owner: f.owner, stops: 0 }], null, 0, files]);
  for (const listener of [...f.writable]) listener();
  await f.startup.settled();
  assert.equal(f.links.length, 1);

  f.lift();
  f.lift();
  await f.startup.settled();
  f.lift();
  await f.online();
  await until(() => f.activation.entry() !== null, 'sharing is up');
  assert.deepEqual(f.links, [{ shared: false, owner: f.owner, stops: 1 }, { shared: true, owner: f.owner, stops: 0 }]);
  for (const action of ['received', 'set-visibility', 'set-credential-consent']) {
    const reply = await run(window, action);
    assert.equal(reply.ok, true, `${action} ${JSON.stringify(reply)}`);
  }
  if (f.trusted) {
    const insights = await run(window, 'insights');
    assert.deepEqual([insights.ok, f.peer.opened.length], [true, 1], JSON.stringify(insights));
  }

  const { service } = f;
  await service()!.refresh();
  told.length = 0;
  f.hold();
  f.lift();
  await f.startup.settled();
  await turn();
  assert.equal(f.links.length, 2);
  f.state.requests = [...f.state.requests, { ...f.state.requests[0]!, requestId: 'request-after' }];
  await until(() => { void service()?.refresh(); return told.length > 0; }, 'the new request was announced');
  await turn();
  assert.deepEqual(told, [getActiveDataOwnerPushStamp()]);
});

test('a hold that lands between the new link and the start puts the existing wiring back, and the account switch settling also counts as a release', async t => {
  const f = await startupFixture(t);
  f.hooks.built = shared => { if (shared) f.hold(); };
  await f.startup.begin();
  assert.deepEqual([f.links.map(link => [link.shared, link.stops]), f.activation.entry()], [[[true, 1], [false, 0]], null]);
  assert.equal(f.activation.directory()!.active(), false);
  f.hooks.built = () => {};
  f.release();
  beginAppSessionBoundary()();
  await f.startup.settled();
  await f.online();
  assert.deepEqual([f.links.map(link => [link.shared, link.stops]), f.activation.entry() !== null], [[[true, 1], [false, 1], [true, 0]], true]);
});

test('switching accounts while a release is pending never opens the old account; the next round belongs to the new one', async t => {
  const f = await startupFixture(t);
  const window = await f.openWindow();
  f.hold();
  await f.startup.begin();
  await f.enter('share-startup-next');
  f.lift();
  await f.startup.settled();
  await turn();
  assert.deepEqual([f.links.length, f.activation.entry(), (await run(window, 'received')).ok], [1, null, false]);
  const old = Object.keys(f.files([f.profile])).filter(file => file.includes(f.owner) && file.includes('provider-share'));
  assert.deepEqual(old, []);

  await Promise.all([f.startup.retire(), f.startup.begin()]);
  f.lift();
  await f.startup.settled();
  await f.online();
  assert.deepEqual(f.links.map(link => [link.shared, link.owner, link.stops]), [[false, f.owner, 1], [true, 'share-startup-next', 0]]);
  const next = await f.openWindow();
  assert.equal((await run(next, 'received')).ok, true);
});

test('retiring or closing ends sharing before its link, frees every listener, and no later release brings either back', async t => {
  const f = await startupFixture(t);
  const idle = f.listeners();
  for (const held of [false, true]) {
    if (held) f.hold();
    await f.startup.begin();
    if (held) f.lift();
    await f.startup.retire();
    assert.deepEqual([f.link.current, f.activation.entry(), f.activation.directory()!.active(), f.listeners()], [null, null, false, idle], String(held));
    const built = f.links.length, { reads } = f.seen;
    f.hold();
    f.lift();
    beginAppSessionBoundary()();
    await f.startup.settled();
    await turn();
    assert.deepEqual([f.links.length, f.seen.reads, f.activation.entry()], [built, reads, null]);
  }
  await until(() => !f.relay.connected(DEVICE), 'the old links are gone');
  assert.deepEqual(f.links.map(link => link.stops), f.links.map(() => 1));
  await f.startup.begin();
  await f.startup.close();
  assert.equal(f.writable.size, 0);
  const built = f.links.length;
  f.lift();
  await f.startup.begin();
  await turn();
  assert.deepEqual([f.links.length, f.link.current], [built, null]);
  await assert.rejects(f.activation.open(f.ownerSources()), { code: 'PRECONDITION_FAILED' });
});

test('with a contract from before the switch the link is built at once from the existing wiring and no release changes that', async t => {
  const f = await startupFixture(t, { evidence: BEFORE_SWITCH });
  const begun = f.startup.begin();
  assert.deepEqual([f.links.map(link => link.shared), f.link.current !== null], [[false], true]);
  await begun;
  const stopped = f.links[0]!;
  f.hold();
  f.lift();
  await f.startup.settled();
  assert.deepEqual([f.links, f.activation.directory()], [[stopped], null]);
  const retired = f.startup.retire();
  assert.equal(f.link.current, null);
  await retired;
});

test('only the cutover loads the startup, and only they load its core', () => {
  const root = path.join(import.meta.dirname, '..');
  const users = (pattern: RegExp) => fs.readdirSync(root, { recursive: true }).map(String)
    .filter(file => /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') && pattern.test(fs.readFileSync(path.join(root, file), 'utf8'))).sort();
  const own = path.join('assembly', 'provider-share-startup.ts');
  assert.deepEqual(users(/provider-share-startup|createHostProviderShareStartup/), [path.join('assembly', 'provider-share-cutover.ts'), own]);
  assert.deepEqual(users(/providerShareReopenCore|createShareReopen\b/), [path.join('agent', 'wave4', 'providerShareReopenCore.ts'), path.join('assembly', 'provider-share-cutover.ts'), own]);
});
