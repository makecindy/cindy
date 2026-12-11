import { useSyncExternalStore } from 'react';

import type { AgentKind } from '@/hooks/useAgentCapabilities';
import type { Effort } from '@/lib/userPreferences.types';
import type { ModelMemoryAccessors } from '@/components/new-chat/ModelSelector';

interface Slot {
  effortByModel: Record<string, Effort>;
  fastByModel: Record<string, boolean | 'ultrafast'>;
  thinkingByModel: Record<string, boolean>;
}

export type RemoteModelMemorySnapshot = Record<
  string,
  {
    effortByModel: Record<string, string>;
    fastByModel: Record<string, boolean | 'ultrafast'>;
    thinkingByModel?: Record<string, boolean>;
  }
>;

const store = new Map<string, Map<string, Slot>>();
const scopeSerial = new Map<string, string>();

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
export function useDeviceLinkModelMirrorVersion(): number {
  return useSyncExternalStore(subscribe, getVersion, getVersion);
}

function slotKey(agent: AgentKind, providerId: string): string {
  return `${agent}:${providerId}`;
}

const GLOBAL_PRESET_PROVIDER_ID = '*';

function presetSlotKey(agent: AgentKind): string {
  return slotKey(agent, GLOBAL_PRESET_PROVIDER_ID);
}

export function replaceScope(scopeKey: string, snapshot: RemoteModelMemorySnapshot | undefined): void {
  const serial = JSON.stringify(snapshot ?? {});
  if (scopeSerial.get(scopeKey) === serial) return;
  scopeSerial.set(scopeKey, serial);
  const bySlot = new Map<string, Slot>();
  if (snapshot) {
    for (const [k, slot] of Object.entries(snapshot)) {
      bySlot.set(k, {
        effortByModel: { ...(slot.effortByModel as Record<string, Effort>) },
        fastByModel: { ...slot.fastByModel },
        thinkingByModel: { ...(slot.thinkingByModel ?? {}) },
      });
    }
  }
  store.set(scopeKey, bySlot);
  emit();
}

export function clearScope(scopeKey: string): void {
  scopeSerial.delete(scopeKey);
  if (store.delete(scopeKey)) emit();
}

function getSlot(scopeKey: string, agent: AgentKind, providerId: string, create: boolean): Slot | undefined {
  let bySlot = store.get(scopeKey);
  if (!bySlot) {
    if (!create) return undefined;
    bySlot = new Map();
    store.set(scopeKey, bySlot);
  }
  const k = slotKey(agent, providerId);
  let slot = bySlot.get(k);
  if (!slot && create) {
    slot = { effortByModel: {}, fastByModel: {}, thinkingByModel: {} };
    bySlot.set(k, slot);
  }
  return slot;
}

export function getMirrorEffort(
  scopeKey: string,
  agent: AgentKind,
  providerId: string,
  model: string,
): Effort | undefined {
  if (!scopeKey || !providerId || !model) return undefined;
  const bySlot = store.get(scopeKey);
  return (
    bySlot?.get(presetSlotKey(agent))?.effortByModel[model] ??
    getSlot(scopeKey, agent, providerId, false)?.effortByModel[model]
  );
}

export function getMirrorFast(
  scopeKey: string,
  agent: AgentKind,
  providerId: string,
  model: string,
): boolean | 'ultrafast' | undefined {
  if (!scopeKey || !providerId || !model) return undefined;
  const bySlot = store.get(scopeKey);
  return (
    bySlot?.get(presetSlotKey(agent))?.fastByModel?.[model] ??
    getSlot(scopeKey, agent, providerId, false)?.fastByModel?.[model]
  );
}

