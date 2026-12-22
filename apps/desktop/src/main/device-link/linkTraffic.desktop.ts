import { createTransportIngress } from './deviceTransportIngressCore.js';
import { ipcMain, MessageChannelMain } from 'electron';
import { createIpcError } from '../../shared/ipc-errors';
import type { DesktopCaptureWindow } from '../remote-desktop/captureWindow';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState';
import { isHostClientMode } from '../host-client-mode';
import type {
  DesktopHostTrafficBridge,
  FinalTrafficFlush,
  FinalTrafficPayload,
} from '../host-window-adapters/deviceTrafficHostBridgeCore.js';
import { createLogger } from '../logger';
import { createTrafficHourStore, type CaptureTransport } from './linkTrafficHourStoreCore.js';
import { LinkTrafficMeter } from './linkTraffic';

let current: { scope: string; meter: LinkTrafficMeter } | undefined;
let priorCheckpoint = Promise.resolve();
const activeMeters = new Set<LinkTrafficMeter>();
const log = createLogger('device-link:traffic');
let hostTrafficBridge: DesktopHostTrafficBridge | null = null;

export function configureHostRtcTrafficBridge(bridge: DesktopHostTrafficBridge | null): void {
  hostTrafficBridge = bridge;
}

function createMeter(previous: Promise<void>): LinkTrafficMeter {
  if (!getActiveAppSession().dataOwnerId) return new LinkTrafficMeter();
  const store = createTrafficHourStore(ownerScopedUserDataPath('device-link', 'traffic-v1'), log);
  return new LinkTrafficMeter({
    read: async () => { await previous; return store.read(); },
    mergeHour: store.mergeHour,
    onError: () => log.warn('could not update connection traffic history'),
    onActivity: (meter, active) => { if (active) activeMeters.add(meter); else activeMeters.delete(meter); },
  });
}

export function currentLinkTraffic(): LinkTrafficMeter {
  if (isAppSessionBoundaryPending()) return new LinkTrafficMeter();
  const scope = activeOwnerScopeKey();
  if (current?.scope !== scope) {
    if (current) priorCheckpoint = Promise.all([priorCheckpoint, current.meter.flush()]).then(() => {});
    current = { scope, meter: createMeter(priorCheckpoint) };
  }
  return current.meter;
}

const closingRtcHosts = new Set<Promise<void>>();
type ClosingHostEntry = {
  readonly transports: readonly CaptureTransport[];
  readonly promise: Promise<void>;
};
const closingHostEntries = new Set<ClosingHostEntry>();
type PendingHostFinal = {
  readonly contents: Electron.WebContents;
  readonly hostFinal: FinalTrafficFlush;
  readonly data: FinalTrafficPayload | undefined;
  readonly destroy: () => void;
  inFlight?: Promise<void>;
};
const pendingHostFinals = new Set<PendingHostFinal>();

function overlapsTransports(a: readonly CaptureTransport[], b: readonly CaptureTransport[]): boolean {
  return a.some(transport => b.includes(transport));
}

async function finalizePendingHostTraffic(entry: PendingHostFinal): Promise<void> {
  if (entry.inFlight) return entry.inFlight;
  const run = (async () => {
    if (entry.hostFinal.isConfirmed()) {
      pendingHostFinals.delete(entry);
      entry.destroy();
      return;
    }
    if (!entry.hostFinal.isSameOwner()) {
      entry.hostFinal.clearIfOwnerChanged();
      pendingHostFinals.delete(entry);
      entry.destroy();
      return;
    }
    if (entry.hostFinal.documentSignal.aborted) {
      await entry.hostFinal.confirmDocumentRevoked();
      pendingHostFinals.delete(entry);
      entry.destroy();
      return;
    }
    if (entry.contents.isDestroyed()) {
      throw createIpcError('PRECONDITION_FAILED', 'Capture window destroyed before traffic settlement confirmed');
    }
    await entry.hostFinal.flush(entry.data);
    pendingHostFinals.delete(entry);
    entry.destroy();
  })();
  entry.inFlight = run;
  try {
    await run;
  } finally {
    if (entry.inFlight === run) entry.inFlight = undefined;
  }
}

