import type { ScriptCapability } from '@cindy/maker-scheduler';
import { FEISHU_PLUGIN_IDS, PUBLIC_FEISHU_PLUGIN_ID } from '@cindy/maker-shared/feishu-plugin';

import type { InstalledGhost } from '../../shared/ghost.js';
import { hasDeliveryNamespace } from '../../shared/pluginIdentity.js';
import { isApprovedRootPublicFeishuInstall } from '../cindy-brain/ghostTrustedPublicFeishuTarget.js';

export type ScriptGhostIds = readonly [string, ...string[]];

export const JIRA_SCRIPT_GHOST_IDS: ScriptGhostIds = ['xd-atlassian'];
export const FEISHU_SCRIPT_GHOST_IDS: ScriptGhostIds = FEISHU_PLUGIN_IDS;

export const SCRIPT_CAPABILITY_GHOST_IDS: Partial<Record<ScriptCapability, ScriptGhostIds>> = {
  'jira.read': JIRA_SCRIPT_GHOST_IDS,
  'jira.comment': JIRA_SCRIPT_GHOST_IDS,
  'feishu.read': FEISHU_SCRIPT_GHOST_IDS,
};

export function xdScriptGhostIdFor(capability: ScriptCapability): string | undefined {
  return SCRIPT_CAPABILITY_GHOST_IDS[capability]?.find((id) => id !== PUBLIC_FEISHU_PLUGIN_ID);
}

export interface ScriptGhostResolverRuntime {
  findTrustedXdGhostForScript(id: string): InstalledGhost | null;
  findTrustedPublicFeishuGhostForScript(): InstalledGhost | null;
  isScriptGhostAccountConnected(ghost: InstalledGhost): boolean;
}

interface ScriptGhostCandidate {
  ghost: InstalledGhost;
  reachesDispatcherWhileDisabled: boolean;
}

function trustedXdCandidate(
  runtime: ScriptGhostResolverRuntime,
  ghostId: string,
): ScriptGhostCandidate | null {
  const ghost = runtime.findTrustedXdGhostForScript(ghostId);
  const pendingLegacy = ghost?.namespaceState === 'pending'
    && !hasDeliveryNamespace(ghost) && ghost.approval.state === 'approved';
  if (!ghost || ghost.manifest.id !== ghostId || ghost.namespaceState === 'unconfirmed' ||
      (ghost.namespace !== 'xd' && !pendingLegacy)) {
    return null;
  }
  return { ghost, reachesDispatcherWhileDisabled: true };
}

function trustedPublicFeishuCandidate(
  runtime: ScriptGhostResolverRuntime,
): ScriptGhostCandidate | null {
  const ghost = runtime.findTrustedPublicFeishuGhostForScript();
  if (!ghost || !isApprovedRootPublicFeishuInstall(ghost)) return null;
  return { ghost, reachesDispatcherWhileDisabled: false };
}

export type ScriptGhostResolution =
  | { state: 'ok'; ghost: InstalledGhost; dispatchTarget: InstalledGhost }
  | { state: 'ghost-asleep'; ghost: InstalledGhost; dispatchTarget: InstalledGhost | null }
  | { state: 'ghost-missing'; ghostId: string; dispatchTarget: null };

export function resolveScriptGhost(
  runtime: ScriptGhostResolverRuntime,
  ghostIds: ScriptGhostIds,
): ScriptGhostResolution {
  const candidates = ghostIds.flatMap((ghostId) => {
    const candidate = ghostId === PUBLIC_FEISHU_PLUGIN_ID
      ? trustedPublicFeishuCandidate(runtime)
      : trustedXdCandidate(runtime, ghostId);
    return candidate ? [candidate] : [];
  });
  const enabled = candidates.filter((candidate) => candidate.ghost.enabled).map((candidate) => candidate.ghost);
  const preferred = enabled.length > 1
    ? enabled.find((ghost) => runtime.isScriptGhostAccountConnected(ghost)) ?? enabled[0]
    : enabled[0];
  if (preferred) return { state: 'ok', ghost: preferred, dispatchTarget: preferred };
  const asleep = candidates[0];
  if (!asleep) return { state: 'ghost-missing', ghostId: ghostIds[0], dispatchTarget: null };
  return {
    state: 'ghost-asleep',
    ghost: asleep.ghost,
    dispatchTarget: candidates.find((candidate) => candidate.reachesDispatcherWhileDisabled)?.ghost ?? null,
  };
}

export function scriptGhostUnavailableMessage(ghostIds: ScriptGhostIds): string {
  return ghostIds.length === 1
    ? 'XD plugin ' + ghostIds[0] + ' is not available in the current session'
    : 'Plugin ' + ghostIds.join(' / ') + ' is not available in the current session';
}
