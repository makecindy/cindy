import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs, { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { readMailCard } from '@cindy/maker-shared/ghost-card-form';
import {
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_FAMILIES,
  hostIpcFingerprint,
  hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderView } from '@cindy/model-providers';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { GhostCardActionDispatcher } from '../../../desktop/src/main/cindy-brain/cardActionDispatch.js';
import { getGhostCard, upsertGhostCard } from '../../../desktop/src/main/cindy-brain/cardStoreDb.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { renderMailCard } from '../../../desktop/src/main/cindy-brain/mailCards.js';
import { announceHostWindowKey } from '../../../desktop/src/main/host-delegation.js';
import {
  installCardMailAttachmentPickerWindow,
  invokeCardActionWithMailPicker,
} from '../../../desktop/src/main/host-window-adapters/cardMailAttachmentWindowCore.js';
import { createHostWindowRoles } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { GhostPipeEventPush } from '../../../desktop/src/shared/ghost.js';
import { MODEL_CONNECTION_HEADER } from '../../../desktop/src/shared/officialModelPaging.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import {
  createWave4RuntimeOwners,
  createWave4WindowRegistrar,
  receiveHostWindowKey,
} from '../agent/wave4/runtimeOwners.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHeadlessPluginSandbox } from '../plugins/chromium-sandbox.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { wave4PluginInteraction } from './wave4-plugin-interaction.js';
import { hostAssemblySources } from './wiring/index.js';
import { createLiveRuntimePorts, createSessionControlAdmission } from './wiring/services.js';

const entries = HOST_IPC_FAMILIES['wave4-plugin-interaction'];
const lifetime = 'internal:document-lifetime';
const localModelRoute = {
  agentKind: 'codex' as const,
  providerId: 'provider-local',
  model: 'codex-local',
  effort: 'high',
  fastMode: false as const,
};
const localProviderViews = [{
  id: 'provider-local',
  name: 'Local Provider',
  source: 'user',
  connected: true,
  agents: ['codex'],
  routing: { codex: { enabled: true } },
  models: { codex: [{ id: 'codex-local', name: 'Local Codex', mode: 'chat', efforts: ['high'] }] },
}] as unknown as ProviderView[];

function launchPair() {
  const parent = Object.assign(new EventEmitter(), {
    connected: true,
    env: { CINDY_HOST_WINDOW_IPC: '1' },
    send(packet: object) { parent.emit('packet', packet); },
  });
  return parent as unknown as NodeJS.Process;
}

async function pairedKey(instanceId: string) {
  const host = launchPair();
  const desktop = launchPair();
  desktop.once('packet', packet => host.emit('message', packet));
  host.once('packet', () => announceHostWindowKey(
    { instanceId, baseUrl: 'http://127.0.0.1', token: randomUUID() },
    desktop,
  ));
  return receiveHostWindowKey(instanceId, host);
}

type PickerEvent = Parameters<typeof invokeCardActionWithMailPicker>[0];
type PickerWindow = NonNullable<ReturnType<NonNullable<Parameters<typeof installCardMailAttachmentPickerWindow>[0]>['window']>>;

interface CardEventRecord {
  key: string;
  event: GhostPipeEventPush & {
    callId?: string;
    spawnCallId?: string;
    actionId?: string;
    prompt?: string;
    clickId?: string;
    userActionToken?: string;
    mailAttachment?: { path: string; filename: string; bytes: number; sha256: string; contentId?: string };
    modelSelection?: unknown;
    formValues?: Record<string, string>;
    formChange?: boolean;
  };
}

