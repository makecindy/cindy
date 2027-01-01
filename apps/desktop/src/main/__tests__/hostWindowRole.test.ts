import { randomBytes, verify } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron';
import { expect, it, onTestFinished, vi } from 'vitest';
import { hostWallpaperProgressHeaders } from '@cindy/maker-shared/host-event-stream';
import { installCardMailAttachmentPickerWindow } from '../host-window-adapters/cardMailAttachmentWindowCore.js';
import { installQuotaProxy } from '../host-window-adapters/providerQuotaProxyCore.js';
import {
  captureTrafficOpenSigningMessage,
  captureTrafficRetireSigningMessage,
  createHostIpcDocumentPolicy,
  findHostIpcEntry,
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  hostIpcFingerprint,
  type HostIpcEntry,
} from '@cindy/maker-shared/host-ipc-registry';
import { WALLPAPER_DOWNLOAD_PROGRESS_CHANNEL } from '../../shared/appearanceSettings.js';
import { CLOUD_LOGIN_WINDOW, type CloudLoginWindowState } from '../../shared/cloudLoginWindow.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { createHostCloudLoginWindowCoordinator, type HostCloudLoginDocument } from '../host-window-adapters/hostCloudLoginWindowCore.js';
import type { ModelPageConnection } from '../../shared/officialModelPaging.js';
import { DOCUMENT_LIFETIME_CONTROL, DOCUMENT_LIFETIME_MS } from '../maker-ipc/writableDirectoryPickerGrant.js';
import { isMainShellWindowUrl } from '../cindy-brain/scheduleSlot.js';
import { createHostIpcProxy, registerHostIpcProxies, type HostIpcProxyDeps } from '../host-ipc-proxy.js';
import { createRelayAttachLoop, createSelfHostedRelayHostRoute, type RelayHostHandoverReply } from '../device-link/selfHostedRelayHostRouteCore.js';
import type { DesktopRelayHandoverStatus } from '../device-link/selfHostedRelayHandoverCore.js';
import type { ControlCommit } from '../device-link/controlCommitCore.js';
import { deviceLinkSettingsObservation } from '../device-link/settingsObservationClientCore.js';
import { startHostEventBridge } from '../host-delegation.js';
import { createHostWindowRoles, nativeWindowPublicKey } from '../hostWindowRoleCore.js';
import { contributionHandoffMessage } from '../plugin-contributions/contributionHandoffProofCore.js';
import { isTrustedAppRendererWindowForLocation } from '../security/trustedAppRenderer.js';
import { markAppContentWindow } from '../windowFocusClassifier.js';

vi.mock('electron', () => ({ BrowserWindow: {} }));

const image = 'appearance-settings:ensure-wallpaper-image';
const video = 'appearance-settings:ensure-wallpaper-video';
const other = 'plugin-market:list-sources';
const entries = [image, video, other].map((channel): HostIpcEntry => ({
  channel, contractVersion: 1, access: 'write', documentScope: 'connection', nativeOnly: true,
  audience: ['local'], sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'boolean' },
}));
const quota = 'maker:provider:qianfan-quota-connection';
const quotaChannels = [quota, 'maker:provider:account-usage', 'maker:provider:bailian-quota-connection'];
entries.push(...quotaChannels.map(channel => findHostIpcEntry(channel)!));
const loginTarget = { deviceId: 'cloud-device', name: null, ordinal: null };
const loginReplies = new Map<string, unknown>([
  [CLOUD_LOGIN_WINDOW.open, { generation: 1, target: loginTarget, reused: false }],
  [CLOUD_LOGIN_WINDOW.ready, { generation: 1, target: loginTarget }],
  [CLOUD_LOGIN_WINDOW.close, undefined],
]);
entries.push(...[...loginReplies.keys()].map(channel => findHostIpcEntry(channel)!));
entries.push(deviceLinkSettingsObservation);
const card = 'ghosts:card:action';
const relayCalls = [
  ['local-agent:confirmation:answer', { wait: true }],
  ['local-agent:confirmation:answer:v2', { wait: true }],
  ['self-hosted-relay:command', { type: 'state' }],
  ['self-hosted-relay:handover', { action: 'hand-back', handoverId: 'previous' }],
] as const;
entries.push(findHostIpcEntry(card)!, ...relayCalls.map(([channel]) => findHostIpcEntry(channel)!));
const progress = { kind: 'image', wallpaperId: 'cindy-neon', loaded: 33, total: 100 };

