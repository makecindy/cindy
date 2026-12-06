import { ipcMain } from 'electron';
import { createDirectRuntimeBridge, type DirectRuntime, type DirectRuntimeSession,
  type DirectRuntimeEvents, DIRECT_LINK_DESKTOP_MAX_PEERS, DIRECT_LINK_DESKTOP_RESERVED_PEERS } from '@cindy/device-link';
import {
  createAgentNetRtcBridge,
  type AgentNetRtcRuntime,
  type AgentNetRtcSession,
  type AgentNetRtcSessionEvents,
} from '@cindy/agent-net/portable';
import { DIRECT_LINK_LOCAL, AGENT_NET_RTC_LOCAL } from '../../shared/directLink';
import { DesktopCaptureWindow } from '../remote-desktop/captureWindow';
import { createLogger } from '../logger';
import { registerRtcTraffic } from './linkTraffic.desktop';

const log = createLogger('device-link:direct');
const bridge = createDirectRuntimeBridge({ maxPeers: DIRECT_LINK_DESKTOP_MAX_PEERS,
  reservedPeers: DIRECT_LINK_DESKTOP_RESERVED_PEERS });
const agentNetRtcBridge = createAgentNetRtcBridge();
let detach: (() => void) | undefined;
let detachAgentNetRtc: (() => void) | undefined;
let starting: Promise<void> | undefined;
let epoch = 0;
let registered = false;
let crashes = 0;
let retryAt = 0;
const RESTART_COOLDOWN_BASE_MS = 60_000;
const RESTART_COOLDOWN_MAX_MS = 5 * 60_000;
let stableTimer: ReturnType<typeof setTimeout> | undefined;
let finishDataTraffic: ReturnType<typeof registerRtcTraffic> | undefined;
const host = new DesktopCaptureWindow(() => {
  failed();
  log.warn('data transport process stopped; active peers fall back to relay');
}, 'direct');

function failed() {
  crashes += 1;
  // Keep the immediate crash-loop guard, but do not permanently disable direct
  // paths after a transient native failure. Only later authorized demand retries.
  if (crashes >= 2) retryAt = performance.now() + Math.min(RESTART_COOLDOWN_MAX_MS,
    RESTART_COOLDOWN_BASE_MS * 2 ** Math.min(crashes - 2, 3));
  suspend();
}

function suspend() {
  epoch += 1;
  clearTimeout(stableTimer);
  detach?.();
  detach = undefined;
  detachAgentNetRtc?.();
  detachAgentNetRtc = undefined;
  starting = undefined;
  host.dispose(finishDataTraffic);
}
function ensureStarted(): Promise<void> {
  if (detach) return Promise.resolve();
  if (starting) return starting;
  if (crashes >= 2 && performance.now() < retryAt) return Promise.reject(new Error('DIRECT_RUNTIME_UNAVAILABLE'));
  if (!registered) {
    registered = true;
    finishDataTraffic = registerRtcTraffic(host, {
      ...DIRECT_LINK_LOCAL,
      AGENT_NET_TRAFFIC: AGENT_NET_RTC_LOCAL.TRAFFIC,
    });
    ipcMain.handle(DIRECT_LINK_LOCAL.EVENT, (event, payload: unknown) => {
      host.assertSender(event);
      // Bridge validates shape, frame sizes, connection ownership and pending operation IDs.
      bridge.receive(payload);
    });
    ipcMain.handle(AGENT_NET_RTC_LOCAL.EVENT, (event, payload: unknown) => {
      host.assertSender(event);
      agentNetRtcBridge.receive(payload);
    });
  }
  const generation = epoch;
  const work = host.start().then(() => {
    if (epoch !== generation) throw new Error('DIRECT_RUNTIME_CLOSED');
    detach = bridge.attach((command) => {
      const contents = host.contents;
      if (!contents || contents.isDestroyed()) throw new Error('DIRECT_RUNTIME_CLOSED');
      contents.send(DIRECT_LINK_LOCAL.COMMAND, command);
    });
    detachAgentNetRtc = agentNetRtcBridge.attach((command) => {
      const contents = host.contents;
      if (!contents || contents.isDestroyed()) throw new Error('DIRECT_RUNTIME_CLOSED');
      contents.send(AGENT_NET_RTC_LOCAL.COMMAND, command);
    });
    stableTimer = setTimeout(() => { crashes = 0; retryAt = 0; }, 60_000);
    stableTimer.unref();
  }).catch((error) => {
    // Constructor/setup failures may precede the window's own failure callback.
    if (generation === epoch) failed();
    throw error;
  }).finally(() => { if (starting === work) starting = undefined; });
  starting = work;
  return work;
}

/** Startup is deferred until a capable, authorized peer actually needs a LAN path. */
export const desktopDirectRuntime: DirectRuntime = {
  capacity: bridge.runtime.capacity,
  create(id: string, events: DirectRuntimeEvents, options): DirectRuntimeSession {
    const generation = epoch;
    // Capacity wake callbacks synchronously claim their slot once the process exists.
    let session: DirectRuntimeSession | undefined = detach ? bridge.runtime.create(id, events, options) : undefined;
    let closed = false;
    const get = async () => {
      if (closed || generation !== epoch) throw new Error('DIRECT_RUNTIME_CLOSED');
      await ensureStarted();
      if (closed || generation !== epoch) throw new Error('DIRECT_RUNTIME_CLOSED');
      return session ??= bridge.runtime.create(id, events, options);
    };
    return {
      asyncQueuedSend: true,
      offer: async () => (await get()).offer(),
      accept: async (sdp) => (await get()).accept(sdp),
      answer: async (sdp) => (await get()).answer(sdp),
      send: (text) => { if (!session || closed) throw new Error('DIRECT_RUNTIME_CLOSED'); session.send(text); },
      get bufferedAmount() { return session?.bufferedAmount ?? 0; },
      close: () => { closed = true; session?.close(); },
    };
  },
  suspend,
};

/**
 * Lazy Electron WebRTC datagram runtime for Agent-Net (`webrtc-datagram-v1`).
 * Reuses the exact same isolated data-only `DesktopCaptureWindow('direct')` process.
 */
export const desktopAgentNetRtcRuntime: AgentNetRtcRuntime = {
  create(id: string, events: AgentNetRtcSessionEvents): AgentNetRtcSession {
    const generation = epoch;
    let session: AgentNetRtcSession | undefined = detachAgentNetRtc ? agentNetRtcBridge.runtime.create(id, events) : undefined;
    let closed = false;
    const get = async () => {
      if (closed || generation !== epoch) throw new Error('RTC_RUNTIME_CLOSED');
      await ensureStarted();
      if (closed || generation !== epoch) throw new Error('RTC_RUNTIME_CLOSED');
      return session ??= agentNetRtcBridge.runtime.create(id, events);
    };
    return {
      offer: async (iceServers) => (await get()).offer(iceServers),
      accept: async (sdp, iceServers) => (await get()).accept(sdp, iceServers),
      answer: async (sdp) => (await get()).answer(sdp),
      send: (frame) => {
        if (!session || closed) return false;
        return session.send(frame);
      },
      close: () => {
        closed = true;
        session?.close();
      },
    };
  },
  suspend() {
    agentNetRtcBridge.runtime.suspend?.();
  },
};