async function createFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
  trace?.first.splice(0);

  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'plugin-card-action-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const priorAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    installCardMailAttachmentPickerWindow(undefined);
    if (priorAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = priorAppData;
    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      const sample = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
      assert.ok(sample && sample.first.some(ms => ms > 0), 'Expected positive slow-fs delay');
      context.diagnostic(`slow-fs seed=${sample.seed} positive=${sample.first.filter(ms => ms > 0).length} maxMs=${Math.max(...sample.first)}`);
    }
  });

  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'source');
  const filesDir = path.join(root, 'picked');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource, { recursive: true });
  await mkdir(filesDir, { recursive: true });

  const state = {
    held: false,
    generation: 0,
    leaseCurrent: true,
    routeAvailable: true,
    autoAck: true,
    mountCalls: 0,
    afterCardAction: undefined as ((channel: string, args: readonly unknown[]) => void | Promise<void>) | undefined,
  };

  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent: () => assert.ok(state.leaseCurrent),
    async verifyRetirement(dir) {
      return { profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);

  configureAppDataDir(root);
  configureUserDataDir(profile);
  const ownerId = `card-owner-${randomUUID().slice(0, 8)}`;
  configureHostOwner({ userDataDir: profile, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const db = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    admission: occupancy.admission,
  });
  const client = createDbClientForHandle(db);
  setCurrentDbClient(client, ownerId);
  t.after(async () => {
    clearCurrentDbClient(client);
    await client.dispose();
    db.db.close();
  });
  await mkdir(ownerScopedUserDataPath(), { recursive: true });

  const sessionId = randomUUID();
  db.db.prepare('INSERT INTO sessions(id,created_at,updated_at,remote_host_id) VALUES (?,1,1,?)').run(sessionId, null);

  const readOwner = getActiveDataOwnerPushStamp;
  const authority = {
    readOwnerStamp: readOwner,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: () => {
      if (state.held) throw new Error('[PRECONDITION_FAILED] Host profile is held for desktop');
      occupancy.admission!.assertCurrent();
    },
    profileHoldGeneration: () => state.generation,
  };
  configureGhostSnapshotProcess(createSnapshotProcess);

  const pkgPath = await writeTestCindyPackage(path.join(root, 'mail-card.cindy'), {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: 'mail-card-plugin',
    name: 'Mail Card Plugin',
    kind: 'chip',
    version: '1.0.0',
    entry: 'main.js',
    card: { actions: ['approve', 'choose-model'] },
    mail: true,
    tools: [{ name: 'noop', description: 'Noop', parameters: { type: 'object' } }],
  }, { 'main.js': 'export default {};\n' });

  async function bootHost() {
    const instanceId = `host-card-${randomUUID()}`;
    const manager = createHostGhostManager({ userDataDir: profile, ownerId, trustedSeedRoots: [] });
    t.after(() => manager.disposeNotificationIndex());

    let installedGhost = manager.listReadOnly().find(g => g.manifest.id === 'mail-card-plugin');
    if (!installedGhost) {
      const installed = await manager.install(pkgPath, { namespace: 'local', uiCapabilityApproved: true });
      assert.ok(!('rejection' in installed), JSON.stringify(installed));
      installedGhost = installed.ghost;
    }
    const ghostKey = installedGhostStoragePart(installedGhost);

    const credentials = await createPreparedLinuxCredentialStore({
      userDataDir: profile,
      keyPromise: Promise.resolve(randomBytes(16)),
    });

    const cardEvents: CardEventRecord[] = [];
    const cardEventWaiters: Array<() => void> = [];
    const pages = new Map<string, { send: (msg: unknown) => Promise<unknown> }>();
    const runtime = await createHostPluginRuntime({
      profileDir: profile,
      ownerId,
      manager,
      credentials,
      isProfileHeld: () => state.held,
      assertWritable: authority.assertWritable,
      getLoginEmail: () => 'fixture@example.test',
      getSession: id => (id === sessionId ? { id, instanceId: 'sess-1', agentKind: 'pi', workDir: null } as never : undefined),
      requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
      invalidateFileConfirmations() {},
      publish() {},
      modelRouteSources: () => ({
        localViews: async () => (state.routeAvailable ? localProviderViews : []),
        localAgents: () => (state.routeAvailable ? ['codex'] : []),
      }),
      appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
      createSandbox: sandboxPorts => {
        const inner = createHeadlessPluginSandbox(sandboxPorts);
        return {
          ...inner,
          adapter: {
            create(source) {
              const key = installedGhostStoragePart(source);
              let crash: () => void = () => {};
              pages.set(key, { send: message => sandboxPorts.send(source, message) });
              return {
                load: async () => {},
                destroy() { pages.delete(key); },
                crashForTest: () => crash(),
                onGone(cb) { crash = () => cb({ reason: 'crashed' }); },
              };
            },
          },
          acceptGatewayDelivery(key, message) {
            const event = message as CardEventRecord['event'];
            if (event.type === 'event' && event.name === 'card-action') {
              cardEvents.push({ key, event });
              for (const wake of cardEventWaiters.splice(0)) wake();
              if (state.autoAck && event.clickId) {
                const clickId = event.clickId;
                const callId = event.callId;
                queueMicrotask(() => {
                  void pages.get(key)?.send({
                    type: 'card-action-ack',
                    clickId,
                    callId,
                    status: 'done',
                  });
                });
              }
              return true;
            }
            return inner.acceptGatewayDelivery(key, message);
          },
        };
      },
    });
    t.after(() => runtime.close());
    await runtime.reconcile();

    const originalMount = runtime.mountCardDelivery;
    runtime.mountCardDelivery = ((factory: Parameters<typeof originalMount>[0]) => {
      state.mountCalls++;
      return originalMount(factory);
    }) as typeof runtime.mountCardDelivery;

    const invalidations = new Set<() => void>();
    const sessionControlAdmission = createSessionControlAdmission(
      occupancy.admission!,
      () => (isAppSessionBoundaryPending() ? null : readOwner()),
      listener => {
        invalidations.add(listener);
        return () => invalidations.delete(listener);
      },
    );
    assert.ok(sessionControlAdmission);
    t.after(() => sessionControlAdmission.dispose());

    let boundConfirmations!: ReturnType<typeof owners.bindConfirmations>;
    const owners = createWave4RuntimeOwners({
      ...authority,
      profileDir: profile,
      instanceId,
      admission: () => occupancy.admission,
      heldReason: () => (state.held ? 'held' : null),
      maker: () => null,
      orca: () => null,
      captureDocument: (req, lease) => boundConfirmations.captureDocument(req, readOwner, lease),
    });
    const rawConfirmations = createHostConfirmations({
      current: () => state.leaseCurrent,
      onRegistered: createWave4WindowRegistrar(owners.registerSessionWindow),
    });
    t.after(() => rawConfirmations.close());
    boundConfirmations = owners.bindConfirmations(rawConfirmations);
    const liveRuntime = createLiveRuntimePorts({
      lease: () => sessionControlAdmission.current() as ({ assertCurrent(): void; assertDeliveryCurrent(): void } | null),
      holdGeneration: () => state.generation,
      assertWritable: authority.assertWritable,
      device: () => null as never,
      memory: () => null,
      gateway: () => null,
      pluginRevision: () => (installedGhost!.approval.state === 'approved' ? installedGhost!.approval.revision ?? null : null),
      protection: () => null,
    });
    liveRuntime.beginStartup()({ credentials: credentials as never, current: () => state.leaseCurrent });
    t.after(() => liveRuntime.retire());

    const services = {
      ...liveRuntime.ports,
      account: { realm: 'global' as const },
      admission: occupancy.admission,
      sessionControlAdmission,
      agentGraph: { maker: { getSession: () => undefined, listAvailableAgents: () => ['codex'] } },
      captureWave4: owners.capture,
      currentGateway: () => null,
      hostLog: { warn: (message: string) => context.diagnostic(message) },
      hostWriteRefusal: () => (state.held ? 'held' : null),
      layout,
      listProviders: async () => ({ providers: localProviderViews }),
      plugins: runtime,
      profileDir: profile,
      runtime: { owner: ownerId },
      taskWriteAdmission: authority,
      generatedImages: {},
      hostAutoTitle: {},
      hostSessionStop: { ipc: {} },
      hostAuxiliaryModels: { ipc: {} },
      inputQueue: {},
      profileHolds: {},
      ownerBoundary: {},
      interactionBroker: {},
    };
    const startOwners = await owners.beginStartup();
    startOwners({ current: () => state.leaseCurrent, rotate: async () => assert.fail(), im: { official: () => null } });
    t.after(() => owners.retire());

    const assembly = createHostAssemblyContext(hostAssemblySources(services as never));
    const bound = wave4PluginInteraction.bind(assembly);
    const wrappedBindings = Object.fromEntries(Object.entries(bound).map(([channel, handler]) => [
      channel,
      async (args: readonly unknown[], request: Parameters<typeof handler>[1]) => {
        const result = await handler(args as unknown[], request);
        await state.afterCardAction?.(channel, args);
        return result;
      },
    ]));
    const ipcRoute = createHostIpcRoute({
      entries,
      instanceId,
      readOwnerStamp: readOwner,
      assertWritable: authority.assertWritable,
      bindings: wrappedBindings,
    });
    const serverToken = randomUUID();
    const server = createHostServer({
      token: serverToken,
      instanceId,
      ipcRoute,
      events: createEventHub(),
      isOwnerReady: () => true,
      nativeWindowPublicKey: await pairedKey(instanceId),
      readSessionOwnerStamp: readOwner,
      connectController(caller: string, send: (event: unknown) => boolean) {
        const stop = boundConfirmations.connect(caller, send as never);
        const register = stop.registerDocument;
        return Object.assign(stop, {
          registerDocument: (id: string, deliver: (event: unknown) => boolean) => {
            const stamp = readOwner();
            return stamp.dataOwnerId ? register(id, stamp, deliver as never) : null;
          },
        });
      },
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      server.closeAllConnections();
      return new Promise<void>(resolve => server.close(() => resolve()));
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    async function openWindow(role: 'main' | 'secondary') {
      const winOwner = readOwner();
      const streamObj = { instance: instanceId, owner: winOwner, id: randomUUID(), signal: new AbortController().signal };
      const headers = {
        authorization: `Bearer ${serverToken}`,
        'x-cindy-host-instance': instanceId,
        [MODEL_CONNECTION_HEADER]: streamObj.id,
        'x-cindy-host-owner': winOwner.dataOwnerId!,
        'x-cindy-host-owner-generation': String(winOwner.ownerGeneration),
      };
      const frame = {
        parent: null,
        detached: false,
        isDestroyed: () => false,
        send() {},
        url: `file:///index.html${role === 'secondary' ? '?secondaryWindow=1' : ''}`,
      };
      const sender = { mainFrame: frame, isDestroyed: () => false };
      const win = { webContents: sender, isDestroyed: () => false } as unknown as PickerWindow;
      const event = { sender, senderFrame: frame } as unknown as PickerEvent;
      const roles = createHostWindowRoles({
        main: () => (role === 'main' ? win : null),
        fromSender: () => win,
        secondary: () => role === 'secondary',
        trusted: candidate => candidate === win,
        shell: address => address === 'file:///index.html',
      });

      const ready = Promise.withResolvers<void>();
      const stream = startHostEventStream({
        confirmations: true,
        wallpaperProgress: { owner: readOwner, connection: () => streamObj, onReady: port => roles.ready(port) },
        open: (query, signal) => fetch(`${baseUrl}/events${query}`, { headers, signal }),
        onError: ready.reject,
        onEvent() {},
        onState(s) { if (s.status === 'connected') ready.resolve(); },
      });
      t.after(() => stream.stop());
      await ready.promise;

      const born = Date.now();
      const ts = born.toString(16).padStart(12, '0');
      const docId = `${ts.slice(0, 8)}-${ts.slice(8)}-7${randomUUID().slice(15)}`;
      const docAbort = new AbortController();
      roles.capture(event, { id: docId, abort: docAbort });
      const proof = roles.open(docId, docAbort.signal, streamObj, { ...winOwner, canEnterApp: true }, born, () => true);

      async function postIpc(channel: string, body: object) {
        const entry = entries.find(item => item.channel === channel);
        const response = await fetch(`${baseUrl}${hostIpcPath(channel)}`, {
          method: 'POST',
          headers: {
            ...headers,
            [HOST_IPC_CALLER_DOCUMENT_HEADER]: docId,
            'content-type': 'application/json',
            ...(entry ? { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) } : {}),
          },
          body: JSON.stringify({ ...body, owner: winOwner }),
        });
        return { status: response.status, body: await response.json() as Record<string, unknown> };
      }

      const opened = await postIpc(lifetime, { operation: 'open', born, windowBinding: proof?.metadata });
      assert.equal(opened.status, 200, JSON.stringify(opened.body));
      const ticket = opened.body.result as string;

      async function invokeRaw(channel: string, ...args: unknown[]) {
        return postIpc(channel, { args, documentTicket: ticket });
      }

      async function invokeActionThroughAdapter(...args: unknown[]) {
        return invokeCardActionWithMailPicker(
          event,
          { id: docId, signal: docAbort.signal },
          args,
          async envelope => {
            const reply = await postIpc('ghosts:card:action', { args: [envelope], documentTicket: ticket });
            if (reply.status !== 200 || reply.body.ok !== true) {
              const err = reply.body.error as { code?: string; message?: string } | undefined;
              const thrown = new Error(err?.message ?? `HTTP_${reply.status}`) as Error & { code?: string };
              thrown.code = err?.code ?? `HTTP_${reply.status}`;
              throw thrown;
            }
            return reply.body.result;
          },
        );
      }

      return {
        docId,
        win,
        frame,
        event,
        docAbort,
        invokeRaw,
        invokeActionThroughAdapter,
        renew: () => postIpc(lifetime, { operation: 'renew', ticket, sent: Date.now() }),
        retire: () => {
          docAbort.abort();
          return postIpc(lifetime, { operation: 'retire', ticket });
        },
        disconnect: () => {
          docAbort.abort();
          stream.stop();
        },
      };
    }

    function waitNextCardEvent(priorCount: number): Promise<CardEventRecord> {
      if (cardEvents.length > priorCount) return Promise.resolve(cardEvents[priorCount]!);
      return new Promise<CardEventRecord>((resolve, reject) => {
        const onAbort = () => reject(new Error('Aborted waiting for card event'));
        if (context.signal.aborted) {
          onAbort();
          return;
        }
        context.signal.addEventListener('abort', onAbort, { once: true });
        const check = () => {
          if (cardEvents.length > priorCount) {
            context.signal.removeEventListener('abort', onAbort);
            resolve(cardEvents[priorCount]!);
          } else {
            cardEventWaiters.push(check);
          }
        };
        cardEventWaiters.push(check);
      });
    }

    function pluginPage() {
      const page = pages.get(ghostKey);
      assert.ok(page, 'Expected running plugin page');
      return page;
    }

    async function sendFromPlugin(message: unknown) {
      return pluginPage().send(message);
    }

    async function sendAck(clickId: string, callId: string, status: 'accepted' | 'done' | 'rejected' = 'done') {
      return sendFromPlugin({ type: 'card-action-ack', clickId, callId, status });
    }

    async function shutdown() {
      boundConfirmations.close();
      await owners.retire();
      await runtime.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }

    return {
      ghostKey,
      runtime,
      cardEvents,
      openWindow,
      waitNextCardEvent,
      pluginPage,
      sendFromPlugin,
      sendAck,
      shutdown,
    };
  }

  async function saveCard(callId: string, ghostId: string, html: string) {
    await upsertGhostCard({ callId, ghostId, sessionId, html, height: 120, v: 1, updatedAt: Date.now() }, db.drizzle);
  }

  function makeMailCard(key: string, sendingLabel?: string) {
    const fields = [
      ...['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: `${name}-val` })),
      { name: 'attachmentItems', label: 'Attachments', value: '[]', kind: 'mail-attachments' as const },
    ];
    const html = renderMailCard({
      accountId: 'acc-1',
      draftId: 'draft-1',
      key,
      from: 'sender@example.test',
      fields,
      attachments: [],
      state: 'draft',
      status: 'Synced',
      sendLabel: 'Send',
      fromLabel: 'From',
      ...(sendingLabel ? { sendingLabel } : {}),
    });
    const values = Object.fromEntries(fields.map(field => [field.name, field.value]));
    return { html, values };
  }

  function usageEventCount(): number {
    const row = db.db.prepare("SELECT COUNT(*) AS count FROM plugin_usage_events WHERE entry_kind = 'card-action'").get() as { count: number };
    return row.count;
  }

  const host = await bootHost();
  return { root, filesDir, sessionId, state, host, bootHost, saveCard, makeMailCard, usageEventCount, readOwner };
}

test('ordinary card action, model-select route check, pending snapshot reuse and durable usage receipt deduplication', async t => {
  const f = await createFixture(t);
  const winA = await f.host.openWindow('main');
  const winB = await f.host.openWindow('secondary');
  const callId = `card-${randomUUID().slice(0, 8)}`;

  await f.saveCard(
    callId,
    f.host.ghostKey,
    '<button data-ghost-action="approve" data-ghost-pending-label="Approving">Approve</button>'
    + '<button data-ghost-action="choose-model" data-ghost-model-select="1">Run</button>',
  );

  f.state.autoAck = false;
  const beforeCount = f.host.cardEvents.length;
  const pendingAction = winA.invokeActionThroughAdapter(callId, 'approve', 'please run');
  const delivered = await f.host.waitNextCardEvent(beforeCount);
  assert.equal(delivered.event.callId, callId);
  assert.equal(delivered.event.actionId, 'approve');
  assert.equal(delivered.event.prompt, 'please run');
  assert.ok(delivered.event.userActionToken);
  assert.ok(delivered.event.clickId);

  const snap = await winB.invokeRaw('ghosts:card:pending-snapshot');
  assert.equal(snap.status, 200);
  const snapshotMap = snap.body.result as Record<string, { clickId: string; phase: string }>;
  assert.equal(snapshotMap[callId]?.clickId, delivered.event.clickId);
  assert.equal(snapshotMap[callId]?.phase, 'pending');
  assert.equal(f.state.mountCalls, 1, 'must reuse single mountCardDelivery across pending-snapshot and card:action');

  const concurrent = await winB.invokeActionThroughAdapter(callId, 'approve');
  assert.deepEqual(concurrent, { ok: false });

  await f.host.sendAck(delivered.event.clickId!, callId, 'accepted');
  assert.deepEqual(await pendingAction, { ok: true });
  assert.equal(f.usageEventCount(), 1);
  await f.host.sendAck(delivered.event.clickId!, callId, 'done');
  assert.equal(f.usageEventCount(), 1);

  f.state.autoAck = true;
  const modelOk = await winA.invokeActionThroughAdapter(callId, 'choose-model', undefined, undefined, false, localModelRoute);
  assert.deepEqual(modelOk, { ok: true });
  assert.equal(f.usageEventCount(), 2);

  f.state.routeAvailable = false;
  const modelDenied = await winA.invokeActionThroughAdapter(callId, 'choose-model', undefined, undefined, false, localModelRoute);
  assert.deepEqual(modelDenied, { ok: false });
  assert.equal(f.usageEventCount(), 2);
  assert.equal(f.state.mountCalls, 1);

  const count = f.host.cardEvents.length;
  await f.host.runtime.setEnabled(f.host.ghostKey, false);
  await assert.rejects(winB.invokeActionThroughAdapter(callId, 'approve', 'draft'), { code: 'DELIVERY_FAILED' });
  assert.equal(f.host.cardEvents.length, count);
});

for (const label of ['', 'Working']) test('a validated result card confirms an action without an ACK receipt: ' + (label || 'legacy'), async t => {
  const f = await createFixture(t);
  const win = await f.host.openWindow('main');
  const callId = randomUUID();
  const attr = label ? ` data-ghost-pending-label="${label}"` : '';
  await f.saveCard(callId, f.host.ghostKey, `<button data-ghost-action="show"${attr}>Show</button>`);
  f.state.autoAck = false;
  const action = win.invokeActionThroughAdapter(callId, 'show');
  const { event } = await f.host.waitNextCardEvent(0);
  assert.ok(event.spawnCallId && event.spawnCallId !== callId);
  const update = { type: 'card-update', callId: event.spawnCallId, html: '<p>Result</p>' };
  const page = f.host.pluginPage();
  assert.deepEqual(await page.send({ ...update, v: 9 }), { ok: false });
  const pending = await win.invokeRaw('ghosts:card:pending-snapshot');
  assert.ok(event.clickId);
  assert.equal((pending.body.result as Record<string, { clickId: string }>)[callId]?.clickId, event.clickId);
  assert.deepEqual(await page.send(update), { ok: true });
  await f.host.runtime.cards.flushWrites();
  assert.equal((await getGhostCard(event.spawnCallId))?.html, update.html);
  assert.deepEqual(await action, { ok: true });
  assert.deepEqual((await win.invokeRaw('ghosts:card:pending-snapshot')).body.result, {});
  assert.equal(f.host.cardEvents.length, 1);
  assert.equal(f.usageEventCount(), 0);
});

test('controlled mail attachment and inline image picker stage snapshots, deliver to plugin and record receipt once', async t => {
  const f = await createFixture(t);
  const winA = await f.host.openWindow('main');
  const callId = `mail-${randomUUID().slice(0, 8)}`;
  const mailKey = randomUUID();
  const { html, values } = f.makeMailCard(mailKey);
  await f.saveCard(callId, f.host.ghostKey, html);

  const docFile = path.join(f.filesDir, 'brief.txt');
  const pngFile = path.join(f.filesDir, 'hero.png');
  await writeFile(docFile, 'quarterly-brief-bytes');
  await writeFile(pngFile, 'fake-png-bytes');

  let chosen = docFile;
  const seenDialogs: Electron.OpenDialogOptions[] = [];
  installCardMailAttachmentPickerWindow({
    window: () => winA.win,
    owner: () => JSON.stringify([f.readOwner().dataOwnerId, f.readOwner().ownerGeneration]),
    dialog: {
      showOpenDialog: async (window, options) => {
        assert.equal(window, winA.win);
        seenDialogs.push(options);
        return { canceled: false, filePaths: [chosen] };
      },
    },
  });

  const attachResult = await winA.invokeActionThroughAdapter(callId, `mail:attach:${mailKey}`, undefined, values);
  assert.deepEqual(attachResult, { ok: true });
  assert.equal(seenDialogs.length, 1);
  assert.equal(seenDialogs[0]?.filters, undefined);
  const attachEvent = f.host.cardEvents.at(-1)!.event;
  assert.ok(attachEvent.mailAttachment);
  assert.equal(attachEvent.mailAttachment.filename, 'brief.txt');
  assert.equal(attachEvent.mailAttachment.sha256, createHash('sha256').update('quarterly-brief-bytes').digest('hex'));
  assert.equal(attachEvent.mailAttachment.contentId, undefined);
  assert.equal(await readFile(attachEvent.mailAttachment.path, 'utf8'), 'quarterly-brief-bytes');
  assert.equal(f.usageEventCount(), 1);

  chosen = pngFile;
  const inlineResult = await winA.invokeActionThroughAdapter(callId, `mail:image:${mailKey}`, undefined, values);
  assert.deepEqual(inlineResult, { ok: true });
  assert.equal(seenDialogs.length, 2);
  assert.ok(seenDialogs[1]?.filters?.[0]?.extensions.includes('png'));
  const inlineEvent = f.host.cardEvents.at(-1)!.event;
  assert.ok(inlineEvent.mailAttachment?.contentId);
  assert.equal(inlineEvent.mailAttachment?.filename, 'hero.png');
  assert.equal(await readFile(inlineEvent.mailAttachment!.path, 'utf8'), 'fake-png-bytes');
  assert.equal(f.usageEventCount(), 2);
});

test('a persisted draft addition completes one controlled pick without a click receipt', async t => {
  const f = await createFixture(t);
  const win = await f.host.openWindow('main');
  const key = randomUUID(), callId = 'mail-attachment';
  const { html, values } = f.makeMailCard(key);
  const draft = readMailCard(html)!;
  await f.saveCard(callId, f.host.ghostKey, html);
  const file = path.join(f.filesDir, 'brief.txt');
  await writeFile(file, 'test');
  installCardMailAttachmentPickerWindow({
    window: () => win.win,
    owner: () => JSON.stringify([f.readOwner().dataOwnerId, f.readOwner().ownerGeneration]),
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [file] }) },
  });
  f.state.autoAck = false;
  const pick = win.invokeActionThroughAdapter(callId, `mail:attach:${key}`, undefined, values);
  const { event } = await f.host.waitNextCardEvent(0);
  const added = { key: 'new', filename: 'brief.txt', bytes: 4 };
  const publish = async (items: typeof added[]) => {
    const fields = draft.fields.map(field => field.kind === 'mail-attachments'
      ? { ...field, value: JSON.stringify(items) } : field);
    const update = { ...draft, fields, attachments: items.map(item => item.filename) };
    assert.deepEqual(await f.host.sendFromPlugin({ type: 'mail-draft-update', callId, draft: update }), { ok: true });
  };
  await publish([]);
  await publish([{ ...added, filename: 'other.txt' }]);
  await publish([{ ...added, bytes: 5 }]);
  const pending = await win.invokeRaw('ghosts:card:pending-snapshot');
  assert.equal((pending.body.result as Record<string, { clickId: string }>)[callId]?.clickId, event.clickId);
  await publish([added]);
  const saved = await getGhostCard(callId);
  assert.deepEqual(readMailCard(saved!.html)?.attachments, ['brief.txt']);
  assert.deepEqual(await pick, { ok: true });
  assert.deepEqual((await win.invokeRaw('ghosts:card:pending-snapshot')).body.result, {});
  assert.deepEqual(await f.host.sendAck(event.clickId!, callId), { ok: false });
  assert.equal(f.usageEventCount(), 0);
  assert.equal(f.host.cardEvents.length, 1);
});

