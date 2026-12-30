import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { IMStatus } from '@cindy/im';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_ENTRIES, hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  ownerScopedUserDataPath,
} from '../../../../desktop/src/main/appSessionState.js';
import { createRegionalClientGate } from '../../../../desktop/src/main/im/regionalClientHandoff.js';
import type { BotImTransportInstance } from '../../../../desktop/src/main/im/shared/botImConnectionCore.js';
import { bindImRuntimePorts, type ImRuntimePorts } from '../../../../desktop/src/main/im/shared/runtimePorts.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import type { BotImConnectionRecord } from '../../../../desktop/src/shared/botImConnection.js';
import { IM_DEFAULT_SETTINGS } from '../../../../desktop/src/shared/imDefaultSettings.js';
import { createPreparedLinuxCredentialStore } from '../../credentials/store.mjs';
import { createEventHub } from '../../events.mjs';
import { createHostFeishuCompanionRoutes } from '../../feishu-companion-routes.js';
import { createHostConfirmations } from '../../host-confirmations.js';
import type { HostIpcBinding } from '../../ipc-bindings/index.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { createHostServer } from '../../server.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { createFakeMaker } from '../../test-support/input-queue-maker.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import {
  acquireRegionalImHandoff,
  holdImAccountBoundary,
  isRegionalImHandoffActive,
  prepareLocalImActivation,
  registerLocalImHandoffParticipant,
  resolveActiveRegionalImOperation,
} from './imAccountBoundaryOwners.js';
import {
  createImRegionalRuntime,
  type RegionalInputs,
  type RegionalOffer,
  type RegionalTeamInputs,
  type RegionalTerm,
} from './imRegionalRuntimeCore.js';
import {
  createPersonalImConnectionsRuntime,
  PERSONAL_IM_CONNECTION_CHANNELS,
  type PersonalImConnectionChannel,
} from './personalImConnectionsCore.js';

const BOT_ID = '00000000000000000000000000000001';
const FEISHU_APP_ID = 'cli_handoff_feishu';
const FEISHU_SECRET = 'sec_handoff_feishu';
const unused = (): never => assert.fail('unexpected external IM access');

const PERSONAL_ENTRIES: readonly HostIpcEntry[] = HOST_IPC_ENTRIES.filter(item =>
  (PERSONAL_IM_CONNECTION_CHANNELS as readonly string[]).includes(item.channel),
);

const DISPATCH_PROBE_ENTRY: HostIpcEntry = {
  channel: 'fixture:regional-dispatch',
  contractVersion: 1,
  documentScope: 'connection',
  nativeOnly: true,
  audience: ['local'],
  access: 'read',
  sender: 'trusted-app-renderer',
  params: [{ type: 'string' }],
  result: { type: 'json' },
};

interface ProbeDriver {
  failDispose?: boolean;
  failDisposeAllSessions?: boolean;
  onDispose?: () => Promise<void> | void;
  onDisposeAllSessions?: () => Promise<void> | void;
}

interface PersonalProbe {
  readonly record: BotImConnectionRecord;
  readonly check: () => void;
  readonly disposeArgs: Array<boolean | undefined>;
  strictDisposed: number;
  sessionsDisposed: number;
  unregistered: number;
  activeWork: boolean;
}

