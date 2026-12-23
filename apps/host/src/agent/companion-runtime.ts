import { captureReplyIdentity } from '../assembly/reply-scope.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type WebSocket from 'ws';
import { readTranscriptPage } from '../../../desktop/src/main/companion-cloud/room.js';
import { readPreference } from '../../../desktop/src/main/companion-cloud/store.js';
import { COMPANION_SESSION_CLEAR_KEY, parseCompanionSessionClear } from '../../../desktop/src/main/companion-cloud/uploader.js';
import { companionCloudView } from '../../../desktop/src/main/companion-cloud/view.js';
import { companionSnapshot } from '../../../desktop/src/main/companion-cloud/homes.js';
import type { CompanionDeletionDisposition } from '../../../desktop/src/shared/companionCloud.js';
import type { CompanionCloudSyncSetting } from '../../../desktop/src/shared/companionCloudSync.js';
import { readCompanionDeletionMarker, startCompanionCloud, type CompanionCloudHost, type CompanionCloudRuntime, type CompanionRuntimeActor } from '../../../desktop/src/main/companion-cloud/runtime.js';
import {
  companionAutomationRestoreIssues,
  currentCompanionRequestGuard,
  withoutCompanionRequestGuard,
  type CompanionApi,
  type CompanionAutomationRestoreIssue,
  type CompanionLog,
} from '../../../desktop/src/main/companion-cloud/types.js';
import type { createChatMediaCore } from '../../../desktop/src/main/maker-ipc/chatServerMediaCore.js';
import type { CompanionCloudHistoryDeps } from '../../../desktop/src/main/mcp-integrations/companionCloudHistory.js';
import { createWorkRequestGate, WorkRequestDeferred } from '../../../desktop/src/main/maker-ipc/chatWorkPolling.js';
import { createHostCompanionWork, type CompanionRoom } from './companion-work.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { CompanionDeviceIdentityMismatch, type createHostCompanionEntry } from './companion-entry.js';
import type { CompanionProfileSyncOptions, createHostCompanionLocal } from './companion-local.js';
import type { CompanionCloudControl } from '../../../desktop/src/main/companion-cloud/control.js';

import { RequestNotSentError } from '../../../desktop/src/main/serverApiClient.js';

type Profiles = Array<{
  id: string;
  status: string;
  canonicalSessionId?: string | null;
  displayName?: string;
  avatar?: string | null;
  keepCloudAvatar?: boolean;
}>;
type Registry = NonNullable<Awaited<ReturnType<ReturnType<typeof createHostCompanionEntry>['readRegistry']>>>;
type RoomMedia = ReturnType<typeof createChatMediaCore> & { dispose?(): void };

export type CompanionProfileSyncResult =
  | { synced: true; name: string; avatar: string | null; avatarSource: string | null }
  | { synced: false; reason: 'local_only' | 'not_home' | 'unavailable' | 'offline' | 'failed' };

export function needsCompanionActorProfileSync(
  profile: { status: string; displayName?: string; avatar?: string | null; keepCloudAvatar?: boolean },
  actor: Pick<CompanionRuntimeActor, 'name' | 'avatar' | 'avatarSource'>,
): boolean {
  if (profile.status !== 'active') return false;
  if (profile.displayName === undefined && profile.avatar === undefined) return false;
  if (profile.displayName !== undefined && profile.displayName !== actor.name) return true;
  if (profile.keepCloudAvatar || profile.avatar === undefined) return false;
  const saved = profile.avatar;
  const expectedSource = saved?.startsWith('cindy-media://')
    ? createHash('sha256').update(saved).digest('hex')
    : null;
  if (expectedSource) return (actor.avatarSource ?? null) !== expectedSource;
  return (actor.avatar ?? null) !== (saved || null) || (actor.avatarSource ?? null) !== null;
}

const REGISTRY_REFRESH_MS = 45_000;
const REFRESH_TIMEOUT_MS = 30_000;
const RETIREMENT_RETRY_MS = 60_000;
const DELETE_CLEANUP_WAIT_MS = 2_000;
const SOCKET_PING_MS = 30_000;
const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 60_000;
const PROFILE_SYNC_RETRY_MIN_MS = 5_000;
const PROFILE_SYNC_RETRY_MAX_MS = 60_000;
const isIdentityFailure = (code: unknown) => code === 'IDENTITY_MISMATCH';
const identityReadFailed = (error: unknown) =>
  error instanceof CompanionDeviceIdentityMismatch || (error instanceof Error && isIdentityFailure(error.message));

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(signal.reason ?? new DOMException('This operation was aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const abort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      reject(signal.reason ?? new DOMException('This operation was aborted', 'AbortError'));
    };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      resolve(value);
    }, error => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}

type CompanionReads = Pick<CompanionCloudRuntime, 'homeChoices' | 'cindyCopies' | 'transcript' | 'attachment' | 'profileConfigSnapshot'>;

export interface CompanionReadAdmission {
  signal: AbortSignal;
  assertCurrent(): void;
  assertWritable(): void;
  registerReplyCheck?(check: () => boolean): void;
  onReplyFinished?(release: () => void): void;
}

type ActorAuthority = { key: string };
type ResourceAuthority = { readers: number; denied: boolean; revision: number; denialEpoch: number };
type ResourceRead = { isCurrent(): boolean; lastDenialEpoch: number };
export function createHostCompanionAuthority() {
  return {
    key: '', revision: 0, capability: '', capabilityRevision: 0,
    actors: new Map<string, ActorAuthority>(), rooms: new Map<string, ResourceAuthority>(),
  };
}
export type CompanionReadAuthority = ReturnType<typeof createHostCompanionAuthority>;

type CompanionActions = Pick<CompanionCloudRuntime, 'deleteCompanion' | 'dismissArrivalNotices' | 'takeOver' | 'repairProfile' | 'switchHome'>;

export interface HostCompanionReadSource {
  runCloudAction?<T>(access: () => void, signal: AbortSignal, trackReply: (check: () => void) => void, run: (active: CompanionActions & CompanionSyncAction) => T | Promise<T>): Promise<T>;
  readCloud<T>(admission: CompanionReadAdmission, read: (active: CompanionReads, assertWritable: () => void) => Promise<T>): Promise<T>;
  readCloudState(): ReturnType<typeof companionCloudView>;
}

type CompanionSyncAction = Pick<CompanionCloudRuntime, 'setCloudSync'>;

