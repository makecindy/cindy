import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import syncFs from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { chromium } from 'playwright-core';

import { beginAppSessionBoundary, commitVolatileAppSession, getActiveDataOwnerPushStamp, LOCAL_DATA_OWNER_ID } from '../../../desktop/src/main/appSessionState.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.ts';
import { pluginInstanceRegistryPath } from '../../../desktop/src/main/cindy-brain/pluginInstanceRegistry.ts';
import { PROVISIONING_STATE_FILE, readBuiltinTombstones } from '../../../desktop/src/main/cindy-brain/builtinGhostProvisioner.ts';
import { GhostInstallReceiptStore } from '../../../desktop/src/main/cindy-brain/ghostInstallReceipt.ts';
import { installedGhostPhysicalRelId } from '../../../desktop/src/shared/pluginIdentity.ts';
import { GhostRuntime } from '../../../desktop/src/main/cindy-brain/runtime/GhostRuntime.ts';
import { loadGhostRecentIds, markGhostRecentlyUsed } from '../../../desktop/src/main/cindy-brain/ghostRecentUsageStore.ts';
import { markGhostRecommendationInstalled, readGhostRecommendationEntries } from '../../../desktop/src/main/cindy-brain/ghostRecommendationStore.ts';
import { markGhostUnread, readGhostUnread } from '../../../desktop/src/main/cindy-brain/ghostUnreadStore.ts';
import { LibraryVault, libraryOrphanStateFile, readLibraryOverviewCold } from '../../../desktop/src/main/cindy-brain/libraryVault.ts';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.ts';
import { installedGhostStoragePart, pluginStoragePart } from '../../../desktop/src/shared/pluginIdentity.ts';
import { createForgeInstallAutoConsentStore, isApprovedForgeInstallReceiver } from '../../../desktop/src/main/cindy-brain/ghostInstallAutoConsent.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createHostToolService } from '../agent/host-tools.ts';
import { makerScheduleIpcBindings } from '../ipc-bindings/maker-schedule.ts';
import { createHostConfirmations } from '../host-confirmations.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostProfileCoexistenceMonitor } from '../agent/profile-coexistence.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostGhostManager } from '../plugins-installed.ts';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { chromiumUnavailable, testChromiumExecutable } from '../test-support/hook-plugin-fixture.mjs';
import { prepareHostPluginAssets } from './assets.mjs';
import { createHeadlessPluginSandbox } from './chromium-sandbox.ts';
import { createSchedulePluginCheck } from '../agent/schedulePluginCheckCore.ts';
import { createHostPluginRuntime } from './runtime.ts';

const require = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const JSZip = require('jszip');
const holdMessage = 'HOST_PROFILE_IN_USE_BY_DESKTOP: fixture profile in use';
const held = { ok: false, errorCode: 'PRECONDITION_FAILED', message: holdMessage };
const executablePath = testChromiumExecutable();
const realPage = { skip: !executablePath && chromiumUnavailable, timeout: 20_000 };

const logic = `
  cindy.onHostMessage(async message => {
    if (message.type === 'event') {
      const events = JSON.parse(localStorage.getItem('events') ?? '[]');
      events.push(message.data?.sessionId);
      localStorage.setItem('events', JSON.stringify(events));
      if (message.hookId) localStorage.setItem('hookId', message.hookId);
      return;
    }
    if (message.type !== 'tool-call') return;
    let result;
    if (message.args.request) result = await cindy.send({ ...message.args.request, callId: message.callId });
    else if (message.args.node) result = await cindy.node.request({
      method: typeof message.args.node === 'string' ? message.args.node : 'echo',
      params: message.args.marker,
    });
    else result = true;
    if (message.args.loseReceipt) {
      localStorage.setItem('staged', JSON.stringify(result));
      return;
    }
    await cindy.send({ type: 'tool-result', callId: message.callId, ok: true, result });
  });
`;
const nodeWorker = String.raw`
  require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
    const request = JSON.parse(line);
    if (request.method === 'pending') {
      require('node:fs').writeFileSync(request.params, 'started');
      return;
    }
    if (request.id === undefined) return;
    let result = process.pid;
    if (request.method === 'approved-services') {
      const tools = await cindy.host.call('cindy_helper', 'terminal_list', {});
      const denied = await cindy.host.call('cindy_helper', 'storage_request', { op: 'targets' });
      const response = await cindy.fetch({ url: 'https://example.invalid/account' });
      result = { jobs: JSON.parse(tools.content[0].text).jobs,
        denied: JSON.parse(denied.content[0].text).errorCode, response };
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
  });
`;

async function fixture(t, { executable, resident = true, node = false, services = false, restartWithJournal = false, retainedBuiltin = false, badge = false, ghostId = 'pause-fixture', forge = false, onCleaned } = {}) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-plugin-pause-'));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: null });
  commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const ownerId = LOCAL_DATA_OWNER_ID;
  const root = (...parts) => ownerScopedPath(profile, ownerId, ...parts);
  let runtime;
  const cleaned = [];
  let desktopPresent = restartWithJournal || retainedBuiltin;
  const managerOptions = { userDataDir: profile, ownerId, onUninstallSourceState: async (part, context) => {
    if (!runtime) throw new Error('Plugin account cleanup is unavailable');
    const complete = await runtime.cleanupUninstalledSource(part, context);
    cleaned.push(part);
    await onCleaned?.();
    return complete;
  } };
  let manager = createHostGhostManager(managerOptions);
  cleanup.after(() => manager.disposeNotificationIndex());
  const zip = new JSZip();
  zip.file('ghost.json', JSON.stringify({
    schemaVersion: 3, minCindyVersion: '0.1.61', id: ghostId,
    name: 'Pause fixture', kind: 'chip', version: '1.0.0', entry: 'main.js',
    settingsHtml: 'panel.html', ...(resident ? { launch: 'resident' } : {}),
    subscribe: { hooks: ['will-tool-call', 'did-tool-result'], topics: ['session'] },
    tools: [{ name: 'echo', description: 'synthetic tool', parameters: { type: 'object' } }],
    ...(services ? { agent: { hostTools: ['terminal'] } } : {}),
    network: { hosts: ['example.invalid'], ...(services ? { secrets: [{ key: 'fixture', label: 'Fixture',
      inject: { header: 'Authorization', format: 'Bearer {value}' } }] } : {}) }, library: true, notify: true,
    ...(badge ? { badge: true, panel: { html: 'panel.html' } } : {}),
    ...(node ? { node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio', lifecycle: 'resident' } } : {}),
  }));
  zip.file('main.js', logic);
  zip.file('panel.html', '<!doctype html><html><body>Isolation fixture</body></html>');
  if (node) zip.file('worker.cjs', nodeWorker);
  const archive = path.join(profile, 'pause.cindy');
  await fs.writeFile(archive, await zip.generateAsync({ type: 'nodebuffer' }));
  const installed = await manager.install(archive, {
    namespace: null, uiCapabilityApproved: true, ...(forge ? { installOrigin: 'agent-forge' } : {}),
  });
  assert.ok(installed.ghost, JSON.stringify(installed));
  const id = installedGhostStoragePart(installed.ghost);
  let retiredPlugin;
  if (retainedBuiltin) {
    const manifest = JSON.parse(await zip.file('ghost.json').async('string'));
    zip.file('ghost.json', JSON.stringify({ ...manifest, id: 'retired-builtin' }));
    const retiredArchive = path.join(profile, 'retired.cindy');
    await fs.writeFile(retiredArchive, await zip.generateAsync({ type: 'nodebuffer' }));
    const { ghost } = await manager.install(retiredArchive, { namespace: null, uiCapabilityApproved: true });
    assert.ok(ghost);
    retiredPlugin = ghost;
    const receipts = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    await receipts.writePendingMutation(installedGhostPhysicalRelId(ghost), { kind: 'uninstall', builtinTombstone: true });
    await fs.writeFile(root('cindy-brain', PROVISIONING_STATE_FILE), '{broken', { flag: 'wx' });
  }
  if (restartWithJournal) {
    const removal = await manager.uninstall(installedGhostPhysicalRelId(installed.ghost));
    assert.equal(removal.rejection?.code, 'io');
  }
  if (desktopPresent) {
    manager.disposeNotificationIndex();
    manager = createHostGhostManager(managerOptions);
  }
  const assets = executable ? { ...await prepareHostPluginAssets(), executablePath: executable }
    : { bridgeSource: '', executablePath: null, nodeWorker: '', libraryWorker: '', close: async () => {} };
  cleanup.after(() => assets.close());
  const pushes = [];
  const warnings = [];
  const terminalCleanup = [];
  const log = { trace() {}, debug() {}, info() {}, warn(message) { warnings.push(message); }, error() {}, fatal() {}, child() { return this; } };
  let hostTools;
  if (services) {
    const db = { drizzle: {} };
    setCurrentDbClient(db, ownerId);
    cleanup.after(() => clearCurrentDbClient(db));
    const confirmations = createHostConfirmations({ current: () => true });
    cleanup.after(() => confirmations.close());
    hostTools = createHostToolService({ profileDir: profile, ownerId, current: () => true,
      owner: getActiveDataOwnerPushStamp, getGhost: key => manager.findInstalledInstance(key),
      getSession: () => undefined, confirmations, t: key => key });
    cleanup.after(() => hostTools.close());
  }
  const secrets = new Map();
  runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId, manager, assets, log, isProfileHeld: () => desktopPresent,
    credentials: { read: key => secrets.get(key) ?? null, write: (key, value) => secrets.set(key, value),
      remove: key => secrets.delete(key) }, hostToolRequest: hostTools?.request,
    getLoginEmail: () => null, getSession: () => undefined, invalidateFileConfirmations() {}, requestFileConfirmation: async () => false,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    onPluginStopped: id => terminalCleanup.push(id),
    publish: (channel, payload) => pushes.push({ channel, payload }),
  });
  if (desktopPresent) runtime.pauseForDesktop(holdMessage);
  cleanup.after(() => runtime.close());
  const gateway = runtime.taskPlugins.getGhostSubscriptionGateway();
  const call = args => runtime.callTool({ ghostId: id, tool: 'echo', args: args ?? {}, timeoutMs: 2_500 });
  const control = () => runtime.taskPlugins.screenGhostControlPoint('will-tool-call',
    { engine: 'pi', phase: 'call', sessionId: 'task', toolName: 'read', toolCallId: 'tool', input: {} },
    { pluginId: id, onFailure: 'block' });
  return { root, manager, runtime, id, archive, retiredPlugin, installed: installed.ghost, cleaned, gateway, call, control, pushes, warnings, terminalCleanup,
    desktopEntered: () => { desktopPresent = true; }, desktopExited: () => { desktopPresent = false; },
    hold: () => runtime.pauseForDesktop(holdMessage) };
}

