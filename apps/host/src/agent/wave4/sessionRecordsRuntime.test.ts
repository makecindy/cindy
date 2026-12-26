import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { buildAttachmentOssRef } from '@cindy/device-link';
import { hostBlobStore } from '../../media-store.js';
import { createMediaPublicationLock } from '../../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import { configureHostComposerDraftAttachmentDownloader, subscribeHostComposerDraftChanges } from '../composer-drafts.js';
import { createSessionRecordsRuntime } from './sessionRecordsRuntime.js';

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'local-sessionRecords-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const state = { held: false, generation: 0, authorized: true, current: true };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.current, 'cutover'); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp();
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const db = new Database(path.join(ownerDir, 'test.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const registry = createRequestDocumentRegistry();
  const ports = { profile, admission: () => lease, captureDocument: registry.capture,
    profileHoldGeneration: () => state.generation, assertWritable: () => lease.assertCurrent() };
  function window(document = 'main') {
    const lifetime = new AbortController();
    const registration = { owner, connection: Symbol(), document, signal: lifetime.signal };
    function call() {
      const request = new AbortController();
      const checks: Array<() => boolean> = [];
      const finished: Array<() => void> = [];
      const ctx: HostIpcHandlerContext = {
        caller: 'local', callerDocument: document, signal: request.signal, owner,
        assertCallerAuthorized: () => assert.ok(state.authorized, 'revoked'),
        registerReplyCheck: fn => checks.push(fn), onReplyFinished: fn => finished.push(fn),
      };
      registry.bindAuthenticatedRequest(ctx, registration);
      return { ctx, request, reply: () => checks.length > 0 && checks.every(fn => fn()), finish: () => finished.forEach(fn => fn()) };
    }
    return { call, retire: () => lifetime.abort() };
  }
  const primary = window();
  const ctx = () => primary.call().ctx;
  const hold = () => { state.held = true; state.generation++; };
  const runtime = createSessionRecordsRuntime(ports);
  const file = ownerScopedUserDataPath('composer-drafts.json');
  const changes: string[] = [];
  cleanups.push(() => runtime.retire(), subscribeHostComposerDraftChanges(event => changes.push(event.op)));
  return { ports, runtime, primary, ctx, file, changes, hold, state, lease };
}

const edit = { op: 'setText', sessionKey: 'sess-original', text: 'original' };

test('a stale concurrent editor cannot replace the winner or emit a second change', async t => {
  const { runtime, changes, file, ctx, primary, ports } = await fixture(t);
  const now = Date.now();
  const request = primary.call();
  const results = await Promise.all([runtime.mutate(request.ctx, { ...edit, baseRevision: 0, updatedAt: now }),
    runtime.mutate(ctx(), { ...edit, text: 'late', baseRevision: 0, updatedAt: now - 1000 })]);
  assert.partialDeepStrictEqual(results, [{ applied: true }, { applied: false }]);
  assert.deepEqual(changes, ['setText']);
  assert.ok(request.reply());
  request.finish();
  const blob = await hostBlobStore.writeBlob({ buffer: Buffer.from('payload'), mimeType: 'image/png' });
  await runtime.mutate(ctx(), { op: 'addAttachment', sessionKey: edit.sessionKey,
    attachment: { id: 'png', name: 'photo.png', mimeType: 'image/png', size: 7, ext: '.png', category: 'image', mediaUrl: blob.url } });
  assert.deepEqual(runtime.protectedMediaUrls(), [blob.url]);
  await runtime.retire();
  await assert.rejects(runtime.list(ctx()));
  const fresh = createSessionRecordsRuntime(ports);
  const before = fs.statSync(file, { bigint: true });
  const rows = await fresh.list(ctx());
  assert.partialDeepStrictEqual(rows, { drafts: [{ sessionKey: edit.sessionKey, text: edit.text, attachments: [{ mediaUrl: blob.url }] }] });
  assert.deepEqual(fresh.protectedMediaUrls(), [blob.url]);
  assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, before.mtimeNs);
  const reading = fresh.list(ctx());
  commitVolatileAppSession('cloud', 'B', true);
  await assert.rejects(reading);
  await assert.rejects(fresh.list(ctx()));
  assert.throws(fresh.protectedMediaUrls);
});

test('retirement drains an attachment download and does not publish its draft', async t => {
  const { runtime, ctx, changes, file } = await fixture(t);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  configureHostComposerDraftAttachmentDownloader(async (_key, destination) => {
    started.resolve();
    await release.promise;
    await fs.promises.writeFile(destination, 'file');
  });
  t.after(() => configureHostComposerDraftAttachmentDownloader(null));
  const remoteRef = buildAttachmentOssRef({ ossKey: 'cindy/device-link/att/local.pdf', originalName: 'local.pdf', mimeType: 'application/pdf' });
  const pending = runtime.mutate(ctx(), { op: 'addAttachment', sessionKey: edit.sessionKey,
    attachment: { id: 'doc', name: 'local.pdf', mimeType: 'application/pdf', size: 4, ext: '.pdf', category: 'pdf', remoteRef } });
  await Promise.race([started.promise, pending.then(() => assert.fail('download not started'))]);
  let drained = false;
  const retiring = runtime.retire().then(() => { drained = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  const early = drained;
  release.resolve();
  await Promise.all([assert.rejects(pending), retiring]);
  assert.equal(early, false);
  assert.ok(drained);
  assert.deepEqual(changes, []);
  assert.equal(fs.existsSync(file), false);
});

test('the queued writer rechecks authorization, a committed writer keeps its receipt across hold only', async t => {
  const { runtime, ctx, primary, ports, file, state, hold, lease } = await fixture(t);
  let rejected: Promise<void> | undefined;
  await createMediaPublicationLock(() => ports.profile).withMediaLock(async () => {
    rejected = assert.rejects(runtime.mutate(ctx(), edit));
    state.authorized = false;
  });
  await rejected;
  assert.equal(fs.existsSync(file), false);
  state.authorized = true;
  const call = primary.call();
  t.after(subscribeHostComposerDraftChanges(hold));
  assert.partialDeepStrictEqual(await runtime.mutate(call.ctx, edit), { applied: true });
  assert.ok(state.held && call.reply());
  lease.release();
  assert.equal(call.reply(), false);
});

test('only registered requests may list and legacy writers cannot certify a held reply', async t => {
  const { runtime, ports, lease, primary, hold, ctx, file } = await fixture(t);
  await assert.rejects(runtime.list({ ...ctx() }));
  const legacy = { profile: lease.profile, assertCurrent: lease.assertCurrent };
  const strict = createSessionRecordsRuntime({ ...ports, admission: () => legacy });
  const request = primary.call();
  await strict.list(request.ctx);
  assert.ok(request.reply());
  hold();
  assert.equal(request.reply(), false);
  await assert.rejects(runtime.mutate(ctx(), edit));
  assert.equal(fs.existsSync(file), false);
});
