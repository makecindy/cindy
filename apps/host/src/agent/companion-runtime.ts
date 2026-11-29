import { AsyncLocalStorage } from 'node:async_hooks';
import type WebSocket from 'ws';
import { companionSnapshot } from '../../../desktop/src/main/companion-cloud/homes.js';
import { startCompanionCloud, type CompanionCloudHost, type CompanionCloudRuntime } from '../../../desktop/src/main/companion-cloud/runtime.js';
import type { CompanionApi, CompanionLog } from '../../../desktop/src/main/companion-cloud/types.js';
import type { createChatMediaCore } from '../../../desktop/src/main/maker-ipc/chatServerMediaCore.js';
import { createWorkRequestGate, WorkRequestDeferred } from '../../../desktop/src/main/maker-ipc/chatWorkPolling.js';
import { createHostCompanionWork, type CompanionRoom } from './companion-work.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { CompanionDeviceIdentityMismatch, type createHostCompanionEntry } from './companion-entry.js';
import type { createHostCompanionLocal } from './companion-local.js';
import type { CompanionCloudControl } from '../../../desktop/src/main/companion-cloud/control.js';

type Profiles = Array<{ id: string; status: string; canonicalSessionId?: string | null }>;
type Registry = NonNullable<Awaited<ReturnType<ReturnType<typeof createHostCompanionEntry>['readRegistry']>>>;
type RoomMedia = ReturnType<typeof createChatMediaCore>;

const REGISTRY_REFRESH_MS = 60_000;
const SOCKET_PING_MS = 30_000;
const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 60_000;
const isIdentityFailure = (code: unknown) =>
  code === 'IDENTITY_MISMATCH' || code === 'FORBIDDEN' || code === 'PERMISSION_DENIED';
const identityReadFailed = (error: unknown) =>
  error instanceof CompanionDeviceIdentityMismatch || (error instanceof Error && isIdentityFailure(error.message));

