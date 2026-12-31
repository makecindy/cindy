import { dialog, shell, type IpcMainInvokeEvent } from 'electron';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { PLUGIN_UI_VIEW_READS } from '../../../../../packages/maker-shared/src/hostIpcEntries/pluginUi.js';
import { McpAppViewSlots } from '@cindy/maker-shared/mcp-app-controller';
import { createIpcError } from '../../shared/ipc-errors.js';
import { MCP_APP_COMPOSER_ATTACHMENT_EVENT } from '../../shared/mcpApps.js';
import { getDeepLinkMainWindow } from '../deepLink.js';
import type { HostPluginPromptStream } from '../host-window-adapters/hostPluginConfirmationsCore.js';
import { isRsbWindowWebContentsId } from '../right-sidebar-window/registry.js';
import { supportsComposerDrag } from './composerDrag.js';
import { openMcpAppCindyLink, parseMcpAppCindyLink } from './cindyLinks.js';
import { isMcpAppHostBusy, throwMcpAppFailure } from './ipcFailure.js';
import { localPluginEnvironment, pluginViewController, pluginViewControllerId, pluginViewControllerWindow } from './pluginWindowContext.desktop.js';
import { RemoteMcpAppViews } from './remoteViews.js';
import { clearMcpAppDocuments, setMcpAppCallerCleanup, setMcpAppDocumentOwner, setMcpAppFileReader } from './sandboxProtocol.js';

const HOST_PEER = 'host';
const ACTION_CHANNEL = 'plugin-ui:action';
const BUSY_RETRY_MS = 1_000;
const BUSY_LIMIT_MS = 30_000;
const WAITS_FOR_HOST = new Set([...PLUGIN_UI_VIEW_READS, 'resume', 'teardown', 'host-result', 'save-result']);
const VIEW_OPS = new Set(['open', 'open-session', 'open-resource', 'cancel-open', 'context', 'display-mode', 'teardown',
  'suspend', 'resume', 'wait-for-retention-release', 'wait-for-view-slot', 'host-result']);

const DIRECT_OPS = new Set(['plugin-action', 'plugin-action-cancel', 'plugin-settings', 'composer-snapshot']);
const EXPIRES_IN_HOLD = new Set(['plugin-action-cancel', 'composer-snapshot', 'redeem-drag']);
const composerDrag = supportsComposerDrag(process.platform, process.versions.electron);

interface WindowDocument { readonly id: string; readonly signal: AbortSignal }

