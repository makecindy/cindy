import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { inArray } from 'drizzle-orm';
import {
  findHostIpcEntry, HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, HOST_IPC_MANIFEST_PATH,
  hostIpcFingerprint, hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import { SESSION_DELETE_STATUS_CHANNEL } from '@cindy/device-link';
import { readContextBreakdown } from '../../../desktop/src/main/maker-ipc/contextBreakdownReadCore.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { imBindings, messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { projectSessionReadResult, selectImAttachedSessionIds, selectSessionsByIds } from '../../../desktop/src/main/localDb/sessionQueries.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { normalizeDbAgentKind } from '../../../desktop/src/shared/agentKindConversion.js';
import type { ContextWindowSession } from '../../../desktop/src/shared/sessionContextWindow.js';
import { createStartupResumeCore, hostStartupResumePorts } from '../agent/startupResumeCore.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.js';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const ownerId = 'session-read-owner';
const instanceId = 'batch5g4b3a1-session-reads';
const token = 'synthetic-session-read-token';
const getMany = 'local-db:sessions:get-many';
const awaitingAnswer = 'local-db:sessions:interrupted-awaiting-answer';
const references = 'local-db:sessions:resolve-references';
const summary = 'local-db:sessions:startup-auto-resume-summary';
const ids = ['wide', 'cleared', 'attached', 'archived', 'deleted', 'device', 'relayed', 'missing', 'wide'];
const resolveContextWindow = (session: ContextWindowSession) => session.model === 'wide-model' ? 400_000 : null;
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value));

async function mainGetMany(db: DbClient['drizzle'], requested: string[]) {
  const unique = [...new Set(requested)];
  const [rows, attachedIds] = await Promise.all([selectSessionsByIds(db, unique, true), selectImAttachedSessionIds(db, unique)]);
  return rows.map((row) => {
    const projected = projectSessionReadResult(row, resolveContextWindow);
    return {
      ...projected,
      ...(row.clearedAt != null && !projected.runtimeLastRouteChange ? { runtimeLastRouteChange: null } : {}),
      imAttached: attachedIds.has(row.id),
    };
  });
}

async function mainResolveReferences(db: DbClient['drizzle'], requested: string[]) {
  const sessionIds = [...new Set(requested)];
  const rows = await db.select({
    id: sessions.id, status: sessions.status, title: sessions.title, agentKind: sessions.agentKind,
    agentDeviceId: sessions.agentDeviceId, remoteHostId: sessions.remoteHostId,
  }).from(sessions).where(inArray(sessions.id, sessionIds));
  const rowsById = new Map(rows.map((row) => [row.id, row]));
  return sessionIds.map((sessionId) => {
    const row = rowsById.get(sessionId);
    if (!row) return { sessionId, state: 'missing' };
    return {
      sessionId, state: row.status === 'deleted' ? 'deleted' : 'available', status: row.status, title: row.title,
      agentKind: normalizeDbAgentKind(row.agentKind),
      agentDeviceId: row.agentDeviceId && !row.remoteHostId ? row.agentDeviceId : null,
    };
  });
}

