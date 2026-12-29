import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { ipcMain } from 'electron';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  DeviceLinkClient,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  SHARED_TASK_CAPABILITY,
  type DeviceLinkTiming,
} from '@cindy/device-link';
import { PROJECT_AUTO_ICON_CHANNEL } from '@cindy/maker-shared/project-alias-sync';
import * as schema from '../../main/localDb/schema';
import { messages, sessions, sessionTaskTags, taskTags } from '../../main/localDb/schema';
import { createBetterSqliteDatabase } from '../../main/localDb/betterSqliteFactory';
import { runMigrationReplay } from '../../main/localDb/migrationRunner';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../main/localDb/sqliteVecLoader';
import { createDbClientForHandle } from '../../main/localDb/client/createDbClientForHandle';
import { clearCurrentDbClient, setCurrentDbClient } from '../../main/localDb/client/current';
import { installInvokeCapture } from '../../main/device-link/invoke-registry';
import { registerMessageIpc, createMessage } from '../../main/localDb/ipc/messages';
import { registerSessionIpc } from '../../main/localDb/ipc/sessions';
import * as dispatch from '../../main/device-link/dispatch.desktop';
import { tapWindowBroadcast, captureDataOwnerBroadcastScope } from '../../main/device-link/broadcast-tap';
import { desktopTransferCodec } from '../../main/device-link/transferCodec';
import { writeDeviceLinkSetting } from '../../main/device-link/settings-store.desktop';
import { setControllerPlatform, clearControllerPlatforms } from '../../main/device-link/controllerPlatform';
import { MAKER_PUSH } from '../../main/maker-ipc/channels';
import { setRemoteBotSessionLookup } from '../../main/device-link/remoteBotSessionBoundary';
import { readRemoteBotSessionAccess, readRemoteBotSessionAccessBatch } from '../../main/localDb/ipc/botRemoteSessionAccess';
import { createGhostComposerListHandlerCore } from '../../main/cindy-brain/ghostComposerIpcCore';
import { RemoteResourceRegistry } from '../../main/device-link/remoteResourceRegistry';
import { registerRemoteResourceHandlers } from '../../main/device-link/remoteResourcesCore';
import { createControlledModelCatalogReader } from '../../main/maker-ipc/controlledModelCatalog';
import { RemoteDesktopController } from '../../main/remote-desktop/controller';
import { remoteDesktop } from '../../main/remote-desktop';
import { CONTROLLED_MODEL_CATALOG_CHANNEL } from '../../shared/controlledModelCatalog';
import { GHOST_COMPOSER_LIST_CHANNEL } from '../../shared/ghostComposer';
import { PLUGIN_ENGINES_INVOKE } from '../../shared/pluginEngines';
import type { Message } from '../../renderer/lib/ccAgent.types';
import {
  EMPTY_AUTOMATIC_PROJECT_ICON,
  mutateComposerPlugins,
  mutateRemoteResources,
  mutateScheduleSidebarIndex,
  type FixtureMessageRow,
  type FixtureSessionRow,
  type FixtureTag,
  type WeakNetFixtureBundle,
} from './fixture';
import { pmdOption, readHarnessSwitches } from './switches';
import type { WireMeter } from './wireMeter';

const desktopRoot = path.resolve(__dirname, '../../..');

export const QUIET_TIMING: Partial<DeviceLinkTiming> = { pingIntervalMs: 3_600_000 };

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

let ipcRegistered = false;
const runningSessions = new Set<string>();
const toolNames = new Map<string, string>();
let activeWeakNetState: WeakNetFixtureBundle | null = null;

export interface BaselineHost {
  client: DeviceLinkClient;
  deviceId: string;
  setRunning(sessionId: string, running: boolean): void;
  broadcast(channel: string, payload: unknown): void;
  makerEvent(sessionId: string, event: { type: string; data: unknown }, persistId?: string): void;
  persist(sessionId: string, row: Omit<FixtureMessageRow, 'id' | 'sessionId'>): Promise<Message>;
  patchSession(sessionId: string, patch: Record<string, unknown>): void;
  noteToolName(toolUseId: string, toolName: string): void;
  mutateWeakNet(step: number): void;
  peerOfflineCount(deviceId: string): number;
  close(): Promise<void>;
}

