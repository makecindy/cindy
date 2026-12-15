import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { createHostServer } from '../../server.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { DB_TRANSPORT_OUTCOME_UNKNOWN, createDbTransportError } from '../../../../desktop/src/main/localDb/client/DbTransport.js';
import { buildPlainFile, sealPayload } from '../../../../desktop/src/main/session-share/xdtshareCrypto.js';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import JSZip from 'jszip';
import { createShareImportDrafts } from './shareImportDrafts.js';

const ownerId = 'receiver', password = 'fixture-password';
const actions = ['inspect', 'unlock', 'cancel', 'commit'] as const;
const channel = (action: string) => 'local-db:session-share:' + action;
const entries: HostIpcEntry[] = actions.map(action => ({
  channel: channel(action), nativeOnly: true, documentScope: 'connection', sender: 'trusted-app-renderer', contractVersion: 1,
  audience: ['local'], access: 'write', params: [{ type: 'json' }], result: { type: 'json' },
}));

async function bundle(encrypted: boolean) {
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify({
    formatVersion: 1, minReaderVersion: 1, appVersion: '1.0.0', platform: 'darwin', exportedAt: '2026-07-04T00:00:00.000Z',
    title: '会话', agentKind: 'cc', workspaceKind: 'project', originalWorkingDir: null,
    sdkSessionIds: [], activeSdkSessionId: null, exportFidelity: 'db-only', counts: { messages: 1, media: 1 }, entries: [], transcripts: [],
  }));
  zip.file('session.json', JSON.stringify({ model: 'example', title: '会话' }));
  zip.file('messages.jsonl', JSON.stringify({ id: 'm', clientId: 'original', role: 'user', content: '"hello"', createdAt: 1 }));
  zip.file('media-map.json', JSON.stringify({ entries: [{ url: 'xdt-file://source/doc.pdf', kind: 'loose', zipPath: 'media/doc.pdf' }] }));
  zip.file('media/doc.pdf', 'attachment');
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  return encrypted ? sealPayload(bytes, password) : buildPlainFile(bytes);
}

