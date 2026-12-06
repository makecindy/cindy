/**
 * 哪个任务是经哪条路线建的：<userData>/owners/<账号>/model-group-session-bindings.json，
 * `{ bindings: { [任务 id]: { selection, pickedKey, at } } }`，最多保留最新的 MODEL_GROUP_SESSION_BINDINGS_MAX 条。
 * 只记组的 id 与选中的候选(引擎 + 供应商连接 ID + 模型，以及不在本机时的运行位置)，不记消息、任务标题、账号或凭证。
 * 账号作用域未提交时不读不写；文件坏了按没有记录处理，下次写入覆盖。旧版经模式建的记录读取时丢弃。
 * 用途：任务撞上配额时，提示「换到同一条路线里的下一个来源继续」(model-groups.md §6.1)。
 */
import { readFile } from 'node:fs/promises';
import {
  findModelGroupRoute,
  MODEL_GROUP_LIMITS,
  modelGroupAutoSwitchOn,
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
} from '../../shared/modelGroups.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createLogger } from '../logger.js';
import { activeDataOwnerId, ownerScopedPath } from '../ownerContext.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

const log = createLogger('model-group-session-bindings');

const FILE_NAME = 'model-group-session-bindings.json';
export const MODEL_GROUP_SESSION_BINDINGS_MAX = 2000;
const SESSION_ID_MAX = 256;
/** 候选键 = 引擎、供应商连接 ID、模型，加上可选运行位置或本机账号槽位后缀；各段上限与配置相同。 */
const PICKED_KEY_MAX = MODEL_GROUP_LIMITS.field * 4 + 32;

export interface AppliedModelGroupBinding {
  selection: ModelGroupSelection;
  pickedKey: string;
  options?: { taskEffort: boolean; taskEffortLevel?: string };
}

export interface ModelGroupSessionBinding {
  selection: ModelGroupSelection;
  /** 当前用着的候选：modelGroupCandidateKey。 */
  pickedKey: string;
  at: number;
  /**
   * 推理强度按任务自己的(新建或任务中手动调过，2026-11-29 / 2026-12-02 用户裁决「只改这一个任务」)：
   * 之后每轮换来源都沿用用户手动指定的目标档位（不支持时就近钳位），不退回来源 / 路由的推理强度。
   * 换到同一条路由的另一个来源时保留；改选别的路由、重选同一路由恢复默认或解除托管时清掉。
   */
  taskEffort?: true;
  /** 用户在本任务中手动选定的目标推理强度；连续跨源（经低档或无档模型再切回高档模型）时仍可恢复原意图。 */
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

// Keep the current owner's bounded index. An in-flight read is shared by dispatches.
// Windows may have only the backup after an interrupted atomic replacement.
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

/** 任务此刻经智能路由选中的本机账号槽位：记下的候选带账号、在本机、供应商相同时返回账号 id。 */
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

export function sameModelGroupSelection(a: ModelGroupSelection, b: ModelGroupSelection): boolean {
  return a.type === b.type && a.id === b.id && (a.deviceId ?? null) === (b.deviceId ?? null);
}

/** 记下(或改写)这个任务来自哪个组、现在用着哪个候选。写盘失败只记日志。 */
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
  // 没说的时候沿用：同一条路由换来源(每轮选路、出错接替)不丢「按任务自己的推理强度」及手动目标档位；
  // 显式 taskEffort: false 时清掉（例如用户重选同一路由恢复默认）。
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

/**
 * 用户在托管中的任务里自己调了推理强度(输入框胶囊 / 面板行尾)：记下「按任务自己的推理强度」以及手动选定的目标档位，
 * 之后换来源沿用它（不支持时就近钳位，2026-11-29 / 2026-12-02 裁决）。没有托管绑定或无需更新时返回 false。
 */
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

/** 解除任务的智能路由托管绑定(保留当前模型，不再自动换源)；同时记下解除标记，避免伙伴会话回落主槽重新接管。 */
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

/** Throw on write failure so the runtime's applied receipt remains available for retry. */
export function persistAppliedModelGroupBinding(sessionId: string, binding: AppliedModelGroupBinding | null): void {
  const now = Date.now();
  const saved = binding
    ? bindModelGroupSession(sessionId, binding.selection, binding.pickedKey, now, binding.options)
    : persistDetachedSession(sessionId, now) !== 'failed';
  if (!saved) throwIpcError('PRECONDITION_FAILED', 'The selected route could not be saved');
}

/** 归档或删除任务时彻底清理托管绑定与解除标记，避免终态任务占用槽位。 */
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

/** 供会话投影同步读取缓存中的任务托管绑定，避免高频读取重复碰磁盘。 */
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
  /** Explicit route pick, direct pick (null), or a system intent (omitted). */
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

/** Dispatch validates the execution route, keeping the full key for account-level recovery. */
export async function readActiveModelGroupBindingForDispatch(
  sessionId: string,
  target: ModelGroupSessionTarget,
): Promise<ModelGroupSessionBinding | null> {
  const entry = await readModelGroupBindingForDispatch(sessionId);
  return entry && targetMatchesPickedKey(entry.pickedKey, target) ? entry : null;
}

/** 当前任务的智能路由绑定是否正是为了切到这个目标（用于发前落地 pending intent 时保留绑定）。 */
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
  // 手动选具体模型时立即退出托管展示，即使它正好是路由当前的模型。
  // 经路由切入其他成员时，发前即显示托管(带 pendingSwitch)。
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
      ...taskEffortFields,
    };
  }
  if (!matchedCurrent) return null;
  return {
    selection: entry.selection,
    routeName: route.parent?.name ?? route.name,
    ...(route.parent ? { parentId: route.parent.id, parentName: route.parent.name, isSourceRoute: true as const } : {}),
    autoSwitch: modelGroupAutoSwitchOn(route),
    ...taskEffortFields,
  };
}