async function openFixtureDatabase(dir: string, fixture: { sessions: FixtureSessionRow[]; messages: FixtureMessageRow[]; tags?: FixtureTag[] }) {
  const db = createBetterSqliteDatabase(path.join(dir, 'baseline.db'));
  const vecFile = process.platform === 'win32' ? 'vec0.dll' : process.platform === 'linux' ? 'vec0.so' : 'vec0.dylib';
  configureSqliteVecExtPath(path.join(desktopRoot, 'native', 'sqlite-vec', `${process.platform}-${process.arch}`, vecFile));
  const vec = loadSqliteVec(db);
  if (!vec.loaded) {
    db.close();
    throw new Error(`sqlite-vec could not be loaded: ${vec.error ?? 'unknown error'}`);
  }
  runMigrationReplay(db, { drizzleDir: path.join(desktopRoot, 'drizzle') });
  const orm = drizzle(db, { schema });
  for (const row of fixture.sessions) {
    await orm.insert(sessions).values({
      id: row.id,
      title: row.title,
      workingDir: '/workspace/demo',
      workspaceKind: 'project',
      agentKind: 'cc',
      model: 'claude-sonnet-5',
      effort: 'medium',
      permissionMode: 'default',
      status: 'active',
      source: 'desktop',
      listPreview: row.preview,
      listPreviewRole: 'assistant',
      listMessageCount: row.messageCount,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      ...row.columns,
    } as typeof sessions.$inferInsert);
  }
  if (fixture.tags?.length) await orm.insert(taskTags).values(fixture.tags);
  const links = fixture.sessions.flatMap((row) => (row.tagIds ?? []).map((tagId) => ({ sessionId: row.id, tagId })));
  if (links.length) await orm.insert(sessionTaskTags).values(links);
  for (let offset = 0; offset < fixture.messages.length; offset += 200) {
    await orm.insert(messages).values(fixture.messages.slice(offset, offset + 200).map((row) => ({
      id: row.id,
      clientId: row.clientId,
      sessionId: row.sessionId,
      role: row.role,
      content: JSON.stringify(row.content),
      toolUseId: row.toolUseId,
      ...(row.agentMeta ? { agentMeta: JSON.stringify(row.agentMeta) } : {}),
      createdAt: row.createdAt,
    }) as typeof messages.$inferInsert));
  }
  return { db, orm };
}

export const STUB_CHANNELS: Record<string, (...args: unknown[]) => unknown> = {
  'maker:get-pending-interactions': () => [],
  'maker:input:get-projection': (_event, sessionId) => ({ sessionId, queue: [], queuePaused: false }),
  'maker:list-active': () => ({ snapshotVersion: 2, sessions: [] }),
  'maker:goal:get-status': () => null,
  'sidebar-settings:get-project-aliases': () => ({}),
  'local-db:history:query': () => ({ sessions: [], nextCursor: null }),
  'maker:schedule:list-sidebar-index-runs': () => activeWeakNetState?.scheduleIndex ?? [],
  'maker:schedule:list': () => [],
};

export const RICH_WEAK_NET_CHANNELS: ReadonlySet<string> = new Set([
  'maker:schedule:list-sidebar-index-runs',
  PROJECT_AUTO_ICON_CHANNEL,
  GHOST_COMPOSER_LIST_CHANNEL,
  'maker:remote-resources:list',
  'maker:remote-resources:manifest',
  CONTROLLED_MODEL_CATALOG_CHANNEL,
  'device-link:remote-desktop:v1',
]);

