import { collapseWorktreeDirForGrouping, rememberByPath } from './worktreePaths.js';

export type SyncedProjectOrderMode = 'activity' | 'custom';

export interface SyncedProjectOrderOwnerStamp {
  dataOwnerId: string | null;
  ownerGeneration: number;
}

export interface SyncedProjectOrderSnapshot {
  authoritative: boolean;
  available: boolean;
  manualProjectOrder: string[];
  projectOrder: SyncedProjectOrderMode;
  ownerStamp?: SyncedProjectOrderOwnerStamp;
}

export const UNAVAILABLE_PROJECT_ORDER_SNAPSHOT: SyncedProjectOrderSnapshot = {
  authoritative: false,
  available: false,
  manualProjectOrder: [],
  projectOrder: 'activity',
};

export const SIDEBAR_GET_PROJECT_ORDER_CHANNEL = 'sidebar-settings:get-project-order';
export const SIDEBAR_APPLY_PROJECT_ORDER_CHANNEL = 'sidebar-settings:apply-project-order';
export const SIDEBAR_PROJECT_ORDER_CHANGED_CHANNEL = 'sidebar-settings:project-order-changed';

const LOCAL_PREFIX = 'local:';
const DEVICE_PREFIX = 'device:';

export function parseSyncedProjectOrderMode(value: unknown): SyncedProjectOrderMode {
  return value === 'custom' ? 'custom' : 'activity';
}

export function normalizeSyncedProjectOrderList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const next: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const key = entry.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    next.push(key);
    if (next.length >= 10_000) break;
  }
  return next;
}

export function parseSyncedProjectOrderOwnerStamp(
  value: unknown,
): SyncedProjectOrderOwnerStamp | undefined {
  const record = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
  if (!record) return undefined;
  const dataOwnerId = record.dataOwnerId;
  const ownerGeneration = record.ownerGeneration;
  if (!(dataOwnerId === null || typeof dataOwnerId === 'string')) return undefined;
  if (
    typeof ownerGeneration !== 'number'
    || !Number.isInteger(ownerGeneration)
    || ownerGeneration < 0
  ) {
    return undefined;
  }
  return { dataOwnerId, ownerGeneration };
}

export function parseSyncedProjectOrderSnapshot(value: unknown): SyncedProjectOrderSnapshot {
  const record = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const ownerStamp = parseSyncedProjectOrderOwnerStamp(record.ownerStamp)
    ?? parseSyncedProjectOrderOwnerStamp(record);
  return {
    authoritative: record.authoritative === true,
    available: record.available !== false,
    manualProjectOrder: hostLocalProjectKeysOnly(record.manualProjectOrder),
    projectOrder: parseSyncedProjectOrderMode(record.projectOrder),
    ...(ownerStamp ? { ownerStamp } : {}),
  };
}

export function resolveDisplayedProjectOrder(
  scope: ProjectOrderWriteScope,
  hostSnapshot: SyncedProjectOrderSnapshot | undefined,
  viewer: { projectOrder: SyncedProjectOrderMode; manualProjectOrder: readonly string[] },
  hostManualProjectOrder: readonly string[],
): { projectOrder: SyncedProjectOrderMode; manualProjectOrder: readonly string[] } {
  if (projectOrderWriteLedger(scope, hostSnapshot) === 'viewer') {
    return {
      projectOrder: viewer.projectOrder,
      manualProjectOrder: [...viewer.manualProjectOrder],
    };
  }
  if (hostSnapshot?.authoritative && hostSnapshot.projectOrder === 'custom') {
    return {
      projectOrder: 'custom',
      manualProjectOrder: [...hostManualProjectOrder],
    };
  }
  return { projectOrder: 'activity', manualProjectOrder: [] };
}

export function createProjectOrderFetchFence() {
  let seq = 0;
  const invalidatedAt = new Map<string, number>();
  return {
    begin(_key: string): number {
      seq += 1;
      return seq;
    },
    noteLiveUpdate(key: string): void {
      invalidatedAt.set(key, seq);
    },
    shouldApplyFetch(key: string, token: number): boolean {
      return (invalidatedAt.get(key) ?? 0) < token;
    },
  };
}

