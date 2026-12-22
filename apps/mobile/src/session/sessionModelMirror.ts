import { useSyncExternalStore } from 'react';

import type { AgentKind } from '@cindy/model-providers/types';

import type { MobileModelMemoryAccessors } from './draftModelMemory';

interface Slot {
  effortByModel: Record<string, string>;
  fastByModel: Record<string, boolean | 'ultrafast'>;
}

const MAX_MIRRORED_SESSIONS = 128;
const store = new Map<string, Map<string, Slot>>();

const listeners = new Set<() => void>();
let version = 0;
function emit(): void {
  version++;
  for (const l of listeners) l();
}
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function getVersion(): number {
  return version;
}
export function useSessionModelMirrorVersion(): number {
  return useSyncExternalStore(subscribe, getVersion, getVersion);
}

function slotKey(agent: AgentKind, providerId: string): string {
  return `${agent}:${providerId}`;
}

function getSlot(sessionId: string, agent: AgentKind, providerId: string, create: boolean): Slot | undefined {
  let bySlot = store.get(sessionId);
  if (!bySlot) {
    if (!create) return undefined;
    bySlot = new Map();
    store.set(sessionId, bySlot);
    while (store.size > MAX_MIRRORED_SESSIONS) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
  } else if (create) {
    store.delete(sessionId);
    store.set(sessionId, bySlot);
  }
  const k = slotKey(agent, providerId);
  let slot = bySlot.get(k);
  if (!slot && create) {
    slot = { effortByModel: {}, fastByModel: {} };
    bySlot.set(k, slot);
  }
  return slot;
}

function setMirrorEffort(sessionId: string, agent: AgentKind, providerId: string, model: string, effort: string): void {
  if (!sessionId || !providerId || !model || !effort) return;
  const slot = getSlot(sessionId, agent, providerId, true)!;
  if (slot.effortByModel[model] === effort) return;
  slot.effortByModel[model] = effort;
  emit();
}

function setMirrorFast(sessionId: string, agent: AgentKind, providerId: string, model: string, enabled: boolean | 'ultrafast'): void {
  if (!sessionId || !providerId || !model) return;
  const slot = getSlot(sessionId, agent, providerId, true)!;
  if (slot.fastByModel[model] === enabled) return;
  slot.fastByModel[model] = enabled;
  emit();
}

export function applySessionModelPrefPush(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const p = payload as {
    sessionId?: unknown;
    agent?: unknown;
    providerId?: unknown;
    model?: unknown;
    effort?: unknown;
    fast?: unknown;
  };
  if (typeof p.sessionId !== 'string' || !p.sessionId) return;
  if (p.agent !== 'claude-code' && p.agent !== 'codex' && p.agent !== 'pi') return;
  if (typeof p.providerId !== 'string' || !p.providerId) return;
  if (typeof p.model !== 'string' || !p.model) return;
  if (typeof p.effort === 'string' && p.effort.length > 0) {
    setMirrorEffort(p.sessionId, p.agent, p.providerId, p.model, p.effort);
  }
  if ((typeof p.fast === 'boolean' || p.fast === 'ultrafast')) {
    setMirrorFast(p.sessionId, p.agent, p.providerId, p.model, p.fast);
  }
}

export function clearSessionMirror(sessionId: string): void {
  if (store.delete(sessionId)) emit();
}

export function makeSessionMirrorAccessors(
  sessionId: string,
  onWrite: (
    agent: AgentKind,
    providerId: string,
    model: string,
    patch: { effort?: string; fast?: boolean | 'ultrafast' },
  ) => void,
): MobileModelMemoryAccessors {
  return {
    getEffort: (agent, providerId, model) =>
      getSlot(sessionId, agent, providerId, false)?.effortByModel[model],
    getFast: (agent, providerId, model) =>
      getSlot(sessionId, agent, providerId, false)?.fastByModel[model],
    setEffort: (agent, providerId, model, effort) => {
      setMirrorEffort(sessionId, agent, providerId, model, effort);
      onWrite(agent, providerId, model, { effort });
    },
    setFast: (agent, providerId, model, enabled) => {
      setMirrorFast(sessionId, agent, providerId, model, enabled);
      onWrite(agent, providerId, model, { fast: enabled });
    },
  };
}

export function __resetForTest(): void {
  store.clear();
  version = 0;
}
