import type { PeerAppUpdateIdleWait } from '@cindy/device-link';

export type UpdateQueueWait = PeerAppUpdateIdleWait;

export type UpdateQueueStep =
  | 'queued'
  | 'waiting'
  | 'downloading'
  | 'relaunching'
  | 'updating'
  | 'reconnecting'
  | 'done'
  | 'failed';

export type UpdateQueueFailure = 'download' | 'unchanged' | 'same' | 'rollback' | 'lost' | 'check' | 'manual';

export interface UpdateQueueTarget {
  id: string;
  cloudId?: string;
  from: string | null;
  to: string | null;
}

export interface UpdateQueueItem extends UpdateQueueTarget {
  step: UpdateQueueStep;
  since: number;
  waitingFor?: UpdateQueueWait;
  tasks?: number;
  onTarget?: true;
  asked?: true;
  now?: number;
  force?: true;
  reason?: UpdateQueueFailure;
  passed?: true;
  unreachable?: true;
  operationId?: string;
}

export interface UpdateQueueSelf {
  from: string;
  to: string | null;
  idle?: true;
  done?: true;
}

export interface UpdateQueueState {
  version: 1;
  startedAt: number;
  on: boolean;
  proven: readonly string[];
  items: readonly UpdateQueueItem[];
  skipped: readonly string[];
  cancels: Readonly<Record<string, number>>;
  self: UpdateQueueSelf | null;
}

export const UPDATE_QUEUE_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
export const UPDATE_QUEUE_DONE_TTL_MS = 24 * 60 * 60_000;
export const UPDATE_QUEUE_FAILED_TTL_MS = 7 * 24 * 60 * 60_000;
export const UPDATE_QUEUE_CANCEL_TTL_MS = 7 * 24 * 60 * 60_000;
export const UPDATE_NOW_VALID_MS = 2 * 60_000;
const MAX_PROVEN_VERSIONS = 16;

const STEPS: ReadonlySet<string> = new Set<UpdateQueueStep>([
  'queued', 'waiting', 'downloading', 'relaunching', 'updating', 'reconnecting', 'done', 'failed',
]);
const MOVING_STEPS: ReadonlySet<string> = new Set<UpdateQueueStep>([
  'downloading', 'relaunching', 'updating', 'reconnecting',
]);
const WAITS: ReadonlySet<string> = new Set<UpdateQueueWait>(['tasks', 'remote', 'person', 'unknown']);
const FAILURES: ReadonlySet<string> = new Set<UpdateQueueFailure>([
  'download', 'unchanged', 'same', 'rollback', 'lost', 'check', 'manual',
]);

export const isMovingItem = (item: Pick<UpdateQueueItem, 'step'>): boolean => MOVING_STEPS.has(item.step);
export const isOpenItem = (item: Pick<UpdateQueueItem, 'step'>): boolean =>
  item.step === 'queued' || item.step === 'waiting';
export const isLostItem = (item: Pick<UpdateQueueItem, 'step' | 'reason'>): boolean =>
  item.step === 'failed' && item.reason === 'lost';
export const isAwayWithRequest = (item: Pick<UpdateQueueItem, 'step' | 'onTarget'>): boolean =>
  item.step === 'reconnecting' && item.onTarget === true;

export const wantsUpdateNow = (item: Pick<UpdateQueueItem, 'now'>, at: number): boolean =>
  item.now !== undefined && Math.abs(at - item.now) < UPDATE_NOW_VALID_MS;

export function isProvenItem(state: UpdateQueueState, item: Pick<UpdateQueueItem, 'cloudId' | 'to'>): boolean {
  if (item.cloudId) return state.proven.length > 0;
  return item.to !== null && state.proven.includes(item.to);
}

export function isTrialRunning(state: UpdateQueueState): boolean {
  return state.items.some((item) =>
    !isProvenItem(state, item) && (isMovingItem(item) || (item.asked === true && item.onTarget === true)));
}

export function isQueueHalted(state: UpdateQueueState): boolean {
  return state.on && state.items.some((item) => isLostItem(item) && !item.passed && !isProvenItem(state, item));
}

export type UpdateQueueNews = 'none' | 'busy' | 'halted' | 'failed' | 'last' | 'done';

