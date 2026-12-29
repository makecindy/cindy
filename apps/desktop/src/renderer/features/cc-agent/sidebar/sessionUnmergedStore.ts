import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import { createLogger } from '@/lib/logger';
import {
  WORKTREE_UNMERGED_BATCH_LIMIT,
  type WorktreeUnmergedState,
  type WorktreeUnmergedStatusRequest,
  type WorktreeUnmergedStatusResponse,
} from '../../../../shared/worktreeUnmerged';

const log = createLogger('SessionUnmerged');

export const UNMERGED_BATCH_DELAY_MS = 400;
export const UNMERGED_RECHECK_MS = 5 * 60_000;
export const UNMERGED_UNKNOWN_RECHECK_MS = 2 * 60_000;
export const UNMERGED_FOCUS_RECHECK_MS = 60_000;
const MAX_REMEMBERED = 512;

export type UnmergedMarker = 'uncommitted' | 'unmerged';

interface Entry {
  marker: UnmergedMarker | null;
  dueAt: number;
  checkedAt: number;
  refresh: boolean;
  visible: Set<symbol>;
  listeners: Set<() => void>;
}

function readStatus(request: WorktreeUnmergedStatusRequest): Promise<WorktreeUnmergedStatusResponse> | undefined {
  return window.electronAPI?.worktreeUnmergedStatus?.(request);
}

const entries = new Map<string, Entry>();
let timer: number | undefined;
let inFlight = false;
let detach: (() => void) | undefined;

function entryFor(sessionId: string): Entry {
  let entry = entries.get(sessionId);
  if (!entry) {
    entry = { marker: null, dueAt: 0, checkedAt: 0, refresh: false, visible: new Set(), listeners: new Set() };
  }
  entries.delete(sessionId);
  entries.set(sessionId, entry);
  if (entries.size > MAX_REMEMBERED) {
    for (const [id, candidate] of entries) {
      if (entries.size <= MAX_REMEMBERED) break;
      if (!candidate.listeners.size && !candidate.visible.size) entries.delete(id);
    }
  }
  return entry;
}

function hasVisibleEntries(): boolean {
  for (const entry of entries.values()) if (entry.visible.size) return true;
  return false;
}

function isPaused(): boolean {
  return document.visibilityState === 'hidden' || isWindowHidden();
}

function schedule(delay = UNMERGED_BATCH_DELAY_MS): void {
  window.clearTimeout(timer);
  timer = undefined;
  if (inFlight || isPaused()) return;
  let nextDue = Number.POSITIVE_INFINITY;
  for (const entry of entries.values()) if (entry.visible.size) nextDue = Math.min(nextDue, entry.dueAt);
  if (nextDue === Number.POSITIVE_INFINITY) return;
  timer = window.setTimeout(() => {
    timer = undefined;
    void readNextBatch();
  }, Math.max(delay, nextDue - Date.now()));
}

function apply(sessionId: string, state: WorktreeUnmergedState): void {
  const entry = entries.get(sessionId);
  if (!entry) return;
  const now = Date.now();
  entry.checkedAt = now;
  entry.dueAt = now + (state === 'unknown' ? UNMERGED_UNKNOWN_RECHECK_MS : UNMERGED_RECHECK_MS);
  if (state === 'unknown') return;
  const marker = state === 'none' ? null : state;
  if (entry.marker === marker) return;
  entry.marker = marker;
  for (const listener of entry.listeners) listener();
}