export function localHostSeedOwnerKey(stamp: SyncedProjectOrderOwnerStamp): string {
  return `${stamp.dataOwnerId ?? ''}:${stamp.ownerGeneration}`;
}

export function shouldSeedLocalHostProjectOrder(
  snapshot: SyncedProjectOrderSnapshot,
  seed: { custom: boolean; keys: readonly string[] } | undefined,
  seededOwners: ReadonlySet<string>,
): boolean {
  if (!snapshot.ownerStamp || snapshot.authoritative || !seed?.custom) return false;
  if (hostLocalProjectKeysOnly(seed.keys).length === 0) return false;
  return !seededOwners.has(localHostSeedOwnerKey(snapshot.ownerStamp));
}

export function reconcileManualProjectOrder(
  prev: readonly string[],
  activeKeys: readonly string[],
): string[] {
  const active: string[] = [];
  const activeByFold = new Map<string, string>();
  for (const value of activeKeys) {
    const key = value.trim();
    if (!key) continue;
    const folded = foldProjectOrderKey(key);
    if (activeByFold.has(folded)) continue;
    activeByFold.set(folded, key);
    active.push(key);
  }
  const seen = new Set<string>();
  const next: string[] = [];
  for (const value of prev) {
    const key = value.trim();
    if (!key) continue;
    const match = activeByFold.get(foldProjectOrderKey(key));
    if (!match || seen.has(match)) continue;
    seen.add(match);
    next.push(match);
  }
  for (const key of active) {
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(key);
  }
  return next;
}

export function isHostProjectOrderReachable(
  snapshot: SyncedProjectOrderSnapshot | undefined,
): boolean {
  return snapshot?.available !== false;
}

export function shouldAcceptHostProjectOrderPush(input: {
  controllerDataOwnerId: string | null;
  incoming: SyncedProjectOrderOwnerStamp | undefined;
  incomingPresent: boolean;
  previous: SyncedProjectOrderOwnerStamp | undefined;
  seenStampFromDevice: boolean;
}): boolean {
  if (input.controllerDataOwnerId === null) return false;
  if (!input.incomingPresent) return !input.seenStampFromDevice;
  if (!input.incoming) return false;
  if (input.incoming.dataOwnerId !== input.controllerDataOwnerId) return false;
  if (
    input.previous
    && input.previous.dataOwnerId === input.incoming.dataOwnerId
    && input.incoming.ownerGeneration < input.previous.ownerGeneration
  ) {
    return false;
  }
  return true;
}

const HOST_PROJECT_ORDER_MISSING_CHANNEL_CODES = new Set([
  'CHANNEL_NOT_ALLOWED',
  'REMOTE_DISABLED',
  'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
  'DEVICE_LINK_REMOTE_DISABLED',
]);

function ipcCodeFromUnknown(error: unknown): string | undefined {
  if (typeof error === 'string') {
    return error.match(/\[([A-Z0-9_]+)\]/)?.[1];
  }
  if (!error || typeof error !== 'object') return undefined;
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string') return code;
  const message = 'message' in error ? (error as { message?: unknown }).message : undefined;
  if (typeof message === 'string') return message.match(/\[([A-Z0-9_]+)\]/)?.[1];
  return undefined;
}

export function isHostProjectOrderChannelMissing(error: unknown): boolean {
  const code = ipcCodeFromUnknown(error);
  return code !== undefined && HOST_PROJECT_ORDER_MISSING_CHANNEL_CODES.has(code);
}

export function projectOrderWriteLedger(
  scope: ProjectOrderWriteScope,
  snapshot: SyncedProjectOrderSnapshot | undefined,
): ProjectOrderLedger {
  if (scope.kind === 'viewer' || !isHostProjectOrderReachable(snapshot)) return 'viewer';
  return 'host';
}

export function isHostLocalProjectKey(key: string): boolean {
  return key.startsWith(LOCAL_PREFIX);
}

function isWindowsStyleProjectPath(value: string): boolean {
  return /^[a-z]:[\\/]/i.test(value) || value.startsWith('\\\\') || value.startsWith('//');
}

