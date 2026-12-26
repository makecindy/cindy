import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { RICH_ANSWER_CALL_CHANNEL } from '@cindy/maker-shared/rich-answer';
import type { InstalledGhost } from '../../../../../desktop/src/shared/ghost.js';
import { getActiveDataOwnerPushStamp } from '../../../../../desktop/src/main/appSessionState.js';
import { GhostGrantConfirmBridge } from '../../../../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.js';
import { GhostPipeDispatcher } from '../../../../../desktop/src/main/cindy-brain/pipeDispatcher.js';
import { runDeviceLinkInvokeContext, type DeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../../desktop/src/main/localDb/startupCore.js';
import { AppConnection } from '../../../../../desktop/src/main/mcp-apps/connection.js';
import { MCP_APPS_INVOKE, type McpAppDocument } from '../../../../../desktop/src/shared/mcpApps.js';
import { MCP_APP_REVISION_KEY_STORAGE_KEY } from '../../../../../desktop/src/shared/providerSecrets.js';
import { pagePermissionGrants } from '../../../../../desktop/src/main/mcp-apps/pagePermissions.js';
import { createMcpAppsService, type McpAppsServicePorts } from '../../../../../desktop/src/main/mcp-apps/service.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { createRequestDocumentRegistry } from '../../../assembly/request-document.js';
import { createLiveRuntimePorts } from '../../../assembly/wiring/services.js';
import { createCredentialStore } from '../../../credentials/store.mjs';
import { createHostAnswerRoute, createHostPluginGateway, guardAnswerDispatcher } from '../../../plugins/gateway.js';
import { hostRuntimeLayout } from '../../../runtime-layout.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import { captureColdPluginTask } from '../../m7/coldPluginTaskCore.js';
import { createPluginTaskOrigins } from '../../../plugins/pluginTaskOriginCore.js';
import { createPluginAnswerSource, type PluginAnswerPorts } from './answers.js';

const key = '_ns__acme__hello';
const input = { plugin: 'hello', namespace: 'acme', tool: 'submit', args: { value: 'once' } };
const context = { channel: RICH_ANSWER_CALL_CHANNEL, controllerDeviceId: 'origin' };
const unexpected = (): never => assert.fail('unexpected service access');
type Options = Parameters<typeof createHostPluginGateway>[0];
type Gateway = NonNullable<ReturnType<PluginAnswerPorts['gateway']>>;
type Guard = NonNullable<Parameters<Gateway['answerPluginCall']>[3]>;

async function openProfile() {
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'plugin-answers-'));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const restore = () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  };
  const profile = join(dir, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = join(dir, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  let held = () => false;
  const layout = hostRuntimeLayout();
  const occupancy = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [],
      telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => held());
  const lease = occupancy.admission!;
  const ownerId = 'member';
  configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' });
  configureAppDataDir(dir);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  const replaceDb = () => setCurrentDbClient(db, ownerId);
  replaceDb();
  async function close() {
    restore();
    clearCurrentDbClient(db);
    await db.dispose();
    opened.db.close();
    occupancy.release();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const credentials = await createCredentialStore({ userDataDir: profile, codec: { encrypt: unexpected, decrypt: unexpected } });
  return { close, db: opened.db, credentials, dir, profile, lease, ownerId, replaceDb, release: occupancy.release, watch(check: () => boolean) { held = check; } };
}

let host: Awaited<ReturnType<typeof openProfile>>;
before(async () => { host = await openProfile(); });
after(async () => { await host?.close(); });


function fixture(t: TestContext, readCredential: Options['credentials']['read'] = unexpected) {
  const { dir, profile, lease, db, ownerId, credentials } = host;
  const id = randomUUID();
  const file = join(dir, id + '.delivered');
  db.prepare('INSERT INTO sessions(id,created_at,updated_at) VALUES (?,1,1)').run(id);
  const read = db.prepare('SELECT id, cleared_at AS clearedAt FROM sessions WHERE id=? AND status=\'active\'');
  const owner = { ...getActiveDataOwnerPushStamp() };
  const state = { generation: 0, held: false, epoch: 1, paired: true, authorized: true,
    approved: true, success: true, prompts: 0, accepted: 0, shared: false, boundary: false };
  host.watch(() => state.held);
  const hold = () => { state.held = true; state.generation++; };
  const session = { id, instanceId: randomUUID() as string, agentKind: 'pi', workDir: null };
  const ghost = {
    instanceKey: key, namespace: 'acme', dir, enabled: true, approval: { state: 'approved', revision: 'r1' },
    manifest: { id: 'hello', kind: 'chip', name: 'Hello', version: '1.0.0', tools: [{ name: 'submit' }] },
  };
  const hooks = { before: () => {}, result: () => {}, sent: (_callId: string) => {} };
  const getGhost = (instance: string) => instance === key ? ghost as unknown as InstalledGhost : null;
  const pipe: GhostPipeDispatcher = new GhostPipeDispatcher({
    getGhost, spawn: unexpected, runtimeStateOf: () => 'running',
    sendToGhost(instance, payload): boolean {
      assert.equal(instance, key);
      assert.equal(payload.tool, 'submit');
      fs.appendFileSync(file, String(payload.args.value));
      hooks.sent(payload.callId);
      const result = state.success ? { ok: true, result: fs.readFileSync(file, 'utf8') } : { ok: false, message: 'declined' };
      const { accepted } = pipe.handleToolResult(instance, { callId: payload.callId, ...result });
      if (accepted) state.accepted++;
      hooks.result();
      return accepted;
    },
  });
  const cards: Options['cards'] = {
    send: unexpected, writeMessage: unexpected, publishMessage: unexpected,
    async request(sessionId, prompt) {
      assert.equal(sessionId, id);
      assert.equal(prompt.kind, 'permission');
      state.prompts++;
      hooks.before();
      return state.approved ? { kind: 'permission', behavior: 'allow', permissionUpdates: [] }
        : { kind: 'permission', behavior: 'deny', message: 'denied' };
    },
  };
  const calls = new Set<string>();
  const runtime = {
    profileDir: profile, ownerId, dispatcher: pipe, getGhost, getHostToolGhost: getGhost,
    root: (...parts: string[]) => join(profile, ...parts), bindPluginPageViews: () => () => {},
    current: () => !state.boundary,
    assertCurrent: () => assert.equal(state.boundary, false),
    assertPluginAvailable: () => lease.assertCurrent(),
    manager: { list: () => [ghost], listReadOnly: () => [ghost], findInstalledInstance: getGhost,
      readApprovedInstallReceipt: () => ({ manifest: ghost.manifest }) },
    browserExtensions: { getPageControl: () => null },
    cards: { registerCall: (call: string) => calls.add(call), finalizeCall: (call: string) => calls.delete(call) },
    authorization: { assess: () => ({ state: 'ready' }), coordinator: { ensureReady: async () => ({ ok: true }) },
      i18n: { t: (label: string) => label } },
  } as unknown as Options['runtime'];
  const getSession = (value: string) => value === id ? session as unknown as ReturnType<Options['getSession']> : undefined;
  const real = createHostPluginGateway({
    runtime, cards, profileDir: profile, ownerId, version: 'test', getSession,
    credentials: { encrypt: unexpected, decrypt: unexpected, read: readCredential },
    requestHostPermission: unexpected, fileConfirmation: new GhostGrantConfirmBridge({ broadcast: unexpected }),
    pluginDevices: { getLocalDeviceId: unexpected, deviceLabel: unexpected, captureCaller: unexpected,
      captureTarget: unexpected, invoke: unexpected, withAccountAccess: unexpected },
    async restoreSession(value, check) {
      await check();
      return getSession(value) ?? unexpected();
    },
  });
  t.after(async () => { pagePermissionGrants.clearSession(id); await real.close(); });
  const observed: Array<{ caller: string; guard: Guard }> = [];
  let route: Gateway['answerPluginCall'] = real.answerPluginCall;
  const gateway: Gateway = {
    answerPluginCall(caller, value, raw, guard) {
      assert.ok(guard?.receipt);
      assert.equal(guard.receipt.committed, false);
      observed.push({ caller, guard });
      return route(caller, value, raw, guard);
    },
  };
  const device = {
    canAuthorize: (peer: string) => peer === 'origin' && state.paired,
    getRemoteLinkCloseEpoch: () => state.epoch,
    captureRemoteAgentAccess(peer: string, readOnly: boolean) {
      assert.equal(readOnly, true);
      const current = () => assert.ok(device.canAuthorize(peer));
      return Object.assign(() => { lease.assertCurrent(); current(); }, { assertDeliveryCurrent: current });
    },
  };
  const registry = createRequestDocumentRegistry();
  const live = createLiveRuntimePorts({
    lease: () => lease, holdGeneration: () => state.generation, assertWritable: () => lease.assertCurrent(),
    gateway: () => gateway, pluginRevision: () => JSON.stringify([key, ghost.approval.revision]),
    device: () => null, memory: () => null, protection: () => null,
  });
  live.beginStartup()({ credentials, current: runtime.current });
  const ports: PluginAnswerPorts = {
    profileDir: profile, lease: () => lease, readOwnerStamp: () => owner, plugins: () => runtime,
    profileHoldGeneration: () => state.generation, isHeldForDesktop: () => state.held,
    isOwnerBoundaryPending: () => state.boundary, capturePluginAnswer: live.ports.capturePluginAnswer,
    captureDocument: (request, admission) => registry.capture(request, () => owner, admission),
    gateway: () => gateway, device: () => device,
    session(value) {
      const row = read.get(value) as { id: string; clearedAt: number | null } | undefined;
      return row ? { ...row, instance: session.instanceId, sharedTask: state.shared } : null;
    },
  };
  const source = createPluginAnswerSource(ports);
  const window = new AbortController();
  const registration = { document: randomUUID(), connection: Symbol(), owner: { ...owner }, signal: window.signal };
  function request(bind = true) {
    const stream = new AbortController();
    const checks: Array<() => boolean> = [], done: Array<() => void> = [];
    const request: HostIpcHandlerContext = {
      caller: 'local', callerDocument: registration.document, owner: { ...owner }, signal: stream.signal,
      assertCallerAuthorized() { assert.ok(state.authorized); },
      registerReplyCheck: fn => checks.push(fn), onReplyFinished: fn => done.push(fn),
    };
    if (bind) registry.bindAuthenticatedRequest(request, registration);
    const remote = (raw: unknown = input, ctx: DeviceLinkInvokeContext = { ...context }) =>
      runDeviceLinkInvokeContext(ctx, () => source.remote(request, id, raw));
    return { stream, request, remote, local: (raw: unknown = input) => source.local(request, id, raw),
      valid: () => checks.length > 0 && checks.every(check => check()), finish: () => done.forEach(fn => fn()) };
  }
  return { gateway: real, request, source, owner, window, state, hooks, session, ghost, hold, observed, pipe, cards, id, ports,
    clear: () => db.prepare('UPDATE sessions SET cleared_at=2 WHERE id=?').run(id),
    delivered: () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '',
    useRoute(fn: typeof route) { route = fn; } };
}

test('the Node view gateway refuses same-account session pages and withholds an in-flight read after revocation', async t => {
  const f = fixture(t, name => name.endsWith(`_${MCP_APP_REVISION_KEY_STORAGE_KEY}`) ? 'a'.repeat(64) : null);
  const invoke = (input: unknown) => runDeviceLinkInvokeContext({ ...context, channel: MCP_APPS_INVOKE },
    () => f.gateway.invoke('device:origin', f.id, input));
  await assert.rejects(invoke({ op: 'open-session' }), { message: 'MCP_APP_SESSION_UNAVAILABLE' });

  const server = { id: 'gateway_view_fixture', name: 'Gateway view fixture', transport: 'http' as const, url: 'https://gateway.example.invalid/mcp' };
  await f.gateway.customMcp.createCustomMcpServer({ ...server, headers: {} });
  await f.gateway.prepareMcpProviders([]);
  const uri = 'ui://gateway/form';
  const tool = { name: 'form', inputSchema: { type: 'object' as const }, _meta: { ui: { resourceUri: uri } } };
  const content = { version: 1, serverId: server.id, serverRevision: f.gateway.host.serverRevision(server),
    resourceUri: uri, tool, arguments: {}, result: { content: [] } };
  host.db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(randomUUID(), 'card', f.id, 'assistant', JSON.stringify({ mcpApp: content }), JSON.stringify({ mcpApp: true }), 2);

  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let pause = false;
  const read = async () => {
    if (pause) {
      entered.resolve();
      await resume.promise;
    }
    return { contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: '<p>Private view</p>' }] };
  };
  t.mock.method(AppConnection.prototype, 'getClient', async () => ({
    getServerCapabilities: () => ({ tools: {}, resources: {} }),
    listTools: async () => ({ tools: [tool] }),
    readResource: read,
  }));
  const opened = await invoke({ op: 'open', clientId: 'card' }) as McpAppDocument;
  assert.equal(opened.html, '<p>Private view</p>');
  await invoke({ op: 'teardown', viewId: opened.viewId, alreadyNotified: true });

  pause = true;
  const late = assert.rejects(invoke({ op: 'open', clientId: 'card' }), { message: 'MCP_APP_OWNER_CHANGED' });
  await Promise.race([entered.promise, late.then(() => assert.fail('open ended before reading the resource'))]);
  f.state.boundary = true;
  try {
    resume.resolve();
    await late;
  } finally { f.state.boundary = false; }
});