async function fixture(negotiate = true, challenge = randomBytes(32).toString('base64url'), extra: Partial<HostIpcProxyDeps> = {},
  observationHandler?: (message: { operation: string; epoch?: string; seq?: number }, call: { documentId: string; index: number }) => Response | Promise<Response | undefined> | undefined,
  manifestEntries: readonly HostIpcEntry[] = entries) {
  const owner = { dataOwnerId: 'account', ownerGeneration: 7 };
  const original = { ...owner };
  const packagedRendererFile = path.resolve('fixture/index.html');
  const app = pathToFileURL(packagedRendererFile).href;
  const windows = new Map<WebContents, BrowserWindow>();
  const secondary = new Set<BrowserWindow>();
  let main: BrowserWindow | null = null;
  const roles = createHostWindowRoles({
    main: () => main, secondary: win => secondary.has(win), shell: isMainShellWindowUrl,
    fromSender: sender => windows.get(sender) ?? null,
    trusted: win => isTrustedAppRendererWindowForLocation(win, { devServerUrl: null, packagedRendererFile }),
  });
  let stream: ModelPageConnection | undefined;
  let ready = Promise.withResolvers<ModelPageConnection>();
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const send = (...frames: object[]) => output.enqueue(new TextEncoder().encode(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('')));
  const control = { type: 'host_stream', runtime: 'host', seq: 0, reason: 'initial' };
  vi.stubGlobal('fetch', async (url: string) => new Response(new ReadableStream<Uint8Array>({ start(controller) {
    output = controller;
    send({ ...control, phase: 'start' }, { ...control, phase: 'ready' });
  } }), { headers: {
    'x-cindy-window-challenge': challenge, 'x-cindy-event-protocol': '2', ...hostWallpaperProgressHeaders(new URL(url).searchParams, negotiate),
  } }));
  const broadcast = vi.fn(), onPluginPush = vi.fn();
  const stop = startHostEventBridge({
    baseUrl: 'http://127.0.0.1', instanceId: 'host', token: 'fixture', owner: () => owner, broadcast, onPluginPush,
    onModelConnection(value) { stream = value; if (value) ready.resolve(value); },
    onWallpaperProgressReady: roles.ready, onError: error => ready.reject(error),
  });
  onTestFinished(() => { stop(); vi.unstubAllGlobals(); });
  const { id: streamId } = await ready.promise;
  async function reconnect() {
    ready = Promise.withResolvers<ModelPageConnection>();
    output.close();
    return (await ready.promise).id;
  }
  let sequence = 0;
  async function deliver(...frames: object[]) {
    const end = Promise.withResolvers<void>();
    broadcast.mockImplementationOnce(() => end.resolve());
    send(...frames, { type: 'sentinel', seq: ++sequence });
    await end.promise;
    expect(broadcast.mock.calls).toEqual([[{ type: 'sentinel', seq: sequence }]]);
    expect(onPluginPush).not.toHaveBeenCalled();
    broadcast.mockClear();
  }
  type Call = { documentId: string; downloadId?: string; args?: unknown[]; operation?: string; windowRole?: unknown;
    born?: number; windowBinding?: { proof: string; windowRole: string; streamId: string; documentId: string } };
  const calls: Call[] = [];
  const pending: ReturnType<typeof Promise.withResolvers<void>>[] = [];
  const started = new EventEmitter();
  const open = vi.spyOn(roles, 'open');
  const beforeWrite = vi.fn<() => void>();
  const opening = vi.fn<() => Promise<void> | void>();
  const proxy = createHostIpcProxy({
    instanceId: 'host', token: 'fixture', baseUrl: 'http://127.0.0.1', modelConnection: () => stream,
    windows: roles, documentPolicy: createHostIpcDocumentPolicy(entries), readOwner: () => ({ ...owner, canEnterApp: true }),
    applyAuthState: vi.fn(),
    ...extra,
    async fetch(url, init) {
      if (String(url).endsWith('ipc-manifest')) return Response.json({ protocol: 1, instanceId: 'host',
        entries: manifestEntries.map(entry => ({ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) })) });
      const documentId = new Headers(init?.headers).get(HOST_IPC_CALLER_DOCUMENT_HEADER)!;
      const call: Call = { ...JSON.parse(String(init?.body)), documentId };
      calls.push(call);
      if (call.operation === 'open') await opening();
      if (call.args) beforeWrite();
      if (decodeURIComponent(String(url)).endsWith('self-hosted-relay:handover')) {
        const request = call.args?.[0] as { action: string; proof?: { handoverId: string } };
        return Response.json({ ok: true, result: request.action === 'take-over'
          ? { status: 'running', handoverId: request.proof?.handoverId } : { status: 'returned' } });
      }
      if (decodeURIComponent(String(url)).endsWith(card)) {
        const phase = (call.args?.[0] as { phase: string }).phase;
        return Response.json({ ok: true, result: phase === 'begin-mail-pick' ? { ticket: 'pick', inline: false } : { ok: true } });
      }
      const login = [...loginReplies].find(([channel]) => decodeURIComponent(String(url)).endsWith(channel));
      if (call.args && login) return Response.json({ ok: true, result: login[1] });
      if (call.args && decodeURIComponent(String(url)).endsWith(deviceLinkSettingsObservation.channel)) {
        const message = call.args[0] as { operation: string; epoch?: string; seq?: number };
        const override = await observationHandler?.(message, { documentId: call.documentId, index: calls.length });
        if (override) return override;
        if (message.operation === 'open') return Response.json({ ok: true, result: { epoch: 'epoch-' + call.documentId + '-' + calls.length, seq: message.seq } });
        if (message.operation === 'close') return Response.json({ ok: true, result: { epoch: message.epoch, closed: true } });
        return Response.json({ ok: true, result: { epoch: message.epoch, seq: message.seq } });
      }
      if (decodeURIComponent(String(url)).endsWith(quota)) {
        const target = call.args?.[1] as { receipt?: string };
        return Response.json({ ok: true, result: target.receipt ? { kind: 'accepted' } :
          { kind: 'native', ticket: 'one', binding: 'current', generation: 0, plan: 'qianfan' } });
      }
      if (call.args && decodeURIComponent(String(url)).includes('ensure-wallpaper')) {
        const gate = Promise.withResolvers<void>();
        pending.push(gate);
        started.emit('request', call);
        await gate.promise;
      }
      return Response.json({ ok: true, result: call.operation === 'open' ? 'ticket' : true });
    },
  });
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  let track: ((sender: WebContents, event?: IpcMainInvokeEvent) => { id: string; signal: AbortSignal }) | undefined;
  registerHostIpcProxies({ entries, proxy, ipcMain: { removeHandler: vi.fn(), handle: (name, fn) => handlers.set(name, fn) },
    trackWebContents(tracked) { track = tracked; },
    admit: { 'trusted-app-renderer': vi.fn(), 'trusted-main-shell-renderer': vi.fn(), 'trusted-main-window-main-frame': vi.fn() } });
  function page(role: 'main' | 'secondary' | 'unknown' = 'main', url = role === 'secondary' ? app + '?secondaryWindow=1' : app) {
    let destroyed = false;
    const frame = { url, parent: null, detached: false, send: vi.fn(), isDestroyed: () => destroyed };
    const sender = Object.assign(new EventEmitter(), { id: windows.size + 1, mainFrame: frame, isDestroyed: () => destroyed });
    const win = { webContents: sender, isDestroyed: () => destroyed } as unknown as BrowserWindow;
    markAppContentWindow(win);
    windows.set(win.webContents, win);
    if (role === 'main') { roles.replaceMain(); main = win; }
    if (role === 'secondary') secondary.add(win);
    const destroy = () => { destroyed = true; sender.emit('destroyed'); };
    onTestFinished(destroy);
    const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
    const invoke = async (value: unknown = {}) => handlers.get(other)!(event, value);
    async function download(channel = image) {
      const request = Promise.withResolvers<Call>();
      started.once('request', request.resolve);
      const result = Promise.resolve(handlers.get(channel)!(event, progress.wallpaperId));
      result.catch(request.reject);
      const call = await request.promise;
      const gate = pending.at(-1)!;
      const packet = { type: 'host_wallpaper_progress', streamId, ownerStamp: original,
        documentId: call.documentId, downloadId: call.downloadId, progress: { ...progress, kind: channel === image ? 'image' : 'video' } };
      return { packet, finish() { gate.resolve(); return result; } };
    }
    const connect = (...args: unknown[]) => handlers.get(quota)!(event, ...args);
    const quotaCall = (channel: string) => handlers.get(channel)!(event, channel.endsWith('usage')
      ? { providerId: 'q' } : { providerId: 'q', action: 'connect' });
    const attach = () => handlers.get(card)!(event, 'draft', 'mail:attach:key');
    return { sender, frame, event, win, attach, invoke, download, destroy, connect, quotaCall };
  }
  return { calls, open, roles, opening, beforeWrite, owner, page, original, streamId, deliver, stop, proxy, challenge, reconnect, track: track! };
}

function handoffAt(f: Awaited<ReturnType<typeof fixture>>, index: number) {
  const result = f.open.mock.results[index];
  const handoff = result?.type === 'return' ? result.value?.contributionHandoff : undefined;
  if (!handoff) throw new Error(`open #${index} gave the ordinary window no contribution handoff`);
  return handoff;
}

it('attests each original main and secondary document once, only at open, without forwarding renderer roles', async () => {
  const f = await fixture();
  for (const role of ['main', 'secondary'] as const) {
    const target = f.page(role);
    await target.invoke({ keep: 1, windowRole: 'main', windowBinding: { windowRole: 'secondary' } });
    await target.invoke();
    const [open, first, second] = f.calls.slice(-3);
    expect(open).toMatchObject({ operation: 'open', windowBinding: {
      windowRole: role, version: 1, documentId: open!.documentId, ownerStamp: f.original,
      streamId: f.streamId, connectionGeneration: 1,
    } });
    const proof = Buffer.from(open!.windowBinding!.proof, 'base64url');
    const message = (windowRole: string) => Buffer.from(JSON.stringify(['cindy-window-open', 1, 2, 'host', f.streamId,
      f.challenge, 1, open!.documentId, open!.born, f.original.dataOwnerId, f.original.ownerGeneration, windowRole]));
    expect(verify(null, message(role), nativeWindowPublicKey, proof)).toBe(true);
    expect(verify(null, message(role === 'main' ? 'secondary' : 'main'), nativeWindowPublicKey, proof)).toBe(false);
    expect(first?.args).toEqual([{ keep: 1 }]);
    for (const call of [first, second]) {
      expect(call?.documentId).toBe(open?.documentId);
      expect(call).not.toHaveProperty('windowRole');
      expect(call).not.toHaveProperty('windowBinding');
    }
  }
});

