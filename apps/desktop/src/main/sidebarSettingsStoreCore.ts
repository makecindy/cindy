import { listLocalPinnedSessionIds } from './localDb/localPinnedSessions.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../shared/dataOwnerPush.js';
import { isIpcError } from '../shared/ipc-errors.js';
import { normalizeProjectKey, projectKeyComparisonKey } from '../shared/projectKeys.js';
import {
  hostOwnedPinnedOrderOnly,
  isHostOwnedPinnedEntry,
  type SyncedPinnedOrderSnapshot,
} from '@cindy/maker-shared/pinned-order-sync';
import { emitProjectCatalogChanged } from './projectCatalogEvents.js';
import {
  normalizeSidebarPinnedOrder,
  sidebarPinnedEntryComparisonKey,
  SIDEBAR_HIDDEN_MAIN_VIEW_MAX_ENTRIES,
  SIDEBAR_PINNED_ORDER_ENTRY_MAX_LENGTH,
  SIDEBAR_PINNED_ORDER_MAX_ENTRIES,
  isSidebarGhostId,
  type SidebarPinnedOrderMutation,
  type SidebarLegacyRendererOwnerClaim,
  type SidebarSettingsSnapshot,
} from '../shared/sidebarSettings.js';
import {
  activeOwnerScopeKey,
  dataOwnerStorageKey,
  getActiveAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from './appSessionState.js';
import { createLogger } from './logger.js';
import { inspectSettingsJson } from './maker-host/inspect-settings-json.js';
import { createOverrideSettingsFile, type OverrideSettingsCommitOptions } from './maker-host/override-settings-file.js';
import { atomicWriteFileSync, readAtomicFileSync } from './utils/atomicWriteFile.js';
import { throwIpcError } from './utils/ipcValidate.js';

interface SidebarSettingsPlatform {
  legacyRoot(): string | null;
  hasExclusiveSharedLegacyUserDataAccess(): boolean;
  isLegacyOwnerNamespaceClaimOwnedBy(owner: string): boolean;
  isLegacyOwnerNamespaceClaimedByOtherOwner(owner: string): boolean;
  broadcast(
    channel: string,
    value: readonly string[],
    owner: DataOwnerPushStamp,
    target: 'app' | 'trusted',
  ): void;
  pinnedOrderChangedRemote?(snapshot: SyncedPinnedOrderSnapshot, owner: DataOwnerPushStamp): void;
  projectVisibilityChanged?(owner: DataOwnerPushStamp): void;
  refreshInputDeviceTaskSlots(): Promise<unknown>;
}
let platform: SidebarSettingsPlatform = {
  legacyRoot: () => null,
  hasExclusiveSharedLegacyUserDataAccess: () => false,
  isLegacyOwnerNamespaceClaimOwnedBy: () => false,
  isLegacyOwnerNamespaceClaimedByOtherOwner: () => false,
  broadcast: () => {},
  refreshInputDeviceTaskSlots: async () => {},
};
export function configureSidebarSettingsPlatform(value: SidebarSettingsPlatform): void {
  platform = value;
}

interface SidebarSettingsShape {
  pinnedOrder: string[];
  hiddenProjectKeys: string[];
  hiddenMainViewGhostIds: string[];
}

const DEFAULTS: SidebarSettingsShape = {
  pinnedOrder: [],
  hiddenProjectKeys: [],
  hiddenMainViewGhostIds: [],
};
const MAX_HIDDEN_PROJECT_ENTRIES = 10_000;
const MAX_PROJECT_KEY_LENGTH = 4_096;
const MAX_SETTINGS_BYTES = 4 * 1024 * 1024;
const SETTINGS_FILE_NAME = 'sidebar-settings.json';
const LEGACY_RENDERER_OWNER_MARKER_FILE = 'sidebar-renderer-legacy-owner.v1.json';
const MAX_LEGACY_RENDERER_OWNER_MARKER_BYTES = 1_024;
const SIDEBAR_WRITE_OPTIONS = { preserveDefaults: true } as const;

const log = createLogger('sidebar-settings');
const stores = new Map<
  string,
  ReturnType<typeof createOverrideSettingsFile<SidebarSettingsShape>>
>();
const writeChains = new Map<string, Promise<unknown>>();
let pushedHiddenProjectKeys: { scopeKey: string; projectKeys: readonly string[] } | null = null;

function normalizeHiddenProjectKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const entry of raw) {
    const projectKey = normalizeProjectKey(entry);
    const comparisonKey = projectKeyComparisonKey(projectKey, process.platform);
    if (
      projectKey == null ||
      projectKey.length > MAX_PROJECT_KEY_LENGTH ||
      comparisonKey == null ||
      seen.has(comparisonKey)
    ) {
      continue;
    }
    seen.add(comparisonKey);
    normalized.push(projectKey);
    if (normalized.length >= MAX_HIDDEN_PROJECT_ENTRIES) break;
  }
  return normalized;
}

function normalizeHiddenMainViewGhostIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const entry of raw) {
    if (!isSidebarGhostId(entry) || seen.has(entry)) continue;
    seen.add(entry);
    normalized.push(entry);
    if (normalized.length >= SIDEBAR_HIDDEN_MAIN_VIEW_MAX_ENTRIES) break;
  }
  return normalized;
}

function normalizeSettings(raw: unknown): SidebarSettingsShape {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    pinnedOrder: normalizeSidebarPinnedOrder(value.pinnedOrder),
    hiddenProjectKeys: normalizeHiddenProjectKeys(value.hiddenProjectKeys),
    hiddenMainViewGhostIds: normalizeHiddenMainViewGhostIds(value.hiddenMainViewGhostIds),
  };
}

