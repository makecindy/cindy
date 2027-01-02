/// <reference lib="dom" />
import {
  AGENT_NET_WEBRTC_CHANNEL_LABEL,
  AGENT_NET_WEBRTC_MAX_DATAGRAM_BYTES,
  DEFAULT_CLOUDFLARE_STUN_SERVERS,
  stripTcpHostCandidatesFromSdp,
  type AgentNetIceServer,
  type AgentNetRtcIceTransportPolicy,
  type AgentNetRtcRoute,
  type AgentNetRtcRuntime,
  type AgentNetRtcSession,
  type AgentNetRtcSessionEvents,
} from './webrtcOverlay.js';

const DEFAULT_GATHER_TIMEOUT_MS = 3_000;
const RELAY_ONLY_GATHER_TIMEOUT_MS = 6_000;
const GATHER_SETTLE_FAST_MS = 200;
const GATHER_SETTLE_SIBLING_MS = 400;
const DISCONNECT_GRACE_MS = 5_000;
const MAX_BUFFERED_BYTES = 256 * 1024;
const LOW_WATER_BUFFERED_BYTES = 64 * 1024;

type CandidateType = 'host' | 'srflx' | 'prflx' | 'relay';

const CANDIDATE_TYPE_RE = /\btyp\s+(host|srflx|prflx|relay)\b/i;

function parseCandidateEvent(event: Event): {
  endOfCandidates: boolean;
  type: CandidateType | null;
  isTlsRelay: boolean;
} {
  const iceEvent = event as RTCPeerConnectionIceEvent & { url?: unknown };
  const candidate = iceEvent.candidate as (RTCIceCandidate & { relayProtocol?: unknown }) | null | undefined;
  if (!candidate || candidate.candidate === '') {
    return { endOfCandidates: true, type: null, isTlsRelay: false };
  }
  const rawType = typeof candidate.type === 'string' ? candidate.type.toLowerCase() : '';
  let type: CandidateType | null =
    rawType === 'host' || rawType === 'srflx' || rawType === 'prflx' || rawType === 'relay'
      ? rawType
      : null;
  if (!type && typeof candidate.candidate === 'string') {
    const match = CANDIDATE_TYPE_RE.exec(candidate.candidate);
    if (match) {
      type = match[1]!.toLowerCase() as CandidateType;
    }
  }
  const relayProtocol = typeof candidate.relayProtocol === 'string' ? candidate.relayProtocol.toLowerCase() : '';
  const url = typeof iceEvent.url === 'string' ? iceEvent.url.toLowerCase() : '';
  const isTlsRelay = type === 'relay' && (relayProtocol === 'tls' || url.startsWith('turns:'));
  return { endOfCandidates: false, type, isTlsRelay };
}

function scanSdpCandidates(sdp: string): { hasSrflx: boolean; hasRelay: boolean } {
  let hasSrflx = false;
  let hasRelay = false;
  if (!sdp.includes('a=candidate:')) return { hasSrflx, hasRelay };
  for (const line of sdp.split(/\r?\n/)) {
    if (!line.startsWith('a=candidate:')) continue;
    const match = CANDIDATE_TYPE_RE.exec(line);
    const kind = match?.[1]?.toLowerCase();
    if (kind === 'srflx') hasSrflx = true;
    else if (kind === 'relay') hasRelay = true;
  }
  return { hasSrflx, hasRelay };
}

export interface DomAgentNetRtcRuntimeOptions {
  observe?: (pc: RTCPeerConnection) => () => void;
  loadIceServers?: () => Promise<readonly AgentNetIceServer[]>;
  gatherTimeoutMs?: number;
}

function formatCandidatePairType(localType?: string, remoteType?: string): string | undefined {
  const valid = (value?: string) => value === 'host' || value === 'srflx' || value === 'prflx' || value === 'relay';
  return valid(localType) && valid(remoteType) ? `${localType}-${remoteType}` : undefined;
}

