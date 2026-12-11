import { readFile } from 'node:fs/promises';
import {
  findModelGroupRoute,
  MODEL_GROUP_LIMITS,
  modelGroupAutoSwitchOn,
  modelGroupAgentDeviceId,
  isAutoModelGroupId,
  modelGroupCandidateAccountId,
  modelGroupCandidateBaseKey,
  modelGroupCandidateKey,
  sanitizeModelGroupSelection,
  type ModelGroupAgentKind,
  type ModelGroupDeferredChoice,
  type ModelGroupsConfig,
  type ModelGroupSelection,
  type ModelGroupSessionBindingView,
} from '../../shared/modelGroups.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createLogger } from '../logger.js';
import { activeDataOwnerId, ownerScopedPath } from '../ownerContext.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

const log = createLogger('model-group-session-bindings');

const FILE_NAME = 'model-group-session-bindings.json';
export const MODEL_GROUP_SESSION_BINDINGS_MAX = 2000;
const SESSION_ID_MAX = 256;
const PICKED_KEY_MAX = MODEL_GROUP_LIMITS.field * 4 + 32;

export interface AppliedModelGroupBinding {
  selection: ModelGroupSelection;
  pickedKey: string;
  options?: { taskEffort: boolean; taskEffortLevel?: string };
}

export interface ModelGroupSessionBinding {
  selection: ModelGroupSelection;
  pickedKey: string;
  at: number;
  taskEffort?: true;
  taskEffortLevel?: string;
}

const VALID_EFFORT_RE = /^[a-z]{1,32}$/;

export function sanitizeTaskEffortLevel(value: unknown): string | undefined {
  return typeof value === 'string' && VALID_EFFORT_RE.test(value) ? value : undefined;
}

function filePath(): string | null {
  try {
    return activeDataOwnerId() ? ownerScopedPath(FILE_NAME) : null;
  } catch {
    return null;
  }
}

function validSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= SESSION_ID_MAX;
}

export function sanitizeModelGroupDeferredChoice(raw: unknown): ModelGroupDeferredChoice | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { effort, taskEffort, fastMode, location } = raw as Record<string, unknown>;
  const rawDeviceId = (location as { agentDeviceId?: unknown } | null)?.agentDeviceId;
  const agentDeviceId = rawDeviceId === null ? null : modelGroupAgentDeviceId(rawDeviceId);
  return {
    ...(typeof effort === 'string' && VALID_EFFORT_RE.test(effort) ? { effort } : {}),
    ...(taskEffort === true ? { taskEffort: true as const } : {}),
    ...(typeof fastMode === 'boolean' || fastMode === 'ultrafast' ? { fastMode } : {}),
    ...(rawDeviceId === null || agentDeviceId ? { location: { agentDeviceId } } : {}),
  };
}

function binding(value: unknown): ModelGroupSessionBinding | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const selection = sanitizeModelGroupSelection(raw.selection);
  const pickedKey = typeof raw.pickedKey === 'string' && raw.pickedKey && raw.pickedKey.length <= PICKED_KEY_MAX
    ? raw.pickedKey
    : null;
  const at = typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : null;
  const taskEffortLevel = raw.taskEffort === true ? sanitizeTaskEffortLevel(raw.taskEffortLevel) : undefined;
  return selection && pickedKey && at !== null
    ? {
        selection,
        pickedKey,
        at,
        ...(raw.taskEffort === true ? { taskEffort: true as const } : {}),
        ...(taskEffortLevel ? { taskEffortLevel } : {}),
      }
    : null;
}

type Bindings = Map<string, ModelGroupSessionBinding>;
type Detached = Map<string, number>;
interface BindingsState {
  bindings: Bindings;
  detached: Detached;
}

function emptyState(): BindingsState {
  return { bindings: new Map(), detached: new Map() };
}

function cloneState(state: BindingsState): BindingsState {
  return { bindings: new Map(state.bindings), detached: new Map(state.detached) };
}

function parseState(content: string | null): BindingsState {
  const out = emptyState();
  if (!content) return out;
  const parsed = JSON.parse(content) as { bindings?: unknown; detached?: unknown };
  const rawBindings = parsed?.bindings;
  if (rawBindings && typeof rawBindings === 'object' && !Array.isArray(rawBindings)) {
    for (const [sessionId, value] of Object.entries(rawBindings)) {
      const entry = binding(value);
      if (validSessionId(sessionId) && entry) out.bindings.set(sessionId, entry);
    }
  }
  const rawDetached = parsed?.detached;
  if (rawDetached && typeof rawDetached === 'object' && !Array.isArray(rawDetached)) {
    for (const [sessionId, value] of Object.entries(rawDetached)) {
      if (validSessionId(sessionId) && typeof value === 'number' && Number.isFinite(value) && !out.bindings.has(sessionId)) {
        out.detached.set(sessionId, value);
      }
    }
  }
  return out;
}

