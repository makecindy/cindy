import { isProviderAccessDeniedError } from '@cindy/device-link';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import {
  CONTROLLED_MODEL_CATALOG_CHANNEL,
  modelCatalogKey,
  parseModelCatalogKey,
} from '../../shared/controlledModelCatalog';

export const ROUTED_CATALOG_NEGATIVE_TTL_MS = 5 * 60_000;
export const ROUTED_CATALOG_UNAVAILABLE_MAX_TTL_MS = 15 * 60_000;
export const MODEL_CATALOG_SOURCE_UNAVAILABLE =
  '[PRECONDITION_FAILED] Model source is unavailable on the task computer';

const UNAVAILABLE_STRIKE_SPACING_MS = 30_000;
const MAX_TRACKED_ENTRIES = 512;
export const PROVIDER_CATALOG_RESOURCE = 'maker:provider:list';

const ABSENCE_PRECONDITION_MESSAGES = new Set([
  'Model source is unavailable on the task computer',
  'Model source is no longer available',
]);

const ACCESS_PRECONDITION_MESSAGES = new Set([
  'Model source refused access on the task computer',
  'Same-account remote control required',
  'Model catalog account changed',
]);

const CONSECUTIVE_UNAVAILABLE_PRECONDITION_MESSAGE = 'Model source is currently unavailable';

export interface RoutedCatalogReadTicket {
  readonly owner: DataOwnerGeneration;
  readonly routeKey: string;
  readonly resource: string;
  readonly seq: number;
  readonly startedAt: number;
}

type NegativeRefusalKind = 'absence' | 'access' | 'unavailable';

export interface RoutedCatalogRefusal {
  readonly untilWall: number;
  readonly untilMono: number;
  readonly kind: NegativeRefusalKind;
  readonly message: string;
}

interface ResourceState {
  minEpoch: number;
  refusedSeq: number;
  failedAt: number;
  refusal?: RoutedCatalogRefusal;
  strikes: number;
  firstStrikeSeq: number;
  strikeStartedAt?: number;
}

interface RouteEntry {
  minEpoch: number;
  minAbsenceEpoch: number;
  lastSuccessSeq: number;
  resources: Map<string, ResourceState>;
}

interface OwnerRouteAvailability {
  seq: number;
  floor: number;
  absenceFloor: number;
  routes: Map<string, RouteEntry>;
  taskFloors: Map<string, number>;
  agentFloors: Map<string, number>;
  completeLocations: Map<string, ReadonlySet<string>>;
  knownLocations: Map<string, ReadonlySet<string>>;
  consumers: Map<string, number>;
}

const owners = new WeakMap<DataOwnerGeneration, OwnerRouteAvailability>();

function getOwnerState(owner: DataOwnerGeneration): OwnerRouteAvailability {
  let state = owners.get(owner);
  if (!state) {
    state = {
      seq: 1,
      floor: 0,
      absenceFloor: 0,
      routes: new Map(),
      taskFloors: new Map(),
      agentFloors: new Map(),
      completeLocations: new Map(),
      knownLocations: new Map(),
      consumers: new Map(),
    };
    owners.set(owner, state);
  }
  return state;
}

function setBoundedMapEntry<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= MAX_TRACKED_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

function isRefusalLive(refusal: RoutedCatalogRefusal): boolean {
  return Date.now() < refusal.untilWall && performance.now() < refusal.untilMono;
}

function ensureRouteEntry(state: OwnerRouteAvailability, routeKey: string): RouteEntry {
  const existing = state.routes.get(routeKey);
  if (existing) {
    state.routes.delete(routeKey);
    state.routes.set(routeKey, existing);
    return existing;
  }
  while (state.routes.size >= MAX_TRACKED_ENTRIES) {
    const oldest = state.routes.entries().next().value;
    if (!oldest) break;
    const [oldKey, oldEntry] = oldest;
    state.floor = Math.max(state.floor, oldEntry.minEpoch, ...[...oldEntry.resources.values()].map(row => row.minEpoch));
    state.absenceFloor = Math.max(state.absenceFloor, oldEntry.minAbsenceEpoch);
    state.routes.delete(oldKey);
  }
  const created: RouteEntry = {
    minEpoch: state.floor, minAbsenceEpoch: state.absenceFloor, lastSuccessSeq: 0, resources: new Map(),
  };
  state.routes.set(routeKey, created);
  return created;
}

function bumpDimensionFloor(
  state: OwnerRouteAvailability,
  map: Map<string, number>,
  key: string,
  floor: number,
): void {
  const previous = map.get(key) ?? 0;
  if (map.has(key)) map.delete(key);
  while (map.size >= MAX_TRACKED_ENTRIES) {
    const oldest = map.entries().next().value;
    if (!oldest) break;
    const [oldKey, oldFloor] = oldest;
    state.floor = Math.max(state.floor, oldFloor);
    map.delete(oldKey);
  }
  map.set(key, Math.max(previous, floor));
}

