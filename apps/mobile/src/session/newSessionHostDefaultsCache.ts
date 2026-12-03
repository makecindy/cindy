import { subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { getColdStartValue, putColdStartValue } from './mobileColdStartCache';
import type { NewSessionAgentKind, NewSessionRuntime } from './newSession';

export interface NewSessionHostDefaults {
  deviceId: string;
  byAgent: Partial<Record<NewSessionAgentKind, NewSessionRuntime | null>>;
}

// Display/default-selection snapshots only. Provider availability and submission
// still use the live catalog. Refresh on each visit without hiding cached values.
const cache = new Map<string, NewSessionHostDefaults>();
export const clearNewSessionHostDefaults = () => cache.clear();
subscribeMobileAuthOwner(clearNewSessionHostDefaults);

export function getNewSessionHostDefaults(deviceId: string): NewSessionHostDefaults | null {
  const cached = cache.get(deviceId);
  if (cached) return cached;
  const byAgent = getColdStartValue('defaults', deviceId);
  return byAgent ? { deviceId, byAgent } : null;
}

export function cacheNewSessionHostDefaults(
  next: NewSessionHostDefaults,
  expected: NewSessionHostDefaults | null,
): NewSessionHostDefaults {
  const current = cache.get(next.deviceId);
  // Only the engines changed during this read outrank its response. A manual
  // Codex choice must not discard fresh Pi/Claude defaults from the same read.
  const byAgent = { ...next.byAgent };
  if (current && current !== expected) {
    for (const agent of Object.keys(current.byAgent) as NewSessionAgentKind[]) {
      if (current.byAgent[agent] !== expected?.byAgent[agent]) {
        byAgent[agent] = current.byAgent[agent];
      }
    }
  }
  const merged = { ...next, byAgent };
  putColdStartValue('defaults', next.deviceId, byAgent);
  cache.set(next.deviceId, merged);
  return merged;
}

export function rememberNewSessionHostRuntime(deviceId: string, runtime: NewSessionRuntime): void {
  const current = getNewSessionHostDefaults(deviceId);
  cacheNewSessionHostDefaults({
    deviceId,
    byAgent: { ...current?.byAgent, [runtime.agentKind]: runtime },
  }, current);
}