async function drainPendingHostTraffic(
  transports: readonly CaptureTransport[],
  bridge: DesktopHostTrafficBridge,
): Promise<void> {
  const matchingClosing = Array.from(closingHostEntries).filter(item => overlapsTransports(item.transports, transports));
  if (matchingClosing.length > 0) {
    await Promise.allSettled(matchingClosing.map(item => item.promise));
  }
  const matchingPending = Array.from(pendingHostFinals).filter(entry => overlapsTransports(entry.hostFinal.transports, transports));
  if (matchingPending.length > 0) {
    const results = await Promise.allSettled(matchingPending.map(entry => finalizePendingHostTraffic(entry)));
    const failed = results.find((item): item is PromiseRejectedResult => item.status === 'rejected');
    if (failed) throw failed.reason;
  }
  await bridge.drainRevokedTransports(transports);
}

export async function flushLinkTraffic(): Promise<void> {
  await Promise.allSettled(closingRtcHosts);
  const hostResults = await Promise.allSettled(
    Array.from(pendingHostFinals, entry => finalizePendingHostTraffic(entry)),
  );
  const meters = new Set(activeMeters);
  if (current) meters.add(current.meter);
  await Promise.all([priorCheckpoint, ...Array.from(meters, meter => meter.flush())]);
  const failedHost = hostResults.find((item): item is PromiseRejectedResult => item.status === 'rejected');
  if (failedHost) throw failedHost.reason;
}

