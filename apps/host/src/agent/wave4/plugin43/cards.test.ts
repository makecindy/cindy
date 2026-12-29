import assert from 'node:assert/strict';
import { parseAttachmentOssRef } from '@cindy/device-link';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../../desktop/src/main/localDb/schema.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { createEventHub } from '../../../events.mjs';
import { createHostConfirmations } from '../../../host-confirmations.js';
import { createHostIpcRoute } from '../../../ipc-route.mjs';
import { resolveHostRegion } from '../../../profile-path.mjs';
import { createHostServer } from '../../../server.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import type { InstalledGhost } from '../../../../../desktop/src/shared/ghost.js';
import { GhostCardService } from '../../../../../desktop/src/main/cindy-brain/cardService.js';
import { sanitizeGhostCardHtml } from '../../../../../desktop/src/main/cindy-brain/cardSanitizer.js';
import { upsertGhostCard } from '../../../../../desktop/src/main/cindy-brain/cardStoreDb.js';
import { renderMailCard } from '../../../../../desktop/src/main/cindy-brain/mailCards.js';
import { uploadRemoteMailAttachment } from '../../../../../desktop/src/main/cindy-brain/remoteMailAttachment.js';
import { PluginInvocations } from '../../../../../desktop/src/main/plugin-usage/invocations.js';
import { createPluginCards, type PluginCardPorts } from './cards.js';
import { MailAttachmentConfirmations } from './mailAttachmentConfirmation.js';

