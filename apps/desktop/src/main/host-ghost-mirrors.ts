/**
 * Client-mode synchronous cache mirrors for the 6 Host-owned `S:mirror` plugin channels:
 * - `ghosts:recommendations` (trusted renderer only)
 * - `ghosts:recent-usage`
 * - `ghosts:unread` (trusted renderer only)
 * - `ghosts:builtin-status`
 * - `ghosts:workdir-prefs` (parameterized by `workdir`)
 * - `ghosts:errand-prefs` (parameterized by `ghostId`)
 *
 * Preloaded via `POST /api/ghosts/mirrors`, kept live by SSE `plugin_push` events,
 * and cleared atomically on owner changes. Whole-slice updates fence older
 * snapshots; keyed pushes are merged over the snapshot for their own keys only.
 */

import type { IpcMainEvent } from 'electron';
import { isHostGhostMirrorPush, matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';

import type { HomePluginRecommendationsSnapshot } from '../shared/homePluginRecommendations.js';
import type { RestorableBuiltinGhost } from './cindy-brain/builtinGhostProvisioner.js';
import type { GhostUnreadEntry } from './cindy-brain/ghostUnreadStore.js';
import { normalizeWorkdirKey } from './cindy-brain/ghostWorkdirPrefs.js';
import type { PluginTaskConfig } from './cindy-brain/pluginTaskPrefsStore.js';
import { claimProxiedEventChannels, type HostClient } from './host-delegation.js';

export type HostGhostMirrorChannel =
  | 'ghosts:recommendations'
  | 'ghosts:recent-usage'
  | 'ghosts:unread'
  | 'ghosts:builtin-status'
  | 'ghosts:workdir-prefs'
  | 'ghosts:errand-prefs';

/** The one-way renderer reads this cache serves in client mode. */
export const HOST_GHOST_MIRROR_CHANNELS: readonly HostGhostMirrorChannel[] = [
  'ghosts:recommendations',
  'ghosts:recent-usage',
  'ghosts:unread',
  'ghosts:builtin-status',
  'ghosts:workdir-prefs',
  'ghosts:errand-prefs',
];

export interface HostGhostMirrorRegistration {
  readonly channel: HostGhostMirrorChannel;
}

const GHOST_ROSTER_WRITERS = [
  'ghosts:install',
  'ghosts:install-github-release',
  'ghosts:update',
  'ghosts:github-release',
  'ghosts:uninstall',
  'ghosts:restore-builtin',
  'ghosts:set-enabled',
] as const;

export const HOST_GHOST_MIRROR_WRITERS = {
  'ghosts:recommendations': [...GHOST_ROSTER_WRITERS, 'ghosts:mark-used'],
  'ghosts:recent-usage': ['ghosts:mark-used', 'ghosts:uninstall'],
  'ghosts:unread': [...GHOST_ROSTER_WRITERS, 'ghosts:clear-unread'],
  'ghosts:builtin-status': GHOST_ROSTER_WRITERS,
  'ghosts:workdir-prefs': ['ghosts:workdir-prefs:set'],
  'ghosts:errand-prefs': ['ghosts:errand-prefs:set'],
} as const satisfies Record<HostGhostMirrorChannel, readonly string[]>;

export function selectHostGhostMirrors(hostWriteChannels: readonly string[]): HostGhostMirrorRegistration[] {
  return HOST_GHOST_MIRROR_CHANNELS
    .filter((channel) => HOST_GHOST_MIRROR_WRITERS[channel].every((writer) => hostWriteChannels.includes(writer)))
    .map((channel) => ({ channel }));
}

export interface HostGhostMirrorsSnapshot {
  ownerStamp: HostIpcOwnerStamp;
  recommendations?: HomePluginRecommendationsSnapshot;
  recentUsage?: { ids?: string[] };
  unread?: { entries?: GhostUnreadEntry[] };
  builtinStatus?: {
    builtinIds?: string[];
    enterpriseIds?: string[];
    restorable?: RestorableBuiltinGhost[];
  };
  workdirPrefs?: { disabledByWorkdir?: Record<string, string[]> };
  errandPrefs?: {
    byGhostId?: Record<string, PluginTaskConfig>;
    auxiliaryModelLabel?: string | null;
    /** False when the Host could not read a preference source; absent means authoritative. */
    ready?: boolean;
  };
}

export interface HostGhostMirrorsHandle {
  readonly ready: Promise<void>;
  refresh(options?: { broadcast?: boolean }): Promise<void>;
  updateOwner(owner: HostIpcOwnerStamp): boolean;
  /** Apply a Host SSE `plugin_push` update to keep the synchronous mirrors fresh. */
  applyPush(channel: string, payload: unknown, ownerStamp: unknown): true | void;
  /** Re-fetch once an app-session boundary that blocked the last refresh has ended. */
  resumeAfterBoundary(): void;
}

type SliceKey =
  | 'recommendations'
  | 'recentUsage'
  | 'unread'
  | 'builtinStatus'
  | 'workdirPrefs'
  | 'errandPrefs'
  | 'auxiliaryModelLabel';

const emptyRecommendations = (): HomePluginRecommendationsSnapshot => ({
  ownerId: null,
  sources: [],
  recentIds: [],
  newlyInstalledId: null,
});

function cloneRecommendations(value: HomePluginRecommendationsSnapshot): HomePluginRecommendationsSnapshot {
  return {
    ownerId: value.ownerId,
    sources: value.sources.map((source) => ({
      ...source,
      ...(source.items ? { items: source.items.map((item) => ({ ...item })) } : {}),
    })),
    recentIds: [...value.recentIds],
    newlyInstalledId: value.newlyInstalledId,
  };
}

function isRecommendationsSnapshot(value: unknown): value is HomePluginRecommendationsSnapshot {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.ownerId === null || typeof candidate.ownerId === 'string')
    && Array.isArray(candidate.sources)
    && Array.isArray(candidate.recentIds)
    && (candidate.newlyInstalledId === null || typeof candidate.newlyInstalledId === 'string')
  );
}