async function createHandoffFixture(
  context: TestContext,
  driver: ProbeDriver = {},
  options: { bootGate?: boolean; acquireHandoff?: typeof acquireRegionalImHandoff } = {},
) {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'host-im-handoff-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prior;
  });

  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION ?? 'global');
  const importSource = path.join(root, 'source');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource, { recursive: true });

  const state = {
    held: false,
    generation: 0,
    current: true,
    lostAuthorityError: undefined as Error | undefined,
    personalLive: 0,
    localDomesticLive: 0,
    regionalControllerLive: 0,
    regionalTeamLive: 0,
    maxPersonalPlusTeam: 0,
    maxDomesticPlusRegional: 0,
    regionalControllerStarts: 0,
    regionalTeamStarts: 0,
    refuseRegionalStop: false,
    onRegionalStop: undefined as (() => Promise<void> | void) | undefined,
    timeline: [] as string[],
  };
  const recordConcurrency = () => {
    const teamSum = state.personalLive + state.regionalTeamLive;
    if (teamSum > state.maxPersonalPlusTeam) state.maxPersonalPlusTeam = teamSum;
    const domesticSum = state.localDomesticLive + state.regionalControllerLive;
    if (domesticSum > state.maxDomesticPlusRegional) state.maxDomesticPlusRegional = domesticSum;
  };

  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent: () => {
      if (!state.current && state.lostAuthorityError) throw state.lostAuthorityError;
      assert.ok(state.current);
    },
    async verifyRetirement(p) {
      return { profile: p, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);

  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture-owner' });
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
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });
  opened.db.prepare(
    'INSERT INTO bot_profiles(id,display_name,current_version,created_at,updated_at) VALUES (?, ?, 1, 1, 1)',
  ).run(BOT_ID, 'Handoff Bot');

  const disk = await createPreparedLinuxCredentialStore({
    userDataDir: profile,
    keyPromise: Promise.resolve(randomBytes(16)),
  });
  const instanceId = 'host-handoff';
  const rootDir = ownerScopedUserDataPath();
  await mkdir(rootDir, { recursive: true });

  const routes = createHostFeishuCompanionRoutes({
    root: rootDir,
    captureHome: async () => null,
    owner: getCurrentDbClientSnapshot()!,
    maker: createFakeMaker() as unknown as Parameters<typeof createHostFeishuCompanionRoutes>[0]['maker'],
    created: unused,
    patch: unused,
    cardHome: unused,
    canRun: unused,
    ensureCanonical: unused,
    primaryRoute: unused,
    check: unused,
  });
  const registered = new Set<unknown>();
  t.after(bindImRuntimePorts({
    readDefaults: () => IM_DEFAULT_SETTINGS,
    translate: (key: string) => key,
    companionRoutes: routes.personal,
    sessionControl: {
      registerSwitchedSessionVendorOptionsResolver(handler: unknown) {
        registered.add(handler);
        return () => registered.delete(handler);
      },
    },
  } as unknown as ImRuntimePorts));

  const current = () => state.current;
  const admission = () => occupancy.admission;
  const holdGeneration = () => state.generation;
  const readOwnerStamp = getActiveDataOwnerPushStamp;
  const assertWritable = occupancy.admission.assertCurrent;
  const events = createEventHub();
  const confirmations = createHostConfirmations({ current });
  t.after(confirmations.close);

  let activeCenter: NonNullable<ReturnType<typeof createImRegionalRuntime>> | undefined;
  let boundRegional: RegionalInputs | undefined;
  const createdCenters: Array<NonNullable<ReturnType<typeof createImRegionalRuntime>>> = [];
  const createdBoundaries: Array<ReturnType<typeof holdImAccountBoundary>> = [];

  function mountRegionalCenter() {
    const stamp = readOwnerStamp();
    const boundary = holdImAccountBoundary(profile, stamp);
    createdBoundaries.push(boundary);
    const offer: RegionalOffer = {
      version: 1,
      peerInstance: 'desktop',
      assertReady: assertWritable,
      teammatesDrained: row => row.phase === 'active' && row.target === instanceId,
      pair: {
        attach() {
          state.regionalControllerStarts += 1;
          state.regionalControllerLive += 1;
          recordConcurrency();
          state.timeline.push(`regional:controllers:attach:personal=${state.personalLive}:domestic=${state.localDomesticLive}`);
          return async () => {
            await state.onRegionalStop?.();
            if (state.refuseRegionalStop) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
            if (state.regionalControllerLive > 0) state.regionalControllerLive -= 1;
            state.timeline.push('regional:controllers:stopped');
          };
        },
        media: { cacheImage: unused, getCachedImage: unused, resolveMediaUrl: unused },
        files: { stage: unused },
        personalChannelChanged: unused,
        stream: unused,
        socket: unused,
        fetch: unused,
        isPackaged: false,
      },
      wechat: {
        host: {
          paths: { feishuMediaDir: rootDir },
          ipc: { handle: unused, throwIpcError: unused, broadcast() {} },
          httpPostForm: unused,
        },
        fetch: unused,
        settings: { botActive: unused, changed: unused },
        version: '1.0.0',
        publishExpiry: unused,
        config: { agentKind: 'claude-code', defaultModel: 'fixture', defaultPermissionMode: 'default' },
        isCompatibilityDisabled: () => false,
      },
      team: {
        runtime: {
          archiveLanes: unused,
          directDeliveryDirectory: unused,
          clearDirectDeliveries: unused,
          readWechatChannelSettings: unused,
          writeWechatBinding: unused,
          assertWritable,
          onConnectionsChanged() {},
          onWechatSettingsChanged: unused,
          updateRoutingIdentity: unused,
          log: { info() {}, warn() {}, error() {} },
        },
        transports: {
          media: () => ({ cacheImage: unused, getCachedImage: unused, resolveMediaUrl: unused }),
          files: () => ({ stage: unused }),
          reportDeliveryFailure: unused,
          personalFeishuIm: () => null,
          fetch: unused,
          socket: unused,
          stream: unused,
        },
        registration: { postForm: unused, getJson: unused, feishuStatus() {}, wecomStatus() {} },
        personal: {
          channel: { switchReplyTarget: unused, emitChanged: unused },
          get authDeps(): never { return unused(); },
          pluginEngineName: unused,
          telegramContextId: unused,
          feishuRegistration: unused,
        },
        adopt: unused,
      },
    };
    const center = createImRegionalRuntime({
      credentials: disk,
      current,
      admission,
      holdGeneration,
      assertWritable,
      captureDocument: req => confirmations.captureDocument(req, readOwnerStamp, occupancy.admission!),
      sendToDocument: confirmations.sendToDocument,
      instance: () => instanceId,
      realm: () => 'global',
      ...(options.acquireHandoff ? { acquireHandoff: options.acquireHandoff } : {}),
      register(_stamp, _lease, extra) {
        boundRegional = extra.regional;
        extra.regional?.bindStartup?.(async (term: RegionalTerm, _input: RegionalTeamInputs) => {
          state.regionalTeamStarts += 1;
          state.regionalTeamLive += 1;
          recordConcurrency();
          state.timeline.push(`regional:team:start:personal=${state.personalLive}:domestic=${state.localDomesticLive}`);
          term.onDrain(async () => {
            if (state.regionalTeamLive > 0) state.regionalTeamLive -= 1;
            state.timeline.push('regional:team:drained');
          });
          term.assertCurrent();
        });
      },
    }, offer)!;
    assert.ok(center);
    activeCenter = center;
    createdCenters.push(center);
    return center;
  }

  mountRegionalCenter();

  const personalProbes: PersonalProbe[] = [];
  const telegramRuntime = {
    captureRegionalResources: () => ({
      media: () => ({ cacheImage: unused, getCachedImage: unused, resolveMediaUrl: unused }),
      files: () => ({ stage: unused }),
      reportDeliveryFailure: unused,
      authDeps: {} as never,
      personal: {} as never,
    }),
  } as never;

  const personalIm = createPersonalImConnectionsRuntime({
    profileDir: profile,
    admission,
    readOwnerStamp,
    isOwnerBoundaryPending: () => false,
    assertWritable,
    holdGeneration,
    telegram: () => telegramRuntime,
    credentials: authorize => { authorize(); return disk; },
    publish: event => events.publish(event),
    captureScope: request => {
      const doc = confirmations.captureDocument(request, readOwnerStamp, {
        assertCurrent: () => occupancy.admission!.assertDeliveryCurrent(),
      });
      if (!doc) return null;
      return {
        document: doc,
        signal: doc.signal,
        assertCurrent: () => doc.assertCurrent(),
        assertBeforeCommit: () => { doc.assertCurrent(); assertWritable(); },
      };
    },
    log: { info() {}, warn() {}, error() {} },
  }, {
    createTransport(record, check) {
      let status: IMStatus = { kind: 'idle' };
      const listeners = new Set<(next: IMStatus) => void>();
      const probe: PersonalProbe = {
        record,
        check,
        disposeArgs: [],
        strictDisposed: 0,
        sessionsDisposed: 0,
        unregistered: 0,
        activeWork: false,
      };
      personalProbes.push(probe);
      let connected = false;
      const emit = (next: IMStatus) => {
        status = next;
        for (const fn of listeners) fn(next);
      };
      const transport: BotImTransportInstance = {
        kind: 'feishu',
        im: {
          getStatus: () => status,
          getOwnerUserId: () => 'ou_fixture',
          getOwnerOpenId: () => 'ou_fixture',
          getBotAppId: () => FEISHU_APP_ID,
          onStatusChange(fn: (next: IMStatus) => void) {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          async init() {
            check();
            if (!connected) {
              connected = true;
              state.personalLive += 1;
              recordConcurrency();
              state.timeline.push(`personal:init:${record.id}`);
            }
            emit({ kind: 'connected', appId: FEISHU_APP_ID });
          },
          async saveCredentials(input: { appId: string }) {
            check();
            if (!connected) {
              connected = true;
              state.personalLive += 1;
              recordConcurrency();
              state.timeline.push(`personal:save:${record.id}`);
            }
            emit({ kind: 'connected', appId: input.appId });
            return { verdict: 'connected' as const };
          },
          async clearCredentials() {
            emit({ kind: 'idle' });
          },
          async dispose(requireClosed?: boolean) {
            probe.disposeArgs.push(requireClosed);
            state.timeline.push(`personal:dispose:${String(requireClosed)}`);
            await driver.onDispose?.();
            if (requireClosed !== true) throw new Error('expected strict dispose(true)');
            if (driver.failDispose) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
            if (connected) {
              connected = false;
              state.personalLive -= 1;
              probe.strictDisposed += 1;
            }
            emit({ kind: 'idle' });
          },
        },
      } as unknown as BotImTransportInstance;
      const orchestrator = {
        turnRunner: { hasActiveWork: () => probe.activeWork },
        async disposeAllSessions() {
          state.timeline.push('personal:sessions:drain:start');
          await driver.onDisposeAllSessions?.();
          if (driver.failDisposeAllSessions) throw new Error('IM_SESSION_DRAIN_FAILED');
          probe.activeWork = false;
          probe.sessionsDisposed += 1;
          state.timeline.push('personal:sessions:disposed');
        },
        unregister() {
          probe.unregistered += 1;
          state.timeline.push('personal:orchestrator:unregistered');
        },
      } as unknown as import('../../../../desktop/src/main/im/shared/orchestrator.js').ImOrchestrator;
      return { ...transport, orchestrator } as unknown as BotImTransportInstance;
    },
  });
  t.after(async () => {
    driver.failDispose = false;
    driver.failDisposeAllSessions = false;
    driver.onDispose = undefined;
    driver.onDisposeAllSessions = undefined;
    await personalIm.dispose();
  });

  let onPersonalCall: ((channel: string) => void) | undefined;
  const bindings: Record<string, HostIpcBinding> = {
    ...Object.fromEntries(
      PERSONAL_IM_CONNECTION_CHANNELS.map(channel => [
        channel,
        (args, ctx) => {
          onPersonalCall?.(channel);
          return personalIm.invoke(ctx, channel as PersonalImConnectionChannel)(args);
        },
      ]),
    ),
    [DISPATCH_PROBE_ENTRY.channel]: async (args, ctx) => {
      const targetChannel = String(args[0] ?? '');
      const op = resolveActiveRegionalImOperation(profile, readOwnerStamp(), ctx, targetChannel);
      if (!op) return { delegated: false };
      const value = await op([]);
      return { delegated: true, value };
    },
  };
  const route = createHostIpcRoute({
    instanceId,
    readOwnerStamp,
    entries: [...PERSONAL_ENTRIES, DISPATCH_PROBE_ENTRY],
    assertWritable,
    bindings,
  });
  const token = randomUUID();
  const server = createHostServer({
    instanceId,
    token,
    events,
    isOwnerReady: () => true,
    readSessionOwnerStamp: readOwnerStamp,
    ipcRoute: route,
    regionalHandover: () => activeCenter?.endpoint,
    connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send);
      const register = stop.registerDocument;
      return Object.assign(() => stop(), stop, {
        registerDocument: (id: string, deliver: () => boolean) => register(id, readOwnerStamp(), deliver),
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });

  async function openWindow() {
    const owner = readOwnerStamp();
    const id = randomUUID();
    const documentId = randomUUID();
    const ready = Promise.withResolvers<void>();
    const headers = {
      authorization: `Bearer ${token}`,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': id,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(`${url}/events${query}`, { headers, signal }),
      onError: ready.reject,
      onEvent() {},
      onState(s) { if (s.status === 'connected') ready.resolve(); },
    });
    t.after(() => stream.stop());
    await ready.promise;

    const post = (api: string, body: object, item?: HostIpcEntry) => fetch(`${url}/api/${api}`, {
      method: 'POST',
      headers: {
        ...headers,
        'x-cindy-ipc-document': documentId,
        'content-type': 'application/json',
        ...(item ? { 'x-cindy-ipc-contract': hostIpcFingerprint(item) } : {}),
      },
      body: JSON.stringify({ ...body, owner }),
    });
    const opened = await post('ipc/internal%3Adocument-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const documentTicket = (await opened.json()).result as string;
    const connectionId = createHash('sha256').update(JSON.stringify([id, documentId, documentTicket])).digest('hex');

    async function call<T = unknown>(channel: string, args: unknown[] = []): Promise<{ status: number; body: { result?: T; error?: { code: string; message: string } } }> {
      const item = [...PERSONAL_ENTRIES, DISPATCH_PROBE_ENTRY].find(e => e.channel === channel)!;
      const response = await post(`ipc/${encodeURIComponent(channel)}`, { documentTicket, args }, item);
      return { status: response.status, body: await response.json() as { result?: T; error?: { code: string; message: string } } };
    }
    async function ok<T = unknown>(channel: string, args: unknown[] = []): Promise<T> {
      const res = await call<T>(channel, args);
      assert.equal(res.status, 200, `${channel} failed: ${JSON.stringify(res.body)}`);
      return res.body.result as T;
    }
    async function handover(operation: string, operationId = 'move', epoch = 2) {
      const response = await post('im/regional-handover', {
        documentTicket, operation, operationId, epoch, preflight: true, profile, realm: 'global', peerInstance: 'desktop',
      });
      if (!response.ok) throw new Error(`handover ${operation} failed: ${response.status} ${await response.text()}`);
      return (await response.json()).result;
    }
    return {
      owner,
      connectionId,
      stopStream: stream.stop,
      call,
      ok,
      handover,
      retire: () => post('ipc/internal%3Adocument-lifetime', { operation: 'retire', ticket: documentTicket }),
    };
  }

  function enableDesktopGate(controlConnectionId: string) {
    const owner = readOwnerStamp();
    const gate = createRegionalClientGate();
    gate.enable({
      identity: { ...owner, dataOwnerId: owner.dataOwnerId!, profile, realm: 'global', instance: 'desktop' },
      lifetime: occupancy.admission!,
      control: {
        peerInstance: instanceId,
        connectionId: controlConnectionId,
        assertCurrent: assertWritable,
        assertConnectionCurrent: assertWritable,
      },
      imStarted: () => true,
      proxy: { authorize: unused, cancelAuthorization: unused, chooseDirectory: unused },
      personal: (['wechat', 'wecom', 'dingtalk'] as const).map(platform => ({
        platform,
        identity: () => platform,
        async start() {},
        async close() {},
      })),
      async quiesce() { assertWritable(); },
      serialize: fn => fn(),
    });
    t.after(async () => {
      if (gate.phase() === 'local') await gate.retireLocal();
      assert.equal(gate.currentEpoch(), null);
    });
    return gate;
  }

  const winPersonal = await openWindow();
  const winControl = await openWindow();
  const gate = enableDesktopGate(winControl.connectionId);
  if (options.bootGate !== false) {
    await gate.reclaim('boot', 0);
    assert.equal((await gate.handover('move', 1)).phase, 'drained');
  }

  t.after(async () => {
    state.refuseRegionalStop = false;
    state.onRegionalStop = undefined;
    for (const c of createdCenters.reverse()) await c.close().catch(() => {});
    for (const b of createdBoundaries.reverse()) b.release();
  });

  return {
    profile,
    state,
    personalProbes,
    personalIm,
    get center() { return activeCenter!; },
    get boundRegional() { return boundRegional; },
    mountRegionalCenter,
    enableDesktopGate,
    readOwnerStamp,
    gate,
    winPersonal,
    winControl,
    openWindow,
    recordConcurrency,
    setOnPersonalCall(fn: ((channel: string) => void) | undefined) { onPersonalCall = fn; },
  };
}

test('forward handover drains personal Feishu and local DingTalk/WeChat with no follow-up window request before regional controllers and team start', async t => {
  const f = await createHandoffFixture(t, {});

  await f.winPersonal.ok('botImConnection:add', [{
    botId: BOT_ID, channel: 'feishu', appId: FEISHU_APP_ID, appSecret: FEISHU_SECRET, service: 'feishu',
  }]);
  const personal = f.personalProbes[0]!;
  personal.activeWork = true;
  assert.equal(f.state.personalLive, 1);

  f.state.localDomesticLive = 1;
  f.recordConcurrency();
  const offLocalDomestic = registerLocalImHandoffParticipant(f.profile, {
    id: 'local-domestic-channels',
    async retire(target) {
      assert.equal(target.dataOwnerId, f.readOwnerStamp().dataOwnerId);
      if (f.state.localDomesticLive > 0) {
        f.state.localDomesticLive -= 1;
        f.state.timeline.push('localDomestic:retired');
      }
    },
  });
  t.after(offLocalDomestic);

  await f.winPersonal.retire();

  await f.winControl.handover('take', 'move', 2);
  await f.winControl.handover('active', 'move', 2);
  await f.center.whenTeammatesReady();

  assert.equal(f.state.personalLive, 0);
  assert.equal(f.state.localDomesticLive, 0);
  assert.equal(f.state.regionalControllerLive, 1);
  assert.equal(f.state.regionalTeamLive, 1);
  assert.equal(f.state.maxPersonalPlusTeam, 1);
  assert.equal(f.state.maxDomesticPlusRegional, 1);
  assert.equal(personal.strictDisposed, 1);
  assert.equal(personal.sessionsDisposed, 1);
  assert.equal(personal.activeWork, false);

  const personalDoneIdx = f.state.timeline.indexOf('personal:sessions:disposed');
  const domesticDoneIdx = f.state.timeline.indexOf('localDomestic:retired');
  const controllersIdx = f.state.timeline.findIndex(entry => entry.startsWith('regional:controllers:attach:'));
  const teamIdx = f.state.timeline.findIndex(entry => entry.startsWith('regional:team:start:'));
  assert.ok(personalDoneIdx >= 0 && domesticDoneIdx >= 0 && controllersIdx > personalDoneIdx && controllersIdx > domesticDoneIdx, f.state.timeline.join(' -> '));
  assert.ok(teamIdx > controllersIdx, f.state.timeline.join(' -> '));
  assert.equal(f.state.timeline[controllersIdx], 'regional:controllers:attach:personal=0:domestic=0');
  assert.equal(f.state.timeline[teamIdx], 'regional:team:start:personal=0:domestic=0');

  const dingtalk = await f.winControl.ok<{ delegated: boolean; value?: Record<string, unknown> }>(DISPATCH_PROBE_ENTRY.channel, ['dingtalkBot:get-state']);
  assert.equal(dingtalk.delegated, true);
  assert.equal(typeof dingtalk.value, 'object');
  const wechat = await f.winControl.ok<{ delegated: boolean; value?: Record<string, unknown> }>(DISPATCH_PROBE_ENTRY.channel, ['wechatBot:get-state']);
  assert.equal(wechat.delegated, true);
  assert.equal(typeof wechat.value, 'object');
  const wecomGroup = await f.winControl.ok<{ delegated: boolean; value?: Record<string, unknown> }>(DISPATCH_PROBE_ENTRY.channel, ['wecomGroupNotification:get-state']);
  assert.equal(wecomGroup.delegated, true);
  assert.equal(typeof wecomGroup.value, 'object');
  const wechatCancel = await f.winControl.ok<{ delegated: boolean; value?: Record<string, unknown> }>(DISPATCH_PROBE_ENTRY.channel, ['wechatBot:cancel-authorization']);
  assert.equal(wechatCancel.delegated, true);
  assert.equal(typeof wechatCancel.value, 'object');
  const feishuNotRegional = await f.winControl.ok<{ delegated: boolean }>(DISPATCH_PROBE_ENTRY.channel, ['feishuBot:registration-begin']);
  assert.equal(feishuNotRegional.delegated, false);
  const telegramNotRegional = await f.winControl.ok<{ delegated: boolean }>(DISPATCH_PROBE_ENTRY.channel, ['telegramBot:start']);
  assert.equal(telegramNotRegional.delegated, false);

  const staleGenOp = resolveActiveRegionalImOperation(
    f.profile,
    { dataOwnerId: f.readOwnerStamp().dataOwnerId, ownerGeneration: f.readOwnerStamp().ownerGeneration + 1 },
    {} as never,
    'dingtalkBot:get-state',
  );
  assert.equal(staleGenOp, null);
});

test('unconfirmed close blocks handover in both directions without dual listeners and retries cleanly once cleared', async t => {
  const driver: ProbeDriver = {};
  const f = await createHandoffFixture(t, driver);

  const first = await f.winPersonal.ok<{ connection: { id: string } }>('botImConnection:add', [{
    botId: BOT_ID, channel: 'feishu', appId: FEISHU_APP_ID, appSecret: FEISHU_SECRET, service: 'feishu',
  }]);
  await f.winPersonal.retire();

  driver.failDispose = true;
  await assert.rejects(f.winControl.handover('take', 'move', 2), /handover take failed: 409/);
  assert.equal(f.state.regionalControllerStarts, 0);
  assert.equal(f.state.regionalTeamStarts, 0);
  assert.equal(f.state.personalLive, 1);
  assert.equal(f.state.maxPersonalPlusTeam, 1);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), false);

  await f.gate.reclaim('restore-after-forward-fail', 2);
  assert.equal((await f.gate.handover('retry-forward', 3)).phase, 'drained');

  driver.failDispose = false;
  await f.winControl.handover('take', 'retry-forward', 4);
  await f.winControl.handover('active', 'retry-forward', 4);
  await f.center.whenTeammatesReady();
  assert.equal(f.state.personalLive, 0);
  assert.equal(f.state.regionalControllerLive, 1);
  assert.equal(f.state.regionalTeamLive, 1);
  assert.equal(f.state.maxPersonalPlusTeam, 1);

  f.state.refuseRegionalStop = true;
  await assert.rejects(f.center.pause(), /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
  assert.equal(f.state.regionalControllerLive, 1);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), true);

  const winReverse = await f.openWindow();
  const blockedReverse = await winReverse.call('botImConnection:add', [{
    botId: BOT_ID, channel: 'feishu', appId: 'cli_blocked_reverse', appSecret: 'sec_blocked_reverse', service: 'feishu',
  }]);
  assert.equal(blockedReverse.status, 409);
  assert.match(String(blockedReverse.body.error?.message), /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
  assert.equal(f.state.personalLive, 0);
  assert.equal(f.state.regionalControllerLive, 1);
  assert.equal(f.state.maxPersonalPlusTeam, 1);

  f.state.refuseRegionalStop = false;
  const removed = await winReverse.ok<{ connections: Array<{ id: string }> }>('botImConnection:remove', [{ id: first.connection.id }]);
  assert.equal(removed.connections.length, 0);
  assert.equal(f.state.regionalControllerLive, 0);
  assert.equal(f.state.regionalTeamLive, 0);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), false);

  const readded = await winReverse.ok<{ connection: { id: string } }>('botImConnection:add', [{
    botId: BOT_ID, channel: 'feishu', appId: 'cli_after_reverse_retry', appSecret: 'sec_after_reverse_retry', service: 'feishu',
  }]);
  assert.ok(readded.connection.id);
  assert.equal(f.state.personalLive, 1);
  assert.equal(f.state.regionalControllerLive, 0);
  assert.equal(f.state.maxPersonalPlusTeam, 1);
});

