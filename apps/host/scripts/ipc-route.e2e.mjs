import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_IPC_DOCUMENT_POLICY, HOST_IPC_ENTRIES, HOST_IPC_MANIFEST_PATH, HOST_IPC_PROTOCOL,
  checkHostIpcArgs, hostIpcFingerprint, hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import { HOST_IPC_NATIVE_INTERNAL_ENTRIES, HOST_IPC_ROUTE_ENTRIES } from '@cindy/maker-shared/host-ipc-native-internal';
import { readHostEndpoint, requestHostStop } from '../src/control.mjs';
import { createHostIpcProxy } from '../../desktop/src/main/host-ipc-proxy.ts';
import { installSessionShareWindow, invokeSessionShareImport } from '../../desktop/src/main/session-share/sessionShareWindowCore.ts';
import {
  isModelPageChannel, MODEL_CLIENT_VERSION_HEADER, MODEL_CONNECTION_HEADER, MODEL_DOCUMENT_CONTROL, MODEL_PAGE, MODEL_SEQUENCE_HEADER,
} from '../../desktop/src/shared/officialModelPaging.ts';

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-ipc-e2e-'));
const appDir = fileURLToPath(new URL('..', import.meta.url));
const releaseDir = process.env.CINDY_TEST_HOST_RELEASE;
const port = await new Promise((resolve, reject) => {
  const probe = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const { port: free } = probe.address();
    probe.close(() => resolve(free));
  });
});
const appDataDir = path.join(profile, 'app-data');
const env = { ...process.env, CINDY_HOST_DATA_DIR: profile, CINDY_HOST_APP_DATA_DIR: appDataDir,
  CINDY_HOST_KEYRING_APPLICATION: 'cindy-ipc-route-isolated-keyring', CINDY_HOST_PORT: String(port),
  XDT_DEVICE_ID_OVERRIDE: 'cindy-ipc-route-isolated-test' };
env.HOME = path.join(profile, 'home');
env.USERPROFILE = env.HOME;
await fs.mkdir(env.HOME);
await fs.mkdir(appDataDir);
for (const key of ['CINDY_HOST_OWNER', 'CINDY_HOST_OWNER_KEY', 'NODE_OPTIONS', 'NODE_PATH']) delete env[key];
const children = new Set();

const IPC_ROUTE_TIMEOUT_MS = 150_000;
const timings = new Map();
let stageStarted;
let timedOut = false;
function beginStage(name) {
  if (stageStarted) timings.set(stageStarted.name, performance.now() - stageStarted.time);
  stageStarted = { name, time: performance.now() };
}
function formatExitContext(code, signal, elapsedMs) {
  const stage = stageStarted?.name ?? 'unknown';
  const timeoutNote = timedOut ? `, script deadline ${IPC_ROUTE_TIMEOUT_MS}ms exceeded` : '';
  return `stage=${stage}, elapsed=${Math.round(elapsedMs)}ms, code=${code}, signal=${signal}${timeoutNote}`;
}

function launch() {
  const startedAt = performance.now();
  const sourceImports = ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs'];
  if (env.CINDY_TEST_SLOW_FS === '1') sourceImports.push('--import', './src/loaders/test-slow-fs.ts');
  const child = spawn(releaseDir ? path.join(releaseDir, 'bin', process.platform === 'win32' ? 'node.exe' : 'node') : process.execPath,
    releaseDir ? [path.join(releaseDir, 'bin/host.mjs'), 'serve']
      : [...sourceImports, 'src/main.ts', 'serve'], {
      cwd: releaseDir ? profile : appDir, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
  children.add(child);
  let output = '';
  const exit = once(child, 'exit').then(([code, signal]) => { children.delete(child); return { code, signal, output }; });
  const listening = new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { output += chunk; if (output.includes('cindy-host listening on ')) resolve(); });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('error', reject);
    child.once('exit', (code, signal) => reject(new Error(
      `Host exited before listening (${formatExitContext(code, signal, performance.now() - startedAt)}): ${output || '(no output)'}`,
    )));
  });
  listening.catch(() => undefined);
  return { child, exit, listening };
}

