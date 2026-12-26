import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp } from '../../../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { createHostConfirmations } from '../../../host-confirmations.js';
import { hostRuntimeLayout } from '../../../runtime-layout.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import { REMOTE_RESOURCE_GET_CHANNEL, type RemoteResourceGetRequest } from '@cindy/device-link';
import type { GhostPipeToolCall, InstalledGhost } from '../../../../../desktop/src/shared/ghost.js';
import { GhostCardService } from '../../../../../desktop/src/main/cindy-brain/cardService.js';
import { sanitizeGhostCardHtml } from '../../../../../desktop/src/main/cindy-brain/cardSanitizer.js';
import { createGhostCardRemoteProvider } from '../../../../../desktop/src/main/cindy-brain/cardRemoteResource.js';
import { upsertGhostCard, getGhostCard, listGhostCardsBySession } from '../../../../../desktop/src/main/cindy-brain/cardStoreDb.js';
import { MailCardService, renderMailCard } from '../../../../../desktop/src/main/cindy-brain/mailCards.js';
import { GhostPipeDispatcher } from '../../../../../desktop/src/main/cindy-brain/pipeDispatcher.js';
import { RemoteResourceRegistry } from '../../../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { setRemoteBotSessionLookup } from '../../../../../desktop/src/main/device-link/remoteBotSessionBoundary.js';
import { readRemoteBotSessionAccess } from '../../../../../desktop/src/main/localDb/ipc/botRemoteSessionAccess.js';
import { createPluginMailRemoteSource, type PluginMailRemotePorts } from './mailRemote.js';

const unexpected = (): never => assert.fail('unexpected service call');
const mail = 'ghosts:mail-preview', remote = 'ghosts:card:get-remote';
const url = 'https://mail.example.com/draft';
const instance = '_root__inbox';
const message = { accountId: 'a', draftId: 'd', messageId: 'm', from: 'sender@example.test', to: 'to@example.test',
  cc: '', bcc: '', subject: 'Subject', date: '', bodyText: 'Hello', bodyHtml: '<p>Hello</p>', attachments: [] };
