import { useSyncExternalStore } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../../../shared/ghost';
import type { RsbPluginFileOpenerAuth } from '../../../../shared/rightSidebarWindow';
import type { SidebarTabPluginFilePreviewPayload } from '../../../../shared/sidebarTabWindow';
import { absoluteToWorkdirRelative } from './lastTurnChangedFiles';

export interface AuthorizedPluginFilePreviewInput extends Record<string, unknown> {
  path: string;
  filePath: string;
}

/**
 * Derive the canonical `{ path, filePath }` payload solely from a Main/Host-revalidated
 * `resolvedFilePath` (plus optional `workingDir` for a strict subpath display relative path).
 */
export function buildAuthorizedPluginFilePreviewInput(
  resolvedFilePath: string,
  workingDir?: string | null,
): AuthorizedPluginFilePreviewInput {
  const relPath = workingDir ? absoluteToWorkdirRelative(resolvedFilePath, workingDir) : null;
  return {
    path: relPath || resolvedFilePath,
    filePath: resolvedFilePath,
  };
}

/**
 * Verify that an accompanying `resourceInput` strictly matches the Main/Host-revalidated
 * `resolvedFilePath` (exact key set `{ path, filePath }`, exact `filePath`, and `path`
 * equal to either `resolvedFilePath` or its strict `workingDir`-relative subpath).
 */
export function matchesAuthorizedPluginFilePreviewInput(
  rawInput: Record<string, unknown> | undefined,
  resolvedFilePath: string,
  workingDir?: string | null,
): boolean {
  if (rawInput === undefined) return true;
  const keys = Object.keys(rawInput);
  if (keys.length !== 2 || !keys.every((key) => key === 'path' || key === 'filePath')) {
    return false;
  }
  if (rawInput.filePath !== resolvedFilePath) return false;
  const expected = buildAuthorizedPluginFilePreviewInput(resolvedFilePath, workingDir);
  return rawInput.path === expected.path || rawInput.path === resolvedFilePath;
}

interface EphemeralPluginResourceEntry {
  instanceId: string;
  input: Record<string, unknown>;
  ownerGeneration: DataOwnerGeneration;
  approvalToken: string;
  fileOpenerAuth?: RsbPluginFileOpenerAuth;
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
const instanceClearRevisions = new Map<string, number>();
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
  fileOpenerAuth?: RsbPluginFileOpenerAuth,
): void {
  entries.set(key, {
    instanceId,
    input,
    ownerGeneration: getDataOwnerGeneration(),
    approvalToken,
    ...(fileOpenerAuth ? { fileOpenerAuth } : {}),
  });
  notify();
}

/**
 * Snapshot a live, revalidatable `SidebarTabPluginFilePreviewPayload` from this renderer's
 * in-memory ephemeral store for cross-window pop-out / merge-back handoff. The receiving
 * window still revalidates `fileOpenerAuth` via Main/Host before exposing the input.
 */
export function readEphemeralPluginFilePreviewPayload(params: {
  sessionId: string | null;
  instanceId: string;
  resourceViewId: string;
}): SidebarTabPluginFilePreviewPayload | null {
  const { sessionId, instanceId, resourceViewId } = params;
  if (!instanceId || !resourceViewId) return null;
  const scope: 'global' | 'task' = sessionId === null ? 'global' : 'task';
  const key =
    scope === 'task'
      ? taskPluginResourceKey(sessionId!, instanceId, resourceViewId)
      : globalPluginResourceKey(instanceId, resourceViewId);
  const entry = entries.get(key);
  if (!entry || entry.instanceId !== instanceId || !entry.fileOpenerAuth) return null;
  if (!isDataOwnerGenerationCurrent(entry.ownerGeneration)) return null;
  if (entry.fileOpenerAuth.approvalToken !== entry.approvalToken) return null;
  if (
    !matchesAuthorizedPluginFilePreviewInput(
      entry.input,
      entry.fileOpenerAuth.filePath,
      entry.fileOpenerAuth.workingDir,
    )
  ) {
    return null;
  }
  return {
    instanceId,
    resourceViewId,
    scope,
    resourceInput: buildAuthorizedPluginFilePreviewInput(
      entry.fileOpenerAuth.filePath,
      entry.fileOpenerAuth.workingDir,
    ),
    fileOpenerAuth: entry.fileOpenerAuth,
  };
}

export function clearEphemeralPluginResourceInput(key: string): void {
  if (entries.delete(key)) notify();
}

export function getEphemeralPluginInstanceRevision(instanceId: string): number {
  return instanceClearRevisions.get(instanceId) ?? 0;
}

export function clearEphemeralPluginResourceInputsForInstance(instanceId: string): void {
  instanceClearRevisions.set(instanceId, (instanceClearRevisions.get(instanceId) ?? 0) + 1);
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
    instanceClearRevisions.clear();
    notify();
  },
  size(): number {
    return entries.size;
  },
};
