import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { findHostIpcEntry, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import {
  PROVIDER_SHARE_COMMAND_ACTIONS, PROVIDER_SHARE_PURE_NODE_ACTIONS,
} from '../../../desktop/src/main/device-link/providerShareManagementRuntimeCore.ts';
import { providerShareVisibility } from '../../../desktop/src/main/device-link/providerShareVisibility.ts';
import { PROVIDER_SHARE_IPC as PUSH, type ProviderShareCommand } from '../../../desktop/src/shared/providerShare.ts';
import { PROVIDER_SHARE_LOCAL_ROUTES } from '../agent/wave4/providerShareCommandRoutesCore.ts';
import {
  PROVIDER_SHARE_HOST_COMMAND as COMMAND, PROVIDER_SHARE_HOST_COMMAND_ACTIONS as ACTIONS, PROVIDER_SHARE_HOST_EXPORT_ROSTER as ROSTER,
  PROVIDER_SHARE_HOST_READ_ACTIONS as READS,
} from '@cindy/maker-shared/provider-share-host-contract';
import { latch, MEMBER, PROVIDER, received, RESHARE, SAMPLE, SHARE, shareEntryFixture, type ShareEntryFixture } from '../test-support/provider-share-entry-fixture.ts';
import type { ShareHostReply, ShareWindow } from '../test-support/provider-share-window.ts';
import { HOST_FAMILY_ASSEMBLY } from './manifest.ts';

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const sameActions: Same<ProviderShareCommand['action'], (typeof ACTIONS)[number]> = true;
const NOT_READY = 'Provider sharing is not ready on this computer';
const isRead = (action: string) => (READS as readonly string[]).includes(action);
const command = (window: ShareWindow, action: string, args = SAMPLE[action]) => window.send(COMMAND, [{ action, ...args }]);
const brief = (reply: ShareHostReply) => [reply.status, reply.code, 'result' in reply];
const roster = (window: ShareWindow) => window.send(ROSTER, [PROVIDER, getActiveDataOwnerPushStamp()]);

const savedVisibility = (f: ShareEntryFixture) => Object.keys(f.files()).some(file => file.endsWith('provider-share-visibility.json'));

function pendingReshare(f: ShareEntryFixture) {
  f.writeScoped('provider-share-reshare.json', { records: [{ id: RESHARE, key: 'relay-key-0000000001', name: 'Helper', avatar: null, state: 'approved',
    requestedAt: Date.now(), shareId: SHARE, memberId: MEMBER, deviceId: 'guest-pc' }] });
}

test('all 39 share actions of the desktop list are answered over HTTP by the local domain, and changes outside the owner list are pushed once', async t => {
  assert.equal(sameActions, true);
  assert.deepEqual([...ACTIONS], [...PROVIDER_SHARE_COMMAND_ACTIONS]);
  assert.deepEqual([...PROVIDER_SHARE_PURE_NODE_ACTIONS, ...Object.keys(PROVIDER_SHARE_LOCAL_ROUTES)].sort(), [...ACTIONS].sort());
  assert.deepEqual([ACTIONS.length, new Set(ACTIONS).size, [...READS]], [39, 39, ['get-visibility', 'get-run-limits']]);

  const f = await shareEntryFixture(t);
  pendingReshare(f);
  const window = await f.openWindow();
  const refused: string[] = [];
  const answers = new Map<string, unknown>();
  for (const action of ACTIONS) {
    const reply = await command(window, action);
    if (reply.ok) answers.set(action, reply.result);
    else refused.push(`${action} ${reply.code} ${reply.message}`);
  }
  assert.deepEqual(refused, []);
  assert.deepEqual((answers.get('received') as Array<{ shareId: string }>).map(row => row.shareId), [received.shareId]);
  assert.deepEqual((answers.get('get-run-limits') as { usage: unknown }).usage, f.state.runs);
  assert.deepEqual([answers.get('get-visibility'), answers.get('set-visibility')],
    [{ quota: true, usage: false, revision: 0 }, { quota: false, usage: false, revision: 1 }]);
  assert.equal((await command(window, 'export-everything')).code, 'INVALID_PARAMS');

  const exported = await roster(window);
  assert.equal(exported.ok, true, JSON.stringify(exported));
  assert.deepEqual((exported.result as { rows: Array<{ memberId: string; note: string }> }).rows.map(row => [row.memberId, row.note]),
    [[MEMBER, 'friend'], ['member-new', '']]);

  pendingReshare(f);
  await f.service.current()!.refresh();
  const pushed = f.pushed(PUSH.OWNED_CHANGED);
  for (const [action, args, pushes] of [
    ['set-visibility', { providerId: PROVIDER, visibility: { usage: true } }, 1], ['set-member-note', { memberId: MEMBER, note: 'colleague' }, 1],
    ['reshare-decide', { id: RESHARE, decision: 'reject' }, 1], ['set-model-access', { providerId: PROVIDER, models: ['opus'] }, 1],
    ['set-custody', { providerId: PROVIDER, enabled: false }, 1],
    ['create-link', { providerId: PROVIDER }, 0], ['get-visibility', { providerId: PROVIDER }, 0],
  ] as const) {
    const before = f.pushed(PUSH.OWNED_CHANGED);
    assert.equal((await command(window, action, args)).ok, true, action);
    assert.equal(f.pushed(PUSH.OWNED_CHANGED) - before, pushes, action);
  }

  await f.service.current()!.refresh();
  assert.equal(f.pushed(PUSH.OWNED_CHANGED) - pushed, 5);

  const second = await f.openWindow();
  assert.equal((await command(window, 'received')).ok, true);
  window.close();
  for (let tries = 0; tries < 500 && (await command(window, 'received')).ok; tries++);
  assert.equal((await command(window, 'received')).ok, false);
  assert.equal((await command(second, 'received')).ok, true);
});

test('device-link, unproven, unknown and stale-account callers reach neither the domain nor its files', async t => {
  const f = await shareEntryFixture(t);
  const window = await f.openWindow();
  const unproven = await f.openWindow({ unproven: true });
  const owner = getActiveDataOwnerPushStamp();
  const before = f.files();
  const calls = [...['set-visibility', 'approve', 'owned', ...READS].map(action => [COMMAND, [{ action, ...SAMPLE[action] }]] as const), [ROSTER, [PROVIDER, owner]] as const];
  const stale = { ...owner, ownerGeneration: owner.ownerGeneration - 1 };
  for (const [channel, args] of calls) {
    const label = channel + JSON.stringify(args);
    const direct: HostIpcHandlerContext = {
      caller: 'local', callerDocument: window.documentId, owner, signal: new AbortController().signal, registerReplyCheck() {},
    } as HostIpcHandlerContext;
    await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: 'peer-1', channel }, () => f.entry.bindings[channel]([...args], direct)),
      { code: 'PERMISSION_DENIED', message: /local only/ }, label);
    assert.equal((await unproven.send(channel, [...args])).code, 'PERMISSION_DENIED', label);
    for (const document of [null, randomUUID()]) assert.equal((await window.send(channel, [...args], { document })).ok, false, label);
    for (const other of [stale, { ...owner, dataOwnerId: 'someone-else' }]) {
      assert.deepEqual(brief(await window.send(channel, [...args], { owner: other })), [409, 'owner_scope_changed', false], label);
    }
  }
  assert.equal((await window.send(ROSTER, [PROVIDER, stale])).code, 'OWNER_CHANGED');
  assert.deepEqual([f.seen.posts, f.files()], [[], before]);
});

