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
  if (crashes >= 2) retryAt = performance.now() + Math.min(RESTART_COOLDOWN_MAX_MS,
    RESTART_COOLDOWN_BASE_MS * 2 ** Math.min(crashes - 2, 3));
  suspend();
}

let retiring = false;
let retiredWindow: { destroy(): void; finished: Promise<void> } | undefined;
const executions = new Map<string, {
  sender: Electron.WebContents; frame: Electron.WebFrameMain; peer: string; generation: number;
  deadline?: number; settled?: () => void;
}>();

function settleExecution(id: string, confirmed: boolean) {
  const execution = executions.get(id);
  if (!execution) return;
  executions.delete(id);
  bridge.receive({ type: 'executor-close', id, connection: execution.peer,
    confirmed: confirmed && (execution.deadline === undefined || performance.now() < execution.deadline) });
  execution.settled?.();
}

function suspendExecutors(generation: number, finish: NonNullable<typeof finishDataTraffic>) {
  const pending = [...executions].filter(([, execution]) => execution.generation === generation);
  if (!pending.length) return finish;
  let destroyWindow: (() => void) | undefined;
  let remaining = pending.length;
  const budget = 1000;
  const deadline = performance.now() + budget;
  const timeout = setTimeout(() => {
    for (const [id] of pending) settleExecution(id, false);
  }, budget);
  for (const [, execution] of pending) {
    execution.deadline = deadline;
    execution.settled = () => {
      if (--remaining) return;
      clearTimeout(timeout);
      destroyWindow?.();
    };
  }
  return (contents: Electron.WebContents, destroy: () => void) => {
    finish(contents, () => {
      if (remaining) destroyWindow = destroy;
      else destroy();
    });
  };
}

export async function retireDesktopDirectRuntime(stop: () => Promise<void>) {
  if (retiring) throw new Error('DIRECT_RUNTIME_CLOSED');
  retiring = true;
  try {
    await stop();
    if (executions.size) throw new Error('DISCONNECT_UNVERIFIED');
    await retiredWindow?.finished;
  } finally {
    suspend();
    retiredWindow?.destroy();
    retiredWindow = undefined;
    for (const id of executions.keys()) settleExecution(id, false);
  }
}

function suspend() {
  const generation = epoch++;
  clearTimeout(stableTimer);
  detach?.();
  detach = undefined;
  detachAgentNetRtc?.();
  detachAgentNetRtc = undefined;
  starting = undefined;
  const finish = finishDataTraffic;
  if (!finish || !retiring) {
    host.dispose(finish && suspendExecutors(generation, finish));
    return;
  }
  host.dispose((contents, destroy) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    retiredWindow = { destroy, finished: promise };
    finish(contents, resolve);
  });
}
function ensureStarted(): Promise<void> {
  if (retiring) return Promise.reject(new Error('DIRECT_RUNTIME_CLOSED'));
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
      const suspended = host.retiringSender(event);
      if (!suspended) host.assertSender(event);
      const receipt = payload as { type?: unknown; id?: unknown; connection?: unknown; confirmed?: unknown };
      if (receipt?.type === 'executor-close') {
        if (typeof receipt.id !== 'string') return;
        const original = executions.get(receipt.id);
        if (!original || original.sender !== event.sender || original.frame !== event.senderFrame ||
            original.peer !== receipt.connection) return;
        const id = receipt.id;
        const settle = () => settleExecution(id, receipt.confirmed === true);
        if (suspended) settle();
        else finishDataTraffic!.receive(event.sender, settle);
      } else if (!suspended && !retiring) finishDataTraffic!.receive(event.sender, () => bridge.receive(payload));
    });
    ipcMain.handle(AGENT_NET_RTC_LOCAL.EVENT, (event, payload: unknown) => {
      if (retiring || host.retiringSender(event)) return;
      host.assertSender(event);
      finishDataTraffic!.receive(event.sender, () => agentNetRtcBridge.receive(payload));
    });
  }
  const generation = epoch;
  const work = host.start().then(() => {
    if (epoch !== generation) throw new Error('DIRECT_RUNTIME_CLOSED');
    detach = bridge.attach((command) => {
      const contents = host.contents;
      if (!contents || contents.isDestroyed()) throw new Error('DIRECT_RUNTIME_CLOSED');
      if (executions.size < DIRECT_LINK_DESKTOP_MAX_PEERS * 2 && (command.action === 'offer' || command.action === 'accept'))
        executions.set(command.id, { sender: contents, frame: contents.mainFrame, peer: command.connection, generation });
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
    if (generation === epoch) failed();
    throw error;
  }).finally(() => { if (starting === work) starting = undefined; });
  starting = work;
  return work;
}

export const desktopDirectRuntime: DirectRuntime & { confirmExecutorStopped(): Promise<void> } = {
  confirmExecutorStopped: () => bridge.runtime.confirmExecutorStopped!(),
  capacity: bridge.runtime.capacity,
  create(id: string, events: DirectRuntimeEvents, options): DirectRuntimeSession {
    if (retiring) throw new Error('DIRECT_RUNTIME_CLOSED');
    const generation = epoch;
    let session: DirectRuntimeSession | undefined = detach ? bridge.runtime.create(id, events, options) : undefined;
    let closed = false;
    const get = async () => {
      if (closed || generation !== epoch) throw new Error('DIRECT_RUNTIME_CLOSED');
      await ensureStarted();
      if (closed || generation !== epoch) throw new Error('DIRECT_RUNTIME_CLOSED');
      return session ??= bridge.runtime.create(id, events, options);
    };
    return {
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

export const desktopAgentNetRtcRuntime: AgentNetRtcRuntime = {
  supportsIceTransportPolicy: true,
  create(id: string, events: AgentNetRtcSessionEvents): AgentNetRtcSession {
    if (retiring) throw new Error('DIRECT_RUNTIME_CLOSED');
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
      offer: async (iceServers, options) => (await get()).offer(iceServers, options),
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