function installBrowserSubstitute(t, { beforePage, beforeBinding, beforeToolAnswer } = {}) {
  const pages = [];
  let contextCount = 0;
  let contextsClosed = 0;
  let browsersClosed = 0;
  let closeObserver;
  const received = [];
  t.mock.method(chromium, 'launch', async () => {
    const browser = {
      once() {}, isConnected: () => true, async close() { browsersClosed++; },
      async newContext() {
        contextCount++;
        return {
          once() {}, on() {}, route() {}, routeWebSocket() {},
          async close() { contextsClosed++; }, browser: () => browser,
          async newPage() {
            await beforePage?.();
            let closed = false;
            let binding, loadUrl;
            const frame = { url: () => loadUrl };
            const page = {
              on() {}, isClosed: () => closed, mainFrame: () => frame, route() {},
              async close() { closed = true; closeObserver?.(); },
              async exposeBinding(_name, handler) {
                if (beforeBinding) await beforeBinding(page);
                binding = handler;
              },
              async goto(url) { loadUrl = url; },
              async addScriptTag() {},
              async evaluateHandle() {
                return { async evaluate(_deliver, envelope) {
                  received.push(envelope);
                  if (envelope.type === 'tool-call') {
                    const request = envelope.args.request;
                    const result = request ? await page.send('send', { ...request, callId: envelope.callId }) : true;
                    await beforeToolAnswer?.(result);
                    await page.send('send', { type: 'tool-result', callId: envelope.callId, ok: true, result });
                  }
                  return true;
                } };
              },
              send(kind, payload) { return binding({ page, frame }, kind, payload); },
            };
            pages.push(page);
            return page;
          },
        };
      },
    };
    return browser;
  });
  return { pages, received, contexts: () => contextCount, contextsClosed: () => contextsClosed,
    browsersClosed: () => browsersClosed, observeClose: observer => { closeObserver = observer; } };
}

async function filesIn(root) {
  const paths = await fs.readdir(root, { recursive: true, withFileTypes: true });
  return Object.fromEntries(await Promise.all(paths.filter(item => item.isFile()).map(async item => {
    const file = path.join(item.parentPath, item.name);
    return [path.relative(root, file), await fs.readFile(file, 'base64')];
  })));
}

test('Host pauses an approved install without changing receipt or KV, and restarts on demand in the same partition', async t => {
  const browser = installBrowserSubstitute(t);
  const f = await fixture(t, { resident: false });
  const kvFile = f.root('ghost-kv', f.id + '.json');
  await fs.mkdir(path.dirname(kvFile), { recursive: true });
  await fs.writeFile(kvFile, '{"saved":"before"}');
  const receipts = await filesIn(f.root('ghost-install-state'));
  assert.ok(Object.keys(receipts).length > 0);
  await f.runtime.reconcile();
  assert.equal(browser.pages.length, 0);
  assert.deepEqual(await f.call(), { ok: true, result: true });

  f.hold();
  assert.equal(browser.pages[0].isClosed(), true);
  assert.deepEqual(await f.call(), held);
  assert.equal(f.runtime.getGhost(f.id).enabled, true);
  await assert.rejects(f.runtime.openPage(f.id, 'panel.html'), { code: 'PRECONDITION_FAILED' });
  await f.runtime.resumeAfterDesktop();
  assert.equal(browser.pages.length, 1);
  assert.deepEqual(await f.call(), { ok: true, result: true });
  assert.equal(browser.contexts(), 1);
  assert.deepEqual(await filesIn(f.root('ghost-install-state')), receipts);
  assert.equal(await fs.readFile(kvFile, 'utf8'), '{"saved":"before"}');
});

test('Host drops held plugin notifications and observer events, then keeps the native block policy', async t => {
  const browser = installBrowserSubstitute(t);
  const f = await fixture(t);
  await f.runtime.reconcile();
  assert.equal((await f.call()).ok, true);
  const page = browser.pages[0];
  assert.equal((await page.send('send', { type: 'notify', text: 'before the hold' })).ok, true);
  assert.ok(f.pushes.some(push => push.channel === 'ghosts:notify'));
  f.pushes.length = 0;
  const installed = f.runtime.getGhost(f.id);
  browser.observeClose(() => f.gateway.publishIndexed([installed], 'session', 'did-session-switched', { sessionId: 'closing' }));
  for (let round = 0; round < 3; round++) {
    const pending = f.control();
    assert.equal(browser.received.at(-1)?.name, 'will-tool-call');
    f.hold();
    if (round === 0) {
      await assert.rejects(page.send('send', { type: 'notify', text: 'while held' }), { code: 'PRECONDITION_FAILED' });
      await assert.rejects(page.send('send', { type: 'host-tool-request', server: 'cindy_helper', tool: 'terminal_start' }),
        { code: 'PRECONDITION_FAILED' });
      assert.deepEqual(f.pushes, [], 'stopping a resident must not publish a plugin state notification');
      assert.deepEqual(f.terminalCleanup, [], 'pause preserves existing plugin terminals');
    }
    assert.equal((await pending).action, 'block');
    for (let turn = 0; turn < 4; turn++) assert.equal((await f.control()).action, 'block');
    f.gateway.publishIndexed([installed], 'session', 'did-session-switched', { sessionId: 'held' });
    await f.runtime.resumeAfterDesktop();
    assert.equal((await f.call()).ok, true);
  }
  browser.observeClose(undefined);
  f.gateway.publishIndexed([installed], 'session', 'did-session-switched', { sessionId: 'resumed' });
  assert.deepEqual(browser.received.filter(event => event.topic === 'session').map(event => event.data.sessionId), ['resumed']);
  assert.ok(f.pushes.every(push => push.channel !== 'ghosts:notify'));
  assert.equal(f.warnings.includes('ghost control point failed'), false);
});

function interruptibleUpload(t) {
  let admitUpload, finishUpload;
  let writes = 0;
  const admitted = new Promise(resolve => { admitUpload = resolve; });
  const finished = new Promise(resolve => { finishUpload = resolve; });
  const fakeFetch = async (_url, init) => {
    writes++;
    admitUpload();
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => { finishUpload(); reject(new Error('simulated disconnect after acceptance')); }, { once: true });
    });
  };
  t.mock.method(hostOutbound, 'guardedOutboundFetch', fakeFetch);
  t.mock.method(hostOutbound, 'outboundFetch', fakeFetch);
  return { admitted, finished, count: () => writes };
}

const externalUpload = { request: { type: 'fetch-request', url: 'https://example.invalid/upload', method: 'POST', body: 'synthetic' } };

function profileMonitor(t, f, beforeInputRelease = () => {}) {
  let desktops = [];
  let inputHeld = false;
  let rebuilt = 0;
  let refreshed = 0;
  const attempts = [];
  const plugins = {
    pauseForDesktop: f.runtime.pauseForDesktop,
    pluginPauseFailure: f.runtime.pluginPauseFailure,
    resumeAfterDesktop() {
      assert.equal(inputHeld, false);
      const attempt = f.runtime.resumeAfterDesktop();
      attempts.push(attempt);
      return attempt;
    },
  };
  const monitor = createHostProfileCoexistenceMonitor({
    scan: async () => desktops, registryDir: f.root('fixture-registry'), message: holdMessage,
    isCurrent: () => true, setState() {}, log: { warn() {} },
    getPlugins: () => plugins, refreshPlugins: async () => { refreshed++; },
    onInputReleased: () => { rebuilt++; },
    input: {
      isHeldForDesktop: () => inputHeld,
      holdForDesktop() { inputHeld = true; },
      async releaseDesktopHold() { beforeInputRelease(); inputHeld = false; return true; },
    },
  });
  t.after(() => monitor.stop());
  return {
    async scan(pids) {
      desktops = pids;
      const count = attempts.length;
      await monitor.scanNow();
      return await Promise.all(attempts.slice(count));
    },
    rebuilt: () => rebuilt, refreshed: () => refreshed,
  };
}

test('an unrelated plugin update preserves an automation check at the wait limit', async t => {
  const f = await fixture(t, { resident: false });
  let asked = 0;
  const check = createSchedulePluginCheck({
    readiness: id => f.runtime.controlPointReadiness(id),
    screen: async () => {
      asked++;
      await f.runtime.builtinChanges.stop('other-plugin');
      return { action: 'allow' };
    },
    waitMs: 0,
  }, () => undefined);
  assert.deepEqual(await check('will-schedule-run', {}, { pluginId: f.id, onFailure: 'block' }), { action: 'allow' });
  assert.equal(asked, 1);
});