async function listen(server: http.Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

function close(server: http.Server) {
  server.closeAllConnections();
  return new Promise<void>(resolve => server.close(() => resolve()));
}

async function fixture(t: TestContext, encrypted = false) {
  const cleanup = lifoCleanup(t);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'share-drafts-')));
  cleanup.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion()), importSource = path.join(tmp, 'empty');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  cleanup.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  });
  let held = false, generation = 0;
  const hold = () => { held = true; generation++; };
  const occupancy = await admitHostProfile(profile, tmp, {
    target: profile, importSource, assertCurrent() { assert.equal(fs.realpathSync.native(profile), profile); },
    async verifyRetirement(root) {
      assert.equal(root, profile);
      assert.deepEqual(fs.readdirSync(importSource), []);
      return { profile, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => held);
  cleanup.after(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId });
  const db = new Database(path.join(profile, 'sessions.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  const reinstall = () => setCurrentDbClient(client, ownerId);
  reinstall();
  cleanup.after(() => { clearCurrentDbClient(client); db.close(); });
  const owner = getActiveDataOwnerPushStamp;
  const controllers = createHostConfirmations({ current: () => owner().dataOwnerId === ownerId });
  cleanup.after(() => controllers.close());
  for (const table of [schema.sessions, schema.messages, schema.sessionImports] as SQLiteTable[]) {
    const { name, columns } = getTableConfig(table);
    db.exec('CREATE TABLE "' + name + '" (' + columns.map(c => '"' + c.name + '" ' + c.getSQLType() +
      (c.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  }
  const project = path.join(tmp, 'project'), file = path.join(tmp, 'import.cshare'), media = path.join(profile, 'media');
  fs.mkdirSync(project);
  await fs.promises.writeFile(file, await bundle(encrypted));
  type Hook = () => void | Promise<void>;
  const life = new AbortController();
  const state = {
    created: 0, sent: 0, finalized: 0, lose: false, fail: false, badMedia: false, badTree: false, lease,
    before: undefined as Hook | undefined, after: undefined as Hook | undefined, reply: undefined as Hook | undefined,
    foreign: undefined as DocumentRegistration | undefined, selected: undefined as DocumentRegistration | undefined,
  };
  const original = client.tx;
  client.tx = async (name: string, input: unknown, transfer?: unknown[], check?: () => void) => {
    assert.equal(name, 'session.importShare');
    if (state.fail) throw Error('transaction refused');
    const result = await original(name, input, transfer, check);
    state.sent++;
    await state.after?.();
    if (state.lose) throw createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'receipt lost');
    return result;
  };
  const tree = (id: string) => path.join(project, id);
  const attachment = (id: string) => path.join(media, id, 'doc.pdf');
  const unavailable = (): never => assert.fail('unexpected platform operation');
  const service = createShareImportDrafts({
    lifetime: life.signal,
    current: () => ({ ownerId: owner().dataOwnerId!, generation: owner().ownerGeneration, profile,
      db: client, clientEpoch: getCurrentDbClientSnapshot()!.clientEpoch, accountDirectory: ownerScopedUserDataPath('share'),
      holdGeneration: generation, lease: state.lease }),
    captureDocument: controllers.captureDocument,
    async pick(scope) {
      state.selected = scope.registration;
      return { registration: state.foreign ?? scope.registration, bytes: await fs.promises.readFile(file), file, check: scope.assertCurrent };
    },
    authorizeDirectory(doc, dir) { return () => { assert.equal(dir, project); assert.ok(!doc.signal.aborted); }; },
    mediaFiles: id => [state.badMedia ? attachment(id) + '.missing' : attachment(id)],
    recycle: unavailable,
    async finalized(submission, check) { check(); assert.equal(submission.sessionIds.length, 1); state.finalized++; },
    ports: {
      ensureDialogueWorkspaceDir: unavailable, resolveNewTaskDefaultModelRoute: unavailable,
      importSharedCodexThread: unavailable, removeSharedCodexThread: unavailable,
      defaultClaudeConfigDirCandidates: () => [tmp], getCacheRoot: unavailable, getSessionDir: unavailable,
      removeSessionImages: unavailable, resolveImageUrl: unavailable, resolveVideoUrl: unavailable, resolveModelUrl: unavailable,
      parseBlobUrl: unavailable, mimeForExt: () => null, resolveBlobHashRef: unavailable, ingestMedia: unavailable,
      removeSessionMediaRefs: unavailable, removeSessionRefsIfDeleted: unavailable, closeSharedTaskForTask: unavailable,
      piSessionsRoot: () => tmp, sharedMediaRoot: () => media,
      async recordPrRefsForImportedMessages(id, request) { request!.preSend(); assert.ok(fs.existsSync(attachment(id))); },
      async detectCwd(dir) {
        await state.before?.();
        return { isGitRepo: true, isInsideWorktree: false, gitInstalled: true, repoRoot: dir, currentBranch: 'main' };
      },
      suggestWorktreeName: async () => 'imported',
      async createWorktree(req, options) {
        options!.assertWriteAllowed!();
        state.created++;
        if (state.badTree) throw Error('checkout refused');
        const dir = tree(req.sessionId);
        fs.mkdirSync(dir);
        return { ok: true, meta: { ...req, path: dir, branch: 'imported', createdAt: new Date().toISOString() } };
      },
      removeWorktreeForSession: id => fs.promises.rmdir(tree(id)),
    },
  });
  cleanup.after(service.close);
  const route = createHostIpcRoute({
    instanceId: 'host', entries, readOwnerStamp: owner, assertWritable: lease.assertCurrent,
    bindings: Object.fromEntries(actions.map(action => [channel(action), async ([input]: readonly unknown[],
      ctx: Parameters<typeof service.inspect>[0]) => {
      const result = await service[action](ctx, input as { draftId: string; password: string });
      await state.reply?.();
      return result;
    }])),
  });
  const secret = randomUUID();
  const server = createHostServer({
    instanceId: 'host', token: secret, ipcRoute: route, events: createEventHub(), readSessionOwnerStamp: owner,
    isOwnerReady: () => !!owner().dataOwnerId,
    connectController(caller: string, send: Parameters<typeof controllers.connect>[1]) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument(document: string, deliver: Parameters<typeof disconnect.registerDocument>[2]) {
          return disconnect.registerDocument(document, owner(), deliver);
        },
      });
    },
  });
  const host = await listen(server);
  cleanup.after(() => close(server));
  async function open() {
    const stamp = owner(), doc = randomUUID();
    const headers = {
      authorization: 'Bearer ' + secret, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': ownerId, 'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(host + '/events' + query, { headers, signal }),
      onState(value) { if (value.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
    cleanup.after(() => stream.stop());
    await ready.promise;
    async function post(channel: string, input: object, connection = headers['x-cindy-model-connection'] as string, web = false) {
      const response = await fetch(host + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST', headers: { ...headers, ...(web ? { origin: host } : {}), 'content-type': 'application/json',
          'x-cindy-model-connection': connection, 'x-cindy-ipc-document': doc,
          'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === channel) ?? entries[0]!) },
        body: JSON.stringify({ owner: stamp, ...input }),
      });
      const body = await response.json() as { result: unknown; error?: unknown };
      if (!response.ok) throw Error(response.status + ' ' + JSON.stringify(body.error));
      return body.result;
    }
    const ticket = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(typeof ticket, 'string');
    const invoke = (action: string, input: object, connection?: string, web?: boolean) =>
      post(channel(action), { args: [input], documentTicket: ticket }, connection, web);
    return { doc, invoke, connection: headers['x-cindy-model-connection'],
      inspect: () => invoke('inspect', {}) as Promise<{ draftId: string; encrypted: boolean }>,
      unlock: (draftId: string, secret = password) => invoke('unlock', { draftId, password: secret }),
      cancel: (draftId: string) => invoke('cancel', { draftId }),
      commit: (draftId: string, extra = {}) => invoke('commit', {
        draftId, workingDir: project, draftPrefs: { model: 'example' }, useWorktree: true, ...extra,
      }) as Promise<{ sessionId: string }>,
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket }),
    };
  }
  const rows = () => db.prepare('SELECT id FROM sessions').all() as { id: string }[];
  return { a: await open(), b: await open(), state, rows, db, life, project, tree, attachment, media,
    reinstall, hold, resume() { held = false; }, release: occupancy.release,
    changeOwner: () => configureHostOwner({ userDataDir: profile, ownerId: 'other' }) };
}

test('only the inspecting document can unlock and import the encrypted file', async t => {
  const f = await fixture(t, true);
  const { draftId, encrypted } = await f.a.inspect();
  assert.ok(encrypted);
  await assert.rejects(f.b.unlock(draftId));
  await assert.rejects(f.b.cancel(draftId));
  await assert.rejects(f.b.commit(draftId));
  await assert.rejects(f.a.unlock(draftId, 'wrong'));
  assert.match(JSON.stringify(await f.a.unlock(draftId)), /会话/);
  const r = await f.a.commit(draftId);
  assert.equal(fs.readFileSync(f.attachment(r.sessionId), 'utf8'), 'attachment');
  assert.ok(fs.statSync(f.tree(r.sessionId)).isDirectory());
  assert.deepEqual(f.rows(), [{ id: r.sessionId }]);
  assert.deepEqual(await f.a.commit(draftId), r);
  assert.equal(f.state.created, 1);
});
test('the selection and every draft action require original document authority', async t => {
  const f = await fixture(t), { draftId } = await f.a.inspect();
  f.state.foreign = f.state.selected;
  await assert.rejects(f.b.inspect());
  await assert.rejects(f.a.cancel(randomUUID()));
  await assert.rejects(f.b.invoke('cancel', { draftId }, f.a.connection), /403/);
  await assert.rejects(f.a.invoke('commit', { draftId }, randomUUID()), /403/);
  await assert.rejects(f.a.invoke('unlock', { draftId }, undefined, true), /403/);
  assert.deepEqual(await f.a.cancel(draftId), { ok: true });
  await assert.rejects(f.a.unlock(draftId));
  await assert.rejects(f.a.commit(draftId));
  assert.deepEqual(f.rows(), []);
});
test('expired drafts cannot be recovered by knowing their identifier', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t), { draftId } = await f.a.inspect();
  t.mock.timers.setTime(Date.now() + 600_001);
  await assert.rejects(f.a.unlock(draftId));
  await assert.rejects(f.a.cancel(draftId));
  await assert.rejects(f.a.commit(draftId));
  assert.equal(f.state.created, 0);
});
test('submitted drafts cannot be cancelled or unlocked', async t => {
  const f = await fixture(t), { draftId } = await f.a.inspect();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.state.after = () => { entered.resolve(); return release.promise; };
  const pending = f.a.commit(draftId);
  try {
    await Promise.race([entered.promise, pending]);
    await assert.rejects(f.a.commit(draftId));
    await assert.rejects(f.a.unlock(draftId));
    await assert.rejects(f.a.cancel(draftId));
  } finally { release.resolve(); }
  await pending;
  await assert.rejects(f.a.cancel(draftId));
  await assert.rejects(f.a.unlock(draftId));
  assert.equal(f.state.sent, 1);
});