test('re-entrant handoff transitions from local retire or regional drain reject immediately with IM_TRANSPORT_CLOSE_REENTRANT', async t => {
  const f = await createHandoffFixture(t, {});
  const owner = f.readOwnerStamp();

  let forwardLocalErr: unknown;
  let forwardRegionalErr: unknown;
  const offReentrantLocal = registerLocalImHandoffParticipant(f.profile, {
    id: 'reentrant-local',
    async retire() {
      try {
        await prepareLocalImActivation(f.profile, owner);
      } catch (error) {
        forwardLocalErr = error;
      }
      try {
        await acquireRegionalImHandoff({
          profileDir: f.profile,
          owner,
          signal: new AbortController().signal,
          drain: async () => {},
        });
      } catch (error) {
        forwardRegionalErr = error;
      }
    },
  });
  t.after(offReentrantLocal);

  await f.winControl.handover('take', 'move', 2);
  await f.winControl.handover('active', 'move', 2);
  await f.center.whenTeammatesReady();
  assert.match(String(forwardLocalErr), /IM_TRANSPORT_CLOSE_REENTRANT/);
  assert.match(String(forwardRegionalErr), /IM_TRANSPORT_CLOSE_REENTRANT/);
  offReentrantLocal();

  f.state.refuseRegionalStop = true;
  await assert.rejects(f.center.pause(), /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
  f.state.refuseRegionalStop = false;

  let reverseLocalErr: unknown;
  let reverseRegionalErr: unknown;
  f.state.onRegionalStop = async () => {
    try {
      await prepareLocalImActivation(f.profile, owner);
    } catch (error) {
      reverseLocalErr = error;
    }
    try {
      await acquireRegionalImHandoff({
        profileDir: f.profile,
        owner,
        signal: new AbortController().signal,
        drain: async () => {},
      });
    } catch (error) {
      reverseRegionalErr = error;
    }
  };
  await prepareLocalImActivation(f.profile, owner);
  assert.match(String(reverseLocalErr), /IM_TRANSPORT_CLOSE_REENTRANT/);
  assert.match(String(reverseRegionalErr), /IM_TRANSPORT_CLOSE_REENTRANT/);
  assert.equal(f.state.regionalControllerLive, 0);
  assert.equal(isRegionalImHandoffActive(f.profile, owner), false);
});

test('bidirectional handover preserves single-listener exclusion across hold, fresh-epoch resume, and back-switch to personal IM', async t => {
  const f = await createHandoffFixture(t, {});

  const first = await f.winPersonal.ok<{ connection: { id: string } }>('botImConnection:add', [{
    botId: BOT_ID, channel: 'feishu', appId: FEISHU_APP_ID, appSecret: FEISHU_SECRET, service: 'feishu',
  }]);
  assert.equal(f.state.personalLive, 1);
  await f.winPersonal.retire();

  await f.winControl.handover('take', 'move', 2);
  await f.winControl.handover('active', 'move', 2);
  await f.center.whenTeammatesReady();
  assert.equal(f.state.personalLive, 0);
  assert.equal(f.state.regionalControllerLive, 1);
  assert.equal(f.state.regionalTeamLive, 1);

  const winLater = await f.openWindow();
  f.state.held = true;
  f.state.generation += 1;
  await f.center.pause();
  assert.equal(f.state.regionalControllerLive, 0);
  assert.equal(f.state.regionalTeamLive, 0);
  assert.equal(f.state.personalLive, 0);

  const writeDuringHold = await winLater.call('botImConnection:add', [{
    botId: BOT_ID, channel: 'feishu', appId: 'cli_hold_denied', appSecret: 'sec_hold_denied', service: 'feishu',
  }]);
  assert.equal(writeDuringHold.status, 409);
  const listDuringHold = await winLater.ok<{ connections: Array<{ id: string }> }>('botImConnection:list');
  assert.equal(listDuringHold.connections.length, 1);
  assert.equal(f.state.personalLive, 0);
  assert.equal(f.personalProbes.length, 1);

  f.state.held = false;
  f.center.resume();
  await f.winControl.handover('take', 'resume-epoch', 3);
  await f.winControl.handover('active', 'resume-epoch', 3);
  await f.center.whenTeammatesReady();
  assert.equal(f.state.personalLive, 0);
  assert.equal(f.state.regionalControllerLive, 1);
  assert.equal(f.state.regionalTeamLive, 1);
  assert.equal(f.state.maxPersonalPlusTeam, 1);

  assert.equal((await f.winControl.handover('prepare', 'back-switch', 3)).phase, 'prepare');
  assert.equal((await f.winControl.handover('drained', 'back-switch', 4)).phase, 'drained');
  assert.equal(f.state.regionalControllerLive, 0);
  assert.equal(f.state.regionalTeamLive, 0);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), false);

  const removed = await winLater.ok<{ connections: Array<{ id: string }> }>('botImConnection:remove', [{ id: first.connection.id }]);
  assert.equal(removed.connections.length, 0);
  const readded = await winLater.ok<{ connection: { id: string } }>('botImConnection:add', [{
    botId: BOT_ID, channel: 'feishu', appId: 'cli_reclaimed_personal', appSecret: 'sec_reclaimed_personal', service: 'feishu',
  }]);
  assert.ok(readded.connection.id);
  assert.equal(f.state.personalLive, 1);
  assert.equal(f.state.regionalControllerLive, 0);
  assert.equal(f.state.maxPersonalPlusTeam, 1);

  await f.personalIm.retire();
  assert.equal(f.state.personalLive, 0);
  assert.equal(f.state.regionalTeamLive, 0);
});