test('an automation waits for its check plugin through a hold and an update, and a disabled one is not waited for', async t => {
  const f = await fixture(t);
  const ready = () => f.runtime.controlPointReadiness(f.id);
  const beforeHold = ready();
  assert.equal(beforeHold.isCurrent(), true);
  f.hold();
  assert.equal(ready(), null);
  await f.runtime.resumeAfterDesktop();
  assert.equal(beforeHold.isCurrent(), false);
  const beforeUpdate = ready();
  await f.runtime.builtinChanges.stop(f.id);
  assert.equal(ready(), null);
  f.runtime.builtinChanges.resume(f.installed);
  assert.equal(beforeUpdate.isCurrent(), false);
  assert.equal(ready().isCurrent(), true);
  await f.runtime.setEnabled(f.id, false);
  assert.equal(ready().isCurrent(), true);
  assert.equal(f.runtime.controlPointReadiness('missing').isCurrent(), true);
});

test('Host retries a failed pause cleanup and publishes one current list and state', async t => {
  installBrowserSubstitute(t);
  const f = await fixture(t, { resident: false });
  markGhostRecommendationInstalled(f.id);
  const installedAt = readGhostRecommendationEntries().find(entry => entry.id === f.id).installedAt;
  assert.ok(installedAt > 0);
  await f.runtime.reconcile();
  await f.call();
  const dispose = f.runtime.library.disposeGhost.bind(f.runtime.library);
  let calls = 0;
  t.mock.method(f.runtime.library, 'disposeGhost', async id => {
    if (++calls <= 2) throw new Error('temporary fixture cleanup failure /private/fixture');
    await dispose(id);
  });
  let storageAvailable = false;
  const monitor = profileMonitor(t, f, () => {
    if (!storageAvailable) throw new Error('release write failed /private/fixture');
  });
  await monitor.scan([42]);
  assert.deepEqual(await f.call(), held);
  f.pushes.length = 0;
  assert.deepEqual(await monitor.scan([]), []);
  assert.deepEqual(await monitor.scan([]), []);
  const releaseBlocked = await f.call();
  assert.equal(releaseBlocked.errorCode, 'PRECONDITION_FAILED');
  assert.equal(releaseBlocked.reason, 'HOST_PROFILE_RELEASE_FAILED');
  assert.doesNotMatch(releaseBlocked.message, /fixture|HOST_PROFILE_IN_USE_BY_DESKTOP/);
  await monitor.scan([42]);
  assert.deepEqual(await f.call(), held);
  storageAvailable = true;
  assert.deepEqual(await monitor.scan([]), []);
  assert.deepEqual(await monitor.scan([]), [false]);
  const blocked = await f.call();
  assert.equal(blocked.errorCode, 'PRECONDITION_FAILED');
  assert.equal(blocked.reason, 'HOST_PROFILE_RELEASE_FAILED');
  assert.doesNotMatch(blocked.message, /fixture|HOST_PROFILE_IN_USE_BY_DESKTOP/);
  const inventory = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const list = f.manager.listAsync.bind(f.manager);
  const listing = t.mock.method(f.manager, 'listAsync', async (...args) => {
    inventory.resolve();
    await proceed.promise;
    return list(...args);
  });
  const recovered = monitor.scan([]);
  try {
    await inventory.promise;
    assert.deepEqual(await f.call(), blocked);
  } finally {
    proceed.resolve();
    listing.mock.restore();
  }
  assert.deepEqual(await recovered, [true]);
  assert.equal(calls, 3);
  assert.deepEqual(await monitor.scan([]), []);
  assert.equal(monitor.rebuilt(), 1);
  assert.equal(monitor.refreshed(), 1);
  const events = f.pushes.filter(event => ['ghosts:changed', 'ghosts:runtime-changed'].includes(event.channel));
  assert.deepEqual(events.map(event => event.channel), ['ghosts:changed', 'ghosts:runtime-changed']);
  assert.equal(installedGhostStoragePart(events[0].payload.ghosts[0]), f.id);
  assert.equal(events[0].payload.ghosts[0].installedAt, installedAt);
  assert.deepEqual(events[1].payload, f.runtime.runtimeStates());
  assert.deepEqual(await f.call(), { ok: true, result: true });
});

test('Host resumes on a later clear scan when the owner was briefly unavailable', async t => {
  installBrowserSubstitute(t);
  const f = await fixture(t, { resident: false });
  await f.runtime.reconcile();
  const monitor = profileMonitor(t, f);
  await monitor.scan([42]);
  await monitor.scan([]);
  const release = beginAppSessionBoundary();
  try {
    assert.deepEqual(await monitor.scan([]), [false]);
    assert.deepEqual(f.runtime.pluginPauseFailure(), held);
  } finally {
    release();
  }
  assert.deepEqual(await monitor.scan([]), [true]);
  assert.equal(monitor.rebuilt(), 1);
  assert.equal(monitor.refreshed(), 1);
  assert.deepEqual(await f.call(), { ok: true, result: true });
});

test('a completed external write is still uncertain when pause interrupts its tool result', async t => {
  let observed;
  const replied = new Promise(resolve => { observed = resolve; });
  installBrowserSubstitute(t, { beforeToolAnswer: async result => {
    observed(result);
    await new Promise(() => {});
  } });
  const send = t.mock.fn(async () => new Response('accepted'));
  t.mock.method(hostOutbound, 'guardedOutboundFetch', send);
  t.mock.method(hostOutbound, 'outboundFetch', send);
  const f = await fixture(t);
  const pending = f.call(externalUpload);
  assert.equal((await replied).ok, true);
  f.hold();
  assert.equal((await pending).errorCode, 'PLUGIN_DELIVERY_UNKNOWN');
  assert.equal(send.mock.callCount(), 1);
});

test('a plugin request keeps its unavailable-page error when the owner changes outside a hold', async t => {
  const f = await fixture(t, { resident: false });
  let release;
  t.mock.method(hostOutbound, 'outboundFetch', async () => {
    release = beginAppSessionBoundary();
    return new Response('outgoing owner');
  });
  try {
    const result = await f.runtime.network.handleFetchRequest(f.id, { url: 'https://example.invalid/read' });
    assert.equal(result.ok, false);
    assert.match(result.message, /PLUGIN_PAGE_UNAVAILABLE/);
  } finally {
    release?.();
  }
});

test('stopping a still-loading logic page rejects its startup waiter', async t => {
  let entered;
  const pageStarting = new Promise(resolve => { entered = resolve; });
  installBrowserSubstitute(t, { beforePage: async () => {
    entered();
    await new Promise(() => {});
  } });
  const f = await fixture(t, { resident: false });
  const sandbox = createHeadlessPluginSandbox({
    ownerKey: () => 'fixture', isCurrent: () => true, bridgeSource: '',
    send: async () => ({ ok: true }), pageHandler: () => () => new Response(),
  });
  t.after(() => sandbox.close());
  const runtime = new GhostRuntime({ adapter: sandbox.adapter, onStateChanged() {} });
  const loading = runtime.spawn(f.runtime.getGhost(f.id));
  await pageStarting;
  runtime.stop(f.id);
  assert.equal((await loading).ok, false);
  assert.equal(runtime.stateOf(f.id), 'off');
});

test('a logic page refused while maintenance is closing leaves no pending sandbox work behind', async t => {
  installBrowserSubstitute(t);
  const f = await fixture(t, { resident: false });
  const sandbox = createHeadlessPluginSandbox({
    ownerKey: () => 'fixture', isCurrent: () => true, bridgeSource: '', maintenanceClosed: () => true,
    send: async () => ({ ok: true }), pageHandler: () => () => new Response(),
  });
  t.after(() => sandbox.close());
  const runtime = new GhostRuntime({ adapter: sandbox.adapter, onStateChanged() {} });
  assert.equal((await runtime.spawn(f.runtime.getGhost(f.id))).ok, false);
  assert.equal(sandbox.inFlightCount(), 0);
});

test('plugin runtime closes the browser even when a logic-page binding never settles', { timeout: 5_000 }, async t => {
  const installing = Promise.withResolvers();
  const cleanupBinding = Promise.withResolvers();
  const browser = installBrowserSubstitute(t, { beforeBinding(page) {
    installing.resolve(page);
    return cleanupBinding.promise;
  } });
  const f = await fixture(t, { resident: false });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const call = f.call();
  const page = await installing.promise;
  const closing = f.runtime.close();
  try {
    await nextTurn();
    t.mock.timers.tick(2_999);
    await nextTurn();
    assert.equal(page.isClosed(), false, 'page close waits for binding setup');
    assert.equal(browser.contextsClosed(), 0, 'partition close waits for binding setup');
    t.mock.timers.tick(1);
    await nextTurn();
    assert.equal(page.isClosed(), true);
    assert.equal(browser.contextsClosed(), 1);
    assert.equal(browser.browsersClosed(), 1, 'browser closes within the grace limit');
    await closing;
    assert.equal((await call).ok, false);
  } finally {
    cleanupBinding.resolve();
    t.mock.timers.reset();
    await closing;
  }
});

