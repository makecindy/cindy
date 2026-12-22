import { useSyncExternalStore } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  initialDownloadProgress,
  type DownloadProgress,
} from '../../../../shared/downloadProgress';
import type { PluginMarketInstallProgress } from '../../../../shared/pluginMarket';

export type PluginInstallIntent = 'install' | 'update';

export interface PluginInstallProgressState {
  intent: PluginInstallIntent;
  download: DownloadProgress;
  awaitingConsent: boolean;
  failure?: string;
}

interface Entry extends PluginInstallProgressState {
  owner: DataOwnerGeneration;
}

export const PLUGIN_INSTALL_DONE_HOLD_MS = 900;

let entries: ReadonlyMap<string, Entry> = new Map();
const listeners = new Set<() => void>();
const doneHolds = new Map<string, ReturnType<typeof setTimeout>>();
let stopListening: (() => void) | null = null;

const isCurrent = (entry: Entry | undefined): entry is Entry =>
  entry !== undefined && isDataOwnerGenerationCurrent(entry.owner);

function cancelDoneHold(pluginId: string): void {
  const hold = doneHolds.get(pluginId);
  if (hold === undefined) return;
  clearTimeout(hold);
  doneHolds.delete(pluginId);
}

function commit(next: Map<string, Entry>): void {
  entries = next;
  if (entries.size === 0) {
    stopListening?.();
    stopListening = null;
  }
  listeners.forEach((listener) => listener());
}

function write(pluginId: string, next: Entry | null): void {
  const copy = new Map(entries);
  if (next) copy.set(pluginId, next);
  else copy.delete(pluginId);
  commit(copy);
}

function currentEntry(pluginId: string): Entry | undefined {
  const entry = entries.get(pluginId);
  if (entry && !isCurrent(entry)) {
    cancelDoneHold(pluginId);
    write(pluginId, null);
    return undefined;
  }
  return entry;
}

function applyStep(pluginId: string, download: DownloadProgress, awaitingConsent: boolean): void {
  const current = currentEntry(pluginId);
  if (!current) return;
  if (download.phase === 'cancelled') {
    write(pluginId, null);
    return;
  }
  const failed = download.phase === 'failed';
  write(pluginId, {
    owner: current.owner,
    intent: current.intent,
    download,
    awaitingConsent,
    ...(failed && current.failure ? { failure: current.failure } : {}),
  });
}

function onPush(event: PluginMarketInstallProgress, ownerStamp?: unknown): void {
  if (event.deferredFailurePluginName !== undefined || !isDataOwnerPushCurrent(ownerStamp)) return;
  applyStep(event.pluginId, event.download, event.awaitingConsent === true);
}

export function reportPluginInstallProgress(pluginId: string, download: DownloadProgress): void {
  if (doneHolds.has(pluginId)) return;
  applyStep(pluginId, download, false);
}

export function dropStalePluginInstallProgress(): void {
  const next = new Map(entries);
  for (const [pluginId, entry] of entries) {
    if (isCurrent(entry)) continue;
    cancelDoneHold(pluginId);
    next.delete(pluginId);
  }
  if (next.size !== entries.size) commit(next);
}

export function beginPluginInstallProgress(
  pluginId: string,
  intent: PluginInstallIntent = 'update',
): void {
  dropStalePluginInstallProgress();
  cancelDoneHold(pluginId);
  stopListening ??= window.electronAPI.pluginMarket.onInstallProgress(onPush);
  write(pluginId, {
    owner: getDataOwnerGeneration(),
    intent,
    download: initialDownloadProgress('preparing'),
    awaitingConsent: false,
  });
}

export function failPluginInstallProgress(pluginId: string, failure?: string): void {
  const current = currentEntry(pluginId);
  if (!current) return;
  write(pluginId, {
    owner: current.owner,
    intent: current.intent,
    download: { ...current.download, phase: 'failed', speedBps: 0, etaSeconds: null },
    awaitingConsent: false,
    ...(failure ? { failure } : {}),
  });
}

export function succeedPluginInstallProgress(pluginId: string): void {
  const current = currentEntry(pluginId);
  if (!current) return;
  const { total } = current.download;
  write(pluginId, {
    owner: current.owner,
    intent: current.intent,
    download: {
      ...current.download,
      phase: 'completed',
      speedBps: 0,
      etaSeconds: null,
      ...(total !== null ? { loaded: total, percent: 100 } : {}),
    },
    awaitingConsent: false,
  });
  cancelDoneHold(pluginId);
  doneHolds.set(
    pluginId,
    setTimeout(() => {
      doneHolds.delete(pluginId);
      write(pluginId, null);
    }, PLUGIN_INSTALL_DONE_HOLD_MS),
  );
}

export function endPluginInstallProgress(pluginId: string): void {
  const phase = currentEntry(pluginId)?.download.phase;
  if (phase === undefined || phase === 'failed' || doneHolds.has(pluginId)) return;
  write(pluginId, null);
}

export function clearFailedPluginInstallProgress(): void {
  const next = new Map(entries);
  for (const [pluginId, entry] of entries) {
    if (entry.download.phase === 'failed') next.delete(pluginId);
  }
  if (next.size !== entries.size) commit(next);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePluginInstallProgress(
  pluginId: string | null | undefined,
): PluginInstallProgressState | undefined {
  return useSyncExternalStore(subscribe, () => {
    const entry = pluginId ? entries.get(pluginId) : undefined;
    return isCurrent(entry) ? entry : undefined;
  });
}

let visible: { from: ReadonlyMap<string, Entry>; owner: DataOwnerGeneration; map: ReadonlyMap<string, PluginInstallProgressState> } | null = null;

export function usePluginInstallProgressMap(): ReadonlyMap<string, PluginInstallProgressState> {
  return useSyncExternalStore(subscribe, () => {
    const owner = getDataOwnerGeneration();
    if (visible?.from !== entries || visible.owner !== owner) {
      const map = new Map<string, PluginInstallProgressState>();
      for (const [pluginId, entry] of entries) if (isCurrent(entry)) map.set(pluginId, entry);
      visible = { from: entries, owner, map };
    }
    return visible.map;
  });
}

export function __resetPluginInstallProgressForTest(): void {
  doneHolds.forEach((hold) => clearTimeout(hold));
  doneHolds.clear();
  stopListening?.();
  stopListening = null;
  entries = new Map();
  visible = null;
  listeners.forEach((listener) => listener());
}