function errorMessageOf(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return '';
}

function errorCodeOf(error: unknown): string | undefined {
  const ipc = extractIpcError(error);
  if (ipc) return ipc.code;
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return undefined;
}

function refusalKindOf(error: unknown): Exclude<NegativeRefusalKind, 'unavailable'> | null {
  if (isProviderAccessDeniedError(error)) return 'access';
  const ipc = extractIpcError(error);
  if (ipc?.code === 'PRECONDITION_FAILED') {
    const message = ipc.message.trim();
    if (ABSENCE_PRECONDITION_MESSAGES.has(message)) return 'absence';
    if (ACCESS_PRECONDITION_MESSAGES.has(message)) return 'access';
  }
  const code = errorCodeOf(error);
  if (code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' || code === 'CHANNEL_NOT_ALLOWED') {
    return errorMessageOf(error).includes(CONTROLLED_MODEL_CATALOG_CHANNEL) ? 'access' : null;
  }
  return null;
}

export function isDeterministicRoutedCatalogRefusal(error: unknown): boolean {
  return refusalKindOf(error) !== null;
}

export function routedCatalogResource(channel: string, args: readonly unknown[]): string {
  const [options] = args;
  if (channel === PROVIDER_CATALOG_RESOURCE
    && (options === undefined || (options !== null && typeof options === 'object' && 'capabilities' in options))) {
    return PROVIDER_CATALOG_RESOURCE;
  }
  return `${channel}\n${JSON.stringify(args)}`;
}

export function captureRoutedCatalogReadTicket(
  routeKey: string,
  resource = PROVIDER_CATALOG_RESOURCE,
): RoutedCatalogReadTicket | null {
  if (!parseModelCatalogKey(routeKey)) return null;
  const owner = getDataOwnerGeneration();
  const state = getOwnerState(owner);
  return { owner, routeKey, resource, seq: ++state.seq, startedAt: performance.now() };
}

function routeFloor(state: OwnerRouteAvailability, routeKey: string): number {
  const route = parseModelCatalogKey(routeKey);
  return Math.max(
    state.floor,
    route ? state.taskFloors.get(route.taskDeviceId) ?? 0 : 0,
    route ? state.agentFloors.get(route.agentDeviceId) ?? 0 : 0,
    state.routes.get(routeKey)?.minEpoch ?? 0,
  );
}

function ensureResource(entry: RouteEntry, resource: string): ResourceState {
  let row = entry.resources.get(resource);
  if (!row) {
    row = { minEpoch: 0, refusedSeq: 0, failedAt: 0, strikes: 0, firstStrikeSeq: 0 };
    entry.resources.set(resource, row);
  }
  return row;
}

function forgetRefusal(row: ResourceState): void {
  delete row.refusal;
  delete row.strikeStartedAt;
  row.strikes = 0;
}

export function noteRoutedCatalogSuccess(ticket: RoutedCatalogReadTicket | null): void {
  if (!ticket || !isDataOwnerGenerationCurrent(ticket.owner)) return;
  const state = getOwnerState(ticket.owner);
  if (ticket.seq <= routeFloor(state, ticket.routeKey)) return;
  const entry = ensureRouteEntry(state, ticket.routeKey);
  entry.lastSuccessSeq = Math.max(entry.lastSuccessSeq, ticket.seq);
  entry.minAbsenceEpoch = ++state.seq;
  const row = ensureResource(entry, ticket.resource);
  if (ticket.seq < row.refusedSeq) return;
  const recovered = row.refusedSeq >= row.minEpoch;
  row.minEpoch = state.seq;
  forgetRefusal(row);
  for (const other of entry.resources.values()) {
    if (ticket.seq < other.refusedSeq) continue;
    if (recovered || other.refusal?.kind === 'absence') forgetRefusal(other);
  }
}