test('pause reports an in-flight Node tool as uncertain without an external fetch', realPage, async t => {
  const f = await fixture(t, { executable: executablePath, node: true });
  await f.runtime.reconcile();
  const marker = f.root('node-tool-started');
  const pending = f.call({ node: 'pending', marker });
  for (;;) {
    t.signal.throwIfAborted();
    try { await fs.access(marker); break; }
    catch { await new Promise(resolve => setTimeout(resolve, 10)); }
  }
  f.hold();
  assert.equal((await pending).errorCode, 'PLUGIN_DELIVERY_UNKNOWN');
});

test('Host reports an interrupted external write as uncertain and never resends it', { timeout: 5_000 }, async t => {
  installBrowserSubstitute(t);
  const transport = interruptibleUpload(t);
  const f = await fixture(t);
  await f.runtime.reconcile();
  const delivery = f.call(externalUpload);
  await transport.admitted;
  f.hold();
  await transport.finished;
  assert.match((await delivery).errorCode ?? '', /^PLUGIN_DELIVERY_UNKNOWN$/);
  await f.runtime.resumeAfterDesktop();
  assert.equal((await f.call()).ok, true);
  assert.equal(transport.count(), 1);
});

test('resident logic and Node resume in the old partition without a replacement approval', realPage, async t => {
  const f = await fixture(t, { executable: executablePath, node: true, services: true });
  await f.runtime.reconcile();
  assert.equal((await f.call()).ok, true);
  const panel = await f.runtime.openPage(f.id, 'panel.html');
  await panel.evaluate(() => { localStorage.setItem('saved', 'before'); document.cookie = 'fixture=old; path=/'; });
  const before = await f.call({ node: true });
  assert.equal(before.ok, true, JSON.stringify(before));
  const receipts = await filesIn(f.root('ghost-install-state'));
  f.hold();
  assert.equal(f.runtime.node.stateOf(f.id), 'off');
  assert.deepEqual(await f.call({ node: true }), held);
  const spawn = GhostRuntime.prototype.spawn;
  let loading;
  t.mock.method(GhostRuntime.prototype, 'spawn', function (...args) {
    loading = spawn.apply(this, args);
    return loading;
  });
  const list = f.manager.listAsync.bind(f.manager);
  t.mock.method(f.manager, 'listAsync', async (...args) => {
    if (loading) await loading;
    return list(...args);
  });
  await f.runtime.resumeAfterDesktop();
  assert.equal((await loading)?.ok, true, 'resident loaded before any external tool call');
  const after = await f.call({ node: true });
  assert.equal(after.ok, true, JSON.stringify(after));
  assert.equal(before.result.ok, true, JSON.stringify(before.result));
  assert.equal(after.result.ok, true, JSON.stringify(after.result));
  assert.notEqual(before.result.result, after.result.result);
  assert.deepEqual(await panel.evaluate(() => [localStorage.getItem('saved'), document.cookie]), ['before', 'fixture=old']);
  f.runtime.secret.storeGhostSecret(f.id, 'fixture', 'synthetic-test-value');
  const requests = [];
  t.mock.method(hostOutbound, 'outboundFetch', async (url, init) => {
    requests.push(String(url));
    return Response.json({ authorized: new Headers(init.headers).get('authorization') === 'Bearer synthetic-test-value' });
  });
  const check = await f.call({ node: 'approved-services' });
  assert.equal(check.result?.ok, true, JSON.stringify(check));
  assert.deepEqual(check.result.result.jobs, []);
  assert.equal(check.result.result.denied, 'PERMISSION_DENIED');
  assert.equal(JSON.parse(check.result.result.response.body).authorized, true);
  assert.doesNotMatch(JSON.stringify(check), /synthetic-test-value/);
  assert.equal(await panel.evaluate(async () => (await fetch('/kv', { method: 'PUT',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ restored: true }) })).status), 204);
  assert.deepEqual(await panel.evaluate(async () => (await fetch('/kv')).json()), { restored: true });
  f.hold();
  assert.deepEqual(await f.call({ node: 'approved-services' }), held);
  assert.deepEqual(requests, ['https://example.invalid/account']);
  assert.deepEqual(await filesIn(f.root('ghost-install-state')), receipts);
});

test('a real in-flight hook blocks on three intentional stops and paused native targets stay visible', realPage, async t => {
  const f = await fixture(t, { executable: executablePath });
  await f.runtime.reconcile();
  assert.equal((await f.call()).ok, true);
  const panel = await f.runtime.openPage(f.id, 'panel.html');
  for (let round = 0; round < 3; round++) {
    const before = await panel.evaluate(() => localStorage.getItem('hookId'));
    const pending = f.control();
    await panel.waitForFunction(old => localStorage.getItem('hookId') !== old, before, { timeout: 900 });
    f.hold();
    assert.equal((await pending).action, 'block');
    for (let call = 0; call < 4; call++) assert.equal((await f.control()).action, 'block');
    await f.runtime.resumeAfterDesktop();
    assert.equal((await f.call()).ok, true);
  }
  assert.ok(!f.warnings.includes('ghost control point failed'));
  assert.ok(!f.warnings.includes('ghost control points fused; failures follow user policy'));
});

test('an open settings page cannot wake a plugin or change KV during the hold', realPage, async t => {
  const f = await fixture(t, { executable: executablePath });
  await f.runtime.reconcile();
  const panel = await f.runtime.openPage(f.id, 'panel.html');
  const write = value => panel.evaluate(async body => {
    const response = await fetch('/kv', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, json: response.status === 204 ? null : await response.json() };
  }, value);
  assert.equal((await write({ value: 'before' })).status, 204);
  f.hold();
  assert.deepEqual(await write({ value: 'during' }), { status: 409, json: held });
  const wake = await panel.evaluate(async () => { const response = await fetch('/wake'); return { status: response.status, json: await response.json() }; });
  assert.deepEqual(wake, { status: 409, json: held });

  const bindingStarted = Promise.withResolvers();
  const finishBinding = Promise.withResolvers();
  const context = panel.context();
  const closeContext = t.mock.method(context, 'close');
  const newPage = context.newPage.bind(context);
  t.mock.method(context, 'newPage', async () => {
    const page = await newPage();
    const exposeBinding = page.exposeBinding.bind(page);
    t.mock.method(page, 'exposeBinding', async (...args) => {
      bindingStarted.resolve(page);
      await finishBinding.promise;
      return exposeBinding(...args);
    });
    return page;
  });
  let page;
  let closing;
  const requests = [];
  try {
    await f.runtime.resumeAfterDesktop();
    assert.deepEqual(await panel.evaluate(async () => (await fetch('/kv')).json()), { value: 'before' });
    page = await bindingStarted.promise;
    page.on('request', request => requests.push(request.url()));
    const closePage = t.mock.method(page, 'close');
    closing = f.runtime.close();
    await nextTurn();
    assert.equal(closePage.mock.callCount(), 0);
    assert.equal(closeContext.mock.callCount(), 0);
    assert.equal(page.isClosed(), false, 'the binding still has a live parent page');
  } finally {
    finishBinding.resolve();
    await closing;
  }
  assert.equal(page.isClosed(), true);
  assert.deepEqual(requests, [], 'the stopped resident never loads its entry');
});

test('real observer delivery resumes on the next event without replaying a held event', realPage, async t => {
  const f = await fixture(t, { executable: executablePath, resident: false });
  const panel = await f.runtime.openPage(f.id, 'panel.html');
  const installed = f.runtime.getGhost(f.id);
  await f.runtime.reconcile();
  f.gateway.publishIndexed([installed], 'session', 'did-session-switched', { sessionId: 'before' });
  f.hold();
  f.gateway.publishIndexed([installed], 'session', 'did-session-switched', { sessionId: 'held' });
  assert.equal(await f.gateway.preparePublish('session'), null);
  await f.runtime.resumeAfterDesktop();
  assert.equal(await panel.evaluate(() => localStorage.getItem('events')), null);
  f.gateway.publishIndexed([installed], 'session', 'did-session-switched', { sessionId: 'resumed' });
  await panel.waitForFunction(() => JSON.parse(localStorage.getItem('events') ?? '[]').includes('resumed'));
  assert.deepEqual(await panel.evaluate(() => JSON.parse(localStorage.getItem('events'))), ['before', 'resumed']);
});

test('an interrupted external upload is not resent and committed staging remains discoverable', realPage, async t => {
  const transport = interruptibleUpload(t);
  const f = await fixture(t, { executable: executablePath });
  await f.runtime.reconcile();
  const panel = await f.runtime.openPage(f.id, 'panel.html');
  const staging = (op, extra, loseReceipt = false) => f.call({ request: { type: 'library-request', op: 'staging.' + op, ...extra }, loseReceipt });
  const data = Buffer.from('fixture');
  const begin = taskId => staging('begin', { taskId, sourceRevision: 'v1', totalBytes: data.length,
    sha256: createHash('sha256').update(data).digest('hex'), mime: 'image/png',
    recovery: { filename: 'fixture.png' } });
  const committed = (await begin('committed')).result;
  const unfinished = (await begin('unfinished')).result;
  assert.equal(committed.ok, true, JSON.stringify(committed));
  assert.equal(unfinished.ok, true, JSON.stringify(unfinished));
  assert.equal((await staging('chunk', { stagingId: committed.stagingId, seq: 1, content: data.toString('base64'), encoding: 'base64' })).result.ok, true);
  const lost = staging('commit', { stagingId: committed.stagingId }, true);
  await panel.waitForFunction(() => Boolean(localStorage.getItem('staged')));
  assert.equal(await panel.evaluate(() => JSON.parse(localStorage.getItem('staged')).ok), true);

  const upload = f.call(externalUpload);
  await transport.admitted;
  f.hold();
  await transport.finished;
  const interrupted = await upload;
  assert.equal(interrupted.ok, false, JSON.stringify(interrupted));
  assert.equal(interrupted.errorCode, 'PLUGIN_DELIVERY_UNKNOWN');
  assert.equal((await lost).errorCode, 'PLUGIN_DELIVERY_UNKNOWN');
  await f.runtime.resumeAfterDesktop();
  const listing = (await staging('list', {})).result;
  assert.equal(listing.ok, true, JSON.stringify(listing));
  assert.deepEqual(listing.items.map(item => item.stagingId), [committed.stagingId]);
  assert.equal((await staging('read', { stagingId: committed.stagingId })).result.ok, true);
  assert.equal((await staging('chunk', { stagingId: unfinished.stagingId, seq: 1, content: data.toString('base64'), encoding: 'base64' })).result.ok, false);
  assert.equal((await staging('commit', { stagingId: unfinished.stagingId })).result.ok, false);
  assert.equal(transport.count(), 1);
});

