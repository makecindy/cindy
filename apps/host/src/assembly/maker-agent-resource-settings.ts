import { AGENT_RESOURCE_SETTINGS_RESULT_FIELDS, agentResourceSettingsIpcBindings } from '../ipc-bindings/agent-resource-settings.js';
import type { HostFamilyAssembly } from './context.js';

export const makerAgentResourceSettingsFamily: HostFamilyAssembly = {
  family: 'maker-agent-resource-settings',
  resultFields: AGENT_RESOURCE_SETTINGS_RESULT_FIELDS,
  bind: ctx => agentResourceSettingsIpcBindings({ agentResourceSettings: { ...ctx.ownerIngress } }),
};
