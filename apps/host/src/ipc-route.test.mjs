import { releaseFailure } from './agent/profile-hold.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { capturePlanCard, createPlanCommandGate, planChannels } from '../../desktop/src/main/maker-ipc/botGroupPlanCommandCore.ts';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import {
  HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_ENTRIES, HOST_IPC_FAMILIES, checkHostIpcValue, findHostIpcEntry, hostIpcFingerprint, hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import { HOST_IPC_NATIVE_INTERNAL_ENTRIES } from '@cindy/maker-shared/host-ipc-native-internal';

import { createHostServer } from './server.mjs';
import { createHostIpcRoute } from './ipc-route.mjs';
import { createSkillhubHostIpcRoute } from './skills/skillhub-ipc-route.ts';
import {
  HOST_IPC_RESULT_FIELDS, createHostIpcBindings, createHostIpcFamilyBindings, hostIpcResultFields, mergeHostIpcBindings,
} from './ipc-bindings/index.ts';
import { HOST_FAMILY_ASSEMBLY, assembleHostFamilies } from './assembly/manifest.ts';
import { testAssemblyContext } from './test-support/assembly-context.mjs';
import { createHostIpcProxy } from '../../desktop/src/main/host-ipc-proxy.ts';
import { createWebAuth } from './web-auth.mjs';
import { projectHostAuthState } from './auth-state.ts';
import { getActiveAppSession, getActiveDataOwnerPushStamp } from '../../desktop/src/main/appSessionState.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { setCurrentDbClient, clearCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { messages, sessions } from '../../desktop/src/main/localDb/schema.ts';
import { listSideChats } from '../../desktop/src/main/maker-orchestration/side-chat-list.ts';
import { lifoCleanup } from './test-support/cleanup.mjs';
import { createFakeMaker } from './test-support/input-queue-maker.mjs';
import { createInputQueue } from './agent/input-queue.mjs';
import { createHostAutoTitle } from './agent/auto-title.ts';
import { createHostHarnessBinaries } from './agent/harness-binary.ts';
import { createHostHarnessVersionReader } from './agent/harness-version.ts';
import { AGENT_BINARY_LAYOUT } from '../../desktop/src/main/agent-binaries/binaryStatus.ts';
import { holdError } from './agent/profile-hold.ts';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import { createHostProvisionalSessionCommit } from './agent/provisional-session-commit.ts';
import { writeGitSafetyMode } from '../../desktop/src/main/maker-host/git-safety-settings-store.ts';
import { gitExec } from '../../desktop/src/main/worktree/gitExec.ts';
import { configureProvisionalSessions, markProvisionalSession, isProvisionalSession, resetProvisionalSessionsForTest } from '../../desktop/src/main/localDb/provisionalSessions.ts';
import { withSendToSessionLock } from '../../desktop/src/main/maker-ipc/sendToSessionLock.ts';

const TEST_TIMEOUT_MS = 120_000;

const TOKEN = 'ipc-test-token';
const CHANNEL = 'maker:side-chat:list:v1';
const ENTRY = findHostIpcEntry(CHANNEL);
const OWNER = { dataOwnerId: 'owner-1', ownerGeneration: 3 };
const BACKGROUND = 'maker:session-background-tasks:list';
const OTHERS = HOST_IPC_ENTRIES.map(entry => entry.channel).filter(channel => channel !== CHANNEL);