test('explicit cancel and window retire/disconnect revoke mail-pick tickets with zero staging or delivery', async t => {
  const f = await createFixture(t);
  const winA = await f.host.openWindow('main');
  const winB = await f.host.openWindow('secondary');
  const callId = `mail-cancel-${randomUUID().slice(0, 8)}`;
  const mailKey = randomUUID();
  const { html, values } = f.makeMailCard(mailKey);
  await f.saveCard(callId, f.host.ghostKey, html);

  const file = path.join(f.filesDir, 'cancel.txt');
  await writeFile(file, 'never-sent');

  installCardMailAttachmentPickerWindow({
    window: () => winA.win,
    owner: () => JSON.stringify([f.readOwner().dataOwnerId, f.readOwner().ownerGeneration]),
    dialog: {
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    },
  });

  const cancelRes = await winA.invokeActionThroughAdapter(callId, `mail:attach:${mailKey}`, undefined, values);
  assert.deepEqual(cancelRes, { ok: true });
  assert.equal(f.host.cardEvents.length, 0);
  assert.equal(f.usageEventCount(), 0);

  const begin = await winA.invokeRaw('ghosts:card:action', {
    phase: 'begin-mail-pick',
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  assert.equal(begin.status, 200, JSON.stringify(begin.body));
  const { ticket } = begin.body.result as { ticket: string; inline: boolean };

  const cancelled = await winA.invokeRaw('ghosts:card:action', { phase: 'cancel-mail-pick', ticket });
  assert.equal(cancelled.status, 200);

  const stat = fs.lstatSync(file, { bigint: true });
  const replayAfterCancel = await winA.invokeRaw('ghosts:card:action', {
    phase: 'commit-mail-pick',
    ticket,
    selection: {
      document: winA.docId,
      file,
      dev: String(stat.dev),
      ino: String(stat.ino),
      ctime: String(stat.ctimeNs),
      size: String(stat.size),
    },
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  assert.notEqual(replayAfterCancel.status, 200);
  assert.equal(f.host.cardEvents.length, 0);

  const beginRetire = await winB.invokeRaw('ghosts:card:action', {
    phase: 'begin-mail-pick',
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  assert.equal(beginRetire.status, 200);
  const { ticket: retireTicket } = beginRetire.body.result as { ticket: string };
  assert.equal((await winB.retire()).status, 200);

  const afterRetire = await winB.invokeRaw('ghosts:card:action', {
    phase: 'commit-mail-pick',
    ticket: retireTicket,
    selection: {
      document: winB.docId,
      file,
      dev: String(stat.dev),
      ino: String(stat.ino),
      ctime: String(stat.ctimeNs),
      size: String(stat.size),
    },
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  assert.notEqual(afterRetire.status, 200);
  assert.equal(f.host.cardEvents.length, 0);

  const winC = await f.host.openWindow('secondary');
  const beginDisconnect = await winC.invokeRaw('ghosts:card:action', {
    phase: 'begin-mail-pick',
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  assert.equal(beginDisconnect.status, 200);
  const { ticket: disconnectTicket } = beginDisconnect.body.result as { ticket: string };
  winC.disconnect();
  const afterDisconnect = await winC.invokeRaw('ghosts:card:action', {
    phase: 'commit-mail-pick',
    ticket: disconnectTicket,
    selection: {
      document: winC.docId,
      file,
      dev: String(stat.dev),
      ino: String(stat.ino),
      ctime: String(stat.ctimeNs),
      size: String(stat.size),
    },
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  assert.notEqual(afterDisconnect.status, 200);
  assert.equal(f.host.cardEvents.length, 0);
});

test('forbids arbitrary path substitution, cross-window ticket theft, symlink/non-image bypass and TOCTOU tampering', async t => {
  const f = await createFixture(t);
  const winA = await f.host.openWindow('main');
  const winB = await f.host.openWindow('secondary');
  const callId = `mail-sec-${randomUUID().slice(0, 8)}`;
  const mailKey = randomUUID();
  const { html, values } = f.makeMailCard(mailKey);
  await f.saveCard(callId, f.host.ghostKey, html);

  const secretFile = path.join(f.filesDir, 'secret.txt');
  const linkFile = path.join(f.filesDir, 'link.txt');
  await writeFile(secretFile, 'top-secret');
  await symlink(secretFile, linkFile);
  const stat = fs.lstatSync(secretFile, { bigint: true });
  const rawSelection = {
    document: winA.docId,
    file: secretFile,
    dev: String(stat.dev),
    ino: String(stat.ino),
    ctime: String(stat.ctimeNs),
    size: String(stat.size),
  };

  await assert.rejects(
    () => winA.invokeActionThroughAdapter({ phase: 'commit-mail-pick', ticket: randomUUID(), selection: rawSelection }),
    (err: unknown) => err instanceof Error && err.message.includes('Invalid card action'),
  );

  const directBypass = await winA.invokeRaw('ghosts:card:action', {
    phase: 'dispatch',
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  assert.equal(directBypass.status, 200);
  assert.deepEqual(directBypass.body.result, { ok: false });
  assert.equal(f.host.cardEvents.length, 0);

  const forgedTicket = await winA.invokeRaw('ghosts:card:action', {
    phase: 'commit-mail-pick',
    ticket: randomUUID(),
    selection: rawSelection,
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  assert.notEqual(forgedTicket.status, 200);
  assert.equal(f.host.cardEvents.length, 0);

  const beginA = await winA.invokeRaw('ghosts:card:action', {
    phase: 'begin-mail-pick',
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  assert.equal(beginA.status, 200);
  const { ticket: ticketA } = beginA.body.result as { ticket: string };

  const crossCommit = await winB.invokeRaw('ghosts:card:action', {
    phase: 'commit-mail-pick',
    ticket: ticketA,
    selection: { ...rawSelection, document: winB.docId },
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  assert.notEqual(crossCommit.status, 200);

  const crossCancel = await winB.invokeRaw('ghosts:card:action', {
    phase: 'cancel-mail-pick',
    ticket: ticketA,
  });
  assert.notEqual(crossCancel.status, 200);

  const symlinkReject = await winA.invokeRaw('ghosts:card:action', {
    phase: 'commit-mail-pick',
    ticket: ticketA,
    selection: { ...rawSelection, file: linkFile },
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  assert.notEqual(symlinkReject.status, 200);
  assert.equal(f.host.cardEvents.length, 0);

  const beginImage = await winA.invokeRaw('ghosts:card:action', {
    phase: 'begin-mail-pick',
    callId,
    actionId: `mail:image:${mailKey}`,
    formValues: values,
  });
  assert.equal(beginImage.status, 200);
  const { ticket: imgTicket } = beginImage.body.result as { ticket: string };
  const wrongExt = await winA.invokeRaw('ghosts:card:action', {
    phase: 'commit-mail-pick',
    ticket: imgTicket,
    selection: rawSelection,
    callId,
    actionId: `mail:image:${mailKey}`,
    formValues: values,
  });
  assert.notEqual(wrongExt.status, 200);

  const tamperFile = path.join(f.filesDir, 'tamper.txt');
  await writeFile(tamperFile, 'original');
  installCardMailAttachmentPickerWindow({
    window: () => winA.win,
    owner: () => JSON.stringify([f.readOwner().dataOwnerId, f.readOwner().ownerGeneration]),
    dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [tamperFile] }),
    },
  });
  const beginTamper = await winA.invokeRaw('ghosts:card:action', {
    phase: 'begin-mail-pick',
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  const { ticket: tamperTicket } = beginTamper.body.result as { ticket: string };
  const beforeStat = fs.lstatSync(tamperFile, { bigint: true });
  await writeFile(tamperFile, 'tampered-longer-content');
  const tamperCommit = await winA.invokeRaw('ghosts:card:action', {
    phase: 'commit-mail-pick',
    ticket: tamperTicket,
    selection: {
      document: winA.docId,
      file: tamperFile,
      dev: String(beforeStat.dev),
      ino: String(beforeStat.ino),
      ctime: String(beforeStat.ctimeNs),
      size: String(beforeStat.size),
    },
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  assert.notEqual(tamperCommit.status, 200);
  assert.equal(f.host.cardEvents.length, 0);
  assert.equal(f.usageEventCount(), 0);
});

test('profile hold, hold-generation recovery, post-ACK delivery across hold and Host restart enforce fail-closed boundaries', async t => {
  const f = await createFixture(t);
  const winA = await f.host.openWindow('main');
  const callId = `mail-hold-${randomUUID().slice(0, 8)}`;
  const mailKey = randomUUID();
  const { html, values } = f.makeMailCard(mailKey);
  await f.saveCard(callId, f.host.ghostKey, html);

  const file = path.join(f.filesDir, 'hold.txt');
  await writeFile(file, 'hold-bytes');
  const stat = fs.lstatSync(file, { bigint: true });
  const selection = {
    document: winA.docId,
    file,
    dev: String(stat.dev),
    ino: String(stat.ino),
    ctime: String(stat.ctimeNs),
    size: String(stat.size),
  };

  const beginHold = await winA.invokeRaw('ghosts:card:action', {
    phase: 'begin-mail-pick',
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  assert.equal(beginHold.status, 200);
  const { ticket: heldTicket } = beginHold.body.result as { ticket: string };

  f.state.held = true;
  f.state.generation++;
  const whileHeld = await winA.invokeRaw('ghosts:card:action', {
    phase: 'commit-mail-pick',
    ticket: heldTicket,
    selection,
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  assert.notEqual(whileHeld.status, 200);
  assert.equal(f.host.cardEvents.length, 0);

  f.state.held = false;
  const staleAfterRelease = await winA.invokeRaw('ghosts:card:action', {
    phase: 'commit-mail-pick',
    ticket: heldTicket,
    selection,
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  assert.notEqual(staleAfterRelease.status, 200);
  assert.equal(f.host.cardEvents.length, 0);

  installCardMailAttachmentPickerWindow({
    window: () => winA.win,
    owner: () => JSON.stringify([f.readOwner().dataOwnerId, f.readOwner().ownerGeneration]),
    dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [file] }),
    },
  });
  f.state.afterCardAction = (channel, args) => {
    const env = args[0] as { phase?: string } | undefined;
    if (channel === 'ghosts:card:action' && env?.phase === 'commit-mail-pick') {
      f.state.held = true;
      f.state.generation++;
    }
  };
  const committedAcrossHold = await winA.invokeActionThroughAdapter(callId, `mail:attach:${mailKey}`, undefined, values);
  assert.deepEqual(committedAcrossHold, { ok: true });
  assert.equal(f.host.cardEvents.length, 1);
  assert.equal(f.usageEventCount(), 1);
  f.state.afterCardAction = undefined;
  f.state.held = false;

  const beginRestart = await winA.invokeRaw('ghosts:card:action', {
    phase: 'begin-mail-pick',
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  assert.equal(beginRestart.status, 200);
  const { ticket: preRestartTicket } = beginRestart.body.result as { ticket: string };

  await f.host.shutdown();
  const restarted = await f.bootHost();
  const winFresh = await restarted.openWindow('main');
  const afterRestart = await winFresh.invokeRaw('ghosts:card:action', {
    phase: 'commit-mail-pick',
    ticket: preRestartTicket,
    selection: { ...selection, document: winFresh.docId },
    callId,
    actionId: `mail:attach:${mailKey}`,
    formValues: values,
  });
  assert.notEqual(afterRestart.status, 200);
  assert.equal(restarted.cardEvents.length, 0);
  assert.equal(f.usageEventCount(), 1);
});

test('concurrent draft cards in the same window keep their own selected file, content and receipt when interleaved', async t => {
  const f = await createFixture(t);
  const win = await f.host.openWindow('main');

  const specs = [
    { id: 'first', fileName: 'first.txt', body: 'first-draft-payload', kind: 'attach' as const },
    { id: 'second', fileName: 'second.txt', body: 'second-draft-payload', kind: 'attach' as const },
    { id: 'inline', fileName: 'inline.png', body: 'inline-image-payload', kind: 'image' as const },
    { id: 'plain', fileName: 'plain.txt', body: 'plain-attach-payload', kind: 'attach' as const },
  ];
  const cards = await Promise.all(specs.map(async spec => {
    const key = randomUUID();
    const { html, values } = f.makeMailCard(key);
    const callId = `mail-${spec.id}`;
    const file = path.join(f.filesDir, spec.fileName);
    await f.saveCard(callId, f.host.ghostKey, html.replaceAll('draft-1', `draft-${spec.id}`));
    await writeFile(file, spec.body);
    return { ...spec, callId, file, values, actionId: `mail:${spec.kind}:${key}` };
  }));

  let dialogQueue = [cards[0]!.file, cards[1]!.file];
  installCardMailAttachmentPickerWindow({
    window: () => win.win,
    owner: () => JSON.stringify([f.readOwner().dataOwnerId, f.readOwner().ownerGeneration]),
    dialog: {
      showOpenDialog: async () => {
        const nextFile = dialogQueue.shift();
        assert.ok(nextFile, 'Expected queued picker file');
        return { canceled: false, filePaths: [nextFile] };
      },
    },
  });

  const firstPaused = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const inlinePaused = Promise.withResolvers<void>();
  const releaseInline = Promise.withResolvers<void>();
  t.after(() => {
    releaseFirst.resolve();
    releaseInline.resolve();
  });

  const originalDispatch = GhostCardActionDispatcher.prototype.dispatch;
  t.mock.method(GhostCardActionDispatcher.prototype, 'dispatch', function (
    this: GhostCardActionDispatcher,
    ...args: Parameters<typeof originalDispatch>
  ) {
    const callId = args[0];
    const deps = Reflect.get(this, 'deps') as { resolvePersistedCard: (id: string) => Promise<unknown> };
    if (callId === cards[0]!.callId) {
      const read = deps.resolvePersistedCard;
      let pausedOnce = false;
      deps.resolvePersistedCard = async id => {
        const record = await read(id);
        if (!pausedOnce) {
          pausedOnce = true;
          firstPaused.resolve();
          await releaseFirst.promise;
        }
        return record;
      };
    } else if (callId === cards[2]!.callId) {
      const read = deps.resolvePersistedCard;
      let pausedOnce = false;
      deps.resolvePersistedCard = async id => {
        const record = await read(id);
        if (!pausedOnce) {
          pausedOnce = true;
          inlinePaused.resolve();
          await releaseInline.promise;
        }
        return record;
      };
    }
    return originalDispatch.apply(this, args);
  });

  const firstPromise = win.invokeActionThroughAdapter(cards[0]!.callId, cards[0]!.actionId, undefined, cards[0]!.values);
  await Promise.race([
    firstPaused.promise,
    firstPromise.then(res => assert.fail(`first action settled before pausing: ${JSON.stringify(res)}`)),
  ]);
  const secondResult = await win.invokeActionThroughAdapter(cards[1]!.callId, cards[1]!.actionId, undefined, cards[1]!.values);
  assert.deepEqual(secondResult, { ok: true });
  releaseFirst.resolve();
  const firstResult = await firstPromise;
  assert.deepEqual(firstResult, { ok: true });

  assert.equal(f.host.cardEvents.length, 2);
  assert.equal(f.host.cardEvents[0]!.event.callId, cards[1]!.callId);
  assert.equal(f.host.cardEvents[1]!.event.callId, cards[0]!.callId);
  for (const card of [cards[0]!, cards[1]!]) {
    const delivered = f.host.cardEvents.find(item => item.event.callId === card.callId)?.event;
    assert.ok(delivered?.mailAttachment, `Expected delivered attachment for ${card.callId}`);
    assert.equal(delivered.mailAttachment.filename, card.fileName);
    assert.equal(delivered.mailAttachment.sha256, createHash('sha256').update(card.body).digest('hex'));
    assert.equal(await readFile(delivered.mailAttachment.path, 'utf8'), card.body);
    assert.ok(delivered.clickId);
  }
  assert.notEqual(f.host.cardEvents[0]!.event.clickId, f.host.cardEvents[1]!.event.clickId);
  assert.equal(f.usageEventCount(), 2);

  dialogQueue = [cards[2]!.file, cards[3]!.file];
  const inlinePromise = win.invokeActionThroughAdapter(cards[2]!.callId, cards[2]!.actionId, undefined, cards[2]!.values);
  await Promise.race([
    inlinePaused.promise,
    inlinePromise.then(res => assert.fail(`inline action settled before pausing: ${JSON.stringify(res)}`)),
  ]);
  const plainResult = await win.invokeActionThroughAdapter(cards[3]!.callId, cards[3]!.actionId, undefined, cards[3]!.values);
  assert.deepEqual(plainResult, { ok: true });
  releaseInline.resolve();
  const inlineResult = await inlinePromise;
  assert.deepEqual(inlineResult, { ok: true });

  const deliveredPlain = f.host.cardEvents.find(item => item.event.callId === cards[3]!.callId)?.event;
  const deliveredInline = f.host.cardEvents.find(item => item.event.callId === cards[2]!.callId)?.event;
  assert.equal(deliveredPlain?.mailAttachment?.filename, 'plain.txt');
  assert.equal(deliveredPlain?.mailAttachment?.contentId, undefined);
  assert.equal(await readFile(deliveredPlain!.mailAttachment!.path, 'utf8'), 'plain-attach-payload');
  assert.equal(deliveredInline?.mailAttachment?.filename, 'inline.png');
  assert.ok(deliveredInline?.mailAttachment?.contentId);
  assert.equal(await readFile(deliveredInline!.mailAttachment!.path, 'utf8'), 'inline-image-payload');
  assert.equal(f.usageEventCount(), 4);
  assert.equal(f.state.mountCalls, 1);
});

test('concurrent sibling cancel, tamper rejection and purpose mismatch isolate cleanup to own authorization', async t => {
  const f = await createFixture(t);
  const win = await f.host.openWindow('main');

  async function makeDraft(suffix: string, fileName: string, body: string) {
    const key = randomUUID();
    const { html, values } = f.makeMailCard(key);
    const callId = `mail-${suffix}`;
    const file = path.join(f.filesDir, fileName);
    await f.saveCard(callId, f.host.ghostKey, html.replaceAll('draft-1', `draft-${suffix}`));
    await writeFile(file, body);
    return { callId, file, fileName, body, values, actionId: `mail:attach:${key}` };
  }

  const cancelA = await makeDraft('cancel-a', 'cancel-a.txt', 'cancel-a-bytes');
  const keepB = await makeDraft('keep-b', 'keep-b.txt', 'keep-b-bytes');
  const beginA = await win.invokeRaw('ghosts:card:action', {
    phase: 'begin-mail-pick',
    callId: cancelA.callId,
    actionId: cancelA.actionId,
    formValues: cancelA.values,
  });
  const beginB = await win.invokeRaw('ghosts:card:action', {
    phase: 'begin-mail-pick',
    callId: keepB.callId,
    actionId: keepB.actionId,
    formValues: keepB.values,
  });
  assert.equal(beginA.status, 200);
  assert.equal(beginB.status, 200);
  const ticketA = (beginA.body.result as { ticket: string }).ticket;
  const ticketB = (beginB.body.result as { ticket: string }).ticket;
  assert.equal((await win.invokeRaw('ghosts:card:action', { phase: 'cancel-mail-pick', ticket: ticketA })).status, 200);

  const statB = fs.lstatSync(keepB.file, { bigint: true });
  const commitB = await win.invokeRaw('ghosts:card:action', {
    phase: 'commit-mail-pick',
    ticket: ticketB,
    selection: {
      document: win.docId,
      file: keepB.file,
      dev: String(statB.dev),
      ino: String(statB.ino),
      ctime: String(statB.ctimeNs),
      size: String(statB.size),
    },
    callId: keepB.callId,
    actionId: keepB.actionId,
    formValues: keepB.values,
  });
  assert.equal(commitB.status, 200);
  assert.deepEqual(commitB.body.result, { ok: true });
  assert.equal(f.host.cardEvents.length, 1);
  assert.equal(f.host.cardEvents[0]!.event.callId, keepB.callId);
  assert.equal(f.host.cardEvents[0]!.event.mailAttachment?.filename, keepB.fileName);
  assert.equal(await readFile(f.host.cardEvents[0]!.event.mailAttachment!.path, 'utf8'), keepB.body);
  assert.equal(f.usageEventCount(), 1);

  const tamperA = await makeDraft('tamper-a', 'tamper-a.txt', 'tamper-a-orig');
  const okB = await makeDraft('ok-b', 'ok-b.txt', 'ok-b-payload');
  const purposeC = await makeDraft('purpose-c', 'purpose-c.txt', 'purpose-c-bytes');

  const tamperPaused = Promise.withResolvers<void>();
  const releaseTamper = Promise.withResolvers<void>();
  t.after(() => releaseTamper.resolve());

  let dialogFiles = [tamperA.file, okB.file, purposeC.file];
  installCardMailAttachmentPickerWindow({
    window: () => win.win,
    owner: () => JSON.stringify([f.readOwner().dataOwnerId, f.readOwner().ownerGeneration]),
    dialog: {
      showOpenDialog: async () => {
        const nextFile = dialogFiles.shift();
        assert.ok(nextFile);
        return { canceled: false, filePaths: [nextFile] };
      },
    },
  });

  const originalDispatch = GhostCardActionDispatcher.prototype.dispatch;
  t.mock.method(GhostCardActionDispatcher.prototype, 'dispatch', function (
    this: GhostCardActionDispatcher,
    ...args: Parameters<typeof originalDispatch>
  ) {
    const callId = args[0];
    const deps = Reflect.get(this, 'deps') as {
      resolvePersistedCard: (id: string) => Promise<unknown>;
      pickMailAttachment?: (inline: boolean, sessionId: string) => Promise<unknown>;
    };
    if (callId === tamperA.callId) {
      const read = deps.resolvePersistedCard;
      let pausedOnce = false;
      deps.resolvePersistedCard = async id => {
        const record = await read(id);
        if (!pausedOnce) {
          pausedOnce = true;
          tamperPaused.resolve();
          await releaseTamper.promise;
        }
        return record;
      };
    } else if (callId === purposeC.callId && deps.pickMailAttachment) {
      const realPick = deps.pickMailAttachment;
      deps.pickMailAttachment = (_inline, sessionId) => realPick(true, sessionId);
    }
    return originalDispatch.apply(this, args);
  });

  const tamperPromise = win.invokeActionThroughAdapter(tamperA.callId, tamperA.actionId, undefined, tamperA.values);
  await Promise.race([
    tamperPaused.promise,
    tamperPromise.then(res => assert.fail(`tamper action settled before pausing: ${JSON.stringify(res)}`)),
  ]);
  await writeFile(tamperA.file, 'tamper-a-modified-after-selection');
  const okBResult = await win.invokeActionThroughAdapter(okB.callId, okB.actionId, undefined, okB.values);
  assert.deepEqual(okBResult, { ok: true });
  releaseTamper.resolve();
  const tamperResult = await tamperPromise;
  assert.deepEqual(tamperResult, { ok: false });

  const deliveredOkB = f.host.cardEvents.find(item => item.event.callId === okB.callId)?.event;
  assert.ok(deliveredOkB?.mailAttachment);
  assert.equal(deliveredOkB.mailAttachment.filename, okB.fileName);
  assert.equal(await readFile(deliveredOkB.mailAttachment.path, 'utf8'), okB.body);
  assert.equal(f.host.cardEvents.some(item => item.event.callId === tamperA.callId), false);
  assert.equal(f.usageEventCount(), 2);

  const purposeResult = await win.invokeActionThroughAdapter(purposeC.callId, purposeC.actionId, undefined, purposeC.values);
  assert.deepEqual(purposeResult, { ok: false });
  assert.equal(f.host.cardEvents.some(item => item.event.callId === purposeC.callId), false);
  assert.equal(f.usageEventCount(), 2);
  assert.equal(f.state.mountCalls, 1);
});

test('a ticket begun for one draft card never commits another card, and a lost receipt is never resent or double counted', async t => {
  const f = await createFixture(t);
  const win = await f.host.openWindow('main');

  async function makeDraft(suffix: string, body: string) {
    const key = randomUUID();
    const { html, values } = f.makeMailCard(key);
    const callId = `mail-${suffix}`;
    const file = path.join(f.filesDir, `${suffix}.txt`);
    await f.saveCard(callId, f.host.ghostKey, html.replaceAll('draft-1', `draft-${suffix}`));
    await writeFile(file, body);
    return { callId, file, body, values, actionId: `mail:attach:${key}` };
  }
  function selectionFor(file: string, document: string) {
    const stat = fs.lstatSync(file, { bigint: true });
    return { document, file, dev: String(stat.dev), ino: String(stat.ino), ctime: String(stat.ctimeNs), size: String(stat.size) };
  }
  async function begin(card: { callId: string; actionId: string; values: Record<string, string> }, target = win) {
    const reply = await target.invokeRaw('ghosts:card:action', {
      phase: 'begin-mail-pick',
      callId: card.callId,
      actionId: card.actionId,
      formValues: card.values,
    });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return (reply.body.result as { ticket: string }).ticket;
  }
  function commit(
    ticket: string,
    card: { callId: string; actionId: string; values: Record<string, string> },
    file: string,
    target = win,
  ) {
    return target.invokeRaw('ghosts:card:action', {
      phase: 'commit-mail-pick',
      ticket,
      selection: selectionFor(file, target.docId),
      callId: card.callId,
      actionId: card.actionId,
      formValues: card.values,
    });
  }

  const cardA = await makeDraft('cross-a', 'cross-a-bytes');
  const cardB = await makeDraft('cross-b', 'cross-b-bytes');
  const ticketB = await begin(cardB);
  const ticketA = await begin(cardA);

  const crossCard = await commit(ticketA, cardB, cardB.file);
  assert.notEqual(crossCard.status, 200);
  assert.equal(f.host.cardEvents.length, 0);
  const reusedAfterCross = await commit(ticketA, cardA, cardA.file);
  assert.notEqual(reusedAfterCross.status, 200);
  assert.equal(f.host.cardEvents.length, 0);

  const ownB = await commit(ticketB, cardB, cardB.file);
  assert.equal(ownB.status, 200, JSON.stringify(ownB.body));
  assert.deepEqual(ownB.body.result, { ok: true });
  assert.equal(f.host.cardEvents.length, 1);
  assert.equal(f.host.cardEvents[0]!.event.callId, cardB.callId);
  assert.equal(await readFile(f.host.cardEvents[0]!.event.mailAttachment!.path, 'utf8'), cardB.body);
  assert.equal(f.host.cardEvents.some(item => item.event.callId === cardA.callId), false);
  assert.equal(f.usageEventCount(), 1);

  f.state.autoAck = false;
  const cardC = await makeDraft('lost-c', 'lost-c-bytes');
  const ticketC = await begin(cardC);
  const before = f.host.cardEvents.length;
  const pendingC = commit(ticketC, cardC, cardC.file);
  const deliveredC = await f.host.waitNextCardEvent(before);
  assert.equal(deliveredC.event.callId, cardC.callId);
  assert.ok(deliveredC.event.clickId);

  const replayedCommit = await commit(ticketC, cardC, cardC.file);
  assert.notEqual(replayedCommit.status, 200);
  const replayedTicket = await begin(cardC);
  assert.equal(f.host.cardEvents.length, before + 1, 'beginning another pick never resends the pending one');
  const cancelled = await win.invokeRaw('ghosts:card:action', { phase: 'cancel-mail-pick', ticket: replayedTicket });
  assert.equal(cancelled.status, 200);
  assert.equal(f.host.cardEvents.length, before + 1);
  assert.equal(f.usageEventCount(), 1);

  await f.host.sendAck(deliveredC.event.clickId!, cardC.callId, 'accepted');
  const settledC = await pendingC;
  assert.equal(settledC.status, 200, JSON.stringify(settledC.body));
  assert.deepEqual(settledC.body.result, { ok: true });
  assert.equal(f.usageEventCount(), 2);
  await f.host.sendAck(deliveredC.event.clickId!, cardC.callId, 'done');
  await f.host.sendAck(deliveredC.event.clickId!, cardC.callId, 'done');
  assert.equal(f.usageEventCount(), 2);
  assert.equal(f.host.cardEvents.filter(item => item.event.callId === cardC.callId).length, 1);

  const cardD = await makeDraft('lost-d', 'lost-d-bytes');
  const ticketD = await begin(cardD);
  const beforeD = f.host.cardEvents.length;
  const pendingD = commit(ticketD, cardD, cardD.file).catch((error: unknown) => error);
  const deliveredD = await f.host.waitNextCardEvent(beforeD);
  assert.equal(deliveredD.event.callId, cardD.callId);
  await f.host.shutdown();
  await pendingD;
  assert.equal(f.usageEventCount(), 2);

  f.state.autoAck = true;
  const restarted = await f.bootHost();
  const fresh = await restarted.openWindow('main');
  const staleD = await commit(ticketD, cardD, cardD.file, fresh);
  assert.notEqual(staleD.status, 200);
  assert.equal(restarted.cardEvents.length, 0);
  assert.equal(f.usageEventCount(), 2);

  installCardMailAttachmentPickerWindow({
    window: () => fresh.win,
    owner: () => JSON.stringify([f.readOwner().dataOwnerId, f.readOwner().ownerGeneration]),
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [cardD.file] }) },
  });
  const retriedD = await fresh.invokeActionThroughAdapter(cardD.callId, cardD.actionId, undefined, cardD.values);
  assert.deepEqual(retriedD, { ok: true });
  assert.equal(restarted.cardEvents.length, 1);
  assert.equal(restarted.cardEvents[0]!.event.callId, cardD.callId);
  assert.notEqual(restarted.cardEvents[0]!.event.clickId, deliveredD.event.clickId);
  assert.equal(await readFile(restarted.cardEvents[0]!.event.mailAttachment!.path, 'utf8'), cardD.body);
  assert.equal(f.usageEventCount(), 3);
});

function pickSelection(file: string, document: string) {
  const stat = fs.lstatSync(file, { bigint: true });
  return { document, file, dev: String(stat.dev), ino: String(stat.ino), ctime: String(stat.ctimeNs), size: String(stat.size) };
}

test('a mail pick ticket outlives a long system file dialog in the original window and still expires when abandoned', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await createFixture(t);
  const win = await f.host.openWindow('main');
  async function draft(suffix: string) {
    const key = randomUUID();
    const { html, values } = f.makeMailCard(key);
    const callId = `mail-${suffix}`;
    const file = path.join(f.filesDir, `${suffix}.txt`);
    await f.saveCard(callId, f.host.ghostKey, html.replaceAll('draft-1', `draft-${suffix}`));
    await writeFile(file, `${suffix}-bytes`);
    const begun = await win.invokeRaw('ghosts:card:action', {
      phase: 'begin-mail-pick', callId, actionId: `mail:attach:${key}`, formValues: values,
    });
    assert.equal(begun.status, 200, JSON.stringify(begun.body));
    return { callId, file, values, actionId: `mail:attach:${key}`, ticket: (begun.body.result as { ticket: string }).ticket };
  }
  const commit = (card: Awaited<ReturnType<typeof draft>>) => win.invokeRaw('ghosts:card:action', {
    phase: 'commit-mail-pick', ticket: card.ticket, selection: pickSelection(card.file, win.docId),
    callId: card.callId, actionId: card.actionId, formValues: card.values,
  });

  async function dialogOpenFor(minutes: number) {
    for (let minute = 0; minute < minutes; minute++) {
      t.mock.timers.tick(60_000);
      const renewed = await win.renew();
      assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
    }
  }

  const slow = await draft('slow-dialog');
  await dialogOpenFor(10);
  const slowCommit = await commit(slow);
  assert.equal(slowCommit.status, 200, JSON.stringify(slowCommit.body));
  assert.deepEqual(slowCommit.body.result, { ok: true });
  assert.equal(f.host.cardEvents.length, 1);
  assert.equal(await readFile(f.host.cardEvents[0]!.event.mailAttachment!.path, 'utf8'), 'slow-dialog-bytes');

  const abandoned = await draft('abandoned-dialog');
  await dialogOpenFor(31);
  const lateCommit = await commit(abandoned);
  assert.equal((lateCommit.body.error as { code?: string } | undefined)?.code, 'PRECONDITION_FAILED', JSON.stringify(lateCommit.body));
  assert.equal(f.host.cardEvents.length, 1);
  assert.equal(f.usageEventCount(), 1);
});

test('an unlabeled in-flight card action does not lock attachment picks, while a labeled one does', async t => {
  const f = await createFixture(t);
  const win = await f.host.openWindow('main');
  f.state.autoAck = false;

  async function inFlightSend(suffix: string, sendingLabel?: string) {
    const key = randomUUID();
    const { html, values } = f.makeMailCard(key, sendingLabel);
    const callId = `mail-${suffix}`;
    await f.saveCard(callId, f.host.ghostKey, html.replaceAll('draft-1', `draft-${suffix}`));
    const before = f.host.cardEvents.length;
    const send = win.invokeActionThroughAdapter(callId, `mail:send:${key}`, undefined, values);
    const delivered = await f.host.waitNextCardEvent(before);
    assert.equal(delivered.event.actionId, `mail:send:${key}`);
    const begun = await win.invokeRaw('ghosts:card:action', {
      phase: 'begin-mail-pick', callId, actionId: `mail:attach:${key}`, formValues: values,
    });
    assert.equal(begun.status, 200, JSON.stringify(begun.body));
    await f.host.sendAck(delivered.event.clickId!, callId, 'done');
    await send;
    return begun.body.result as { ticket?: string; ok?: boolean };
  }

  const unlabeled = await inFlightSend('unlabeled');
  assert.equal(typeof unlabeled.ticket, 'string', 'an unlabeled action in flight leaves the attachment pick available');
  const labeled = await inFlightSend('labeled', 'Sending');
  assert.deepEqual(labeled, { ok: false }, 'a labeled action in flight keeps the card locked');
});

test('staged mail attachments refuse a planted, shared or redirected temporary bucket', async t => {
  const f = await createFixture(t);
  const win = await f.host.openWindow('main');
  const base = realpathSync.native(await mkdtemp(path.join(f.root, 'tmp-base-')));
  const outside = await mkdtemp(path.join(f.root, 'outside-'));
  const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.TMPDIR = base;
  process.env.TMP = base;
  process.env.TEMP = base;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const bucket = path.join(base, uid === null ? 'cindy-card-mail-attachments' : `cindy-card-mail-attachments-${uid}`);

  let attempt = 0;
  async function attach() {
    attempt += 1;
    const key = randomUUID();
    const { html, values } = f.makeMailCard(key);
    const callId = `mail-stage-${attempt}`;
    const file = path.join(f.filesDir, `stage-${attempt}.txt`);
    await f.saveCard(callId, f.host.ghostKey, html.replaceAll('draft-1', `draft-stage-${attempt}`));
    await writeFile(file, `stage-${attempt}-bytes`);
    installCardMailAttachmentPickerWindow({
      window: () => win.win,
      owner: () => JSON.stringify([f.readOwner().dataOwnerId, f.readOwner().ownerGeneration]),
      dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [file] }) },
    });
    return win.invokeActionThroughAdapter(callId, `mail:attach:${key}`, undefined, values).catch(() => ({ ok: false }));
  }

  await symlink(outside, bucket, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await attach(), { ok: false }, 'a bucket redirected by a link is refused');
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing is staged through the redirect');
  assert.equal(f.host.cardEvents.length, 0);
  await rm(bucket, { recursive: true, force: true });

  if (uid !== null) {
    await mkdir(bucket, { mode: 0o777 });
    fs.chmodSync(bucket, 0o777);
    assert.deepEqual(await attach(), { ok: false }, 'a bucket other users can write is refused');
    assert.equal(f.host.cardEvents.length, 0);
    await rm(bucket, { recursive: true, force: true });
  }

  assert.deepEqual(await attach(), { ok: true });
  assert.equal(f.host.cardEvents.length, 1);
  const staged = f.host.cardEvents[0]!.event.mailAttachment!.path;
  assert.equal(path.relative(bucket, staged).startsWith('..'), false);
  assert.equal(await readFile(staged, 'utf8'), `stage-${attempt}-bytes`);
  if (uid !== null) {
    for (let dir = path.dirname(staged); dir !== base; dir = path.dirname(dir)) {
      const stat = fs.lstatSync(dir);
      assert.equal(stat.isDirectory() && !stat.isSymbolicLink(), true);
      assert.equal(stat.mode & 0o077, 0, `${dir} stays private`);
    }
  }
  assert.equal(f.usageEventCount(), 1);
});