function sanitizeUnreadEntries(raw: unknown): GhostUnreadEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: GhostUnreadEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const { ghostId, summary, at } = item as Record<string, unknown>;
    if (typeof ghostId !== 'string' || typeof at !== 'number' || !Number.isFinite(at)) continue;
    entries.push({
      ghostId,
      ...(typeof summary === 'string' && summary.length > 0 ? { summary } : {}),
      at,
    });
  }
  entries.sort((a, b) => b.at - a.at);
  return entries;
}

function sanitizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string');
}

function sanitizeWorkdirMap(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const map: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const normalizedKey = normalizeWorkdirKey(key);
    if (!normalizedKey) continue;
    const ids = sanitizeStringList(value);
    if (ids.length > 0) map[normalizedKey] = [...new Set(ids)].sort();
  }
  return map;
}

/** Value comparison for the errand slice: a re-read that changed saved values re-notifies editors. */
function sameErrandMap(a: Record<string, PluginTaskConfig>, b: Record<string, PluginTaskConfig>): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && JSON.stringify(a[key]) === JSON.stringify(b[key]));
}

function sanitizeErrandMap(raw: unknown): Record<string, PluginTaskConfig> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const map: Record<string, PluginTaskConfig> = {};
  for (const [ghostId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      map[ghostId] = { ...(value as PluginTaskConfig) };
    }
  }
  return map;
}

/** Apply snapshot values to untouched keys, including deletion tombstones. */
function mergeSnapshotKeys<T>(snapshot: Record<string, T>, live: Record<string, T>,
  updated: Map<string, number>, request: number): Record<string, T> {
  for (const [key, version] of updated) {
    if (version <= request) continue;
    if (Object.hasOwn(live, key)) Object.defineProperty(snapshot, key, {
      value: live[key], configurable: true, enumerable: true, writable: true,
    });
    else delete snapshot[key];
  }
  return snapshot;
}

