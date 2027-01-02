import '../boot-settings.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { createFeishuIM } from '@cindy/im';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import {
  HOOK_FEATURE_FEISHU_MULTI_APP,
  HOOK_FEATURE_FEISHU_STORE_MULTI_BIND,
  HOOK_FEATURE_LIFECYCLE_ANNOUNCEMENT,
  HOOK_FEATURE_MULTI_TEAM,
  HOOK_FEATURE_PROVIDER_BEHAVIOR,
  HOOK_FEATURE_PROVIDER_BIND,
  HOOK_FEATURE_PROVIDER_FEISHU,
  HOOK_FEATURE_PROVIDER_PREFS,
  HOOK_FEATURE_PROVIDER_TELEGRAM,
  HOOK_FEATURE_SESSION_NEW,
  HOOK_FEATURE_SESSION_PICKER,
  HOOK_FEATURE_SLACK_COMMUNICATIONS,
  HOOK_FEATURE_SLACK_TOOLS,
  makeBindState,
  makeProviderBehaviorState,
  makeProviderBindState,
  makeToolResponse,
  makeWelcome,
  parseHookMessage,
  serializeHookMessage,
} from '@cindy/slack-hook-protocol';
import {
  dataOwnerStorageKey,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import { registerUnsupportedClientHookControl, routePersonalImCall } from '../../../desktop/src/main/im/clientImControl.ts';
import { createFeishuRegistrationPushDelivery } from '../../../desktop/src/main/im/feishuRegistrationPushDelivery.ts';
import {
  assertTrustedOfficialActionSender,
  openHostOfficialProviderAction,
} from '../../../desktop/src/main/im/hostOfficialActionOpen.ts';
import { setHostClientMode } from '../../../desktop/src/main/host-client-mode.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { HOOK_CONTROL_INVOKE } from '../../../desktop/src/shared/hookControlIpc.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.ts';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createHostTelegramRuntime } from '../telegram-runtime.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createDiscordPlatformFixture } from '../test-support/discord-platform.mjs';
import { createHostAssemblyContext } from './context.ts';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.ts';
import { hostAssemblySources } from './wiring/index.ts';
import { createSessionControlAdmission } from './wiring/services.ts';

const FAMILY = 'wave4-im-window-registration';
const ENTRIES = HOST_IPC_FAMILIES[FAMILY]!;
const TEAM_ID = 'T1';
const TG_BINDING_ID = 'tg-binding-1';
const FEISHU_APP_ID = 'cli_a1b2c3d4e5f67890';
const FEISHU_BOT_URL = `https://applink.feishu.cn/client/bot/open?appId=${FEISHU_APP_ID}`;
const TG_BOT_URL = 'https://t.me/cindy_fixture_bot';
const TG_ADD_TO_GROUP_URL = 'https://t.me/cindy_fixture_bot?startgroup=true';

async function until(check: () => boolean, describe: string | (() => string) = 'condition') {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) {
      const detail = typeof describe === 'function' ? describe() : describe;
      throw new Error(`Timed out waiting for ${detail}`);
    }
    // real-wait: Loopback WebSocket and SSE delivery settle asynchronously without a shared callback.
    await delay(10);
  }
}

interface FeishuSimController {
  runCounter: number;
  activeRuns: Map<number, { service: string; emitStatus: (payload: unknown) => void }>;
  emitStatus: (runId: number, payload: unknown) => void;
  cancels: Array<number | undefined>;
  afterBegin?: () => void;
}