export function noteRoutedCatalogRefusal(ticket: RoutedCatalogReadTicket | null, error: unknown): void {
  if (!ticket || !isDataOwnerGenerationCurrent(ticket.owner)) return;
  const ipc = extractIpcError(error);
  const kind = refusalKindOf(error) ?? (ipc?.code === 'PRECONDITION_FAILED' ? 'unavailable' : null);
  const state = getOwnerState(ticket.owner);
  if (!kind) {
    const failed = state.routes.get(ticket.routeKey)?.resources.get(ticket.resource);
    if (failed) failed.failedAt = performance.now();
    return;
  }
  if (ticket.seq <= routeFloor(state, ticket.routeKey)) return;
  const entry = ensureRouteEntry(state, ticket.routeKey);
  const row = ensureResource(entry, ticket.resource);
  if (ticket.seq <= row.minEpoch) return;
  if (kind === 'absence' && ticket.seq <= Math.max(state.absenceFloor, entry.minAbsenceEpoch)) return;
  row.refusedSeq = Math.max(row.refusedSeq, ticket.seq);
  row.failedAt = performance.now();
  const refuse = (ttlMs: number): void => {
    row.refusal = {
      untilWall: Date.now() + ttlMs,
      untilMono: performance.now() + ttlMs,
      kind,
      message: errorMessageOf(error),
    };
  };
  if (kind !== 'unavailable') {
    forgetRefusal(row);
    refuse(ROUTED_CATALOG_NEGATIVE_TTL_MS);
    return;
  }
  if (row.refusal && isRefusalLive(row.refusal)) return;
  if (row.strikeStartedAt !== undefined
    && ticket.startedAt - row.strikeStartedAt < UNAVAILABLE_STRIKE_SPACING_MS) return;
  row.strikeStartedAt = ticket.startedAt;
  if (row.strikes === 0) row.firstStrikeSeq = ticket.seq;
  row.strikes += 1;
  if (row.strikes < 2) return;
  const sourceSilent = entry.lastSuccessSeq < row.firstStrikeSeq && ipc?.message.trim() === CONSECUTIVE_UNAVAILABLE_PRECONDITION_MESSAGE;
  refuse(Math.min(
    ROUTED_CATALOG_NEGATIVE_TTL_MS * 2 ** (row.strikes - 2),
    sourceSilent ? ROUTED_CATALOG_UNAVAILABLE_MAX_TTL_MS : ROUTED_CATALOG_NEGATIVE_TTL_MS,
  ));
}

function clearRouteEntry(entry: RouteEntry, floor: number): void {
  entry.minEpoch = Math.max(entry.minEpoch, floor);
  entry.resources.clear();
}

function clearRouteInState(state: OwnerRouteAvailability, routeKey: string): void {
  clearRouteEntry(ensureRouteEntry(state, routeKey), ++state.seq);
}

export function clearRoutedCatalogNegativeCache(routeKey: string): void {
  if (!parseModelCatalogKey(routeKey)) return;
  const state = getOwnerState(getDataOwnerGeneration());
  clearRouteInState(state, routeKey);
}

export function clearRoutedCatalogNegativeCacheForTaskDevice(taskDeviceId: string): void {
  const state = getOwnerState(getDataOwnerGeneration());
  const nextFloor = ++state.seq;
  bumpDimensionFloor(state, state.taskFloors, taskDeviceId, nextFloor);
  state.knownLocations.delete(taskDeviceId);
  for (const [key, entry] of state.routes) {
    if (parseModelCatalogKey(key)?.taskDeviceId !== taskDeviceId) continue;
    clearRouteEntry(entry, nextFloor);
  }
}

export function clearRoutedCatalogNegativeCacheForAgentDevice(agentDeviceId: string): void {
  const state = getOwnerState(getDataOwnerGeneration());
  const nextFloor = ++state.seq;
  bumpDimensionFloor(state, state.agentFloors, agentDeviceId, nextFloor);
  for (const [key, entry] of state.routes) {
    if (parseModelCatalogKey(key)?.agentDeviceId !== agentDeviceId) continue;
    clearRouteEntry(entry, nextFloor);
  }
}

function clearAbsenceInState(state: OwnerRouteAvailability, routeKey: string): void {
  const entry = ensureRouteEntry(state, routeKey);
  entry.minAbsenceEpoch = Math.max(entry.minAbsenceEpoch, ++state.seq);
  for (const row of entry.resources.values()) {
    if (row.refusal && (!isRefusalLive(row.refusal) || row.refusal.kind === 'absence')) delete row.refusal;
  }
}

function liveRefusal(row: ResourceState | undefined): RoutedCatalogRefusal | null {
  if (!row?.refusal) return null;
  if (isRefusalLive(row.refusal)) return row.refusal;
  delete row.refusal;
  return null;
}

function routeRefusal(routeKey: string): RoutedCatalogRefusal | null {
  const entry = owners.get(getDataOwnerGeneration())?.routes.get(routeKey);
  if (!entry) return null;
  for (const row of entry.resources.values()) {
    const refusal = liveRefusal(row);
    if (refusal?.kind === 'absence') return refusal;
  }
  return entry.lastSuccessSeq > 0 ? null : liveRefusal(entry.resources.get(PROVIDER_CATALOG_RESOURCE));
}

