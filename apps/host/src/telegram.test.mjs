import assert from 'node:assert/strict';
import { on, once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { WebSocketServer } from 'ws';
import {
  HOOK_FEATURE_FEISHU_CARDS, HOOK_FEATURE_FEISHU_MULTI_APP, HOOK_FEATURE_FEISHU_STORE_MULTI_BIND,
  ATTACHMENT_UPLOAD_FEATURE, DISCORD_EXTENDED_UPLOAD_FEATURE, HOOK_FEATURE_IM_OUTBOUND, HOOK_FEATURE_IM_OUTBOUND_V2,
  HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_DISCORD, HOOK_FEATURE_PROVIDER_FEISHU,
  HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_TELEGRAM,
  HOOK_FEATURE_SESSION_PICKER, makePing, makeProviderBindSelection, makeProviderBindState, makeProviderBindUpdate,
  makeFeishuCardResult, makeFeishuCardSubmission, makeToolResponse, makeProviderPrefsState, makeQueryRequest, makeTaskDispatch, makeWelcome, parseHookMessage, serializeHookMessage,
} from '../../../packages/slack-hook-protocol/src/index.ts';
import { OwnerSessionStorage } from '../../desktop/src/main/localDb/sessionStorageAdapter.ts';
import { getActiveDataOwnerPushStamp } from '../../desktop/src/main/appSessionState.ts';
import { ownerScopedPath } from '../../desktop/src/main/dataOwnerPath.ts';
import { createHookBindingStore } from '../../desktop/src/main/hook-control/bindings.ts';
import { createPersistedInboxBinding } from '../../desktop/src/main/hook-control/persistedInboxBinding.ts';
import { dialogueWorkspaceRoots } from '../../desktop/src/main/dialogue-workspace-settings.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { createInputQueue } from './agent/input-queue.mjs';
import { createMaintenanceDrain } from './maintenance-drain.ts';
import { idleMaintenanceSources } from './test-support/maintenance-activity.ts';
import { createHostToolService } from './agent/host-tools.ts';
import { createHostConfirmations } from './host-confirmations.ts';
import { createInteractionBroker } from './agent/interactions.mjs';
import { createFakeMaker } from './test-support/input-queue-maker.mjs';
import { createCredentialStore } from './credentials/store.mjs';
import { publishHostEndpoint } from './control.mjs';
import { createHostServer } from './server.mjs';
import { createHostMessageStore } from './message-store.ts';
import { hostRuntimeLayout } from './runtime-layout.mjs';
import { initializeHostTelegramRuntime } from './telegram-runtime.ts';
import { runTelegramCommand } from './telegram-cli.mjs';
import { runFeishuCommand } from './feishu-cli.mjs';
import { runDiscordCommand } from './discord-cli.mjs';
import { createDiscordPlatformFixture } from './test-support/discord-platform.mjs';
import { createDiscordIM, DiscordIM } from '../../../packages/lizi-im/src/discord/index.ts';
import { createFeishuScope, runInScope } from '../../../packages/lizi-im/src/feishu/moduleScope.ts';
import { cardBindingGeneration, clearOwnerOpenId } from '../../../packages/lizi-im/src/feishu/storage.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { openOwnerDatabase } from '../../desktop/src/main/localDb/startupCore.ts';
import { setSessionOpeningModelAdmission } from '../../desktop/src/main/localDb/sessionOpening.ts';
import { drainSessionActiveTurnWrites, markSessionTurnEnded, markSessionTurnStartedDurable } from '../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { messages, sessions } from '../../desktop/src/main/localDb/schema.ts';
import { initLogger } from '../../desktop/src/main/logger.ts';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';
import { getSharedProjectPref } from '../../desktop/src/main/hook-control/sharedProjectPrefs.ts';
import { recordGroupMessage } from '../../desktop/src/main/hook-control/groupWindow.ts';
import { imAttachmentsRoot, removeImSessionAttachmentDirs } from '../../desktop/src/main/im/shared/inboundFileStaging.ts';
import { slowFsScaledTimeout } from './test-support/slow-fs-timeout.ts';

const require = createRequire(new URL('../../desktop/package.json', import.meta.url));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function stop(server) {
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function until(read, failure = async () => '') {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await read()) return;
    await delay(15);
  }
  assert.fail('Timed out waiting for the fixture operation\n' + await failure());
}

