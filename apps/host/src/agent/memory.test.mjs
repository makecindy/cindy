import { profileReleaseFixture } from '../test-support/profile-release-fixture.mjs';
import { bindHostProfileServices } from './profile-services.ts';
import { releaseFailure } from './profile-hold.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRequire } from 'node:module';

import { createHostMemoryManager, attachAgentsToMakerMemory } from './memory.ts';
import { readHostMemorySettings } from './memory-settings.ts';
import { commitHostMemorySettings } from './memory-settings.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { beginAppSessionBoundary } from '../../../desktop/src/main/appSessionState.ts';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAutoReview } from './auto-review.ts';
import { hostOutbound } from '../outbound.mjs';
import { getModelAccessCredentialsStore } from '../../../desktop/src/main/model-access/credentialsStore.ts';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { setModelsDisabled } from '../../../desktop/src/main/maker-host/model-disable-store.ts';

const require = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

test('runtime reads fail closed without a cloud migration receipt or with corrupt settings', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-memory-settings-'));
  try {
    const file = path.join(root, 'memory-settings.json');
    assert.equal(readHostMemorySettings(root, 'local-v1').maker, true);
    assert.equal(readHostMemorySettings(root, 'cloud-fixture').maker, false);
    fs.writeFileSync(file, '{ not json');
    assert.equal(readHostMemorySettings(root, 'local-v1'), null);
    assert.equal(fs.readFileSync(file, 'utf8'), '{ not json');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('memory retained by an old task cannot reopen storage across an account boundary', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-memory-boundary-'));
  let manager, release;
  try {
    configureHostOwner({ userDataDir: root, ownerId: 'memory-owner-a' });
    manager = createHostMemoryManager({ userDataDir: root, ownerId: 'memory-owner-a' });
    release = beginAppSessionBoundary();
    await assert.rejects(manager.getStore(root), /not.ready|owner/i);
    configureHostOwner({ userDataDir: root, ownerId: 'memory-owner-b' });
    release(); release = null;
    await assert.rejects(manager.getStore(root), /not.ready|owner/i);
    assert.deepEqual(fs.readdirSync(root), []);
  } finally {
    release?.(); manager?.dispose();
    configureHostOwner({ userDataDir: root, ownerId: null });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function hostMemoryFixture(t, ownerId, makeReview, queue = { profileHoldReason: () => null }) {
  t = lifoCleanup(t);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-memory-review-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: root, ownerId });
  t.after(() => configureHostOwner({ userDataDir: root, ownerId: null }));
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  t.after(() => { if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile; });
  configureAppDataDir(path.join(root, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: root, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(database, ownerId);
  t.after(async () => { clearCurrentDbClient(); await database.dispose(); });
  opened.db.exec(`INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES ('task-memory','desktop','active',1,1);`);

  await commitHostMemorySettings({
    ownerRoot: ownerScopedUserDataPath(), ownerId, change: { kind: 'migrate', legacyValue: null },
    assertWritable() {}, stillCurrent: () => true, canApplyRuntime: () => true,
    captureCodexRuntimeAdmission: () => () => true, getRuntime: () => null,
  });
  const memory = bindHostProfileServices(queue).memory({ userDataDir: root, ownerId, review: makeReview?.(root) });
  const { manager } = memory;
  t.after(() => manager.dispose());
  const oneShots = [];
  attachAgentsToMakerMemory(manager, { 'claude-code': { oneShot: async prompt => { oneShots.push(prompt); return 'merge nothing'; } } });
  const helperDecisions = [];
  const hooks = { duringHistoryDecision: () => {} };
  const provider = memory.providers({
    readsAccountHistory: async sessionId => { helperDecisions.push(sessionId); hooks.duringHistoryDecision(); return false; },
    deviceId: () => 'host-device',
  }).find(p => p.name === 'cindy_memory');
  const connect = async (workingDir, sessionId = 'task-memory') => {
    const { instance } = provider.toClaudeSdkConfig({ sessionId, agentKind: 'claude-code', workingDir });
    const client = new Client({ name: 'host-memory-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a), instance.connect(b)]);
    t.after(async () => { await client.close(); await instance.close(); });
    return Object.assign((name, args = {}) => client.callTool({ name: 'call_tool', arguments: { name, args } }), {
      listTools: () => client.callTool({ name: 'list_tools', arguments: {} }),
    });
  };
  return { root, db: opened.db, drizzle: opened.drizzle, database, ownerId, oneShots, connect, helperDecisions, hooks, manager };
}

const NOTE = { type: 'project', name: 'release-notes', title: 'Release notes', description: 'Where the release notes live', body: 'docs/release.md' };

test('profile hold refuses memory store tools and preserves the existing files', async t => {
  const message = 'HOST_PROFILE_IN_USE_BY_DESKTOP: The desktop window is using this profile.';
  const fixture = profileReleaseFixture(t);
  const f = await hostMemoryFixture(t, 'memory-hold-owner', () => ({
    isOneShotRouteDisabled: async () => false,
    reviewOneShot: async () => 'Keep the note',
  }), fixture.queue);
  const call = await f.connect(f.root);
  const body = result => JSON.parse(result.content[0].text);
  const seed = await call('memory_write', NOTE);
  assert.equal(body(seed).ok, true);
  const filename = body(seed).data.filename;
  const scope = path.join(f.root, 'owners', dataOwnerStorageKey(f.ownerId), 'maker-memory');
  const snapshot = () => fs.readdirSync(scope, { recursive: true, withFileTypes: true })
    .map(entry => path.join(entry.parentPath, entry.name)).sort()
    .map(file => [file, fs.statSync(file).isDirectory() ? null : fs.readFileSync(file)]);
  const before = snapshot();
  const cases = [
    ['memory_list', {}],
    ['memory_read', { filename }],
    ['memory_search', { query: 'release' }],
    ['memory_review', {}],
    ['memory_write', { ...NOTE, name: 'second-note' }],
    ['memory_consolidate', { sources: ['project_second-note.md'], target: { ...NOTE, name: 'merged-note' } }],
    ['memory_delete', { filename }],
  ];
  await fixture.occupy(message);
  for (const [tool, args] of cases) {
    const result = await call(tool, args);
    assert.equal(result.isError, true, tool);
    assert.deepEqual(body(result), { ok: false, code: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] ' + message }, tool);
  }
  await fixture.failRelease();
  assert.deepEqual(body(await call('memory_write', NOTE)), { ok: false, ...releaseFailure() });
  const cold = await f.connect(path.join(f.root, 'cold-task'));
  assert.equal(body(await cold('memory_list')).code, 'PRECONDITION_FAILED');
  assert.equal(body(await call.listTools()).ok, true);
  assert.equal(body(await call('session_search', { query: 'release' })).ok, true);
  assert.deepEqual(snapshot(), before);
  await fixture.recover();
  for (const [tool, args] of cases) {
    const result = await call(tool, args);
    assert.equal(body(result).ok, true, JSON.stringify({ tool, result }));
  }
});

test('profile hold fences engine store initialization and Pi digest writes', async t => {
  let held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: The desktop window is using this profile.';
  const f = await hostMemoryFixture(t, 'memory-engine-hold-owner', undefined, { profileHoldReason: () => held });
  const workdir = path.join(f.root, 'engine-task');
  const note = { ...NOTE, type: 'digest' };
  await assert.rejects(f.manager.getStore(workdir), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(f.manager.write(workdir, note), { code: 'PRECONDITION_FAILED' });
  assert.equal(fs.existsSync(path.join(f.root, 'owners', dataOwnerStorageKey(f.ownerId), 'maker-memory')), false);
  held = null;
  const written = await f.manager.write(workdir, note);
  assert.equal((await (await f.manager.getStore(workdir)).read(written.filename)).body, NOTE.body);
});

test('memory_review respects the auxiliary chain, holds and the request owner', async t => {
  let held = null, defaultDisabled = false;
  let onRequest = () => {};
  const requests = [];
  t.mock.method(hostOutbound, 'outboundUndiciFetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    onRequest();
    return Response.json({ choices: [{ message: { content: 'Keep both notes' } }],
      usage: { prompt_tokens: 9, completion_tokens: 4 } });
  });
  const endpoint = 'https://memory-unit.test';
  const f = await hostMemoryFixture(t, 'memory-review-owner', userDataDir => {
    getModelAccessCredentialsStore().setServerCredentials(endpoint);
    return createHostAutoReview({
      userDataDir,
      getMaker: () => ({ listAvailableAgents: () => [] }),
      gateway: { credential: 'fixture-key', endpoint },
      providerConfig: { publicViews: async () => defaultDisabled
        ? [{ id: 'xd', connected: true, suspended: true, agents: ['claude-code'], models: {} }] : [] },
      logger: { debug() {}, info() {}, warn() {} },
    }).memoryReview(() => held);
  });
  const workdir = path.join(f.root, 'project');
  fs.mkdirSync(workdir);
  const call = await f.connect(workdir);
  const written = await call('memory_write', NOTE);
  assert.notEqual(written.isError, true, JSON.stringify(written));
  const settings = ownerScopedUserDataPath('auxiliary-model-settings.json');
  const chain = models => fs.writeFileSync(settings, JSON.stringify({ models }));
  const selected = 'litellm-deepseek-v4-flash';
  const model = 'deepseek/deepseek-v4-flash';
  const review = () => call('memory_review');
  const refuse = async pattern => {
    requests.length = 0;
    const result = await review();
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, pattern);
    assert.deepEqual(requests, []);
  };
  chain([selected]);
  await t.test('dispatches the selected auxiliary model', async () => {
    const result = await review();
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.deepEqual(requests.map(request => request.model), [model]);
  });
  await t.test('skips a disabled auxiliary candidate with zero requests', async () => {
    setModelsDisabled('xd', [model], true);
    try { await refuse(/auxiliary model chain produced no text/); }
    finally { setModelsDisabled('xd', [model], false); }
  });
  await t.test('rejects an unavailable auxiliary chain without falling back', async () => {
    chain(['codex-gpt-5.4-mini']);
    try { await refuse(/auxiliary model chain produced no text/); }
    finally { chain([selected]); }
  });
  await t.test('returns the Host hold refusal with zero requests', async () => {
    held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: The desktop window is using this profile.';
    try { await refuse(/"code":"PRECONDITION_FAILED".*desktop window/); }
    finally { held = null; }
  });
  await t.test('records the usage once in the database captured before dispatch', async () => {
    const incoming = [];
    const incomingDb = { drizzle: { insert() { incoming.push(true); throw new Error('wrong account'); } } };
    f.db.exec('DELETE FROM auxiliary_usage_receipts');
    onRequest = () => setCurrentDbClient(incomingDb, 'next-memory-owner');
    try { await review(); }
    finally { setCurrentDbClient(f.database, f.ownerId); onRequest = () => {}; }
    assert.deepEqual(f.db.prepare('SELECT source, model, input_tokens, output_tokens FROM auxiliary_usage_receipts').all(),
      [{ source: 'memory-review', model, input_tokens: 9, output_tokens: 4 }]);
    assert.deepEqual(incoming, []);
  });
  await t.test('rejects a disabled default source with zero requests', async () => {
    defaultDisabled = true;
    try { await refuse(/one-shot route for 'claude-code' is disabled/); }
    finally { defaultDisabled = false; }
    const result = await review();
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.deepEqual(requests.map(request => request.model), [model]);
  });
  assert.deepEqual(f.oneShots, []);
});

test('a memory written from a teammate project lands in the project folder, as on the desktop', async t => {
  const ownerId = 'memory-project-owner';
  const f = await hostMemoryFixture(t, ownerId);
  const workspace = path.join(f.root, 'owners', dataOwnerStorageKey(ownerId), 'bots', 'helper', 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const call = await f.connect(workspace);
  const written = await call('memory_write', NOTE);
  assert.notEqual(written.isError, true, JSON.stringify(written));
  assert.deepEqual(fs.readdirSync(path.join(workspace, '.cindy', 'memory')).filter(name => name.endsWith('.md') && name.includes('release-notes')).length, 1);
});

test('session_search on the Host finds task history, with the desktop checks on the caller', async t => {
  const f = await hostMemoryFixture(t, 'memory-search-owner');
  f.db.exec(`INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES ('task-earlier','desktop','active',1,1);
    INSERT INTO messages(id,client_id,session_id,role,content,created_at)
      VALUES ('m-earlier','c-earlier','task-earlier','user','"where is the release checklist"',1);`);
  const workdir = path.join(f.root, 'project');
  fs.mkdirSync(workdir);

  const search = await (await f.connect(workdir))('session_search', { query: 'checklist' });
  assert.notEqual(search.isError, true, JSON.stringify(search));
  const { hits } = JSON.parse(search.content[0].text).data;
  assert.deepEqual(hits.map(hit => [hit.sessionId, hit.messageId, hit.sessionUrl]),
    [['task-earlier', 'm-earlier', 'cindy://session/task-earlier?device=host-device']]);
  assert.deepEqual(f.helperDecisions, ['task-memory']);

  const stranger = await (await f.connect(workdir, 'task-elsewhere'))('session_search', { query: 'checklist' });
  assert.equal(stranger.isError, true);
  assert.match(stranger.content[0].text, /unavailable for this task/);
});

test('recall_current_session searches retained original messages beyond the compact summary', async t => {
  const f = await hostMemoryFixture(t, 'memory-recall-owner');
  const workdir = path.join(f.root, 'project');
  fs.mkdirSync(workdir);
  f.db.exec(`UPDATE sessions SET cleared_at = 10 WHERE id = 'task-memory';
    INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES ('other-task','desktop','active',1,1);
    INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES
      ('other','other','other-task','user','"checklist outside-secret"',20,NULL),
      ('cleared','cleared','task-memory','user','"checklist cleared-secret"',9,NULL),
      ('rewound','rewound','task-memory','user','"checklist rewind-secret"',20,21),
      ('old','old','task-memory','user','"checklist <keep> & spaces"',20,NULL),
      ('blocks','blocks','task-memory','user','[{"type":"text","text":"structured <text>"},{"type":"image","data":"attachmentbytes"}]',20,NULL);`);
  const call = await f.connect(workdir);
  const body = result => JSON.parse(result.content[0].text);
  const summary = 'We discussed a checklist.';
  const recalled = await call('recall_current_session', { query: summary.match(/checklist/)[0] });
  const excerpt = 'checklist <keep> & spaces';
  assert.equal(summary.includes(excerpt), false);
  assert.deepEqual(body(recalled).data.hits, [{
    sessionId: 'task-memory',
    sessionUrl: 'cindy://session/task-memory?device=host-device',
    messageId: 'old', role: 'user', ts: 20, excerpt,
  }]);
  assert.equal((await call('recall_current_session', { query: 'checklist', sessionId: 'other-task' })).isError, true);
  assert.deepEqual(body(await call('recall_current_session', { query: 'unmatched' })).data.hits, []);
  assert.equal(body(await call('recall_current_session', { query: 'structured' })).data.hits[0].excerpt, 'structured <text>');
  assert.deepEqual(body(await call('recall_current_session', { query: 'attachmentbytes' })).data.hits, []);

  const insert = f.db.prepare(`INSERT INTO messages(id,client_id,session_id,role,content,created_at)
    VALUES (?,?,'task-memory','assistant',?,30)`);
  for (let i = 0; i < 6; i += 1) {
    insert.run(`more-${i}`, `more-${i}`, JSON.stringify('x'.repeat(500) + ' boundary ' + 'y'.repeat(500)));
  }
  const bounded = body(await call('recall_current_session', { query: 'boundary', limit: 5 })).data.hits;
  assert.equal(bounded.length, 5);
  assert.ok(bounded.every(hit => hit.excerpt.includes('boundary') && [...hit.excerpt].length <= 80));
  assert.equal((await call('recall_current_session', { query: 'boundary', limit: 6 })).isError, true);

  const extra = f.db.prepare(`INSERT INTO messages(id,client_id,session_id,role,content,created_at)
    VALUES (?,?,'task-memory','user',?,40)`);
  extra.run('object', 'object', JSON.stringify({ text: 'checklist object-instruction', images: ['secret.png'] }));
  extra.run('blocks-two', 'blocks-two', JSON.stringify([
    { type: 'text', text: 'alpha beta' }, { type: 'text', text: 'gamma delta' },
  ]));
  extra.run('late', 'late', JSON.stringify('x'.repeat(20_000) + ' latekeyword'));
  for (let i = 0; i < 4; i += 1) {
    extra.run(`meta-${i}`, `meta-${i}`, JSON.stringify([{ type: 'image', data: 'rareword.png' }]));
  }
  extra.run('visible-rare', 'visible-rare', JSON.stringify('rareword ' + 'z'.repeat(600)));
  const objectHits = body(await call('recall_current_session', { query: 'object-instruction' })).data.hits;
  assert.equal(objectHits.length, 1);
  assert.equal(objectHits[0].messageId, 'object');
  assert.equal(objectHits[0].excerpt, 'checklist object-instruction');
  const blockHits = body(await call('recall_current_session', { query: 'beta gamma' })).data.hits;
  assert.equal(blockHits.length, 1);
  assert.equal(blockHits[0].messageId, 'blocks-two');
  const lateHits = body(await call('recall_current_session', { query: 'latekeyword' })).data.hits;
  assert.equal(lateHits.length, 1);
  assert.equal(lateHits[0].messageId, 'late');
  assert.ok(lateHits[0].excerpt.includes('latekeyword') && [...lateHits[0].excerpt].length <= 80);
  const rareHits = body(await call('recall_current_session', { query: 'rareword' })).data.hits;
  assert.equal(rareHits.length, 1);
  assert.equal(rareHits[0].messageId, 'visible-rare');

  const extra2 = f.db.prepare(`INSERT INTO messages(id,client_id,session_id,role,content,agent_meta,created_at)
    VALUES (?,?,'task-memory','user',?,?,50)`);
  extra2.run('internal', 'internal', JSON.stringify('checklist internal-child'), '{"parentUuid":"toolu_child"}');
  extra2.run('scalar', 'scalar', '42', null);
  extra2.run('punct', 'punct', JSON.stringify('x'.repeat(48) + '边，界'), null);
  extra2.run('many', 'many', JSON.stringify('a '.repeat(150_000)), null);
  const scalarHits = body(await call('recall_current_session', { query: '42' })).data.hits;
  assert.equal(scalarHits.length, 1);
  assert.equal(scalarHits[0].messageId, 'scalar');
  assert.equal(scalarHits[0].excerpt, '42');
  const punctHits = body(await call('recall_current_session', { query: '边界' })).data.hits;
  assert.equal(punctHits.length, 1);
  assert.equal(punctHits[0].messageId, 'punct');
  assert.ok(punctHits[0].excerpt.includes('边，界'));
  const manyHits = body(await call('recall_current_session', { query: 'a' })).data.hits;
  assert.ok(manyHits.length >= 1);
  assert.ok(manyHits.every(hit => [...hit.excerpt].length <= 80));
  const checklistHits = body(await call('recall_current_session', { query: 'internal-child' })).data.hits;
  assert.deepEqual(checklistHits, []);

  const extra3 = f.db.prepare(`INSERT INTO messages(id,client_id,session_id,role,content,agent_meta,created_at)
    VALUES (?,?,'task-memory','user',?,?,60)`);
  extra3.run('meta-normal', 'meta-normal', JSON.stringify('metadata checklist'), '{"uuid":"u-1","model":"claude"}');
  extra3.run('stem', 'stem', JSON.stringify('We are running checks'), null);
  extra3.run('accent', 'accent', JSON.stringify('café review'), null);
  const metaHits = body(await call('recall_current_session', { query: 'metadata' })).data.hits;
  assert.equal(metaHits.length, 1);
  assert.equal(metaHits[0].messageId, 'meta-normal');
  const stemHits = body(await call('recall_current_session', { query: 'run' })).data.hits;
  assert.equal(stemHits.length, 1);
  assert.equal(stemHits[0].messageId, 'stem');
  assert.ok(stemHits[0].excerpt.includes('running'));
  const accentHits = body(await call('recall_current_session', { query: 'cafe' })).data.hits;
  assert.equal(accentHits.length, 1);
  assert.equal(accentHits[0].messageId, 'accent');
  assert.ok(accentHits[0].excerpt.includes('café'));

  const extra4 = f.db.prepare(`INSERT INTO messages(id,client_id,session_id,role,content,agent_meta,created_at)
    VALUES (?,?,'task-memory','user',?,?,70)`);
  extra4.run('synthetic', 'synthetic', JSON.stringify('[UI_ACTION_TRIGGER] previous recovery'), '{"autoResume":1}');
  extra4.run('parallel-one', 'parallel-one', JSON.stringify('parallelone visible'), null);
  extra4.run('parallel-two', 'parallel-two', JSON.stringify('paralleltwo visible'), null);
  extra4.run('anchor', 'anchor', JSON.stringify('running ' + 'x'.repeat(100) + ' brunch brunch'), null);
  assert.deepEqual(body(await call('recall_current_session', { query: 'previous' })).data.hits, []);
  const [p1, p2] = await Promise.all([
    call('recall_current_session', { query: 'parallelone' }),
    call('recall_current_session', { query: 'paralleltwo' }),
  ]);
  assert.equal(body(p1).data.hits[0].messageId, 'parallel-one');
  assert.equal(body(p2).data.hits[0].messageId, 'parallel-two');
  const anchorHit = body(await call('recall_current_session', { query: 'run', limit: 5 })).data.hits
    .find(hit => hit.messageId === 'anchor');
  assert.ok(anchorHit);
  assert.ok(anchorHit.excerpt.includes('running'));
  assert.equal(anchorHit.excerpt.includes('brunch'), false);

  const extra5 = f.db.prepare(`INSERT INTO messages(id,client_id,session_id,role,content,agent_meta,created_at)
    VALUES (?,?,'task-memory','assistant',?,?,80)`);
  extra5.run('literal', 'literal', JSON.stringify({ name: 'Ada' }), null);
  extra5.run('verdict', 'verdict', JSON.stringify('Done.\n{"goal_status":"complete","reason":"checkpointmetadata"}'), null);
  extra5.run('private', 'private', JSON.stringify('hiddenprose bot-lane'), '{"botPrivateReply":true}');
  const literalHits = body(await call('recall_current_session', { query: 'Ada' })).data.hits;
  assert.equal(literalHits.length, 1);
  assert.equal(literalHits[0].messageId, 'literal');
  assert.ok(literalHits[0].excerpt.includes('Ada'));
  assert.deepEqual(body(await call('recall_current_session', { query: 'checkpointmetadata' })).data.hits, []);
  const doneHits = body(await call('recall_current_session', { query: 'Done' })).data.hits;
  assert.equal(doneHits.length, 1);
  assert.equal(doneHits[0].messageId, 'verdict');
  assert.equal(doneHits[0].excerpt.includes('checkpointmetadata'), false);
  assert.deepEqual(body(await call('recall_current_session', { query: 'hiddenprose' })).data.hits, []);
});

test('a memory call from a task outside the current account is refused, as on the desktop', async t => {
  const f = await hostMemoryFixture(t, 'memory-access-owner');
  const workdir = path.join(f.root, 'project');
  fs.mkdirSync(workdir);
  const refused = { isError: true, content: [{ type: 'text', text: JSON.stringify({
    ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE', message: 'Account data is unavailable for this task.' }) }] };

  const previousAccountTask = await f.connect(workdir, 'task-previous-account');
  assert.deepEqual(await previousAccountTask('memory_write', NOTE), refused);
  assert.deepEqual(await previousAccountTask('memory_search', { query: 'release' }), refused);

  const task = await f.connect(workdir);
  clearCurrentDbClient();
  assert.deepEqual(await task('memory_write', NOTE), refused);

  const stored = fs.readdirSync(f.root, { recursive: true }).filter(name => String(name).includes('release-notes'));
  assert.deepEqual(stored, []);
});

test('session_search refuses its result when the account changes during the call', async t => {
  const f = await hostMemoryFixture(t, 'memory-midcall-owner');
  f.db.exec(`INSERT INTO messages(id,client_id,session_id,role,content,created_at)
    VALUES ('m-own','c-own','task-memory','user','"where is the release checklist"',1);`);
  const workdir = path.join(f.root, 'project');
  fs.mkdirSync(workdir);
  const search = await f.connect(workdir);
  const next = createDbClientForHandle({ db: f.db, drizzle: f.drizzle });
  f.hooks.duringHistoryDecision = () => setCurrentDbClient(next, f.ownerId);
  const result = await search('session_search', { query: 'checklist' });
  assert.deepEqual(f.helperDecisions, ['task-memory']);
  assert.deepEqual(result, { isError: true, content: [{ type: 'text', text: JSON.stringify({
    ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE', message: 'Account data is unavailable for this task.' }) }] });
});