export function queueNews(state: UpdateQueueState | null, isWithinReach: (id: string) => boolean): UpdateQueueNews {
  if (!state?.on) return 'none';
  if (isQueueHalted(state)) return 'halted';
  if (state.items.some((item) => isMovingItem(item) || (isOpenItem(item) && isWithinReach(item.id)))) return 'busy';
  if (state.items.some((item) => item.step === 'failed' && item.reason !== 'manual')) return 'failed';
  if (state.self && !state.self.done && !state.self.idle) return 'last';
  return state.items.some((item) => item.step === 'done') ? 'done' : 'none';
}

function queuedItem(target: UpdateQueueTarget, now: number): UpdateQueueItem {
  return {
    id: target.id,
    ...(target.cloudId ? { cloudId: target.cloudId } : {}),
    from: target.from,
    to: target.to,
    step: 'queued',
    since: now,
  };
}

function emptyQueue(now: number): UpdateQueueState {
  return { version: 1, startedAt: now, on: false, proven: [], items: [], skipped: [], cancels: {}, self: null };
}

function withoutCancels(cancels: Readonly<Record<string, number>>, ids: ReadonlySet<string>): Record<string, number> {
  return Object.fromEntries(Object.entries(cancels).filter(([id]) => !ids.has(id)));
}

function cancelsFor(items: readonly UpdateQueueItem[], now: number): Record<string, number> {
  return Object.fromEntries(items.filter((item) => item.asked).map((item) => [item.id, now]));
}

export function normalizeQueue(state: UpdateQueueState): UpdateQueueState | null {
  if (state.items.length > 0 || Object.keys(state.cancels).length > 0) return state;
  return state.on && state.self && !state.self.done && !state.self.idle ? state : null;
}

export function patchQueueItem(
  state: UpdateQueueState,
  id: string,
  patch: Partial<Omit<UpdateQueueItem, 'id'>>,
): UpdateQueueState {
  const index = state.items.findIndex((item) => item.id === id);
  if (index < 0) return state;
  const current = state.items[index]!;
  const next = { ...current, ...patch };
  for (const key of Object.keys(next) as (keyof UpdateQueueItem)[]) {
    if (next[key] === undefined) delete next[key];
  }
  const keys = new Set([...Object.keys(current), ...Object.keys(next)]) as Set<keyof UpdateQueueItem>;
  if ([...keys].every((key) => current[key] === next[key])) return state;
  const items = state.items.slice();
  items[index] = next;
  return { ...state, items };
}

export function startQueue(
  previous: UpdateQueueState | null,
  run: { targets: readonly UpdateQueueTarget[]; self: { from: string; to: string | null } | null },
  now: number,
): UpdateQueueState {
  const kept = previous?.items.filter(isMovingItem) ?? [];
  const keptIds = new Set(kept.map((item) => item.id));
  const added = run.targets.filter((target) => !keptIds.has(target.id));
  const replaced = previous?.items.filter((item) => !keptIds.has(item.id)) ?? [];
  return {
    ...emptyQueue(now),
    on: true,
    items: [...kept, ...added.map((target) => queuedItem(target, now))],
    cancels: { ...previous?.cancels, ...cancelsFor(replaced, now) },
    self: run.self ? { from: run.self.from, to: run.self.to } : null,
  };
}

export function updateQueueTargetNow(
  previous: UpdateQueueState | null,
  target: UpdateQueueTarget,
  options: { force?: boolean },
  now: number,
): UpdateQueueState {
  const base = previous ?? emptyQueue(now);
  const existing = base.items.find((item) => item.id === target.id);
  if (existing && isMovingItem(existing)) return base;
  const item: UpdateQueueItem = {
    ...queuedItem(target, now),
    ...(existing?.asked ? { asked: true as const } : {}),
    now,
    ...(options.force ? { force: true as const } : {}),
  };
  return {
    ...base,
    items: existing
      ? base.items.map((candidate) => (candidate.id === target.id ? item : candidate))
      : [...base.items, item],
    skipped: base.skipped.filter((id) => id !== target.id),
  };
}