test('resume finishes the held uninstall journal and releases its quarantine', realPage, async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const f = await fixture(t, { executable: executablePath, resident: false, restartWithJournal: true, onCleaned: () => {
    started.resolve(); return finish.promise;
  } });
  const physical = installedGhostPhysicalRelId(f.installed);
  const store = new GhostInstallReceiptStore(() => f.manager.approvalStateRoot());
  assert.equal(await f.runtime.resumeAfterDesktop(), false);
  assert.equal(store.readPendingMutationSync(physical).state, 'valid');
  assert.deepEqual(f.cleaned, []);
  f.desktopExited();
  const resuming = f.runtime.resumeAfterDesktop();
  await Promise.race([started.promise, resuming]);
  assert.deepEqual(f.cleaned, [f.id]);
  try {
    assert.deepEqual(await f.call(), held);
    assert.throws(() => f.runtime.captureMutationOwner(), { code: 'PRECONDITION_FAILED' });
  } finally { finish.resolve(); }
  assert.equal(await resuming, true);
  assert.equal(store.readPendingMutationSync(physical).state, 'missing');
  assert.deepEqual(f.cleaned, [f.id]);
  await assert.rejects(fs.stat(f.installed.dir), { code: 'ENOENT' });
  assert.ok('ghost' in await f.manager.install(f.archive, { namespace: null, uiCapabilityApproved: true }));
});

test('resume keeps a disabled resident and its Node worker off', realPage, async t => {
  const f = await fixture(t, { executable: executablePath, node: true });
  const result = await f.manager.setEnabled(installedGhostPhysicalRelId(f.installed), false);
  assert.deepEqual(result, { ok: true });
  f.hold();
  const spawn = t.mock.method(GhostRuntime.prototype, 'spawn');
  assert.equal(await f.runtime.resumeAfterDesktop(), true);
  assert.equal(spawn.mock.callCount(), 0);
  assert.equal(f.runtime.node.stateOf(f.id), 'off');
  assert.equal(f.manager.findInstalledInstance(f.id)?.enabled, false);
});

test('journal recovery preserves an actual owner change', realPage, async t => {
  let leaveBoundary;
  const f = await fixture(t, {
    executable: executablePath, resident: false, restartWithJournal: true,
    onCleaned: () => { leaveBoundary = beginAppSessionBoundary(); },
  });
  try {
    f.desktopExited();
    await assert.rejects(f.runtime.resumeAfterDesktop(), /PLUGIN_OWNER_CHANGED/);
    assert.deepEqual(f.cleaned, [f.id]);
    assert.throws(() => f.runtime.captureMutationOwner(), /PLUGIN_OWNER_CHANGED/);
  } finally { leaveBoundary?.(); }
});

test('a retained built-in uninstall leaves other approved residents available', realPage, async t => {
  const f = await fixture(t, { executable: executablePath, node: true, retainedBuiltin: true });
  const quarantined = installedGhostStoragePart(f.retiredPlugin);
  const physical = installedGhostPhysicalRelId(f.retiredPlugin);
  const store = new GhostInstallReceiptStore(() => f.manager.approvalStateRoot());
  const journal = store.readPendingMutationSync(physical);
  assert.equal(journal.state, 'valid');
  assert.equal(journal.mutation.builtinTombstone, true);
  assert.deepEqual(await f.call(), held);
  const spawn = t.mock.method(GhostRuntime.prototype, 'spawn');
  const warningsBeforeResume = f.warnings.length;
  f.desktopExited();
  assert.equal(await f.runtime.resumeAfterDesktop(), true);
  assert.deepEqual(spawn.mock.calls.map(call => installedGhostStoragePart(call.arguments[0])), [f.id]);
  assert.equal(f.runtime.node.stateOf(quarantined), 'off');
  assert.deepEqual(store.readPendingMutationSync(physical), journal);
  assert.deepEqual(f.warnings.slice(warningsBeforeResume), ['some plugin mutations remain isolated after recovery']);
  assert.equal((await f.call({ node: true })).result?.ok, true);
  const denied = await f.runtime.callTool({ ghostId: quarantined, tool: 'echo', args: {} });
  assert.equal(denied.ok, false);
  assert.notEqual(denied.errorCode, 'PRECONDITION_FAILED');
  const stateFile = f.root('cindy-brain', PROVISIONING_STATE_FILE);
  assert.equal(await fs.readFile(stateFile, 'utf8'), '{broken');
  assert.deepEqual(f.cleaned, []);
  await fs.unlink(stateFile);
  await f.manager.retryInterruptedMutationsAfterDbReady();
  assert.equal(store.readPendingMutationSync(physical).state, 'missing');
  assert.deepEqual(readBuiltinTombstones(f.root('cindy-brain')), [f.retiredPlugin.manifest.id]);
  assert.deepEqual(f.cleaned, [quarantined]);
  assert.equal((await f.call({ node: true })).result?.ok, true);
});

test('a resident whose approval was revoked during the hold stays off', realPage, async t => {
  const f = await fixture(t, { executable: executablePath, node: true });
  await f.runtime.reconcile();
  assert.equal((await f.call({ node: true })).result?.ok, true);
  f.hold();
  const physical = installedGhostPhysicalRelId(f.installed);
  const receipts = new GhostInstallReceiptStore(() => f.manager.approvalStateRoot());
  assert.equal(receipts.readForRecovery(physical).state, 'approved');
  assert.equal(await f.manager.removeInstallApproval(physical), true);
  assert.equal(receipts.readForRecovery(physical).state, 'missing');
  const spawn = t.mock.method(GhostRuntime.prototype, 'spawn');
  assert.equal(await f.runtime.resumeAfterDesktop(), true);
  assert.equal(spawn.mock.callCount(), 0);
  assert.equal(f.runtime.node.stateOf(f.id), 'off');
  assert.equal((await f.call()).ok, false);
});

test('reload refuses when a hold lands during startup instead of reporting a stale running state', async t => {
  installBrowserSubstitute(t);
  const f = await fixture(t, { resident: false });
  await f.runtime.reconcile();
  assert.deepEqual(await f.runtime.reload(f.id), { state: 'running' });

  const realSpawn = GhostRuntime.prototype.spawn;
  t.mock.method(GhostRuntime.prototype, 'spawn', async function (ghost) {
    const result = await realSpawn.call(this, ghost);
    f.hold();
    return result;
  });
  const refusal = await f.runtime.reload(f.id).then(() => null, (error) => error);
  assert.equal(refusal?.code, 'PRECONDITION_FAILED');
  assert.notEqual(f.runtime.runtimeStates().states[f.id], 'running');
});

test('recommendations cannot write during either a profile lease hold or a runtime hold', async t => {
  const browser = installBrowserSubstitute(t);
  const f = await fixture(t, { resident: false });
  await f.runtime.reconcile();
  assert.deepEqual(await f.runtime.reload(f.id), { state: 'running' });
  const items = [{ id: 'fixture', label: 'Fixture', prompt: 'Fixture prompt' }];
  const send = (items) => browser.pages[0].send('send', { type: 'recommendations-update', items });
  assert.deepEqual(await send(items), { ok: true });
  f.desktopEntered();
  assert.deepEqual(await send([]), { ok: false, errorCode: 'PRECONDITION_FAILED' });
  f.desktopExited();
  f.hold();
  await assert.rejects(send([]));
  assert.deepEqual(readGhostRecommendationEntries().find(entry => entry.id === f.id)?.items, items);
  assert.equal(f.pushes.filter(push => push.channel === 'ghosts:recommendations-changed').length, 1);
});

async function allowForgeSource(f) {
  const store = () => createForgeInstallAutoConsentStore(() => f.root('plugin-forge-auto-consent.json'));
  const source = { ghostId: f.installed.manifest.id, namespace: f.installed.namespace ?? null, sourceDir: f.root('source') };
  const logical = pluginStoragePart(source);
  const parts = [...new Set([f.id, logical])];
  for (const part of parts) await store().grant(part, source);
  const grants = () => parts.filter(part => store().has(part, source.sourceDir));
  assert.deepEqual(grants(), parts);
  return { store, source, grants };
}

function bindUninstallTestDb(t) {
  const db = { drizzle: {
    select: () => ({ from: () => ({ innerJoin: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }) }) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  } };
  setCurrentDbClient(db, LOCAL_DATA_OWNER_ID);
  t.after(() => clearCurrentDbClient(db));
}

