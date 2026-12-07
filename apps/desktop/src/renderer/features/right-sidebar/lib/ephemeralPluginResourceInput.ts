import { useSyncExternalStore } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../../../shared/ghost';

interface EphemeralPluginResourceEntry {
  instanceId: string;
  input: Record<string, unknown>;
  ownerGeneration: DataOwnerGeneration;
  approvalToken: string;
}

/**
 * In-memory, non-persisted resource input channel for `fileOpener.view` sidebar opens.
 *
 * Local file paths opened by a user click must never be persisted to `localStorage` or
 * SQLite and replayed across restarts, account switches, plugin updates, or toggle-offs.
 * Entries are bound to the live data-owner generation and plugin approval token, and are
 * cleared immediately on account switches, tab closes, or `fileOpener` disable toggles.
 */
const entries = new Map<string, EphemeralPluginResourceEntry>();
const listeners = new Set<() => void>();
let version = 0;

function notify(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

subscribeDataOwnerGeneration(() => {
  if (entries.size === 0) return;
  entries.clear();
  notify();
});

export function globalPluginResourceKey(instanceId: string, resourceViewId: string): string {
  return `global:${instanceId}:${resourceViewId}`;
}

export function taskPluginResourceKey(
  sessionId: string,
  instanceId: string,
  resourceViewId: string,
): string {
  return `task:${sessionId}:${instanceId}:${resourceViewId}`;
}

export function setEphemeralPluginResourceInput(
  key: string,
  instanceId: string,
  input: Record<string, unknown>,
  approvalToken: string,
): void {
  entries.set(key, {
    instanceId,
    input,
    ownerGeneration: getDataOwnerGeneration(),
    approvalToken,
  });
  notify();
}

export function clearEphemeralPluginResourceInput(key: string): void {
  if (entries.delete(key)) notify();
}

export function clearEphemeralPluginResourceInputsForInstance(instanceId: string): void {
  let removed = false;
  for (const [key, entry] of entries) {
    if (entry.instanceId === instanceId) {
      entries.delete(key);
      removed = true;
    }
  }
  if (removed) notify();
}

export function readEphemeralPluginResourceInput(
  key: string | null,
  ghost: InstalledGhost | undefined,
): Record<string, unknown> | undefined {
  if (!key || !ghost || !ghost.enabled || ghost.approval.state !== 'approved') return undefined;
  const entry = entries.get(key);
  if (!entry) return undefined;
  if (!isDataOwnerGenerationCurrent(entry.ownerGeneration)) return undefined;
  if (ghostInstallApprovalToken(ghost.approval) !== entry.approvalToken) return undefined;
  return entry.input;
}

export function useEphemeralPluginResourceInput(
  key: string | null,
  ghost: InstalledGhost | undefined,
): Record<string, unknown> | undefined {
  useSyncExternalStore(subscribe, () => version, () => version);
  return readEphemeralPluginResourceInput(key, ghost);
}

export const __testing = {
  reset(): void {
    entries.clear();
    notify();
  },
  size(): number {
    return entries.size;
  },
};
