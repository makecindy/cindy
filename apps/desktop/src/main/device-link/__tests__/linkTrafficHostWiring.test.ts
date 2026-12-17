import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import {
  HOST_IPC_ENTRIES,
  findHostIpcEntry,
  hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import { AGENT_NET_RTC_LOCAL, DIRECT_LINK_LOCAL } from '../../../shared/directLink';
import { FILE_PEER_LOCAL } from '../../../shared/filePeer';
import { setHostClientMode } from '../../host-client-mode';
import { claimProxiedChannels } from '../../host-delegation';
import { createHostIpcProxy, registerHostIpcProxies } from '../../host-ipc-proxy';
import {
  DEVICE_TRAFFIC_HOST_CHANNELS,
  createDesktopHostTrafficBridge,
  isDeviceTrafficHostChannel,
  type HostTrafficReporterEvent,
} from '../../host-window-adapters/deviceTrafficHostBridgeCore';
import { DesktopCaptureWindow } from '../../remote-desktop/captureWindow';
import {
  captureReporterKey,
  createTrafficHourStore,
  type CaptureReporter,
} from '../linkTrafficHourStoreCore';
import {
  configureHostRtcTrafficBridge,
  flushLinkTraffic,
  registerRtcTraffic,
} from '../linkTraffic.desktop';

type FinalReply = (message: { data: { sent?: number; received?: number; agentNet?: { sent?: number; received?: number } } }) => void;

const harness = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
  portListeners: new Map<object, FinalReply>(),
  desktopDir: '',
  owner: 'owner-traffic-1',
  generation: 1,
  boundaryPending: false,
}));

vi.mock('electron', () => ({
  BrowserWindow: class {},
  session: {},
  ipcMain: {
    handle(channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) {
      harness.handlers.set(channel, fn);
    },
    removeHandler(channel: string) {
      harness.handlers.delete(channel);
    },
    on() {},
    removeAllListeners() {},
  },
  MessageChannelMain: class {
    port1 = {
      once: (_event: string, listener: FinalReply) => {
        harness.portListeners.set(this.port2, listener);
      },
      start() {},
      close() {},
    };
    port2 = { close() {} };
  },
}));

vi.mock('../../appSessionState', () => ({
  activeOwnerScopeKey: () => `${harness.owner}:${harness.generation}`,
  getActiveAppSession: () => ({ dataOwnerId: harness.owner, generation: harness.generation }),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(harness.desktopDir, harness.owner, ...parts),
  isAppSessionBoundaryPending: () => harness.boundaryPending,
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({ info() {}, debug() {}, warn() {}, error() {} }),
}));

afterEach(async () => {
  configureHostRtcTrafficBridge(null);
  setHostClientMode(false);
  harness.handlers.clear();
  harness.portListeners.clear();
  harness.owner = 'owner-traffic-1';
  harness.generation = 1;
  harness.boundaryPending = false;
  vi.unstubAllGlobals();
  if (harness.desktopDir) {
    await fs.rm(harness.desktopDir, { recursive: true, force: true });
    harness.desktopDir = '';
  }
});