test('cross-generation unconfirmed close and stale old-generation regional controller prevent dual live listeners across ownerGeneration bump', async t => {
  const driver: ProbeDriver = {};
  const f = await createHandoffFixture(t, driver, { bootGate: false });

  const first = await f.winPersonal.ok<{ connection: { id: string } }>('botImConnection:add', [{
    botId: BOT_ID, channel: 'feishu', appId: FEISHU_APP_ID, appSecret: FEISHU_SECRET, service: 'feishu',
  }]);
  const gen1Probe = f.personalProbes[0]!;
  await f.winPersonal.retire();

  driver.failDispose = true;
  commitVolatileAppSession('cloud', 'fixture-owner', true);
  await setImmediate();
  assert.equal(f.state.personalLive, 1);
  assert.throws(() => gen1Probe.check());

  f.mountRegionalCenter();
  const winGen2 = await f.openWindow();
  const gateGen2 = f.enableDesktopGate(winGen2.connectionId);
  await gateGen2.reclaim('gen2-boot', 0);
  assert.equal((await gateGen2.handover('gen2-move', 1)).phase, 'drained');

  await assert.rejects(winGen2.handover('take', 'gen2-move', 2), /handover take failed: 409/);
  assert.equal(f.state.regionalControllerStarts, 0);
  assert.equal(f.state.regionalTeamStarts, 0);
  assert.equal(f.state.maxPersonalPlusTeam, 1);

  await gateGen2.reclaim('gen2-recover', 2);
  assert.equal((await gateGen2.handover('gen2-retry', 3)).phase, 'drained');
  driver.failDispose = false;
  await winGen2.handover('take', 'gen2-retry', 4);
  await winGen2.handover('active', 'gen2-retry', 4);
  await f.center.whenTeammatesReady();
  assert.equal(f.state.personalLive, 0);
  assert.equal(f.state.regionalControllerLive, 1);
  assert.equal(f.state.regionalTeamLive, 1);
  assert.equal(f.state.maxPersonalPlusTeam, 1);

  commitVolatileAppSession('cloud', 'fixture-owner', true);
  const winGen3 = await f.openWindow();

  f.state.refuseRegionalStop = true;
  const blockedGen3 = await winGen3.call('botImConnection:add', [{
    botId: BOT_ID, channel: 'feishu', appId: 'cli_gen3_blocked', appSecret: 'sec_gen3_blocked', service: 'feishu',
  }]);
  assert.equal(blockedGen3.status, 409);
  assert.match(String(blockedGen3.body.error?.message), /IM_TRANSPORT_CLOSE_UNCONFIRMED/);
  assert.equal(f.state.personalLive, 0);
  assert.equal(f.state.regionalControllerLive, 1);

  f.state.refuseRegionalStop = false;
  const removed = await winGen3.ok<{ connections: Array<{ id: string }> }>('botImConnection:remove', [{ id: first.connection.id }]);
  assert.equal(removed.connections.length, 0);
  assert.equal(f.state.regionalControllerLive, 0);
  assert.equal(f.state.regionalTeamLive, 0);
  const addedGen3 = await winGen3.ok<{ connection: { id: string } }>('botImConnection:add', [{
    botId: BOT_ID, channel: 'feishu', appId: 'cli_gen3_ok', appSecret: 'sec_gen3_ok', service: 'feishu',
  }]);
  assert.ok(addedGen3.connection.id);
  assert.equal(f.state.personalLive, 1);
  assert.equal(f.state.regionalControllerLive, 0);
  assert.equal(f.state.maxPersonalPlusTeam, 1);
});

