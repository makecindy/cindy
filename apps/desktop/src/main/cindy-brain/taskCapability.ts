import { ghostPermissionItems, isGhostHostToolGroupExplicitlyApproved, type InstalledGhost } from '../../shared/ghost.js';
import type { GhostInstallConsentFacts } from '../../shared/ghostInstallConsent.js';
import type { GhostHostToolGroup } from '@cindy/plugin-protocol';

export class PluginTaskApprovalGate {
  private readonly attempts = new Map<string, { identity: string; pending: boolean }>();

  async request(id: string, identity: string, explicit: boolean, attempt: () => Promise<boolean>): Promise<boolean> {
    const previous = this.attempts.get(id);
    if (previous?.pending || (previous?.identity === identity && !explicit)) return false;
    const state = { identity, pending: true };
    this.attempts.set(id, state);
    try {
      const approved = await attempt();
      if (approved && this.attempts.get(id) === state) this.attempts.delete(id);
      return approved;
    } finally {
      state.pending = false;
    }
  }
}

export function hasPluginTaskApproval(ghost: InstalledGhost | null | undefined): boolean {
  return (
    ghost?.enabled === true &&
    ghost.manifest.agent?.tasks === true &&
    ghost.approval?.state === 'approved' &&
    ghost.taskCapabilityApproved === true
  );
}

export function hasPluginTargetApproval(ghost: InstalledGhost | null | undefined): boolean {
  return hasPluginTaskApproval(ghost) && ghost?.manifest.agent?.targets === true && ghost.targetCapabilityApproved === true;
}

export function hasPluginDelegationApproval(ghost: InstalledGhost | null | undefined): boolean {
  return hasPluginTargetApproval(ghost) && ghost?.manifest.agent?.delegation === true && ghost.delegationCapabilityApproved === true;
}

export type PluginTaskCapability = 'tasks' | 'targets' | 'delegation' | 'observe' | 'companions' | 'checks';

export function pluginDeclaresCapability(manifest: InstalledGhost['manifest'], capability: PluginTaskCapability): boolean {
  return capability === 'observe' || capability === 'companions' || capability === 'checks'
    ? manifest.agent?.[capability] === true : manifest.agent?.tasks === true;
}

export function hasPluginHostToolGroupApproval(
  ghost: Pick<InstalledGhost, 'enabled' | 'approval' | 'manifest' | 'approvedGroupHostTools'> | null | undefined,
  group: GhostHostToolGroup,
): boolean {
  return ghost?.enabled === true && ghost.approval.state === 'approved' &&
    isGhostHostToolGroupExplicitlyApproved(ghost, group);
}

export function pluginCapabilityApproval(capability: PluginTaskCapability): (ghost: InstalledGhost | null | undefined) => boolean {
  return capability === 'checks' ? hasPluginChecksApproval : capability === 'companions' ? hasPluginCompanionsApproval : capability === 'observe' ? hasPluginObserveApproval
    : capability === 'delegation' ? hasPluginDelegationApproval : capability === 'targets' ? hasPluginTargetApproval : hasPluginTaskApproval;
}

export function hasPluginCompanionsApproval(ghost: InstalledGhost | null | undefined): boolean {
  return (
    ghost?.enabled === true &&
    ghost.manifest.agent?.companions === true &&
    ghost.approval?.state === 'approved' &&
    ghost.companionsCapabilityApproved === true
  );
}

export function hasPluginObserveApproval(ghost: InstalledGhost | null | undefined): boolean {
  return (
    ghost?.enabled === true &&
    ghost.manifest.agent?.observe === true &&
    ghost.approval?.state === 'approved' &&
    ghost.observeCapabilityApproved === true
  );
}

export async function ensurePluginTaskApproval(
  id: string,
  deps: {
    getGhost(id: string): InstalledGhost | null;
    isCurrent(): boolean;
    confirm(facts: GhostInstallConsentFacts): Promise<boolean>;
    approve(id: string, revision: string, isCurrent: () => boolean): Promise<boolean>;
  },
  capability: PluginTaskCapability = 'tasks',
): Promise<boolean> {
  const ghost = deps.getGhost(id);
  if (!deps.isCurrent()) return false;
  if (pluginCapabilityApproval(capability)(ghost)) return true;
  if (
    !ghost?.enabled ||
    !pluginDeclaresCapability(ghost.manifest, capability) ||
    ghost.approval?.state !== 'approved' ||
    (capability === 'targets' && (!hasPluginTaskApproval(ghost) || ghost.manifest.agent?.targets !== true)) ||
    (capability === 'delegation' && (!hasPluginTargetApproval(ghost) || ghost.manifest.agent?.delegation !== true))
  )
    return false;
  const revision = ghost.approval.revision;
  const permissions = ghostPermissionItems(ghost.manifest).filter((item) => item.kind !== 'tool');
  const added = permissions.filter((item) => item.key === `agent:${capability}`);
  if (added.length !== 1) return false;
  const confirmed = await deps.confirm({
    kind: 'update',
    ghostId: id,
    name: ghost.manifest.name,
    version: ghost.manifest.version,
    previousVersion: ghost.manifest.version,
    added,
    removed: [],
    unchangedCount: permissions.length - added.length,
    builtinOauthClientChanged: false,
  });
  if (!confirmed || !deps.isCurrent()) return false;
  return deps.approve(id, revision, deps.isCurrent);
}

export function hasPluginChecksApproval(ghost: InstalledGhost | null | undefined): boolean {
  return ghost?.enabled === true && ghost.manifest.agent?.checks === true &&
    ghost.approval?.state === 'approved' && ghost.checksCapabilityApproved === true;
}