function readFrom(file: string, { repair = true }: { repair?: boolean } = {}): BindingsState {
  try {
    return parseState(readAtomicFileSync(file, { repair }));
  } catch (error) {
    log.warn('model group session bindings unreadable; treating as none', { error: error instanceof Error ? error.name : 'unknown' });
    return emptyState();
  }
}

let dispatchIndex: { file: string; state: Promise<BindingsState> } | undefined;
let syncCache: { file: string; state: BindingsState } | undefined;
const bindingListeners = new Set<(sessionId: string) => void>();

export function subscribeModelGroupSessionBindings(listener: (sessionId: string) => void): () => void {
  bindingListeners.add(listener);
  return () => { bindingListeners.delete(listener); };
}

function notifyBindingChanged(sessionId: string): void {
  for (const listener of bindingListeners) {
    try {
      listener(sessionId);
    } catch (error) {
      log.warn('model group binding listener failed', { sessionId, error: error instanceof Error ? error.message : String(error) });
    }
  }
}

async function readIfPresent(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function loadDispatchIndex(file: string): Promise<BindingsState> {
  const loaded = parseState(await readIfPresent(file) ?? await readIfPresent(`${file}.bak`));
  if (file === filePath()) syncCache = { file, state: cloneState(loaded) };
  return loaded;
}

async function readDispatchState(): Promise<BindingsState | null> {
  const file = filePath();
  if (!file) return null;
  while (file === filePath()) {
    if (dispatchIndex?.file !== file) dispatchIndex = { file, state: loadDispatchIndex(file) };
    const current = dispatchIndex;
    try {
      const state = await current.state;
      if (dispatchIndex === current && file === filePath()) return state;
    } catch (error) {
      if (dispatchIndex !== current) continue;
      dispatchIndex = undefined;
      log.warn('model group dispatch index unreadable', { error: error instanceof Error ? error.name : 'unknown' });
      return null;
    }
  }
  return null;
}

export async function readModelGroupBindingForDispatch(sessionId: string): Promise<ModelGroupSessionBinding | null> {
  if (!validSessionId(sessionId)) return null;
  const state = await readDispatchState();
  return state?.bindings.get(sessionId) ?? null;
}

export async function readModelGroupRoutedAccount(sessionId: string, providerId: string): Promise<string | undefined> {
  const entry = await readModelGroupBindingForDispatch(sessionId);
  const accountId = entry ? modelGroupCandidateAccountId(entry.pickedKey) : undefined;
  if (!entry || !accountId) return undefined;
  const [, keyProviderId, , agentDeviceId] = modelGroupCandidateBaseKey(entry.pickedKey).split('\u0000');
  return keyProviderId === providerId && !agentDeviceId ? accountId : undefined;
}

export async function isModelGroupSessionDetachedForDispatch(sessionId: string): Promise<boolean> {
  if (!validSessionId(sessionId)) return false;
  const state = await readDispatchState();
  return state?.detached.has(sessionId) === true;
}

function writeTo(file: string, state: BindingsState): boolean {
  const newestBindings = [...state.bindings.entries()]
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MODEL_GROUP_SESSION_BINDINGS_MAX);
  const newestDetached = [...state.detached.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MODEL_GROUP_SESSION_BINDINGS_MAX);
  const nextState: BindingsState = {
    bindings: new Map(newestBindings),
    detached: new Map(newestDetached),
  };
  try {
    atomicWriteFileSync(file, JSON.stringify({
      bindings: Object.fromEntries(newestBindings),
      ...(newestDetached.length > 0 ? { detached: Object.fromEntries(newestDetached) } : {}),
    }));
    dispatchIndex = { file, state: Promise.resolve(cloneState(nextState)) };
    syncCache = { file, state: nextState };
    return true;
  } catch (error) {
    log.warn('model group session binding not saved', { error: error instanceof Error ? error.name : 'unknown' });
    return false;
  }
}

function sameModelGroupSelection(a: ModelGroupSelection, b: ModelGroupSelection): boolean {
  return a.type === b.type && a.id === b.id && (a.deviceId ?? null) === (b.deviceId ?? null);
}

