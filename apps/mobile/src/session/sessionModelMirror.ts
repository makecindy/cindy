import { useSyncExternalStore } from 'react';

import type { AgentKind } from '@cindy/model-providers/types';

import type { MobileModelMemoryAccessors } from './draftModelMemory';

interface Slot {
  effortByModel: Record<string, string>;
  fastByModel: Record<string, boolean | 'ultrafast'>;
  effortStamp: Record<string, number>;
  fastStamp: Record<string, number>;
}

let stampSeq = 0;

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
  }
  const k = slotKey(agent, providerId);
  let slot = bySlot.get(k);
  if (!slot && create) {
    slot = { effortByModel: {}, fastByModel: {}, effortStamp: {}, fastStamp: {} };
    bySlot.set(k, slot);
  }
  return slot;
}

function setMirrorEffort(sessionId: string, agent: AgentKind, providerId: string, model: string, effort: string): number | undefined {
  if (!sessionId || !providerId || !model || !effort) return undefined;
  const slot = getSlot(sessionId, agent, providerId, true)!;
  const stamp = (slot.effortStamp[model] = ++stampSeq);
  if (slot.effortByModel[model] === effort) return stamp;
  slot.effortByModel[model] = effort;
  emit();
  return stamp;
}

function setMirrorFast(sessionId: string, agent: AgentKind, providerId: string, model: string, enabled: boolean | 'ultrafast'): number | undefined {
  if (!sessionId || !providerId || !model) return undefined;
  const slot = getSlot(sessionId, agent, providerId, true)!;
  const stamp = (slot.fastStamp[model] = ++stampSeq);
  if (slot.fastByModel[model] === enabled) return stamp;
  slot.fastByModel[model] = enabled;
  emit();
  return stamp;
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

function settleHostWrite(
  requests: void | readonly Promise<unknown>[],
  undoOptimisticValue: () => void,
): void | Promise<void> {
  if (!requests || requests.length === 0) return;
  const settled = new Promise<void>((resolve, reject) => {
    let rejected = 0;
    for (const request of requests) {
      request.then(
        () => resolve(),
        (error) => {
          if (++rejected < requests.length) return;
          undoOptimisticValue();
          reject(error);
        },
      );
    }
  });
  settled.catch(() => undefined);
  return settled;
}

export function makeSessionMirrorAccessors(
  sessionId: string,
  onWrite: (
    agent: AgentKind,
    providerId: string,
    model: string,
    patch: { effort?: string; fast?: boolean | 'ultrafast' },
  ) => void | readonly Promise<unknown>[],
): MobileModelMemoryAccessors {
  return {
    getEffort: (agent, providerId, model) =>
      getSlot(sessionId, agent, providerId, false)?.effortByModel[model],
    getFast: (agent, providerId, model) =>
      getSlot(sessionId, agent, providerId, false)?.fastByModel[model],
    setEffort: (agent, providerId, model, effort) => {
      const previous = getSlot(sessionId, agent, providerId, false)?.effortByModel[model];
      const stamp = setMirrorEffort(sessionId, agent, providerId, model, effort);
      return settleHostWrite(onWrite(agent, providerId, model, { effort }), () => {
        const slot = getSlot(sessionId, agent, providerId, false);
        if (!slot || previous === effort || slot.effortStamp[model] !== stamp) return;
        if (previous === undefined) delete slot.effortByModel[model];
        else slot.effortByModel[model] = previous;
        emit();
      });
    },
    setFast: (agent, providerId, model, enabled) => {
      const previous = getSlot(sessionId, agent, providerId, false)?.fastByModel[model];
      const stamp = setMirrorFast(sessionId, agent, providerId, model, enabled);
      return settleHostWrite(onWrite(agent, providerId, model, { fast: enabled }), () => {
        const slot = getSlot(sessionId, agent, providerId, false);
        if (!slot || previous === enabled || slot.fastStamp[model] !== stamp) return;
        if (previous === undefined) delete slot.fastByModel[model];
        else slot.fastByModel[model] = previous;
        emit();
      });
    },
  };
}

export function __resetForTest(): void {
  store.clear();
  version = 0;
}