const channel = 'ghosts:cards-test';
const entry: HostIpcEntry = {
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write',
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};
const id = '_ns__acme__hello';
const { join } = path;
type Hook = () => void;

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'plugin-cards-')));
  const profile = join(root, 'CindyHost', resolveHostRegion());
  const importSource = join(root, 'source'), picked = join(root, 'picked');
  for (const dir of [profile, importSource, picked]) fs.mkdirSync(dir, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const state = {
    active: true, held: false, running: false, generation: 0, run: {}, revision: 'r1', used: 0, token: true,
    fail: false, pick: 'local', uploads: 0, stages: 0, accepted: 0, activities: 0, attempts: 0,
    wake: undefined as Hook | undefined, onReply: undefined as Hook | undefined, onPick: undefined as Hook | undefined,
    other: undefined as Parameters<PluginCardPorts['pick']>[0] | undefined,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.active); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root); configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp(), dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'account.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
  db.exec('CREATE TABLE ghost_cards(call_id TEXT PRIMARY KEY,ghost_id TEXT,session_id TEXT,html TEXT,height INTEGER,v INTEGER,updated_at INTEGER)');
  db.exec('CREATE TABLE receipts(click TEXT PRIMARY KEY, kind TEXT)');
  const events: unknown[] = [];
  const cards = new GhostCardService({
    hasCardSlot: key => key === id, sanitize: sanitizeGhostCardHtml, persist: row => upsertGhostCard(row),
    broadcast: push => events.push(push),
  });
  const save = (html: string) => upsertGhostCard({ callId: 'call', ghostId: id, sessionId: 's', html, height: 70, v: 1, updatedAt: 1 });
  await save('<button data-ghost-action="go" data-ghost-pending-label="Working">Go</button>');
  const usage = new PluginInvocations({
    scope: () => state.revision,
    observe(key, source) {
      assert.equal(key, id);
      assert.equal(source.origin, 'user');
      assert.equal(source.sessionId, 's');
      return {
        isCurrent: () => state.active, settled: () => assert.fail(),
        accepted(click, kind) {
          state.used++;
          db.prepare('INSERT INTO receipts VALUES (?,?)').run(click, kind);
        },
      };
    },
  });
  const file = join(picked, 'note.txt'), staged = join(picked, 'snapshot');
  fs.writeFileSync(file, 'test');
  const sent: Array<{ clickId: string; spawnCallId: string; userActionToken: string; mailAttachment?: { path: string } }> = [];
  let notice = Promise.withResolvers<void>(), now = 100;
  const timers = new Map<Hook, number>();
  function tick(ms: number) {
    now += ms;
    for (const [fn, deadline] of [...timers]) if (deadline <= now) { timers.delete(fn); fn(); }
  }
  const api = createPluginCards({
    cards, usage, current: () => state.active, admission: () => lease, holdGeneration: () => state.generation,
    getGhostReadOnly: key => key === id ? {
      dir: picked, instanceKey: id, namespace: 'acme', enabled: true, approval: { state: 'approved', revision: state.revision },
      manifest: { id: 'hello', card: {}, mail: true },
    } as InstalledGhost : null,
    generation: () => state.running ? state.run : null,
    async wake(_, check) { check(); state.running = true; state.wake?.(); },
    issueUserActionToken: () => state.token ? 'issued' : null,
    send(key, run, payload) {
      state.attempts++;
      assert.equal(key, id);
      assert.equal(run, state.run);
      if (state.fail) return false;
      sent.push(payload as typeof sent[number]);
      notice.resolve();
      return true;
    },
    activity() { state.activities++; return () => { state.activities--; }; },
    available: async () => false, publish: change => events.push(change),
    clock: {
      now: () => now,
      setTimer(fn, ms) { timers.set(fn, now + ms); return fn; },
      clearTimer(fn) { timers.delete(fn as Hook); },
    },
    async pick(registration, inline, session) {
      assert.equal(session, 's');
      assert.equal(inline, false);
      const source = { registration: state.other ?? registration, check: () => assert.ok(state.active) };
      state.other = registration;
      state.onPick?.();
      if (state.pick === 'cancel') return null;
      if (state.pick === 'local') return { ...source, path: file };
      const { attachment } = await uploadRemoteMailAttachment({
        pick: async () => file, mimeOf: () => 'text/plain',
        async upload(name, opts) {
          state.uploads++;
          const bytes = await fs.promises.readFile(name);
          return { key: 'attachment/item', size: bytes.length, contentType: opts.contentType,
            sha256: createHash('sha256').update(bytes).digest('hex') };
        },
      });
      assert.ok(attachment);
      return { ...source, upload: attachment };
    },
    async stage(_, bytes) { state.stages++; await fs.promises.writeFile(staged, bytes); return staged; },
    async materialize(_, message, sendOpts) {
      state.stages++;
      assert.equal(parseAttachmentOssRef((message as { content: [{ path: string }] }).content[0].path)?.ossKey, 'attachment/item');
      await fs.promises.writeFile(staged, state.pick === 'corrupt' ? 'bad' : 'test');
      return { message: { content: [{ path: staged }] }, sendOpts, cleanupAfterAcceptance() { state.accepted++; },
        cleanupBeforeAcceptance: () => fs.promises.unlink(staged) };
    },
  });
  cleanup.push(api.close);
  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });
  const token = randomUUID(), instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId, entries: [entry], readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: { async [channel](args, ctx) {
      const document = controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent });
      assert.ok(document);
      const scope = { ...document, assertBeforeCommit: lease.assertCurrent };
      const params = args[0] as unknown[];
      if (!params.length) return api.snapshot(ctx, scope);
      const result = await api.action(ctx, scope, params);
      await state.onReply?.();
      return result;
    } },
  });
  const server = createHostServer({
    instanceId, token, events: createEventHub(), ipcRoute: route,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => !!getCurrentDbClientSnapshot(),
    connectController(caller: string, send: Parameters<typeof controllers.connect>[1]) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument: (id: string, deliver: typeof send) => disconnect.registerDocument(id, owner, deliver),
      });
    },
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  cleanup.push(async () => {
    controllers.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  async function window() {
    const document = randomUUID();
    const headers = {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': 'A', 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
      'x-cindy-ipc-document': document, 'x-cindy-ipc-contract': hostIpcFingerprint(entry), 'content-type': 'application/json',
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
      onState: s => { if (s.status === 'connected') ready.resolve(); },
      onError: ready.reject, onEvent: () => assert.fail('Unexpected event'),
    });
    cleanup.push(stream.stop);
    await ready.promise;
    const post = async (key: string, body: object) => {
      const response = await fetch(base + '/api/ipc/' + encodeURIComponent(key), {
        method: 'POST', headers, body: JSON.stringify({ owner, ...body }),
      });
      return { status: response.status, ...await response.json() as { ok: boolean; result: unknown; error?: { code: string } } };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    return {
      snapshot: () => post(channel, { documentTicket: opened.result, args: [[]] }),
      call: (action = 'go', ...params: unknown[]) => post(channel, { documentTicket: opened.result, args: [['call', action, ...params]] }),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: opened.result }),
    };
  }
  function ack(clickId: string, status = 'done', run = state.run, key = id, callId = 'call') {
    return api.acknowledge(key, run, { type: 'card-action-ack', clickId, status, callId });
  }
  async function wait(action: Promise<unknown>) {
    await Promise.race([notice.promise, action.then(value => assert.fail(JSON.stringify(value)))]);
    notice = Promise.withResolvers<void>();
    return sent.at(-1)!;
  }
  return { api, cards, state, sent, wait, window, tick, timers, save, ack, events, file, staged, occupancy, client,
    noSend: <T>(action: Promise<T>) => Promise.race([action, notice.promise.then(() => assert.fail('unexpected send'))]),
    hold() { state.held = true; state.generation++; },
    rows: () => db.prepare('SELECT * FROM receipts').all(),
  };
}

test('reopen persisted card, share pending, account once on ACK and finish on update', async t => {
  const f = await fixture(t), a = await f.window(), b = await f.window();
  assert.equal(f.cards.callInfoOf('call'), null);
  const result = a.call(), { clickId, userActionToken } = await f.wait(result);
  assert.equal(userActionToken, 'issued');
  assert.match(JSON.stringify(f.events), new RegExp(clickId));
  assert.equal(f.cards.callInfoOf('call')?.ghostId, id);
  assert.equal(f.state.activities, 1);
  assert.deepEqual((await b.snapshot()).result, { call: { clickId, actionId: 'go', label: 'Working', phase: 'pending' } });
  assert.deepEqual((await b.call()).result, { ok: false });
  assert.equal(f.sent.length, 1);
  assert.equal(f.state.used, 0);
  assert.ok(f.ack(clickId, 'accepted'));
  assert.deepEqual((await result).result, { ok: true });
  assert.ok(f.ack(clickId, 'accepted'));
  assert.deepEqual(f.rows(), [{ click: clickId, kind: 'card-action' }]);
  assert.equal(f.state.used, 1);
  f.api.updated(id, {}, 'call', 'old');
  assert.equal(f.state.activities, 1);
  f.api.updated(id, f.state.run, 'call', 'updated');
  assert.deepEqual((await b.snapshot()).result, {});
  assert.equal(f.state.activities, 0);
  assert.equal(f.timers.size, 0);
});