test('uninstall keeps the installed plugin when Forge consent cannot be read', async t => {
  installBrowserSubstitute(t);
  const f = await fixture(t, { resident: false, forge: true });
  await f.runtime.reconcile();
  bindUninstallTestDb(t);
  const file = f.root('plugin-forge-auto-consent.json');
  await fs.writeFile(file, '{');
  const approval = ghostInstallApprovalToken(f.installed.approval);
  await assert.rejects(f.runtime.uninstall(f.id, approval, () => {}), { code: 'UNREADABLE' });
  assert.equal(ghostInstallApprovalToken(f.manager.findInstalledInstance(f.id).approval), approval);
  assert.equal(await fs.readFile(file, 'utf8'), '{');
  assert.deepEqual(f.cleaned, []);
  assert.deepEqual(f.terminalCleanup, []);
});

for (const leaseOnly of [false, true]) test(
  `uninstall defers post-commit cleanup during a ${leaseOnly ? 'lease-only hold' : 'runtime hold'} and finishes after resume`, async t => {
  installBrowserSubstitute(t);
  const f = await fixture(t, { resident: false });
  await f.runtime.reconcile();
  const forge = await allowForgeSource(f);
  markGhostRecentlyUsed(f.id);
  markGhostUnread(f.id, 'summary', 1);
  assert.equal(loadGhostRecentIds().includes(f.id), true);

  bindUninstallTestDb(t);

  const realRunExclusive = f.manager.runExclusiveMutation.bind(f.manager);
  t.mock.method(f.manager, 'runExclusiveMutation', async (...args) => {
    const result = await realRunExclusive(...args);
    if (leaseOnly) f.desktopEntered();
    else f.hold();
    return result;
  });
  f.pushes.length = 0;
  await f.runtime.uninstall(f.id, ghostInstallApprovalToken(f.installed.approval), () => {});

  assert.equal(f.manager.findInstalledInstance(f.id) ?? null, null);
  assert.deepEqual(forge.grants(), [], 'the removed installation must leave no Forge consent during a hold');
  assert.equal(loadGhostRecentIds().includes(f.id), true);
  assert.equal(readGhostUnread(f.id)?.at, 1);
  assert.deepEqual(f.pushes.filter((push) =>
    push.channel === 'ghosts:recent-usage-changed' || push.channel === 'ghosts:badge'), []);
  assert.equal(f.runtime.pluginPauseFailure()?.errorCode, 'PRECONDITION_FAILED');

  f.desktopExited();
  assert.equal(await f.runtime.resumeAfterDesktop(), true);
  assert.equal(loadGhostRecentIds().includes(f.id), false);
  assert.equal(readGhostUnread(f.id), null);
  assert.ok(f.pushes.some((push) => push.channel === 'ghosts:recent-usage-changed'));
  assert.ok(f.pushes.some((push) => push.channel === 'ghosts:badge' &&
    push.payload.ghostId === f.id && push.payload.unread === false));
});

test('enabling a plugin replays only badges its current manifest still declares', async t => {
  installBrowserSubstitute(t);
  const f = await fixture(t, { resident: false });
  await f.runtime.reconcile();
  await f.runtime.setEnabled(f.id, false);
  markGhostUnread(f.id, 'summary', 1);
  f.pushes.length = 0;
  await f.runtime.setEnabled(f.id, true);
  assert.equal(readGhostUnread(f.id), null);
  assert.equal(f.pushes.some((push) => push.channel === 'ghosts:badge' && push.payload.unread === true), false);
  assert.ok(f.pushes.some((push) => push.channel === 'ghosts:badge' &&
    push.payload.ghostId === f.id && push.payload.unread === false));
});

test('enable preserves revoked unread when the profile lease is taken immediately after commit', async t => {
  installBrowserSubstitute(t);
  const f = await fixture(t, { resident: false });
  await f.runtime.reconcile();
  await f.runtime.setEnabled(f.id, false);
  markGhostUnread(f.id, 'summary', 1);
  f.pushes.length = 0;
  const persist = f.manager.setEnabled.bind(f.manager);
  t.mock.method(f.manager, 'setEnabled', async (...args) => {
    const result = await persist(...args);
    f.desktopEntered();
    return result;
  });
  assert.deepEqual(await f.runtime.setEnabled(f.id, true), { ok: true });
  assert.equal(readGhostUnread(f.id)?.at, 1);
  assert.equal(f.pushes.some(push => push.channel === 'ghosts:badge'), false);
  assert.equal(f.runtime.pluginPauseFailure()?.errorCode, 'PRECONDITION_FAILED');
  f.desktopExited();
  assert.equal(await f.runtime.resumeAfterDesktop(), true);
  assert.equal(readGhostUnread(f.id), null);
  assert.deepEqual(f.pushes.filter(push => push.channel === 'ghosts:badge').map(push => push.payload), [
    { ghostId: f.id, unread: false },
  ]);
});

test('enabling a plugin that still declares badge replays the retained unread state', async t => {
  installBrowserSubstitute(t);
  const f = await fixture(t, { resident: false, badge: true });
  await f.runtime.reconcile();
  markGhostUnread(f.id, 'summary', 1, true);
  await f.runtime.setEnabled(f.id, false);
  f.pushes.length = 0;
  await f.runtime.setEnabled(f.id, true);
  assert.equal(readGhostUnread(f.id)?.at, 1);
  assert.ok(f.pushes.some((push) => push.channel === 'ghosts:badge' &&
    push.payload.ghostId === f.id && push.payload.unread === true && push.payload.needsAction === true));
});

test('same-account hold->resume invalidates an in-flight reload', async t => {
  installBrowserSubstitute(t);
  const f = await fixture(t, { resident: false });
  await f.runtime.reconcile();

  const realSpawn = GhostRuntime.prototype.spawn;
  const spawnEntered = Promise.withResolvers();
  const finishStaleSpawn = Promise.withResolvers();
  let firstCall = true;
  t.mock.method(GhostRuntime.prototype, 'spawn', async function (ghost) {
    if (!firstCall) return realSpawn.call(this, ghost);
    firstCall = false;
    spawnEntered.resolve();
    await finishStaleSpawn.promise;
    return { ok: true, state: 'running' };
  });
  const reloading = f.runtime.reload(f.id);
  await spawnEntered.promise;
  f.hold();
  assert.equal(await f.runtime.resumeAfterDesktop(), true);
  assert.deepEqual(await f.runtime.reload(f.id), { state: 'running' });
  finishStaleSpawn.resolve();
  const reloadRefusal = await reloading.then(() => null, (error) => error);
  assert.equal(reloadRefusal?.code, 'PRECONDITION_FAILED');
});

test('uninstall library-orphan skips empty vaults and defers existing vault marking across hold', async t => {
  installBrowserSubstitute(t);
  const f = await fixture(t, { resident: false });
  await f.runtime.reconcile();

  const db = { drizzle: {
    select: () => ({ from: () => ({ innerJoin: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }) }) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  } };
  setCurrentDbClient(db, LOCAL_DATA_OWNER_ID);
  t.after(() => clearCurrentDbClient(db));

  const libRoot = f.root('libraries', f.id);
  const metaPath = path.join(libRoot, '.cindy-library', 'meta.json');
  const seedVault = new LibraryVault({ rootDir: () => libRoot, ghostId: f.id });
  await seedVault.open();
  const beforeMeta = await fs.readFile(metaPath, 'utf8');

  const realOpen = fs.open;
  let tripped = false;
  const openMock = t.mock.method(fs, 'open', async (...args) => {
    const handle = await realOpen(...args);
    if (!tripped && String(args[0]) === metaPath) {
      tripped = true;
      f.hold();
    }
    return handle;
  });

  try {
    await f.runtime.uninstall(f.id, ghostInstallApprovalToken(f.installed.approval), () => {});
  } finally {
    openMock.mock.restore();
  }
  assert.equal(tripped, true);
  assert.equal(await fs.readFile(metaPath, 'utf8'), beforeMeta, 'held uninstall must not rewrite meta.json');

  assert.equal(await f.runtime.resumeAfterDesktop(), true);
  assert.equal(await fs.readFile(metaPath, 'utf8'), beforeMeta, 'orphan marker must not overwrite meta.json');
  const markerPath = libraryOrphanStateFile(
    path.join(libRoot, '.cindy-library'), f.id, JSON.parse(beforeMeta).createdAt,
  );
  const marker = JSON.parse(await fs.readFile(markerPath, 'utf8'));
  assert.equal(marker.version, 1);
  assert.equal(marker.ghostId, f.id);
  assert.equal(marker.state, 'orphaned');
  assert.equal(marker.metaCreatedAt, JSON.parse(beforeMeta).createdAt);
  assert.equal(marker.name, f.installed.manifest.name);
  assert.equal((await readLibraryOverviewCold(libRoot, f.id)).orphaned, true);
});

