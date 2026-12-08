import { useSyncExternalStore } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushStampCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  ghostInstallApprovalToken,
  type InstalledGhost,
  type PluginFileOpenerChangedPayload,
} from '../../../../shared/ghost';
import type { DataOwnerPushStamp } from '../../../../shared/dataOwnerPush';
import type {
  RsbPluginFileOpenerAuth,
  RsbWindowPluginFilePreviewHandoff,
} from '../../../../shared/rightSidebarWindow';
import type { SidebarTabPluginFilePreviewPayload } from '../../../../shared/sidebarTabWindow';
import { absoluteToWorkdirRelative } from './lastTurnChangedFiles';

export interface AuthorizedPluginFilePreviewInput extends Record<string, unknown> {
  path: string;
  filePath: string;
}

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
  touchSeq: number;
  fileOpenerAuth?: RsbPluginFileOpenerAuth;
}

const entries = new Map<string, EphemeralPluginResourceEntry>();
const instanceClearRevisions = new Map<string, number>();
const latestPrefRevisions = new Map<string, number>();
const disabledInstances = new Set<string>();
const retiredPrefEpochs = new Set<string>();
const listeners = new Set<() => void>();
let activePrefEpoch: string | null = null;
let lastKnownOwner: DataOwnerGeneration = getDataOwnerGeneration();
let entryTouchSeq = 0;
let version = 0;
let fileOpenerPushSubscribedOn: unknown = null;
let fileOpenerPushUnsubscribe: (() => void) | null = null;

