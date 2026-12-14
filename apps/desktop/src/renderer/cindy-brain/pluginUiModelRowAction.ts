import { useSyncExternalStore } from 'react';
import { PROVIDER_GROUP_CHANGED_CHANNEL } from '@cindy/device-link';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { ghostInstallApprovalToken } from '../../shared/ghost';
import { readPluginUiEntries, type PluginUiEntry } from './PluginUiContributions';

export interface ModelPickerRowActionTarget {
  providerId: string;
  modelId: string;
  agent: 'claude-code' | 'codex' | 'pi' | 'acp';
  providerName?: string;
  modelName?: string;
  agentDeviceId?: string;
  effort?: string;
  fast?: boolean | 'ultrafast';
}

export interface ModelPickerRowActionOutcome {
  status: 'ok' | 'error' | 'unsupported';
  latencyMs?: number;
  summary?: string;
  detail?: string;
}

export type ModelPickerRowActionState =
  | { status: 'running'; requestId: string }
  | (ModelPickerRowActionOutcome & { updatedAt: number });

const RESULT_TTL_MS = 5 * 60_000;
const MAX_RESULTS = 100;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let unsubscribeProviders: (() => void) | undefined;
let unsubscribeRemoteProviders: (() => void) | undefined;
const states = new Map<string, ModelPickerRowActionState>();
const controllers = new Map<string, { requestId: string; controller: AbortController }>();
const listeners = new Set<() => void>();

function pruneResults() {
  const cutoff = Date.now() - RESULT_TTL_MS;
  const results: string[] = [];
  let nextExpiry = Infinity;
  for (const [key, state] of states) {
    if (state.status === 'running') continue;
    if (state.updatedAt <= cutoff) states.delete(key);
    else results.push(key);
  }
  const excess = Math.max(0, results.length - MAX_RESULTS);
  for (const key of results.slice(0, excess)) states.delete(key);
  for (const state of states.values()) {
    if (state.status !== 'running') nextExpiry = Math.min(nextExpiry, state.updatedAt + RESULT_TTL_MS);
  }
  if (expiryTimer !== undefined) clearTimeout(expiryTimer);
  expiryTimer = Number.isFinite(nextExpiry) ? setTimeout(notify, Math.max(0, nextExpiry - Date.now())) : undefined;
  if (!states.size && !controllers.size) {
    unsubscribeProviders?.();
    unsubscribeProviders = undefined;
    unsubscribeRemoteProviders?.();
    unsubscribeRemoteProviders = undefined;
  }
}

function notify() {
  pruneResults();
  for (const listener of listeners) listener();
}

function clearAllStates() {
  if (!controllers.size && !states.size) return;
  for (const active of controllers.values()) active.controller.abort();
  controllers.clear();
  states.clear();
  notify();
}

subscribeDataOwnerGeneration(clearAllStates);

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseOutcomePayload(value: unknown): ModelPickerRowActionOutcome | null {
  if (!isPlainObject(value)) return null;
  const status = value.status;
  if (status !== 'ok' && status !== 'error' && status !== 'unsupported') return null;
  const latencyMs = typeof value.latencyMs === 'number' && Number.isFinite(value.latencyMs) && value.latencyMs >= 0
    ? Math.round(value.latencyMs)
    : undefined;
  const summary = typeof value.summary === 'string' && value.summary.trim()
    ? value.summary.trim().slice(0, 200)
    : undefined;
  const detail = typeof value.detail === 'string' && value.detail.trim()
    ? value.detail.trim().slice(0, 2000)
    : undefined;
  return {
    status,
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...(summary ? { summary } : {}),
    ...(detail ? { detail } : {}),
  };
}

export function parseModelPickerRowActionResult(raw: unknown): ModelPickerRowActionOutcome | null {
  if (!isPlainObject(raw) || raw.isError === true || raw.ok === false) return null;
  if ('structuredContent' in raw) return parseOutcomePayload(raw.structuredContent);
  if (Array.isArray(raw.content)) {
    for (const block of raw.content) {
      if (!isPlainObject(block) || block.type !== 'text' || typeof block.text !== 'string') continue;
      try {
        const parsed = parseOutcomePayload(JSON.parse(block.text));
        if (parsed) return parsed;
      } catch {
        continue;
      }
    }
  }
  return parseOutcomePayload(raw);
}

export function modelPickerRowActionKey(entry: PluginUiEntry, target: ModelPickerRowActionTarget): string {
  return JSON.stringify([
    entry.instanceId,
    entry.contribution.id,
    ghostInstallApprovalToken(entry.ghost.approval),
    target.providerId,
    target.agent,
    target.modelId,
    target.agentDeviceId ?? '',
    target.effort ?? '',
    target.fast ?? false,
  ]);
}

