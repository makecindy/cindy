import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { botGroups, botGroupMessages, botGroupMembers, botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { botGroupFolderPath, createBotGroupWorkDir } from '../../../desktop/src/main/maker-ipc/botGroupWorkDir.js';
import { resolveBotCanonicalSession } from '../../../desktop/src/main/maker-ipc/botCanonicalSessionRegistry.js';
import type { ChatRequest, Snapshot } from '../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { assembleCloudGroupRounds, assembleCloudGroupRooms, assembleGroupThreads, assembleGroupBotLifecycle, assembleLocalGroupRooms, type LocalRoomRuntime } from './group-rooms-stage5.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'cindy-room-writer-'));
  let closeDatabase: (() => void) | undefined;
  t.after(async () => {
    closeDatabase?.();
    await rm(root, { force: true, recursive: true });
  });
  const layout = hostRuntimeLayout();
  const ownerId = 'room-owner';
  const opened = await openOwnerDatabase({ userDataDir: root, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  closeDatabase = () => opened.db.close();
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  let active = true;
  let held = false;
  const lease = { profile: root, assertCurrent() { if (!active) throw new Error('lease retired'); } };
  let authority = { physicalProfile: root, ownerId, db, lease, ownerGeneration: 1, holdGeneration: 1 };
  const source = { current: () => authority, assertWritable() { if (held) throw new Error('profile held'); } };
  return { root, db, source, retire() { active = false; }, nextOwnerGeneration() {
    active = true; authority = { ...authority, ownerGeneration: authority.ownerGeneration + 1 };
  }, setHeld(value: boolean) {
    held = value; authority = { ...authority, holdGeneration: authority.holdGeneration + 1 };
  } };
}

test('a retired group writer cannot change the stored room, close a round, or publish a filesystem change', async t => {
  const { root, db, source, retire, nextOwnerGeneration } = await fixture(t);
  const archived = path.join(root, 'retired-room-folder');
  const folder = path.dirname(botGroupFolderPath(root, 'room-one'));
  const workDir = createBotGroupWorkDir({ ownerRoot: () => root,
    async trashItem(item) { await rename(item, archived); },
    detectRepo: async () => { throw new Error('unexpected Git query'); },
    prepareWorktree: async () => { throw new Error('unexpected worktree creation'); },
    git: async () => { throw new Error('unexpected Git command'); },
  });
  const events: string[] = [];
  const started: string[][] = [];
  let waitForDirectory: Promise<void> | undefined;
  const checking = Promise.withResolvers<void>();
  const runtime: LocalRoomRuntime = {
    now: () => 100, createId: () => 'room-one', captureScope: () => undefined,
    serialize: (_id, fn) => fn(), emit: (_room, event) => events.push(event),
    runtime: () => undefined, forgetRuntime() {}, cancelRound: async () => {}, cancelPlanning: () => false,
    haltStep: async () => {}, stopPlan: async () => {}, startRound: ({ responders }) => started.push(responders),
    async validateProjectDir(dir) { checking.resolve(); await waitForDirectory; return { ok: true, dir }; },
    trashGroupFolder: workDir.trashGroupFolder,
  };
  assert.throws(() => assembleLocalGroupRooms({ ...source, current: () => ({ ...source.current(), lease: null }) }, () => runtime),
    { code: 'UNSUPPORTED_CAPABILITY' });
  const rooms = assembleLocalGroupRooms(source, () => runtime);
  for (const id of ['alice', 'bob', 'charlie']) {
    await db.drizzle.insert(botProfiles).values({ id, displayName: id, createdAt: 1, updatedAt: 1 }).run();
  }
  assert.deepEqual(await rooms.createGroup({ name: 'Group', botIds: ['alice', 'bob'] }), { ok: true, groupId: 'room-one' });
  const room = 'room-one';
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'notes'), 'keep');
  assert.deepEqual(await rooms.setMembers({ groupId: room, botIds: ['bob', 'charlie'] }), { ok: true });
  assert.deepEqual((await db.drizzle.select().from(botGroupMembers).orderBy(botGroupMembers.position)).map(row => row.botId), ['bob', 'charlie']);
  await db.drizzle.insert(botGroupMessages).values({ id: 'terminal', groupId: room, sequence: 1, kind: 'round-end',
    authorKind: 'system', mentionsJson: JSON.stringify({ botIds: ['alice', 'bob'] }), createdAt: 2 }).run();
  assert.deepEqual(await rooms.continueRound(room), { ok: true });
  assert.deepEqual(started, [['bob']]);
  const release = Promise.withResolvers<void>();
  waitForDirectory = release.promise;
  const pending = rooms.updateGroup({ groupId: room, projectDir: root });
  await checking.promise;
  retire();
  release.resolve();
  await assert.rejects(pending, /lease retired/);
  await assert.rejects(rooms.deleteGroup(room), /lease retired/);
  const [before] = await db.drizzle.select().from(botGroups).where(eq(botGroups.id, room));
  assert.equal(before.projectDir, null);
  assert.equal(await readFile(path.join(folder, 'notes'), 'utf8'), 'keep');
  assert.deepEqual(events, ['created', 'updated']);
  nextOwnerGeneration();
  await assert.rejects(rooms.deleteGroup(room), { code: 'PRECONDITION_FAILED' });
  const reopened = assembleLocalGroupRooms(source, () => runtime);
  assert.deepEqual(await reopened.stopRound(room), { ok: true });
  assert.deepEqual(await reopened.deleteGroup(room), { ok: true });
  assert.equal(await readFile(path.join(archived, 'notes'), 'utf8'), 'keep');
  assert.deepEqual(await db.drizzle.select().from(botGroups), []);
  assert.deepEqual(events, ['created', 'updated', 'deleted']);
});