async function fixture(t: TestContext, options: { declareStartupResume?: () => void } = {}) {
  const cleanup = lifoCleanup(t);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-session-reads-'));
  cleanup.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureUserDataDir(profileDir);
  configureAppDataDir(path.join(profileDir, 'app'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profileDir, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  const row = { workingDir: profileDir, createdAt: 1, updatedAt: 1 };
  client.drizzle.insert(sessions).values([
    { ...row, id: 'wide', title: 'Wide', model: 'wide-model', agentKind: 'cc', activeTurnStartedAt: 5 },
    { ...row, id: 'cleared', title: 'Cleared', clearedAt: 4 },
    { ...row, id: 'attached', title: 'Attached', agentKind: 'codex' },
    { ...row, id: 'archived', title: 'Archived', status: 'archived' },
    { ...row, id: 'deleted', title: 'Deleted', status: 'deleted' },
    { ...row, id: 'device', title: 'Device', agentDeviceId: 'device-b' },
    { ...row, id: 'relayed', title: 'Relayed', agentDeviceId: 'device-c', remoteHostId: 'host-c' },
  ]).run();
  client.drizzle.insert(imBindings).values({
    channel: 'telegram', botContextId: 'bot', userId: 'peer', targetSessionId: 'attached', attachedAt: 1,
  }).run();
  setCurrentDbClient(client, ownerId);
  const otherSqlite = new Database(':memory:');
  const otherClient = createDbClientForHandle({ db: otherSqlite, drizzle: drizzle(otherSqlite) });
  cleanup.after(() => {
    clearCurrentDbClient(getCurrentDbClientSnapshot()?.client);
    otherSqlite.close();
    opened.db.close();
  });
  let owner = { dataOwnerId: ownerId, ownerGeneration: 1 };
  let held = false;
  const published: unknown[] = [];
  const resume = createStartupResumeCore(hostStartupResumePorts({
    dispatcher: null, profileDir, version: '9.9.9', isHeld: () => held, holdGeneration: () => 0, isDeclared: () => false, companionShadow: () => null,
    isReady: () => false, hasDeviceLink: () => false, waitForCompanionShadow: async () => null,
    publish: event => published.push(event), log: { info() {} },
  }));
  resume.start();
  const admission = {
    readOwnerStamp: () => owner,
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => 0,
    assertWritable() { if (held) throw new Error('Fixture profile hold'); },
  };
  const assembly = testAssemblyContext({
    profileDir, runtime: { owner: ownerId }, localDbAdmission: admission, assertWritable: admission.assertWritable,
    sessionReads: { startupResumeSummary: () => resume.summary(), resolveContextWindow },
  });
  const auth = () => ({ ...owner, authenticated: true, canEnterApp: true, account: { userId: owner.dataOwnerId } });
  const mismatches: string[] = [];
  const route = createHostIpcRoute({
    ...admission, instanceId, entries: HOST_IPC_FAMILIES['session-reads'] ?? [],
    bindings: assembleHostFamilies(HOST_FAMILY_ASSEMBLY, assembly)['session-reads'] ?? {},
    captureReplyScope: createHostReplyScopes(assembly),
    log(event) { if (event.outcome === 'result_mismatch') mismatches.push(event.channel); },
  });
  let beforeReply: (() => Promise<void>) | undefined;
  const server = createHostServer({
    token, instanceId, getAuthState: auth, isOwnerReady: () => true, events: createEventHub(),
    readSessionOwnerStamp: admission.readOwnerStamp, probe: () => ({ runtime: { state: 'ready' } }),
    ...(options.declareStartupResume ? { declareStartupResume: options.declareStartupResume } : {}),
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      const result = await route.handle(request);
      await beforeReply?.();
      return result;
    } },
  });
  cleanup.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    assert.deepEqual(mismatches, []);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const requests: string[] = [];
  const counted = (transport: typeof fetch): typeof fetch => (url, init) => {
    requests.push(new URL(String(url)).pathname);
    return transport(url, init);
  };
  const proxyOptions = { baseUrl, token, instanceId, readOwner: auth, applyAuthState() {} };
  const proxy = createHostIpcProxy({ ...proxyOptions, fetch: counted(fetch) });
  const entry = (channel: string) => {
    const found = findHostIpcEntry(channel);
    assert.ok(found, `${channel} is missing from the Host contract`);
    return found;
  };
  return {
    db: client.drizzle, sqlite: opened.db, client, requests, published, entry, resume,
    openWriter: () => {
      const writer = new Database(opened.db.name);
      cleanup.after(() => writer.close());
      return writer;
    },
    invoke: (channel: string, ...args: unknown[]) => proxy.invoke(entry(channel), args),
    olderHost: (dropped: readonly string[]) => createHostIpcProxy({ ...proxyOptions, fetch: counted(async (url, init) => {
      const response = await fetch(url, init);
      if (!String(url).endsWith(HOST_IPC_MANIFEST_PATH)) return response;
      const manifest = await response.json() as { entries: { channel: string }[] };
      manifest.entries = manifest.entries.filter(item => !dropped.includes(item.channel));
      return Response.json(manifest, { status: response.status });
    }) }),
    post: (channel: string, ...args: unknown[]) => fetch(baseUrl + hostIpcPath(channel), {
      method: 'POST', headers: {
        authorization: `Bearer ${token}`, origin: baseUrl, 'content-type': 'application/json',
        [HOST_INSTANCE_HEADER]: instanceId, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry(channel)),
      }, body: JSON.stringify({ args, owner }),
    }),
    hold: (value: boolean) => { held = value; },
    atReply: (callback: () => Promise<void>) => { beforeReply = callback; },
    replaceDb: (userId = ownerId) => { setCurrentDbClient(otherClient, userId); },
    restoreDb: () => { setCurrentDbClient(client, ownerId); },
    advanceOwnerGeneration: () => { owner = { ...owner, ownerGeneration: owner.ownerGeneration + 1 }; },
  };
}

async function errorCode(response: Response) {
  return [response.status, (await response.json() as { error: { code: string } }).error.code];
}

