import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import {
  dataOwnerStorageKey,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { addBotImConnectionRecord, readBotImConnection, updateBotImConnectionRecord } from '../../../desktop/src/main/im/shared/botImConnectionStore.ts';
import { companionLaneRouteKey } from '../../../desktop/src/main/im/shared/imBotBindingRoute.ts';
import type { IMMessageEvent } from '@cindy/im';
import { imChatSettingsFile, readImChatSettings } from '../../../desktop/src/main/im/shared/chatSettingsStore.ts';
import { imChatSource, type ImChatSource } from '../../../desktop/src/main/im/shared/chatSources.ts';
import { createPersonalGuestGate } from '../../../desktop/src/main/im/shared/guestGate.ts';
import { registerHostBotImChatSourceResolver, registerHostImChatSource } from '../agent/imChatSettingsCore.ts';
import { acquireRegionalImHandoff } from '../agent/wave4/imAccountBoundaryOwners.ts';
import { readTelegramBehavior, readTelegramPersona } from '../../../desktop/src/main/im/telegram/behaviorStore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { botProfiles, botSessionLinks, hookGroupMessages, messages, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { createSessionModelChoiceStore } from '../../../desktop/src/main/localDb/sessionModelChoice.ts';
import {
  capturePendingAgentSwitchForClear,
  clearPendingAgentSwitchIfUnchanged,
  createPendingAgentSwitchRegistry,
} from '../../../desktop/src/main/maker-ipc/sessionAgentSwitchHandler.ts';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.ts';
import { serializeTeammateChange } from '../agent/im-teammate-sources.ts';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostDiscord } from '../discord.ts';
import { createHostFeishu } from '../feishu.ts';
import { createHostConfirmations } from '../host-confirmations.ts';
import { mergeHostIpcBindings } from '../ipc-bindings/index.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createHostTelegram } from '../telegram.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.ts';
import {
  assembleHostFamilies,
  createHostNativeOwnerEvents,
  createHostReplyScopes,
  HOST_FAMILY_ASSEMBLY,
} from './manifest.ts';
import { wireImConnections } from './wiring/im-connections.ts';
import { createSessionControlAdmission } from './wiring/services.ts';

const family = 'im-cold-settings';
const entries = HOST_IPC_FAMILIES[family]!;
const TELEGRAM_TOKEN = '123456:fixture_cold_settings_token';
const TELEGRAM_OWNER = '42001';