export function retryQueueItems(state: UpdateQueueState, ids: readonly string[], now: number): UpdateQueueState {
  const retried = ids.reduce((next, id) => {
    const item = next.items.find((candidate) => candidate.id === id);
    if (item?.step !== 'failed') return next;
    const again = { since: now, reason: undefined, passed: undefined, unreachable: undefined, operationId: undefined };
    if (isLostItem(item)) return patchQueueItem(next, id, { ...again, step: 'reconnecting' });
    const cancels = { ...next.cancels, ...cancelsFor([item], now) };
    return patchQueueItem({ ...next, cancels }, id, { ...again, step: 'queued', asked: undefined });
  }, state);
  const isWaitingAgain = retried.items.some((item) => ids.includes(item.id) && isOpenItem(item));
  return state.on || !isWaitingAgain ? retried : { ...retried, on: true, startedAt: now, proven: [], skipped: [] };
}

export function continueQueueWithoutLost(state: UpdateQueueState): UpdateQueueState {
  return state.items.filter(isLostItem).reduce(
    (next, item) => patchQueueItem(next, item.id, { passed: true }),
    state,
  );
}

export function skipQueueItems(
  state: UpdateQueueState,
  ids: readonly string[],
  now: number,
): UpdateQueueState | null {
  const removing = new Set(ids);
  const removed = state.items.filter((item) => removing.has(item.id) && !isMovingItem(item));
  if (removed.length === 0) return state;
  const removedIds = new Set(removed.map((item) => item.id));
  return normalizeQueue({
    ...state,
    items: state.items.filter((item) => !removedIds.has(item.id)),
    skipped: state.on ? [...state.skipped, ...removedIds] : state.skipped,
    cancels: { ...state.cancels, ...cancelsFor(removed, now) },
  });
}

export function stopQueue(state: UpdateQueueState, now: number): UpdateQueueState | null {
  const willFinish = (item: UpdateQueueItem) => isMovingItem(item) && !isAwayWithRequest(item);
  const dropped = state.items.filter((item) => !willFinish(item));
  return normalizeQueue({
    ...state,
    on: false,
    items: state.items.filter(willFinish),
    skipped: [],
    cancels: { ...state.cancels, ...cancelsFor(dropped, now) },
    self: null,
  });
}

export function declineQueueItem(state: UpdateQueueState, id: string): UpdateQueueState | null {
  if (!state.items.some((item) => item.id === id)) return state;
  return normalizeQueue({
    ...state,
    items: state.items.filter((item) => item.id !== id),
    skipped: state.on ? [...state.skipped, id] : state.skipped,
    cancels: withoutCancels(state.cancels, new Set([id])),
  });
}

export function failQueueItem(
  state: UpdateQueueState,
  id: string,
  reason: UpdateQueueFailure,
  now: number,
): UpdateQueueState {
  return patchQueueItem(state, id, {
    step: 'failed',
    reason,
    since: now,
    waitingFor: undefined,
    tasks: undefined,
    onTarget: undefined,
    now: undefined,
    force: undefined,
    operationId: undefined,
  });
}

export function dismissFinishedQueueItems(state: UpdateQueueState): UpdateQueueState | null {
  const self = state.self?.done || state.self?.idle ? null : state.self;
  const items = state.items.filter((item) => item.step !== 'done');
  if (items.length === state.items.length && self === state.self) return state;
  return normalizeQueue({ ...state, items, self });
}

export function deferQueueSelf(state: UpdateQueueState): UpdateQueueState | null {
  return state.self ? normalizeQueue({ ...state, self: { ...state.self, idle: true } }) : state;
}

export function settleQueueCancel(state: UpdateQueueState, id: string): UpdateQueueState | null {
  if (!(id in state.cancels)) return state;
  return normalizeQueue({ ...state, cancels: withoutCancels(state.cancels, new Set([id])) });
}

export function dropQueueItem(state: UpdateQueueState, id: string): UpdateQueueState | null {
  if (!state.items.some((item) => item.id === id)) return state;
  return normalizeQueue({ ...state, items: state.items.filter((item) => item.id !== id) });
}

export function finishQueueItem(
  state: UpdateQueueState,
  id: string,
  version: string | null,
  now: number,
): UpdateQueueState | null {
  const item = state.items.find((candidate) => candidate.id === id);
  if (!item || item.step === 'done') return state;
  const cancels = withoutCancels(state.cancels, new Set([id]));
  if (!state.on) return dropQueueItem({ ...state, cancels }, id);
  const updatedByQueue = isMovingItem(item) || isLostItem(item) || item.asked === true || item.onTarget === true;
  const onlyCloud = state.items.every((candidate) => candidate.cloudId);
  const reached = version ?? item.to;
  const isNewProof = reached !== null
    && updatedByQueue
    && (!item.cloudId || onlyCloud)
    && !state.proven.includes(reached);
  const finished: UpdateQueueItem = { ...queuedItem({ ...item, to: reached }, now), step: 'done' };
  return {
    ...state,
    cancels,
    proven: isNewProof ? [...state.proven, reached].slice(-MAX_PROVEN_VERSIONS) : state.proven,
    items: state.items.map((candidate) => (candidate.id === id ? finished : candidate)),
  };
}

