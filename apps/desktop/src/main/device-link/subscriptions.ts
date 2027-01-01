import { CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1, type Topic } from '@cindy/device-link';
import type { HistoryPageShape } from '../localDb/ipc/historyViewReader';
import { scheduleUnrefDeadline } from '../utils/scheduleDeadline';

export const LEGACY_TOPIC = '*';

type StoredTopic = Topic | typeof LEGACY_TOPIC;

interface ControllerEntry {
  name: string;
  topics: Set<StoredTopic>;
  capabilities: Set<string>;
}

export type ControllerActivity = 'viewing' | 'executing';

export interface ActiveController {
  deviceId: string;
  name: string;
  activity?: ControllerActivity;
}

export interface RemoteSubscriptionArchiveProtection {
  viewed: ReadonlySet<string>;
  remoteUnknown: boolean;
}

const registry = new Map<string, ControllerEntry>();
const knownControllerIds = new Set<string>();
const rememberedTopicsByController = new Map<string, Set<StoredTopic>>();
const rememberedCapabilitiesByController = new Map<string, Set<string>>();
const disconnectedAtByController = new Map<string, number>();
const rememberedExpiredListeners = new Set<(deviceIds: readonly string[]) => void>();
const remoteArchiveProtectionRelaxedListeners = new Set<() => void>();
export const REMEMBERED_OFFLINE_CONTROLLER_TTL_MS = 5 * 60 * 1000;
const MAX_REMEMBERED_OFFLINE_CONTROLLERS = 64;
const monotonicNow = (): number => performance.now();
let rememberedOfflineSweepTimer: (() => void) | null = null;

function clearRememberedOfflineSweepTimer(): void {
  if (rememberedOfflineSweepTimer !== null) {
    rememberedOfflineSweepTimer();
    rememberedOfflineSweepTimer = null;
  }
}

function notifyRememberedExpired(deviceIds: readonly string[]): void {
  if (deviceIds.length === 0) return;
  for (const listener of rememberedExpiredListeners) {
    try {
      listener(deviceIds);
    } catch {
    }
  }
}

function hasRemoteArchiveProtectionRelaxed(
  before: RemoteSubscriptionArchiveProtection,
  after: RemoteSubscriptionArchiveProtection,
): boolean {
  if (after.remoteUnknown) return false;
  if (before.remoteUnknown) return true;
  for (const sessionId of before.viewed) {
    if (!after.viewed.has(sessionId)) return true;
  }
  return false;
}

function notifyRemoteArchiveProtectionRelaxed(): void {
  for (const listener of [...remoteArchiveProtectionRelaxedListeners]) {
    try {
      listener();
    } catch {
    }
  }
}

function withRemoteArchiveProtectionRelaxationCheck<T>(mutate: () => T): T {
  if (remoteArchiveProtectionRelaxedListeners.size === 0) return mutate();
  const before = getRemoteArchiveProtection();
  const result = mutate();
  if (hasRemoteArchiveProtectionRelaxed(before, getRemoteArchiveProtection())) {
    notifyRemoteArchiveProtectionRelaxed();
  }
  return result;
}

export function onRemoteArchiveProtectionRelaxed(listener: () => void): () => void {
  remoteArchiveProtectionRelaxedListeners.add(listener);
  return () => {
    remoteArchiveProtectionRelaxedListeners.delete(listener);
  };
}

export function getRemoteArchiveProtection(): RemoteSubscriptionArchiveProtection {
  const viewed = new Set<string>();
  let remoteUnknown = false;
  const controllerIds = new Set<string>([
    ...knownControllerIds,
    ...registry.keys(),
    ...rememberedTopicsByController.keys(),
  ]);
  for (const deviceId of controllerIds) {
    const active = registry.get(deviceId)?.topics;
    const remembered = rememberedTopicsByController.get(deviceId);
    const hasActive = active !== undefined && active.size > 0;
    const hasRemembered = remembered !== undefined && remembered.size > 0;
    if (!hasActive && !hasRemembered) {
      remoteUnknown = true;
      continue;
    }
    if (active) {
      for (const topic of active) {
        if (topic === LEGACY_TOPIC) {
          remoteUnknown = true;
        } else if (topic.startsWith('session:')) {
          const sessionId = topic.slice(8);
          if (sessionId.length > 0) viewed.add(sessionId);
        }
      }
    }
    if (remembered) {
      for (const topic of remembered) {
        if (topic === LEGACY_TOPIC) {
          remoteUnknown = true;
        } else if (topic.startsWith('session:')) {
          const sessionId = topic.slice(8);
          if (sessionId.length > 0) viewed.add(sessionId);
        }
      }
    }
  }
  return { viewed, remoteUnknown };
}

