import { useEffect, useRef, useSyncExternalStore } from 'react';
import {
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_LIST_CHANNEL,
  parseRemoteResourceChangedPayload,
  type RemoteCollectionListRequest,
} from '@cindy/device-link';
import { useAuth } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createCoalescedRefresh } from '@/lib/coalescedRefresh';
import { createLogger } from '@/lib/logger';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { extractIpcError } from '@/utils/ipcError';
import { acknowledgeRemoteBotRead, getBotReadStateSyncStatus, getRemoteBotReadAt, seedRemoteBotReadState, subscribeBotReadState } from './botReadState';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { startDeviceLinkFirstConnectionWatch } from '@/features/device-link/deviceLinkFirstConnection';
import {
  getRemoteResourcePeerEpoch,
  invalidateRemoteResourcePeer,
  normalizeRemotePeerAppVersion,
  noteRemoteResourcePeerVersion,
  remoteResourceCollectionCooldown,
  subscribeRemoteResourcePeerEvents,
} from '@/features/device-link/remoteResourceCollectionCooldown';
import { createRemoteResourceReadRetry } from '@/features/device-link/remoteResourceReadRetry';
import { useCompanionCloud, companionCloudApi } from './companionCloudStore';
import { parseRemoteBots, remoteBotCreatedTaskIds, remoteBotReplyFields, type RemoteBot } from './remoteBotRoster';
import { setRemoteBotsSnapshot, supportsTopicReads, topicReadSupport } from './remoteBotsSnapshot';

const log = createLogger('RemoteBots');
const CACHE_PREFIX = 'cindy.remoteBots.v1.';
const CACHE_MAX_LENGTH = 256 * 1024;
const CACHE_WRITE_DELAY_MS = 400;
let owner: string | null = null;
let snapshot: RemoteBot[] = [];
let cindyIds = new Set<string>();
let cacheWriteTimer: ReturnType<typeof setTimeout> | undefined;
let pendingImmediateWriteOwner: DataOwnerGeneration | undefined;
let lastSaved: string | undefined;
const listeners = new Set<() => void>();
const publish = (next: RemoteBot[]) => {
  next = next.map(bot => cindyIds.has(bot.id) ? { ...bot, templateId: 'cindy' } : bot);
  snapshot = next.map(bot => ({
    ...bot,
    ...(!bot.online ? { hasPendingChoice: undefined, teammateActivity: undefined, generation: undefined } : {}),
    readAt: getRemoteBotReadAt(bot.deviceId, bot.id),
  }));
  setRemoteBotsSnapshot(owner ? snapshot : empty, owner);
  listeners.forEach((fn) => fn());
};

function cancelCacheWrite(): void {
  clearTimeout(cacheWriteTimer);
  cacheWriteTimer = undefined;
}

function queueCacheWrite(dataOwner: DataOwnerGeneration, immediate = false): void {
  const targetOwner = dataOwner.dataOwnerId;
  if (!targetOwner || targetOwner !== owner || !isDataOwnerGenerationCurrent(dataOwner)) return;
  cancelCacheWrite();
  if (isSecondaryWindow()) return;
  const key = CACHE_PREFIX + targetOwner;
  const writeImmediately = immediate || (pendingImmediateWriteOwner !== undefined
    && isDataOwnerGenerationCurrent(pendingImmediateWriteOwner));
  const write = () => {
    cacheWriteTimer = undefined;
    if (owner !== targetOwner || !isDataOwnerGenerationCurrent(dataOwner) || isSecondaryWindow()) return;
    const status = getBotReadStateSyncStatus();
    if (status.phase !== 'ready') {
      if (writeImmediately) pendingImmediateWriteOwner = dataOwner;
      return;
    }
    pendingImmediateWriteOwner = undefined;
    if (status.corruptSources.includes(key)) return;
    try {
      const value = JSON.stringify(snapshot
        .filter(bot => !revokedDevicesStore.has(bot.deviceId))
        .map(bot => {
          const cached = { ...bot, online: false };
          delete cached.readAt;
          delete cached.hasPendingChoice;
          return cached;
        }));
      if (value === lastSaved || value.length > CACHE_MAX_LENGTH) return;
      window.localStorage.setItem(key, value);
      lastSaved = value;
    } catch { }
  };
  if (writeImmediately) write();
  else cacheWriteTimer = setTimeout(write, CACHE_WRITE_DELAY_MS);
}