for (const { recovering, leaseStaysHeld } of [
  { recovering: false, leaseStaysHeld: false },
  { recovering: false, leaseStaysHeld: true },
  { recovering: true, leaseStaysHeld: false },
  { recovering: true, leaseStaysHeld: true },
]) test(`orphan marking during ${recovering ? 'recovery' : 'initial cleanup'} handles a ${leaseStaysHeld ? 'persistent' : 'released'} lease`, async t => {
  installBrowserSubstitute(t);
  const f = await fixture(t, { resident: false });
  await f.runtime.reconcile();
  const db = { drizzle: {
    select: () => ({ from: () => ({ innerJoin: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }) }) }),
    update: () => ({ set: () => ({ where: () => undefined }) }),
  } };
  setCurrentDbClient(db, LOCAL_DATA_OWNER_ID);
  t.after(() => clearCurrentDbClient(db));
  const libRoot = f.root('libraries', f.id);
  const metaPath = path.join(libRoot, '.cindy-library', 'meta.json');
  await new LibraryVault({ rootDir: () => libRoot, ghostId: f.id }).open();
  markGhostRecentlyUsed(f.id);
  markGhostUnread(f.id, 'summary', 1);
  const uninstall = () => f.runtime.uninstall(f.id, ghostInstallApprovalToken(f.installed.approval), () => {});
  if (recovering) {
    const runMutation = f.manager.runExclusiveMutation.bind(f.manager);
    t.mock.method(f.manager, 'runExclusiveMutation', async (...args) => {
      const result = await runMutation(...args);
      f.hold();
      return result;
    });
    await uninstall();
  }
  f.pushes.length = 0;
  const open = fs.open;
  let leaseReacquired = false;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    if (!leaseReacquired && String(args[0]) === metaPath) {
      leaseReacquired = true;
      f.desktopEntered();
    }
    return handle;
  });
  const markOrphan = LibraryVault.prototype.markExistingOrphaned;
  let pauseDuringUnwind;
  t.mock.method(LibraryVault.prototype, 'markExistingOrphaned', async function (...args) {
    try { return await markOrphan.apply(this, args); }
    catch (error) {
      pauseDuringUnwind = f.runtime.pluginPauseFailure();
      if (!leaseStaysHeld) f.desktopExited();
      throw error;
    }
  });
  if (recovering) assert.equal(await f.runtime.resumeAfterDesktop(), !leaseStaysHeld);
  else await uninstall();
  assert.equal(leaseReacquired, true);
  assert.deepEqual(pauseDuringUnwind, recovering ? held : null);
  assert.equal((await readLibraryOverviewCold(libRoot, f.id)).orphaned, !leaseStaysHeld);
  assert.equal(loadGhostRecentIds().includes(f.id), false);
  assert.equal(readGhostUnread(f.id), null);
  const cleanupPushes = () => f.pushes.map(push => push.channel).filter(channel =>
    ['ghosts:recent-usage-changed', 'ghosts:recommendations-changed', 'ghosts:badge'].includes(channel));
  if (leaseStaysHeld) {
    assert.equal(f.runtime.pluginPauseFailure()?.errorCode, 'PRECONDITION_FAILED');
    if (recovering) assert.deepEqual(cleanupPushes(), []);
    assert.equal(await f.runtime.resumeAfterDesktop(), false);
    f.desktopExited();
    assert.equal(await f.runtime.resumeAfterDesktop(), true);
  }
  assert.equal((await readLibraryOverviewCold(libRoot, f.id)).orphaned, true);
  assert.equal(f.runtime.pluginPauseFailure(), null);
  assert.deepEqual(cleanupPushes(), ['ghosts:recent-usage-changed', 'ghosts:recommendations-changed', 'ghosts:badge']);
});

for (const forgeInstall of [false, true]) test(
  `deferred uninstall cleanup aborts immediately when the same plugin is reinstalled mid-flush by ${forgeInstall ? 'Forge' : 'manual installation'}`, async t => {
  installBrowserSubstitute(t);
  const f = await fixture(t, { resident: false, badge: true, forge: forgeInstall });
  await f.runtime.reconcile();
  const forge = await allowForgeSource(f);

  const ledgerEntered = Promise.withResolvers();
  const releaseLedger = Promise.withResolvers();
  let stallDelete = false;
  const db = { drizzle: {
    select: () => ({ from: () => ({ innerJoin: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }) }) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    delete: () => ({ where: () => ({ run: async () => {
      if (stallDelete) {
        ledgerEntered.resolve();
        await releaseLedger.promise;
      }
      return { changes: 0 };
    } }) }),
  } };
  setCurrentDbClient(db, LOCAL_DATA_OWNER_ID);
  t.after(() => clearCurrentDbClient(db));

  const realRunExclusive = f.manager.runExclusiveMutation.bind(f.manager);
  const runExclusiveMock = t.mock.method(f.manager, 'runExclusiveMutation', async (...args) => {
    const result = await realRunExclusive(...args);
    f.hold();
    return result;
  });
  await f.runtime.uninstall(f.id, ghostInstallApprovalToken(f.installed.approval), () => {});
  runExclusiveMock.mock.restore();

  stallDelete = true;
  const libRoot = f.root('libraries', f.id);
  const metaPath = path.join(libRoot, '.cindy-library', 'meta.json');
  const resuming = f.runtime.resumeAfterDesktop();
  await ledgerEntered.promise;
  try {
    const reinstalled = await f.manager.install(f.archive, {
      namespace: null, uiCapabilityApproved: true, ...(forgeInstall ? { installOrigin: 'agent-forge' } : {}),
    });
    assert.ok(reinstalled.ghost);
    assert.equal(isApprovedForgeInstallReceiver(f.manager.readApprovedInstallReceipt.bind(f.manager), reinstalled.ghost), forgeInstall);
    assert.equal(installedGhostStoragePart(reinstalled.ghost), f.id);
    assert.deepEqual(forge.grants(), [], 'a replacement cannot reuse the earlier Forge consent');
    if (forgeInstall) await forge.store().grant(f.id, forge.source);
    markGhostRecentlyUsed(f.id);
    markGhostRecommendationInstalled(f.id);
    markGhostUnread(f.id, 'fresh unread', 99);
    const freshVault = new LibraryVault({ rootDir: () => libRoot, ghostId: f.id });
    await freshVault.open();
  } finally {
    releaseLedger.resolve();
  }
  assert.equal(await resuming, true);

  assert.equal(forge.store().has(f.id, forge.source.sourceDir), forgeInstall, 'cleanup must preserve the new consent choice');
  assert.equal(loadGhostRecentIds().includes(f.id), true, 'fresh recent usage must survive');
  assert.equal(readGhostRecommendationEntries().some((entry) => entry.id === f.id), true, 'fresh recommendations must survive');
  assert.equal(readGhostUnread(f.id)?.at, 99, 'fresh unread must survive');
  const freshMeta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
  assert.equal(freshMeta.orphaned, undefined, 'fresh library must not be marked orphaned');
});

test('reconcile sweeps persisted unread for plugins without badge while preserving disabled badge plugins', async t => {
  installBrowserSubstitute(t);
  const f = await fixture(t, { resident: false, badge: true });
  const zip = new JSZip();
  zip.file('ghost.json', JSON.stringify({
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'no-badge-plugin',
    name: 'No Badge', kind: 'chip', version: '1.0.0', entry: 'main.js',
  }));
  zip.file('main.js', logic);
  const noBadgeArchive = path.join(path.dirname(f.archive), 'no-badge.cindy');
  await fs.writeFile(noBadgeArchive, await zip.generateAsync({ type: 'nodebuffer' }));
  const installedNoBadge = await f.manager.install(noBadgeArchive, { namespace: null, uiCapabilityApproved: true });
  assert.ok(installedNoBadge.ghost);
  const noBadgeId = installedGhostStoragePart(installedNoBadge.ghost);

  await f.runtime.reconcile();
  await f.runtime.setEnabled(f.id, false);
  markGhostUnread(f.id, 'disabled-but-badged', 10);
  markGhostUnread(noBadgeId, 'revoked-badge', 20);
  f.pushes.length = 0;

  await f.runtime.reconcile();
  assert.equal(readGhostUnread(noBadgeId), null, 'reconcile must clear unread for non-badge plugin');
  assert.equal(readGhostUnread(f.id)?.at, 10, 'reconcile must preserve unread for disabled badge plugin');
  assert.ok(f.pushes.some((push) => push.channel === 'ghosts:badge' &&
    push.payload.ghostId === noBadgeId && push.payload.unread === false));

  f.hold();
  markGhostUnread(noBadgeId, 'held-stale', 30);
  await f.runtime.reconcile();
  assert.equal(readGhostUnread(noBadgeId)?.at, 30, 'held reconcile must not write unread store');
  assert.equal(await f.runtime.resumeAfterDesktop(), true);
  assert.equal(readGhostUnread(noBadgeId), null, 'authoritative resume must sweep stale unread');
  assert.equal(readGhostUnread(f.id)?.at, 10, 'disabled badge plugin unread remains intact after resume');
});

test('resume finishes post-uninstall cleanup registered by an in-flight uninstall during the same resume', async t => {
  installBrowserSubstitute(t);
  const f = await fixture(t, { resident: false, badge: true });
  await f.runtime.reconcile();
  markGhostRecentlyUsed(f.id);
  markGhostRecommendationInstalled(f.id);
  markGhostUnread(f.id, 'stale before uninstall', 7);

  const ledgerEntered = Promise.withResolvers();
  const releaseLedger = Promise.withResolvers();
  const db = { drizzle: {
    select: () => ({ from: () => ({ innerJoin: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }) }) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    delete: () => ({ where: () => ({ run: async () => {
      ledgerEntered.resolve();
      await releaseLedger.promise;
      return { changes: 0 };
    } }) }),
  } };
  setCurrentDbClient(db, LOCAL_DATA_OWNER_ID);
  t.after(() => clearCurrentDbClient(db));

  const uninstalling = f.runtime.uninstall(f.id, ghostInstallApprovalToken(f.installed.approval), () => {});
  await ledgerEntered.promise;

  f.hold();

  let resumeStarted = false;
  let listCalls = 0;
  let released = false;
  const release = () => { released = true; releaseLedger.resolve(); };
  const deferredLogged = async () => {
    for (let turn = 0; turn < 400; turn += 1) {
      if (f.warnings.includes('plugin post-uninstall cleanup deferred until resume')) return true;
      await nextTurn();
    }
    return false;
  };
  const releaseWhenResumeParks = () => {
    void (async () => {
      for (let turn = 0; turn < 200 && !released; turn += 1) {
        await nextTurn();
        if (listCalls >= 2) return;
      }
      release();
    })();
  };
  const realListAsync = f.manager.listAsync.bind(f.manager);
  t.mock.method(f.manager, 'listAsync', async (...args) => {
    const ghosts = await realListAsync(...args);
    if (resumeStarted) {
      listCalls += 1;
      if (listCalls >= 2) {
        release();
        await deferredLogged();
      } else {
        releaseWhenResumeParks();
      }
    }
    return ghosts;
  });
  t.after(() => release());

  f.desktopExited();
  resumeStarted = true;
  const resumed = await f.runtime.resumeAfterDesktop();
  release();
  await uninstalling.catch(() => {});

  assert.equal(resumed, true);
  assert.equal(loadGhostRecentIds().includes(f.id), false, 'recent usage must be cleared in this resume');
  assert.equal(readGhostRecommendationEntries().some((entry) => entry.id === f.id), false,
    'recommendations must be cleared in this resume');
  assert.equal(readGhostUnread(f.id), null, 'unread must be cleared in this resume');
  assert.ok(f.pushes.some((push) => push.channel === 'ghosts:recent-usage-changed'));
  assert.ok(f.pushes.some((push) => push.channel === 'ghosts:badge' &&
    push.payload.ghostId === f.id && push.payload.unread === false));
});

