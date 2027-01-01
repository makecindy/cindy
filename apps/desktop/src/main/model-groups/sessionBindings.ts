import { readFile } from 'node:fs/promises';
import {
  findModelGroupRoute,
  MODEL_GROUP_LIMITS,
  modelGroupAutoSwitchOn,
  modelGroupAutoSwitchFor,
  modelGroupAgentDeviceId,
  modelGroupCandidateAccountId,
  modelGroupCandidateBaseKey,
  modelGroupCandidateKey,
  sanitizeModelGroupSelection,
  type ModelGroupAgentKind,
  type ModelGroupDeferredChoice,
  type ModelGroupsConfig,
  type ModelGroupSelection,
  type ModelGroupSessionBindingView,
  type ModelGroupSessionListBindingView,
} from '../../shared/modelGroups.js';
import { modelGroupRouteFor } from '../../shared/modelGroupRouteFor.js';
import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import * as modelGroupStore from './store.js';
import { candidateReservePercent } from './pick.js';
import { augmentRouteWithSameAccountRemoteFailovers } from './sourceRoutes.js';
import { modelGroupAlignmentTarget } from '../../shared/modelGroupNextTurn.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createLogger } from '../logger.js';
import { activeDataOwnerId, ownerScopedPath } from '../ownerContext.js';
import { readInheritedAutoReservePercent } from '../device-link/providerShareReserveRuntime.js';
import { resolveSubscriptionPoolProvider } from '../subscription-accounts/placement.js';
import { parsePluginEngineProviderId } from '../plugin-engine-accounts/ids.js';
import { profileHandoverEpoch } from '../profileHandoverEpoch.js';
import { invalidateSyncBatchKey, readInSyncBatch } from '../readBatchScope.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

const MODEL_GROUP_BINDINGS_BATCH_KEY = Symbol('modelGroupSessionBindings');
import { modelGroupAlignmentExpired } from './alignmentCore.js';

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
  manualChoiceRevision?: string;
  at: number;
  taskEffort?: true;
  taskEffortLevel?: string;
  alignment?: ModelGroupPendingAlignment;
  alignedAt?: number;
  undoneAlignmentId?: string;
  recoveryTargetKey?: string;
}