async function stop(host) {
  const startedAt = performance.now();
  assert.deepEqual(await requestHostStop(profile), { stopping: true });
  const exited = await host.exit;
  assert.equal(exited.code, 0,
    `Host did not stop cleanly (${formatExitContext(exited.code, exited.signal, performance.now() - startedAt)}): ${exited.output || '(no output)'}`);
  const deadline = Date.now() + 10_000;
  while (readHostEndpoint(profile) && Date.now() < deadline) await delay(25);
  assert.equal(readHostEndpoint(profile), null, 'Host must release its profile');
}

const signedOut = () => ({ dataOwnerId: null, ownerGeneration: 0, canEnterApp: false });

const deadline = setTimeout(() => {
  timedOut = true;
  for (const child of children) child.kill('SIGTERM');
}, IPC_ROUTE_TIMEOUT_MS);
try {
  beginStage('first');
  const first = launch();
  await first.listening;
  const endpoint = readHostEndpoint(profile);
  const token = (await fs.readFile(path.join(profile, 'host-api-token'), 'utf8')).trim();
  const post = (pathname, headers = {}, body = null, send = fetch) => send(`${endpoint.baseUrl}${pathname}`, { method: 'POST', redirect: 'error',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
    .then(async response => ({ status: response.status, body: await response.json() }));

  assert.deepEqual(await post(HOST_IPC_MANIFEST_PATH, { 'x-cindy-host-instance': endpoint.instanceId }), { status: 200, body: {
    protocol: HOST_IPC_PROTOCOL, instanceId: endpoint.instanceId, focusConfirmation: true,
    relocationSelections: true,
    entries: HOST_IPC_ROUTE_ENTRIES.map(entry => ({ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) })),
  } });
  for (const entry of HOST_IPC_NATIVE_INTERNAL_ENTRIES) {
    assert.ok(!HOST_IPC_ENTRIES.includes(entry) && entry.nativeOnly === true, entry.channel);
    assert.deepEqual(entry.audience, ['local'], entry.channel);
    const unattached = await post(hostIpcPath(entry.channel), {
      'x-cindy-host-instance': endpoint.instanceId, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
    }, { args: [{ ticket: 'e2e', planId: 'e2e', deviceId: 'e2e' }] });
    assert.equal(unattached.status, 409, entry.channel);
    assert.equal(unattached.body.error, 'owner_runtime_unavailable', entry.channel);
  }
  assert.deepEqual(await post(HOST_IPC_MANIFEST_PATH), { status: 428, body: { error: 'host_instance_required' } });
  assert.deepEqual(await post(HOST_IPC_MANIFEST_PATH, { 'x-cindy-host-instance': 'host-old' }),
    { status: 409, body: { error: 'host_instance_changed' } });

  const sent = [];
  const logs = [];
  const recording = (url, init) => {
    sent.push({ path: new URL(url).pathname, instance: init.headers['x-cindy-host-instance'],
      contract: init.headers[HOST_IPC_CONTRACT_HEADER] });
    return fetch(url, init);
  };
  const sessionActionArgs = new Map([
    ['maker:input:merge', ['e2e-session', ['e2e-first', 'e2e-second'], {}]],
    ['local-db:sessions:dismiss-pending-alerts', [['e2e-session']]],
    ['local-db:sessions:touchUserSend', ['e2e-session']],
  ]);
  const attachmentTransfer = {
    owner: { dataOwnerId: 'e2e-desktop-owner', ownerGeneration: 1 }, transferId: randomUUID(), digest: 'a'.repeat(64),
    expires: Date.now() + 60_000, documentId: randomUUID(), sessionId: 'e2e-session', mimeType: 'image/png',
  };
  const connectionArgs = new Map([
    ['chat-attachment:cleanup', [['example.cmd.bin']]],
    ['chat-attachment:stage', [{ ...attachmentTransfer, purpose: 'chat-attachment:stage', sessionId: '',
      name: 'example.cmd', ext: '.cmd', mimeType: 'application/octet-stream' }]],
    ['cindy-media:storage-cleanup', [{ scope: 'remote-media', draftUrls: [], zeroRefHashes: [], evictCacheHashes: [],
      deadDirNames: [], cleanTmpFiles: false }]],
    ['desktop:remote-outbox:remove', [{ sessionId: 'e2e-session', clientId: 'e2e-input', kind: 'message' }]],
    ['desktop:remote-outbox:remove-session', ['e2e-session']],
    ['desktop:remote-outbox:upsert', [{ kind: 'message', sessionId: 'e2e-session', clientId: 'e2e-input' }]],
    ['image-cache:cleanup-files', [['xdt-image://e2e-session/example.png']]],
    ['image-cache:cleanup-session', ['e2e-session']],
    ['image-cache:from-buffer', [{ ...attachmentTransfer, purpose: 'image-cache:from-buffer', name: 'clipboard', ext: '' }]],
    ['image-cache:from-path', [{ ...attachmentTransfer, purpose: 'image-cache:from-path', name: 'example.png', ext: '.png' }]],
    ['ghosts:mail-preview', ['e2e-session', 'https://mail.example.test/draft', false]],
    ['local-db:messages:updateContent', ['e2e-session', 'e2e-message', 'edited']],
    ['local-db:sessions:restore-if-archived', ['e2e-session', { workspaceKind: 'dialogue', workingDir: null, remoteHostId: null }]],
    ['local-db:sessions:create:v2', [{ id: 'e2e-session', workspaceKind: 'dialogue', writableDirs: [profile] }]],
    ['local-db:sessions:discard-unused', ['e2e-session']],
    ['local-db:sessions:patch-meta', ['e2e-session', { title: 'e2e' }]],
    ['local-db:sessions:project-archive', [{ directory: '/e2e', operation: 'apply', action: 'archive' }]],
    ['local-db:session-share:cancel', [{ draftId: 'e2e-draft' }]],
    ['local-db:session-share:commit', [{ draftId: 'e2e-draft', workingDir: profile }]],
    ['local-db:session-share:export', [{ start: true, sessionId: 'e2e-session' }]],
    ['local-db:session-share:inspect', [{ start: true }]],
    ['local-db:session-share:unlock', [{ draftId: 'e2e-draft', password: 'e2e-secret' }]],
    ['maker:compact-session', ['e2e-session', 'Keep the decision']],
    ['maker:cross-agent:convert', [[]]],
    ['maker:cross-agent:detect', [profile, 'codex']],
    ['maker:fork', [{ version: 1, action: 'create', requestId: '6d3b8b1e-2f52-4d0a-9c5e-6f1d2a7b9c01',
      sourceSessionId: 'e2e-session', messageClientId: 'e2e-message' }]],
    ['maker:fork-strip-encrypted', ['e2e-session']],
    ['maker:input:cancel-usage-limit-wait', ['e2e-session']],
    ['maker:input:clear-session', ['e2e-session']],
    ['maker:get-session-tree', ['e2e-session']],
    ['maker:input:compact', ['e2e-session', { agentKind: 'claude-code', workingDir: profile, model: 'e2e-model' }]],
    ['maker:input:set-edit-lock', ['e2e-session', 'e2e-input', true]],
    ['maker:input:set-interaction-lock', ['e2e-session', 'composer', true]],
    ['maker:input:update-content', ['e2e-session', 'e2e-input', { clientId: 'e2e-input', text: 'edited' }]],
    ['maker:rewind:preview', ['e2e-session', 'e2e-input']],
    ['maker:navigate-session-tree', ['e2e-session', 'e2e-entry', { summarize: false }]],
    ['maker:rewind:commit', ['e2e-session', 'e2e-input', { stopIfRunning: true, confirmedBatchClientIds: ['e2e-input'] }]],
    ['maker:side-chat:v1', ['e2e-session']],
  ]);
  const desktopOwner = { dataOwnerId: 'e2e-desktop-owner', ownerGeneration: 1, canEnterApp: true };
  const modelConnection = randomUUID();
  const modelDocument = { id: randomUUID(), signal: new AbortController().signal };
  assert.deepEqual(await post(MODEL_DOCUMENT_CONTROL, { 'x-cindy-host-instance': endpoint.instanceId }, {
    connection: modelConnection, documents: [modelDocument.id], sequence: 1,
  }), { status: 409, body: { ok: false } });
  let currentOwner = signedOut();
  let currentStream;
  const pinnedProxy = createHostIpcProxy({ baseUrl: endpoint.baseUrl, token, instanceId: endpoint.instanceId, fetch: recording,
    modelConnection: () => currentStream, readOwner: () => currentOwner, applyAuthState: () => undefined, log: message => logs.push(message) });
  const registry = new Map(HOST_IPC_ENTRIES.map(entry => [entry.channel, entry]));
  const moveEntry = registry.get('maker:input:move');
  const providerUpdate = registry.get('maker:provider:custom:update');
  const providerConfig = { id: 'e2e-provider', name: 'E2E provider', runtimes: {} };
  const providerEditArgs = [providerConfig, {}, { listingReceipts: {} }];
  assert.ok(moveEntry);
  assert.ok(providerUpdate);
  assert.equal(checkHostIpcArgs(providerUpdate, providerEditArgs), null);
  await assert.rejects(pinnedProxy.invoke(moveEntry, ['e2e-session', 'e2e-input', 0]), { code: 'OWNER_CHANGED' });
  assert.deepEqual(sent, []);

  const groupId = randomUUID();
  const avatar = 'https://avatars.invalid/avatar.png';
  const cloudRoomCalls = new Map([
    ['maker:chat-server:mask', [{ groupId }, { groupId, action: { type: 'stop' }, operationId: randomUUID() }]],
    ['maker:chat-server:mentions', [{ groupId }, { groupId, readIds: [randomUUID()], operationId: randomUUID() }]],
    ['maker:companion-avatar:resolve', [{ avatar }, { avatar, fetch: true }]],
  ]);
  const forwardedEntries = HOST_IPC_ENTRIES.filter(entry => entry !== moveEntry);
  for (const entry of forwardedEntries) {
    if (isModelPageChannel(entry.channel)) {
      const args = entry.channel === MODEL_PAGE ? [null] : [];
      const requestsBefore = sent.length;
      await assert.rejects(pinnedProxy.invoke(entry, args, modelDocument), { code: 'CONNECTION_CANCELLED' }, entry.channel);
      assert.equal(sent.length, requestsBefore, entry.channel);
      const denied = await post(hostIpcPath(entry.channel), {
        'x-cindy-host-instance': endpoint.instanceId, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
        [HOST_IPC_CALLER_DOCUMENT_HEADER]: modelDocument.id, [MODEL_CONNECTION_HEADER]: modelConnection,
        [MODEL_CLIENT_VERSION_HEADER]: '1.0.0', [MODEL_SEQUENCE_HEADER]: '1', 'accept-language': 'zh-CN',
      }, { args, owner: { dataOwnerId: desktopOwner.dataOwnerId, ownerGeneration: desktopOwner.ownerGeneration } }, recording);
      assert.equal(denied.status, 409, entry.channel);
      assert.equal(denied.body.error, 'owner_runtime_unavailable', entry.channel);
      continue;
    }
    const connectionProbeArgs = connectionArgs.get(entry.channel) ?? cloudRoomCalls.get(entry.channel)?.slice(0, 1)
      ?? (entry === providerUpdate ? providerEditArgs : []);
    if (HOST_IPC_DOCUMENT_POLICY.requiresDocumentConnection(entry.channel, connectionProbeArgs)) {
      const requestsBefore = sent.length;
      const args = connectionProbeArgs;
      if (connectionArgs.has(entry.channel)) {
        assert.equal(checkHostIpcArgs(entry, args), null, entry.channel);
        assert.match(checkHostIpcArgs(entry, []), /^expected .* argument\(s\), got 0$/, entry.channel);
        const mailPreview = entry.channel === 'ghosts:mail-preview';
        const invalidCode = entry.awaitsAcceptedWork === 'write' ? 'INVALID_PARAMS' : 'PERMISSION_DENIED';
        await assert.rejects(pinnedProxy.invoke(entry, []), { code: invalidCode }, entry.channel);
        if (mailPreview) {
          const writeArgs = [args[0], args[1], true];
          assert.equal(checkHostIpcArgs(entry, writeArgs), null, entry.channel);
          await assert.rejects(pinnedProxy.invoke(entry, args), { code: 'PERMISSION_DENIED' }, entry.channel);
          await assert.rejects(pinnedProxy.invoke(entry, writeArgs, modelDocument), { code: 'PERMISSION_DENIED' }, entry.channel);
        }
        await assert.rejects(pinnedProxy.invoke(entry, args, modelDocument), { code: 'PERMISSION_DENIED' }, entry.channel);
        currentOwner = desktopOwner;
        try {
          await assert.rejects(pinnedProxy.invoke(entry, args), { code: 'PERMISSION_DENIED' }, entry.channel);
          await assert.rejects(pinnedProxy.invoke(entry, args, modelDocument), { code: 'CONNECTION_CANCELLED' }, entry.channel);
          currentStream = { id: modelConnection, instance: endpoint.instanceId, signal: modelDocument.signal,
            owner: { ...desktopOwner, ownerGeneration: desktopOwner.ownerGeneration + 1 } };
          await assert.rejects(pinnedProxy.invoke(entry, args, modelDocument), { code: 'CONNECTION_CANCELLED' }, entry.channel);
          currentStream = { ...currentStream, owner: desktopOwner, instance: 'host-old' };
          await assert.rejects(pinnedProxy.invoke(entry, args, modelDocument), { code: 'CONNECTION_CANCELLED' }, entry.channel);
        } finally {
          currentStream = undefined;
          currentOwner = signedOut();
        }
        connectionArgs.delete(entry.channel);
      } else if (cloudRoomCalls.has(entry.channel)) {
        await assert.rejects(pinnedProxy.invoke(entry, []), { code: 'INVALID_PARAMS' }, entry.channel);
        for (const input of cloudRoomCalls.get(entry.channel)) {
          assert.equal(checkHostIpcArgs(entry, [input]), null, entry.channel);
          await assert.rejects(pinnedProxy.invoke(entry, [input], modelDocument), { code: 'PERMISSION_DENIED' }, entry.channel);
          currentOwner = desktopOwner;
          try {
            await assert.rejects(pinnedProxy.invoke(entry, [input]), { code: 'PERMISSION_DENIED' }, entry.channel);
            await assert.rejects(pinnedProxy.invoke(entry, [input], modelDocument), { code: 'CONNECTION_CANCELLED' }, entry.channel);
          } finally { currentOwner = signedOut(); }
        }
        cloudRoomCalls.delete(entry.channel);
      } else if (entry.channel === 'maker:composer-draft:mutate') {
        await assert.rejects(pinnedProxy.invoke(entry, []), { code: 'OWNER_CHANGED' }, entry.channel);
        currentOwner = desktopOwner;
        try {
          await assert.rejects(pinnedProxy.invoke(entry, [desktopOwner]), { code: 'PERMISSION_DENIED' }, entry.channel);
        } finally { currentOwner = signedOut(); }
      } else {
        await assert.rejects(pinnedProxy.invoke(entry, []), { code: 'PERMISSION_DENIED' }, entry.channel);
      }
      assert.deepEqual(sent.slice(requestsBefore).filter(request => request.path !== HOST_IPC_MANIFEST_PATH), [], entry.channel);
      const denied = await post(hostIpcPath(entry.channel), {
        'x-cindy-host-instance': endpoint.instanceId, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
        [HOST_IPC_CALLER_DOCUMENT_HEADER]: modelDocument.id, [MODEL_CONNECTION_HEADER]: modelConnection,
      }, { args, owner: { dataOwnerId: desktopOwner.dataOwnerId, ownerGeneration: desktopOwner.ownerGeneration } }, recording);
      assert.equal(denied.status, 409, entry.channel);
      assert.equal(denied.body.error, 'owner_runtime_unavailable', entry.channel);
      continue;
    }
    const sessionArgs = sessionActionArgs.get(entry.channel);
    const hiddenGroups = entry.channel === 'maker:chat-server:hiddenGroups';
    const args = hiddenGroups ? [{ type: 'list' }] : sessionArgs ? [...sessionArgs, desktopOwner] : undefined;
    if (args) {
      const requestsBefore = sent.length;
      await assert.rejects(pinnedProxy.invoke(entry, args), { code: 'OWNER_CHANGED' }, entry.channel);
      if (hiddenGroups) {
        await assert.rejects(pinnedProxy.invoke(entry, [{ type: 'restore', id: 'fixture-room', revision: 1 }]),
          { code: 'OWNER_CHANGED' }, entry.channel);
      }
      assert.equal(sent.length, requestsBefore, entry.channel);
      currentOwner = desktopOwner;
      try {
        await assert.rejects(pinnedProxy.invoke(entry, args), { code: 'PRECONDITION_FAILED' }, entry.channel);
      } finally {
        currentOwner = signedOut();
      }
    } else if (entry.channel === 'analytics:consent-accept' || entry.channel === 'analytics:legal-terms-accept') {
      const consentArgs = [{ role: 'main', ticket: 'e2e-ticket', proof: 'A'.repeat(86) }];
      assert.equal(checkHostIpcArgs(entry, consentArgs), null, entry.channel);
      await assert.rejects(pinnedProxy.invoke(entry, consentArgs), error =>
        error.code === 'PRECONDITION_FAILED' || error.code === 'PERMISSION_DENIED', entry.channel);
    } else {
      const invokeArgs = entry === providerUpdate ? providerEditArgs
        : entry.channel === 'maker:input:set-expanded' ? ['e2e-session', true] : ['e2e-session'];
      await assert.rejects(pinnedProxy.invoke(entry, invokeArgs), { code: 'PRECONDITION_FAILED' }, entry.channel);
    }
  }
  assert.deepEqual([...connectionArgs.keys()], []);
  assert.deepEqual([...cloudRoomCalls.keys()], []);
  {
    const requestsBefore = sent.length;
    const forwarded = [];
    const sender = { id: 1, isDestroyed: () => false };
    const frame = { detached: false, parent: null, isDestroyed: () => false };
    sender.mainFrame = frame;
    const event = { sender, senderFrame: frame };
    const foreign = { isDestroyed: () => false, webContents: { id: 2 } };
    for (const window of [null, foreign]) {
      installSessionShareWindow({ window: () => window, owner: () => 'e2e-owner', fileTypeName: 'Share',
        dialog: { showOpenDialog: () => assert.fail('the picker must not open without the original window'),
          showSaveDialog: () => assert.fail('the save panel must not open without the original window') } });
      for (const [channel, args] of [['local-db:session-share:export', [{ sessionId: 'e2e-session' }]], ['local-db:session-share:inspect', [{}]], ['local-db:session-share:commit', [{ draftId: 'e2e-draft', workingDir: profile }]]]) {
        await assert.rejects(invokeSessionShareImport(event, { id: 'e2e-document', signal: new AbortController().signal }, channel, args,
          body => { forwarded.push(body); return pinnedProxy.invoke(registry.get(channel), [body]); }), { code: 'PERMISSION_DENIED' }, channel);
      }
    }
    assert.deepEqual(forwarded, []);
    assert.equal(sent.length, requestsBefore);
  }
  const upgradedV2Channels = new Set([
    'local-db:messages:nav-index',
    'maker:mcp:custom:list',
    'maker:model-compaction:set', 'maker:model-context-limit:get',
    'maker:model-context-limit:reset', 'maker:model-context-limit:set',
    'maker:model-price-override:get', 'maker:model-price-override:reset', 'maker:model-price-override:set',
    'maker:get-context-usage', 'maker:usage:history',
    'maker:schedule:create', 'maker:schedule:get', 'maker:schedule:list',
    'maker:schedule:list-runs', 'maker:schedule:list-sidebar-index-runs', 'maker:schedule:update',
    'maker:mcp:custom:create', 'maker:mcp:custom:list', 'maker:mcp:custom:update',
  ]);
  assert.deepEqual(sent.map(({ path, contract }) => ({ path, contract })), [
    { path: HOST_IPC_MANIFEST_PATH, contract: undefined },
    ...forwardedEntries.map(entry => {
      const channel = entry.channel === 'maker:mcp:custom:list'
        ? `${entry.channel}:v3`
        : upgradedV2Channels.has(entry.channel) ? `${entry.channel}:v2` : entry.channel;
      return { path: hostIpcPath(channel), contract: hostIpcFingerprint(registry.get(channel)) };
    }),
  ]);
  assert.ok(sent.every(request => request.instance === endpoint.instanceId));

  const providerRefreshArgs = [providerConfig, {}, { listingReceipts: { codex: 'fixture-receipt' } }];
  assert.equal(checkHostIpcArgs(providerUpdate, providerRefreshArgs), null);
  const requestsBeforeRefresh = sent.length;
  currentOwner = desktopOwner;
  try {
    await assert.rejects(pinnedProxy.invoke(providerUpdate, providerRefreshArgs), { code: 'PERMISSION_DENIED' });
    await assert.rejects(pinnedProxy.invoke(providerUpdate, providerRefreshArgs, modelDocument), { code: 'CONNECTION_CANCELLED' });
  } finally {
    currentOwner = signedOut();
  }
  assert.equal(sent.length, requestsBeforeRefresh, 'provider refresh waits for a native window connection');

  sent.length = 0;
  const legacyV2Proxy = createHostIpcProxy({
    baseUrl: endpoint.baseUrl, token, instanceId: endpoint.instanceId, readOwner: signedOut,
    applyAuthState: () => undefined,
    fetch: async (url, init) => {
      const response = await recording(url, init);
      if (new URL(url).pathname !== HOST_IPC_MANIFEST_PATH || !response.ok) return response;
      const manifest = await response.json();
      return Response.json({
        ...manifest,
        entries: manifest.entries.filter(entry => !(
          (entry.channel.endsWith(':v2') && upgradedV2Channels.has(entry.channel.slice(0, -3)))
          || entry.channel === 'maker:mcp:custom:list:v3'
        )),
      });
    },
  });
  for (const channel of upgradedV2Channels) {
    await assert.rejects(legacyV2Proxy.invoke(registry.get(channel), ['e2e-session']), {
      code: 'PRECONDITION_FAILED',
    }, channel);
  }
  assert.deepEqual(sent.map(({ path, contract }) => ({ path, contract })), [
    { path: HOST_IPC_MANIFEST_PATH, contract: undefined },
    ...[...upgradedV2Channels].map(channel => ({
      path: hostIpcPath(channel), contract: hostIpcFingerprint(registry.get(channel)),
    })),
  ]);
  assert.ok(sent.every(request => request.instance === endpoint.instanceId));

  await stop(first);
  beginStage('replacement');
  const replacement = launch();
  await replacement.listening;
  const next = readHostEndpoint(profile);
  assert.equal(next.baseUrl, endpoint.baseUrl);
  assert.notEqual(next.instanceId, endpoint.instanceId);
  const replacementReadProbe = registry.get('billing:get-balance');
  assert.equal(replacementReadProbe?.access, 'read');
  sent.length = 0;
  await assert.rejects(pinnedProxy.invoke(replacementReadProbe, []), { code: 'CONNECTION_FAILED' });
  assert.ok(logs.includes('Host instance changed; staying on the pinned instance'), logs.join('\n'));
  assert.ok(sent.every(request => request.instance !== next.instanceId), 'a pinned proxy never stamps the replacement instance');
  assert.ok(sent.some(request => request.path === '/control/attachment'));

  sent.length = 0;
  const unpinned = createHostIpcProxy({ baseUrl: endpoint.baseUrl, token, fetch: recording, readOwner: signedOut,
    applyAuthState: () => undefined });
  await assert.rejects(unpinned.invoke(replacementReadProbe, []), { code: 'CONNECTION_FAILED' });
  assert.deepEqual(sent.map(request => request.path), ['/control/attachment']);
  await stop(replacement);
  console.log('PASS: production Host offers the window registry; proxy paths, headers and envelope reach the owner gate over real HTTP');
  console.log('PASS: a pinned proxy refuses a replacement Host instance at the same address; an unpinned one never forwards to a Host that is not ready');
} finally {
  clearTimeout(deadline);
  if (stageStarted) timings.set(stageStarted.name, performance.now() - stageStarted.time);
  for (const [stage, ms] of timings) console.log(`ipc-route ${stage}: ${Math.round(ms)} ms`);
  if (timedOut) console.error(`ipc-route timed out after ${IPC_ROUTE_TIMEOUT_MS} ms`);
  const remaining = [...children];
  const exits = remaining.map(child => (child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, 'exit')));
  for (const child of remaining) child.kill('SIGTERM');
  await Promise.all(exits);
  await fs.rm(profile, { recursive: true, force: true });
}
