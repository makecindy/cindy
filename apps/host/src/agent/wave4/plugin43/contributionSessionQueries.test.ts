import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { REMOTE_RESOURCE_INVOKE_CHANNEL } from '@cindy/device-link';
import { runDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { createSessionHarness, runPeer } from './contributionSession.fixture.js';

const API = '/api/plugin-contributions';
const T0 = '2026-12-01T00:00:00.000Z';
const PLUGIN = 'plugin-1';
const RELEASE = { releaseId: 'release-1', sha256: 'a'.repeat(64), revision: T0 };
const CANCEL = `POST ${API}/plugins/${PLUGIN}/releases/${RELEASE.releaseId}/cancel-review`;

async function catalog(t: TestContext) {
  const f = await createSessionHarness(t);
  const server = { review: 'pending', member: f.ownerId, cursors: [] as Array<string | null> };
  const envelope = () => ({ subject: { authority: f.backend.origin, membershipId: server.member }, queriedAt: T0 });
  const revision = { releaseId: RELEASE.releaseId, sha256: RELEASE.sha256, displayUpdatedAt: T0 };
  const submission = (reviewStatus: string) => ({
    submissionId: 'submission-1', releaseId: RELEASE.releaseId, version: '1.0.0', submittedAt: T0,
    publishSource: 'member_upload', source: 'manual', revision, revisionState: 'current', reviewStatus,
    ...(reviewStatus === 'cancelled' && { cancelledAt: T0 }), decidedAt: reviewStatus === 'pending' ? null : T0, reason: null,
    actions: { canCancelReview: reviewStatus === 'pending' },
  });
  const plugin = (pluginId: string) => ({
    pluginId, ghostId: pluginId === PLUGIN ? 'sample' : 'other', scope: 'public', namespace: null, name: pluginId, description: null,
    icon: null, market: { pluginStatus: 'active', currentRelease: null, available: false, unavailableReason: 'not_listed' },
    latestSubmission: submission(server.review), updatedAt: T0, actions: { canSubmit: true, canViewMarket: false },
  });
  const replies = f.backend.replies;
  replies.set(`GET ${API}/plugins`, (url: URL) => {
    const cursor = url.searchParams.get('cursor');
    server.cursors.push(cursor);
    return cursor === 'page-2'
      ? { ...envelope(), plugins: [plugin('plugin-2')], nextCursor: null }
      : { ...envelope(), plugins: [plugin(PLUGIN)], nextCursor: 'page-2' };
  });
  replies.set(`GET ${API}/plugins/${PLUGIN}`, () => ({ ...envelope(), plugin: plugin(PLUGIN), latestSubmissionContent: null,
    history: { events: [], nextCursor: null } }));
  replies.set(`GET ${API}/plugins/${PLUGIN}/releases`, () => ({ ...envelope(), releases: [submission(server.review)], nextCursor: null }));
  replies.set(`GET ${API}/plugins/${PLUGIN}/submissions/submission-1`, () => ({ ...envelope(), submission: submission(server.review),
    content: null, receipt: { submissionId: 'submission-1', operationId: 'operation', pluginId: PLUGIN, releaseId: RELEASE.releaseId,
      ghostId: 'sample', version: '1.0.0', source: 'manual', submittedAt: T0, uploadedPackage: { sha256: RELEASE.sha256, sizeBytes: 256 },
      releaseRevision: revision, outcome: 'submitted_for_review' } }));
  replies.set(CANCEL, () => {
    server.review = 'cancelled';
    return { ...envelope(), pluginId: PLUGIN, submission: submission('cancelled') };
  });
  const intents = path.join(f.boot.ownerRoot, 'plugin-contributions', 'cancel-review');
  return {
    ...f, server, intents,
    cancels: () => f.backend.hits.filter(hit => `${hit.method} ${hit.path}` === CANCEL).length,
    markers: () => (fs.existsSync(intents) ? fs.readdirSync(intents) : []),
  };
}

test('the task reads its own plugins page by page and every reply is rechecked against the account before it returns', async t => {
  const f = await catalog(t);
  const author = f.session('author');

  const first = await author.list();
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(first.result.plugins.map((p: { pluginId: string }) => p.pluginId), [PLUGIN]);
  assert.equal(first.result.nextCursor, 'page-2');
  const second = await author.list('page-2');
  assert.deepEqual(second.result.plugins.map((p: { pluginId: string }) => p.pluginId), ['plugin-2']);
  assert.deepEqual(f.server.cursors, [null, 'page-2']);
  assert.equal((await author.detail(PLUGIN)).result.plugin.pluginId, PLUGIN);
  const version = await author.submission(PLUGIN, 'submission-1');
  assert.equal(version.result.uploadedSha256, RELEASE.sha256, JSON.stringify(version));

  author.live.current = false;
  assert.equal((await author.list()).ok, true, 'reading does not need write access, as on Desktop');
  author.live.current = true;
  author.live.allowed = false;
  assert.equal((await author.list()).errorCode, 'PERMISSION_DENIED');
  author.live.allowed = true;
  const borrowed = await runDeviceLinkInvokeContext({ controllerDeviceId: 'device-1', channel: REMOTE_RESOURCE_INVOKE_CHANNEL },
    () => author.list());
  assert.equal(borrowed.ok, false, 'a device link context cannot borrow the task source');

  f.server.member = 'someone-else';
  const foreign = await author.detail(PLUGIN);
  assert.equal(foreign.ok, false, 'a reply for another member is never returned');
  assert.equal(foreign.result, undefined);
  f.server.member = f.ownerId;

  f.state.afterFetch = async route => {
    if (route === `${API}/plugins`) { f.state.held = true; f.state.generation++; }
  };
  const duringHold = await author.list();
  assert.equal(duringHold.ok, false, 'a reply that arrives after a hand-over hold began is withheld');
  assert.equal(duringHold.result, undefined);
  f.state.held = false;
  f.state.afterFetch = async route => {
    if (route === `${API}/plugins`) f.boot.auth.switchAccount('someone-else');
  };
  const switched = await author.list();
  assert.equal(switched.ok, false, 'a reply that arrives after the account changed is withheld');
  assert.equal(switched.result, undefined);
  f.state.afterFetch = async () => {};

  await f.boot.owners.retire();
  assert.equal((await author.submission(PLUGIN, 'submission-1')).ok, false, 'no reads after Host exit');
  assert.equal(f.cancels(), 0);
});

test('cancelling a review needs an explicit approval, rechecks the confirmed version and is not sent twice', async t => {
  const f = await catalog(t);
  const author = f.session('author');

  const refused = await author.cancelReview(PLUGIN, RELEASE);
  assert.deepEqual(refused, { ok: false, errorCode: 'MUTATION_CANCELLED' });
  assert.equal(f.confirmations.length, 1);
  assert.deepEqual(f.confirmations[0].metadata, { hostOwnedConfirmation: 'plugin_contribution' });
  assert.deepEqual([f.confirmations[0].input.prepared_id, f.confirmations[0].input.ghost_id, f.confirmations[0].input.sha256],
    [RELEASE.releaseId, PLUGIN, RELEASE.sha256]);

  const stale = await author.cancelReview(PLUGIN, { ...RELEASE, sha256: 'b'.repeat(64) });
  assert.equal(stale.errorCode, 'CONTRIBUTION_REVISION_STALE');
  assert.equal(f.confirmations.length, 1, 'a stale version is refused before asking');
  assert.equal(f.cancels(), 0);

  f.decisions.push('allow');
  const done = await author.cancelReview(PLUGIN, RELEASE);
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.result.reviewStatus, 'cancelled');
  const replay = await author.cancelReview(PLUGIN, RELEASE);
  assert.equal(replay.ok, true);
  assert.equal(f.confirmations.length, 2, 'an already cancelled review is not confirmed again');
  assert.equal(f.cancels(), 1);
  assert.deepEqual(f.markers(), []);

  const bypass = await catalog(t);
  const full = bypass.session('full', 'bypassPermissions');
  assert.equal((await full.cancelReview(PLUGIN, RELEASE)).ok, true);
  assert.equal(bypass.confirmations.length, 0, 'Full Access cancels without a prompt');
  assert.equal(bypass.cancels(), 1);
});