test('a matching result card confirms a slow labeled action without an ACK', async t => {
  const f = await fixture(t), win = await f.window();
  const action = win.call(), { spawnCallId } = await f.wait(action);
  assert.notEqual(spawnCallId, 'call');
  f.tick(4000);
  assert.match(JSON.stringify((await win.snapshot()).result), /slow/);
  f.api.updated(id, f.state.run, spawnCallId, '<p>Result</p>');
  assert.deepEqual((await action).result, { ok: true });
  assert.equal(f.state.used, 0);
  assert.equal(f.state.activities, 0);
  assert.equal(f.timers.size, 0);
});

test('an in-place result confirms a labeled action without an ACK', async t => {
  const f = await fixture(t), win = await f.window();
  const action = win.call();
  await f.wait(action);
  f.api.updated(id, f.state.run, 'call', '<p>Done</p>');
  assert.deepEqual((await action).result, { ok: true });
  assert.deepEqual((await win.snapshot()).result, {});
  assert.equal(f.state.used, 0);
  assert.equal(f.state.activities, 0);
  assert.equal(f.timers.size, 0);
});

test('an in-place refresh still offering the labeled action cannot mask rejection', async t => {
  const f = await fixture(t), win = await f.window();
  const action = win.call(), { clickId } = await f.wait(action);
  f.api.updated(id, f.state.run, 'call', '<button data-ghost-action="go">Go again</button>');
  assert.ok(f.api.isPendingLocked('call'));
  assert.ok(f.ack(clickId, 'rejected'));
  assert.deepEqual((await action).result, { ok: false });
});

for (const mode of ['original', 'refresh'] as const) test('an in-place update confirms an unlabeled action without an ACK: ' + mode, async t => {
  const f = await fixture(t), win = await f.window();
  const button = '<button data-ghost-action="go">Refresh</button>';
  await f.save(`<p>v1</p>${button}`);
  const action = win.call();
  await f.wait(action);
  const nextHtml = mode === 'original' ? '<p>Result</p>' : `<p>v2 new data</p>${button}`;
  f.api.updated(id, f.state.run, 'call', nextHtml);
  assert.deepEqual((await win.snapshot()).result, {});
  assert.equal(f.state.activities, 0);
  assert.equal(f.timers.size, 0);
  assert.deepEqual((await action).result, { ok: true });
  assert.equal(f.state.used, 0);
});

for (const scenario of ['timeout', 'stale', 'hold', 'in-place hold']) test('a card update cannot confirm an unmatched action: ' + scenario, async t => {
  const f = await fixture(t), win = await f.window();
  const button = '<button data-ghost-action="go">Go</button>';
  await f.save(button);
  const action = win.call(), { spawnCallId } = await f.wait(action);
  assert.notEqual(spawnCallId, 'call');
  if (scenario === 'hold' || scenario === 'in-place hold') f.hold();
  if (scenario !== 'timeout') {
    const target = scenario === 'in-place hold' ? 'call' : spawnCallId;
    const html = scenario === 'in-place hold' ? `<p>v2</p>${button}` : '<p>Result</p>';
    f.api.updated(id, scenario === 'stale' ? {} : f.state.run, target, html);
  }
  f.tick(8000);
  assert.deepEqual((await action).result, { ok: false });
  assert.equal(f.state.used, 0);
  assert.equal(f.state.activities, 0);
  assert.equal(f.timers.size, 0);
});

test('a card refresh while the plugin wakes up neither answers nor loses the click', { timeout: 30_000 }, async t => {
  const f = await fixture(t), win = await f.window();
  f.state.wake = () => f.api.updated(id, f.state.run, 'call', '<p>Refreshed</p>');
  const action = win.call(), { clickId } = await f.wait(action);
  assert.equal(f.sent.length, 1);
  assert.ok(f.api.isPendingLocked('call'));
  assert.equal(f.state.activities, 1);
  f.api.updated(id, f.state.run, 'call', '<p>Done</p>');
  assert.deepEqual((await action).result, { ok: true });
  assert.equal(f.ack(clickId), false);
  assert.equal(f.state.activities, 0);
  assert.equal(f.timers.size, 0);
});

test('an answer goes to the current click after an older one was released without a reply', { timeout: 30_000 }, async t => {
  const f = await fixture(t), win = await f.window();
  await f.save('<button data-ghost-action="open">Open</button><button data-ghost-action="go" data-ghost-pending-label="Working">Go</button>');
  const older = win.call('open'), first = await f.wait(older);
  f.tick(8000);
  assert.deepEqual((await older).result, { ok: false });
  const newer = win.call(), second = await f.wait(newer);
  assert.equal(f.ack(first.clickId), false);
  assert.ok(f.api.isPendingLocked('call'));
  f.api.updated(id, f.state.run, 'call', '<p>Done</p>');
  assert.deepEqual((await newer).result, { ok: true });
  assert.notEqual(second.clickId, first.clickId);
  assert.deepEqual((await win.snapshot()).result, {});
  assert.equal(f.state.activities, 0);
  assert.equal(f.timers.size, 0);
});