test('unknown outcome observes the original session and refuses changed import choices', async t => {
  const f = await fixture(t), { draftId } = await f.a.inspect();
  f.state.lose = true;
  await assert.rejects(f.a.commit(draftId));
  f.state.lose = false;
  const [{ id }] = f.rows();
  for (const change of [{ overwrite: true }, { workingDir: f.tree(id) }, { useWorktree: false }, { draftPrefs: { model: 'changed' } }])
    await assert.rejects(f.a.commit(draftId, change), /intent changed/);
  assert.equal(f.state.finalized, 0);
  const result = await f.a.commit(draftId);
  assert.equal(result.sessionId, id);
  assert.deepEqual(await f.a.commit(draftId), result);
  assert.deepEqual([f.state.sent, f.state.created, f.state.finalized], [1, 1, 1]);
  assert.deepEqual(f.rows(), [{ id }]);
  assert.equal(fs.readFileSync(f.attachment(id), 'utf8'), 'attachment');
});
for (const reason of ['media', 'worktree', 'database', 'cached']) {
  test('receipt requires original ' + reason, async t => {
    const f = await fixture(t), { draftId } = await f.a.inspect();
    f.state.lose = reason !== 'cached';
    if (f.state.lose) await assert.rejects(f.a.commit(draftId));
    else await f.a.commit(draftId);
    const [{ id }] = f.rows();
    if (reason === 'database') f.db.prepare('UPDATE sessions SET worktree_path = NULL WHERE id = ?').run(id);
    else if (reason === 'media') fs.writeFileSync(f.attachment(id), 'changed');
    else { fs.renameSync(f.tree(id), f.tree(id) + '-old'); fs.mkdirSync(f.tree(id)); }
    await assert.rejects(f.a.commit(draftId));
    assert.equal(f.state.created, 1);
  });
}
for (const reason of ['fail', 'badMedia', 'badTree'] as const) {
  test('definite failure compensates staging and retires draft on ' + reason, async t => {
    const f = await fixture(t), { draftId } = await f.a.inspect();
    f.state[reason] = true;
    await assert.rejects(f.a.commit(draftId));
    assert.equal(f.state.created, 1);
    assert.deepEqual(f.rows(), []);
    assert.deepEqual(fs.readdirSync(f.project), []);
    if (reason === 'badTree') assert.equal(fs.existsSync(f.media), false);
    else assert.ok(!fs.readdirSync(f.media, { recursive: true }).some(name => String(name).endsWith('.pdf')));
    f.state[reason] = false;
    await assert.rejects(f.a.commit(draftId));
  });
}

