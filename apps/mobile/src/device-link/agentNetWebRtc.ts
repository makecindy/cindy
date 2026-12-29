import {
  getEffectiveAppState,
  subscribeAppForegroundState,
} from '@/platform/appForegroundState';
import {
  AGENT_NET_WEBRTC_MAX_DATAGRAM_BYTES, DEFAULT_CLOUDFLARE_STUN_SERVERS, validateAgentNetIceServers,
  type AgentNetIceServer, type AgentNetRtcOfferOptions, type AgentNetRtcRuntime, type AgentNetRtcSessionEvents,
} from '@cindy/agent-net/portable';
import { REMOTE_DESKTOP_ICE_CONFIG_PATH, REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS, resolveDesktopIceServers } from '@cindy/device-link';
import { apiFetchRaw } from '@/api/client';
import { getOfficialDeviceLinkApiBaseUrl } from '@/config/env';
import { getNativeAgentNetRtc } from '../../modules/cindy-remote-presentation/src';
import { getActiveSelfHostedRelay, subscribeSelfHostedRelayRoute } from './selfHostedRelayRouting';

let nextScope = 0;

export function createMobileAgentNetWebRtc(getAccessToken: () => Promise<string | null>, assertCurrent: () => void,
  isOfficialRelay: () => Promise<boolean>) {
  if (getActiveSelfHostedRelay()) return undefined;
  const native = getNativeAgentNetRtc();
  if (!native) return undefined;
  const scope = `${++nextScope}:`;
  const sessions = new Map<string, { events: AgentNetRtcSessionEvents; writable: boolean }>();
  const availabilityListeners = new Set<(available: boolean) => void>();
  let nextHandle = 0, disposed = false;
  let cache: { until: number; servers: readonly AgentNetIceServer[] } | undefined;
  let pending: { abort: AbortController; result: Promise<readonly AgentNetIceServer[]> } | undefined;
  const isAvailable = () => !disposed && !getActiveSelfHostedRelay() && getEffectiveAppState() === 'active';
  let lastAvailable = isAvailable();
  const notifyAvailability = () => {
    const next = isAvailable();
    if (next === lastAvailable) return;
    lastAvailable = next;
    for (const listener of [...availabilityListeners]) listener(next);
  };
  const check = () => {
    assertCurrent();
    if (!isAvailable()) throw new Error('RTC_UNAVAILABLE');
  };
  const checkRelay = async () => {
    check();
    if (!await isOfficialRelay()) throw new Error('RTC_UNAVAILABLE');
    check();
  };
  const listener = native.addListener('onAgentNetRtc', event => {
    const session = sessions.get(event.id);
    if (!session) return;
    const { events } = session;
    switch (event.type) {
      case 'open': session.writable = true; events.open({ route: event.route, ...(event.pairType ? { pairType: event.pairType } : {}), ...(event.pairGeneration !== undefined ? { pairGeneration: event.pairGeneration } : {}) }); break;
      case 'route':
        events.routeChanged?.(event.route, { ...(event.pairType ? { pairType: event.pairType } : {}), ...(event.pairGeneration !== undefined ? { pairGeneration: event.pairGeneration } : {}) });
        break;
      case 'writable': session.writable = event.ok; events.writable?.(event.ok); break;
      case 'datagram': events.datagram(event.frame); break;
      case 'closed':
        sessions.delete(event.id);
        events.closed(event.reason === 'network-failed' ? 'network-failed' : 'channel-closed');
        break;
    }
  });
  const suspend = () => {
    pending?.abort.abort();
    pending = undefined;
    cache = undefined;
    const entries = [...sessions.values()];
    sessions.clear();
    native.rtcSuspend(scope);
    for (const { events } of entries) events.closed('suspended');
  };
  const appState = subscribeAppForegroundState(state => {
    if (state === 'background') suspend();
    notifyAvailability();
  });
  const offRelayRoute = typeof subscribeSelfHostedRelayRoute === 'function'
    ? subscribeSelfHostedRelayRoute(() => {
      if (getActiveSelfHostedRelay()) suspend();
      notifyAvailability();
    })
    : () => {};
  const supportsIceTransportPolicy = typeof native.rtcOfferWithPolicy === 'function';
  return {
    supportsIceTransportPolicy,
    isAvailable,
    onAvailabilityChanged(cb) {
      availabilityListeners.add(cb);
      return () => { availabilityListeners.delete(cb); };
    },
    loadIceServers() {
      check();
      if (cache && cache.until > Date.now()) return Promise.resolve(cache.servers);
      if (pending) return pending.result;
      const abort = new AbortController();
      const checkRequest = () => {
        check();
        if (abort.signal.aborted) throw new Error('RTC_UNAVAILABLE');
      };
      let expiresAt = NaN, configured = false;
      const result = checkRelay().then(() => resolveDesktopIceServers(async () => {
        checkRequest();
        const token = await getAccessToken();
        checkRequest();
        if (!token) throw new Error('RTC_NOT_SIGNED_IN');
        const config = await apiFetchRaw<{ expiresAt?: string }>(REMOTE_DESKTOP_ICE_CONFIG_PATH, {
          baseUrl: getOfficialDeviceLinkApiBaseUrl(), token, cache: 'no-store', redirect: 'error',
          timeoutMs: REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS, assertCurrent: checkRequest, signal: abort.signal,
        });
        expiresAt = Date.parse(config?.expiresAt ?? '');
        return config;
      }, diagnostic => { configured = diagnostic.outcome === 'configured'; })).then(loaded => {
        checkRequest();
        const validated = configured ? validateAgentNetIceServers(loaded) : [];
        const servers = validated.length ? validated : DEFAULT_CLOUDFLARE_STUN_SERVERS;
        const now = Date.now();
        cache = { servers, until: validated.length && Number.isFinite(expiresAt)
          ? Math.min(now + 300_000, expiresAt - 120_000) : now + 30_000 };
        return servers;
      }).finally(() => {
        abort.abort();
        if (pending?.abort === abort) pending = undefined;
      });
      pending = { abort, result };
      return result;
    },
    create(_id, events) {
      check();
      if (sessions.size >= 16) throw new Error('RTC_CAPACITY');
      const handle = scope + ++nextHandle;
      sessions.set(handle, { events, writable: false });
      const checkSession = () => {
        check();
        if (!sessions.has(handle)) throw new Error('RTC_SESSION_CLOSED');
      };
      return {
        async offer(servers, offerOptions?: AgentNetRtcOfferOptions) {
          await checkRelay();
          checkSession();
          const ice = validateAgentNetIceServers(servers);
          const effectiveServers = ice.length ? ice : DEFAULT_CLOUDFLARE_STUN_SERVERS;
          let sdp: string;
          if (offerOptions?.iceTransportPolicy === 'relay') {
            if (typeof native.rtcOfferWithPolicy !== 'function') {
              throw new Error('RTC_ICE_TRANSPORT_POLICY_UNSUPPORTED');
            }
            sdp = await native.rtcOfferWithPolicy(handle, effectiveServers, 'relay');
          } else {
            sdp = await native.rtcOffer(handle, effectiveServers);
          }
          checkSession();
          return sdp;
        },
        async accept() { throw new Error('RTC_INITIATOR_ONLY'); },
        async answer(sdp) { checkSession(); await native.rtcAnswer(handle, sdp); },
        send(frame) {
          return sessions.get(handle)?.writable === true && frame.byteLength > 0 && frame.byteLength <= AGENT_NET_WEBRTC_MAX_DATAGRAM_BYTES
            && native.rtcSend(handle, frame);
        },
        close() {
          if (!sessions.delete(handle)) return;
          native.rtcClose(handle);
          events.closed('channel-closed');
        },
      };
    },
    suspend,
    dispose() {
      if (disposed) return;
      disposed = true;
      appState.remove();
      offRelayRoute();
      listener.remove();
      notifyAvailability();
      availabilityListeners.clear();
      suspend();
    },
  } satisfies AgentNetRtcRuntime & { dispose(): void };
}