function publishRoster(next: RemoteBot[], dataOwner: DataOwnerGeneration, immediate = false): void {
  publish(next);
  queueCacheWrite(dataOwner, immediate);
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const empty: RemoteBot[] = [];

export function readRemoteBots(): readonly RemoteBot[] {
  return owner ? snapshot : empty;
}

export function useRemoteBotsMirror(): readonly RemoteBot[] {
  return useSyncExternalStore(subscribe, readRemoteBots, readRemoteBots);
}

export function useRemoteBots(): readonly RemoteBot[] {
  const { dataOwnerId, isAuthenticated } = useAuth();
  const rows = useSyncExternalStore(subscribe, () => snapshot);
  return isAuthenticated && owner === dataOwnerId ? rows : empty;
}

export function useRemoteCindyIds(): ReadonlySet<string> {
  const { dataOwnerId, isAuthenticated } = useAuth();
  const ids = useSyncExternalStore(subscribe, () => cindyIds);
  return isAuthenticated && owner === dataOwnerId ? ids : EMPTY_CINDY_IDS;
}
const EMPTY_CINDY_IDS: ReadonlySet<string> = new Set();

let retryRoster: ((deviceId: string) => void) | undefined;

export function retryRemoteBotRoster(deviceId: string): void {
  retryRoster?.(deviceId);
}

export async function setRemoteBotPinned(deviceId: string, botId: string, pinned: boolean): Promise<void> {
  const requestOwner = getDataOwnerGeneration();
  const bot = snapshot.find(row => row.deviceId === deviceId && row.id === botId);
  if (!owner || requestOwner.dataOwnerId !== owner || !bot?.online || typeof bot.pinned !== 'boolean' || revokedDevicesStore.has(deviceId)) {
    throw new Error('Buddy unavailable');
  }
  await window.electronAPI.deviceLink.invoke(deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, [{
    client: { protocolVersion: 1, primitives: [] },
    collectionId: 'teammates',
    actionId: 'pin',
    resourceRef: { collectionId: 'teammates', kind: 'bot', id: botId },
    input: { pinned },
  }]);
  if (isDataOwnerGenerationCurrent(requestOwner)) retryRemoteBotRoster(deviceId);
}

interface RemoteBotSyncHostEntry {
  online: boolean;
  name: string;
  appVersion: string;
}

interface RemoteBotSyncController {
  reconcile(
    nextDevices: readonly DeviceLinkDeviceView[] | null,
    nextRevoked: ReadonlySet<string>,
  ): void;
}

export function useRemoteBotSync(): void {
  const { dataOwnerId, isAuthenticated } = useAuth();
  const devices = useDeviceLinkDeviceList();
  const cloud = useCompanionCloud();
  const dataOwner = getDataOwnerGeneration();
  const nextOwner = isAuthenticated ? (dataOwnerId ?? null) : null;
  const controllerRef = useRef<RemoteBotSyncController | null>(null);
  const actorsKey = cloud.actors.map(actor => `${actor.externalId}:${actor.homeDeviceId ?? ''}`).join(',');
  useEffect(startDeviceLinkFirstConnectionWatch, []);
  useEffect(() => {
    if (isSecondaryWindow()) return undefined;
    window.addEventListener('storage', takeOverTopicRead);
    return () => window.removeEventListener('storage', takeOverTopicRead);
  }, []);
  useEffect(() => {
    let ready = getBotReadStateSyncStatus().phase === 'ready';
    const unsubscribe = subscribeBotReadState(() => {
      if (owner !== dataOwnerId || !isDataOwnerGenerationCurrent(dataOwner)) return;
      publish(snapshot);
      const nextReady = getBotReadStateSyncStatus().phase === 'ready';
      if (nextReady && !ready) queueCacheWrite(dataOwner);
      ready = nextReady;
    });
    return () => { unsubscribe(); cancelCacheWrite(); };
  }, [dataOwnerId, dataOwner, isAuthenticated]);
  const revoked = useSyncExternalStore(
    revokedDevicesStore.subscribe,
    revokedDevicesStore.getSnapshot,
  );
  useEffect(() => {
    const updateRoster = (next: RemoteBot[], immediate = false) => publishRoster(next, dataOwner, immediate);
    if (owner !== nextOwner) {
      cancelCacheWrite();
      pendingImmediateWriteOwner = undefined;
      owner = nextOwner;
      lastSaved = undefined;
      cindyIds = new Set();
      unreportedReads.clear();
      inFlightReads.clear();
      confirmedTopicReads.clear();
      legacyDelegationHosts.clear();
      delegationRetryAt.clear();
      restoredAttribution.clear();
      restoredCheckAt.clear();
      let cached: RemoteBot[] = [];
      try {
        if (nextOwner) {
          const raw = window.localStorage.getItem(CACHE_PREFIX + nextOwner);
          if (raw && raw.length <= CACHE_MAX_LENGTH) {
            const rows = JSON.parse(raw);
            if (Array.isArray(rows)) {
              lastSaved = raw;
              cached = rows.filter((bot) => bot && ['id', 'deviceId', 'deviceName', 'name', 'avatar', 'avatarColor', 'description', 'preview'].every((key) => typeof bot[key] === 'string') && Number.isFinite(bot.activityAt)).map((bot) => ({
                id: bot.id, deviceId: bot.deviceId, deviceName: bot.deviceName, name: bot.name,
                templateId: typeof bot.templateId === 'string' ? bot.templateId : undefined,
                avatar: bot.avatar, avatarColor: bot.avatarColor, description: bot.description, preview: bot.preview,
                followingSessionIds: Array.isArray(bot.followingSessionIds) ? bot.followingSessionIds.filter((id: unknown) => typeof id === 'string') : [],
                delegatedSessionIds: Array.isArray(bot.delegatedSessionIds) ? bot.delegatedSessionIds.filter((id: unknown) => typeof id === 'string') : undefined,
                activityAt: bot.activityAt, sessionId: typeof bot.sessionId === 'string' ? bot.sessionId : null,
                lastReplyAt: Number.isFinite(bot.lastReplyAt) ? bot.lastReplyAt : undefined,
                pinned: typeof bot.pinned === 'boolean' ? bot.pinned : undefined,
                pinnedAt: bot.pinned === true && Number.isFinite(bot.pinnedAt) && bot.pinnedAt > 0 ? bot.pinnedAt : undefined,
                ...remoteBotReplyFields(bot),
                online: false, connectionKnown: false,
              }));
            }
          }
        }
      } catch { }
      for (const bot of cached) if (bot.delegatedSessionIds !== undefined) restoredAttribution.add(`${bot.deviceId}\n${bot.id}`);
      updateRoster(cached);
    }
    if (!nextOwner) {
      controllerRef.current = null;
      return;
    }
    const deviceLink = window.electronAPI?.deviceLink;
    if (!deviceLink) {
      controllerRef.current = null;
      return;
    }
    let disposed = false;
    let relayAvailable: boolean | undefined;
    let statusRevision = 0;
    const ownerScope = JSON.stringify([dataOwner.dataOwnerId, dataOwner.generation]);
    const eligibleHosts = new Map<string, RemoteBotSyncHostEntry>();
    const generations = new Map<string, number>();
    const rosterRefreshes = new Map<string, ReturnType<typeof createCoalescedRefresh<void>>>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const restoredCheckTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const cooldownWakeTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; until: number }>();
    const taskRefreshes = new Set<string>();
    const delegationPushes = new Map<string, number>();
    const refreshedAtPeerEpoch = new Map<string, number>();
    let previousRevoked: ReadonlySet<string> = new Set();
    const current = () => !disposed && owner === nextOwner && isDataOwnerGenerationCurrent(dataOwner);
    const readRetry = createRemoteResourceReadRetry(deviceLink, (deviceId) => {
      if (!timers.has(deviceId)) void refresh(deviceId);
    });
    const clearCooldownWake = (deviceId: string) => {
      const wake = cooldownWakeTimers.get(deviceId);
      if (wake !== undefined) {
        clearTimeout(wake.timer);
        cooldownWakeTimers.delete(deviceId);
      }
    };
    const clearAllCooldownWakes = () => {
      for (const wake of cooldownWakeTimers.values()) clearTimeout(wake.timer);
      cooldownWakeTimers.clear();
    };
    const scheduleCooldownWake = (deviceId: string, remainingMs: number, now: number) => {
      const targetUntil = now + remainingMs;
      const existing = cooldownWakeTimers.get(deviceId);
      if (existing && existing.until === targetUntil) return;
      if (existing) clearTimeout(existing.timer);
      const timer = setTimeout(() => {
        cooldownWakeTimers.delete(deviceId);
        if (!current() || !relayAvailable || !eligibleHosts.get(deviceId)?.online || revokedDevicesStore.has(deviceId)) return;
        if (timers.has(deviceId)) {
          if (legacyDelegationHosts.has(deviceId)) taskRefreshes.add(deviceId);
          return;
        }
        void refresh(deviceId, legacyDelegationHosts.has(deviceId));
      }, Math.max(1, Math.ceil(remainingMs)));
      cooldownWakeTimers.set(deviceId, { timer, until: targetUntil });
    };
    const awaitingFirstRead = (deviceId: string) => {
      const restoredDue = Date.now() >= (restoredCheckAt.get(deviceId) ?? Infinity);
      return snapshot.some(bot => {
        if (bot.deviceId !== deviceId || !bot.sessionId) return false;
        const entry = delegationRetryAt.get(`${deviceId}\n${bot.id}\n${bot.sessionId}`);
        return entry === 0 || (entry === undefined && (bot.delegatedSessionIds === undefined
          || (restoredDue && restoredAttribution.has(`${deviceId}\n${bot.id}`))));
      });
    };

    const cancelHost = (deviceId: string) => {
      const timer = timers.get(deviceId);
      if (timer !== undefined) {
        clearTimeout(timer);
        timers.delete(deviceId);
      }
      const restoredTimer = restoredCheckTimers.get(deviceId);
      if (restoredTimer !== undefined) {
        clearTimeout(restoredTimer);
        restoredCheckTimers.delete(deviceId);
      }
      clearCooldownWake(deviceId);
      readRetry.clear(deviceId);
      rosterRefreshes.delete(deviceId);
      refreshedAtPeerEpoch.delete(deviceId);
      topicReadSupport.delete(deviceId);
      generations.set(deviceId, (generations.get(deviceId) ?? 0) + 1);
    };

    function refresh(deviceId: string, refreshTasks = false) {
      const host = eligibleHosts.get(deviceId);
      if (!host?.online || !relayAvailable || !current() || revokedDevicesStore.has(deviceId)) return;
      if (readRetry.blocked(deviceId)) {
        if (refreshTasks) taskRefreshes.add(deviceId);
        return;
      }
      const prePeerEpoch = getRemoteResourcePeerEpoch(deviceId);
      const preNow = Date.now();
      const preRemainingMs = remoteResourceCollectionCooldown.remainingMs(
        {
          ownerScope,
          deviceId,
          collectionId: 'teammates',
          epoch: prePeerEpoch,
        },
        preNow,
      );
      if (preRemainingMs > 0) {
        scheduleCooldownWake(deviceId, preRemainingMs, preNow);
        return;
      }
      clearCooldownWake(deviceId);
      refreshedAtPeerEpoch.set(deviceId, prePeerEpoch);
      if (refreshTasks) taskRefreshes.add(deviceId);
      const existingSchedule = rosterRefreshes.get(deviceId);
      const schedule = typeof existingSchedule === 'function' ? existingSchedule : createCoalescedRefresh<void>();
      rosterRefreshes.set(deviceId, schedule);
      const epoch = (generations.get(deviceId) ?? 0) + 1;
      generations.set(deviceId, epoch);
      return schedule(async () => {
        const liveHost = eligibleHosts.get(deviceId);
        if (
          !relayAvailable
          || !current()
          || rosterRefreshes.get(deviceId) !== schedule
          || !liveHost?.online
          || revokedDevicesStore.has(deviceId)
          || readRetry.blocked(deviceId)
        ) {
          return;
        }
        const callEpoch = getRemoteResourcePeerEpoch(deviceId);
        const cooldownScope = {
          ownerScope,
          deviceId,
          collectionId: 'teammates',
          epoch: callEpoch,
        };
        const callNow = Date.now();
        const remainingMs = remoteResourceCollectionCooldown.remainingMs(cooldownScope, callNow);
        if (remainingMs > 0) {
          scheduleCooldownWake(deviceId, remainingMs, callNow);
          return;
        }
        clearCooldownWake(deviceId);
        refreshedAtPeerEpoch.set(deviceId, callEpoch);
        const cooldownSince = remoteResourceCollectionCooldown.begin();
        const attempt = readRetry.begin(deviceId);
        updateRoster(snapshot.map(bot => bot.deviceId === deviceId ? { ...bot, online: true, connectionKnown: true } : bot));
        const onReadFailure = () => {
          if (!current() || generations.get(deviceId) !== epoch) return;
          updateRoster(snapshot.map(bot => bot.deviceId === deviceId ? { ...bot, generation: undefined } : bot));
        };
        try {
          const request: RemoteCollectionListRequest = {
            client: { protocolVersion: 1, primitives: ['status', 'session-link'] },
            collectionId: 'teammates',
            limit: 200,
          };
          const result = await deviceLink.invoke(deviceId, REMOTE_RESOURCE_LIST_CHANNEL, [request]);
          readRetry.succeeded(deviceId, attempt);
          if (getRemoteResourcePeerEpoch(deviceId) !== callEpoch) return;
          void applyRoster(deviceId, eligibleHosts.get(deviceId)?.name ?? liveHost.name, epoch, callEpoch, result).catch(onReadFailure);
        } catch (error) {
          readRetry.failed(deviceId, attempt, error);
          if (
            current()
            && generations.get(deviceId) === epoch
            && !revokedDevicesStore.has(deviceId)
            && getRemoteResourcePeerEpoch(deviceId) === callEpoch
          ) {
            remoteResourceCollectionCooldown.recordMiss(cooldownScope, error, Date.now(), cooldownSince);
          }
          onReadFailure();
        }
      });
    }

    async function applyRoster(
      deviceId: string,
      deviceName: string,
      epoch: number,
      callEpoch: number,
      result: unknown,
    ) {
      const rosterCurrent = () =>
        current()
        && generations.get(deviceId) === epoch
        && !revokedDevicesStore.has(deviceId)
        && getRemoteResourcePeerEpoch(deviceId) === callEpoch;
      if (!rosterCurrent()) return;
      const pushesSeen = delegationPushes.get(deviceId) ?? 0;
      const refreshTasks = taskRefreshes.has(deviceId);
      const previous = new Map(snapshot.filter(bot => bot.deviceId === deviceId).map(bot => [bot.id, bot]));
      const bots = parseRemoteBots(result, deviceId, deviceName).map((bot) => ({
        ...bot,
        delegatedSessionIds: previous.get(bot.id)?.delegatedSessionIds,
        templateId: previous.get(bot.id)?.templateId,
        readAt: Math.max(snapshot.find((old) => old.deviceId === deviceId && old.id === bot.id)?.readAt ?? bot.lastReplyAt ?? 0, bot.hostReadAt ?? 0),
      }));
      remoteResourceCollectionCooldown.clearScope({
        ownerScope,
        deviceId,
        collectionId: 'teammates',
      });
      for (const bot of bots) {
        seedRemoteBotReadState(deviceId, bot.id, bot.lastReplyAt ?? 0);
        if (bot.hostReadAt !== undefined) acknowledgeRemoteBotRead(deviceId, bot.id, bot.hostReadAt);
      }
      topicReadSupport.set(deviceId, {
        connection: callEpoch,
        botIds: new Set(bots.filter(bot => bot.topicUnreadCount !== undefined).map(bot => bot.id)),
      });
      updateRoster([...snapshot.filter((bot) => bot.deviceId !== deviceId), ...bots], bots.length === 0);
      flushUnreportedReads(deviceId, bots);
      const retryKeyOf = (bot: RemoteBot) => `${deviceId}\n${bot.id}\n${bot.sessionId}`;
      const restoredKeyOf = (bot: RemoteBot) => `${deviceId}\n${bot.id}`;
      if (bots.some(bot => restoredAttribution.has(restoredKeyOf(bot)))) {
        if (!restoredCheckAt.has(deviceId)) restoredCheckAt.set(deviceId, Date.now() + RESTORED_CHECK_DELAY_MS);
        const wait = restoredCheckAt.get(deviceId)! - Date.now();
        if (wait > 0 && !restoredCheckTimers.has(deviceId)) {
          restoredCheckTimers.set(deviceId, setTimeout(() => {
            restoredCheckTimers.delete(deviceId);
            if ([...restoredAttribution].some(key => key.startsWith(`${deviceId}\n`))) void refresh(deviceId);
          }, wait));
        }
      }
      const restoredDue = Date.now() >= (restoredCheckAt.get(deviceId) ?? Infinity);
      for (const bot of bots) {
        const old = previous.get(bot.id);
        if (bot.sessionId && old?.delegatedSessionIds !== undefined && old.sessionId !== bot.sessionId
          && !delegationRetryAt.has(retryKeyOf(bot))) delegationRetryAt.set(retryKeyOf(bot), 0);
      }
      const readOrder = [...bots.filter(bot => !delegationRetryAt.has(retryKeyOf(bot))),
        ...bots.filter(bot => delegationRetryAt.has(retryKeyOf(bot)))
          .sort((a, b) => delegationRetryAt.get(retryKeyOf(a))! - delegationRetryAt.get(retryKeyOf(b))!)];
      for (const bot of readOrder) {
        if (!rosterCurrent()) return;
        if (!bot.sessionId) continue;
        const old = previous.get(bot.id);
        const retryKey = retryKeyOf(bot);
        if (!refreshTasks && old?.delegatedSessionIds !== undefined && old.sessionId === bot.sessionId && !delegationRetryAt.has(retryKey)
          && !(restoredDue && restoredAttribution.has(restoredKeyOf(bot)))) continue;
        if (!refreshTasks && Math.max(delegationRetryAt.get(retryKey) ?? 0, delegationRetryAt.get(deviceId) ?? 0) > Date.now()) continue;
        try {
          const tasks = await readLegacyDelegations(deviceId, bot.sessionId);
          if (!rosterCurrent()) return;
          const created = remoteBotCreatedTaskIds(tasks, bot.id);
          if (created === null) { delegationRetryAt.set(retryKey, Date.now() + DELEGATION_RETRY_MS); continue; }
          delegationRetryAt.delete(retryKey);
          restoredAttribution.delete(restoredKeyOf(bot));
          updateRoster(snapshot.map(row => row.deviceId === deviceId && row.id === bot.id
            ? { ...row, delegatedSessionIds: created } : row));
        } catch (error) {
          if (!rosterCurrent()) return;
          delegationRetryAt.set(retryKey, Date.now() + DELEGATION_RETRY_MS);
          if (error === DELEGATION_READ_TIMEOUT) {
            delegationRetryAt.set(deviceId, Date.now() + DELEGATION_HOST_PAUSE_MS);
            if (refreshTasks) for (const rest of readOrder.slice(readOrder.indexOf(bot) + 1)) {
              if (rest.sessionId && !delegationRetryAt.has(retryKeyOf(rest))) delegationRetryAt.set(retryKeyOf(rest), 0);
            }
            if (!restoredCheckTimers.has(deviceId)) {
              restoredCheckTimers.set(deviceId, setTimeout(() => {
                restoredCheckTimers.delete(deviceId);
                if (awaitingFirstRead(deviceId)) void refresh(deviceId);
              }, DELEGATION_HOST_PAUSE_MS));
            }
            break;
          }
        }
      }
      if (rosterCurrent() && (delegationPushes.get(deviceId) ?? 0) === pushesSeen) {
        taskRefreshes.delete(deviceId);
      }
    }

    const recover = (deviceId: string) => {
      readRetry.clear(deviceId);
      void refresh(deviceId, legacyDelegationHosts.has(deviceId));
    };

    const refreshAfterLinkEvent = (deviceId: string) => {
      if (legacyDelegationHosts.has(deviceId)) taskRefreshes.add(deviceId);
      if (readRetry.acceptLinkEvent(deviceId)) void refresh(deviceId);
    };

    const reconcile = (
      nextDevices: readonly DeviceLinkDeviceView[] | null,
      nextRevoked: ReadonlySet<string>,
    ) => {
      if (!current()) return;
      if (!nextDevices) {
        for (const deviceId of [...eligibleHosts.keys()]) cancelHost(deviceId);
        eligibleHosts.clear();
        for (const deviceId of nextRevoked) {
          if (!previousRevoked.has(deviceId)) invalidateRemoteResourcePeer(deviceId);
        }
        const retained = snapshot.filter(bot => !nextRevoked.has(bot.deviceId));
        const removed = retained.length !== snapshot.length;
        const changed = removed || retained.some(bot => bot.online || bot.connectionKnown !== false || bot.generation !== undefined);
        if (changed) {
          updateRoster(
            retained.map(bot => ({ ...bot, online: false, connectionKnown: false, generation: undefined })),
            removed,
          );
        }
        previousRevoked = nextRevoked;
        return;
      }

      const nextDevicesById = new Map<string, DeviceLinkDeviceView>();
      const nextEligible = new Map<string, DeviceLinkDeviceView>();
      for (const device of nextDevices) {
        nextDevicesById.set(device.deviceId, device);
        if (!device.isSelf && device.controlEnabled && device.remoteControlEnabled && !nextRevoked.has(device.deviceId)) {
          nextEligible.set(device.deviceId, device);
        }
      }

      const newlyRevoked = new Set<string>();
      for (const deviceId of nextRevoked) {
        if (!previousRevoked.has(deviceId)) {
          newlyRevoked.add(deviceId);
          invalidateRemoteResourcePeer(deviceId);
        }
      }

      for (const deviceId of [...eligibleHosts.keys()]) {
        if (!nextEligible.has(deviceId)) {
          cancelHost(deviceId);
          const nextDevice = nextDevicesById.get(deviceId);
          const isTransientOffline =
            !!nextDevice
            && !nextDevice.isSelf
            && nextDevice.controlEnabled
            && !nextRevoked.has(deviceId)
            && !nextDevice.online;
          if (!isTransientOffline && !newlyRevoked.has(deviceId)) {
            invalidateRemoteResourcePeer(deviceId);
          }
          eligibleHosts.delete(deviceId);
        }
      }

      const toRefresh: string[] = [];
      for (const [deviceId, device] of nextEligible) {
        const rawAppVersion = normalizeRemotePeerAppVersion(device.appVersion);
        const prev = eligibleHosts.get(deviceId);
        const appVersion = rawAppVersion || prev?.appVersion || '';
        eligibleHosts.set(deviceId, { online: device.online, name: device.name, appVersion });
        if (!device.online) {
          if (prev?.online) cancelHost(deviceId);
          continue;
        }
        const unrevoked = previousRevoked.has(deviceId) && !nextRevoked.has(deviceId);
        if (!prev) {
          if (unrevoked) invalidateRemoteResourcePeer(deviceId);
          noteRemoteResourcePeerVersion(deviceId, rawAppVersion);
          toRefresh.push(deviceId);
          continue;
        }
        if (!prev.online) {
          noteRemoteResourcePeerVersion(deviceId, rawAppVersion);
          toRefresh.push(deviceId);
          continue;
        }
        if (rawAppVersion && prev.appVersion !== rawAppVersion) {
          noteRemoteResourcePeerVersion(deviceId, rawAppVersion);
          if (refreshedAtPeerEpoch.get(deviceId) !== getRemoteResourcePeerEpoch(deviceId)) {
            toRefresh.push(deviceId);
          }
        }
      }

      const retained = snapshot.filter((bot) => nextEligible.has(bot.deviceId));
      const removed = retained.length !== snapshot.length;
      let changed = removed;
      const projected = retained.map((bot) => {
        const host = nextEligible.get(bot.deviceId)!;
        const nextOnline = bot.online && host.online;
        const nextConnectionKnown = host.online ? bot.connectionKnown : true;
        const nextDeviceName = host.name;
        if (
          nextOnline !== bot.online
          || nextConnectionKnown !== bot.connectionKnown
          || nextDeviceName !== bot.deviceName
        ) {
          changed = true;
          return {
            ...bot,
            online: nextOnline,
            connectionKnown: nextConnectionKnown,
            deviceName: nextDeviceName,
          };
        }
        return bot;
      });
      if (changed) updateRoster(projected, removed);
      previousRevoked = nextRevoked;

      if (relayAvailable) {
        for (const deviceId of toRefresh) recover(deviceId);
      }
    };

    controllerRef.current = { reconcile };

    const retryHost = async (deviceId: string) => {
      if (!current() || !eligibleHosts.get(deviceId)?.online) return;
      clearCooldownWake(deviceId);
      readRetry.clear(deviceId);
      remoteResourceCollectionCooldown.clearScope({
        ownerScope,
        deviceId,
        collectionId: 'teammates',
      });
      if (relayAvailable === undefined) {
        const revision = statusRevision;
        const state = await deviceLink.getState().catch(() => null);
        if (!current() || revision !== statusRevision || !state) return;
        relayAvailable = state.linkStatus === 'online';
      }
      await refresh(deviceId);
    };
    retryRoster = retryHost;
    const offPush = deviceLink.onRemotePush((push, stamp) => {
      if (
        !current() ||
        (push.channel !== REMOTE_RESOURCE_CHANGED_CHANNEL && push.channel !== 'maker:bot-delegation:changed') ||
        !eligibleHosts.has(push.deviceId) ||
        revokedDevicesStore.has(push.deviceId) ||
        !isDeviceLinkRemotePushCurrent(push, stamp)
      )
        return;
      if (push.channel === 'maker:bot-delegation:changed') {
        taskRefreshes.add(push.deviceId);
        delegationPushes.set(push.deviceId, (delegationPushes.get(push.deviceId) ?? 0) + 1);
        legacyDelegationHosts.add(push.deviceId);
      } else {
        const changed = parseRemoteResourceChangedPayload(push.payload);
        if (changed && changed.collectionId !== 'teammates') return;
        if (changed?.collectionId === 'teammates') {
          clearCooldownWake(push.deviceId);
          remoteResourceCollectionCooldown.clearScope({
            ownerScope,
            deviceId: push.deviceId,
            collectionId: 'teammates',
          });
        }
      }
      if (relayAvailable === false || timers.has(push.deviceId)) return;
      timers.set(
        push.deviceId,
        setTimeout(() => {
          timers.delete(push.deviceId);
          readRetry.noteChange(push.deviceId);
          const refreshTasks = taskRefreshes.has(push.deviceId);
          void refresh(push.deviceId, refreshTasks);
        }, 500),
      );
    });
    const offPeerEvents = subscribeRemoteResourcePeerEvents(deviceLink, {
      onStatus: (state) => {
        if (!current()) return;
        const wasOnline = relayAvailable === true;
        statusRevision += 1;
        relayAvailable = state.status === 'online';
        if (state.dataPathChangedDeviceId && wasOnline && relayAvailable) {
          const changedId = state.dataPathChangedDeviceId.trim();
          if (changedId && eligibleHosts.get(changedId)?.online) {
            refreshAfterLinkEvent(changedId);
          }
          return;
        }
        if (relayAvailable) {
          if (!wasOnline) readRetry.clearAll();
          for (const [deviceId, host] of eligibleHosts) {
            if (host.online) refreshAfterLinkEvent(deviceId);
          }
        } else {
          timers.forEach(clearTimeout);
          timers.clear();
          clearAllCooldownWakes();
          readRetry.clearAll();
          rosterRefreshes.clear();
          refreshedAtPeerEpoch.clear();
          for (const id of eligibleHosts.keys()) generations.set(id, (generations.get(id) ?? 0) + 1);
          updateRoster(
            snapshot.map((bot) => ({ ...bot, online: false, connectionKnown: state.status === 'stopped' || !eligibleHosts.get(bot.deviceId)?.online, generation: undefined })),
          );
        }
      },
      onPeerReopen: (deviceId) => {
        if (!current() || !relayAvailable) return;
        if (eligibleHosts.get(deviceId)?.online) refreshAfterLinkEvent(deviceId);
      },
      onPeerRestored: (deviceId) => {
        if (!current() || !relayAvailable) return;
        if (eligibleHosts.get(deviceId)?.online) recover(deviceId);
      },
      onResponsiveness: (deviceId, unresponsive, recovered) => {
        if (!current() || !eligibleHosts.get(deviceId)?.online) return;
        if (unresponsive) readRetry.markUnresponsive(deviceId);
        else {
          if (legacyDelegationHosts.has(deviceId)) taskRefreshes.add(deviceId);
          readRetry.acceptResponsive(deviceId, recovered);
        }
      },
      onOwnershipResume: () => {
        if (!current()) return;
        clearAllCooldownWakes();
        readRetry.clearAll();
        if (!relayAvailable) return;
        for (const [deviceId, host] of eligibleHosts) {
          if (host.online) void refresh(deviceId, legacyDelegationHosts.has(deviceId));
        }
      },
    });
    const revision = statusRevision;
    void deviceLink.getState().then((state) => {
      if (!current() || revision !== statusRevision) return;
      relayAvailable = state.linkStatus === 'online';
      if (relayAvailable) {
        for (const [deviceId, host] of eligibleHosts) {
          if (host.online) void refresh(deviceId, legacyDelegationHosts.has(deviceId));
        }
      } else updateRoster(snapshot.map((bot) => ({ ...bot, online: false, connectionKnown: state.linkStatus === 'stopped' || !eligibleHosts.get(bot.deviceId)?.online, generation: undefined })));
    }).catch(() => {
      if (current() && revision === statusRevision) updateRoster(snapshot.map((bot) => ({ ...bot, online: false, connectionKnown: false, generation: undefined })));
    });
    return () => {
      disposed = true;
      topicReadSupport.clear();
      controllerRef.current = null;
      if (retryRoster === retryHost) retryRoster = undefined;
      offPush();
      offPeerEvents();
      timers.forEach(clearTimeout);
      restoredCheckTimers.forEach(clearTimeout);
      clearAllCooldownWakes();
      readRetry.dispose();
    };
  }, [nextOwner, dataOwner]);

  useEffect(() => {
    controllerRef.current?.reconcile(devices, revoked);
  }, [devices, revoked, nextOwner, dataOwner]);
  const cloudActorsKey = cloud.enabled ? actorsKey : '';
  const previousCloudActorsKeyRef = useRef(cloudActorsKey);
  useEffect(() => {
    const prev = previousCloudActorsKeyRef.current;
    previousCloudActorsKeyRef.current = cloudActorsKey;
    if (prev === cloudActorsKey || !isAuthenticated || !dataOwnerId || !cloud.enabled || !devices) return;
    const hostsToRefresh = new Set<string>();
    for (const actor of cloud.actors) {
      const home = actor.homeDeviceId;
      if (!home) continue;
      if (!devices.some(d => d.deviceId === home && !d.isSelf && d.online && d.controlEnabled && d.remoteControlEnabled && !revoked.has(d.deviceId))) continue;
      if (!snapshot.some(bot => bot.deviceId === home && bot.id === actor.externalId && bot.online)) {
        hostsToRefresh.add(home);
      }
    }
    for (const deviceId of hostsToRefresh) retryRemoteBotRoster(deviceId);
  }, [dataOwnerId, isAuthenticated, cloud.enabled, cloud.actors, cloudActorsKey, devices, revoked]);
  useEffect(() => {
    const api = companionCloudApi();
    const requestOwner = isAuthenticated ? dataOwnerId : null;
    if (!requestOwner || !cloud.enabled || !api?.listCindyCopies) return;
    let live = true;
    void api.listCindyCopies().then(copies => {
      if (!live || owner !== requestOwner || !isDataOwnerGenerationCurrent(dataOwner)) return;
      cindyIds = new Set(copies.map(copy => copy.botId));
      publishRoster(snapshot, dataOwner);
    }).catch(() => { });
    return () => { live = false; };
  }, [dataOwnerId, isAuthenticated, cloud.enabled, actorsKey, dataOwner]);

}