function sidebarSettingsErrorCode(error: unknown): string {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? (error as NodeJS.ErrnoException).code
      : undefined;
  return typeof code === 'string' && /^E[A-Z0-9_]{1,31}$/.test(code) ? code : 'INVALID_SETTINGS';
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function currentStore() {
  const session = getActiveAppSession();
  if (!session.dataOwnerId) {
    throwIpcError('PRECONDITION_FAILED', 'sidebar settings require an active data owner');
  }
  const ownerRoot = ownerScopedUserDataPath();
  let store = stores.get(ownerRoot);
  if (!store) {
    store = createOverrideSettingsFile<SidebarSettingsShape>({
      filePath: () => path.join(ownerRoot, SETTINGS_FILE_NAME),
      defaults: DEFAULTS,
      normalize: normalizeSettings,
      log,
      label: 'sidebar',
      scopeKey: activeOwnerScopeKey,
      maxBytes: MAX_SETTINGS_BYTES,
      preserveUnreadableFile: true,
      logLoadedValue: false,
      logReadErrorDetails: false,
    });
    stores.set(ownerRoot, store);
  }
  return store;
}

type SidebarStoreAccessResult = 'blocked' | 'ready' | 'snapshot-changed';

function sidebarStoreAccessResult(): SidebarStoreAccessResult {
  const session = getActiveAppSession();
  if (!session.dataOwnerId) return 'blocked';
  if (session.mode !== 'local' && session.mode !== 'cloud') return 'blocked';

  const scopedPathState = scopedSidebarPathState(ownerScopedUserDataPath(SETTINGS_FILE_NAME));
  if (scopedPathState === 'regular-file') return 'ready';
  if (scopedPathState === 'blocked') return 'blocked';

  if (session.mode === 'local') return 'ready';
  return claimLegacySidebarSettingsResult();
}

function requireSidebarStoreAccess(options: { rejectSnapshotChange?: boolean } = {}): void {
  const result = sidebarStoreAccessResult();
  if (result === 'blocked') {
    throwIpcError('PRECONDITION_FAILED', 'sidebar settings migration is pending');
  }
  if (options.rejectSnapshotChange && result === 'snapshot-changed') {
    throwIpcError('PRECONDITION_FAILED', 'sidebar settings changed during mutation');
  }
}

function hasAuthoritativePinnedOrder(customizedKeys: readonly string[]): boolean {
  return customizedKeys.includes('pinnedOrder');
}

function readCurrentSettings(): {
  settings: SidebarSettingsShape;
  pinnedOrderIsAuthoritative: boolean;
} {
  const accessResult = sidebarStoreAccessResult();
  if (accessResult === 'blocked') {
    return { settings: { ...DEFAULTS }, pinnedOrderIsAuthoritative: false };
  }
  const store = currentStore();
  const scopeKey = activeOwnerScopeKey();
  if (pushedHiddenProjectKeys?.scopeKey !== scopeKey) {
    pushedHiddenProjectKeys = { scopeKey, projectKeys: store.readState().value.hiddenProjectKeys };
  }
  store.invalidateIfChanged();
  const current = store.readState();
  return {
    settings: current.value,
    pinnedOrderIsAuthoritative: hasAuthoritativePinnedOrder(current.customizedKeys),
  };
}

export function inspectSidebarHiddenProjectKeys(profileRoot?: string): readonly string[] | null {
  const session = getActiveAppSession();
  if (!session.dataOwnerId || (session.mode !== 'cloud' && session.mode !== 'local')) return null;
  const file = ownerScopedUserDataPath(SETTINGS_FILE_NAME);
  const snapshot = inspectSettingsJson(file, raw => {
    if (raw.hiddenProjectKeys !== undefined && !Array.isArray(raw.hiddenProjectKeys)) return null;
    return normalizeHiddenProjectKeys(raw.hiddenProjectKeys);
  }, MAX_SETTINGS_BYTES);
  if (snapshot.status !== 'ready') return null;
  if (!snapshot.missing) return snapshot.value;
  if (scopedSidebarPathState(file) !== 'missing') return null;
  const noLegacyFile = profileRoot && sidebarPathState(path.join(profileRoot, SETTINGS_FILE_NAME)) === 'missing';
  return session.mode === 'local' || noLegacyFile ? [] : null;
}

export function inspectSidebarSettings(ownerRoot: string, mode: 'local' | 'cloud') {
  const filePath = path.join(ownerRoot, SETTINGS_FILE_NAME);
  const state = scopedSidebarPathState(filePath);
  if (state === 'blocked') return { status: 'unreadable' as const };
  if (state === 'missing' && mode === 'cloud') return { status: 'migrationPending' as const };
  return inspectSettingsJson(filePath, raw => {
    const hidden = raw.hiddenMainViewGhostIds;
    if (hidden !== undefined && (!Array.isArray(hidden) || hidden.length > SIDEBAR_HIDDEN_MAIN_VIEW_MAX_ENTRIES || !hidden.every(isSidebarGhostId) || new Set(hidden).size !== hidden.length)) throw new Error('invalid sidebar plugin preferences');
    return { hiddenMainViewGhostIds: normalizeHiddenMainViewGhostIds(hidden) };
  }, MAX_SETTINGS_BYTES);
}

export function loadSidebarSettingsSnapshot(): SidebarSettingsSnapshot {
  const stamp = getActiveDataOwnerPushStamp();
  const current = stamp.dataOwnerId
    ? readCurrentSettings()
    : { settings: DEFAULTS, pinnedOrderIsAuthoritative: false };
  return {
    ...stamp,
    pinnedOrderIsAuthoritative: current.pinnedOrderIsAuthoritative,
    pinnedOrder: Array.from(current.settings.pinnedOrder),
    hiddenProjectKeys: Array.from(current.settings.hiddenProjectKeys),
    hiddenMainViewGhostIds: Array.from(current.settings.hiddenMainViewGhostIds),
  };
}

export function inspectHostSidebarSettings() {
  if (sidebarStoreAccessResult() !== 'ready') return { status: 'unavailable' as const, revision: null };
  return currentStore().inspect();
}
export async function commitHostSidebarHidden(hidden: string[], options: OverrideSettingsCommitOptions) {
  requireSidebarStoreAccess();
  const ownerStamp = getActiveDataOwnerPushStamp();
  const state = await currentStore().commitAtomic({ set: { hiddenMainViewGhostIds: hidden } }, { ...options, assertCurrent: () => {
    options.assertCurrent?.(); requireSidebarStoreAccess({ rejectSnapshotChange: true });
  } });
  try { options.assertCurrent?.(); broadcastHiddenMainViewGhostIdsChanged(state.value.hiddenMainViewGhostIds, ownerStamp); } catch { }
  return state;
}

function requirePinnedOrder(raw: unknown): string[] {
  if (
    !Array.isArray(raw) ||
    raw.length > SIDEBAR_PINNED_ORDER_MAX_ENTRIES ||
    raw.some(
      (entry) =>
        typeof entry !== 'string' ||
        entry.length === 0 ||
        entry.length > SIDEBAR_PINNED_ORDER_ENTRY_MAX_LENGTH,
    ) ||
    new Set(raw).size !== raw.length
  ) {
    throwIpcError('INVALID_PARAMS', 'invalid sidebar pinned order');
  }
  return Array.from(raw as string[]);
}

function requirePinnedEntry(raw: unknown): string {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > SIDEBAR_PINNED_ORDER_ENTRY_MAX_LENGTH
  ) {
    throwIpcError('INVALID_PARAMS', 'invalid sidebar pinned entry');
  }
  return raw;
}

