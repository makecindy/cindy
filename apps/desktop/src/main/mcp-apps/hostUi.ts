import { onceWebContentsEvent } from '../webContentsEventHubCore.js';
import { pluginViewControllerWindow } from './pluginWindowContext.desktop.js';
import { MCP_APP_COMPOSER_ATTACHMENT_EVENT } from '../../shared/mcpApps.js';
import { randomUUID } from 'node:crypto';
import type { Tool, CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpUiHostContext } from '@modelcontextprotocol/ext-apps/app-bridge';
import { isInlineComposerAction, isMessageAction } from '@cindy/plugin-protocol';
import { readPluginHostUi } from '../mcp-integrations/plugin-app-registry.js';
import { allowsRemotePluginStatus } from '../../shared/ghost.js';
import type { McpAppResourceBinding } from './host.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { getSafeDataOwnerPushStamp } from '../device-link/broadcast-tap.js';
import { getDeepLinkMainWindow } from '../deepLink.js';
import { isRsbWindowWebContentsId } from '../right-sidebar-window/registry.js';
import { readPluginUiRegions, setPluginUiRegions } from './visibility.js';
import { configurePluginAppearanceApply, editPluginAppearance, getPluginAppearanceService } from './appearance.js';
import { onPagePermissionSessionChanged } from './pagePermissions.js';
import { manageAppSettings } from '../app-settings/sections.js';

type Reply = { caller: string; finish(value: unknown, error?: string): void };
const replies = new Map<string, Reply>();

export function finishPluginUiAction(caller: string, id: string, result: unknown, error?: string): void {
  const pending = replies.get(id);
  if (!pending || pending.caller !== caller) throw new Error('MCP_APP_ACTION_UNAVAILABLE');
  pending.finish(result, error);
}

function callerWindow(caller: string) {
  const window = pluginViewControllerWindow(caller);
  if (!window) throw new Error('MCP_APP_OWNER_ONLY');
  return window;
}

async function rendererAction(caller: string, input: Record<string, unknown>, signal: AbortSignal,
  assertCurrent: () => void | Promise<void>, observe?: (value: unknown) => void): Promise<unknown> {
  await assertCurrent();
  signal.throwIfAborted();
  const source = callerWindow(caller);
  const composerQuery = input.kind === 'contains';
  const window = !composerQuery && (input.kind === 'open' || isRsbWindowWebContentsId(source.webContents.id))
    ? getDeepLinkMainWindow() : source;
  if (!window || window.isDestroyed()) throw new Error('MCP_APP_ACTION_UNAVAILABLE');
  const contents = window.webContents;
  const requestId = randomUUID();
  const ownerStamp = getSafeDataOwnerPushStamp();
  const result = await new Promise<unknown>((resolve, reject) => {
    let active = true;
    const cleanup = () => {
      if (!active) return;
      active = false;
      replies.delete(requestId);
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      offDestroyed();
      if (observe && !window.isDestroyed() && !contents.isDestroyed()) {
        try { contents.send('plugin-ui:action', { kind: 'draft-unwatch', requestId, ownerStamp }); } catch { }
      }
    };
    const finish = (value: unknown, error?: string) => {
      if (!active) return;
      if (error) { cleanup(); reject(new Error(error)); return; }
      try { observe?.(value); } catch (failure) { cleanup(); reject(failure); return; }
      clearTimeout(timer);
      if (!observe) cleanup();
      resolve(value);
    };
    const abort = () => finish(undefined, 'MCP_APP_ACTION_CANCELLED');
    const timer = setTimeout(() => finish(undefined, 'MCP_APP_ACTION_TIMEOUT'), 30_000);
    timer.unref();
    replies.set(requestId, { caller: `renderer:${contents.id}`, finish });
    signal.addEventListener('abort', abort, { once: true });
    const offDestroyed = onceWebContentsEvent(contents, 'destroyed', abort);
    try { contents.send(composerQuery ? MCP_APP_COMPOSER_ATTACHMENT_EVENT : 'plugin-ui:action', { ...input, requestId, ownerStamp }); }
    catch (failure) { cleanup(); reject(failure); }
  });
  await assertCurrent();
  return result;
}

