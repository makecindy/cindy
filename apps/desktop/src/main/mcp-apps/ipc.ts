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
import { readPluginHostUi } from '../mcp-integrations/plugin-app-registry.js';
import { nativePluginUi, parsePluginUiInterests } from './nativeRuntime.js';
import { manageAppSettings } from '../app-settings/sections.js';
import { matchesGhostHostUiAttachment, isDynamicComposerContribution, isMessageAction, type GhostHostUiContribution } from '@cindy/plugin-protocol';
import { projectActionMessage } from './messageAction.js';
import { preparePluginAttachmentResult } from './pluginAttachment.js';
import { getActiveAppSession } from '../appSessionState.js';
import { stageLocalFileToCache, cleanupOwnedUnpersistedStagedChatAttachments } from '../file-browser/remote-file-cache.js';
import { ingestMedia } from '../cindy-media/ingest.js';
import { ingestChatImageBuffer } from '../cindy-media/chatAttachments.js';
import { resolveSafe } from '../cindy-media/blobStore.desktop.js';
import { allowsRemotePluginStatus, GHOST_HANDOFF_MAX_BYTES_PER_FILE } from '../../shared/ghost.js';
import { saveAppDownload } from './downloadFile.js';
import { randomUUID } from 'node:crypto';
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
import { McpAppsHost, appServerRevision, validateComposerAttachment, type McpAppsHostDeps } from './host.js';
import { readAppServer, setMcpAppsHost } from './runtime.js';
import { MCP_APPS_INVOKE, MCP_APP_COMPOSER_ATTACHMENT_EVENT, parseMcpAppRecord, type McpAppComposerAttachment } from '../../shared/mcpApps.js';
import { handleMcpAppOperation, handleMcpAppFrameOperation } from './operations.js';
import { openMcpAppCindyLink, parseMcpAppCindyLink } from './cindyLinks.js';
import { RemoteMcpAppViews } from './remoteViews.js';
import { assertRemotePluginSession, assertRemotePluginTarget } from './remotePluginUi.js';
import { viewPackagesEnabled } from './viewPackage.js';
import { createAnswerPluginCall } from './answerPluginCall.js';
import { parsePluginSelectionArgs } from './pluginSelectionCore.js';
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
): void {
  let saving = false;
  const slots = new McpAppViewSlots();
  let assertSessionForComposer: ((sessionId: string) => Promise<{
    owner: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>;
    session: { remoteHostId?: string | null };
  }>) | undefined;
  const providerCalls = new Map<string, Map<string, AbortController>>();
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
  const { host, assertSession, authorizeCall } = createMcpAppsService({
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
    sendComposerAttachment: async ({ caller, sessionId, viewId, resourceKey, name, mimeType, size, bytes, assertCurrent }) => {
      if (!caller.startsWith('renderer:')) throw new Error('MCP_APP_OWNER_ONLY');
      const scope = await assertSessionForComposer?.(sessionId);
      if (!scope?.owner.userId || scope.session.remoteHostId) throw new Error('MCP_APP_OWNER_ONLY');
      if (size !== bytes.byteLength || size < 1 || size > 64 * 1024 * 1024) throw new Error('MCP_APP_COMPOSER_ATTACHMENT_TOO_LARGE');
      const validated = validateComposerAttachment(bytes, mimeType);
      const { category, mimeType: normalizedMimeType } = validated;
      const ext = category === 'image' ? `.${normalizedMimeType === 'image/jpeg' ? 'jpg' : normalizedMimeType.slice('image/'.length)}`
        : category === 'pdf' ? '.pdf' : (() => {
          const base = name.split(/[\\/]/).pop() ?? name;
          const dot = base.lastIndexOf('.');
          return dot > 0 ? base.slice(dot).toLowerCase() : '.txt';
        })();
      await assertCurrent();
      const stagedPath = await stageLocalFileToCache({
        ownerId: scope.owner.userId,
        suggestedName: name,
        expectedSize: BigInt(size),
        copyTo: target => target.writeFile(bytes),
      });
      try {
        await assertCurrent();
        let imageUrl: string | undefined;
        if (category === 'image') {
          try {
            imageUrl = (await ingestChatImageBuffer({ buffer: bytes, mimeType: normalizedMimeType }, scope.owner.client.drizzle)).url;
          } catch { }
          await assertCurrent();
        }
        const target = pluginViewController(caller);
        if (!target) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
        const payload: McpAppComposerAttachment = {
          sessionId, viewId,
          attachment: { id: randomUUID(), mcpAppResourceKey: resourceKey, name, path: stagedPath, ext, size, category, mimeType: normalizedMimeType,
            ...(imageUrl ? { url: imageUrl, originalName: name } : {}) },
        };
        target.send(MCP_APP_COMPOSER_ATTACHMENT_EVENT, payload);
      } catch (error) {
        await cleanupOwnedUnpersistedStagedChatAttachments({ ownerId: scope.owner.userId, filePaths: [stagedPath] });
        throw error;
      }
    },
    pluginFiles,
    disposeDocument: removeMcpAppDocument,
  });
  assertSessionForComposer = assertSession;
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
    for (const call of providerCalls.get(caller)?.values() ?? []) call.abort();
    providerCalls.delete(caller);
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
    try {
      if (raw && typeof raw === 'object' && 'op' in raw && raw.op === 'composer-snapshot') {
        const sender = remote ? undefined : event.sender;
        const window = sender && BrowserWindow.fromWebContents(sender);
        await receiveComposerSnapshot(window && isComposerWindow?.(window) ? sender : undefined, sessionId, raw);
        return {};
      }
      if (!remote && raw && typeof raw === 'object' && 'op' in raw && raw.op === 'plugin-action-cancel') {
        const requestId = 'requestId' in raw && raw.requestId;
        if (typeof requestId !== 'string') throw new Error('MCP_APP_INVALID_REQUEST');
        providerCalls.get(caller)?.get(requestId)?.abort();
        return {};
      }
      if (!remote && raw && typeof raw === 'object' && 'op' in raw && raw.op === 'plugin-settings') {
        const input = raw as { instanceId?: unknown; operation?: unknown; patch?: unknown };
        if (typeof input.instanceId !== 'string' || !['get', 'update', 'reset'].includes(String(input.operation))) throw new Error('MCP_APP_INVALID_REQUEST');
        const entry = readPluginHostUi(input.instanceId);
        if (!entry?.host.settings?.length) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
        const assertCurrent = async () => {
          entry.config.plugin!.assertCurrent();
          if (readPluginHostUi(input.instanceId as string) !== entry || event.sender.isDestroyed()) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
        };
        return await manageAppSettings({ operation: input.operation as 'get' | 'update' | 'reset',
          section: `plugins.${input.instanceId}`, patch: input.patch as Record<string, unknown> | undefined }, assertCurrent);
      }
      if (!remote && raw && typeof raw === 'object' && 'op' in raw && raw.op === 'native-interest') {
        const subscription = raw as { epoch?: unknown; entries?: unknown };
        if (typeof subscription.epoch !== 'string' || subscription.epoch.length > 128) throw new Error('MCP_APP_INVALID_REQUEST');
        return { updates: nativePluginUi.subscribe(caller, subscription.epoch, parsePluginUiInterests(subscription.entries)) };
      }
      if (!remote && raw && typeof raw === 'object' && 'op' in raw && raw.op === 'plugin-action') {
        const action = raw as { instanceId?: unknown; id?: unknown; kind?: unknown; value?: unknown; input?: unknown; requestId?: unknown; selection?: unknown; deviceId?: unknown };
        if (typeof action.instanceId !== 'string' || typeof action.id !== 'string') throw new Error('MCP_APP_INVALID_REQUEST');
        if (action.deviceId !== undefined && (typeof action.deviceId !== 'string' || !action.deviceId.trim() || action.deviceId.length > 2048))
          throw new Error('MCP_APP_INVALID_REQUEST');
        const remoteDeviceId = action.deviceId;
        const entry = readPluginHostUi(action.instanceId);
        const declaration = action.kind === 'command' ? entry?.host.commands?.find(command => command.id === action.id)
          : entry?.host.contributions?.find(contribution => contribution.id === action.id);
        if (!entry || !declaration?.tool) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
        if (remoteDeviceId !== undefined) {
          if (action.kind === 'command') throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
          if (sessionId === null) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
          const contribution = declaration as GhostHostUiContribution;
          if (contribution.kind !== 'button' || contribution.dynamicItems === true ||
              !allowsRemotePluginStatus(entry.ghost, contribution) ||
              !entry.ghost.manifest.tools?.some(tool => tool.name === declaration.tool))
            throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
          assertRemotePluginTarget(remoteDeviceId);
        }
        const position = 'position' in declaration ? declaration.position : undefined;
        const selectionArgs = parsePluginSelectionArgs(position, action);
        const ownerId = position === 'composer.attachment' ? getActiveAppSession().dataOwnerId : null;
        const cleanup = (paths: string[]) => ownerId
          ? cleanupOwnedUnpersistedStagedChatAttachments({ ownerId, filePaths: paths }) : Promise.resolve();
        let controller: AbortController | undefined;
        if (position === 'composer.completion' || position === 'composer.attachment') {
          if (typeof action.requestId !== 'string' || !action.requestId || action.requestId.length > 128) throw new Error('MCP_APP_INVALID_REQUEST');
          let calls = providerCalls.get(caller);
          if (!calls) { calls = new Map(); providerCalls.set(caller, calls); }
          if (calls.has(action.requestId)) throw new Error('MCP_APP_INVALID_REQUEST');
          controller = new AbortController(); calls.set(action.requestId, controller);
        }
        try {
          const timeout = AbortSignal.timeout(position === 'composer.completion' ? 2000 : 30 * 60_000);
          const signal = controller ? AbortSignal.any([controller.signal, timeout]) : timeout;
          const owner = currentOwner();
          const scope = remoteDeviceId || sessionId === null ? undefined : await assertSession(sessionId);
          const dynamic = !remoteDeviceId && action.kind !== 'command' && isDynamicComposerContribution(declaration as GhostHostUiContribution);
          const assertCurrent = async () => {
            signal.throwIfAborted();
            if (remoteDeviceId) await assertRemotePluginSession(remoteDeviceId, sessionId);
            if (owner !== currentOwner() || readPluginHostUi(action.instanceId as string) !== entry || event.sender.isDestroyed()) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
            entry.config.plugin!.assertCurrent(sessionId ?? undefined);
            if (remoteDeviceId) {
              const contribution = declaration as GhostHostUiContribution;
              if (contribution.kind !== 'button' || !allowsRemotePluginStatus(entry.ghost, contribution))
                throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
            }
            if (scope && sessionId !== null) {
              const latest = await assertSession(sessionId);
              if (latest.owner !== scope.owner || latest.session.clearedAt !== scope.session.clearedAt || latest.session.remoteHostId)
                throw new Error('MCP_APP_SESSION_UNAVAILABLE');
            }
            if (dynamic) {
              if (sessionId === null) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
              const state = nativePluginUi.snapshot(caller, { instanceId: action.instanceId as string, id: action.id as string, sessionId });
              const item = state?.items?.find(item => item.id === action.value);
              if (typeof action.value !== 'string' || (state?.visible ?? (declaration as GhostHostUiContribution).visible) !== true ||
                  state?.disabled || !item || item.visible === false || item.disabled) throw new Error('MCP_APP_INVALID_REQUEST');
            }
            signal.throwIfAborted();
          };
          await assertCurrent();
          if (!remoteDeviceId && sessionId !== null && (await assertSession(sessionId)).session.remoteHostId) throw new Error('MCP_APP_OWNER_ONLY');
          let value: string | undefined;
          if (action.value !== undefined) {
            const allowed = dynamic || 'options' in declaration && Array.isArray(declaration.options) && declaration.options.some(option => option.value === action.value);
            if (typeof action.value !== 'string' || !allowed) throw new Error('MCP_APP_INVALID_REQUEST');
            value = action.value;
          }
          const args: Record<string, unknown> = { ...declaration.arguments, ...selectionArgs, ...(value === undefined ? {} : { value }) };
          let attachmentBytes: Uint8Array | undefined;
          const stage = async (name: string, buffer: Buffer, mimeType: string) => {
            await assertCurrent();
            if (!ownerId || !owner) throw new Error('MCP_APP_OWNER_UNAVAILABLE');
            if (/^(image|audio|video|model)\//.test(mimeType)) {
              const media = await ingestMedia({ buffer, mimeType, refs: [] }, owner.client.drizzle);
              return { path: resolveSafe(media.url).absPath, url: media.url };
            }
            return { path: await stageLocalFileToCache({ ownerId, suggestedName: name, expectedSize: BigInt(buffer.length),
              copyTo: target => target.writeFile(buffer) }) };
          };
          if (position === 'session.menu') args.cindy_ui = { sessionId };
          if (action.kind !== 'command' && isMessageAction(declaration as GhostHostUiContribution)) {
            if (!sessionId || action.requestId !== undefined) throw new Error('MCP_APP_INVALID_REQUEST');
            args.cindy_ui = { sessionId, message: projectActionMessage(action.input) };
          } else if (position === 'composer.completion') {
            const input = action.input as { trigger?: unknown; query?: unknown } | undefined;
            if (!input || input.trigger !== declaration.trigger || typeof input.query !== 'string' || input.query.length > 32768 ||
                action.requestId === undefined) throw new Error('MCP_APP_INVALID_REQUEST');
            args.trigger = input.trigger; args.query = input.query;
          } else if (position === 'composer.attachment') {
            const input = action.input as { attachment?: { name?: unknown; uri?: unknown; bytes?: unknown; size?: unknown; mimeType?: unknown } } | undefined;
            const file = input?.attachment;
            if (!file || typeof file.name !== 'string' || !file.name || file.name.length > 200 || file.uri !== undefined ||
                !(file.bytes instanceof Uint8Array) ||
                typeof file.mimeType !== 'string' || file.mimeType.length > 256 || !Number.isSafeInteger(file.size) ||
                (file.size as number) < 1 || (file.size as number) > GHOST_HANDOFF_MAX_BYTES_PER_FILE ||
                file.bytes.byteLength !== file.size || !matchesGhostHostUiAttachment((declaration as GhostHostUiContribution).accept,
                  file as { name: string; mimeType: string })) throw new Error('MCP_APP_INVALID_REQUEST');
            args.attachment = { name: file.name, size: file.size, mimeType: file.mimeType };
            attachmentBytes = Uint8Array.from(file.bytes);
          } else if (action.input !== undefined || action.requestId !== undefined) throw new Error('MCP_APP_INVALID_REQUEST');
          signal.throwIfAborted();
          const result = await host.callPluginAction(caller, sessionId, { id: action.id, config: entry.config,
            title: declaration.title, assertCurrent, ...(remoteDeviceId ? { deviceId: remoteDeviceId } : {}),
            ...(attachmentBytes ? { attachmentBytes } : {}) }, declaration.tool, args, signal);
          return position === 'composer.attachment'
            ? await preparePluginAttachmentResult(action.instanceId, result, { access: pluginFiles, stage, cleanup, assertCurrent, signal }) : result;
        } finally {
          if (controller) {
            const calls = providerCalls.get(caller); calls?.delete(action.requestId as string);
            if (!calls?.size) providerCalls.delete(caller);
          }
        }
      }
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
                  if (deviceId !== undefined) {
                    if (remote) throw new Error('MCP_APP_INVALID_REQUEST');
                    if (sessionId === null) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
                    if (source.composerAction || source.messageActionId !== undefined) throw new Error('MCP_APP_OWNER_ONLY');
                    assertRemotePluginTarget(deviceId);
                    const entry = readPluginHostUi(source.instanceId);
                    if (!entry || !entry.ghost || !entry.host.views?.some(view => view.id === source.viewId) ||
                        !entry.host.contributions?.some(item => item.kind === 'button' && item.presentation === 'popover' &&
                          item.view === source.viewId && allowsRemotePluginStatus(entry.ghost!, item)))
                      throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
                    const assertScope = () => assertRemotePluginSession(deviceId, sessionId);
                    await assertScope();
                    if (owner !== currentOwner() || readPluginHostUi(source.instanceId) !== entry)
                      throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
                    return bindPluginUiResource(caller, sessionId, source.instanceId, source.viewId,
                      config => host.serverRevision(config), assertScope, undefined, undefined, undefined,
                      { deviceId, assertCurrent: () => assertRemotePluginTarget(deviceId) });
                  }
                  const scope = sessionId === null ? undefined : await assertSession(sessionId);
                  if (scope?.session.remoteHostId)
                    throw new Error('MCP_APP_OWNER_ONLY');
                  return bindPluginUiResource(caller, sessionId, source.instanceId, source.viewId, config => host.serverRevision(config), async () => {
                    if (!scope || sessionId === null) return;
                    const latest = await assertSession(sessionId);
                    if (latest.owner !== scope.owner || latest.session.clearedAt !== scope.session.clearedAt ||
                        latest.session.remoteHostId)
                      throw new Error('MCP_APP_SESSION_UNAVAILABLE');
                  }, scope ? { title: scope.session.title, workingDir: scope.session.workingDir, model: scope.session.model } : undefined,
                  source.composerAction && openId ? { ...source.composerAction, openId } : undefined, source.messageActionId);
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
    } catch (error) {
      const message = error instanceof Error
        ? (extractIpcError(new Error(error.message))?.message ?? error.message) : '';
      const code = /^(?:MCP_APP_[A-Z_]+|MCP_PLUGIN_(?:UNAVAILABLE|CSP_DOMAIN_NOT_DECLARED))$/.test(message)
        ? message : 'MCP_APP_REQUEST_FAILED';
      throwIpcError('PRECONDITION_FAILED', code);
    }
  });
}
