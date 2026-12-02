// Local group membership and canonical ownership follow bot-group-chat §3 and cindy-bots-runtime.
// The shim's previous empty arrays and the desktop IPC tests never crossed the authenticated Host routes.
// Integration: two isolated in-memory owner databases reuse IDs; a still-running plan makes any recovery write fail.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { beginAppSessionBoundary, commitVolatileAppSession } from '../../desktop/src/main/appSessionState.ts';
import { clearCurrentDbClient, getDbClient, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import * as schema from '../../desktop/src/main/localDb/schema.ts';
import { configureUserDataDir } from '../../desktop/src/main/userDataPath.ts';
import { createHostHistoryReader, readHostHistoryView } from './agent/history.ts';
import { createHostCompanionReads } from './companion-reads.ts';
import { createHostServer } from './server.mjs';
import { createHostService } from './service.mjs';
import { readHostSession } from './session-reads.ts';
import { createWebAuth } from './web-auth.mjs';

function ownerDatabase(t, name) {
  const sqlite = new Database(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [schema.botProfiles, schema.botSessionLinks, schema.sessions, schema.messages, schema.taskTags,
    schema.sessionTaskTags, schema.orcaWorkers, schema.orcaTeams, schema.botGroups, schema.botGroupMembers,
    schema.botGroupMessages, schema.botGroupPlans, schema.botGroupPlanSteps, schema.chatCacheRooms]) {
    const columns = Object.values(getTableColumns(table)).map(column => '"' + column.name + '" ' + column.getSQLType());
    sqlite.exec('CREATE TABLE "' + getTableName(table) + '" (' + columns.join(',') + ')');
  }
  sqlite.prepare("INSERT INTO bot_profiles(id, display_name, status, canonical_session_id, created_at, updated_at) VALUES ('bot', ?, 'active', 'decoy', 1, 20)").run(name);
  sqlite.exec(`INSERT INTO bot_profiles(id, display_name, status, hidden_at, created_at, updated_at) VALUES
    ('paused','Paused','paused',NULL,1,10), ('gone','Gone','archived',NULL,1,40), ('hidden','Hidden','active',2,1,40), ('deleting','Deleting','deleting',NULL,1,50);
    INSERT INTO sessions(id, source, status, created_at, updated_at, cleared_at, remote_host_id) VALUES
    ('root','bot','active',1,20,5,NULL), ('past','bot','archived',1,10,NULL,''), ('topic','bot','active',2,8,NULL,NULL),
    ('decoy','desktop','active',1,11,NULL,NULL), ('foreign','bot','active',1,11,NULL,'remote'), ('deleted','bot','deleted',1,10,NULL,NULL),
    ('archived-lane','bot','archived',1,4,NULL,NULL), ('lane','bot','active',1,5,NULL,NULL), ('wrong-topic','bot','active',1,7,NULL,NULL);
    INSERT INTO bot_session_links(bot_id, session_id, role, route_key, created_at) VALUES
    ('bot','root','canonical',NULL,10), ('bot','past','history',NULL,3), ('bot','topic','thread','dm-thread:root:question',2),
    ('bot','wrong-topic','thread','dm-thread:decoy:question',1), ('bot','decoy','history',NULL,2), ('bot','foreign','history',NULL,2),
    ('bot','archived-lane','history','group:mirror:access:guest',2), ('bot','deleted','history',NULL,2), ('bot','lane','group','group:mirror:access:guest',1);
    INSERT INTO messages(id, client_id, session_id, role, content, created_at, agent_meta) VALUES
    ('old','old','root','assistant','"cleared"',2,NULL), ('q','question','root','user','"original question"',6,NULL),
    ('a','answer','root','assistant','"original reply"',8,NULL), ('internal','progress','root','assistant','"private progress"',9,'{"assistantPhase":"commentary"}'),
    ('topic-msg','first','topic','user','"topic reply"',8,NULL);
    INSERT INTO bot_groups(id,name,reply_mode,speaking_mode,project_dir,created_at,updated_at) VALUES
    ('local','Local','all','sequential','/private/project',1,30), ('older','Older','mentioned','auto',NULL,1,10),
    ('mirror','Execution mirror','all','auto',NULL,1,40), ('cache','Room cache','all','auto',NULL,1,50),
    ('unproven','Bare execution metadata','all','auto',NULL,1,51), ('secret','Hidden member','mentioned','auto',NULL,1,60);
    INSERT INTO bot_group_members(group_id,bot_id,position) VALUES ('local','bot',1),('local','paused',0),('older','bot',0),
    ('secret','hidden',0),('mirror','bot',0),('cache','bot',0),('unproven','bot',0);
    INSERT INTO chat_cache_rooms(namespace, room_id, state, version) VALUES ('unverified-reader','cache','{}',1);
    INSERT INTO bot_group_plans(id,group_id,status,organizer_bot_id,work_dir,branch,created_at,updated_at) VALUES
    ('plan','local','running','bot','/private/plan','private-branch',1,10), ('wrong-plan','secret','done','hidden',NULL,NULL,1,12);
    INSERT INTO bot_group_messages(id,group_id,sequence,kind,author_kind,author_name,content,plan_id,created_at,attachments_json,files_json) VALUES
    ('first','local',1,'message','user','Owner','first',NULL,5,'[]','[]'),
    ('second','local',2,'message','bot','Buddy','second','wrong-plan',8,'[{"id":"a","name":"file","mimeType":"text/plain","category":"file","path":"/private/file","url":"file:///private/file"}]','["/private/file"]');`);
  sqlite.pragma('query_only = ON');
  return createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
}

function ownerContext(t) {
  const dir = mkdtempSync(join(tmpdir(), 'host-companion-read-'));
  configureUserDataDir(dir);
  commitVolatileAppSession('cloud', 'fixture-a', true);
  t.after(() => { clearCurrentDbClient(); commitVolatileAppSession('signed-out', null, true); rmSync(dir, { recursive: true, force: true }); });
}

test('paired Host reads the existing companion task and local group history while the profile is read-only', async t => {
  ownerContext(t);
  setCurrentDbClient(ownerDatabase(t, 'First owner'), 'fixture-a');
  const webAuth = createWebAuth();
  const cookie = 'cindy_host_web=' + webAuth.exchange(webAuth.pair());
  const history = createHostHistoryReader({ running: () => false, live: () => [] });
  const server = createHostServer({ token: 'fixture-token', webAuth, isOwnerReady: () => true, profileHold: () => 'held',
    companionReads: createHostCompanionReads(() => 'fixture-a', () => false), getSession: id => readHostSession(getDbClient().drizzle, id),
    historyView: (...args) => readHostHistoryView(history, ...args) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (path, body = {}, session = cookie) => fetch(base + '/api/' + path, { method: 'POST',
    headers: { cookie: session, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const read = async (path, body) => { const response = await post(path, body); const result = await response.json(); assert.equal(response.status, 200, JSON.stringify(result)); return result; };
  const list = await read('companions/list', { ownerId: 'fixture-b', lastReadAtByBotId: { bot: 5 } });
  assert.deepEqual(list.map(bot => bot.id), ['bot','paused']);
  assert.equal(list[0].unreadCount, 1);
  assert.equal(list[0].lastMessagePreview, 'original reply');
  const bot = await read('companions/get', { botId: list[0].id });
  assert.deepEqual(bot.sessions.map(task => task.id), ['root','past','topic']);
  assert.equal(bot.canonicalSessionId, 'root');
  assert.equal('homeDir' in bot || 'capabilities' in bot || 'identitySource' in bot, false);
  const session = await read('sessions/get', { sessionId: bot.canonicalSessionId });
  assert.equal(session.source, 'bot');
  const page = await read('messages/history-view', { sessionId: session.id });
  assert.match(JSON.stringify(page.items), /original reply/);
  assert.doesNotMatch(JSON.stringify(page.items), /"cleared"/);
  assert.equal((await read('companions/threads', { botId: bot.id, rootSessionId: session.id }))[0].sessionId, 'topic');
  const topic = rootClientId => read('companions/threads/find', { botId: bot.id, rootSessionId: session.id, rootClientId });
  const existing = await topic('question');
  assert.deepEqual(existing, { ok: true, sessionId: 'topic', created: false });
  assert.match(JSON.stringify((await read('messages/history-view', { sessionId: existing.sessionId })).items), /topic reply/);
  assert.equal((await topic('missing')).errorCode, 'ROOT_UNAVAILABLE');
  assert.equal((await post('companions/threads', { botId: bot.id, rootSessionId: 'decoy' })).status, 404);
  for (const botId of ['hidden','deleting','absent']) assert.equal((await post('companions/get', { botId })).status, 404);
  const groups = await read('companions/groups/list');
  assert.deepEqual(groups.groups.map(group => group.id), ['local','older']);
  assert.deepEqual(groups.groups[0].members.map(member => member.botId), ['paused','bot']);
  assert.equal(groups.groups[0].lastMessage.preview, 'second');
  assert.equal(groups.groups[0].openPlan.status, 'running');
  const groupPage = async options => (await read('companions/groups/get', { groupId: 'local', options })).group;
  const group = await groupPage({ limit: 1 });
  assert.deepEqual(group.messages.map(message => message.id), ['second']);
  assert.equal(group.hasMoreBefore, true);
  assert.deepEqual(group.plans.map(plan => plan.id), ['plan']);
  assert.equal(group.messages[0].planId, null);
  assert.doesNotMatch(JSON.stringify(group), /private\/|private-branch/);
  assert.deepEqual((await groupPage({ beforeSequence: 2 })).messages.map(message => message.id), ['first']);
  for (const groupId of ['mirror','cache','unproven','secret']) assert.equal((await read('companions/groups/get', { groupId })).errorCode, 'NOT_FOUND');
  assert.equal((await read('companions/groups/get', { groupId: 'local', options: { conversationKind: 'direct' } })).ok, false);
  for (const path of ['companions/list','companions/get','companions/groups/list','companions/groups/get','companions/threads','companions/threads/find']) {
    assert.equal((await post(path, {}, '')).status, 401);
  }
});

test('owner switches, interrupted reads, missing owners and non-HTTP callers cannot return a previous owner roster', async t => {
  ownerContext(t);
  const first = ownerDatabase(t, 'First owner'), second = ownerDatabase(t, 'Second owner');
  let owner = 'fixture-a';
  setCurrentDbClient(first, owner);
  const service = createHostService({ companionReads: createHostCompanionReads(() => owner, () => false) });
  const list = caller => service('/api/companions/list', { ownerId: 'fixture-a' }, { caller });
  const web = 'web:paired';
  for (const caller of [undefined, 'device:other']) await assert.rejects(list(caller), { code: 'PERMISSION_DENIED' });
  const paths = ['get','groups/get','groups/list','threads','threads/find','list'];
  for (const suffix of paths) {
    const pending = service('/api/companions/' + suffix, { botId: 'bot', groupId: 'local', rootSessionId: 'root', rootClientId: 'question' }, { caller: web });
    const release = beginAppSessionBoundary(); release();
    await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
  }
  const pending = list(web);
  owner = 'fixture-b';
  commitVolatileAppSession('cloud', owner, true);
  await assert.rejects(list(web), { code: 'PRECONDITION_FAILED' });
  setCurrentDbClient(second, owner);
  await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
  assert.equal((await list(web)).body[0].name, 'Second owner');
  const reinstall = list(web);
  setCurrentDbClient(second, owner);
  await assert.rejects(reinstall, { code: 'PRECONDITION_FAILED' });
  owner = null;
  await assert.rejects(list(web), { code: 'PRECONDITION_FAILED' });
  clearCurrentDbClient();
  await assert.rejects(list(web), { code: 'PRECONDITION_FAILED' });
  for (const action of ['delete','create','groups/send','groups/update','threads/ensure']) {
    assert.equal((await service('/api/companions/' + action, {}, { caller: web })).status, 404);
  }
});