function createBaselineRemoteResourceRegistry(): RemoteResourceRegistry {
  const registry = new RemoteResourceRegistry();
  const listFrom = (collectionId: 'plugins' | 'teammates' | 'bot-groups') => {
    const items = collectionId === 'plugins'
      ? (activeWeakNetState?.remoteResources.plugins ?? [])
      : collectionId === 'teammates'
        ? (activeWeakNetState?.remoteResources.teammates ?? [])
        : (activeWeakNetState?.remoteResources.botGroups ?? []);
    return {
      collectionId,
      revision: createHash('sha256').update(JSON.stringify(items)).digest('hex'),
      items,
    };
  };
  registry.register({
    collection: { id: 'plugins', resourceKind: 'plugin', title: 'Plugins' },
    list: async () => listFrom('plugins'),
  });
  registry.register({
    collection: { id: 'teammates', resourceKind: 'bot', title: 'Buddies' },
    list: async () => listFrom('teammates'),
  });
  registry.register({
    collection: { id: 'bot-groups', resourceKind: 'bot-group', title: 'Groups' },
    list: async () => listFrom('bot-groups'),
  });
  return registry;
}

function registerFixtureHandlers(): void {
  for (const [channel, handler] of Object.entries(STUB_CHANNELS)) ipcMain.handle(channel, handler as never);

  ipcMain.handle(PROJECT_AUTO_ICON_CHANNEL, (_event, input: unknown) => {
    const projectKey = input && typeof input === 'object' && !Array.isArray(input)
      ? (input as { projectKey?: unknown }).projectKey
      : undefined;
    if (typeof projectKey !== 'string' || !activeWeakNetState) return EMPTY_AUTOMATIC_PROJECT_ICON;
    return activeWeakNetState.projectAutoIcons[projectKey] ?? EMPTY_AUTOMATIC_PROJECT_ICON;
  });

  const composerHandler = createGhostComposerListHandlerCore({
    list: () => activeWeakNetState?.composerPlugins ?? [],
    disabledIds: () => [],
    assertTrustedLocalEvent: () => {},
  });
  ipcMain.handle(GHOST_COMPOSER_LIST_CHANNEL, composerHandler as never);

  const registry = createBaselineRemoteResourceRegistry();
  registerRemoteResourceHandlers(
    { handle: (channel, handler) => ipcMain.handle(channel, handler as never) },
    registry,
  );

  const readModelCatalog = createControlledModelCatalogReader({
    assertReceivedShareNotRemoved: null,
    assertCaller: () => {},
    captureOwner: () => () => {},
    retryShareDirectory: async () => ({ receivedChangeSequence: 1 }),
    locations: async () => ({
      status: 'complete',
      locations: activeWeakNetState?.modelCatalog.locations ?? [],
    }),
    invoke: async (deviceId, channel, args) => {
      const catalog = activeWeakNetState?.modelCatalog;
      if (!catalog) return { ok: false, error: { code: 'DEVICE_OFFLINE', message: 'no fixture catalog' } };
      if (channel === 'maker:provider:list') {
        const result = catalog.providersByLocation[deviceId];
        return result ? { ok: true, result } : { ok: false, error: { code: 'DEVICE_OFFLINE', message: 'missing location' } };
      }
      if (channel === PLUGIN_ENGINES_INVOKE.LIST) {
        const result = catalog.pluginEnginesByLocation[deviceId] ?? [];
        return { ok: true, result };
      }
      if (channel === 'maker:get-capabilities') {
        const agent = typeof args[0] === 'string' ? args[0] : '';
        const caps = catalog.capabilitiesByLocation[deviceId]?.[agent];
        return caps ? { ok: true, result: caps } : { ok: false, error: { code: 'DEVICE_OFFLINE', message: 'missing caps' } };
      }
      return { ok: true, result: { ready: true } };
    },
  });
  ipcMain.handle(CONTROLLED_MODEL_CATALOG_CHANNEL, ((_event: unknown, request: unknown) => readModelCatalog(request)) as never);
}

