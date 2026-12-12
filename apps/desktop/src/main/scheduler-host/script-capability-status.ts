import { SCRIPT_CAPABILITIES, type ScriptCapability } from '@cindy/maker-scheduler';

import {
  SCRIPT_CAPABILITY_GHOST_IDS, resolveScriptGhost, xdScriptGhostIdFor,
  type ScriptGhostResolverRuntime,
} from './script-capability-ghosts.js';

export type ScriptCapabilityRuntimeState = 'ok' | 'ghost-missing' | 'ghost-asleep';

export interface ScriptCapabilityStatus {
  capability: ScriptCapability;
  state: ScriptCapabilityRuntimeState;
  ghostName?: string;
}

export interface GhostStateSnapshot {
  id: string;
  name: string;
  enabled: boolean;
}

export function resolveScriptCapabilityStatuses(
  runtime: ScriptGhostResolverRuntime,
): ScriptCapabilityStatus[] {
  return SCRIPT_CAPABILITIES.map((capability) => {
    const ghostIds = SCRIPT_CAPABILITY_GHOST_IDS[capability];
    if (!ghostIds) return { capability, state: 'ok' as const };
    const resolution = resolveScriptGhost(runtime, ghostIds);
    if (resolution.state === 'ok') return { capability, state: 'ok' as const };
    if (resolution.state === 'ghost-asleep') {
      return { capability, state: 'ghost-asleep' as const, ghostName: resolution.ghost.manifest.name };
    }
    return { capability, state: 'ghost-missing' as const, ghostName: resolution.ghostId };
  });
}

export function resolveScriptCapabilityStatusesFromGhostStates(
  ghosts: readonly GhostStateSnapshot[],
): ScriptCapabilityStatus[] {
  return SCRIPT_CAPABILITIES.map((capability) => {
    const depId = xdScriptGhostIdFor(capability);
    if (!depId) return { capability, state: 'ok' as const };
    const ghost = ghosts.find((g) => g.id === depId);
    if (!ghost) return { capability, state: 'ghost-missing' as const, ghostName: depId };
    if (!ghost.enabled) return { capability, state: 'ghost-asleep' as const, ghostName: ghost.name };
    return { capability, state: 'ok' as const };
  });
}
