import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  findHostIpcEntry, HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_FAMILIES, hostIpcFingerprint, hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { upsertRecentWorkdir } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { writeMessageContentRow } from '../../../desktop/src/main/localDb/messageMutations.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { holdError } from '../agent/profile-hold.js';
import { createRecentWorkdirsChangedPush } from '../agent/session-move.js';
import type { HostAssemblyEvent } from '../assembly/context.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.js';
import { requiresNativeOwnerEvent } from '../assembly/native-owner-events.js';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const ownerId = 'record-fixture-owner';
const instanceId = 'batch5g4a-records';
const token = 'synthetic-record-fixture-token';
const session = 'previous-session';
const card = 'previous-card';
const savedAnswer = { text: 'The runtime accepted this answer', acceptedAt: 3 };
const metadata = 'local-db:messages:updateAgentMeta';
const remove = 'local-db:recent-workdirs:remove';
const changed = 'local-db:recent-workdirs:changed';
type EventFrame = { type: string; phase?: string; seq?: number };
const streamReady = (frame: EventFrame) => frame.type === 'host_stream' && frame.phase === 'ready';

function latch() {
  let release!: () => void;
  const resolved = new Promise<void>(resolve => { release = resolve; });
  return { resolved, release };
}

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-local-db-records-'));
  cleanup.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureUserDataDir(profileDir);
  commitVolatileAppSession('cloud', ownerId);
  cleanup.after(() => { commitVolatileAppSession('signed-out'); });
  const layout = hostRuntimeLayout();
  const open = () => openOwnerDatabase({ userDataDir: profileDir, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const project = path.join(profileDir, 'old-project');
  fs.mkdirSync(project);
  const parent = await open();
  const oldClient = createDbClientForHandle({ db: parent.db, drizzle: parent.drizzle });
  try {
    await oldClient.drizzle.insert(sessions).values({
      id: session, title: 'Existing task', workingDir: project, createdAt: 1, updatedAt: 1,
    }).run();
    const inserted = await oldClient.tx<{ changes: number }>('message.insert', {
      id: 'row', clientId: card, sessionId: session, content: JSON.stringify({ question: 'Previous prompt' }),
      role: 'ask_user', agentMeta: JSON.stringify({ title: 'old label' }), createdAt: 2,
    });
    assert.equal(inserted.changes, 1);
    await writeMessageContentRow(oldClient, session, card, { answer: 'Recorded' }, savedAnswer);
    assert.equal(await upsertRecentWorkdir(project, 1, process.platform, oldClient), true);
  } finally {
    parent.db.close();
  }
  const opened = await open();
  let beforeWriteAdmission: (() => void) | undefined;
  function reachWriteAdmission() {
    const callback = beforeWriteAdmission;
    beforeWriteAdmission = undefined;
    callback?.();
  }
  const native = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  const client: DbClient = {
    ...native,
    get drizzle() {
      reachWriteAdmission();
      return native.drizzle;
    },
    tx: <Result>(name: string, args: unknown, transferList?: unknown[], preSend?: () => void) =>
      native.tx<Result>(name, args, transferList, () => {
        reachWriteAdmission();
        preSend?.();
      }),
  };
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
  let holdEpoch = 0;
  function hold(value: boolean) {
    held = value;
    holdEpoch++;
  }
  const admission = {
    readOwnerStamp: () => owner,
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => holdEpoch,
    assertWritable() { if (held) throw holdError('Fixture profile hold'); },
  };
  const events: HostAssemblyEvent[] = [];
  const eventHub = createEventHub();
  const assembly = testAssemblyContext({
    profileDir, runtime: { owner: ownerId }, localDbAdmission: admission,
    assertWritable: admission.assertWritable,
    eventHub: { publish(event: HostAssemblyEvent) { events.push(event); eventHub.publish(event); } },
  });
  const auth = () => ({ ...owner, authenticated: true, canEnterApp: true, account: { userId: owner.dataOwnerId } });
  const mismatches: string[] = [];
  const route = createHostIpcRoute({
    ...admission, instanceId, entries: HOST_IPC_FAMILIES['local-db-records'] ?? [],
    bindings: assembleHostFamilies(HOST_FAMILY_ASSEMBLY, assembly)['local-db-records'] ?? {},
    captureReplyScope: createHostReplyScopes(assembly),
    log(event) { if (event.outcome === 'result_mismatch') mismatches.push(event.channel); },
  });
  let beforeReply: (() => Promise<void>) | undefined;
  const server = createHostServer({
    token, instanceId, getAuthState: auth, isOwnerReady: () => true, events: eventHub,
    requiresNativeOwnerEvent, readSessionOwnerStamp: admission.readOwnerStamp,
    probe: () => ({ runtime: { state: 'ready' } }),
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
  const proxyOptions = { baseUrl, token, instanceId, readOwner: auth, applyAuthState() {} };
  const proxy = createHostIpcProxy(proxyOptions);
  const runtime = eventHub.replay({ since: null, runtime: null }).runtime;

  async function subscribe(native: boolean, subscribedOwner = owner) {
    const abort = new AbortController();
    cleanup.after(() => abort.abort());
    const response = await fetch(baseUrl + '/events?protocol=2&since=0&runtime=' + runtime, {
      headers: { authorization: `Bearer ${token}`, ...(native && { [HOST_INSTANCE_HEADER]: instanceId }),
        'x-cindy-host-owner': subscribedOwner.dataOwnerId,
        'x-cindy-host-owner-generation': String(subscribedOwner.ownerGeneration) },
      signal: abort.signal,
    });
    assert.equal(response.status, 200);
    assert.ok(response.body);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    return async (until: (frame: EventFrame) => boolean) => {
      const frames: EventFrame[] = [];
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end < 0) {
          const chunk = await reader.read();
          if (chunk.done) return frames;
          buffer += decoder.decode(chunk.value, { stream: true });
          continue;
        }
        const data = buffer.slice(0, end).split('\n').find(line => line.startsWith('data: '));
        buffer = buffer.slice(end + 2);
        if (!data) continue;
        const frame = JSON.parse(data.slice(6)) as EventFrame;
        frames.push(frame);
        if (until(frame)) return frames;
      }
    };
  }
  function entry(channel: string) {
    const found = findHostIpcEntry(channel);
    assert.ok(found, `${channel} is missing from the Host contract`);
    return found;
  }
  return {
    events, project, hold,
    announceRecentDirectory: createRecentWorkdirsChangedPush(eventHub.publish),
    subscribe,
    setOwner: (next: typeof owner) => { owner = next; },
    proxyWithFetch: (transport: typeof fetch) => createHostIpcProxy({ ...proxyOptions, fetch: transport }),
    entry,
    invoke: (channel: string, ...args: unknown[]) => proxy.invoke(entry(channel), args),
    post: (channel: string, ...args: unknown[]) => fetch(baseUrl + hostIpcPath(channel), {
      method: 'POST', headers: {
        authorization: `Bearer ${token}`, origin: baseUrl, 'content-type': 'application/json',
        [HOST_INSTANCE_HEADER]: instanceId, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry(channel)),
      }, body: JSON.stringify({ args, owner }),
    }),
    row: () => opened.db.prepare('SELECT session_id, content, agent_meta FROM messages WHERE id = ?').get('row'),
    projectCount: () => opened.db.prepare('SELECT COUNT(*) FROM recent_workdirs').pluck().get(),
    changes: () => opened.db.prepare('SELECT total_changes()').pluck().get(),
    atWriteAdmission: (callback: () => void) => { beforeWriteAdmission = callback; },
    atReply: (callback: () => Promise<void>) => { beforeReply = callback; },
    replaceDb: () => { setCurrentDbClient(otherClient, ownerId); },
    advanceOwnerGeneration: () => { owner = { ...owner, ownerGeneration: owner.ownerGeneration + 1 }; },
  };
}

