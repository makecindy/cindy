import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { setCurrentDbClient, clearCurrentDbClient, getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.ts';
import { botProfileDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.ts';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.ts';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostCompanionEntry } from './companion-entry.ts';
import { createHostCompanionLocal } from './companion-local.ts';
import { startHostCompanionRuntime } from './companion-runtime.ts';
import { createHostCompanionMedia } from './companion-media.ts';
import { createHostMessageStore } from '../message-store.ts';

const until = async (check, reason) => {
  const end = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > end) assert.fail(reason);
    await new Promise(resolve => setTimeout(resolve, 15));
  }
};

// Test value (§3.2): B1 exposes existing rows but startup never materializes a
// handed-over actor or observes a move while a proved request is in flight.
// Smallest case: one same-owner actor, one uploaded SOUL, and one actor.changed.
// Two transient reads of that room recover from one push without a second claim.
// Tier: integration, real Host composition, migrated SQLite, local WebSocket.
test('starts a handed-over companion with its canonical task and fences a move on the owner stream', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cindy-companion-runtime-'));
  const owner = 'companion-start-fixture';
  configureAppDataDir(home);
  configureHostOwner({ userDataDir: home, ownerId: owner });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: home, ownerId: owner, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(db, owner);
  setSessionOpeningModelAdmission(async body => body);
  t.after(() => setSessionOpeningModelAdmission(null));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  let socket, subscribed = false, current = true, runtime;
  let cursor = 0;
  server.on('connection', ws => {
    socket = ws;
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'auth') {
        assert.equal(frame.token, 'synthetic-fixture-token');
        ws.send(JSON.stringify({ type: 'ready' }));
      } else if (frame.type === 'subscribe') {
        assert.equal(frame.scope, 'actor:fixture-owner');
        subscribed = true;
      }
    });
  });
  const changed = (changes) => socket.send(JSON.stringify({ type: 'changes', scope: 'actor:fixture-owner', changes, cursor: String(++cursor) }));
  const actor = { id: 'fixture-bot-actor', kind: 'bot', externalId: 'fixture-bot', name: 'Fixture Companion', homeDeviceId: 'node-fixture' };
  const profile = { name: actor.name, description: '', soul: 'Fixture companion identity', systemPrompt: '', user: '' };
  const preferences = new Map([['companion.profile.v1', { key: 'companion.profile.v1', value: profile, revision: 1 }],
    ['companion.install.v1', { key: 'companion.install.v1', value: { installationId: 'old-install', deviceId: 'desktop-fixture' }, revision: 1 }]]);
  const roomId = 'fixture-room', sent = [], settlements = [], failures = [];
  let executions = [];
  let modelAvailable = true;
  let failListRead = false;
  let failSourceRead = false;
  let sourceReads = 0;
  let claimRequests = 0;
  const transientRead = () => Object.assign(new Error('SERVICE_UNAVAILABLE'), { status: 503 });
  const log = { warn: (msg, fields) => t.diagnostic(JSON.stringify([msg, fields])), info() {} };
  const request = async (route, _signal, method = 'GET', body, actorId) => {
    if (route === '/me') return { actor: { id: 'fixture-owner' }, deviceId: 'node-fixture',
      capabilities: { companionHome: true, directRoomClaim: true } };
    if (route === '/actors') return [{ ...actor }];
    if (route === '/actors/fixture-bot-actor' && method === 'PATCH') {
      assert.equal(body.expectedHomeDeviceId, actor.homeDeviceId);
      return { ...actor };
    }
    if (route.startsWith('/preferences') && method === 'GET') return [...preferences.values()];
    if (route === '/preferences' && method === 'POST') {
      assert.equal(actorId, actor.id);
      const value = { key: body.key, value: body.value, revision: (preferences.get(body.key)?.revision ?? 0) + 1 };
      preferences.set(body.key, value);
      return value;
    }
    if (route === '/conversations') return { id: roomId };
    // The room-scoped list omits conversation_id. The claim returns the full row.
    if (route === `/conversations/${roomId}/executions` && method === 'GET') {
      if (failListRead) { failListRead = false; throw transientRead(); }
      return executions.map(({ conversation_id, ...row }) => row);
    }
    if (route === '/executions/claim') {
      claimRequests += 1;
      const execution = executions.find(row => row.id === body.executionId && row.status === 'queued');
      assert.equal(body.directRoomVersion, 1);
      if (execution) execution.status = 'running';
      return { execution: execution ? { ...execution } : null };
    }
    if (route.startsWith(`/conversations/${roomId}/messages/`)) {
      sourceReads += 1;
      if (failSourceRead) { failSourceRead = false; throw transientRead(); }
      return { id: route.split('/').at(-1), authorId: 'fixture-owner', content: [{ type: 'text', text: 'Synthetic input' }] };
    }
    if (route.startsWith(`/conversations/${roomId}/messages?`)) return [];
    if (route.startsWith(`/conversations/${roomId}/executions/`) && method === 'POST') {
      if (body.action === 'complete') {
        const execution = executions.find(row => route.endsWith(`/${row.id}`));
        execution.status = 'succeeded';
        settlements.push(body.operationId);
      }
      if (body.action === 'fail') {
        const execution = executions.find(row => route.endsWith(`/${row.id}`));
        execution.status = 'failed';
        failures.push(body.detail);
      }
      return {};
    }
    if (route === `/conversations/${roomId}/import`) return [];
    throw new Error(`Unexpected fixture route ${method} ${route}`);
  };
  const entry = createHostCompanionEntry({ request, selfDeviceId: () => 'node-fixture', profileHoldGeneration: () => 0, profileHeld: () => false });
  const insertHistory = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} });
  const local = createHostCompanionLocal({
    current: () => current, profileDir: home, listMcpServers: async () => [],
    readEffectiveBotModelChain: async () => [{ harness: 'pi', providerId: 'fixture-provider', model: 'fixture-model' }],
    validateTaskModel: async () => true, memory: () => null,
    remoteControlEnabled: () => true, captureDelivery: async id => (await runtime.captureHome(id))?.assertCurrent ?? null,
    insertHistory, readDelivery: async (_id, clientId) => sent.some(item => item.clientId === clientId),
    async enqueue(id, item, check) {
      check();
      if (!modelAvailable) return { ok: false, errorCode: 'MODEL_REQUIRED' };
      sent.push({ id, ...item });
      // This loss happens after the input has an observable effect. Reconciliation
      // has to read the receipt for the original client ID without another enqueue.
      throw new Error('DELIVERY_UNKNOWN');
    },
    isTurnActive: () => false, rebuildContext: async () => 'rebuilt', closeSession: async () => {},
    onSessionCreated() {}, onChanged: id => runtime?.onLocalChange(id),
    projectIo: { projectDir: async () => null, automations: async () => [] },
    selfDeviceId: () => 'node-fixture', log,
  });
  t.after(async () => {
    current = false;
    runtime?.dispose();
    entry.dispose();
    for (const ws of server.clients) ws.terminate();
    await new Promise(resolve => server.close(resolve));
    clearCurrentDbClient(db);
    commitVolatileAppSession('signed-out', null, true);
    await db.dispose();
    await rm(home, { recursive: true, force: true });
  });
  runtime = startHostCompanionRuntime({
    entry, endpoint, selfDeviceId: 'node-fixture', current: () => current, request,
    token: () => 'synthetic-fixture-token', refreshToken: async () => {},
    openSocket: async url => new WebSocket(url),
    readProfiles: () => db.drizzle.select({ id: botProfiles.id, status: botProfiles.status }).from(botProfiles),
    host: local.host, media: (api, live) => createHostCompanionMedia(api, live, endpoint),
    readDelivery: local.readDelivery, changed() {}, log,
  });
  await until(() => subscribed && runtime.canRun(actor.externalId), 'Host did not take over the registered actor');
  const canonical = opened.db.prepare('SELECT canonical_session_id AS id FROM bot_profiles WHERE id=?').get(actor.externalId)?.id;
  assert.ok(canonical);
  assert.equal(opened.db.prepare('SELECT count(*) AS count FROM bot_session_links WHERE bot_id=? AND session_id=? AND role=?')
    .get(actor.externalId, canonical, 'canonical').count, 1);
  assert.match(await readFile(path.join(botProfileDir(ownerScopedUserDataPath(), actor.externalId), 'SOUL.md'), 'utf8'), /Fixture companion identity/);
  assert.equal(preferences.get('companion.install.v1').value.deviceId, 'node-fixture');

  executions = [{ id: 'direct-execution', epoch: 1, conversation_id: roomId, source_message_id: 'source',
    bot_id: actor.id, requester_id: 'fixture-owner', status: 'queued' }];
  const hint = { type: 'work.available', data: { work: [
    { botId: actor.id, conversationId: 'group-room' }, { botId: actor.id, conversationId: roomId },
  ] } };
  failListRead = true;
  failSourceRead = true;
  changed([hint]);
  await until(() => sourceReads > 0, 'room work vanished after a transient execution list read');
  changed([hint]); // The deferred work keeps its original claim despite another notice.
  await until(() => sourceReads > 1 || failures.length, 'transient message read did not recover');
  assert.deepEqual(failures, [], 'a transient source fetch must not settle as failed');
  await until(() => settlements.length === 1, 'lost delivery response was not recovered by reading the original client ID');
  assert.equal(sent.length, 1);
  assert.equal(claimRequests, 1);
  assert.equal(sent[0].id, canonical);

  modelAvailable = false;
  executions.push({ id: 'missing-model', epoch: 1, conversation_id: roomId, source_message_id: 'source-2',
    bot_id: actor.id, requester_id: 'fixture-owner', status: 'queued' });
  changed([hint]);
  await until(() => failures.length === 1, 'definite delivery rejection did not settle');
  assert.deepEqual(failures, ['cindy-runtime-error:MODEL_UNAVAILABLE']);
  assert.equal(sent.length, 1);

  const authorization = await runtime.captureHome(actor.externalId);
  assert.ok(authorization);
  actor.homeDeviceId = 'other-device';
  changed([{ type: 'actor.changed', entityId: actor.id }, hint]);
  await until(() => !runtime.canRun(actor.externalId), 'actor.changed did not stop new claims');
  assert.throws(() => authorization.assertCurrent());
  assert.equal(await runtime.captureHome(actor.externalId), null);
  assert.equal(sent.length, 1);
});
