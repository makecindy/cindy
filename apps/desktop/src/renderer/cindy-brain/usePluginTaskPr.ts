import { useCallback, useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent,
  subscribeDataOwnerGeneration, type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { readTaskPr, TASK_PR_BATCH_SIZE, taskPrPlugins, type PluginTaskPr } from '../../shared/ghostCardTaskPr';
import { makerChatStore } from '@/lib/makerChatStore';
import { onPatch } from '@/lib/sessionsBus';
import { installedGhostStoragePart } from '../../shared/pluginIdentity';
import { useInstalledGhosts } from './useInstalledGhosts';

interface Task {
  owner: DataOwnerGeneration;
  listeners: Set<() => void>;
  cards: PluginTaskPr[];
  withdrawn: Map<string, number>;
  loading: boolean;
  pending?: Map<string, PluginTaskPr>;
  plugins?: ReadonlyMap<string, string>;
}

const tasks = new Map<string, Task>();
const queued = new Set<string>();
let off: (() => void) | undefined;
let offHistory: (() => void) | undefined;
let offConnection: (() => void) | undefined;
let offRoster: (() => void) | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
const retry = new Set<string>();

function enqueue(id: string) {
  const task = tasks.get(id);
  if (!task || queued.has(id)) return;
  tasks.set(id, { ...task, loading: true });
  retry.delete(id);
  if (!queued.size) queueMicrotask(flush);
  queued.add(id);
}

function resetReads() {
  clearTimeout(retryTimer);
  retryTimer = undefined;
  retry.clear();
}

function refreshHistory(id: string, stamp?: unknown) {
  const task = tasks.get(id);
  if (!task || !isDataOwnerGenerationCurrent(task.owner) || !isDataOwnerPushCurrent(stamp)) return;
  task.pending = undefined;
  task.withdrawn.clear();
  if (task.cards.length) publish(task, []);
  enqueue(id);
}

function observeHistory() {
  const db = window.electronAPI?.localDb;
  const offPatch = onPatch((id, patch) => {
    if (patch.clearedAt) refreshHistory(id);
  });
  const offClear = db?.sessionsPush?.onPatched?.(({ sessionId, patch }, stamp) => {
    if (patch.clearedAt) refreshHistory(sessionId, stamp);
  });
  const offDelete = db?.messages?.onDeleted?.(({ sessionId }, stamp) => refreshHistory(sessionId, stamp));
  const offCreate = db?.messages?.onCreated?.(({ sessionId, message }, stamp) => {
    const task = tasks.get(sessionId);
    if (!task || !isDataOwnerPushCurrent(stamp)) return;
    if (message.role === 'tool_result' && (typeof message.content === 'string'
      ? message.content.includes('xdt_card_id') : message.content && typeof message.content === 'object' && 'xdt_card_id' in message.content)) {
      enqueue(sessionId);
    }
  });
  return () => { offPatch(); offClear?.(); offDelete?.(); offCreate?.(); };
}

function observeRecovery() {
  const host = window.electronAPI?.hostClientMode ? window.electronAPI.hostConnection : undefined;
  if (host?.client !== 'desktop') return;
  let recovery: number | undefined;
  let disconnected = false;
  return host.onStateChanged(state => {
    if (state.status !== 'connected') {
      disconnected = true;
      return;
    }
    const refresh = disconnected || (recovery !== undefined && recovery !== state.recovery);
    recovery = state.recovery;
    disconnected = false;
    if (!refresh) return;
    resetReads();
    for (const [id, task] of tasks) {
      task.plugins = undefined;
      refreshHistory(id);
    }
  });
}

function publish(task: Task, cards: PluginTaskPr[]) {
  task.cards = cards.sort((a, b) => b.updatedAt - a.updatedAt || a.callId.localeCompare(b.callId));
  for (const listener of task.listeners) listener();
}

async function load(batch: Map<string, Task>, canRetry: boolean) {
  const ghosts = window.electronAPI?.ghosts;
  if (typeof ghosts?.listCardsBySession !== 'function') return;
  const result = await ghosts.listCardsBySession({ taskPrSessionIds: [...batch.keys()] }).catch(() => null);
  if (!result && canRetry) {
    for (const [id, task] of batch) {
      if (tasks.get(id) === task) retry.add(id);
    }
    if (retry.size) retryTimer ??= setTimeout(() => {
      retryTimer = undefined;
      flush(retry, false);
    }, 1000);
    return;
  }
  const plugins = result?.taskPrPlugins ? new Map(result.taskPrPlugins) : undefined;
  const history = new Map<string, PluginTaskPr[]>();
  for (const card of result?.taskPrs ?? []) {
    const task = batch.get(card.sessionId);
    if (!task || tasks.get(card.sessionId) !== task || task.withdrawn.has(card.callId) || task.cards.some(item => item.callId === card.callId)) continue;
    const list = history.get(card.sessionId) ?? [];
    const live = task.pending?.get(card.callId);
    list.push(live && live.ghostId === card.ghostId && live.updatedAt >= card.updatedAt ? live : card);
    history.set(card.sessionId, list);
  }
  for (const [id, task] of batch) {
    if (tasks.get(id) !== task || !isDataOwnerGenerationCurrent(task.owner)) continue;
    task.loading = false;
    task.pending = undefined;
    const cards = history.get(id);
    task.plugins ??= plugins;
    if (cards || task.cards.length) publish(task, [...task.cards, ...(cards ?? [])]);
  }
}

function flush(ids = queued, canRetry = true) {
  const batch = new Map<string, Task>();
  for (const id of ids) {
    const task = tasks.get(id);
    if (task && isDataOwnerGenerationCurrent(task.owner)) batch.set(id, task);
  }
  ids.clear();
  const entries = [...batch];
  for (let i = 0; i < entries.length; i += TASK_PR_BATCH_SIZE) {
    void load(new Map(entries.slice(i, i + TASK_PR_BATCH_SIZE)), canRetry);
  }
}

function subscribe(owner: DataOwnerGeneration, id: string, listener: () => void) {
  let task = tasks.get(id);
  if (!task || task.owner !== owner) {
    task = { owner, listeners: new Set(), cards: [], withdrawn: new Map(), loading: true };
    tasks.set(id, task);
    enqueue(id);
  }
  task.listeners.add(listener);
  const offRemoved = makerChatStore.subscribeToMessageRemovals?.(id, () => refreshHistory(id));
  offHistory ??= observeHistory();
  offConnection ??= observeRecovery();
  if (window.electronAPI?.hostClientMode) {
    offRoster ??= window.electronAPI.ghosts?.onChanged?.(({ ghosts }, stamp?: unknown) => {
      if (!isDataOwnerPushCurrent(stamp)) return;
      const plugins = new Map(taskPrPlugins(ghosts));
      for (const row of tasks.values()) {
        if (!isDataOwnerGenerationCurrent(row.owner)) continue;
        const previous = row.plugins;
        row.plugins = plugins;
        if (row.cards.some(card => plugins.get(card.ghostId) !== previous?.get(card.ghostId))) {
          row.cards = [...row.cards];
          for (const listener of row.listeners) listener();
        }
      }
    });
  }
  off ??= window.electronAPI?.ghosts?.onCardUpdated?.((card, stamp?: unknown) => {
    const { sessionId, ghostId, callId, updatedAt } = card;
    if (!sessionId || !isDataOwnerPushCurrent(stamp)) return;
    const target = tasks.get(sessionId);
    if (!target || !isDataOwnerGenerationCurrent(target.owner)) return;
    const previous = target.cards.find(item => item.callId === callId);
    const last = previous ?? target.pending?.get(callId);
    if (last && (last.ghostId !== ghostId || (updatedAt != null && updatedAt < last.updatedAt))) return;
    if (updatedAt != null && updatedAt < (target.withdrawn.get(callId) ?? 0)) return;
    const pr = readTaskPr(card.html);
    if (!pr && (last || target.loading)) target.withdrawn.set(callId, updatedAt ?? Date.now());
    const next = pr && { sessionId, ghostId, callId, updatedAt: updatedAt ?? Date.now(), ...pr };
    if (next) target.withdrawn.delete(callId);
    else target.pending?.delete(callId);
    if (!previous) {
      if (!next) return;
      target.pending ??= new Map();
      target.pending.set(callId, next);
      if (!retry.has(sessionId)) enqueue(sessionId);
      return;
    }
    const cards = target.cards.filter(item => item.callId !== callId);
    if (next) cards.push(next);
    publish(target, cards);
  });
  return () => {
    offRemoved?.();
    task.listeners.delete(listener);
    if (!task.listeners.size && tasks.get(id)?.listeners === task.listeners) {
      tasks.delete(id);
      retry.delete(id);
      queued.delete(id);
    }
    if (!tasks.size) {
      off?.();
      off = undefined;
      offHistory?.();
      offHistory = undefined;
      offConnection?.();
      offConnection = undefined;
      offRoster?.();
      offRoster = undefined;
      resetReads();
    }
  };
}

export function usePluginTaskPr(sessionId: string) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const watch = useCallback((listener: () => void) =>
    owner.dataOwnerId ? subscribe(owner, sessionId, listener) : () => {}, [owner, sessionId]);
  const cards = useSyncExternalStore(watch, () => {
    const task = tasks.get(sessionId);
    return task?.owner === owner && task.cards.length ? task.cards : undefined;
  });
  const delegated = window.electronAPI?.hostClientMode;
  const ghosts = useInstalledGhosts(!delegated && !!cards?.length);
  for (const card of cards ?? []) {
    if (delegated) {
      const plugin = tasks.get(sessionId)?.plugins?.get(card.ghostId);
      if (plugin) return { ...card, plugin };
      continue;
    }
    const ghost = ghosts.find(item => installedGhostStoragePart(item) === card.ghostId);
    if (ghost?.enabled && ghost.approval?.state === 'approved' && ghost.manifest.card?.externalLinks) {
      return { ...card, plugin: ghost.manifest.name };
    }
  }
  return null;
}