test('a cold client gets full session details, references and the base summary in one Host request each', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  const sessionsRead = await h.invoke(getMany, ids) as Array<Record<string, unknown>>;
  assert.deepEqual(sessionsRead, wire(await mainGetMany(h.db, ids)));
  assert.deepEqual(sessionsRead.map(row => [row.id, row.contextWindow, row.imAttached, row.runtimeLastRouteChange]), [
    ['wide', 400_000, false, undefined], ['cleared', 0, false, null], ['attached', 0, true, undefined],
    ['archived', 0, false, undefined], ['deleted', 0, false, undefined], ['device', 0, false, undefined],
    ['relayed', 0, false, undefined],
  ]);
  const refs = await h.invoke(references, ids);
  assert.deepEqual(refs, wire(await mainResolveReferences(h.db, ids)));
  assert.deepEqual((refs as Array<{ sessionId: string; state: string; agentDeviceId?: string | null }>)
    .filter(ref => ref.state !== 'available' || ref.agentDeviceId)
    .map(ref => [ref.sessionId, ref.state, ref.agentDeviceId]), [['deleted', 'deleted', null], ['device', 'available', 'device-b'], ['missing', 'missing', undefined]]);
  assert.deepEqual(await h.invoke(summary), { mode: 'disabled', count: 0 });
  assert.deepEqual(await h.invoke(summary), await h.resume.summary());
  assert.deepEqual(await h.invoke(getMany, []), []);
  assert.deepEqual(h.requests.filter(at => at.startsWith('/api/ipc/')), [
    hostIpcPath(getMany), hostIpcPath(references), hostIpcPath(summary), hostIpcPath(summary), hostIpcPath(getMany),
  ]);
  assert.deepEqual(h.published, []);
  assert.deepEqual(await errorCode(await h.post(getMany, Array.from({ length: 33 }, (_, i) => `s${i}`))), [400, 'INVALID_PARAMS']);
  assert.deepEqual(await errorCode(await h.post(references, Array.from({ length: 201 }, (_, i) => `s${i}`))), [400, 'INVALID_PARAMS']);
  assert.deepEqual(await errorCode(await h.post(getMany, [' '])), [400, 'INVALID_PARAMS']);
  assert.equal(findHostIpcEntry(SESSION_DELETE_STATUS_CHANNEL), undefined);
  assert.deepEqual(HOST_IPC_FAMILIES['session-reads']!.map(item => item.audience), [['local'], ['local'], ['local'], ['local'], ['local'], ['local'], ['local'], ['local'], ['local']]);
});

test('a local client reads only interruptions that were waiting for an answer', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  assert.deepEqual(await h.invoke(awaitingAnswer), []);
  h.db.insert(messages).values({
    id: 'interrupted-question', clientId: 'interrupted-question', sessionId: 'wide',
    role: 'ask_user', content: JSON.stringify({ status: 'pending' }), createdAt: 6,
  }).run();
  assert.deepEqual(await h.invoke(awaitingAnswer), [{ sessionId: 'wide', askClientId: 'interrupted-question' }]);
  assert.equal(h.requests.at(-1), hostIpcPath(awaitingAnswer));
  h.atReply(async () => { h.replaceDb(); });
  assert.deepEqual(await errorCode(await h.post(awaitingAnswer)), [409, 'owner_scope_changed']);
});

test('a read reply follows its database: a hold keeps it, a swapped database or owner generation discards it', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  const reached = (change: () => void) => h.atReply(async () => { change(); h.atReply(async () => {}); });
  h.hold(true);
  const heldRead = await h.post(getMany, ['wide']);
  assert.equal(heldRead.status, 200);
  assert.equal((await heldRead.json() as { result: Array<{ id: string }> }).result[0]?.id, 'wide');
  h.hold(false);
  for (const channel of [getMany, references]) {
    reached(() => h.replaceDb());
    assert.deepEqual(await errorCode(await h.post(channel, ['wide'])), [409, 'owner_scope_changed'], channel);
    h.restoreDb();
  }
  reached(() => h.replaceDb());
  assert.equal((await h.post(summary)).status, 200);
  h.restoreDb();
  h.replaceDb('another-owner');
  assert.deepEqual(await errorCode(await h.post(getMany, ['wide'])), [409, 'PRECONDITION_FAILED']);
  clearCurrentDbClient(getCurrentDbClientSnapshot()?.client);
  assert.deepEqual(await errorCode(await h.post(references, ['wide'])), [409, 'PRECONDITION_FAILED']);
  h.restoreDb();
  reached(h.advanceOwnerGeneration);
  assert.deepEqual(await errorCode(await h.post(getMany, ['wide'])), [409, 'owner_scope_changed']);
});