export function setMirrorEffort(
  scopeKey: string,
  agent: AgentKind,
  providerId: string,
  model: string,
  effort: Effort,
): void {
  if (!scopeKey || !providerId || !model || !effort) return;
  const providerSlot = getSlot(scopeKey, agent, providerId, true)!;
  const presetSlot = getSlot(scopeKey, agent, GLOBAL_PRESET_PROVIDER_ID, true)!;
  if (providerSlot.effortByModel[model] === effort && presetSlot.effortByModel[model] === effort) {
    return;
  }
  providerSlot.effortByModel[model] = effort;
  presetSlot.effortByModel[model] = effort;
  scopeSerial.delete(scopeKey);
  emit();
}

export function getMirrorThinking(
  scopeKey: string,
  agent: AgentKind,
  providerId: string,
  model: string,
): boolean | undefined {
  if (!scopeKey || !providerId || !model) return undefined;
  const bySlot = store.get(scopeKey);
  return (
    bySlot?.get(presetSlotKey(agent))?.thinkingByModel?.[model] ??
    getSlot(scopeKey, agent, providerId, false)?.thinkingByModel?.[model]
  );
}

export function setMirrorThinking(
  scopeKey: string,
  agent: AgentKind,
  providerId: string,
  model: string,
  enabled: boolean,
): void {
  if (!scopeKey || !providerId || !model) return;
  const providerSlot = getSlot(scopeKey, agent, providerId, true)!;
  const presetSlot = getSlot(scopeKey, agent, GLOBAL_PRESET_PROVIDER_ID, true)!;
  providerSlot.thinkingByModel ??= {};
  presetSlot.thinkingByModel ??= {};
  if (providerSlot.thinkingByModel[model] === enabled && presetSlot.thinkingByModel[model] === enabled) {
    return;
  }
  providerSlot.thinkingByModel[model] = enabled;
  presetSlot.thinkingByModel[model] = enabled;
  scopeSerial.delete(scopeKey);
  emit();
}

export function setMirrorFast(
  scopeKey: string,
  agent: AgentKind,
  providerId: string,
  model: string,
  enabled: boolean | 'ultrafast',
): void {
  if (!scopeKey || !providerId || !model) return;
  const providerSlot = getSlot(scopeKey, agent, providerId, true)!;
  const presetSlot = getSlot(scopeKey, agent, GLOBAL_PRESET_PROVIDER_ID, true)!;
  if (providerSlot.fastByModel[model] === enabled && presetSlot.fastByModel[model] === enabled) {
    return;
  }
  providerSlot.fastByModel[model] = enabled;
  presetSlot.fastByModel[model] = enabled;
  scopeSerial.delete(scopeKey);
  emit();
}

export function makeMirrorAccessors(
  scopeKey: string,
  onWrite: (
    agent: AgentKind,
    providerId: string,
    model: string,
    patch: { effort?: Effort; fast?: boolean | 'ultrafast'; thinking?: boolean; markModelChoice?: boolean },
  ) => void,
): ModelMemoryAccessors {
  return {
    getEffort: (agent, providerId, model) => getMirrorEffort(scopeKey, agent, providerId, model),
    getFast: (agent, providerId, model) => getMirrorFast(scopeKey, agent, providerId, model),
    getThinking: (agent, providerId, model) => getMirrorThinking(scopeKey, agent, providerId, model),
    setEffort: (agent, providerId, model, effort) => {
      setMirrorEffort(scopeKey, agent, providerId, model, effort);
      onWrite(agent, providerId, model, { effort });
    },
    setChoice: (agent, providerId, model, effort) => {
      setMirrorEffort(scopeKey, agent, providerId, model, effort);
      onWrite(agent, providerId, model, { effort, markModelChoice: true });
    },
    setFast: (agent, providerId, model, enabled) => {
      setMirrorFast(scopeKey, agent, providerId, model, enabled);
      onWrite(agent, providerId, model, { fast: enabled });
    },
    setThinking: (agent, providerId, model, enabled) => {
      setMirrorThinking(scopeKey, agent, providerId, model, enabled);
      onWrite(agent, providerId, model, { thinking: enabled });
    },
  };
}

export function __resetForTest(): void {
  store.clear();
  scopeSerial.clear();
  emit();
}