async function openProfile() {
  const dir = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), 'plugin-mail-'));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const profile = join(dir, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = join(dir, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  const layout = hostRuntimeLayout();
  const state = { held: false };
  const occupancy = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile, importSource: source, assertCurrent() { assert.ok(fs.existsSync(source)); },
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [],
      telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => state.held);
  const lease = occupancy.admission!;
  const ownerId = 'member';
  configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' });
  configureAppDataDir(dir);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  const replaceDb = () => setCurrentDbClient(db, ownerId);
  replaceDb();
  async function close() {
    clearCurrentDbClient(db);
    await db.dispose();
    opened.db.close();
    occupancy.release();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { close, db: opened.db, profile, lease, state, replaceDb, release: occupancy.release };
}

let host: Awaited<ReturnType<typeof openProfile>>;
before(async () => { host = await openProfile(); });
after(async () => { await host?.close(); });

async function fixture(t: TestContext) {
  const { lease, profile, db } = host;
  const owner = { ...getActiveDataOwnerPushStamp() };
  const sid = randomUUID(), rid = randomUUID(), peer = 'computer', draft = randomUUID(), card = randomUUID();
  const state = { owner: { ...owner }, held: false, hold: 1, ready: true, bot: true, epoch: 1, access: true,
    sessionGeneration: 1, link: 1, legacy: false, reply: 'card', block: false, failLink: false, allowed: true };
  const hooks = { sent: () => {}, received: () => {}, before: () => {} };
  const insert = db.prepare('INSERT INTO sessions(id,created_at,updated_at,remote_host_id) VALUES (?,1,1,?)');
  insert.run(sid, null);
  insert.run(rid, peer);
  const session = db.prepare('SELECT id,remote_host_id AS remoteHostId,cleared_at AS clearedAt FROM sessions WHERE id=?');
  const row = { sessionId: sid, callId: draft, ghostId: instance, height: 100, v: 1, updatedAt: 1 };
  await upsertGhostCard({ ...row, html: renderMailCard({ accountId: 'a', draftId: 'd', key: randomUUID(),
    from: 'sender@example.test', attachments: [], state: 'draft', status: 'Ready', sendLabel: 'Send', fromLabel: 'From',
    fields: ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: name })) }) });
  await upsertGhostCard({ ...row, callId: card, sessionId: rid, height: 5000, ghostId: 'inbox',
    html: '<div onclick="bad()">Inbox<script>bad()</script></div>' });
  setRemoteBotSessionLookup(async (id, kind) => state.bot ? readRemoteBotSessionAccess(id, kind) : 'hidden');
  const controller = createHostConfirmations({ current: () => state.allowed });
  const client = controller.connect('native', unexpected);
  const name = randomUUID();
  const document = client.registerDocument(name, owner, unexpected)!;
  const cards = new GhostCardService({ hasCardSlot: unexpected, sanitize: sanitizeGhostCardHtml,
    persist: unexpected, broadcast: unexpected });
  let lists = 0;
  const mailCards = new MailCardService({ cards, read: getGhostCard, persist: unexpected, broadcast: unexpected,
    legacyKv: { readStrict: unexpected, write: unexpected }, records: { readStrict: unexpected, write: unexpected, remove: unexpected },
    list: async id => { lists++; if (state.failLink) throw Error('list failed'); return listGhostCardsBySession(id); } });
  const ghost = { enabled: true, instanceKey: instance, namespace: null, approval: { state: 'approved', revision: 'r1' },
    manifest: { id: 'inbox', name: 'Inbox', mail: true, tools: [{ name: 'preview' }],
      mailReader: { tool: 'preview', hosts: ['mail.example.com'], markRead: true } } };
  const roster = [ghost as unknown as InstalledGhost];
  const find = (id: string) => roster.find(g => g.instanceKey === id) ?? null;
  const calls: GhostPipeToolCall[] = [];
  let registered: ReturnType<GhostCardService['inFlightCallInfoOf']> = null;
  const dispatcher: GhostPipeDispatcher = new GhostPipeDispatcher({
    getGhost: find, runtimeStateOf: () => 'running', spawn: unexpected, timeoutMs: 2000,
    sendToGhost(sender, payload): boolean {
      calls.push(payload);
      registered = cards.inFlightCallInfoOf(payload.callId);
      hooks.sent();
      if (state.block) return true;
      return dispatcher.handleToolResult(sender, { callId: payload.callId, ok: true, result: message }).accepted;
    },
  });
  const plugins = {
    profileDir: profile, ownerId: 'member', cards, mailCards, dispatcher, getHostToolGhost: find,
    assertCurrent: () => assert.ok(state.allowed), assertPluginAvailable: lease.assertCurrent,
    callTool: dispatcher.callGhostTool.bind(dispatcher),
    manager: { listReadOnly: () => roster, list: unexpected, findInstalledInstance: (id: string) => find(id) ?? undefined, listAsync: unexpected },
    authorization: { assess: () => ({ state: state.ready ? 'ready' : 'missing' }) },
  };
  const registry = new RemoteResourceRegistry();
  const invocations: RemoteResourceGetRequest[] = [];
  registry.register(createGhostCardRemoteProvider({ readCard: getGhostCard,
    authorize: async id => { assert.equal(id, rid); }, captureScope: () => () => state.access,
    interactions: { dispatch: unexpected, externalLinks: () => false } }));
  const device: NonNullable<ReturnType<PluginMailRemotePorts['device']>> = {
    canAuthorize: id => id === peer && state.access,
    getRemoteLinkCloseEpoch: () => state.epoch,
    captureRemoteAgentAccess(id, read) {
      assert.equal(id, peer);
      assert.equal(read, true);
      const generation = state.link;
      return Object.assign(() => { assert.ok(!state.held && state.access); },
        { assertDeliveryCurrent: () => assert.equal(state.link, generation) });
    },
    async invokeRemoteAgent(id, channel, args, options) {
      assert.equal(id, peer);
      assert.equal(channel, REMOTE_RESOURCE_GET_CHANNEL);
      assert.equal(options?.noResultCache, true);
      hooks.before();
      options?.beforeDispatch?.();
      const request = args[0] as RemoteResourceGetRequest;
      invocations.push(request);
      if (state.reply === 'offline') throw Error('offline');
      if (state.reply === 'failed') return { ok: false, error: { code: 'IPC_ERROR', message: 'unavailable' } };
      const result = await registry.get({ controllerDeviceId: 'local' }, request);
      hooks.received();
      if (state.reply === 'unsupported') return { ok: true, result: { ...result, blocks: [] } };
      if (state.reply === 'wrong') return { ok: true, result: { ...result, ref: { ...result.ref, id: JSON.stringify([sid, card]) } } };
      return { ok: true, result };
    },
  };
  const legacy = { profile, assertCurrent: lease.assertCurrent };
  const capture = createPluginMailRemoteSource({
    profileDir: profile, admission: () => state.legacy ? legacy : lease, readOwnerStamp: () => state.owner,
    isOwnerBoundaryPending: () => false, profileHoldGeneration: () => state.hold, isHeldForDesktop: () => state.held,
    plugins: () => plugins, device: () => device,
    session(id) {
      const value = session.get(id) as { id: string; remoteHostId: string | null; clearedAt: number | null } | undefined;
      return value ? { ...value, sessionGeneration: state.sessionGeneration } : null;
    },
  });
  t.after(() => { controller.close(); setRemoteBotSessionLookup(null); host.state.held = false; });
  function request(command: string) {
    const pending = new AbortController();
    const checks: Array<() => boolean> = [], finish: Array<() => void> = [];
    const req: HostIpcHandlerContext = { owner, caller: 'local', callerDocument: name, signal: pending.signal,
      assertCallerAuthorized: () => assert.ok(state.allowed), registerReplyCheck: fn => checks.push(fn),
      onReplyFinished: fn => finish.push(fn) };
    assert.ok(document.bindAuthenticatedRequest(req));
    const grant = controller.captureDocument(req, () => owner, { assertCurrent: lease.assertDeliveryCurrent })!;
    const run = capture(command, req, { ...grant, assertBeforeCommit: grant.assertCurrent });
    assert.ok(run);
    return { run, deliver: () => checks.every(fn => fn()), final: () => checks.at(-1)!(), abort: () => pending.abort(), finish: () => finish.forEach(fn => fn()) };
  }
  const preview = (read = true, opened = true, provider?: string) => request(mail).run([sid, url, read, opened, provider]);
  const fetch = () => request(remote).run([peer, rid, card]);
  const hold = () => { host.state.held = state.held = true; state.hold++; };
  return { preview, fetch, request, invocations, calls, cards, dispatcher, ghost, roster, hooks, state, draft, sid, rid, peer,
    hold, card, document, registered: () => registered, lists: () => lists };
}