test('review schedule ghost status during desktop hold', async t => {
  const f = await fixture(t, { resident: false });
  assert.ok(f.manager.ensureNamespaceMigrationCensus());
  await f.runtime.reconcile();
  const view = () => f.runtime.readScheduleGhosts()?.find(g => g.id === f.installed.manifest.id)?.enabled;
  assert.equal(view(), true);
  f.desktopEntered();
  f.hold();
  assert.deepEqual(await f.manager.setEnabled(installedGhostPhysicalRelId(f.installed), false), { ok: true });
  assert.equal(f.manager.listReadOnly().find(g => g.manifest.id === f.installed.manifest.id)?.enabled, false);
  await f.runtime.reconcile();
  const reads = async () => {
    for (const method of ['list', 'listAsync', 'listReadOnly']) {
      t.mock.method(f.manager, method, () => assert.fail('reading schedule status must not scan'));
    }
    try { assert.equal(view(), false); }
    finally { t.mock.restoreAll(); }
  };
  await reads();
  f.desktopExited();
  assert.equal(await f.runtime.resumeAfterDesktop(), true);
  await reads();
});

async function scheduleGhostFixture(t) {
  const f = await fixture(t, { resident: false, ghostId: 'xd-feishu' });
  await f.runtime.reconcile();
  assert.ok(f.manager.ensureNamespaceMigrationCensus());
  f.desktopEntered();
  f.hold();
  const invoke = makerScheduleIpcBindings({
    assertWritable: () => assert.fail('status must be read-only'),
    isOwnerCurrent: () => true,
    isOwnerBoundaryPending: () => false,
    getScheduleOperations: () => null,
    getScheduleGhosts: () => f.runtime,
  })['maker:schedule:script-capability-status'];
  const statuses = () => invoke([], {
    owner: getActiveDataOwnerPushStamp(), signal: new AbortController().signal,
  }).statuses;
  const initial = statuses();
  assert.equal(initial.length, 10);
  for (const capability of ['state.get', 'state.set', 'notify']) {
    assert.deepEqual(initial.find(status => status.capability === capability), { capability, state: 'ok' });
  }
  assert.deepEqual(initial.find(status => status.capability === 'feishu.read'), { capability: 'feishu.read', state: 'ok' });
  assert.deepEqual(initial.find(status => status.capability === 'jira.read'),
    { capability: 'jira.read', state: 'ghost-missing', ghostName: 'xd-atlassian' });
  const registry = pluginInstanceRegistryPath(f.manager.approvalStateRoot());
  for (const method of ['list', 'listAsync', 'listReadOnly', 'ensureNamespaceMigrationCensus']) {
    t.mock.method(f.manager, method, () => assert.fail('status must not scan or rebuild the registry'));
  }
  const segments = installedGhostPhysicalRelId(f.installed).split('/');
  const receipt = path.join(path.dirname(registry), ...segments.slice(0, -1), `${segments.at(-1)}.json`);
  const marker = path.join(f.installed.dir, '.disabled');
  return { ...f, registry, receipt, marker, statuses };
}

for (const schemaVersion of [1, 2]) {
  test(`schedule Ghost status is empty for an empty v${schemaVersion} registry before census`, async t => {
    const f = await scheduleGhostFixture(t);
    const data = JSON.stringify({ schemaVersion, instances: {}, ...(schemaVersion === 2 ? { census: null } : {}) });
    const versionPath = schemaVersion === 1
      ? path.join(path.dirname(f.registry), 'plugin-instances.v1.json') : f.registry;
    await fs.rm(f.registry);
    await fs.writeFile(versionPath, data);
    assert.deepEqual(f.statuses(), []);
    assert.equal(await fs.readFile(versionPath, 'utf8'), data);
  });
}

test('schedule Ghost status is empty if the registry file is missing', async t => {
  const f = await scheduleGhostFixture(t);
  await fs.rm(f.registry);
  assert.deepEqual(f.statuses(), []);
  await assert.rejects(fs.stat(f.registry), { code: 'ENOENT' });
});

test('schedule Ghost status is empty if the disabled marker point read fails with EIO', async t => {
  const f = await scheduleGhostFixture(t);
  const lstat = syncFs.lstatSync;
  let hit = false;
  t.mock.method(syncFs, 'lstatSync', (name, ...args) => {
    if (name === f.marker) {
      hit = true;
      throw Object.assign(new Error('injected marker read failure'), { code: 'EIO' });
    }
    return lstat(name, ...args);
  });
  assert.deepEqual(f.statuses(), []);
  assert.equal(hit, true);
});

test('schedule Ghost status is empty if the owner generation changes during a point read', async t => {
  const f = await scheduleGhostFixture(t);
  const lstat = syncFs.lstatSync;
  let hit = false;
  t.mock.method(syncFs, 'lstatSync', (name, ...args) => {
    if (name === f.marker && !hit) {
      hit = true;
      commitVolatileAppSession('local', null, true);
    }
    return lstat(name, ...args);
  });
  assert.deepEqual(f.statuses(), []);
  assert.equal(hit, true);
});

test('schedule Ghost status is empty if the install receipt point read fails with EIO', async t => {
  const f = await scheduleGhostFixture(t);
  assert.ok((await fs.stat(f.receipt)).isFile());
  const open = syncFs.openSync;
  let hit = false;
  t.mock.method(syncFs, 'openSync', (name, ...args) => {
    if (name === f.receipt) {
      hit = true;
      throw Object.assign(new Error('injected receipt read failure'), { code: 'EIO' });
    }
    return open(name, ...args);
  });
  assert.deepEqual(f.statuses(), []);
  assert.equal(hit, true);
});

const snapshotFileChanges = {
  'move away': file => syncFs.renameSync(file, file + '.moved'),
  'replace inode': file => syncFs.renameSync(file + '.replacement', file),
  'delete': file => syncFs.unlinkSync(file),
  'rewrite in place': file => syncFs.appendFileSync(file, ' '),
  'create': (file, bytes) => syncFs.writeFileSync(file, bytes, { flag: 'wx' }),
};

for (const target of ['registry', 'receipt', 'marker']) {
  for (const [change, mutate] of Object.entries(snapshotFileChanges)) {
    test(`schedule Ghost status is empty if ${target} changes after observation (${change})`, async t => {
      const f = await scheduleGhostFixture(t);
      const file = f[target];
      const creating = change === 'create';
      if (target === 'marker' && !creating) await fs.writeFile(file, '');
      const bytes = target === 'marker' ? Buffer.alloc(0) : await fs.readFile(file);
      if (creating && target !== 'marker') await fs.unlink(file);
      if (change === 'replace inode') await fs.copyFile(file, file + '.replacement');

      let hit = false;
      const inject = () => {
        assert.equal(hit, false);
        mutate(file, bytes);
        hit = true;
      };
      for (const method of ['lstatSync', 'openSync']) {
        const original = syncFs[method];
        t.mock.method(syncFs, method, (name, ...args) => {
          if (!hit && !creating && target !== 'marker' && method === 'lstatSync' && name === f.marker) inject();
          let result;
          try {
            result = original(name, ...args);
          } catch (error) {
            if (!hit && creating && name === file && error.code === 'ENOENT') inject();
            throw error;
          }
          if (!hit && !creating && target === 'marker' && method === 'lstatSync' && name === file) inject();
          return result;
        });
      }

      const statuses = f.statuses();
      assert.equal(hit, true);
      assert.deepEqual(statuses, []);
    });
  }
}

test('schedule Ghost status is empty if a pending mutation journal appears after observation', async t => {
  const f = await scheduleGhostFixture(t);
  const receipts = new GhostInstallReceiptStore(() => path.dirname(f.registry));
  const journal = receipts.pendingMutationPath(installedGhostPhysicalRelId(f.installed));
  const lstat = syncFs.lstatSync;
  let hit = false;
  t.mock.method(syncFs, 'lstatSync', (name, ...args) => {
    if (name === f.marker && !hit) {
      syncFs.writeFileSync(journal, '{}', { flag: 'wx' });
      hit = true;
    }
    return lstat(name, ...args);
  });
  const statuses = f.statuses();
  assert.equal(hit, true);
  assert.deepEqual(statuses, []);
});