it.each(['unknown', 'unregistered-secondary', 'tool', 'plugin', 'iframe', 'sibling', 'detached', 'wrong-file', 'fake-secondary'] as const)('does not attest a %s sender', async kind => {
  const f = await fixture();
  const target = f.page(kind === 'unknown' || kind === 'unregistered-secondary' ? 'unknown' : 'main');
  if (kind === 'wrong-file') target.frame.url = pathToFileURL(path.resolve('other/index.html')).href;
  if (kind === 'fake-secondary' || kind === 'unregistered-secondary') target.frame.url += '?secondaryWindow=1';
  if (kind === 'tool') target.frame.url += '?view=tools';
  if (kind === 'plugin') target.frame.url = 'cindy-plugin://demo/index.html';
  if (kind === 'iframe') Object.assign(target.frame, { parent: {} });
  if (kind === 'sibling') Object.assign(target.event, { senderFrame: { ...target.frame } });
  if (kind === 'detached') target.frame.detached = true;
  await target.invoke({ windowRole: 'main' });
  expect(f.calls[0]?.operation).toBe('open');
  expect(f.calls[0]).not.toHaveProperty('windowBinding');
});

it('rejects a different frame trying to reuse an already endorsed sender', async () => {
  const f = await fixture();
  const page = f.page();
  await page.invoke();
  Object.assign(page.event, { senderFrame: { ...page.frame } });
  await expect(page.invoke()).rejects.toThrow();
  expect(f.calls).toHaveLength(2);
});

it.each(['', 'malformed', 'x'.repeat(43)])('never signs without a canonical stream challenge (%s)', async challenge => {
  const f = await fixture(true, challenge);
  await f.page().invoke();
  expect(f.calls[0]).not.toHaveProperty('windowBinding');
});

it('lets only the original document sign a contribution handoff bound to its Host stream and account generation', async () => {
  const f = await fixture();
  const page = f.page();
  await page.invoke();
  const handoff = handoffAt(f, 0);
  const binding = handoff.binding();
  expect(binding).toMatchObject({ instance: 'host', streamId: f.streamId, windowRole: 'main', dataOwnerId: 'account', ownerGeneration: 7 });
  const unsigned = { version: 1 as const, ...binding, accountDigest: 'e'.repeat(64), profile: 'profile', challenge: 'C'.repeat(43), handoffId: 'handoff',
    journalDigest: 'none', sealedAt: 1 };
  const proof = handoff.signContributionHandoff(unsigned);
  expect(verify(null, Buffer.from(contributionHandoffMessage(unsigned)), nativeWindowPublicKey, Buffer.from(proof, 'base64url'))).toBe(true);
  for (const forged of [{ documentId: 'other' }, { streamId: 'other' }, { instance: 'other' }, { ownerGeneration: 8 },
    { windowRole: 'secondary' as const }, { connectionGeneration: binding.connectionGeneration + 1 }]) {
    expect(() => handoff.signContributionHandoff({ ...unsigned, ...forged })).toThrow('Original Host window retired');
  }
  page.destroy();
  expect(() => handoff.signContributionHandoff(unsigned)).toThrow();
});

it('after the capture branch still lets ordinary windows sign handoffs while capture, missing, retired and superseded windows cannot', async () => {
  const f = await fixture();
  const sealed = (binding: ReturnType<ReturnType<typeof handoffAt>['binding']>) => ({
    version: 1 as const, ...binding, accountDigest: 'e'.repeat(64), profile: 'profile', challenge: 'C'.repeat(43),
    handoffId: 'handoff', journalDigest: 'none', sealedAt: 1 });
  const secondary = f.page('secondary');
  await secondary.invoke();
  const secondaryHandoff = handoffAt(f, 0);
  const secondaryReceipt = sealed(secondaryHandoff.binding());
  expect(secondaryReceipt.windowRole).toBe('secondary');
  expect(verify(null, Buffer.from(contributionHandoffMessage(secondaryReceipt)), nativeWindowPublicKey,
    Buffer.from(secondaryHandoff.signContributionHandoff(secondaryReceipt), 'base64url'))).toBe(true);
  expect(() => secondaryHandoff.signContributionHandoff({ ...secondaryReceipt, windowRole: 'main' as const })).toThrow('Original Host window retired');

  const frame = { url: 'cindy-desktop-capture://capture/index.html?mode=direct', parent: null, detached: false, send: vi.fn(), isDestroyed: () => false };
  const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false });
  const captureDoc = { id: '01950000-0000-7000-8000-000000000003', abort: new AbortController() };
  onTestFinished(() => captureDoc.abort.abort());
  f.proxy.captureTrafficWindow?.({ sender, senderFrame: frame } as unknown as IpcMainInvokeEvent, captureDoc, {
    role: 'capture-direct', streams: [{ transport: 'direct-link', reporter: 'capture-direct:test', generation: 1, stream: 'stream-d' }],
    check() {}, isRetiring: () => false,
  });
  await f.proxy.markCaptureTrafficRetiring?.({ id: captureDoc.id, signal: captureDoc.abort.signal }).catch(() => undefined);
  const capture = f.open.mock.results.map(result => result.type === 'return' ? result.value : undefined)
    .find(value => value && 'kind' in value && value.kind === 'capture-traffic');
  expect(capture).toBeDefined();
  expect(capture).not.toHaveProperty('contributionHandoff');

  const [, , stream, owner, born, current] = f.open.mock.calls[0]!;
  expect(f.roles.open('01950000-0000-7000-8000-000000000004', new AbortController().signal, stream, owner, born, current)).toBeUndefined();

  const mainPage = f.page('main');
  await mainPage.invoke();
  const mainIndex = f.open.mock.results.length - 1;
  const mainHandoff = handoffAt(f, mainIndex);
  const mainReceipt = sealed(mainHandoff.binding());
  expect(mainReceipt.windowRole).toBe('main');
  mainHandoff.signContributionHandoff(mainReceipt);
  const replacement = f.page('main');
  await replacement.invoke();
  expect(() => mainHandoff.signContributionHandoff(mainReceipt)).toThrow();
  secondary.destroy();
  expect(() => secondaryHandoff.signContributionHandoff(secondaryReceipt)).toThrow();
});

it('keeps the legacy document body when the stream has not negotiated progress', async () => {
  const f = await fixture(false);
  const page = f.page();
  const download = await page.download();
  expect(f.calls[0]).not.toHaveProperty('windowBinding');
  expect(f.calls[1]).not.toHaveProperty('downloadId');
  await f.deliver({ ...download.packet, downloadId: 'unregistered' });
  expect(page.frame.send).not.toHaveBeenCalled();
  await expect(download.finish()).resolves.toBe(true);
});

it.each([true, false])('recovers on the same document and stream after a failed write, negotiated=%s', async negotiated => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const f = await fixture(negotiated);
  const page = f.page();
  const first = await page.download();
  const opened = f.open.mock.results[0]!;
  const original = opened.type === 'return' ? opened.value : undefined;
  const stopped = original && vi.spyOn(original, 'stop');
  f.beforeWrite.mockImplementationOnce(() => { throw new TypeError('offline', { cause: { code: 'ECONNREFUSED' } }); });
  await expect(page.invoke()).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
  const next = await page.download();
  expect(next.packet.documentId).toBe(first.packet.documentId);
  expect(f.calls.map(call => call.operation)).toEqual(['open', undefined, undefined, undefined]);
  if (negotiated) {
    expect(stopped).toHaveBeenCalledOnce();
    expect(() => original!.check()).toThrow();
    expect(f.open).toHaveBeenCalledTimes(2);
    expect(next.packet.downloadId).toBeTruthy();
    expect(next.packet.downloadId).not.toBe(first.packet.downloadId);
    await f.deliver({ ...first.packet, progress: { ...progress, loaded: 12 } }, next.packet);
    expect(page.frame.send.mock.calls).toEqual([[WALLPAPER_DOWNLOAD_PROGRESS_CHANNEL, progress]]);
  } else {
    expect(f.open).toHaveBeenCalledOnce();
    expect(next.packet.downloadId).toBeUndefined();
  }
  await expect(next.finish()).resolves.toBe(true);
  await expect(first.finish()).resolves.toBe(true);
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS / 3);
  expect(f.calls.at(-1)).toMatchObject({ operation: 'renew', documentId: first.packet.documentId, ticket: 'ticket' });
  page.destroy();
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS);
  expect(f.calls.filter(call => call.operation).map(call => call.operation)).toEqual(['open', 'renew', 'retire']);
});

