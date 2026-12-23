import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { RICH_ANSWER_CALL_CHANNEL } from '@cindy/maker-shared/rich-answer';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.ts';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { createMcpAppsService } from '../../../../desktop/src/main/mcp-apps/service.ts';
import { pagePermissionGrants } from '../../../../desktop/src/main/mcp-apps/pagePermissions.ts';
import { createPluginWindowReplies } from '../../../../desktop/src/main/cindy-brain/pluginWindowRepliesCore.ts';
import { GhostPipeDispatcher } from '../../../../desktop/src/main/cindy-brain/pipeDispatcher.ts';
import { LibraryBindingStore } from '../../../../desktop/src/main/cindy-brain/libraryBinding.ts';
import { GhostManager } from '../../../../desktop/src/main/cindy-brain/GhostManager.ts';
import { GhostLibrarySlot } from '../../../../desktop/src/main/cindy-brain/librarySlot.ts';
import { withGhostInstallLock } from '../../../../desktop/src/main/cindy-brain/ghostInstallLock.ts';
import { libraryPaths } from '../../plugins/presweep/libraryRecovery.ts';
import { createHostAnswerRoute, guardAnswerDispatcher } from '../../plugins/gateway.ts';
import { createPluginPublisherConfirmStage5 } from '../../assembly/plugin-publisher-confirm-stage5.ts';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { admitHostProfile } from '../handover-admission.ts';
import { createWave4PluginOpsBridge } from './pluginOpsBridge.ts';

const unexpected = () => assert.fail('unexpected service access');
const id = '_ns__acme__hello';
const owner = { dataOwnerId: 'actor', ownerGeneration: 1 };