async function serve(t, deps) {
  const server = createHostServer({ token: TOKEN, instanceId: 'host-a', probe: () => ({}), isOwnerReady: () => true, ...deps });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  return (path, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = httpRequest(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const pinned = (extra = {}) => ({ authorization: `Bearer ${TOKEN}`, 'x-cindy-host-instance': 'host-a',
  'x-cindy-ipc-contract': hostIpcFingerprint(ENTRY), ...extra });

test('About reads the selected Host engine over HTTP during hold and drops replies across owners', {
  skip: process.platform === 'win32' ? 'Fixture uses POSIX executable scripts' : false,
  timeout: 20_000,
}, async context => {
  const t = lifoCleanup(context);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-engine-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const inheritedCodexHome = path.join(root, 'original-codex-home');
  const savedCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = inheritedCodexHome;
  t.after(() => {
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedCodexHome;
  });
  const putBinary = (kind, version) => {
    const layout = AGENT_BINARY_LAYOUT[kind];
    const dir = path.join(profile, layout.installSubdir, version);
    const binary = path.join(dir, layout.binaryName);
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(path.join(dir, '.verified'), '');
    fs.writeFileSync(binary, `#!/bin/sh\n[ "$1" = --version ] || exit 3\n[ -d "$CODEX_HOME" ] || exit 4\nprintf fixture > "$CODEX_HOME/probe"\nprintf '%s\\n' '${version}'\n`, { mode: 0o700 });
    return binary;
  };
  const selected = putBinary('codex', '1.0.0');
  const pi = putBinary('pi', '3.0.0');
  const binaries = createHostHarnessBinaries({ userDataDir: () => profile, harnessRoot: () => root, onUnavailable: assert.fail });
  let ready = false;
  let owner = OWNER;
  const manifestRequests = [];
  const concurrentChecks = Promise.withResolvers();
  const inflight = Promise.withResolvers();
  const release = Promise.withResolvers();
  let onManifestRequest = () => concurrentChecks.promise;
  const channels = path.join(profile, 'update-channel-settings.json');
  fs.writeFileSync(channels, '{"enableBeta":true}');
  const manifestServer = createHttpServer(async (req, res) => {
    manifestRequests.push(req.url);
    await onManifestRequest();
    const asset = { version: '2.0.0', file: 'fixture.tar.gz', size: 1, sha256: 'a'.repeat(64) };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ app: { version: '1.0.0' }, codexPackage: asset, pi: { ...asset, version: '3.1.0' } }));
  });
  await new Promise(resolve => manifestServer.listen(0, '127.0.0.1', resolve));
  t.after(() => { concurrentChecks.resolve(); release.resolve(); manifestServer.close(); manifestServer.closeAllConnections(); });
  const readHarnessVersion = createHostHarnessVersionReader({
    binaries, isRuntimeReady: () => ready, profileDir: profile,
    manifestBaseUrl: () => 'http://127.0.0.1:' + manifestServer.address().port,
  });
  let onlineReads = 0;
  const entry = findHostIpcEntry('maker:agent:binary-version');
  const route = createHostIpcRoute({ instanceId: 'host-a', entries: [entry],
    bindings: createHostIpcFamilyBindings({ ...STUB_BINDINGS_DEPS, readHarnessVersion(kind, checkLatest, signal) {
      const read = readHarnessVersion(kind, checkLatest, signal);
      if (checkLatest && ++onlineReads === 2) concurrentChecks.resolve();
      return read;
    } })['maker-binary-version'],
    readOwnerStamp: () => owner,
    assertWritable: () => { throw holdError({ kind: 'desktop-active', pid: 42 }); },
  });
  const server = createHostServer({ token: TOKEN, instanceId: 'host-a', probe: () => ({}), isOwnerReady: () => true, ipcRoute: route });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  let ipcReply;
  const proxy = createHostIpcProxy({
    token: TOKEN, baseUrl: 'http://127.0.0.1:' + server.address().port, instanceId: 'host-a',
    readOwner: () => ({ ...OWNER, canEnterApp: true }), applyAuthState() {},
    async fetch(url, init) {
      const response = await fetch(url, init);
      if (String(url).endsWith(hostIpcPath(entry.channel))) {
        ipcReply = { status: response.status, body: await response.clone().json() };
      }
      return response;
    },
  });
  const read = (...args) => proxy.invoke(entry, args);
  assert.equal((await read('codex')).error, 'binary_not_ready');
  assert.equal((await binaries.resolve()).codex, true);
  assert.equal(binaries.launchPath('codex'), selected);
  ready = true;
  putBinary('codex', '9.0.0');
  const fingerprint = () => fs.readdirSync(profile, { recursive: true, withFileTypes: true })
    .map(entry => {
      const file = path.join(entry.parentPath, entry.name);
      return [path.relative(profile, file), entry.isDirectory() ? null : createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
    }).sort();
  const before = fingerprint();
  assert.deepEqual(await read('codex'), {
    kind: 'codex', binaryPath: selected, version: '1.0.0',
    latestVersion: null, updateAvailable: false, latestCheckFailed: false,
  });
  assert.deepEqual(manifestRequests, []);
  const [codexResult, piResult] = await Promise.all([
    read('codex', { checkLatest: true }), read('pi', { checkLatest: true }),
  ]);
  assert.deepEqual(codexResult, {
    kind: 'codex', binaryPath: selected, version: '1.0.0',
    latestVersion: '2.0.0', updateAvailable: true, latestCheckFailed: false,
  });
  assert.equal(piResult.binaryPath, pi);
  assert.equal(piResult.version, '3.0.0');
  assert.equal(piResult.latestVersion, '3.1.0');
  assert.deepEqual(manifestRequests, [`/manifest-${process.platform}-${process.arch}-beta.json`]);
  assert.deepEqual(fingerprint(), before);
  assert.equal(fs.existsSync(inheritedCodexHome), false);

  onManifestRequest = () => { inflight.resolve(); return release.promise; };
  const staleChannel = read('codex', { checkLatest: true });
  await inflight.promise;
  fs.writeFileSync(channels, '{"enableBeta":false}');
  release.resolve();
  assert.equal((await staleChannel).latestCheckFailed, true);

  onManifestRequest = async () => {
    owner = { dataOwnerId: 'owner-2', ownerGeneration: OWNER.ownerGeneration + 1 };
  };
  await assert.rejects(read('codex', { checkLatest: true }), /OWNER_CHANGED/);
  assert.equal(ipcReply.status, 409);
  assert.equal(ipcReply.body.error.code, 'owner_scope_changed');
});

test('admission runs in order and the handler only runs for an admitted call', { timeout: TEST_TIMEOUT_MS }, async t => {
  const documents = [];
  let owner = OWNER;
  const route = createHostIpcRoute({ instanceId: 'host-a', readOwnerStamp: () => owner, unsupported: OTHERS,
    bindings: { [CHANNEL]: async ([id], ctx) => { documents.push({ document: ctx.callerDocument, native: ctx.nativeHostInstance }); return [{ id: `${id}-child` }]; } } });
  const webAuth = createWebAuth();
  const cookie = `cindy_host_web=${webAuth.exchange(webAuth.pair())}`;
  const request = await serve(t, { ipcRoute: route, webAuth });
  const call = (headers, body = { args: ['parent'], owner: OWNER }, channel = CHANNEL) =>
    request(hostIpcPath(channel), { headers, body });
  const code = response => response.body.error?.code ?? response.body.error;

  const rejected = [
    ['no credential', call({ 'x-cindy-host-instance': 'host-a' }), 401, 'unauthorized'],
    ['web caller, registered', call({ cookie, [HOST_IPC_CALLER_DOCUMENT_HEADER]: 'doc' }), 403, 'audience_denied'],
    ['web caller, unknown', call({ cookie }, undefined, 'maker:nope'), 403, 'audience_denied'],
    ['missing instance pin', call({ authorization: `Bearer ${TOKEN}` }), 428, 'host_instance_required'],
    ['stale instance', call(pinned({ 'x-cindy-host-instance': 'host-old' })), 409, 'host_instance_changed'],
    ['unknown channel', call(pinned(), undefined, 'maker:nope'), 404, 'channel_unknown'],
    ['stale contract', call(pinned({ 'x-cindy-ipc-contract': 'old' })), 409, 'contract_mismatch'],
    ['other account', call(pinned(), { args: ['parent'], owner: { ...OWNER, dataOwnerId: 'owner-2' } }), 409, 'owner_scope_changed'],
    ['older generation', call(pinned(), { args: ['parent'], owner: { ...OWNER, ownerGeneration: 2 } }), 409, 'owner_scope_changed'],
    ['no owner stamp', call(pinned(), { args: ['parent'] }), 400, 'INVALID_PARAMS'],
    ['blank id', call(pinned(), { args: ['  '], owner: OWNER }), 400, 'INVALID_PARAMS'],
    ['browser origin with bearer', call(pinned({ host: 'localhost', origin: 'http://localhost', [HOST_IPC_CALLER_DOCUMENT_HEADER]: 'doc' })), 403, 'audience_denied'],
    ['repeat identity', call(pinned({ [HOST_IPC_CALLER_DOCUMENT_HEADER]: ['one', 'two'] })), 400, 'INVALID_PARAMS'],
    ['oversized identity', call(pinned({ [HOST_IPC_CALLER_DOCUMENT_HEADER]: 'x'.repeat(65) })), 400, 'INVALID_PARAMS'],
    ['extra argument', call(pinned(), { args: ['parent', 'x'], owner: OWNER }), 400, 'INVALID_PARAMS'],
  ];
  for (const [label, pending, status, expected] of rejected) {
    const response = await pending;
    assert.equal(response.status, status, label);
    assert.equal(code(response), expected, label);
  }
  assert.deepEqual(documents, [], 'no rejected call reached the handler');

  const ok = await call(pinned());
  assert.deepEqual([ok.status, ok.body], [200, { ok: true, result: [{ id: 'parent-child' }] }]);
  assert.equal((await call(pinned({ [HOST_IPC_CALLER_DOCUMENT_HEADER]: 'doc_a-19', 'x-cindy-native-host-instance': 'host-a' }))).status, 200);
  assert.deepEqual(documents, [{ document: undefined, native: undefined }, { document: 'doc_a-19', native: undefined }]);

  const paused = await serve(t, { ipcRoute: route, isOwnerReady: () => false });
  assert.deepEqual((await paused(hostIpcPath(CHANNEL), { headers: pinned(), body: { args: ['p'], owner: OWNER } })).body,
    { error: 'owner_runtime_unavailable' });
});

test('a read that straddles an account switch is dropped, and typed errors keep their code', { timeout: TEST_TIMEOUT_MS }, async t => {
  let owner = OWNER;
  const route = createHostIpcRoute({ instanceId: 'host-a', readOwnerStamp: () => owner, unsupported: OTHERS,
    bindings: { [CHANNEL]: async ([id]) => {
      if (id === 'switch') { owner = { dataOwnerId: 'owner-2', ownerGeneration: 4 }; return [{ id: 'leaked' }]; }
      if (id === 'switch-fail') { owner = { dataOwnerId: 'owner-2', ownerGeneration: 4 }; throw new Error('late failure'); }
      if (id === 'typed') throw Object.assign(new Error('[NOT_FOUND] Source task is unavailable'), { code: 'NOT_FOUND' });
      throw new Error('/private/path/db.sqlite is locked');
    } } });
  const request = await serve(t, { ipcRoute: route });
  const call = id => request(hostIpcPath(CHANNEL), { headers: pinned(), body: { args: [id], owner: OWNER } });

  const straddled = await call('switch');
  assert.equal(straddled.status, 409);
  assert.deepEqual(straddled.body, { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } });
  owner = OWNER;
  const failedSwitch = await call('switch-fail');
  assert.equal(failedSwitch.status, 409);
  assert.deepEqual(failedSwitch.body, { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } });
  owner = OWNER;
  assert.deepEqual((await call('typed')).body, { ok: false, error: { code: 'NOT_FOUND', message: 'Source task is unavailable' } });
  assert.deepEqual((await call('untyped')).body, { ok: false, error: { code: 'INTERNAL', message: 'Host handler failed' } });
});