function requirePinnedMutation(raw: unknown): SidebarPinnedOrderMutation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throwIpcError('INVALID_PARAMS', 'invalid sidebar pinned mutation');
  }
  const mutation = raw as Record<string, unknown>;
  switch (mutation.kind) {
    case 'promote':
    case 'remove':
      return { kind: mutation.kind, entryId: requirePinnedEntry(mutation.entryId) };
    case 'migrate-legacy':
      return { kind: mutation.kind, order: requirePinnedOrder(mutation.order) };
    case 'reorder':
      return {
        kind: mutation.kind,
        baseOrder: requirePinnedOrder(mutation.baseOrder),
        order: requirePinnedOrder(mutation.order),
      };
    default:
      throwIpcError('INVALID_PARAMS', 'invalid sidebar pinned mutation');
  }
}

function rebasePinnedReorder(
  current: readonly string[],
  baseOrder: readonly string[],
  desiredOrder: readonly string[],
  localPlatform: string,
): string[] {
  const identityOf = (entry: string) => sidebarPinnedEntryComparisonKey(entry, localPlatform);
  const baseIdentities = new Set(baseOrder.map(identityOf));
  const currentRepresentatives = new Map<string, string>();
  for (const entry of current) {
    const identity = identityOf(entry);
    if (!currentRepresentatives.has(identity)) currentRepresentatives.set(identity, entry);
  }

  const result: string[] = [];
  const resultIdentities = new Set<string>();
  for (const entry of desiredOrder) {
    const identity = identityOf(entry);
    if (resultIdentities.has(identity)) continue;
    const durableRepresentative = currentRepresentatives.get(identity);
    if (baseIdentities.has(identity) && durableRepresentative == null) continue;
    result.push(durableRepresentative ?? entry);
    resultIdentities.add(identity);
  }

  const durableEntries = Array.from(currentRepresentatives.entries());
  for (let index = 0; index < durableEntries.length; index += 1) {
    const [identity, entry] = durableEntries[index];
    if (baseIdentities.has(identity) || resultIdentities.has(identity)) continue;
    result.splice(Math.min(index, result.length), 0, entry);
    resultIdentities.add(identity);
  }

  return normalizeSidebarPinnedOrder(result);
}

function applyPinnedMutation(
  current: readonly string[],
  mutation: SidebarPinnedOrderMutation,
  pinnedOrderIsAuthoritative: boolean,
  localPlatform: string,
): string[] {
  switch (mutation.kind) {
    case 'promote': {
      const identity = sidebarPinnedEntryComparisonKey(mutation.entryId, localPlatform);
      const firstMatches =
        sidebarPinnedEntryComparisonKey(current[0] ?? '', localPlatform) === identity;
      const remaining = current.filter(
        (entry) => sidebarPinnedEntryComparisonKey(entry, localPlatform) !== identity,
      );
      if (firstMatches && remaining.length === current.length - 1) return Array.from(current);
      return [firstMatches ? current[0]! : mutation.entryId, ...remaining];
    }
    case 'remove': {
      const identity = sidebarPinnedEntryComparisonKey(mutation.entryId, localPlatform);
      return current.filter(
        (entry) => sidebarPinnedEntryComparisonKey(entry, localPlatform) !== identity,
      );
    }
    case 'migrate-legacy':
      return pinnedOrderIsAuthoritative ? Array.from(current) : Array.from(mutation.order);
    case 'reorder':
      return rebasePinnedReorder(current, mutation.baseOrder, mutation.order, localPlatform);
  }
}

function requireProjectKey(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_PROJECT_KEY_LENGTH) {
    throwIpcError('INVALID_PARAMS', 'invalid sidebar project key');
  }
  const projectKey = normalizeProjectKey(raw);
  if (
    projectKey == null ||
    projectKey.length > MAX_PROJECT_KEY_LENGTH ||
    (!projectKey.startsWith('local:') &&
      !projectKey.startsWith('remote:') &&
      !projectKey.startsWith('device:'))
  ) {
    throwIpcError('INVALID_PARAMS', 'invalid sidebar project key');
  }
  return projectKey;
}

function requireGhostId(raw: unknown): string {
  if (!isSidebarGhostId(raw)) {
    throwIpcError('INVALID_PARAMS', 'invalid main-view plugin id');
  }
  return raw;
}

function requireWriteRequest(raw: unknown): Record<string, unknown> & DataOwnerPushStamp {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !isDataOwnerPushStamp(raw)) {
    throwIpcError('INVALID_PARAMS', 'invalid sidebar owner stamp');
  }
  return raw as Record<string, unknown> & DataOwnerPushStamp;
}

