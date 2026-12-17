import { startHostLocalAgent, type LocalAgentHostPorts } from '../agent/wave4/localAgentHostCore.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { LocalAgentPrompt } from '../../../desktop/src/main/local-agent/serviceCore.js';

export const localAgentPromptFields = {
  ticket: 'required', title: 'required', message: 'required', detail: 'required',
  confirmText: 'required', cancelText: 'required',
} satisfies ResultFields<LocalAgentPrompt & { ticket: string }>;

export async function assembleLocalAgent(ports: LocalAgentHostPorts) {
  const agent = await startHostLocalAgent(ports);
  const bindings = {
    'local-agent:connections': (_, ctx) => agent.connections(ctx),
    'local-agent:developer-connection': (_, ctx) => agent.developerConnection(ctx),
    'local-agent:revoke': ([id], ctx) => agent.revoke(ctx, id),
    'local-agent:set-create-visible-sessions': ([id, enabled], ctx) => agent.preference(ctx, id, enabled),
    'local-agent:confirmation:answer': ([body], ctx) => agent.confirmation(ctx, body),
  } satisfies Record<string, HostIpcBinding>;
  return { bindings, registered: agent.registered, close: agent.close, closing: agent.closing };
}