test('model-change refusals answer 409 with their code, and a typed code outside the table stays 500', { timeout: TEST_TIMEOUT_MS }, async t => {
  const codes = ['CREDENTIAL_SWITCH_BUSY', 'MODEL_CONTEXT_USAGE_UNKNOWN', 'MODEL_SELECTION_UNAVAILABLE',
    'MODEL_CONTEXT_LIMIT_SMALLER_WINDOW', 'MODEL_CONTEXT_LIMIT_HIGH_USAGE',
    'MODEL_SWITCH_TASK_RUNNING', 'MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN', 'MODEL_WINDOW_PREPARATION_IN_PROGRESS',
    'MODEL_WINDOW_PROTECTION_UNAVAILABLE', 'MODEL_WINDOW_REMOTE_REBUILD_UNSUPPORTED', 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'];
  const route = createHostIpcRoute({ instanceId: 'host-a', readOwnerStamp: () => OWNER, unsupported: OTHERS,
    bindings: { [CHANNEL]: async ([code]) => { throw Object.assign(new Error(`[${code}] refused for ${code}`), { code, reason: 'HOST_PROFILE_RELEASE_FAILED' }); } } });
  const request = await serve(t, { ipcRoute: route });
  for (const code of codes) {
    const answer = await request(hostIpcPath(CHANNEL), { headers: pinned(), body: { args: [code], owner: OWNER } });
    assert.equal(answer.status, 409, code);
    assert.deepEqual(answer.body, { ok: false, error: { code, message: `refused for ${code}` } });
  }
  const release = await request(hostIpcPath(CHANNEL), { headers: pinned(), body: { args: ['PRECONDITION_FAILED'], owner: OWNER } });
  assert.equal(release.status, 409);
  assert.deepEqual(release.body, { ok: false, error: releaseFailure() });
  const outside = await request(hostIpcPath(CHANNEL), { headers: pinned(), body: { args: ['NOT_IN_TABLE'], owner: OWNER } });
  assert.equal(outside.status, 500);
  assert.deepEqual(outside.body, { ok: false, error: { code: 'NOT_IN_TABLE', message: 'refused for NOT_IN_TABLE' } });
});

test('manifest needs the bearer and the pin, lists bound entries, and an old Host answers 404', { timeout: TEST_TIMEOUT_MS }, async t => {
  const route = createHostIpcRoute({ instanceId: 'host-a', readOwnerStamp: () => OWNER, unsupported: OTHERS,
    bindings: { [CHANNEL]: () => [] } });
  const request = await serve(t, { ipcRoute: route });
  assert.equal((await request('/control/ipc-manifest', { headers: { 'x-cindy-host-instance': 'host-a' } })).status, 401);
  assert.equal((await request('/control/ipc-manifest', { headers: { authorization: `Bearer ${TOKEN}` } })).status, 428);
  assert.equal((await request('/control/ipc-manifest', { headers: pinned({ 'x-cindy-host-instance': 'host-old' }) })).status, 409);
  const manifest = await request('/control/ipc-manifest', { headers: pinned() });
  assert.deepEqual(manifest.body, { protocol: 1, instanceId: 'host-a',
    entries: [{ channel: CHANNEL, fingerprint: hostIpcFingerprint(ENTRY) }] });

  const old = await serve(t, {});
  assert.deepEqual((await old('/control/ipc-manifest', { headers: pinned() })).body, { error: 'not_found' });
  assert.deepEqual((await old(hostIpcPath(CHANNEL), { headers: pinned(), body: { args: ['p'], owner: OWNER } })).body,
    { error: 'not_found' });
});

test('every registered entry is bound or explicitly unsupported; unsupported answers instead of empty success', { timeout: TEST_TIMEOUT_MS }, async t => {
  assert.throws(() => createHostIpcRoute({ instanceId: 'h', readOwnerStamp: () => OWNER, bindings: {} }), /bound or declared unsupported/);
  assert.throws(() => createHostIpcRoute({ instanceId: 'h', readOwnerStamp: () => OWNER, unsupported: OTHERS,
    bindings: { [CHANNEL]: () => [], 'maker:nope': () => [] } }), /not a registered entry/);
  const route = createHostIpcRoute({ instanceId: 'host-a', readOwnerStamp: () => OWNER, bindings: {},
    unsupported: HOST_IPC_ENTRIES.map(entry => entry.channel) });
  assert.deepEqual(route.manifest().entries, []);
  const request = await serve(t, { ipcRoute: route });
  const response = await request(hostIpcPath(CHANNEL), { headers: pinned(), body: { args: ['p'], owner: OWNER } });
  assert.deepEqual([response.status, response.body.error.code], [501, 'channel_unsupported']);
});

test('the auth state a proxy stamps from equals the app-session stamp the route compares', { timeout: TEST_TIMEOUT_MS }, t => {
  t = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-ipc-'));
  t.after(() => { configureHostOwner({ userDataDir: profile, ownerId: null }); fs.rmSync(profile, { recursive: true, force: true }); });
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-consistency' });
  const auth = projectHostAuthState({ account: { authenticated: true, realm: 'global' },
    accountUser: { id: 'owner-consistency', name: 'Owner' }, owner: 'owner-consistency',
    generation: getActiveAppSession().generation, deviceId: null });
  assert.equal(auth.canEnterApp, true);
  assert.deepEqual({ dataOwnerId: auth.dataOwnerId, ownerGeneration: auth.ownerGeneration }, getActiveDataOwnerPushStamp());
});

test('side-chat binding returns the contract shape from a real database, unchanged by JSON', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const sqlite = new Database(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(`CREATE TABLE "${getTableName(sessions)}" (${Object.values(getTableColumns(sessions))
    .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  sqlite.exec(`INSERT INTO sessions(id,parent_session_id,source,status,created_at,updated_at,side_chat_promoted) VALUES
    ('second','parent','side-chat','archived',2,2,0), ('first','parent','side-chat','active',1,1,0),
    ('gone','parent','side-chat','deleted',3,3,0), ('fork','parent','desktop','active',4,4,0),
    ('other','elsewhere','side-chat','active',5,5,0), ('promoted','parent','side-chat','active',6,6,1)`);
  const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(client, 'isolated');
  t.after(() => clearCurrentDbClient(client));
  const result = await listSideChats('parent');
  assert.deepEqual(result, [{ id: 'first' }, { id: 'second' }]);
  assert.equal(checkHostIpcValue(ENTRY.result, result), null);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.ok(HOST_IPC_ENTRIES.includes(ENTRY));
});

test('a result outside the contract is still returned, but logged as result_mismatch naming the field only', { timeout: TEST_TIMEOUT_MS }, async t => {
  const events = [];
  const route = createHostIpcRoute({ instanceId: 'host-a', readOwnerStamp: () => OWNER, unsupported: OTHERS,
    log: event => events.push(event), bindings: { [CHANNEL]: () => [{ id: 'child', title: 'private title' }] } });
  const request = await serve(t, { ipcRoute: route });
  const response = await request(hostIpcPath(CHANNEL), { headers: pinned(), body: { args: ['parent'], owner: OWNER } });
  assert.deepEqual(response.body, { ok: true, result: [{ id: 'child', title: 'private title' }] });
  assert.deepEqual(events.map(({ ms: _ms, ...event }) => event), [{ channel: CHANNEL, caller: 'local', outcome: 'result_mismatch',
    detail: 'result[0].title is not part of the contract' }]);
});

const STUB_BINDINGS_DEPS = {
  getBuiltinApiKeyPresence: () => undefined,
  builtinApiKeyWrites: {},
  taskProjections: {},
  ownerLocations: { profileDir: os.tmpdir(), homeDir: os.tmpdir(), appDataDir: os.tmpdir(), getAccountUser: () => null },
  getBotModelChain: () => { throw new Error('bot model chain store is not available in this stub'); },
  getImProjectionPorts: async () => ({ providers: [] }),
  prepareImDefaultSettingsChange: async () => {},
  capturePushStamp: () => undefined,
  broadcastBotReadStateChanged: () => {},
  getWorktree: () => ({
    getForSession: () => null,
    listAll: () => [],
    branchSyncStatus: async () => ({ branch: '', remoteOnly: false, ahead: 0, behind: 0, dirtyFiles: 0 }),
  }),
  skillhub: {
    getMaker: () => { throw new Error('Unused SkillHub route'); },
    getManagedSkillRoots: () => [], isOwnerCurrent: () => true,
    isOwnerBoundaryPending: () => false, assertWritable: () => {}, profileHoldGeneration: () => 0,
    fetch: () => async () => { throw new Error('Unused SkillHub route'); },
  },
  getLiveSession: () => undefined,
  getContextLiveSession: () => undefined,
  getUserDataDir: () => os.tmpdir(),
  getCurrentDbPath: () => null,
  getCurrentUserId: () => null,
  resolveDbPathForUser: () => '',
  isOwnerBoundaryPending: () => false,
  isOwnerCurrent: () => true,
  assertWritable: () => {},
  profileHoldGeneration: () => 0,
  getCodexHome: () => null,
  getCodexBinaryPath: () => null,
  getSelectableCatalog: () => ({ providers: [], modelRegistry: {} }),
  resolveContextWindowBounds: () => ({
    providerId: null, defaultWindow: null, maxWindow: null, modelLimit: null,
    budget: null, budgetCustomized: false, defaultEffectiveWindow: null,
    maxEffectiveWindow: null, effectiveWindowsReported: true,
  }),
  listProviderViews: async () => [],
  listProviderIds: () => [],
  withAvailabilityPolicyMutation: async (_providerId, run) => run(),
  setRemoteProviderInvocationEnabled: async () => {},
  refreshCustomProviders: async () => {},
  hasCodexRuntime: () => false,
  assertReviewSettingsUnlocked: async () => {},
  updateSessionContextWindowBudget: async () => {},
  refreshContextSettings: async () => {},
  broadcastProviderChanged: () => {},
  broadcastModelFavoritesChanged: () => {},
  broadcastReferenceModelPricingChanged: () => {},
  getUsageService: () => null,
  getBrowserRuntime: () => null,
  getCustomMcp: () => null,
  getMcpDuplicates: () => null,
  getMcpProviders: () => [],
  broadcastMcpChanged: () => {},
  refreshMcpHarnesses: async () => {},
  getPiPackages: () => null,
  isBotToolsetAvailable: () => false,
  invalidatePiEnvironment: () => {},
  refreshCodexMcpEnvironment: async () => ({ codexMcpRefreshed: true }),
  getGhostSetupInteractionBridge: () => null,
  memoryEntries: {
    getManager: () => null,
    profileHold: () => null,
    readOwnerStamp: () => OWNER,
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => 0,
    assertWritable: () => {},
  },
};

test('Host bindings mirror the registry families, and the production table binds every entry once', { timeout: TEST_TIMEOUT_MS }, () => {
  const inline = createHostIpcFamilyBindings(STUB_BINDINGS_DEPS);
  const manifest = HOST_FAMILY_ASSEMBLY.map(entry => entry.family);
  assert.deepEqual(manifest, [...manifest].sort(), 'manifest sorted by family name');
  assert.deepEqual(manifest.filter(family => Object.hasOwn(inline, family)), [], 'no family both inline and in the manifest');
  assert.deepEqual([...Object.keys(inline), ...manifest].sort(), Object.keys(HOST_IPC_FAMILIES));
  const families = assembleHostFamilies(HOST_FAMILY_ASSEMBLY, testAssemblyContext(), { ...inline });
  assert.throws(() => assembleHostFamilies([{ family: 'x', resultFields: {}, bind: () => ({}) }], testAssemblyContext(), { x: {} }), /family x is wired twice/);
  for (const [family, bindings] of Object.entries(families)) {
    assert.deepEqual(Object.keys(bindings).sort(), HOST_IPC_FAMILIES[family].map(entry => entry.channel).sort(), family);
  }
  assert.throws(() => mergeHostIpcBindings({ a: { [CHANNEL]: () => [] }, b: { [CHANNEL]: () => [] } }), /bound twice \(again in b\)/);
  assert.doesNotThrow(() => createHostIpcRoute({ instanceId: 'h', readOwnerStamp: () => OWNER, assertWritable: () => {},
    bindings: createHostIpcBindings(STUB_BINDINGS_DEPS, testAssemblyContext()) }));
  const routeChannels = route => route({ instanceId: 'h', readOwnerStamp: () => OWNER, assertWritable: () => {},
    bindings: createHostIpcBindings(STUB_BINDINGS_DEPS, testAssemblyContext()) }).manifest().entries.map(entry => entry.channel);
  const internal = HOST_IPC_NATIVE_INTERNAL_ENTRIES.map(entry => entry.channel);
  assert.ok(internal.length > 0 && internal.every(channel => !findHostIpcEntry(channel)));
  assert.deepEqual(routeChannels(createSkillhubHostIpcRoute).filter(channel => !findHostIpcEntry(channel)).sort(), [...internal].sort());
  assert.deepEqual(routeChannels(createHostIpcRoute).filter(channel => internal.includes(channel)), []);
  const misdeclared = { family: 'native-probe', resultFields: {}, bind: () => ({}), nativeInternal: () => ({ [CHANNEL]: () => [] }) };
  assert.throws(() => createHostIpcBindings(STUB_BINDINGS_DEPS, testAssemblyContext(), [...HOST_FAMILY_ASSEMBLY, misdeclared]),
    /not a native internal entry/);
});

test('production plan writes require a live authenticated native document', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { createPlanFixture } = await import('./assembly/wave4-group-rooms.fixture.ts');
  const f = await createPlanFixture(t);
  const a = await f.window('main'), b = await f.window('secondary');
  await Promise.all([a.start(), b.start()]);
  const manifest = await a.manifest();
  assert.equal(manifest.status, 200);
  const { entries } = await manifest.json();
  for (const [action, channel] of Object.entries(planChannels)) {
    const input = { groupId: f.groupId, planId: f.planId, ...(action === 'edit' && { action: 'remove', position: 1 }) };
    const entry = findHostIpcEntry(channel);
    assert.ok(entry.nativeOnly && entry.documentScope === 'connection' && entry.access === 'write');
    assert.deepEqual(entries.find(item => item.channel === channel), { channel, fingerprint: hostIpcFingerprint(entry) });
    const before = f.calls.length;
    assert.equal((await a.post(channel, { args: [input] }, a.doc.id, '')).status, 403);
    assert.equal((await f.device(channel, a.headers, { args: [input] })).status, 403);
    assert.equal(f.calls.length, before);
    const result = await (action === 'edit' ? b : a).room(channel, input);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.result, { ok: true });
    assert.equal(f.writes.at(-1).action, action === 'edit' ? 'remove' : action);
  }
  assert.equal(f.writes.length, 5);
});

test('explicit plan fixture negotiates the HTTP manifest before sending any of the five writes', { timeout: TEST_TIMEOUT_MS }, async t => {
  const groupId = randomUUID(), planId = randomUUID();
  const entries = Object.values(planChannels).map(channel => ({
    channel, contractVersion: 1, audience: ['local'], access: 'write', sender: 'trusted-app-renderer',
    params: [{ type: 'json' }], result: { type: 'json' },
  }));
  const expected = Object.fromEntries(entries.map(entry => [entry.channel, hostIpcFingerprint(entry)]));
  const accepted = [];
  let writable = true;
  const bindings = Object.fromEntries(entries.map(entry => [entry.channel, async ([input]) => {
    accepted.push([entry.channel, input.operationId]);
    return { ok: true };
  }]));
  const senders = new Map(entries.map(entry => [entry.channel, entry]));
  const makeRoute = (selected) => createHostIpcRoute({
    entries: selected, instanceId: 'host-a', readOwnerStamp: () => OWNER,
    assertWritable: () => assert.ok(writable),
    bindings: Object.fromEntries(selected.map(entry => [entry.channel, bindings[entry.channel]])),
  });
  const call = await serve(t, { ipcRoute: makeRoute(entries) });
  const partial = await serve(t, { ipcRoute: makeRoute(entries.filter(entry => entry.channel !== planChannels.edit)) });
  const gate = createPlanCommandGate(expected, {
    captureAttachment: () => () => true,
    captureScope: () => ({ writable: () => writable, canDeliver: () => true }),
    read: async () => ({ id: planId, revision: 1, status: 'proposed', creator_id: 'creator', steps: [], source_message_id: 'source' }),
    authorize: async () => ({}),
    cleanup: () => ({ room: () => undefined, current: () => true }),
    post: async (_room, _plan, body, _actor, beforeDispatch) => {
      beforeDispatch();
      const channel = body.action === 'remove' ? planChannels.edit : planChannels[body.action];
      const reply = await call(hostIpcPath(channel), {
        headers: pinned({ 'x-cindy-ipc-contract': hostIpcFingerprint(senders.get(channel)) }),
        body: { owner: OWNER, args: [body] },
      });
      assert.equal(reply.status, 200);
    },
  });
  const ticket = gate.attach('host-a');
  const command = selection => capturePlanCard(ticket, { groupId, planId, revision: 1 }, selection)();
  const negotiate = async request => {
    const { body } = await request('/control/ipc-manifest', { headers: pinned() });
    return gate.negotiate(ticket, body.instanceId, new Map(body.entries.map(e => [e.channel, e.fingerprint])));
  };
  assert.equal(await negotiate(partial), false);
  for (const [action, channel] of Object.entries(planChannels)) {
    await assert.rejects(gate.invoke(channel, command(action === 'edit' ? { action: 'remove', position: 0 } : { action })), /UNSUPPORTED_CAPABILITY/);
  }
  assert.deepEqual(accepted, []);
  assert.equal(await negotiate(call), true);
  for (const [action, channel] of Object.entries(planChannels)) {
    const input = command(action === 'edit' ? { action: 'remove', position: 0 } : { action });
    assert.equal((await gate.invoke(channel, input)).status, 'committed');
    assert.deepEqual(accepted.at(-1), [channel, input.operationId]);
  }
  writable = false;
  await assert.rejects(gate.invoke(planChannels.start, command({ action: 'start' })), /PRECONDITION_FAILED/);
  assert.equal(accepted.length, 5);
});

test('createHostIpcBindings serves a manifest family with the ctx main.ts built, and its result fields join the table', { timeout: TEST_TIMEOUT_MS }, async () => {
  const runtime = { owner: 'owner-probe-a' };
  const ctx = testAssemblyContext({ runtime });
  const bound = [];
  const probe = {
    family: 'assembly-probe',
    resultFields: { 'assembly-probe:get': { result: { owner: 'required' } } },
    bind: (given) => {
      bound.push(given);
      return { 'assembly-probe:get': ([suffix]) => ({ owner: `${given.ownerId()}${suffix}` }) };
    },
  };
  const table = createHostIpcBindings(STUB_BINDINGS_DEPS, ctx, [...HOST_FAMILY_ASSEMBLY, probe]);
  assert.equal(bound.length, 1);
  assert.equal(bound[0], ctx, 'the family is bound with the very ctx passed in');
  assert.deepEqual(Object.keys(table).sort(),
    [...Object.keys(createHostIpcBindings(STUB_BINDINGS_DEPS, ctx, HOST_FAMILY_ASSEMBLY)), 'assembly-probe:get'].sort());
  runtime.owner = 'owner-probe-b';
  assert.deepEqual(await table['assembly-probe:get'](['!'], {}), { owner: 'owner-probe-b!' });

  const fields = hostIpcResultFields([...HOST_FAMILY_ASSEMBLY, probe]);
  assert.deepEqual(fields['assembly-probe:get'], probe.resultFields['assembly-probe:get']);
  assert.deepEqual({ ...fields, 'assembly-probe:get': undefined }, { ...HOST_IPC_RESULT_FIELDS, 'assembly-probe:get': undefined });
  const inlineChannel = Object.keys(HOST_IPC_RESULT_FIELDS)[0];
  assert.throws(() => hostIpcResultFields([{ ...probe, resultFields: { [inlineChannel]: {} } }]), /declared twice/);
});

test('every object in a registered result has a shape table equal to the registry schema', { timeout: TEST_TIMEOUT_MS }, () => {
  const objectTables = (schema, at, out = {}) => {
    if (schema.type === 'array') return objectTables(schema.items, `${at}[]`, out);
    if (schema.type === 'record') return objectTables(schema.values, `${at}[*]`, out);
    if (schema.type === 'oneOf') {
      for (let i = 0; i < schema.variants.length; i += 1) {
        objectTables(schema.variants[i], `${at}|${i}`, out);
      }
      return out;
    }
    if (schema.type !== 'object') return out;
    out[at] = Object.fromEntries(Object.entries(schema.properties)
      .map(([key, property]) => [key, property.optional ? 'optional' : 'required']));
    for (const [key, property] of Object.entries(schema.properties)) objectTables(property, `${at}.${key}`, out);
    return out;
  };
  const withObjects = HOST_IPC_ENTRIES.filter(entry => Object.keys(objectTables(entry.result, 'result')).length);
  assert.deepEqual(Object.keys(HOST_IPC_RESULT_FIELDS).sort(), withObjects.map(entry => entry.channel).sort());
  for (const entry of withObjects) {
    assert.deepEqual(HOST_IPC_RESULT_FIELDS[entry.channel], objectTables(entry.result, 'result'), entry.channel);
  }
});

test('desktop proxy and Host route agree over real HTTP with the production bindings', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const sqlite = new Database(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(`CREATE TABLE "${getTableName(sessions)}" (${Object.values(getTableColumns(sessions))
    .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  sqlite.exec(`INSERT INTO sessions(id,parent_session_id,source,status,created_at,updated_at,side_chat_promoted) VALUES
    ('child','parent','side-chat','active',1,1,0)`);
  const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(client, 'isolated');
  t.after(() => clearCurrentDbClient(client));
  const tasks = [{ taskId: 't1', taskType: 'local_bash', backgroundCommandKind: 'service', toolUseId: 'u1', title: 'dev server',
    provider: 'claude-code', outputFile: '/tmp/t1.out' }, { taskId: 't2' }];
  const live = { listBackgroundTasks: () => tasks, countPendingWakeContinuations: () => 1 };
  let owner = OWNER;
  const events = [];
  const route = createHostIpcRoute({ instanceId: 'host-a', readOwnerStamp: () => owner, assertWritable: () => {}, log: event => events.push(event),
    bindings: createHostIpcBindings({ ...STUB_BINDINGS_DEPS, getLiveSession: id => (id === 'running' ? live : undefined) }, testAssemblyContext()) });
  const server = createHostServer({ token: TOKEN, instanceId: 'host-a', probe: () => ({ runtime: { state: 'ready' } }),
    isOwnerReady: () => true, ipcRoute: route, getAuthState: () => ({ ...owner, canEnterApp: true }) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  let view = { ...OWNER, canEnterApp: true };
  const proxy = createHostIpcProxy({ baseUrl: `http://127.0.0.1:${server.address().port}`, token: TOKEN, instanceId: 'host-a',
    readOwner: () => view, applyAuthState: state => { view = state; } });
  const background = findHostIpcEntry(BACKGROUND);

  assert.deepEqual(await proxy.invoke(ENTRY, ['parent']), [{ id: 'child' }]);
  assert.deepEqual(await proxy.invoke(background, ['running']), { tasks, pendingContinuations: 1 });
  assert.deepEqual(await proxy.invoke(background, ['']), { tasks: [], pendingContinuations: 0 });
  await assert.rejects(proxy.invoke(ENTRY, ['  ']),
    { code: 'INVALID_PARAMS', message: '[INVALID_PARAMS] argument 1 must not be blank' });

  owner = { ...OWNER, ownerGeneration: OWNER.ownerGeneration + 1 };
  await assert.rejects(proxy.invoke(background, ['running']), { code: 'OWNER_CHANGED' });
  for (let tries = 0; view.ownerGeneration !== owner.ownerGeneration && tries < 100; tries++) await new Promise(r => setTimeout(r, 10));
  assert.equal((await proxy.invoke(background, ['running'])).pendingContinuations, 1);

  const calls = events.length;
  await assert.rejects(proxy.invoke({ ...ENTRY, contractVersion: 2 }, ['parent']), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.equal(events.length, calls);
  assert.deepEqual([...new Set(events.map(event => event.outcome))].sort(), ['INVALID_PARAMS', 'ok', 'owner_scope_changed']);

  const old = createHostServer({ token: TOKEN, instanceId: 'host-old', probe: () => ({}), isOwnerReady: () => true });
  await new Promise(resolve => old.listen(0, '127.0.0.1', resolve));
  t.after(() => old.close());
  const oldProxy = createHostIpcProxy({ baseUrl: `http://127.0.0.1:${old.address().port}`, token: TOKEN, instanceId: 'host-old',
    readOwner: () => view, applyAuthState: () => undefined });
  await assert.rejects(oldProxy.invoke(background, ['running']), { code: 'UNSUPPORTED_CAPABILITY' });
});

test('write entries enforce assertWritable, receive frozen context, validate void results, and bail on aborted signal', { timeout: TEST_TIMEOUT_MS }, async t => {
  const writeEntry = {
    channel: 'test:setting:write:v1',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true, nullable: true }],
    result: { type: 'void' },
  };
  let held = false;
  let calls = 0;
  let seenCtx = null;
  let owner = OWNER;
  const events = [];
  const route = createHostIpcRoute({
    instanceId: 'host-a',
    entries: [writeEntry],
    readOwnerStamp: () => owner,
    assertWritable: () => { if (held) throw Object.assign(new Error('[PRECONDITION_FAILED] busy'), { code: 'PRECONDITION_FAILED', reason: 'HOST_PROFILE_RELEASE_FAILED' }); },
    log: event => events.push(event),
    bindings: {
      [writeEntry.channel]: ([value], ctx) => {
        calls++;
        seenCtx = ctx;
        if (value === 'leak') return { unexpected: true };
        if (value === 'switch') { owner = { dataOwnerId: 'owner-2', ownerGeneration: 4 }; return undefined; }
        return undefined;
      },
    },
  });
  const writeHeaders = {
    authorization: `Bearer ${TOKEN}`,
    'x-cindy-host-instance': 'host-a',
    'x-cindy-ipc-contract': hostIpcFingerprint(writeEntry),
  };

  held = true;
  const heldRes = await route.handle({ channel: writeEntry.channel, caller: 'local-api:host-a', headers: writeHeaders, body: { args: ['ok'], owner: OWNER } });
  assert.equal(heldRes.status, 409);
  assert.deepEqual(heldRes.body, { ok: false, error: releaseFailure() });
  assert.equal(calls, 0);

  const preAborted = new AbortController();
  preAborted.abort();
  const abortedRes = await route.handle({ channel: writeEntry.channel, caller: 'local-api:host-a', headers: writeHeaders, body: { args: ['ok'], owner: OWNER }, signal: preAborted.signal });
  assert.equal(abortedRes.status, 499);
  assert.deepEqual(abortedRes.body, { ok: false, error: { code: 'ABORTED', message: 'Request aborted' } });
  assert.equal(calls, 0);

  held = false;
  const okRes = await route.handle({ channel: writeEntry.channel, caller: 'local-api:host-a', headers: writeHeaders, body: { args: [null], owner: OWNER } });
  assert.equal(okRes.status, 200);
  assert.deepEqual(okRes.body, { ok: true, result: undefined });
  assert.equal(calls, 1);
  assert.equal(seenCtx.caller, 'local');
  assert.deepEqual(seenCtx.owner, OWNER);
  assert.equal(seenCtx.signal.aborted, false);
  assert.ok(Object.isFrozen(seenCtx) && Object.isFrozen(seenCtx.owner));

  const leakRes = await route.handle({ channel: writeEntry.channel, caller: 'local-api:host-a', headers: writeHeaders, body: { args: ['leak'], owner: OWNER } });
  assert.equal(leakRes.status, 200);
  assert.equal(events.at(-1).outcome, 'result_mismatch');
  assert.equal(events.at(-1).detail, 'result must be undefined');

  const switchRes = await route.handle({ channel: writeEntry.channel, caller: 'local-api:host-a', headers: writeHeaders, body: { args: ['switch'], owner: OWNER } });
  assert.equal(switchRes.status, 409);
  assert.deepEqual(switchRes.body, { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } });

  assert.throws(() => createHostIpcRoute({
    instanceId: 'host-a',
    entries: [writeEntry],
    readOwnerStamp: () => OWNER,
    bindings: { [writeEntry.channel]: () => undefined },
  }), /requires assertWritable/);
});

test('void write entry round-trips over real HTTP with desktop proxy and keeps signal live on normal POST', { timeout: TEST_TIMEOUT_MS }, async t => {
  const writeEntry = {
    channel: 'test:void-write:v1',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true }],
    result: { type: 'void' },
  };
  let observedSignal = null;
  const route = createHostIpcRoute({
    instanceId: 'host-a',
    entries: [writeEntry],
    readOwnerStamp: () => OWNER,
    assertWritable: () => undefined,
    bindings: {
      [writeEntry.channel]: (_args, ctx) => {
        observedSignal = ctx.signal;
        return undefined;
      },
    },
  });
  const server = createHostServer({
    token: TOKEN, instanceId: 'host-a', probe: () => ({ runtime: { state: 'ready' } }),
    isOwnerReady: () => true, ipcRoute: route, getAuthState: () => ({ ...OWNER, canEnterApp: true }),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const proxy = createHostIpcProxy({
    baseUrl: `http://127.0.0.1:${server.address().port}`, token: TOKEN, instanceId: 'host-a',
    readOwner: () => ({ ...OWNER, canEnterApp: true }), applyAuthState: () => undefined,
  });
  assert.equal(await proxy.invoke(writeEntry, ['ok']), undefined);
  assert.ok(observedSignal);
  assert.equal(observedSignal.aborted, false);
});

test('client disconnect already completed during readJson aborts before the IPC handler runs', { timeout: TEST_TIMEOUT_MS }, async () => {
  let calls = 0;
  let loggedResolve;
  const logged = new Promise(resolve => { loggedResolve = resolve; });
  const events = [];
  const route = createHostIpcRoute({
    instanceId: 'host-a',
    readOwnerStamp: () => OWNER,
    unsupported: OTHERS,
    log: event => { events.push(event); loggedResolve(); },
    bindings: { [CHANNEL]: () => { calls++; return []; } },
  });
  const server = createHostServer({ token: TOKEN, instanceId: 'host-a', probe: () => ({}), isOwnerReady: () => true, ipcRoute: route });
  const listeners = new Map();
  const fakeRes = {
    closed: false,
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    setHeader() {},
    writeHead() {},
    end() { this.writableEnded = true; },
    once(event, fn) { listeners.set(`res:${event}`, fn); return this; },
    off(event, fn) { if (listeners.get(`res:${event}`) === fn) listeners.delete(`res:${event}`); return this; },
  };
  const fakeReq = {
    method: 'POST',
    url: hostIpcPath(CHANNEL),
    headers: pinned({ host: '127.0.0.1' }),
    aborted: false,
    destroyed: false,
    socket: { remoteAddress: '127.0.0.1' },
    once(event, fn) { listeners.set(`req:${event}`, fn); return this; },
    off(event, fn) { if (listeners.get(`req:${event}`) === fn) listeners.delete(`req:${event}`); return this; },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ args: ['parent-1'], owner: OWNER }));
      fakeRes.closed = true;
    },
  };
  server.emit('request', fakeReq, fakeRes);
  await logged;
  assert.equal(calls, 0);
  assert.equal(events[0]?.outcome, 'ABORTED');
});