export function startHostCompanionRuntime(ports: {
  entry: ReturnType<typeof createHostCompanionEntry>;
  endpoint: string;
  readAuthority?: CompanionReadAuthority;
  selfDeviceId: string;
  current(): boolean;
  request<T>(path: string, signal: AbortSignal, method?: string, body?: unknown, actorId?: string,
    assertCurrent?: () => void, readOnly?: boolean, prepareHop?: () => Promise<void> | void,
    beforeDispatch?: () => void): Promise<T>;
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
  accountPreferenceChanged(key: string): void;
  peerInboxChanged(): void;
  accountChangesResumed(missed: boolean): void;
  wakeQueued?(): void;
  removeRetired?(botId: string, disposition: CompanionDeletionDisposition, assertRetired: () => void): Promise<void>;
  log: CompanionLog;
}) {
  const shutdown = new AbortController();
  let registry: Registry | null = null;
  let runtime: CompanionCloudRuntime | null = null;
  let profiles: Profiles = [];
  let cloudSync = new Map<string, CompanionCloudSyncSetting>();
  let cloudSyncUnreadable = false;
  let cloudSyncSettling: Promise<void> | undefined;
  let cloudSyncReads = 0;
  let cloudSyncReadApplied = 0;
  const cloudSyncWrites = new Map<string, number>();
  let socket: WebSocket | null = null;
  let lastToken: string | null = null;
  let connecting = false;
  let actorCursor = '0';
  let retry: ReturnType<typeof setTimeout> | undefined;
  let reconnectDelay = RECONNECT_MIN_MS;
  let identityBlocked = false;
  let registeredHuman: string | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshFlight: Promise<void> | undefined;
  let refreshAbort: AbortController | undefined;
  let revision = 0;
  let catchUp = false;
  let changesMissed = false;
  let roomsSeen = new Set<string>();
  let lastProjection = '';
  const removing = new Set<string>();
  const retirements = new Map<string, Promise<boolean>>();
  const retirementRetryAt = new Map<string, number>();
  const profileSyncFlights = new Map<string, Promise<CompanionProfileSyncResult>>();
  const profileSyncPending = new Map<string, CompanionProfileSyncOptions | undefined>();
  const profileSyncRetry = new Map<string, { timer?: ReturnType<typeof setTimeout>; delayMs: number; loggedAt: number }>();
  const actionAccess = new AsyncLocalStorage<{ assertAccess(): void; signal?: AbortSignal; trackReply?: (check: () => void) => void; active: boolean }>();
  const readAccess = new AsyncLocalStorage<RoomRead>();
  const cloudSyncAction = new AsyncLocalStorage<{ botId: string; active: boolean }>();
  const current = () => !shutdown.signal.aborted && ports.current();
  const check = () => { if (!current() || identityBlocked) throw new Error('OWNER_CHANGED'); };
  const assertActionAccess = () => {
    const action = actionAccess.getStore();
    if (action?.active) action.assertAccess();
  };
  const authority = ports.readAuthority ?? createHostCompanionAuthority();
  function publishReadAuthority(next: Registry | null) {
    const capability = next ? JSON.stringify([ports.endpoint, ports.selfDeviceId, next.humanActorId, next.enabled,
      next.companionStore, next.directRoomClaim]) : '';
    if (capability !== authority.capability) {
      authority.capability = capability;
      authority.capabilityRevision++;
    }
    const actors = new Map<string, ActorAuthority>();
    const keys: string[] = [];
    for (const actor of next?.registeredActors ?? []) {
      if (actor.kind !== 'bot' || actor.disabled) continue;
      const key = JSON.stringify([actor.id, actor.externalId, actor.homeDeviceId ?? null]);
      const previous = authority.actors.get(actor.id);
      const identity = previous?.key === key ? previous : { key };
      if (!actors.has(actor.id)) actors.set(actor.id, identity);
      if (!actors.has(actor.externalId)) actors.set(actor.externalId, identity);
      keys.push(key);
    }
    authority.actors = actors;
    const key = JSON.stringify(keys.sort());
    if (key !== authority.key) {
      authority.key = key;
      authority.revision++;
    }
  }
  type RoomRead = CompanionReadAdmission & { resources: Map<string, ResourceRead> };
  function scopeResource(key: string, read: RoomRead | undefined) {
    let guard = read?.resources.get(key);
    if (read?.registerReplyCheck && read.onReplyFinished && !guard) {
      const proof = authority.rooms.get(key) ?? { readers: 0, denied: false, revision: 0, denialEpoch: 0 };
      authority.rooms.set(key, proof);
      proof.readers++;
      const captured = {
        isCurrent: captureReplyIdentity(() => proof.revision, () => proof.denialEpoch),
        lastDenialEpoch: proof.denialEpoch,
      };
      guard = captured;
      read.resources.set(key, captured);
      read.registerReplyCheck(() => captured.isCurrent());
      read.onReplyFinished(() => {
        if (--proof.readers === 0) authority.rooms.delete(key);
      });
    }
    return (outcome: 'deny' | 'grant' | 'observe') => {
      const proof = authority.rooms.get(key);
      if (!proof) return;
      if (outcome === 'deny') {
        if (guard && !guard.isCurrent()) {
          guard.isCurrent = captureReplyIdentity(() => proof.revision);
          return;
        }
        proof.denialEpoch++;
        if (!proof.denied) {
          proof.denied = true;
          proof.revision++;
        }
        if (guard) {
          guard.lastDenialEpoch = proof.denialEpoch;
          guard.isCurrent = captureReplyIdentity(() => proof.revision);
        }
        return;
      }
      if (!guard || guard.lastDenialEpoch !== proof.denialEpoch) {
        if (guard) guard.isCurrent = () => false;
        return;
      }
      if (outcome === 'grant' && proof.denied) {
        proof.denied = false;
        proof.revision++;
      }
      guard.lastDenialEpoch = proof.denialEpoch;
      guard.isCurrent = outcome === 'observe'
        ? captureReplyIdentity(() => proof.denialEpoch)
        : captureReplyIdentity(() => proof.revision, () => proof.denialEpoch);
    };
  }
  function scopeRoom(route: string, read: RoomRead | undefined) {
    const match = /^\/conversations\/([0-9a-f-]{1,64})\/(?:messages(?:\?|$)|media\/([0-9a-f-]{1,64})$)/i.exec(route);
    if (!match) return;
    const [, roomId, mediaId] = match;
    const room = scopeResource(roomId!, read);
    const media = mediaId && scopeResource(`${roomId}/${mediaId}`, read);
    return {
      allowed() {
        room(media ? 'observe' : 'grant');
        if (media) media('grant');
      },
      denied(error: unknown) {
        const status = (error as { status?: number } | null)?.status;
        if (status === 403 || (status === 404 && !media)) room('deny');
        else if (status === 404 && media) room('observe');
        if (media && (status === 403 || status === 404)) media('deny');
      },
    };
  }
  const gate = createWorkRequestGate(error => error as { status?: number; retryAt?: number });
  const api: CompanionApi = async <T>(path: string, method = 'GET', body?: unknown, actorId?: string) => {
    const requestGuard = currentCompanionRequestGuard();
    return withoutCompanionRequestGuard(async () => {
      assertActionAccess();
      check();
      requestGuard?.();
      gate.check();
      const read = readAccess.getStore();
      const scope = method === 'GET' ? scopeRoom(path, read) : undefined;
      const action = actionAccess.getStore();
      const explicitWrite = method !== 'GET' && action?.active === true;
      let dispatched = false;
      const baseHop = read ? (method === 'GET' ? read.assertCurrent : read.assertWritable)
        : action?.active ? () => { assertActionAccess(); check(); } : undefined;
      const beforeHop = baseHop || requestGuard
        ? () => { baseHop?.(); requestGuard?.(); }
        : undefined;
      const beforeDispatch = beforeHop && (() => {
        beforeHop();
        dispatched = true;
      });
      try {
        const signal = explicitWrite ? action.signal ?? new AbortController().signal
          : read ? AbortSignal.any([shutdown.signal, read.signal])
          : action?.signal ? AbortSignal.any([shutdown.signal, action.signal]) : shutdown.signal;
        const result = await ports.request<T>(path, signal, method, body, actorId,
          beforeHop, read !== undefined || action?.active === true, undefined, beforeDispatch);
        if (!explicitWrite) check();
        read?.assertCurrent();
        scope?.allowed();
        return result;
      } catch (error) {
        scope?.denied(error);
        gate.observe(error);
        if (error instanceof RequestNotSentError) throw error.cause ?? error;
        const status = (error as { status?: number } | null)?.status;
        if (explicitWrite && dispatched && (status === undefined || status >= 500)) {
          throw Object.assign(new Error('Companion write result is unknown'), { code: 'REMOTE_RESULT_UNKNOWN' });
        }
        throw error;
      }
    });
  };
  const media = ports.media(api, current);
  const i18n = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const work = createHostCompanionWork({
    api, current, rooms, retryNotBefore: () => gate.until,
    captureHome: captureWorkHome, deliver: ports.deliverClaimed,
    readDelivery: ports.readDelivery,
    download: media.download,
    attachmentNotice: name => i18n.t('bots.groupChat.notice.capability.ATTACHMENTS_UNAVAILABLE').replaceAll('{{name}}', () => name),
    onDelivered: botId => runtime?.kickMirror(botId),
    log: ports.log,
  });

  const registryFresh = () => registry?.isFresh() === true;

  function canRun(botId: string) {
    const actor = registry?.actors.get(botId);
    return current() && !identityBlocked && registryFresh() && !removing.has(botId)
      && !!actor && !!runtime?.installConfirmed(botId) && !runtime.isShadowed(botId) && !runtime.isLocalOnly(botId)
      && !cloudSyncUnreadable && !cloudSyncSettling;
  }

  function readLocalCloudSync(signal: AbortSignal) {
    cloudSyncReads += 1;
    const read = applyLocalCloudSync(cloudSyncReads, signal);
    const settling = read.catch(() => undefined);
    cloudSyncSettling = settling;
    void settling.finally(() => {
      if (cloudSyncSettling === settling) cloudSyncSettling = undefined;
    });
    return read;
  }

  async function applyLocalCloudSync(read: number, signal: AbortSignal) {
    const writes = new Map(cloudSyncWrites);
    try {
      const loaded = await raceWithAbort(Promise.resolve()
        .then(() => ports.host.readCloudSync?.() ?? new Map<string, CompanionCloudSyncSetting>()), signal);
      if (read <= cloudSyncReadApplied) return;
      cloudSyncReadApplied = read;
      const merged = new Map(loaded);
      for (const [botId, version] of cloudSyncWrites) {
        if (writes.get(botId) === version) continue;
        const kept = cloudSync.get(botId);
        if (kept) merged.set(botId, kept);
        else merged.delete(botId);
      }
      cloudSync = merged;
      cloudSyncUnreadable = false;
    } catch (error) {
      const reason: unknown = signal.reason;
      if (read > cloudSyncReadApplied
        && (!signal.aborted || (reason instanceof Error && reason.message === 'COMPANION_REFRESH_TIMEOUT'))) {
        cloudSyncReadApplied = read;
        cloudSyncUnreadable = true;
      }
      throw error;
    }
  }

  async function localCloudSyncSettled(signal: AbortSignal) {
    for (let settling = cloudSyncSettling; settling; settling = cloudSyncSettling === settling ? undefined : cloudSyncSettling) {
      await raceWithAbort(settling, signal);
    }
  }

  function readRegistryUnlessDeferred(maxAgeMs: number | undefined, signal: AbortSignal) {
    try {
      gate.check();
      return raceWithAbort(ports.entry.readRegistry(maxAgeMs, signal), signal);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  function cloudSyncWritingHost(): CompanionCloudHost {
    const write = ports.host.writeCloudSync;
    const guarded: CompanionCloudHost['writeCloudSync'] = write && (async (botId, enabled, at, assertCurrent) => {
      const scope = cloudSyncAction.getStore();
      if (scope?.active !== true || scope.botId !== botId) throw new Error('COMPANION_SYNC_SCOPE_CHANGED');
      try {
        await write(botId, enabled, at, assertCurrent);
      } catch (error) {
        void readLocalCloudSync(shutdown.signal).catch(() => undefined);
        throw error;
      }
    });
    return {
      ...ports.host,
      get writeCloudSync() { return cloudSyncAction.getStore()?.active ? guarded : undefined; },
    };
  }

  async function captureHome(botId: string, { refreshOnMismatch = true } = {}) {
    if (!current() || identityBlocked) return null;
    if (!registryFresh()) await refreshAndConnect();
    if (current() && !identityBlocked && !registryFresh() && refreshFlight) await refreshAndConnect();
    if (cloudSyncSettling) await localCloudSyncSettled(shutdown.signal).catch(() => undefined);
    if (!canRun(botId)) return null;
    const version = revision;
    const actor = registry?.actors.get(botId);
    gate.check();
    const home = await ports.entry.verifyLocalHome(botId).catch(error => {
      gate.observe(error);
      if (identityReadFailed(error) && version === revision) blockIdentity();
      throw error;
    });
    if (!home || home.actorId !== actor?.id || home.deviceId !== ports.selfDeviceId
        || home.humanActorId !== registry?.humanActorId) {
      if (refreshOnMismatch && current() && version === revision) {
        invalidate();
        void refreshAndConnect();
      }
      return null;
    }
    if (version === revision && !registryFresh()) await refreshAndConnect();
    if (cloudSyncSettling) await localCloudSyncSettled(shutdown.signal).catch(() => undefined);
    if (version !== revision || !canRun(botId) || registry?.actors.get(botId)?.id !== home.actorId
        || registry?.humanActorId !== home.humanActorId) return null;
    const assertCurrent = () => {
      try { home.assertCurrent(); }
      catch { throwIpcError('PRECONDITION_FAILED', 'Companion home changed before delivery'); }
      if (revision !== version || !canRun(botId) || registry?.actors.get(botId)?.id !== home.actorId
          || registry?.humanActorId !== home.humanActorId)
        throwIpcError('PRECONDITION_FAILED', 'Companion home changed before delivery');
    };
    assertCurrent();
    return { ...home, assertCurrent };
  }

  async function captureInvitationHome(botId: string, assertCurrent: () => void) {
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(REFRESH_TIMEOUT_MS)]);
    const assertAccess = () => { signal.throwIfAborted(); check(); assertCurrent(); };
    const awaitRegistryWork = async (flight = refreshFlight) => {
      while (flight) {
        await raceWithAbort(flight, signal);
        assertAccess();
        flight = refreshFlight;
      }
    };
    const refreshFromServer = async () => {
      assertAccess();
      await awaitRegistryWork();
      assertAccess();
      const previous = registry;
      await awaitRegistryWork(refreshAndConnect(0));
      if (!registryFresh() || registry === previous) throw new Error('COMPANION_AUTHORITY_UNAVAILABLE');
    };
    const readEligibleActor = () => {
      if (!registry?.isFresh() || !runtime || runtime.isShadowed(botId)
          || !profiles.some(profile => profile.id === botId && profile.status === 'active')) return null;
      registry.assertCurrent();
      const actors = registry.registeredActors.filter(actor => actor.kind === 'bot' && actor.externalId === botId);
      return actors.length === 1 && !actors[0].disabled ? actors[0] : null;
    };
    await refreshFromServer();
    const actor = readEligibleActor();
    if (!actor) return null;
    if (actor.homeDeviceId == null) {
      const assertUnassigned = () => {
        assertAccess();
        const latest = readEligibleActor();
        if (latest?.id !== actor.id || latest.homeDeviceId != null)
          throw new Error('COMPANION_AUTHORITY_UNAVAILABLE');
      };
      await ports.request(
        `/actors/${encodeURIComponent(actor.id)}`, signal, 'PATCH',
        { homeDeviceId: ports.selfDeviceId, expectedHomeDeviceId: null }, undefined, assertUnassigned, false, undefined, assertUnassigned,
      );
      await refreshFromServer();
    }
    while (true) {
      await awaitRegistryWork();
      assertAccess();
      if (registry?.actors.get(botId)?.id !== actor.id || !runtime) return null;
      const version = revision;
      try {
        await raceWithAbort(runtime.waitForInstallCheck(botId, actor.id), signal);
        assertAccess();
        if (version !== revision) continue;
        const home = await raceWithAbort(captureHome(botId, { refreshOnMismatch: false }), signal);
        assertAccess();
        if (version === revision) return home?.actorId === actor.id && runtime?.installConfirmed(botId, actor.id) ? home : null;
      } catch (error) {
        assertAccess();
        if (version === revision) throw error;
      }
    }
  }

  async function captureScheduleHome(botId: string) {
    try {
      const home = await captureHome(botId);
      if (home) return home;
      if (!current() || identityBlocked || !registry?.isFresh() || !registry.enabled) return null;
      registry.assertCurrent();
      const actor = registry.registeredActors.find(candidate =>
        candidate.kind === 'bot' && !candidate.disabled && candidate.externalId === botId);
      return actor?.homeDeviceId && actor.homeDeviceId !== ports.selfDeviceId ? 'elsewhere' as const : null;
    } catch {
      return null;
    }
  }

  async function captureWorkHome(botId: string) {
    const proof = await captureHome(botId).catch(error => {
      if (current() && !identityBlocked && (error as { status?: number })?.status === 403)
        throw new WorkRequestDeferred(gate.until);
      throw error;
    });
    if (!proof && current() && !identityBlocked && !registryFresh()) throw new WorkRequestDeferred(gate.until);
    return proof;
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

  function findActiveHomeActor(botId: string): CompanionRuntimeActor | undefined {
    const active = registry?.registeredActors.find(
      candidate => candidate.kind === 'bot' && !candidate.disabled && candidate.externalId === botId,
    );
    if (!active || active.homeDeviceId !== ports.selfDeviceId) return undefined;
    return active;
  }

  function clearProfileSyncRetry(botId: string) {
    const state = profileSyncRetry.get(botId);
    if (state?.timer) clearTimeout(state.timer);
    profileSyncRetry.delete(botId);
  }

  function clearAllProfileSyncState() {
    for (const state of profileSyncRetry.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    profileSyncRetry.clear();
    profileSyncPending.clear();
  }

  function applySyncedActorLocally(botId: string, actor: CompanionRuntimeActor) {
    const mapped = registry?.actors.get(botId);
    if (mapped && mapped.id === actor.id) {
      mapped.name = actor.name;
      mapped.avatar = actor.avatar ?? null;
    }
    const profile = profiles.find(candidate => candidate.id === botId);
    if (profile && profile.displayName !== undefined) {
      profile.displayName = actor.name;
    }
    ports.entry.invalidate();
    publish();
  }

  async function runProfileSyncOnce(
    botId: string,
    options: CompanionProfileSyncOptions | undefined,
  ): Promise<CompanionProfileSyncResult> {
    if (!ports.syncProfile) return { synced: false, reason: 'unavailable' };
    const settle = () => localCloudSyncSettled(shutdown.signal);
    await settle();
    if (!current() || identityBlocked) return { synced: false, reason: 'unavailable' };
    if (runtime?.isLocalOnly(botId)) return { synced: false, reason: 'local_only' };
    const actor = findActiveHomeActor(botId);
    if (!actor || runtime?.isShadowed(botId)) return { synced: false, reason: 'not_home' };
    if (!canRun(botId)) return { synced: false, reason: 'unavailable' };
    const actorId = actor.id;
    const assertCurrent = () => {
      check();
      assertActionAccess();
      const latest = findActiveHomeActor(botId);
      if (!latest || latest.id !== actorId || !canRun(botId)) throw new Error('NOT_HOME');
    };
    const guardedApi: CompanionApi = async <T>(route: string, method?: string, body?: unknown, targetActorId?: string) => {
      await settle();
      assertCurrent();
      return api<T>(route, method, body, targetActorId);
    };
    assertCurrent();
    await ports.syncProfile(actor, guardedApi, assertCurrent, settle, options);
    applySyncedActorLocally(botId, actor);
    return {
      synced: true,
      name: actor.name,
      avatar: actor.avatar ?? null,
      avatarSource: actor.avatarSource ?? null,
    };
  }

  function syncActorProfile(
    botId: string,
    options: CompanionProfileSyncOptions | undefined,
  ): Promise<CompanionProfileSyncResult> {
    const existing = profileSyncFlights.get(botId);
    if (existing) {
      const prior = profileSyncPending.get(botId);
      const merged: CompanionProfileSyncOptions | undefined = !profileSyncPending.has(botId)
        ? options
        : { preserveCloudAvatar: prior?.preserveCloudAvatar === true && options?.preserveCloudAvatar === true };
      profileSyncPending.set(botId, merged);
      return existing;
    }
    clearProfileSyncRetry(botId);
    let flight: Promise<CompanionProfileSyncResult> | undefined;
    flight = (async (): Promise<CompanionProfileSyncResult> => {
      let currentOptions = options;
      let lastResult: CompanionProfileSyncResult = { synced: false, reason: 'unavailable' };
      try {
        for (;;) {
          try {
            lastResult = await runProfileSyncOnce(botId, currentOptions);
            if (lastResult.synced) clearProfileSyncRetry(botId);
          } catch (error) {
            const code = error instanceof Error ? error.message : 'PROFILE_SYNC_FAILED';
            const offline = (error as { status?: number } | null)?.status === undefined;
            lastResult = {
              synced: false,
              reason: code === 'NOT_HOME' ? 'not_home' : offline ? 'offline' : 'failed',
            };
            if (current() && !identityBlocked && code !== 'NOT_HOME' && code !== 'PROFILE_UNAVAILABLE') {
              const prev = profileSyncRetry.get(botId);
              const delayMs = prev
                ? Math.min(PROFILE_SYNC_RETRY_MAX_MS, prev.delayMs * 2)
                : PROFILE_SYNC_RETRY_MIN_MS;
              const now = Date.now();
              const shouldLog = !prev || now - prev.loggedAt >= PROFILE_SYNC_RETRY_MAX_MS;
              if (shouldLog) {
                ports.log.warn('Companion actor profile sync will retry', {
                  botId,
                  code: /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'PROFILE_SYNC_FAILED',
                });
              }
              const timer = setTimeout(() => {
                const entry = profileSyncRetry.get(botId);
                if (entry) entry.timer = undefined;
                scheduleProfileSyncs();
              }, Math.min(2_147_483_647, Math.max(delayMs, gate.until - now)));
              timer.unref?.();
              profileSyncRetry.set(botId, {
                timer,
                delayMs,
                loggedAt: shouldLog ? now : prev.loggedAt,
              });
            }
            break;
          }
          if (!profileSyncPending.has(botId)) break;
          currentOptions = profileSyncPending.get(botId);
          profileSyncPending.delete(botId);
          if (!current() || identityBlocked) break;
        }
        return lastResult;
      } finally {
        if (profileSyncFlights.get(botId) === flight) profileSyncFlights.delete(botId);
      }
    })();
    profileSyncFlights.set(botId, flight);
    return flight;
  }

  function scheduleProfileSyncs() {
    if (!ports.syncProfile || !current() || identityBlocked || !registryFresh()) return;
    for (const profile of profiles) {
      if (!canRun(profile.id)) continue;
      const actor = findActiveHomeActor(profile.id);
      if (!actor) continue;
      if (!needsCompanionActorProfileSync(profile, actor)) {
        clearProfileSyncRetry(profile.id);
        continue;
      }
      if (profileSyncFlights.has(profile.id)) continue;
      if (profileSyncRetry.get(profile.id)?.timer) continue;
      void syncActorProfile(profile.id, undefined);
    }
  }

  function publish() {
    if (!current()) return;
    ports.host.homes.update(companionSnapshot({ enabled: registry?.enabled === true, selfDeviceId: registry ? ports.selfDeviceId : null,
      humanActorId: registry?.humanActorId ?? null, actors: registry?.registeredActors ?? [], demotedBotIds: runtime?.shadowIds() ?? [] }));
    const projection = JSON.stringify([ports.host.homes.snapshot(), profiles]);
    if (projection !== lastProjection) {
      lastProjection = projection;
      ports.changed();
    }
    queueNewRooms();
    ports.wakeQueued?.();
    scheduleProfileSyncs();
  }

  function invalidate() {
    revision += 1;
    registry = null;
    ports.entry.invalidate();
    const abort = refreshAbort;
    refreshAbort = undefined;
    refreshFlight = undefined;
    abort?.abort(new Error('COMPANION_INVALIDATED'));
  }

  function retiredSnapshot(actor: CompanionRuntimeActor) {
    const snapshot = registry;
    if (!snapshot?.isFresh()) return null;
    const matching = snapshot.registeredActors.filter(candidate => candidate.kind === 'bot' && candidate.externalId === actor.externalId);
    const verified = matching[0];
    const stateEntry = runtime?.state.bot(actor.externalId);
    return matching.length === 1 && verified?.id === actor.id && verified.disabled === true
      && verified.homeDeviceId === null && (!stateEntry || stateEntry.actorId === actor.id)
      ? snapshot : null;
  }

  function removeRetiredCopy(actor: CompanionRuntimeActor): Promise<boolean> {
    const { externalId: botId, id: actorId } = actor;
    const pending = retirements.get(actorId);
    if (pending) return pending;
    const remove = ports.removeRetired;
    if (!remove) return Promise.reject(new Error('COMPANION_CLEANUP_UNAVAILABLE'));
    const assertRetired = () => {
      check();
      const snapshot = retiredSnapshot(actor);
      if (!snapshot) throw new Error('COMPANION_RETIREMENT_CHANGED');
      snapshot.assertCurrent();
    };
    const cleanup = actionAccess.exit(() => Promise.resolve().then(async () => {
      assertRetired();
      const marker = await readCompanionDeletionMarker(api, actorId, actor.deleteDisposition);
      if (!marker) {
        retirementRetryAt.set(actorId, Date.now() + RETIREMENT_RETRY_MS);
        return false;
      }
      assertRetired();
      await remove(botId, marker.disposition, assertRetired);
      retirementRetryAt.delete(actorId);
      if (current()) {
        profiles = profiles.filter(profile => profile.id !== botId);
        publish();
      }
      return true;
    }).catch(error => {
      const now = Date.now();
      if (current() && now >= (retirementRetryAt.get(actorId) ?? 0)) {
        retirementRetryAt.set(actorId, now + RETIREMENT_RETRY_MS);
        const reason = error instanceof Error ? error.message : '';
        ports.log.warn('Retired Host companion cleanup will retry', {
          code: reason === 'OWNER_CHANGED' || reason === 'COMPANION_RETIREMENT_CHANGED' ? reason : 'CLEANUP_FAILED',
        });
      }
      throw error;
    })).finally(() => retirements.delete(actorId));
    retirements.set(actorId, cleanup);
    return cleanup;
  }

  async function cleanConfirmedRetirement(actor: CompanionRuntimeActor): Promise<boolean> {
    if (retiredSnapshot(actor)) {
      try {
        return await removeRetiredCopy(actor);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'COMPANION_RETIREMENT_CHANGED') throw error;
      }
    }
    await refreshFlight;
    if (!retiredSnapshot(actor)) {
      if (registry) invalidate();
      await refresh();
    }
    return removeRetiredCopy(actor);
  }

  async function refresh(maxAgeMs?: number): Promise<void> {
    if (!current() || identityBlocked) return;
    if (refreshFlight) {
      const flight = refreshFlight;
      const localSync = readLocalCloudSync(refreshAbort?.signal ?? shutdown.signal);
      return localSync.catch(() => undefined).then(() => flight);
    }
    const version = revision;
    let refreshed = false;
    const attempt = new AbortController();
    const onShutdown = () => attempt.abort(shutdown.signal.reason);
    shutdown.signal.addEventListener('abort', onShutdown, { once: true });
    const timeout = setTimeout(() => {
      attempt.abort(new Error('COMPANION_REFRESH_TIMEOUT'));
    }, REFRESH_TIMEOUT_MS);
    timeout.unref?.();
    refreshAbort = attempt;
    let flight: Promise<void> | undefined;
    flight = cloudSyncAction.exit(() => (async () => {
      const localSync = readLocalCloudSync(attempt.signal);
      void localSync.catch(() => undefined);
      const registryRead = readRegistryUnlessDeferred(maxAgeMs, attempt.signal);
      void registryRead.catch(() => undefined);
      await localSync;
      if (attempt.signal.aborted || !current() || version !== revision) return;
      const next = await registryRead;
      await localCloudSyncSettled(attempt.signal);
      if (attempt.signal.aborted || !next?.isFresh() || !current() || version !== revision) return;
      next.assertCurrent();
      if (registeredHuman && next.humanActorId !== registeredHuman) {
        blockIdentity();
        return;
      }
      registeredHuman = next.humanActorId;
      work.retireChangedHomes(room => next.actors.get(room.botId)?.id === room.actorId);
      if (!next.enabled) {
        runtime?.dispose(); runtime = null;
        registry = next;
        publishReadAuthority(next);
        refreshed = true;
        publish();
        return;
      }
      const localProfiles = await raceWithAbort(ports.readProfiles(), attempt.signal);
      if (attempt.signal.aborted) return;
      check();
      next.assertCurrent();
      if (version !== revision) return;
      registry = next;
      publishReadAuthority(next);
      profiles = localProfiles;
      runtime ??= startCompanionCloud({
        api, backgroundIdentity: { api, isDeferred: error => error instanceof WorkRequestDeferred },
        host: cloudSyncWritingHost(), endpoint: ports.endpoint, humanActorId: next.humanActorId, selfDeviceId: ports.selfDeviceId,
        hotWindowPruneIntervalMs: 0,
        onRetiredCopy: ports.removeRetired && (actor => {
          if (!retirements.has(actor.id) && Date.now() >= (retirementRetryAt.get(actor.id) ?? 0)) {
            void removeRetiredCopy(actor).catch(() => undefined);
          }
        }),
        current, assertWriteAccess: assertActionAccess,
        actors: () => registry?.isFresh() ? registry.registeredActors : [],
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
          const result = await runProfileSyncOnce(botId, undefined);
          if (!result.synced) {
            throw new Error(result.reason === 'not_home' ? 'NOT_HOME' : 'PROFILE_SYNC_UNAVAILABLE');
          }
        }),
        media,
        deleteDisposition: () => registry?.companionDeleteDisposition === true,
        store: { enabled: () => registry?.companionStore === true, transfer: media.companionTransfer },
        cloudSync: {
          read: botId => cloudSync.get(botId) ?? { off: false },
          set: (botId, setting) => {
            cloudSyncWrites.set(botId, (cloudSyncWrites.get(botId) ?? 0) + 1);
            cloudSync = new Map(cloudSync).set(botId, setting);
          },
          offIds: () => [...cloudSync].flatMap(([botId, setting]) => setting.off ? [botId] : []),
          settling: () => cloudSyncSettling,
        },
        log: ports.log,
      });
      for (;;) {
        await localCloudSyncSettled(attempt.signal);
        if (attempt.signal.aborted || !current() || version !== revision) return;
        const settledRead = cloudSyncReads;
        await raceWithAbort(runtime.reconcile(localProfiles), attempt.signal);
        if (attempt.signal.aborted || !current() || version !== revision) return;
        refreshed = true;
        publish();
        if (cloudSyncReads === settledRead && !cloudSyncSettling) {
          if (refreshAbort === attempt) refreshAbort = undefined;
          if (refreshFlight === flight) refreshFlight = undefined;
          break;
        }
      }
    })()).catch(error => {
      if (current() && version === revision) {
        if (attempt.signal.aborted && error instanceof Error && error.message === 'COMPANION_REFRESH_TIMEOUT') {
          ports.entry.invalidate();
          ports.log.warn('Companion identity refresh timed out', { timeoutMs: REFRESH_TIMEOUT_MS });
          return;
        }
        gate.observe(error);
        if (identityReadFailed(error)) {
          blockIdentity();
          return;
        }
        ports.log.warn('Companion identity refresh delayed', { status: (error as { status?: number })?.status ?? 0 });
      }
    }).finally(() => {
      clearTimeout(timeout);
      shutdown.signal.removeEventListener('abort', onShutdown);
      if (refreshAbort === attempt) refreshAbort = undefined;
      if (refreshFlight === flight) refreshFlight = undefined;
      if (current() && version !== revision) {
        if (!refreshFlight) void refresh();
      } else {
        scheduleRefresh(refreshed);
      }
    });
    refreshFlight = flight;
    return flight;
  }

  function scheduleRefresh(refreshed: boolean) {
    if (refreshTimer || !current() || identityBlocked) return;
    const refreshAge = Math.round(REGISTRY_REFRESH_MS * (0.9 + Math.random() * 0.2));
    const age = refreshed ? registry?.ageMs() ?? 0 : 0;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      void refreshAndConnect(refreshAge).then(() => work.wake());
    }, Math.min(2_147_483_647, Math.max(0, refreshAge - age, gate.until - Date.now())));
    refreshTimer.unref?.();
  }

  function blockIdentity() {
    identityBlocked = true;
    clearAllProfileSyncState();
    publishReadAuthority(null);
    revision += 1;
    registry = null;
    ports.entry.setIdentityBlocked(true);
    const abort = refreshAbort;
    refreshAbort = undefined;
    refreshFlight = undefined;
    abort?.abort(new Error('IDENTITY_MISMATCH'));
    work.invalidate();
    runtime?.dispose(); runtime = null;
    publish();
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
      let unsubscribedPings = 0;
      const ping = setInterval(() => {
        if (socket !== ws || !current()) { ws.terminate(); return; }
        if (ws.readyState !== ws.OPEN) return;
        if (!authorized || awaitingPong) { ws.terminate(); return; }
        if (!subscriptionAcknowledged && ++unsubscribedPings >= 2) { ws.terminate(); return; }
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
              const human = registryFresh() ? registry?.humanActorId : undefined;
              if (!human) { ws.terminate(); return; }
              subscribe = `actor:${human}`;
              send(ws, { type: 'subscribe', scope: subscribe, after: actorCursor });
              changesResumed();
            });
            return;
          }
          if (event.type === 'error' && !subscribe) {
            const code = event.error?.code ?? event.code;
            if (isIdentityFailure(code)) { blockIdentity(); return; }
            if (code !== 'FORBIDDEN' && code !== 'PERMISSION_DENIED' && lastToken === ports.token())
              void ports.refreshToken().catch(() => undefined);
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
            changesMissed = true;
            invalidate(); catchUp = true;
            void refresh().then(() => {
              if (!registryFresh()) { ws.terminate(); return; }
              send(ws, { type: 'subscribe', scope: subscribe, after: actorCursor });
              changesResumed();
            });
            return;
          }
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
            if (change?.type === 'preference.changed' && typeof change.entityId === 'string') ports.accountPreferenceChanged(change.entityId);
            if (change?.type === 'inbox.changed') ports.peerInboxChanged();
            if (change?.type !== 'work.available' || !Array.isArray(change.data?.work)) continue;
            for (const hint of change.data.work) if (typeof hint?.conversationId === 'string' && typeof hint?.botId === 'string')
              hints.set(hint.conversationId, hint.botId);
          }
          if (actorChanged) {
            invalidate(); catchUp = true;
            void refresh().then(() => work.wake(hints));
          } else if (hints.size) {
            if (cloudSyncSettling) void localCloudSyncSettled(shutdown.signal).then(() => { if (current()) work.wake(hints); }, () => undefined);
            else work.wake(hints);
          }
          actorCursor = event.cursor;
          send(ws, { type: 'ack', scope: subscribe, cursor: actorCursor });
        } catch { ws.terminate(); }
      });
    } catch {
      disconnected();
    } finally { connecting = false; }
  }

  function changesResumed(): void {
    const missed = changesMissed;
    changesMissed = false;
    try { ports.accountChangesResumed(missed); }
    catch { ports.log.warn('Account change resume listener failed'); }
  }

  async function refreshAndConnect(maxAgeMs?: number) {
    await refresh(maxAgeMs);
    if (registry?.enabled && !socket && !retry) void connect();
  }
  void refreshAndConnect();

  const coordinationReady = () => current() && !identityBlocked && runtime !== null && !!ports.syncProfile && !!ports.host.receiveCompanionVersion
    && !!ports.host.stopBotTurns && !!ports.host.isBotBusy;
  const withAccess = async <T>(assertAccess: () => void, run: () => T | Promise<T>, signal?: AbortSignal, trackReply?: (check: () => void) => void): Promise<T> => {
    assertAccess();
    const action = { assertAccess, signal, trackReply, active: true };
    try { return await actionAccess.run(action, run); }
    finally { action.active = false; }
  };

  return {
    captureHome, captureInvitationHome, captureScheduleHome, canRun, hasClaimedInput: work.busy,
    historyRuntime: (botId?: string): ReturnType<CompanionCloudHistoryDeps['getRuntime']> => {
      if (!current() || identityBlocked || !runtime || (botId && runtime.isLocalOnly(botId))) return null;
      return registryFresh() && registry?.enabled && !cloudSyncUnreadable && !cloudSyncSettling ? runtime : 'unavailable';
    },
    shadowCheck(): ((botId: string) => boolean) | null {
      const active = runtime;
      return active ? botId => active.isShadowed(botId) : null;
    },
    isLocalOnly(botId: string): boolean {
      return runtime?.isLocalOnly(botId) === true;
    },
    runCloudAction<T>(access: () => void, signal: AbortSignal, trackReply: (check: () => void) => void, run: (active: CompanionActions & CompanionSyncAction) => T | Promise<T>) {
      check();
      const active = runtime;
      const authorization = authority.capabilityRevision;
      if (!active || !registry?.enabled || !registry.isFresh())
        throwIpcError('PRECONDITION_FAILED', 'Cloud companions are not ready');
      const assertAuthorized = () => {
        access();
        if (runtime !== active || !registry?.isFresh() || authority.capabilityRevision !== authorization)
          throwIpcError('PRECONDITION_FAILED', 'Cloud companion authorization changed');
      };
      return withAccess(assertAuthorized, () => {
        const actions = {
          ...active,
          async repairProfile(botId: string, request: Parameters<CompanionActions['repairProfile']>[1]) {
            if (request.action !== 'read') return active.repairProfile(botId, request);
            const target = authority.actors.get(botId);
            const targetIsCurrent = captureReplyIdentity(() => authority.actors.get(botId));
            const result = await active.repairProfile(botId, request);
            if (result.ok && result.draft) {
              trackReply(() => {
                if (!target || !targetIsCurrent())
                  throwIpcError('PRECONDITION_FAILED', 'Cloud companion changed');
              });
            }
            return result;
          },
          dismissArrivalNotices(botId: string) {
            active.dismissArrivalNotices(botId);
            publish();
          },
          async setCloudSync(...[botId, enabled, options]: Parameters<CompanionSyncAction['setCloudSync']>) {
            await localCloudSyncSettled(signal);
            if (enabled === true && cloudSyncUnreadable) return { ok: false as const, code: 'BUSY' as const };
            const scope = { botId, active: true };
            try {
              return await cloudSyncAction.run(scope, () => active.setCloudSync(botId, enabled, options));
            } finally {
              scope.active = false;
            }
          },
        };
        return run(actions);
      }, signal, trackReply);
    },
    async readCloud<T>(admission: CompanionReadAdmission, read: (active: CompanionReads, assertWritable: () => void) => Promise<T>) {
      admission.assertCurrent();
      const active = runtime;
      const assertCurrent = () => {
        admission.assertCurrent();
        if (!current() || identityBlocked || !registry?.isFresh())
          throwIpcError('PRECONDITION_FAILED', 'Cloud companions are not ready');
      };
      if (!active) throwIpcError('PRECONDITION_FAILED', 'Cloud companions are not ready');
      assertCurrent();
      const assertWritable = () => { assertCurrent(); admission.assertWritable(); };
      const result = await readAccess.run({ ...admission, assertCurrent, assertWritable, resources: new Map() }, () => read(active, assertWritable));
      assertCurrent();
      return result;
    },
    async readCloudState() {
      const snapshot = ports.host.homes.snapshot();
      return companionCloudView(snapshot, ports.host.listDevices ?? (async () => []),
        botId => runtime?.arrivalNotices(botId) ?? []);
    },
    async deleteHere(
      botId: string,
      expectedActorId: string,
      options: { confirmName?: string; keepLocalProject?: boolean },
      assertAccess: () => void,
    ) {
      return withAccess(assertAccess, async () => {
        const active = runtime;
        const home = await captureHome(botId);
        const actor = registry?.registeredActors.find(candidate => candidate.id === expectedActorId && candidate.externalId === botId);
        if (!ports.removeRetired || !active || !home || !actor || home.actorId !== actor.id || removing.has(botId)) {
          throwIpcError('PRECONDITION_FAILED', 'Buddy is no longer available on this computer');
        }
        home.assertCurrent();
        removing.add(botId);
        try {
          const retired = await active.retireHere(botId, actor.id, { keepLocalProject: options.keepLocalProject === true }).catch(error => {
            actionAccess.exit(() => { invalidate(); void refreshAndConnect(); });
            throw error;
          });
          if (!retired) throwIpcError('PRECONDITION_FAILED', 'Buddy is no longer available on this computer');
          work.retireChangedHomes(room => room.actorId !== actor.id);
        } catch (error) {
          removing.delete(botId);
          throw error;
        }

        const cleanup = actionAccess.exit(() => cleanConfirmedRetirement(actor))
          .catch(() => false)
          .finally(() => removing.delete(botId));
        const deadline = Promise.withResolvers<false>();
        const timer = setTimeout(deadline.resolve, DELETE_CLEANUP_WAIT_MS, false);
        timer.unref();
        try {
          return { cleanupPending: !await Promise.race([cleanup, deadline.promise]) };
        } finally {
          clearTimeout(timer);
        }
      });
    },
    captureHeldCloudReads(isHeldScopeCurrent: () => boolean): HostCompanionReadSource | null {
      const active = runtime;
      const authority = registry;
      if (!active || identityBlocked || !authority?.isFresh()) return null;
      const snapshot = ports.host.homes.snapshot();
      const known = new Map(snapshot.actors.flatMap(actor => {
        const state = active.state.bot(actor.externalId);
        return state?.actorId === actor.id && state.roomId && /^[0-9a-f-]{1,64}$/i.test(state.roomId)
          ? [[actor.externalId, { roomId: state.roomId, actorId: actor.id }] as const]
          : [];
      }));
      const unavailable = () => throwIpcError('PRECONDITION_FAILED', 'Cloud companion data is not available while the profile is held');
      const check = () => { if (!isHeldScopeCurrent()) unavailable(); };
      return {
        readCloudState() {
          check();
          const disk = ports.host.openState(ports.endpoint, authority.humanActorId, isHeldScopeCurrent);
          const actorIds = new Map(snapshot.actors.map(actor => [actor.externalId, actor.id]));
          return companionCloudView(snapshot, ports.host.listDevices ?? (async () => []), id => {
            const entry = disk.bot(id);
            return entry?.actorId === actorIds.get(id) ? entry?.arrivalNotices ?? [] : [];
          });
        },
        async readCloud(admission, read) {
          const assertCurrent = () => { admission.assertCurrent(); check(); };
          assertCurrent();
          return read({
            homeChoices: unavailable, cindyCopies: unavailable, attachment: unavailable, profileConfigSnapshot: unavailable,
            async transcript(botId, before) {
              const room = known.get(botId);
              if (!room) return unavailable();
              const read = { ...admission, resources: new Map() };
              const api: CompanionApi = async <T>(route: string, _method?: string, _body?: unknown, actorId?: string) => {
                assertCurrent();
                gate.check();
                const scope = scopeRoom(route, read);
                try {
                  const result = await ports.request<T>(route, admission.signal, 'GET', undefined, actorId, assertCurrent, true, undefined, assertCurrent);
                  assertCurrent();
                  scope?.allowed();
                  return result;
                } catch (error) {
                  scope?.denied(error);
                  gate.observe(error);
                  throw error;
                }
              };
              const result = await readTranscriptPage(api, room.roomId, room.actorId, before);
              assertCurrent();
              const oldest = result.messages[0];
              if (!oldest) return result;
              const clear = await readPreference(api, room.actorId, COMPANION_SESSION_CLEAR_KEY);
              assertCurrent();
              const clearedAt = parseCompanionSessionClear(clear?.value);
              if (clearedAt === null || oldest.createdAt > clearedAt) return result;
              return { messages: result.messages.filter(message => message.createdAt > clearedAt) };
            },
          }, unavailable);
        },
      };
    },
    projectAutomationRestoreIssues(botId: string) {
      const actor = registry?.actors.get(botId);
      const state = runtime?.state.bot(botId);
      if (!actor || !current() || identityBlocked || !registryFresh() ||
          !runtime?.installConfirmed(botId) || runtime.isShadowed(botId)) return;
      if (state?.actorId !== actor.id) return {};
      return Object.fromEntries(Object.entries(state.automationRestoreIssues ?? {}).filter(
        (entry): entry is [string, CompanionAutomationRestoreIssue] =>
          companionAutomationRestoreIssues.some(reason => reason === entry[1]),
      ));
    },
    assertActionAccess,
    trackActionReply(check: () => void) {
      actionAccess.getStore()?.trackReply?.(check);
    },
    control(assertAccess: () => void): CompanionCloudControl | null {
      const active = runtime;
      if (!active || !coordinationReady()) return null;
      return {
        transferTargets: botId => withAccess(assertAccess, () => active.transferTargets(botId)),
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
        registeredHuman = undefined;
        ports.entry.setIdentityBlocked(false);
        actorCursor = '0';
        reconnectDelay = RECONNECT_MIN_MS;
      }
      return refreshAndConnect();
    },
    notifyProfileChanged(botId: string, options?: CompanionProfileSyncOptions) {
      if (!current() || identityBlocked) return;
      clearProfileSyncRetry(botId);
      void ports.readProfiles().then(next => {
        if (!current() || identityBlocked) return;
        profiles = next;
        if (ports.syncProfile && canRun(botId)) {
          const profile = profiles.find(candidate => candidate.id === botId);
          const actor = findActiveHomeActor(botId);
          if (profile && actor && needsCompanionActorProfileSync(profile, actor)) {
            void syncActorProfile(botId, options);
          }
        }
        publish();
      }).catch(() => undefined);
    },
    async syncProfileNow(botId: string, options?: CompanionProfileSyncOptions): Promise<CompanionProfileSyncResult> {
      if (!ports.syncProfile || !current() || identityBlocked) return { synced: false, reason: 'unavailable' };
      if (!registryFresh()) await refreshAndConnect();
      if (cloudSyncSettling) await localCloudSyncSettled(shutdown.signal).catch(() => undefined);
      if (!current() || identityBlocked) return { synced: false, reason: 'unavailable' };
      try {
        const next = await ports.readProfiles();
        if (current() && !identityBlocked) profiles = next;
      } catch {}
      if (runtime?.isLocalOnly(botId)) return { synced: false, reason: 'local_only' };
      if (!registry?.enabled || !registryFresh()) return { synced: false, reason: 'offline' };
      if (runtime?.isShadowed(botId) || !findActiveHomeActor(botId)) return { synced: false, reason: 'not_home' };
      if (!canRun(botId)) return { synced: false, reason: 'unavailable' };
      return syncActorProfile(botId, options);
    },
    onMessage(sessionId: string) {
      const botId = profiles.find(profile => profile.canonicalSessionId === sessionId)?.id;
      if (botId && canRun(botId)) {
        runtime?.kickMirror(botId);
        runtime?.kickUploads(botId);
      }
    },
    ready: () => current() && registryFresh() && registry?.enabled === true && runtime !== null,
    dispose(keepAttachments = false) {
      shutdown.abort();
      clearAllProfileSyncState();
      const abort = refreshAbort;
      refreshAbort = undefined;
      refreshFlight = undefined;
      abort?.abort(shutdown.signal.reason);
      clearTimeout(retry); retry = undefined;
      clearTimeout(refreshTimer); refreshTimer = undefined;
      const ws = socket;
      socket = null;
      ws?.terminate();
      work.invalidate();
      runtime?.dispose();
      if (!keepAttachments) media.dispose?.();
      runtime = null; registry = null;
      ports.host.homes.reset();
    },
  };
}