test('concurrent regional take and personal write serialize without AB-BA deadlock and never exceed one live listener', async t => {
  const driver: ProbeDriver = {};
  const f = await createHandoffFixture(t, driver);

  await f.winPersonal.ok('botImConnection:add', [{
    botId: BOT_ID, channel: 'feishu', appId: FEISHU_APP_ID, appSecret: FEISHU_SECRET, service: 'feishu',
  }]);
  await f.winPersonal.retire();

  const drainEntered = Promise.withResolvers<void>();
  const drainRelease = Promise.withResolvers<void>();
  t.after(() => drainRelease.resolve());
  driver.onDisposeAllSessions = async () => {
    drainEntered.resolve();
    await drainRelease.promise;
  };

  const takePromise = f.winControl.handover('take', 'move', 2);
  await drainEntered.promise;
  assert.equal(f.state.personalLive, 0);
  assert.equal(f.state.regionalControllerLive, 0);

  const winRace = await f.openWindow();
  const addArrived = Promise.withResolvers<void>();
  const listArrived = Promise.withResolvers<void>();
  f.setOnPersonalCall(ch => {
    if (ch === 'botImConnection:add') addArrived.resolve();
    if (ch === 'botImConnection:list') listArrived.resolve();
  });
  const concurrentAdd = winRace.call('botImConnection:add', [{
    botId: BOT_ID, channel: 'feishu', appId: 'cli_race', appSecret: 'sec_race', service: 'feishu',
  }]);
  const concurrentList = winRace.call('botImConnection:list');
  await Promise.all([addArrived.promise, listArrived.promise]);
  await setImmediate();
  assert.equal(f.personalProbes.length, 1);
  assert.equal(f.state.regionalControllerLive, 0);

  drainRelease.resolve();
  await takePromise;
  await f.winControl.handover('active', 'move', 2);
  await f.center.whenTeammatesReady();

  const [addRes, listRes] = await Promise.all([concurrentAdd, concurrentList]);
  assert.equal(addRes.status, 409);
  assert.match(String(addRes.body.error?.message), /IM_REGIONAL_HANDOVER_ACTIVE/);
  assert.equal(listRes.status, 409);
  assert.match(String(listRes.body.error?.message), /IM_REGIONAL_HANDOVER_ACTIVE/);
  assert.equal(f.personalProbes.length, 1);
  assert.equal(f.state.personalLive, 0);
  assert.equal(f.state.regionalControllerLive, 1);
  assert.equal(f.state.regionalTeamLive, 1);
  assert.equal(f.state.maxPersonalPlusTeam, 1);
});