async function readNextBatch(): Promise<void> {
  if (inFlight || isPaused()) return;
  const now = Date.now();
  const due = [...entries].filter(([, entry]) => entry.visible.size && entry.dueAt <= now);
  const first = due[0];
  if (!first) return schedule();
  const refresh = first[1].refresh;
  const batch = due.filter(([, entry]) => entry.refresh === refresh).slice(0, WORKTREE_UNMERGED_BATCH_LIMIT);
  const sessionIds = batch.map(([sessionId]) => sessionId);
  const owner = getDataOwnerGeneration();
  inFlight = true;
  for (const [, entry] of batch) {
    entry.refresh = false;
    entry.dueAt = Number.POSITIVE_INFINITY;
  }
  let response: WorktreeUnmergedStatusResponse | undefined;
  try {
    response = await readStatus({ sessionIds, ...(refresh ? { refresh: true } : {}) });
  } catch (error) {
    log.warn('merge status read failed:', error instanceof Error ? error.message : String(error));
  } finally {
    inFlight = false;
  }
  if (isDataOwnerGenerationCurrent(owner)) {
    const states = new Map(response?.items.map(item => [item.sessionId, item.state]));
    for (const [sessionId, entry] of batch) {
      if (entries.get(sessionId) === entry && !entry.refresh) apply(sessionId, states.get(sessionId) ?? 'unknown');
    }
  }
  schedule();
}

function attach(): void {
  if (detach) return;
  const resume = () => {
    const now = Date.now();
    for (const entry of entries.values()) {
      if (entry.dueAt !== Number.POSITIVE_INFINITY && now - entry.checkedAt >= UNMERGED_FOCUS_RECHECK_MS) entry.dueAt = 0;
    }
    schedule();
  };
  const onVisibilityChange = () => schedule();
  window.addEventListener('focus', resume);
  document.addEventListener('visibilitychange', onVisibilityChange);
  const offHidden = window.electronAPI?.onWindowHiddenChange?.(() => schedule());
  const offChanged = window.electronAPI?.onWorktreeChanged?.(({ sessionId }) => refreshSessionUnmerged(sessionId));
  const offOwner = subscribeDataOwnerGeneration(() => {
    for (const entry of entries.values()) {
      Object.assign(entry, { marker: null, dueAt: 0, checkedAt: 0, refresh: false });
      for (const listener of entry.listeners) listener();
    }
    schedule();
  });
  detach = () => {
    window.clearTimeout(timer);
    timer = undefined;
    window.removeEventListener('focus', resume);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    offHidden?.();
    offChanged?.();
    offOwner();
    detach = undefined;
  };
}

export function refreshSessionUnmerged(sessionId: string): void {
  const entry = entries.get(sessionId);
  if (!entry) return;
  entry.refresh = true;
  entry.dueAt = 0;
  schedule();
}

export function getSessionUnmergedMarker(sessionId: string): UnmergedMarker | null {
  return entries.get(sessionId)?.marker ?? null;
}

export function subscribeSessionUnmerged(sessionId: string, listener: () => void): () => void {
  const entry = entryFor(sessionId);
  entry.listeners.add(listener);
  return () => { entry.listeners.delete(listener); };
}

let rowObserver: IntersectionObserver | undefined;
const observedRows = new Map<Element, (visible: boolean) => void>();

function observeRow(element: Element, changed: (visible: boolean) => void): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    changed(true);
    return () => changed(false);
  }
  rowObserver ??= new IntersectionObserver(changes => {
    for (const change of changes) observedRows.get(change.target)?.(change.isIntersecting);
  });
  observedRows.set(element, changed);
  rowObserver.observe(element);
  return () => {
    observedRows.delete(element);
    rowObserver?.unobserve(element);
    if (!observedRows.size) {
      rowObserver?.disconnect();
      rowObserver = undefined;
    }
    changed(false);
  };
}

export function watchSessionUnmerged(sessionId: string, element: Element): () => void {
  const watcher = Symbol(sessionId);
  return observeRow(element, visible => {
    const entry = visible ? entryFor(sessionId) : entries.get(sessionId);
    if (!entry || visible === entry.visible.has(watcher)) return;
    if (visible) {
      attach();
      entry.visible.add(watcher);
      schedule();
      return;
    }
    entry.visible.delete(watcher);
    if (!hasVisibleEntries()) detach?.();
  });
}

export function resetSessionUnmergedStoreForTests(): void {
  detach?.();
  rowObserver?.disconnect();
  rowObserver = undefined;
  observedRows.clear();
  entries.clear();
  inFlight = false;
}