const unreportedReads = new Map<string, number>();
const inFlightReads = new Map<string, number>();
const confirmedTopicReads = new Map<string, number>();
let readReportOwner = getDataOwnerGeneration();
function settleReadReportOwner(): void {
  const next = getDataOwnerGeneration();
  if (isDataOwnerGenerationCurrent(readReportOwner)) return;
  inFlightReads.clear();
  confirmedTopicReads.clear();
  if (next.dataOwnerId !== readReportOwner.dataOwnerId) unreportedReads.clear();
  readReportOwner = next;
}
const readReportKey = (deviceId: string, botId: string, threadSessionId?: string) =>
  [deviceId, botId, ...(threadSessionId ? [threadSessionId] : [])].join('\n');

const legacyDelegationHosts = new Set<string>();
const delegationRetryAt = new Map<string, number>();
const DELEGATION_READ_TIMEOUT_MS = 10_000;
const DELEGATION_RETRY_MS = 5 * 60_000;
const DELEGATION_HOST_PAUSE_MS = 30_000;
const restoredAttribution = new Set<string>();
const restoredCheckAt = new Map<string, number>();
const RESTORED_CHECK_DELAY_MS = 60_000;
const DELEGATION_READ_TIMEOUT = new Error('legacy delegation read timed out');

function readLegacyDelegations(deviceId: string, sessionId: string): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    window.electronAPI.deviceLink.invoke(deviceId, 'maker:bot-delegations:list', [sessionId]),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(DELEGATION_READ_TIMEOUT), DELEGATION_READ_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

