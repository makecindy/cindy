import { PluginTaskApprovalGate } from '../../../desktop/src/main/cindy-brain/taskCapability.js';

const gates = new WeakMap<object, PluginTaskApprovalGate>();

export function pluginTaskApprovalGate(manager: object): PluginTaskApprovalGate {
  let gate = gates.get(manager);
  if (!gate) gates.set(manager, gate = new PluginTaskApprovalGate());
  return gate;
}
