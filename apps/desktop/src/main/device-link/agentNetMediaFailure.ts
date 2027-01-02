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

export type MediaSlotFailure = 'session_boundary' | 'slot_or_relay_mismatch' | 'identity_unavailable'
  | 'cert_expired' | 'network_mismatch';
type MediaBackendFailure = MediaSlotFailure | 'backend_missing' | 'client_unavailable' | 'grant_mismatch'
  | 'scope_changed' | 'owner_changed' | 'selection_changed';

const backendReasons = new WeakMap<object, MediaBackendFailure>();

export function agentNetMediaBackendError(
  message: 'AGENT_NET_MEDIA_SOURCE_UNAVAILABLE' | 'AGENT_NET_OWNER_CHANGED', reason: MediaBackendFailure,
): Error {
  const error = new Error(message);
  backendReasons.set(error, reason);
  return error;
}

export function agentNetMediaBackendReason(error: object): MediaBackendFailure | undefined {
  return backendReasons.get(error);
}