async function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'plugin-ops-')));
  const profileDir = join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = join(root, 'source');
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  let occupancy;
  const cleanup = [];
  t.after(async () => {
    try { for (const dispose of cleanup) await dispose(); }
    finally {
      occupancy?.release();
      if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = previous;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(importSource);
  const state = { held: false, generation: 0, authorized: true, cutover: true, owner: { ...owner } };
  occupancy = await admitHostProfile(profileDir, join(root, 'drizzle'), {
    target: profileDir, importSource,
    assertCurrent() { assert.ok(state.cutover); },
    async verifyRetirement(profile) {
      return { profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'closed' };
    },
  }, () => state.held);
  const lease = occupancy.admission;
  assert.ok(lease);
  const ghost = {
    instanceKey: id, namespace: 'acme', dir: root, manifest: {
      id: 'hello', name: 'Hello', tools: [{ name: 'submit' }], library: true,
    }, enabled: true, approval: { state: 'approved', revision: 'r1' },
  };
  const plugins = {
    profileDir, ownerId: 'actor', assertCurrent: () => assert.ok(state.cutover),
    assertPluginAvailable: () => assert.equal(state.held, false),
    manager: { listReadOnly: () => [ghost] },
    getHostToolGhost: key => key === id ? ghost : null,
  };
  const views = new Map();
  const ports = {
    profileDir, lease: () => lease, plugins: () => plugins, readOwnerStamp: () => state.owner,
    ownerScopeKey: () => 'local:actor:1', isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => state.generation, isHeldForDesktop: () => state.held,
    windowForDocument: key => views.get(key),
    captureDocument(caller, replyLease) {
      caller.registerReplyCheck(() => { try { replyLease.assertCurrent(); return true; } catch { return false; } });
      return views.get(caller.callerDocument)?.scope;
    },
  };
  function request(document) {
    const controller = new AbortController();
    const checks = [];
    const caller = {
      caller: document ? 'local' : 'device', callerDocument: document, owner: { ...owner }, signal: controller.signal,
      assertCallerAuthorized() { assert.ok(state.authorized); },
      registerReplyCheck(check) { checks.push(check); },
    };
    return { controller, caller, permits: () => checks.length > 0 && checks.every(check => check()) };
  }
  function hold() { state.held = true; state.generation++; }
  return { root, profileDir, state, lease, ports, plugins, ghost, request, hold, cleanup, views };
}

test('the owner gateway delivers only the original accepted dispatcher result across a profile hold', t => answers(t, false));
test('release after dispatch invalidates the original receipt', t => answers(t, true));

async function answers(t, release) {
  const f = await fixture(t);
  const { root, profileDir, state, lease, ports, plugins, ghost } = f;
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: root, ownerId: 'actor', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  f.cleanup.push(() => { pagePermissionGrants.clearSession('s'); opened.db.close(); });
  const dbOwner = { userId: 'actor', clientEpoch: 1, client: createDbClientForHandle(opened) };
  opened.db.prepare('INSERT INTO sessions(id,created_at,updated_at) VALUES (?,1,1)').run('s');
  let epoch = 0, instance = 1, phase, file, request, written, accepted, authorized;
  const device = {
    canAuthorize: peer => peer === 'origin' && authorized,
    getRemoteLinkCloseEpoch: () => epoch,
    captureRemoteAgentAccess(peer, readOnly) {
      assert.equal(peer, 'origin');
      assert.equal(readOnly, true);
      const original = epoch;
      const current = () => { assert.equal(epoch, original); assert.ok(authorized); };
      const write = () => { lease.assertCurrent(); current(); };
      return phase === 'legacy-device' ? write : Object.assign(write, { assertDeliveryCurrent: current });
    },
  };
  const service = createMcpAppsService({
    currentOwner: () => dbOwner, readAppServer: unexpected, getMcpAppRevisionKey: unexpected,
    writeMessage: unexpected, publishMessage: unexpected, send: unexpected, localPluginEnvironment: () => undefined,
    async request() {
      if (phase === 'before') f.hold();
      if (phase === 'revoked') authorized = false;
      if (phase === 'switched') state.owner.ownerGeneration++;
      return { kind: 'permission', behavior: 'allow', permissionUpdates: [] };
    },
  });
  const pipe = new GhostPipeDispatcher({
    getGhost: () => ghost, runtimeStateOf: () => 'running', spawn: unexpected,
    sendToGhost(key, payload) {
      fs.writeFileSync(file, 'once', { flag: 'wx' });
      written++;
      accepted = pipe.handleToolResult(key, {
        callId: payload.callId, ok: true, result: fs.readFileSync(file, 'utf8'),
      }).accepted;
      return accepted;
    },
  });
  plugins.dispatcher = pipe;
  const scope = new AsyncLocalStorage();
  const answer = createHostAnswerRoute({
    assertSession: service.assertSession, authorize: service.authorizeCall,
    resolveTool: () => ({ ok: true, instance: id, revision: ghost.approval.revision,
      ghostId: 'hello', namespace: 'acme', tool: { name: 'submit' } }),
    async run(grant, args, signal) {
      if (phase === 'revision') ghost.approval.revision = 'r2';
      await grant.assertCurrent();
      if (phase === 'unconfirmed') {
        f.hold();
        return { content: [{ type: 'text', text: 'not dispatched' }] };
      }
      const dispatcher = guardAnswerDispatcher(pipe, scope.getStore());
      const call = { ghostId: grant.instance, tool: grant.tool, args, sessionId: grant.sessionId, signal };
      if (phase === 'wrong-call') call.sessionId = 'other';
      const result = await dispatcher.callGhostTool(call);
      assert.equal(result.ok, true);
      if (phase === 'control') assert.throws(() => dispatcher.callGhostTool(call));
      if (phase === 'after-leaf' || phase === 'after-grant' || phase === 'legacy' || phase === 'legacy-device') f.hold();
      if (phase === 'after-grant') await grant.assertCurrent();
      if (phase === 'peer-revoked') { f.hold(); authorized = false; }
      if (phase === 'abort') request.controller.abort();
      if (phase === 'document') state.authorized = false;
      if (phase === 'owner') state.owner.ownerGeneration++;
      if (phase === 'session') instance++;
      if (phase === 'disconnect') epoch++;
      if (phase === 'uninstall') ghost.enabled = false;
      if (phase === 'replacement') ghost.approval.revision = 'r2';
      if (phase === 'gateway') ports.gateway = () => ({ answerPluginCall: answer });
      if (phase === 'cutover') state.cutover = false;
      if (phase === 'release') lease.release();
      if (phase === 'ledger') {
        const ledger = join(profileDir, WRITER_ADMISSION_LEDGER_FILE);
        try { fs.renameSync(ledger, ledger + '.old'); }
        catch (error) {
          if (process.platform !== 'win32' || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
          success.push(phase);
          return { content: [{ type: 'text', text: result.result }] };
        }
        fs.copyFileSync(ledger + '.old', ledger);
      }
      return { content: [{ type: 'text', text: result.result }] };
    },
  }, scope);
  const gateway = { answerPluginCall: answer };
  ports.device = () => device;
  ports.session = key => opened.db.prepare('SELECT id FROM sessions WHERE id=?').get(key)
    ? { instance, sharedTask: false, clearedAt: null } : null;
  const bridge = createWave4PluginOpsBridge(ports);
  const input = { plugin: 'hello', namespace: 'acme', tool: 'submit', args: {} };
  const context = { channel: RICH_ANSWER_CALL_CHANNEL, controllerDeviceId: 'origin' };
  const invoke = () => bridge.answerPluginCall(request.caller, 's', input);
  const success = ['control', 'after-grant', 'after-leaf'];
  const zero = ['before', 'switched', 'revoked', 'revision', 'wrong-call', 'unconfirmed'];
  for (phase of release ? ['release'] : [...success, ...zero, 'legacy', 'owner', 'document', 'session', 'disconnect', 'abort',
    'legacy-device', 'peer-revoked', 'uninstall', 'replacement', 'gateway', 'cutover', 'ledger']) {
    pagePermissionGrants.clearSession('s');
    state.owner = { ...owner };
    state.cutover = state.authorized = authorized = ghost.enabled = true;
    state.held = accepted = false;
    written = 0;
    ghost.approval.revision = 'r1';
    request = f.request();
    file = join(root, phase);
    const active = phase === 'legacy' ? { profile: lease.profile, assertCurrent: lease.assertCurrent } : lease;
    ports.lease = () => active;
    ports.gateway = () => gateway;
    await assert.rejects(invoke());
    await assert.rejects(runDeviceLinkInvokeContext({ ...context, sharedTask: {} }, invoke));
    const settled = await runDeviceLinkInvokeContext(context, invoke).then(value => ({ value }), error => ({ error }));
    if (success.includes(phase)) {
      assert.deepEqual(settled, { value: { ok: true, result: 'once' } }, phase);
      assert.equal(request.permits(), true, phase);
      epoch++;
      assert.equal(request.permits(), false, phase);
    } else assert.ok('error' in settled, phase);
    assert.equal(written, zero.includes(phase) ? 0 : 1, phase);
    assert.equal(accepted, written === 1, phase);
    assert.equal(fs.existsSync(file), written === 1, phase);
  }
}

function windowFor(f, key) {
  const request = f.request(key);
  const navigation = new AbortController();
  const registration = { document: key, connection: Symbol(), signal: navigation.signal, owner: { ...owner } };
  const replies = createPluginWindowReplies();
  const frame = {};
  const received = [];
  const accept = (id, value) => { received.push([id, value]); return true; };
  const scope = { registration, signal: registration.signal, assertCurrent: () => registration.signal.throwIfAborted() };
  const view = {
    registration, scope, callerDocument: key, assertCurrent: scope.assertCurrent, owner: registration.owner,
    target: {
      document: frame, replies, forge: accept, form: accept,
      async picker(id, value, options) {
        const accepted = options.replyCurrent() && accept(id, value);
        return { handled: accepted, accepted };
      },
    },
  };
  f.views.set(key, view);
  return { ...request, view, received, navigate: () => navigation.abort(),
    issue: (kind, id) => replies.issue(frame, kind, id, () => !registration.signal.aborted, 60_000) };
}

test('form, model picker and OIDC accept the original frame once and never fall back to another view', async t => {
  const f = await fixture(t);
  const a = windowFor(f, 'a'), b = windowFor(f, 'b');
  const bridge = createWave4PluginOpsBridge(f.ports);
  for (const [kind, command] of [['form', 'ghosts:form:resolve'], ['picker', 'ghosts:model-picker:resolve'],
    ['forge', 'forge-oidc-install:resolve-confirm']]) {
    const args = [{ requestId: kind, confirmed: true, route: 'model', answer: 'yes' }];
    a.issue(kind, kind);
    const reply = w => bridge.interact(w.caller, command, args);
    assert.equal((await reply(b)).handled, false);
    f.hold();
    await assert.rejects(reply(a));
    f.state.held = false;
    assert.equal((await reply(a)).handled, true);
    assert.equal((await reply(a)).handled, false);
  }
  assert.deepEqual(a.received, [['form', 'yes'], ['picker', 'model'], ['forge', true]]);
  assert.deepEqual(b.received, []);
  a.issue('picker', 'late');
  a.view.target.picker = async (_, __, options) => { a.navigate(); options.replyCurrent(); return unexpected(); };
  await assert.rejects(bridge.interact(a.caller, 'ghosts:model-picker:resolve', [{ requestId: 'late' }]));
  assert.equal(a.permits(), false);
  f.views.delete('b');
  await assert.rejects(bridge.interact(b.caller, 'ghosts:form:resolve', [{ requestId: 'form' }]));
  assert.throws(() => bridge.captureInstallation(b.caller));
});

test('panel tokens, publisher confirmations and one-shot install prompts stay on the issuing registration', async t => {
  const f = await fixture(t);
  const a = windowFor(f, 'a'), b = windowFor(f, 'b');
  const bridge = createWave4PluginOpsBridge(f.ports);
  let releases = 0, prompts = 0, requestId;
  const acquire = () => bridge.interact(a.caller, 'ghosts:acquire-panel-slot', [id, 'request', 'scope']);
  const release = w => bridge.interact(w.caller, 'ghosts:release-panel-slot', [id, 'token', 'scope']);
  await assert.rejects(acquire());
  const panel = {
    async acquire() { return { acquired: true, token: 'token' }; },
    release() { releases++; f.hold(); return true; },
  };
  a.view.panel = b.view.panel = panel;
  assert.equal((await acquire()).acquired, true);
  await assert.rejects(release(b));
  assert.equal(releases, 0);
  assert.deepEqual(await release(a), { released: true });
  assert.equal(a.permits(), true);
  f.state.held = false;
  await assert.rejects(release(a));
  assert.equal(releases, 1);
  assert.throws(() => bridge.captureInstallation(a.caller));
  const confirmation = { async installDocument(scope) { prompts++; return scope.registration === a.view.registration; } };
  f.ports.targetedConfirmations = () => confirmation;
  const install = bridge.captureInstallation(a.caller);
  assert.equal(await install.prompt({}), true);
  await assert.rejects(install.prompt({}));
  assert.equal(prompts, 1);
  const publisher = createPluginPublisherConfirmStage5({
    send(document, request) {
      assert.equal(document, a.view.registration);
      requestId = request.requestId;
      return true;
    },
  });
  f.ports.publisher = () => publisher;
  f.cleanup.push(() => publisher.cancelAll());
  const decision = bridge.publisher(a.caller).confirm({
    orgSlug: 'acme', orgName: 'Acme', ghostId: 'hello', name: 'Hello', version: '1.0.0', sizeBytes: 100,
  });
  const resolve = w => bridge.publisher(w.caller).resolve({ requestId, confirmed: true });
  assert.equal(resolve(b).handled, false);
  assert.equal(resolve(a).handled, true);
  assert.equal(resolve(a).handled, false);
  assert.deepEqual(await decision, { confirmed: true });
  panel.acquire = async () => { a.navigate(); return { acquired: true, token: 'late' }; };
  await assert.rejects(acquire());
  assert.equal(releases, 2);
});

test('a queued panel request can be cancelled by its own registration before a token is granted', async t => {
  const f = await fixture(t);
  const a = windowFor(f, 'a'), b = windowFor(f, 'b');
  const bridge = createWave4PluginOpsBridge(f.ports);
  const released = [];
  let settle;
  const panel = {
    acquire(key, request, scope) {
      assert.deepEqual([key, request, scope], [id, 'request', 'scope']);
      return new Promise(resolve => { settle = resolve; });
    },
    release(key, value, scope) {
      released.push([key, value, scope]);
      settle({ acquired: false, token: null });
      return true;
    },
  };
  a.view.panel = b.view.panel = panel;
  const cancel = w => bridge.interact(w.caller, 'ghosts:release-panel-slot', [id, 'request', 'scope']);
  const pending = bridge.interact(a.caller, 'ghosts:acquire-panel-slot', [id, 'request', 'scope']);
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(cancel(b));
  await assert.rejects(bridge.interact(a.caller, 'ghosts:release-panel-slot', [id, 'request', 'other']));
  assert.deepEqual(released, []);
  assert.deepEqual(await cancel(a), { released: true });
  assert.deepEqual(released, [[id, 'request', 'scope']]);
  assert.deepEqual(await pending, { acquired: false, token: null });
  await assert.rejects(cancel(a));
  assert.equal(released.length, 1);
});

test('a pipe uses the live instance and its revision even when the document survives an update', async t => {
  const f = await fixture(t);
  const a = windowFor(f, 'a');
  const bridge = createWave4PluginOpsBridge(f.ports);
  const send = () => bridge.interact(a.caller, 'ghost-pipe:send', [{ type: 'host-tool-request' }]);
  await assert.rejects(send());
  const writes = [];
  let replace = false;
  f.ports.interaction = origin => ({
    commands: {},
    logic: () => ({
      id, assertCurrent: origin.assertCurrent, consumers: () => ['one'],
      async execution(key, value, current) {
        if (replace) f.ghost.approval.revision = 'r2';
        if (current()) writes.push(key);
      },
      fallback: unexpected, activity: unexpected, autonomous: unexpected,
    }),
  });
  assert.deepEqual(await bridge.interact(a.caller, 'ghost-pipe:ping', []), { ok: true, id, nativeUiConsumers: ['one'] });
  await send();
  replace = true;
  await assert.rejects(send());
  assert.deepEqual(writes, [id]);
});

test('the original manager and install lock serialize unbinding and keep a superseded binding intact', async t => {
  const f = await fixture(t);
  const a = windowFor(f, 'a');
  const profile = f.profileDir;
  const paths = libraryPaths(profile, 'actor');
  const store = new LibraryBindingStore({
    getFile: () => paths.bindingFile, getManagedRoots: () => [profile], getDefaultRoot: paths.defaultRoot,
  });
  const slot = new GhostLibrarySlot({
    captureOwnerScope: () => 'actor', getGhost: () => null, bindingStore: store,
    getDefaultRoot: paths.defaultRoot, getStagingRoot: paths.stagingRoot,
    createVault: unexpected, createSqlService: unexpected, workerScriptPath: unexpected, betterSqliteModulePath: unexpected,
  });
  f.cleanup.push(() => slot.disposeAll());
  const picked = join(f.root, 'picked');
  fs.mkdirSync(picked);
  assert.equal((await store.setBinding(id, picked)).ok, true);
  const meta = join(picked, id, '.cindy-library');
  fs.mkdirSync(meta, { recursive: true });
  const file = join(meta, 'meta.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, ghostId: id, createdAt: 1 }));
  let mutations = 0;
  const grants = [];
  Object.assign(f.plugins, {
    manager: new GhostManager({ getRootDir: () => join(profile, 'plugins') }),
    library: slot, archiveServices: { bindingStore: store },
    captureMutationOwner: () => owner,
    acquireMutationLease(expected) {
      assert.equal(expected, owner);
      mutations++;
      return () => { mutations--; };
    },
  });
  f.ports.library = origin => ({
    bareOffer: () => 'available', warn: unexpected,
    capture: () => ({ signal: a.caller.signal, assertCurrent: origin.assertDeliveryCurrent,
      async grant(root, valid) { valid(); grants.push(root); return 'granted'; } }),
  });
  const bridge = createWave4PluginOpsBridge(f.ports);
  const unbind = () => bridge.interact(a.caller, 'ghosts:library-unbind', [id]);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const lock = withGhostInstallLock(id, async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const pending = unbind();
  f.hold();
  release.resolve();
  await lock;
  await assert.rejects(pending);
  assert.ok((await store.readSnapshot()).bindings[id]);
  assert.deepEqual(grants, []);
  f.state.held = false;
  assert.deepEqual(await unbind(), { ok: true });
  assert.equal((await store.readSnapshot()).bindings[id], undefined);
  assert.equal(mutations, 0);
  assert.deepEqual(grants, [paths.defaultRoot(id)]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).ghostId, id);
});