function sendRemoteBotRead(deviceId: string, botId: string, at: number, threadSessionId?: string): void {
  settleReadReportOwner();
  const requestOwner = getDataOwnerGeneration();
  const key = readReportKey(deviceId, botId, threadSessionId);
  const settle = () => { if ((unreportedReads.get(key) ?? 0) <= at) unreportedReads.delete(key); };
  if ((inFlightReads.get(key) ?? 0) >= at) return;
  inFlightReads.set(key, at);
  void window.electronAPI.deviceLink.invoke(deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, [{
    client: { protocolVersion: 1, primitives: [] },
    collectionId: 'teammates',
    actionId: 'read',
    resourceRef: { collectionId: 'teammates', kind: 'bot', id: botId },
    input: { at: Math.floor(at), ...(threadSessionId ? { threadSessionId } : {}) },
  }]).then((result) => {
    if (!isDataOwnerGenerationCurrent(requestOwner)) return;
    settle();
    if (!threadSessionId) return;
    const accepted = (result as { lastReadAt?: unknown } | null | undefined)?.lastReadAt;
    confirmedTopicReads.set(key, Math.max(confirmedTopicReads.get(key) ?? 0, typeof accepted === 'number' ? Math.min(accepted, at) : at));
  }, (error: unknown) => {
    if (threadSessionId && isDataOwnerGenerationCurrent(requestOwner) && extractIpcError(error)?.code === 'NOT_FOUND') settle();
  }).finally(() => {
    if (!isDataOwnerGenerationCurrent(requestOwner)) return;
    if (inFlightReads.get(key) === at) inFlightReads.delete(key);
  });
}