export async function startBaselineHost(options: {
  wsUrl: string;
  deviceId: string;
  credential: string;
  meter: WireMeter;
  fixture: { sessions: FixtureSessionRow[]; messages: FixtureMessageRow[]; tags?: FixtureTag[] };
  weakNetFixture?: WeakNetFixtureBundle;
  timing?: Partial<DeviceLinkTiming>;
}): Promise<BaselineHost> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-transfer-baseline-host-'));
  let opened: Awaited<ReturnType<typeof openFixtureDatabase>>;
  try {
    opened = await openFixtureDatabase(dir, options.fixture);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  const { db, orm } = opened;
  const dbClient = createDbClientForHandle({ db, drizzle: orm });
  setCurrentDbClient(dbClient, 'transfer-baseline-user');
  if (!ipcRegistered) {
    ipcRegistered = true;
    installInvokeCapture();
    registerMessageIpc((sessionId) => runningSessions.has(sessionId), () => []);
    registerSessionIpc(undefined, { isBusyForArchive: (sessionId) => runningSessions.has(sessionId) });
    registerFixtureHandlers();
    dispatch.setHistoryToolNameReader((_sessionId, toolUseId) => toolNames.get(toolUseId) ?? '');
  }

  const hostWeakNetState: WeakNetFixtureBundle | null = options.weakNetFixture
    ? {
        scheduleIndex: {
          runs: [...options.weakNetFixture.scheduleIndex.runs],
          inflightRunIds: [...options.weakNetFixture.scheduleIndex.inflightRunIds],
          inflightPolicies: options.weakNetFixture.scheduleIndex.inflightPolicies.map((p) => ({ ...p })),
        },
        projectAutoIcons: { ...options.weakNetFixture.projectAutoIcons },
        composerPlugins: [...options.weakNetFixture.composerPlugins],
        remoteResources: {
          plugins: [...options.weakNetFixture.remoteResources.plugins],
          teammates: [...options.weakNetFixture.remoteResources.teammates],
          botGroups: [...options.weakNetFixture.remoteResources.botGroups],
        },
        remoteDesktop: {
          capabilities: { ...options.weakNetFixture.remoteDesktop.capabilities },
          screens: [...options.weakNetFixture.remoteDesktop.screens],
        },
        modelCatalog: options.weakNetFixture.modelCatalog,
      }
    : null;
  activeWeakNetState = hostWeakNetState;

  const originalRemoteDesktopRequest = remoteDesktop.request.bind(remoteDesktop);
  let patchedRemoteDesktop = false;
  if (hostWeakNetState) {
    const fixtureDesktopController = new RemoteDesktopController({
      authorized: () => true,
      capabilities: async () => hostWeakNetState.remoteDesktop.capabilities,
      liveScreens: {
        list: async () => hostWeakNetState.remoteDesktop.screens,
        open: async () => { throw new Error('DESKTOP_SCREEN_UNAVAILABLE'); },
        close: () => {},
      },
      frame: async () => null,
      startInput: async () => {},
      input: () => {},
      stopInput: () => {},
      stopVideo: () => {},
      offer: async () => '',
      changed: () => {},
    });
    remoteDesktop.request = (peer, value, source) => fixtureDesktopController.request(peer, value, source);
    patchedRemoteDesktop = true;
  }

  setRemoteBotSessionLookup(readRemoteBotSessionAccess, readRemoteBotSessionAccessBatch);
  let client: DeviceLinkClient | null = null;
  let offStatus: (() => void) | undefined;
  let offPresence: (() => void) | undefined;
  let unbind: (() => void) | undefined;
  let closed = false;
  const close = async (disableRemoteDesktop: boolean) => {
    if (closed) return;
    closed = true;
    if (patchedRemoteDesktop) remoteDesktop.request = originalRemoteDesktopRequest;
    try {
      if (disableRemoteDesktop && patchedRemoteDesktop) await writeDeviceLinkSetting('remoteDesktopEnabled', false);
    } finally {
      try {
        if (activeWeakNetState === hostWeakNetState) activeWeakNetState = null;
        setRemoteBotSessionLookup(null);
        offStatus?.();
        offPresence?.();
        unbind?.();
        if (client) {
          dispatch.dropAllControllers(client, 'shutdown');
          client.stop();
        }
        dispatch.__testing.reset();
        runningSessions.clear();
        toolNames.clear();
      } finally {
        clearCurrentDbClient(dbClient);
        try {
          db.close();
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    }
  };

  try {
    await writeDeviceLinkSetting('remoteControlEnabled', true);
    if (hostWeakNetState) await writeDeviceLinkSetting('remoteDesktopEnabled', true);
    const activeClient = new DeviceLinkClient({
      getWsUrl: () => options.wsUrl,
      getToken: async () => options.credential,
      authorizationScheme: 'CindyRelay',
      getHello: () => ({
        capabilities: [SHARED_TASK_CAPABILITY, PROVIDER_SHARE_RELAY_CAPABILITY],
        deviceName: 'Baseline host',
        platform: 'darwin',
        appVersion: '0.0.0-baseline',
        remoteControlEnabled: true,
        busy: false,
      }),
      transferCodec: desktopTransferCodec,
      peerResetReadRetry: true,
      timing: { ...QUIET_TIMING, ...options.timing },
      logger: quietLogger,
      createWebSocket: (url, headers) => options.meter.tap(
        new WebSocket(url, { headers, ...pmdOption(readHarnessSwitches().pmdHost) }), 'host'),
    });
    client = activeClient;
    unbind = dispatch.wireInboundDispatch(activeClient);
    offStatus = activeClient.onStatusChange((status) => {
      if (status !== 'online') {
        dispatch.deactivateAllControllers('relay-disconnected');
        clearControllerPlatforms();
      } else {
        dispatch.flushMakerEventBatchesOnReconnect();
        dispatch.flushRemoteInvokeResultOutboxOnReconnect();
      }
    });
    const offlineEvents = new Map<string, number>();
    offPresence = activeClient.onPresenceChanged((presence) => {
      if (presence.online === false) offlineEvents.set(presence.deviceId, (offlineEvents.get(presence.deviceId) ?? 0) + 1);
      if (presence.online) {
        setControllerPlatform(presence.deviceId, presence.platform ?? null);
        if (presence.deviceName) dispatch.setControllerDisplayName(presence.deviceId, presence.deviceName);
      } else {
        setControllerPlatform(presence.deviceId, null);
        dispatch.handleControllerOffline(presence.deviceId);
      }
    });
    activeClient.start();
    const broadcast = (channel: string, payload: unknown) => {
      const scope = captureDataOwnerBroadcastScope();
      tapWindowBroadcast(channel, payload, scope.ownerStamp);
    };
    return {
      client: activeClient,
      deviceId: options.deviceId,
      setRunning(sessionId, running) {
        if (running) runningSessions.add(sessionId);
        else runningSessions.delete(sessionId);
      },
      broadcast,
      makerEvent(sessionId, event, persistId) {
        broadcast(MAKER_PUSH.EVENT, { sessionId, event, ...(persistId ? { persistId } : {}) });
      },
      async persist(sessionId, row) {
        return createMessage(sessionId, {
          clientId: row.clientId,
          role: row.role,
          content: row.content,
          ...(row.toolUseId ? { toolUseId: row.toolUseId } : {}),
          ...(row.agentMeta ? { agentMeta: row.agentMeta as never } : {}),
          agentKind: 'cc',
          createdAt: row.createdAt,
        });
      },
      patchSession(sessionId, patch) {
        broadcast('local-db:sessions:patched', { sessionId, patch });
      },
      noteToolName(toolUseId, toolName) {
        toolNames.set(toolUseId, toolName);
      },
      mutateWeakNet(step) {
        if (!hostWeakNetState) return;
        hostWeakNetState.scheduleIndex = mutateScheduleSidebarIndex(hostWeakNetState.scheduleIndex, step);
        hostWeakNetState.composerPlugins = mutateComposerPlugins(hostWeakNetState.composerPlugins, step);
        hostWeakNetState.remoteResources = mutateRemoteResources(hostWeakNetState.remoteResources, step);
      },
      peerOfflineCount: (deviceId) => offlineEvents.get(deviceId) ?? 0,
      close: () => close(true),
    };
  } catch (error) {
    try {
      await close(false);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Transfer baseline host initialization and cleanup failed');
    }
    throw error;
  }
}