test('opened mail binds the real draft and finalizes the source call', async t => {
  const f = await fixture(t);
  const result = await f.preview();
  assert.equal(result && 'draftCallId' in result && result.draftCallId, f.draft);
  assert.equal(f.registered()?.sessionId, f.sid);
  assert.equal(f.cards.inFlightCallInfoOf(f.calls[0].callId), null);
  assert.equal(f.cards.ownerOf(f.draft), instance);
  assert.equal(f.calls[0].tool, 'preview');
  assert.deepEqual(f.calls[0].args, { url, markRead: true, openDraft: true });
  assert.equal(f.lists(), 1);
});

test('unopened reads do not grant draft or mark-read capabilities', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.preview(false), { supported: true });
  assert.equal(f.calls.length, 0);
  const result = await f.preview(true, false);
  assert.ok(result && 'message' in result && result.message?.bodyText === 'Hello');
  assert.deepEqual(f.calls[0].args, { url });
  assert.equal(f.registered(), null);
  assert.equal(f.lists(), 0);
});

test('invalid input, provider readiness, ambiguity and explicit selection', async t => {
  const f = await fixture(t);
  await assert.rejects(f.request(mail).run([f.sid, url, 'yes']));
  await assert.rejects(f.request(mail).run([f.sid, url, true, 'false']));
  assert.deepEqual(await f.request(mail).run([f.sid, 'http://mail.example.com', true]), { supported: false });
  f.state.ready = false;
  assert.deepEqual(await f.preview(), { supported: true, error: 'MAIL_PROVIDER_NOT_READY' });
  f.state.ready = true;
  f.roster.push({ ...f.roster[0], instanceKey: '_ns__org__inbox', namespace: 'org' });
  const choice = await f.preview();
  assert.ok(choice && 'error' in choice && choice.error === 'MAIL_PROVIDER_AMBIGUOUS');
  assert.equal(f.calls.length, 0);
  const selected = await f.preview(true, true, JSON.stringify([instance, null]));
  assert.ok(selected && 'draftCallId' in selected && selected.draftCallId === f.draft);
});

test('mail failure and cancellation leave no in-flight registration', async t => {
  const f = await fixture(t);
  f.state.failLink = true;
  await assert.rejects(f.preview(), /list failed/);
  assert.equal(f.cards.inFlightCallInfoOf(f.calls[0].callId), null);
  const r = f.request(mail);
  f.state.block = true;
  f.hooks.sent = r.abort;
  await assert.rejects(r.run([f.sid, url, true, true]));
  assert.equal(f.cards.inFlightCallInfoOf(f.calls[1].callId), null);
  assert.equal(f.dispatcher.handleToolResult(instance, { callId: f.calls[1].callId, ok: true }).accepted, false);
});