export function registerHostGhostMirrors(input: {
  readonly client: HostClient;
  readonly readOwner: () => HostIpcOwnerStamp;
  readonly isTrusted: (event: IpcMainEvent) => boolean;
  readonly mirrors: readonly HostGhostMirrorRegistration[];
  readonly onBroadcast?: (state: { unreadEntries?: GhostUnreadEntry[]; recentIds?: string[] }, owner: HostIpcOwnerStamp) => void;
  /** True while the app session is between owners: the cache must not serve or absorb anything. */
  readonly isBoundaryPending?: () => boolean;
  /**
   * Fired when the errand slice becomes authoritative (the initial snapshot landed
   * after a deferred refresh) or a keyed push changes one plugin. Mounted editors
   * re-read the synchronous mirror through this signal.
   */
  readonly onErrandPrefsChanged?: (ghostId: string | null, owner: HostIpcOwnerStamp) => void;
  readonly ipcMain: {
    on(channel: string, listener: (event: IpcMainEvent, ...args: unknown[]) => void): void;
    removeAllListeners?: (channel: string) => void;
  };
}): HostGhostMirrorsHandle {
  let activeOwner = { ...input.readOwner() };
  const selected = new Set(input.mirrors.map(({ channel }) => channel));
  const onErrandPrefsChanged = selected.has('ghosts:errand-prefs') ? input.onErrandPrefsChanged : undefined;
  let epoch = 0;
  let sequence = 0;
  const full = new Map<SliceKey, number>();
  const refreshes = new Set<number>();
  const unreadKeys = new Map<string, number>();
  const workdirKeys = new Map<string, number>();
  const errandKeys = new Map<string, number>();
  // Keys whose value a Host push proved, with the sequence at which that push
  // arrived. A failed whole snapshot revokes every proof older than its request;
  // only a later keyed push may restore readiness for that plugin.
  const errandReadyKeys = new Map<string, number>();
  const clearKeys = () => {
    unreadKeys.clear();
    workdirKeys.clear();
    errandKeys.clear();
  };
  const noteKey = (keys: Map<string, number>, key: string) => {
    if (refreshes.size) keys.set(key, ++sequence);
  };
  const noteFull = (slice: SliceKey) => full.set(slice, ++sequence);

  let recommendations: HomePluginRecommendationsSnapshot = emptyRecommendations();
  let recentIds: string[] = [];
  let unreadEntries: GhostUnreadEntry[] = [];
  let builtinStatus: {
    builtinIds: string[];
    enterpriseIds: string[];
    restorable: RestorableBuiltinGhost[];
  } = { builtinIds: [], enterpriseIds: [], restorable: [] };
  let disabledByWorkdir: Record<string, string[]> = {};
  let errandByGhostId: Record<string, PluginTaskConfig> = {};
  let auxiliaryModelLabel: string | null = null;
  // The full errand slice has not arrived yet: `{}` is "unknown", not "no preferences".
  let errandPrefsReady = false;
  const revokeErrandReadiness = (through: number): boolean => {
    let changed = errandPrefsReady;
    errandPrefsReady = false;
    for (const [ghostId, version] of errandReadyKeys) {
      if (version > through) continue;
      errandReadyKeys.delete(ghostId);
      changed = true;
    }
    return changed;
  };
  // A refresh skipped by an owner boundary must run once the boundary ends.
  let deferred = false;

  const resetState = () => {
    recommendations = emptyRecommendations();
    recentIds = [];
    unreadEntries = [];
    builtinStatus = { builtinIds: [], enterpriseIds: [], restorable: [] };
    disabledByWorkdir = {};
    errandByGhostId = {};
    auxiliaryModelLabel = null;
    errandPrefsReady = false;
    errandReadyKeys.clear();
    deferred = false;
  };

  /**
   * A synchronous mirror read may only answer the cache of the owner it belongs to.
   * `activeOwner` moves on updateOwner; if the authoritative owner or the app-session
   * boundary already moved, answer an empty projection instead of another account's data.
   */
  const cacheIsCurrent = () => !input.isBoundaryPending?.()
    && matchesHostIpcOwnerStamp(input.readOwner(), activeOwner);

  const broadcast = () => {
    if (!cacheIsCurrent()) return;
    const sendUnread = selected.has('ghosts:unread');
    const sendRecent = selected.has('ghosts:recent-usage');
    if (!sendUnread && !sendRecent) return;
    input.onBroadcast?.({
      ...(sendUnread ? { unreadEntries: unreadEntries.map((entry) => ({ ...entry })) } : {}),
      ...(sendRecent ? { recentIds: [...recentIds] } : {}),
    }, activeOwner);
  };

  const handlers: Record<HostGhostMirrorChannel, (event: IpcMainEvent, ...args: unknown[]) => void> = {
    'ghosts:recommendations': (event) => {
      event.returnValue = cacheIsCurrent() && input.isTrusted(event)
        ? cloneRecommendations(recommendations)
        : emptyRecommendations();
    },
    'ghosts:recent-usage': (event) => {
      event.returnValue = { ids: cacheIsCurrent() ? [...recentIds] : [] };
    },
    'ghosts:unread': (event) => {
      event.returnValue = {
        entries: cacheIsCurrent() && input.isTrusted(event)
          ? unreadEntries.map((entry) => ({ ...entry })) : [],
      };
    },
    'ghosts:builtin-status': (event) => {
      event.returnValue = cacheIsCurrent() ? {
        builtinIds: [...builtinStatus.builtinIds],
        enterpriseIds: [...builtinStatus.enterpriseIds],
        restorable: builtinStatus.restorable.map((item) => ({ ...item })),
      } : { builtinIds: [], enterpriseIds: [], restorable: [] };
    },
    'ghosts:workdir-prefs': (event, workdir) => {
      const workdirKey = typeof workdir === 'string' ? normalizeWorkdirKey(workdir) : '';
      event.returnValue = {
        disabled: cacheIsCurrent() && workdirKey ? [...(disabledByWorkdir[workdirKey] ?? [])] : [],
        workdirKey,
      };
    },
    'ghosts:errand-prefs': (event, ghostId) => {
      const current = cacheIsCurrent();
      const key = typeof ghostId === 'string' ? ghostId : '';
      // Before the full snapshot lands, only a keyed push for this plugin proves
      // its configuration; an unmaterialized cache means "not ready", not "empty".
      const ready = current && (errandPrefsReady || (key !== '' && errandReadyKeys.has(key)));
      // A same-owner good cache may still be shown while not ready; `ready: false`
      // keeps the whole-card save locked until a fresh snapshot lands.
      const config = current && key ? errandByGhostId[key] : undefined;
      event.returnValue = {
        config: config ? { ...config } : {},
        auxiliaryModelLabel: current ? auxiliaryModelLabel : null,
        ready,
      };
    },
  };

  for (const { channel } of input.mirrors) {
    input.ipcMain.removeAllListeners?.(channel);
    input.ipcMain.on(channel, handlers[channel]);
  }
  // registerGhostIpc() runs later in client mode and would add a second local listener for each
  // mirror channel; the Host cache is the only producer of these synchronous reads.
  claimProxiedEventChannels(input.ipcMain, input.mirrors.map(({ channel }) => channel), () => undefined);

  const refresh = async (options?: { broadcast?: boolean }): Promise<void> => {
    if (input.isBoundaryPending?.()) {
      deferred = true;
      return;
    }
    const request = ++sequence;
    const requestEpoch = epoch;
    const defer = () => {
      if (requestEpoch === epoch) deferred = true;
    };
    const owner = { ...input.readOwner() };
    // Every slice, not just the first, is fenced by the same owner/boundary test:
    // a boundary that starts while the response is in flight must leave the cache alone.
    const writable = () => requestEpoch === epoch
      && !input.isBoundaryPending?.()
      && matchesHostIpcOwnerStamp(owner, input.readOwner());
    const take = (slice: SliceKey): boolean => {
      if ((full.get(slice) ?? 0) > request) return false;
      full.set(slice, request);
      return true;
    };
    refreshes.add(request);
    try {
      const raw = await input.client.request('/api/ghosts/mirrors');
      if (!writable() || !raw || typeof raw !== 'object') { defer(); return; }
      const snapshot = raw as HostGhostMirrorsSnapshot;
      if (!matchesHostIpcOwnerStamp(snapshot.ownerStamp, owner)) { defer(); return; }
      const errandWasReady = errandPrefsReady;
      const previousLabel = auxiliaryModelLabel;
      let errandChanged = false;
      if (writable() && isRecommendationsSnapshot(snapshot.recommendations) && take('recommendations')) {
        recommendations = cloneRecommendations(snapshot.recommendations);
        if ((full.get('recentUsage') ?? 0) > request) syncRecommendationRecentIds();
      }
      if (writable() && snapshot.recentUsage && take('recentUsage')) {
        recentIds = sanitizeStringList(snapshot.recentUsage.ids);
      }
      if (writable() && snapshot.unread && take('unread')) {
        const byGhost = (entries: GhostUnreadEntry[]) => Object.fromEntries(entries.map(entry => [entry.ghostId, entry]));
        unreadEntries = Object.values(mergeSnapshotKeys(byGhost(sanitizeUnreadEntries(snapshot.unread.entries)),
          byGhost(unreadEntries), unreadKeys, request)).sort((a, b) => b.at - a.at);
      }
      if (writable() && snapshot.builtinStatus && take('builtinStatus')) {
        builtinStatus = {
          builtinIds: sanitizeStringList(snapshot.builtinStatus.builtinIds),
          enterpriseIds: sanitizeStringList(snapshot.builtinStatus.enterpriseIds),
          restorable: Array.isArray(snapshot.builtinStatus.restorable)
            ? snapshot.builtinStatus.restorable.map((item) => ({ ...item }))
            : [],
        };
      }
      if (writable() && snapshot.workdirPrefs && take('workdirPrefs')) {
        disabledByWorkdir = mergeSnapshotKeys(sanitizeWorkdirMap(snapshot.workdirPrefs.disabledByWorkdir),
          disabledByWorkdir, workdirKeys, request);
      }
      if (writable() && snapshot.errandPrefs && take('errandPrefs')) {
        const { byGhostId, ready } = snapshot.errandPrefs;
        if ((ready !== undefined && ready !== true) || !byGhostId || typeof byGhostId !== 'object' || Array.isArray(byGhostId)) {
          // The Host could not read a preference source. Keep the last good values
          // for display but stop publishing the slice as authoritative, including
          // keyed proofs that predate this snapshot.
          errandChanged = revokeErrandReadiness(request);
          defer();
        } else {
          const next = mergeSnapshotKeys(sanitizeErrandMap(byGhostId),
            errandByGhostId, errandKeys, request);
          errandChanged = !sameErrandMap(next, errandByGhostId);
          errandByGhostId = next;
          errandPrefsReady = true;
        }
      }
      if (writable() && selected.has('ghosts:errand-prefs') && !snapshot.errandPrefs && !errandPrefsReady) defer();
      if (writable() && snapshot.errandPrefs && take('auxiliaryModelLabel')) {
        auxiliaryModelLabel = typeof snapshot.errandPrefs.auxiliaryModelLabel === 'string'
          ? snapshot.errandPrefs.auxiliaryModelLabel
          : null;
      }
      if (writable() && (errandChanged || errandPrefsReady !== errandWasReady || auxiliaryModelLabel !== previousLabel)) {
        // The mounted editor re-reads the mirror on every authority or value change,
        // so a reconnect that updates the saved model cannot leave a stale card.
        onErrandPrefsChanged?.(null, owner);
      }
      if (options?.broadcast) broadcast();
    } catch (error) {
      // A failed prefetch is not an authoritative empty configuration; retry on the
      // next auth/connection event instead of ever presenting `{}` as saved values.
      defer();
      throw error;
    } finally {
      refreshes.delete(request);
      if (!refreshes.size) clearKeys();
    }
  };

  const resumeAfterBoundary = (): void => {
    if (!deferred || input.isBoundaryPending?.()) return;
    deferred = false;
    void refresh({ broadcast: true }).catch(() => undefined);
  };

  const updateOwner = (owner: HostIpcOwnerStamp): boolean => {
    if (matchesHostIpcOwnerStamp(owner, activeOwner)) return false;
    activeOwner = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration };
    epoch += 1;
    refreshes.clear();
    full.clear();
    clearKeys();
    resetState();
    broadcast();
    return true;
  };

  const syncRecommendationRecentIds = () => {
    const installed = new Set(recommendations.sources.map((source) => source.ghostId));
    recommendations = { ...recommendations, recentIds: recentIds.filter(id => installed.has(id)) };
  };

  const applyPush = (channel: string, payload: unknown, ownerStamp: unknown): true | void => {
    if (!cacheIsCurrent()) return;
    if ((isHostGhostMirrorPush(channel) || ownerStamp !== undefined)
      && !matchesHostIpcOwnerStamp(ownerStamp, activeOwner)) return;
    if (channel === 'ghosts:recent-usage-changed') {
      const ids = sanitizeStringList((payload as { ids?: unknown } | null)?.ids);
      recentIds = ids;
      noteFull('recentUsage');
      syncRecommendationRecentIds();
      return;
    }
    if (channel === 'ghosts:unread-snapshot') {
      unreadEntries = sanitizeUnreadEntries((payload as { entries?: unknown } | null)?.entries);
      noteFull('unread');
      unreadKeys.clear();
      return;
    }
    if (channel === 'ghosts:badge') {
      const p = payload as { ghostId?: unknown; unread?: unknown; summary?: unknown; at?: unknown } | null;
      if (!p || typeof p.ghostId !== 'string' || typeof p.unread !== 'boolean') return;
      noteKey(unreadKeys, p.ghostId);
      const rest = unreadEntries.filter((entry) => entry.ghostId !== p.ghostId);
      if (!p.unread) {
        unreadEntries = rest;
        return;
      }
      const at = typeof p.at === 'number' && Number.isFinite(p.at) ? p.at : Date.now();
      const summary = typeof p.summary === 'string' && p.summary.length > 0 ? p.summary : undefined;
      unreadEntries = [{ ghostId: p.ghostId, ...(summary ? { summary } : {}), at }, ...rest]
        .sort((a, b) => b.at - a.at);
      return;
    }
    if (channel === 'ghosts:workdir-prefs-changed') {
      const p = payload as { workdirKey?: unknown; disabled?: unknown } | null;
      if (!p || typeof p.workdirKey !== 'string') return;
      const key = normalizeWorkdirKey(p.workdirKey);
      if (!key) return;
      noteKey(workdirKeys, key);
      const disabled = [...new Set(sanitizeStringList(p.disabled))].sort();
      const next = { ...disabledByWorkdir };
      if (disabled.length === 0) delete next[key];
      else next[key] = disabled;
      disabledByWorkdir = next;
      return;
    }
    if (channel === 'ghosts:errand-prefs-changed') {
      if (!selected.has('ghosts:errand-prefs')) return;
      const p = payload as {
        ghostId?: unknown;
        config?: unknown;
        auxiliaryModelLabel?: unknown;
      } | null;
      if (!p || typeof p.ghostId !== 'string' || !Object.hasOwn(p, 'config')) {
        const invalidatedAt = sequence + 1;
        noteFull('errandPrefs');
        noteFull('auxiliaryModelLabel');
        if (revokeErrandReadiness(invalidatedAt)) onErrandPrefsChanged?.(null, activeOwner);
        void refresh().catch(() => undefined);
        return true;
      }
      noteKey(errandKeys, p.ghostId);
      errandReadyKeys.set(p.ghostId, ++sequence);
      const next = { ...errandByGhostId };
      if (p.config && typeof p.config === 'object' && !Array.isArray(p.config) && Object.keys(p.config).length > 0) {
        next[p.ghostId] = { ...(p.config as PluginTaskConfig) };
      } else {
        delete next[p.ghostId];
      }
      errandByGhostId = next;
      if (p.auxiliaryModelLabel === null || typeof p.auxiliaryModelLabel === 'string') {
        noteFull('auxiliaryModelLabel');
        auxiliaryModelLabel = p.auxiliaryModelLabel;
      }
      onErrandPrefsChanged?.(p.ghostId, activeOwner);
      return true;
    }
    if (channel === 'ghosts:recommendations-changed') {
      if (!selected.has('ghosts:recommendations')) return;
      if (isRecommendationsSnapshot(payload)) {
        recommendations = cloneRecommendations(payload);
        noteFull('recommendations');
      } else {
        void refresh().catch(() => undefined);
      }
      return;
    }
    if (channel === 'ghosts:changed') {
      void refresh().catch(() => undefined);
    }
  };

  const ready = refresh({ broadcast: true }).catch(() => undefined);
  return { ready, refresh, updateOwner, applyPush, resumeAfterBoundary };
}