export interface ModelGroupPendingAlignment {
  id: string;
  routeId: string;
  targetKey: string;
  expiresAt?: number;
  scheduledAt?: number;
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
  const next = raw.alignment as Partial<ModelGroupPendingAlignment> | undefined;
  const alignment = next && typeof next.id === 'string' && /^[a-f0-9]{64}$/.test(next.id)
    && typeof next.routeId === 'string' && next.routeId.length > 0 && next.routeId.length <= MODEL_GROUP_LIMITS.id
    && typeof next.targetKey === 'string' && next.targetKey.length > 0 && next.targetKey.length <= PICKED_KEY_MAX
    ? {
        id: next.id, routeId: next.routeId, targetKey: next.targetKey,
        ...(typeof next.expiresAt === 'number' && Number.isFinite(next.expiresAt) ? { expiresAt: next.expiresAt } : {}),
        ...(typeof next.scheduledAt === 'number' && Number.isFinite(next.scheduledAt) ? { scheduledAt: next.scheduledAt } : {}),
      } : undefined;
  const alignedAt = typeof raw.alignedAt === 'number' && Number.isFinite(raw.alignedAt) ? raw.alignedAt : undefined;
  const taskEffortLevel = raw.taskEffort === true ? sanitizeTaskEffortLevel(raw.taskEffortLevel) : undefined;
  return selection && pickedKey && at !== null
    ? {
        selection,
        pickedKey,
        at,
        ...(typeof raw.manualChoiceRevision === 'string' && raw.manualChoiceRevision.length <= 128
          ? { manualChoiceRevision: raw.manualChoiceRevision } : {}),
        ...(alignment ? { alignment } : {}),
        ...(typeof raw.undoneAlignmentId === 'string' && /^[a-f0-9]{64}$/.test(raw.undoneAlignmentId)
          ? { undoneAlignmentId: raw.undoneAlignmentId } : {}),
        ...(typeof raw.recoveryTargetKey === 'string' && raw.recoveryTargetKey && raw.recoveryTargetKey.length <= PICKED_KEY_MAX
          ? { recoveryTargetKey: raw.recoveryTargetKey } : {}),
        ...(alignedAt !== undefined ? { alignedAt } : {}),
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

function readFrom(file: string, { repair = true }: { repair?: boolean } = {}): BindingsState | null {
  let content: string | null;
  try {
    content = readAtomicFileSync(file, { repair });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    log.warn('model group session bindings read failed', {
      code: code && ['EBUSY', 'EIO', 'EACCES', 'EPERM', 'ATOMIC_BACKUP_UNRECOVERABLE'].includes(code) ? code : 'unknown',
    });
    return null;
  }
  try {
    return parseState(content);
  } catch (error) {
    log.warn('model group session bindings parse failed', { code: error instanceof SyntaxError ? 'INVALID_JSON' : 'unknown' });
    return error instanceof SyntaxError ? emptyState() : null;
  }
}

let dispatchIndex: { key: string; state: Promise<BindingsState> } | undefined;
let syncCache: { key: string; state: BindingsState } | undefined;
const cacheKey = (file: string) => file + profileHandoverEpoch();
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

async function loadDispatchIndex(file: string, key: string): Promise<BindingsState> {
  const loaded = parseState(await readIfPresent(file) ?? await readIfPresent(`${file}.bak`));
  if (file === filePath()) syncCache = { key, state: cloneState(loaded) };
  return loaded;
}

async function readDispatchState(): Promise<BindingsState | null> {
  const file = filePath();
  if (!file) return null;
  while (file === filePath()) {
    const key = cacheKey(file);
    if (dispatchIndex?.key !== key) dispatchIndex = { key, state: loadDispatchIndex(file, key) };
    const current = dispatchIndex;
    try {
      const state = await current.state;
      if (dispatchIndex === current && file === filePath() && key === cacheKey(file)) return state;
    } catch (error) {
      if (dispatchIndex !== current) continue;
      dispatchIndex = undefined;
      log.warn('model group dispatch index unreadable', { error: error instanceof Error ? error.name : 'unknown' });
      return null;
    }
  }
  return null;
}

export async function readModelGroupAlignmentBindings(): Promise<ReadonlyMap<string, ModelGroupSessionBinding>> {
  return (await readDispatchState())?.bindings ?? new Map();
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

export async function readModelGroupReservePolicyForDispatch(
  sessionId: string,
  providerId: string,
  model: string,
  agentDeviceId?: string,
): Promise<{ percent: number; autoSwitch: boolean } | undefined> {
  const routed = await readRoutedReservePolicy(sessionId, providerId, model, agentDeviceId);
  if (routed) return routed.percent > 0 ? routed : undefined;
  return agentDeviceId ? undefined : readLocalReservePolicy(providerId);
}

function readLocalReservePolicy(providerId: string): { percent: number; autoSwitch: boolean } | undefined {
  const plugin = parsePluginEngineProviderId(providerId);
  const subscription = plugin ? null : resolveSubscriptionPoolProvider(providerId);
  if (plugin ? plugin.hostProviderId : !subscription || subscription.apiKey) return undefined;
  const percent = readInheritedAutoReservePercent(providerId);
  return percent > 0 ? { percent, autoSwitch: true } : undefined;
}

async function readRoutedReservePolicy(
  sessionId: string,
  providerId: string,
  model: string,
  agentDeviceId?: string,
): Promise<{ percent: number; autoSwitch: boolean } | undefined> {
  const entry = await readModelGroupBindingForDispatch(sessionId);
  if (!entry) return undefined;
  const [, boundProviderId, boundModel, deviceId] = modelGroupCandidateBaseKey(entry.pickedKey).split('\u0000');
  if ((deviceId || undefined) !== agentDeviceId || boundProviderId !== providerId || boundModel !== model) return undefined;
  const config = modelGroupStore.readModelGroupsConfigForSelected();
  const target = modelGroupRouteFor(config, entry.selection, Date.now());
  if (target.outcome !== 'found') return undefined;
  let candidate = target.route.candidates.find(row => modelGroupCandidateKey(row) === entry.pickedKey);
  if (!candidate && agentDeviceId) {
    const catalog = modelGroupStore.readModelGroupSourceCatalog?.() ?? null;
    if (catalog) {
      candidate = augmentRouteWithSameAccountRemoteFailovers(target.route, catalog, config)
        .route.candidates.find(row => modelGroupCandidateKey(row) === entry.pickedKey);
    }
  }
  if (!candidate) return undefined;
  return {
    percent: candidateReservePercent(target.route, candidate),
    autoSwitch: modelGroupAutoSwitchFor(config, entry.selection),
  };
}

export async function readModelGroupReserveForDispatch(
  sessionId: string,
  providerId: string,
  model: string,
  agentDeviceId?: string,
): Promise<number | undefined> {
  return (await readModelGroupReservePolicyForDispatch(sessionId, providerId, model, agentDeviceId))?.percent;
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
    dispatchIndex = { key: cacheKey(file), state: Promise.resolve(cloneState(nextState)) };
    syncCache = { key: cacheKey(file), state: nextState };
    invalidateSyncBatchKey(MODEL_GROUP_BINDINGS_BATCH_KEY);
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
  options: {
    taskEffort?: boolean;
    taskEffortLevel?: string;
    completeAlignment?: ModelGroupPendingAlignment;
    preserveAlignment?: ModelGroupPendingAlignment;
    manualChoiceRevision?: string;
  } = {},
): boolean {
  const file = filePath();
  if (!file || !validSessionId(sessionId)) return false;
  const state = readFrom(file);
  if (!state) return false;
  const previous = state.bindings.get(sessionId);
  const sameRoute = !!previous && sameModelGroupSelection(previous.selection, selection);
  const completed = options.completeAlignment;
  if (completed && (!sameRoute || previous?.alignment?.id !== completed.id
    || previous.alignment.targetKey !== completed.targetKey)) return false;
  const preserve = options.preserveAlignment;
  if (preserve && (!sameRoute || previous?.alignment?.id !== preserve.id
    || previous.alignment.targetKey !== preserve.targetKey)) return false;
  const alignment = completed ? undefined
    : !sameRoute ? undefined
      : previous?.pickedKey === pickedKey ? previous.alignment : preserve;
  const alignedAt = completed ? now : previous?.alignedAt;
  const keepTaskEffort = options.taskEffort ?? (sameRoute && !!previous?.taskEffort);
  const nextTaskEffortLevel = keepTaskEffort
    ? (sanitizeTaskEffortLevel(options.taskEffortLevel) ?? (sameRoute ? previous?.taskEffortLevel : undefined))
    : undefined;
  const entry = binding({
    selection,
    pickedKey,
    at: now,
    manualChoiceRevision: options.manualChoiceRevision,
    alignment,
    alignedAt,
    ...(sameRoute && previous?.undoneAlignmentId ? { undoneAlignmentId: previous.undoneAlignmentId } : {}),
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

export function markModelGroupRecoveryTarget(sessionId: string, targetKey: string): boolean {
  const file = filePath();
  if (!file || !validSessionId(sessionId) || !targetKey || targetKey.length > PICKED_KEY_MAX) return false;
  const state = readFrom(file);
  if (!state) return false;
  const current = state.bindings.get(sessionId);
  if (!current) return false;
  if (current.recoveryTargetKey === targetKey) return true;
  const next = binding({ ...current, recoveryTargetKey: targetKey });
  if (!next) return false;
  state.bindings.set(sessionId, next);
  if (!writeTo(file, state)) return false;
  notifyBindingChanged(sessionId);
  return true;
}

export function clearModelGroupRecoveryTarget(sessionId: string): boolean {
  const file = filePath();
  if (!file || !validSessionId(sessionId)) return false;
  const state = readFrom(file);
  if (!state) return false;
  const current = state.bindings.get(sessionId);
  if (!current) return false;
  if (!current.recoveryTargetKey) return true;
  const { recoveryTargetKey: _removed, ...rest } = current;
  const next = binding(rest);
  if (!next) return false;
  state.bindings.set(sessionId, next);
  if (!writeTo(file, state)) return false;
  notifyBindingChanged(sessionId);
  return true;
}

export function setModelGroupAlignment(
  moves: readonly { sessionId: string; from: ModelGroupSessionBinding; alignment: ModelGroupPendingAlignment }[],
): boolean {
  const file = filePath();
  if (!file) return false;
  const state = readFrom(file, { repair: false });
  if (!state) return false;
  for (const move of moves) {
    const current = state.bindings.get(move.sessionId);
    if (!current || current.at !== move.from.at || current.pickedKey !== move.from.pickedKey || current.alignment
      || current.undoneAlignmentId !== move.from.undoneAlignmentId
      || !sameModelGroupSelection(current.selection, move.from.selection)) return false;
    const next = binding({ ...current, alignment: move.alignment });
    if (!next?.alignment) return false;
    state.bindings.set(move.sessionId, next);
  }
  if (!moves.length) return true;
  if (!writeTo(file, state)) return false;
  for (const move of moves) notifyBindingChanged(move.sessionId);
  return true;
}

const applyingAlignments = new Map<string, ModelGroupPendingAlignment>();

function alignmentClaimKey(file: string, sessionId: string): string {
  return `${file}\u0000${sessionId}`;
}

export function claimModelGroupAlignment(sessionId: string, expected: ModelGroupPendingAlignment): (() => void) | null {
  const file = filePath();
  if (!file) return null;
  const current = readFrom(file, { repair: false })?.bindings.get(sessionId)?.alignment;
  const key = alignmentClaimKey(file, sessionId);
  if (current?.id !== expected.id || current.targetKey !== expected.targetKey || applyingAlignments.has(key)) return null;
  applyingAlignments.set(key, expected);
  return () => { applyingAlignments.delete(key); };
}

function clearAlignments(routeId: string, matches: (sessionId: string, id: string) => boolean): string[] {
  const file = filePath();
  if (!file) return [];
  const state = readFrom(file, { repair: false });
  if (!state) return [];
  const cleared: string[] = [];
  for (const [key, entry] of state.bindings) {
    const { alignment, ...next } = entry;
    if (alignment?.routeId !== routeId || !matches(key, alignment.id)
      || applyingAlignments.get(alignmentClaimKey(file, key))?.id === alignment.id) continue;
    state.bindings.set(key, { ...next, undoneAlignmentId: alignment.id });
    cleared.push(key);
  }
  if (!cleared.length || !writeTo(file, state)) return [];
  for (const key of cleared) notifyBindingChanged(key);
  return cleared;
}

export function clearModelGroupAlignments(routeId: string, id: string, sessionId?: string): number {
  return clearAlignments(routeId, (key, planId) => planId === id && (!sessionId || key === sessionId)).length;
}

export function expireModelGroupAlignments(routeId: string, expired: ReadonlyMap<string, string>): string[] {
  if (!expired.size) return [];
  return clearAlignments(routeId, (key, planId) => expired.get(key) === planId);
}

export function cancelPendingModelGroupAlignment(sessionId: string): void {
  const alignment = readModelGroupSessionBinding(sessionId, { repair: false })?.alignment;
  if (alignment) clearModelGroupAlignments(alignment.routeId, alignment.id, sessionId);
}

export function markModelGroupSessionTaskEffort(sessionId: string, effort?: string): boolean {
  const file = filePath();
  if (!file || !validSessionId(sessionId)) return false;
  const state = readFrom(file);
  if (!state) return false;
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

export function linkModelGroupManualChoice(sessionId: string, pickedKey: string, revision: string): boolean {
  const file = filePath();
  if (!file || !validSessionId(sessionId)) return false;
  const state = readFrom(file);
  if (!state) return false;
  const current = state.bindings.get(sessionId);
  if (current?.pickedKey !== pickedKey || current.manualChoiceRevision === revision) return false;
  const next = binding({ ...current, manualChoiceRevision: revision });
  if (!next) return false;
  state.bindings.set(sessionId, next);
  return writeTo(file, state);
}

export function unbindModelGroupSession(
  sessionId: string,
  now: number = Date.now(),
  options?: { pendingChoiceChanged?: boolean; throwOnFailure?: boolean },
): boolean {
  const result = persistDetachedSession(sessionId, now, options?.pendingChoiceChanged === true);
  if (result === 'failed' && options?.throwOnFailure) throwIpcError('PRECONDITION_FAILED', 'The route could not be detached');
  return result === 'removed';
}

function persistDetachedSession(sessionId: string, now: number, pendingChoiceChanged = false): 'failed' | 'removed' | 'detached' {
  const file = filePath();
  if (!file || !validSessionId(sessionId)) return 'failed';
  const state = readFrom(file);
  if (!state) return 'failed';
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

export function persistAppliedModelGroupBinding(sessionId: string, binding: AppliedModelGroupBinding | null, manualChoiceRevision?: string): void {
  const now = Date.now();
  const saved = binding
    ? bindModelGroupSession(sessionId, binding.selection, binding.pickedKey, now, { ...binding.options, manualChoiceRevision })
    : persistDetachedSession(sessionId, now) !== 'failed';
  if (!saved) throwIpcError('PRECONDITION_FAILED', 'The selected route could not be saved');
}

export function clearModelGroupSessionState(sessionId: string): void {
  const file = filePath();
  if (!file || !validSessionId(sessionId)) return;
  const state = readFrom(file);
  if (!state) return;
  const removedBinding = state.bindings.delete(sessionId);
  const removedDetached = state.detached.delete(sessionId);
  if (!removedBinding && !removedDetached) return;
  writeTo(file, state);
  notifyBindingChanged(sessionId);
}

function cachedState(file: string): BindingsState | null {
  const key = cacheKey(file);
  if (syncCache?.key === key) return syncCache.state;
  const state = readFrom(file);
  if (state) syncCache = { key, state };
  return state;
}

export function isModelGroupSessionDetached(sessionId: string): boolean {
  const file = filePath();
  if (!file || !validSessionId(sessionId)) return false;
  return cachedState(file)?.detached.has(sessionId) ?? false;
}

export function readModelGroupSessionBinding(sessionId: string, { repair = true }: { repair?: boolean } = {}): ModelGroupSessionBinding | null {
  const file = filePath();
  if (!file || !validSessionId(sessionId)) return null;
  const state = readFrom(file, { repair });
  if (!state) return null;
  if (repair) {
    syncCache = { key: cacheKey(file), state };
    invalidateSyncBatchKey(MODEL_GROUP_BINDINGS_BATCH_KEY);
  }
  return state.bindings.get(sessionId) ?? null;
}

function currentBindingsMap(): Bindings | null {
  const file = filePath();
  if (!file) return null;
  return cachedState(file)?.bindings ?? null;
}

export function peekModelGroupSessionBinding(sessionId: string): ModelGroupSessionBinding | null {
  if (!validSessionId(sessionId)) return null;
  const bindings = readInSyncBatch(MODEL_GROUP_BINDINGS_BATCH_KEY, currentBindingsMap);
  return bindings?.get(sessionId) ?? null;
}

export interface ModelGroupSessionTarget {
  status?: string;
  sdkSessionId?: string | null;
  remoteHostId?: string | null;
  agentKind?: string | null;
  providerId?: string | null;
  model?: string | null;
  agentDeviceId?: string | null;
  accountId?: string | null;
}

export interface PendingModelGroupTarget extends ModelGroupSessionTarget {
  pickedKey?: string | null;
  manualChoiceRevision?: string;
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

export function isModelGroupSessionBound(
  sessionId: string,
  groupId?: string,
  route?: ModelGroupSessionTarget,
): boolean {
  const entry = peekModelGroupSessionBinding(sessionId);
  if (!entry) return false;
  if (groupId && (entry.selection.type !== 'route' || entry.selection.id !== groupId)) return false;
  return !route || (!entry.selection.deviceId && targetMatchesPickedKey(entry.pickedKey, route));
}

export function readModelGroupSessionBindingRevision(sessionId: string): string | undefined {
  const entry = peekModelGroupSessionBinding(sessionId);
  return entry ? JSON.stringify([entry.at, entry.selection, entry.pickedKey]) : undefined;
}

export type ScheduledBaselineModelGroupState =
  | { active: false }
  | { active: true; selection: ModelGroupSelection | null };

export function readScheduledBaselineModelGroupState(
  scheduledModelBaseline: string | null | undefined,
): ScheduledBaselineModelGroupState {
  const baseline = parseScheduledModelBaseline(scheduledModelBaseline);
  if (!baseline || baseline.pendingBotProfileVersion) return { active: false };
  return {
    active: true,
    selection: baseline.modelGroupId ? { type: 'route', id: baseline.modelGroupId } : null,
  };
}

export async function readActiveModelGroupBindingForDispatch(
  sessionId: string,
  target: ModelGroupSessionTarget,
): Promise<ModelGroupSessionBinding | null> {
  const entry = await readModelGroupBindingForDispatch(sessionId);
  return entry && targetMatchesPickedKey(entry.pickedKey, target) ? entry : null;
}

export async function readRecordedModelGroupSelection(
  sessionId: string,
  target: ModelGroupSessionTarget & { scheduledModelBaseline?: string | null },
): Promise<ModelGroupSelection | null> {
  if (!target.providerId || !target.model || readScheduledBaselineModelGroupState(target.scheduledModelBaseline).active) return null;
  return (await readModelGroupBindingForDispatch(sessionId))?.selection ?? null;
}

export function matchingModelGroupBinding(
  sessionId: string,
  target?: ModelGroupSessionTarget | null,
  pickedKey?: string,
): AppliedModelGroupBinding | null {
  const entry = peekModelGroupSessionBinding(sessionId);
  if (!entry || (pickedKey !== undefined && entry.pickedKey !== pickedKey)
    || !targetMatchesPickedKey(entry.pickedKey, target)) return null;
  return {
    selection: entry.selection, pickedKey: entry.pickedKey,
    ...(entry.taskEffort ? { options: { taskEffort: true, taskEffortLevel: entry.taskEffortLevel } } : {}),
  };
}

export function projectModelGroupSessionBinding(params: {
  binding: ModelGroupSessionBinding | null;
  config: ModelGroupsConfig;
  current?: ModelGroupSessionTarget | null;
  pending?: PendingModelGroupTarget | null;
  readTaskAccount: (providerId: string) => string | undefined;
  deferredRoute?: ModelGroupSelection;
  deferredEffort?: string;
  deferredFastMode?: boolean | 'ultrafast';
  includeAlignment?: boolean;
  includeRemoteAlignmentTarget?: boolean;
}): ModelGroupSessionBindingView | null {
  const { binding: entry, config, current, pending, deferredRoute, deferredEffort, deferredFastMode } = params;
  const selection = deferredRoute ?? entry?.selection;
  if (!selection) return null;
  const route = findModelGroupRoute(config, selection);
  if (!route) return null;
  const matchedCurrent = entry !== null && targetMatchesPickedKey(entry.pickedKey, current);
  const currentRoute = deferredRoute && matchedCurrent ? findModelGroupRoute(config, entry?.selection) : route;
  const recordedAccountId = entry && matchedCurrent && currentRoute?.parent
    ? modelGroupCandidateAccountId(entry.pickedKey) : undefined;
  const currentAccountId = recordedAccountId && current?.providerId && !current.agentDeviceId
    ? params.readTaskAccount(current.providerId) ?? recordedAccountId
    : recordedAccountId;
  const currentAccountFields = currentAccountId ? { currentAccountId } : {};
  if (deferredRoute) {
    const cleanDeferredEffort = sanitizeTaskEffortLevel(deferredEffort);
    return {
      selection, routeName: route.parent?.name ?? route.name,
      ...(route.parent ? { parentId: route.parent.id, parentName: route.parent.name, isSourceRoute: true as const } : {}),
      autoSwitch: modelGroupAutoSwitchOn(route), pendingSwitch: true,
      ...(entry && matchedCurrent && currentRoute ? { currentSelection: entry.selection } : {}),
      ...currentAccountFields,
      ...(cleanDeferredEffort ? { deferredEffort: cleanDeferredEffort } : {}),
      ...(deferredFastMode === true || deferredFastMode === 'ultrafast' ? { deferredFastMode } : {}),
    };
  }
  if (!entry) return null;
  const taskEffortFields = {
    ...(entry.taskEffort ? { taskEffort: true as const } : {}),
    ...(entry.taskEffort && entry.taskEffortLevel ? { taskEffortLevel: entry.taskEffortLevel } : {}),
  };
  if (pending) {
    if (pending.pickedKey !== undefined && pending.pickedKey !== entry.pickedKey) return null;
    if (!targetMatchesPickedKey(entry.pickedKey, {
      ...pending,
      agentDeviceId: pending.agentDeviceId === undefined ? current?.agentDeviceId : pending.agentDeviceId,
    })) return null;
    const pendingAccountId = !matchedCurrent ? modelGroupCandidateAccountId(entry.pickedKey) : undefined;
    return {
      selection: entry.selection,
      routeName: route.parent?.name ?? route.name,
      ...(route.parent ? { parentId: route.parent.id, parentName: route.parent.name, isSourceRoute: true as const } : {}),
      autoSwitch: modelGroupAutoSwitchOn(route),
      ...(!matchedCurrent ? { pendingSwitch: true as const } : {}),
      ...(pendingAccountId ? { pendingAccountId } : {}),
      ...currentAccountFields,
      ...taskEffortFields,
    };
  }
  if (!matchedCurrent) return null;
  const now = Date.now();
  const planned = params.includeAlignment !== false && entry.alignment && !current?.remoteHostId
    && !modelGroupAlignmentExpired(entry.alignment, now)
    ? modelGroupAlignmentTarget(config, entry.selection, entry.alignment.targetKey, now) : null;
  return {
    selection: entry.selection,
    routeName: route.parent?.name ?? route.name,
    ...(route.parent ? { parentId: route.parent.id, parentName: route.parent.name, isSourceRoute: true as const } : {}),
    autoSwitch: modelGroupAutoSwitchOn(route),
    ...(planned && (!planned.agentDeviceId || params.includeRemoteAlignmentTarget) ? { alignmentTarget: {
      agentKind: planned.agentKind, providerId: planned.providerId, model: planned.model,
      ...(planned.accountId ? { accountId: planned.accountId } : {}),
      ...(planned.agentDeviceId ? { agentDeviceId: planned.agentDeviceId } : {}),
    } } : {}),
    ...currentAccountFields,
    ...taskEffortFields,
  };
}

export function projectModelGroupSessionListBinding(
  params: Parameters<typeof projectModelGroupSessionBinding>[0] & { deferredManual?: boolean },
): ModelGroupSessionListBindingView {
  const modelGroupBinding = params.deferredManual ? null : projectModelGroupSessionBinding(params);
  const showCurrent = !!modelGroupBinding?.currentSelection || (!modelGroupBinding && (params.deferredManual || params.pending));
  const current = showCurrent
    ? projectModelGroupSessionBinding({ ...params, pending: null, deferredRoute: undefined, includeAlignment: false })
    : null;
  return {
    modelGroupBinding,
    modelGroupCurrentBinding: current ? {
      currentSelection: current.selection,
      ...(current.parentId ? { parentId: current.parentId } : {}),
      ...(current.currentAccountId ? { currentAccountId: current.currentAccountId } : {}),
    } : null,
  };
}