function scheduleRememberedOfflineSweep(): void {
  clearRememberedOfflineSweepTimer();
  const oldest = disconnectedAtByController.values().next().value as number | undefined;
  if (oldest === undefined) return;
  rememberedOfflineSweepTimer = scheduleUnrefDeadline(() => {
    rememberedOfflineSweepTimer = null;
    pruneExpiredRememberedControllers();
  }, oldest + REMEMBERED_OFFLINE_CONTROLLER_TTL_MS + 1, monotonicNow);
}

export function onRememberedControllersExpired(
  listener: (deviceIds: readonly string[]) => void,
): () => void {
  rememberedExpiredListeners.add(listener);
  return () => {
    rememberedExpiredListeners.delete(listener);
  };
}

function purgeRememberedControllerState(deviceId: string): boolean {
  let removed = false;
  if (disconnectedAtByController.delete(deviceId)) removed = true;
  if (foldedAcrossLink.delete(deviceId)) removed = true;
  if (knownControllerIds.delete(deviceId)) removed = true;
  if (rememberedTopicsByController.delete(deviceId)) removed = true;
  if (rememberedCapabilitiesByController.delete(deviceId)) removed = true;
  return removed;
}

export function pruneExpiredRememberedControllers(now = performance.now()): string[] {
  return withRemoteArchiveProtectionRelaxationCheck(() => {
    const cutoff = now - REMEMBERED_OFFLINE_CONTROLLER_TTL_MS;
    const expired: string[] = [];
    for (const [deviceId, disconnectedAt] of disconnectedAtByController) {
      if (disconnectedAt > cutoff) break;
      expired.push(deviceId);
    }
    for (const deviceId of expired) {
      purgeRememberedControllerState(deviceId);
    }
    scheduleRememberedOfflineSweep();
    notifyRememberedExpired(expired);
    return expired;
  });
}

function markControllerOfflineRemembered(deviceId: string): void {
  withRemoteArchiveProtectionRelaxationCheck(() => {
    if (
      !knownControllerIds.has(deviceId)
      && !rememberedTopicsByController.has(deviceId)
      && !rememberedCapabilitiesByController.has(deviceId)
    ) {
      return;
    }
    disconnectedAtByController.delete(deviceId);
    disconnectedAtByController.set(deviceId, performance.now());
    const evicted: string[] = [];
    while (disconnectedAtByController.size > MAX_REMEMBERED_OFFLINE_CONTROLLERS) {
      const oldestId = disconnectedAtByController.keys().next().value as string | undefined;
      if (!oldestId) break;
      purgeRememberedControllerState(oldestId);
      evicted.push(oldestId);
    }
    scheduleRememberedOfflineSweep();
    notifyRememberedExpired(evicted);
  });
}
interface HistoryViewRecord {
  ready: boolean;
  liveKeys: readonly string[];
  expanded: Set<string>;
  workLines: boolean;
  shape?: HistoryPageShape;
  shapeSeq: number;
}
const historyViewsByController = new Map<string, Map<string, HistoryViewRecord>>();
const foldedAcrossLink = new Map<string, Set<string>>();
const MAX_FOLDED_ACROSS_LINK = 256;
const MAX_FOLDED_ACROSS_LINK_CONTROLLERS = 64;

export function forgetFoldedAcrossLink(deviceId: string, sessionId: string): void {
  const sessions = foldedAcrossLink.get(deviceId);
  if (!sessions?.delete(sessionId) || sessions.size > 0) return;
  foldedAcrossLink.delete(deviceId);
}