it('rejects the old caller while a replacement binding waits for the same Host ticket', async () => {
  const f = await fixture();
  const page = f.page();
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  f.opening.mockImplementationOnce(() => { entered.resolve(); return resume.promise; });
  const pending = page.invoke();
  await entered.promise;
  f.proxy.invalidate();
  const next = page.invoke();
  resume.resolve();
  await expect(pending).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  await expect(next).resolves.toBe(true);
  expect(f.calls.map(call => call.operation)).toEqual(['open', undefined]);
  expect(f.open).toHaveBeenCalledTimes(2);
});

it('dispatches concurrent downloads only to the subscribed top frame and stops on completion', async () => {
  const f = await fixture();
  const a = f.page(), b = f.page('secondary');
  const left = await a.download(), right = await b.download(video);
  expect(left.packet.downloadId).toBeTruthy();
  expect(left.packet.downloadId).not.toBe(right.packet.downloadId);
  await f.deliver({ ...left.packet, progress: { ...progress, loaded: -1 } },
    { ...left.packet, documentId: right.packet.documentId }, { ...left.packet, progress: right.packet.progress },
    { ...left.packet, progress: { ...progress, wallpaperId: 'other' } }, left.packet);
  expect(a.frame.send.mock.calls).toEqual([[WALLPAPER_DOWNLOAD_PROGRESS_CHANNEL, progress]]);
  expect(b.frame.send).not.toHaveBeenCalled();
  await left.finish();
  await f.deliver(left.packet, right.packet);
  expect(a.frame.send).toHaveBeenCalledOnce();
  expect(b.frame.send.mock.calls).toEqual([[WALLPAPER_DOWNLOAD_PROGRESS_CHANNEL, right.packet.progress]]);
  await right.finish();
});

it.each(['navigate', 'destroy', 'replace', 'owner', 'frame', 'invalidate', 'close'] as const)('drops late frames after %s', async change => {
  const f = await fixture();
  const a = f.page(), b = f.page('secondary');
  const left = await a.download(), right = await b.download();
  if (change === 'navigate') {
    a.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    a.sender.emit('did-navigate');
    await a.invoke();
    expect(f.calls.at(-1)?.documentId).not.toBe(left.packet.documentId);
  }
  if (change === 'destroy') a.destroy();
  if (change === 'replace') f.page();
  if (change === 'replace' || change === 'destroy' || change === 'navigate') {
    expect(f.calls.filter(call => call.operation === 'retire').map(call => call.documentId)).toEqual([left.packet.documentId]);
  }
  if (change === 'owner') f.owner.ownerGeneration++;
  if (change === 'frame') a.frame.detached = true;
  if (change === 'invalidate') f.proxy.invalidate();
  if (change === 'close') f.stop();
  else await f.deliver(left.packet, right.packet);
  expect(a.frame.send).not.toHaveBeenCalled();
  if (!['close', 'owner', 'invalidate'].includes(change)) expect(b.frame.send).toHaveBeenCalledOnce();
  await Promise.allSettled([left.finish(), right.finish()]);
});

it('delivers per-document market install progress and deferred failure only to the original top frame and drops after retirement', async () => {
  const f = await fixture();
  const a = f.page('main');
  const b = f.page('secondary');
  await a.invoke();
  await b.invoke();
  const docA = f.calls.find(call => call.operation === 'open' && call.windowBinding?.windowRole === 'main')!.documentId;
  const docB = f.calls.find(call => call.operation === 'open' && call.windowBinding?.windowRole === 'secondary')!.documentId;
  const download = { phase: 'downloading' as const, loaded: 50, total: 100, percent: 50, speedBps: 50, etaSeconds: 1 };
  const progressA = { pluginId: 'demo-plugin', download, awaitingConsent: true as const };
  const deferredFailureA = { pluginId: 'demo-plugin', download: { ...download, phase: 'failed' as const }, deferredFailurePluginName: 'Demo Plugin' };
  const frameA = { type: 'host_market_install_progress', streamId: f.streamId, documentId: docA, ownerStamp: f.original, progress: progressA };
  const deferredFrameA = { type: 'host_market_install_progress', streamId: f.streamId, documentId: docA, ownerStamp: f.original, progress: deferredFailureA };
  const wrongOwnerFrame = { ...frameA, ownerStamp: { dataOwnerId: 'other-account', ownerGeneration: f.original.ownerGeneration } };
  const wrongStreamFrame = { ...frameA, streamId: '11111111-1111-4111-8111-111111111111' };

  await f.deliver(wrongOwnerFrame, wrongStreamFrame, frameA, deferredFrameA);
  expect(a.frame.send.mock.calls).toEqual([
    ['plugin-market:install-progress', progressA, f.original],
    ['plugin-market:install-progress', deferredFailureA, f.original],
  ]);
  expect(b.frame.send).not.toHaveBeenCalled();

  a.frame.send.mockClear();
  a.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  a.sender.emit('did-navigate');
  const frameB = { type: 'host_market_install_progress', streamId: f.streamId, documentId: docB, ownerStamp: f.original, progress: progressA };
  await f.deliver(frameA, frameB);
  expect(a.frame.send).not.toHaveBeenCalled();
  expect(b.frame.send.mock.calls).toEqual([['plugin-market:install-progress', progressA, f.original]]);

  b.frame.send.mockClear();
  f.owner.ownerGeneration += 1;
  await f.deliver(frameB);
  expect(b.frame.send).not.toHaveBeenCalled();
});