export function startHostCompanionRuntime(ports: {
  entry: ReturnType<typeof createHostCompanionEntry>;
  endpoint: string;
  selfDeviceId: string;
  current(): boolean;
  request<T>(path: string, signal: AbortSignal, method?: string, body?: unknown, actorId?: string): Promise<T>;
  token(): string | null;
  refreshToken(): Promise<unknown>;
  openSocket(url: URL): Promise<WebSocket>;
  readProfiles(): Promise<Profiles>;
  host: CompanionCloudHost;
  deliverClaimed: ReturnType<typeof createHostCompanionLocal>['deliverClaimed'];
  syncProfile?: ReturnType<typeof createHostCompanionLocal>['syncProfile'];
  media(api: CompanionApi, current: () => boolean): RoomMedia;
  readDelivery(botId: string, clientId: string): Promise<boolean>;
  changed(): void;
  wakeQueued?(): void;
  log: CompanionLog;
}) {
  const shutdown = new AbortController();
  let registry: Registry | null = null;
  let runtime: CompanionCloudRuntime | null = null;
  let profiles: Profiles = [];
  let socket: WebSocket | null = null;
  let lastToken: string | null = null;
  let connecting = false;
  let actorCursor = '0';
  let retry: ReturnType<typeof setTimeout> | undefined;
  let reconnectDelay = RECONNECT_MIN_MS;
  let identityBlocked = false;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshFlight: Promise<void> | undefined;
  let revision = 0;
  let catchUp = false;
  let roomsSeen = new Set<string>();
  let lastProjection = '';
  const actionAccess = new AsyncLocalStorage<{ assertAccess(): void; active: boolean }>();
  const current = () => !shutdown.signal.aborted && ports.current();
  const check = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
  const assertActionAccess = () => {
    const action = actionAccess.getStore();
    if (action?.active) action.assertAccess();
  };
  const gate = createWorkRequestGate(error => error as { status?: number; retryAt?: number });
  const api: CompanionApi = async <T>(path: string, method = 'GET', body?: unknown, actorId?: string) => {
    check();
    assertActionAccess();
    gate.check();
    try {
      const result = await ports.request<T>(path, shutdown.signal, method, body, actorId);
      check();
      return result;
    } catch (error) {
      gate.observe(error);
      throw error;
    }
  };
  const media = ports.media(api, current);
  const i18n = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const work = createHostCompanionWork({
    api, current, rooms, retryNotBefore: () => gate.until,
    captureHome, deliver: ports.deliverClaimed,
    readDelivery: ports.readDelivery,
    download: media.download,
    attachmentNotice: name => i18n.t('bots.groupChat.notice.capability.ATTACHMENTS_UNAVAILABLE').replaceAll('{{name}}', () => name),
    onDelivered: botId => runtime?.kickMirror(botId),
    log: ports.log,
  });

  function canRun(botId: string) {
    const actor = registry?.actors.get(botId);
    return current() && !identityBlocked && registry?.isFresh() === true
      && !!actor && !!runtime?.installConfirmed(botId) && !runtime.isShadowed(botId);
  }

  async function captureHome(botId: string) {
    if (!canRun(botId)) return null;
    const version = revision;
    const actor = registry?.actors.get(botId);
    gate.check();
    const home = await ports.entry.verifyLocalHome(botId).catch(error => {
      gate.observe(error);
      if (identityReadFailed(error) && version === revision) blockIdentity();
      throw error;
    });
    if (!home || home.actorId !== actor?.id || home.deviceId !== ports.selfDeviceId) {
      if (current() && version === revision) {
        invalidate();
        void refreshAndConnect();
      }
      return null;
    }
    const assertCurrent = () => {
      try { home.assertCurrent(); }
      catch { throwIpcError('PRECONDITION_FAILED', 'Companion home changed before delivery'); }
      if (revision !== version || !canRun(botId))
        throwIpcError('PRECONDITION_FAILED', 'Companion home changed before delivery');
    };
    assertCurrent();
    return { ...home, assertCurrent };
  }

  function rooms(): CompanionRoom[] {
    if (!registry?.directRoomClaim) return [];
    return profiles.flatMap(({ id, status }) => {
      const roomId = runtime?.roomIdFor(id);
      const actor = registry?.actors.get(id);
      return status === 'active' && actor && roomId && canRun(id) ? [{ botId: id, actorId: actor.id, roomId, name: actor.name }] : [];
    });
  }

  function queueNewRooms() {
    const live = new Map(rooms().map(room => [room.roomId, room.actorId]));
    const newRooms = new Map([...live].filter(([roomId]) => catchUp || !roomsSeen.has(roomId)));
    roomsSeen = new Set(live.keys());
    if (newRooms.size) work.wake(newRooms);
    catchUp = false;
  }

  function publish() {
    if (!current() || !registry) return;
    ports.host.homes.update(companionSnapshot({ enabled: registry.enabled, selfDeviceId: ports.selfDeviceId,
      humanActorId: registry.humanActorId, actors: registry.registeredActors, demotedBotIds: runtime?.shadowIds() ?? [] }));
    const projection = JSON.stringify([ports.host.homes.snapshot(), profiles]);
    if (projection !== lastProjection) {
      lastProjection = projection;
      ports.changed();
    }
    queueNewRooms();
    ports.wakeQueued?.();
  }

  function invalidate() {
    // An actor change or reset invalidates even a completed server read which is
    // between the queue's lock and its first write.
    revision += 1;
    registry = null;
    work.invalidate();
    ports.entry.invalidate();
  }

  async function refresh(): Promise<void> {
    if (!current() || identityBlocked) return;
    if (refreshFlight) return refreshFlight;
    const version = revision;
    refreshFlight = (async () => {
      gate.check();
      const next = await ports.entry.readRegistry();
      if (!next || !current() || version !== revision) return;
      next.assertCurrent();
      if (!next.enabled) {
        runtime?.dispose(); runtime = null;
        registry = next; publish();
        return;
      }
      const localProfiles = await ports.readProfiles();
      check();
      next.assertCurrent();
      if (version !== revision) return;
      registry = next;
      profiles = localProfiles;
      runtime ??= startCompanionCloud({
        api, backgroundIdentity: { api, isDeferred: error => error instanceof WorkRequestDeferred },
        host: ports.host, endpoint: ports.endpoint, humanActorId: next.humanActorId, selfDeviceId: ports.selfDeviceId,
        current, actors: () => registry?.isFresh() ? registry.registeredActors : [],
        bots: () => profiles.flatMap(profile => {
          const actor = registry?.actors.get(profile.id);
          return profile.status === 'active' && actor && canRun(profile.id)
            ? [{ botId: profile.id, actorId: actor.id, name: actor.name }] : [];
        }),
        paused: botId => profiles.some(profile => profile.id === botId && profile.status === 'paused'),
        publish, onShadowChanged: () => {
          void ports.readProfiles().then(next => {
            if (!current()) return;
            profiles = next;
            publish();
          }).catch(() => undefined);
        }, refresh,
        refreshForeground: async () => {
          invalidate();
          await refresh();
        },
        syncProfile: ports.syncProfile && (async botId => {
          const actor = registry?.registeredActors.find(candidate => candidate.externalId === botId && candidate.kind === 'bot');
          const assertCurrent = () => {
            check();
            assertActionAccess();
            if (!actor || !canRun(botId) || actor.homeDeviceId !== ports.selfDeviceId) throw new Error('NOT_HOME');
          };
          assertCurrent();
          await ports.syncProfile!(actor!, api, assertCurrent);
        }),
        media,
        store: { enabled: () => registry?.companionStore === true, transfer: media.companionTransfer },
        log: ports.log,
      });
      await runtime.reconcile(localProfiles);
      publish();
    })().catch(error => {
      if (current() && version === revision) {
        gate.observe(error);
        if (identityReadFailed(error)) {
          blockIdentity();
          return;
        }
        ports.log.warn('Companion identity refresh delayed', { status: (error as { status?: number })?.status ?? 0 });
      }
    }).finally(() => {
      refreshFlight = undefined;
      if (current() && version !== revision) void refresh();
      scheduleRefresh();
    });
    return refreshFlight;
  }

  function scheduleRefresh() {
    if (refreshTimer || !current() || identityBlocked) return;
    // The existing actor refresh also serves as the low-frequency fallback for a missed push.
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      void refreshAndConnect().then(() => work.wake());
    }, Math.min(2_147_483_647, Math.max(REGISTRY_REFRESH_MS, gate.until - Date.now())));
    refreshTimer.unref?.();
  }

  function blockIdentity() {
    identityBlocked = true;
    invalidate();
    clearTimeout(retry); retry = undefined;
    clearTimeout(refreshTimer); refreshTimer = undefined;
    socket?.terminate();
  }

  function disconnected() {
    if (!current() || identityBlocked || retry) return;
    const delay = reconnectDelay + Math.floor(Math.random() * reconnectDelay / 4);
    retry = setTimeout(() => { retry = undefined; void connect(); },
      Math.min(2_147_483_647, Math.max(delay, gate.until - Date.now())));
    retry.unref?.();
    reconnectDelay = Math.min(RECONNECT_MAX_MS, reconnectDelay * 2);
  }

  function send(ws: WebSocket, frame: object) {
    if (current() && socket === ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
  }

  async function connect() {
    if (!current() || identityBlocked || socket || connecting) return;
    connecting = true;
    const url = new URL(`${ports.endpoint}/v1/ws`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    try {
      const ws = await ports.openSocket(url);
      if (!current() || identityBlocked) { ws.terminate(); return; }
      socket = ws;
      let awaitingPong = false;
      let authorized = false;
      let subscriptionAcknowledged = false;
      let recoveredCursor = false;
      const ping = setInterval(() => {
        if (socket !== ws || !current()) { ws.terminate(); return; }
        if (ws.readyState !== ws.OPEN) return;
        if (!authorized || awaitingPong) { ws.terminate(); return; }
        awaitingPong = true;
        ws.ping();
      }, SOCKET_PING_MS);
      ping.unref?.();
      ws.on('pong', () => {
        if (awaitingPong && subscriptionAcknowledged) reconnectDelay = RECONNECT_MIN_MS;
        awaitingPong = false;
      });
      ws.on('open', () => {
        lastToken = ports.token();
        if (!lastToken) { ws.close(); return; }
        send(ws, { type: 'auth', token: lastToken });
      });
      ws.on('error', () => { if (socket === ws) ws.terminate(); });
      ws.on('close', () => {
        clearInterval(ping);
        if (socket !== ws) return;
        socket = null;
        invalidate();
        disconnected();
      });
      let subscribe: string | null = null;
      ws.on('message', raw => {
        if (!current() || socket !== ws) return;
        try {
          const event = JSON.parse(String(raw));
          if (!event || typeof event.type !== 'string') { ws.terminate(); return; }
          if (event.type === 'ready') {
            if (authorized) { ws.terminate(); return; }
            authorized = true;
            catchUp = true;
            void refresh().then(() => {
              const human = registry?.humanActorId;
              if (!human) { ws.terminate(); return; }
              subscribe = `actor:${human}`;
              send(ws, { type: 'subscribe', scope: subscribe, after: actorCursor });
            });
            return;
          }
          if (event.type === 'error' && !subscribe) {
            if (isIdentityFailure(event.error?.code ?? event.code)) { blockIdentity(); return; }
            if (lastToken === ports.token()) void ports.refreshToken().catch(() => undefined);
            ws.terminate();
            return;
          }
          if (!subscribe || event.scope !== subscribe) {
            if (event.type === 'scope_error' || event.type === 'changes') ws.terminate();
            return;
          }
          if (event.type === 'scope_error') {
            if (isIdentityFailure(event.error?.code)) { blockIdentity(); return; }
            if (recoveredCursor) { ws.terminate(); return; }
            const head = event.error?.details?.head;
            if (event.error?.code === 'CURSOR_AHEAD') actorCursor = '0';
            else if (event.error?.code === 'RESET_REQUIRED' && typeof head === 'string' && /^\d+$/.test(head)) actorCursor = head;
            else { ws.terminate(); return; }
            recoveredCursor = true;
            invalidate(); catchUp = true;
            void refresh().then(() => send(ws, { type: 'subscribe', scope: subscribe, after: actorCursor }));
            return;
          }
          // A server can acknowledge first and then repeatedly send malformed data.
          // Require a valid first batch or a healthy round trip after the acknowledgement.
          if (event.type === 'subscribed') { subscriptionAcknowledged = true; return; }
          if (event.type !== 'changes') return;
          if (typeof event.cursor !== 'string' || !/^\d+$/.test(event.cursor) || !Array.isArray(event.changes)
              || event.changes.some((change: { type?: unknown } | null) => typeof change?.type !== 'string')) {
            ws.terminate();
            return;
          }
          reconnectDelay = RECONNECT_MIN_MS;
          subscriptionAcknowledged = true;
          recoveredCursor = false;
          const actorChanged = event.changes.some((change: { type?: unknown }) => change?.type === 'actor.changed');
          const hints = new Map<string, string>();
          for (const change of event.changes) {
            if (change?.type !== 'work.available' || !Array.isArray(change.data?.work)) continue;
            for (const hint of change.data.work) if (typeof hint?.conversationId === 'string' && typeof hint?.botId === 'string')
              hints.set(hint.conversationId, hint.botId);
          }
          if (actorChanged) {
            invalidate(); catchUp = true;
            void refresh().then(() => work.wake(hints));
          } else if (hints.size) work.wake(hints);
          actorCursor = event.cursor;
          send(ws, { type: 'ack', scope: subscribe, cursor: actorCursor });
        } catch { ws.terminate(); }
      });
    } catch {
      disconnected();
    } finally { connecting = false; }
  }

  async function refreshAndConnect() {
    await refresh();
    if (registry?.enabled && !socket && !retry) void connect();
  }
  void refreshAndConnect();

  const coordinationReady = () => current() && runtime !== null && !!ports.syncProfile && !!ports.host.receiveCompanionVersion
    && !!ports.host.stopBotTurns && !!ports.host.isBotBusy;
  const withAccess = async <T>(assertAccess: () => void, run: () => Promise<T>): Promise<T> => {
    assertAccess();
    const action = { assertAccess, active: true };
    try { return await actionAccess.run(action, run); }
    finally { action.active = false; }
  };

  return {
    captureHome, canRun, hasClaimedInput: work.busy,
    assertActionAccess,
    control(assertAccess: () => void): CompanionCloudControl | null {
      const active = runtime;
      if (!active || !coordinationReady()) return null;
      return {
        transferTargets: () => withAccess(assertAccess, () => active.transferTargets()),
        transfer: (botId, target, options) => withAccess(assertAccess, async () => {
          if (!await captureHome(botId)) return { ok: false, code: 'HOME_CONFLICT' };
          return active.transfer(botId, target, options);
        }),
        flushHere: botId => withAccess(assertAccess, async () => {
          if (!await captureHome(botId)) return { ok: false, code: 'HOME_CONFLICT' };
          return active.flushHere(botId);
        }),
      };
    },
    refresh: refreshAndConnect,
    authChanged() {
      if (identityBlocked) {
        identityBlocked = false;
        actorCursor = '0';
        reconnectDelay = RECONNECT_MIN_MS;
      }
      return refreshAndConnect();
    },
    onMessage(sessionId: string) {
      const botId = profiles.find(profile => profile.canonicalSessionId === sessionId)?.id;
      if (botId && canRun(botId)) {
        runtime?.kickMirror(botId);
        runtime?.kickUploads(botId);
      }
    },
    /** Only advertise take-over once the owner and execution adapter are active. */
    ready: () => current() && registry?.enabled === true && runtime !== null,
    onLocalChange(botId: string) {
      if (!current()) return;
      runtime?.kickMirror(botId);
      runtime?.kickUploads(botId);
      queueNewRooms();
    },
    dispose() {
      shutdown.abort();
      clearTimeout(retry); clearTimeout(refreshTimer);
      const ws = socket;
      socket = null;
      ws?.terminate();
      work.invalidate();
      runtime?.dispose();
      runtime = null; registry = null;
      ports.host.homes.reset();
    },
  };
}