test('HTTP client disconnect aborts ctx.signal inside an in-flight Host IPC handler', { timeout: TEST_TIMEOUT_MS }, async t => {
  let startedResolve;
  const started = new Promise(resolve => { startedResolve = resolve; });
  let abortedResolve;
  const aborted = new Promise(resolve => { abortedResolve = resolve; });
  let loggedResolve;
  const logged = new Promise(resolve => { loggedResolve = resolve; });
  const events = [];
  const route = createHostIpcRoute({
    instanceId: 'host-a',
    readOwnerStamp: () => OWNER,
    unsupported: OTHERS,
    log: event => { events.push(event); loggedResolve(); },
    bindings: {
      [CHANNEL]: async (_args, ctx) => {
        startedResolve();
        await new Promise((_resolve, reject) => {
          if (ctx.signal.aborted) { abortedResolve(); reject(new Error('aborted')); return; }
          ctx.signal.addEventListener('abort', () => { abortedResolve(); reject(new Error('aborted')); }, { once: true });
        });
        return [];
      },
    },
  });
  const server = createHostServer({ token: TOKEN, instanceId: 'host-a', probe: () => ({}), isOwnerReady: () => true, ipcRoute: route });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const req = httpRequest(`http://127.0.0.1:${port}${hostIpcPath(CHANNEL)}`, { method: 'POST', headers: pinned() });
  req.on('error', () => undefined);
  req.end(JSON.stringify({ args: ['slow'], owner: OWNER }));
  await started;
  req.destroy();
  await aborted;
  await logged;
  assert.equal(events[0]?.outcome, 'ABORTED');
});