export function getRoutedCatalogReadRefusal(routeKey: string, resource: string): RoutedCatalogRefusal | null {
  if (!parseModelCatalogKey(routeKey)) return null;
  const entry = owners.get(getDataOwnerGeneration())?.routes.get(routeKey);
  return liveRefusal(entry?.resources.get(resource)) ?? routeRefusal(routeKey);
}

export function getRoutedCatalogFailedAt(routeKey: string, resource: string): number {
  const resources = owners.get(getDataOwnerGeneration())?.routes.get(routeKey)?.resources;
  return (resources?.get(resource) ?? resources?.get(PROVIDER_CATALOG_RESOURCE))?.failedAt ?? 0;
}

function recordObservedLocations(
  state: OwnerRouteAvailability,
  taskDeviceId: string,
  snapshot: ReadonlySet<string>,
  complete: boolean,
): void {
  const previous = state.knownLocations.get(taskDeviceId);
  setBoundedMapEntry(
    state.knownLocations,
    taskDeviceId,
    complete || previous === undefined ? snapshot : new Set([...previous, ...snapshot]),
  );
  for (const agentDeviceId of snapshot) {
    const routeKey = modelCatalogKey(agentDeviceId, taskDeviceId);
    if (!routeKey || !parseModelCatalogKey(routeKey)) continue;
    if (previous !== undefined && !previous.has(agentDeviceId)) {
      clearRouteInState(state, routeKey);
    } else {
      clearAbsenceInState(state, routeKey);
    }
  }
}

export function setControlledLocationsAuthority(
  owner: DataOwnerGeneration,
  taskDeviceId: string,
  sourceIds: ReadonlySet<string>,
): void {
  if (!isDataOwnerGenerationCurrent(owner)) return;
  const state = getOwnerState(owner);
  const snapshot: ReadonlySet<string> = new Set(sourceIds);
  setBoundedMapEntry(state.completeLocations, taskDeviceId, snapshot);
  recordObservedLocations(state, taskDeviceId, snapshot, true);
}

export function noteControlledLocationsDiscovered(
  owner: DataOwnerGeneration,
  taskDeviceId: string,
  sourceIds: ReadonlySet<string>,
): void {
  if (!isDataOwnerGenerationCurrent(owner)) return;
  const state = getOwnerState(owner);
  state.completeLocations.delete(taskDeviceId);
  recordObservedLocations(state, taskDeviceId, new Set(sourceIds), false);
}

export function clearControlledLocationsAuthority(
  owner: DataOwnerGeneration,
  taskDeviceId: string,
): void {
  owners.get(owner)?.completeLocations.delete(taskDeviceId);
}

export function retainRoutedCatalogConsumer(routeKey: string): () => void {
  if (!parseModelCatalogKey(routeKey)) return () => {};
  const owner = getDataOwnerGeneration();
  const state = getOwnerState(owner);
  state.consumers.set(routeKey, (state.consumers.get(routeKey) ?? 0) + 1);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const current = state.consumers.get(routeKey) ?? 0;
    if (current <= 1) {
      state.consumers.delete(routeKey);
      if (isDataOwnerGenerationCurrent(owner)) {
        clearRouteInState(state, routeKey);
      }
    } else {
      state.consumers.set(routeKey, current - 1);
    }
  };
}

export function isRoutedCatalogAuthoritativelyAbsent(routeKey: string): boolean {
  const route = parseModelCatalogKey(routeKey);
  if (!route) return false;
  const complete = owners.get(getDataOwnerGeneration())?.completeLocations.get(route.taskDeviceId);
  return complete !== undefined && !complete.has(route.agentDeviceId);
}

export function isRoutedCatalogNegativelyCached(routeKey: string): boolean {
  return parseModelCatalogKey(routeKey) !== null && routeRefusal(routeKey) !== null;
}

export function isRoutedCatalogBackgroundRefreshSuppressed(routeKey: string): boolean {
  return isRoutedCatalogAuthoritativelyAbsent(routeKey) || isRoutedCatalogNegativelyCached(routeKey);
}

export function routedCatalogSuppressionError(routeKey: string): string {
  if (isRoutedCatalogAuthoritativelyAbsent(routeKey)) return MODEL_CATALOG_SOURCE_UNAVAILABLE;
  return routeRefusal(routeKey)?.message || MODEL_CATALOG_SOURCE_UNAVAILABLE;
}

export function resetRoutedCatalogAvailability(): void {
  const state = owners.get(getDataOwnerGeneration());
  if (!state) return;
  state.floor = ++state.seq;
  state.absenceFloor = state.floor;
  state.routes.clear();
  state.taskFloors.clear();
  state.agentFloors.clear();
  state.completeLocations.clear();
  state.knownLocations.clear();
}