export function bindModelGroupSession(
  sessionId: string,
  selection: ModelGroupSelection,
  pickedKey: string,
  now: number = Date.now(),
  options: { taskEffort?: boolean; taskEffortLevel?: string } = {},
): boolean {
  const file = filePath();
  if (!file || !validSessionId(sessionId)) return false;
  const state = readFrom(file);
  const previous = state.bindings.get(sessionId);
  const sameRoute = !!previous && sameModelGroupSelection(previous.selection, selection);
  const keepTaskEffort = options.taskEffort ?? (sameRoute && !!previous?.taskEffort);
  const nextTaskEffortLevel = keepTaskEffort
    ? (sanitizeTaskEffortLevel(options.taskEffortLevel) ?? (sameRoute ? previous?.taskEffortLevel : undefined))
    : undefined;
  const entry = binding({
    selection,
    pickedKey,
    at: now,
    ...(keepTaskEffort ? { taskEffort: true } : {}),
    ...(nextTaskEffortLevel ? { taskEffortLevel: nextTaskEffortLevel } : {}),
  });
  if (!entry) return false;
  state.bindings.set(sessionId, entry);
  state.detached.delete(sessionId);
  if (!writeTo(file, state)) return false;
  notifyBindingChanged(sessionId);
  return true;
}

export function markModelGroupSessionTaskEffort(sessionId: string, effort?: string): boolean {
  const file = filePath();
  if (!file || !validSessionId(sessionId)) return false;
  const state = readFrom(file);
  const current = state.bindings.get(sessionId);
  if (!current) return false;
  const nextLevel = sanitizeTaskEffortLevel(effort);
  if (current.taskEffort && (!nextLevel || current.taskEffortLevel === nextLevel)) return false;
  state.bindings.set(sessionId, {
    ...current,
    taskEffort: true,
    ...(nextLevel ? { taskEffortLevel: nextLevel } : {}),
  });
  if (!writeTo(file, state)) return false;
  notifyBindingChanged(sessionId);
  return true;
}

export function unbindModelGroupSession(
  sessionId: string,
  now: number = Date.now(),
  options?: { pendingChoiceChanged?: boolean },
): boolean {
  return persistDetachedSession(sessionId, now, options?.pendingChoiceChanged === true) === 'removed';
}

function persistDetachedSession(sessionId: string, now: number, pendingChoiceChanged = false): 'failed' | 'removed' | 'detached' {
  const file = filePath();
  if (!file || !validSessionId(sessionId)) return 'failed';
  const state = readFrom(file);
  const hadBinding = state.bindings.delete(sessionId);
  if (!hadBinding && state.detached.has(sessionId)) {
    if (pendingChoiceChanged) notifyBindingChanged(sessionId);
    return 'detached';
  }
  state.detached.set(sessionId, now);
  if (!writeTo(file, state)) return 'failed';
  notifyBindingChanged(sessionId);
  return hadBinding ? 'removed' : 'detached';
}

export function persistAppliedModelGroupBinding(sessionId: string, binding: AppliedModelGroupBinding | null): void {
  const now = Date.now();
  const saved = binding
    ? bindModelGroupSession(sessionId, binding.selection, binding.pickedKey, now, binding.options)
    : persistDetachedSession(sessionId, now) !== 'failed';
  if (!saved) throwIpcError('PRECONDITION_FAILED', 'The selected route could not be saved');
}

export function clearModelGroupSessionState(sessionId: string): void {
  const file = filePath();
  if (!file || !validSessionId(sessionId)) return;
  const state = readFrom(file);
  const removedBinding = state.bindings.delete(sessionId);
  const removedDetached = state.detached.delete(sessionId);
  if (!removedBinding && !removedDetached) return;
  writeTo(file, state);
  notifyBindingChanged(sessionId);
}

export function isModelGroupSessionDetached(sessionId: string): boolean {
  const file = filePath();
  if (!file || !validSessionId(sessionId)) return false;
  if (syncCache?.file !== file) {
    syncCache = { file, state: readFrom(file) };
  }
  return syncCache.state.detached.has(sessionId);
}

export function readModelGroupSessionBinding(sessionId: string, { repair = true }: { repair?: boolean } = {}): ModelGroupSessionBinding | null {
  const file = filePath();
  if (!file || !validSessionId(sessionId)) return null;
  const state = readFrom(file, { repair });
  if (repair) syncCache = { file, state };
  return state.bindings.get(sessionId) ?? null;
}

export function peekModelGroupSessionBinding(sessionId: string): ModelGroupSessionBinding | null {
  const file = filePath();
  if (!file || !validSessionId(sessionId)) return null;
  if (syncCache?.file !== file) {
    syncCache = { file, state: readFrom(file) };
  }
  return syncCache.state.bindings.get(sessionId) ?? null;
}

export interface ModelGroupSessionTarget {
  status?: string;
  agentKind?: string | null;
  providerId?: string | null;
  model?: string | null;
  agentDeviceId?: string | null;
  accountId?: string | null;
}

export interface PendingModelGroupTarget extends ModelGroupSessionTarget {
  pickedKey?: string | null;
}