it('attests dedicated capture traffic windows with domain-separated open and retiring proofs while isolating them from main/secondary windows', async () => {
  const f = await fixture();
  const mainPage = f.page('main');
  const mainDoc = { id: '01950000-0000-7000-8000-000000000001', abort: new AbortController() };
  expect(() => f.proxy.captureTrafficWindow?.(mainPage.event, mainDoc, {
    role: 'capture-direct',
    streams: [{ transport: 'direct-link', reporter: 'spoof', generation: 1, stream: 's1' }],
    check() {},
    isRetiring: () => false,
  })).toThrow(/PERMISSION_DENIED/);

  let retiring = false;
  let destroyed = false;
  const frame = {
    url: 'cindy-desktop-capture://capture/index.html?mode=direct',
    parent: null,
    detached: false,
    send: vi.fn(),
    isDestroyed: () => destroyed,
  };
  const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => destroyed });
  const captureEvent = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  const captureDoc = { id: '01950000-0000-7000-8000-000000000002', abort: new AbortController() };
  const streams = [
    { transport: 'direct-link' as const, reporter: 'capture-direct:test', generation: 1, stream: 'stream-d' },
    { transport: 'agent-net-rtc' as const, reporter: 'capture-direct:test', generation: 1, stream: 'stream-a' },
  ];
  f.proxy.captureTrafficWindow?.(captureEvent, captureDoc, {
    role: 'capture-direct',
    streams,
    check() { if (destroyed) throw new Error('destroyed'); },
    isRetiring: () => retiring,
  });

  expect(() => f.proxy.captureWindow?.(captureEvent, captureDoc)).toThrow(/PERMISSION_DENIED/);

  await expect(f.proxy.markCaptureTrafficRetiring?.({ id: captureDoc.id, signal: captureDoc.abort.signal }))
    .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

  retiring = true;
  await f.proxy.markCaptureTrafficRetiring?.({ id: captureDoc.id, signal: captureDoc.abort.signal });
  const openCall = f.calls.find(call => call.operation === 'open' && call.documentId === captureDoc.id);
  const retireCall = f.calls.find(call => call.operation === 'mark-retiring' && call.documentId === captureDoc.id) as
    | (typeof f.calls[number] & { ticket?: string; captureRetireProof?: { proof: string; kind: string; windowRole: string; connectionGeneration: number } })
    | undefined;
  expect(openCall?.windowBinding).toMatchObject({
    version: 1,
    kind: 'capture-traffic',
    windowRole: 'capture-direct',
    documentId: captureDoc.id,
    streamId: f.streamId,
    connectionGeneration: 1,
  });
  const openMessage = captureTrafficOpenSigningMessage({
    instanceId: 'host',
    streamId: f.streamId,
    challenge: f.challenge,
    connectionGeneration: 1,
    documentId: captureDoc.id,
    born: openCall!.born!,
    owner: f.original,
    windowRole: 'capture-direct',
    streams,
  });
  expect(verify(null, Buffer.from(openMessage), nativeWindowPublicKey, Buffer.from(openCall!.windowBinding!.proof, 'base64url'))).toBe(true);
  const businessMessage = JSON.stringify(['cindy-window-open', 1, 2, 'host', f.streamId, f.challenge, 1,
    captureDoc.id, openCall!.born, f.original.dataOwnerId, f.original.ownerGeneration, 'main']);
  expect(verify(null, Buffer.from(businessMessage), nativeWindowPublicKey, Buffer.from(openCall!.windowBinding!.proof, 'base64url'))).toBe(false);

  expect(retireCall?.captureRetireProof).toMatchObject({
    kind: 'capture-traffic-retire',
    windowRole: 'capture-direct',
    connectionGeneration: 1,
  });
  const retireMessage = captureTrafficRetireSigningMessage({
    instanceId: 'host',
    streamId: f.streamId,
    challenge: f.challenge,
    connectionGeneration: 1,
    documentId: captureDoc.id,
    ticket: retireCall!.ticket!,
    owner: f.original,
    windowRole: 'capture-direct',
  });
  expect(verify(null, Buffer.from(retireMessage), nativeWindowPublicKey, Buffer.from(retireCall!.captureRetireProof!.proof, 'base64url'))).toBe(true);
  destroyed = true;
});

it('injects the quota target from the attested original window, never the renderer', async () => {
  const f = await fixture();
  const a = f.page(), b = f.page('secondary');
  const cleared = vi.fn(async () => true), changed = vi.fn();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const input = { providerId: 'q', action: 'connect' };
  installQuotaProxy({
    open: () => ({
      async connect() {
        started.resolve();
        await release.promise;
        return { status: 'unavailable', error: 'no-credentials' };
      },
      async read() { throw new Error('Unexpected read'); },
      clear: cleared,
    }),
    changed,
  });
  await expect(a.connect(input, { sender: b.sender.id })).rejects.toThrow();
  const pending = Promise.resolve(a.connect(input));
  await Promise.race([started.promise, pending]);
  expect(f.calls[0]?.windowBinding?.windowRole).toBe('main');
  expect(f.calls[1]?.args).toEqual([input, { sender: a.sender.id }]);
  a.destroy();
  release.resolve();
  await expect(pending).rejects.toThrow();
  expect(cleared).toHaveBeenCalledTimes(1);
  expect(changed).not.toHaveBeenCalled();
  await expect(b.connect(input)).resolves.toMatchObject({ error: 'no-credentials' });
  expect(f.calls.at(-1)?.args).toEqual([input, { sender: b.sender.id, receipt: 'one' }]);
  expect(changed).toHaveBeenCalledTimes(1);
});

it.each(quotaChannels)('refuses absent, expired and revoked authority before dispatch for %s', async channel => {
  const f = await fixture();
  const entry = findHostIpcEntry(channel)!;
  const open = vi.fn(() => { throw new Error('Unexpected native operation'); });
  const changed = vi.fn();
  installQuotaProxy({ open, changed });
  const denied = { code: 'PERMISSION_DENIED' };
  await expect(f.proxy.invoke(entry, [])).rejects.toMatchObject(denied);
  await expect(f.page('unknown').quotaCall(channel)).rejects.toMatchObject(denied);
  expect(f.calls).toEqual([]);
  const a = f.page();
  await a.invoke();
  const count = f.calls.length;
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + DOCUMENT_LIFETIME_MS + 1);
  try {
    await expect(a.quotaCall(channel)).rejects.toMatchObject(denied);
  } finally { now.mockRestore(); }
  expect(f.calls).toHaveLength(count);
  f.owner.ownerGeneration++;
  await expect(a.quotaCall(channel)).rejects.toMatchObject(denied);
  expect(f.calls).toHaveLength(count);
  expect(open).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();
});

it('a cloud login step after the event stream reconnects rebuilds the opener lease under the opener window, which keeps its binding once the login ends', async () => {
  const f = await fixture();
  const opener = f.page('main');
  await opener.invoke();
  expect(f.calls[0]).toMatchObject({ operation: 'open', windowBinding: { windowRole: 'main', streamId: f.streamId } });
  const openerDoc: HostCloudLoginDocument = { id: f.calls[0]!.documentId, signal: f.open.mock.calls[0]![1] };
  const loginSender = {};
  let state: CloudLoginWindowState = { generation: 0, target: null };
  const scopeChanged = (): never => { throw createIpcError('CLOUD_SETTINGS_SCOPE_CHANGED', 'CLOUD_SETTINGS_SCOPE_CHANGED'); };
  const call = (key: string, body: unknown, caller: HostCloudLoginDocument) => f.proxy.invoke(findHostIpcEntry(key)!, [body], caller);
  const coordinator = createHostCloudLoginWindowCoordinator<object>({
    manager: {
      present(_sender, target, generation) { state = { generation, target }; return loginSender; },
      focus() {}, reset() { state = { generation: state.generation, target: null }; }, state: () => state,
      assertSender(sender) { if (sender !== loginSender) scopeChanged(); },
      assertCurrent(sender, generation) {
        if (sender !== loginSender || state.generation !== generation || !state.target) return scopeChanged();
        return state.target;
      },
      isSuperseded: () => false, complete() {}, controller: { markRendererReady() {} },
    },
    isOpenSender: sender => sender === opener.sender,
    readOwner: () => ({ ...f.owner, realm: null }),
    boundaryPending: () => false,
    expectedAuthOrigin: () => null,
    openExternal: async () => {},
    invokeOpen: (input, doc) => call(CLOUD_LOGIN_WINDOW.open, input, doc) as never,
    invokeReady: (input, doc) => call(CLOUD_LOGIN_WINDOW.ready, input, doc) as never,
    invokeStart: (input, doc) => call(CLOUD_LOGIN_WINDOW.start, input, doc) as never,
    invokeDispatch: (input, doc) => call(CLOUD_LOGIN_WINDOW.dispatch, input, doc) as never,
    invokePoll: (input, doc) => call(CLOUD_LOGIN_WINDOW.poll, input, doc) as never,
    invokeEnd: (input, doc) => call(CLOUD_LOGIN_WINDOW.end, input, doc) as never,
    invokeClose: (input, doc) => call(CLOUD_LOGIN_WINDOW.close, input, doc) as never,
  });
  await coordinator.open(opener.sender, loginTarget.deviceId, openerDoc);
  const streamId = await f.reconnect();
  expect(streamId).not.toBe(f.streamId);
  const login = new AbortController();
  const loginDoc = { id: 'login-document', signal: login.signal };
  await expect(coordinator.ready(loginSender, loginDoc)).resolves.toEqual({ generation: 1, target: loginTarget });
  const reopened = f.calls.filter(item => item.operation === 'open');
  expect(reopened).toHaveLength(2);
  expect(reopened[1]).toMatchObject({ documentId: openerDoc.id, windowBinding: { windowRole: 'main', streamId, documentId: openerDoc.id } });
  login.abort();
  const download = await opener.download();
  expect(download.packet.downloadId).toEqual(expect.any(String));
  await expect(download.finish()).resolves.toBe(true);
  expect(f.calls.filter(item => item.operation === 'open')).toHaveLength(2);
  expect(f.calls.filter(item => item.documentId !== openerDoc.id)).toEqual([]);
});