test('cloud membership rechecks its lease between individual invites; thread writes retain the read cursor and operation ID', async t => {
  const { source, retire, nextOwnerGeneration } = await fixture(t);
  const room = randomUUID(), root = randomUUID(), first = randomUUID(), second = randomUUID();
  const snapshot: Snapshot = { room: { id: room, name: 'A', topic: '', description: '', response_mode: 'all', speaking_mode: 'auto',
    created_at: '', updated_at: '', archived: false, revision: 7 }, reads: [{ thread_key: root, read_seq: '23' }],
    members: [], messages: [], cursor: '23' };
  const calls: Array<{ route: string; body: Record<string, unknown> }> = [];
  const request: ChatRequest = async <T>(route: string, _method?: string, data?: unknown) => {
    calls.push({ route, body: data as Record<string, unknown> });
    if (route.endsWith('/members')) retire();
    return { id: 'posted' } as T;
  };
  const unexpected = () => { throw new Error('unused fixture port'); };
  const read = async () => snapshot;
  const cloud = assembleCloudGroupRooms(source, () => ({
    register: async () => {}, beginUpgrade() {}, keptLocal: () => false, current: () => true, subscribe() {}, changed() {},
    workspaces: unexpected, resolveGroup: async id => id, groupSnapshot: read, managementActor: () => undefined,
    autoContinuePlans() {}, forget() {}, supportsGroupProject: () => false, supportsGroupProjectGit: () => false,
    management: { request, snapshot: read, recentSnapshot: read, cachedSnapshot: () => snapshot, writeReadState: unexpected,
      selfId: () => 'me', selfDeviceId: () => null, assistantActorId: () => null, actors: () => [], localStatus: () => undefined,
      capabilities: unexpected },
  }));
  t.after(() => cloud.dispose());
  await assert.rejects(cloud.setMembers({ groupId: room, botIds: [first, second] }), /lease retired/);
  assert.deepEqual(calls.map(entry => entry.body.actorId), [first]);
  nextOwnerGeneration();
  let interruptUpload = false;
  let retryPost = false;
  const cleanups: string[] = [];
  const threads = assembleGroupThreads(source, () => ({
    self: () => 'me', groupRoom: async id => id, resolveGroup: async id => id, recentSnapshot: read,
    replySnapshot: read, cachedSnapshot: () => snapshot, history: () => undefined, readMessage: async () => undefined,
    publishMessages: unexpected, api: (...args) => {
      if (retryPost) throw new Error('temporary outage');
      return request(...args);
    }, writeReadState: async <T>(id: string, data: Record<string, unknown>) => {
      calls.push({ route: id, body: data }); return { following: data.following } as T;
    }, publicMemberName: unexpected, attachmentName: unexpected, changed() {}, resolveReply: async () => ({ recipients: [] }),
    namedBroadcastMentions: () => ({}), caps: () => ({ supportsMemberMentionAll: false, supportsMentionAudiences: false,
      independentReplies: false }),
    prepareAttachments: async () => ({ ok: true, attachments: [],
      commit: () => { cleanups.push('commit'); }, discard: async () => { cleanups.push('discard'); },
    }),
    upload: async () => {
      if (interruptUpload) { retire(); throw new Error('upload interrupted'); }
      return [];
    },
  }));
  t.after(() => threads.dispose());
  assert.deepEqual(await threads.followThread({ groupId: room, rootId: root, following: true }), { following: true });
  assert.equal(calls[1].body.readSeq, '23');
  assert.deepEqual(await threads.reply({ groupId: room, rootId: root, text: 'hello', clientId: 'thread-post-one',
    mentions: { all: false, botIds: [] } }), { messageId: 'posted' });
  assert.equal(calls[2].body.operationId, 'thread-post-one');
  await assert.rejects(threads.shareToMain({ groupId: room, messageId: randomUUID() }), /SHARE_UNAVAILABLE/);
  assert.equal(calls.length, 3);
  const attachmentReply = { groupId: room, rootId: root, text: 'file', attachments: [{}], mentions: { all: false, botIds: [] } };
  retryPost = true;
  await assert.rejects(threads.reply({ ...attachmentReply, clientId: 'pending-attachment' }), /temporary outage/);
  interruptUpload = true;
  await assert.rejects(threads.reply({ ...attachmentReply, clientId: 'interrupted-upload' }));
  threads.dispose();
  assert.deepEqual(cleanups, []);
});