function notify(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function ensureFileOpenerPushSubscribed(): void {
  if (typeof window === 'undefined') return;
  const subscribePush = window.electronAPI?.ghosts?.onFileOpenerChanged;
  if (typeof subscribePush !== 'function') return;
  if (fileOpenerPushSubscribedOn === subscribePush) return;
  fileOpenerPushUnsubscribe?.();
  fileOpenerPushSubscribedOn = subscribePush;
  fileOpenerPushUnsubscribe = subscribePush((payload, ownerStamp) => {
    applyPluginFileOpenerPreferenceChange(payload, ownerStamp);
  });
}

function reconcilePrefEpoch(incomingEpoch: string | undefined): boolean {
  if (typeof incomingEpoch !== 'string' || incomingEpoch.length === 0) return true;
  if (retiredPrefEpochs.has(incomingEpoch)) return false;
  if (activePrefEpoch === null) {
    activePrefEpoch = incomingEpoch;
    return true;
  }
  if (activePrefEpoch !== incomingEpoch) {
    retiredPrefEpochs.add(activePrefEpoch);
    activePrefEpoch = incomingEpoch;
    latestPrefRevisions.clear();
    disabledInstances.clear();
  }
  return true;
}

export function applyPluginFileOpenerPreferenceChange(
  payload: PluginFileOpenerChangedPayload,
  ownerStamp?: DataOwnerPushStamp,
): void {
  if (
    !payload ||
    typeof payload.instanceId !== 'string' ||
    payload.instanceId.length === 0 ||
    typeof payload.enabled !== 'boolean' ||
    typeof payload.revision !== 'number' ||
    !Number.isSafeInteger(payload.revision) ||
    payload.revision < 0 ||
    (payload.epoch !== undefined &&
      (typeof payload.epoch !== 'string' || payload.epoch.length === 0))
  ) {
    return;
  }
  if (ownerStamp !== undefined && !isDataOwnerPushStampCurrent(ownerStamp)) return;
  if (!reconcilePrefEpoch(payload.epoch)) return;
  const prevRev = latestPrefRevisions.get(payload.instanceId) ?? -1;
  if (payload.revision < prevRev) return;
  latestPrefRevisions.set(payload.instanceId, payload.revision);
  if (!payload.enabled) {
    disabledInstances.add(payload.instanceId);
    clearEphemeralPluginResourceInputsForInstance(payload.instanceId);
  } else {
    disabledInstances.delete(payload.instanceId);
  }
}

function isEntryRevokedByPreference(entry: EphemeralPluginResourceEntry): boolean {
  if (disabledInstances.has(entry.instanceId)) return true;
  const entryPrefRev = entry.fileOpenerAuth?.prefRevision;
  const entryPrefEpoch = entry.fileOpenerAuth?.prefEpoch;
  const sameEpoch =
    entryPrefEpoch === undefined ||
    activePrefEpoch === null ||
    entryPrefEpoch === activePrefEpoch;
  if (sameEpoch && entryPrefRev !== undefined) {
    const knownRev = latestPrefRevisions.get(entry.instanceId);
    if (knownRev !== undefined && knownRev > entryPrefRev) return true;
  }
  return false;
}

function subscribe(listener: () => void): () => void {
  ensureFileOpenerPushSubscribed();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

subscribeDataOwnerGeneration(() => {
  const nextOwner = getDataOwnerGeneration();
  const ownerChanged =
    nextOwner.dataOwnerId !== lastKnownOwner.dataOwnerId ||
    nextOwner.generation !== lastKnownOwner.generation;
  lastKnownOwner = nextOwner;
  if (!ownerChanged) return;
  activePrefEpoch = null;
  retiredPrefEpochs.clear();
  disabledInstances.clear();
  latestPrefRevisions.clear();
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
  ensureFileOpenerPushSubscribed();
  if (!reconcilePrefEpoch(fileOpenerAuth?.prefEpoch)) return;
  const incomingPrefRev = fileOpenerAuth?.prefRevision;
  const knownRev = latestPrefRevisions.get(instanceId);
  if (incomingPrefRev !== undefined) {
    if (knownRev !== undefined && incomingPrefRev < knownRev) return;
    if (knownRev === incomingPrefRev && disabledInstances.has(instanceId)) return;
    if (knownRev === undefined || incomingPrefRev > knownRev) {
      latestPrefRevisions.set(instanceId, incomingPrefRev);
      disabledInstances.delete(instanceId);
    }
  } else if (disabledInstances.has(instanceId)) {
    return;
  }
  entryTouchSeq += 1;
  entries.set(key, {
    instanceId,
    input,
    ownerGeneration: getDataOwnerGeneration(),
    approvalToken,
    touchSeq: entryTouchSeq,
    ...(fileOpenerAuth ? { fileOpenerAuth } : {}),
  });
  notify();
}

function parseEphemeralPluginResourceTarget(
  key: string,
  instanceId: string,
): { scope: 'global' | 'task'; sessionId: string | null; resourceViewId: string } | null {
  const globalPrefix = `global:${instanceId}:`;
  if (key.startsWith(globalPrefix)) {
    const resourceViewId = key.slice(globalPrefix.length);
    if (!resourceViewId || resourceViewId.includes(':')) return null;
    return { scope: 'global', sessionId: null, resourceViewId };
  }
  if (!key.startsWith('task:')) return null;
  const lastColon = key.lastIndexOf(':');
  if (lastColon <= 'task:'.length) return null;
  const resourceViewId = key.slice(lastColon + 1);
  if (!resourceViewId || resourceViewId.includes(':')) return null;
  const beforeView = key.slice(0, lastColon);
  const instanceSuffix = `:${instanceId}`;
  if (!beforeView.endsWith(instanceSuffix)) return null;
  const sessionId = beforeView.slice('task:'.length, beforeView.length - instanceSuffix.length);
  if (!sessionId) return null;
  return { scope: 'task', sessionId, resourceViewId };
}

function buildValidatedPreviewPayload(
  entry: EphemeralPluginResourceEntry,
  scope: 'global' | 'task',
  resourceViewId: string,
): SidebarTabPluginFilePreviewPayload | null {
  if (!entry.fileOpenerAuth) return null;
  if (!isDataOwnerGenerationCurrent(entry.ownerGeneration)) return null;
  if (isEntryRevokedByPreference(entry)) return null;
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
    instanceId: entry.instanceId,
    resourceViewId,
    scope,
    resourceInput: buildAuthorizedPluginFilePreviewInput(
      entry.fileOpenerAuth.filePath,
      entry.fileOpenerAuth.workingDir,
    ),
    fileOpenerAuth: entry.fileOpenerAuth,
  };
}

export function readEphemeralPluginFilePreviewPayload(params: {
  sessionId: string | null;
  instanceId: string;
  resourceViewId: string;
}): SidebarTabPluginFilePreviewPayload | null {
  ensureFileOpenerPushSubscribed();
  const { sessionId, instanceId, resourceViewId } = params;
  if (!instanceId || !resourceViewId) return null;
  const scope: 'global' | 'task' = sessionId === null ? 'global' : 'task';
  const key =
    scope === 'task'
      ? taskPluginResourceKey(sessionId!, instanceId, resourceViewId)
      : globalPluginResourceKey(instanceId, resourceViewId);
  const entry = entries.get(key);
  if (!entry || entry.instanceId !== instanceId) return null;
  return buildValidatedPreviewPayload(entry, scope, resourceViewId);
}

export interface ListEphemeralPluginFilePreviewOptions {
  maxItems?: number;
  sessionId?: string;
  activeSessionId?: string | null;
  activeTabKey?: string | null;
  liveKeys?: ReadonlySet<string>;
}

export function listEphemeralPluginFilePreviewHandoffs(
  options: number | ListEphemeralPluginFilePreviewOptions = 20,
): RsbWindowPluginFilePreviewHandoff[] {
  ensureFileOpenerPushSubscribed();
  const opts: ListEphemeralPluginFilePreviewOptions =
    typeof options === 'number' ? { maxItems: options } : options;
  const maxItems = opts.maxItems ?? 20;
  const ranked: Array<{
    tier: number;
    touchSeq: number;
    handoff: RsbWindowPluginFilePreviewHandoff;
  }> = [];
  for (const [key, entry] of entries) {
    const target = parseEphemeralPluginResourceTarget(key, entry.instanceId);
    if (!target) continue;
    if (opts.sessionId !== undefined) {
      if (target.scope !== 'task' || target.sessionId !== opts.sessionId) continue;
    }
    const payload = buildValidatedPreviewPayload(entry, target.scope, target.resourceViewId);
    if (!payload) continue;
    const isActive = opts.activeTabKey !== undefined && opts.activeTabKey !== null && key === opts.activeTabKey;
    const isLive = opts.liveKeys?.has(key) === true;
    const isActiveSession =
      target.scope === 'task' &&
      opts.activeSessionId !== undefined &&
      opts.activeSessionId !== null &&
      target.sessionId === opts.activeSessionId;
    let tier = 3;
    if (isActive) tier = 0;
    else if (isActiveSession && (!opts.liveKeys || isLive)) tier = 1;
    else if (isLive) tier = 2;
    ranked.push({
      tier,
      touchSeq: entry.touchSeq,
      handoff: {
        sessionId: target.sessionId,
        ...payload,
      },
    });
  }
  ranked.sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : b.touchSeq - a.touchSeq));
  return ranked.slice(0, maxItems).map((item) => item.handoff);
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
  ensureFileOpenerPushSubscribed();
  if (!key || !ghost || !ghost.enabled || ghost.approval.state !== 'approved') return undefined;
  const entry = entries.get(key);
  if (!entry) return undefined;
  if (!isDataOwnerGenerationCurrent(entry.ownerGeneration)) return undefined;
  if (isEntryRevokedByPreference(entry)) return undefined;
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
    latestPrefRevisions.clear();
    disabledInstances.clear();
    retiredPrefEpochs.clear();
    activePrefEpoch = null;
    lastKnownOwner = getDataOwnerGeneration();
    entryTouchSeq = 0;
    fileOpenerPushUnsubscribe?.();
    fileOpenerPushUnsubscribe = null;
    fileOpenerPushSubscribedOn = null;
    notify();
  },
  size(): number {
    return entries.size;
  },
};
