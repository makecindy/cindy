export interface SharedTaskTransportPolicy {
  relayEnforcesAgentNet?: boolean;
  onlyEncrypted?: boolean;
}

export function sharedTaskErrorKey(
  error: unknown,
  context: 'join' | 'operation' = 'operation',
  policy?: SharedTaskTransportPolicy,
) {
  let code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (code === undefined || code === 'IPC_ERROR') {
    const message = error instanceof Error ? error.message : '';
    code = /^(?:Error invoking remote method '[^']+': Error: )?\[([A-Z0-9_]+)\]/.exec(message)?.[1];
  }
  if (code === undefined && error instanceof Error && /^AGENT_NET_[A-Z0-9_]+$/.test(error.message)) {
    code = error.message;
  }
  if (code === 'SHARED_TASK_SELF_JOIN') return 'sharedTask.selfJoin';
  if (code === 'NOT_FOUND') return context === 'join' ? 'sharedTask.invitationUnavailable' : 'sharedTask.unavailable';
  if (code === 'PERMISSION_DENIED') return context === 'join' ? 'sharedTask.invitationRenew' : 'sharedTask.permissionDenied';
  if (code === 'ACCESS_REVOKED' || code === 'DEVICE_LINK_ACCESS_REVOKED') return 'sharedTask.unavailable';
  if (code === 'DEVICE_OFFLINE') return 'sharedTask.hostOffline';
  if (code === 'REMOTE_DISABLED') return 'sharedTask.hostRemoteDisabled';
  if (code === 'AGENT_NET_SHARING_RETIRED') return 'sharedTask.agentNetRequired';
  if (code === 'AGENT_NET_SHARING_ROUTE_REQUIRED') {
    if (policy?.relayEnforcesAgentNet) return 'sharedTask.relayBlocksLegacy';
    if (policy?.onlyEncrypted) return 'sharedTask.onlyEncryptedBlocksLegacy';
    return 'sharedTask.legacyChannelBlocked';
  }
  if (code === 'AGENT_NET_ENCRYPTED_IDENTITY_REQUIRED' || code === 'AGENT_NET_IDENTITY_REFUSED') return 'sharedTask.agentNetIdentityRequired';
  if (code === 'NETWORK_UNAVAILABLE' || code === 'NETWORK_ERROR' || code === 'NOT_CONNECTED' || code === 'DEVICE_LINK_NOT_CONNECTED' || code === 'AGENT_NET_SHARING_SERVICES_UNAVAILABLE') return 'sharedTask.connectionFailed';
  if (code === 'REQUEST_TIMEOUT' || code === 'INVOKE_TIMEOUT' || code === 'DEVICE_LINK_TIMEOUT') return 'sharedTask.requestTimedOut';
  if (code === 'SHARED_TASK_HOST_LIMIT') return 'sharedTask.hostLimit';
  if (code === 'SHARED_TASK_JOIN_LIMIT') return 'sharedTask.joinLimit';
  if (code === 'SHARED_TASK_GUEST_LIMIT') return 'sharedTask.guestLimit';
  return code === 'CHANNEL_NOT_ALLOWED' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'
    || code === 'VERSION_MISMATCH' || code === 'DEVICE_LINK_VERSION_MISMATCH'
    || code === 'UNSUPPORTED_CAPABILITY' ? 'sharedTask.upgrade' : 'sharedTask.retry';
}

export function sharedTaskErrorNeedsConnectionSettings(key: string): boolean {
  return key === 'sharedTask.agentNetRequired'
    || key === 'sharedTask.agentNetIdentityRequired'
    || key === 'sharedTask.onlyEncryptedBlocksLegacy'
    || key === 'sharedTask.relayBlocksLegacy'
    || key === 'sharedTask.legacyChannelBlocked';
}
