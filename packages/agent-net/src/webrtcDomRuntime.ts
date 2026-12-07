/// <reference lib="dom" />
import {
  AGENT_NET_WEBRTC_CHANNEL_LABEL,
  AGENT_NET_WEBRTC_MAX_DATAGRAM_BYTES,
  DEFAULT_CLOUDFLARE_STUN_SERVERS,
  stripTcpHostCandidatesFromSdp,
  type AgentNetIceServer,
  type AgentNetRtcRoute,
  type AgentNetRtcRuntime,
  type AgentNetRtcSession,
  type AgentNetRtcSessionEvents,
} from './webrtcOverlay.js';

const DEFAULT_GATHER_TIMEOUT_MS = 3_000;
const DISCONNECT_GRACE_MS = 2_500;
const MAX_BUFFERED_BYTES = 256 * 1024;
const LOW_WATER_BUFFERED_BYTES = 64 * 1024;

export interface DomAgentNetRtcRuntimeOptions {
  /** Optional peer-connection traffic observer (e.g. Electron capture process traffic stats). */
  observe?: (pc: RTCPeerConnection) => () => void;
  /** Optional dynamic ICE loader (e.g. browser calling `/proxy/turn-credentials`). */
  loadIceServers?: () => Promise<readonly AgentNetIceServer[]>;
  /** Maximum time to wait for full ICE candidate gathering before returning SDP. Default 3_000 ms. */
  gatherTimeoutMs?: number;
}

async function detectSelectedRoute(pc: RTCPeerConnection): Promise<AgentNetRtcRoute> {
  if (typeof pc.getStats !== 'function') return 'direct';
  try {
    const stats = await pc.getStats();
    let selectedPairId: string | null = null;
    const pairs = new Map<string, { state?: string; selected?: boolean; nominated?: boolean; localCandidateId?: string; remoteCandidateId?: string }>();
    const candidates = new Map<string, { candidateType?: string }>();
    stats.forEach((report: Record<string, unknown>) => {
      const type = report.type;
      if (type === 'transport' && typeof report.selectedCandidatePairId === 'string') {
        selectedPairId = report.selectedCandidatePairId;
      } else if (type === 'candidate-pair' && typeof report.id === 'string') {
        pairs.set(report.id, report as { state?: string; selected?: boolean; nominated?: boolean; localCandidateId?: string; remoteCandidateId?: string });
      } else if ((type === 'local-candidate' || type === 'remote-candidate') && typeof report.id === 'string') {
        candidates.set(report.id, report as { candidateType?: string });
      }
    });
    const pair =
      (selectedPairId ? pairs.get(selectedPairId) : undefined) ??
      [...pairs.values()].find((p) => p.selected || (p.state === 'succeeded' && p.nominated)) ??
      [...pairs.values()].find((p) => p.state === 'succeeded');
    if (!pair) return 'direct';
    const localType = pair.localCandidateId ? candidates.get(pair.localCandidateId)?.candidateType : undefined;
    const remoteType = pair.remoteCandidateId ? candidates.get(pair.remoteCandidateId)?.candidateType : undefined;
    return localType === 'relay' || remoteType === 'relay' ? 'turn' : 'direct';
  } catch {
    return 'direct';
  }
}

/**
 * Shared DOM `RTCPeerConnection` datagram runtime for both browsers (`runcindy.com`)
 * and Electron's isolated data-only capture process.
 *
 * Uses an unordered, unreliable binary RTCDataChannel (`{ ordered: false, maxRetransmits: 0 }`)
 * so Agent-Net's own reliable UDP core handles retransmissions and congestion control without
 * SCTP head-of-line blocking.
 */