async function createProductionFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'im-window-reg-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prevAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (prevAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prevAppData;
  });

  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const retired = path.join(root, 'retired');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(retired, { recursive: true });

  let held = false;
  let holdGen = 0;
  let nextHoldRead: (() => void) | null = null;
  let confirmationsActive = true;
  const holdListeners = new Set<() => void>();
  const ownerStopListeners = new Set<() => void>();

  const gate = await admitHostProfile(profile, root, {
    target: profile,
    importSource: retired,
    assertCurrent() {},
    async verifyRetirement(targetProfile) {
      return {
        profile: targetProfile,
        inventory: 'complete',
        writerPids: [],
        telegram: 'unused',
        discord: 'unused',
        feishu: 'unused',
      };
    },
  }, () => held);
  assert.ok(gate.admission);
  t.after(gate.release);

  configureAppDataDir(root);
  const login = (ownerId: string) => configureHostOwner({ userDataDir: profile, ownerId });
  login('fixture-owner');
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId: 'fixture-owner',
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'fixture-owner');
  t.after(() => {
    clearCurrentDbClient(client);
    opened.db.close();
  });
  opened.db.prepare("INSERT INTO bot_profiles(id,display_name,created_at,updated_at) VALUES ('x-bot-1','X Companion',1,1)").run();
  opened.db.prepare("INSERT INTO bot_profiles(id,display_name,created_at,updated_at) VALUES ('x-bot-2','X Companion Two',1,1)").run();

  const credentials = await createPreparedLinuxCredentialStore({
    userDataDir: profile,
    keyPromise: Promise.resolve(randomBytes(16)),
  });
  const lease = gate.admission;
  const events = createEventHub();
  const pushes: Array<Record<string, unknown>> = [];
  t.after(events.subscribe((event: Record<string, unknown>) => pushes.push(event)));

  const owner = getActiveDataOwnerPushStamp();
  const originalDb = getCurrentDbClientSnapshot()!;
  const isCurrent = () =>
    getActiveDataOwnerPushStamp().ownerGeneration === owner.ownerGeneration
    && getCurrentDbClientSnapshot() === originalDb
    && getActiveDataOwnerPushStamp().dataOwnerId === owner.dataOwnerId;

  const session = createSessionControlAdmission(lease, getActiveDataOwnerPushStamp, onAppSessionInvalidated)!;
  t.after(session.dispose);

  const assertWritable = () => lease.assertCurrent();
  const profileHoldGeneration = () => {
    const hook = nextHoldRead;
    nextHoldRead = null;
    hook?.();
    return holdGen;
  };
  const taskWriteAdmission = {
    assertWritable,
    profileHoldGeneration,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
  };

  let tgEmoji: 'off' | 'minimal' | 'expressive' = 'minimal';
  let tgQuoteDm: 'off' | 'first' = 'first';
  let tgQuoteGroup: 'off' | 'first' | 'all' = 'first';
  let tgGroupActivation: Record<string, 'always'> = {};
  const frames: string[] = [];

  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    for (const socket of relay.clients) socket.terminate();
    await new Promise<void>(resolve => relay.close(() => resolve()));
  });
  await once(relay, 'listening');
  const relayAddr = relay.address();
  assert.ok(relayAddr && typeof relayAddr === 'object');
  const wsBase = `ws://127.0.0.1:${relayAddr.port}`;

  relay.on('connection', (socket, req) => {
    socket.on('message', data => {
      const parsed = parseHookMessage(data.toString());
      assert.ok(parsed.ok);
      const msg = parsed.message;
      frames.push(msg.type);
      if (msg.type === 'hello') {
        if (req.url === '/slack') {
          socket.send(serializeHookMessage(makeWelcome({
            serverName: 'fixture-slack',
            features: [
              HOOK_FEATURE_MULTI_TEAM,
              HOOK_FEATURE_LIFECYCLE_ANNOUNCEMENT,
              HOOK_FEATURE_SLACK_TOOLS,
              HOOK_FEATURE_SLACK_COMMUNICATIONS,
            ],
          })));
          socket.send(serializeHookMessage(makeBindState({
            bindings: [{
              teamId: TEAM_ID,
              teamName: 'Fixture Team',
              slackUserId: 'U1',
              slackUserName: 'fixture-user',
            }],
            communications: [{
              teamId: TEAM_ID,
              teamName: 'Fixture Team',
              slackUserId: 'U1',
              slackUserName: 'fixture-user',
              enabled: false,
            }],
          })));
          return;
        }
        if (req.url === '/feishu') {
          socket.send(serializeHookMessage(makeWelcome({
            serverName: 'fixture-feishu',
            features: [
              HOOK_FEATURE_PROVIDER_BIND,
              HOOK_FEATURE_PROVIDER_PREFS,
              HOOK_FEATURE_PROVIDER_FEISHU,
              HOOK_FEATURE_FEISHU_MULTI_APP,
              HOOK_FEATURE_FEISHU_STORE_MULTI_BIND,
            ],
          })));
          const feishuBinding = {
            provider: 'feishu' as const,
            replyTo: null,
            state: 'confirmed' as const,
            attemptId: null,
            bindingId: 'feishu-binding-1',
            principalId: 'ou_fixture_1',
            principalName: 'Fixture Feishu User',
            scopeId: FEISHU_APP_ID,
            scopeName: 'Cindy Fixture',
            connectUrl: null,
            expiresAt: null,
            reason: null,
            remediationUrl: FEISHU_BOT_URL,
            actions: ['open_provider', 'revoke'],
          };
          socket.send(serializeHookMessage(makeProviderBindState({
            ...feishuBinding,
            applications: [{
              app: {
                appId: FEISHU_APP_ID,
                brand: 'feishu',
                appType: 'store',
                botName: 'Cindy Fixture',
                organization: 'Fixture Org',
              },
              bindings: [feishuBinding],
            }],
            bindings: [feishuBinding],
          })));
          return;
        }
        socket.send(serializeHookMessage(makeWelcome({
          serverName: 'fixture-telegram',
          features: [
            HOOK_FEATURE_PROVIDER_BIND,
            HOOK_FEATURE_PROVIDER_BEHAVIOR,
            HOOK_FEATURE_PROVIDER_PREFS,
            HOOK_FEATURE_PROVIDER_TELEGRAM,
            HOOK_FEATURE_SESSION_PICKER,
            HOOK_FEATURE_SESSION_NEW,
          ],
        })));
        socket.send(serializeHookMessage(makeProviderBindState({
          provider: 'telegram',
          replyTo: null,
          state: 'confirmed',
          attemptId: null,
          bindingId: TG_BINDING_ID,
          principalId: '10001',
          principalName: 'Fixture TG User',
          scopeId: 'bot',
          scopeName: 'cindy_fixture_bot',
          connectUrl: null,
          expiresAt: null,
          reason: null,
          remediationUrl: TG_BOT_URL,
          actions: ['open_provider', 'add_to_group', 'revoke'],
        })));
        return;
      }
      if (msg.type === 'tool.request' && msg.payload.tool === 'communications.set') {
        const enabled = Boolean((msg.payload.args as { enabled?: unknown } | undefined)?.enabled);
        socket.send(serializeHookMessage(makeBindState({
          bindings: [{
            teamId: TEAM_ID,
            teamName: 'Fixture Team',
            slackUserId: 'U1',
            slackUserName: 'fixture-user',
          }],
          communications: [{
            teamId: TEAM_ID,
            teamName: 'Fixture Team',
            slackUserId: 'U1',
            slackUserName: 'fixture-user',
            enabled,
          }],
        })));
        socket.send(serializeHookMessage(makeToolResponse({
          replyTo: msg.payload.requestId,
          ok: true,
          result: { enabled },
        })));
        return;
      }
      if (msg.type === 'provider.behavior.get') {
        socket.send(serializeHookMessage(makeProviderBehaviorState({
          replyTo: msg.payload.requestId,
          provider: 'telegram',
          bindingId: TG_BINDING_ID,
          bound: true,
          emojiReactions: tgEmoji,
          replyQuoteDm: tgQuoteDm,
          replyQuoteGroup: tgQuoteGroup,
          groupActivation: { ...tgGroupActivation },
        })));
        return;
      }
      if (msg.type === 'provider.behavior.set') {
        if (msg.payload.emojiReactions) tgEmoji = msg.payload.emojiReactions;
        if (msg.payload.replyQuoteDm) tgQuoteDm = msg.payload.replyQuoteDm;
        if (msg.payload.replyQuoteGroup) tgQuoteGroup = msg.payload.replyQuoteGroup;
        if (msg.payload.groupActivation) {
          const { chatId, value } = msg.payload.groupActivation;
          if (value === 'always') tgGroupActivation = { ...tgGroupActivation, [chatId]: 'always' };
          else {
            const copy = { ...tgGroupActivation };
            delete copy[chatId];
            tgGroupActivation = copy;
          }
        }
        socket.send(serializeHookMessage(makeProviderBehaviorState({
          replyTo: msg.payload.requestId,
          provider: 'telegram',
          bindingId: TG_BINDING_ID,
          bound: true,
          emojiReactions: tgEmoji,
          replyQuoteDm: tgQuoteDm,
          replyQuoteGroup: tgQuoteGroup,
          groupActivation: { ...tgGroupActivation },
        })));
      }
    });
  });

  const ownerRoot = ownerScopedUserDataPath();
  fs.mkdirSync(ownerRoot, { recursive: true });
  const hookFile = path.join(ownerRoot, 'slack-hook.json');
  fs.writeFileSync(hookFile, JSON.stringify({
    version: 2,
    urlOverride: wsBase + '/slack',
    accounts: {},
    workspaces: {},
  }));

  const discord = await createDiscordPlatformFixture();
  t.after(discord.close);

  const feishuSim: FeishuSimController = {
    runCounter: 0,
    activeRuns: new Map(),
    emitStatus(runId, payload) {
      feishuSim.activeRuns.get(runId)?.emitStatus(payload);
    },
    cancels: [],
  };

  const inputQueue = { profileHoldGeneration, canSettleTurnControls: isCurrent };
  const telegram = await createHostTelegramRuntime({
    profileDir: profile,
    ownerId: 'fixture-owner',
    ownerRoot,
    owner: originalDb,
    credentials,
    isCurrent,
    assertWritable,
    selection: { imSessionControl: { registerSwitchedSessionVendorOptionsResolver: () => () => {} } },
    maker: { listAvailableAgents: () => ['codex'] },
    input: inputQueue,
    publish: events.publish,
    official: {
      admission: lease,
      isCurrent,
      accountFingerprint: dataOwnerStorageKey('fixture-owner'),
      getTelegramUrl: () => wsBase + '/telegram',
      getFeishuUrl: () => wsBase + '/feishu',
      getAuthToken: async () => 'fixture-token',
      refreshAuthToken: async () => false,
      deviceInfo: () => ({ deviceId: 'fixture-dev', deviceName: 'Fixture Device' }),
      readHiddenProjects: () => [],
    },
    discordMakeRequest: discord.makeRequest,
    createFeishuIm(host: Parameters<typeof createFeishuIM>[0], opts: Parameters<typeof createFeishuIM>[1]) {
      const real = createFeishuIM(host, { ...opts, ipc: false, registerAsDefault: false, redactRestErrors: true });
      let registered = false;
      return Object.assign(real, {
        async init() {},
        async pause() {},
        async dispose() {},
        registerIpc() {
          if (registered) return;
          registered = true;
          host.ipc.handle('feishuBot:registration-begin', async (raw: unknown) => {
            const input = raw as { service?: string; assertWritable?: () => void };
            input.assertWritable?.();
            const runId = ++feishuSim.runCounter;
            const runInContext = AsyncLocalStorage.snapshot();
            feishuSim.activeRuns.set(runId, {
              service: input.service ?? 'feishu',
              emitStatus: payload => runInContext(() => host.ipc.broadcast('feishuBot:registration-status', payload)),
            });
            feishuSim.afterBegin?.();
            return {
              ok: true,
              deviceCode: `dev-${runId}`,
              userCode: `CODE-${runId}`,
              verificationUrl: `https://accounts.feishu.cn/oauth/device?code=CODE-${runId}`,
              expiresIn: 300,
              interval: 5,
              runId,
            };
          });
          host.ipc.handle('feishuBot:registration-cancel', async (raw: unknown) => {
            const input = raw as { runId?: number; assertWritable?: () => void } | undefined;
            input?.assertWritable?.();
            feishuSim.cancels.push(input?.runId);
            if (input?.runId !== undefined) feishuSim.activeRuns.delete(input.runId);
            else feishuSim.activeRuns.clear();
            if (input?.runId === undefined || input.runId === feishuSim.runCounter) {
              host.ipc.broadcast('feishuBot:registration-status', { status: 'cancelled', runId: feishuSim.runCounter });
            }
            return { ok: true };
          });
        },
      });
    },
    async fetch(input: string, init: RequestInit) {
      const method = new URL(input).pathname.split('/').at(-1);
      if (method === 'getUpdates') {
        return new Promise((_, reject) => {
          const signal = init.signal!;
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      return Response.json({ ok: true, result: { id: 1, username: 'fixture_tg_bot', is_bot: true } });
    },
  } as unknown as Parameters<typeof createHostTelegramRuntime>[0]);
  t.after(async () => {
    held = false;
    await telegram.close();
  });
  await telegram.start();
  await until(() => Boolean(telegram.officialInboxScope()));

  const official = telegram.captureOfficialConnection(session.current()!)!;
  official.officialSettings().manager.setProviderEnabled('slack', true);
  official.officialSettings().manager.setProviderEnabled('telegram', true);
  official.officialSettings().manager.setProviderEnabled('feishu', true);
  await until(() => {
    const snap = official.officialSettings().manager.snapshot();
    return snap.bindings.some(b => b.teamId === TEAM_ID)
      && snap.telegram.binding?.bindingId === TG_BINDING_ID
      && (snap.feishu.binding?.scopeId === FEISHU_APP_ID || (snap.feishu.bindings ?? []).some(b => b.scopeId === FEISHU_APP_ID));
  }, () => {
    const snap = official.officialSettings().manager.snapshot();
    return JSON.stringify({
      slackStatus: snap.status,
      slackBindings: snap.bindings.length,
      tgStatus: snap.telegram.status,
      tgBinding: snap.telegram.binding?.bindingId,
      feishuStatus: snap.feishu.status,
      feishuBinding: snap.feishu.binding?.scopeId,
      feishuBindings: snap.feishu.bindings?.length,
      frames,
    });
  });

  const instanceId = randomUUID();
  const token = randomUUID();
  const controllers = createHostConfirmations({ current: isCurrent });
  t.after(() => controllers.close());

  const services = {
    profileDir: profile,
    runtime: { state: 'ready', owner: 'fixture-owner' },
    account: { authenticated: true, realm: 'global' },
    telegram,
    inputQueue,
    taskWriteAdmission,
    sessionControlAdmission: session,
    admission: lease,
    eventHub: events,
    captureOfficialIm: () => {
      const activeLease = session.current();
      return activeLease ? telegram.captureOfficialConnection(activeLease) : null;
    },
    captureDocument: (req: Parameters<typeof controllers.captureDocument>[0]) => {
      const activeLease = session.current();
      return activeLease ? controllers.captureDocument(req, getActiveDataOwnerPushStamp, activeLease) : null;
    },
    get targetedConfirmations() {
      return confirmationsActive ? controllers : null;
    },
    readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    assertHostIpcWritable: assertWritable,
    profileHolds: {
      subscribe(listener: () => void) {
        holdListeners.add(listener);
        return () => holdListeners.delete(listener);
      },
    },
    ownerBoundary: {
      onStop(listener: () => void) {
        ownerStopListeners.add(listener);
        return () => ownerStopListeners.delete(listener);
      },
    },
    hostSessionStop: { ipc: {} },
    generatedImages: {},
    interactionBroker: {},
    hostAuxiliaryModels: { ipc: {} },
    hostLog: { info() {}, warn() {}, error() {} },
  } as unknown as Parameters<typeof hostAssemblySources>[0];

  const assemblyCtx = createHostAssemblyContext(hostAssemblySources(services));
  const bindings = assembleHostFamilies(
    HOST_FAMILY_ASSEMBLY.filter(entry => entry.family === FAMILY),
    assemblyCtx,
  )[FAMILY]!;

  const mismatches: unknown[] = [];
  t.after(() => assert.deepEqual(mismatches, []));

  const route = createHostIpcRoute({
    instanceId,
    entries: ENTRIES,
    bindings,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable,
    log: (record: { channel: string; outcome: string }) => {
      if (record.outcome === 'result_mismatch') mismatches.push(record);
    },
  });

  const server = createHostServer({
    instanceId,
    token,
    ipcRoute: route,
    events,
    service: {},
    probe: () => ({}),
    readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerReady: () => true,
    connectController(...args: Parameters<typeof controllers.connect>) {
      const disconnect = controllers.connect(...args);
      return Object.assign(() => disconnect(), {
        registerDocument: (document: string, deliver: Parameters<typeof disconnect.registerDocument>[2]) =>
          disconnect.registerDocument(document, owner, deliver),
      });
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const serverAddr = server.address();
  assert.ok(serverAddr && typeof serverAddr === 'object');
  const base = `http://127.0.0.1:${serverAddr.port}`;

  async function connectWindowStream() {
    const streamId = randomUUID();
    const abort = new AbortController();
    const receivedEvents: Array<Record<string, unknown>> = [];
    const headers = {
      authorization: `Bearer ${token}`,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': streamId,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
      onState(state) { if (state.status === 'connected') ready.resolve(); },
      onError: ready.reject,
      onEvent(ev) { receivedEvents.push(ev as Record<string, unknown>); },
    });
    t.after(() => { abort.abort(); stream.stop(); });
    await ready.promise;

    async function post(document: string, channel: string, body: object, signal?: AbortSignal): Promise<{
      status: number;
      ok?: unknown;
      result?: unknown;
      error?: unknown;
    }> {
      const entry = ENTRIES.find(e => e.channel === channel);
      const res = await fetch(base + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST',
        signal,
        headers: {
          ...headers,
          'content-type': 'application/json',
          'x-cindy-ipc-document': document,
          ...(entry && { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) }),
        },
        body: JSON.stringify({ owner, ...body }),
      });
      const json = await res.json() as { ok?: unknown; result?: unknown; error?: unknown };
      return { status: res.status, ...json };
    }

    async function openDocument(document: string) {
      const openedDoc = await post(document, DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
      assert.equal(openedDoc.status, 200);
      const ticket = openedDoc.result as string;
      const call = (channel: string, payload?: unknown, targetDoc = document) =>
        post(targetDoc, channel, { args: payload === undefined ? [] : [payload], documentTicket: ticket });
      const run = async (channel: string, payload?: unknown) => {
        const reply = await call(channel, payload);
        assert.equal(reply.ok, true, `${channel} failed: ${JSON.stringify(reply)}`);
        return reply.result as Record<string, unknown>;
      };
      return {
        document,
        ticket,
        call,
        run,
        retire: () => post(document, DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket }),
      };
    }

    return { streamId, abort, stream, receivedEvents, openDocument };
  }

  return {
    root,
    profile,
    ownerRoot,
    owner,
    official,
    bindings,
    feishuSim,
    holdListenerCount: () => holdListeners.size,
    ownerStopListenerCount: () => ownerStopListeners.size,
    pushes,
    frames,
    connectWindowStream,
    login,
    setConfirmationsActive(value: boolean) { confirmationsActive = value; },
    setHold(value: boolean) {
      held = value;
      holdGen += 1;
      if (value) {
        for (const listener of holdListeners) listener();
      }
    },
    triggerOwnerStop() {
      for (const listener of ownerStopListeners) listener();
    },
    onNextHoldRead(hook: () => void) {
      nextHoldRead = hook;
    },
  };
}

test('Feishu registration flows through real production Host->SSE->Desktop->frame delivery, honors cancel/re-entry, and old Desktop writers yield', async t => {
  const prevClientMode = false;
  setHostClientMode(true);
  t.after(() => setHostClientMode(prevClientMode));

  const routedBegin = routePersonalImCall('feishuBot:registration-begin', async () => ({ ok: true }));
  const routedCancel = routePersonalImCall('feishuBot:registration-cancel', async () => ({ ok: true }));
  assert.throws(() => routedBegin({ service: 'feishu' }), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.throws(() => routedCancel(undefined), { code: 'UNSUPPORTED_CAPABILITY' });

  const rejectedHookChannels = new Map<string, () => never>();
  registerUnsupportedClientHookControl((channel, reject) => {
    rejectedHookChannels.set(channel, reject);
  });
  for (const entry of ENTRIES) {
    if (entry.channel.startsWith('maker:hook-control:')) {
      assert.ok(rejectedHookChannels.has(entry.channel), `Desktop client stub missing for ${entry.channel}`);
      assert.throws(() => rejectedHookChannels.get(entry.channel)!(), { code: 'UNSUPPORTED_CAPABILITY' });
    }
  }

  const f = await createProductionFixture(t);
  assert.equal(f.holdListenerCount(), 0);
  assert.equal(f.ownerStopListenerCount(), 0);
  const streamA = await f.connectWindowStream();
  const streamB = await f.connectWindowStream();
  const docA = await streamA.openDocument('feishu-doc-a');
  const docB = await streamB.openDocument('feishu-doc-b');

  const frameASent: Array<{ channel: string; payload: unknown }> = [];
  const frameBSent: Array<{ channel: string; payload: unknown }> = [];
  const frameA = { detached: false, isDestroyed: () => false, send: (ch: string, p: unknown) => frameASent.push({ channel: ch, payload: p }) };
  const frameB = { detached: false, isDestroyed: () => false, send: (ch: string, p: unknown) => frameBSent.push({ channel: ch, payload: p }) };
  const senderA = { isDestroyed: () => false, mainFrame: frameA };
  const senderB = { isDestroyed: () => false, mainFrame: frameB };

  const streamObjA = { id: streamA.streamId, signal: streamA.abort.signal };
  const streamObjB = { id: streamB.streamId, signal: streamB.abort.signal };
  const deliveryA = createFeishuRegistrationPushDelivery({
    currentStream: () => streamObjA,
    owner: () => f.owner,
    boundaryPending: () => false,
    isTrustedWindow: () => true,
  });
  const deliveryB = createFeishuRegistrationPushDelivery({
    currentStream: () => streamObjB,
    owner: () => f.owner,
    boundaryPending: () => false,
    isTrustedWindow: () => true,
  });
  const docASignal = new AbortController();
  const docBSignal = new AbortController();
  deliveryB.register(streamObjB, docB.document, f.owner, {
    contents: senderB,
    frame: frameB,
    pageGeneration: () => 0,
    watchGone: () => () => {},
  });

  const forwardStream = (eventsList: Array<Record<string, unknown>>, fromIndex: number, delivery: ReturnType<typeof createFeishuRegistrationPushDelivery>) => {
    for (let i = fromIndex; i < eventsList.length; i += 1) {
      const ev = eventsList[i]!;
      if (ev.type === 'plugin_push' && typeof ev.channel === 'string') {
        delivery.receive(ev.channel, ev.payload, ev.ownerStamp);
      }
    }
    return eventsList.length;
  };

  let cursorA = streamA.receivedEvents.length;
  let cursorB = streamB.receivedEvents.length;

  assert.deepEqual(
    ENTRIES.map(e => e.channel),
    [
      'feishuBot:registration-begin',
      'feishuBot:registration-cancel',
      'maker:hook-control:provider-open-action',
    ],
  );
  const begun = await deliveryA.invokeBegin(
    { sender: senderA, senderFrame: frameA },
    { id: docA.document, signal: docASignal.signal },
    () => docA.run('feishuBot:registration-begin', { service: 'feishu' }),
  );
  assert.equal(begun.ok, true);
  assert.equal(begun.runId, 1);
  assert.equal(f.holdListenerCount(), 1);
  assert.equal(f.ownerStopListenerCount(), 1);

  await docA.run(HOOK_CONTROL_INVOKE.PROVIDER_OPEN_ACTION, { provider: 'telegram', action: 'provider' });
  assert.equal(f.holdListenerCount(), 1);
  assert.equal(f.ownerStopListenerCount(), 1);

  f.feishuSim.emitStatus(1, { status: 'pending', runId: 1 });
  await until(() => streamA.receivedEvents.some(e => e.type === 'plugin_push' && e.channel === 'feishuBot:registration-status'));
  cursorA = forwardStream(streamA.receivedEvents, cursorA, deliveryA);
  cursorB = forwardStream(streamB.receivedEvents, cursorB, deliveryB);

  assert.deepEqual(frameASent, [{ channel: 'feishuBot:registration-status', payload: { status: 'pending', runId: 1 } }]);
  assert.deepEqual(frameBSent, []);
  assert.equal(
    streamB.receivedEvents.some(e => e.type === 'plugin_push' && e.channel === 'feishuBot:registration-status'),
    false,
  );

  const wrongCancel = await docB.call('feishuBot:registration-cancel', { runId: 1 });
  assert.equal(wrongCancel.ok, false);
  assert.equal((wrongCancel.error as { code?: string })?.code, 'PERMISSION_DENIED');

  const cancelled = await docA.run('feishuBot:registration-cancel', { runId: 1 });
  assert.deepEqual(cancelled, { ok: true });
  await until(() => streamA.receivedEvents.some(e => {
    const p = e.payload as { value?: { status?: string } } | undefined;
    return e.type === 'plugin_push' && e.channel === 'feishuBot:registration-status' && p?.value?.status === 'cancelled';
  }));
  cursorA = forwardStream(streamA.receivedEvents, cursorA, deliveryA);
  cursorB = forwardStream(streamB.receivedEvents, cursorB, deliveryB);
  assert.equal(frameASent.at(-1)?.payload && (frameASent.at(-1)!.payload as { status: string }).status, 'cancelled');
  assert.deepEqual(frameBSent, []);

  const reentered = await deliveryA.invokeBegin(
    { sender: senderA, senderFrame: frameA },
    { id: docA.document, signal: docASignal.signal },
    () => docA.run('feishuBot:registration-begin', { service: 'lark' }),
  );
  assert.equal(reentered.ok, true);
  assert.equal(reentered.runId, 2);

  f.feishuSim.emitStatus(2, {
    status: 'success',
    runId: 2,
    appId: FEISHU_APP_ID,
    ownerOpenId: 'ou_reentry_owner',
    verdict: 'connected',
  });
  await until(() => streamA.receivedEvents.some(e => {
    const p = e.payload as { value?: { status?: string; runId?: number } } | undefined;
    return e.type === 'plugin_push' && e.channel === 'feishuBot:registration-status' && p?.value?.status === 'success' && p?.value?.runId === 2;
  }));
  cursorA = forwardStream(streamA.receivedEvents, cursorA, deliveryA);
  cursorB = forwardStream(streamB.receivedEvents, cursorB, deliveryB);
  assert.deepEqual(frameASent.at(-1), {
    channel: 'feishuBot:registration-status',
    payload: { status: 'success', runId: 2, appId: FEISHU_APP_ID, ownerOpenId: 'ou_reentry_owner', verdict: 'connected' },
  });
  assert.deepEqual(frameBSent, []);

  f.setConfirmationsActive(false);
  const noConfirm = await docA.call('feishuBot:registration-begin', { service: 'feishu' });
  assert.equal(noConfirm.ok, false);
  assert.equal((noConfirm.error as { code?: string })?.code, 'PRECONDITION_FAILED');
  f.setConfirmationsActive(true);

  docASignal.abort();
  docBSignal.abort();
  deliveryA.close();
  deliveryB.close();
});

test('provider-open-action resolves strict allowlisted URLs and opens only via trusted original-window Desktop adapter', async t => {
  const f = await createProductionFixture(t);
  assert.equal(f.holdListenerCount(), 0);
  assert.equal(f.ownerStopListenerCount(), 0);
  const streamA = await f.connectWindowStream();
  const docA = await streamA.openDocument('official-action-doc');

  const openedUrls: string[] = [];
  const mainFrame = { detached: false, isDestroyed: () => false };
  const trustedEvent = { sender: { mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };

  const tgOpen = await openHostOfficialProviderAction({
    request: () => docA.run(HOOK_CONTROL_INVOKE.PROVIDER_OPEN_ACTION, { provider: 'telegram', action: 'provider' }),
    readOwner: () => f.owner,
    admit: () => assertTrustedOfficialActionSender(trustedEvent, () => true),
    signal: new AbortController().signal,
    openExternal: async url => { openedUrls.push(url); },
  });
  assert.deepEqual(tgOpen, { ok: true });

  const tgGroupOpen = await openHostOfficialProviderAction({
    request: () => docA.run(HOOK_CONTROL_INVOKE.PROVIDER_OPEN_ACTION, { provider: 'telegram', action: 'add-to-group' }),
    readOwner: () => f.owner,
    admit: () => assertTrustedOfficialActionSender(trustedEvent, () => true),
    signal: new AbortController().signal,
    openExternal: async url => { openedUrls.push(url); },
  });
  assert.deepEqual(tgGroupOpen, { ok: true });

  const feishuOpen = await openHostOfficialProviderAction({
    request: () => docA.run(HOOK_CONTROL_INVOKE.PROVIDER_OPEN_ACTION, {
      provider: 'feishu',
      action: 'provider',
      scopeId: FEISHU_APP_ID,
    }),
    readOwner: () => f.owner,
    admit: () => assertTrustedOfficialActionSender(trustedEvent, () => true),
    signal: new AbortController().signal,
    openExternal: async url => { openedUrls.push(url); },
  });
  assert.deepEqual(feishuOpen, { ok: true });
  assert.deepEqual(openedUrls, [TG_BOT_URL, TG_ADD_TO_GROUP_URL, FEISHU_BOT_URL]);

  for (const provider of ['wecom', 'dingtalk', 'taptap']) {
    const denied = await docA.call(HOOK_CONTROL_INVOKE.PROVIDER_OPEN_ACTION, { provider, action: 'connect' });
    assert.equal(denied.ok, false);
    assert.equal((denied.error as { code?: string })?.code, 'INVALID_PARAMS');
  }

  const badScope = await docA.call(HOOK_CONTROL_INVOKE.PROVIDER_OPEN_ACTION, {
    provider: 'telegram',
    action: 'connect',
    scopeId: FEISHU_APP_ID,
  });
  assert.equal(badScope.ok, false);
  assert.equal((badScope.error as { code?: string })?.code, 'INVALID_PARAMS');

  const missingApp = await docA.call(HOOK_CONTROL_INVOKE.PROVIDER_OPEN_ACTION, {
    provider: 'feishu',
    action: 'provider',
    scopeId: 'cli_unknown_app_0000',
  });
  assert.equal(missingApp.ok, false);
  assert.equal((missingApp.error as { code?: string })?.code, 'INVALID_PARAMS');
});

test('Feishu registration and provider-open-action enforce hold, recovery, owner stop, and document retirement', async t => {
  const f = await createProductionFixture(t);
  assert.equal(f.holdListenerCount(), 0);
  assert.equal(f.ownerStopListenerCount(), 0);
  const streamA = await f.connectWindowStream();
  const streamB = await f.connectWindowStream();
  const docA = await streamA.openDocument('window-hold-doc-a');
  const docB = await streamB.openDocument('window-hold-doc-b');

  const businessStart = performance.now();

  const started = await docA.run('feishuBot:registration-begin', { service: 'feishu' });
  assert.equal(started.ok, true);
  const runId1 = started.runId as number;

  const eventsBeforeHold = streamA.receivedEvents.length;
  f.setHold(true);

  const heldBegin = await docA.call('feishuBot:registration-begin', { service: 'feishu' });
  assert.equal(heldBegin.ok, false);
  const heldOpen = await docA.call(HOOK_CONTROL_INVOKE.PROVIDER_OPEN_ACTION, { provider: 'telegram', action: 'provider' });
  assert.equal(heldOpen.ok, false);

  f.feishuSim.emitStatus(runId1, { status: 'pending', runId: runId1 });
  f.setHold(false);
  f.feishuSim.emitStatus(runId1, { status: 'success', runId: runId1, appId: FEISHU_APP_ID, ownerOpenId: 'ou_stale_after_hold', verdict: 'connected' });

  const recoveredOpen = await docA.run(HOOK_CONTROL_INVOKE.PROVIDER_OPEN_ACTION, { provider: 'telegram', action: 'provider' });
  assert.equal(recoveredOpen.url, TG_BOT_URL);

  const recoveredBegin = await docA.run('feishuBot:registration-begin', { service: 'lark' });
  assert.equal(recoveredBegin.ok, true);
  const runId2 = recoveredBegin.runId as number;
  assert.notEqual(runId2, runId1);
  assert.equal(
    streamA.receivedEvents.slice(eventsBeforeHold).some(e => {
      const p = e.payload as { value?: { runId?: number } } | undefined;
      return e.type === 'plugin_push' && e.channel === 'feishuBot:registration-status' && p?.value?.runId === runId1;
    }),
    false,
  );

  f.triggerOwnerStop();
  const afterStopCancel = await docA.call('feishuBot:registration-cancel', { runId: runId2 });
  assert.equal(afterStopCancel.ok, false);
  assert.equal((afterStopCancel.error as { code?: string })?.code, 'PERMISSION_DENIED');

  const docC = await streamA.openDocument('window-hold-doc-c');
  const begunC = await docC.run('feishuBot:registration-begin', { service: 'feishu' });
  assert.equal(begunC.ok, true);
  const runId3 = begunC.runId as number;
  const eventsBeforeRetire = streamA.receivedEvents.length;
  await docC.retire();
  f.feishuSim.emitStatus(runId3, { status: 'success', runId: runId3, appId: FEISHU_APP_ID, ownerOpenId: 'ou_retired_doc', verdict: 'connected' });

  const docD = await streamA.openDocument('window-hold-doc-d');
  const begunD = await docD.run('feishuBot:registration-begin', { service: 'feishu' });
  assert.equal(begunD.ok, true);
  const runId4 = begunD.runId as number;
  f.feishuSim.emitStatus(runId4, { status: 'expired', runId: runId4, error: 'code expired' });
  await until(() => streamA.receivedEvents.some(e => {
    const p = e.payload as { value?: { status?: string; runId?: number } } | undefined;
    return e.type === 'plugin_push' && e.channel === 'feishuBot:registration-status' && p?.value?.status === 'expired' && p?.value?.runId === runId4;
  }));
  assert.equal(
    streamA.receivedEvents.slice(eventsBeforeRetire).some(e => {
      const p = e.payload as { value?: { runId?: number } } | undefined;
      return e.type === 'plugin_push' && e.channel === 'feishuBot:registration-status' && p?.value?.runId === runId3;
    }),
    false,
  );
  assert.equal(
    streamB.receivedEvents.some(e => e.type === 'plugin_push' && e.channel === 'feishuBot:registration-status'),
    false,
  );
  assert.equal(
    (await docD.call(HOOK_CONTROL_INVOKE.PROVIDER_OPEN_ACTION, { provider: 'feishu', action: 'provider', scopeId: FEISHU_APP_ID })).ok,
    true,
  );

  const businessElapsedMs = Number((performance.now() - businessStart).toFixed(3));
  const slowFsState = (globalThis as Record<symbol, { seed: number; min: number; max: number; first: number[] } | undefined>)[Symbol.for('cindy.testSlowFs')];
  t.diagnostic(`[slow-fs window-reg] seed=${slowFsState?.seed ?? 'off'} waits=${slowFsState?.first.length ?? 0} businessElapsedMs=${businessElapsedMs}`);
});

test('Feishu begin ignores a replaced run cancel and never reports a run that retired while its provider call returned', async t => {
  const f = await createProductionFixture(t);
  const streamA = await f.connectWindowStream();
  const streamB = await f.connectWindowStream();
  const docA = await streamA.openDocument('replace-doc-a');
  const docB = await streamB.openDocument('replace-doc-b');
  const statuses = (stream: { receivedEvents: Array<Record<string, unknown>> }) => stream.receivedEvents
    .filter(e => e.type === 'plugin_push' && e.channel === 'feishuBot:registration-status')
    .map(e => (e.payload as { value?: Record<string, unknown> }).value);

  const replaced = await docA.run('feishuBot:registration-begin', { service: 'feishu' });
  const replacedRunId = replaced.runId as number;
  const replacement = await docB.call('feishuBot:registration-begin', { service: 'feishu' });
  assert.equal(replacement.ok, true, JSON.stringify(replacement));
  const replacementRunId = (replacement.result as { runId: number }).runId;
  assert.notEqual(replacementRunId, replacedRunId);
  assert.deepEqual(f.feishuSim.cancels, [replacedRunId]);
  const replacementSuccess = { status: 'success', runId: replacementRunId, appId: FEISHU_APP_ID, ownerOpenId: 'ou_replacement_owner', verdict: 'connected' };
  f.feishuSim.emitStatus(replacementRunId, replacementSuccess);
  await until(() => statuses(streamB).some(s => s?.status === 'success'), () => JSON.stringify(statuses(streamB)));
  assert.deepEqual(statuses(streamB), [replacementSuccess]);
  assert.deepEqual(statuses(streamA), []);

  let ownerStopped = false;
  const stopOwnerAtCoreWriteCheck = () => {
    if (!new Error().stack?.includes('imWindowRegistrationCore')) {
      f.onNextHoldRead(stopOwnerAtCoreWriteCheck);
      return;
    }
    ownerStopped = true;
    f.triggerOwnerStop();
  };
  f.feishuSim.afterBegin = () => {
    f.feishuSim.afterBegin = undefined;
    f.onNextHoldRead(stopOwnerAtCoreWriteCheck);
  };
  const lost = await docA.call('feishuBot:registration-begin', { service: 'feishu' });
  assert.equal(ownerStopped, true);
  assert.equal(lost.ok, false, JSON.stringify(lost));
  assert.equal((lost.error as { code?: string })?.code, 'PRECONDITION_FAILED');
  const lostRunId = f.feishuSim.runCounter;
  f.feishuSim.emitStatus(lostRunId, { status: 'success', runId: lostRunId, appId: FEISHU_APP_ID, ownerOpenId: 'ou_lost_run', verdict: 'connected' });

  const next = await docA.run('feishuBot:registration-begin', { service: 'feishu' });
  const nextRunId = next.runId as number;
  assert.notEqual(nextRunId, lostRunId);
  const nextSuccess = { status: 'success', runId: nextRunId, appId: FEISHU_APP_ID, ownerOpenId: 'ou_next_owner', verdict: 'connected' };
  f.feishuSim.emitStatus(nextRunId, nextSuccess);
  await until(() => statuses(streamA).some(s => s?.status === 'success'), () => JSON.stringify(statuses(streamA)));
  assert.deepEqual(statuses(streamA), [nextSuccess]);
  assert.deepEqual(statuses(streamB), [replacementSuccess]);
});