test('a hold leaves only visibility and run limits readable, writes nothing, and the same window works again afterwards', async t => {
  const f = await shareEntryFixture(t);
  const window = await f.openWindow();
  assert.equal((await command(window, 'set-visibility')).ok, true);
  assert.equal((await command(window, 'set-run-limits', { limits: { total: 7, perDevice: 3 } })).ok, true);
  const session = f.service.current();
  f.state.onPush = () => { f.state.onPush = () => {}; f.hold(); };
  const saved = await command(window, 'set-visibility', { providerId: PROVIDER, visibility: { usage: true } });
  assert.deepEqual([f.state.held, saved.result], [true, { quota: false, usage: true, revision: 2 }]);
  const before = f.files();
  const allowed: string[] = [];
  const refusals = new Set<string>();
  for (const action of ACTIONS) {
    const reply = await command(window, action);
    if (reply.ok) allowed.push(action);
    else refusals.add([...brief(reply), reply.message].join(' '));
  }
  assert.deepEqual(allowed, [...READS]);
  assert.deepEqual([...refusals], ['409 PRECONDITION_FAILED false Fixture profile is held']);
  f.state.routeGate = false;
  for (const action of ACTIONS) assert.equal((await command(window, action)).ok, isRead(action), 'behind the route gate: ' + action);
  assert.equal((await roster(window)).ok, false);
  f.state.routeGate = true;
  assert.deepEqual((await command(window, 'get-visibility')).result, { quota: false, usage: true, revision: 2 });
  f.state.runs = { total: 1, devices: 1, largestDevice: 1 };
  const limits = (await command(window, 'get-run-limits')).result as { value: { total: number; perDevice: number }; usage: unknown };
  assert.deepEqual([limits.value.total, limits.value.perDevice, limits.usage], [7, 3, f.state.runs]);
  f.state.runs = null;
  assert.equal((await command(window, 'get-run-limits')).message, 'Remote task usage is unavailable on this computer');
  assert.deepEqual([f.seen.posts, f.files()], [[], before]);

  await f.release();
  assert.equal(f.service.current(), session);
  for (const action of ['owned', 'received', 'set-visibility', 'approve']) assert.equal((await command(window, action)).ok, true, action);
  assert.equal((await roster(window)).ok, true);
});

