import { createTransportIngress } from './deviceTransportIngressCore.js';
import { ipcMain, MessageChannelMain } from 'electron';
import type { DesktopCaptureWindow } from '../remote-desktop/captureWindow';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState';
import { createLogger } from '../logger';
import { createTrafficHourStore } from './linkTrafficHourStoreCore.js';
import { LinkTrafficMeter } from './linkTraffic';

let current: { scope: string; meter: LinkTrafficMeter } | undefined;
let priorCheckpoint = Promise.resolve();
const activeMeters = new Set<LinkTrafficMeter>();
const log = createLogger('device-link:traffic');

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

export async function flushLinkTraffic(): Promise<void> {
  await Promise.all(closingRtcHosts);
  const meters = new Set(activeMeters);
  if (current) meters.add(current.meter);
  await Promise.all([priorCheckpoint, ...Array.from(meters, meter => meter.flush())]);
}

export function registerRtcTraffic(
  host: DesktopCaptureWindow,
  channels: { REGISTER: string; TRAFFIC: string; FINISH_TRAFFIC: string; AGENT_NET_TRAFFIC?: string },
) {
  const ingress = createTransportIngress<Electron.WebContents>();
  ipcMain.handle(channels.REGISTER, event => {
    host.assertSender(event);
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
    ingress.traffic(event.sender, 'deviceLink', sent, received);
  });
  if (channels.AGENT_NET_TRAFFIC) {
    ipcMain.handle(channels.AGENT_NET_TRAFFIC, (event, sent: unknown, received: unknown) => {
      if (host.retiringSender(event)) return;
      host.assertSender(event);
      ingress.traffic(event.sender, 'agentNet', sent, received);
    });
  }
  const finishTraffic = (contents: Electron.WebContents, destroy: () => void) => {
    const record = ingress.takeFinal(contents);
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