for (const path of ['local', 'remote'] as const) {
  test(`${path} approved delivery survives only a post-commit hold`, async t => {
    const f = fixture(t), req = f.request();
    f.hooks.result = f.hold;
    assert.deepEqual(await req[path](), { ok: true, result: 'once' });
    assert.deepEqual([f.state.prompts, f.state.accepted, f.delivered()], [1, 1, 'once']);
    assert.equal(f.observed[0].guard.receipt?.committed, true);
    assert.match(f.observed[0].caller, path === 'local' ? /^renderer:/ : /^device:origin$/);
    assert.equal(req.valid(), true);
    req.stream.abort();
    assert.equal(req.valid(), false);
  });

  test(`${path} manual refusal cannot commit or reach the plugin`, async t => {
    const f = fixture(t), req = f.request();
    f.state.approved = false;
    assert.deepEqual(await req[path](), { ok: false, message: '' });
    assert.equal(f.observed[0].guard.receipt?.committed, false);
    assert.equal(f.state.prompts, 1);
    assert.equal(f.delivered(), '');
    f.hold();
    assert.equal(req.valid(), false);
  });

  test(`${path} a negative tool result cannot borrow delivery authority`, async t => {
    const f = fixture(t), req = f.request();
    f.state.success = false;
    f.hooks.result = f.hold;
    await assert.rejects(req[path]());
    assert.equal(f.delivered(), 'once');
    assert.equal(f.observed[0].guard.receipt?.committed, false);
    assert.equal(req.valid(), false);
  });

  for (const reason of ['hold', 'hold cycle', 'stream', 'permission', 'revision', 'instance', 'owner', 'database'] as const) {
    test(`${path} loses ${reason} during approval with no dispatch`, async t => {
      const f = fixture(t), req = f.request();
      f.hooks.before = () => {
        switch (reason) {
          case 'hold': f.hold(); break;
          case 'hold cycle': f.hold(); f.state.held = false; break;
          case 'stream': req.stream.abort(); break;
          case 'permission': f.state.authorized = false; break;
          case 'revision': f.ghost.approval.revision = 'r2'; break;
          case 'instance': f.session.instanceId = randomUUID(); break;
          case 'owner': f.owner.ownerGeneration++; break;
          case 'database': host.replaceDb(); break;
        }
      };
      await assert.rejects(req[path]());
      assert.equal(f.state.prompts, 1);
      assert.equal(f.delivered(), '');
      assert.equal(f.observed[0].guard.receipt?.committed, false);
      assert.equal(req.valid(), false);
    });
  }

  for (const reason of ['instance', 'clearedAt', 'revision', 'database', 'gateway', 'shared', 'disabled'] as const) {
    test(`${path} rechecks ${reason} at final send`, async t => {
      const f = fixture(t), req = f.request();
      assert.deepEqual(await req[path](), { ok: true, result: 'once' });
      f.hold();
      assert.equal(req.valid(), true);
      switch (reason) {
        case 'instance': f.session.instanceId = randomUUID(); break;
        case 'clearedAt': f.clear(); break;
        case 'revision': f.ghost.approval.revision = 'next'; break;
        case 'database': host.replaceDb(); break;
        case 'gateway': {
          const next = { ...f.ports.gateway()! };
          f.ports.gateway = () => next;
          break;
        }
        case 'shared': f.state.shared = true; break;
        case 'disabled': f.ghost.enabled = false; break;
      }
      assert.equal(req.valid(), false);
      assert.equal(f.delivered(), 'once');
    });
  }

  test(`${path} refuses forged routing fields before approval`, async t => {
    const f = fixture(t);
    await assert.rejects(f.request()[path]({ ...input, controllerDeviceId: 'origin' }));
    await assert.rejects(f.request()[path]({ ...input, caller: 'renderer:1' }));
    assert.equal(f.observed.length, 0);
    assert.equal(f.delivered(), '');
  });
}

