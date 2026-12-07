import { isValidPluginNamespace } from '@cindy/plugin-protocol';
import type { PluginUninstallTarget } from 'cindy-tools';
import { z } from 'zod';
import { ghostInstallApprovalToken, isValidGhostId, type InstalledGhost } from '../../shared/ghost.js';
import { installedGhostPhysicalRelId, installedGhostStoragePart, isPluginInstanceKey } from '../../shared/pluginIdentity.js';
import type { PluginUninstallConfirmation, PluginUninstallIdentity } from '../../shared/pluginManagement.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const namespace = z.string().min(1).max(128).refine(isValidPluginNamespace).nullable().optional();
const ghostId = z.string().refine(isValidGhostId);
const instanceId = z.string().max(256).refine(isPluginInstanceKey);
const selectorSchema = z.object({ ghostId, namespace, instanceId: instanceId.optional() }).strict();

export const agentPluginUninstallRequestSchema = z.object({
  kind: z.literal('uninstall'), target: selectorSchema,
}).strict();
export type AgentPluginUninstallRequest = z.infer<typeof agentPluginUninstallRequestSchema>;

export const pluginUninstallConfirmationSchema = z.object({
  ghost_id: ghostId, instance_id: instanceId, namespace, installed_version: z.string().min(1),
}).strict();

type PluginSelector = Omit<PluginUninstallTarget, 'device'>;
type CommitUninstall = (assertCurrent: () => void) => Promise<void>;
export type PrepareAgentPluginUninstall = (
  target: PluginSelector, assertCurrent: () => void,
) =>
  | { ok: true; target: PluginUninstallConfirmation; commit: CommitUninstall }
  | { ok: false; errorCode: string; candidates?: PluginUninstallIdentity[] };

function uninstallIdentity(ghost: InstalledGhost): PluginUninstallIdentity {
  return {
    ghost_id: ghost.manifest.id,
    instance_id: installedGhostStoragePart(ghost),
    ...(ghost.namespaceState === 'confirmed' && ghost.namespace !== undefined ? { namespace: ghost.namespace } : {}),
  };
}

/** Management uses the installed roster, including disabled and older unconfirmed installs. */
export function createAgentPluginUninstallPreparer(
  list: () => readonly InstalledGhost[],
  bind: (ghost: InstalledGhost) => CommitUninstall,
): PrepareAgentPluginUninstall {
  return (target, assertCurrent) => {
    assertCurrent();
    const parsed = selectorSchema.safeParse(target);
    if (!parsed.success) return { ok: false, errorCode: 'INVALID_PARAMS' };
    const matches = list().filter(ghost =>
      ghost.manifest.id === target.ghostId &&
      (target.instanceId === undefined || installedGhostStoragePart(ghost) === target.instanceId) &&
      (target.namespace === undefined || (ghost.namespaceState === 'confirmed' && ghost.namespace === target.namespace)));
    assertCurrent();
    if (matches.length > 1) return { ok: false, errorCode: 'GHOST_AMBIGUOUS', candidates: matches.map(uninstallIdentity) };
    const ghost = matches[0];
    if (!ghost) return { ok: false, errorCode: 'GHOST_NOT_FOUND' };
    // Bundled packages can still be removed by the user in the Plugins page.
    if (ghost.builtin) return { ok: false, errorCode: 'GHOST_PROTECTED' };
    return {
      ok: true,
      target: { ...uninstallIdentity(ghost), installed_version: ghost.manifest.version },
      commit: bind(ghost),
    };
  };
}

/** Recheck the confirmed installation before the platform's normal uninstall commit. */
export function bindAgentPluginUninstall(
  ghost: InstalledGhost,
  find: (id: string) => InstalledGhost | null | undefined,
  uninstall: (id: string, approval: string, assertCurrent: () => void) => Promise<void>,
): CommitUninstall {
  const id = installedGhostStoragePart(ghost);
  const physicalId = installedGhostPhysicalRelId(ghost);
  const approval = ghostInstallApprovalToken(ghost.approval);
  const { namespace: expectedNamespace, namespaceState, manifest: { id: ghostId, version } } = ghost;
  return assertCurrent => uninstall(id, approval, () => {
    assertCurrent();
    const latest = find(id);
    if (!latest || latest.builtin || installedGhostStoragePart(latest) !== id ||
        installedGhostPhysicalRelId(latest) !== physicalId || latest.namespaceState !== namespaceState ||
        latest.namespace !== expectedNamespace || latest.manifest.id !== ghostId ||
        latest.manifest.version !== version || ghostInstallApprovalToken(latest.approval) !== approval) {
      throwIpcError('PRECONDITION_FAILED', 'The confirmed plugin installation changed');
    }
  });
}