it.each(relayCalls)('keeps the main mail picker bound when %s runs before renderer IPC', async (channel, request) => {
  const f = await fixture();
  const page = f.page();
  const document = f.track(page.win.webContents);
  const entry = findHostIpcEntry(channel)!;
  const early = await f.proxy.invoke(entry, [request], document).catch(error => error);
  const dialog = vi.fn(async () => ({ canceled: true, filePaths: [] }));
  installCardMailAttachmentPickerWindow({ window: () => page.win, owner: () => f.owner.dataOwnerId, dialog: { showOpenDialog: dialog } });
  onTestFinished(() => installCardMailAttachmentPickerWindow(undefined));
  await expect(page.attach()).resolves.toEqual({ ok: true });
  expect(f.calls.filter(call => call.operation === 'open' && call.documentId === document.id)).toEqual([expect.objectContaining({
    documentId: document.id, windowBinding: expect.objectContaining({ windowRole: 'main' }),
  })]);
  const relay = channel.startsWith('self-hosted-relay:');
  if (relay) {
    expect(early).toEqual(channel === 'self-hosted-relay:command' ? true : { status: 'returned' });
    expect(f.calls[0].documentId).not.toBe(document.id);
    expect(f.calls[1]).toMatchObject({ documentId: f.calls[0].documentId, args: [request] });
  } else {
    expect(early).toMatchObject({ code: 'PERMISSION_DENIED' });
  }
  expect(dialog).toHaveBeenCalledWith(page.win, { properties: ['openFile'] });
  expect(f.calls.slice(relay ? 3 : 1).map(call => call.args?.[0])).toMatchObject([
    { phase: 'begin-mail-pick' }, { phase: 'cancel-mail-pick' },
  ]);
  await f.proxy.invoke(entry, [request], document);
  expect(f.calls.at(-1)).toMatchObject({ documentId: f.calls[0].documentId, args: [request] });
  expect(f.calls.filter(call => call.operation === 'open')).toHaveLength(relay ? 2 : 1);
  page.destroy();
  expect(f.calls.filter(call => call.operation === 'retire')).toHaveLength(relay ? 2 : 1);
});

it('hands the relay to Host before renderer IPC and returns it on the same document after mail selection', async () => {
  const f = await fixture();
  const page = f.page();
  const document = f.track(page.win.webContents);
  const handoverId = 'handover';
  let record: DesktopRelayHandoverStatus = { status: 'none' };
  const state = Promise.withResolvers<unknown>();
  const route = createSelfHostedRelayHostRoute({
    owner: () => f.owner.dataOwnerId, scope: () => 'scope', handoverPort: () => 12345,
    idle: () => true, supported: async () => true, currentDocument: () => document,
    handoverStatus: () => record, lockFree: () => true, reclaim: async () => 'resumed',
    changed: vi.fn(), later(run) { queueMicrotask(run); return vi.fn(); },
    async handOver(owner) {
      record = { status: 'record', handoverId, phase: 'released' };
      return { status: 'released', handoverId, owner, lockFile: 'lock', releasedAt: 1 };
    },
    async hostHandover(request, doc) {
      const reply = await f.proxy.invoke(findHostIpcEntry('self-hosted-relay:handover')!, [request], doc) as RelayHostHandoverReply;
      record = { status: 'record', handoverId, phase: reply.status === 'running' ? 'host-running' : 'returned' };
      return reply;
    },
    hostCommand(raw, doc) {
      const result = f.proxy.invoke(findHostIpcEntry('self-hosted-relay:command')!, [raw], doc);
      state.resolve(result);
      return result;
    },
  });
  const attached = vi.fn(route.attach);
  const loop = createRelayAttachLoop({ attach: attached, document: () => document, schedule: vi.fn(), warn: vi.fn() });
  loop.kick();
  await expect(attached.mock.results[0].value).resolves.toBe('held');
  await state.promise;
  loop.stop();
  const dialog = vi.fn(async () => ({ canceled: true, filePaths: [] }));
  installCardMailAttachmentPickerWindow({ window: () => page.win, owner: () => f.owner.dataOwnerId, dialog: { showOpenDialog: dialog } });
  onTestFinished(() => installCardMailAttachmentPickerWindow(undefined));
  await expect(page.attach()).resolves.toEqual({ ok: true });
  expect(dialog).toHaveBeenCalledWith(page.win, { properties: ['openFile'] });
  expect(f.calls.find(call => call.documentId === document.id)).toMatchObject({ operation: 'open', windowBinding: { windowRole: 'main' } });
  expect(route.view()?.running).toBe(true);
  await route.quit();
  const relayId = f.calls[0].documentId;
  expect(relayId).not.toBe(document.id);
  expect(f.calls.filter(call => call.documentId === relayId).map(call => call.args?.[0])).toMatchObject([
    undefined, { action: 'take-over' }, { type: 'state' }, { action: 'hand-back' },
  ]);
  const streamId = await f.reconnect();
  await f.proxy.invoke(findHostIpcEntry('self-hosted-relay:command')!, [{ type: 'state' }], document);
  expect(f.calls.at(-2)).toMatchObject({ operation: 'open', documentId: document.id, windowBinding: { streamId, windowRole: 'main' } });
  expect(f.calls.at(-1)).toMatchObject({ documentId: document.id, args: [{ type: 'state' }] });
});