test('only a bound local request gets a stable caller per registration', async t => {
  const f = fixture(t);
  await assert.rejects(f.request(false).local());
  await assert.rejects(runDeviceLinkInvokeContext(context, () => f.request().local()));
  assert.equal(f.observed.length, 0);
  f.state.approved = false;
  const first = f.request();
  await first.local();
  assert.equal(first.valid(), true);
  first.finish();
  assert.equal(first.valid(), false);
  await f.request().local();
  assert.equal(f.observed[0].caller, f.observed[1].caller);
  assert.notEqual(f.observed[0].caller, 'renderer:' + first.request.callerDocument);
  assert.equal(f.delivered(), '');
});

test('window retirement during approval stops dispatch', async t => {
  const f = fixture(t), req = f.request();
  f.hooks.before = () => f.window.abort();
  await assert.rejects(req.local());
  assert.equal(f.state.prompts, 1);
  assert.equal(f.delivered(), '');
});

test('device calls require a paired peer in the original invoke context', async t => {
  const f = fixture(t), req = f.request(false);
  await assert.rejects(f.source.remote(req.request, f.id, input));
  await assert.rejects(req.remote(input, { ...context, channel: 'other' }));
  await assert.rejects(req.remote(input, { ...context, controllerDeviceId: 'unknown' }));
  await assert.rejects(req.remote(input, { ...context, sharedTask: {} as DeviceLinkInvokeContext['sharedTask'] }));
  assert.equal(f.observed.length, 0);
  assert.equal(f.delivered(), '');
});