test('regional control window disconnect drains in background and personal IM awaits confirmed close without follow-up regional request', async t => {
  const f = await createHandoffFixture(t, {});

  const first = await f.winPersonal.ok<{ connection: { id: string } }>('botImConnection:add', [{
    botId: BOT_ID, channel: 'feishu', appId: FEISHU_APP_ID, appSecret: FEISHU_SECRET, service: 'feishu',
  }]);
  await f.winPersonal.retire();

  await f.winControl.handover('take', 'move', 2);
  await f.winControl.handover('active', 'move', 2);
  await f.center.whenTeammatesReady();
  assert.equal(f.state.personalLive, 0);
  assert.equal(f.state.regionalControllerLive, 1);
  assert.equal(f.state.regionalTeamLive, 1);

  const stopEntered = Promise.withResolvers<void>();
  const stopRelease = Promise.withResolvers<void>();
  t.after(() => stopRelease.resolve());
  f.state.onRegionalStop = async () => {
    stopEntered.resolve();
    await stopRelease.promise;
  };

  f.winControl.stopStream();
  await stopEntered.promise;
  assert.equal(f.state.regionalControllerLive, 1);
  assert.equal(f.state.personalLive, 0);

  const winPersonalAfter = await f.openWindow();
  const removeArrived = Promise.withResolvers<void>();
  f.setOnPersonalCall(ch => { if (ch === 'botImConnection:remove') removeArrived.resolve(); });
  const removePromise = winPersonalAfter.ok<{ connections: Array<{ id: string }> }>('botImConnection:remove', [{ id: first.connection.id }]);
  await removeArrived.promise;
  await setImmediate();
  assert.equal(f.state.personalLive, 0);
  assert.equal(f.state.regionalControllerLive, 1);

  stopRelease.resolve();
  const removed = await removePromise;
  assert.equal(removed.connections.length, 0);
  assert.equal(f.state.regionalControllerLive, 0);
  assert.equal(f.state.regionalTeamLive, 0);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), false);

  const added = await winPersonalAfter.ok<{ connection: { id: string } }>('botImConnection:add', [{
    botId: BOT_ID, channel: 'feishu', appId: 'cli_after_bg_drain', appSecret: 'sec_after_bg_drain', service: 'feishu',
  }]);
  assert.ok(added.connection.id);
  assert.equal(f.state.personalLive, 1);
  assert.equal(f.state.regionalControllerLive, 0);
  assert.equal(f.state.maxPersonalPlusTeam, 1);
});