export function targetMatchesPickedKey(pickedKey: string, target?: ModelGroupSessionTarget | null): boolean {
  if (!target || !target.providerId || !target.model) return false;
  const kind = target.agentKind === 'claude-code' ? 'cc' : target.agentKind;
  if (kind !== 'cc' && kind !== 'codex' && kind !== 'pi' && kind !== 'acp') return false;
  if (target.accountId) {
    return modelGroupCandidateKey({
      agentKind: kind as ModelGroupAgentKind,
      providerId: target.providerId,
      model: target.model,
      agentDeviceId: target.agentDeviceId || undefined,
      accountId: target.accountId,
    }) === pickedKey;
  }
  return modelGroupCandidateKey({
    agentKind: kind as ModelGroupAgentKind,
    providerId: target.providerId,
    model: target.model,
    agentDeviceId: target.agentDeviceId || undefined,
  }) === modelGroupCandidateBaseKey(pickedKey);
}

export async function readActiveModelGroupBindingForDispatch(
  sessionId: string,
  target: ModelGroupSessionTarget,
): Promise<ModelGroupSessionBinding | null> {
  const entry = await readModelGroupBindingForDispatch(sessionId);
  return entry && targetMatchesPickedKey(entry.pickedKey, target) ? entry : null;
}

export function modelGroupBindingMatchesTarget(
  sessionId: string,
  target?: ModelGroupSessionTarget | null,
  pickedKey?: string,
): boolean {
  const entry = peekModelGroupSessionBinding(sessionId);
  return !!entry && (pickedKey === undefined || entry.pickedKey === pickedKey)
    && targetMatchesPickedKey(entry.pickedKey, target);
}

export function projectModelGroupSessionBinding(params: {
  binding: ModelGroupSessionBinding | null;
  config: ModelGroupsConfig;
  current?: ModelGroupSessionTarget | null;
  pending?: PendingModelGroupTarget | null;
  readTaskAccount?: (providerId: string) => string | undefined;
  deferredRoute?: ModelGroupSelection;
  deferredEffort?: string;
  deferredFastMode?: boolean | 'ultrafast';
}): ModelGroupSessionBindingView | null {
  const { binding: entry, config, current, pending, deferredRoute, deferredEffort, deferredFastMode } = params;
  const selection = deferredRoute ?? entry?.selection;
  if (!selection) return null;
  const route = findModelGroupRoute(config, selection);
  if (!route) return null;
  if (deferredRoute) {
    const cleanDeferredEffort = sanitizeTaskEffortLevel(deferredEffort);
    return {
      selection, routeName: route.parent?.name ?? route.name,
      ...(route.parent ? { parentId: route.parent.id, parentName: route.parent.name, isSourceRoute: true as const } : {}),
      autoSwitch: modelGroupAutoSwitchOn(route), pendingSwitch: true,
      ...(cleanDeferredEffort ? { deferredEffort: cleanDeferredEffort } : {}),
      ...(deferredFastMode === true || deferredFastMode === 'ultrafast' ? { deferredFastMode } : {}),
    };
  }
  if (!entry) return null;
  const taskEffortFields = {
    ...(entry.taskEffort ? { taskEffort: true as const } : {}),
    ...(entry.taskEffort && entry.taskEffortLevel ? { taskEffortLevel: entry.taskEffortLevel } : {}),
  };
  const matchedCurrent = targetMatchesPickedKey(entry.pickedKey, current);
  const recordedAccountId = matchedCurrent && route.parent && isAutoModelGroupId(route.parent.id)
    ? modelGroupCandidateAccountId(entry.pickedKey) : undefined;
  const currentAccountId = recordedAccountId && current?.providerId && !current.agentDeviceId
    ? params.readTaskAccount?.(current.providerId) ?? recordedAccountId
    : recordedAccountId;
  const currentAccountFields = currentAccountId ? { currentAccountId } : {};
  if (pending) {
    if (pending.pickedKey !== undefined && pending.pickedKey !== entry.pickedKey) return null;
    if (!targetMatchesPickedKey(entry.pickedKey, {
      ...pending,
      agentDeviceId: pending.agentDeviceId === undefined ? current?.agentDeviceId : pending.agentDeviceId,
    })) return null;
    return {
      selection: entry.selection,
      routeName: route.parent?.name ?? route.name,
      ...(route.parent ? { parentId: route.parent.id, parentName: route.parent.name, isSourceRoute: true as const } : {}),
      autoSwitch: modelGroupAutoSwitchOn(route),
      ...(!matchedCurrent ? { pendingSwitch: true as const } : {}),
      ...currentAccountFields,
      ...taskEffortFields,
    };
  }
  if (!matchedCurrent) return null;
  return {
    selection: entry.selection,
    routeName: route.parent?.name ?? route.name,
    ...(route.parent ? { parentId: route.parent.id, parentName: route.parent.name, isSourceRoute: true as const } : {}),
    autoSwitch: modelGroupAutoSwitchOn(route),
    ...currentAccountFields,
    ...taskEffortFields,
  };
}
