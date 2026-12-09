import { SCRIPT_CAPABILITIES, type ScriptCapability } from '@cindy/maker-scheduler';

const CAPABILITY_GHOST_DEPS: Partial<Record<ScriptCapability, string>> = {
  'jira.read': 'xd-atlassian',
  'jira.comment': 'xd-atlassian',
  'feishu.read': 'xd-feishu',
};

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
  ghosts: readonly GhostStateSnapshot[],
): ScriptCapabilityStatus[] {
  return SCRIPT_CAPABILITIES.map((capability) => {
    const depId = CAPABILITY_GHOST_DEPS[capability];
    if (!depId) return { capability, state: 'ok' as const };
    const ghost = ghosts.find((g) => g.id === depId);
    if (!ghost) return { capability, state: 'ghost-missing' as const, ghostName: depId };
    if (!ghost.enabled) return { capability, state: 'ghost-asleep' as const, ghostName: ghost.name };
    return { capability, state: 'ok' as const };
  });
}