function flushUnreportedReads(deviceId: string, bots: readonly RemoteBot[]): void {
  settleReadReportOwner();
  const byId = new Map(bots.map(bot => [bot.id, bot]));
  for (const [key, at] of [...unreportedReads]) {
    const [keyDevice, botId, threadSessionId] = key.split('\n');
    if (keyDevice !== deviceId) continue;
    const bot = byId.get(botId);
    if (threadSessionId) {
      if (bot?.topicUnreadCount) sendRemoteBotRead(deviceId, botId, at, threadSessionId);
      else unreportedReads.delete(key);
    } else if (!bot || bot.hostReadAt === undefined || bot.hostReadAt >= at) unreportedReads.delete(key);
    else sendRemoteBotRead(deviceId, botId, at);
  }
}

const TOPIC_READ_HANDOVER_KEY = 'cindy.remoteTopicRead.v1';
const failedHandovers = new Set<'write' | 'read'>();

function noteHandover(stage: 'write' | 'read', failed: boolean): void {
  if (failedHandovers.has(stage) === failed) return;
  if (failed) {
    failedHandovers.add(stage);
    log.warn(`stage=topic-read-handover-${stage} code=HANDOVER_FAILED`);
  } else {
    failedHandovers.delete(stage);
    log.info(`stage=topic-read-handover-${stage} code=HANDOVER_RECOVERED`);
  }
}