function assertRequestedOwner(request: DataOwnerPushStamp): void {
  const current = getActiveDataOwnerPushStamp();
  if (
    isAppSessionBoundaryPending() ||
    !current.dataOwnerId ||
    current.dataOwnerId !== request.dataOwnerId ||
    current.ownerGeneration !== request.ownerGeneration
  ) {
    throwIpcError('PRECONDITION_FAILED', 'active account changed during sidebar mutation');
  }
}

function enqueueWrite<T>(scopeKey: string, task: () => Promise<T>): Promise<T> {
  const previous = writeChains.get(scopeKey) ?? Promise.resolve();
  const run = () => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scopeKey) {
      throwIpcError('PRECONDITION_FAILED', 'active account changed during sidebar mutation');
    }
    return task();
  };
  const next = previous.then(run, run);
  const tracked: Promise<T> = next.finally(() => {
    if (writeChains.get(scopeKey) === tracked) writeChains.delete(scopeKey);
  });
  writeChains.set(scopeKey, tracked);
  return tracked;
}

function assertScopeCurrent(scopeKey: string): void {
  if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scopeKey) {
    throwIpcError('PRECONDITION_FAILED', 'active account changed during sidebar mutation');
  }
}

async function ownedPinnedEntries(order: readonly string[], owner: DataOwnerPushStamp): Promise<string[]> {
  const entries = hostOwnedPinnedOrderOnly(order);
  const sessionIds = entries.filter(entry => !entry.startsWith('project:'));
  const owned = sessionIds.length ? await listLocalPinnedSessionIds(sessionIds) : new Set<string>();
  const current = getActiveDataOwnerPushStamp();
  if (isAppSessionBoundaryPending() || !owner.dataOwnerId || owner.dataOwnerId !== current.dataOwnerId
      || owner.ownerGeneration !== current.ownerGeneration) {
    throwIpcError('PRECONDITION_FAILED', 'active account changed during sidebar snapshot');
  }
  return entries.filter(entry => entry.startsWith('project:') || owned.has(entry));
}

let pinnedBroadcastVersion = 0;

async function broadcastPinnedOrderChanged(
  order: readonly string[],
  ownerStamp: DataOwnerPushStamp,
): Promise<void> {
  platform.broadcast('sidebar-settings:pinned-order-changed', order, ownerStamp, 'app');
  if (!platform.pinnedOrderChangedRemote || !ownerStamp.dataOwnerId) return;
  const version = ++pinnedBroadcastVersion;
  try {
    const pinnedOrder = await ownedPinnedEntries(order, ownerStamp);
    if (version !== pinnedBroadcastVersion) return;
    platform.pinnedOrderChangedRemote({ authoritative: true, available: true, pinnedOrder, ownerStamp }, ownerStamp);
  } catch (error) {
    log.warn('synced pinned order broadcast failed', error);
  }
}

function broadcastHiddenProjectKeysChanged(
  projectKeys: readonly string[],
  ownerStamp: DataOwnerPushStamp,
  catalogChanged = true,
): void {
  pushedHiddenProjectKeys = { scopeKey: activeOwnerScopeKey(), projectKeys: Array.from(projectKeys) };
  if (catalogChanged) {
    emitProjectCatalogChanged();
    platform.projectVisibilityChanged?.(ownerStamp);
  }
  platform.broadcast(
    'sidebar-settings:hidden-project-keys-changed',
    projectKeys,
    ownerStamp,
    'trusted',
  );
}
function broadcastHiddenMainViewGhostIdsChanged(
  ghostIds: readonly string[],
  ownerStamp: DataOwnerPushStamp,
): void {
  platform.broadcast(
    'sidebar-settings:hidden-main-view-ghost-ids-changed',
    ghostIds,
    ownerStamp,
    'app',
  );
}

export function broadcastSidebarSettingsFromFile(): void {
  if (isAppSessionBoundaryPending() || sidebarStoreAccessResult() === 'blocked') return;
  const snapshot = loadSidebarSettingsSnapshot();
  if (currentStore().isUnreadable()) return;
  const owner = { dataOwnerId: snapshot.dataOwnerId, ownerGeneration: snapshot.ownerGeneration };
  void broadcastPinnedOrderChanged(snapshot.pinnedOrder, owner);
  const previous = pushedHiddenProjectKeys?.scopeKey === activeOwnerScopeKey() ? pushedHiddenProjectKeys.projectKeys : null;
  const hiddenChanged = !previous || !sameStringArray(previous, snapshot.hiddenProjectKeys);
  broadcastHiddenProjectKeysChanged(snapshot.hiddenProjectKeys, owner, hiddenChanged);
  broadcastHiddenMainViewGhostIdsChanged(snapshot.hiddenMainViewGhostIds, owner);
}

export async function savePinnedOrder(rawRequest: unknown): Promise<string[]> {
  const request = requireWriteRequest(rawRequest);
  const mutation = requirePinnedMutation(request.mutation);
  assertRequestedOwner(request);
  const scopeKey = activeOwnerScopeKey();
  const ownerStamp: DataOwnerPushStamp = {
    dataOwnerId: request.dataOwnerId,
    ownerGeneration: request.ownerGeneration,
  };
  requireSidebarStoreAccess();
  const store = currentStore();
  let changed = false;
  let nextSettings: SidebarSettingsShape;
  try {
    nextSettings = await enqueueWrite(scopeKey, () =>
      store.updateAtomic((current) => {
        requireSidebarStoreAccess({ rejectSnapshotChange: true });
        const nextOrder = applyPinnedMutation(
          current.value.pinnedOrder,
          mutation,
          hasAuthoritativePinnedOrder(current.customizedKeys),
          process.platform,
        );
        changed = !sameStringArray(current.value.pinnedOrder, nextOrder);
        return { pinnedOrder: nextOrder };
      }, SIDEBAR_WRITE_OPTIONS),
    );
    assertScopeCurrent(scopeKey);
  } catch (err) {
    if (isIpcError(err)) throw err;
    if (activeOwnerScopeKey() !== scopeKey || isAppSessionBoundaryPending()) {
      throwIpcError('PRECONDITION_FAILED', 'active account changed during sidebar mutation');
    }
    log.error('failed to persist sidebar pinned order', err);
    throwIpcError('INTERNAL', 'failed to persist sidebar settings');
  }
  if (changed) {
    await broadcastPinnedOrderChanged(nextSettings.pinnedOrder, ownerStamp);
    refreshInputDeviceTaskSlotsAfterPinnedOrderChange();
  }
  return Array.from(nextSettings.pinnedOrder);
}