async function createFixture(context: TestContext, options: {
  telegramConnected?: boolean;
  onSetMyName?: (name: string) => Promise<void> | void;
  feishuWriteFails?: () => boolean;
} = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'im-cold-settings-')));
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
  let holdGeneration = 0;
  let boundaryPending = false;
  const layout = hostRuntimeLayout();
  let activeGate = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile,
    importSource: retired,
    assertCurrent() {},
    async verifyRetirement(dir) {
      return { profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => held);
  assert.ok(activeGate.admission);
  t.after(() => activeGate.release());

  configureAppDataDir(root);
  configureSqliteVecExtPath(layout.sqliteVecPath);

  const openOwner = async (ownerId: string) => {
    configureHostOwner({ userDataDir: profile, ownerId });
    const opened = await openOwnerDatabase({
      userDataDir: profile,
      ownerId,
      isPackaged: false,
      drizzleDir: layout.drizzleDir,
      sqliteVecExtPath: layout.sqliteVecPath,
      admission: activeGate.admission!,
    });
    const client = createDbClientForHandle(opened);
    setCurrentDbClient(client, ownerId);
    return {
      ownerId,
      opened,
      client,
      ownerRoot: path.join(profile, 'owners', dataOwnerStorageKey(ownerId)),
      close() {
        clearCurrentDbClient(client);
        opened.db.close();
      },
    };
  };

  let currentOwner = await openOwner('owner-alpha');
  t.after(() => currentOwner.close());

  const pendingChoices = createSessionModelChoiceStore(() => currentOwner.client);
  const pendingSwitches = createPendingAgentSwitchRegistry({
    ...pendingChoices,
    scopeKey: () => getActiveDataOwnerPushStamp().dataOwnerId ?? null,
  });
  const pendingClearedBroadcasts: string[] = [];
  const pendingSwitchRuntime = {
    capturePendingSwitchForRestart: (sessionId: string) =>
      capturePendingAgentSwitchForClear(pendingSwitches, sessionId),
    clearPendingSwitchForRestart: (sessionId: string, captured: unknown) =>
      clearPendingAgentSwitchIfUnchanged(
        pendingSwitches,
        sessionId,
        captured as Awaited<ReturnType<typeof capturePendingAgentSwitchForClear>>,
      ),
    publishPendingSwitchCleared: (sessionId: string) => {
      pendingClearedBroadcasts.push(sessionId);
    },
  };

  const credentials = await createPreparedLinuxCredentialStore({
    userDataDir: profile,
    keyPromise: Promise.resolve(randomBytes(16)),
  });

  let sessionAdmission = createSessionControlAdmission(
    activeGate.admission,
    getActiveDataOwnerPushStamp,
    onAppSessionInvalidated,
  )!;
  t.after(() => sessionAdmission.dispose());

  const setMyNameCalls: string[] = [];
  const telegramFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (url.endsWith('/getWebhookInfo')) {
      return new Response(JSON.stringify({ ok: true, result: { url: '' } }), { status: 200 });
    }
    if (url.endsWith('/getMe')) {
      return new Response(JSON.stringify({
        ok: true,
        result: { id: 987654, is_bot: true, username: 'cold_fixture_bot', first_name: 'OldName' },
      }), { status: 200 });
    }
    if (url.endsWith('/setMyName')) {
      const name = String(body.name ?? '');
      setMyNameCalls.push(name);
      await options.onSetMyName?.(name);
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }
    if (url.endsWith('/getUpdates')) {
      const signal = init?.signal;
      await new Promise<void>(resolve => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      throw new DOMException('Aborted', 'AbortError');
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  };

  const feishuLifecycleApplied: boolean[] = [];
  const assertWritable = () => {
    if (held) throw new Error('Profile held');
    activeGate.admission!.assertCurrent();
  };

  const createFeishuForOwner = (ownerId: string, ownerRoot: string) => {
    const initialStamp = getActiveDataOwnerPushStamp();
    return createHostFeishu({
      profileDir: profile,
      ownerRoot,
      ownerId,
      credentials,
      isCurrent: () => getActiveDataOwnerPushStamp().ownerGeneration === initialStamp.ownerGeneration
        && getActiveDataOwnerPushStamp().dataOwnerId === ownerId,
      assertWritable,
      media: {} as never,
      files: {} as never,
      attach: () => ({ async drain() {}, unregister() {} }),
      createIm(host) {
        let status = { kind: 'connected' as const };
        return {
          async init() {},
          async reconnect() { return { verdict: 'connected' as const }; },
          async saveCredentials() { return { verdict: 'connected' as const }; },
          async clearCredentials() { status = { kind: 'connected' }; },
          async pause() {},
          async dispose() {},
          setLifecycleAnnouncement(enabled: boolean) {
            if (options.feishuWriteFails?.()) return false;
            const ok = host.secrets.write('feishu_bot_lifecycle_announcement', enabled ? 'true' : 'false');
            if (!ok) return false;
            feishuLifecycleApplied.push(enabled);
            return true;
          },
          getStatus: () => status,
          getBotAppId: () => 'cli_cold_fixture',
          getOwnerOpenId: () => 'ou_cold_owner',
          onSettingsStateChange: () => () => {},
          registerIpc() {},
        } as never;
      },
    });
  };

  const createDiscordForOwner = (ownerId: string, ownerRoot: string) => {
    const initialStamp = getActiveDataOwnerPushStamp();
    return createHostDiscord({
      profileDir: profile,
      ownerRoot,
      ownerId,
      credentials,
      isCurrent: () => getActiveDataOwnerPushStamp().ownerGeneration === initialStamp.ownerGeneration
        && getActiveDataOwnerPushStamp().dataOwnerId === ownerId,
      assertWritable,
      media: {} as never,
      files: {} as never,
      resolveImageUrl: () => '',
      attach: () => ({ async drain() {}, unregister() {} }),
    });
  };

  const createTelegramForOwner = (ownerId: string) => {
    const initialStamp = getActiveDataOwnerPushStamp();
    return createHostTelegram({
      profileDir: profile,
      ownerId,
      credentials,
      isCurrent: () => getActiveDataOwnerPushStamp().ownerGeneration === initialStamp.ownerGeneration
        && getActiveDataOwnerPushStamp().dataOwnerId === ownerId,
      assertWritable,
      attach: () => ({ async drain() {}, unregister() {} }),
      behavior: readTelegramBehavior,
      resolveImageUrl: () => '',
      media: {} as never,
      files: {} as never,
      fetch: telegramFetch,
    });
  };

  let hostTelegram = createTelegramForOwner(currentOwner.ownerId);
  let hostFeishu = createFeishuForOwner(currentOwner.ownerId, currentOwner.ownerRoot);
  let hostDiscord = createDiscordForOwner(currentOwner.ownerId, currentOwner.ownerRoot);
  await hostTelegram.start();
  await hostFeishu.start();
  await hostDiscord.start();
  if (options.telegramConnected) {
    await hostTelegram.control({ action: 'connect', token: TELEGRAM_TOKEN, ownerUserId: TELEGRAM_OWNER });
  }
  t.after(async () => {
    await hostTelegram.close();
    await hostFeishu.close();
    await hostDiscord.close();
  });

  const runningSessions = new Set<string>();
  const restartEvents: Array<{ step: string; sessionId: string }> = [];
  let onPrepareRecovery: ((sessionId: string, assertCurrent: () => void, signal: AbortSignal) => Promise<void>) | undefined;
  const rollover = {
    cancelRecovery(sessionId: string) {
      restartEvents.push({ step: 'cancelRecovery', sessionId });
    },
    async prepareNativeSessionRecovery(sessionId: string, _mode: null, assertCurrent: () => void, signal: AbortSignal) {
      restartEvents.push({ step: 'prepareNativeSessionRecovery', sessionId });
      assertCurrent();
      signal.throwIfAborted();
      if (onPrepareRecovery) await onPrepareRecovery(sessionId, assertCurrent, signal);
      assertCurrent();
      signal.throwIfAborted();
    },
  };
  const inputQueue = {
    profileHoldGeneration: () => holdGeneration,
    isTurnRunning: (sessionId: string) => runningSessions.has(sessionId),
    resetAutoResumeForExplicitStop(sessionId: string) {
      restartEvents.push({ step: 'resetAutoResume', sessionId });
    },
    async pauseGoalForExplicitStop(sessionId: string) {
      restartEvents.push({ step: 'pauseGoal', sessionId });
    },
    async stop(sessionId: string, _opts: unknown, _lifecycle: unknown, assertAuthority: () => void) {
      restartEvents.push({ step: 'stop', sessionId });
      assertAuthority();
      runningSessions.delete(sessionId);
    },
    contextRecoveryRollover: () => rollover,
    orcaCoordinator: () => ({
      onSessionClosed(sessionId: string) {
        restartEvents.push({ step: 'onSessionClosed', sessionId });
      },
    }),
  };
  const interactionBroker = {
    detach(sessionId: string, reason: string) {
      restartEvents.push({ step: `detach:${reason}`, sessionId });
    },
  };

  const eventHub = createEventHub();
  const controllers = createHostConfirmations({
    current: () => !boundaryPending && Boolean(getActiveDataOwnerPushStamp().dataOwnerId),
  });
  t.after(() => controllers.close());

  const runtimeFacade = {
    control: (input: Record<string, unknown>, scope?: Parameters<typeof hostTelegram.control>[1]) =>
      hostTelegram.control(input, scope),
    feishuControl: (input: Record<string, unknown>, scope?: Parameters<typeof hostFeishu.control>[1]) =>
      hostFeishu.control(input, scope),
    discordControl: (input: Record<string, unknown>, scope?: Parameters<typeof hostDiscord.control>[1]) =>
      hostDiscord.control(input, scope),
  };

  const wired = wireImConnections({
    get admission() { return activeGate.admission; },
    agentGraph: null,
    captureDocument: caller => controllers.captureDocument(
      caller,
      getActiveDataOwnerPushStamp,
      sessionAdmission.current() ?? activeGate.admission ?? null,
    ),
    hostLog: { warn() {} } as never,
    hostWriteRefusal: () => (held ? 'fixture hold' : null),
    inputQueue: inputQueue as never,
    interactionBroker: interactionBroker as never,
    profileDir: profile,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    runtimeSelection: pendingSwitchRuntime,
    get sessionControlAdmission() { return sessionAdmission; },
    taskWriteAdmission: {
      assertWritable,
      profileHoldGeneration: () => holdGeneration,
      readOwnerStamp: getActiveDataOwnerPushStamp,
      isOwnerBoundaryPending: () => boundaryPending || isAppSessionBoundaryPending(),
    },
    get telegram() { return runtimeFacade as never; },
  });

  let onCaptureRequest: (() => void) | undefined;
  const wrappedWired = {
    captureImColdSettings(caller: Parameters<typeof wired.captureImColdSettings>[0]) {
      const scope = wired.captureImColdSettings(caller);
      onCaptureRequest?.();
      return scope;
    },
  };

  const assemblyContext = createHostAssemblyContext({
    profileDir: profile,
    runtime: { owner: currentOwner.ownerId } as never,
    eventHub,
    assertWritable,
    localDbAdmission: {
      assertWritable,
      profileHoldGeneration: () => holdGeneration,
      readOwnerStamp: getActiveDataOwnerPushStamp,
      isOwnerBoundaryPending: () => boundaryPending || isAppSessionBoundaryPending(),
    },
    profileHoldGeneration: () => holdGeneration,
    ...wrappedWired,
  } as never);

  assert.equal(typeof createHostNativeOwnerEvents(HOST_FAMILY_ASSEMBLY), 'function');
  const replyScopes = createHostReplyScopes(assemblyContext, HOST_FAMILY_ASSEMBLY);
  assert.equal(typeof replyScopes, 'function');

  const imColdAssembly = HOST_FAMILY_ASSEMBLY.find(item => item.family === family)!;
  assert.ok(imColdAssembly);
  const bindings = mergeHostIpcBindings(assembleHostFamilies([imColdAssembly], assemblyContext));

  const token = 'fixture-cold-im-token';
  const instanceId = 'fixture-cold-im-host';
  const mismatches: unknown[] = [];
  t.after(() => assert.deepEqual(mismatches, []));

  const ipcRoute = createHostIpcRoute({
    instanceId,
    entries,
    bindings,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => boundaryPending || isAppSessionBoundaryPending(),
    assertWritable,
    captureReplyScope: replyScopes,
    log: (record: { channel: string; outcome: string }) => {
      if (record.outcome === 'result_mismatch') mismatches.push(record);
    },
  });

  const server = createHostServer({
    instanceId,
    token,
    ipcRoute,
    events: eventHub,
    service: {},
    probe: () => ({}),
    readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerReady: () => !boundaryPending && Boolean(getActiveDataOwnerPushStamp().dataOwnerId),
    connectController(...args: Parameters<typeof controllers.connect>) {
      const stamp = getActiveDataOwnerPushStamp();
      const disconnect = controllers.connect(...args);
      return Object.assign(() => disconnect(), {
        registerDocument: (document: string, deliver: Parameters<typeof disconnect.registerDocument>[2]) =>
          disconnect.registerDocument(document, stamp, deliver),
      });
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const connectClient = async (ownerStamp = getActiveDataOwnerPushStamp()) => {
    const connectionId = randomUUID();
    const headers = {
      authorization: `Bearer ${token}`,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': connectionId,
      'x-cindy-host-owner': ownerStamp.dataOwnerId!,
      'x-cindy-host-owner-generation': String(ownerStamp.ownerGeneration),
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(`${baseUrl}/events${query}`, { headers, signal }),
      onState(state) { if (state.status === 'connected') ready.resolve(); },
      onError: ready.reject,
      onEvent() {},
    });
    t.after(() => stream.stop());
    await ready.promise;

    const post = async (
      document: string | null,
      channel: string,
      body: Record<string, unknown>,
      opts: { offline?: boolean; owner?: HostIpcOwnerStamp; signal?: AbortSignal } = {},
    ) => {
      const entry = entries.find(item => item.channel === channel);
      const reqHeaders: Record<string, string> = {
        ...headers,
        ...(opts.offline ? { 'x-cindy-model-connection': randomUUID() } : {}),
        'content-type': 'application/json',
        ...(document !== null ? { 'x-cindy-ipc-document': document } : {}),
        ...(entry ? { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) } : {}),
      };
      const res = await fetch(`${baseUrl}/api/ipc/${encodeURIComponent(channel)}`, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify({ owner: opts.owner ?? ownerStamp, ...body }),
        signal: opts.signal,
      });
      const json = await res.json() as { ok: boolean; result?: unknown; error?: { code: string; message: string } };
      return { status: res.status, body: json };
    };

    const openDocument = async (documentId: string) => {
      const openRes = await post(documentId, DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
      assert.equal(openRes.status, 200);
      const ticket = openRes.body.result;
      return {
        documentId,
        call: (channel: string, args: unknown[], opts?: { offline?: boolean; owner?: HostIpcOwnerStamp; signal?: AbortSignal }) =>
          post(documentId, channel, { args, documentTicket: ticket }, opts),
        retire: () => post(documentId, DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket }),
      };
    };

    return { post, openDocument, stop: () => stream.stop() };
  };

  const client = await connectClient();
  const primaryDoc = await client.openDocument('doc-primary');

  return {
    root,
    profile,
    baseUrl,
    token,
    instanceId,
    client,
    connectClient,
    primaryDoc,
    bindings,
    wired,
    runningSessions,
    restartEvents,
    pendingSwitches,
    pendingChoices,
    pendingClearedBroadcasts,
    setMyNameCalls,
    feishuLifecycleApplied,
    get hostDiscord() { return hostDiscord; },
    get currentOwner() { return currentOwner; },
    waitNextCapture() {
      return new Promise<void>(resolve => {
        onCaptureRequest = () => {
          onCaptureRequest = undefined;
          resolve();
        };
      });
    },
    setOnPrepareRecovery(fn: typeof onPrepareRecovery) { onPrepareRecovery = fn; },
    setHold(next: boolean) {
      if (held !== next) {
        held = next;
        holdGeneration += 1;
      }
    },
    setBoundaryPending(next: boolean) { boundaryPending = next; },
    async switchOwner(nextOwnerId: string) {
      const previous = currentOwner;
      await hostTelegram.close();
      await hostFeishu.close();
      await hostDiscord.close();
      previous.close();
      currentOwner = await openOwner(nextOwnerId);
      hostTelegram = createTelegramForOwner(currentOwner.ownerId);
      hostFeishu = createFeishuForOwner(currentOwner.ownerId, currentOwner.ownerRoot);
      hostDiscord = createDiscordForOwner(currentOwner.ownerId, currentOwner.ownerRoot);
      await hostTelegram.start();
      await hostFeishu.start();
      await hostDiscord.start();
      return currentOwner;
    },
    async handoverWriter() {
      const ownerId = currentOwner.ownerId;
      await hostTelegram.close();
      await hostFeishu.close();
      await hostDiscord.close();
      currentOwner.close();
      const previousGate = activeGate;
      const previousAdmission = sessionAdmission;
      previousGate.release();
      previousAdmission.dispose();
      activeGate = await admitHostProfile(profile, layout.drizzleDir, {
        target: profile,
        importSource: retired,
        assertCurrent() {},
        async verifyRetirement(dir) {
          return { profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
        },
      }, () => held);
      assert.ok(activeGate.admission);
      sessionAdmission = createSessionControlAdmission(
        activeGate.admission,
        getActiveDataOwnerPushStamp,
        onAppSessionInvalidated,
      )!;
      currentOwner = await openOwner(ownerId);
      hostTelegram = createTelegramForOwner(currentOwner.ownerId);
      hostFeishu = createFeishuForOwner(currentOwner.ownerId, currentOwner.ownerRoot);
      hostDiscord = createDiscordForOwner(currentOwner.ownerId, currentOwner.ownerRoot);
      await hostTelegram.start();
      await hostFeishu.start();
      await hostDiscord.start();
    },
  };
}

async function seedTeammateConnectionWithLanes(db: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>['client']['drizzle']) {
  const botId = 'bot-cold-1';
  const now = Date.now();
  await db.insert(botProfiles).values({
    id: botId,
    displayName: 'ColdBot',
    status: 'active',
    createdAt: now,
    updatedAt: now,
  });
  const added = await addBotImConnectionRecord({
    botId,
    channel: 'telegram',
  });
  const connection = (await updateBotImConnectionRecord(added.id, { botContextId: '987654' }))!;
  const dmId = 'sess-owner-dm';
  const groupId = 'sess-group-1';
  const guestId = 'sess-guest-1';
  for (const [id, title, clearedAt] of [
    [dmId, 'Owner DM', null],
    [groupId, 'Group Session', null],
    [guestId, 'Guest DM', now - 10_000],
  ] as const) {
    await db.insert(sessions).values({
      id,
      title,
      workingDir: '/tmp/cold-bot',
      agentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      status: 'active',
      source: 'bot',
      clearedAt,
      createdAt: now - 20_000,
      updatedAt: now,
    });
  }
  await db.insert(botSessionLinks).values([
    { id: 'link-dm', botId, sessionId: dmId, role: 'canonical', routeKey: null, createdAt: now - 20_000 },
    { id: 'link-grp', botId, sessionId: groupId, role: 'channel', routeKey: companionLaneRouteKey('telegram', '987654', { kind: 'group', chatId: '-100555', threadId: '' }), createdAt: now - 15_000 },
    { id: 'link-guest', botId, sessionId: guestId, role: 'channel', routeKey: companionLaneRouteKey('telegram', '987654', { kind: 'guest-dm', userId: '778899' }), createdAt: now - 12_000 },
  ]);
  await db.insert(messages).values([
    { id: 'm-dm-1', clientId: 'c-dm-1', sessionId: dmId, role: 'user', content: 'hi', createdAt: now - 5_000 },
    { id: 'm-grp-1', clientId: 'c-grp-1', sessionId: groupId, role: 'user', content: 'hello group', createdAt: now - 3_000, agentMeta: JSON.stringify({ imSource: { origin: { chat: { name: 'Fallback Group' } } } }) },
    { id: 'm-grp-2', clientId: 'c-grp-2', sessionId: groupId, role: 'error', content: 'failed turn', createdAt: now - 2_000 },
    { id: 'm-guest-old', clientId: 'c-guest-old', sessionId: guestId, role: 'user', content: 'before clear', createdAt: now - 15_000 },
    { id: 'm-guest-new', clientId: 'c-guest-new', sessionId: guestId, role: 'user', content: 'after clear', createdAt: now - 1_000, agentMeta: JSON.stringify({ imSource: { origin: { sender: { name: 'Alice Guest' } } } }) },
  ]);
  await db.insert(hookGroupMessages).values({
    provider: 'telegram-personal:987654',
    chatId: '-100555',
    chatName: 'Engineering Squad',
    messageId: 'tg-1',
    author: 'bob',
    text: 'ping',
    sentAt: now - 1_500,
    createdAt: now - 1_500,
  });
  return { botId, connection, dmId, groupId, guestId };
}

test('im-cold-settings manifest and IPC channels work end-to-end over real HTTP/SSE IPC', async context => {
  const f = await createFixture(context, { telegramConnected: true });

  const manifestRes = await fetch(`${f.baseUrl}/control/ipc-manifest`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${f.token}`,
      'x-cindy-host-instance': f.instanceId,
    },
  });
  assert.equal(manifestRes.status, 200);
  const manifest = await manifestRes.json() as { entries: Array<{ channel: string; fingerprint: string }> };
  for (const entry of entries) {
    assert.deepEqual(
      manifest.entries.find(item => item.channel === entry.channel),
      { channel: entry.channel, fingerprint: hostIpcFingerprint(entry) },
      entry.channel,
    );
  }

  const behavior = await f.primaryDoc.call('telegramBot:set-behavior', [{
    emojiReactions: 'expressive',
    replyQuoteGroup: 'all',
    replyQuoteDm: 'first',
  }]);
  assert.equal(behavior.status, 200);
  assert.deepEqual(behavior.body, {
    ok: true,
    result: { emojiReactions: 'expressive', replyQuoteGroup: 'all', replyQuoteDm: 'first' },
  });
  assert.equal(readTelegramBehavior().emojiReactions, 'expressive');

  const actOn = await f.primaryDoc.call('telegramBot:set-group-activation', [{ chatId: '-100999', mode: 'always' }]);
  assert.equal(actOn.status, 200);
  assert.deepEqual((actOn.body.result as { groupActivation?: Record<string, string> }).groupActivation, { '-100999': 'always' });

  const actOff = await f.primaryDoc.call('telegramBot:set-group-activation', [{ chatId: '-100999', mode: 'mention' }]);
  assert.equal(actOff.status, 200);
  assert.deepEqual((actOff.body.result as { groupActivation?: Record<string, string> }).groupActivation, {});

  const personaLocal = await f.primaryDoc.call('telegramBot:set-persona', [{ botName: '  Cindy Cold  ', soul: 'Be direct.' }]);
  assert.equal(personaLocal.status, 200);
  assert.deepEqual(personaLocal.body, {
    ok: true,
    result: { persona: { botName: 'Cindy Cold', soul: 'Be direct.' } },
  });
  assert.deepEqual(readTelegramPersona(), { botName: 'Cindy Cold', soul: 'Be direct.' });
  assert.equal(f.setMyNameCalls.length, 0);

  const personaSynced = await f.primaryDoc.call('telegramBot:set-persona', [{
    botName: 'Cindy Live',
    soul: 'Keep concise.',
    syncProfile: true,
  }]);
  assert.equal(personaSynced.status, 200);
  assert.deepEqual(personaSynced.body, {
    ok: true,
    result: { persona: { botName: 'Cindy Live', soul: 'Keep concise.' }, profileSynced: true },
  });
  assert.deepEqual(f.setMyNameCalls, ['Cindy Live']);

  const feishuOff = await f.primaryDoc.call('feishuBot:set-lifecycle-announcement', [{ enabled: false }]);
  assert.equal(feishuOff.status, 200);
  assert.deepEqual(feishuOff.body, { ok: true, result: { ok: true } });
  const feishuOn = await f.primaryDoc.call('feishuBot:set-lifecycle-announcement', [{ enabled: true }]);
  assert.equal(feishuOn.status, 200);
  assert.deepEqual(f.feishuLifecycleApplied, [false, true]);

  const seeded = await seedTeammateConnectionWithLanes(f.currentOwner.client.drizzle);
  f.runningSessions.add(seeded.dmId);

  const listed = await f.primaryDoc.call('botImConnection:list-lanes', [{ id: seeded.connection.id }]);
  assert.equal(listed.status, 200);
  const lanesResult = listed.body.result as { connectionId: string; lanes: Array<Record<string, unknown>> };
  assert.equal(lanesResult.connectionId, seeded.connection.id);
  assert.equal(lanesResult.lanes.length, 3);
  assert.equal(lanesResult.lanes[0].kind, 'owner-dm');
  assert.equal(lanesResult.lanes[0].state, 'running');
  const guestLane = lanesResult.lanes.find(lane => lane.sessionId === seeded.guestId)!;
  assert.equal(guestLane.name, 'Alice Guest');
  assert.equal(guestLane.contextMessageCount, 1);
  const groupLane = lanesResult.lanes.find(lane => lane.sessionId === seeded.groupId)!;
  assert.equal(groupLane.name, 'Engineering Squad');
  assert.equal(groupLane.state, 'failed');

  const archived = await f.primaryDoc.call('botImConnection:archive-lane', [{ id: seeded.connection.id, sessionId: seeded.groupId }]);
  assert.equal(archived.status, 200);
  const afterArchive = (archived.body.result as { lanes: Array<{ sessionId: string }> }).lanes.map(lane => lane.sessionId);
  assert.deepEqual(afterArchive, [seeded.dmId, seeded.guestId]);
  assert.ok(readBotImConnection(seeded.connection.id)?.archivedTaskRows?.[seeded.groupId]);

  await f.currentOwner.client.drizzle.insert(messages).values({
    id: 'm-grp-resurface',
    clientId: 'c-grp-resurface',
    sessionId: seeded.groupId,
    role: 'user',
    content: 'new ping',
    createdAt: Date.now() + 1_000,
  });
  const resurfaced = await f.primaryDoc.call('botImConnection:list-lanes', [{ id: seeded.connection.id }]);
  assert.equal((resurfaced.body.result as { lanes: unknown[] }).lanes.length, 3);

  const reset = await f.primaryDoc.call('botImConnection:reset-lane', [{ id: seeded.connection.id, sessionId: seeded.dmId }]);
  assert.equal(reset.status, 200);
  assert.deepEqual(
    f.restartEvents.map(event => event.step),
    ['resetAutoResume', 'cancelRecovery', 'stop', 'pauseGoal', 'detach:session_closed', 'prepareNativeSessionRecovery', 'onSessionClosed'],
  );
  const dmAfterReset = (reset.body.result as { lanes: Array<{ sessionId: string; state: string }> }).lanes
    .find(lane => lane.sessionId === seeded.dmId)!;
  assert.equal(dmAfterReset.state, 'idle');
});

test('botImConnection:reset-lane clears a stale pending model choice that blocks sending', async context => {
  const f = await createFixture(context);
  const seeded = await seedTeammateConnectionWithLanes(f.currentOwner.client.drizzle);
  await f.pendingSwitches.set(seeded.dmId, {
    sameAgentSelection: true,
    targetAgentKind: 'pi',
    model: 'small-a',
    providerId: 'B',
    targetAgentDeviceId: null,
    rememberLocalSelection: true,
    requiresModelReselection: true,
    reselectionFailureCode: 'MODEL_CONTEXT_USAGE_UNKNOWN',
  });
  assert.equal(f.pendingSwitches.get(seeded.dmId)?.requiresModelReselection, true);
  assert.equal((await f.pendingChoices.read(seeded.dmId))?.choice.kind, 'manual');

  const reset = await f.primaryDoc.call('botImConnection:reset-lane', [{
    id: seeded.connection.id,
    sessionId: seeded.dmId,
  }]);
  assert.equal(reset.status, 200);
  assert.equal(reset.body.ok, true);
  assert.equal(f.pendingSwitches.get(seeded.dmId), undefined);
  assert.equal(await f.pendingChoices.read(seeded.dmId), null);
  assert.deepEqual(f.pendingClearedBroadcasts, [seeded.dmId]);
});

test('feishu lifecycle failure does not mutate wsClient, and invalid params / remote / disconnected document calls are rejected', async context => {
  let failWrite = true;
  const f = await createFixture(context, { feishuWriteFails: () => failWrite });

  const failed = await f.primaryDoc.call('feishuBot:set-lifecycle-announcement', [{ enabled: false }]);
  assert.equal(failed.body.ok, false);
  assert.equal(failed.body.error?.code, 'PRECONDITION_FAILED');
  assert.deepEqual(f.feishuLifecycleApplied, []);

  failWrite = false;
  const ok = await f.primaryDoc.call('feishuBot:set-lifecycle-announcement', [{ enabled: false }]);
  assert.equal(ok.body.ok, true);
  assert.deepEqual(f.feishuLifecycleApplied, [false]);

  const offlineDoc = await f.primaryDoc.call('telegramBot:set-behavior', [{ emojiReactions: 'off' }], { offline: true });
  assert.equal(offlineDoc.body.ok, false);
  assert.equal(offlineDoc.status, 403);

  const noDoc = await f.client.post(null, 'telegramBot:set-behavior', { args: [{ emojiReactions: 'off' }] });
  assert.equal(noDoc.body.ok, false);
  assert.equal(noDoc.status, 403);

  const badChat = await f.primaryDoc.call('telegramBot:set-group-activation', [{ chatId: 'not-numeric', mode: 'always' }]);
  assert.equal(badChat.body.ok, false);
  assert.equal(badChat.body.error?.code, 'INVALID_PARAMS');

  const badConn = await f.primaryDoc.call('botImConnection:list-lanes', [{ id: 'not-hex-12' }]);
  assert.equal(badConn.body.ok, false);
  assert.equal(badConn.body.error?.code, 'INVALID_PARAMS');

  const idlePersonaSync = await f.primaryDoc.call('telegramBot:set-persona', [{
    botName: 'IdleBot',
    soul: 'hello',
    syncProfile: true,
  }]);
  assert.equal(idlePersonaSync.status, 200);
  assert.deepEqual(idlePersonaSync.body, {
    ok: true,
    result: { persona: { botName: 'IdleBot', soul: 'hello' }, profileSynced: false },
  });

  const fakeCaller = {
    caller: 'local' as const,
    callerDocument: 'doc-primary',
    owner: getActiveDataOwnerPushStamp(),
    signal: new AbortController().signal,
    assertCallerAuthorized() {},
    registerReplyCheck() {},
    onReplyFinished() {},
  };
  await assert.rejects(
    async () => runDeviceLinkInvokeContext({
      controllerDeviceId: 'remote-dev',
      channel: 'telegramBot:set-behavior',
    }, () => f.wired.captureImColdSettings(fakeCaller)),
    { code: 'PERMISSION_DENIED' },
  );
});

test('the Discord lifecycle switch starts off on Host, saves through the original window and stays with its account', async context => {
  const f = await createFixture(context);
  const scope = { nativeClient: true, assertWritable() {}, assertDelivery() {} };
  const readSwitch = async () => (await f.hostDiscord.control({ action: 'list' }, scope) as { lifecycleAnnouncement?: boolean })
    .lifecycleAnnouncement;
  assert.equal(await readSwitch(), false);

  const on = await f.primaryDoc.call('discordBot:set-lifecycle-announcement', [{ enabled: true }]);
  assert.equal(on.status, 200);
  assert.deepEqual(on.body, { ok: true, result: { ok: true, lifecycleAnnouncement: true } });
  assert.equal(await readSwitch(), true);

  const invalid = await f.primaryDoc.call('discordBot:set-lifecycle-announcement', [{ enabled: 'yes' }]);
  assert.equal(invalid.body.ok, false);
  assert.equal(await readSwitch(), true);

  const offline = await f.primaryDoc.call('discordBot:set-lifecycle-announcement', [{ enabled: false }], { offline: true });
  assert.equal(offline.body.ok, false);
  assert.equal(await readSwitch(), true);

  f.setHold(true);
  const held = await f.primaryDoc.call('discordBot:set-lifecycle-announcement', [{ enabled: false }]);
  f.setHold(false);
  assert.equal(held.body.ok, false);
  assert.equal(await readSwitch(), true);

  const oldStamp = getActiveDataOwnerPushStamp();
  await f.switchOwner('owner-beta');
  assert.equal(await readSwitch(), false);
  const stale = await f.primaryDoc.call('discordBot:set-lifecycle-announcement', [{ enabled: true }], { owner: oldStamp });
  assert.equal(stale.body.ok, false);
  assert.equal(await readSwitch(), false);
  const betaClient = await f.connectClient();
  const betaDoc = await betaClient.openDocument('doc-beta');
  const betaOn = await betaDoc.call('discordBot:set-lifecycle-announcement', [{ enabled: true }]);
  assert.deepEqual(betaOn.body, { ok: true, result: { ok: true, lifecycleAnnouncement: true } });
  assert.equal(await readSwitch(), true);
});

test('queued writes crossing hold fail before touching disk, and writer handover & owner switch preserve isolation', async context => {
  let releaseSync!: () => void;
  let syncEntered!: () => void;
  const syncGate = new Promise<void>(resolve => { releaseSync = resolve; });
  const syncStarted = new Promise<void>(resolve => { syncEntered = resolve; });

  const f = await createFixture(context, {
    telegramConnected: true,
    onSetMyName: async () => {
      syncEntered();
      await syncGate;
    },
  });

  const seeded = await seedTeammateConnectionWithLanes(f.currentOwner.client.drizzle);

  const first = f.primaryDoc.call('telegramBot:set-persona', [{ botName: 'InFlight', soul: 's', syncProfile: true }]);
  await syncStarted;

  const behaviorCaptured = f.waitNextCapture();
  const queuedBehavior = f.primaryDoc.call('telegramBot:set-behavior', [{ emojiReactions: 'off' }]);
  await behaviorCaptured;

  f.setHold(true);
  f.setHold(false);
  releaseSync();

  const [firstRes, queuedRes] = await Promise.all([first, queuedBehavior]);
  assert.equal(firstRes.body.ok, false);
  assert.equal(queuedRes.body.ok, false);
  assert.equal(queuedRes.body.error?.code, 'PRECONDITION_FAILED');
  assert.equal(fs.existsSync(ownerScopedUserDataPath('telegram-bot-behavior.json')), false);

  let releaseTeammate!: () => void;
  let teammateEntered!: () => void;
  const teammateGate = new Promise<void>(resolve => { releaseTeammate = resolve; });
  const teammateStarted = new Promise<void>(resolve => { teammateEntered = resolve; });
  const blocker = serializeTeammateChange(async () => {
    teammateEntered();
    await teammateGate;
  });
  await teammateStarted;

  const archiveCaptured = f.waitNextCapture();
  const queuedArchive = f.primaryDoc.call('botImConnection:archive-lane', [{
    id: seeded.connection.id,
    sessionId: seeded.groupId,
  }]);
  await archiveCaptured;

  f.setHold(true);
  f.setHold(false);
  releaseTeammate();
  await blocker;

  const archiveRes = await queuedArchive;
  assert.equal(archiveRes.body.ok, false);
  assert.equal(archiveRes.body.error?.code, 'PRECONDITION_FAILED');
  assert.equal(readBotImConnection(seeded.connection.id)?.archivedTaskRows?.[seeded.groupId], undefined);

  await f.handoverWriter();
  const handedOverClient = await f.connectClient();
  const handedOverDoc = await handedOverClient.openDocument('doc-after-handover');
  const staleAfterHandover = await f.primaryDoc.call('telegramBot:set-behavior', [{ emojiReactions: 'expressive' }]);
  assert.equal(staleAfterHandover.body.ok, false);
  const afterHandover = await handedOverDoc.call('telegramBot:set-behavior', [{ emojiReactions: 'off' }]);
  assert.equal(afterHandover.status, 200);
  assert.equal(readTelegramBehavior().emojiReactions, 'off');

  const oldStamp = getActiveDataOwnerPushStamp();
  await f.switchOwner('owner-beta');
  const betaClient = await f.connectClient();
  const betaDoc = await betaClient.openDocument('doc-beta');

  const staleOwnerCall = await handedOverDoc.call('telegramBot:set-behavior', [{ emojiReactions: 'expressive' }], {
    owner: oldStamp,
  });
  assert.equal(staleOwnerCall.body.ok, false);

  const betaBehavior = await betaDoc.call('telegramBot:set-behavior', [{ emojiReactions: 'expressive' }]);
  assert.equal(betaBehavior.status, 200);
  assert.equal(readTelegramBehavior().emojiReactions, 'expressive');
  const alphaBehavior = JSON.parse(
    fs.readFileSync(path.join(f.profile, 'owners', dataOwnerStorageKey('owner-alpha'), 'telegram-bot-behavior.json'), 'utf8'),
  ) as { emojiReactions?: string };
  assert.equal(alphaBehavior.emojiReactions, 'off');

  await betaDoc.retire();
  const retiredDocCall = await betaDoc.call('telegramBot:set-behavior', [{ emojiReactions: 'minimal' }]);
  assert.equal(retiredDocCall.body.ok, false);
});

test('botImConnection:reset-lane enforces real session lock concurrent routing and aborts cleanly across hold and retire', async context => {
  const f = await createFixture(context);
  const seeded = await seedTeammateConnectionWithLanes(f.currentOwner.client.drizzle);

  let releaseSendLock!: () => void;
  let sendLockEntered!: () => void;
  const sendLockGate = new Promise<void>(resolve => { releaseSendLock = resolve; });
  const sendLockStarted = new Promise<void>(resolve => { sendLockEntered = resolve; });

  const activeSend = withSendToSessionLock(seeded.dmId, async () => {
    sendLockEntered();
    await sendLockGate;
  });
  await sendLockStarted;

  const resetCaptured = f.waitNextCapture();
  const firstReset = f.primaryDoc.call('botImConnection:reset-lane', [{
    id: seeded.connection.id,
    sessionId: seeded.dmId,
  }]);
  await resetCaptured;
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  const concurrentReset = await f.primaryDoc.call('botImConnection:reset-lane', [{
    id: seeded.connection.id,
    sessionId: seeded.dmId,
  }]);
  assert.equal(concurrentReset.body.ok, false);
  assert.equal(concurrentReset.body.error?.code, 'PRECONDITION_FAILED');
  assert.equal(f.restartEvents.filter(event => event.step === 'stop').length, 1);

  f.setHold(true);
  f.setHold(false);
  releaseSendLock();
  await activeSend;

  const firstResetRes = await firstReset;
  assert.equal(firstResetRes.body.ok, false);
  assert.equal(firstResetRes.body.error?.code, 'PRECONDITION_FAILED');
  assert.equal(f.restartEvents.filter(event => event.step === 'prepareNativeSessionRecovery').length, 0);
  assert.equal(f.restartEvents.filter(event => event.step === 'onSessionClosed').length, 0);

  let recoveryEntered!: () => void;
  let releaseRecovery!: () => void;
  const recoveryStarted = new Promise<void>(resolve => { recoveryEntered = resolve; });
  const recoveryGate = new Promise<void>(resolve => { releaseRecovery = resolve; });
  f.setOnPrepareRecovery(async (_sessionId, _assertCurrent, signal) => {
    recoveryEntered();
    await Promise.race([
      recoveryGate,
      new Promise<void>(resolve => {
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
      }),
    ]);
  });

  const liveDoc = await f.client.openDocument('doc-reset-retire');
  const resetting = liveDoc.call('botImConnection:reset-lane', [{
    id: seeded.connection.id,
    sessionId: seeded.dmId,
  }]);
  await recoveryStarted;
  await liveDoc.retire();
  releaseRecovery();

  const retiredRes = await resetting;
  assert.equal(retiredRes.body.ok, false);
  assert.equal(f.restartEvents.filter(event => event.step === 'onSessionClosed').length, 0);
});

const CHAT_ROUTE = { agentKind: 'claude-code', model: 'claude-sonnet-4-6', providerId: null, agentDeviceId: null, effort: 'high' };
const CHATS = { feishu: 'oc_alpha', telegram: '-100777', discord: '111/222', dingtalk: 'cidAlpha', wecom: 'wrAlpha' } as const;
type ChatChannel = keyof typeof CHATS;

function chatSource(channel: ChatChannel, extra: Partial<ImChatSource> = {}): ImChatSource {
  const chatId = CHATS[channel];
  return {
    botId: () => `bot_${channel}`,
    connected: () => true,
    known: async () => [{ chatId, name: `${channel} group`, avatarUrl: null, kind: channel === 'discord' ? 'channel' : 'group' }],
    ...extra,
  };
}

function fileBytes(channel: ChatChannel): string | null {
  const file = imChatSettingsFile(channel);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

async function activeRegionalClaim(context: TestContext, profile: string) {
  const claim = await acquireRegionalImHandoff({
    profileDir: profile, owner: getActiveDataOwnerPushStamp(), signal: new AbortController().signal, drain: async () => {},
  });
  claim.markActive();
  context.after(() => claim.release());
  return claim;
}

test('Host lists, saves and reads back chat settings on all five channels and refuses regional ones without a claim', async context => {
  const f = await createFixture(context);
  for (const channel of Object.keys(CHATS) as ChatChannel[]) {
    context.after(registerHostImChatSource(channel, chatSource(channel), () => {}));
  }
  for (const channel of ['wecom', 'dingtalk'] as const) {
    const refused = await f.primaryDoc.call('maker:im-chat-settings:list', [channel, { refresh: false, summary: false }]);
    assert.equal(refused.body.error?.code, 'PRECONDITION_FAILED');
    assert.match(refused.body.error?.message ?? '', /IM_REGIONAL_HANDOVER_REQUIRED/);
    const write = await f.primaryDoc.call('maker:im-chat-settings:set', [channel, CHATS[channel], { members: true }, null]);
    assert.match(write.body.error?.message ?? '', /IM_REGIONAL_HANDOVER_REQUIRED/);
    assert.equal(fileBytes(channel), null);
  }
  await activeRegionalClaim(context, f.profile);
  for (const channel of Object.keys(CHATS) as ChatChannel[]) {
    const chatId = CHATS[channel];
    const listed = await f.primaryDoc.call('maker:im-chat-settings:list', [channel, { refresh: true, summary: false }]);
    assert.equal(listed.status, 200, channel);
    const list = listed.body.result as { channel: string; connected: boolean; chats: Array<{ chatId: string; route: unknown; permissionMode: string | null }> };
    assert.equal(list.channel, channel);
    assert.equal(list.connected, true);
    assert.deepEqual(list.chats.map(chat => chat.chatId), ['@dm', chatId]);
    const saved = await f.primaryDoc.call('maker:im-chat-settings:set', [channel, chatId, { route: CHAT_ROUTE, permissionMode: 'plan' }, `${channel} name`]);
    assert.equal(saved.status, 200, channel);
    assert.deepEqual((saved.body.result as { route: unknown }).route, CHAT_ROUTE);
    const reread = await f.primaryDoc.call('maker:im-chat-settings:list', [channel, { refresh: false, summary: true }]);
    const chat = (reread.body.result as typeof list).chats.find(item => item.chatId === chatId)!;
    assert.deepEqual(chat.route, CHAT_ROUTE);
    assert.equal(chat.permissionMode, 'plan');
    assert.equal(readImChatSettings(channel, `bot_${channel}`, chatId)?.permissionMode, 'plan');
  }
  const invalid = await f.primaryDoc.call('maker:im-chat-settings:set', ['telegram', 'oc_wrong', {}, null]);
  assert.equal(invalid.body.error?.code, 'INVALID_PARAMS');
});

test('Feishu quoted video setting round-trips over Host without changing guest access', async context => {
  const f = await createFixture(context);
  context.after(registerHostImChatSource('feishu', chatSource('feishu'), () => {}));
  const patch = ['feishu', CHATS.feishu, { receiveTopicVideos: true }, null];
  const refused = await f.primaryDoc.call('maker:im-chat-settings:set', patch);
  assert.equal(refused.body.error?.code, 'INVALID_PARAMS');
  const saved = await f.primaryDoc.call('maker:im-chat-settings:set:v2', patch);
  assert.equal(saved.status, 200);
  assert.equal((saved.body.result as { receiveTopicVideos: boolean }).receiveTopicVideos, true);
  const opts = ['feishu', { refresh: false, summary: false }];
  const oldList = await f.primaryDoc.call('maker:im-chat-settings:list', opts);
  assert.equal(oldList.status, 200);
  assert.ok((oldList.body.result as { chats: object[] }).chats.every(chat => !('receiveTopicVideos' in chat)));
  const oldSet = await f.primaryDoc.call('maker:im-chat-settings:set', ['feishu', CHATS.feishu, { memberLimit: 30 }, null]);
  const oldResume = await f.primaryDoc.call('maker:im-chat-settings:resume-members', ['feishu', CHATS.feishu, null]);
  for (const response of [oldSet, oldResume]) {
    assert.equal(response.status, 200);
    assert.equal('receiveTopicVideos' in (response.body.result as object), false);
  }
  const resumed = await f.primaryDoc.call('maker:im-chat-settings:resume-members:v2', ['feishu', CHATS.feishu, null]);
  assert.equal((resumed.body.result as { receiveTopicVideos: boolean }).receiveTopicVideos, true);
  const list = await f.primaryDoc.call('maker:im-chat-settings:list:v2', opts);
  const group = (list.body.result as { chats: { chatId: string; receiveTopicVideos?: boolean; members: boolean }[] }).chats
    .find(chat => chat.chatId === CHATS.feishu);
  assert.equal(group?.receiveTopicVideos, true);
  assert.equal(group?.members, false);
});

test('resuming members on Host resets the guest streak counted by the Host guest gate', async context => {
  const f = await createFixture(context);
  context.after(registerHostImChatSource('feishu', chatSource('feishu'), () => {}));
  const members = await f.primaryDoc.call('maker:im-chat-settings:set', ['feishu', CHATS.feishu, { members: true }, null]);
  assert.equal(members.status, 200);
  const gate = createPersonalGuestGate('feishu', () => 'paused');
  const guest = (): IMMessageEvent => ({
    channelName: 'feishu', senderId: `g/${CHATS.feishu}`, chatId: CHATS.feishu, contextId: 'bot_feishu',
    messageId: `om_${randomUUID()}`, text: 'question', speaker: { id: 'ou_guest', name: '', isOwner: false },
    attachments: [], unsupported: [],
  });
  const notify = async () => {};
  for (let i = 0; i < 9; i += 1) assert.equal(await gate.admit(guest(), notify), true);
  const resumed = await f.primaryDoc.call('maker:im-chat-settings:resume-members', ['feishu', CHATS.feishu, null]);
  assert.equal(resumed.status, 200);
  assert.deepEqual([(resumed.body.result as { members: boolean }).members, (resumed.body.result as { membersPaused: boolean }).membersPaused], [true, false]);
  for (let i = 0; i < 9; i += 1) assert.equal(await gate.admit(guest(), notify), true);
  assert.equal(readImChatSettings('feishu', 'bot_feishu', CHATS.feishu)?.membersPaused, false);
  assert.equal(await gate.admit(guest(), notify), true);
  assert.equal(readImChatSettings('feishu', 'bot_feishu', CHATS.feishu)?.membersPaused, true);
  const again = await f.primaryDoc.call('maker:im-chat-settings:resume-members', ['feishu', CHATS.feishu, null]);
  assert.equal((again.body.result as { membersPaused: boolean }).membersPaused, false);
  assert.equal(readImChatSettings('feishu', 'bot_feishu', CHATS.feishu)?.membersPaused, false);

  const raised = await f.primaryDoc.call('maker:im-chat-settings:set', ['feishu', CHATS.feishu, { memberLimit: 30 }, null]);
  assert.equal((raised.body.result as { memberLimit: number }).memberLimit, 30);
  for (let i = 0; i < 30; i += 1) assert.equal(await gate.admit(guest(), notify), true);
  assert.equal(await gate.admit(guest(), notify), false);
  const rejected = await f.primaryDoc.call('maker:im-chat-settings:set', ['feishu', CHATS.feishu, { memberLimit: 11 }, null]);
  assert.equal(rejected.body.error?.code, 'INVALID_PARAMS');
});

test('a chat settings write refuses when the writer is lost just before the file write and leaves the file untouched', async context => {
  const f = await createFixture(context);
  let holdDuringPlatformWrite = false;
  context.after(registerHostImChatSource('telegram', chatSource('telegram', {
    members: {
      get: () => false,
      set() {
        if (holdDuringPlatformWrite) f.setHold(true);
        return true;
      },
    },
  }), () => {}));
  const seeded = await f.primaryDoc.call('maker:im-chat-settings:set', ['telegram', CHATS.telegram, { permissionMode: 'auto' }, null]);
  assert.equal(seeded.status, 200);
  const before = fileBytes('telegram');
  assert.ok(before);
  holdDuringPlatformWrite = true;
  const lost = await f.primaryDoc.call('maker:im-chat-settings:set', ['telegram', CHATS.telegram, { members: true, route: CHAT_ROUTE }, null]);
  f.setHold(false);
  holdDuringPlatformWrite = false;
  assert.equal(lost.body.ok, false);
  assert.equal(fileBytes('telegram'), before);

  const claim = await activeRegionalClaim(context, f.profile);
  let botIdCalls = 0;
  let releaseClaimOnRecheck = false;
  context.after(registerHostImChatSource('dingtalk', chatSource('dingtalk', {
    botId() {
      botIdCalls += 1;
      if (releaseClaimOnRecheck && botIdCalls === 2) claim.release();
      return 'bot_dingtalk';
    },
  }), () => {}));
  const dingBefore = fileBytes('dingtalk');
  releaseClaimOnRecheck = true;
  const regionalLost = await f.primaryDoc.call('maker:im-chat-settings:set', ['dingtalk', CHATS.dingtalk, { members: true }, null]);
  assert.match(regionalLost.body.error?.message ?? '', /IM_REGIONAL_HANDOVER_REQUIRED/);
  assert.equal(botIdCalls, 2);
  assert.equal(fileBytes('dingtalk'), dingBefore);
});

test('Host lists existing IM tasks, makes the chosen ones follow the default again, and refuses while held', async context => {
  const f = await createFixture(context);
  const db = f.currentOwner.client.drizzle;
  const now = Date.now();
  const pickedByHand = JSON.stringify({ v: 1, fp: null, route: null, manual: true });
  for (const id of ['task-a', 'task-b']) {
    await db.insert(sessions).values({
      id, title: id, workingDir: '/tmp/im', workspaceKind: 'dialogue', agentKind: 'claude-code', model: 'claude-sonnet-4-6',
      status: 'active', source: 'telegram', imDefaultRoute: pickedByHand, createdAt: now, updatedAt: now,
    });
  }
  type View = { tasks: Array<{ sessionId: string; workspace: string | null; followsDefault: boolean }>; changed?: number };
  const follows = (view: unknown) => Object.fromEntries((view as View).tasks.map(task => [task.sessionId, task.followsDefault]));

  const listed = await f.primaryDoc.call('maker:im-existing-tasks:list', []);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(follows(listed.body.result), { 'task-a': false, 'task-b': false });
  assert.deepEqual((listed.body.result as View).tasks.map(task => task.workspace), ['chat', 'chat']);

  f.setHold(true);
  const held = await f.primaryDoc.call('maker:im-existing-tasks:follow-default', [{ sessionIds: ['task-a'] }]);
  f.setHold(false);
  assert.equal(held.body.ok, false);
  assert.deepEqual(follows((await f.primaryDoc.call('maker:im-existing-tasks:list', [])).body.result), { 'task-a': false, 'task-b': false });

  const followed = await f.primaryDoc.call('maker:im-existing-tasks:follow-default', [{ sessionIds: ['task-a'] }]);
  assert.equal(followed.status, 200, JSON.stringify(followed.body));
  assert.equal((followed.body.result as View).changed, 1);
  assert.deepEqual(follows(followed.body.result), { 'task-a': true, 'task-b': false });

  const invalid = await f.primaryDoc.call('maker:im-existing-tasks:follow-default', [{ sessionIds: [] }]);
  assert.equal(invalid.body.error?.code, 'INVALID_PARAMS');
});

test('Host chat sources are withdrawn by reference and a retired source refuses the call', async context => {
  const f = await createFixture(context);
  let live = true;
  const older = registerHostImChatSource('discord', chatSource('discord'), () => { if (!live) throw new Error('retired'); });
  const before = await f.primaryDoc.call('maker:im-chat-settings:list', ['discord', { refresh: false, summary: true }]);
  assert.equal(before.status, 200);
  live = false;
  const retired = await f.primaryDoc.call('maker:im-chat-settings:set', ['discord', CHATS.discord, { permissionMode: 'plan' }, null]);
  assert.equal(retired.body.error?.code, 'PRECONDITION_FAILED');
  assert.equal(fileBytes('discord'), null);
  const newer = chatSource('discord');
  const releaseNewer = registerHostImChatSource('discord', newer, () => {});
  older();
  assert.equal(imChatSource('discord'), newer);
  const served = await f.primaryDoc.call('maker:im-chat-settings:set', ['discord', CHATS.discord, { permissionMode: 'plan' }, null]);
  assert.equal(served.status, 200);
  releaseNewer();
  assert.equal(imChatSource('discord'), null);
  const gone = await f.primaryDoc.call('maker:im-chat-settings:list', ['discord', { refresh: false, summary: true }]);
  assert.equal(gone.body.error?.code, 'PRECONDITION_FAILED');
});

test('Host im-chat-settings v3 supports memberPermission, groupActivation, connectionId and imessage while v1/v2 strip v3 fields', async context => {
  const f = await createFixture(context);
  const activations = new Map<string, 'mention' | 'always'>([['any;+;group-alpha', 'mention']]);
  context.after(registerHostImChatSource('feishu', chatSource('feishu'), () => {}));
  context.after(registerHostBotImChatSourceResolver((channel, connectionId) => {
    if (channel !== 'imessage' || connectionId !== 'a1b2c3d4e5f6') return null;
    return {
      botId: () => 'imsg_ctx_1',
      connected: () => true,
      companionBotId: () => 'bot_companion_1',
      known: async () => [{ chatId: 'any;+;group-alpha', name: 'Family Chat', avatarUrl: null, kind: 'group' as const }],
      groupActivation: {
        get: (chatId: string) => activations.get(chatId) ?? 'mention',
        set: (chatId: string, mode: 'mention' | 'always') => { activations.set(chatId, mode); },
      },
    };
  }, () => {}));

  const setV3Feishu = await f.primaryDoc.call('maker:im-chat-settings:set:v3', [
    'feishu',
    CHATS.feishu,
    { members: true, memberPermission: 'all', receiveTopicVideos: true },
    'Feishu Group',
  ]);
  assert.equal(setV3Feishu.status, 200, JSON.stringify(setV3Feishu.body));
  assert.equal((setV3Feishu.body.result as Record<string, unknown>).memberPermission, 'all');
  assert.equal((setV3Feishu.body.result as Record<string, unknown>).receiveTopicVideos, true);

  const listV1 = await f.primaryDoc.call('maker:im-chat-settings:list', ['feishu', { refresh: false }]);
  assert.equal(listV1.status, 200, JSON.stringify(listV1.body));
  const v1Result = listV1.body.result as { chats: Array<Record<string, unknown>>; companionDefaults?: unknown };
  assert.equal('companionDefaults' in v1Result, false);
  const v1Chat = v1Result.chats.find(c => c.chatId === CHATS.feishu)!;
  assert.equal('memberPermission' in v1Chat, false);
  assert.equal('groupActivation' in v1Chat, false);
  assert.equal('receiveTopicVideos' in v1Chat, false);

  const listV2 = await f.primaryDoc.call('maker:im-chat-settings:list:v2', ['feishu', { refresh: false }]);
  assert.equal(listV2.status, 200, JSON.stringify(listV2.body));
  const v2Chat = (listV2.body.result as { chats: Array<Record<string, unknown>> }).chats.find(c => c.chatId === CHATS.feishu)!;
  assert.equal(v2Chat.receiveTopicVideos, true);
  assert.equal('memberPermission' in v2Chat, false);
  assert.equal('groupActivation' in v2Chat, false);

  const saveEffort = await f.primaryDoc.call('maker:im-chat-settings:set:v4', [
    'imessage', 'any;+;group-alpha', { route: null, inheritedEffort: 'low' }, 'Family Chat', 'a1b2c3d4e5f6',
  ]);
  assert.equal(saveEffort.status, 200, JSON.stringify(saveEffort.body));
  assert.equal((saveEffort.body.result as ChatEffort).inheritedEffort, 'low');
  type ChatEffort = { inheritedEffort?: string; route: unknown };
  const readEffort = async () => {
    const result = await f.primaryDoc.call('maker:im-chat-settings:list:v4', ['imessage', { connectionId: 'a1b2c3d4e5f6' }]);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const row = (result.body.result as { chats: ChatEffort[] }).chats[1]!;
    assert.equal(row.inheritedEffort, 'low');
    assert.equal(row.route, null);
  };
  await readEffort();
  const setImsgV3 = await f.primaryDoc.call('maker:im-chat-settings:set:v3', [
    'imessage',
    'any;+;group-alpha',
    { members: true, memberPermission: 'all', groupActivation: 'always', permissionMode: 'bypassPermissions' },
    'Family Chat',
    'a1b2c3d4e5f6',
  ]);
  assert.equal(setImsgV3.status, 200, JSON.stringify(setImsgV3.body));
  assert.deepEqual(setImsgV3.body.result, {
    chatId: 'any;+;group-alpha',
    kind: 'group',
    name: 'Family Chat',
    avatarUrl: null,
    project: null,
    route: null,
    permissionMode: 'bypassPermissions',
    members: true,
    memberPermission: 'all',
    groupActivation: 'always',
    membersPaused: false,
    memberLimit: 10,
  });

  await readEffort();
  const listImsgV3 = await f.primaryDoc.call('maker:im-chat-settings:list:v3', [
    'imessage',
    { refresh: false, connectionId: 'a1b2c3d4e5f6' },
  ]);
  assert.equal(listImsgV3.status, 200, JSON.stringify(listImsgV3.body));
  const imsgChats = (listImsgV3.body.result as { chats: Array<Record<string, unknown>> }).chats;
  assert.equal(imsgChats[0]?.chatId, '@dm');
  assert.equal(imsgChats[1]?.chatId, 'any;+;group-alpha');
  assert.equal(imsgChats[1]?.memberPermission, 'all');
  assert.equal(imsgChats[1]?.groupActivation, 'always');

  const resumeImsgV3 = await f.primaryDoc.call('maker:im-chat-settings:resume-members:v3', [
    'imessage',
    'any;+;group-alpha',
    'Family Chat',
    'a1b2c3d4e5f6',
  ]);
  assert.equal(resumeImsgV3.status, 200, JSON.stringify(resumeImsgV3.body));
  assert.equal((resumeImsgV3.body.result as Record<string, unknown>).membersPaused, false);
});
