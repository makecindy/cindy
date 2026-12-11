import { useSyncExternalStore } from "react";
import { getMobileAuthOwner, type MobileAuthOwnerGeneration } from "@/auth/authOwnerGeneration";

export type PluginSlotEntry = "market-install" | "update" | "uninstall" | "enable" | "page-approval" | "task-settings";
export interface PluginSlotHolder {
  name: string;
  deviceId: string;
  deviceName: string;
  instanceKey?: string;
  pluginId?: string;
  ghostId?: string;
  rowKey?: string;
}
export interface PluginSlotToken { readonly id: number; readonly entry: PluginSlotEntry; readonly who: PluginSlotHolder }
export interface PluginManagementSlot {
  tryAcquire(entry: PluginSlotEntry, who: PluginSlotHolder, self?: string): PluginSlotToken | null;
  release(token: PluginSlotToken | null | undefined): boolean;
  holds(token: PluginSlotToken | null | undefined): boolean;
  holder(deviceId: string | undefined): PluginSlotToken | null;
  holders(): readonly PluginSlotToken[];
  available(who: PluginSlotHolder): boolean;
  subscribe(listener: () => void): () => void;
}
export interface PluginOperationHold {
  readonly entry: PluginSlotEntry;
  readonly who: PluginSlotHolder;
  guard: () => boolean;
  onSettled: () => void;
  reacquire: (operationId: string) => PluginOperationHold | null;
}
export function samePluginSlotHolder(a: PluginSlotHolder, b: PluginSlotHolder): boolean {
  const same = (key: "instanceKey" | "pluginId" | "ghostId") => !!a[key] && a[key] === b[key];
  return a.deviceId === b.deviceId && (same("instanceKey") || same("pluginId") || same("ghostId"));
}
export interface PluginPendingCheckSource {
  blocks(ownerKey: string, who: PluginSlotHolder, self?: string): boolean;
  subscribe(listener: () => void): () => void;
  version(): number;
}
let pendingChecks: PluginPendingCheckSource = { blocks: () => false, subscribe: () => () => {}, version: () => 0 };
export function setPluginPendingCheckSource(source: PluginPendingCheckSource) { pendingChecks = source; }

export function createPluginManagementSlot(ownerKey = ""): PluginManagementSlot {
  const held = new Map<string, PluginSlotToken>();
  let nextId = 0, list: readonly PluginSlotToken[] = [];
  const listeners = new Set<() => void>();
  const notify = () => { list = [...held.values()]; listeners.forEach((listener) => listener()); };
  return {
    tryAcquire(entry, who, self) {
      if (held.has(who.deviceId) || pendingChecks.blocks(ownerKey, who, self)) return null;
      const token = { id: ++nextId, entry, who };
      held.set(who.deviceId, token);
      notify();
      return token;
    },
    release(token) {
      if (!token || held.get(token.who.deviceId) !== token) return false;
      held.delete(token.who.deviceId);
      notify();
      return true;
    },
    holds: (token) => !!token && held.get(token.who.deviceId) === token,
    holder: (deviceId) => (deviceId ? held.get(deviceId) : undefined) ?? null,
    holders: () => list,
    available: (who) => !held.has(who.deviceId) && !pendingChecks.blocks(ownerKey, who),
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

export function pluginOperationHold(slot: PluginManagementSlot, token: PluginSlotToken): PluginOperationHold {
  let settled = false;
  return {
    entry: token.entry, who: token.who,
    guard: () => slot.holds(token),
    onSettled: () => { if (settled) return; settled = true; slot.release(token); },
    reacquire: (operationId) => {
      const again = slot.tryAcquire(token.entry, token.who, operationId);
      return again ? pluginOperationHold(slot, again) : null;
    },
  };
}

const slots = new Map<string, PluginManagementSlot>();
export const pluginSlotOwnerKey = (owner: MobileAuthOwnerGeneration) => `${owner.accountKey}\u0000${owner.generation}`;
export function pluginManagementSlotFor(owner: MobileAuthOwnerGeneration = getMobileAuthOwner()): PluginManagementSlot {
  const key = pluginSlotOwnerKey(owner);
  let slot = slots.get(key);
  if (!slot) {
    slots.clear();
    slot = createPluginManagementSlot(key);
    slots.set(key, slot);
  }
  return slot;
}

export function usePluginManagementSlot(): { slot: PluginManagementSlot; holders: readonly PluginSlotToken[]; holderOn: (deviceId: string | undefined) => PluginSlotToken | null } {
  const slot = pluginManagementSlotFor(getMobileAuthOwner());
  const holders = useSyncExternalStore(slot.subscribe, slot.holders, slot.holders);
  useSyncExternalStore(pendingChecks.subscribe, pendingChecks.version, pendingChecks.version);
  return { slot, holders, holderOn: (deviceId) => holders.find((token) => token.who.deviceId === deviceId) ?? null };
}

export const __testing = { reset: () => slots.clear() };
