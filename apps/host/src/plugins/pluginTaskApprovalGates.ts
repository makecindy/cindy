import { PluginTaskApprovalGate } from '../../../desktop/src/main/cindy-brain/taskCapability.js';
import { ghostInstallApprovalToken, type GhostInstallApproval } from '../../../desktop/src/shared/ghost.js';

const gates = new WeakMap<object, PluginTaskApprovalGate>();

export function pluginTaskApprovalGate(manager: object): PluginTaskApprovalGate {
  let gate = gates.get(manager);
  if (!gate) gates.set(manager, gate = new PluginTaskApprovalGate());
  return gate;
}

export function pluginTaskApprovalIdentity(
  owner: { dataOwnerId: string | null; ownerGeneration: number },
  approval: GhostInstallApproval | undefined,
): string {
  return JSON.stringify([owner.dataOwnerId, owner.ownerGeneration, ghostInstallApprovalToken(approval)]);
}
