import { mcpAppRetentionV2Enabled } from './retentionV2Flag.js';
import { McpAppViewSlots } from '@cindy/maker-shared/mcp-app-controller';
import { DeviceLinkError } from '@cindy/device-link';
import { localPluginEnvironment, pluginViewController, pluginViewControllerWindow } from './pluginWindowContext.desktop.js';
import { createMcpAppsService } from './service.js';
import { extractIpcError } from '../../shared/ipcError.js';
import { pagePermissionGrants, onPagePermissionSessionChanged } from './pagePermissions.js';
import { supportsComposerDrag } from './composerDrag.js';
import { createPluginFileAccess } from './pluginFileAccess.js';
import { configurePluginAppearanceFiles } from './appearance.js';
import { mediaTypeForLibraryPath } from '../cindy-brain/runtime/ghostFiles.js';
import { ipcMain, shell, BrowserWindow, dialog } from 'electron';
import { bindPluginUiResource, finishPluginUiAction, hasComposerAttachmentInWindow } from './hostUi.js';
import { createPluginUiResourceResolver } from './hostUiCore.js';
import { throwMcpAppFailure } from './ipcFailure.js';
import { readPluginHostUi } from '../mcp-integrations/plugin-app-registry.js';
import { nativePluginUi, parsePluginUiInterests } from './nativeRuntime.js';
import { manageAppSettings } from '../app-settings/sections.js';
import { createPluginActions } from './pluginActionCore.js';
import { createComposerAttachmentSender } from './composerAttachmentCore.js';
import { preparePluginAttachmentResult } from './pluginAttachment.js';
import { getActiveAppSession } from '../appSessionState.js';
import { stageLocalFileToCache, cleanupOwnedUnpersistedStagedChatAttachments } from '../file-browser/remote-file-cache.js';
import { ingestMedia } from '../cindy-media/ingest.js';
import { ingestChatImageBuffer } from '../cindy-media/chatAttachments.js';
import { resolveSafe } from '../cindy-media/blobStore.desktop.js';
import { saveAppDownload } from './downloadFile.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type {
  InteractionRequest,
  InteractionDecision,
  AutoReviewDecision,
} from '@cindy/maker-core';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { messages, sessions } from '../localDb/schema.js';
import { createMessage, broadcastMessageRow } from '../localDb/ipc/messages.js';
import { messageToCamel } from '../localDb/mapper.js';
import { captureDataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createLogger } from '../logger.js';
import { getMcpAppRevisionKey } from '../secrets/providerSecretStore.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { assertSharedTaskPluginPageInvoke } from '../device-link/sharedTaskDispatch.js';
import { getDeviceLinkInvokeContext, readDeviceLinkModelSelectionOrigin } from '../device-link/invoke-context.js';
import { canReadRemoteViewPackage, getRemoteLinkCloseEpoch, onRemoteLinkClosed, prepareRemoteViewPackages, remoteInvoke } from '../device-link/index.js';
import { getAppCapabilities } from '../appCapabilities.js';
import { McpAppsHost, appServerRevision, type McpAppsHostDeps } from './host.js';
import { readAppServer, setMcpAppsHost } from './runtime.js';
import { MCP_APPS_INVOKE, MCP_APP_COMPOSER_ATTACHMENT_EVENT, parseMcpAppRecord } from '../../shared/mcpApps.js';
import { handleMcpAppOperation, handleMcpAppFrameOperation } from './operations.js';
import { openMcpAppCindyLink, parseMcpAppCindyLink } from './cindyLinks.js';
import { RemoteMcpAppViews } from './remoteViews.js';
import { assertRemotePluginSession, assertRemotePluginTarget } from './remotePluginUi.js';
import { viewPackagesEnabled } from './viewPackage.js';
import { createAnswerPluginCall } from './answerPluginCall.js';
import { createComposerSnapshotReceiver, type ComposerSnapshotDelivery } from './composerSnapshotCore.js';
import { runPluginSurfaceTool } from '../mcp-integrations/plugin-app-registry.js';
import {
  supplyMcpAppDocument,
  removeMcpAppDocument,
  assertMcpAppDocumentCaller,
  setMcpAppCallerCleanup,
  setMcpAppFileReader,
} from './sandboxProtocol.js';

