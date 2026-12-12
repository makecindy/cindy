import { AGENT_RESOURCE_SETTINGS_RESULT_FIELDS, agentResourceSettingsIpcBindings, type AgentResourceSettingsIpcDeps } from '../ipc-bindings/agent-resource-settings.js';
import type { HostFamilyAssembly } from './context.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly ownerIngress: HostOwnerIngressPorts; }
}

export const makerAgentResourceSettingsFamily = {
  ports: { ownerIngress: 'lazy' },
  family: 'maker-agent-resource-settings',
  resultFields: AGENT_RESOURCE_SETTINGS_RESULT_FIELDS,
  bind: ctx => agentResourceSettingsIpcBindings({ agentResourceSettings: { ...ctx.ownerIngress } }),
} satisfies HostFamilyAssembly;

export type HostOwnerIngressPorts = AgentResourceSettingsIpcDeps['agentResourceSettings'];