test('lost ACK times out, old click cannot release a new action', async t => {
  const f = await fixture(t), a = await f.window();
  const first = a.call(), old = await f.wait(first);
  f.tick(4000);
  assert.match(JSON.stringify((await a.snapshot()).result), /slow/);
  f.tick(41000);
  assert.deepEqual((await first).result, { ok: false });
  assert.match(JSON.stringify((await a.snapshot()).result), /unconfirmed/);
  assert.equal(f.state.used, 0);
  const second = a.call(), next = await f.wait(second);
  assert.notEqual(next.clickId, old.clickId);
  assert.equal(f.ack(old.clickId), false);
  assert.equal(f.ack(next.clickId, 'done', {}, id), false);
  assert.equal(f.ack(next.clickId, 'done', f.state.run, 'other'), false);
  assert.equal(f.ack(next.clickId, 'done', f.state.run, id, 'other'), false);
  assert.match(JSON.stringify((await a.snapshot()).result), new RegExp(next.clickId));
  assert.ok(f.ack(next.clickId, 'rejected'));
  assert.deepEqual((await second).result, { ok: false });
  f.api.retire(id, f.state.run);
  assert.deepEqual((await a.snapshot()).result, {});
  assert.equal(f.state.used, 0);
});

for (const fault of ['revision', 'run', 'retire', 'close', 'hold']) test('invalidate ACK ' + fault, async t => {
  const f = await fixture(t), a = await f.window(), run = f.state.run;
  const result = a.call(), { clickId } = await f.wait(result);
  if (fault === 'revision') f.state.revision = 'r2';
  if (fault === 'run') f.state.run = {};
  if (fault === 'retire') f.api.retire(id, run);
  if (fault === 'close') f.api.close();
  if (fault === 'hold') f.hold();
  assert.equal(f.ack(clickId, 'done', run), false);
  if (fault === 'retire' || fault === 'close') assert.equal(f.timers.size, 0);
  f.tick(45000);
  assert.notDeepEqual((await result).result, { ok: true });
  assert.equal(f.state.used, 0);
  assert.equal(f.state.activities, 0);
});

for (const fault of ['hold', 'generation', 'revision', 'db', 'lease', 'token', 'send']) test('before send ' + fault, async t => {
  const f = await fixture(t), a = await f.window();
  f.state.wake = () => {
    if (fault === 'hold') f.hold();
    if (fault === 'generation') f.state.generation++;
    if (fault === 'revision') f.state.revision = 'r2';
    if (fault === 'db') setCurrentDbClient(f.client, 'A');
    if (fault === 'lease') f.occupancy.release();
    if (fault === 'token') f.state.token = false;
    if (fault === 'send') f.state.fail = true;
  };
  assert.notDeepEqual((await f.noSend(a.call())).result, { ok: true });
  assert.equal(f.state.attempts, fault === 'send' ? 1 : 0);
  assert.equal(f.state.used, 0);
  assert.equal(f.timers.size, 0);
});

for (const fault of ['hold', 'db', 'lease', 'owner', 'window']) test('after ACK ' + fault, async t => {
  const f = await fixture(t), a = await f.window();
  f.state.onReply = async () => {
    if (fault === 'hold') f.hold();
    if (fault === 'db') setCurrentDbClient(f.client, 'A');
    if (fault === 'lease') f.occupancy.release();
    if (fault === 'owner') commitVolatileAppSession('cloud', 'B', true);
    if (fault === 'window') await a.retire();
  };
  const result = a.call(), { clickId } = await f.wait(result);
  assert.ok(f.ack(clickId));
  assert.equal(f.ack(clickId), false);
  const response = await result;
  assert.equal(response.ok, fault === 'hold');
  if (fault === 'hold') assert.deepEqual(response.result, { ok: true });
  assert.equal(f.state.used, 1);
  assert.equal(f.sent.length, 1);
});