export function registerMcpAppsIpc(
  send: McpAppsHostDeps['sendMessage'],
  request: (
    sessionId: string,
    input: InteractionRequest,
    signal: AbortSignal,
  ) => Promise<InteractionDecision>,
  review?: (
    sessionId: string,
    serverId: string,
    tool: string,
    args: Record<string, unknown>,
    originDescription?: string,
    toolDefinition?: Pick<Tool, 'name' | 'description' | 'inputSchema'>,
  ) => Promise<AutoReviewDecision>,
  allowPendingPage?: (sessionId: string, requestId: string) => void,
  isComposerWindow?: (window: BrowserWindow) => boolean,
  composerSnapshots?: ComposerSnapshotDelivery,
  onPluginInteraction?: (id: string) => void,
): void {
  let saving = false;
  const slots = new McpAppViewSlots();
  let assertSessionForComposer: ((sessionId: string) => Promise<{
    owner: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>;
    session: { remoteHostId?: string | null };
  }>) | undefined;
  const currentOwner = () => getCurrentDbClientSnapshot() ?? undefined;
  const pluginFiles = configurePluginAppearanceFiles(createPluginFileAccess({
    libraryPath: async (instance, relativePath) => {
      const { getGhostLibrarySlot } = await import('../cindy-brain/index.js');
      return getGhostLibrarySlot().resolvePanelFilePath(instance, relativePath);
    },
    libraryMime: mediaTypeForLibraryPath,
    openHandoff: async (instance, ref) => {
      const { getGhostHandoffStore } = await import('../cindy-brain/index.js');
      return getGhostHandoffStore().openForPage(instance, ref);
    },
  }));
  const sendComposerAttachment = createComposerAttachmentSender<NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>>({
    session: sessionId => assertSessionForComposer?.(sessionId),
    stage: (ownerId, name, bytes) => stageLocalFileToCache({
      ownerId, suggestedName: name, expectedSize: BigInt(bytes.byteLength), copyTo: target => target.writeFile(bytes),
    }),
    ingestImage: (owner, buffer, mimeType) => ingestChatImageBuffer({ buffer, mimeType }, owner.client.drizzle),
    cleanup: (ownerId, file) => cleanupOwnedUnpersistedStagedChatAttachments({ ownerId, filePaths: [file] }),
    deliver(caller, payload) {
      const target = pluginViewController(caller);
      if (!target) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
      target.send(MCP_APP_COMPOSER_ATTACHMENT_EVENT, payload);
    },
  });
  const { host, assertSession, authorizeCall } = createMcpAppsService({
    onPluginInteraction,
    currentOwner, readAppServer, getMcpAppRevisionKey, send, request, review, allowPendingPage,
    retentionV2: mcpAppRetentionV2Enabled,
    writeMessage: (_owner, sessionId, input, options) => createMessage(sessionId, input, {
      ...options, broadcastOwnerScope: captureDataOwnerBroadcastScope(),
    }),
    publishMessage: (_owner, sessionId, message) => broadcastMessageRow(sessionId, message, captureDataOwnerBroadcastScope()),
    downloadFile: async (input) => {
      if (saving) throw new Error('MCP_APP_DOWNLOAD_BUSY');
      saving = true;
      try {
        return await saveAppDownload({
          ...input,
          showSaveDialog: async (name) => {
            const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
            if (!win || win.isDestroyed()) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
            const result = await dialog.showSaveDialog(win, { defaultPath: name });
            return result.canceled ? null : (result.filePath ?? null);
          },
        });
      } finally {
        saving = false;
      }
    },
    localPluginEnvironment: caller => localPluginEnvironment(caller),
    composerDrag: supportsComposerDrag(process.platform, process.versions.electron),
    composerCaller: (caller) => {
      const window = pluginViewControllerWindow(caller);
      return !!window && !!isComposerWindow?.(window);
    },
    hasComposerAttachment: hasComposerAttachmentInWindow,
    sendComposerAttachment: async input => {
      if (!input.caller.startsWith('renderer:')) throw new Error('MCP_APP_OWNER_ONLY');
      return sendComposerAttachment(input);
    },
    pluginFiles,
    disposeDocument: removeMcpAppDocument,
  });
  assertSessionForComposer = assertSession;
  const pluginActions = createPluginActions({
    readHostUi: instance => readPluginHostUi(instance) ?? undefined,
    currentOwner, assertSession,
    snapshot: (caller, interest) => nativePluginUi.snapshot(caller, interest),
    call: (...args) => host.callPluginAction(...args),
    settings: manageAppSettings,
    remote: { assertTarget: assertRemotePluginTarget, assertSession: assertRemotePluginSession },
    attachments(owner) {
      const ownerId = getActiveAppSession().dataOwnerId;
      return (instance, result, { assertCurrent, signal }) => preparePluginAttachmentResult(instance, result, {
        access: pluginFiles, assertCurrent, signal,
        cleanup: paths => ownerId ? cleanupOwnedUnpersistedStagedChatAttachments({ ownerId, filePaths: paths }) : Promise.resolve(),
        async stage(name, buffer, mimeType) {
          await assertCurrent();
          if (!ownerId || !owner) throw new Error('MCP_APP_OWNER_UNAVAILABLE');
          if (/^(image|audio|video|model)\//.test(mimeType)) {
            const media = await ingestMedia({ buffer, mimeType, refs: [] }, owner.client.drizzle);
            return { path: resolveSafe(media.url).absPath, url: media.url };
          }
          return { path: await stageLocalFileToCache({ ownerId, suggestedName: name, expectedSize: BigInt(buffer.length),
            copyTo: target => target.writeFile(buffer) }) };
        },
      });
    },
  });
  const resolvePluginUi = createPluginUiResourceResolver({ assertSession, onPluginInteraction, revision: config => host.serverRevision(config), bind: bindPluginUiResource,
    remote: { readHostUi: instance => readPluginHostUi(instance) ?? undefined,
      assertTarget: assertRemotePluginTarget, assertSession: assertRemotePluginSession } });
  setMcpAppsHost(host);
  const remoteViews = new RemoteMcpAppViews({
    released: (owner, caller, peer, window) => slots.released(owner, caller, peer, window),
    owner: currentOwner,
    closeEpoch: getRemoteLinkCloseEpoch,
    viewPackages: viewPackagesEnabled() ? {
      prepare: prepareRemoteViewPackages, readable: canReadRemoteViewPackage, onClose: onRemoteLinkClosed,
    } : undefined,
    invoke: async (deviceId, sessionId, input, preSend, options) => {
      if (!getAppCapabilities().canUseDeviceLink) throw new Error('MCP_APP_OWNER_ONLY');
      const result = await remoteInvoke(deviceId, MCP_APPS_INVOKE, [sessionId, input], { ...options, preSend });
      if (result.ok) return result.result;
      if ((input.op === 'package-read' || input.op === 'package-ready') && result.error.code !== 'IPC_ERROR')
        throw new DeviceLinkError(result.error.code, result.error.message);
      if (result.error.code === 'CHANNEL_NOT_ALLOWED')
        throw new Error('MCP_APP_CHANNEL_NOT_ALLOWED');
      throw new Error(result.error.message);
    },
    openLink: (url) => shell.openExternal(url),
    cindyLinks: { parse: parseMcpAppCindyLink, open: openMcpAppCindyLink },
  });
  setMcpAppFileReader((id, token, request) => remoteViews.hasFiles(id)
    ? remoteViews.readFile(id, token, request) : host.readPluginFile(id, token, request));
  setMcpAppCallerCleanup(async (caller) => {
    slots.cancelCaller(caller);
    pluginActions.release(caller);
    nativePluginUi.release(caller);
    await Promise.allSettled([host.releaseCaller(caller), remoteViews.releaseCaller(caller)]);
  });
  const redeemChannel = 'maker:redeem-composer-attachment-drag';
  ipcMain.removeHandler(redeemChannel);
  ipcMain.handle(redeemChannel, async (event, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!input || typeof input !== 'object') throwIpcError('INVALID_PARAMS', 'MCP_APP_COMPOSER_DRAG_INVALID');
    const { sessionId, ticket } = input as Record<string, unknown>;
    if (typeof sessionId !== 'string' || !sessionId || typeof ticket !== 'string' || ticket.length !== 48)
      throwIpcError('INVALID_PARAMS', 'MCP_APP_COMPOSER_DRAG_INVALID');
    try {
      await host.redeemComposerAttachmentDrag(`renderer:${event.sender.id}`, sessionId, ticket);
    } catch (error) {
      const code = error instanceof Error && /^MCP_APP_[A-Z_]+$/.test(error.message) ? error.message : 'MCP_APP_COMPOSER_DRAG_INVALID';
      throwIpcError('PRECONDITION_FAILED', code);
    }
  });
  ipcMain.removeHandler(MCP_APPS_INVOKE);
  const receiveComposerSnapshot = createComposerSnapshotReceiver(composerSnapshots, assertSession);
  const answerLog = createLogger('answer-plugin-call');
  const answerCalls = createAnswerPluginCall({
    assertSession,
    resolveTool: (input) => {
      if (!resolveAgentPluginTool) throw new Error('ANSWER_CALL_NOT_READY');
      return resolveAgentPluginTool(input);
    },
    authorize: authorizeCall,
    run: runPluginSurfaceTool,
    log: (message, fields) => answerLog.debug(message, fields),
  });
  let resolveAgentPluginTool: typeof import('../mcp-integrations/ghost.desktop.js').resolveAgentPluginTool | undefined;
  ipcMain.removeHandler(answerCalls.channel);
  ipcMain.handle(answerCalls.channel, async (event, sessionId: unknown, raw: unknown) => {
    const remote = getDeviceLinkInvokeContext();
    if (remote?.sharedTask) throwIpcError('PRECONDITION_FAILED', 'ANSWER_CALL_OWNER_ONLY');
    if (!remote) assertTrustedAppRendererEvent(event);
    if (typeof sessionId !== 'string') throwIpcError('INVALID_PARAMS', 'ANSWER_CALL_INVALID_REQUEST');
    const caller = remote ? `device:${remote.controllerDeviceId}` : `renderer:${event.sender.id}`;
    try {
      resolveAgentPluginTool ??= (await import('../mcp-integrations/ghost.desktop.js')).resolveAgentPluginTool;
      return await answerCalls.call(caller, sessionId, raw);
    } catch (error) {
      const message = error instanceof Error ? (extractIpcError(new Error(error.message))?.message ?? error.message) : '';
      throwIpcError('PRECONDITION_FAILED', /^(?:ANSWER_CALL_[A-Z_]+|MCP_APP_SESSION_UNAVAILABLE)$/.test(message) ? message : 'ANSWER_CALL_FAILED');
    }
  });
  ipcMain.handle(MCP_APPS_INVOKE, async (event, sessionId: unknown, raw: unknown) => {
    const remote = getDeviceLinkInvokeContext();
    const shared = remote?.sharedTask;
    if (shared) assertSharedTaskPluginPageInvoke(shared, [sessionId, raw]);
    if (!remote) assertTrustedAppRendererEvent(event);
    if (typeof sessionId !== 'string' && (sessionId !== null || remote)) throwIpcError('INVALID_PARAMS', 'MCP_APP_INVALID_REQUEST');
    const caller = remote ? `device:${remote.controllerDeviceId}` : `renderer:${event.sender.id}`;
    const assertWindow = () => { if (event.sender.isDestroyed()) throw new Error('MCP_APP_SOURCE_UNAVAILABLE'); };
    try {
      if (raw && typeof raw === 'object' && 'op' in raw && raw.op === 'composer-snapshot') {
        const sender = remote ? undefined : event.sender;
        const window = sender && BrowserWindow.fromWebContents(sender);
        await receiveComposerSnapshot(window && isComposerWindow?.(window) ? sender : undefined, sessionId, raw);
        return {};
      }
      if (!remote && raw && typeof raw === 'object' && 'op' in raw && raw.op === 'plugin-action-cancel') {
        pluginActions.cancel(caller, 'requestId' in raw && raw.requestId);
        return {};
      }
      if (!remote && raw && typeof raw === 'object' && 'op' in raw && raw.op === 'plugin-settings')
        return await pluginActions.settings(raw, assertWindow);
      if (!remote && raw && typeof raw === 'object' && 'op' in raw && raw.op === 'native-interest') {
        const subscription = raw as { epoch?: unknown; entries?: unknown };
        if (typeof subscription.epoch !== 'string' || subscription.epoch.length > 128) throw new Error('MCP_APP_INVALID_REQUEST');
        return { updates: nativePluginUi.subscribe(caller, subscription.epoch, parsePluginUiInterests(subscription.entries)) };
      }
      if (!remote && raw && typeof raw === 'object' && 'op' in raw && raw.op === 'plugin-action')
        return await pluginActions.run(caller, sessionId, raw, assertWindow);
      if (!remote && raw && typeof raw === 'object' && 'op' in raw && raw.op === 'host-result') {
        const reply = raw as { requestId?: unknown; result?: unknown; error?: unknown };
        if (typeof reply.requestId !== 'string' || reply.error !== undefined && typeof reply.error !== 'string') throw new Error('MCP_APP_INVALID_REQUEST');
        finishPluginUiAction(caller, reply.requestId, reply.result, reply.error as string | undefined);
        return {};
      }
      const owner = currentOwner();
      const dispatch = async (allocated?: (limit?: 'pending' | 'document') => void) => {
        if (raw && typeof raw === 'object' && 'deviceId' in raw) {
          const localPluginTarget = 'op' in raw && raw.op === 'open-resource' && !remote;
          if (!localPluginTarget) {
            if (remote) throw new Error('MCP_APP_INVALID_REQUEST');
            if (sessionId === null) throw new Error('MCP_APP_INVALID_SCOPE');
            return await remoteViews.control(caller, raw.deviceId, sessionId, raw, allocated);
          }
        }
        return await handleMcpAppOperation(
          host,
          caller,
          sessionId,
          raw,
          remote
            ? undefined
            : {
                resource: async (source, openId, deviceId) => {
                  const binding = await resolvePluginUi(caller, sessionId, source, openId, deviceId);
                  if (deviceId !== undefined && owner !== currentOwner()) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
                  return binding;
                },
                supply: (document, boundCaller, hostContext) =>
                  supplyMcpAppDocument(document, boundCaller, (input, assertDisplayCurrent) =>
                    handleMcpAppFrameOperation(
                      host,
                      boundCaller,
                      sessionId,
                      document.viewId,
                      input,
                      async (url) => {
                        assertDisplayCurrent();
                        assertMcpAppDocumentCaller(document.viewId, boundCaller);
                        await shell.openExternal(url);
                      },
                      { parse: parseMcpAppCindyLink, open: (target) => {
                        assertDisplayCurrent();
                        assertMcpAppDocumentCaller(document.viewId, boundCaller);
                        openMcpAppCindyLink(target);
                      } },
                    ), () => slots.released(owner, boundCaller, boundCaller, 'document'), hostContext, host.localPackageAssets(document.viewId), host.isLocalPluginView(document.viewId),
                  undefined, { onLost: () => host.teardown(boundCaller, sessionId, document.viewId, true) }),
              },
          async id => {
            const { bindPluginSessionPage } = await import('./pluginSession.js');
            return bindPluginSessionPage(id, { currentOwner, revision: config => host.serverRevision(config),
              ...(shared ? { assertViewer: () => {
                if (!shared.isCurrent() || shared.author.sessionId !== id || !shared.authorize('history.read'))
                  throw new Error('MCP_APP_VIEW_UNAVAILABLE');
              } } : {}) });
          },
          shared ? undefined : parseMcpAppCindyLink,
          readDeviceLinkModelSelectionOrigin() === 'owner',
        );
      };
      if (remote || !raw || typeof raw !== 'object') return await dispatch();
      const input = raw as Record<string, unknown>;
      const localPluginTarget = input.op === 'open-resource' && typeof input.deviceId === 'string';
      const peer = typeof input.deviceId === 'string' && !localPluginTarget ? input.deviceId : caller;
      const remoteOpen = typeof input.deviceId === 'string' && !localPluginTarget && typeof input.openId === 'string';
      const linkEpoch = remoteOpen ? getRemoteLinkCloseEpoch(peer) : 0;
      return await slots.control(owner, caller, peer, input, dispatch, linkEpoch,
        remoteOpen ? closed => {
          const unwatch = onRemoteLinkClosed(peer, closed);
          if (getRemoteLinkCloseEpoch(peer) !== linkEpoch) closed();
          return unwatch;
        } : !('deviceId' in input) && input.yieldRetainedPluginView === true
          ? () => host.requestRetainedViewSlot(caller) : undefined);
    } catch (error) { throwMcpAppFailure(error); }
  });
}