export function prepareHistoryView(deviceId: string, sessionId: string) {
  if (!controllerHasTopic(deviceId, `session:${sessionId}`)) return undefined;
  const views = historyViewsByController.get(deviceId) ?? new Map();
  const view: HistoryViewRecord = views.get(sessionId)
    ?? { ready: false, liveKeys: [], expanded: new Set<string>(), workLines: false, shapeSeq: 0 };
  views.set(sessionId, view);
  historyViewsByController.set(deviceId, views);
  const isCurrent = () => historyViewsByController.get(deviceId)?.get(sessionId) === view;
  return {
    disable(): void {
      if (!isCurrent()) return;
      views.delete(sessionId);
      forgetFoldedAcrossLink(deviceId, sessionId);
    },
    update(liveKeys: readonly string[], latest?: { workLines: boolean; shape?: HistoryPageShape }): void {
      if (!isCurrent()) return;
      forgetFoldedAcrossLink(deviceId, sessionId);
      view.liveKeys = [...liveKeys];
      view.ready = true;
      if (latest) {
        view.workLines = latest.workLines;
        view.shape = latest.shape;
        view.shapeSeq += 1;
      }
    },
    setExpanded(keys: readonly string[]): void {
      if (!isCurrent() || !view.ready) return;
      view.expanded = new Set(keys);
    },
  };
}

export function clearHistoryViews(deviceId: string): void {
  const views = historyViewsByController.get(deviceId);
  if (views && controllerSupports(deviceId, CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1)) {
    const kept = foldedAcrossLink.get(deviceId) ?? new Set<string>();
    for (const [sessionId, view] of views) {
      if (!view.ready || view.liveKeys.some((key) => view.expanded.has(key))) continue;
      kept.delete(sessionId);
      kept.add(sessionId);
      if (kept.size > MAX_FOLDED_ACROSS_LINK) kept.delete(kept.values().next().value!);
    }
    if (kept.size > 0) {
      foldedAcrossLink.delete(deviceId);
      foldedAcrossLink.set(deviceId, kept);
      if (foldedAcrossLink.size > MAX_FOLDED_ACROSS_LINK_CONTROLLERS) foldedAcrossLink.delete(foldedAcrossLink.keys().next().value!);
    }
  }
  historyViewsByController.delete(deviceId);
}

export function hasHistoryView(deviceId: string, sessionId: string, includePending = false): boolean {
  const view = historyViewsByController.get(deviceId)?.get(sessionId);
  return !!view && (includePending || view.ready);
}

export function historyWorkPatchTarget(deviceId: string, sessionId: string): { shape: HistoryPageShape; seq: number } | null {
  const view = historyViewsByController.get(deviceId)?.get(sessionId);
  return view?.ready && view.workLines && view.shape ? { shape: view.shape, seq: view.shapeSeq } : null;
}

export function recordHistoryWorkPatch(deviceId: string, sessionId: string, seq: number, shape: HistoryPageShape): boolean {
  const view = historyViewsByController.get(deviceId)?.get(sessionId);
  if (!view?.ready || view.shapeSeq !== seq) return false;
  view.shape = shape;
  view.shapeSeq += 1;
  return true;
}

export function keepsFoldedAcrossLink(deviceId: string, sessionId: string): boolean {
  return foldedAcrossLink.get(deviceId)?.has(sessionId) === true
    && historyViewsByController.get(deviceId)?.get(sessionId)?.ready !== true
    && controllerSupports(deviceId, CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1);
}

export function projectsHistoryDetails(deviceId: string, sessionId: string): boolean {
  const view = historyViewsByController.get(deviceId)?.get(sessionId);
  return !!view?.ready && !view.liveKeys.some((key) => view.expanded.has(key));
}

type TopicsListener = (topics: readonly string[]) => void;
let topicsSubscribedListener: TopicsListener | null = null;
let topicsReleasedListener: TopicsListener | null = null;

export function setTopicsSubscribedListener(cb: TopicsListener | null): void {
  topicsSubscribedListener = cb;
}

export function setTopicsReleasedListener(cb: TopicsListener | null): void {
  topicsReleasedListener = cb;
}

function notifySubscribed(topics: readonly string[]): void {
  if (!topicsSubscribedListener || topics.length === 0) return;
  try {
    topicsSubscribedListener(topics);
  } catch {
  }
}

function notifyReleased(topics: readonly string[]): void {
  if (!topicsReleasedListener || topics.length === 0) return;
  try {
    topicsReleasedListener(topics);
  } catch {
  }
}

