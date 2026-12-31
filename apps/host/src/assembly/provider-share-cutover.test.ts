import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import {
  PROVIDER_SHARE_HOST_COMMAND as COMMAND, PROVIDER_SHARE_HOST_EXPORT_ROSTER as ROSTER, PROVIDER_SHARE_IPC,
} from '@cindy/maker-shared/provider-share-host-contract';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { createProviderShareLegacyControl } from '../../../desktop/src/main/device-link/providerShareLegacyControlCore.ts';
import { PROVIDER_SHARE_HOST_PUSH_CHANNELS } from '../../../desktop/src/main/host-window-adapters/providerShareWindowPushCore.ts';
import { PROVIDER_SHARE_IPC as PUSH } from '../../../desktop/src/shared/providerShare.ts';
import { openShareDesktop, type ShareDesktop, type ShareDesktopWindow } from '../test-support/provider-share-desktop.ts';
import { latch, MEMBER, PROVIDER, received, RESHARE, SAMPLE, SHARE, shareEntryFixture, type ShareEntryFixture } from '../test-support/provider-share-entry-fixture.ts';
import { createShareConfirmations, serveShareEntry } from '../test-support/provider-share-window.ts';
import { createHostNativeOwnerEvents, HOST_FAMILY_ASSEMBLY } from './manifest.ts';
import { createProviderShareFamily } from './provider-share.ts';

const DECLARED = HOST_IPC_ENTRIES;
const BEFORE_SWITCH = HOST_IPC_ENTRIES.filter(entry => !PROVIDER_SHARE_IPC.some(share => share.channel === entry.channel));
const run = (desktop: ShareDesktop, win: ShareDesktopWindow, action: string, args = SAMPLE[action]) => desktop.invoke(win, COMMAND, { action, ...args });
const visibilityFile = (f: ShareEntryFixture) => Object.entries(f.files()).find(([file]) => file.endsWith('provider-share-visibility.json'))?.[1];

async function ask(f: ShareEntryFixture, requestId: string) {
  f.state.requests = [...f.state.requests, { ...f.state.requests[0], requestId }];
  await f.service.current()!.refresh();
}

