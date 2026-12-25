export type AgentNetMediaFailureReason =
  | 'PEER_CLIENT_MISSING'
  | 'PEER_CERT_MISSING'
  | 'PEER_CERT_EXPIRED'
  | 'PEER_CERT_INVALID'
  | 'SHARE_CLIENT_MISSING'
  | 'SHARE_SOCKET_MISSING'
  | 'SHARE_TARGET_MISSING'
  | 'SHARE_TARGET_MISMATCH'
  | 'SHARE_GRANT_EXPIRED'
  | 'SHARE_GRANT_INVALID';

const reasons = new WeakMap<object, AgentNetMediaFailureReason>();

export function agentNetMediaPeerUnavailable(reason: AgentNetMediaFailureReason): Error {
  const error = new Error('AGENT_NET_MEDIA_PEER_UNAVAILABLE');
  reasons.set(error, reason);
  return error;
}

export function agentNetMediaFailureReason(error: object): AgentNetMediaFailureReason | undefined {
  return reasons.get(error);
}