export function createHostPluginViews(deps: {
  readStream(): HostPluginPromptStream | undefined;
  readOwner(): HostIpcOwnerStamp | null | undefined;
  invoke(request: Record<string, unknown>, document: WindowDocument): Promise<unknown>;
}) {
  const slots = new McpAppViewSlots();
  const documents = new Map<string, WindowDocument & { stop(): void }>();
  const actions = new Map<string, { caller: string; target: string; watch: boolean }>();
  const watched = new WeakSet<AbortSignal>();

  function connection(): HostPluginPromptStream | null {
    const stream = deps.readStream();
    const active = deps.readOwner();
    if (!stream || !active || stream.signal.aborted || !matchesHostIpcOwnerStamp(stream.owner, active)) return null;
    if (!watched.has(stream.signal)) {
      watched.add(stream.signal);
      stream.signal.addEventListener('abort', () => {
        clearMcpAppDocuments();
        for (const caller of [...documents.keys()]) void release(caller);
      }, { once: true });
    }
    return stream;
  }
  const owner = () => connection()?.signal ?? null;

  async function send(caller: string, sessionId: string | null, input: Record<string, unknown>,
    preSend = () => {}, queuedAt = Date.now()): Promise<unknown> {
    const document = documents.get(caller);
    for (;;) {
      preSend();
      if (!WAITS_FOR_HOST.has(String(input.op)) && Date.now() - queuedAt >= BUSY_LIMIT_MS) throw new Error('MCP_APP_HOST_BUSY');
      const environment = localPluginEnvironment(caller);
      if (!owner() || !document || documents.get(caller) !== document || document.signal.aborted || !environment)
        throw new Error('MCP_APP_VIEW_UNAVAILABLE');
      try {
        return await deps.invoke({ action: input.op, sessionId, input, environment: environment.read(),
          sideWindow: isRsbWindowWebContentsId(pluginViewControllerId(caller)!), composerDrag }, document);
      } catch (error) {
        if (!isMcpAppHostBusy(error)) throw error;
        if (EXPIRES_IN_HOLD.has(String(input.op)) || input.op === 'plugin-action' && input.requestId !== undefined) throw new Error('MCP_APP_HOST_BUSY');
      }
      await new Promise(resolve => setTimeout(resolve, BUSY_RETRY_MS));
    }
  }

  const views = new RemoteMcpAppViews({
    host: true,
    owner,
    closeEpoch: () => 0,
    released: (from, caller, peer, window) => slots.released(from, caller, peer, window),
    invoke: (_peer, sessionId, input, preSend, options, caller) => send(caller!, sessionId, input, preSend, options?.queuedAt),
    openLink: url => shell.openExternal(url),
    cindyLinks: { parse: parseMcpAppCindyLink, open: openMcpAppCindyLink },
  });

  async function release(caller: string): Promise<void> {
    documents.get(caller)?.stop();
    documents.delete(caller);
    slots.cancelCaller(caller);
    for (const [id, action] of actions) if (action.caller === caller || action.target === caller) actions.delete(id);
    await views.releaseCaller(caller);
  }

  function enter(caller: string, document: WindowDocument): void {
    if (documents.get(caller)?.id === document.id) return;
    if (documents.has(caller)) void release(caller);
    const stop = localPluginEnvironment(caller)?.subscribe(() => { void send(caller, null, { op: 'window-state' }).catch(() => {}); });
    documents.set(caller, { ...document, stop: () => stop?.() });
    document.signal.addEventListener('abort', () => { if (documents.get(caller)?.id === document.id) void release(caller); }, { once: true });
  }

  function yieldSlot(caller: string, openId: unknown): () => void {
    const asked = send(caller, null, { op: 'yield-view-slot', openId }).catch(() => {});
    return () => { void asked.then(() => send(caller, null, { op: 'yield-view-slot', openId, cancel: true })).catch(() => {}); };
  }

  async function answer(caller: string, input: Record<string, unknown>): Promise<unknown> {
    const { requestId, result, error } = input;
    const action = actions.get(String(requestId));
    if (action?.target !== caller) throw new Error('MCP_APP_ACTION_UNAVAILABLE');
    if (!action.watch) actions.delete(String(requestId));
    return send(action.caller, null, { op: 'host-result', requestId, result, error });
  }

  async function saveFile(caller: string, name: string): Promise<string | null> {
    const window = pluginViewControllerWindow(caller);
    if (!window) return null;
    const picked = await dialog.showSaveDialog(window, { defaultPath: name });
    return picked.canceled ? null : picked.filePath || null;
  }

  function targetCaller(caller: string, kind: unknown): string | undefined {
    if (kind !== 'open' && !isRsbWindowWebContentsId(pluginViewControllerId(caller)!)) return caller;
    const window = getDeepLinkMainWindow();
    return window && !window.isDestroyed() ? `renderer:${window.webContents.id}` : undefined;
  }

  setMcpAppDocumentOwner(owner);
  setMcpAppFileReader((id, token, request) => views.readFile(id, token, request));
  setMcpAppCallerCleanup(release);

  return {
    invoke(event: IpcMainInvokeEvent, args: readonly unknown[], document: WindowDocument): Promise<unknown> | undefined {
      const [sessionId, raw, ...rest] = args;
      const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      if (input.op === 'native-interest') return undefined;
      const caller = `renderer:${event.sender.id}`;
      return (async () => {
        if (rest.length || typeof input.op !== 'string' || (sessionId !== null && typeof sessionId !== 'string'))
          throw createIpcError('INVALID_PARAMS', 'MCP_APP_INVALID_REQUEST');
        if (input.deviceId !== undefined && (input.op !== 'open-resource' || typeof input.deviceId !== 'string'))
          throw createIpcError('UNSUPPORTED_CAPABILITY', 'MCP_APP_REMOTE_DEVICE_UNSUPPORTED');
        if (!VIEW_OPS.has(input.op) && !DIRECT_OPS.has(input.op) || (input.input as { attachment?: unknown } | undefined)?.attachment !== undefined && input.op === 'plugin-action') throw createIpcError('UNSUPPORTED_CAPABILITY', 'MCP_APP_UNSUPPORTED');
        try {
          const from = owner();
          if (!from) throw new Error('MCP_APP_OWNER_UNAVAILABLE');
          document.signal.throwIfAborted();
          enter(caller, document);
          if (input.op === 'host-result') return await answer(caller, input);
          if (DIRECT_OPS.has(input.op)) return await send(caller, sessionId, input);
          return await slots.control(from, caller, HOST_PEER, input, allocated => views.control(caller, HOST_PEER, sessionId, input, allocated),
            0, input.yieldRetainedPluginView === true ? () => yieldSlot(caller, input.openId) : undefined);
        } catch (error) { throwMcpAppFailure(error); }
      })();
    },
    async redeemDrag(event: IpcMainInvokeEvent, args: readonly unknown[], document: WindowDocument): Promise<void> {
      const { sessionId, ticket } = (args[0] ?? {}) as Record<string, unknown>;
      if (typeof sessionId !== 'string' || !sessionId || typeof ticket !== 'string' || ticket.length !== 48)
        throw createIpcError('INVALID_PARAMS', 'MCP_APP_COMPOSER_DRAG_INVALID');
      const caller = `renderer:${event.sender.id}`;
      try {
        if (documents.get(caller)?.id !== document.id) throw new Error('MCP_APP_COMPOSER_DRAG_INVALID');
        await send(caller, sessionId, { op: 'redeem-drag', ticket });
      } catch (error) { throwMcpAppFailure(error); }
    },
    receive(channel: string, raw: unknown): boolean {
      if (channel !== ACTION_CHANNEL) return false;
      const { document, streamId, ownerStamp, ...message } = (raw ?? {}) as Record<string, unknown>;
      const stream = connection();
      const caller = [...documents].find(([, item]) => item.id === document)?.[0];
      const { requestId, kind } = message;
      if (!stream || !caller || stream.id !== streamId || typeof requestId !== 'string' ||
          !matchesHostIpcOwnerStamp(ownerStamp as HostIpcOwnerStamp | undefined, stream.owner)) return true;
      if (kind === 'save-file') {
        void saveFile(caller, String(message.name)).catch(() => null)
          .then(path => send(caller, null, { op: 'save-result', requestId, path })).catch(() => {});
        return true;
      }
      const composer = kind === 'attachment' || kind === 'contains';
      const viewId = composer ? views.localId(caller, message.viewId) : undefined;
      const target = composer ? viewId && caller : kind === 'draft-unwatch' ? actions.get(requestId)?.target : targetCaller(caller, kind);
      const contents = target === undefined ? undefined : pluginViewController(target);
      if (kind === 'draft-unwatch') actions.delete(requestId);
      if (target === undefined || !contents) {
        if (kind !== 'draft-unwatch')
          void send(caller, null, { op: 'host-result', requestId, error: 'MCP_APP_ACTION_UNAVAILABLE' }).catch(() => {});
        return true;
      }
      if (kind === 'attachment') {
        contents.send(MCP_APP_COMPOSER_ATTACHMENT_EVENT, { sessionId: message.sessionId, viewId, attachment: message.attachment });
        void send(caller, null, { op: 'host-result', requestId, result: true }).catch(() => {});
        return true;
      }
      if (kind !== 'draft-unwatch') actions.set(requestId, { caller, target, watch: kind === 'draft-watch' });
      contents.send(composer ? MCP_APP_COMPOSER_ATTACHMENT_EVENT : ACTION_CHANNEL, { ...message, ...(composer ? { viewId } : {}), ownerStamp });
      return true;
    },
  };
}
