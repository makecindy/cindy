import { useSyncExternalStore } from 'react';

interface PendingFocus {
  workingDir: string;
  nonce: number;
  sessionId?: string;
}

export interface ProjectFocusOptions {
  sessionId?: string;
}

let pending: PendingFocus | null = null;
let nextNonce = 1;
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

export function requestProjectFocus(workingDir: string, options?: ProjectFocusOptions): void {
  if (!workingDir) return;
  pending = options?.sessionId
    ? { workingDir, nonce: nextNonce++, sessionId: options.sessionId }
    : { workingDir, nonce: nextNonce++ };
  emit();
}

export function consumePendingProjectFocus(): void {
  if (!pending) return;
  pending = null;
  emit();
}

export function getPendingProjectFocus(): PendingFocus | null {
  return pending;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function usePendingProjectFocus(): PendingFocus | null {
  return useSyncExternalStore(subscribe, getPendingProjectFocus, getPendingProjectFocus);
}

const LOCATE_HIGHLIGHT_MS = 1200;
let locatedProjectKey: string | null = null;
let locateTimer: ReturnType<typeof setTimeout> | null = null;
const locateListeners = new Set<() => void>();

function emitLocated(): void {
  for (const l of locateListeners) l();
}

export function markProjectLocated(projectKey: string): void {
  if (locateTimer !== null) clearTimeout(locateTimer);
  locatedProjectKey = projectKey;
  emitLocated();
  locateTimer = setTimeout(() => {
    locateTimer = null;
    locatedProjectKey = null;
    emitLocated();
  }, LOCATE_HIGHLIGHT_MS);
}

function subscribeLocated(cb: () => void): () => void {
  locateListeners.add(cb);
  return () => locateListeners.delete(cb);
}

export function useProjectLocated(projectKey: string): boolean {
  const getSnapshot = () => locatedProjectKey === projectKey;
  return useSyncExternalStore(subscribeLocated, getSnapshot, getSnapshot);
}

let mainListExpandNonce = 0;
const mainListExpandListeners = new Set<() => void>();

function emitMainListExpand(): void {
  for (const listener of mainListExpandListeners) listener();
}

export function requestMainListSectionExpand(): void {
  mainListExpandNonce += 1;
  emitMainListExpand();
}

function subscribeMainListExpand(cb: () => void): () => void {
  mainListExpandListeners.add(cb);
  return () => mainListExpandListeners.delete(cb);
}

function getMainListExpandNonce(): number {
  return mainListExpandNonce;
}

export function useMainListExpandNonce(): number {
  return useSyncExternalStore(subscribeMainListExpand, getMainListExpandNonce, getMainListExpandNonce);
}