function handOverTopicRead(deviceId: string, botId: string, at: number, threadSessionId: string, finishedAt: number): void {
  const ownerId = getDataOwnerGeneration().dataOwnerId;
  if (!ownerId) return;
  try {
    window.localStorage.setItem(TOPIC_READ_HANDOVER_KEY, JSON.stringify({ ownerId, deviceId, botId, threadSessionId, at, finishedAt }));
    window.localStorage.removeItem(TOPIC_READ_HANDOVER_KEY);
    noteHandover('write', false);
  } catch {
    noteHandover('write', true);
  }
}

function takeOverTopicRead(event: StorageEvent): void {
  if (event.key !== TOPIC_READ_HANDOVER_KEY || !event.newValue) return;
  try {
    const read = JSON.parse(event.newValue);
    if (!owner || read?.ownerId !== owner || getDataOwnerGeneration().dataOwnerId !== owner
      || typeof read.threadSessionId !== 'string' || !read.threadSessionId) return;
    markRemoteBotRead(read.deviceId, read.botId, read.at, read.threadSessionId, read.finishedAt);
    noteHandover('read', false);
  } catch {
    noteHandover('read', true);
  }
}

export function markRemoteBotRead(deviceId: string, botId: string, at: number, threadSessionId?: string, finishedAt = 0): void {
  settleReadReportOwner();
  if (!Number.isFinite(at) || at <= 0) return;
  if (threadSessionId && isSidebarWindow()) {
    handOverTopicRead(deviceId, botId, at, threadSessionId, finishedAt);
    return;
  }
  const bot = snapshot.find((bot) => bot.deviceId === deviceId && bot.id === botId);
  if (!bot) return;
  const key = readReportKey(deviceId, botId, threadSessionId);
  if (threadSessionId) {
    if ((confirmedTopicReads.get(key) ?? 0) >= at) return;
  } else {
    acknowledgeRemoteBotRead(deviceId, botId, at);
    if (bot.hostReadAt !== undefined && bot.hostReadAt >= at) return;
  }
  const keepAt = threadSessionId ? finishedAt : at;
  if (keepAt > (confirmedTopicReads.get(key) ?? 0)) unreportedReads.set(key, Math.max(unreportedReads.get(key) ?? 0, keepAt));
  const supported = threadSessionId ? supportsTopicReads(deviceId, botId) : bot.hostReadAt !== undefined;
  if (supported && bot.online) sendRemoteBotRead(deviceId, botId, at, threadSessionId);
}