async function settled(done: () => boolean) {
  for (let tries = 0; tries < 2_000 && !done(); tries++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(done(), true);
}

async function drained(f: ShareEntryFixture, desktop: ShareDesktop) {
  const marker = 'share-drain-' + f.hub.currentSeq();
  f.hub.publish({ type: 'plugin_push', channel: marker, payload: null });
  await settled(() => desktop.unclaimed.includes(marker));
}

async function start(t: TestContext) {
  const f = await shareEntryFixture(t);
  return { f, desktop: await openShareDesktop(t, f.openWindow, { entries: DECLARED }) };
}

test('with the contract declared, both app windows run share commands on the Host and the retired legacy runtime can neither answer nor write', async t => {
  const f = await shareEntryFixture(t);
  const legacy = createProviderShareLegacyControl();
  const gate = latch();
  const check = legacy.capture();
  const late = legacy.guardCommand(async assertCurrent => {
    await gate.pass();
    assertCurrent();
    f.writeScoped('provider-share-visibility.json', { writer: 'legacy' });
  });
  await gate.reached;
  const desktop = await openShareDesktop(t, f.openWindow, { entries: DECLARED, legacy });
  assert.deepEqual([desktop.cutover.legacyRetired, legacy.isActive()], [true, false]);
  for (const channel of [COMMAND, ROSTER]) assert.equal(desktop.routed.filter(name => name === channel).length, 1);

  assert.deepEqual(await run(desktop, desktop.main, 'set-visibility'), { quota: false, usage: false, revision: 1 });
  assert.deepEqual(await run(desktop, desktop.secondary, 'set-visibility', { providerId: PROVIDER, visibility: { usage: true } }),
    { quota: false, usage: true, revision: 2 });
  const stored = visibilityFile(f);
  gate.release();
  await assert.rejects(late, { code: 'PRECONDITION_FAILED' });
  assert.throws(check, { code: 'PRECONDITION_FAILED' });
  await assert.rejects(legacy.guardCommand(async () => 'never'), { code: 'PRECONDITION_FAILED' });
  assert.ok(stored);
  assert.equal(visibilityFile(f), stored);

  const created = await run(desktop, desktop.main, 'create-link') as { link: string };
  assert.deepEqual(desktop.issued, [created.link]);
  assert.deepEqual(desktop.legacyCalls, []);
});

test('the roster export of a window is saved from the Host roster', async t => {
  const f = await shareEntryFixture(t);
  const target = path.join(f.profile, 'members.csv');
  const desktop = await openShareDesktop(t, f.openWindow, { entries: DECLARED, pickFile: async () => target });
  await run(desktop, desktop.main, 'set-member-note');
  assert.equal(await desktop.invoke(desktop.main, ROSTER, PROVIDER, getActiveDataOwnerPushStamp()), undefined);
  assert.match(fs.readFileSync(target, 'utf8'), /Guest.*friend/);
  fs.rmSync(target);
  await assert.rejects(desktop.invoke(desktop.main, ROSTER, PROVIDER, { ...getActiveDataOwnerPushStamp(), dataOwnerId: 'someone-else' }),
    { code: 'PRECONDITION_FAILED' });
  assert.equal(fs.existsSync(target), false);
});

test('with a Host from before the switch, the legacy runtime keeps both channels and Host share events are not taken over', async t => {
  const f = await shareEntryFixture(t);
  const desktop = await openShareDesktop(t, f.openWindow, { entries: BEFORE_SWITCH });
  assert.deepEqual([desktop.cutover.legacyRetired, desktop.legacy.isActive()], [false, true]);
  assert.deepEqual([COMMAND, ROSTER].filter(channel => desktop.routed.includes(channel)), []);
  const before = f.files();
  assert.equal(await run(desktop, desktop.main, 'set-visibility'), 'legacy');
  assert.equal(await desktop.invoke(desktop.main, ROSTER, PROVIDER, getActiveDataOwnerPushStamp()), 'legacy');
  assert.deepEqual(desktop.legacyCalls, ['set-visibility', ROSTER]);
  assert.deepEqual([f.files(), f.seen.posts], [before, []]);
  await ask(f, 'request-today');
  await drained(f, desktop);
  assert.ok(desktop.unclaimed.includes(PUSH.REQUESTED));
  assert.deepEqual([desktop.main.received, desktop.sidebar.received, desktop.notices], [[], [], []]);
});

test('a Host that does not offer the contract refuses the command, and the retired legacy runtime still does not take it back', async t => {
  const f = await shareEntryFixture(t);
  const confirmations = createShareConfirmations();
  t.after(() => confirmations.close());
  const older = await serveShareEntry(t, { entry: { entries: [], bindings: {} }, confirmations, held: () => false });
  const desktop = await openShareDesktop(t, older, { entries: DECLARED });
  const before = f.files();
  for (const win of [desktop.main, desktop.secondary]) await assert.rejects(run(desktop, win, 'set-visibility'), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.deepEqual([desktop.legacyCalls, f.files(), f.seen.posts], [[], before, []]);
});

test('commands stay bound to the window, document and account that sent them', async t => {
  const { f, desktop } = await start(t);
  for (const win of [desktop.sidebar, desktop.foreign]) {
    await assert.rejects(run(desktop, win, 'set-visibility'), { code: 'PERMISSION_DENIED' });
    await assert.rejects(desktop.invoke(win, ROSTER, PROVIDER, getActiveDataOwnerPushStamp()), { code: 'PERMISSION_DENIED' });
  }
  assert.equal(visibilityFile(f), undefined);

  await run(desktop, desktop.main, 'received');
  await run(desktop, desktop.secondary, 'received');
  const post = latch();
  f.state.beforePost = post.pass;
  const leaving = run(desktop, desktop.main, 'create-link');
  await post.reached;
  desktop.main.navigate();
  post.release();
  await assert.rejects(leaving, { code: 'RESULT_UNKNOWN', message: /page changed/ });
  assert.deepEqual(desktop.issued, []);
  f.state.beforePost = async () => {};
  for (const win of [desktop.main, desktop.secondary]) assert.ok(await run(desktop, win, 'received'));

  const switching = latch();
  f.state.beforePost = switching.pass;
  const stale = run(desktop, desktop.secondary, 'create-link');
  await switching.reached;
  commitVolatileAppSession('cloud', 'share-cutover-other', true);
  f.notify();
  switching.release();
  await assert.rejects(stale, { code: 'RESULT_UNKNOWN', message: /connection changed/ });
  assert.deepEqual(desktop.issued, []);
});

test('each Host share event reaches each entitled window once, across an overlapping stream and a reconnect', async t => {
  const { f, desktop } = await start(t);
  const { main, secondary, sidebar, foreign } = desktop;
  await run(desktop, main, 'received');
  await drained(f, desktop);
  for (const win of desktop.windows) win.received.length = 0;
  desktop.notices.length = 0;
  const channels = [PUSH.REQUESTED, PUSH.OWNED_CHANGED, PUSH.RECEIVED_CHANGED, PUSH.SETTLED, PUSH.RESHARE_REQUESTED];
  assert.deepEqual(channels.toSorted(), [...PROVIDER_SHARE_HOST_PUSH_CHANNELS].sort());
  const seen = (win: ShareDesktopWindow) => channels.map(channel => win.count(channel));
  const base = channels.map(f.pushed);
  const sent = () => channels.map((channel, index) => f.pushed(channel) - base[index]);

  await ask(f, 'request-live');
  await drained(f, desktop);
  assert.deepEqual(sent(), [1, 1, 0, 0, 0]);
  for (const win of [main, secondary]) assert.deepEqual(seen(win), sent());
  assert.equal(desktop.notices.length, 1);

  const twin = desktop.subscribe();
  await twin.connected();
  await ask(f, 'request-overlap');
  f.state.received = [received, { ...received, shareId: 'share-more', memberId: 'member-more' }];
  await run(desktop, secondary, 'received');
  f.events.guestEventsFor(() => true).settled({ requestId: 'request-out', status: 'approved' } as never, null);
  await drained(f, desktop);
  await settled(() => desktop.unclaimed.filter(channel => channel === 'share-drain-' + (f.hub.currentSeq() - 1)).length === 2);
  for (const win of [main, secondary]) assert.deepEqual(seen(win), sent());
  assert.deepEqual(sent(), [2, 2, 1, 1, 0]);
  assert.equal(desktop.notices.length, 3);
  twin.live.stop();

  desktop.stream.live.reconnect();
  await ask(f, 'request-gap');
  assert.equal(f.events.reshare.requested([{ id: RESHARE, name: 'Helper', shareId: SHARE, memberId: MEMBER } as never]), true);
  await desktop.stream.connected();
  await drained(f, desktop);
  assert.deepEqual(sent(), [3, 4, 1, 1, 1]);
  for (const win of [main, secondary]) assert.deepEqual(seen(win), sent());
  assert.deepEqual(main.received.filter(([channel]) => channel === PUSH.REQUESTED)
    .map(([, event]) => (event as { request: { requestId: string } }).request.requestId), ['request-live', 'request-overlap', 'request-gap']);
  assert.equal(desktop.notices.length, 5);
  assert.deepEqual(seen(sidebar), [0, 0, 1, 0, 0]);
  assert.deepEqual(foreign.received, []);
  assert.deepEqual(desktop.unclaimed.filter(channel => PROVIDER_SHARE_HOST_PUSH_CHANNELS.has(channel)), []);
});

test('share events with guest details are hidden from web subscribers and from windows of another account', async t => {
  const f = await shareEntryFixture(t);
  const { baseUrl, token, instanceId } = f.openWindow;
  const stamp = getActiveDataOwnerPushStamp();
  const listen = async (headers: Record<string, string>) => {
    const events: string[] = [];
    const ready = Promise.withResolvers<void>();
    const live = startHostEventStream({
      open: (query, signal) => fetch(`${baseUrl}/events${query}`, { signal, headers: { authorization: `Bearer ${token}`, ...headers } }),
      onEvent: event => { events.push(event.channel); }, onError: ready.reject, onState(state) { if (state.status === 'connected') ready.resolve(); },
    });
    t.after(() => live.stop());
    await ready.promise;
    return events;
  };
  const native = (dataOwnerId: string) => ({
    'x-cindy-host-instance': instanceId, 'x-cindy-host-owner': dataOwnerId, 'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
  });
  const web = await listen({});
  const other = await listen(native('someone-else'));
  const own = await listen(native(stamp.dataOwnerId!));
  await ask(f, 'request-private');
  for (const channel of PROVIDER_SHARE_HOST_PUSH_CHANNELS) f.hub.publish({ type: 'plugin_push', channel, payload: null, ownerStamp: stamp });
  f.hub.publish({ type: 'plugin_push', channel: 'share-end', payload: null });
  await settled(() => [web, other, own].every(events => events.includes('share-end')));
  assert.deepEqual([web, other], [['share-end'], ['share-end']]);
  for (const channel of PROVIDER_SHARE_HOST_PUSH_CHANNELS) assert.ok(own.includes(channel), channel);
});

test('the Host share family matches the contract, keeps every share push private and reports not ready before the entry exists', async () => {
  const family = createProviderShareFamily(() => null);
  assert.deepEqual(Object.keys(family.bind()).sort(), PROVIDER_SHARE_IPC.map(entry => entry.channel).sort());
  const { properties } = PROVIDER_SHARE_IPC[1].result;
  const required = (value: object) => Object.fromEntries(Object.keys(value).map(key => [key, 'required']));
  assert.deepEqual(family.resultFields, { [ROSTER]: { result: required(properties), 'result.rows[]': required(properties.rows.items.properties) } });
  assert.deepEqual([...family.nativeOwnerPushChannels].sort(), [...PROVIDER_SHARE_HOST_PUSH_CHANNELS].sort());
  const together = createHostNativeOwnerEvents(HOST_FAMILY_ASSEMBLY);
  for (const channel of [...PROVIDER_SHARE_HOST_PUSH_CHANNELS, PUSH.NOTES_CHANGED]) assert.equal(together({ type: 'plugin_push', channel }), true, channel);
  for (const [channel, args] of [[COMMAND, [{ action: 'owned' }]], [ROSTER, [PROVIDER, getActiveDataOwnerPushStamp()]]] as const) {
    await assert.rejects(family.bind()[channel]([...args], {} as never), { code: 'PRECONDITION_FAILED', message: /not ready/ });
  }
});
