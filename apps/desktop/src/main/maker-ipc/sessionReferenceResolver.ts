import type { AgentInputSessionRef, AgentInputSessionReferenceContext } from '../../shared/agentInputQueue.js';
import { getSelfDeviceId, remoteInvoke as invokeRemote } from '../device-link/index.js';
import { resolveSessionReferencesWithPorts } from './sessionReferenceResolverCore.js';

export {
  MAX_SESSION_REFERENCES,
  MAX_REFERENCE_MESSAGES,
  MAX_REFERENCE_TOKENS,
  SessionReferenceError,
  estimateReferenceTokens,
} from './sessionReferenceResolverCore.js';

export async function resolveSessionReferences(
  refs: readonly AgentInputSessionRef[] | undefined,
  options?: { inlineMessageKeys?: ReadonlySet<string> },
): Promise<AgentInputSessionReferenceContext[]> {
  return resolveSessionReferencesWithPorts({ getSelfDeviceId, invokeRemote }, refs, options);
}