test('a review that ends, a hold, a withdrawn permission or an account switch during the confirmation never sends the cancellation', async t => {
  const f = await catalog(t);
  const author = f.session('author');
  const attempt = async (change: () => void) => {
    f.decisions.push('allow');
    f.onConfirm(change);
    const result = await author.cancelReview(PLUGIN, RELEASE);
    f.onConfirm(() => {});
    return result;
  };

  assert.equal((await attempt(() => { f.server.review = 'approved'; })).ok, false);
  f.server.review = 'pending';
  assert.equal((await attempt(() => { f.state.held = true; f.state.generation++; })).ok, false);
  f.state.held = false;
  assert.equal((await attempt(() => { author.live.allowed = false; })).errorCode, 'PERMISSION_DENIED');
  author.live.allowed = true;
  assert.equal((await attempt(() => { author.live.current = false; })).ok, false);
  author.live.current = true;
  assert.equal((await attempt(() => f.boot.auth.switchAccount('someone-else'))).ok, false);

  assert.equal(f.confirmations.length, 5);
  assert.equal(f.cancels(), 0);
  assert.deepEqual(f.markers(), []);
});

test('the window and tasks share one cancellation ledger: a concurrent or replayed cancel after a lost receipt is never resent', async t => {
  const f = await catalog(t);
  const author = f.session('author', 'bypassPermissions');
  const second = f.session('second', 'bypassPermissions');
  const win = await f.boot.openWindow();
  const held = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const original = f.backend.replies.get(CANCEL) as () => unknown;
  f.backend.replies.set(CANCEL, async () => {
    reached.resolve();
    await held.promise;
    return original();
  });
  f.state.afterFetch = async route => {
    if (route.endsWith('/cancel-review')) {
      f.server.review = 'pending';
      throw new Error('receipt lost');
    }
  };

  const inFlight = author.cancelReview(PLUGIN, RELEASE);
  await reached.promise;
  assert.equal((await second.cancelReview(PLUGIN, RELEASE)).errorCode, 'RESULT_UNKNOWN');
  const fromWindow = await win.exec('plugin-contributions:cancel-review', { pluginId: PLUGIN, release: RELEASE });
  assert.equal(fromWindow.body.error?.code, 'RESULT_UNKNOWN', JSON.stringify(fromWindow.body));
  held.resolve();
  assert.equal((await inFlight).errorCode, 'RESULT_UNKNOWN', 'an unconfirmed result is kept for reconciliation');
  assert.equal(f.markers().length, 1);
  f.state.afterFetch = async () => {};

  assert.equal((await author.cancelReview(PLUGIN, RELEASE)).errorCode, 'RESULT_UNKNOWN');
  const windowReplay = await win.exec('plugin-contributions:cancel-review', { pluginId: PLUGIN, release: RELEASE });
  assert.equal(windowReplay.body.error?.code, 'RESULT_UNKNOWN', JSON.stringify(windowReplay.body));
  assert.equal(f.cancels(), 1);

  f.server.review = 'cancelled';
  const reconciled = await win.exec('plugin-contributions:cancel-review', { pluginId: PLUGIN, release: RELEASE });
  assert.equal(reconciled.body.result?.reviewStatus, 'cancelled', JSON.stringify(reconciled.body));
  assert.equal((await author.cancelReview(PLUGIN, RELEASE)).ok, true);
  assert.equal(f.cancels(), 1);
  assert.deepEqual(f.markers(), []);

  await f.boot.owners.retire();
  f.server.review = 'pending';
  assert.equal((await author.cancelReview(PLUGIN, RELEASE)).ok, false, 'no cancellation after Host exit');
  assert.equal(f.cancels(), 1);
});

