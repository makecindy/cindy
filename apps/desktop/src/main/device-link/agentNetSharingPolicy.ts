import type { DelegationRequest } from '@cindy/agent-net-protocol';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';

let policy: ((request: DelegationRequest) => Promise<boolean>) | null = null;
let prepare: ((client: AgentNetClient) => void) | null = null;
export function installAgentNetSharingPolicy(next: (request: DelegationRequest) => Promise<boolean>, onPrimary?: (client: AgentNetClient) => void): () => void {
  policy = next;
  prepare = onPrimary ?? null;
  return () => { if (policy === next) { policy = null; prepare = null; } };
}
export function prepareAgentNetSharingPrimary(client: AgentNetClient): void { prepare?.(client); }
export async function authorizeAgentNetSharingRequest(request: DelegationRequest): Promise<boolean> {
  return await policy?.(request) === true;
}
