import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { getSharp } from '../../../desktop/src/main/utils/lazySharp.js';
import { AVATAR, avatarReplies, fixture, report, waitFor } from './bot-creation-avatar.fixture.js';

test('attached avatar generation replaces the local paid handler, runs once on the Host for concurrent clicks, and the avatar creates the drafted companion', async t => {
  const f = await fixture(t);
  const winA = f.openWindow();
  const winB = f.openWindow();
  const draftA = await winA.draft();
  const draftB = await winB.draft();

  const held = f.holdGateway();
  const first = winA.avatar(draftA.token);
  const second = winA.avatar(draftA.token);
  await f.gw.received.opened;
  const stolen = await winB.avatar(draftA.token).then(() => 'delivered', error => (error as { code?: string }).code);
  held.open();
  const [one, two] = await Promise.all([first, second]);
  assert.notEqual(stolen, 'delivered', 'another window cannot read the draft or its portrait');
  assert.equal(one.avatarImageBase64, two.avatarImageBase64);
  const meta = await getSharp()(Buffer.from(one.avatarImageBase64, 'base64')).metadata();
  assert.deepEqual([meta.width, meta.height, meta.format], [256, 256, 'png']);
  assert.equal(f.gw.posts, 1, 'two clicks in the same window share one paid request');
  assert.equal(f.a.invocations(), 1);
  assert.equal(f.a.charges(), 1);
  assert.equal(f.local.calls, 0, 'the Desktop local handler never runs while attached');

  const portraitB = await winB.avatar(draftB.token);
  assert.notEqual(portraitB.avatarImageBase64, '');
  assert.equal(f.gw.posts, 2, 'window B pays only for its own draft');
  assert.equal(f.a.charges(), 2);

  const created = await winA.create({ name: draftA.name, description: draftA.description,
    creationDraftToken: draftA.token, avatarImageBase64: one.avatarImageBase64 });
  assert.equal(f.a.bots(), 1);
  const row = f.a.db.prepare('SELECT avatar FROM bot_profiles WHERE id = ?').get(created.id) as { avatar: string };
  assert.match(row.avatar, /^cindy-media:\/\//, 'the generated portrait becomes the stored avatar');
  const stored = await getSharp()(fs.readFileSync(f.blobFor(row.avatar))).metadata();
  assert.deepEqual([stored.width, stored.height], [256, 256]);
  const ordinary = await winB.create({ id: 'plain-companion', name: 'Plain',
    capabilities: { modelChain: [{ harness: 'claude', providerId: 'cindy', model: 'claude-sonnet-4-6', effort: '', fastMode: false }] } });
  assert.equal(ordinary.id, 'plain-companion', 'ordinary creation keeps working beside the draft path');
  assert.equal(f.local.calls, 0);
  report(t, f, 'concurrent-create');
});

test('a Host started without model access and billing ports refuses the portrait before any paid request and keeps creation working', async t => {
  const f = await fixture(t, { media: 'none' });
  const win = f.openWindow();
  const draft = await win.draft();
  const refused = await win.avatar(draft.token).then(() => 'delivered', error => String((error as { code?: string }).code ?? error));
  assert.equal(refused, 'UNSUPPORTED_CAPABILITY');
  assert.equal(f.gw.posts, 0, 'nothing is sent to the paid gateway');
  assert.equal(f.a.invocations(), 0);
  assert.equal(f.a.charges(), 0);
  assert.equal(f.local.calls, 0, 'the Desktop local paid handler does not take over either');
  const created = await win.create({ name: draft.name, description: draft.description, creationDraftToken: draft.token });
  assert.equal(f.a.bots(), 1);
  assert.ok(created.id, 'the companion is created with its current avatar');
  report(t, f, 'no-media-ports');
});

test('a timed-out avatar call is retried from the stored invocation without a second paid request', async t => {
  const f = await fixture(t);
  const win = f.openWindow();
  const draft = await win.draft();
  const entry = findHostIpcEntry(AVATAR)!;
  const held = f.holdGateway();
  const timeout = new AbortController();
  const document = win.document();
  const timedOut = assert.rejects(f.proxy.invoke(entry, [draft.token],
    { id: document.id, signal: AbortSignal.any([document.signal, timeout.signal]) }));
  await f.gw.received.opened;
  timeout.abort();
  await timedOut;
  held.open();
  await waitFor(() => f.a.states().includes('completed') || f.a.states().includes('complete'), 'the ledger to settle');
  let result: { avatarImageBase64: string } | null = null;
  for (let attempt = 0; attempt < 3 && !result; attempt += 1) {
    result = await win.avatar(draft.token).catch(() => null);
  }
  assert.ok(result, 'the window gets its portrait on retry');
  assert.equal(f.gw.posts, 1, 'the retry reads the stored invocation instead of paying again');
  assert.equal(f.a.charges(), 1);
  report(t, f, 'timeout-retry');
});

test('a portrait reply lost after the Host finished is never resent; only the next user click generates and pays again', async t => {
  const f = await fixture(t);
  const win = f.openWindow();
  const draft = await win.draft();
  f.wire.dropAvatarReplies = 1;
  const lost = await win.avatar(draft.token).then(() => 'delivered', error => String((error as { code?: string }).code ?? error));
  assert.notEqual(lost, 'delivered');
  assert.match(lost, /RESULT_UNKNOWN/, 'the window learns the outcome is unknown instead of getting a stale failure');
  assert.equal(avatarReplies(f), 1, 'the Host finished and answered exactly once');
  assert.equal(f.wire.avatarRequests, 1, 'the proxy never resends the paid write by itself');
  assert.equal(f.gw.posts, 1);
  assert.equal(f.a.charges(), 1);
  assert.equal(f.local.calls, 0, 'no local paid fallback runs after the lost reply');

  const again = await win.avatar(draft.token);
  assert.ok(again.avatarImageBase64.length > 0, 'the next click works with the same draft');
  assert.equal(f.wire.avatarRequests, 2);
  assert.equal(f.gw.posts, 2, 'a click after a completed portrait asks for a new one, as on Desktop');
  assert.equal(f.a.charges(), 2);
  const created = await win.create({ name: draft.name, description: draft.description,
    creationDraftToken: draft.token, avatarImageBase64: again.avatarImageBase64 });
  assert.equal(f.a.bots(), 1);
  assert.ok(created.id);
  report(t, f, 'lost-reply');
});

test('a hold before the paid request blocks it until release, and a hold during it drops the result without a later re-charge', async t => {
  const f = await fixture(t);
  const win = f.openWindow();
  const draft = await win.draft();
  f.hold();
  await assert.rejects(win.avatar(draft.token));
  assert.equal(f.gw.posts, 0, 'nothing is requested while the profile is held');
  f.release();
  const ok = await win.avatar(draft.token);
  assert.ok(ok.avatarImageBase64.length > 0);
  assert.equal(f.gw.posts, 1);
  assert.equal(f.a.charges(), 1);

  const second = await win.draft();
  const held = f.holdGateway();
  const pending = win.avatar(second.token);
  await f.gw.received.opened;
  f.hold();
  held.open();
  await assert.rejects(pending);
  f.release();
  const before = avatarReplies(f);
  await win.avatar(second.token).catch(() => null);
  assert.equal(f.gw.posts, 2, 'the released retry reuses the in-doubt invocation and never posts again');
  assert.equal(f.a.charges(), 1, 'the result that came back during the hold was not billed or stored');
  assert.equal(avatarReplies(f), before, 'the in-doubt portrait is not handed out after release');
  report(t, f, 'hold-release');
});

test('an owner write drain during the paid request drops the portrait unbilled, and a draft after the drain is drawn and billed once', async t => {
  const f = await fixture(t);
  const win = f.openWindow();
  const draft = await win.draft();
  const held = f.holdGateway();
  const pending = win.avatar(draft.token);
  await f.gw.received.opened;
  f.drainOwnerWrites();
  held.open();
  await assert.rejects(pending);
  f.endOwnerWriteDrain();
  assert.equal(f.gw.posts, 1);
  assert.equal(f.a.charges(), 0, 'the portrait that came back during the drain is not billed or stored');
  const before = avatarReplies(f);
  await win.avatar(draft.token).catch(() => null);
  assert.equal(f.gw.posts, 1, 'the retry after the drain reuses the in-doubt invocation and never posts again');
  assert.equal(avatarReplies(f), before, 'the in-doubt portrait is not handed out after the drain');

  const next = await win.draft();
  const ok = await win.avatar(next.token);
  assert.ok(ok.avatarImageBase64.length > 0);
  assert.equal(f.gw.posts, 2);
  assert.equal(f.a.charges(), 1, 'billing after the drain is recorded once');
  report(t, f, 'drain-release');
});

test('switching account or database mid-request delivers nothing, writes nothing to the new owner, and the old draft stays unusable there', async t => {
  const f = await fixture(t);
  const win = f.openWindow();
  const draft = await win.draft();
  const held = f.holdGateway();
  const pending = win.avatar(draft.token).then(() => 'delivered', () => 'refused');
  await f.gw.received.opened;
  f.switchDatabase();
  held.open();
  assert.equal(await pending, 'refused');
  assert.equal(f.a.charges(), 0, 'a replaced database is not billed');

  const second = f.openWindow();
  const draft2 = await second.draft();
  const held2 = f.holdGateway();
  const pending2 = second.avatar(draft2.token).then(() => 'delivered', () => 'refused');
  await f.gw.received.opened;
  const b = await f.switchAccount();
  held2.open();
  assert.equal(await pending2, 'refused');
  await f.resubscribe();
  const other = f.openWindow();
  const crossAccount = await other.avatar(draft2.token).then(() => 'delivered', () => 'refused');
  assert.equal(crossAccount, 'refused', 'the next account cannot use the previous account draft');
  assert.equal(b.invocations(), 0);
  assert.equal(b.charges(), 0);
  assert.equal(f.gw.posts, 2);
  assert.equal(avatarReplies(f), 0);
  report(t, f, 'switch', b);
});

test('closing or reloading the window drops its in-flight portrait and the token dies with the document', async t => {
  const f = await fixture(t);
  const winA = f.openWindow();
  const winB = f.openWindow();
  const draft = await winA.draft();
  const held = f.holdGateway();
  const pending = winA.avatar(draft.token).then(() => 'delivered', () => 'refused');
  await f.gw.received.opened;
  winA.close();
  held.open();
  assert.equal(await pending, 'refused');
  assert.equal(await winB.avatar(draft.token).then(() => 'delivered', () => 'refused'), 'refused');

  const winC = f.openWindow();
  const draftC = await winC.draft();
  winC.navigate();
  assert.equal(await winC.avatar(draftC.token).then(() => 'delivered', () => 'refused'), 'refused',
    'a reloaded document cannot reuse the previous document draft');
  assert.equal(f.gw.posts, 1, 'only the closed window request reached the gateway');
  assert.equal(avatarReplies(f), 0, 'no portrait left the Host for a retired document');
  report(t, f, 'close-reload');
});