async function taskProjectionFixture(t, { persistMessage = async () => {}, project = false } = {}) {
  t = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-task-projections-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: 'task-owner' });
  configureProvisionalSessions(profile);
  const workdir = project ? fs.realpathSync(fs.mkdtempSync(path.join(profile, 'project-'))) : profile;
  if (project) writeGitSafetyMode('all-projects');
  t.after(() => {
    resetProvisionalSessionsForTest();
    configureHostOwner({ userDataDir: profile, ownerId: null });
  });
  const sqlite = new Database(':memory:');
  t.after(() => sqlite.close());
  for (const table of [sessions, messages]) {
    const columns = Object.values(getTableColumns(table)).map(column => `"${column.name}" ${column.getSQLType()}`);
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(',')})`);
  }
  sqlite.prepare('INSERT INTO sessions(id, title, workspace_kind, working_dir, status, agent_kind, model) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('draft', DEFAULT_DRAFT_SESSION_TITLE, project ? 'project' : 'dialogue', workdir, 'active', 'pi', 'stored');
  const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(client, 'task-owner');
  t.after(() => clearCurrentDbClient(client));
  markProvisionalSession('draft');
  const owner = getActiveDataOwnerPushStamp();

  const events = [];
  const created = [];
  const pluginEvents = [];
  const maker = createFakeMaker();
  const queue = createInputQueue({
    getMaker: () => maker,
    readSession: async id => ({
      id, model: 'stored', workingDir: workdir, status: 'active',
      agentKind: id === 'draft' ? 'pi' : 'claude-code',
      ...(id === 'draft' ? { sdkSessionId: 'pi-native' } : {}),
    }),
    persistMessage,
    admitLocalRoute: async () => {},
    sent: () => {},
    hub: { publish: event => events.push(event) },
  });
  t.after(() => queue.dispose());
  const titles = createHostAutoTitle({
    getAutoReview: () => null,
    getMaker: () => maker,
    profileHoldReason: queue.profileHoldReason,
    profileHoldGeneration: queue.profileHoldGeneration,
    hasEnabledUserMessageHookGhost: () => false,
    drainHistories: queue.drainHistories,
    isSessionTurnPendingCompletion: queue.isTurnRunning,
    publish: event => events.push(event),
  });
  let observeWriteAdmission;
  const assertWritable = () => {
    const held = queue.profileHoldReason();
    if (held) throw holdError(held);
    observeWriteAdmission?.();
  };
  const admission = {
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: queue.profileHoldGeneration,
    assertWritable,
  };
  const commitProvisional = createHostProvisionalSessionCommit({
    ...admission,
    drafts: {
      emitSessionCreated: id => created.push(id),
      emitSessionListChangedLocally: () => {},
      notifyPluginSessionCreated: info => pluginEvents.push(info),
    },
  });
  const ipcRoute = createHostIpcRoute({
    instanceId: 'host-a',
    readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable,
    log: event => events.push(event),
    bindings: createHostIpcBindings({
      ...STUB_BINDINGS_DEPS,
      taskProjections: {
        ...admission,
        commitProvisional,
        runAutoTitle: titles.runAutoTitle,
        isTurnRunning: queue.isTurnRunning,
        isTurnContinuationPending: queue.isTurnContinuationPending,
        isLiveTurnRunning: queue.isLiveTurnRunning,
        capturePiSkillPreparation: queue.capturePiSkillPreparation,
        preparePiSkillRuntime: queue.preparePiSkillRuntime,
      },
    }, testAssemblyContext()),
  });
  const request = await serve(t, { ipcRoute, commitProvisionalSession: commitProvisional,
    profileHold: queue.profileHoldReason });
  const legacyCommit = () => request('/api/sessions/commit', {
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: { sessionId: 'draft' },
  });
  const call = (channel, ...args) => request(hostIpcPath(channel), {
    headers: pinned({ 'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry(channel)) }),
    body: { args, owner },
  });
  return {
    call, legacyCommit, maker, queue, created, events, pluginEvents, profile, workdir, client, sqlite,
    readTitle: () => sqlite.prepare('SELECT title FROM sessions WHERE id = ?').get('draft').title,
    waitForWriteAdmission: () => new Promise(resolve => { observeWriteAdmission = resolve; }),
  };
}

const AUTO_TITLE_CHANNEL = 'maker:auto-title';
const COMMIT_CHANNEL = 'maker:session:commit-provisional';
const PREWARM_CHANNEL = 'maker:session:prewarm';
const TURN_ACTIVE_CHANNEL = 'maker:session:turn-active';
const TITLE_INPUT = { sessionId: 'draft', text: 'image.png', agentKind: 'pi', isUserText: false };

test('task IPC keeps a queued input idle and a settling turn active over HTTP', { timeout: TEST_TIMEOUT_MS }, async t => {
  const replyStarted = Promise.withResolvers();
  const replySaved = Promise.withResolvers();
  const f = await taskProjectionFixture(t, {
    persistMessage: async (_id, row) => {
      if (row.role !== 'assistant') return;
      replyStarted.resolve();
      await replySaved.promise;
    },
  });
  try {
    const inTurn = async id => (await f.call(TURN_ACTIVE_CHANNEL, id)).body.result?.inTurn;
    f.queue.orcaCoordinator().setExecutionPaused('queued', true);
    await f.queue.enqueue('queued', { clientId: 'waiting', text: 'stay queued' });
    assert.deepEqual(f.queue.projection('queued').pendingQueue.map(item => item.clientId), ['waiting']);
    assert.equal(await inTurn('queued'), false);

    const liveOnly = await f.maker.createSession({ id: 'sdk', agentKind: 'pi', workingDir: f.profile });
    liveOnly.running = true;
    assert.equal(await inTurn('sdk'), true);
    liveOnly.running = false;

    const sent = Promise.withResolvers();
    const unsubscribe = f.maker.onSent(sent.resolve);
    await f.queue.enqueue('running', { clientId: 'working', text: 'run' });
    assert.equal(await sent.promise, 'running');
    unsubscribe();
    assert.equal(await inTurn('running'), true);
    const running = f.maker.getSession('running');
    running.emit({ type: 'text', data: { text: 'finished', isFinal: true } });
    running.emit({ type: 'done' });
    await replyStarted.promise;
    assert.equal(running.isTurnRunning(), false);
    assert.equal(f.queue.isTurnSettling('running'), true);
    assert.equal(await inTurn('running'), true);
  } finally {
    replySaved.resolve();
    await f.queue.drainHistories();
  }
});

test('local task actions reuse the Host title writer, Pi runtime and provisional commit over HTTP', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await taskProjectionFixture(t);
  const result = async (channel, ...args) => {
    const reply = await f.call(channel, ...args);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return reply.body.result;
  };
  assert.deepEqual(await result(AUTO_TITLE_CHANNEL, TITLE_INPUT), { applied: true, done: false });
  assert.equal(f.readTitle(), TITLE_INPUT.text);

  assert.deepEqual(await result(PREWARM_CHANNEL, 'draft', { workingDir: f.profile }), { accepted: false });
  assert.equal(f.maker.getSession('draft'), null);
  const pi = { purpose: 'pi-skill-dispatch', workingDir: f.profile, model: 'renderer-supplied',
    userPrompt: 'Keep terse replies', makerMemoryEnabled: false };
  assert.equal((await f.call(PREWARM_CHANNEL, 'draft', { ...pi, pendingPiRoute: { agentDeviceId: 'remote' } })).status, 400);
  assert.equal(f.maker.getSession('draft'), null);
  assert.deepEqual(await result(PREWARM_CHANNEL, 'draft', pi), { accepted: true, piRuntimePrepared: true });
  const live = f.maker.getSession('draft');
  assert.equal(live.options.model, 'stored');
  assert.equal(live.options.resumeSessionId, 'pi-native');
  assert.equal(live.options.userPrompt, pi.userPrompt);
  assert.equal(live.options.makerMemoryEnabled, false);
  assert.deepEqual(live.sent, []);

  const receipts = await Promise.all([
    result(COMMIT_CHANNEL, 'draft'),
    f.legacyCommit().then(reply => {
      assert.equal(reply.status, 200);
      return reply.body;
    }),
  ]);
  assert.deepEqual(receipts.map(receipt => receipt.committed).sort(), [false, true]);
  assert.equal(isProvisionalSession('draft'), false);
  assert.deepEqual(f.created, ['draft']);
  assert.deepEqual(f.pluginEvents, [{ sessionId: 'draft', workdir: f.profile }]);
  assert.ok(!f.events.some(event => event.outcome === 'result_mismatch'));
});

test('held task IPC reads remain available and write requests leave the profile unchanged', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await taskProjectionFixture(t);
  f.queue.holdForDesktop('test desktop owns this profile');
  const snapshot = () => fs.readdirSync(f.profile, { recursive: true }).sort()
    .map(name => [name, fs.statSync(path.join(f.profile, name)).isFile() ? fs.readFileSync(path.join(f.profile, name)) : null]);
  const before = snapshot();
  const read = await f.call(TURN_ACTIVE_CHANNEL, 'draft');
  assert.deepEqual([read.status, read.body.result], [200, { inTurn: false }]);
  for (const [channel, args] of [
    [AUTO_TITLE_CHANNEL, [TITLE_INPUT]],
    [PREWARM_CHANNEL, ['draft', { purpose: 'pi-skill-dispatch', workingDir: f.profile }]],
    [COMMIT_CHANNEL, ['draft']],
  ]) {
    const reply = await f.call(channel, ...args);
    assert.equal(reply.status, 409, channel);
    assert.equal(reply.body.error.code, 'PRECONDITION_FAILED', channel);
  }
  assert.deepEqual(snapshot(), before);
  assert.equal(f.readTitle(), DEFAULT_DRAFT_SESSION_TITLE);
  assert.equal(isProvisionalSession('draft'), true);
  assert.equal(f.maker.getSession('draft'), null);
  assert.deepEqual(f.pluginEvents, []);
});

for (const boundary of ['hold', 'owner']) {
  test(`a draft commit waiting for its task lock stops at a ${boundary} boundary`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const f = await taskProjectionFixture(t);
    const release = Promise.withResolvers();
    const locked = Promise.withResolvers();
    const lock = withSendToSessionLock('draft', async () => {
      locked.resolve();
      await release.promise;
    });
    try {
      await locked.promise;
      const admitted = f.waitForWriteAdmission();
      const committing = f.call(COMMIT_CHANNEL, 'draft');
      await admitted;
      if (boundary === 'hold') f.queue.holdForDesktop('test desktop owns this profile');
      else configureHostOwner({ userDataDir: f.profile, ownerId: 'next-owner' });
      release.resolve();
      const reply = await committing;
      assert.equal(reply.status, 409);
      assert.equal(reply.body.error.code, boundary === 'hold' ? 'PRECONDITION_FAILED' : 'owner_scope_changed');
      assert.equal(isProvisionalSession('draft'), true);
      assert.deepEqual(f.pluginEvents, []);
      if (boundary === 'owner') {
        const read = await f.call(TURN_ACTIVE_CHANNEL, 'draft');
        assert.deepEqual([read.status, read.body.error.code], [409, 'owner_scope_changed']);
      }
    } finally {
      release.resolve();
      await lock;
    }
  });
}

test('auto-title commits before the hold microtask and reports the actual SQL result', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await taskProjectionFixture(t);
  let held = 0;
  f.sqlite.exec('CREATE TABLE title_write_audit(held INTEGER)');
  f.sqlite.function('profile_held', () => held);
  f.sqlite.exec('CREATE TRIGGER trace_title BEFORE UPDATE OF title ON sessions BEGIN INSERT INTO title_write_audit VALUES(profile_held()); END');
  const db = f.client.drizzle;
  const update = db.update.bind(db);
  t.mock.method(db, 'update', (...args) => {
    queueMicrotask(() => { held = 1; f.queue.holdForDesktop('desktop owns this profile'); });
    return update(...args);
  });

  const reply = await f.call(AUTO_TITLE_CHANNEL, TITLE_INPUT);
  assert.equal(held, 1);
  assert.deepEqual(f.sqlite.prepare('SELECT held FROM title_write_audit').pluck().all(), [0]);
  assert.deepEqual([reply.status, reply.body.result], [200, { applied: true, done: false }]);
  assert.equal(f.readTitle(), TITLE_INPUT.text);
  assert.deepEqual(f.events.filter(event => event.patch?.title).map(event => event.patch.title), [TITLE_INPUT.text]);
});

test('auto-title preserves a manual title change even if the planned title matches it', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await taskProjectionFixture(t);
  const db = f.client.drizzle;
  const update = db.update.bind(db);
  t.mock.method(db, 'update', (...args) => {
    f.sqlite.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(TITLE_INPUT.text, 'draft');
    return update(...args);
  });
  const reply = await f.call(AUTO_TITLE_CHANNEL, TITLE_INPUT);
  assert.deepEqual([reply.status, reply.body.result], [200, { applied: false, done: false }]);
  assert.equal(f.readTitle(), TITLE_INPUT.text);
  assert.deepEqual(f.events.filter(event => event.patch?.title), []);
});

for (const boundary of ['hold', 'owner']) {
  test(`project draft cannot commit a Git snapshot once ${boundary} changes at MERGE_HEAD`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const f = await taskProjectionFixture(t, { project: true });
    for (const [key, value] of Object.entries({
      GIT_AUTHOR_NAME: 'Cindy Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Cindy Test', GIT_COMMITTER_EMAIL: 'test@example.invalid', GIT_CONFIG_NOSYSTEM: '1',
    })) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }
    const lstat = fs.promises.lstat;
    let crossed = false;
    t.mock.method(fs.promises, 'lstat', (file, ...args) => {
      if (!crossed && file === path.join(f.workdir, '.git', 'MERGE_HEAD')) {
        crossed = true;
        assert.ok(fs.existsSync(path.join(f.workdir, '.git', 'HEAD')));
        if (boundary === 'hold') f.queue.holdForDesktop('desktop owns this profile');
        else configureHostOwner({ userDataDir: f.profile, ownerId: 'next-owner' });
      }
      return lstat(file, ...args);
    });

    const reply = await f.call(COMMIT_CHANNEL, 'draft');
    assert.equal(crossed, true);
    assert.equal(reply.status, 409);
    assert.equal(reply.body.error.code, boundary === 'hold' ? 'PRECONDITION_FAILED' : 'owner_scope_changed');
    assert.equal(isProvisionalSession('draft'), true);
    assert.deepEqual(f.created, []);
    assert.deepEqual(f.pluginEvents, []);
    assert.equal((await gitExec(['rev-parse', '--is-inside-work-tree'], f.workdir)).stdout.trim(), 'true');
    await assert.rejects(gitExec(['rev-parse', '--verify', 'HEAD'], f.workdir), { exitCode: 128 });

    if (boundary === 'hold') {
      assert.equal(await f.queue.releaseDesktopHold(), true);
      const retried = await f.call(COMMIT_CHANNEL, 'draft');
      assert.equal(retried.status, 200);
      assert.equal(isProvisionalSession('draft'), false);
      assert.deepEqual(f.created, ['draft']);
      assert.match((await gitExec(['log', '-1', '--format=%s'], f.workdir)).stdout, /Initialize project snapshot/);
    }
  });
}

test('legacy draft commit waits for the task lock and refuses hold during its SELECT', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await taskProjectionFixture(t);
  const release = Promise.withResolvers();
  const locked = Promise.withResolvers();
  const lock = withSendToSessionLock('draft', async () => {
    locked.resolve();
    await release.promise;
  });
  try {
    await locked.promise;
    const db = f.client.drizzle;
    const select = db.select.bind(db);
    const read = t.mock.method(db, 'select', (...args) => {
      queueMicrotask(() => f.queue.holdForDesktop('desktop owns this profile'));
      return select(...args);
    });
    const admitted = f.waitForWriteAdmission();
    const committing = f.legacyCommit();
    assert.equal(await Promise.race([admitted.then(() => 'admitted'), committing.then(() => 'finished')]), 'admitted');
    assert.equal(read.mock.callCount(), 0);
    release.resolve();
    const reply = await committing;
    assert.equal(read.mock.callCount(), 1);
    assert.deepEqual([reply.status, reply.body.error], [409, 'PRECONDITION_FAILED']);
    assert.equal(isProvisionalSession('draft'), true);
    assert.deepEqual(f.created, []);
    assert.deepEqual(f.pluginEvents, []);
  } finally {
    release.resolve();
    await lock;
  }
});
