import assert from 'node:assert/strict';
import test from 'node:test';
import { avatarReplies, fixture, report } from './bot-creation-avatar.fixture.js';

const outcome = (pending: Promise<unknown>) => pending.then(
  value => ({ delivered: true as const, value: value as { avatarImageBase64: string } }),
  error => ({ delivered: false as const, code: String((error as { code?: string }).code ?? error) }),
);

test('a portrait still at the gateway when the window reconnects is not handed to the new connection or paid for again', async t => {
  const f = await fixture(t);
  const win = f.openWindow();
  const draft = await win.draft();
  const held = f.holdGateway();
  const pending = outcome(win.avatar(draft.token));
  await f.gw.received.opened;
  await f.reconnect();
  held.open();
  const first = await pending;
  assert.equal(first.delivered, false, 'the reply sent for the old connection never reaches the window');
  assert.match(first.delivered ? '' : first.code, /RESULT_UNKNOWN/, 'the window is told the paid outcome is unknown, not that it failed');
  assert.equal(avatarReplies(f), 0);
  assert.equal(f.gw.posts, 1);
  assert.equal(f.wire.avatarRequests, 1, 'the proxy did not resend the paid request after reconnecting');
  assert.equal(f.local.calls, 0);

  const other = f.openWindow();
  assert.equal((await outcome(other.avatar(draft.token))).delivered, false, 'another window cannot pick up the in-doubt portrait');
  assert.equal(f.gw.posts, 1);

  const retry = await outcome(win.avatar(draft.token));
  assert.equal(retry.delivered, false, 'the draft belongs to the connection that was replaced');
  assert.match(retry.delivered ? '' : retry.code, /PRECONDITION_FAILED/);
  assert.equal(f.gw.posts, 1, 'the refused retry never reaches the gateway');
  assert.equal(f.a.charges(), 1, 'only the portrait the gateway really produced is billed');

  const next = await win.draft();
  const portrait = await win.avatar(next.token);
  assert.equal(f.gw.posts, 2, 'only the user click on the new draft pays again');
  assert.equal(f.a.charges(), 2);
  assert.equal(avatarReplies(f), 1);
  const created = await win.create({ name: next.name, description: next.description,
    creationDraftToken: next.token, avatarImageBase64: portrait.avatarImageBase64 });
  assert.ok(created.id);
  assert.equal(f.a.bots(), 1);
  report(t, f, 'reconnect');
});

test('while one window waits for a late portrait another window cannot read it, and each window creates only with its own result', async t => {
  const f = await fixture(t);
  const winA = f.openWindow();
  const winB = f.openWindow();
  const draftA = await winA.draft();
  const held = f.holdGateway();
  const pendingA = outcome(winA.avatar(draftA.token));
  await f.gw.received.opened;
  const stolen = await outcome(winB.avatar(draftA.token));
  assert.equal(stolen.delivered, false, 'the second window is refused before any paid request');
  assert.equal(f.gw.posts, 1);
  held.open();
  const resultA = await pendingA;
  assert.equal(resultA.delivered, true, 'the waiting window still gets its own late portrait');
  assert.equal(avatarReplies(f), 1);
  assert.equal(f.a.charges(), 1);

  const draftB = await winB.draft();
  const resultB = await winB.avatar(draftB.token);
  assert.equal(f.gw.posts, 2);
  assert.equal(f.a.charges(), 2);
  await assert.rejects(winB.create({ name: draftA.name, description: draftA.description,
    creationDraftToken: draftA.token, avatarImageBase64: resultA.delivered ? resultA.value.avatarImageBase64 : '' }));
  await winA.create({ name: draftA.name, description: draftA.description,
    creationDraftToken: draftA.token, avatarImageBase64: resultA.delivered ? resultA.value.avatarImageBase64 : '' });
  await winB.create({ name: `${draftB.name} B`, description: draftB.description,
    creationDraftToken: draftB.token, avatarImageBase64: resultB.avatarImageBase64 });
  assert.equal(f.a.bots(), 2);
  assert.equal(f.wire.avatarRequests, 3);
  report(t, f, 'two-windows');
});

test('a portrait that arrives after switching to another account and back is neither delivered nor billed again automatically', async t => {
  const f = await fixture(t);
  const win = f.openWindow();
  const draft = await win.draft();
  const held = f.holdGateway();
  const pending = outcome(win.avatar(draft.token));
  await f.gw.received.opened;
  const b = await f.switchAccount();
  await f.returnToFirstAccount();
  held.open();
  const late = await pending;
  assert.equal(late.delivered, false);
  assert.match(late.delivered ? '' : late.code, /RESULT_UNKNOWN/, 'the window is told the paid outcome is unknown');
  assert.equal(avatarReplies(f), 0);
  assert.equal(f.a.charges(), 0, 'the result that landed across the account change is not billed');
  assert.equal(b.invocations(), 0);
  assert.equal(b.charges(), 0);

  const reused = await outcome(win.avatar(draft.token));
  assert.equal(reused.delivered, false, 'the draft from before the switch is unusable in the next session');
  assert.match(reused.delivered ? '' : reused.code, /PRECONDITION_FAILED/);
  assert.equal(f.gw.posts, 1, 'nothing is requested again for the in-doubt portrait');

  const next = await win.draft();
  const portrait = await win.avatar(next.token);
  assert.equal(f.gw.posts, 2);
  assert.equal(f.a.charges(), 1);
  const created = await win.create({ name: next.name, description: next.description,
    creationDraftToken: next.token, avatarImageBase64: portrait.avatarImageBase64 });
  assert.ok(created.id);
  assert.equal(f.a.bots(), 1);
  assert.equal(b.bots(), 0);
  report(t, f, 'switch-and-back', b);
});

test('after a lost portrait reply and a reconnect nothing is resent and only a click on a new draft pays again', async t => {
  const f = await fixture(t);
  const win = f.openWindow();
  const draft = await win.draft();
  f.wire.dropAvatarReplies = 1;
  const lost = await outcome(win.avatar(draft.token));
  assert.equal(lost.delivered, false);
  assert.match(lost.delivered ? '' : lost.code, /RESULT_UNKNOWN/);
  await f.reconnect();
  assert.equal(f.wire.avatarRequests, 1, 'reconnecting does not replay the paid request');
  assert.equal(f.gw.posts, 1);
  assert.equal(f.a.charges(), 1);

  const stale = await outcome(win.avatar(draft.token));
  assert.equal(stale.delivered, false, 'the draft from before the reconnect is expired');
  assert.match(stale.delivered ? '' : stale.code, /PRECONDITION_FAILED/);
  assert.equal(f.gw.posts, 1);

  const next = await win.draft();
  const again = await win.avatar(next.token);
  assert.ok(again.avatarImageBase64.length > 0);
  assert.equal(f.wire.avatarRequests, 3);
  assert.equal(f.gw.posts, 2, 'the explicit click on the new draft is the only new paid request');
  assert.equal(f.a.charges(), 2);
  await win.create({ name: next.name, description: next.description,
    creationDraftToken: next.token, avatarImageBase64: again.avatarImageBase64 });
  assert.equal(f.a.bots(), 1);
  report(t, f, 'lost-then-reconnect');
});