test('a drain that finishes while the regional claim is being granted still releases it for personal IM', async t => {
  let grant: (() => Promise<void>) | undefined;
  const f = await createHandoffFixture(t, {}, {
    async acquireHandoff(input) {
      const claim = await acquireRegionalImHandoff(input);
      await grant?.();
      return claim;
    },
  });
  await f.winPersonal.retire();
  let paused: Promise<void> | undefined;
  grant = async () => {
    grant = undefined;
    paused = f.center.pause();
    await Promise.race([paused, setImmediate()]);
  };

  await assert.rejects(f.winControl.handover('take', 'move', 2));
  assert.ok(paused, 'the hold landed during the claim grant');
  await paused;

  assert.equal(f.state.regionalControllerLive, 0);
  assert.equal(isRegionalImHandoffActive(f.profile, f.readOwnerStamp()), false);
  await prepareLocalImActivation(f.profile, f.readOwnerStamp());
  const winAfter = await f.openWindow();
  const added = await winAfter.ok<{ connection: { id: string } }>('botImConnection:add', [{
    botId: BOT_ID, channel: 'feishu', appId: 'cli_after_grant_drain', appSecret: 'sec_after_grant_drain', service: 'feishu',
  }]);
  assert.ok(added.connection.id);
  assert.equal(f.state.personalLive, 1);
});