test('same device id reconnect invalidates the original response', async t => {
  const f = fixture(t), req = f.request(false);
  assert.deepEqual(await req.remote(), { ok: true, result: 'once' });
  assert.equal(req.valid(), true);
  f.state.epoch++;
  assert.equal(req.valid(), false);
  assert.equal(f.delivered(), 'once');
});

test('revocation at the device before dispatch aborts the grant', async t => {
  const f = fixture(t), req = f.request(false);
  f.hooks.before = () => { f.state.paired = false; };
  await assert.rejects(req.remote());
  assert.equal(f.delivered(), '');
});

for (const path of ['local', 'remote'] as const) {
  test(`${path} reserves a single dispatch even if the runner retries the same grant`, async t => {
    const f = fixture(t);
    const scope = new AsyncLocalStorage<Guard>();
    const service = createMcpAppsService({
      ...f.cards, currentOwner: () => getCurrentDbClientSnapshot() ?? undefined,
      localPluginEnvironment: () => undefined, readAppServer: unexpected, getMcpAppRevisionKey: unexpected,
    } satisfies McpAppsServicePorts);
    let blocked = false;
    f.useRoute(createHostAnswerRoute({
      assertSession: service.assertSession, authorize: service.authorizeCall,
      resolveTool: () => ({ ok: true, instance: key, revision: f.ghost.approval.revision,
        ghostId: 'hello', namespace: 'acme', tool: { name: 'submit' } }),
      async run(grant, args, signal) {
        await grant.assertCurrent();
        const dispatcher = guardAnswerDispatcher(f.pipe, scope.getStore());
        const call = { ghostId: grant.instance, sessionId: f.id, tool: grant.tool, args, signal };
        const original = dispatcher.callGhostTool(call);
        try { await dispatcher.callGhostTool(call); }
        catch (error) { assert.match(String(error), /ANSWER_CALL_CHANGED/); blocked = true; }
        const result = await original;
        assert.ok(result.ok);
        return { content: [{ type: 'text', text: String(result.result) }] };
      },
    }, scope));
    assert.deepEqual(await f.request()[path](), { ok: true, result: 'once' });
    assert.equal(f.delivered(), 'once');
    assert.equal(f.state.accepted, 1);
    assert.ok(blocked);
  });

  test(`${path} loses the original instance while the pipe returns its accepted result`, async t => {
    const f = fixture(t), req = f.request();
    f.hooks.result = () => { f.session.instanceId = randomUUID(); };
    await assert.rejects(req[path]());
    assert.equal(f.delivered(), 'once');
    assert.equal(f.state.accepted, 1);
    assert.equal(req.valid(), false);
  });
}