export async function readSyncedPinnedOrderSnapshot(): Promise<SyncedPinnedOrderSnapshot> {
  const stamp = getActiveDataOwnerPushStamp();
  if (!stamp.dataOwnerId || isAppSessionBoundaryPending()) {
    return { authoritative: false, available: true, pinnedOrder: [] };
  }
  try {
    const snapshot = loadSidebarSettingsSnapshot();
    if (!snapshot.dataOwnerId) {
      return { authoritative: false, available: true, pinnedOrder: [] };
    }
    return {
      authoritative: snapshot.pinnedOrderIsAuthoritative,
      available: true,
      pinnedOrder: await ownedPinnedEntries(snapshot.pinnedOrder, stamp),
      ownerStamp: {
        dataOwnerId: snapshot.dataOwnerId,
        ownerGeneration: snapshot.ownerGeneration,
      },
    };
  } catch (error) {
    log.warn('synced pinned order read failed', error);
    return { authoritative: false, available: true, pinnedOrder: [] };
  }
}

export async function applyRemotePinnedOrder(
  rawRequest: unknown,
): Promise<SyncedPinnedOrderSnapshot> {
  const request = requireWriteRequest(rawRequest);
  const mutation = requirePinnedMutation(request.mutation);
  if (mutation.kind === 'migrate-legacy') {
    throwIpcError('INVALID_PARAMS', 'remote pinned order does not accept legacy migration');
  }
  if (mutation.kind === 'promote' || mutation.kind === 'remove') {
    if (!isHostOwnedPinnedEntry(mutation.entryId)) {
      throwIpcError('INVALID_PARAMS', 'remote pinned entry must belong to this host');
    }
  } else if (
    mutation.baseOrder.some((entry) => !isHostOwnedPinnedEntry(entry)) ||
    mutation.order.some((entry) => !isHostOwnedPinnedEntry(entry))
  ) {
    throwIpcError('INVALID_PARAMS', 'remote pinned order entries must belong to this host');
  }
  const nextOrder = await savePinnedOrder(request);
  return {
    authoritative: true,
    available: true,
    pinnedOrder: await ownedPinnedEntries(nextOrder, request),
    ownerStamp: {
      dataOwnerId: request.dataOwnerId,
      ownerGeneration: request.ownerGeneration,
    },
  };
}

export async function restoreLocalProjectVisibility(
  workingDir: string,
  ownerStamp: DataOwnerPushStamp,
  assertCurrent?: () => void,
): Promise<boolean> {
  return setLocalProjectHidden(workingDir, false, ownerStamp, assertCurrent);
}

export async function setLocalProjectHidden(
  workingDir: string,
  hidden: boolean,
  ownerStamp: DataOwnerPushStamp,
  assertCurrent?: () => void,
): Promise<boolean> {
  return setProjectHidden({ ...ownerStamp, projectKey: normalizeProjectKey(workingDir), hidden }, assertCurrent);
}

export async function setProjectHidden(rawRequest: unknown, guard?: (() => void) | { assertWritable: () => void },
  settlement?: { show: string[]; publish(hiddenKeys: readonly string[]): void }): Promise<boolean> {
  const assertWritable = typeof guard === 'object' ? guard.assertWritable : undefined;
  const assertCurrent = typeof guard === 'function' ? guard : assertWritable;
  const request = requireWriteRequest(rawRequest);
  const projectKey = requireProjectKey(request.projectKey);
  if (typeof request.hidden !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'invalid sidebar project hidden state');
  }
  const hidden = request.hidden;
  assertRequestedOwner(request);
  const scopeKey = activeOwnerScopeKey();
  const ownerStamp: DataOwnerPushStamp = {
    dataOwnerId: request.dataOwnerId,
    ownerGeneration: request.ownerGeneration,
  };
  assertWritable?.();
  requireSidebarStoreAccess();
  const store = currentStore();
  let changed = false;
  let nextSettings: SidebarSettingsShape;
  try {
    nextSettings = await enqueueWrite(scopeKey, () =>
      store.updateAtomic((current) => {
        assertCurrent?.();
        requireSidebarStoreAccess({ rejectSnapshotChange: true });
        const currentKeys = current.value.hiddenProjectKeys;
        if (settlement) {
          if (hidden || !assertWritable) throwIpcError('INVALID_PARAMS', 'Invalid project registration');
          const keys = new Set([projectKey, ...settlement.show].map(key => projectKeyComparisonKey(key, process.platform)));
          const visible = currentKeys.filter(key => !keys.has(projectKeyComparisonKey(key, process.platform)));
          changed = visible.length !== currentKeys.length;
          if (changed) store.writePatch({ hiddenProjectKeys: visible }, SIDEBAR_WRITE_OPTIONS);
          try {
            assertWritable();
            settlement.publish(visible);
          } catch (error) {
            if (changed) store.writePatch({ hiddenProjectKeys: currentKeys }, SIDEBAR_WRITE_OPTIONS);
            throw error;
          }
          return null;
        }
        const comparisonKey = projectKeyComparisonKey(projectKey, process.platform) ?? projectKey;
        const alreadyHidden = currentKeys.some(
          (entry) => projectKeyComparisonKey(entry, process.platform) === comparisonKey,
        );
        if (alreadyHidden === hidden) return { hiddenProjectKeys: currentKeys };
        if (hidden && currentKeys.length >= MAX_HIDDEN_PROJECT_ENTRIES) {
          throwIpcError('INVALID_PARAMS', 'too many hidden sidebar projects');
        }
        changed = true;
        return {
          hiddenProjectKeys: hidden
            ? [...currentKeys, projectKey]
            : currentKeys.filter(
                (entry) => projectKeyComparisonKey(entry, process.platform) !== comparisonKey,
              ),
        };
      }, { ...SIDEBAR_WRITE_OPTIONS, assertWritable }),
    );
    if (settlement && changed) nextSettings = store.readState().value;
    assertScopeCurrent(scopeKey);
  } catch (err) {
    if (isIpcError(err)) throw err;
    if (activeOwnerScopeKey() !== scopeKey || isAppSessionBoundaryPending()) {
      throwIpcError('PRECONDITION_FAILED', 'active account changed during sidebar mutation');
    }
    log.error('failed to persist hidden sidebar projects', err);
    throwIpcError('INTERNAL', 'failed to persist sidebar settings');
  }
  if (changed) {
    try { assertCurrent?.(); } catch { return changed; }
    broadcastHiddenProjectKeysChanged(nextSettings.hiddenProjectKeys, ownerStamp);
  }
  return changed;
}