test('a hold during the regional claim grant writes abort so Desktop reclaims after the hold is released', async t => {
  let grant: (() => Promise<void>) | undefined;
  const f = await createHandoffFixture(t, {}, {
    async acquireHandoff(input) {
      const claim = await acquireRegionalImHandoff(input);
      await grant?.();
      return claim;
    },
  });
  await f.winPersonal.retire();
  let paused: Promise<void> | undefined;
  grant = async () => {
    grant = undefined;
    f.state.held = true;
    f.state.generation++;
    paused = f.center.pause();
    await Promise.race([paused, setImmediate()]);
  };

  await assert.rejects(f.winControl.handover('take', 'move', 2));
  assert.ok(paused, 'the hold landed during the claim grant');
  await paused;
  f.state.held = false;
  f.center.resume();

  const reclaimed = await f.gate.reclaim('after-hold', 2);
  assert.equal(reclaimed.phase, 'active');
  assert.equal(reclaimed.epoch, 3);
  assert.equal(reclaimed.holder, 'desktop');
  assert.equal(f.gate.phase(), 'local');
});

test('closing the Host while an active regional session is held writes abort so Desktop reclaims', async t => {
  const f = await createHandoffFixture(t, {});
  await f.winControl.handover('take', 'move', 2);
  await f.winControl.handover('active', 'move', 2);
  await f.center.whenTeammatesReady();

  f.state.held = true;
  f.state.generation++;
  await f.center.pause();
  await f.center.close();
  f.state.held = false;

  const reclaimed = await f.gate.reclaim('after-host-close', 2);
  assert.equal(reclaimed.phase, 'active');
  assert.equal(reclaimed.epoch, 3);
  assert.equal(reclaimed.holder, 'desktop');
  assert.equal(f.gate.phase(), 'local');
});

test('closing the Host while held after losing authority with WRITER_STILL_RUNNING does not write abort', async t => {
  const f = await createHandoffFixture(t, {});
  await f.winControl.handover('take', 'move', 2);
  await f.winControl.handover('active', 'move', 2);
  await f.center.whenTeammatesReady();

  f.state.held = true;
  f.state.generation++;
  await f.center.pause();
  f.state.lostAuthorityError = new AdmissionError('WRITER_STILL_RUNNING');
  f.state.current = false;
  await f.center.close();
  f.state.current = true;
  f.state.lostAuthorityError = undefined;
  f.state.held = false;

  await assert.rejects(() => f.gate.reclaim('after-lost-authority-close', 2), /REGIONAL_IM_NOT_HELD/);
});

test('pausing a take handover after losing authority with WRITER_STILL_RUNNING does not write abort', async t => {
  let grant: (() => Promise<void>) | undefined;
  const f = await createHandoffFixture(t, {}, {
    async acquireHandoff(input) {
      const claim = await acquireRegionalImHandoff(input);
      await grant?.();
      return claim;
    },
  });
  await f.winPersonal.retire();
  let paused: Promise<void> | undefined;
  grant = async () => {
    grant = undefined;
    f.state.held = true;
    f.state.generation++;
    f.state.lostAuthorityError = new AdmissionError('WRITER_STILL_RUNNING');
    f.state.current = false;
    paused = f.center.pause();
    await Promise.race([paused, setImmediate()]);
  };

  await assert.rejects(f.winControl.handover('take', 'move', 2));
  assert.ok(paused, 'the hold landed during the claim grant');
  await paused;
  f.state.current = true;
  f.state.lostAuthorityError = undefined;
  f.state.held = false;
  f.center.resume();

  await assert.rejects(() => f.gate.reclaim('after-lost-authority-take-pause', 2), /REGIONAL_IM_NOT_HELD/);
});