function stripTrailingProjectSlashes(path: string): string {
  let end = path.length;
  while (end > 1 && path[end - 1] === '/') {
    if (/^[A-Za-z]:\/$/.test(path.slice(0, end))) break;
    end -= 1;
  }
  return path.slice(0, end);
}

export const normalizeProjectOrderPath = rememberByPath((path: string): string => {
  const trimmed = path.trim();
  const windows = isWindowsStyleProjectPath(trimmed);
  const slashNormalized = windows ? trimmed.replaceAll('\\', '/') : trimmed;
  const collapsed = collapseWorktreeDirForGrouping(stripTrailingProjectSlashes(slashNormalized));
  return windows || isWindowsStyleProjectPath(collapsed) ? collapsed.toLowerCase() : collapsed;
});

export function foldProjectOrderKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.startsWith(LOCAL_PREFIX)) {
    return `${LOCAL_PREFIX}${normalizeProjectOrderPath(trimmed.slice(LOCAL_PREFIX.length))}`;
  }
  if (trimmed.startsWith(DEVICE_PREFIX)) {
    const rest = trimmed.slice(DEVICE_PREFIX.length);
    const sep = rest.indexOf(':');
    if (sep < 0) return trimmed;
    return `${DEVICE_PREFIX}${rest.slice(0, sep + 1)}${normalizeProjectOrderPath(rest.slice(sep + 1))}`;
  }
  return trimmed;
}

export function hostLocalProjectKeysOnly(keys: unknown): string[] {
  return normalizeSyncedProjectOrderList(keys).filter(isHostLocalProjectKey);
}

export function isNonHostLocalProjectKey(key: string): boolean {
  const trimmed = key.trim();
  return trimmed.length > 0 && !trimmed.startsWith(LOCAL_PREFIX) && !trimmed.startsWith(DEVICE_PREFIX);
}

export function isHostRepresentableProject(input: {
  projectKey: string;
  remoteHostId?: string | null;
  hasRemoteHostSession?: boolean;
}): boolean {
  if (input.remoteHostId || input.hasRemoteHostSession) return false;
  return !isNonHostLocalProjectKey(input.projectKey);
}

export function hasNonHostLocalProjectKeys(keys: readonly string[]): boolean {
  return keys.some(isNonHostLocalProjectKey);
}

export type ProjectOrderWriteScope =
  | { kind: 'viewer' }
  | { kind: 'host'; deviceId: string | null };

export function resolveProjectOrderWriteScope(
  selection: 'all' | readonly string[] | null | undefined,
  localSentinel: string,
): ProjectOrderWriteScope {
  if (selection == null || selection === 'all' || selection.length !== 1) {
    return { kind: 'viewer' };
  }
  const only = selection[0];
  return { kind: 'host', deviceId: only === localSentinel ? null : only };
}

export function resolveEffectiveProjectOrderScope(
  selection: 'all' | readonly string[] | null | undefined,
  localSentinel: string,
  remoteDeviceIds: readonly string[],
  hasUnrepresentableLocalKeys = false,
): ProjectOrderWriteScope {
  if (
    (selection == null || selection === 'all')
    && remoteDeviceIds.length === 0
    && !hasUnrepresentableLocalKeys
  ) {
    return { kind: 'host', deviceId: null };
  }
  return resolveProjectOrderWriteScope(selection, localSentinel);
}

export function resolveMobileProjectOrderScope(
  selectedDeviceId: string | null | undefined,
  browsableDeviceIds: readonly string[],
  reachableDeviceIds?: readonly string[],
): ProjectOrderWriteScope {
  if (selectedDeviceId) {
    return { kind: 'host', deviceId: selectedDeviceId };
  }
  if (browsableDeviceIds.length === 1) {
    const soleDeviceId = browsableDeviceIds[0]!;
    if (reachableDeviceIds === undefined || reachableDeviceIds.includes(soleDeviceId)) {
      return { kind: 'host', deviceId: soleDeviceId };
    }
  }
  return { kind: 'viewer' };
}