test('a new device service with the same id and epoch cannot claim a pending reply', async t => {
  const f = fixture(t), req = f.request(false);
  await req.remote();
  const replacement = { ...f.ports.device()! };
  f.ports.device = () => replacement;
  assert.equal(req.valid(), false);
});

test('a local reply is bound to the original document through final send', async t => {
  const f = fixture(t), req = f.request();
  await req.local();
  assert.equal(req.valid(), true);
  f.window.abort();
  assert.equal(req.valid(), false);
});

test('a mismatched session row cannot authorize the clicked task', async t => {
  const f = fixture(t);
  const session = f.ports.session(f.id)!;
  f.ports.session = () => ({ ...session, id: 'other' });
  await assert.rejects(f.request().local());
  await assert.rejects(f.request(false).remote());
  assert.equal(f.observed.length, 0);
  assert.equal(f.delivered(), '');
});

function insertColdReceipt() {
  const row = { id: randomUUID(), pluginId: key, operation: 'create' as const, targetId: '',
    requestKey: randomUUID(), fingerprint: 'content', payload: '{}', revision: 1, createdAt: 2 };
  host.db.prepare(`INSERT INTO sessions(id,created_at,updated_at,source,permission_mode,agent_kind)
    VALUES (?,1,1,'plugin','ask','codex')`).run(row.id);
  host.db.prepare(`INSERT INTO plugin_task_requests(id,plugin_id,operation,target_id,request_key,fingerprint,payload,revision,created_at)
    VALUES (@id,@pluginId,@operation,@targetId,@requestKey,@fingerprint,@payload,@revision,@createdAt)`).run(row);
  return row;
}

