import { randomBytes, verify } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import {
  HOST_IPC_ENTRIES,
  captureTrafficOpenSigningMessage,
  captureTrafficRetireSigningMessage,
  findHostIpcEntry,
  hostIpcFingerprint,
  isCaptureTrafficWindowRole,
  validateCaptureTrafficStreams,
  type CaptureTrafficStreamSpec,
  type CaptureTrafficWindowRole,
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
} from '../../host-window-adapters/deviceTrafficHostBridgeCore';
import {
  createHostWindowRoles,
  nativeWindowPublicKey,
  type CaptureTrafficWindowInput,
} from '../../hostWindowRoleCore';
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
  warns: [] as string[],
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
  createLogger: () => ({
    info() {},
    debug() {},
    warn(message: string) {
      harness.warns.push(message);
    },
    error() {},
  }),
}));

afterEach(async () => {
  configureHostRtcTrafficBridge(null);
  setHostClientMode(false);
  harness.handlers.clear();
  harness.portListeners.clear();
  harness.warns.length = 0;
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
  let destroyed = false;
  const mainFrame = {
    parent: null,
    detached: false,
    url: `cindy-desktop-capture://capture/index.html?mode=${mode}`,
    isDestroyed: () => destroyed,
  };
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

it('routes all 3 traffic channels with real Ed25519 capture-window proofs, keeps retiring window alive on hold failure without swallowing errors, blocks takeover, and recovers idempotently', async () => {
  harness.desktopDir = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-traffic-attached-'));
  const hostDir = await fs.mkdtemp(path.join(os.tmpdir(), 'host-traffic-attached-'));
  try {
    setHostClientMode(true);
    const { ipcMain } = await import('electron');
    const now = Math.floor(Date.now() / 15_000) * 15_000 - 30_000;
    const tick = Math.floor(now / 15_000);
    const hostStore = createTrafficHourStore(path.join(hostDir, harness.owner, 'device-link', 'traffic-v1'), { warn() {} });
    const challenge = randomBytes(32).toString('base64url');
    const streamAbort = new AbortController();
    const modelConnection = {
      id: 'stream-capture-1',
      instance: 'host-inst-1',
      owner: { dataOwnerId: harness.owner, ownerGeneration: harness.generation },
      signal: streamAbort.signal,
    };
    const roles = createHostWindowRoles({
      main: () => null,
      secondary: () => false,
      shell: () => false,
      fromSender: () => null,
      trusted: () => false,
    });
    roles.ready({
      streamId: modelConnection.id,
      windowChallenge: challenge,
      signal: streamAbort.signal,
      subscribe: () => () => {},
    });

    const verifiedDocs = new Map<string, {
      ticket: string;
      role: CaptureTrafficWindowRole;
      connectionGeneration: number;
      streams: readonly CaptureTrafficStreamSpec[];
      retiring: boolean;
      owner: { dataOwnerId: string; ownerGeneration: number };
    }>();
    const receivedFrames: Array<{ channel: string; documentId: string; frame: Record<string, unknown> }> = [];
    let hostHeld = false;
    let dropFileFinalReplies = 0;
    let markRetiringCount = 0;

    const offeredEntries = HOST_IPC_ENTRIES.map(entry => ({
      channel: entry.channel,
      fingerprint: hostIpcFingerprint(entry),
    }));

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
        const docId = headers['x-cindy-ipc-document'] ?? '';
        if (body.operation === 'open') {
          const wb = body.windowBinding;
          if (!wb || wb.kind !== 'capture-traffic' || !isCaptureTrafficWindowRole(wb.windowRole)) {
            return new Response(JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'missing capture binding' } }), { status: 403 });
          }
          const streams = validateCaptureTrafficStreams(wb.windowRole, wb.streams);
          if (!streams) {
            return new Response(JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'invalid streams' } }), { status: 403 });
          }
          const message = captureTrafficOpenSigningMessage({
            instanceId: 'host-inst-1',
            streamId: modelConnection.id,
            challenge,
            connectionGeneration: wb.connectionGeneration,
            documentId: docId,
            born: body.born,
            owner: body.owner,
            windowRole: wb.windowRole,
            streams,
          });
          const sig = Buffer.from(wb.proof, 'base64url');
          if (!verify(null, Buffer.from(message), nativeWindowPublicKey, sig)) {
            return new Response(JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'bad open proof' } }), { status: 403 });
          }
          const ticket = `ticket-${docId}`;
          verifiedDocs.set(docId, {
            ticket,
            role: wb.windowRole,
            connectionGeneration: wb.connectionGeneration,
            streams,
            retiring: false,
            owner: body.owner,
          });
          return new Response(JSON.stringify({ ok: true, result: ticket }), { status: 200 });
        }
        if (body.operation === 'mark-retiring') {
          const doc = verifiedDocs.get(docId);
          const rp = body.captureRetireProof;
          if (!doc || doc.ticket !== body.ticket || !rp || rp.kind !== 'capture-traffic-retire') {
            return new Response(JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'invalid retire proof' } }), { status: 403 });
          }
          const message = captureTrafficRetireSigningMessage({
            instanceId: 'host-inst-1',
            streamId: modelConnection.id,
            challenge,
            connectionGeneration: doc.connectionGeneration,
            documentId: docId,
            ticket: doc.ticket,
            owner: body.owner,
            windowRole: doc.role,
          });
          const sig = Buffer.from(rp.proof, 'base64url');
          if (!verify(null, Buffer.from(message), nativeWindowPublicKey, sig)) {
            return new Response(JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'bad retire proof' } }), { status: 403 });
          }
          doc.retiring = true;
          markRetiringCount += 1;
          return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
        }
        if (body.operation === 'retire' || body.operation === 'release') {
          verifiedDocs.delete(docId);
          return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }
      const channel = decodeURIComponent(url.pathname.slice('/api/ipc/'.length));
      if (isDeviceTrafficHostChannel(channel)) {
        const documentId = headers['x-cindy-ipc-document'] ?? '';
        const doc = verifiedDocs.get(documentId);
        const frame = body.args[0] as Record<string, unknown>;
        receivedFrames.push({ channel, documentId, frame });
        if (!doc) {
          return new Response(JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'unverified capture doc' } }), { status: 403 });
        }
        if (hostHeld) {
          return new Response(JSON.stringify({ ok: false, error: { code: 'PRECONDITION_FAILED', message: 'Host profile is held' } }), { status: 409 });
        }
        const transport = channel === 'agent-net-rtc:host:traffic'
          ? 'agent-net-rtc'
          : channel === 'file-peer:host:traffic'
            ? 'file-peer'
            : 'direct-link';
        const spec = doc.streams.find(item => item.transport === transport);
        if (!spec) {
          return new Response(JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'wrong capture transport' } }), { status: 403 });
        }
        const identity: CaptureReporter = {
          owner: doc.owner.dataOwnerId,
          ownerGeneration: doc.owner.ownerGeneration,
          transport: spec.transport,
          reporter: spec.reporter,
          generation: spec.generation,
          stream: spec.stream,
        };
        if (captureReporterKey(identity) !== frame.source) {
          return new Response(JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'source mismatch' } }), { status: 403 });
        }
        if (frame.final === true && !doc.retiring) {
          return new Response(JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'not retiring' } }), { status: 403 });
        }
        if (typeof frame.sequence === 'number') {
          await hostStore.settle(identity, {
            time: frame.time as number,
            sequence: frame.sequence as number,
            sent: frame.sent as number,
            received: frame.received as number,
          }, () => {});
        }
        if (dropFileFinalReplies > 0 && channel === 'file-peer:host:traffic' && frame.final === true) {
          dropFileFinalReplies -= 1;
          throw new Error('Simulated lost HTTP reply after commit');
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false, error: { code: 'channel_unknown', message: 'unknown' } }), { status: 404 });
    };

    const proxy = createHostIpcProxy({
      baseUrl: 'http://127.0.0.1:43199',
      token: 'tok-test',
      instanceId: 'host-inst-1',
      windows: roles,
      fetch: fakeFetch,
      modelConnection: () => modelConnection,
      readOwner: () => ({ dataOwnerId: harness.owner, ownerGeneration: harness.generation, canEnterApp: true }),
      isOwnerBoundaryPending: () => harness.boundaryPending,
      applyAuthState() {},
    });

    let trackCaptureDocument!: (event: IpcMainInvokeEvent, input: CaptureTrafficWindowInput) => { id: string; signal: AbortSignal };
    const admit = vi.fn();
    const routed = registerHostIpcProxies({
      ipcMain,
      proxy,
      admit: {
        'trusted-app-renderer': admit,
        'trusted-main-shell-renderer': admit,
        'trusted-main-window-main-frame': admit,
      },
      trackCaptureDocument(track) {
        trackCaptureDocument = track;
      },
    });
    claimProxiedChannels(ipcMain, () => {}, routed.filter(ch => !isDeviceTrafficHostChannel(ch)), []);
    for (const ch of DEVICE_TRAFFIC_HOST_CHANNELS) ipcMain.removeHandler(ch);

    configureHostRtcTrafficBridge(createDesktopHostTrafficBridge({
      readOwner: () => (harness.boundaryPending ? null : { dataOwnerId: harness.owner, ownerGeneration: harness.generation }),
      registerCaptureWindow: (event, input) => trackCaptureDocument(event, input),
      markCaptureRetiring: document => proxy.markCaptureTrafficRetiring!(document),
      awaitCaptureDocumentRetired: documentId => proxy.awaitCaptureTrafficDocumentRetired?.(documentId) ?? Promise.resolve(),
      invoke(channel, frame, document) {
        const entry = findHostIpcEntry(channel)!;
        return proxy.invoke(entry, [frame], document) as Promise<void>;
      },
      now: () => now,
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

    hostHeld = true;
    direct.capture.dispose(finishDirect);
    direct.replyFinal({ sent: 55, received: 75, agentNet: { sent: 20, received: 30 } });
    await expect(flushLinkTraffic()).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(direct.isDestroyed()).toBe(false);

    const directReplacement = createFakeCapture('direct');
    const finishDirectReplacement = registerRtcTraffic(directReplacement.capture, {
      ...DIRECT_LINK_LOCAL,
      AGENT_NET_TRAFFIC: AGENT_NET_RTC_LOCAL.TRAFFIC,
    });
    await expect(Promise.resolve().then(() => harness.handlers.get(DIRECT_LINK_LOCAL.REGISTER)!(directReplacement.event)))
      .rejects.toThrow(/PRECONDITION_FAILED/);

    hostHeld = false;
    await flushLinkTraffic();
    expect(direct.isDestroyed()).toBe(true);

    expect(harness.handlers.get(DIRECT_LINK_LOCAL.REGISTER)!(directReplacement.event)).toBeUndefined();
    directReplacement.capture.dispose(finishDirectReplacement);
    directReplacement.replyFinal({ sent: 0, received: 0, agentNet: { sent: 0, received: 0 } });
    await flushLinkTraffic();
    expect(directReplacement.isDestroyed()).toBe(true);

    dropFileFinalReplies = 3;
    files.capture.dispose(finishFiles);
    files.replyFinal({ sent: 11, received: 13 });
    await expect(flushLinkTraffic()).rejects.toThrow(/RESULT_UNKNOWN|lost HTTP reply/);
    expect(files.isDestroyed()).toBe(false);

    const filesReplacement = createFakeCapture('files');
    registerRtcTraffic(filesReplacement.capture, FILE_PEER_LOCAL);
    await expect(Promise.resolve().then(() => harness.handlers.get(FILE_PEER_LOCAL.REGISTER)!(filesReplacement.event)))
      .rejects.toThrow(/RESULT_UNKNOWN|lost HTTP reply/);

    await flushLinkTraffic();
    expect(files.isDestroyed()).toBe(true);
    expect(markRetiringCount).toBeGreaterThanOrEqual(4);

    expect(await hostStore.read()).toEqual([[tick, 66, 88, 20, 30]]);
    await expect(fs.access(path.join(harness.desktopDir, harness.owner, 'device-link', 'traffic-v1'))).rejects.toMatchObject({ code: 'ENOENT' });

    const finalFrames = receivedFrames.filter(item => item.frame.final === true);
    expect(new Set(finalFrames.map(item => item.channel))).toEqual(new Set([
      'agent-net-rtc:host:traffic',
      'direct-link:host:traffic',
      'file-peer:host:traffic',
    ]));
  } finally {
    await fs.rm(hostDir, { recursive: true, force: true });
  }
});