test('Host edits parent metadata without replacing the runtime answer and removes the parent recent directory once', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.invoke(metadata, session, card, { title: 'window edit', autoReviewUserText: { text: 'forged' } });
  const row = h.row() as { session_id: string; content: string; agent_meta: string };
  assert.equal(row.session_id, session);
  assert.deepEqual(JSON.parse(row.content), { answer: 'Recorded' });
  assert.deepEqual(JSON.parse(row.agent_meta), { title: 'window edit', autoReviewUserText: savedAnswer });
  assert.deepEqual(await h.invoke(remove, { path: `  ${h.project}/  ` }), { deleted: true });
  assert.deepEqual(await h.invoke(remove, { path: h.project }), { deleted: false });
  assert.equal(h.projectCount(), 0);
  assert.deepEqual(h.events, [{
    type: 'plugin_push', channel: 'local-db:recent-workdirs:changed',
    ownerStamp: { dataOwnerId: ownerId, ownerGeneration: 1 }, payload: {},
  }]);
});

test('recent directory invalidation frames are private to the current native owner in live delivery and replay',
  { timeout: 60_000 }, async t => {
    const h = await fixture(t);
    const other = { dataOwnerId: 'another-fixture-owner', ownerGeneration: 1 };
    const active = { dataOwnerId: ownerId, ownerGeneration: 3 };
    h.setOwner(other);
    const anotherOwner = await h.subscribe(true);
    await anotherOwner(streamReady);
    h.setOwner({ ...active, ownerGeneration: 2 });
    const staleGeneration = await h.subscribe(true);
    await staleGeneration(streamReady);
    h.setOwner(active);
    const [native, web] = await Promise.all([h.subscribe(true), h.subscribe(false)]);
    await Promise.all([native(streamReady), web(streamReady)]);

    assert.deepEqual(await h.invoke(remove, { path: h.project }), { deleted: true });
    assert.equal(h.projectCount(), 0);
    const seen = (frame: EventFrame) => frame.seq === 1;
    const hidden = [{ type: 'host_event_hidden', seq: 1 }];
    const expected = [{ type: 'plugin_push', channel: changed, ownerStamp: active, payload: {}, seq: 1 }];
    const [otherLive, staleLive, webLive, nativeLive] = await Promise.all([
      anotherOwner(seen), staleGeneration(seen), web(seen), native(seen),
    ]);
    assert.deepEqual(otherLive, [], 'another owner receives no deletion frame');
    assert.deepEqual(staleLive, [], 'an older generation receives no deletion frame');
    assert.deepEqual(webLive, hidden, 'a non-native stream receives only the sequence');
    assert.deepEqual(nativeLive, expected, 'the current native stream receives a pathless refresh');

    async function replay(nativeSubscriber: boolean, subscribedOwner?: typeof active) {
      const read = await h.subscribe(nativeSubscriber, subscribedOwner);
      return (await read(streamReady)).filter(frame => frame.type !== 'host_stream');
    }
    assert.deepEqual(await replay(true), expected);
    assert.deepEqual(await replay(false), hidden);
    assert.deepEqual(await replay(true, other), hidden);
    assert.deepEqual(await replay(true, { ...active, ownerGeneration: 2 }), hidden);
    h.setOwner({ ...active, ownerGeneration: 4 });
    assert.deepEqual(await replay(true), hidden);
    h.setOwner({ ...other, ownerGeneration: 5 });
    assert.deepEqual(await replay(true), hidden);
    const legacyPath = path.join(h.project, 'legacy');
    h.announceRecentDirectory(legacyPath);
    assert.deepEqual(await replay(false), [
      ...hidden, { type: 'plugin_push', channel: changed, payload: { path: legacyPath }, seq: 2 },
    ]);
  });