export function registerRtcTraffic(
  host: DesktopCaptureWindow,
  channels: { REGISTER: string; TRAFFIC: string; FINISH_TRAFFIC: string; AGENT_NET_TRAFFIC?: string },
) {
  const ingress = createTransportIngress<Electron.WebContents>();
  const primaryTransport: CaptureTransport = channels.TRAFFIC === 'file-peer:host:traffic' ? 'file-peer' : 'direct-link';
  const agentNetTransport: 'agent-net-rtc' | undefined = channels.AGENT_NET_TRAFFIC ? 'agent-net-rtc' : undefined;
  ipcMain.handle(channels.REGISTER, event => {
    host.assertSender(event);
    if (isHostClientMode()) {
      const bridge = hostTrafficBridge;
      if (!bridge) throw createIpcError('PRECONDITION_FAILED', 'Host traffic bridge unavailable');
      const transports: CaptureTransport[] = agentNetTransport
        ? [primaryTransport, agentNetTransport]
        : [primaryTransport];
      const scope = activeOwnerScopeKey();
      const completeRegistration = () => {
        if (!isHostClientMode()) throw createIpcError('PRECONDITION_FAILED', 'Host client mode changed');
        if (hostTrafficBridge !== bridge) throw createIpcError('PRECONDITION_FAILED', 'Host traffic bridge changed');
        if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scope) {
          throw createIpcError('OWNER_CHANGED', 'Capture traffic owner changed');
        }
        host.assertSender(event);
        ingress.register(event.sender, () => {
          const frame = event.senderFrame;
          return {
            check() {
              if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scope ||
                  host.contents !== event.sender || event.sender.isDestroyed() || frame !== event.sender.mainFrame)
                throw new Error('TRANSPORT_OWNER_CHANGED');
            },
            record() {},
          };
        });
        bridge.register(host, event, primaryTransport, agentNetTransport);
        host.registered(event);
      };
      const needsDrain =
        Array.from(closingHostEntries).some(item => overlapsTransports(item.transports, transports))
        || Array.from(pendingHostFinals).some(entry => overlapsTransports(entry.hostFinal.transports, transports))
        || bridge.hasPendingRevocation(transports);
      if (needsDrain) {
        return drainPendingHostTraffic(transports, bridge).then(() => completeRegistration());
      }
      completeRegistration();
      return;
    }
    ingress.register(event.sender, () => {
      const meter = currentLinkTraffic();
      const scope = activeOwnerScopeKey();
      const frame = event.senderFrame;
      return {
        check() {
          if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scope ||
              host.contents !== event.sender || event.sender.isDestroyed() || frame !== event.sender.mainFrame)
            throw new Error('TRANSPORT_OWNER_CHANGED');
        },
        record: meter.record.bind(meter),
      };
    });
    host.registered(event);
  });
  ipcMain.handle(channels.TRAFFIC, (event, sent: unknown, received: unknown) => {
    if (host.retiringSender(event)) return;
    host.assertSender(event);
    if (isHostClientMode()) {
      const bridge = hostTrafficBridge;
      if (!bridge) throw createIpcError('PRECONDITION_FAILED', 'Host traffic bridge unavailable');
      return bridge.sample(event, primaryTransport, sent, received);
    }
    ingress.traffic(event.sender, 'deviceLink', sent, received);
  });
  if (channels.AGENT_NET_TRAFFIC) {
    ipcMain.handle(channels.AGENT_NET_TRAFFIC, (event, sent: unknown, received: unknown) => {
      if (host.retiringSender(event)) return;
      host.assertSender(event);
      if (isHostClientMode()) {
        const bridge = hostTrafficBridge;
        if (!bridge) throw createIpcError('PRECONDITION_FAILED', 'Host traffic bridge unavailable');
        return bridge.sample(event, 'agent-net-rtc', sent, received);
      }
      ingress.traffic(event.sender, 'agentNet', sent, received);
    });
  }
  const finishTraffic = (contents: Electron.WebContents, destroy: () => void) => {
    const record = ingress.takeFinal(contents);
    if (isHostClientMode()) {
      const hostFinal = hostTrafficBridge?.takeFinal(contents);
      if (!record && !hostFinal) { destroy(); return; }
      if (contents.isDestroyed()) {
        if (!hostFinal) { destroy(); return; }
        const entry: PendingHostFinal = { contents, hostFinal, data: undefined, destroy };
        pendingHostFinals.add(entry);
        const closing = finalizePendingHostTraffic(entry).catch(() => {
          log.warn('could not confirm destroyed host capture window retirement; retaining pending revocation');
        });
        const closingEntry: ClosingHostEntry = { transports: hostFinal.transports, promise: closing };
        closingRtcHosts.add(closing);
        closingHostEntries.add(closingEntry);
        void closing.finally(() => {
          closingRtcHosts.delete(closing);
          closingHostEntries.delete(closingEntry);
        });
        return;
      }
      const { port1, port2 } = new MessageChannelMain();
      let settled!: () => void;
      const closing = new Promise<void>(resolve => { settled = resolve; });
      closingRtcHosts.add(closing);
      const closingEntry: ClosingHostEntry | null = hostFinal
        ? { transports: hostFinal.transports, promise: closing }
        : null;
      if (closingEntry) closingHostEntries.add(closingEntry);
      let handled = false;
      const settleHost = (data?: FinalTrafficPayload) => {
        if (handled) return;
        handled = true;
        clearTimeout(timeout);
        port1.close();
        if (!hostFinal) {
          closingRtcHosts.delete(closing);
          if (closingEntry) closingHostEntries.delete(closingEntry);
          settled();
          destroy();
          return;
        }
        const entry: PendingHostFinal = { contents, hostFinal, data, destroy };
        pendingHostFinals.add(entry);
        void finalizePendingHostTraffic(entry).catch(() => {
          log.warn('could not finalize host connection traffic; retaining retiring capture window for retry');
        }).finally(() => {
          closingRtcHosts.delete(closing);
          if (closingEntry) closingHostEntries.delete(closingEntry);
          settled();
        });
      };
      const timeout = setTimeout(() => settleHost(undefined), 1000);
      port1.once('message', ({ data }) => {
        settleHost(data);
      });
      port1.start();
      try { contents.postMessage(channels.FINISH_TRAFFIC, null, [port2]); }
      catch { port2.close(); settleHost(undefined); }
      return;
    }
    if (!record || contents.isDestroyed()) { destroy(); return; }
    const { port1, port2 } = new MessageChannelMain();
    let settled!: () => void;
    const closing = new Promise<void>(resolve => { settled = resolve; });
    closingRtcHosts.add(closing);
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      closingRtcHosts.delete(closing);
      settled();
      clearTimeout(timeout);
      port1.close();
      destroy();
    };
    const timeout = setTimeout(finish, 1000);
    port1.once('message', ({ data }) => {
      if (finished) return;
      record.deviceLink(data?.sent, data?.received);
      if (data?.agentNet) record.agentNet(data.agentNet.sent, data.agentNet.received);
      finish();
    });
    port1.start();
    try { contents.postMessage(channels.FINISH_TRAFFIC, null, [port2]); }
    catch { port2.close(); finish(); }
  };
  return Object.assign(finishTraffic, { receive: ingress.receive });
}