test('remote plugin-results are scoped and sanitized', async t => {
  const f = await fixture(t);
  const result = await f.fetch();
  assert.ok(result && 'card' in result && result.card);
  assert.match(result.card.html, /Inbox/);
  assert.doesNotMatch(result.card.html, /onclick|bad\(\)|script/);
  assert.ok(result.card.height < 5000);
  assert.deepEqual(f.invocations[0].ref, { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify([f.rid, f.card]) });
});

test('remote failure, unsupported host and invalid arguments stay distinct', async t => {
  const f = await fixture(t);
  for (const reason of ['offline', 'failed', 'unsupported']) {
    f.state.reply = reason;
    assert.deepEqual(await f.fetch(), reason === 'unsupported' ? { card: null, unsupported: true } : { card: null, failed: true });
  }
  assert.deepEqual(await f.request(remote).run([f.peer, '', f.card]), { card: null });
  assert.equal(f.invocations.length, 3);
  f.state.reply = 'wrong';
  await assert.rejects(f.fetch());
});

test('wrong session, wrong peer and missing mail session never dispatch', async t => {
  const f = await fixture(t);
  await assert.rejects(f.request(remote).run([f.peer, f.sid, f.card]));
  await assert.rejects(f.request(remote).run(['other', f.rid, f.card]));
  await assert.rejects(f.request(mail).run(['missing', url, true]));
  f.state.bot = false;
  await assert.rejects(f.preview());
  assert.equal(f.invocations.length + f.calls.length, 0);
});

test('write admission is repeated immediately before dispatch', async t => {
  const f = await fixture(t);
  f.hooks.before = () => { f.state.hold++; };
  await assert.rejects(f.fetch());
  assert.equal(f.invocations.length, 0);
  f.state.held = true;
  await assert.rejects(f.preview());
  assert.equal(f.calls.length, 0);
});

for (const action of [mail, remote]) {
  test(action + ' keeps a completed receipt across a pure hold but a legacy lease cannot', async t => {
    const f = await fixture(t);
    const r = f.request(action);
    f.hooks.sent = f.hooks.received = f.hold;
    const result = await r.run(action === mail ? [f.sid, url, true, true] : [f.peer, f.rid, f.card]);
    assert.ok(result && ('message' in result ? result.message : 'card' in result && result.card));
    assert.ok(r.deliver());
    assert.equal(f.lists(), 0);
    host.state.held = f.state.held = false;
    f.state.legacy = true;
    await assert.rejects(action === mail ? f.preview() : f.fetch());
  });
}

for (const reason of ['epoch', 'link', 'access', 'generation', 'owner', 'database', 'retire', 'session', 'approval', 'session-clear']) {
  test('rejects stale reply on ' + reason, async t => {
    const f = await fixture(t);
    const change = () => {
      switch (reason) {
        case 'epoch': f.state.epoch++; break;
        case 'link': f.state.link++; break;
        case 'access': f.state.access = false; break;
        case 'generation': f.state.owner.ownerGeneration++; break;
        case 'owner': f.state.owner.dataOwnerId = 'other'; break;
        case 'database': host.replaceDb(); break;
        case 'retire': f.document.retire(); break;
        case 'session': f.state.sessionGeneration++; break;
        case 'approval': f.ghost.approval.revision = 'changed'; break;
        case 'session-clear': host.db.prepare('UPDATE sessions SET cleared_at=5 WHERE id=?').run(f.rid); break;
      }
    };
    f.hooks.received = f.hooks.sent = change;
    const local = reason === 'approval';
    const r = f.request(local ? mail : remote);
    await assert.rejects(r.run(local ? [f.sid, url, true, true] : [f.peer, f.rid, f.card]));
    assert.equal(r.deliver(), false);
    if (local) assert.equal(f.cards.inFlightCallInfoOf(f.calls[0].callId), null);
  });
}

test('final delivery checks the original authorization after the operation returns', async t => {
  const f = await fixture(t);
  const r = f.request(remote);
  await r.run([f.peer, f.rid, f.card]);
  assert.ok(r.deliver());
  f.state.access = false;
  assert.equal(r.deliver(), false);
  const local = f.request(mail);
  await local.run([f.sid, url, true, false]);
  local.finish();
  assert.equal(local.deliver(), false);
});

test('queued receipts expire after a real lease release', async t => {
  const f = await fixture(t);
  const r = f.request(remote);
  await r.run([f.peer, f.rid, f.card]);
  host.release();
  assert.equal(r.final(), false);
  assert.equal(r.deliver(), false);
});