function topicStillHeld(topic: StoredTopic): boolean {
  for (const e of registry.values()) {
    if (e.topics.has(topic)) return true;
  }
  return false;
}

function getOrCreate(deviceId: string, name?: string): ControllerEntry {
  let e = registry.get(deviceId);
  if (!e) {
    e = {
      name: name ?? deviceId.slice(0, 8),
      topics: new Set(),
      capabilities: new Set(),
    };
    registry.set(deviceId, e);
  } else if (name) {
    e.name = name;
  }
  return e;
}

function normalizeCapabilities(capabilities: readonly string[]): Set<string> {
  return new Set(capabilities.filter((value) => typeof value === 'string'));
}

export function subscribe(
  deviceId: string,
  topics: readonly string[],
  name?: string,
  capabilities?: readonly string[],
): void {
  if (topics.length === 0) return;
  if (disconnectedAtByController.delete(deviceId)) scheduleRememberedOfflineSweep();
  knownControllerIds.add(deviceId);
  const e = getOrCreate(deviceId, name);
  if (capabilities) {
    e.capabilities = normalizeCapabilities(capabilities);
    rememberedCapabilitiesByController.set(deviceId, new Set(e.capabilities));
  }
  for (const t of topics) e.topics.add(t as StoredTopic);
  const remembered = rememberedTopicsByController.get(deviceId) ?? new Set<StoredTopic>();
  for (const t of topics) remembered.add(t as StoredTopic);
  rememberedTopicsByController.set(deviceId, remembered);
  notifySubscribed(topics);
}

export function updateControllerMetadata(
  deviceId: string,
  name: string,
  capabilities?: readonly string[],
): boolean {
  if (disconnectedAtByController.delete(deviceId)) scheduleRememberedOfflineSweep();
  const e = registry.get(deviceId);
  if (capabilities) {
    const normalized = normalizeCapabilities(capabilities);
    rememberedCapabilitiesByController.set(deviceId, new Set(normalized));
    if (e) e.capabilities = normalized;
  }
  if (!e || e.name === name) return false;
  e.name = name;
  return true;
}

export function controllerHasTopic(deviceId: string, topic: string): boolean {
  return registry.get(deviceId)?.topics.has(topic as StoredTopic) === true;
}

export function getControllerTopics(deviceId: string): string[] {
  return [...new Set([
    ...(registry.get(deviceId)?.topics ?? []),
    ...(rememberedTopicsByController.get(deviceId) ?? []),
  ])];
}

export function unsubscribeLegacyTopic(deviceId: string): void {
  if (controllerHasTopic(deviceId, LEGACY_TOPIC) || rememberedTopicsByController.get(deviceId)?.has(LEGACY_TOPIC)) {
    unsubscribe(deviceId, [LEGACY_TOPIC]);
  }
}

export function unsubscribe(deviceId: string, topics: readonly string[]): void {
  withRemoteArchiveProtectionRelaxationCheck(() => {
    for (const topic of topics) {
      if (!topic.startsWith('session:')) continue;
      historyViewsByController.get(deviceId)?.delete(topic.slice(8));
      forgetFoldedAcrossLink(deviceId, topic.slice(8));
    }
    if (historyViewsByController.get(deviceId)?.size === 0) historyViewsByController.delete(deviceId);
    const e = registry.get(deviceId);
    const remembered = rememberedTopicsByController.get(deviceId);
    if (!e && !remembered) return;
    if (e) {
      for (const t of topics) e.topics.delete(t as StoredTopic);
    }
    let forgotRemembered = false;
    if (remembered) {
      for (const t of topics) remembered.delete(t as StoredTopic);
      if (remembered.size === 0) {
        const hadOfflineTimer = disconnectedAtByController.has(deviceId);
        forgotRemembered = purgeRememberedControllerState(deviceId);
        if (hadOfflineTimer) scheduleRememberedOfflineSweep();
      }
    }
    if (e?.topics.size === 0) registry.delete(deviceId);
    notifyReleased(topics.filter((t) => !topicStillHeld(t as StoredTopic)));
    if (forgotRemembered) notifyRememberedExpired([deviceId]);
  });
}