for (const channel of [metadata, remove]) {
  for (const lost of ['response', 'document'] as const) {
    test(`a committed local DB write has unknown delivery and is never replayed: ${channel} / ${lost}`,
      { timeout: 60_000 }, async t => {
        const h = await fixture(t);
        const document = new AbortController();
        let attempts = 0;
        let submitted = 0;
        const proxy = h.proxyWithFetch(async (url, init) => {
          if (!String(url).endsWith(hostIpcPath(channel))) return fetch(url, init);
          attempts++;
          const response = await fetch(url, init);
          assert.equal(response.status, 200);
          const body = await response.text();
          submitted++;
          if (lost === 'response') throw new TypeError('Fixture discarded the committed response');
          document.abort();
          return new Response(body, { status: response.status, headers: response.headers });
        });
        const args = channel === metadata ? [session, card, { title: 'Committed edit' }] : [{ path: h.project }];
        const outcome = await proxy.invoke(h.entry(channel), args, { id: 'fixture-document', signal: document.signal })
          .then(() => 'OK', (error: { code?: string }) => error.code);
        assert.equal(attempts, 1);
        assert.equal(submitted, 1);
        if (channel === remove) {
          assert.equal(h.projectCount(), 0);
          assert.equal(h.events.length, 1);
        } else {
          assert.match((h.row() as { agent_meta: string }).agent_meta, /Committed edit/);
        }
        assert.equal(outcome, 'RESULT_UNKNOWN');
      });
  }
}

test('a full hold cycle before commit admission prevents both local DB writes', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  const changes = h.changes();
  const original = h.row();
  for (const [channel, ...args] of [[metadata, session, card, null], [remove, { path: h.project }]]) {
    h.hold(true);
    const held = await h.post(channel as string, ...args);
    assert.equal(held.status, 409);
    assert.equal((await held.json()).error.code, 'PRECONDITION_FAILED');
    h.hold(false);
    h.atWriteAdmission(() => { h.hold(true); h.hold(false); });
    const reply = await h.post(channel as string, ...args);
    assert.equal(reply.status, 409);
    assert.equal((await reply.json()).error.code, 'PRECONDITION_FAILED');
  }
  assert.equal(h.changes(), changes);
  assert.deepEqual(h.row(), original);
  assert.equal(h.projectCount(), 1);
  assert.deepEqual(h.events, []);
});

test('a replacement DB between ingress and statement does not receive writes', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  const changes = h.changes();
  h.atWriteAdmission(h.replaceDb);
  const reply = await h.post(remove, { path: h.project });
  assert.equal(reply.status, 409);
  assert.equal((await reply.json()).error.code, 'owner_scope_changed');
  assert.equal(h.changes(), changes);
  assert.equal(h.projectCount(), 1);
  assert.deepEqual(h.events, []);
});

test('completed local DB writes deliver receipts across hold and discard an old owner generation at HTTP write', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  async function pauseAndResume(post: () => Promise<Response>, change: () => void) {
    const reached = latch();
    const resume = latch();
    h.atReply(async () => { reached.release(); await resume.resolved; });
    const result = post();
    try {
      await Promise.race([reached.resolved, result.then(() => assert.fail('Response escaped the HTTP latch'))]);
      change();
    } finally {
      resume.release();
    }
    return result;
  }
  const accepted = await pauseAndResume(() => h.post(remove, { path: h.project }), () => h.hold(true));
  assert.equal(accepted.status, 200);
  assert.deepEqual((await accepted.json()).result, { deleted: true });
  h.hold(false);
  const stale = await pauseAndResume(() => h.post(metadata, session, card, { title: 'committed' }), h.advanceOwnerGeneration);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error.code, 'owner_scope_changed');
  assert.match((h.row() as { agent_meta: string }).agent_meta, /committed/);
});