export async function setMainViewHidden(
  rawRequest: unknown,
  assertCurrent?: () => void,
): Promise<string[]> {
  assertCurrent?.();
  const request = requireWriteRequest(rawRequest);
  const ghostId = requireGhostId(request.ghostId);
  if (typeof request.hidden !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'invalid main-view hidden state');
  }
  const hidden = request.hidden;
  assertRequestedOwner(request);
  const scopeKey = activeOwnerScopeKey();
  const ownerStamp: DataOwnerPushStamp = {
    dataOwnerId: request.dataOwnerId,
    ownerGeneration: request.ownerGeneration,
  };
  requireSidebarStoreAccess();
  const store = currentStore();
  let changed = false;
  let nextSettings: SidebarSettingsShape;
  try {
    nextSettings = await enqueueWrite(scopeKey, () =>
      store.updateAtomic((current) => {
        assertCurrent?.();
        requireSidebarStoreAccess({ rejectSnapshotChange: true });
        const currentIds = current.value.hiddenMainViewGhostIds;
        const alreadyHidden = currentIds.includes(ghostId);
        if (alreadyHidden === hidden) return { hiddenMainViewGhostIds: currentIds };
        if (hidden && currentIds.length >= SIDEBAR_HIDDEN_MAIN_VIEW_MAX_ENTRIES) {
          throwIpcError('INVALID_PARAMS', 'too many hidden main-view plugins');
        }
        changed = true;
        return {
          hiddenMainViewGhostIds: hidden
            ? [...currentIds, ghostId]
            : currentIds.filter((entry) => entry !== ghostId),
        };
      }, SIDEBAR_WRITE_OPTIONS),
    );
    assertScopeCurrent(scopeKey);
  } catch (err) {
    if (isIpcError(err)) throw err;
    if (activeOwnerScopeKey() !== scopeKey || isAppSessionBoundaryPending()) {
      throwIpcError('PRECONDITION_FAILED', 'active account changed during sidebar mutation');
    }
    log.error('failed to persist hidden main-view plugins', err);
    throwIpcError('INTERNAL', 'failed to persist sidebar settings');
  }
  if (changed) {
    broadcastHiddenMainViewGhostIdsChanged(nextSettings.hiddenMainViewGhostIds, ownerStamp);
  }
  return Array.from(nextSettings.hiddenMainViewGhostIds);
}

export async function setLocalMainViewHidden(
  ghostId: string,
  hidden: boolean,
  assertCurrent: () => void,
): Promise<void> {
  const { dataOwnerId, ownerGeneration } = loadSidebarSettingsSnapshot();
  await setMainViewHidden({ dataOwnerId, ownerGeneration, ghostId, hidden }, assertCurrent);
}

type SidebarPathState = 'missing' | 'regular-file' | 'blocked';

function sidebarPathState(file: string): SidebarPathState {
  try {
    return fs.lstatSync(file).isFile() ? 'regular-file' : 'blocked';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return 'blocked';
  }

  try {
    fs.lstatSync(`${file}.bak`);
    return 'blocked';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'blocked';
  }
}

function scopedSidebarPathState(file: string): SidebarPathState {
  return sidebarPathState(file);
}

interface LegacyRendererOwnerMarker {
  version: 1;
  ownerKey: string;
  pinnedLegacyConsumed: boolean;
}

type LegacyRendererOwnerMarkerState =
  { kind: 'missing' | 'blocked' } | { kind: 'valid'; marker: LegacyRendererOwnerMarker };

interface MarkerStatStamp {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface LegacyRendererOwnerMarkerCacheEntry {
  stamp: MarkerStatStamp;
  state: { kind: 'valid'; marker: LegacyRendererOwnerMarker };
}

const RACY_MARKER_MTIME_GUARD_MS = 50;
const MAX_RENDERER_OWNER_MARKER_CACHE_ENTRIES = 16;
const legacyRendererOwnerMarkerCache = new Map<string, LegacyRendererOwnerMarkerCacheEntry>();

function sameMarkerStatStamp(stamp: MarkerStatStamp, stat: fs.BigIntStats): boolean {
  return (
    stamp.dev === stat.dev &&
    stamp.ino === stat.ino &&
    stamp.size === stat.size &&
    stamp.mtimeNs === stat.mtimeNs &&
    stamp.ctimeNs === stat.ctimeNs
  );
}

function isMarkerStatPastRacyWindow(stat: fs.BigIntStats, nowMs: number): boolean {
  const mtimeMs = Number(stat.mtimeNs / 1_000_000n);
  const ctimeMs = Number(stat.ctimeNs / 1_000_000n);
  return nowMs - Math.max(mtimeMs, ctimeMs) > RACY_MARKER_MTIME_GUARD_MS;
}

function setBoundedMarkerCache(
  markerPath: string,
  entry: LegacyRendererOwnerMarkerCacheEntry,
): void {
  if (
    !legacyRendererOwnerMarkerCache.has(markerPath) &&
    legacyRendererOwnerMarkerCache.size >= MAX_RENDERER_OWNER_MARKER_CACHE_ENTRIES
  ) {
    const oldest = legacyRendererOwnerMarkerCache.keys().next().value;
    if (oldest !== undefined) legacyRendererOwnerMarkerCache.delete(oldest);
  }
  legacyRendererOwnerMarkerCache.set(markerPath, entry);
}

function boundedMarkerPathStat(
  file: string,
): { state: 'regular-file'; stat: fs.BigIntStats } | { state: 'missing' | 'blocked' } {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    return stat.isFile() && stat.size <= BigInt(MAX_LEGACY_RENDERER_OWNER_MARKER_BYTES)
      ? { state: 'regular-file', stat }
      : { state: 'blocked' };
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
      ? { state: 'missing' }
      : { state: 'blocked' };
  }
}