async function detectSelectedRoute(pc: RTCPeerConnection): Promise<{ route: AgentNetRtcRoute; pairType?: string; pairId?: string }> {
  if (typeof pc.getStats !== 'function') return { route: 'direct' };
  try {
    const stats = await pc.getStats();
    let selectedPairId: string | null = null;
    const pairs = new Map<string, { state?: string; selected?: boolean; nominated?: boolean; localCandidateId?: string; remoteCandidateId?: string }>();
    const candidates = new Map<string, { candidateType?: string }>();
    stats.forEach((report: Record<string, unknown>, key: string) => {
      const type = report.type;
      const reportId =
        typeof report.id === 'string' && report.id.length > 0
          ? report.id
          : typeof key === 'string' && key.length > 0
            ? key
            : null;
      if (type === 'transport' && typeof report.selectedCandidatePairId === 'string' && report.selectedCandidatePairId.length > 0) {
        selectedPairId = report.selectedCandidatePairId;
      } else if (type === 'candidate-pair' && reportId) {
        pairs.set(reportId, report as { state?: string; selected?: boolean; nominated?: boolean; localCandidateId?: string; remoteCandidateId?: string });
      } else if ((type === 'local-candidate' || type === 'remote-candidate') && reportId) {
        candidates.set(reportId, report as { candidateType?: string });
      }
    });
    const fallbackPairId =
      [...pairs.entries()].find(([, p]) => p.selected)?.[0] ??
      [...pairs.entries()].find(([, p]) => p.state === 'succeeded' && p.nominated)?.[0] ??
      [...pairs.entries()].find(([, p]) => p.state === 'succeeded')?.[0];
    const pairId = selectedPairId && pairs.has(selectedPairId) ? selectedPairId : fallbackPairId;
    const pair = pairId ? pairs.get(pairId) : undefined;
    if (!pair) return { route: 'direct' };
    const localType = pair.localCandidateId ? candidates.get(pair.localCandidateId)?.candidateType : undefined;
    const remoteType = pair.remoteCandidateId ? candidates.get(pair.remoteCandidateId)?.candidateType : undefined;
    const route: AgentNetRtcRoute = localType === 'relay' || remoteType === 'relay' ? 'turn' : 'direct';
    const pairType = formatCandidatePairType(localType, remoteType);
    return { route, pairId, ...(pairType ? { pairType } : {}) };
  } catch {
    return { route: 'direct' };
  }
}

