import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { AgentNetSocket } from '@cindy/agent-net';
import { approveJoin, createJoinRequest, createPrivateNetwork, generateIdentity, startAgentNetRelay } from '@cindy/agent-net-relay';
import { AgentNetClient, submitJoin } from '@cindy/agent-net-relay/client';
import {
  DeviceLinkClient, FILE_PEER_CHANNEL, FILE_PEER_RUNTIME_SOURCE, PROTOCOL_VERSION, PLUGIN_COLLECTION,
  REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_INVOKE_CHANNEL, REMOTE_RESOURCE_LIST_CHANNEL,
  REMOTE_RESOURCE_MANIFEST_CHANNEL, REMOTE_RESOURCE_PROTOCOL_VERSION, parsePeerAttachmentRef, uploadPeerAttachment,
} from '@cindy/device-link';
import { chromium } from 'playwright-core';
import { createHostDeviceLink } from '../device-link.ts';
import { createHostGhostManager } from '../plugins-installed.ts';
import { createHostPluginRuntime } from './runtime.ts';
import { provideGhostReconnectLookup } from './roster-changed.ts';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { chromiumUnavailable, testChromiumExecutable } from '../test-support/hook-plugin-fixture.mjs';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.ts';
import { GhostInstallReceiptStore } from '../../../desktop/src/main/cindy-brain/ghostInstallReceipt.ts';
import { installedGhostPhysicalRelId } from '../../../desktop/src/shared/pluginIdentity.ts';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { createFilePeerCore } from '../../../desktop/src/main/device-link/filePeerCore.ts';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { pluginTaskRequests, sessions } from '../../../desktop/src/main/localDb/schema.ts';

