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
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { acknowledgeRemoteBotRead, getBotReadStateSyncStatus, getRemoteBotReadAt, seedRemoteBotReadState, subscribeBotReadState } from './botReadState';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { startDeviceLinkFirstConnectionWatch } from '@/features/device-link/deviceLinkFirstConnection';
import { useCompanionCloud, companionCloudApi } from './companionCloudStore';
import { parseRemoteBots, remoteBotCreatedTaskIds, type RemoteBot } from './remoteBotRoster';
import { setRemoteBotsSnapshot } from './remoteBotsSnapshot';

const ROSTER_READ_TIMEOUT_MS = 30_000;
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

const rosterRecovery = new Map<string, 'failed' | 'retrying'>();

export function useRemoteBotRosterRecovery(deviceId: string | undefined) {
  const { dataOwnerId, isAuthenticated } = useAuth();
  return useSyncExternalStore(subscribe, () =>
    isAuthenticated && owner === dataOwnerId && deviceId ? rosterRecovery.get(deviceId) : undefined);
}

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

export function useRemoteBotSync(): void {
  const { dataOwnerId, isAuthenticated } = useAuth();
  const devices = useDeviceLinkDeviceList();
  const cloud = useCompanionCloud();
  const dataOwner = getDataOwnerGeneration();
  const actorsKey = cloud.actors.map(actor => `${actor.externalId}:${actor.homeDeviceId ?? ''}`).join(',');
  useEffect(startDeviceLinkFirstConnectionWatch, []);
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
    rosterRecovery.clear();
    const nextOwner = isAuthenticated ? (dataOwnerId ?? null) : null;
    const updateRoster = (next: RemoteBot[], immediate = false) => publishRoster(next, dataOwner, immediate);
    if (owner !== nextOwner) {
      cancelCacheWrite();
      pendingImmediateWriteOwner = undefined;
      owner = nextOwner;
      lastSaved = undefined;
      cindyIds = new Set();
      unreportedReads.clear();
      inFlightReads.clear();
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
                online: false, connectionKnown: false,
              }));
            }
          }
        }
      } catch { }
      for (const bot of cached) if (bot.delegatedSessionIds !== undefined) restoredAttribution.add(`${bot.deviceId}\n${bot.id}`);
      updateRoster(cached);
    }
    if (!nextOwner) return;
    if (!devices) {
      const retained = snapshot.filter(bot => !revoked.has(bot.deviceId));
      updateRoster(
        retained.map(bot => ({ ...bot, online: false, connectionKnown: false, generation: undefined })),
        retained.length !== snapshot.length,
      );
      return;
    }
    let disposed = false;
    let relayAvailable: boolean | undefined;
    let statusRevision = 0;
    const hosts = devices.filter(
      (d) => !d.isSelf && d.controlEnabled && d.remoteControlEnabled && !revoked.has(d.deviceId),
    );
    const byId = new Map(hosts.map((d) => [d.deviceId, d]));
    const retained = snapshot.filter((bot) => byId.has(bot.deviceId));
    updateRoster(
      retained
        .map((bot) => ({ ...bot, online: bot.online && byId.get(bot.deviceId)!.online, connectionKnown: byId.get(bot.deviceId)!.online ? bot.connectionKnown : true, deviceName: byId.get(bot.deviceId)!.name })),
      retained.length !== snapshot.length,
    );
    const generations = new Map<string, number>();
    const rosterRefreshes = new Map<string, ReturnType<typeof createCoalescedRefresh<void>>>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const rosterDeadlines = new Set<ReturnType<typeof setTimeout>>();
    const restoredCheckTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const taskRefreshes = new Set<string>();
    const delegationPushes = new Map<string, number>();
    const current = () => !disposed && owner === nextOwner && isDataOwnerGenerationCurrent(dataOwner);
    const awaitingFirstRead = (deviceId: string) => {
      const restoredDue = Date.now() >= (restoredCheckAt.get(deviceId) ?? Infinity);
      return snapshot.some(bot => {
        if (bot.deviceId !== deviceId || !bot.sessionId) return false;
        const entry = delegationRetryAt.get(`${deviceId}\n${bot.id}\n${bot.sessionId}`);
        return entry === 0 || (entry === undefined && (bot.delegatedSessionIds === undefined
          || (restoredDue && restoredAttribution.has(`${deviceId}\n${bot.id}`))));
      });
    };
    function refresh(deviceId: string, refreshTasks = false) {
      const host = byId.get(deviceId);
      if (!host?.online || !relayAvailable || !current() || revokedDevicesStore.has(deviceId)) return;
      if (rosterRecovery.get(deviceId) === 'failed') {
        rosterRecovery.set(deviceId, 'retrying');
        listeners.forEach(fn => fn());
      }
      if (refreshTasks) taskRefreshes.add(deviceId);
      const existingSchedule = rosterRefreshes.get(deviceId);
      const schedule = typeof existingSchedule === 'function' ? existingSchedule : createCoalescedRefresh<void>();
      rosterRefreshes.set(deviceId, schedule);
      const epoch = (generations.get(deviceId) ?? 0) + 1;
      generations.set(deviceId, epoch);
      return schedule(async () => {
        if (!relayAvailable || !current() || rosterRefreshes.get(deviceId) !== schedule) return;
        const onReadFailure = () => {
          if (!current() || generations.get(deviceId) !== epoch) return;
          rosterRecovery.set(deviceId, 'failed');
          updateRoster(snapshot.map(bot => bot.deviceId === deviceId ? { ...bot, online: false, connectionKnown: false, generation: undefined } : bot));
        };
        try {
          const request: RemoteCollectionListRequest = {
            client: { protocolVersion: 1, primitives: ['status', 'session-link'] },
            collectionId: 'teammates',
            limit: 200,
          };
          const read = window.electronAPI.deviceLink.invoke(deviceId, REMOTE_RESOURCE_LIST_CHANNEL, [request]);
          let deadline: ReturnType<typeof setTimeout>;
          const timeout = new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(new Error('Remote roster read timed out')), ROSTER_READ_TIMEOUT_MS);
            rosterDeadlines.add(deadline);
          });
          const result = await Promise.race([read, timeout]).finally(() => {
            clearTimeout(deadline);
            rosterDeadlines.delete(deadline);
          });
          void applyRoster(deviceId, host.name, epoch, result).catch(onReadFailure);
        } catch {
          onReadFailure();
        }
      });
    }

    async function applyRoster(deviceId: string, deviceName: string, epoch: number, result: unknown) {
      const rosterCurrent = () => current() && generations.get(deviceId) === epoch && !revokedDevicesStore.has(deviceId);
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
      for (const bot of bots) {
        seedRemoteBotReadState(deviceId, bot.id, bot.lastReplyAt ?? 0);
        if (bot.hostReadAt !== undefined) acknowledgeRemoteBotRead(deviceId, bot.id, bot.hostReadAt);
      }
      rosterRecovery.delete(deviceId);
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
    const retryHost = async (deviceId: string) => {
      if (!current() || !byId.get(deviceId)?.online || rosterRecovery.get(deviceId) === 'retrying') return;
      if (relayAvailable === undefined) {
        const revision = statusRevision;
        const state = await window.electronAPI.deviceLink.getState().catch(() => null);
        if (!current() || revision !== statusRevision || !state) return;
        relayAvailable = state.linkStatus === 'online';
      }
      await refresh(deviceId);
    };
    retryRoster = retryHost;
    const offPush = window.electronAPI.deviceLink.onRemotePush((push, stamp) => {
      if (
        !current() ||
        (push.channel !== REMOTE_RESOURCE_CHANGED_CHANNEL && push.channel !== 'maker:bot-delegation:changed') ||
        !byId.has(push.deviceId) ||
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
      }
      if (relayAvailable === false || timers.has(push.deviceId)) return;
      timers.set(
        push.deviceId,
        setTimeout(() => {
          timers.delete(push.deviceId);
          const refreshTasks = taskRefreshes.has(push.deviceId);
          void refresh(push.deviceId, refreshTasks);
        }, 500),
      );
    });
    const offStatus = window.electronAPI.deviceLink.onStatusChanged((state) => {
      if (!current()) return;
      statusRevision += 1;
      relayAvailable = state.status === 'online';
      if (state.status === 'online') {
        for (const host of hosts) if (host.online) void refresh(host.deviceId, legacyDelegationHosts.has(host.deviceId));
      } else {
        timers.forEach(clearTimeout);
        timers.clear();
        rosterDeadlines.forEach(clearTimeout);
        rosterDeadlines.clear();
        rosterRefreshes.clear();
        rosterRecovery.clear();
        for (const id of byId.keys()) generations.set(id, (generations.get(id) ?? 0) + 1);
        updateRoster(
          snapshot.map((bot) => ({ ...bot, online: false, connectionKnown: state.status === 'stopped' || !byId.get(bot.deviceId)?.online, generation: undefined })),
        );
      }
    });
    const revision = statusRevision;
    void window.electronAPI.deviceLink.getState().then((state) => {
      if (!current() || revision !== statusRevision) return;
      relayAvailable = state.linkStatus === 'online';
      if (relayAvailable) {
        for (const host of hosts) if (host.online) void refresh(host.deviceId, legacyDelegationHosts.has(host.deviceId));
      } else updateRoster(snapshot.map((bot) => ({ ...bot, online: false, connectionKnown: state.linkStatus === 'stopped' || !byId.get(bot.deviceId)?.online, generation: undefined })));
    }).catch(() => {
      if (current() && revision === statusRevision) updateRoster(snapshot.map((bot) => ({ ...bot, online: false, connectionKnown: false, generation: undefined })));
    });
    return () => {
      disposed = true;
      if (retryRoster === retryHost) retryRoster = undefined;
      offPush();
      offStatus();
      timers.forEach(clearTimeout);
      rosterDeadlines.forEach(clearTimeout);
      restoredCheckTimers.forEach(clearTimeout);
    };
  }, [dataOwnerId, isAuthenticated, devices, revoked, dataOwner]);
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
let readReportOwner = getDataOwnerGeneration();
function settleReadReportOwner(): void {
  const next = getDataOwnerGeneration();
  if (isDataOwnerGenerationCurrent(readReportOwner)) return;
  inFlightReads.clear();
  if (next.dataOwnerId !== readReportOwner.dataOwnerId) unreportedReads.clear();
  readReportOwner = next;
}
const readReportKey = (deviceId: string, botId: string) => `${deviceId}\n${botId}`;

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

