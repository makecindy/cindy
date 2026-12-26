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

const MAX_TRACKED_ENTRIES = 512;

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
  readonly seq: number;
}

type NegativeRefusalKind = 'absence' | 'access' | 'unavailable';

interface NegativeRefusal {
  untilWall: number;
  untilMono: number;
  kind: NegativeRefusalKind;
  message: string;
}

interface RouteEntry {
  minEpoch: number;
  minAbsenceEpoch: number;
  refusal?: NegativeRefusal;
  unavailableStrikes?: number;
  lastUnavailableBatchFloor?: number;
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

function isRefusalLive(refusal: NegativeRefusal): boolean {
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
    state.floor = Math.max(state.floor, oldEntry.minEpoch);
    state.absenceFloor = Math.max(state.absenceFloor, oldEntry.minAbsenceEpoch);
    state.routes.delete(oldKey);
  }
  const created: RouteEntry = { minEpoch: state.floor, minAbsenceEpoch: state.absenceFloor };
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

function isConsecutiveUnavailablePrecondition(error: unknown): boolean {
  const ipc = extractIpcError(error);
  return ipc?.code === 'PRECONDITION_FAILED'
    && ipc.message.trim() === CONSECUTIVE_UNAVAILABLE_PRECONDITION_MESSAGE;
}

export function captureRoutedCatalogReadTicket(routeKey: string): RoutedCatalogReadTicket | null {
  if (!parseModelCatalogKey(routeKey)) return null;
  const owner = getDataOwnerGeneration();
  const state = getOwnerState(owner);
  return { owner, routeKey, seq: ++state.seq };
}

export function noteRoutedCatalogSuccess(ticket: RoutedCatalogReadTicket | null): void {
  if (!ticket || !isDataOwnerGenerationCurrent(ticket.owner)) return;
  const state = getOwnerState(ticket.owner);
  const entry = ensureRouteEntry(state, ticket.routeKey);
  entry.minEpoch = Math.max(entry.minEpoch, ++state.seq);
  delete entry.refusal;
  delete entry.unavailableStrikes;
  delete entry.lastUnavailableBatchFloor;
}

export function noteRoutedCatalogRefusal(ticket: RoutedCatalogReadTicket | null, error: unknown): void {
  if (!ticket || !isDataOwnerGenerationCurrent(ticket.owner)) return;
  const kind = refusalKindOf(error);
  const consecutiveUnavailable = !kind && isConsecutiveUnavailablePrecondition(error);
  if (!kind && !consecutiveUnavailable) return;
  const route = parseModelCatalogKey(ticket.routeKey);
  if (!route) return;
  const state = getOwnerState(ticket.owner);
  const routeEntry = state.routes.get(ticket.routeKey);
  const effectiveFloor = Math.max(
    state.floor,
    state.taskFloors.get(route.taskDeviceId) ?? 0,
    state.agentFloors.get(route.agentDeviceId) ?? 0,
    routeEntry?.minEpoch ?? 0,
    kind === 'absence' ? Math.max(state.absenceFloor, routeEntry?.minAbsenceEpoch ?? 0) : 0,
  );
  if (ticket.seq <= effectiveFloor) return;
  const entry = ensureRouteEntry(state, ticket.routeKey);
  if (kind) {
    delete entry.unavailableStrikes;
    delete entry.lastUnavailableBatchFloor;
    entry.refusal = {
      untilWall: Date.now() + ROUTED_CATALOG_NEGATIVE_TTL_MS,
      untilMono: performance.now() + ROUTED_CATALOG_NEGATIVE_TTL_MS,
      kind,
      message: errorMessageOf(error),
    };
    return;
  }
  if (entry.refusal && isRefusalLive(entry.refusal) && entry.refusal.kind === 'access') return;
  if (entry.lastUnavailableBatchFloor !== undefined && ticket.seq <= entry.lastUnavailableBatchFloor) return;
  const strikes = (entry.unavailableStrikes ?? 0) + 1;
  entry.unavailableStrikes = strikes;
  entry.lastUnavailableBatchFloor = ++state.seq;
  if (strikes < 2) return;
  const ttlMs = Math.min(
    ROUTED_CATALOG_NEGATIVE_TTL_MS * 2 ** (strikes - 2),
    ROUTED_CATALOG_UNAVAILABLE_MAX_TTL_MS,
  );
  entry.refusal = {
    untilWall: Date.now() + ttlMs,
    untilMono: performance.now() + ttlMs,
    kind: 'unavailable',
    message: errorMessageOf(error),
  };
}

function clearRouteInState(state: OwnerRouteAvailability, routeKey: string): void {
  const entry = ensureRouteEntry(state, routeKey);
  entry.minEpoch = Math.max(entry.minEpoch, ++state.seq);
  delete entry.refusal;
  delete entry.unavailableStrikes;
  delete entry.lastUnavailableBatchFloor;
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
    entry.minEpoch = Math.max(entry.minEpoch, nextFloor);
    delete entry.refusal;
    delete entry.unavailableStrikes;
    delete entry.lastUnavailableBatchFloor;
  }
}

export function clearRoutedCatalogNegativeCacheForAgentDevice(agentDeviceId: string): void {
  const state = getOwnerState(getDataOwnerGeneration());
  const nextFloor = ++state.seq;
  bumpDimensionFloor(state, state.agentFloors, agentDeviceId, nextFloor);
  for (const [key, entry] of state.routes) {
    if (parseModelCatalogKey(key)?.agentDeviceId !== agentDeviceId) continue;
    entry.minEpoch = Math.max(entry.minEpoch, nextFloor);
    delete entry.refusal;
    delete entry.unavailableStrikes;
    delete entry.lastUnavailableBatchFloor;
  }
}

function clearAbsenceInState(state: OwnerRouteAvailability, routeKey: string): void {
  const entry = ensureRouteEntry(state, routeKey);
  entry.minAbsenceEpoch = Math.max(entry.minAbsenceEpoch, ++state.seq);
  const refusal = entry.refusal;
  if (!refusal) return;
  if (!isRefusalLive(refusal) || refusal.kind === 'absence') {
    delete entry.refusal;
  }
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
  if (!parseModelCatalogKey(routeKey)) return false;
  const entry = owners.get(getDataOwnerGeneration())?.routes.get(routeKey);
  const refusal = entry?.refusal;
  if (!refusal) return false;
  if (isRefusalLive(refusal)) return true;
  delete entry.refusal;
  return false;
}

export function isRoutedCatalogBackgroundRefreshSuppressed(routeKey: string): boolean {
  return isRoutedCatalogAuthoritativelyAbsent(routeKey) || isRoutedCatalogNegativelyCached(routeKey);
}

export function routedCatalogSuppressionError(routeKey: string): string {
  if (isRoutedCatalogAuthoritativelyAbsent(routeKey)) return MODEL_CATALOG_SOURCE_UNAVAILABLE;
  const entry = owners.get(getDataOwnerGeneration())?.routes.get(routeKey);
  const refusal = entry?.refusal;
  if (!refusal) return MODEL_CATALOG_SOURCE_UNAVAILABLE;
  if (!isRefusalLive(refusal)) {
    delete entry.refusal;
    return MODEL_CATALOG_SOURCE_UNAVAILABLE;
  }
  return refusal.message || MODEL_CATALOG_SOURCE_UNAVAILABLE;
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