function createFakeCapture(mode: 'direct' | 'files') {
  vi.stubGlobal('DESKTOP_CAPTURE_VITE_DEV_SERVER_URL', undefined);
  const mainFrame = { parent: null, url: `cindy-desktop-capture://capture/index.html?mode=${mode}` };
  let destroyed = false;
  let lastPort: object | undefined;
  const sender = Object.assign(new EventEmitter(), {
    mainFrame,
    isDestroyed: () => destroyed,
    postMessage(_channel: string, _message: unknown, ports: object[]) {
      lastPort = ports[0];
    },
  });
  const capture = new DesktopCaptureWindow(() => {}, mode);
  Object.assign(capture, {
    window: {
      webContents: sender,
      isDestroyed: () => destroyed,
      destroy() {
        destroyed = true;
        sender.emit('destroyed');
      },
    },
  });
  const event = { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
  return {
    capture,
    sender: sender as unknown as WebContents,
    event,
    isDestroyed: () => destroyed,
    replyFinal(data: { sent?: number; received?: number; agentNet?: { sent?: number; received?: number } }) {
      const listener = lastPort ? harness.portListeners.get(lastPort) : undefined;
      expect(listener).toBeTypeOf('function');
      listener!({ data });
    },
  };
}

it('routes direct-link, agent-net-rtc, and file-peer traffic via real registerRtcTraffic and HostIpcProxy without double-writing Desktop disk', async () => {
  harness.desktopDir = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-traffic-attached-'));
  const hostDir = await fs.mkdtemp(path.join(os.tmpdir(), 'host-traffic-attached-'));
  try {
    setHostClientMode(true);
    const { ipcMain } = await import('electron');
    const now = Math.floor(Date.now() / 15_000) * 15_000;
    const tick = Math.floor(now / 15_000);
    const hostStore = createTrafficHourStore(path.join(hostDir, harness.owner, 'device-link', 'traffic-v1'), { warn() {} });
    const reporterStates = new Map<string, { identity: Readonly<CaptureReporter>; retiring: boolean }>();
    const receivedFrames: Array<{ channel: string; documentId: string; frame: Record<string, unknown> }> = [];
    const finalGate = Promise.withResolvers<void>();
    let holdDirectFinal = false;

    const offeredEntries = HOST_IPC_ENTRIES.map(entry => ({
      channel: entry.channel,
      fingerprint: hostIpcFingerprint(entry),
    }));
    const modelConnection = {
      id: 'stream-capture-1',
      instance: 'host-inst-1',
      owner: { dataOwnerId: harness.owner, ownerGeneration: harness.generation },
      signal: new AbortController().signal,
    };

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (url.pathname === '/control/attachment') {
        return new Response(JSON.stringify({ protocol: 1, instanceId: 'host-inst-1', ready: true, capabilities: [] }), { status: 200 });
      }
      if (url.pathname === '/control/ipc-manifest') {
        return new Response(JSON.stringify({ protocol: 1, instanceId: 'host-inst-1', entries: offeredEntries }), { status: 200 });
      }
      if (url.pathname === '/api/ipc/internal%3Adocument-lifetime') {
        return new Response(JSON.stringify({ ok: true, result: 'ticket-' + headers['x-cindy-ipc-document'] }), { status: 200 });
      }
      const channel = decodeURIComponent(url.pathname.slice('/api/ipc/'.length));
      if (isDeviceTrafficHostChannel(channel)) {
        const documentId = headers['x-cindy-ipc-document'] ?? '';
        const frame = body.args[0] as Record<string, unknown>;
        receivedFrames.push({ channel, documentId, frame });
        const transport = channel === 'agent-net-rtc:host:traffic'
          ? 'agent-net-rtc'
          : channel === 'file-peer:host:traffic'
            ? 'file-peer'
            : 'direct-link';
        const state = reporterStates.get(`${documentId}::${transport}`);
        if (!state || captureReporterKey(state.identity) !== frame.source) {
          return new Response(JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'unknown reporter' } }), { status: 403 });
        }
        if (frame.final === true && !state.retiring) {
          return new Response(JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'not retiring' } }), { status: 403 });
        }
        if (holdDirectFinal && channel === 'direct-link:host:traffic' && frame.final === true) {
          await finalGate.promise;
        }
        if (typeof frame.sequence === 'number') {
          await hostStore.settle(state.identity, {
            time: frame.time as number,
            sequence: frame.sequence as number,
            sent: frame.sent as number,
            received: frame.received as number,
          }, () => {});
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false, error: { code: 'channel_unknown', message: 'unknown' } }), { status: 404 });
    };

    const proxy = createHostIpcProxy({
      baseUrl: 'http://127.0.0.1:43199',
      token: 'tok-test',
      instanceId: 'host-inst-1',
      fetch: fakeFetch,
      modelConnection: () => modelConnection,
      readOwner: () => ({ dataOwnerId: harness.owner, ownerGeneration: harness.generation, canEnterApp: true }),
      isOwnerBoundaryPending: () => harness.boundaryPending,
      applyAuthState() {},
    });

    let trackWebContents!: (sender: WebContents) => { id: string; signal: AbortSignal };
    const admit = vi.fn();
    const routed = registerHostIpcProxies({
      ipcMain,
      proxy,
      admit: {
        'trusted-app-renderer': admit,
        'trusted-main-shell-renderer': admit,
        'trusted-main-window-main-frame': admit,
      },
      trackWebContents(track) {
        trackWebContents = track;
      },
    });
    claimProxiedChannels(ipcMain, () => {}, routed.filter(ch => !isDeviceTrafficHostChannel(ch)), []);
    for (const ch of DEVICE_TRAFFIC_HOST_CHANNELS) ipcMain.removeHandler(ch);

    const onReporterState = (evt: HostTrafficReporterEvent) => {
      reporterStates.set(`${evt.documentId}::${evt.identity.transport}`, {
        identity: evt.identity,
        retiring: evt.retiring,
      });
    };
    configureHostRtcTrafficBridge(createDesktopHostTrafficBridge({
      readOwner: () => (harness.boundaryPending ? null : { dataOwnerId: harness.owner, ownerGeneration: harness.generation }),
      trackDocument: sender => trackWebContents(sender),
      invoke(channel, frame, document) {
        const entry = findHostIpcEntry(channel)!;
        return proxy.invoke(entry, [frame], document) as Promise<void>;
      },
      now: () => now,
      onReporterState,
    }));

    const direct = createFakeCapture('direct');
    const files = createFakeCapture('files');
    const finishDirect = registerRtcTraffic(direct.capture, {
      ...DIRECT_LINK_LOCAL,
      AGENT_NET_TRAFFIC: AGENT_NET_RTC_LOCAL.TRAFFIC,
    });
    const finishFiles = registerRtcTraffic(files.capture, FILE_PEER_LOCAL);

    expect(harness.handlers.get(DIRECT_LINK_LOCAL.REGISTER)!(direct.event)).toBeUndefined();
    expect(harness.handlers.get(FILE_PEER_LOCAL.REGISTER)!(files.event)).toBeUndefined();

    const ordinaryAppEvent = {
      sender: Object.assign(new EventEmitter(), { mainFrame: { parent: null, url: 'app://main/index.html' }, isDestroyed: () => false }),
      senderFrame: { parent: null, url: 'app://main/index.html' },
    } as unknown as IpcMainInvokeEvent;
    expect(() => harness.handlers.get(DIRECT_LINK_LOCAL.TRAFFIC)!(ordinaryAppEvent, 10, 20)).toThrow(/PERMISSION_DENIED/);
    expect(() => harness.handlers.get(AGENT_NET_RTC_LOCAL.TRAFFIC)!(ordinaryAppEvent, 10, 20)).toThrow(/PERMISSION_DENIED/);
    expect(() => harness.handlers.get(FILE_PEER_LOCAL.TRAFFIC)!(ordinaryAppEvent, 10, 20)).toThrow(/PERMISSION_DENIED/);

    expect(await harness.handlers.get(DIRECT_LINK_LOCAL.TRAFFIC)!(direct.event, 40, 50)).toBeUndefined();
    expect(await harness.handlers.get(AGENT_NET_RTC_LOCAL.TRAFFIC)!(direct.event, 12, 18)).toBeUndefined();
    expect(await harness.handlers.get(FILE_PEER_LOCAL.TRAFFIC)!(files.event, 7, 9)).toBeUndefined();

    holdDirectFinal = true;
    direct.capture.dispose(finishDirect);
    direct.replyFinal({ sent: 55, received: 75, agentNet: { sent: 20, received: 30 } });
    await Promise.resolve();
    expect(direct.isDestroyed()).toBe(false);

    const flushPromise = flushLinkTraffic();
    finalGate.resolve();
    files.capture.dispose(finishFiles);
    files.replyFinal({ sent: 11, received: 13 });
    await flushPromise;
    await flushLinkTraffic();
    expect(direct.isDestroyed()).toBe(true);
    expect(files.isDestroyed()).toBe(true);

    expect(await hostStore.read()).toEqual([[tick, 66, 88, 20, 30]]);
    await expect(fs.access(path.join(harness.desktopDir, harness.owner, 'device-link', 'traffic-v1'))).rejects.toMatchObject({ code: 'ENOENT' });

    const finalFrames = receivedFrames.filter(item => item.frame.final === true);
    expect(finalFrames.map(item => item.channel).sort()).toEqual([
      'agent-net-rtc:host:traffic',
      'direct-link:host:traffic',
      'file-peer:host:traffic',
    ]);
  } finally {
    await fs.rm(hostDir, { recursive: true, force: true });
  }
});