function sendRemoteBotRead(deviceId: string, botId: string, at: number): void {
  settleReadReportOwner();
  const requestOwner = getDataOwnerGeneration();
  const key = readReportKey(deviceId, botId);
  if ((inFlightReads.get(key) ?? 0) >= at) return;
  inFlightReads.set(key, at);
  void window.electronAPI.deviceLink.invoke(deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, [{
    client: { protocolVersion: 1, primitives: [] },
    collectionId: 'teammates',
    actionId: 'read',
    resourceRef: { collectionId: 'teammates', kind: 'bot', id: botId },
    input: { at: Math.floor(at) },
  }]).then(() => {
    if (!isDataOwnerGenerationCurrent(requestOwner)) return;
    if ((unreportedReads.get(key) ?? 0) <= at) unreportedReads.delete(key);
  }, () => undefined).finally(() => {
    if (!isDataOwnerGenerationCurrent(requestOwner)) return;
    if (inFlightReads.get(key) === at) inFlightReads.delete(key);
  });
}

function flushUnreportedReads(deviceId: string, bots: readonly RemoteBot[]): void {
  settleReadReportOwner();
  const byId = new Map(bots.map(bot => [bot.id, bot]));
  for (const [key, at] of [...unreportedReads]) {
    const [keyDevice, botId] = key.split('\n');
    if (keyDevice !== deviceId) continue;
    const bot = byId.get(botId);
    if (!bot || bot.hostReadAt === undefined || bot.hostReadAt >= at) unreportedReads.delete(key);
    else sendRemoteBotRead(deviceId, botId, at);
  }
}

export function markRemoteBotRead(deviceId: string, botId: string, at: number): void {
  settleReadReportOwner();
  if (!Number.isFinite(at) || at <= 0) return;
  const bot = snapshot.find((bot) => bot.deviceId === deviceId && bot.id === botId);
  if (!bot) return;
  acknowledgeRemoteBotRead(deviceId, botId, at);
  if (bot.hostReadAt !== undefined && bot.hostReadAt >= at) return;
  const key = readReportKey(deviceId, botId);
  unreportedReads.set(key, Math.max(unreportedReads.get(key) ?? 0, at));
  if (bot.hostReadAt !== undefined && bot.online) sendRemoteBotRead(deviceId, botId, at);
}