export function resolveDeviceSectionProjectOrder(
  deviceId: string | null,
  hostSnapshot: SyncedProjectOrderSnapshot | undefined,
  viewer: { projectOrder: SyncedProjectOrderMode; manualProjectOrder: readonly string[] },
  hostManualProjectOrder: readonly string[],
  scopeKind: ProjectOrderWriteScope['kind'] = 'viewer',
  isHostReachable = true,
): { projectOrder: SyncedProjectOrderMode; manualProjectOrder: readonly string[] } {
  if (scopeKind === 'viewer' && (!isHostReachable || !hostSnapshot?.authoritative)) {
    return {
      projectOrder: viewer.projectOrder,
      manualProjectOrder: [...viewer.manualProjectOrder],
    };
  }
  return resolveDisplayedProjectOrder(
    { kind: 'host', deviceId },
    hostSnapshot,
    viewer,
    hostManualProjectOrder,
  );
}

export function resolveDeviceSectionWriteScope(
  baseScope: ProjectOrderWriteScope,
  sectionDeviceId: string | null | undefined,
  hostSnapshot: SyncedProjectOrderSnapshot | undefined,
  isHostReachable = true,
): ProjectOrderWriteScope {
  if (sectionDeviceId === undefined) return baseScope;
  if (baseScope.kind === 'host') {
    return baseScope.deviceId === sectionDeviceId ? baseScope : { kind: 'viewer' };
  }
  if (isHostReachable && hostSnapshot?.authoritative) {
    return { kind: 'host', deviceId: sectionDeviceId };
  }
  return baseScope;
}

export type ProjectOrderLedger = 'viewer' | 'host';

export function projectOrderLedgerForScope(scope: ProjectOrderWriteScope): ProjectOrderLedger {
  return scope.kind === 'viewer' ? 'viewer' : 'host';
}

export function shouldPersistViewerSortAfterHostActivity(viewerIsManual: boolean): boolean {
  return !viewerIsManual;
}

export function deviceProjectKeyPrefix(deviceId: string): string {
  return `${DEVICE_PREFIX}${encodeURIComponent(deviceId)}:`;
}

export function remapHostProjectKeyToController(deviceId: string, hostKey: string): string | null {
  const trimmed = hostKey.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith(LOCAL_PREFIX)) {
    return `${deviceProjectKeyPrefix(deviceId)}${normalizeProjectOrderPath(trimmed.slice(LOCAL_PREFIX.length))}`;
  }
  const prefix = deviceProjectKeyPrefix(deviceId);
  if (trimmed.startsWith(prefix)) {
    return `${prefix}${normalizeProjectOrderPath(trimmed.slice(prefix.length))}`;
  }
  return null;
}

export function remapControllerProjectKeyToHost(
  deviceId: string,
  controllerKey: string,
  knownHostKeys: readonly string[] = [],
): string | null {
  const trimmed = controllerKey.trim();
  if (!trimmed) return null;
  const prefix = deviceProjectKeyPrefix(deviceId);
  let hostKey: string | null = null;
  if (trimmed.startsWith(prefix)) hostKey = `${LOCAL_PREFIX}${trimmed.slice(prefix.length)}`;
  else if (trimmed.startsWith(LOCAL_PREFIX)) hostKey = trimmed;
  if (!hostKey) return null;
  const folded = foldProjectOrderKey(hostKey);
  const restored = knownHostKeys.find((key) => foldProjectOrderKey(key) === folded);
  return restored ?? folded;
}

export function remapHostOrderToController(deviceId: string, keys: readonly string[]): string[] {
  const next: string[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    const mapped = remapHostProjectKeyToController(deviceId, key);
    if (!mapped || seen.has(mapped)) continue;
    seen.add(mapped);
    next.push(mapped);
  }
  return next;
}

export function remapControllerOrderToHost(
  deviceId: string,
  keys: readonly string[],
  knownHostKeys: readonly string[] = [],
): string[] {
  const next: string[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    const mapped = remapControllerProjectKeyToHost(deviceId, key, knownHostKeys);
    if (!mapped || seen.has(mapped)) continue;
    seen.add(mapped);
    next.push(mapped);
  }
  return next;
}