function attachmentDraft(items: { key: string; filename: string; bytes?: number }[] = []) {
  return { accountId: 'a', draftId: 'd', key: randomUUID(), from: 'a@example.test',
    fields: [...['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: name })),
      { name: 'attachmentItems', label: 'Attachments', value: JSON.stringify(items), kind: 'mail-attachments' as const }],
    attachments: items.map(item => item.filename), state: 'draft' as const, status: 'Synced', sendLabel: 'Send', fromLabel: 'From' };
}

test('unconfirmed picks stay bounded without disabling confirmation for other drafts', () => {
  const confirmations = new MailAttachmentConfirmations(), mail = attachmentDraft();
  const html = renderMailCard(mail), values = Object.fromEntries(mail.fields.map(v => [v.name, v.value]));
  const pick = (call: string, bytes: number) => confirmations.begin(html, call, values, { filename: 'note.txt', bytes })!;
  for (let i = 0; i < 513; i++) pick('card-' + i, 4).unconfirmed();
  const saved = (bytes?: number) => renderMailCard({ ...attachmentDraft([{ key: 'added', filename: 'note.txt', bytes }]), key: mail.key });
  assert.equal(pick('other', 4).observe(saved(4)), true);
  assert.equal(pick('card-512', 4).observe(saved(4)), false);
  const retry = pick('card-512', 5);
  assert.equal(retry.observe(saved()), false);
  assert.equal(retry.observe(saved(5)), true);
});

for (const mode of ['local', 'upload', 'corrupt', 'cancel', 'wrong', 'hold', 'failed']) test('attachment ' + mode, async t => {
  const f = await fixture(t), a = await f.window();
  const mail = attachmentDraft();
  await f.save(renderMailCard(mail));
  const args = ['mail:attach:' + mail.key, null, Object.fromEntries(mail.fields.map(v => [v.name, v.value]))] as const;
  if (mode === 'wrong') { f.state.pick = 'cancel'; await f.noSend((await f.window()).call(...args)); }
  f.state.pick = mode;
  f.state.fail = mode === 'failed';
  if (mode === 'hold') f.state.onPick = f.hold;
  const result = a.call(...args);
  if (mode === 'local' || mode === 'upload') {
    const event = await f.wait(result);
    assert.equal(event.mailAttachment?.path, f.staged);
    assert.equal(fs.readFileSync(f.staged, 'utf8'), 'test');
    assert.ok(f.ack(event.clickId));
    assert.deepEqual((await result).result, { ok: true });
    assert.equal(f.state.used, 1);
    assert.equal(f.state.accepted, mode === 'upload' ? 1 : 0);
  } else {
    assert.notDeepEqual((await f.noSend(result)).result, { ok: true });
    assert.equal(f.state.used, 0);
    assert.equal(f.state.attempts, mode === 'failed' ? 1 : 0);
    assert.equal(fs.existsSync(f.staged), false);
  }
  assert.equal(f.state.stages, ['wrong', 'cancel', 'hold'].includes(mode) ? 0 : 1);
});

test('rekeying an existing attachment or changing drafts cannot confirm a pick', async t => {
  const f = await fixture(t), a = await f.window();
  const old = { key: 'old', filename: 'note.txt', bytes: 4 }, added = { ...old, key: 'new' };
  const mail = attachmentDraft([old]);
  await f.save(renderMailCard(mail));
  const result = a.call('mail:attach:' + mail.key, null, Object.fromEntries(mail.fields.map(v => [v.name, v.value])));
  const { clickId, spawnCallId } = await f.wait(result);
  const next = { ...attachmentDraft([old, added]), key: mail.key };
  for (const draft of [{ ...attachmentDraft([added]), key: mail.key }, { ...next, key: randomUUID() },
    { ...next, state: 'error' as const }, { ...next, supersededBy: 'other' }]) {
    const confirm = f.api.captureMailUpdate(id, f.state.run, 'call');
    assert.ok(confirm);
    await f.save(renderMailCard(draft));
    await confirm();
  }
  f.api.updated(id, f.state.run, 'call', renderMailCard(next));
  f.api.updated(id, f.state.run, spawnCallId, '<p>Derived result</p>');
  assert.equal(f.api.captureMailUpdate(id, {}, 'call'), undefined);
  assert.equal(f.api.captureMailUpdate('other', f.state.run, 'call'), undefined);
  assert.equal(f.api.captureMailUpdate(id, f.state.run, 'other'), undefined);
  assert.equal(f.state.activities, 1);
  f.tick(8000);
  assert.deepEqual((await result).result, { ok: false });
  assert.equal(f.ack(clickId), false);
  assert.equal(f.state.activities, 0);
  assert.equal(f.state.used, 0);
});

test('a delayed draft write cannot undo rejection or confirm a later pick', async t => {
  const f = await fixture(t), a = await f.window();
  const mail = attachmentDraft();
  await f.save(renderMailCard(mail));
  const pick = () => a.call('mail:attach:' + mail.key, null, Object.fromEntries(mail.fields.map(v => [v.name, v.value])));
  const first = pick(), { clickId } = await f.wait(first);
  const confirm = f.api.captureMailUpdate(id, f.state.run, 'call');
  assert.ok(confirm);
  assert.ok(f.ack(clickId, 'rejected'));
  assert.deepEqual((await first).result, { ok: false });
  const second = pick(), next = await f.wait(second);
  const saved = attachmentDraft([{ key: 'added', filename: 'note.txt', bytes: 4 }]);
  await f.save(renderMailCard({ ...saved, key: mail.key }));
  await confirm();
  assert.equal(f.state.activities, 1);
  assert.ok(f.ack(next.clickId, 'rejected'));
  assert.deepEqual((await second).result, { ok: false });
  assert.equal(f.state.used, 0);
});

for (const outcome of ['rejected', 'both saved']) test('a late first addition cannot confirm a same-name retry: ' + outcome, async t => {
  const f = await fixture(t), a = await f.window();
  const mail = attachmentDraft();
  await f.save(renderMailCard(mail));
  const pick = () => a.call('mail:attach:' + mail.key, null, Object.fromEntries(mail.fields.map(v => [v.name, v.value])));
  const first = pick();
  await f.wait(first);
  f.tick(8000);
  assert.deepEqual((await first).result, { ok: false });
  fs.writeFileSync(f.file, 'next');
  const second = pick(), { clickId } = await f.wait(second);
  const publish = async (...keys: string[]) => {
    const confirm = f.api.captureMailUpdate(id, f.state.run, 'call');
    assert.ok(confirm);
    const saved = attachmentDraft(keys.map(key => ({ key, filename: 'note.txt', bytes: 4 })));
    await f.save(renderMailCard({ ...saved, key: mail.key }));
    await confirm();
  };
  await publish('first');
  assert.equal(f.state.activities, 1);
  if (outcome === 'rejected') assert.ok(f.ack(clickId, 'rejected'));
  else await publish('first', 'second');
  assert.deepEqual((await second).result, { ok: outcome === 'both saved' });
  assert.equal(f.state.activities, 0);
  assert.equal(f.state.used, 0);
});

for (const firstOutcome of ['rejected', 'error', 'late error', 'error after timeout', 'late rejected ack', 'late save removed', 'different size']) test('a saved retry succeeds after ' + firstOutcome, async t => {
  const f = await fixture(t), a = await f.window();
  const mail = attachmentDraft();
  await f.save(renderMailCard(mail));
  const pick = () => a.call('mail:attach:' + mail.key, null, Object.fromEntries(mail.fields.map(v => [v.name, v.value])));
  const first = pick(), { clickId } = await f.wait(first);
  if (firstOutcome === 'rejected') assert.ok(f.ack(clickId, 'rejected'));
  else if (firstOutcome === 'error after timeout') {
    const confirm = f.api.captureMailUpdate(id, f.state.run, 'call');
    assert.ok(confirm);
    f.tick(8000);
    assert.deepEqual((await first).result, { ok: false });
    await f.save(renderMailCard({ ...mail, state: 'error' }));
    await confirm();
  } else {
    if (firstOutcome === 'error') {
      const confirm = f.api.captureMailUpdate(id, f.state.run, 'call');
      assert.ok(confirm);
      await f.save(renderMailCard({ ...mail, state: 'error' }));
      await confirm();
    }
    f.tick(8000);
  }
  assert.deepEqual((await first).result, { ok: false });
  if (firstOutcome === 'late error') {
    const confirm = f.api.captureMailUpdate(id, f.state.run, 'call');
    assert.ok(confirm);
    await f.save(renderMailCard({ ...mail, state: 'error' }));
    await confirm();
  } else if (firstOutcome === 'late rejected ack') {
    assert.equal(f.ack(clickId, 'rejected'), false);
  } else if (firstOutcome === 'late save removed') {
    const confirm = f.api.captureMailUpdate(id, f.state.run, 'call');
    assert.ok(confirm);
    await f.save(renderMailCard({ ...attachmentDraft([{ key: 'first', filename: 'note.txt', bytes: 4 }]), key: mail.key }));
    await confirm();
    await f.save(renderMailCard(mail));
  }
  const differentSize = firstOutcome === 'different size';
  if (differentSize) fs.writeFileSync(f.file, 'five!');
  const second = pick();
  await f.wait(second);
  const confirm = f.api.captureMailUpdate(id, f.state.run, 'call');
  assert.ok(confirm);
  const items = [{ key: 'retry', filename: 'note.txt', bytes: differentSize ? 5 : 4 }];
  if (differentSize) items.unshift({ key: 'first', filename: 'note.txt', bytes: 4 });
  await f.save(renderMailCard({ ...attachmentDraft(items), key: mail.key }));
  await confirm();
  f.tick(8000);
  assert.deepEqual((await second).result, { ok: true });
  assert.equal(f.state.used, 0);
});

test('idle non-error refreshes keep unresolved guard while settled late saves allow subsequent retries', async t => {
  const f = await fixture(t), a = await f.window();
  const mail = attachmentDraft();
  await f.save(renderMailCard(mail));
  const pick = (items: { key: string; filename: string; bytes?: number }[] = []) => {
    const values = Object.fromEntries(attachmentDraft(items).fields.map(v => [v.name, v.value]));
    return a.call('mail:attach:' + mail.key, null, values);
  };
  const first = pick();
  await f.wait(first);
  f.tick(8000);
  assert.deepEqual((await first).result, { ok: false });
  assert.equal(f.api.captureMailUpdate(id, {}, 'call'), undefined);
  assert.equal(f.api.captureMailUpdate('other', f.state.run, 'call'), undefined);
  const idleRefresh = f.api.captureMailUpdate(id, f.state.run, 'call');
  assert.ok(idleRefresh);
  await f.save(renderMailCard({ ...mail, state: 'syncing' }));
  await idleRefresh();
  const second = pick(), secondEvent = await f.wait(second);
  const lateFirst = f.api.captureMailUpdate(id, f.state.run, 'call');
  assert.ok(lateFirst);
  const firstItem = { key: 'first', filename: 'note.txt', bytes: 4 };
  await f.save(renderMailCard({ ...attachmentDraft([firstItem]), key: mail.key }));
  await lateFirst();
  assert.equal(f.state.activities, 1);
  assert.ok(f.ack(secondEvent.clickId, 'rejected'));
  assert.deepEqual((await second).result, { ok: false });
  const third = pick([firstItem]);
  await f.wait(third);
  const confirmThird = f.api.captureMailUpdate(id, f.state.run, 'call');
  assert.ok(confirmThird);
  await f.save(renderMailCard({ ...attachmentDraft([firstItem, { key: 'third', filename: 'note.txt', bytes: 4 }]), key: mail.key }));
  await confirmThird();
  f.tick(8000);
  assert.deepEqual((await third).result, { ok: true });
  assert.equal(f.state.used, 0);
});

for (const branch of ['third after second timeout', 'second after late error', 'cross-size omitted bytes']) test('error during an active retry clears prior unresolved draft entries: ' + branch, async t => {
  const f = await fixture(t), a = await f.window();
  const mail = attachmentDraft();
  await f.save(renderMailCard(mail));
  const pick = () => a.call('mail:attach:' + mail.key, null, Object.fromEntries(mail.fields.map(v => [v.name, v.value])));
  const first = pick();
  await f.wait(first);
  f.tick(8000);
  assert.deepEqual((await first).result, { ok: false });
  if (branch === 'cross-size omitted bytes') fs.writeFileSync(f.file, 'five!');
  const second = pick();
  await f.wait(second);
  const errConfirm = f.api.captureMailUpdate(id, f.state.run, 'call');
  assert.ok(errConfirm);
  await f.save(renderMailCard({ ...mail, state: 'error' }));
  await errConfirm();
  if (branch === 'third after second timeout') {
    f.tick(8000);
    assert.deepEqual((await second).result, { ok: false });
    const third = pick();
    await f.wait(third);
    const confirm = f.api.captureMailUpdate(id, f.state.run, 'call');
    assert.ok(confirm);
    await f.save(renderMailCard({ ...attachmentDraft([{ key: 'k3', filename: 'note.txt', bytes: 4 }]), key: mail.key }));
    await confirm();
    f.tick(8000);
    assert.deepEqual((await third).result, { ok: true });
  } else {
    const confirm = f.api.captureMailUpdate(id, f.state.run, 'call');
    assert.ok(confirm);
    const bytes = branch === 'cross-size omitted bytes' ? undefined : 4;
    await f.save(renderMailCard({ ...attachmentDraft([{ key: 'k2', filename: 'note.txt', bytes }]), key: mail.key }));
    await confirm();
    f.tick(8000);
    assert.deepEqual((await second).result, { ok: true });
  }
  assert.equal(f.state.used, 0);
});

test('concurrent other-file picks and pre-captured idle updates settle prior unresolved entries safely', async t => {
  const f = await fixture(t), a = await f.window();
  const mail = attachmentDraft();
  await f.save(renderMailCard(mail));
  const pick = (items: { key: string; filename: string; bytes?: number }[] = []) => {
    const values = Object.fromEntries(attachmentDraft(items).fields.map(v => [v.name, v.value]));
    return a.call('mail:attach:' + mail.key, null, values);
  };
  const firstA = pick();
  await f.wait(firstA);
  f.tick(8000);
  assert.deepEqual((await firstA).result, { ok: false });

  fs.writeFileSync(f.file, 'five!');
  const pickB = pick();
  await f.wait(pickB);
  const a1 = { key: 'a1', filename: 'note.txt', bytes: 4 };
  const b1 = { key: 'b1', filename: 'note.txt', bytes: 5 };
  const lateAConfirm = f.api.captureMailUpdate(id, f.state.run, 'call');
  assert.ok(lateAConfirm);
  await f.save(renderMailCard({ ...attachmentDraft([a1]), key: mail.key }));
  await lateAConfirm();
  assert.equal(f.state.activities, 1);
  const bConfirm = f.api.captureMailUpdate(id, f.state.run, 'call');
  assert.ok(bConfirm);
  await f.save(renderMailCard({ ...attachmentDraft([a1, b1]), key: mail.key }));
  await bConfirm();
  assert.deepEqual((await pickB).result, { ok: true });

  fs.writeFileSync(f.file, 'test');
  const secondA = pick([a1, b1]);
  await f.wait(secondA);
  const a2 = { key: 'a2', filename: 'note.txt', bytes: 4 };
  const a2Confirm = f.api.captureMailUpdate(id, f.state.run, 'call');
  assert.ok(a2Confirm);
  await f.save(renderMailCard({ ...attachmentDraft([a1, b1, a2]), key: mail.key }));
  await a2Confirm();
  assert.deepEqual((await secondA).result, { ok: true });

  const timedOut = pick([a1, b1, a2]);
  await f.wait(timedOut);
  f.tick(8000);
  assert.deepEqual((await timedOut).result, { ok: false });
  const preCapturedError = f.api.captureMailUpdate(id, f.state.run, 'call');
  assert.ok(preCapturedError);
  const retryAfterPreCaptured = pick([a1, b1, a2]);
  await f.wait(retryAfterPreCaptured);
  await f.save(renderMailCard({ ...attachmentDraft([a1, b1, a2]), key: mail.key, state: 'error' }));
  await preCapturedError();
  const retryConfirm = f.api.captureMailUpdate(id, f.state.run, 'call');
  assert.ok(retryConfirm);
  const a3 = { key: 'a3', filename: 'note.txt', bytes: 4 };
  await f.save(renderMailCard({ ...attachmentDraft([a1, b1, a2, a3]), key: mail.key }));
  await retryConfirm();
  assert.deepEqual((await retryAfterPreCaptured).result, { ok: true });
});

for (const reason of ['window retired', 'hold generation changed']) test('saved attachment after ' + reason + ' fails closed without leaving a ghost unresolved record', async t => {
  const f = await fixture(t), a = await f.window(), b = await f.window();
  const mail = attachmentDraft();
  await f.save(renderMailCard(mail));
  const pick = (win: typeof a, items: { key: string; filename: string; bytes?: number }[] = []) => {
    const values = Object.fromEntries(attachmentDraft(items).fields.map(v => [v.name, v.value]));
    return win.call('mail:attach:' + mail.key, null, values);
  };
  const first = pick(a);
  await f.wait(first);
  if (reason === 'window retired') await a.retire();
  else f.state.generation++;
  const k1 = { key: 'k1', filename: 'note.txt', bytes: 4 };
  const confirmFirst = f.api.captureMailUpdate(id, f.state.run, 'call');
  assert.ok(confirmFirst);
  await f.save(renderMailCard({ ...attachmentDraft([k1]), key: mail.key }));
  await confirmFirst();
  f.tick(8000);
  const firstRes = await first;
  assert.notDeepEqual(firstRes.result, { ok: true });
  f.state.other = undefined;
  const second = pick(b, [k1]);
  await f.wait(second);
  const confirmSecond = f.api.captureMailUpdate(id, f.state.run, 'call');
  assert.ok(confirmSecond);
  const k2 = { key: 'k2', filename: 'note.txt', bytes: 4 };
  await f.save(renderMailCard({ ...attachmentDraft([k1, k2]), key: mail.key }));
  await confirmSecond();
  f.tick(8000);
  assert.deepEqual((await second).result, { ok: true });
  assert.equal(f.state.used, 0);
});

test('idle deletion lowers unresolved baseline while rekeying does not consume pending picks', () => {
  const confirmations = new MailAttachmentConfirmations();
  const k0 = { key: 'k0', filename: 'note.txt', bytes: 4 };
  const mail = attachmentDraft([k0]);
  const html = renderMailCard(mail);
  const values = Object.fromEntries(mail.fields.map(v => [v.name, v.value]));
  confirmations.begin(html, 'call', values, { filename: 'note.txt', bytes: 4 })!.unconfirmed();

  confirmations.observeIdle('call', renderMailCard({ ...attachmentDraft([{ key: 'k0-rekeyed', filename: 'note.txt', bytes: 4 }]), key: mail.key }));
  assert.equal(confirmations.hasUnresolved('call'), true);

  confirmations.observeIdle('call', renderMailCard({ ...attachmentDraft([]), key: mail.key }));
  assert.equal(confirmations.hasUnresolved('call'), true);

  const k1 = { key: 'k1', filename: 'note.txt', bytes: 4 };
  const afterLateSave = renderMailCard({ ...attachmentDraft([k1]), key: mail.key });
  confirmations.observeIdle('call', afterLateSave);
  assert.equal(confirmations.hasUnresolved('call'), false);

  const afterLateValues = Object.fromEntries(attachmentDraft([k1]).fields.map(v => [v.name, v.value]));
  const nextPick = confirmations.begin(afterLateSave, 'call', afterLateValues, { filename: 'note.txt', bytes: 4 })!;
  assert.equal(nextPick.observe(renderMailCard({ ...attachmentDraft([k1, { key: 'k2', filename: 'note.txt', bytes: 4 }]), key: mail.key })), true);
});

test('a retry starting after a late save lands in SQLite but before idle confirmation finishes does not double count', async t => {
  const f = await fixture(t), a = await f.window();
  const mail = attachmentDraft();
  await f.save(renderMailCard(mail));
  const pick = (items: { key: string; filename: string; bytes?: number }[] = []) => {
    const values = Object.fromEntries(attachmentDraft(items).fields.map(v => [v.name, v.value]));
    return a.call('mail:attach:' + mail.key, null, values);
  };
  const first = pick();
  await f.wait(first);
  f.tick(8000);
  assert.deepEqual((await first).result, { ok: false });

  const preCapturedIdle = f.api.captureMailUpdate(id, f.state.run, 'call');
  assert.ok(preCapturedIdle);
  const k1 = { key: 'k1', filename: 'note.txt', bytes: 4 };
  await f.save(renderMailCard({ ...attachmentDraft([k1]), key: mail.key }));

  const second = pick([k1]);
  await f.wait(second);
  await preCapturedIdle();
  assert.equal(f.state.activities, 1);

  const confirmSecond = f.api.captureMailUpdate(id, f.state.run, 'call');
  assert.ok(confirmSecond);
  await f.save(renderMailCard({ ...attachmentDraft([k1, { key: 'k2', filename: 'note.txt', bytes: 4 }]), key: mail.key }));
  await confirmSecond();
  f.tick(8000);
  assert.deepEqual((await second).result, { ok: true });
  assert.equal(f.state.used, 0);
});