test('a Host that confirmed startup resume answers none, never disabled, when its summary contract does not match', { timeout: 60_000 }, async t => {
  const declared: string[] = [];
  const h = await fixture(t, { declareStartupResume: () => declared.push('declared') });
  const mismatched = h.olderHost([summary]);
  assert.deepEqual(await mismatched.invoke(h.entry(summary), []), { mode: 'none', count: 0 });
  assert.deepEqual(declared, ['declared']);
  assert.deepEqual(h.requests.filter(at => at.startsWith('/api/ipc/')), []);
});

test('an older Host without these contracts keeps the base disabled summary and refuses the session reads', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  const older = h.olderHost([getMany, references, summary, awaitingAnswer]);
  assert.deepEqual(await older.invoke(h.entry(summary), []), { mode: 'disabled', count: 0 });
  for (const channel of [getMany, references]) {
    await assert.rejects(older.invoke(h.entry(channel), [['wide']]), { code: 'UNSUPPORTED_CAPABILITY' });
  }
  await assert.rejects(older.invoke(h.entry(awaitingAnswer), []), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.deepEqual(h.requests.filter(at => at.startsWith('/api/ipc/')), []);
});

test('trusted local inspectors read historical or empty sessions under a hold', async t => {
  const h = await fixture(t);
  const channel = 'maker:get-context-breakdown';
  h.hold(true);
  assert.equal(h.entry(channel).nativeOnly, true);
  assert.equal(await h.invoke(channel, 'missing'), null);
  const empty = await h.invoke(channel, 'archived', { reportedContextTokens: 250 }) as { messageCount: number; totalBasisTokens: number };
  assert.equal(empty.messageCount, 0);
  assert.equal(empty.totalBasisTokens, 250);
  assert.equal((await h.post(channel, 'archived')).ok, false);
  h.atReply(async () => { h.replaceDb(); });
  await assert.rejects(h.invoke(channel, 'archived'), { code: 'OWNER_CHANGED' });
});


test('a breakdown reads the token count, clear boundary and messages from one WAL snapshot', async t => {
  const h = await fixture(t);
  const writer = h.openWriter();
  assert.equal(writer.pragma('journal_mode', { simple: true }), 'wal');
  const insert = writer.prepare(`INSERT INTO messages
    (id, client_id, session_id, role, content, created_at, rewind_at)
    VALUES (@id, @id, 'archived', 'user', '{"text":"abcdefgh"}', @time, @rewind)`);
  writer.prepare("UPDATE sessions SET context_tokens = 80 WHERE id = 'archived'").run();
  insert.run({ id: 'before', time: 10, rewind: null });
  insert.run({ id: 'rewound', time: 12, rewind: 14 });
  let reads = 0;
  const before = await readContextBreakdown({
    async query<T>(sql: string, params: unknown[] = []) {
      reads++;
      const rows = h.sqlite.prepare<unknown[], T>(sql).iterate(...params);
      const first = rows.next();
      assert.equal(first.done, false);
      writer.transaction(() => {
        writer.prepare("UPDATE sessions SET context_tokens = 350, cleared_at = 10 WHERE id = 'archived'").run();
        insert.run({ id: 'after', time: 15, rewind: null });
      })();
      return [first.value as T, ...rows];
    },
  }, 'archived');
  assert.equal(reads, 1);
  assert.equal(before?.reportedContextTokens, 80);
  assert.deepEqual(before.topItems.map(row => row.clientId), ['before']);
  const after = await readContextBreakdown(h.client, 'archived');
  assert.equal(after?.reportedContextTokens, 350);
  assert.deepEqual(after.topItems.map(row => row.clientId), ['after']);
  const channel = 'maker:get-context-breakdown';
  const opts = { reportedContextTokens: 250, reportedContextWindow: 12000 };
  const projected = await h.invoke(channel, 'archived', opts) as NonNullable<typeof after>;
  const embedded = await readContextBreakdown(h.client, 'archived', opts);
  assert.deepEqual({ ...projected, computedAt: 0 }, { ...embedded, computedAt: 0 });
  assert.equal(projected.categories.find(c => c.key === 'unattributed')?.estimatedTokens, 248);
  assert.equal(projected.reportedContextWindow, 12000);
  assert.deepEqual(h.requests.filter(p => p.startsWith('/api/ipc/')), [hostIpcPath(channel)]);
  assert.deepEqual(h.published, []);
});
