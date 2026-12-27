import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { createHostIpcDocumentPolicy, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { createProviderShareLegacyControl } from '../../../desktop/src/main/device-link/providerShareLegacyControlCore.js';
import { claimProxiedChannels } from '../../../desktop/src/main/host-delegation.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createHostWindowRoles } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { createProviderShareCutover } from '../../../desktop/src/main/host-window-adapters/providerShareCutoverCore.js';
import { createProviderShareHostProxy } from '../../../desktop/src/main/host-window-adapters/providerShareHostProxyCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { MODEL_CONNECTION_HEADER, type ModelPageConnection } from '../../../desktop/src/shared/officialModelPaging.js';
import { PROVIDER_SHARE_IPC } from '../../../desktop/src/shared/providerShare.js';
import type { ShareHost } from './provider-share-window.js';

const SHELL = 'file:///index.html';
export type ShareDesktopRole = 'main' | 'secondary' | 'sidebar' | 'foreign';
type DesktopInvokeEvent = Parameters<NonNullable<Parameters<typeof registerHostIpcProxies>[0]['invoke']>>[0];
type Handler = (event: DesktopInvokeEvent, ...args: unknown[]) => unknown;

function shareWindow(role: ShareDesktopRole, id: number) {
  const received: Array<[channel: string, payload: unknown]> = [];
  const url = role === 'secondary' ? SHELL + '?secondaryWindow=1' : role === 'main' ? SHELL : 'https://foreign.example/';
  const frame = { parent: null, detached: false, isDestroyed: () => false, send() {}, url };
  const webContents = Object.assign(new EventEmitter(), {
    id, mainFrame: frame, isDestroyed: () => false, send(channel: string, payload: unknown) { received.push([channel, payload]); },
  });
  return {
    role, received, webContents, isDestroyed: () => false,
    event: { sender: webContents, senderFrame: frame } as unknown as DesktopInvokeEvent,
    count: (channel: string) => received.filter(([name]) => name === channel).length,
    navigate() { webContents.emit('did-navigate', {}, SHELL); },
  };
}
export type ShareDesktopWindow = ReturnType<typeof shareWindow>;

export async function openShareDesktop(t: Pick<TestContext, 'after'>, host: ShareHost, options: {
  entries: readonly HostIpcEntry[];
  legacy?: ReturnType<typeof createProviderShareLegacyControl>;
  pickFile?(): Promise<string | null>;
}) {
  const windows = (['main', 'secondary', 'sidebar', 'foreign'] as const).map((role, index) => shareWindow(role, index + 1));
  const [main, secondary, sidebar, foreign] = windows as [ShareDesktopWindow, ShareDesktopWindow, ShareDesktopWindow, ShareDesktopWindow];
  const byEvent = (event: DesktopInvokeEvent) => windows.find(win => win.webContents === (event.sender as unknown)) ?? null;
  const trusted = (win: unknown) => win === main || win === secondary;
  const admit = (event: unknown) => {
    if (!trusted(byEvent(event as DesktopInvokeEvent))) throwIpcError('PERMISSION_DENIED', 'Untrusted window');
  };
  const roles = createHostWindowRoles({
    main: () => main, fromSender: (sender: unknown) => windows.find(win => win.webContents === sender) ?? null,
    secondary: (win: unknown) => win === secondary, trusted, shell: (address: string) => address === SHELL,
  } as never);
  const legacy = options.legacy ?? createProviderShareLegacyControl();
  const legacyCalls: string[] = [], notices: string[] = [], issued: string[] = [], unclaimed: string[] = [];
  const readOwner = () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp();
  const cutover = createProviderShareCutover<ShareDesktopWindow, ReturnType<typeof createProviderShareHostProxy<DesktopInvokeEvent, ShareDesktopWindow>>>({
    hostClientMode: true, entries: options.entries, legacy, currentOwner: readOwner,
    windows: {
      windows: () => windows, role: win => trusted(win) ? 'app' : win === sidebar ? 'sidebar' : null, focusMain: () => main,
      notify: (title, body) => { notices.push(title + ' ' + body); },
      translate: (key, params) => [key, ...Object.values(params)].join(' '),
      notesChanged: () => false, rememberIssued: text => { issued.push(text); }, now: Date.now,
    },
    proxy: ports => createProviderShareHostProxy<DesktopInvokeEvent, ShareDesktopWindow>({
      ...ports, assertTrusted: admit, window: byEvent, pickFile: options.pickFile ?? (async () => null), now: Date.now,
    }),
  });

  let connection: ModelPageConnection | undefined;
  const handlers = new Map<string, Handler>();
  const ipcMain = {
    handle(channel: string, handler: Handler) { handlers.set(channel, handler); }, removeHandler(channel: string) { handlers.delete(channel); }, on() {},
  };
  const owner = () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: getActiveDataOwnerPushStamp().dataOwnerId !== null });
  const proxy = createHostIpcProxy({
    baseUrl: host.baseUrl, token: host.token, instanceId: host.instanceId, windows: roles, documentPolicy: createHostIpcDocumentPolicy(options.entries),
    modelConnection: () => connection, readOwner: owner, isOwnerBoundaryPending: isAppSessionBoundaryPending, applyAuthState() {},
  });
  const routed = registerHostIpcProxies({
    ipcMain: ipcMain as never, entries: options.entries, proxy,
    admit: { 'trusted-app-renderer': admit, 'trusted-main-shell-renderer': admit, 'trusted-main-window-main-frame': admit },
    invoke: (event, entry, args, document) => cutover.handles(entry.channel)
      ? cutover.proxy.invoke(event, entry.channel, args, document, wire => proxy.invoke(entry, wire, document))
      : proxy.invoke(entry, args, document),
  });
  claimProxiedChannels(ipcMain, () => {}, routed);
  if (legacy.isActive()) {
    for (const channel of [PROVIDER_SHARE_IPC.COMMAND, PROVIDER_SHARE_IPC.EXPORT_ROSTER]) {
      ipcMain.handle(channel, (_event, command) => legacy.guardCommand(async () => {
        legacyCalls.push(channel === PROVIDER_SHARE_IPC.COMMAND ? (command as { action: string }).action : channel);
        return 'legacy';
      }));
    }
  }

  function subscribe() {
    let ready = Promise.withResolvers<void>();
    const live = startHostEventStream({
      confirmations: true,
      onEvent(event) {
        if (event.type === 'plugin_push' && !cutover.windows.route(event.channel, event.payload, event.ownerStamp)) unclaimed.push(event.channel);
      },
      wallpaperProgress: { owner: getActiveDataOwnerPushStamp, connection: () => connection as never, onReady: port => roles.ready(port) },
      open(query, signal) {
        const stamp = getActiveDataOwnerPushStamp();
        connection = { id: randomUUID(), instance: host.instanceId, owner: stamp, signal };
        return fetch(`${host.baseUrl}/events${query}`, { signal, headers: {
          authorization: `Bearer ${host.token}`, 'x-cindy-host-instance': host.instanceId, [MODEL_CONNECTION_HEADER]: connection.id,
          'x-cindy-host-owner': stamp.dataOwnerId!, 'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
        } });
      },
      onState(state) {
        if (state.status === 'connected') ready.resolve();
        else if (state.status === 'disconnected') ready = Promise.withResolvers<void>();
      },
    });
    t.after(() => live.stop());
    return { live, connected: () => ready.promise };
  }
  const stream = subscribe();
  await stream.connected();

  return {
    main, secondary, sidebar, foreign, windows, cutover, legacy, legacyCalls, notices, issued, unclaimed, routed, stream, subscribe,
    invoke: async (win: ShareDesktopWindow, channel: string, ...args: unknown[]) => handlers.get(channel)!(win.event, ...args),
  };
}

export type ShareDesktop = Awaited<ReturnType<typeof openShareDesktop>>;