type LegacyRendererOwnerMarkerRead = LegacyRendererOwnerMarkerState & {
  recoveredBackup?: boolean;
};

function readLegacyRendererOwnerMarker(
  markerPath: string,
  recoverBackup: boolean,
): LegacyRendererOwnerMarkerRead {
  try {
    const primary = boundedMarkerPathStat(markerPath);
    if (primary.state === 'blocked') {
      legacyRendererOwnerMarkerCache.delete(markerPath);
      return { kind: 'blocked' };
    }
    const statTimeMs = Date.now();
    const pastRacyWindow =
      primary.state === 'regular-file' && isMarkerStatPastRacyWindow(primary.stat, statTimeMs);
    let readPath = markerPath;
    if (primary.state === 'regular-file') {
      const cached = legacyRendererOwnerMarkerCache.get(markerPath);
      if (cached && sameMarkerStatStamp(cached.stamp, primary.stat) && pastRacyWindow) {
        return cached.state;
      }
    } else {
      legacyRendererOwnerMarkerCache.delete(markerPath);
      readPath = `${markerPath}.bak`;
      const backup = boundedMarkerPathStat(readPath);
      if (backup.state === 'blocked') return { kind: 'blocked' };
      if (backup.state === 'missing') return { kind: 'missing' };
    }

    let raw: string | null;
    let usedFallbackRecovery = false;
    if (primary.state === 'missing' && recoverBackup) {
      usedFallbackRecovery = true;
      raw = readAtomicFileSync(markerPath);
    } else {
      try {
        raw = fs.readFileSync(readPath, 'utf-8');
      } catch (err) {
        if (
          primary.state === 'regular-file' &&
          recoverBackup &&
          (err as NodeJS.ErrnoException).code === 'ENOENT'
        ) {
          usedFallbackRecovery = true;
          raw = readAtomicFileSync(markerPath);
        } else {
          throw err;
        }
      }
    }
    if (raw === null) return { kind: 'missing', recoveredBackup: usedFallbackRecovery };
    if (Buffer.byteLength(raw, 'utf-8') > MAX_LEGACY_RENDERER_OWNER_MARKER_BYTES) {
      legacyRendererOwnerMarkerCache.delete(markerPath);
      return { kind: 'blocked', recoveredBackup: usedFallbackRecovery };
    }
    const parsed: unknown = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      (parsed as { version?: unknown }).version !== 1 ||
      typeof (parsed as { ownerKey?: unknown }).ownerKey !== 'string' ||
      typeof (parsed as { pinnedLegacyConsumed?: unknown }).pinnedLegacyConsumed !== 'boolean'
    ) {
      legacyRendererOwnerMarkerCache.delete(markerPath);
      return { kind: 'blocked', recoveredBackup: usedFallbackRecovery };
    }
    const validState: { kind: 'valid'; marker: LegacyRendererOwnerMarker } = {
      kind: 'valid',
      marker: parsed as LegacyRendererOwnerMarker,
    };
    if (primary.state === 'regular-file' && !usedFallbackRecovery && pastRacyWindow) {
      setBoundedMarkerCache(markerPath, {
        stamp: {
          dev: primary.stat.dev,
          ino: primary.stat.ino,
          size: primary.stat.size,
          mtimeNs: primary.stat.mtimeNs,
          ctimeNs: primary.stat.ctimeNs,
        },
        state: validState,
      });
    } else {
      legacyRendererOwnerMarkerCache.delete(markerPath);
    }
    return usedFallbackRecovery ? { ...validState, recoveredBackup: true } : validState;
  } catch (err) {
    legacyRendererOwnerMarkerCache.delete(markerPath);
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'blocked' };
  }
}

function currentPinnedOrderIsAuthoritative(): boolean {
  try {
    return readCurrentSettings().pinnedOrderIsAuthoritative;
  } catch {
    return false;
  }
}