export function createDomAgentNetRtcRuntime(options: DomAgentNetRtcRuntimeOptions = {}): AgentNetRtcRuntime {
  return {
    supportsIceTransportPolicy: true,
    ...(options.loadIceServers ? { loadIceServers: options.loadIceServers } : {}),
    create(_id: string, events: AgentNetRtcSessionEvents): AgentNetRtcSession {
      let pc: RTCPeerConnection | undefined;
      let closePeer: (() => void) | undefined;
      let dc: RTCDataChannel | undefined;
      let closed = false;
      let congested = false;
      let lastRoute: AgentNetRtcRoute = 'direct';
      let lastPairType: string | undefined;
      let lastPairId: string | undefined;
      let pairGeneration = 0;
      let forcedTurnRoute = false;
      let detachIceListener: (() => void) | undefined;
      let disconnectTimer: ReturnType<typeof setTimeout> | undefined;
      let cancelGather: (() => void) | undefined;

      const close = (reason = 'channel-closed') => {
        if (closed) return;
        closed = true;
        cancelGather?.();
        cancelGather = undefined;
        if (disconnectTimer) {
          clearTimeout(disconnectTimer);
          disconnectTimer = undefined;
        }
        try { detachIceListener?.(); } catch { }
        detachIceListener = undefined;
        try { dc?.close(); } catch { }
        dc = undefined;
        try { closePeer ? closePeer() : pc?.close(); } catch { }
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
          try { channel.close(); } catch { }
          return;
        }
        dc = channel;
        dc.binaryType = 'arraybuffer';
        dc.bufferedAmountLowThreshold = LOW_WATER_BUFFERED_BYTES;
        let opened = false;
        const onOpen = () => {
          if (closed || opened || dc !== channel) return;
          opened = true;
          const peer = pc;
          events.open({ route: lastRoute });
          if (!peer || forcedTurnRoute) return;
          void detectSelectedRoute(peer).then(({ route, pairType, pairId }) => {
            if (closed || pc !== peer || dc !== channel) return;
            if (pairId && pairId !== lastPairId) {
              lastPairId = pairId;
              pairGeneration += 1;
            }
            if (route !== lastRoute || (pairType && pairType !== lastPairType) || pairGeneration > 0) {
              lastRoute = route;
              if (pairType) lastPairType = pairType;
              events.routeChanged?.(route, { ...(pairType ? { pairType } : {}), ...(pairGeneration ? { pairGeneration } : {}) });
            }
            const iceTransport = (peer as { sctp?: { transport?: { iceTransport?: EventTarget } } })
              .sctp?.transport?.iceTransport;
            if (iceTransport && typeof iceTransport.addEventListener === 'function') {
              const onPairChange = () => {
                if (closed || pc !== peer || dc !== channel) return;
                void detectSelectedRoute(peer).then(({ route: nextRoute, pairType: nextPairType, pairId: nextPairId }) => {
                  if (closed || pc !== peer || dc !== channel) return;
                  const pairChanged = Boolean(nextPairId && nextPairId !== lastPairId);
                  const pairMetadataChanged = Boolean(nextPairType && nextPairType !== lastPairType);
                  const selectedPairChanged = pairChanged || (!nextPairId && (nextRoute !== lastRoute || pairMetadataChanged));
                  if (nextRoute === lastRoute && !pairMetadataChanged && !selectedPairChanged) return;
                  if (pairChanged) lastPairId = nextPairId;
                  if (selectedPairChanged) pairGeneration += 1;
                  lastRoute = nextRoute;
                  if (nextPairType) lastPairType = nextPairType;
                  events.routeChanged?.(nextRoute, { ...(nextPairType ? { pairType: nextPairType } : {}), ...(pairGeneration ? { pairGeneration } : {}) });
                });
              };
              iceTransport.addEventListener('selectedcandidatepairchange', onPairChange);
              detachIceListener = () => iceTransport.removeEventListener('selectedcandidatepairchange', onPairChange);
            }
          });
        };
        dc.onopen = onOpen;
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
        if (dc.readyState === 'open') onOpen();
      };

      const ensurePeer = (
        iceServers: readonly AgentNetIceServer[],
        iceTransportPolicy: AgentNetRtcIceTransportPolicy = 'all',
      ): RTCPeerConnection => {
        if (closed) throw new Error('RTC_SESSION_CLOSED');
        if (pc) return pc;
        const servers = iceServers.length > 0 ? iceServers : DEFAULT_CLOUDFLARE_STUN_SERVERS;
        forcedTurnRoute = iceTransportPolicy === 'relay';
        lastRoute = forcedTurnRoute ? 'turn' : 'direct';
        const created = new RTCPeerConnection({
          iceServers: servers.map((s) => ({
            urls: [...s.urls],
            ...(s.username !== undefined ? { username: s.username } : {}),
            ...(s.credential !== undefined ? { credential: s.credential } : {}),
          })),
          ...(iceTransportPolicy === 'relay' ? { iceTransportPolicy: 'relay' } : {}),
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

      const gather = async (
        peer: RTCPeerConnection,
        description: RTCSessionDescriptionInit,
        iceServers: readonly AgentNetIceServer[],
        iceTransportPolicy: AgentNetRtcIceTransportPolicy,
      ): Promise<string> => {
        const servers = iceServers.length > 0 ? iceServers : DEFAULT_CLOUDFLARE_STUN_SERVERS;
        const relayOnly = iceTransportPolicy === 'relay';
        const maxWaitMs =
          options.gatherTimeoutMs ?? (relayOnly ? RELAY_ONLY_GATHER_TIMEOUT_MS : DEFAULT_GATHER_TIMEOUT_MS);
        const hasTurnServer = servers.some((s) =>
          s.urls.some((u) => {
            const lower = u.toLowerCase();
            return lower.startsWith('turn:') || lower.startsWith('turns:');
          }),
        );
        const hasTlsTurnServer = servers.some((s) =>
          s.urls.some((u) => u.toLowerCase().startsWith('turns:')),
        );

        let seenSrflx = false;
        let seenRelay = false;
        let seenTlsRelay = false;
        let seenEndOfCandidates = false;
        let waiting = false;
        let settled = false;
        let resolveWait: (() => void) | undefined;
        let maxTimer: ReturnType<typeof setTimeout> | undefined;
        let settleTimer: ReturnType<typeof setTimeout> | undefined;
        let settleDeadline: number | null = null;

        const clearTimers = () => {
          if (maxTimer !== undefined) {
            clearTimeout(maxTimer);
            maxTimer = undefined;
          }
          if (settleTimer !== undefined) {
            clearTimeout(settleTimer);
            settleTimer = undefined;
          }
          settleDeadline = null;
        };

        const cleanupListeners = () => {
          clearTimers();
          peer.removeEventListener('icegatheringstatechange', onStateChange);
          peer.removeEventListener('icecandidate', onCandidate);
          if (cancelGather === done) cancelGather = undefined;
        };

        function done() {
          if (settled) return;
          settled = true;
          cleanupListeners();
          resolveWait?.();
        }

        const scheduleSettle = (delayMs: number) => {
          if (!waiting || settled) return;
          const target = performance.now() + delayMs;
          if (settleDeadline !== null && target >= settleDeadline) return;
          if (settleTimer !== undefined) clearTimeout(settleTimer);
          settleDeadline = target;
          settleTimer = setTimeout(done, delayMs);
        };

        const evaluateSettle = () => {
          if (!waiting || settled) return;
          if (peer.iceGatheringState === 'complete' || seenEndOfCandidates || closed) {
            done();
            return;
          }
          if (relayOnly) {
            if (seenRelay && (seenTlsRelay || !hasTlsTurnServer)) {
              scheduleSettle(GATHER_SETTLE_FAST_MS);
            }
            return;
          }
          if (!hasTurnServer) {
            if (seenSrflx) scheduleSettle(GATHER_SETTLE_FAST_MS);
            return;
          }
          if (hasTlsTurnServer && !seenTlsRelay) {
            return;
          }
          if (seenRelay) {
            if (seenSrflx) {
              scheduleSettle(GATHER_SETTLE_FAST_MS);
            } else {
              scheduleSettle(GATHER_SETTLE_SIBLING_MS);
            }
          }
        };

        function onStateChange() {
          if (peer.iceGatheringState === 'complete' || closed) {
            if (waiting) done();
          }
        }

        function onCandidate(event: Event) {
          const parsed = parseCandidateEvent(event);
          if (parsed.endOfCandidates) {
            seenEndOfCandidates = true;
            if (waiting) done();
            return;
          }
          if (parsed.type === 'srflx') seenSrflx = true;
          else if (parsed.type === 'relay') {
            seenRelay = true;
            if (parsed.isTlsRelay) seenTlsRelay = true;
          }
          evaluateSettle();
        }

        peer.addEventListener('icegatheringstatechange', onStateChange);
        peer.addEventListener('icecandidate', onCandidate);
        try {
          await peer.setLocalDescription(description);
          if (closed) throw new Error('RTC_SESSION_CLOSED');
          const initialSdp = peer.localDescription?.sdp ?? '';
          if (initialSdp) {
            const scanned = scanSdpCandidates(initialSdp);
            if (scanned.hasSrflx) seenSrflx = true;
            if (scanned.hasRelay) seenRelay = true;
          }
          if (peer.iceGatheringState !== 'complete' && !seenEndOfCandidates && !closed) {
            await new Promise<void>((resolve) => {
              resolveWait = resolve;
              waiting = true;
              cancelGather = done;
              maxTimer = setTimeout(done, maxWaitMs);
              evaluateSettle();
            });
          }
        } finally {
          cleanupListeners();
        }
        if (closed || !peer.localDescription?.sdp) throw new Error('RTC_SESSION_CLOSED');
        if (relayOnly && !seenRelay && !scanSdpCandidates(peer.localDescription.sdp).hasRelay) {
          throw new Error('RTC_RELAY_CANDIDATE_MISSING');
        }
        return peer.localDescription.sdp;
      };

      return {
        async offer(iceServers, offerOptions) {
          const policy: AgentNetRtcIceTransportPolicy =
            offerOptions?.iceTransportPolicy === 'relay' ? 'relay' : 'all';
          const peer = ensurePeer(iceServers, policy);
          bindChannel(
            peer.createDataChannel(AGENT_NET_WEBRTC_CHANNEL_LABEL, {
              ordered: false,
              maxRetransmits: 0,
            }),
          );
          return stripTcpHostCandidatesFromSdp(await gather(peer, await peer.createOffer(), iceServers, policy));
        },
        async accept(sdp, iceServers) {
          const peer = ensurePeer(iceServers, 'all');
          await peer.setRemoteDescription({ type: 'offer', sdp: stripTcpHostCandidatesFromSdp(sdp) });
          return stripTcpHostCandidatesFromSdp(await gather(peer, await peer.createAnswer(), iceServers, 'all'));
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