test('hold inside the committed transaction preserves its receipt', async t => {
  const f = await fixture(t), { draftId } = await f.a.inspect();
  f.state.after = f.hold;
  assert.equal((await f.a.commit(draftId)).sessionId, f.rows()[0].id);
  assert.equal(f.state.finalized, 0);
});
test('reply requires intact staged media', async t => {
  const f = await fixture(t), { draftId } = await f.a.inspect();
  f.state.reply = () => fs.unlinkSync(f.attachment(f.rows()[0].id));
  await assert.rejects(f.a.commit(draftId));
  assert.equal(f.state.sent, 1);
});
for (const phase of ['before', 'reply'] as const) {
  for (const reason of ['hold', 'resumed', 'lease', 'swap', 'owner', 'db', 'navigation', 'close']) {
    test(phase + ' checks ' + reason, async t => {
      const f = await fixture(t), { draftId } = await f.a.inspect();
      f.state[phase] = async () => {
        if (reason === 'hold' || reason === 'resumed') f.hold();
        if (reason === 'resumed') f.resume();
        if (reason === 'lease') f.release();
        if (reason === 'swap') f.state.lease = { ...f.state.lease };
        if (reason === 'owner') f.changeOwner();
        if (reason === 'db') f.reinstall();
        if (reason === 'navigation') await f.a.retire();
        if (reason === 'close') f.life.abort();
      };
      if (phase === 'reply' && (reason === 'hold' || reason === 'resumed')) assert.ok((await f.a.commit(draftId)).sessionId);
      else await assert.rejects(f.a.commit(draftId));
      const n = phase === 'before' ? 0 : 1;
      assert.deepEqual([f.rows().length, f.state.created, f.state.sent, Number(fs.existsSync(f.media))], [n, n, n, n]);
    });
  }
}
