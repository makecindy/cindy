import { useSyncExternalStore } from 'react';

export interface ForcedUpdateTarget {
  version: string;
  runtimeVersion: string;
  installUrl: string;
  itmsUrl: string;
  releaseNotes?: string;
  source?: 'bundle' | 'testflight';
  buildNumber?: string;
}

let forcedTarget: ForcedUpdateTarget | null = null;
let revision = 0;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
    }
  }
}

function isSameTarget(a: ForcedUpdateTarget | null, b: ForcedUpdateTarget | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.version === b.version
    && a.runtimeVersion === b.runtimeVersion
    && a.installUrl === b.installUrl
    && a.itmsUrl === b.itmsUrl
    && a.releaseNotes === b.releaseNotes
    && a.source === b.source
    && a.buildNumber === b.buildNumber;
}

export function enterForcedUpdate(target: ForcedUpdateTarget, expectedRevision?: number): void {
  if (expectedRevision !== undefined && expectedRevision !== revision) return;
  if (isSameTarget(forcedTarget, target)) {
    if (expectedRevision === undefined) revision += 1;
    return;
  }
  forcedTarget = target;
  revision += 1;
  notifyListeners();
}

export function clearForcedUpdate(expectedRevision?: number): void {
  if (expectedRevision !== undefined && expectedRevision !== revision) return;
  if (forcedTarget === null) return;
  forcedTarget = null;
  revision += 1;
  notifyListeners();
}

export function getForcedUpdateRevision(): number {
  return revision;
}

export function getForcedUpdateTarget(): ForcedUpdateTarget | null {
  return forcedTarget;
}

export function subscribeForcedUpdate(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useForcedUpdate(): ForcedUpdateTarget | null {
  return useSyncExternalStore(subscribeForcedUpdate, getForcedUpdateTarget, getForcedUpdateTarget);
}

export const __testing = {
  reset(): void {
    forcedTarget = null;
    revision = 0;
    listeners.clear();
  },
};
