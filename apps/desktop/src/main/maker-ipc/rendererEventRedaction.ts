import { createHash } from 'node:crypto';
import type { AgentEvent } from '@cindy/maker-core';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { HOST_TURN_EVENT_TYPES, type HostTurnMark } from '@cindy/maker-shared';
import { redactToolInputForUntrustedBoundary } from '../toolInputRedaction.js';

export const HOST_TURN_RUNTIME_CACHE_MAX_ENTRIES = 256;
const hostTurnRuntimeCache = new Map<string, string>();
let lastHostTurnInstanceId = '';
let lastHostTurnRuntime = '';

function cachedHostTurnRuntime(instanceId: string): string {
  if (instanceId === lastHostTurnInstanceId) return lastHostTurnRuntime;
  const cached = hostTurnRuntimeCache.get(instanceId);
  if (cached !== undefined) {
    hostTurnRuntimeCache.delete(instanceId);
    hostTurnRuntimeCache.set(instanceId, cached);
    lastHostTurnInstanceId = instanceId;
    lastHostTurnRuntime = cached;
    return cached;
  }
  const runtime = createHash('sha256').update(instanceId).digest('base64url').slice(0, 22);
  if (hostTurnRuntimeCache.size >= HOST_TURN_RUNTIME_CACHE_MAX_ENTRIES) {
    const oldestKey = hostTurnRuntimeCache.keys().next().value;
    if (oldestKey !== undefined) hostTurnRuntimeCache.delete(oldestKey);
  }
  hostTurnRuntimeCache.set(instanceId, runtime);
  lastHostTurnInstanceId = instanceId;
  lastHostTurnRuntime = runtime;
  return runtime;
}

export function resetHostTurnRuntimeCacheForTesting(): void {
  hostTurnRuntimeCache.clear();
  lastHostTurnInstanceId = '';
  lastHostTurnRuntime = '';
}

export function getHostTurnRuntimeCacheSizeForTesting(): number {
  return hostTurnRuntimeCache.size;
}

export function hostTurnFor(event: AgentEvent): HostTurnMark | undefined {
  if (!HOST_TURN_EVENT_TYPES.has(event.type) || event.turnScope === 'background') return undefined;
  const instanceId = event.sessionInstanceId;
  const seq = event.sessionTurnGeneration;
  if (typeof instanceId !== 'string' || !instanceId) return undefined;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) return undefined;
  return { runtime: cachedHostTurnRuntime(instanceId), seq };
}

export function redactEventForRenderer(event: AgentEvent): AgentEvent {
  const rendererEvent = { ...event };
  delete rendererEvent.turnAttemptToken;
  delete rendererEvent.backgroundTurnStartedAt;
  delete rendererEvent.sessionTurnGeneration;
  delete rendererEvent.sessionInstanceId;
  delete rendererEvent.runtimeRecovery;
  delete rendererEvent.hostTurn;
  const hostTurn = hostTurnFor(event);
  if (hostTurn) rendererEvent.hostTurn = hostTurn;
  if (!event.data || typeof event.data !== 'object') return rendererEvent;

  const data = event.data as Record<string, unknown>;
  const safeData = { ...data };
  let changed = false;
  if ('processMedia' in safeData) {
    delete safeData.processMedia;
    changed = true;
  }
  if (
    typeof safeData.toolName === 'string' &&
    Object.prototype.hasOwnProperty.call(safeData, 'input')
  ) {
    const redactedInput = redactToolInputForUntrustedBoundary(safeData.toolName, safeData.input);
    if (redactedInput !== safeData.input) {
      safeData.input = redactedInput;
      changed = true;
    }
  }
  if (event.type === 'agent_task_update') {
    for (const key of [
      'subagentObservation',
      'subagentTranscript',
      'subagentTranscriptChildren',
      'subagentParentContext',
      'acpMetricEpoch',
      'acpToolUseKeys',
      'returnedResult',
      'returnedResultEmpty',
      'returnedResultTruncated',
    ]) {
      if (!(key in safeData)) continue;
      delete safeData[key];
      changed = true;
    }
  }
  for (const key of ['message', 'sdkError'] as const) {
    if (typeof safeData[key] === 'string') {
      const redacted = redactSensitiveText(safeData[key]);
      if (redacted !== safeData[key]) {
        safeData[key] = redacted;
        changed = true;
      }
    }
  }

  if (event.type === 'done' && safeData.raw && typeof safeData.raw === 'object') {
    const raw = { ...(safeData.raw as Record<string, unknown>) };
    if (raw.error && typeof raw.error === 'object') {
      const error = { ...(raw.error as Record<string, unknown>) };
      for (const key of ['message', 'detail', 'sdkError', 'additionalDetails'] as const) {
        if (typeof error[key] === 'string') {
          const redacted = redactSensitiveText(error[key]);
          if (redacted !== error[key]) {
            error[key] = redacted;
            changed = true;
          }
        }
      }
      raw.error = error;
    }
    safeData.raw = raw;
  }

  return changed ? ({ ...rendererEvent, data: safeData } as AgentEvent) : rendererEvent;
}