export async function hasComposerAttachmentInWindow({ caller, sessionId, viewId, resourceKey, signal, assertCurrent }:
  Parameters<NonNullable<import('./host.js').McpAppsHostDeps['hasComposerAttachment']>>[0]): Promise<boolean> {
  return await rendererAction(caller, { kind: 'contains', sessionId, viewId, resourceKey }, signal, assertCurrent) === true;
}

const result = (data: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
configurePluginAppearanceApply(async settings => {
  const window = getDeepLinkMainWindow();
  if (!window || window.isDestroyed()) return { status: 'saved', reason: 'NO_VIEWING_WINDOW' };
  return await rendererAction(`renderer:${window.webContents.id}`, { kind: 'appearance', settings },
    AbortSignal.timeout(30000), () => {}) as { status: 'applied' | 'saved' | 'failed' };
});
const tool = (name: string, description: string, properties: Record<string, object>, required: string[] = []): Tool => ({
  name: `cindy.ui.${name}`, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
});

export interface PluginUiRemoteTarget {
  deviceId: string;
  assertCurrent?: () => void;
}

export function bindPluginUiResource(caller: string, sessionId: string | null, instance: string, viewId: string,
  revision: (config: NonNullable<ReturnType<typeof readPluginHostUi>>['config']) => string,
  assertScope?: () => Promise<void>, task?: Record<string, unknown>,
  inlineAction?: { id: string; contributionId: string; openId: string }, messageActionId?: string,
  remote?: PluginUiRemoteTarget): McpAppResourceBinding {
  const entry = readPluginHostUi(instance);
  const view = entry?.host.views?.find(view => view.id === viewId);
  const remoteDeviceId = remote?.deviceId;
  if (!entry || !view || view.scope === 'task' && sessionId === null) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
  if (remote && (!remoteDeviceId?.trim() || sessionId === null)) throw new Error('MCP_APP_INVALID_SCOPE');
  if (view.scope !== 'task' && sessionId !== null && !remote) throw new Error('MCP_APP_INVALID_SCOPE');
  if (remote && (!entry.ghost || !entry.host.contributions?.some(item => item.view === viewId &&
    item.kind === 'button' && item.presentation === 'popover' && allowsRemotePluginStatus(entry.ghost!, item))))
    throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
  const window = callerWindow(caller);
  const messageDisplay = messageActionId !== undefined;
  if (messageDisplay && (inlineAction || !sessionId || !entry.host.contributions?.some(item =>
    item.id === messageActionId && isMessageAction(item) && item.messageAccess !== 'read')))
    throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
  if (inlineAction && (remoteDeviceId || sessionId === null || isRsbWindowWebContentsId(window.webContents.id) ||
    !entry.host.contributions?.some(item => item.id === inlineAction.contributionId && item.view === viewId &&
      isInlineComposerAction(item, entry.host.views)))) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
  const composerAction = inlineAction ? { ...inlineAction, instanceId: instance } : undefined;
  const owner = activeOwnerScopeKey();
  const capabilities = messageDisplay ? [] : entry.host.capabilities ?? [];
  const watching = sessionId !== null && !remoteDeviceId && (capabilities.includes('draft') || capabilities.includes('context'))
    ? new AbortController() : undefined;
  const assertRemoteCurrent = () => {
    if (!remote) return;
    remote.assertCurrent?.();
    if (readPluginHostUi(instance) !== entry || !entry.ghost ||
        !entry.host.contributions?.some(item => item.view === viewId &&
          item.kind === 'button' && item.presentation === 'popover' && allowsRemotePluginStatus(entry.ghost!, item)))
      throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
  };
  const assertBindingCurrent = () => {
    assertRemoteCurrent();
    if (watching?.signal.aborted) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
    if (owner !== activeOwnerScopeKey() || readPluginHostUi(instance) !== entry) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
    callerWindow(caller);
  };
  const assertCurrent = () => {
    assertBindingCurrent();
    entry.config.plugin!.assertCurrent(sessionId ?? undefined);
  };
  assertCurrent();
  const assertOperation = async () => { assertCurrent(); await assertScope?.(); assertCurrent(); };
  let draft: Record<string, unknown> | null = null;
  const tools: Tool[] = messageDisplay || remoteDeviceId ? [] : [tool('open', 'Open another approved view of this plugin.', { viewId: { type: 'string' }, input: { type: 'object' } }, ['viewId'])];
  if (composerAction) tools.push(tool('composerAction', 'Start once or finish this composer presentation.', {
    phase: { enum: ['start', 'finish'] }, status: { enum: ['success', 'error'] },
    message: { type: 'string', maxLength: 160 },
  }, ['phase']));
  if (!messageDisplay && entry.host.settings?.length) tools.push(tool('settings', 'Read, update or reset this plugin’s registered settings.', {
    operation: { enum: ['get', 'update', 'reset'] }, patch: { type: 'object' },
  }, ['operation']));
  if (!remoteDeviceId && capabilities.includes('draft') && sessionId !== null) tools.push(tool('draft',
    'Read or edit the bound task draft. Read returns JSON document chunks. Write text or a structured document, never both. A structured write needs the mounted editor. Replacing requires revision; never sends a message.', {
      mode: { enum: ['read', 'append', 'replace', 'replace-selection'] }, text: { type: 'string', maxLength: 128000 }, revision: { type: 'string' },
      document: { type: 'object', properties: { type: { const: 'doc' }, content: { type: 'array' } }, required: ['type', 'content'],
        description: 'Tiptap document in the same format as read. Preserve non-text nodes and marks when editing text.' },
      offset: { type: 'integer', minimum: 0 },
    }, ['mode']));
  if (capabilities.includes('appearance')) tools.push(tool('appearance', 'Read or patch Cindy appearance through its settings owner.', {
    patch: { type: 'object' }, reset: { type: 'array', items: { type: 'string' } }, ifRevision: { type: 'string' },
  }));
  if (capabilities.includes('visibility')) tools.push(tool('visibility', 'Read or change the owning Cindy window or its UI regions.', {
    visible: { type: 'boolean' }, regions: { type: 'object', additionalProperties: { type: 'boolean' } },
  }));
  return {
    config: entry.config, ...(remoteDeviceId ? { remoteDeviceId } : {}), id: `${instance}:${viewId}`, title: view.title, serverId: entry.config.id,
    ...(messageDisplay ? { messageDisplay: true } : {}),
    serverRevision: revision(entry.config), resourceUri: view.resourceUri, assertCurrent, assertBindingCurrent, assertOperation, hostTools: tools,
    ...(watching ? {
      async observeContext(changed: () => void, signal: AbortSignal) {
        const stop = () => { signal.removeEventListener('abort', stop); unlistenSession(); watching.abort(); };
        const unlistenSession = onPagePermissionSessionChanged((id, patch) => {
          if (id !== sessionId || !('clearedAt' in patch || 'status' in patch && patch.status !== 'active')) return;
          stop();
          draft = null;
        });
        signal.addEventListener('abort', stop, { once: true });
        if (signal.aborted) stop();
        try {
          if (!capabilities.includes('draft')) return stop;
          await rendererAction(caller, { kind: 'draft-watch', sessionId }, watching.signal, assertCurrent, value => {
            assertCurrent();
            const snapshot = value as Record<string, unknown>;
            draft = { revision: snapshot.revision, selection: snapshot.selection ?? null }; changed();
          });
          return stop;
        } catch (failure) { stop(); throw failure; }
      },
    } : {}),
    projectContext(context: McpUiHostContext) {
      assertCurrent();
      const supplied = context.cindy && typeof context.cindy === 'object' && !Array.isArray(context.cindy)
        ? context.cindy as Record<string, unknown> : {};
      return { source: { instanceId: instance, viewId, sessionId, ...(remoteDeviceId ? { deviceId: remoteDeviceId } : {}) }, capabilities,
        input: supplied.input && typeof supplied.input === 'object' && !Array.isArray(supplied.input) ? supplied.input : {},
        ...(composerAction ? { composerAction: { version: 1, dynamicItems: true, draftDocument: true, queuedActions: true } } : {}),
        ...(sessionId !== null && capabilities.includes('context') ? {
          context: { ...(supplied.context && typeof supplied.context === 'object' && !Array.isArray(supplied.context) ? supplied.context : {}),
            ...(!remoteDeviceId && task ? { task } : {}), sessionId, ...(remoteDeviceId ? { deviceId: remoteDeviceId } : {}) },
          selection: remoteDeviceId ? '' : supplied.selection ?? '',
        } : {}),
        ...(!remoteDeviceId && sessionId !== null && capabilities.includes('draft') ? { draft } : {}),
      };
    },
    async callHostTool(name, args, signal) {
      await assertOperation(); signal.throwIfAborted();
      if (!tools.some(tool => tool.name === name)) throw new Error('MCP_APP_TOOL_NOT_VISIBLE');
      switch (name) {
        case 'cindy.ui.composerAction': {
          const { phase, status, message } = args;
          if (phase === 'start' && Object.keys(args).length === 1) {
            const reply = await rendererAction(caller, { kind: 'composer-action-start', sessionId, composerAction }, signal, assertOperation);
            if (!reply || typeof reply !== 'object' || !('started' in reply) || reply.started !== true)
              throw new Error('MCP_APP_ACTION_UNAVAILABLE');
            return result({ started: true });
          }
          if (phase !== 'finish' || (status !== 'success' && status !== 'error') ||
              message !== undefined && (typeof message !== 'string' || message.length > 160) ||
              Object.keys(args).some(key => !['phase', 'status', 'message'].includes(key)))
            throw new Error('MCP_APP_INVALID_REQUEST');
          return result(await rendererAction(caller, { kind: 'composer-action-finish', sessionId, composerAction,
            status, message }, signal, assertOperation));
        }
        case 'cindy.ui.settings':
          if (!['get', 'update', 'reset'].includes(String(args.operation))) throw new Error('MCP_APP_INVALID_REQUEST');
          return result(await manageAppSettings({ operation: args.operation as 'get' | 'update' | 'reset',
            section: `plugins.${instance}`, patch: args.patch as Record<string, unknown> | undefined }, assertOperation));
        case 'cindy.ui.open': {
          if (args.input !== undefined && (!args.input || typeof args.input !== 'object' || Array.isArray(args.input))) throw new Error('MCP_APP_INVALID_REQUEST');
          const target = entry.host.views?.find(view => view.id === args.viewId);
          if (!target || target.scope === 'task' && sessionId === null) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
          return result(await rendererAction(caller, { kind: 'open', instanceId: instance, viewId: target.id,
            sessionId: target.scope === 'task' ? sessionId : null, input: args.input }, signal, assertOperation));
        }
        case 'cindy.ui.draft':
          if (args.mode === 'read') {
            if (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || (args.offset as number) < 0) ||
              args.revision !== undefined && typeof args.revision !== 'string' || (args.offset as number) > 0 && typeof args.revision !== 'string')
              throw new Error('MCP_APP_INVALID_REQUEST');
            return result(await rendererAction(caller, { kind: 'draft-read', sessionId, offset: args.offset ?? 0,
              revision: args.revision, ...(composerAction ? { composerAction } : {}) }, signal, assertOperation));
          }
          const document = args.document;
          if (!['append', 'replace', 'replace-selection'].includes(String(args.mode)) ||
              (args.text !== undefined) === (document !== undefined) ||
              args.text !== undefined && (typeof args.text !== 'string' || args.text.length > 128000) ||
              document !== undefined && (!document || typeof document !== 'object' || Array.isArray(document) ||
                (document as Record<string, unknown>).type !== 'doc' || !Array.isArray((document as Record<string, unknown>).content) ||
                JSON.stringify(document).length > 128000) ||
              args.mode !== 'append' && typeof args.revision !== 'string') throw new Error('MCP_APP_INVALID_REQUEST');
          return result(await rendererAction(caller, { kind: 'draft', sessionId, mode: args.mode,
            ...(document === undefined ? { text: args.text } : { document }), revision: args.revision,
            ...(composerAction ? { composerAction } : {}) }, signal, assertOperation));
        case 'cindy.ui.appearance': {
          const { readAppearanceSettings } = await import('../appearance-settings-store.js');
          const { updateAppearanceFromSettings } = await import('../appearance-settings-ipc.js');
          assertCurrent(); signal.throwIfAborted();
          if (args.patch !== undefined && args.reset !== undefined) throw new Error('MCP_APP_INVALID_REQUEST');
          if (args.reset !== undefined) return result(await editPluginAppearance(instance,
            { kind: 'reset', fields: args.reset, ifRevision: args.ifRevision }, assertCurrent));
          if (!args.patch) {
            const { uiFontResource: _ui, codeFontResource: _code, bodyFontResource: _body, ...settings } = readAppearanceSettings();
            return result({ ...settings, ...(await getPluginAppearanceService()).read(instance, assertCurrent) });
          }
          if (typeof args.patch === 'object' && !Array.isArray(args.patch) &&
              Object.keys(args.patch).some(key => ['uiFont', 'codeFont', 'bodyFont', 'wallpaper', 'theme', 'reading', 'contentStyle'].includes(key)))
            return result(await editPluginAppearance(instance, { kind: 'set', patch: args.patch, ifRevision: args.ifRevision }, assertCurrent));
          if (typeof args.patch !== 'object' || Array.isArray(args.patch) || 'appIcon' in args.patch) throw new Error('MCP_APP_INVALID_REQUEST');
          if (entry.host.appearance) {
            const fields: Record<string, string> = { uiFamily: 'uiFont', uiSize: 'uiFont', codeFamily: 'codeFont', codeSize: 'codeFont',
              wallpaperId: 'wallpaper', wallpaperOverlay: 'wallpaper', wallpaperMotion: 'wallpaper', wallpaperVisibility: 'wallpaper',
              desktopVisibility: 'wallpaper', wallpaperBlur: 'wallpaper' };
            if (Object.keys(args.patch).some(key => !entry.host.appearance!.fields.includes(fields[key]))) throw new Error('FIELD_NOT_DECLARED');
          }
          return result(await updateAppearanceFromSettings(args.patch, { ifRevision: args.ifRevision, assertCurrent }));
        }
        case 'cindy.ui.visibility': {
          const window = callerWindow(caller);
          if (args.visible !== undefined && typeof args.visible !== 'boolean') throw new Error('MCP_APP_INVALID_REQUEST');
          const layoutWindow = isRsbWindowWebContentsId(window.webContents.id) ? getDeepLinkMainWindow() : window;
          if (!layoutWindow || layoutWindow.isDestroyed()) throw new Error('MCP_APP_ACTION_UNAVAILABLE');
          const regions = args.regions === undefined ? readPluginUiRegions(layoutWindow)
            : setPluginUiRegions(layoutWindow, instance, `${entry.owner}:${entry.fingerprint}`, args.regions);
          if (args.regions !== undefined) await rendererAction(caller, { kind: 'regions', values: regions }, signal, assertOperation);
          if (args.visible === true) window.show();
          if (args.visible === false) window.hide();
          return result({ visible: window.isVisible(), regions });
        }
        default: throw new Error('MCP_APP_TOOL_NOT_VISIBLE');
      }
    },
  };
}