const ENDINGS: Record<string, (f: ShareEntryFixture) => unknown> = {
  'a hold that is already over': async f => { f.hold(); await f.release(); },
  'a session restart': async f => { assert.equal(await f.service.stop(), true); assert.equal(await f.service.start(), true); },
  'a writer handover': async f => { assert.equal(await f.service.handover({ confirmRetired: () => true }), true); },
  'an account switch': f => { commitVolatileAppSession('cloud', 'share-entry-other', true); f.notify(); },
  'the entry closing': f => { f.entry.close(); },
};
for (const [ending, end] of Object.entries(ENDINGS)) {
  test(`a reply started before ${ending} is refused`, async t => {
    const f = await shareEntryFixture(t);
    const window = await f.openWindow();
    const post = latch();
    f.state.beforePost = post.pass;
    const pending = command(window, 'approve');
    await post.reached;
    const arrived = f.arrival('set-visibility');
    const queued = command(window, 'set-visibility');
    await arrived;
    const read = latch();
    f.state.beforeRoster = read.pass;
    const exporting = roster(window);
    await read.reached;
    f.state.beforePost = f.state.beforeRoster = async () => {};
    const ended = end(f);
    post.release();
    const replies = await Promise.all([pending, queued]);
    read.release();
    replies.push(await exporting);
    await ended;
    for (const reply of replies) assert.deepEqual([reply.ok, 'result' in reply], [false, false], JSON.stringify(reply));
    assert.equal(savedVisibility(f), false);
    const over = ending === 'an account switch' || ending === 'the entry closing';
    for (const action of ['set-visibility', 'received', 'get-visibility']) assert.equal((await command(window, action)).ok, !over, action);
    assert.equal((await roster(window)).ok, !over);
  });
}

test('a shared computer or quota source that does not answer holds up no other window', { timeout: 60_000 }, async t => {
  const f = await shareEntryFixture(t);
  const [first, second] = [await f.openWindow(), await f.openWindow()];
  const peer = latch(), quota = latch();
  f.state.beforePeerReply = peer.pass;
  f.state.beforeQuota = quota.pass;
  const slow = [command(first, 'insights'), command(first, 'quota-account')];
  await Promise.all([peer.reached, quota.reached]);
  for (const action of ['owned', 'set-member', 'set-visibility', 'received']) assert.equal((await command(second, action)).ok, true, action);
  peer.release();
  quota.release();
  for (const reply of await Promise.all(slow)) assert.equal(reply.ok, true, JSON.stringify(reply));
});