export function expireQueue(state: UpdateQueueState, now: number): UpdateQueueState | null {
  if (now - state.startedAt > UPDATE_QUEUE_MAX_AGE_MS) return null;
  const items = state.items.filter((item) => {
    if (item.step === 'done') return now - item.since <= UPDATE_QUEUE_DONE_TTL_MS;
    if (item.step === 'failed') return now - item.since <= UPDATE_QUEUE_FAILED_TTL_MS;
    return true;
  });
  const cancels = Object.entries(state.cancels).filter(([, at]) => now - at <= UPDATE_QUEUE_CANCEL_TTL_MS);
  if (items.length === state.items.length && cancels.length === Object.keys(state.cancels).length) return state;
  return normalizeQueue({
    ...state,
    items,
    cancels: Object.fromEntries(cancels),
    self: items.length > 0 ? state.self : null,
  });
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256;
const nullableText = (value: unknown): value is string | null => value === null || text(value);
const moment = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

function parseItem(value: unknown): UpdateQueueItem | null {
  const root = record(value);
  if (!root || !text(root.id) || !nullableText(root.from) || !nullableText(root.to)) return null;
  if (typeof root.step !== 'string' || !STEPS.has(root.step) || !moment(root.since)) return null;
  const step = root.step as UpdateQueueStep;
  const reason = typeof root.reason === 'string' && FAILURES.has(root.reason)
    ? (root.reason as UpdateQueueFailure)
    : undefined;
  if (step === 'failed' && !reason) return null;
  const waitingFor = typeof root.waitingFor === 'string' && WAITS.has(root.waitingFor)
    ? (root.waitingFor as UpdateQueueWait)
    : undefined;
  return {
    id: root.id,
    ...(text(root.cloudId) ? { cloudId: root.cloudId } : {}),
    from: root.from,
    to: root.to,
    step,
    since: root.since,
    ...(waitingFor ? { waitingFor } : {}),
    ...(typeof root.tasks === 'number' && Number.isInteger(root.tasks) && root.tasks > 0 ? { tasks: root.tasks } : {}),
    ...(root.onTarget === true ? { onTarget: true as const } : {}),
    ...(root.asked === true ? { asked: true as const } : {}),
    ...(moment(root.now) ? { now: root.now } : {}),
    ...(root.force === true ? { force: true as const } : {}),
    ...(step === 'failed' && reason ? { reason } : {}),
    ...(root.passed === true ? { passed: true as const } : {}),
    ...(root.unreachable === true ? { unreachable: true as const } : {}),
    ...(text(root.operationId) ? { operationId: root.operationId } : {}),
  };
}

export function parseUpdateQueue(raw: string | null): UpdateQueueState | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const root = record(value);
  if (!root || root.version !== 1 || !moment(root.startedAt) || !Array.isArray(root.items)) return null;
  const items = root.items.map(parseItem).filter((item): item is UpdateQueueItem => item !== null);
  const self = record(root.self);
  return normalizeQueue({
    version: 1,
    startedAt: root.startedAt,
    on: root.on === true,
    proven: Array.isArray(root.proven) ? root.proven.filter(text).slice(-MAX_PROVEN_VERSIONS) : [],
    items: items.filter((item, index) => items.findIndex((other) => other.id === item.id) === index),
    skipped: Array.isArray(root.skipped) ? root.skipped.filter(text) : [],
    cancels: Object.fromEntries(
      Object.entries(record(root.cancels) ?? {}).filter((entry): entry is [string, number] => moment(entry[1])),
    ),
    self: self && text(self.from) && nullableText(self.to)
      ? {
          from: self.from,
          to: self.to,
          ...(self.idle === true ? { idle: true as const } : {}),
          ...(self.done === true ? { done: true as const } : {}),
        }
      : null,
  });
}