const clientOptions = { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['plugin-capabilities'] };
const resource = id => ({ collectionId: PLUGIN_COLLECTION, kind: 'plugin', id });
const manifestFor = (id, version = '1.0.0') => ({
  schemaVersion: 3, minCindyVersion: '0.0.0', id, name: id, version, entry: 'main.js',
});
async function until(read, ready = Boolean) {
  const deadline = Date.now() + 6_000;
  do {
    const snapshot = await read();
    if (ready(snapshot)) return snapshot;
    await nextTurn();
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for fixture state');
}

test('Host serves plugin management to certified controllers and binds package consent to its issuer', {
  timeout: 50_000,
}, async t => {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-remote-plugins-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const hostIdentity = generateIdentity('plugin-host');
  const { root, bootstrap } = createPrivateNetwork('Plugin management fixture', hostIdentity);
  const ownerId = bootstrap.ownerCertificate.subject;
  configureHostOwner({ userDataDir: profile, ownerId });
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));
  const relay = await startAgentNetRelay({ dataDir: path.join(profile, 'relay'), bootstrap });
  cleanup.after(() => relay.close());
  const module = await WebAssembly.compile(await fs.readFile(
    new URL('../../../../packages/agent-net-core/prebuilt/core.wasm', import.meta.url),
  ));
  const hostApi = new AgentNetClient(relay.url, hostIdentity, bootstrap.ownerCertificate, bootstrap.rootPublicKey);
  const firstRelayClose = new Map();
  const openSocket = (api, label) => AgentNetSocket.open({
    client: api, userId: ownerId, module, udp: false, lanDiscovery: false,
    onRelayClosed: (code, serverReason, localReason) => {
      if (!firstRelayClose.has(label)) firstRelayClose.set(label, { code, serverReason, localReason });
    },
  });
  async function enroll(name) {
    const member = generateIdentity(name);
    const { joinCode } = await hostApi.request('POST', '/join-codes');
    const join = createJoinRequest(member, bootstrap.networkId, joinCode, name, 'fixture-secret');
    await submitJoin(relay.url, join);
    const cert = approveJoin(root, join, 'fixture-secret', ownerId);
    await hostApi.request('POST', '/join-requests/' + join.requestId + '/approve', { certificate: cert });
    return new AgentNetClient(relay.url, member, cert, bootstrap.rootPublicKey);
  }
  const desktopApi = await enroll('plugin-desktop');
  const phoneApi = await enroll('plugin-phone');
  const sqlite = new Database(':memory:');
  for (const table of [sessions, pluginTaskRequests]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table)).map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  }
  sqlite.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, ownerId);
  cleanup.after(() => { clearCurrentDbClient(db); sqlite.close(); });
  let snapshotWorkers = 0;
  configureGhostSnapshotProcess(parent => { snapshotWorkers++; return createSnapshotProcess(parent); });
  const emit = new Set();
  const seenCleanup = [];
  let blockedCredentialCleanup;
  let runtime;
  const manager = createHostGhostManager({
    userDataDir: profile, ownerId, log: console,
    onChanged: ghosts => { for (const send of emit) send({ type: 'plugin_push', channel: 'ghosts:changed', payload: { ghosts } }); },
    onUninstallSourceState: async (id, context) => {
      seenCleanup.push(id);
      if (id === blockedCredentialCleanup) throw new Error('Fixture credential removal unavailable');
      return runtime.cleanupUninstalledSource(id, context);
    },
  });
  cleanup.after(() => manager.disposeNotificationIndex());
  for (const id of ['legacy-active', 'legacy-off']) {
    const directory = ownerScopedPath(profile, ownerId, 'cindy-brain', id);
    const commands = path.join(directory, 'skills', 'sample');
    await fs.mkdir(commands, { recursive: true });
    await fs.writeFile(path.join(directory, 'ghost.json'), JSON.stringify({
      schemaVersion: 2, id, name: id, version: '1.0.0', kind: 'chip',
      entry: 'main.js', slots: ['tool', 'skill'], tools: [{ name: 'run', description: 'Synthetic' }],
      skill: { items: [{ dir: 'skills/sample', name: 'sample', description: 'Fixture' }] },
    }));
    await fs.writeFile(path.join(directory, 'main.js'), '// test fixture\n');
    await fs.writeFile(path.join(commands, 'SKILL.md'), '---\nname: sample\ndescription: Fixture\n---\n\nContents\n');
    if (id === 'legacy-off') await fs.writeFile(path.join(directory, '.disabled'), '');
  }
  const migrated = await manager.migrateLegacyApprovalsOnce();
  assert.deepEqual(migrated.migrated.sort(), ['legacy-active', 'legacy-off'], JSON.stringify(migrated));
  const legacy = await manager.listAsync();
  assert.deepEqual(legacy.map(g => [g.manifest.id, g.enabled, g.approval.state]), [
    ['legacy-active', true, 'approved'], ['legacy-off', false, 'approved'],
  ]);
  assert.ok(await manager.verifyApprovedSkillSnapshot(legacy[0]));
  assert.ok(legacy[0].approvedSkillRoot);
  const executablePath = testChromiumExecutable();
  runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId, manager,
    assets: { bridgeSource: '', nodeWorker: null, libraryWorker: null, executablePath, close: async () => {} },
    credentials: { read: () => null, write: () => {}, remove: () => {} },
    getLoginEmail: () => null, getSession: () => undefined, invalidateFileConfirmations() {}, requestFileConfirmation: async () => false,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish: () => {},
  });
  cleanup.after(() => runtime.close());
  const host = createHostDeviceLink({
    profileDir: profile, version: 'test', worktree: createHostWorktreeLifecycle(profile),
    sessionInTurn: () => false, getWsUrl: () => 'ws://127.0.0.1',
    getToken: async () => 'local-test', canRegister: () => true,
    createWebSocket: () => openSocket(hostApi, 'host'),
    invoke: async () => ({ status: 200, body: {} }),
    subscribe: listener => { emit.add(listener); return () => emit.delete(listener); },
    createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {},
    disableShareAvailability: async () => {},
    remotePlugins: { runtime, ...(executablePath ? { transfer: { executablePath, iceServers: async () => [] } } : {}) },
  });
  cleanup.after(() => host.stop());
  await host.setEnabled(true);
  await until(() => host.state().status === 'online');

  async function controller(api, name, platform) {
    const target = hostIdentity.deviceId;
    let suppress = () => false;
    let socketForLink;
    const client = new DeviceLinkClient({
      getWsUrl: () => 'ws://127.0.0.1', getToken: async () => 'local-test',
      getHello: () => ({ deviceName: name, platform, appVersion: 'test', remoteControlEnabled: false, busy: false }),
      createWebSocket: async () => {
        const socket = await openSocket(api, name);
        socketForLink = socket;
        const emit = socket.emit;
        socket.emit = function(event, ...args) {
          if (event === 'message' && suppress(JSON.parse(args[0].toString()))) return false;
          return emit.call(this, event, ...args);
        };
        return socket;
      },
    });
    cleanup.after(() => client.stop());
    client.start();
    await client.waitUntilOnline(4_000);
    try { await socketForLink.dial(target); }
    catch (cause) {
      const rawCode = cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : 'none';
      const code = /^[A-Z0-9_]{1,80}$/.test(rawCode) ? rawCode : 'OTHER';
      const rawMessage = cause instanceof Error ? cause.message : String(cause);
      const message = rawMessage.slice(0, 256).replace(/[\r\n]/g, ' ')
        .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b|\b[a-f\d]{32,}\b|\b(?:https?|wss?):\/\/\S+/gi, '[redacted]');
      const peer = socketForLink.peerSnapshot(target);
      throw new Error(`${name} signed link failed: code=${code} message=${message}; ` +
        `stage=transport-handshake relayConnected=${socketForLink.relayConnected()} ` +
        `relayRoute=${socketForLink.relayRoute()?.via ?? 'none'} ` +
        `rosterKnown=${socketForLink.knowsPeer(target)} certificatePresent=${Boolean(socketForLink.certificateFor(target))} ` +
        `dialing=${socketForLink.isDialing(target)} peerPath=${peer?.path ?? 'none'} ` +
        `relayCloses=${JSON.stringify(Object.fromEntries(firstRelayClose))} ` +
        'stun=not-attempted candidates=websocket-relay-only', { cause });
    }
    await client.openLink(target, { controllerName: name, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' }, 5_000);
    const invoke = (channel, arg) => client.invoke(target, { channel, args: [arg] });
    const management = (action, input, id) => invoke(REMOTE_RESOURCE_INVOKE_CHANNEL, {
      collectionId: PLUGIN_COLLECTION, actionId: 'management:' + action, client: clientOptions, input,
      ...(id ? { resourceRef: resource(id) } : {}),
    });
    return { invoke, management, suppress: fn => { suppress = fn; } };
  }
  const desk = await controller(desktopApi, 'plugin-desktop', 'darwin');
  const phone = await controller(phoneApi, 'plugin-phone', 'ios');
  const read = async (controller, name, input, id) => {
    const response = await controller.management(name, input, id);
    assert.equal(response.ok, true, JSON.stringify(response.error));
    return response.result.result;
  };
  const caps = await phone.invoke(REMOTE_RESOURCE_MANIFEST_CHANNEL, { client: clientOptions });
  assert.ok(caps.ok && caps.result.collections.some(c => c.id === 'plugins' &&
    c.actions.some(a => a.id === 'management:snapshot')));
  const snapshot = await read(desk, 'snapshot', { read: 'installed' });
  assert.deepEqual(snapshot.ghosts.map(({ instanceKey, enabled, approval, dir }) => [instanceKey, enabled, approval, dir]),
    legacy.map(({ instanceKey, enabled, approval }) => [instanceKey, enabled, approval, '']));
  const listed = await phone.invoke(REMOTE_RESOURCE_LIST_CHANNEL, { collectionId: PLUGIN_COLLECTION, client: clientOptions });
  assert.deepEqual(listed.result.items.map(item => item.ref.id), legacy.map(g => g.instanceKey));
  const detail = await phone.invoke(REMOTE_RESOURCE_GET_CHANNEL, { ref: resource(legacy[0].instanceKey), client: clientOptions });
  assert.ok(detail.ok && !detail.result.actions.some(a => a.id.startsWith('open:')));
  let suggestion;
  const releaseLookup = provideGhostReconnectLookup(ghost => {
    if (ghost.manifest.id !== 'legacy-active') throw new Error('unreadable');
    return suggestion;
  });
  cleanup.after(releaseLookup);
  const readUsage = async () => {
    const reply = await phone.invoke(REMOTE_RESOURCE_GET_CHANNEL, { ref: resource(legacy[0].instanceKey), client: clientOptions });
    assert.ok(reply.ok, JSON.stringify(reply.error));
    return reply.result.blocks.find(block => block.id === 'capabilities').data.usage;
  };
  const plainUsage = detail.result.blocks.find(block => block.id === 'capabilities').data.usage;
  assert.equal(plainUsage.setup.state, 'unknown');
  for (const [next, accountReconnect] of [[{}, 'here'], [{ sourcePluginName: 'Private source' }, 'source']]) {
    suggestion = next;
    assert.deepEqual(await readUsage(), { ...plainUsage, accountReconnect });
    assert.deepEqual((await read(desk, 'snapshot', { read: 'installed' })).ghosts,
      snapshot.ghosts.map((ghost, index) => index === 0 ? { ...ghost, accountReconnect } : ghost));
  }
  suggestion = undefined;
  assert.deepEqual(await readUsage(), plainUsage);
  assert.deepEqual((await read(desk, 'snapshot', { read: 'installed' })).ghosts, snapshot.ghosts);
  releaseLookup();
  const first = snapshot.ghosts[0];
  const approval = ghostInstallApprovalToken(first.approval);
  const wrong = await phone.management('begin', { kind: 'enable', operationId: randomUUID(), expectedInstalledApproval: approval }, legacy[1].instanceKey);
  assert.equal(wrong.ok, false);
  assert.equal((await manager.listAsync())[1].enabled, false);
  const disableId = randomUUID();
  const workersBeforeDisable = snapshotWorkers;
  await read(phone, 'begin', { kind: 'disable', operationId: disableId, expectedInstalledApproval: approval }, first.instanceKey);
  assert.equal((await until(() => read(phone, 'operation', { operationId: disableId }), result => result.phase !== 'running')).phase, 'succeeded');
  assert.equal((await manager.listAsync())[0].enabled, false);
  assert.equal(snapshotWorkers, workersBeforeDisable, 'disabling must not launch a Skill snapshot worker');
  assert.ok(await manager.verifyApprovedSkillSnapshot((await manager.listAsync())[0]), 'disabling retains the approved Skill bytes');

  for (const { instanceKey } of legacy) {
    const taskId = 'background-' + instanceKey;
    sqlite.prepare("INSERT INTO sessions(id,source,status,hidden_at) VALUES (?, 'plugin', 'active', 1)").run(taskId);
    sqlite.prepare("INSERT INTO plugin_task_requests(id,plugin_id,operation,payload,revision) VALUES (?, ?, 'create', '{}', 1)")
      .run(taskId, instanceKey);
  }
  const operationId = randomUUID();
  assert.equal((await read(desk, 'snapshot', { read: 'capabilities' })).agentPluginUninstall, true);
  const uninstall = { kind: 'agent-write', operationId, agentRequest: {
    kind: 'uninstall', target: { ghostId: first.manifest.id, instanceId: first.instanceKey },
  } };
  const pending = await read(desk, 'begin', uninstall);
  assert.equal(pending.phase, 'confirmation');
  assert.equal(pending.uninstallTarget.instance_id, first.instanceKey);
  assert.equal(seenCleanup.length, 0, 'uninstall waits for scoped confirmation');
  const answer = { operationId, requestId: pending.writeConfirmationId, confirmed: true };
  assert.equal((await phone.management('answer', answer)).ok, false);
  let lost = false;
  desk.suppress(frame => {
    if (frame.kind !== 'invoke-result') return false;
    lost = true;
    return true;
  });
  void desk.management('answer', answer).catch(() => {});
  await until(() => lost);
  desk.suppress(() => false);
  const verdict = await until(() => read(desk, 'operation', { operationId }), result => result.phase !== 'running');
  assert.equal(verdict.phase, 'succeeded', JSON.stringify(verdict));
  assert.equal(verdict.value.status, 'uninstalled');
  assert.deepEqual(await read(desk, 'begin', uninstall), verdict);
  assert.equal((await phone.management('operation', { operationId })).ok, false);
  assert.deepEqual((await manager.listAsync()).map(g => g.instanceKey), [legacy[1].instanceKey]);
  assert.deepEqual(seenCleanup, [first.instanceKey]);
  const taskRows = sqlite.prepare('SELECT sessions.hidden_at, plugin_task_requests.payload FROM sessions JOIN plugin_task_requests ON sessions.id = plugin_task_requests.id ORDER BY sessions.id').all();
  assert.deepEqual(taskRows.map(row => [row.hidden_at, JSON.parse(row.payload).ownershipRevoked ?? false]),
    [[null, true], [1, false]]);


  await t.test('Desktop sender keeps plugin installs on the package channel while task-copy attachments land beside it', {
    skip: !executablePath && chromiumUnavailable,
  }, async subtest => {
    const close = lifoCleanup(subtest);
    const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true, timeout: 10_000 });
    close.after(() => browser.close());
    const page = await browser.newPage();
    await page.addScriptTag({ content: FILE_PEER_RUNTIME_SOURCE });
    const bridge = await page.evaluateHandle('CindyFilePeerRuntime.createFilePeerRuntime({})');
    const unused = async () => { throw new Error('receive path is not part of this sender'); };
    let core;
    const contents = {
      isDestroyed: () => false,
      send(_channel, id, c) {
        void (async () => {
          try {
            let result;
            if (c.action === 'offer') result = await bridge.evaluate((r, x) => r.offer(x.connection, x.servers, x.streaming), c);
            else if (c.action === 'answer') await bridge.evaluate((r, x) => r.answer(x.connection, x.sdp), c);
            else if (c.action === 'invoke') result = await bridge.evaluate((r, x) => r.invoke(x.connection, x.payload, x.timeoutMs, x.body), c);
            else if (c.action === 'stats') result = await bridge.evaluate((r, x) => r.stats(x.connection), c);
            else if (c.action === 'close') await bridge.evaluate((r, x) => r.close(x.connection), c);
            else throw new Error('unsupported fixture command');
            core.ipc.reply(id, true, result);
          } catch { core.ipc.reply(id, false); }
        })();
      },
    };
    core = createFilePeerCore({
      tempRoot: () => path.join(profile, 'desktop-sender-tmp'),
      readDeviceLinkSettings: () => ({ remoteControlEnabled: true, revokedControllers: [] }),
      resolveAuthorizedMedia: unused,
      handlePeerAttachment: unused,
      transport: { contents, start: async () => {}, dispose() {}, loadIceServers: async () => [] },
    });
    core.setFilePeerStreamTransport(() => true);
    const target = hostIdentity.deviceId;
    const sent = [];
    const invoke = async (peer, channel, args) => {
      assert.equal(peer, target);
      if (channel === FILE_PEER_CHANNEL) sent.push({ ...args[0] });
      return desk.invoke(channel, args[0]);
    };
    const taskInbox = ownerScopedPath(profile, ownerId, 'peer-attachment-inbox');
    const inboxFiles = () => fs.readdir(taskInbox).catch(error => (error.code === 'ENOENT' ? [] : Promise.reject(error)));

    const phoneCaps = await phone.invoke(FILE_PEER_CHANNEL, { action: 'caps' });
    assert.equal(phoneCaps.ok, true, JSON.stringify(phoneCaps.error));
    assert.deepEqual(Object.keys(phoneCaps.result).sort(), ['idleMs', 'maxBytes', 'pluginPackages', 'streaming', 'version']);
    assert.equal((await phone.invoke(FILE_PEER_CHANNEL, { action: 'stream-open' })).ok, false);

    const taskBytes = Buffer.from(randomUUID().repeat(40_000));
    assert.equal(await core.tryUploadPeerAttachment(target, taskBytes, 'application/octet-stream', invoke), null);
    assert.deepEqual(sent.map(r => r.action), ['caps']);
    assert.deepEqual(await inboxFiles(), []);

    sent.length = 0;
    const taskRef = await core.tryUploadPeerAttachment(target, taskBytes, 'application/octet-stream', invoke, undefined, undefined, 'task-copy');
    const landed = parsePeerAttachmentRef(taskRef);
    assert.ok(landed, String(taskRef));
    assert.equal(landed.sha256, createHash('sha256').update(taskBytes).digest('hex'));
    assert.deepEqual(sent.filter(r => r.action === 'stream-open' || r.action === 'offer'), [{ action: 'stream-open', purpose: 'task-copy' }]);
    const taskFiles = await inboxFiles();
    assert.ok(taskFiles.includes(landed.ticket), JSON.stringify(taskFiles));

    await until(() => sent.some(r => r.action === 'close'));
    const held = [];
    for (let i = 0; i < 2; i += 1) {
      const opened = await desk.invoke(FILE_PEER_CHANNEL, { action: 'stream-open', purpose: 'task-copy' });
      assert.equal(opened.ok, true, JSON.stringify(opened.error));
      held.push(opened.result.connection);
    }
    assert.equal(await core.tryUploadPeerAttachment(target, taskBytes, 'application/octet-stream', invoke, undefined, undefined, 'task-copy'), null);
    for (const connection of held) assert.equal((await desk.invoke(FILE_PEER_CHANNEL, { action: 'close', connection })).ok, true);
    assert.equal(await core.tryUploadPeerAttachment(target, taskBytes, 'application/octet-stream', invoke, undefined, undefined, 'task-copy'), null);
    assert.deepEqual(await inboxFiles(), taskFiles);

    sent.length = 0;
    const archive = await fs.readFile(await writeTestCindyPackage(path.join(profile, 'desktop-sender.cindy'), manifestFor('desktop-sender-file', '1.0.0')));
    const pluginRef = await core.tryUploadPeerAttachment(target, archive, 'application/octet-stream', invoke, undefined, undefined, 'plugin-package');
    assert.ok(parsePeerAttachmentRef(pluginRef), String(pluginRef));
    assert.ok(sent.filter(r => r.action === 'caps').every(r => !('purpose' in r)));
    assert.deepEqual(sent.filter(r => r.action === 'stream-open' || r.action === 'offer').map(r => [r.action, r.purpose]),
      [['offer', 'plugin-package']]);
    assert.deepEqual(await inboxFiles(), taskFiles);
    const operationId = randomUUID();
    await read(desk, 'begin', { kind: 'install-file', operationId, attachment: pluginRef });
    const pending = await until(() => read(desk, 'operation', { operationId }), result => result.phase !== 'running');
    assert.equal(pending.phase, 'confirmation', JSON.stringify(pending));
    await read(desk, 'cancel', { operationId });
    assert.deepEqual(await inboxFiles(), taskFiles);
  });

  await t.test('accepts a real package data channel, rejects another controller’s approval and revokes a pending install', {
    skip: !executablePath && chromiumUnavailable,
  }, async subtest => {
    const close = lifoCleanup(subtest);
    const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true, timeout: 10_000 });
    close.after(() => browser.close());
    const page = await browser.newPage();
    await page.addScriptTag({ content: FILE_PEER_RUNTIME_SOURCE });
    const sender = await page.evaluateHandle('CindyFilePeerRuntime.createFilePeerRuntime({})');
    async function upload(controller, version) {
      const file = await writeTestCindyPackage(path.join(profile, 'synthetic.cindy'), manifestFor('managed-file-test', version));
      const bytes = await fs.readFile(file);
      const local = randomUUID();
      const sdp = await sender.evaluate((runtime, id) => runtime.offer(id, [], true), local);
      const opened = await controller.invoke(FILE_PEER_CHANNEL, { action: 'offer', sdp, purpose: 'plugin-package' });
      assert.equal(opened.ok, true, JSON.stringify(opened.error));
      const remote = opened.result.connection;
      try {
        await sender.evaluate((runtime, input) => runtime.answer(input.local, input.sdp), { local, sdp: opened.result.sdp });
        return await uploadPeerAttachment({ size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
          async (offset, length) => bytes.subarray(offset, offset + length).toString('base64'),
          async request => {
            const payload = JSON.stringify({ channel: FILE_PEER_CHANNEL, args: [{ action: 'attachment', connection: remote, request }] });
            const raw = await sender.evaluate((runtime, input) => runtime.invoke(input.local, input.payload), { local, payload });
            const reply = JSON.parse(raw);
            assert.equal(reply.ok, true);
            return reply.result;
          }, () => {});
      } finally {
        await sender.evaluate((runtime, id) => runtime.close(id), local);
        await controller.invoke(FILE_PEER_CHANNEL, { action: 'close', connection: remote });
      }
    }
    const file = await upload(desk, '1.0.0');
    const openInstall = async (controller, attachment) => {
      const id = randomUUID();
      await read(controller, 'begin', { kind: 'install-file', operationId: id, attachment });
      return until(() => read(controller, 'operation', { operationId: id }), result => result.phase !== 'running');
    };
    const foreignFile = await openInstall(phone, file);
    assert.equal(foreignFile.phase, 'failed');
    assert.equal(foreignFile.errorCode, 'GHOST_FILE_INVALID');
    const pending = await openInstall(desk, file);
    assert.equal(pending.phase, 'confirmation', JSON.stringify(pending));
    const answer = { operationId: pending.operationId, requestId: pending.consent.requestId, confirmed: true };
    assert.equal((await phone.management('answer', answer)).ok, false);
    assert.equal((await read(desk, 'operation', { operationId: pending.operationId })).phase, 'confirmation');
    await read(desk, 'answer', answer);
    assert.equal((await until(() => read(desk, 'operation', { operationId: pending.operationId }), result => result.phase !== 'running')).phase, 'succeeded');
    const installed = (await manager.listAsync()).find(g => g.manifest.id === 'managed-file-test');
    assert.ok(installed?.enabled && installed.namespace === 'local' && installed.approval.state === 'approved');

    const cancelled = await openInstall(phone, await upload(phone, '1.1.0'));
    assert.equal(cancelled.phase, 'confirmation');
    await read(phone, 'cancel', { operationId: cancelled.operationId });
    assert.equal((await until(() => read(phone, 'operation', { operationId: cancelled.operationId }), result =>
      result.phase !== 'running' && result.phase !== 'confirmation')).phase, 'cancelled');
    const stale = await openInstall(phone, await upload(phone, '1.2.0'));
    assert.equal(stale.phase, 'confirmation');
    await host.revoke('plugin-phone');
    const afterRevoke = await phone.management('answer', {
      operationId: stale.operationId, requestId: stale.consent.requestId, confirmed: true,
    }).catch(() => ({ ok: false }));
    assert.equal(afterRevoke.ok, false);
    const current = await read(desk, 'snapshot', { read: 'installed' });
    assert.equal(current.ghosts.find(g => g.instanceKey === installed.instanceKey)?.manifest.version, '1.0.0');

    const update = await openInstall(desk, await upload(desk, '1.3.0'));
    assert.equal(update.phase, 'confirmation', JSON.stringify(update));
    await read(desk, 'answer', { operationId: update.operationId, requestId: update.consent.requestId, confirmed: true });
    const updated = await until(() => read(desk, 'operation', { operationId: update.operationId }), result => result.phase !== 'running');
    assert.equal(updated.phase, 'succeeded', JSON.stringify(updated));
    const replacement = (await manager.listAsync()).find(g => g.instanceKey === installed.instanceKey);
    assert.equal(replacement?.manifest.version, '1.3.0');
    assert.notDeepEqual(replacement.approval, installed.approval);
    blockedCredentialCleanup = installed.instanceKey;
    const relId = installedGhostPhysicalRelId(replacement);
    const receipts = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
    const remoteUninstall = async ghost => {
      const operationId = randomUUID();
      await read(desk, 'begin', { kind: 'uninstall', operationId,
        expectedInstalledApproval: ghostInstallApprovalToken(ghost.approval) }, ghost.instanceKey);
      return until(() => read(desk, 'operation', { operationId }), result => result.phase !== 'running');
    };
    const confirmReinstall = async () => {
      const attempt = await openInstall(desk, await upload(desk, '1.4.0'));
      assert.equal(attempt.phase, 'confirmation', JSON.stringify(attempt));
      const { operationId, consent } = attempt;
      await read(desk, 'answer', { operationId, requestId: consent.requestId, confirmed: true });
      return until(() => read(desk, 'operation', { operationId }), result =>
        result.phase !== 'running' && result.phase !== 'confirmation');
    };

    const detached = await remoteUninstall(replacement);
    assert.equal(detached.phase, 'succeeded', JSON.stringify(detached));
    assert.deepEqual(seenCleanup, [first.instanceKey, installed.instanceKey]);
    await assert.rejects(fs.stat(replacement.dir), { code: 'ENOENT' });
    assert.equal(receipts.readForRecovery(relId).state, 'missing');
    const journal = receipts.readPendingMutationSync(relId);
    assert.equal(journal.state, 'valid');
    assert.equal(journal.mutation.kind, 'uninstall');
    assert.equal(journal.mutation.approval, ghostInstallApprovalToken(replacement.approval));
    assert.equal(journal.mutation.privateStateStoragePart, installed.instanceKey);
    assert.ok(journal.mutation.trashId);
    const retry = await confirmReinstall();
    assert.equal(retry.phase, 'failed', JSON.stringify(retry));
    assert.equal(retry.errorCode, 'GHOST_REINSTALL_CLEANUP_PENDING');
    assert.deepEqual(receipts.readPendingMutationSync(relId), journal);
    await assert.rejects(fs.stat(replacement.dir), { code: 'ENOENT' });
    blockedCredentialCleanup = undefined;
    await manager.retryInterruptedMutationsAfterDbReady();
    assert.equal(receipts.readPendingMutationSync(relId).state, 'missing');
    assert.deepEqual((await manager.listAsync()).map(g => g.instanceKey), [legacy[1].instanceKey]);

    const reinstall = await confirmReinstall();
    assert.equal(reinstall.phase, 'succeeded', JSON.stringify(reinstall));
    const restored = (await manager.listAsync()).find(g => g.instanceKey === installed.instanceKey);
    assert.equal(restored?.manifest.version, '1.4.0');
    assert.equal(restored.dir, replacement.dir);
    blockedCredentialCleanup = installed.instanceKey;
    const interrupted = await manager.uninstall(relId, { cleanupPrivateState: true });
    assert.equal(interrupted.rejection?.reason, 'Fixture credential removal unavailable');
    const quarantined = (await manager.listAsync()).find(g => g.instanceKey === installed.instanceKey);
    assert.equal(quarantined?.approval.state, 'invalid');
    const removed = await remoteUninstall(quarantined);
    assert.equal(removed.phase, 'failed', JSON.stringify(removed));
    assert.equal(removed.errorCode, 'PRECONDITION_FAILED');
    assert.ok((await fs.stat(replacement.dir)).isDirectory());
    const blocked = await openInstall(desk, await upload(desk, '1.5.0'));
    assert.equal(blocked.phase, 'failed', JSON.stringify(blocked));
    assert.equal(blocked.errorCode, 'GHOST_REINSTALL_STARTUP_CLEANUP_PENDING');
    blockedCredentialCleanup = undefined;
    await manager.retryInterruptedMutationsAfterDbReady();
    assert.equal(receipts.readPendingMutationSync(relId).state, 'missing');
    await assert.rejects(fs.stat(replacement.dir), { code: 'ENOENT' });
    assert.deepEqual((await manager.listAsync()).map(g => g.instanceKey), [legacy[1].instanceKey]);
  });
  await host.revoke('plugin-phone');
  const revoked = await phone.management('snapshot', { read: 'installed' }).catch(() => ({ ok: false }));
  assert.equal(revoked.ok, false);
  assert.equal((await desk.management('snapshot', { read: 'installed' })).ok, true);
});