test('a cancellation whose receipt was lost before the Host exited is reconciled by the next Host process and never sent again', async t => {
  const f = await catalog(t);
  const author = f.session('author', 'bypassPermissions');
  f.backend.replies.set(CANCEL, () => ({ subject: { authority: f.backend.origin, membershipId: f.ownerId }, queriedAt: T0, pluginId: PLUGIN }));
  f.state.afterFetch = async route => {
    if (route.endsWith('/cancel-review')) throw new Error('receipt lost');
  };
  assert.equal((await author.cancelReview(PLUGIN, RELEASE)).errorCode, 'RESULT_UNKNOWN');
  assert.equal(f.markers().length, 1);
  await f.boot.owners.retire();
  f.boot.closeDb();
  await f.boot.releaseLease();

  let reads = 0;
  f.backend.hooks.set(`GET ${API}/plugins/${PLUGIN}/releases`, () => {
    if (++reads === 2) f.server.review = 'cancelled';
  });
  const next = await runPeer(f.root, {
    mode: 'cancel-review-replay', root: f.root, profile: f.profile, importSource: f.importSource,
    tempDir: f.tempDir, backendOrigin: f.backend.origin, ownerId: f.ownerId, instanceId: f.instanceId(),
    cancelReview: { pluginId: PLUGIN, release: RELEASE },
  });
  assert.notEqual(next.pid, process.pid);
  const [pending, reconciled] = next.replays as Array<{ code: string | null; reviewStatus: string | null; markers: number }>;
  assert.deepEqual(pending, { code: 'RESULT_UNKNOWN', reviewStatus: null, markers: 1 },
    'the next Host process does not resend while the review is still pending');
  assert.deepEqual(reconciled, { code: null, reviewStatus: 'cancelled', markers: 0 });
  assert.equal(reads, 2);
  assert.equal(f.cancels(), 1);
});