test('accepted cloud group writes retain their result across hold but not owner or lease changes', async t => {
  const { source, setHeld, nextOwnerGeneration, retire } = await fixture(t);
  const room = randomUUID(), root = randomUUID();
  const snapshot: Snapshot = { room: { id: room, name: 'A', topic: '', description: '', response_mode: 'all', speaking_mode: 'auto',
    created_at: '', updated_at: '', archived: false, revision: 7 }, reads: [{ thread_key: root, read_seq: '23' }],
    members: [], messages: [], cursor: '23' };
  const read = async () => snapshot;
  const effects: string[] = [];
  const requests: string[] = [];
  let entered = Promise.withResolvers<void>();
  let release = Promise.withResolvers<void>();
  let blockRegistration = false;
  const wait = () => { entered.resolve(); return release.promise; };
  const request: ChatRequest = async <T>(route: string) => {
    requests.push(route);
    await wait();
    return { id: room, following: true } as T;
  };
  const unexpected = () => { throw new Error('unused fixture port'); };
  const changed = () => { effects.push('changed'); };
  const rooms = () => assembleCloudGroupRooms(source, () => ({
    register: async () => { if (blockRegistration) await wait(); },
    beginUpgrade() {}, keptLocal: () => false, current: () => true,
    subscribe() { effects.push('subscribe'); }, changed, workspaces: unexpected,
    resolveGroup: async id => id, groupSnapshot: read, managementActor: () => undefined,
    autoContinuePlans: unexpected, forget() { effects.push('forget'); },
    supportsGroupProject: () => false, supportsGroupProjectGit: () => false,
    management: { request, snapshot: read, recentSnapshot: read, cachedSnapshot: () => snapshot, writeReadState: unexpected,
      selfId: () => 'me', selfDeviceId: () => null, assistantActorId: () => null,
      actors: () => [{ id: root, externalId: 'alice', name: 'Alice', kind: 'bot' }],
      localStatus: () => undefined, capabilities: unexpected },
  }));
  const threads = () => assembleGroupThreads(source, () => ({
    self: () => 'me', groupRoom: async id => id, resolveGroup: async id => id, recentSnapshot: read,
    replySnapshot: read, cachedSnapshot: () => snapshot, history: () => undefined, readMessage: unexpected,
    publishMessages: unexpected, api: request, writeReadState: id => request(id), publicMemberName: unexpected,
    attachmentName: unexpected, changed, resolveReply: async () => ({ recipients: [] }), namedBroadcastMentions: () => ({}),
    caps: () => ({ supportsMemberMentionAll: false, supportsMentionAudiences: false, independentReplies: false }),
    prepareAttachments: async () => ({ ok: true, attachments: [],
      commit() { effects.push('commit'); }, async discard() { effects.push('discard'); },
    }), upload: async () => [],
  }));
  const create = () => rooms().createGroup({ name: 'Group', botIds: ['alice'] });
  const reply = () => threads().reply({ groupId: room, rootId: root, text: 'file', clientId: 'thread-with-attachment',
    mentions: { all: false, botIds: [] }, attachments: [{}] });
  const runWhile = async <T>(start: () => Promise<T>, change: () => void) => {
    const result = start();
    await Promise.race([entered.promise, result.then(() => assert.fail('operation did not reach the latch'))]);
    change();
    release.resolve();
    try { return await result; } finally {
      entered = Promise.withResolvers<void>();
      release = Promise.withResolvers<void>();
    }
  };

  blockRegistration = true;
  await assert.rejects(runWhile(create, () => setHeld(true)), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(requests, []);
  blockRegistration = false;
  setHeld(false);
  assert.deepEqual(await runWhile(create, () => setHeld(true)), { ok: true, groupId: room });
  setHeld(false);
  assert.deepEqual(await runWhile(() => rooms().deleteGroup(room), () => setHeld(true)), { ok: true });
  setHeld(false);
  assert.deepEqual(await runWhile(reply, () => setHeld(true)), { messageId: room });
  setHeld(false);
  assert.deepEqual(await runWhile(() => threads().followThread({ groupId: room, rootId: root, following: true }),
    () => { setHeld(true); setHeld(false); }), { following: true });
  await assert.rejects(runWhile(create, nextOwnerGeneration), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(runWhile(reply, retire), /lease retired/);
  const route = '/conversations/' + room;
  assert.deepEqual(requests, ['/conversations', route + '/members', route + '/messages', room, '/conversations', route + '/messages']);
  assert.deepEqual(effects, []);
});

test('lifecycle commits and publishes for the original writer and refuses a resume after its lease ends', async t => {
  const { source, root, db, retire } = await fixture(t);
  const botId = 'lifecycle-buddy';
  await db.drizzle.insert(botProfiles).values({ id: botId, displayName: botId, createdAt: 1, updatedAt: 1 }).run();
  const changes: string[] = [];
  const unused = async () => { throw new Error('unexpected side effect'); };
  const service = assembleGroupBotLifecycle(source, () => ({
    withTaskInputSuspended: async (_ids, work) => work(),
    closeSession: unused, resolveBotCanonicalSession: id => resolveBotCanonicalSession(id, db),
    userDataDir: () => root, ownerScopedUserDataPath: () => root, isAppSessionBoundaryPending: () => false,
    activeOwnerScopeKey: () => 'room-owner', deleteProfileAndDetachSessions: unused, removeRecentProject: unused,
    removeWallpaper: unused, broadcastBotLifecycleChanged: e => changes.push(e.action), broadcastBotRemoteResourceChanged() {},
    log: { warn() {} },
  }));
  assert.equal((await service.run({ botId, action: 'pause' })).status, 'paused');
  retire();
  await assert.rejects(service.run({ botId, action: 'resume' }), /lease retired/);
  assert.deepEqual(changes, ['pause']);
  assert.equal((await db.drizzle.select().from(botProfiles).where(eq(botProfiles.id, botId)))[0].status, 'paused');
});

test('cloud round continuation chooses the discussion source and an interrupted stop cannot cancel a replacement run', async t => {
  const { source, retire } = await fixture(t);
  const room = randomUUID(), message = randomUUID();
  const requested: string[] = [];
  let projections = 0;
  let cancellations = 0;
  const selected = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const request: ChatRequest = async <T>(route: string) => {
    requested.push(route);
    if (route.endsWith('/messages?limit=100')) return [{ id: message, deleted: false, author: { kind: 'human' }, content: [] }] as T;
    if (route.endsWith('/plans')) { selected.resolve(); await resume.promise; }
    return [] as T;
  };
  const snapshot: Snapshot = { room: { id: room, name: 'Room', topic: '', description: '', response_mode: 'all',
    speaking_mode: 'auto', created_at: '', updated_at: '', revision: 2, archived: false }, members: [], messages: [], cursor: '2' };
  const rounds = assembleCloudGroupRounds(source, () => ({
    beforeStop: async () => {}, cancelLocalRun() { cancellations++; return undefined; },
    planner: { selfId: 'me', actors: [], runtime: {}, projection: { isAssistant: () => false },
      current: () => true, groupRoom: async id => id, hasPlanning: () => false, recentSnapshot: async () => snapshot,
      replacePlanIntent: async () => {}, request, changed: () => { projections++; },
      workspaces() { throw new Error('unexpected workspace access'); } },
  }));
  assert.deepEqual(await rounds.continueRound(room), { ok: true });
  assert.equal(requested.at(-1), `/conversations/${room}/messages/${message}/continue`);
  assert.equal(projections, 1);
  const stopping = rounds.stopRound(room);
  await selected.promise;
  const count = requested.length;
  retire();
  resume.resolve();
  await assert.rejects(stopping, /lease retired/);
  assert.equal(requested.length, count);
  assert.equal(projections, 1);
  assert.equal(cancellations, 0);
});

test('retired attachment cleanup preserves SQLite references, staged files and remote sources', async t => {
  const { source, root, db, retire } = await fixture(t);
  const { createBotGroupAttachmentStoreCore } = await import('../../../desktop/src/main/maker-ipc/botGroupAttachmentsCore.js');
  const { addRef, recordBlob } = await import('../../../desktop/src/main/cindy-media/ledger.js');
  const { mediaRefs } = await import('../../../desktop/src/main/localDb/schema.js');
  const room = randomUUID(), hash = 'a'.repeat(64);
  const image = { hash, ext: 'png', mimeType: 'image/png', bytes: 1 };
  await recordBlob(image, db.drizzle);
  const removed: string[] = [];
  const store = createBotGroupAttachmentStoreCore({
    ownerRoot: () => root, db: () => db.drizzle, assertCurrent: () => source.current().lease.assertCurrent(),
    blobStore: { supportedMime: () => true, parseBlobUrl: () => null,
      resolveSafe: () => ({ absPath: root, hash, mimeType: image.mimeType }) },
    remote: {
      parse: key => ({ ossKey: key }), materialize: (_ref, dest) => writeFile(dest, 'x'),
      ingest: async () => ({ ...image, url: 'fixture', deduplicated: false, refIds: [
        await addRef({ hash, refKind: 'bot-group-attachment', refId: room }, db.drizzle),
      ] }),
      remove: async key => { removed.push(key); },
    },
  });
  const result = await store.prepare({ groupId: room, controllerDeviceId: 'device', attachments: [
    { name: 'a.png', category: 'image', path: 'image', mimeType: 'image/png' },
    { name: 'b.txt', category: 'text', path: 'text', mimeType: 'text/plain' },
  ] });
  assert.ok(result.ok);
  const file = result.attachments[1]!.path!;
  retire();
  await result.discard().catch(() => {});
  try { result.commit(); } catch (error) { assert.match(String(error), /lease retired/); }
  assert.deepEqual(removed, []);
  assert.equal((await db.drizzle.select().from(mediaRefs)).length, 1);
  assert.equal(await readFile(file, 'utf8'), 'x');
});

test('attachment deletion retries after token refresh only while its original lease is current', async t => {
  const { root, db } = await fixture(t);
  const { createBotGroupAttachmentStoreCore } = await import('../../../desktop/src/main/maker-ipc/botGroupAttachmentsCore.js');
  const { createMediaTransfer } = await import('../../../desktop/src/main/device-link/mediaTransfer.js');
  const { createOfficialDeviceLinkApiFetch } = await import('../../../desktop/src/main/device-link/deviceLinkApi.js');
  const { createServerApiClient } = await import('../../../desktop/src/main/serverApiClient.js');
  for (const retire of [false, true]) {
    let current = true;
    const requests: string[] = [];
    const refreshing = Promise.withResolvers<void>(), resume = Promise.withResolvers<boolean>();
    const api = createOfficialDeviceLinkApiFetch({
      getClientEndpoint: () => 'https://directory.invalid',
      serverApiFetch: createServerApiClient({
        async fetch(_url, init) {
          requests.push(init!.method!);
          return requests.length === 1 ? Response.json({ error: { code: 'TOKEN_EXPIRED' } }, { status: 401 })
            : Response.json({ deleted: true });
        },
        auth: { getAccessToken: () => 'fixture', refresh: async () => { refreshing.resolve(); return resume.promise; },
          invalidateSession: async () => {} },
        locale: () => 'en', log: { debug() {}, warn() {}, error() {} },
      }),
    });
    const unused = () => { throw new Error('unexpected port'); };
    const transfer = createMediaTransfer({ deviceLinkApiFetch: api, officialDeviceLinkApiFetch: api,
      fetch: unused, uploadFetch: unused, requireAppCapability() {}, mediaRouteForUpload: unused });
    let deletion: Promise<void> | undefined;
    const store = createBotGroupAttachmentStoreCore({ ownerRoot: () => root, db: () => db.drizzle,
      blobStore: { parseBlobUrl: unused, resolveSafe: unused, supportedMime: unused },
      remote: { parse: key => ({ ossKey: key }), materialize: (_ref, dest) => writeFile(dest, 'x'), ingest: unused,
        remove: (...args) => deletion = transfer.removeRemote(...args) },
    });
    const prepared = await store.prepare({ groupId: randomUUID(), controllerDeviceId: 'device',
      assertCurrent() { if (!current) throw new Error('lease retired'); },
      attachments: [{ name: 'a.txt', category: 'text', path: 'fixture-source', mimeType: 'text/plain' }] });
    assert.ok(prepared.ok);
    prepared.commit();
    await refreshing.promise;
    current = !retire;
    resume.resolve(true);
    await deletion;
    assert.deepEqual(requests, retire ? ['DELETE'] : ['DELETE', 'DELETE']);
  }
});
