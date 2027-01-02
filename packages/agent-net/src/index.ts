export { AgentNetSocket, type AgentNetSocketOptions } from './socket.js';
export { AgentNetWorkerSocket, type AgentNetAppSocket } from './workerSocket.js';
export type { PeerDialReport, PeerRule } from './socketPorts.js';
export { startRelayGateway } from './gateway.js';
export { createCoreTransport, decideAutoPreferRelay } from './transport.js';
export { createPortMapSession, type PortMapDeps, type PortMappingResult, type PortMapSession } from './portMap.js';
export {
  classifyNatMapping, formatPeerRelayDiagnosticsLog, formatTransportDiagnosticsLog,
  type DirectConnectBlocker, type NatMappingKind, type PeerRelayDiagnostics, type TransportDiagnostics,
  type PortMapController, type PortMappingEntry, type PortMapProtocol,
} from './types.js';
export type { NetworkChangedOptions, TransportOptions, PeerChannel, RelayRoute, PathPreference, PeerPathMetrics, UdpRebindReason } from './types.js';
export { SessionError, SessionPeer, newSessionRequestId, type SessionConfig, type SessionHandle, type SessionHandlers, type SessionRequest, type SessionRequestOptions,
  type SessionResult } from './session/peer.js';
export type { SessionLane } from './session/lanes.js';
export { AgentNetSharingClient, AgentNetSharingError, type SharingClientOptions, type SharingRequestOptions } from './sharingClient.js';
export {
  AgentNetSharingTransport, isAgentNetGuestAuthRejection, isAgentNetDelegationExpired,
  type SharingTransportScope, type SharingTransportOptions,
} from './sharingTransport.js';
export { syncAgentNetSharingOrigins } from './sharingOrigins.js';
export { createProviderShareMembershipReader, PROVIDER_SHARE_MEMBERSHIPS_PATH, type ProviderShareMembershipReader,
  type ProviderShareMembershipReaderOptions } from './sharingMemberships.js';
export { grantAgentNetSharingExecutor, revokeAgentNetSharingExecutor, checkAgentNetSharingExecutor, type SharingExecutorInput } from './sharingExecutors.js';
export { encodeAgentNetSharingInvitation, decodeAgentNetSharingInvitation, buildAgentNetSharingInvitation, parseAgentNetSharingInvitation,
  type AgentNetSharingInvitation, type AgentNetSharingInvitationIntent } from './sharingInvitation.js';
export {
  AgentNetSessionLinks, agentNetRequestLane, agentNetSessionLane, isSessionUnlinkedPushChannel, type AgentNetSessionLinksOptions,
} from './session/sessionLinks.js';
export { RETURN_TRAFFIC_LOG_SCOPE } from './session/returnTraffic.js';
export { isDeviceLinkDrainedForHandoff, outboundOnSession, routeSessionPeers, type RouteSessionPeersOptions } from './session/sessionRouting.js';
export {
  PEER_LINK_CONNECTION_METHODS, PEER_LINK_DEVICE_LINK_TRANSPORT_METHODS, PEER_LINK_MERGED_METHODS, PEER_LINK_ROUTED_METHODS, SESSION_INVOKE_REPLAY,
  type PeerInvokePayload, type PeerLinkConnectionMethod, type PeerLinkDeviceLinkTransportMethod, type PeerLinkMergedMethod, type PeerLinkRoutedMethod,
  type PeerLinks,
} from './session/peerLinks.js';
export {
  AgentNetMembership, MEMBERSHIP_PERIODIC_MS, MEMBERSHIP_READ_MIN_INTERVAL_MS, MEMBERSHIP_RECHECK_INTERVAL_MS, MEMBERSHIP_RETRY_FIRST_MS,
  type AgentNetMembershipPorts,
} from './membership.js';
export {
  AGENT_NET_WEBRTC_CAPABILITY,
  AGENT_NET_WEBRTC_RESPONDER_CAPABILITY,
  AGENT_NET_WEBRTC_CHANNEL_LABEL,
  AGENT_NET_WEBRTC_CONTROL_MAX_BYTES,
  AGENT_NET_WEBRTC_MAX_DATAGRAM_BYTES,
  AGENT_NET_WEBRTC_MAX_SDP_BYTES,
  DEFAULT_CLOUDFLARE_STUN_SERVERS,
  AgentNetWebRtcOverlay,
  parseAgentNetRtcSignal,
  selectRelayTlsIceServers,
  stripTcpHostCandidatesFromSdp,
  validateAgentNetIceServers,
  type AgentNetIceServer,
  type AgentNetRtcIceTransportPolicy,
  type AgentNetRtcOfferOptions,
  type AgentNetRtcOpenInfo,
  type AgentNetRtcPeerPort,
  type AgentNetRtcRetryMemory,
  type AgentNetRtcRoute,
  type AgentNetRtcRuntime,
  type AgentNetRtcSession,
  type AgentNetRtcSessionEvents,
  type AgentNetRtcSignal,
  type AgentNetWebRtcOverlayOptions,
} from './webrtcOverlay.js';
export {
  createDomAgentNetRtcRuntime,
  type DomAgentNetRtcRuntimeOptions,
} from './webrtcDomRuntime.js';
export {
  createAgentNetRtcBridge,
  createAgentNetRtcHost,
  type AgentNetRtcBridgeCommand,
  type AgentNetRtcBridgeEvent,
} from './webrtcBridge.js';