export function claimLegacyRendererSidebarOwner(): SidebarLegacyRendererOwnerClaim {
  const stamp = getActiveDataOwnerPushStamp();
  if (!stamp.dataOwnerId || isAppSessionBoundaryPending()) {
    return { ...stamp, claimed: false, canInitialize: false, pinnedLegacyConsumed: false };
  }

  const ownerKey = dataOwnerStorageKey(stamp.dataOwnerId);
  const legacyRoot = platform.legacyRoot();
  if (!legacyRoot)
    return { ...stamp, claimed: false, canInitialize: false, pinnedLegacyConsumed: false };
  const markerPath = path.join(legacyRoot, LEGACY_RENDERER_OWNER_MARKER_FILE);
  const exclusiveAtStart = platform.hasExclusiveSharedLegacyUserDataAccess();
  let state = readLegacyRendererOwnerMarker(markerPath, exclusiveAtStart);
  let performedPostCheckIo = state.recoveredBackup === true;
  if (state.kind === 'missing' && exclusiveAtStart) {
    performedPostCheckIo = true;
    const temporaryPath = `${markerPath}.init-${process.pid}-${randomUUID()}`;
    try {
      fs.mkdirSync(path.dirname(markerPath), { recursive: true });
      const marker: LegacyRendererOwnerMarker = {
        version: 1,
        ownerKey,
        pinnedLegacyConsumed: currentPinnedOrderIsAuthoritative(),
      };
      fs.writeFileSync(temporaryPath, JSON.stringify(marker), {
        encoding: 'utf-8',
        flag: 'wx',
        mode: 0o600,
      });
      fs.linkSync(temporaryPath, markerPath);
      legacyRendererOwnerMarkerCache.delete(markerPath);
      log.info('legacy Renderer sidebar owner claimed', { ownerKey });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        log.warn('failed to claim legacy Renderer sidebar owner', {
          ownerKey,
          errorCode: sidebarSettingsErrorCode(err),
        });
      }
    } finally {
      try {
        fs.unlinkSync(temporaryPath);
      } catch {
      }
    }
    state = readLegacyRendererOwnerMarker(markerPath, true);
  }

  if (state.kind !== 'valid' || state.marker.ownerKey !== ownerKey) {
    return { ...stamp, claimed: false, canInitialize: false, pinnedLegacyConsumed: false };
  }

  if (exclusiveAtStart && !state.marker.pinnedLegacyConsumed) {
    performedPostCheckIo = true;
    if (currentPinnedOrderIsAuthoritative()) {
      try {
        atomicWriteFileSync(
          markerPath,
          JSON.stringify({ ...state.marker, pinnedLegacyConsumed: true }),
        );
        legacyRendererOwnerMarkerCache.delete(markerPath);
        state = readLegacyRendererOwnerMarker(markerPath, true);
      } catch (err) {
        log.warn('failed to record consumed legacy Renderer pins', {
          ownerKey,
          errorCode: sidebarSettingsErrorCode(err),
        });
      }
    }
  }

  const marker = state.kind === 'valid' && state.marker.ownerKey === ownerKey ? state.marker : null;
  return {
    ...stamp,
    claimed: marker !== null,
    canInitialize:
      marker !== null &&
      exclusiveAtStart &&
      (!performedPostCheckIo || platform.hasExclusiveSharedLegacyUserDataAccess()),
    pinnedLegacyConsumed: marker?.pinnedLegacyConsumed === true,
  };
}

type LegacySidebarClaimResult = 'blocked' | 'ready' | 'snapshot-changed';

function initializeScopedSidebarSettings(
  scopedPath: string,
  ownerKey: string,
  legacyPath?: string,
): LegacySidebarClaimResult {
  const initialContents = legacyPath ? readReadableSidebarSettingsFile(legacyPath) : '{}';
  if (initialContents === null) {
    log.warn('failed to initialize sidebar settings owner namespace', {
      ownerKey,
      errorCode: 'INVALID_SETTINGS',
    });
    return 'blocked';
  }

  const temporaryPath = `${scopedPath}.init-${process.pid}-${randomUUID()}`;
  try {
    fs.mkdirSync(path.dirname(scopedPath), { recursive: true });
    fs.writeFileSync(temporaryPath, initialContents, {
      encoding: 'utf-8',
      flag: 'wx',
      mode: 0o600,
    });
    fs.linkSync(temporaryPath, scopedPath);
    log.info(
      legacyPath
        ? 'legacy sidebar settings copied into owner namespace'
        : 'sidebar settings owner namespace initialized',
      { ownerKey },
    );
    return 'snapshot-changed';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return readReadableSidebarSettingsFile(scopedPath) !== null ? 'snapshot-changed' : 'blocked';
    }
    log.warn('failed to initialize sidebar settings owner namespace', {
      ownerKey,
      errorCode: sidebarSettingsErrorCode(err),
    });
    return 'blocked';
  } finally {
    try {
      fs.unlinkSync(temporaryPath);
    } catch {
    }
  }
}

function readReadableSidebarSettingsFile(file: string): string | null {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_SETTINGS_BYTES) return null;
    const raw = fs.readFileSync(file, 'utf-8');
    if (Buffer.byteLength(raw, 'utf-8') > MAX_SETTINGS_BYTES) return null;
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? raw : null;
  } catch {
    return null;
  }
}

function claimLegacySidebarSettingsResult(): LegacySidebarClaimResult {
  const session = getActiveAppSession();
  if (session.mode !== 'cloud' || !session.dataOwnerId) return 'blocked';

  const root = platform.legacyRoot();
  const ownerKey = dataOwnerStorageKey(session.dataOwnerId);
  const scopedPath = ownerScopedUserDataPath(SETTINGS_FILE_NAME);
  if (root === null) return initializeScopedSidebarSettings(scopedPath, ownerKey);
  const legacyPath = path.join(root, SETTINGS_FILE_NAME);

  if (platform.isLegacyOwnerNamespaceClaimedByOtherOwner(session.dataOwnerId)) return 'ready';
  if (
    !platform.isLegacyOwnerNamespaceClaimOwnedBy(session.dataOwnerId) ||
    !platform.hasExclusiveSharedLegacyUserDataAccess()
  ) {
    return 'blocked';
  }

  const legacyPathState = sidebarPathState(legacyPath);
  if (legacyPathState === 'missing') {
    return initializeScopedSidebarSettings(scopedPath, ownerKey);
  }
  if (legacyPathState === 'blocked') return 'blocked';
  return initializeScopedSidebarSettings(scopedPath, ownerKey, legacyPath);
}

function refreshInputDeviceTaskSlotsAfterPinnedOrderChange(): void {
  void platform.refreshInputDeviceTaskSlots().catch((error: unknown) => {
    log.warn('Input device task slot refresh failed after pinned-order change', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

export const __testing = {
  normalizeSettings,
  MAX_SETTINGS_BYTES,
  LEGACY_RENDERER_OWNER_MARKER_FILE,
  MAX_LEGACY_RENDERER_OWNER_MARKER_BYTES,
  SIDEBAR_HIDDEN_MAIN_VIEW_MAX_ENTRIES,
  pendingWriteChainCount: () => writeChains.size,
};