it('fails closed in attached mode without a configured bridge and preserves standalone disk recording when detached', async () => {
  harness.desktopDir = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-traffic-standalone-'));
  setHostClientMode(true);
  configureHostRtcTrafficBridge(null);
  const directAttached = createFakeCapture('direct');
  registerRtcTraffic(directAttached.capture, {
    ...DIRECT_LINK_LOCAL,
    AGENT_NET_TRAFFIC: AGENT_NET_RTC_LOCAL.TRAFFIC,
  });
  expect(() => harness.handlers.get(DIRECT_LINK_LOCAL.REGISTER)!(directAttached.event)).toThrow(/PRECONDITION_FAILED/);
  await expect(fs.access(path.join(harness.desktopDir, harness.owner, 'device-link', 'traffic-v1'))).rejects.toMatchObject({ code: 'ENOENT' });

  setHostClientMode(false);
  harness.handlers.clear();
  const directStandalone = createFakeCapture('direct');
  const finishStandalone = registerRtcTraffic(directStandalone.capture, {
    ...DIRECT_LINK_LOCAL,
    AGENT_NET_TRAFFIC: AGENT_NET_RTC_LOCAL.TRAFFIC,
  });
  harness.handlers.get(DIRECT_LINK_LOCAL.REGISTER)!(directStandalone.event);
  harness.handlers.get(DIRECT_LINK_LOCAL.TRAFFIC)!(directStandalone.event, 30, 40);
  harness.handlers.get(AGENT_NET_RTC_LOCAL.TRAFFIC)!(directStandalone.event, 5, 6);
  directStandalone.capture.dispose(finishStandalone);
  directStandalone.replyFinal({ sent: 35, received: 45, agentNet: { sent: 8, received: 9 } });
  await flushLinkTraffic();
  const desktopStore = createTrafficHourStore(path.join(harness.desktopDir, harness.owner, 'device-link', 'traffic-v1'), { warn() {} });
  const rows = await desktopStore.read();
  expect(rows).toHaveLength(1);
  expect(rows[0]!.slice(1)).toEqual([35, 45, 8, 9]);
});