it('recovers transport readiness during normal operation after transient hold or lost final reply without quit flush, keeps independent transports isolated, and rechecks sender/owner after async drain', async () => {
  harness.desktopDir = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-traffic-normal-retry-'));
  const hostDir = await fs.mkdtemp(path.join(os.tmpdir(), 'host-traffic-normal-retry-'));
  try {
    setHostClientMode(true);
    const { ipcMain } = await import('electron');
    const now = Math.floor(Date.now() / 15_000) * 15_000 - 30_000;
    const tick = Math.floor(now / 15_000);
    const hostStore = createTrafficHourStore(path.join(hostDir, harness.owner, 'device-link', 'traffic-v1'), { warn() {} });
    const challenge = randomBytes(32).toString('base64url');
    const streamAbort = new AbortController();
    const modelConnection = {
      id: 'stream-capture-normal-retry',
      instance: 'host-inst-normal-retry',
      owner: { dataOwnerId: harness.owner, ownerGeneration: harness.generation },
      signal: streamAbort.signal,
    };
    const roles = createHostWindowRoles({
      main: () => null,
      secondary: () => false,
      shell: () => false,
      fromSender: () => null,
      trusted: () => false,
    });
    roles.ready({
      streamId: modelConnection.id,
      windowChallenge: challenge,
      signal: streamAbort.signal,
      subscribe: () => () => {},
    });

    const verifiedDocs = new Map<string, {
      ticket: string;
      role: CaptureTrafficWindowRole;
      connectionGeneration: number;
      streams: readonly CaptureTrafficStreamSpec[];
      retiring: boolean;
      owner: { dataOwnerId: string; ownerGeneration: number };
    }>();
    let hostHeld = false;
    let dropFileFinalReplies = 0;
    let directFinalAttempts = 0;
    let fileFinalAttempts = 0;
    let pauseNextDirectFinal: PromiseWithResolvers<void> | null = null;
    let directFinalReached: PromiseWithResolvers<void> | null = null;

    const offeredEntries = HOST_IPC_ENTRIES.map(entry => ({
      channel: entry.channel,
      fingerprint: hostIpcFingerprint(entry),
    }));

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (url.pathname === '/control/attachment') {
        return new Response(JSON.stringify({ protocol: 1, instanceId: modelConnection.instance, ready: true, capabilities: [] }), { status: 200 });
      }
      if (url.pathname === '/control/ipc-manifest') {
        return new Response(JSON.stringify({ protocol: 1, instanceId: modelConnection.instance, entries: offeredEntries }), { status: 200 });
      }
      if (url.pathname === '/api/ipc/internal%3Adocument-lifetime') {
        const docId = headers['x-cindy-ipc-document'] ?? '';
        if (body.operation === 'open') {
          const wb = body.windowBinding;
          const streams = validateCaptureTrafficStreams(wb.windowRole, wb.streams)!;
          const ticket = `ticket-${docId}`;
          verifiedDocs.set(docId, {
            ticket,
            role: wb.windowRole,
            connectionGeneration: wb.connectionGeneration,
            streams,
            retiring: false,
            owner: body.owner,
          });
          return new Response(JSON.stringify({ ok: true, result: ticket }), { status: 200 });
        }
        if (body.operation === 'mark-retiring') {
          const doc = verifiedDocs.get(docId);
          if (!doc || doc.ticket !== body.ticket) {
            return new Response(JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'invalid retire' } }), { status: 403 });
          }
          doc.retiring = true;
          return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
        }
        if (body.operation === 'retire' || body.operation === 'release') {
          verifiedDocs.delete(docId);
          return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }
      const channel = decodeURIComponent(url.pathname.slice('/api/ipc/'.length));
      if (isDeviceTrafficHostChannel(channel)) {
        const documentId = headers['x-cindy-ipc-document'] ?? '';
        const doc = verifiedDocs.get(documentId);
        const frame = body.args[0] as Record<string, unknown>;
        if (!doc) {
          return new Response(JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'unverified capture doc' } }), { status: 403 });
        }
        if (channel === 'direct-link:host:traffic' && frame.final === true) {
          directFinalAttempts += 1;
          if (pauseNextDirectFinal) {
            const gate = pauseNextDirectFinal;
            pauseNextDirectFinal = null;
            directFinalReached?.resolve();
            await gate.promise;
          }
        }
        if (channel === 'file-peer:host:traffic' && frame.final === true) {
          fileFinalAttempts += 1;
        }
        if (hostHeld) {
          return new Response(JSON.stringify({ ok: false, error: { code: 'PRECONDITION_FAILED', message: 'Host profile is held' } }), { status: 409 });
        }
        const transport = channel === 'agent-net-rtc:host:traffic'
          ? 'agent-net-rtc'
          : channel === 'file-peer:host:traffic'
            ? 'file-peer'
            : 'direct-link';
        const spec = doc.streams.find(item => item.transport === transport)!;
        const identity: CaptureReporter = {
          owner: doc.owner.dataOwnerId,
          ownerGeneration: doc.owner.ownerGeneration,
          transport: spec.transport,
          reporter: spec.reporter,
          generation: spec.generation,
          stream: spec.stream,
        };
        if (typeof frame.sequence === 'number') {
          await hostStore.settle(identity, {
            time: frame.time as number,
            sequence: frame.sequence as number,
            sent: frame.sent as number,
            received: frame.received as number,
          }, () => {});
        }
        if (dropFileFinalReplies > 0 && channel === 'file-peer:host:traffic' && frame.final === true) {
          dropFileFinalReplies -= 1;
          throw new Error('Simulated lost HTTP reply after commit');
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false, error: { code: 'channel_unknown', message: 'unknown' } }), { status: 404 });
    };

    const proxy = createHostIpcProxy({
      baseUrl: 'http://127.0.0.1:43198',
      token: 'tok-normal-retry',
      instanceId: modelConnection.instance,
      windows: roles,
      fetch: fakeFetch,
      modelConnection: () => modelConnection,
      readOwner: () => ({ dataOwnerId: harness.owner, ownerGeneration: harness.generation, canEnterApp: true }),
      isOwnerBoundaryPending: () => harness.boundaryPending,
      applyAuthState() {},
    });

    let trackCaptureDocument!: (event: IpcMainInvokeEvent, input: CaptureTrafficWindowInput) => { id: string; signal: AbortSignal };
    const admit = vi.fn();
    const routed = registerHostIpcProxies({
      ipcMain,
      proxy,
      admit: {
        'trusted-app-renderer': admit,
        'trusted-main-shell-renderer': admit,
        'trusted-main-window-main-frame': admit,
      },
      trackCaptureDocument(track) {
        trackCaptureDocument = track;
      },
    });
    claimProxiedChannels(ipcMain, () => {}, routed.filter(ch => !isDeviceTrafficHostChannel(ch)), []);
    for (const ch of DEVICE_TRAFFIC_HOST_CHANNELS) ipcMain.removeHandler(ch);

    configureHostRtcTrafficBridge(createDesktopHostTrafficBridge({
      readOwner: () => (harness.boundaryPending ? null : { dataOwnerId: harness.owner, ownerGeneration: harness.generation }),
      registerCaptureWindow: (event, input) => trackCaptureDocument(event, input),
      markCaptureRetiring: document => proxy.markCaptureTrafficRetiring!(document),
      awaitCaptureDocumentRetired: documentId => proxy.awaitCaptureTrafficDocumentRetired?.(documentId) ?? Promise.resolve(),
      invoke(channel, frame, document) {
        const entry = findHostIpcEntry(channel)!;
        return proxy.invoke(entry, [frame], document) as Promise<void>;
      },
      now: () => now,
    }));

    const attachReadyProbe = (capture: DesktopCaptureWindow) => {
      let resolved = false;
      Object.assign(capture, {
        ready: {
          resolve() { resolved = true; },
          reject() {},
          timer: undefined as unknown as ReturnType<typeof setTimeout>,
        },
      });
      return {
        isReady: () => resolved,
        clear: () => {},
      };
    };

    const direct = createFakeCapture('direct');
    const files = createFakeCapture('files');
    const finishDirect = registerRtcTraffic(direct.capture, {
      ...DIRECT_LINK_LOCAL,
      AGENT_NET_TRAFFIC: AGENT_NET_RTC_LOCAL.TRAFFIC,
    });
    const finishFiles = registerRtcTraffic(files.capture, FILE_PEER_LOCAL);
    await harness.handlers.get(DIRECT_LINK_LOCAL.REGISTER)!(direct.event);
    await harness.handlers.get(FILE_PEER_LOCAL.REGISTER)!(files.event);
    await harness.handlers.get(DIRECT_LINK_LOCAL.TRAFFIC)!(direct.event, 40, 50);
    await harness.handlers.get(AGENT_NET_RTC_LOCAL.TRAFFIC)!(direct.event, 12, 18);
    await harness.handlers.get(FILE_PEER_LOCAL.TRAFFIC)!(files.event, 7, 9);

    hostHeld = true;
    const warnsBeforeDirectHold = harness.warns.length;
    direct.capture.dispose(finishDirect);
    direct.replyFinal({ sent: 55, received: 75, agentNet: { sent: 20, received: 30 } });
    await vi.waitFor(() => {
      expect(directFinalAttempts).toBeGreaterThanOrEqual(1);
      expect(harness.warns.length).toBeGreaterThan(warnsBeforeDirectHold);
    });
    expect(direct.isDestroyed()).toBe(false);

    const directBlocked = createFakeCapture('direct');
    const blockedProbe = attachReadyProbe(directBlocked.capture);
    registerRtcTraffic(directBlocked.capture, {
      ...DIRECT_LINK_LOCAL,
      AGENT_NET_TRAFFIC: AGENT_NET_RTC_LOCAL.TRAFFIC,
    });
    await expect(Promise.resolve().then(() => harness.handlers.get(DIRECT_LINK_LOCAL.REGISTER)!(directBlocked.event)))
      .rejects.toThrow(/PRECONDITION_FAILED/);
    expect(blockedProbe.isReady()).toBe(false);
    expect(direct.isDestroyed()).toBe(false);
    blockedProbe.clear();

    hostHeld = false;
    dropFileFinalReplies = 1;
    const warnsBeforeFileDrop = harness.warns.length;
    files.capture.dispose(finishFiles);
    files.replyFinal({ sent: 11, received: 13 });
    await vi.waitFor(() => {
      expect(fileFinalAttempts).toBeGreaterThanOrEqual(1);
      expect(harness.warns.length).toBeGreaterThan(warnsBeforeFileDrop);
    });
    expect(files.isDestroyed()).toBe(false);

    const directRetry = createFakeCapture('direct');
    const directProbe = attachReadyProbe(directRetry.capture);
    const finishDirectRetry = registerRtcTraffic(directRetry.capture, {
      ...DIRECT_LINK_LOCAL,
      AGENT_NET_TRAFFIC: AGENT_NET_RTC_LOCAL.TRAFFIC,
    });
    await harness.handlers.get(DIRECT_LINK_LOCAL.REGISTER)!(directRetry.event);
    expect(directProbe.isReady()).toBe(true);
    expect(direct.isDestroyed()).toBe(true);
    expect(files.isDestroyed()).toBe(false);
    directProbe.clear();

    const filesRetry = createFakeCapture('files');
    const filesProbe = attachReadyProbe(filesRetry.capture);
    const finishFilesRetry = registerRtcTraffic(filesRetry.capture, FILE_PEER_LOCAL);
    await harness.handlers.get(FILE_PEER_LOCAL.REGISTER)!(filesRetry.event);
    expect(filesProbe.isReady()).toBe(true);
    expect(files.isDestroyed()).toBe(true);
    filesProbe.clear();

    expect(await hostStore.read()).toEqual([[tick, 66, 88, 20, 30]]);

    hostHeld = true;
    const warnsBeforeRetryHold = harness.warns.length;
    directRetry.capture.dispose(finishDirectRetry);
    directRetry.replyFinal({ sent: 0, received: 0, agentNet: { sent: 0, received: 0 } });
    await vi.waitFor(() => { expect(harness.warns.length).toBeGreaterThan(warnsBeforeRetryHold); });
    expect(directRetry.isDestroyed()).toBe(false);
    hostHeld = false;

    const diesGate = Promise.withResolvers<void>();
    pauseNextDirectFinal = diesGate;
    directFinalReached = Promise.withResolvers<void>();
    const directDiesDuringDrain = createFakeCapture('direct');
    const diesProbe = attachReadyProbe(directDiesDuringDrain.capture);
    registerRtcTraffic(directDiesDuringDrain.capture, {
      ...DIRECT_LINK_LOCAL,
      AGENT_NET_TRAFFIC: AGENT_NET_RTC_LOCAL.TRAFFIC,
    });
    const attemptsBefore = directFinalAttempts;
    const regA = Promise.resolve().then(() => harness.handlers.get(DIRECT_LINK_LOCAL.REGISTER)!(directDiesDuringDrain.event));
    const regB = Promise.resolve().then(() => harness.handlers.get(DIRECT_LINK_LOCAL.REGISTER)!(directDiesDuringDrain.event));
    await directFinalReached.promise;
    expect(directFinalAttempts).toBe(attemptsBefore + 1);
    directDiesDuringDrain.capture.dispose();
    diesGate.resolve();
    await expect(regA).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(regB).rejects.toThrow(/PERMISSION_DENIED/);
    expect(diesProbe.isReady()).toBe(false);
    expect(directRetry.isDestroyed()).toBe(true);
    diesProbe.clear();

    const directRetireCrash = createFakeCapture('direct');
    const retireCrashProbe = attachReadyProbe(directRetireCrash.capture);
    const finishRetireCrash = registerRtcTraffic(directRetireCrash.capture, {
      ...DIRECT_LINK_LOCAL,
      AGENT_NET_TRAFFIC: AGENT_NET_RTC_LOCAL.TRAFFIC,
    });
    await harness.handlers.get(DIRECT_LINK_LOCAL.REGISTER)!(directRetireCrash.event);
    expect(retireCrashProbe.isReady()).toBe(true);
    retireCrashProbe.clear();
    await harness.handlers.get(DIRECT_LINK_LOCAL.TRAFFIC)!(directRetireCrash.event, 4, 6);
    hostHeld = true;
    const warnsBeforeCrashHold = harness.warns.length;
    directRetireCrash.capture.dispose(finishRetireCrash);
    directRetireCrash.replyFinal({ sent: 6, received: 8, agentNet: { sent: 0, received: 0 } });
    await vi.waitFor(() => { expect(harness.warns.length).toBeGreaterThan(warnsBeforeCrashHold); });
    expect(directRetireCrash.isDestroyed()).toBe(false);
    directRetireCrash.event.sender.emit('render-process-gone');
    directRetireCrash.event.sender.emit('destroyed');
    hostHeld = false;

    const directAfterRetireCrash = createFakeCapture('direct');
    const afterCrashProbe = attachReadyProbe(directAfterRetireCrash.capture);
    const finishAfterRetireCrash = registerRtcTraffic(directAfterRetireCrash.capture, {
      ...DIRECT_LINK_LOCAL,
      AGENT_NET_TRAFFIC: AGENT_NET_RTC_LOCAL.TRAFFIC,
    });
    await harness.handlers.get(DIRECT_LINK_LOCAL.REGISTER)!(directAfterRetireCrash.event);
    expect(afterCrashProbe.isReady()).toBe(true);
    afterCrashProbe.clear();

    directAfterRetireCrash.capture.dispose(finishAfterRetireCrash);
    const directOwnerChanges = createFakeCapture('direct');
    const ownerChangeProbe = attachReadyProbe(directOwnerChanges.capture);
    registerRtcTraffic(directOwnerChanges.capture, {
      ...DIRECT_LINK_LOCAL,
      AGENT_NET_TRAFFIC: AGENT_NET_RTC_LOCAL.TRAFFIC,
    });
    const ownerDrainPromise = harness.handlers.get(DIRECT_LINK_LOCAL.REGISTER)!(directOwnerChanges.event) as Promise<void>;
    harness.generation += 1;
    directAfterRetireCrash.replyFinal({ sent: 0, received: 0, agentNet: { sent: 0, received: 0 } });
    await expect(ownerDrainPromise).rejects.toThrow(/OWNER_CHANGED/);
    expect(ownerChangeProbe.isReady()).toBe(false);
    expect(directAfterRetireCrash.isDestroyed()).toBe(true);
    ownerChangeProbe.clear();

    filesRetry.capture.dispose(finishFilesRetry);
    filesRetry.replyFinal({ sent: 0, received: 0 });
    await flushLinkTraffic();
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