function clearActiveController(deviceId: string, markOffline: boolean): boolean {
  clearHistoryViews(deviceId);
  const e = registry.get(deviceId);
  if (!e) {
    if (markOffline && !disconnectedAtByController.has(deviceId)) markControllerOfflineRemembered(deviceId);
    return false;
  }
  const held = [...e.topics];
  registry.delete(deviceId);
  if (markOffline) markControllerOfflineRemembered(deviceId);
  notifyReleased(held.filter((t) => t !== LEGACY_TOPIC && !topicStillHeld(t)));
  return true;
}

export function clearController(deviceId: string): boolean {
  return clearActiveController(deviceId, true);
}

export function forgetKnownController(deviceId: string): void {
  withRemoteArchiveProtectionRelaxationCheck(() => {
    clearActiveController(deviceId, false);
    const hadOfflineTimer = disconnectedAtByController.has(deviceId);
    const removedRemembered = purgeRememberedControllerState(deviceId);
    if (hadOfflineTimer) scheduleRememberedOfflineSweep();
    if (removedRemembered) notifyRememberedExpired([deviceId]);
  });
}

export function clearAll(): void {
  withRemoteArchiveProtectionRelaxationCheck(() => {
    clearRememberedOfflineSweepTimer();
    disconnectedAtByController.clear();
    historyViewsByController.clear();
    foldedAcrossLink.clear();
    const held = new Set<StoredTopic>();
    for (const e of registry.values()) for (const t of e.topics) held.add(t);
    registry.clear();
    knownControllerIds.clear();
    rememberedTopicsByController.clear();
    rememberedCapabilitiesByController.clear();
    held.delete(LEGACY_TOPIC);
    notifyReleased([...held]);
  });
}

export function isEmpty(): boolean {
  return registry.size === 0;
}

export function hasRememberedTopics(): boolean {
  return rememberedTopicsByController.size > 0;
}

export function getControllerIds(): string[] {
  return [...registry.keys()];
}

export function getKnownControllerIds(): string[] {
  return [...knownControllerIds];
}

export function getKnownControllersForTopic(topic: Topic): string[] {
  const out: string[] = [];
  for (const [deviceId, topics] of rememberedTopicsByController) {
    if (topics.has(LEGACY_TOPIC) || topics.has(topic)) out.push(deviceId);
  }
  return out;
}

export function hasRememberedModernTopics(deviceId: string): boolean {
  const topics = rememberedTopicsByController.get(deviceId);
  return topics !== undefined && [...topics].some((topic) => topic !== LEGACY_TOPIC);
}

export function getControllersForTopic(topic: Topic): string[] {
  const out: string[] = [];
  for (const [id, e] of registry) {
    if (e.topics.has(LEGACY_TOPIC) || e.topics.has(topic)) out.push(id);
  }
  return out;
}

export function controllerSupports(deviceId: string, capability: string): boolean {
  return registry.get(deviceId)?.capabilities.has(capability) === true
    || rememberedCapabilitiesByController.get(deviceId)?.has(capability) === true;
}

function isControlTopic(t: StoredTopic): boolean {
  return t === LEGACY_TOPIC || t.startsWith('session:');
}

function collectControllers(matches: (topic: StoredTopic) => boolean): ActiveController[] {
  const out: ActiveController[] = [];
  for (const [id, e] of registry) {
    for (const t of e.topics) {
      if (matches(t)) {
        out.push({ deviceId: id, name: e.name });
        break;
      }
    }
  }
  return out;
}

export function getControlControllers(): ActiveController[] {
  return collectControllers(isControlTopic);
}

export function getUpdateRelaunchControllers(): ActiveController[] {
  return collectControllers((topic) => isControlTopic(topic) || topic.startsWith('fs-watch:'));
}

export const __testing = {
  reset(): void {
    clearRememberedOfflineSweepTimer();
    disconnectedAtByController.clear();
    historyViewsByController.clear();
    foldedAcrossLink.clear();
    registry.clear();
    knownControllerIds.clear();
    rememberedTopicsByController.clear();
    rememberedCapabilitiesByController.clear();
  },
  topicsOf(deviceId: string): string[] {
    return [...(registry.get(deviceId)?.topics ?? [])];
  },
};
