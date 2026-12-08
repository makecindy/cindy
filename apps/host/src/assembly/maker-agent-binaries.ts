import { AGENT_BINARIES_RESULT_FIELDS, agentBinariesIpcBindings, type AgentBinariesIpcDeps } from '../ipc-bindings/agent-binaries.js';
import type { HostFamilyAssembly } from './context.js';

export type HostAgentBinariesAssemblyPorts = Pick<AgentBinariesIpcDeps['agentBinaries'], 'piKernel'>;

declare module './family-ports.js' {
  interface HostFamilySources { readonly agentBinaries: HostAgentBinariesAssemblyPorts; }
}

export const makerAgentBinariesFamily = {
  ports: { agentBinaries: 'lazy' },
  family: 'maker-agent-binaries',
  resultFields: AGENT_BINARIES_RESULT_FIELDS,
  bind: ctx => agentBinariesIpcBindings({ agentBinaries: {
    ...ctx.agentBinaries, ...ctx.ownerIngress, assertWritable: ctx.assertWritable, profileHoldGeneration: ctx.profileHoldGeneration,
  } }),
} satisfies HostFamilyAssembly;