it('refuses to open a regional push document before its window is attested, then reuses the attested lease', async () => {
  const f = await fixture();
  const page = f.page('main');
  const document = f.track(page.sender as unknown as WebContents);
  let watched = 0;
  const target = {
    contents: page.sender,
    frame: page.frame,
    pageGeneration: () => 1,
    watchGone(onGone: () => void) { watched += 1; void onGone; return () => { watched -= 1; }; },
  };
  await expect(f.proxy.openRegional!(document, target as never)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(f.calls).toEqual([]);
  await page.invoke();
  expect(f.calls[0]).toMatchObject({ operation: 'open', documentId: document.id, windowBinding: { windowRole: 'main' } });
  await expect(f.proxy.openRegional!(document, target as never)).resolves.toBeDefined();
  expect(f.calls.filter(call => call.operation === 'open')).toHaveLength(1);
  expect(watched).toBe(1);
});

it('refuses to reuse an unattested document lease for regional push', async () => {
  const f = await fixture();
  const page = f.page('main');
  const document = f.track(page.sender as unknown as WebContents);
  await expect(f.proxy.openLocalModeWindow!(document)).resolves.toMatchObject({ instance: 'host' });
  expect(f.calls[0]).toMatchObject({ operation: 'open', documentId: document.id });
  expect(f.calls[0]).not.toHaveProperty('windowBinding');
  const target = {
    contents: page.sender, frame: page.frame, pageGeneration: () => 1,
    watchGone: () => () => undefined,
  };
  await expect(f.proxy.openRegional!(document, target as never)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(f.calls).toHaveLength(1);
});

it('a stream reconnect ends the previous settings observation without sending its commits or close through the new stream', async () => {
  const listeners = new Set<(commit: ControlCommit | null) => void>();
  let latest: ControlCommit = { observer: 'observer', seq: 1, version: 'v1', counts: {} };
  const commits = {
    latest: () => latest,
    attest: async () => ({ ...latest, digest: 'a'.repeat(64) }),
    subscribe(listener: (commit: ControlCommit | null) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  const f = await fixture(true, undefined, { settingsObservation: { commits: () => commits } });
  const target = f.page('main');
  await target.invoke();
  const documentId = f.calls[0]!.documentId;
  const observed = () => f.calls.filter(item => (item.args?.[0] as { operation?: string } | undefined)?.operation)
    .map(item => item.args![0] as { operation: string; epoch?: string; seq?: number; pid?: number });
  await vi.waitFor(() => expect(observed().map(item => item.operation)).toEqual(['open', 'attest']));
  expect(observed()[0]!.pid).toBe(process.pid);
  const first = (await f.proxy.nativeSettingsObservation!(documentId))!.epoch;
  expect(listeners.size).toBe(1);

  const streamId = await f.reconnect();
  expect(streamId).not.toBe(f.streamId);
  await vi.waitFor(() => expect(listeners.size).toBe(0));
  await target.invoke();
  await vi.waitFor(() => expect(observed().map(item => item.operation)).toEqual(['open', 'attest', 'open', 'attest']));
  const second = (await f.proxy.nativeSettingsObservation!(documentId))!.epoch;
  expect(second).not.toBe(first);
  expect(listeners.size).toBe(1);

  latest = { observer: 'observer', seq: 2, version: 'v2', counts: {} };
  for (const listener of [...listeners]) listener(latest);
  await vi.waitFor(() => expect(observed().map(item => item.operation)).toEqual(['open', 'attest', 'open', 'attest', 'commit']));
  expect(observed().slice(2).every(item => item.operation === 'open' || item.epoch === second)).toBe(true);
  expect(observed().filter(item => item.epoch === first).map(item => item.operation)).toEqual(['attest']);
});

it('retries settings observation on an existing main lease after initial unavailability or transient attest failure with backoff and no close self-recursion', async () => {
  let nowMs = Date.now();
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
  onTestFinished(() => nowSpy.mockRestore());

  const listeners = new Set<(commit: ControlCommit | null) => void>();
  let commitsReady = false;
  let attestReady = false;
  const latest: ControlCommit = { observer: 'observer-1', seq: 1, version: 'v1', counts: {} };
  const commits = {
    latest: () => latest,
    attest: async () => (attestReady ? { ...latest, digest: 'a'.repeat(64) } : undefined),
    subscribe(listener: (commit: ControlCommit | null) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  const f = await fixture(true, undefined, { settingsObservation: { commits: () => (commitsReady ? commits : null) } });
  const target = f.page('main');
  const observed = () => f.calls.filter(item => (item.args?.[0] as { operation?: string } | undefined)?.operation)
    .map(item => item.args![0] as { operation: string; epoch?: string; seq?: number });

  await target.invoke();
  const documentId = f.calls[0]!.documentId;
  await vi.waitFor(() => expect(f.proxy.nativeSettingsObservation!(documentId)).resolves.toBeUndefined());
  expect(observed()).toEqual([]);

  commitsReady = true;
  await target.invoke();
  expect(observed()).toEqual([]);

  nowMs += 1_001;
  await target.invoke();
  await vi.waitFor(() => expect(observed().map(item => item.operation)).toEqual(['open', 'close']));
  expect(await f.proxy.nativeSettingsObservation!(documentId)).toBeUndefined();
  expect(listeners.size).toBe(0);

  await target.invoke();
  expect(observed().map(item => item.operation)).toEqual(['open', 'close']);

  attestReady = true;
  nowMs += 2_001;
  await target.invoke();
  await vi.waitFor(() => expect(observed().map(item => item.operation)).toEqual(['open', 'close', 'open', 'attest']));
  const active = await f.proxy.nativeSettingsObservation!(documentId);
  expect(active?.epoch).toEqual(expect.any(String));
  expect(f.calls.filter(item => item.operation === 'open')).toHaveLength(1);
});

it('invalidates cached observation on commit failure or writer retirement, drains in-flight close before reopening, and stops probing unsupported hosts', async () => {
  const listeners = new Set<(commit: ControlCommit | null) => void>();
  let observerSeq = 1;
  let observerId = 'observer-1';
  let latest: ControlCommit | undefined = { observer: observerId, seq: 1, version: 'v1', counts: {} };
  const makeCommits = () => ({
    latest: () => latest,
    attest: async () => (latest ? { ...latest, digest: 'b'.repeat(64) } : undefined),
    subscribe(listener: (commit: ControlCommit | null) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  });
  let failCommit = true;
  const closeGate = Promise.withResolvers<void>();
  let holdNextClose = false;
  const events: string[] = [];
  const f = await fixture(true, undefined, { settingsObservation: { commits: () => makeCommits() } }, async message => {
    events.push(message.operation + ':' + (message.epoch ?? 'new'));
    if (message.operation === 'commit' && failCommit) {
      failCommit = false;
      return Response.json({ ok: false, error: { code: 'PRECONDITION_FAILED', message: 'stale' } }, { status: 409 });
    }
    if (message.operation === 'close' && holdNextClose) {
      holdNextClose = false;
      await closeGate.promise;
      events.push('close-done:' + message.epoch);
      return Response.json({ ok: true, result: { epoch: message.epoch, closed: true } });
    }
    return undefined;
  });
  const target = f.page('main');
  await target.invoke();
  const documentId = f.calls[0]!.documentId;
  await vi.waitFor(async () => expect((await f.proxy.nativeSettingsObservation!(documentId))?.epoch).toEqual(expect.any(String)));
  const firstEpoch = (await f.proxy.nativeSettingsObservation!(documentId))!.epoch;

  holdNextClose = true;
  latest = { observer: observerId, seq: 2, version: 'v2', counts: {} };
  for (const listener of [...listeners]) listener(latest);
  await vi.waitFor(() => expect(listeners.size).toBe(0));
  expect(await f.proxy.nativeSettingsObservation!(documentId)).toBeUndefined();

  await target.invoke();
  await Promise.resolve();
  expect(events.filter(item => item.startsWith('open:'))).toHaveLength(1);
  closeGate.resolve();
  await vi.waitFor(async () => expect((await f.proxy.nativeSettingsObservation!(documentId))?.epoch).toEqual(expect.any(String)));
  const secondEpoch = (await f.proxy.nativeSettingsObservation!(documentId))!.epoch;
  expect(secondEpoch).not.toBe(firstEpoch);
  expect(events.indexOf('close-done:' + firstEpoch)).toBeLessThan(events.lastIndexOf('open:new'));

  observerSeq += 1;
  observerId = 'observer-' + observerSeq;
  latest = undefined;
  for (const listener of [...listeners]) listener(null);
  await vi.waitFor(() => expect(listeners.size).toBe(0));
  expect(await f.proxy.nativeSettingsObservation!(documentId)).toBeUndefined();

  latest = { observer: observerId, seq: 0, version: 'v3', counts: {} };
  await target.invoke();
  await vi.waitFor(async () => {
    const epoch = (await f.proxy.nativeSettingsObservation!(documentId))?.epoch;
    expect(epoch && epoch !== secondEpoch).toBe(true);
  });

  const unsupportedEntries = entries.filter(item => item.channel !== deviceLinkSettingsObservation.channel);
  let commitsCalled = 0;
  const u = await fixture(true, undefined, {
    settingsObservation: { commits: () => { commitsCalled += 1; return makeCommits(); } },
  }, undefined, unsupportedEntries);
  const uPage = u.page('main');
  await uPage.invoke();
  await uPage.invoke();
  await uPage.invoke();
  expect(commitsCalled).toBe(0);
  expect(u.calls.filter(item => (item.args?.[0] as { operation?: string } | undefined)?.operation)).toEqual([]);
});

function createConnectedLeaseProxyHarness(initialNow = 1_700_000_000_000) {
  vi.useFakeTimers({ now: initialNow });
  onTestFinished(() => { vi.useRealTimers(); });
  const owner = { dataOwnerId: 'account', ownerGeneration: 1 };
  const boundEntry: HostIpcEntry = {
    channel: 'maker:input:update-text',
    contractVersion: 1,
    access: 'write',
    documentScope: 'connection',
    nativeOnly: true,
    audience: ['local'],
    sender: 'trusted-app-renderer',
    params: [],
    result: { type: 'boolean' },
  };
  let streamSeq = 0;
  let ticketSeq = 0;
  let reconnects = 0;
  let forceRenew403 = false;
  const active = new Map<string, { streamId: string; ticket: string; expiresAt: number }>();
  const explicitlyRetired = new Set<string>();
  const expiredOnStream = new Map<string, string>();
  let stream!: ModelPageConnection & { abort: AbortController };
  const connect = () => {
    const previous = stream;
    if (previous) {
      for (const [docId, entry] of active) {
        if (entry.streamId === previous.id) {
          active.delete(docId);
          expiredOnStream.set(docId, previous.id);
        }
      }
      previous.abort.abort();
    }
    const abort = new AbortController();
    const generation = ++streamSeq;
    stream = {
      id: `stream-${generation}`,
      instance: 'host',
      owner: { ...owner },
      abort,
      signal: abort.signal,
    };
  };
  connect();
  const proxy = createHostIpcProxy({
    instanceId: 'host',
    token: 'fixture',
    baseUrl: 'http://127.0.0.1',
    modelConnection: () => stream,
    reconnectModelStream: () => {
      reconnects += 1;
      connect();
    },
    documentPolicy: createHostIpcDocumentPolicy([boundEntry]),
    readOwner: () => ({ ...owner, canEnterApp: true }),
    applyAuthState() {},
    async fetch(url, init) {
      const pathname = decodeURIComponent(new URL(String(url)).pathname);
      if (pathname.endsWith('ipc-manifest')) {
        return Response.json({
          protocol: 1,
          instanceId: 'host',
          entries: [{ channel: boundEntry.channel, fingerprint: hostIpcFingerprint(boundEntry) }],
        });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const documentId = new Headers(init?.headers).get(HOST_IPC_CALLER_DOCUMENT_HEADER)!;
      const deny = (message = 'Denied') =>
        Response.json({ ok: false, error: { code: 'PERMISSION_DENIED', message } }, { status: 403 });
      const live = active.get(documentId);
      if (live && live.expiresAt <= Date.now()) {
        active.delete(documentId);
        expiredOnStream.set(documentId, live.streamId);
      }
      const current = active.get(documentId);
      if (pathname.endsWith(DOCUMENT_LIFETIME_CONTROL)) {
        if (body.operation === 'retire' || body.operation === 'release') {
          if (!current || current.streamId !== stream.id || current.ticket !== body.ticket) return deny();
          active.delete(documentId);
          expiredOnStream.delete(documentId);
          explicitlyRetired.add(documentId);
          return Response.json({ ok: true, result: true });
        }
        if (body.operation === 'renew') {
          if (forceRenew403 || !current || current.streamId !== stream.id || current.ticket !== body.ticket) return deny('Expired');
          current.expiresAt = Math.max(current.expiresAt, Number(body.sent) + DOCUMENT_LIFETIME_MS);
          return Response.json({ ok: true, result: true });
        }
        if (body.operation === 'open') {
          if (explicitlyRetired.has(documentId) || current || expiredOnStream.get(documentId) === stream.id) return deny();
          expiredOnStream.delete(documentId);
          const ticket = `ticket-${++ticketSeq}`;
          active.set(documentId, { streamId: stream.id, ticket, expiresAt: Number(body.born) + DOCUMENT_LIFETIME_MS });
          return Response.json({ ok: true, result: ticket });
        }
        return deny();
      }
      if (!current || current.streamId !== stream.id || current.ticket !== body.documentTicket) return deny();
      return Response.json({ ok: true, result: true });
    },
  });
  const newUuidV7 = () => {
    const time = Date.now().toString(16).padStart(12, '0');
    return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-${String(streamSeq).padStart(12, '0')}`;
  };
  return {
    owner,
    boundEntry,
    proxy,
    connect,
    newUuidV7,
    reconnectCount: () => reconnects,
    streamId: () => stream.id,
    setForceRenew403(next: boolean) { forceRenew403 = next; },
  };
}

it('reconnects and recovers a connected window lease after clock jump past DOCUMENT_LIFETIME_MS, while explicit retire stays blocked', async () => {
  const h = createConnectedLeaseProxyHarness();
  const doc = { id: h.newUuidV7(), signal: new AbortController().signal };
  await expect(h.proxy.invoke(h.boundEntry, [], doc)).resolves.toBe(true);
  const beforeStream = h.streamId();

  vi.setSystemTime(Date.now() + 10 * 60_000);
  await expect(h.proxy.invoke(h.boundEntry, [], doc)).rejects.toMatchObject({ code: 'CONNECTION_CANCELLED' });
  expect(h.reconnectCount()).toBe(1);
  expect(h.streamId()).not.toBe(beforeStream);

  await expect(h.proxy.invoke(h.boundEntry, [], doc)).resolves.toBe(true);

  h.proxy.retireDocument!(doc.id);
  await Promise.resolve();
  h.connect();
  await expect(h.proxy.invoke(h.boundEntry, [], doc)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
});

it('proactively reconnects when renewal wakes up after sleep expiry or receives a 403 rejection', async () => {
  const sleepHarness = createConnectedLeaseProxyHarness();
  const sleepDoc = { id: sleepHarness.newUuidV7(), signal: new AbortController().signal };
  await expect(sleepHarness.proxy.invoke(sleepHarness.boundEntry, [], sleepDoc)).resolves.toBe(true);
  const firstStream = sleepHarness.streamId();

  vi.setSystemTime(Date.now() + 10 * 60_000);
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS / 3);
  expect(sleepHarness.reconnectCount()).toBe(1);
  expect(sleepHarness.streamId()).not.toBe(firstStream);
  await expect(sleepHarness.proxy.invoke(sleepHarness.boundEntry, [], sleepDoc)).resolves.toBe(true);

  const rejectHarness = createConnectedLeaseProxyHarness(1_700_100_000_000);
  const rejectDoc = { id: rejectHarness.newUuidV7(), signal: new AbortController().signal };
  await expect(rejectHarness.proxy.invoke(rejectHarness.boundEntry, [], rejectDoc)).resolves.toBe(true);
  const initialStream = rejectHarness.streamId();

  rejectHarness.setForceRenew403(true);
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS / 3);
  expect(rejectHarness.reconnectCount()).toBe(1);
  expect(rejectHarness.streamId()).not.toBe(initialStream);
  rejectHarness.setForceRenew403(false);
  await expect(rejectHarness.proxy.invoke(rejectHarness.boundEntry, [], rejectDoc)).resolves.toBe(true);
});