export function readModelPickerRowActionState(cacheKey: string): ModelPickerRowActionState | undefined {
  return states.get(cacheKey);
}

export function useModelPickerRowActionState(cacheKey: string): ModelPickerRowActionState | undefined {
  return useSyncExternalStore(
    subscribe,
    () => states.get(cacheKey),
    () => states.get(cacheKey),
  );
}

function isEntryStillActive(entry: PluginUiEntry): boolean {
  return readPluginUiEntries('model-picker.row-action').some((candidate) =>
    candidate.instanceId === entry.instanceId &&
    candidate.contribution.id === entry.contribution.id &&
    candidate.ghost.dir === entry.ghost.dir &&
    ghostInstallApprovalToken(candidate.ghost.approval) === ghostInstallApprovalToken(entry.ghost.approval) &&
    JSON.stringify(candidate.contribution) === JSON.stringify(entry.contribution),
  );
}

export function cancelModelPickerRowAction(cacheKey: string): void {
  const active = controllers.get(cacheKey);
  if (!active) return;
  controllers.delete(cacheKey);
  active.controller.abort();
  if (states.get(cacheKey)?.status === 'running') {
    states.delete(cacheKey);
  }
  notify();
}

export async function runModelPickerRowAction(
  entry: PluginUiEntry,
  target: ModelPickerRowActionTarget,
  fallbackErrorMessage: string,
): Promise<void> {
  const cacheKey = modelPickerRowActionKey(entry, target);
  if (controllers.has(cacheKey)) return;
  const owner = getDataOwnerGeneration();
  const requestId = crypto.randomUUID();
  const controller = new AbortController();
  controller.signal.addEventListener('abort', () => {
    void window.electronAPI.maker.mcpApps(null, { op: 'plugin-action-cancel', requestId }).catch(() => {});
  }, { once: true });
  unsubscribeProviders ??= window.electronAPI.maker.onProvidersChanged?.(clearAllStates);
  unsubscribeRemoteProviders ??= window.electronAPI.deviceLink?.onRemotePush?.((push, stamp) => {
    if ((push.channel === 'maker:provider:changed' || push.channel === PROVIDER_GROUP_CHANGED_CHANNEL) &&
      isDeviceLinkRemotePushCurrent(push, stamp)) clearAllStates();
  });
  controllers.set(cacheKey, { requestId, controller });
  states.delete(cacheKey);
  states.set(cacheKey, { status: 'running', requestId });
  notify();
  try {
    const raw = await window.electronAPI.maker.mcpApps(null, {
      op: 'plugin-action',
      instanceId: entry.instanceId,
      id: entry.contribution.id,
      requestId,
      input: {
        model: {
          providerId: target.providerId,
          modelId: target.modelId,
          agent: target.agent,
          ...(target.providerName !== undefined ? { providerName: target.providerName } : {}),
          ...(target.modelName !== undefined ? { modelName: target.modelName } : {}),
          ...(target.agentDeviceId !== undefined ? { agentDeviceId: target.agentDeviceId } : {}),
          ...(target.effort !== undefined ? { effort: target.effort } : {}),
          ...(target.fast !== undefined ? { fast: target.fast } : {}),
        },
      },
    });
    if (!isDataOwnerGenerationCurrent(owner) || controller.signal.aborted || controllers.get(cacheKey)?.requestId !== requestId) return;
    if (!isEntryStillActive(entry)) {
      states.delete(cacheKey);
      return;
    }
    const outcome = parseModelPickerRowActionResult(raw);
    if (outcome) {
      states.delete(cacheKey);
      states.set(cacheKey, { ...outcome, updatedAt: Date.now() });
      return;
    }
    setFailure(cacheKey, fallbackErrorMessage);
  } catch {
    if (!isDataOwnerGenerationCurrent(owner) || controller.signal.aborted || controllers.get(cacheKey)?.requestId !== requestId) return;
    if (!isEntryStillActive(entry)) {
      states.delete(cacheKey);
      return;
    }
    setFailure(cacheKey, fallbackErrorMessage);
  } finally {
    if (isDataOwnerGenerationCurrent(owner) && controllers.get(cacheKey)?.requestId === requestId) {
      controllers.delete(cacheKey);
    }
    notify();
  }
}

function setFailure(cacheKey: string, fallbackErrorMessage: string) {
  states.delete(cacheKey);
  states.set(cacheKey, {
    status: 'error',
    summary: fallbackErrorMessage,
    detail: fallbackErrorMessage,
    updatedAt: Date.now(),
  });
}

export function resetModelPickerRowActionCacheForTests(): void {
  for (const active of controllers.values()) active.controller.abort();
  controllers.clear();
  states.clear();
  notify();
}