test('cold receipt loses authority on start even if cold again, changed rows and database replacement', () => {
  for (const change of ['started', 'plan', 'cleared', 'receipt', 'database', 'retire']) {
    const receipt = insertColdReceipt();
    let watch: (() => void) | undefined;
    let live = false;
    const proof = captureColdPluginTask(getCurrentDbClientSnapshot()!, receipt, 1, {
      isLive: () => live,
      watchStart(id, invalidate) {
        assert.equal(id, receipt.id);
        watch = invalidate;
        return () => { watch = undefined; };
      },
    });
    proof.assertCurrent();
    assert.ok(watch);
    if (change === 'started') {
      live = true;
      watch();
      live = false;
    }
    if (change === 'cleared') host.db.prepare('UPDATE sessions SET cleared_at=3 WHERE id=?').run(receipt.id);
    if (change === 'plan') host.db.prepare('UPDATE sessions SET plan_mode_enabled=1 WHERE id=?').run(receipt.id);
    if (change === 'receipt') host.db.prepare("UPDATE plugin_task_requests SET fingerprint='other' WHERE id=?").run(receipt.id);
    if (change === 'database') host.replaceDb();
    if (change === 'retire') proof.invalidate();
    assert.throws(proof.assertCurrent, /PERMISSION_DENIED/);
    assert.equal(watch, undefined);
    host.db.prepare('UPDATE sessions SET plan_mode_enabled=0,cleared_at=NULL WHERE id=?').run(receipt.id);
    assert.throws(proof.assertCurrent, /PERMISSION_DENIED/);
    assert.deepEqual(host.db.prepare('SELECT permission_mode FROM sessions WHERE id=?').get(receipt.id), { permission_mode: 'ask' });
  }
});

test('pending origin crosses the local answer gateway once and cannot outlive lost delivery', async t => {
  const f = fixture(t);
  const origins = createPluginTaskOrigins();
  origins.reset(true);
  const req = f.request();
  Object.assign(req.request, { nativeHostInstance: 'native' });
  const row = insertColdReceipt();
  let claimed: ReturnType<typeof origins.claimOrigin> = null;
  const captured = () => claimed;
  f.ports.captureTaskSource = (request, registration, id) => {
    assert.equal(request, req.request);
    assert.equal(id, f.id);
    assert.equal(registration.document, request.callerDocument);
    return { lease: host.lease, assertCurrent: () => host.lease.assertCurrent() };
  };
  f.hooks.sent = callId => {
    origins.sent(f.pipe, key, callId);
    const capture = origins.begin(key, callId, row.requestKey, revision => assert.equal(revision, 'r1'));
    assert.ok(capture);
    const proof = captureColdPluginTask(getCurrentDbClientSnapshot()!, row, 1, {
      isLive: () => false, watchStart: () => () => {},
    });
    capture(row, proof);
    claimed = origins.claimOrigin(key, row.id);
    assert.equal(claimed?.origin.request, req.request);
    assert.equal(claimed?.origin.sessionId, f.id);
    assert.equal(claimed?.cold, proof);
    proof.invalidate();
    assert.equal(origins.claimOrigin(key, row.id), null);
  };
  f.hooks.result = () => req.stream.abort();
  await assert.rejects(req.local());
  const claim = captured();
  assert.ok(claim);
  assert.throws(claim.check);
  await assert.rejects(req.local());
  assert.deepEqual([f.state.prompts, f.state.accepted, f.delivered()], [1, 1, 'once']);
});