test('a session that is stopping takes no further command while the service still reports it, and the next session takes over', async t => {
  const f = await shareEntryFixture(t);
  const window = await f.openWindow();
  assert.equal((await command(window, 'received')).ok, true);
  const released = f.service.current();
  const drain = latch(), save = latch();
  const set = providerShareVisibility.set;
  const slow = t.mock.method(providerShareVisibility, 'set', async function (this: typeof providerShareVisibility, ...args: Parameters<typeof set>) {
    await save.pass();
    return set.apply(this, args);
  });
  const saving = command(window, 'set-visibility');
  await save.reached;
  slow.mock.restore();
  f.state.beforeStop = drain.pass;
  const stopped = f.service.stop();
  await drain.reached;
  assert.equal(f.service.current(), released);
  save.release();
  assert.equal((await saving).ok, false);
  assert.equal(savedVisibility(f), false);
  for (const action of ['set-visibility', 'get-credential-consent', 'owned']) {
    const reply = await command(window, action);
    assert.deepEqual([...brief(reply), reply.message], [409, 'PRECONDITION_FAILED', false, NOT_READY], action);
  }
  assert.equal((await roster(window)).message, NOT_READY);
  assert.equal(savedVisibility(f), false);
  drain.release();
  assert.equal(await stopped, true);
  assert.equal(await f.service.start(), true);
  assert.notEqual(f.service.current(), released);
  assert.equal((await command(window, 'received')).ok, true);
  assert.equal((await command(window, 'set-visibility')).ok, true);
});

for (const [label, retire] of [
  ['stop', (f: ShareEntryFixture) => f.service.stop()],
  ['handover', (f: ShareEntryFixture) => f.service.handover({ confirmRetired: () => true })],
] as const) {
  test(`a held session that is ending via ${label} refuses a late set-visibility reply while still draining`, async t => {
    const f = await shareEntryFixture(t);
    const window = await f.openWindow();
    assert.equal((await command(window, 'set-visibility')).ok, true);
    const released = f.service.current();
    const drain = latch();
    f.state.beforeStop = drain.pass;
    let retiring: Promise<boolean> | undefined;
    try {
      f.state.onPush = () => {
        f.state.onPush = () => {};
        f.hold();
        retiring = retire(f);
      };
      const saving = command(window, 'set-visibility', { providerId: PROVIDER, visibility: { usage: true } });
      await drain.reached;
      assert.equal(f.state.held, true);
      assert.equal(f.service.current(), released);
      const reply = await saving;
      assert.deepEqual([reply.ok, 'result' in reply], [false, false], JSON.stringify(reply));
      f.state.routeGate = false;
      for (const action of ['set-visibility', 'owned']) {
        const blocked = await command(window, action);
        assert.deepEqual([...brief(blocked), blocked.message], [409, 'PRECONDITION_FAILED', false, NOT_READY], action);
      }
      assert.equal((await roster(window)).message, NOT_READY);
      f.state.routeGate = true;
    } finally {
      drain.release();
    }
    assert.equal(await retiring!, label === 'stop');
    if (label === 'stop') {
      f.state.held = false;
      f.notify();
      assert.equal(await f.service.start(), true);
    } else {
      await f.release();
    }
    assert.notEqual(f.service.current(), released);
    assert.deepEqual((await command(window, 'get-visibility')).result, { quota: false, usage: true, revision: 2 });
    assert.equal((await command(window, 'received')).ok, true);
  });
}

test('the share entry and its family are loaded only by each other, the activation, the cutover and the Host wiring, and both channels are registered', () => {
  const root = path.join(import.meta.dirname, '..');
  const users = fs.readdirSync(root, { recursive: true }).map(String).filter(file => /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.')
    && !file.startsWith('test-support') && /provider-share-entry|providerShareEntryCore|providerShareIpcCore|provider-share-host-contract|\/provider-share\.[jt]s/.test(fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(users.sort(), [path.join('agent', 'wave4', 'providerShareIpcCore.ts'),
    ...['domains/index.ts', 'domains/provider-share.ts', 'provider-share-activation.ts', 'provider-share-cutover-production.ts', 'provider-share-cutover.ts',
      'provider-share-entry.ts', 'provider-share.ts', 'wiring/index.ts', 'wiring/provider-share.ts'].map(file => path.join('assembly', path.normalize(file)))]);
  assert.equal(HOST_FAMILY_ASSEMBLY.filter(entry => entry.family === 'provider-share').length, 1);
  for (const channel of [COMMAND, ROSTER]) assert.ok(findHostIpcEntry(channel));
});