test('local Telegram management validates, receives, resumes and removes the encrypted connection', { timeout: slowFsScaledTimeout(180_000, 'Telegram, Lark, Discord and Feishu run seven stateful scenarios in one shared fixture whose slowed file writes add up past the plain budget') }, async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-telegram-test-'));
  const logDir = path.join(profile, 'logs');
  initLogger({ logDir, level: 'debug', isPackaged: true, version: 'telegram-fixture' });
  configureAppDataDir(path.join(profile, 'application-data'));
  const ownerId = 'telegram-fixture-owner';
  const ownerRoot = ownerScopedPath(profile, ownerId);
  configureHostOwner({ userDataDir: profile, ownerId });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(client, ownerId);
  setSessionOpeningModelAdmission(async options => options);
  const dbScope = getCurrentDbClientSnapshot();
  const key = Buffer.alloc(16, 23);
  const canary = '123456:cindy_synthetic_telegram_canary';
  const rejected = '123456:cindy_synthetic_rejected_canary';
  const hookCanary = 'synthetic_official_telegram_test_link'.padEnd(43, '_');
  const discordPlatform = await createDiscordPlatformFixture();
  const discordInputs = [];
  const imRoute = [];
  const hookLink = 'https://t.me/cindy_fixture_bot?start=' + hookCanary;
  const hookUnbound = {
    provider: 'telegram', replyTo: null, state: 'none', attemptId: null, bindingId: null,
    principalId: null, principalName: null, scopeId: null, scopeName: null,
    connectUrl: null, expiresAt: null, reason: null, remediationUrl: null, actions: [],
  };
  const hookConfirmed = {
    ...hookUnbound, state: 'confirmed', bindingId: 'test-hook-binding', principalId: '845',
    scopeId: 'fixture-app', scopeName: 'cindy_fixture_bot', actions: ['revoke'],
  };
  const hookRelay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const hookFrames = [];
  let hookSocket;
  let hookBinding = hookUnbound;
  let hookPrefs = [{ workspace: 'chat', model: 'claude-opus-4-8', effort: 'high',
    agentKind: 'claude-code', permissionMode: 'ask' }];
  const prefsFrame = (replyTo = null) => makeProviderPrefsState({
    provider: 'telegram', bindingId: hookConfirmed.bindingId, scopeId: null,
    bound: true, replyTo, prefs: hookPrefs,
  });
  const sendHook = frame => {
    const encoded = serializeHookMessage(frame);
    assert.equal(parseHookMessage(encoded).ok, true, `Invalid synthetic ${frame.type} fixture`);
    hookSocket.send(encoded);
  };
  hookRelay.on('connection', (socket, request) => {
    hookSocket = socket;
    assert.equal(request.headers.authorization, 'Bearer synthetic-hook-account');
    socket.on('message', raw => {
      const decoded = parseHookMessage(raw.toString());
      assert.equal(decoded.ok, true);
      const frame = decoded.message;
      hookFrames.push(frame);
      if (frame.type === 'hello') {
        assert.equal(frame.payload.deviceId, 'fixture-host');
        sendHook(makeWelcome({ serverName: 'Fixture server', features: [
          HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS,
          HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_SESSION_PICKER,
        ] }));
        sendHook(makeProviderBindState(hookBinding));
      }
      if (frame.type === 'provider.bind.start') {
        sendHook(makeProviderBindUpdate({
          ...hookUnbound, replyTo: frame.payload.requestId, state: 'pending',
          attemptId: 'hook-test-attempt', connectUrl: hookLink,
          scopeId: 'fixture-app', scopeName: 'cindy_fixture_bot',
          expiresAt: Date.now() + 60_000, actions: ['open_connect_url', 'cancel'],
        }));
      }
      if (frame.type === 'provider.bind.revoke') {
        assert.equal(frame.payload.bindingId, hookConfirmed.bindingId);
        hookBinding = hookUnbound;
        sendHook(makeProviderBindUpdate({
          ...hookConfirmed, replyTo: frame.payload.requestId, state: 'revoked', reason: 'user-revoked', actions: [],
        }));
      }
      if (frame.type === 'provider.prefs.get') {
        assert.equal(frame.payload.bindingId, hookConfirmed.bindingId);
        sendHook(prefsFrame(frame.payload.requestId));
      }
    });
  });
  await once(hookRelay, 'listening');
  const feishuCanary = 'synthetic_official_feishu_authorization_state';
  const feishuBindCodeCanary = '7KQ4-M2XD';
  const feishuLink = (app, state = feishuCanary) =>
    `https://accounts.${app.brand === 'lark' ? 'larksuite.com' : 'feishu.cn'}/open-apis/authen/v1/authorize?client_id=${app.appId}&redirect_uri=https%3A%2F%2Ffixture.invalid%2Fcallback&state=${state}`;
  const storeApp = { appId: 'cli_f17e000000000001', brand: 'lark', appType: 'store', botName: 'Store test bot', organization: null };
  const orgApp = { appId: 'cli_f17e000000000002', brand: 'feishu', appType: 'self_built', botName: 'Org test bot', organization: 'Fixture' };
  const unboundFeishu = {
    ...hookUnbound, provider: 'feishu', scopeId: storeApp.appId, scopeName: storeApp.botName,
    bindCode: null,
  };
  const feishuBinding = (app, id, principalId) => ({
    ...unboundFeishu, scopeId: app.appId, scopeName: app.botName, state: 'confirmed',
    bindingId: id, principalId, actions: ['revoke', 'select_device'],
    workingDevice: { name: 'Test desktop', isCurrent: false },
  });
  const storeBinding = feishuBinding(storeApp, 'fixture-feishu-store', 'ou_store_test');
  const orgBinding = feishuBinding(orgApp, 'fixture-feishu-org', 'ou_org_test');
  const feishuRelay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const feishuFrames = [];
  let activeSignal = t.signal;
  const nextRelayFrame = async (relay, type, matches = () => true) => {
    for await (const [frame] of on(relay, 'fixture-frame', { signal: activeSignal })) {
      if (frame.type === type && matches(frame.payload)) return frame;
    }
  };
  const nextFeishuFrame = (type, matches) => nextRelayFrame(feishuRelay, type, matches);
  const feishuBindings = new Map();
  let feishuSocket;
  let feishuConnections = 0;
  let feishuMode = 'multi';
  let attemptCount = 0;
  let attemptReply = 'pending';
  let pendingFeishu;
  let selectReply = 'confirm';
  let deferFeishuSnapshot = false;
  let flapFeishuConnections = 0;
  const sendFeishu = frame => {
    const encoded = serializeHookMessage(frame);
    assert.equal(parseHookMessage(encoded).ok, true, `Invalid synthetic ${frame.type} fixture`);
    feishuSocket.send(encoded);
  };
  const flushFeishuFrames = async () => {
    const pong = nextFeishuFrame('pong');
    sendFeishu(makePing());
    await pong;
  };
  const sendFeishuSnapshot = () => {
    const state = feishuBindings.get(storeBinding.bindingId) ?? unboundFeishu;
    if (feishuMode === 'multi') {
      sendFeishu(makeProviderBindState({
        ...state,
        applications: [storeApp, orgApp].map(app => ({
          app, bindings: [...feishuBindings.values()].filter(row => row.scopeId === app.appId),
        })),
      }));
    } else {
      sendFeishu(makeProviderBindState(feishuMode === 'store' ? { ...state, bindings: [...feishuBindings.values()] } : state));
    }
  };
  feishuRelay.on('connection', (socket, request) => {
    feishuSocket = socket;
    feishuConnections++;
    assert.equal(request.headers.authorization, 'Bearer synthetic-hook-account');
    socket.on('message', raw => {
      const decoded = parseHookMessage(raw.toString());
      assert.equal(decoded.ok, true);
      const frame = decoded.message;
      feishuFrames.push(frame);
      feishuRelay.emit('fixture-frame', frame);
      if (frame.type === 'hello') {
        assert.equal(frame.payload.deviceId, 'fixture-host');
        if (feishuMode === 'refused') {
          socket.close(4001, feishuCanary);
          return;
        }
        sendFeishu(makeWelcome({ serverName: 'Fixture server', features: [
          HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS,
          ...(feishuMode === 'unsupported' ? [] : [HOOK_FEATURE_PROVIDER_FEISHU]),
          ...(['multi', 'store'].includes(feishuMode) ? [HOOK_FEATURE_FEISHU_STORE_MULTI_BIND] : []),
          ...(feishuMode === 'multi' ? [HOOK_FEATURE_FEISHU_MULTI_APP, HOOK_FEATURE_FEISHU_CARDS, 'im-outbound-v1'] : []),
        ] }));
        if (!deferFeishuSnapshot && feishuMode !== 'unsupported') sendFeishuSnapshot();
        if (flapFeishuConnections > 0) {
          flapFeishuConnections--;
          socket.close(1011);
        }
      }
      if (frame.type === 'tool.request' && frame.payload.tool === 'im.send_message') {
        sendFeishu(makeToolResponse({ replyTo: frame.payload.requestId, ok: true, result: { deliveryState: 'sent' } }));
      }
      if (frame.type === 'feishu.card.request') {
        const { requestId, operationId, cardId, revision } = frame.payload;
        sendFeishu(makeFeishuCardResult({ requestId, operationId, cardId, revision, ok: true }));
      }
      if (frame.type === 'provider.bind.start') {
        assert.equal(frame.payload.provider, 'feishu');
        const app = [storeApp, orgApp].find(candidate => candidate.appId === frame.payload.scopeId) ?? storeApp;
        pendingFeishu = {
          ...unboundFeishu, replyTo: frame.payload.requestId, state: attemptReply,
          attemptId: `fixture-feishu-attempt-${++attemptCount}`, scopeId: app.appId, scopeName: app.botName,
          ...(attemptReply === 'pending' ? {
            connectUrl: feishuLink(app), bindCode: feishuBindCodeCanary, expiresAt: Date.now() + 60_000,
            actions: ['open_connect_url', 'cancel'],
          } : { reason: feishuCanary, actions: ['retry'] }),
        };
        sendFeishu(makeProviderBindUpdate(pendingFeishu));
      }
      if (frame.type === 'provider.bind.cancel') {
        assert.equal(frame.payload.attemptId, pendingFeishu.attemptId);
        sendFeishu(makeProviderBindUpdate({
          ...unboundFeishu, scopeId: pendingFeishu.scopeId, replyTo: frame.payload.requestId,
          attemptId: pendingFeishu.attemptId, state: 'failed', reason: 'cancelled',
        }));
      }
      if (frame.type === 'provider.bind.select') {
        const selected = feishuBindings.get(frame.payload.bindingId);
        assert.ok(selected);
        if (selectReply === 'disconnect') { socket.close(); return; }
        const ok = selectReply === 'confirm';
        const workingDevice = { name: 'Fixture Host', isCurrent: true };
        if (ok) feishuBindings.set(selected.bindingId, { ...selected, workingDevice });
        sendFeishu(makeProviderBindSelection({
          ...frame.payload, ok, ...(ok ? { workingDevice } : {}),
        }));
      }
      if (frame.type === 'provider.bind.revoke') {
        const row = feishuBindings.get(frame.payload.bindingId);
        assert.ok(row);
        feishuBindings.delete(row.bindingId);
        sendFeishu(makeProviderBindUpdate({
          ...row, replyTo: frame.payload.requestId, state: 'revoked', reason: 'user-revoked',
          actions: [], workingDevice: undefined,
        }));
      }
    });
  });
  await once(feishuRelay, 'listening');
  const discordRelay = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/discord' });
  await once(discordRelay, 'listening');
  const discordFeatures = [HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_DISCORD];
  const discordHelloFeatures = [...discordFeatures, ATTACHMENT_UPLOAD_FEATURE, DISCORD_EXTENDED_UPLOAD_FEATURE, HOOK_FEATURE_IM_OUTBOUND, HOOK_FEATURE_IM_OUTBOUND_V2];
  const discordAppId = '555555555555555555';
  const discordCode = 'FIXT-DCRD';
  const discordLink = `https://discord.com/oauth2/authorize?client_id=${discordAppId}`;
  const discordUnbound = { ...hookUnbound, provider: 'discord', scopeId: discordAppId };
  const discordBound = {
    ...discordUnbound, state: 'confirmed', bindingId: 'fixture-official-discord-binding',
    principalId: discordPlatform.ownerUserId, actions: ['revoke'],
  };
  const discordRelayFrames = [];
  let officialDiscordSocket;
  let officialDiscordBinding = discordUnbound;
  let discordAuthorization;
  let discordRelayMode = 'ready';
  let discordConnections = 0;
  const sendDiscord = frame => {
    const encoded = serializeHookMessage(frame);
    assert.ok(parseHookMessage(encoded).ok, `Invalid synthetic ${frame.type} fixture`);
    officialDiscordSocket.send(encoded);
  };
  discordRelay.on('connection', (socket, request) => {
    officialDiscordSocket = socket;
    discordConnections++;
    assert.equal(request.headers.authorization, 'Bearer synthetic-hook-account');
    socket.on('message', raw => {
      const decoded = parseHookMessage(raw.toString());
      assert.ok(decoded.ok);
      const frame = decoded.message;
      discordRelayFrames.push(frame);
      discordRelay.emit('fixture-frame', frame);
      if (frame.type === 'hello') {
        assert.equal(frame.payload.deviceId, 'fixture-host');
        assert.deepEqual([...frame.payload.features].sort(), [...discordHelloFeatures].sort());
        if (discordRelayMode === 'reject-hello') {
          socket.close(4001, discordCode);
          return;
        }
        sendDiscord(makeWelcome({ serverName: 'Fixture Discord relay',
          features: discordRelayMode === 'unsupported' ? discordFeatures.slice(0, 2) : discordFeatures }));
        if (discordRelayMode !== 'defer-snapshot') sendDiscord(makeProviderBindState(officialDiscordBinding));
      }
      if (frame.type === 'provider.bind.start') {
        assert.equal(frame.payload.provider, 'discord');
        assert.equal(frame.payload.scopeId, undefined);
        if (discordRelayMode === 'reject-bind') {
          sendDiscord(makeProviderBindUpdate({ ...discordUnbound, replyTo: frame.payload.requestId,
            state: 'failed', attemptId: frame.payload.requestId, reason: 'invalid-device-identity', actions: ['retry'] }));
          return;
        }
        discordAuthorization = {
          ...discordUnbound, replyTo: frame.payload.requestId, state: 'pending',
          attemptId: `discord-attempt-${discordConnections}`, connectUrl: discordLink, bindCode: discordCode,
          expiresAt: Date.now() + 60_000, actions: ['copy_bind_code', 'open_connect_url', 'copy_connect_url', 'cancel'],
        };
        sendDiscord(makeProviderBindUpdate(discordAuthorization));
      }
      if (frame.type === 'provider.bind.cancel') {
        assert.equal(frame.payload.attemptId, discordAuthorization.attemptId);
        sendDiscord(makeProviderBindUpdate({
          ...discordUnbound, replyTo: frame.payload.requestId, state: 'failed',
          attemptId: discordAuthorization.attemptId, reason: 'cancelled', actions: ['retry'],
        }));
      }
      if (frame.type === 'provider.bind.revoke') {
        assert.equal(frame.payload.bindingId, officialDiscordBinding.bindingId);
        officialDiscordBinding = discordUnbound;
        sendDiscord(makeProviderBindUpdate({
          ...discordBound, replyTo: frame.payload.requestId, state: 'revoked', reason: 'user-revoked', actions: [],
        }));
      }
    });
  });
  const owner = { id: 845, is_bot: false, first_name: 'Fixture' };
  const methods = [];
  const incoming = [];
  const delivered = [];
  let conflict = false;
  let sendFailure = null;
  let takeModelTurn;
  let runtimeCurrent = true;
  let updateId = 0;
  const feishuDelivered = [];
  let feishuMessage = null;
  let feishuConnected = 0;
  const createFeishuIm = host => {
    const scope = createFeishuScope({ host, ipc: false });
    let status = { kind: 'idle' };
    const configured = () => Boolean(host.secrets.read('feishu_bot_app_id') && host.secrets.read('feishu_bot_app_secret'));
    const connect = async () => {
      if (configured()) {
        feishuConnected++;
        status = { kind: 'connected', appId: host.secrets.read('feishu_bot_app_id') };
      }
      return { verdict: status.kind };
    };
    return {
      enableScheduledTopicUpgrade() {},
      init: connect, reconnect: connect,
      async saveCredentials({ appId, appSecret, service }) {
        host.secrets.write('feishu_bot_app_id', appId);
        host.secrets.write('feishu_bot_app_secret', appSecret);
        host.secrets.write('feishu_bot_service', service);
        return connect();
      },
      async clearCredentials() {
        runInScope(scope, clearOwnerOpenId);
        for (const name of ['feishu_bot_app_id', 'feishu_bot_app_secret', 'feishu_bot_service']) host.secrets.remove(name);
        status = { kind: 'idle' };
      },
      async pause() { status = { kind: 'idle' }; },
      async dispose() {},
      getStatus: () => status,
      getBotAppId: () => host.secrets.read('feishu_bot_app_id'),
      getService: () => host.secrets.read('feishu_bot_service') === 'lark' ? 'lark' : 'feishu',
      getOwnerOpenId: () => configured() ? 'ou_feishu_owner' : null,
      cardBindingGeneration: (create = false) => runInScope(scope, () => cardBindingGeneration(create)),
      onMessage(callback) { feishuMessage = callback; return () => { if (feishuMessage === callback) feishuMessage = null; }; },
      startReplyFileRecovery() { return () => {}; },
      onCardAction() { return () => {}; },
      onTaskCardAction() { return () => {}; },
      onStatusChange() { return () => {}; },
      async getChatName() { return null; },
      async fetchChatHistoryPage() {
        return { messages: [{
          messageId: 'om_host_history', threadId: '', senderOpenId: 'ou_history',
          senderName: 'Fixture member', senderIsBot: false, text: 'Lark history proof',
          attachments: [{ kind: 'image', imageKey: 'img_fixture' }], createTimeMs: Date.now() - 1_000,
        }], nextPageToken: null };
      },
      async downloadMessageAttachments() { return { attachments: [], unsupported: [] }; },
      async sendText(_id, value) { feishuDelivered.push(value); return { messageId: `om_${feishuDelivered.length}` }; },
      async sendMarkdownText(_id, value) { feishuDelivered.push(value); return { messageId: `om_${feishuDelivered.length}` }; },
      async sendInteractiveCard(_id, card) { feishuDelivered.push(JSON.stringify(card)); return { messageId: `om_${feishuDelivered.length}` }; },
      async startStreamingText() {
        return {
          messageId: 'om_stream', append() {}, replace() {}, close() {}, addExtraImageAbsPath() {},
          async finalize(value) { feishuDelivered.push(value); },
        };
      },
    };
  };
  const fake = createServer(async (request, response) => {
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(request.url);
    let raw = '';
    for await (const part of request) raw += part;
    const payload = JSON.parse(raw || '{}');
    const method = match?.[2];
    if (!match || match[1] !== canary) {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: false, error_code: 401, description: `Invalid ${rejected}` }));
      return;
    }
    methods.push(method);
    let result = true;
    if (method === 'getMe') result = { id: 123456, is_bot: true, first_name: 'Fixture', username: 'fixture_bot' };
    if (method === 'getUpdates') {
      if (conflict) {
        response.writeHead(409, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: false, error_code: 409, description: `Another receiver for ${canary}` }));
        return;
      }
      await delay(20);
      result = incoming.splice(0).filter(update => update.update_id >= (payload.offset ?? 0));
    }
    if (method === 'sendMessage' || method === 'sendRichMessage') {
      delivered.push(payload.rich_message?.markdown ?? payload.text);
      result = { message_id: delivered.length, chat: { id: payload.chat_id, type: 'private' } };
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, result }));
  });
  const fakeUrl = await listen(fake);
  const push = (text, details = {}) => {
    updateId++;
    incoming.push({
      update_id: updateId,
      message: { message_id: updateId, text, date: Math.floor(Date.now() / 1000), from: owner,
        chat: { id: owner.id, type: 'private' }, ...details },
    });
  };
  await fs.writeFile(path.join(profile, 'host-api-token'), 'synthetic-local-bearer', { mode: 0o600 });
  const server = createHostServer({
    token: 'synthetic-local-bearer', instanceId: 'telegram-fixture',
    telegramControl: body => telegram.control(body),
    feishuControl: body => telegram.feishuControl(body),
    discordControl: body => telegram.discordControl(body),
    async deleteSession(id) {
      const root = imAttachmentsRoot();
      await queue.disposeSession(id);
      await new OwnerSessionStorage({ db: () => client }).delete(id);
      await removeImSessionAttachmentDirs(id, root);
      return { deleted: true, sessionId: id };
    },
  });
  const addr = await listen(server);
  const removeEndpoint = publishHostEndpoint(profile, addr, 'telegram-fixture');
  let telegram, queue;
  const shutdownRuntime = async () => {
    await telegram?.close();
    await queue?.dispose();
  };
  t.after(async () => {
    await shutdownRuntime();
    removeEndpoint();
    await stop(server);
    await stop(fake);
    await discordPlatform.close();
    for (const socket of discordRelay.clients) socket.terminate();
    await new Promise(resolve => discordRelay.close(resolve));
    for (const socket of hookRelay.clients) socket.terminate();
    await new Promise(resolve => hookRelay.close(resolve));
    for (const socket of feishuRelay.clients) socket.terminate();
    await new Promise(resolve => feishuRelay.close(resolve));
    clearCurrentDbClient(client);
    await client.dispose();
    await fs.rm(profile, { recursive: true, force: true });
  });

  const initializationWarnings = [];
  const boot = async (initializationError) => {
    const credentials = await createCredentialStore({ userDataDir: profile, platform: 'linux', keyPromise: Promise.resolve(key) });
    const maker = createFakeMaker();
    maker.on = () => () => {};
    maker.listAvailableAgents = () => ['claude-code'];
    maker.getCapabilities = () => ({ permissionModes: [{ id: 'auto' }] });
    maker.getAgentAuthState = async () => ({ authenticated: true });
    maker.recyclePiRuntimeIfResourcesDrifted = async () => false;
    const getSessionMeta = maker.getSessionMeta;
    maker.getSessionMeta = async id => {
      const live = maker.getSession(id);
      if (!live) return getSessionMeta(id);
      return {
        id, workDir: live.workDir, agentKind: live.agentKind, model: live.model,
        permissionMode: live.options.permissionMode, effort: live.options.effort,
      };
    };
    const createSession = maker.createSession;
    maker.createSession = async options => {
      const session = await createSession(options);
      session.setInteractionListener = () => {};
      session.getStatus = () => 'active';
      session.hasStartedClosing = () => false;
      session.onStatusChange = () => () => {};
      session.acquireTurnLease = () => () => {};
      const send = session.send;
      session.send = async (message, options) => {
        const failure = sendFailure;
        if (!failure) return send(message, options);
        sendFailure = null;
        const previous = session.generation;
        try {
          options.onTurnReserved?.(++session.generation);
          await options.beforeProviderStart();
          assert.equal(queue.isTurnRunning(session.id), true);
          if (failure === 'throw') throw new Error('Synthetic pre-dispatch error');
          return { accepted: false, reason: 'provider-rejected-before-dispatch' };
        } finally {
          session.generation = previous;
        }
      };
      return session;
    };
    maker.onSent(id => {
      const session = maker.getSession(id);
      if (takeModelTurn) {
        takeModelTurn({ session, maker });
        return;
      }
      if (id.startsWith('discord_')) discordInputs.push(session.sent.at(-1));
      const answer = `Fixture reply for ${JSON.stringify(session.sent.at(-1))}`;
      setImmediate(() => {
        session.emit({ type: 'text', data: { text: answer, isFinal: true } });
        session.emit({ type: 'done', data: {} });
      });
    });
    const hub = { publish() {} };
    const createMessage = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: hub.publish });
    const interactions = createInteractionBroker({ hub });
    queue = createInputQueue({
      maintenance: createMaintenanceDrain(idleMaintenanceSources(), () => {}),
      getMaker: () => maker, hub, interactions, getOwner: getCurrentDbClientSnapshot,
      readSession: async id => (await client.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1))[0],
      admitLocalRoute: async () => {},
      persistMessage: createMessage,
      markStarted: markSessionTurnStartedDurable,
      async markEnded(id, endedAt) {
        markSessionTurnEnded(id, endedAt);
        await drainSessionActiveTurnWrites(id);
      },
    });
    telegram = await initializeHostTelegramRuntime({
      profileDir: profile, ownerId, owner: dbScope, ownerRoot, credentials,
      isCurrent: () => runtimeCurrent && getCurrentDbClientSnapshot() === dbScope,
      assertWritable() {
        if (initializationError) throw initializationError;
        if (queue.isHeldForDesktop()) throw new Error('profile held');
      },
      maker, input: queue, interactions,
      selection: {
        imSessionControl: {
          registerSwitchedSessionVendorOptionsResolver: () => () => {},
          readPendingAgentSwitchRoute: () => undefined,
        },
        async restoreScheduledModel(id) { imRoute.push(['restore', id]); },
        async applyPendingAgentSwitch(id) { imRoute.push(['apply', id]); },
      },
      autoReview: { oneShot: {} },
      listProviders: async () => [{
        id: 'xd', name: 'Cindy AI', connected: true, source: 'builtin', auth: { method: 'managed' },
        agents: ['claude-code'],
        routing: { 'claude-code': { upstream: 'https://fixture.invalid', authStrategy: 'gateway-key' } },
        models: { 'claude-code': [{
          id: 'claude-opus-4-8', displayName: 'Fixture model', mode: 'chat', contextWindow: 200_000,
          efforts: ['high', 'xhigh'], defaultEffort: 'high',
        }] },
      }],
      listPluginEngineViews: () => [],
      readGatewayKey: () => 'synthetic-gateway-key',
      pendingHandoff: { peek: () => undefined, consume() {} }, createMessage,
      publish: hub.publish, sessionCreated() {},
      official: {
        accountFingerprint: 'fixture-official-account',
        isCurrent: () => runtimeCurrent && getCurrentDbClientSnapshot() === dbScope,
        deviceInfo: () => ({ deviceId: 'fixture-host', deviceName: 'Fixture Host' }),
        getAuthToken: async () => 'synthetic-hook-account',
        refreshAuthToken: async () => false,
        getTelegramUrl: () => `ws://127.0.0.1:${hookRelay.address().port}`,
        getFeishuUrl: () => `ws://127.0.0.1:${feishuRelay.address().port}`,
        getDiscordUrl: () => `ws://127.0.0.1:${discordRelay.address().port}/discord`,
        createDraft: draft => new OwnerSessionStorage({ db: () => client }).create(draft),
        async touchUserSendInDb() {},
        async restoreArchivedSession() {},
        readHiddenProjects: () => [],
      },
      createFeishuIm,
      discordMakeRequest: discordPlatform.makeRequest,
      fetch: (input, init) => fetch(fakeUrl + new URL(input).pathname, init),
    }, { warn: (message, fields) => initializationWarnings.push({ message, fields }) });
    telegram?.start();
  };
  const cli = (args, token) => runTelegramCommand(profile, args, Readable.from(token ? [token + '\n'] : []));
  const secretsCanary = [canary, rejected, hookCanary, feishuCanary, feishuBindCodeCanary, discordCode, discordLink,
    discordPlatform.token, discordPlatform.rejectedToken];
  const hasNoCanary = value => !secretsCanary.some(secret => {
    const serialized = JSON.stringify(value);
    return serialized.includes(secret) || serialized.includes(encodeURIComponent(secret));
  });
  const readTestLog = async () => {
    const files = (await fs.readdir(logDir)).filter(name => name.startsWith('main-') && name.endsWith('.log'));
    const lines = (await Promise.all(files.map(name => fs.readFile(path.join(logDir, name), 'utf8')))).join('\n');
    return secretsCanary.reduce((value, secret) => value.replaceAll(secret, '[redacted]'), lines).slice(-5000);
  };

  const auth = { authorization: 'Bearer synthetic-local-bearer' };
  const scenarioTimeout = slowFsScaledTimeout(30_000, 'each Host IM channel scenario performs local database, log and credential writes whose slowed I/O adds up past the plain budget');
  const runScenario = (name, fn) => t.test(name, { timeout: scenarioTimeout }, async subtest => {
    const previous = activeSignal;
    activeSignal = subtest.signal;
    try {
      await fn(subtest);
    } finally {
      activeSignal = previous;
    }
  });

  await runScenario('personal Telegram validates, receives, resumes and removes the encrypted connection', async () => {
    await boot(new TypeError(rejected));
    assert.equal(telegram, null);
    assert.deepEqual(initializationWarnings, [
      { message: 'Telegram runtime initialization failed', fields: { type: 'TypeError' } },
    ]);
    assert.equal((await fetch(addr + '/health')).status, 200);
    await shutdownRuntime();
    await boot();
    for (const [headers, expected] of [
    [{}, 401],
    [auth, 428],
    [{ ...auth, 'x-cindy-host-instance': 'old-instance' }, 409],
    [{ ...auth, 'x-cindy-host-instance': 'telegram-fixture', origin: 'http://127.0.0.1' }, 403],
  ]) {
    const response = await fetch(addr + '/control/telegram', {
      method: 'POST', headers, body: JSON.stringify({ action: 'connect', token: canary }),
    });
    assert.equal(response.status, expected);
    assert.ok(hasNoCanary(await response.json()), 'Rejected request exposed a credential');
  }
  assert.equal(methods.length, 0);
  assert.equal((await cli(['list'])).status.kind, 'idle');
  assert.deepEqual(await telegram.feishuControl({ action: 'list' }), {
    status: { kind: 'idle' }, appId: null, service: 'feishu', ownerConfigured: false,
  });

  const invalid = await cli(['connect', String(owner.id)], rejected);
  assert.equal(invalid.saveErrorStatus.code, 'invalid-token');
  assert.ok(hasNoCanary(invalid), 'Rejected status carried a credential');
  await assert.rejects(cli(['connect', String(owner.id), rejected], canary), /Usage/);
  const configured = await cli(['connect', String(owner.id)], canary);
  assert.equal(configured.status.kind, 'connected');
  assert.ok(hasNoCanary(configured), 'Connected status carried a credential');
  assert.deepEqual(await telegram.listAdoptable(), { bots: [{ channel: 'telegram', identity: '@fixture_bot' }] });
  const secretDir = path.join(profile, 'safe-storage');
  const names = await fs.readdir(secretDir);
  assert.equal(names.filter(name => name.endsWith('telegram-bot-binding.enc')).length, 1);
  assert.equal(names.some(name => /telegram-(bot-token|owner-user-id)\.enc$/.test(name)), false);
  for (const name of names) {
    assert.ok(hasNoCanary(await fs.readFile(path.join(secretDir, name), 'utf8')), 'Persisted IM data includes a clear credential');
  }

  push('first');
  await until(() => delivered.some(text => text.includes('Fixture reply for') && text.includes('first')), readTestLog);
  assert.equal(opened.db.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'telegram'").get().count, 1);
  assert.equal(opened.db.prepare("SELECT count(*) AS count FROM messages WHERE role = 'user'").get().count, 1);
  const { id: taskId } = opened.db.prepare("SELECT id FROM sessions WHERE source = 'telegram'").get();
  for (const failure of ['reject', 'throw']) {
    await until(() => !queue.isTurnRunning(taskId), readTestLog);
    const before = delivered.length;
    sendFailure = failure;
    push(`rejected ${failure}`);
    await until(() => sendFailure === null && delivered.length > before, readTestLog);
    assert.equal(queue.isTurnRunning(taskId), false, `a rejected ${failure} left the Host task running`);
    const { active_turn_started_at: started, last_turn_ended_at: ended } = opened.db
      .prepare('SELECT active_turn_started_at, last_turn_ended_at FROM sessions WHERE id=?').get(taskId);
    assert.ok(started > 0 && ended >= started, 'the durable turn end must cover the abandoned start');
    push(`next accepted ${failure}`);
    await until(() => delivered.some(text => text.includes('Fixture reply for') && text.includes(`next accepted ${failure}`)), readTestLog);
  }
  await shutdownRuntime();
  await boot();
  await until(async () => (await cli(['list'])).status.kind === 'connected');
  push('after restart');
  await until(() => delivered.some(text => text.includes('Fixture reply for') && text.includes('after restart')), readTestLog);

  const groupChat = { id: -100845, type: 'supergroup', title: 'Fixture group' };
  push(undefined, {
    chat: groupChat, caption: 'Telegram history proof',
    photo: [{ file_id: 'fixture-photo', file_unique_id: 'fixture-photo', width: 1, height: 1 }],
  });
  push('@fixture_bot Telegram group turn', {
    chat: groupChat, entities: [{ type: 'mention', offset: 0, length: '@fixture_bot'.length }],
  });
  const telegramGroupReply = () => delivered.find(text => text.includes('Fixture reply for') && text.includes('Telegram group turn'));
  await until(telegramGroupReply, readTestLog);
  assert.match(telegramGroupReply(), /Telegram history proof/);
  assert.match(telegramGroupReply(), /cindy_telegram_bot/);
  assert.match(telegramGroupReply(), /cindy_group_history/);

  conflict = true;
  await until(async () => (await cli(['list'])).status.kind === 'conflict');
  assert.equal((await cli(['offline'])).status.kind, 'offline');
  assert.equal((await telegram.listAdoptable()).bots.length, 1);
  conflict = false;
  assert.equal((await cli(['online'])).status.kind, 'connected');
  assert.equal((await cli(['remove'])).status.kind, 'idle');
  await shutdownRuntime();
  await boot();
  await delay(50);
  const before = methods.length;
  push('after removal');
  assert.equal((await cli(['list'])).status.kind, 'idle');
  assert.deepEqual(await telegram.listAdoptable(), { bots: [] });
  await delay(75);
  assert.equal(methods.length, before);
  assert.ok(delivered.every(text => !text.includes('after removal')));
  await telegram.pause();
  runtimeCurrent = false;
  assert.doesNotThrow(() => telegram.start());
  runtimeCurrent = true;
  for (const filename of await fs.readdir(logDir)) {
    if (!filename.endsWith('.log') && !filename.endsWith('.ndjson')) continue;
    assert.ok(hasNoCanary(await fs.readFile(path.join(logDir, filename), 'utf8')), 'Log includes a Telegram credential');
  }
  await shutdownRuntime();
  await boot();
  });

  await runScenario('official Telegram dispatches a Host turn and revokes only the test binding', async () => {
    await assert.rejects(runTelegramCommand(profile, ['official', 'connect'], Readable.from([]), { isTTY: false }),
      /interactive terminal/);
    assert.equal(hookFrames.length, 0);
    let terminal = '';
    const officialCli = (...args) => runTelegramCommand(profile, ['official', ...args], Readable.from([]), {
      isTTY: true, write(line) { terminal += line; },
    });
    await officialCli('connect');
    assert.ok(terminal === hookLink + '\n', 'owner terminal must receive the single validated link');
    assert.ok(hasNoCanary(await officialCli('list')));
    hookBinding = hookConfirmed;
    sendHook(makeProviderBindUpdate(hookConfirmed));
    await until(async () => (await officialCli('list')).bindingId === hookConfirmed.bindingId);
    const sharedEffort = () => getSharedProjectPref('chat').effort;
    await until(() => sharedEffort() === 'high', readTestLog);
    hookPrefs = hookPrefs.map(row => ({ ...row, effort: 'xhigh' }));
    sendHook(prefsFrame());
    await until(() => sharedEffort() === 'xhigh', readTestLog);
    const dispatch = {
      externalKey: 'telegram:dm:fixture-app:845:g1',
      workspace: 'chat', prompt: 'hello from the official hook',
      options: { agentKind: 'claude-code', model: 'claude-opus-4-8', permissionMode: 'ask' },
      source: { im: 'telegram', userText: 'hello from the official hook' },
    };
    const finish = async requestId => {
      const received = () => hookFrames.find(frame => frame.type === 'turn.end' && frame.payload.requestId === requestId);
      await until(received, async () => JSON.stringify(hookFrames.filter(frame => frame.type === 'task.ack')));
      return received();
    };
    const attachment = Buffer.from('Synthetic attachment content');
    sendHook(makeTaskDispatch({ ...dispatch, requestId: 'official-hook-turn',
      attachments: [{ name: 'proof.txt', mimeType: 'text/plain', dataBase64: attachment.toString('base64') }],
    }));
    const completion = await finish('official-hook-turn');
    assert.equal(completion.payload.status, 'ok', JSON.stringify(completion));
    assert.match(completion.payload.finalText, /Fixture reply/);
    const ack = hookFrames.find(frame => frame.type === 'task.ack' && frame.payload.sessionId);
    assert.ok(ack);
    const [row] = await client.drizzle.select().from(sessions).where(eq(sessions.id, ack.payload.sessionId));
    assert.equal(row.source, 'telegram');
    const bindings = createHookBindingStore({ filePath: path.join(ownerRoot, 'hook-bindings.json'), log: { warn: assert.fail } });
    assert.equal(bindings.get('slack:fixture-official-account:telegram', dispatch.externalKey), row.id);
    const isBound = createPersistedInboxBinding(() => telegram.officialInboxScope(), dialogueWorkspaceRoots, { warn: assert.fail });
    assert.equal(isBound(row.id, row), true);
    assert.equal((await client.drizzle.select().from(messages).where(eq(messages.sessionId, row.id)))
      .filter(message => message.role === 'user').length, 1);
    sendFailure = 'reject';
    sendHook(makeTaskDispatch({ ...dispatch, sessionId: row.id, requestId: 'official-hook-rejected' }));
    assert.equal((await finish('official-hook-rejected')).payload.status, 'error');
    assert.equal(sendFailure, null);
    assert.equal(queue.isTurnRunning(row.id), false);
    sendHook(makeTaskDispatch({ ...dispatch, sessionId: row.id, requestId: 'official-hook-next' }));
    assert.equal((await finish('official-hook-next')).payload.status, 'ok');

    const hookGroupChatId = '-100846';
    await recordGroupMessage({
      provider: 'telegram', chatId: hookGroupChatId, threadId: null, chatName: 'Fixture hook group',
      messageId: '512', author: { name: 'Fixture member' }, text: 'Official Telegram history proof',
      imageRefs: [{ fileId: 'fixture-hook-photo', name: 'photo.png', mimeType: 'image/png' }],
      sentAt: Date.now() - 180_000,
    }, hookConfirmed.principalId);
    sendHook(makeTaskDispatch({
      ...dispatch,
      requestId: 'official-hook-group-turn',
      externalKey: `telegram:group:${hookConfirmed.scopeId}:${hookGroupChatId}:${hookConfirmed.principalId}:g1`,
      prompt: 'Official Telegram group turn',
      source: { im: 'telegram', userText: 'Official Telegram group turn', triggerMessageId: '513' },
    }));
    const groupCompletion = await finish('official-hook-group-turn');
    assert.equal(groupCompletion.payload.status, 'ok', JSON.stringify(groupCompletion));
    assert.match(groupCompletion.payload.finalText, /Official Telegram history proof/);
    assert.match(groupCompletion.payload.finalText, /cindy_group_history/);

    assert.equal((await officialCli('offline')).status, 'disabled');
    assert.equal(isBound(row.id, row), false);
    assert.equal((await officialCli('list')).bindingId, hookConfirmed.bindingId);
    await officialCli('online');
    await until(async () => (await officialCli('list')).status === 'connected');
    assert.equal(hookFrames.filter(frame => frame.type === 'provider.bind.start').length, 1);
    queue.holdForDesktop('profile held');
    assert.equal(isBound(row.id, row), true);
    await assert.rejects(officialCli('offline'));
    assert.equal(await queue.releaseDesktopHold(), true);
    assert.equal(isBound(row.id, row), true);
    await shutdownRuntime();
    assert.equal(isBound(row.id, row), false);
    await boot();
    await until(async () => (await officialCli('list')).bindingId === hookConfirmed.bindingId &&
      (await officialCli('list')).status === 'connected');
    assert.equal(isBound(row.id, row), true);
    await assert.rejects(officialCli('remove', 'another-binding'));
    assert.equal(hookFrames.filter(frame => frame.type === 'provider.bind.revoke').length, 0);
    await officialCli('remove', hookConfirmed.bindingId);
    assert.equal(isBound(row.id, row), false);
    assert.equal((await officialCli('list')).bindingId, null);
    assert.equal(hookFrames.filter(frame => frame.type === 'provider.bind.revoke').length, 1);
    const attachments = path.join(imAttachmentsRoot(), 'telegram-official', 'sessions', row.id);
    const [leaf] = await fs.readdir(attachments);
    assert.match(leaf, /-proof\.txt$/);
    assert.deepEqual(await fs.readFile(path.join(attachments, leaf)), attachment);
    const deleted = await fetch(addr + '/api/sessions/delete', {
      method: 'POST', headers: { Authorization: 'Bearer synthetic-local-bearer', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: row.id }),
    });
    assert.equal(deleted.status, 200);
    assert.deepEqual(await deleted.json(), { deleted: true, sessionId: row.id });
    await assert.rejects(fs.stat(attachments), { code: 'ENOENT' });
    const logFiles = (await fs.readdir(logDir)).filter(file => file.endsWith('.log'));
    for (const file of logFiles) {
      assert.ok(!(await fs.readFile(path.join(logDir, file), 'utf8')).includes(hookCanary), 'Hook link leaked into logs');
    }
  });

  await runScenario('personal Lark dispatches a Host turn and resumes without another CLI connect', async () => {
    const secret = 'synthetic_feishu_dispatch_canary';
    const cliFeishu = (args, input = '') => runFeishuCommand(profile, args, Readable.from(input ? [input + '\n'] : []));
    const linked = await cliFeishu(['connect', 'lark', 'cli_0000000000000003'], secret);
    assert.equal(linked.appId, 'cli_0000000000000003');
    assert.equal(linked.service, 'lark');
    assert.ok(!JSON.stringify(linked).includes(secret));
    assert.equal(typeof feishuMessage, 'function');
    const emit = async (text, details = {}) => feishuMessage({
      channelName: 'feishu', senderId: 'ou_feishu_owner', chatId: 'oc_feishu_owner',
      contextId: 'cli_0000000000000003', messageId: `om_trigger_${text.replace(/\W/g, '_')}`,
      text, attachments: [], unsupported: [], ...details,
    });
    await emit('Lark first');
    const firstReply = () => feishuDelivered.find(value => value.includes('Fixture reply for') && value.includes('Lark first'));
    await until(() => firstReply(), readTestLog);
    assert.match(firstReply(), /\[渠道说明\].*oc_feishu_owner/);
    assert.match(firstReply(), /cindy_feishu_bot/);
    const feishuSessions = opened.db.prepare("SELECT id, working_dir FROM sessions WHERE source = 'feishu'").all();
    assert.equal(feishuSessions.length, 1);
    assert.equal(feishuSessions[0].working_dir, path.join(ownerRoot, 'im-working-dir', 'cli_0000000000000003'));
    await until(() => !queue.isTurnRunning(feishuSessions[0].id), readTestLog);
    const taskId = feishuSessions[0].id;
    const setPaused = paused => queue.sessionControlCommand(taskId, coordinator => coordinator.setExecutionPaused(taskId, paused));
    await setPaused(true);
    const routesBeforePause = imRoute.length;
    await emit('Lark paused input');
    assert.equal(queue.isTurnRunning(taskId), false);
    assert.equal(imRoute.length, routesBeforePause);
    const pausedReplies = () => feishuDelivered.filter(value => value.includes('Fixture reply for') && value.includes('Lark paused input'));
    assert.equal(pausedReplies().length, 0);
    await setPaused(false);
    await until(() => pausedReplies().length && !queue.isTurnRunning(taskId), readTestLog);
    assert.equal(pausedReplies().length, 1);
    assert.equal(opened.db.prepare("SELECT count(*) AS count FROM messages WHERE session_id = ? AND role = 'user' AND content LIKE ?")
      .get(taskId, '%Lark paused input%').count, 1);
    const deliveredBeforeFailure = feishuDelivered.length;
    sendFailure = 'throw';
    await emit('Lark startup failure');
    const errors = () => opened.db.prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'error'")
      .all(feishuSessions[0].id).map(row => JSON.parse(row.content));
    await until(() => errors().length && feishuDelivered.length > deliveredBeforeFailure, readTestLog);
    const [error] = errors();
    assert.equal(error.reason, 'unknown_startup_failure');
    assert.equal(error.source, 'session.send');
    assert.equal(feishuDelivered.slice(deliveredBeforeFailure).filter(text => text.includes(error.message)).length, 1);
    assert.doesNotMatch(JSON.stringify([error, feishuDelivered.slice(deliveredBeforeFailure)]), /Synthetic pre-dispatch error/);
    await emit('Lark same task recovered');
    await until(() => feishuDelivered.some(text => text.includes('Fixture reply for') && text.includes('Lark same task recovered')), readTestLog);
    assert.equal(errors().length, 1);
    await emit('Lark group turn', {
      senderId: 'g/oc_fixture_lark_group', chatId: 'oc_fixture_lark_group',
      speaker: { id: 'ou_feishu_owner', name: 'Fixture owner', isOwner: true },
    });
    const larkGroupReply = () => feishuDelivered.find(value =>
      value.includes('Fixture reply for') && value.includes('Lark group turn'));
    await until(larkGroupReply, readTestLog);
    assert.match(larkGroupReply(), /Lark history proof/);
    assert.match(larkGroupReply(), /cindy_feishu_bot/);

    await shutdownRuntime();
    const connections = feishuConnected;
    await boot();
    await until(() => feishuConnected > connections, readTestLog);
    assert.equal((await cliFeishu(['list'])).service, 'lark');
    await emit('Lark after restart');
    await until(() => feishuDelivered.some(value => value.includes('Lark after restart')), readTestLog);
    assert.equal((await cliFeishu(['remove'])).appId, null);
    await shutdownRuntime();
    const afterRemoval = feishuConnected;
    await boot();
    await delay(30);
    assert.equal(feishuConnected, afterRemoval);
    assert.equal((await cliFeishu(['list'])).appId, null);
    for (const filename of await fs.readdir(logDir)) {
      if (filename.endsWith('.log')) assert.ok(!(await fs.readFile(path.join(logDir, filename), 'utf8')).includes(secret));
    }
  });

  await runScenario('personal Discord switches receivers and restores only saved credentials', async subtest => {
    const platform = discordPlatform;
    const desktopValues = new Map([
      ['discord-bot-token', platform.token], ['discord-owner-user-id', platform.ownerUserId],
      ['discord-bot-lifecycle-announcement', 'false'],
    ]);
    const desktop = createDiscordIM({
      secrets: { read: key => desktopValues.get(key) ?? null, write(key, value) { desktopValues.set(key, value); return true; },
        remove: key => desktopValues.delete(key), isAvailable: () => true },
      ipc: { handle() {}, broadcast() {}, throwIpcError() { throw new Error('No fixture IPC'); } },
      paths: { feishuMediaDir: '' }, async httpPostForm() { throw new Error('No fixture form POST'); },
    }, { gatewayOptions: { makeRequest: platform.makeRequest } });
    subtest.after(() => desktop.dispose());
    let desktopInputs = 0;
    desktop.onMessage(() => { desktopInputs++; });
    await desktop.init();
    assert.equal(platform.connected, 1);
    platform.push('Desktop before switching');
    await until(() => desktopInputs === 1);
    await desktop.disconnect();
    await until(() => platform.connected === 0);

    let notice = '';
    const discord = (args, token) => runDiscordCommand(profile, args,
      Readable.from(token ? [token + '\n'] : []), { write: line => { notice += line; } });
    assert.equal((await discord(['list'])).configured, false);
    await assert.rejects(runDiscordCommand(profile, ['connect', platform.ownerUserId], { isTTY: true }), /hidden stdin/);
    const invalid = await discord(['connect', platform.ownerUserId], platform.rejectedToken);
    assert.equal(invalid.saveErrorStatus.kind, 'error');
    assert.equal(invalid.configured, false);
    assert.equal(notice, '');
    assert.ok(hasNoCanary(invalid));

    const proxy = await platform.useProxiedGateway(subtest);
    secretsCanary.push(...proxy.canaries);
    const releaseGuild = platform.holdNextGuildCreate();
    const ready = Promise.withResolvers();
    let unsubscribeReady;
    const setConfig = DiscordIM.prototype.setConfig;
    const observeReady = subtest.mock.method(DiscordIM.prototype, 'setConfig', function (payload) {
      unsubscribeReady = this.onStatusChange(status => {
        if (status.kind === 'connected') ready.resolve();
      });
      return setConfig.call(this, payload);
    });
    try {
      const saved = await discord(['connect', platform.ownerUserId], platform.token);
      assert.equal(saved.configured, true);
      assert.equal(saved.status.kind, 'connecting');
      assert.match(notice, /^Enable the same Discord bot on only one computer\..*disable it on the other computer first, then enable it here\.\n$/);
      releaseGuild();
      await ready.promise;
    } finally {
      releaseGuild();
      unsubscribeReady?.();
      observeReady.mock.restore();
    }
    const linked = await discord(['list']);
    assert.equal(linked.status.kind, 'connected');
    assert.equal(linked.appId, platform.appId);
    assert.equal(platform.connected, 1);
    assert.deepEqual({ connects: proxy.connects, directLookups: proxy.directLookups },
      { connects: [proxy.initial], directLookups: [] });
    assert.ok(hasNoCanary({ linked, notice }));
    const files = await fs.readdir(path.join(profile, 'safe-storage'));
    const encryptedToken = files.find(name => name.endsWith('discord-bot-token.enc'));
    assert.ok(encryptedToken);
    assert.ok(hasNoCanary(await fs.readFile(path.join(profile, 'safe-storage', encryptedToken), 'utf8')));

    const discordRemote = telegram.discordRemote();
    const allowedChannel = { guildId: platform.guildId, channelId: platform.allowedChannelId };
    const channelAccess = { channels: [{ ...allowedChannel, allowMembers: true }] };
    await assert.rejects(discordRemote.setChannelAccess('obsolete', channelAccess, () => {}), /Discord connection changed/);
    const updated = await discordRemote.setChannelAccess(linked.connectionId, channelAccess, () => {});
    assert.deepEqual(updated.access, { channels: [allowedChannel] });
    assert.deepEqual(updated.guilds[0].channels.map(channel => [channel.id, channel.name, channel.permissions.view]),
      [[platform.allowedChannelId, 'allowed-', true], [platform.blockedChannelId, 'blocked', true]]);
    assert.ok(hasNoCanary(updated));
    const accessFile = path.join(ownerRoot, 'discord-channel-access.json');
    const snapshot = await fs.readFile(accessFile, 'utf8');
    runtimeCurrent = false;
    try {
      await assert.rejects(discordRemote.setChannelAccess(linked.connectionId, { channels: [] }, () => {}), /Account changed/);
      assert.equal(await fs.readFile(accessFile, 'utf8'), snapshot);
    } finally {
      runtimeCurrent = true;
    }
    const encryptedBeforePause = await fs.readFile(path.join(profile, 'safe-storage', encryptedToken), 'utf8');
    await telegram.pause();
    try {
      await until(() => platform.connected === 0);
      await assert.rejects(discordRemote.setChannelAccess(linked.connectionId, { channels: [] }, () => {}), /IM_NOT_READY/);
      await assert.rejects(discord(['remove']), /Host control request failed \(409\)/);
      assert.equal(await fs.readFile(accessFile, 'utf8'), snapshot);
      assert.equal(await fs.readFile(path.join(profile, 'safe-storage', encryptedToken), 'utf8'), encryptedBeforePause);
    } finally {
      telegram.start();
    }
    await until(() => platform.connected === 1 && discordRemote.readStatus().status.kind === 'connected');
    assert.throws(() => discordRemote.listChannels(linked.connectionId), /Discord connection changed/);

    const beforeResume = platform.opens;
    platform.dropGateway();
    await until(() => platform.resumes === 1 && discordRemote.readStatus().status.kind === 'connected', readTestLog);
    assert.equal(platform.opens, beforeResume);
    assert.ok(hasNoCanary(await discord(['list'])));
    assert.ok(hasNoCanary(discordRemote.readStatus()));
    assert.deepEqual({ connects: proxy.connects, directLookups: proxy.directLookups },
      { connects: [proxy.initial, proxy.initial, proxy.resume], directLookups: [] });

    const request = 'Discord receiver switch proof';
    platform.push('Unconfigured Discord user', { id: '999999999999999999', username: 'Other', discriminator: '0', avatar: null });
    platform.push(request);
    await until(() => platform.terminal.some(text => text.includes(request)), readTestLog);
    const taskRows = await client.drizzle.select().from(sessions).where(eq(sessions.source, 'discord'));
    assert.equal(taskRows.length, 1);
    assert.equal(taskRows[0].workingDir, path.join(ownerRoot, 'im-working-dir', `discord-${platform.appId}`));
    const dmMessages = await client.drizzle.select().from(messages).where(eq(messages.sessionId, taskRows[0].id));
    assert.deepEqual(dmMessages.filter(row => row.role === 'user').map(row => row.content), [request]);
    const delivered = platform.terminal.filter(text => text.includes(request));
    assert.deepEqual([desktopInputs, discordInputs.length, delivered.length], [1, 1, 1]);
    assert.deepEqual(imRoute.slice(0, 2).map(([step]) => step), ['restore', 'apply'], 'an IM message returns the task to its own model before anything else');
    assert.match(discordInputs[0], /cindy_discord/);
    const guildRequest = 'Discord allowed channel proof';
    platform.addHistoryMessage(platform.allowedChannelId, 'Discord history proof', [{
      id: '555555555555555555', filename: 'fixture-history.png', content_type: 'image/png',
      size: 60 * 1024 * 1024, url: 'https://cdn.discordapp.com/attachments/fixture-history.png',
    }]);
    platform.mention(platform.blockedChannelId, 'Discord blocked channel');
    platform.mention(platform.allowedChannelId, guildRequest);
    await until(() => platform.terminal.some(text => text.includes(guildRequest)), readTestLog);
    assert.equal(discordInputs.length, 2);
    assert.match(discordInputs[1], /Discord history proof.*fixture-history\.png/);
    assert.match(discordInputs[1], /cindy_discord/);
    assert.doesNotMatch(discordInputs[1], /cindy_group_history|Discord blocked channel/);
    const guildTasks = await client.drizzle.select().from(sessions).where(eq(sessions.source, 'discord'));
    assert.deepEqual(guildTasks.map(row => row.imUserId).sort(), [
      platform.ownerUserId, `g/${platform.guildId}/${platform.allowedChannelId}`,
    ]);

    await shutdownRuntime();
    await until(() => platform.connected === 0);
    const previousOpens = platform.opens;
    proxy.useDirect();
    await boot();
    await until(() => platform.opens === previousOpens + 1);
    assert.deepEqual({ connects: proxy.connects, directLookups: proxy.directLookups },
      { connects: [proxy.initial, proxy.initial, proxy.resume], directLookups: [proxy.initial.split(':')[0]] });
    assert.equal((await discord(['list'])).configured, true);
    assert.equal((await discord(['remove'])).configured, false);
    await until(() => platform.connected === 0);

    const restoredDesktop = await desktop.setConfig({ token: platform.token, ownerUserId: platform.ownerUserId });
    assert.equal(restoredDesktop.status.kind, 'connected');
    platform.push('Desktop after switching back');
    await until(() => desktopInputs === 2);
    assert.equal(discordInputs.length, 2);
    await desktop.dispose();
    await shutdownRuntime();
    const opensAfterRemove = platform.opens;
    await boot();
    assert.equal((await discord(['list'])).configured, false);
    assert.equal(platform.opens, opensAfterRemove);
    assert.deepEqual(platform.unexpected, []);
    for (const file of (await fs.readdir(logDir)).filter(name => name.endsWith('.log'))) {
      assert.ok(hasNoCanary(await fs.readFile(path.join(logDir, file), 'utf8')), 'Discord errors must not log credentials');
    }
  });

  await runScenario('official Discord only dispatches the current app and user and unlinks the exact binding', async () => {
    let terminal = '';
    const cli = (...args) => runDiscordCommand(profile, ['official', ...args], Readable.from([]),
      { write() {} }, { isTTY: true, write(line) { terminal += line; } });
    const frames = type => discordRelayFrames.filter(frame => frame.type === type);
    const flushDiscordFrames = async () => {
      const pong = nextRelayFrame(discordRelay, 'pong');
      sendDiscord(makePing());
      await pong;
    };
    const closed = () => until(() => discordRelay.clients.size === 0, readTestLog);
    const bind = async () => {
      terminal = '';
      assert.equal(await cli('connect'), null);
      assert.ok(terminal.includes(discordLink) && terminal.includes(`/bind code:${discordCode}`));
      const state = await cli('list');
      assert.equal(state.binding, null);
      assert.equal(state.authorizing, true);
      assert.ok(hasNoCanary(state));
      assert.ok(hasNoCanary(await fs.readFile(path.join(ownerRoot, 'official-hook-settings.json'), 'utf8')));
    };
    const replacement = () => ({
      ...discordAuthorization, replyTo: null, state: 'awaiting_confirmation', connectUrl: null,
      bindCode: null, principalId: discordBound.principalId, actions: ['cancel'],
    });
    const reconnectDuringBind = async () => {
      await bind();
      const beforeReconnect = discordConnections;
      const beforeReconnectStarts = frames('provider.bind.start').length;
      discordRelayMode = 'defer-snapshot';
      officialDiscordSocket.close(1011);
      await closed();
      await until(async () => !(await cli('list')).authoritative, readTestLog);
      assert.equal((await cli('list')).enabled, true, 'keep trying to read the binding after disconnect');
      await until(async () => discordConnections === beforeReconnect + 1 &&
        (await cli('list')).status === 'connected', readTestLog);
      assert.equal((await cli('list')).authoritative, false);
      assert.equal(frames('provider.bind.start').length, beforeReconnectStarts, 'never replay the binding request');
      discordRelayMode = 'ready';
    };
    const dispatch = async (id, appId = discordAppId, userId = discordBound.principalId) => {
      sendDiscord(makeTaskDispatch({
        requestId: id, externalKey: `discord:dm:${appId}:${userId}:g1`,
        workspace: 'chat', prompt: id, source: { im: 'discord', userText: id },
        options: { agentKind: 'claude-code', model: 'claude-opus-4-8', permissionMode: 'ask' },
      }));
      const ack = () => frames('task.ack').find(frame => frame.payload.requestId === id);
      await until(ack, readTestLog);
      return ack().payload;
    };
    assert.equal((await cli('list')).status, 'disabled');
    await assert.rejects(runDiscordCommand(profile, ['official', 'connect'], Readable.from([]),
      { write() {} }, { isTTY: false }), /interactive terminal/);
    const browser = await fetch(addr + '/control/discord', {
      method: 'POST', headers: { ...auth, 'x-cindy-host-instance': 'telegram-fixture', origin: 'http://127.0.0.1' },
      body: JSON.stringify({ action: 'official-connect' }),
    });
    assert.equal(browser.status, 403);
    assert.equal(discordConnections, 0);

    discordRelayMode = 'defer-snapshot';
    const hello = nextRelayFrame(discordRelay, 'hello');
    await Promise.all([bind(), (async () => {
      await hello;
      await flushDiscordFrames();
      const waiting = await cli('list');
      assert.equal(waiting.status, 'connected');
      assert.equal(waiting.authoritative, false);
      assert.equal(frames('provider.bind.start').length, 0);
      assert.deepEqual(await cli('cancel'), { cancelled: false });
      discordRelayMode = 'ready';
      sendDiscord(makeProviderBindState(discordUnbound));
    })()]);
    assert.equal(frames('provider.bind.start').length, 1);
    const firstAttempt = discordAuthorization;
    await assert.rejects(cli('connect'));
    assert.deepEqual(await cli('cancel'), { cancelled: true });
    await closed();
    assert.deepEqual(frames('provider.bind.cancel').map(frame => frame.payload.attemptId), [firstAttempt.attemptId]);

    await bind();
    sendDiscord(makeProviderBindUpdate(replacement()));
    await closed();
    assert.equal(frames('provider.bind.cancel').length, 2);
    assert.equal((await cli('list')).status, 'disabled');
    assert.equal(frames('provider.bind.revoke').length, 0);

    await reconnectDuringBind();
    sendDiscord(makeProviderBindState(discordUnbound));
    await closed();
    assert.equal((await cli('list')).status, 'disabled');

    await reconnectDuringBind();
    sendDiscord(makeProviderBindUpdate(firstAttempt));
    sendDiscord(makeProviderBindUpdate({ ...replacement(), attemptId: 'unrelated-attempt' }));
    await flushDiscordFrames();
    assert.deepEqual(await cli('cancel'), { cancelled: false });
    sendDiscord(makeProviderBindUpdate(discordBound));
    assert.equal((await dispatch('discord-unverified-replacement')).result, 'rejected');
    assert.equal(frames('provider.bind.cancel').length, 2);
    sendDiscord(makeProviderBindUpdate(replacement()));
    sendDiscord(makeProviderBindState(discordUnbound));
    await closed();
    assert.deepEqual(frames('provider.bind.cancel').slice(2).map(frame => frame.payload.attemptId),
      [discordAuthorization.attemptId], 'cancel only this authorization after reconnect');
    assert.equal(frames('provider.bind.revoke').length, 0);

    await bind();
    officialDiscordBinding = discordBound;
    sendDiscord(makeProviderBindUpdate(discordBound));
    await until(async () => (await cli('list')).binding?.bindingId === discordBound.bindingId, readTestLog);
    assert.equal((await dispatch('discord-crossed-app', discordPlatform.appId)).result, 'rejected');
    assert.equal((await dispatch('discord-crossed-user', discordAppId, '999999999999999999')).result, 'rejected');
    const requestId = 'discord-official-first-turn';
    const ack = await dispatch(requestId);
    const result = () => frames('turn.end').find(frame => frame.payload.requestId === requestId);
    await until(result, readTestLog);
    assert.equal(result().payload.status, 'ok');
    assert.ok(result().payload.finalText.includes(requestId));
    const tasks = await client.drizzle.select().from(sessions).where(eq(sessions.source, 'discord-hook'));
    assert.deepEqual(tasks.map(row => row.id), [ack.sessionId]);

    const beforeRestart = discordConnections;
    discordRelayMode = 'defer-snapshot';
    await shutdownRuntime();
    await boot();
    await until(() => discordConnections === beforeRestart + 1 &&
      frames('hello').length === discordConnections, readTestLog);
    assert.equal((await cli('list')).authoritative, false);
    assert.equal((await dispatch('discord-stale-cache')).result, 'rejected');
    await assert.rejects(cli('remove', discordBound.bindingId));
    sendDiscord(makeProviderBindState(officialDiscordBinding));
    await flushDiscordFrames();
    assert.equal((await cli('list')).binding?.bindingId, discordBound.bindingId);
    assert.deepEqual(await cli('cancel'), { cancelled: false });
    const resumedId = 'discord-existing-binding-after-reconnect';
    const resumedTurn = nextRelayFrame(discordRelay, 'turn.end', payload => payload.requestId === resumedId);
    assert.notEqual((await dispatch(resumedId)).result, 'rejected');
    assert.equal((await resumedTurn).payload.status, 'ok');
    await assert.rejects(cli('remove', 'another-device-binding'));
    assert.equal(frames('provider.bind.revoke').length, 0);
    assert.equal((await cli('remove', discordBound.bindingId)).binding, null);
    await closed();
    assert.equal(frames('provider.bind.revoke').length, 1);
    const afterUnlink = discordConnections;
    await shutdownRuntime();
    await boot();
    assert.equal((await cli('list')).status, 'disabled');
    assert.equal(discordConnections, afterUnlink);

    discordRelayMode = 'ready';
    await reconnectDuringBind();
    officialDiscordBinding = discordBound;
    sendDiscord(makeProviderBindState(discordBound));
    await until(async () => (await cli('list')).binding?.bindingId === discordBound.bindingId, readTestLog);
    assert.equal((await cli('list')).authoritative, true);
    await cli('remove', discordBound.bindingId);
    await closed();

    for (const [mode, rejection] of [
      ['reject-hello', { stage: 'hello', code: 4001 }],
      ['unsupported', { stage: 'negotiation', code: 'DISCORD_CAPABILITY_UNAVAILABLE' }],
      ['reject-bind', { stage: 'binding', code: 'DISCORD_DEVICE_IDENTITY_REJECTED' }],
    ]) {
      discordRelayMode = mode;
      const starts = frames('provider.bind.start').length;
      await assert.rejects(cli('connect'));
      await closed();
      const status = await cli('list');
      assert.deepEqual(status.rejection, rejection);
      assert.ok(hasNoCanary(status));
      assert.equal(frames('provider.bind.start').length, starts + (mode === 'reject-bind' ? 1 : 0));
    }
    for (const file of (await fs.readdir(logDir)).filter(name => name.endsWith('.log'))) {
      assert.ok(hasNoCanary(await fs.readFile(path.join(logDir, file), 'utf8')), 'Discord authorization must not reach logs');
    }
  });

  await runScenario('official Feishu authorizes the chosen application and preserves the other binding on unlink', async subtest => {
    let terminal = '';
    const cli = (...args) => runFeishuCommand(profile, ['official', ...args], Readable.from([]), {
      isTTY: true, write(line) { terminal += line; },
    });
    const count = type => feishuFrames.filter(frame => frame.type === type).length;
    const confirm = async binding => {
      feishuBindings.set(binding.bindingId, binding);
      sendFeishu(makeProviderBindUpdate({ ...binding, completedAttemptId: pendingFeishu.attemptId }));
      await flushFeishuFrames();
      assert.ok((await cli('list')).bindings.some(row => row.bindingId === binding.bindingId));
    };
    const exchange = async (message, type, key, id) => {
      const received = nextFeishuFrame(type, payload => payload[key] === id);
      sendFeishu(message);
      return (await received).payload;
    };
    const dispatch = (binding, requestId) => makeTaskDispatch({
      requestId, externalKey: `feishu:dm:${binding.scopeId}:${binding.principalId}:g1`,
      workspace: 'chat', prompt: requestId, source: { im: 'feishu', userText: requestId },
      options: { agentKind: 'claude-code', model: 'claude-opus-4-8', permissionMode: 'ask' },
    });
    const sendTurn = async (binding, id) => {
      const final = await exchange(dispatch(binding, id), 'turn.end', 'requestId', id);
      assert.equal(final.status, 'ok');
      assert.ok(final.finalText.includes(id));
      return feishuFrames.find(frame => frame.type === 'task.ack' && frame.payload.requestId === id).payload.sessionId;
    };

    assert.equal((await cli('list')).status, 'disabled');
    await assert.rejects(runFeishuCommand(profile, ['official', 'connect', orgApp.appId], Readable.from([]),
      { isTTY: false }), /interactive terminal/);
    const remote = await fetch(addr + '/control/feishu', {
      method: 'POST', headers: { ...auth, 'x-cindy-host-instance': 'telegram-fixture', origin: 'http://127.0.0.1' },
      body: JSON.stringify({ action: 'official-connect', appId: orgApp.appId }),
    });
    assert.equal(remote.status, 403);
    assert.equal(feishuConnections, 0);
    assert.equal(await cli('connect', orgApp.appId), null);
    assert.equal(terminal, feishuLink(orgApp) + '\n');
    assert.equal(count('provider.bind.start'), 1, 'enable must not implicitly start a second application');
    assert.equal(feishuFrames.find(frame => frame.type === 'provider.bind.start').payload.scopeId, orgApp.appId);
    assert.ok(hasNoCanary(await cli('list')), 'status must not expose the binding link');
    const settings = path.join(ownerRoot, 'official-hook-settings.json');
    assert.ok(hasNoCanary(await fs.readFile(settings, 'utf8')), 'a pending authorization must not reach disk');
    await confirm(orgBinding);

    terminal = '';
    assert.equal(await cli('connect', storeApp.appId), null);
    assert.equal(terminal, feishuLink(storeApp) + '\n');
    const autoCancel = nextFeishuFrame('provider.bind.cancel');
    sendFeishu(makeProviderBindUpdate({
      ...pendingFeishu, replyTo: null, state: 'awaiting_confirmation', bindCode: null, connectUrl: null,
      principalId: storeBinding.principalId, actions: ['cancel'],
    }));
    await autoCancel;
    assert.equal(count('provider.bind.cancel'), 1);
    assert.deepEqual((await cli('list')).bindings.map(row => row.bindingId), [orgBinding.bindingId]);
    assert.equal(count('provider.bind.revoke'), 0);
    await sendTurn(orgBinding, 'feishu-org-before-cancel');
    for (const reconnect of [false, true]) {
      const oldAttempt = pendingFeishu;
      await cli('connect', storeApp.appId);
      const currentAttempt = pendingFeishu.attemptId;
      const starts = count('provider.bind.start');
      const cancels = count('provider.bind.cancel');
      const revokes = count('provider.bind.revoke');
      if (reconnect) {
        deferFeishuSnapshot = true;
        const hello = nextFeishuFrame('hello');
        feishuSocket.close(1011);
        await hello;
        await flushFeishuFrames();
        const beforeSnapshot = await cli('list');
        assert.equal(beforeSnapshot.status, 'connected');
        assert.equal(beforeSnapshot.authoritative, false);
        assert.deepEqual(await cli('cancel'), { cancelled: false }, 'wait for the new application snapshot');
        deferFeishuSnapshot = false;
        sendFeishuSnapshot();
        await flushFeishuFrames();
      }
      assert.equal((await cli('list')).authoritative, true);
      sendFeishu(makeProviderBindUpdate({
        ...unboundFeishu, replyTo: null, state: 'expired', attemptId: oldAttempt.attemptId,
        reason: 'authorization-expired', actions: ['retry'],
      }));
      await sendTurn(orgBinding, reconnect ? 'feishu-org-reconnected' : 'feishu-org-connected');
      assert.deepEqual(await cli('cancel'), { cancelled: true });
      assert.deepEqual(await cli('cancel'), { cancelled: false });
      await flushFeishuFrames();
      assert.deepEqual(feishuFrames.filter(frame => frame.type === 'provider.bind.cancel').slice(cancels)
        .map(frame => frame.payload.attemptId), [currentAttempt]);
      assert.equal(count('provider.bind.start'), starts);
      assert.equal(count('provider.bind.revoke'), revokes);
      assert.deepEqual((await cli('list')).bindings.map(row => row.bindingId), [orgBinding.bindingId]);
      await sendTurn(orgBinding, reconnect ? 'feishu-org-after-reconnect-cancel' : 'feishu-org-after-connected-cancel');
    }

    await cli('connect', storeApp.appId);
    const ownerBoundaryCancels = count('provider.bind.cancel');
    runtimeCurrent = false;
    try {
      await assert.rejects(cli('cancel'));
      await shutdownRuntime();
    } finally {
      runtimeCurrent = true;
    }
    const hello = nextFeishuFrame('hello');
    await boot();
    await hello;
    await flushFeishuFrames();
    assert.equal((await cli('list')).authoritative, true);
    assert.deepEqual(await cli('cancel'), { cancelled: false });
    assert.equal(count('provider.bind.cancel'), ownerBoundaryCancels);

    await cli('connect', storeApp.appId);
    await confirm(storeBinding);
    const endedCancels = count('provider.bind.cancel');
    assert.deepEqual(await cli('cancel'), { cancelled: false });
    assert.equal(count('provider.bind.cancel'), endedCancels);
    const status = await cli('list');
    assert.equal(status.authoritative, true);
    assert.equal(status.coverage, 'applications');
    assert.deepEqual(status.applications, [storeApp, orgApp].map(({ appId, brand, appType }) => ({ appId, brand, appType })));
    assert.equal(count('provider.bind.select'), 0);

    await assert.rejects(cli('select', 'binding-on-other-computer'));
    assert.equal(count('provider.bind.select'), 0);
    selectReply = 'deny';
    await assert.rejects(cli('select', orgBinding.bindingId));
    assert.equal(count('provider.bind.select'), 1);
    assert.ok((await cli('list')).bindings.every(row => !row.workingDevice.isCurrent));
    selectReply = 'confirm';
    const selected = await cli('select', orgBinding.bindingId);
    assert.equal(count('provider.bind.select'), 2);
    assert.deepEqual(selected.bindings.filter(row => row.workingDevice.isCurrent).map(row => row.bindingId), [orgBinding.bindingId]);

    const crossed = { ...orgBinding, principalId: storeBinding.principalId };
    const denied = await exchange(dispatch(crossed, 'feishu-crossed-task'), 'task.ack', 'requestId', 'feishu-crossed-task');
    assert.equal(denied.result, 'rejected');
    const query = (row, queryId) => makeQueryRequest({
      queryId, kind: 'workspaces', recipient: { scopeId: row.scopeId, principalId: row.principalId },
    });
    assert.equal((await exchange(query(crossed, 'crossed-query'), 'query.response', 'queryId', 'crossed-query')).ok, false);
    assert.equal((await exchange(query(storeBinding, 'own-query'), 'query.response', 'queryId', 'own-query')).ok, true);
    await subtest.test('an official-only Feishu Host sends interactive_card through the active hook', async t => {
      assert.equal((await telegram.feishuControl({ action: 'list' })).appId, null);
      let stage = 'starting the card turn';
      t.after(() => { if (!t.passed) t.diagnostic('Last Feishu step: ' + stage); });
      const started = Promise.withResolvers();
      takeModelTurn = started.resolve;
      t.after(() => { takeModelTurn = undefined; });
      const requestId = 'official-card-turn';
      sendFeishu(dispatch(orgBinding, requestId));
      const { session, maker } = await started.promise;
      t.after(() => session.emit({ type: 'done', data: {} }));
      const current = () => getCurrentDbClientSnapshot() === dbScope;
      const confirmations = createHostConfirmations({ current });
      let blocked = '';
      const tools = createHostToolService({ profileDir: profile, ownerId, current, confirmations,
        owner: getActiveDataOwnerPushStamp, getGhost: () => null, t: key => key, getSession: maker.getSession,
        hasFeishuConnection: telegram.hasFeishuConnection,
        imChannels: {
          holdGeneration: () => queue.profileHoldGeneration(), getInputState: id => queue.taskActionInput(id),
          isActiveInputAccountScoped: id => queue.isActiveInputAccountScoped(id),
          isSharedGuestTurnActive: () => blocked === 'guest turn', isSessionSharedTaskActive: () => blocked === 'shared task',
        },
      });
      t.after(() => { tools.close(); confirmations.close(); });
      const context = { sessionId: session.id, sessionInstanceId: session.instanceId, agentKind: session.agentKind,
        workingDir: session.workDir, vendorOptions: session.options.vendorOptions };
      const provider = tools.providers.find(p => p.name === 'cindy_feishu_bot');
      assert.equal(provider?.isEnabled(context), true);
      const { instance } = provider.toClaudeSdkConfig(context);
      const mcp = new Client({ name: 'hook-fixture', version: '1' });
      const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
      t.after(async () => { await mcp.close(); await instance.close(); });
      await Promise.all([mcp.connect(clientWire), instance.connect(serverWire)]);
      stage = 'creating the card';
      const createCard = () => mcp.callTool({ name: 'interactive_card', arguments: {
        op: 'create', operationId: 'create-card', card: { forms: [{ name: 'details', fields: [{ name: 'name', label: 'Name', type: 'input', required: true }] }],
          actions: [{ name: 'save', form: 'details', mode: 'once', label: 'Save' }] },
      } });
      const cardFrame = () => feishuFrames.find(f => f.type === 'feishu.card.request' && f.payload.requestId === requestId);
      for (blocked of ['guest turn', 'shared task']) {
        assert.equal(JSON.parse((await createCard()).content[0].text).errorCode, 'CARD_SCOPE_UNAVAILABLE', blocked);
        assert.equal(cardFrame(), undefined);
      }
      blocked = '';
      const result = await createCard();
      const frame = cardFrame();
      assert.ok(frame, JSON.stringify(result.content));
      assert.deepEqual(JSON.parse(result.content[0].text), { ok: true, data: { cardId: frame.payload.cardId, revision: 1 } });
      stage = 'finishing the card turn';
      const ended = nextFeishuFrame('turn.end', p => p.requestId === requestId);
      session.emit({ type: 'done', data: {} });
      await ended;
      await until(() => !queue.isTurnRunning(session.id), readTestLog);
      stage = 'starting the busy turn';
      const busy = Promise.withResolvers();
      takeModelTurn = busy.resolve;
      sendFeishu(dispatch(orgBinding, 'busy-before-submit'));
      const { session: busySession } = await busy.promise;
      assert.equal(busySession.id, session.id);
      const submit = makeFeishuCardSubmission({ requestId, cardId: frame.payload.cardId, revision: 1,
        submissionId: 'submit-once', action: 'save', fields: { name: 'sample' }, scopeId: orgBinding.scopeId,
        bindingId: orgBinding.bindingId, actorOpenId: orgBinding.principalId });
      const received = nextFeishuFrame('feishu.card.receipt', p => p.submissionId === 'submit-once');
      stage = 'accepting the submission while the task is busy';
      sendFeishu(submit);
      assert.equal((await received).payload.status, 'accepted');
      const outbound = () => feishuFrames.filter(f => f.type === 'tool.request' && f.payload.tool === 'im.send_message');
      assert.equal(outbound().length, 0);
      stage = 'dispatching the queued answer';
      let answerSession;
      takeModelTurn = turn => { answerSession = turn.session; };
      busySession.emit({ type: 'text', data: { text: 'unrelated busy answer', isFinal: true } });
      busySession.emit({ type: 'done', data: {} });
      assert.equal((await exchange(submit, 'feishu.card.receipt', 'submissionId', 'submit-once')).status, 'accepted');
      await until(() => !!answerSession, readTestLog);
      assert.equal(answerSession.id, session.id);
      answerSession.emit({ type: 'text', data: { text: 'submitted answer', isFinal: true } });
      answerSession.emit({ type: 'done', data: {} });
      stage = 'sending the final reply';
      await until(() => outbound().length > 0, readTestLog);
      assert.deepEqual(outbound().map(f => [f.payload.args.bindingId, f.payload.args.chatId, f.payload.args.text]),
        [[orgBinding.bindingId, orgBinding.principalId, 'submitted answer']]);
    });
    const orgTask = await sendTurn(orgBinding, 'feishu-org-first');
    const storeTask = await sendTurn(storeBinding, 'lark-store-first');
    assert.notEqual(orgTask, storeTask);
    const [row] = await client.drizzle.select().from(sessions).where(eq(sessions.id, storeTask));
    assert.equal(row.source, 'feishu');

    const hellos = count('hello');
    deferFeishuSnapshot = true;
    await shutdownRuntime();
    await boot();
    await until(() => count('hello') > hellos, readTestLog);
    assert.equal((await cli('list')).authoritative, false);
    assert.equal((await exchange(dispatch(storeBinding, 'stale-cache'), 'task.ack', 'requestId', 'stale-cache')).result, 'rejected');
    await assert.rejects(cli('select', orgBinding.bindingId));
    sendFeishuSnapshot();
    await until(async () => (await cli('list')).bindings.length === 2, readTestLog);
    assert.equal(count('provider.bind.select'), 2);
    deferFeishuSnapshot = false;

    selectReply = 'disconnect';
    const reconnect = once(feishuRelay, 'connection');
    await assert.rejects(cli('select', storeBinding.bindingId));
    await reconnect;
    await until(async () => (await cli('list')).bindings.length === 2, readTestLog);
    assert.equal(count('provider.bind.select'), 3, 'uncertain selection must not be retransmitted');
    selectReply = 'confirm';

    await subtest.test('brief welcomes with binding snapshots increase the Host retry delay', async t => {
      assert.equal((await exchange(query(storeBinding, 'before-flapping'), 'query.response', 'queryId', 'before-flapping')).ok, true);
      const retries = [];
      const realSetTimeout = globalThis.setTimeout;
      t.mock.method(Math, 'random', () => 0);
      t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
        if ([700, 1400, 2800].includes(ms)) {
          retries.push(ms);
          return realSetTimeout(callback, 1, ...args);
        }
        return realSetTimeout(callback, ms, ...args);
      });
      const before = feishuConnections;
      flapFeishuConnections = 2;
      feishuSocket.close(1011);
      await until(async () => feishuConnections === before + 3 && (await cli('list')).bindings.length === 2, readTestLog);
      assert.deepEqual(retries, [700, 1400, 2800]);
    });

    attemptReply = 'denied';
    await assert.rejects(cli('connect', storeApp.appId));
    assert.deepEqual((await cli('list')).rejection, { stage: 'binding', code: 'FEISHU_BINDING_REJECTED' });
    attemptReply = 'pending';
    await cli('remove', orgBinding.bindingId);
    assert.equal(count('provider.bind.revoke'), 1);
    assert.deepEqual((await cli('list')).bindings.map(row => row.bindingId), [storeBinding.bindingId]);
    assert.equal((await exchange(dispatch(orgBinding, 'revoked-app'), 'task.ack', 'requestId', 'revoked-app')).result, 'rejected');
    assert.ok(await sendTurn(storeBinding, 'lark-store-after-unlink'));
    await cli('remove', storeBinding.bindingId);
    await until(() => feishuRelay.clients.size === 0, readTestLog);
    assert.equal((await cli('list')).status, 'disabled');
  });

  await runScenario('official Feishu honors legacy scope and stops after unused attempts or rejected admission', async subtest => {
    const cli = (...args) => runFeishuCommand(profile, ['official', ...args], Readable.from([]), {
      isTTY: true, write() {},
    });
    const before = feishuConnections;
    feishuMode = 'single';
    deferFeishuSnapshot = false;
    await shutdownRuntime();
    await boot();
    assert.equal((await cli('list')).status, 'disabled');
    assert.equal(feishuConnections, before);
    await assert.rejects(cli('connect', orgApp.appId));
    await until(() => feishuRelay.clients.size === 0, readTestLog);
    await cli('connect', storeApp.appId);
    assert.equal(feishuFrames.findLast(frame => frame.type === 'provider.bind.start').payload.scopeId, undefined);
    assert.equal((await cli('list')).coverage, 'single-binding');
    const cancels = () => feishuFrames.filter(frame => frame.type === 'provider.bind.cancel').length;
    const cancelled = cancels();
    const connects = feishuConnections;
    const attempt = pendingFeishu.attemptId;
    const hello = nextFeishuFrame('hello');
    feishuSocket.close(1011);
    await hello;
    await flushFeishuFrames();
    assert.equal(feishuConnections, connects + 1);
    assert.equal((await cli('list')).authoritative, true);
    await Promise.all([
      once(feishuSocket, 'close', { signal: subtest.signal }),
      cli('cancel').then(result => assert.deepEqual(result, { cancelled: true })),
    ]);
    assert.equal(cancels(), cancelled + 1);
    assert.equal(feishuFrames.findLast(frame => frame.type === 'provider.bind.cancel')?.payload.attemptId, attempt);
    await cli('connect', storeApp.appId);
    sendFeishu(makeProviderBindUpdate({
      ...pendingFeishu, replyTo: null, state: 'expired', connectUrl: null, bindCode: null, expiresAt: null,
      reason: 'authorization-expired', actions: ['retry'],
    }));
    await until(() => feishuRelay.clients.size === 0, readTestLog);
    assert.equal((await cli('list')).status, 'disabled');
    assert.deepEqual(await cli('cancel'), { cancelled: false });
    assert.equal(cancels(), cancelled + 1);

    for (const [mode, coverage] of [['single', 'single-binding'], ['store', 'current-app']]) {
      feishuMode = mode;
      await cli('connect', storeApp.appId);
      const legacyBinding = { ...storeBinding, actions: ['revoke'] };
      feishuBindings.set(legacyBinding.bindingId, legacyBinding);
      sendFeishu(makeProviderBindUpdate({ ...legacyBinding, completedAttemptId: pendingFeishu.attemptId }));
      await until(async () => (await cli('list')).bindings.length === 1, readTestLog);
      const status = await cli('list');
      assert.equal(status.coverage, coverage);
      assert.equal(status.applications, undefined);
      assert.equal(status.bindings[0].canSelect, false);
      const selections = feishuFrames.filter(frame => frame.type === 'provider.bind.select').length;
      await assert.rejects(cli('select', legacyBinding.bindingId));
      assert.equal(feishuFrames.filter(frame => frame.type === 'provider.bind.select').length, selections);
      await cli('remove', legacyBinding.bindingId);
      await until(() => feishuRelay.clients.size === 0, readTestLog);
    }

    const starts = () => feishuFrames.filter(frame => frame.type === 'provider.bind.start').length;
    const started = starts();
    for (const [mode, rejection] of [
      ['unsupported', { stage: 'negotiation', code: 'FEISHU_CAPABILITY_UNAVAILABLE' }],
      ['refused', { stage: 'hello', code: 4001 }],
    ]) {
      feishuMode = mode;
      await assert.rejects(cli('connect', storeApp.appId));
      assert.deepEqual((await cli('list')).rejection, rejection);
      await until(() => feishuRelay.clients.size === 0, readTestLog);
      assert.equal(starts(), started);
    }
    for (const file of (await fs.readdir(logDir)).filter(name => name.endsWith('.log'))) {
      assert.ok(hasNoCanary(await fs.readFile(path.join(logDir, file), 'utf8')), 'authorization material must stay out of logs');
    }
    assert.ok(hasNoCanary(await fs.readFile(path.join(ownerRoot, 'official-hook-settings.json'), 'utf8')));
  });
});