export function createDomAgentNetRtcRuntime(options: DomAgentNetRtcRuntimeOptions = {}): AgentNetRtcRuntime {
  const gatherTimeoutMs = options.gatherTimeoutMs ?? DEFAULT_GATHER_TIMEOUT_MS;
  return {
    ...(options.loadIceServers ? { loadIceServers: options.loadIceServers } : {}),
    create(_id: string, events: AgentNetRtcSessionEvents): AgentNetRtcSession {
      let pc: RTCPeerConnection | undefined;
      let closePeer: (() => void) | undefined;
      let dc: RTCDataChannel | undefined;
      let closed = false;
      let congested = false;
      let lastRoute: AgentNetRtcRoute = 'direct';
      let detachIceListener: (() => void) | undefined;
      let disconnectTimer: ReturnType<typeof setTimeout> | undefined;

      const close = (reason = 'channel-closed') => {
        if (closed) return;
        closed = true;
        if (disconnectTimer) {
          clearTimeout(disconnectTimer);
          disconnectTimer = undefined;
        }
        try { detachIceListener?.(); } catch { /* ignore */ }
        detachIceListener = undefined;
        try { dc?.close(); } catch { /* ignore */ }
        dc = undefined;
        try { closePeer ? closePeer() : pc?.close(); } catch { /* ignore */ }
        pc = undefined;
        closePeer = undefined;
        events.closed(reason);
      };

      const bindChannel = (channel: RTCDataChannel) => {
        if (
          closed ||
          dc ||
          channel.label !== AGENT_NET_WEBRTC_CHANNEL_LABEL ||
          channel.ordered ||
          channel.maxRetransmits !== 0
        ) {
          try { channel.close(); } catch { /* ignore */ }
          return;
        }
        dc = channel;
        dc.binaryType = 'arraybuffer';
        dc.bufferedAmountLowThreshold = LOW_WATER_BUFFERED_BYTES;
        dc.onopen = () => {
          if (closed) return;
          const peer = pc;
          if (!peer) {
            events.open({ route: 'direct' });
            return;
          }
          void detectSelectedRoute(peer).then((route) => {
            if (closed || dc !== channel) return;
            lastRoute = route;
            events.open({ route });
            // Observe mid-session ICE candidate-pair changes (e.g. direct <-> TURN) without renegotiating.
            const iceTransport = (peer as { sctp?: { transport?: { iceTransport?: EventTarget } } })
              .sctp?.transport?.iceTransport;
            if (iceTransport && typeof iceTransport.addEventListener === 'function') {
              const onPairChange = () => {
                if (closed || pc !== peer || dc !== channel) return;
                void detectSelectedRoute(peer).then((nextRoute) => {
                  if (closed || pc !== peer || dc !== channel || nextRoute === lastRoute) return;
                  lastRoute = nextRoute;
                  events.routeChanged?.(nextRoute);
                });
              };
              iceTransport.addEventListener('selectedcandidatepairchange', onPairChange);
              detachIceListener = () => iceTransport.removeEventListener('selectedcandidatepairchange', onPairChange);
            }
          });
        };
        dc.onbufferedamountlow = () => {
          if (closed || !congested) return;
          congested = false;
          events.writable?.(true);
        };
        dc.onclose = () => close('channel-closed');
        dc.onerror = () => close('network-failed');
        dc.onmessage = ({ data }) => {
          if (closed) return;
          if (data instanceof ArrayBuffer) {
            if (data.byteLength < 1 || data.byteLength > AGENT_NET_WEBRTC_MAX_DATAGRAM_BYTES) return;
            events.datagram(new Uint8Array(data));
          } else if (ArrayBuffer.isView(data)) {
            if (data.byteLength < 1 || data.byteLength > AGENT_NET_WEBRTC_MAX_DATAGRAM_BYTES) return;
            events.datagram(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
          }
        };
      };

      const ensurePeer = (iceServers: readonly AgentNetIceServer[]): RTCPeerConnection => {
        if (closed) throw new Error('RTC_SESSION_CLOSED');
        if (pc) return pc;
        const servers = iceServers.length > 0 ? iceServers : DEFAULT_CLOUDFLARE_STUN_SERVERS;
        const created = new RTCPeerConnection({
          iceServers: servers.map((s) => ({
            urls: [...s.urls],
            ...(s.username !== undefined ? { username: s.username } : {}),
            ...(s.credential !== undefined ? { credential: s.credential } : {}),
          })),
        });
        pc = created;
        closePeer = options.observe?.(created) ?? (() => created.close());
        created.ondatachannel = ({ channel }) => bindChannel(channel);
        created.onconnectionstatechange = () => {
          if (closed || pc !== created) return;
          const state = created.connectionState;
          if (state === 'connected') {
            if (disconnectTimer) {
              clearTimeout(disconnectTimer);
              disconnectTimer = undefined;
            }
          } else if (state === 'failed') {
            close('network-failed');
          } else if (state === 'closed') {
            close('channel-closed');
          } else if (state === 'disconnected' && !disconnectTimer) {
            disconnectTimer = setTimeout(() => {
              disconnectTimer = undefined;
              if (!closed && pc === created && created.connectionState !== 'connected') {
                close('network-failed');
              }
            }, DISCONNECT_GRACE_MS);
          }
        };
        created.oniceconnectionstatechange = () => {
          if (closed || pc !== created) return;
          if (created.iceConnectionState === 'failed') close('network-failed');
          else if (created.iceConnectionState === 'closed') close('channel-closed');
        };
        return created;
      };

      const gather = async (peer: RTCPeerConnection, description: RTCSessionDescriptionInit): Promise<string> => {
        await peer.setLocalDescription(description);
        if (peer.iceGatheringState !== 'complete' && !closed) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(done, gatherTimeoutMs);
            function done() {
              clearTimeout(timer);
              peer.removeEventListener('icegatheringstatechange', changed);
              resolve();
            }
            function changed() {
              if (peer.iceGatheringState === 'complete' || closed) done();
            }
            peer.addEventListener('icegatheringstatechange', changed);
            changed();
          });
        }
        if (closed || !peer.localDescription?.sdp) throw new Error('RTC_SESSION_CLOSED');
        return peer.localDescription.sdp;
      };

      return {
        async offer(iceServers) {
          const peer = ensurePeer(iceServers);
          bindChannel(
            peer.createDataChannel(AGENT_NET_WEBRTC_CHANNEL_LABEL, {
              ordered: false,
              maxRetransmits: 0,
            }),
          );
          return stripTcpHostCandidatesFromSdp(await gather(peer, await peer.createOffer()));
        },
        async accept(sdp, iceServers) {
          const peer = ensurePeer(iceServers);
          await peer.setRemoteDescription({ type: 'offer', sdp: stripTcpHostCandidatesFromSdp(sdp) });
          return stripTcpHostCandidatesFromSdp(await gather(peer, await peer.createAnswer()));
        },
        async answer(sdp) {
          if (closed || !pc) throw new Error('RTC_SESSION_CLOSED');
          await pc.setRemoteDescription({ type: 'answer', sdp: stripTcpHostCandidatesFromSdp(sdp) });
        },
        send(frame) {
          if (closed || !dc) return false;
          if (dc.readyState !== 'open') {
            if (dc.readyState === 'closing' || dc.readyState === 'closed') {
              close('channel-closed');
            }
            return false;
          }
          if (frame.byteLength < 1 || frame.byteLength > AGENT_NET_WEBRTC_MAX_DATAGRAM_BYTES) return false;
          if (dc.bufferedAmount > MAX_BUFFERED_BYTES) {
            if (!congested) {
              congested = true;
              events.writable?.(false);
            }
            return false;
          }
          try {
            const view = frame.byteOffset === 0 && frame.byteLength === frame.buffer.byteLength
              ? frame
              : frame.slice();
            dc.send(view as Uint8Array<ArrayBuffer>);
            if (dc.bufferedAmount > MAX_BUFFERED_BYTES && !congested) {
              congested = true;
              events.writable?.(false);
            }
            return true;
          } catch {
            close('network-failed');
            return false;
          }
        },
        close: () => close('channel-closed'),
      };
    },
  };
}
